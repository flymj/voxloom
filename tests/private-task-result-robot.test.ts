import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { deliveryPlanWithRobot } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ROBOT_AMBIGUOUS_LINE, ROBOT_SKIPPED_TAINTED_LINE, ROBOT_UNKNOWN_LINE } from "../src/accounts/personal-tools/channel-messages.ts";
import { createChannelDeliverySend, createRobotAnnouncementSend, PrivateTaskDeliveryPump } from "../src/dispatch/private-task-delivery.ts";
import { decideResultRobot } from "../src/dispatch/private-task-intake.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) { try { close(); } catch { /* closed */ } }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const tmp = (): string => { const r = mkdtempSync(join(tmpdir(), "result-robot-")); roots.push(r); return r; };
const OWNER = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const REQ = "33333333-3333-4333-8333-333333333333";

const bound = (id: string, name: string, aliases: string[] = []) => ({ binding: { bindingId: `b-${id}` }, robot: { robotId: id, displayName: name, aliases } });

describe("intent at ingress", () => {
  const one = [bound("r1", "运维群")];
  const two = [bound("r1", "运维群"), bound("r2", "财务群")];
  test("push verb with exactly one active binding picks it", () => {
    expect(decideResultRobot("做完后推送到群里", one)).toEqual({ resultRobot: { robotId: "r1", bindingId: "b-r1" }, resultRobotNote: null });
  });
  test("a robot named among several is chosen", () => {
    expect(decideResultRobot("结果发到财务群", two).resultRobot).toEqual({ robotId: "r2", bindingId: "b-r2" });
  });
  test("push verb with several robots is ambiguous", () => {
    expect(decideResultRobot("做完后推送到群里", two)).toEqual({ resultRobot: null, resultRobotNote: "robot_ambiguous" });
  });
  test("push intent without any active robot is unknown", () => {
    expect(decideResultRobot("做完后推送到群里", [])).toEqual({ resultRobot: null, resultRobotNote: "robot_unknown" });
  });
  test("no push words, no note", () => {
    expect(decideResultRobot("帮我整理一下今天的邮件", two)).toEqual({ resultRobot: null, resultRobotNote: null });
    expect(decideResultRobot("帮我整理一下今天的邮件", [])).toEqual({ resultRobot: null, resultRobotNote: null });
  });
});

function ledgerOf(root: string) {
  const ledger = ChannelTaskLedger.open(root, { now: () => 1_000 }); closers.push(() => ledger.close());
  return ledger;
}
const base = (over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput => ({
  provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cid",
  conversationKind: "direct", messageId: "m-1", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s1", displayName: "Ada" },
  agentOwnerId: OWNER, agentId: "assistant", agentRevision: 1, text: "hello", ...over,
});

describe("ledger v3", () => {
  test("migrates a v2 ledger and keeps old rows readable", () => {
    const root = tmp();
    const first = ledgerOf(root);
    const id = first.submitIntake(base()).intakeId;
    first.close();
    const path = join(root, "control", "channel-tasks.sqlite");
    const db = new Database(path);
    db.exec("DROP TABLE stream_record");
    if ((db.query("PRAGMA table_info(intake)").all() as Array<{ name: string }>).some(column => column.name === "ingress_isolated")) {
      db.exec("ALTER TABLE intake DROP COLUMN ingress_isolated");
    }
    for (const c of ["result_robot_id", "result_robot_binding_id", "result_robot_note"]) db.exec(`ALTER TABLE intake DROP COLUMN ${c}`);
    db.exec("PRAGMA user_version=2"); db.close();
    const again = ledgerOf(root);
    expect(again.getIntake(id)).toMatchObject({ resultRobot: null, resultRobotNote: null });
    const robot = again.submitIntake(base({ messageId: "m-2", resultRobot: { robotId: "r1", bindingId: "b1" } })).intakeId;
    expect(again.getIntake(robot)?.resultRobot).toEqual({ robotId: "r1", bindingId: "b1" });
  });
  test("a redelivery with different robot fields keeps the first write", () => {
    const ledger = ledgerOf(tmp());
    const a = ledger.submitIntake(base({ resultRobot: { robotId: "r1", bindingId: "b1" } }));
    const b = ledger.submitIntake(base({ resultRobotNote: "robot_unknown" }));
    expect(b).toEqual({ intakeId: a.intakeId, created: false });
    expect(ledger.getIntake(a.intakeId)).toMatchObject({ resultRobot: { robotId: "r1", bindingId: "b1" }, resultRobotNote: null });
  });
  test("a robot and a note together are invalid", () => {
    expect(() => ledgerOf(tmp()).submitIntake(base({ resultRobot: { robotId: "r1", bindingId: "b1" }, resultRobotNote: "robot_unknown" }))).toThrow();
  });
});

describe("delivery plan with a result robot", () => {
  const content = { text: "RESULT", safeText: "SAFE" };
  const robot = { robotId: "r1", note: null };
  test("untainted: initiator copy as before plus one public robot delivery, queued first when reversed", () => {
    const { plans, robot: decision } = deliveryPlanWithRobot({ conversationKind: "direct", kind: "result", tainted: false, recipientAddressable: true, content, robot });
    expect(decision).toBe("queued");
    expect(plans.map(p => [p.targetKind, p.audience, p.dedupeSuffix, p.text])).toEqual([["direct", "initiator", "", "RESULT"], ["robot", "public", ":robot", "RESULT"]]);
    expect(plans[1]!.robotId).toBe("r1");
  });
  test("tainted: no robot delivery; only the initiator text carries the line, never the group status", () => {
    const { plans, robot: decision } = deliveryPlanWithRobot({ conversationKind: "group", kind: "result", tainted: true, recipientAddressable: true, content, robot });
    expect(decision).toBe("skipped_tainted");
    expect(plans.some(p => p.targetKind === "robot")).toBe(false);
    expect(plans.find(p => p.audience === "initiator")!.text).toBe(`RESULT\n\n${ROBOT_SKIPPED_TAINTED_LINE}`);
    expect(plans.find(p => p.audience === "conversation")!.text).toBe("SAFE");
  });
  test("note lines go to the initiator copy; a group never gets the taint line", () => {
    const direct = deliveryPlanWithRobot({ conversationKind: "direct", kind: "result", tainted: false, recipientAddressable: true, content, robot: { robotId: null, note: "robot_ambiguous" } });
    expect(direct.plans[0]!.text).toBe(`RESULT\n\n${ROBOT_AMBIGUOUS_LINE}`);
    expect(direct.robot).toBe("none");
    const taintedGroup = deliveryPlanWithRobot({ conversationKind: "group", kind: "result", tainted: true, recipientAddressable: true, content, robot: { robotId: null, note: "robot_unknown" } });
    expect(taintedGroup.plans.find(p => p.audience === "conversation")!.text).toBe("SAFE");
    expect(taintedGroup.plans.find(p => p.audience === "initiator")!.text).toBe(`RESULT\n\n${ROBOT_UNKNOWN_LINE}`);
  });
  test("non-result kinds never get a robot", () => {
    expect(deliveryPlanWithRobot({ conversationKind: "direct", kind: "failure", tainted: false, recipientAddressable: true, content, robot }).plans).toHaveLength(1);
  });
});

function pumpFixture(over: { reject?: boolean } = {}) {
  const root = tmp();
  const registry = Registry.open(join(root, "registry.sqlite")); closers.push(() => registry.close());
  const ledger = ledgerOf(join(root, "platform"));
  const robots = registry.notifyRobots();
  const agent = registry.createAgent({ displayName: "助手", modelId: "fixture:model" });
  const robot = robots.createRobot({ displayName: "运维群", securityMode: "sign", secretRef: `notify-robot:${crypto.randomUUID()}`, secretGeneration: 1, tokenFingerprint: robotTokenFingerprint(crypto.randomUUID()), ratePerMinute: 15 });
  const binding = robots.bind({ agentId: agent.agentId, robotId: robot.robotId });
  const intakeId = ledger.submitIntake(base({ agentId: agent.agentId, agentRevision: agent.revision, resultRobot: { robotId: robot.robotId, bindingId: binding.bindingId } })).intakeId;
  ledger.claimIntake("co", { limit: 5, staleAfterMs: 1 });
  ledger.settleIntake("co", intakeId, { outcome: "task", userId: USER, requestId: REQ });
  const scope = { userId: USER, agentOwnerId: OWNER, agentId: agent.agentId, connectionScope: "dingtalk:app:corp", conversationId: "cid" };
  const enqueue = (text = "构建完成") => ledger.enqueueDelivery({ intakeId, dedupeKey: "result:robot", kind: "result", audience: "public", targetKind: "robot", robotId: robot.robotId, text }).deliveryId;
  const channelSent: string[] = [];
  const send = createChannelDeliverySend({ send: async (_t, m) => { channelSent.push(JSON.stringify(m)); return {} as never; } }, createRobotAnnouncementSend({ registry, ...(over.reject ? { policyFor: () => ({ sanitize: () => { throw new Error("policy"); } }) as never } : {}) }));
  const pump = new PrivateTaskDeliveryPump({ ledger, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, owner: "serve", send, now: () => 5_000 });
  const state = (id: string) => ledger.listDeliveries({ intakeId }).find(d => d.deliveryId === id)!;
  return { registry, ledger, agent, robot, binding, intakeId, scope, enqueue, pump, send, state, channelSent };
}

describe("robot delivery in the pump", () => {
  test("goes through the announcements path once and never to a conversation", async () => {
    const f = pumpFixture();
    const id = f.enqueue();
    await f.pump.tick();
    expect(f.state(id)).toMatchObject({ state: "sent", errorCode: null });
    const list = f.registry.announcements().list();
    expect(list).toHaveLength(1);
    expect(list[0]!.targets[0]).toMatchObject({ kind: "robot", robotId: f.robot.robotId, bindingId: f.binding.bindingId });
    expect(f.channelSent).toEqual([]);
  });
  test("a retry after a crash does not create a second announcement", async () => {
    const f = pumpFixture();
    const id = f.enqueue();
    const intake = f.ledger.getIntake(f.intakeId)!;
    const delivery = { ...f.ledger.listDeliveries({ intakeId: f.intakeId })[0]!, text: "构建完成" };
    await f.send(delivery, intake);
    await f.send(delivery, intake); // the first attempt crashed before it was settled
    await f.pump.tick();
    expect(f.registry.announcements().list()).toHaveLength(1);
    expect(f.state(id).state).toBe("sent");
  });
  test("a binding disabled meanwhile fails robot_binding_inactive", async () => {
    const f = pumpFixture();
    const id = f.enqueue();
    f.registry.notifyRobots().unbind(f.binding.bindingId, f.binding.revision);
    await f.pump.tick();
    expect(f.state(id)).toMatchObject({ state: "failed", errorCode: "robot_binding_inactive" });
    expect(f.registry.announcements().list()).toHaveLength(0);
  });
  test("a session that became tainted after queueing never reaches the robot", async () => {
    const f = pumpFixture();
    const id = f.enqueue("个人数据摘要");
    f.ledger.markSessionTainted(f.ledger.openSession(f.scope).scopeKey, 1);
    await f.pump.tick();
    expect(f.state(id)).toMatchObject({ state: "failed", errorCode: "robot_session_tainted" });
    expect(f.registry.announcements().list()).toHaveLength(0);
  });
  test("an explicit publish:robot delivery is sent even for a tainted session, still cleaned; a normal one is not", async () => {
    const f = pumpFixture({ reject: true });
    f.ledger.markSessionTainted(f.ledger.openSession(f.scope).scopeKey, 1);
    const normal = f.enqueue("个人数据摘要");
    const published = f.ledger.enqueueDelivery({ intakeId: f.intakeId, dedupeKey: "publish:robot", kind: "result", audience: "public", targetKind: "robot", robotId: f.robot.robotId, text: "sk-live-0123456789abcdef" }).deliveryId;
    await f.pump.tick();
    await f.pump.tick();
    expect(f.state(normal)).toMatchObject({ state: "failed", errorCode: "robot_session_tainted" });
    // Not blocked by taint; the public-content cleaning still applies (the rejecting policy fixture proves it ran).
    expect(f.state(published)).toMatchObject({ state: "failed", errorCode: "robot_content_rejected" });
    const ok = pumpFixture();
    ok.ledger.markSessionTainted(ok.ledger.openSession(ok.scope).scopeKey, 1);
    const id = ok.ledger.enqueueDelivery({ intakeId: ok.intakeId, dedupeKey: "publish:robot", kind: "result", audience: "public", targetKind: "robot", robotId: ok.robot.robotId, text: "构建完成" }).deliveryId;
    await ok.pump.tick();
    expect(ok.state(id).state).toBe("sent");
    expect(ok.registry.announcements().list()).toHaveLength(1);
  });
  test("content the public policy rejects fails robot_content_rejected", async () => {
    const f = pumpFixture({ reject: true });
    const id = f.enqueue("sk-live-0123456789abcdef");
    await f.pump.tick();
    expect(f.state(id)).toMatchObject({ state: "failed", errorCode: "robot_content_rejected" });
    expect(f.registry.announcements().list()).toHaveLength(0);
  });
});
