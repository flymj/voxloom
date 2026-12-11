import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { TaskExecutionState } from "../plugins/task-connector-contract.ts";

/**
 * Task Core storage. One SQLite file of its own (not the registry, not the
 * personal control store). Five record kinds:
 *
 * - Task: the unit of work VoxLoom tracks. It owns no external fields.
 * - Link: one external task bound to a Task (zero or more per Task).
 * - Run: one execution of a Task. It points at a personal task; it is not an executor.
 * - Inbound activity: something that happened in the external system.
 * - Outbound operation: something VoxLoom intends to write (external system or feedback conversation).
 *
 * The two activity tables are deliberately separate: their dedupe keys, retry
 * rules and recovery differ.
 */

export const TASK_STATES = [
  /** Seen in the external system; not taken (reason in `note`). */
  "observed",
  /** Claim intent is recorded; the external write may or may not have happened. */
  "claiming",
  /** Externally taken; the Run is not admitted yet. */
  "claimed",
  "running",
  "waiting_input",
  "completed",
  "failed",
  /** The Run was cut off (host restart). Needs a person; never re-run automatically. */
  "interrupted",
  "cancelled",
  /** Taken, then handed back because the Run could not start. */
  "released",
  /** Created in the external system by an Agent; someone else is expected to take it. */
  "dispatched",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** States in which a Task holds a concurrency slot. */
export const ACTIVE_TASK_STATES: readonly TaskState[] = ["claiming", "claimed", "running", "waiting_input"];
/** States from which a new Run may be opened by an explicit, allowed external request. */
export const SETTLED_TASK_STATES: readonly TaskState[] = ["completed", "failed", "interrupted", "cancelled", "released"];

export type TaskOrigin = "external" | "created" | "local";

export interface TaskRecord {
  taskId: string;
  instanceId: string;
  origin: TaskOrigin;
  state: TaskState;
  title: string;
  body: string;
  /** Task-level continuity kept between Runs (run event logs expire). */
  summary: string;
  note: string | null;
  runCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface LinkRecord {
  linkId: string;
  taskId: string;
  instanceId: string;
  externalId: string;
  url: string | null;
  rawStatus: string;
  executionState: TaskExecutionState;
  version: string | null;
  activityCursor: string | null;
  /** True once the activity stream has been read at least once (the first read only sets the baseline). */
  activityBaselined: boolean;
  lastSeenAt: number;
}

export type RunStatus = "pending" | "admitted" | "running" | "waiting_input" | "completed" | "failed" | "cancelled" | "interrupted";
export const OPEN_RUN_STATUSES: readonly RunStatus[] = ["pending", "admitted", "running", "waiting_input"];

export interface RunRecord {
  runId: string;
  taskId: string;
  seq: number;
  /** Admission key of the personal task: a replay returns the same task. */
  idempotencyKey: string;
  userId: string;
  agentId: string;
  /** Personal task ID once admitted. */
  requestId: string | null;
  status: RunStatus;
  input: string;
  eventCursor: number;
  lastProgressAt: number | null;
  pendingQuestion: string | null;
  resultText: string | null;
  errorCode: string | null;
  createdAt: number;
  endedAt: number | null;
}

export type InboundClassification =
  /** Written by this host (operation marker, known reference, or dedicated router account). */
  | "self"
  | "answer"
  | "continue"
  | "reopen"
  | "external_close"
  /** Recorded only; never a command. */
  | "ignored";

export interface InboundActivityRecord {
  instanceId: string;
  externalId: string;
  activityId: string;
  taskId: string;
  kind: string;
  authorId: string | null;
  authorName: string | null;
  occurredAt: number | null;
  body: string;
  toRawStatus: string | null;
  rawRef: string | null;
  classification: InboundClassification | null;
  handledAt: number | null;
  handledNote: string | null;
  receivedAt: number;
}

export type OutboundKind =
  | "claim"
  | "accepted"
  | "progress"
  | "question"
  | "result"
  | "failure"
  | "interrupted"
  | "release"
  | "status"
  | "create"
  | "notice";
export type OutboundTarget = "external" | "feedback";
/**
 * pending → sending → sent → confirmed, or → unknown (reconcile) / abandoned.
 * `sending` is written BEFORE the external call; a row found in `sending` after
 * a restart is an unknown outcome, never a retry.
 */
export type OutboundStatus = "pending" | "sending" | "sent" | "confirmed" | "unknown" | "abandoned";

export interface OutboundRecord {
  seq: number;
  operationId: string;
  instanceId: string;
  taskId: string;
  target: OutboundTarget;
  kind: OutboundKind;
  payload: Record<string, unknown>;
  status: OutboundStatus;
  attempts: number;
  nextAttemptAt: number;
  externalRef: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskEventRecord {
  seq: number;
  taskId: string;
  at: number;
  kind: string;
  detail: Record<string, unknown>;
}

export interface InstanceStateRecord {
  instanceId: string;
  health: "ok" | "degraded" | "auth_required" | "unknown";
  detail: string | null;
  lastPollAt: number | null;
  lastOkAt: number | null;
  consecutiveFailures: number;
  /** Health value the feedback conversation was last told about. */
  alertedHealth: string | null;
  actorId: string | null;
}

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('external','created','local')),
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  note TEXT,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX tasks_by_state ON tasks(instance_id, state);
CREATE TABLE links (
  link_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  instance_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  url TEXT,
  raw_status TEXT NOT NULL,
  execution_state TEXT NOT NULL,
  version TEXT,
  activity_cursor TEXT,
  activity_baselined INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  UNIQUE(instance_id, external_id)
);
CREATE INDEX links_by_task ON links(task_id);
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  seq INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  request_id TEXT,
  status TEXT NOT NULL,
  input TEXT NOT NULL,
  event_cursor INTEGER NOT NULL DEFAULT 0,
  last_progress_at INTEGER,
  pending_question TEXT,
  result_text TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE(task_id, seq)
);
CREATE INDEX runs_open ON runs(status);
CREATE TABLE inbound_activities (
  instance_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  author_id TEXT,
  author_name TEXT,
  occurred_at INTEGER,
  body TEXT NOT NULL,
  to_raw_status TEXT,
  raw_ref TEXT,
  classification TEXT,
  handled_at INTEGER,
  handled_note TEXT,
  received_at INTEGER NOT NULL,
  PRIMARY KEY(instance_id, external_id, activity_id)
);
CREATE INDEX inbound_unhandled ON inbound_activities(task_id) WHERE handled_at IS NULL;
CREATE TABLE outbound_operations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL UNIQUE,
  dedupe_key TEXT NOT NULL UNIQUE,
  instance_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK(target IN ('external','feedback')),
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','sending','sent','confirmed','unknown','abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  external_ref TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX outbound_open ON outbound_operations(status, next_attempt_at);
CREATE INDEX outbound_by_task ON outbound_operations(task_id, seq);
CREATE TABLE task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX task_events_by_task ON task_events(task_id, seq);
CREATE TABLE instance_state (
  instance_id TEXT PRIMARY KEY,
  health TEXT NOT NULL,
  detail TEXT,
  last_poll_at INTEGER,
  last_ok_at INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  alerted_health TEXT,
  actor_id TEXT
);
CREATE TABLE router_lease (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  generation INTEGER NOT NULL
);
`;

type TaskRow = { task_id: string; instance_id: string; origin: TaskOrigin; state: TaskState; title: string; body: string; summary: string; note: string | null; run_count: number; created_at: number; updated_at: number };
type LinkRow = { link_id: string; task_id: string; instance_id: string; external_id: string; url: string | null; raw_status: string; execution_state: TaskExecutionState; version: string | null; activity_cursor: string | null; activity_baselined: number; last_seen_at: number };
type RunRow = { run_id: string; task_id: string; seq: number; idempotency_key: string; user_id: string; agent_id: string; request_id: string | null; status: RunStatus; input: string; event_cursor: number; last_progress_at: number | null; pending_question: string | null; result_text: string | null; error_code: string | null; created_at: number; ended_at: number | null };
type InboundRow = { instance_id: string; external_id: string; activity_id: string; task_id: string; kind: string; author_id: string | null; author_name: string | null; occurred_at: number | null; body: string; to_raw_status: string | null; raw_ref: string | null; classification: InboundClassification | null; handled_at: number | null; handled_note: string | null; received_at: number };
type OutboundRow = { seq: number; operation_id: string; instance_id: string; task_id: string; target: OutboundTarget; kind: OutboundKind; payload: string; status: OutboundStatus; attempts: number; next_attempt_at: number; external_ref: string | null; last_error: string | null; created_at: number; updated_at: number };
type EventRow = { seq: number; task_id: string; at: number; kind: string; detail: string };
type InstanceRow = { instance_id: string; health: InstanceStateRecord["health"]; detail: string | null; last_poll_at: number | null; last_ok_at: number | null; consecutive_failures: number; alerted_health: string | null; actor_id: string | null };

const task = (r: TaskRow): TaskRecord => ({ taskId: r.task_id, instanceId: r.instance_id, origin: r.origin, state: r.state, title: r.title, body: r.body, summary: r.summary, note: r.note, runCount: r.run_count, createdAt: r.created_at, updatedAt: r.updated_at });
const link = (r: LinkRow): LinkRecord => ({ linkId: r.link_id, taskId: r.task_id, instanceId: r.instance_id, externalId: r.external_id, url: r.url, rawStatus: r.raw_status, executionState: r.execution_state, version: r.version, activityCursor: r.activity_cursor, activityBaselined: r.activity_baselined === 1, lastSeenAt: r.last_seen_at });
const run = (r: RunRow): RunRecord => ({ runId: r.run_id, taskId: r.task_id, seq: r.seq, idempotencyKey: r.idempotency_key, userId: r.user_id, agentId: r.agent_id, requestId: r.request_id, status: r.status, input: r.input, eventCursor: r.event_cursor, lastProgressAt: r.last_progress_at, pendingQuestion: r.pending_question, resultText: r.result_text, errorCode: r.error_code, createdAt: r.created_at, endedAt: r.ended_at });
const inbound = (r: InboundRow): InboundActivityRecord => ({ instanceId: r.instance_id, externalId: r.external_id, activityId: r.activity_id, taskId: r.task_id, kind: r.kind, authorId: r.author_id, authorName: r.author_name, occurredAt: r.occurred_at, body: r.body, toRawStatus: r.to_raw_status, rawRef: r.raw_ref, classification: r.classification, handledAt: r.handled_at, handledNote: r.handled_note, receivedAt: r.received_at });
const outbound = (r: OutboundRow): OutboundRecord => ({ seq: r.seq, operationId: r.operation_id, instanceId: r.instance_id, taskId: r.task_id, target: r.target, kind: r.kind, payload: JSON.parse(r.payload) as Record<string, unknown>, status: r.status, attempts: r.attempts, nextAttemptAt: r.next_attempt_at, externalRef: r.external_ref, lastError: r.last_error, createdAt: r.created_at, updatedAt: r.updated_at });
const event = (r: EventRow): TaskEventRecord => ({ seq: r.seq, taskId: r.task_id, at: r.at, kind: r.kind, detail: JSON.parse(r.detail) as Record<string, unknown> });
const instance = (r: InstanceRow): InstanceStateRecord => ({ instanceId: r.instance_id, health: r.health, detail: r.detail, lastPollAt: r.last_poll_at, lastOkAt: r.last_ok_at, consecutiveFailures: r.consecutive_failures, alertedHealth: r.alerted_health, actorId: r.actor_id });

export function newOperationId(): string {
  return randomUUID().replaceAll("-", "");
}

export function runIdempotencyKey(taskId: string, seq: number): string {
  return `task-connector:${taskId}:run:${seq}`;
}

export interface EnqueueOutboundInput {
  instanceId: string;
  taskId: string;
  target: OutboundTarget;
  kind: OutboundKind;
  payload: Record<string, unknown>;
  /** One logical write per key: enqueueing the same key twice returns the first row. */
  dedupeKey: string;
  operationId?: string;
  now: number;
}

export class TaskConnectorStore {
  readonly #db: Database;

  private constructor(db: Database) {
    this.#db = db;
  }

  static open(path: string): TaskConnectorStore {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new Database(path, { create: true, strict: true });
    configureSqliteJournalMode(db, { path });
    db.exec("PRAGMA foreign_keys=ON;");
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    if (version > SCHEMA_VERSION) {
      db.close();
      throw new Error(`task connector store schema ${version} is newer than this build (${SCHEMA_VERSION})`);
    }
    if (version === 0) db.transaction(() => { db.exec(SCHEMA); db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`); }).immediate();
    return new TaskConnectorStore(db);
  }

  close(): void {
    this.#db.close();
  }

  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn).immediate();
  }

  // ---- router lease (one poller per deployment) ----

  acquireLease(owner: string, now: number, ttlMs: number): boolean {
    return this.transaction(() => {
      const current = this.#db.query<{ owner: string; expires_at: number }, []>("SELECT owner, expires_at FROM router_lease WHERE singleton=1").get();
      if (current && current.owner !== owner && current.expires_at > now) return false;
      this.#db.query("INSERT INTO router_lease(singleton, owner, expires_at, generation) VALUES(1, ?, ?, 1) ON CONFLICT(singleton) DO UPDATE SET generation=router_lease.generation + CASE WHEN router_lease.owner=excluded.owner THEN 0 ELSE 1 END, owner=excluded.owner, expires_at=excluded.expires_at").run(owner, now + ttlMs);
      return true;
    });
  }

  ownsLease(owner: string, now: number): boolean {
    const current = this.#db.query<{ owner: string; expires_at: number }, []>("SELECT owner, expires_at FROM router_lease WHERE singleton=1").get();
    return !!current && current.owner === owner && current.expires_at > now;
  }

  releaseLease(owner: string): void {
    this.#db.query("DELETE FROM router_lease WHERE singleton=1 AND owner=?").run(owner);
  }

  // ---- tasks and links ----

  getTask(taskId: string): TaskRecord | null {
    const row = this.#db.query<TaskRow, [string]>("SELECT * FROM tasks WHERE task_id=?").get(taskId);
    return row ? task(row) : null;
  }

  listTasks(filter: { instanceId?: string; states?: readonly TaskState[]; limit?: number; before?: number } = {}): TaskRecord[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.instanceId !== undefined) { where.push("instance_id=?"); args.push(filter.instanceId); }
    if (filter.states?.length) { where.push(`state IN (${filter.states.map(() => "?").join(",")})`); args.push(...filter.states); }
    if (filter.before !== undefined) { where.push("updated_at<?"); args.push(filter.before); }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, task_id LIMIT ?`;
    return this.#db.query<TaskRow, (string | number)[]>(sql).all(...args, Math.min(Math.max(filter.limit ?? 50, 1), 200)).map(task);
  }

  countActive(instanceId: string): number {
    return this.#db.query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM tasks WHERE instance_id=? AND state IN (${ACTIVE_TASK_STATES.map(() => "?").join(",")})`).get(instanceId, ...ACTIVE_TASK_STATES)!.n;
  }

  findLink(instanceId: string, externalId: string): LinkRecord | null {
    const row = this.#db.query<LinkRow, [string, string]>("SELECT * FROM links WHERE instance_id=? AND external_id=?").get(instanceId, externalId);
    return row ? link(row) : null;
  }

  linksOf(taskId: string): LinkRecord[] {
    return this.#db.query<LinkRow, [string]>("SELECT * FROM links WHERE task_id=? ORDER BY rowid").all(taskId).map(link);
  }

  /**
   * Links whose task still needs its external activity followed: every task
   * that holds a slot, and settled ones that changed after `settledSince`.
   */
  followedLinks(instanceId: string, settledSince: number): LinkRecord[] {
    const marks = ACTIVE_TASK_STATES.map(() => "?").join(",");
    return this.#db.query<LinkRow, (string | number)[]>(`SELECT l.* FROM links l JOIN tasks t ON t.task_id=l.task_id WHERE l.instance_id=? AND t.state NOT IN ('observed','dispatched') AND (t.state IN (${marks}) OR t.updated_at>=?) ORDER BY l.last_seen_at`).all(instanceId, ...ACTIVE_TASK_STATES, settledSince).map(link);
  }

  /**
   * Record an external task the first time it is seen. The UNIQUE(instance, external ID)
   * constraint is what makes a second sighting a no-op, whatever the poll overlap.
   */
  createLinkedTask(input: { instanceId: string; origin: TaskOrigin; state: TaskState; title: string; body: string; note?: string | null; externalId: string; url: string | null; rawStatus: string; executionState: TaskExecutionState; version: string | null; now: number }): { task: TaskRecord; link: LinkRecord; created: boolean } {
    return this.transaction(() => {
      const existing = this.findLink(input.instanceId, input.externalId);
      if (existing) return { task: this.getTask(existing.taskId)!, link: existing, created: false };
      const taskId = randomUUID(), linkId = randomUUID();
      this.#db.query("INSERT INTO tasks(task_id, instance_id, origin, state, title, body, note, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(taskId, input.instanceId, input.origin, input.state, input.title, input.body, input.note ?? null, input.now, input.now);
      this.#db.query("INSERT INTO links(link_id, task_id, instance_id, external_id, url, raw_status, execution_state, version, last_seen_at) VALUES(?,?,?,?,?,?,?,?,?)").run(linkId, taskId, input.instanceId, input.externalId, input.url, input.rawStatus, input.executionState, input.version, input.now);
      this.appendEvent(taskId, input.now, "task.recorded", { origin: input.origin, state: input.state, externalId: input.externalId, url: input.url });
      return { task: this.getTask(taskId)!, link: this.findLink(input.instanceId, input.externalId)!, created: true };
    });
  }

  /** A Task with no Link yet (an Agent-created task before the external write, or a local task). */
  createUnlinkedTask(input: { instanceId: string; origin: TaskOrigin; state: TaskState; title: string; body: string; now: number }): TaskRecord {
    return this.transaction(() => {
      const taskId = randomUUID();
      this.#db.query("INSERT INTO tasks(task_id, instance_id, origin, state, title, body, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)").run(taskId, input.instanceId, input.origin, input.state, input.title, input.body, input.now, input.now);
      this.appendEvent(taskId, input.now, "task.recorded", { origin: input.origin, state: input.state });
      return this.getTask(taskId)!;
    });
  }

  attachLink(input: { taskId: string; instanceId: string; externalId: string; url: string | null; rawStatus: string; executionState: TaskExecutionState; version: string | null; now: number }): LinkRecord {
    return this.transaction(() => {
      const existing = this.findLink(input.instanceId, input.externalId);
      if (existing) return existing;
      this.#db.query("INSERT INTO links(link_id, task_id, instance_id, external_id, url, raw_status, execution_state, version, last_seen_at) VALUES(?,?,?,?,?,?,?,?,?)").run(randomUUID(), input.taskId, input.instanceId, input.externalId, input.url, input.rawStatus, input.executionState, input.version, input.now);
      this.appendEvent(input.taskId, input.now, "link.attached", { externalId: input.externalId, url: input.url });
      return this.findLink(input.instanceId, input.externalId)!;
    });
  }

  observeLink(linkId: string, seen: { rawStatus: string; executionState: TaskExecutionState; version: string | null; url: string | null; now: number }): void {
    this.#db.query("UPDATE links SET raw_status=?, execution_state=?, version=?, url=COALESCE(?, url), last_seen_at=? WHERE link_id=?").run(seen.rawStatus, seen.executionState, seen.version, seen.url, seen.now, linkId);
  }

  advanceActivityCursor(linkId: string, cursor: string | null): void {
    this.#db.query("UPDATE links SET activity_cursor=?, activity_baselined=1 WHERE link_id=?").run(cursor, linkId);
  }

  /**
   * Move a Task between states. `from` makes it a compare-and-set: a stale
   * decision (another step already moved the task) changes nothing.
   */
  setTaskState(taskId: string, state: TaskState, now: number, options: { from?: readonly TaskState[]; note?: string | null; detail?: Record<string, unknown> } = {}): boolean {
    return this.transaction(() => {
      const current = this.getTask(taskId);
      if (!current || (options.from && !options.from.includes(current.state))) return false;
      this.#db.query("UPDATE tasks SET state=?, note=?, updated_at=? WHERE task_id=?").run(state, options.note === undefined ? current.note : options.note, now, taskId);
      if (current.state !== state) this.appendEvent(taskId, now, "task.state", { from: current.state, to: state, ...(options.note ? { note: options.note } : {}), ...options.detail });
      return true;
    });
  }

  refreshTaskText(taskId: string, title: string, body: string, now: number): void {
    this.#db.query("UPDATE tasks SET title=?, body=?, updated_at=? WHERE task_id=? AND (title<>? OR body<>?)").run(title, body, now, taskId, title, body);
  }

  setTaskSummary(taskId: string, summary: string, now: number): void {
    this.#db.query("UPDATE tasks SET summary=?, updated_at=? WHERE task_id=?").run(summary, now, taskId);
  }

  // ---- runs ----

  getRun(runId: string): RunRecord | null {
    const row = this.#db.query<RunRow, [string]>("SELECT * FROM runs WHERE run_id=?").get(runId);
    return row ? run(row) : null;
  }

  runsOf(taskId: string): RunRecord[] {
    return this.#db.query<RunRow, [string]>("SELECT * FROM runs WHERE task_id=? ORDER BY seq").all(taskId).map(run);
  }

  latestRun(taskId: string): RunRecord | null {
    const row = this.#db.query<RunRow, [string]>("SELECT * FROM runs WHERE task_id=? ORDER BY seq DESC LIMIT 1").get(taskId);
    return row ? run(row) : null;
  }

  openRuns(instanceId?: string): RunRecord[] {
    const marks = OPEN_RUN_STATUSES.map(() => "?").join(",");
    const rows = instanceId === undefined
      ? this.#db.query<RunRow, string[]>(`SELECT * FROM runs WHERE status IN (${marks}) ORDER BY created_at`).all(...OPEN_RUN_STATUSES)
      : this.#db.query<RunRow, string[]>(`SELECT r.* FROM runs r JOIN tasks t ON t.task_id=r.task_id WHERE r.status IN (${marks}) AND t.instance_id=? ORDER BY r.created_at`).all(...OPEN_RUN_STATUSES, instanceId);
    return rows.map(run);
  }

  /**
   * Reserve the next Run of a Task. The idempotency key is fixed here, before
   * anything is admitted, so a crash at any later point re-admits the same
   * personal task instead of a second one.
   */
  reserveRun(input: { taskId: string; userId: string; agentId: string; input: string; now: number }): RunRecord {
    return this.transaction(() => {
      const open = this.runsOf(input.taskId).find(item => OPEN_RUN_STATUSES.includes(item.status));
      if (open) return open;
      const seq = (this.latestRun(input.taskId)?.seq ?? 0) + 1;
      const runId = randomUUID();
      this.#db.query("INSERT INTO runs(run_id, task_id, seq, idempotency_key, user_id, agent_id, status, input, created_at) VALUES(?,?,?,?,?,?, 'pending', ?, ?)").run(runId, input.taskId, seq, runIdempotencyKey(input.taskId, seq), input.userId, input.agentId, input.input, input.now);
      this.#db.query("UPDATE tasks SET run_count=?, updated_at=? WHERE task_id=?").run(seq, input.now, input.taskId);
      this.appendEvent(input.taskId, input.now, "run.reserved", { runId, seq });
      return this.getRun(runId)!;
    });
  }

  markRunAdmitted(runId: string, requestId: string, now: number): void {
    this.transaction(() => {
      const current = this.getRun(runId);
      if (!current || current.requestId === requestId) return;
      this.#db.query("UPDATE runs SET request_id=?, status=CASE WHEN status='pending' THEN 'admitted' ELSE status END WHERE run_id=?").run(requestId, runId);
      this.appendEvent(current.taskId, now, "run.admitted", { runId, seq: current.seq, requestId });
    });
  }

  updateRun(runId: string, patch: { status?: RunStatus; eventCursor?: number; lastProgressAt?: number | null; pendingQuestion?: string | null; resultText?: string | null; errorCode?: string | null; endedAt?: number | null }): void {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    const add = (column: string, value: string | number | null | undefined) => { if (value !== undefined) { sets.push(`${column}=?`); args.push(value); } };
    add("status", patch.status); add("event_cursor", patch.eventCursor); add("last_progress_at", patch.lastProgressAt);
    add("pending_question", patch.pendingQuestion); add("result_text", patch.resultText); add("error_code", patch.errorCode); add("ended_at", patch.endedAt);
    if (sets.length) this.#db.query(`UPDATE runs SET ${sets.join(", ")} WHERE run_id=?`).run(...args, runId);
  }

  // ---- inbound activities ----

  /** Returns false when this activity was already recorded (the dedupe that makes re-reading safe). */
  recordInbound(input: Omit<InboundActivityRecord, "classification" | "handledAt" | "handledNote">): boolean {
    return this.#db.query("INSERT OR IGNORE INTO inbound_activities(instance_id, external_id, activity_id, task_id, kind, author_id, author_name, occurred_at, body, to_raw_status, raw_ref, received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(input.instanceId, input.externalId, input.activityId, input.taskId, input.kind, input.authorId, input.authorName, input.occurredAt, input.body, input.toRawStatus, input.rawRef, input.receivedAt).changes === 1;
  }

  unhandledInbound(taskId: string): InboundActivityRecord[] {
    return this.#db.query<InboundRow, [string]>("SELECT * FROM inbound_activities WHERE task_id=? AND handled_at IS NULL ORDER BY received_at, rowid").all(taskId).map(inbound);
  }

  inboundOf(taskId: string, limit = 200): InboundActivityRecord[] {
    return this.#db.query<InboundRow, [string, number]>("SELECT * FROM inbound_activities WHERE task_id=? ORDER BY received_at, rowid LIMIT ?").all(taskId, limit).map(inbound);
  }

  markInboundHandled(key: { instanceId: string; externalId: string; activityId: string }, classification: InboundClassification, note: string | null, now: number): void {
    this.#db.query("UPDATE inbound_activities SET classification=?, handled_at=?, handled_note=? WHERE instance_id=? AND external_id=? AND activity_id=? AND handled_at IS NULL").run(classification, now, note, key.instanceId, key.externalId, key.activityId);
  }

  // ---- outbound operations ----

  enqueueOutbound(input: EnqueueOutboundInput): { operation: OutboundRecord; created: boolean } {
    return this.transaction(() => {
      const existing = this.#db.query<OutboundRow, [string]>("SELECT * FROM outbound_operations WHERE dedupe_key=?").get(input.dedupeKey);
      if (existing) return { operation: outbound(existing), created: false };
      const operationId = input.operationId ?? newOperationId();
      this.#db.query("INSERT INTO outbound_operations(operation_id, dedupe_key, instance_id, task_id, target, kind, payload, status, next_attempt_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?, 'pending', ?, ?, ?)")
        .run(operationId, input.dedupeKey, input.instanceId, input.taskId, input.target, input.kind, JSON.stringify(input.payload), input.now, input.now, input.now);
      this.appendEvent(input.taskId, input.now, "outbound.queued", { operationId, kind: input.kind, target: input.target });
      return { operation: this.getOutbound(operationId)!, created: true };
    });
  }

  findOutboundByDedupe(dedupeKey: string): OutboundRecord | null {
    const row = this.#db.query<OutboundRow, [string]>("SELECT * FROM outbound_operations WHERE dedupe_key=?").get(dedupeKey);
    return row ? outbound(row) : null;
  }

  isOwnOperation(instanceId: string, operationId: string): boolean {
    return this.#db.query("SELECT 1 FROM outbound_operations WHERE instance_id=? AND operation_id=? LIMIT 1").get(instanceId, operationId) !== null;
  }

  getOutbound(operationId: string): OutboundRecord | null {
    const row = this.#db.query<OutboundRow, [string]>("SELECT * FROM outbound_operations WHERE operation_id=?").get(operationId);
    return row ? outbound(row) : null;
  }

  outboundOf(taskId: string): OutboundRecord[] {
    return this.#db.query<OutboundRow, [string]>("SELECT * FROM outbound_operations WHERE task_id=? ORDER BY seq").all(taskId).map(outbound);
  }

  outboundByStatus(statuses: readonly OutboundStatus[], instanceId?: string): OutboundRecord[] {
    const marks = statuses.map(() => "?").join(",");
    const rows = instanceId === undefined
      ? this.#db.query<OutboundRow, string[]>(`SELECT * FROM outbound_operations WHERE status IN (${marks}) ORDER BY seq`).all(...statuses)
      : this.#db.query<OutboundRow, string[]>(`SELECT * FROM outbound_operations WHERE status IN (${marks}) AND instance_id=? ORDER BY seq`).all(...statuses, instanceId);
    return rows.map(outbound);
  }

  /** Whether an external reference was written by this host (echo filter). */
  isOwnExternalRef(instanceId: string, externalRef: string): boolean {
    return this.#db.query("SELECT 1 FROM outbound_operations WHERE instance_id=? AND external_ref=? LIMIT 1").get(instanceId, externalRef) !== null;
  }

  /** Record the intent to write, BEFORE the write. False when the row is no longer pending. */
  beginSend(operationId: string, now: number): boolean {
    return this.#db.query("UPDATE outbound_operations SET status='sending', attempts=attempts+1, updated_at=? WHERE operation_id=? AND status='pending'").run(now, operationId).changes === 1;
  }

  settleOutbound(operationId: string, status: OutboundStatus, now: number, patch: { externalRef?: string | null; lastError?: string | null; nextAttemptAt?: number } = {}): void {
    this.transaction(() => {
      const current = this.getOutbound(operationId);
      if (!current) return;
      this.#db.query("UPDATE outbound_operations SET status=?, external_ref=COALESCE(?, external_ref), last_error=?, next_attempt_at=?, updated_at=? WHERE operation_id=?")
        .run(status, patch.externalRef ?? null, patch.lastError ?? null, patch.nextAttemptAt ?? current.nextAttemptAt, now, operationId);
      if (current.status !== status) this.appendEvent(current.taskId, now, "outbound.status", { operationId, kind: current.kind, target: current.target, from: current.status, to: status, ...(patch.lastError ? { error: patch.lastError } : {}) });
    });
  }

  /** After a restart: a write that was in flight has an unknown outcome. */
  markInFlightUnknown(now: number): number {
    return this.transaction(() => {
      const rows = this.outboundByStatus(["sending"]);
      for (const row of rows) this.settleOutbound(row.operationId, "unknown", now, { lastError: "host_restarted_during_write" });
      return rows.length;
    });
  }

  // ---- task events (the task-level timeline, kept after run logs expire) ----

  appendEvent(taskId: string, at: number, kind: string, detail: Record<string, unknown>): void {
    this.#db.query("INSERT INTO task_events(task_id, at, kind, detail) VALUES(?,?,?,?)").run(taskId, at, kind, JSON.stringify(detail));
  }

  eventsOf(taskId: string, after: number, limit: number): { events: TaskEventRecord[]; next: number } {
    const events = this.#db.query<EventRow, [string, number, number]>("SELECT * FROM task_events WHERE task_id=? AND seq>? ORDER BY seq LIMIT ?").all(taskId, after, Math.min(Math.max(limit, 1), 500)).map(event);
    return { events, next: events.at(-1)?.seq ?? after };
  }

  // ---- instance health ----

  instanceState(instanceId: string): InstanceStateRecord {
    const row = this.#db.query<InstanceRow, [string]>("SELECT * FROM instance_state WHERE instance_id=?").get(instanceId);
    return row ? instance(row) : { instanceId, health: "unknown", detail: null, lastPollAt: null, lastOkAt: null, consecutiveFailures: 0, alertedHealth: null, actorId: null };
  }

  recordPoll(instanceId: string, outcome: { health: InstanceStateRecord["health"]; detail: string | null; now: number }): InstanceStateRecord {
    const ok = outcome.health === "ok";
    this.#db.query("INSERT INTO instance_state(instance_id, health, detail, last_poll_at, last_ok_at, consecutive_failures) VALUES(?,?,?,?,?,?) ON CONFLICT(instance_id) DO UPDATE SET health=excluded.health, detail=excluded.detail, last_poll_at=excluded.last_poll_at, last_ok_at=COALESCE(excluded.last_ok_at, instance_state.last_ok_at), consecutive_failures=CASE WHEN excluded.consecutive_failures=0 THEN 0 ELSE instance_state.consecutive_failures+1 END")
      .run(instanceId, outcome.health, outcome.detail, outcome.now, ok ? outcome.now : null, ok ? 0 : 1);
    return this.instanceState(instanceId);
  }

  setAlertedHealth(instanceId: string, health: string | null): void {
    this.#db.query("UPDATE instance_state SET alerted_health=? WHERE instance_id=?").run(health, instanceId);
  }

  setActor(instanceId: string, actorId: string | null): void {
    this.#db.query("INSERT INTO instance_state(instance_id, health, actor_id) VALUES(?, 'unknown', ?) ON CONFLICT(instance_id) DO UPDATE SET actor_id=excluded.actor_id").run(instanceId, actorId);
  }
}
