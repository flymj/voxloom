import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinMonitorRunner } from "../src/accounts/personal-tools/digital-twin/monitor-runner.ts";
import { TwinDelivery } from "../src/accounts/personal-tools/digital-twin/delivery.ts";
import { buildTwinBatchInput } from "../src/accounts/personal-tools/digital-twin/batch-input.ts";
import { actEvaluator, ignoreEvaluator } from "./helpers/twin-monitor.ts";

const owner = "11111111-1111-4111-8111-111111111111";

function fixture(action: "owner" | "group" | "prompt" = "prompt") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-monitor-integration-")));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: 1 };
  const db = new Database(join(root, "control", "personal-tools.sqlite"));
  db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,'dws',1,1,1,'connected',?)")
    .run(owner, JSON.stringify(identity));
  const instances = control.twinInstances(() => true, () => true);
  const instance = instances.create(owner, { name: "Monitor", agentId: "agent", identity, defaultAliases: ["helper"] });
  const [candidate] = instances.saveCandidates(owner, instance.id, [{ conversationId: "room", name: "Release" }], 1_000);
  const [selected] = instances.selectGroups(owner, instance.id, [candidate!.id], 1_001);
  const group = instances.updateGroupRouting(owner, instance.id, selected!.id, 1, {
    enabled: true, hostExecutionAuthorized: true, instructions: "关注事故和发布", monitorEnabled: true, monitorAction: action,
  });
  const enabled = instances.update(owner, instance.id, 1, { enabled: true });
  const receipts = control.twinReceipts(() => 1);
  return { root, control, db, instances, instance: enabled, group, identity, receipts, close() { db.close(); control.close(); rmSync(root, { recursive: true, force: true }); } };
}

async function admit(f: ReturnType<typeof fixture>, event: { conversationId: string; messageId: string; senderId: string; text: string }) {
  const claim = f.receipts.claimBatch(owner, f.instance.id, Date.now() + 3_000);
  if (!claim) return null;
  const group = f.group, payload = buildTwinBatchInput(claim.records, [], { instructions: group.instructions, ...(claim.monitorAction ? { monitorAction: claim.monitorAction, evaluationId: claim.evaluationId } : {}) });
  const sourceTwin = { version: 2 as const, twinId: f.instance.id, identity: f.instance.identity, configRevision: f.instance.revision,
    groupId: group.id, groupRevision: group.revision, replyMode: group.replyMode, agentId: f.instance.agentId,
    scopeFingerprint: group.shareScope.fingerprint, batchMessageIds: claim.records.map(record => record.messageId),
    ...(claim.triggerReason ? { triggerReason: claim.triggerReason } : {}),
    ...(claim.monitorAction ? { monitorAction: claim.monitorAction, evaluationId: claim.evaluationId } : {}) };
  const request = f.control.admitRequest(owner, {
    agent: { ownerAccountId: owner, agentId: f.instance.agentId, revision: 1 },
    input: payload.input,
    idempotencyKey: claim.evaluationId ?? claim.token,
    policy: { revision: 1, catalogRevision: 1, actionIds: [] },
    source: { provider: "digital_twin", connectionScope: `twin:${createHash("sha256").update(JSON.stringify([f.instance.id, f.instance.identity])).digest("hex")}`, conversationId: event.conversationId, messageId: event.messageId },
  }, undefined, {
    allowEmptyPolicy: true,
    requester: { kind: "twin_member", organization_id: f.instance.identity.organizationId, subject_id: event.senderId },
    digitalTwin: sourceTwin,
    twinInstanceClaim: { token: claim.token, agentRevision: () => 1 },
  });
  return { claim, request, input: payload.input };
}

function delivery(f: ReturnType<typeof fixture>, admitted: NonNullable<Awaited<ReturnType<typeof admit>>>, resultText: string, ownerStatus?: "accepted" | "unknown" | "failed") {
  const acknowledgements: string[] = [], twin = admitted.request.source.digitalTwin!;
  const consumer = {
    recoverActive: () => f.receipts.active(owner, f.instance.id),
    result: async () => ({ status: "completed", text: resultText }),
    complete: async (_conversation: string, taskId: string, status: "completed" | "failed" | "cancelled") => { acknowledgements.push(status); f.receipts.complete(owner, f.instance.id, taskId); },
  };
  const delivery = new TwinDelivery(f.control.digitalTwins(), consumer, {
    snapshot: () => ({ ...twin, conversationId: admitted.request.source.conversationId, triggerMessageId: admitted.request.source.messageId, senderId: admitted.claim.record.senderId, agentRevision: 1 }),
    isCurrent: () => true,
    isResultCurrent: () => true,
  }, () => ({ send: async () => ({ status: "accepted" as const }) }), Date.now, () => ownerStatus ? { status: ownerStatus } : null);
  return { delivery, acknowledgements };
}

test("real monitor matrix covers ignore, owner, alias, group, and prompt silence", async () => {
  const ignored = fixture();
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "ignore", senderId: "member", text: "ordinary chat" };
    const routed = ignored.receipts.ingest(ignored.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(ignored.db, { evaluator: ignoreEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(ignored.identity, event, routed, "self"); await runner.drain(); await runner.stop();
    expect(ignored.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 0 });
    expect(ignored.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "ignored" });
  } finally { ignored.close(); }

  const ownerRun = fixture("owner");
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "owner-act", senderId: "member", text: "生产发布事故" };
    const routed = ownerRun.receipts.ingest(ownerRun.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(ownerRun.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(ownerRun.identity, event, routed, "self"); await runner.drain(); await runner.stop();
    const admitted = (await admit(ownerRun, event))!;
    expect(admitted.claim.triggerReason).toBe("content_monitor");
    expect(admitted.claim.records).toHaveLength(1);
    expect(admitted.input).toContain(ownerRun.group.instructions);
    expect(admitted.request.source.digitalTwin?.evaluationId).toBe(admitted.claim.evaluationId);
    const { delivery, acknowledgements } = deliveryFor(ownerRun, admitted, "发布摘要", "accepted");
    expect(await delivery.reconcileTask(admitted.request.requestId)).toBeNull();
    expect(acknowledgements).toEqual(["completed"]);
    expect(ownerRun.control.digitalTwins().deliveryForTask(admitted.request.requestId)).toBeNull();
    await delivery.drain();
  } finally { ownerRun.close(); }

  const aliasRun = fixture();
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "alias", senderId: "member", text: "@helper please answer" };
    const routed = aliasRun.receipts.ingest(aliasRun.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(aliasRun.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(aliasRun.identity, event, routed, "self"); await runner.drain(); await runner.stop();
    expect(aliasRun.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "skipped_triggered" });
    const admitted = (await admit(aliasRun, event))!;
    expect(admitted.claim.triggerReason).toBe("text_alias");
    expect(admitted.request.source.digitalTwin?.triggerReason).toBe("text_alias");
  } finally { aliasRun.close(); }

  const groupRun = fixture("group");
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "group-act", senderId: "member", text: "需要回归验证" };
    const routed = groupRun.receipts.ingest(groupRun.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(groupRun.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(groupRun.identity, event, routed, "self"); await runner.drain(); await runner.stop();
    const admitted = (await admit(groupRun, event))!;
    const { delivery } = deliveryFor(groupRun, admitted, "群回复");
    const draft = await delivery.reconcileTask(admitted.request.requestId);
    expect(draft?.status).toBe("awaiting_approval");
    await delivery.drain();
  } finally { groupRun.close(); }

  const promptRun = fixture("prompt");
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "prompt-silent", senderId: "member", text: "只需观察" };
    const routed = promptRun.receipts.ingest(promptRun.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(promptRun.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(promptRun.identity, event, routed, "self"); await runner.drain(); await runner.stop();
    const admitted = (await admit(promptRun, event))!;
    const { delivery } = deliveryFor(promptRun, admitted, "NO_REPLY");
    expect(await delivery.reconcileTask(admitted.request.requestId)).toBeNull();
    expect(promptRun.control.digitalTwins().deliveryForTask(admitted.request.requestId)).toBeNull();
    await delivery.drain();
  } finally { promptRun.close(); }
});

function deliveryFor(f: ReturnType<typeof fixture>, admitted: NonNullable<Awaited<ReturnType<typeof admit>>>, resultText: string, ownerStatus?: "accepted" | "unknown" | "failed") {
  return delivery(f, admitted, resultText, ownerStatus);
}

test("disable and prompt edits invalidate pending monitor work without another task", async () => {
  const f = fixture();
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "stale", senderId: "member", text: "发布事故" };
    const routed = f.receipts.ingest(f.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(f.identity, event, routed, "self");
    f.instances.updateGroupRouting(owner, f.instance.id, f.group.id, f.group.revision, { instructions: "新 prompt" });
    await runner.drain(); await runner.stop();
    expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "skipped_stale" });
    expect(await admit(f, event)).toBeNull();
  } finally { f.close(); }
});
