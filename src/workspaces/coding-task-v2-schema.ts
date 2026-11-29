import type { Database } from "bun:sqlite";

import {
  createCodingTaskResult,
  initialAttemptId,
  permissionSnapshotId,
  resultId,
  taskSpecId,
  type CodingAttemptStatus,
  type CodingPermissionSnapshot,
  type CodingTaskSpec,
} from "../coding/task-attempt-model.ts";
import { canonicalDigest, sha256Text } from "../coding/canonical-digest.ts";

const WAITING_PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

interface LegacyCodingTaskRow {
  task_id: string;
  installation_id: string;
  source_inbox_id: string;
  connection_id: string;
  conversation_id: string;
  conversation_kind: "group" | "direct";
  actor_id: string;
  actor_display_name: string;
  request: string;
  request_digest: string;
  agent_id: string;
  agent_revision: number;
  agent_snapshot_json: string;
  coding_workspace_id: string;
  coding_workspace_revision: number;
  coding_workspace_root_digest: string;
  authority_snapshot_json: string;
  execution_mode: "background" | "foreground";
  task_brief_json: string;
  task_brief_digest: string;
  status: string;
  executor_kind: "runtime" | "aerie" | "qca";
  executor_identity: string;
  runtime_session_id: string;
  parent_runtime_run_id: string;
  resume_id: string;
  result_text: string;
  error_text: string;
  public_projection_json: string;
  admitted_at: number;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
}

export function ensureCodingTaskV2Schema(
  database: Database,
  installationId: string,
  now: number,
): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coding_tasks_v2(
      task_id TEXT PRIMARY KEY,
      installation_id TEXT NOT NULL,
      conversation_session_id TEXT NOT NULL,
      source_inbox_id TEXT NOT NULL UNIQUE,
      connection_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('group','direct')),
      actor_id TEXT NOT NULL,
      actor_display_name TEXT NOT NULL,
      intention TEXT NOT NULL,
      intention_digest TEXT NOT NULL,
      coding_workspace_id TEXT NOT NULL,
      execution_mode TEXT NOT NULL CHECK(execution_mode IN ('background','foreground')),
      protocol_version INTEGER NOT NULL DEFAULT 2,
      source_transport_message_id TEXT NOT NULL DEFAULT '',
      source_message_digest TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('open','closed')),
      latest_attempt_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_coding_tasks_v2_session
      ON coding_tasks_v2(conversation_session_id,created_at,task_id);

    CREATE TABLE IF NOT EXISTS coding_task_attempts(
      attempt_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES coding_tasks_v2(task_id),
      attempt_number INTEGER NOT NULL CHECK(attempt_number > 0),
      continues_attempt_id TEXT,
      status TEXT NOT NULL CHECK(status IN (
        'queued','running','waiting_user','completed','failed','cancelled'
      )),
      task_spec_id TEXT NOT NULL UNIQUE,
      permission_snapshot_id TEXT NOT NULL UNIQUE,
      executor_kind TEXT NOT NULL CHECK(executor_kind IN ('runtime','aerie','qca')),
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
    CREATE INDEX IF NOT EXISTS idx_coding_task_attempts_status
      ON coding_task_attempts(status,queued_at,attempt_id);

    CREATE TABLE IF NOT EXISTS coding_permission_snapshots(
      permission_snapshot_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      snapshot_json TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coding_task_specs(
      task_spec_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      spec_json TEXT NOT NULL,
      spec_digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coding_task_references(
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      ordinal INTEGER NOT NULL CHECK(ordinal > 0),
      task_id TEXT NOT NULL,
      result_id TEXT NOT NULL,
      result_digest TEXT NOT NULL,
      projection_json TEXT NOT NULL,
      PRIMARY KEY(attempt_id,ordinal),
      UNIQUE(attempt_id,result_id)
    );
    CREATE TABLE IF NOT EXISTS coding_attempt_inputs(
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      ordinal INTEGER NOT NULL CHECK(ordinal > 0),
      kind TEXT NOT NULL CHECK(kind IN ('initial','waiting_reply')),
      waiting_prompt_id TEXT,
      source_inbox_id TEXT NOT NULL,
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(attempt_id,ordinal),
      UNIQUE(attempt_id,source_inbox_id,content_digest)
    );
    CREATE TABLE IF NOT EXISTS coding_execution_runs(
      run_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      generation INTEGER NOT NULL CHECK(generation > 0),
      replaces_run_id TEXT,
      runtime_session_id TEXT NOT NULL,
      runtime_run_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('parent','child')),
      status TEXT NOT NULL CHECK(status IN (
        'queued','running','waiting_input','succeeded','failed',
        'timed_out','cancelled','lost'
      )),
      authority_digest TEXT NOT NULL,
      effective_input_digest TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ended_at INTEGER,
      UNIQUE(attempt_id,generation,role,runtime_run_id)
    );
    CREATE INDEX IF NOT EXISTS idx_coding_execution_runs_attempt
      ON coding_execution_runs(attempt_id,generation,role,run_id);
    CREATE TABLE IF NOT EXISTS coding_task_results(
      result_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      quality TEXT NOT NULL CHECK(quality IN ('complete','with_gaps')),
      summary TEXT NOT NULL,
      facts_json TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      artifacts_json TEXT NOT NULL,
      gaps_json TEXT NOT NULL,
      result_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coding_task_deliveries(
      delivery_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      result_id TEXT,
      terminal_status TEXT CHECK(terminal_status IN ('completed','failed','waiting_user','cancelled')),
      kind TEXT NOT NULL CHECK(kind IN (
        'acceptance','completion_group','completion_direct'
      )),
      stage TEXT NOT NULL DEFAULT 'acceptance',
      channel TEXT NOT NULL DEFAULT '',
      target_conversation_id TEXT NOT NULL DEFAULT '',
      source_transport_message_id TEXT NOT NULL DEFAULT '',
      provider_idempotency_key TEXT NOT NULL DEFAULT '',
      presentation_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK(state IN (
        'pending','delivering','retry','delivered','dead_letter'
      )),
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      provider_receipt TEXT NOT NULL,
      provider_message_id TEXT NOT NULL DEFAULT '',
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
    CREATE TABLE IF NOT EXISTS coding_waiting_prompts(
      waiting_prompt_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      prompt TEXT NOT NULL,
      prompt_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','answered','expired')),
      expected_attempt_revision INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      answered_by_inbox_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coding_attempt_schedule_outbox(
      attempt_id TEXT PRIMARY KEY REFERENCES coding_task_attempts(attempt_id),
      installation_id TEXT NOT NULL,
      available_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','materialized')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coding_delivery_schedule_outbox(
      delivery_id TEXT PRIMARY KEY REFERENCES coding_task_deliveries(delivery_id),
      attempt_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      available_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','materialized')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  ensureColumn(
    database,
    "coding_tasks_v2",
    "protocol_version",
    "INTEGER NOT NULL DEFAULT 2",
  );
  ensureColumn(
    database,
    "coding_tasks_v2",
    "source_transport_message_id",
    "TEXT NOT NULL DEFAULT ''",
  );
  ensureColumn(
    database,
    "coding_tasks_v2",
    "source_message_digest",
    "TEXT NOT NULL DEFAULT ''",
  );
  for (const [name, definition] of [
    ["stage", "TEXT NOT NULL DEFAULT 'acceptance'"],
    ["channel", "TEXT NOT NULL DEFAULT ''"],
    ["target_conversation_id", "TEXT NOT NULL DEFAULT ''"],
    ["source_transport_message_id", "TEXT NOT NULL DEFAULT ''"],
    ["provider_idempotency_key", "TEXT NOT NULL DEFAULT ''"],
    ["presentation_json", "TEXT NOT NULL DEFAULT '{}'"],
    ["provider_message_id", "TEXT NOT NULL DEFAULT ''"],
  ] as const) {
    ensureColumn(database, "coding_task_deliveries", name, definition);
  }
  database.exec(`
    UPDATE coding_task_deliveries
    SET stage=CASE WHEN kind='acceptance' THEN 'acceptance' ELSE 'terminal' END
    WHERE stage='' OR (stage='acceptance' AND kind!='acceptance');
  `);

  widenAttemptExecutorKinds(database);

  backfillLegacyCodingTasks(database, installationId, now);
}

function widenAttemptExecutorKinds(database: Database): void {
  const attemptsSql = (database
    .query(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='coding_task_attempts'",
    )
    .get() as { sql: string } | null)?.sql ?? "";
  if (attemptsSql.includes("'qca'")) return;
  database.exec(`
    DROP INDEX IF EXISTS idx_coding_task_attempts_status;
    DROP INDEX IF EXISTS idx_coding_execution_runs_attempt;
    ALTER TABLE coding_permission_snapshots RENAME TO coding_permission_snapshots_old;
    ALTER TABLE coding_task_specs RENAME TO coding_task_specs_old;
    ALTER TABLE coding_task_references RENAME TO coding_task_references_old;
    ALTER TABLE coding_attempt_inputs RENAME TO coding_attempt_inputs_old;
    ALTER TABLE coding_execution_runs RENAME TO coding_execution_runs_old;
    ALTER TABLE coding_task_results RENAME TO coding_task_results_old;
    ALTER TABLE coding_delivery_schedule_outbox RENAME TO coding_delivery_schedule_outbox_old;
    ALTER TABLE coding_task_deliveries RENAME TO coding_task_deliveries_old;
    ALTER TABLE coding_waiting_prompts RENAME TO coding_waiting_prompts_old;
    ALTER TABLE coding_attempt_schedule_outbox RENAME TO coding_attempt_schedule_outbox_old;
    ALTER TABLE coding_task_attempts RENAME TO coding_task_attempts_old;

    CREATE TABLE coding_task_attempts(
      attempt_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES coding_tasks_v2(task_id),
      attempt_number INTEGER NOT NULL CHECK(attempt_number > 0),
      continues_attempt_id TEXT,
      status TEXT NOT NULL CHECK(status IN (
        'queued','running','waiting_user','completed','failed','cancelled'
      )),
      task_spec_id TEXT NOT NULL UNIQUE,
      permission_snapshot_id TEXT NOT NULL UNIQUE,
      executor_kind TEXT NOT NULL CHECK(executor_kind IN ('runtime','aerie','qca')),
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
    INSERT INTO coding_task_attempts(
      attempt_id,task_id,attempt_number,continues_attempt_id,status,
      task_spec_id,permission_snapshot_id,executor_kind,executor_identity,
      current_run_id,result_id,waiting_prompt_id,revision,queued_at,
      started_at,ended_at,updated_at
    )
    SELECT attempt_id,task_id,attempt_number,continues_attempt_id,status,
      task_spec_id,permission_snapshot_id,executor_kind,executor_identity,
      current_run_id,result_id,waiting_prompt_id,revision,queued_at,
      started_at,ended_at,updated_at
    FROM coding_task_attempts_old;
    CREATE INDEX idx_coding_task_attempts_status
      ON coding_task_attempts(status,queued_at,attempt_id);

    CREATE TABLE coding_permission_snapshots(
      permission_snapshot_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      snapshot_json TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL
    );
    INSERT INTO coding_permission_snapshots(
      permission_snapshot_id,attempt_id,snapshot_json,snapshot_digest
    )
    SELECT permission_snapshot_id,attempt_id,snapshot_json,snapshot_digest
    FROM coding_permission_snapshots_old;
    CREATE TABLE coding_task_specs(
      task_spec_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      spec_json TEXT NOT NULL,
      spec_digest TEXT NOT NULL
    );
    INSERT INTO coding_task_specs(task_spec_id,attempt_id,spec_json,spec_digest)
    SELECT task_spec_id,attempt_id,spec_json,spec_digest
    FROM coding_task_specs_old;
    CREATE TABLE coding_task_references(
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      ordinal INTEGER NOT NULL CHECK(ordinal > 0),
      task_id TEXT NOT NULL,
      result_id TEXT NOT NULL,
      result_digest TEXT NOT NULL,
      projection_json TEXT NOT NULL,
      PRIMARY KEY(attempt_id,ordinal),
      UNIQUE(attempt_id,result_id)
    );
    INSERT INTO coding_task_references(
      attempt_id,ordinal,task_id,result_id,result_digest,projection_json
    )
    SELECT attempt_id,ordinal,task_id,result_id,result_digest,projection_json
    FROM coding_task_references_old;
    CREATE TABLE coding_attempt_inputs(
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      ordinal INTEGER NOT NULL CHECK(ordinal > 0),
      kind TEXT NOT NULL CHECK(kind IN ('initial','waiting_reply')),
      waiting_prompt_id TEXT,
      source_inbox_id TEXT NOT NULL,
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(attempt_id,ordinal),
      UNIQUE(attempt_id,source_inbox_id,content_digest)
    );
    INSERT INTO coding_attempt_inputs(
      attempt_id,ordinal,kind,waiting_prompt_id,source_inbox_id,
      content,content_digest,created_at
    )
    SELECT attempt_id,ordinal,kind,waiting_prompt_id,source_inbox_id,
      content,content_digest,created_at
    FROM coding_attempt_inputs_old;
    CREATE TABLE coding_execution_runs(
      run_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      generation INTEGER NOT NULL CHECK(generation > 0),
      replaces_run_id TEXT,
      runtime_session_id TEXT NOT NULL,
      runtime_run_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('parent','child')),
      status TEXT NOT NULL CHECK(status IN (
        'queued','running','waiting_input','succeeded','failed',
        'timed_out','cancelled','lost'
      )),
      authority_digest TEXT NOT NULL,
      effective_input_digest TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ended_at INTEGER,
      UNIQUE(attempt_id,generation,role,runtime_run_id)
    );
    INSERT INTO coding_execution_runs(
      run_id,attempt_id,generation,replaces_run_id,runtime_session_id,
      runtime_run_id,role,status,authority_digest,effective_input_digest,
      receipt_json,created_at,updated_at,ended_at
    )
    SELECT run_id,attempt_id,generation,replaces_run_id,runtime_session_id,
      runtime_run_id,role,status,authority_digest,effective_input_digest,
      receipt_json,created_at,updated_at,ended_at
    FROM coding_execution_runs_old;
    CREATE INDEX idx_coding_execution_runs_attempt
      ON coding_execution_runs(attempt_id,generation,role,run_id);
    CREATE TABLE coding_task_results(
      result_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      quality TEXT NOT NULL CHECK(quality IN ('complete','with_gaps')),
      summary TEXT NOT NULL,
      facts_json TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      artifacts_json TEXT NOT NULL,
      gaps_json TEXT NOT NULL,
      result_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO coding_task_results(
      result_id,attempt_id,quality,summary,facts_json,evidence_json,
      artifacts_json,gaps_json,result_digest,created_at
    )
    SELECT result_id,attempt_id,quality,summary,facts_json,evidence_json,
      artifacts_json,gaps_json,result_digest,created_at
    FROM coding_task_results_old;
    CREATE TABLE coding_task_deliveries(
      delivery_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      result_id TEXT,
      terminal_status TEXT CHECK(terminal_status IN ('completed','failed','waiting_user','cancelled')),
      kind TEXT NOT NULL CHECK(kind IN (
        'acceptance','completion_group','completion_direct'
      )),
      stage TEXT NOT NULL DEFAULT 'acceptance',
      channel TEXT NOT NULL DEFAULT '',
      target_conversation_id TEXT NOT NULL DEFAULT '',
      source_transport_message_id TEXT NOT NULL DEFAULT '',
      provider_idempotency_key TEXT NOT NULL DEFAULT '',
      presentation_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK(state IN (
        'pending','delivering','retry','delivered','dead_letter'
      )),
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      provider_receipt TEXT NOT NULL,
      provider_message_id TEXT NOT NULL DEFAULT '',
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
      delivery_id,attempt_id,result_id,terminal_status,kind,stage,channel,
      target_conversation_id,source_transport_message_id,
      provider_idempotency_key,presentation_json,state,content,content_digest,
      provider_receipt,provider_message_id,attempt_count,last_error,revision,
      created_at,updated_at
    )
    SELECT delivery_id,attempt_id,result_id,terminal_status,kind,stage,channel,
      target_conversation_id,source_transport_message_id,
      provider_idempotency_key,presentation_json,state,content,content_digest,
      provider_receipt,provider_message_id,attempt_count,last_error,revision,
      created_at,updated_at
    FROM coding_task_deliveries_old;
    CREATE TABLE coding_waiting_prompts(
      waiting_prompt_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE REFERENCES coding_task_attempts(attempt_id),
      prompt TEXT NOT NULL,
      prompt_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','answered','expired')),
      expected_attempt_revision INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      answered_by_inbox_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO coding_waiting_prompts(
      waiting_prompt_id,attempt_id,prompt,prompt_digest,state,
      expected_attempt_revision,expires_at,answered_by_inbox_id,
      created_at,updated_at
    )
    SELECT waiting_prompt_id,attempt_id,prompt,prompt_digest,state,
      expected_attempt_revision,expires_at,answered_by_inbox_id,
      created_at,updated_at
    FROM coding_waiting_prompts_old;
    CREATE TABLE coding_attempt_schedule_outbox(
      attempt_id TEXT PRIMARY KEY REFERENCES coding_task_attempts(attempt_id),
      installation_id TEXT NOT NULL,
      available_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','materialized')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO coding_attempt_schedule_outbox(
      attempt_id,installation_id,available_at,state,created_at,updated_at
    )
    SELECT attempt_id,installation_id,available_at,state,created_at,updated_at
    FROM coding_attempt_schedule_outbox_old;
    CREATE TABLE coding_delivery_schedule_outbox(
      delivery_id TEXT PRIMARY KEY REFERENCES coding_task_deliveries(delivery_id),
      attempt_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      available_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','materialized')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO coding_delivery_schedule_outbox(
      delivery_id,attempt_id,installation_id,available_at,state,
      created_at,updated_at
    )
    SELECT delivery_id,attempt_id,installation_id,available_at,state,
      created_at,updated_at
    FROM coding_delivery_schedule_outbox_old;

    DROP TABLE coding_permission_snapshots_old;
    DROP TABLE coding_task_specs_old;
    DROP TABLE coding_task_references_old;
    DROP TABLE coding_attempt_inputs_old;
    DROP TABLE coding_execution_runs_old;
    DROP TABLE coding_task_results_old;
    DROP TABLE coding_delivery_schedule_outbox_old;
    DROP TABLE coding_task_deliveries_old;
    DROP TABLE coding_waiting_prompts_old;
    DROP TABLE coding_attempt_schedule_outbox_old;
    DROP TABLE coding_task_attempts_old;
  `);
}

function ensureColumn(
  database: Database,
  table: string,
  name: string,
  definition: string,
): void {
  const columns = database.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === name)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

/** An explicit repository decision always requires a per-repository permission snapshot. */
export function hasScopedCodingIntakeDecision(database: Database, inboxId: string): boolean {
  return database.query(
    `SELECT 1 FROM domain_events
     WHERE aggregate_type='intake' AND aggregate_id=?
       AND event_type='IntakeDecisionRecorded'
       AND json_extract(payload_json,'$.decision.schemaVersion')='voxloom.intake-decision.v3'
       AND json_extract(payload_json,'$.decision.route')='coding_task'`,
  ).get(`intake:${inboxId}`) !== null;
}

function backfillLegacyCodingTasks(
  database: Database,
  installationId: string,
  now: number,
): void {
  const rows = database.query(
    `SELECT * FROM coding_tasks
     WHERE task_id NOT IN (SELECT task_id FROM coding_tasks_v2)
     ORDER BY admitted_at,task_id`,
  ).all() as LegacyCodingTaskRow[];
  for (const row of rows) {
    // An interrupted scoped admission cannot be reconstructed from the
    // compatibility row's default workspace and task-wide write bit.
    if (hasScopedCodingIntakeDecision(database, row.source_inbox_id)) continue;
    backfillLegacyCodingTask(database, row, installationId, now);
  }
}

function backfillLegacyCodingTask(
  database: Database,
  row: LegacyCodingTaskRow,
  installationId: string,
  now: number,
): void {
  if (row.installation_id !== installationId) {
    throw new Error("legacy coding task belongs to another installation");
  }
  const legacyBrief = safeObject(row.task_brief_json);
  const legacyProjection = safeObject(row.public_projection_json);
  const intention = firstText(
    legacyBrief["intention"],
    legacyProjection["intention"],
    row.request,
  );
  const publicResult = firstText(row.result_text, legacyProjection["summary"]);
  const explicitWaiting = row.status === "waiting" &&
    row.resume_id.trim() !== "" &&
    firstText(row.result_text, row.error_text, legacyProjection["summary"]) !== "";
  const status = legacyAttemptStatus(row.status, publicResult, explicitWaiting);
  const attempt = initialAttemptId(row.task_id);
  const authorityId = permissionSnapshotId(attempt);
  const specId = taskSpecId(attempt);
  const outputResultId = status === "completed" ? resultId(attempt) : null;
  const waitingPromptId = status === "waiting_user" ? `${attempt}:waiting:1` : null;
  const currentRunId = row.parent_runtime_run_id.trim() === ""
    ? null
    : `${attempt}:run:1`;
  const closed = status === "completed" || status === "failed" || status === "cancelled";
  const parsedAuthority = safeObject(row.authority_snapshot_json);
  const parsedAgent = safeObject(row.agent_snapshot_json);
  const limits = typeof parsedAuthority["limits"] === "object" &&
      parsedAuthority["limits"] !== null
    ? parsedAuthority["limits"] as CodingPermissionSnapshot["limits"]
    : parsedAgent["limits"] as CodingPermissionSnapshot["limits"];
  const permissionWithoutDigest = {
    permissionSnapshotId: authorityId,
    attemptId: attempt,
    accessMode: parsedAuthority["requiresWrite"] === true
      ? "controlled_write" as const
      : "read_only" as const,
    capabilities: ["coding"] as ["coding"],
    limits: limits ?? {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
    codingWorkspaceId: row.coding_workspace_id,
    codingWorkspaceRevision: row.coding_workspace_revision,
    codingWorkspaceRootDigest: row.coding_workspace_root_digest,
    toolCatalogDigest: String(parsedAuthority["toolCatalogDigest"] ?? ""),
    knowledgeRevisions: Array.isArray(parsedAuthority["knowledgeRevisions"])
      ? parsedAuthority["knowledgeRevisions"] as CodingPermissionSnapshot["knowledgeRevisions"]
      : [],
    authorizedBy: row.actor_id,
    authorizedAt: row.admitted_at,
    expiresAt: null,
  };
  const permission: CodingPermissionSnapshot = {
    ...permissionWithoutDigest,
    snapshotDigest: canonicalDigest(permissionWithoutDigest),
  };
  const requestedOutputs = permission.accessMode === "controlled_write"
    ? ["answer", "commit"] as CodingTaskSpec["requestedOutputs"]
    : ["answer", "comments"] as CodingTaskSpec["requestedOutputs"];
  const specWithoutDigest = {
    schemaVersion: "voxloom.coding-task-spec.v1" as const,
    taskSpecId: specId,
    taskId: row.task_id,
    attemptId: attempt,
    goal: intention,
    constraints: [] as string[],
    acceptanceCriteria: Array.isArray(legacyBrief["deliverables"])
      ? legacyBrief["deliverables"] as string[]
      : [],
    references: [],
    permissionSnapshot: permission,
    workspace: {
      workspaceId: row.coding_workspace_id,
      displayName: "编程空间",
      rootDigest: row.coding_workspace_root_digest,
      worktreeMode: permission.accessMode === "controlled_write"
        ? "isolated" as const
        : "none" as const,
    },
    requestedOutputs,
  };
  const spec: CodingTaskSpec = {
    ...specWithoutDigest,
    specDigest: canonicalDigest(specWithoutDigest),
  };

  database.query(
    `INSERT INTO coding_tasks_v2(
       task_id,installation_id,conversation_session_id,source_inbox_id,
       connection_id,conversation_id,conversation_kind,actor_id,
       actor_display_name,intention,intention_digest,coding_workspace_id,
       execution_mode,status,latest_attempt_id,created_at,closed_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    row.task_id,
    row.installation_id,
    `${row.installation_id}:foreground`,
    row.source_inbox_id,
    row.connection_id,
    row.conversation_id,
    row.conversation_kind,
    row.actor_id,
    row.actor_display_name,
    intention,
    sha256Text(intention),
    row.coding_workspace_id,
    row.execution_mode,
    closed ? "closed" : "open",
    attempt,
    row.admitted_at,
    closed ? row.completed_at ?? row.updated_at : null,
  );
  database.query(
    `INSERT INTO coding_task_attempts(
       attempt_id,task_id,attempt_number,continues_attempt_id,status,
       task_spec_id,permission_snapshot_id,executor_kind,executor_identity,
       current_run_id,result_id,waiting_prompt_id,revision,queued_at,
       started_at,ended_at,updated_at
     ) VALUES(?,?,1,NULL,?,?,?,?,?,?,?,?,1,?,?,?,?)`,
  ).run(
    attempt,
    row.task_id,
    status,
    specId,
    authorityId,
    row.executor_kind,
    row.executor_identity,
    currentRunId,
    outputResultId,
    waitingPromptId,
    row.admitted_at,
    row.started_at,
    closed ? row.completed_at ?? row.updated_at : null,
    row.updated_at,
  );
  database.query(
    `INSERT INTO coding_permission_snapshots(
       permission_snapshot_id,attempt_id,snapshot_json,snapshot_digest
     ) VALUES(?,?,?,?)`,
  ).run(authorityId, attempt, JSON.stringify(permission), permission.snapshotDigest);
  database.query(
    `INSERT INTO coding_task_specs(task_spec_id,attempt_id,spec_json,spec_digest)
     VALUES(?,?,?,?)`,
  ).run(specId, attempt, JSON.stringify(spec), spec.specDigest);
  database.query(
    `INSERT INTO coding_attempt_inputs(
       attempt_id,ordinal,kind,waiting_prompt_id,source_inbox_id,
       content,content_digest,created_at
     ) VALUES(?,1,'initial',NULL,?,?,?,?)`,
  ).run(
    attempt,
    row.source_inbox_id,
    row.request,
    row.request_digest || sha256Text(row.request),
    row.admitted_at,
  );

  if (outputResultId !== null) {
    const migratedProjection = safeObject(row.public_projection_json);
    const migratedWithGaps = migratedProjection["migrationQuality"] === "with_gaps";
    const gaps = row.status === "completed" && !migratedWithGaps
      ? []
      : [firstText(row.error_text, "旧任务未满足全部验收条件")];
    const result = createCodingTaskResult({
      resultId: outputResultId,
      attemptId: attempt,
      draft: {
        quality: gaps.length === 0 ? "complete" : "with_gaps",
        summary: publicResult,
        facts: [],
        evidence: [],
        artifacts: [],
        gaps,
      },
      createdAt: row.completed_at ?? row.updated_at,
    });
    database.query(
      `INSERT INTO coding_task_results(
         result_id,attempt_id,quality,summary,facts_json,evidence_json,
         artifacts_json,gaps_json,result_digest,created_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      result.resultId,
      result.attemptId,
      result.quality,
      result.summary,
      JSON.stringify(result.facts),
      JSON.stringify(result.evidence),
      JSON.stringify(result.artifacts),
      JSON.stringify(result.gaps),
      result.resultDigest,
      result.createdAt,
    );
  }

  if (waitingPromptId !== null) {
    const prompt = firstText(row.result_text, row.error_text, "请补充任务所需信息");
    database.query(
      `INSERT INTO coding_waiting_prompts(
         waiting_prompt_id,attempt_id,prompt,prompt_digest,state,
         expected_attempt_revision,expires_at,answered_by_inbox_id,
         created_at,updated_at
       ) VALUES(?,?,?,?,'active',1,?,NULL,?,?)`,
    ).run(
      waitingPromptId,
      attempt,
      prompt,
      sha256Text(prompt),
      Math.max(row.updated_at, now) + WAITING_PROMPT_TTL_MS,
      row.updated_at,
      row.updated_at,
    );
  }

  if (currentRunId !== null) {
    const runStatus = status === "running"
      ? "running"
      : status === "waiting_user"
      ? "waiting_input"
      : status === "completed"
      ? "succeeded"
      : status === "cancelled"
      ? "cancelled"
      : "failed";
    database.query(
      `INSERT INTO coding_execution_runs(
         run_id,attempt_id,generation,replaces_run_id,runtime_session_id,
         runtime_run_id,role,status,authority_digest,effective_input_digest,
         receipt_json,created_at,updated_at,ended_at
       ) VALUES(?,?,1,NULL,?,?,'parent',?,?,?,?,?,?,?)`,
    ).run(
      currentRunId,
      attempt,
      row.runtime_session_id,
      row.parent_runtime_run_id,
      runStatus,
      permission.snapshotDigest,
      canonicalDigest({ specDigest: spec.specDigest, inputs: [row.request_digest] }),
      JSON.stringify({ migratedFromLegacy: true }),
      row.started_at ?? row.admitted_at,
      row.updated_at,
      runStatus === "running" || runStatus === "waiting_input" ? null : row.updated_at,
    );
  }

  if (status === "queued" || status === "running") {
    database.query(
      `INSERT INTO coding_attempt_schedule_outbox(
         attempt_id,installation_id,available_at,state,created_at,updated_at
       ) VALUES(?,?,?,'pending',?,?)`,
    ).run(attempt, row.installation_id, Math.max(row.admitted_at, now), now, now);
  }
  backfillLegacyDeliveries(database, row, attempt, outputResultId);
}

function backfillLegacyDeliveries(
  database: Database,
  row: LegacyCodingTaskRow,
  attemptId: string,
  outputResultId: string | null,
): void {
  const effects = database.query(
    `SELECT * FROM coding_task_message_effects WHERE task_id=? ORDER BY kind`,
  ).all(row.task_id) as Array<{
    kind: "acceptance" | "completion_group" | "completion_direct";
    state: "pending" | "delivering" | "retry" | "delivered" | "failed";
    attempt_count: number;
    content: string;
    content_digest: string;
    provider_receipt: string;
    last_error: string;
    revision: number;
    updated_at: number;
  }>;
  for (const effect of effects) {
    const deliveryId = `${attemptId}:delivery:${effect.kind}`;
    const state = effect.state === "failed" ? "dead_letter" : effect.state;
    const terminalStatus = effect.kind === "acceptance"
      ? null
      : legacyAttemptStatus(row.status, firstText(row.result_text), false) === "completed"
      ? "completed"
      : row.status === "cancelled"
      ? "cancelled"
      : "failed";
    database.query(
      `INSERT INTO coding_task_deliveries(
         delivery_id,attempt_id,result_id,terminal_status,kind,state,content,
         content_digest,provider_receipt,attempt_count,last_error,revision,
         created_at,updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      deliveryId,
      attemptId,
      effect.kind === "acceptance" ? null : outputResultId,
      terminalStatus,
      effect.kind,
      state,
      effect.content,
      effect.content_digest,
      effect.provider_receipt,
      effect.attempt_count,
      effect.last_error,
      effect.revision,
      row.admitted_at,
      effect.updated_at,
    );
    if (state === "pending" || state === "retry" || state === "delivering") {
      database.query(
        `INSERT INTO coding_delivery_schedule_outbox(
           delivery_id,attempt_id,installation_id,available_at,state,
           created_at,updated_at
         ) VALUES(?,?,?,?,'pending',?,?)`,
      ).run(
        deliveryId,
        attemptId,
        row.installation_id,
        effect.updated_at,
        effect.updated_at,
        effect.updated_at,
      );
    }
  }
}

function legacyAttemptStatus(
  status: string,
  publicResult: string,
  explicitWaiting: boolean,
): CodingAttemptStatus {
  if (status === "queued") return "queued";
  if (status === "running" || status === "cancelling") return "running";
  if (status === "waiting") return explicitWaiting ? "waiting_user" : "failed";
  if (status === "partial") return publicResult.trim() === "" ? "failed" : "completed";
  if (status === "completed") return publicResult.trim() === "" ? "failed" : "completed";
  if (status === "cancelled") return "cancelled";
  return "failed";
}

function safeObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}
