import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import { CodingTaskService, codingTaskIdForInbox } from "../src/coding/task-service.ts";
import { CodingTaskScheduler } from "../src/coding/task-scheduler.ts";
import { CodingNotificationScheduler } from "../src/coding/notification-service.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

import { IntakeRouter } from "../src/dispatch/intake-router.ts";
import { withFeatures } from "../src/config/features.ts";
import { IntakeDecisionCommandService } from "../src/intake/intake-events.ts";
import type { UnifiedIntakeDecision } from "../src/intake/intake-model.ts";
import { initialAttemptId, permissionSnapshotId, taskSpecId } from "../src/coding/task-attempt-model.ts";


const roots: string[] = [];
const registries: Registry[] = [];
const managers: WorkspaceManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.close();
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(
  conversationId: string,
  conversationKind: "group" | "direct" = "group",
  senderKind: "human" | "bot" = "human",
) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-task-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-repo-"));
  roots.push(root, codeRoot);
  const registry = Registry.open(join(root, "registry.sqlite"));
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  registries.push(registry);
  managers.push(workspaces);
  const agent = registry.createAgent({
    displayName: "Builder",
    instructions: "Build and verify.",
    modelId: "fixture:model",
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: 5,
      maxTaskRuntimeSeconds: 600,
      maxChildRuntimeSeconds: 180,
      maxToolCallsPerTask: 200,
    },
  });
  registry.createConnection({
    connectionId: "c1",
    displayName: "DingTalk",
    clientId: `app-${crypto.randomUUID()}`,
    robotCode: "robot",
    secretRef: "dingtalk/c1",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "c1",
    conversationId,
    conversationKind,
    displayName: conversationId,
    seenAt: 1,
  });
  const codingWorkspace = registry.createCodingWorkspace({
    displayName: "Repository",
    rootPath: codeRoot,
  });
  const installation = registry.bindGroup(
    "c1",
    conversationId,
    agent.agentId,
    null,
    {},
  );
  const accepted = registry.acceptEvent({
    provider: "dingtalk",
    connectionId: "c1",
    transportEventId: `event-${conversationId}`,
    conversationId,
    conversationKind,
    conversationTitle: conversationId,
    senderId: `staff-${conversationId}`,
    senderDisplayName: `User ${conversationId}`,
    senderKind,
    mentioned: true,
    messageType: "text",
    text: `请修改 ${conversationId} 的 README 并运行测试`,
    occurredAt: 10,
    receivedAt: 11,
  });
  return {
    root,
    registry,
    workspaces,
    agent,
    installation,
    codingWorkspace,
    inbox: registry.getInbox(accepted.inboxId)!,
  };
}

test.each([
  ["compatibility-only", false, false],
  ["previously backfilled", true, false],
  ["backfilled with later scope", true, true],
  ["fully committed", null, false],
] as const)("scoped admission replay preserves the authority boundary for %s tasks", async (_, backfilled, laterScopedAttempt) => {
  await withFeatures(["coding-pipeline"], async () => {
    const f = fixture("compatibility-gap");
    const sideRoot = mkdtempSync(join(tmpdir(), "voxloom-compatibility-side-"));
    roots.push(sideRoot);
    const side = f.registry.createCodingWorkspace({ displayName: "Second", rootPath: sideRoot });
    const decision: UnifiedIntakeDecision = {
      schemaVersion: "voxloom.intake-decision.v3",
      status: "ready",
      route: "coding_task",
      confidence: 1,
      requiresWrite: true,
      defaultRepositoryId: f.codingWorkspace.codingWorkspaceId,
      repositories: [
        { codingWorkspaceId: f.codingWorkspace.codingWorkspaceId, accessMode: "read_only" },
        { codingWorkspaceId: side.codingWorkspaceId, accessMode: "controlled_write" },
      ],
      brief: {
        schemaVersion: "voxloom.coding-task-brief.v2",
        intention: "修改 README",
        steps: ["检查", "修改后验证"],
        deliverables: ["README"],
        assumptions: [],
        userVisibleScope: "两个仓库",
        source: "model",
      },
      source: "model",
    };
    let decisions = 0;
    const port = { async resolveIntake() { decisions++; return decision; } };
    const make = (registry: Registry, workspaces: WorkspaceManager) => ({
      router: new IntakeRouter(
        registry,
        port,
        new CodingTaskService(registry, workspaces, {
          executorKind: "runtime",
          executorIdentity: "runtime:test",
          capabilities: { repositoryScopeV1: { maxRepositories: 16 } },
        }),
        { workerId: "intake", leaseMs: 50 },
        {},
        undefined,
        { repositories: () => [
          { workspace: f.codingWorkspace, accessMode: "read_only", isDefault: true },
          { workspace: side, accessMode: "controlled_write", isDefault: false },
        ] },
      ),
    });
    const store = f.workspaces.open(f.installation);
    const inbox = f.registry.claimInbox("intake", 20, 50)!;
    const taskId = codingTaskIdForInbox(inbox.inboxId);
    const attemptId = initialAttemptId(taskId);
    const { router } = make(f.registry, f.workspaces);
    if (backfilled === null) {
      const route = await router.route({
        installation: f.installation, agent: f.agent, workspace: store, inbox, now: 20, sourceForgetEpoch: 3,
      });
      expect(route).toMatchObject({ kind: "coding", ownership: "background_queued" });
      new CodingTaskService(f.registry, f.workspaces).reconcileInstallation(f.installation, 21);
      const permission = store.getCodingPermissionSnapshot(permissionSnapshotId(attemptId));
      expect(permission?.repositoryScope).toMatchObject({
        defaultRepositoryId: decision.defaultRepositoryId,
        repositories: decision.repositories,
      });
      const replay = await router.route({
        installation: f.installation, agent: f.agent, workspace: store, inbox, now: 22, sourceForgetEpoch: 4,
      });
      expect(replay).toMatchObject({ kind: "coding", ownership: "background_queued", sourceForgetEpoch: 3 });
      expect(store.hasIncompleteScopedCodingAdmission(taskId, attemptId)).toBe(false);
      expect(store.hasIncompleteScopedCodingAdmission(taskId, "unknown-attempt")).toBe(true);
      const db = new Database(store.paths.database);
      try {
        const update = db.query(
          "UPDATE coding_permission_snapshots SET snapshot_json=? WHERE permission_snapshot_id=?",
        );
        const permissionId = permissionSnapshotId(attemptId);
        for (const broken of [
          "{",
          JSON.stringify({ ...permission, repositoryScope: null }),
          JSON.stringify({
            ...permission,
            repositoryScope: { ...permission!.repositoryScope!, defaultRepositoryId: "not-selected" },
          }),
        ]) {
          update.run(broken, permissionId);
          expect(store.hasIncompleteScopedCodingAdmission(taskId, attemptId)).toBe(true);
        }
        update.run(JSON.stringify(permission), permissionId);
      } finally {
        db.close();
      }
      expect(decisions).toBe(1);
      return;
    }
    // Recreate the row an older binary committed before durable admission.
    // Commit only the compatibility write even when new callers can supply an
    // atomic durable-admission callback.
    const createCompatibilityTask = store.createCodingTask.bind(store);
    store.createCodingTask = (task, effect, lineage) => {
      createCompatibilityTask(task, effect, lineage);
      throw new Error("interrupted before V3 commit");
    };
    await expect(router.route({
      installation: f.installation, agent: f.agent, workspace: store, inbox, now: 20, sourceForgetEpoch: 3,
    })).rejects.toThrow("interrupted before V3 commit");
    expect(f.registry.getCodingTaskSchedule(taskId)).toBeNull();
    expect(store.getLogicalCodingTask(taskId)).toBeNull();
    expect(store.getCodingTaskSpec(taskSpecId(attemptId))).toBeNull();
    expect(store.getCodingPermissionSnapshot(permissionSnapshotId(attemptId))).toBeNull();
    const duplicate = await router.route({
      installation: f.installation, agent: f.agent, workspace: store, inbox, now: 21, sourceForgetEpoch: 4,
    });
    expect(duplicate).toMatchObject({ kind: "refusal", sourceForgetEpoch: 3 });
    expect(f.registry.getCodingTaskSchedule(taskId)).toBeNull();
    expect(store.getCodingTaskAttempt(attemptId)).toBeNull();

    managers.pop()!.close();
    registries.pop()!.close();

    const registry = Registry.open(join(f.root, "registry.sqlite"));
    const workspaces = new WorkspaceManager(join(f.root, "workspaces"));
    registries.push(registry);
    managers.push(workspaces);
    const installation = registry.getInstallation(f.installation.installationId)!;
    if (backfilled) {
      // A previous binary treated the partial row as legacy. Recreate that
      // backfill with the decision temporarily unavailable, then restore it.
      const db = new Database(store.paths.database);
      try {
        const changeEvent = db.query(
          "UPDATE domain_events SET event_type=? WHERE aggregate_id=? AND event_type=?",
        );
        const intakeId = `intake:${inbox.inboxId}`;
        changeEvent.run("IntakeDecisionHiddenForFixture", intakeId, "IntakeDecisionRecorded");
        workspaces.open(installation);
        changeEvent.run("IntakeDecisionRecorded", intakeId, "IntakeDecisionHiddenForFixture");
      } finally {
        db.close();
      }
    }
    const reopened = workspaces.open(installation);
    const task = reopened.getCodingTask(taskId)!;
    expect(task).toMatchObject({
      codingWorkspaceId: f.codingWorkspace.codingWorkspaceId,
      codingWorkspaceRevision: f.codingWorkspace.revision,
      authoritySnapshot: { requiresWrite: true, capabilities: ["coding"] },
    });
    expect(reopened.getCodingTaskBindingEpoch(taskId)).toBe(installation.bindingEpoch);
    expect(reopened.getCodingTaskSourceForgetEpoch(taskId)).toBe(3);
    const intake = new IntakeDecisionCommandService(reopened).resolveRecorded(inbox.inboxId);
    expect(intake).toMatchObject({
      state: "recorded",
      decision: { repositories: decision.repositories, defaultRepositoryId: decision.defaultRepositoryId },
    });
    const permission = reopened.getCodingPermissionSnapshot(permissionSnapshotId(attemptId));
    if (backfilled) {
      expect(permission).toMatchObject({
        codingWorkspaceId: f.codingWorkspace.codingWorkspaceId,
        accessMode: "controlled_write",
      });
      expect(permission?.repositoryScope).toBeUndefined();
    } else {
      expect(permission).toBeNull();
      expect(reopened.getCodingTaskSpec(taskSpecId(attemptId))).toBeNull();
    }
    if (laterScopedAttempt) {
      const nextAttemptId = `${taskId}:attempt:2`;
      const latestPermissionId = permissionSnapshotId(nextAttemptId);
      const { snapshotDigest: _, ...firstPermission } = permission!;
      const scopedPermission = {
        ...firstPermission,
        schemaVersion: "voxloom.coding-permission-snapshot.v2",
        permissionSnapshotId: latestPermissionId,
        attemptId: nextAttemptId,
        repositoryScope: {
          defaultRepositoryId: decision.defaultRepositoryId,
          repositories: decision.repositories.map(({ codingWorkspaceId, accessMode }) => {
            const workspace = codingWorkspaceId === side.codingWorkspaceId ? side : f.codingWorkspace;
            return {
              bindingId: `workspace:${codingWorkspaceId}`,
              bindingRevision: workspace.revision,
              codingWorkspaceId,
              codingWorkspaceRevision: workspace.revision,
              rootDigest: codingWorkspaceId === side.codingWorkspaceId
                ? sha256Text(realpathSync(sideRoot))
                : firstPermission.codingWorkspaceRootDigest,
              accessMode,
              displayName: workspace.displayName,
            };
          }),
        },
      };
      const db = new Database(reopened.paths.database);
      try {
        db.transaction(() => {
          db.query(
            `INSERT INTO coding_task_attempts(attempt_id,task_id,attempt_number,continues_attempt_id,
               status,task_spec_id,permission_snapshot_id,executor_kind,executor_identity,
               revision,queued_at,updated_at)
             SELECT ?,task_id,2,attempt_id,'queued',?,?,executor_kind,executor_identity,1,30,30
             FROM coding_task_attempts WHERE attempt_id=?`,
          ).run(nextAttemptId, taskSpecId(nextAttemptId), latestPermissionId, attemptId);
          const snapshotDigest = canonicalDigest(scopedPermission);
          db.query(
            `INSERT INTO coding_permission_snapshots VALUES(?,?,?,?)`,
          ).run(latestPermissionId, nextAttemptId, JSON.stringify({ ...scopedPermission, snapshotDigest }), snapshotDigest);
          db.query("UPDATE coding_tasks_v2 SET latest_attempt_id=? WHERE task_id=?")
            .run(nextAttemptId, taskId);
        }).immediate();
      } finally {
        db.close();
      }
      expect(reopened.getLogicalCodingTask(taskId)?.latestAttemptId).toBe(nextAttemptId);
      expect(reopened.getCodingPermissionSnapshot(latestPermissionId)?.repositoryScope)
        .toMatchObject({ repositories: decision.repositories });
    }
    expect(reopened.domainEvents().readAggregate("coding_task", taskId)).toEqual([]);
    new CodingTaskService(registry, workspaces).reconcileInstallation(installation, 75);
    const retry = registry.claimInbox("intake", 80, 50)!;
    expect(retry).toMatchObject({ inboxId: inbox.inboxId, attemptCount: 2 });
    const replay = await make(registry, workspaces).router.route({
      installation, agent: f.agent, workspace: reopened, inbox: retry, now: 80, sourceForgetEpoch: 4,
    });
    expect(replay).toMatchObject({ kind: "refusal", sourceForgetEpoch: 3 });
    expect(decisions).toBe(1);
    expect(registry.getCodingTaskSchedule(taskId)).toBeNull();
    expect(registry.getCodingAttemptSchedule(attemptId)).toBeNull();

    if (backfilled) {
      // Schedules armed before the fix must also fail closed.
      registry.ensureCodingTaskSchedule({ taskId, installationId: installation.installationId, availableAt: 80 });
      registry.ensureCodingAttemptSchedule({ attemptId, installationId: installation.installationId, availableAt: 80 });
      reopened.createCodingTaskMessageEffect({
        taskId, kind: "acceptance", state: "pending", attemptCount: 0,
        content: "old queued acknowledgement", providerReceipt: "", lastError: "",
        revision: 1, updatedAt: 80,
      });
      registry.ensureCodingTaskMessageSchedule({
        taskId, kind: "acceptance", installationId: installation.installationId,
        status: "pending", availableAt: 80,
      });
      let executions = 0;
      const tasks = new CodingTaskScheduler({
        registry, workspaces, workerId: "executor", leaseMs: 50,
        executor: { async execute() { executions++; throw new Error("must not execute"); } },
      });
      await tasks.tick(81);
      await tasks.stop();
      expect(executions).toBe(0);
      expect(registry.getCodingTaskSchedule(taskId)).toMatchObject({ status: "failed" });
      let sends = 0;
      const notifications = new CodingNotificationScheduler({
        registry, workspaces, workerId: "sender", leaseMs: 50, maxAttempts: 3,
        channels: {
          health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
          async send() { sends++; throw new Error("must not send"); },
        },
      });
      await notifications.tick(81);
      await notifications.stop();
      expect(sends).toBe(0);
      expect(registry.getCodingTaskMessageSchedule(taskId, "acceptance"))
        .toMatchObject({ status: "failed" });
    }
  });
});
