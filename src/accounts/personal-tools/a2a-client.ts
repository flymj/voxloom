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
import { isDisallowedSpecialAddress, isLoopback, isPrivateAddress, resolveAndCheckOutboundUrl, type NetPolicyDecision } from "./net-policy.ts";
import { A2aTlsError, createPinnedTlsFetch, normalizeCertPin } from "./a2a-tls.ts";
import { a2aAuthorityOf, parseP2pA2aUrl, p2pA2aCardUrl } from "../../p2p/a2a-card.ts";
import { normalizeRelayCertPin, normalizeRelayUrl } from "../../p2p/crypto.ts";
import { isPublicKey } from "../../groups/identity.ts";
import type { P2pDialTarget } from "../../p2p/transport.ts";
import { commonAgentAwareness } from "../../runtime/agent-awareness.ts";
import { personalTaskCreateSchema } from "./http-contract.ts";

export interface A2aP2pConfig {
  publicKey: string;
  relayUrl: string;
  relayCertPin?: string;
  dial: (target: P2pDialTarget) => typeof fetch;
}

export interface A2aTargetPolicy {
  certPin?: string;
  allowPrivate?: boolean;
  peerPublicKey?: string;
  relayUrl?: string;
  relayCertPin?: string;
}

export interface A2aTarget {
  ownerAccountId: string;
  agentId: string;
  cardUrl: string;
  auth: "none" | "bearer";
  certPin?: string;
  allowPrivate?: boolean;
  peerPublicKey?: string;
  relayUrl?: string;
  relayCertPin?: string;
}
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
  /** Look up stored TLS pin / private-LAN / P2P policy on restart reconciliation when rebuilding from agent_calls rows. */
  targetPolicy?: (ownerAccountId: string, agentId: string) => A2aTargetPolicy | null;
  /** Builds a P2P key-dialed `fetch` for `vxp2p://` A2A peers. */
  p2pFetchFor?: (target: P2pDialTarget) => typeof fetch;
  /** Remote calls handled by another transport are reconciled by its own adapter. */
  skipReconcile?: (callId: string) => boolean;
  /** Wakes the coordinator's waiters after every state change. */
  onChange?: (callId: string) => void;
  now?: () => number;
  fetch?: typeof fetch;
  /** Test seam for the address policy's DNS lookup (defaults to the system resolver). */
  netResolve?: (hostname: string) => Promise<string[]>;
  /** Polling cadence when no stream is available; tests shorten it. */
  pollMs?: number;
}

export interface A2aPreviewResult {
  name: string;
  description: string;
  host: string;
  cardUrl: string;
  skills: Array<{ id: string; name: string; description: string }>;
  streaming: boolean;
  auth: "none" | "bearer";
  keyVerified: boolean;
  isPrivateAddress: boolean;
  pinned: boolean;
}

export class A2aPreviewError extends Error {
  constructor(
    readonly code: "invalid_request" | "private_address_denied" | "pin_mismatch" | "cert_expired" | "redirect_refused" | "unreachable" | "card_invalid",
    message: string,
    readonly isPrivateAddress = false,
  ) {
    super(message);
    this.name = "A2aPreviewError";
  }
}

export const A2A_CARD_URL_MAX = 2_048;
export const A2A_CARD_MAX_BYTES = 256 * 1024;
export const A2A_CARD_TIMEOUT_MS = 15_000;
const CLIENT_TTL_MS = 10 * 60_000;
const QUESTION_MAX = 6_000;
/** One remote download: the whole import path is bounded by this. */
export const A2A_IMPORT_TIMEOUT_MS = 30_000;
export const A2A_PARTS_PER_ARTIFACT_MAX = 16;
const PARTS_PER_ARTIFACT_MAX = A2A_PARTS_PER_ARTIFACT_MAX;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;
export type A2aUrlFetchResult =
  | { kind: "ok"; bytes: Uint8Array; mediaType: string }
  | { kind: "too_large"; size: number }
  | { kind: "refused" | "failed" };
/** Decisions per scheme+host are reused this long, so one call does not resolve the same name for every request. */
const POLICY_TTL_MS = 60_000;

/**
 * Synchronous pre-check: http and https alike, no credentials, never link-local/metadata/multicast, and no private literal
 * address unless `options.allowPrivate === true`. Names are resolved and judged by the address policy at fetch time (`#policy`).
 */
export function validateCardUrl(raw: string, options: { allowPrivate?: boolean } = {}): URL | null {
  if (typeof raw !== "string" || raw === "" || raw.length > A2A_CARD_URL_MAX) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal) !== 0) {
    if (isDisallowedSpecialAddress(literal)) return null;
    if (isPrivateAddress(literal) && !isLoopback(literal) && options.allowPrivate !== true) return null;
  }
  return url;
}

type PolicyResolution = { decision: NetPolicyDecision; addresses: string[]; hasPrivateAddress: boolean };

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
  readonly #targetPolicy: A2aAdapterOptions["targetPolicy"];
  readonly #p2pFetchFor: A2aAdapterOptions["p2pFetchFor"];
  readonly #onChange: (callId: string) => void;
  readonly #skipReconcile: NonNullable<A2aAdapterOptions["skipReconcile"]>;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  readonly #hasCustomFetch: boolean;
  readonly #pollMs: number;
  readonly #netResolve: A2aAdapterOptions["netResolve"];
  readonly #policyCache = new Map<string, PolicyResolution & { expires: number }>();
  /** Per client: set when the address policy refused a request, so a send that never left is reported as unreachable, not unknown. */
  readonly #refusals = new WeakMap<Client, { refused: boolean }>();
  readonly #artifacts: NonNullable<A2aAdapterOptions["artifacts"]> | null;
  readonly #clients = new Map<string, { client: Client; expires: number }>();
  readonly #entries = new Map<string, Entry>();
  /** Aborted by close(): a running reconcile stops without touching the (closing) store. */
  readonly #life = new AbortController();

  constructor(options: A2aAdapterOptions) {
    this.#store = options.store; this.#token = options.token; this.#targetPolicy = options.targetPolicy;
    this.#p2pFetchFor = options.p2pFetchFor;
    this.#onChange = options.onChange ?? (() => undefined);
    this.#skipReconcile = options.skipReconcile ?? (() => false);
    this.#now = options.now ?? Date.now;
    this.#hasCustomFetch = options.fetch !== undefined;
    this.#fetch = options.fetch ?? fetch; this.#pollMs = options.pollMs ?? 2_000; this.#netResolve = options.netResolve;
    this.#artifacts = options.artifacts ?? null;
  }

  validateCardUrl(url: string, options?: { allowPrivate?: boolean }): boolean { return validateCardUrl(url, options) !== null; }

  async #policy(url: URL, allowPrivate = false): Promise<PolicyResolution> {
    const key = `${allowPrivate ? "priv" : "pub"}:${url.protocol}//${url.host}`, now = this.#now();
    const hit = this.#policyCache.get(key);
    if (hit !== undefined && hit.expires > now) return hit;
    const resolved = await resolveAndCheckOutboundUrl(url, { allowPrivate, ...(this.#netResolve === undefined ? {} : { resolve: this.#netResolve }) });
    for (const [k, v] of this.#policyCache) if (v.expires <= now) this.#policyCache.delete(k);
    const entry = { ...resolved, expires: now + POLICY_TTL_MS };
    this.#policyCache.set(key, entry);
    return entry;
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
    const target: A2aTarget = {
      ownerAccountId: record.targetOwnerAccountId, agentId: record.targetAgentId, cardUrl: record.remoteCardUrl, auth: record.remoteAuth,
      ...(this.#targetPolicy?.(record.targetOwnerAccountId, record.targetAgentId) ?? {}),
    };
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
    const rows = this.#store.listOpenRemote().filter(record => !this.#entries.has(record.callId) && !this.#skipReconcile(record.callId));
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
        // Provenance may name a loopback origin too; the caller-facing reference never does.
        const origin = validateCardUrl(content.value, { allowPrivate: entry.target.allowPrivate === true });
        const recorded = origin === null ? undefined : (origin.hash = "", origin.href);
        const fetched = await this.#fetchUrl(entry, content.value);
        if (fetched.kind === "ok") save("file", name, mediaType ?? validMedia(fetched.mediaType) ?? "application/octet-stream", { bytes: fetched.bytes, sha256: sha256Hex(fetched.bytes) }, recorded, at, fetched.bytes.byteLength);
        else this.#reference(entry, artifactId, at, name, mediaType ?? "application/octet-stream", fetched.kind === "too_large" ? fetched.size : 0, shown);
      }
    }
    // No wake-up here: waiters wake on state changes only (a wake without one ends a blocking wait early).
  }

  /**
   * Downloads a url part under the same policy as the card: http or https, no credentials in the URL,
   * the card's own origin only, no redirects, bounded by size and time. The bearer goes along only because the origin is the target's.
   */
  #p2pFor(target: A2aTarget): A2aP2pConfig | undefined {
    const parsed = parseP2pA2aUrl(target.cardUrl);
    if (parsed === null || this.#p2pFetchFor === undefined) return undefined;
    const policy = this.#targetPolicy?.(target.ownerAccountId, target.agentId);
    const publicKey = target.peerPublicKey || policy?.peerPublicKey || "";
    const relayUrl = target.relayUrl || policy?.relayUrl || "";
    const relayCertPin = target.relayCertPin || policy?.relayCertPin || undefined;
    if (publicKey === "" || relayUrl === "") return undefined;
    return { publicKey, relayUrl, ...(relayCertPin === undefined ? {} : { relayCertPin }), dial: this.#p2pFetchFor };
  }

  async #fetchUrl(entry: Entry, raw: string): Promise<A2aUrlFetchResult> {
    const p2p = this.#p2pFor(entry.target);
    return await fetchGuardedA2aUrl({
      rawUrl: raw,
      cardUrl: entry.target.cardUrl,
      auth: entry.target.auth,
      token: () => this.#token(entry.target.ownerAccountId, entry.target.agentId),
      ...(entry.target.certPin === undefined ? {} : { certPin: entry.target.certPin }),
      allowPrivate: entry.target.allowPrivate === true,
      ...(p2p === undefined ? {} : { p2p }),
      policy: (url, priv) => this.#policy(url, priv),
      fetch: this.#fetch,
      signal: entry.abort.signal,
      now: this.#now,
    });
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
    const pin = target.certPin ?? "";
    const allowPrivate = target.allowPrivate === true;
    const p2p = this.#p2pFor(target);
    const key = `${target.ownerAccountId}/${target.agentId}|${target.cardUrl}|${pin}|${allowPrivate ? "1" : "0"}|${p2p?.relayUrl ?? ""}|${p2p?.relayCertPin ?? ""}`;
    const cached = this.#clients.get(key);
    if (cached !== undefined && cached.expires > this.#now()) return cached.client;
    const refusal = { refused: false };
    const { client } = await resolveGuardedA2aClient({
      cardUrl: target.cardUrl,
      auth: target.auth,
      token: () => this.#token(target.ownerAccountId, target.agentId),
      ...(pin === "" ? {} : { certPin: pin }),
      allowPrivate,
      ...(p2p === undefined ? {} : { p2p }),
      policy: (url, priv) => this.#policy(url, priv),
      fetch: this.#fetch,
      now: this.#now,
      onRefuse: () => { refusal.refused = true; },
    });
    for (const [k, v] of this.#clients) if (v.expires <= this.#now()) this.#clients.delete(k);
    this.#refusals.set(client, refusal);
    this.#clients.set(key, { client, expires: this.#now() + CLIENT_TTL_MS });
    return client;
  }
}

function wellKnownCardFallback(card: URL): URL | null {
  if (card.pathname.toLowerCase().endsWith(".json")) return null;
  const trimmed = card.pathname.replace(/\/+$/u, "");
  return new URL(`${a2aAuthorityOf(card)}${trimmed}/.well-known/agent-card.json${card.search}`);
}

const P2P_INTERNAL_ORIGIN = "https://p2p.internal";

function rewriteP2pCardInterfaces(bytes: Uint8Array, engineId: string): Uint8Array {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const prefix = `vxp2p://${engineId}`;
    if (Array.isArray(parsed.supportedInterfaces)) {
      parsed.supportedInterfaces = parsed.supportedInterfaces.map(item => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
        const entry = item as Record<string, unknown>;
        if (typeof entry.url === "string" && entry.url.startsWith(`${prefix}/`)) {
          return { ...entry, url: `${P2P_INTERNAL_ORIGIN}${entry.url.slice(prefix.length)}` };
        }
        return item;
      });
    }
    return new TextEncoder().encode(JSON.stringify(parsed));
  } catch {
    return bytes;
  }
}

export async function resolveGuardedA2aClient(options: {
  cardUrl: string;
  auth: "none" | "bearer";
  token: () => string | null;
  certPin?: string;
  allowPrivate?: boolean;
  p2p?: A2aP2pConfig;
  policy?: (url: URL, allowPrivate: boolean) => Promise<PolicyResolution>;
  netResolve?: (hostname: string) => Promise<string[]>;
  fetch?: typeof fetch;
  now?: () => number;
  onRefuse?: () => void;
  onStatus?: (kind: "card" | "rpc", status: number) => void;
}): Promise<{ client: Client; cardUrl: string; isPrivateAddress: boolean }> {
  const allowPrivate = options.allowPrivate === true;
  const now = options.now ?? Date.now;
  const baseFetch = options.fetch ?? fetch;
  const resolvePolicy = options.policy ?? ((url: URL, priv: boolean) =>
    resolveAndCheckOutboundUrl(url, { allowPrivate: priv, ...(options.netResolve === undefined ? {} : { resolve: options.netResolve }) }));

  const parsedP2p = parseP2pA2aUrl(options.cardUrl);
  if (parsedP2p !== null) {
    if (options.certPin !== undefined && options.certPin !== "") throw new SetupError("remote_card_invalid");
    const p2p = options.p2p;
    if (p2p === undefined || !isPublicKey(p2p.publicKey)) throw new SetupError("remote_card_invalid");
    const relayUrl = normalizeRelayUrl(p2p.relayUrl);
    if (relayUrl === null) throw new SetupError("remote_card_invalid");
    const relayCertPin = p2p.relayCertPin === undefined ? undefined : normalizeRelayCertPin(p2p.relayCertPin);
    if (p2p.relayCertPin !== undefined && p2p.relayCertPin !== "" && relayCertPin === undefined) throw new SetupError("remote_card_invalid");
    const relayCheck = await resolvePolicy(new URL(relayUrl), allowPrivate);
    if (relayCheck.decision !== "ok") throw new SetupError(relayCheck.decision === "private" ? "remote_unreachable" : "remote_card_invalid");
    const p2pFetch = p2p.dial({
      engineId: parsedP2p.engineId,
      publicKey: p2p.publicKey,
      origin: parsedP2p.authority,
      relayUrl,
      ...(relayCertPin === undefined ? {} : { relayCertPin }),
    });
    const canonicalP2pUrl = p2pA2aCardUrl(parsedP2p.engineId, parsedP2p.agentId);
    let activeCard = new URL(`${P2P_INTERNAL_ORIGIN}${parsedP2p.pathname}`);
    let lastCardStatus: number | null = null;
    let lastError: unknown = null;
    const outcome: { failure: Failure | null } = { failure: null };
    const fetchImpl = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const requestUrl = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
      const isCard = requestUrl.href === activeCard.href && (init?.method ?? "GET").toUpperCase() === "GET";
      if (requestUrl.origin !== P2P_INTERNAL_ORIGIN) {
        outcome.failure = isCard ? "card_invalid" : "unreachable";
        options.onRefuse?.();
        throw new Error("a2a_url_refused");
      }
      const headers = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
      if (options.auth === "bearer") {
        const token = options.token();
        if (!token) throw new SetupError("remote_auth_missing");
        headers.set("Authorization", `Bearer ${token}`);
      }
      const signal = isCard ? (init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)]) : AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)) : init?.signal;
      const targetUrl = `${parsedP2p.authority}${requestUrl.pathname}${requestUrl.search}`;
      let response: Response;
      try { response = await p2pFetch(targetUrl, { ...init, headers, redirect: "error", ...(signal ? { signal } : {}) }); }
      catch (error) { lastError = error; if (isCard) outcome.failure = "unreachable"; throw error; }
      options.onStatus?.(isCard ? "card" : "rpc", response.status);
      if (!isCard) return response;
      lastCardStatus = response.status;
      if (!response.ok) { outcome.failure = "unreachable"; return response; }
      const bytes = await readCapped(response, A2A_CARD_MAX_BYTES);
      if (bytes === null) { outcome.failure = "card_invalid"; throw new Error("a2a_card_too_large"); }
      return new Response(rewriteP2pCardInterfaces(bytes, parsedP2p.engineId), { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json" } });
    }, { preconnect: () => undefined }) as typeof fetch;

    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl }), new RestTransportFactory({ fetchImpl })],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
    }));
    try {
      const client = await factory.createFromUrl(activeCard.href, "");
      return { client, cardUrl: canonicalP2pUrl, isPrivateAddress: relayCheck.hasPrivateAddress };
    } catch (err) {
      if (lastError === null) lastError = err;
      const fallback = (lastCardStatus === 404 || lastCardStatus === 405) ? wellKnownCardFallback(activeCard) : null;
      if (fallback !== null) {
        activeCard = fallback;
        outcome.failure = null;
        try {
          const client = await factory.createFromUrl(activeCard.href, "");
          return { client, cardUrl: canonicalP2pUrl, isPrivateAddress: relayCheck.hasPrivateAddress };
        } catch (err2) {
          lastError = err2;
        }
      }
      if (lastError instanceof A2aTlsError) throw lastError;
      throw new SetupError(outcome.failure === "unreachable" ? "remote_unreachable" : "remote_card_invalid");
    }
  }

  const card = validateCardUrl(options.cardUrl, { allowPrivate });
  if (card === null) throw new SetupError("remote_card_invalid");
  const normalizedPin = options.certPin === undefined || options.certPin === "" ? null : normalizeCertPin(options.certPin);
  if (options.certPin !== undefined && options.certPin !== "" && normalizedPin === null) throw new SetupError("remote_card_invalid");
  if (normalizedPin !== null && card.protocol !== "https:") throw new SetupError("remote_card_invalid");

  let isPrivateAddress = false;
  let activeCard = card;
  let lastCardStatus: number | null = null;
  let lastError: unknown = null;
  const outcome: { failure: Failure | null } = { failure: null };

  const fetchImpl = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const requestUrl = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const isCard = requestUrl.href === activeCard.href && (init?.method ?? "GET").toUpperCase() === "GET";
    const refuse = (failure: Failure): never => { outcome.failure = failure; options.onRefuse?.(); throw new Error("a2a_url_refused"); };
    if (validateCardUrl(requestUrl.href, { allowPrivate }) === null) refuse(isCard ? "card_invalid" : "unreachable");
    const resolved = await resolvePolicy(requestUrl, allowPrivate);
    if (resolved.hasPrivateAddress) isPrivateAddress = true;
    if (resolved.decision !== "ok") refuse(resolved.decision === "resolve" || !isCard ? "unreachable" : "card_invalid");
    if (normalizedPin !== null && (requestUrl.protocol !== "https:" || requestUrl.origin !== activeCard.origin)) {
      refuse(isCard ? "card_invalid" : "unreachable");
    }
    const headers = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
    if (options.auth === "bearer" && requestUrl.origin === activeCard.origin) {
      const token = options.token();
      if (!token) throw new SetupError("remote_auth_missing");
      headers.set("Authorization", `Bearer ${token}`);
    }
    const signal = isCard ? (init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)]) : AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)) : init?.signal;
    const doFetch = normalizedPin !== null
      ? createPinnedTlsFetch({ certPin: normalizedPin, ...(resolved.addresses[0] === undefined ? {} : { resolvedAddress: resolved.addresses[0] }), expectedOrigin: activeCard.origin, now })
      : baseFetch;
    let response: Response;
    try { response = await doFetch(requestUrl.href, { ...init, headers, redirect: "error", ...(signal ? { signal } : {}) }); }
    catch (error) { lastError = error; if (isCard) outcome.failure = "unreachable"; throw error; }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const err = new A2aTlsError("redirect_refused", "A2A requests do not follow redirects.");
      lastError = err;
      refuse(isCard ? "card_invalid" : "unreachable");
    }
    options.onStatus?.(isCard ? "card" : "rpc", response.status);
    if (!isCard) return response;
    lastCardStatus = response.status;
    if (!response.ok) { outcome.failure = "unreachable"; return response; }
    const bytes = await readCapped(response, A2A_CARD_MAX_BYTES);
    if (bytes === null) { outcome.failure = "card_invalid"; throw new Error("a2a_card_too_large"); }
    return new Response(bytes, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json" } });
  }, { preconnect: () => undefined }) as typeof fetch;

  const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    transports: [new JsonRpcTransportFactory({ fetchImpl }), new RestTransportFactory({ fetchImpl })],
    cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
  }));

  try {
    const client = await factory.createFromUrl(activeCard.href, "");
    return { client, cardUrl: activeCard.href, isPrivateAddress };
  } catch (err) {
    if (lastError === null) lastError = err;
    const fallback = (lastCardStatus === 404 || lastCardStatus === 405) ? wellKnownCardFallback(card) : null;
    if (fallback !== null) {
      activeCard = fallback;
      outcome.failure = null;
      try {
        const client = await factory.createFromUrl(activeCard.href, "");
        return { client, cardUrl: activeCard.href, isPrivateAddress };
      } catch (err2) {
        lastError = err2;
      }
    }
    if (lastError instanceof A2aTlsError) throw lastError;
    throw new SetupError(outcome.failure === "unreachable" ? "remote_unreachable" : "remote_card_invalid");
  }
}

function cardRequiresBearer(card: { securitySchemes?: Record<string, unknown>; securityRequirements?: Array<unknown> }): boolean {
  const schemes = card.securitySchemes ?? {};
  for (const entry of Object.values(schemes)) {
    const scheme = (entry as { scheme?: { $case?: string; value?: { scheme?: string } }; type?: string; schemeName?: string } | null)?.scheme;
    if (scheme?.$case === "httpAuthSecurityScheme" && String(scheme.value?.scheme ?? "").toLowerCase() === "bearer") return true;
    const flat = entry as { type?: unknown; scheme?: unknown } | null;
    if (flat?.type === "http" && String(flat.scheme ?? "").toLowerCase() === "bearer") return true;
  }
  return Array.isArray(card.securityRequirements) && card.securityRequirements.length > 0 && Object.keys(schemes).length > 0;
}

/**
 * Fetches an external A2A Agent Card under full net-policy & optional TLS pin checks, and when a bearer token is
 * given performs a side-effect-free GetTask probe to verify the key without starting any remote task or leaking secrets.
 */
export async function previewA2aTarget(input: {
  cardUrl: string;
  token?: string;
  certPin?: string;
  allowPrivate?: boolean;
  peerPublicKey?: string;
  relayUrl?: string;
  relayCertPin?: string;
  p2pFetchFor?: (target: P2pDialTarget) => typeof fetch;
  netResolve?: (hostname: string) => Promise<string[]>;
  fetch?: typeof fetch;
  now?: () => number;
}): Promise<A2aPreviewResult> {
  const rawUrl = typeof input.cardUrl === "string" ? input.cardUrl.trim() : "";
  if (rawUrl === "" || rawUrl.length > A2A_CARD_URL_MAX) {
    throw new A2aPreviewError("invalid_request", "cardUrl must be a valid http, https, or vxp2p URL.");
  }
  const parsedP2p = parseP2pA2aUrl(rawUrl);
  const allowPrivate = input.allowPrivate === true;
  let parsedUrl: URL;
  let displayHost: string;
  let p2pConfig: A2aP2pConfig | undefined;
  let normalizedPin: string | null = null;
  let net: PolicyResolution;

  if (parsedP2p !== null) {
    if (typeof input.certPin === "string" && input.certPin.trim() !== "") {
      throw new A2aPreviewError("invalid_request", "certPin must not be set for a vxp2p Agent Card URL.");
    }
    const peerPublicKey = typeof input.peerPublicKey === "string" ? input.peerPublicKey.trim() : "";
    const relayUrl = normalizeRelayUrl(input.relayUrl);
    if (!isPublicKey(peerPublicKey) || relayUrl === null) {
      throw new A2aPreviewError("invalid_request", "A vxp2p Agent Card requires valid peerPublicKey and relayUrl.");
    }
    const relayCertPin = input.relayCertPin === undefined || input.relayCertPin === "" ? undefined : normalizeRelayCertPin(input.relayCertPin);
    if (input.relayCertPin !== undefined && input.relayCertPin !== "" && relayCertPin === undefined) {
      throw new A2aPreviewError("invalid_request", "relayCertPin must be a 64-character SHA-256 hex fingerprint.");
    }
    if (input.p2pFetchFor === undefined) {
      throw new A2aPreviewError("unreachable", "P2P relay transport is unavailable on this engine.");
    }
    parsedUrl = new URL(relayUrl);
    displayHost = parsedUrl.host;
    net = await resolveAndCheckOutboundUrl(parsedUrl, { allowPrivate, ...(input.netResolve === undefined ? {} : { resolve: input.netResolve }) });
    if (net.decision === "private") {
      throw new A2aPreviewError("private_address_denied", "The relay resolves to a private network address; allowPrivate: true is required.", true);
    }
    if (net.decision === "resolve") throw new A2aPreviewError("unreachable", "The P2P relay host could not be resolved.");
    if (net.decision !== "ok") throw new A2aPreviewError("invalid_request", "The P2P relay URL is not allowed by outbound policy.");
    p2pConfig = { publicKey: peerPublicKey, relayUrl, ...(relayCertPin === undefined ? {} : { relayCertPin }), dial: input.p2pFetchFor };
  } else {
    try { parsedUrl = new URL(rawUrl); } catch {
      throw new A2aPreviewError("invalid_request", "cardUrl must be a valid http or https URL.");
    }
    if (parsedUrl.username !== "" || parsedUrl.password !== "") {
      throw new A2aPreviewError("invalid_request", "cardUrl must not contain embedded credentials.");
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new A2aPreviewError("invalid_request", "cardUrl must use http or https.");
    }
    const rawPin = input.certPin === undefined ? "" : input.certPin.trim();
    normalizedPin = rawPin === "" ? null : normalizeCertPin(rawPin);
    if (rawPin !== "" && normalizedPin === null) {
      throw new A2aPreviewError("invalid_request", "certPin must be a 64-character SHA-256 hex fingerprint.");
    }
    if (normalizedPin !== null && parsedUrl.protocol !== "https:") {
      throw new A2aPreviewError("invalid_request", "certPin requires an https cardUrl.");
    }
    displayHost = parsedUrl.host;
    net = await resolveAndCheckOutboundUrl(parsedUrl, { allowPrivate, ...(input.netResolve === undefined ? {} : { resolve: input.netResolve }) });
    if (net.decision === "private") {
      throw new A2aPreviewError(
        "private_address_denied",
        "The A2A peer resolves to a private network address; explicit LAN confirmation (allowPrivate: true) is required.",
        true,
      );
    }
    if (net.decision === "resolve") throw new A2aPreviewError("unreachable", "The A2A host could not be resolved.");
    if (net.decision !== "ok") throw new A2aPreviewError("invalid_request", "The A2A cardUrl is not allowed by outbound policy.");
  }

  const rawToken = typeof input.token === "string" ? input.token : undefined;
  const hasToken = rawToken !== undefined && rawToken !== "";
  let rpcStatus: number | null = null;
  let cardStatus: number | null = null;
  let resolvedClient: Awaited<ReturnType<typeof resolveGuardedA2aClient>>;
  try {
    resolvedClient = await resolveGuardedA2aClient({
      cardUrl: parsedP2p !== null ? p2pA2aCardUrl(parsedP2p.engineId, parsedP2p.agentId) : parsedUrl.href,
      auth: hasToken ? "bearer" : "none",
      token: () => rawToken ?? null,
      ...(normalizedPin === null ? {} : { certPin: normalizedPin }),
      ...(p2pConfig === undefined ? {} : { p2p: p2pConfig }),
      allowPrivate,
      ...(input.netResolve === undefined ? {} : { netResolve: input.netResolve }),
      ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
      ...(input.now === undefined ? {} : { now: input.now }),
      onStatus: (kind, status) => {
        if (kind === "card") cardStatus = status;
        else rpcStatus = status;
      },
    });
  } catch (error) {
    if (error instanceof A2aTlsError) {
      if (error.code === "pin_mismatch") throw new A2aPreviewError("pin_mismatch", error.message);
      if (error.code === "cert_expired") throw new A2aPreviewError("cert_expired", error.message);
      if (error.code === "redirect_refused") throw new A2aPreviewError("redirect_refused", error.message);
      throw new A2aPreviewError("unreachable", error.message);
    }
    if (error instanceof SetupError) {
      throw new A2aPreviewError(
        error.reason === "remote_unreachable" ? "unreachable" : "card_invalid",
        cardStatus !== null && cardStatus >= 400
          ? `The remote A2A Agent Card returned HTTP ${cardStatus}.`
          : "The remote A2A Agent Card could not be fetched or validated.",
      );
    }
    throw new A2aPreviewError("unreachable", "The remote A2A peer could not be reached.");
  }

  const card = await resolvedClient.client.getAgentCard({ signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) });
  const auth: "none" | "bearer" = cardRequiresBearer(card as never) || hasToken ? "bearer" : "none";
  let keyVerified = auth === "none";
  if (hasToken) {
    try {
      await resolvedClient.client.getTask({ tenant: "", id: "__voxloom_preview_probe__", historyLength: 0 }, { signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) });
      keyVerified = rpcStatus !== 401 && rpcStatus !== 403;
    } catch (error) {
      if (error instanceof A2aTlsError) {
        if (error.code === "pin_mismatch") throw new A2aPreviewError("pin_mismatch", error.message);
        if (error.code === "cert_expired") throw new A2aPreviewError("cert_expired", error.message);
        if (error.code === "redirect_refused") throw new A2aPreviewError("redirect_refused", error.message);
      }
      keyVerified = rpcStatus === 200 || rpcStatus === 404;
    }
  }

  return {
    name: typeof card.name === "string" ? card.name : "",
    description: typeof card.description === "string" ? card.description : "",
    host: displayHost,
    cardUrl: resolvedClient.cardUrl,
    skills: Array.isArray(card.skills) ? card.skills.map(skill => ({
      id: typeof skill.id === "string" ? skill.id : "",
      name: typeof skill.name === "string" ? skill.name : "",
      description: typeof skill.description === "string" ? skill.description : "",
    })) : [],
    streaming: card.capabilities?.streaming === true,
    auth,
    keyVerified,
    isPrivateAddress: net.hasPrivateAddress || resolvedClient.isPrivateAddress,
    pinned: normalizedPin !== null,
  };
}

type SendRequest = ReturnType<typeof buildRequest>;
/** Optional caller context must never consume the receiving task's input budget. */
function initialAwareness(text: string, attachments: A2aAttachment[]): Part[] {
  const awareness = commonAgentAwareness({ mode: "external" });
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

/**
 * Downloads one A2A artifact URL under the exact same security policy as the Agent Card: http or https,
 * no credentials in the URL, same origin as `cardUrl`, outbound DNS/IP policy, optional leaf certificate pin,
 * no redirects, and bounded size + timeout.
 */
export async function fetchGuardedA2aUrl(options: {
  rawUrl: string;
  cardUrl: string;
  auth: "none" | "bearer";
  token: () => string | null;
  certPin?: string;
  allowPrivate?: boolean;
  p2p?: A2aP2pConfig;
  policy?: (url: URL, allowPrivate: boolean) => Promise<PolicyResolution>;
  netResolve?: (hostname: string) => Promise<string[]>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
  maxBytes?: number;
}): Promise<A2aUrlFetchResult> {
  const allowPrivate = options.allowPrivate === true;
  const maxBytes = options.maxBytes ?? AGENT_ARTIFACT_LIMITS.fileMaxBytes;
  const parsedP2pCard = parseP2pA2aUrl(options.cardUrl);
  if (parsedP2pCard !== null) {
    if (options.p2p === undefined || !options.rawUrl.startsWith(`${parsedP2pCard.authority}/`)) return { kind: "refused" };
    const relayUrl = normalizeRelayUrl(options.p2p.relayUrl);
    if (relayUrl === null || !isPublicKey(options.p2p.publicKey)) return { kind: "refused" };
    const resolvePolicy = options.policy ?? ((target: URL, priv: boolean) =>
      resolveAndCheckOutboundUrl(target, { allowPrivate: priv, ...(options.netResolve === undefined ? {} : { resolve: options.netResolve }) }));
    const relayCheck = await resolvePolicy(new URL(relayUrl), allowPrivate);
    if (relayCheck.decision !== "ok") return { kind: "refused" };
    try {
      const headers = new Headers();
      if (options.auth === "bearer") {
        const token = options.token();
        if (!token) return { kind: "refused" };
        headers.set("Authorization", `Bearer ${token}`);
      }
      const p2pFetch = options.p2p.dial({
        engineId: parsedP2pCard.engineId,
        publicKey: options.p2p.publicKey,
        origin: parsedP2pCard.authority,
        relayUrl,
        ...(options.p2p.relayCertPin === undefined ? {} : { relayCertPin: options.p2p.relayCertPin }),
      });
      const timeout = AbortSignal.timeout(A2A_IMPORT_TIMEOUT_MS);
      const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
      const response = await p2pFetch(options.rawUrl, { headers, redirect: "error", signal });
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel().catch(() => undefined); return { kind: "refused" }; }
      if (!response.ok) return { kind: "failed" };
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel().catch(() => undefined); return { kind: "too_large", size: declared }; }
      const bytes = await readCapped(response, maxBytes);
      if (bytes === null) return { kind: "too_large", size: 0 };
      return { kind: "ok", bytes, mediaType: (response.headers.get("content-type") ?? "").split(";")[0]!.trim() };
    } catch { return { kind: "failed" }; }
  }
  const url = validateCardUrl(options.rawUrl, { allowPrivate });
  const card = validateCardUrl(options.cardUrl, { allowPrivate });
  if (url === null || card === null || url.origin !== card.origin) return { kind: "refused" };
  const resolvePolicy = options.policy ?? ((target: URL, priv: boolean) =>
    resolveAndCheckOutboundUrl(target, { allowPrivate: priv, ...(options.netResolve === undefined ? {} : { resolve: options.netResolve }) }));
  const resolved = await resolvePolicy(url, allowPrivate);
  if (resolved.decision !== "ok") return { kind: "refused" };
  const rawPin = options.certPin ?? "";
  const pin = rawPin === "" ? null : normalizeCertPin(rawPin);
  if (rawPin !== "" && pin === null) return { kind: "refused" };
  if (pin !== null && url.protocol !== "https:") return { kind: "refused" };
  try {
    const headers = new Headers();
    if (options.auth === "bearer") {
      const token = options.token();
      if (!token) return { kind: "refused" };
      headers.set("Authorization", `Bearer ${token}`);
    }
    const doFetch = pin !== null
      ? createPinnedTlsFetch({ certPin: pin, ...(resolved.addresses[0] === undefined ? {} : { resolvedAddress: resolved.addresses[0] }), expectedOrigin: card.origin, now: options.now ?? Date.now })
      : (options.fetch ?? fetch);
    const timeout = AbortSignal.timeout(A2A_IMPORT_TIMEOUT_MS);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const response = await doFetch(url.href, { headers, redirect: "error", signal });
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel().catch(() => undefined); return { kind: "refused" }; }
    if (!response.ok) return { kind: "failed" };
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel().catch(() => undefined); return { kind: "too_large", size: declared }; }
    const bytes = await readCapped(response, maxBytes);
    if (bytes === null) return { kind: "too_large", size: 0 };
    return { kind: "ok", bytes, mediaType: (response.headers.get("content-type") ?? "").split(";")[0]!.trim() };
  } catch { return { kind: "failed" }; }
}

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
/** A uuid-shaped, deterministic id (same call, artifact and part always give the same one). */
const uuidFrom = (seed: string): string => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
export const validMedia = (value: string | undefined): string | null => {
  const base = (value ?? "").split(";")[0]!.trim().toLowerCase();
  return base.length >= 3 && base.length <= 120 && MEDIA_TYPE.test(base) ? base : null;
};
/** Artifact names obey the local naming rule (no separators or control characters). */
export const safeName = (value: string | undefined, fallback: string): string => {
  const cleaned = (value ?? "").replace(/[\/\\\u0000-\u001f\u007f-\u009f]/gu, "_").trim();
  const name = cleaned.isWellFormed() ? cleaned.slice(0, AGENT_ARTIFACT_LIMITS.nameMaxChars) : "";
  return name === "" ? fallback : name;
};
/** The card address without credentials, query or fragment: provenance, not a way back in. */
export const cardIdentity = (raw: string): string => { try { const u = new URL(raw); return `${a2aAuthorityOf(u)}${u.pathname}`; } catch { return ""; } };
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
