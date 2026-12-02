// Direct replies (`reply: "direct"`): the coordinator decides who answers the user, publishes a completed direct call exactly once and tells the model.
// Real control store and coordinator; the child run and the host's event sink are stubs.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PEER_REPLY_SHOWN_NOTE, PEER_REPLY_UNAVAILABLE_NOTE, agentCallArgsSchemas, agentCallStatusSchema } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { AgentCallCoordinator, type CallableAgent, type PeerReplyPublication } from "../src/accounts/personal-tools/agent-calls.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const B: CallableAgent = { ownerAccountId: USER, agentId: "agent-b", revision: 1, name: "Beta", summary: "B agent", maxTaskRuntimeSeconds: 300 };
const REMOTE: CallableAgent = { ownerAccountId: USER, agentId: "agent-r", revision: 1, name: "Remote Rae", summary: "remote", maxTaskRuntimeSeconds: 300, kind: "a2a", a2aCardUrl: "https://remote.example/card.json" };
const target = (agent: CallableAgent) => ({ agent_id: agent.agentId, owner_account_id: agent.ownerAccountId });
const context = (toolCallId: string) => ({ toolCallId, signal: new AbortController().signal, deadlineAt: null });

function harness(options: { sinkAccepts?: boolean; sink?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-direct-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const store = control.collaboration();
  const published: PeerReplyPublication[] = [];
  const children: string[] = [];
  const state = { sinkAccepts: options.sinkAccepts !== false };
  const coordinator = new AgentCallCoordinator({
    store, callableAgents: () => [B, REMOTE],
    startChild: async input => { children.push(input.requestId); return { childRequestId: input.requestId }; },
    replyChild: async () => undefined, cancelChild: async () => undefined,
    remote: { start: async () => undefined, sendInput: async () => undefined, cancel: async () => undefined },
  });
  const port = (extra: Record<string, unknown> = {}, requestId = "parent-1") => coordinator.port({
    userId: USER, requestId, agent: { ownerAccountId: USER, agentId: "agent-a" }, deadlineAt: () => Date.now() + 60_000, runRound: () => 1, isLive: () => true, team: null, role: null,
    ...(options.sink === false ? {} : { peerReplies: { publish: async (reply: PeerReplyPublication) => { if (!state.sinkAccepts) return false; published.push(reply); return true; } } }), ...extra,
  });
  const finish = (callId: string, final: "completed" | "failed" | "cancelled", text: string | null) => {
    const call = store.getById(callId)!;
    coordinator.onChildFinal(call.childRequestId!, final, text, null);
  };
  return { store, coordinator, port, published, children, finish, state };
}

test("the argument is `direct` or `private` on call and submit only", () => {
  const base = { target: { agent_id: "x" }, message: "hi" };
  expect(agentCallArgsSchemas.call.safeParse({ ...base, reply: "direct" }).success).toBe(true);
  expect(agentCallArgsSchemas.submit.safeParse({ ...base, reply: "private" }).success).toBe(true);
  expect(agentCallArgsSchemas.call.safeParse({ ...base, reply: "loud" }).success).toBe(false);
  expect(agentCallArgsSchemas.wait.safeParse({ call_id: "11111111-1111-4111-8111-111111111111", reply: "direct" }).success).toBe(false);
});

test("in an app conversation the default is direct: the completed answer is published once, in full, and the model is told not to repeat it", async () => {
  const h = harness();
  const port = h.port();
  const submitted = await port.invoke("submit", { target: target(B), message: "ask beta" }, context("t1"));
  expect(submitted).toMatchObject({ state: "running", reply: "direct" });
  expect(submitted.reply_note).toBeUndefined();
  expect(h.published).toEqual([]);
  h.finish(submitted.call_id as string, "completed", "BETA-FULL-ANSWER");
  const got = await port.invoke("get", { call_id: submitted.call_id }, context("t2"));
  expect(got).toMatchObject({ state: "completed", result_text: "BETA-FULL-ANSWER", reply: "direct", reply_note: PEER_REPLY_SHOWN_NOTE });
  expect(agentCallStatusSchema.safeParse(got).success).toBe(true);
  // A later wait, a second get and a replay of the very same call never publish again; the note stays.
  const again = await port.invoke("wait", { call_id: submitted.call_id }, context("t3"));
  expect(again.reply_note).toBe(PEER_REPLY_SHOWN_NOTE);
  await port.invoke("get", { call_id: submitted.call_id }, context("t4"));
  const replay = await port.invoke("submit", { target: target(B), message: "ask beta" }, context("t1"));
  expect(replay.call_id).toBe(submitted.call_id);
  expect(h.published).toHaveLength(1);
  expect(h.published[0]).toMatchObject({ callId: submitted.call_id, agent: { ownerAccountId: USER, agentId: "agent-b", name: "Beta" }, remote: false, text: "BETA-FULL-ANSWER" });
  expect(h.store.peerRepliesOf(USER, "parent-1")).toEqual([expect.objectContaining({ callId: submitted.call_id, name: "Beta", remote: false, text: "BETA-FULL-ANSWER", at: h.published[0]!.at })]);
});

test("a blocking call returns the completed answer and has published it by then", async () => {
  const h = harness();
  const port = h.port();
  const pending = port.invoke("call", { target: target(B), message: "ask beta", wait_seconds: 30 }, context("c1"));
  for (let i = 0; i < 200 && h.store.listByParent(USER, "parent-1")[0]?.state !== "running"; i += 1) await Bun.sleep(10);
  const call = h.store.listByParent(USER, "parent-1")[0]!;
  h.finish(call.callId, "completed", "ANSWER");
  const result = await pending;
  expect(result).toMatchObject({ state: "completed", result_text: "ANSWER", reply: "direct", reply_note: PEER_REPLY_SHOWN_NOTE });
  expect(h.published.map(reply => reply.text)).toEqual(["ANSWER"]);
});

test("a publication that could not be written is released and handed to the model as a private result; the next read tries again", async () => {
  const h = harness({ sinkAccepts: false });
  const port = h.port();
  const submitted = await port.invoke("submit", { target: target(B), message: "ask beta" }, context("t1"));
  h.finish(submitted.call_id as string, "completed", "ANSWER");
  const first = await port.invoke("get", { call_id: submitted.call_id }, context("t2"));
  expect(first).toMatchObject({ state: "completed", result_text: "ANSWER", reply: "private", reply_note: PEER_REPLY_UNAVAILABLE_NOTE });
  expect(h.store.peerRepliesOf(USER, "parent-1")).toEqual([]);
  h.state.sinkAccepts = true;
  const second = await port.invoke("get", { call_id: submitted.call_id }, context("t3"));
  expect(second.reply_note).toBe(PEER_REPLY_SHOWN_NOTE);
  expect(h.published).toHaveLength(1);
});

test("only a completed call publishes: failed, cancelled and a question show nothing", async () => {
  const h = harness();
  const port = h.port();
  const failed = await port.invoke("submit", { target: target(B), message: "one" }, context("f"));
  const cancelled = await port.invoke("submit", { target: target(B), message: "two" }, context("c"));
  const asking = await port.invoke("submit", { target: target(B), message: "three" }, context("q"));
  h.finish(failed.call_id as string, "failed", "partial text");
  h.finish(cancelled.call_id as string, "cancelled", null);
  h.coordinator.onChildQuestion(h.store.getById(asking.call_id as string)!.childRequestId!, "Which one?");
  for (const [id, state] of [[failed.call_id, "failed"], [cancelled.call_id, "cancelled"], [asking.call_id, "input_required"]] as const) {
    const status = await port.invoke("get", { call_id: id }, context(`g-${state}`));
    expect(status.state).toBe(state);
    expect(status.reply_note).toBeUndefined();
  }
  expect(h.published).toEqual([]);
  expect(h.store.peerRepliesOf(USER, "parent-1")).toEqual([]);
  // The question is answered and the call then completes: only now it is published.
  h.store.transition(asking.call_id as string, "running", { now: Date.now() });
  h.finish(asking.call_id as string, "completed", "after the question");
  expect((await port.invoke("get", { call_id: asking.call_id }, context("g2"))).reply_note).toBe(PEER_REPLY_SHOWN_NOTE);
  expect(h.published.map(reply => reply.text)).toEqual(["after the question"]);
});

test("explicit private keeps today's tool result: no reply fields, nothing published", async () => {
  const h = harness();
  const port = h.port();
  const submitted = await port.invoke("submit", { target: target(B), message: "x", reply: "private" }, context("t1"));
  h.finish(submitted.call_id as string, "completed", "B-RESULT");
  const status = await port.invoke("get", { call_id: submitted.call_id }, context("t2"));
  expect(Object.keys(status).sort()).toEqual(["call_id", "depth", "result_text", "state", "target"]);
  expect(Object.keys(submitted).sort()).toEqual(["call_id", "depth", "state", "target"]);
  expect(h.published).toEqual([]);
});

test("everywhere a peer reply cannot be shown the default is private, and an explicit direct says it was handled as private", async () => {
  // No sink: channel leads, routines, watch / wake turns, group turns and dry runs are built without one.
  const none = harness({ sink: false });
  const plain = await none.port().invoke("submit", { target: target(B), message: "x" }, context("a"));
  expect(plain.reply).toBeUndefined();
  const asked = await none.port().invoke("submit", { target: target(B), message: "y", reply: "direct" }, context("b"));
  expect(asked).toMatchObject({ reply: "private", reply_note: PEER_REPLY_UNAVAILABLE_NOTE });
  none.finish(asked.call_id as string, "completed", "R");
  expect(await none.port().invoke("get", { call_id: asked.call_id }, context("c"))).toMatchObject({ reply: "private", result_text: "R", reply_note: PEER_REPLY_UNAVAILABLE_NOTE });
  expect(none.store.directReplyOf(asked.call_id as string)).toBeNull();

  // A sink exists but the call is a dry run: still private (detached calls need a detached host and are refused without one; the call itself is never direct).
  const h = harness();
  const dry = await h.port().invoke("submit", { target: target(B), message: "z", dry_run: true }, context("d"));
  expect(dry.reply).toBeUndefined();
  const dryDirect = await h.port().invoke("submit", { target: target(B), message: "z2", dry_run: true, reply: "direct" }, context("d2"));
  expect(dryDirect.reply).toBe("private");
});

test("a nested call (the caller is itself a callee) never defaults to direct", async () => {
  const h = harness();
  // parent-1 -> child-1 (agent-b); the child then calls on.
  const top = await h.port().invoke("submit", { target: target(B), message: "x" }, context("a"));
  expect(top.depth).toBe(1);
  const childId = h.children[0]!;
  const nested = await h.port({}, childId).invoke("submit", { target: target(REMOTE), message: "y" }, context("b"));
  expect(nested).toMatchObject({ depth: 2 });
  // Even with a sink (the host never gives a callee one) the depth rule alone keeps the default private; an explicit direct is handled as private.
  expect(nested.reply).toBeUndefined();
  const explicit = await h.port({}, childId).invoke("submit", { target: target(REMOTE), message: "z", reply: "direct" }, context("c"));
  expect(explicit).toMatchObject({ reply: "private", reply_note: PEER_REPLY_UNAVAILABLE_NOTE });
});

test("a remote (A2A) callee publishes with remote:true and its name", async () => {
  const h = harness();
  const port = h.port();
  const submitted = await port.invoke("submit", { target: target(REMOTE), message: "ask the remote" }, context("r1"));
  expect(submitted).toMatchObject({ reply: "direct" });
  // The remote adapter records its own state changes in the store; a settled remote call is read like any other.
  h.store.bindRemote(submitted.call_id as string, { taskId: "task-1", contextId: "ctx-1" }, Date.now());
  h.store.transition(submitted.call_id as string, "completed", { resultText: "REMOTE-ANSWER", now: Date.now() });
  const status = await port.invoke("get", { call_id: submitted.call_id }, context("r2"));
  expect(status.reply_note).toBe(PEER_REPLY_SHOWN_NOTE);
  expect(h.published).toEqual([expect.objectContaining({ remote: true, text: "REMOTE-ANSWER", agent: { ownerAccountId: USER, agentId: "agent-r", name: "Remote Rae" } })]);
});

test("peer replies of a run are listed in publication order and only for the run's own user", async () => {
  const h = harness();
  const port = h.port();
  const one = await port.invoke("submit", { target: target(B), message: "1" }, context("o1"));
  const two = await port.invoke("submit", { target: target(B), message: "2" }, context("o2"));
  h.finish(two.call_id as string, "completed", "SECOND");
  h.finish(one.call_id as string, "completed", "FIRST");
  await port.invoke("get", { call_id: two.call_id }, context("g1"));
  await Bun.sleep(5);
  await port.invoke("get", { call_id: one.call_id }, context("g2"));
  expect(h.store.peerRepliesOf(USER, "parent-1").map(reply => reply.text)).toEqual(["SECOND", "FIRST"]);
  expect(h.store.peerRepliesOf("22222222-2222-4222-8222-222222222222", "parent-1")).toEqual([]);
  expect(h.store.peerRepliesOf(USER, "other-parent")).toEqual([]);
});
