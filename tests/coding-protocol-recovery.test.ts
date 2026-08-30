import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChannelCapabilities, FinalizedSend, SendReceipt } from "../src/channels/contracts.ts";
import { ChannelSendError } from "../src/channels/contracts.ts";
import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import { CodingCommandService } from "../src/coding/coding-command-service.ts";
import { CodingDeliveryCommandService } from "../src/coding/delivery-command-service.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { verifyCodingProjection } from "../src/coding/coding-projection-verifier.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import type { CodingExecutionRun } from "../src/coding/task-attempt-model.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function capabilities(): ChannelCapabilities {
  return {
    reaction: true,
    streamingMessage: true,
    directSend: true,
    nativeReply: true,
    finalizedResultCard: true,
    feedbackActions: true,
    templateRevision: "recovery-v1",
    templateDigest: sha256Text("recovery-template"),
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-protocol-recovery-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-protocol-recovery-code-"));
  roots.push(root, codeRoot);
  const registryPath = join(root, "registry.sqlite");
  const workspacesDir = join(root, "workspaces");
  let registry = Registry.open(registryPath);
  let workspaces = new WorkspaceManager(workspacesDir);
  const agent = registry.createAgent({
    displayName: "Builder",
    instructions: "Inspect code and report evidence.",
    modelId: "fixture:model",
    capabilityPacks: ["assistant", "coding"],
    codingExecutionMode: "background",
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
  });
  registry.createConnection({
    connectionId: "connection-1",
    displayName: "DingTalk",
    clientId: `app-${crypto.randomUUID()}`,
    robotCode: "robot-1",
    secretRef: "dingtalk/connection-1",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    displayName: "Engineering",
    seenAt: 1,
  });
  const codingWorkspace = registry.createCodingWorkspace({
    displayName: "Repository",
    rootPath: codeRoot,
  });
  const installation = registry.bindGroup(
    "connection-1",
    "conversation-1",
    agent.agentId,
    null,
    { codingWorkspaceId: codingWorkspace.codingWorkspaceId },
  );

  function reopen() {
    workspaces.close();
    registry.close();
    registry = Registry.open(registryPath);
    workspaces = new WorkspaceManager(workspacesDir);
  }

  function accept(transportEventId = "source-message-1") {
    return registry.acceptEvent({
      provider: "dingtalk",
      connectionId: "connection-1",
      transportEventId,
      conversationId: "conversation-1",
      conversationKind: "group",
      conversationTitle: "Engineering",
      senderId: "user-1",
      senderDisplayName: "User",
      mentioned: true,
      messageType: "text",
      text: "解释 Coding Agent 的后台协议",
      occurredAt: 90,
      receivedAt: 91,
    });
  }

  function admit() {
    const accepted = accept();
    const currentInstallation = registry.getInstallation(installation.installationId)!;
    const admitted = new CodingTaskService(registry, workspaces, {
      executorKind: "aerie",
      executorIdentity: "aerie:test",
    }).admit({
      installation: currentInstallation,
      inbox: registry.getInbox(accepted.inboxId)!,
      agent: registry.getAgent(agent.agentId)!,
      codingWorkspace: registry.getCodingWorkspace(codingWorkspace.codingWorkspaceId)!,
      acknowledgement: "收到，任务已经交给后台 Coding Agent。",
      eventSourced: true,
      messageProtocolVersion: 2,
      requiresWrite: false,
      admittedAt: 100,
    });
    const store = workspaces.open(currentInstallation);
    const task = store.getLogicalCodingTask(admitted.taskId)!;
    const attempt = store.getCodingTaskAttempt(task.latestAttemptId)!;
    return { accepted, admitted, installation: currentInstallation, store, task, attempt };
  }

  function reconcile(now = 101) {
    return new CodingTaskOutboxReconciler({ registry, workspaces })
      .reconcileInstallation(registry.getInstallation(installation.installationId)!, now);
  }

  return {
    get registry() { return registry; },
    get workspaces() { return workspaces; },
    installationId: installation.installationId,
    accept,
    admit,
    reconcile,
    reopen,
  };
}

function runFor(store: ReturnType<ReturnType<typeof fixture>["admit"]>["store"], attemptId: string): CodingExecutionRun {
  const attempt = store.getCodingTaskAttempt(attemptId)!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  return {
    runId: `${attemptId}:execution:1:parent:run-1`,
    attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "session-1",
    runtimeRunId: "run-1",
    role: "parent",
    status: "running",
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: sha256Text("effective-input"),
    receipt: {},
    createdAt: 110,
    updatedAt: 110,
    endedAt: null,
  };
}

function startAndObserve(store: ReturnType<ReturnType<typeof fixture>["admit"]>["store"], taskId: string, attemptId: string) {
  const commands = new CodingCommandService(store);
  const run = runFor(store, attemptId);
  commands.startRun({
    commandId: `${attemptId}:start`,
    correlationId: taskId,
    actor: { kind: "executor", id: "aerie:test" },
    run,
  });
  commands.observeTerminal({
    commandId: `${attemptId}:terminal`,
    correlationId: taskId,
    actor: { kind: "executor", id: "aerie:test" },
    attemptId,
    runId: run.runId,
    status: "succeeded",
    terminalDigest: sha256Text("terminal"),
    observedAt: 120,
  });
  return { commands, run };
}

function settleCompleted(commands: CodingCommandService, taskId: string, attemptId: string) {
  return commands.settleAttempt({
    commandId: `${attemptId}:settle`,
    correlationId: taskId,
    actor: { kind: "agent", id: "agent-1" },
    attemptId,
    decision: {
      lifecycle: "completed",
      result: {
        quality: "complete",
        summary: "后台协议已经验证完成。",
        facts: ["事件可以重放"],
        evidence: [],
        artifacts: [],
        gaps: [],
      },
    },
    endedAt: 130,
    waitingExpiresAt: 1_000,
  });
}

function providerWithIdempotency(crashKey: string | null = null) {
  const visible = new Map<string, string>();
  const calls: FinalizedSend[] = [];
  let crashed = false;
  return {
    visible,
    calls,
    port: {
      health: () => ({ state: "ready" as const, detail: "", updatedAt: 100 }),
      capabilities,
      async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
        calls.push(input);
        const providerMessageId = visible.get(input.idempotencyKey) ??
          `provider:${input.idempotencyKey}`;
        visible.set(input.idempotencyKey, providerMessageId);
        if (!crashed && input.idempotencyKey === crashKey) {
          crashed = true;
          throw new ChannelSendError("transient", "crash_after_provider_acceptance");
        }
        return { providerMessageId, mode: "native_reply" };
      },
    },
  };
}

function deliveryService(value: ReturnType<typeof fixture>, port: ReturnType<typeof providerWithIdempotency>["port"], workerId: string) {
  return new CodingDeliveryCommandService({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: port,
    workerId,
    leaseMs: 100,
    maxAttempts: 3,
  });
}

describe("coding protocol crash recovery", () => {
  test("deduplicates restart after inbound acceptance", () => {
    const value = fixture();
    const first = value.accept();
    value.reopen();
    const duplicate = value.accept();
    expect(duplicate).toEqual({ inboxId: first.inboxId, inserted: false });
    expect(value.registry.count("inbox")).toBe(1);
  });

  test("replays task admission event append as one task and one attempt", () => {
    const value = fixture();
    const admitted = value.admit();
    value.reopen();
    const replay = value.admit();
    const store = value.workspaces.open(replay.installation);
    expect(replay.admitted.taskId).toBe(admitted.admitted.taskId);
    expect(store.count("coding_tasks_v2")).toBe(1);
    expect(store.count("coding_task_attempts")).toBe(1);
    expect(store.count("coding_task_deliveries")).toBe(1);
    expect(verifyCodingProjection(store).matches).toBeTrue();
  });

  test("retries provider acceptance with one stable visible identity after receipt loss", async () => {
    const value = fixture();
    const admitted = value.admit();
    value.reconcile();
    const deliveryId = `${admitted.attempt.attemptId}:delivery:acceptance`;
    const provider = providerWithIdempotency(deliveryId);
    await deliveryService(value, provider.port, "worker-1").deliverNow(deliveryId, 110);
    value.reopen();
    await deliveryService(value, provider.port, "worker-2").deliverNow(deliveryId, 1_110);
    const store = value.workspaces.open(value.registry.getInstallation(value.installationId)!);
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([deliveryId, deliveryId]);
    expect(provider.visible).toHaveLength(1);
    expect(store.getCodingTaskDelivery(deliveryId)?.state).toBe("delivered");
    expect(verifyCodingProjection(store).matches).toBeTrue();
  });

  test("reopens after Aerie start without creating another execution generation", () => {
    const value = fixture();
    const admitted = value.admit();
    const run = runFor(admitted.store, admitted.attempt.attemptId);
    new CodingCommandService(admitted.store).startRun({
      commandId: `${admitted.attempt.attemptId}:start`,
      correlationId: admitted.task.taskId,
      actor: { kind: "executor", id: "aerie:test" },
      run,
    });
    value.reopen();
    const store = value.workspaces.open(value.registry.getInstallation(value.installationId)!);
    const replay = new CodingCommandService(store).startRun({
      commandId: `${admitted.attempt.attemptId}:start`,
      correlationId: admitted.task.taskId,
      actor: { kind: "executor", id: "aerie:test" },
      run,
    });
    expect(replay.replayed).toBeTrue();
    expect(store.listCodingExecutionRuns(admitted.attempt.attemptId)).toHaveLength(1);
    expect(store.getCodingTaskAttempt(admitted.attempt.attemptId)?.status).toBe("running");
  });

  test("preserves terminal Aerie observation until result reduction resumes", () => {
    const value = fixture();
    const admitted = value.admit();
    const { run } = startAndObserve(admitted.store, admitted.task.taskId, admitted.attempt.attemptId);
    value.reopen();
    const store = value.workspaces.open(value.registry.getInstallation(value.installationId)!);
    expect(store.getCodingExecutionRun(run.runId)?.status).toBe("succeeded");
    const settled = settleCompleted(
      new CodingCommandService(store),
      admitted.task.taskId,
      admitted.attempt.attemptId,
    );
    expect(settled.result.resultId).not.toBeNull();
    expect(store.getCodingTaskAttempt(admitted.attempt.attemptId)?.status).toBe("completed");
  });

  test("materializes terminal delivery after result publication and restart", () => {
    const value = fixture();
    const admitted = value.admit();
    const { commands } = startAndObserve(admitted.store, admitted.task.taskId, admitted.attempt.attemptId);
    const settled = settleCompleted(commands, admitted.task.taskId, admitted.attempt.attemptId);
    expect(value.registry.getCodingDeliverySchedule(settled.result.deliveryId)).toBeNull();
    value.reopen();
    value.reconcile(140);
    expect(value.registry.getCodingDeliverySchedule(settled.result.deliveryId)).toMatchObject({
      deliveryId: settled.result.deliveryId,
      status: "pending",
    });
  });

  test("retries terminal provider send without a second visible result", async () => {
    const value = fixture();
    const admitted = value.admit();
    value.reconcile();
    const provider = providerWithIdempotency(null);
    const acceptanceId = `${admitted.attempt.attemptId}:delivery:acceptance`;
    await deliveryService(value, provider.port, "acceptance-worker")
      .deliverNow(acceptanceId, 110);
    const { commands } = startAndObserve(admitted.store, admitted.task.taskId, admitted.attempt.attemptId);
    const settled = settleCompleted(commands, admitted.task.taskId, admitted.attempt.attemptId);
    value.reconcile(140);
    const crashing = providerWithIdempotency(settled.result.deliveryId);
    await deliveryService(value, crashing.port, "terminal-worker-1")
      .deliverNow(settled.result.deliveryId, 150);
    value.reopen();
    await deliveryService(value, crashing.port, "terminal-worker-2")
      .deliverNow(settled.result.deliveryId, 1_150);
    const store = value.workspaces.open(value.registry.getInstallation(value.installationId)!);
    expect(crashing.visible).toHaveLength(1);
    expect(crashing.calls).toHaveLength(2);
    expect(store.getCodingTaskDelivery(settled.result.deliveryId)?.state).toBe("delivered");
    expect(store.getCodingTaskAttempt(admitted.attempt.attemptId)?.status).toBe("completed");
  });

  test("rebuilds feedback and current reaction after event append without projection", async () => {
    const value = fixture();
    const admitted = value.admit();
    value.reconcile();
    const provider = providerWithIdempotency(null);
    const acceptanceId = `${admitted.attempt.attemptId}:delivery:acceptance`;
    await deliveryService(value, provider.port, "acceptance-worker")
      .deliverNow(acceptanceId, 110);
    const { commands } = startAndObserve(admitted.store, admitted.task.taskId, admitted.attempt.attemptId);
    const settled = settleCompleted(commands, admitted.task.taskId, admitted.attempt.attemptId);
    value.reconcile(140);
    await deliveryService(value, provider.port, "terminal-worker")
      .deliverNow(settled.result.deliveryId, 150);
    const schedule = value.registry.getCodingDeliverySchedule(settled.result.deliveryId)!;
    const feedback = {
      feedbackId: "coding-feedback:feedback-1",
      responseId: schedule.responseId,
      sourceInboxId: admitted.task.sourceInboxId,
      provider: "dingtalk" as const,
      attemptId: admitted.attempt.attemptId,
      resultId: settled.result.resultId,
      deliveryId: settled.result.deliveryId,
      actorId: "user-1",
      reaction: "positive" as const,
      comment: null,
      providerEventId: "feedback-1",
      createdAt: 160,
    };
    admitted.store.domainEvents().appendCommand({
      commandId: "feedback-1",
      correlationId: admitted.task.taskId,
      appends: [{
        aggregateType: "coding_feedback",
        aggregateId: "feedback-1",
        expectedSequence: 0,
        events: [{
          eventId: "feedback-1:recorded",
          eventType: "CodingFeedbackRecorded",
          eventSchemaVersion: 1,
          occurredAt: 160,
          actor: { kind: "user", id: "user-1" },
          causationEventId: admitted.store.domainEvents()
            .readAggregate("coding_delivery", settled.result.deliveryId).at(-1)!.eventId,
          payload: { feedback },
        }],
      }],
      result: { feedbackId: feedback.feedbackId },
    });
    expect(admitted.store.count("feedback_events")).toBe(0);
    value.reopen();
    const store = value.workspaces.open(value.registry.getInstallation(value.installationId)!);
    store.projectionRunner().catchUp(codingEventProjector);
    expect(store.count("feedback_events")).toBe(1);
    expect(store.count("response_feedback")).toBe(1);
    expect(store.getResponseFeedback(schedule.responseId, "user-1")?.sentiment).toBe("positive");
    expect(verifyCodingProjection(store).matches).toBeTrue();
  });
});
