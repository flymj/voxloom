import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../../storage/sqlite-mode.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AgentCallResult } from "./agent-call-protocol.ts";

export interface ManagedCloudSelection {
  readonly ownerAccountId: string;
  readonly agentId: string;
}

export interface ManagedCloudParentInput {
  workspaceId: string;
  connectionId: string;
  sessionId: string;
  conversationId: string;
  idempotencyKey: string;
  allowedAgentRefs: readonly ManagedCloudSelection[];
}

export interface ManagedCloudBinding {
  taskId: string;
  workspaceId: string;
  connectionId: string;
  sessionId: string;
}

export type ManagedCloudFinal = "completed" | "failed" | "cancelled";
export type ManagedCloudResultRef = ManagedCloudBinding & { toolUseId: string };

export interface ManagedCloudParent {
  binding: ManagedCloudBinding;
  userId: string;
  expiresAt: number;
  selection: string[];
  admissionDigest: string;
  state: "running" | ManagedCloudFinal;
}

type ToolEvent = {
  digest: string;
  response: string | null;
  error: string | null;
  approved: number;
};

export const MANAGED_CLOUD_LEASE_MS = 15 * 60_000;
export const MANAGED_CLOUD_SCOPE_PREFIX = "agent:managed-cloud:";

export function managedCloudDigest(input: unknown): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, stable(item)]));
    }
    return value;
  };
  return createHash("sha256").update(JSON.stringify(stable(input))).digest("hex");
}

/** Companion store for Forward bindings and receipts. Child tasks and their trace use the existing collaboration store. */
export class ManagedCloudParentStore {
  readonly #db: Database;

  constructor(platformRoot: string) {
    const dbPath = join(platformRoot, "control", "managed-cloud.sqlite");
    this.#db = new Database(dbPath);
    configureSqliteJournalMode(this.#db, { path: dbPath });
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS managed_cloud_turns (
        task_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_key TEXT,
        admission_digest TEXT NOT NULL,
        selection_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running','completed','failed','cancelled')),
        UNIQUE(user_id, workspace_id, connection_id, session_id, turn_key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS managed_cloud_live_session ON managed_cloud_turns(user_id, workspace_id, connection_id, session_id) WHERE state='running';
      CREATE INDEX IF NOT EXISTS managed_cloud_turn_expiry ON managed_cloud_turns(state, expires_at);
      CREATE TABLE IF NOT EXISTS managed_cloud_events (
        task_id TEXT NOT NULL,
        tool_use_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        response TEXT,
        error TEXT,
        approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0,1)),
        PRIMARY KEY (task_id, tool_use_id)
      );
    `);
    this.#db.transaction(() => {
      if (this.#db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='managed_cloud_parents'").get() === null) return;
      // The original one-root-per-session schema stored only the full digest. Preserve exact replays of its rows.
      this.#db.exec(`
        INSERT INTO managed_cloud_turns(task_id,user_id,workspace_id,connection_id,session_id,admission_digest,selection_json,expires_at,state)
        SELECT task_id,user_id,workspace_id,connection_id,session_id,admission_digest,selection_json,expires_at,state FROM managed_cloud_parents;
        DROP TABLE managed_cloud_parents;
      `);
    }).immediate();
  }

  close(): void { this.#db.close(); }

  create(parent: ManagedCloudParent, turnKey: string): void {
    const { taskId, workspaceId, connectionId, sessionId } = parent.binding;
    this.#db.run(
      "INSERT INTO managed_cloud_turns(task_id,user_id,workspace_id,connection_id,session_id,turn_key,admission_digest,selection_json,expires_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      [taskId, parent.userId, workspaceId, connectionId, sessionId, turnKey, parent.admissionDigest, JSON.stringify(parent.selection), parent.expiresAt],
    );
  }

  get(taskId: string): ManagedCloudParent | null { return this.#read("task_id=?", [taskId])[0] ?? null; }

  session(userId: string, input: Pick<ManagedCloudBinding, "workspaceId" | "connectionId" | "sessionId">): ManagedCloudParent | null {
    return this.#read("user_id=? AND workspace_id=? AND connection_id=? AND session_id=? ORDER BY rowid DESC LIMIT 1", [userId, input.workspaceId, input.connectionId, input.sessionId])[0] ?? null;
  }

  turn(userId: string, input: Pick<ManagedCloudBinding, "workspaceId" | "connectionId" | "sessionId">, turnKey: string, digest: string): ManagedCloudParent | null {
    const session = [userId, input.workspaceId, input.connectionId, input.sessionId];
    const match = "user_id=? AND workspace_id=? AND connection_id=? AND session_id=?";
    // An exact replay supplies the turn key omitted by the original schema.
    this.#db.run(`UPDATE OR IGNORE managed_cloud_turns SET turn_key=? WHERE ${match} AND turn_key IS NULL AND admission_digest=?`, [turnKey, ...session, digest]);
    return this.#read(`${match} AND turn_key=?`, [...session, turnKey])[0] ?? null;
  }

  openParents(): ManagedCloudParent[] { return this.#read("state='running'", []); }

  expired(now: number): ManagedCloudParent[] { return this.#read("state='running' AND expires_at<=?", [now]); }

  #read(where: string, args: Array<string | number>): ManagedCloudParent[] {
    type Row = { task_id: string; user_id: string; workspace_id: string; connection_id: string; session_id: string; admission_digest: string; selection_json: string; expires_at: number; state: ManagedCloudParent["state"] };
    return this.#db.query<Row, Array<string | number>>(`SELECT * FROM managed_cloud_turns WHERE ${where}`).all(...args).map(row => ({
      binding: { taskId: row.task_id, workspaceId: row.workspace_id, connectionId: row.connection_id, sessionId: row.session_id },
      userId: row.user_id, expiresAt: row.expires_at, selection: JSON.parse(row.selection_json) as string[], admissionDigest: row.admission_digest, state: row.state,
    }));
  }

  finish(taskId: string, state: ManagedCloudFinal): boolean {
    return this.#db.run("UPDATE managed_cloud_turns SET state=? WHERE task_id=? AND state='running'", [state, taskId]).changes === 1;
  }

  event(taskId: string, toolUseId: string): ToolEvent | null {
    return this.#db.query<ToolEvent, [string, string]>("SELECT digest,response,error,approved FROM managed_cloud_events WHERE task_id=? AND tool_use_id=?").get(taskId, toolUseId);
  }

  beginEvent(taskId: string, toolUseId: string, digest: string): boolean {
    return this.#db.transaction(() => {
      const count = this.#db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM managed_cloud_events WHERE task_id=?").get(taskId)!.count;
      if (count >= 256) return false;
      return this.#db.run("INSERT INTO managed_cloud_events(task_id,tool_use_id,digest) VALUES(?,?,?) ON CONFLICT DO NOTHING", [taskId, toolUseId, digest]).changes === 1;
    }).immediate();
  }

  settleEvent(taskId: string, toolUseId: string, result: { response: AgentCallResult } | { error: string }): void {
    this.#db.run("UPDATE managed_cloud_events SET response=?,error=? WHERE task_id=? AND tool_use_id=? AND response IS NULL AND error IS NULL",
      ["response" in result ? JSON.stringify(result.response) : null, "error" in result ? result.error : null, taskId, toolUseId]);
  }

  approve(taskId: string, toolUseId: string): void {
    this.#db.run("UPDATE managed_cloud_events SET approved=1 WHERE task_id=? AND tool_use_id=? AND response IS NOT NULL", [taskId, toolUseId]);
  }
}
