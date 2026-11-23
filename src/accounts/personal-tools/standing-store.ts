// Durable record of the owner's standing approvals ("approve & always allow this kind"). Same database family as `ChangeStore`:
// the control database, an additive table created idempotently (CREATE TABLE IF NOT EXISTS) so the pinned control schema version
// does not move.
//
// One row per standing approval: the scope it auto-approves (owner account + Agent + tool) and its lifetime. A standing approval never
// carries tool arguments or secret values: it only says "this owner lets this Agent's calls of this tool apply without a fresh card".
// The frozen proposal of the change that created it stays in `personal_changes`; this table references it by id for audit.
import type { Database } from "bun:sqlite";
import type { ChangeStore } from "./change-store.ts";

/** The shape of `record_json`. Bumped when `StandingApprovals` changes what it writes; a row of another version is skipped on load. */
export const STANDING_RECORD_VERSION = 1;

export interface StandingRow {
  standingId: string; userId: string; ownerAccountId: string; agentId: string; tool: string;
  createdAt: number; expiresAt: number | null; revokedAt: number | null; recordJson: string;
}
interface Row {
  standing_id: string; user_id: string; owner_account_id: string; agent_id: string; tool: string;
  created_at: number; expires_at: number | null; revoked_at: number | null; schema_version: number; record_json: string;
}

export class StandingStore {
  /**
   * Opens the standing table on the same control database a `ChangeStore` holds, so a standing approval and the Change it came from
   * share one durable home. The control store does not expose its handle: the connection is read from the store instance (a
   * TypeScript-private field, present at runtime); anything unexpected fails closed instead of opening a second database.
   */
  static besideChanges(changes: ChangeStore): StandingStore {
    const db = (changes as unknown as { db?: Database }).db;
    if (db === undefined || typeof db.exec !== "function" || typeof db.query !== "function") throw new Error("standing_store_unavailable");
    return new StandingStore(db);
  }

  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS standing_approvals (
      standing_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL, tool TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, schema_version INTEGER NOT NULL, record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS standing_approvals_user ON standing_approvals(user_id, created_at);
    CREATE INDEX IF NOT EXISTS standing_approvals_scope ON standing_approvals(user_id, owner_account_id, agent_id, tool, revoked_at);`);
  }

  put(row: StandingRow): void {
    this.db.query(`INSERT INTO standing_approvals(standing_id,user_id,owner_account_id,agent_id,tool,created_at,expires_at,revoked_at,schema_version,record_json) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(standing_id) DO UPDATE SET expires_at=excluded.expires_at, revoked_at=excluded.revoked_at, schema_version=excluded.schema_version, record_json=excluded.record_json`)
      .run(row.standingId, row.userId, row.ownerAccountId, row.agentId, row.tool, row.createdAt, row.expiresAt, row.revokedAt, STANDING_RECORD_VERSION, row.recordJson);
  }
  remove(standingId: string): void { this.db.query("DELETE FROM standing_approvals WHERE standing_id=?").run(standingId); }
  /** Every row of the current record version, oldest first. */
  load(): StandingRow[] {
    return this.db.query<Row, [number]>("SELECT * FROM standing_approvals WHERE schema_version=? ORDER BY rowid").all(STANDING_RECORD_VERSION).map(row => ({
      standingId: row.standing_id, userId: row.user_id, ownerAccountId: row.owner_account_id, agentId: row.agent_id, tool: row.tool,
      createdAt: row.created_at, expiresAt: row.expires_at, revokedAt: row.revoked_at, recordJson: row.record_json,
    }));
  }
}