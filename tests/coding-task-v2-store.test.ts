import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import {
  attemptId,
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

function admission(identity: { installationId: string }, taskId = "task-1", continuesAttemptId: string | null = null) {
  const attemptNumber = continuesAttemptId === null ? 1 : 2;
  const currentAttemptId = attemptId(taskId, attemptNumber);
  const permissionWithoutDigest: Omit<CodingPermissionSnapshot, "snapshotDigest"> = {
    permissionSnapshotId: permissionSnapshotId(currentAttemptId),
    attemptId: currentAttemptId,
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
    latestAttemptId: currentAttemptId,
    createdAt: 100,
    closedAt: null,
  };
  const attempt: CodingTaskAttempt = {
    attemptId: currentAttemptId,
    taskId,
    attemptNumber,
    continuesAttemptId,
    status: "queued",
    taskSpecId: taskSpecId(currentAttemptId),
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
    attemptId: currentAttemptId,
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
    attemptId: currentAttemptId,
    ordinal: 1,
    kind: "initial",
    waitingPromptId: null,
    sourceInboxId: task.sourceInboxId,
    content: "我想看一下整体架构",
    contentDigest: sha256Text("我想看一下整体架构"),
    createdAt: 100,
  };
  const acceptanceDelivery: CodingAcceptanceDelivery = {
    deliveryId: `${currentAttemptId}:delivery:acceptance`,
    attemptId: currentAttemptId,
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

test("first and continuation admission preserve their schedule timestamps and acceptance rows", () => {
  const { store, identity } = openStore();
  const first = admission(identity);
  const firstInput = { ...first, references: [], scheduleAvailableAt: 125 };
  expect(store.admitCodingTaskAttempt(firstInput)).toEqual(store.admitCodingTaskAttempt(firstInput));
  const cancelled = store.transitionCodingTaskAttempt({
    attemptId: first.attempt.attemptId,
    expectedRevision: first.attempt.revision,
    expectedStatus: "queued",
    nextStatus: "cancelled",
    updatedAt: 150,
  });
  const next = admission(identity, first.task.taskId, first.attempt.attemptId);
  const acceptanceDelivery = { ...next.acceptanceDelivery, createdAt: 160, updatedAt: 170 };
  const continued = store.admitCodingTaskContinuation({
    ...next,
    acceptanceDelivery,
    taskId: first.task.taskId,
    predecessorAttemptId: cancelled.attemptId,
    expectedPredecessorRevision: cancelled.revision,
    references: [],
    scheduleAvailableAt: 190,
  });

  expect(continued.task.latestAttemptId).toBe(next.attempt.attemptId);
  expect(store.getCodingTaskSpec(next.spec.taskSpecId)).toEqual(next.spec);
  expect(store.getCodingPermissionSnapshot(next.permission.permissionSnapshotId)).toEqual(next.permission);
  expect(store.listCodingAttemptInputs(next.attempt.attemptId)).toEqual([next.initialInput]);
  expect(store.getCodingTaskDelivery(acceptanceDelivery.deliveryId)).toEqual(acceptanceDelivery);
  expect(store.listPendingCodingScheduleIntents()).toEqual([
    { attemptId: first.attempt.attemptId, installationId: identity.installationId, availableAt: 125,
      state: "pending", createdAt: 100, updatedAt: 100 },
    { attemptId: next.attempt.attemptId, installationId: identity.installationId, availableAt: 190,
      state: "pending", createdAt: 190, updatedAt: 190 },
  ]);
  expect(store.listPendingCodingDeliveryScheduleIntents().map(row => [row.attemptId, row.availableAt, row.createdAt, row.updatedAt])).toEqual([
    [first.attempt.attemptId, 100, 100, 100],
    [next.attempt.attemptId, 170, 160, 170],
  ]);
  store.close();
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

test("rejects a V2 permission snapshot with duplicate repository members", () => {
  const value = openStore();
  const bundle = admission(value.identity);
  const { snapshotDigest: _oldPermissionDigest, ...legacyPermission } = bundle.permission;
  const permissionBase: Omit<CodingPermissionSnapshot, "snapshotDigest"> = {
    ...legacyPermission,
    schemaVersion: "voxloom.coding-permission-snapshot.v2",
    repositoryScope: {
      defaultRepositoryId: "workspace-code",
      repositories: [
        {
          bindingId: "binding-a",
          bindingRevision: 1,
          codingWorkspaceId: "workspace-code",
          codingWorkspaceRevision: 2,
          rootDigest: "sha256:root",
          accessMode: "read_only",
        },
        {
          bindingId: "binding-b",
          bindingRevision: 1,
          codingWorkspaceId: "workspace-code",
          codingWorkspaceRevision: 2,
          rootDigest: "sha256:root",
          accessMode: "read_only",
        },
      ],
    },
  };
  const permission: CodingPermissionSnapshot = {
    ...permissionBase,
    snapshotDigest: canonicalDigest(permissionBase),
  };
  const { specDigest: _oldSpecDigest, ...legacySpec } = bundle.spec;
  const specBase: Omit<CodingTaskSpec, "specDigest"> = {
    ...legacySpec,
    schemaVersion: "voxloom.coding-task-spec.v2",
    permissionSnapshot: permission,
  };
  const spec: CodingTaskSpec = {
    ...specBase,
    specDigest: canonicalDigest(specBase),
  };

  expect(() => value.store.admitCodingTaskAttempt({
    ...bundle,
    permission,
    spec,
    references: [],
    scheduleAvailableAt: 100,
  })).toThrow(/duplicate repositories/u);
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
  expect(reopened.identity().schemaVersion).toBe(32); // current workspace version (Codex fix D1)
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
  expect(reopened.identity().schemaVersion).toBe(32); // current workspace version (Codex fix D1)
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

test("persists a frozen qca delegate and reads null for local tasks", () => {
  const value = openStore();

  const created = value.store.createCodingTask(
    qcaTask(value.identity.installationId, "qca-1"),
  );

  expect(created.executorKind).toBe("qca");
  expect(created.delegate).toEqual(qcaDelegate());
  expect(value.store.getCodingTask("qca-1")!.delegate).toEqual(qcaDelegate());
  expect(value.store.createCodingTask(
    legacyTask(value.identity.installationId, "local-1", "queued", "", ""),
  ).delegate).toBeNull();
  expect(() => value.store.createCodingTask({
    ...qcaTask(value.identity.installationId, "qca-1"),
    delegate: { ...qcaDelegate(), qcaAgentVersion: 6 },
  })).toThrow("replay");
  value.store.close();
});

test("accepts only the session-binding delegate patch", () => {
  const value = openStore();
  const task = value.store.createCodingTask(
    qcaTask(value.identity.installationId, "qca-2"),
  );
  const start = {
    taskId: task.taskId,
    expectedRevision: 1,
    expectedStatus: "queued" as const,
    nextStatus: "running" as const,
    updatedAt: 110,
    eventType: "started",
    detail: {},
  };

  expect(() => value.store.transitionCodingTask({
    ...start,
    patch: {
      delegate: { ...qcaDelegate(), qcaAgentVersion: 6, qcaSessionId: "sess_01x" },
    },
  })).toThrow("delegate");
  expect(() => value.store.transitionCodingTask({
    ...start,
    patch: { delegate: { ...qcaDelegate(), qcaSessionId: "not-a-session" } },
  })).toThrow("delegate");

  const running = value.store.transitionCodingTask({
    ...start,
    patch: {
      delegate: { ...qcaDelegate(), qcaSessionId: "sess_A-b_0" },
      startedAt: 110,
    },
  });
  expect(running.delegate).toEqual({ ...qcaDelegate(), qcaSessionId: "sess_A-b_0" });

  expect(() => value.store.transitionCodingTask({
    ...start,
    expectedRevision: 2,
    expectedStatus: "running",
    nextStatus: "waiting",
    patch: { delegate: { ...qcaDelegate(), qcaSessionId: "sess_02y" } },
  })).toThrow("delegate");
  const waiting = value.store.transitionCodingTask({
    ...start,
    expectedRevision: 2,
    expectedStatus: "running",
    nextStatus: "waiting",
    updatedAt: 120,
    eventType: "waiting",
  });
  expect(waiting.delegate).toEqual({ ...qcaDelegate(), qcaSessionId: "sess_A-b_0" });

  value.store.createCodingTask(
    legacyTask(value.identity.installationId, "local-2", "queued", "", ""),
  );
  expect(() => value.store.transitionCodingTask({
    ...start,
    taskId: "local-2",
    patch: { delegate: { ...qcaDelegate(), qcaSessionId: "sess_01x" } },
  })).toThrow("delegate");
  value.store.close();
});

test("migrates a v16 workspace to admit qca executors and the delegate column", () => {
  const value = openStore();
  const bundle = admission(value.identity, "task-mig");
  value.store.admitCodingTaskAttempt({
    ...bundle,
    references: [],
    scheduleAvailableAt: 100,
  });
  const legacy = value.store.createCodingTask(legacyTask(
    value.identity.installationId,
    "legacy-mig",
    "completed",
    "done",
    "",
  ));
  const databasePath = value.store.paths.database;
  value.store.close();

  const raw = new Database(databasePath, { strict: true });
  raw.exec(`
    CREATE TABLE coding_tasks_v16_fixture(
      task_id TEXT PRIMARY KEY,
      installation_id TEXT NOT NULL,
      source_inbox_id TEXT NOT NULL UNIQUE,
      connection_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('group','direct')),
      actor_id TEXT NOT NULL,
      actor_display_name TEXT NOT NULL,
      request TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_revision INTEGER NOT NULL,
      agent_snapshot_json TEXT NOT NULL,
      agent_snapshot_digest TEXT NOT NULL,
      coding_workspace_id TEXT NOT NULL,
      coding_workspace_revision INTEGER NOT NULL,
      coding_workspace_root_digest TEXT NOT NULL,
      authority_snapshot_json TEXT NOT NULL,
      execution_mode TEXT NOT NULL DEFAULT 'background' CHECK(execution_mode IN (
        'background','foreground'
      )),
      task_brief_json TEXT NOT NULL DEFAULT '{}',
      task_brief_digest TEXT NOT NULL DEFAULT '',
      message_protocol_version INTEGER NOT NULL DEFAULT 1 CHECK(
        message_protocol_version IN (1,2)
      ),
      completion_delivery TEXT NOT NULL DEFAULT 'proactive_required' CHECK(
        completion_delivery IN (
          'source_stream_pending','source_stream_delivered','proactive_required'
        )
      ),
      status TEXT NOT NULL CHECK(status IN (
        'queued','running','cancelling','waiting',
        'completed','failed','cancelled'
      )),
      executor_kind TEXT NOT NULL DEFAULT 'runtime' CHECK(executor_kind IN (
        'runtime','aerie'
      )),
      executor_identity TEXT NOT NULL DEFAULT '',
      attempt_count INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      runtime_session_id TEXT NOT NULL,
      parent_runtime_run_id TEXT NOT NULL,
      resume_id TEXT NOT NULL DEFAULT '',
      child_runtime_run_ids_json TEXT NOT NULL,
      integration_state TEXT NOT NULL CHECK(integration_state IN (
        'pending','integrating','completed','conflict'
      )),
      result_text TEXT NOT NULL,
      error_text TEXT NOT NULL,
      notification_state TEXT NOT NULL CHECK(notification_state IN (
        'pending','delivering','delivered','failed'
      )),
      public_projection_json TEXT NOT NULL DEFAULT '{}',
      public_projection_digest TEXT NOT NULL DEFAULT '',
      admitted_at INTEGER NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO coding_tasks_v16_fixture(${V16_CODING_TASK_COLUMNS})
      SELECT ${V16_CODING_TASK_COLUMNS} FROM coding_tasks;
    DROP TABLE coding_tasks;
    ALTER TABLE coding_tasks_v16_fixture RENAME TO coding_tasks;

    CREATE TABLE coding_task_attempts_v16_fixture(
      attempt_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES coding_tasks_v2(task_id),
      attempt_number INTEGER NOT NULL CHECK(attempt_number > 0),
      continues_attempt_id TEXT,
      status TEXT NOT NULL CHECK(status IN (
        'queued','running','waiting_user','completed','failed','cancelled'
      )),
      task_spec_id TEXT NOT NULL UNIQUE,
      permission_snapshot_id TEXT NOT NULL UNIQUE,
      executor_kind TEXT NOT NULL CHECK(executor_kind IN ('runtime','aerie')),
      executor_identity TEXT NOT NULL,
      current_run_id TEXT,
      result_id TEXT,
      waiting_prompt_id TEXT,
      revision INTEGER NOT NULL,
      queued_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER,
      updated_at INTEGER NOT NULL,
      UNIQUE(task_id,attempt_number)
    );
    INSERT INTO coding_task_attempts_v16_fixture(${V16_CODING_ATTEMPT_COLUMNS})
      SELECT ${V16_CODING_ATTEMPT_COLUMNS} FROM coding_task_attempts;
    DROP TABLE coding_task_attempts;
    ALTER TABLE coding_task_attempts_v16_fixture RENAME TO coding_task_attempts;
  `);
  raw.query("UPDATE workspace_meta SET schema_version=16 WHERE singleton=1").run();
  raw.close();

  const reopened = WorkspaceStore.open({
    workspacesDir: join(value.root, "workspaces"),
    ...value.identity,
    now: () => 200,
  });
  expect(reopened.identity().schemaVersion).toBe(32); // current workspace version (Codex fix D1)
  expect(reopened.getCodingTask("legacy-mig")).toEqual({ ...legacy, delegate: null });
  expect(reopened.listCodingTaskEvents("legacy-mig")).toHaveLength(1);
  expect(reopened.getCodingTaskAttempt(bundle.attempt.attemptId)).toEqual(
    bundle.attempt,
  );
  expect(reopened.getCodingTaskDelivery(bundle.acceptanceDelivery.deliveryId))
    .toEqual(bundle.acceptanceDelivery);
  expect(reopened.listPendingCodingScheduleIntents()).toMatchObject([
    { attemptId: bundle.attempt.attemptId, state: "pending" },
  ]);

  const qca = reopened.createCodingTask(
    qcaTask(value.identity.installationId, "qca-post"),
  );
  expect(qca.delegate).toEqual(qcaDelegate());
  const qcaBundle = admission(value.identity, "task-qca-attempt");
  qcaBundle.attempt.executorKind = "qca";
  qcaBundle.attempt.executorIdentity = "qca";
  reopened.admitCodingTaskAttempt({
    ...qcaBundle,
    references: [],
    scheduleAvailableAt: 210,
  });
  expect(reopened.getCodingTaskAttempt(qcaBundle.attempt.attemptId))
    .toMatchObject({ executorKind: "qca", executorIdentity: "qca" });

  const schema = new Database(reopened.paths.database, { strict: true });
  for (const name of ["coding_tasks", "coding_task_attempts"]) {
    const sql = (schema.query(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
    ).get(name) as { sql: string }).sql;
    expect(sql).toContain("'qca'");
  }
  expect((schema.query(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='coding_tasks'",
  ).get() as { sql: string }).sql).toContain("delegate_json");
  schema.close();
  reopened.close();
});

test("an older Agent snapshot reads back with safe defaults", () => {
  const value = openStore();
  const taskId = "task-pre-disclosure";
  value.store.createCodingTask(legacyTask(
    value.identity.installationId,
    taskId,
    "queued",
    "",
    "",
  ));
  const databasePath = value.store.paths.database;
  value.store.close();

  // The row is what an older build wrote: no disclosure key (R11: execution mode is a task field, not an Agent one).
  // Nothing migrates the JSON itself, so the reader is the only place the record
  // type's promise can be kept.
  const raw = new Database(databasePath, { strict: true });
  const snapshot = JSON.parse((raw.query(
    "SELECT agent_snapshot_json FROM coding_tasks WHERE task_id=?",
  ).get(taskId) as { agent_snapshot_json: string }).agent_snapshot_json) as
    Record<string, unknown>;
  delete snapshot.discloseCodePaths;
  delete snapshot.codingExecutionMode;
  delete snapshot.thinkingEffort;
  raw.query("UPDATE coding_tasks SET agent_snapshot_json=? WHERE task_id=?")
    .run(JSON.stringify(snapshot), taskId);
  raw.close();

  const reopened = WorkspaceStore.open({
    workspacesDir: join(value.root, "workspaces"),
    ...value.identity,
    now: () => 200,
  });
  const restored = reopened.getCodingTask(taskId)!.agentSnapshot;
  expect(restored.discloseCodePaths).toBe(false);
  expect(restored).not.toHaveProperty("codingExecutionMode");
  expect(restored.thinkingEffort).toBeNull();
  reopened.close();
});

const V16_CODING_TASK_COLUMNS = [
  "task_id", "installation_id", "source_inbox_id", "connection_id",
  "conversation_id", "conversation_kind", "actor_id", "actor_display_name",
  "request", "request_digest", "agent_id", "agent_revision",
  "agent_snapshot_json", "agent_snapshot_digest", "coding_workspace_id",
  "coding_workspace_revision", "coding_workspace_root_digest",
  "authority_snapshot_json", "execution_mode", "task_brief_json",
  "task_brief_digest", "message_protocol_version", "completion_delivery",
  "status", "executor_kind", "executor_identity", "attempt_count", "revision",
  "runtime_session_id", "parent_runtime_run_id", "resume_id",
  "child_runtime_run_ids_json", "integration_state", "result_text",
  "error_text", "notification_state", "public_projection_json",
  "public_projection_digest", "admitted_at", "started_at", "completed_at",
  "updated_at",
].join(",");

const V16_CODING_ATTEMPT_COLUMNS = [
  "attempt_id", "task_id", "attempt_number", "continues_attempt_id", "status",
  "task_spec_id", "permission_snapshot_id", "executor_kind",
  "executor_identity", "current_run_id", "result_id", "waiting_prompt_id",
  "revision", "queued_at", "started_at", "ended_at", "updated_at",
].join(",");

function qcaDelegate() {
  return {
    agentId: "00000000-0000-4000-8000-000000000042",
    displayName: "远端专家",
    agentRevision: 3,
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaAgentVersion: 5,
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    qcaSessionId: "",
  };
}

function qcaTask(installationId: string, taskId: string): CodingTaskRecord {
  return {
    ...legacyTask(installationId, taskId, "queued", "", ""),
    executorKind: "qca",
    executorIdentity: "qca",
    codingWorkspaceId: "",
    codingWorkspaceRevision: 0,
    codingWorkspaceRootDigest: "",
    runtimeSessionId: "",
    parentRuntimeRunId: "",
    integrationState: "pending",
    startedAt: null,
    delegate: qcaDelegate(),
  };
}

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
      thinkingEffort: null,
      limits: {
        maxConcurrentTasks: null,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: null,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: null,
      },
      discloseCodePaths: false,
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
    delegate: null,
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
