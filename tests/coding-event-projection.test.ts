import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createCodingTaskResult,
  initialAttemptId,
  permissionSnapshotId,
  resultId,
  taskSpecId,
  type CodingAttemptInput,
  type CodingExecutionRun,
  type CodingPermissionSnapshot,
  type CodingTaskAttempt,
  type CodingTaskSpec,
  type LogicalCodingTask,
} from "../src/coding/task-attempt-model.ts";
import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import { WORKSPACE_SCHEMA_VERSION, WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { IntakeDecisionCommandService } from "../src/intake/intake-events.ts";
import { repairProjectionOnlyCodingContinuations } from "../src/coding/coding-event-repair.ts";
import { CodingCommandService } from "../src/coding/coding-command-service.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function loadProjection() {
  const eventPath = "../src/coding/coding-events.ts";
  const projectionPath = "../src/coding/coding-projection.ts";
  const verifierPath = "../src/coding/coding-projection-verifier.ts";
  const [eventModule, projectionModule, verifierModule] = await Promise.all([
    import(eventPath).catch(() => null),
    import(projectionPath).catch(() => null),
    import(verifierPath).catch(() => null),
  ]);
  expect(eventModule).not.toBeNull();
  expect(projectionModule).not.toBeNull();
  expect(verifierModule).not.toBeNull();
  if (
    eventModule === null ||
    projectionModule === null ||
    verifierModule === null
  ) {
    throw new Error("coding event projection modules are unavailable");
  }
  return { ...eventModule, ...projectionModule, ...verifierModule };
}

function openStore() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-events-"));
  roots.push(root);
  const installationId = crypto.randomUUID();
  return WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId,
    now: () => 200,
  });
}

function fixture(installationId: string) {
  const taskId = "task-1";
  const attemptId = initialAttemptId(taskId);
  const permissionWithoutDigest: Omit<CodingPermissionSnapshot, "snapshotDigest"> = {
    permissionSnapshotId: permissionSnapshotId(attemptId),
    attemptId,
    accessMode: "read_only",
    capabilities: ["coding"],
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
    codingWorkspaceId: "workspace-code",
    codingWorkspaceRevision: 1,
    codingWorkspaceRootDigest: "sha256:workspace-root",
    toolCatalogDigest: "sha256:tools",
    knowledgeRevisions: [],
    authorizedBy: "user-1",
    authorizedAt: 100,
    expiresAt: null,
  };
  const permission: CodingPermissionSnapshot = {
    ...permissionWithoutDigest,
    snapshotDigest: canonicalDigest(permissionWithoutDigest),
  };
  const task: LogicalCodingTask = {
    taskId,
    installationId,
    conversationSessionId: "conversation-session-1",
    sourceInboxId: "inbox-1",
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    actorId: "user-1",
    actorDisplayName: "User",
    intention: "解释代码代理架构",
    intentionDigest: sha256Text("解释代码代理架构"),
    codingWorkspaceId: "workspace-code",
    executionMode: "background",
    status: "open",
    latestAttemptId: attemptId,
    createdAt: 100,
    closedAt: null,
  };
  const attempt: CodingTaskAttempt = {
    attemptId,
    taskId,
    attemptNumber: 1,
    continuesAttemptId: null,
    status: "queued",
    taskSpecId: taskSpecId(attemptId),
    permissionSnapshotId: permission.permissionSnapshotId,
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
  const specWithoutDigest = {
    schemaVersion: "voxloom.coding-task-spec.v1" as const,
    taskSpecId: attempt.taskSpecId,
    taskId,
    attemptId,
    goal: task.intention,
    constraints: ["read only"],
    acceptanceCriteria: ["return grounded findings"],
    references: [],
    permissionSnapshot: permission,
    workspace: {
      workspaceId: "workspace-code",
      displayName: "VoxLoom",
      rootDigest: "sha256:workspace-root",
      worktreeMode: "none" as const,
    },
    requestedOutputs: ["answer", "comments"] as Array<"answer" | "comments">,
  };
  const taskSpec: CodingTaskSpec = {
    ...specWithoutDigest,
    specDigest: canonicalDigest(specWithoutDigest),
  };
  const initialInput: CodingAttemptInput = {
    attemptId,
    ordinal: 1,
    kind: "initial",
    waitingPromptId: null,
    sourceInboxId: task.sourceInboxId,
    content: task.intention,
    contentDigest: sha256Text(task.intention),
    createdAt: 100,
  };
  const run: CodingExecutionRun = {
    runId: "run-1",
    attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "session-1",
    runtimeRunId: "aerie-run-1",
    role: "child",
    status: "running",
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: taskSpec.specDigest,
    receipt: {},
    createdAt: 120,
    updatedAt: 120,
    endedAt: null,
  };
  const result = createCodingTaskResult({
    resultId: resultId(attemptId),
    attemptId,
    draft: {
      quality: "with_gaps",
      summary: "主 Agent 分发，Aerie 执行。",
      facts: ["消息交付不属于 Aerie。"],
      evidence: [],
      artifacts: [{
        kind: "comment",
        label: "Delegation finding",
        reference: "source:delegation",
        digest: "sha256:comment",
      }],
      gaps: ["缺少一条源码证据"],
    },
    createdAt: 140,
  });
  return { task, attempt, permission, taskSpec, initialInput, run, result };
}

function event(
  eventId: string,
  eventType: string,
  payload: Record<string, unknown>,
  occurredAt: number,
  causationEventId: string | null,
) {
  return {
    eventId,
    eventType,
    eventSchemaVersion: 1,
    occurredAt,
    actor: { kind: "agent" as const, id: "agent-1" },
    causationEventId,
    payload,
  };
}

describe("coding event projection", () => {
  test("rebuilds a completed task and preserves delivered acknowledgement state", async () => {
    const { codingEventProjector, verifyCodingProjection } = await loadProjection();
    const store = openStore();
    expect(store.identity().schemaVersion).toBe(WORKSPACE_SCHEMA_VERSION);
    const value = fixture(store.identity().installationId);
    const events = store.domainEvents();
    const acceptance = {
      deliveryId: "delivery-acceptance",
      attemptId: value.attempt.attemptId,
      resultId: null,
      terminalStatus: null,
      stage: "acceptance",
      channel: "dingtalk",
      targetConversationId: value.task.conversationId,
      sourceTransportMessageId: "source-message-1",
      providerIdempotencyKey: "delivery-acceptance",
      presentation: { kind: "text", text: "收到，已进入后台。", format: "text" },
      contentDigest: sha256Text("收到，已进入后台。"),
      createdAt: 100,
    };
    const terminal = {
      deliveryId: "delivery-terminal",
      attemptId: value.attempt.attemptId,
      resultId: value.result.resultId,
      terminalStatus: "completed",
      stage: "terminal",
      channel: "dingtalk",
      targetConversationId: value.task.conversationId,
      sourceTransportMessageId: "source-message-1",
      providerIdempotencyKey: "delivery-terminal",
      presentation: {
        kind: "result_card",
        title: "代码分析完成",
        body: value.result.summary,
        responseId: "response-terminal",
        feedback: ["positive", "negative"],
      },
      contentDigest: sha256Text(value.result.summary),
      createdAt: 140,
    };
    events.appendCommand({
      commandId: "command-admit",
      correlationId: "correlation-1",
      appends: [
        {
          aggregateType: "coding_task",
          aggregateId: value.task.taskId,
          expectedSequence: 0,
          events: [event("event-task", "CodingTaskAdmitted", {
            task: value.task,
            protocolVersion: 3,
            sourceTransportMessageId: "source-message-1",
            sourceMessageDigest: sha256Text("original message"),
          }, 100, null)],
        },
        {
          aggregateType: "coding_attempt",
          aggregateId: value.attempt.attemptId,
          expectedSequence: 0,
          events: [
            event("event-attempt", "CodingAttemptCreated", {
              attempt: value.attempt,
              permissionSnapshot: value.permission,
              taskSpec: value.taskSpec,
              initialInput: value.initialInput,
              references: [],
            }, 100, "event-task"),
            event("event-queued", "CodingAttemptQueued", {
              attemptId: value.attempt.attemptId,
              availableAt: 100,
            }, 100, "event-attempt"),
          ],
        },
        {
          aggregateType: "coding_delivery",
          aggregateId: acceptance.deliveryId,
          expectedSequence: 0,
          events: [event("event-ack-requested", "AcceptanceDeliveryRequested", {
            delivery: acceptance,
          }, 100, "event-attempt")],
        },
      ],
      result: { taskId: value.task.taskId, attemptId: value.attempt.attemptId },
    });
    events.appendCommand({
      commandId: "command-ack-delivered",
      correlationId: "correlation-1",
      appends: [{
        aggregateType: "coding_delivery",
        aggregateId: acceptance.deliveryId,
        expectedSequence: 1,
        events: [
          event("event-ack-started", "CodingDeliveryStarted", {
            deliveryId: acceptance.deliveryId,
            attemptNumber: 1,
            startedAt: 110,
            capabilitySnapshot: {
              nativeReply: false,
              finalizedResultCard: true,
              feedbackActions: true,
              templateRevision: "template-v1",
              templateDigest: "sha256:template",
            },
          }, 110, "event-ack-requested"),
          event("event-ack-succeeded", "CodingDeliverySucceeded", {
            deliveryId: acceptance.deliveryId,
            providerReceipt: "receipt-ack",
            providerMessageId: "provider-message-ack",
            deliveredAt: 111,
          }, 111, "event-ack-started"),
        ],
      }],
      result: { deliveryId: acceptance.deliveryId },
    });
    events.appendCommand({
      commandId: "command-complete",
      correlationId: "correlation-1",
      appends: [
        {
          aggregateType: "coding_attempt",
          aggregateId: value.attempt.attemptId,
          expectedSequence: 2,
          events: [
            event("event-run-started", "CodingRunStarted", { run: value.run }, 120, "event-queued"),
            event("event-run-terminal", "CodingRunTerminalObserved", {
              attemptId: value.attempt.attemptId,
              runId: value.run.runId,
              status: "succeeded",
              terminalContentId: "terminal-content-1",
              terminalDigest: "sha256:terminal",
              observedAt: 130,
            }, 130, "event-run-started"),
            event("event-result", "CodingResultPublished", { result: value.result }, 140, "event-run-terminal"),
            event("event-completed", "CodingAttemptCompleted", {
              attemptId: value.attempt.attemptId,
              endedAt: 140,
              reasonCode: "completed",
            }, 140, "event-result"),
          ],
        },
        {
          aggregateType: "coding_delivery",
          aggregateId: terminal.deliveryId,
          expectedSequence: 0,
          events: [event("event-terminal-requested", "TerminalDeliveryRequested", {
            delivery: terminal,
          }, 140, "event-completed")],
        },
      ],
      result: { resultId: value.result.resultId },
    });
    const runner = store.projectionRunner();

    expect(runner.catchUp(codingEventProjector, 2)).toEqual({
      applied: 11,
      position: 11,
    });
    expect(store.getLogicalCodingTask(value.task.taskId)?.status).toBe("closed");
    expect(store.getCodingTaskAttempt(value.attempt.attemptId)).toMatchObject({
      status: "completed",
      resultId: value.result.resultId,
      currentRunId: value.run.runId,
    });
    expect(store.getCodingExecutionRun(value.run.runId)?.status).toBe("succeeded");
    expect(store.getCodingTaskResult(value.result.resultId)).toEqual(value.result);
    expect(store.getCodingTaskDelivery(acceptance.deliveryId)).toMatchObject({
      state: "delivered",
      providerReceipt: "receipt-ack",
      attemptCount: 1,
    });
    expect(store.getCodingTaskDelivery(terminal.deliveryId)?.state).toBe("pending");
    expect(store.listConversationMessages()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        retentionKey: `inbound:${value.task.sourceInboxId}`,
        direction: "inbound",
        actorId: value.task.actorId,
      }),
      expect.objectContaining({
        retentionKey: `coding-ack:${value.attempt.attemptId}`,
        direction: "assistant",
      }),
      expect.objectContaining({
        retentionKey: `coding-result:${value.result.resultId}`,
        direction: "assistant",
        text: expect.stringContaining("质量: with_gaps"),
      }),
    ]));
    const liveCheckpoint = events.loadCheckpoint(codingEventProjector.name);
    expect(liveCheckpoint).not.toBeNull();
    if (liveCheckpoint === null) throw new Error("coding projection checkpoint is missing");

    expect(verifyCodingProjection(store)).toMatchObject({
      schemaVersion: "voxloom.coding-projection-verification.v1",
      installationId: store.identity().installationId,
      livePosition: 11,
      shadowPosition: 11,
      liveDigest: liveCheckpoint.stateDigest,
      shadowDigest: liveCheckpoint.stateDigest,
      matches: true,
    });

    const rebuilt = runner.rebuild(codingEventProjector, 3);

    expect(rebuilt).toEqual({ position: 11, digest: liveCheckpoint.stateDigest });
    expect(store.getCodingTaskDelivery(acceptance.deliveryId)?.state).toBe(
      "delivered",
    );
    expect(store.getCodingTaskDelivery(terminal.deliveryId)?.state).toBe("pending");
    expect(store.listConversationMessages().map((message) => message.retentionKey))
      .toEqual([
        `inbound:${value.task.sourceInboxId}`,
        `coding-ack:${value.attempt.attemptId}`,
        `coding-result:${value.result.resultId}`,
      ]);
    store.close();
  });

  test("rejects an unknown coding event schema without advancing its checkpoint", async () => {
    const { codingEventProjector } = await loadProjection();
    const store = openStore();
    store.domainEvents().appendCommand({
      commandId: "command-unknown",
      correlationId: "correlation-1",
      appends: [{
        aggregateType: "coding_task",
        aggregateId: "task-unknown",
        expectedSequence: 0,
        events: [{
          ...event("event-unknown", "CodingTaskAdmitted", {}, 100, null),
          eventSchemaVersion: 99,
        }],
      }],
      result: { taskId: "task-unknown" },
    });

    expect(() => store.projectionRunner().catchUp(codingEventProjector)).toThrow(
      "unsupported coding event schema version",
    );
    expect(store.domainEvents().loadCheckpoint(codingEventProjector.name)).toBeNull();
    store.close();
  });

  test("records CodingTaskDelegated as ledger-only without disturbing the projection", async () => {
    const { codingEventProjector } = await loadProjection();
    const store = openStore();
    const value = fixture(store.identity().installationId);
    const events = store.domainEvents();
    events.appendCommand({
      commandId: "command-admit-delegate",
      correlationId: "correlation-delegate",
      appends: [
        {
          aggregateType: "coding_task",
          aggregateId: value.task.taskId,
          expectedSequence: 0,
          events: [event("event-task", "CodingTaskAdmitted", {
            task: value.task,
            protocolVersion: 3,
            sourceTransportMessageId: "source-message-1",
            sourceMessageDigest: sha256Text("original message"),
          }, 100, null)],
        },
        {
          aggregateType: "coding_attempt",
          aggregateId: value.attempt.attemptId,
          expectedSequence: 0,
          events: [event("event-attempt", "CodingAttemptCreated", {
            attempt: value.attempt,
            permissionSnapshot: value.permission,
            taskSpec: value.taskSpec,
            initialInput: value.initialInput,
            references: [],
          }, 100, "event-task")],
        },
      ],
      result: { taskId: value.task.taskId },
    });
    store.projectionRunner().catchUp(codingEventProjector);
    const before = events.loadCheckpoint(codingEventProjector.name);
    expect(before).not.toBeNull();
    if (before === null) throw new Error("checkpoint missing before delegation");

    events.appendCommand({
      commandId: "command-delegated",
      correlationId: "correlation-delegate",
      appends: [{
        aggregateType: "coding_task",
        aggregateId: value.task.taskId,
        expectedSequence: 1,
        events: [event("event-delegated", "CodingTaskDelegated", {
          taskId: value.task.taskId,
          attemptId: value.attempt.attemptId,
          delegateAgentId: "agent-facade",
          delegateDisplayName: "研发喵",
          qcaAgentId: "agent_00oavddqqlxq8xzqrxqx",
          qcaAgentVersion: 3,
          qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
          qcaSessionId: "sess_00oavddqqlxq8xzqrxqx",
          delegatedAt: 105,
        }, 105, "event-task")],
      }],
      result: { taskId: value.task.taskId },
    });
    store.projectionRunner().catchUp(codingEventProjector);
    const after = events.loadCheckpoint(codingEventProjector.name);
    expect(after).not.toBeNull();
    if (after === null) throw new Error("checkpoint missing after delegation");
    expect(after.globalPosition).toBe(before.globalPosition + 1);
    expect(after.stateDigest).toBe(before.stateDigest);
    store.close();
  });

  test("repairs a projection-only continuation after its run observations", async () => {
    const { codingEventProjector, verifyCodingProjection } = await loadProjection();
    const store = openStore();
    const value = fixture(store.identity().installationId);
    store.domainEvents().appendCommand({
      commandId: "repair-admit",
      correlationId: value.task.taskId,
      appends: [
        {
          aggregateType: "coding_task",
          aggregateId: value.task.taskId,
          expectedSequence: 0,
          events: [event("repair-task", "CodingTaskAdmitted", {
            task: value.task,
            protocolVersion: 3,
            sourceTransportMessageId: "source-message-repair",
            sourceMessageDigest: sha256Text("repair request"),
          }, 100, null)],
        },
        {
          aggregateType: "coding_attempt",
          aggregateId: value.attempt.attemptId,
          expectedSequence: 0,
          events: [
            event("repair-first-created", "CodingAttemptCreated", {
              attempt: value.attempt,
              permissionSnapshot: value.permission,
              taskSpec: value.taskSpec,
              initialInput: value.initialInput,
              references: [],
            }, 100, "repair-task"),
            event("repair-first-queued", "CodingAttemptQueued", {
              attemptId: value.attempt.attemptId,
              availableAt: 100,
            }, 100, "repair-first-created"),
          ],
        },
      ],
      result: { taskId: value.task.taskId },
    });
    store.projectionRunner().catchUp(codingEventProjector);
    const firstRunning = store.transitionCodingTaskAttempt({
      attemptId: value.attempt.attemptId,
      expectedRevision: 1,
      expectedStatus: "queued",
      nextStatus: "running",
      updatedAt: 120,
      patch: { startedAt: 120 },
    });
    const firstFailed = store.finishCodingTaskAttempt({
      attemptId: value.attempt.attemptId,
      expectedRevision: firstRunning.revision,
      expectedStatus: "running",
      nextStatus: "failed",
      endedAt: 130,
    });
    const secondAttemptId = `${value.task.taskId}:attempt:2`;
    const permissionContent = {
      ...value.permission,
      permissionSnapshotId: permissionSnapshotId(secondAttemptId),
      attemptId: secondAttemptId,
      authorizedAt: 140,
    };
    const { snapshotDigest: _oldPermissionDigest, ...permissionWithoutDigest } =
      permissionContent;
    const secondPermission = {
      ...permissionWithoutDigest,
      snapshotDigest: canonicalDigest(permissionWithoutDigest),
    };
    const secondAttempt: CodingTaskAttempt = {
      ...value.attempt,
      attemptId: secondAttemptId,
      attemptNumber: 2,
      continuesAttemptId: value.attempt.attemptId,
      taskSpecId: taskSpecId(secondAttemptId),
      permissionSnapshotId: secondPermission.permissionSnapshotId,
      queuedAt: 140,
      updatedAt: 140,
    };
    const specContent = {
      ...value.taskSpec,
      taskSpecId: secondAttempt.taskSpecId,
      attemptId: secondAttemptId,
      permissionSnapshot: secondPermission,
    };
    const { specDigest: _oldSpecDigest, ...specWithoutDigest } = specContent;
    const secondSpec = {
      ...specWithoutDigest,
      specDigest: canonicalDigest(specWithoutDigest),
    };
    const secondInput = {
      ...value.initialInput,
      attemptId: secondAttemptId,
      createdAt: 140,
    };
    const acceptanceContent = "已创建新的编程任务尝试。";
    store.admitCodingTaskContinuation({
      taskId: value.task.taskId,
      predecessorAttemptId: firstFailed.attemptId,
      expectedPredecessorRevision: firstFailed.revision,
      attempt: secondAttempt,
      permission: secondPermission,
      spec: secondSpec,
      references: [],
      initialInput: secondInput,
      acceptanceDelivery: {
        deliveryId: `${secondAttemptId}:delivery:acceptance`,
        attemptId: secondAttemptId,
        kind: "acceptance",
        resultId: null,
        terminalStatus: null,
        state: "dead_letter",
        content: acceptanceContent,
        contentDigest: sha256Text(acceptanceContent),
        providerReceipt: "",
        attemptCount: 5,
        lastError: "legacy delivery failed",
        revision: 6,
        createdAt: 140,
        updatedAt: 145,
      },
      scheduleAvailableAt: 140,
    });
    const secondRun = {
      ...value.run,
      runId: `${secondAttemptId}:run:1`,
      attemptId: secondAttemptId,
      status: "running" as const,
      authorityDigest: secondPermission.snapshotDigest,
      createdAt: 150,
      updatedAt: 150,
    };
    store.domainEvents().appendCommand({
      commandId: "repair-orphan-run",
      correlationId: value.task.taskId,
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: secondAttemptId,
        expectedSequence: 0,
        events: [
          event("repair-run-started", "CodingRunStarted", { run: secondRun }, 150, null),
          event("repair-run-terminal", "CodingRunTerminalObserved", {
            attemptId: secondAttemptId,
            runId: secondRun.runId,
            status: "failed",
            terminalContentId: "repair-terminal",
            terminalDigest: "sha256:repair-terminal",
            observedAt: 160,
          }, 160, "repair-run-started"),
        ],
      }],
      result: { runId: secondRun.runId },
    });

    expect(repairProjectionOnlyCodingContinuations(store, "dingtalk")).toEqual([
      expect.objectContaining({ attemptId: secondAttemptId }),
    ]);
    store.projectionRunner().rebuild(codingEventProjector);

    expect(store.getCodingTaskAttempt(secondAttemptId)).toMatchObject({
      status: "running",
      currentRunId: secondRun.runId,
    });
    expect(store.getCodingExecutionRun(secondRun.runId)?.status).toBe("failed");
    expect(store.getCodingTaskDelivery(`${secondAttemptId}:delivery:acceptance`))
      .toMatchObject({ state: "pending", attemptCount: 0 });

    expect(store.domainEvents().readAggregate("coding_attempt", secondAttemptId)
      .map((item) => item.eventType)).toEqual([
        "CodingRunStarted",
        "CodingRunTerminalObserved",
        "CodingAttemptCreated",
        "CodingAttemptQueued",
      ]);
    new CodingCommandService(store).settleAttempt({
      commandId: "repair-settle-failed",
      correlationId: value.task.taskId,
      actor: { kind: "agent", id: "agent-1" },
      attemptId: secondAttemptId,
      decision: {
        lifecycle: "failed",
        code: "coding_executor_failed",
        message: "recovered terminal Run",
        retryable: false,
      },
      endedAt: 170,
      waitingExpiresAt: 1_000,
    });
    expect(store.getCodingTaskAttempt(secondAttemptId)).toMatchObject({
      status: "failed",
      endedAt: 170,
    });
    expect(store.getCodingTaskDelivery(`${secondAttemptId}:delivery:terminal`))
      .toMatchObject({ state: "pending", terminalStatus: "failed" });
    expect(verifyCodingProjection(store).matches).toBeTrue();
    store.close();
  });

  test("coding and intake projectors independently consume one interleaved stream", async () => {
    const { codingEventProjector, verifyCodingProjection } = await loadProjection();
    const store = openStore();
    new IntakeDecisionCommandService(store, { now: () => 100 }).recordSuccess({ sourceForgetEpoch: 0,
      inboxId: "inbox-intake",
      correlationId: "inbox-intake",
      agentId: "agent-1",
      decision: {
        schemaVersion: "voxloom.intake-decision.v1",
        status: "ready",
        route: "sync_answer",
        confidence: 0.99,
        source: "model",
      },
      effectiveHandling: "sync_answer",
      modelId: "fixture:model",
      latencyMs: 20,
    });

    expect(store.projectionRunner().catchUp(codingEventProjector)).toEqual({
      applied: 1,
      position: 1,
    });
    expect(verifyCodingProjection(store)).toMatchObject({
      matches: true,
      livePosition: 1,
      shadowPosition: 1,
      intakeProjection: {
        livePosition: 1,
        shadowPosition: 1,
        matches: true,
      },
    });
    store.close();
  });
});
