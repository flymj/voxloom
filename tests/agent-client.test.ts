// @voxloom/agent-client against the real Agent API server fixture, plus pure tests of the SSE parser and of
// reconnection with a fake fetch. The fixture's scripted model cannot ask a question, so reply/approve request shapes
// are pinned with the fake fetch below.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  AgentApiError, API_BASE_PATH, checkCompatible, conversation, createAgentClient, supportsConversations, supportsPersonalMemory, createSseParser, ERROR_CODES, isKind, MAX_STREAM_FAILURES, readSse, run,
  type AgentBackend, type LoggedRunEvent,
} from "../sdk/agent-client/src/index.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(60_000);
afterEach(runFixtureCleanups);

const collect = async (events: AsyncIterable<LoggedRunEvent>): Promise<LoggedRunEvent[]> => { const out: LoggedRunEvent[] = []; for await (const item of events) out.push(item); return out; };

async function real() {
  const f = await setup();
  const client = createAgentClient({ origin: f.parent.origin, token: f.token });
  return { f, client };
}

test("meta reports the API version and the client accepts it; agents lists the callable Agent", async () => {
  const { f, client } = await real();
  const meta = await client.meta();
  expect(meta).toMatchObject({ product: "voxloom", api: { agent: { major: 1 } } });
  expect(checkCompatible(meta)).toEqual({ ok: true });
  const agents = await client.agents();
  expect(agents.find(row => row.agentId === f.agent.agentId)).toMatchObject({ ownerAccountId: f.agent.ownerAccountId, callable: { submitTask: true } });
});

test("run() streams deltas, ends after the terminal event and text() returns the committed answer", async () => {
  const { f, client } = await real();
  const handle = await run(client, { agent: f.agent, input: "STREAM please" });
  expect(handle.run).toMatchObject({ input: "STREAM please", agent: { agentId: f.agent.agentId } });
  const events = await collect(handle.events);
  const kinds = events.map(item => item.event.kind);
  expect(kinds[kinds.length - 1]).toBe("terminal");
  expect(kinds.filter(kind => kind === "terminal")).toHaveLength(1);
  const seqs = events.map(item => item.readSeq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(new Set(seqs).size).toBe(seqs.length);
  const streamed = events.flatMap(item => isKind(item.event, "body.delta") ? [item.event.delta] : []).join("");
  expect(streamed).toBe("Hello world.");
  expect(await handle.text()).toBe("Hello world."); // a second, independent stream
  const terminal = events[events.length - 1]!.event;
  expect(isKind(terminal, "terminal") && terminal.code).toBe("completed");
});

test("resuming after a readSeq yields exactly the later events", async () => {
  const { f, client } = await real();
  const handle = await run(client, { agent: f.agent, input: "MARK-OK" });
  const all = await collect(handle.events);
  expect(all.length).toBeGreaterThan(2);
  const mid = all[Math.floor(all.length / 2)]!.readSeq;
  const resumed = await collect(client.events(handle.run.taskId, { after: mid }));
  expect(resumed.map(item => item.readSeq)).toEqual(all.map(item => item.readSeq).filter(seq => seq > mid));
  expect(await collect(client.events(handle.run.taskId, { after: all[all.length - 1]!.readSeq }))).toEqual([]);
});

test("cancel ends a held run with a cancelled terminal event", async () => {
  const { f, client } = await real();
  const handle = await run(client, { agent: f.agent, input: "HOLD please" });
  const collected = collect(handle.events);
  const cancelled = await client.cancel(handle.run.taskId);
  expect(cancelled.taskId).toBe(handle.run.taskId);
  const events = await collected;
  const terminal = events[events.length - 1]!.event;
  expect(isKind(terminal, "terminal") && terminal.code).toBe("cancelled");
  expect((await client.getRun(handle.run.taskId)).status).toBe("cancelled");
});

test("an abort signal ends the stream with an AbortError", async () => {
  const { f, client } = await real();
  const handle = await run(client, { agent: f.agent, input: "HOLD please" });
  const controller = new AbortController();
  const reading = collect(client.events(handle.run.taskId, { signal: controller.signal }));
  setTimeout(() => controller.abort(), 300);
  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  await client.cancel(handle.run.taskId);
});

test("errors map onto AgentApiError: unauthorized, not_found, idempotency and revision conflicts", async () => {
  const { f, client } = await real();
  const wrong = createAgentClient({ origin: f.parent.origin, token: `vlu_${"A".repeat(43)}` });
  await expect(wrong.agents()).rejects.toMatchObject({ name: "AgentApiError", code: "unauthorized", status: 401 });
  await expect(client.getRun("00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ code: "not_found", status: 404 });
  await expect(collect(client.events("00000000-0000-4000-8000-000000000000"))).rejects.toMatchObject({ code: "not_found" });
  const first = await client.startRun({ agent: f.agent, input: "MARK-OK", idempotencyKey: "k-1" });
  expect((await client.startRun({ agent: f.agent, input: "MARK-OK", idempotencyKey: "k-1" })).taskId).toBe(first.taskId);
  await expect(client.startRun({ agent: f.agent, input: "other", idempotencyKey: "k-1" })).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
  await collect(client.events(first.taskId));
  await expect(client.reply(first.taskId, { expectedRevision: 1, message: "late" })).rejects.toBeInstanceOf(AgentApiError);
  expect(ERROR_CODES).toContain("revision_conflict");
});

// ---- pure: SSE parser -------------------------------------------------------------------------------------------

const MESSAGE_TEXT = ": keepalive\n\nid: 7\nevent: run\ndata: {\"a\":\"héllo 你好 😀\"}\n\nevent: error\ndata: l1\ndata: l2\n\n";
const EXPECTED = [{ id: "7", event: "run", data: '{"a":"héllo 你好 😀"}' }, { event: "error", data: "l1\nl2" }];

test("the SSE parser gives the same messages for every split of the input, CRLF and CR included", () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    const text = MESSAGE_TEXT.replaceAll("\n", eol);
    for (let cut = 0; cut <= text.length; cut += 1) {
      const parser = createSseParser();
      expect([...parser.feed(text.slice(0, cut)), ...parser.feed(text.slice(cut))]).toEqual(EXPECTED);
    }
    const parser = createSseParser();
    const bytewise = [...text].flatMap(char => parser.feed(char));
    expect(bytewise).toEqual(EXPECTED);
  }
});

test("an unfinished event at the end of the stream is dropped; a missing space after the colon and unknown fields are tolerated", () => {
  const parser = createSseParser();
  expect(parser.feed("data:x\nretry: 5\nfoo: bar\n\ndata: partial")).toEqual([{ event: "message", data: "x" }]);
});

test("readSse reassembles a multi-byte character split across byte chunks", async () => {
  const bytes = new TextEncoder().encode("id: 1\nevent: run\ndata: 你好😀\n\n");
  for (let cut = 1; cut < bytes.length; cut += 1) {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes.slice(0, cut)); controller.enqueue(bytes.slice(cut)); controller.close(); } });
    const out = [];
    for await (const message of readSse(body)) out.push(message);
    expect(out).toEqual([{ id: "1", event: "run", data: "你好😀" }]);
  }
});

// ---- pure: reconnection with a fake fetch -----------------------------------------------------------------------

const logged = (readSeq: number, event: LoggedRunEvent["event"]): string => `id: ${readSeq}\nevent: run\ndata: ${JSON.stringify({ readSeq, at: readSeq, event })}\n\n`;
const sse = (...chunks: string[]): Response => new Response(new ReadableStream<Uint8Array>({
  start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); },
}), { headers: { "content-type": "text/event-stream" } });
const terminal = { kind: "terminal", code: "completed" } as const;

function fakeClient(handler: (call: { url: string; init: RequestInit; n: number }) => Response | Promise<Response>): { backend: AgentBackend; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return await handler({ url, init, n: calls.length }); }) as unknown as typeof fetch;
  return { backend: createAgentClient({ origin: "http://127.0.0.1:1/", token: "vlu_t", fetch: fetchImpl, retryDelayMs: () => 0 }), calls };
}
const headerOf = (init: RequestInit, name: string): string | undefined => (init.headers as Record<string, string>)[name];

test("a stream cut before the terminal event reconnects with Last-Event-ID and yields no duplicates", async () => {
  const { backend, calls } = fakeClient(({ n }) => n === 1
    ? sse(logged(1, { kind: "status", code: "running" }), logged(2, { kind: "body.delta", outputId: "o", delta: "a" }), ": keepalive\n\nid: 3\nevent: ru") // cut mid-message
    : n === 2 ? Promise.reject(new TypeError("fetch failed"))
    : sse(logged(2, { kind: "body.delta", outputId: "o", delta: "a" }), logged(3, { kind: "body.delta", outputId: "o", delta: "b" }), logged(4, terminal)));
  const seqs = (await collect(backend.events("t1"))).map(item => item.readSeq);
  expect(seqs).toEqual([1, 2, 3, 4]);
  expect(calls.map(call => call.url)).toEqual(Array(3).fill(`http://127.0.0.1:1${API_BASE_PATH}/runs/t1/events`));
  expect(calls.map(call => headerOf(call.init, "last-event-id"))).toEqual([undefined, "2", "2"]);
  expect(headerOf(calls[0]!.init, "authorization")).toBe("Bearer vlu_t");
});

test("unknown event kinds and unknown SSE event names pass through harmlessly", async () => {
  const { backend } = fakeClient(() => sse("event: future\ndata: {}\n\n", logged(1, { kind: "hologram", payload: 1 } as never), logged(2, terminal)));
  const events = await collect(backend.events("t1"));
  expect(events.map(item => item.event.kind)).toEqual(["hologram", "terminal"]);
});

test("after five consecutive failures the stream throws; progress resets the count", async () => {
  const dead = fakeClient(() => Promise.reject(new TypeError("down")));
  await expect(collect(dead.backend.events("t1"))).rejects.toMatchObject({ name: "AgentApiError", code: "unavailable", status: 0 });
  expect(dead.calls).toHaveLength(MAX_STREAM_FAILURES);
  // Each connection makes progress then drops: far more than five attempts are fine while events keep arriving.
  let seq = 0;
  const flaky = fakeClient(({ n }) => n <= 8 ? sse(logged(++seq, { kind: "stage", code: "tool_batch" })) : sse(logged(++seq, terminal)));
  expect((await collect(flaky.backend.events("t1"))).length).toBe(9);
  const server = fakeClient(() => new Response("oops", { status: 503 }));
  await expect(collect(server.backend.events("t1"))).rejects.toMatchObject({ code: "internal_error", status: 503 });
  expect(server.calls).toHaveLength(MAX_STREAM_FAILURES);
});

test("an error event or a 4xx answer is final and is not retried", async () => {
  const expired = fakeClient(() => sse(logged(1, { kind: "status", code: "running" }), 'event: error\ndata: {"code":"events_expired"}\n\n'));
  const seen: number[] = [];
  await expect((async () => { for await (const item of expired.backend.events("t1")) seen.push(item.readSeq); })()).rejects.toMatchObject({ code: "events_expired", status: 410 });
  expect(seen).toEqual([1]);
  expect(expired.calls).toHaveLength(1);
  const missing = fakeClient(() => Response.json({ code: "not_found", message: "Run not found." }, { status: 404 }));
  await expect(collect(missing.backend.events("t1"))).rejects.toMatchObject({ code: "not_found", message: "Run not found." });
  expect(missing.calls).toHaveLength(1);
});

test("unparseable error bodies become internal_error; requests carry the documented bodies", async () => {
  const html = fakeClient(() => new Response("<html>bad gateway</html>", { status: 502 }));
  await expect(html.backend.agents()).rejects.toMatchObject({ code: "internal_error", status: 502 });
  const ok = fakeClient(() => Response.json({ run: { taskId: "t1", revision: 4 } }));
  await ok.backend.reply("t1", { expectedRevision: 4, message: "yes" });
  await ok.backend.approve("t1", "a/1", { expectedRevision: 4, decision: "reject" });
  await ok.backend.startRun({ agent: { ownerAccountId: "o", agentId: "a" }, input: "x" });
  expect(ok.calls.map(call => [call.init.method, new URL(call.url).pathname])).toEqual([
    ["POST", `${API_BASE_PATH}/runs/t1/reply`], ["POST", `${API_BASE_PATH}/runs/t1/approvals/a%2F1`], ["POST", `${API_BASE_PATH}/runs`]]);
  expect(JSON.parse(ok.calls[0]!.init.body as string)).toEqual({ expectedRevision: 4, message: "yes" });
  expect(JSON.parse(ok.calls[1]!.init.body as string)).toEqual({ expectedRevision: 4, decision: "reject" });
  expect(Object.keys(JSON.parse(ok.calls[2]!.init.body as string)).sort()).toEqual(["agent", "idempotencyKey", "input"]);
  expect(headerOf(ok.calls[0]!.init, "content-type")).toBe("application/json");
  const unreachable = fakeClient(() => Promise.reject(new TypeError("connect ECONNREFUSED")));
  await expect(unreachable.backend.meta()).rejects.toMatchObject({ code: "unavailable", status: 0 });
});

test("conversation calls use the documented paths, bodies and query; the helper sends into one conversation and tolerates an unknown history", async () => {
  const { backend, calls } = fakeClient(({ url }) => {
    const path = new URL(url).pathname;
    if (path.includes("/conversations/nope/")) return Response.json({ code: "not_found", message: "x" }, { status: 404 });
    if (/\/conversations\/[^/]+\/runs$/u.test(path)) return Response.json({ conversation: { id: "chat-1", agent: { ownerAccountId: "o", agentId: "a" } }, runs: [{ input: "hi", run: { taskId: "t1" } }] });
    if (path.endsWith("/runs")) return Response.json({ run: { taskId: "t1", revision: 1, conversation: "chat-1" } }, { status: 201 });
    if (path.endsWith("/events")) return sse(logged(1, { kind: "terminal", code: "completed" } as never));
    return Response.json({ conversations: [{ id: "chat-1" }] });
  });
  expect(await backend.conversations()).toEqual([{ id: "chat-1" } as never]);
  await backend.conversations({ limit: 5 });
  expect((await backend.conversationRuns("chat 1/x", { limit: 3 })).runs).toHaveLength(1);
  expect(calls.map(call => { const u = new URL(call.url); return [call.init.method ?? "GET", u.pathname + u.search]; })).toEqual([
    ["GET", `${API_BASE_PATH}/conversations`], ["GET", `${API_BASE_PATH}/conversations?limit=5`], ["GET", `${API_BASE_PATH}/conversations/chat%201%2Fx/runs?limit=3`]]);
  const agent = { ownerAccountId: "o", agentId: "a" };
  const chat = conversation(backend, agent, "chat-1");
  expect(chat.id).toBe("chat-1");
  await chat.send("hi");
  expect(JSON.parse(calls.at(-1)!.init.body as string)).toMatchObject({ agent, input: "hi", conversation: "chat-1" });
  expect((await chat.history()).map(turn => turn.input)).toEqual(["hi"]);
  expect(await conversation(backend, agent, "nope").history()).toEqual([]); // not_found: nothing sent yet
  expect(conversation(backend, agent).id).toMatch(/^[0-9a-f-]{36}$/u);
  const busy = fakeClient(() => Response.json({ code: "conversation_busy", message: "busy" }, { status: 409 }));
  await expect(conversation(busy.backend, agent, "c").send("x")).rejects.toMatchObject({ code: "conversation_busy", status: 409 });
  expect(ERROR_CODES).toContain("conversation_busy");
});

test("supportsConversations reads the revision or the capability; checkCompatible stays major-only", () => {
  const meta = (revision: number, capabilities: Record<string, unknown> = {}) => ({ product: "voxloom", version: "x", api: { agent: { major: 1, revision } }, capabilities }) as never;
  expect(supportsConversations(meta(1))).toBe(false);
  expect(supportsConversations(meta(2))).toBe(true);
  expect(supportsConversations(meta(1, { conversations: true }))).toBe(true);
  expect(supportsConversations({} as never)).toBe(false);
  expect(checkCompatible(meta(1))).toEqual({ ok: true });
});

test("checkCompatible requires the same major and tolerates any revision", () => {
  const meta = (major: unknown, revision = 1) => ({ product: "voxloom", version: "x", api: { agent: { major, revision } }, capabilities: {} }) as never;
  expect(checkCompatible(meta(1, 99))).toEqual({ ok: true });
  expect(checkCompatible(meta(1, 0))).toEqual({ ok: true });
  expect(checkCompatible(meta(2))).toMatchObject({ ok: false });
  expect(checkCompatible({} as never)).toMatchObject({ ok: false });
});

test("personal memory SDK methods hit the documented routes, methods and bodies", async () => {
  const agent = { ownerAccountId: "o/1", agentId: "a/2" };
  const { backend, calls } = fakeClient(({ url, init }) => {
    const method = init.method ?? "GET";
    const path = new URL(url).pathname;
    if (method === "GET" && path.endsWith("/memories")) return Response.json({ agent: [], person: [], forgetEpoch: 1, personForgetEpoch: 0 });
    if (method === "POST" && path.endsWith("/memories")) return Response.json({ remembered: { kind: "entry", title: "t", candidateId: "c1", shortCode: "ABC123", revision: 1, status: "active", use: "profile", forgetEpoch: 1 } }, { status: 201 });
    if (method === "PUT" && path.endsWith("/memories/c1")) return Response.json({ memory: { candidateId: "c1", shortCode: "ABC123", revision: 2, status: "active", use: "profile", forgetEpoch: 1 } });
    if (method === "POST" && path.endsWith("/memories/c1/confirm")) return Response.json({ memory: { candidateId: "c1", shortCode: "ABC123", revision: 3, status: "active", use: "profile", forgetEpoch: 1 } });
    if (method === "DELETE" && path.endsWith("/memories/c1")) return Response.json({ forgotten: { candidateId: "c1", forgetEpoch: 2, forgotten: 1 } });
    if (method === "POST" && path.endsWith("/dream")) return Response.json({ dream: { state: "started", day: "2026-12-15", used: 1, limit: 2 } });
    return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
  });
  expect(supportsPersonalMemory({ product: "voxloom", version: "x", api: { agent: { major: 1, revision: 4 } }, capabilities: { personalMemory: true } })).toBe(true);
  expect(supportsPersonalMemory({ product: "voxloom", version: "x", api: { agent: { major: 1, revision: 4 } }, capabilities: {} })).toBe(false);
  expect(await backend.listPersonalMemories!(agent, { status: "active", limit: 50 })).toEqual({ agent: [], person: [], forgetEpoch: 1, personForgetEpoch: 0 });
  expect(await backend.rememberPersonalMemory!(agent, { text: "请叫我小罗", scope: "person" })).toMatchObject({ candidateId: "c1" });
  expect(await backend.editPersonalMemory!(agent, "c1", { content: "请叫我老罗", expectedRevision: 1 })).toMatchObject({ revision: 2 });
  expect(await backend.confirmPersonalMemory!(agent, "c1", { use: "profile", expectedRevision: 2 })).toMatchObject({ revision: 3 });
  expect(await backend.forgetPersonalMemory!(agent, "c1", { expectedRevision: 3 })).toEqual({ candidateId: "c1", forgetEpoch: 2, forgotten: 1 });
  expect(await backend.dreamPersonalMemory!(agent)).toEqual({ state: "started", day: "2026-12-15", used: 1, limit: 2 });
  expect(calls.map(c => { const u = new URL(c.url); return [c.init.method ?? "GET", u.pathname + u.search]; })).toEqual([
    ["GET", `${API_BASE_PATH}/agents/o%2F1/a%2F2/memories?status=active&limit=50`],
    ["POST", `${API_BASE_PATH}/agents/o%2F1/a%2F2/memories`],
    ["PUT", `${API_BASE_PATH}/agents/o%2F1/a%2F2/memories/c1`],
    ["POST", `${API_BASE_PATH}/agents/o%2F1/a%2F2/memories/c1/confirm`],
    ["DELETE", `${API_BASE_PATH}/agents/o%2F1/a%2F2/memories/c1?expectedRevision=3`],
    ["POST", `${API_BASE_PATH}/agents/o%2F1/a%2F2/dream`],
  ]);
});
