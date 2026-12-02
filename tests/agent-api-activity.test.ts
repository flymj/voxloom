// Run activity (`capabilities.activity`): the projection, the route over the real Agent API server, the SDK and the contract.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentClient, supportsActivity, supportsPeerReplies, type Meta, type RunActivity } from "../sdk/agent-client/src/index.ts";
import { PersonalCollaborationStore } from "../src/accounts/personal-tools/collaboration-store.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { activityAgentCalls, activityItems } from "../src/agents/api/activity.ts";
import { AGENT_API_ACTIVITY, AGENT_API_PEER_REPLIES } from "../src/agents/api/contract.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import type { TraceStep } from "../src/trace/run-trace.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);
afterEach(() => runFixtureCleanups());
const contract = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));
const step = (seq: number, kind: string, detail?: Record<string, unknown>): TraceStep => ({ seq, at: 1_000 + seq, origin: "runtime", kind, level: "info", title: kind, ...(detail === undefined ? {} : { detail: detail as never }) });
const REQUEST = "native:coding-run-1:1:0:toolu_01";

test("only thinking, tool calls and model notices leave the trace, bounded and without the step detail", () => {
  const items = activityItems([
    step(1, "task.admitted", { secret_path: "/data/users/x" }),
    step(2, "model.requested", { turn: 1 }),
    step(3, "model.reasoning", { text: "  The user wants the date.  " }),
    step(4, "model.text", { text: "Let me check." }),
    step(5, "model.tool.request.completed", { name: "run_command", call_id: "toolu_01", arguments: { argv: ["date", "-u"] } }),
    step(6, "tool.requested", { tool_id: "run_command", request_id: REQUEST }),
    step(7, "tool.completed", { tool_id: "run_command", request_id: REQUEST, status: "completed", summary: "exit 0", output: { stdout: "Fri\n", exit_code: 0 } }),
    step(8, "tool.failed", { projected_tool_name: "web_fetch", request_id: "native:r:1:1:toolu_02", error_code: "tool_policy_denied", summary: "outside scope" }),
    step(9, "model.failover"),
    step(10, "model.request.attempt.failed", { code: "timeout" }),
    step(11, "model.reasoning", { text: "   " }),
    step(12, "model.tool.request.completed", { name: "big", call_id: "c", arguments: { text: "x".repeat(5_000) } }),
    step(13, "run.completed"),
  ]);
  expect(items.map(item => [item.seq, item.kind])).toEqual([[3, "thinking"], [5, "tool"], [7, "tool"], [8, "tool"], [9, "notice"], [10, "notice"], [12, "tool"]]);
  expect(items[0]).toEqual({ seq: 3, at: 1_003, kind: "thinking", text: "The user wants the date." });
  expect(items[1]).toEqual({ seq: 5, at: 1_005, kind: "tool", phase: "called", name: "run_command", callId: "toolu_01", input: '{"argv":["date","-u"]}' });
  expect(items[2]).toEqual({ seq: 7, at: 1_007, kind: "tool", phase: "completed", name: "run_command", callId: "toolu_01", summary: "exit 0", output: '{"stdout":"Fri\\n","exit_code":0}' });
  expect(items[3]).toEqual({ seq: 8, at: 1_008, kind: "tool", phase: "failed", name: "web_fetch", callId: "toolu_02", summary: "outside scope", errorCode: "tool_policy_denied" });
  expect(items.slice(4, 6).map(item => (item as { code: string }).code)).toEqual(["model_failover", "model_retry"]);
  expect((items[6] as { input: string }).input.length).toBe(AGENT_API_ACTIVITY.previewMaxChars + 1);
  expect(JSON.stringify(items)).not.toContain("secret_path");
  for (const item of items) {
    expect(AGENT_API_ACTIVITY.itemKinds as readonly string[]).toContain(item.kind);
    const allowed: readonly string[] = [...AGENT_API_ACTIVITY.itemKeys, ...(item.kind === "tool" ? [...AGENT_API_ACTIVITY.toolKeys, ...AGENT_API_ACTIVITY.toolOptionalKeys] : item.kind === "thinking" ? AGENT_API_ACTIVITY.thinkingKeys : AGENT_API_ACTIVITY.noticeKeys)];
    expect(Object.keys(item).every(key => allowed.includes(key))).toBe(true);
  }
});

test("agent calls: the calls this run made, with what was asked and answered; the call that reached this run is not listed", () => {
  const call = (callId: string, direction: "child" | "parent", extra: Record<string, unknown> = {}) => ({
    callId, direction, counterpartRequestId: `run-${callId}`, targetAgentId: `agent-${callId}`, targetOwnerAccountId: "owner", childKind: "personal" as const, state: "completed", depth: 1,
    deadlineAt: null, reason: null, createdAt: 10, updatedAt: 20, externalRefs: [], ...extra,
  });
  const message = (callId: string, direction: "to_child" | "from_child", purpose: string, text: string, seq: number) => ({ messageId: `${callId}-${seq}`, callId, direction, purpose, parts: [{ kind: "text" as const, text }, { kind: "data" as const, data: { hidden: true } }], seq, createdAt: seq });
  const calls = activityAgentCalls({
    calls: [
      call("b", "child", { createdAt: 30, state: "input_required", childKind: "a2a", detached: true, reason: "waiting" }),
      call("a", "child"),
      call("p", "parent"),
    ],
    messages: [
      message("a", "to_child", "request", "Summarise the report", 1), message("a", "from_child", "result", "First draft", 2), message("a", "from_child", "result", "Final summary", 3),
      message("b", "to_child", "request", "Book a room", 1), message("b", "from_child", "question", "Which day?", 2),
      message("p", "to_child", "request", "the caller's own request", 1),
    ],
  }, ref => ref.agentId === "agent-a" ? "Researcher" : null);
  expect(calls).toEqual([
    { callId: "a", agent: { ownerAccountId: "owner", agentId: "agent-a", name: "Researcher" }, remote: false, state: "completed", detached: false, childRunId: "run-a", createdAt: 10, updatedAt: 20, reason: null, request: "Summarise the report", result: "Final summary", question: null },
    { callId: "b", agent: { ownerAccountId: "owner", agentId: "agent-b", name: null }, remote: true, state: "input_required", detached: true, childRunId: null, createdAt: 30, updatedAt: 20, reason: "waiting", request: "Book a room", result: null, question: "Which day?" },
  ]);
  expect(Object.keys(calls[0]!).sort()).toEqual([...AGENT_API_ACTIVITY.agentCallKeys]);
  expect(Object.keys(calls[0]!.agent).sort()).toEqual([...AGENT_API_ACTIVITY.agentCallAgentKeys]);
});

test("GET /runs/:id/activity: the owner's app reads its own run; a usage key, another account and a bad query are refused", async () => {
  const f = await setup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.capabilities.activity).toBe(true);
  expect(supportsActivity(meta.body as Meta)).toBe(true);
  expect(supportsActivity({ capabilities: {} } as unknown as Meta)).toBe(false);
  const id = (await f.run("MARK-OK")).body.run.taskId as string;
  expect((await f.finish(id)).status).toBe("completed");
  const first = await f.api(f.token, "GET", `/runs/${id}/activity`);
  expect(first.status).toBe(200);
  expect(Object.keys(first.body).sort()).toEqual([...AGENT_API_ACTIVITY.responseKeys]);
  expect(first.body.agentCalls).toEqual([]);
  expect(first.body.hasMore).toBe(false);
  expect(first.body.nextAfter).toBeGreaterThan(0);
  // The scripted model neither thinks nor calls tools: steps the owner's trace gains later are what the next page answers.
  expect(first.body.items).toEqual([]);
  new PersonalTraceStore(f.paths.root).append(f.alice.user.userId, id, [
    { at: 5, origin: "runtime", kind: "model.reasoning", level: "info", title: "t", detail: { text: "thinking about api_key=sk-live-0123456789abcdefghij" } },
    { at: 6, origin: "runtime", kind: "model.tool.request.completed", level: "info", title: "t", detail: { name: "agent_call", call_id: "c1", arguments: { operation: "call" } } },
    { at: 7, origin: "host", kind: "task.finished", level: "info", title: "t", detail: { anything: "host only" } },
  ]);
  const next = await f.api(f.token, "GET", `/runs/${id}/activity?after=${first.body.nextAfter}&limit=2`);
  expect(next.body.items.map((item: { kind: string }) => item.kind)).toEqual(["thinking", "tool"]);
  expect(next.text).not.toContain("sk-live-0123456789abcdefghij");
  expect(next.body.hasMore).toBe(true);
  const rest = await f.api(f.token, "GET", `/runs/${id}/activity?after=${next.body.nextAfter}`);
  expect([rest.body.items, rest.body.hasMore]).toEqual([[], false]);
  expect(rest.text).not.toContain("host only");

  const seen: string[] = [];
  const client = createAgentClient({ origin: f.parent.origin, token: f.token, fetch: (async (input: string, init: RequestInit) => { seen.push(new URL(input).pathname + new URL(input).search); return await fetch(input, init); }) as unknown as typeof fetch });
  const page: RunActivity = await client.runActivity!(id, { after: first.body.nextAfter, limit: 5 });
  expect(page.items.map(item => item.kind)).toEqual(["thinking", "tool"]);
  expect(seen).toEqual([`/api/agent/v1/runs/${id}/activity?after=${first.body.nextAfter}&limit=5`]);

  for (const query of ["?after=-1", "?limit=0", "?limit=501", "?after=x", "?other=1", "?after=1&after=2"]) expect((await f.api(f.token, "GET", `/runs/${id}/activity${query}`)).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", `/runs/${id}/activity`, {})).status).toBe(405);
  expect((await f.api(null, "GET", `/runs/${id}/activity`)).status).toBe(401);
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  expect((await f.api(usage.token, "GET", `/runs/${id}/activity`)).body.code).toBe("scope_required");
  expect((await f.api(await f.mcpToken(f.bob), "GET", `/runs/${id}/activity`)).body.code).toBe("not_found");
  expect((await f.api(f.token, "GET", "/runs/00000000-0000-4000-8000-000000000000/activity")).body.code).toBe("not_found");
});

test("the contract carries the route, the capability and the shapes", () => {
  expect(contract.capabilities.activity).toBe(true);
  expect(contract.routes.some((route: { method: string; path: string }) => route.method === "GET" && route.path === "/runs/:id/activity")).toBe(true);
  expect(contract.activity).toEqual(JSON.parse(JSON.stringify(AGENT_API_ACTIVITY)));
});

test("peer replies (`capabilities.peerReplies`): the run view and every conversation entry carry them in publication order, the event is replayable from the log, activity stays bounded", async () => {
  const f = await setup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.capabilities.peerReplies).toBe(true);
  expect(supportsPeerReplies(meta.body as Meta)).toBe(true);
  expect(supportsPeerReplies({ capabilities: {} } as unknown as Meta)).toBe(false);
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Researcher" });
  const peer = { ownerAccountId: f.agent.ownerAccountId, agentId: created.payload.agentId as string };
  const root = (await f.run("ask the researcher", { conversation: "peers" })).body.run.taskId as string;
  expect((await f.finish(root)).status).toBe("completed");
  expect((await f.api(f.token, "GET", `/runs/${root}`)).body.run.peerReplies).toBeUndefined();
  const long = "R".repeat(5_000);
  const db = new Database(join(f.paths.root, "control", "personal-tools.sqlite"));
  let callId: string;
  try {
    const store = new PersonalCollaborationStore(db);
    const call = store.createCall({ userId: f.agent.ownerAccountId, parentRequestId: root, parentToolCallId: randomUUID(), callerOwnerAccountId: f.agent.ownerAccountId, callerAgentId: f.agent.agentId,
      target: peer, chainId: root, depth: 1, path: [], deadlineAt: null, now: 15 }).record;
    callId = call.callId;
    store.bindChild(callId, randomUUID(), 16);
    store.markDirectReply(callId, "Researcher", 16);
    store.appendMessage({ callId, userId: f.agent.ownerAccountId, direction: "to_child", purpose: "request", text: "the question", now: 17 });
    store.appendMessage({ callId, userId: f.agent.ownerAccountId, direction: "from_child", purpose: "result", text: long, now: 20 });
    store.transition(callId, "completed", { resultText: long, now: 20 });
    expect(store.claimPeerReply(callId, false, 21)).toMatchObject({ text: long, name: "Researcher" });
    expect(store.claimPeerReply(callId, false, 22)).toBeNull();
  } finally { db.close(); }
  const expected = [{ callId, agent: { ...peer, name: "Researcher" }, remote: false, text: long, at: 21 }];
  expect((await f.api(f.token, "GET", `/runs/${root}`)).body.run.peerReplies).toEqual(expected);
  const history = await f.api(f.token, "GET", "/conversations/peers/runs");
  expect(history.body.runs[0].run.peerReplies).toEqual(expected);
  // Another account reads neither the run nor its replies.
  expect((await f.api(await f.mcpToken(f.bob), "GET", `/runs/${root}`)).status).toBe(404);
  // The activity excerpt is unchanged: still the bounded request / result, never the full reply as a new field.
  const activity = await f.api(f.token, "GET", `/runs/${root}/activity`);
  expect(activity.body.agentCalls[0].result.length).toBeLessThan(long.length);
  expect(Object.keys(activity.body.agentCalls[0]).sort()).toEqual([...AGENT_API_ACTIVITY.agentCallKeys]);
});

test("the peer.reply run event is an ordinary log entry: stored whole, replayed from any cursor and kept in order with the body", () => {
  const root = mkdtempSync(join(tmpdir(), "peer-reply-log-"));
  try {
    const log = new RunEventLog(root);
    const source = { taskId: "t1", runRound: 0, sourceSeq: 0 };
    const peer = { kind: "peer.reply" as const, callId: "c1", agent: { ownerAccountId: "o", agentId: "a", name: "Beta" }, remote: true, text: "x".repeat(60_000), at: 5 };
    log.appendBatch("t1", "u1", false, [{ source, event: { kind: "body.commit", outputId: "r", text: "hello", purpose: "progress" } }]);
    log.appendBatch("t1", "u1", false, [{ source, event: peer }]);
    log.appendBatch("t1", "u1", true, [{ source, event: { kind: "terminal", code: "completed" } }]);
    const all = log.readPage("t1", 0, 100);
    expect(all.events.map(entry => entry.event.kind)).toEqual(["body.commit", "peer.reply", "terminal"]);
    expect(all.events[1]!.event).toEqual(peer);
    // A client that reconnects after the progress note gets the reply again, and one that already saw it does not.
    expect(log.readPage("t1", all.events[0]!.readSeq, 100).events.map(entry => entry.event.kind)).toEqual(["peer.reply", "terminal"]);
    expect(log.readPage("t1", all.events[1]!.readSeq, 100).events.map(entry => entry.event.kind)).toEqual(["terminal"]);
    expect(log.finalBody("t1")).toBeNull();
    expect(contract.runEvents.kinds).toContain("peer.reply");
    expect(contract.peerReplies).toEqual(JSON.parse(JSON.stringify(AGENT_API_PEER_REPLIES)));
    expect(contract.runViewOptionalKeys).toContain("peerReplies");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
