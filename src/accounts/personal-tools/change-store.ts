// Durable record of the owner's Changes (pending and recently ended, both origins). Same database family as `TaskParkStore`: the control
// database, an additive table created idempotently (CREATE TABLE IF NOT EXISTS) so the pinned control schema version does not move.
//
// One row per Change: the columns the sweeps and lookups filter by, plus `record_json`, the whole record written by `SelfApprovals`
// (frozen proposal, host-written summary and items, field DECLARATIONS, digest, outcome, undo data). `schema_version` lets a later
// build read or reject an older shape. Owner-supplied field values are never part of a record, so they are never in this table.
import type { Database } from "bun:sqlite";

/** The shape of `record_json`. Bumped when `SelfApprovals` changes what it writes; a row of another version is skipped on load. */
export const CHANGE_RECORD_VERSION = 1;

export interface ChangeRow {
  approvalId: string; userId: string; requestId: string; origin: "model" | "app"; state: string;
  createdAt: number; expiresAt: number; endedAt: number | null; recordJson: string;
}
interface Row {
  approval_id: string; user_id: string; request_id: string; origin: string; state: string; created_at: number; expires_at: number; ended_at: number | null;
  schema_version: number; record_json: string;
}

export class ChangeStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS personal_changes (
      approval_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, request_id TEXT NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('model','app')),
      state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ended_at INTEGER, schema_version INTEGER NOT NULL, record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS personal_changes_user ON personal_changes(user_id, created_at);
    CREATE INDEX IF NOT EXISTS personal_changes_state ON personal_changes(state, expires_at);`);
  }

  /** Inserts or updates in place (the row keeps its position, so the owner's newest-first order survives an update). */
  put(row: ChangeRow): void {
    this.db.query(`INSERT INTO personal_changes(approval_id,user_id,request_id,origin,state,created_at,expires_at,ended_at,schema_version,record_json) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(approval_id) DO UPDATE SET state=excluded.state, expires_at=excluded.expires_at, ended_at=excluded.ended_at, schema_version=excluded.schema_version, record_json=excluded.record_json`)
      .run(row.approvalId, row.userId, row.requestId, row.origin, row.state, row.createdAt, row.expiresAt, row.endedAt, CHANGE_RECORD_VERSION, row.recordJson);
  }
  remove(approvalId: string): void { this.db.query("DELETE FROM personal_changes WHERE approval_id=?").run(approvalId); }
  /** Every row of the current record version, oldest first. */
  load(): ChangeRow[] {
    return this.db.query<Row, [number]>("SELECT * FROM personal_changes WHERE schema_version=? ORDER BY rowid").all(CHANGE_RECORD_VERSION).map(row => ({
      approvalId: row.approval_id, userId: row.user_id, requestId: row.request_id, origin: row.origin === "app" ? "app" : "model", state: row.state,
      createdAt: row.created_at, expiresAt: row.expires_at, endedAt: row.ended_at, recordJson: row.record_json,
    }));
  }
}
