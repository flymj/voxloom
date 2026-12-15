import { renderRunInput } from "./context-render.ts";
import { AgentApiError } from "./errors.ts";
import { approvalsOfParts, createProjector, errorFromRpc, errorFromStatus, isRecord, runStatusOf, stateName, textOfParts } from "./a2a-wire.ts";
import { a2aFiles, fileParts, type A2aArtifactCache } from "./a2a-files.ts";
import type { A2aPart, A2aTask } from "./a2a-wire.ts";
import { readSse } from "./sse.ts";
import type { AgentBackend, AgentInfo, ConversationHistory, EventsOptions, LoggedRunEvent, Meta, PublicAgentProfile, RunEvent, RunView, StartRunInput } from "./types.ts";
import { abortError, sleep } from "./util.ts";

// An A2A peer (JSON-RPC over HTTP + SSE, protocol 1.0) as an AgentBackend, at A2A's capability level: committed bodies
// only (no token deltas), questions through INPUT_REQUIRED, approvals shown but decided by the peer's owner (never here), inline file inputs and cached file artifacts, no bundles. The entry is `@voxloom/agent-client/a2a`.

export { renderRunInput } from "./context-render.ts";

export interface A2aBackendOptions {
  /** The Agent's A2A endpoint (for VoxLoom `https://host/a2a/agents/<id>`). The card is read from `<agentUrl>/.well-known/agent-card.json`. */
  agentUrl: string;
  /** Sent as `Authorization: Bearer` to `agentUrl`'s origin only, never anywhere else. */
  token?: string;
  fetch?: typeof fetch;
  artifactCache?: A2aArtifactCache;
  /** An already fetched Agent Card (skips the card request). */
  card?: unknown;
  /** Refreshes discovery metadata for an already connected peer without resetting conversation state. */
  refreshCard?: () => Promise<Record<string, unknown>>;
  /** Interval between GetTask polls when the card does not advertise streaming, and while a task waits for input. Default 1000 ms. */
  pollIntervalMs?: number;
  /** Delay before reconnect/retry number `attempt` (1-based). Default: 200 ms doubling, at most 5 s. */
  retryDelayMs?: (attempt: number) => number;
}

/** Consecutive transport failures after which an event stream gives up. */
export const MAX_A2A_FAILURES = 5;
const defaultDelay = (attempt: number): number => Math.min(5_000, 200 * 2 ** (attempt - 1));
const unsupported = (what: string): AgentApiError => new AgentApiError("unsupported", `${what} is not supported over A2A.`, 0);

interface TaskNote { contextId: string | undefined; conversation: string | null; input: string; createdAt: number; revision: number; key: string }

export function publicAgentProfile(card: Record<string, unknown>): PublicAgentProfile {
  const clean = (value: unknown, max: number) => typeof value === "string"
    ? value.slice(0, max).replace(/[\u0000-\u001f\u007f]/gu, " ").trim() : "";
  const list = (value: unknown, max: number) => Array.isArray(value)
    ? value.slice(0, 8).map(item => clean(item, max)).filter(Boolean) : [];
  const ids = new Set<string>();
  const skills = (Array.isArray(card.skills) ? card.skills.slice(0, 32) : []).flatMap(raw => {
    if (!isRecord(raw)) return [];
    const id = clean(raw.id, 128);
    const name = clean(raw.name, 128);
    const description = clean(raw.description, 2048);
    if (!id || !name || !description || ids.has(id)) return [];
    ids.add(id);
    return [{ id, name, description, tags: list(raw.tags, 64), examples: list(raw.examples, 512) }];
  });
  return { description: clean(card.description, 2048), skills };
}

export function createA2aBackend(options: A2aBackendOptions): AgentBackend {
  const agentUrl = options.agentUrl.replace(/\/+$/u, "");
  const doFetch = options.fetch ?? ((input: Request | string | URL, init?: RequestInit) => fetch(input, init));
  const pollMs = options.pollIntervalMs ?? 1_000;
  const delayFor = options.retryDelayMs ?? defaultDelay;
  const origin = new URL(agentUrl).origin;
  const files = a2aFiles(origin, doFetch, options.artifactCache);
  const bearer: Record<string, string> = options.token === undefined ? {} : { authorization: `Bearer ${options.token}` };

  let cardPromise: Promise<Record<string, unknown>> | null = options.card === undefined ? null : Promise.resolve(isRecord(options.card) ? options.card : {});
  let cardReadAt = Date.now();
  let cardRefresh: Promise<void> | null = null;
  const notes = new Map<string, TaskNote>();
  const direct = new Map<string, { view: RunView; events: RunEvent[] }>();

  async function transport(url: string, init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
    let response: Response;
    try { response = await doFetch(url, { ...init, ...(signal === undefined ? {} : { signal }) }); }
    catch (error) {
      if (signal?.aborted) throw abortError(signal);
      throw new AgentApiError("unavailable", `The A2A peer could not be reached: ${error instanceof Error ? error.message : String(error)}`, 0);
    }
    return response;
  }

  function loadCard(): Promise<Record<string, unknown>> {
    cardPromise ??= (async () => {
      const response = await transport(`${agentUrl}/.well-known/agent-card.json`, { headers: { accept: "application/json", ...bearer } }, undefined);
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw errorFromStatus(response.status); }
      try { const body: unknown = await response.json(); if (isRecord(body)) return body; } catch { /* fall through */ }
      throw new AgentApiError("internal_error", "The A2A peer answered with an unreadable Agent Card.", response.status);
    })();
    cardPromise.catch(() => { cardPromise = null; }); // a failed card load is retried by the next call
    return cardPromise;
  }

  /** The JSON-RPC endpoint: the card's JSONRPC interface when it is on `agentUrl`'s origin, otherwise `agentUrl` itself. */
  function endpointOf(card: Record<string, unknown>): { url: string; version: string } {
    const interfaces = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces.filter(isRecord) : [];
    const chosen = interfaces.find(item => typeof item.protocolBinding === "string" && item.protocolBinding.toUpperCase() === "JSONRPC");
    let url = agentUrl;
    if (typeof chosen?.url === "string") {
      try { const candidate = new URL(chosen.url, `${agentUrl}/`); if (candidate.origin === origin) url = candidate.href; } catch { /* keep agentUrl */ }
    }
    const version = typeof chosen?.protocolVersion === "string" && chosen.protocolVersion !== "" ? chosen.protocolVersion : "1.0";
    return { url, version };
  }
  const streamingOf = (card: Record<string, unknown>): boolean => isRecord(card.capabilities) && card.capabilities.streaming === true;

  let nextId = 0;
  /** One JSON-RPC call. Yields the `result` of every frame: one for a plain answer, many for an SSE stream. */
  async function* call(method: string, params: unknown, signal?: AbortSignal, streaming = false): AsyncGenerator<unknown> {
    const card = await loadCard();
    const { url, version } = endpointOf(card);
    nextId += 1;
    const id = nextId;
    const response = await transport(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: streaming ? "text/event-stream, application/json" : "application/json", "a2a-version": version, ...bearer },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }, signal);
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (response.ok && type.includes("text/event-stream") && response.body !== null) {
      for await (const message of readSse(response.body)) {
        let frame: unknown;
        try { frame = JSON.parse(message.data); } catch { continue; } // a malformed frame is ignored
        if (!isRecord(frame)) continue;
        if (frame.error !== undefined) throw errorFromRpc(frame.error);
        if (frame.result !== undefined) yield frame.result;
      }
      return;
    }
    let body: unknown;
    try { body = JSON.parse(await response.text()); } catch { body = undefined; }
    if (isRecord(body) && body.error !== undefined) throw errorFromRpc(body.error);
    if (!response.ok) throw errorFromStatus(response.status);
    if (!isRecord(body) || body.result === undefined) throw new AgentApiError("internal_error", "The A2A peer answered with an unreadable body.", response.status);
    yield body.result;
  }
  async function once(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    for await (const result of call(method, params, signal)) return result;
    throw new AgentApiError("internal_error", "The A2A peer answered with nothing.", 0);
  }

  const taskIn = (result: unknown): A2aTask | null => {
    if (!isRecord(result)) return null;
    if (isRecord(result.task)) return result.task as unknown as A2aTask;
    return typeof result.id === "string" && isRecord(result.status) ? result as unknown as A2aTask : null;
  };
  const needTask = (result: unknown): A2aTask => taskIn(result) ?? (() => { throw new AgentApiError("internal_error", "The A2A peer did not answer with a task.", 0); })();

  async function agentInfo(): Promise<AgentInfo> {
    if (options.refreshCard && Date.now() - cardReadAt >= 30_000) {
      cardRefresh ??= options.refreshCard().then(card => {
        cardPromise = Promise.resolve(card);
        cardReadAt = Date.now();
      }).finally(() => { cardRefresh = null; });
      await cardRefresh;
    }
    const card = await loadCard();
    const url = new URL(agentUrl);
    const agentId = url.pathname.split("/").filter(part => part !== "").pop() ?? "agent";
    const revision = Number.parseInt(String(card.version ?? ""), 10);
    return {
      ref: `${url.host}/${agentId}`, ownerAccountId: url.host, agentId, revision: Number.isSafeInteger(revision) ? revision : 0,
      name: typeof card.name === "string" && card.name !== "" ? card.name : agentId,
      access: "a2a", serviceProfile: "a2a", kind: "a2a", enabled: true,
      callable: { submitTask: true, getTask: true, update: true },
      publicProfile: publicAgentProfile(card),
      ...(typeof card.description === "string" ? { description: card.description } : {}),
    };
  }

  const inputOf = (task: A2aTask): string => {
    const first = (task.history ?? []).find(message => typeof message.role === "string" && /^(?:ROLE_)?USER$/iu.test(message.role));
    return first === undefined ? "" : textOfParts(first.parts);
  };
  const stamp = (value: string | undefined, fallback: number): number => { const parsed = value === undefined ? NaN : Date.parse(value); return Number.isFinite(parsed) ? parsed : fallback; };

  /**
   * The run view of a task. `revision` is synthetic: A2A has no revision, so it counts the observed changes of this
   * task (state, status message, number of artifacts and history entries) from 1, per backend instance. It only ever
   * grows; a consumer must not compare it with a number from another client instance.
   */
  async function view(task: A2aTask, hint: Partial<TaskNote> = {}): Promise<RunView> {
    const info = await agentInfo();
    const state = stateName(task.status?.state);
    const message = task.status?.message;
    const key = JSON.stringify([state, message?.messageId ?? textOfParts(message?.parts), task.artifacts?.length ?? 0, task.history?.length ?? 0]);
    const known = notes.get(task.id);
    const note: TaskNote = known ?? {
      contextId: task.contextId, conversation: hint.conversation ?? null, input: hint.input ?? inputOf(task), createdAt: hint.createdAt ?? stamp(task.status?.timestamp, Date.now()), revision: 0, key: "",
    };
    if (note.key !== key) { note.revision += 1; note.key = key; }
    if (known === undefined) notes.set(task.id, note);
    if (note.input === "") note.input = inputOf(task);
    const artifacts = (task.artifacts ?? []).map(item => textOfParts(item.parts)).filter(text => text !== "");
    const resultText = artifacts.at(-1) ?? (state === "TASK_STATE_COMPLETED" ? textOfParts(message?.parts) : "");
    // AUTH_REQUIRED: the peer's owner decides; the items are shown read-only (no approvalId can decide them here).
    const approvals = state === "TASK_STATE_AUTH_REQUIRED"
      ? approvalsOfParts(message?.parts).map((item, index) => ({
          approvalId: `a2a:${task.id}:${index}`, state: "pending",
          targetSummary: item.kind === "mcp_tool" ? `${item.serverId} · ${item.tool}` : item.tool,
          effectSummary: item.argsSummary,
        }))
      : [];
    return {
      ...await files.collect(task),
      taskId: task.id, status: runStatusOf(state), revision: note.revision,
      title: note.input.slice(0, 80), input: note.input,
      agent: { ref: info.ref, ownerAccountId: info.ownerAccountId, agentId: info.agentId, revision: info.revision },
      createdAt: note.createdAt, revokedAt: null,
      question: state === "TASK_STATE_INPUT_REQUIRED" ? textOfParts(message?.parts) || null : null,
      result: state === "TASK_STATE_COMPLETED" ? { text: resultText, completedAt: stamp(task.status?.timestamp, Date.now()) } : null,
      attention: null, attentionSource: null, team: null, collaboration: null,
      approvals, selfApprovals: [], mcpApprovals: [], cancellationRequested: false,
      conversation: note.conversation,
    };
  }

  function directReply(messageId: string, text: string, info: AgentInfo): { view: RunView; events: RunEvent[] } {
    const now = Date.now();
    const taskId = `message:${messageId}`;
    const outputId = "reply";
    return {
      view: {
        taskId, status: "completed", revision: 1, title: "", input: "", agent: { ref: info.ref, ownerAccountId: info.ownerAccountId, agentId: info.agentId, revision: info.revision },
        createdAt: now, revokedAt: null, question: null, result: { text, completedAt: now }, attention: null, attentionSource: null, team: null, collaboration: null,
        approvals: [], selfApprovals: [], mcpApprovals: [], cancellationRequested: false, conversation: null,
      },
      events: [{ kind: "body.commit", outputId, text }, { kind: "terminal", code: "completed", resultOutputId: outputId }],
    };
  }

  async function send(message: Record<string, unknown>, input: string, conversation: string | null): Promise<RunView> {
    const result = await once("SendMessage", { message, configuration: { returnImmediately: true } });
    const task = taskIn(result);
    if (task !== null) {
      if ((message.parts as A2aPart[]).length > 1) await files.collect({ id: task.id }, message.parts as A2aPart[]);
      return await view(task, { input, conversation, createdAt: Date.now() });
    }
    if (isRecord(result) && isRecord(result.message)) {
      // The peer answered without creating a task: keep the reply so getRun/events work for it.
      const reply = directReply(String(message.messageId), textOfParts((result.message as { parts?: never }).parts), await agentInfo());
      reply.view.input = input; reply.view.title = input.slice(0, 80);
      Object.assign(reply.view, await files.collect({ id: reply.view.taskId, artifacts: [result.message] }, message.parts as A2aPart[]));
      direct.set(reply.view.taskId, reply);
      return reply.view;
    }
    throw new AgentApiError("internal_error", "The A2A peer answered with neither a task nor a message.", 0);
  }

  async function* events(id: string, opts: EventsOptions = {}): AsyncGenerator<LoggedRunEvent> {
    const { signal } = opts;
    const after = opts.after ?? 0;
    let seq = 0;
    const out = function* (list: RunEvent[]): Generator<LoggedRunEvent> {
      for (const event of list) { seq += 1; if (seq > after) yield { readSeq: seq, at: Date.now(), event }; }
    };
    const replay = direct.get(id);
    if (replay !== undefined) { yield* out(replay.events); return; }
    const card = await loadCard();
    const streaming = streamingOf(card);
    const projector = createProjector();
    let failures = 0;
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      let progressed = false;
      try {
        if (streaming) {
          try {
            for await (const result of call("SubscribeToTask", { id }, signal, true)) {
              if (isRecord(result) && isRecord(result.artifactUpdate) && isRecord(result.artifactUpdate.artifact)) {
                await files.collect({ id, artifacts: [result.artifactUpdate.artifact] });
              }
              const list = projector.frame(result);
              if (list.length > 0) progressed = true;
              yield* out(list);
              if (projector.done) return;
            }
          } catch (error) {
            // UnsupportedOperation: the task is finished or parked and cannot be subscribed to; its snapshot below says which.
            if (!(error instanceof AgentApiError && error.code === "unsupported")) throw error;
          }
        }
        const snapshot = needTask(await once("GetTask", { id }, signal));
        await files.collect(snapshot);
        const list = projector.task(snapshot);
        if (list.length > 0) progressed = true;
        yield* out(list);
        if (projector.done) return;
        failures = 0;
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        // A verdict of the peer (not found, refused, unsupported) is final; only transport trouble and 5xx/429 are retried.
        if (!(error instanceof AgentApiError) || error.code !== "unavailable") throw error;
        failures = progressed ? 1 : failures + 1;
        if (failures >= MAX_A2A_FAILURES) throw error;
        await sleep(delayFor(failures), signal);
        continue;
      }
      if (!progressed) await sleep(pollMs, signal);
    }
  }

  return {
    async meta(): Promise<Meta> {
      const card = await loadCard();
      const { version } = endpointOf(card);
      return {
        backend: "a2a", product: typeof card.name === "string" ? card.name : "a2a-agent", version: typeof card.version === "string" ? card.version : "",
        api: { a2a: { protocolVersion: version } },
        capabilities: {
          runs: true, events: streamingOf(card) ? "sse" : "poll", tokenStreaming: false, context: false, files: true, runArtifacts: true, approvals: false,
          // No shared Agent session: a conversation id only groups tasks (A2A contextId); see conversationRuns.
          conversations: false, taskGrouping: true, bundles: false,
        },
      };
    },
    agents: async () => [await agentInfo()],
    async startRun(input: StartRunInput): Promise<RunView> {
      if (input.fileRefs?.length) throw unsupported("Unresolved file handles");
      await loadCard();
      const text = renderRunInput(input.input, input.context ?? []);
      const message = {
        messageId: input.idempotencyKey ?? crypto.randomUUID(), role: "ROLE_USER", parts: [{ text }, ...fileParts(input.files)],
        ...(input.conversation === undefined ? {} : { contextId: input.conversation }),
      };
      return await send(message, input.input, input.conversation ?? null);
    },
    getRunArtifactContent: files.content,
    async getRun(id: string): Promise<RunView> {
      const reply = direct.get(id);
      if (reply !== undefined) return reply.view;
      return await view(needTask(await once("GetTask", { id })));
    },
    events,
    async reply(id, input): Promise<RunView> {
      // expectedRevision is an Agent API concept (optimistic concurrency); A2A has none, so it is accepted and ignored.
      const note = notes.get(id);
      const message = { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text: input.message }], taskId: id, ...(note?.contextId === undefined ? {} : { contextId: note.contextId }) };
      const result = await once("SendMessage", { message, configuration: { returnImmediately: true } });
      const task = taskIn(result);
      return task !== null ? await view(task) : await view(needTask(await once("GetTask", { id })));
    },
    approve: async () => { throw unsupported("Approvals"); },
    async cancel(id: string): Promise<RunView> { return await view(needTask(await once("CancelTask", { id }))); },
    conversations: async () => { throw unsupported("Listing conversations"); },
    /** `ListTasks` filtered by `contextId`: the tasks that carried this conversation id, oldest first. An empty list is `not_found`. */
    async conversationRuns(id: string, opts?: { limit?: number }): Promise<ConversationHistory> {
      const limit = opts?.limit ?? 50;
      const result = await once("ListTasks", { contextId: id, pageSize: limit, includeArtifacts: true });
      const tasks = isRecord(result) && Array.isArray(result.tasks) ? result.tasks.filter(isRecord) as unknown as A2aTask[] : [];
      if (tasks.length === 0) throw new AgentApiError("not_found", "No task of this conversation was found.", 404);
      tasks.sort((a, b) => stamp(a.status?.timestamp, 0) - stamp(b.status?.timestamp, 0));
      const info = await agentInfo();
      const runs = [];
      for (const task of tasks.slice(-limit)) {
        const run = await view(task, { conversation: id });
        run.conversation = id;
        runs.push({ input: run.input, run });
      }
      return { conversation: { id, agent: { ownerAccountId: info.ownerAccountId, agentId: info.agentId } }, runs };
    },
    /** `ListTasks` without a `contextId` filter: recent tasks across conversations for this caller, oldest first. */
    async listRecentRuns(opts?: { limit?: number }): Promise<Array<{ conversationId: string; run: RunView }>> {
      const limit = opts?.limit ?? 50;
      const result = await once("ListTasks", { pageSize: limit, includeArtifacts: true });
      const tasks = isRecord(result) && Array.isArray(result.tasks) ? result.tasks.filter(isRecord) as unknown as A2aTask[] : [];
      tasks.sort((a, b) => stamp(a.status?.timestamp, 0) - stamp(b.status?.timestamp, 0));
      const runs: Array<{ conversationId: string; run: RunView }> = [];
      for (const task of tasks.slice(-limit)) {
        const conversationId = typeof task.contextId === "string" && task.contextId !== "" && task.contextId !== "flybots-key-check"
          ? task.contextId
          : null;
        if (conversationId === null) continue;
        const run = await view(task, { conversation: conversationId });
        run.conversation = conversationId;
        runs.push({ conversationId, run });
      }
      return runs;
    },
  };
}
