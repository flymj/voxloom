import type { Database } from "bun:sqlite";

// Platform registry table behind Agent export (E1): an account hands a snapshot of one of its Agents to the platform
// operator. Rows hold no secret and no definition text; the snapshot lives under `<root>/agent-exports/<exportId>/`.

export const AGENT_EXPORT_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_exports(
  export_id TEXT PRIMARY KEY CHECK(length(export_id) BETWEEN 1 AND 64),
  owner_account_id TEXT NOT NULL,
  source_agent_id TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 120),
  state TEXT NOT NULL CHECK(state IN ('submitted','imported','withdrawn','rejected')),
  note TEXT NOT NULL DEFAULT '' CHECK(length(note) <= 1000),
  reason TEXT NOT NULL DEFAULT '' CHECK(length(reason) <= 1000),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  platform_agent_id TEXT,
  knowledge_share_id TEXT,
  snapshot_path TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_exports_owner ON agent_exports(owner_account_id, created_at);
CREATE INDEX IF NOT EXISTS agent_exports_state ON agent_exports(state, created_at);`;

export type AgentExportState = "submitted" | "imported" | "withdrawn" | "rejected";
export const AGENT_EXPORT_STATES: readonly AgentExportState[] = ["submitted", "imported", "withdrawn", "rejected"];

export interface AgentExportRecord {
  exportId: string;
  ownerAccountId: string;
  sourceAgentId: string;
  displayName: string;
  state: AgentExportState;
  note: string;
  reason: string;
  createdAt: number;
  updatedAt: number;
  platformAgentId: string | null;
  knowledgeShareId: string | null;
  /** Relative to the data root: `agent-exports/<exportId>/snapshot.json`. */
  snapshotPath: string;
}

interface Row {
  export_id: string; owner_account_id: string; source_agent_id: string; display_name: string; state: AgentExportState;
  note: string; reason: string; created_at: number; updated_at: number; platform_agent_id: string | null;
  knowledge_share_id: string | null; snapshot_path: string;
}

function toRecord(row: Row): AgentExportRecord {
  return {
    exportId: row.export_id, ownerAccountId: row.owner_account_id, sourceAgentId: row.source_agent_id, displayName: row.display_name,
    state: row.state, note: row.note, reason: row.reason, createdAt: row.created_at, updatedAt: row.updated_at,
    platformAgentId: row.platform_agent_id, knowledgeShareId: row.knowledge_share_id, snapshotPath: row.snapshot_path,
  };
}

export class AgentExportStore {
  constructor(private readonly db: Database) {}

  create(input: {
    exportId: string; ownerAccountId: string; sourceAgentId: string; displayName: string; note: string;
    knowledgeShareId: string | null; snapshotPath: string; now: number;
  }): AgentExportRecord {
    this.db.query(`INSERT INTO agent_exports(export_id,owner_account_id,source_agent_id,display_name,state,note,reason,created_at,updated_at,platform_agent_id,knowledge_share_id,snapshot_path)
      VALUES(?,?,?,?,'submitted',?,'',?,?,NULL,?,?)`).run(
      input.exportId, input.ownerAccountId, input.sourceAgentId, input.displayName, input.note, input.now, input.now,
      input.knowledgeShareId, input.snapshotPath,
    );
    return this.get(input.exportId)!;
  }

  get(exportId: string): AgentExportRecord | null {
    const row = this.db.query("SELECT * FROM agent_exports WHERE export_id=?").get(exportId) as Row | null;
    return row === null ? null : toRecord(row);
  }

  listByOwner(ownerAccountId: string): AgentExportRecord[] {
    return (this.db.query("SELECT * FROM agent_exports WHERE owner_account_id=? ORDER BY created_at DESC, export_id").all(ownerAccountId) as Row[]).map(toRecord);
  }

  list(state?: AgentExportState): AgentExportRecord[] {
    const rows = state === undefined
      ? this.db.query("SELECT * FROM agent_exports ORDER BY created_at DESC, export_id").all()
      : this.db.query("SELECT * FROM agent_exports WHERE state=? ORDER BY created_at DESC, export_id").all(state);
    return (rows as Row[]).map(toRecord);
  }

  /** Compare-and-set of the state: false when the export is absent or not in `from`. */
  transition(exportId: string, from: AgentExportState, to: AgentExportState, patch: { now: number; reason?: string; platformAgentId?: string }): boolean {
    return this.db.query(`UPDATE agent_exports SET state=?, updated_at=?, reason=COALESCE(?,reason), platform_agent_id=COALESCE(?,platform_agent_id)
      WHERE export_id=? AND state=?`).run(to, patch.now, patch.reason ?? null, patch.platformAgentId ?? null, exportId, from).changes > 0;
  }

  delete(exportId: string): void {
    this.db.query("DELETE FROM agent_exports WHERE export_id=?").run(exportId);
  }
}
