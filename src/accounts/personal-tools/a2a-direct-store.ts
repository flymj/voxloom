/**
 * Companion durable store (`<platformRoot>/control/a2a-direct.sqlite`) for direct human chat runs
 * against `kind: "a2a"` Agents and their per-conversation `remoteContextId` mapping. Kept outside
 * `personal-control.sqlite` so the twin offline-quarantine schema surface remains untouched while
 * requests and conversation histories live in `personal_requests` + `RunEventLog`.
 */
import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../../storage/sqlite-mode.ts";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export type A2aDirectState =
  | "queued"
  | "running"
  | "waiting_for_input"
  | "waiting_for_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export interface A2aDirectRunRecord {
  requestId: string;
  userId: string;
  ownerAccountId: string;
  agentId: string;
  conversationId: string | null;
  cardUrl: string;
  auth: "none" | "bearer";
  certPin: string;
  allowPrivate: boolean;
  remoteTaskId: string | null;
  remoteContextId: string | null;
  state: A2aDirectState;
  question: string | null;
  reason: string | null;
  updatedAt: number;
}

interface DirectRunRow {
  request_id: string;
  user_id: string;
  owner_account_id: string;
  agent_id: string;
  conversation_id: string | null;
  card_url: string;
  auth: "none" | "bearer";
  cert_pin: string;
  allow_private: number;
  remote_task_id: string | null;
  remote_context_id: string | null;
  state: A2aDirectState;
  question: string | null;
  reason: string | null;
  updated_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS a2a_direct_conversations (
  user_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  remote_context_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, owner_account_id, agent_id, conversation_id)
);
CREATE TABLE IF NOT EXISTS a2a_direct_runs (
  request_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  conversation_id TEXT,
  card_url TEXT NOT NULL,
  auth TEXT NOT NULL CHECK(auth IN ('none','bearer')),
  cert_pin TEXT NOT NULL DEFAULT '',
  allow_private INTEGER NOT NULL DEFAULT 0 CHECK(allow_private IN (0,1)),
  remote_task_id TEXT,
  remote_context_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('queued','running','waiting_for_input','waiting_for_approval','completed','failed','cancelled','unknown')),
  question TEXT,
  reason TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS a2a_direct_runs_open ON a2a_direct_runs(state, updated_at);
`;

const toRecord = (r: DirectRunRow): A2aDirectRunRecord => ({
  requestId: r.request_id,
  userId: r.user_id,
  ownerAccountId: r.owner_account_id,
  agentId: r.agent_id,
  conversationId: r.conversation_id,
  cardUrl: r.card_url,
  auth: r.auth,
  certPin: r.cert_pin,
  allowPrivate: r.allow_private === 1,
  remoteTaskId: r.remote_task_id,
  remoteContextId: r.remote_context_id,
  state: r.state,
  question: r.question,
  reason: r.reason,
  updatedAt: r.updated_at,
});

export class A2aDirectStore {
  readonly #db: Database;

  private constructor(db: Database) {
    this.#db = db;
  }

  static open(platformRoot: string, options: { rehearsal?: boolean } = {}): A2aDirectStore {
    const file = join(platformRoot, "control", options.rehearsal === true ? "a2a-direct.rehearsal.sqlite" : "a2a-direct.sqlite");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = new Database(file);
    configureSqliteJournalMode(db, { path: file });
    db.exec(SCHEMA);
    return new A2aDirectStore(db);
  }

  close(): void {
    this.#db.close();
  }

  get(requestId: string): A2aDirectRunRecord | null {
    const row = this.#db.query<DirectRunRow, [string]>("SELECT * FROM a2a_direct_runs WHERE request_id=?").get(requestId);
    return row === null ? null : toRecord(row);
  }

  create(input: {
    requestId: string;
    userId: string;
    ownerAccountId: string;
    agentId: string;
    conversationId: string | null;
    cardUrl: string;
    auth: "none" | "bearer";
    certPin?: string;
    allowPrivate?: boolean;
    remoteContextId?: string | null;
    now: number;
  }): A2aDirectRunRecord {
    this.#db.query(`INSERT INTO a2a_direct_runs(
      request_id,user_id,owner_account_id,agent_id,conversation_id,card_url,auth,cert_pin,allow_private,remote_task_id,remote_context_id,state,question,reason,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,NULL,?,'queued',NULL,NULL,?)
    ON CONFLICT(request_id) DO NOTHING`).run(
      input.requestId, input.userId, input.ownerAccountId, input.agentId, input.conversationId,
      input.cardUrl, input.auth, input.certPin ?? "", input.allowPrivate ? 1 : 0,
      input.remoteContextId ?? null, input.now,
    );
    return this.get(input.requestId)!;
  }

  bindRemote(requestId: string, remote: { taskId: string; contextId: string }, now: number): void {
    this.#db.query(`UPDATE a2a_direct_runs
      SET remote_task_id=COALESCE(remote_task_id,?), remote_context_id=COALESCE(NULLIF(?, ''), remote_context_id), updated_at=?
      WHERE request_id=?`).run(remote.taskId, remote.contextId, now, requestId);
  }

  setState(requestId: string, state: A2aDirectState, options: { question?: string | null; reason?: string | null; now: number }): void {
    this.#db.query("UPDATE a2a_direct_runs SET state=?, question=?, reason=?, updated_at=? WHERE request_id=?")
      .run(state, options.question ?? null, options.reason ?? null, options.now, requestId);
  }

  getConversationContext(userId: string, ownerAccountId: string, agentId: string, conversationId: string): string | null {
    const row = this.#db.query<{ remote_context_id: string }, [string, string, string, string]>(
      "SELECT remote_context_id FROM a2a_direct_conversations WHERE user_id=? AND owner_account_id=? AND agent_id=? AND conversation_id=?",
    ).get(userId, ownerAccountId, agentId, conversationId);
    return row?.remote_context_id ?? null;
  }

  setConversationContext(userId: string, ownerAccountId: string, agentId: string, conversationId: string, remoteContextId: string, now: number): void {
    if (remoteContextId === "") return;
    this.#db.query(`INSERT INTO a2a_direct_conversations(user_id,owner_account_id,agent_id,conversation_id,remote_context_id,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(user_id,owner_account_id,agent_id,conversation_id) DO UPDATE SET
        remote_context_id=excluded.remote_context_id, updated_at=excluded.updated_at`)
      .run(userId, ownerAccountId, agentId, conversationId, remoteContextId, now);
  }

  listOpen(): A2aDirectRunRecord[] {
    return this.#db.query<DirectRunRow, []>(
      "SELECT * FROM a2a_direct_runs WHERE state IN ('queued','running','waiting_for_input','waiting_for_approval') ORDER BY updated_at, request_id",
    ).all().map(toRecord);
  }
}
