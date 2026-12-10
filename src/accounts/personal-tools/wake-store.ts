/**
 * Durable wake queue (`personal_wakes`, created on first use like `personal_watches`): one row per "wake the conversation's own Agent" request.
 *
 * A background task (`agent_self.run_in_background`) or a Watch with an `agent_thread` destination that has finished leaves one row here; the service
 * admits it as a foreground turn of that conversation (same session as the user's turns) as soon as the conversation is free. A row is never deleted:
 * `pending` -> `admitted` (with the request id) or `dropped` (with the reason), so a completion can never enqueue twice (`source_key` is unique per
 * user) and the run entry of a wake turn is recognisable afterwards by its message id. Every read and write is scoped by user id except the delivery
 * pass, which works on the pending heads of all conversations.
 */
import type { Database } from "bun:sqlite";

export const WAKE_RESULT_MAX_CHARS = 16_000;
export const WAKE_TITLE_MAX_CHARS = 120;
export const WAKE_MISSION_MAX_CHARS = 1_000;
export const WAKE_REASON_MAX_CHARS = 200;
/** A wake that could not be admitted for this long is dropped `expired`. */
export const WAKE_EXPIRY_MS = 24 * 60 * 60 * 1_000;
const TRUNCATED = "\n…（内容已截断）";

export type WakeSourceKind = "background" | "watch" | "a2a";
export type WakeOutcome = "completed" | "failed" | "cancelled";
export type WakeState = "pending" | "admitted" | "dropped";

export interface WakeRecord {
  wakeId: string; userId: string; ownerAccountId: string; agentId: string; conversationId: string;
  sourceKind: WakeSourceKind; sourceKey: string; title: string; mission: string;
  outcome: WakeOutcome; reason: string; resultText: string;
  state: WakeState; dropReason: string | null; attempts: number; lastError: string | null;
  /** The source message id the wake turn is admitted under (derived from the wake id), so its run entry can be recognised. */
  messageId: string;
  createdAt: number; updatedAt: number; admittedAt: number | null; admittedRequestId: string | null;
}

export interface EnqueueWake {
  wakeId: string; userId: string; ownerAccountId: string; agentId: string; conversationId: string;
  sourceKind: WakeSourceKind; sourceKey: string; title: string; mission: string;
  outcome: WakeOutcome; reason: string; resultText: string; messageId: string; now: number;
}

/** Published (as the account event of the same name) when a wake turn has been admitted: the client attaches to `runId` like to a run it started. */
export interface WakeRunStartedEvent { type: "conversation.run_started"; conversationId: string; ownerAccountId: string; agentId: string; runId: string; origin: "wake" }

export const PERSONAL_WAKE_SCHEMA = `
CREATE TABLE IF NOT EXISTS personal_wakes (
  wake_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('background','watch','a2a')),
  source_key TEXT NOT NULL,
  title TEXT NOT NULL,
  mission TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('completed','failed','cancelled')),
  reason TEXT NOT NULL,
  result_text TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','admitted','dropped')),
  drop_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  admitted_at INTEGER,
  admitted_request_id TEXT,
  UNIQUE(user_id, source_key)
);
CREATE INDEX IF NOT EXISTS personal_wakes_pending ON personal_wakes(state, created_at);
CREATE INDEX IF NOT EXISTS personal_wakes_message ON personal_wakes(user_id, message_id);
`;

interface Row {
  wake_id: string; user_id: string; owner_account_id: string; agent_id: string; conversation_id: string; source_kind: WakeSourceKind; source_key: string;
  title: string; mission: string; outcome: WakeOutcome; reason: string; result_text: string; state: WakeState; drop_reason: string | null; attempts: number;
  last_error: string | null; message_id: string; created_at: number; updated_at: number; admitted_at: number | null; admitted_request_id: string | null;
}
const record = (row: Row): WakeRecord => ({
  wakeId: row.wake_id, userId: row.user_id, ownerAccountId: row.owner_account_id, agentId: row.agent_id, conversationId: row.conversation_id,
  sourceKind: row.source_kind, sourceKey: row.source_key, title: row.title, mission: row.mission, outcome: row.outcome, reason: row.reason, resultText: row.result_text,
  state: row.state, dropReason: row.drop_reason, attempts: row.attempts, lastError: row.last_error, messageId: row.message_id,
  createdAt: row.created_at, updatedAt: row.updated_at, admittedAt: row.admitted_at, admittedRequestId: row.admitted_request_id,
});

/** Single line, bounded by code points; a cut ends in an ellipsis. */
export function boundedLine(text: string, max: number): string {
  const flat = Array.from(text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").trim());
  return flat.length <= max ? flat.join("") : `${flat.slice(0, Math.max(0, max - 1)).join("")}…`;
}
/** Result text bounded to {@link WAKE_RESULT_MAX_CHARS} code points, with a visible marker when cut. */
export function boundedResult(text: string, max = WAKE_RESULT_MAX_CHARS): string {
  const chars = Array.from(text.isWellFormed() ? text : text.toWellFormed());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max).join("")}${TRUNCATED}`;
}

export class PersonalWakeStore {
  readonly #db: Database;
  constructor(db: Database) {
    this.#db = db;
    this.#db.exec(PERSONAL_WAKE_SCHEMA);
    const ddl = this.#db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='personal_wakes'").get();
    if (ddl !== null && !ddl.sql.includes("'a2a'")) {
      this.#db.transaction(() => {
        this.#db.exec(PERSONAL_WAKE_SCHEMA.replace("CREATE TABLE IF NOT EXISTS personal_wakes", "CREATE TABLE personal_wakes_v2")
          .replace(/CREATE INDEX IF NOT EXISTS personal_wakes_[^\n]+/gu, ""));
        this.#db.exec(`INSERT INTO personal_wakes_v2(wake_id,user_id,owner_account_id,agent_id,conversation_id,source_kind,source_key,title,mission,outcome,reason,result_text,state,drop_reason,attempts,last_error,message_id,created_at,updated_at,admitted_at,admitted_request_id)
          SELECT wake_id,user_id,owner_account_id,agent_id,conversation_id,source_kind,source_key,title,mission,outcome,reason,result_text,state,drop_reason,attempts,last_error,message_id,created_at,updated_at,admitted_at,admitted_request_id FROM personal_wakes`);
        this.#db.exec("DROP TABLE personal_wakes");
        this.#db.exec("ALTER TABLE personal_wakes_v2 RENAME TO personal_wakes");
        this.#db.exec("CREATE INDEX IF NOT EXISTS personal_wakes_pending ON personal_wakes(state, created_at); CREATE INDEX IF NOT EXISTS personal_wakes_message ON personal_wakes(user_id, message_id);");
      }).immediate();
    }
  }

  /** Inserts one pending wake; null when the same source already enqueued (the unique key), so a re-scan never doubles a wake. */
  enqueue(input: EnqueueWake): WakeRecord | null {
    const inserted = this.#db.query(`INSERT OR IGNORE INTO personal_wakes(wake_id,user_id,owner_account_id,agent_id,conversation_id,source_kind,source_key,title,mission,outcome,reason,result_text,
      state,attempts,message_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?,?,?)`).run(
      input.wakeId, input.userId, input.ownerAccountId, input.agentId, input.conversationId, input.sourceKind, input.sourceKey,
      boundedLine(input.title, WAKE_TITLE_MAX_CHARS) || "后台任务", boundedLine(input.mission, WAKE_MISSION_MAX_CHARS), input.outcome, boundedLine(input.reason, WAKE_REASON_MAX_CHARS),
      boundedResult(input.resultText), input.messageId, input.now, input.now);
    return inserted.changes === 1 ? this.get(input.userId, input.wakeId) : null;
  }

  get(userId: string, wakeId: string): WakeRecord | null {
    const row = this.#db.query<Row, [string, string]>("SELECT * FROM personal_wakes WHERE user_id=? AND wake_id=?").get(userId, wakeId);
    return row === null ? null : record(row);
  }
  /** The wake a run was admitted for, by the message id it was admitted under; null for every ordinary run. */
  byMessageId(userId: string, messageId: string): WakeRecord | null {
    const row = this.#db.query<Row, [string, string]>("SELECT * FROM personal_wakes WHERE user_id=? AND message_id=?").get(userId, messageId);
    return row === null ? null : record(row);
  }
  list(userId: string, limit = 100): WakeRecord[] {
    return this.#db.query<Row, [string, number]>("SELECT * FROM personal_wakes WHERE user_id=? ORDER BY created_at,rowid LIMIT ?").all(userId, limit).map(record);
  }
  /** The oldest pending wake of every conversation, oldest first: one wake turn at a time per conversation, delivered in order. */
  pendingHeads(limit = 200): WakeRecord[] {
    return this.#db.query<Row, [number]>(`SELECT w.* FROM personal_wakes w WHERE w.state='pending' AND NOT EXISTS (
      SELECT 1 FROM personal_wakes o WHERE o.state='pending' AND o.user_id=w.user_id AND o.owner_account_id=w.owner_account_id AND o.agent_id=w.agent_id
        AND o.conversation_id=w.conversation_id AND (o.created_at<w.created_at OR (o.created_at=w.created_at AND o.rowid<w.rowid)))
      ORDER BY w.created_at,w.rowid LIMIT ?`).all(limit).map(record);
  }
  /** A failed pass over the wake: it stays pending. */
  recordAttempt(userId: string, wakeId: string, error: string, now: number): void {
    this.#db.query("UPDATE personal_wakes SET attempts=attempts+1,last_error=?,updated_at=? WHERE user_id=? AND wake_id=? AND state='pending'")
      .run(boundedLine(error, WAKE_REASON_MAX_CHARS), now, userId, wakeId);
  }
  markAdmitted(userId: string, wakeId: string, requestId: string, now: number): boolean {
    return this.#db.query("UPDATE personal_wakes SET state='admitted',admitted_at=?,admitted_request_id=?,attempts=attempts+1,last_error=NULL,updated_at=? WHERE user_id=? AND wake_id=? AND state='pending'")
      .run(now, requestId, now, userId, wakeId).changes === 1;
  }
  drop(userId: string, wakeId: string, reason: string, now: number): boolean {
    return this.#db.query("UPDATE personal_wakes SET state='dropped',drop_reason=?,updated_at=? WHERE user_id=? AND wake_id=? AND state='pending'")
      .run(boundedLine(reason, WAKE_REASON_MAX_CHARS), now, userId, wakeId).changes === 1;
  }
  /** Pending wakes older than {@link WAKE_EXPIRY_MS} are dropped `expired`; returns how many. */
  expire(now: number): number {
    return this.#db.query("UPDATE personal_wakes SET state='dropped',drop_reason='expired',updated_at=? WHERE state='pending' AND created_at<=?").run(now, now - WAKE_EXPIRY_MS).changes;
  }
}
