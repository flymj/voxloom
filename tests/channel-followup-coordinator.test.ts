import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { LoopStore } from "../src/loops/store.ts";
import { loopConversationKey } from "../src/loops/channel-steering.ts";
import { randomUUID } from "node:crypto";
import { ChannelTaskCoordinator, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ConversationFollowupStore, conversationLaneKey } from "../src/accounts/personal-tools/conversation-followups.ts";
import type { ConversationFollowup, FollowupReceipt, FollowupRoute } from "../src/runtime/conversation-followups.ts";

const U = "11111111-1111-4111-8111-111111111111";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture(kind: "direct" | "group" = "direct") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "channel-followup-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const followups = ConversationFollowupStore.open(join(root, "control", "conversation-followups.sqlite")); cleanups.push(() => followups.close());
  const db = new Database(":memory:"); const loops = new LoopStore(db); cleanups.push(() => db.close());
  const states = new Map<string, string>();
  const admitted: { requestId: string; input: Record<string, unknown> }[] = [];
  const dispatches: { requestId: string; followup: ConversationFollowup; paused: boolean }[] = [];
  const routes = new Map<string, (route: FollowupRoute) => Promise<void>>();
  let replyCount = 0;
  let allowed = true;
  const revoked = new Set<string>();
  const steps: { kind: string }[] = [];
  let senderAccount = U;
  let disposition: FollowupRoute["kind"] | "timeout" | "unsupported" | "deferred" | "retry" | "unconsumed" | null = null;
  const dispatch = async (requestId: string, followup: ConversationFollowup, paused: boolean, onRouted?: (route: FollowupRoute) => Promise<void>): Promise<FollowupReceipt> => {
    // The ledger must be durable before RPC or any user-visible receipt.
    const row = followups.forTarget(requestId).find(row => row.id === followup.id) ?? followups.lanes().flatMap(lane => followups.pending(lane)).find(row => row.id === followup.id);
    expect(row?.deliveryState).toBe(paused ? "received" : "sent");
    dispatches.push({ requestId, followup, paused });
    if (onRouted) routes.set(followup.id, onRouted);
    if (disposition === "timeout") throw new Error("RPC timeout");
    if (disposition === "unsupported" || disposition === "deferred" || disposition === "retry" || disposition === "unconsumed") return { status: disposition, followupId: followup.id };
    const route = disposition === null ? undefined : { followup_id: followup.id, kind: disposition, ...(disposition === "steer" || disposition === "mixed" ? { steer_text: "refine current work" } : {}), ...(disposition === "todo" || disposition === "mixed" ? { todo_text: "independent work" } : {}) };
    return { status: "accepted", followupId: followup.id, ...(route ? { route } : {}) };
  };
  const ports: ChannelTaskCoordinatorPorts = {
    ledger, followups,
    resolveSender: () => ({ userId: senderAccount }),
    admission: ({ intake }) => allowed && !revoked.has(intake.intakeId) ? { allowed: true } : { allowed: false, reason: "sender_not_allowed" },
    loadAgent: () => ({ agentId: "assistant", revision: 1, enabled: true, kind: "local", displayName: "Assistant" } as never),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    tasks: {
      admitChannelTask: async (_userId: string, input: Record<string, unknown>) => {
        const requestId = typeof input.requestId === "string" ? input.requestId : randomUUID();
        if (!states.has(requestId)) { states.set(requestId, "running"); admitted.push({ requestId, input }); }
        return { request: { requestId } };
      },
      channelTaskOutcome: async (_userId: string, requestId: string) => ({ status: states.get(requestId) ?? "unknown", reason: null, question: "Which project?", resultText: "done", usedPersonalData: false, finishedFinal: null, child: null }),
      recordChannelStep: async (_userId: string, _requestId: string, step: { kind: string }) => { steps.push(step); },
      replyChannelTask: async (_userId: string, requestId: string) => { replyCount++; states.set(requestId, "running"); },
      cancelTask: async (_userId: string, requestId: string) => { states.set(requestId, "cancelled"); },
      steerChannelTask: async (_userId: string, requestId: string, followup: ConversationFollowup, onRouted?: (route: FollowupRoute) => Promise<void>) => dispatch(requestId, followup, false, onRouted),
      recoverChannelFollowup: async (_userId: string, requestId: string, followup: ConversationFollowup, onRouted?: (route: FollowupRoute) => Promise<void>) => dispatch(requestId, followup, false, onRouted),
      loops: () => loops,
      classifyRetainedChannelFollowup: async (_userId: string, requestId: string, followup: ConversationFollowup) => dispatch(requestId, followup, true),
      classifyPausedChannelFollowup: async (_userId: string, requestId: string, followup: ConversationFollowup) => dispatch(requestId, followup, true),
    } as never,
    owner: "test", staleAfterMs: 0,
  };
  let n = 0;
  const submit = (text: string, over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: U, connectionId: "connection", installationId: "installation", conversationId: "conversation", conversationKind: kind,
    messageId: `message-${++n}`, sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "member", displayName: "Ada" },
    agentOwnerId: U, agentId: "assistant", agentRevision: 1, text, ...over,
  }).intakeId;
  const receipt = (id: string) => {
    const intake = ledger.getIntake(id)!;
    return followups.findBySource(conversationLaneKey(intake, { principal: { kind: "account", accountId: U }, requester: { kind: "channel_member", sender: intake.sender, accountId: U } }), intake.sourceKey);
  };
  return { ledger, followups, loops, ports, revoked, steps, states, admitted, dispatches, routes, submit, receipt, coordinator: () => new ChannelTaskCoordinator(ports),
    setRoute: (value: typeof disposition) => { disposition = value; }, setAllowed: (value: boolean) => { allowed = value; }, setAccount: (value: string) => { senderAccount = value; }, get replyCount() { return replyCount; } };
}

for (const kind of ["direct", "group"] as const) test(`${kind}: active related input reaches same task after durable receipt and consumes exactly once`, async () => {
  const f = fixture(kind); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick();
  const parent = f.ledger.getIntake(first)!.requestId!;
  f.setRoute("steer"); const next = f.submit("adjust the original work"); await c.tick();
  expect(f.admitted).toHaveLength(1);
  expect(f.dispatches[0]?.requestId).toBe(parent);
  expect(f.receipt(next)?.disposition).toBe("steer");
  expect(f.ledger.getIntake(next)).toMatchObject({ outcome: "reply", requestId: parent });
  await c.tick(); expect(f.dispatches).toHaveLength(1);
});

test("independent and mixed followups retain original provenance/media and run FIFO after parent completion", async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.setRoute("todo"); const next = f.submit("second work"); await c.tick();
  f.setRoute("mixed"); const third = f.submit("refine current, then third", { images: [{ mime: "image/png", filename: "pic.png", dataBase64: "AQID" }] }); await c.tick();
  expect(f.admitted).toHaveLength(1);
  f.states.set(parent, "completed"); await c.tick();
  expect(f.admitted).toHaveLength(2);
  expect(f.admitted[1]?.input).toMatchObject({ requestId: f.receipt(next)?.admittedRequestId, input: "independent work", source: { messageId: "message-2" } });
  const child = f.admitted[1]!.requestId; f.states.set(child, "completed"); await c.tick();
  expect(f.admitted).toHaveLength(3);
  expect(f.admitted[2]?.input).toMatchObject({ input: "independent work", images: [{ mime: "image/png", filename: "pic.png", dataBase64: "AQID" }], source: { messageId: "message-3" } });
  expect(f.receipt(third)?.payload.text).toBe("refine current, then third");
});

test("timeout after dispatch preserves binding across completion/restart and awaits late receipt before FIFO", async () => {
  const f = fixture(); let c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.setRoute("timeout"); const next = f.submit("a correction that may already be consumed"); await c.tick();
  const id = f.receipt(next)!.id;
  f.states.set(parent, "completed"); f.setRoute(null); c = f.coordinator(); await c.tick();
  expect(f.admitted).toHaveLength(1);
  expect(f.receipt(next)).toMatchObject({ deliveryState: "sent", targetRequestId: parent, admittedRequestId: null });
  await f.routes.get(id)!({ followup_id: id, kind: "steer", steer_text: "already consumed" });
  await c.tick(); expect(f.admitted).toHaveLength(1);
  expect(f.receipt(next)?.disposition).toBe("steer");
});

for (const status of ["waiting_for_approval", "waiting_for_account"] as const) test(`${status}: paused classification does not reply, resume or consume related steer`, async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.states.set(parent, status); f.setRoute("steer");
  const next = f.submit("related correction"); await c.tick();
  expect(f.dispatches[0]?.paused).toBe(true);
  expect(f.replyCount).toBe(0);
  expect(f.receipt(next)?.disposition).toBeNull();
  f.states.set(parent, "running"); await c.tick();
  expect(f.dispatches.some(item => !item.paused)).toBe(true);
  expect(f.receipt(next)?.disposition).toBe("steer");
});

test("waiting native question uses classification and queues independent messages without answering it", async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.states.set(parent, "waiting_for_input"); f.setRoute("todo"); const next = f.submit("unrelated work"); await c.tick();
  expect(f.replyCount).toBe(0); expect(f.states.get(parent)).toBe("waiting_for_input"); expect(f.receipt(next)?.disposition).toBe("todo");
  f.setRoute("steer"); const answer = f.submit("Orion"); await c.tick();
  expect(f.replyCount).toBe(1); expect(f.receipt(answer)?.disposition).toBe("steer");
});

for (const refusal of ["unsupported", "deferred"] as const) test(`${refusal} explicitly requeues for execution only after parent completion`, async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.setRoute(refusal); const next = f.submit("second work"); await c.tick();
  expect(f.dispatches).toHaveLength(1);
  expect(f.receipt(next)).toMatchObject({ targetRequestId: null, deliveryState: "received" });
  f.states.set(parent, "completed"); await c.tick();
  expect(f.admitted[1]?.input.input).toBe("second work");
});

test("queued admission revalidates sender and authorization and never changes principal", async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.setRoute("todo"); const next = f.submit("second work"); await c.tick();
  f.setAllowed(false); f.states.set(parent, "completed"); await c.tick(); expect(f.admitted).toHaveLength(1);
  f.setAllowed(true); f.setAccount("22222222-2222-4222-8222-222222222222"); await c.tick(); expect(f.admitted).toHaveLength(1);
  expect(f.receipt(next)?.admittedRequestId).toBeNull();
});

test("file-bearing input retains its snapshot and waits for authorized ordinary execution", async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  const next = f.submit("read this file", { files: [{ filename: "a.txt", mime: "text/plain", path: "/private/a.txt", sizeBytes: 1, sha256: "a".repeat(64) }] }); await c.tick();
  expect(f.dispatches).toHaveLength(0);
  expect(f.steps.some(step => step.kind === "channel.followup_files_pending")).toBe(true);
  expect(f.receipt(next)?.deliveryState).toBe("received");
  f.states.set(parent, "completed"); await c.tick();
  expect(f.admitted[1]?.input.files).toEqual([{ filename: "a.txt", mime: "text/plain", path: "/private/a.txt", sizeBytes: 1, sha256: "a".repeat(64) }]);
});

test("a sender or connection change never steers another authenticated lane", async () => {
  const f = fixture("group"); const c = f.coordinator();
  f.submit("first work"); await c.tick();
  f.setRoute("steer"); f.submit("another member", { sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "other", displayName: "Other" } });
  f.submit("another enterprise", { sender: { clientId: "app", corpId: "other", subjectKind: "staff", subjectId: "member", displayName: "Ada" } });
  f.submit("another connection", { connectionId: "other" });
  f.submit("another Agent", { agentId: "other-agent" });
  await c.tick();
  expect(f.admitted).toHaveLength(5);
  expect(f.dispatches).toHaveLength(0);
});

for (const kind of ["steer", "todo", "mixed", "clarify"] as const) test(`sleeping Loop classifies ${kind} using retained Agent context and yields to user FIFO`, async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first cycle"); await c.tick();
  const anchor = f.ledger.getIntake(first)!; const parent = anchor.requestId!;
  const key = loopConversationKey({ principal: U, provider: anchor.provider, connectionScope: anchor.connectionScope, conversationId: anchor.conversationId, ownerAccountId: anchor.agentOwnerId, agentId: anchor.agentId });
  const loop = f.loops.start({ conversationKey: key, agentId: anchor.agentId, goal: "watch project", source: { intake: anchor, request: { requestId: parent, userId: U } }, sessionKey: "loop-session", requestId: parent, now: 1 });
  f.loops.wait(loop.loopId, loop.generation, { wakeAt: 60_000, checkpoint: "checkpoint", summary: "waiting" }, 2);
  f.loops.settle(loop.loopId, loop.generation, parent, 3); f.states.set(parent, "completed"); await c.tick();
  f.setRoute(kind); const next = f.submit("loop related or independent request"); await c.tick();
  expect(f.dispatches[0]?.paused).toBe(true);
  const receipt = f.receipt(next)!;
  if (kind === "clarify") {
    expect(receipt.disposition).toBeNull(); expect(f.admitted).toHaveLength(1);
    expect(await c.canAdmitLoopCycle(f.loops.get(loop.loopId)!)).toBe(false);
  } else {
    expect(receipt.disposition).toBe(kind);
    const steering = f.loops.pendingSteering(loop.loopId);
    expect(steering.map(row => row.text)).toEqual(kind === "todo" ? [] : ["refine current work"]);
    if (kind === "steer") { expect(f.admitted).toHaveLength(1); expect(await c.canAdmitLoopCycle(f.loops.get(loop.loopId)!)).toBe(true); }
    else { expect(f.admitted).toHaveLength(2); expect(await c.canAdmitLoopCycle(f.loops.get(loop.loopId)!)).toBe(false); }
  }
});

test("unsupported recovery never requeues a previously sent uncertain source", async () => {
  const f = fixture(); let c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.setRoute("timeout"); const next = f.submit("possibly consumed correction"); await c.tick();
  f.states.set(parent, "completed"); f.setRoute("unsupported"); c = f.coordinator(); await c.tick();
  expect(f.receipt(next)).toMatchObject({ deliveryState: "sent", targetRequestId: parent, admittedRequestId: null });
  expect(f.admitted).toHaveLength(1);
  expect(f.followups.nextTodo(f.receipt(next)!.laneKey)).toBeNull();
  expect(f.steps.some(step => step.kind === "channel.followup_pending")).toBe(true);
});

test("a revoked queued source is rejected visibly and a later authorized task advances", async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first work"); await c.tick(); const parent = f.ledger.getIntake(first)!.requestId!;
  f.setRoute("todo"); const revoked = f.submit("revoked work"); await c.tick(); const next = f.submit("later authorized work"); await c.tick();
  f.revoked.add(revoked); f.states.set(parent, "completed"); await c.tick(); await c.tick();
  expect(f.ledger.getIntake(revoked)).toMatchObject({ outcome: "rejected", reason: "followup_source_changed" });
  expect(f.ledger.listDeliveries({ intakeId: revoked }).some(delivery => delivery.dedupeKey === "followup:source_changed" && delivery.targetKind === "conversation")).toBe(true);
  expect(f.followups.rejection(f.receipt(revoked)!.id)?.reason).toBe("source_changed");
  expect(f.admitted).toHaveLength(2); expect(f.ledger.getIntake(next)?.requestId).toBe(f.admitted[1]?.requestId);
});

test("Loop readiness rechecks a message that arrives during the last asynchronous live-task read", async () => {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("initial"); await c.tick(); const anchor = f.ledger.getIntake(first)!; const parent = anchor.requestId!;
  f.states.set(parent, "completed"); await c.tick();
  const loop = f.loops.createQueued({ conversationKey: "loop", agentId: anchor.agentId, goal: "watch", source: { intake: anchor, request: { requestId: parent, userId: U } }, sessionKey: "s", now: 1 });
  const later = f.submit("later completed"); await c.tick(); const laterTask = f.ledger.getIntake(later)!.requestId!; f.states.set(laterTask, "completed"); await c.tick();
  const original = f.ports.tasks.channelTaskOutcome;
  f.ports.tasks.channelTaskOutcome = async (user, requestId) => { const outcome = await original(user, requestId); f.submit("arrived while readiness awaited"); return outcome; };
  expect(await c.canAdmitLoopCycle(loop)).toBe(false);
  expect(c.canClaimLoopCycleNow(loop)).toBe(false);
});

async function sleepingFixture() {
  const f = fixture(); const c = f.coordinator();
  const first = f.submit("first cycle"); await c.tick(); const anchor = f.ledger.getIntake(first)!; const parent = anchor.requestId!;
  const key = loopConversationKey({ principal: U, provider: anchor.provider, connectionScope: anchor.connectionScope, conversationId: anchor.conversationId, ownerAccountId: anchor.agentOwnerId, agentId: anchor.agentId });
  const loop = f.loops.start({ conversationKey: key, agentId: anchor.agentId, goal: "watch project", source: { intake: anchor, request: { requestId: parent, userId: U } }, sessionKey: "loop-session", requestId: parent, now: 1 });
  f.loops.wait(loop.loopId, loop.generation, { wakeAt: 60_000, checkpoint: "checkpoint", summary: "waiting" }, 2);
  f.loops.settle(loop.loopId, loop.generation, parent, 3); f.states.set(parent, "completed"); await c.tick();
  return { f, c, loop: f.loops.get(loop.loopId)! };
}

test("sleeping Loop retains image-bearing related input without consuming its text-only projection", async () => {
  const { f, c, loop } = await sleepingFixture(); f.setRoute("mixed");
  const image = { mime: "image/png", filename: "pic.png", dataBase64: "AQID" };
  const next = f.submit("related picture and independent work", { images: [image] }); await c.tick();
  expect(f.receipt(next)).toMatchObject({ disposition: null, admittedRequestId: null, payload: { images: [image] } });
  expect(f.loops.pendingSteering(loop.loopId)).toEqual([]);
  expect(f.admitted).toHaveLength(1);
  expect(f.steps.some(step => step.kind === "channel.followup_images_pending")).toBe(true);
  expect(f.ledger.listDeliveries({ intakeId: next }).some(delivery => delivery.dedupeKey === "followup:images_pending" && delivery.targetKind === "conversation")).toBe(true);
  expect(c.canClaimLoopCycleNow(f.loops.get(loop.loopId)!)).toBe(false);
});

test("sleeping Loop compare-and-set refusal leaves its source pending and never marks it consumed", async () => {
  const { f, c, loop } = await sleepingFixture(); f.setRoute("steer");
  const append = f.loops.steerAndWakeExact.bind(f.loops);
  f.loops.steerAndWakeExact = (id, revision, messageId, text, now) => {
    f.loops.control(id, revision, "wake", now); // Another host changes the revision between recheck and append.
    return append(id, revision, messageId, text, now);
  };
  const next = f.submit("related correction"); await c.tick();
  expect(f.receipt(next)).toMatchObject({ disposition: null, admittedRequestId: null });
  expect(f.loops.pendingSteering(loop.loopId)).toEqual([]);
  expect(f.admitted).toHaveLength(1);
});

test("pre-ingress retry retains target and retries the same source when Runtime becomes ready", async () => {
  const f = fixture(); const c = f.coordinator(); const first = f.submit("first work"); await c.tick();
  const parent = f.ledger.getIntake(first)!.requestId!; f.setRoute("retry"); const next = f.submit("correction while preparing"); await c.tick();
  const id = f.receipt(next)!.id;
  expect(f.receipt(next)).toMatchObject({ deliveryState: "received", targetRequestId: parent, admittedRequestId: null });
  f.setRoute("steer"); await c.tick();
  expect(f.dispatches.map(dispatch => dispatch.followup.id)).toEqual([id, id]);
  expect(f.receipt(next)?.disposition).toBe("steer"); expect(f.admitted).toHaveLength(1);
});

test("an already admitted child reconciles completion after its execution permission is revoked", async () => {
  const f = fixture(); const c = f.coordinator(); const first = f.submit("first work"); await c.tick();
  const parent = f.ledger.getIntake(first)!.requestId!; f.setRoute("todo"); const next = f.submit("next work"); await c.tick();
  f.states.set(parent, "completed"); await c.tick(); const child = f.receipt(next)!.admittedRequestId!;
  expect(child).toBe(f.ledger.getIntake(next)!.requestId!);
  f.setAllowed(false); f.states.set(child, "completed"); await c.tick();
  expect(f.receipt(next)?.completedAt).not.toBeNull(); expect(f.followups.lanes()).toEqual([]);
});

test("retained mixed classification survives a crash between Loop append and host receipt settlement", async () => {
  const { f, c, loop } = await sleepingFixture(); f.setRoute("mixed");
  const settle = f.followups.routeRetained.bind(f.followups); let failOnce = true;
  f.followups.routeRetained = (...args) => { if (failOnce) { failOnce = false; throw new Error("host stopped after Loop commit"); } return settle(...args); };
  const next = f.submit("related correction plus independent work"); await c.tick();
  expect(f.loops.pendingSteering(loop.loopId)).toHaveLength(1);
  f.setRoute("steer"); await c.tick();
  expect(f.receipt(next)?.disposition).toBe("mixed");
  expect(f.receipt(next)?.todoText).toBe("independent work");
  expect(f.admitted).toHaveLength(2);
});

test("a known pre-admission refusal releases its reservation and rejects the source visibly", async () => {
  const f = fixture(); const c = f.coordinator(); const first = f.submit("first work"); await c.tick();
  const parent = f.ledger.getIntake(first)!.requestId!; f.setRoute("todo"); const next = f.submit("queued work"); await c.tick();
  let checks = 0; const admission = f.ports.admission;
  f.ports.admission = async context => {
    if (context.intake.intakeId === next && ++checks >= 2) return { allowed: false, reason: "sender_not_allowed" };
    return await admission(context);
  };
  f.states.set(parent, "completed"); await c.tick(); await c.tick();
  expect(f.admitted).toHaveLength(1);
  expect(f.receipt(next)?.admittedRequestId).toBeNull();
  expect(f.ledger.getIntake(next)).toMatchObject({ outcome: "rejected", reason: "followup_source_changed" });
  expect(f.followups.lanes()).toEqual([]);
});

test("a retained exact-append revision conflict retries the pinned mixed route without another classification", async () => {
  const { f, c, loop } = await sleepingFixture(); f.setRoute("mixed");
  const append = f.loops.steerAndWakeExact.bind(f.loops); let raceOnce = true;
  f.loops.steerAndWakeExact = (id, revision, messageId, text, now) => {
    if (raceOnce) { raceOnce = false; f.loops.control(id, revision, "wake", now); }
    return append(id, revision, messageId, text, now);
  };
  const next = f.submit("related plus independent work"); await c.tick();
  expect(f.receipt(next)?.disposition).toBeNull();
  f.setRoute("steer"); await c.tick(); await c.tick();
  expect(f.receipt(next)?.disposition).toBe("mixed"); expect(f.admitted).toHaveLength(2);
  expect(f.loops.pendingSteering(loop.loopId).map(item => item.text)).toEqual(["refine current work"]);
  expect(f.dispatches).toHaveLength(1);
});

for (const acknowledgement of [null, "timeout"] as const) test(`cancelled parent with ${acknowledgement ?? "accepted"} unread input releases it only after a positive unconsumed receipt`, async () => {
  const f = fixture(); const c = f.coordinator(); const first = f.submit("first work"); await c.tick();
  const parent = f.ledger.getIntake(first)!.requestId!;
  const image = { mime: "image/png", filename: "original.png", dataBase64: "AQID" };
  f.setRoute(acknowledgement); const next = f.submit("  original unread work  ", { images: [image] }); await c.tick();
  const original = f.receipt(next)!;
  expect(original).toMatchObject({ deliveryState: "sent", targetRequestId: parent, disposition: null, admittedRequestId: null });
  expect(f.admitted).toHaveLength(1);
  f.setRoute("unconsumed"); f.submit("取消"); await c.tick();
  const claimed = f.receipt(next)!;
  expect(f.states.get(parent)).toBe("cancelled");
  expect(f.admitted).toHaveLength(2);
  expect(claimed).toMatchObject({ id: original.id, deliveryState: "received", targetRequestId: null, disposition: null,
    payload: { text: "  original unread work  ", images: [image] } });
  expect(f.admitted[1]?.input).toMatchObject({ requestId: claimed.admittedRequestId, input: "  original unread work  ", images: [image], source: { messageId: "message-2" } });
  expect(f.followups.requeueUnconsumed(original.id, parent).admittedRequestId).toBe(claimed.admittedRequestId);
  expect(f.followups.receive({ laneKey: original.laneKey, sourceId: original.sourceId, intakeId: original.intakeId,
    targetRequestId: original.originalTargetRequestId, payload: original.payload }).admittedRequestId).toBe(claimed.admittedRequestId);
  await c.tick(); await c.tick();
  expect(f.admitted).toHaveLength(2);
});
