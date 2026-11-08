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
import { sharedPluginWorld, SOURCE } from "./helpers/shared-plugin-world.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";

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

async function admit(f: ReturnType<typeof fixture>, event: { conversationId: string; messageId: string; senderId: string; text: string }, existingClaim?: Awaited<ReturnType<typeof f.receipts.claimBatch>>) {
  const claim = existingClaim ?? f.receipts.claimBatch(owner, f.instance.id, Date.now() + 3_000);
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

test("PersonalToolsService admits alias and monitor claims with isolated trusted authority", async () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  try {
    const world = await sharedPluginWorld(cleanups), control = PersonalControlStore.open(world.root, { isUserEnabled: () => true });
    cleanups.push(() => control.close());
    const dws = control.accounts(SOURCE).find(account => account.provider === "dws")!;
    const identity = { ownerAccountId: SOURCE, organizationId: dws.identity!.organizationId!, subjectId: dws.identity!.subjectId, generation: dws.generation };
    const instances = control.twinInstances(() => true, () => true);
    const created = instances.create(SOURCE, { name: "Monitor", agentId: world.agent.agentId, identity, defaultAliases: ["helper"], additionalInstructions: "只总结可执行的发布动作" });
    const [candidate] = instances.saveCandidates(SOURCE, created.id, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = instances.selectGroups(SOURCE, created.id, [candidate!.id], 2);
    const group = instances.updateGroupRouting(SOURCE, created.id, selected!.id, 1, { enabled: true, hostExecutionAuthorized: true, instructions: "关注事故和发布", monitorEnabled: true, monitorAction: "owner" });
    const twin = instances.update(SOURCE, created.id, 1, { enabled: true });
    const receipts = control.twinReceipts(() => world.agent.revision);
    const alias = { type: "message" as const, conversationId: "room", messageId: "service-alias", senderId: "member", text: "@helper please answer" };
    const ordinary = { ...alias, messageId: "service-monitor", text: "生产事故" };
    const aliasRouted = receipts.ingest(identity, alias, "self", Date.now());
    const ordinaryRouted = receipts.ingest(identity, ordinary, "self", Date.now());
    let evaluations = 0;
    const runner = new TwinMonitorRunner(control.twinMonitorStore().db, { identity, evaluator: { evaluate: async () => { evaluations++; return { decision: "act" as const, reason: "release incident" }; } }, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(identity, alias, aliasRouted, "self"); runner.observe(identity, ordinary, ordinaryRouted, "self"); await runner.drain();
    const link: PersonalExecutorLink = { isLive: () => true, dispatchRun: async () => ({ runRef: "ref", runtimeRunId: "rt", taskId: "execution" }), resumeRun: async () => ({ runtimeRunId: "rt", taskId: "execution" }), runStatus: async () => ({ status: "running" }), cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {} };
    const service = new PersonalToolsService({ platformRoot: world.root, isUserEnabled: id => world.enabled.has(id), nativeCliOwner: () => SOURCE,
      resolveAgent: () => ({ revision: world.agent.revision, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
      execution: { paths: world.paths, loadAgent: (_paths, ref) => world.registry.getAgent(ref.agentId), executor: { mode: "local", link: () => link, boundaryVerified: () => true } } });
    cleanups.push(() => service.close());
    const agent = { ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision };

    const aliasClaim = receipts.claimBatch(SOURCE, twin.id, Date.now() + 3_000)!;
    expect(aliasClaim.triggerReason).toBe("text_alias");
    expect(aliasClaim.records.map(record => record.messageId)).toEqual(["service-alias"]);
    const aliasResult = await service.admitDigitalTwinInstanceTask({ twinId: twin.id, claim: aliasClaim, agent });
    const aliasAuthority = control.twinCleanupState(SOURCE, aliasResult.request.requestId).request.source.digitalTwin;
    expect(aliasAuthority).toMatchObject({ triggerReason: "text_alias", batchMessageIds: ["service-alias"], groupId: group.id, groupRevision: group.revision, additionalInstructions: "只总结可执行的发布动作" });
    expect(aliasAuthority?.monitorAction).toBeUndefined(); expect(aliasAuthority?.evaluationId).toBeUndefined();
    control.digitalTwins().recordTwinResult(aliasResult.request.requestId, "completed", null, Date.now());
    expect(control.digitalTwins().deliveryResultFacts(aliasResult.request.requestId)).toHaveLength(1);
    receipts.complete(SOURCE, twin.id, aliasResult.request.requestId);

    const monitorClaim = receipts.claimBatch(SOURCE, twin.id, Date.now() + 4_000)!;
    expect(monitorClaim.triggerReason).toBe("content_monitor");
    expect(monitorClaim.records.map(record => record.messageId)).toEqual(["service-monitor"]);
    const monitorResult = await service.admitDigitalTwinInstanceTask({ twinId: twin.id, claim: monitorClaim, agent });
    expect(control.twinCleanupState(SOURCE, monitorResult.request.requestId).request.source.digitalTwin).toMatchObject({ triggerReason: "content_monitor", monitorAction: "owner", evaluationId: monitorClaim.evaluationId, batchMessageIds: ["service-monitor"], groupId: group.id, groupRevision: group.revision });
    expect(monitorResult.input).toContain(group.instructions);
    expect(evaluations).toBe(1);
    await runner.stop();
  } finally { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
});

test("PersonalToolsService resolves monitor models from the real enabled Agent definition", async () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  try {
    const world = await sharedPluginWorld(cleanups);
    const agent = world.registry.updateAgent(world.agent.agentId, world.agent.revision, { thinkingEffort: "high" });
    expect(world.service.twinMonitorModel(SOURCE, agent.agentId)).toEqual({ agentId: agent.agentId, modelId: "fixture.model", agentRevision: agent.revision, thinkingEffort: "high" });
  } finally { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
});

test("alias and monitor claims never share a batch", async () => {
  const f = fixture();
  try {
    const alias = { type: "message" as const, conversationId: "room", messageId: "batch-alias", senderId: "member", text: "@helper please answer" };
    const ordinary = { ...alias, messageId: "batch-monitor", text: "生产事故" };
    const aliasRouted = f.receipts.ingest(f.identity, alias, "self", Date.now());
    const ordinaryRouted = f.receipts.ingest(f.identity, ordinary, "self", Date.now());
    const runner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(f.identity, alias, aliasRouted, "self");
    runner.observe(f.identity, ordinary, ordinaryRouted, "self");
    await runner.drain(); await runner.stop();
    const first = f.receipts.claimBatch(owner, f.instance.id, Date.now() + 3_000)!;
    expect(first.triggerReason).toBe("text_alias");
    expect(first.records.every(record => record.messageId === "batch-alias")).toBe(true);
    const admitted = (await admit(f, alias, first))!;
    f.control.digitalTwins().recordTwinResult(admitted.request.requestId, "completed", null, Date.now());
    f.receipts.complete(owner, f.instance.id, admitted.request.requestId);
    const second = f.receipts.claimBatch(owner, f.instance.id, Date.now() + 4_000)!;
    expect(second.triggerReason).toBe("content_monitor");
    expect(second.records).toHaveLength(1);
    expect(second.records[0]?.messageId).toBe("batch-monitor");
  } finally { f.close(); }
});

test("owner monitor admission refusal becomes retryable without a group notice", async () => {
  const f = fixture("owner");
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "owner-resource-refusal", senderId: "member", text: "生产事故" };
    const routed = f.receipts.ingest(f.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(f.identity, event, routed, "self"); await runner.drain(); await runner.stop();
    const claim = f.receipts.claimBatch(owner, f.instance.id, Date.now() + 3_000)!;
    expect(claim.triggerReason).toBe("content_monitor");
    expect(f.receipts.refuseUnauthorized(owner, f.instance.id, Date.now(), claim.token, "resource_unavailable")).toBeNull();
    expect(f.control.twinMonitorStore().get(claim.evaluationId!)).toMatchObject({ state: "failed", reason: "resource_unavailable" });
    expect(f.control.digitalTwins().deliveryHistory(owner)).toEqual([]);
    expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 0 });
    expect(f.control.twinMonitorStore(() => 1).retry(claim.evaluationId!, Date.now()).state).toBe("pending");
  } finally { f.close(); }
});

test("owner monitor task resource failure never creates a group notice", async () => {
  const f = fixture("owner");
  try {
    const event = { type: "message" as const, conversationId: "room", messageId: "owner-task-resource", senderId: "member", text: "生产事故" };
    const routed = f.receipts.ingest(f.identity, event, "self", Date.now());
    const runner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: actEvaluator, maxConcurrentInbox: 1, now: Date.now });
    runner.observe(f.identity, event, routed, "self"); await runner.drain(); await runner.stop();
    const admitted = (await admit(f, event))!, twin = admitted.request.source.digitalTwin!;
    const authority = { ...twin, conversationId: admitted.request.source.conversationId, triggerMessageId: admitted.request.source.messageId, senderId: admitted.claim.record.senderId, agentRevision: 1 };
    expect(f.control.digitalTwins().noticeForTask(admitted.request.requestId, authority, "resource_unavailable")).toBeNull();
    expect(f.control.digitalTwins().deliveryForTask(admitted.request.requestId)).toBeNull();
    expect(f.control.digitalTwins().deliveryHistory(owner)).toEqual([]);
  } finally { f.close(); }
});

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
