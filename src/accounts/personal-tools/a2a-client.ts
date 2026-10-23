/**
 * Outbound A2A side of agent_call: sends one request to a remote A2A Agent, follows the remote task and mirrors its
 * progress into the collaboration store. Every failure becomes a state transition with a fixed reason code; nothing
 * here throws to the coordinator and no token, card URL or remote error text is ever logged or stored.
 * A submission whose outcome is unknown (no task id seen) is NEVER resent: it becomes state "unknown".
 */
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { Role, TaskState } from "@a2a-js/sdk";
import type { Artifact, Message, Part, StreamResponse, Task } from "@a2a-js/sdk";
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory } from "@a2a-js/sdk/client";
import type { Client } from "@a2a-js/sdk/client";
import { AGENT_CALL_LIMITS, isTerminalCallState, type AgentCallState } from "./agent-call-protocol.ts";
import { AGENT_ARTIFACT_LIMITS, type AgentArtifactKind } from "./agent-artifact-protocol.ts";
import type { ArtifactPublishInput, ArtifactRecord } from "./artifact-store.ts";
import type { PersonalCollaborationStore } from "./collaboration-store.ts";
import { checkOutboundUrl, isPrivateAddress, type NetPolicyDecision } from "./net-policy.ts";
import { commonAgentAwareness } from "../../runtime/agent-awareness.ts";
import { personalTaskCreateSchema } from "./http-contract.ts";

export interface A2aTarget { ownerAccountId: string; agentId: string; cardUrl: string; auth: "none" | "bearer" }
/**
 * A readable local revision forwarded to a remote peer as an extra message part: text and json inline, a file either as
 * a download link on our public origin (`url`) or, without one, as inline bytes (`file`, bounded by the caller).
 */
export type A2aAttachment = { kind: "text"; name: string; text: string } | { kind: "json"; name: string; data: Record<string, unknown> }
  | { kind: "url"; name: string; mediaType: string; url: string } | { kind: "file"; name: string; mediaType: string; bytes: Uint8Array };
export interface A2aStartInput { userId: string; callId: string; target: A2aTarget; message: string; deadlineAt: number | null; attachments?: A2aAttachment[] }
export interface A2aAdapterOptions {
  store: PersonalCollaborationStore;
  /** Where content a remote peer returned is saved; without it nothing is imported and every artifact stays a reference. */
  artifacts?: { publish(input: ArtifactPublishInput): ArtifactRecord } | null;
  token: (ownerAccountId: string, agentId: string) => string | null;
  /** Wakes the coordinator's waiters after every state change. */
  onChange?: (callId: string) => void;
  now?: () => number;
  allowInsecureLoopback?: boolean;
  fetch?: typeof fetch;
  /** Test seam for the address policy's DNS lookup (defaults to the system resolver). */
  netResolve?: (hostname: string) => Promise<string[]>;
  /** Polling cadence when no stream is available; tests shorten it. */
  pollMs?: number;
}

export const A2A_CARD_URL_MAX = 2_048;
export const A2A_CARD_MAX_BYTES = 256 * 1024;
export const A2A_CARD_TIMEOUT_MS = 15_000;
const CLIENT_TTL_MS = 10 * 60_000;
const QUESTION_MAX = 6_000;
/** One remote download: the whole import path is bounded by this. */
export const A2A_IMPORT_TIMEOUT_MS = 30_000;
const PARTS_PER_ARTIFACT_MAX = 16;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Decisions per scheme+host are reused this long, so one call does not resolve the same name for every request. */
const POLICY_TTL_MS = 60_000;

/**
 * Synchronous pre-check: https only (plain http solely for loopback when the deployment opted in), no credentials, and no
 * private literal address. Names are resolved and judged by the address policy at fetch time (`#policy`).
 */
export function validateCardUrl(raw: string, allowInsecureLoopback: boolean): URL | null {
  if (typeof raw !== "string" || raw === "" || raw.length > A2A_CARD_URL_MAX) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username !== "" || url.password !== "") return null;
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol === "http:") return allowInsecureLoopback && loopback ? url : null;
  if (url.protocol !== "https:") return null;
  if (loopback) return allowInsecureLoopback ? url : null;
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  return isIP(literal) !== 0 && isPrivateAddress(literal) ? null : url;
}

type Failure = "unreachable" | "card_invalid";
type Reason = "remote_unreachable" | "remote_card_invalid" | "remote_auth_missing";
interface Entry {
  callId: string; userId: string; target: A2aTarget; client: Client; deadlineAt: number | null;
  taskId: string | null; contextId: string | null;
  artifacts: Map<string, string[]>;
  /** Remote artifacts being assembled (parts per event) and the ones already queued for import; imports run one after another. */
  pending: Map<string, { name: string; description: string; groups: Part[][] }>;
  queued: Set<string>;
  /** Text-only remote artifacts held back until the task is terminal, when the one that merely repeats the answer is dropped. */
  deferred: Map<string, { name: string; description: string; groups: Part[][] }>;
  chain: Promise<void>; importing: number;
  abort: AbortController; timer: ReturnType<typeof setTimeout> | undefined;
  /** Set by cancel(): a remote CANCELED then counts as the caller's own cancellation. */
  cancelRequested: boolean; timedOut: boolean; done: boolean;
  /** After a follow-up the first snapshot may still show the old interrupted state; only a status update clears this. */
  staleGuard: boolean;
  streaming: boolean;
}

const textOf = (parts: readonly Part[] | undefined): string =>
  (parts ?? []).map(part => part.content?.$case === "text" ? String(part.content.value ?? "") : "").filter(value => value !== "").join("\n");
const cap = (value: string, max: number): string => value.length > max ? value.slice(0, max) : value;
const RECONCILE_CONCURRENCY = 8;
/** Consecutive failed GetTask polls after which the remote counts as unreachable (a success resets the count). */
export const POLL_MAX_CONSECUTIVE_FAILURES = 5;
const isTextOnly = (groups: readonly Part[][]): boolean => groups.every(group => group.every(part => part.content === undefined || part.content.$case === "text"));
/** A VoxLoom peer names the artifact carrying its final answer `result`. */
const ANSWER_ARTIFACT_NAME = "result";
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class A2aCallAdapter {
  readonly #store: PersonalCollaborationStore;
  readonly #token: A2aAdapterOptions["token"];
  readonly #onChange: (callId: string) => void;
  readonly #now: () => number;
  readonly #allowLoopback: boolean;
  readonly #fetch: typeof fetch;
  readonly #pollMs: number;
  readonly #netResolve: A2aAdapterOptions["netResolve"];
  readonly #policyCache = new Map<string, { decision: NetPolicyDecision; expires: number }>();
  /** Per client: set when the address policy refused a request, so a send that never left is reported as unreachable, not unknown. */
  readonly #refusals = new WeakMap<Client, { refused: boolean }>();
  readonly #artifacts: NonNullable<A2aAdapterOptions["artifacts"]> | null;
  readonly #clients = new Map<string, { client: Client; expires: number }>();
  readonly #entries = new Map<string, Entry>();
  /** Aborted by close(): a running reconcile stops without touching the (closing) store. */
  readonly #life = new AbortController();

  constructor(options: A2aAdapterOptions) {
    this.#store = options.store; this.#token = options.token; this.#onChange = options.onChange ?? (() => undefined);
    this.#now = options.now ?? Date.now;
    this.#allowLoopback = options.allowInsecureLoopback ?? process.env.VOXLOOM_A2A_ALLOW_INSECURE_LOOPBACK === "1";
    this.#fetch = options.fetch ?? fetch; this.#pollMs = options.pollMs ?? 2_000; this.#netResolve = options.netResolve;
    this.#artifacts = options.artifacts ?? null;
  }

  validateCardUrl(url: string): boolean { return validateCardUrl(url, this.#allowLoopback) !== null; }

  async #policy(url: URL): Promise<NetPolicyDecision> {
    const key = `${url.protocol}//${url.host}`, now = this.#now();
    const hit = this.#policyCache.get(key);
    if (hit !== undefined && hit.expires > now) return hit.decision;
    const decision = await checkOutboundUrl(url, { allowInsecureLoopback: this.#allowLoopback, ...(this.#netResolve === undefined ? {} : { resolve: this.#netResolve }) });
    for (const [k, v] of this.#policyCache) if (v.expires <= now) this.#policyCache.delete(k);
    this.#policyCache.set(key, { decision, expires: now + POLICY_TTL_MS });
    return decision;
  }

  close(): void {
    this.#life.abort();
    for (const entry of this.#entries.values()) this.#release(entry);
    this.#entries.clear(); this.#clients.clear();
  }

  // ------------------------------------------------------------------ outbound operations

  /** Returns once the first remote event (or a failure / unknown outcome) is recorded; the rest is followed in the background. */
  async start(input: A2aStartInput): Promise<void> {
    const { target } = input;
    try {
      if (target.auth === "bearer" && !this.#token(target.ownerAccountId, target.agentId)) return this.#fail(input, "remote_auth_missing");
      const client = await this.#client(target).catch((error: unknown) => { throw new SetupError(error instanceof SetupError ? error.reason : "remote_card_invalid"); });
      const entry = this.#track(input, client);
      await this.#send(entry, buildRequest(input.message, "", "", input.attachments));
    } catch (error) {
      if (error instanceof SetupError) this.#fail(input, error.reason);
      else this.#move(input.callId, "unknown", { reason: "submission_unknown" });
    }
  }

  /** Tests only: forgets the in-memory state of one call exactly as a process restart would (the store row is untouched). */
  dropEntry(callId: string): void {
    const entry = this.#entries.get(callId);
    if (entry !== undefined) this.#release(entry);
  }

  async sendInput(callId: string, message: string, attachments?: A2aAttachment[]): Promise<void> {
    // After a restart there is no entry: rebuild it from the persisted row (throws a2a_no_task when nothing remote exists).
    const entry = this.#entries.get(callId) ?? await this.#rebuild(callId);
    if (entry.done || entry.taskId === null || entry.contextId === null) throw new Error("a2a_no_task");
    entry.staleGuard = true;
    entry.abort = new AbortController();
    await this.#send(entry, buildRequest(message, entry.taskId, entry.contextId, attachments), true);
  }

  async cancel(callId: string): Promise<void> {
    let entry = this.#entries.get(callId);
    if (entry === undefined) {
      const record = this.#store.getById(callId);
      if (record === null || record.childKind !== "a2a" || isTerminalCallState(record.state)) return;
      // Nothing remote exists (never got a task id): the caller's cancel is complete locally.
      if (record.remoteTaskId === null) return this.#move(callId, "cancelled", { reason: "caller_cancelled" });
      try { entry = await this.#rebuild(callId); }
      catch { return this.#keepWithReason(record, "cancel_unconfirmed"); }
    }
    if (entry.done || entry.taskId === null) return;
    entry.cancelRequested = true;
    try {
      const task = await entry.client.cancelTask({ tenant: "", id: entry.taskId, metadata: undefined });
      if (task.status?.state === TaskState.TASK_STATE_CANCELED) this.#finishNow(entry, "cancelled", null, "caller_cancelled");
      else this.#applyTask(entry, task);
    } catch (error) {
      entry.cancelRequested = false;
      this.#keepWithReason(entry, isNotCancelable(error) ? "cancel_refused" : "cancel_unconfirmed");
    }
  }

  // ------------------------------------------------------------------ restart resilience

  /**
   * Rebuilds the in-memory entry of a call from its persisted row: same URL policy and token lookup as a fresh call.
   * `armTimer: false` leaves the deadline to the caller (reconcile looks at the remote once before failing an expired call).
   */
  async #rebuild(callId: string, armTimer = true): Promise<Entry> {
    const live = this.#entries.get(callId);
    if (live !== undefined && !live.done) return live;
    const record = this.#store.getById(callId);
    if (record === null || record.childKind !== "a2a" || isTerminalCallState(record.state) || record.remoteTaskId === null || record.remoteContextId === null
      || record.remoteCardUrl === null || record.remoteAuth === null) throw new Error("a2a_no_task");
    const target: A2aTarget = { ownerAccountId: record.targetOwnerAccountId, agentId: record.targetAgentId, cardUrl: record.remoteCardUrl, auth: record.remoteAuth };
    if (target.auth === "bearer" && !this.#token(target.ownerAccountId, target.agentId)) throw new SetupError("remote_auth_missing");
    const client = await this.#client(target).catch((error: unknown) => { throw new SetupError(error instanceof SetupError ? error.reason : "remote_card_invalid"); });
    const raced = this.#entries.get(callId);
    if (raced !== undefined && !raced.done) return raced;
    const entry = this.#track({ callId, userId: record.userId, target, deadlineAt: record.deadlineAt }, client, armTimer);
    entry.taskId = record.remoteTaskId; entry.contextId = record.remoteContextId;
    return entry;
  }

  /**
   * Startup reconciliation: for every unsettled remote call without in-memory state, ask the remote once (GetTask) and
   * follow it from there. A network failure leaves the state untouched and is only noted; a call past its deadline is
   * failed (remote_timeout) unless the remote already reports a final state. Submissions of unknown outcome have no task id and are never resent.
   */
  async reconcile(options: { signal?: AbortSignal } = {}): Promise<{ checked: number; settled: number; resubscribed: number; failed: number }> {
    const signal = options.signal === undefined ? this.#life.signal : AbortSignal.any([options.signal, this.#life.signal]);
    const result = { checked: 0, settled: 0, resubscribed: 0, failed: 0 };
    const rows = this.#store.listOpenRemote().filter(record => !this.#entries.has(record.callId));
    for (let i = 0; i < rows.length && !signal.aborted; i += RECONCILE_CONCURRENCY) {
      await Promise.all(rows.slice(i, i + RECONCILE_CONCURRENCY).map(async record => {
        if (signal.aborted) return;
        result.checked += 1;
        const outcome = await this.#reconcileOne(record.callId, signal);
        result[outcome] += 1;
      }));
    }
    return result;
  }

  async #reconcileOne(callId: string, signal: AbortSignal): Promise<"settled" | "resubscribed" | "failed"> {
    const note = (reason: string | null): void => { if (!signal.aborted) { try { this.#store.markRemoteReconciled(callId, reason, this.#now()); } catch { /* best effort */ } } };
    const expired = (): boolean => (this.#store.getById(callId)?.deadlineAt ?? Infinity) <= this.#now();
    let entry: Entry;
    try { entry = await this.#rebuild(callId, false); }
    catch {
      if (signal.aborted) return "failed";
      if (expired()) this.#move(callId, "failed", { reason: "remote_timeout" }); else note("reconcile_failed");
      return "failed";
    }
    let task: Task;
    try { task = await entry.client.getTask({ tenant: "", id: entry.taskId!, historyLength: 0 }, { signal: AbortSignal.any([signal, AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)]) }); }
    catch {
      // The remote could not be asked: no cancelTask, the remote may be perfectly fine. Only a passed deadline settles the call.
      this.#release(entry);
      if (signal.aborted) return "failed";
      if (expired()) this.#move(callId, "failed", { reason: "remote_timeout" }); else note("reconcile_failed");
      return "failed";
    }
    entry.staleGuard = false;
    this.#applyTask(entry, task);
    await entry.chain;
    const state = this.#state(entry);
    if (state === null || isTerminalCallState(state)) { this.#release(entry); note(null); return "settled"; }
    if (expired()) { await this.#expire(entry); note(null); return "settled"; }
    entry.timer = entry.deadlineAt === null ? undefined : setTimeout(() => void this.#expire(entry), Math.max(0, entry.deadlineAt - this.#now()));
    if (state === "input_required" || state === "auth_required") { note(null); return "settled"; }
    // Same follow-up as a live stream: a lost stream falls back to polling inside #drain.
    void this.#drain(entry, entry.client.resubscribeTask({ tenant: "", id: entry.taskId! }, { signal: entry.abort.signal })[Symbol.asyncIterator]());
    note(null);
    return "resubscribed";
  }

  // ------------------------------------------------------------------ sending / consuming

  /** Opens the request and handles the first event inline; the remaining events are drained in the background. */
  async #send(entry: Entry, request: SendRequest, followUp = false): Promise<void> {
    const options = { signal: entry.abort.signal };
    const card = await entry.client.getAgentCard(options).catch(() => null);
    const refusals = this.#refusals.get(entry.client);
    if (refusals !== undefined) refusals.refused = false;
    entry.streaming = card?.capabilities?.streaming === true;
    try {
      if (entry.streaming) {
        const iterator = entry.client.sendMessageStream(request, options)[Symbol.asyncIterator]();
        const first = await iterator.next();
        if (first.done === true) throw new Error("a2a_empty_stream");
        this.#applyEvent(entry, first.value);
        void this.#drain(entry, iterator);
      } else {
        const result = await entry.client.sendMessage({ ...request, configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: true } }, options);
        if ("status" in result) this.#applyTask(entry, result); else this.#applyMessage(entry, result);
        void this.#poll(entry);
      }
    } catch (error) {
      if (entry.taskId !== null) { void this.#recover(entry); return; }
      // Nothing proves the remote did not receive it: never resend.
      this.#release(entry);
      // The address policy refused the request before anything left: the outcome is known, not unknown.
      if (this.#refusals.get(entry.client)?.refused === true) { if (followUp) throw error; throw new SetupError("remote_unreachable"); }
      if (followUp) throw error;
      throw new UnknownSubmission();
    }
  }

  async #drain(entry: Entry, iterator: AsyncIterator<StreamResponse>): Promise<void> {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done === true || entry.done) break;
        this.#applyEvent(entry, next.value);
        if (entry.done) break;
      }
    } catch { /* handled below */ }
    if (entry.done) return;
    if (this.#interrupted(entry)) return;
    await this.#recover(entry);
  }

  /** Stream lost after the task id is known: poll until a final/interrupted state, the deadline, a caller cancel or too many failed polls. */
  async #recover(entry: Entry): Promise<void> { if (!entry.done && !entry.abort.signal.aborted) await this.#poll(entry); }

  async #poll(entry: Entry): Promise<void> {
    let failures = 0;
    while (!entry.done && entry.taskId !== null) {
      await sleep(this.#pollMs);
      if (entry.done || entry.timedOut) return;
      try {
        const task = await entry.client.getTask({ tenant: "", id: entry.taskId, historyLength: 0 }, { signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) });
        failures = 0;
        entry.staleGuard = false;
        this.#applyTask(entry, task);
        if (this.#interrupted(entry)) return;
      } catch {
        // Transient errors are retried, but not silently until the deadline. No cancelTask: the remote may be perfectly fine.
        if (++failures >= POLL_MAX_CONSECUTIVE_FAILURES) { this.#finish(entry, "failed", null, "remote_unreachable"); return; }
      }
    }
  }

  #interrupted(entry: Entry): boolean {
    const state = this.#state(entry);
    return state === "input_required" || state === "auth_required";
  }
  #state(entry: Entry): AgentCallState | null {
    try { return this.#store.get(entry.userId, entry.callId)?.state ?? null; } catch { return null; }
  }

  // ------------------------------------------------------------------ event mapping

  #applyEvent(entry: Entry, event: StreamResponse): void {
    const payload = event.payload;
    if (payload === undefined) return;
    switch (payload.$case) {
      case "task": return this.#applyTask(entry, payload.value);
      case "message": return this.#applyMessage(entry, payload.value);
      case "statusUpdate": {
        entry.staleGuard = false;
        this.#bind(entry, payload.value.taskId, payload.value.contextId);
        if (payload.value.status !== undefined) this.#applyState(entry, payload.value.status.state, payload.value.status.message);
        return;
      }
      case "artifactUpdate": {
        this.#bind(entry, payload.value.taskId, payload.value.contextId);
        const artifact = payload.value.artifact;
        if (artifact === undefined) return;
        const chunk = textOf(artifact.parts);
        const current = entry.artifacts.get(artifact.artifactId);
        if (payload.value.append && current !== undefined) current.push(chunk); else entry.artifacts.set(artifact.artifactId, [chunk]);
        this.#collect(entry, artifact, payload.value.append, payload.value.lastChunk);
        return;
      }
    }
  }

  #applyTask(entry: Entry, task: Task): void {
    this.#bind(entry, task.id, task.contextId);
    if (task.artifacts.length > 0) { entry.artifacts.clear(); for (const artifact of task.artifacts) entry.artifacts.set(artifact.artifactId, [textOf(artifact.parts)]); }
    const status = task.status;
    // A snapshot taken mid-stream may hold a half-assembled artifact: import from it only once the task has settled.
    if (status !== undefined && status.state !== TaskState.TASK_STATE_SUBMITTED && status.state !== TaskState.TASK_STATE_WORKING) {
      for (const artifact of task.artifacts) { if (!entry.queued.has(artifact.artifactId)) { this.#collect(entry, artifact, false, true); } }
    }
    if (status === undefined) return;
    const interrupted = status.state === TaskState.TASK_STATE_INPUT_REQUIRED || status.state === TaskState.TASK_STATE_AUTH_REQUIRED;
    if (entry.staleGuard && interrupted) return;
    this.#applyState(entry, status.state, status.message);
  }

  /** A direct reply without a task: the whole exchange is this one message. */
  #applyMessage(entry: Entry, message: Message): void {
    this.#finish(entry, "completed", textOf(message.parts), null);
  }

  #bind(entry: Entry, taskId: string, contextId: string): void {
    if (entry.taskId !== null || taskId === "") return;
    entry.taskId = taskId; entry.contextId = contextId === "" ? taskId : contextId;
    try { this.#store.bindRemote(entry.callId, { taskId, contextId: entry.contextId }, this.#now()); } catch { /* already bound */ }
  }

  #applyState(entry: Entry, state: TaskState, message: Message | undefined): void {
    const said = message === undefined ? "" : textOf(message.parts);
    switch (state) {
      case TaskState.TASK_STATE_SUBMITTED: case TaskState.TASK_STATE_WORKING:
        if (this.#state(entry) !== "running") this.#move(entry.callId, "running", {}); return;
      case TaskState.TASK_STATE_INPUT_REQUIRED: {
        const question = cap(said.trim() === "" ? "对方需要补充信息。" : said, QUESTION_MAX);
        this.#move(entry.callId, "input_required", { question });
        this.#record(entry, "question", question); return;
      }
      case TaskState.TASK_STATE_AUTH_REQUIRED: this.#move(entry.callId, "auth_required", { reason: "remote_auth_required" }); return;
      case TaskState.TASK_STATE_COMPLETED: {
        const joined = [...entry.artifacts.values()].map(chunks => chunks.join("")).filter(value => value !== "").join("\n");
        this.#finish(entry, "completed", joined !== "" ? joined : said, null); return;
      }
      case TaskState.TASK_STATE_FAILED: this.#finish(entry, "failed", null, "remote_failed"); return;
      case TaskState.TASK_STATE_REJECTED: this.#finish(entry, "failed", null, "remote_rejected"); return;
      case TaskState.TASK_STATE_CANCELED: this.#finish(entry, "cancelled", null, entry.cancelRequested ? "caller_cancelled" : "remote_cancelled"); return;
      default: return;
    }
  }

  // ------------------------------------------------------------------ artifact import

  /** Accumulates one artifactUpdate; the artifact is imported once its last chunk arrives (or the task settles). */
  #collect(entry: Entry, artifact: Artifact, append: boolean, lastChunk: boolean): void {
    if (entry.queued.has(artifact.artifactId)) return;
    const current = entry.pending.get(artifact.artifactId);
    if (append && current !== undefined) current.groups.push([...artifact.parts]);
    else entry.pending.set(artifact.artifactId, { name: artifact.name, description: artifact.description, groups: [[...artifact.parts]] });
    if (lastChunk) this.#enqueue(entry, artifact.artifactId);
  }

  /** The answer is already the call's result_text: a text artifact equal to it, or named `result` while an answer exists, would only duplicate it. */
  #isAnswer(pending: { name: string; groups: Part[][] }, answer: string | null | undefined): boolean {
    if (answer === null || answer === undefined || answer === "") return false;
    return pending.name === ANSWER_ARTIFACT_NAME || pending.groups.map(group => textOf(group)).join("") === answer;
  }

  #enqueue(entry: Entry, artifactId: string, terminal = false, answer?: string | null): void {
    const pending = terminal ? entry.deferred.get(artifactId) ?? entry.pending.get(artifactId) : entry.pending.get(artifactId);
    if (pending === undefined || (!terminal && entry.queued.has(artifactId))) return;
    entry.deferred.delete(artifactId);
    entry.pending.delete(artifactId); entry.queued.add(artifactId);
    // Text-only content waits for the terminal state (see #finish); data / raw / url parts keep importing as they arrive.
    if (!terminal && isTextOnly(pending.groups)) { entry.deferred.set(artifactId, pending); return; }
    if (terminal && isTextOnly(pending.groups) && this.#isAnswer(pending, answer)) return;
    entry.importing += 1;
    entry.chain = entry.chain.then(() => this.#import(entry, artifactId, pending)).catch(() => undefined).finally(() => { entry.importing -= 1; });
  }

  /**
   * Saves what a peer returned as local revisions (origin external). Anything that cannot be saved (too big, refused by the
   * URL policy, failed download, quota) is kept as a reference on the call and never becomes a revision.
   */
  async #import(entry: Entry, artifactId: string, pending: { name: string; description: string; groups: Part[][] }): Promise<void> {
    const call = this.#store.get(entry.userId, entry.callId);
    if (call === null || entry.taskId === null || entry.done) return;
    const base = safeName(pending.name, "artifact");
    const description = cap(pending.description, AGENT_ARTIFACT_LIMITS.descriptionMaxChars);
    const text = pending.groups.map(group => textOf(group)).join("");
    const rest = pending.groups.flat().filter(part => part.content !== undefined && part.content.$case !== "text").slice(0, PARTS_PER_ARTIFACT_MAX);
    const cardUrl = cardIdentity(entry.target.cardUrl);
    const save = (kind: AgentArtifactKind, name: string, mediaType: string, content: ArtifactPublishInput["content"], url: string | undefined, index: number, size: number): void => {
      try {
        this.#artifacts!.publish({ userId: entry.userId, producerRequestId: call.parentRequestId, callId: call.callId, kind, name, description, mediaType, content, now: this.#now(),
          external: { remoteTaskId: entry.taskId!, remoteArtifactId: artifactId, remoteContextId: entry.contextId ?? entry.taskId!, cardUrl, ...(url === undefined ? {} : { url }) } });
      } catch { this.#reference(entry, artifactId, index, name, mediaType, size, url); }
    };
    if (this.#artifacts === null) {
      // Nothing can be saved: still tell the caller the peer returned something.
      if (text.trim() !== "" || rest.length > 0) this.#reference(entry, artifactId, 0, base, "application/octet-stream", Buffer.byteLength(text), undefined);
      return;
    }
    if (text.trim() !== "") save("text", base, "text/plain", { text }, undefined, 0, Buffer.byteLength(text));
    let index = 1;
    for (const part of rest) {
      const at = index++;
      const mediaType = validMedia(part.mediaType);
      const name = safeName(part.filename, base);
      const content = part.content!;
      if (content.$case === "data") {
        const value: unknown = content.value;
        const data = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : { value };
        save("json", name, "application/json", { data }, undefined, at, Buffer.byteLength(JSON.stringify(data) ?? ""));
      } else if (content.$case === "raw") {
        const bytes = new Uint8Array(content.value);
        if (bytes.byteLength > AGENT_ARTIFACT_LIMITS.fileMaxBytes) this.#reference(entry, artifactId, at, name, mediaType ?? "application/octet-stream", bytes.byteLength, undefined);
        else save("file", name, mediaType ?? "application/octet-stream", { bytes, sha256: sha256Hex(bytes) }, undefined, at, bytes.byteLength);
      } else if (content.$case === "url") {
        const shown = referenceUrl(content.value);
        // Provenance may name an opted-in loopback origin too; the caller-facing reference never does.
        const origin = validateCardUrl(content.value, this.#allowLoopback);
        const recorded = origin === null ? undefined : (origin.hash = "", origin.href);
        const fetched = await this.#fetchUrl(entry, content.value);
        if (fetched.kind === "ok") save("file", name, mediaType ?? validMedia(fetched.mediaType) ?? "application/octet-stream", { bytes: fetched.bytes, sha256: sha256Hex(fetched.bytes) }, recorded, at, fetched.bytes.byteLength);
        else this.#reference(entry, artifactId, at, name, mediaType ?? "application/octet-stream", fetched.kind === "too_large" ? fetched.size : 0, shown);
      }
    }
    // No wake-up here: waiters wake on state changes only (a wake without one ends a blocking wait early).
  }

  /**
   * Downloads a url part under the same policy as the card: https (or opted-in http loopback), no credentials in the URL,
   * the card's own origin only, no redirects, bounded by size and time. The bearer goes along only because the origin is the target's.
   */
  async #fetchUrl(entry: Entry, raw: string): Promise<{ kind: "ok"; bytes: Uint8Array; mediaType: string } | { kind: "too_large"; size: number } | { kind: "refused" | "failed" }> {
    const url = validateCardUrl(raw, this.#allowLoopback);
    const card = validateCardUrl(entry.target.cardUrl, this.#allowLoopback);
    if (url === null || card === null || url.origin !== card.origin) return { kind: "refused" };
    // Same address policy as the RPC path: a card on a public name that later resolves privately must not be reachable via an import.
    if (await this.#policy(url) !== "ok") return { kind: "refused" };
    try {
      const headers = new Headers();
      if (entry.target.auth === "bearer") {
        const token = this.#token(entry.target.ownerAccountId, entry.target.agentId);
        if (!token) return { kind: "refused" };
        headers.set("Authorization", `Bearer ${token}`);
      }
      const response = await this.#fetch(url.href, { headers, redirect: "error", signal: AbortSignal.any([entry.abort.signal, AbortSignal.timeout(A2A_IMPORT_TIMEOUT_MS)]) });
      if (!response.ok) return { kind: "failed" };
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > AGENT_ARTIFACT_LIMITS.fileMaxBytes) { await response.body?.cancel().catch(() => undefined); return { kind: "too_large", size: declared }; }
      const bytes = await readCapped(response, AGENT_ARTIFACT_LIMITS.fileMaxBytes);
      if (bytes === null) return { kind: "too_large", size: 0 };
      return { kind: "ok", bytes, mediaType: (response.headers.get("content-type") ?? "").split(";")[0]!.trim() };
    } catch { return { kind: "failed" }; }
  }

  /** An artifact the caller can see exists but that was not saved. The store key is a deterministic dedupe key only; it never reaches the caller. */
  #reference(entry: Entry, artifactId: string, index: number, name: string, mediaType: string, size: number, url: string | undefined): void {
    try {
      this.#store.addExternalRef(entry.callId, { id: uuidFrom(`${entry.callId}|${artifactId}|${index}`), name, mediaType, sizeBytes: Math.max(0, Math.trunc(size)), ...(url === undefined ? {} : { url }) });
    } catch { /* best effort */ }
  }

  // ------------------------------------------------------------------ store writes

  #move(callId: string, state: AgentCallState, patch: { reason?: string; resultText?: string; question?: string }): void {
    try { this.#store.transition(callId, state, { now: this.#now(), ...patch }); } catch { /* terminal or gone: the first outcome stays */ }
    try { this.#onChange(callId); } catch { /* a waiter bug must not break the stream */ }
  }

  /** Settles the call after the artifacts the peer already sent have been saved, so the caller sees them with the result. */
  #finish(entry: Entry, state: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    if (entry.done) return;
    // Failed / cancelled runs still import the buffered non-answer text: partial evidence is useful.
    for (const id of [...entry.deferred.keys(), ...entry.pending.keys()]) this.#enqueue(entry, id, true, resultText);
    if (entry.importing === 0) return this.#finishNow(entry, state, resultText, reason);
    void entry.chain.then(() => this.#finishNow(entry, state, resultText, reason));
  }

  #finishNow(entry: Entry, state: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    if (entry.done) return;
    const text = resultText === null || resultText === "" ? undefined : cap(resultText, AGENT_CALL_LIMITS.resultMaxChars);
    const current = this.#state(entry);
    if (current !== null && isTerminalCallState(current)) { this.#release(entry); return; }
    this.#move(entry.callId, state, { ...(reason === null ? {} : { reason }), ...(text === undefined ? {} : { resultText: text }) });
    if (text !== undefined) this.#record(entry, "result", text);
    this.#release(entry);
  }

  #fail(input: { callId: string; userId: string }, reason: Reason): void {
    this.#move(input.callId, "failed", { reason });
  }

  /** Keeps the current state and only notes why a cancel did not take effect. */
  #keepWithReason(entry: { callId: string; userId: string }, reason: "cancel_refused" | "cancel_unconfirmed"): void {
    try {
      const record = this.#store.get(entry.userId, entry.callId);
      if (record === null || isTerminalCallState(record.state)) return;
      this.#store.transition(entry.callId, record.state, { now: this.#now(), reason, ...(record.question === null ? {} : { question: record.question }) });
    } catch { /* best effort */ }
    try { this.#onChange(entry.callId); } catch { /* ignore */ }
  }

  #record(entry: Entry, purpose: "question" | "result", text: string): void {
    try { this.#store.appendMessage({ callId: entry.callId, userId: entry.userId, direction: "from_child", purpose, text, now: this.#now() }); } catch { /* transcript is best effort */ }
  }

  /** Ends all activity of one call; a late event can no longer change anything. */
  #release(entry: Entry): void {
    entry.done = true;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.abort.abort();
    this.#entries.delete(entry.callId);
  }

  // ------------------------------------------------------------------ setup

  #track(input: Pick<A2aStartInput, "callId" | "userId" | "target" | "deadlineAt">, client: Client, armTimer = true): Entry {
    const entry: Entry = { callId: input.callId, userId: input.userId, target: input.target, client, deadlineAt: input.deadlineAt, taskId: null, contextId: null,
      artifacts: new Map(), pending: new Map(), queued: new Set(), deferred: new Map(), chain: Promise.resolve(), importing: 0, abort: new AbortController(), timer: undefined, cancelRequested: false, timedOut: false, done: false, staleGuard: false, streaming: false };
    if (armTimer && input.deadlineAt !== null) entry.timer = setTimeout(() => void this.#expire(entry), Math.max(0, input.deadlineAt - this.#now()));
    this.#entries.set(input.callId, entry);
    return entry;
  }

  /** The caller's deadline passed: ask the remote to stop (best effort) and fail the call; never wait on the remote for it. */
  async #expire(entry: Entry): Promise<void> {
    if (entry.done) return;
    entry.timedOut = true;
    const taskId = entry.taskId;
    this.#finishNow(entry, "failed", null, "remote_timeout");
    if (taskId !== null) { try { await entry.client.cancelTask({ tenant: "", id: taskId, metadata: undefined }, { signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) }); } catch { /* best effort */ } }
  }

  async #client(target: A2aTarget): Promise<Client> {
    const key = `${target.ownerAccountId}/${target.agentId}|${target.cardUrl}`;
    const cached = this.#clients.get(key);
    if (cached !== undefined && cached.expires > this.#now()) return cached.client;
    const card = validateCardUrl(target.cardUrl, this.#allowLoopback);
    if (card === null) throw new SetupError("remote_card_invalid");
    const outcome: { failure: Failure | null } = { failure: null };
    const refusal = { refused: false };
    const fetchImpl = this.#guardedFetch(card, target, outcome, refusal);
    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl }), new RestTransportFactory({ fetchImpl })],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
    }));
    let client: Client;
    try { client = await factory.createFromUrl(card.href, ""); }
    catch { throw new SetupError(outcome.failure === "unreachable" ? "remote_unreachable" : "remote_card_invalid"); }
    for (const [k, v] of this.#clients) if (v.expires <= this.#now()) this.#clients.delete(k);
    this.#refusals.set(client, refusal);
    this.#clients.set(key, { client, expires: this.#now() + CLIENT_TTL_MS });
    return client;
  }

  /**
   * One fetch for the card and every RPC: applies the URL policy to each request (the card may point elsewhere), sends
   * the bearer token only to the card's own origin, never follows redirects, and bounds the card by size and time.
   */
  #guardedFetch(card: URL, target: A2aTarget, outcome: { failure: Failure | null }, refusal: { refused: boolean }): typeof fetch {
    return Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const requestUrl = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
      const isCard = requestUrl.href === card.href && (init?.method ?? "GET").toUpperCase() === "GET";
      const refuse = (failure: Failure): never => { outcome.failure = failure; refusal.refused = true; throw new Error("a2a_url_refused"); };
      if (validateCardUrl(requestUrl.href, this.#allowLoopback) === null) refuse(isCard ? "card_invalid" : "unreachable");
      const decision = await this.#policy(requestUrl);
      // A name that does not resolve is an unreachable peer; every other refusal means the address itself is not allowed.
      if (decision !== "ok") refuse(decision === "resolve" || !isCard ? "unreachable" : "card_invalid");
      const headers = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
      if (target.auth === "bearer" && requestUrl.origin === card.origin) {
        const token = this.#token(target.ownerAccountId, target.agentId);
        if (!token) throw new SetupError("remote_auth_missing");
        headers.set("Authorization", `Bearer ${token}`);
      }
      const signal = isCard ? (init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)]) : AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)) : init?.signal;
      let response: Response;
      try { response = await this.#fetch(requestUrl.href, { ...init, headers, redirect: "error", ...(signal ? { signal } : {}) }); }
      catch (error) { if (isCard) outcome.failure = "unreachable"; throw error; }
      if (!isCard) return response;
      if (!response.ok) { outcome.failure = "unreachable"; return response; }
      const bytes = await readCapped(response, A2A_CARD_MAX_BYTES);
      if (bytes === null) { outcome.failure = "card_invalid"; throw new Error("a2a_card_too_large"); }
      return new Response(bytes, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json" } });
    }, { preconnect: () => undefined }) as typeof fetch;
  }
}

type SendRequest = ReturnType<typeof buildRequest>;
/** Optional caller context must never consume the receiving task's input budget. */
function initialAwareness(text: string, attachments: A2aAttachment[]): Part[] {
  const awareness = commonAgentAwareness({ mode: "external", message: text });
  // Match the VoxLoom peer's inline text/data rendering. File imports append a reference section: reserve
  // their full supplied name/URL plus enough for its fixed wording and revision id, without sending that reserve.
  const rendered = [text, ...attachments.map(item => item.kind === "text" ? item.text
    : item.kind === "json" ? `结构化数据（JSON）：\n\`\`\`json\n${JSON.stringify(item.data, null, 2)}\n\`\`\``
    : `${item.name} ${item.kind === "url" ? item.url : ""} ${"x".repeat(256)}`), awareness].filter(part => part !== "").join("\n\n").trim();
  if (!personalTaskCreateSchema.shape.input.safeParse(rendered).success) return [];
  return [{ content: { $case: "text", value: awareness }, metadata: undefined, filename: "voxloom-context.txt", mediaType: "text/plain" }];
}

function buildRequest(text: string, taskId: string, contextId: string, attachments: A2aAttachment[] = []) {
  const extra: Part[] = attachments.map(item => item.kind === "text"
    ? { content: { $case: "text", value: item.text }, metadata: undefined, filename: item.name, mediaType: "text/plain" }
    : item.kind === "json" ? { content: { $case: "data", value: item.data }, metadata: undefined, filename: item.name, mediaType: "application/json" }
    : item.kind === "url" ? { content: { $case: "url", value: item.url }, metadata: undefined, filename: item.name, mediaType: item.mediaType }
    : { content: { $case: "raw", value: Buffer.from(item.bytes) }, metadata: undefined, filename: item.name, mediaType: item.mediaType });
  const message: Message = { messageId: randomUUID(), contextId, taskId, role: Role.ROLE_USER,
    // A2A has no system-instruction role or caller-tool bridge. Send only the static product boundary as a
    // separate text part on first admission, keeping user input and authorized attachments unchanged.
    // Follow-ups already have that context and must retain the receiver's full question-answer budget.
    parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "" }, ...extra,
      ...(taskId === "" && contextId === "" ? initialAwareness(text, attachments) : [])],
    metadata: undefined, extensions: [], referenceTaskIds: [] };
  return { tenant: "", message, configuration: undefined, metadata: undefined };
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
/** A uuid-shaped, deterministic id (same call, artifact and part always give the same one). */
const uuidFrom = (seed: string): string => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const validMedia = (value: string | undefined): string | null => {
  const base = (value ?? "").split(";")[0]!.trim().toLowerCase();
  return base.length >= 3 && base.length <= 120 && MEDIA_TYPE.test(base) ? base : null;
};
/** Artifact names obey the local naming rule (no separators or control characters). */
const safeName = (value: string | undefined, fallback: string): string => {
  const cleaned = (value ?? "").replace(/[\/\\\u0000-\u001f\u007f-\u009f]/gu, "_").trim();
  const name = cleaned.isWellFormed() ? cleaned.slice(0, AGENT_ARTIFACT_LIMITS.nameMaxChars) : "";
  return name === "" ? fallback : name;
};
/** The card address without credentials, query or fragment: provenance, not a way back in. */
const cardIdentity = (raw: string): string => { try { const u = new URL(raw); return `${u.origin}${u.pathname}`; } catch { return ""; } };
/** A url worth showing to the caller: https, no credentials, bounded; the fragment is dropped. */
const referenceUrl = (raw: string): string | undefined => {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || raw.length > A2A_CARD_URL_MAX) return undefined;
    u.hash = "";
    return u.href;
  } catch { return undefined; }
};

class SetupError extends Error { constructor(readonly reason: Reason) { super(reason); } }
class UnknownSubmission extends Error { constructor() { super("submission_unknown"); } }

async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

function isNotCancelable(error: unknown): boolean {
  const e = error as { code?: unknown; name?: unknown } | null;
  return e?.code === -32002 || (typeof e?.name === "string" && /NotCancelable/i.test(e.name));
}
