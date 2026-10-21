import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ChannelCapabilities,
  FinalizedSend,
  MessageTarget,
  SendReceipt,
} from "../src/channels/contracts.ts";
import { ChannelSendError } from "../src/channels/contracts.ts";
import { CodingCommandService } from "../src/coding/coding-command-service.ts";
import { CodingNotificationScheduler } from "../src/coding/notification-service.ts";
import { CodingTaskScheduler } from "../src/coding/task-scheduler.ts";
import { CodingDeliveryCommandService } from "../src/coding/delivery-command-service.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];
const registries: Registry[] = [];
const managers: WorkspaceManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.close();
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(eventSourced = true) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-delivery-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-delivery-repo-"));
  roots.push(root, codeRoot);
  const registry = Registry.open(join(root, "registry.sqlite"));
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  registries.push(registry);
  managers.push(workspaces);
  const agent = registry.createAgent({
    displayName: "Builder",
    instructions: "Inspect code and report evidence.",
    modelId: "fixture:model",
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
    {},
  );
  const accepted = registry.acceptEvent({
    provider: "dingtalk",
    connectionId: "connection-1",
    transportEventId: "source-message-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    conversationTitle: "Engineering",
    senderId: "actor-1",
    senderDisplayName: "User",
    mentioned: true,
    messageType: "text",
    text: "解释当前 Coding Task 的架构",
    occurredAt: 90,
    receivedAt: 91,
  });
  const inbox = registry.getInbox(accepted.inboxId)!;
  const admitted = new CodingTaskService(registry, workspaces, {
    executorKind: "aerie",
    executorIdentity: "aerie:test",
  }).admit({
    installation,
    inbox,
    agent,
    codingWorkspace,
    acknowledgement: "收到，已经交给后台 Coding Agent。",
    eventSourced,
    messageProtocolVersion: 2,
    requiresWrite: false,
    admittedAt: 100,
  });
  const store = workspaces.open(installation);
  const logical = store.getLogicalCodingTask(admitted.taskId)!;
  const attempt = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  new CodingTaskOutboxReconciler({ registry, workspaces })
    .reconcileInstallation(installation, 101);
  return { registry, workspaces, installation, store, admitted, attempt };
}

function provider(capability?: Partial<ChannelCapabilities>) {
  const sends: FinalizedSend[] = [];
  const legacySends: Array<{ target: MessageTarget }> = [];
  return {
    sends,
    legacySends,
    port: {
      health: () => ({ state: "ready" as const, detail: "", updatedAt: 100 }),
      capabilities: (): ChannelCapabilities => ({
        reaction: true,
        streamingMessage: true,
        directSend: true,
        nativeReply: true,
        finalizedResultCard: true,
        feedbackActions: true,
        templateRevision: "fixture-v1",
        templateDigest: "sha256:fixture-template",
        ...capability,
      }),
      async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
        sends.push(input);
        return { providerMessageId: `provider-${sends.length}`, mode: "native_reply" };
      },
      async send(target: MessageTarget): Promise<SendReceipt> {
        legacySends.push({ target });
        return { providerMessageId: "legacy", mode: "proactive" };
      },
    },
  };
}

test("two concurrent owners create one provider-visible acknowledgement anchored to the source message", async () => {
  const value = fixture();
  const channel = provider();
  const options = {
    registry: value.registry,
    workspaces: value.workspaces,
    channels: channel.port,
    workerId: "delivery-worker",
    leaseMs: 1_000,
    maxAttempts: 3,
  };
  const first = new CodingDeliveryCommandService(options);
  const second = new CodingDeliveryCommandService({ ...options, workerId: "delivery-worker-2" });

  await Promise.all([first.tick(110), second.tick(110)]);

  expect(channel.sends).toHaveLength(1);
  expect(channel.legacySends).toHaveLength(0);
  expect(channel.sends[0]).toMatchObject({
    idempotencyKey: `${value.attempt.attemptId}:delivery:acceptance`,
    replyToMessageId: "source-message-1",
    presentation: { kind: "text" },
  });
  expect(value.store.domainEvents().readAggregate(
    "coding_delivery",
    `${value.attempt.attemptId}:delivery:acceptance`,
  ).map((event) => event.eventType)).toEqual([
    "AcceptanceDeliveryRequested",
    "CodingDeliveryStarted",
    "CodingDeliverySucceeded",
  ]);
});

test("an unverified finalized card falls back to one readable text reply before provider send", async () => {
  const value = fixture();
  const commands = new CodingCommandService(value.store);
  const permission = value.store.getCodingPermissionSnapshot(
    value.attempt.permissionSnapshotId,
  )!;
  const run = {
    runId: `${value.attempt.attemptId}:execution:1:parent:run-1`,
    attemptId: value.attempt.attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "session-1",
    runtimeRunId: "run-1",
    role: "parent" as const,
    status: "running" as const,
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: "sha256:input",
    receipt: {},
    createdAt: 110,
    updatedAt: 110,
    endedAt: null,
  };
  commands.startRun({
    commandId: "run-start",
    correlationId: value.admitted.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    run,
  });
  commands.observeTerminal({
    commandId: "run-terminal",
    correlationId: value.admitted.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    attemptId: value.attempt.attemptId,
    runId: run.runId,
    status: "succeeded",
    terminalDigest: "sha256:terminal",
    observedAt: 120,
  });
  commands.settleAttempt({
    commandId: "settle-completed",
    correlationId: value.admitted.taskId,
    actor: { kind: "agent", id: "agent-1" },
    attemptId: value.attempt.attemptId,
    decision: {
      lifecycle: "completed",
      result: {
        quality: "with_gaps",
        summary: "确认主 Agent 负责记忆，Aerie 只执行单个 TaskSpec。",
        facts: ["通知状态与执行状态分离。"],
        evidence: [],
        artifacts: [{
          kind: "comment",
          label: "架构说明",
          reference: "result:architecture",
          digest: "sha256:artifact",
        }],
        gaps: ["缺少源码证据"],
      },
    },
    endedAt: 130,
    waitingExpiresAt: 1_000,
  });
  new CodingTaskOutboxReconciler({
    registry: value.registry,
    workspaces: value.workspaces,
  }).reconcileInstallation(value.installation, 131);
  // Settle the acknowledgement first so terminal ordering is deterministic.
  const channel = provider({ finalizedResultCard: false, feedbackActions: false });
  const delivery = new CodingDeliveryCommandService({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: channel.port,
    workerId: "delivery-worker",
    leaseMs: 1_000,
    maxAttempts: 3,
  });
  await delivery.tick(140);
  await delivery.tick(141);

  expect(channel.sends).toHaveLength(2);
  expect(channel.sends[1]).toMatchObject({
    replyToMessageId: "source-message-1",
    presentation: { kind: "text", format: "markdown" },
  });
  expect(channel.sends[1]?.presentation.kind === "text"
    ? channel.sends[1].presentation.text
    : "").toContain("代码分析完成");
});

test("a transient provider failure retries the same idempotency key without reopening execution", async () => {
  const value = fixture();
  const channel = provider();
  let attempts = 0;
  channel.port.sendFinalized = async (input) => {
    channel.sends.push(input);
    attempts += 1;
    if (attempts === 1) throw new ChannelSendError("transient", "provider timeout");
    return { providerMessageId: "provider-final", mode: "native_reply" };
  };
  const delivery = new CodingDeliveryCommandService({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: channel.port,
    workerId: "delivery-worker",
    leaseMs: 1_000,
    maxAttempts: 3,
  });
  const deliveryId = `${value.attempt.attemptId}:delivery:acceptance`;

  await delivery.deliverNow(deliveryId, 110);
  expect(value.registry.getCodingDeliverySchedule(deliveryId)).toMatchObject({
    status: "retry",
    availableAt: 1_110,
  });
  await delivery.deliverNow(deliveryId, 1_110);

  expect(channel.sends.map((send) => send.idempotencyKey)).toEqual([
    deliveryId,
    deliveryId,
  ]);
  expect(value.store.domainEvents().readAggregate("coding_delivery", deliveryId)
    .map((event) => event.eventType)).toEqual([
      "AcceptanceDeliveryRequested",
      "CodingDeliveryStarted",
      "CodingDeliveryFailed",
      "CodingDeliveryStarted",
      "CodingDeliverySucceeded",
    ]);
  expect(value.registry.getCodingDeliverySchedule(deliveryId)?.status).toBe("completed");
});


test("Agent rebind settles old queued tasks and deliveries in their original workspace", async () => {
  const value = fixture();
  const other = value.registry.createAgent({ displayName: "Other", instructions: "Independent", modelId: "fixture:model" });
  const current = value.registry.rebindInstallation(value.installation.installationId, other.agentId, value.installation.revision);
  const channel = provider();
  const deliveryId = `${value.attempt.attemptId}:delivery:acceptance`;
  const delivery = new CodingDeliveryCommandService({ registry: value.registry, workspaces: value.workspaces, channels: channel.port,
    workerId: "old-delivery", leaseMs: 1000, maxAttempts: 3 });
  expect(await delivery.tick(110)).toBe(true);
  expect(value.registry.getCodingDeliverySchedule(deliveryId)?.status).toBe("dead_letter");
  expect(value.store.getCodingTaskDelivery(deliveryId)?.lastError).toBe("binding_changed");
  expect(channel.sends).toHaveLength(0);
  let executed = false;
  const scheduler = new CodingTaskScheduler({ registry: value.registry, workspaces: value.workspaces,
    executor: { async execute() { executed = true; throw new Error("old task must not execute"); } }, workerId: "old-task", leaseMs: 1000 });
  await scheduler.tick(111);
  expect(executed).toBe(false);
  expect(value.registry.getCodingTaskSchedule(value.admitted.taskId)?.status).toBe("cancelled");
  expect(value.store.getCodingTask(value.admitted.taskId)?.errorText).toBe("binding_changed");
  expect(value.workspaces.open(current).getCodingTask(value.admitted.taskId)).toBeNull();
  await scheduler.stop();
});


test("legacy message scheduling resolves archived records and refuses delivery after Agent switch", async () => {
  const value = fixture(false);
  const other = value.registry.createAgent({ displayName: "Other", instructions: "Independent", modelId: "fixture:model" });
  value.registry.rebindInstallation(value.installation.installationId, other.agentId, value.installation.revision);
  const channel = provider();
  const scheduler = new CodingNotificationScheduler({ registry: value.registry, workspaces: value.workspaces, channels: channel.port,
    workerId: "archived-notification", leaseMs: 1000, maxAttempts: 3 });
  await scheduler.tick(110);
  const effect = value.store.getCodingTaskMessageEffect(value.admitted.taskId, "acceptance")!;
  expect(effect.state).toBe("failed");
  expect(effect.lastError).toBe("binding_changed");
  expect(value.registry.getCodingTaskMessageSchedule(value.admitted.taskId, "acceptance")?.status).toBe("failed");
  expect(channel.sends).toHaveLength(0);
  expect(channel.legacySends).toHaveLength(0);
  await scheduler.stop();
});
