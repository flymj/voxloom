import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { PersonalCollaborationStore } from "../src/accounts/personal-tools/collaboration-store.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);

test("the owner sees confirmed exchanges on both Agent sides, the asked side says what was asked and answered, and no other channel enters", async () => {
  const f = await setup();
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Researcher" });
  expect(created.isError).toBe(false);
  const receiver = { ownerAccountId: f.agent.ownerAccountId, agentId: created.payload.agentId as string };
  const sent = await f.run("hello", { conversation: "timeline" });
  const root = sent.body.run.taskId as string;
  const otherChannel = (await f.run("outside desktop")).body.run.taskId as string;
  const db = new Database(join(f.paths.root, "control", "personal-tools.sqlite"));
  try {
    const store = new PersonalCollaborationStore(db);
    const send = (parentRequestId: string) => store.createCall({ userId: f.agent.ownerAccountId, parentRequestId, parentToolCallId: randomUUID(),
      callerOwnerAccountId: f.agent.ownerAccountId, callerAgentId: f.agent.agentId, target: receiver, chainId: parentRequestId, depth: 1, path: [], deadlineAt: null, now: 15 }).record;
    const call = send(root);
    const request = (callId: string) => store.appendMessage({ callId, userId: f.agent.ownerAccountId, direction: "to_child", purpose: "request", text: "private message body", now: 20 });
    request(call.callId);
    request(send(otherChannel).callId);
    request(send(root).callId); // Nothing was delivered for this call.
    const childRunId = randomUUID();
    store.bindChild(call.callId, childRunId, 20);
    store.appendMessage({ callId: call.callId, userId: f.agent.ownerAccountId, direction: "from_child", purpose: "result", text: "private result body", now: 30 });
    store.transition(call.callId, "completed", { now: 30, resultText: "r".repeat(3_000) });
    expect(store.chatAgentExchanges(f.agent.ownerAccountId, f.agent.agentId, 60).map(row => row.id)).toEqual([call.callId]);
    const route = (agentId: string) => `/agents/${f.agent.ownerAccountId}/${agentId}/exchanges`;
    const senderView = await f.api(f.token, "GET", route(f.agent.agentId));
    expect(senderView.status).toBe(200);
    expect(senderView.body.exchanges).toEqual([{ id: call.callId, direction: "outgoing", conversationId: "timeline", peerRef: `${receiver.ownerAccountId}/${receiver.agentId}`, peerName: "Researcher", firstAt: 20, lastAt: 30, count: 2, state: "completed" }]);
    expect(senderView.text).not.toContain("private");
    expect((await f.api(f.token, "GET", route(receiver.agentId))).body.exchanges).toEqual([{ id: call.callId, direction: "incoming", conversationId: null, count: 2,
      peerRef: `${f.agent.ownerAccountId}/${f.agent.agentId}`, peerName: expect.any(String), firstAt: 20, lastAt: 30, state: "completed",
      request: "private message body", result: `${"r".repeat(2_000)}…`, question: null, childRunId }]);
    expect((await f.api(await f.mcpToken(f.bob), "GET", route(receiver.agentId))).status).toBe(404);
  } finally { db.close(); }

  const task = await f.finish(root);
  expect(task.status).toBe("completed");
  const log = new RunEventLog(f.paths.root);
  log.appendBatch(root, f.agent.ownerAccountId, true, [
    { source: { protocol: "test", sourceSeq: 0, sourceId: "chat" } as never, event: { kind: "body.commit", outputId: "notice", text: "I checked the material.", purpose: "progress" } },
    { source: { protocol: "test", sourceSeq: 0, sourceId: "chat" } as never, event: { kind: "terminal", code: "completed" } },
  ]);
  const history = await f.api(f.token, "GET", "/conversations/timeline/runs");
  expect(history.body.runs[0].progress).toMatchObject([{ id: "notice", text: "I checked the material." }]);
}, 90_000);
