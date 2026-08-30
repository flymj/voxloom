import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import type { CodingTerminalDecision } from "../src/coding/aerie-result-mapper.ts";
import type { CodingDeliveryRequestV1 } from "../src/coding/coding-events.ts";
import {
  attemptId,
  createCodingTaskResult,
  initialAttemptId,
  permissionSnapshotId,
  resultId,
  taskSpecId,
  type CodingAttemptInput,
  type CodingPermissionSnapshot,
  type CodingTaskAttempt,
  type CodingTaskSpec,
  type LogicalCodingTask,
} from "../src/coding/task-attempt-model.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import {
  createContinuationAnchor,
  createWaitingPromptAnchor,
} from "../src/coding/task-lineage.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function loadCommandService() {
  const module = await import("../src/coding/coding-command-service.ts").catch(
    () => null,
  );
  expect(module).not.toBeNull();
  if (module === null) throw new Error("coding command service is unavailable");
  return module.CodingCommandService;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-command-"));
  roots.push(root);
  const installationId = crypto.randomUUID();
  const store = WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId,
    now: () => 110,
  });
  const taskId = "coding-task:inbox-1";
  const firstAttemptId = initialAttemptId(taskId);
  const permissionBase: Omit<CodingPermissionSnapshot, "snapshotDigest"> = {
    permissionSnapshotId: permissionSnapshotId(firstAttemptId),
    attemptId: firstAttemptId,
    accessMode: "read_only",
    capabilities: ["coding"],
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
    codingWorkspaceId: "coding-workspace-1",
    codingWorkspaceRevision: 3,
    codingWorkspaceRootDigest: "sha256:root",
    toolCatalogDigest: "sha256:tools",
    knowledgeRevisions: [],
    authorizedBy: "user-1",
    authorizedAt: 100,
    expiresAt: null,
  };
  const permissionSnapshot: CodingPermissionSnapshot = {
    ...permissionBase,
    snapshotDigest: canonicalDigest(permissionBase),
  };
  const task: LogicalCodingTask = {
    taskId,
    installationId,
    conversationSessionId: `${installationId}:foreground`,
    sourceInboxId: "inbox-1",
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    actorId: "user-1",
    actorDisplayName: "User",
    intention: "解释后台 Coding Agent 协议",
    intentionDigest: sha256Text("解释后台 Coding Agent 协议"),
    codingWorkspaceId: "coding-workspace-1",
    executionMode: "background",
    status: "open",
    latestAttemptId: firstAttemptId,
    createdAt: 100,
    closedAt: null,
  };
  const attempt: CodingTaskAttempt = {
    attemptId: firstAttemptId,
    taskId,
    attemptNumber: 1,
    continuesAttemptId: null,
    status: "queued",
    taskSpecId: taskSpecId(firstAttemptId),
    permissionSnapshotId: permissionSnapshot.permissionSnapshotId,
    executorKind: "aerie",
    executorIdentity: "aerie:test",
    currentRunId: null,
    resultId: null,
    waitingPromptId: null,
    revision: 1,
    queuedAt: 100,
    startedAt: null,
    endedAt: null,
    updatedAt: 100,
  };
  const specBase = {
    schemaVersion: "voxloom.coding-task-spec.v1" as const,
    taskSpecId: attempt.taskSpecId,
    taskId,
    attemptId: firstAttemptId,
    goal: task.intention,
    constraints: ["只读检查代码，不修改工作区。"],
    acceptanceCriteria: ["返回有源码依据的结论"],
    references: [],
    permissionSnapshot,
    workspace: {
      workspaceId: task.codingWorkspaceId,
      displayName: "VoxLoom",
      rootDigest: permissionSnapshot.codingWorkspaceRootDigest,
      worktreeMode: "none" as const,
    },
    requestedOutputs: ["answer"] as CodingTaskSpec["requestedOutputs"],
  };
  const taskSpec: CodingTaskSpec = {
    ...specBase,
    specDigest: canonicalDigest(specBase),
  };
  const initialInput: CodingAttemptInput = {
    attemptId: firstAttemptId,
    ordinal: 1,
    kind: "initial",
    waitingPromptId: null,
    sourceInboxId: task.sourceInboxId,
    content: task.intention,
    contentDigest: sha256Text(task.intention),
    createdAt: 100,
  };
  const acknowledgement = [
    "收到，已交给后台 Coding Agent 处理。",
    "",
    `我的理解：${task.intention}`,
    "",
    "任务拆分：",
    "1. 检查任务边界",
    "2. 阅读相关代码",
    "3. 汇总结论并验证",
    "",
    "完成后我会回复你最初的这条消息。",
  ].join("\n");
  const acceptanceDelivery: CodingDeliveryRequestV1 = {
    deliveryId: `${firstAttemptId}:delivery:acceptance`,
    attemptId: firstAttemptId,
    resultId: null,
    terminalStatus: null,
    stage: "acceptance",
    channel: "dingtalk",
    targetConversationId: task.conversationId,
    sourceTransportMessageId: "message-1",
    providerIdempotencyKey: `${firstAttemptId}:delivery:acceptance`,
    presentation: { kind: "text", text: acknowledgement, format: "text" },
    contentDigest: sha256Text(acknowledgement),
    createdAt: 100,
  };
  return {
    store,
    input: {
      commandId: "coding-admit:dingtalk:connection-1:message-1",
      correlationId: "inbox-1",
      actor: { kind: "user" as const, id: task.actorId },
      task,
      sourceTransportMessageId: "message-1",
      sourceMessageDigest: sha256Text("原始消息"),
      attempt,
      permissionSnapshot,
      taskSpec,
      initialInput,
      references: [],
      acceptanceDelivery,
      availableAt: 100,
    },
  };
}

describe("coding command service", () => {
  test("admits a task exactly once as four events and projects its ACK and schedule", async () => {
    const CodingCommandService = await loadCommandService();
    const value = fixture();
    const service = new CodingCommandService(value.store);

    const first = service.admit(value.input);
    const replay = service.admit(value.input);

    expect(first.replayed).toBe(false);
    expect(replay).toEqual({ ...first, replayed: true });
    expect(
      value.store.domainEvents().readAfter(0, 10).map((event) => event.eventType),
    ).toEqual([
      "CodingTaskAdmitted",
      "CodingAttemptCreated",
      "CodingAttemptQueued",
      "AcceptanceDeliveryRequested",
    ]);
    expect(value.store.getLogicalCodingTask(value.input.task.taskId)).toEqual(
      value.input.task,
    );
    expect(value.store.getCodingTaskAttempt(value.input.attempt.attemptId)).toEqual(
      value.input.attempt,
    );
    expect(value.store.getCodingTaskDelivery(value.input.acceptanceDelivery.deliveryId))
      .toMatchObject({ state: "pending", kind: "acceptance" });
    expect(value.store.listPendingCodingScheduleIntents()).toHaveLength(1);
    expect(value.store.listPendingCodingDeliveryScheduleIntents()).toHaveLength(1);
    expect(value.store.domainEvents().loadCheckpoint("coding-live-v1"))
      .toMatchObject({ globalPosition: 4 });
  });

  test("rejects reuse of an inbound command id with changed authority", async () => {
    const CodingCommandService = await loadCommandService();
    const value = fixture();
    const service = new CodingCommandService(value.store);
    service.admit(value.input);

    expect(() => service.admit({
      ...value.input,
      permissionSnapshot: {
        ...value.input.permissionSnapshot,
        authorizedBy: "user-2",
      },
    })).toThrow("domain command idempotency collision");
  });

  test("creates a signed continuation as a fresh authorized attempt", async () => {
    const CodingCommandService = await loadCommandService();
    const value = fixture();
    const service = new CodingCommandService(value.store);
    service.admit(value.input);
    const firstAttempt = value.input.attempt;
    const result = createCodingTaskResult({
      resultId: resultId(firstAttempt.attemptId),
      attemptId: firstAttempt.attemptId,
      draft: {
        quality: "with_gaps",
        summary: "前序分析可用，但还需继续检查。",
        facts: ["前序任务已经结束。"],
        evidence: [],
        artifacts: [],
        gaps: ["需要补充一条源码证据。"],
      },
      createdAt: 130,
    });
    const run = {
      runId: "run-1",
      attemptId: firstAttempt.attemptId,
      generation: 1,
      replacesRunId: null,
      runtimeSessionId: "session-1",
      runtimeRunId: "runtime-run-1",
      role: "child" as const,
      status: "running" as const,
      authorityDigest: value.input.permissionSnapshot.snapshotDigest,
      effectiveInputDigest: value.input.taskSpec.specDigest,
      receipt: {},
      createdAt: 120,
      updatedAt: 120,
      endedAt: null,
    };
    const runner = value.store.projectionRunner();
    value.store.domainEvents().appendCommand({
      commandId: "complete-first",
      correlationId: value.input.correlationId,
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: firstAttempt.attemptId,
        expectedSequence: 2,
        events: [
          {
            eventId: "run-started",
            eventType: "CodingRunStarted",
            eventSchemaVersion: 1,
            occurredAt: 120,
            actor: { kind: "executor", id: "aerie:test" },
            causationEventId: `${value.input.commandId}:attempt-queued`,
            payload: { run },
          },
          {
            eventId: "run-terminal",
            eventType: "CodingRunTerminalObserved",
            eventSchemaVersion: 1,
            occurredAt: 130,
            actor: { kind: "executor", id: "aerie:test" },
            causationEventId: "run-started",
            payload: {
              attemptId: firstAttempt.attemptId,
              runId: run.runId,
              status: "succeeded",
              terminalContentId: "content-1",
              terminalDigest: "sha256:terminal",
              observedAt: 130,
            },
          },
          {
            eventId: "result-published",
            eventType: "CodingResultPublished",
            eventSchemaVersion: 1,
            occurredAt: 130,
            actor: { kind: "agent", id: "agent-1" },
            causationEventId: "run-terminal",
            payload: { result },
          },
          {
            eventId: "attempt-completed",
            eventType: "CodingAttemptCompleted",
            eventSchemaVersion: 1,
            occurredAt: 130,
            actor: { kind: "agent", id: "agent-1" },
            causationEventId: "result-published",
            payload: {
              attemptId: firstAttempt.attemptId,
              endedAt: 130,
              reasonCode: "completed",
            },
          },
        ],
      }],
      result: { resultId: result.resultId },
    }, (events) => runner.applyInline(codingEventProjector, events));
    const predecessor = value.store.getCodingTaskAttempt(firstAttempt.attemptId)!;
    const secondAttemptId = attemptId(predecessor.taskId, 2);
    const permissionBase = {
      ...value.input.permissionSnapshot,
      permissionSnapshotId: permissionSnapshotId(secondAttemptId),
      attemptId: secondAttemptId,
      authorizedAt: 140,
    };
    const { snapshotDigest: _oldDigest, ...permissionContent } = permissionBase;
    const permissionSnapshot = {
      ...permissionContent,
      snapshotDigest: canonicalDigest(permissionContent),
    };
    const attempt: CodingTaskAttempt = {
      ...firstAttempt,
      attemptId: secondAttemptId,
      attemptNumber: 2,
      continuesAttemptId: predecessor.attemptId,
      taskSpecId: taskSpecId(secondAttemptId),
      permissionSnapshotId: permissionSnapshot.permissionSnapshotId,
      status: "queued",
      currentRunId: null,
      resultId: null,
      revision: 1,
      queuedAt: 140,
      startedAt: null,
      endedAt: null,
      updatedAt: 140,
    };
    const reference = {
      taskId: predecessor.taskId,
      resultId: result.resultId,
      resultDigest: result.resultDigest,
      summary: result.summary,
      facts: result.facts,
      evidence: result.evidence,
      artifacts: result.artifacts,
      gaps: result.gaps,
    };
    const specBase = {
      ...value.input.taskSpec,
      taskSpecId: attempt.taskSpecId,
      attemptId: attempt.attemptId,
      references: [reference],
      permissionSnapshot,
    };
    const { specDigest: _oldSpecDigest, ...specContent } = specBase;
    const taskSpec = { ...specContent, specDigest: canonicalDigest(specContent) };
    const initialInput = {
      ...value.input.initialInput,
      attemptId: attempt.attemptId,
      createdAt: 140,
    };
    const acceptanceDelivery = {
      ...value.input.acceptanceDelivery,
      deliveryId: `${attempt.attemptId}:delivery:acceptance`,
      attemptId: attempt.attemptId,
      providerIdempotencyKey: `${attempt.attemptId}:delivery:acceptance`,
      createdAt: 140,
    };
    const anchor = createContinuationAnchor({
      taskId: predecessor.taskId,
      attemptId: predecessor.attemptId,
      expectedAttemptRevision: predecessor.revision,
    }, value.input.permissionSnapshot.snapshotDigest);
    const command = {
      commandId: "continue-first",
      correlationId: "continue-correlation",
      actor: { kind: "user" as const, id: "user-1" },
      anchor,
      attempt,
      permissionSnapshot,
      taskSpec,
      initialInput,
      references: [reference],
      acceptanceDelivery,
      availableAt: 140,
    };

    const first = service.createContinuation(command);
    const replay = service.createContinuation(command);

    expect(replay).toEqual({ ...first, replayed: true });
    expect(value.store.getCodingTaskAttempt(predecessor.attemptId)).toEqual(
      predecessor,
    );
    expect(value.store.getLogicalCodingTask(predecessor.taskId)?.latestAttemptId)
      .toBe(attempt.attemptId);
    expect(value.store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
      continuesAttemptId: predecessor.attemptId,
      status: "queued",
    });
    expect(value.store.getCodingPermissionSnapshot(permissionSnapshot.permissionSnapshotId))
      .toEqual(permissionSnapshot);
  });

  test("resumes only a signed active waiting prompt on the same attempt", async () => {
    const CodingCommandService = await loadCommandService();
    const value = fixture();
    const service = new CodingCommandService(value.store);
    service.admit(value.input);
    const attempt = value.input.attempt;
    const waitingPrompt = {
      waitingPromptId: `${attempt.attemptId}:waiting:1`,
      attemptId: attempt.attemptId,
      prompt: "请选择目标分支",
      promptDigest: sha256Text("请选择目标分支"),
      state: "active" as const,
      expectedAttemptRevision: 3,
      expiresAt: 1_000,
      answeredByInboxId: null,
      createdAt: 120,
      updatedAt: 120,
    };
    const run = {
      runId: "run-waiting",
      attemptId: attempt.attemptId,
      generation: 1,
      replacesRunId: null,
      runtimeSessionId: "session-waiting",
      runtimeRunId: "runtime-run-waiting",
      role: "child" as const,
      status: "running" as const,
      authorityDigest: value.input.permissionSnapshot.snapshotDigest,
      effectiveInputDigest: value.input.taskSpec.specDigest,
      receipt: {},
      createdAt: 115,
      updatedAt: 115,
      endedAt: null,
    };
    const runner = value.store.projectionRunner();
    value.store.domainEvents().appendCommand({
      commandId: "wait-first",
      correlationId: value.input.correlationId,
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: attempt.attemptId,
        expectedSequence: 2,
        events: [
          {
            eventId: "waiting-run-started",
            eventType: "CodingRunStarted",
            eventSchemaVersion: 1,
            occurredAt: 115,
            actor: { kind: "executor", id: "aerie:test" },
            causationEventId: `${value.input.commandId}:attempt-queued`,
            payload: { run },
          },
          {
            eventId: "waiting-requested",
            eventType: "CodingAttemptWaitingForUser",
            eventSchemaVersion: 1,
            occurredAt: 120,
            actor: { kind: "agent", id: "agent-1" },
            causationEventId: "waiting-run-started",
            payload: { attemptId: attempt.attemptId, waitingPrompt },
          },
        ],
      }],
      result: { waitingPromptId: waitingPrompt.waitingPromptId },
    }, (events) => runner.applyInline(codingEventProjector, events));
    const waiting = value.store.getCodingTaskAttempt(attempt.attemptId)!;
    const anchor = createWaitingPromptAnchor({
      attemptId: attempt.attemptId,
      waitingPromptId: waitingPrompt.waitingPromptId,
      expectedAttemptRevision: waiting.revision,
    }, value.input.permissionSnapshot.snapshotDigest);
    const reply = {
      attemptId: attempt.attemptId,
      ordinal: 2,
      kind: "waiting_reply" as const,
      waitingPromptId: waitingPrompt.waitingPromptId,
      sourceInboxId: "reply-inbox-1",
      content: "main",
      contentDigest: sha256Text("main"),
      createdAt: 140,
    };
    const command = {
      commandId: "resume-first",
      correlationId: "reply-inbox-1",
      actor: { kind: "user" as const, id: "user-1" },
      anchor,
      input: reply,
      availableAt: 140,
    };

    expect(() => service.resumeWaitingAttempt({
      ...command,
      commandId: "resume-tampered",
      anchor: `${anchor}x`,
    })).toThrow("waiting prompt anchor");
    const first = service.resumeWaitingAttempt(command);
    const replay = service.resumeWaitingAttempt(command);

    expect(replay).toEqual({ ...first, replayed: true });
    expect(value.store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
      status: "queued",
      waitingPromptId: null,
    });
    expect(value.store.getCodingWaitingPrompt(waitingPrompt.waitingPromptId))
      .toMatchObject({ state: "answered", answeredByInboxId: "reply-inbox-1" });
    expect(value.store.listCodingAttemptInputs(attempt.attemptId)).toHaveLength(2);
    expect(value.store.listPendingCodingScheduleIntents()).toHaveLength(1);
  });

  test("records activation resend approval before requeue and survives projection rebuild", async () => {
    const CodingCommandService = await loadCommandService();
    const value = fixture();
    const service = new CodingCommandService(value.store);
    service.admit(value.input);
    const attempt = value.input.attempt;
    const run = {
      runId: "run-activation-mismatch",
      attemptId: attempt.attemptId,
      generation: 1,
      replacesRunId: null,
      runtimeSessionId: "session-activation-mismatch",
      runtimeRunId: "runtime-run-before-activation-change",
      role: "parent" as const,
      status: "running" as const,
      authorityDigest: value.input.permissionSnapshot.snapshotDigest,
      effectiveInputDigest: value.input.taskSpec.specDigest,
      receipt: {},
      createdAt: 115,
      updatedAt: 115,
      endedAt: null,
    };
    service.startRun({
      commandId: "activation-run-start",
      correlationId: value.input.correlationId,
      actor: { kind: "executor", id: "aerie:test" },
      run,
    });
    service.observeTerminal({
      commandId: "activation-run-waiting",
      correlationId: value.input.correlationId,
      actor: { kind: "executor", id: "aerie:test" },
      attemptId: attempt.attemptId,
      runId: run.runId,
      status: "waiting_input",
      terminalDigest: "sha256:activation-mismatch",
      observedAt: 120,
    });
    service.settleAttempt({
      commandId: "activation-attempt-waiting",
      correlationId: value.input.correlationId,
      actor: { kind: "executor", id: "aerie:test" },
      attemptId: attempt.attemptId,
      decision: {
        lifecycle: "waiting_user",
        question: "Aerie Runtime changed; explicit operator approval is required",
      },
      endedAt: 120,
      waitingExpiresAt: 1_000,
    });
    const waiting = value.store.getCodingTaskAttempt(attempt.attemptId)!;
    const prompt = value.store.getCodingWaitingPrompt(waiting.waitingPromptId!)!;

    const approved = service.approveActivationResend({
      commandId: "approve-activation-resend",
      correlationId: value.input.correlationId,
      actor: { kind: "operator", id: "operator-1" },
      attemptId: attempt.attemptId,
      waitingPromptId: prompt.waitingPromptId,
      expectedAttemptRevision: waiting.revision,
      approvedSourceRunId: run.runtimeRunId,
      authorityDigest: value.input.permissionSnapshot.snapshotDigest,
      availableAt: 140,
    });
    expect(approved.result).toEqual({
      attemptId: attempt.attemptId,
      authorityDigest: value.input.permissionSnapshot.snapshotDigest,
    });
    expect(value.store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
      status: "queued",
      waitingPromptId: null,
      currentRunId: run.runId,
    });
    expect(value.store.getCodingWaitingPrompt(prompt.waitingPromptId)).toMatchObject({
      state: "answered",
      answeredByInboxId: null,
    });
    expect(value.store.getCodingPermissionSnapshot(
      value.input.permissionSnapshot.permissionSnapshotId,
    )?.snapshotDigest).toBe(value.input.permissionSnapshot.snapshotDigest);
    expect(value.store.domainEvents().readAggregate("coding_attempt", attempt.attemptId)
      .slice(-2).map((item) => item.eventType)).toEqual([
        "CodingActivationResendApproved",
        "CodingAttemptQueued",
      ]);

    value.store.projectionRunner().rebuild(codingEventProjector);
    expect(value.store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
      status: "queued",
      waitingPromptId: null,
      currentRunId: run.runId,
    });
    expect(value.store.getCodingPermissionSnapshot(
      value.input.permissionSnapshot.permissionSnapshotId,
    )?.snapshotDigest).toBe(value.input.permissionSnapshot.snapshotDigest);

    const replacementRun = {
      ...run,
      runId: "run-after-activation-approval",
      generation: 2,
      replacesRunId: run.runId,
      runtimeRunId: "runtime-run-after-activation-change",
      status: "running" as const,
      createdAt: 150,
      updatedAt: 150,
    };
    service.startRun({
      commandId: "activation-replacement-run-start",
      correlationId: value.input.correlationId,
      actor: { kind: "executor", id: "aerie:test" },
      run: replacementRun,
    });
    service.observeTerminal({
      commandId: "activation-replacement-run-completed",
      correlationId: value.input.correlationId,
      actor: { kind: "executor", id: "aerie:test" },
      attemptId: attempt.attemptId,
      runId: replacementRun.runId,
      status: "succeeded",
      terminalDigest: "sha256:activation-completed",
      observedAt: 160,
    });
    const completed = service.settleAttempt({
      commandId: "activation-attempt-completed",
      correlationId: value.input.correlationId,
      actor: { kind: "agent", id: "agent-1" },
      attemptId: attempt.attemptId,
      decision: {
        lifecycle: "completed",
        result: {
          quality: "complete",
          summary: "已在原只读权限下完成核查。",
          facts: ["权限摘要保持不变。"],
          evidence: [{
            kind: "source",
            label: "Source",
            locator: "src/example.ts",
            digest: "sha256:source",
          }],
          artifacts: [{
            kind: "comment",
            label: "审阅结论",
            reference: "result:review",
            digest: "sha256:review",
          }],
          gaps: [],
        },
      },
      endedAt: 160,
      waitingExpiresAt: 1_000,
    });
    expect(completed.result.deliveryId).not.toBe(
      `${attempt.attemptId}:delivery:terminal`,
    );
    expect(value.store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
      status: "completed",
      resultId: `${attempt.attemptId}:result`,
    });
    expect(value.store.listCodingTaskDeliveries(attempt.attemptId)
      .filter((delivery) => delivery.kind !== "acceptance")
      .map((delivery) => delivery.terminalStatus)).toEqual([
        "waiting_user",
        "completed",
      ]);
  });

  test("records Run observation before atomically publishing the completed result and terminal delivery", async () => {
    const CodingCommandService = await loadCommandService();
    const value = fixture();
    const service = new CodingCommandService(value.store);
    service.admit(value.input);
    const run = {
      runId: `${value.input.attempt.attemptId}:execution:1:parent:run-1`,
      attemptId: value.input.attempt.attemptId,
      generation: 1,
      replacesRunId: null,
      runtimeSessionId: "session-1",
      runtimeRunId: "run-1",
      role: "parent" as const,
      status: "running" as const,
      authorityDigest: value.input.permissionSnapshot.snapshotDigest,
      effectiveInputDigest: value.input.taskSpec.specDigest,
      receipt: {},
      createdAt: 120,
      updatedAt: 120,
      endedAt: null,
    };
    const startCommand = {
      commandId: `coding-run-start:${run.runId}`,
      correlationId: value.input.correlationId,
      actor: { kind: "executor" as const, id: "aerie:test" },
      run,
    };
    const started = service.startRun(startCommand);
    expect(service.startRun(startCommand)).toEqual({ ...started, replayed: true });
    const observeCommand = {
      commandId: `aerie-terminal:${run.runId}:sha256:terminal`,
      correlationId: value.input.correlationId,
      actor: { kind: "executor" as const, id: "aerie:test" },
      attemptId: run.attemptId,
      runId: run.runId,
      status: "succeeded" as const,
      terminalDigest: "sha256:terminal",
      observedAt: 130,
    };
    const observed = service.observeTerminal(observeCommand);
    expect(service.observeTerminal(observeCommand)).toEqual({ ...observed, replayed: true });
    expect(value.store.getCodingExecutionRun(run.runId)?.status).toBe("succeeded");
    expect(value.store.getCodingTaskAttempt(run.attemptId)?.status).toBe("running");

    const decision: CodingTerminalDecision = {
      lifecycle: "completed",
      result: {
        quality: "with_gaps",
        summary: "分析已完成。",
        facts: [],
        evidence: [],
        artifacts: [{ kind: "comment", label: "结论", reference: "result:analysis", digest: "sha256:artifact" }],
        gaps: ["source evidence unavailable"],
      },
    };
    const settled = service.settleAttempt({
      commandId: `coding-settle:${run.attemptId}:sha256:terminal`,
      correlationId: value.input.correlationId,
      actor: { kind: "agent", id: "agent-1" },
      attemptId: run.attemptId,
      decision,
      endedAt: 140,
      waitingExpiresAt: 1_000,
    });
    expect(service.settleAttempt({
      commandId: `coding-settle:${run.attemptId}:sha256:terminal`,
      correlationId: value.input.correlationId,
      actor: { kind: "agent", id: "agent-1" },
      attemptId: run.attemptId,
      decision,
      endedAt: 140,
      waitingExpiresAt: 1_000,
    })).toEqual({ ...settled, replayed: true });
    expect(value.store.getCodingTaskAttempt(run.attemptId)).toMatchObject({
      status: "completed",
      resultId: `${run.attemptId}:result`,
    });
    expect(value.store.getCodingTaskResult(`${run.attemptId}:result`)).toMatchObject({
      quality: "with_gaps",
      summary: "分析已完成。",
    });
    expect(value.store.getCodingTaskDelivery(`${run.attemptId}:delivery:terminal`)).toMatchObject({
      state: "pending",
      terminalStatus: "completed",
      resultId: `${run.attemptId}:result`,
    });
    expect(value.store.domainEvents().readAggregate("coding_attempt", run.attemptId)
      .map((event) => event.eventType)).toEqual([
        "CodingAttemptCreated",
        "CodingAttemptQueued",
        "CodingRunStarted",
        "CodingRunTerminalObserved",
        "CodingResultPublished",
        "CodingAttemptCompleted",
      ]);
  });

  test("publishes a waiting prompt and anchored terminal delivery without closing the logical task", async () => {
    const CodingCommandService = await loadCommandService();
    const value = fixture();
    const service = new CodingCommandService(value.store);
    service.admit(value.input);
    const run = {
      runId: `${value.input.attempt.attemptId}:execution:1:parent:waiting`,
      attemptId: value.input.attempt.attemptId,
      generation: 1,
      replacesRunId: null,
      runtimeSessionId: "session-1",
      runtimeRunId: "run-waiting",
      role: "parent" as const,
      status: "running" as const,
      authorityDigest: value.input.permissionSnapshot.snapshotDigest,
      effectiveInputDigest: value.input.taskSpec.specDigest,
      receipt: {},
      createdAt: 120,
      updatedAt: 120,
      endedAt: null,
    };
    service.startRun({
      commandId: "start-waiting",
      correlationId: value.input.correlationId,
      actor: { kind: "executor", id: "aerie:test" },
      run,
    });
    service.observeTerminal({
      commandId: "observe-waiting",
      correlationId: value.input.correlationId,
      actor: { kind: "executor", id: "aerie:test" },
      attemptId: run.attemptId,
      runId: run.runId,
      status: "waiting_input",
      terminalDigest: "sha256:waiting",
      observedAt: 130,
    });
    service.settleAttempt({
      commandId: "settle-waiting",
      correlationId: value.input.correlationId,
      actor: { kind: "agent", id: "agent-1" },
      attemptId: run.attemptId,
      decision: { lifecycle: "waiting_user", question: "请选择目标分支。" },
      endedAt: 140,
      waitingExpiresAt: 1_000,
    });
    expect(value.store.getCodingTaskAttempt(run.attemptId)).toMatchObject({
      status: "waiting_user",
    });
    expect(value.store.getLogicalCodingTask(value.input.task.taskId)?.status).toBe("open");
    expect(value.store.getCodingTaskDelivery(`${run.attemptId}:delivery:terminal`)).toMatchObject({
      terminalStatus: "waiting_user",
      state: "pending",
    });
  });
});
