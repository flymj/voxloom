import { assertManagedModelSelection } from "../config/managed-model-selection.ts";
import { memoryScopeKindOf, type MemoryScopeKind } from "./memory-scope-marker.ts";
import { DreamLedger, ensureDreamLedgerSchema } from "./dream-ledger.ts";
import { ensureMemorySchema } from "./memory-schema.ts";
import { OutcomeIndex } from "../knowledge/outcome-memory.ts";
import { GroupMemoryMeta } from "../memory/group-meta.ts";
import { GroupCandidateStore } from "../memory/group-candidates.ts";
import { MemoryInjectionStore } from "../knowledge/memory-profile.ts";
import { entryFromRow, MemoryLifecycleService, type MemoryEntry } from "../knowledge/memory-lifecycle.ts";
import { enqueueMemoryCommand, MemoryOutboxWorker, type OutboxHandler, type OutboxRegistryPort, type OutboxSettler } from "../knowledge/memory-outbox.ts";
import { MemoryDigestStore, memoryDigestSettler } from "../knowledge/memory-digest-store.ts";
import { MemoryActionService } from "../knowledge/memory-actions.ts";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { idSchema } from "../domain.ts";
import type {
  CodingAttemptInput,
  CodingAttemptStatus,
  CodingExecutionRun,
  CodingPermissionSnapshot,
  CodingTaskAttempt,
  CodingTaskDelivery,
  CodingTaskReference,
  CodingTaskResult,
  CodingTaskSpec,
  CodingWaitingPrompt,
  LogicalCodingTask,
} from "../coding/task-attempt-model.ts";
import {
  assertCodingPermissionSnapshot,
  assertCodingTaskSpec,
} from "../coding/task-attempt-model.ts";
import {
  assertCodingTaskResult,
} from "../coding/task-attempt-model.ts";
import type {
  CodingTaskEventRecord,
  CodingTaskMessageEffect,
  CodingTaskMessageKind,
  CodingTaskMutablePatch,
  CodingTaskNotificationRecord,
  CodingTaskRecord,
  CodingTaskRunRecord,
  CodingTaskStatus,
} from "../coding/task-model.ts";
import { canonicalDigest, sha256Text } from "../coding/canonical-digest.ts";
import {
  ensureDomainEventSchema,
  SqliteDomainEventStore,
} from "../events/sqlite-event-store.ts";
import { ProjectionRunner } from "../events/projection-runner.ts";
import type { DomainEventEnvelope, EventProjector } from "../events/domain-event.ts";
import { ensureIntakeProjectionSchema } from "../intake/intake-events.ts";
import { ensureCodingTaskV2Schema } from "./coding-task-v2-schema.ts";

const CANDIDATE_CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function randomCandidateShortCode(): string {
  return Array.from(randomBytes(6), byte => CANDIDATE_CODE_ALPHABET[byte & 31]).join("");
}

function allocateCandidateShortCode(database: Database, generate: () => string): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const code = generate();
    if (!/^[A-Z2-7]{6}$/u.test(code)) throw new Error("invalid candidate short code");
    if (database.query("SELECT 1 FROM dynamic_candidates WHERE short_code=?").get(code) === null) return code;
  }
  throw new Error("candidate short code allocation failed after 16 attempts");
}

function ensureDynamicCandidateShortCodes(database: Database, generate: () => string): void {
  const columns = database.query("PRAGMA table_info(dynamic_candidates)").all() as { name: string }[];
  if (!columns.some(column => column.name === "short_code")) {
    database.exec("ALTER TABLE dynamic_candidates ADD COLUMN short_code TEXT");
  }
  database.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_dynamic_candidate_short_code ON dynamic_candidates(short_code)");
  const rows = database.query("SELECT candidate_id FROM dynamic_candidates WHERE short_code IS NULL ORDER BY created_at,candidate_id").all() as { candidate_id: string }[];
  for (const row of rows) {
    database.query("UPDATE dynamic_candidates SET short_code=? WHERE candidate_id=?")
      .run(allocateCandidateShortCode(database, generate), row.candidate_id);
  }
}

export const WORKSPACE_SCHEMA_VERSION = 32;
/**
 * M2-c/M2-d read filter for group memory: only active group rows that have
 * not expired. Expiry is checked at read time, not by the hourly cleanup.
 */
const VISIBLE_DYNAMIC = (alias: string, nowParameter = "?") =>
  `${alias}.status='active' AND ${alias}.scope='group' AND (${alias}.expires_at IS NULL OR ${alias}.expires_at>${nowParameter})`;
export const MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const COUNTABLE_TABLES = new Set([
  "workspace_meta",
  "conversation_messages",
  "static_bundles",
  "static_segments",
  "static_terms",
  "knowledge_queries",
  "dynamic_candidates",
  "dynamic_terms",
  "dream_journal",
  "coding_tasks",
  "coding_task_runs",
  "coding_task_events",
  "coding_task_notifications",
  "coding_task_message_effects",
  "coding_tasks_v2",
  "coding_task_attempts",
  "coding_permission_snapshots",
  "coding_task_specs",
  "coding_task_references",
  "coding_attempt_inputs",
  "coding_execution_runs",
  "coding_task_results",
  "coding_task_deliveries",
  "coding_waiting_prompts",
  "coding_attempt_schedule_outbox",
  "coding_delivery_schedule_outbox",
  "domain_events",
  "domain_commands",
  "projection_checkpoints",
  "intake_decisions",
  "feedback_events",
  "response_feedback",
]);

function retireLegacyPartialCodingTasks(database: Database): void {
  const partialRows = database.query(
    `SELECT task_id,result_text,public_projection_json,updated_at
     FROM coding_tasks WHERE status='partial'`,
  ).all() as Array<{
    task_id: string;
    result_text: string;
    public_projection_json: string;
    updated_at: number;
  }>;
  for (const row of partialRows) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(row.public_projection_json) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const existingSummary = typeof parsed["summary"] === "string"
      ? parsed["summary"].trim()
      : "";
    const usable = row.result_text.trim() !== "" || existingSummary !== "";
    const status = usable ? "completed" : "failed";
    const projection = {
      schemaVersion: "voxloom.coding-public-projection.v1",
      intention: typeof parsed["intention"] === "string" ? parsed["intention"] : "",
      status,
      summary: existingSummary || row.result_text.trim(),
      resumable: false,
      ...(usable ? { migrationQuality: "with_gaps" } : {}),
    };
    database.query(
      `UPDATE coding_tasks SET status=?,public_projection_json=?,
         public_projection_digest=?,completed_at=COALESCE(completed_at,updated_at)
       WHERE task_id=? AND status='partial'`,
    ).run(status, JSON.stringify(projection), canonicalDigest(projection), row.task_id);
  }
  database.exec(`
    DROP INDEX IF EXISTS idx_coding_tasks_state;
    ALTER TABLE coding_task_runs RENAME TO coding_task_runs_v10;
    ALTER TABLE coding_task_events RENAME TO coding_task_events_v10;
    ALTER TABLE coding_task_notifications RENAME TO coding_task_notifications_v10;
    ALTER TABLE coding_task_message_effects RENAME TO coding_task_message_effects_v10;
    ALTER TABLE coding_tasks RENAME TO coding_tasks_v10;

    CREATE TABLE coding_tasks(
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
        'queued','running','cancelling','waiting','completed','failed','cancelled'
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
    INSERT INTO coding_tasks(
      task_id,installation_id,source_inbox_id,connection_id,conversation_id,
      conversation_kind,actor_id,actor_display_name,request,request_digest,
      agent_id,agent_revision,agent_snapshot_json,agent_snapshot_digest,
      coding_workspace_id,coding_workspace_revision,coding_workspace_root_digest,
      authority_snapshot_json,execution_mode,task_brief_json,task_brief_digest,
      message_protocol_version,completion_delivery,status,executor_kind,
      executor_identity,attempt_count,revision,runtime_session_id,
      parent_runtime_run_id,resume_id,child_runtime_run_ids_json,
      integration_state,result_text,error_text,notification_state,
      public_projection_json,public_projection_digest,admitted_at,started_at,
      completed_at,updated_at
    ) SELECT
      task_id,installation_id,source_inbox_id,connection_id,conversation_id,
      conversation_kind,actor_id,actor_display_name,request,request_digest,
      agent_id,agent_revision,agent_snapshot_json,agent_snapshot_digest,
      coding_workspace_id,coding_workspace_revision,coding_workspace_root_digest,
      authority_snapshot_json,execution_mode,task_brief_json,task_brief_digest,
      message_protocol_version,completion_delivery,status,executor_kind,
      executor_identity,attempt_count,revision,runtime_session_id,
      parent_runtime_run_id,resume_id,child_runtime_run_ids_json,
      integration_state,result_text,error_text,notification_state,
      public_projection_json,public_projection_digest,admitted_at,started_at,
      completed_at,updated_at
    FROM coding_tasks_v10;
    CREATE INDEX idx_coding_tasks_state
      ON coding_tasks(status,admitted_at,task_id);

    CREATE TABLE coding_task_runs(
      task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
      runtime_run_id TEXT NOT NULL,
      runtime_session_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('parent','child')),
      status TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(task_id,runtime_run_id)
    );
    INSERT INTO coding_task_runs(task_id,runtime_run_id,runtime_session_id,role,status,receipt_json,created_at,updated_at) SELECT task_id,runtime_run_id,runtime_session_id,role,status,receipt_json,created_at,updated_at FROM coding_task_runs_v10;
    CREATE TABLE coding_task_events(
      task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
      sequence INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(task_id,sequence)
    );
    INSERT INTO coding_task_events SELECT * FROM coding_task_events_v10;
    CREATE TABLE coding_task_notifications(
      task_id TEXT PRIMARY KEY REFERENCES coding_tasks(task_id),
      state TEXT NOT NULL,
      attempt_count INTEGER NOT NULL,
      target_kind TEXT NOT NULL,
      provider_receipt TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO coding_task_notifications SELECT * FROM coding_task_notifications_v10;
    CREATE TABLE coding_task_message_effects(
      task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
      kind TEXT NOT NULL CHECK(kind IN(
        'acceptance','completion_group','completion_direct'
      )),
      state TEXT NOT NULL CHECK(state IN(
        'pending','delivering','retry','delivered','failed'
      )),
      attempt_count INTEGER NOT NULL,
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      provider_receipt TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(task_id,kind)
    );
    INSERT INTO coding_task_message_effects SELECT * FROM coding_task_message_effects_v10;
    DROP TABLE coding_task_runs_v10;
    DROP TABLE coding_task_events_v10;
    DROP TABLE coding_task_notifications_v10;
    DROP TABLE coding_task_message_effects_v10;
    DROP TABLE coding_tasks_v10;
  `);
}

function clearLegacyMigrationQuality(database: Database): void {
  const rows = database.query(
    `SELECT task_id,public_projection_json FROM coding_tasks
     WHERE public_projection_json LIKE '%"migrationQuality"%'`,
  ).all() as Array<{ task_id: string; public_projection_json: string }>;
  for (const row of rows) {
    const projection = JSON.parse(row.public_projection_json) as Record<string, unknown>;
    delete projection["migrationQuality"];
    database.query(
      `UPDATE coding_tasks SET public_projection_json=?,public_projection_digest=?
       WHERE task_id=?`,
    ).run(JSON.stringify(projection), canonicalDigest(projection), row.task_id);
  }
}

export interface WorkspacePaths {
  root: string;
  database: string;
  staticKnowledge: string;
}

export interface WorkspaceIdentity {
  workspaceId: string;
  installationId: string;
  schemaVersion: number;
}

export interface WorkspaceOpenOptions {
  generateCandidateShortCode?: () => string;
  workspacesDir: string;
  workspaceId: string;
  installationId: string;
  now?: () => number;
}

export interface StaticBundleRecord {
  bundleId: string;
  label: string;
  buildId: string;
  releaseDigest: string;
  status: "active" | "disabled";
  revision: number;
  segmentCount: number;
  importedAt: number;
  active: boolean;
}

export type ConversationReplyState = "none" | "awaiting" | "answered" | "failed";

export interface ConversationMessageRecord {
  messageId: string;
  retentionKey: string | null;
  inboxId: string | null;
  runtimeRunId: string | null;
  direction: "inbound" | "assistant";
  messageType: string;
  actorId: string;
  actorDisplayName: string;
  text: string;
  occurredAt: number;
  recordedAt: number;
  expiresAt: number;
}

export interface UnansweredRequestRecord {
  messageId: string;
  inboxId: string | null;
  actorDisplayName: string;
  text: string;
  occurredAt: number;
  recordedAt: number;
  replyState: "awaiting" | "failed";
}

export interface DynamicKnowledgeCandidate {
  shortCode: string;
  candidateId: string;
  sourceRuntimeRunId: string;
  kind: StoredMemoryKind;
  sourceMessageIds: string[];
  title: string;
  content: string;
  contentDigest: string;
  status: "pending" | "active" | "rejected" | "retired" | "superseded" | "forgotten";
  revision: number;
  createdAt: number;
  updatedAt: number;
  activatedAt: number | null;
}

export type DynamicKnowledgeKind = "solution" | "decision" | "suggestion" | "issue";
/** Stored entries (M3): conventions from 记住： or Dream; preferences only in direct installations. */
export type StoredMemoryKind = DynamicKnowledgeKind | "convention" | "preference" | "outcome";

export interface ResponseFeedbackRecord {
  responseId: string;
  sourceInboxId: string;
  provider: "dingtalk" | "feishu";
  actorId: string;
  sentiment: "positive" | "negative";
  attemptId: string | null;
  resultId: string | null;
  deliveryId: string | null;
  updatedAt: number;
}

export interface FeedbackEventRecord extends ResponseFeedbackRecord {
  providerEventId: string;
  comment: string | null;
  commentDigest: string | null;
  occurredAt: number;
  recordedAt: number;
}

export interface DreamState {
  lastDreamDay: string;
  cursorRecordedAt: number;
  cursorMessageId: string;
}

export interface DreamJournalRecord {
  legacy?: boolean;
  dreamId: string;
  dreamDay: string;
  status: "completed" | "partial" | "skipped_empty" | "failed";
  rangeStartAt: number;
  rangeEndAt: number;
  messageCount: number;
  chunkCount: number;
  summary: string;
  entryCount: number;
  runtimeRunIds: string[];
  errorText: string;
  createdAt: number;
}

interface DreamStateRow {
  last_dream_day: string;
  cursor_recorded_at: number;
  cursor_message_id: string;
}

interface DreamJournalRow {
  legacy: number;
  dream_id: string;
  dream_day: string;
  status: DreamJournalRecord["status"];
  range_start_at: number;
  range_end_at: number;
  message_count: number;
  chunk_count: number;
  summary: string;
  entry_count: number;
  runtime_run_ids_json: string;
  error_text: string;
  created_at: number;
}

interface DynamicCandidateRow {
  short_code: string;
  candidate_id: string;
  source_runtime_run_id: string;
  kind: StoredMemoryKind;
  source_message_ids_json: string;
  title: string;
  content: string;
  content_digest: string;
  status: DynamicKnowledgeCandidate["status"];
  revision: number;
  created_at: number;
  updated_at: number;
  activated_at: number | null;
}

interface ConversationMessageRow {
  message_id: string;
  retention_key: string | null;
  inbox_id: string | null;
  runtime_run_id: string | null;
  direction: "inbound" | "assistant";
  message_type: string;
  actor_id: string;
  actor_display_name: string;
  text: string;
  occurred_at: number;
  recorded_at: number;
  expires_at: number;
  reply_state?: ConversationReplyState;
}

interface CodingTaskRow {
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
  agent_snapshot_digest: string;
  coding_workspace_id: string;
  coding_workspace_revision: number;
  coding_workspace_root_digest: string;
  authority_snapshot_json: string;
  execution_mode: CodingTaskRecord["executionMode"];
  task_brief_json: string;
  task_brief_digest: string;
  message_protocol_version: 1 | 2;
  completion_delivery: CodingTaskRecord["completionDelivery"];
  status: CodingTaskRecord["status"];
  executor_kind: CodingTaskRecord["executorKind"];
  executor_identity: string;
  delegate_json: string;
  attempt_count: number;
  revision: number;
  runtime_session_id: string;
  parent_runtime_run_id: string;
  resume_id: string;
  child_runtime_run_ids_json: string;
  integration_state: CodingTaskRecord["integrationState"];
  result_text: string;
  error_text: string;
  notification_state: CodingTaskRecord["notificationState"];
  public_projection_json: string;
  public_projection_digest: string;
  admitted_at: number;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
}

interface CodingTaskRunRow {
  task_id: string;
  runtime_run_id: string;
  runtime_session_id: string;
  role: "parent" | "child";
  status: string;
  receipt_json: string;
  created_at: number;
  updated_at: number;
}

interface CodingTaskEventRow {
  task_id: string;
  sequence: number;
  event_type: string;
  detail_json: string;
  created_at: number;
}

interface CodingTaskNotificationRow {
  task_id: string;
  state: CodingTaskNotificationRecord["state"];
  attempt_count: number;
  target_kind: CodingTaskNotificationRecord["targetKind"];
  provider_receipt: string;
  last_error: string;
  revision: number;
  updated_at: number;
}

interface CodingTaskMessageEffectRow {
  task_id: string;
  kind: CodingTaskMessageKind;
  state: CodingTaskMessageEffect["state"];
  attempt_count: number;
  content: string;
  content_digest: string;
  provider_receipt: string;
  last_error: string;
  revision: number;
  updated_at: number;
}

export interface CodingAttemptScheduleIntentRecord {
  attemptId: string;
  installationId: string;
  availableAt: number;
  state: "pending" | "materialized";
  createdAt: number;
  updatedAt: number;
}

export interface CodingDeliveryScheduleIntentRecord {
  deliveryId: string;
  attemptId: string;
  installationId: string;
  availableAt: number;
  state: "pending" | "materialized";
  createdAt: number;
  updatedAt: number;
}

export interface StaticSegmentRecord {
  segmentId: string;
  docId: string;
  sectionId: string;
  segmentSet: string;
  text: string;
  sourceLocatorJson: string;
  contentDigest: string;
}

export interface StaticTermRecord {
  term: string;
  segmentId: string;
  documentFrequency: number;
}

export interface StaticCandidateRecord extends StaticSegmentRecord {
  /** Dynamic rows only (M4): observation and legacy_auto are ranked lower. */
  memoryTier?: string | null;
  /** Dynamic rows only (P1-3): ranking inputs of the personal score. */
  createdAt?: number | null;
  activatedAt?: number | null;
  lastUsedAt?: number | null;
  useCount?: number;
  /** B2: usage-signal counts of the entry (zeros when unjudged); the personal rank bonus reads these, not useCount. */
  usage?: { cited: number; ignored: number; corrected: number; confirmed: number };
  confidence?: number | null;
  factType?: string | null;
  bundleId: string;
  bundleLabel: string;
  buildId: string;
  bundleRevision: number;
  term: string;
  documentFrequency: number;
}

interface StaticBundleRow {
  bundle_id: string;
  label: string;
  build_id: string;
  release_digest: string;
  status: "active" | "disabled";
  revision: number;
  segment_count: number;
  imported_at: number;
  active: number;
}

interface WorkspaceMetaRow {
  schema_version: number;
  workspace_id: string;
  installation_id: string;
}

export class WorkspaceIdentityMismatchError extends Error {}

function contentDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function requireUuid(value: string, label: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${label} must be a UUID`);
  return parsed.data;
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`workspace path is not a private directory: ${path}`);
  }
  chmodSync(path, 0o700);
}

export function resolveWorkspacePaths(
  workspacesDir: string,
  workspaceId: string,
): WorkspacePaths {
  const normalizedWorkspaceId = requireUuid(workspaceId, "workspace id");
  const root = join(workspacesDir, normalizedWorkspaceId);
  return {
    root,
    database: join(root, "workspace.sqlite"),
    staticKnowledge: join(root, "knowledge", "static"),
  };
}

export class WorkspaceStore {
  readonly paths: WorkspacePaths;
  readonly #database: Database;
  readonly #domainEvents: SqliteDomainEventStore;
  readonly #identity: WorkspaceIdentity;
  readonly #generateCandidateShortCode: () => string;
  readonly #now: () => number;
  #closed = false;

  private constructor(
    paths: WorkspacePaths,
    database: Database,
    identity: WorkspaceIdentity,
    now: () => number,
    generateCandidateShortCode: () => string,
  ) {
    this.#generateCandidateShortCode = generateCandidateShortCode;
    this.#now = now;
    this.paths = paths;
    this.#database = database;
    this.#domainEvents = new SqliteDomainEventStore(database, {
      installationId: identity.installationId,
      now,
    });
    this.#identity = identity;
  }

  static open(options: WorkspaceOpenOptions): WorkspaceStore {
    const workspaceId = requireUuid(options.workspaceId, "workspace id");
    const installationId = requireUuid(
      options.installationId,
      "installation id",
    );
    const paths = resolveWorkspacePaths(options.workspacesDir, workspaceId);
    ensurePrivateDirectory(options.workspacesDir);
    ensurePrivateDirectory(paths.root);
    ensurePrivateDirectory(join(paths.root, "knowledge"));
    ensurePrivateDirectory(paths.staticKnowledge);
    const database = new Database(paths.database, {
      create: true,
      strict: true,
    });
    try {
      chmodSync(paths.database, 0o600);
      database.exec("PRAGMA foreign_keys = ON");
      database.exec("PRAGMA busy_timeout = 5000");
      // G3 C9: every rewrite zeroes freed bytes, so erased text does not
      // survive in free pages of the workspace file.
      database.exec("PRAGMA secure_delete = ON");
      const generateCode = options.generateCandidateShortCode ?? randomCandidateShortCode;
      const now = (options.now ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0) {
        throw new Error("workspace clock must return a nonnegative integer");
      }
      database.transaction(() => {
        database.exec(`
          CREATE TABLE IF NOT EXISTS workspace_meta(
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            schema_version INTEGER NOT NULL,
            workspace_id TEXT NOT NULL,
            installation_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            maintained_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS conversation_messages(
            message_id TEXT PRIMARY KEY,
            retention_key TEXT,
            inbox_id TEXT,
            runtime_run_id TEXT,
            direction TEXT NOT NULL CHECK(direction IN ('inbound','assistant')),
            message_type TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            actor_display_name TEXT NOT NULL,
            text TEXT NOT NULL,
            occurred_at INTEGER NOT NULL,
            recorded_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            reply_state TEXT NOT NULL DEFAULT 'none'
              CHECK(reply_state IN ('none','awaiting','answered','failed'))
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_message_inbox
            ON conversation_messages(inbox_id) WHERE inbox_id IS NOT NULL;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_message_run
            ON conversation_messages(runtime_run_id)
            WHERE runtime_run_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_workspace_message_expiry
            ON conversation_messages(expires_at);
          CREATE TABLE IF NOT EXISTS static_bundles(
            bundle_id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            build_id TEXT NOT NULL,
            release_digest TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active','disabled')),
            revision INTEGER NOT NULL,
            segment_count INTEGER NOT NULL,
            imported_at INTEGER NOT NULL,
            active INTEGER NOT NULL CHECK(active IN (0,1)),
            UNIQUE(label, revision)
          );
          CREATE TABLE IF NOT EXISTS static_segments(
            bundle_id TEXT NOT NULL REFERENCES static_bundles(bundle_id),
            segment_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            section_id TEXT NOT NULL,
            segment_set TEXT NOT NULL,
            text TEXT NOT NULL,
            source_locator_json TEXT NOT NULL,
            content_digest TEXT NOT NULL,
            PRIMARY KEY(bundle_id, segment_id)
          );
          CREATE TABLE IF NOT EXISTS static_terms(
            bundle_id TEXT NOT NULL,
            term TEXT NOT NULL,
            segment_id TEXT NOT NULL,
            document_frequency INTEGER NOT NULL,
            PRIMARY KEY(bundle_id, term, segment_id),
            FOREIGN KEY(bundle_id, segment_id)
              REFERENCES static_segments(bundle_id, segment_id)
          );
          CREATE INDEX IF NOT EXISTS idx_workspace_static_term
            ON static_terms(term, bundle_id);
          CREATE TABLE IF NOT EXISTS knowledge_queries(
            query_id TEXT PRIMARY KEY,
            query_digest TEXT NOT NULL,
            bundle_revisions_json TEXT NOT NULL,
            selected_segments_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS dynamic_candidates(
            candidate_id TEXT PRIMARY KEY,
            source_runtime_run_id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL DEFAULT 'solution' CHECK(kind IN (
              'solution','decision','suggestion','issue'
            )),
            source_message_ids_json TEXT NOT NULL DEFAULT '[]',
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            content_digest TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending','active','rejected')),
            revision INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            activated_at INTEGER
          );
          CREATE TABLE IF NOT EXISTS dynamic_terms(
            candidate_id TEXT NOT NULL REFERENCES dynamic_candidates(candidate_id),
            term TEXT NOT NULL,
            PRIMARY KEY(candidate_id,term)
          );
          CREATE INDEX IF NOT EXISTS idx_dynamic_term ON dynamic_terms(term);
          CREATE TABLE IF NOT EXISTS coding_tasks(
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
              'runtime','aerie','qca'
            )),
            executor_identity TEXT NOT NULL DEFAULT '',
            delegate_json TEXT NOT NULL DEFAULT '',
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
          CREATE INDEX IF NOT EXISTS idx_coding_tasks_state
            ON coding_tasks(status,admitted_at,task_id);
          CREATE TABLE IF NOT EXISTS coding_task_runs(
            task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
            runtime_run_id TEXT NOT NULL,
            runtime_session_id TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('parent','child')),
            status TEXT NOT NULL,
            receipt_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(task_id,runtime_run_id)
          );
          CREATE TABLE IF NOT EXISTS coding_task_events(
            task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
            sequence INTEGER NOT NULL,
            event_type TEXT NOT NULL,
            detail_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(task_id,sequence)
          );
          CREATE TABLE IF NOT EXISTS coding_task_notifications(
            task_id TEXT PRIMARY KEY REFERENCES coding_tasks(task_id),
            state TEXT NOT NULL,
            attempt_count INTEGER NOT NULL,
            target_kind TEXT NOT NULL,
            provider_receipt TEXT NOT NULL DEFAULT '',
            last_error TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS coding_task_message_effects(
            task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
            kind TEXT NOT NULL CHECK(kind IN(
              'acceptance','completion_group','completion_direct'
            )),
            state TEXT NOT NULL CHECK(state IN(
              'pending','delivering','retry','delivered','failed'
            )),
            attempt_count INTEGER NOT NULL,
            content TEXT NOT NULL,
            content_digest TEXT NOT NULL,
            provider_receipt TEXT NOT NULL DEFAULT '',
            last_error TEXT NOT NULL DEFAULT '',
            revision INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(task_id,kind)
          );
          CREATE TABLE IF NOT EXISTS feedback_events(
            provider_event_id TEXT PRIMARY KEY,
            response_id TEXT NOT NULL,
            source_inbox_id TEXT NOT NULL,
            provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu')),
            actor_id TEXT NOT NULL,
            sentiment TEXT NOT NULL CHECK(sentiment IN ('positive','negative')),
            attempt_id TEXT,
            result_id TEXT,
            delivery_id TEXT,
            comment_content TEXT,
            comment_digest TEXT,
            occurred_at INTEGER NOT NULL,
            recorded_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS response_feedback(
            response_id TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            source_inbox_id TEXT NOT NULL,
            provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu')),
            sentiment TEXT NOT NULL CHECK(sentiment IN ('positive','negative')),
            attempt_id TEXT,
            result_id TEXT,
            delivery_id TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(response_id,actor_id)
          );
          CREATE TABLE IF NOT EXISTS dream_journal(
            dream_id TEXT PRIMARY KEY,
            dream_day TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL CHECK(status IN ('completed','skipped_empty','failed')),
            range_start_at INTEGER NOT NULL,
            range_end_at INTEGER NOT NULL,
            message_count INTEGER NOT NULL,
            chunk_count INTEGER NOT NULL,
            summary TEXT NOT NULL,
            entry_count INTEGER NOT NULL,
            runtime_run_ids_json TEXT NOT NULL,
            error_text TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS dream_state(
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            last_dream_day TEXT NOT NULL DEFAULT '',
            cursor_recorded_at INTEGER NOT NULL DEFAULT 0,
            cursor_message_id TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL
          );
        `);
        ensureDomainEventSchema(database);
        ensureIntakeProjectionSchema(database);
        const existing = database
          .query(
            "SELECT schema_version,workspace_id,installation_id FROM workspace_meta WHERE singleton=1",
          )
          .get() as WorkspaceMetaRow | null;
        if (existing === null) {
          ensureDynamicCandidateShortCodes(database, generateCode);
          ensureDreamLedgerSchema(database);
        ensureCodingTaskV2Schema(database, installationId, now);
          ensureMemorySchema(database, now);
          database.exec(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_message_retention_key
              ON conversation_messages(retention_key)
              WHERE retention_key IS NOT NULL;
          `);
          database
            .query(
              "INSERT INTO workspace_meta(singleton,schema_version,workspace_id,installation_id,created_at,maintained_at) VALUES(1,?,?,?,?,?)",
            )
            .run(
              WORKSPACE_SCHEMA_VERSION,
              workspaceId,
              installationId,
              now,
              now,
            );
          return;
        }
        if (
          ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, WORKSPACE_SCHEMA_VERSION].includes(existing.schema_version) ||
          existing.workspace_id !== workspaceId ||
          existing.installation_id !== installationId
        ) {
          throw new WorkspaceIdentityMismatchError(
            "workspace metadata does not match the installation",
          );
        }
        if (existing.schema_version < WORKSPACE_SCHEMA_VERSION) {
          if (existing.schema_version < 3) {
            const notificationColumns = database
              .query("PRAGMA table_info(coding_task_notifications)")
              .all() as Array<{ name: string }>;
            const names = new Set(notificationColumns.map((item) => item.name));
            if (!names.has("provider_receipt")) {
              database.exec(
                "ALTER TABLE coding_task_notifications ADD COLUMN provider_receipt TEXT NOT NULL DEFAULT ''",
              );
            }
            if (!names.has("revision")) {
              database.exec(
                "ALTER TABLE coding_task_notifications ADD COLUMN revision INTEGER NOT NULL DEFAULT 1",
              );
            }
          }
          if (existing.schema_version < 4) {
            const candidateColumns = database
              .query("PRAGMA table_info(dynamic_candidates)")
              .all() as Array<{ name: string }>;
            const names = new Set(candidateColumns.map((item) => item.name));
            if (!names.has("kind")) {
              database.exec(
                "ALTER TABLE dynamic_candidates ADD COLUMN kind TEXT NOT NULL DEFAULT 'solution'",
              );
            }
            if (!names.has("source_message_ids_json")) {
              database.exec(
                "ALTER TABLE dynamic_candidates ADD COLUMN source_message_ids_json TEXT NOT NULL DEFAULT '[]'",
              );
            }
          }
          if (existing.schema_version < 5) {
            const taskColumns = database
              .query("PRAGMA table_info(coding_tasks)")
              .all() as Array<{ name: string }>;
            const names = new Set(taskColumns.map((item) => item.name));
            const additions: Array<[string, string]> = [
              ["execution_mode", "TEXT NOT NULL DEFAULT 'background'"],
              ["task_brief_json", "TEXT NOT NULL DEFAULT '{}'"],
              ["task_brief_digest", "TEXT NOT NULL DEFAULT ''"],
              ["message_protocol_version", "INTEGER NOT NULL DEFAULT 1"],
              [
                "completion_delivery",
                "TEXT NOT NULL DEFAULT 'proactive_required'",
              ],
            ];
            for (const [name, definition] of additions) {
              if (!names.has(name)) {
                database.exec(
                  `ALTER TABLE coding_tasks ADD COLUMN ${name} ${definition}`,
                );
              }
            }
          }
          if (existing.schema_version < 6) {
            database.exec(`
              DROP INDEX IF EXISTS idx_coding_tasks_state;
              ALTER TABLE coding_task_runs RENAME TO coding_task_runs_v5;
              ALTER TABLE coding_task_events RENAME TO coding_task_events_v5;
              ALTER TABLE coding_task_notifications RENAME TO coding_task_notifications_v5;
              ALTER TABLE coding_task_message_effects RENAME TO coding_task_message_effects_v5;
              ALTER TABLE coding_tasks RENAME TO coding_tasks_v5;

              CREATE TABLE coding_tasks(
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
                execution_mode TEXT NOT NULL CHECK(execution_mode IN ('background','foreground')),
                task_brief_json TEXT NOT NULL,
                task_brief_digest TEXT NOT NULL,
                message_protocol_version INTEGER NOT NULL CHECK(message_protocol_version IN (1,2)),
                completion_delivery TEXT NOT NULL CHECK(completion_delivery IN (
                  'source_stream_pending','source_stream_delivered','proactive_required'
                )),
                status TEXT NOT NULL CHECK(status IN (
                  'queued','running','cancelling','waiting','partial',
                  'completed','failed','cancelled'
                )),
                executor_kind TEXT NOT NULL CHECK(executor_kind IN ('runtime','aerie')),
                executor_identity TEXT NOT NULL,
                attempt_count INTEGER NOT NULL,
                revision INTEGER NOT NULL,
                runtime_session_id TEXT NOT NULL,
                parent_runtime_run_id TEXT NOT NULL,
                resume_id TEXT NOT NULL,
                child_runtime_run_ids_json TEXT NOT NULL,
                integration_state TEXT NOT NULL CHECK(integration_state IN (
                  'pending','integrating','completed','conflict'
                )),
                result_text TEXT NOT NULL,
                error_text TEXT NOT NULL,
                notification_state TEXT NOT NULL CHECK(notification_state IN (
                  'pending','delivering','delivered','failed'
                )),
                public_projection_json TEXT NOT NULL,
                public_projection_digest TEXT NOT NULL,
                admitted_at INTEGER NOT NULL,
                started_at INTEGER,
                completed_at INTEGER,
                updated_at INTEGER NOT NULL
              );
              INSERT INTO coding_tasks(
                task_id,installation_id,source_inbox_id,connection_id,
                conversation_id,conversation_kind,actor_id,actor_display_name,
                request,request_digest,agent_id,agent_revision,agent_snapshot_json,
                agent_snapshot_digest,coding_workspace_id,coding_workspace_revision,
                coding_workspace_root_digest,authority_snapshot_json,execution_mode,
                task_brief_json,task_brief_digest,message_protocol_version,
                completion_delivery,status,executor_kind,executor_identity,
                attempt_count,revision,runtime_session_id,parent_runtime_run_id,
                resume_id,child_runtime_run_ids_json,integration_state,result_text,
                error_text,notification_state,public_projection_json,
                public_projection_digest,admitted_at,started_at,completed_at,updated_at
              )
              SELECT task_id,installation_id,source_inbox_id,connection_id,
                conversation_id,conversation_kind,actor_id,actor_display_name,
                request,request_digest,agent_id,agent_revision,agent_snapshot_json,
                agent_snapshot_digest,coding_workspace_id,coding_workspace_revision,
                coding_workspace_root_digest,authority_snapshot_json,execution_mode,
                task_brief_json,task_brief_digest,message_protocol_version,
                completion_delivery,status,'runtime','',attempt_count,revision,
                runtime_session_id,parent_runtime_run_id,'',child_runtime_run_ids_json,
                integration_state,result_text,error_text,notification_state,'{}','',
                admitted_at,started_at,completed_at,updated_at
              FROM coding_tasks_v5;
              CREATE INDEX idx_coding_tasks_state
                ON coding_tasks(status,admitted_at,task_id);

              CREATE TABLE coding_task_runs(
                task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
                runtime_run_id TEXT NOT NULL,
                runtime_session_id TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('parent','child')),
                status TEXT NOT NULL,
                receipt_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY(task_id,runtime_run_id)
              );
              INSERT INTO coding_task_runs(task_id,runtime_run_id,runtime_session_id,role,status,receipt_json,created_at,updated_at) SELECT task_id,runtime_run_id,runtime_session_id,role,status,receipt_json,created_at,updated_at FROM coding_task_runs_v5;
              CREATE TABLE coding_task_events(
                task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
                sequence INTEGER NOT NULL,
                event_type TEXT NOT NULL,
                detail_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY(task_id,sequence)
              );
              INSERT INTO coding_task_events SELECT * FROM coding_task_events_v5;
              CREATE TABLE coding_task_notifications(
                task_id TEXT PRIMARY KEY REFERENCES coding_tasks(task_id),
                state TEXT NOT NULL,
                attempt_count INTEGER NOT NULL,
                target_kind TEXT NOT NULL,
                provider_receipt TEXT NOT NULL,
                last_error TEXT NOT NULL,
                revision INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
              );
              INSERT INTO coding_task_notifications SELECT * FROM coding_task_notifications_v5;
              CREATE TABLE coding_task_message_effects(
                task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
                kind TEXT NOT NULL CHECK(kind IN(
                  'acceptance','completion_group','completion_direct'
                )),
                state TEXT NOT NULL CHECK(state IN(
                  'pending','delivering','retry','delivered','failed'
                )),
                attempt_count INTEGER NOT NULL,
                content TEXT NOT NULL,
                content_digest TEXT NOT NULL,
                provider_receipt TEXT NOT NULL,
                last_error TEXT NOT NULL,
                revision INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY(task_id,kind)
              );
              INSERT INTO coding_task_message_effects SELECT * FROM coding_task_message_effects_v5;
              DROP TABLE coding_task_runs_v5;
              DROP TABLE coding_task_events_v5;
              DROP TABLE coding_task_notifications_v5;
              DROP TABLE coding_task_message_effects_v5;
              DROP TABLE coding_tasks_v5;
            `);
          }
          if (existing.schema_version < 7) {
            const messageColumns = database
              .query("PRAGMA table_info(conversation_messages)")
              .all() as Array<{ name: string }>;
            if (!messageColumns.some((item) => item.name === "retention_key")) {
              database.exec(
                "ALTER TABLE conversation_messages ADD COLUMN retention_key TEXT",
              );
            }
            database.exec(`
              CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_message_retention_key
                ON conversation_messages(retention_key)
                WHERE retention_key IS NOT NULL;
            `);
          }
          if (existing.schema_version < 8) {
            database.exec(`
              CREATE TABLE IF NOT EXISTS feedback_events(
                provider_event_id TEXT PRIMARY KEY,
                response_id TEXT NOT NULL,
                source_inbox_id TEXT NOT NULL,
                provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu')),
                actor_id TEXT NOT NULL,
                sentiment TEXT NOT NULL CHECK(sentiment IN ('positive','negative')),
                occurred_at INTEGER NOT NULL,
                recorded_at INTEGER NOT NULL
              );
              CREATE TABLE IF NOT EXISTS response_feedback(
                response_id TEXT NOT NULL,
                actor_id TEXT NOT NULL,
                source_inbox_id TEXT NOT NULL,
                provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu')),
                sentiment TEXT NOT NULL CHECK(sentiment IN ('positive','negative')),
                updated_at INTEGER NOT NULL,
                PRIMARY KEY(response_id,actor_id)
              );
            `);
          }
          if (existing.schema_version < 10) {
            const feedbackColumns = database.query(
              "PRAGMA table_info(feedback_events)",
            ).all() as Array<{ name: string }>;
            const responseColumns = database.query(
              "PRAGMA table_info(response_feedback)",
            ).all() as Array<{ name: string }>;
            for (const column of ["attempt_id", "result_id", "delivery_id"]) {
              if (!feedbackColumns.some((item) => item.name === column)) {
                database.exec(`ALTER TABLE feedback_events ADD COLUMN ${column} TEXT`);
              }
              if (!responseColumns.some((item) => item.name === column)) {
                database.exec(`ALTER TABLE response_feedback ADD COLUMN ${column} TEXT`);
              }
            }
          }
          const feedbackColumns = database.query(
            "PRAGMA table_info(feedback_events)",
          ).all() as Array<{ name: string }>;
          for (const [column, type] of [
            ["comment_content", "TEXT"],
            ["comment_digest", "TEXT"],
          ] as const) {
            if (!feedbackColumns.some((item) => item.name === column)) {
              database.exec(`ALTER TABLE feedback_events ADD COLUMN ${column} ${type}`);
            }
          }
          if (existing.schema_version < 11) {
            retireLegacyPartialCodingTasks(database);
          }
          if (existing.schema_version < 14) {
            upgradeCodingDeliveryTerminalStatus(database);
          }
          if (existing.schema_version < 18) {
            const messageColumns = database
              .query("PRAGMA table_info(conversation_messages)")
              .all() as Array<{ name: string }>;
            if (!messageColumns.some((item) => item.name === "reply_state")) {
              database.exec(`
                ALTER TABLE conversation_messages
                  ADD COLUMN reply_state TEXT NOT NULL DEFAULT 'none'
                  CHECK(reply_state IN ('none','awaiting','answered','failed'))
              `);
            }
            database.exec(`
              CREATE INDEX IF NOT EXISTS idx_workspace_message_unanswered
                ON conversation_messages(recorded_at)
                WHERE direction='inbound' AND reply_state IN ('awaiting','failed');
            `);
          }
          if (existing.schema_version < 17) {
            const codingTasksSql = (database
              .query(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='coding_tasks'",
              )
              .get() as { sql: string } | null)?.sql ?? "";
            if (!codingTasksSql.includes("delegate_json")) {
              database.exec(`
                DROP INDEX IF EXISTS idx_coding_tasks_state;
                ALTER TABLE coding_task_runs RENAME TO coding_task_runs_v16;
                ALTER TABLE coding_task_events RENAME TO coding_task_events_v16;
                ALTER TABLE coding_task_notifications RENAME TO coding_task_notifications_v16;
                ALTER TABLE coding_task_message_effects RENAME TO coding_task_message_effects_v16;
                ALTER TABLE coding_tasks RENAME TO coding_tasks_v16;

                CREATE TABLE coding_tasks(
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
                    'runtime','aerie','qca'
                  )),
                  executor_identity TEXT NOT NULL DEFAULT '',
                  delegate_json TEXT NOT NULL DEFAULT '',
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
                INSERT INTO coding_tasks(
                  task_id,installation_id,source_inbox_id,connection_id,
                  conversation_id,conversation_kind,actor_id,actor_display_name,
                  request,request_digest,agent_id,agent_revision,agent_snapshot_json,
                  agent_snapshot_digest,coding_workspace_id,coding_workspace_revision,
                  coding_workspace_root_digest,authority_snapshot_json,execution_mode,
                  task_brief_json,task_brief_digest,message_protocol_version,
                  completion_delivery,status,executor_kind,executor_identity,
                  delegate_json,attempt_count,revision,runtime_session_id,
                  parent_runtime_run_id,resume_id,child_runtime_run_ids_json,
                  integration_state,result_text,error_text,notification_state,
                  public_projection_json,public_projection_digest,admitted_at,
                  started_at,completed_at,updated_at
                )
                SELECT task_id,installation_id,source_inbox_id,connection_id,
                  conversation_id,conversation_kind,actor_id,actor_display_name,
                  request,request_digest,agent_id,agent_revision,agent_snapshot_json,
                  agent_snapshot_digest,coding_workspace_id,coding_workspace_revision,
                  coding_workspace_root_digest,authority_snapshot_json,execution_mode,
                  task_brief_json,task_brief_digest,message_protocol_version,
                  completion_delivery,status,executor_kind,executor_identity,
                  '',attempt_count,revision,runtime_session_id,
                  parent_runtime_run_id,resume_id,child_runtime_run_ids_json,
                  integration_state,result_text,error_text,notification_state,
                  public_projection_json,public_projection_digest,admitted_at,
                  started_at,completed_at,updated_at
                FROM coding_tasks_v16;
                CREATE INDEX idx_coding_tasks_state
                  ON coding_tasks(status,admitted_at,task_id);

                CREATE TABLE coding_task_runs(
                  task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
                  runtime_run_id TEXT NOT NULL,
                  runtime_session_id TEXT NOT NULL,
                  role TEXT NOT NULL CHECK(role IN ('parent','child')),
                  status TEXT NOT NULL,
                  receipt_json TEXT NOT NULL,
                  created_at INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL,
                  PRIMARY KEY(task_id,runtime_run_id)
                );
                INSERT INTO coding_task_runs(
                  task_id,runtime_run_id,runtime_session_id,role,status,
                  receipt_json,created_at,updated_at
                )
                SELECT task_id,runtime_run_id,runtime_session_id,role,status,
                  receipt_json,created_at,updated_at
                FROM coding_task_runs_v16;
                CREATE TABLE coding_task_events(
                  task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
                  sequence INTEGER NOT NULL,
                  event_type TEXT NOT NULL,
                  detail_json TEXT NOT NULL,
                  created_at INTEGER NOT NULL,
                  PRIMARY KEY(task_id,sequence)
                );
                INSERT INTO coding_task_events(
                  task_id,sequence,event_type,detail_json,created_at
                )
                SELECT task_id,sequence,event_type,detail_json,created_at
                FROM coding_task_events_v16;
                CREATE TABLE coding_task_notifications(
                  task_id TEXT PRIMARY KEY REFERENCES coding_tasks(task_id),
                  state TEXT NOT NULL,
                  attempt_count INTEGER NOT NULL,
                  target_kind TEXT NOT NULL,
                  provider_receipt TEXT NOT NULL DEFAULT '',
                  last_error TEXT NOT NULL,
                  revision INTEGER NOT NULL DEFAULT 1,
                  updated_at INTEGER NOT NULL
                );
                INSERT INTO coding_task_notifications(
                  task_id,state,attempt_count,target_kind,provider_receipt,
                  last_error,revision,updated_at
                )
                SELECT task_id,state,attempt_count,target_kind,provider_receipt,
                  last_error,revision,updated_at
                FROM coding_task_notifications_v16;
                CREATE TABLE coding_task_message_effects(
                  task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
                  kind TEXT NOT NULL CHECK(kind IN(
                    'acceptance','completion_group','completion_direct'
                  )),
                  state TEXT NOT NULL CHECK(state IN(
                    'pending','delivering','retry','delivered','failed'
                  )),
                  attempt_count INTEGER NOT NULL,
                  content TEXT NOT NULL,
                  content_digest TEXT NOT NULL,
                  provider_receipt TEXT NOT NULL DEFAULT '',
                  last_error TEXT NOT NULL DEFAULT '',
                  revision INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL,
                  PRIMARY KEY(task_id,kind)
                );
                INSERT INTO coding_task_message_effects(
                  task_id,kind,state,attempt_count,content,content_digest,
                  provider_receipt,last_error,revision,updated_at
                )
                SELECT task_id,kind,state,attempt_count,content,content_digest,
                  provider_receipt,last_error,revision,updated_at
                FROM coding_task_message_effects_v16;
                DROP TABLE coding_task_runs_v16;
                DROP TABLE coding_task_events_v16;
                DROP TABLE coding_task_notifications_v16;
                DROP TABLE coding_task_message_effects_v16;
                DROP TABLE coding_tasks_v16;
              `);
            }
          }
          ensureDynamicCandidateShortCodes(database, generateCode);
          database
            .query(
              "UPDATE workspace_meta SET schema_version=?,maintained_at=? WHERE singleton=1",
            )
            .run(WORKSPACE_SCHEMA_VERSION, now);
        }
        ensureDreamLedgerSchema(database);
        ensureCodingTaskV2Schema(database, installationId, now);
        ensureMemorySchema(database, now);
        // Created here because both a fresh database and a migrated one have
        // reply_state by now; the base schema block runs before the ALTER.
        database.exec(`
          CREATE INDEX IF NOT EXISTS idx_workspace_message_unanswered
            ON conversation_messages(recorded_at)
            WHERE direction='inbound' AND reply_state IN ('awaiting','failed');
        `);
        clearLegacyMigrationQuality(database);
      }).immediate();
      chmodSync(paths.database, 0o600);
      return new WorkspaceStore(paths, database, {
        workspaceId,
        installationId,
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
      }, options.now ?? Date.now, generateCode);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  identity(): WorkspaceIdentity {
    return { ...this.#identity };
  }

  domainEvents(): SqliteDomainEventStore {
    this.#assertOpen();
    return this.#domainEvents;
  }

  projectionRunner(): ProjectionRunner {
    this.#assertOpen();
    return new ProjectionRunner(this.#database, this.#domainEvents);
  }

  projectionDigest(projector: EventProjector): string {
    this.#assertOpen();
    return projector.digest(this.#database);
  }

  listCodingDomainEvents(taskId: string): DomainEventEnvelope[] {
    this.#assertOpen();
    if (taskId.trim() === "") throw new Error("coding task id is required");
    const attempts = new Set(
      this.listCodingTaskAttempts(taskId).map((attempt) => attempt.attemptId),
    );
    const deliveries = new Set<string>();
    for (const attemptId of attempts) {
      for (const delivery of this.listCodingTaskDeliveries(attemptId)) {
        deliveries.add(delivery.deliveryId);
      }
    }
    const selected: DomainEventEnvelope[] = [];
    let position = 0;
    while (true) {
      const page = this.#domainEvents.readAfter(position, 500);
      if (page.length === 0) break;
      for (const event of page) {
        const payload = typeof event.payload === "object" && event.payload !== null
          ? event.payload as Record<string, unknown>
          : {};
        const feedback = typeof payload.feedback === "object" && payload.feedback !== null
          ? payload.feedback as Record<string, unknown>
          : {};
        if (
          (event.aggregateType === "coding_task" && event.aggregateId === taskId) ||
          (event.aggregateType === "coding_attempt" && attempts.has(event.aggregateId)) ||
          (event.aggregateType === "coding_delivery" && deliveries.has(event.aggregateId)) ||
          (event.aggregateType === "coding_feedback" &&
            attempts.has(String(feedback.attemptId ?? ""))) ||
          event.correlationId === taskId
        ) selected.push(event);
      }
      position = page.at(-1)!.globalPosition;
    }
    return selected;
  }

  recordFeedback(input: {
    providerEventId: string;
    responseId: string;
    sourceInboxId: string;
    provider: "dingtalk" | "feishu";
    actorId: string;
    sentiment: "positive" | "negative";
    attemptId?: string | null;
    resultId?: string | null;
    deliveryId?: string | null;
    comment?: string | null;
    occurredAt: number;
    recordedAt: number;
  }): { inserted: boolean; current: ResponseFeedbackRecord } {
    this.#assertOpen();
    for (const value of [
      input.providerEventId,
      input.responseId,
      input.sourceInboxId,
      input.actorId,
    ]) {
      if (value.trim() === "") throw new Error("feedback identity is required");
    }
    if (
      !Number.isSafeInteger(input.occurredAt) ||
      input.occurredAt < 0 ||
      !Number.isSafeInteger(input.recordedAt) ||
      input.recordedAt < 0
    ) {
      throw new Error("feedback time is invalid");
    }
    return this.#database.transaction(() => {
      const inserted = this.#database
        .query(
          `INSERT INTO feedback_events(
             provider_event_id,response_id,source_inbox_id,provider,actor_id,
             sentiment,attempt_id,result_id,delivery_id,comment_content,
             comment_digest,occurred_at,recorded_at
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_event_id) DO NOTHING`,
        )
        .run(
          input.providerEventId,
          input.responseId,
          input.sourceInboxId,
          input.provider,
          input.actorId,
          input.sentiment,
          input.attemptId ?? null,
          input.resultId ?? null,
          input.deliveryId ?? null,
          input.comment?.trim().slice(0, 2_000) || null,
          input.comment?.trim() ? sha256Text(input.comment.trim().slice(0, 2_000)) : null,
          input.occurredAt,
          input.recordedAt,
        );
      if (Number(inserted.changes) === 1) {
        this.#database
          .query(
            `INSERT INTO response_feedback(
               response_id,actor_id,source_inbox_id,provider,sentiment,
               attempt_id,result_id,delivery_id,updated_at
             ) VALUES(?,?,?,?,?,?,?,?,?)
             ON CONFLICT(response_id,actor_id) DO UPDATE SET
               source_inbox_id=excluded.source_inbox_id,
               provider=excluded.provider,
               sentiment=excluded.sentiment,
               attempt_id=excluded.attempt_id,
               result_id=excluded.result_id,
               delivery_id=excluded.delivery_id,
               updated_at=excluded.updated_at`,
          )
          .run(
            input.responseId,
            input.actorId,
            input.sourceInboxId,
            input.provider,
            input.sentiment,
            input.attemptId ?? null,
            input.resultId ?? null,
            input.deliveryId ?? null,
            input.recordedAt,
          );
      }
      const row = this.#database
        .query(
          "SELECT * FROM response_feedback WHERE response_id=? AND actor_id=?",
        )
        .get(input.responseId, input.actorId) as {
          response_id: string;
          source_inbox_id: string;
          provider: "dingtalk" | "feishu";
          actor_id: string;
          sentiment: "positive" | "negative";
          attempt_id: string | null;
          result_id: string | null;
          delivery_id: string | null;
          updated_at: number;
        } | null;
      if (row === null) throw new Error("feedback replay target is missing");
      return {
        inserted: Number(inserted.changes) === 1,
        current: {
          responseId: row.response_id,
          sourceInboxId: row.source_inbox_id,
          provider: row.provider,
          actorId: row.actor_id,
          sentiment: row.sentiment,
          attemptId: row.attempt_id,
          resultId: row.result_id,
          deliveryId: row.delivery_id,
          updatedAt: row.updated_at,
        },
      };
    }).immediate();
  }

  getResponseFeedback(
    responseId: string,
    actorId: string,
  ): ResponseFeedbackRecord | null {
    this.#assertOpen();
    const row = this.#database.query(
      `SELECT * FROM response_feedback WHERE response_id=? AND actor_id=?`,
    ).get(responseId, actorId) as {
      response_id: string;
      source_inbox_id: string;
      provider: "dingtalk" | "feishu";
      actor_id: string;
      sentiment: "positive" | "negative";
      attempt_id: string | null;
      result_id: string | null;
      delivery_id: string | null;
      updated_at: number;
    } | null;
    return row === null
      ? null
      : {
          responseId: row.response_id,
          sourceInboxId: row.source_inbox_id,
          provider: row.provider,
          actorId: row.actor_id,
          sentiment: row.sentiment,
          attemptId: row.attempt_id,
          resultId: row.result_id,
          deliveryId: row.delivery_id,
          updatedAt: row.updated_at,
        };
  }

  listFeedbackEvents(deliveryId: string): FeedbackEventRecord[] {
    this.#assertOpen();
    if (deliveryId.trim() === "") throw new Error("feedback delivery id is required");
    return (this.#database.query(
      `SELECT * FROM feedback_events WHERE delivery_id=?
       ORDER BY occurred_at,recorded_at,provider_event_id`,
    ).all(deliveryId) as Array<{
      provider_event_id: string;
      response_id: string;
      source_inbox_id: string;
      provider: "dingtalk" | "feishu";
      actor_id: string;
      sentiment: "positive" | "negative";
      attempt_id: string | null;
      result_id: string | null;
      delivery_id: string | null;
      comment_content: string | null;
      comment_digest: string | null;
      occurred_at: number;
      recorded_at: number;
    }>).map((row) => ({
      providerEventId: row.provider_event_id,
      responseId: row.response_id,
      sourceInboxId: row.source_inbox_id,
      provider: row.provider,
      actorId: row.actor_id,
      sentiment: row.sentiment,
      attemptId: row.attempt_id,
      resultId: row.result_id,
      deliveryId: row.delivery_id,
      comment: row.comment_content,
      commentDigest: row.comment_digest,
      occurredAt: Number(row.occurred_at),
      recordedAt: Number(row.recorded_at),
      updatedAt: Number(row.recorded_at),
    }));
  }

  count(table: string): number {
    this.#assertOpen();
    if (!COUNTABLE_TABLES.has(table)) throw new Error("workspace table is not countable");
    const row = this.#database.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number;
    };
    return Number(row.count);
  }

  retainInboundMessage(input: {
    inboxId: string;
    messageType: string;
    actorId: string;
    actorDisplayName: string;
    text: string;
    occurredAt: number;
    recordedAt: number;
    expectsReply?: boolean;
    /** From ChannelEvent.senderKind / humanTriggeredEvent; history is 'unknown'. */
    actorKind?: "human" | "bot" | "unknown";
  }): void {
    this.#retainMessage({
      ...input,
      messageId: crypto.randomUUID(),
      retentionKey: `inbound:${input.inboxId}`,
      runtimeRunId: null,
      direction: "inbound",
      replyState: input.expectsReply === true ? "awaiting" : "none",
    });
  }

  retainAssistantMessage(input: {
    runtimeRunId: string;
    actorId: string;
    actorDisplayName: string;
    text: string;
    recordedAt: number;
    messageType?: string;
    /**
     * L6: the source epoch of the Run that produced this text (lineage), the
     * intake input epoch, or the current epoch for host-rendered control
     * text. Omitted means unknown and the row never feeds learning (L2(c)).
     */
    sourceForgetEpoch?: number | null;
    /** C5: memory entries this host prompt quotes. */
    memoryRefs?: readonly string[];
    /** The inbox whose outbound/card carried this prompt (registry-side redaction). */
    promptInboxId?: string;
  }): void {
    this.#retainMessage({
      ...input,
      messageId: crypto.randomUUID(),
      retentionKey: input.promptInboxId === undefined ? null : `prompt:${input.promptInboxId}`,
      inboxId: null,
      direction: "assistant",
      messageType: input.messageType ?? "text",
      occurredAt: input.recordedAt,
    });
  }

  retainAnnouncementMessage(input: {
    announcementId: string;
    targetId: string;
    agentId: string;
    agentDisplayName: string;
    text: string;
    recordedAt: number;
    /** Operator broadcasts: the current epoch; Agent requests: the requesting Run's epoch. */
    sourceForgetEpoch?: number | null;
    /** C5 (M5): entries a memory digest listed; a forget deletes this copy. */
    memoryRefs?: readonly string[];
  }): boolean {
    return this.#retainMessage({
      ...(input.memoryRefs === undefined ? {} : { memoryRefs: input.memoryRefs }),
      sourceForgetEpoch: input.sourceForgetEpoch ?? null,
      messageId: crypto.randomUUID(),
      retentionKey: `announcement:${input.announcementId}:${input.targetId}`,
      inboxId: null,
      runtimeRunId: `announcement:${input.announcementId}`,
      direction: "assistant",
      messageType: "announcement",
      actorId: input.agentId,
      actorDisplayName: input.agentDisplayName,
      text: input.text,
      occurredAt: input.recordedAt,
      recordedAt: input.recordedAt,
    });
  }

  /**
   * M5 digest copy after a successful send (Codex review B1). The sent text
   * was rendered before the send; a forget may have run while the send was
   * in flight. In one IMMEDIATE transaction (serialized with forget) the
   * copy is kept only if none of the listed entries is forgotten or gone,
   * and it never gets an epoch label: host rendering of pending entries is
   * not a learning input, and text captured before a forget must not be
   * relabelled with the current epoch. Returns whether a copy was kept.
   */
  retainDigestAnnouncementMessage(input: {
    announcementId: string;
    targetId: string;
    agentId: string;
    agentDisplayName: string;
    text: string;
    recordedAt: number;
    candidateIds: readonly string[];
  }): { retained: boolean; reason: "retained" | "entry_forgotten" | "duplicate" } {
    this.#assertOpen();
    return this.#database.transaction(() => {
      const read = this.#database.query("SELECT status FROM dynamic_candidates WHERE candidate_id=?");
      for (const id of input.candidateIds) {
        const row = read.get(id) as { status: string } | null;
        if (row === null || row.status === "forgotten") return { retained: false, reason: "entry_forgotten" as const };
      }
      const inserted = this.#retainMessage({
        sourceForgetEpoch: null,
        memoryRefs: input.candidateIds,
        messageId: crypto.randomUUID(),
        retentionKey: `announcement:${input.announcementId}:${input.targetId}`,
        inboxId: null,
        runtimeRunId: `announcement:${input.announcementId}`,
        direction: "assistant",
        messageType: "announcement",
        actorId: input.agentId,
        actorDisplayName: input.agentDisplayName,
        text: input.text,
        occurredAt: input.recordedAt,
        recordedAt: input.recordedAt,
      });
      return { retained: inserted, reason: inserted ? "retained" as const : "duplicate" as const };
    }).immediate();
  }

  retainFeedbackMessage(input: {
    providerEventId: string;
    actorId: string;
    sentiment: "positive" | "negative";
    occurredAt: number;
    recordedAt: number;
  }): void {
    this.#retainMessage({
      messageId: crypto.randomUUID(),
      retentionKey: `coding-feedback:${input.providerEventId}`,
      inboxId: null,
      runtimeRunId: null,
      direction: "inbound",
      messageType: "feedback",
      actorId: input.actorId,
      actorDisplayName: "用户反馈",
      text: input.sentiment === "positive" ? "用户反馈：👍" : "用户反馈：👎",
      occurredAt: input.occurredAt,
      recordedAt: input.recordedAt,
    });
  }

  retainAssistantContextOnce(input: {
    retentionKey: string;
    runtimeRunId: string;
    actorId: string;
    actorDisplayName: string;
    text: string;
    recordedAt: number;
    sourceForgetEpoch?: number | null;
  }): boolean {
    if (input.retentionKey.trim() === "") {
      throw new Error("retained context key is required");
    }
    return this.#retainMessage({
      ...input,
      messageId: crypto.randomUUID(),
      inboxId: null,
      direction: "assistant",
      messageType: "coding_context",
      occurredAt: input.recordedAt,
    });
  }

  listConversationMessages(): ConversationMessageRecord[] {
    this.#assertOpen();
    return (
      this.#database
        .query(
          `SELECT * FROM conversation_messages
           ORDER BY recorded_at,
             CASE direction WHEN 'inbound' THEN 0 ELSE 1 END,
             message_id`,
        )
        .all() as ConversationMessageRow[]
    ).map((row) => ({
      messageId: row.message_id,
      retentionKey: row.retention_key,
      inboxId: row.inbox_id,
      runtimeRunId: row.runtime_run_id,
      direction: row.direction,
      messageType: row.message_type,
      actorId: row.actor_id,
      actorDisplayName: row.actor_display_name,
      text: row.text,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      expiresAt: row.expires_at,
    }));
  }

  /** Recent original inboxes in retention order, bounded by the current turn. */
  listRecentInboundMessageIdsBefore(input: {
    inboxId: string;
    actorId: string;
    limit?: number;
  }): string[] {
    this.#assertOpen();
    const limit = input.limit ?? 12;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("recent message limit must be between 1 and 100");
    }
    // A dispatcher tick gives multiple turns the same recorded_at. rowid keeps
    // their actual insertion order instead of ordering random message UUIDs.
    const rows = this.#database.query(
      `SELECT inbox_id FROM (
         SELECT rowid AS retained_order, inbox_id, actor_id, direction
         FROM conversation_messages
         WHERE rowid < (SELECT rowid FROM conversation_messages WHERE inbox_id = ?)
         ORDER BY rowid DESC LIMIT ?
       ) WHERE direction = 'inbound' AND actor_id = ? AND inbox_id IS NOT NULL
       ORDER BY retained_order DESC`,
    ).all(input.inboxId, limit, input.actorId) as Array<{ inbox_id: string }>;
    return rows.map(row => row.inbox_id);
  }

  listRecentConversationMessages(limit = 12): ConversationMessageRecord[] {
    this.#assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("recent message limit must be between 1 and 100");
    }
    return (
      this.#database
        .query(
          `SELECT * FROM (
             SELECT * FROM conversation_messages
             ORDER BY recorded_at DESC,
               CASE direction WHEN 'inbound' THEN 0 ELSE 1 END DESC,
               message_id DESC
             LIMIT ?
           )
           ORDER BY recorded_at,
             CASE direction WHEN 'inbound' THEN 0 ELSE 1 END,
             message_id`,
        )
        .all(limit) as ConversationMessageRow[]
    ).map((row) => ({
      messageId: row.message_id,
      retentionKey: row.retention_key,
      inboxId: row.inbox_id,
      runtimeRunId: row.runtime_run_id,
      direction: row.direction,
      messageType: row.message_type,
      actorId: row.actor_id,
      actorDisplayName: row.actor_display_name,
      text: row.text,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      expiresAt: row.expires_at,
    }));
  }

  listUnansweredRequestMessages(input: {
    limit?: number;
    notBefore?: number;
    excludeInboxId?: string;
  } = {}): UnansweredRequestRecord[] {
    this.#assertOpen();
    const limit = input.limit ?? 8;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new Error("unanswered request limit must be between 1 and 50");
    }
    const notBefore = input.notBefore ?? 0;
    if (!Number.isSafeInteger(notBefore) || notBefore < 0) {
      throw new Error("unanswered request window is invalid");
    }
    return (
      this.#database
        .query(
          `SELECT * FROM (
             SELECT * FROM conversation_messages
             WHERE direction='inbound'
               AND reply_state IN ('awaiting','failed')
               AND recorded_at>=?1
               AND (?2='' OR inbox_id IS NULL OR inbox_id<>?2)
             ORDER BY recorded_at DESC,message_id DESC
             LIMIT ?3
           ) ORDER BY recorded_at,message_id`,
        )
        .all(notBefore, input.excludeInboxId ?? "", limit) as ConversationMessageRow[]
    ).map((row) => ({
      messageId: row.message_id,
      inboxId: row.inbox_id,
      actorDisplayName: row.actor_display_name,
      text: row.text,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      replyState: row.reply_state === "failed" ? "failed" : "awaiting",
    }));
  }

  markInboundMessageReplied(inboxId: string): void {
    this.#setInboundReplyState(inboxId, "answered");
  }

  markInboundMessageReplyFailed(inboxId: string): void {
    this.#setInboundReplyState(inboxId, "failed");
  }

  listRecentCodingContexts(limit = 8): ConversationMessageRecord[] {
    this.#assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new Error("coding context limit must be between 1 and 50");
    }
    return (
      this.#database
        .query(
          `SELECT * FROM (
             SELECT * FROM conversation_messages
             WHERE direction='assistant' AND message_type='coding_context'
             ORDER BY recorded_at DESC,message_id DESC
             LIMIT ?
           ) ORDER BY recorded_at,message_id`,
        )
        .all(limit) as ConversationMessageRow[]
    ).map((row) => ({
      messageId: row.message_id,
      retentionKey: row.retention_key,
      inboxId: row.inbox_id,
      runtimeRunId: row.runtime_run_id,
      direction: row.direction,
      messageType: row.message_type,
      actorId: row.actor_id,
      actorDisplayName: row.actor_display_name,
      text: row.text,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      expiresAt: row.expires_at,
    }));
  }

  purgeExpiredMessages(now: number): number {
    this.#assertOpen();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("purge time is invalid");
    return this.#database.transaction(() => {
      const changed = this.#database
        .query("DELETE FROM conversation_messages WHERE expires_at<=?")
        .run(now);
      this.#database
        .query("UPDATE workspace_meta SET maintained_at=? WHERE singleton=1")
        .run(now);
      return Number(changed.changes);
    }).immediate();
  }

  listConversationMessagesSince(cursor: {
    recordedAt: number;
    messageId: string;
  }): ConversationMessageRecord[] {
    this.#assertOpen();
    return (
      this.#database
        .query(
          `SELECT * FROM conversation_messages
           WHERE recorded_at > ?1 OR (recorded_at = ?1 AND message_id > ?2)
           ORDER BY recorded_at, message_id`,
        )
        .all(cursor.recordedAt, cursor.messageId) as ConversationMessageRow[]
    ).map((row) => ({
      messageId: row.message_id,
      retentionKey: row.retention_key,
      inboxId: row.inbox_id,
      runtimeRunId: row.runtime_run_id,
      direction: row.direction,
      messageType: row.message_type,
      actorId: row.actor_id,
      actorDisplayName: row.actor_display_name,
      text: row.text,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      expiresAt: row.expires_at,
    }));
  }

  dreamLedger(): DreamLedger { this.#assertOpen(); return new DreamLedger(this.#database, this.#identity.installationId); }
  listDreamChunks() { return this.dreamLedger().list(); }
  rebuildDreamJournal(day?: string): void { this.dreamLedger().rebuild(day); }

  getDreamState(): DreamState {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT * FROM dream_state WHERE singleton=1")
      .get() as DreamStateRow | null;
    if (row === null) {
      return { lastDreamDay: "", cursorRecordedAt: 0, cursorMessageId: "" };
    }
    return {
      lastDreamDay: row.last_dream_day,
      cursorRecordedAt: row.cursor_recorded_at,
      cursorMessageId: row.cursor_message_id,
    };
  }

  /** B4: puts the scheduler's `last_dream_day` guard back after a manual Dream (which advanced it) so the scheduled run is not cancelled. */
  restoreLastDreamDay(day: string): void {
    this.#assertOpen();
    this.#database.query("UPDATE dream_state SET last_dream_day=? WHERE singleton=1").run(day);
  }

  recordDreamOutcome(input: {
    journal: Omit<DreamJournalRecord, "dreamId" | "createdAt">;
    cursor: { recordedAt: number; messageId: string } | null;
    now: number;
  }): DreamJournalRecord {
    this.#assertOpen();
    return this.#database.transaction(() => {
      this.#database
        .query(
          `INSERT INTO dream_journal(
             dream_id,dream_day,status,range_start_at,range_end_at,
             message_count,chunk_count,summary,entry_count,
             runtime_run_ids_json,error_text,created_at
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(dream_day,legacy) DO NOTHING`,
        )
        .run(
          crypto.randomUUID(),
          input.journal.dreamDay,
          input.journal.status,
          input.journal.rangeStartAt,
          input.journal.rangeEndAt,
          input.journal.messageCount,
          input.journal.chunkCount,
          input.journal.summary,
          input.journal.entryCount,
          JSON.stringify(input.journal.runtimeRunIds),
          input.journal.errorText,
          input.now,
        );
      const state = this.getDreamState();
      const cursor = input.cursor ?? {
        recordedAt: state.cursorRecordedAt,
        messageId: state.cursorMessageId,
      };
      this.#database
        .query(
          `INSERT INTO dream_state(
             singleton,last_dream_day,cursor_recorded_at,cursor_message_id,updated_at
           ) VALUES(1,?,?,?,?)
           ON CONFLICT(singleton) DO UPDATE SET
             last_dream_day=excluded.last_dream_day,
             cursor_recorded_at=excluded.cursor_recorded_at,
             cursor_message_id=excluded.cursor_message_id,
             updated_at=excluded.updated_at`,
        )
        .run(
          input.journal.dreamDay,
          cursor.recordedAt,
          cursor.messageId,
          input.now,
        );
      return this.getDreamJournal(input.journal.dreamDay)!;
    }).immediate();
  }

  listDreamJournal(limit = 30): DreamJournalRecord[] {
    this.#assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("dream journal limit is invalid");
    }
    return (
      this.#database
        .query("SELECT * FROM dream_journal ORDER BY dream_day DESC,legacy LIMIT ?")
        .all(limit) as DreamJournalRow[]
    ).map((row) => this.#dreamJournalFromRow(row));
  }

  getDreamJournal(dreamDay: string): DreamJournalRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT * FROM dream_journal WHERE dream_day=? ORDER BY legacy LIMIT 1")
      .get(dreamDay) as DreamJournalRow | null;
    return row === null ? null : this.#dreamJournalFromRow(row);
  }

  #dreamJournalFromRow(row: DreamJournalRow): DreamJournalRecord {
    return {
      ...(row.legacy === 1 ? {legacy:true} : {}),
      dreamId: row.dream_id,
      dreamDay: row.dream_day,
      status: row.status,
      rangeStartAt: row.range_start_at,
      rangeEndAt: row.range_end_at,
      messageCount: row.message_count,
      chunkCount: row.chunk_count,
      summary: row.summary,
      entryCount: row.entry_count,
      runtimeRunIds: JSON.parse(row.runtime_run_ids_json) as string[],
      errorText: row.error_text,
      createdAt: row.created_at,
    };
  }

  completedAssistantCount(): number {
    this.#assertOpen();
    const row = this.#database
      .query(
        "SELECT COUNT(*) AS count FROM conversation_messages WHERE direction='assistant' AND message_type='text'",
      )
      .get() as { count: number };
    return Number(row.count);
  }

  inboundMessageCount(): number {
    this.#assertOpen();
    const row = this.#database
      .query(
        "SELECT COUNT(*) AS count FROM conversation_messages WHERE direction='inbound' AND message_type='text'",
      )
      .get() as { count: number };
    return Number(row.count);
  }

  /** L1/L4: run several reads against one consistent snapshot. */
  readConsistent<T>(read: () => T): T {
    this.#assertOpen();
    return this.#database.transaction(read)();
  }

  inboundMessageId(inboxId: string): string | null {
    this.#assertOpen();
    const row = this.#database.query("SELECT message_id FROM conversation_messages WHERE inbox_id=? AND direction='inbound'")
      .get(inboxId) as { message_id: string } | null;
    return row?.message_id ?? null;
  }

  /** Mode A outbox worker over this workspace (handlers by command kind). */
  memoryOutbox(registry: OutboxRegistryPort, handlers: ReadonlyMap<string, OutboxHandler> = new Map(),
    settlers: ReadonlyMap<string, OutboxSettler> = this.memoryOutboxSettlers()): MemoryOutboxWorker {
    this.#assertOpen();
    return new MemoryOutboxWorker(this.#database, registry, handlers, settlers);
  }

  /** Mode A step 4 for the kinds whose registry result changes workspace state (M5). */
  memoryOutboxSettlers(): ReadonlyMap<string, OutboxSettler> {
    return new Map([["memory_digest", memoryDigestSettler]]);
  }

  /** M5: the digest body for a `memory_digest` command, rendered from current entry text. */
  renderMemoryDigest(payload: Record<string, unknown>): string | null {
    this.#assertOpen();
    return this.memoryDigests().render(payload);
  }

  /** M5 daily digest rows of this installation. */
  memoryDigests(): MemoryDigestStore {
    this.#assertOpen();
    return new MemoryDigestStore(this.#database, this.#identity.installationId);
  }

  /** M5 operation proposals (memory_actions). */
  memoryActions(): MemoryActionService {
    this.#assertOpen();
    return new MemoryActionService(this.#database, this.memory(), this.#now);
  }

  deadMemoryCommandIds(): string[] {
    this.#assertOpen();
    return (this.#database.query("SELECT command_id FROM memory_outbox WHERE status='dead' ORDER BY command_id")
      .all() as { command_id: string }[]).map((row) => row.command_id);
  }

  /** Test seam: enqueue a mode A command in its own workspace transaction. */
  enqueueMemoryCommandForTest(input: { commandId: string; kind: string; payload: Record<string, unknown>; now: number }): void {
    this.#assertOpen();
    this.#database.transaction(() => enqueueMemoryCommand(this.#database, input)).immediate();
  }

  /** M2-b: the only write path for memory entries. */
  /** M4 injection snapshot and tool reads over this workspace. */
  memoryInjections(): MemoryInjectionStore {
    this.#assertOpen();
    const memory = this.memory();
    return new MemoryInjectionStore(this.#database, this.#now, (id) => memory.get(id), (actorId) => memory.memberSettings(actorId), this.memoryScopeKind(),
      (ids, now) => { memory.renewObservations(ids, now); memory.markUsed(ids, now); });
  }

  /** Group chat G3: provenance and `shareable` of this store's entries (sidecar table, no entry text). */
  groupMeta(): GroupMemoryMeta {
    this.#assertOpen();
    return new GroupMemoryMeta(this.#database);
  }

  /** Group chat G3: the group Dream stage's candidates, nightly group reports and per-group owner settings (Agent L2 store). */
  groupCandidates(): GroupCandidateStore {
    this.#assertOpen();
    return new GroupCandidateStore(this.#database);
  }

  /** Outcome memory: per-target failure counters (workspace 28). */
  outcomeIndex(): OutcomeIndex {
    this.#assertOpen();
    return new OutcomeIndex(this.#database);
  }

  /** "personal" when the workspace carries a personal-memory scope marker (design 15), else "group". */
  memoryScopeKind(): MemoryScopeKind {
    return memoryScopeKindOf(this.paths.root);
  }

  memory(): MemoryLifecycleService {
    this.#assertOpen();
    return new MemoryLifecycleService(
      this.#database,
      this.#identity.installationId,
      this.#now,
      (database) => allocateCandidateShortCode(database, this.#generateCandidateShortCode),
      () => this.memoryScopeKind() === "personal",
    );
  }

  getDynamicCandidate(candidateId: string): MemoryEntry | null {
    this.#assertOpen();
    return this.memory().get(candidateId);
  }

  listDynamicCandidates(): MemoryEntry[] {
    this.#assertOpen();
    return this.memory().list();
  }

  /** L8: the source epoch frozen on the logical coding task at admission. */
  /** Codex D3: the binding epoch frozen at task admission; null for tasks admitted before it existed. */
  getCodingTaskBindingEpoch(taskId: string): number | null {
    this.#assertOpen();
    const row = this.#database.query("SELECT binding_epoch FROM coding_tasks WHERE task_id=?")
      .get(taskId) as { binding_epoch: number | null } | null;
    return row?.binding_epoch ?? null;
  }

  getCodingTaskSourceForgetEpoch(taskId: string): number | null {
    this.#assertOpen();
    const row = this.#database.query("SELECT source_forget_epoch FROM coding_tasks WHERE task_id=?")
      .get(taskId) as { source_forget_epoch: number | null } | null;
    return row?.source_forget_epoch ?? null;
  }

  /**
   * L8 step 2 of resolveSourceEpoch: the coding run record's copied epoch.
   * Only src/knowledge/source-epoch.ts may call this for epoch decisions.
   */
  codingRunSourceForgetEpoch(runtimeRunId: string): number | null | undefined {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT source_forget_epoch FROM coding_task_runs WHERE runtime_run_id=? ORDER BY created_at LIMIT 1",
    ).get(runtimeRunId) as { source_forget_epoch: number | null } | null;
    if (row !== null) return row.source_forget_epoch;
    // Event-sourced attempts record runs in the coding_execution_runs
    // projection; their epoch is the logical task's immutable frozen value.
    const projected = this.#database.query(
      `SELECT task.source_forget_epoch FROM coding_execution_runs run
         JOIN coding_task_attempts attempt ON attempt.attempt_id=run.attempt_id
         JOIN coding_tasks task ON task.task_id=attempt.task_id
       WHERE run.runtime_run_id=? ORDER BY run.created_at LIMIT 1`,
    ).get(runtimeRunId) as { source_forget_epoch: number | null } | null;
    return projected === null ? undefined : projected.source_forget_epoch;
  }

  findStaticBundle(label: string, releaseDigest: string): StaticBundleRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query(
        "SELECT * FROM static_bundles WHERE label=? AND release_digest=? ORDER BY revision DESC LIMIT 1",
      )
      .get(label, releaseDigest) as StaticBundleRow | null;
    return row === null ? null : this.#bundleFromRow(row);
  }

  getStaticBundle(bundleId: string): StaticBundleRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT * FROM static_bundles WHERE bundle_id=?")
      .get(bundleId) as StaticBundleRow | null;
    return row === null ? null : this.#bundleFromRow(row);
  }

  listStaticBundles(): StaticBundleRecord[] {
    this.#assertOpen();
    return (
      this.#database
        .query("SELECT * FROM static_bundles ORDER BY label,revision,bundle_id")
        .all() as StaticBundleRow[]
    ).map((row) => this.#bundleFromRow(row));
  }

  nextStaticBundleRevision(label: string): number {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT COALESCE(MAX(revision),0)+1 AS revision FROM static_bundles WHERE label=?")
      .get(label) as { revision: number };
    return Number(row.revision);
  }

  importStaticBundle(
    bundle: StaticBundleRecord,
    segments: readonly StaticSegmentRecord[],
    terms: readonly StaticTermRecord[] = [],
  ): StaticBundleRecord {
    this.#assertOpen();
    return this.#database.transaction(() => {
      this.#database
        .query("UPDATE static_bundles SET active=0 WHERE label=? AND active=1")
        .run(bundle.label);
      this.#database
        .query(
          `INSERT INTO static_bundles(
             bundle_id,label,build_id,release_digest,status,revision,
             segment_count,imported_at,active
           ) VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          bundle.bundleId,
          bundle.label,
          bundle.buildId,
          bundle.releaseDigest,
          bundle.status,
          bundle.revision,
          segments.length,
          bundle.importedAt,
          bundle.active ? 1 : 0,
        );
      const insert = this.#database.query(
        `INSERT INTO static_segments(
           bundle_id,segment_id,doc_id,section_id,segment_set,text,
           source_locator_json,content_digest
         ) VALUES(?,?,?,?,?,?,?,?)`,
      );
      for (const segment of segments) {
        insert.run(
          bundle.bundleId,
          segment.segmentId,
          segment.docId,
          segment.sectionId,
          segment.segmentSet,
          segment.text,
          segment.sourceLocatorJson,
          segment.contentDigest,
        );
      }
      const insertTerm = this.#database.query(
        `INSERT INTO static_terms(
           bundle_id,term,segment_id,document_frequency
         ) VALUES(?,?,?,?)`,
      );
      for (const term of terms) {
        insertTerm.run(
          bundle.bundleId,
          term.term,
          term.segmentId,
          term.documentFrequency,
        );
      }
      return this.findStaticBundle(bundle.label, bundle.releaseDigest)!;
    }).immediate();
  }

  activeStaticDocumentCount(now = this.#now()): number {
    this.#assertOpen();
    const row = this.#database
      .query(
        `SELECT COUNT(*) AS count FROM (
           SELECT s.bundle_id,s.doc_id
           FROM static_segments s
           JOIN static_bundles b ON b.bundle_id=s.bundle_id
           WHERE b.active=1 AND b.status='active'
           GROUP BY s.bundle_id,s.doc_id
         )`,
      )
      .get() as { count: number };
    const dynamic = this.#database
      .query(`SELECT COUNT(*) AS count FROM dynamic_candidates WHERE ${VISIBLE_DYNAMIC("dynamic_candidates")}`)
      .get(now) as { count: number };
    return Number(row.count) + Number(dynamic.count);
  }

  activeStaticBundleRevisions(now = this.#now()): Array<{
    bundleId: string;
    revision: number;
    releaseDigest: string;
  }> {
    this.#assertOpen();
    const staticRevisions = (
      this.#database
        .query(
          `SELECT bundle_id,revision,release_digest FROM static_bundles
           WHERE active=1 AND status='active' ORDER BY bundle_id`,
        )
        .all() as Array<{
        bundle_id: string;
        revision: number;
        release_digest: string;
      }>
    ).map((row) => ({
      bundleId: row.bundle_id,
      revision: row.revision,
      releaseDigest: row.release_digest,
    }));
    const dynamicRevisions = (
      this.#database
        .query(
          `SELECT candidate_id,revision,content_digest FROM dynamic_candidates
           WHERE ${VISIBLE_DYNAMIC("dynamic_candidates")} ORDER BY candidate_id`,
        )
        .all(now) as Array<{
        candidate_id: string;
        revision: number;
        content_digest: string;
      }>
    ).map((row) => ({
      bundleId: `dynamic:${row.candidate_id}`,
      revision: row.revision,
      releaseDigest: row.content_digest,
    }));
    return [...staticRevisions, ...dynamicRevisions];
  }

  /**
   * B1 (D5): dynamic rows past `valid_until` are not candidates (nor counted in a term's document frequency) unless
   * `includeExpired` (the owner's recall tool, which marks them instead).
   */
  queryStaticCandidates(terms: readonly string[], now = this.#now(), options: { includeExpired?: boolean } = {}): StaticCandidateRecord[] {
    this.#assertOpen();
    if (terms.length === 0) return [];
    const placeholders = terms.map(() => "?").join(",");
    const currentOnly = (alias: string): string => options.includeExpired === true ? "" : ` AND (${alias}.valid_until IS NULL OR ${alias}.valid_until>?1)`;
    const rows = this.#database
      .query(
        `SELECT
           b.bundle_id,b.label,b.build_id,b.revision,
           s.segment_id,s.doc_id,s.section_id,s.segment_set,s.text,
           s.source_locator_json,s.content_digest,
           t.term,t.document_frequency
         FROM static_terms t
         JOIN static_bundles b ON b.bundle_id=t.bundle_id
         JOIN static_segments s
           ON s.bundle_id=t.bundle_id AND s.segment_id=t.segment_id
         WHERE b.active=1 AND b.status='active' AND t.term IN (${placeholders})
         ORDER BY b.bundle_id,s.doc_id,s.segment_id,t.term`,
      )
      .all(...terms) as Array<{
      bundle_id: string;
      label: string;
      build_id: string;
      revision: number;
      segment_id: string;
      doc_id: string;
      section_id: string;
      segment_set: string;
      text: string;
      source_locator_json: string;
      content_digest: string;
      term: string;
      document_frequency: number;
    }>;
    const staticRows = rows.map((row) => ({
      bundleId: row.bundle_id,
      bundleLabel: row.label,
      buildId: row.build_id,
      bundleRevision: row.revision,
      segmentId: row.segment_id,
      docId: row.doc_id,
      sectionId: row.section_id,
      segmentSet: row.segment_set,
      text: row.text,
      sourceLocatorJson: row.source_locator_json,
      contentDigest: row.content_digest,
      term: row.term,
      documentFrequency: row.document_frequency,
    }));
    const dynamicRows = this.#database
      .query(
        `SELECT c.*,t.term,
           (SELECT COUNT(*) FROM dynamic_terms t2
            JOIN dynamic_candidates c2 ON c2.candidate_id=t2.candidate_id
            WHERE t2.term=t.term AND ${VISIBLE_DYNAMIC("c2", "?1")}${currentOnly("c2")}) AS document_frequency,
           COALESCE(u.cited,0) AS sig_cited,COALESCE(u.ignored,0) AS sig_ignored,COALESCE(u.corrected,0) AS sig_corrected,COALESCE(u.confirmed,0) AS sig_confirmed
         FROM dynamic_terms t
         JOIN dynamic_candidates c ON c.candidate_id=t.candidate_id
         LEFT JOIN (SELECT candidate_id,SUM(signal='cited') AS cited,SUM(signal='ignored') AS ignored,
                           SUM(signal='corrected') AS corrected,SUM(signal='confirmed') AS confirmed
                    FROM memory_usage_signals GROUP BY candidate_id) u ON u.candidate_id=c.candidate_id
         WHERE ${VISIBLE_DYNAMIC("c", "?1")}${currentOnly("c")} AND t.term IN (${terms.map((_, index) => `?${index + 2}`).join(",")})
         ORDER BY c.candidate_id,t.term`,
      )
      .all(now, ...terms) as Array<DynamicCandidateRow & {
      term: string;
      document_frequency: number;
      tier?: string | null;
      sig_cited: number; sig_ignored: number; sig_corrected: number; sig_confirmed: number;
    }>;
    return [
      ...staticRows,
      ...dynamicRows.map((row) => ({
        bundleId: `dynamic:${row.candidate_id}`,
        bundleLabel: "会话积累",
        buildId: "dynamic:v1",
        bundleRevision: row.revision,
        segmentId: row.candidate_id,
        docId: row.candidate_id,
        sectionId: "",
        segmentSet: "dynamic",
        text: row.content,
        sourceLocatorJson: JSON.stringify({ kind: "conversation-accumulation" }),
        contentDigest: row.content_digest,
        term: row.term,
        documentFrequency: row.document_frequency,
        memoryTier: row.tier ?? null,
        createdAt: (row as { created_at?: number }).created_at ?? null,
        activatedAt: (row as { activated_at?: number | null }).activated_at ?? null,
        lastUsedAt: (row as { last_used_at?: number | null }).last_used_at ?? null,
        useCount: (row as { use_count?: number }).use_count ?? 0,
        usage: { cited: row.sig_cited, ignored: row.sig_ignored, corrected: row.sig_corrected, confirmed: row.sig_confirmed },
        confidence: (row as { confidence?: number | null }).confidence ?? null,
        factType: (row as { fact_type?: string | null }).fact_type ?? null,
      })),
    ];
  }

  recordKnowledgeQuery(input: {
    queryId: string;
    queryDigest: string;
    bundleRevisionsJson: string;
    selectedSegmentsJson: string;
    createdAt: number;
    /** M4: diagnostics only. */
    inboxId?: string | null;
  }): void {
    this.#assertOpen();
    this.#database
      .query(
        `INSERT INTO knowledge_queries(
           query_id,query_digest,bundle_revisions_json,
           selected_segments_json,created_at,inbox_id
         ) VALUES(?,?,?,?,?,?)`,
      )
      .run(
        input.queryId,
        input.queryDigest,
        input.bundleRevisionsJson,
        input.selectedSegmentsJson,
        input.createdAt,
        input.inboxId ?? null,
      );
  }

  disableStaticBundle(bundleId: string, expectedRevision: number): StaticBundleRecord {
    this.#assertOpen();
    const changed = this.#database
      .query(
        `UPDATE static_bundles SET status='disabled',active=0
         WHERE bundle_id=? AND revision=? AND status='active'`,
      )
      .run(bundleId, expectedRevision);
    if (Number(changed.changes) !== 1) {
      throw new Error(`knowledge bundle ${bundleId} revision conflict`);
    }
    const row = this.#database
      .query("SELECT * FROM static_bundles WHERE bundle_id=?")
      .get(bundleId) as StaticBundleRow;
    return this.#bundleFromRow(row);
  }

  admitCodingTaskAttempt(input: {
    task: LogicalCodingTask;
    attempt: CodingTaskAttempt;
    permission: CodingPermissionSnapshot;
    spec: CodingTaskSpec;
    references: CodingTaskReference[];
    initialInput: CodingAttemptInput;
    acceptanceDelivery: Extract<CodingTaskDelivery, { kind: "acceptance" }>;
    scheduleAvailableAt: number;
  }): { task: LogicalCodingTask; attempt: CodingTaskAttempt } {
    this.#assertOpen();
    assertCodingPermissionSnapshot(input.permission);
    assertCodingTaskSpec(input.spec);
    const { snapshotDigest: _permissionDigest, ...permissionContent } = input.permission;
    if (input.permission.snapshotDigest !== canonicalDigest(permissionContent)) {
      throw new Error("coding permission snapshot digest mismatch");
    }
    const { specDigest: _specDigest, ...specContent } = input.spec;
    if (input.spec.specDigest !== canonicalDigest(specContent)) {
      throw new Error("coding task specification digest mismatch");
    }
    if (input.initialInput.contentDigest !== sha256Text(input.initialInput.content)) {
      throw new Error("coding attempt input digest mismatch");
    }
    if (
      input.acceptanceDelivery.contentDigest !==
        sha256Text(input.acceptanceDelivery.content)
    ) {
      throw new Error("coding task delivery digest mismatch");
    }
    if (
      input.task.installationId !== this.#identity.installationId ||
      input.attempt.taskId !== input.task.taskId ||
      input.task.latestAttemptId !== input.attempt.attemptId ||
      input.permission.attemptId !== input.attempt.attemptId ||
      input.permission.permissionSnapshotId !== input.attempt.permissionSnapshotId ||
      input.spec.permissionSnapshot.snapshotDigest !== input.permission.snapshotDigest ||
      input.spec.attemptId !== input.attempt.attemptId ||
      input.spec.taskId !== input.task.taskId ||
      input.spec.taskSpecId !== input.attempt.taskSpecId ||
      input.initialInput.attemptId !== input.attempt.attemptId ||
      input.initialInput.kind !== "initial" ||
      input.initialInput.ordinal !== 1 ||
      input.acceptanceDelivery.attemptId !== input.attempt.attemptId ||
      !Number.isSafeInteger(input.scheduleAvailableAt) ||
      input.scheduleAvailableAt < 0
    ) {
      throw new Error("coding task attempt admission identity mismatch");
    }
    for (const reference of input.references) {
      const result = this.getCodingTaskResult(reference.resultId);
      if (
        result === null ||
        result.resultDigest !== reference.resultDigest ||
        reference.taskId !== this.getCodingTaskAttempt(result.attemptId)?.taskId
      ) {
        throw new Error("coding task reference does not match an immutable result");
      }
    }
    const existingTask = this.getLogicalCodingTask(input.task.taskId);
    if (existingTask !== null) {
      const existingAttempt = this.getCodingTaskAttempt(input.attempt.attemptId);
      const existingSpec = this.getCodingTaskSpec(input.spec.taskSpecId);
      if (
        existingAttempt === null ||
        existingSpec === null ||
        existingTask.intentionDigest !== input.task.intentionDigest ||
        existingSpec.specDigest !== input.spec.specDigest
      ) {
        throw new Error("coding task attempt replay differs from durable admission");
      }
      return { task: existingTask, attempt: existingAttempt };
    }
    return this.#database.transaction(() => {
      this.#insertLogicalCodingTask(input.task);
      this.#insertCodingTaskAttempt(input.attempt);
      this.#database.query(
        `INSERT INTO coding_permission_snapshots(
           permission_snapshot_id,attempt_id,snapshot_json,snapshot_digest
         ) VALUES(?,?,?,?)`,
      ).run(
        input.permission.permissionSnapshotId,
        input.permission.attemptId,
        JSON.stringify(input.permission),
        input.permission.snapshotDigest,
      );
      this.#database.query(
        `INSERT INTO coding_task_specs(task_spec_id,attempt_id,spec_json,spec_digest)
         VALUES(?,?,?,?)`,
      ).run(
        input.spec.taskSpecId,
        input.spec.attemptId,
        JSON.stringify(input.spec),
        input.spec.specDigest,
      );
      for (const [index, reference] of input.references.entries()) {
        this.#database.query(
          `INSERT INTO coding_task_references(
             attempt_id,ordinal,task_id,result_id,result_digest,projection_json
           ) VALUES(?,?,?,?,?,?)`,
        ).run(
          input.attempt.attemptId,
          index + 1,
          reference.taskId,
          reference.resultId,
          reference.resultDigest,
          JSON.stringify(reference),
        );
      }
      this.#insertCodingAttemptInput(input.initialInput);
      this.#insertCodingTaskDelivery(input.acceptanceDelivery);
      this.#database.query(
        `INSERT INTO coding_attempt_schedule_outbox(
           attempt_id,installation_id,available_at,state,created_at,updated_at
         ) VALUES(?,?,?,'pending',?,?)`,
      ).run(
        input.attempt.attemptId,
        input.task.installationId,
        input.scheduleAvailableAt,
        input.task.createdAt,
        input.task.createdAt,
      );
      this.#database.query(
        `INSERT INTO coding_delivery_schedule_outbox(
           delivery_id,attempt_id,installation_id,available_at,state,
           created_at,updated_at
         ) VALUES(?,?,?,?,'pending',?,?)`,
      ).run(
        input.acceptanceDelivery.deliveryId,
        input.attempt.attemptId,
        input.task.installationId,
        input.acceptanceDelivery.updatedAt,
        input.acceptanceDelivery.createdAt,
        input.acceptanceDelivery.updatedAt,
      );
      return {
        task: this.getLogicalCodingTask(input.task.taskId)!,
        attempt: this.getCodingTaskAttempt(input.attempt.attemptId)!,
      };
    }).immediate();
  }

  admitCodingTaskContinuation(input: {
    taskId: string;
    predecessorAttemptId: string;
    expectedPredecessorRevision: number;
    attempt: CodingTaskAttempt;
    permission: CodingPermissionSnapshot;
    spec: CodingTaskSpec;
    references: CodingTaskReference[];
    initialInput: CodingAttemptInput;
    acceptanceDelivery: Extract<CodingTaskDelivery, { kind: "acceptance" }>;
    scheduleAvailableAt: number;
  }): { task: LogicalCodingTask; attempt: CodingTaskAttempt } {
    this.#assertOpen();
    this.#assertAttemptAdmissionContent(input);
    return this.#database.transaction(() => {
      const task = this.getLogicalCodingTask(input.taskId);
      const predecessor = this.getCodingTaskAttempt(input.predecessorAttemptId);
      if (
        task === null ||
        predecessor === null ||
        predecessor.taskId !== task.taskId ||
        task.latestAttemptId !== predecessor.attemptId ||
        predecessor.revision !== input.expectedPredecessorRevision ||
        !isTerminalAttempt(predecessor.status)
      ) {
        throw new Error("coding task continuation predecessor changed");
      }
      if (
        input.attempt.taskId !== task.taskId ||
        input.attempt.continuesAttemptId !== predecessor.attemptId ||
        input.attempt.attemptNumber !== predecessor.attemptNumber + 1 ||
        input.attempt.status !== "queued"
      ) {
        throw new Error("coding task continuation lineage mismatch");
      }
      const existing = this.getCodingTaskAttempt(input.attempt.attemptId);
      if (existing !== null) {
        const existingSpec = this.getCodingTaskSpec(existing.taskSpecId);
        if (
          existing.continuesAttemptId !== predecessor.attemptId ||
          existingSpec?.specDigest !== input.spec.specDigest
        ) {
          throw new Error("coding task continuation replay differs");
        }
        return { task: this.getLogicalCodingTask(task.taskId)!, attempt: existing };
      }
      for (const reference of input.references) {
        const result = this.getCodingTaskResult(reference.resultId);
        if (
          result === null ||
          result.resultDigest !== reference.resultDigest ||
          reference.taskId !== this.getCodingTaskAttempt(result.attemptId)?.taskId
        ) {
          throw new Error("coding task reference does not match an immutable result");
        }
      }
      this.#insertCodingTaskAttempt(input.attempt);
      this.#insertCodingAttemptAdmissionRows(input);
      const changed = this.#database.query(
        `UPDATE coding_tasks_v2
         SET status='open',latest_attempt_id=?,closed_at=NULL
         WHERE task_id=? AND latest_attempt_id=?`,
      ).run(input.attempt.attemptId, task.taskId, predecessor.attemptId);
      if (Number(changed.changes) !== 1) {
        throw new Error("coding task continuation predecessor changed");
      }
      return {
        task: this.getLogicalCodingTask(task.taskId)!,
        attempt: this.getCodingTaskAttempt(input.attempt.attemptId)!,
      };
    }).immediate();
  }

  getLogicalCodingTask(taskId: string): LogicalCodingTask | null {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT * FROM coding_tasks_v2 WHERE task_id=?",
    ).get(taskId) as Record<string, unknown> | null;
    return row === null ? null : logicalCodingTaskFromRow(row);
  }

  listLogicalCodingTasks(): LogicalCodingTask[] {
    this.#assertOpen();
    return (this.#database.query(
      "SELECT * FROM coding_tasks_v2 ORDER BY created_at,task_id",
    ).all() as Array<Record<string, unknown>>).map(logicalCodingTaskFromRow);
  }

  getCodingTaskAttempt(attemptId: string): CodingTaskAttempt | null {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT * FROM coding_task_attempts WHERE attempt_id=?",
    ).get(attemptId) as Record<string, unknown> | null;
    return row === null ? null : codingTaskAttemptFromRow(row);
  }

  listCodingTaskAttempts(taskId: string): CodingTaskAttempt[] {
    this.#assertOpen();
    return (this.#database.query(
      `SELECT * FROM coding_task_attempts
       WHERE task_id=? ORDER BY attempt_number,attempt_id`,
    ).all(taskId) as Array<Record<string, unknown>>).map(codingTaskAttemptFromRow);
  }

  getCodingPermissionSnapshot(id: string): CodingPermissionSnapshot | null {
    this.#assertOpen();
    const row = this.#database.query(
      `SELECT snapshot_json FROM coding_permission_snapshots
       WHERE permission_snapshot_id=?`,
    ).get(id) as { snapshot_json: string } | null;
    return row === null ? null : JSON.parse(row.snapshot_json) as CodingPermissionSnapshot;
  }

  getCodingTaskSpec(id: string): CodingTaskSpec | null {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT spec_json FROM coding_task_specs WHERE task_spec_id=?",
    ).get(id) as { spec_json: string } | null;
    return row === null ? null : JSON.parse(row.spec_json) as CodingTaskSpec;
  }

  listCodingTaskReferences(attemptId: string): CodingTaskReference[] {
    this.#assertOpen();
    return (this.#database.query(
      `SELECT projection_json FROM coding_task_references
       WHERE attempt_id=? ORDER BY ordinal`,
    ).all(attemptId) as Array<{ projection_json: string }>).map((row) =>
      JSON.parse(row.projection_json) as CodingTaskReference
    );
  }

  listCodingAttemptInputs(attemptId: string): CodingAttemptInput[] {
    this.#assertOpen();
    return (this.#database.query(
      `SELECT * FROM coding_attempt_inputs
       WHERE attempt_id=? ORDER BY ordinal`,
    ).all(attemptId) as Array<Record<string, unknown>>).map(codingAttemptInputFromRow);
  }

  appendCodingAttemptInput(input: CodingAttemptInput): CodingAttemptInput {
    this.#assertOpen();
    const attempt = this.getCodingTaskAttempt(input.attemptId);
    if (attempt === null) throw new Error(`coding task attempt ${input.attemptId} not found`);
    if (isTerminalAttempt(attempt.status)) {
      throw new Error("terminal coding task attempt is immutable");
    }
    const existing = this.#database.query(
      `SELECT * FROM coding_attempt_inputs
       WHERE attempt_id=? AND source_inbox_id=? AND content_digest=?`,
    ).get(input.attemptId, input.sourceInboxId, input.contentDigest) as
      | Record<string, unknown>
      | null;
    if (existing !== null) return codingAttemptInputFromRow(existing);
    this.#insertCodingAttemptInput(input);
    return this.listCodingAttemptInputs(input.attemptId).at(-1)!;
  }

  createCodingWaitingPrompt(input: {
    attemptId: string;
    expectedRevision: number;
    prompt: string;
    createdAt: number;
    expiresAt: number;
  }): { attempt: CodingTaskAttempt; prompt: CodingWaitingPrompt } {
    this.#assertOpen();
    const promptText = input.prompt.trim();
    if (
      promptText === "" ||
      promptText.length > 6_000 ||
      !Number.isSafeInteger(input.createdAt) ||
      input.createdAt < 0 ||
      !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt <= input.createdAt
    ) {
      throw new Error("coding waiting prompt is invalid");
    }
    return this.#database.transaction(() => {
      const current = this.getCodingTaskAttempt(input.attemptId);
      if (
        current === null ||
        current.status !== "running" ||
        current.revision !== input.expectedRevision
      ) {
        throw new Error(`coding task attempt ${input.attemptId} revision conflict`);
      }
      const nextRevision = current.revision + 1;
      const waitingPromptId = `${current.attemptId}:waiting:${nextRevision}`;
      const prompt: CodingWaitingPrompt = {
        waitingPromptId,
        attemptId: current.attemptId,
        prompt: promptText,
        promptDigest: sha256Text(promptText),
        state: "active",
        expectedAttemptRevision: nextRevision,
        expiresAt: input.expiresAt,
        answeredByInboxId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      };
      this.#database.query(
        `INSERT INTO coding_waiting_prompts(
           waiting_prompt_id,attempt_id,prompt,prompt_digest,state,
           expected_attempt_revision,expires_at,answered_by_inbox_id,
           created_at,updated_at
         ) VALUES(?,?,?,?,'active',?,?,NULL,?,?)`,
      ).run(
        prompt.waitingPromptId,
        prompt.attemptId,
        prompt.prompt,
        prompt.promptDigest,
        prompt.expectedAttemptRevision,
        prompt.expiresAt,
        prompt.createdAt,
        prompt.updatedAt,
      );
      const attempt = this.transitionCodingTaskAttempt({
        attemptId: current.attemptId,
        expectedRevision: current.revision,
        expectedStatus: "running",
        nextStatus: "waiting_user",
        updatedAt: input.createdAt,
        patch: { waitingPromptId },
      });
      return { attempt, prompt };
    }).immediate();
  }

  getCodingWaitingPrompt(waitingPromptId: string): CodingWaitingPrompt | null {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT * FROM coding_waiting_prompts WHERE waiting_prompt_id=?",
    ).get(waitingPromptId) as Record<string, unknown> | null;
    return row === null ? null : codingWaitingPromptFromRow(row);
  }

  answerCodingWaitingPrompt(input: {
    waitingPromptId: string;
    expectedAttemptRevision: number;
    reply: CodingAttemptInput;
    answeredAt: number;
  }): CodingTaskAttempt {
    this.#assertOpen();
    if (input.reply.kind !== "waiting_reply") {
      throw new Error("coding waiting reply kind is invalid");
    }
    return this.#database.transaction(() => {
      const prompt = this.getCodingWaitingPrompt(input.waitingPromptId);
      const attempt = prompt === null
        ? null
        : this.getCodingTaskAttempt(prompt.attemptId);
      if (
        prompt === null ||
        attempt === null ||
        prompt.state !== "active" ||
        prompt.expectedAttemptRevision !== input.expectedAttemptRevision ||
        attempt.revision !== input.expectedAttemptRevision ||
        attempt.status !== "waiting_user" ||
        attempt.waitingPromptId !== prompt.waitingPromptId ||
        input.reply.attemptId !== attempt.attemptId ||
        input.reply.waitingPromptId !== prompt.waitingPromptId ||
        input.reply.ordinal !== this.listCodingAttemptInputs(attempt.attemptId).length + 1 ||
        input.reply.contentDigest !== sha256Text(input.reply.content) ||
        input.answeredAt > prompt.expiresAt
      ) {
        throw new Error("coding waiting prompt is not answerable");
      }
      this.#insertCodingAttemptInput(input.reply);
      const changed = this.#database.query(
        `UPDATE coding_waiting_prompts
         SET state='answered',answered_by_inbox_id=?,updated_at=?
         WHERE waiting_prompt_id=? AND state='active'`,
      ).run(input.reply.sourceInboxId, input.answeredAt, prompt.waitingPromptId);
      if (Number(changed.changes) !== 1) {
        throw new Error("coding waiting prompt is not answerable");
      }
      const resumed = this.transitionCodingTaskAttempt({
        attemptId: attempt.attemptId,
        expectedRevision: attempt.revision,
        expectedStatus: "waiting_user",
        nextStatus: "queued",
        updatedAt: input.answeredAt,
        patch: { waitingPromptId: null },
      });
      this.#queueCodingAttemptScheduleIntent(
        resumed.attemptId,
        this.#identity.installationId,
        input.answeredAt,
      );
      return resumed;
    }).immediate();
  }

  expireCodingWaitingPrompt(input: {
    waitingPromptId: string;
    expectedAttemptRevision: number;
    expiredAt: number;
  }): CodingTaskAttempt {
    this.#assertOpen();
    return this.#database.transaction(() => {
      const prompt = this.getCodingWaitingPrompt(input.waitingPromptId);
      const attempt = prompt === null
        ? null
        : this.getCodingTaskAttempt(prompt.attemptId);
      if (
        prompt === null ||
        attempt === null ||
        prompt.state !== "active" ||
        prompt.expectedAttemptRevision !== input.expectedAttemptRevision ||
        attempt.revision !== input.expectedAttemptRevision ||
        attempt.status !== "waiting_user"
      ) {
        throw new Error("coding waiting prompt is not expirable");
      }
      this.#database.query(
        `UPDATE coding_waiting_prompts SET state='expired',updated_at=?
         WHERE waiting_prompt_id=? AND state='active'`,
      ).run(input.expiredAt, prompt.waitingPromptId);
      const cancelled = this.transitionCodingTaskAttempt({
        attemptId: attempt.attemptId,
        expectedRevision: attempt.revision,
        expectedStatus: "waiting_user",
        nextStatus: "cancelled",
        updatedAt: input.expiredAt,
        patch: { endedAt: input.expiredAt },
      });
      this.#database.query(
        `UPDATE coding_tasks_v2 SET status='closed',closed_at=?
         WHERE task_id=? AND latest_attempt_id=?`,
      ).run(input.expiredAt, cancelled.taskId, cancelled.attemptId);
      return cancelled;
    }).immediate();
  }

  transitionCodingTaskAttempt(input: {
    attemptId: string;
    expectedRevision: number;
    expectedStatus: CodingAttemptStatus;
    nextStatus: CodingAttemptStatus;
    updatedAt: number;
    patch?: Partial<Pick<
      CodingTaskAttempt,
      "currentRunId" | "resultId" | "waitingPromptId" | "startedAt" | "endedAt"
    >>;
  }): CodingTaskAttempt {
    this.#assertOpen();
    const current = this.getCodingTaskAttempt(input.attemptId);
    if (
      current === null ||
      current.revision !== input.expectedRevision ||
      current.status !== input.expectedStatus
    ) {
      throw new Error(`coding task attempt ${input.attemptId} revision conflict`);
    }
    if (isTerminalAttempt(current.status)) {
      throw new Error("terminal coding task attempt is immutable");
    }
    if (!validAttemptTransition(current.status, input.nextStatus)) {
      throw new Error(`invalid coding task attempt transition ${current.status} -> ${input.nextStatus}`);
    }
    const next = { ...current, ...input.patch };
    const changed = this.#database.query(
      `UPDATE coding_task_attempts SET
         status=?,current_run_id=?,result_id=?,waiting_prompt_id=?,
         revision=revision+1,started_at=?,ended_at=?,updated_at=?
       WHERE attempt_id=? AND revision=? AND status=?`,
    ).run(
      input.nextStatus,
      next.currentRunId,
      next.resultId,
      next.waitingPromptId,
      next.startedAt,
      next.endedAt,
      input.updatedAt,
      input.attemptId,
      input.expectedRevision,
      input.expectedStatus,
    );
    if (Number(changed.changes) !== 1) {
      throw new Error(`coding task attempt ${input.attemptId} revision conflict`);
    }
    return this.getCodingTaskAttempt(input.attemptId)!;
  }

  finishCodingTaskAttempt(input: {
    attemptId: string;
    expectedRevision: number;
    expectedStatus: "running";
    nextStatus: "failed" | "cancelled";
    endedAt: number;
    deliveries?: CodingTaskDelivery[];
  }): CodingTaskAttempt {
    this.#assertOpen();
    return this.#database.transaction(() => {
      const completed = this.transitionCodingTaskAttempt({
        attemptId: input.attemptId,
        expectedRevision: input.expectedRevision,
        expectedStatus: input.expectedStatus,
        nextStatus: input.nextStatus,
        updatedAt: input.endedAt,
        patch: { endedAt: input.endedAt },
      });
      this.#database.query(
        `UPDATE coding_tasks_v2 SET status='closed',closed_at=?
         WHERE task_id=? AND latest_attempt_id=?`,
      ).run(input.endedAt, completed.taskId, completed.attemptId);
      const task = this.getLogicalCodingTask(completed.taskId)!;
      for (const delivery of input.deliveries ?? []) {
        if (
          delivery.attemptId !== completed.attemptId ||
          delivery.resultId !== null ||
          delivery.terminalStatus !== input.nextStatus
        ) {
          throw new Error("coding terminal delivery identity mismatch");
        }
        this.#insertCodingTaskDelivery(delivery);
        this.#database.query(
          `INSERT INTO coding_delivery_schedule_outbox(
             delivery_id,attempt_id,installation_id,available_at,state,
             created_at,updated_at
           ) VALUES(?,?,?,?,'pending',?,?)`,
        ).run(
          delivery.deliveryId,
          completed.attemptId,
          task.installationId,
          delivery.updatedAt,
          delivery.createdAt,
          delivery.updatedAt,
        );
      }
      return completed;
    }).immediate();
  }

  cancelCodingTaskAttempt(input: {
    attemptId: string;
    expectedRevision: number;
    expectedStatus: "queued" | "running" | "waiting_user";
    endedAt: number;
  }): CodingTaskAttempt {
    this.#assertOpen();
    return this.#database.transaction(() => {
      const cancelled = this.transitionCodingTaskAttempt({
        attemptId: input.attemptId,
        expectedRevision: input.expectedRevision,
        expectedStatus: input.expectedStatus,
        nextStatus: "cancelled",
        updatedAt: input.endedAt,
        patch: { endedAt: input.endedAt },
      });
      this.#database.query(
        `UPDATE coding_tasks_v2 SET status='closed',closed_at=?
         WHERE task_id=? AND latest_attempt_id=?`,
      ).run(input.endedAt, cancelled.taskId, cancelled.attemptId);
      return cancelled;
    }).immediate();
  }

  publishCodingAttemptResult(input: {
    attemptId: string;
    expectedRevision: number;
    result: CodingTaskResult;
    deliveries: CodingTaskDelivery[];
    endedAt: number;
  }): CodingTaskAttempt {
    this.#assertOpen();
    assertCodingTaskResult(input.result);
    if (input.result.attemptId !== input.attemptId) {
      throw new Error("coding task result attempt identity mismatch");
    }
    return this.#database.transaction(() => {
      const current = this.getCodingTaskAttempt(input.attemptId);
      if (current === null) throw new Error(`coding task attempt ${input.attemptId} not found`);
      if (current.status === "completed") {
        const existing = current.resultId === null
          ? null
          : this.getCodingTaskResult(current.resultId);
        if (existing?.resultDigest !== input.result.resultDigest) {
          throw new Error("completed coding task result replay differs");
        }
        return current;
      }
      if (
        current.revision !== input.expectedRevision ||
        current.status !== "running"
      ) {
        throw new Error(`coding task attempt ${input.attemptId} revision conflict`);
      }
      this.#database.query(
        `INSERT INTO coding_task_results(
           result_id,attempt_id,quality,summary,facts_json,evidence_json,
           artifacts_json,gaps_json,result_digest,created_at
         ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        input.result.resultId,
        input.result.attemptId,
        input.result.quality,
        input.result.summary,
        JSON.stringify(input.result.facts),
        JSON.stringify(input.result.evidence),
        JSON.stringify(input.result.artifacts),
        JSON.stringify(input.result.gaps),
        input.result.resultDigest,
        input.result.createdAt,
      );
      const completed = this.transitionCodingTaskAttempt({
        attemptId: current.attemptId,
        expectedRevision: current.revision,
        expectedStatus: "running",
        nextStatus: "completed",
        updatedAt: input.endedAt,
        patch: { resultId: input.result.resultId, endedAt: input.endedAt },
      });
      this.#database.query(
        `UPDATE coding_tasks_v2 SET status='closed',closed_at=?
         WHERE task_id=? AND latest_attempt_id=?`,
      ).run(input.endedAt, current.taskId, current.attemptId);
      const task = this.getLogicalCodingTask(current.taskId)!;
      for (const delivery of input.deliveries) {
        if (delivery.attemptId !== current.attemptId) {
          throw new Error("coding task delivery attempt identity mismatch");
        }
        this.#insertCodingTaskDelivery(delivery);
        this.#database.query(
          `INSERT INTO coding_delivery_schedule_outbox(
             delivery_id,attempt_id,installation_id,available_at,state,
             created_at,updated_at
           ) VALUES(?,?,?,?,'pending',?,?)`,
        ).run(
          delivery.deliveryId,
          current.attemptId,
          task.installationId,
          delivery.updatedAt,
          delivery.createdAt,
          delivery.updatedAt,
        );
      }
      return completed;
    }).immediate();
  }

  getCodingTaskResult(id: string): CodingTaskResult | null {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT * FROM coding_task_results WHERE result_id=?",
    ).get(id) as Record<string, unknown> | null;
    return row === null ? null : codingTaskResultFromRow(row);
  }

  recordCodingExecutionRun(record: CodingExecutionRun): CodingExecutionRun {
    this.#assertOpen();
    const attempt = this.getCodingTaskAttempt(record.attemptId);
    if (attempt === null) throw new Error(`coding task attempt ${record.attemptId} not found`);
    const permission = this.getCodingPermissionSnapshot(attempt.permissionSnapshotId);
    if (permission === null || permission.snapshotDigest !== record.authorityDigest) {
      throw new Error("coding execution authority digest mismatch");
    }
    this.#database.query(
      `INSERT INTO coding_execution_runs(
         run_id,attempt_id,generation,replaces_run_id,runtime_session_id,
         runtime_run_id,role,status,authority_digest,effective_input_digest,
         receipt_json,created_at,updated_at,ended_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(run_id) DO UPDATE SET
         status=excluded.status,receipt_json=excluded.receipt_json,
         updated_at=excluded.updated_at,ended_at=excluded.ended_at
       WHERE coding_execution_runs.attempt_id=excluded.attempt_id
         AND coding_execution_runs.authority_digest=excluded.authority_digest
         AND coding_execution_runs.effective_input_digest=excluded.effective_input_digest`,
    ).run(
      record.runId,
      record.attemptId,
      record.generation,
      record.replacesRunId,
      record.runtimeSessionId,
      record.runtimeRunId,
      record.role,
      record.status,
      record.authorityDigest,
      record.effectiveInputDigest,
      JSON.stringify(record.receipt),
      record.createdAt,
      record.updatedAt,
      record.endedAt,
    );
    return this.getCodingExecutionRun(record.runId)!;
  }

  getCodingExecutionRun(id: string): CodingExecutionRun | null {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT * FROM coding_execution_runs WHERE run_id=?",
    ).get(id) as Record<string, unknown> | null;
    return row === null ? null : codingExecutionRunFromRow(row);
  }

  listCodingExecutionRuns(attemptId: string): CodingExecutionRun[] {
    this.#assertOpen();
    return (this.#database.query(
      `SELECT * FROM coding_execution_runs
       WHERE attempt_id=? ORDER BY generation,role,run_id`,
    ).all(attemptId) as Array<Record<string, unknown>>).map(codingExecutionRunFromRow);
  }

  getCodingTaskDelivery(id: string): CodingTaskDelivery | null {
    this.#assertOpen();
    const row = this.#database.query(
      "SELECT * FROM coding_task_deliveries WHERE delivery_id=?",
    ).get(id) as Record<string, unknown> | null;
    return row === null ? null : codingTaskDeliveryFromRow(row);
  }

  listCodingTaskDeliveries(attemptId: string): CodingTaskDelivery[] {
    this.#assertOpen();
    return (this.#database.query(
      `SELECT * FROM coding_task_deliveries
       WHERE attempt_id=? ORDER BY created_at,delivery_id`,
    ).all(attemptId) as Array<Record<string, unknown>>).map(
      codingTaskDeliveryFromRow,
    );
  }

  createCodingTaskDelivery(input: {
    delivery: CodingTaskDelivery;
    installationId: string;
    scheduleAvailableAt: number;
  }): CodingTaskDelivery {
    this.#assertOpen();
    const existing = this.getCodingTaskDelivery(input.delivery.deliveryId);
    if (existing !== null) {
      if (existing.contentDigest !== input.delivery.contentDigest) {
        throw new Error("coding task delivery replay differs");
      }
      return existing;
    }
    return this.#database.transaction(() => {
      this.#insertCodingTaskDelivery(input.delivery);
      this.#database.query(
        `INSERT INTO coding_delivery_schedule_outbox(
           delivery_id,attempt_id,installation_id,available_at,state,
           created_at,updated_at
         ) VALUES(?,?,?,?,'pending',?,?)`,
      ).run(
        input.delivery.deliveryId,
        input.delivery.attemptId,
        input.installationId,
        input.scheduleAvailableAt,
        input.delivery.createdAt,
        input.delivery.updatedAt,
      );
      return this.getCodingTaskDelivery(input.delivery.deliveryId)!;
    }).immediate();
  }

  transitionCodingTaskDelivery(input: {
    deliveryId: string;
    expectedRevision: number;
    expectedState: CodingTaskDelivery["state"];
    nextState: CodingTaskDelivery["state"];
    attemptCount: number;
    providerReceipt: string;
    lastError: string;
    updatedAt: number;
  }): CodingTaskDelivery {
    this.#assertOpen();
    const allowed =
      ((input.expectedState === "pending" || input.expectedState === "retry") &&
        input.nextState === "delivering") ||
      (input.expectedState === "delivering" &&
        (input.nextState === "retry" ||
          input.nextState === "delivered" ||
          input.nextState === "dead_letter"));
    if (!allowed) throw new Error("invalid coding delivery transition");
    const changed = this.#database.query(
      `UPDATE coding_task_deliveries SET
         state=?,attempt_count=?,provider_receipt=?,last_error=?,
         revision=revision+1,updated_at=?
       WHERE delivery_id=? AND revision=? AND state=?`,
    ).run(
      input.nextState,
      input.attemptCount,
      input.providerReceipt,
      input.lastError,
      input.updatedAt,
      input.deliveryId,
      input.expectedRevision,
      input.expectedState,
    );
    if (Number(changed.changes) !== 1) {
      throw new Error(`coding delivery ${input.deliveryId} revision conflict`);
    }
    return this.getCodingTaskDelivery(input.deliveryId)!;
  }

  listPendingCodingScheduleIntents(): CodingAttemptScheduleIntentRecord[] {
    this.#assertOpen();
    return (this.#database.query(
      `SELECT * FROM coding_attempt_schedule_outbox
       WHERE state='pending' ORDER BY created_at,attempt_id`,
    ).all() as Array<Record<string, unknown>>).map(codingAttemptScheduleIntentFromRow);
  }

  markCodingScheduleIntentMaterialized(attemptId: string, now: number): void {
    this.#assertOpen();
    this.#database.query(
      `UPDATE coding_attempt_schedule_outbox
       SET state='materialized',updated_at=?
       WHERE attempt_id=? AND state='pending'`,
    ).run(now, attemptId);
  }

  listPendingCodingDeliveryScheduleIntents(): CodingDeliveryScheduleIntentRecord[] {
    this.#assertOpen();
    return (this.#database.query(
      `SELECT * FROM coding_delivery_schedule_outbox
       WHERE state='pending' ORDER BY created_at,delivery_id`,
    ).all() as Array<Record<string, unknown>>).map(codingDeliveryScheduleIntentFromRow);
  }

  markCodingDeliveryScheduleIntentMaterialized(deliveryId: string, now: number): void {
    this.#assertOpen();
    this.#database.query(
      `UPDATE coding_delivery_schedule_outbox
       SET state='materialized',updated_at=?
       WHERE delivery_id=? AND state='pending'`,
    ).run(now, deliveryId);
  }

  createCodingTask(
    record: CodingTaskRecord,
    initialMessageEffect?: Omit<CodingTaskMessageEffect, "contentDigest">,
    /**
     * L8: written in the admitting transaction; never refreshed afterwards.
     * bindingEpoch (Codex review D3, safer default): the installation's
     * binding epoch at admission; a memory grant minted later for this task
     * uses it, never the epoch current at grant time.
     */
    lineage: { sourceForgetEpoch: number | null; bindingEpoch?: number | null } = { sourceForgetEpoch: null },
  ): CodingTaskRecord {
    this.#assertOpen();
    if (record.installationId !== this.#identity.installationId) {
      throw new WorkspaceIdentityMismatchError(
        "coding task belongs to another installation",
      );
    }
    const existingByTask = this.getCodingTask(record.taskId);
    const existingByInbox = this.#database
      .query("SELECT * FROM coding_tasks WHERE source_inbox_id=?")
      .get(record.sourceInboxId) as CodingTaskRow | null;
    const existing = existingByTask ??
      (existingByInbox === null ? null : this.#codingTaskFromRow(existingByInbox));
    if (existing !== null) {
      if (
        existing.taskId !== record.taskId ||
        existing.sourceInboxId !== record.sourceInboxId ||
        existing.requestDigest !== record.requestDigest ||
        existing.agentSnapshotDigest !== record.agentSnapshotDigest ||
        existing.codingWorkspaceRootDigest !== record.codingWorkspaceRootDigest ||
        existing.executorKind !== record.executorKind ||
        existing.executorIdentity !== record.executorIdentity ||
        JSON.stringify(existing.delegate) !== JSON.stringify(record.delegate)
      ) {
        throw new Error("coding task replay differs from its durable admission");
      }
      if (initialMessageEffect !== undefined) {
        this.createCodingTaskMessageEffect(initialMessageEffect);
      }
      return existing;
    }
    const values = [
      record.taskId,
      record.installationId,
      record.sourceInboxId,
      record.connectionId,
      record.conversationId,
      record.conversationKind,
      record.actorId,
      record.actorDisplayName,
      record.request,
      record.requestDigest,
      record.agentId,
      record.agentRevision,
      JSON.stringify(record.agentSnapshot),
      record.agentSnapshotDigest,
      record.codingWorkspaceId,
      record.codingWorkspaceRevision,
      record.codingWorkspaceRootDigest,
      JSON.stringify(record.authoritySnapshot),
      record.executionMode,
      JSON.stringify(record.taskBrief),
      record.taskBriefDigest,
      record.messageProtocolVersion,
      record.completionDelivery,
      record.status,
      record.executorKind,
      record.executorIdentity,
      record.delegate === null ? "" : JSON.stringify(record.delegate),
      record.attemptCount,
      record.revision,
      record.runtimeSessionId,
      record.parentRuntimeRunId,
      record.resumeId,
      JSON.stringify(record.childRuntimeRunIds),
      record.integrationState,
      record.resultText,
      record.errorText,
      record.notificationState,
      JSON.stringify(record.publicProjection),
      record.publicProjectionDigest,
      record.admittedAt,
      record.startedAt,
      record.completedAt,
      record.updatedAt,
      lineage.sourceForgetEpoch,
      lineage.bindingEpoch ?? null,
    ];
    return this.#database.transaction(() => {
      assertManagedModelSelection(dirname(dirname(this.paths.root)),{modelId:record.agentSnapshot.modelId, ...(record.agentSnapshot.backupModelId === undefined ? {} : { backupModelId: record.agentSnapshot.backupModelId })});
      const placeholders = values.map(() => "?").join(",");
      this.#database
        .query(
          `INSERT INTO coding_tasks(
             task_id,installation_id,source_inbox_id,connection_id,
             conversation_id,conversation_kind,actor_id,actor_display_name,
             request,request_digest,agent_id,agent_revision,agent_snapshot_json,
             agent_snapshot_digest,coding_workspace_id,coding_workspace_revision,
             coding_workspace_root_digest,authority_snapshot_json,execution_mode,
             task_brief_json,task_brief_digest,message_protocol_version,
             completion_delivery,status,executor_kind,executor_identity,
             delegate_json,attempt_count,revision,runtime_session_id,
             parent_runtime_run_id,resume_id,
             child_runtime_run_ids_json,integration_state,result_text,error_text,
             notification_state,public_projection_json,public_projection_digest,
             admitted_at,started_at,completed_at,updated_at,source_forget_epoch,binding_epoch
           ) VALUES(${placeholders})`,
        )
        .run(...values);
      this.#database
        .query(
          `INSERT INTO coding_task_events(
             task_id,sequence,event_type,detail_json,created_at
           ) VALUES(?,1,'admitted','{}',?)`,
        )
        .run(record.taskId, record.admittedAt);
      if (initialMessageEffect !== undefined) {
        this.createCodingTaskMessageEffect(initialMessageEffect);
      }
      return this.getCodingTask(record.taskId)!;
    }).immediate();
  }

  getCodingTask(taskId: string): CodingTaskRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT * FROM coding_tasks WHERE task_id=?")
      .get(taskId) as CodingTaskRow | null;
    return row === null ? null : this.#codingTaskFromRow(row);
  }

  listCodingTasks(): CodingTaskRecord[] {
    this.#assertOpen();
    return (this.#database
      .query("SELECT * FROM coding_tasks ORDER BY admitted_at,task_id")
      .all() as CodingTaskRow[]).map((row) => this.#codingTaskFromRow(row));
  }

  /**
   * Removes only the disposable compatibility projection for one legacy task.
   * The legacy coding_tasks row and its audit tables remain the migration
   * source of truth. The caller invokes this inside the atomic event-import
   * command before applying the imported event stream.
   */
  replaceLegacyCodingProjection(taskId: string): void {
    this.#assertOpen();
    const task = this.#database.query(
      "SELECT protocol_version FROM coding_tasks_v2 WHERE task_id=?",
    ).get(taskId) as { protocol_version: number } | null;
    if (task === null) return;
    if (Number(task.protocol_version) === 3) {
      throw new Error("event-sourced coding projection cannot be replaced by legacy import");
    }
    const attempts = (this.#database.query(
      "SELECT attempt_id FROM coding_task_attempts WHERE task_id=? ORDER BY attempt_number",
    ).all(taskId) as Array<{ attempt_id: string }>).map((row) => row.attempt_id);
    if (attempts.length > 0) {
      const placeholders = attempts.map(() => "?").join(",");
      this.#database.query(
        `DELETE FROM coding_delivery_schedule_outbox WHERE attempt_id IN (${placeholders})`,
      ).run(...attempts);
      this.#database.query(
        `DELETE FROM coding_attempt_schedule_outbox WHERE attempt_id IN (${placeholders})`,
      ).run(...attempts);
      for (const table of [
        "coding_waiting_prompts",
        "coding_task_deliveries",
        "coding_execution_runs",
        "coding_attempt_inputs",
        "coding_task_references",
        "coding_task_results",
        "coding_task_specs",
        "coding_permission_snapshots",
      ]) {
        this.#database.query(
          `DELETE FROM ${table} WHERE attempt_id IN (${placeholders})`,
        ).run(...attempts);
      }
      this.#database.query(
        `DELETE FROM coding_task_attempts WHERE attempt_id IN (${placeholders})`,
      ).run(...attempts);
    }
    this.#database.query("DELETE FROM coding_tasks_v2 WHERE task_id=?").run(taskId);
  }

  listRecoverableCodingTasks(): CodingTaskRecord[] {
    this.#assertOpen();
    return (this.#database
      .query(
        `SELECT * FROM coding_tasks
         WHERE status IN ('queued','running','cancelling')
         ORDER BY admitted_at,task_id`,
      )
      .all() as CodingTaskRow[]).map((row) => this.#codingTaskFromRow(row));
  }

  transitionCodingTask(input: {
    taskId: string;
    expectedRevision: number;
    expectedStatus: CodingTaskStatus;
    nextStatus: CodingTaskStatus;
    updatedAt: number;
    eventType: string;
    detail: Record<string, unknown>;
    patch?: CodingTaskMutablePatch;
  }): CodingTaskRecord {
    this.#assertOpen();
    if (
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 1 ||
      !Number.isSafeInteger(input.updatedAt) ||
      input.updatedAt < 0 ||
      input.eventType.trim() === ""
    ) {
      throw new Error("coding task transition is invalid");
    }
    return this.#database.transaction(() => {
      const current = this.getCodingTask(input.taskId);
      if (
        current === null ||
        current.revision !== input.expectedRevision ||
        current.status !== input.expectedStatus
      ) {
        throw new Error(`coding task ${input.taskId} revision conflict`);
      }
      if (input.patch !== undefined && input.patch.delegate !== undefined) {
        const frozen = current.delegate;
        const bound = input.patch.delegate;
        if (
          frozen === null ||
          bound === null ||
          frozen.qcaSessionId !== "" ||
          !/^sess_[A-Za-z0-9_-]{1,120}$/.test(bound.qcaSessionId) ||
          bound.agentId !== frozen.agentId ||
          bound.displayName !== frozen.displayName ||
          bound.agentRevision !== frozen.agentRevision ||
          bound.qcaAgentId !== frozen.qcaAgentId ||
          bound.qcaAgentVersion !== frozen.qcaAgentVersion ||
          bound.qcaEnvironmentId !== frozen.qcaEnvironmentId
        ) {
          throw new Error(
            `coding task ${input.taskId} delegate patch must only bind a session`,
          );
        }
      }
      const projected = input.patch?.publicProjection ?? {
        ...current.publicProjection,
        status: input.nextStatus,
        resumable: input.nextStatus === "waiting",
      };
      const next = {
        ...current,
        ...input.patch,
        publicProjection: projected,
        publicProjectionDigest:
          input.patch?.publicProjectionDigest ??
          canonicalDigest(projected),
        status: input.nextStatus,
        revision: current.revision + 1,
        updatedAt: input.updatedAt,
      };
      const changed = this.#database
        .query(
          `UPDATE coding_tasks SET
             status=?,attempt_count=?,revision=?,runtime_session_id=?,
             parent_runtime_run_id=?,resume_id=?,child_runtime_run_ids_json=?,
             integration_state=?,result_text=?,error_text=?,notification_state=?,
             completion_delivery=?,delegate_json=?,
             public_projection_json=?,public_projection_digest=?,
             started_at=?,completed_at=?,updated_at=?
           WHERE task_id=? AND revision=? AND status=?`,
        )
        .run(
          next.status,
          next.attemptCount,
          next.revision,
          next.runtimeSessionId,
          next.parentRuntimeRunId,
          next.resumeId,
          JSON.stringify(next.childRuntimeRunIds),
          next.integrationState,
          next.resultText,
          next.errorText,
          next.notificationState,
          next.completionDelivery,
          next.delegate === null ? "" : JSON.stringify(next.delegate),
          JSON.stringify(next.publicProjection),
          next.publicProjectionDigest,
          next.startedAt,
          next.completedAt,
          next.updatedAt,
          input.taskId,
          input.expectedRevision,
          input.expectedStatus,
        );
      if (Number(changed.changes) !== 1) {
        throw new Error(`coding task ${input.taskId} revision conflict`);
      }
      this.#appendCodingTaskEvent(
        input.taskId,
        input.eventType,
        input.detail,
        input.updatedAt,
      );
      return this.getCodingTask(input.taskId)!;
    }).immediate();
  }

  recordCodingTaskRun(record: CodingTaskRunRecord): CodingTaskRunRecord {
    this.#assertOpen();
    const task = this.getCodingTask(record.taskId);
    if (task === null) throw new Error(`coding task ${record.taskId} not found`);
    this.#database
      .query(
        `INSERT INTO coding_task_runs(
           task_id,runtime_run_id,runtime_session_id,role,status,
           receipt_json,created_at,updated_at,source_forget_epoch
         ) VALUES(?,?,?,?,?,?,?,?,(SELECT source_forget_epoch FROM coding_tasks WHERE task_id=?1))
         ON CONFLICT(task_id,runtime_run_id) DO UPDATE SET
           status=excluded.status,receipt_json=excluded.receipt_json,
           updated_at=excluded.updated_at`,
      )
      .run(
        record.taskId,
        record.runtimeRunId,
        record.runtimeSessionId,
        record.role,
        record.status,
        JSON.stringify(record.receipt),
        record.createdAt,
        record.updatedAt,
      );
    return this.getCodingTaskRun(record.taskId, record.runtimeRunId)!;
  }

  getCodingTaskRun(
    taskId: string,
    runtimeRunId: string,
  ): CodingTaskRunRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query(
        "SELECT * FROM coding_task_runs WHERE task_id=? AND runtime_run_id=?",
      )
      .get(taskId, runtimeRunId) as CodingTaskRunRow | null;
    return row === null ? null : this.#codingTaskRunFromRow(row);
  }

  listCodingTaskRuns(taskId: string): CodingTaskRunRecord[] {
    this.#assertOpen();
    return (this.#database
      .query(
        `SELECT * FROM coding_task_runs
         WHERE task_id=?
         ORDER BY created_at,CASE role WHEN 'parent' THEN 0 ELSE 1 END,runtime_run_id`,
      )
      .all(taskId) as CodingTaskRunRow[]).map((row) =>
      this.#codingTaskRunFromRow(row)
    );
  }

  listCodingTaskEvents(taskId: string): CodingTaskEventRecord[] {
    this.#assertOpen();
    return (this.#database
      .query(
        "SELECT * FROM coding_task_events WHERE task_id=? ORDER BY sequence",
      )
      .all(taskId) as CodingTaskEventRow[]).map((row) => ({
        taskId: row.task_id,
        sequence: row.sequence,
        eventType: row.event_type,
        detail: JSON.parse(row.detail_json) as Record<string, unknown>,
        createdAt: row.created_at,
      }));
  }

  ensureCodingTaskNotification(
    taskId: string,
    now: number,
  ): CodingTaskNotificationRecord {
    this.#assertOpen();
    if (this.getCodingTask(taskId) === null) {
      throw new Error(`coding task ${taskId} not found`);
    }
    this.#database
      .query(
        `INSERT INTO coding_task_notifications(
           task_id,state,attempt_count,target_kind,provider_receipt,
           last_error,revision,updated_at
         ) VALUES(?,'pending',0,'direct','','',1,?)
         ON CONFLICT(task_id) DO NOTHING`,
      )
      .run(taskId, now);
    return this.getCodingTaskNotification(taskId)!;
  }

  getCodingTaskNotification(
    taskId: string,
  ): CodingTaskNotificationRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT * FROM coding_task_notifications WHERE task_id=?")
      .get(taskId) as CodingTaskNotificationRow | null;
    return row === null ? null : this.#codingTaskNotificationFromRow(row);
  }

  createCodingTaskMessageEffect(input: Omit<
    CodingTaskMessageEffect,
    "contentDigest"
  >): CodingTaskMessageEffect {
    this.#assertOpen();
    const digest = `sha256:${contentDigest(input.content)}`;
    const existing = this.getCodingTaskMessageEffect(input.taskId, input.kind);
    if (existing !== null) {
      if (existing.contentDigest !== digest || existing.content !== input.content) {
        throw new Error("coding task message effect replay differs");
      }
      return existing;
    }
    this.#database
      .query(
        `INSERT INTO coding_task_message_effects(
           task_id,kind,state,attempt_count,content,content_digest,
           provider_receipt,last_error,revision,updated_at
         ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.taskId,
        input.kind,
        input.state,
        input.attemptCount,
        input.content,
        digest,
        input.providerReceipt,
        input.lastError,
        input.revision,
        input.updatedAt,
      );
    return this.getCodingTaskMessageEffect(input.taskId, input.kind)!;
  }

  getCodingTaskMessageEffect(
    taskId: string,
    kind: CodingTaskMessageKind,
  ): CodingTaskMessageEffect | null {
    this.#assertOpen();
    const row = this.#database
      .query(
        "SELECT * FROM coding_task_message_effects WHERE task_id=? AND kind=?",
      )
      .get(taskId, kind) as CodingTaskMessageEffectRow | null;
    return row === null ? null : this.#codingTaskMessageEffectFromRow(row);
  }

  listCodingTaskMessageEffects(taskId: string): CodingTaskMessageEffect[] {
    this.#assertOpen();
    return (this.#database
      .query(
        `SELECT * FROM coding_task_message_effects
         WHERE task_id=?
         ORDER BY CASE kind
           WHEN 'acceptance' THEN 1
           WHEN 'completion_group' THEN 2
           ELSE 3 END`,
      )
      .all(taskId) as CodingTaskMessageEffectRow[]).map((row) =>
        this.#codingTaskMessageEffectFromRow(row)
      );
  }

  deleteCodingTaskCompletionEffects(taskId: string): number {
    this.#assertOpen();
    const changed = this.#database
      .query(
        `DELETE FROM coding_task_message_effects
         WHERE task_id=? AND kind IN ('completion_group','completion_direct')`,
      )
      .run(taskId);
    return Number(changed.changes);
  }

  updateCodingTaskNotificationRollup(input: {
    taskId: string;
    expectedRevision: number;
    state: CodingTaskRecord["notificationState"];
    updatedAt: number;
  }): CodingTaskRecord {
    this.#assertOpen();
    const changed = this.#database
      .query(
        `UPDATE coding_tasks SET
           notification_state=?,revision=revision+1,updated_at=?
         WHERE task_id=? AND revision=?`,
      )
      .run(
        input.state,
        input.updatedAt,
        input.taskId,
        input.expectedRevision,
      );
    if (Number(changed.changes) !== 1) {
      throw new Error(`coding task ${input.taskId} revision conflict`);
    }
    return this.getCodingTask(input.taskId)!;
  }

  transitionCodingTaskMessageEffect(input: {
    taskId: string;
    kind: CodingTaskMessageKind;
    expectedRevision: number;
    expectedState: CodingTaskMessageEffect["state"];
    nextState: CodingTaskMessageEffect["state"];
    attemptCount: number;
    providerReceipt: string;
    lastError: string;
    updatedAt: number;
  }): CodingTaskMessageEffect {
    this.#assertOpen();
    const changed = this.#database
      .query(
        `UPDATE coding_task_message_effects SET
           state=?,attempt_count=?,provider_receipt=?,last_error=?,
           revision=revision+1,updated_at=?
         WHERE task_id=? AND kind=? AND revision=? AND state=?`,
      )
      .run(
        input.nextState,
        input.attemptCount,
        input.providerReceipt,
        input.lastError,
        input.updatedAt,
        input.taskId,
        input.kind,
        input.expectedRevision,
        input.expectedState,
      );
    if (Number(changed.changes) !== 1) {
      throw new Error("coding task message effect revision conflict");
    }
    return this.getCodingTaskMessageEffect(input.taskId, input.kind)!;
  }

  transitionCodingTaskNotification(input: {
    taskId: string;
    expectedRevision: number;
    expectedState: CodingTaskNotificationRecord["state"];
    nextState: CodingTaskNotificationRecord["state"];
    targetKind: CodingTaskNotificationRecord["targetKind"];
    attemptCount: number;
    providerReceipt: string;
    lastError: string;
    updatedAt: number;
  }): CodingTaskNotificationRecord {
    this.#assertOpen();
    const changed = this.#database
      .query(
        `UPDATE coding_task_notifications SET
           state=?,target_kind=?,attempt_count=?,provider_receipt=?,
           last_error=?,revision=revision+1,updated_at=?
         WHERE task_id=? AND revision=? AND state=?`,
      )
      .run(
        input.nextState,
        input.targetKind,
        input.attemptCount,
        input.providerReceipt,
        input.lastError,
        input.updatedAt,
        input.taskId,
        input.expectedRevision,
        input.expectedState,
      );
    if (Number(changed.changes) !== 1) {
      throw new Error(`coding task notification ${input.taskId} revision conflict`);
    }
    return this.getCodingTaskNotification(input.taskId)!;
  }

  resetCodingTaskNotification(
    taskId: string,
    now: number,
  ): CodingTaskNotificationRecord | null {
    this.#assertOpen();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("coding task notification reset time is invalid");
    }
    this.#database
      .query(
        `UPDATE coding_task_notifications SET
           state='pending',attempt_count=0,target_kind='direct',
           provider_receipt='',last_error='',revision=revision+1,updated_at=?
         WHERE task_id=?`,
      )
      .run(now, taskId);
    return this.getCodingTaskNotification(taskId);
  }

  #insertLogicalCodingTask(task: LogicalCodingTask): void {
    this.#database.query(
      `INSERT INTO coding_tasks_v2(
         task_id,installation_id,conversation_session_id,source_inbox_id,
         connection_id,conversation_id,conversation_kind,actor_id,
         actor_display_name,intention,intention_digest,coding_workspace_id,
         execution_mode,status,latest_attempt_id,created_at,closed_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      task.taskId,
      task.installationId,
      task.conversationSessionId,
      task.sourceInboxId,
      task.connectionId,
      task.conversationId,
      task.conversationKind,
      task.actorId,
      task.actorDisplayName,
      task.intention,
      task.intentionDigest,
      task.codingWorkspaceId,
      task.executionMode,
      task.status,
      task.latestAttemptId,
      task.createdAt,
      task.closedAt,
    );
  }

  #insertCodingTaskAttempt(attempt: CodingTaskAttempt): void {
    this.#database.query(
      `INSERT INTO coding_task_attempts(
         attempt_id,task_id,attempt_number,continues_attempt_id,status,
         task_spec_id,permission_snapshot_id,executor_kind,executor_identity,
         current_run_id,result_id,waiting_prompt_id,revision,queued_at,
         started_at,ended_at,updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      attempt.attemptId,
      attempt.taskId,
      attempt.attemptNumber,
      attempt.continuesAttemptId,
      attempt.status,
      attempt.taskSpecId,
      attempt.permissionSnapshotId,
      attempt.executorKind,
      attempt.executorIdentity,
      attempt.currentRunId,
      attempt.resultId,
      attempt.waitingPromptId,
      attempt.revision,
      attempt.queuedAt,
      attempt.startedAt,
      attempt.endedAt,
      attempt.updatedAt,
    );
  }

  #assertAttemptAdmissionContent(input: {
    attempt: CodingTaskAttempt;
    permission: CodingPermissionSnapshot;
    spec: CodingTaskSpec;
    initialInput: CodingAttemptInput;
    acceptanceDelivery: Extract<CodingTaskDelivery, { kind: "acceptance" }>;
    scheduleAvailableAt: number;
  }): void {
    assertCodingPermissionSnapshot(input.permission);
    assertCodingTaskSpec(input.spec);
    const { snapshotDigest: _permissionDigest, ...permissionContent } = input.permission;
    const { specDigest: _specDigest, ...specContent } = input.spec;
    if (
      input.permission.snapshotDigest !== canonicalDigest(permissionContent) ||
      input.spec.specDigest !== canonicalDigest(specContent) ||
      input.initialInput.contentDigest !== sha256Text(input.initialInput.content) ||
      input.acceptanceDelivery.contentDigest !== sha256Text(input.acceptanceDelivery.content) ||
      input.permission.attemptId !== input.attempt.attemptId ||
      input.permission.permissionSnapshotId !== input.attempt.permissionSnapshotId ||
      input.spec.permissionSnapshot.snapshotDigest !== input.permission.snapshotDigest ||
      input.spec.attemptId !== input.attempt.attemptId ||
      input.spec.taskId !== input.attempt.taskId ||
      input.spec.taskSpecId !== input.attempt.taskSpecId ||
      input.initialInput.attemptId !== input.attempt.attemptId ||
      input.initialInput.kind !== "initial" ||
      input.initialInput.ordinal !== 1 ||
      input.acceptanceDelivery.attemptId !== input.attempt.attemptId ||
      !Number.isSafeInteger(input.scheduleAvailableAt) ||
      input.scheduleAvailableAt < 0
    ) {
      throw new Error("coding task attempt admission identity mismatch");
    }
  }

  #insertCodingAttemptAdmissionRows(input: {
    attempt: CodingTaskAttempt;
    permission: CodingPermissionSnapshot;
    spec: CodingTaskSpec;
    references: CodingTaskReference[];
    initialInput: CodingAttemptInput;
    acceptanceDelivery: Extract<CodingTaskDelivery, { kind: "acceptance" }>;
    scheduleAvailableAt: number;
  }): void {
    this.#database.query(
      `INSERT INTO coding_permission_snapshots(
         permission_snapshot_id,attempt_id,snapshot_json,snapshot_digest
       ) VALUES(?,?,?,?)`,
    ).run(
      input.permission.permissionSnapshotId,
      input.permission.attemptId,
      JSON.stringify(input.permission),
      input.permission.snapshotDigest,
    );
    this.#database.query(
      `INSERT INTO coding_task_specs(task_spec_id,attempt_id,spec_json,spec_digest)
       VALUES(?,?,?,?)`,
    ).run(
      input.spec.taskSpecId,
      input.spec.attemptId,
      JSON.stringify(input.spec),
      input.spec.specDigest,
    );
    for (const [index, reference] of input.references.entries()) {
      this.#database.query(
        `INSERT INTO coding_task_references(
           attempt_id,ordinal,task_id,result_id,result_digest,projection_json
         ) VALUES(?,?,?,?,?,?)`,
      ).run(
        input.attempt.attemptId,
        index + 1,
        reference.taskId,
        reference.resultId,
        reference.resultDigest,
        JSON.stringify(reference),
      );
    }
    this.#insertCodingAttemptInput(input.initialInput);
    this.#insertCodingTaskDelivery(input.acceptanceDelivery);
    this.#queueCodingAttemptScheduleIntent(
      input.attempt.attemptId,
      this.#identity.installationId,
      input.scheduleAvailableAt,
    );
    this.#database.query(
      `INSERT INTO coding_delivery_schedule_outbox(
         delivery_id,attempt_id,installation_id,available_at,state,
         created_at,updated_at
       ) VALUES(?,?,?,?,'pending',?,?)`,
    ).run(
      input.acceptanceDelivery.deliveryId,
      input.attempt.attemptId,
      this.#identity.installationId,
      input.acceptanceDelivery.updatedAt,
      input.acceptanceDelivery.createdAt,
      input.acceptanceDelivery.updatedAt,
    );
  }

  #queueCodingAttemptScheduleIntent(
    attemptId: string,
    installationId: string,
    availableAt: number,
  ): void {
    this.#database.query(
      `INSERT INTO coding_attempt_schedule_outbox(
         attempt_id,installation_id,available_at,state,created_at,updated_at
       ) VALUES(?,?,?,'pending',?,?)
       ON CONFLICT(attempt_id) DO UPDATE SET
         available_at=excluded.available_at,state='pending',updated_at=excluded.updated_at`,
    ).run(attemptId, installationId, availableAt, availableAt, availableAt);
  }

  #insertCodingAttemptInput(input: CodingAttemptInput): void {
    this.#database.query(
      `INSERT INTO coding_attempt_inputs(
         attempt_id,ordinal,kind,waiting_prompt_id,source_inbox_id,
         content,content_digest,created_at
       ) VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      input.attemptId,
      input.ordinal,
      input.kind,
      input.waitingPromptId,
      input.sourceInboxId,
      input.content,
      input.contentDigest,
      input.createdAt,
    );
  }

  #insertCodingTaskDelivery(delivery: CodingTaskDelivery): void {
    this.#database.query(
      `INSERT INTO coding_task_deliveries(
         delivery_id,attempt_id,result_id,terminal_status,kind,state,content,
         content_digest,provider_receipt,attempt_count,last_error,revision,
         created_at,updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      delivery.deliveryId,
      delivery.attemptId,
      delivery.resultId,
      delivery.terminalStatus,
      delivery.kind,
      delivery.state,
      delivery.content,
      delivery.contentDigest,
      delivery.providerReceipt,
      delivery.attemptCount,
      delivery.lastError,
      delivery.revision,
      delivery.createdAt,
      delivery.updatedAt,
    );
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("workspace store is closed");
  }

  #setInboundReplyState(inboxId: string, state: ConversationReplyState): void {
    this.#assertOpen();
    if (inboxId.trim() === "") throw new Error("inbox id is required");
    this.#database
      .query(
        `UPDATE conversation_messages SET reply_state=?
         WHERE inbox_id=? AND direction='inbound'`,
      )
      .run(state, inboxId);
  }

  #retainMessage(input: {
    messageId: string;
    retentionKey: string | null;
    inboxId: string | null;
    runtimeRunId: string | null;
    direction: "inbound" | "assistant";
    messageType: string;
    actorId: string;
    actorDisplayName: string;
    text: string;
    occurredAt: number;
    recordedAt: number;
    replyState?: ConversationReplyState;
    actorKind?: "human" | "bot" | "unknown";
    sourceForgetEpoch?: number | null;
    memoryRefs?: readonly string[];
  }): boolean {
    this.#assertOpen();
    if (
      input.messageType.trim() === "" ||
      input.actorId.trim() === "" ||
      input.text.length > 64_000 ||
      !Number.isSafeInteger(input.occurredAt) ||
      input.occurredAt < 0 ||
      !Number.isSafeInteger(input.recordedAt) ||
      input.recordedAt < 0
    ) {
      throw new Error("retained message is invalid");
    }
    const expiresAt = input.recordedAt + MESSAGE_RETENTION_MS;
    if (!Number.isSafeInteger(expiresAt)) throw new Error("retained message expiry is invalid");
    const changed = this.#database
      .query(
        `INSERT INTO conversation_messages(
           message_id,retention_key,inbox_id,runtime_run_id,direction,message_type,
           actor_id,actor_display_name,text,occurred_at,recorded_at,expires_at,reply_state,
           actor_kind,source_forget_epoch,memory_refs_json
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT DO NOTHING`,
      )
      .run(
        input.messageId,
        input.retentionKey,
        input.inboxId,
        input.runtimeRunId,
        input.direction,
        input.messageType,
        input.actorId,
        input.actorDisplayName.slice(0, 500),
        input.text,
        input.occurredAt,
        input.recordedAt,
        expiresAt,
        input.replyState ?? "none",
        input.actorKind ?? (input.direction === "assistant" ? "bot" : "unknown"),
        input.direction === "assistant" ? input.sourceForgetEpoch ?? null : null,
        JSON.stringify([...new Set(input.memoryRefs ?? [])]),
      );
    return Number(changed.changes) === 1;
  }

  #bundleFromRow(row: StaticBundleRow): StaticBundleRecord {
    return {
      bundleId: row.bundle_id,
      label: row.label,
      buildId: row.build_id,
      releaseDigest: row.release_digest,
      status: row.status,
      revision: row.revision,
      segmentCount: row.segment_count,
      importedAt: row.imported_at,
      active: row.active === 1,
    };
  }

  #dynamicFromRow(row: DynamicCandidateRow): DynamicKnowledgeCandidate {
    return entryFromRow(row as never);
  }

  #codingTaskFromRow(row: CodingTaskRow): CodingTaskRecord {
    // Rows written before these two fields existed carry neither, while the
    // record type promises both. Every consumer fails closed, so the defaults
    // are the restrictive ones rather than a lie about the stored value.
    const snapshot = JSON.parse(row.agent_snapshot_json) as Omit<
      CodingTaskRecord["agentSnapshot"],
      "discloseCodePaths" | "thinkingEffort"
    > & Partial<Pick<
      CodingTaskRecord["agentSnapshot"],
      "discloseCodePaths" | "thinkingEffort"
    >>;
    return {
      taskId: row.task_id,
      installationId: row.installation_id,
      sourceInboxId: row.source_inbox_id,
      connectionId: row.connection_id,
      conversationId: row.conversation_id,
      conversationKind: row.conversation_kind,
      actorId: row.actor_id,
      actorDisplayName: row.actor_display_name,
      request: row.request,
      requestDigest: row.request_digest,
      agentId: row.agent_id,
      agentRevision: row.agent_revision,
      agentSnapshot: {
        ...snapshot,
        discloseCodePaths: snapshot.discloseCodePaths ?? false,
        thinkingEffort: snapshot.thinkingEffort ?? null,
      },
      agentSnapshotDigest: row.agent_snapshot_digest,
      codingWorkspaceId: row.coding_workspace_id,
      codingWorkspaceRevision: row.coding_workspace_revision,
      codingWorkspaceRootDigest: row.coding_workspace_root_digest,
      authoritySnapshot: (() => {
        const parsed = JSON.parse(row.authority_snapshot_json) as Partial<
          CodingTaskRecord["authoritySnapshot"]
        >;
        return {
          ...parsed,
          capabilities: ["coding"],
          requiresWrite: parsed.requiresWrite ?? true,
        } as CodingTaskRecord["authoritySnapshot"];
      })(),
      executionMode: row.execution_mode,
      taskBrief: (() => {
        const parsed = JSON.parse(row.task_brief_json) as Partial<
          CodingTaskRecord["taskBrief"]
        >;
        return parsed.schemaVersion === "voxloom.coding-task-brief.v1" ||
            parsed.schemaVersion === "voxloom.coding-task-brief.v2"
          ? (parsed as CodingTaskRecord["taskBrief"])
          : {
              schemaVersion: "voxloom.coding-task-brief.v1",
              intention: "",
              steps: [],
              deliverables: [],
              source: "fallback",
            };
      })(),
      taskBriefDigest: row.task_brief_digest,
      messageProtocolVersion: row.message_protocol_version,
      completionDelivery: row.completion_delivery,
      status: row.status,
      executorKind: row.executor_kind,
      executorIdentity: row.executor_identity,
      delegate: row.delegate_json === ""
        ? null
        : JSON.parse(row.delegate_json) as CodingTaskRecord["delegate"],
      attemptCount: row.attempt_count,
      revision: row.revision,
      runtimeSessionId: row.runtime_session_id,
      parentRuntimeRunId: row.parent_runtime_run_id,
      resumeId: row.resume_id,
      childRuntimeRunIds: JSON.parse(row.child_runtime_run_ids_json) as string[],
      integrationState: row.integration_state,
      resultText: row.result_text,
      errorText: row.error_text,
      notificationState: row.notification_state,
      publicProjection: (() => {
        const parsed = JSON.parse(row.public_projection_json) as Partial<
          CodingTaskRecord["publicProjection"]
        >;
        return parsed.schemaVersion === "voxloom.coding-public-projection.v1"
          ? parsed as CodingTaskRecord["publicProjection"]
          : {
              schemaVersion: "voxloom.coding-public-projection.v1",
              intention: "",
              status: row.status,
              summary: "",
              resumable: row.status === "waiting",
            };
      })(),
      publicProjectionDigest: row.public_projection_digest,
      admittedAt: row.admitted_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      updatedAt: row.updated_at,
    };
  }

  #codingTaskMessageEffectFromRow(
    row: CodingTaskMessageEffectRow,
  ): CodingTaskMessageEffect {
    return {
      taskId: row.task_id,
      kind: row.kind,
      state: row.state,
      attemptCount: row.attempt_count,
      content: row.content,
      contentDigest: row.content_digest,
      providerReceipt: row.provider_receipt,
      lastError: row.last_error,
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }

  #appendCodingTaskEvent(
    taskId: string,
    eventType: string,
    detail: Record<string, unknown>,
    createdAt: number,
  ): void {
    this.#database
      .query(
        `INSERT INTO coding_task_events(
           task_id,sequence,event_type,detail_json,created_at
         ) SELECT ?,COALESCE(MAX(sequence),0)+1,?,?,?
           FROM coding_task_events WHERE task_id=?`,
      )
      .run(taskId, eventType, JSON.stringify(detail), createdAt, taskId);
  }

  #codingTaskRunFromRow(row: CodingTaskRunRow): CodingTaskRunRecord {
    return {
      taskId: row.task_id,
      runtimeRunId: row.runtime_run_id,
      runtimeSessionId: row.runtime_session_id,
      role: row.role,
      status: row.status,
      receipt: JSON.parse(row.receipt_json) as Record<string, unknown>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #codingTaskNotificationFromRow(
    row: CodingTaskNotificationRow,
  ): CodingTaskNotificationRecord {
    return {
      taskId: row.task_id,
      state: row.state,
      attemptCount: row.attempt_count,
      targetKind: row.target_kind,
      providerReceipt: row.provider_receipt,
      lastError: row.last_error,
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }
}

function upgradeCodingDeliveryTerminalStatus(database: Database): void {
  const table = database.query(
    "SELECT sql FROM sqlite_schema WHERE type='table' AND name='coding_task_deliveries'",
  ).get() as { sql: string } | null;
  if (table === null || table.sql.includes("waiting_user")) return;
  const legacyColumns = new Set((database.query(
    "PRAGMA table_info(coding_task_deliveries)",
  ).all() as Array<{ name: string }>).map((column) => column.name));
  const legacyValue = (column: string, fallback: string): string =>
    legacyColumns.has(column) ? column : fallback;
  database.exec(`
    ALTER TABLE coding_delivery_schedule_outbox RENAME TO coding_delivery_schedule_outbox_v13;
    ALTER TABLE coding_task_deliveries RENAME TO coding_task_deliveries_v13;
    CREATE TABLE coding_task_deliveries(
      delivery_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL REFERENCES coding_task_attempts(attempt_id),
      result_id TEXT,
      terminal_status TEXT CHECK(terminal_status IN ('completed','failed','waiting_user','cancelled')),
      kind TEXT NOT NULL CHECK(kind IN ('acceptance','completion_group','completion_direct')),
      stage TEXT NOT NULL DEFAULT 'acceptance',
      channel TEXT NOT NULL DEFAULT '',
      target_conversation_id TEXT NOT NULL DEFAULT '',
      source_transport_message_id TEXT NOT NULL DEFAULT '',
      provider_idempotency_key TEXT NOT NULL DEFAULT '',
      presentation_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK(state IN ('pending','delivering','retry','delivered','dead_letter')),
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
    ) SELECT
      delivery_id,attempt_id,result_id,terminal_status,kind,
      ${legacyValue("stage", "CASE WHEN kind='acceptance' THEN 'acceptance' ELSE 'terminal' END")},
      ${legacyValue("channel", "''")},
      ${legacyValue("target_conversation_id", "''")},
      ${legacyValue("source_transport_message_id", "''")},
      ${legacyValue("provider_idempotency_key", "'legacy:' || delivery_id")},
      ${legacyValue("presentation_json", "'{}'")},
      state,content,content_digest,provider_receipt,
      ${legacyValue("provider_message_id", "''")},
      attempt_count,last_error,revision,created_at,updated_at
    FROM coding_task_deliveries_v13;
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
      delivery_id,attempt_id,installation_id,available_at,state,created_at,updated_at
    ) SELECT
      delivery_id,attempt_id,installation_id,available_at,state,created_at,updated_at
    FROM coding_delivery_schedule_outbox_v13;
    DROP TABLE coding_delivery_schedule_outbox_v13;
    DROP TABLE coding_task_deliveries_v13;
  `);
}

function logicalCodingTaskFromRow(row: Record<string, unknown>): LogicalCodingTask {
  return {
    taskId: String(row["task_id"]),
    installationId: String(row["installation_id"]),
    conversationSessionId: String(row["conversation_session_id"]),
    sourceInboxId: String(row["source_inbox_id"]),
    connectionId: String(row["connection_id"]),
    conversationId: String(row["conversation_id"]),
    conversationKind: row["conversation_kind"] as "group" | "direct",
    actorId: String(row["actor_id"]),
    actorDisplayName: String(row["actor_display_name"]),
    intention: String(row["intention"]),
    intentionDigest: String(row["intention_digest"]),
    codingWorkspaceId: String(row["coding_workspace_id"]),
    executionMode: row["execution_mode"] as LogicalCodingTask["executionMode"],
    status: row["status"] as LogicalCodingTask["status"],
    latestAttemptId: String(row["latest_attempt_id"]),
    createdAt: Number(row["created_at"]),
    closedAt: nullableNumber(row["closed_at"]),
  };
}

function codingTaskAttemptFromRow(row: Record<string, unknown>): CodingTaskAttempt {
  return {
    attemptId: String(row["attempt_id"]),
    taskId: String(row["task_id"]),
    attemptNumber: Number(row["attempt_number"]),
    continuesAttemptId: nullableString(row["continues_attempt_id"]),
    status: row["status"] as CodingTaskAttempt["status"],
    taskSpecId: String(row["task_spec_id"]),
    permissionSnapshotId: String(row["permission_snapshot_id"]),
    executorKind: row["executor_kind"] as CodingTaskAttempt["executorKind"],
    executorIdentity: String(row["executor_identity"]),
    currentRunId: nullableString(row["current_run_id"]),
    resultId: nullableString(row["result_id"]),
    waitingPromptId: nullableString(row["waiting_prompt_id"]),
    revision: Number(row["revision"]),
    queuedAt: Number(row["queued_at"]),
    startedAt: nullableNumber(row["started_at"]),
    endedAt: nullableNumber(row["ended_at"]),
    updatedAt: Number(row["updated_at"]),
  };
}

function codingAttemptInputFromRow(row: Record<string, unknown>): CodingAttemptInput {
  return {
    attemptId: String(row["attempt_id"]),
    ordinal: Number(row["ordinal"]),
    kind: row["kind"] as CodingAttemptInput["kind"],
    waitingPromptId: nullableString(row["waiting_prompt_id"]),
    sourceInboxId: String(row["source_inbox_id"]),
    content: String(row["content"]),
    contentDigest: String(row["content_digest"]),
    createdAt: Number(row["created_at"]),
  };
}

function codingWaitingPromptFromRow(row: Record<string, unknown>): CodingWaitingPrompt {
  return {
    waitingPromptId: String(row["waiting_prompt_id"]),
    attemptId: String(row["attempt_id"]),
    prompt: String(row["prompt"]),
    promptDigest: String(row["prompt_digest"]),
    state: row["state"] as CodingWaitingPrompt["state"],
    expectedAttemptRevision: Number(row["expected_attempt_revision"]),
    expiresAt: Number(row["expires_at"]),
    answeredByInboxId: nullableString(row["answered_by_inbox_id"]),
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
  };
}

function codingTaskResultFromRow(row: Record<string, unknown>): CodingTaskResult {
  return {
    resultId: String(row["result_id"]),
    attemptId: String(row["attempt_id"]),
    quality: row["quality"] as CodingTaskResult["quality"],
    summary: String(row["summary"]),
    facts: JSON.parse(String(row["facts_json"])) as string[],
    evidence: JSON.parse(String(row["evidence_json"])) as CodingTaskResult["evidence"],
    artifacts: JSON.parse(String(row["artifacts_json"])) as CodingTaskResult["artifacts"],
    gaps: JSON.parse(String(row["gaps_json"])) as string[],
    resultDigest: String(row["result_digest"]),
    createdAt: Number(row["created_at"]),
  };
}

function codingExecutionRunFromRow(row: Record<string, unknown>): CodingExecutionRun {
  return {
    runId: String(row["run_id"]),
    attemptId: String(row["attempt_id"]),
    generation: Number(row["generation"]),
    replacesRunId: nullableString(row["replaces_run_id"]),
    runtimeSessionId: String(row["runtime_session_id"]),
    runtimeRunId: String(row["runtime_run_id"]),
    role: row["role"] as CodingExecutionRun["role"],
    status: row["status"] as CodingExecutionRun["status"],
    authorityDigest: String(row["authority_digest"]),
    effectiveInputDigest: String(row["effective_input_digest"]),
    receipt: JSON.parse(String(row["receipt_json"])) as Record<string, unknown>,
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
    endedAt: nullableNumber(row["ended_at"]),
  };
}

function codingTaskDeliveryFromRow(row: Record<string, unknown>): CodingTaskDelivery {
  const base = {
    deliveryId: String(row["delivery_id"]),
    attemptId: String(row["attempt_id"]),
    state: row["state"] as CodingTaskDelivery["state"],
    content: String(row["content"]),
    contentDigest: String(row["content_digest"]),
    providerReceipt: String(row["provider_receipt"]),
    attemptCount: Number(row["attempt_count"]),
    lastError: String(row["last_error"]),
    revision: Number(row["revision"]),
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
  };
  if (row["kind"] === "acceptance") {
    return { ...base, kind: "acceptance", resultId: null, terminalStatus: null };
  }
  return {
    ...base,
    kind: row["kind"] as "completion_group" | "completion_direct",
    resultId: nullableString(row["result_id"]),
    terminalStatus: row["terminal_status"] as "completed" | "failed" | "waiting_user" | "cancelled",
  };
}

function codingAttemptScheduleIntentFromRow(
  row: Record<string, unknown>,
): CodingAttemptScheduleIntentRecord {
  return {
    attemptId: String(row["attempt_id"]),
    installationId: String(row["installation_id"]),
    availableAt: Number(row["available_at"]),
    state: row["state"] as CodingAttemptScheduleIntentRecord["state"],
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
  };
}

function codingDeliveryScheduleIntentFromRow(
  row: Record<string, unknown>,
): CodingDeliveryScheduleIntentRecord {
  return {
    deliveryId: String(row["delivery_id"]),
    attemptId: String(row["attempt_id"]),
    installationId: String(row["installation_id"]),
    availableAt: Number(row["available_at"]),
    state: row["state"] as CodingDeliveryScheduleIntentRecord["state"],
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
  };
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function isTerminalAttempt(status: CodingAttemptStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function validAttemptTransition(
  from: CodingAttemptStatus,
  to: CodingAttemptStatus,
): boolean {
  if (from === to) return !isTerminalAttempt(from);
  if (from === "queued") return to === "running" || to === "cancelled";
  if (from === "running") {
    return to === "waiting_user" || to === "completed" || to === "failed" ||
      to === "cancelled";
  }
  if (from === "waiting_user") {
    return to === "queued" || to === "running" || to === "cancelled";
  }
  return false;
}
