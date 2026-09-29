import { expect, spyOn, test } from "bun:test";

import { createFeedbackAcceptance } from "../src/app.ts";
import { CodingTaskService, codingTaskIdForInbox } from "../src/coding/task-service.ts";
import { createCodingTaskResult, resultId } from "../src/coding/task-attempt-model.ts";
import { buildCodingAttemptCompletionDeliveries } from "../src/coding/notification-service.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { retainCodingTaskResultContext } from "../src/coding/task-context.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { IntakeDecisionCommandService } from "../src/intake/intake-events.ts";
import { MemoryLifecycleService, type MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { resolveSourceEpoch, sourceEpochSources } from "../src/knowledge/source-epoch.ts";
import type { UnifiedIntakeDecision } from "../src/intake/intake-model.ts";
import type { QcaDelegateProbe } from "../src/qca/delegate-roster.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function forgetSomething(store: WorkspaceStore, marker: string): void {
  const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `operator:${marker}`, title: marker,
    content: `内容 ${marker}`, learning: null, activate: { tier: "confirmed", actor: operator }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error("created");
  store.memory().forget(created.entry.candidateId, operator);
}

function codingWorld() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Builder", "Help and build", { capabilityPacks: ["assistant", "coding"], codingWorkspace: true });
  fixture.runtime.intentPreview = { selectedCapability: "coding", intent: "inspect", workflow: "plan", confidence: 0.99, requiresWrite: false };
  const store = fixture.workspaceManager.open(installation);
  return { fixture, installation, store };
}

/** Local coding intake through the real dispatcher; `forgetDuringIntake` pauses the intake model and forgets. */
async function localIntake(forgetDuringIntake: boolean) {
  const { fixture, installation, store } = codingWorld();
  let release!: () => void;
  if (forgetDuringIntake) fixture.runtime.intakeGate = new Promise<void>((resolve) => { release = resolve; });
  const inbox = fixture.acceptMention("g1", "event-code", "检查为什么构建失败");
  const dispatcher = new Dispatcher(fixture.dependencies);
  const tick = dispatcher.tick(Date.now());
  if (forgetDuringIntake) {
    await until(() => fixture.runtime.intakeCalls.length === 1, "intake call");
    forgetSomething(store, "intakestalemk");
    release();
  }
  await tick;
  const taskId = codingTaskIdForInbox(inbox);
  return { fixture, installation, store, inbox, taskId };
}

async function likeInbox(fixture: ReturnType<typeof makeDispatchFixture>, inbox: string, eventId: string) {
  const accept = createFeedbackAcceptance(fixture.registry, fixture.workspaceManager);
  await accept({ provider: "dingtalk", connectionId: "c1", providerEventId: eventId,
    responseId: fixture.registry.ensureMessageEffect(inbox).outTrackId, actorId: "bob", sentiment: "positive", occurredAt: Date.now() });
}

function epochs(store: WorkspaceStore, inbox: string, taskId: string) {
  const decision = new IntakeDecisionCommandService(store).resolveRecorded(inbox);
  const routeReply = store.listConversationMessages().find((message) => message.runtimeRunId === `coding:${inbox}`)!;
  const contexts = store.listRecentCodingContexts(8);
  return {
    decision: decision?.state === "recorded" ? decision.sourceForgetEpoch : "missing",
    task: store.getCodingTaskSourceForgetEpoch(taskId),
    routeReply: store.memory().messageSourceEpoch(routeReply.messageId),
    contexts: contexts.map((message) => store.memory().messageSourceEpoch(message.messageId)),
  };
}

test("F-INTAKE-OK: local coding intake with no forget keeps every layer at n and 👍 can learn", async () => {
  const { fixture, store, inbox, taskId } = await localIntake(false);
  // No foreground Run answered this inbox and no lineage belongs to the task.
  expect(fixture.runtime.calls.filter((call) => call.correlationId === inbox)).toEqual([]);
  expect(fixture.registry.getRunLineage(`run:${inbox}`)).toBeNull();
  expect(fixture.runtime.intakeCalls).toHaveLength(1);
  expect(fixture.runtime.intakeCalls[0]!.sessionScopeId).toBe(`intake:${inbox}:fe0`);
  const layers = epochs(store, inbox, taskId);
  expect(layers).toMatchObject({ decision: 0, task: 0, routeReply: 0 });
  expect(layers.contexts.length).toBeGreaterThan(0);
  expect(layers.contexts.every((epoch) => epoch === 0)).toBe(true);
  // Coding run records copy the task epoch; resolveSourceEpoch hits step 2.
  store.recordCodingTaskRun({ taskId, runtimeRunId: "coding-run-ok", runtimeSessionId: "coding-session", role: "parent",
    status: "running", receipt: {}, createdAt: 1, updatedAt: 1 });
  expect(resolveSourceEpoch(sourceEpochSources(fixture.registry, store), store.identity().installationId, "coding-run-ok")).toBe(0);
  // The coding context is part of the next observer input.
  fixture.acceptText("g1", "event-obs", false, "决定：以后统一先跑测试", "alice");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  expect(fixture.runtime.knowledgeCalls.at(-1)!.messages.map((message) => message.messageId)).toContain(`coding-ack:${taskId}:attempt:1`);
  // 👍 on the ordinary reply branch (task public projection): a pending candidate, no epoch audit.
  await likeInbox(fixture, inbox, "like-ok");
  expect(store.listDynamicCandidates().filter((entry) => entry.origin === "feedback")).toEqual([expect.objectContaining({ status: "pending" })]);
  expect(store.memory().audits().some((event) => /forget_epoch/u.test(event.reason))).toBe(false);
});

test("F-INTAKE-STALE: a forget while intake runs does not rerun intake; every layer keeps n and 👍 is refused", async () => {
  const { fixture, store, inbox, taskId } = await localIntake(true);
  expect(store.memory().forgetEpoch()).toBe(1);
  expect(fixture.runtime.intakeCalls).toHaveLength(1);
  expect(fixture.runtime.intakeCalls[0]!.sessionScopeId).toBe(`intake:${inbox}:fe0`);
  const layers = epochs(store, inbox, taskId);
  expect(layers).toMatchObject({ decision: 0, task: 0, routeReply: 0 });
  expect(layers.contexts.every((epoch) => epoch === 0)).toBe(true);
  store.recordCodingTaskRun({ taskId, runtimeRunId: "coding-run-stale", runtimeSessionId: "coding-session", role: "parent",
    status: "running", receipt: {}, createdAt: 1, updatedAt: 1 });
  expect(resolveSourceEpoch(sourceEpochSources(fixture.registry, store), store.identity().installationId, "coding-run-stale")).toBe(0);
  await likeInbox(fixture, inbox, "like-stale");
  expect(store.listDynamicCandidates().filter((entry) => entry.origin === "feedback")).toEqual([]);
  expect(store.memory().audits().at(-1)).toMatchObject({ reason: "stale_forget_epoch", detail: { sourceForgetEpoch: 0, currentForgetEpoch: 1 } });
  // The stale coding context never reaches the next observer input.
  fixture.acceptText("g1", "event-obs", false, "决定：以后统一先跑测试", "alice");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  expect(fixture.runtime.knowledgeCalls.at(-1)!.messages.map((message) => message.messageId)).not.toContain(`coding-ack:${taskId}:attempt:1`);
});

function delegateDecision(delegateAgentId: string): UnifiedIntakeDecision {
  return {
    schemaVersion: "voxloom.intake-decision.v2", status: "ready", route: "remote_delegate", confidence: 0.93, requiresWrite: false,
    delegateAgentId,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v2",
      intention: "核对这个开源库的许可证是否允许商用",
      spoken: "我去核对一下许可证。",
      steps: ["读取许可证全文", "对照商用条款给出结论"],
      deliverables: ["一条可执行的结论"],
      assumptions: ["以仓库当前版本的 LICENSE 为准"],
      userVisibleScope: "只读许可证核对",
      source: "model",
    },
    source: "model",
  } as const satisfies UnifiedIntakeDecision;
}

const probe: QcaDelegateProbe = {
  listAgents: async () => [{ id: "agent_00o8tennlspa8gg24bn9", name: "remote", description: "", version: 7 }],
  listEnvironments: async () => [{ id: "env_00o8t90v62cxtaibrvv3", name: "env" }],
};

for (const forget of [false, true]) {
  test(`F-INTAKE ${forget ? "STALE" : "OK"} (delegated): admitDelegated takes the intake epoch; 👍 ${forget ? "refused" : "learns"}`, async () => {
    const fixture = makeDispatchFixture({ qcaDelegateProbe: probe });
    const installation = fixture.bind("g1", "门面", "你是团队门面。", { capabilityPacks: ["assistant", "coding"] });
    const delegate = fixture.createQcaDelegateAgent();
    fixture.runtime.intakeDecision = delegateDecision(delegate.agentId);
    const store = fixture.workspaceManager.open(installation);
    let release!: () => void;
    if (forget) fixture.runtime.intakeGate = new Promise<void>((resolve) => { release = resolve; });
    const inbox = fixture.acceptMention("g1", "event-delegate", "帮我核对许可证");
    const tick = new Dispatcher(fixture.dependencies).tick(Date.now());
    if (forget) {
      await until(() => fixture.runtime.intakeCalls.length === 1, "intake call");
      forgetSomething(store, "delegatestale");
      release();
    }
    await tick;
    const taskId = codingTaskIdForInbox(inbox);
    expect(store.getCodingTask(taskId)!.delegate).not.toBeNull();
    expect(store.getCodingTaskSourceForgetEpoch(taskId)).toBe(0);
    await likeInbox(fixture, inbox, "like-delegate");
    const feedback = store.listDynamicCandidates().filter((entry) => entry.origin === "feedback");
    if (forget) {
      expect(feedback).toEqual([]);
      expect(store.memory().audits().at(-1)).toMatchObject({ reason: "stale_forget_epoch" });
    } else {
      expect(feedback).toHaveLength(1);
    }
  });
}

test("intake deferred, then a forget, then the retry: the retry reassembles under fe1 and the task learns at n+1", async () => {
  const { fixture, store } = codingWorld();
  fixture.runtime.intentFailuresRemaining = 1;
  const inbox = fixture.acceptMention("g1", "event-retry", "检查为什么构建失败");
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(Date.now());
  expect(fixture.runtime.intakeCalls[0]!.sessionScopeId).toBe(`intake:${inbox}:fe0`);
  forgetSomething(store, "retrymarker");
  await dispatcher.tick(Date.now() + 60_000);
  expect(fixture.runtime.intakeCalls).toHaveLength(2);
  expect(fixture.runtime.intakeCalls[1]!.sessionScopeId).toBe(`intake:${inbox}:fe1`);
  expect(JSON.stringify(fixture.runtime.intakeCalls[1])).not.toContain("retrymarker");
  expect(store.getCodingTaskSourceForgetEpoch(codingTaskIdForInbox(inbox))).toBe(1);
});

test("intake direct replies carry the intake input epoch, not the epoch at write time", async () => {
  const { fixture, store } = codingWorld();
  fixture.runtime.preparationResult = { status: "clarification_required", question: "你指的是哪个构建？" };
  let release!: () => void;
  fixture.runtime.intakeGate = new Promise<void>((resolve) => { release = resolve; });
  const inbox = fixture.acceptMention("g1", "event-clarify", "看看构建");
  const tick = new Dispatcher(fixture.dependencies).tick(Date.now());
  await until(() => fixture.runtime.intakeCalls.length === 1, "intake call");
  forgetSomething(store, "clarifymarker");
  release();
  await tick;
  const reply = store.listConversationMessages().find((message) => message.runtimeRunId === `clarification:${inbox}`)!;
  expect(store.memory().messageSourceEpoch(reply.messageId)).toBe(0);
  expect(store.memory().forgetEpoch()).toBe(1);
});

test("retries and later runs never refresh the task epoch; referenced older results are dropped after a forget", () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Builder", "Build", { capabilityPacks: ["coding"], codingWorkspace: true });
  const inboxId = fixture.acceptMention("g1", "event-old", "解释编程任务架构");
  const inbox = fixture.registry.getInbox(inboxId)!;
  const agent = fixture.registry.getAgent(installation.agentId)!;
  const workspace = fixture.registry.getCodingWorkspace(installation.codingWorkspaceId!)!;
  const service = new CodingTaskService(fixture.registry, fixture.workspaceManager);
  const legacy = service.admit({ installation, inbox, agent, codingWorkspace: workspace, requiresWrite: false, admittedAt: 20, sourceForgetEpoch: 0 });
  const store = fixture.workspaceManager.open(installation);
  const logical = store.getLogicalCodingTask(legacy.taskId)!;
  const queued = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  const running = store.transitionCodingTaskAttempt({ attemptId: queued.attemptId, expectedRevision: queued.revision,
    expectedStatus: "queued", nextStatus: "running", updatedAt: 25 });
  const permission = store.getCodingPermissionSnapshot(running.permissionSnapshotId)!;
  const result = createCodingTaskResult({ resultId: resultId(running.attemptId), attemptId: running.attemptId,
    draft: { quality: "complete", summary: "旧结果 summary", facts: [], evidence: [], artifacts: [], gaps: [] }, createdAt: 30 });
  const deliveries = buildCodingAttemptCompletionDeliveries({ task: logical, attempt: running, permission, result,
    terminalStatus: "completed", now: 30, delegate: null });
  store.publishCodingAttemptResult({ attemptId: running.attemptId, expectedRevision: running.revision, result, deliveries, endedAt: 30 });
  retainCodingTaskResultContext({ store, task: { ...logical, status: "closed", closedAt: 30 }, attempt: store.getCodingTaskAttempt(running.attemptId)!,
    result, actorId: agent.agentId, actorDisplayName: agent.displayName, recordedAt: Date.now() });
  new CodingTaskOutboxReconciler({ registry: fixture.registry, workspaces: fixture.workspaceManager }).reconcileInstallation(installation, 30);
  const reference = `参考 ${legacy.taskId} 的结果`;
  expect(service.referenceResultsForMessage(installation, reference, 0)).toEqual({ resultIds: [result.resultId], staleDropped: false });
  forgetSomething(store, "refmarker");
  expect(service.referenceResultsForMessage(installation, reference, 1)).toEqual({ resultIds: [], staleDropped: true });
  // A retry's new run record after the forget still copies the task epoch.
  store.recordCodingTaskRun({ taskId: legacy.taskId, runtimeRunId: "retry-run", runtimeSessionId: "s", role: "parent",
    status: "running", receipt: {}, createdAt: 40, updatedAt: 40 });
  expect(store.codingRunSourceForgetEpoch("retry-run")).toBe(0);
  // The coding result context also stays at n: excluded from learning at n+1.
  const context = store.listConversationMessages().find((message) => message.retentionKey === `coding-result:${result.resultId}`)!;
  expect(store.memory().messageSourceEpoch(context.messageId)).toBe(0);
  expect(store.memory().learningSnapshot({ limit: 50 }).messages.some((message) => message.messageId === context.messageId)).toBe(false);
});

test("admission interfaces take the epoch explicitly and never read the current epoch", async () => {
  const { fixture, installation } = codingWorld();
  const inboxId = fixture.acceptMention("g1", "event-admit", "检查构建");
  const inbox = fixture.registry.getInbox(inboxId)!;
  const agent = fixture.registry.getAgent(installation.agentId)!;
  const workspace = fixture.registry.getCodingWorkspace(installation.codingWorkspaceId!)!;
  const service = new CodingTaskService(fixture.registry, fixture.workspaceManager);
  const input = { installation, inbox, agent, codingWorkspace: workspace, brief: {
    schemaVersion: "voxloom.coding-task-brief.v1" as const, intention: "检查构建", steps: ["检查"], deliverables: [], source: "model" as const,
  }, backgroundAcknowledgement: "好", workerId: "w", leaseMs: 100, admittedAt: 50 };
  // @ts-expect-error sourceForgetEpoch is required and has no default (L8 permanent constraint).
  void (() => service.admitForIntake(input));
  const reads = spyOn(MemoryLifecycleService.prototype, "forgetEpoch");
  const admitted = service.admitForIntake({ ...input, sourceForgetEpoch: 3 });
  expect(reads).not.toHaveBeenCalled();
  reads.mockRestore();
  expect(fixture.workspaceManager.open(installation).getCodingTaskSourceForgetEpoch(admitted.task.taskId)).toBe(3);
});
