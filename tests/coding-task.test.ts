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

function fixture(conversationId: string) {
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
    conversationKind: "group",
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
    conversationKind: "group",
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
    status: "queued",
    attemptCount: 0,
    notificationState: "pending",
  });
  expect(admitted.requestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(admitted.authoritySnapshot).toMatchObject({
    capabilities: ["coding"],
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
