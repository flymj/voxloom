import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CodingTaskService,
  codingTaskIdForInbox,
  type CodingTaskSchedulePort,
} from "../src/coding/task-service.ts";
import { CodingTaskScheduler } from "../src/coding/task-scheduler.ts";
import {
  TaskRunner,
  type CodingRuntimeTaskInput,
  type CodingRuntimePort,
} from "../src/coding/task-runner.ts";
import { IntegrationCoordinator } from "../src/coding/integration-coordinator.ts";
import {
  CodingNotificationScheduler,
  ensureCodingTaskNotification,
} from "../src/coding/notification-service.ts";
import {
  ChannelSendError,
  type MessageTarget,
  type StreamStart,
  type StreamUpdate,
} from "../src/channels/contracts.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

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
    capabilityPacks: ["assistant", "coding"],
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
    { codingWorkspaceId: codingWorkspace.codingWorkspaceId },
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
    accessMode: "controlled_write",
    status: "queued",
    attemptCount: 0,
    notificationState: "pending",
  });
  expect(admitted.requestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(admitted.authoritySnapshot).toMatchObject({
    capabilities: ["coding"],
    accessMode: "controlled_write",
    limits: first.agent.limits,
  });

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
});

test("persists immutable read-only authority for repository analysis", () => {
  const value = fixture("group-read-only");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    accessMode: "read_only",
    admittedAt: 20,
  });

  expect(task).toMatchObject({
    accessMode: "read_only",
    integrationState: "completed",
    authoritySnapshot: {
      accessMode: "read_only",
      capabilities: ["coding"],
    },
  });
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
      admittedAt: 20,
    }),
  ).toThrow("simulated registry interruption");
  expect(failed).toBe(true);
  const taskId = codingTaskIdForInbox(value.inbox.inboxId);
  expect(value.workspaces.open(value.installation).getCodingTask(taskId)).not.toBeNull();
  expect(value.registry.getCodingTaskSchedule(taskId)).toBeNull();

  const repaired = new CodingTaskService(value.registry, value.workspaces)
    .reconcileInstallation(value.installation, 30);
  expect(repaired).toBe(1);
  expect(value.registry.getCodingTaskSchedule(taskId)).toMatchObject({
    taskId,
    installationId: value.installation.installationId,
    status: "queued",
  });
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

test("executes one admitted task immediately without creating a later notification", async () => {
  const value = fixture("group-a");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    accessMode: "read_only",
    admittedAt: 20,
  });
  const scheduler = new CodingTaskScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    workerId: "foreground-worker",
    leaseMs: 1_000,
    executor: {
      execute: async () => ({
        status: "completed",
        resultText: "Comments\n\nRead-only findings.",
        errorText: "",
        integrationState: "completed",
        completedAt: 40,
      }),
    },
  });

  const terminal = await scheduler.executeNow(task.taskId, 30);
  const replay = await scheduler.executeNow(task.taskId, 50);

  expect(terminal).toMatchObject({
    taskId: task.taskId,
    status: "completed",
    notificationState: "delivered",
  });
  expect(replay).toMatchObject({ taskId: task.taskId, status: "completed" });
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe(
    "completed",
  );
  expect(value.registry.getCodingNotificationSchedule(task.taskId)).toBeNull();
  expect(
    value.workspaces.open(value.installation).getCodingTaskNotification(task.taskId),
  ).toBeNull();
});

test("fans coding work through one Runtime parent and persists isolated children", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
  const runtime: CodingRuntimePort & {
    runCalls: CodingRuntimeTaskInput[];
    mergeCalls: Array<Record<string, unknown>>;
  } = {
    runCalls: [],
    mergeCalls: [],
    async runCodingTask(input) {
      this.runCalls.push(input);
      return {
        correlationId: task.taskId,
        runtimeSessionId: "runtime-session-parent",
        runtimeRunId: "runtime-run-parent",
        runtimeTaskId: "runtime-task-parent",
        status: "completed",
        resultText: "implemented and verified",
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
            },
          },
        ],
      };
    },
    async mergeCodingChild(input) {
      this.mergeCalls.push(input);
      return { status: "merged", mergedHead: "abc123" };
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
    instructionRevision: value.agent.revision,
    repositoryRoot: value.codingWorkspace.rootPath,
    accessMode: "controlled_write",
    modelId: value.agent.modelId,
    message: task.request,
    limits: { max_wall_seconds: 600, max_effects: 200 },
  });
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
  const stored = value.workspaces.open(value.installation).getCodingTask(task.taskId)!;
  expect(stored).toMatchObject({
    status: "completed",
    runtimeSessionId: "runtime-session-parent",
    parentRuntimeRunId: "runtime-run-parent",
    childRuntimeRunIds: ["runtime-child-1"],
    integrationState: "completed",
    resultText: "implemented and verified\n\nClosure\n\nCommit: abc123",
  });
  expect(
    value.workspaces
      .open(value.installation)
      .getCodingTaskRun(task.taskId, "runtime-child-1"),
  ).toMatchObject({ role: "child", status: "completed" });
});

test("runs read-only analysis without worktree integration", async () => {
  const value = fixture("group-read-runner");
  const task = new CodingTaskService(value.registry, value.workspaces).admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    accessMode: "read_only",
    admittedAt: 20,
  });
  const calls: CodingRuntimeTaskInput[] = [];
  let integrationCalls = 0;
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      calls.push(input);
      return {
        correlationId: task.taskId,
        runtimeSessionId: "read-session",
        runtimeRunId: "read-run",
        runtimeTaskId: "read-task",
        status: "completed",
        resultText: "Comments:\n- 入口在 dispatcher。",
        errorText: "",
        childRuns: [],
      };
    },
    async mergeCodingChild() {
      integrationCalls += 1;
      return {};
    },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({
    registry: value.registry,
    workspaces: value.workspaces,
    runtime,
    integration: {
      async integrate() {
        integrationCalls += 1;
        throw new Error("read-only task must not integrate");
      },
    } as unknown as IntegrationCoordinator,
    now: () => 40,
  });
  const schedule = value.registry.claimCodingTask("reader", 30, 1_000)!;
  const running = value.workspaces.open(value.installation).transitionCodingTask({
    taskId: task.taskId,
    expectedRevision: task.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30,
    eventType: "test.claimed",
    detail: {},
  });

  const result = await runner.execute({
    schedule,
    installation: value.installation,
    task: running,
  });

  expect(calls[0]).toMatchObject({ accessMode: "read_only" });
  expect(integrationCalls).toBe(0);
  expect(result).toMatchObject({
    status: "completed",
    integrationState: "completed",
    resultText: "Comments:\n- 入口在 dispatcher。",
  });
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

  expect(cancelled).toMatchObject({ status: "cancelled", completedAt: 25 });
  expect(value.registry.getCodingTaskSchedule(task.taskId)?.status).toBe(
    "cancelled",
  );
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

test("manual retry preserves prior receipts and uses a new Runtime submission generation", async () => {
  const value = fixture("group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const task = service.admit({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.agent,
    codingWorkspace: value.codingWorkspace,
    admittedAt: 20,
  });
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
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      correlations.push(input.correlationId);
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
        resultText: "retry completed\n\nCommit: abc123",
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
  expect(store.getCodingTask(task.taskId)).toMatchObject({
    status: "completed",
    resultText: "retry completed\n\nCommit: abc123",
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
      resultText:
        `README 已更新，测试通过。内部位置：${value.codingWorkspace.rootPath}/README.md`,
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
  expect(sent[0]?.text).not.toContain(value.codingWorkspace.rootPath);
  expect(sent[0]?.text).toContain("[内部路径]");
  expect(
    store.listRecentConversationMessages(20).some((message) =>
      message.messageType === "coding_result" &&
      message.text.includes("README 已更新") &&
      !message.text.includes(value.codingWorkspace.rootPath)
    ),
  ).toBe(true);
  expect(store.getCodingTaskNotification(task.taskId)).toMatchObject({
    state: "delivered",
    targetKind: "direct",
    providerReceipt: "direct-receipt",
  });
  expect(store.getCodingTask(task.taskId)?.status).toBe("completed");
});

test("completed background tasks use a titled feedback card when the channel supports it", async () => {
  const value = fixture("group-card");
  const connection = value.registry.getConnection("c1")!;
  value.registry.configureConnection("c1", {
    defaultAgentId: connection.defaultAgentId,
    streamingCardTemplateId: "template-feedback",
    streamingCardContentKey: "content",
  }, connection.revision);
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
      resultText: "实现完成。\n\nCommit: abc123",
      integrationState: "completed",
      completedAt: 30,
    },
  });
  ensureCodingTaskNotification(value.registry, store, completed, 30);
  const starts: StreamStart[] = [];
  const updates: StreamUpdate[] = [];
  let plainSends = 0;
  const scheduler = new CodingNotificationScheduler({
    registry: value.registry,
    workspaces: value.workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 0 }),
      capabilities: () => ({ streamingMessage: true, directSend: true }),
      startStream: async (input) => { starts.push(input); },
      updateStream: async (input) => { updates.push(input); },
      send: async () => {
        plainSends += 1;
        return { providerMessageId: "plain", mode: "proactive" };
      },
    },
    workerId: "notification-card",
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  await scheduler.tick(40);

  expect(plainSends).toBe(0);
  expect(starts).toEqual([
    expect.objectContaining({
      title: "编程任务结果",
      feedbackEnabled: true,
      content: expect.stringContaining("Commit: abc123"),
      target: expect.objectContaining({ conversationKind: "direct" }),
    }),
  ]);
  expect(updates).toEqual([
    expect.objectContaining({ final: true, content: expect.stringContaining("Commit: abc123") }),
  ]);
  expect(store.getCodingTask(task.taskId)?.notificationState).toBe("delivered");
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
