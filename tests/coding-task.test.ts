import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CodingTaskService,
  codingTaskIdForInbox,
  type CodingTaskSchedulePort,
} from "../src/coding/task-service.ts";
import { CodingTaskScheduler } from "../src/coding/task-scheduler.ts";
import { CodingTaskExecutionCoordinator } from "../src/coding/task-execution-coordinator.ts";
import { CodingTaskExecutorRouter } from "../src/coding/executor-router.ts";
import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import {
  TaskRunner,
  type CodingRuntimeTaskInput,
  type CodingRuntimePort,
} from "../src/coding/task-runner.ts";
import { IntegrationCoordinator } from "../src/coding/integration-coordinator.ts";
import { retainCodingTaskContext } from "../src/coding/task-context.ts";
import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import {
  CodingNotificationScheduler,
  buildCodingAttemptCompletionDeliveries,
  deliverCodingTaskDeliveryNow,
  ensureCodingTaskNotification,
  materializeCodingTaskCompletionEffects,
} from "../src/coding/notification-service.ts";
import {
  ChannelSendError,
  type MessageTarget,
  type StreamStart,
  type StreamUpdate,
} from "../src/channels/contracts.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { ACTIVATION_RESEND_REQUIRED } from "../src/runtime/coding-task-runtime.ts";
import { DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID } from "../src/domain.ts";
import { initialAttemptId, permissionSnapshotId, taskSpecId } from "../src/coding/task-attempt-model.ts";
import { createWaitingPromptAnchor } from "../src/coding/task-lineage.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { CodingCommandService } from "../src/coding/coding-command-service.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { repairMissingActivationResendApprovals } from "../src/coding/coding-event-repair.ts";

const roots: string[] = [];
const registries: Registry[] = [];
const managers: WorkspaceManager[] = [];

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for coding task fixture state");
}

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

test("persists task content in one installation and only a minimal global schedule", () => {
  const first = fixture("group-a");
  const service = new CodingTaskService(first.registry, first.workspaces);

  const admitted = service.admit({
    installation: first.installation,
    inbox: first.inbox,
    agent: first.agent,
    codingWorkspace: first.codingWorkspace,
    admittedAt: 20,
  });
  const replay = service.admit({
    installation: first.installation,
    inbox: first.inbox,
    agent: first.agent,
    codingWorkspace: first.codingWorkspace,
    admittedAt: 99,
  });

  expect(admitted.taskId).toBe(codingTaskIdForInbox(first.inbox.inboxId));
  expect(replay).toEqual(admitted);
  expect(admitted).toMatchObject({
    installationId: first.installation.installationId,
    sourceInboxId: first.inbox.inboxId,
    actorId: "staff-group-a",
    actorDisplayName: "User group-a",
    request: "请修改 group-a 的 README 并运行测试",
    agentId: first.agent.agentId,
    agentRevision: first.agent.revision,
    codingWorkspaceId: first.codingWorkspace.codingWorkspaceId,
    codingWorkspaceRevision: first.codingWorkspace.revision,
    executionMode: "background",
    taskBrief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "",
      steps: [],
      deliverables: [],
      source: "fallback",
    },
    taskBriefDigest: "",
    messageProtocolVersion: 1,
    completionDelivery: "proactive_required",
    status: "queued",
    attemptCount: 0,
    notificationState: "pending",
  });
  expect(admitted.requestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(admitted.authoritySnapshot).toMatchObject({
    capabilities: ["coding"],
    limits: first.agent.limits,
  });
  expect(admitted.executionMode).toBe("background");
  expect(admitted.agentSnapshot).not.toHaveProperty("capabilityPacks");
  expect(admitted.agentSnapshot).not.toHaveProperty("codingExecutionMode");

  const schedule = first.registry.getCodingTaskSchedule(admitted.taskId)!;
  expect(schedule).toMatchObject({
    taskId: admitted.taskId,
    installationId: first.installation.installationId,
    status: "queued",
    attemptCount: 0,
  });
  const globalProjection = JSON.stringify(schedule);
  expect(globalProjection).not.toContain("staff-group-a");
  expect(globalProjection).not.toContain("README");
  expect(globalProjection).not.toContain(first.codingWorkspace.rootPath);
  expect(first.registry.count("coding_task_schedule")).toBe(1);
  expect(first.workspaces.open(first.installation).count("coding_tasks")).toBe(1);
  const logicalTask = first.workspaces.open(first.installation)
    .getLogicalCodingTask(admitted.taskId)!;
  const attempt = first.workspaces.open(first.installation)
    .getCodingTaskAttempt(logicalTask.latestAttemptId)!;
  expect(first.workspaces.open(first.installation).getCodingTaskSpec(attempt.taskSpecId))
    .toMatchObject({
      constraints: ["直接在绑定仓库中串行进行受控写入。"],
      workspace: { worktreeMode: "none" },
    });
});

test("a pre-effort coding task snapshot replays with the same null-effort identity", () => {
  const value = fixture("group-legacy-thinking-replay");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const legacySnapshot = { ...task.agentSnapshot } as Partial<CodingTaskRecord["agentSnapshot"]>;
  delete legacySnapshot.thinkingEffort;
  const database = new Database(value.workspaces.open(value.installation).paths.database, { strict: true });
  database.query("UPDATE coding_tasks SET agent_snapshot_json=?,agent_snapshot_digest=? WHERE task_id=?")
    .run(JSON.stringify(legacySnapshot), canonicalDigest(legacySnapshot), task.taskId);
  database.close();

  const replay = value.workspaces.open(value.installation).createCodingTask(task);
  expect(replay.taskId).toBe(task.taskId);
  expect(replay.agentSnapshot.thinkingEffort).toBeNull();
});

test("rejects selected Agent Skills before admitting an external Aerie coding task", () => {
  const value = fixture("group-a");
  const selected = value.registry.updateAgent(value.agent.agentId, value.agent.revision, {
    skills: [{ name: "repository-workflow", digest: "a".repeat(64) }],
  });
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "external-aerie",
  });

  expect(() => service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: selected,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  })).toThrow(/embedded Runtime executor/u);
  const taskId = codingTaskIdForInbox(value.inbox.inboxId);
  expect(value.registry.getCodingTaskSchedule(taskId)).toBeNull();
  expect(value.workspaces.open(value.installation).getCodingTask(taskId)).toBeNull();
});

test("a configured backup requires embedded Runtime instead of the external Aerie CLI", () => {
  const value = fixture("backup-external");
  const agent = value.registry.updateAgent(value.agent.agentId, value.agent.revision, { backupModelId: "fixture:backup" });
  const service = new CodingTaskService(value.registry, value.workspaces, { executorKind: "aerie", executorIdentity: "external-aerie" });
  expect(() => service.admit({ installation: value.installation, inbox: value.inbox, agent, codingWorkspace: value.codingWorkspace, admittedAt: 20 })).toThrow(/备用模型.*内嵌 Runtime/u);
  expect(value.registry.getCodingTaskSchedule(codingTaskIdForInbox(value.inbox.inboxId))).toBeNull();
});

test("embedded coding tasks pin the backup in their Agent snapshot", () => {
  const value = fixture("backup-runtime");
  const agent = value.registry.updateAgent(value.agent.agentId, value.agent.revision, { backupModelId: "fixture:backup" });
  const task = new CodingTaskService(value.registry, value.workspaces).admit({ installation: value.installation, inbox: value.inbox, agent, codingWorkspace: value.codingWorkspace, admittedAt: 20 });
  value.registry.updateAgent(agent.agentId, agent.revision, { backupModelId: null });
  expect(value.workspaces.open(value.installation).getCodingTask(task.taskId)?.agentSnapshot.backupModelId).toBe("fixture:backup");
});

test("rejects explicit repository scope before persistence when the executor lacks support", () => {
  const value = fixture("group-multi-unsupported");
  const secondaryRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-repo-secondary-"));
  roots.push(secondaryRoot);
  const secondary = value.registry.createCodingWorkspace({
    displayName: "Secondary",
    rootPath: secondaryRoot,
  });
  const installation = value.installation;
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "legacy-aerie",
  });

  expect(() => service.admit({
    installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    repositories: [
      {
        codingWorkspaceId: value.codingWorkspace.codingWorkspaceId,
        accessMode: "controlled_write",
      },
      { codingWorkspaceId: secondary.codingWorkspaceId, accessMode: "read_only" },
    ],
    defaultRepositoryId: value.codingWorkspace.codingWorkspaceId,
    admittedAt: 20,
  } as never)).toThrow(/repository scope/u);
  expect(value.workspaces.open(installation).count("coding_tasks")).toBe(0);
});

test("freezes an explicit selected repository set in a V2 attempt", () => {
  const value = fixture("group-multi-freeze");
  const secondaryRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-repo-secondary-"));
  roots.push(secondaryRoot);
  const secondary = value.registry.createCodingWorkspace({
    displayName: "Secondary",
    rootPath: secondaryRoot,
  });
  const installation = value.installation;
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "runtime",
    executorIdentity: "embedded-runtime",
    capabilities: { repositoryScopeV1: { maxRepositories: 16 } },
  } as never);

  const task = service.admit({
    installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    repositories: [
      {
        codingWorkspaceId: value.codingWorkspace.codingWorkspaceId,
        accessMode: "controlled_write",
      },
      { codingWorkspaceId: secondary.codingWorkspaceId, accessMode: "read_only" },
    ],
    defaultRepositoryId: value.codingWorkspace.codingWorkspaceId,
    admittedAt: 20,
  } as never);
  const store = value.workspaces.open(installation);
  const logical = store.getLogicalCodingTask(task.taskId)!;
  const attempt = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  const spec = store.getCodingTaskSpec(attempt.taskSpecId)!;

  expect(permission).toMatchObject({
    schemaVersion: "voxloom.coding-permission-snapshot.v2",
    repositoryScope: {
      defaultRepositoryId: value.codingWorkspace.codingWorkspaceId,
      repositories: [
        {
          bindingId: `workspace:${value.codingWorkspace.codingWorkspaceId}`,
          bindingRevision: 1,
          codingWorkspaceId: value.codingWorkspace.codingWorkspaceId,
          codingWorkspaceRevision: value.codingWorkspace.revision,
          accessMode: "controlled_write",
          displayName: value.codingWorkspace.displayName,
        },
        {
          bindingId: `workspace:${secondary.codingWorkspaceId}`,
          bindingRevision: 1,
          codingWorkspaceId: secondary.codingWorkspaceId,
          codingWorkspaceRevision: secondary.revision,
          accessMode: "read_only",
          displayName: secondary.displayName,
        },
      ],
    },
  });
  expect(spec.schemaVersion).toBe("voxloom.coding-task-spec.v2");
  expect(spec.workspace.workspaceId).toBe(value.codingWorkspace.codingWorkspaceId);
  expect(permission.snapshotDigest).toBe(canonicalDigest(
    (({ snapshotDigest: _digest, ...content }) => content)(permission),
  ));
  expect(spec.specDigest).toBe(canonicalDigest(
    (({ specDigest: _digest, ...content }) => content)(spec),
  ));
});

test("allows a selected task default that differs from the installation default", () => {
  const value = fixture("group-multi-selected-default");
  const secondaryRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-repo-secondary-"));
  roots.push(secondaryRoot);
  const secondary = value.registry.createCodingWorkspace({
    displayName: "Secondary",
    rootPath: secondaryRoot,
  });
  const installation = value.installation;
  const task = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "runtime",
    executorIdentity: "embedded-runtime",
    capabilities: { repositoryScopeV1: { maxRepositories: 16 } },
  }).admit({
    installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: secondary,
    repositories: [{
      codingWorkspaceId: secondary.codingWorkspaceId,
      accessMode: "controlled_write",
    }],
    defaultRepositoryId: secondary.codingWorkspaceId,
    admittedAt: 20,
  });
  const store = value.workspaces.open(installation);
  const attempt = store.getCodingTaskAttempt(
    store.getLogicalCodingTask(task.taskId)!.latestAttemptId,
  )!;

  expect(task.codingWorkspaceId).toBe(secondary.codingWorkspaceId);
  expect(store.getCodingPermissionSnapshot(attempt.permissionSnapshotId))
    .toMatchObject({
      codingWorkspaceId: secondary.codingWorkspaceId,
      repositoryScope: { defaultRepositoryId: secondary.codingWorkspaceId },
    });
});

test("executes one Runtime parent with the exact frozen repository scope", async () => {
  const value = fixture("group-multi-execute");
  const secondaryRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-repo-secondary-"));
  roots.push(secondaryRoot);
  const secondary = value.registry.createCodingWorkspace({
    displayName: "Secondary",
    rootPath: secondaryRoot,
  });
  const installation = value.installation;
  const capabilities = { repositoryScopeV1: { maxRepositories: 16 } };
  const task = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "runtime",
    executorIdentity: "embedded-runtime",
    capabilities,
  }).admit({
    installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: secondary,
    repositories: [
      {
        codingWorkspaceId: value.codingWorkspace.codingWorkspaceId,
        accessMode: "controlled_write",
      },
      { codingWorkspaceId: secondary.codingWorkspaceId, accessMode: "read_only" },
    ],
    defaultRepositoryId: secondary.codingWorkspaceId,
    admittedAt: 20,
  } as never);
  const calls: CodingRuntimeTaskInput[] = [];
  const leaseCounts: number[] = [];
  const runtime: CodingRuntimePort = {
    capabilities,
    async runCodingTask(input) {
      calls.push(input);
      leaseCounts.push(value.registry.count("coding_repository_integration_leases"));
      await input.onStarted?.({
        runtimeSessionId: "multi-session",
        runtimeRunId: "multi-parent-run",
      });
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "multi-session",
        runtimeRunId: "multi-parent-run",
        runtimeTaskId: "multi-parent-run",
        status: "completed",
        resultText: "both repositories verified",
        errorText: "",
        childRuns: [],
        repositoryResults: [
          {
            repositoryId: value.codingWorkspace.codingWorkspaceId,
            status: "completed",
            summary: "default changed",
            receipt: { repository_scope_digest: "scope-1", toolCalls: 2 },
          },
          {
            repositoryId: secondary.codingWorkspaceId,
            status: "completed",
            summary: "secondary inspected",
            receipt: { repository_scope_digest: "scope-1", toolCalls: 1 },
          },
        ],
      };
    },
    async mergeCodingChild() {
      throw new Error("multi-repository direct execution has no integration children");
    },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "multi-integration",
      leaseMs: 1_000,
      now: () => 30,
    }),
    now: () => 30,
  });

  const outcome = await runner.execute({
    schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
    installation,
    task,
  });

  expect(outcome.status).toBe("completed");
  expect(leaseCounts).toEqual([2]);
  expect(value.registry.count("coding_repository_integration_leases")).toBe(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    repositoryRoot: secondary.rootPath,
    defaultRepositoryId: secondary.codingWorkspaceId,
    repositories: [
      {
        repositoryId: value.codingWorkspace.codingWorkspaceId,
        rootPath: value.codingWorkspace.rootPath,
        accessMode: "controlled_write",
      },
      {
        repositoryId: secondary.codingWorkspaceId,
        rootPath: secondary.rootPath,
        accessMode: "read_only",
      },
    ],
  });
  expect(calls[0]?.instructions.join("\n")).toContain(
    "Apply controlled writes directly in the selected repositories",
  );
  expect(calls[0]?.instructions.join("\n")).not.toContain(
    "Delegate repository writes to build.isolated children",
  );
  expect(value.workspaces.open(installation)
    .getCodingTaskRun(task.taskId, "multi-parent-run")?.receipt)
    .toMatchObject({
      repositoryResults: [
        { repositoryId: value.codingWorkspace.codingWorkspaceId, status: "completed" },
        { repositoryId: secondary.codingWorkspaceId, status: "completed" },
      ],
    });
});

test("repository completeness never erases waiting or cancelled lifecycle", async () => {
  for (const scenario of [
    { status: "waiting" as const, expected: "waiting" as const },
    { status: "cancelled" as const, expected: "cancelled" as const },
    { status: "completed" as const, expected: "partial" as const },
  ]) {
    const value = fixture(`group-repository-${scenario.status}`);
    const capabilities = { repositoryScopeV1: { maxRepositories: 16 } };
    const task = new CodingTaskService(value.registry, value.workspaces, {
      executorKind: "runtime",
      executorIdentity: "embedded-runtime",
      capabilities,
    }).admit({
      installation: value.installation,
      inbox: value.inbox,
      agent: value.agent,
      codingWorkspace: value.codingWorkspace,
      repositories: [{
        codingWorkspaceId: value.codingWorkspace.codingWorkspaceId,
        accessMode: "read_only",
      }],
      defaultRepositoryId: value.codingWorkspace.codingWorkspaceId,
      requiresWrite: false,
      admittedAt: 20,
    });
    const runtime: CodingRuntimePort = {
      capabilities,
      async runCodingTask(input) {
        return {
          correlationId: input.correlationId,
          runtimeSessionId: `session-${scenario.status}`,
          runtimeRunId: `run-${scenario.status}`,
          runtimeTaskId: `run-${scenario.status}`,
          status: scenario.status,
          resultText: scenario.status === "waiting" ? "请选择目标分支" : "result",
          errorText: scenario.status === "cancelled" ? "cancelled by user" : "",
          childRuns: [],
          repositoryResults: [{
            repositoryId: value.codingWorkspace.codingWorkspaceId,
            status: "partial",
            summary: "repository is incomplete",
            receipt: {},
          }],
        };
      },
      async mergeCodingChild() {
        throw new Error("scoped execution has no child Runs");
      },
      async cancelCodingTask() {},
    };
    const outcome = await new TaskRunner({
      registry: value.registry,
      workspaces: value.workspaces,
      runtime,
      integration: new IntegrationCoordinator({
        registry: value.registry,
        runtime,
        workerId: `status-${scenario.status}`,
        leaseMs: 1_000,
        now: () => 30,
      }),
      now: () => 30,
    }).execute({
      schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
      installation: value.installation,
      task,
    });

    expect(outcome.status).toBe(scenario.expected);
  }
});

test("read-only governance denials keep a Runtime-completed run and its answer", async () => {
  const value = fixture("group-readonly-denial");
  const secondaryRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-repo-secondary-"));
  roots.push(secondaryRoot);
  const secondary = value.registry.createCodingWorkspace({
    displayName: "Secondary",
    rootPath: secondaryRoot,
  });
  const installation = value.installation;
  const capabilities = { repositoryScopeV1: { maxRepositories: 16 } };
  const task = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "runtime",
    executorIdentity: "embedded-runtime",
    capabilities,
  }).admit({
    installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: secondary,
    repositories: [
      { codingWorkspaceId: value.codingWorkspace.codingWorkspaceId, accessMode: "read_only" },
      { codingWorkspaceId: secondary.codingWorkspaceId, accessMode: "read_only" },
    ],
    defaultRepositoryId: secondary.codingWorkspaceId,
    requiresWrite: false,
    admittedAt: 20,
  } as never);
  const answer = "两仓库核对完成：holmes 侧实读源码验证，xtest 侧本轮仅能推断（治理层拒绝了全部写入尝试）。";
  const runtime: CodingRuntimePort = {
    capabilities,
    async runCodingTask(input) {
      await input.onStarted?.({
        runtimeSessionId: "readonly-session",
        runtimeRunId: "readonly-parent-run",
      });
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "readonly-session",
        runtimeRunId: "readonly-parent-run",
        runtimeTaskId: "readonly-parent-run",
        status: "completed",
        resultText: answer,
        errorText: "",
        childRuns: [],
        // The Runtime counts governance refusals (bash under a read-only
        // member, out-of-boundary paths) as failed operations, so the
        // untouched-by-effect member reports `failed` with denied receipts.
        repositoryResults: [
          {
            repositoryId: value.codingWorkspace.codingWorkspaceId,
            status: "completed",
            summary: "2 recorded operations succeeded; 0 failed or were denied.",
            receipt: {
              scope_digest: "scope-readonly",
              tool_call_count: 2,
              completed_count: 2,
              failed_count: 0,
              tool_receipts: [
                { tool_call_id: "call-read-1", tool_id: "read_file", status: "succeeded" },
                { tool_call_id: "call-grep-1", tool_id: "grep", status: "succeeded" },
              ],
            },
          },
          {
            repositoryId: secondary.codingWorkspaceId,
            status: "failed",
            summary: "0 recorded operations succeeded; 2 failed or were denied. This is operation evidence, not a verification verdict.",
            receipt: {
              scope_digest: "scope-readonly",
              tool_call_count: 2,
              completed_count: 0,
              failed_count: 2,
              tool_receipts: [
                { tool_call_id: "call-bash-1", tool_id: "run_command", status: "denied" },
                { tool_call_id: "call-write-1", tool_id: "write_file", status: "denied" },
              ],
            },
          },
        ],
      };
    },
    async mergeCodingChild() {
      throw new Error("scoped execution has no child Runs");
    },
    async cancelCodingTask() {},
  };

  const outcome = await new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "readonly-integration",
      leaseMs: 1_000,
      now: () => 30,
    }),
    now: () => 30,
  }).execute({
    schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
    installation,
    task,
  });

  expect(outcome.status).toBe("completed");
  expect(outcome.resultText).toBe(answer);
  expect(outcome.repositoryResults?.map((item) => [item.repositoryId, item.status]))
    .toEqual([
      [value.codingWorkspace.codingWorkspaceId, "completed"],
      [secondary.codingWorkspaceId, "failed"],
    ]);
});

test("coordinator settles governance-denial repositories as succeeded with the answer preserved", async () => {
  const scenarios = [
    { name: "executor observation", codingResult: undefined },
    {
      name: "Aerie coding result",
      codingResult: {
        schemaVersion: "aerie.coding-result.v1" as const,
        runId: "readonly-parent-run",
        status: "completed" as const,
        summary: "两仓库核对完成",
        details: "两仓库核对完成：holmes 侧实读源码验证，xtest 侧本轮仅能推断。",
        proposedQuality: "complete" as const,
        facts: [],
        evidence: [],
        artifacts: [],
        gaps: [],
        waitingQuestion: null,
        error: null,
      },
    },
  ];
  for (const scenario of scenarios) {
    const value = fixture(`group-readonly-denial-settlement-${scenario.name}`);
    const secondaryRoot = mkdtempSync(join(tmpdir(), "voxloom-coding-repo-secondary-"));
    roots.push(secondaryRoot);
    const secondary = value.registry.createCodingWorkspace({
      displayName: "Secondary",
      rootPath: secondaryRoot,
    });
    const installation = {
      ...value.installation,
      repositoryBindings: [
        {
          bindingId: "binding-default",
          codingWorkspaceId: value.codingWorkspace.codingWorkspaceId,
          ordinal: 0,
          revision: 1,
          accessMode: "read_only" as const,
          isDefault: true,
        },
        {
          bindingId: "binding-secondary",
          codingWorkspaceId: secondary.codingWorkspaceId,
          ordinal: 1,
          revision: 1,
          accessMode: "read_only" as const,
          isDefault: false,
        },
      ],
    };
    const capabilities = { repositoryScopeV1: { maxRepositories: 16 } };
    const admitted = new CodingTaskService(value.registry, value.workspaces, {
      executorKind: "runtime",
      executorIdentity: "embedded-runtime",
      capabilities,
    }).admit({
      installation,
      inbox: value.inbox,
      agent: value.agent,
      codingWorkspace: secondary,
      repositories: [
        { codingWorkspaceId: value.codingWorkspace.codingWorkspaceId, accessMode: "read_only" },
        { codingWorkspaceId: secondary.codingWorkspaceId, accessMode: "read_only" },
      ],
      defaultRepositoryId: secondary.codingWorkspaceId,
      requiresWrite: false,
      eventSourced: true,
      admittedAt: 20,
    } as never);
    const store = value.workspaces.open(installation);
    const attemptId = `${admitted.taskId}:attempt:1`;
    const answer = scenario.codingResult === undefined
      ? "两仓库核对完成：holmes 侧实读源码验证，xtest 侧本轮仅能推断。"
      : scenario.codingResult.details;
    const governanceDeniedRepository = {
      repositoryId: secondary.codingWorkspaceId,
      status: "failed" as const,
      summary: "0 recorded operations succeeded; 1 failed or were denied.",
      receipt: {
        scope_digest: "scope-readonly",
        tool_call_count: 1,
        completed_count: 0,
        failed_count: 1,
        tool_receipts: [
          { tool_call_id: "call-bash-1", tool_id: "run_command", status: "denied" },
        ],
      },
    };
    const workerId = "scheduler-readonly-denial";
    const claimed = value.registry.claimCodingTask(workerId, 30, 1_000)!;
    expect(claimed.taskId).toBe(admitted.taskId);
    let executed = 0;

    await new CodingTaskExecutionCoordinator({
      registry: value.registry,
      workspaces: value.workspaces,
      executor: {
        execute: async () => {
          executed += 1;
          return {
            status: "completed" as const,
            resultText: answer,
            errorText: "",
            integrationState: "completed" as const,
            completedAt: 40,
            ...(scenario.codingResult === undefined ? {} : { codingResult: scenario.codingResult }),
            repositoryResults: [governanceDeniedRepository],
          };
        },
      },
      now: () => 40,
    }).executeClaimed({
      schedule: value.registry.getCodingTaskSchedule(admitted.taskId)!,
      installation,
      task: store.getCodingTask(admitted.taskId)!,
      workerId,
      leaseMs: 1_000,
    });
    expect(executed).toBe(1);

    const settledTask = store.getCodingTask(admitted.taskId)!;
    expect(settledTask.status).toBe("completed");
    expect(settledTask.resultText).toBe(answer);
    expect(settledTask.errorText).toBe("");
    expect(store.getCodingTaskAttempt(attemptId)?.status).toBe("completed");
    expect(value.registry.getCodingTaskSchedule(admitted.taskId)?.status).toBe("completed");
  }
});

test("a legacy writer contends on the Git common identity used by scoped writers", async () => {
  const value = fixture("group-legacy-repository-lease");
  const gitMetadataRoot = mkdtempSync(join(tmpdir(), "voxloom-git-common-"));
  roots.push(gitMetadataRoot);
  const gitDir = join(gitMetadataRoot, "worktrees", "legacy");
  const gitCommonDir = join(gitMetadataRoot, "common");
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(gitCommonDir, { recursive: true });
  writeFileSync(join(gitDir, "commondir"), "../../common\n", "utf8");
  writeFileSync(
    join(value.codingWorkspace.rootPath, ".git"),
    `gitdir: ${gitDir}\n`,
    "utf8",
  );
  const task = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "runtime",
    executorIdentity: "embedded-runtime",
  }).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  expect(value.registry.acquireCodingRepositoryLeases({
    repositoryIdentities: [gitCommonDir],
    owner: "scoped-writer",
    now: 25,
    leaseMs: 1_000,
  })).not.toBeNull();
  let runtimeCalls = 0;
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      runtimeCalls += 1;
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "legacy-session",
        runtimeRunId: "legacy-run",
        runtimeTaskId: "legacy-run",
        status: "completed",
        resultText: "unexpected execution",
        errorText: "",
        childRuns: [],
      };
    },
    async mergeCodingChild() {
      throw new Error("no child Runs expected");
    },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "legacy-lease-integration",
      leaseMs: 1_000,
      now: () => 30,
    }),
    now: () => 30,
  });

  try {
    await expect(runner.execute({
      schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
      installation: value.installation,
      task,
    })).rejects.toThrow(/repository scope is busy/u);
    expect(runtimeCalls).toBe(0);
  } finally {
    value.registry.releaseCodingRepositoryLeases({
      repositoryIdentities: [gitCommonDir],
      owner: "scoped-writer",
    });
  }
});

test("losing a repository lease cancels the active parent Run", async () => {
  const value = fixture("group-repository-lease-loss");
  const task = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "runtime",
    executorIdentity: "embedded-runtime",
  }).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  let currentNow = 30;
  let settleRuntime!: () => void;
  const cancellations: Array<{ runtimeRunId: string; operationId: string }> = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      await input.onStarted?.({
        runtimeSessionId: "lease-loss-session",
        runtimeRunId: "lease-loss-run",
      });
      currentNow = 100;
      expect(value.registry.acquireCodingRepositoryLeases({
        repositoryIdentities: [value.codingWorkspace.rootPath],
        owner: "replacement-owner",
        now: currentNow,
        leaseMs: 1_000,
      })).not.toBeNull();
      await new Promise<void>((resolve) => {
        settleRuntime = resolve;
      });
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "lease-loss-session",
        runtimeRunId: "lease-loss-run",
        runtimeTaskId: "lease-loss-run",
        status: "cancelled",
        resultText: "",
        errorText: "repository lease lost",
        childRuns: [],
      };
    },
    async mergeCodingChild() {
      throw new Error("no child Runs expected");
    },
    async cancelCodingTask(input) {
      cancellations.push(input);
      settleRuntime();
    },
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "lease-loss-integration",
      leaseMs: 1_000,
      now: () => currentNow,
    }),
    repositoryLeaseMs: 30,
    now: () => currentNow,
  });

  await expect(runner.execute({
    schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
    installation: value.installation,
    task,
  })).rejects.toThrow(/repository lease was lost/u);
  expect(cancellations).toEqual([{
    runtimeRunId: "lease-loss-run",
    operationId: `voxloom:${task.taskId}:attempt:1:repository-lease-lost`,
  }]);
  expect(value.registry.acquireCodingRepositoryLeases({
    repositoryIdentities: [value.codingWorkspace.rootPath],
    owner: "third-owner",
    now: 101,
    leaseMs: 1_000,
  })).toBeNull();
  value.registry.releaseCodingRepositoryLeases({
    repositoryIdentities: [value.codingWorkspace.rootPath],
    owner: "replacement-owner",
  });
});

test("migrates existing coding tasks to the runtime executor identity", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const databasePath = value.workspaces.open(value.installation).paths.database;
  value.workspaces.close();
  const raw = new Database(databasePath, { strict: true });
  raw.query("UPDATE workspace_meta SET schema_version=5 WHERE singleton=1").run();
  raw.close();

  const reopened = value.workspaces.open(value.installation);
  expect(reopened.identity().schemaVersion).toBe(32); // current workspace version (Codex fix D1)
  expect(reopened.getCodingTask(task.taskId)).toMatchObject({
    request: task.request,
    executorKind: "runtime",
    executorIdentity: "",
    resumeId: "",
  });
  expect(reopened.listCodingTaskEvents(task.taskId)).toHaveLength(1);
});

test("executor routing keeps in-flight tasks on their snapshotted host", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const schedule = value.registry.claimCodingTask("worker", 21, 1_000)!;
  const calls: string[] = [];
  const outcome = {
    status: "completed" as const,
    resultText: "done",
    errorText: "",
    integrationState: "completed" as const,
    completedAt: 30,
  };
  const router = new CodingTaskExecutorRouter({
    runtime: {
      identity: "runtime",
      executor: {
        async execute() {
          calls.push("runtime");
          return outcome;
        },
      },
    },
    aerie: {
      identity: "sha256:aerie-v1",
      executor: {
        async execute() {
          calls.push("aerie");
          return outcome;
        },
      },
    },
  });

  await router.execute({
    schedule,
    installation: value.installation,
    task: { ...task, executorKind: "runtime", executorIdentity: "" },
  });
  await router.execute({
    schedule,
    installation: value.installation,
    task: {
      ...task,
      executorKind: "aerie",
      executorIdentity: "sha256:aerie-v1",
    },
  });
  await expect(router.execute({
    schedule,
    installation: value.installation,
    task: {
      ...task,
      executorKind: "aerie",
      executorIdentity: "sha256:aerie-v0",
    },
  })).rejects.toThrow("identity");

  expect(calls).toEqual(["runtime", "aerie"]);
});

test("routes qca tasks to the qca binding and rejects unrecognized kinds", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const schedule = value.registry.claimCodingTask("worker", 21, 1_000)!;
  const calls: string[] = [];
  const outcome = {
    status: "completed" as const,
    resultText: "done",
    errorText: "",
    integrationState: "completed" as const,
    completedAt: 30,
  };
  const runtime = {
    identity: "runtime",
    executor: {
      async execute() {
        calls.push("runtime");
        return outcome;
      },
    },
  };
  const router = new CodingTaskExecutorRouter({
    runtime,
    qca: {
      identity: "qca",
      executor: {
        async execute() {
          calls.push("qca");
          return outcome;
        },
      },
    },
  });

  await router.execute({
    schedule,
    installation: value.installation,
    task: { ...task, executorKind: "qca", executorIdentity: "qca" },
  });
  expect(calls).toEqual(["qca"]);

  await expect(router.execute({
    schedule,
    installation: value.installation,
    task: { ...task, executorKind: "qca", executorIdentity: "qca-v0" },
  })).rejects.toThrow("QCA executor identity is unavailable");

  const bare = new CodingTaskExecutorRouter({ runtime });
  await expect(bare.execute({
    schedule,
    installation: value.installation,
    task: { ...task, executorKind: "qca", executorIdentity: "qca" },
  })).rejects.toThrow("QCA executor is unavailable");

  await expect(router.execute({
    schedule,
    installation: value.installation,
    task: {
      ...task,
      executorKind: "hosted" as CodingTaskRecord["executorKind"],
      executorIdentity: "",
    },
  })).rejects.toThrow("unrecognized");
  await expect(bare.execute({
    schedule,
    installation: value.installation,
    task: {
      ...task,
      executorKind: "hosted" as CodingTaskRecord["executorKind"],
      executorIdentity: "",
    },
  })).rejects.toThrow("unrecognized");
  expect(calls).toEqual(["qca"]);
});

test("keeps task content invisible across installation workspaces", () => {
  const first = fixture("group-a");
  const second = fixture("group-b");
  const task = new CodingTaskService(first.registry, first.workspaces).admit({
    installation: first.installation,
    inbox: first.inbox,
    agent: first.agent,
    codingWorkspace: first.codingWorkspace,
    admittedAt: 20,
  });

  expect(first.workspaces.open(first.installation).getCodingTask(task.taskId)).toEqual(task);
  expect(second.workspaces.open(second.installation).getCodingTask(task.taskId)).toBeNull();
  expect(second.workspaces.open(second.installation).listCodingTasks()).toEqual([]);
});

test("persists coding task message effects with optimistic transitions", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const created = store.createCodingTaskMessageEffect({
    taskId: task.taskId,
    kind: "acceptance",
    state: "pending",
    attemptCount: 0,
    content: "收到，任务已进入后台。",
    providerReceipt: "",
    lastError: "",
    revision: 1,
    updatedAt: 20,
  });

  expect(created.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(
    store.createCodingTaskMessageEffect({
      taskId: task.taskId,
      kind: "acceptance",
      state: "pending",
      attemptCount: 0,
      content: "收到，任务已进入后台。",
      providerReceipt: "",
      lastError: "",
      revision: 1,
      updatedAt: 20,
    }),
  ).toEqual(created);
  const delivering = store.transitionCodingTaskMessageEffect({
    taskId: task.taskId,
    kind: "acceptance",
    expectedRevision: 1,
    expectedState: "pending",
    nextState: "delivering",
    attemptCount: 1,
    providerReceipt: "",
    lastError: "",
    updatedAt: 21,
  });
  expect(delivering).toMatchObject({ state: "delivering", revision: 2 });
  expect(() =>
    store.transitionCodingTaskMessageEffect({
      taskId: task.taskId,
      kind: "acceptance",
      expectedRevision: 1,
      expectedState: "pending",
      nextState: "failed",
      attemptCount: 1,
      providerReceipt: "",
      lastError: "stale",
      updatedAt: 22,
    }),
  ).toThrow("coding task message effect revision conflict");
  expect(store.listCodingTaskMessageEffects(task.taskId)).toEqual([delivering]);
});

test("orders coding task message schedules after acceptance", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  value.registry.ensureCodingTaskMessageSchedule({
    taskId: task.taskId,
    kind: "acceptance",
    installationId: task.installationId,
    status: "pending",
    availableAt: 20,
  });
  for (const kind of ["completion_group", "completion_direct"] as const) {
    value.registry.ensureCodingTaskMessageSchedule({
      taskId: task.taskId,
      kind,
      installationId: task.installationId,
      status: "blocked",
      availableAt: 30,
    });
  }

  expect(
    value.registry.claimCodingTaskMessageFor(
      task.taskId,
      "acceptance",
      "message-a",
      20,
      100,
    ),
  ).toMatchObject({ kind: "acceptance", status: "processing" });
  value.registry.completeCodingTaskMessageSchedule(
    task.taskId,
    "acceptance",
    "completed",
    21,
  );
  expect(value.registry.releaseCodingTaskCompletionSchedules(task.taskId, 22)).toBe(2);
  expect(
    value.registry.claimCodingTaskMessage("message-b", 30, 100),
  ).toMatchObject({ kind: "completion_group", status: "processing" });
  value.registry.retryCodingTaskMessageSchedule(
    task.taskId,
    "completion_group",
    40,
  );
  expect(
    value.registry.claimCodingTaskMessageFor(
      task.taskId,
      "completion_group",
      "message-c",
      39,
      100,
    ),
  ).toBeNull();
  expect(
    value.registry.claimCodingTaskMessageFor(
      task.taskId,
      "completion_group",
      "message-c",
      40,
      100,
    ),
  ).toMatchObject({
    kind: "completion_group",
    status: "processing",
    attemptCount: 2,
  });
  value.registry.completeCodingTaskMessageSchedule(
    task.taskId,
    "completion_group",
    "completed",
    41,
  );
  expect(
    value.registry.getCodingTaskMessageSchedule(task.taskId, "completion_group"),
  ).toMatchObject({ status: "completed" });
});

test("protocol-v2 background completion waits for acceptance then delivers group and direct", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修改 README 并验证",
      steps: ["修改 README", "运行测试"],
      deliverables: ["Commit"],
      source: "model",
    },
    acknowledgement: "收到，任务已进入后台。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: {
      resultText: "README 已更新。\n测试全部通过。",
      publicProjection: {
        ...task.publicProjection,
        status: "completed",
        summary: "README 已更新。\n测试全部通过。",
        resumable: false,
      },
      integrationState: "completed",
      completedAt: 30,
    },
  });
  materializeCodingTaskCompletionEffects(value.registry, store, completed, 30);

  expect(
    value.registry.getCodingTaskMessageSchedule(task.taskId, "completion_group"),
  ).toMatchObject({ status: "blocked" });
  expect(
    value.registry.getCodingTaskMessageSchedule(task.taskId, "completion_direct"),
  ).toMatchObject({ status: "blocked" });

  const sent: Array<{ target: MessageTarget; text: string }> = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      send: async (target, message) => {
        sent.push({ target, text: message.text });
        return { providerMessageId: `receipt-${sent.length}`, mode: "proactive" };
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);
  expect(sent[0]?.text).toBe("收到，任务已进入后台。");
  expect(
    value.registry.getCodingTaskMessageSchedule(task.taskId, "completion_group"),
  ).toMatchObject({ status: "pending" });
  await scheduler.tick(41);
  await scheduler.tick(42);

  expect(sent).toHaveLength(3);
  expect(sent[1]?.target).toMatchObject({
    conversationKind: "group",
    addressing: "conversation",
  });
  expect(sent[1]?.text).toStartWith("@User group-a README 已更新。");
  expect(sent[2]?.target).toMatchObject({
    conversationKind: "direct",
    senderId: "staff-group-a",
    addressing: "originator",
  });
  expect(sent[2]?.text).toContain("测试全部通过");
  expect(store.getCodingTask(task.taskId)).toMatchObject({
    status: "completed",
    notificationState: "delivered",
  });
});

test("protocol-v2 direct completion uses a titled feedback card", async () => {
  const value = fixture("group-a");
  const connection = value.registry.getConnection("c1")!;
  value.registry.configureConnection(
    "c1",
    {
      defaultAgentId: connection.defaultAgentId,
      streamingCardTemplateId: "template-v1",
      codingCardTemplateId: "coding-template-v1",
      streamingCardContentKey: "content",
    },
    connection.revision,
  );
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    requiresWrite: false,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: {
      resultText: "架构分析完成。",
      publicProjection: {
        ...task.publicProjection,
        status: "completed",
        summary: "架构分析完成。",
        resumable: false,
      },
      integrationState: "completed",
      completedAt: 30,
    },
  });
  materializeCodingTaskCompletionEffects(value.registry, store, completed, 30);

  const sent: string[] = [];
  const starts: StreamStart[] = [];
  const updates: StreamUpdate[] = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      capabilities: () => ({
        reaction: true,
        streamingMessage: true,
        directSend: true,
      }),
      send: async (_target, message) => {
        sent.push(message.text);
        return { providerMessageId: `receipt-${sent.length}`, mode: "proactive" };
      },
      startStream: async (input) => {
        starts.push(input);
      },
      updateStream: async (input) => {
        updates.push(input);
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);
  await scheduler.tick(41);
  await scheduler.tick(42);

  expect(sent).toHaveLength(2);
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({
    templateId: "coding-template-v1",
    contentKey: "content",
    title: "任务回复",
    feedbackEnabled: true,
    generationMeta: "",
    target: { conversationKind: "direct", addressing: "originator" },
  });
  expect(starts[0]?.content).toContain("架构分析完成。");
  expect(starts[0]?.content).not.toContain("闭环");
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({
    final: true,
    full: true,
    error: false,
    generationMeta: expect.stringMatching(
      /^<0\.1 秒 · \d+ 字\/秒 · 生成于 \d{2}:\d{2}$/,
    ),
  });
  expect(value.registry.ensureMessageEffect(value.inbox.inboxId)).toMatchObject({
    cardState: "finalized",
  });
});

test("protocol-v2 direct completion falls back to the built-in coding card template", async () => {
  const value = fixture("group-a");
  const connection = value.registry.getConnection("c1")!;
  value.registry.configureConnection(
    "c1",
    {
      defaultAgentId: connection.defaultAgentId,
      streamingCardTemplateId: null,
      codingCardTemplateId: null,
      streamingCardContentKey: "content",
    },
    connection.revision,
  );
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    requiresWrite: false,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: {
      resultText: "架构分析完成。",
      publicProjection: {
        ...task.publicProjection,
        status: "completed",
        summary: "架构分析完成。",
        resumable: false,
      },
      integrationState: "completed",
      completedAt: 30,
    },
  });
  materializeCodingTaskCompletionEffects(value.registry, store, completed, 30);

  const sent: string[] = [];
  const starts: StreamStart[] = [];
  const updates: StreamUpdate[] = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      capabilities: () => ({
        reaction: true,
        streamingMessage: true,
        directSend: true,
      }),
      send: async (_target, message) => {
        sent.push(message.text);
        return { providerMessageId: `receipt-${sent.length}`, mode: "proactive" };
      },
      startStream: async (input) => {
        starts.push(input);
      },
      updateStream: async (input) => {
        updates.push(input);
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);
  await scheduler.tick(41);
  await scheduler.tick(42);

  expect(sent).toHaveLength(2);
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({
    templateId: DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID,
    contentKey: "content",
    title: "任务回复",
    target: { conversationKind: "direct", addressing: "originator" },
  });
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({ final: true, error: false });
});

test("protocol-v2 source card title uses the public task intention", async () => {
  const value = fixture("direct-title", "direct");
  const connection = value.registry.getConnection("c1")!;
  value.registry.configureConnection(
    "c1",
    {
      defaultAgentId: connection.defaultAgentId,
      streamingCardTemplateId: "template-v1",
      codingCardTemplateId: "coding-template-v1",
      streamingCardContentKey: "content",
    },
    connection.revision,
  );
  new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: `检查 ${value.codingWorkspace.rootPath}/private/key.txt`,
      steps: [],
      deliverables: [],
      source: "model",
    },
    acknowledgement: "收到，任务已进入后台。",
    requiresWrite: false,
    admittedAt: 20,
  });
  const starts: StreamStart[] = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      capabilities: () => ({
        reaction: false,
        streamingMessage: true,
        directSend: true,
      }),
      send: async () => ({ providerMessageId: "plain", mode: "proactive" }),
      startStream: async (input) => {
        starts.push(input);
      },
      updateStream: async () => {},
    },
    workerId: "notification-title",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(21);

  expect(starts).toHaveLength(1);
  expect(starts[0]?.title).toBe("检查 本地文件");
  expect(starts[0]?.title).not.toContain(value.codingWorkspace.rootPath);
});

test("protocol-v2 completion effects fail independently without changing task result", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const acceptanceSchedule = value.registry.claimCodingTaskMessageFor(
    task.taskId,
    "acceptance",
    "setup",
    20,
    100,
  )!;
  const acceptance = store.getCodingTaskMessageEffect(task.taskId, "acceptance")!;
  store.transitionCodingTaskMessageEffect({
    taskId: task.taskId,
    kind: "acceptance",
    expectedRevision: acceptance.revision,
    expectedState: acceptance.state,
    nextState: "delivered",
    attemptCount: acceptanceSchedule.attemptCount,
    providerReceipt: "ack",
    lastError: "",
    updatedAt: 21,
  });
  value.registry.completeCodingTaskMessageSchedule(
    task.taskId,
    "acceptance",
    "completed",
    21,
  );
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: { resultText: "实现完成。", completedAt: 30 },
  });
  materializeCodingTaskCompletionEffects(value.registry, store, completed, 30);
  const sends: string[] = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      send: async (target) => {
        sends.push(target.conversationKind);
        if (target.conversationKind === "group") {
          throw new ChannelSendError("permanent", "group unavailable");
        }
        return { providerMessageId: "direct", mode: "proactive" };
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);
  await scheduler.tick(41);

  expect(sends).toEqual(["group", "direct"]);
  expect(store.getCodingTaskMessageEffect(task.taskId, "completion_group"))
    .toMatchObject({ state: "failed" });
  expect(store.getCodingTaskMessageEffect(task.taskId, "completion_direct"))
    .toMatchObject({ state: "delivered" });
  expect(store.getCodingTask(task.taskId)).toMatchObject({
    status: "completed",
    notificationState: "failed",
  });
});

test("protocol-v2 group completion sanitizes textual attribution and local paths", () => {
  const value = fixture("group-a");
  const accepted = value.registry.acceptEvent({
    ...value.inbox.event,
    transportEventId: "event-malicious-name",
    senderDisplayName: "Bad@\r\nName /Users/operator/private-repository",
    occurredAt: 12,
    receivedAt: 13,
  });
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.registry.getInbox(accepted.inboxId)!,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: { resultText: "完成。", completedAt: 30 },
  });
  materializeCodingTaskCompletionEffects(value.registry, store, completed, 30);

  const firstLine = store
    .getCodingTaskMessageEffect(task.taskId, "completion_group")!
    .content.split("\n")[0]!;
  expect(firstLine).toBe("@Bad Name 本地文件 请修改 group-a 的 README 并运行测试");
  // The only "@" is the one the host writes to address the asker.
  expect(firstLine.slice(1)).not.toContain("@");
  expect(firstLine).not.toContain("\r");
  expect(firstLine).not.toContain("/Users/operator");
});

test("protocol-v2 completion messages render only the public projection", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: {
      resultText: "private result at /Users/operator/secret-repository/src/index.ts",
      errorText: "private token=do-not-publish",
      publicProjection: {
        ...task.publicProjection,
        status: "completed",
        summary: "公开摘要：实现与验证均已完成。",
        resumable: false,
      },
      completedAt: 30,
    },
  });

  materializeCodingTaskCompletionEffects(value.registry, store, completed, 30);

  const content = store.listCodingTaskMessageEffects(task.taskId)
    .filter((effect) => effect.kind !== "acceptance")
    .map((effect) => effect.content)
    .join("\n");
  expect(content).toContain("公开摘要：实现与验证均已完成。");
  expect(content).not.toContain("/Users/operator/secret-repository");
  expect(content).not.toContain("do-not-publish");
});

test("protocol-v2 completion floors workspace pool paths under disclosure", () => {
  const value = fixture("group-pool-floor");
  const poolRoot = mkdtempSync(join(tmpdir(), "voxloom-external-pool-"));
  roots.push(poolRoot);
  const node = value.registry.ensureLocalExecutionNode();
  value.registry.createWorkspacePool({
    nodeId: node.nodeId,
    displayName: "External pool",
    rootPath: poolRoot,
    labels: [],
    maxConcurrentLeases: 1,
  });
  const agent = value.registry.updateAgent(value.agent.agentId, value.agent.revision, {
    discloseCodePaths: true,
  });
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: {
      publicProjection: {
        ...task.publicProjection,
        status: "completed",
        summary: `\`\`\`\n${poolRoot}/run-1/result.txt\n\`\`\``,
        resumable: false,
      },
      completedAt: 30,
    },
  });

  service.reconcileInstallation(value.installation, 31);

  const content = store.listCodingTaskMessageEffects(task.taskId)
    .filter((effect) => effect.kind !== "acceptance")
    .map((effect) => effect.content)
    .join("\n");
  expect(content).toContain("本地文件");
  expect(content).not.toContain(poolRoot);
});

test("protocol-v2 direct-origin completion creates no group effect", () => {
  const value = fixture("direct-a", "direct");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: { resultText: "完成。", completedAt: 30 },
  });
  materializeCodingTaskCompletionEffects(value.registry, store, completed, 30);

  expect(store.listCodingTaskMessageEffects(task.taskId).map((effect) => effect.kind))
    .toEqual(["acceptance", "completion_direct"]);
  expect(
    value.registry.getCodingTaskMessageSchedule(task.taskId, "completion_group"),
  ).toBeNull();
});

test("reclaims expired task leases without copying task content globally", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });

  expect(value.registry.claimCodingTask("worker-a", 20, 50)?.taskId).toBe(task.taskId);
  expect(value.registry.claimCodingTask("worker-b", 69, 50)).toBeNull();
  expect(value.registry.claimCodingTask("worker-b", 71, 50)).toMatchObject({
    taskId: task.taskId,
    attemptCount: 2,
    leaseOwner: "worker-b",
  });
});

test("heartbeats only the current unexpired task lease owner", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  value.registry.claimCodingTask("worker-a", 20, 50);

  expect(
    value.registry.heartbeatCodingTask(task.taskId, "worker-a", 30, 80),
  ).toMatchObject({ leaseOwner: "worker-a", leaseUntil: 110 });
  expect(() =>
    value.registry.heartbeatCodingTask(task.taskId, "worker-b", 31, 80),
  ).toThrow("coding task lease ownership changed");
  expect(() =>
    value.registry.heartbeatCodingTask(task.taskId, "worker-a", 111, 80),
  ).toThrow("coding task lease ownership changed");
});

test("advances local task state with compare-and-swap and append-only evidence", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const running = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: 1,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30,
    eventType: "run.started",
    detail: { worker: "worker-a" },
    patch: {
      attemptCount: 1,
      runtimeSessionId: "session-1",
      parentRuntimeRunId: "run-parent",
      startedAt: 30,
    },
  });

  expect(running).toMatchObject({
    status: "running",
    revision: 2,
    attemptCount: 1,
    runtimeSessionId: "session-1",
    parentRuntimeRunId: "run-parent",
  });
  expect(() =>
    store.transitionCodingTask({
      taskId: task.taskId,
      expectedRevision: 1,
      expectedStatus: "queued",
      nextStatus: "running",
      updatedAt: 31,
      eventType: "run.started",
      detail: {},
    }),
  ).toThrow("revision conflict");
  expect(
    store.recordCodingTaskRun({
      taskId: task.taskId,
      runtimeRunId: "run-child-1",
      runtimeSessionId: "session-child-1",
      role: "child",
      status: "completed",
      receipt: { worktree: "digest-only", actorId: task.actorId },
      createdAt: 32,
      updatedAt: 33,
    }),
  ).toMatchObject({ runtimeRunId: "run-child-1", role: "child" });
  expect(store.listCodingTaskEvents(task.taskId)).toEqual([
    {
      taskId: task.taskId,
      sequence: 1,
      eventType: "admitted",
      detail: {},
      createdAt: 20,
    },
    {
      taskId: task.taskId,
      sequence: 2,
      eventType: "run.started",
      detail: { worker: "worker-a" },
      createdAt: 30,
    },
  ]);
});

test("repairs a missing global index after local task admission commits", () => {
  const value = fixture("group-a");
  let failed = false;
  const interruptedSchedule: CodingTaskSchedulePort = {
    ensureCodingTaskSchedule() {
      failed = true;
      throw new Error("simulated registry interruption");
    },
  };
  const interrupted = new CodingTaskService(
    interruptedSchedule,
    value.workspaces,
  );

  expect(() =>
    interrupted.admit({
      installation: value.installation,
      inbox: value.inbox,
      agent: value.agent,
      codingWorkspace: value.codingWorkspace,
      acknowledgement: "收到，任务已进入后台。",
      admittedAt: 20,
    }),
  ).toThrow("simulated registry interruption");
  expect(failed).toBe(true);
  const taskId = codingTaskIdForInbox(value.inbox.inboxId);
  expect(value.workspaces.open(value.installation).getCodingTask(taskId)).not.toBeNull();
  expect(
    value.workspaces
      .open(value.installation)
      .getCodingTaskMessageEffect(taskId, "acceptance"),
  ).toMatchObject({ state: "pending", content: "收到，任务已进入后台。" });
  expect(value.registry.getCodingTaskSchedule(taskId)).toBeNull();

  const repaired = new CodingTaskService(value.registry, value.workspaces)
    .reconcileInstallation(value.installation, 30);
  expect(repaired).toBe(2);
  expect(value.registry.getCodingTaskSchedule(taskId)).toMatchObject({
    taskId,
    installationId: value.installation.installationId,
    status: "queued",
  });
  expect(
    value.registry.getCodingTaskMessageSchedule(taskId, "acceptance"),
  ).toMatchObject({ status: "pending" });
});

test.each([
  ["V2", "coding_delivery_schedule_outbox"],
  ["V3", "projection_checkpoints"],
] as const)("rolls back a partial local %s admission and admits the same inbox on retry", (version, failTable) => {
  const value = fixture("group-atomic-admission");
  const service = new CodingTaskService(value.registry, value.workspaces);
  let store = value.workspaces.open(value.installation);
  const db = new Database(store.paths.database);
  const eventSourced = version === "V3";
  const taskId = codingTaskIdForInbox(value.inbox.inboxId);
  const attemptId = initialAttemptId(taskId);
  const snapshotId = permissionSnapshotId(attemptId);
  const input = {
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    eventSourced,
    sourceForgetEpoch: 3,
    requiresWrite: false,
    admittedAt: 20,
  };

  try {
    db.exec(`CREATE TRIGGER fail_admission BEFORE INSERT ON ${failTable}
      BEGIN SELECT RAISE(ABORT, 'injected workspace admission failure'); END`);
    expect(() => service.admit(input)).toThrow("injected workspace admission failure");
    expect(store.getCodingTask(taskId)).toBeNull();
    expect(store.listCodingTaskEvents(taskId)).toEqual([]);
    expect(store.getCodingTaskMessageEffect(taskId, "acceptance")).toBeNull();
    expect(store.getLogicalCodingTask(taskId)).toBeNull();
    expect(store.getCodingTaskAttempt(attemptId)).toBeNull();
    expect(store.getCodingPermissionSnapshot(snapshotId)).toBeNull();
    expect(store.getCodingTaskSpec(taskSpecId(attemptId))).toBeNull();
    expect(store.listCodingTaskDeliveries(attemptId)).toEqual([]);
    expect(store.domainEvents().readAfter(0, 30)).toEqual([]);
    expect(db.query("SELECT command_id FROM domain_commands").all()).toEqual([]);
    expect(db.query("SELECT 1 FROM projection_checkpoints").all()).toEqual([]);
    expect(store.listPendingCodingScheduleIntents()).toEqual([]);
    expect(store.listPendingCodingDeliveryScheduleIntents()).toEqual([]);
    expect(value.registry.getCodingTaskSchedule(taskId)).toBeNull();
    expect(value.registry.getCodingAttemptSchedule(attemptId)).toBeNull();

    db.exec("DROP TRIGGER fail_admission");
    value.workspaces.close();
    store = value.workspaces.open(value.installation);
    expect(store.getCodingTask(taskId)).toBeNull();
    expect(store.getLogicalCodingTask(taskId)).toBeNull();
    const retry = service.admit(input);
    expect(retry.taskId).toBe(taskId);
    expect(store.getCodingTaskSourceForgetEpoch(taskId)).toBe(3);
    expect(store.getCodingTaskBindingEpoch(taskId)).toBe(value.installation.bindingEpoch);
    expect(store.getLogicalCodingTask(taskId)?.latestAttemptId).toBe(attemptId);
    const permission = store.getCodingPermissionSnapshot(snapshotId);
    expect(permission).toMatchObject({ attemptId, accessMode: "read_only", authorizedAt: 20 });
    expect(store.getCodingTaskSpec(taskSpecId(attemptId))?.permissionSnapshot ?? null).toEqual(permission);
    expect(store.listCodingTaskDeliveries(attemptId)).toHaveLength(1);
    const events = store.domainEvents().readAfter(0, 30);
    expect(events).toHaveLength(eventSourced ? 4 : 0);
    expect(store.listCodingTaskEvents(taskId)).toMatchObject([{ eventType: "admitted", createdAt: 20 }]);
    expect(store.getCodingTaskMessageEffect(taskId, "acceptance")?.content)
      .toBe(eventSourced ? undefined : input.acknowledgement);
    expect(value.registry.getCodingAttemptSchedule(attemptId)).toMatchObject({ status: "queued", availableAt: 20 });
    expect(service.admit({ ...input, sourceForgetEpoch: 4, requiresWrite: true, admittedAt: 30 })).toEqual(retry);
    expect(store.getCodingTaskSourceForgetEpoch(taskId)).toBe(3);
    expect(store.getCodingPermissionSnapshot(snapshotId)).toEqual(permission);
    expect(store.domainEvents().readAfter(0, 30)).toEqual(events);
  } finally {
    db.close();
  }
});

test.each([
  ["V2", "before Registry write"],
  ["V2", "after Registry write"],
  ["V3", "before Registry write"],
  ["V3", "before checkpoint write"],
] as const)("startup reconciliation restores %s admission interrupted %s", (version, boundary) => {
  const value = fixture("group-startup-outbox");
  const eventSourced = version === "V3";
  const store = value.workspaces.open(value.installation);
  const events = store.domainEvents();
  const scheduleProjection = "coding-registry-schedule-v1";
  const failure = new Error(`interrupted ${boundary}`);
  if (boundary === "before checkpoint write") {
    const saveCheckpoint = events.saveCheckpoint.bind(events);
    events.saveCheckpoint = (checkpoint) => {
      if (checkpoint.projectionName === scheduleProjection) throw failure;
      saveCheckpoint(checkpoint);
    };
  } else {
    const ensureAttempt = value.registry.ensureCodingAttemptSchedule.bind(value.registry);
    value.registry.ensureCodingAttemptSchedule = (input) => {
      if (boundary === "after Registry write") ensureAttempt(input);
      throw failure;
    };
  }

  expect(() => new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    messageProtocolVersion: 2,
    eventSourced,
    admittedAt: 20,
  })).toThrow(failure);

  const taskId = codingTaskIdForInbox(value.inbox.inboxId);
  const attemptId = store.getLogicalCodingTask(taskId)!.latestAttemptId;
  const [delivery] = store.listCodingTaskDeliveries(attemptId);
  const deliveryId = delivery!.deliveryId;
  const existingAttempt = boundary === "before Registry write" ? null :
    value.registry.claimCodingAttemptFor(attemptId, "existing-executor", 21, 100);
  if (boundary !== "before Registry write") expect(existingAttempt).not.toBeNull();
  const existingDelivery = boundary === "before checkpoint write" ?
    value.registry.claimCodingDeliveryFor(deliveryId, "existing-sender", 21, 100) : null;
  if (boundary === "before checkpoint write") expect(existingDelivery).not.toBeNull();

  expect(events.loadCheckpoint(scheduleProjection)).toBeNull();
  if (!eventSourced) {
    expect(store.listPendingCodingScheduleIntents()).toHaveLength(1);
    expect(store.listPendingCodingDeliveryScheduleIntents()).toHaveLength(1);
  }
  managers.pop()!.close();
  registries.pop()!.close();

  const registry = Registry.open(join(value.root, "registry.sqlite"));
  const workspaces = new WorkspaceManager(join(value.root, "workspaces"));
  registries.push(registry);
  managers.push(workspaces);
  const installation = registry.getInstallation(value.installation.installationId)!;
  const service = new CodingTaskService(registry, workspaces);
  const reopened = workspaces.open(installation);

  service.reconcileInstallation(installation, 30);

  const scheduledAttempt = registry.getCodingAttemptSchedule(attemptId);
  const scheduledDelivery = registry.getCodingDeliverySchedule(deliveryId);
  if (existingAttempt === null) {
    expect(scheduledAttempt).toMatchObject({ status: "queued", availableAt: 20, attemptCount: 0 });
  } else {
    expect(scheduledAttempt).toEqual(existingAttempt);
  }
  if (existingDelivery === null) {
    expect(scheduledDelivery).toMatchObject({ status: "pending", availableAt: 20, attemptCount: 0 });
  } else {
    expect(scheduledDelivery).toEqual(existingDelivery);
  }
  expect(reopened.listPendingCodingScheduleIntents()).toEqual([]);
  expect(reopened.listPendingCodingDeliveryScheduleIntents()).toEqual([]);
  const checkpoint = reopened.domainEvents().loadCheckpoint(scheduleProjection);
  if (eventSourced) {
    const last = reopened.domainEvents().readAfter(0, 200).at(-1);
    expect(checkpoint?.globalPosition).toBe(last!.globalPosition);
  }

  service.reconcileInstallation(installation, 31);

  expect(registry.getCodingAttemptSchedule(attemptId)).toEqual(scheduledAttempt);
  expect(registry.getCodingDeliverySchedule(deliveryId)).toEqual(scheduledDelivery);
  expect(reopened.domainEvents().loadCheckpoint(scheduleProjection)).toEqual(checkpoint);
});

test("reconciliation disables legacy sender schedules for event-sourced tasks", () => {
  const value = fixture("group-event-sourced-legacy-senders");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    messageProtocolVersion: 2,
    eventSourced: true,
    admittedAt: 20,
  });
  for (const kind of [
    "acceptance",
    "completion_group",
    "completion_direct",
  ] as const) {
    value.registry.ensureCodingTaskMessageSchedule({
      taskId: task.taskId,
      kind,
      installationId: task.installationId,
      status: kind === "acceptance" ? "pending" : "blocked",
      availableAt: 30,
    });
  }

  expect(service.reconcileInstallation(value.installation, 40)).toBeGreaterThanOrEqual(3);
  for (const kind of [
    "acceptance",
    "completion_group",
    "completion_direct",
  ] as const) {
    expect(value.registry.getCodingTaskMessageSchedule(task.taskId, kind))
      .toMatchObject({ status: "failed" });
  }
  service.reconcileInstallation(value.installation, 50);
  expect(value.registry.getCodingTaskMessageSchedule(task.taskId, "acceptance"))
    .toMatchObject({ status: "failed" });
});

test("reconciliation preserves resumable attention notifications", () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  value.registry.claimCodingTask("worker", 25, 1_000);
  const waiting = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "test.waiting",
    detail: {},
    patch: {
      resumeId: "resume-1",
      publicProjection: {
        ...task.publicProjection,
        status: "waiting",
        summary: "需要用户确认后继续。",
        resumable: true,
      },
    },
  });
  value.registry.completeCodingTaskSchedule(task.taskId, "waiting", 30);

  service.reconcileInstallation(value.installation, 40);

  expect(store.getCodingTask(task.taskId)).toMatchObject({
    status: "waiting",
    revision: waiting.revision,
  });
  expect(store.listCodingTaskMessageEffects(task.taskId).map((effect) => effect.kind))
    .toEqual(["acceptance", "completion_group", "completion_direct"]);
  expect(store.getCodingTaskMessageEffect(task.taskId, "completion_direct")?.content)
    .toContain("可恢复继续");
  expect(value.registry.getCodingTaskSchedule(task.taskId)).toMatchObject({
    status: "waiting",
  });
});

test("reconciliation fills each missing completion effect and schedule without rewriting existing effects", () => {
  const first = fixture("group-effect-crash");
  const firstService = new CodingTaskService(first.registry, first.workspaces);
  const firstTask = firstService.admit({
    installation: first.installation,
    inbox: first.inbox,
    agent: first.agent,
    codingWorkspace: first.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const firstStore = first.workspaces.open(first.installation);
  const failed = firstStore.transitionCodingTask({
    taskId: firstTask.taskId,
    expectedRevision: firstTask.revision,
    expectedStatus: "queued",
    nextStatus: "failed",
    updatedAt: 30,
    eventType: "test.failed",
    detail: {},
    patch: {
      publicProjection: {
        ...firstTask.publicProjection,
        status: "failed",
        summary: "首次公开摘要",
      },
      completedAt: 30,
    },
  });
  first.registry.claimCodingTask("worker-first", 30, 1_000);
  first.registry.completeCodingTaskSchedule(firstTask.taskId, "failed", 30);
  expect(() => materializeCodingTaskCompletionEffects({
    ensureCodingTaskMessageSchedule() {
      throw new Error("crash after first effect");
    },
    releaseCodingTaskCompletionSchedules() {
      return 0;
    },
  }, firstStore, failed, 31)).toThrow("crash after first effect");
  const immutableGroup = firstStore.getCodingTaskMessageEffect(
    firstTask.taskId,
    "completion_group",
  )!;
  expect(firstStore.getCodingTaskMessageEffect(firstTask.taskId, "completion_direct"))
    .toBeNull();

  firstService.repairPublicProjection({
    installation: first.installation,
    taskId: firstTask.taskId,
    expectedRevision: failed.revision,
    summary: "修复后的公开摘要",
    now: 32,
  });
  firstService.reconcileInstallation(first.installation, 40);

  expect(firstStore.getCodingTaskMessageEffect(firstTask.taskId, "completion_group"))
    .toEqual(immutableGroup);
  expect(firstStore.getCodingTaskMessageEffect(firstTask.taskId, "completion_direct")?.content)
    .toContain("修复后的公开摘要");
  expect(first.registry.getCodingTaskMessageSchedule(firstTask.taskId, "completion_group"))
    .not.toBeNull();
  expect(first.registry.getCodingTaskMessageSchedule(firstTask.taskId, "completion_direct"))
    .not.toBeNull();

  const second = fixture("group-schedule-crash");
  const secondService = new CodingTaskService(second.registry, second.workspaces);
  const secondTask = secondService.admit({
    installation: second.installation,
    inbox: second.inbox,
    agent: second.agent,
    codingWorkspace: second.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const secondStore = second.workspaces.open(second.installation);
  const completed = secondStore.transitionCodingTask({
    taskId: secondTask.taskId,
    expectedRevision: secondTask.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: { completedAt: 30 },
  });
  second.registry.claimCodingTask("worker-second", 30, 1_000);
  second.registry.completeCodingTaskSchedule(secondTask.taskId, "completed", 30);
  materializeCodingTaskCompletionEffects(second.registry, secondStore, completed, 31);
  const immutableEffects = secondStore.listCodingTaskMessageEffects(secondTask.taskId);
  second.registry.deleteCodingTaskCompletionSchedules(secondTask.taskId);

  secondService.reconcileInstallation(second.installation, 40);

  expect(secondStore.listCodingTaskMessageEffects(secondTask.taskId)).toEqual(immutableEffects);
  expect(second.registry.getCodingTaskMessageSchedule(secondTask.taskId, "completion_group"))
    .not.toBeNull();
  expect(second.registry.getCodingTaskMessageSchedule(secondTask.taskId, "completion_direct"))
    .not.toBeNull();
});

test("schedules unbounded installation tasks without blocking foreground work", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const first = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const secondAccepted = value.registry.acceptEvent({
    ...value.inbox.event,
    transportEventId: "event-group-a-2",
    text: "请修复第二个问题",
    occurredAt: 12,
    receivedAt: 13,
  });
  const second = service.admit({
    installation: value.installation,
    inbox: value.registry.getInbox(secondAccepted.inboxId)!,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 21,
  });
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "scheduler-a",
    leaseMs: 1_000,
    executor: {
      execute: async ({ task }) => {
        started.push(task.taskId);
        await new Promise<void>((resolve) => releases.set(task.taskId, resolve));
        return {
          status: "completed",
          resultText: `done:${task.taskId}`,
          errorText: "",
          integrationState: "completed",
          completedAt: 100,
        };
      },
    },
  });

  await scheduler.tick(30);
  await scheduler.tick(31);

  expect(started).toEqual([first.taskId, second.taskId]);
  expect(scheduler.activeCount).toBe(2);
  expect(value.registry.getCodingTaskSchedule(first.taskId)?.status).toBe("running");
  expect(value.registry.getCodingTaskSchedule(second.taskId)?.status).toBe("running");
  releases.get(first.taskId)!();
  releases.get(second.taskId)!();
  await scheduler.stop();
  expect(value.registry.getCodingTaskSchedule(first.taskId)?.status).toBe(
    "completed",
  );
  expect(value.registry.getCodingTaskSchedule(second.taskId)?.status).toBe(
    "completed",
  );
});

test("general scheduler counts a live Dispatcher foreground lease against capacity", async () => {
  const value = fixture("group-a");
  const foregroundAgent = value.registry.updateAgent(
    value.agent.agentId,
    value.agent.revision,
    {
      limits: { maxConcurrentTasks: 1 },
    },
  );
  const service = new CodingTaskService(value.registry, value.workspaces);
  const first = service.admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: foregroundAgent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "第一个任务",
      steps: ["检查", "实现并验证"],
      deliverables: [],
      source: "model",
    },
    backgroundAcknowledgement: "后台回执",
    executionMode: "foreground",
    workerId: "dispatcher-a",
    leaseMs: 1_000,
    admittedAt: 20,
  });
  const secondAccepted = value.registry.acceptEvent({
    ...value.inbox.event,
    transportEventId: "event-capacity-second",
    text: "第二个任务",
    occurredAt: 12,
    receivedAt: 13,
  });
  const second = service.admit({
    installation: value.installation,
    inbox: value.registry.getInbox(secondAccepted.inboxId)!,
    agent: foregroundAgent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 21,
  });
  const calls: string[] = [];
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: {
      execute: async ({ task }) => {
        calls.push(task.taskId);
        return {
          status: "completed",
          resultText: "done",
          errorText: "",
          integrationState: "completed",
          completedAt: 40,
        };
      },
    },
    workerId: "scheduler-a",
    leaseMs: 1_000,
    pollMs: 10,
  });

  await scheduler.tick(30);

  expect(first).toMatchObject({
    disposition: "foreground_owned",
    schedule: { leaseOwner: "dispatcher-a" },
  });
  expect(calls).toEqual([]);
  expect(value.registry.getCodingTaskSchedule(second.taskId)).toMatchObject({
    status: "retry",
    leaseOwner: null,
  });
});

test("foreground admission replay reports the existing live owner", () => {
  const value = fixture("group-a");
  const foregroundAgent = value.agent;
  const service = new CodingTaskService(value.registry, value.workspaces);
  const input = {
    installation: value.installation,
    inbox: value.inbox,
    agent: foregroundAgent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1" as const,
      intention: "修复问题",
      steps: ["检查", "修复并验证"],
      deliverables: [],
      source: "model" as const,
    },
    backgroundAcknowledgement: "后台回执",
    executionMode: "foreground" as const,
    leaseMs: 1_000,
    admittedAt: 20,
  };
  const first = service.admitForIntake({ sourceForgetEpoch: 0,
    ...input,
    workerId: "dispatcher-a",
  });
  const replay = service.admitForIntake({ sourceForgetEpoch: 0,
    ...input,
    workerId: "dispatcher-b",
  });

  expect(first.disposition).toBe("foreground_owned");
  expect(replay).toMatchObject({
    disposition: "existing",
    schedule: { status: "running", leaseOwner: "dispatcher-a" },
  });
  expect(
    value.workspaces
      .open(value.installation)
      .getCodingTaskMessageEffect(first.task.taskId, "acceptance"),
  ).toBeNull();
});

test("background Aerie execution settles through the event stream before requesting one terminal delivery", async () => {
  const value = fixture("group-event-terminal");
  const admitted = new CodingTaskService(
    value.registry,
    value.workspaces,
  ).admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "解释后台执行链路",
      steps: ["阅读代码", "给出证据"],
      deliverables: ["分析结论"],
      source: "model",
    },
    backgroundAcknowledgement: "收到，已交给后台 Coding Agent 处理。",
    workerId: "dispatcher-event",
    leaseMs: 1_000,
    requiresWrite: false,
    admittedAt: 20,
  });
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      await input.onSessionPrepared?.("session-event");
      await input.onStarted?.({
        runtimeSessionId: "session-event",
        runtimeRunId: "run-event",
      });
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-event",
        runtimeRunId: "run-event",
        runtimeTaskId: "task-event",
        status: "completed",
        resultText: "后台执行由事件驱动。",
        errorText: "",
        childRuns: [],
        terminalDigest: "sha256:terminal-event",
        codingResult: {
          schemaVersion: "aerie.coding-result.v1",
          runId: "run-event",
          status: "completed",
          summary: "后台执行由事件驱动。",
          details: "后台执行由事件驱动，终态结果和发送状态相互独立。",
          proposedQuality: "complete",
          facts: ["终态观察先于结果发布。"],
          evidence: [{
            kind: "source",
            label: "执行协调器",
            locator: "src:task-execution-coordinator",
            digest: "sha256:evidence",
          }],
          artifacts: [],
          gaps: [],
          waitingQuestion: null,
          error: null,
        },
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-event",
      leaseMs: 1_000,
    }),
    now: () => 30,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: runner,
    workerId: "scheduler-event",
    leaseMs: 1_000,
    now: () => 25,
  });

  await scheduler.tick(25);
  await scheduler.stop();

  const store = value.workspaces.open(value.installation);
  expect(store.getCodingTask(admitted.task.taskId)?.errorText).toBe("");
  expect(store.domainEvents().readAfter(0, 32).map((event) => event.eventType)).toEqual([
    "CodingTaskAdmitted",
    "CodingAttemptCreated",
    "CodingAttemptQueued",
    "AcceptanceDeliveryRequested",
    "CodingRunStarted",
    "CodingRunTerminalObserved",
    "CodingResultPublished",
    "CodingAttemptCompleted",
    "TerminalDeliveryRequested",
  ]);
  const attempt = store.getCodingTaskAttempt(`${admitted.task.taskId}:attempt:1`)!;
  expect(attempt).toMatchObject({ status: "completed" });
  expect(store.getCodingTaskResult(attempt.resultId!)).toMatchObject({
    quality: "complete",
    summary: "后台执行由事件驱动，终态结果和发送状态相互独立。",
  });
  expect(store.getCodingTaskDelivery(`${attempt.attemptId}:delivery:terminal`)).toMatchObject({
    state: "pending",
    terminalStatus: "completed",
  });
});

test("a terminal Run closes a stranded attempt instead of reclaiming the task forever", async () => {
  const value = fixture("group-terminal-run-recovery");
  const admitted = new CodingTaskService(
    value.registry,
    value.workspaces,
  ).admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "解释后台执行链路",
      steps: ["阅读代码", "给出证据"],
      deliverables: ["分析结论"],
      source: "model",
    },
    backgroundAcknowledgement: "收到，已交给后台 Coding Agent 处理。",
    workerId: "dispatcher-terminal-recovery",
    leaseMs: 1_000,
    requiresWrite: false,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${admitted.task.taskId}:attempt:1`;
  const attempt = store.getCodingTaskAttempt(attemptId)!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  const spec = store.getCodingTaskSpec(attempt.taskSpecId)!;
  const run = {
    runId: `${attemptId}:execution:1:parent:${sha256Text("run-stranded")}`,
    attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "session-stranded",
    runtimeRunId: "run-stranded",
    role: "parent" as const,
    status: "running" as const,
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: spec.specDigest,
    receipt: {},
    createdAt: 21,
    updatedAt: 21,
    endedAt: null,
  };
  const commands = new CodingCommandService(store);
  commands.startRun({
    commandId: `${run.runId}:start`,
    correlationId: admitted.task.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    run,
  });
  commands.observeTerminal({
    commandId: `${run.runId}:terminal`,
    correlationId: admitted.task.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    attemptId,
    runId: run.runId,
    status: "failed",
    terminalDigest: sha256Text("terminal-stranded"),
    observedAt: 22,
  });
  const recoveredAt = Math.max(
    admitted.schedule.availableAt,
    admitted.attemptSchedule.availableAt,
  ) + 1_000;
  value.registry.claimCodingAttemptFor(attemptId, "stale-worker", recoveredAt, 100);
  value.registry.completeCodingAttemptSchedule(attemptId, "failed", recoveredAt + 1);
  expect(value.registry.getCodingTaskSchedule(admitted.task.taskId)).toMatchObject({
    status: "queued",
    availableAt: admitted.schedule.availableAt,
    leaseOwner: null,
    leaseUntil: null,
  });

  let executions = 0;
  const workerId = "scheduler-terminal-recovery";
  const claimed = value.registry.claimCodingTask(
    workerId,
    recoveredAt + 2,
    1_000,
  )!;
  expect(claimed).toMatchObject({
    taskId: admitted.task.taskId,
    status: "running",
    leaseOwner: workerId,
  });
  const coordinator = new CodingTaskExecutionCoordinator({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: {
      execute: async () => {
        executions += 1;
        throw new Error("terminal Run must not execute again");
      },
    },
    now: () => recoveredAt + 2,
  });

  await coordinator.executeClaimed({
    schedule: claimed,
    installation: value.installation,
    task: store.getCodingTask(admitted.task.taskId)!,
    workerId,
    leaseMs: 1_000,
  });

  expect(executions).toBe(0);
  expect(store.getCodingTask(admitted.task.taskId)).toMatchObject({
    status: "failed",
    completedAt: recoveredAt + 2,
  });
  expect(store.getCodingTaskAttempt(attemptId)).toMatchObject({
    status: "failed",
    endedAt: recoveredAt + 2,
  });
  expect(store.getLogicalCodingTask(admitted.task.taskId)).toMatchObject({
    status: "closed",
    closedAt: recoveredAt + 2,
  });
  expect(value.registry.getCodingTaskSchedule(admitted.task.taskId)).toMatchObject({
    status: "failed",
  });
  expect(store.getCodingTaskDelivery(`${attemptId}:delivery:terminal`)).toMatchObject({
    state: "pending",
    terminalStatus: "failed",
  });
});

test("bounded recovery closes a failed Run before invoking a hanging executor again", async () => {
  const value = fixture("group-bounded-terminal-recovery");
  const admitted = new CodingTaskService(
    value.registry,
    value.workspaces,
  ).admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "恢复终态结果",
      steps: ["读取终态", "归约结果"],
      deliverables: ["结果"],
      source: "model",
    },
    backgroundAcknowledgement: "收到。",
    workerId: "dispatcher-bounded-recovery",
    leaseMs: 1_000,
    requiresWrite: false,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${admitted.task.taskId}:attempt:1`;
  const attempt = store.getCodingTaskAttempt(attemptId)!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  const spec = store.getCodingTaskSpec(attempt.taskSpecId)!;
  const run = {
    runId: `${attemptId}:execution:1:parent:${sha256Text("run-bounded")}`,
    attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "session-bounded",
    runtimeRunId: "run-bounded",
    role: "parent" as const,
    status: "running" as const,
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: spec.specDigest,
    receipt: {},
    createdAt: 21,
    updatedAt: 21,
    endedAt: null,
  };
  const commands = new CodingCommandService(store);
  commands.startRun({
    commandId: `${run.runId}:start`,
    correlationId: admitted.task.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    run,
  });
  commands.observeTerminal({
    commandId: `${run.runId}:terminal`,
    correlationId: admitted.task.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    attemptId,
    runId: run.runId,
    status: "failed",
    terminalDigest: sha256Text("terminal-bounded"),
    observedAt: 22,
  });

  let claimAt = Math.max(admitted.schedule.availableAt, 1_000);
  for (let count = 1; count < 5; count += 1) {
    const stale = value.registry.claimCodingTask(
      `stale-task-worker-${count}`,
      claimAt,
      10,
    );
    expect(stale?.attemptCount).toBe(count);
    value.registry.retryCodingTaskSchedule(admitted.task.taskId, claimAt + 1);
    claimAt += 20;
  }
  const workerId = "scheduler-bounded-terminal-recovery";
  const claimedTask = value.registry.claimCodingTask(workerId, claimAt, 1_000)!;
  expect(claimedTask).toMatchObject({ attemptCount: 5, leaseOwner: workerId });
  expect(value.registry.claimCodingAttemptFor(attemptId, workerId, claimAt, 1_000))
    .toMatchObject({ status: "running", leaseOwner: workerId });

  let executions = 0;
  const coordinator = new CodingTaskExecutionCoordinator({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: {
      execute: async () => {
        executions += 1;
        await new Promise(() => {});
        throw new Error("unreachable");
      },
    },
    now: () => claimAt,
  });
  const execution = coordinator.executeClaimed({
    schedule: claimedTask,
    installation: value.installation,
    task: store.getCodingTask(admitted.task.taskId)!,
    workerId,
    leaseMs: 1_000,
  });
  const outcome = await Promise.race([
    execution.then(() => "settled" as const),
    new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 50)),
  ]);

  expect(outcome).toBe("settled");
  expect(executions).toBe(0);
  expect(store.getCodingTask(admitted.task.taskId)?.status).toBe("failed");
  expect(store.getCodingTaskAttempt(attemptId)?.status).toBe("failed");
  expect(value.registry.getCodingTaskSchedule(admitted.task.taskId)?.status).toBe("failed");
  expect(value.registry.getCodingAttemptSchedule(attemptId)?.status).toBe("failed");
});

test("coordinator suppresses public output and terminal writes after ownership loss", async () => {
  const value = fixture("group-a");
  const foregroundAgent = value.agent;
  const admitted = new CodingTaskService(
    value.registry,
    value.workspaces,
  ).admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: foregroundAgent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修复问题",
      steps: ["检查", "修复并验证"],
      deliverables: [],
      source: "model",
    },
    backgroundAcknowledgement: "后台回执",
    executionMode: "foreground",
    workerId: "dispatcher-a",
    leaseMs: 50,
    admittedAt: 20,
  });
  let release!: () => void;
  let started = false;
  let currentNow = 20;
  const outputs: number[] = [];
  const coordinator = new CodingTaskExecutionCoordinator({
    registry: value.registry,
    workspaces: value.workspaces,
    now: () => currentNow,
    executor: {
      execute: async ({ task, onPublicOutput }) => {
        started = true;
        await onPublicOutput?.({
          sequence: 1,
          outputId: `output:${task.taskId}`,
          occurredAt: 20,
          kind: "started",
        });
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await onPublicOutput?.({
          sequence: 2,
          outputId: `output:${task.taskId}`,
          occurredAt: 71,
          kind: "delta",
          delta: "stale",
        });
        return {
          status: "completed",
          resultText: "stale result",
          errorText: "",
          integrationState: "completed",
          completedAt: 80,
        };
      },
    },
  });
  const work = coordinator.executeClaimed({
    schedule: admitted.schedule,
    installation: value.installation,
    task: admitted.task,
    workerId: "dispatcher-a",
    leaseMs: 50,
    onPublicOutput: async (event) => {
      outputs.push(event.sequence);
    },
  });
  await waitUntil(() => started);
  currentNow = 71;
  expect(value.registry.claimCodingTask("scheduler-b", 71, 100)).toMatchObject({
    taskId: admitted.task.taskId,
    leaseOwner: "scheduler-b",
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  release();
  await work;

  expect(outputs).toEqual([1]);
  expect(value.workspaces.open(value.installation).getCodingTask(admitted.task.taskId))
    .toMatchObject({ status: "running", completedAt: null });
  expect(value.registry.getCodingTaskSchedule(admitted.task.taskId)).toMatchObject({
    status: "running",
    leaseOwner: "scheduler-b",
  });
});

test("scheduler reclaims an expired foreground task and switches completion to proactive delivery", async () => {
  const value = fixture("group-a");
  const foregroundAgent = value.agent;
  const admitted = new CodingTaskService(
    value.registry,
    value.workspaces,
  ).admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: foregroundAgent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修复问题",
      steps: ["检查", "修复并验证"],
      deliverables: [],
      source: "model",
    },
    backgroundAcknowledgement: "后台回执",
    executionMode: "foreground",
    workerId: "crashed-dispatcher",
    leaseMs: 50,
    admittedAt: 20,
  });
  const calls: string[] = [];
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: {
      execute: async ({ task }) => {
        calls.push(task.taskId);
        return {
          status: "completed",
          resultText: "恢复后完成",
          errorText: "",
          integrationState: "completed",
          completedAt: 80,
        };
      },
    },
    workerId: "scheduler-b",
    leaseMs: 1_000,
    now: () => 71,
  });

  await scheduler.tick(71);
  await scheduler.stop();

  const store = value.workspaces.open(value.installation);
  expect(calls).toEqual([admitted.task.taskId]);
  expect(store.getCodingTask(admitted.task.taskId)).toMatchObject({
    status: "completed",
    completionDelivery: "proactive_required",
    resultText: "恢复后完成",
  });
  expect(store.listCodingTaskMessageEffects(admitted.task.taskId).map((effect) => effect.kind))
    .toEqual(["completion_group", "completion_direct"]);
  expect(
    value.registry.getCodingTaskMessageSchedule(
      admitted.task.taskId,
      "completion_group",
    ),
  ).toMatchObject({ status: "pending" });
});

test.each(["human", "bot"] as const)("fans %s coding work through one Runtime parent and persists isolated children", async (senderKind) => {
  const value = fixture("group-a", "group", senderKind);
  const service = new CodingTaskService(value.registry, value.workspaces);
  const pinnedSkill = { name: "repository-workflow", digest: "a".repeat(64) };
  const latestSkill = { name: "repository-workflow", digest: "b".repeat(64) };
  const pinnedAgent = value.registry.updateAgent(value.agent.agentId, value.agent.revision, {
    skills: [pinnedSkill],
  });
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: pinnedAgent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  value.registry.updateAgent(pinnedAgent.agentId, pinnedAgent.revision, {
    skills: [latestSkill],
  });
  expect(task.agentSnapshot.skills).toEqual([pinnedSkill]);
  const runtime: CodingRuntimePort & {
    runCalls: CodingRuntimeTaskInput[];
    mergeCalls: Array<Record<string, unknown>>;
    mergeLeaseCounts: number[];
  } = {
    runCalls: [],
    mergeCalls: [],
    mergeLeaseCounts: [],
    async runCodingTask(input) {
      this.runCalls.push(input);
      return {
        correlationId: task.taskId,
        runtimeSessionId: "runtime-session-parent",
        runtimeRunId: "runtime-run-parent",
        runtimeTaskId: "runtime-task-parent",
        status: "completed",
        resultText: "implemented and verified with executor-secret-value",
        errorText: "",
        childRuns: [
          {
            runtimeRunId: "runtime-child-1",
            status: "completed",
            role: "isolated_write",
            readOnly: false,
            summary: "changed README",
            receipt: {
              worktree: { worktree_id: "runtime-owned-worktree" },
              merge: { status: "proposed" },
              branch: "codex/task-1",
            },
          },
        ],
      };
    },
    async mergeCodingChild(input) {
      this.mergeCalls.push(input);
      this.mergeLeaseCounts.push(
        value.registry.count("coding_repository_integration_leases"),
      );
      return { status: "merged", mergedHead: "abc1234" };
    },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-a",
      leaseMs: 1_000,
      now: () => 40,
    }),
    knownSecrets: () => ["executor-secret-value"],
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: runner,
    workerId: "scheduler-a",
    leaseMs: 1_000,
  });

  await scheduler.tick(30);
  await scheduler.stop();

  expect(runtime.runCalls).toHaveLength(1);
  expect(runtime.runCalls[0]).toMatchObject({
    taskId: task.taskId,
    correlationId: task.taskId,
    sessionScopeId: `coding-task:${task.taskId}`,
    workspaceId: value.installation.workspaceId,
    instructionRevision: pinnedAgent.revision,
    agentId: pinnedAgent.agentId,
    installationId: value.installation.installationId,
    skills: [pinnedSkill],
    repositoryRoot: value.codingWorkspace.rootPath,
    modelId: value.agent.modelId,
    message: task.request,
    limits: { max_wall_seconds: 600, max_effects: 200 },
    attemptId: `${task.taskId}:attempt:1`,
    taskSpec: {
      taskId: task.taskId,
      attemptId: `${task.taskId}:attempt:1`,
      permissionSnapshot: { accessMode: "controlled_write" },
    },
  });
  if (senderKind === "human") {
    expect(runtime.runCalls[0]?.hostGrant).toMatchObject({
      source: "coding_task", installationId: value.installation.installationId,
    });
  } else {
    expect(runtime.runCalls[0]).not.toHaveProperty("hostGrant");
  }
  expect(runtime.runCalls[0]?.taskSpecDigest).toMatch(/^sha256:/);
  expect(runtime.runCalls[0]?.authorityDigest).toMatch(/^sha256:/);
  expect(runtime.runCalls[0]?.effectiveInputDigest).toMatch(/^sha256:/);
  expect(JSON.stringify(runtime.runCalls[0])).not.toContain(latestSkill.digest);
  expect(runtime.runCalls[0]?.instructions.some((instruction) =>
    instruction.startsWith("AUTHORIZED_CODING_AUTONOMY\n"))).toBe(true);
  expect(runtime.runCalls[0]?.instructions.some((instruction) =>
    instruction.includes("Red → Green → Refactor"))).toBe(true);
  expect(JSON.stringify(runtime.runCalls[0])).toContain("agent_task.spawn");
  expect(JSON.stringify(runtime.runCalls[0])).toContain("5");
  expect(JSON.stringify(runtime.runCalls[0])).toContain("180");
  expect(runtime.mergeCalls).toEqual([
    {
      installationId: value.installation.installationId,
      runtimeTaskId: "runtime-task-parent",
      childRunId: "runtime-child-1",
    },
  ]);
  expect(runtime.mergeLeaseCounts).toEqual([1]);
  const durableAttempt = value.workspaces.open(value.installation)
    .getCodingTaskAttempt(`${task.taskId}:attempt:1`)!;
  const durableResult = value.workspaces.open(value.installation)
    .getCodingTaskResult(durableAttempt.resultId!)!;
  expect(durableResult).toMatchObject({
    quality: "complete",
    evidence: [expect.objectContaining({
      kind: "commit",
      locator: "abc1234",
    })],
    artifacts: expect.arrayContaining([
      expect.objectContaining({ kind: "commit", reference: "abc1234" }),
      expect.objectContaining({ kind: "other", reference: "codex/task-1" }),
    ]),
  });
  expect(value.workspaces.open(value.installation)
    .listCodingExecutionRuns(durableAttempt.attemptId)).toEqual([
      expect.objectContaining({
        generation: 1,
        role: "child",
        runtimeRunId: "runtime-child-1",
        status: "succeeded",
      }),
      expect.objectContaining({
        generation: 1,
        role: "parent",
        runtimeRunId: "runtime-run-parent",
        status: "succeeded",
      }),
    ]);
  const stored = value.workspaces.open(value.installation).getCodingTask(task.taskId)!;
  expect(stored).toMatchObject({
    status: "completed",
    runtimeSessionId: "runtime-session-parent",
    parentRuntimeRunId: "runtime-run-parent",
    childRuntimeRunIds: ["runtime-child-1"],
    integrationState: "completed",
    resultText: "implemented and verified with executor-secret-value",
    publicProjection: {
      summary: [
        "implemented and verified with [REDACTED]",
        "集成提交: abc1234",
        "集成分支: codex/task-1",
      ].join("\n"),
    },
  });
  expect(stored.publicProjectionDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  expect(value.workspaces.open(value.installation).listRecentCodingContexts(8).at(-1)?.text)
    .toContain("执行结果摘要: implemented and verified with [REDACTED]");
  expect(value.workspaces.open(value.installation).listRecentCodingContexts(8).at(-1)?.text)
    .toContain("集成提交: abc1234");
  expect(
    value.workspaces
      .open(value.installation)
      .getCodingTaskRun(task.taskId, "runtime-child-1"),
  ).toMatchObject({ role: "child", status: "completed" });

  const replayOutcome = await runner.execute({
    schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
    installation: value.installation,
    task,
  });
  expect(runtime.mergeCalls).toHaveLength(1);
  expect(replayOutcome.publicSummary).toContain("集成提交: abc1234");
});

test("a failed execution with usable analysis keeps that result in public memory", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-analysis",
        runtimeRunId: "run-analysis",
        runtimeTaskId: "task-analysis",
        status: "failed",
        resultText: "根因已经定位：UI 与 CLI 的配置解析不一致。",
        errorText: "Runtime coding task failed",
        childRuns: [],
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-analysis",
      leaseMs: 1_000,
    }),
  });

  const outcome = await runner.execute({
    schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
    installation: value.installation,
    task,
  });

  expect(outcome).toMatchObject({
    status: "failed",
    publicSummary: "根因已经定位：UI 与 CLI 的配置解析不一致。",
    errorText: "Runtime coding task failed",
  });
});

test("a usable executor partial completes the immutable attempt with gaps", async () => {
  const value = fixture("group-partial-v2");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    requiresWrite: false,
    admittedAt: 20,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "scheduler-partial-v2",
    leaseMs: 1_000,
    executor: {
      async execute() {
        return {
          status: "partial",
          resultText: "已经定位主流程，但缺少一处源码证据。",
          errorText: "required goal obligations remain unsatisfied",
          publicSummary: "已经定位主流程，但缺少一处源码证据。",
          integrationState: "pending",
          completedAt: 30,
        };
      },
    },
  });

  await scheduler.tick(25);
  await scheduler.stop();

  const store = value.workspaces.open(value.installation);
  const logical = store.getLogicalCodingTask(task.taskId)!;
  const attempt = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  const result = attempt.resultId === null
    ? null
    : store.getCodingTaskResult(attempt.resultId);
  expect(store.getCodingTask(task.taskId)).toMatchObject({
    status: "completed",
    publicProjection: { status: "completed", resumable: false },
  });
  expect(attempt).toMatchObject({ status: "completed" });
  expect(result).toMatchObject({
    quality: "with_gaps",
    summary: "已经定位主流程，但缺少一处源码证据。",
    gaps: ["required goal obligations remain unsatisfied"],
    artifacts: [expect.objectContaining({
      kind: "comment",
      label: "代码审阅结论",
    })],
  });
  expect(value.registry.getCodingAttemptSchedule(attempt.attemptId)).toMatchObject({
    status: "completed",
  });
  const completionDeliveries = store.listCodingTaskDeliveries(attempt.attemptId)
    .filter((delivery) => delivery.kind !== "acceptance");
  expect(completionDeliveries).toHaveLength(2);
  expect(completionDeliveries).toEqual(expect.arrayContaining([
    expect.objectContaining({
      kind: "completion_group",
      resultId: result!.resultId,
      terminalStatus: "completed",
      state: "pending",
    }),
    expect.objectContaining({
      kind: "completion_direct",
      resultId: result!.resultId,
      terminalStatus: "completed",
      state: "pending",
      content: expect.stringContaining("还没完成的部分"),
    }),
  ]));
  const directDelivery = completionDeliveries.find((delivery) =>
    delivery.kind === "completion_direct"
  )!;
  expect(directDelivery.content).not.toMatch(/闭环|结果质量|证据：|交付物/u);
  expect(value.registry.getCodingDeliverySchedule(
    directDelivery.deliveryId,
  )).toMatchObject({ status: "pending" });
  const immutableAttempt = store.getCodingTaskAttempt(attempt.attemptId)!;
  const sent: string[] = [];
  const starts: StreamStart[] = [];
  const updates: StreamUpdate[] = [];
  const connection = value.registry.getConnection("c1")!;
  value.registry.configureConnection("c1", {
    defaultAgentId: connection.defaultAgentId,
    streamingCardTemplateId: "template-durable-result",
    streamingCardContentKey: "content",
  }, connection.revision);
  await expect(deliverCodingTaskDeliveryNow({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      capabilities: () => ({
        reaction: true,
        streamingMessage: true,
        directSend: true,
      }),
      send: async (_target, message) => {
        sent.push(message.text);
        return { providerMessageId: "durable-result", mode: "proactive" };
      },
      startStream: async (input) => { starts.push(input); },
      updateStream: async (input) => { updates.push(input); },
    },
    deliveryId: directDelivery.deliveryId,
    workerId: "delivery-result",
    leaseMs: 1_000,
    maxAttempts: 3,
    now: 40,
  })).resolves.toBe(true);
  expect(sent).toEqual([]);
  expect(starts).toEqual([expect.objectContaining({
    title: "任务回复",
    content: expect.stringContaining(result!.summary),
    feedbackEnabled: true,
  })]);
  expect(updates).toEqual([expect.objectContaining({
    full: true,
    final: true,
    error: false,
  })]);
  const durableResponseId = value.registry.getCodingDeliverySchedule(
    directDelivery.deliveryId,
  )!.responseId;
  expect(starts[0]?.streamId).toBe(durableResponseId);
  expect(store.getCodingTaskDelivery(directDelivery.deliveryId)).toMatchObject({
    state: "delivered",
    providerReceipt: durableResponseId,
  });
  expect(store.getCodingTaskAttempt(attempt.attemptId)).toEqual(immutableAttempt);
  const writeClosure = buildCodingAttemptCompletionDeliveries({
    task: logical,
    attempt,
    permission: {
      ...store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!,
      accessMode: "controlled_write",
    },
    result: {
      ...result!,
      evidence: [{
        kind: "test",
        label: "全量测试",
        locator: "test-suite",
        digest: "sha256:test-suite",
      }],
      artifacts: [{
        kind: "commit",
        label: "实现提交",
        reference: "commit:abc1234",
        digest: "sha256:commit",
      }],
    },
    terminalStatus: "completed",
    now: 45,
    delegate: null,
  }).find((delivery) => delivery.kind === "completion_direct")!;
  // No host-appended artifact or evidence lists: the reply is the Agent's text and the recorded gaps.
  expect(writeClosure.content).toStartWith(result!.summary);
  expect(writeClosure.content).not.toMatch(/闭环|test-suite|commit:abc1234/u);
  const deadLetter = store.createCodingTaskDelivery({
    delivery: {
      ...directDelivery,
      deliveryId: `${directDelivery.deliveryId}:dead-letter-test`,
      kind: "completion_group",
      state: "pending",
      providerReceipt: "",
      attemptCount: 0,
      lastError: "",
      revision: 1,
      createdAt: 50,
      updatedAt: 50,
    },
    installationId: value.installation.installationId,
    scheduleAvailableAt: 50,
  });
  new CodingTaskOutboxReconciler({
    registry: value.registry,
    workspaces: value.workspaces,
  }).reconcileInstallation(value.installation, 50);
  await expect(deliverCodingTaskDeliveryNow({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      send: async () => {
        throw new ChannelSendError("permanent", "recipient unavailable");
      },
    },
    deliveryId: deadLetter.deliveryId,
    workerId: "delivery-dead-letter",
    leaseMs: 1_000,
    maxAttempts: 3,
    now: 60,
  })).resolves.toBe(true);
  expect(store.getCodingTaskDelivery(deadLetter.deliveryId)).toMatchObject({
    state: "dead_letter",
    lastError: "recipient unavailable",
  });
  expect(store.getCodingTaskAttempt(attempt.attemptId)).toEqual(immutableAttempt);
});

test("explicit continue of a completed result queues a fresh permission snapshot", async () => {
  const value = fixture("group-completed-continue-v2");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    requiresWrite: false,
    admittedAt: 20,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "scheduler-completed-continue-v2",
    leaseMs: 1_000,
    executor: {
      async execute() {
        return {
          status: "partial",
          resultText: "已有可引用结论，但证据仍有缺口。",
          errorText: "source evidence unavailable",
          publicSummary: "已有可引用结论，但证据仍有缺口。",
          integrationState: "pending",
          completedAt: 30,
        };
      },
    },
  });
  await scheduler.tick(25);
  await scheduler.stop();

  const store = value.workspaces.open(value.installation);
  const completed = store.getCodingTask(task.taskId)!;
  const predecessor = store.getCodingTaskAttempt(
    store.getLogicalCodingTask(task.taskId)!.latestAttemptId,
  )!;
  const continued = service.requestContinue({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: completed.revision,
    expectedAttemptId: predecessor.attemptId,
    expectedAttemptRevision: predecessor.revision,
    now: 40,
  });

  expect(continued).toMatchObject({
    status: "queued",
    attemptNumber: 2,
    continuesAttemptId: predecessor.attemptId,
  });
  expect(store.getCodingTaskAttempt(predecessor.attemptId)).toEqual(predecessor);
  const next = store.getCodingTaskAttempt(continued.attemptId)!;
  expect(next).toMatchObject({ status: "queued", continuesAttemptId: predecessor.attemptId });
  expect(store.getCodingPermissionSnapshot(next.permissionSnapshotId)).toMatchObject({
    attemptId: next.attemptId,
    accessMode: "read_only",
    authorizedAt: 40,
  });
  expect(value.registry.getCodingTaskSchedule(task.taskId)).toMatchObject({
    status: "queued",
    attemptCount: 0,
  });
});

test("reconciliation requeues a continued task when the registry retained a completed schedule", async () => {
  const value = fixture("group-completed-continue-recovery-v2");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    requiresWrite: false,
    admittedAt: 20,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "scheduler-completed-continue-recovery-v2",
    leaseMs: 1_000,
    executor: {
      async execute() {
        return {
          status: "partial",
          resultText: "已有可引用结论，但证据仍有缺口。",
          errorText: "source evidence unavailable",
          publicSummary: "已有可引用结论，但证据仍有缺口。",
          integrationState: "pending",
          completedAt: 30,
        };
      },
    },
  });
  await scheduler.tick(25);
  await scheduler.stop();

  const store = value.workspaces.open(value.installation);
  const completed = store.getCodingTask(task.taskId)!;
  const predecessor = store.getCodingTaskAttempt(
    store.getLogicalCodingTask(task.taskId)!.latestAttemptId,
  )!;
  service.requestContinue({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: completed.revision,
    expectedAttemptId: predecessor.attemptId,
    expectedAttemptRevision: predecessor.revision,
    now: 40,
  });

  const claimed = value.registry.claimCodingTask("stale-registry-worker", 41, 1_000)!;
  expect(claimed.taskId).toBe(task.taskId);
  value.registry.completeCodingTaskSchedule(task.taskId, "completed", 42);
  expect(store.getCodingTask(task.taskId)?.status).toBe("queued");
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe("completed");

  service.reconcileInstallation(value.installation, 50);

  expect(value.registry.getCodingTaskSchedule(task.taskId)).toMatchObject({
    status: "queued",
    attemptCount: 0,
    availableAt: 50,
  });
});

test("a write result without a code artifact completes with explicit closure gaps", async () => {
  const value = fixture("group-write-closure-gaps");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    requiresWrite: true,
    admittedAt: 20,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "scheduler-write-closure-gaps",
    leaseMs: 1_000,
    executor: {
      async execute() {
        return {
          status: "completed",
          resultText: "实现过程结束，但执行器没有返回代码产物。",
          errorText: "",
          publicSummary: "实现过程结束，但执行器没有返回代码产物。",
          integrationState: "completed",
          completedAt: 30,
        };
      },
    },
  });

  await scheduler.tick(25);
  await scheduler.stop();

  const store = value.workspaces.open(value.installation);
  const logical = store.getLogicalCodingTask(task.taskId)!;
  const attempt = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  const result = store.getCodingTaskResult(attempt.resultId!)!;
  expect(attempt.status).toBe("completed");
  expect(result).toMatchObject({
    quality: "with_gaps",
    gaps: [
      "未提供 Patch、Commit 或 PR 产物",
      "未提供结构化验证证据",
    ],
    evidence: [],
    artifacts: [],
  });
});

test("an explicit prior-result follow-up creates a new referenced task", async () => {
  const value = fixture("group-reference-follow-up");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const first = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    requiresWrite: false,
    admittedAt: 20,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "reference-follow-up-worker",
    leaseMs: 1_000,
    executor: {
      async execute() {
        return {
          status: "completed",
          resultText: "前序架构分析结果",
          errorText: "",
          publicSummary: "前序架构分析结果",
          integrationState: "completed",
          completedAt: 30,
        };
      },
    },
  });
  await scheduler.tick(25);
  await scheduler.stop();
  const store = value.workspaces.open(value.installation);
  const firstLogical = store.getLogicalCodingTask(first.taskId)!;
  const firstAttempt = store.getCodingTaskAttempt(firstLogical.latestAttemptId)!;
  const firstResult = store.getCodingTaskResult(firstAttempt.resultId!)!;

  expect(service.referenceResultIdsForMessage(
    value.installation,
    "基于刚才的分析，再检查另一条调用链",
  )).toEqual([firstResult.resultId]);
  expect(service.referenceResultIdsForMessage(
    value.installation,
    "检查一个全新的模块",
  )).toEqual([]);

  const accepted = value.registry.acceptEvent({
    provider: "dingtalk",
    connectionId: "c1",
    transportEventId: "event-reference-follow-up-2",
    conversationId: "group-reference-follow-up",
    conversationKind: "group",
    conversationTitle: "group-reference-follow-up",
    senderId: "staff-group-reference-follow-up",
    senderDisplayName: "User group-reference-follow-up",
    mentioned: true,
    messageType: "text",
    text: "基于刚才的分析，再检查另一条调用链",
    occurredAt: 40,
    receivedAt: 41,
  });
  const second = service.admit({
    installation: value.installation,
    inbox: value.registry.getInbox(accepted.inboxId)!,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    requiresWrite: false,
    referenceResultIds: [firstResult.resultId],
    admittedAt: 42,
  });
  const secondLogical = store.getLogicalCodingTask(second.taskId)!;
  const secondAttempt = store.getCodingTaskAttempt(secondLogical.latestAttemptId)!;
  const secondSpec = store.getCodingTaskSpec(secondAttempt.taskSpecId)!;
  expect(second.taskId).not.toBe(first.taskId);
  expect(secondAttempt.continuesAttemptId).toBeNull();
  expect(secondAttempt.permissionSnapshotId).not.toBe(
    firstAttempt.permissionSnapshotId,
  );
  expect(secondSpec.references).toEqual([
    expect.objectContaining({
      taskId: first.taskId,
      resultId: firstResult.resultId,
      resultDigest: firstResult.resultDigest,
    }),
  ]);
});

test("Aerie executor identity and waiting task remain durable until explicit resume", async () => {
  const value = fixture("group-a");
  value.registry.updateAgent(value.agent.agentId, value.agent.revision, {
    knowloomKbs: ["kb_9b2a4a05629b4261a31eafce396d7af5"],
  });
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "sha256:aerie-binary-v1",
  });
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    requiresWrite: false,
    admittedAt: 20,
  });
  const calls: CodingRuntimeTaskInput[] = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      calls.push(input);
      if (calls.length === 1) {
        await input.onSessionPrepared?.("aerie-session-1");
        expect(value.workspaces.open(value.installation).getCodingTask(task.taskId))
          .toMatchObject({ runtimeSessionId: "aerie-session-1", parentRuntimeRunId: "" });
        await input.onStarted?.({
          runtimeSessionId: "aerie-session-1",
          runtimeRunId: "aerie-run-1",
        });
        return {
          correlationId: input.correlationId,
          runtimeSessionId: "aerie-session-1",
          runtimeRunId: "aerie-run-1",
          runtimeTaskId: "aerie-task-1",
          resumeId: "aerie-run-1",
          status: "waiting",
          resultText:
            `需要查看 ${value.codingWorkspace.rootPath}/src/index.ts 后恢复继续`,
          errorText: "",
          childRuns: [],
        };
      }
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "aerie-session-1",
        runtimeRunId: "aerie-run-1",
        runtimeTaskId: "aerie-task-1",
        resumeId: "aerie-run-1",
        status: "completed",
        resultText: "恢复后完成",
        errorText: "",
        childRuns: [],
      };
    },
    async mergeCodingChild() { return { status: "integrated" }; },
    async cancelCodingTask() {},
  };
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: new TaskRunner({
      registry: value.registry,
      workspaces: value.workspaces,
      runtime,
      integration: new IntegrationCoordinator({
        registry: value.registry,
        runtime,
        workerId: "integration-aerie",
        leaseMs: 1_000,
      }),
    }),
    workerId: "scheduler-aerie",
    leaseMs: 1_000,
  });

  await scheduler.tick(30);
  await waitUntil(() => scheduler.activeCount === 0);
  expect(calls[0]).toMatchObject({
    requiresWrite: false,
    knowloomKbs: ["kb_9b2a4a05629b4261a31eafce396d7af5"],
  });
  expect(calls[0]?.instructions.join("\n")).toContain("source-grounded comments");
  expect(calls[0]?.instructions.some((instruction) =>
    instruction.startsWith("AUTHORIZED_CODING_AUTONOMY\n"))).toBe(true);
  expect(calls[0]?.instructions.join("\n")).not.toContain("Runtime-governed tools");
  expect(calls[0]?.existingSessionId).toBeUndefined();
  expect(calls[0]?.existingRunId).toBeUndefined();
  expect(value.workspaces.open(value.installation).getCodingTask(task.taskId)).toMatchObject({
    executorKind: "aerie",
    executorIdentity: "sha256:aerie-binary-v1",
    status: "waiting",
    runtimeSessionId: "aerie-session-1",
    parentRuntimeRunId: "aerie-run-1",
    resumeId: "aerie-run-1",
    publicProjection: {
      status: "waiting",
      resumable: true,
    },
  });
  const paused = value.workspaces.open(value.installation).getCodingTask(task.taskId)!;
  expect(paused.publicProjection.summary).toContain("需要查看");
  expect(paused.publicProjection.summary).not.toContain(value.codingWorkspace.rootPath);
  expect(value.registry.getCodingTaskSchedule(task.taskId)).toMatchObject({
    status: "waiting",
    leaseOwner: null,
    leaseUntil: null,
  });
  await scheduler.tick(40);
  expect(calls).toHaveLength(1);
  const effects = value.workspaces.open(value.installation)
    .listCodingTaskMessageEffects(task.taskId);
  expect(effects.map((effect) => effect.kind)).toEqual([
    "acceptance",
    "completion_group",
    "completion_direct",
  ]);
  const attention = effects
    .filter((effect) => effect.kind !== "acceptance")
    .map((effect) => effect.content)
    .join("\n");
  expect(attention).toContain("需要查看");
  expect(attention).toContain("可恢复");
  expect(attention).not.toContain(value.codingWorkspace.rootPath);

  const waiting = value.workspaces.open(value.installation).getCodingTask(task.taskId)!;
  service.requestRetry({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: waiting.revision,
    now: 50,
  });
  await scheduler.tick(60);
  await scheduler.stop();
  expect(calls[1]).toMatchObject({
    existingSessionId: "aerie-session-1",
    existingRunId: "aerie-run-1",
  });
  expect(calls[1]?.allowActivationResend).toBeUndefined();
  expect(value.workspaces.open(value.installation).getCodingTask(task.taskId)).toMatchObject({
    status: "completed",
    executorKind: "aerie",
    executorIdentity: "sha256:aerie-binary-v1",
  });
  const latestAttemptId = value.workspaces.open(value.installation)
    .getLogicalCodingTask(task.taskId)!.latestAttemptId;
  expect(value.workspaces.open(value.installation)
    .listCodingExecutionRuns(latestAttemptId)
    .filter((run) => run.role === "parent")
    .map((run) => ({ generation: run.generation, status: run.status })))
    .toEqual([
      { generation: 1, status: "succeeded" },
    ]);
});

test("only an explicit activation-resend retry authorizes a linked replacement", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "aerie-lineage-v1",
  });
  const admitted = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const waiting = store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: admitted.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "execution.waiting",
    detail: {},
    patch: {
      runtimeSessionId: "aerie-session-1",
      parentRuntimeRunId: "aerie-run-old",
      resumeId: "aerie-run-old",
      errorText: ACTIVATION_RESEND_REQUIRED,
    },
  });
  value.registry.claimCodingTask("activation-old-worker", 25, 1_000);
  value.registry.completeCodingTaskSchedule(admitted.taskId, "waiting", 30);
  service.requestRetry({
    installation: value.installation,
    taskId: admitted.taskId,
    expectedRevision: waiting.revision,
    now: 40,
  });
  const calls: CodingRuntimeTaskInput[] = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      calls.push(input);
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "aerie-session-1",
        runtimeRunId: "aerie-run-new",
        runtimeTaskId: "aerie-task-new",
        status: "completed",
        resultText: "done",
        errorText: "",
        childRuns: [],
        replacement: {
          sourceRunId: "aerie-run-old",
          requestId: "replacement-request-1",
        },
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-resend",
      leaseMs: 1_000,
    }),
  });
  const queued = store.getCodingTask(admitted.taskId)!;
  store.transitionCodingTask({
    taskId: queued.taskId,
    expectedRevision: queued.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 50,
    eventType: "schedule.claimed",
    detail: {},
  });
  const running = store.getCodingTask(admitted.taskId)!;
  await runner.execute({
    schedule: value.registry.getCodingTaskSchedule(admitted.taskId)!,
    installation: value.installation,
    task: running,
  });

  expect(calls[0]).toMatchObject({
    existingRunId: "aerie-run-old",
    allowActivationResend: true,
  });
  expect(store.listCodingTaskEvents(admitted.taskId).map((event) => event.eventType))
    .toContain("operator.activation_resend");
  expect(store.listCodingTaskEvents(admitted.taskId)
    .find((event) => event.eventType === "operator.activation_resend")?.detail)
    .toEqual({ approvedSourceRunId: "aerie-run-old" });
  expect(store.getCodingTaskRun(admitted.taskId, "aerie-run-new")?.receipt)
    .toMatchObject({
      replacementSourceRunId: "aerie-run-old",
      replacementRequestId: "replacement-request-1",
    });
});

test("activation resend keeps its authority and queued state after event projection rebuild", () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "aerie-lineage-v1",
  });
  const admission = service.admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "验证激活重发权限",
      steps: ["等待显式批准", "保持权限继续"],
      deliverables: ["可重建的授权事件"],
      source: "model",
    },
    backgroundAcknowledgement: "收到，后台处理中。",
    workerId: "activation-projection-dispatcher",
    leaseMs: 1_000,
    requiresWrite: false,
    admittedAt: 20,
  });
  const admitted = admission.task;
  const store = value.workspaces.open(value.installation);
  const logical = store.getLogicalCodingTask(admitted.taskId)!;
  const attempt = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  const spec = store.getCodingTaskSpec(attempt.taskSpecId)!;
  const commands = new CodingCommandService(store);
  const run = {
    runId: `${attempt.attemptId}:activation-run`,
    attemptId: attempt.attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "aerie-session-1",
    runtimeRunId: "aerie-run-old",
    role: "parent" as const,
    status: "running" as const,
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: spec.specDigest,
    receipt: {},
    createdAt: 25,
    updatedAt: 25,
    endedAt: null,
  };
  commands.startRun({
    commandId: "activation-projection-run-start",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    run,
  });
  commands.observeTerminal({
    commandId: "activation-projection-run-waiting",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    attemptId: attempt.attemptId,
    runId: run.runId,
    status: "waiting_input",
    terminalDigest: "sha256:activation-attention",
    observedAt: 30,
  });
  commands.settleAttempt({
    commandId: "activation-projection-attempt-waiting",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    attemptId: attempt.attemptId,
    decision: {
      lifecycle: "waiting_user",
      question: ACTIVATION_RESEND_REQUIRED,
    },
    endedAt: 30,
    waitingExpiresAt: 1_000,
  });
  const legacyWaiting = store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: admitted.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "execution.waiting",
    detail: {},
    patch: {
      runtimeSessionId: run.runtimeSessionId,
      parentRuntimeRunId: run.runtimeRunId,
      resumeId: run.runtimeRunId,
      errorText: ACTIVATION_RESEND_REQUIRED,
    },
  });
  value.registry.claimCodingTask("activation-projection-worker", 25, 1_000);
  value.registry.completeCodingTaskSchedule(admitted.taskId, "waiting", 30);
  const waitingAttempt = store.getCodingTaskAttempt(attempt.attemptId)!;

  service.requestRetry({
    installation: value.installation,
    taskId: admitted.taskId,
    expectedRevision: legacyWaiting.revision,
    expectedAttemptId: waitingAttempt.attemptId,
    expectedAttemptRevision: waitingAttempt.revision,
    now: 40,
  });

  expect(store.domainEvents().readAggregate("coding_attempt", attempt.attemptId)
    .slice(-2).map((event) => event.eventType)).toEqual([
      "CodingActivationResendApproved",
      "CodingAttemptQueued",
    ]);
  expect(store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
    status: "queued",
    waitingPromptId: null,
  });
  expect(store.getCodingPermissionSnapshot(permission.permissionSnapshotId)?.snapshotDigest)
    .toBe(permission.snapshotDigest);

  store.projectionRunner().rebuild(codingEventProjector);
  expect(store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
    status: "queued",
    waitingPromptId: null,
  });
  expect(store.getCodingPermissionSnapshot(permission.permissionSnapshotId)?.snapshotDigest)
    .toBe(permission.snapshotDigest);
});

test("projection repair recovers a legacy-audited activation approval without widening authority", () => {
  const value = fixture("group-activation-repair");
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "aerie-lineage-v1",
  });
  const admitted = service.admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修复旧激活批准事件",
      steps: ["重建事件状态"],
      deliverables: ["权限不变的排队状态"],
      source: "model",
    },
    backgroundAcknowledgement: "收到，后台处理中。",
    workerId: "activation-repair-dispatcher",
    leaseMs: 1_000,
    requiresWrite: false,
    admittedAt: 20,
  }).task;
  const store = value.workspaces.open(value.installation);
  const attempt = store.getCodingTaskAttempt(
    store.getLogicalCodingTask(admitted.taskId)!.latestAttemptId,
  )!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  const spec = store.getCodingTaskSpec(attempt.taskSpecId)!;
  const commands = new CodingCommandService(store);
  const firstRun = {
    runId: `${attempt.attemptId}:repair-run:1`,
    attemptId: attempt.attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "repair-session",
    runtimeRunId: "repair-runtime-run-old",
    role: "parent" as const,
    status: "running" as const,
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: spec.specDigest,
    receipt: {},
    createdAt: 25,
    updatedAt: 25,
    endedAt: null,
  };
  commands.startRun({
    commandId: "repair-activation-run-1-start",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    run: firstRun,
  });
  commands.observeTerminal({
    commandId: "repair-activation-run-1-waiting",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    attemptId: attempt.attemptId,
    runId: firstRun.runId,
    status: "waiting_input",
    terminalDigest: "sha256:repair-waiting",
    observedAt: 30,
  });
  commands.settleAttempt({
    commandId: "repair-activation-attempt-waiting",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    attemptId: attempt.attemptId,
    decision: { lifecycle: "waiting_user", question: ACTIVATION_RESEND_REQUIRED },
    endedAt: 30,
    waitingExpiresAt: 1_000,
  });
  const legacyWaiting = store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: admitted.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "execution.waiting",
    detail: {},
    patch: {
      runtimeSessionId: firstRun.runtimeSessionId,
      parentRuntimeRunId: firstRun.runtimeRunId,
      resumeId: firstRun.runtimeRunId,
      errorText: ACTIVATION_RESEND_REQUIRED,
    },
  });
  store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: legacyWaiting.revision,
    expectedStatus: "waiting",
    nextStatus: "queued",
    updatedAt: 40,
    eventType: "operator.activation_resend",
    detail: { approvedSourceRunId: firstRun.runtimeRunId },
    patch: { errorText: "" },
  });
  const waitingAttempt = store.getCodingTaskAttempt(attempt.attemptId)!;
  store.transitionCodingTaskAttempt({
    attemptId: attempt.attemptId,
    expectedRevision: waitingAttempt.revision,
    expectedStatus: "waiting_user",
    nextStatus: "queued",
    updatedAt: 40,
    patch: { waitingPromptId: null },
  });
  const secondRun = {
    ...firstRun,
    runId: `${attempt.attemptId}:repair-run:2`,
    generation: 2,
    replacesRunId: firstRun.runId,
    runtimeRunId: "repair-runtime-run-new",
    status: "running" as const,
    createdAt: 45,
    updatedAt: 45,
  };
  commands.startRun({
    commandId: "repair-activation-run-2-start",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    run: secondRun,
  });
  commands.observeTerminal({
    commandId: "repair-activation-run-2-failed",
    correlationId: admitted.taskId,
    actor: { kind: "executor", id: "aerie-lineage-v1" },
    attemptId: attempt.attemptId,
    runId: secondRun.runId,
    status: "failed",
    terminalDigest: "sha256:repair-failed",
    observedAt: 50,
  });

  store.projectionRunner().rebuild(codingEventProjector);
  expect(store.getCodingTaskAttempt(attempt.attemptId)?.status).toBe("waiting_user");
  expect(repairMissingActivationResendApprovals(store)).toEqual([
    expect.objectContaining({ attemptId: attempt.attemptId }),
  ]);
  store.projectionRunner().rebuild(codingEventProjector);

  expect(store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
    status: "queued",
    waitingPromptId: null,
  });
  expect(store.getCodingPermissionSnapshot(permission.permissionSnapshotId)?.snapshotDigest)
    .toBe(permission.snapshotDigest);
  expect(store.domainEvents().readAggregate("coding_attempt", attempt.attemptId)
    .slice(-2).map((event) => event.eventType)).toEqual([
      "CodingActivationResendApproved",
      "CodingAttemptQueued",
    ]);
});

test("a later ordinary retry consumes an earlier activation-resend approval", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "aerie-lineage-v1",
  });
  const admitted = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  value.registry.claimCodingTask("activation-worker-1", 25, 1_000);
  const firstAttention = store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: admitted.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "execution.waiting",
    detail: {},
    patch: {
      runtimeSessionId: "aerie-session-1",
      parentRuntimeRunId: "aerie-run-old",
      resumeId: "aerie-run-old",
      errorText: ACTIVATION_RESEND_REQUIRED,
    },
  });
  value.registry.completeCodingTaskSchedule(admitted.taskId, "waiting", 30);
  const approved = service.requestRetry({
    installation: value.installation,
    taskId: admitted.taskId,
    expectedRevision: firstAttention.revision,
    now: 40,
  });
  value.registry.claimCodingTask("activation-worker-2", 45, 1_000);
  const ordinaryAttention = store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: approved.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 50,
    eventType: "execution.waiting",
    detail: {},
    patch: { errorText: "ordinary resumable pause" },
  });
  value.registry.completeCodingTaskSchedule(admitted.taskId, "waiting", 50);
  const retried = service.requestRetry({
    installation: value.installation,
    taskId: admitted.taskId,
    expectedRevision: ordinaryAttention.revision,
    now: 60,
  });
  store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: retried.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 70,
    eventType: "schedule.claimed",
    detail: {},
  });
  const calls: CodingRuntimeTaskInput[] = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      calls.push(input);
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "aerie-session-1",
        runtimeRunId: "aerie-run-old",
        runtimeTaskId: "aerie-task-old",
        status: "waiting",
        resultText: "",
        errorText: ACTIVATION_RESEND_REQUIRED,
        childRuns: [],
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-consumed-approval",
      leaseMs: 1_000,
    }),
  });
  await runner.execute({
    schedule: value.registry.getCodingTaskSchedule(admitted.taskId)!,
    installation: value.installation,
    task: store.getCodingTask(admitted.taskId)!,
  });

  expect(calls).toHaveLength(1);
  expect(calls[0]?.allowActivationResend).toBeUndefined();
  expect(store.listCodingTaskEvents(admitted.taskId)
    .filter((event) => event.eventType.startsWith("operator."))
    .map((event) => event.eventType))
    .toEqual(["operator.activation_resend", "operator.retry"]);
});

test("an accepted replacement consumes approval before a second activation change", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "aerie-lineage-v1",
  });
  const admitted = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  value.registry.claimCodingTask("activation-worker", 25, 1_000);
  const attention = store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: admitted.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "execution.waiting",
    detail: {},
    patch: {
      runtimeSessionId: "aerie-session-1",
      parentRuntimeRunId: "aerie-run-old",
      resumeId: "aerie-run-old",
      errorText: ACTIVATION_RESEND_REQUIRED,
    },
  });
  value.registry.completeCodingTaskSchedule(admitted.taskId, "waiting", 30);
  const approved = service.requestRetry({
    installation: value.installation,
    taskId: admitted.taskId,
    expectedRevision: attention.revision,
    now: 40,
  });
  store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: approved.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 50,
    eventType: "schedule.claimed",
    detail: {},
  });
  const calls: CodingRuntimeTaskInput[] = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      calls.push(input);
      if (calls.length === 1) {
        await input.onStarted?.({
          runtimeSessionId: "aerie-session-1",
          runtimeRunId: "aerie-run-new",
          replacement: {
            sourceRunId: "aerie-run-old",
            requestId: "replacement-request-1",
          },
        });
        throw new Error("follower disconnected after durable acceptance");
      }
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "aerie-session-1",
        runtimeRunId: "aerie-run-new",
        runtimeTaskId: "aerie-run-new",
        status: "waiting",
        resultText: "",
        errorText: ACTIVATION_RESEND_REQUIRED,
        childRuns: [],
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-consume-on-acceptance",
      leaseMs: 1_000,
    }),
  });

  await expect(runner.execute({
    schedule: value.registry.getCodingTaskSchedule(admitted.taskId)!,
    installation: value.installation,
    task: store.getCodingTask(admitted.taskId)!,
  })).rejects.toThrow("follower disconnected");
  await runner.execute({
    schedule: value.registry.getCodingTaskSchedule(admitted.taskId)!,
    installation: value.installation,
    task: store.getCodingTask(admitted.taskId)!,
  });

  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({
    existingRunId: "aerie-run-old",
    allowActivationResend: true,
  });
  expect(calls[1]).toMatchObject({ existingRunId: "aerie-run-new" });
  expect(calls[1]?.allowActivationResend).toBeUndefined();
});

test("activation attention preserves the immutable predecessor Run receipt", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces, {
    executorKind: "aerie",
    executorIdentity: "aerie-lineage-v1",
  });
  const admitted = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const running = store.transitionCodingTask({
    taskId: admitted.taskId,
    expectedRevision: admitted.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30,
    eventType: "schedule.claimed",
    detail: {},
    patch: {
      runtimeSessionId: "aerie-session-1",
      parentRuntimeRunId: "aerie-run-old",
      resumeId: "aerie-run-old",
    },
  });
  store.recordCodingTaskRun({
    taskId: admitted.taskId,
    runtimeRunId: "aerie-run-old",
    runtimeSessionId: "aerie-session-1",
    role: "parent",
    status: "partial",
    receipt: {
      runtimeTaskId: "aerie-task-old",
      resultDigest: "sha256:original-result",
      errorDigest: "sha256:original-error",
    },
    createdAt: 21,
    updatedAt: 22,
  });
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "aerie-session-1",
        runtimeRunId: "aerie-run-old",
        runtimeTaskId: "aerie-run-old",
        status: "waiting",
        resultText: "",
        errorText: ACTIVATION_RESEND_REQUIRED,
        childRuns: [],
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-preserve-run",
      leaseMs: 1_000,
    }),
  });
  await runner.execute({
    schedule: value.registry.getCodingTaskSchedule(admitted.taskId)!,
    installation: value.installation,
    task: running,
  });

  expect(store.getCodingTaskRun(admitted.taskId, "aerie-run-old")).toMatchObject({
    status: "partial",
    receipt: {
      runtimeTaskId: "aerie-task-old",
      resultDigest: "sha256:original-result",
      errorDigest: "sha256:original-error",
    },
    updatedAt: 22,
  });
  expect(store.listCodingTaskEvents(admitted.taskId).at(-1)?.detail)
    .toMatchObject({ attention: "activation_resend_required" });
});

test("turns a Runtime child merge conflict into an explicit failed task", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      await input.onStarted?.({
        runtimeSessionId: "session-conflict",
        runtimeRunId: "run-conflict",
      });
      return {
        correlationId: task.taskId,
        runtimeSessionId: "session-conflict",
        runtimeRunId: "run-conflict",
        runtimeTaskId: "runtime-task-conflict",
        status: "completed",
        resultText: "child change ready",
        errorText: "",
        childRuns: [{
          runtimeRunId: "child-conflict",
          status: "completed",
          role: "isolated_write",
          readOnly: false,
          summary: "change ready",
          receipt: { merge: { status: "proposed" } },
        }],
      };
    },
    async mergeCodingChild() {
      throw new Error("repository changed; merge conflict");
    },
    async cancelCodingTask() {},
  };
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "scheduler-conflict",
    leaseMs: 1_000,
    executor: new TaskRunner({
      registry: value.registry,
      workspaces: value.workspaces,
      runtime,
      integration: new IntegrationCoordinator({
        registry: value.registry,
        runtime,
        workerId: "integration-conflict",
        leaseMs: 1_000,
      }),
    }),
  });

  await scheduler.tick(30);
  await scheduler.stop();

  expect(
    value.workspaces.open(value.installation).getCodingTask(task.taskId),
  ).toMatchObject({
    status: "failed",
    integrationState: "conflict",
    errorText: "repository changed; merge conflict",
  });
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe("failed");
});

test("omits unbounded coding limits instead of inventing Runtime ceilings", async () => {
  const value = fixture("group-a");
  const unbounded = value.registry.updateAgent(
    value.agent.agentId,
    value.agent.revision,
    {
      limits: {
        maxConcurrentTasks: null,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: null,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: null,
      },
    },
  );
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: unbounded,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const calls: CodingRuntimeTaskInput[] = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      calls.push(input);
      return {
        correlationId: task.taskId,
        runtimeSessionId: "session",
        runtimeRunId: "run",
        runtimeTaskId: "runtime-task",
        status: "completed",
        resultText: "done",
        errorText: "",
        childRuns: [],
      };
    },
    async mergeCodingChild() {
      throw new Error("no child merge expected");
    },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-a",
      leaseMs: 1_000,
    }),
  });

  const schedule = value.registry.claimCodingTask("worker", 30, 1_000)!;
  const running = value.workspaces.open(value.installation).transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30,
    eventType: "test.claimed",
    detail: {},
  });
  await runner.execute({
    schedule,
    installation: value.installation,
    task: running,
  });

  expect(calls[0]?.limits).toEqual({});
  expect(JSON.stringify(calls[0])).not.toContain("unbounded");
});

test("cancels a queued task immediately without invoking Runtime", () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });

  const cancelled = service.requestCancellation({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: task.revision,
    now: 25,
  });

  expect(cancelled).toMatchObject({
    status: "cancelled",
    completedAt: 25,
    publicProjection: { status: "cancelled", summary: "任务已取消。" },
  });
  expect(cancelled.publicProjectionDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  expect(cancelled.publicProjectionDigest).toBe(canonicalDigest(cancelled.publicProjection));
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe(
    "cancelled",
  );
  expect(value.workspaces.open(value.installation).getCodingTaskAttempt(
    `${task.taskId}:attempt:1`,
  )).toMatchObject({ status: "cancelled", endedAt: 25 });
  expect(value.registry.getCodingAttemptSchedule(`${task.taskId}:attempt:1`))
    .toMatchObject({ status: "cancelled" });
  expect(value.workspaces.open(value.installation).listRecentCodingContexts(8).at(-1)?.text)
    .toContain("执行结果摘要: 任务已取消。");
});

test("reconciliation records a registry-side cancellation in main Agent memory immediately", () => {
  const value = fixture("group-cancel-recovery");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  expect(value.registry.requestCodingTaskCancellation(task.taskId, 25).status)
    .toBe("cancelled");

  service.reconcileInstallation(value.installation, 30);

  const store = value.workspaces.open(value.installation);
  const cancelled = store.getCodingTask(task.taskId)!;
  expect(cancelled.publicProjection).toMatchObject({
    status: "cancelled",
    summary: "任务已取消。",
    resumable: false,
  });
  expect(cancelled.publicProjectionDigest).toBe(canonicalDigest(cancelled.publicProjection));
  expect(store.listRecentCodingContexts(8)).toHaveLength(2);
  expect(store.listRecentCodingContexts(8)[0]?.retentionKey).toEndWith(":accepted");
  expect(store.listRecentCodingContexts(8)[1]?.retentionKey).toContain(":terminal:");
  expect(store.listRecentCodingContexts(8).at(-1)?.text)
    .toContain("执行结果摘要: 任务已取消。");
  expect(store.getCodingTaskAttempt(`${task.taskId}:attempt:1`)).toMatchObject({
    status: "cancelled",
    endedAt: 30,
  });
  expect(store.getLogicalCodingTask(task.taskId)).toMatchObject({
    status: "closed",
    closedAt: 30,
  });
  expect(value.registry.getCodingAttemptSchedule(`${task.taskId}:attempt:1`))
    .toMatchObject({ status: "cancelled" });
});

test("reconciliation closes a legacy terminal task whose durable attempt was left running", () => {
  const value = fixture("group-cancel-lineage-recovery");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${task.taskId}:attempt:1`;
  const attempt = store.getCodingTaskAttempt(attemptId)!;
  store.transitionCodingTaskAttempt({
    attemptId,
    expectedRevision: attempt.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
    patch: { startedAt: 25 },
  });
  value.registry.claimCodingAttemptFor(attemptId, "legacy-worker", 25, 50);
  value.registry.completeCodingAttemptSchedule(attemptId, "cancelled", 30);
  expect(value.registry.requestCodingTaskCancellation(task.taskId, 30).status)
    .toBe("cancelled");
  const projection = {
    ...task.publicProjection,
    status: "cancelled" as const,
    summary: "任务已取消。",
    resumable: false,
  };
  store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "cancelled",
    updatedAt: 30,
    eventType: "legacy.cancellation",
    detail: {},
    patch: {
      completedAt: 30,
      publicProjection: projection,
      publicProjectionDigest: canonicalDigest(projection),
    },
  });

  service.reconcileInstallation(value.installation, 40);

  expect(store.getCodingTaskAttempt(attemptId)).toMatchObject({
    status: "cancelled",
    endedAt: 40,
  });
  expect(store.getLogicalCodingTask(task.taskId)).toMatchObject({
    status: "closed",
    closedAt: 40,
  });
});

test("reconciliation does not close a running attempt from a cancelled schedule alone", () => {
  const value = fixture("group-cancel-active-run");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${task.taskId}:attempt:1`;
  const attempt = store.getCodingTaskAttempt(attemptId)!;
  store.transitionCodingTaskAttempt({
    attemptId,
    expectedRevision: attempt.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
    patch: { startedAt: 25 },
  });
  value.registry.claimCodingAttemptFor(attemptId, "legacy-worker", 25, 50);
  value.registry.completeCodingAttemptSchedule(attemptId, "cancelled", 30);
  expect(value.registry.requestCodingTaskCancellation(task.taskId, 30).status)
    .toBe("cancelled");
  const projection = {
    ...task.publicProjection,
    status: "cancelled" as const,
    summary: "任务已取消。",
    resumable: false,
  };
  store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "cancelled",
    updatedAt: 30,
    eventType: "legacy.cancellation",
    detail: {},
    patch: {
      parentRuntimeRunId: "runtime-still-active",
      completedAt: 30,
      publicProjection: projection,
      publicProjectionDigest: canonicalDigest(projection),
    },
  });

  service.reconcileInstallation(value.installation, 40);

  expect(store.getCodingTaskAttempt(attemptId)?.status).toBe("running");
  expect(store.getLogicalCodingTask(task.taskId)?.status).toBe("open");
});

test("reconciliation does not close a current durable run before the compatibility parent id is recorded", () => {
  const value = fixture("group-cancel-current-run-race");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${task.taskId}:attempt:1`;
  const queued = store.getCodingTaskAttempt(attemptId)!;
  const running = store.transitionCodingTaskAttempt({
    attemptId,
    expectedRevision: queued.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
    patch: { startedAt: 25 },
  });
  const permission = store.getCodingPermissionSnapshot(running.permissionSnapshotId)!;
  const run = store.recordCodingExecutionRun({
    runId: `${attemptId}:execution:1:parent:race`,
    attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "runtime-session-race",
    runtimeRunId: "runtime-run-race",
    role: "parent",
    status: "running",
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest: "effective-input-race",
    receipt: {},
    createdAt: 26,
    updatedAt: 26,
    endedAt: null,
  });
  store.transitionCodingTaskAttempt({
    attemptId,
    expectedRevision: running.revision,
    expectedStatus: "running",
    nextStatus: "running",
    updatedAt: 26,
    patch: { currentRunId: run.runId },
  });
  value.registry.claimCodingAttemptFor(attemptId, "legacy-worker", 25, 50);
  value.registry.completeCodingAttemptSchedule(attemptId, "cancelled", 30);
  expect(value.registry.requestCodingTaskCancellation(task.taskId, 30).status)
    .toBe("cancelled");
  const projection = {
    ...task.publicProjection,
    status: "cancelled" as const,
    summary: "任务已取消。",
    resumable: false,
  };
  store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "cancelled",
    updatedAt: 30,
    eventType: "legacy.cancellation",
    detail: {},
    patch: {
      completedAt: 30,
      publicProjection: projection,
      publicProjectionDigest: canonicalDigest(projection),
    },
  });

  service.reconcileInstallation(value.installation, 40);

  expect(store.getCodingTaskAttempt(attemptId)?.status).toBe("running");
  expect(store.getLogicalCodingTask(task.taskId)?.status).toBe("open");
});

test("reconciliation absorbs a concurrent cancelled-attempt settlement", () => {
  const value = fixture("group-cancel-reconcile-race");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${task.taskId}:attempt:1`;
  const attempt = store.getCodingTaskAttempt(attemptId)!;
  store.transitionCodingTaskAttempt({
    attemptId,
    expectedRevision: attempt.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
    patch: { startedAt: 25 },
  });
  value.registry.claimCodingAttemptFor(attemptId, "legacy-worker", 25, 50);
  expect(value.registry.requestCodingAttemptCancellation(attemptId, 30).status)
    .toBe("cancel_requested");
  expect(value.registry.requestCodingTaskCancellation(task.taskId, 30).status)
    .toBe("cancelled");
  const projection = {
    ...task.publicProjection,
    status: "cancelled" as const,
    summary: "任务已取消。",
    resumable: false,
  };
  store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "cancelled",
    updatedAt: 30,
    eventType: "legacy.cancellation",
    detail: {},
    patch: {
      completedAt: 30,
      publicProjection: projection,
      publicProjectionDigest: canonicalDigest(projection),
    },
  });
  let raced = false;
  const schedule = new Proxy(value.registry, {
    get(target, property) {
      if (property === "completeCodingAttemptSchedule") {
        return (...args: Parameters<Registry["completeCodingAttemptSchedule"]>) => {
          const completed = target.completeCodingAttemptSchedule(...args);
          if (!raced) {
            raced = true;
            const current = store.getCodingTaskAttempt(attemptId)!;
            store.cancelCodingTaskAttempt({
              attemptId,
              expectedRevision: current.revision,
              expectedStatus: current.status as "running",
              endedAt: 40,
            });
            throw new Error("simulated reconciliation conflict");
          }
          return completed;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as CodingTaskSchedulePort;
  const service = new CodingTaskService(schedule, value.workspaces);

  expect(() => service.reconcileInstallation(value.installation, 40)).not.toThrow();
  expect(store.getCodingTaskAttempt(attemptId)).toMatchObject({
    status: "cancelled",
    endedAt: 40,
  });
  expect(store.getLogicalCodingTask(task.taskId)?.status).toBe("closed");
});

test("protocol-v2 cancellation creates completion effects without a legacy notification", () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    admittedAt: 20,
  });

  const cancelled = service.requestCancellation({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: task.revision,
    now: 25,
  });
  const store = value.workspaces.open(value.installation);

  expect(cancelled).toMatchObject({
    status: "cancelled",
    messageProtocolVersion: 2,
  });
  expect(store.getCodingTaskNotification(task.taskId)).toBeNull();
  expect(store.listCodingTaskMessageEffects(task.taskId).map((effect) => effect.kind))
    .toEqual(["acceptance", "completion_group", "completion_direct"]);
  expect(
    value.registry.getCodingTaskMessageSchedule(task.taskId, "completion_group"),
  ).toMatchObject({ status: "blocked" });
});

test("protocol-v2 retry keeps acceptance and replaces terminal completion effects", () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到，任务已进入后台。",
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  value.registry.claimCodingTask("worker", 21, 100);
  value.registry.completeCodingTaskSchedule(task.taskId, "failed", 30);
  const failed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "failed",
    updatedAt: 30,
    eventType: "test.failed",
    detail: {},
    patch: { errorText: "第一次失败", completedAt: 30 },
  });
  materializeCodingTaskCompletionEffects(value.registry, store, failed, 30);
  const acceptance = store.getCodingTaskMessageEffect(task.taskId, "acceptance")!;

  const retried = service.requestRetry({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: store.getCodingTask(task.taskId)!.revision,
    now: 40,
  });

  expect(retried).toMatchObject({
    status: "queued",
    resultText: "",
    errorText: "",
    notificationState: "pending",
  });
  expect(store.getCodingTaskMessageEffect(task.taskId, "acceptance")).toEqual(
    acceptance,
  );
  expect(store.listCodingTaskMessageEffects(task.taskId).map((effect) => effect.kind))
    .toEqual(["acceptance"]);
  expect(
    value.registry.getCodingTaskMessageSchedule(task.taskId, "completion_group"),
  ).toBeNull();
  expect(value.registry.getCodingTaskSchedule(task.taskId)).toMatchObject({
    status: "queued",
    attemptCount: 0,
  });
});

test("explicit retry creates a fresh immutable attempt and authority snapshot", () => {
  const value = fixture("group-attempt-retry");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const legacy = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    acknowledgement: "收到。",
    eventSourced: true,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const firstId = `${legacy.taskId}:attempt:1`;
  const queued = store.getCodingTaskAttempt(firstId)!;
  const running = store.transitionCodingTaskAttempt({
    attemptId: firstId,
    expectedRevision: queued.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
    patch: { startedAt: 25 },
  });
  const failedAttempt = store.finishCodingTaskAttempt({
    attemptId: firstId,
    expectedRevision: running.revision,
    expectedStatus: "running",
    nextStatus: "failed",
    endedAt: 30,
  });
  value.registry.claimCodingAttemptFor(firstId, "attempt-worker", 21, 100);
  value.registry.completeCodingAttemptSchedule(firstId, "failed", 30);
  value.registry.claimCodingTask("legacy-worker", 21, 100);
  value.registry.completeCodingTaskSchedule(legacy.taskId, "failed", 30);
  const failedLegacy = store.transitionCodingTask({
    taskId: legacy.taskId,
    expectedRevision: legacy.revision,
    expectedStatus: "queued",
    nextStatus: "failed",
    updatedAt: 30,
    eventType: "test.failed",
    detail: {},
    patch: { errorText: "第一次失败", completedAt: 30 },
  });

  const retried = service.requestRetry({
    installation: value.installation,
    taskId: legacy.taskId,
    expectedRevision: failedLegacy.revision,
    expectedAttemptId: firstId,
    expectedAttemptRevision: failedAttempt.revision,
    now: 40,
  });

  expect(retried).toMatchObject({
    taskId: legacy.taskId,
    status: "queued",
    attemptId: `${legacy.taskId}:attempt:2`,
    continuesAttemptId: firstId,
    attemptNumber: 2,
  });
  expect(store.getCodingTaskAttempt(firstId)).toEqual(failedAttempt);
  const second = store.getCodingTaskAttempt(`${legacy.taskId}:attempt:2`)!;
  expect(second).toMatchObject({
    status: "queued",
    continuesAttemptId: firstId,
    attemptNumber: 2,
  });
  expect(store.getCodingPermissionSnapshot(second.permissionSnapshotId)).toMatchObject({
    attemptId: second.attemptId,
    authorizedAt: 40,
  });
  expect(store.getCodingTaskSpec(second.taskSpecId)).toMatchObject({
    attemptId: second.attemptId,
    taskId: legacy.taskId,
  });
  expect(value.registry.getCodingAttemptSchedule(second.attemptId)).toMatchObject({
    status: "queued",
  });
  expect(
    store.domainEvents().readAggregate("coding_attempt", second.attemptId)
      .map((event) => event.eventType),
  ).toEqual(["CodingAttemptCreated", "CodingAttemptQueued"]);
  expect(
    store.domainEvents().readAggregate(
      "coding_delivery",
      `${second.attemptId}:delivery:acceptance`,
    ).map((event) => event.eventType),
  ).toEqual(["AcceptanceDeliveryRequested"]);
});

test("only a signed active waiting anchor appends input and resumes its attempt", () => {
  const value = fixture("group-waiting-anchor");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const legacy = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${legacy.taskId}:attempt:1`;
  const queued = store.getCodingTaskAttempt(attemptId)!;
  const running = store.transitionCodingTaskAttempt({
    attemptId,
    expectedRevision: queued.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
    patch: { startedAt: 25 },
  });
  const waiting = store.createCodingWaitingPrompt({
    attemptId,
    expectedRevision: running.revision,
    prompt: "请选择目标分支",
    createdAt: 30,
    expiresAt: 30 + 7 * 24 * 60 * 60 * 1_000,
  });
  value.registry.claimCodingAttemptFor(attemptId, "wait-worker", 21, 100);
  value.registry.completeCodingAttemptSchedule(attemptId, "waiting_user", 30);
  value.registry.claimCodingTask("legacy-wait-worker", 21, 100);
  value.registry.completeCodingTaskSchedule(legacy.taskId, "waiting", 30);
  const legacyWaiting = store.transitionCodingTask({
    taskId: legacy.taskId,
    expectedRevision: legacy.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "execution.waiting",
    detail: {},
  });
  const authority = store.getCodingPermissionSnapshot(
    waiting.attempt.permissionSnapshotId,
  )!;
  const anchor = createWaitingPromptAnchor({
    attemptId,
    waitingPromptId: waiting.prompt.waitingPromptId,
    expectedAttemptRevision: waiting.attempt.revision,
  }, authority.snapshotDigest);

  expect(() => service.answerWaitingPrompt({
    installation: value.installation,
    anchor: `${anchor}x`,
    sourceInboxId: "reply-1",
    content: "main",
    now: 40,
  })).toThrow("waiting prompt anchor");
  expect(store.getCodingTaskAttempt(attemptId)).toEqual(waiting.attempt);

  const resumed = service.answerWaitingPrompt({
    installation: value.installation,
    anchor,
    sourceInboxId: "reply-1",
    content: "main",
    now: 40,
  });

  expect(resumed).toMatchObject({ attemptId, status: "queued" });
  expect(store.listCodingAttemptInputs(attemptId)).toEqual([
    expect.objectContaining({ ordinal: 1, kind: "initial" }),
    expect.objectContaining({
      ordinal: 2,
      kind: "waiting_reply",
      waitingPromptId: waiting.prompt.waitingPromptId,
      sourceInboxId: "reply-1",
      content: "main",
    }),
  ]);
  expect(store.getCodingWaitingPrompt(waiting.prompt.waitingPromptId)).toMatchObject({
    state: "answered",
    answeredByInboxId: "reply-1",
  });
  expect(value.registry.getCodingAttemptSchedule(attemptId)).toMatchObject({
    status: "queued",
  });
  expect(store.getCodingTask(legacy.taskId)).toMatchObject({
    status: "queued",
    revision: legacyWaiting.revision + 1,
  });
});

test("an expired waiting anchor cancels the attempt instead of reviving authority", () => {
  const value = fixture("group-expired-anchor");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const legacy = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attemptId = `${legacy.taskId}:attempt:1`;
  const queued = store.getCodingTaskAttempt(attemptId)!;
  const running = store.transitionCodingTaskAttempt({
    attemptId,
    expectedRevision: queued.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
  });
  const waiting = store.createCodingWaitingPrompt({
    attemptId,
    expectedRevision: running.revision,
    prompt: "请选择目标分支",
    createdAt: 30,
    expiresAt: 35,
  });
  value.registry.claimCodingAttemptFor(attemptId, "expired-worker", 21, 100);
  value.registry.completeCodingAttemptSchedule(attemptId, "waiting_user", 30);
  const authority = store.getCodingPermissionSnapshot(
    waiting.attempt.permissionSnapshotId,
  )!;
  const anchor = createWaitingPromptAnchor({
    attemptId,
    waitingPromptId: waiting.prompt.waitingPromptId,
    expectedAttemptRevision: waiting.attempt.revision,
  }, authority.snapshotDigest);

  expect(() => service.answerWaitingPrompt({
    installation: value.installation,
    anchor,
    sourceInboxId: "late-reply",
    content: "main",
    now: 40,
  })).toThrow("expired; create a new attempt");
  expect(store.getCodingTaskAttempt(attemptId)).toMatchObject({
    status: "cancelled",
    endedAt: 40,
  });
  expect(store.getCodingWaitingPrompt(waiting.prompt.waitingPromptId)).toMatchObject({
    state: "expired",
  });
  expect(value.registry.getCodingAttemptSchedule(attemptId)).toMatchObject({
    status: "cancelled",
  });
  expect(store.listCodingAttemptInputs(attemptId)).toHaveLength(1);
});

test("reclaims a running cancellation after its worker lease expires", () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  value.registry.claimCodingTask("old-worker", 30, 50);
  value.workspaces.open(value.installation).transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30,
    eventType: "test.running",
    detail: {},
  });
  service.requestCancellation({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: value.workspaces
      .open(value.installation)
      .getCodingTask(task.taskId)!.revision,
    now: 40,
  });

  expect(value.registry.claimCodingTask("new-worker", 79, 50)).toBeNull();
  expect(value.registry.claimCodingTask("new-worker", 81, 50)).toMatchObject({
    taskId: task.taskId,
    status: "cancel_requested",
    attemptCount: 2,
    leaseOwner: "new-worker",
  });
});

test("settles a reclaimed cancellation before Runtime has produced a Run ID", async () => {
  const value = fixture("group-cancel-before-run");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  value.registry.claimCodingTask("old-worker", 30, 50);
  value.workspaces.open(value.installation).transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30,
    eventType: "test.running",
    detail: {},
  });
  service.requestCancellation({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: value.workspaces.open(value.installation)
      .getCodingTask(task.taskId)!.revision,
    now: 40,
  });
  let executions = 0;
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "recovery-worker",
    leaseMs: 50,
    executor: {
      async execute() {
        executions += 1;
        throw new Error("Runtime must not start after pre-run cancellation");
      },
    },
  });

  await scheduler.tick(81);
  await scheduler.stop();

  expect(executions).toBe(0);
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe("cancelled");
  expect(value.workspaces.open(value.installation).getCodingTask(task.taskId))
    .toMatchObject({ status: "cancelled", completedAt: 81 });
});

test("fails a deterministic executor error instead of retrying forever", async () => {
  const value = fixture("group-deterministic-error");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  let executions = 0;
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "deterministic-worker",
    leaseMs: 1_000,
    executor: {
      async execute() {
        executions += 1;
        throw new Error("protocol mismatch");
      },
    },
  });

  await scheduler.tick(30);
  await scheduler.stop();

  expect(executions).toBe(1);
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe("failed");
  expect(value.workspaces.open(value.installation).getCodingTask(task.taskId))
    .toMatchObject({ status: "failed", errorText: "protocol mismatch" });
});

test("bounds retries for explicitly retryable executor errors", async () => {
  const value = fixture("group-retryable-error");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  let executions = 0;
  let now = 30;
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "retryable-worker",
    leaseMs: 1_000,
    pollMs: 10,
    now: () => now,
    executor: {
      async execute() {
        executions += 1;
        throw Object.assign(new Error("executor temporarily unavailable"), {
          code: "aerie_retryable",
        });
      },
    },
  });

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await scheduler.tick(now);
    await waitUntil(() => scheduler.activeCount === 0);
    const schedule = value.registry.getCodingTaskSchedule(task.taskId)!;
    if (schedule.status === "failed") break;
    now = schedule.availableAt;
  }
  await scheduler.stop();

  expect(executions).toBe(5);
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe("failed");
  expect(value.workspaces.open(value.installation).getCodingTask(task.taskId))
    .toMatchObject({ status: "failed", errorText: "executor temporarily unavailable" });
});

test("operator retry appends a fresh terminal memory while replay stays idempotent", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const failed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "failed",
    updatedAt: 30,
    eventType: "execution.failed",
    detail: {},
    patch: { publicProjection: { ...task.publicProjection, status: "failed", summary: "first failure" } },
  });
  expect(retainCodingTaskContext(store, failed, "terminal", 30)).toBe(true);
  expect(retainCodingTaskContext(store, failed, "terminal", 31)).toBe(false);
  const retried = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: failed.revision,
    expectedStatus: "failed",
    nextStatus: "queued",
    updatedAt: 40,
    eventType: "operator.retry",
    detail: {},
  });
  expect(retried.publicProjectionDigest).toBe(canonicalDigest(retried.publicProjection));
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: retried.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 50,
    eventType: "execution.completed",
    detail: {},
    patch: { publicProjection: { ...retried.publicProjection, status: "completed", summary: "fixed" } },
  });
  expect(retainCodingTaskContext(store, completed, "terminal", 50)).toBe(true);
  expect(store.listRecentCodingContexts(8).map((item) => item.retentionKey)).toEqual([
    `coding-task:${task.taskId}:accepted`,
    `coding-task:${task.taskId}:attempt:0:terminal:projection:${failed.publicProjectionDigest}`,
    `coding-task:${task.taskId}:attempt:1:terminal:projection:${completed.publicProjectionDigest}`,
  ]);
});

test("each activation-resend generation retains a fresh main Agent attention memory", () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const firstAttention = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 30,
    eventType: "execution.waiting",
    detail: {},
  });
  expect(retainCodingTaskContext(store, firstAttention, "attention", 30)).toBe(true);
  const approved = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: firstAttention.revision,
    expectedStatus: "waiting",
    nextStatus: "queued",
    updatedAt: 40,
    eventType: "operator.activation_resend",
    detail: { approvedSourceRunId: "run-old" },
  });
  const secondAttention = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: approved.revision,
    expectedStatus: "queued",
    nextStatus: "waiting",
    updatedAt: 50,
    eventType: "execution.waiting",
    detail: {},
  });
  expect(secondAttention.publicProjectionDigest).toBe(firstAttention.publicProjectionDigest);
  expect(retainCodingTaskContext(store, secondAttention, "attention", 50)).toBe(true);
  expect(store.listRecentCodingContexts(8).map((item) => item.retentionKey)).toEqual([
    `coding-task:${task.taskId}:accepted`,
    `coding-task:${task.taskId}:attempt:0:attention:waiting:projection:${firstAttention.publicProjectionDigest}`,
    `coding-task:${task.taskId}:attempt:1:attention:waiting:projection:${secondAttention.publicProjectionDigest}`,
  ]);
});

test("historical private results require explicit safe repair and never rewrite completion effects", () => {
  for (const effectState of ["pending", "delivered"] as const) {
    const value = fixture(`group-${effectState}`);
    const service = new CodingTaskService(value.registry, value.workspaces, {
      executorKind: "runtime",
      executorIdentity: "runtime",
      knownSecrets: () => ["new-secret"],
    });
    const task = service.admit({
      installation: value.installation,
      inbox: value.inbox,
      agent: value.agent,
      codingWorkspace: value.codingWorkspace,
      acknowledgement: "收到，任务已进入后台。",
      messageProtocolVersion: 2,
      admittedAt: 20,
    });
    value.registry.claimCodingTask("old-worker", 25, 1_000);
    const store = value.workspaces.open(value.installation);
    const publicProjection = {
      ...task.publicProjection,
      status: "failed" as const,
      summary: "Runtime coding task failed",
    };
    const failed = store.transitionCodingTask({
      taskId: task.taskId,
      expectedRevision: task.revision,
      expectedStatus: "queued",
      nextStatus: "failed",
      updatedAt: 30,
      eventType: "execution.failed",
      detail: {},
      patch: {
        resultText: `private old-secret at ${value.codingWorkspace.rootPath}/src/server.ts`,
        errorText: "Runtime coding task failed",
        publicProjection,
        completedAt: 30,
      },
    });
    value.registry.completeCodingTaskSchedule(failed.taskId, "failed", 30);
    materializeCodingTaskCompletionEffects(value.registry, store, failed, 31);
    if (effectState === "delivered") {
      for (const effect of store.listCodingTaskMessageEffects(task.taskId)) {
        if (effect.kind === "acceptance") continue;
        store.transitionCodingTaskMessageEffect({
          taskId: task.taskId,
          kind: effect.kind,
          expectedRevision: effect.revision,
          expectedState: "pending",
          nextState: "delivered",
          attemptCount: 1,
          providerReceipt: "delivered",
          lastError: "",
          updatedAt: 32,
        });
      }
    }
    const immutableEffects = store.listCodingTaskMessageEffects(task.taskId);

    expect(() => service.reconcileInstallation(value.installation, 40)).not.toThrow();
    expect(store.getCodingTask(task.taskId)?.publicProjection.summary)
      .toBe("Runtime coding task failed");
    expect(JSON.stringify(store.listRecentCodingContexts(8))).not.toContain("old-secret");
    expect(store.listCodingTaskMessageEffects(task.taskId)).toEqual(immutableEffects);

    const repaired = service.repairPublicProjection({
      installation: value.installation,
      taskId: task.taskId,
      expectedRevision: store.getCodingTask(task.taskId)!.revision,
      summary: `根因在 ${value.codingWorkspace.rootPath}/src/server.ts，new-secret 已隐藏。`,
      now: 50,
    });
    expect(repaired.publicProjection.summary).toBe("根因在 本地文件，[REDACTED] 已隐藏。");
    expect(repaired.publicProjectionDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(store.listRecentCodingContexts(8).at(-1)?.text).toContain("根因在 本地文件");
    expect(() => service.reconcileInstallation(value.installation, 60)).not.toThrow();
    expect(store.listCodingTaskMessageEffects(task.taskId)).toEqual(immutableEffects);
    expect(store.listCodingTaskEvents(task.taskId).at(-1)?.eventType)
      .toBe("public_projection.operator_repaired");
  }
});

test("cancels one running Runtime submission exactly once", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  let releaseRun!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  const cancellations: string[] = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      await input.onStarted?.({
        runtimeSessionId: "session-running",
        runtimeRunId: "run-running",
      });
      await gate;
      return {
        correlationId: task.taskId,
        runtimeSessionId: "session-running",
        runtimeRunId: "run-running",
        runtimeTaskId: "runtime-task-running",
        status: "failed",
        resultText: "",
        errorText: "cancelled",
        childRuns: [],
      };
    },
    async mergeCodingChild() {
      throw new Error("cancelled task must not integrate");
    },
    async cancelCodingTask(input) {
      cancellations.push(input.operationId);
      releaseRun();
    },
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-a",
      leaseMs: 1_000,
    }),
    now: () => 40,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: runner,
    workerId: "scheduler-a",
    leaseMs: 90,
    now: () => 35,
  });
  await scheduler.tick(30);
  await waitUntil(
    () =>
      value.workspaces.open(value.installation).getCodingTask(task.taskId)
        ?.parentRuntimeRunId !== "",
  );

  new CodingTaskService(value.registry, value.workspaces).requestCancellation({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: value.workspaces
      .open(value.installation)
      .getCodingTask(task.taskId)!.revision,
    now: 35,
  });
  await waitUntil(() => cancellations.length > 0);
  await scheduler.stop();

  expect(cancellations).toEqual([`voxloom:${task.taskId}:cancel`]);
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe(
    "cancelled",
  );
  expect(
    value.workspaces.open(value.installation).getCodingTask(task.taskId)?.status,
  ).toBe("cancelled");
});

test("durable cancellation wins when aborting the active follower rejects execution", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  let rejectRun!: (error: Error) => void;
  const cancellations: string[] = [];
  let runCount = 0;
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      runCount += 1;
      await input.onStarted?.({
        runtimeSessionId: "session-aborted",
        runtimeRunId: "run-aborted",
      });
      return await new Promise((_resolve, reject) => {
        rejectRun = reject;
      });
    },
    async mergeCodingChild() {
      throw new Error("cancelled task must not integrate");
    },
    async cancelCodingTask(input) {
      cancellations.push(input.operationId);
      rejectRun(new Error("active follower aborted"));
    },
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: new IntegrationCoordinator({
      registry: value.registry,
      runtime,
      workerId: "integration-aborted",
      leaseMs: 1_000,
    }),
    now: () => 40,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: runner,
    workerId: "scheduler-aborted",
    leaseMs: 90,
    now: () => 35,
  });
  await scheduler.tick(30);
  await waitUntil(
    () =>
      value.workspaces.open(value.installation).getCodingTask(task.taskId)
        ?.parentRuntimeRunId === "run-aborted",
  );

  new CodingTaskService(value.registry, value.workspaces).requestCancellation({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: value.workspaces
      .open(value.installation)
      .getCodingTask(task.taskId)!.revision,
    now: 35,
  });
  await waitUntil(() => cancellations.length === 1);
  await scheduler.stop();

  expect(cancellations).toEqual([`voxloom:${task.taskId}:cancel`]);
  expect(runCount).toBe(1);
  expect(value.registry.getCodingTaskSchedule(task.taskId)).toMatchObject({
    status: "cancelled",
    attemptCount: 1,
  });
  const store = value.workspaces.open(value.installation);
  expect(store.getCodingTask(task.taskId)).toMatchObject({
    status: "cancelled",
    completedAt: 35,
  });
  expect(
    store.listCodingTaskEvents(task.taskId).filter(
      (event) => event.eventType === "cancellation.retry",
    ),
  ).toEqual([]);
});

test("restart closes a terminal local task without rerunning Runtime", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  value.registry.claimCodingTask("old-worker", 30, 50);
  const store = value.workspaces.open(value.installation);
  const running = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30,
    eventType: "test.running",
    detail: {},
  });
  store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: running.revision,
    expectedStatus: "running",
    nextStatus: "completed",
    updatedAt: 40,
    eventType: "test.completed",
    detail: {},
    patch: {
      resultText: "already integrated",
      integrationState: "completed",
      completedAt: 40,
    },
  });
  let executions = 0;
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "restarted-worker",
    leaseMs: 50,
    executor: {
      async execute() {
        executions += 1;
        throw new Error("Runtime must not rerun a terminal local task");
      },
    },
  });

  await scheduler.tick(81);
  await scheduler.stop();

  expect(executions).toBe(0);
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe(
    "completed",
  );
});

test("restart settles a protocol-v3 terminal Run before closing its compatibility task", async () => {
  const value = fixture("group-event-terminal-recovery");
  const service = new CodingTaskService(
    value.registry,
    value.workspaces,
  );
  const admitted = service.admitForIntake({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "恢复已完成的只读核查",
      steps: ["恢复结构化结果"],
      deliverables: ["带证据的结论"],
      source: "model",
    },
    backgroundAcknowledgement: "收到，后台处理中。",
    workerId: "event-terminal-old-worker",
    leaseMs: 10,
    requiresWrite: false,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const attempt = store.getCodingTaskAttempt(admitted.attempt.attemptId)!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  const effectiveInputDigest = canonicalDigest(
    store.listCodingAttemptInputs(attempt.attemptId).map((item) => ({
      ordinal: item.ordinal,
      kind: item.kind,
      waitingPromptId: item.waitingPromptId,
      contentDigest: item.contentDigest,
    })),
  );
  const run = {
    runId: `${attempt.attemptId}:terminal-recovery-run`,
    attemptId: attempt.attemptId,
    generation: 1,
    replacesRunId: null,
    runtimeSessionId: "terminal-recovery-session",
    runtimeRunId: "terminal-recovery-runtime-run",
    role: "parent" as const,
    status: "running" as const,
    authorityDigest: permission.snapshotDigest,
    effectiveInputDigest,
    receipt: {},
    createdAt: 25,
    updatedAt: 25,
    endedAt: null,
  };
  const commands = new CodingCommandService(store);
  commands.startRun({
    commandId: "terminal-recovery-run-start",
    correlationId: admitted.task.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    run,
  });
  commands.observeTerminal({
    commandId: "terminal-recovery-run-observed",
    correlationId: admitted.task.taskId,
    actor: { kind: "executor", id: "aerie:test" },
    attemptId: attempt.attemptId,
    runId: run.runId,
    status: "succeeded",
    terminalDigest: "sha256:terminal-recovery",
    observedAt: 30,
  });
  const compatibilityProjection = {
    ...admitted.task.publicProjection,
    status: "completed" as const,
    summary: "执行完成，等待事件结果归约。",
    resumable: false,
  };
  store.transitionCodingTask({
    taskId: admitted.task.taskId,
    expectedRevision: admitted.task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "execution.completed",
    detail: {},
    patch: {
      runtimeSessionId: run.runtimeSessionId,
      parentRuntimeRunId: run.runtimeRunId,
      resumeId: run.runtimeRunId,
      resultText: "执行完成，等待事件结果归约。",
      integrationState: "completed",
      publicProjection: compatibilityProjection,
      publicProjectionDigest: canonicalDigest(compatibilityProjection),
      completedAt: 30,
    },
  });
  expect(value.registry.claimCodingTask(
    "event-terminal-old-worker",
    20,
    10,
  )?.taskId).toBe(admitted.task.taskId);
  value.registry.completeCodingTaskSchedule(
    admitted.task.taskId,
    "completed",
    31,
  );
  expect(value.registry.getCodingTaskSchedule(admitted.task.taskId)?.status)
    .toBe("completed");
  expect(service.reconcileInstallation(value.installation, 40)).toBeGreaterThan(0);
  expect(value.registry.getCodingTaskSchedule(admitted.task.taskId)).toMatchObject({
    status: "queued",
    availableAt: 40,
  });
  value.registry.claimCodingAttemptFor(
    attempt.attemptId,
    "event-terminal-old-worker",
    20,
    10,
  );
  let executions = 0;
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      executions += 1;
      return {
        correlationId: input.correlationId,
        runtimeSessionId: run.runtimeSessionId,
        runtimeRunId: run.runtimeRunId,
        runtimeTaskId: run.runtimeRunId,
        status: "completed",
        resultText: "恢复后的结构化结论。",
        errorText: "",
        childRuns: [],
        terminalDigest: "sha256:terminal-recovery",
        codingResult: {
          schemaVersion: "aerie.coding-result.v1",
          runId: run.runtimeRunId,
          status: "completed",
          summary: "恢复完成",
          details: "恢复后的结构化结论。",
          proposedQuality: "complete",
          facts: ["终态事件先于兼容状态。"],
          evidence: [{
            kind: "source",
            label: "Source",
            locator: "src/example.ts",
            digest: "sha256:source",
          }],
          artifacts: [],
          gaps: [],
          waitingQuestion: null,
          error: null,
        },
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: new TaskRunner({
      registry: value.registry,
      workspaces: value.workspaces,
      runtime,
      integration: new IntegrationCoordinator({
        registry: value.registry,
        runtime,
        workerId: "event-terminal-integration",
        leaseMs: 100,
        now: () => 50,
      }),
      now: () => 50,
    }),
    workerId: "event-terminal-new-worker",
    leaseMs: 100,
    now: () => 50,
  });

  await scheduler.tick(50);
  await scheduler.stop();

  expect(executions).toBe(1);
  expect(store.getCodingTask(admitted.task.taskId)?.errorText).toBe("");
  expect(store.getCodingTaskAttempt(attempt.attemptId)).toMatchObject({
    status: "completed",
    resultId: `${attempt.attemptId}:result`,
  });
  expect(store.getCodingTaskResult(`${attempt.attemptId}:result`)).toMatchObject({
    quality: "complete",
    evidence: [expect.objectContaining({ locator: "src/example.ts" })],
  });
  expect(value.registry.getCodingAttemptSchedule(attempt.attemptId)?.status)
    .toBe("completed");
  expect(value.registry.getCodingTaskSchedule(admitted.task.taskId)?.status)
    .toBe("completed");
});

test("manual retry preserves prior receipts and uses a new Runtime submission generation", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: { ...value.agent, thinkingEffort: "ultra" },
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  expect(task.agentSnapshot.thinkingEffort).toBe("ultra");
  value.registry.claimCodingTask("old-worker", 25, 1_000);
  const store = value.workspaces.open(value.installation);
  const failed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "failed",
    updatedAt: 30,
    eventType: "execution.failed",
    detail: {},
    patch: {
      parentRuntimeRunId: "old-run",
      errorText: "old failure",
      completedAt: 30,
    },
  });
  store.recordCodingTaskRun({
    taskId: task.taskId,
    runtimeRunId: "old-run",
    runtimeSessionId: "old-session",
    role: "parent",
    status: "failed",
    receipt: { errorDigest: "sha256:old" },
    createdAt: 25,
    updatedAt: 30,
  });
  value.registry.completeCodingTaskSchedule(task.taskId, "failed", 30);
  service.requestRetry({
    installation: value.installation,
    taskId: task.taskId,
    expectedRevision: failed.revision,
    now: 40,
  });

  const correlations: string[] = [];
  const thinkingEfforts: Array<string | null | undefined> = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      correlations.push(input.correlationId);
      thinkingEfforts.push(input.thinkingEffort);
      await input.onStarted?.({
        runtimeSessionId: "new-session",
        runtimeRunId: "new-run",
      });
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "new-session",
        runtimeRunId: "new-run",
        runtimeTaskId: "new-runtime-task",
        status: "completed",
        resultText: "retry completed",
        errorText: "",
        childRuns: [],
      };
    },
    async mergeCodingChild() {
      return { status: "merged" };
    },
    async cancelCodingTask() {},
  };
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    executor: new TaskRunner({
      registry: value.registry,
      workspaces: value.workspaces,
      runtime,
      integration: new IntegrationCoordinator({
        registry: value.registry,
        runtime,
        workerId: "retry-integration",
        leaseMs: 1_000,
      }),
      now: () => 50,
    }),
    workerId: "retry-scheduler",
    leaseMs: 1_000,
    now: () => 50,
  });

  await scheduler.tick(50);
  await scheduler.stop();

  expect(correlations).toEqual([`${task.taskId}:retry:1`]);
  expect(thinkingEfforts).toEqual(["ultra"]);
  expect(store.getCodingTask(task.taskId)).toMatchObject({
    status: "completed",
    resultText: "retry completed",
  });
  expect(store.listCodingTaskRuns(task.taskId).map((run) => run.runtimeRunId)).toEqual([
    "old-run",
    "new-run",
  ]);
});

test("serializes child integration for one installation", async () => {
  const value = fixture("group-a");
  const calls: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const coordinator = new IntegrationCoordinator({
    registry: value.registry,
    runtime: {
      async mergeCodingChild(input) {
        calls.push(input.childRunId);
        if (input.childRunId === "child-1") await firstGate;
        return { status: "merged" };
      },
    },
    workerId: "integration-a",
    leaseMs: 1_000,
    now: () => 50,
  });
  const child = (runtimeRunId: string) => ({
    runtimeRunId,
    status: "completed",
    role: "isolated_write",
    readOnly: false,
    receipt: { merge: { status: "proposed" } },
  });

  const first = coordinator.integrate({
    installationId: value.installation.installationId,
    runtimeTaskId: "runtime-task-1",
    children: [child("child-1")],
  });
  const second = coordinator.integrate({
    installationId: value.installation.installationId,
    runtimeTaskId: "runtime-task-2",
    children: [child("child-2")],
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toEqual(["child-1"]);
  releaseFirst();
  expect((await first).state).toBe("completed");
  expect((await second).state).toBe("completed");

  expect(calls).toEqual(["child-1", "child-2"]);
  expect(value.registry.count("coding_integration_leases")).toBe(0);
});

test("replaying a successful child integration does not merge it twice", async () => {
  const value = fixture("group-a");
  const calls: string[] = [];
  const coordinator = new IntegrationCoordinator({
    registry: value.registry,
    runtime: {
      async mergeCodingChild(input) {
        calls.push(input.childRunId);
        return { status: "merged", commit: "abc1234" };
      },
    },
    workerId: "integration-replay",
    leaseMs: 1_000,
  });
  const first = await coordinator.integrate({
    installationId: value.installation.installationId,
    runtimeTaskId: "runtime-task-replay",
    children: [{
      runtimeRunId: "child-replay",
      status: "completed",
      role: "isolated_write",
      readOnly: false,
      receipt: { merge: { status: "proposed" } },
    }],
  });
  const replay = await coordinator.integrate({
    installationId: value.installation.installationId,
    runtimeTaskId: "runtime-task-replay",
    children: first.children,
  });

  expect(first.state).toBe("completed");
  expect(replay.state).toBe("completed");
  expect(calls).toEqual(["child-replay"]);
});

test("notification delivers terminal task detail directly to its originator", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: {
      resultText: "README 已更新，测试通过。",
      publicProjection: {
        ...task.publicProjection,
        status: "completed",
        summary: "README 已更新，测试通过。",
        resumable: false,
      },
      integrationState: "completed",
      completedAt: 30,
    },
  });
  ensureCodingTaskNotification(value.registry, store, completed, 30);
  const sent: Array<{ target: MessageTarget; text: string }> = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      send: async (target, message) => {
        sent.push({ target, text: message.text });
        return { providerMessageId: "direct-receipt", mode: "proactive" };
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);

  expect(sent).toHaveLength(1);
  expect(sent[0]?.target).toMatchObject({
    conversationKind: "direct",
    senderId: "staff-group-a",
  });
  expect(sent[0]?.text).toContain("README 已更新");
  expect(store.getCodingTaskNotification(task.taskId)).toMatchObject({
    state: "delivered",
    targetKind: "direct",
    providerReceipt: "direct-receipt",
  });
  expect(store.getCodingTask(task.taskId)?.status).toBe("completed");
});

test("brief-bearing protocol-v1 completion waits for its acknowledgement", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修改 README",
      steps: ["检查当前状态", "修改并验证"],
      deliverables: [],
      source: "model",
    },
    admittedAt: 20,
  });
  const acknowledgement = value.registry.enqueueOutbound({
    inboxId: value.inbox.inboxId,
    connectionId: value.inbox.event.connectionId,
    conversationId: value.inbox.event.conversationId,
    inboundTransportEventId: value.inbox.event.transportEventId,
    body: { text: "收到，任务已进入后台。", format: "text" },
    availableAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const completed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "completed",
    updatedAt: 30,
    eventType: "test.completed",
    detail: {},
    patch: { resultText: "完成。", completedAt: 30 },
  });
  ensureCodingTaskNotification(value.registry, store, completed, 30);
  const sent: string[] = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      send: async (_target, message) => {
        sent.push(message.text);
        return { providerMessageId: "receipt", mode: "proactive" };
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);
  expect(sent).toEqual([]);
  expect(value.registry.getCodingNotificationSchedule(task.taskId)?.status).toBe(
    "retry",
  );

  const claimedAck = value.registry.claimOutbound("outbound-a", 40, 1_000);
  expect(claimedAck?.outboundId).toBe(acknowledgement.outboundId);
  expect(value.registry.completeOutbound(acknowledgement.outboundId, { owner: "outbound-a", attempt: claimedAck!.attemptCount }, "ack-receipt")).toBe(true);
  await scheduler.tick(41);

  expect(sent).toEqual(["请修改 group-a 的 README 并运行测试"]);
});

test("notification falls back once to the source group on permanent direct failure", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const failed = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "failed",
    updatedAt: 30,
    eventType: "test.failed",
    detail: {},
    patch: { errorText: "internal detail", completedAt: 30 },
  });
  ensureCodingTaskNotification(value.registry, store, failed, 30);
  const sends: Array<{ kind: string; text: string }> = [];
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      send: async (target, message) => {
        sends.push({ kind: target.conversationKind, text: message.text });
        if (target.conversationKind === "direct") {
          throw new ChannelSendError("permanent", "recipient unavailable");
        }
        return { providerMessageId: "group-receipt", mode: "proactive" };
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);
  await scheduler.tick(41);

  expect(sends.map((item) => item.kind)).toEqual(["direct", "group"]);
  expect(sends[1]?.text).toContain("@User group-a");
  expect(sends[1]?.text).not.toContain("internal detail");
  expect(store.getCodingTaskNotification(task.taskId)).toMatchObject({
    state: "delivered",
    targetKind: "group",
  });
});

test("notification never falls back to a group for a direct-origin task", async () => {
  const value = fixture("direct-a", "direct");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  const cancelled = store.transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "cancelled",
    updatedAt: 30,
    eventType: "test.cancelled",
    detail: {},
    patch: { completedAt: 30 },
  });
  ensureCodingTaskNotification(value.registry, store, cancelled, 30);
  let sends = 0;
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      send: async () => {
        sends += 1;
        throw new ChannelSendError("permanent", "recipient unavailable");
      },
    },
    workerId: "notification-a",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);
  await scheduler.tick(41);

  expect(sends).toBe(1);
  expect(store.getCodingTaskNotification(task.taskId)).toMatchObject({
    state: "failed",
    targetKind: "direct",
  });
  expect(value.registry.getCodingNotificationSchedule(task.taskId)?.status).toBe(
    "failed",
  );
});

test("a late executor callback cannot overwrite a terminal Run after a foreground lease reclaim", async () => {
  const value = fixture("group-late-callback");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const store = value.workspaces.open(value.installation);
  expect(
    store.domainEvents().readAggregate("coding_task", task.taskId)
      .some((event) => event.eventType === "CodingTaskAdmitted"),
  ).toBe(false);

  // The old executor's runtime call blocks before onStarted (event loop
  // starved past the lease); the reclaim hands the same attempt to a new
  // executor, whose run finishes first. Releasing the gate afterwards
  // replays the old executor's late onStarted and transport failure against
  // the already-terminal Run.
  let releaseOldExecutor!: () => void;
  const oldExecutorGate = new Promise<void>((resolve) => {
    releaseOldExecutor = resolve;
  });
  let runtimeCalls = 0;
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      runtimeCalls += 1;
      if (runtimeCalls === 1) {
        await oldExecutorGate;
        await input.onStarted?.({
          runtimeSessionId: "session-shared",
          runtimeRunId: "run-shared",
        });
        throw new Error("transport failure from the starved executor");
      }
      await input.onStarted?.({
        runtimeSessionId: "session-shared",
        runtimeRunId: "run-shared",
      });
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-shared",
        runtimeRunId: "run-shared",
        runtimeTaskId: "task-shared",
        status: "completed",
        resultText: "已完成",
        errorText: "",
        childRuns: [],
      };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const coordinator = (workerId: string, now: () => number) =>
    new CodingTaskExecutionCoordinator({
      registry: value.registry,
      workspaces: value.workspaces,
      executor: new TaskRunner({
        registry: value.registry,
        workspaces: value.workspaces,
        runtime,
        integration: new IntegrationCoordinator({
          registry: value.registry,
          runtime,
          workerId: `integration-${workerId}`,
          leaseMs: 1_000,
          now,
        }),
        now,
        repositoryLeaseMs: 50,
      }),
      now,
    });

  // worker-old claims at t=20 with a lease until t=70; its execution hangs.
  expect(value.registry.claimCodingTask("worker-old", 20, 50)?.taskId).toBe(task.taskId);
  const oldExecution = coordinator("worker-old", () => 20).executeClaimed({
    schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
    installation: value.installation,
    task: store.getCodingTask(task.taskId)!,
    workerId: "worker-old",
    leaseMs: 50,
  });
  await waitUntil(() => runtimeCalls === 1);

  // The lease expires; worker-new reclaims the same attempt and finishes it.
  expect(value.registry.claimCodingTask("worker-new", 71, 50)?.taskId).toBe(task.taskId);
  await coordinator("worker-new", () => 71).executeClaimed({
    schedule: value.registry.getCodingTaskSchedule(task.taskId)!,
    installation: value.installation,
    task: store.getCodingTask(task.taskId)!,
    workerId: "worker-new",
    leaseMs: 50,
  });

  const settledAttempt = store.getCodingTaskAttempt(
    store.getLogicalCodingTask(task.taskId)!.latestAttemptId,
  )!;
  const settledRun = store.getCodingExecutionRun(settledAttempt.currentRunId!)!;
  expect(settledRun).toMatchObject({
    runtimeRunId: "run-shared",
    role: "parent",
    status: "succeeded",
  });
  expect(Object.keys(settledRun.receipt)).not.toHaveLength(0);
  expect(settledRun.receipt["runtimeTaskId"]).toBe("task-shared");
  expect(settledRun.endedAt).not.toBeNull();
  const settledTaskRun = store.getCodingTaskRun(task.taskId, "run-shared")!;
  expect(settledTaskRun.status).toBe("completed");
  expect(Object.keys(settledTaskRun.receipt)).not.toHaveLength(0);

  // The starved executor finally observes its start, then fails.
  releaseOldExecutor();
  await oldExecution;

  const taskAfter = store.getCodingTask(task.taskId)!;
  const attemptAfter = store.getCodingTaskAttempt(settledAttempt.attemptId)!;
  const runAfter = store.getCodingExecutionRun(settledRun.runId)!;
  expect(taskAfter.status).toBe("completed");
  expect(attemptAfter.currentRunId).toBe(settledRun.runId);
  expect(attemptAfter.status).toBe("completed");
  expect(runAfter).toEqual(settledRun);
  // The task-level run history is not regressed to running either.
  expect(store.getCodingTaskRun(task.taskId, "run-shared")).toEqual(settledTaskRun);
});
