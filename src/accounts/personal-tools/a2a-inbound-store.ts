/**
 * Durable inbound A2A task records (control-store schema v11). One row per task an external client created through the
 * A2A endpoint: the client token that owns it (isolation key), the personal request it maps to, the last Task snapshot
 * sent on the wire and how far the run-event log has been projected. Reads for a client are always scoped by token id.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";

export const A2A_INBOUND_SCHEMA = `
CREATE TABLE a2a_inbound_tasks (
  task_id TEXT PRIMARY KEY NOT NULL, context_id TEXT NOT NULL, token_id TEXT NOT NULL, user_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL, request_id TEXT UNIQUE, message_id TEXT NOT NULL,
  task_json TEXT NOT NULL CHECK(json_valid(task_json)), state TEXT NOT NULL,
  projected_read_seq INTEGER NOT NULL DEFAULT 0, terminal_projected INTEGER NOT NULL DEFAULT 0 CHECK(terminal_projected IN (0,1)),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(token_id, owner_account_id, agent_id, message_id)
);
CREATE INDEX a2a_inbound_token ON a2a_inbound_tasks(token_id, created_at);
CREATE INDEX a2a_inbound_request ON a2a_inbound_tasks(request_id);
`;

/**
 * v13 (additive): object-scoped download links for artifacts served to A2A peers (only the token's digest is stored),
 * the revisions already projected onto an inbound task, and the remote artifacts an outbound call saw but did not import.
 */
export const A2A_ARTIFACT_V13_SCHEMA = `
CREATE TABLE a2a_artifact_links (
  link_id TEXT PRIMARY KEY NOT NULL, token_digest TEXT NOT NULL UNIQUE, revision_id TEXT NOT NULL REFERENCES agent_artifacts(revision_id),
  client_token_id TEXT NOT NULL, task_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX a2a_artifact_links_revision ON a2a_artifact_links(revision_id);
ALTER TABLE a2a_inbound_tasks ADD COLUMN projected_revisions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_calls ADD COLUMN external_refs_json TEXT NOT NULL DEFAULT '[]';
`;

export interface A2aInboundRecord {
  taskId: string; contextId: string; tokenId: string; userId: string; ownerAccountId: string; agentId: string;
  requestId: string | null; messageId: string; taskJson: string; state: string;
  projectedReadSeq: number; terminalProjected: boolean; createdAt: number; updatedAt: number;
}
interface Row {
  task_id: string; context_id: string; token_id: string; user_id: string; owner_account_id: string; agent_id: string;
  request_id: string | null; message_id: string; task_json: string; state: string;
  projected_read_seq: number; terminal_projected: number; created_at: number; updated_at: number;
}
const record = (row: Row): A2aInboundRecord => ({
  taskId: row.task_id, contextId: row.context_id, tokenId: row.token_id, userId: row.user_id, ownerAccountId: row.owner_account_id,
  agentId: row.agent_id, requestId: row.request_id, messageId: row.message_id, taskJson: row.task_json, state: row.state,
  projectedReadSeq: row.projected_read_seq, terminalProjected: row.terminal_projected === 1, createdAt: row.created_at, updatedAt: row.updated_at,
});

export class A2aInboundStore {
  readonly #db: Database;
  readonly #now: () => number;
  constructor(db: Database, now: () => number = Date.now) { this.#db = db; this.#now = now; }

  /**
   * Inserts the row, or replaces only the mutable columns (snapshot, state, request id) of an existing one: ownership,
   * agent and message identity never change after creation, and the projection watermark moves only through setProjection.
   */
  upsertTask(input: Omit<A2aInboundRecord, "createdAt" | "updatedAt" | "projectedReadSeq" | "terminalProjected">): void {
    const at = this.#now();
    this.#db.query(`INSERT INTO a2a_inbound_tasks(task_id,context_id,token_id,user_id,owner_account_id,agent_id,request_id,message_id,task_json,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET task_json=excluded.task_json, state=excluded.state,
        request_id=COALESCE(excluded.request_id, a2a_inbound_tasks.request_id), updated_at=excluded.updated_at
      WHERE a2a_inbound_tasks.token_id=excluded.token_id`)
      .run(input.taskId, input.contextId, input.tokenId, input.userId, input.ownerAccountId, input.agentId, input.requestId, input.messageId, input.taskJson, input.state, at, at);
  }
  get(taskId: string): A2aInboundRecord | null {
    const row = this.#db.query<Row, [string]>("SELECT * FROM a2a_inbound_tasks WHERE task_id=?").get(taskId);
    return row ? record(row) : null;
  }
  /** A task of another token is indistinguishable from a missing one. */
  getForToken(tokenId: string, taskId: string): A2aInboundRecord | null {
    const row = this.#db.query<Row, [string, string]>("SELECT * FROM a2a_inbound_tasks WHERE token_id=? AND task_id=?").get(tokenId, taskId);
    return row ? record(row) : null;
  }
  /** Newest first. `after` is a (createdAt, taskId) cursor from the previous page's last row. */
  listForToken(tokenId: string, options: { agent?: { ownerAccountId: string; agentId: string }; contextId?: string; state?: string; limit: number; after?: { createdAt: number; taskId: string } }): A2aInboundRecord[] {
    const where = ["token_id=?"]; const args: Array<string | number> = [tokenId];
    if (options.agent) { where.push("owner_account_id=? AND agent_id=?"); args.push(options.agent.ownerAccountId, options.agent.agentId); }
    if (options.contextId) { where.push("context_id=?"); args.push(options.contextId); }
    if (options.state) { where.push("state=?"); args.push(options.state); }
    if (options.after) { where.push("(created_at<? OR (created_at=? AND task_id<?))"); args.push(options.after.createdAt, options.after.createdAt, options.after.taskId); }
    args.push(Math.max(1, Math.min(200, options.limit)));
    return this.#db.query<Row, Array<string | number>>(`SELECT * FROM a2a_inbound_tasks WHERE ${where.join(" AND ")} ORDER BY created_at DESC, task_id DESC LIMIT ?`).all(...args).map(record);
  }
  byMessage(tokenId: string, ownerAccountId: string, agentId: string, messageId: string): A2aInboundRecord | null {
    const row = this.#db.query<Row, [string, string, string, string]>(
      "SELECT * FROM a2a_inbound_tasks WHERE token_id=? AND owner_account_id=? AND agent_id=? AND message_id=?").get(tokenId, ownerAccountId, agentId, messageId);
    return row ? record(row) : null;
  }
  /** Restart reconciliation input: rows whose terminal was never projected, oldest first. */
  listUnprojected(limit: number): A2aInboundRecord[] {
    return this.#db.query<Row, [number]>("SELECT * FROM a2a_inbound_tasks WHERE terminal_projected=0 ORDER BY created_at, task_id LIMIT ?").all(Math.max(1, Math.min(200, limit))).map(record);
  }
  byRequest(requestId: string): A2aInboundRecord | null {
    const row = this.#db.query<Row, [string]>("SELECT * FROM a2a_inbound_tasks WHERE request_id=?").get(requestId);
    return row ? record(row) : null;
  }
  /** The watermark only moves forward; a terminal mark is final. */
  setProjection(taskId: string, readSeq: number, terminalProjected: boolean): void {
    this.#db.query(`UPDATE a2a_inbound_tasks SET projected_read_seq=MAX(projected_read_seq,?), terminal_projected=MAX(terminal_projected,?), updated_at=? WHERE task_id=?`)
      .run(readSeq, terminalProjected ? 1 : 0, this.#now(), taskId);
  }
  /** Request ids whose terminal event has not been projected yet (their run-event log must be kept). */
  activeRequestIds(): Set<string> {
    return new Set(this.#db.query<{ request_id: string }, []>("SELECT request_id FROM a2a_inbound_tasks WHERE request_id IS NOT NULL AND terminal_projected=0").all().map(row => row.request_id));
  }
  /** `since` bounds retention: a row nobody has touched since then no longer holds its log (a projection that died with a restart). */
  isActiveRequest(requestId: string, since = 0): boolean {
    return this.#db.query("SELECT 1 FROM a2a_inbound_tasks WHERE request_id=? AND terminal_projected=0 AND updated_at>?").get(requestId, since) !== null;
  }
  /** Artifact revisions already sent on the wire for this task (a revision is announced once). */
  projectedRevisions(taskId: string): Set<string> {
    const row = this.#db.query<{ projected_revisions_json: string }, [string]>("SELECT projected_revisions_json FROM a2a_inbound_tasks WHERE task_id=?").get(taskId);
    try { const parsed: unknown = JSON.parse(row?.projected_revisions_json ?? "[]"); return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : []); } catch { return new Set(); }
  }
  markRevisionProjected(taskId: string, revisionId: string): void {
    this.#db.query("UPDATE a2a_inbound_tasks SET projected_revisions_json=json_insert(projected_revisions_json,'$[#]',?) WHERE task_id=? AND NOT EXISTS (SELECT 1 FROM json_each(projected_revisions_json) WHERE value=?)")
      .run(revisionId, taskId, revisionId);
  }
  /** Binds the personal request once; a second, different id is ignored. */
  setRequestId(taskId: string, requestId: string): void {
    this.#db.query("UPDATE a2a_inbound_tasks SET request_id=?, updated_at=? WHERE task_id=? AND request_id IS NULL").run(requestId, this.#now(), taskId);
  }
}

const digestOf = (token: string): string => createHash("sha256").update(token).digest("hex");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Download links for artifact revisions. The token is the capability: 256 random bits, returned once, stored only as a
 * digest, scoped to one revision, short-lived and revocable. Revoking only stops future downloads.
 */
export class A2aArtifactLinkStore {
  readonly #db: Database;
  constructor(db: Database) { this.#db = db; }

  issue(input: { revisionId: string; clientTokenId: string; taskId: string; ttlMs: number; now: number }): { linkId: string; token: string } {
    const token = randomBytes(32).toString("base64url"), linkId = randomUUID();
    this.#db.query(`INSERT INTO a2a_artifact_links(link_id,token_digest,revision_id,client_token_id,task_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?)`)
      .run(linkId, digestOf(token), input.revisionId, input.clientTokenId, input.taskId, input.now + input.ttlMs, input.now);
    return { linkId, token };
  }

  /** Unknown, expired, revoked and unavailable are one answer: null. */
  resolve(token: string, now: number): { revisionId: string; clientTokenId: string } | null {
    if (!TOKEN.test(token)) return null;
    const row = this.#db.query<{ revision_id: string; client_token_id: string }, [string, number]>(
      `SELECT l.revision_id, l.client_token_id FROM a2a_artifact_links l JOIN agent_artifacts a ON a.revision_id=l.revision_id
       WHERE l.token_digest=? AND l.revoked_at IS NULL AND l.expires_at>? AND a.state='available'`).get(digestOf(token), now);
    return row === null ? null : { revisionId: row.revision_id, clientTokenId: row.client_token_id };
  }

  revokeForRevision(revisionId: string, now: number): number {
    return this.#db.query("UPDATE a2a_artifact_links SET revoked_at=? WHERE revision_id=? AND revoked_at IS NULL").run(now, revisionId).changes;
  }

  /** Drops links that stopped mattering a day ago. */
  prune(now: number): number {
    return this.#db.query("DELETE FROM a2a_artifact_links WHERE expires_at<? OR (revoked_at IS NOT NULL AND revoked_at<?)").run(now - 86_400_000, now - 86_400_000).changes;
  }
}
