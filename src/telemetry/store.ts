import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { sanitizeRuntimeEvent, type TelemetryEvent } from "./normalize.ts";

export type TelemetrySource = "coding" | "conversation" | "chat" | "intake" | "routine" | "analysis" | "agent_assistant" | "unknown";
export interface RunAttribution {
  runtimeIdentity: string; publicRunId: string; source: TelemetrySource; startedAt: number;
  agentId?: string | null; agentRevision?: number | null; installationId?: string | null;
  taskId?: string | null; attemptId?: string | null; correlationId?: string | null; modelId?: string | null;
}
export interface TelemetryRun extends RunAttribution {
  traceId: string; agentId: string | null; agentRevision: number | null; installationId: string | null;
  taskId: string | null; attemptId: string | null; correlationId: string | null; modelId: string | null;
  status: string; sequence: number; latestSequence: number; updatedAt: number;
  coverage: "pending" | "retained" | "partial" | "unavailable"; gap: string | null;
}
export interface TelemetryPage { events: unknown[]; afterSequence: number; nextSequence: number; latestSequence: number; status: string }
function identifier(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 512 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("Invalid telemetry identity");
  return value;
}
function optionalId(value: string | null | undefined): string | null { return value == null ? null : identifier(value); }
function nonnegative(value: number): number { if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid telemetry cursor or timestamp"); return value; }
function fingerprint(event: TelemetryEvent): string {
  // Compare projected facts, never retain digests of discarded low-entropy
  // output/reasoning fragments which could disclose their original content.
  const canonical = JSON.stringify(event, (_key, value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return createHash("sha256").update(canonical).digest("hex");
}
function row(value: unknown): TelemetryRun | null {
  if (!value) return null;
  const r = value as Record<string, unknown>;
  return { traceId: String(r.trace_id), runtimeIdentity: String(r.runtime_identity), publicRunId: String(r.public_run_id), source: r.source as TelemetrySource,
    agentId: r.agent_id as string | null, agentRevision: r.agent_revision as number | null, installationId: r.installation_id as string | null,
    taskId: r.task_id as string | null, attemptId: r.attempt_id as string | null, correlationId: r.correlation_id as string | null, modelId: r.model_id as string | null,
    startedAt: Number(r.started_at), status: String(r.status), sequence: Number(r.sequence), latestSequence: Number(r.latest_sequence), updatedAt: Number(r.updated_at),
    coverage: r.coverage as TelemetryRun["coverage"], gap: r.gap as string | null };
}
const terminal = new Set(["completed", "partial", "failed", "cancelled"]);

/** Facts and submissions older than this window are pruned on open (at most once per
 * TELEMETRY_PRUNE_INTERVAL_MS). 30 days is longer than any console window an operator
 * can request (max 366 days is bounded separately) while keeping the SQLite files, the
 * submission ledger and the routine sidecar from growing without bound. */
export const TELEMETRY_RETENTION_WINDOW_MS = 30 * 86_400_000;
/** The retention gate runs on open and at most once per hour thereafter. */
export const TELEMETRY_PRUNE_INTERVAL_MS = 3_600_000;
/** The newest N rows per physical stream (or per runtime identity / job attempt in the
 * sidecars) always survive, so a quiet account never loses its only history. */
export const TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM = 64;
/** Current writable schema. v1 databases are migrated on open: the projected
 * request_id column is added and backfilled from event_json inside one transaction;
 * fingerprints and dedup semantics of already-projected rows are untouched. */
const SCHEMA_VERSION = 2;

export interface TelemetryPruneResult {
  ran: boolean;
  eventsDeleted: number;
  runsDeleted: number;
  submissionsDeleted: number;
  /** Highest cutoff at which rows were actually deleted; null when nothing was ever pruned. */
  prunedBefore: number | null;
}
/** The explicit coverage-gap reason recorded for a pruned range. Pruning must never be
 * readable as "no runs happened", so query surfaces this beside the run-level gaps. */
/** Retention's marker is the one gap reason that is not a fixed code. */
const PRUNED_GAP_PREFIX = "pruned_before_";
export function prunedGapReason(prunedBefore: number): string {
  return `${PRUNED_GAP_PREFIX}${new Date(prunedBefore).toISOString()}`;
}
/** True when retention wrote this gap, so a missing prefix is our own doing. */
export function isPrunedGapReason(gap: unknown): gap is string {
  return typeof gap === "string" && gap.startsWith(PRUNED_GAP_PREFIX);
}

export class TelemetryStore {
  readonly db: Database;
  readonly #directory: string;
  constructor(path: string, options: { readonly?: boolean } = {}) {
    if (!options.readonly) mkdirSync(dirname(path), { recursive: true });
    this.#directory = dirname(path);
    this.db = new Database(path, options.readonly ? { readonly: true } : { create: true });
    this.db.exec("PRAGMA busy_timeout=5000;");
    const version = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version !== 0 && version !== 1 && version !== SCHEMA_VERSION) { this.db.close(); throw new Error("Unsupported telemetry schema"); }
    if (options.readonly) { if (version !== SCHEMA_VERSION) { this.db.close(); throw new Error("Telemetry schema is not initialized"); } return; }
    configureSqliteJournalMode(this.db, { path, synchronous: "FULL" });
    // Fresh opens get the current shape directly; v1 (or a partially created older)
    // database is migrated in place inside one transaction.
    this.db.transaction(() => this.#migrate(version)).immediate();
    try { this.pruneExpired(); } catch { /* Retention housekeeping must never fail open. */ }
  }
  #migrate(version: number): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS telemetry_runs (
        trace_id TEXT PRIMARY KEY, runtime_identity TEXT NOT NULL, public_run_id TEXT NOT NULL,
        agent_id TEXT, agent_revision INTEGER, installation_id TEXT, task_id TEXT, attempt_id TEXT,
        correlation_id TEXT, model_id TEXT, source TEXT NOT NULL, started_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', sequence INTEGER NOT NULL DEFAULT 0,
        latest_sequence INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        coverage TEXT NOT NULL DEFAULT 'pending', gap TEXT,
        UNIQUE(runtime_identity, public_run_id)
      );
      CREATE INDEX IF NOT EXISTS telemetry_runs_agent_time ON telemetry_runs(agent_id, started_at);
      CREATE INDEX IF NOT EXISTS telemetry_runs_started ON telemetry_runs(started_at DESC, trace_id);
      CREATE TABLE IF NOT EXISTS telemetry_events (
        runtime_identity TEXT NOT NULL, raw_run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        fingerprint TEXT NOT NULL, event_json TEXT NOT NULL, occurred_at INTEGER NOT NULL,
        kind TEXT NOT NULL, unsupported_contract INTEGER NOT NULL, request_id TEXT,
        PRIMARY KEY(runtime_identity, raw_run_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS telemetry_events_time ON telemetry_events(occurred_at);
      CREATE TABLE IF NOT EXISTS telemetry_stream_links (
        trace_id TEXT NOT NULL, runtime_identity TEXT NOT NULL, raw_run_id TEXT NOT NULL,
        PRIMARY KEY(trace_id, runtime_identity, raw_run_id)
      );
      CREATE TABLE IF NOT EXISTS telemetry_global_cursors(runtime_identity TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telemetry_retention(name TEXT PRIMARY KEY, last_checked_at INTEGER NOT NULL, pruned_before INTEGER);`);
    const columns = this.db.query("PRAGMA table_info(telemetry_events)").all() as { name: string }[];
    if (!columns.some(column => column.name === "request_id")) {
      // Older shape: add the projected correlation column and backfill it from the
      // already-persisted JSON. The sanitized data.request_id is the only source, so
      // fingerprints and dedup semantics of existing rows stay byte-identical.
      this.db.exec("ALTER TABLE telemetry_events ADD COLUMN request_id TEXT;");
      this.db.query("UPDATE telemetry_events SET request_id=json_extract(event_json,'$.data.request_id') WHERE request_id IS NULL").run();
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS telemetry_events_request ON telemetry_events(runtime_identity, raw_run_id, request_id, sequence);
      ${version !== SCHEMA_VERSION ? `PRAGMA user_version=${SCHEMA_VERSION};` : ""}`);
  }
  close() { this.db.close(); }
  /** Bounded retention gate: runs when a writable store is opened — in practice
   * once per host start, since the console opens read-only — and at most once
   * per hour thereafter. Recurring in-process pruning needs a bounded row budget
   * and space reclamation first (a 200k-row pass currently costs ~0.6s of
   * synchronous work and reclaims no file space); both are tracked together.
   * Facts older than the retention window are deleted except the newest
   * TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM rows of every physical stream, every pruned
   * range is recorded as an explicit `pruned_before_<iso>` coverage gap, and the sibling
   * submission ledger is pruned with the same window. Never creates missing databases. */
  pruneExpired(now = Date.now()): TelemetryPruneResult {
    const marker = this.db.query("SELECT last_checked_at, pruned_before FROM telemetry_retention WHERE name='window'").get() as { last_checked_at: number; pruned_before: number | null } | null;
    if (marker !== null && now - marker.last_checked_at < TELEMETRY_PRUNE_INTERVAL_MS) {
      return { ran: false, eventsDeleted: 0, runsDeleted: 0, submissionsDeleted: 0, prunedBefore: marker.pruned_before };
    }
    const cutoff = now - TELEMETRY_RETENTION_WINDOW_MS;
    const reason = prunedGapReason(cutoff);
    // Rows past the window and past the per-stream retained minimum, newest-first rank.
    const doomed = `(SELECT rowid AS id, runtime_identity, raw_run_id FROM (
        SELECT rowid, runtime_identity, raw_run_id, occurred_at,
          ROW_NUMBER() OVER (PARTITION BY runtime_identity, raw_run_id ORDER BY sequence DESC) AS rn
        FROM telemetry_events) WHERE occurred_at < ? AND rn > ?)`;
    const pruned = this.db.transaction(() => {
      // Mark affected surviving runs BEFORE deleting, so pruning is never readable as
      // "no runs happened": the range becomes an explicit gap on the run and, through
      // telemetry_retention, on every overlapping query window.
      const affected = this.db.query(`SELECT DISTINCT l.trace_id AS traceId FROM telemetry_stream_links l
        JOIN ${doomed} d ON d.runtime_identity=l.runtime_identity AND d.raw_run_id=l.raw_run_id`).all(cutoff, TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM) as { traceId: string }[];
      const events = this.db.query(`DELETE FROM telemetry_events WHERE rowid IN (SELECT id FROM ${doomed})`).run(cutoff, TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM);
      for (const { traceId } of affected) {
        this.db.query(`UPDATE telemetry_runs SET gap=?, coverage=CASE WHEN EXISTS (
            SELECT 1 FROM telemetry_stream_links l JOIN telemetry_events e
            ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id
            WHERE l.trace_id=telemetry_runs.trace_id) THEN 'partial' ELSE 'unavailable' END, updated_at=?
          WHERE trace_id=? AND gap IS NULL`).run(reason, now, traceId);
      }
      const runs = this.db.query(`DELETE FROM telemetry_runs WHERE started_at < ? AND NOT EXISTS (
        SELECT 1 FROM telemetry_stream_links l JOIN telemetry_events e
        ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id
        WHERE l.trace_id=telemetry_runs.trace_id)`).run(cutoff);
      this.db.query(`DELETE FROM telemetry_stream_links WHERE NOT EXISTS (
        SELECT 1 FROM telemetry_events e WHERE e.runtime_identity=telemetry_stream_links.runtime_identity AND e.raw_run_id=telemetry_stream_links.raw_run_id)`).run();
      const prunedBefore = events.changes > 0 || runs.changes > 0 ? cutoff : null;
      this.db.query(`INSERT INTO telemetry_retention(name,last_checked_at,pruned_before) VALUES('window',?,?)
        ON CONFLICT(name) DO UPDATE SET last_checked_at=excluded.last_checked_at,
          pruned_before=CASE WHEN excluded.pruned_before IS NULL THEN telemetry_retention.pruned_before
            ELSE MAX(COALESCE(telemetry_retention.pruned_before, excluded.pruned_before), excluded.pruned_before) END`).run(now, prunedBefore);
      return { eventsDeleted: events.changes, runsDeleted: runs.changes, prunedBefore: prunedBefore ?? marker?.pruned_before ?? null };
    }).immediate();
    let submissionsDeleted = 0;
    try { submissionsDeleted = this.#pruneSubmissionLedger(cutoff); } catch { /* Best effort; the ledger has its own open-time owner. */ }
    return { ran: true, submissionsDeleted, ...pruned };
  }
  #pruneSubmissionLedger(cutoff: number): number {
    const path = join(this.#directory, "telemetry-submissions.sqlite");
    if (!existsSync(path)) return 0;
    const db = new Database(path);
    try {
      db.exec("PRAGMA busy_timeout=5000;");
      const deleted = db.query(`DELETE FROM submissions WHERE rowid IN (SELECT rowid FROM (
          SELECT rowid, started_at, ROW_NUMBER() OVER (PARTITION BY runtime_identity ORDER BY started_at DESC, rowid DESC) AS rn
          FROM submissions) WHERE started_at < ? AND rn > ?)`).run(cutoff, TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM);
      return deleted.changes;
    } finally { db.close(); }
  }
  run(traceId: string): TelemetryRun | null { return row(this.db.query("SELECT * FROM telemetry_runs WHERE trace_id=?").get(traceId)); }
  cursor(traceId: string): number { const run = this.run(traceId); if (!run) throw new Error("Unknown telemetry run"); return run.sequence; }
  registerRun(input: RunAttribution): string {
    const runtimeIdentity = identifier(input.runtimeIdentity), publicRunId = identifier(input.publicRunId);
    const traceId = createHash("sha256").update(JSON.stringify([runtimeIdentity, publicRunId])).digest("hex");
    const startedAt = nonnegative(input.startedAt), now = Date.now();
    const agentId = optionalId(input.agentId), installationId = optionalId(input.installationId);
    const revision = input.agentRevision == null ? null : nonnegative(input.agentRevision);
    if (!["coding", "conversation", "chat", "intake", "routine", "analysis", "agent_assistant", "unknown"].includes(input.source)) throw new Error("Invalid telemetry source");
    this.db.transaction(() => {
      const old = this.run(traceId);
      if (old && ((old.agentId && agentId && old.agentId !== agentId) || (old.installationId && installationId && old.installationId !== installationId))) throw new Error("Telemetry run attribution conflict");
      if (old) for (const link of this.db.query("SELECT raw_run_id FROM telemetry_stream_links WHERE trace_id=?").all(traceId) as { raw_run_id: string }[]) {
        this.#assertStreamOwner(runtimeIdentity, link.raw_run_id, agentId, installationId);
      }
      this.db.query(`INSERT INTO telemetry_runs(trace_id,runtime_identity,public_run_id,agent_id,agent_revision,installation_id,task_id,attempt_id,correlation_id,model_id,source,started_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(trace_id) DO UPDATE SET
        agent_id=COALESCE(telemetry_runs.agent_id,excluded.agent_id), agent_revision=COALESCE(telemetry_runs.agent_revision,excluded.agent_revision),
        installation_id=COALESCE(telemetry_runs.installation_id,excluded.installation_id), task_id=COALESCE(telemetry_runs.task_id,excluded.task_id),
        attempt_id=COALESCE(telemetry_runs.attempt_id,excluded.attempt_id), correlation_id=COALESCE(telemetry_runs.correlation_id,excluded.correlation_id),
        model_id=COALESCE(telemetry_runs.model_id,excluded.model_id), source=CASE WHEN telemetry_runs.source='unknown' THEN excluded.source ELSE telemetry_runs.source END,
        started_at=MIN(telemetry_runs.started_at,excluded.started_at), updated_at=excluded.updated_at
        WHERE (telemetry_runs.agent_id IS NULL AND excluded.agent_id IS NOT NULL)
          OR (telemetry_runs.agent_revision IS NULL AND excluded.agent_revision IS NOT NULL)
          OR (telemetry_runs.installation_id IS NULL AND excluded.installation_id IS NOT NULL)
          OR (telemetry_runs.task_id IS NULL AND excluded.task_id IS NOT NULL)
          OR (telemetry_runs.attempt_id IS NULL AND excluded.attempt_id IS NOT NULL)
          OR (telemetry_runs.correlation_id IS NULL AND excluded.correlation_id IS NOT NULL)
          OR (telemetry_runs.model_id IS NULL AND excluded.model_id IS NOT NULL)
          OR (telemetry_runs.source='unknown' AND excluded.source<>'unknown')
          OR excluded.started_at < telemetry_runs.started_at`).run(
          traceId, runtimeIdentity, publicRunId, agentId, revision, installationId, optionalId(input.taskId), optionalId(input.attemptId), optionalId(input.correlationId), optionalId(input.modelId), input.source, startedAt, now,
        );
    }).immediate();
    return traceId;
  }
  #assertStreamOwner(identity: string, rawRunId: string, agentId: string | null, installationId: string | null): void {
    const owners = this.db.query(`SELECT r.agent_id,r.installation_id FROM telemetry_stream_links l
      JOIN telemetry_runs r ON r.trace_id=l.trace_id WHERE l.runtime_identity=? AND l.raw_run_id=?`).all(identity, rawRunId) as { agent_id: string | null; installation_id: string | null }[];
    if (owners.some(owner => (agentId && owner.agent_id && owner.agent_id !== agentId) || (installationId && owner.installation_id && owner.installation_id !== installationId))) throw new Error("Telemetry stream attribution conflict");
  }
  #append(run: TelemetryRun, event: TelemetryEvent): void {
    this.#assertStreamOwner(run.runtimeIdentity, event.rawRunId, run.agentId, run.installationId);
    const digest = fingerprint(event);
    const existing = this.db.query("SELECT fingerprint FROM telemetry_events WHERE runtime_identity=? AND raw_run_id=? AND sequence=?").get(run.runtimeIdentity, event.rawRunId, event.sequence) as { fingerprint: string } | null;
    if (existing && existing.fingerprint !== digest) throw new Error("Conflicting telemetry fact at the same Runtime stream position");
    // request_id is persisted as an indexed projection of the sanitized event so reads
    // never json_extract over the stream range. The value is exactly data.request_id,
    // so fingerprints and dedup semantics are unchanged.
    const requestId = typeof event.data.request_id === "string" ? event.data.request_id : null;
    this.db.query("INSERT OR IGNORE INTO telemetry_events(runtime_identity,raw_run_id,sequence,fingerprint,event_json,occurred_at,kind,unsupported_contract,request_id) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(run.runtimeIdentity, event.rawRunId, event.sequence, digest, JSON.stringify(event), event.occurredAt, event.kind, event.unsupportedContract ? 1 : 0, requestId);
    this.db.query("INSERT OR IGNORE INTO telemetry_stream_links(trace_id,runtime_identity,raw_run_id) VALUES(?,?,?)").run(run.traceId, run.runtimeIdentity, event.rawRunId);
  }
  observe(traceId: string, raw: unknown): void {
    const event = sanitizeRuntimeEvent(raw);
    this.db.transaction(() => { const run = this.run(traceId); if (!run) throw new Error("Unknown telemetry run"); this.#append(run, event); }).immediate();
  }
  ingestPage(traceId: string, page: TelemetryPage): void {
    const after = nonnegative(page.afterSequence), next = nonnegative(page.nextSequence), latest = nonnegative(page.latestSequence);
    if (next < after || latest < next || !/^[a-z_]{1,64}$/u.test(page.status)) throw new Error("Invalid telemetry page");
    const events = page.events.map(sanitizeRuntimeEvent);
    let previous = after;
    for (const event of events) { if (event.sequence <= previous || event.sequence > next) throw new Error("Non-monotonic telemetry page"); previous = event.sequence; }
    if (previous !== next) throw new Error("Telemetry page cursor does not match its events");
    this.db.transaction(() => {
      const run = this.run(traceId); if (!run) throw new Error("Unknown telemetry run");
      if (after > run.sequence) throw new Error("Telemetry collector cursor is ahead of its committed history");
      for (const event of events) this.#append(run, event);
      const committedSequence = Math.max(run.sequence, next);
      // Run sequences start at 1 and are contiguous, unlike filtered global
      // cursors. Include live/replayed facts, but not observations ahead of the
      // collected cursor. Each physical stream must cover its own prefix.
      const missingSequence = this.db.query(`SELECT 1 FROM telemetry_stream_links l
        JOIN telemetry_events e ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id
        WHERE l.trace_id=? AND e.sequence<=? GROUP BY e.runtime_identity,e.raw_run_id
        HAVING COUNT(*)<MAX(e.sequence) LIMIT 1`).get(traceId, committedSequence);
      // Retention deleted this run's prefix, so COUNT(*) < MAX(sequence) below a
      // pruned range is expected; keep the explicit retention marker instead of
      // reporting our own pruning as a source sequence gap.
      const gap = isPrunedGapReason(run.gap) ? run.gap : missingSequence ? "sequence_gap" : run.gap;
      const facts = this.db.query(`SELECT COUNT(*) AS count, MAX(e.unsupported_contract) AS unsupported
        FROM telemetry_stream_links l
        JOIN telemetry_events e ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id
        WHERE l.trace_id=?`).get(traceId) as { count: number; unsupported: number | null };
      const coverage = gap || facts.unsupported ? (facts.count ? "partial" : "unavailable") : facts.count ? "retained" : terminal.has(page.status) ? "unavailable" : "pending";
      const status = next < run.sequence || (next === run.sequence && terminal.has(run.status) && !terminal.has(page.status)) ? run.status : page.status;
      const latestSequence = Math.max(run.latestSequence, latest);
      if (events.length === 0 && committedSequence === run.sequence && latestSequence === run.latestSequence &&
        status === run.status && coverage === run.coverage && gap === run.gap) return;
      this.db.query("UPDATE telemetry_runs SET sequence=?,latest_sequence=?,status=?,coverage=?,gap=?,updated_at=? WHERE trace_id=?")
        .run(committedSequence, latestSequence, status, coverage, gap, Date.now(), traceId);
    }).immediate();
  }
  events(traceId: string): TelemetryEvent[] {
    return (this.db.query(`SELECT e.event_json FROM telemetry_stream_links l
      JOIN telemetry_events e ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id
      WHERE l.trace_id=?
      ORDER BY e.occurred_at,e.raw_run_id,e.sequence`).all(traceId) as { event_json: string }[]).map(value => JSON.parse(value.event_json) as TelemetryEvent);
  }
  factCount(): number { return (this.db.query("SELECT COUNT(*) AS count FROM telemetry_events").get() as { count: number }).count; }
  /** Collector-facing gaps only: fixed lowercase codes. The retention marker
   * (`pruned_before_<iso>`) is deliberately outside this charset and is written
   * by `pruneExpired` alone, so no caller can forge one here. A later source
   * loss MAY supersede it (`not_found`, `stale_run_event_sequence`), which is
   * intended: that is the more actionable fact, it retires the run, and the
   * pruned range stays recorded account-wide in `telemetry_retention` and is
   * still surfaced through the query layer's own retention reason. */
  markGap(traceId: string, reason: string): void {
    if (!/^[a-z_]{1,64}$/u.test(reason)) throw new Error("Invalid telemetry gap reason");
    const count = this.events(traceId).length;
    this.db.query("UPDATE telemetry_runs SET gap=?,coverage=?,updated_at=? WHERE trace_id=?").run(reason, count ? "partial" : "unavailable", Date.now(), traceId);
  }
  runs(limit = 100, offset = 0): TelemetryRun[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid telemetry pagination");
    return this.db.query("SELECT * FROM telemetry_runs ORDER BY started_at DESC,trace_id LIMIT ? OFFSET ?").all(limit, offset).map(value => row(value)!);
  }
  globalCursor(runtimeIdentity: string): number {
    const value = this.db.query("SELECT cursor FROM telemetry_global_cursors WHERE runtime_identity=?").get(identifier(runtimeIdentity)) as { cursor: number } | null;
    return value?.cursor ?? 0;
  }
  advanceGlobalCursor(runtimeIdentity: string, expected: number, next: number): boolean {
    identifier(runtimeIdentity); nonnegative(expected); nonnegative(next); if (next < expected) throw new Error("Global cursor cannot move backwards");
    return this.db.transaction(() => {
      if (this.globalCursor(runtimeIdentity) !== expected) return false;
      this.db.query("INSERT INTO telemetry_global_cursors(runtime_identity,cursor) VALUES(?,?) ON CONFLICT(runtime_identity) DO UPDATE SET cursor=excluded.cursor").run(runtimeIdentity, next);
      return true;
    }).immediate();
  }
}
