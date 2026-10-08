/**
 * Outbound A2A side of agent_call: sends one request to a remote A2A Agent, follows the remote task and mirrors its
 * progress into the collaboration store. Every failure becomes a state transition with a fixed reason code; nothing
 * here throws to the coordinator and no token, card URL or remote error text is ever logged or stored.
 * A submission whose outcome is unknown (no task id seen) is NEVER resent: it becomes state "unknown".
 */
import { randomUUID } from "node:crypto";
import { Role, TaskState } from "@a2a-js/sdk";
import type { Message, Part, StreamResponse, Task } from "@a2a-js/sdk";
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory } from "@a2a-js/sdk/client";
import type { Client } from "@a2a-js/sdk/client";
import { AGENT_CALL_LIMITS, isTerminalCallState, type AgentCallState } from "./agent-call-protocol.ts";
import type { PersonalCollaborationStore } from "./collaboration-store.ts";

export interface A2aTarget { ownerAccountId: string; agentId: string; cardUrl: string; auth: "none" | "bearer" }
export interface A2aStartInput { userId: string; callId: string; target: A2aTarget; message: string; deadlineAt: number }
export interface A2aAdapterOptions {
  store: PersonalCollaborationStore;
  token: (ownerAccountId: string, agentId: string) => string | null;
  /** Wakes the coordinator's waiters after every state change. */
  onChange?: (callId: string) => void;
  now?: () => number;
  allowInsecureLoopback?: boolean;
  fetch?: typeof fetch;
  /** Polling cadence when no stream is available; tests shorten it. */
  pollMs?: number;
}

export const A2A_CARD_URL_MAX = 2_048;
export const A2A_CARD_MAX_BYTES = 256 * 1024;
export const A2A_CARD_TIMEOUT_MS = 15_000;
const CLIENT_TTL_MS = 10 * 60_000;
const QUESTION_MAX = 6_000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** https only; plain http solely for loopback and only when the deployment opted in; no credentials in the URL. */
export function validateCardUrl(raw: string, allowInsecureLoopback: boolean): URL | null {
  if (typeof raw !== "string" || raw === "" || raw.length > A2A_CARD_URL_MAX) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && allowInsecureLoopback && LOOPBACK.has(url.hostname) ? url : null;
}

type Failure = "unreachable" | "card_invalid";
type Reason = "remote_unreachable" | "remote_card_invalid" | "remote_auth_missing";
interface Entry {
  callId: string; userId: string; target: A2aTarget; client: Client; deadlineAt: number;
  taskId: string | null; contextId: string | null;
  artifacts: Map<string, string[]>;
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
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class A2aCallAdapter {
  readonly #store: PersonalCollaborationStore;
  readonly #token: A2aAdapterOptions["token"];
  readonly #onChange: (callId: string) => void;
  readonly #now: () => number;
  readonly #allowLoopback: boolean;
  readonly #fetch: typeof fetch;
  readonly #pollMs: number;
  readonly #clients = new Map<string, { client: Client; expires: number }>();
  readonly #entries = new Map<string, Entry>();

  constructor(options: A2aAdapterOptions) {
    this.#store = options.store; this.#token = options.token; this.#onChange = options.onChange ?? (() => undefined);
    this.#now = options.now ?? Date.now;
    this.#allowLoopback = options.allowInsecureLoopback ?? process.env.VOXLOOM_A2A_ALLOW_INSECURE_LOOPBACK === "1";
    this.#fetch = options.fetch ?? fetch; this.#pollMs = options.pollMs ?? 2_000;
  }

  validateCardUrl(url: string): boolean { return validateCardUrl(url, this.#allowLoopback) !== null; }

  close(): void {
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
      await this.#send(entry, buildRequest(input.message, "", ""));
    } catch (error) {
      if (error instanceof SetupError) this.#fail(input, error.reason);
      else this.#move(input.callId, "unknown", { reason: "submission_unknown" });
    }
  }

  async sendInput(callId: string, message: string): Promise<void> {
    const entry = this.#entries.get(callId);
    if (entry === undefined || entry.done || entry.taskId === null || entry.contextId === null) throw new Error("a2a_no_task");
    entry.staleGuard = true;
    entry.abort = new AbortController();
    await this.#send(entry, buildRequest(message, entry.taskId, entry.contextId), true);
  }

  async cancel(callId: string): Promise<void> {
    const entry = this.#entries.get(callId);
    if (entry === undefined || entry.done || entry.taskId === null) return;
    entry.cancelRequested = true;
    try {
      const task = await entry.client.cancelTask({ tenant: "", id: entry.taskId, metadata: undefined });
      if (task.status?.state === TaskState.TASK_STATE_CANCELED) this.#finish(entry, "cancelled", null, "caller_cancelled");
      else this.#applyTask(entry, task);
    } catch (error) {
      entry.cancelRequested = false;
      this.#keepWithReason(entry, isNotCancelable(error) ? "cancel_refused" : "cancel_unconfirmed");
    }
  }

  // ------------------------------------------------------------------ sending / consuming

  /** Opens the request and handles the first event inline; the remaining events are drained in the background. */
  async #send(entry: Entry, request: SendRequest, followUp = false): Promise<void> {
    const options = { signal: entry.abort.signal };
    const card = await entry.client.getAgentCard(options).catch(() => null);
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

  /** Stream lost after the task id is known: poll until a final/interrupted state, the deadline or a caller cancel. */
  async #recover(entry: Entry): Promise<void> { if (!entry.done && !entry.abort.signal.aborted) await this.#poll(entry); }

  async #poll(entry: Entry): Promise<void> {
    while (!entry.done && entry.taskId !== null) {
      await sleep(this.#pollMs);
      if (entry.done || entry.timedOut) return;
      try {
        const task = await entry.client.getTask({ tenant: "", id: entry.taskId, historyLength: 0 }, { signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) });
        entry.staleGuard = false;
        this.#applyTask(entry, task);
        if (this.#interrupted(entry)) return;
      } catch { /* transient: keep polling until the deadline */ }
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
        return;
      }
    }
  }

  #applyTask(entry: Entry, task: Task): void {
    this.#bind(entry, task.id, task.contextId);
    if (task.artifacts.length > 0) { entry.artifacts.clear(); for (const artifact of task.artifacts) entry.artifacts.set(artifact.artifactId, [textOf(artifact.parts)]); }
    const status = task.status;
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

  // ------------------------------------------------------------------ store writes

  #move(callId: string, state: AgentCallState, patch: { reason?: string; resultText?: string; question?: string }): void {
    try { this.#store.transition(callId, state, { now: this.#now(), ...patch }); } catch { /* terminal or gone: the first outcome stays */ }
    try { this.#onChange(callId); } catch { /* a waiter bug must not break the stream */ }
  }

  #finish(entry: Entry, state: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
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
  #keepWithReason(entry: Entry, reason: "cancel_refused" | "cancel_unconfirmed"): void {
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

  #track(input: A2aStartInput, client: Client): Entry {
    const entry: Entry = { callId: input.callId, userId: input.userId, target: input.target, client, deadlineAt: input.deadlineAt, taskId: null, contextId: null,
      artifacts: new Map(), abort: new AbortController(), timer: undefined, cancelRequested: false, timedOut: false, done: false, staleGuard: false, streaming: false };
    entry.timer = setTimeout(() => void this.#expire(entry), Math.max(0, input.deadlineAt - this.#now()));
    this.#entries.set(input.callId, entry);
    return entry;
  }

  /** The caller's deadline passed: ask the remote to stop (best effort) and fail the call; never wait on the remote for it. */
  async #expire(entry: Entry): Promise<void> {
    if (entry.done) return;
    entry.timedOut = true;
    const taskId = entry.taskId;
    this.#finish(entry, "failed", null, "remote_timeout");
    if (taskId !== null) { try { await entry.client.cancelTask({ tenant: "", id: taskId, metadata: undefined }, { signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) }); } catch { /* best effort */ } }
  }

  async #client(target: A2aTarget): Promise<Client> {
    const key = `${target.ownerAccountId}/${target.agentId}|${target.cardUrl}`;
    const cached = this.#clients.get(key);
    if (cached !== undefined && cached.expires > this.#now()) return cached.client;
    const card = validateCardUrl(target.cardUrl, this.#allowLoopback);
    if (card === null) throw new SetupError("remote_card_invalid");
    const outcome: { failure: Failure | null } = { failure: null };
    const fetchImpl = this.#guardedFetch(card, target, outcome);
    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl }), new RestTransportFactory({ fetchImpl })],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
    }));
    let client: Client;
    try { client = await factory.createFromUrl(card.href, ""); }
    catch { throw new SetupError(outcome.failure === "unreachable" ? "remote_unreachable" : "remote_card_invalid"); }
    for (const [k, v] of this.#clients) if (v.expires <= this.#now()) this.#clients.delete(k);
    this.#clients.set(key, { client, expires: this.#now() + CLIENT_TTL_MS });
    return client;
  }

  /**
   * One fetch for the card and every RPC: applies the URL policy to each request (the card may point elsewhere), sends
   * the bearer token only to the card's own origin, never follows redirects, and bounds the card by size and time.
   */
  #guardedFetch(card: URL, target: A2aTarget, outcome: { failure: Failure | null }): typeof fetch {
    return Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const requestUrl = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
      if (validateCardUrl(requestUrl.href, this.#allowLoopback) === null) { outcome.failure = "card_invalid"; throw new Error("a2a_url_refused"); }
      const headers = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
      if (target.auth === "bearer" && requestUrl.origin === card.origin) {
        const token = this.#token(target.ownerAccountId, target.agentId);
        if (!token) throw new SetupError("remote_auth_missing");
        headers.set("Authorization", `Bearer ${token}`);
      }
      const isCard = requestUrl.href === card.href && (init?.method ?? "GET").toUpperCase() === "GET";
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
function buildRequest(text: string, taskId: string, contextId: string) {
  const message: Message = { messageId: randomUUID(), contextId, taskId, role: Role.ROLE_USER, parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "" }],
    metadata: undefined, extensions: [], referenceTaskIds: [] };
  return { tenant: "", message, configuration: undefined, metadata: undefined };
}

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
