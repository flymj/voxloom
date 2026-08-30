import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import {
  createCodingTaskResult,
  initialAttemptId,
  permissionSnapshotId,
  resultId,
  taskSpecId,
  type CodingAcceptanceDelivery,
  type CodingAttemptInput,
  type CodingPermissionSnapshot,
  type CodingTaskAttempt,
  type CodingTaskSpec,
  type LogicalCodingTask,
} from "../src/coding/task-attempt-model.ts";
import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function openStore(now = 100) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-v2-"));
  roots.push(root);
  const identity = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  return {
    root,
    identity,
    store: WorkspaceStore.open({
      workspacesDir: join(root, "workspaces"),
      ...identity,
      now: () => now,
    }),
  };
}

function admission(identity: { installationId: string }, taskId = "task-1") {
  const firstAttemptId = initialAttemptId(taskId);
  const permissionWithoutDigest: Omit<CodingPermissionSnapshot, "snapshotDigest"> = {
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
    codingWorkspaceRevision: 2,
    codingWorkspaceRootDigest: "sha256:root",
    toolCatalogDigest: "sha256:tools",
    knowledgeRevisions: [],
    authorizedBy: "actor-1",
    authorizedAt: 100,
    expiresAt: null,
  };
  const permission: CodingPermissionSnapshot = {
    ...permissionWithoutDigest,
    snapshotDigest: canonicalDigest(permissionWithoutDigest),
  };
  const task: LogicalCodingTask = {
    taskId,
    installationId: identity.installationId,
    conversationSessionId: "installation-1:foreground",
    sourceInboxId: `${taskId}:inbox`,
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    actorId: "actor-1",
    actorDisplayName: "User",
    intention: "解释当前架构",
    intentionDigest: "sha256:intention",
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
  const specWithoutDigest = {
    schemaVersion: "voxloom.coding-task-spec.v1" as const,
    taskSpecId: attempt.taskSpecId,
    taskId,
    attemptId: firstAttemptId,
    goal: "解释当前架构",
    constraints: ["只读"],
    acceptanceCriteria: ["给出源码证据"],
    references: [],
    permissionSnapshot: permission,
    workspace: {
      workspaceId: "workspace-code",
      displayName: "VoxLoom",
      rootDigest: "sha256:root",
      worktreeMode: "none" as const,
    },
    requestedOutputs: ["answer", "comments"] as Array<"answer" | "comments">,
  };
  const spec: CodingTaskSpec = {
    ...specWithoutDigest,
    specDigest: canonicalDigest(specWithoutDigest),
  };
  const initialInput: CodingAttemptInput = {
    attemptId: firstAttemptId,
    ordinal: 1,
    kind: "initial",
    waitingPromptId: null,
    sourceInboxId: task.sourceInboxId,
    content: "我想看一下整体架构",
    contentDigest: sha256Text("我想看一下整体架构"),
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

test("admits one immutable task attempt and schedule intent atomically", () => {
  const value = openStore();
  const bundle = admission(value.identity);

  const created = value.store.admitCodingTaskAttempt({
    ...bundle,
    references: [],
    scheduleAvailableAt: 100,
  });
  const replay = value.store.admitCodingTaskAttempt({
    ...bundle,
    references: [],
    scheduleAvailableAt: 100,
  });

  expect(created).toEqual(replay);
  expect(value.store.getLogicalCodingTask(bundle.task.taskId)).toEqual(bundle.task);
  expect(value.store.getCodingTaskAttempt(bundle.attempt.attemptId)).toEqual(
    bundle.attempt,
  );
  expect(value.store.listCodingAttemptInputs(bundle.attempt.attemptId)).toEqual([
    bundle.initialInput,
  ]);
  expect(value.store.getCodingTaskDelivery(bundle.acceptanceDelivery.deliveryId))
    .toEqual(bundle.acceptanceDelivery);
  expect(value.store.listPendingCodingScheduleIntents()).toEqual([{
    attemptId: bundle.attempt.attemptId,
    installationId: value.identity.installationId,
    availableAt: 100,
    state: "pending",
    createdAt: 100,
    updatedAt: 100,
  }]);
  value.store.close();
});

test("publishes a completed result once and never reopens the terminal attempt", () => {
  const value = openStore();
  const bundle = admission(value.identity);
  value.store.admitCodingTaskAttempt({
    ...bundle,
    references: [],
    scheduleAvailableAt: 100,
  });
  const running = value.store.transitionCodingTaskAttempt({
    attemptId: bundle.attempt.attemptId,
    expectedRevision: 1,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 110,
  });
  const result = createCodingTaskResult({
    resultId: resultId(bundle.attempt.attemptId),
    attemptId: bundle.attempt.attemptId,
    draft: {
      quality: "with_gaps",
      summary: "找到了主流程",
      facts: ["主 Agent 负责记忆"],
      evidence: [],
      artifacts: [],
      gaps: ["缺少一个边界测试"],
    },
    createdAt: 120,
  });

  const completed = value.store.publishCodingAttemptResult({
    attemptId: running.attemptId,
    expectedRevision: running.revision,
    result,
    deliveries: [],
    endedAt: 120,
  });

  expect(completed.status).toBe("completed");
  expect(completed.resultId).toBe(result.resultId);
  expect(value.store.getCodingTaskResult(result.resultId)).toEqual(result);
  expect(() => value.store.transitionCodingTaskAttempt({
    attemptId: completed.attemptId,
    expectedRevision: completed.revision,
    expectedStatus: "completed",
    nextStatus: "queued",
    updatedAt: 130,
  })).toThrow("terminal coding task attempt is immutable");
  value.store.close();
});

test("rejects a task specification whose frozen content no longer matches its digest", () => {
  const value = openStore();
  const bundle = admission(value.identity);

  expect(() => value.store.admitCodingTaskAttempt({
    ...bundle,
    spec: { ...bundle.spec, goal: "被篡改的目标" },
    references: [],
    scheduleAvailableAt: 100,
  })).toThrow("coding task specification digest mismatch");
  expect(value.store.count("coding_tasks_v2")).toBe(0);
  value.store.close();
});

test("backfills legacy partial rows without preserving partial as lifecycle", () => {
  const value = openStore();
  const store = value.store;
  for (const [index, status, resultText, errorText] of [
    [1, "partial", "有用但证据不足的分析", "missing source evidence"],
    [2, "partial", "", "completion rejected"],
    [3, "completed", "完整答案", ""],
    [4, "waiting", "请选择目标分支", ""],
  ] as const) {
    const persistedStatus = status === "partial"
      ? (resultText === "" ? "failed" : "completed")
      : status;
    store.createCodingTask(legacyTask(
      value.identity.installationId,
      `legacy-${index}`,
      persistedStatus,
      resultText,
      errorText,
    ));
  }
  const databasePath = store.paths.database;
  store.close();
  const raw = new Database(databasePath, { strict: true });
  for (const table of [
    "coding_delivery_schedule_outbox",
    "coding_attempt_schedule_outbox",
    "coding_waiting_prompts",
    "coding_task_deliveries",
    "coding_task_results",
    "coding_execution_runs",
    "coding_attempt_inputs",
    "coding_task_references",
    "coding_task_specs",
    "coding_permission_snapshots",
    "coding_task_attempts",
    "coding_tasks_v2",
  ]) {
    raw.query(`DELETE FROM ${table}`).run();
  }
  raw.exec("PRAGMA ignore_check_constraints=ON");
  for (const taskId of ["legacy-1", "legacy-2"]) {
    const projection = JSON.parse((raw.query(
      "SELECT public_projection_json FROM coding_tasks WHERE task_id=?",
    ).get(taskId) as { public_projection_json: string }).public_projection_json) as
      Record<string, unknown>;
    raw.query(
      `UPDATE coding_tasks SET status='partial',public_projection_json=?
       WHERE task_id=?`,
    ).run(JSON.stringify({ ...projection, status: "partial", resumable: true }), taskId);
  }
  raw.exec("PRAGMA ignore_check_constraints=OFF");
  raw.query("UPDATE workspace_meta SET schema_version=10 WHERE singleton=1").run();
  raw.close();

  const reopened = WorkspaceStore.open({
    workspacesDir: join(value.root, "workspaces"),
    ...value.identity,
    now: () => 200,
  });
  const usable = reopened.getCodingTaskAttempt(initialAttemptId("legacy-1"))!;
  const empty = reopened.getCodingTaskAttempt(initialAttemptId("legacy-2"))!;
  const complete = reopened.getCodingTaskAttempt(initialAttemptId("legacy-3"))!;
  const waiting = reopened.getCodingTaskAttempt(initialAttemptId("legacy-4"))!;

  expect(usable.status).toBe("completed");
  expect(reopened.getCodingTaskResult(usable.resultId!)?.quality).toBe("with_gaps");
  expect(reopened.getCodingTask("legacy-1")?.publicProjection).not.toHaveProperty(
    "migrationQuality",
  );
  expect(empty.status).toBe("failed");
  expect(empty.resultId).toBeNull();
  expect(complete.status).toBe("completed");
  expect(reopened.getCodingTaskResult(complete.resultId!)?.quality).toBe("complete");
  expect(waiting.status).toBe("waiting_user");
  expect(waiting.waitingPromptId).not.toBeNull();
  expect(reopened.count("coding_task_attempts")).toBe(4);
  const schema = new Database(reopened.paths.database, { strict: true });
  const legacyTaskSql = schema.query(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='coding_tasks'",
  ).get() as { sql: string };
  expect(legacyTaskSql.sql).not.toContain("'partial'");
  expect(reopened.identity().schemaVersion).toBe(14);
  schema.close();
  reopened.close();
});

test("upgrades the v11 delivery shape and terminal constraint without losing delivery outbox rows", () => {
  const value = openStore();
  const bundle = admission(value.identity, "task-v13-delivery");
  value.store.admitCodingTaskAttempt({
    ...bundle,
    references: [],
    scheduleAvailableAt: 100,
  });
  const databasePath = value.store.paths.database;
  value.store.close();

  const raw = new Database(databasePath, { strict: true });
  raw.exec(`
    PRAGMA foreign_keys=OFF;
    ALTER TABLE coding_delivery_schedule_outbox RENAME TO coding_delivery_schedule_outbox_v11;
    ALTER TABLE coding_task_deliveries RENAME TO coding_task_deliveries_v11;
    CREATE TABLE coding_task_deliveries(
      delivery_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      result_id TEXT,
      terminal_status TEXT CHECK(terminal_status IN ('completed','failed','cancelled')),
      kind TEXT NOT NULL CHECK(kind IN ('acceptance','completion_group','completion_direct')),
      state TEXT NOT NULL CHECK(state IN ('pending','delivering','retry','delivered','dead_letter')),
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      provider_receipt TEXT NOT NULL,
      attempt_count INTEGER NOT NULL,
      last_error TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK(
        (kind='acceptance' AND result_id IS NULL AND terminal_status IS NULL)
        OR (kind!='acceptance' AND terminal_status IS NOT NULL)
      )
    );
    INSERT INTO coding_task_deliveries(
      delivery_id,attempt_id,result_id,terminal_status,kind,state,content,
      content_digest,provider_receipt,attempt_count,last_error,revision,
      created_at,updated_at
    ) SELECT
      delivery_id,attempt_id,result_id,terminal_status,kind,state,content,
      content_digest,provider_receipt,attempt_count,last_error,revision,
      created_at,updated_at
    FROM coding_task_deliveries_v11;
    CREATE TABLE coding_delivery_schedule_outbox(
      delivery_id TEXT PRIMARY KEY REFERENCES coding_task_deliveries(delivery_id),
      attempt_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      available_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','materialized')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO coding_delivery_schedule_outbox SELECT * FROM coding_delivery_schedule_outbox_v11;
    DROP TABLE coding_delivery_schedule_outbox_v11;
    DROP TABLE coding_task_deliveries_v11;
    PRAGMA foreign_keys=ON;
  `);
  raw.query("UPDATE workspace_meta SET schema_version=11 WHERE singleton=1").run();
  raw.close();

  const reopened = WorkspaceStore.open({
    workspacesDir: join(value.root, "workspaces"),
    ...value.identity,
    now: () => 200,
  });
  expect(reopened.identity().schemaVersion).toBe(14);
  expect(reopened.getCodingTaskDelivery(bundle.acceptanceDelivery.deliveryId))
    .toEqual(bundle.acceptanceDelivery);
  expect(reopened.listPendingCodingDeliveryScheduleIntents()).toEqual([{
    deliveryId: bundle.acceptanceDelivery.deliveryId,
    attemptId: bundle.attempt.attemptId,
    installationId: value.identity.installationId,
    availableAt: 100,
    state: "pending",
    createdAt: 100,
    updatedAt: 100,
  }]);
  const schema = new Database(reopened.paths.database, { strict: true });
  const deliverySql = schema.query(
    "SELECT sql FROM sqlite_schema WHERE type='table' AND name='coding_task_deliveries'",
  ).get() as { sql: string };
  expect(deliverySql.sql).toContain("'waiting_user'");
  expect(schema.query(
    `SELECT stage,channel,target_conversation_id,source_transport_message_id,
            provider_idempotency_key,presentation_json,provider_message_id
       FROM coding_task_deliveries WHERE delivery_id=?`,
  ).get(bundle.acceptanceDelivery.deliveryId)).toEqual({
    stage: "acceptance",
    channel: "",
    target_conversation_id: "",
    source_transport_message_id: "",
    provider_idempotency_key: `legacy:${bundle.acceptanceDelivery.deliveryId}`,
    presentation_json: "{}",
    provider_message_id: "",
  });
  schema.close();
  reopened.close();
});

function legacyTask(
  installationId: string,
  taskId: string,
  status: CodingTaskRecord["status"] | "partial",
  resultText: string,
  errorText: string,
): CodingTaskRecord {
  const now = 10;
  return {
    taskId,
    installationId,
    sourceInboxId: `${taskId}:inbox`,
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    actorId: "actor-1",
    actorDisplayName: "User",
    request: `request for ${taskId}`,
    requestDigest: `sha256:${taskId}`,
    agentId: "agent-1",
    agentRevision: 1,
    agentSnapshot: {
      displayName: "Agent",
      instructions: "Help",
      modelId: "model-1",
      capabilityPacks: ["coding"],
      codingExecutionMode: "background",
      limits: {
        maxConcurrentTasks: null,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: null,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: null,
      },
    },
    agentSnapshotDigest: `sha256:${taskId}:agent`,
    codingWorkspaceId: "workspace-code",
    codingWorkspaceRevision: 1,
    codingWorkspaceRootDigest: "sha256:root",
    authoritySnapshot: {
      capabilities: ["coding"],
      requiresWrite: false,
      limits: {
        maxConcurrentTasks: null,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: null,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: null,
      },
      toolCatalogDigest: "sha256:tools",
      knowledgeRevisions: [],
    },
    executionMode: "background",
    taskBrief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: `intention ${taskId}`,
      steps: ["inspect"],
      deliverables: [],
      source: "fallback",
    },
    taskBriefDigest: `sha256:${taskId}:brief`,
    messageProtocolVersion: 2,
    completionDelivery: "proactive_required",
    status,
    executorKind: "aerie",
    executorIdentity: "aerie:test",
    attemptCount: 0,
    revision: 1,
    runtimeSessionId: `session:${taskId}`,
    parentRuntimeRunId: `run:${taskId}`,
    resumeId: status === "waiting" ? `run:${taskId}` : "",
    childRuntimeRunIds: [],
    integrationState: "completed",
    resultText,
    errorText,
    notificationState: "pending",
    publicProjection: {
      schemaVersion: "voxloom.coding-public-projection.v1",
      intention: `intention ${taskId}`,
      status,
      summary: resultText,
      resumable: status === "waiting" || status === "partial",
    },
    publicProjectionDigest: `sha256:${taskId}:projection`,
    admittedAt: now,
    startedAt: now,
    completedAt: status === "completed" ? now + 1 : null,
    updatedAt: now,
  } as CodingTaskRecord;
}
