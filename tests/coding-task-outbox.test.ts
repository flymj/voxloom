import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import {
  initialAttemptId,
  permissionSnapshotId,
  taskSpecId,
  type CodingAcceptanceDelivery,
  type CodingAttemptInput,
  type CodingPermissionSnapshot,
  type CodingTaskAttempt,
  type CodingTaskSpec,
  type LogicalCodingTask,
} from "../src/coding/task-attempt-model.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { repairProjectionOnlyCodingDeliverySchedules } from "../src/coding/coding-event-repair.ts";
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

test("materializes attempt and delivery schedules from the workspace outbox once", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-outbox-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registries.push(registry);
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  managers.push(workspaces);
  const identity = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  const store = workspaces.open(identity);
  const bundle = admission(identity.installationId);
  store.admitCodingTaskAttempt({
    ...bundle,
    references: [],
    scheduleAvailableAt: 100,
  });

  const reconciler = new CodingTaskOutboxReconciler({ registry, workspaces });
  expect(reconciler.reconcileInstallation(identity, 110)).toEqual({
    attemptsMaterialized: 1,
    deliveriesMaterialized: 1,
  });
  expect(reconciler.reconcileInstallation(identity, 120)).toEqual({
    attemptsMaterialized: 0,
    deliveriesMaterialized: 0,
  });
  expect(registry.getCodingAttemptSchedule(bundle.attempt.attemptId)).toMatchObject({
    installationId: identity.installationId,
    status: "queued",
  });
  expect(registry.getCodingDeliverySchedule(bundle.acceptanceDelivery.deliveryId))
    .toMatchObject({
      attemptId: bundle.attempt.attemptId,
      installationId: identity.installationId,
      status: "pending",
    });
  expect(store.listPendingCodingScheduleIntents()).toEqual([]);
  expect(store.listPendingCodingDeliveryScheduleIntents()).toEqual([]);
});

test("replays an event-sourced delivery recovery into a dead-letter registry schedule", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-outbox-recovery-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registries.push(registry);
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  managers.push(workspaces);
  const identity = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  const store = workspaces.open(identity);
  const bundle = admission(identity.installationId);
  store.admitCodingTaskAttempt({
    ...bundle,
    references: [],
    scheduleAvailableAt: 100,
  });
  const reconciler = new CodingTaskOutboxReconciler({ registry, workspaces });
  reconciler.reconcileInstallation(identity, 110);
  expect(registry.claimCodingDeliveryFor(
    bundle.acceptanceDelivery.deliveryId,
    "delivery-worker",
    111,
    40,
  )).not.toBeNull();
  registry.completeCodingDeliverySchedule(
    bundle.acceptanceDelivery.deliveryId,
    "dead_letter",
    112,
  );

  expect(repairProjectionOnlyCodingDeliverySchedules(
    store,
    registry,
    identity.installationId,
    120,
  )).toEqual([expect.objectContaining({
    deliveryId: bundle.acceptanceDelivery.deliveryId,
    reasonCode: "projection_registry_divergence",
  })]);
  store.projectionRunner().catchUp(codingEventProjector);

  expect(reconciler.reconcileInstallation(identity, 121)).toEqual({
    attemptsMaterialized: 0,
    deliveriesMaterialized: 1,
  });
  expect(registry.getCodingDeliverySchedule(bundle.acceptanceDelivery.deliveryId))
    .toMatchObject({
      status: "pending",
      attemptCount: 1,
      leaseOwner: null,
      availableAt: 120,
    });
  expect(registry.claimCodingDeliveryFor(
    bundle.acceptanceDelivery.deliveryId,
    "delivery-worker-2",
    121,
    40,
  )).toMatchObject({ attemptCount: 2 });
  registry.completeCodingDeliverySchedule(
    bundle.acceptanceDelivery.deliveryId,
    "completed",
    122,
  );
  expect(repairProjectionOnlyCodingDeliverySchedules(
    store,
    registry,
    identity.installationId,
    130,
  )).toEqual([]);
  expect(reconciler.reconcileInstallation(identity, 131)).toEqual({
    attemptsMaterialized: 0,
    deliveriesMaterialized: 0,
  });
});

test("Registry upgrades old schedules and keeps recovery ordering across reopen", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-recovery-upgrade-"));
  roots.push(root);
  const path = join(root, "registry.sqlite");
  let registry = Registry.open(path);
  registries.push(registry);
  const delivery = { deliveryId: "delivery", attemptId: "attempt", installationId: "installation" };
  const original = registry.ensureCodingDeliverySchedule({ ...delivery, availableAt: 100 });
  expect(registry.claimCodingDeliveryFor(delivery.deliveryId, "sender-1", 100, 50))
    .toMatchObject({ attemptCount: 1 });
  registry.completeCodingDeliverySchedule(delivery.deliveryId, "dead_letter", 110);
  registries.pop()!.close();

  const oldDb = new Database(path, { readwrite: true });
  try {
    oldDb.exec("ALTER TABLE coding_delivery_schedule DROP COLUMN last_recovery_sequence");
    oldDb.exec("UPDATE schema_meta SET version=89 WHERE singleton=1");
  } finally {
    oldDb.close();
  }
  registry = Registry.open(path);
  registries.push(registry);
  const recover = (sequence: number, count: number, now: number) =>
    registry.recoverDeadLetterCodingDeliverySchedule({
      ...delivery,
      availableAt: now,
      recoveredAt: now,
      expectedAttemptCount: count,
      recoverySequence: sequence,
    });
  expect(recover(4, 1, 120)).toMatchObject({
    status: "pending",
    attemptCount: 1,
    responseId: original.responseId,
  });
  const claimed = registry.claimCodingDeliveryFor(delivery.deliveryId, "sender-2", 121, 50);
  if (claimed === null) throw new Error("expected second sender to claim recovery");
  expect(recover(4, 2, 122)).toEqual(claimed);
  const deadLetter = registry.completeCodingDeliverySchedule(delivery.deliveryId, "dead_letter", 123);
  registries.pop()!.close();

  registry = Registry.open(path);
  registries.push(registry);
  // A projection-only repair without start events may use the current counter.
  // Even then its old sequence cannot reopen a newer dead letter.
  expect(recover(4, 2, 124)).toEqual(deadLetter);
  expect(recover(7, 1, 125)).toEqual(deadLetter);
  expect(recover(7, 2, 126)).toMatchObject({
    status: "pending",
    responseId: original.responseId,
    availableAt: 126,
  });
  registry.claimCodingDeliveryFor(delivery.deliveryId, "sender-3", 127, 50);
  const thirdDeadLetter = registry.completeCodingDeliverySchedule(
    delivery.deliveryId, "dead_letter", 128,
  );
  expect(recover(4, 3, 129)).toEqual(thirdDeadLetter);
});

function admission(installationId: string) {
  const taskId = "task-outbox";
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
    codingWorkspaceId: "workspace-code",
    codingWorkspaceRevision: 1,
    codingWorkspaceRootDigest: "sha256:root",
    toolCatalogDigest: "sha256:tools",
    knowledgeRevisions: [],
    authorizedBy: "actor-1",
    authorizedAt: 100,
    expiresAt: null,
  };
  const permission: CodingPermissionSnapshot = {
    ...permissionBase,
    snapshotDigest: canonicalDigest(permissionBase),
  };
  const task: LogicalCodingTask = {
    taskId,
    installationId,
    conversationSessionId: "installation:foreground",
    sourceInboxId: "inbox-outbox",
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    actorId: "actor-1",
    actorDisplayName: "User",
    intention: "解释架构",
    intentionDigest: sha256Text("解释架构"),
    codingWorkspaceId: "workspace-code",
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
  const specBase = {
    schemaVersion: "voxloom.coding-task-spec.v1" as const,
    taskSpecId: attempt.taskSpecId,
    taskId,
    attemptId: firstAttemptId,
    goal: "解释架构",
    constraints: ["只读"],
    acceptanceCriteria: ["给出证据"],
    references: [],
    permissionSnapshot: permission,
    workspace: {
      workspaceId: "workspace-code",
      displayName: "VoxLoom",
      rootDigest: "sha256:root",
      worktreeMode: "none" as const,
    },
    requestedOutputs: ["answer"] as Array<"answer">,
  };
  const spec: CodingTaskSpec = {
    ...specBase,
    specDigest: canonicalDigest(specBase),
  };
  const initialInput: CodingAttemptInput = {
    attemptId: firstAttemptId,
    ordinal: 1,
    kind: "initial",
    waitingPromptId: null,
    sourceInboxId: task.sourceInboxId,
    content: "解释当前实现",
    contentDigest: sha256Text("解释当前实现"),
    createdAt: 100,
  };
  const acceptanceDelivery: CodingAcceptanceDelivery = {
    deliveryId: `${firstAttemptId}:delivery:acceptance`,
    attemptId: firstAttemptId,
    kind: "acceptance",
    resultId: null,
    terminalStatus: null,
    state: "pending",
    content: "收到，任务已进入后台。",
    contentDigest: sha256Text("收到，任务已进入后台。"),
    providerReceipt: "",
    attemptCount: 0,
    lastError: "",
    revision: 1,
    createdAt: 100,
    updatedAt: 100,
  };
  return { task, attempt, permission, spec, initialInput, acceptanceDelivery };
}
