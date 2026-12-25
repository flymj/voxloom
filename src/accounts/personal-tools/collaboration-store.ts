/**
 * Durable agent-to-agent collaboration state (control-store schema v10): calls, their messages, parent waiters and
 * artifact revisions. User-facing reads are scoped by user id; a call of another user is indistinguishable from a
 * missing one. Limits (depth, fan-out, chain size) are policy of the coordinator; this store only persists and
 * guards the state machine (no leaving a terminal state) and the idempotency key.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AGENT_CALL_LIMITS, AGENT_CALL_STATES, isTerminalCallState, type AgentCallState } from "./agent-call-protocol.ts";

const STATES_SQL = AGENT_CALL_STATES.map(state => `'${state}'`).join(",");
const TERMINAL_SQL = "'completed','failed','cancelled'";
export const AGENT_QUESTION_MAX = 6_000;

export const PERSONAL_COLLABORATION_SCHEMA = `
CREATE TABLE agent_calls (
  call_id TEXT PRIMARY KEY NOT NULL, chain_id TEXT NOT NULL, user_id TEXT NOT NULL,
  parent_request_id TEXT NOT NULL, parent_tool_call_id TEXT NOT NULL,
  child_kind TEXT NOT NULL CHECK(child_kind IN ('personal','a2a')), child_request_id TEXT,
  remote_task_id TEXT, remote_context_id TEXT,
  caller_owner_account_id TEXT NOT NULL, caller_agent_id TEXT NOT NULL,
  target_owner_account_id TEXT NOT NULL, target_agent_id TEXT NOT NULL,
  depth INTEGER NOT NULL CHECK(depth BETWEEN 1 AND 16),
  path_json TEXT NOT NULL CHECK(json_valid(path_json) AND json_type(path_json)='array'),
  state TEXT NOT NULL CHECK(state IN (${STATES_SQL})),
  reason TEXT, result_text TEXT, question TEXT,
  deadline_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(parent_request_id, parent_tool_call_id)
);
CREATE INDEX agent_calls_parent ON agent_calls(user_id,parent_request_id);
CREATE INDEX agent_calls_child ON agent_calls(child_request_id);
CREATE INDEX agent_calls_chain ON agent_calls(chain_id);
CREATE TABLE agent_messages (
  message_id TEXT PRIMARY KEY NOT NULL, call_id TEXT NOT NULL REFERENCES agent_calls(call_id), user_id TEXT NOT NULL,
  protocol_message_id TEXT, direction TEXT NOT NULL CHECK(direction IN ('to_child','from_child')),
  purpose TEXT NOT NULL CHECK(purpose IN ('request','question','reply','result','rework','cancel')),
  reply_to_message_id TEXT, text TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq >= 1), created_at INTEGER NOT NULL,
  UNIQUE(call_id, seq)
);
CREATE TABLE agent_waiters (
  waiter_id TEXT PRIMARY KEY NOT NULL, call_id TEXT NOT NULL REFERENCES agent_calls(call_id),
  parent_request_id TEXT NOT NULL, parent_run_round INTEGER NOT NULL, tool_call_id TEXT NOT NULL, deadline_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','consumed','expired','invalidated')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX agent_waiters_call ON agent_waiters(call_id,state);
CREATE INDEX agent_waiters_parent ON agent_waiters(parent_request_id,state);
-- Artifact revisions: S1 only creates the table; the artifact API arrives with the artifact slice.
CREATE TABLE agent_artifacts (
  artifact_id TEXT NOT NULL, revision_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, producer_request_id TEXT NOT NULL,
  call_id TEXT REFERENCES agent_calls(call_id), kind TEXT NOT NULL, name TEXT NOT NULL, media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), sha256 TEXT NOT NULL, storage_ref TEXT NOT NULL,
  source_json TEXT CHECK(source_json IS NULL OR json_valid(source_json)),
  supersedes_revision_id TEXT, derived_from_revision_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','available','expired','revoked')),
  retention_until INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX agent_artifacts_artifact ON agent_artifacts(artifact_id);
CREATE INDEX agent_artifacts_user ON agent_artifacts(user_id,producer_request_id);
`;

/** v12 (additive): artifact description and per-revision read grants (design §6). */
export const PERSONAL_ARTIFACT_V12_SCHEMA = `
ALTER TABLE agent_artifacts ADD COLUMN description TEXT NOT NULL DEFAULT '';
CREATE TABLE agent_artifact_grants (
  revision_id TEXT NOT NULL REFERENCES agent_artifacts(revision_id), grantee_request_id TEXT NOT NULL,
  permission TEXT NOT NULL CHECK(permission='read'), source TEXT NOT NULL CHECK(source IN ('producer','call_input','call_result','manual')),
  call_id TEXT, granted_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY(revision_id, grantee_request_id)
);
CREATE INDEX agent_artifact_grants_grantee ON agent_artifact_grants(grantee_request_id);
`;

/** v14 (additive): where a remote call went and whether startup reconciliation looked at it, so a restarted parent can rebuild its client. */
export const A2A_OUTBOUND_V14_SCHEMA = `
ALTER TABLE agent_calls ADD COLUMN remote_card_url TEXT;
ALTER TABLE agent_calls ADD COLUMN remote_auth TEXT CHECK(remote_auth IS NULL OR remote_auth IN ('none','bearer'));
ALTER TABLE agent_calls ADD COLUMN remote_reconciled_at INTEGER;
ALTER TABLE agent_calls ADD COLUMN remote_reconcile_reason TEXT;
`;

/** v15 (additive): structured message parts (design L10); `text` stays the rendered model input, parts are what the timeline shows. */
export const MESSAGE_PARTS_V15_SCHEMA = `
ALTER TABLE agent_messages ADD COLUMN parts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(parts_json));
`;

/**
 * v16 (rebuild): grants gain source 'handoff' (a callee passing a revision it can read up to its caller, design L8). SQLite
 * cannot alter a CHECK, so the table is created anew, copied, swapped; the index is recreated because it dies with the old table.
 */
export const HANDOFF_V16_SCHEMA = `
CREATE TABLE agent_artifact_grants_v16 (
  revision_id TEXT NOT NULL REFERENCES agent_artifacts(revision_id), grantee_request_id TEXT NOT NULL,
  permission TEXT NOT NULL CHECK(permission='read'), source TEXT NOT NULL CHECK(source IN ('producer','call_input','call_result','manual','handoff')),
  call_id TEXT, granted_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY(revision_id, grantee_request_id)
);
INSERT INTO agent_artifact_grants_v16 SELECT revision_id,grantee_request_id,permission,source,call_id,granted_at,revoked_at FROM agent_artifact_grants;
DROP TABLE agent_artifact_grants;
ALTER TABLE agent_artifact_grants_v16 RENAME TO agent_artifact_grants;
CREATE INDEX agent_artifact_grants_grantee ON agent_artifact_grants(grantee_request_id);
`;

/**
 * Direct replies (`reply: "direct"`, design 2026-11-12 addendum): one row per call whose callee answers the user in its own voice, created on first use
 * like `personal_wakes`. `published_at` is claimed exactly once (an UPDATE guarded by `IS NULL`), so a replayed or repeated read of a settled call can never
 * show the answer twice; the shown text is the call's stored `result_text`.
 */
export const AGENT_CALL_REPLIES_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_call_replies (
  call_id TEXT PRIMARY KEY NOT NULL REFERENCES agent_calls(call_id),
  user_id TEXT NOT NULL, parent_request_id TEXT NOT NULL, name TEXT NOT NULL,
  remote INTEGER CHECK(remote IS NULL OR remote IN (0,1)), created_at INTEGER NOT NULL, published_at INTEGER
);
CREATE INDEX IF NOT EXISTS agent_call_replies_parent ON agent_call_replies(user_id, parent_request_id, published_at);
`;
/** A direct reply as it is shown: the callee, whether it is a remote (A2A / Qoder) Agent, its full answer and when it was published. */
export interface PeerReplyRecord { callId: string; targetOwnerAccountId: string; targetAgentId: string; name: string; remote: boolean; text: string; at: number }

/**
 * A detached call (design 2026-11-12 §8) is marked by this first element of its `path_json`; the schema has no column for it and gains none.
 * Descendants inherit their parent's path, so everything below a detached call carries the marker and can itself never be detached.
 * It cannot collide with an agent key (`owner/agent`).
 */
export const DETACHED_PATH_MARKER = "~detached";

export type PersonalCollaborationErrorCode = "invalid_input" | "not_found" | "conflict" | "terminal";
export class PersonalCollaborationError extends Error {
  constructor(readonly code: PersonalCollaborationErrorCode) { super(code); this.name = "PersonalCollaborationError"; }
}
const fail = (code: PersonalCollaborationErrorCode): never => { throw new PersonalCollaborationError(code); };

export interface AgentCallRecord {
  callId: string; chainId: string; userId: string; parentRequestId: string; parentToolCallId: string;
  childKind: "personal" | "a2a"; childRequestId: string | null; remoteTaskId: string | null; remoteContextId: string | null;
  callerOwnerAccountId: string; callerAgentId: string; targetOwnerAccountId: string; targetAgentId: string;
  depth: number; path: string[]; state: AgentCallState; reason: string | null; resultText: string | null; question: string | null;
  deadlineAt: number | null; createdAt: number; updatedAt: number;
  /** Submitted with `detached: true` (see DETACHED_PATH_MARKER). */
  detached: boolean;
  /** Remote artifacts this call saw but did not import (v13); never backed by a store revision. */
  externalRefs: ExternalArtifactRef[];
  /** Where the remote Agent card lives and how to authenticate (v14); null before the target was recorded. */
  remoteCardUrl: string | null; remoteAuth: "none" | "bearer" | null;
  /** Last startup reconciliation (v14): when it ran and, when it could not reach the remote, why. */
  remoteReconciledAt: number | null; remoteReconcileReason: string | null;
}
export interface ChatAgentExchange {
  id: string;
  peerOwner: string;
  peerId: string;
  direction: "outgoing" | "incoming";
  conversationId: string | null;
  firstAt: number;
  lastAt: number;
  count: number;
  state: AgentCallState;
  /** Incoming only: what the Agent was asked, what it answered or asked back, and its own run. Null for an outgoing call. */
  request: string | null;
  result: string | null;
  question: string | null;
  childRunId: string | null;
}
export interface ExternalArtifactRef { id: string; name: string; mediaType: string; sizeBytes: number; url?: string }
export const EXTERNAL_REFS_MAX = 64;
export type MessagePart =
  | { kind: "text"; text: string }
  | { kind: "data"; data: Record<string, unknown> }
  | { kind: "artifact_ref"; revision_id: string; artifact_id?: string | undefined; name?: string | undefined; artifact_kind?: "text" | "json" | "file" | undefined; external_reference?: true | undefined; url?: string | undefined };
export const MESSAGE_PARTS_MAX = 64;
const PARTS_JSON_MAX = 1024 * 1024;
/** Settled local calls of one target in a window (see `targetOutcomes`). */
export interface TargetOutcomes { ownerAccountId: string; agentId: string; completed: number; failed: number; medianMs: number | null; lastActiveAt: number }
export type AgentMessageDirection = "to_child" | "from_child";
export type AgentMessagePurpose = "request" | "question" | "reply" | "result" | "rework" | "cancel";
export interface AgentMessageRecord {
  messageId: string; callId: string; userId: string; protocolMessageId: string | null; direction: AgentMessageDirection;
  purpose: AgentMessagePurpose; replyToMessageId: string | null; text: string; parts: MessagePart[]; seq: number; createdAt: number;
}
export type AgentWaiterState = "pending" | "consumed" | "expired" | "invalidated";
export interface AgentWaiterRecord {
  waiterId: string; callId: string; parentRequestId: string; parentRunRound: number; toolCallId: string; deadlineAt: number;
  state: AgentWaiterState; createdAt: number; updatedAt: number;
}

interface CallRow {
  call_id: string; chain_id: string; user_id: string; parent_request_id: string; parent_tool_call_id: string; child_kind: "personal" | "a2a";
  child_request_id: string | null; remote_task_id: string | null; remote_context_id: string | null;
  caller_owner_account_id: string; caller_agent_id: string; target_owner_account_id: string; target_agent_id: string;
  depth: number; path_json: string; state: AgentCallState; reason: string | null; result_text: string | null; question: string | null;
  deadline_at: number; created_at: number; updated_at: number; external_refs_json?: string;
  remote_card_url?: string | null; remote_auth?: "none" | "bearer" | null; remote_reconciled_at?: number | null; remote_reconcile_reason?: string | null;
}
interface MessageRow {
  message_id: string; call_id: string; user_id: string; protocol_message_id: string | null; direction: AgentMessageDirection;
  purpose: AgentMessagePurpose; reply_to_message_id: string | null; text: string; seq: number; created_at: number; parts_json?: string;
}
interface WaiterRow {
  waiter_id: string; call_id: string; parent_request_id: string; parent_run_round: number; tool_call_id: string; deadline_at: number;
  state: AgentWaiterState; created_at: number; updated_at: number;
}
const callRecord = (r: CallRow): AgentCallRecord => ({
  callId: r.call_id, chainId: r.chain_id, userId: r.user_id, parentRequestId: r.parent_request_id, parentToolCallId: r.parent_tool_call_id,
  childKind: r.child_kind, childRequestId: r.child_request_id, remoteTaskId: r.remote_task_id, remoteContextId: r.remote_context_id,
  callerOwnerAccountId: r.caller_owner_account_id, callerAgentId: r.caller_agent_id, targetOwnerAccountId: r.target_owner_account_id,
  targetAgentId: r.target_agent_id, depth: r.depth, path: JSON.parse(r.path_json) as string[], state: r.state, reason: r.reason,
  resultText: r.result_text, question: r.question, deadlineAt: r.deadline_at === 0 ? null : r.deadline_at, createdAt: r.created_at, updatedAt: r.updated_at,
  detached: (JSON.parse(r.path_json) as string[])[0] === DETACHED_PATH_MARKER,
  externalRefs: parseRefs(r.external_refs_json),
  remoteCardUrl: r.remote_card_url ?? null, remoteAuth: r.remote_auth ?? null,
  remoteReconciledAt: r.remote_reconciled_at ?? null, remoteReconcileReason: r.remote_reconcile_reason ?? null,
});
function parseRefs(raw: string | undefined): ExternalArtifactRef[] {
  try { const parsed: unknown = JSON.parse(raw ?? "[]"); return Array.isArray(parsed) ? parsed as ExternalArtifactRef[] : []; } catch { return []; }
}
/** Rows from before v15 have no parts; they read back as their text so every message always has at least one part. */
function parseParts(raw: string | undefined, fallbackText: string): MessagePart[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(parsed) && parsed.length > 0) return parsed as MessagePart[];
  } catch { /* fall through to the text part */ }
  return [{ kind: "text", text: fallbackText }];
}
function checkParts(parts: MessagePart[]): MessagePart[] {
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MESSAGE_PARTS_MAX) return fail("invalid_input");
  const clean = parts.map((part): MessagePart => {
    if (part === null || typeof part !== "object") return fail("invalid_input");
    if (part.kind === "text") return { kind: "text", text: body(part.text, AGENT_CALL_LIMITS.resultMaxChars) };
    if (part.kind === "data") {
      if (typeof part.data !== "object" || part.data === null || Array.isArray(part.data)) return fail("invalid_input");
      return { kind: "data", data: part.data };
    }
    if (part.kind === "artifact_ref") {
      const revisionId = text(part.revision_id, 128);
      const out: MessagePart = { kind: "artifact_ref", revision_id: revisionId };
      if (part.artifact_id !== undefined) out.artifact_id = text(part.artifact_id, 128);
      if (part.name !== undefined) out.name = text(part.name, 400);
      if (part.artifact_kind !== undefined) {
        if (part.artifact_kind !== "text" && part.artifact_kind !== "json" && part.artifact_kind !== "file") return fail("invalid_input");
        out.artifact_kind = part.artifact_kind;
      }
      if (part.external_reference !== undefined) {
        if (part.external_reference !== true) return fail("invalid_input");
        out.external_reference = true;
      }
      if (part.url !== undefined) out.url = text(part.url, 2_048);
      return out;
    }
    return fail("invalid_input");
  });
  if (JSON.stringify(clean).length > PARTS_JSON_MAX) return fail("invalid_input");
  return clean;
}
const messageRecord = (r: MessageRow): AgentMessageRecord => ({
  messageId: r.message_id, callId: r.call_id, userId: r.user_id, protocolMessageId: r.protocol_message_id, direction: r.direction,
  purpose: r.purpose, replyToMessageId: r.reply_to_message_id, text: r.text, parts: parseParts(r.parts_json, r.text), seq: r.seq, createdAt: r.created_at,
});
const waiterRecord = (r: WaiterRow): AgentWaiterRecord => ({
  waiterId: r.waiter_id, callId: r.call_id, parentRequestId: r.parent_request_id, parentRunRound: r.parent_run_round, toolCallId: r.tool_call_id,
  deadlineAt: r.deadline_at, state: r.state, createdAt: r.created_at, updatedAt: r.updated_at,
});

const text = (value: unknown, max = 512): string => {
  if (typeof value !== "string" || value === "" || value.length > max || !value.isWellFormed()) return fail("invalid_input");
  return value;
};
const int = (value: unknown, min = 0): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) return fail("invalid_input");
  return value;
};
const body = (value: unknown, max: number): string => {
  if (typeof value !== "string" || !value.isWellFormed()) return fail("invalid_input");
  return value.length > max ? value.slice(0, max) : value;
};
const MESSAGE_PURPOSES: readonly string[] = ["request", "question", "reply", "result", "rework", "cancel"];

export class PersonalCollaborationStore {
  readonly #db: Database;
  constructor(db: Database) { this.#db = db; }

  #byId(callId: string): CallRow | null {
    return this.#db.query<CallRow, [string]>("SELECT * FROM agent_calls WHERE call_id=?").get(callId);
  }
  #repliesReady = false;
  #ensureReplies(): void {
    if (this.#repliesReady) return;
    this.#db.exec(AGENT_CALL_REPLIES_SCHEMA);
    this.#repliesReady = true;
  }
  #repliesExist(): boolean {
    if (this.#repliesReady) return true;
    return (this.#repliesReady = this.#db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_call_replies'").get() !== null);
  }

  /** Records, once, that this call's callee answers the user itself. `name` is the callee's display name at call time. */
  markDirectReply(callId: string, name: string, now: number): void {
    const at = int(now), label = body(name, 400);
    this.#ensureReplies();
    this.#db.transaction(() => {
      const row = this.#required(callId);
      this.#db.query("INSERT OR IGNORE INTO agent_call_replies(call_id,user_id,parent_request_id,name,remote,created_at,published_at) VALUES(?,?,?,?,NULL,?,NULL)")
        .run(row.call_id, row.user_id, row.parent_request_id, label === "" ? row.target_agent_id : label, at);
    }).immediate();
  }
  /** Whether the call is a direct one and, if so, whether its answer was already published. Null: an ordinary (private) call. */
  directReplyOf(callId: string): { published: boolean } | null {
    if (!this.#repliesExist()) return null;
    const row = this.#db.query<{ published_at: number | null }, [string]>("SELECT published_at FROM agent_call_replies WHERE call_id=?").get(text(callId));
    return row === null ? null : { published: row.published_at !== null };
  }
  /** Takes the one publication of a settled direct call: the reply to show, or null when the call is not direct, not completed, has no answer or was already published. */
  claimPeerReply(callId: string, remote: boolean, now: number): PeerReplyRecord | null {
    const at = int(now);
    if (!this.#repliesExist()) return null;
    return this.#db.transaction(() => {
      const row = this.#byId(text(callId));
      if (row === null || row.state !== "completed" || row.result_text === null || row.result_text.trim() === "") return null;
      const claimed = this.#db.query("UPDATE agent_call_replies SET published_at=?,remote=? WHERE call_id=? AND published_at IS NULL").run(at, remote ? 1 : 0, row.call_id);
      if (claimed.changes !== 1) return null;
      const name = this.#db.query<{ name: string }, [string]>("SELECT name FROM agent_call_replies WHERE call_id=?").get(row.call_id)!.name;
      return { callId: row.call_id, targetOwnerAccountId: row.target_owner_account_id, targetAgentId: row.target_agent_id, name, remote, text: row.result_text, at };
    }).immediate();
  }
  /** Gives the publication back (the event could not be written), so the next read of the call tries again. */
  releasePeerReply(callId: string): void {
    if (this.#repliesExist()) this.#db.query("UPDATE agent_call_replies SET published_at=NULL WHERE call_id=?").run(text(callId));
  }
  /** What a run showed to the user in its callees' voice, in publication order. */
  peerRepliesOf(userId: string, parentRequestId: string): PeerReplyRecord[] {
    if (!this.#repliesExist()) return [];
    return this.#db.query<{ call_id: string; o: string; a: string; name: string; remote: number | null; result_text: string | null; published_at: number }, [string, string]>(
      `SELECT r.call_id, c.target_owner_account_id AS o, c.target_agent_id AS a, r.name, r.remote, c.result_text, r.published_at
       FROM agent_call_replies r JOIN agent_calls c ON c.call_id=r.call_id WHERE r.user_id=? AND r.parent_request_id=? AND r.published_at IS NOT NULL
       ORDER BY r.published_at, r.call_id`).all(text(userId), text(parentRequestId))
      .flatMap(row => row.result_text === null ? [] : [{ callId: row.call_id, targetOwnerAccountId: row.o, targetAgentId: row.a, name: row.name, remote: row.remote === 1, text: row.result_text, at: row.published_at }]);
  }

  #required(callId: string): CallRow { return this.#byId(text(callId)) ?? fail("not_found"); }

  createCall(input: {
    userId: string; parentRequestId: string; parentToolCallId: string; callerOwnerAccountId: string; callerAgentId: string;
    target: { ownerAccountId: string; agentId: string }; chainId: string; depth: number; path: string[]; deadlineAt: number | null; now: number;
    childKind?: "personal" | "a2a";
  }): { record: AgentCallRecord; created: boolean } {
    const userId = text(input.userId), parentRequestId = text(input.parentRequestId), parentToolCallId = text(input.parentToolCallId);
    const callerOwner = text(input.callerOwnerAccountId), callerAgent = text(input.callerAgentId);
    const targetOwner = text(input.target?.ownerAccountId), targetAgent = text(input.target?.agentId), chainId = text(input.chainId);
    // Keep the existing NOT NULL integer schema: zero encodes an unlimited chain.
    const depth = int(input.depth, 1), deadlineAt = input.deadlineAt === null ? 0 : int(input.deadlineAt, 1), now = int(input.now);
    if (depth > 16 || !Array.isArray(input.path) || input.path.length > 17) return fail("invalid_input");
    const path = input.path.map(entry => text(entry, 400));
    const childKind = input.childKind ?? "personal";
    if (childKind !== "personal" && childKind !== "a2a") return fail("invalid_input");
    return this.#db.transaction(() => {
      const existing = this.#db.query<CallRow, [string, string, string]>(
        "SELECT * FROM agent_calls WHERE user_id=? AND parent_request_id=? AND parent_tool_call_id=?").get(userId, parentRequestId, parentToolCallId);
      if (existing !== null) {
        if (existing.target_owner_account_id !== targetOwner || existing.target_agent_id !== targetAgent) return fail("conflict");
        return { record: callRecord(existing), created: false };
      }
      // The unique key spans users' request ids; a hit under another user must not leak, so it is a plain conflict.
      if (this.#db.query("SELECT 1 FROM agent_calls WHERE parent_request_id=? AND parent_tool_call_id=?").get(parentRequestId, parentToolCallId)) return fail("conflict");
      const callId = randomUUID();
      this.#db.query(`INSERT INTO agent_calls(call_id,chain_id,user_id,parent_request_id,parent_tool_call_id,child_kind,child_request_id,remote_task_id,remote_context_id,
        caller_owner_account_id,caller_agent_id,target_owner_account_id,target_agent_id,depth,path_json,state,reason,result_text,question,deadline_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,NULL,NULL,NULL,?,?,?,?,?,?,'submitted',NULL,NULL,NULL,?,?,?)`)
        .run(callId, chainId, userId, parentRequestId, parentToolCallId, childKind, callerOwner, callerAgent, targetOwner, targetAgent, depth, JSON.stringify(path), deadlineAt, now, now);
      return { record: callRecord(this.#byId(callId)!), created: true };
    }).immediate();
  }

  /** The child request is bound exactly once; a retry with the same id is also a conflict so dispatch races are visible. */
  bindChild(callId: string, childRequestId: string, now: number): AgentCallRecord {
    const child = text(childRequestId), at = int(now);
    return this.#db.transaction(() => {
      const row = this.#required(callId);
      if (row.child_request_id !== null) return fail("conflict");
      this.#db.query("UPDATE agent_calls SET child_request_id=?,updated_at=? WHERE call_id=?").run(child, at, row.call_id);
      return callRecord(this.#byId(row.call_id)!);
    }).immediate();
  }
  bindRemote(callId: string, remote: { taskId: string; contextId: string }, now: number): AgentCallRecord {
    const taskId = text(remote?.taskId), contextId = text(remote?.contextId), at = int(now);
    return this.#db.transaction(() => {
      const row = this.#required(callId);
      if (row.remote_task_id !== null) return fail("conflict");
      this.#db.query("UPDATE agent_calls SET child_kind='a2a',remote_task_id=?,remote_context_id=?,updated_at=? WHERE call_id=?").run(taskId, contextId, at, row.call_id);
      return callRecord(this.#byId(row.call_id)!);
    }).immediate();
  }

  /** Written at creation of an a2a call, before anything is sent, so a restarted parent knows where the call went. Only once. */
  recordRemoteTarget(callId: string, target: { cardUrl: string; auth: "none" | "bearer" }, now: number): AgentCallRecord {
    const cardUrl = text(target?.cardUrl, 2_048), at = int(now);
    if (target.auth !== "none" && target.auth !== "bearer") return fail("invalid_input");
    return this.#db.transaction(() => {
      const row = this.#required(callId);
      if (row.child_kind !== "a2a" || row.remote_card_url != null) return fail("conflict");
      this.#db.query("UPDATE agent_calls SET remote_card_url=?,remote_auth=?,updated_at=? WHERE call_id=?").run(cardUrl, target.auth, at, row.call_id);
      return callRecord(this.#byId(row.call_id)!);
    }).immediate();
  }
  /** Marks that startup reconciliation looked at the call; `reason` is set only when the remote could not be reached. Does not touch the call state. */
  markRemoteReconciled(callId: string, reason: string | null, now: number): void {
    const why = reason === null ? null : text(reason, 64), at = int(now);
    this.#db.query("UPDATE agent_calls SET remote_reconciled_at=?,remote_reconcile_reason=? WHERE call_id=?").run(at, why, text(callId));
  }
  /** Internal lookup without user scoping (adapter rebuild and reconciliation); never expose its result to a caller of another user. */
  getById(callId: string): AgentCallRecord | null {
    const row = this.#byId(text(callId));
    return row === null ? null : callRecord(row);
  }
  /** Calls of a remote Agent that were not settled before the previous process ended and have a remote task to ask about. */
  listOpenRemote(): AgentCallRecord[] {
    return this.#db.query<CallRow, []>(`SELECT * FROM agent_calls WHERE child_kind='a2a' AND remote_task_id IS NOT NULL
      AND state IN ('submitted','running','input_required','auth_required') ORDER BY created_at,call_id`).all().map(callRecord);
  }

  /** Records a remote artifact that was not imported; one entry per id, newest kept, bounded. */
  addExternalRef(callId: string, ref: ExternalArtifactRef): void {
    this.#db.transaction(() => {
      const row = this.#required(callId);
      const refs = parseRefs(row.external_refs_json).filter(existing => existing.id !== ref.id);
      refs.push(ref);
      this.#db.query("UPDATE agent_calls SET external_refs_json=? WHERE call_id=?").run(JSON.stringify(refs.slice(-EXTERNAL_REFS_MAX)), row.call_id);
    }).immediate();
  }

  transition(callId: string, state: AgentCallState, patch: { reason?: string; resultText?: string; question?: string; now: number }): AgentCallRecord {
    if (!(AGENT_CALL_STATES as readonly string[]).includes(state)) return fail("invalid_input");
    const now = int(patch?.now);
    const reason = patch.reason === undefined ? null : text(patch.reason, 400);
    const resultText = patch.resultText === undefined ? null : body(patch.resultText, AGENT_CALL_LIMITS.resultMaxChars);
    const question = state === "input_required" && patch.question !== undefined ? body(patch.question, AGENT_QUESTION_MAX) : null;
    return this.#db.transaction(() => {
      const row = this.#required(callId);
      if (isTerminalCallState(row.state)) return fail("terminal");
      // A question lives only while input is required; result text and reason keep the last committed value unless replaced.
      this.#db.query("UPDATE agent_calls SET state=?,reason=?,result_text=COALESCE(?,result_text),question=?,updated_at=? WHERE call_id=?")
        .run(state, reason, resultText, question, now, row.call_id);
      return callRecord(this.#byId(row.call_id)!);
    }).immediate();
  }

  get(userId: string, callId: string): AgentCallRecord | null {
    const row = this.#db.query<CallRow, [string, string]>("SELECT * FROM agent_calls WHERE call_id=? AND user_id=?").get(callId, userId);
    return row === null ? null : callRecord(row);
  }
  listByParent(userId: string, parentRequestId: string): AgentCallRecord[] {
    return this.#db.query<CallRow, [string, string]>("SELECT * FROM agent_calls WHERE user_id=? AND parent_request_id=? ORDER BY created_at,call_id")
      .all(userId, parentRequestId).map(callRecord);
  }
  /** The calls a user's own top-level tasks made (depth 1), newest first. */
  recentTopLevelCalls(userId: string, limit: number): AgentCallRecord[] {
    return this.#db.query<CallRow, [string, number]>("SELECT * FROM agent_calls WHERE user_id=? AND depth=1 ORDER BY created_at DESC,call_id LIMIT ?")
      .all(text(userId), Math.min(Math.max(int(limit, 1), 1), 500)).map(callRecord);
  }
  findByChild(childRequestId: string): AgentCallRecord | null {
    const row = this.#db.query<CallRow, [string]>("SELECT * FROM agent_calls WHERE child_request_id=?").get(childRequestId);
    return row === null ? null : callRecord(row);
  }
  /**
   * Settled outcomes of local calls per target: the calls that ended `completed` or `failed` with their last update (the terminal
   * transition, after which a row never changes) at or after `since`. `medianMs` is the median of `updated_at - created_at` over the
   * completed ones (the mean of the two middle values for an even count). There is no index on the target columns, so each call is
   * one scan of this table, which retention keeps small; targets are batched so a directory listing costs one scan per 200 targets.
   */
  targetOutcomes(targets: ReadonlyArray<{ ownerAccountId: string; agentId: string }>, since: number): TargetOutcomes[] {
    const from = int(since);
    const out: TargetOutcomes[] = [];
    for (let at = 0; at < targets.length; at += 200) {
      const chunk = targets.slice(at, at + 200);
      const pairs = chunk.map(() => "(?,?)").join(",");
      const args: Array<string | number> = [from, ...chunk.flatMap(target => [text(target.ownerAccountId), text(target.agentId)])];
      const counts = this.#db.query<{ o: string; a: string; completed: number; failed: number; last: number }, Array<string | number>>(
        `SELECT target_owner_account_id AS o, target_agent_id AS a, SUM(state='completed') AS completed, SUM(state='failed') AS failed, MAX(updated_at) AS last
         FROM agent_calls WHERE child_kind='personal' AND state IN ('completed','failed') AND updated_at>=?
         AND (target_owner_account_id,target_agent_id) IN (VALUES ${pairs}) GROUP BY o,a`).all(...args);
      const medians = new Map(this.#db.query<{ o: string; a: string; median: number }, Array<string | number>>(
        `SELECT o, a, AVG(d) AS median FROM (
           SELECT o, a, d, ROW_NUMBER() OVER (PARTITION BY o,a ORDER BY d,call_id) AS rn, COUNT(*) OVER (PARTITION BY o,a) AS n FROM (
             SELECT target_owner_account_id AS o, target_agent_id AS a, call_id, MAX(updated_at-created_at,0) AS d
             FROM agent_calls WHERE child_kind='personal' AND state='completed' AND updated_at>=?
             AND (target_owner_account_id,target_agent_id) IN (VALUES ${pairs})))
         WHERE rn IN ((n+1)/2,(n+2)/2) GROUP BY o,a`).all(...args).map(row => [`${row.o}\u0000${row.a}`, row.median] as const));
      for (const row of counts) out.push({ ownerAccountId: row.o, agentId: row.a, completed: row.completed, failed: row.failed, lastActiveAt: row.last, medianMs: medians.get(`${row.o}\u0000${row.a}`) ?? null });
    }
    return out;
  }
  /** Newest calls that went to a local target, whatever their state, for the target owner's own view; a full scan like `targetOutcomes`. */
  recentCallsTo(target: { ownerAccountId: string; agentId: string }, limit: number): AgentCallRecord[] {
    const n = Math.min(Math.max(int(limit, 1), 1), 100);
    return this.#db.query<CallRow, [string, string, number]>(`SELECT * FROM agent_calls WHERE child_kind='personal' AND target_owner_account_id=? AND target_agent_id=?
      ORDER BY created_at DESC,call_id LIMIT ?`).all(text(target.ownerAccountId), text(target.agentId), n).map(callRecord);
  }
  /**
   * The calls of one of the owner's Agents, from the owner's own Agent API chats. Other accounts' calls and other channels never enter it.
   * The asked Agent has no turn of its own in its chat, so an incoming call carries what was asked and answered; the asking Agent's turn already shows both.
   */
  chatAgentExchanges(ownerId: string, agentId: string, limit: number): ChatAgentExchange[] {
    const outgoing = "(c.caller_owner_account_id = ?1 AND c.caller_agent_id = ?2)";
    return this.#db.query<ChatAgentExchange, [string, string, string, number]>(
      `SELECT c.call_id AS id,
        CASE WHEN ${outgoing} THEN c.target_owner_account_id ELSE c.caller_owner_account_id END AS peerOwner,
        CASE WHEN ${outgoing} THEN c.target_agent_id ELSE c.caller_agent_id END AS peerId,
        CASE WHEN ${outgoing} THEN 'outgoing' ELSE 'incoming' END AS direction,
        CASE WHEN ${outgoing} AND c.depth = 1 THEN substr(json_extract(r.source_json,'$.conversationId'), 5) END AS conversationId,
        MIN(m.created_at) AS firstAt, MAX(m.created_at) AS lastAt, COUNT(*) AS count, c.state,
        CASE WHEN ${outgoing} THEN NULL ELSE (SELECT q.text FROM agent_messages q WHERE q.call_id = c.call_id AND q.purpose = 'request' ORDER BY q.seq LIMIT 1) END AS request,
        CASE WHEN ${outgoing} THEN NULL ELSE c.result_text END AS result,
        CASE WHEN ${outgoing} THEN NULL ELSE c.question END AS question,
        CASE WHEN ${outgoing} THEN NULL ELSE c.child_request_id END AS childRunId
        FROM agent_calls c
        JOIN personal_requests r ON r.request_id = c.chain_id AND r.user_id = c.user_id
        JOIN agent_messages m ON m.call_id = c.call_id AND m.user_id = c.user_id AND m.purpose <> 'cancel'
        WHERE c.user_id = ?1 AND (
          ${outgoing} OR (c.child_kind = 'personal' AND c.target_owner_account_id = ?1 AND c.target_agent_id = ?2)
        )
        AND json_extract(r.source_json,'$.provider') = 'mcp'
        AND json_extract(r.source_json,'$.connectionScope') = ?3
        AND json_extract(r.source_json,'$.conversationId') LIKE 'api:%'
        GROUP BY c.call_id
        HAVING SUM(m.purpose = 'request') > 0
           AND (c.child_request_id IS NOT NULL OR c.remote_task_id IS NOT NULL OR SUM(m.direction = 'from_child') > 0)
        ORDER BY lastAt DESC, c.call_id DESC LIMIT ?4`
    ).all(ownerId, agentId, `mcp:${ownerId}`, limit);
  }
  /** Detached calls of one user that are not terminal yet, oldest first; bounded because a conversation may hold only a few. */
  unsettledDetached(userId: string, limit = 200): AgentCallRecord[] {
    return this.#db.query<CallRow, [string, string, number]>(`SELECT * FROM agent_calls WHERE user_id=? AND json_extract(path_json,'$[0]')=? AND state NOT IN (${TERMINAL_SQL})
      ORDER BY created_at,call_id LIMIT ?`).all(text(userId), DETACHED_PATH_MARKER, Math.min(Math.max(int(limit, 1), 1), 500)).map(callRecord);
  }
  /** Detached calls of one user whose last change is at or after `since`, newest first (the window in which a follow-up may still be owed). */
  recentDetached(userId: string, since: number, limit = 100): AgentCallRecord[] {
    return this.#db.query<CallRow, [string, string, number, number]>(`SELECT * FROM agent_calls WHERE user_id=? AND json_extract(path_json,'$[0]')=? AND updated_at>=?
      ORDER BY updated_at DESC,call_id LIMIT ?`).all(text(userId), DETACHED_PATH_MARKER, int(since), Math.min(Math.max(int(limit, 1), 1), 500)).map(callRecord);
  }
  /** Not-terminal detached calls of every user (startup reconciliation only). */
  unsettledDetachedAll(limit = 500): AgentCallRecord[] {
    return this.#db.query<CallRow, [string, number]>(`SELECT * FROM agent_calls WHERE json_extract(path_json,'$[0]')=? AND state NOT IN (${TERMINAL_SQL}) ORDER BY created_at,call_id LIMIT ?`)
      .all(DETACHED_PATH_MARKER, Math.min(Math.max(int(limit, 1), 1), 1_000)).map(callRecord);
  }
  /** Detached calls of every user that changed at or after `since` (startup reconciliation only). */
  recentDetachedAll(since: number, limit = 500): AgentCallRecord[] {
    return this.#db.query<CallRow, [string, number, number]>(`SELECT * FROM agent_calls WHERE json_extract(path_json,'$[0]')=? AND updated_at>=? ORDER BY updated_at DESC,call_id LIMIT ?`)
      .all(DETACHED_PATH_MARKER, int(since), Math.min(Math.max(int(limit, 1), 1), 1_000)).map(callRecord);
  }
  /** Every detached call of one chain (a chain holds at most 12 calls). */
  detachedInChain(chainId: string): AgentCallRecord[] {
    return this.#db.query<CallRow, [string, string]>("SELECT * FROM agent_calls WHERE chain_id=? AND json_extract(path_json,'$[0]')=? ORDER BY created_at,call_id")
      .all(text(chainId), DETACHED_PATH_MARKER).map(callRecord);
  }
  /** Calls in the chain plus the root task, which has no call row. */
  chainSize(chainId: string): number {
    return this.#db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM agent_calls WHERE chain_id=?").get(chainId)!.n + 1;
  }
  childCount(parentRequestId: string): number {
    return this.#db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM agent_calls WHERE parent_request_id=?").get(parentRequestId)!.n;
  }
  activeChildren(parentRequestId: string): AgentCallRecord[] {
    return this.#db.query<CallRow, [string]>(`SELECT * FROM agent_calls WHERE parent_request_id=? AND state NOT IN (${TERMINAL_SQL}) ORDER BY created_at,call_id`)
      .all(parentRequestId).map(callRecord);
  }

  appendMessage(input: {
    callId: string; userId: string; direction: AgentMessageDirection; purpose: AgentMessagePurpose; text: string;
    protocolMessageId?: string; replyToMessageId?: string; now: number; parts?: MessagePart[];
  }): AgentMessageRecord {
    if (input.direction !== "to_child" && input.direction !== "from_child") return fail("invalid_input");
    if (!MESSAGE_PURPOSES.includes(input.purpose)) return fail("invalid_input");
    const userId = text(input.userId), now = int(input.now);
    const content = body(input.text, AGENT_CALL_LIMITS.resultMaxChars);
    if (content === "") return fail("invalid_input");
    const parts = checkParts(input.parts ?? [{ kind: "text", text: content }]);
    const protocolId = input.protocolMessageId === undefined ? null : text(input.protocolMessageId);
    const replyTo = input.replyToMessageId === undefined ? null : text(input.replyToMessageId);
    return this.#db.transaction(() => {
      const call = this.#required(input.callId);
      if (call.user_id !== userId) return fail("not_found");
      const seq = this.#db.query<{ n: number }, [string]>("SELECT COALESCE(MAX(seq),0)+1 AS n FROM agent_messages WHERE call_id=?").get(call.call_id)!.n;
      const messageId = randomUUID();
      this.#db.query(`INSERT INTO agent_messages(message_id,call_id,user_id,protocol_message_id,direction,purpose,reply_to_message_id,text,seq,created_at,parts_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(messageId, call.call_id, userId, protocolId, input.direction, input.purpose, replyTo, content, seq, now, JSON.stringify(parts));
      return messageRecord(this.#db.query<MessageRow, [string]>("SELECT * FROM agent_messages WHERE message_id=?").get(messageId)!);
    }).immediate();
  }
  /** Compare a retry to the durable, normalized request before reusing an existing child. */
  matchesInitialRequest(userId: string, callId: string, parts: MessagePart[]): boolean {
    const [original] = this.listMessages(userId, callId, 1);
    return original?.purpose === "request" && original.direction === "to_child" && isDeepStrictEqual(original.parts, checkParts(parts));
  }

  listMessages(userId: string, callId: string, limit: number): AgentMessageRecord[] {
    const n = Math.min(Math.max(int(limit, 1), 1), 500);
    return this.#db.query<MessageRow, [string, string, number]>("SELECT * FROM agent_messages WHERE call_id=? AND user_id=? ORDER BY seq LIMIT ?")
      .all(callId, userId, n).map(messageRecord);
  }

  createWaiter(input: { callId: string; parentRequestId: string; parentRunRound: number; toolCallId: string; deadlineAt: number; now: number }): AgentWaiterRecord {
    const parent = text(input.parentRequestId), round = int(input.parentRunRound), tool = text(input.toolCallId), deadline = int(input.deadlineAt), now = int(input.now);
    return this.#db.transaction(() => {
      const call = this.#required(input.callId);
      const waiterId = randomUUID();
      this.#db.query(`INSERT INTO agent_waiters(waiter_id,call_id,parent_request_id,parent_run_round,tool_call_id,deadline_at,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'pending',?,?)`).run(waiterId, call.call_id, parent, round, tool, deadline, now, now);
      return waiterRecord(this.#db.query<WaiterRow, [string]>("SELECT * FROM agent_waiters WHERE waiter_id=?").get(waiterId)!);
    }).immediate();
  }
  /** True when this caller won the pending waiter; false if it was already consumed, expired or invalidated. */
  consumeWaiter(waiterId: string, now: number): boolean {
    return this.#db.query("UPDATE agent_waiters SET state='consumed',updated_at=? WHERE waiter_id=? AND state='pending'").run(int(now), text(waiterId)).changes === 1;
  }
  /** Marks pending waiters past their deadline; returns how many. */
  expireWaiters(now: number): number {
    return this.#db.query("UPDATE agent_waiters SET state='expired',updated_at=?1 WHERE state='pending' AND deadline_at<=?1").run(int(now)).changes;
  }
  /** The parent run ended or restarted: its waiters can never be resumed. */
  invalidateWaiters(parentRequestId: string, now: number): number {
    return this.#db.query("UPDATE agent_waiters SET state='invalidated',updated_at=? WHERE parent_request_id=? AND state='pending'").run(int(now), text(parentRequestId)).changes;
  }
  pendingWaiters(callId: string): AgentWaiterRecord[] {
    return this.#db.query<WaiterRow, [string]>("SELECT * FROM agent_waiters WHERE call_id=? AND state='pending' ORDER BY created_at,waiter_id").all(callId).map(waiterRecord);
  }

  /**
   * Deletes finished calls (with messages and waiters) idle for longer than the retention. A chain that still has any
   * non-terminal call is kept whole, since its live members may still need the finished ones' answers. Returns the number removed.
   */
  prune(now: number, retentionMs: number): number {
    const cutoff = int(now) - int(retentionMs);
    return this.#db.transaction(() => {
      const ids = this.#db.query<{ call_id: string }, [number]>(`SELECT call_id FROM agent_calls WHERE state IN (${TERMINAL_SQL}) AND updated_at<?
        AND chain_id NOT IN (SELECT chain_id FROM agent_calls WHERE state NOT IN (${TERMINAL_SQL}))`).all(cutoff).map(row => row.call_id);
      for (const id of ids) {
        this.#db.query("DELETE FROM agent_messages WHERE call_id=?").run(id);
        this.#db.query("DELETE FROM agent_waiters WHERE call_id=?").run(id);
        this.#db.query("UPDATE agent_artifacts SET call_id=NULL WHERE call_id=?").run(id);
        this.#db.query("DELETE FROM agent_calls WHERE call_id=?").run(id);
      }
      return ids.length;
    }).immediate();
  }
}
