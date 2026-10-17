import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskCoordinator, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { decideChannelAdmission } from "../src/accounts/personal-tools/channel-admission.ts";
import { Registry } from "../src/storage/registry.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { BINDING_TTL_MS } from "../src/accounts/personal-tools/channel-coordinator.ts";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function fixture(auth = false) {
  const root = mkdtempSync(join(tmpdir(), "channel-registration-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite")); cleanup.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Helper", modelId: "fixture:model" });
  const clock = { t: null as number | null };
  const ledger = ChannelTaskLedger.open(root, { now: () => clock.t ?? Date.now() }); cleanup.push(() => ledger.close());
  let guestCalls = 0, bound = false, admitted = 0;
  const input: SubmitIntakeInput = { provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "bot-a", installationId: "installation-a",
    conversationId: "group-a", conversationKind: "group", messageId: "message-a", agentOwnerId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId,
    agentRevision: agent.revision, text: "question", ingressRobotCode: "robot-a", sender: { clientId: "app-a", corpId: "corp-a", subjectKind: "staff", subjectId: "staff-a", displayName: "Ada" } };
  const ports = { ledger, resolveSender: () => bound ? { userId: PLATFORM_OWNER_ACCOUNT_ID } : null,
    admission: () => ({ allowed: true as const }), loadAgent: () => registry.getAgent(agent.agentId), policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    tasks: { admitChannelTask: async () => { admitted++; throw new Error("test stops authenticated admission"); } },
    guestAnswer: async (input: Parameters<NonNullable<ChannelTaskCoordinatorPorts["guestAnswer"]>>[0]) => { if (bound) expect(input.senderContext).toEqual({ bound: true, taskDenialReason: "sender_not_allowed" }); guestCalls++; return { answer: "知识库答案", authenticationRequired: auth }; },
    consoleOrigin: "https://voxloom.example", owner: "coordinator-a", now: () => clock.t ?? Date.now(),
  } as unknown as ChannelTaskCoordinatorPorts;
  const coordinator = () => new ChannelTaskCoordinator(ports);
  const submit = (over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({ ...input, ...over }).intakeId;
  const claim = () => ledger.claimDeliveries("serve", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 100 });
  const sessionCount = () => {
    const db = new Database(join(root, "control", "channel-tasks.sqlite"), { readonly: true });
    try { return (db.query("SELECT COUNT(*) AS count FROM sessions").get() as { count: number }).count; } finally { db.close(); }
  };
  const defaultAllowlist = () => {
    ports.admission = ({ userId, intake }) => decideChannelAdmission({ userId, intake,
      settings: { channelTaskAccess: "allowlist", channelTaskUsers: [], localExecution: "allowed" },
      consoleIsolated: false, isolation: { dedicated: false, live: false, boundaryVerified: false }, approved: false });
  };
  return { clock, ledger, ports, input, coordinator, submit, claim, sessionCount, defaultAllowlist, counts: () => ({ guestCalls, admitted }), bind: () => { bound = true; } };
}
test("unbound knowledge Q&A completes without parking, personal task admission or registration notices", async () => {
  const f = fixture(); const id = f.submit(); await f.coordinator().tick();
  expect(f.counts()).toEqual({ guestCalls: 1, admitted: 0 });
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "reply", userId: null, requestId: null, expiresAt: null });
  expect(f.claim().map(d => ({ text: d.text, key: d.dedupeKey, target: d.targetKind }))).toEqual([{ text: "知识库答案", key: "guest_answer", target: "conversation" }]);
});
test("bound sender denied by default task allowlist can still receive bounded knowledge Q&A without a task or session", async () => {
  const f = fixture(); f.bind(); f.defaultAllowlist(); const id = f.submit(); await f.coordinator().tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "reply", reason: "guest_answer", userId: null, requestId: null, expiresAt: null });
  expect(f.claim().map(d => ({ text: d.text, key: d.dedupeKey, target: d.targetKind }))).toEqual([{ text: "知识库答案", key: "guest_answer", target: "conversation" }]);
  expect(f.sessionCount()).toBe(0);
  expect(f.counts()).toEqual({ guestCalls: 1, admitted: 0 });
});
test("bound sender denied by default task allowlist still cannot execute or receive registration help", async () => {
  const f = fixture(true); f.bind(); f.defaultAllowlist(); const id = f.submit(); await f.coordinator().tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "sender_not_allowed", userId: null, requestId: null, expiresAt: null });
  expect(f.claim().map(d => ({ key: d.dedupeKey, target: d.targetKind }))).toEqual([{ key: "rejected", target: "conversation" }]);
  expect(f.sessionCount()).toBe(0);
  expect(f.counts()).toEqual({ guestCalls: 1, admitted: 0 });
});
test("auth operation parks and only queues private help to exact original sender, keeping mixed Q&A", async () => {
  const f = fixture(true); const id = f.submit(); const c = f.coordinator(); await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", userId: null, requestId: null });
  const batch = f.claim(); const first = batch.find(d => d.dedupeKey === "guest_answer")!; expect(first.text).toBe("知识库答案");
  f.ledger.settleDelivery("serve", first.deliveryId, { status: "sent" });
  const dm = batch.find(d => d.dedupeKey === "onboarding:private")!;
  expect(dm).toMatchObject({ dedupeKey: "onboarding:private", targetKind: "direct", audience: "initiator", connectionId: "bot-a", recipient: { subjectKind: "staff", subjectId: "staff-a" } });
  expect(dm.text).toContain("我的账号"); expect(dm.text).toContain("GitHub");
  await c.tick(); expect(f.ledger.listDeliveries({ intakeId: id }).some(d => d.dedupeKey === "onboarding:receipt")).toBe(false);
  f.ledger.settleDelivery("serve", dm.deliveryId, { status: "sent" });
  await f.coordinator().tick();
  const receipt = f.claim()[0]!; expect(receipt.text).toBe("@Ada 这件事需要用你自己的身份来做。我已经私聊你了，请在私聊里完成后我会继续处理这条请求（30 分钟内有效）。"); expect(receipt.targetKind).toBe("conversation");
  f.ledger.settleDelivery("serve", receipt.deliveryId, { status: "sent" });
  await f.coordinator().tick(); expect(f.claim()).toHaveLength(0); expect(f.counts()).toEqual({ guestCalls: 1, admitted: 0 });
});
test("failed private help never claims delivery and exposes no provider error text", async () => {
  const f = fixture(true); const id = f.submit(); await f.coordinator().tick();
  const batch = f.claim(); const answer = batch.find(d => d.dedupeKey === "guest_answer")!; f.ledger.settleDelivery("serve", answer.deliveryId, { status: "sent" });
  const dm = batch.find(d => d.dedupeKey === "onboarding:private")!; f.ledger.settleDelivery("serve", dm.deliveryId, { status: "failed", errorCode: "send_failed" });
  await f.coordinator().tick(); const receipt = f.claim()[0]!;
  expect(receipt.text).not.toContain("已经私聊你了"); expect(receipt.text).not.toContain("send_failed"); expect(receipt.text).not.toContain("https://");
  expect(receipt.text).toBe("@Ada 这件事需要用你自己的身份来做。请主动私聊我（点我的头像），我会在私聊里引导你完成；完成后这条请求会在 30 分钟内自动继续。");
  expect(f.ledger.listDeliveries({ intakeId: id }).filter(d => d.dedupeKey === "onboarding:receipt")).toHaveLength(1);
});
test("unaddressable or incomplete identity gets safe conversation fallback, never a guessed private recipient", async () => {
  for (const sender of [{ subjectKind: "open" as const }, { corpId: "" }]) {
    const f = fixture(true); f.submit({ sender: { ...f.input.sender, ...sender } }); await f.coordinator().tick();
    const rows = f.ledger.listIntake({ limit: 1 }).flatMap(i => f.ledger.listDeliveries({ intakeId: i.intakeId }));
    expect(rows.some(d => d.targetKind === "direct")).toBe(false);
    expect(rows.some(d => d.dedupeKey === "onboarding:receipt")).toBe(true);
  }
});
test("redelivery and restarted coordinator cannot repeat guest completion or private help", async () => {
  const f = fixture(true); const id = f.submit(); await f.coordinator().tick();
  expect(f.submit()).toBe(id); await f.coordinator().tick();
  expect(f.counts().guestCalls).toBe(1);
  expect(f.ledger.listDeliveries({ intakeId: id }).filter(d => d.dedupeKey === "onboarding:private")).toHaveLength(1);
});
test("guest outcome and its deliveries commit atomically, so a failed write leaves no partial answer or guide", () => {
  const f = fixture(); const id = f.submit(); f.ledger.claimIntake("owner", { limit: 1, staleAfterMs: 60000 });
  expect(() => f.ledger.settleIntakeWithDeliveries("owner", id, { outcome: "pending_binding", expiresAt: Date.now() + 10000 }, [
    { dedupeKey: "guest_answer", kind: "result", audience: "conversation", text: "answer" },
    { dedupeKey: "onboarding:private", kind: "notice", audience: "initiator", targetKind: "direct", text: "" },
  ])).toThrow();
  expect(f.ledger.getIntake(id)).toMatchObject({ state: "claimed", outcome: null });
  expect(f.ledger.listDeliveries({ intakeId: id })).toHaveLength(0);
  f.ledger.settleIntakeWithDeliveries("owner", id, { outcome: "reply", reason: "guest_answer" }, [
    { dedupeKey: "guest_answer", kind: "result", audience: "conversation", text: "answer" },
  ]);
  expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "reply" });
  expect(f.ledger.listDeliveries({ intakeId: id })).toHaveLength(1);
});

for (const bound of [false, true]) {
  test(`guest failure remains a failure for ${bound ? "bound" : "unbound"} senders`, async () => {
    const f = fixture();
    if (bound) { f.bind(); f.defaultAllowlist(); }
    f.ports.guestAnswer = async () => ({ answer: "模型服务暂时不可用，请稍后重试。", authenticationRequired: false, failureReason: "completion_unavailable" });
    const id = f.submit(); await f.coordinator().tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "completion_unavailable" });
    expect(f.claim()).toMatchObject([{ kind: "failure", text: "模型服务暂时不可用，请稍后重试。" }]);
    expect(f.sessionCount()).toBe(0);
  });
}
// R2: a trusted DingTalk staff identity is an account, so the guest/park/guide path is not reached for it.
test("R2 unregistered staff in a group is provisioned: no guest answer, no park, no guide, the task is admitted", async () => {
  const f = fixture(true); let provisioned = 0;
  f.ports.provisionDingTalkAccount = () => { provisioned++; return { userId: PLATFORM_OWNER_ACCOUNT_ID, outcome: "created" as const }; };
  const id = f.submit(); await f.coordinator().tick();
  expect(provisioned).toBe(1);
  expect(f.counts()).toEqual({ guestCalls: 0, admitted: 1 });
  expect(f.ledger.getIntake(id)).toMatchObject({ expiresAt: null });
  expect(f.ledger.getIntake(id)?.outcome).not.toBe("pending_binding");
  const keys = f.claim().map(d => d.dedupeKey);
  expect(keys).not.toContain("onboarding:private"); expect(keys).not.toContain("onboarding:receipt"); expect(keys).not.toContain("onboarding:welcome");
});
test("R2 open subjects keep the guest answer and the registration guide", async () => {
  const f = fixture(true); let provisioned = 0;
  f.ports.provisionDingTalkAccount = () => { provisioned++; return { userId: PLATFORM_OWNER_ACCOUNT_ID, outcome: "created" as const }; };
  const id = f.submit({ sender: { ...f.input.sender, subjectKind: "open", subjectId: "open-a" } }); await f.coordinator().tick();
  expect(provisioned).toBe(0);
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
  expect(f.counts()).toEqual({ guestCalls: 1, admitted: 0 });
  expect(f.ledger.listDeliveries({ intakeId: id }).map(d => d.dedupeKey).sort()).toEqual(["guest_answer", "onboarding:receipt"]);
});
test("R2 disabled provisioning leaves today's guide path untouched", async () => {
  const f = fixture(true);
  f.ports.provisionDingTalkAccount = () => ({ refused: "disabled" as const });
  const id = f.submit(); await f.coordinator().tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
  expect(f.ledger.listDeliveries({ intakeId: id }).map(d => d.dedupeKey).sort()).toEqual(["guest_answer", "onboarding:private"]);
});

// R3 / O6: park, resume, expire and help_sent events; new dedupe keys; the resume predicate hook.
/** Conversation deliveries are ordered per intake: settle the guest answer so later notices become claimable. */
const settleAnswer = (f: ReturnType<typeof fixture>) => { for (const d of f.claim()) if (d.dedupeKey === "guest_answer") f.ledger.settleDelivery("serve", d.deliveryId, { status: "sent" }); };
const settleAnswerOf = (f: ReturnType<typeof fixture>, batch: Array<{ dedupeKey: string; deliveryId: string }>) => { for (const d of batch) if (d.dedupeKey === "guest_answer") f.ledger.settleDelivery("serve", d.deliveryId, { status: "sent" }); };
const onboardingSteps = (f: ReturnType<typeof fixture>, id: string) => {
  const correlation = f.ledger.getIntake(id)!.correlationId;
  try { return new PersonalTraceStore(f.ledger.root, { readonly: true }).readFrom({ ownerKind: "installation", ownerId: "installation-a", fileId: correlation }).steps.filter(s => s.kind.startsWith("onboarding.")); }
  catch { return []; }
};
test("R3 the park TTL is 30 minutes", () => { expect(BINDING_TTL_MS).toBe(30 * 60_000); });
test("R3 onboarding.parked is traced once with reason and expiry, and the intake records parked_at / park_reason", async () => {
  const f = fixture(true); f.clock.t = 7_000_000;
  const id = f.submit(); const c = f.coordinator(); await c.tick();
  const view = f.ledger.getIntake(id)!;
  expect(view).toMatchObject({ outcome: "pending_binding", parkReason: "unregistered", resumeCount: 0, expiresAt: 7_000_000 + 30 * 60_000 });
  expect(view.parkedAt).not.toBeNull();
  f.clock.t! += 60_000; await c.tick(); await c.tick();
  const parked = onboardingSteps(f, id).filter(s => s.kind === "onboarding.parked");
  expect(parked).toHaveLength(1);
  expect(parked[0]!.detail).toEqual({ intake_id: id, correlation_id: view.correlationId, reason: "unregistered", expires_at: f.clock.t! - 60_000 + 30 * 60_000 });
});
test("R3 onboarding.resumed carries waited_ms and resume_count; an unbound tick neither resumes nor counts", async () => {
  const f = fixture(true); f.clock.t = 7_000_000;
  const id = f.submit(); const c = f.coordinator(); await c.tick();
  const parkedAt = f.ledger.getIntake(id)!.parkedAt!;
  f.clock.t! += 5 * 60_000; await c.tick(); await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", resumeCount: 0 });
  expect(onboardingSteps(f, id).some(s => s.kind === "onboarding.resumed")).toBe(false);
  f.bind(); f.clock.t! += 60_000; await c.tick();
  const resumed = onboardingSteps(f, id).filter(s => s.kind === "onboarding.resumed");
  expect(resumed).toHaveLength(1);
  expect(resumed[0]!.detail).toEqual({ intake_id: id, waited_ms: f.clock.t! - parkedAt, resume_count: 1 });
  expect(f.counts().admitted).toBe(1);
});
test("R3 parkedIntakeReady replaces the resolveSender check when present (R4 hook)", async () => {
  const f = fixture(true); f.clock.t = 7_000_000;
  const id = f.submit(); const c = f.coordinator(); await c.tick();
  f.bind();
  let ready = false; const seen: string[] = [];
  f.ports.parkedIntakeReady = (intake) => { seen.push(intake.intakeId); return ready; };
  f.clock.t! += 1000; await c.tick();
  expect(seen).toEqual([id]);
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", resumeCount: 0 });
  expect(f.counts().admitted).toBe(0);
  ready = true; f.clock.t! += 1000; await c.tick();
  expect(f.counts().admitted).toBe(1);
  expect(f.ledger.getIntake(id)!.resumeCount).toBe(1);
});
test("R3 parkedIntakeReady true cannot resume a sender nobody resolves, and a throwing hook keeps the row parked", async () => {
  const f = fixture(true); const id = f.submit(); const c = f.coordinator(); await c.tick();
  f.ports.parkedIntakeReady = () => true; await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", resumeCount: 0 });
  f.bind(); f.ports.parkedIntakeReady = () => { throw new Error("boom"); }; await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", resumeCount: 0 });
  expect(f.counts().admitted).toBe(0);
});
test("R3 onboarding.expired carries waited_ms and the notice is the 30-minute text", async () => {
  const f = fixture(true); f.clock.t = 7_000_000;
  const id = f.submit(); const c = f.coordinator(); await c.tick();
  const parkedAt = f.ledger.getIntake(id)!.parkedAt!;
  f.clock.t = f.ledger.getIntake(id)!.expiresAt! + 1; await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "binding_expired" });
  const expired = onboardingSteps(f, id).filter(s => s.kind === "onboarding.expired");
  expect(expired).toHaveLength(1);
  expect(expired[0]!.detail).toEqual({ intake_id: id, waited_ms: f.clock.t! - parkedAt });
  settleAnswer(f);
  expect(f.claim().find(d => d.dedupeKey === "binding_expired")!.text).toBe("这条请求已作废：30 分钟内没有完成所需的步骤。完成后请重新 @ 我。");
});
test("R3 onboarding.help_sent: private guide, then the group receipt, each with its delivery id and outcome", async () => {
  const f = fixture(true); const id = f.submit(); const c = f.coordinator(); await c.tick();
  const batch = f.claim(); settleAnswerOf(f, batch);
  const dm = batch.find(d => d.dedupeKey === "onboarding:private")!;
  f.ledger.settleDelivery("serve", dm.deliveryId, { status: "sent" });
  await c.tick();
  const receipt = f.claim().find(d => d.dedupeKey === "onboarding:receipt")!;
  f.ledger.settleDelivery("serve", receipt.deliveryId, { status: "sent" });
  await c.tick();
  const sent = onboardingSteps(f, id).filter(s => s.kind === "onboarding.help_sent").map(s => s.detail);
  expect(sent).toEqual([
    { kind: "private", delivery_id: dm.deliveryId, outcome: "delivered" },
    { kind: "receipt", delivery_id: receipt.deliveryId, outcome: "delivered" },
  ]);
});
test("R3 onboarding.help_sent outcomes: failed private, failed receipt, and no_address when no private attempt existed", async () => {
  const f = fixture(true); const id = f.submit(); const c = f.coordinator(); await c.tick();
  const batch = f.claim(); settleAnswerOf(f, batch);
  const dm = batch.find(d => d.dedupeKey === "onboarding:private")!;
  f.ledger.settleDelivery("serve", dm.deliveryId, { status: "failed", errorCode: "dingtalk_oto_not_allowed" });
  await c.tick();
  const receipt = f.claim().find(d => d.dedupeKey === "onboarding:receipt")!;
  f.ledger.settleDelivery("serve", receipt.deliveryId, { status: "failed", errorCode: "send_failed" });
  await c.tick();
  expect(onboardingSteps(f, id).filter(s => s.kind === "onboarding.help_sent").map(s => s.detail)).toEqual([
    { kind: "private", delivery_id: dm.deliveryId, outcome: "failed" },
    { kind: "receipt", delivery_id: receipt.deliveryId, outcome: "failed" },
  ]);
  const g = fixture(true); const open = g.submit({ sender: { ...g.input.sender, subjectKind: "open", subjectId: "open-a" } }); const gc = g.coordinator(); await gc.tick();
  settleAnswer(g); const only = g.claim().find(d => d.dedupeKey === "onboarding:receipt")!;
  expect(only.text).toStartWith("@Ada 这件事需要用你自己的身份来做。请主动私聊我");
  g.ledger.settleDelivery("serve", only.deliveryId, { status: "sent" }); await gc.tick();
  expect(onboardingSteps(g, open).filter(s => s.kind === "onboarding.help_sent").map(s => s.detail)).toEqual([{ kind: "receipt", delivery_id: only.deliveryId, outcome: "no_address" }]);
});
test("R3 rows written before R3 keep their registration_help:* keys: still projected and still get a receipt", async () => {
  const f = fixture(true); const id = f.submit(); f.ledger.claimIntake("owner", { limit: 1, staleAfterMs: 60_000 });
  f.ledger.settleIntakeWithDeliveries("owner", id, { outcome: "pending_binding", expiresAt: Date.now() + 600_000 }, [
    { dedupeKey: "registration_help:private", kind: "notice", audience: "initiator", targetKind: "direct", text: "OLD GUIDE" },
  ]);
  const dm = f.claim().find(d => d.dedupeKey === "registration_help:private")!;
  f.ledger.settleDelivery("serve", dm.deliveryId, { status: "sent" });
  const c = f.coordinator(); await c.tick(); await c.tick();
  const rows = f.ledger.listDeliveries({ intakeId: id });
  expect(rows.filter(d => d.dedupeKey === "onboarding:receipt")).toHaveLength(1);
  expect(rows.filter(d => d.dedupeKey === "registration_help:receipt")).toHaveLength(0);
  expect(onboardingSteps(f, id).filter(s => s.kind === "onboarding.help_sent").map(s => s.detail)).toEqual([{ kind: "private", delivery_id: dm.deliveryId, outcome: "delivered" }]);
});
test("R3 an old-key receipt already in the ledger suppresses a second receipt", async () => {
  const f = fixture(true); const id = f.submit(); f.ledger.claimIntake("owner", { limit: 1, staleAfterMs: 60_000 });
  f.ledger.settleIntakeWithDeliveries("owner", id, { outcome: "pending_binding", expiresAt: Date.now() + 600_000 }, [
    { dedupeKey: "registration_help:private", kind: "notice", audience: "initiator", targetKind: "direct", text: "OLD GUIDE" },
    { dedupeKey: "registration_help:receipt", kind: "notice", audience: "conversation", targetKind: "conversation", text: "OLD RECEIPT" },
  ]);
  for (const d of f.claim()) f.ledger.settleDelivery("serve", d.deliveryId, { status: "sent" });
  const c = f.coordinator(); await c.tick(); await c.tick();
  expect(f.ledger.listDeliveries({ intakeId: id }).filter(d => d.dedupeKey.endsWith(":receipt"))).toHaveLength(1);
});
test("R3 a shared (account-share) group intake is never parked, whoever the sender is", async () => {
  const f = fixture(true);
  const id = f.submit({ messageId: "shared-1", capabilitySource: { accountId: PLATFORM_OWNER_ACCOUNT_ID, pluginIds: ["p1"], bindingEpoch: 1 } });
  await f.coordinator().tick();
  const view = f.ledger.getIntake(id)!;
  expect(view.outcome).not.toBe("pending_binding");
  expect(view).toMatchObject({ parkedAt: null, parkReason: null, expiresAt: null });
});
