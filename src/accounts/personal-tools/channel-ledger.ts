import { ANSWER_MESSAGE_CHARS, CARD_BODY_MAX_CHARS, continuationText, splitFirstPart, splitMarkdown } from "../../channels/delivery-limits.ts";
import { replyPathPolicy } from "../../presentation/public-path-policy.ts";
import { configureSqliteJournalMode } from "../../storage/sqlite-mode.ts";
import type { ScheduleOrigin } from "./schedule-conversation.ts";
import { taskImages } from "./task-images.ts";
import { taskFiles, taskFilesIdentity } from "./task-files.ts";
import type { RuntimeFileAttachment, RuntimeImageAttachment } from "../../intake/intake-model.ts";
/**
 * Platform-private ledger between `serve` (holds the channel connection) and the Console process (holds the personal
 * task service). Two OS processes of the same user write the same SQLite file, so every write is a BEGIN IMMEDIATE
 * transaction. `intake` carries what a sender said to which Agent; `outbox` carries what must be sent back.
 *
 * Message text ("body") is private: it is returned only to the claiming consumer and is cleared (set NULL) as soon as the
 * row is settled / sent / failed; the one exception is a row parked as `pending_binding` (sender not bound yet), which keeps
 * its text until `expires_at` and is then cleared. Every read-only view omits it. Nothing here assumes a single user: each row carries
 * the full sender identity and the account that hosts the connection. Admission policy lives in a later slice.
 */
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

export const CHANNEL_LEDGER_ERROR_CODES = ["INVALID_INPUT", "NOT_FOUND", "CONFLICT", "UNSAFE_STORAGE", "UNAVAILABLE"] as const;
export type ChannelLedgerErrorCode = (typeof CHANNEL_LEDGER_ERROR_CODES)[number];
export class ChannelLedgerError extends Error {
  readonly code: ChannelLedgerErrorCode;
  constructor(code: ChannelLedgerErrorCode) {
    super(`channel_ledger_${code.toLowerCase()}`);
    this.name = "ChannelLedgerError";
    this.code = code;
  }
}
function fail(code: ChannelLedgerErrorCode): never { throw new ChannelLedgerError(code); }

export const PLATFORM_OWNER_ACCOUNT_ID = "00000000-0000-4000-8000-000000000000";
export const CHANNEL_LEDGER_SCHEMA_VERSION = 24;
/** Largest card a delivery may carry (host-rendered approval items); the text body has its own bound. */
export const CHANNEL_CARD_MAX_BYTES = 64 * 1024;
/** Parked (unbound-sender) intake rows kept per exact identity; older ones expire at once. */
export const PARKED_PER_IDENTITY = 5;
export const CHANNEL_INTAKE_BODY_MAX_BYTES = 64 * 1024;
export const CHANNEL_OUTBOX_BODY_MAX_CHARS = 400_000;
/** A result longer than one channel message is stored as several rows; this bounds the whole of it. */
const CHANNEL_ANSWER_MAX_CHARS = 1_048_576;
/** Continuation rows of one split delivery are keyed `<dedupeKey>~<part>`, part 2 onwards. */
const CONTINUATION_KEY = /~\d+$/u;

export type ChannelProvider = "dingtalk" | "workbench";
export type ConversationKind = "direct" | "group";
export type SubjectKind = "staff" | "open" | "account";
export type IntakeState = "queued" | "claimed" | "settled";
export type IntakeOutcome = "task" | "reply" | "command" | "rejected" | "pending_binding";
export type DeliveryKind = "ack" | "status" | "question" | "approval_needed" | "account_needed" | "result" | "failure" | "notice";
export type DeliveryTargetKind = "conversation" | "direct" | "robot";
export type DeliveryAudience = "initiator" | "conversation" | "public";
export type DeliveryState = "queued" | "sending" | "sent" | "failed";

export interface CapabilitySource { accountId: string; pluginIds: string[]; bindingEpoch: number }
export const OPEN_DELEGATED_WINDOW_MS = 24 * 3_600_000;

export interface ChannelSender { clientId: string; corpId: string; subjectKind: SubjectKind; subjectId: string; displayName: string }
export interface LoopOrigin { loopId: string; generation: number; requestId: string }
export interface SubmitIntakeInput {
  loopOrigin?: LoopOrigin;
  scheduleOrigin?: ScheduleOrigin;
  provider: ChannelProvider;
  hostAccountId: string;
  connectionId: string;
  installationId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  messageId: string;
  sender: ChannelSender;
  agentOwnerId: string;
  agentId: string;
  agentRevision: number;
  text: string;
  images?: readonly RuntimeImageAttachment[];
  /** Inbound files stored by the host (DingTalk only); the path is host-side. */
  files?: readonly RuntimeFileAttachment[];
  /** The dispatcher's inbox row for this message and the one correlation id that joins intake, task, trace, outbox and telemetry (defaults to `inboxId`, else generated). First write wins. */
  inboxId?: string;
  correlationId?: string;
  /** Host-decided at ingress from the person's own words; never model output. First write wins on redelivery. */
  resultRobot?: { robotId: string; bindingId: string } | null;
  resultRobotNote?: ResultRobotNote | null;
  /** Stamped by the process that took the message: it had resolved `localExecution` as disabled at its own start. First write wins. */
  ingressIsolated?: boolean;
  /** Robot identity captured by the authenticated channel adapter at ingress. First write wins. */
  ingressRobotCode?: string;
  /**
   * Host-trusted Workbench share source (never model output). First write wins on redelivery: it is NOT part
   * of the idempotency identity, so a redelivered message with a different value keeps the stored original.
   */
  capabilitySource?: CapabilitySource | null;
}
export const RESULT_ROBOT_NOTES = ["robot_ambiguous", "robot_unknown"] as const;
export type ResultRobotNote = typeof RESULT_ROBOT_NOTES[number];
/** Everything except the message text. */
export interface IntakeView {
  loopOrigin?: LoopOrigin;
  scheduleOrigin?: ScheduleOrigin;
  intakeId: string;
  sourceKey: string;
  provider: ChannelProvider;
  connectionScope: string;
  hostAccountId: string;
  connectionId: string;
  installationId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  messageId: string;
  sender: ChannelSender;
  agentOwnerId: string;
  agentId: string;
  agentRevision: number;
  bodyDigest: string;
  state: IntakeState;
  claimOwner: string | null;
  claimedAt: number | null;
  outcome: IntakeOutcome | null;
  reason: string | null;
  userId: string | null;
  requestId: string | null;
  receivedAt: number;
  updatedAt: number;
  expiresAt: number | null;
  resultRobot: { robotId: string; bindingId: string } | null;
  resultRobotNote: ResultRobotNote | null;
  ingressIsolated: boolean;
  /** Inbound files of a claimed intake (host-side snapshots); absent on every other view. */
  files?: readonly RuntimeFileAttachment[];
  /** Legacy rows have no trusted bot snapshot and cannot receive proactive registration DMs. */
  ingressRobotCode?: string | null;
  /** Workbench share source captured at ingress; null for ordinary and DingTalk intakes. */
  capabilitySource: CapabilitySource | null;
  inboxId: string | null;
  /** One per inbound message; legacy rows (before v13) fall back to the intake id. */
  correlationId: string;
  /** The session scope the intake was routed into; null until the coordinator opens it. */
  scopeKey: string | null;
  /** v15: first time the intake was parked (never overwritten by a re-park); null if it was never parked. */
  parkedAt: number | null;
  /** `unregistered` or `unconnected:<provider>`; null if never parked. */
  parkReason: string | null;
  /** How many times a parked intake was claimed back for processing. */
  resumeCount: number;
}
export interface ClaimedIntake extends IntakeView { text: string; images?: readonly RuntimeImageAttachment[]; files?: readonly RuntimeFileAttachment[] }
export interface SettleIntakeInput { outcome: IntakeOutcome; reason?: string; userId?: string; requestId?: string; expiresAt?: number; parkReason?: ParkReason }

export interface EnqueueDeliveryInput {
  intakeId: string;
  requestId?: string;
  dedupeKey: string;
  kind: DeliveryKind;
  audience: DeliveryAudience;
  text: string;
  targetKind?: DeliveryTargetKind;
  hostAccountId?: string;
  connectionId?: string;
  conversationId?: string;
  conversationKind?: ConversationKind;
  recipient?: { subjectKind: SubjectKind; subjectId: string };
  robotId?: string;
  nextAttemptAt?: number;
  /** Host-rendered card (JSON object text) for a workbench conversation: status, approval or approval outcome. Cleared with the body. */
  cardJson?: string;
}
export interface DeliveryView {
  deliveryId: string;
  intakeId: string;
  requestId: string | null;
  seq: number;
  dedupeKey: string;
  kind: DeliveryKind;
  targetKind: DeliveryTargetKind;
  hostAccountId: string;
  connectionId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  recipient: { subjectKind: SubjectKind; subjectId: string } | null;
  robotId: string | null;
  audience: DeliveryAudience;
  bodyDigest: string;
  state: DeliveryState;
  claimOwner: string | null;
  claimedAt: number | null;
  attempts: number;
  nextAttemptAt: number;
  errorCode: string | null;
  createdAt: number;
  sentAt: number | null;
  /** The intake's correlation id; null on rows written before v13. */
  correlationId: string | null;
  /** Times a stale `sending` claim was released and the row queued again: the earlier send's outcome is unknown. */
  resentAfterUnknown: number;
}
export interface DeliveryAttemptInput { attempt: number; httpStatus?: number | null; dingtalkCode?: string | null; errorCode?: string | null; detail?: string | null }
export interface DeliveryAttemptView { deliveryId: string; attempt: number; at: number; httpStatus: number | null; dingtalkCode: string | null; errorCode: string | null; detail: string | null }
export interface ClaimedDelivery extends DeliveryView { text: string; cardJson?: string | null }
export type DeliveryResult =
  | { status: "sent" }
  | { status: "retry"; errorCode: string; nextAttemptAt: number; outcomeUnknown?: boolean }
  | { status: "failed"; errorCode: string; outcomeUnknown?: boolean };
export const DECISION_OUTCOMES = ["approved", "rejected", "expired", "refused"] as const;
export type DecisionOutcome = typeof DECISION_OUTCOMES[number];
export interface SubmitDecisionInput { requestId: string; approvalId: string; userId: string; conversationId: string; decision: "approve" | "reject"; expectedRevision: number }
export interface DecisionView extends SubmitDecisionInput {
  decisionId: string; state: "queued" | "claimed" | "settled"; claimOwner: string | null; claimedAt: number | null; outcome: DecisionOutcome | null; createdAt: number; updatedAt: number;
}
export interface EnsureStreamRecordInput {
  streamId: string;
  intakeId: string;
  targetKind: DeliveryTargetKind;
  hostAccountId: string;
  connectionId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  recipient?: { subjectKind: SubjectKind; subjectId: string } | null;
  mode: "legacy" | "streaming";
}
export interface StreamRecordView {
  streamId: string;
  intakeId: string;
  targetKind: DeliveryTargetKind;
  hostAccountId: string;
  connectionId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  recipient: { subjectKind: SubjectKind; subjectId: string } | null;
  mode: "legacy" | "streaming";
  createState: "none" | "creating" | "created";
  providerReceipt: string | null;
  targetVersion: number;
  ackedVersion: number;
  inflightOwner: string | null;
  terminalVersion: number | null;
  degraded: boolean;
  fallbackState?: "none" | "required" | "sent" | "failed";
  /** A terminal-version send of this card ended without a definite answer and no later send of that version has been acknowledged. */
  sendUncertain?: boolean;
  /** How many terminal-version sends of this card ended without a definite answer (never reset). */
  unknownSends?: number;
  updatedAt: number;
}
export interface StreamClaimView { streamId: string; version: number; mode: "legacy" | "streaming"; degraded: boolean; terminal: boolean }
export type TailKind = "tail" | "fallback";
const TAIL_KINDS = ["tail", "fallback"] as const;
/** Progress of one chunk set. `resent` counts chunks handed back after an unknown outcome (a crash or an unanswered send); `openResent` and `failedResent` say how many of the still-open or failed chunks carry that mark. */
export interface StreamTailState { total: number; sent: number; failed: number; open: number; firstReceipt: string | null; resent?: number; openResent?: number; failedResent?: number }
export type StreamTailClaim = { status: "done" } | { status: "wait" } | { status: "chunk"; idx: number; total: number; text: string; attempts: number };
interface StreamTailRow { stream_id: string; kind: string; idx: number; total: number; text: string; state: string; attempts: number; next_attempt_at: number; owner: string | null; receipt: string | null; reason: string | null; resent_after_unknown?: number }
function tailChunks(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 2000) fail("INVALID_INPUT");
  return value.map(chunk => text(chunk, undefined, 100_000));
}
export interface SettleStreamSendInput { tail?: readonly string[]; publicReply?: string; status: "created" | "updated" | "finalized" | "retry" | "failed"; receipt?: string; errorCode?: string;
  /** With `retry` or `failed`: the send of this version ended without a definite answer (timeout, transport error after dispatch). Recorded only for the terminal version. */
  sendUnknown?: boolean }
export interface FindSenderInput {
  clientId: string; corpId: string; subjectKind: SubjectKind; subjectId: string;
  conversationId: string; agentOwnerId: string; agentId: string;
}
export interface SessionScope { userId: string; agentOwnerId: string; agentId: string; connectionScope: string; conversationId: string }
/** A private durable session. `sessionKey` is the only part that ever leaves the Console process (to the executor). */
export interface SessionView { scopeKey: string; epoch: number; sessionKey: string; taintedAt: number | null }
export interface ChannelLedgerOptions { now?: () => number }

// ---- validation helpers ----
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]");
function obj(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("INVALID_INPUT");
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail("INVALID_INPUT");
  return value as Record<string, unknown>;
}
function uuid(value: unknown): string { if (typeof value !== "string" || !UUID.test(value)) fail("INVALID_INPUT"); return value; }
function ident(value: unknown, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > 512 || CONTROL.test(value) || !value.isWellFormed()) fail("INVALID_INPUT");
  if (value === "" && !allowEmpty) fail("INVALID_INPUT");
  return value;
}
function oneOf<T extends string>(value: unknown, list: readonly T[]): T {
  if (typeof value !== "string" || !list.includes(value as T)) fail("INVALID_INPUT");
  return value as T;
}
function code(value: unknown): string { if (typeof value !== "string" || !CODE.test(value)) fail("INVALID_INPUT"); return value; }
function int(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail("INVALID_INPUT");
  return value;
}
function text(value: unknown, maxBytes: number | undefined, maxChars: number | undefined): string {
  if (typeof value !== "string" || value.trim() === "" || !value.isWellFormed() || value.includes("\u0000")) fail("INVALID_INPUT");
  if (maxChars !== undefined && value.length > maxChars) fail("INVALID_INPUT");
  if (maxBytes !== undefined && Buffer.byteLength(value, "utf8") > maxBytes) fail("INVALID_INPUT");
  return value;
}
function loopSummary(value: unknown): string {
  if (typeof value !== "string" || value.length > 8192 || !value.isWellFormed() || value.includes("\u0000")) fail("INVALID_INPUT");
  return value;
}
function cardText(value: unknown): string {
  if (typeof value !== "string" || !value.isWellFormed() || Buffer.byteLength(value, "utf8") > CHANNEL_CARD_MAX_BYTES) fail("INVALID_INPUT");
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { fail("INVALID_INPUT"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail("INVALID_INPUT");
  return value;
}
function publicReplyPrefix(value: string): string {
  const clean = replyPathPolicy().sanitize(value);
  return clean.length <= 4000 ? clean : clean.slice(0, 3998).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}
const digest = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
function sender(value: unknown): ChannelSender {
  const s = obj(value, ["clientId", "corpId", "subjectKind", "subjectId", "displayName"]);
  return {
    clientId: ident(s.clientId), corpId: ident(s.corpId, true), subjectKind: oneOf(s.subjectKind, SUBJECT_KINDS),
    subjectId: ident(s.subjectId), displayName: ident(s.displayName, true),
  };
}
const PROVIDERS = ["dingtalk", "workbench"] as const;
const SUBJECT_KINDS = ["staff", "open", "account"] as const;
function connectionScope(provider: ChannelProvider, who: ChannelSender): string {
  return `${provider}:${who.clientId}:${who.corpId}`;
}

// ---- schema ----
const SCHEMA = `
CREATE TABLE intake (
  intake_id TEXT PRIMARY KEY NOT NULL,
  source_key TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK (provider IN ('dingtalk','workbench')),
  connection_scope TEXT NOT NULL,
  host_account_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct','group')),
  message_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  corp_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('staff','open','account')),
  subject_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  agent_owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_revision INTEGER NOT NULL,
  body TEXT,
  body_digest TEXT NOT NULL,
  images_json TEXT,
  files_json TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','claimed','settled')),
  claim_owner TEXT,
  claimed_at INTEGER,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('task','reply','command','rejected','pending_binding')),
  reason TEXT,
  user_id TEXT,
  request_id TEXT,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  result_robot_id TEXT,
  result_robot_binding_id TEXT,
  result_robot_note TEXT,
  ingress_isolated INTEGER NOT NULL DEFAULT 0,
  ingress_robot_code TEXT,
  knowledge_tainted_at INTEGER,
  capability_source_json TEXT, -- Workbench sharing only; legacy DingTalk account-mode sources are ignored
  inbox_id TEXT,
  correlation_id TEXT,
  scope_key TEXT,
  parked_at INTEGER,
  park_reason TEXT,
  schedule_origin_json TEXT,
  loop_origin_json TEXT,
  resume_count INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX intake_state_received ON intake(state, received_at);
CREATE INDEX intake_sender ON intake(client_id, corp_id, subject_kind, subject_id, conversation_id, agent_owner_id, agent_id, updated_at);
CREATE TABLE outbox (
  delivery_id TEXT PRIMARY KEY NOT NULL,
  intake_id TEXT NOT NULL REFERENCES intake(intake_id),
  request_id TEXT,
  seq INTEGER NOT NULL,
  dedupe_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ack','status','question','approval_needed','account_needed','result','failure','notice')),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('conversation','direct','robot')),
  host_account_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct','group')),
  recipient_subject_kind TEXT CHECK (recipient_subject_kind IS NULL OR recipient_subject_kind IN ('staff','open','account')),
  recipient_subject_id TEXT,
  robot_id TEXT,
  audience TEXT NOT NULL CHECK (audience IN ('initiator','conversation','public')),
  body TEXT,
  body_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','sending','sent','failed')),
  claim_owner TEXT,
  claimed_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  card_json TEXT,
  correlation_id TEXT,
  traced_at INTEGER,
  resent_after_unknown INTEGER NOT NULL DEFAULT 0,
  UNIQUE (intake_id, seq),
  UNIQUE (intake_id, dedupe_key),
  CHECK (target_kind <> 'direct' OR (recipient_subject_kind IS NOT NULL AND recipient_subject_id IS NOT NULL)),
  CHECK (target_kind <> 'robot' OR robot_id IS NOT NULL)
) STRICT;
CREATE INDEX outbox_ready ON outbox(host_account_id, state, next_attempt_at);
CREATE TABLE stream_record (
  stream_id TEXT PRIMARY KEY NOT NULL,
  intake_id TEXT NOT NULL REFERENCES intake(intake_id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('conversation','direct','robot')),
  host_account_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct','group')),
  recipient_subject_kind TEXT CHECK (recipient_subject_kind IS NULL OR recipient_subject_kind IN ('staff','open','account')),
  recipient_subject_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('legacy','streaming')),
  create_state TEXT NOT NULL CHECK (create_state IN ('none','creating','created')),
  provider_receipt TEXT,
  target_version INTEGER NOT NULL DEFAULT 0,
  acked_version INTEGER NOT NULL DEFAULT 0,
  inflight_owner TEXT,
  terminal_version INTEGER,
  degraded INTEGER NOT NULL DEFAULT 0,
  fallback_state TEXT NOT NULL DEFAULT 'none' CHECK (fallback_state IN ('none','required','sent','failed')),
  send_uncertain INTEGER NOT NULL DEFAULT 0,
  unknown_sends INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX stream_record_intake ON stream_record(intake_id);
`;
/**
 * v10: one owner decision per (request, approval) submitted from a workbench conversation. The serve root writes it after
 * re-checking the intake; the Console coordinator claims it, re-checks the intake again and settles it with a fixed code.
 */
/** v17: only successfully delivered public reply text, never reconstructed from private task results. */
const PUBLIC_REPLIES_SCHEMA = `CREATE TABLE IF NOT EXISTS public_replies (
  intake_id TEXT PRIMARY KEY REFERENCES intake(intake_id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  sent_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS intake_public_context ON intake(connection_scope,installation_id,conversation_id,agent_owner_id,agent_id,agent_revision,received_at);`;

/** v21: the continuation of an answer that did not fit its card ('tail'), and the chunks of a plain-message fallback ('fallback').
 * One row per chunk, sent strictly in idx order. `attempts` doubles as the claim token of a send; `text` is cleared once a chunk is sent or failed. */
const STREAM_TAIL_SCHEMA = `CREATE TABLE IF NOT EXISTS stream_tail (
  stream_id TEXT NOT NULL REFERENCES stream_record(stream_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tail','fallback')),
  idx INTEGER NOT NULL CHECK (idx >= 0),
  total INTEGER NOT NULL CHECK (total >= 1),
  text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','sending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  owner TEXT,
  receipt TEXT,
  reason TEXT,
  resent_after_unknown INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (stream_id, kind, idx)
) STRICT;
CREATE INDEX IF NOT EXISTS stream_tail_open ON stream_tail(state) WHERE state IN ('pending','sending');`;

/** v14: one row per send attempt of an outbox delivery (the outbox row itself keeps only the last error code). `detail` is a short fixed token, never provider text. */
const DELIVERY_ATTEMPTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS delivery_attempts (
  delivery_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  at INTEGER NOT NULL,
  http_status INTEGER,
  dingtalk_code TEXT,
  error_code TEXT,
  detail TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS delivery_attempts_delivery ON delivery_attempts(delivery_id, at);
`;
const DECISION_SCHEMA = `
CREATE TABLE IF NOT EXISTS decision (
  decision_id TEXT PRIMARY KEY NOT NULL,
  request_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  expected_revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','claimed','settled')),
  claim_owner TEXT,
  claimed_at INTEGER,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('approved','rejected','expired','refused')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (request_id, approval_id)
) STRICT;
CREATE INDEX IF NOT EXISTS decision_state ON decision(state, created_at);
`;
/** v2: one row per (user, Agent, connection scope, conversation); `epoch` advances on a reset, `tainted_at` is set once per epoch. */
const SESSIONS_SCHEMA = `
CREATE TABLE sessions (
  scope_key TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  agent_owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  connection_scope TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  tainted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`;
/** v3: the host-decided robot the final result may also go to (nullable), and a fixed note code for the person. */
const RESULT_ROBOT_COLUMNS = ["result_robot_id", "result_robot_binding_id", "result_robot_note"] as const;
/** GitLab v4 / Origin v5: one durable record per task stream; the version barrier keeps card updates monotonic and terminal-final. */
const STREAM_RECORD_MIGRATION = `
CREATE TABLE IF NOT EXISTS stream_record (
  stream_id TEXT PRIMARY KEY NOT NULL,
  intake_id TEXT NOT NULL REFERENCES intake(intake_id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('conversation','direct','robot')),
  host_account_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct','group')),
  recipient_subject_kind TEXT CHECK (recipient_subject_kind IS NULL OR recipient_subject_kind IN ('staff','open','account')),
  recipient_subject_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('legacy','streaming')),
  create_state TEXT NOT NULL CHECK (create_state IN ('none','creating','created')),
  provider_receipt TEXT,
  target_version INTEGER NOT NULL DEFAULT 0,
  acked_version INTEGER NOT NULL DEFAULT 0,
  inflight_owner TEXT,
  terminal_version INTEGER,
  degraded INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS stream_record_intake ON stream_record(intake_id);
`;
const STREAM_FALLBACK_MIGRATION = "ALTER TABLE stream_record ADD COLUMN fallback_state TEXT NOT NULL DEFAULT 'none' CHECK (fallback_state IN ('none','required','sent','failed'));";
/** Origin v4 / GitLab v7: whether the ingress process had local execution disabled at its start (the multi-user gate evidence). */
const INGRESS_ISOLATED_MIGRATION = `
ALTER TABLE intake ADD COLUMN ingress_isolated INTEGER NOT NULL DEFAULT 0;
`;
/** The independent release lines used v4–v6 for different additions. Inspect the actual
 * schema inside the migration transaction, preserving existing image and stream data. */
function migrateLegacySchema(db: Database): void {
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  if (!tables.has("intake") || !tables.has("outbox")) fail("UNAVAILABLE");
  if (!tables.has("sessions")) db.exec(SESSIONS_SCHEMA);
  const intakeColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(intake)").all().map(row => row.name));
  for (const column of RESULT_ROBOT_COLUMNS) if (!intakeColumns.has(column)) db.exec(`ALTER TABLE intake ADD COLUMN ${column} TEXT;`);
  if (!intakeColumns.has("ingress_isolated")) db.exec(INGRESS_ISOLATED_MIGRATION);
  if (!intakeColumns.has("ingress_robot_code")) db.exec("ALTER TABLE intake ADD COLUMN ingress_robot_code TEXT;");
  if (!intakeColumns.has("images_json")) db.exec("ALTER TABLE intake ADD COLUMN images_json TEXT;");
  if (!intakeColumns.has("files_json")) db.exec("ALTER TABLE intake ADD COLUMN files_json TEXT;");
  if (!intakeColumns.has("knowledge_tainted_at")) db.exec("ALTER TABLE intake ADD COLUMN knowledge_tainted_at INTEGER;");
  if (!intakeColumns.has("capability_source_json")) db.exec("ALTER TABLE intake ADD COLUMN capability_source_json TEXT;");
  if (!tables.has("stream_record")) db.exec(STREAM_RECORD_MIGRATION);
  const streamColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(stream_record)").all().map(row => row.name));
  if (!streamColumns.has("fallback_state")) db.exec(STREAM_FALLBACK_MIGRATION);
  rebuildForWorkbench(db);
  const outboxColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(outbox)").all().map(row => row.name));
  if (!outboxColumns.has("card_json")) db.exec("ALTER TABLE outbox ADD COLUMN card_json TEXT;");
  // v13: one correlation id per inbound message. Old rows stay NULL (views fall back to the intake id); nothing is backfilled.
  for (const column of ["inbox_id", "correlation_id", "scope_key"]) {
    if (!new Set(db.query<{ name: string }, []>("PRAGMA table_info(intake)").all().map(row => row.name)).has(column)) db.exec(`ALTER TABLE intake ADD COLUMN ${column} TEXT;`);
  }
  if (!outboxColumns.has("correlation_id")) db.exec("ALTER TABLE outbox ADD COLUMN correlation_id TEXT;");
  // v14: per-attempt delivery records, and the marker that says a terminal delivery has been written to a trace.
  db.exec(DELIVERY_ATTEMPTS_SCHEMA);
  if (!new Set(db.query<{ name: string }, []>("PRAGMA table_info(outbox)").all().map(row => row.name)).has("traced_at")) {
    db.exec("ALTER TABLE outbox ADD COLUMN traced_at INTEGER;");
  }
  // Deliveries that settled before v14 are history (this runs only when migrating); they are not replayed into traces.
  db.exec("UPDATE outbox SET traced_at=COALESCE(sent_at,created_at) WHERE traced_at IS NULL AND state IN ('sent','failed');");
  if (!db.query<{ name: string }, []>("PRAGMA table_info(intake)").all().some(column => column.name === "schedule_origin_json")) db.exec("ALTER TABLE intake ADD COLUMN schedule_origin_json TEXT;");
  if (!db.query<{ name: string }, []>("PRAGMA table_info(intake)").all().some(column => column.name === "loop_origin_json")) db.exec("ALTER TABLE intake ADD COLUMN loop_origin_json TEXT;");
  // v15: generic park. A row parked before v15 was always an unregistered sender; its first park time is the best evidence we have.
  const parkedColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(intake)").all().map(row => row.name));
  if (!parkedColumns.has("parked_at")) {
    db.exec("ALTER TABLE intake ADD COLUMN parked_at INTEGER;");
    db.exec("ALTER TABLE intake ADD COLUMN park_reason TEXT;");
    db.exec("ALTER TABLE intake ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0;");
    db.exec("UPDATE intake SET parked_at=updated_at, park_reason='unregistered' WHERE outcome='pending_binding' OR reason='binding_expired';");
  }
  // v22: stale-claim releases of a `sending` delivery are counted (the earlier send's outcome is unknown). Self-contained step.
  if (!db.query<{ name: string }, []>("PRAGMA table_info(outbox)").all().some(column => column.name === "resent_after_unknown")) {
    db.exec("ALTER TABLE outbox ADD COLUMN resent_after_unknown INTEGER NOT NULL DEFAULT 0;");
  }
  db.exec(DECISION_SCHEMA);
  db.exec(PUBLIC_REPLIES_SCHEMA);
  db.exec(STREAM_TAIL_SCHEMA);
  // v23: the task card's unknown-outcome facts. `send_uncertain` is 1 while a terminal-version card send ended without a
  // definite answer and no later send of that version was acknowledged; `unknown_sends` counts such sends (never reset).
  // A tail chunk handed back after an unknown outcome counts in `stream_tail.resent_after_unknown`. Self-contained step.
  const streamColumns23 = new Set(db.query<{ name: string }, []>("PRAGMA table_info(stream_record)").all().map(row => row.name));
  if (!streamColumns23.has("send_uncertain")) db.exec("ALTER TABLE stream_record ADD COLUMN send_uncertain INTEGER NOT NULL DEFAULT 0;");
  if (!streamColumns23.has("unknown_sends")) db.exec("ALTER TABLE stream_record ADD COLUMN unknown_sends INTEGER NOT NULL DEFAULT 0;");
  if (!db.query<{ name: string }, []>("PRAGMA table_info(stream_tail)").all().some(column => column.name === "resent_after_unknown")) {
    db.exec("ALTER TABLE stream_tail ADD COLUMN resent_after_unknown INTEGER NOT NULL DEFAULT 0;");
  }
  // v24: widen stream_record.fallback_state CHECK constraint to allow permanent `'failed'` terminal state.
  rebuildStreamRecordForFallbackFailed(db);
}
/**
 * v24: widen stream_record.fallback_state CHECK to include `'failed'` so permanently rejected or exhausted fallbacks leave
 * `pendingStreamIds()` permanently instead of spinning. Runs with foreign_keys=OFF inside the migration transaction.
 */
function rebuildStreamRecordForFallbackFailed(db: Database): void {
  const sql = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='stream_record'").get()?.sql ?? "";
  if (sql.includes("'failed'")) return;
  db.exec("DROP INDEX IF EXISTS stream_record_intake;");
  db.exec("PRAGMA legacy_alter_table=ON;");
  db.exec("ALTER TABLE stream_record RENAME TO stream_record_v23;");
  db.exec(`CREATE TABLE stream_record (
  stream_id TEXT PRIMARY KEY NOT NULL,
  intake_id TEXT NOT NULL REFERENCES intake(intake_id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('conversation','direct','robot')),
  host_account_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct','group')),
  recipient_subject_kind TEXT CHECK (recipient_subject_kind IS NULL OR recipient_subject_kind IN ('staff','open','account')),
  recipient_subject_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('legacy','streaming')),
  create_state TEXT NOT NULL CHECK (create_state IN ('none','creating','created')),
  provider_receipt TEXT,
  target_version INTEGER NOT NULL DEFAULT 0,
  acked_version INTEGER NOT NULL DEFAULT 0,
  inflight_owner TEXT,
  terminal_version INTEGER,
  degraded INTEGER NOT NULL DEFAULT 0,
  fallback_state TEXT NOT NULL DEFAULT 'none' CHECK (fallback_state IN ('none','required','sent','failed')),
  send_uncertain INTEGER NOT NULL DEFAULT 0,
  unknown_sends INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX stream_record_intake ON stream_record(intake_id);`);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(stream_record_v23)").all().map(row => row.name).join(",");
  db.exec(`INSERT INTO stream_record (${columns}) SELECT ${columns} FROM stream_record_v23;`);
  db.exec("DROP TABLE stream_record_v23;");
  db.exec("PRAGMA legacy_alter_table=OFF;");
  if (db.query("PRAGMA foreign_key_check").get()) fail("UNAVAILABLE");
}
/**
 * v9: `workbench` provider and `account` subject kind widen CHECK constraints, which SQLite cannot alter in place. Rebuild
 * intake, outbox and stream_record from the current schema and copy every row by column name. The caller disables foreign
 * keys around the transaction (a pragma that cannot change inside one); legacy_alter_table keeps the old tables' references
 * from being rewritten by the renames.
 */
function rebuildForWorkbench(db: Database): void {
  const sql = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='intake'").get()?.sql ?? "";
  if (sql.includes("'workbench'")) return;
  const tables = ["intake", "outbox", "stream_record"] as const;
  for (const index of ["intake_state_received", "intake_sender", "outbox_ready", "stream_record_intake"]) db.exec(`DROP INDEX IF EXISTS ${index};`);
  db.exec("PRAGMA legacy_alter_table=ON;");
  for (const table of tables) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_v8;`);
  db.exec(SCHEMA);
  for (const table of tables) {
    // The columns the old table has: a table added since (v10 card_json) stays NULL.
    const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table}_v8)`).all().map(row => row.name).join(",");
    db.exec(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${table}_v8;`);
  }
  for (const table of ["stream_record", "outbox", "intake"]) db.exec(`DROP TABLE ${table}_v8;`);
  db.exec("PRAGMA legacy_alter_table=OFF;");
  if (db.query("PRAGMA foreign_key_check").get()) fail("UNAVAILABLE");
}
interface SessionRow { scope_key: string; epoch: number; tainted_at: number | null }
const SCOPE_KEY = /^[a-f0-9]{64}$/;
function sessionView(r: SessionRow): SessionView {
  return { scopeKey: r.scope_key, epoch: r.epoch, sessionKey: digest(`${r.scope_key}:${r.epoch}`).slice(0, 64), taintedAt: r.tainted_at };
}
const PARK_REASON = /^(unregistered|unconnected:[a-z0-9_-]{1,32})$/u;
export type ParkReason = "unregistered" | `unconnected:${string}`;
function parkReason(value: unknown): ParkReason { if (typeof value !== "string" || !PARK_REASON.test(value)) fail("INVALID_INPUT"); return value as ParkReason; }
function scopeKeyOf(value: unknown): string { if (typeof value !== "string" || !SCOPE_KEY.test(value)) fail("INVALID_INPUT"); return value; }

interface IntakeRow {
  schedule_origin_json: string | null;
  loop_origin_json: string | null;
  intake_id: string; source_key: string; provider: ChannelProvider; connection_scope: string; host_account_id: string;
  connection_id: string; installation_id: string; conversation_id: string; conversation_kind: ConversationKind; message_id: string;
  client_id: string; corp_id: string; subject_kind: SubjectKind; subject_id: string; display_name: string;
  agent_owner_id: string; agent_id: string; agent_revision: number; body: string | null; body_digest: string; images_json: string | null; files_json?: string | null;
  state: IntakeState; claim_owner: string | null; claimed_at: number | null; outcome: IntakeOutcome | null; reason: string | null;
  user_id: string | null; request_id: string | null; received_at: number; updated_at: number; expires_at: number | null;
  result_robot_id: string | null; result_robot_binding_id: string | null; result_robot_note: ResultRobotNote | null;
  ingress_isolated: number;
  ingress_robot_code: string | null;
  capability_source_json: string | null;
  inbox_id: string | null; correlation_id: string | null; scope_key: string | null;
  parked_at: number | null; park_reason: string | null; resume_count: number;
}
interface OutboxRow {
  delivery_id: string; intake_id: string; request_id: string | null; seq: number; dedupe_key: string; kind: DeliveryKind;
  target_kind: DeliveryTargetKind; host_account_id: string; connection_id: string; conversation_id: string;
  conversation_kind: ConversationKind; recipient_subject_kind: SubjectKind | null; recipient_subject_id: string | null;
  robot_id: string | null; audience: DeliveryAudience; body: string | null; body_digest: string; state: DeliveryState;
  claim_owner: string | null; claimed_at: number | null; attempts: number; next_attempt_at: number; error_code: string | null;
  created_at: number; sent_at: number | null; card_json: string | null; correlation_id: string | null; resent_after_unknown: number;
}
interface DecisionRow {
  decision_id: string; request_id: string; approval_id: string; user_id: string; conversation_id: string; decision: "approve" | "reject";
  expected_revision: number; state: "queued" | "claimed" | "settled"; claim_owner: string | null; claimed_at: number | null;
  outcome: DecisionOutcome | null; created_at: number; updated_at: number;
}
function decisionView(r: DecisionRow): DecisionView {
  return { decisionId: r.decision_id, requestId: r.request_id, approvalId: r.approval_id, userId: r.user_id, conversationId: r.conversation_id,
    decision: r.decision, expectedRevision: r.expected_revision, state: r.state, claimOwner: r.claim_owner, claimedAt: r.claimed_at,
    outcome: r.outcome, createdAt: r.created_at, updatedAt: r.updated_at };
}
interface StreamRecordRow {
  stream_id: string; intake_id: string; target_kind: DeliveryTargetKind; host_account_id: string; connection_id: string;
  conversation_id: string; conversation_kind: ConversationKind; recipient_subject_kind: SubjectKind | null;
  recipient_subject_id: string | null; mode: "legacy" | "streaming"; create_state: "none" | "creating" | "created";
  provider_receipt: string | null; target_version: number; acked_version: number; inflight_owner: string | null;
  terminal_version: number | null; degraded: number; fallback_state: "none" | "required" | "sent" | "failed"; send_uncertain?: number; unknown_sends?: number; updated_at: number;
}
function intakeView(r: IntakeRow): IntakeView {
  return {
    intakeId: r.intake_id, sourceKey: r.source_key, provider: r.provider, connectionScope: r.connection_scope,
    hostAccountId: r.host_account_id, connectionId: r.connection_id, installationId: r.installation_id,
    conversationId: r.conversation_id, conversationKind: r.conversation_kind, messageId: r.message_id,
    sender: { clientId: r.client_id, corpId: r.corp_id, subjectKind: r.subject_kind, subjectId: r.subject_id, displayName: r.display_name },
    agentOwnerId: r.agent_owner_id, agentId: r.agent_id, agentRevision: r.agent_revision, bodyDigest: r.body_digest,
    state: r.state, claimOwner: r.claim_owner, claimedAt: r.claimed_at, outcome: r.outcome, reason: r.reason,
    userId: r.user_id, requestId: r.request_id, receivedAt: r.received_at, updatedAt: r.updated_at, expiresAt: r.expires_at,
    resultRobot: r.result_robot_id !== null && r.result_robot_binding_id !== null ? { robotId: r.result_robot_id, bindingId: r.result_robot_binding_id } : null,
    resultRobotNote: r.result_robot_note,
    ingressIsolated: r.ingress_isolated === 1,
    ingressRobotCode: r.ingress_robot_code,
    capabilitySource: r.provider === "workbench" ? parseCapabilitySource(r.capability_source_json, true) : null,
    inboxId: r.inbox_id, correlationId: r.correlation_id ?? r.intake_id, scopeKey: r.scope_key,
    ...(r.loop_origin_json ? { loopOrigin: JSON.parse(r.loop_origin_json) as LoopOrigin } : {}),
    ...(r.schedule_origin_json ? { scheduleOrigin: JSON.parse(r.schedule_origin_json) as ScheduleOrigin } : {}),
    parkedAt: r.parked_at ?? null, parkReason: r.park_reason ?? null, resumeCount: r.resume_count ?? 0,
  };
}
function parseCapabilitySource(json: string | null | undefined, allowEmpty = false): CapabilitySource | null {
  if (json === null || json === undefined) return null;
  try { return capabilitySourceOf(JSON.parse(json), allowEmpty); } catch { return null; }
}
function capabilitySourceOf(value: unknown, allowEmpty = false): CapabilitySource {
  const c = obj(value, ["accountId", "pluginIds", "bindingEpoch"]);
  if (!Array.isArray(c.pluginIds) || (!allowEmpty && c.pluginIds.length === 0) || c.pluginIds.length > 64) fail("INVALID_INPUT");
  const pluginIds = [...new Set(c.pluginIds.map(id => ident(id)))];
  return { accountId: uuid(c.accountId), pluginIds, bindingEpoch: int(c.bindingEpoch) };
}
function deliveryView(r: OutboxRow): DeliveryView {
  return {
    deliveryId: r.delivery_id, intakeId: r.intake_id, requestId: r.request_id, seq: r.seq, dedupeKey: r.dedupe_key, kind: r.kind,
    targetKind: r.target_kind, hostAccountId: r.host_account_id, connectionId: r.connection_id, conversationId: r.conversation_id,
    conversationKind: r.conversation_kind,
    recipient: r.recipient_subject_kind !== null && r.recipient_subject_id !== null
      ? { subjectKind: r.recipient_subject_kind, subjectId: r.recipient_subject_id } : null,
    robotId: r.robot_id, audience: r.audience, bodyDigest: r.body_digest, state: r.state, claimOwner: r.claim_owner,
    claimedAt: r.claimed_at, attempts: r.attempts, nextAttemptAt: r.next_attempt_at, errorCode: r.error_code,
    createdAt: r.created_at, sentAt: r.sent_at, correlationId: r.correlation_id, resentAfterUnknown: r.resent_after_unknown ?? 0,
  };
}
function streamRecordView(r: StreamRecordRow): StreamRecordView {
  return {
    streamId: r.stream_id, intakeId: r.intake_id, targetKind: r.target_kind, hostAccountId: r.host_account_id,
    connectionId: r.connection_id, conversationId: r.conversation_id, conversationKind: r.conversation_kind,
    recipient: r.recipient_subject_kind !== null && r.recipient_subject_id !== null
      ? { subjectKind: r.recipient_subject_kind, subjectId: r.recipient_subject_id } : null,
    mode: r.mode, createState: r.create_state, providerReceipt: r.provider_receipt, targetVersion: r.target_version,
    ackedVersion: r.acked_version, inflightOwner: r.inflight_owner, terminalVersion: r.terminal_version,
    degraded: r.degraded === 1, fallbackState: r.fallback_state, sendUncertain: (r.send_uncertain ?? 0) > 0, unknownSends: r.unknown_sends ?? 0, updatedAt: r.updated_at,
  };
}
// Column lists without `body`, so a view can never leak it.
const INTAKE_COLS = "capability_source_json,intake_id,source_key,provider,connection_scope,host_account_id,connection_id,installation_id,conversation_id,conversation_kind,message_id,client_id,corp_id,subject_kind,subject_id,display_name,agent_owner_id,agent_id,agent_revision,body_digest,state,claim_owner,claimed_at,outcome,reason,user_id,request_id,received_at,updated_at,expires_at,result_robot_id,result_robot_binding_id,result_robot_note,ingress_isolated,ingress_robot_code,inbox_id,correlation_id,scope_key,parked_at,park_reason,resume_count,schedule_origin_json,loop_origin_json";
const OUTBOX_COLS = "delivery_id,intake_id,request_id,seq,dedupe_key,kind,target_kind,host_account_id,connection_id,conversation_id,conversation_kind,recipient_subject_kind,recipient_subject_id,robot_id,audience,body_digest,state,claim_owner,claimed_at,attempts,next_attempt_at,error_code,created_at,sent_at,correlation_id,resent_after_unknown";

function guarded<T>(fn: () => T): T {
  try { return fn(); } catch (error) {
    if (error instanceof ChannelLedgerError) throw error;
    throw new ChannelLedgerError("UNAVAILABLE"); // never surface SQLite/OS text: it can contain paths or values
  }
}
function privateFile(path: string): void {
  try { chmodSync(path, 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
function storage(platformRoot: string): { dir: string; path: string } {
  if (typeof platformRoot !== "string" || platformRoot === "" || platformRoot.includes("\u0000")) fail("INVALID_INPUT");
  const dir = join(platformRoot, "control");
  const path = join(dir, "channel-tasks.sqlite");
  let st = (() => { try { return lstatSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } })();
  if (st === undefined) {
    mkdirSync(platformRoot, { recursive: true });
    mkdirSync(dir, { mode: 0o700 });
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) fail("UNSAFE_STORAGE");
  chmodSync(dir, 0o700);
  const fileStat = (() => { try { return lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } })();
  if (fileStat !== undefined && (fileStat.isSymbolicLink() || !fileStat.isFile())) fail("UNSAFE_STORAGE");
  // Create the file 0600 before SQLite does; O_NOFOLLOW refuses a link planted in between.
  closeSync(openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600));
  return { dir, path };
}

export class ChannelTaskLedger {
  readonly #db: Database;
  readonly #now: () => number;
  readonly #root: string;
  #closed = false;
  private constructor(db: Database, now: () => number, root: string) { this.#db = db; this.#now = now; this.#root = root; }
  /** The platform data root this ledger lives under (the trace store uses the same root). */
  get root(): string { return this.#root; }

  static open(platformRoot: string, options: ChannelLedgerOptions = {}): ChannelTaskLedger {
    return guarded(() => {
      const opts = obj(options, ["now"]);
      if (opts.now !== undefined && typeof opts.now !== "function") fail("INVALID_INPUT");
      const { path } = storage(platformRoot);
      let db: Database | undefined;
      try {
        db = new Database(path);
        const database = db;
        database.exec("PRAGMA busy_timeout=5000;");
        const version = database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? -1;
        if (!Number.isInteger(version) || version < 0 || version > CHANNEL_LEDGER_SCHEMA_VERSION) fail("UNAVAILABLE");
        const migrating = version >= 1 && version < CHANNEL_LEDGER_SCHEMA_VERSION;
        configureSqliteJournalMode(database, { path, synchronous: "FULL" });
        database.exec(`PRAGMA foreign_keys=${migrating ? "OFF" : "ON"}; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF;`);
        database.transaction(() => {
          const again = database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? -1;
          if (again === 0) {
            if (database.query("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").get()) fail("UNAVAILABLE");
            database.exec(SCHEMA);
            database.exec(SESSIONS_SCHEMA);
            database.exec(DECISION_SCHEMA);
            database.exec(DELIVERY_ATTEMPTS_SCHEMA);
            database.exec(PUBLIC_REPLIES_SCHEMA);
            database.exec(STREAM_TAIL_SCHEMA);
            database.exec(`PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION}`);
          } else if (again >= 1 && again < CHANNEL_LEDGER_SCHEMA_VERSION) {
            migrateLegacySchema(database);
            database.exec(`PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION}`);
          } else if (again !== CHANNEL_LEDGER_SCHEMA_VERSION) fail("UNAVAILABLE");
          database.exec(`
            CREATE TABLE IF NOT EXISTS loop_stream_state (stream_id TEXT PRIMARY KEY, loop_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, summary TEXT NOT NULL, next_wake_at INTEGER);
            CREATE INDEX IF NOT EXISTS stream_record_pending ON stream_record(updated_at, stream_id)
              WHERE mode='streaming' AND (target_version > acked_version OR inflight_owner IS NOT NULL OR (fallback_state='required' AND terminal_version IS NOT NULL));
            CREATE INDEX IF NOT EXISTS stream_tail_pending ON stream_tail(stream_id)
              WHERE state IN ('pending','sending');
          `);
        }).immediate();
        if (migrating) database.exec("PRAGMA foreign_keys=ON;");
        for (const suffix of ["", "-wal", "-shm"]) privateFile(path + suffix);
        return new ChannelTaskLedger(database, (opts.now as (() => number) | undefined) ?? Date.now, platformRoot);
      } catch (error) {
        try { db?.close(); } catch { /* keep cleanup details out of errors */ }
        throw error;
      }
    });
  }

  /**
   * For inspectors (CLI, preflight). Null when no ledger exists yet. Creates nothing, migrates nothing and holds a read-only
   * connection, so every write method fails; only the read-only views are meaningful on it.
   */
  static openReadOnly(platformRoot: string): ChannelTaskLedger | null {
    return guarded(() => {
      if (typeof platformRoot !== "string" || platformRoot === "" || platformRoot.includes("\u0000")) fail("INVALID_INPUT");
      const path = join(platformRoot, "control", "channel-tasks.sqlite");
      let st;
      try { st = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
      if (st.isSymbolicLink() || !st.isFile()) fail("UNSAFE_STORAGE");
      const db = new Database(path, { readonly: true });
      try {
        db.exec("PRAGMA busy_timeout=2000;");
        const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? -1;
        if (version !== CHANNEL_LEDGER_SCHEMA_VERSION) fail("UNAVAILABLE");
        return new ChannelTaskLedger(db, Date.now, platformRoot);
      } catch (error) { try { db.close(); } catch { /* ignore */ } throw error; }
    });
  }

  close(): void { guarded(() => { if (!this.#closed) { this.#closed = true; this.#db.close(); } }); }

  #tx<T>(fn: (now: number) => T): T {
    return guarded(() => {
      if (this.#closed) fail("UNAVAILABLE");
      const now = this.#now();
      if (!Number.isSafeInteger(now) || now < 0) fail("UNAVAILABLE");
      return this.#db.transaction(() => fn(now)).immediate();
    });
  }
  #read<T>(fn: () => T): T {
    return guarded(() => { if (this.#closed) fail("UNAVAILABLE"); return fn(); });
  }

  // ---- intake ----
  submitIntake(input: SubmitIntakeInput): { intakeId: string; created: boolean } {
    const i = obj(input, ["provider", "hostAccountId", "connectionId", "installationId", "conversationId", "conversationKind",
      "loopOrigin", "scheduleOrigin", "messageId", "sender", "agentOwnerId", "agentId", "agentRevision", "text", "images", "files", "resultRobot", "resultRobotNote", "ingressIsolated", "ingressRobotCode", "capabilitySource", "inboxId", "correlationId"]);
    const origin = i.scheduleOrigin === undefined ? null : obj(i.scheduleOrigin, ["scheduleId", "scheduledFor", "userId"]);
    const scheduleOrigin = origin === null ? null : { scheduleId: uuid(origin.scheduleId), scheduledFor: int(origin.scheduledFor), userId: uuid(origin.userId) };
    const loopRaw = i.loopOrigin === undefined ? null : obj(i.loopOrigin, ["loopId", "generation", "requestId"]);
    const loopOrigin = loopRaw === null ? null : { loopId: uuid(loopRaw.loopId), generation: int(loopRaw.generation, 1), requestId: uuid(loopRaw.requestId) };
    const provider = oneOf(i.provider, PROVIDERS);
    const who = sender(i.sender);
    const row = {
      host: uuid(i.hostAccountId), connection: ident(i.connectionId), installation: ident(i.installationId),
      conversation: ident(i.conversationId), kind: oneOf(i.conversationKind, ["direct", "group"] as const), message: ident(i.messageId),
      owner: uuid(i.agentOwnerId), agent: ident(i.agentId), revision: int(i.agentRevision),
    };
    const body = text(i.text, CHANNEL_INTAKE_BODY_MAX_BYTES, undefined);
    let images: readonly RuntimeImageAttachment[];
    try { images = taskImages(i.images ?? []); } catch { fail("INVALID_INPUT"); }
    const imagesJson = images.length ? JSON.stringify(images) : null;
    let files: readonly RuntimeFileAttachment[];
    try { files = taskFiles(i.files ?? []); } catch { fail("INVALID_INPUT"); }
    const filesJson = files.length ? JSON.stringify(files) : null;
    const robot = i.resultRobot === undefined || i.resultRobot === null ? null : obj(i.resultRobot, ["robotId", "bindingId"]);
    const resultRobot = robot === null ? null : { robotId: ident(robot.robotId), bindingId: ident(robot.bindingId) };
    const robotNote = i.resultRobotNote === undefined || i.resultRobotNote === null ? null : oneOf(i.resultRobotNote, RESULT_ROBOT_NOTES);
    if (resultRobot !== null && robotNote !== null) fail("INVALID_INPUT");
    if (i.ingressIsolated !== undefined && typeof i.ingressIsolated !== "boolean") fail("INVALID_INPUT");
    const ingressIsolated = i.ingressIsolated === true ? 1 : 0;
    const ingressRobotCode = i.ingressRobotCode === undefined ? null : ident(i.ingressRobotCode);
    const inboxId = i.inboxId === undefined ? null : ident(i.inboxId);
    const correlationId = i.correlationId === undefined ? inboxId ?? randomUUID().replaceAll("-", "") : ident(i.correlationId);
    if (provider !== "workbench" && i.capabilitySource != null) fail("INVALID_INPUT");
    const capabilityJson = i.capabilitySource == null ? null : JSON.stringify(capabilitySourceOf(i.capabilitySource, true));
    const scope = connectionScope(provider, who);
    const sourceKey = JSON.stringify([provider, scope, row.conversation, row.message, row.owner, row.agent]);
    const bodyDigest = digest(files.length ? JSON.stringify([body, images, taskFilesIdentity(files)]) : imagesJson === null ? body : JSON.stringify([body, images]));
    return this.#tx((now) => {
      const existing = this.#db.query<IntakeRow, [string]>(`SELECT ${INTAKE_COLS} FROM intake WHERE source_key=?`).get(sourceKey);
      if (existing) {
        const same = existing.body_digest === bodyDigest && existing.host_account_id === row.host && existing.connection_id === row.connection
          && existing.installation_id === row.installation && existing.conversation_kind === row.kind
          && existing.client_id === who.clientId && existing.corp_id === who.corpId && existing.subject_kind === who.subjectKind
          && existing.subject_id === who.subjectId && existing.agent_revision === row.revision;
        // The result-robot fields are deliberately NOT part of the identity: bindings may change between redeliveries, so
        // the first write wins and a differing redelivered value is ignored (the stored row is the original decision).
        if (!same || (existing.loop_origin_json ?? null) !== (loopOrigin === null ? null : JSON.stringify(loopOrigin)) || (existing.schedule_origin_json ?? null) !== (scheduleOrigin === null ? null : JSON.stringify(scheduleOrigin))) fail("CONFLICT");
        return { intakeId: existing.intake_id, created: false };
      }
      const intakeId = randomUUID();
      this.#db.query(`INSERT INTO intake (intake_id,source_key,provider,connection_scope,host_account_id,connection_id,installation_id,
        conversation_id,conversation_kind,message_id,client_id,corp_id,subject_kind,subject_id,display_name,agent_owner_id,agent_id,
        agent_revision,body,body_digest,images_json,state,received_at,updated_at,result_robot_id,result_robot_binding_id,result_robot_note,ingress_isolated,ingress_robot_code,inbox_id,correlation_id,schedule_origin_json,capability_source_json,loop_origin_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        intakeId, sourceKey, provider, scope, row.host, row.connection, row.installation, row.conversation, row.kind, row.message,
        who.clientId, who.corpId, who.subjectKind, who.subjectId, who.displayName, row.owner, row.agent, row.revision,
        body, bodyDigest, imagesJson, now, now, resultRobot?.robotId ?? null, resultRobot?.bindingId ?? null, robotNote, ingressIsolated, ingressRobotCode, inboxId, correlationId, scheduleOrigin === null ? null : JSON.stringify(scheduleOrigin), capabilityJson, loopOrigin === null ? null : JSON.stringify(loopOrigin));
      if (filesJson !== null) this.#db.query("UPDATE intake SET files_json=? WHERE intake_id=?").run(filesJson, intakeId);
      return { intakeId, created: true };
    });
  }

  /** Register the trusted human source without ever exposing it to the ordinary intake consumer. */
  registerLoopAnchor(input: SubmitIntakeInput): IntakeView {
    if (input.provider !== "workbench" || input.loopOrigin || input.scheduleOrigin) fail("INVALID_INPUT");
    return this.#db.transaction(() => {
      const result=this.submitIntake(input);
      if (!result.created) fail("CONFLICT");
      const claimed=this.claimIntakeById("loop-anchor",result.intakeId);
      if (!claimed) fail("CONFLICT");
      this.settleIntake("loop-anchor",result.intakeId,{outcome:"command",reason:"loop_anchor"});
      return this.getIntake(result.intakeId)!;
    }).immediate();
  }

  claimIntakeById(owner: string, intakeId: string): ClaimedIntake | null {
    const who = ident(owner), id = uuid(intakeId);
    return this.#tx(now => {
      const row = this.#db.query<IntakeRow, [string]>("SELECT * FROM intake WHERE intake_id=? AND state='queued'").get(id);
      if (!row) return null;
      this.#db.query("UPDATE intake SET state='claimed',claim_owner=?,claimed_at=?,updated_at=? WHERE intake_id=?").run(who, now, now, id);
      return { ...intakeView({ ...row, state: "claimed", claim_owner: who, claimed_at: now, updated_at: now }), text: row.body ?? "" };
    });
  }

  requeueIntake(owner: string, intakeId: string): void {
    const who = ident(owner);
    const id = uuid(intakeId);
    this.#tx((now) => {
      const row = this.#db.query<IntakeRow, [string]>("SELECT * FROM intake WHERE intake_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.claim_owner !== who || row.state !== "claimed") fail("CONFLICT");
      this.#db.query("UPDATE intake SET state='queued',claim_owner=NULL,claimed_at=NULL,updated_at=? WHERE intake_id=?").run(now, id);
    });
  }

  claimIntake(owner: string, options: { limit: number; staleAfterMs: number }): ClaimedIntake[] {
    const who = ident(owner);
    const o = obj(options, ["limit", "staleAfterMs"]);
    const limit = int(o.limit, 1, 500);
    const stale = int(o.staleAfterMs, 0);
    return this.#tx((now) => {
      const rows = this.#db.query<IntakeRow, [number, number]>(
        `SELECT * FROM intake WHERE state='queued' OR (state='claimed' AND claimed_at<=?) ORDER BY received_at, rowid LIMIT ?`,
      ).all(now - stale, limit);
      const update = this.#db.query("UPDATE intake SET state='claimed',claim_owner=?,claimed_at=?,updated_at=? WHERE intake_id=?");
      return rows.map((r) => {
        update.run(who, now, now, r.intake_id);
        return { ...intakeView({ ...r, state: "claimed", claim_owner: who, claimed_at: now, updated_at: now }), text: r.body ?? "", ...(r.images_json === null ? {} : { images: taskImages(JSON.parse(r.images_json)) }), ...(r.files_json == null ? {} : { files: taskFiles(JSON.parse(r.files_json)) }) };
      });
    });
  }

  settleIntake(owner: string, intakeId: string, result: SettleIntakeInput): void {
    const who = ident(owner);
    const id = uuid(intakeId);
    const r = obj(result, ["outcome", "reason", "userId", "requestId", "expiresAt"]);
    if (r.outcome === "pending_binding") fail("INVALID_INPUT"); // only `parkIntake` parks a row (and is the only one that keeps the body)
    const v = {
      outcome: oneOf(r.outcome, ["task", "reply", "command", "rejected", "pending_binding"] as const),
      reason: r.reason === undefined ? null : code(r.reason),
      userId: r.userId === undefined ? null : uuid(r.userId),
      requestId: r.requestId === undefined ? null : uuid(r.requestId),
      expiresAt: r.expiresAt === undefined ? null : int(r.expiresAt),
    };
    this.#tx((now) => {
      const row = this.#db.query<IntakeRow, [string]>("SELECT * FROM intake WHERE intake_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.claim_owner !== who) fail("CONFLICT");
      if (row.state === "settled") {
        if (row.outcome === v.outcome && row.reason === v.reason && row.user_id === v.userId && row.request_id === v.requestId && row.expires_at === v.expiresAt) return;
        fail("CONFLICT");
      }
      if (row.state !== "claimed") fail("CONFLICT");
      this.#db.query(`UPDATE intake SET state='settled',body=NULL,images_json=NULL,files_json=NULL,outcome=?,reason=?,user_id=?,request_id=?,expires_at=?,updated_at=? WHERE intake_id=?`)
        .run(v.outcome, v.reason, v.userId, v.requestId, v.expiresAt, now, id);
    });
  }

  /** Commit a host-decided answer, registration notice and outcome together. Nested writes use SQLite savepoints. */
  settleIntakeWithDeliveries(owner: string, intakeId: string, result: SettleIntakeInput, deliveries: readonly Omit<EnqueueDeliveryInput, "intakeId">[]): void {
    this.#tx(() => {
      for (const delivery of deliveries) this.enqueueDelivery({ ...delivery, intakeId });
      if (result.outcome === "pending_binding") {
        if (result.expiresAt === undefined || result.userId !== undefined || result.requestId !== undefined || result.reason !== undefined) fail("INVALID_INPUT");
        this.parkIntake(owner, intakeId, { expiresAt: result.expiresAt, ...(result.parkReason === undefined ? {} : { reason: result.parkReason }) });
      } else this.settleIntake(owner, intakeId, result);
    });
  }

  // ---- parked intake (sender not bound yet; the body is kept, bounded by `expires_at`) ----
  /** Parks a claimed row: settled / `pending_binding` with the private body KEPT until `expiresAt`. Keeps the newest few per exact identity. */
  parkIntake(owner: string, intakeId: string, options: { expiresAt: number; reason?: ParkReason }): void {
    const who = ident(owner);
    const id = uuid(intakeId);
    const po = obj(options, ["expiresAt", "reason"]);
    const expiresAt = int(po.expiresAt);
    const reason = po.reason === undefined ? null : parkReason(po.reason); // absent: keep the earlier reason, else `unregistered`
    this.#tx((now) => {
      const row = this.#db.query<IntakeRow, [string]>("SELECT * FROM intake WHERE intake_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.claim_owner !== who || row.state !== "claimed") fail("CONFLICT");
      this.#db.query("UPDATE intake SET state='settled',outcome='pending_binding',reason=NULL,user_id=NULL,request_id=NULL,expires_at=?,updated_at=?,parked_at=COALESCE(parked_at,?),park_reason=COALESCE(?,park_reason,'unregistered') WHERE intake_id=?")
        .run(expiresAt, now, now, reason, id);
      // A sender that stays unbound cannot grow private text without limit: older parked rows of this exact identity expire now.
      this.#db.query(
        `UPDATE intake SET outcome='rejected',reason='binding_expired',body=NULL,images_json=NULL,files_json=NULL,updated_at=? WHERE intake_id IN (
           SELECT intake_id FROM intake WHERE state='settled' AND outcome='pending_binding' AND client_id=? AND corp_id=? AND subject_kind=? AND subject_id=?
           ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      ).run(now, row.client_id, row.corp_id, row.subject_kind, row.subject_id, PARKED_PER_IDENTITY);
    });
  }

  /** Moves unexpired parked rows (oldest first) back to `claimed` for `owner`, with their text. Atomic: two instances never share a row. */
  claimParkedIntake(owner: string, options: { limit: number; now: number }): ClaimedIntake[] {
    const who = ident(owner);
    const o = obj(options, ["limit", "now"]);
    const limit = int(o.limit, 1, 500);
    const at = int(o.now);
    return this.#tx((now) => {
      const rows = this.#db.query<IntakeRow, [number, number]>(
        `SELECT * FROM intake WHERE state='settled' AND outcome='pending_binding' AND expires_at>? AND body IS NOT NULL ORDER BY received_at, rowid LIMIT ?`,
      ).all(at, limit);
      const update = this.#db.query("UPDATE intake SET state='claimed',outcome=NULL,claim_owner=?,claimed_at=?,updated_at=?,resume_count=resume_count+1 WHERE intake_id=?");
      return rows.map((r) => {
        update.run(who, now, now, r.intake_id);
        return { ...intakeView({ ...r, state: "claimed", outcome: null, claim_owner: who, claimed_at: now, updated_at: now, resume_count: (r.resume_count ?? 0) + 1 }), text: r.body ?? "", ...(r.images_json === null ? {} : { images: taskImages(JSON.parse(r.images_json)) }), ...(r.files_json == null ? {} : { files: taskFiles(JSON.parse(r.files_json)) }) };
      });
    });
  }

  /**
   * R4 scene D: a message whose task was admitted (outcome `task`) but could not do its job for want of a work account goes back to
   * parked with its text restored from the caller's memory, so it can run again as a NEW task once the account is connected. Same
   * bounds as any parked row (body kept only until `expiresAt`, newest few per identity). The queued deliveries commit with it.
   */
  reparkTaskIntake(intakeId: string, input: { text: string; images?: readonly RuntimeImageAttachment[]; files?: readonly RuntimeFileAttachment[]; expiresAt: number; parkReason: ParkReason }, deliveries: readonly Omit<EnqueueDeliveryInput, "intakeId">[]): void {
    const id = uuid(intakeId);
    const o = obj(input, ["text", "images", "files", "expiresAt", "parkReason"]);
    const body = text(o.text, CHANNEL_INTAKE_BODY_MAX_BYTES, undefined);
    let images: readonly RuntimeImageAttachment[];
    try { images = taskImages(o.images ?? []); } catch { fail("INVALID_INPUT"); }
    let files: readonly RuntimeFileAttachment[];
    try { files = taskFiles(o.files ?? []); } catch { fail("INVALID_INPUT"); }
    const expiresAt = int(o.expiresAt);
    const reason = parkReason(o.parkReason);
    this.#tx((now) => {
      const row = this.#db.query<IntakeRow, [string]>("SELECT * FROM intake WHERE intake_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.state !== "settled" || row.outcome !== "task") fail("CONFLICT");
      for (const delivery of deliveries) this.enqueueDelivery({ ...delivery, intakeId: id });
      this.#db.query("UPDATE intake SET state='settled',outcome='pending_binding',reason=NULL,user_id=NULL,request_id=NULL,body=?,images_json=?,files_json=?,expires_at=?,updated_at=?,parked_at=?,park_reason=? WHERE intake_id=?")
        .run(body, images.length ? JSON.stringify(images) : null, files.length ? JSON.stringify(files) : null, expiresAt, now, now, reason, id);
      this.#db.query(
        `UPDATE intake SET outcome='rejected',reason='binding_expired',body=NULL,images_json=NULL,files_json=NULL,updated_at=? WHERE intake_id IN (
           SELECT intake_id FROM intake WHERE state='settled' AND outcome='pending_binding' AND client_id=? AND corp_id=? AND subject_kind=? AND subject_id=?
           ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      ).run(now, row.client_id, row.corp_id, row.subject_kind, row.subject_id, PARKED_PER_IDENTITY);
    });
  }

  /** Puts a row taken by `claimParkedIntake` back to parked (sender still unbound), keeping its original expiry and body. */
  releaseParkedIntake(owner: string, intakeId: string): void {
    const who = ident(owner);
    const id = uuid(intakeId);
    this.#tx((now) => {
      const row = this.#db.query<IntakeRow, [string]>("SELECT * FROM intake WHERE intake_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.claim_owner !== who || row.state !== "claimed" || row.expires_at === null || row.body === null) fail("CONFLICT");
      // The claim counted a resume that did not happen: the row goes back unchanged.
      this.#db.query("UPDATE intake SET state='settled',outcome='pending_binding',updated_at=?,resume_count=MAX(0,resume_count-1) WHERE intake_id=?").run(now, id);
    });
  }

  /** Parked rows past their expiry become rejected / `binding_expired` with the body cleared; returns their views (no body). */
  expireParkedIntake(options: { now: number; limit: number }): IntakeView[] {
    const o = obj(options, ["now", "limit"]);
    const at = int(o.now);
    const limit = int(o.limit, 1, 500);
    return this.#tx((now) => {
      const rows = this.#db.query<IntakeRow, [number, number]>(
        `SELECT ${INTAKE_COLS} FROM intake WHERE state='settled' AND outcome='pending_binding' AND expires_at<=? ORDER BY received_at, rowid LIMIT ?`,
      ).all(at, limit);
      const update = this.#db.query("UPDATE intake SET outcome='rejected',reason='binding_expired',body=NULL,images_json=NULL,files_json=NULL,updated_at=? WHERE intake_id=?");
      return rows.map((r) => { update.run(now, r.intake_id); return intakeView({ ...r, outcome: "rejected", reason: "binding_expired", updated_at: now }); });
    });
  }

  // ---- outbox ----
  enqueueDelivery(input: EnqueueDeliveryInput): { deliveryId: string; created: boolean } {
    const i = obj(input, ["intakeId", "requestId", "dedupeKey", "kind", "audience", "text", "targetKind", "hostAccountId", "connectionId",
      "conversationId", "conversationKind", "recipient", "robotId", "nextAttemptAt", "cardJson"]);
    const intakeId = uuid(i.intakeId);
    const requestId = i.requestId === undefined ? null : uuid(i.requestId);
    const dedupeKey = ident(i.dedupeKey);
    const kind = oneOf(i.kind, ["ack", "status", "question", "approval_needed", "account_needed", "result", "failure", "notice"] as const);
    const audience = oneOf(i.audience, ["initiator", "conversation", "public"] as const);
    const full = text(i.text, undefined, CHANNEL_ANSWER_MAX_CHARS);
    const targetKind = i.targetKind === undefined ? "conversation" : oneOf(i.targetKind, ["conversation", "direct", "robot"] as const);
    const host = i.hostAccountId === undefined ? undefined : uuid(i.hostAccountId);
    const connection = i.connectionId === undefined ? undefined : ident(i.connectionId);
    const conversation = i.conversationId === undefined ? undefined : ident(i.conversationId);
    const convKind = i.conversationKind === undefined ? undefined : oneOf(i.conversationKind, ["direct", "group"] as const);
    let recipient: { subjectKind: SubjectKind; subjectId: string } | undefined;
    if (i.recipient !== undefined) {
      const r = obj(i.recipient, ["subjectKind", "subjectId"]);
      recipient = { subjectKind: oneOf(r.subjectKind, SUBJECT_KINDS), subjectId: ident(r.subjectId) };
    }
    const robotId = i.robotId === undefined ? undefined : ident(i.robotId);
    if (targetKind !== "direct" && recipient !== undefined) fail("INVALID_INPUT");
    if (targetKind === "robot" ? robotId === undefined : robotId !== undefined) fail("INVALID_INPUT");
    const nextAt = i.nextAttemptAt === undefined ? undefined : int(i.nextAttemptAt);
    const card = i.cardJson === undefined ? null : cardText(i.cardJson);
    // The digest covers the whole text, so a replay of a split result is recognised by its first row.
    const bodyDigest = digest(card === null ? full : `${full}\u0000${card}`);
    return this.#tx((now) => {
      const intake = this.#db.query<IntakeRow, [string]>(`SELECT ${INTAKE_COLS} FROM intake WHERE intake_id=?`).get(intakeId);
      if (!intake) fail("NOT_FOUND");
      const existing = this.#db.query<OutboxRow, [string, string]>(`SELECT ${OUTBOX_COLS} FROM outbox WHERE intake_id=? AND dedupe_key=?`).get(intakeId, dedupeKey);
      if (existing) {
        if (existing.body_digest !== bodyDigest || existing.kind !== kind) fail("CONFLICT");
        return { deliveryId: existing.delivery_id, created: false };
      }
      const to = targetKind === "direct" ? recipient ?? { subjectKind: intake.subject_kind, subjectId: intake.subject_id } : undefined;
      // Over one message, the answer continues in the next ones, complete and in order (claims already wait for earlier
      // rows). A workbench account renders any length, a card is one document and the robot path splits for itself.
      const splits = (kind === "result" || kind === "failure" || kind === "question") && card === null && targetKind !== "robot" && intake.subject_kind !== "account" && full.length > CARD_BODY_MAX_CHARS;
      const { head, tail } = splits ? splitFirstPart(full, CARD_BODY_MAX_CHARS) : { head: full, tail: "" };
      const rest = tail === "" ? [] : splitMarkdown(tail, ANSWER_MESSAGE_CHARS);
      const parts = [head, ...rest.map((part, index) => continuationText(part, index + 1, rest.length))];
      if (parts.some(part => part.length > CHANNEL_OUTBOX_BODY_MAX_CHARS)) fail("INVALID_INPUT");
      const seq = (this.#db.query<{ m: number | null }, [string]>("SELECT MAX(seq) AS m FROM outbox WHERE intake_id=?").get(intakeId)?.m ?? 0) + 1;
      const deliveryId = randomUUID();
      parts.forEach((body, index) => {
        this.#db.query(`INSERT INTO outbox (delivery_id,intake_id,request_id,seq,dedupe_key,kind,target_kind,host_account_id,connection_id,
          conversation_id,conversation_kind,recipient_subject_kind,recipient_subject_id,robot_id,audience,body,body_digest,state,attempts,
          next_attempt_at,created_at,card_json,correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',0,?,?,?,?)`).run(
          index === 0 ? deliveryId : randomUUID(), intakeId, requestId, seq + index, index === 0 ? dedupeKey : `${dedupeKey}~${index + 1}`, kind, targetKind, host ?? intake.host_account_id,
          connection ?? intake.connection_id, conversation ?? intake.conversation_id, convKind ?? intake.conversation_kind,
          to?.subjectKind ?? null, to?.subjectId ?? null, robotId ?? null, audience, body, bodyDigest, nextAt ?? now, now, card, intake.correlation_id ?? intake.intake_id);
      });
      return { deliveryId, created: true };
    });
  }

  /**
   * The workbench running-state delivery: one row per request that always holds the LATEST state. A row already delivered (or
   * failed) is re-queued behind everything else with the new card; a row being sent right now cannot be changed, so the caller
   * learns `applied: false` and offers the same state again on its next pass.
   */
  replaceStatusDelivery(input: { intakeId: string; requestId: string; text: string; cardJson: string }): { deliveryId: string; applied: boolean } {
    const i = obj(input, ["intakeId", "requestId", "text", "cardJson"]);
    const intakeId = uuid(i.intakeId);
    const requestId = uuid(i.requestId);
    const body = text(i.text, undefined, CHANNEL_OUTBOX_BODY_MAX_CHARS);
    const card = cardText(i.cardJson);
    const dedupeKey = `status:${requestId}`;
    const bodyDigest = digest(`${body}\u0000${card}`);
    return this.#tx((now) => {
      const intake = this.#db.query<IntakeRow, [string]>(`SELECT ${INTAKE_COLS} FROM intake WHERE intake_id=?`).get(intakeId);
      if (!intake) fail("NOT_FOUND");
      const seq = (this.#db.query<{ m: number | null }, [string]>("SELECT MAX(seq) AS m FROM outbox WHERE intake_id=?").get(intakeId)?.m ?? 0) + 1;
      const existing = this.#db.query<OutboxRow, [string, string]>(`SELECT ${OUTBOX_COLS} FROM outbox WHERE intake_id=? AND dedupe_key=?`).get(intakeId, dedupeKey);
      if (existing) {
        if (existing.state === "sending") return { deliveryId: existing.delivery_id, applied: false };
        this.#db.query(`UPDATE outbox SET seq=?,body=?,body_digest=?,card_json=?,state='queued',claim_owner=NULL,claimed_at=NULL,attempts=0,
          next_attempt_at=?,error_code=NULL,created_at=?,sent_at=NULL,traced_at=NULL WHERE delivery_id=?`).run(seq, body, bodyDigest, card, now, now, existing.delivery_id);
        return { deliveryId: existing.delivery_id, applied: true };
      }
      const deliveryId = randomUUID();
      this.#db.query(`INSERT INTO outbox (delivery_id,intake_id,request_id,seq,dedupe_key,kind,target_kind,host_account_id,connection_id,
        conversation_id,conversation_kind,recipient_subject_kind,recipient_subject_id,robot_id,audience,body,body_digest,state,attempts,
        next_attempt_at,created_at,card_json,correlation_id) VALUES (?,?,?,?,?,'status','conversation',?,?,?,?,NULL,NULL,NULL,'conversation',?,?,'queued',0,?,?,?,?)`).run(
        deliveryId, intakeId, requestId, seq, dedupeKey, intake.host_account_id, intake.connection_id, intake.conversation_id,
        intake.conversation_kind, body, bodyDigest, now, now, card, intake.correlation_id ?? intake.intake_id);
      return { deliveryId, applied: true };
    });
  }

  claimDeliveries(owner: string, options: { hostAccountId: string; limit: number; now?: number }): ClaimedDelivery[] {
    const who = ident(owner);
    const o = obj(options, ["hostAccountId", "limit", "now"]);
    const host = uuid(o.hostAccountId);
    const limit = int(o.limit, 1, 500);
    const at = o.now === undefined ? undefined : int(o.now);
    return this.#tx((clock) => {
      const now = at ?? clock;
      // Order is kept per destination stream: within an intake, a message waits for earlier ones of the same target kind.
      // A robot push (or a private copy) that is retrying must not hold back what the person is waiting for in the conversation.
      const rows = this.#db.query<OutboxRow, [string, number, number]>(
        `SELECT * FROM outbox o WHERE o.host_account_id=? AND o.state='queued' AND o.next_attempt_at<=?
           AND NOT EXISTS (SELECT 1 FROM outbox p WHERE p.intake_id=o.intake_id AND p.target_kind=o.target_kind AND p.seq<o.seq AND p.state IN ('queued','sending'))
         ORDER BY o.intake_id, o.seq LIMIT ?`,
      ).all(host, now, limit);
      const update = this.#db.query("UPDATE outbox SET state='sending',claim_owner=?,claimed_at=?,attempts=attempts+1 WHERE delivery_id=?");
      return rows.map((r) => {
        update.run(who, clock, r.delivery_id);
        return { ...deliveryView({ ...r, state: "sending", claim_owner: who, claimed_at: clock, attempts: r.attempts + 1 }), text: r.body ?? "", cardJson: r.card_json };
      });
    });
  }

  /**
   * `claimAttempt` is the `attempts` value of the claim being settled (the per-claim token; `claimDeliveries` raises it on every
   * claim). With it, a late settle by a superseded claim of the same owner is refused (CONFLICT). The send pump always passes it.
   */
  settleDelivery(owner: string, deliveryId: string, result: DeliveryResult, claimAttempt?: number): void {
    const who = ident(owner);
    const token = claimAttempt === undefined ? undefined : int(claimAttempt, 0);
    const id = uuid(deliveryId);
    const r = obj(result, ["status", "errorCode", "nextAttemptAt", "outcomeUnknown"]);
    const status = oneOf(r.status, ["sent", "retry", "failed"] as const);
    let errorCode: string | null = null;
    let nextAt = 0;
    if (r.outcomeUnknown !== undefined && (typeof r.outcomeUnknown !== "boolean" || status === "sent")) fail("INVALID_INPUT");
    // A send that failed with no definite answer may have reached the channel: counted exactly like a crash-lost send.
    const unknown = r.outcomeUnknown === true ? 1 : 0;
    if (status === "sent") { if (r.errorCode !== undefined || r.nextAttemptAt !== undefined) fail("INVALID_INPUT"); }
    else if (status === "retry") { errorCode = code(r.errorCode); nextAt = int(r.nextAttemptAt); }
    else { if (r.nextAttemptAt !== undefined) fail("INVALID_INPUT"); errorCode = code(r.errorCode); }
    this.#tx((now) => {
      const row = this.#db.query<OutboxRow, [string]>("SELECT * FROM outbox WHERE delivery_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.claim_owner !== who) fail("CONFLICT");
      if (row.state === "sent" || row.state === "failed") {
        if (row.state === status && row.error_code === errorCode) return;
        fail("CONFLICT");
      }
      if (row.state !== "sending") fail("CONFLICT");
      if (token !== undefined && row.attempts !== token) fail("CONFLICT");
      if (status === "sent") {
        if (row.kind === "result" && row.target_kind === "conversation" && row.conversation_kind === "group" && row.audience === "conversation" && row.body && !CONTINUATION_KEY.test(row.dedupe_key)) {
          this.#db.query("INSERT OR REPLACE INTO public_replies(intake_id,body,sent_at) VALUES(?,?,?)").run(row.intake_id, publicReplyPrefix(row.body), now);
        }
        this.#db.query("UPDATE outbox SET state='sent',body=NULL,card_json=NULL,error_code=NULL,sent_at=? WHERE delivery_id=?").run(now, id);
      }
      else if (status === "failed") {
        this.#db.query("UPDATE outbox SET state='failed',body=NULL,card_json=NULL,error_code=?,resent_after_unknown=resent_after_unknown+? WHERE delivery_id=?").run(errorCode, unknown, id);
        // Later parts of the same answer would arrive with a hole in front of them.
        const series = `${row.dedupe_key.replace(CONTINUATION_KEY, "")}~`;
        this.#db.query("UPDATE outbox SET state='failed',body=NULL,error_code=? WHERE intake_id=? AND state='queued' AND seq>? AND substr(dedupe_key,1,?)=?")
          .run(errorCode, row.intake_id, row.seq, series.length, series);
      }
      else this.#db.query("UPDATE outbox SET state='queued',error_code=?,next_attempt_at=?,resent_after_unknown=resent_after_unknown+? WHERE delivery_id=?").run(errorCode, nextAt, unknown, id);
    });
  }

  /** Returns `sending` deliveries claimed at least `staleAfterMs` ago to `queued` (a crashed sender); returns how many. */
  releaseStale(owner: string | undefined, options: { staleAfterMs: number }): number {
    const who = owner === undefined ? undefined : ident(owner);
    const stale = int(obj(options, ["staleAfterMs"]).staleAfterMs, 0);
    return this.#tx((now) => {
      const sql = "UPDATE outbox SET state='queued',claim_owner=NULL,claimed_at=NULL,resent_after_unknown=resent_after_unknown+1 WHERE state='sending' AND claimed_at<=?";
      return who === undefined
        ? this.#db.query(sql).run(now - stale).changes
        : this.#db.query(`${sql} AND claim_owner=?`).run(now - stale, who).changes;
    });
  }

  // ---- stream records ----
  /** Idempotent: an existing stream row keeps its mode, versions and terminal state. */
  ensureStreamRecord(input: EnsureStreamRecordInput): void {
    const i = obj(input, ["streamId", "intakeId", "targetKind", "hostAccountId", "connectionId", "conversationId",
      "conversationKind", "recipient", "mode"]);
    const streamId = ident(i.streamId);
    const intakeId = uuid(i.intakeId);
    const targetKind = oneOf(i.targetKind, ["conversation", "direct", "robot"] as const);
    const host = ident(i.hostAccountId);
    const connection = ident(i.connectionId);
    const conversation = ident(i.conversationId);
    const convKind = oneOf(i.conversationKind, ["direct", "group"] as const);
    let recipient: { subjectKind: SubjectKind; subjectId: string } | null = null;
    if (i.recipient !== undefined && i.recipient !== null) {
      const r = obj(i.recipient, ["subjectKind", "subjectId"]);
      recipient = { subjectKind: oneOf(r.subjectKind, SUBJECT_KINDS), subjectId: ident(r.subjectId) };
    }
    const mode = oneOf(i.mode, ["legacy", "streaming"] as const);
    this.#tx((now) => {
      if (!this.#db.query("SELECT 1 AS one FROM intake WHERE intake_id=?").get(intakeId)) fail("NOT_FOUND");
      this.#db.query(`INSERT OR IGNORE INTO stream_record (stream_id,intake_id,target_kind,host_account_id,connection_id,
        conversation_id,conversation_kind,recipient_subject_kind,recipient_subject_id,mode,create_state,target_version,
        acked_version,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?, 'none',0,0,?)`).run(
        streamId, intakeId, targetKind, host, connection, conversation, convKind,
        recipient?.subjectKind ?? null, recipient?.subjectId ?? null, mode, now);
    });
  }

  setLoopStreamState(streamId: string, state: {loopId:string;status:string;summary:string;nextWakeAt:number|null}): void {
    const id=ident(streamId), loopId=uuid(state.loopId), status=ident(state.status), summary=loopSummary(state.summary);
    const wake=state.nextWakeAt === null ? null : int(state.nextWakeAt,0);
    this.#tx(() => { if (!this.#db.query("SELECT 1 FROM stream_record WHERE stream_id=?").get(id)) fail("NOT_FOUND");
      this.#db.query("INSERT INTO loop_stream_state VALUES(?,?,?,?,?) ON CONFLICT(stream_id) DO UPDATE SET status=excluded.status,summary=excluded.summary,next_wake_at=excluded.next_wake_at WHERE loop_id=excluded.loop_id").run(id,loopId,status,summary,wake); });
  }
  publishLoopStreamState(streamId:string, state:{loopId:string;status:string;summary:string;nextWakeAt:number|null}, terminal=false): void {
    const id=ident(streamId), loopId=uuid(state.loopId), status=ident(state.status), summary=loopSummary(state.summary), wake=state.nextWakeAt === null ? null : int(state.nextWakeAt,0);
    this.#tx(now => {
      const row=this.#db.query<StreamRecordRow,[string]>("SELECT * FROM stream_record WHERE stream_id=?").get(id);
      const current=this.#db.query<{loop_id:string},[string]>("SELECT loop_id FROM loop_stream_state WHERE stream_id=?").get(id);
      if (!row || !current || current.loop_id !== loopId || row.terminal_version !== null) fail("CONFLICT");
      this.#db.query("UPDATE loop_stream_state SET status=?,summary=?,next_wake_at=? WHERE stream_id=?").run(status,summary,wake,id);
      this.#db.query("UPDATE stream_record SET target_version=target_version+1,terminal_version=CASE WHEN ? THEN target_version+1 ELSE NULL END,updated_at=? WHERE stream_id=?").run(terminal?1:0,now,id);
    });
  }
  loopStreamState(streamId: string): {loopId:string;status:string;summary:string;nextWakeAt:number|null} | null {
    const id=ident(streamId); return this.#read(() => { const row=this.#db.query<{loop_id:string;status:string;summary:string;next_wake_at:number|null},[string]>("SELECT loop_id,status,summary,next_wake_at FROM loop_stream_state WHERE stream_id=?").get(id); return row ? {loopId:row.loop_id,status:row.status,summary:row.summary,nextWakeAt:row.next_wake_at} : null; });
  }
  listLoopStreams(): Array<{stream:StreamRecordView;state:{loopId:string;status:string;summary:string;nextWakeAt:number|null}}> {
    return this.#read(() => this.#db.query<{stream_id:string;loop_id:string;status:string;summary:string;next_wake_at:number|null},[]>("SELECT stream_id,loop_id,status,summary,next_wake_at FROM loop_stream_state ORDER BY rowid LIMIT 1000").all().flatMap(row => { const stream=this.streamRecord(row.stream_id); return stream ? [{stream,state:{loopId:row.loop_id,status:row.status,summary:row.summary,nextWakeAt:row.next_wake_at}}] : []; }));
  }
  findLoopStream(loopId: string): StreamRecordView | null {
    const id=uuid(loopId); return this.#read(() => { const row=this.#db.query<StreamRecordRow,[string]>("SELECT s.* FROM stream_record s JOIN loop_stream_state l ON l.stream_id=s.stream_id WHERE l.loop_id=?").get(id); return row ? streamRecordView(row) : null; });
  }

  /** Retarget an open logical card only after its previous version has been delivered. */
  retargetStream(streamId: string, previousIntakeId: string, nextIntakeId: string): void {
    const id = ident(streamId), previous = uuid(previousIntakeId), next = uuid(nextIntakeId);
    this.#tx(now => {
      const row = this.#db.query<StreamRecordRow, [string]>("SELECT * FROM stream_record WHERE stream_id=?").get(id);
      const old = this.getIntake(previous), fresh = this.getIntake(next);
      if (!row || !old || !fresh) fail("NOT_FOUND");
      if (row.intake_id === next) return;
      if (row.intake_id !== previous || row.terminal_version !== null || row.inflight_owner !== null || row.target_version !== row.acked_version || row.fallback_state !== "none" ||
          old.provider !== fresh.provider || old.hostAccountId !== fresh.hostAccountId || old.connectionId !== fresh.connectionId || old.installationId !== fresh.installationId || old.conversationId !== fresh.conversationId || old.conversationKind !== fresh.conversationKind || old.agentOwnerId !== fresh.agentOwnerId || old.agentId !== fresh.agentId) fail("CONFLICT");
      this.#db.query("UPDATE stream_record SET intake_id=?,updated_at=? WHERE stream_id=?").run(next,now,id);
    });
  }

  setStreamMode(streamId: string, mode: "legacy" | "streaming"): void {
    const id = ident(streamId);
    const m = oneOf(mode, ["legacy", "streaming"] as const);
    this.#tx((now) => {
      if (this.#db.query("UPDATE stream_record SET mode=?,updated_at=? WHERE stream_id=?").run(m, now, id).changes === 0) fail("NOT_FOUND");
    });
  }

  /** Streaming rows that still owe a send, or hold a claim. The delivery pump discovers work from this list. */
  pendingStreamIds(): string[] {
    return this.#read(() => {
      const records = this.#db.query<{ stream_id: string; updated_at: number }, []>(
        "SELECT stream_id, updated_at FROM stream_record WHERE mode='streaming' AND (target_version > acked_version OR inflight_owner IS NOT NULL OR (fallback_state='required' AND terminal_version IS NOT NULL)) ORDER BY updated_at, stream_id",
      ).all();
      const tails = this.#db.query<{ stream_id: string; updated_at: number }, []>(
        "SELECT DISTINCT r.stream_id, r.updated_at FROM stream_tail t CROSS JOIN stream_record r ON r.stream_id=t.stream_id WHERE t.state IN ('pending','sending') AND r.mode='streaming'",
      ).all();
      if (tails.length === 0) return records.map((row) => row.stream_id);
      const merged = new Map<string, number>();
      for (const row of records) merged.set(row.stream_id, row.updated_at);
      for (const row of tails) if (!merged.has(row.stream_id)) merged.set(row.stream_id, row.updated_at);
      return [...merged.entries()]
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([streamId]) => streamId);
    });
  }

  /** Drop claims left by a pump that died mid-send. The next tick claims the same version again. */
  releaseStreamClaims(owner: string): void {
    const who = ident(owner);
    this.#tx((now) => {
      this.#db.query("UPDATE stream_record SET inflight_owner=NULL, updated_at=? WHERE inflight_owner=?").run(now, who);
      // A chunk left 'sending' has an unknown outcome: send it again (a labelled duplicate beats a hole in the answer).
      this.#db.query("UPDATE stream_tail SET state='pending',owner=NULL,next_attempt_at=0,resent_after_unknown=resent_after_unknown+1,updated_at=? WHERE state='sending' AND owner=?").run(now, who);
    });
  }

  streamRecord(streamId: string): StreamRecordView | null {
    const id = ident(streamId);
    return this.#read(() => {
      const row = this.#db.query<StreamRecordRow, [string]>("SELECT * FROM stream_record WHERE stream_id=?").get(id);
      return row ? streamRecordView(row) : null;
    });
  }

  /** Every stream record of one intake, oldest first; the operator report reads delivery mode and version progress. */
  listStreamRecords(intakeId: string): StreamRecordView[] {
    const id = ident(intakeId);
    return this.#read(() => this.#db.query<StreamRecordRow, [string]>("SELECT * FROM stream_record WHERE intake_id=? ORDER BY updated_at, stream_id").all(id).map(streamRecordView));
  }

  /** Monotonic target version; a settled terminal version closes the barrier and later publishes fail CONFLICT. */
  publishStreamVersion(streamId: string, version: number, payloadDigest: string): void {
    const id = ident(streamId);
    const v = int(version, 1);
    ident(payloadDigest);
    this.#tx((now) => {
      const row = this.#db.query<StreamRecordRow, [string]>("SELECT * FROM stream_record WHERE stream_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.terminal_version !== null || v <= row.target_version) fail("CONFLICT");
      this.#db.query("UPDATE stream_record SET target_version=?,updated_at=? WHERE stream_id=?").run(v, now, id);
    });
  }

  /** Hands the newest unpublished target version to one owner at a time; null when nothing is claimable. */
  claimStreamSend(owner: string, streamId: string): StreamClaimView | null {
    const who = ident(owner);
    const id = ident(streamId);
    return this.#tx((now) => {
      const row = this.#db.query<StreamRecordRow, [string]>("SELECT * FROM stream_record WHERE stream_id=?").get(id);
      if (row === null || row.inflight_owner !== null || (row.target_version <= row.acked_version && !(row.fallback_state === "required" && row.terminal_version !== null))) return null;
      this.#db.query("UPDATE stream_record SET inflight_owner=?,updated_at=? WHERE stream_id=? AND inflight_owner IS NULL").run(who, now, id);
      return { streamId: row.stream_id, version: row.target_version, mode: row.mode, degraded: row.degraded === 1, terminal: row.terminal_version !== null };
    });
  }

  settleStreamSend(owner: string, streamId: string, version: number, result: SettleStreamSendInput): void {
    const who = ident(owner);
    const id = ident(streamId);
    const v = int(version, 0);
    const r = obj(result, ["status", "receipt", "errorCode", "publicReply", "tail", "sendUnknown"]);
    const status = oneOf(r.status, ["created", "updated", "finalized", "retry", "failed"] as const);
    if ((status === "created" || status === "updated" || status === "finalized") && r.errorCode !== undefined) fail("INVALID_INPUT");
    if ((status === "retry" || status === "failed") && r.receipt !== undefined) fail("INVALID_INPUT");
    const receipt = r.receipt === undefined ? null : ident(r.receipt);
    if (r.sendUnknown !== undefined && (typeof r.sendUnknown !== "boolean" || (status !== "retry" && status !== "failed"))) fail("INVALID_INPUT");
    const sendUnknown = r.sendUnknown === true;
    if (r.errorCode !== undefined) code(r.errorCode);
    const publicReply = r.publicReply === undefined ? null : text(r.publicReply, undefined, 1_048_576);
    if (publicReply !== null && status !== "created" && status !== "updated" && status !== "finalized") fail("INVALID_INPUT");
    const tail = r.tail === undefined ? null : tailChunks(r.tail);
    if (tail !== null && status !== "created" && status !== "updated") fail("INVALID_INPUT");
    this.#tx((now) => {
      const row = this.#db.query<StreamRecordRow, [string]>("SELECT * FROM stream_record WHERE stream_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.inflight_owner !== who) fail("CONFLICT");
      if (publicReply !== null && (row.terminal_version !== v || row.target_kind !== "conversation" || row.conversation_kind !== "group")) fail("CONFLICT");
      if (status === "finalized") {
        if (row.terminal_version === null || row.fallback_state !== "required" || v !== row.terminal_version) fail("CONFLICT");
        if (publicReply !== null) this.#db.query("INSERT OR REPLACE INTO public_replies(intake_id,body,sent_at) VALUES(?,?,?)").run(row.intake_id, publicReplyPrefix(publicReply), now);
        this.#db.query("UPDATE stream_record SET fallback_state='sent',provider_receipt=?,acked_version=MAX(acked_version,?),inflight_owner=NULL,send_uncertain=0,updated_at=? WHERE stream_id=?").run(receipt ?? row.provider_receipt, v, now, id);
      } else if (status === "created" || status === "updated") {
        if (publicReply !== null) {
          if (row.terminal_version !== v || row.target_kind !== "conversation" || row.conversation_kind !== "group") fail("CONFLICT");
          this.#db.query("INSERT OR REPLACE INTO public_replies(intake_id,body,sent_at) VALUES(?,?,?)").run(row.intake_id, publicReplyPrefix(publicReply), now);
        }
        // The tail is recorded in the same transaction that settles the card that promises it.
        if (tail !== null && tail.length > 0 && row.terminal_version === v) this.#insertTail(id, "tail", tail, now);
        // An acknowledged send of the terminal version (or later) settles the doubt about an earlier one.
        this.#db.query(`UPDATE stream_record SET create_state='created',provider_receipt=?,acked_version=MAX(acked_version,?),
          inflight_owner=NULL,send_uncertain=CASE WHEN terminal_version IS NOT NULL AND ?>=terminal_version THEN 0 ELSE send_uncertain END,updated_at=? WHERE stream_id=?`).run(receipt ?? row.provider_receipt, v, v, now, id);
      } else if (status === "retry") {
        this.#db.query("UPDATE stream_record SET inflight_owner=NULL,updated_at=? WHERE stream_id=?").run(now, id);
      } else {
        // `failed` raises the ack without a send being accepted; an unknown outcome stays visible instead of reading as a clean failure.
        // Settling a required terminal fallback as failed permanently closes `fallback_state` to `'failed'`.
        const closeFallback = row.fallback_state === "required" && row.terminal_version !== null && v >= row.terminal_version;
        this.#db.query("UPDATE stream_record SET acked_version=MAX(acked_version,?),inflight_owner=NULL,fallback_state=CASE WHEN ? THEN 'failed' ELSE fallback_state END,updated_at=? WHERE stream_id=?").run(v, closeFallback ? 1 : 0, now, id);
      }
      if (sendUnknown && row.terminal_version === v) {
        this.#db.query("UPDATE stream_record SET send_uncertain=1,unknown_sends=unknown_sends+1 WHERE stream_id=?").run(id);
      }
    });
  }

  #insertTail(streamId: string, kind: TailKind, chunks: readonly string[], now: number): void {
    const insert = this.#db.query("INSERT OR IGNORE INTO stream_tail(stream_id,kind,idx,total,text,state,updated_at) VALUES(?,?,?,?,?,'pending',?)");
    chunks.forEach((chunk, idx) => insert.run(streamId, kind, idx, chunks.length, chunk, now));
  }

  /** Make the unsent part of a chunk set equal to `chunks`; chunks already accepted by the channel are kept. Preserves retry progress on unchanged chunks and never resurrects failed chunks. */
  syncStreamTail(streamId: string, kind: TailKind, chunks: readonly string[]): void {
    const id = ident(streamId);
    const k = oneOf(kind, TAIL_KINDS);
    const list = tailChunks(chunks);
    this.#tx((now) => {
      if (!this.#db.query("SELECT 1 FROM stream_record WHERE stream_id=?").get(id)) fail("NOT_FOUND");
      const existing = this.#db.query<StreamTailRow, [string, string]>("SELECT * FROM stream_tail WHERE stream_id=? AND kind=? ORDER BY idx").all(id, k);
      if (existing.some(row => row.state === "failed")) return;
      const sent = existing.filter(row => row.state === "sent").length;
      const total = Math.max(list.length, sent);
      const unsent = existing.filter(row => row.state !== "sent");
      if (unsent.length === Math.max(0, list.length - sent)
        && unsent.every((row, i) => row.idx === sent + i && row.total === total && row.text === list[sent + i])) {
        return;
      }
      // The text changed or was not yet recorded: preserve per-idx retry and unknown-outcome facts across the rewrite.
      const prev = new Map(unsent.map(row => [row.idx, row] as const));
      this.#db.query("DELETE FROM stream_tail WHERE stream_id=? AND kind=? AND state<>'sent'").run(id, k);
      this.#db.query("UPDATE stream_tail SET total=?,updated_at=? WHERE stream_id=? AND kind=?").run(total, now, id, k);
      const insert = this.#db.query("INSERT INTO stream_tail(stream_id,kind,idx,total,text,state,attempts,next_attempt_at,reason,resent_after_unknown,updated_at) VALUES(?,?,?,?,?,'pending',?,?,?,?,?)");
      for (let idx = sent; idx < list.length; idx += 1) {
        const old = prev.get(idx);
        insert.run(id, k, idx, total, list[idx]!, old?.attempts ?? 0, old?.next_attempt_at ?? 0, old?.reason ?? null, old?.resent_after_unknown ?? 0, now);
      }
    });
  }

  /** The next chunk in index order, marked 'sending' under this owner; `attempts` is the token to settle it with. */
  claimStreamTailChunk(owner: string, streamId: string, kind: TailKind, now: number): StreamTailClaim {
    const who = ident(owner);
    const id = ident(streamId);
    const k = oneOf(kind, TAIL_KINDS);
    const at = int(now, 0);
    return this.#tx((stamp) => {
      const row = this.#db.query<StreamTailRow, [string, string]>("SELECT * FROM stream_tail WHERE stream_id=? AND kind=? AND state IN ('pending','sending') ORDER BY idx LIMIT 1").get(id, k);
      if (row === null || row === undefined) return { status: "done" };
      if (row.state === "sending" || row.next_attempt_at > at) return { status: "wait" };
      this.#db.query("UPDATE stream_tail SET state='sending',owner=?,attempts=attempts+1,updated_at=? WHERE stream_id=? AND kind=? AND idx=? AND state='pending'").run(who, stamp, id, k, row.idx);
      return { status: "chunk", idx: row.idx, total: row.total, text: row.text, attempts: row.attempts + 1 };
    });
  }

  /** Settles the chunk this owner claimed with this token; a stale owner gets CONFLICT and changes nothing. `failed` also fails every later chunk. */
  settleStreamTailChunk(owner: string, streamId: string, kind: TailKind, idx: number, attempts: number, result: { status: "sent"; receipt?: string } | { status: "retry"; errorCode: string; nextAttemptAt: number; outcomeUnknown?: boolean } | { status: "failed"; errorCode: string; outcomeUnknown?: boolean }): void {
    const who = ident(owner);
    const id = ident(streamId);
    const k = oneOf(kind, TAIL_KINDS);
    const i = int(idx, 0);
    const token = int(attempts, 1);
    const status = oneOf(result.status, ["sent", "retry", "failed"] as const);
    const reason = result.status === "sent" ? null : code(result.errorCode);
    if (result.status !== "sent" && result.outcomeUnknown !== undefined && typeof result.outcomeUnknown !== "boolean") fail("INVALID_INPUT");
    // A chunk whose send failed with no definite answer may be at the channel already; the next attempt is a labelled duplicate risk.
    const unknown = result.status !== "sent" && result.outcomeUnknown === true ? 1 : 0;
    this.#tx((now) => {
      const row = this.#db.query<StreamTailRow, [string, string, number]>("SELECT * FROM stream_tail WHERE stream_id=? AND kind=? AND idx=?").get(id, k, i);
      if (!row || row.state !== "sending" || row.owner !== who || row.attempts !== token) fail("CONFLICT");
      if (status === "sent") {
        const receipt = result.status === "sent" && result.receipt !== undefined ? ident(result.receipt) : null;
        this.#db.query("UPDATE stream_tail SET state='sent',text='',owner=NULL,receipt=?,reason=NULL,updated_at=? WHERE stream_id=? AND kind=? AND idx=?").run(receipt, now, id, k, i);
      } else if (status === "retry") {
        this.#db.query("UPDATE stream_tail SET state='pending',owner=NULL,reason=?,next_attempt_at=?,resent_after_unknown=resent_after_unknown+?,updated_at=? WHERE stream_id=? AND kind=? AND idx=?").run(reason, result.status === "retry" ? int(result.nextAttemptAt, 0) : 0, unknown, now, id, k, i);
      } else {
        this.#db.query("UPDATE stream_tail SET state='failed',text='',owner=NULL,reason=?,resent_after_unknown=resent_after_unknown+CASE WHEN idx=? THEN ? ELSE 0 END,updated_at=? WHERE stream_id=? AND kind=? AND idx>=? AND state IN ('pending','sending')").run(reason, i, unknown, now, id, k, i);
      }
    });
  }

  /** Fail every chunk that is not yet sent (visibility denied, channel cannot send); their text is cleared. Returns how many were closed. */
  abandonStreamTail(streamId: string, kind: TailKind, reason: string): number {
    const id = ident(streamId);
    const k = oneOf(kind, TAIL_KINDS);
    const why = code(reason);
    return this.#tx((now) => this.#db.query("UPDATE stream_tail SET state='failed',text='',owner=NULL,reason=?,updated_at=? WHERE stream_id=? AND kind=? AND state IN ('pending','sending')").run(why, now, id, k).changes);
  }

  /** Progress of one chunk set; the first chunk's provider receipt stands for the whole fallback. */
  streamTailState(streamId: string, kind: TailKind): StreamTailState | null {
    const id = ident(streamId);
    const k = oneOf(kind, TAIL_KINDS);
    return this.#read(() => {
      const rows = this.#db.query<StreamTailRow, [string, string]>("SELECT * FROM stream_tail WHERE stream_id=? AND kind=? ORDER BY idx").all(id, k);
      if (rows.length === 0) return null;
      return {
        total: rows[0]!.total,
        sent: rows.filter(row => row.state === "sent").length,
        failed: rows.filter(row => row.state === "failed").length,
        open: rows.filter(row => row.state === "pending" || row.state === "sending").length,
        firstReceipt: rows[0]!.receipt,
        resent: rows.reduce((sum, row) => sum + (row.resent_after_unknown ?? 0), 0),
        openResent: rows.filter(row => (row.state === "pending" || row.state === "sending") && (row.resent_after_unknown ?? 0) > 0).length,
        failedResent: rows.filter(row => row.state === "failed" && (row.resent_after_unknown ?? 0) > 0).length,
      };
    });
  }

  /** Terminal barrier: the final version becomes the claimable target and no later version can be published. */
  markStreamTerminal(streamId: string, version: number): void {
    const id = ident(streamId);
    const v = int(version, 1);
    this.#tx((now) => {
      const row = this.#db.query<StreamRecordRow, [string]>("SELECT * FROM stream_record WHERE stream_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.terminal_version !== null) {
        if (row.terminal_version === v) return;
        fail("CONFLICT");
      }
      this.#db.query("UPDATE stream_record SET terminal_version=?,target_version=MAX(target_version,?),updated_at=? WHERE stream_id=?").run(v, v, now, id);
    });
  }

  setStreamDegraded(streamId: string, degraded: boolean): void {
    const id = ident(streamId);
    if (typeof degraded !== "boolean") fail("INVALID_INPUT");
    this.#tx((now) => {
      if (this.#db.query("UPDATE stream_record SET degraded=?,updated_at=? WHERE stream_id=?").run(degraded ? 1 : 0, now, id).changes === 0) fail("NOT_FOUND");
    });
  }

  requireStreamFallback(streamId: string): void {
    const id = ident(streamId);
    this.#tx(now => {
      if (this.#db.query("UPDATE stream_record SET fallback_state=CASE WHEN fallback_state IN ('sent','failed') THEN fallback_state ELSE 'required' END,updated_at=? WHERE stream_id=?").run(now, id).changes === 0) fail("NOT_FOUND");
    });
  }

  // ---- owner decisions from a workbench conversation ----
  /** Records one decision. Repeating the identical submission is idempotent; a different one for the same approval is a conflict. */
  submitDecision(input: SubmitDecisionInput): { decisionId: string; created: boolean } {
    const i = obj(input, ["requestId", "approvalId", "userId", "conversationId", "decision", "expectedRevision"]);
    const v = { request: uuid(i.requestId), approval: ident(i.approvalId), user: uuid(i.userId), conversation: ident(i.conversationId),
      decision: oneOf(i.decision, ["approve", "reject"] as const), revision: int(i.expectedRevision, 1) };
    return this.#tx((now) => {
      const existing = this.#db.query<DecisionRow, [string, string]>("SELECT * FROM decision WHERE request_id=? AND approval_id=?").get(v.request, v.approval);
      if (existing) {
        if (existing.user_id === v.user && existing.conversation_id === v.conversation && existing.decision === v.decision && existing.expected_revision === v.revision) {
          return { decisionId: existing.decision_id, created: false };
        }
        fail("CONFLICT");
      }
      const decisionId = randomUUID();
      this.#db.query(`INSERT INTO decision (decision_id,request_id,approval_id,user_id,conversation_id,decision,expected_revision,state,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'queued',?,?)`).run(decisionId, v.request, v.approval, v.user, v.conversation, v.decision, v.revision, now, now);
      return { decisionId, created: true };
    });
  }

  claimDecisions(owner: string, options: { limit: number; staleAfterMs: number }): DecisionView[] {
    const who = ident(owner);
    const o = obj(options, ["limit", "staleAfterMs"]);
    const limit = int(o.limit, 1, 500);
    const stale = int(o.staleAfterMs, 0);
    return this.#tx((now) => {
      const rows = this.#db.query<DecisionRow, [number, number]>(
        "SELECT * FROM decision WHERE state='queued' OR (state='claimed' AND claimed_at<=?) ORDER BY created_at, rowid LIMIT ?",
      ).all(now - stale, limit);
      const update = this.#db.query("UPDATE decision SET state='claimed',claim_owner=?,claimed_at=?,updated_at=? WHERE decision_id=?");
      return rows.map((r) => { update.run(who, now, now, r.decision_id); return decisionView({ ...r, state: "claimed", claim_owner: who, claimed_at: now, updated_at: now }); });
    });
  }

  settleDecision(owner: string, decisionId: string, outcome: DecisionOutcome): void {
    const who = ident(owner);
    const id = uuid(decisionId);
    const result = oneOf(outcome, DECISION_OUTCOMES);
    this.#tx((now) => {
      const row = this.#db.query<DecisionRow, [string]>("SELECT * FROM decision WHERE decision_id=?").get(id);
      if (!row) fail("NOT_FOUND");
      if (row.claim_owner !== who) fail("CONFLICT");
      if (row.state === "settled") { if (row.outcome === result) return; fail("CONFLICT"); }
      this.#db.query("UPDATE decision SET state='settled',outcome=?,updated_at=? WHERE decision_id=?").run(result, now, id);
    });
  }

  listDecisions(options: { requestId: string }): DecisionView[] {
    const id = uuid(obj(options, ["requestId"]).requestId);
    return this.#read(() => this.#db.query<DecisionRow, [string]>("SELECT * FROM decision WHERE request_id=? ORDER BY created_at, rowid").all(id).map(decisionView));
  }

  // ---- private sessions ----
  /** Admission may inherit an older private session even if another process has already reset it. */
  markRequestPrivateContext(userId: string, requestId: string): void {
    const user = uuid(userId), request = uuid(requestId);
    this.#tx(now => {
      const changed = this.#db.query("UPDATE intake SET knowledge_tainted_at=COALESCE(knowledge_tainted_at,?) WHERE user_id=? AND request_id=? AND outcome='task'").run(now, user, request).changes;
      if (changed === 0) fail("NOT_FOUND");
    });
  }

  /** A protected read taints its task and matching live session atomically. */
  markRequestKnowledgeAccess(userId: string, requestId: string, scopeKey: string, epoch: number): void {
    const user = uuid(userId), request = uuid(requestId), key = scopeKeyOf(scopeKey), e = int(epoch, 1);
    this.#tx((now) => {
      // Admission records the actual scope, including schedule/group partitions.
      // Only historical intakes without a recorded scope use the original channel tuple.
      const task = this.#db.query<{ intake_id: string }, [string, string, string, number]>(`
        SELECT i.intake_id FROM intake i JOIN sessions s
          ON s.user_id=i.user_id AND s.agent_owner_id=i.agent_owner_id AND s.agent_id=i.agent_id
          AND (s.scope_key=i.scope_key OR (i.scope_key IS NULL
            AND s.connection_scope=i.connection_scope AND s.conversation_id=i.conversation_id))
        WHERE i.user_id=? AND i.request_id=? AND i.outcome='task' AND s.scope_key=? AND s.epoch=?
        LIMIT 1`).get(user, request, key, e);
      if (!task) fail("CONFLICT");
      this.#db.query("UPDATE intake SET knowledge_tainted_at=COALESCE(knowledge_tainted_at,?) WHERE intake_id=?").run(now, task.intake_id);
      this.#db.query("UPDATE sessions SET tainted_at=COALESCE(tainted_at,?),updated_at=? WHERE scope_key=? AND epoch=?").run(now, now, key, e);
    });
  }

  /** Task-level protection survives a session reset, terminal cleanup and process restart. */
  requestUsedKnowledge(userId: string, requestId: string): boolean {
    const user = uuid(userId), request = uuid(requestId);
    return this.#read(() => this.#db.query("SELECT 1 FROM intake WHERE user_id=? AND request_id=? AND outcome='task' AND knowledge_tainted_at IS NOT NULL LIMIT 1").get(user, request) !== null);
  }

  /** Creates the session at epoch 1 when missing. Deterministic: the same scope always yields the same view until a reset. */
  openSession(input: SessionScope): SessionView {
    const i = obj(input, ["userId", "agentOwnerId", "agentId", "connectionScope", "conversationId"]);
    const v = { user: uuid(i.userId), owner: uuid(i.agentOwnerId), agent: ident(i.agentId), scope: ident(i.connectionScope), conversation: ident(i.conversationId) };
    const scopeKey = digest(JSON.stringify([v.user, v.owner, v.agent, v.scope, v.conversation]));
    return this.#tx((now) => {
      this.#db.query(`INSERT OR IGNORE INTO sessions (scope_key,user_id,agent_owner_id,agent_id,connection_scope,conversation_id,epoch,tainted_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,1,NULL,?,?)`).run(scopeKey, v.user, v.owner, v.agent, v.scope, v.conversation, now, now);
      return sessionView(this.#db.query<SessionRow, [string]>("SELECT scope_key,epoch,tainted_at FROM sessions WHERE scope_key=?").get(scopeKey)!);
    });
  }

  /** Records the session scope an intake was routed into (first write wins; the scope key is a digest, never an id). */
  noteIntakeScope(intakeId: string, scopeKey: string): void {
    const id = uuid(intakeId), key = scopeKeyOf(scopeKey);
    this.#tx(() => { this.#db.query("UPDATE intake SET scope_key=COALESCE(scope_key,?) WHERE intake_id=?").run(key, id); });
  }

  /** Sets `tainted_at` once; a stale epoch (the session was reset since) changes nothing. Only `resetSession` ever clears it. */
  markSessionTainted(scopeKey: string, epoch: number): SessionView {
    const key = scopeKeyOf(scopeKey);
    const e = int(epoch, 1);
    return this.#tx((now) => {
      this.#db.query("UPDATE sessions SET tainted_at=?,updated_at=? WHERE scope_key=? AND epoch=? AND tainted_at IS NULL").run(now, now, key, e);
      const row = this.#db.query<SessionRow, [string]>("SELECT scope_key,epoch,tainted_at FROM sessions WHERE scope_key=?").get(key);
      if (!row) fail("NOT_FOUND");
      return sessionView(row);
    });
  }

  /** A new epoch: a new executor session key and a clean taint state. */
  resetSession(scopeKey: string): SessionView {
    const key = scopeKeyOf(scopeKey);
    return this.#tx((now) => {
      const changed = this.#db.query("UPDATE sessions SET epoch=epoch+1,tainted_at=NULL,updated_at=? WHERE scope_key=?").run(now, key).changes;
      if (changed === 0) fail("NOT_FOUND");
      return sessionView(this.#db.query<SessionRow, [string]>("SELECT scope_key,epoch,tainted_at FROM sessions WHERE scope_key=?").get(key)!);
    });
  }

  /** Read-only proof that this persisted scope was partitioned for a group shared identity. */
  sessionUsesSharedIdentity(scopeKey: string, connectionScope: string): boolean {
    const row = this.#db.query<{ connection_scope: string }, [string]>("SELECT connection_scope FROM sessions WHERE scope_key=?").get(scopeKey);
    const prefix = `${connectionScope}:group-shared-v1:`;
    return row !== null && row.connection_scope.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(row.connection_scope.slice(prefix.length));
  }

  getSession(scopeKey: string): SessionView | null {
    const key = scopeKeyOf(scopeKey);
    return this.#read(() => {
      const row = this.#db.query<SessionRow, [string]>("SELECT scope_key,epoch,tainted_at FROM sessions WHERE scope_key=?").get(key);
      return row ? sessionView(row) : null;
    });
  }

  // ---- read-only views (never include a body) ----
  getIntake(intakeId: string): IntakeView | null {
    const id = uuid(intakeId);
    return this.#read(() => {
      const row = this.#db.query<IntakeRow, [string]>(`SELECT ${INTAKE_COLS} FROM intake WHERE intake_id=?`).get(id);
      return row ? intakeView(row) : null;
    });
  }
  /** Host-only question text for quoting the asker in a group reply; views stay body-free. */
  intakeBody(intakeId: string): string | null {
    const id = uuid(intakeId);
    return this.#read(() => {
      const row = this.#db.query<{ body: string | null }, [string]>("SELECT body FROM intake WHERE intake_id=?").get(id);
      return row?.body ?? null;
    });
  }
  /** Host-only lookup also covers preparation before the coordinator settles admission. */
  findScheduleIntake(scheduleId: string, scheduledFor: number): IntakeView | null {
    const row = this.#db.query<IntakeRow, [string, number]>(`SELECT ${INTAKE_COLS} FROM intake WHERE json_extract(schedule_origin_json,'$.scheduleId')=? AND json_extract(schedule_origin_json,'$.scheduledFor')=? LIMIT 1`).get(scheduleId, scheduledFor);
    return row === null ? null : intakeView(row);
  }
  findKnowledgeIntake(source: { connectionScope: string; conversationId: string; messageId: string }, agent: { ownerAccountId: string; agentId: string; revision: number }): IntakeView | null {
    return this.#read(() => {
      const rows = this.#db.query<IntakeRow, [string, string, string, string, string, number]>(
        `SELECT ${INTAKE_COLS} FROM intake WHERE provider='dingtalk' AND connection_scope=? AND conversation_id=? AND message_id=?
          AND agent_owner_id=? AND agent_id=? AND agent_revision=? AND (state='claimed' OR outcome='task') LIMIT 2`)
        .all(source.connectionScope, source.conversationId, source.messageId, agent.ownerAccountId, agent.agentId, agent.revision);
      return rows.length === 1 ? intakeView(rows[0]!) : null;
    });
  }
  /** The `task` intake that admitted this request (null when none). */
  findIntakeByRequest(requestId: string): IntakeView | null {
    const id = uuid(requestId);
    return this.#read(() => {
      const row = this.#db.query<IntakeRow, [string]>(
        `SELECT ${INTAKE_COLS} FROM intake WHERE request_id=? AND outcome='task' ORDER BY received_at, rowid LIMIT 1`).get(id);
      return row ? intakeView(row) : null;
    });
  }
  /** The intake a sender's message of this exact id produced in one conversation (null when none); the identity `submitIntake` dedupes on. */
  findIntakeByMessage(input: { provider: ChannelProvider; sender: ChannelSender; conversationId: string; messageId: string; agentOwnerId: string; agentId: string }): IntakeView | null {
    const sourceKey = JSON.stringify([oneOf(input.provider, PROVIDERS), connectionScope(input.provider, sender(input.sender)), ident(input.conversationId), ident(input.messageId), uuid(input.agentOwnerId), ident(input.agentId)]);
    return this.#read(() => {
      const row = this.#db.query<IntakeRow, [string]>(`SELECT ${INTAKE_COLS} FROM intake WHERE source_key=?`).get(sourceKey);
      return row ? intakeView(row) : null;
    });
  }
  /** Accepted answers of this task, in receipt order; no unrelated conversation can be selected by recency. */
  listTaskReplies(requestId: string): IntakeView[] {
    const id = uuid(requestId);
    return this.#read(() => this.#db.query<IntakeRow, [string]>(
      `SELECT ${INTAKE_COLS} FROM intake WHERE request_id=? AND state='settled' AND outcome='reply' ORDER BY received_at, rowid`
    ).all(id).map(intakeView));
  }

  /** Actual public text written atomically with a successful delivery acknowledgement. */
  publicReply(intakeId: string): { body: string; sentAt: number } | null {
    const id = uuid(intakeId);
    return this.#read(() => {
      const row = this.#db.query<{ body: string; sent_at: number }, [string]>("SELECT body,sent_at FROM public_replies WHERE intake_id=?").get(id);
      return row ? { body: row.body, sentAt: row.sent_at } : null;
    });
  }

  /** Prior tasks from the exact public scene. Private bodies never leave the ledger. */
  conversationContextCandidates(intakeId: string, scopeKey: string): IntakeView[] {
    const id = uuid(intakeId), key = scopeKeyOf(scopeKey);
    return this.#read(() => {
      const current = this.#db.query<IntakeRow, [string]>("SELECT * FROM intake WHERE intake_id=?").get(id);
      if (!current || current.provider !== "dingtalk" || current.conversation_kind !== "group") return [];
      const since = this.#db.query<{ since: number }, [string]>("SELECT CASE WHEN epoch>1 THEN updated_at ELSE 0 END AS since FROM sessions WHERE scope_key=?").get(key)?.since ?? current.received_at;
      return this.#db.query<IntakeRow, [string, string, string, string, string, string, number, number, number, string]>(`SELECT ${INTAKE_COLS} FROM intake WHERE provider='dingtalk' AND conversation_kind='group' AND state='settled' AND outcome='task'
        AND connection_scope=? AND installation_id=? AND host_account_id=? AND conversation_id=? AND agent_owner_id=? AND agent_id=? AND agent_revision=?
        AND received_at>=? AND received_at<=? AND intake_id<>? ORDER BY received_at DESC,rowid DESC LIMIT 24`)
        .all(current.connection_scope, current.installation_id, current.host_account_id, current.conversation_id, current.agent_owner_id, current.agent_id, current.agent_revision, since, current.received_at, id).map(intakeView);
    });
  }

  listIntake(options: { limit: number; state?: IntakeState }): IntakeView[] {
    const o = obj(options, ["limit", "state"]);
    const limit = int(o.limit, 1, 1000);
    const state = o.state === undefined ? undefined : oneOf(o.state, ["queued", "claimed", "settled"] as const);
    return this.#read(() => {
      const rows = state === undefined
        ? this.#db.query<IntakeRow, [number]>(`SELECT ${INTAKE_COLS} FROM intake ORDER BY received_at DESC, rowid DESC LIMIT ?`).all(limit)
        : this.#db.query<IntakeRow, [string, number]>(`SELECT ${INTAKE_COLS} FROM intake WHERE state=? ORDER BY received_at DESC, rowid DESC LIMIT ?`).all(state, limit);
      return rows.map(intakeView);
    });
  }
  listDeliveries(options: { intakeId: string }): DeliveryView[] {
    const id = uuid(obj(options, ["intakeId"]).intakeId);
    return this.#read(() => this.#db.query<OutboxRow, [string]>(`SELECT ${OUTBOX_COLS} FROM outbox WHERE intake_id=? ORDER BY seq`).all(id).map(deliveryView));
  }
  /** One delivery by id; never includes a body. */
  getDelivery(deliveryId: string): DeliveryView | null {
    const id = uuid(deliveryId);
    return this.#read(() => {
      const row = this.#db.query<OutboxRow, [string]>(`SELECT ${OUTBOX_COLS} FROM outbox WHERE delivery_id=?`).get(id);
      return row ? deliveryView(row) : null;
    });
  }
  /**
   * Every intake a reference could name: the intake id, the DingTalk message id (`transport_event_id`), the correlation id or
   * the inbox id. A message can reach several Agents, so more than one row is possible. Newest first.
   */
  findIntakesByReference(reference: string, limit = 20): IntakeView[] {
    const ref = ident(reference);
    const bound = int(limit, 1, 200);
    return this.#read(() => this.#db.query<IntakeRow, [string, string, string, string, number]>(
      `SELECT ${INTAKE_COLS} FROM intake WHERE intake_id=? OR message_id=? OR correlation_id=? OR inbox_id=? ORDER BY received_at DESC, rowid DESC LIMIT ?`,
    ).all(ref, ref, ref, ref, bound).map(intakeView));
  }
  /** Records one send attempt of a delivery. `detail` and the codes are short tokens; anything else is dropped, never stored. */
  recordDeliveryAttempt(deliveryId: string, attempt: DeliveryAttemptInput): void {
    const id = uuid(deliveryId);
    const a = obj(attempt, ["attempt", "httpStatus", "dingtalkCode", "errorCode", "detail"]);
    const n = int(a.attempt, 0, 10_000);
    const http = a.httpStatus === undefined || a.httpStatus === null ? null : int(a.httpStatus, 100, 599);
    const token = (value: unknown, pattern: RegExp): string | null => typeof value === "string" && pattern.test(value) ? value : null;
    const provider = token(a.dingtalkCode, /^[A-Za-z0-9_.:-]{1,80}$/u);
    const error = token(a.errorCode, CODE);
    const detail = token(a.detail, /^[A-Za-z0-9_.:-]{1,120}$/u);
    this.#tx((now) => {
      this.#db.query("INSERT INTO delivery_attempts (delivery_id,attempt,at,http_status,dingtalk_code,error_code,detail) VALUES (?,?,?,?,?,?,?)")
        .run(id, n, now, http, provider, error, detail);
    });
  }
  /** Attempts of one delivery, or of every delivery of one intake, oldest first. */
  listDeliveryAttempts(options: { deliveryId: string } | { intakeId: string }): DeliveryAttemptView[] {
    const where = "deliveryId" in options ? "delivery_id=?" : "delivery_id IN (SELECT delivery_id FROM outbox WHERE intake_id=?)";
    const id = uuid("deliveryId" in options ? options.deliveryId : options.intakeId);
    return this.#read(() => this.#db.query<{ delivery_id: string; attempt: number; at: number; http_status: number | null; dingtalk_code: string | null; error_code: string | null; detail: string | null }, [string]>(
      `SELECT delivery_id,attempt,at,http_status,dingtalk_code,error_code,detail FROM delivery_attempts WHERE ${where} ORDER BY at, rowid`).all(id)
      .map(r => ({ deliveryId: r.delivery_id, attempt: r.attempt, at: r.at, httpStatus: r.http_status, dingtalkCode: r.dingtalk_code, errorCode: r.error_code, detail: r.detail })));
  }
  /**
   * Terminal deliveries (sent / failed) whose outcome has not been written to a trace yet, oldest first, with what the trace
   * writer needs from the intake. Workbench status cards are excluded: they are re-queued continuously and are not receipts.
   */
  pendingDeliveryTraces(limit: number): Array<{ delivery: DeliveryView; provider: ChannelProvider; installationId: string; userId: string | null; taskId: string | null }> {
    const bound = int(limit, 1, 1000);
    return this.#read(() => this.#db.query<OutboxRow & { i_provider: ChannelProvider; i_installation: string; i_user: string | null; i_request: string | null }, [number]>(
      `SELECT ${OUTBOX_COLS.split(",").map(c => `o.${c}`).join(",")}, i.provider AS i_provider, i.installation_id AS i_installation, i.user_id AS i_user, i.request_id AS i_request
         FROM outbox o JOIN intake i ON i.intake_id=o.intake_id
        WHERE o.traced_at IS NULL AND o.state IN ('sent','failed') AND o.dedupe_key NOT LIKE 'status:%'
        ORDER BY o.created_at, o.rowid LIMIT ?`).all(bound)
      .map(r => ({ delivery: deliveryView(r), provider: r.i_provider, installationId: r.i_installation, userId: r.i_user, taskId: r.request_id ?? r.i_request })));
  }
  /** Marks a terminal delivery as written to a trace; a re-queued delivery clears the mark again. */
  markDeliveryTraced(deliveryId: string): void {
    const id = uuid(deliveryId);
    this.#tx((now) => { this.#db.query("UPDATE outbox SET traced_at=? WHERE delivery_id=? AND traced_at IS NULL").run(now, id); });
  }

  /** Only terminal registration DMs without a group receipt. Read all ages, so restarts and busy groups cannot lose one. */
  pendingRegistrationReceipts(limit: number): Array<{ intakeId: string; sent: boolean; senderName: string }> {
    const bound = int(limit, 1, 1000);
    return this.#read(() => this.#db.query<{ intake_id: string; state: string; display_name: string }, [number]>(`
      SELECT d.intake_id, d.state, i.display_name FROM outbox d JOIN intake i ON i.intake_id=d.intake_id
      WHERE d.dedupe_key IN ('onboarding:private','registration_help:private') AND d.state IN ('sent','failed') AND i.conversation_kind='group'
        AND NOT EXISTS (SELECT 1 FROM outbox receipt WHERE receipt.intake_id=d.intake_id AND receipt.dedupe_key IN ('onboarding:receipt','registration_help:receipt'))
      ORDER BY d.created_at, d.rowid LIMIT ?`).all(bound).map(row => ({ intakeId: row.intake_id, sent: row.state === "sent", senderName: row.display_name })));
  }
  /** Only questions actually delivered privately to this exact authenticated sender can bridge back to a group task. */
  findPrivateQuestionIntakes(input: { sender: ChannelSender; hostAccountId: string; connectionId: string }): IntakeView[] {
    const s = input.sender;
    if (s.subjectKind !== "staff") return [];
    const args = [uuid(input.hostAccountId), ident(input.connectionId), ident(s.clientId), ident(s.corpId, true), ident(s.subjectId)];
    return this.#read(() => this.#db.query<IntakeRow, string[]>(`
      SELECT i.* FROM intake i WHERE i.provider='dingtalk' AND i.conversation_kind='group' AND i.outcome='task'
        AND i.host_account_id=? AND i.connection_id=? AND i.client_id=? AND i.corp_id=? AND i.subject_kind='staff' AND i.subject_id=?
        AND EXISTS (SELECT 1 FROM outbox o WHERE o.intake_id=i.intake_id AND o.kind='question'
          AND o.target_kind='direct' AND o.state='sent' AND o.recipient_subject_kind='staff' AND o.recipient_subject_id=i.subject_id)
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.intake_id=i.intake_id AND o.kind IN ('result','failure'))
      ORDER BY i.received_at DESC LIMIT 20`).all(...args).map(intakeView));
  }

  /** The most recent settled intake rows (up to 20, newest first) for exactly this sender, conversation and Agent. */
  findOpenIntakeBySender(input: FindSenderInput): IntakeView[] {
    const f = obj(input, ["clientId", "corpId", "subjectKind", "subjectId", "conversationId", "agentOwnerId", "agentId"]);
    const args = [ident(f.clientId), ident(f.corpId, true), oneOf(f.subjectKind, SUBJECT_KINDS), ident(f.subjectId),
      ident(f.conversationId), uuid(f.agentOwnerId), ident(f.agentId)];
    return this.#read(() => this.#db.query<IntakeRow, string[]>(
      `SELECT ${INTAKE_COLS} FROM intake WHERE state='settled' AND outcome IS NOT 'pending_binding' AND client_id=? AND corp_id=? AND subject_kind=? AND subject_id=?
         AND conversation_id=? AND agent_owner_id=? AND agent_id=? ORDER BY updated_at DESC, rowid DESC LIMIT 20`,
    ).all(...args).map(intakeView));
  }

  /** R4: the newest intake of one DingTalk staff identity (a direct chat first), the anchor for a DM that has no message of its own. */
  latestIntakeOfStaff(identity: { clientId: string; corpId: string; subjectId: string }): IntakeView | null {
    const args = [ident(identity.clientId), ident(identity.corpId, true), ident(identity.subjectId)];
    return this.#read(() => {
      const row = this.#db.query<IntakeRow, string[]>(
        `SELECT ${INTAKE_COLS} FROM intake WHERE provider='dingtalk' AND client_id=? AND corp_id=? AND subject_kind='staff' AND subject_id=?
         ORDER BY (conversation_kind='direct') DESC, received_at DESC, rowid DESC LIMIT 1`,
      ).get(...args);
      return row === null || row === undefined ? null : intakeView(row);
    });
  }

  countOpenDelegated(installationId: string, exceptIntakeId: string): number {
    const installation = ident(installationId);
    const except = uuid(exceptIntakeId);
    return this.#read(() => this.#db.query<{ n: number }, [string, string, number]>(`
      SELECT COUNT(*) AS n FROM intake i WHERE i.provider='workbench' AND i.installation_id=? AND i.capability_source_json IS NOT NULL AND i.outcome='task'
        AND i.intake_id<>? AND i.updated_at>?
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.intake_id=i.intake_id AND o.dedupe_key IN ('result','failure'))
        AND NOT EXISTS (SELECT 1 FROM stream_record s WHERE s.intake_id=i.intake_id AND s.mode='streaming' AND s.terminal_version IS NOT NULL)`)
      .get(installation, except, this.#now() - OPEN_DELEGATED_WINDOW_MS)?.n ?? 0);
  }

  /** Deletes settled intake rows last updated more than `olderThanMs` ago, with their (all terminal) deliveries. */
  prune(options: { olderThanMs: number }): { intake: number; deliveries: number } {
    const older = int(obj(options, ["olderThanMs"]).olderThanMs, 0);
    return this.#tx((now) => {
      const eligible = `SELECT i.intake_id FROM intake i WHERE i.state='settled' AND i.updated_at<=?
        AND NOT (i.outcome='pending_binding' AND i.expires_at>?)
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.intake_id=i.intake_id AND o.state IN ('queued','sending'))`;
      const cutoff = now - older;
      this.#db.query(`DELETE FROM delivery_attempts WHERE delivery_id IN (SELECT delivery_id FROM outbox WHERE intake_id IN (${eligible}))`).run(cutoff, now);
      const deliveries = this.#db.query(`DELETE FROM outbox WHERE intake_id IN (${eligible})`).run(cutoff, now).changes;
      const intake = this.#db.query(`DELETE FROM intake WHERE intake_id IN (${eligible})`).run(cutoff, now).changes;
      this.#db.query("DELETE FROM decision WHERE state='settled' AND updated_at<=?").run(cutoff);
      // Tail rows leave with their stream_record (ON DELETE CASCADE); settled ones of a kept stream have no text left to protect and age out here.
      this.#db.query("DELETE FROM stream_tail WHERE state IN ('sent','failed') AND updated_at<=?").run(cutoff);
      return { intake, deliveries };
    });
  }
}
