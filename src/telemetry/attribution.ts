import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { RunAttribution, TelemetrySource } from "./store.ts";

export interface SubmissionKey { runtimeIdentity: string; runtimeSessionId: string; clientRequestId: string }
export interface SubmissionAttribution extends SubmissionKey, Omit<RunAttribution, "publicRunId"> {}
export interface PreparedSubmission extends SubmissionAttribution { publicRunId: string | null; submissionOrder: number }
function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 512 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("Invalid telemetry submission identity");
  return value;
}
function count(value: number): number { if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid telemetry attribution number"); return value; }
const sources = new Set<TelemetrySource>(["coding", "conversation", "chat", "intake", "routine", "analysis", "agent_assistant", "unknown"]);
const nullable = (value: string | null | undefined) => value == null ? null : id(value);
function normalized(input: SubmissionAttribution): SubmissionAttribution {
  if (!sources.has(input.source)) throw new Error("Invalid telemetry source");
  return { runtimeIdentity: id(input.runtimeIdentity), runtimeSessionId: id(input.runtimeSessionId), clientRequestId: id(input.clientRequestId),
    source: input.source, startedAt: count(input.startedAt), agentId: nullable(input.agentId), agentRevision: input.agentRevision == null ? null : count(input.agentRevision),
    installationId: nullable(input.installationId), taskId: nullable(input.taskId), attemptId: nullable(input.attemptId), correlationId: nullable(input.correlationId), modelId: nullable(input.modelId) };
}
interface Row { attribution_json: string; public_run_id: string | null; submission_order: number }
function decoded(value: unknown): PreparedSubmission | null {
  if (!value) return null;
  const row = value as Row;
  return { ...JSON.parse(row.attribution_json) as SubmissionAttribution, publicRunId: row.public_run_id, submissionOrder: row.submission_order };
}
function key(input: SubmissionKey): [string, string, string] { return [id(input.runtimeIdentity), id(input.runtimeSessionId), id(input.clientRequestId)]; }

/** Host-owned, per-account metadata recorded before Runtime submission.
 * Separate from raw facts so an accepted-but-unacknowledged request can be
 * reconciled after a crash without introducing fictional public run IDs.
 */
export class TelemetryAttributionStore {
  readonly #db: Database;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new Database(path, { create: true });
    this.#db.exec("PRAGMA busy_timeout=5000;");
    const version = (this.#db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version !== 0 && version !== 1) { this.#db.close(); throw new Error("Unsupported telemetry attribution schema"); }
    configureSqliteJournalMode(this.#db, { path, synchronous: "FULL" });
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS submissions (
        runtime_identity TEXT NOT NULL, session_id TEXT NOT NULL, client_request_id TEXT NOT NULL,
        public_run_id TEXT, started_at INTEGER NOT NULL, attribution_json TEXT NOT NULL,
        PRIMARY KEY(runtime_identity,session_id,client_request_id)
      );
      CREATE INDEX IF NOT EXISTS submissions_public_run ON submissions(runtime_identity,public_run_id);
      CREATE INDEX IF NOT EXISTS submissions_pending ON submissions(runtime_identity,public_run_id,started_at);
      PRAGMA user_version=1;`);
  }
  close(): void { this.#db.close(); }
  prepare(input: SubmissionAttribution): void {
    const value = normalized(input);
    this.#db.transaction(() => {
      const old = this.resolve(value);
      if (old) {
        const { publicRunId: _public, submissionOrder: _order, ...original } = old;
        // A resumed submission can have a later local clock, not a different
        // originating Agent/task/attempt. Preserve its original start time.
        if (JSON.stringify({ ...value, startedAt: original.startedAt }) !== JSON.stringify(original)) throw new Error("Telemetry submission attribution conflict");
        return;
      }
      this.#db.query("INSERT INTO submissions(runtime_identity,session_id,client_request_id,started_at,attribution_json) VALUES(?,?,?,?,?)")
        .run(...key(value), value.startedAt, JSON.stringify(value));
    }).immediate();
  }
  resolve(input: SubmissionKey): PreparedSubmission | null {
    return decoded(this.#db.query("SELECT rowid AS submission_order,attribution_json,public_run_id FROM submissions WHERE runtime_identity=? AND session_id=? AND client_request_id=?").get(...key(input)));
  }
  bind(input: SubmissionKey, publicRunId: string): void {
    id(publicRunId);
    this.#db.transaction(() => {
      const record = this.resolve(input);
      if (!record) throw new Error("Unknown submission attribution");
      if (record.publicRunId && record.publicRunId !== publicRunId) throw new Error("Telemetry submission binding conflict");
      const aliases = this.#db.query("SELECT rowid AS submission_order,attribution_json,public_run_id FROM submissions WHERE runtime_identity=? AND public_run_id=?").all(id(input.runtimeIdentity), publicRunId).map(decoded);
      if (aliases.some(other => other && ((record.agentId && other.agentId && record.agentId !== other.agentId) || (record.installationId && other.installationId && record.installationId !== other.installationId)))) throw new Error("Telemetry submission owner conflict");
      this.#db.query("UPDATE submissions SET public_run_id=? WHERE runtime_identity=? AND session_id=? AND client_request_id=?").run(publicRunId, ...key(input));
    }).immediate();
  }
  forRun(runtimeIdentity: string, publicRunId: string): PreparedSubmission | null {
    return decoded(this.#db.query("SELECT rowid AS submission_order,attribution_json,public_run_id FROM submissions WHERE runtime_identity=? AND public_run_id=? ORDER BY rowid LIMIT 1").get(id(runtimeIdentity), id(publicRunId)));
  }
  pending(runtimeIdentity: string, limit = 100, afterOrder = 0): PreparedSubmission[] {
    count(limit); count(afterOrder); if (limit < 1 || limit > 1000) throw new Error("Invalid telemetry pagination");
    // Binding removes a row from the pending set; offsets would skip the next
    // page. The insertion order remains stable across binding and restart.
    return this.#db.query("SELECT rowid AS submission_order,attribution_json,public_run_id FROM submissions WHERE runtime_identity=? AND public_run_id IS NULL AND rowid>? ORDER BY rowid LIMIT ?")
      .all(id(runtimeIdentity), afterOrder, limit).map(value => decoded(value)!);
  }
}
