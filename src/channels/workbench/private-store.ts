/**
 * Tenant-local store of what a workbench private-task conversation shows: the task's result, question and failure messages,
 * the current running state, and the approval cards. It lives in the account worker's own registry and is written only by the
 * private-task delivery handler. It is deliberately NOT the workspace transcript: nothing here is read by memory, Dream,
 * team peer announcements or shared chat rooms.
 */
import type { Database } from "bun:sqlite";

export const WORKBENCH_PRIVATE_DDL = `
CREATE TABLE IF NOT EXISTS workbench_private_messages(
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('message','status','approval')),
  request_id TEXT,
  text TEXT NOT NULL,
  card_json TEXT CHECK(card_json IS NULL OR json_valid(card_json)),
  occurred_at INTEGER NOT NULL,
  PRIMARY KEY(connection_id, conversation_id, item_key)
);
CREATE INDEX IF NOT EXISTS idx_workbench_private_messages_conversation
  ON workbench_private_messages(connection_id, conversation_id, occurred_at);
`;

/** Newest message rows kept per conversation; status and approval rows are bounded by the tasks that own them. */
const MESSAGE_KEEP = 500;

export type WorkbenchTaskState = "queued" | "running" | "waiting_for_input" | "waiting_for_approval" | "account_needed";
export interface WorkbenchTaskStatus { requestId: string; state: WorkbenchTaskState; since: number; step: string; recent?: string[] }
export type WorkbenchApprovalState = "pending" | "approved" | "rejected" | "expired";
export interface WorkbenchApprovalCard extends Record<string, unknown> {
  kind: "approval"; requestId: string; approvalId: string; approvalKind: string; revision: number; expiresAt: number; state: WorkbenchApprovalState;
}
export interface WorkbenchPrivateRow {
  itemKey: string; kind: "message" | "approval"; requestId: string | null; text: string; card: WorkbenchApprovalCard | null; occurredAt: number;
}
interface Row { item_key: string; kind: "message" | "status" | "approval"; request_id: string | null; text: string; card_json: string | null; occurred_at: number }

const parse = (json: string | null): Record<string, unknown> | null => {
  if (json === null) return null;
  try { const value = JSON.parse(json) as unknown; return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
};

export class WorkbenchPrivateStore {
  constructor(private readonly db: Database) {}

  /** Idempotent per delivery: a redelivered message is not stored twice. Returns true when it was new. */
  addMessage(input: { connectionId: string; conversationId: string; itemKey: string; requestId: string | null; text: string; now: number }): boolean {
    return this.db.transaction(() => {
      const added = this.db.query(`INSERT OR IGNORE INTO workbench_private_messages(connection_id,conversation_id,item_key,kind,request_id,text,card_json,occurred_at)
        VALUES(?,?,?,'message',?,?,NULL,?)`).run(input.connectionId, input.conversationId, input.itemKey, input.requestId, input.text, input.now).changes === 1;
      if (added) {
        this.db.query(`DELETE FROM workbench_private_messages WHERE connection_id=? AND conversation_id=? AND kind='message' AND rowid NOT IN (
          SELECT rowid FROM workbench_private_messages WHERE connection_id=? AND conversation_id=? AND kind='message' ORDER BY occurred_at DESC, rowid DESC LIMIT ?)`)
          .run(input.connectionId, input.conversationId, input.connectionId, input.conversationId, MESSAGE_KEEP);
      }
      return added;
    }).immediate();
  }

  /** The conversation's running state for one task; replaces the previous one of that task. */
  putStatus(connectionId: string, conversationId: string, status: WorkbenchTaskStatus, now: number): void {
    this.db.query(`INSERT INTO workbench_private_messages(connection_id,conversation_id,item_key,kind,request_id,text,card_json,occurred_at)
      VALUES(?,?,?,'status',?,'',?,?)
      ON CONFLICT(connection_id,conversation_id,item_key) DO UPDATE SET card_json=excluded.card_json, occurred_at=excluded.occurred_at`)
      .run(connectionId, conversationId, `status:${status.requestId}`, status.requestId, JSON.stringify(status), now);
  }

  clearStatus(connectionId: string, conversationId: string, requestId: string): boolean {
    return this.db.query("DELETE FROM workbench_private_messages WHERE connection_id=? AND conversation_id=? AND item_key=?")
      .run(connectionId, conversationId, `status:${requestId}`).changes > 0;
  }

  /** The newest running state of the conversation, or null when no task is running. */
  currentTask(connectionId: string, conversationId: string): WorkbenchTaskStatus | null {
    const row = this.db.query("SELECT card_json FROM workbench_private_messages WHERE connection_id=? AND conversation_id=? AND kind='status' ORDER BY occurred_at DESC, rowid DESC LIMIT 1")
      .get(connectionId, conversationId) as { card_json: string | null } | null;
    const card = parse(row?.card_json ?? null);
    if (card === null || typeof card.requestId !== "string" || typeof card.state !== "string") return null;
    const recent = Array.isArray(card.recent) ? card.recent.filter((item): item is string => typeof item === "string").slice(0, 2) : [];
    return { requestId: card.requestId, state: card.state as WorkbenchTaskState, since: typeof card.since === "number" ? card.since : 0, step: typeof card.step === "string" ? card.step : "", ...(recent.length > 0 ? { recent } : {}) };
  }

  /** Stores a card. A card already stored keeps its (possibly decided) state: a redelivery never reopens it. */
  putApproval(connectionId: string, conversationId: string, card: WorkbenchApprovalCard, text: string, now: number): WorkbenchApprovalCard {
    this.db.query(`INSERT OR IGNORE INTO workbench_private_messages(connection_id,conversation_id,item_key,kind,request_id,text,card_json,occurred_at)
      VALUES(?,?,?,'approval',?,?,?,?)`).run(connectionId, conversationId, `approval:${card.approvalId}`, card.requestId, text, JSON.stringify(card), now);
    return this.approval(connectionId, conversationId, card.approvalId) ?? card;
  }

  approval(connectionId: string, conversationId: string, approvalId: string): WorkbenchApprovalCard | null {
    const row = this.db.query("SELECT card_json FROM workbench_private_messages WHERE connection_id=? AND conversation_id=? AND item_key=? AND kind='approval'")
      .get(connectionId, conversationId, `approval:${approvalId}`) as { card_json: string | null } | null;
    return parse(row?.card_json ?? null) as WorkbenchApprovalCard | null;
  }

  /** Moves a pending card to a final state. A card that is already decided stays as it is. Returns the card when it changed. */
  settleApproval(connectionId: string, conversationId: string, approvalId: string, state: Exclude<WorkbenchApprovalState, "pending">): WorkbenchApprovalCard | null {
    const card = this.approval(connectionId, conversationId, approvalId);
    if (card === null || card.state !== "pending") return null;
    const next = { ...card, state };
    this.db.query("UPDATE workbench_private_messages SET card_json=? WHERE connection_id=? AND conversation_id=? AND item_key=?")
      .run(JSON.stringify(next), connectionId, conversationId, `approval:${approvalId}`);
    return next;
  }

  /**
   * A card expires with its approval, not with the task: a run may complete while an approval it raised (a control tool's
   * confirmation) is still pending and decidable until its own `expiresAt`. Only cards already past it are expired here.
   */
  expireApprovals(connectionId: string, conversationId: string, requestId: string, now: number): WorkbenchApprovalCard[] {
    const rows = this.db.query("SELECT item_key, card_json FROM workbench_private_messages WHERE connection_id=? AND conversation_id=? AND kind='approval' AND request_id=?")
      .all(connectionId, conversationId, requestId) as Array<{ item_key: string; card_json: string | null }>;
    const changed: WorkbenchApprovalCard[] = [];
    for (const row of rows) {
      const card = parse(row.card_json) as WorkbenchApprovalCard | null;
      if (card === null || card.state !== "pending" || card.expiresAt > now) continue;
      const next = { ...card, state: "expired" as const };
      this.db.query("UPDATE workbench_private_messages SET card_json=? WHERE connection_id=? AND conversation_id=? AND item_key=?")
        .run(JSON.stringify(next), connectionId, conversationId, row.item_key);
      changed.push(next);
    }
    return changed;
  }

  /** Messages and approval cards of the conversation, oldest first. */
  list(connectionId: string, conversationId: string): WorkbenchPrivateRow[] {
    const rows = this.db.query(`SELECT item_key,kind,request_id,text,card_json,occurred_at FROM workbench_private_messages
      WHERE connection_id=? AND conversation_id=? AND kind IN ('message','approval') ORDER BY occurred_at, rowid`).all(connectionId, conversationId) as Row[];
    return rows.map((row) => ({ itemKey: row.item_key, kind: row.kind as "message" | "approval", requestId: row.request_id, text: row.text,
      card: row.kind === "approval" ? parse(row.card_json) as WorkbenchApprovalCard | null : null, occurredAt: row.occurred_at }));
  }
}
