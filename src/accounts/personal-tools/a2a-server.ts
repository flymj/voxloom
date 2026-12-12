/**
 * Inbound A2A endpoint (JSON-RPC 1.0 + SSE): external agents drive a published local Agent as personal tasks.
 *
 * The SDK's DefaultRequestHandler/JsonRpcTransportHandler do the protocol; this file supplies what is VoxLoom's:
 *  - client authentication (an `a2a` access key) and the key's Agent grants, on a route group that never touches the
 *    cookie-only PersonalHttp;
 *  - a TaskStore over the control-store table a2a_inbound_tasks, keyed by the key id, so one client can never read,
 *    list, subscribe to or cancel another client's task;
 *  - an AgentExecutor that admits a personal task and projects its run-event log onto the SDK event bus. Only committed
 *    bodies leave (body.start/delta/reset never do), questions become INPUT_REQUIRED, approvals become AUTH_REQUIRED.
 * Wire errors are the SDK's fixed ones; tokens, request ids and user ids never appear in a message.
 */
import { createAnswerCollector } from "./delivery-port.ts";
import { peerCardOf, publicCapabilitySummary } from "../agent-capability.ts";
import { createHash } from "node:crypto";
import { Role, Task, TaskState } from "@a2a-js/sdk";
import type { AgentCard, Message, Part } from "@a2a-js/sdk";
import { UnsupportedOperationError } from "@a2a-js/sdk/errors";
import { AgentEvent, DefaultExecutionEventBusManager, DefaultRequestHandler, JsonRpcTransportHandler, ResultManager, ServerCallContext, defaultServerCallContextBuilder, validateVersion } from "@a2a-js/sdk/server";
import type { AgentExecutionEvent, AgentExecutor, ExecutionEventBus, ExecutionEventBusManager, RequestContext, TaskStore, User } from "@a2a-js/sdk/server";
import type { AgentGrantRef } from "../store.ts";
import type { A2aInboundRecord, A2aInboundStore } from "./a2a-inbound-store.ts";
import type { PersonalAgentView, PersonalTaskView } from "./http-contract.ts";
import type { LoggedEvent } from "./run-events/model.ts";
import type { PersonalToolsService } from "./service.ts";
import { AGENT_ARTIFACT_LIMITS } from "./agent-artifact-protocol.ts";
import { checkOutboundUrl } from "./net-policy.ts";
import { replyPathPolicy } from "../../presentation/public-path-policy.ts";
import { acceptMonologue, MONOLOGUE_FALLBACK_ZH, monologueFromTrace } from "../../presentation/run-narration.ts";
import type { TraceStep } from "../../trace/run-trace.ts";

export interface A2aClientIdentity { tokenId: string; userId: string; agents: AgentGrantRef[] }
export interface A2aPublishedAgent { ownerAccountId: string; view: PersonalAgentView }
/** What the owner must decide before a parked inbound task can continue. No confirmation codes: those stay owner-private. */
export interface A2aApprovalNotice {
  taskId: string;
  ownerAccountId: string;
  approvals: Array<{ kind: "mcp_tool" | "personal_action"; tool: string; serverId: string; level: "write" | "high"; argsSummary: string; reason?: "destructive" | "external_send" }>;
}
/** Fired once when an inbound A2A task reaches a terminal state (L0 Activity elsewhere). */
export interface A2aInboundSettledNotice {
  taskId: string;
  ownerAccountId: string;
  agentId: string;
  tokenId: string;
  requestId: string | null;
  state: string;
  updatedAt: number;
}
export interface A2aInboundServerOptions {
  /** Public base URL (canonical origin) the Card advertises. */
  origin: string;
  service: PersonalToolsService;
  store: A2aInboundStore;
  /** The key holder's own view of the Agent (policy gate input); null when the holder may not use it any more. */
  resolveAgent: (userId: string, ref: AgentGrantRef) => PersonalAgentView | null;
  authenticate: (request: Request, origin: string) => A2aClientIdentity | null;
  /** The enabled account's published local Agent with this id, if any. */
  publishedAgent: (agentId: string, origin: string) => A2aPublishedAgent | null;
  /**
   * Called once per parked task when it first waits for the owner's approval. The exporter surfaces the decision
   * locally through it; without it the peer only sees AUTH_REQUIRED and nobody knows a task is stuck.
   */
  onApprovalNeeded?: (notice: A2aApprovalNotice) => void;
  /** Called once when an inbound A2A task finishes (completed/failed/cancelled/rejected). */
  onTaskSettled?: (notice: A2aInboundSettledNotice) => void;
  privateCardOrigin?: string;
  now?: () => number;
  /** How long a publishedAgent lookup is reused (it scans tenant registries). 0 disables the cache. */
  publishedTtlMs?: number;
  /** Follow-loop poll interval; the run-event log has no push channel. */
  pollMs?: number;
  /** How often parked (INPUT_REQUIRED) tasks are checked for an answer or cancel made outside A2A (the Console). Default 2000 ms. */
  watchMs?: number;
  /** Test seam for the url-part DNS check. */
  resolve?: (hostname: string) => Promise<string[]>;
}

// Room for one 8 MiB raw file part (base64 + JSON framing); the hosting HTTP server may impose a lower cap of its own.
const MAX_BODY = Math.ceil(AGENT_ARTIFACT_LIMITS.fileMaxBytes / 3) * 4 + 256 * 1024;
const AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const METHODS = new Set(["SendMessage", "SendStreamingMessage", "GetTask", "ListTasks", "CancelTask", "SubscribeToTask"]);
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } as const;
const LINK_TTL_MS = 3_600_000;
const LINK_TOKEN = /^\/a2a\/artifacts\/([A-Za-z0-9_-]{43})$/u;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;
const PROJECTION_RETENTION_MS = 31 * 86_400_000;
const HISTORY_CAP = 100;
const TERMINAL = new Set<TaskState>([TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED]);
const TEXT = {
  approval: "等待所有者在 Console 中确认",
  notAccepting: "任务当前不接受新输入",
  textOnly: "仅支持文本与结构化数据（JSON）输入",
  invalidInput: "输入无效或过长",
  notAdmitted: "暂时无法受理任务",
  attachments: "附件无法导入且没有文字说明",
  failed: "任务执行失败",
  cancelled: "任务已取消",
} as const;

class ClientUser implements User {
  constructor(readonly tokenId: string, readonly userId: string, readonly agents: readonly AgentGrantRef[], readonly ssh = false, readonly contactGranted = false) {}
  get isAuthenticated(): boolean { return true; }
  /** The SDK scopes its event buses by this name, so it is the key id. */
  get userName(): string { return this.tokenId; }
}
const clientOf = (context: ServerCallContext): ClientUser | null => context.user instanceof ClientUser ? context.user : null;

const textPart = (value: string): Part => ({ content: { $case: "text", value }, metadata: undefined, filename: "", mediaType: "text/plain" });
const dataPart = (value: Record<string, unknown>): Part => ({ content: { $case: "data", value }, metadata: undefined, filename: "", mediaType: "application/json" });
const agentMessage = (taskId: string, contextId: string, parts: Part[]): Message => ({
  messageId: crypto.randomUUID(), contextId, taskId, role: Role.ROLE_AGENT, parts, metadata: undefined, extensions: [], referenceTaskIds: [] });
const textOf = (message: Message | undefined): string =>
  (message?.parts ?? []).map(part => part.content?.$case === "text" ? part.content.value : "").filter(text => text !== "").join("\n");
const INLINE_DATA_MAX_BYTES = 64 * 1024;
/**
 * The task input a message yields: text parts joined, data parts rendered as fenced JSON (the same rendering agent_call
 * uses for `data`, so a VoxLoom peer forwarding a json revision is understood). raw/url file parts are skipped here
 * (they are imported separately, see Projector.#plan). Null when a part is unknown or a data part is oversized.
 */
const inputTextOf = (message: Message): string | null => {
  const chunks: string[] = [];
  for (const part of message.parts ?? []) {
    const content = part.content;
    if (content?.$case === "text") { if (content.value !== "") chunks.push(content.value); continue; }
    if (content?.$case === "data") {
      let json: string;
      try { json = JSON.stringify(content.value ?? null, null, 2); } catch { return null; }
      if (json === undefined || Buffer.byteLength(json, "utf8") > INLINE_DATA_MAX_BYTES) return null;
      chunks.push(`结构化数据（JSON）：\n\`\`\`json\n${json}\n\`\`\``);
      continue;
    }
    if (content?.$case === "raw" || content?.$case === "url") continue;
    return null;
  }
  return chunks.join("\n\n").trim();
};

const FETCH_TIMEOUT_MS = 30_000;
const MAX_FILE_PARTS = 8;
/** A file name that is safe inside one line of model input and as an artifact name. */
const cleanName = (value: string, fallback: string): string => {
  const base = value.split(/[\\/]/u).pop() ?? "";
  const clean = base.replace(/[\p{C}`]/gu, "").trim().slice(0, 128);
  return clean === "" || clean === "." || clean === ".." ? fallback : clean;
};
/** Display form of an https url part: no credentials (refused anyway), query or fragment, which often carry signatures. */
const refLabel = (raw: string): string => {
  try { const url = new URL(raw); return url.protocol === "https:" ? `${url.origin}${url.pathname}` : ""; } catch { return ""; }
};
/** A file part, resolved to bytes (or null when it cannot be imported) before the task is admitted. */
interface FilePlan { name: string; ref: string; file: { mediaType: string; bytes: Uint8Array } | null }

/** Downloads a url part under the outbound policy; null on any refusal or failure (callers show a fixed "not imported"). */
async function fetchLimited(raw: string, partType: string, server: { resolve?: (hostname: string) => Promise<string[]> }): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (await checkOutboundUrl(url, { ...(server.resolve === undefined ? {} : { resolve: server.resolve }) }) !== "ok") return null;
  try {
    // No Authorization or cookies, and no redirects: a 3xx would move the request past the address check above.
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { Accept: "*/*" } });
    if (!response.ok || response.body === null) { await response.body?.cancel().catch(() => undefined); return null; }
    const declared = Number(response.headers.get("content-length") ?? "0");
    const max = AGENT_ARTIFACT_LIMITS.fileMaxBytes;
    if (declared > max) { await response.body.cancel().catch(() => undefined); return null; }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(value);
    }
    const header = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const mediaType = MEDIA_TYPE.test(header) ? header : MEDIA_TYPE.test(partType) ? partType.toLowerCase() : "application/octet-stream";
    return { bytes: Buffer.concat(chunks), mediaType };
  } catch { return null; }
}
const sha = (value: string): string => createHash("sha256").update(value).digest("hex");
const ADOPT_LIMIT = 200;
const WATCH_BATCH = 500;
/** How long a replayed submit waits for the original admission to record its personal request. */
const ADMIT_WAIT_MS = 5_000;
const REPLY_WAIT_MS = 5_000;
const stateName = (state: TaskState): string => TaskState[state] ?? "TASK_STATE_UNSPECIFIED";
const stateOf = (record: A2aInboundRecord): TaskState => (TaskState as unknown as Record<string, TaskState>)[record.state] ?? TaskState.TASK_STATE_UNSPECIFIED;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const reasonCode = (value: string | undefined, fallback: string): string => value !== undefined && /^[a-z0-9_]{1,64}$/u.test(value) ? value : fallback;
const taskOf = (record: A2aInboundRecord): Task => Task.fromJSON(JSON.parse(record.taskJson));

/** TaskStore over a2a_inbound_tasks for ONE published Agent; every read is scoped by the calling key. */
class InboundTaskStore implements TaskStore {
  readonly cancelling = new Set<string>();
  constructor(
    private readonly store: A2aInboundStore, private readonly agent: AgentGrantRef,
    private readonly cancelRequest: (record: A2aInboundRecord) => void,
    private readonly onSettled: (taskId: string) => void,
  ) {}

  async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    const client = clientOf(context);
    if (client === null) return undefined;
    const record = this.store.getForToken(client.tokenId, taskId);
    return record !== null && this.mine(record) ? taskOf(record) : undefined;
  }

  async save(task: Task, context: ServerCallContext): Promise<void> {
    const client = clientOf(context);
    if (client === null) return;
    const existing = this.store.get(task.id);
    if (existing !== null && (existing.tokenId !== client.tokenId || !this.mine(existing))) return; // never write into another client's task
    const state = task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
    // A stale snapshot (a replayed submit racing the live projection) must not reopen a finished task.
    if (existing !== null && TERMINAL.has(stateOf(existing)) && !TERMINAL.has(state)) return;
    const history = task.history ?? [];
    const kept = history.length > HISTORY_CAP ? [history[0]!, ...history.slice(history.length - (HISTORY_CAP - 1))] : history;
    const taskJson = JSON.stringify(Task.toJSON({ ...task, history: kept }));
    try {
      this.store.upsertTask({
        taskId: task.id, contextId: task.contextId, tokenId: client.tokenId, userId: client.userId, ownerAccountId: this.agent.ownerAccountId,
        agentId: this.agent.agentId, requestId: existing?.requestId ?? null, messageId: existing?.messageId ?? history[0]?.messageId ?? task.id,
        taskJson, state: stateName(state),
      });
    } catch { return; /* a duplicate message identity: the first row stays authoritative */ }
    // The SDK settles a task with no live bus itself (CANCELED) without asking the executor: make the personal task follow.
    if (state === TaskState.TASK_STATE_CANCELED && existing !== null && existing.state !== stateName(state) && !this.cancelling.has(task.id)) this.cancelRequest(existing);
    if (TERMINAL.has(state)) {
      this.cancelling.delete(task.id);
      if (existing === null || !TERMINAL.has(stateOf(existing))) this.onSettled(task.id);
    }
  }

  async list(params: Parameters<TaskStore["list"]>[0], context: ServerCallContext): Promise<Awaited<ReturnType<TaskStore["list"]>>> {
    const client = clientOf(context);
    const pageSize = params.pageSize ?? 50;
    if (client === null) return { tasks: [], nextPageToken: "", pageSize, totalSize: 0 };
    let tasks = this.store.listForToken(client.tokenId, { agent: this.agent, limit: 200 }).map(taskOf);
    if (params.contextId) tasks = tasks.filter(task => task.contextId === params.contextId);
    if (params.status !== undefined && params.status !== TaskState.TASK_STATE_UNSPECIFIED) tasks = tasks.filter(task => task.status?.state === params.status);
    if (params.statusTimestampAfter) {
      const after = new Date(params.statusTimestampAfter).getTime();
      tasks = tasks.filter(task => task.status?.timestamp !== undefined && new Date(task.status.timestamp).getTime() > after);
    }
    tasks.sort((a, b) => (b.status?.timestamp ?? "").localeCompare(a.status?.timestamp ?? "") || b.id.localeCompare(a.id));
    const totalSize = tasks.length;
    if (params.pageToken) {
      let cursor: { id?: unknown; timestamp?: unknown } = {};
      try { cursor = JSON.parse(Buffer.from(params.pageToken, "base64url").toString("utf8")) as typeof cursor; } catch { /* an unreadable cursor yields an empty page */ }
      const index = tasks.findIndex(task => task.id === cursor.id && (task.status?.timestamp ?? "") === cursor.timestamp);
      tasks = index === -1 ? [] : tasks.slice(index + 1);
    }
    const page = tasks.slice(0, pageSize).map(task => params.includeArtifacts ? task : { ...task, artifacts: [] });
    const last = page[page.length - 1];
    const next = last !== undefined && tasks.length > page.length
      ? Buffer.from(JSON.stringify({ id: last.id, timestamp: last.status?.timestamp ?? "" })).toString("base64url") : "";
    return { tasks: page, nextPageToken: next, pageSize, totalSize };
  }

  private mine(record: A2aInboundRecord): boolean {
    return record.ownerAccountId === this.agent.ownerAccountId && record.agentId === this.agent.agentId;
  }
}

/**
 * Where a projection goes. A live request projects onto its SDK bus (the SDK's ResultManager persists the snapshot while
 * that request is consumed); a resumed task has no request behind it, so its sink persists the snapshot itself.
 */
interface Sink { publish(event: AgentExecutionEvent): void; onFinished(listener: () => void): () => void; flush(): Promise<void> }
const busSink = (bus: ExecutionEventBus): Sink => ({
  publish: event => bus.publish(event),
  onFinished: listener => { bus.on("finished", listener); return () => { bus.off("finished", listener); }; },
  flush: async () => undefined,
});
/**
 * After a restart: events update the stored Task through the same ResultManager the SDK uses (terminal guard and history
 * cap live in the TaskStore) and are also offered to the SDK bus of that task, which exists once the follower created it,
 * so a later SubscribeToTask attaches and sees the rest. Nothing here finishes the loop from outside.
 */
class SnapshotSink implements Sink {
  #chain: Promise<void> = Promise.resolve();
  constructor(private readonly results: ResultManager, private readonly bus: () => ExecutionEventBus) {}
  publish(event: AgentExecutionEvent): void {
    this.#chain = this.#chain.then(() => this.results.processEvent(event)).catch(() => undefined);
    this.bus().publish(event);
  }
  onFinished(): () => void { return () => undefined; }
  flush(): Promise<void> { return this.#chain; }
}
interface FollowContext {
  taskId: string; contextId: string; requestId: string; userId: string; sink: Sink; lastState: TaskState;
  /** Artifact keys already on the wire before this loop started (resume); defaults to none. */
  committed?: Set<string>;
  /** A resumed loop: a request that is "unknown" to the service after a restart will not come back, so it ends the task. */
  adopted?: boolean;
  /** This process already told the owner what this parked task is waiting for. */
  approvalNotified?: boolean;
}
interface Follower { done: Promise<void>; kick: () => void }
type Outcome = "terminal" | "parked" | null;

export class A2aInboundServer {
  readonly #options: A2aInboundServerOptions;
  readonly #now: () => number;
  readonly #published = new Map<string, { at: number; value: A2aPublishedAgent | null }>();
  readonly #bundles = new Map<string, { revision: number; rpc: JsonRpcTransportHandler; card: AgentCard; tasks: InboundTaskStore }>();
  readonly #followers = new Map<string, Follower>();
  readonly #settledNotified = new Set<string>();
  /** One manager for all bundles: a resumed follower and a later SubscribeToTask must meet on the same bus whatever Card revision is current. */
  readonly #buses: ExecutionEventBusManager = new DefaultExecutionEventBusManager();
  /** Rows created after this instant belong to this process (their own request is projecting them); older ones are from a previous process. */
  readonly #bornAt = Date.now();
  #closed = false;
  /** Parked tasks with no live follower (insertion order = oldest first), checked every watchMs. */
  readonly #watched = new Set<string>();
  #watchTimer: ReturnType<typeof setInterval> | null = null;
  #ticking = false;
  /** taskId -> the follow-up message being applied; a different message meanwhile is refused (reply_in_flight). */
  readonly #replying = new Map<string, string>();

  constructor(options: A2aInboundServerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  get closed(): boolean { return this.#closed; }
  get fileFetch(): { resolve?: (hostname: string) => Promise<string[]> } {
    const { resolve } = this.#options;
    return { ...(resolve === undefined ? {} : { resolve }) };
  }

  /** Stops every follow loop (rows keep their watermark, so a later instance resumes them). */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#watchTimer !== null) clearInterval(this.#watchTimer);
    this.#watchTimer = null;
    this.#watched.clear();
    const followers = [...this.#followers.values()];
    for (const follower of followers) follower.kick();
    await Promise.all(followers.map(follower => follower.done.catch(() => undefined)));
  }

  /**
   * Restart reconciliation. For every inbound task whose terminal was never projected (the previous process died or
   * stopped following): a finished personal task is projected to its end now, a live one gets a background follower that
   * keeps the stored Task current and publishes to the task's SDK bus for re-subscribers. Model execution is not recovered.
   * Oldest rows first, at most ADOPT_LIMIT per call; a row that fails is skipped and retried by the next call.
   */
  async resume(options: { signal?: AbortSignal } = {}): Promise<{ scanned: number; projected: number; resumed: number; skipped: number }> {
    const store = this.#options.store, out = { scanned: 0, projected: 0, resumed: 0, skipped: 0 };
    const finishing: Array<Promise<void>> = [];
    for (const record of store.listUnprojected(ADOPT_LIMIT)) {
      if (options.signal?.aborted === true || this.#closed) break;
      out.scanned += 1;
      try {
        if (record.createdAt > this.#bornAt || this.#followers.has(record.taskId)) continue;
        const state = stateOf(record);
        if (state === TaskState.TASK_STATE_INPUT_REQUIRED) { this.watch(record.taskId); continue; } // parked waits for its client, or for an answer given in the Console
        if (TERMINAL.has(state)) continue; // a terminal row only lacks the mark
        if (record.requestId === null) {
          // Admission never recorded a personal task: nothing will ever answer, so say so once.
          const task = taskOf(record);
          task.status = { state: TaskState.TASK_STATE_REJECTED, message: agentMessage(task.id, task.contextId, [textPart(TEXT.notAdmitted)]), timestamp: new Date().toISOString() };
          store.upsertTask({ ...record, taskJson: JSON.stringify(Task.toJSON(task)), state: stateName(TaskState.TASK_STATE_REJECTED) });
          store.setProjection(record.taskId, 0, true);
          out.skipped += 1;
          continue;
        }
        const view = await this.#options.service.task(record.userId, record.requestId);
        const ended = view.status === "completed" || view.status === "failed" || view.status === "cancelled" || view.status === "unavailable" || view.status === "unknown";
        const done = this.follow(record);
        if (ended) { finishing.push(done); out.projected += 1; } else out.resumed += 1;
      } catch { out.skipped += 1; /* no detail: nothing here may carry a token or an id */ }
    }
    await Promise.all(finishing);
    return out;
  }

  /** A background follower for a stored task (restart, or a parked task answered elsewhere). Resolves when the loop ends. */
  follow(record: A2aInboundRecord): Promise<void> {
    const agent = { ownerAccountId: record.ownerAccountId, agentId: record.agentId };
    const existing = this.#followers.get(record.taskId);
    if (existing !== undefined) return existing.done;
    const tasks = new InboundTaskStore(this.#options.store, agent, () => undefined, taskId => this.notifyTaskSettled(taskId));
    return new Projector(this, agent, 0, tasks).adopt(record, this.#buses);
  }

  /**
   * Console answers and cancels do not pass through A2A, and the service has no hook for them, so a task parked on a
   * question is polled: once its personal task is no longer waiting, the normal follow loop projects WORKING and then the
   * rest. Rows are registered when a loop parks and when resume() finds them; one that is terminal is dropped.
   */
  watch(taskId: string): void {
    if (this.#closed) return;
    this.#watched.add(taskId);
    if (this.#watchTimer === null) {
      this.#watchTimer = setInterval(() => { void this.#tick(); }, this.#options.watchMs ?? 2_000);
      (this.#watchTimer as { unref?: () => void }).unref?.();
    }
  }

  async #tick(): Promise<void> {
    if (this.#ticking || this.#closed) return;
    this.#ticking = true;
    try {
      let n = 0;
      for (const taskId of [...this.#watched]) {
        if (this.#closed || n >= WATCH_BATCH) break;
        n += 1;
        try { await this.#check(taskId); } catch { /* retried next tick; no detail may leak */ }
      }
    } finally { this.#ticking = false; }
  }

  async #check(taskId: string): Promise<void> {
    const row = this.#options.store.get(taskId);
    const state = row === null ? TaskState.TASK_STATE_UNSPECIFIED : stateOf(row);
    if (row === null || row.requestId === null || row.terminalProjected || TERMINAL.has(state)) { this.#watched.delete(taskId); return; }
    if (this.#followers.has(taskId)) {
      // A loop is projecting it (a reply through A2A, or an earlier tick). Keep the row only for the moment before that loop's INPUT_REQUIRED is overwritten.
      if (state !== TaskState.TASK_STATE_INPUT_REQUIRED && state !== TaskState.TASK_STATE_AUTH_REQUIRED) this.#watched.delete(taskId);
      return;
    }
    if (this.#replying.has(taskId)) return; // a client reply is being applied; its request follows
    const view = await this.#options.service.task(row.userId, row.requestId);
    if (view.status === "running" || view.status === "queued" || view.status === "completed" || view.status === "failed" || view.status === "cancelled") {
      this.#watched.delete(taskId);
      void this.follow(row).catch(() => undefined);
    }
  }

  /** True when this process created the row (its own request projects it); older rows are from a previous process. */
  isLocal(record: A2aInboundRecord): boolean { return record.createdAt > this.#bornAt; }

  /** True while an inbound task still has run events to project; the run-event log keeps those. */
  retains(requestId: string): boolean {
    try { return this.#options.store.isActiveRequest(requestId, this.#now() - PROJECTION_RETENTION_MS); } catch { return true; }
  }

  async handle(request: Request, origin = this.#options.origin): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/a2a/")) return null;
    const card = /^\/a2a\/agents\/([^/]+)\/\.well-known\/agent-card\.json$/u.exec(url.pathname);
    if (card !== null) return request.method === "GET" ? this.#card(request, card[1]!, origin) : plain(405);
    const rpc = /^\/a2a\/agents\/([^/]+)$/u.exec(url.pathname);
    if (rpc !== null) return request.method === "POST" ? await this.#rpc(request, rpc[1]!, origin) : plain(405);
    const link = LINK_TOKEN.exec(url.pathname);
    if (link !== null) return request.method === "GET" ? this.#download(link[1]!) : plain(405);
    return plain(404);
  }

  /**
   * Artifact download. The token IS the capability, so no bearer key is required (peers may fetch out of band). Unknown,
   * expired, revoked and gone are one 404. Nothing here logs the token.
   */
  #download(token: string): Response {
    let found: ReturnType<PersonalToolsService["artifactForLink"]> = null;
    try {
      const revisionId = this.#options.service.a2aArtifactLinks().resolve(token, this.#now())?.revisionId;
      found = revisionId === undefined ? null : this.#options.service.artifactForLink(revisionId);
    } catch { found = null; }
    if (found === null) return plain(404);
    const { record, bytes } = found;
    const safeName = record.name.replace(/[^A-Za-z0-9._ -]/gu, "_").slice(0, 120) || "artifact";
    return new Response(Buffer.from(bytes), { headers: { ...HEADERS, "Content-Type": MEDIA_TYPE.test(record.mediaType) ? record.mediaType : "application/octet-stream",
      "Content-Length": String(bytes.byteLength), "Content-Disposition": `attachment; filename="${safeName}"` } });
  }

  #lookup(agentId: string, origin = this.#options.origin): A2aPublishedAgent | null {
    if (!AGENT_ID.test(agentId)) return null;
    const ttl = this.#options.publishedTtlMs ?? 5_000;
    const now = this.#now();
    const key = `${origin}/${agentId}`;
    const cached = this.#published.get(key);
    if (cached !== undefined && now - cached.at < ttl) return cached.value;
    let value: A2aPublishedAgent | null = null;
    try { value = this.#options.publishedAgent(agentId, origin); } catch { value = null; }
    if (value !== null && (value.view.kind !== "local" || (!value.view.a2aPublished && origin !== this.#options.privateCardOrigin))) value = null;
    if (ttl > 0) {
      if (this.#published.size >= 1024) this.#published.clear();
      this.#published.set(key, { at: now, value });
    }
    return value;
  }

  #card(request: Request, agentId: string, origin: string): Response {
    const published = this.#lookup(agentId, origin);
    if (published === null) return plain(404);
    if (origin === this.#options.privateCardOrigin) {
      const client = this.#options.authenticate(request, origin);
      if (!client?.agents.some(ref => ref.ownerAccountId === published.ownerAccountId && ref.agentId === agentId)) return plain(404);
    }
    return Response.json(this.#cardOf(agentId, published.view, origin), { headers: HEADERS });
  }

  #cardOf(agentId: string, view: PersonalAgentView, origin = this.#options.origin): AgentCard {
    // The remote caller is another party: the card carries the owner-written fields only, never skills, knowledge or tools.
    const peer = peerCardOf({ ownerAccountId: view.ownerAccountId, agentId, name: view.name, serviceProfile: view.serviceProfile }, { ownerDisplayName: "", viewer: "other" });
    const description = publicCapabilitySummary(peer);
    const tags = [...new Set([peer.specialty, ...peer.strengths].filter(tag => tag !== ""))];
    return {
      name: view.name, description, version: String(view.revision), provider: undefined, documentationUrl: undefined,
      supportedInterfaces: [{ url: `${origin}/a2a/agents/${agentId}`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
      capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
      securitySchemes: { bearer: { scheme: { $case: "httpAuthSecurityScheme", value: { description: "VoxLoom A2A access key", scheme: "bearer", bearerFormat: "vlu" } } } },
      securityRequirements: [{ schemes: { bearer: { list: [] } } }],
      defaultInputModes: ["text/plain", "application/json", "application/octet-stream"], defaultOutputModes: ["text/plain"],
      skills: [{ id: "default", name: view.name, description, tags,
        examples: peer.examples, inputModes: [], outputModes: [], securityRequirements: [] }],
      signatures: [],
    };
  }

  #bundle(agentId: string, published: A2aPublishedAgent) {
    const cached = this.#bundles.get(agentId);
    if (cached !== undefined && cached.revision === published.view.revision) return cached;
    const agent: AgentGrantRef = { ownerAccountId: published.ownerAccountId, agentId };
    const tasks = new InboundTaskStore(this.#options.store, agent, record => this.#cancelRecord(tasks, record), taskId => this.notifyTaskSettled(taskId));
    const card = this.#cardOf(agentId, published.view);
    const handler = new DefaultRequestHandler(card, tasks, new Projector(this, agent, published.view.revision, tasks), this.#buses, undefined, undefined, undefined, undefined, { validateInputModes: false }); // file parts carry any media type; #plan validates the shape itself
    const bundle = { revision: published.view.revision, rpc: new JsonRpcTransportHandler(handler), card, tasks };
    this.#bundles.set(agentId, bundle);
    return bundle;
  }

  #cancelRecord(tasks: InboundTaskStore, record: A2aInboundRecord): void {
    if (record.requestId === null) return;
    tasks.cancelling.add(record.taskId);
    this.#options.store.setProjection(record.taskId, record.projectedReadSeq, true);
    void this.#options.service.cancelTask(record.userId, record.requestId).catch(() => undefined);
  }

  /** C2: builds an owner-safe A2A 1.0 AgentCard for an Agent granted over a signed contact link (no bearer token needed on the link). */
  contactCardOf(ownerAccountId: string, view: PersonalAgentView, interfaceUrl: string): AgentCard {
    const base = this.#cardOf(view.agentId, view, this.#options.origin);
    return {
      ...base,
      supportedInterfaces: [{ url: interfaceUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
      securitySchemes: {},
      securityRequirements: [],
    };
  }

  /**
   * C2: executes one A2A 1.0 JSON-RPC request authenticated by a signed `VoxContact v1` contact link (no 14-day bearer key).
   * Scopes task persistence to `contact:<contactId>` so contacts stay isolated from each other and from bearer-key callers,
   * while reusing the full A2A 1.0 streaming, approval, L0 inbox, and Scheme B inbound routing pipeline.
   */
  async handleContactRpc(
    request: Request,
    input: { contactId: string; ownerAccountId: string; view: PersonalAgentView },
  ): Promise<{ response: Response; isNewTask: boolean }> {
    const agentId = input.view.agentId;
    if (input.view.kind !== "local" || !AGENT_ID.test(agentId)) return { response: plain(403), isNewTask: false };
    const client: A2aClientIdentity = {
      tokenId: `contact:${input.contactId}`,
      userId: input.ownerAccountId,
      agents: [{ ownerAccountId: input.ownerAccountId, agentId }],
    };
    const published: A2aPublishedAgent = { ownerAccountId: input.ownerAccountId, view: input.view };
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return { response: plain(415), isNewTask: false };
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY) return { response: plain(413), isNewTask: false };
    const body = await request.text();
    if (Buffer.byteLength(body, "utf8") > MAX_BODY) return { response: plain(413), isNewTask: false };
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { parsed = undefined; }
    const record = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    const isSend = record !== null && (record.method === "SendMessage" || record.method === "SendStreamingMessage");
    const msg = (record?.params as { message?: { taskId?: unknown } } | undefined)?.message;
    const isNewTask = isSend && !(typeof msg?.taskId === "string" && msg.taskId !== "");
    const response = await this.#runRpc(request, body, record, client, published, false, true);
    return { response, isNewTask };
  }

  async #rpc(request: Request, agentId: string, origin: string): Promise<Response> {
    const client = this.#options.authenticate(request, origin);
    if (client === null) return new Response(null, { status: 401, headers: { ...HEADERS, "WWW-Authenticate": "Bearer" } });
    const published = this.#lookup(agentId, origin);
    if (published === null || !client.agents.some(ref => ref.ownerAccountId === published.ownerAccountId && ref.agentId === agentId)) return plain(403);
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return plain(415);
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY) return plain(413);
    const body = await request.text();
    if (Buffer.byteLength(body, "utf8") > MAX_BODY) return plain(413);
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { parsed = undefined; }
    const record = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    return await this.#runRpc(request, body, record, client, published, origin === this.#options.privateCardOrigin);
  }

  async #runRpc(
    request: Request,
    body: string,
    record: Record<string, unknown> | null,
    client: A2aClientIdentity,
    published: A2aPublishedAgent,
    isPrivateOrigin: boolean,
    contactGranted = false,
  ): Promise<Response> {
    const agentId = published.view.agentId;
    const bundle = this.#bundle(agentId, published);
    if (record !== null) {
      if (typeof record.method === "string" && !METHODS.has(record.method)) {
        return Response.json({ jsonrpc: "2.0", id: rpcId(record.id), error: { code: -32601, message: "Invalid method." } }, { headers: HEADERS });
      }
      const params = record.params;
      if (typeof params === "object" && params !== null && !Array.isArray(params)) delete (params as Record<string, unknown>).tenant; // no tenants here
    }
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => { if (key !== "authorization" && key !== "cookie") headers[key] = value; });
    const context = defaultServerCallContextBuilder({
      extensions: undefined, user: new ClientUser(client.tokenId, client.userId, client.agents, isPrivateOrigin, contactGranted), headers,
      ...(request.headers.get("A2A-Version") ? { requestedVersion: request.headers.get("A2A-Version")! } : {}),
    });
    try { validateVersion(context.requestedVersion, bundle.card, "JSONRPC"); }
    catch (error) {
      return Response.json({ jsonrpc: "2.0", id: rpcId(record?.id), error: JsonRpcTransportHandler.mapToJSONRPCError(error) }, { status: 400, headers: HEADERS });
    }
    const guard = record === null ? null : await this.#replyGuard(record, client, published);
    if (guard instanceof Response) return guard;
    // The claim lives as long as this request: the reply is applied and its consequences projected inside it.
    const release = () => { if (guard !== null) this.releaseReply(guard.taskId, guard.messageId); };
    let out: unknown;
    try { out = await bundle.rpc.handle(record ?? body, context); } catch (error) { release(); throw error; }
    if (typeof (out as AsyncGenerator<unknown>)?.[Symbol.asyncIterator] !== "function") { release(); return Response.json(out, { headers: HEADERS }); }
    const source = out as AsyncGenerator<unknown>;
    return sse((async function* () { try { yield* source; } finally { release(); } })(), rpcId(record?.id));
  }

  /**
   * Follow-up messages (replies on an existing task). The SDK appends every incoming message to the stored Task history
   * before the executor runs, so a messageId already in that history was applied once: the answer is the current snapshot,
   * whatever state the task is in now. A different message while one is being applied gets UnsupportedOperation
   * (-32004, reason reply_in_flight). It is raised here because an error thrown from AgentExecutor.execute never reaches
   * the client as a JSON-RPC error: the SDK turns it into a FAILED task. Returns a claim to release, a response, or null.
   */
  async #replyGuard(rpc: Record<string, unknown>, client: A2aClientIdentity, published: A2aPublishedAgent): Promise<{ taskId: string; messageId: string } | Response | null> {
    if (rpc.method !== "SendMessage" && rpc.method !== "SendStreamingMessage") return null;
    const message = (rpc.params as { message?: { messageId?: unknown; taskId?: unknown } } | undefined)?.message;
    const messageId = message?.messageId, taskId = message?.taskId;
    if (typeof messageId !== "string" || messageId === "" || typeof taskId !== "string" || taskId === "") return null;
    const store = this.#options.store;
    const mine = (row: A2aInboundRecord | null): row is A2aInboundRecord => row !== null && row.ownerAccountId === published.ownerAccountId && row.agentId === published.view.agentId;
    let row = store.getForToken(client.tokenId, taskId);
    if (!mine(row)) return null; // the SDK answers TaskNotFound
    const seenBefore = (r: A2aInboundRecord): boolean => (taskOf(r).history ?? []).some(m => m.messageId === messageId);
    const id = rpcId(rpc.id);
    const snapshot = (r: A2aInboundRecord): Response => {
      const result = { task: Task.toJSON(taskOf(r)) };
      return rpc.method === "SendMessage" ? Response.json({ jsonrpc: "2.0", id, result }, { headers: HEADERS })
        : sse((async function* () { yield { jsonrpc: "2.0", id, result }; })(), id);
    };
    const claimed = this.#replying.get(taskId);
    if (claimed === messageId) {
      // The same message is being applied right now: answer once it is through.
      for (const end = Date.now() + REPLY_WAIT_MS; this.#replying.get(taskId) === messageId && Date.now() < end;) await sleep(25);
      row = store.getForToken(client.tokenId, taskId);
      return mine(row) ? snapshot(row) : null;
    }
    if (seenBefore(row)) return snapshot(row);
    if (claimed !== undefined) {
      const error = new UnsupportedOperationError({ message: "reply_in_flight", metadata: { reason: "reply_in_flight" } });
      const body = { jsonrpc: "2.0", id, error: JsonRpcTransportHandler.mapToJSONRPCError(error) };
      return rpc.method === "SendMessage" ? Response.json(body, { headers: HEADERS }) : sse((async function* () { yield body; })(), id);
    }
    if (stateOf(row) !== TaskState.TASK_STATE_INPUT_REQUIRED) return null;
    this.claimReply(taskId, messageId);
    return { taskId, messageId };
  }

  // ---- used by the executor ----

  get service(): PersonalToolsService { return this.#options.service; }
  get store(): A2aInboundStore { return this.#options.store; }
  notifyApprovalNeeded(notice: A2aApprovalNotice): void { try { this.#options.onApprovalNeeded?.(notice); } catch { /* an observer must not break the wire */ } }
  notifyTaskSettled(taskId: string): void {
    try {
      if (this.#settledNotified.has(taskId)) return;
      const row = this.#options.store.get(taskId);
      if (row === null || !TERMINAL.has(stateOf(row))) return;
      this.#settledNotified.add(taskId);
      if (this.#settledNotified.size > 4_096) {
        const oldest = this.#settledNotified.values().next().value;
        if (oldest !== undefined) this.#settledNotified.delete(oldest);
      }
      this.#options.onTaskSettled?.({
        taskId: row.taskId,
        ownerAccountId: row.ownerAccountId,
        agentId: row.agentId,
        tokenId: row.tokenId,
        requestId: row.requestId,
        state: row.state,
        updatedAt: row.updatedAt,
      });
    } catch { /* an observer must not break the wire */ }
  }
  get now(): number { return this.#now(); }
  get origin(): string { return this.#options.origin; }
  get pollMs(): number { return this.#options.pollMs ?? 300; }
  resolve(userId: string, ref: AgentGrantRef): PersonalAgentView | null { return this.#options.resolveAgent(userId, ref); }
  follower(taskId: string): Follower | undefined { return this.#followers.get(taskId); }
  claimedReply(taskId: string): string | undefined { return this.#replying.get(taskId); }
  claimReply(taskId: string, messageId: string): void { this.#replying.set(taskId, messageId); }
  releaseReply(taskId: string, messageId: string): void { if (this.#replying.get(taskId) === messageId) this.#replying.delete(taskId); }
  setFollower(taskId: string, follower: Follower | null): void { if (follower === null) this.#followers.delete(taskId); else this.#followers.set(taskId, follower); }
}

const plain = (status: number): Response => new Response(null, { status, headers: HEADERS });
const rpcId = (value: unknown): string | number | null => typeof value === "string" || typeof value === "number" ? value : null;

/**
 * One `data: <json>\n\n` per JSON-RPC response. If the client goes away the generator keeps draining: the SDK persists the
 * task snapshot only while somebody consumes the stream, and an inbound task must keep its state after a dropped connection.
 */
function sse(source: AsyncGenerator<unknown>, id: string | number | null): Response {
  const encoder = new TextEncoder();
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (value: unknown) => { if (open) { try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`)); } catch { open = false; } } };
      // The listener closes idle connections; a quiet projection (a long tool call) must not look idle. SSE comments are ignored by clients.
      const keepalive = setInterval(() => { if (open) { try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { open = false; } } }, 5_000);
      try { for await (const event of source) write(event); }
      catch (error) { write({ jsonrpc: "2.0", id, error: JsonRpcTransportHandler.mapToJSONRPCError(error) }); }
      finally { clearInterval(keepalive); if (open) { try { controller.close(); } catch { /* already closed */ } } }
    },
    cancel() { open = false; },
  });
  return new Response(stream, { headers: { ...HEADERS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" } });
}

/** AgentExecutor: admits personal tasks and projects their run events. One instance per published Agent revision. */
class Projector implements AgentExecutor {
  constructor(private readonly server: A2aInboundServer, private readonly agent: AgentGrantRef, private readonly revision: number, private readonly tasks: InboundTaskStore) {}

  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    const client = clientOf(ctx.context);
    if (client === null) throw new Error("unauthenticated");
    try {
      if (ctx.task === undefined) await this.#fresh(ctx, bus, client);
      else await this.#followUp(ctx, bus, client, ctx.task);
    } catch {
      // Fixed text only: an internal error message must never reach an external client.
      this.#persist(ctx.taskId, TaskState.TASK_STATE_FAILED, TEXT.failed);
      this.#status(bus, ctx.taskId, ctx.contextId, TaskState.TASK_STATE_FAILED, agentMessage(ctx.taskId, ctx.contextId, [textPart(TEXT.failed)]));
      this.server.store.setProjection(ctx.taskId, 0, true);
    }
  };

  /** Writes a terminal snapshot straight to the row: a replayed submit reads the row, not the SDK's (asynchronous) persistence of the bus event. */
  #persist(taskId: string, state: TaskState, text: string): void {
    try {
      const row = this.server.store.get(taskId);
      if (row === null || TERMINAL.has(stateOf(row))) return;
      const task = taskOf(row);
      task.status = { state, message: agentMessage(taskId, task.contextId, [textPart(text)]), timestamp: new Date().toISOString() };
      this.server.store.upsertTask({ ...row, taskJson: JSON.stringify(Task.toJSON(task)), state: stateName(state) });
    } catch { /* the bus event still carries it */ }
  }

  cancelTask = async (taskId: string, bus: ExecutionEventBus): Promise<void> => {
    const record = this.server.store.get(taskId);
    if (record === null) return;
    this.tasks.cancelling.add(taskId);
    if (record.requestId !== null) await this.server.service.cancelTask(record.userId, record.requestId).catch(() => undefined);
    const follower = this.server.follower(taskId);
    if (follower !== undefined) { follower.kick(); await follower.done; return; } // the loop reports CANCELED
    // Parked (INPUT_REQUIRED) or not yet admitted: nobody is following, so report it here.
    this.#status(bus, taskId, record.contextId, TaskState.TASK_STATE_CANCELED, agentMessage(taskId, record.contextId, [textPart(TEXT.cancelled)]));
    this.server.store.setProjection(taskId, record.projectedReadSeq, true);
  };

  /**
   * Resolves the message's raw/url file parts to bytes. Anything over the limit, refused by the url policy, failing to
   * download or with a malformed media type stays a plan with file=null and is shown to the Agent as an external
   * reference; it never fails the message by itself.
   */
  async #plan(message: Message): Promise<FilePlan[]> {
    const plans: FilePlan[] = [];
    let n = 0;
    for (const part of message.parts ?? []) {
      const content = part.content;
      if (content?.$case !== "raw" && content?.$case !== "url") continue;
      n += 1;
      const name = cleanName(part.filename ?? "", `attachment-${n}`);
      const hinted = part.mediaType ?? "";
      if (n > MAX_FILE_PARTS) { plans.push({ name, ref: content.$case === "url" ? refLabel(content.value) : "", file: null }); continue; }
      if (content.$case === "raw") {
        const bytes = content.value as Uint8Array;
        const mediaType = hinted === "" ? "application/octet-stream" : MEDIA_TYPE.test(hinted) ? hinted.toLowerCase() : null;
        plans.push({ name, ref: "", file: mediaType === null || bytes.byteLength > AGENT_ARTIFACT_LIMITS.fileMaxBytes ? null : { mediaType, bytes } });
      } else {
        const got = await fetchLimited(content.value, hinted, this.server.fileFetch);
        plans.push({ name, ref: refLabel(content.value), file: got });
      }
    }
    return plans;
  }

  /**
   * Publishes the importable files as external revisions "produced by the A2A task" (producerRequestId = A2A task id:
   * the personal request does not exist yet, and the store only needs a string). Returns the input section naming them
   * and the revision ids to grant to the personal task once it exists. A publish failure demotes that file to a reference.
   */
  #publish(plans: FilePlan[], ctx: RequestContext, userId: string): { section: string; revisionIds: string[] } {
    const artifacts = this.server.service.artifactStore();
    const lines: string[] = [], revisionIds: string[] = [];
    for (const plan of plans) {
      let revisionId: string | null = null;
      if (plan.file !== null && artifacts !== null) {
        try {
          const { bytes, mediaType } = plan.file;
          revisionId = artifacts.publish({ userId, producerRequestId: ctx.taskId, callId: null, kind: "file", name: plan.name, mediaType,
            content: { bytes, sha256: createHash("sha256").update(bytes).digest("hex") },
            external: { remoteTaskId: ctx.taskId, remoteContextId: ctx.contextId, remoteArtifactId: sha(`${plan.name}|${revisionIds.length}`).slice(0, 16), cardUrl: "", ...(plan.ref === "" ? {} : { url: plan.ref }) },
            now: this.server.now }).revisionId;
        } catch { revisionId = null; }
      }
      if (revisionId === null) lines.push(`外部引用（未导入）：${plan.name}${plan.ref === "" ? "" : ` ${plan.ref}`}`);
      else { revisionIds.push(revisionId); lines.push(`可读取的产物：${plan.name} revision_id=${revisionId}（用 agent_artifacts.read 读取）`); }
    }
    return { section: lines.join("\n"), revisionIds };
  }

  #grant(userRequestId: string, revisionIds: string[]): void {
    const artifacts = this.server.service.artifactStore();
    for (const id of revisionIds) artifacts?.grant(id, userRequestId, "call_input", null, this.server.now);
  }

  async #fresh(ctx: RequestContext, bus: ExecutionEventBus, client: ClientUser): Promise<void> {
    const store = this.server.store;
    const message = ctx.userMessage;
    const existing = store.byMessage(client.tokenId, this.agent.ownerAccountId, this.agent.agentId, message.messageId);
    if (existing !== null) return this.#replay(existing, bus);
    const now = new Date().toISOString();
    const task: Task = { id: ctx.taskId, contextId: ctx.contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: now }, artifacts: [], history: [message], metadata: undefined };
    try {
      store.upsertTask({ taskId: task.id, contextId: task.contextId, tokenId: client.tokenId, userId: client.userId, ownerAccountId: this.agent.ownerAccountId, agentId: this.agent.agentId,
        requestId: null, messageId: message.messageId, taskJson: JSON.stringify(Task.toJSON(task)), state: stateName(TaskState.TASK_STATE_SUBMITTED) });
    } catch {
      // A concurrent submit of the same message won the unique key: answer with its task.
      const winner = store.byMessage(client.tokenId, this.agent.ownerAccountId, this.agent.agentId, message.messageId);
      if (winner !== null) return this.#replay(winner, bus);
      throw new Error("a2a_task_not_recorded");
    }
    bus.publish(AgentEvent.task(task));
    const body = inputTextOf(message);
    if (body === null) return this.#end(bus, task, TaskState.TASK_STATE_REJECTED, TEXT.textOnly);
    // Bytes are fetched and checked before admission, so an unusable attachment-only message is refused cleanly.
    const plans = await this.#plan(message);
    if (body === "" && !plans.some(plan => plan.file !== null)) return this.#end(bus, task, TaskState.TASK_STATE_REJECTED, plans.length === 0 ? TEXT.textOnly : TEXT.attachments);
    const view = this.server.resolve(client.userId, this.agent);
    if (view === null || (!view.a2aPublished && !client.ssh && !client.contactGranted)) return this.#end(bus, task, TaskState.TASK_STATE_REJECTED, TEXT.notAdmitted);
    const imported = this.#publish(plans, ctx, client.userId);
    const text = [body, imported.section].filter(chunk => chunk !== "").join("\n\n");
    let admitted: PersonalTaskView;
    try {
      const conversationId = /^[A-Za-z0-9._:-]{1,128}$/u.test(ctx.contextId) ? ctx.contextId : sha(ctx.contextId);
      admitted = await this.server.service.admitA2aTask(client.userId, {
        source: { provider: "a2a", connectionScope: `a2a:${client.tokenId}`, conversationId, messageId: sha(message.messageId) },
        agent: { ...this.agent, revision: view.revision }, input: text,
        idempotencyKey: sha(`${client.tokenId}|${this.agent.agentId}|${message.messageId}`),
      });
    } catch (error) {
      const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
      return this.#end(bus, task, TaskState.TASK_STATE_REJECTED, code === "INVALID_INPUT" ? TEXT.invalidInput : TEXT.notAdmitted);
    }
    store.setRequestId(task.id, admitted.request.requestId);
    try { this.#grant(admitted.request.requestId, imported.revisionIds); } catch { /* the task still runs; it just cannot read the attachments */ }
    // A cancel that arrived while the task was being admitted had no request to cancel yet: honour it now.
    if (this.tasks.cancelling.has(task.id)) { await this.server.service.cancelTask(client.userId, admitted.request.requestId).catch(() => undefined); return; }
    await this.#follow({ taskId: task.id, contextId: task.contextId, requestId: admitted.request.requestId, userId: client.userId, sink: busSink(bus), lastState: TaskState.TASK_STATE_SUBMITTED });
  }

  /** A retried submit: the original task is the answer; the retry never starts a second personal task. */
  async #replay(first: A2aInboundRecord, bus: ExecutionEventBus): Promise<void> {
    // The original submit inserts the row before it admits the personal task (the row is what de-duplicates), so for a moment
    // the row has no request id yet. Wait for it (or for a rejection) instead of answering with a stale SUBMITTED. If admission
    // takes longer than ADMIT_WAIT_MS the retry gets the SUBMITTED snapshot and can poll GetTask; a crash between admission and
    // the request-id write leaves the row to resume(), which rejects it.
    let existing = first;
    if (this.server.isLocal(first)) {
      for (const end = Date.now() + ADMIT_WAIT_MS; existing.requestId === null && !TERMINAL.has(stateOf(existing)) && Date.now() < end;) {
        await sleep(25);
        existing = this.server.store.get(first.taskId) ?? existing;
      }
    }
    const snapshot = taskOf(existing);
    bus.publish(AgentEvent.task(snapshot));
    for (;;) {
      const row = this.server.store.get(existing.taskId);
      if (row === null) return;
      const state = stateOf(row);
      const current = taskOf(row);
      // Terminal and INPUT_REQUIRED end this request's stream; any other state ends it when the original follower is gone.
      if (TERMINAL.has(state) || state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        if (current.status !== undefined) bus.publish(AgentEvent.statusUpdate({ taskId: current.id, contextId: current.contextId, status: current.status, metadata: undefined }));
        return;
      }
      if (this.server.follower(existing.taskId) === undefined) return;
      await sleep(this.server.pollMs);
    }
  }

  async #followUp(ctx: RequestContext, bus: ExecutionEventBus, client: ClientUser, task: Task): Promise<void> {
    const record = this.server.store.getForToken(client.tokenId, ctx.taskId);
    if (record === null || record.requestId === null) throw new Error("a2a_task_not_recorded");
    const waiting = task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED;
    let text = inputTextOf(ctx.userMessage) ?? "";
    if (waiting && (ctx.userMessage.parts ?? []).some(part => part.content?.$case === "raw" || part.content?.$case === "url")) {
      // Grants are written before the reply so the resumed task can read the new revisions on its first turn.
      const imported = this.#publish(await this.#plan(ctx.userMessage), ctx, record.userId);
      try { this.#grant(record.requestId, imported.revisionIds); } catch { /* reply proceeds without the attachment */ }
      text = [text, imported.section].filter(chunk => chunk !== "").join("\n\n");
    }
    let accepted = false;
    if (waiting && text !== "") {
      // Through the delivery port's answer funnel; whatever is not accepted (a concurrent reply won, the task moved on, the service
      // cannot take it yet) is answered with the same "not accepting" status as before.
      accepted = (await createAnswerCollector({ reply: (userId, taskId, _revision, message) => this.server.service.replyChannelTask(userId, taskId, message) })
        .collect({ kind: "reply", userId: record.userId, taskId: record.requestId, text, source: "a2a" })).outcome === "accepted";
    }
    if (accepted) {
      this.#status(bus, ctx.taskId, ctx.contextId, TaskState.TASK_STATE_WORKING);
      // The Console watcher may have started a loop for this task between the reply and here; its events reach this request's bus too.
      const live = this.server.follower(ctx.taskId);
      if (live !== undefined) { await live.done; return; }
      await this.#follow({ taskId: ctx.taskId, contextId: ctx.contextId, requestId: record.requestId, userId: record.userId, sink: busSink(bus), lastState: TaskState.TASK_STATE_WORKING });
      return;
    }
    // No state change. Returning while another request still projects on this bus would close it under that request, so wait it out.
    const current = this.server.store.get(ctx.taskId);
    const state = current === null ? task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED : stateOf(current);
    this.#status(bus, ctx.taskId, ctx.contextId, state, agentMessage(ctx.taskId, ctx.contextId, [textPart(TEXT.notAccepting)]));
    await this.server.follower(ctx.taskId)?.done;
  }

  /** Restart: follows a stored inbound task without any SDK request behind it. Resolves when the loop ends. */
  adopt(record: A2aInboundRecord, buses: ExecutionEventBusManager): Promise<void> {
    if (record.requestId === null) return Promise.resolve();
    const context = new ServerCallContext({ user: new ClientUser(record.tokenId, record.userId, []) });
    const bus = () => buses.createOrGetByTaskId(record.taskId, context);
    bus(); // exists from now on, so SubscribeToTask attaches to it (the SDK only attaches to a bus that already exists)
    // What the stored Task already carries must not be announced twice when the final answer is projected.
    const committed = new Set<string>();
    for (const artifact of taskOf(record).artifacts ?? []) {
      const part = artifact.parts?.[0]?.content;
      if (artifact.name !== "result" || part?.$case !== "text") continue;
      committed.add(`${artifact.artifactId}\u0000`); committed.add(`\u0001${sha(part.value)}`);
    }
    const sink = new SnapshotSink(new ResultManager(this.tasks, context), bus);
    return this.#follow({ taskId: record.taskId, contextId: record.contextId, requestId: record.requestId, userId: record.userId, sink,
      lastState: stateOf(record), committed, adopted: true })
      .finally(() => { buses.getByTaskId(record.taskId, context)?.finished(); buses.cleanupByTaskId(record.taskId, context); });
  }

  #status(bus: Pick<Sink, "publish">, taskId: string, contextId: string, state: TaskState, message?: Message): void {
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state, message, timestamp: new Date().toISOString() }, metadata: undefined }));
  }

  #end(bus: ExecutionEventBus, task: Task, state: TaskState, text: string): void {
    this.#persist(task.id, state, text);
    this.#status(bus, task.id, task.contextId, state, agentMessage(task.id, task.contextId, [textPart(text)]));
    this.server.store.setProjection(task.id, 0, true);
    this.server.notifyTaskSettled(task.id);
  }

  /** Polls the run-event log and the task view until the task parks (question) or ends. */
  async #follow(c: FollowContext): Promise<void> {
    const signal = { wake: () => undefined as void };
    const follower: Follower = { kick: () => signal.wake(), done: Promise.resolve() };
    follower.done = this.#followLoop(c, signal).finally(() => { if (this.server.follower(c.taskId) === follower) this.server.setFollower(c.taskId, null); });
    this.server.setFollower(c.taskId, follower);
    await follower.done;
  }

  async #followLoop(c: FollowContext, signal: { wake: () => void }): Promise<void> {
    const store = this.server.store;
    let stopped = false;
    const onFinished = () => { stopped = true; signal.wake(); };
    const off = c.sink.onFinished(onFinished);
    let after = store.get(c.taskId)?.projectedReadSeq ?? 0;
    let failures = 0;
    let grace = 0;
    const committed = c.committed ?? new Set<string>();
    const traceState = {
      after: 0,
      steps: [] as TraceStep[],
      emitted: new Set<string>(),
      emittedReal: false,
    };
    if (c.adopted === true) {
      const existing = store.get(c.taskId);
      if (existing !== null) {
        for (const item of taskOf(existing).history ?? []) {
          if (item.role !== Role.ROLE_AGENT) continue;
          const said = textOf(item).trim();
          if (said !== "") {
            traceState.emitted.add(said);
            if (said !== MONOLOGUE_FALLBACK_ZH) traceState.emittedReal = true;
          }
        }
      }
    }
    try {
      while (!stopped && !this.server.closed) {
        let wait = this.server.pollMs;
        try {
          let more = true;
          while (more) {
            const page = this.server.service.taskEventsPage(c.userId, c.requestId, after, 200);
            for (const logged of page.events) {
              // Surface human intention and concrete plan milestones from trace before any answer artifact, question, or terminal.
              if (logged.event.kind === "question" || logged.event.kind === "terminal"
                || (logged.event.kind === "body.commit" && logged.event.purpose !== "progress")) {
                await this.#syncTraceMonologue(c, traceState);
              }
              // Anything the task published before it asked or ended is announced before that status.
              if (logged.event.kind === "question" || logged.event.kind === "terminal") this.#revisions(c);
              const outcome = this.#project(c, logged, committed, traceState);
              after = logged.readSeq;
              if (outcome !== null) {
                await c.sink.flush(); store.setProjection(c.taskId, after, outcome === "terminal");
                if (outcome === "terminal") this.server.notifyTaskSettled(c.taskId);
                if (outcome === "parked") this.server.watch(c.taskId); // an answer or cancel in the Console reaches this task only through the watcher
                return;
              }
              store.setProjection(c.taskId, after, false);
            }
            more = page.next !== null;
          }
          await this.#syncTraceMonologue(c, traceState);
          this.#revisions(c);
          const view = await this.server.service.task(c.userId, c.requestId);
          failures = 0;
          const outcome = this.#fromView(c, view, committed, grace);
          if (outcome === "terminal") { await c.sink.flush(); store.setProjection(c.taskId, after, true); this.server.notifyTaskSettled(c.taskId); return; }
          if (outcome === "grace") { grace += 1; wait = 100; }
        } catch {
          failures += 1;
          if (failures >= 5) {
            this.#status(c.sink, c.taskId, c.contextId, TaskState.TASK_STATE_FAILED, agentMessage(c.taskId, c.contextId, [textPart(TEXT.failed), dataPart({ reason: "task_unavailable" })]));
            await c.sink.flush();
            store.setProjection(c.taskId, after, true);
            this.server.notifyTaskSettled(c.taskId);
            return;
          }
        }
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, wait);
          signal.wake = () => { clearTimeout(timer); resolve(); };
        });
      }
    } finally { off(); }
  }

  /** Streams sanitized human-intent and plan-procedure thoughts from PersonalTraceStore onto A2A WORKING updates. */
  async #syncTraceMonologue(
    c: FollowContext,
    state: { after: number; steps: TraceStep[]; emitted: Set<string>; emittedReal: boolean },
  ): Promise<void> {
    if (typeof this.server.service.trace !== "function") return;
    try {
      for (let i = 0; i < 4; i += 1) {
        const page = await this.server.service.trace(c.userId, c.requestId, { after: state.after, limit: 200 });
        if (page.steps.length > 0) {
          state.steps.push(...page.steps);
          if (state.steps.length > 400) state.steps.splice(0, state.steps.length - 400);
          state.after = Math.max(state.after, page.nextAfter);
        }
        if (!page.hasMore || page.steps.length === 0) break;
      }
    } catch { return; }
    if (state.steps.length === 0) return;
    const view = monologueFromTrace(state.steps, { limit: 32 });
    if (!view.active || view.lines.length === 0) return;
    const sanitize = (text: string) => replyPathPolicy().sanitize(text).trim();
    for (const rawLine of view.lines) {
      if (rawLine === MONOLOGUE_FALLBACK_ZH && state.emittedReal) continue;
      const clean = sanitize(rawLine);
      if (clean === "" || state.emitted.has(clean)) continue;
      state.emitted.add(clean);
      if (rawLine !== MONOLOGUE_FALLBACK_ZH) state.emittedReal = true;
      c.lastState = TaskState.TASK_STATE_WORKING;
      this.#status(
        c.sink,
        c.taskId,
        c.contextId,
        TaskState.TASK_STATE_WORKING,
        agentMessage(c.taskId, c.contextId, [textPart(clean), dataPart({ kind: "progress" })]),
      );
    }
  }

  /** One logged event onto the wire. Candidate bodies (start/delta/reset) and raw tool-stage chatter are dropped. */
  #project(
    c: FollowContext,
    logged: LoggedEvent,
    committed: Set<string>,
    traceState: { emitted: Set<string>; emittedReal: boolean },
  ): Outcome {
    const event = logged.event;
    switch (event.kind) {
      case "status":
        if (event.code === "running") this.#state(c, TaskState.TASK_STATE_WORKING);
        else if (event.code === "waiting_approval" || event.code === "waiting_account") this.#approval(c);
        return null;
      case "stage":
        // Do not spam external A2A clients with raw tool_batch/tool_batch_done stage chatter;
        // human intention and concrete procedure flow via #syncTraceMonologue instead.
        this.#state(c, TaskState.TASK_STATE_WORKING);
        return null;
      case "body.commit":
        if (event.purpose === "progress") {
          if (event.outputId.startsWith("host-progress:")) return null;
          const accepted = acceptMonologue(replyPathPolicy().sanitize(event.text));
          if (accepted !== null && !traceState.emitted.has(accepted)) {
            traceState.emitted.add(accepted);
            traceState.emittedReal = true;
            c.lastState = TaskState.TASK_STATE_WORKING;
            this.#status(
              c.sink,
              c.taskId,
              c.contextId,
              TaskState.TASK_STATE_WORKING,
              agentMessage(c.taskId, c.contextId, [textPart(accepted), dataPart({ kind: "progress" })]),
            );
          }
        } else this.#artifact(c, event.outputId, event.text, committed);
        return null;
      case "question":
        c.lastState = TaskState.TASK_STATE_INPUT_REQUIRED;
        this.#status(c.sink, c.taskId, c.contextId, TaskState.TASK_STATE_INPUT_REQUIRED, agentMessage(c.taskId, c.contextId, [textPart(event.text)]));
        return "parked";
      case "terminal":
        this.#finish(c, event.code, event.reasonCode, committed);
        return "terminal";
      default:
        return null;
    }
  }

  /** The live task view is the backstop for states the log may not carry (approvals) and for a terminal whose event is late. */
  #fromView(c: FollowContext, view: PersonalTaskView, committed: Set<string>, grace: number): Outcome | "grace" {
    switch (view.status) {
      case "waiting_for_approval":
      case "waiting_for_account":
        this.#approval(c, view);
        return null;
      case "running":
        if (c.lastState === TaskState.TASK_STATE_AUTH_REQUIRED || c.lastState === TaskState.TASK_STATE_INPUT_REQUIRED) this.#state(c, TaskState.TASK_STATE_WORKING); // answered in the Console: no A2A request saw the reply
        return null;
      case "unknown":
        if (c.adopted !== true) return null;
        // falls through
      case "completed": case "failed": case "cancelled": case "unavailable":
        // The terminal log event normally lands with (or just before) the status; give it a moment before inferring.
        if (grace < 5) return "grace";
        this.#revisions(c);
        const lost = view.status === "unavailable" || view.status === "unknown";
        this.#finish(c, lost ? "failed" : view.status, lost ? view.status : undefined, committed, view.result?.text);
        return "terminal";
      default:
        return null;
    }
  }

  #state(c: FollowContext, state: TaskState, text?: string): void {
    if (c.lastState === state) return;
    // SUBMITTED never follows WORKING; INPUT_REQUIRED is reported only by the question event.
    c.lastState = state;
    this.#status(c.sink, c.taskId, c.contextId, state, text === undefined ? undefined : agentMessage(c.taskId, c.contextId, [textPart(text)]));
  }

  /**
   * AUTH_REQUIRED with the pending decisions attached (never the owner's confirmation codes), and the owner told
   * once per parked task. Without the payload the peer cannot show what it is waiting for and the task looks stuck.
   */
  #approval(c: FollowContext, known?: PersonalTaskView): void {
    let view = known;
    if (view === undefined) {
      void this.server.service.task(c.userId, c.requestId)
        .then(v => { this.#approval(c, v); })
        .catch(() => { this.#approval(c, { approvals: [] } as unknown as PersonalTaskView); });
      return;
    }
    const pending: A2aApprovalNotice["approvals"] = [
      ...(view.approvals ?? []).filter(a => a.state === "pending").map(a => ({
        kind: "personal_action" as const, tool: a.actionId, serverId: a.provider, level: "write" as const,
        argsSummary: `${a.targetSummary} ${a.effectSummary}`.trim(),
      })),
      ...(view.mcpApprovals ?? []).filter(a => a.state === "pending").map(a => ({
        kind: "mcp_tool" as const, tool: a.tool, serverId: a.serverId, level: a.level, argsSummary: a.argsSummary,
        ...(a.reason === undefined ? {} : { reason: a.reason }),
      })),
    ];
    if (c.approvalNotified !== true && pending.length > 0) {
      c.approvalNotified = true;
      this.server.notifyApprovalNeeded({ taskId: c.taskId, ownerAccountId: c.userId, approvals: pending });
    }
    if (c.lastState === TaskState.TASK_STATE_AUTH_REQUIRED) return;
    c.lastState = TaskState.TASK_STATE_AUTH_REQUIRED;
    this.#status(c.sink, c.taskId, c.contextId, TaskState.TASK_STATE_AUTH_REQUIRED,
      agentMessage(c.taskId, c.contextId, [textPart(TEXT.approval), dataPart({ kind: "approval_required", approvals: pending })]));
  }

  #artifact(c: FollowContext, outputId: string, text: string, committed: Set<string>): void {
    // The run commits each model turn and then the chosen result again under its own id: the same text is one artifact on the wire.
    const key = `${outputId}\u0000`, textKey = `\u0001${sha(text)}`;
    if (committed.has(key) || committed.has(textKey) || text.trim() === "") return;
    committed.add(key); committed.add(textKey);
    c.sink.publish(AgentEvent.artifactUpdate({
      taskId: c.taskId, contextId: c.contextId, append: false, lastChunk: true, metadata: undefined,
      artifact: { artifactId: outputId, name: "result", description: "", parts: [textPart(text)], metadata: undefined, extensions: [] },
    }));
  }

  /**
   * Announces every revision the personal task published since the last look: text as a text part, json as a data part,
   * a file as ONE url part pointing at a short-lived, object-scoped link (never a path or a long-lived credential).
   * Metadata is additive: a peer that ignores it still gets the content. Failures here never fail the task.
   */
  #revisions(c: FollowContext): void {
    const store = this.server.store, service = this.server.service;
    let known: Set<string>;
    let records: ReturnType<PersonalToolsService["artifactsFor"]>;
    try { known = store.projectedRevisions(c.taskId); records = service.artifactsFor(c.requestId); } catch { return; }
    for (const found of records) {
      // Content this task itself imported from another peer is not the task's own output: it is never relayed onward.
      if (known.has(found.revisionId) || (found.source !== null && Object.hasOwn(found.source, "remote"))) continue;
      try {
        let part: Part;
        if (found.kind === "file") {
          const links = service.a2aArtifactLinks();
          links.prune(this.server.now);
          const client = store.get(c.taskId)?.tokenId;
          if (client === undefined) continue;
          const { token } = links.issue({ revisionId: found.revisionId, clientTokenId: client, taskId: c.taskId, ttlMs: LINK_TTL_MS, now: this.server.now });
          part = { content: { $case: "url", value: `${this.server.origin}/a2a/artifacts/${token}` }, metadata: undefined, filename: found.name, mediaType: found.mediaType };
        } else {
          const read = service.artifactForLink(found.revisionId);
          if (read === null) continue;
          const text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
          part = found.kind === "text"
            ? { content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: found.mediaType }
            : { content: { $case: "data", value: JSON.parse(text) as Record<string, unknown> }, metadata: undefined, filename: "", mediaType: "application/json" };
        }
        c.sink.publish(AgentEvent.artifactUpdate({
          taskId: c.taskId, contextId: c.contextId, append: false, lastChunk: true, metadata: undefined,
          artifact: { artifactId: found.revisionId, name: found.name, description: found.description, parts: [part], extensions: [],
            metadata: { voxloom: { artifact_id: found.artifactId, revision_id: found.revisionId, sha256: found.sha256, size_bytes: found.sizeBytes, kind: found.kind,
              ...(found.supersedesRevisionId === null ? {} : { supersedes_revision_id: found.supersedesRevisionId }),
              ...(found.derivedFromRevisionId === null ? {} : { derived_from_revision_id: found.derivedFromRevisionId }),
              ...(found.source === null ? {} : { source: found.source }) } } },
        }));
        store.markRevisionProjected(c.taskId, found.revisionId);
        known.add(found.revisionId);
      } catch { /* a revision that cannot be projected is skipped; the answer artifact and the status still flow */ }
    }
  }

  #finish(c: FollowContext, code: string, reason: string | undefined, committed: Set<string>, fallbackText?: string): void {
    const log = this.server.service.runEventLog;
    if (code === "completed") {
      if (committed.size === 0) {
        const body = log.finalBody(c.requestId) ?? fallbackText ?? null;
        if (body !== null) this.#artifact(c, "result", body, committed);
      }
      this.#status(c.sink, c.taskId, c.contextId, TaskState.TASK_STATE_COMPLETED);
      return;
    }
    if (code === "cancelled") return this.#status(c.sink, c.taskId, c.contextId, TaskState.TASK_STATE_CANCELED, agentMessage(c.taskId, c.contextId, [textPart(TEXT.cancelled)]));
    if (code === "not_started") return this.#status(c.sink, c.taskId, c.contextId, TaskState.TASK_STATE_REJECTED, agentMessage(c.taskId, c.contextId, [textPart(TEXT.notAdmitted), dataPart({ reason: reasonCode(reason, "not_started") })]));
    // failed / stream_lost / partial: what was committed stays available as an artifact.
    this.#status(c.sink, c.taskId, c.contextId, TaskState.TASK_STATE_FAILED, agentMessage(c.taskId, c.contextId, [textPart(TEXT.failed), dataPart({ reason: reasonCode(reason, code) })]));
  }
}
