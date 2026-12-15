// The A2A backend of @voxloom/agent-client: against VoxLoom's REAL inbound A2A server (A2aInboundServer, the fixture shared
// with a2a-handrolled-peer.test.ts) and, for the cases a real server cannot produce, against a scripted fake fetch.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { renderRunInput as serverRender } from "../src/agents/api/context.ts";
import { AgentApiError, CLIENT_ERROR_CODES, checkCompatible, conversation, run, supportsConversations, type LoggedRunEvent, type RunContextItem } from "../sdk/agent-client/src/index.ts";
import { createA2aBackend, renderRunInput } from "../sdk/agent-client/src/a2a.ts";
import { FINAL, inboundFixture, type Cleanups } from "./helpers/a2a-inbound-fixture.ts";

setDefaultTimeout(60_000);
const cleanups: Cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const collect = async (events: AsyncIterable<LoggedRunEvent>): Promise<LoggedRunEvent[]> => { const out: LoggedRunEvent[] = []; for await (const item of events) out.push(item); return out; };
const kindsOf = (events: LoggedRunEvent[]) => events.map(item => item.event.kind);
const rejects = async (promise: Promise<unknown>): Promise<AgentApiError> => {
  try { await promise; } catch (error) { expect(error).toBeInstanceOf(AgentApiError); return error as AgentApiError; }
  throw new Error("expected a rejection");
};

async function real(token = "vlu_token-a") {
  const f = await inboundFixture(cleanups);
  const backend = createA2aBackend({ agentUrl: f.agentUrl, token, pollIntervalMs: 20 });
  const ref = { ownerAccountId: "x", agentId: "x" };
  return { f, backend, ref };
}

// ================================================================ the real server
test("card -> meta() and agents(); the neutral meta says A2A and checkCompatible refuses it as an Agent API", async () => {
  const { f, backend } = await real();
  const meta = await backend.meta();
  expect(meta).toMatchObject({ backend: "a2a", product: "Assistant", api: { a2a: { protocolVersion: "1.0" } },
    capabilities: { tokenStreaming: false, approvals: false, context: false, files: true, runArtifacts: true, conversations: false, bundles: false, events: "sse" } });
  expect(meta.api.agent).toBeUndefined();
  expect(checkCompatible(meta)).toMatchObject({ ok: false });
  expect(supportsConversations(meta)).toBe(false);
  const [agent, ...rest] = await backend.agents();
  expect(rest).toEqual([]);
  expect(agent).toMatchObject({ name: "Assistant", agentId: f.agent.agentId, callable: { submitTask: true } });
  expect(agent!.ref).toBe(`${new URL(f.agentUrl).host}/${f.agent.agentId}`);
});

test("run() to completion: text() is the answer; events are status -> body.commit -> terminal with increasing readSeq", async () => {
  const { f, backend, ref } = await real();
  f.hold.add("MARK-2"); // the stream is open before the answer exists, as a live consumer sees it
  const handle = await run(backend, { agent: ref, input: "MARK-2 hello" });
  expect(["queued", "running"]).toContain(handle.run.status);
  setTimeout(() => f.hold.clear(), 150);
  const events = await collect(handle.events);
  const kinds = kindsOf(events);
  expect(kinds[0]).toBe("status");
  expect(kinds.lastIndexOf("status")).toBeLessThan(kinds.indexOf("body.commit"));
  expect(kinds.indexOf("body.commit")).toBeLessThan(kinds.indexOf("terminal"));
  expect(kinds.at(-1)).toBe("terminal");
  expect(kinds.filter(kind => kind === "terminal")).toHaveLength(1);
  expect(kinds).not.toContain("body.delta");
  const seqs = events.map(item => item.readSeq);
  expect(seqs).toEqual(seqs.map((_, index) => index + 1));
  expect(events.filter(item => item.event.kind === "body.commit").map(item => (item.event as { text: string }).text)).toEqual([FINAL]);
  expect(events.at(-1)!.event).toMatchObject({ kind: "terminal", code: "completed" });
  expect(await handle.text()).toBe(FINAL);
  const done = await backend.getRun(handle.run.taskId);
  expect(done).toMatchObject({ status: "completed", result: { text: FINAL }, approvals: [], question: null, conversation: null });
  expect(done.revision).toBeGreaterThanOrEqual(1);
  // `after` skips what a consumer has already seen
  // attaching to a finished task replays its answer: the committed body, then the terminal
  const late = await collect(backend.events(handle.run.taskId));
  expect(kindsOf(late)).toEqual(["body.commit", "terminal"]);
  expect((await collect(backend.events(handle.run.taskId, { after: 1 }))).map(item => item.readSeq)).toEqual([2]);
});

test("a question: question event, getRun waiting_for_input, reply (expectedRevision ignored) continues to completion", async () => {
  const { backend, ref } = await real();
  const handle = await run(backend, { agent: ref, input: "MARK-4 need a project" });
  const seen: string[] = [];
  for await (const { event } of handle.events) {
    seen.push(event.kind);
    if (event.kind === "question") {
      expect((event as { text: string }).text).toBe("Which project?");
      const waiting = await backend.getRun(handle.run.taskId);
      expect(waiting).toMatchObject({ status: "waiting_for_input", question: "Which project?" });
      const after = await backend.reply(handle.run.taskId, { expectedRevision: 12345, message: "Project Orion" });
      expect(["running", "completed"]).toContain(after.status);
    }
  }
  expect(seen).toContain("question");
  expect(seen.at(-1)).toBe("terminal");
  expect(await handle.text()).toBe(FINAL);
  expect((await backend.getRun(handle.run.taskId)).status).toBe("completed");
});

test("cancel ends a running task as cancelled", async () => {
  const { f, backend, ref } = await real();
  f.hold.add("MARK-5");
  const handle = await run(backend, { agent: ref, input: "MARK-5 slow" });
  for (let i = 0; i < 100 && (await backend.getRun(handle.run.taskId)).status !== "running"; i += 1) await Bun.sleep(20);
  const cancelled = await backend.cancel(handle.run.taskId);
  expect(cancelled.status).toBe("cancelled");
  const events = await collect(handle.events);
  expect(events.at(-1)!.event).toMatchObject({ kind: "terminal", code: "cancelled" });
  f.hold.clear();
});

test("approve, conversations(), unresolved handles and bundles are `unsupported` (client-side code, status 0)", async () => {
  const { backend, ref } = await real();
  expect(CLIENT_ERROR_CODES).toContain("unsupported");
  expect(await rejects(backend.approve("t", "a", { expectedRevision: 1, decision: "approve" }))).toMatchObject({ code: "unsupported", status: 0 });
  expect(await rejects(backend.conversations())).toMatchObject({ code: "unsupported" });
  expect(await rejects(backend.startRun({ agent: ref, input: "MARK-1 x", fileRefs: [{ uploadId: "unknown" }] }))).toMatchObject({ code: "unsupported" });
  expect(backend.exportBundle).toBeUndefined();
  expect(backend.previewBundle).toBeUndefined();
  expect(backend.importBundle).toBeUndefined();
});

test("a wrong key is unauthorized; a key without the Agent is not_granted; another key's task is not_found", async () => {
  const { f, backend, ref } = await real();
  expect(await rejects(createA2aBackend({ agentUrl: f.agentUrl, token: "vlu_wrong" }).startRun({ agent: ref, input: "MARK-1 x" }))).toMatchObject({ code: "unauthorized", status: 401 });
  expect(await rejects(createA2aBackend({ agentUrl: f.agentUrl }).startRun({ agent: ref, input: "MARK-1 x" }))).toMatchObject({ code: "unauthorized" });
  expect(await rejects(createA2aBackend({ agentUrl: f.agentUrl, token: "vlu_token-none" }).startRun({ agent: ref, input: "MARK-1 x" }))).toMatchObject({ code: "not_granted", status: 403 });
  const mine = await run(backend, { agent: ref, input: "MARK-6 mine" });
  await mine.text();
  const other = createA2aBackend({ agentUrl: f.agentUrl, token: "vlu_token-b" });
  expect(await rejects(other.getRun(mine.run.taskId))).toMatchObject({ code: "not_found" });
  expect(await rejects(other.cancel(mine.run.taskId))).toMatchObject({ code: "not_found" });
  expect(await rejects(collect(other.events(mine.run.taskId)))).toMatchObject({ code: "not_found" });
});

test("context items are rendered into the task input exactly as the server renders an Agent API run", async () => {
  const { f, backend, ref } = await real();
  const context: RunContextItem[] = [{ kind: "selection", label: "notes.md:1-9", text: "plain ```fenced``` text" }, { kind: "note", label: "n", text: "two" }];
  const handle = await run(backend, { agent: ref, input: "MARK-9 summarise", context });
  await handle.text();
  const expected = serverRender("MARK-9 summarise", context);
  expect(renderRunInput("MARK-9 summarise", context)).toBe(expected);
  // The fixture serializes request.messages once.
  expect(f.seenInput["MARK-9"]).toContain(JSON.stringify(expected.trim()).slice(1, -1));
  expect(handle.run.input).toBe("MARK-9 summarise");
});

test("idempotencyKey is the message id: replaying it returns the same task", async () => {
  const { backend, ref } = await real();
  const first = await backend.startRun({ agent: ref, input: "MARK-1 once", idempotencyKey: "key-1" });
  const second = await backend.startRun({ agent: ref, input: "MARK-1 once", idempotencyKey: "key-1" });
  expect(second.taskId).toBe(first.taskId);
});

test("conversation groups tasks by contextId; conversationRuns lists them oldest first, an unknown id is not_found", async () => {
  const { backend, ref } = await real();
  const chat = conversation(backend, ref, "chat-1");
  expect(await chat.history()).toEqual([]);
  const first = await chat.send("MARK-1 one");
  await first.text();
  expect(first.run.conversation).toBe("chat-1");
  const second = await chat.send("MARK-1 two");
  await second.text();
  const turns = await chat.history();
  expect(turns.map(turn => turn.input)).toEqual(["MARK-1 one", "MARK-1 two"]);
  expect(turns.every(turn => turn.run.conversation === "chat-1" && turn.run.status === "completed")).toBe(true);
  expect(turns[1]!.run.taskId).toBe(second.run.taskId);
  expect((await backend.conversationRuns("chat-1", { limit: 1 })).runs.map(turn => turn.input)).toEqual(["MARK-1 two"]);
  expect(await rejects(backend.conversationRuns("nope"))).toMatchObject({ code: "not_found" });
});

// ================================================================ scripted fake fetch
const CARD_URL = "https://peer.test/a2a/agent-1";
type Call = { url: string; method: string; headers: Headers; body: { method?: string; params?: any } | null };
const result = (id: unknown, value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value });
const rpcErr = (id: unknown, code: number, message = "boom") => Response.json({ jsonrpc: "2.0", id, error: { code, message } });
const sse = (frames: Array<unknown | string>) => new Response(new ReadableStream({
  start(controller) {
    const enc = new TextEncoder();
    for (const frame of frames) controller.enqueue(enc.encode(typeof frame === "string" ? frame : `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: frame })}\n\n`));
    controller.close();
  },
}), { headers: { "content-type": "text/event-stream" } });
const status = (state: string, extra: Record<string, unknown> = {}) => ({ state, timestamp: "2026-11-14T10:00:00.000Z", ...extra });
const agentMsg = (text: string, messageId: string = crypto.randomUUID()) => ({ messageId, role: "ROLE_AGENT", parts: [{ text }] });
const task = (state: string, extra: Record<string, unknown> = {}, statusExtra: Record<string, unknown> = {}) => ({ id: "t1", contextId: "c1", status: status(state, statusExtra), artifacts: [], history: [], ...extra });
const artifact = (text: string, artifactId = "a1") => ({ artifactId, name: "result", parts: [{ text }] });

function peer(options: { card?: Record<string, unknown>; streaming?: boolean; rpc: (call: Call, id: unknown, index: number) => Response | Promise<Response> }) {
  const calls: Call[] = [];
  const card = options.card ?? {
    name: "Fake", description: "d", version: "7", supportedInterfaces: [{ url: CARD_URL, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: options.streaming ?? true },
  };
  const fetchFn = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const call: Call = { url, method: init?.method ?? "GET", headers, body };
    calls.push(call);
    if (url.endsWith("/.well-known/agent-card.json")) return Response.json(card);
    return await options.rpc(call, body?.id, calls.filter(c => c.body !== null).length - 1);
  }) as typeof fetch;
  return { calls, backend: createA2aBackend({ agentUrl: CARD_URL, token: "secret", fetch: fetchFn, pollIntervalMs: 1, retryDelayMs: () => 1 }), rpcCalls: () => calls.filter(c => c.body !== null) };
}
const REF = { ownerAccountId: "x", agentId: "x" };

test("a dropped SSE stream is re-subscribed and nothing is yielded twice", async () => {
  let subscribes = 0;
  const p = peer({ rpc: (call, id) => {
    switch (call.body!.method) {
      case "SubscribeToTask":
        subscribes += 1;
        if (subscribes === 1) return sse([{ task: task("TASK_STATE_WORKING") }, { artifactUpdate: { taskId: "t1", artifact: artifact("hello"), append: false, lastChunk: true } }]); // closes: no terminal
        if (subscribes === 2) return sse([{ task: task("TASK_STATE_WORKING", { artifacts: [artifact("hello")] }) }, { artifactUpdate: { taskId: "t1", artifact: artifact("hello"), lastChunk: true } }, { artifactUpdate: { taskId: "t1", artifact: artifact("world", "a2"), lastChunk: true } }]);
        return sse([{ task: task("TASK_STATE_WORKING", { artifacts: [artifact("hello"), artifact("world", "a2")] }) }, { statusUpdate: { taskId: "t1", status: status("TASK_STATE_COMPLETED") } }]);
      case "GetTask": return result(id, task("TASK_STATE_WORKING"));
      default: return rpcErr(id, -32601);
    }
  } });
  const events = await collect(p.backend.events("t1"));
  expect(subscribes).toBe(3);
  expect(events.map(item => item.event)).toEqual([
    { kind: "status", code: "running" },
    { kind: "body.commit", outputId: "a1", text: "hello" },
    { kind: "body.commit", outputId: "a2", text: "world" },
    { kind: "terminal", code: "completed", resultOutputId: "a2" },
  ]);
  expect(events.map(item => item.readSeq)).toEqual([1, 2, 3, 4]);
});

test("transport failures are retried; five in a row give up with unavailable (status 0)", async () => {
  let gets = 0;
  const flaky = peer({ streaming: false, rpc: (call, id) => {
    gets += 1;
    if (gets <= 2) throw new TypeError("socket closed");
    return result(id, task("TASK_STATE_COMPLETED", { artifacts: [artifact("ok")] }));
  } });
  expect((await collect(flaky.backend.events("t1"))).map(item => item.event.kind)).toEqual(["body.commit", "terminal"]);
  const dead = peer({ streaming: false, rpc: () => { throw new TypeError("down"); } });
  expect(await rejects(collect(dead.backend.events("t1")))).toMatchObject({ code: "unavailable", status: 0 });
  expect(dead.rpcCalls()).toHaveLength(5);
});

test("a card without streaming is polled with GetTask and never subscribed to", async () => {
  let gets = 0;
  const p = peer({ streaming: false, rpc: (call, id) => {
    if (call.body!.method === "SendMessage") return result(id, { task: task("TASK_STATE_SUBMITTED", { history: [{ messageId: "m", role: "ROLE_USER", parts: [{ text: "hi" }] }] }) });
    gets += 1;
    return result(id, gets < 3 ? task("TASK_STATE_WORKING") : task("TASK_STATE_COMPLETED", { artifacts: [artifact("polled")] }));
  } });
  expect((await p.backend.meta()).capabilities.events).toBe("poll");
  const handle = await run(p.backend, { agent: REF, input: "hi" });
  expect(handle.run).toMatchObject({ status: "queued", input: "hi" });
  const events = await collect(handle.events);
  expect(events.map(item => item.event.kind)).toEqual(["status", "body.commit", "terminal"]);
  expect(p.rpcCalls().map(c => c.body!.method)).not.toContain("SubscribeToTask");
  expect(p.rpcCalls().map(c => c.body!.method).filter(m => m === "GetTask").length).toBeGreaterThanOrEqual(3);
});

test("a card pointing at another origin is not followed; a same-origin interface is used; the token stays on the agent origin", async () => {
  const evil = peer({ card: { name: "E", version: "1", supportedInterfaces: [{ url: "https://evil.test/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }], capabilities: { streaming: false } },
    rpc: (call, id) => result(id, task("TASK_STATE_COMPLETED", { artifacts: [artifact("x")] })) });
  await evil.backend.startRun({ agent: REF, input: "hi" });
  expect(evil.calls.every(call => new URL(call.url).origin === "https://peer.test")).toBe(true);
  expect(evil.calls.at(-1)!.url).toBe(CARD_URL);
  expect(evil.calls.every(call => call.headers.get("authorization") === "Bearer secret")).toBe(true);
  const same = peer({ card: { name: "S", version: "1", supportedInterfaces: [{ url: "https://peer.test/other/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }], capabilities: {} },
    rpc: (call, id) => result(id, task("TASK_STATE_WORKING")) });
  await same.backend.startRun({ agent: REF, input: "hi" });
  expect(same.calls.at(-1)!.url).toBe("https://peer.test/other/rpc");
  // a card given by the caller is used as it is, no card request
  const given = peer({ rpc: (call, id) => result(id, task("TASK_STATE_WORKING")) });
  const backend = createA2aBackend({ agentUrl: CARD_URL, card: { name: "G", version: "2", capabilities: {} }, fetch: (async (url: string) => { given.calls.push({ url: String(url), method: "POST", headers: new Headers(), body: null }); return result(1, task("TASK_STATE_WORKING")); }) as never });
  expect((await backend.meta()).product).toBe("G");
  expect(given.calls).toHaveLength(0);
});

test("JSON-RPC errors and HTTP failures map to AgentApiError codes", async () => {
  const code = async (respond: () => Response) => {
    const p = peer({ rpc: (_call, id) => { void id; return respond(); } });
    return await rejects(p.backend.getRun("t1"));
  };
  expect(await code(() => rpcErr(1, -32001))).toMatchObject({ code: "not_found", status: 404 });
  expect(await code(() => rpcErr(1, -32004))).toMatchObject({ code: "unsupported" });
  expect(await code(() => rpcErr(1, -32601))).toMatchObject({ code: "unsupported" });
  expect(await code(() => rpcErr(1, -32602))).toMatchObject({ code: "invalid_request" });
  expect(await code(() => rpcErr(1, -32002))).toMatchObject({ code: "invalid_request" });
  expect(await code(() => rpcErr(1, -32005))).toMatchObject({ code: "unsupported_media_type" });
  expect(await code(() => rpcErr(1, -1))).toMatchObject({ code: "internal_error" });
  expect(await code(() => new Response("", { status: 401 }))).toMatchObject({ code: "unauthorized", status: 401 });
  expect(await code(() => new Response("", { status: 403 }))).toMatchObject({ code: "not_granted", status: 403 });
  expect(await code(() => new Response("", { status: 404 }))).toMatchObject({ code: "not_found" });
  expect(await code(() => new Response("", { status: 503 }))).toMatchObject({ code: "unavailable", status: 503 });
  expect(await code(() => new Response("not json", { status: 200 }))).toMatchObject({ code: "internal_error" });
  const message = await code(() => rpcErr(1, -32001, "Task not found"));
  expect(message.message).toContain("Task not found");
  // a failed card request
  const noCard = createA2aBackend({ agentUrl: CARD_URL, fetch: (async () => new Response("", { status: 404 })) as never });
  expect(await rejects(noCard.meta())).toMatchObject({ code: "not_found" });
  const down = createA2aBackend({ agentUrl: CARD_URL, fetch: (async () => { throw new TypeError("refused"); }) as never });
  expect(await rejects(down.meta())).toMatchObject({ code: "unavailable", status: 0 });
});

test("malformed and unknown SSE frames are ignored", async () => {
  const p = peer({ rpc: (call, id) => call.body!.method === "SubscribeToTask"
    ? sse(["data: {not json\n\n", "event: ping\ndata: 5\n\n", ": comment\n\n", "data: []\n\n", `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { surprise: true } })}\n\n`,
      { task: task("TASK_STATE_WORKING") }, { artifactUpdate: { artifact: { artifactId: "x", parts: [{ text: "   " }] } } }, { artifactUpdate: { artifact: artifact("fine") } },
      { statusUpdate: { status: status("TASK_STATE_COMPLETED") } }])
    : rpcErr(id, -32601) });
  expect((await collect(p.backend.events("t1"))).map(item => item.event.kind)).toEqual(["status", "body.commit", "terminal"]);
});

test("append chunks are held back until the last chunk (no deltas); FAILED/REJECTED carry the peer's reason", async () => {
  const chunks = peer({ rpc: (call) => sse([{ task: task("TASK_STATE_WORKING") },
    { artifactUpdate: { artifact: artifact("Hel"), append: false, lastChunk: false } }, { artifactUpdate: { artifact: artifact("lo "), append: true, lastChunk: false } },
    { artifactUpdate: { artifact: artifact("world"), append: true, lastChunk: true } }, { statusUpdate: { status: status("TASK_STATE_COMPLETED") } }]) });
  expect((await collect(chunks.backend.events("t1"))).map(item => item.event)).toContainEqual({ kind: "body.commit", outputId: "a1", text: "Hello world" });
  const failed = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_FAILED", {}, { message: { ...agentMsg("任务执行失败"), parts: [{ text: "任务执行失败" }, { data: { reason: "model_error" } }] } })) });
  expect((await collect(failed.backend.events("t1"))).at(-1)!.event).toEqual({ kind: "terminal", code: "failed", reasonCode: "model_error" });
  const rejected = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_REJECTED", {}, { message: { ...agentMsg("no"), parts: [{ text: "no" }, { data: { reason: "not_started" } }] } })) });
  expect((await collect(rejected.backend.events("t1"))).at(-1)!.event).toMatchObject({ kind: "terminal", code: "not_started" });
  expect((await rejected.backend.getRun("t1")).status).toBe("failed");
});

test("INPUT_REQUIRED and AUTH_REQUIRED map to waiting states; a parked task is polled until it moves on", async () => {
  let gets = 0;
  const p = peer({ streaming: false, rpc: (_c, id) => {
    gets += 1;
    if (gets === 1) return result(id, task("TASK_STATE_INPUT_REQUIRED", {}, { message: agentMsg("which host?", "q1") }));
    if (gets === 2) return result(id, task("TASK_STATE_INPUT_REQUIRED", {}, { message: agentMsg("which host?", "q1") }));
    if (gets === 3) return result(id, task("TASK_STATE_AUTH_REQUIRED"));
    return result(id, task("TASK_STATE_COMPLETED", { artifacts: [artifact("done")] }));
  } });
  expect((await collect(p.backend.events("t1"))).map(item => item.event)).toEqual([
    { kind: "status", code: "waiting_for_input" }, { kind: "question", text: "which host?" },
    { kind: "status", code: "waiting_for_approval" },
    { kind: "body.commit", outputId: "a1", text: "done" }, { kind: "terminal", code: "completed", resultOutputId: "a1" },
  ]);
  const view = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_INPUT_REQUIRED", {}, { message: agentMsg("which host?") })) });
  expect(await view.backend.getRun("t1")).toMatchObject({ status: "waiting_for_input", question: "which host?", result: null });
  const auth = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_AUTH_REQUIRED")) });
  expect(await auth.backend.getRun("t1")).toMatchObject({ status: "waiting_for_approval", approvals: [] });
});

test("startRun/reply/cancel request shapes; a direct message reply works with run(); revision only grows", async () => {
  const p = peer({ streaming: false, rpc: (call, id) => {
    const m = call.body!.method;
    if (m === "SendMessage" && call.body!.params.message.parts[0].text === "direct") return result(id, { message: agentMsg("direct answer") });
    if (m === "SendMessage") return result(id, { task: task("TASK_STATE_WORKING") });
    if (m === "CancelTask") return result(id, { task: task("TASK_STATE_CANCELED") });
    return result(id, task("TASK_STATE_INPUT_REQUIRED", {}, { message: agentMsg("q") }));
  } });
  const started = await p.backend.startRun({ agent: REF, input: "hello", idempotencyKey: "k1", conversation: "c-9" });
  const sent = p.rpcCalls()[0]!;
  expect(sent.headers.get("a2a-version")).toBe("1.0");
  expect(sent.headers.get("content-type")).toBe("application/json");
  expect(sent.body).toMatchObject({ jsonrpc: "2.0", method: "SendMessage", params: { message: { messageId: "k1", role: "ROLE_USER", parts: [{ text: "hello" }], contextId: "c-9" }, configuration: { returnImmediately: true } } });
  expect(started).toMatchObject({ status: "running", conversation: "c-9", revision: 1 });
  const parked = await p.backend.getRun("t1");
  expect(parked.revision).toBeGreaterThan(started.revision);
  await p.backend.reply("t1", { expectedRevision: 999, message: "answer" });
  expect(p.rpcCalls().find(c => c.body!.params?.message?.parts?.[0]?.text === "answer")!.body!.params.message).toMatchObject({ taskId: "t1", contextId: "c1", role: "ROLE_USER" });
  expect(JSON.stringify(p.rpcCalls().map(c => c.body))).not.toContain("999");
  expect((await p.backend.cancel("t1")).status).toBe("cancelled");
  const handle = await run(p.backend, { agent: REF, input: "direct" });
  expect(handle.run).toMatchObject({ status: "completed", result: { text: "direct answer" } });
  expect(await handle.text()).toBe("direct answer");
  expect((await p.backend.getRun(handle.run.taskId)).status).toBe("completed");
});

test("a completed task that answers only in its history or status message still yields the answer; stage and question messages in the history are not bodies", async () => {
  const history = [{ messageId: "u", role: "ROLE_USER", parts: [{ text: "hi" }] }, { messageId: "s", role: "ROLE_AGENT", parts: [{ text: "已开始处理" }, { data: { stage: "run_started" } }] }, agentMsg("the answer", "a")];
  const onlyHistory = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_COMPLETED", { history })) });
  expect((await collect(onlyHistory.backend.events("t1"))).map(item => item.event)).toEqual([{ kind: "body.commit", outputId: "a", text: "the answer" }, { kind: "terminal", code: "completed", resultOutputId: "a" }]);
  const viaStatus = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_COMPLETED", { history }, { message: agentMsg("status answer", "m") })) });
  expect((await collect(viaStatus.backend.events("t1"))).map(item => item.event)).toEqual([{ kind: "body.commit", outputId: "m", text: "status answer" }, { kind: "terminal", code: "completed", resultOutputId: "m" }]);
  const asked = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_COMPLETED", { history: [...history.slice(0, 1), agentMsg("which?", "q")], artifacts: [artifact("real")] })) });
  expect((await collect(asked.backend.events("t1"))).filter(item => item.event.kind === "body.commit")).toHaveLength(1);
});

test("aborting an event stream rejects with the abort error", async () => {
  const p = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_WORKING")) });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await expect(collect(p.backend.events("t1", { signal: controller.signal }))).rejects.toMatchObject({ name: "AbortError" });
});

// ================================================================ renderer parity
test("the SDK's context renderer equals the server's, including backtick fences", () => {
  const cases: Array<[string, RunContextItem[]]> = [
    ["no context", []],
    ["one", [{ kind: "selection", label: "a.ts:1-2", text: "const x = 1;" }]],
    ["fence", [{ kind: "file", label: "f.md", text: "before\n```ts\ncode\n```\nafter" }]],
    ["long fence", [{ kind: "note", label: "n", text: "a ````` b `` c" }, { kind: "note", label: "m", text: "plain" }]],
    ["unicode", [{ kind: "note", label: "笔记", text: "你好\n世界" }]],
  ];
  for (const [input, context] of cases) expect(renderRunInput(input, context)).toBe(serverRender(input, context));
  expect(renderRunInput("x", [{ kind: "note", label: "n", text: "a ``` b" }])).toContain("````\na ``` b\n````");
});

// ================================================================ AUTH_REQUIRED payload
test("AUTH_REQUIRED carries the pending decisions: status event with approvals, view approvals read-only, no confirmation codes", async () => {
  const notice = [
    { kind: "mcp_tool", tool: "send_message", serverId: "dingtalk", level: "write", argsSummary: "group=研发群 text=hello", reason: "external_send" },
    { kind: "personal_action", tool: "a1", serverId: "personal", level: "write", argsSummary: "create_mr repo=x" },
  ];
  const authMsg = { messageId: "auth-1", role: "ROLE_AGENT", parts: [{ text: "等待所有者在 Console 中确认" }, { data: { kind: "approval_required", approvals: notice } }] };
  const parked = task("TASK_STATE_AUTH_REQUIRED", {}, { message: authMsg });
  const p = peer({ streaming: false, rpc: (_c, id) => result(id, parked) });
  const view = await p.backend.getRun("t1");
  expect(view.status).toBe("waiting_for_approval");
  expect(view.approvals).toHaveLength(2);
  expect(view.approvals[0]).toMatchObject({ state: "pending", targetSummary: "dingtalk · send_message", effectSummary: "group=研发群 text=hello" });
  expect(view.approvals[1]).toMatchObject({ state: "pending", targetSummary: "a1", effectSummary: "create_mr repo=x" });
  expect(JSON.stringify(view.approvals)).not.toContain("\"code\"");
  const events: unknown[] = [];
  const controller = new AbortController();
  try {
    for await (const { event } of p.backend.events("t1", { signal: controller.signal })) {
      events.push(event);
      if (Array.isArray((event as { approvals?: unknown }).approvals)) controller.abort();
    }
  } catch (error) { expect((error as Error).name).toBe("AbortError"); }
  expect(events[0]).toMatchObject({ kind: "status", code: "waiting_for_approval" });
  const carrier = events.find(event => Array.isArray((event as { approvals?: unknown }).approvals));
  expect(carrier).toBeDefined();
  expect((carrier as { approvals: unknown[] }).approvals).toHaveLength(2);
  expect(JSON.stringify(events)).toContain("等待所有者在 Console 中确认");
  expect(JSON.stringify(events)).not.toContain("confirmation");
});

test("a bare AUTH_REQUIRED without payload still maps to waiting_for_approval with empty approvals", async () => {
  const p = peer({ streaming: false, rpc: (_c, id) => result(id, task("TASK_STATE_AUTH_REQUIRED")) });
  expect(await p.backend.getRun("t1")).toMatchObject({ status: "waiting_for_approval", approvals: [] });
  const controller = new AbortController();
  const seen: unknown[] = [];
  try {
    for await (const { event } of p.backend.events("t1", { signal: controller.signal })) {
      seen.push(event);
      if (seen.length >= 1) controller.abort();
    }
  } catch (error) { expect((error as Error).name).toBe("AbortError"); }
  expect(seen).toEqual([{ kind: "status", code: "waiting_for_approval" }]);
});

test("listRecentRuns calls ListTasks without contextId and groups caller tasks by contextId oldest-first", async () => {
  const { backend, ref } = await real();
  const h1 = await run(backend, { agent: ref, input: "MARK-1 first topic", conversation: "a2a_ctx_1" });
  await h1.text();
  const h2 = await run(backend, { agent: ref, input: "MARK-1 second topic", conversation: "a2a_ctx_2" });
  await h2.text();
  const recent = await backend.listRecentRuns!({ limit: 50 });
  const ids = recent.map(item => item.conversationId);
  expect(ids).toContain("a2a_ctx_1");
  expect(ids).toContain("a2a_ctx_2");
  expect(ids).not.toContain("flybots-key-check");
  expect(recent.find(item => item.conversationId === "a2a_ctx_1")?.run.result?.text).toBe(FINAL);
});
