// What a person sees of the helper calls their own requests made: visibility by requester and conversation, bounded excerpts, and the
// cancel authority. REAL: the collaboration store and the call coordinator; the owning service and the account state are stood in.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AgentCallCoordinator } from "../src/accounts/personal-tools/agent-calls.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { topLevelConversationCalls, type TaskSource } from "../src/accounts/personal-tools/conversation-activity.ts";
import { runActivityCommand, type ActivityDeps } from "../src/channels/workbench/activity.ts";

const REQUESTER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LEAD_OWNER = "33333333-3333-4333-8333-333333333333";
const PEER_OWNER = "44444444-4444-4444-8444-444444444444";
const ROOM = "55555555-5555-4555-8555-555555555555";
const NOW = Date.parse("2026-11-12T00:00:00Z");

const roots: string[] = [];
const controls: PersonalControlStore[] = [];
afterEach(() => { for (const c of controls.splice(0)) { try { c.close(); } catch { /* closed */ } } for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wb-activity-"))); roots.push(root);
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); controls.push(control);
  const store = control.collaboration();
  /** Which conversation each parent request came from, as the control store's `source` would say. */
  const sources = new Map<string, TaskSource>();
  const requestIn = (conversationId: string): string => { const id = randomUUID(); sources.set(id, { provider: "workbench", conversationId }); return id; };
  let n = 0;
  const call = (input: { userId: string; parent: string; target?: { ownerAccountId: string; agentId: string }; brief?: string; depth?: number; detached?: boolean; at?: number }) => {
    n += 1;
    const created = store.createCall({ userId: input.userId, parentRequestId: input.parent, parentToolCallId: `tool-${n}`, callerOwnerAccountId: LEAD_OWNER, callerAgentId: "lead",
      target: input.target ?? { ownerAccountId: PEER_OWNER, agentId: "peer" }, chainId: `chain-${n}`, depth: input.depth ?? 1, path: input.detached === true ? ["~detached", "lead"] : ["lead"], deadlineAt: null, now: input.at ?? NOW + n * 1000 }).record;
    store.appendMessage({ callId: created.callId, userId: input.userId, direction: "to_child", purpose: "request", text: input.brief ?? `brief ${n}`, now: created.createdAt });
    return created.callId;
  };
  const readSource = (id: string) => sources.get(id) ?? null;
  return { control, store, requestIn, call, readSource, sources };
}
const exact = (id: string) => (s: TaskSource) => s.provider === "workbench" && s.conversationId === id;

test("a person's calls for one conversation, newest first, from their own top-level tasks only", () => {
  const f = setup();
  const mine = f.requestIn("agent:lead"), elsewhere = f.requestIn("agent:other"), theirs = f.requestIn("agent:lead");
  const a = f.call({ userId: REQUESTER, parent: mine }), b = f.call({ userId: REQUESTER, parent: mine, brief: "second" });
  f.call({ userId: REQUESTER, parent: elsewhere });
  f.call({ userId: REQUESTER, parent: mine, depth: 2 });
  f.call({ userId: OTHER, parent: theirs });
  const found = topLevelConversationCalls(f.store, REQUESTER, f.readSource, exact("agent:lead"), 50);
  expect(found.map(item => item.call.callId)).toEqual([b, a]);
  expect(found[0]!.brief).toBe("second");
  expect(topLevelConversationCalls(f.store, OTHER, f.readSource, exact("agent:lead"), 50)).toHaveLength(1);
  expect(topLevelConversationCalls(f.store, REQUESTER, f.readSource, exact("agent:lead"), 1)).toHaveLength(1);
  // A task whose source cannot be read, or that came from no Workbench conversation, is never listed.
  expect(topLevelConversationCalls(f.store, REQUESTER, () => { throw new Error("gone"); }, exact("agent:lead"), 50)).toEqual([]);
});

test("a room member sees only the helper calls of their own requests, and the owner of the lead gets none of the requester's", () => {
  const f = setup();
  const prefix = (user: string) => (s: TaskSource) => s.conversationId.startsWith(`roomtask:${ROOM}:${user}:`);
  const mineReq = f.requestIn(`roomtask:${ROOM}:${REQUESTER}:${LEAD_OWNER}:lead`), othersReq = f.requestIn(`roomtask:${ROOM}:${OTHER}:${LEAD_OWNER}:lead`);
  const mine = f.call({ userId: REQUESTER, parent: mineReq });
  f.call({ userId: OTHER, parent: othersReq });
  expect(topLevelConversationCalls(f.store, REQUESTER, f.readSource, prefix(REQUESTER), 50).map(i => i.call.callId)).toEqual([mine]);
  expect(topLevelConversationCalls(f.store, OTHER, f.readSource, prefix(OTHER), 50)).toHaveLength(1);
  // The requester's request is not the other member's, even asked with the other member's conversation filter.
  expect(topLevelConversationCalls(f.store, OTHER, f.readSource, prefix(REQUESTER), 50)).toEqual([]);
  expect(topLevelConversationCalls(f.store, LEAD_OWNER, f.readSource, () => true, 50)).toEqual([]);
});

function deps(f: ReturnType<typeof setup>, over: Partial<ActivityDeps> = {}): ActivityDeps {
  return {
    service: { conversationCalls: (user, belongs, limit) => topLevelConversationCalls(f.store, user, f.readSource, belongs, limit), cancelConversationCall: async () => null },
    catalog: { get: ref => (ref.agentId === "peer" ? { ownerAccountId: ref.ownerAccountId, agentId: "peer", name: "SQL 专家", ownerDisplayName: "Olive", enabled: true, kind: "local" } as never
      : ref.ownerAccountId === REQUESTER && ref.agentId === "lead" ? { ownerAccountId: REQUESTER, agentId: "lead", name: "Lead", ownerDisplayName: "Me", enabled: true, kind: "local" } as never : null) },
    rooms: { isMember: (roomId, user) => roomId === ROOM && user === REQUESTER },
    sharing: { available: (_c, id) => id === `shared:${REQUESTER}:${LEAD_OWNER}:lead` },
    ...over,
  };
}
const command = (conversationId: string, over: Record<string, unknown> = {}) => ({ action: "activity" as const, accountId: REQUESTER, connectionId: "c", conversationId, ...over });

test("calls are projected with bounded excerpts, the result only once completed, and who owns the helper", async () => {
  const f = setup(), parent = f.requestIn("agent:lead");
  const running = f.call({ userId: REQUESTER, parent, brief: "查一下 " + "很长的需求".repeat(200), detached: true });
  const done = f.call({ userId: REQUESTER, parent, target: { ownerAccountId: REQUESTER, agentId: "peer" } });
  const failed = f.call({ userId: REQUESTER, parent });
  f.store.transition(done, "completed", { now: NOW + 60_000, resultText: "结论 ".repeat(400) });
  f.store.transition(failed, "failed", { now: NOW + 70_000, reason: "child_failed", resultText: "partial answer that must not be shown" });
  const { calls } = await runActivityCommand(deps(f), command("agent:lead")) as { calls: any[] };
  expect(calls.map(c => c.callId)).toEqual([running, done, failed]);
  const [r, d, x] = calls;
  expect(r).toMatchObject({ taskId: parent, state: "submitted", detached: true, canCancel: true, settledAt: null, targetName: "SQL 专家", targetOwnerName: "Olive" });
  expect(Array.from(r.brief).length).toBeLessThanOrEqual(200);
  expect(r.brief.endsWith("…")).toBe(true);
  expect(r.result).toBeUndefined();
  expect(d).toMatchObject({ state: "completed", canCancel: false, targetOwnerName: null, settledAt: NOW + 60_000 });
  expect(Array.from(d.result).length).toBeLessThanOrEqual(300);
  expect(x).toMatchObject({ state: "failed", canCancel: false });
  expect(x.result).toBeUndefined();
  expect(Object.keys(r).sort()).toEqual(["brief", "callId", "canCancel", "detached", "settledAt", "startedAt", "state", "targetName", "targetOwnerName", "taskId"]);
});

test("the conversation decides what is visible: own Agent, own shared copy, a room the person belongs to; anything else is not found", async () => {
  const f = setup();
  const shared = `shared:${REQUESTER}:${LEAD_OWNER}:lead`;
  f.call({ userId: REQUESTER, parent: f.requestIn(shared) });
  f.call({ userId: REQUESTER, parent: f.requestIn(`roomtask:${ROOM}:${REQUESTER}:${LEAD_OWNER}:lead`) });
  expect(((await runActivityCommand(deps(f), command(shared))) as any).calls).toHaveLength(1);
  expect(((await runActivityCommand(deps(f), command(`room:${ROOM}`))) as any).calls).toHaveLength(1);
  expect(((await runActivityCommand(deps(f), command("agent:lead"))) as any).calls).toHaveLength(0);
  const refused = [
    command("agent:not-mine"), command(`room:${randomUUID()}`), command(`shared:${OTHER}:${LEAD_OWNER}:lead`), command(`shared:${REQUESTER}:${LEAD_OWNER}:unshared`),
    command("roomtask:x:y:z:w"), command("whatever"), command(`room:${ROOM}`, { accountId: OTHER }), command(shared, { accountId: LEAD_OWNER }),
  ];
  for (const c of refused) await expect(runActivityCommand(deps(f), c)).rejects.toMatchObject({ status: 404, code: "not_found" });
  // The owner of the lead asking about the requester's shared conversation, or about their own, learns nothing of the requester's calls.
  await expect(runActivityCommand(deps(f), command(shared, { accountId: LEAD_OWNER }))).rejects.toMatchObject({ status: 404 });
  expect(((await runActivityCommand(deps(f, { catalog: { get: () => ({ enabled: true, kind: "local" }) as never } }), command("agent:lead", { accountId: LEAD_OWNER }))) as any).calls).toEqual([]);
});

test("the last 50 calls are listed, oldest first", async () => {
  const f = setup(), parent = f.requestIn("agent:lead");
  const ids = Array.from({ length: 55 }, () => f.call({ userId: REQUESTER, parent }));
  const { calls } = await runActivityCommand(deps(f), command("agent:lead")) as { calls: Array<{ callId: string }> };
  expect(calls.map(c => c.callId)).toEqual(ids.slice(5));
});

function coordinatorFor(f: ReturnType<typeof setup>) {
  const cancelled: string[] = [];
  const coordinator: AgentCallCoordinator = new AgentCallCoordinator({ store: f.store, callableAgents: () => [], now: () => NOW,
    startChild: async () => { throw new Error("unused"); }, replyChild: async () => undefined,
    cancelChild: async (_user, childRequestId) => { cancelled.push(childRequestId); coordinator.onChildFinal(childRequestId, "cancelled", null, null); } });
  return { coordinator, cancelled };
}

test("cancel runs the lead's own cancel with the requester's authority, only for their own unsettled calls", async () => {
  const f = setup(), { coordinator, cancelled } = coordinatorFor(f), parent = f.requestIn("agent:lead");
  const attached = f.call({ userId: REQUESTER, parent }), detached = f.call({ userId: REQUESTER, parent, detached: true }), finished = f.call({ userId: REQUESTER, parent });
  for (const [id, child] of [[attached, "child-a"], [detached, "child-d"], [finished, "child-f"]] as const) f.store.bindChild(id, child, NOW);
  f.store.transition(finished, "completed", { now: NOW + 5, resultText: "ok" });
  expect((await coordinator.cancelOwned(OTHER, attached))).toBeNull();
  expect(f.store.get(REQUESTER, attached)!.state).not.toBe("cancelled");
  expect((await coordinator.cancelOwned(REQUESTER, randomUUID()))).toBeNull();
  expect((await coordinator.cancelOwned(REQUESTER, attached))!.state).toBe("cancelled");
  expect((await coordinator.cancelOwned(REQUESTER, detached))!.state).toBe("cancelled");
  expect((await coordinator.cancelOwned(REQUESTER, finished))!.state).toBe("completed");
  expect(cancelled.sort()).toEqual(["child-a", "child-d"]);
  // The route-level command adds the conversation rule: a call of another conversation is not cancellable here.
  const other = f.call({ userId: REQUESTER, parent: f.requestIn("agent:elsewhere") });
  const service = { conversationCalls: (u: string, b: (s: TaskSource) => boolean, l: number) => topLevelConversationCalls(f.store, u, f.readSource, b, l),
    cancelConversationCall: async (u: string, id: string, b: (s: TaskSource) => boolean) => {
      const known = topLevelConversationCalls(f.store, u, f.readSource, b, 200).find(i => i.call.callId === id);
      const settled = known === undefined ? null : await coordinator.cancelOwned(u, id);
      return settled === null ? null : { call: settled, brief: known!.brief };
    } };
  await expect(runActivityCommand(deps(f, { service }), { ...command("agent:lead"), action: "activity_cancel", callId: other })).rejects.toMatchObject({ status: 404 });
  const live = f.call({ userId: REQUESTER, parent });
  f.store.bindChild(live, "child-live", NOW);
  const result = await runActivityCommand(deps(f, { service }), { ...command("agent:lead"), action: "activity_cancel", callId: live }) as { call: any };
  expect(result.call).toMatchObject({ callId: live, state: "cancelled", canCancel: false });
  await expect(runActivityCommand(deps(f, { service }), { ...command("agent:lead", { accountId: OTHER }), action: "activity_cancel", callId: live })).rejects.toMatchObject({ status: 404 });
});

test("in a group-shared conversation a call to the viewer's own Agent is flagged, and nowhere else", async () => {
  const f = setup();
  const shared = `shared:${REQUESTER}:${LEAD_OWNER}:lead`, parent = f.requestIn(shared), own = f.requestIn("agent:lead");
  const consulted = f.call({ userId: REQUESTER, parent, target: { ownerAccountId: REQUESTER, agentId: "peer" } });
  const foreign = f.call({ userId: REQUESTER, parent });
  f.call({ userId: REQUESTER, parent: own, target: { ownerAccountId: REQUESTER, agentId: "peer" } });
  const { calls } = await runActivityCommand(deps(f), command(shared)) as { calls: any[] };
  expect(calls.map(c => [c.callId, c.own])).toEqual([[consulted, true], [foreign, undefined]]);
  const ordinary = await runActivityCommand(deps(f), command("agent:lead")) as { calls: any[] };
  expect(ordinary.calls.map(c => c.own)).toEqual([undefined]);
  // Cancelling goes through the same projection.
  const cancelled = await runActivityCommand(deps(f, { service: { conversationCalls: () => [], cancelConversationCall: async () => ({ call: f.store.get(REQUESTER, consulted)!, brief: "x" }) } }),
    { action: "activity_cancel", accountId: REQUESTER, connectionId: "c", conversationId: shared, callId: consulted }) as { call: any };
  expect(cancelled.call.own).toBe(true);
});
