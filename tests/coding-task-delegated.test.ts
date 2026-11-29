// Delegated (qca) admission: no coding workspace, a frozen delegate, read-only
// authority — the shape QcaTaskExecutor expects to find in the store.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { initialAttemptId, permissionSnapshotId } from "../src/coding/task-attempt-model.ts";
import { CodingTaskService, codingTaskIdForInbox } from "../src/coding/task-service.ts";
import { codingTaskGenerationMeta } from "../src/coding/notification-service.ts";
import type { AgentDefinition, ConversationInstallation } from "../src/domain.ts";
import type { CodingTaskDelegate, CodingTaskRecord } from "../src/coding/task-model.ts";
import { codingTaskResultActor } from "../src/coding/task-context.ts";
import { withFeatures } from "../src/config/features.ts";
import { CodingTaskScheduler } from "../src/coding/task-scheduler.ts";
import { CodingTaskExecutorRouter } from "../src/coding/executor-router.ts";
import {
  QcaTaskExecutor,
  type QcaSessionClientPort,
} from "../src/qca/qca-task-executor.ts";
import type {
  QcaSessionEvent,
  QcaTurnEndEventType,
} from "../src/qca/wire.ts";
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
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-delegated-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  registries.push(registry);
  managers.push(workspaces);
  const facade = registry.createAgent({
    displayName: "Facade",
    instructions: "Delegate remote questions.",
    modelId: "fixture:model",
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: 5,
      maxTaskRuntimeSeconds: 600,
      maxChildRuntimeSeconds: 180,
      maxToolCallsPerTask: 200,
    },
  });
  const remote = registry.createAgent({
    displayName: "远端专家",
    instructions: "Remote QCA expert.",
    modelId: "fixture:model",
    kind: "qca",
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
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
  // Deliberately no coding workspace: a delegated task carries no repository.
  const installation = registry.bindGroup("c1", conversationId, facade.agentId, null);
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
    text: `请远端专家总结 ${conversationId} 的现状`,
    occurredAt: 10,
    receivedAt: 11,
  });
  const delegate: CodingTaskDelegate = {
    agentId: remote.agentId,
    displayName: remote.displayName,
    agentRevision: remote.revision,
    qcaAgentId: remote.qcaAgentId,
    qcaAgentVersion: 5,
    qcaEnvironmentId: remote.qcaEnvironmentId,
    qcaSessionId: "",
  };
  return {
    registry,
    workspaces,
    facade,
    installation,
    inbox: registry.getInbox(accepted.inboxId)!,
    delegate,
  };
}

test("admits a delegated task with no workspace and a frozen delegate", () => {
  const value = fixture("qca-group-a");
  const service = new CodingTaskService(value.registry, value.workspaces);

  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    admittedAt: 100,
  });

  expect(record.executorKind).toBe("qca");
  expect(record.executorIdentity).toBe("qca");
  expect(record.delegate).toEqual(value.delegate);
  expect(record.codingWorkspaceId).toBe("");
  expect(record.codingWorkspaceRevision).toBe(0);
  expect(record.codingWorkspaceRootDigest).toBe("");
  expect(record.authoritySnapshot.requiresWrite).toBe(false);
  expect(record.status).toBe("queued");

  const store = value.workspaces.open(value.installation);
  const logical = store.getLogicalCodingTask(record.taskId);
  expect(logical).not.toBeNull();
  const attempt = store.getCodingTaskAttempt(logical!.latestAttemptId);
  expect(attempt?.executorKind).toBe("qca");
  expect(value.registry.getCodingTaskSchedule(record.taskId)).not.toBeNull();

  const replay = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    admittedAt: 200,
  });
  expect(replay.taskId).toBe(record.taskId);
  expect(replay.admittedAt).toBe(100);
});

test("rolls back a partial delegated admission and admits the same inbox on retry", () => {
  const value = fixture("group-atomic-delegation");
  const service = new CodingTaskService(value.registry, value.workspaces);
  let store = value.workspaces.open(value.installation);
  const db = new Database(store.paths.database);
  const taskId = codingTaskIdForInbox(value.inbox.inboxId);
  const attemptId = initialAttemptId(taskId);
  const snapshotId = permissionSnapshotId(attemptId);
  const input = {
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    sourceForgetEpoch: 3,
    acknowledgement: "已转交远端专家。",
    admittedAt: 20,
  };

  try {
    db.exec(`CREATE TRIGGER fail_admission BEFORE INSERT ON coding_delivery_schedule_outbox
      BEGIN SELECT RAISE(ABORT, 'injected workspace admission failure'); END`);
    expect(() => service.admitDelegated(input)).toThrow("injected workspace admission failure");
    expect(store.getCodingTask(taskId)).toBeNull();
    expect(store.listCodingTaskEvents(taskId)).toEqual([]);
    expect(store.getCodingTaskMessageEffect(taskId, "acceptance")).toBeNull();
    expect(store.getLogicalCodingTask(taskId)).toBeNull();
    expect(store.getCodingTaskAttempt(attemptId)).toBeNull();
    expect(store.getCodingPermissionSnapshot(snapshotId)).toBeNull();
    expect(store.listPendingCodingScheduleIntents()).toEqual([]);
    expect(value.registry.getCodingTaskSchedule(taskId)).toBeNull();
    expect(value.registry.getCodingAttemptSchedule(attemptId)).toBeNull();

    db.exec("DROP TRIGGER fail_admission");
    value.workspaces.close();
    store = value.workspaces.open(value.installation);
    expect(store.getCodingTask(taskId)).toBeNull();
    expect(store.getLogicalCodingTask(taskId)).toBeNull();
    const retry = service.admitDelegated(input);
    expect(retry).toMatchObject({ taskId, delegate: value.delegate, admittedAt: 20 });
    const permission = store.getCodingPermissionSnapshot(snapshotId);
    expect(permission).toMatchObject({ attemptId, accessMode: "read_only", authorizedAt: 20 });
    expect(store.getLogicalCodingTask(taskId)?.latestAttemptId).toBe(attemptId);
    expect(value.registry.getCodingAttemptSchedule(attemptId)).toMatchObject({ status: "queued", availableAt: 20 });
    expect(service.admitDelegated({ ...input, sourceForgetEpoch: 4, admittedAt: 30 })).toEqual(retry);
    expect(store.getCodingTaskSourceForgetEpoch(taskId)).toBe(3);
    expect(store.getCodingTaskBindingEpoch(taskId)).toBe(value.installation.bindingEpoch);
    expect(store.getCodingPermissionSnapshot(snapshotId)).toEqual(permission);
  } finally {
    db.close();
  }
});

test("records the pinned remote authority in the delegated tool catalog digest", () => {
  const base = fixture("qca-group-digest-a");
  const baseRecord = new CodingTaskService(base.registry, base.workspaces).admitDelegated({ sourceForgetEpoch: 0,
    installation: base.installation,
    inbox: base.inbox,
    agent: base.facade,
    delegate: base.delegate,
    admittedAt: 100,
  });

  const same = fixture("qca-group-digest-b");
  const sameRecord = new CodingTaskService(same.registry, same.workspaces).admitDelegated({ sourceForgetEpoch: 0,
    installation: same.installation,
    inbox: same.inbox,
    agent: same.facade,
    delegate: same.delegate,
    admittedAt: 100,
  });

  const bumped = fixture("qca-group-digest-c");
  const bumpedRecord = new CodingTaskService(bumped.registry, bumped.workspaces).admitDelegated({ sourceForgetEpoch: 0,
    installation: bumped.installation,
    inbox: bumped.inbox,
    agent: bumped.facade,
    delegate: { ...bumped.delegate, qcaAgentVersion: 6 },
    admittedAt: 100,
  });

  // VoxLoom cannot enumerate a remote agent's tools, so the pin that decides
  // them is the only honest content for the digest — and it has to move when
  // the pin moves, while staying free of per-installation identifiers.
  expect(sameRecord.authoritySnapshot.toolCatalogDigest)
    .toBe(baseRecord.authoritySnapshot.toolCatalogDigest);
  expect(bumpedRecord.authoritySnapshot.toolCatalogDigest)
    .not.toBe(baseRecord.authoritySnapshot.toolCatalogDigest);
});

test("rejects a bound or unversioned delegate at admission", () => {
  const value = fixture("qca-group-b");
  const service = new CodingTaskService(value.registry, value.workspaces);

  expect(() =>
    service.admitDelegated({ sourceForgetEpoch: 0,
      installation: value.installation,
      inbox: value.inbox,
      agent: value.facade,
      delegate: { ...value.delegate, qcaSessionId: "sess_already_bound" },
      admittedAt: 100,
    })
  ).toThrow(/session/);
  expect(() =>
    service.admitDelegated({ sourceForgetEpoch: 0,
      installation: value.installation,
      inbox: value.inbox,
      agent: value.facade,
      delegate: { ...value.delegate, qcaAgentVersion: 0 },
      admittedAt: 100,
    })
  ).toThrow(/version/);
});

test("refuses a delegated admission whose time, installation, or capability does not hold", () => {
  const value = fixture("qca-group-guards");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const admit = (overrides: {
    installation?: ConversationInstallation;
    agent?: AgentDefinition;
    admittedAt?: number;
  }) => () =>
    service.admitDelegated({ sourceForgetEpoch: 0,
      installation: overrides.installation ?? value.installation,
      inbox: value.inbox,
      agent: overrides.agent ?? value.facade,
      delegate: value.delegate,
      admittedAt: overrides.admittedAt ?? 100,
    });

  expect(admit({ admittedAt: -1 })).toThrow("coding task admission time is invalid");
  expect(admit({ admittedAt: 1.5 })).toThrow("coding task admission time is invalid");

  const mismatch = "coding task admission does not match its installation";
  expect(admit({ installation: { ...value.installation, enabled: false } })).toThrow(mismatch);
  expect(admit({ installation: { ...value.installation, state: "paused" } })).toThrow(mismatch);
  expect(admit({
    installation: {
      ...value.installation,
      agentId: "00000000-0000-4000-8000-0000000000ff",
    },
  })).toThrow(mismatch);

  const capability = "Agent does not grant coding capability";
  expect(admit({ agent: { ...value.facade, enabled: false } })).toThrow(capability);
  withFeatures([], () => expect(admit({ agent: { ...value.facade } })).toThrow(capability));
});

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for the delegated task to finish");
}

function completedTurnClient(
  value: ReturnType<typeof fixture>,
): QcaSessionClientPort {
  let released: (() => void) | null = null;
  const turnGate = new Promise<void>((resolve) => {
    released = resolve;
  });
  return {
    async createSession() {
      return {
        id: "sess_00oavddqqlxq8xzqrxqx",
        status: "running",
        environmentId: value.delegate.qcaEnvironmentId,
        agent: {
          id: value.delegate.qcaAgentId,
          version: value.delegate.qcaAgentVersion,
        },
      };
    },
    async sendUserMessage() {
      released?.();
    },
    async listEvents() {
      return [];
    },
    async cancelSession() {},
    async *streamTurnEvents(): AsyncGenerator<
      QcaSessionEvent,
      QcaTurnEndEventType | undefined
    > {
      await turnGate;
      yield {
        id: "evt_0001",
        type: "agent.message",
        processedAt: "2026-09-04T10:00:00.000Z",
        payload: { content: [{ type: "text", text: "远端答案：链路贯通。" }] },
      };
      yield {
        id: "evt_0002",
        type: "session.status_idle",
        processedAt: "2026-09-04T10:00:01.000Z",
      };
      return "session.status_idle";
    },
  };
}

// A turn that ends in session.error makes QcaTaskExecutor report status
// "failed", which is the path where a completion message has no answer in it.
function failingTurnClient(
  value: ReturnType<typeof fixture>,
): QcaSessionClientPort {
  return {
    ...completedTurnClient(value),
    async *streamTurnEvents(): AsyncGenerator<
      QcaSessionEvent,
      QcaTurnEndEventType | undefined
    > {
      yield {
        id: "evt_0001",
        type: "session.error",
        processedAt: "2026-09-04T10:00:00.000Z",
        payload: { message: "远端沙箱超时" },
      };
      return "session.error";
    },
  };
}

// The complementary case: a turn that ends cleanly but never answers. The
// executor's recovery at src/qca/qca-task-executor.ts:179-184 re-lists events
// when idle lands with an empty answer, so this client returns an empty page
// too — what reaches #outcome is status "completed" with resultText "".
function silentIdleTurnClient(
  value: ReturnType<typeof fixture>,
): QcaSessionClientPort {
  return {
    ...completedTurnClient(value),
    async *streamTurnEvents(): AsyncGenerator<
      QcaSessionEvent,
      QcaTurnEndEventType | undefined
    > {
      yield {
        id: "evt_0001",
        type: "session.status_idle",
        processedAt: "2026-09-04T10:00:00.000Z",
      };
      return "session.status_idle";
    },
  };
}

async function runDelegatedTurn(input: {
  value: ReturnType<typeof fixture>;
  taskId: string;
  client?: QcaSessionClientPort;
}): Promise<void> {
  const client = input.client ?? completedTurnClient(input.value);
  const router = new CodingTaskExecutorRouter({
    runtime: {
      identity: "runtime",
      executor: {
        execute: async () => {
          throw new Error("runtime executor must not run a qca task");
        },
      },
    },
    qca: {
      identity: "qca",
      executor: new QcaTaskExecutor({
        workspaces: input.value.workspaces,
        client,
        pollMs: 5,
      }),
    },
  });
  const scheduler = new CodingTaskScheduler({
    registry: input.value.registry,
    workspaces: input.value.workspaces,
    executor: router,
    workerId: "test-worker",
    leaseMs: 10_000,
    pollMs: 5,
  });
  const store = input.value.workspaces.open(input.value.installation);
  await scheduler.tick();
  await waitUntil(() => {
    const current = store.getCodingTask(input.taskId);
    return current !== null &&
      ["completed", "failed", "cancelled"].includes(current.status);
  });
  await scheduler.stop();
}

test("runs a delegated task end to end through the scheduler", async () => {
  const value = fixture("qca-group-c");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);
  const finished = store.getCodingTask(record.taskId)!;
  expect(finished.status).toBe("completed");
  expect(finished.resultText).toBe("远端答案：链路贯通。");
  expect(finished.delegate!.qcaSessionId).toBe("sess_00oavddqqlxq8xzqrxqx");
});

test("signs both completion families with the delegate", async () => {
  const value = fixture("qca-group-attribution");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });
  expect(record.messageProtocolVersion).toBe(2);

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);

  // Legacy family: materializeCodingTaskCompletionEffects.
  const effects = store.listCodingTaskMessageEffects(record.taskId);
  const legacyGroup = effects.find((effect) => effect.kind === "completion_group");
  expect(legacyGroup?.content).toContain("由 远端专家 执行并回复。");
  // Appending a signature must not move the first line, which
  // tests/coding-task.test.ts:859 pins for the local case.
  expect(legacyGroup?.content.split("\n")[0]).toBe(
    "User qca-group-attribution 发起的编程任务已完成。",
  );
  // A group conversation also gets a legacy direct effect; without this the
  // signature could be dropped from directCompletionContent unnoticed.
  const legacyDirect = effects.find((effect) => effect.kind === "completion_direct");
  expect(legacyDirect?.content).toContain("由 远端专家 执行并回复。");

  // Durable family: persistDurableAttemptOutcome. Whichever of the two lands
  // first wins, so the signature has to be identical in both.
  const attemptId = store.getLogicalCodingTask(record.taskId)!.latestAttemptId;
  const deliveries = store.listCodingTaskDeliveries(attemptId);
  expect(
    deliveries.find((item) => item.kind === "completion_group")?.content,
  ).toContain("由 远端专家 执行并回复。");
  expect(
    deliveries.find((item) => item.kind === "completion_direct")?.content,
  ).toContain("由 远端专家 执行并回复。");
});

test("does not claim the delegate replied when the delegated turn fails", async () => {
  const value = fixture("qca-group-failed");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({
    value,
    taskId: record.taskId,
    client: failingTurnClient(value),
  });

  const store = value.workspaces.open(value.installation);
  const finished = store.getCodingTask(record.taskId)!;
  expect(finished.status).toBe("failed");

  // "由 X 执行并回复。" states that an answer arrived. A failed turn produced
  // none, so appending it would tell the requester the remote agent replied
  // when it did not. Both families have to agree, because whichever lands
  // first is what the channel sends. The emptiness guards keep the loops below
  // from passing by asserting nothing.
  const attemptId = store.getLogicalCodingTask(record.taskId)!.latestAttemptId;
  const deliveries = store.listCodingTaskDeliveries(attemptId);
  expect(deliveries.length).toBeGreaterThan(0);
  for (const delivery of deliveries) {
    expect(delivery.content).not.toContain("执行并回复");
  }

  const effects = store.listCodingTaskMessageEffects(record.taskId);
  expect(effects.length).toBeGreaterThan(0);
  for (const effect of effects) {
    expect(effect.content).not.toContain("执行并回复");
  }
});

test("does not claim the delegate replied when it completed without answering", async () => {
  const value = fixture("qca-group-empty-answer");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({
    value,
    taskId: record.taskId,
    client: silentIdleTurnClient(value),
  });

  const store = value.workspaces.open(value.installation);
  const finished = store.getCodingTask(record.taskId)!;
  // QcaTaskExecutor reports a silent idle turn as "completed", so the
  // failing-turn test above never reaches this path.
  expect(finished.status).toBe("completed");
  expect(finished.resultText).toBe("");

  // Both families are checked because they disagree about this outcome. The
  // durable one runs it through reduceCodingExecutorObservation, which maps an
  // empty resultText to "failed" and so never signs. The legacy record is
  // persisted as "completed" — the emptiness guard at
  // task-execution-coordinator.ts:367-370 covers only "partial" — so keying the
  // signature on status claims a reply over a body that fell back to the
  // requester's own question.
  const attemptId = store.getLogicalCodingTask(record.taskId)!.latestAttemptId;
  const deliveries = store.listCodingTaskDeliveries(attemptId);
  expect(deliveries.length).toBeGreaterThan(0);
  for (const delivery of deliveries) {
    expect(delivery.content).not.toContain("执行并回复");
  }

  const effects = store.listCodingTaskMessageEffects(record.taskId);
  expect(effects.length).toBeGreaterThan(0);
  for (const effect of effects) {
    expect(effect.content).not.toContain("执行并回复");
  }
});

test("puts the remote answer, not the request, in the legacy completion body", async () => {
  const value = fixture("qca-group-answer-body");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);
  const request = "请远端专家总结 qca-group-answer-body 的现状";
  const answer = "远端答案：链路贯通。";

  // The legacy family renders publicProjection.summary, which admission seeds
  // with the sanitized request text. The coordinator only replaces it from
  // outcome.publicSummary, so an executor that reports the answer solely as
  // resultText leaves the group reading its own question back — signed as the
  // delegate's reply. The durable family renders the reduced result instead and
  // already showed the answer, and whichever family is delivered first is what
  // the channel sends.
  const effects = store.listCodingTaskMessageEffects(record.taskId);
  const legacyGroup = effects.find((effect) => effect.kind === "completion_group");
  expect(legacyGroup?.content).toContain(answer);
  expect(legacyGroup?.content).not.toContain(request);

  const legacyDirect = effects.find((effect) => effect.kind === "completion_direct");
  expect(legacyDirect?.content).toContain(answer);
  expect(legacyDirect?.content).not.toContain(request);

  const attemptId = store.getLogicalCodingTask(record.taskId)!.latestAttemptId;
  const deliveries = store.listCodingTaskDeliveries(attemptId);
  expect(
    deliveries.find((item) => item.kind === "completion_group")?.content,
  ).toContain(answer);
  expect(
    deliveries.find((item) => item.kind === "completion_direct")?.content,
  ).toContain(answer);
});

test("appends the delegate to the card footer", async () => {
  const value = fixture("qca-group-card");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);
  const finished = store.getCodingTask(record.taskId)!;
  expect(finished.status).toBe("completed");
  const generationMeta = codingTaskGenerationMeta(finished, "远端答案：链路贯通。");
  expect(generationMeta).toContain("由 远端专家 执行");
});

test("does not sign the card footer when the delegate completed without answering", async () => {
  const value = fixture("qca-card-silent-idle");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({
    value,
    taskId: record.taskId,
    client: silentIdleTurnClient(value),
  });

  const store = value.workspaces.open(value.installation);
  const finished = store.getCodingTask(record.taskId)!;
  expect(finished.status).toBe("completed");
  expect(finished.resultText).toBe("");

  // The card footer is a third user-visible surface keyed on the same record as
  // the two completion families, which already decline to sign an answer-less
  // turn. codingTaskGenerationMeta gates on status and delegate presence only,
  // so without an answered check it attributes a body that fell back to the
  // requester's own question to the remote expert.
  const generationMeta = codingTaskGenerationMeta(finished, "请远端专家核对许可证。");
  expect(generationMeta).not.toContain("由 远端专家 执行");
});

test("retains the delegated result between two facade contexts", async () => {
  const value = fixture("qca-group-chain");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({ sourceForgetEpoch: 0,
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);
  const contexts = store.listRecentCodingContexts(20).map((item) => ({
    key: item.retentionKey ?? "",
    actorId: item.actorId,
    actorDisplayName: item.actorDisplayName,
  }));

  // Three contexts, three writers. retainCodingTaskResultContext owns the
  // coding-result: key and must attribute the answer to the delegate; the
  // accepted and terminal contexts come from retainCodingTaskContext and stay
  // under the facade, which owns the channel the reply arrives on. This asserts
  // attribution rather than order: the run showed terminal and result share a
  // recordedAt, so listRecentCodingContexts tie-breaks them on a random
  // message_id and their relative order is not stable.
  const result = contexts.find((item) =>
    item.key.startsWith(`coding-result:${record.taskId}:`));
  expect(result?.actorId).toBe(value.delegate.agentId);
  expect(result?.actorDisplayName).toBe("远端专家");

  const accepted = contexts.find((item) =>
    item.key === `coding-task:${record.taskId}:accepted`);
  expect(accepted?.actorId).toBe(value.facade.agentId);
  expect(accepted?.actorDisplayName).toBe("Facade");

  const terminal = contexts.find((item) =>
    item.key.startsWith(`coding-task:${record.taskId}:`) &&
    item.key.includes(":terminal:"));
  expect(terminal?.actorId).toBe(value.facade.agentId);
  expect(terminal?.actorDisplayName).toBe("Facade");
});

describe("codingTaskResultActor", () => {
  test("attributes a delegated result to the delegate, not the facade", () => {
    const facadeId = "facade-agent";
    const task = {
      agentId: facadeId,
      agentSnapshot: { displayName: "门面" },
      delegate: {
        agentId: "delegate-agent",
        displayName: "远端专家",
        agentRevision: 1,
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaAgentVersion: 7,
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
        qcaSessionId: "sess_00o8tfake",
      },
    } as unknown as CodingTaskRecord;
    expect(codingTaskResultActor(task)).toEqual({
      actorId: "delegate-agent",
      actorDisplayName: "远端专家",
    });
  });

  test("attributes a local result to the Agent that owns the conversation", () => {
    const task = {
      agentId: "facade-agent",
      agentSnapshot: { displayName: "门面" },
      delegate: null,
    } as unknown as CodingTaskRecord;
    expect(codingTaskResultActor(task)).toEqual({
      actorId: "facade-agent",
      actorDisplayName: "门面",
    });
  });
});
