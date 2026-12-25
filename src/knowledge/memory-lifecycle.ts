import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import type {
  ConversationMessageRecord,
  DynamicKnowledgeCandidate,
  DynamicKnowledgeKind,
} from "../workspaces/workspace-store.ts";
import {
  isHumanOrigin,
  matchTombstone,
  memoryDigest,
  normalizeMemoryText,
  tombstoneKey,
  type TombstoneKey,
} from "./memory-tombstones.ts";
import { scanForSecrets } from "../../node_modules/@aerie/agent-core/src/memory-port/secret-scan.ts";
import { aliasTerms, indexTerms } from "./tokenizer.ts";
import { enqueueMemoryCommand } from "./memory-outbox.ts";
import { MemoryDigestStore } from "./memory-digest-store.ts";
import {
  authorizeConfirm,
  storedSourceClass,
  isSensitiveContent,
  unsupportedByBotOnlySources,
  type InstallationKind,
  type MemoryKind,
  type MemoryUse,
} from "./memory-policy.ts";

/**
 * Unified memory lifecycle (plan 2.10.2 M2-b). Every write to
 * dynamic_candidates goes through this service: automatic proposals,
 * group commands, console and CLI. Each mutation runs in one IMMEDIATE
 * workspace transaction that also writes tombstones and an audit event.
 */

const DAY_MS = 24 * 60 * 60 * 1_000;
export const UNCONFIRMED_TTL_MS = 30 * DAY_MS;
/** M3 (P0-7): an observation learned in a personal store lives this long, renewed by every injection or tool read. */
export const PERSONAL_OBSERVATION_TTL_MS = 90 * DAY_MS;
/** M3 (P0-4): active entries a personal store keeps; over it the oldest observations are retired. */
export const PERSONAL_MAX_ACTIVE = 2_000;
/** How often an entry is offered to the alias model before it is left without aliases. */
export const ALIAS_MAX_ATTEMPTS = 3;
export const JOURNAL_SUMMARY_RETENTION_MS = 30 * DAY_MS;
const SHORT_TEXT = 4;

export type MemoryActorRole = "operator" | "steward" | "member" | "host";
/** "host" = the VoxLoom host itself (outcome memory); it may only touch rows it wrote (origin host_outcome). */
export type MemoryVia = "group" | "cli" | "console" | "host";

export interface MemoryActor {
  actorId: string | null;
  role: MemoryActorRole;
  via: MemoryVia;
  /**
   * M3: the installation's current stewards (installation_memory_stewards),
   * supplied by group surfaces. It decides whether a group confirmer was a
   * steward (plan: "M3 起按 installation_memory_stewards 判断").
   */
  stewards?: ReadonlySet<string>;
}

/** Confirmation authority belongs to people: the host actor never confirms anything. */
export function humanActor(actor: MemoryActor): MemoryActor & { role: "operator" | "steward" | "member" } {
  if (actor.role === "host") throw new MemoryLifecycleError("forbidden", "host_actor_cannot_confirm");
  return actor as MemoryActor & { role: "operator" | "steward" | "member" };
}

/** Host-generated outcome rows are written, revised and retired by this actor only. */
export const HOST_OUTCOME_ACTOR: MemoryActor = { actorId: null, role: "host", via: "host" };
export const HOST_OUTCOME_ORIGIN = "host_outcome";
/** P1-1: facts extracted by the cheap model after a personal run; written only into personal stores, activated without human source rows. */
export const EXTRACTOR_ORIGIN = "extractor";
/**
 * Group chat G3: the origin of an L2 entry the Dream promoted from a group (`group:<groupId>`). Like an extracted fact it is written by the
 * host, not by a human source row, so it may start as an observation; it lives only in personal stores.
 */
export const GROUP_ORIGIN_PREFIX = "group:";
export const groupOrigin = (groupId: string): string => `${GROUP_ORIGIN_PREFIX}${groupId}`;
export const isGroupOrigin = (origin: string): boolean => origin.startsWith(GROUP_ORIGIN_PREFIX);

export type FactType = "fact" | "preference" | "procedure" | "episode" | "decision";

/** P1-5: names of credential shapes found in the text (never the matches); empty = clean. */
export function secretRules(title: string, content: string): string[] {
  return [...new Set(scanForSecrets(`${title}\n${content}`).map(finding => finding.rule))];
}

/** Digest of a statement after normalization, the identity of an atomic fact. */
export function statementDigest(statement: string): string {
  return memoryDigest(normalizeMemoryText(statement));
}

export type LifecycleAction = "retire" | "supersede" | "restore" | "edit" | "forget";

/** B2: what happened to an injected memory (workspace 31 `memory_usage_signals`). */
export type UsageSignal = "cited" | "ignored" | "corrected" | "confirmed";
export interface UsageCounts { cited: number; ignored: number; corrected: number; confirmed: number }
export function emptyUsageCounts(): UsageCounts { return { cited: 0, ignored: 0, corrected: 0, confirmed: 0 }; }

export type MemoryStatus = "pending" | "active" | "rejected" | "retired" | "superseded" | "forgotten";
export type MemoryTier = "confirmed" | "observation" | "legacy_auto";

export interface MemoryEntry extends DynamicKnowledgeCandidate {
  tier: MemoryTier | null;
  use: "profile" | "retrieval";
  scope: "group" | "member";
  subjectActorId: string | null;
  origin: string;
  proposerActorId: string | null;
  confirmedByActorId: string | null;
  confirmedVia: MemoryVia | null;
  supersedesCandidateId: string | null;
  restoredFrom: string | null;
  contentForm: "summary" | "transcript";
  expiresAt: number | null;
  contentRevisedAt: number | null;
  deactivatedAt: number | null;
  sourceRefs: SourceRef[];
  /** Human actor id of the single source (or the first human actor); null when none. */
  claimedBy: string | null;
  /** `multi_source`: at least two distinct human inbound actors support the entry. */
  verified: "multi_source" | null;
  /** P1-1 atomic fact type; null for rows written before workspace 29. */
  factType: FactType | null;
  subject: string | null;
  validFrom: number | null;
  validUntil: number | null;
  confidence: number | null;
  /** P1-5: matched the sensitive lexicon in a personal store; injected only into the owner's own runs. */
  sensitive: boolean;
  useCount: number;
  lastUsedAt: number | null;
  statementDigest: string | null;
  /** Verified support for an extracted fact (stored in `evidence_excerpt`, cleared with the statement); null when none was recorded. */
  evidence: MemoryEvidence | null;
}

/** `user_message`: a verbatim quote of the user's own words; `outline`: the host-recorded way the task was done. */
export interface MemoryEvidence { source: "user_message" | "outline"; quote: string }

function parseEvidence(raw: string | undefined): MemoryEvidence | null {
  if (raw === undefined || raw === "") return null;
  try {
    const value = JSON.parse(raw) as { source?: unknown; quote?: unknown };
    if ((value.source === "user_message" || value.source === "outline") && typeof value.quote === "string") return { source: value.source, quote: value.quote };
  } catch { /* legacy or foreign text: no evidence */ }
  return null;
}

export interface SourceRef {
  message_id: string;
  actor_id: string;
  actor_kind: "human" | "bot" | "unknown";
  message_type: string;
  expires_at: number;
}

export class MemoryLifecycleError extends Error {
  constructor(
    readonly code:
      | "not_found" | "forbidden" | "revision_conflict" | "expired" | "invalid_state"
      | "transcript_requires_edit" | "needs_operator" | "forgotten_cannot_restore"
      | "tombstoned" | "invalid_input" | "secret_detected" | "needs_steward" | "profile_requires_steward" | "retrieval_only",
    message: string,
    readonly audit?: { action: string; candidateId: string; actor: MemoryActor },
  ) {
    super(message);
    this.name = "MemoryLifecycleError";
  }
}

export interface AuthorizationTarget {
  scope: "group" | "member";
  use: "profile" | "retrieval";
  tier: MemoryTier | null;
  confirmedVia: MemoryVia | null;
  proposerActorId: string | null;
  confirmedByActorId: string | null;
  /** M3: the group confirmer is a current steward. */
  confirmedBySteward?: boolean;
  /** Needed by the host actor, which may only touch origin host_outcome rows. */
  origin?: string;
  /** The store is a person x agent store (owner governance); absent = group/installation store. */
  personal?: boolean;
}

/**
 * The lifecycle authorization matrix. It never delegates to confirmation
 * authority. Before M3 there are no stewards distinct from operators; the
 * "steward" role is accepted so M3 can supply it without changing callers.
 */
export function authorizeLifecycle(
  action: LifecycleAction,
  target: AuthorizationTarget,
  actor: MemoryActor,
): { allowed: boolean; reason: string } {
  if (actor.role === "host") {
    return target.origin === HOST_OUTCOME_ORIGIN && (action === "retire" || action === "supersede")
      ? { allowed: true, reason: "host_outcome" }
      : { allowed: false, reason: "host_actor_limited_to_outcome_rows" };
  }
  if (target.scope === "member") {
    // Member rows are never written in group installations; only the operator
    // may process leftovers (forget-subject).
    return actor.role === "operator" && action === "forget"
      ? { allowed: true, reason: "operator" }
      : { allowed: false, reason: "member_scope" };
  }
  if (action === "forget") {
    // A personal store belongs to one person: its steward (the owner) may forget their own entries (design 15.3, P0-2).
    if (actor.role === "operator") return { allowed: true, reason: "operator" };
    if (actor.role === "steward" && target.personal === true) return { allowed: true, reason: "personal_owner" };
    return { allowed: false, reason: "forget_requires_operator" };
  }
  if (actor.role === "operator" || actor.role === "steward") return { allowed: true, reason: actor.role };
  if (action === "edit") return { allowed: false, reason: "edit_requires_steward" };
  if (target.tier === "observation" || target.tier === "legacy_auto") {
    return { allowed: false, reason: "automatic_tier_requires_steward" };
  }
  if (target.use === "profile") return { allowed: false, reason: "profile_requires_steward" };
  // Only a member-confirmed retrieval entry is open to its own proposer or
  // confirmer. Legacy rows with an unknown confirmer stay restricted, and so
  // do entries a steward confirmed in the group (M3).
  if (target.confirmedVia !== "group" || target.confirmedBySteward === true) return { allowed: false, reason: "confirmed_by_steward" };
  const own = actor.actorId !== null &&
    (actor.actorId === target.proposerActorId || actor.actorId === target.confirmedByActorId);
  return own ? { allowed: true, reason: "own_member_entry" } : { allowed: false, reason: "not_proposer_or_confirmer" };
}

export interface LearningGate {
  /** Frozen source epoch of the input; null when it cannot be determined. */
  sourceForgetEpoch: number | null;
  /** Human sources that must not be in X(current); any hit rejects the write. */
  requiredSourceMessageIds?: readonly string[];
}

export interface CreateMemoryInput {
  origin: string;
  sourceRuntimeRunId: string;
  kind?: MemoryKind;
  scope?: "group" | "member";
  /** Group installations never store preferences (plan "附加规则"); default group. */
  installationKind?: InstallationKind;
  title: string;
  content: string;
  sourceMessageIds?: readonly string[];
  proposerActorId?: string | null;
  createdByAgentId?: string | null;
  contentForm?: "summary" | "transcript";
  /** L7: required for every origin except operator. */
  learning: LearningGate | null;
  /** Automatic activation (Dream observation) or operator activation. */
  activate?: { tier: "observation" | "confirmed"; actor?: MemoryActor; use?: MemoryUse };
  /** An observation that was already active in this account owner's own store on another machine: its provenance stayed there with the messages. */
  provenElsewhere?: true;
  /** Content-gate verdict of an automatic-observation cell, recorded in the create audit. */
  autoSediment?: string;
  /** Explicit restore of a tombstoned body (human origins only). */
  restore?: boolean;
  /** P1-1 atomic fact metadata (personal line). */
  factType?: FactType;
  subject?: string | null;
  validUntil?: number | null;
  confidence?: number | null;
  statementDigest?: string | null;
  /** Verified support for an extracted fact; the quote goes through the same secret scan as the body. */
  evidence?: MemoryEvidence | null;
  createdAt: number;
}

export type CreateMemoryResult =
  | { outcome: "created"; entry: MemoryEntry }
  | { outcome: "existing"; entry: MemoryEntry }
  | { outcome: "needs_restore"; tombstonedCandidateId: string; shortCode: string | null }
  | {
      outcome: "suppressed";
      reason: "duplicate" | "tombstone" | "stale_forget_epoch" | "unknown_forget_epoch" | "excluded_source" | "scope_rejected" | "replayed"
        | "unsupported_source" | "secret_detected";
    };

export interface ForgetReport {
  forgetId: string;
  candidateId: string;
  forgetEpoch: number;
  related: Array<{ candidate_id: string; revision: number }>;
  scanStatus: "scanned" | "skipped_short_text";
  sourceStatus: "excluded" | "no_sources";
  createdAt: number;
}

export interface ForgetResult {
  forgetId: string;
  forgetEpoch: number;
  report: ForgetReport;
  forgotten: string[];
}

export interface CascadeFromResult {
  forgetId: string | null;
  forgotten: string[];
  skippedChanged: string[];
  skippedForgotten: string[];
  skippedForbidden: string[];
}

/**
 * M3: another store's forgotten sources, mapped onto this store's copies of the same conversation. Message ids differ per
 * store, so the link is the inbox (inbound request, its `control:<inbox>` receipt) and the Runtime run (the answer).
 */
export interface SourceExclusions {
  epoch: number;
  messageIds: ReadonlySet<string>;
  inboxIds: ReadonlySet<string>;
  runtimeRunIds: ReadonlySet<string>;
}

export type AlsoExclude = Partial<Pick<SourceExclusions, "messageIds" | "inboxIds" | "runtimeRunIds">>;

export interface LearningSnapshot {
  epoch: number;
  excluded: ReadonlySet<string>;
  messages: ConversationMessageRecord[];
  excludedCount: number;
}

export interface CandidateRow {
  short_code: string;
  candidate_id: string;
  source_runtime_run_id: string;
  kind: MemoryKind;
  source_message_ids_json: string;
  title: string;
  content: string;
  content_digest: string;
  title_digest: string;
  evidence_excerpt?: string;
  content_form: "summary" | "transcript";
  status: MemoryStatus;
  tier: MemoryTier | null;
  use: "profile" | "retrieval";
  scope: "group" | "member";
  subject_actor_id: string | null;
  origin: string;
  proposer_actor_id: string | null;
  confirmed_by_actor_id: string | null;
  confirmed_via: MemoryVia | null;
  /** Codex D1 (safer default): the confirmer's role frozen at confirmation; NULL for rows confirmed before it existed. */
  confirmed_role?: MemoryActorRole | null;
  created_by_agent_id: string | null;
  supersedes_candidate_id: string | null;
  restored_from: string | null;
  source_refs_json: string;
  expires_at: number | null;
  revision: number;
  content_revised_at: number | null;
  deactivated_at: number | null;
  created_at: number;
  updated_at: number;
  activated_at: number | null;
  claimed_by?: string | null;
  verified?: "multi_source" | null;
  fact_type?: FactType | null;
  subject?: string | null;
  valid_from?: number | null;
  valid_until?: number | null;
  confidence?: number | null;
  sensitive?: number;
  use_count?: number;
  last_used_at?: number | null;
  statement_digest?: string | null;
}

interface MessageRow {
  message_id: string;
  retention_key: string | null;
  inbox_id: string | null;
  runtime_run_id: string | null;
  direction: "inbound" | "assistant";
  message_type: string;
  actor_id: string;
  actor_kind: "human" | "bot" | "unknown";
  actor_display_name: string;
  text: string;
  occurred_at: number;
  recorded_at: number;
  expires_at: number;
  source_forget_epoch: number | null;
}

interface TombstoneRow {
  tombstone_id: string;
  content_digest: string;
  title_digest: string;
  terms_signature: string;
  reason: "rejected" | "retired" | "superseded" | "edited" | "forgotten";
  candidate_id: string;
}

function rawDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function entryFromRow(row: CandidateRow): MemoryEntry {
  return {
    candidateId: row.candidate_id,
    shortCode: row.short_code,
    sourceRuntimeRunId: row.source_runtime_run_id,
    kind: row.kind,
    sourceMessageIds: JSON.parse(row.source_message_ids_json) as string[],
    title: row.title,
    content: row.content,
    contentDigest: row.content_digest,
    status: row.status,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activatedAt: row.activated_at,
    tier: row.tier,
    use: row.use,
    scope: row.scope,
    subjectActorId: row.subject_actor_id,
    origin: row.origin,
    proposerActorId: row.proposer_actor_id,
    confirmedByActorId: row.confirmed_by_actor_id,
    confirmedVia: row.confirmed_via,
    supersedesCandidateId: row.supersedes_candidate_id,
    restoredFrom: row.restored_from,
    contentForm: row.content_form,
    expiresAt: row.expires_at,
    contentRevisedAt: row.content_revised_at,
    deactivatedAt: row.deactivated_at,
    sourceRefs: JSON.parse(row.source_refs_json) as SourceRef[],
    claimedBy: row.claimed_by ?? null,
    verified: row.verified ?? null,
    factType: row.fact_type ?? null,
    subject: row.subject ?? null,
    validFrom: row.valid_from ?? null,
    validUntil: row.valid_until ?? null,
    confidence: row.confidence ?? null,
    sensitive: (row.sensitive ?? 0) === 1,
    useCount: row.use_count ?? 0,
    lastUsedAt: row.last_used_at ?? null,
    statementDigest: row.statement_digest ?? null,
    evidence: parseEvidence(row.evidence_excerpt),
  };
}

function messageFromRow(row: MessageRow): ConversationMessageRecord {
  return {
    messageId: row.message_id,
    retentionKey: row.retention_key,
    inboxId: row.inbox_id,
    runtimeRunId: row.runtime_run_id,
    direction: row.direction,
    messageType: row.message_type,
    actorId: row.actor_id,
    actorDisplayName: row.actor_display_name,
    text: row.text,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    expiresAt: row.expires_at,
  };
}

const CHRONOLOGICAL = `ORDER BY recorded_at, CASE direction WHEN 'inbound' THEN 0 ELSE 1 END, message_id`;

/** Entries worth describing: what a model may be shown. Sensitive text is not sent out again just to index it. */
export function aliasEligible(entry: MemoryEntry, now: number): boolean {
  return entry.status === "active" && !entry.sensitive && entry.factType !== "episode" && entry.kind !== "outcome" && entry.contentForm !== "transcript"
    && (entry.expiresAt === null || entry.expiresAt > now) && (entry.validUntil === null || entry.validUntil > now);
}

export interface MemoryListFilter {
  status?: MemoryStatus;
  origin?: string;
  tier?: MemoryTier;
}

/**
 * Codex review D1, safer default pending the owner's written decision: who
 * confirmed an entry is a historical fact. The confirmer's role is frozen
 * when the entry is confirmed, and later changes to the steward list neither
 * widen nor narrow what ordinary members may do with it. Only an entry
 * frozen as confirmed by an ordinary member in the group is open to its own
 * proposer or confirmer; an unknown role (rows confirmed before the freeze)
 * is treated as privileged, i.e. closed.
 */
function confirmedByPrivileged(row: { confirmed_via: MemoryVia | null; confirmed_role?: MemoryActorRole | null }): boolean {
  return row.confirmed_via === "group" && row.confirmed_role !== "member";
}

export type SkillCandidateState = "pending" | "promoted" | "dismissed" | "reverted";
export type SkillCandidateKind = "new" | "revision";
export interface SkillCandidate {
  candidateId: string; createdAt: number; name: string; description: string; body: string;
  sourceIds: string[]; state: SkillCandidateState; promotedAt: number | null;
  /** C3: 'revision' drafts propose a new body for the installed skill `targetSkill`; `reason` is what the user corrected. */
  kind: SkillCandidateKind; targetSkill: string | null; reason: string | null;
  /** The SKILL.md that adoption replaced (revisions only, set at promotion). */
  previousMarkdown: string | null;
}
interface SkillCandidateRow {
  candidate_id: string; created_at: number; name: string; description: string; body: string;
  source_ids_json: string; state: SkillCandidateState; promoted_at: number | null;
  kind: SkillCandidateKind; target_skill: string | null; reason: string | null; previous_markdown: string | null;
}
function skillCandidateFromRow(row: SkillCandidateRow): SkillCandidate {
  return { candidateId: row.candidate_id, createdAt: row.created_at, name: row.name, description: row.description, body: row.body,
    sourceIds: JSON.parse(row.source_ids_json) as string[], state: row.state, promotedAt: row.promoted_at,
    kind: row.kind, targetSkill: row.target_skill, reason: row.reason, previousMarkdown: row.previous_markdown };
}

export class MemoryLifecycleService {
  readonly #db: Database;
  readonly #installationId: string;
  readonly #now: () => number;
  readonly #shortCode: (db: Database) => string;
  readonly #personal: () => boolean;
  /** Test seam: observes the arguments of every L7 gate evaluation (all instances). */
  /**
   * Forget propagation (M4): a personal store registers a hook (by its installation id) that is called after a committed forget with
   * the ids of the erased entries, so rows migrated in from a DM installation are forgotten at their source too.
   */
  static readonly forgetPropagators = new Map<string, (candidateIds: readonly string[]) => void>();
  /** M4: a forget of a sealed (migrated-out) row in an installation store, by that installation id; forwards the ids to the person's store. */
  static readonly sourceForgetPropagators = new Map<string, Map<string, (candidateIds: readonly string[]) => void>>();
  static onLearningGate: ((sourceForgetEpoch: number | null, currentEpoch: number) => void) | undefined;

  constructor(db: Database, installationId: string, now: () => number, shortCode: (db: Database) => string, personal: () => boolean = () => false) {
    this.#personal = personal;
    this.#db = db;
    this.#installationId = installationId;
    this.#now = now;
    this.#shortCode = shortCode;
  }

  get installationId(): string {
    return this.#installationId;
  }

  // ---- forget epoch, exclusions and learning snapshots (L1, L2) ----

  forgetEpoch(): number {
    const row = this.#db.query("SELECT forget_epoch FROM dream_state WHERE singleton=1").get() as { forget_epoch: number } | null;
    return row === null ? 0 : Number(row.forget_epoch);
  }

  #exclusions(epoch: number): Set<string> {
    return new Set((this.#db.query("SELECT message_id FROM forget_source_exclusions WHERE forget_epoch<=?")
      .all(epoch) as { message_id: string }[]).map(r => r.message_id));
  }

  /** The forgotten sources at the current epoch (one read transaction), with the inbox/run each belongs to. */
  sourceExclusions(): SourceExclusions {
    return this.#db.transaction(() => {
      const epoch = this.forgetEpoch();
      const messageIds = this.#exclusions(epoch);
      const inboxIds = new Set<string>();
      const runtimeRunIds = new Set<string>();
      // M3: receipts that disclosed a forgotten entry; they stay excluded after the receipt rows themselves are gone.
      for (const row of this.#db.query("SELECT inbox_id,runtime_run_id FROM forget_disclosure_exclusions WHERE forget_epoch<=?").all(epoch) as Array<{ inbox_id: string; runtime_run_id: string }>) {
        inboxIds.add(row.inbox_id);
        runtimeRunIds.add(row.runtime_run_id);
      }
      const find = this.#db.query("SELECT inbox_id, runtime_run_id FROM conversation_messages WHERE message_id=?");
      for (const id of messageIds) {
        const row = find.get(id) as { inbox_id: string | null; runtime_run_id: string | null } | null;
        if (row === null) continue;
        if (row.inbox_id !== null) { inboxIds.add(row.inbox_id); runtimeRunIds.add(`control:${row.inbox_id}`); }
        if (row.runtime_run_id !== null) runtimeRunIds.add(row.runtime_run_id);
      }
      return { epoch, messageIds, inboxIds, runtimeRunIds };
    })();
  }

  static #alsoExcluded(row: { message_id: string; inbox_id: string | null; runtime_run_id: string | null }, also: AlsoExclude | undefined): boolean {
    if (also === undefined) return false;
    return (also.messageIds?.has(row.message_id) ?? false)
      || (row.inbox_id !== null && (also.inboxIds?.has(row.inbox_id) ?? false))
      || (row.runtime_run_id !== null && (also.runtimeRunIds?.has(row.runtime_run_id) ?? false));
  }

  /** L2 (a)(b)(c): X(n), assistant rows from an older epoch, and assistant rows of unknown epoch. */
  static admissible(row: { message_id: string; direction: string; source_forget_epoch: number | null }, epoch: number, excluded: ReadonlySet<string>): boolean {
    if (excluded.has(row.message_id)) return false;
    if (row.direction !== "assistant") return true;
    return row.source_forget_epoch !== null && row.source_forget_epoch >= epoch;
  }

  /**
   * L1: the epoch, X(n) and the messages are read in one read transaction and
   * filtered in memory. `limit` bounds the window before filtering, matching
   * the existing "recent N messages" windows.
   */
  learningSnapshot(input: { limit?: number; excludeInboxId?: string; where?: "all" | "coding_context"; alsoExclude?: AlsoExclude } = {}): LearningSnapshot {
    return this.#db.transaction(() => {
      const epoch = this.forgetEpoch();
      const excluded = this.#exclusions(epoch);
      const limit = input.limit ?? 12;
      const filter = input.where === "coding_context"
        ? "WHERE direction='assistant' AND message_type='coding_context'"
        : "";
      const rows = this.#db.query(`SELECT * FROM (
          SELECT * FROM conversation_messages ${filter}
          ORDER BY recorded_at DESC, CASE direction WHEN 'inbound' THEN 0 ELSE 1 END DESC, message_id DESC
          LIMIT ?) ${CHRONOLOGICAL}`).all(limit) as MessageRow[];
      const window = input.excludeInboxId === undefined ? rows : rows.filter(r => r.inbox_id !== input.excludeInboxId);
      const kept = window.filter(r => MemoryLifecycleService.admissible(r, epoch, excluded)
        && !MemoryLifecycleService.#alsoExcluded(r, input.alsoExclude));
      return { epoch, excluded, messages: kept.map(messageFromRow), excludedCount: window.length - kept.length };
    })();
  }

  /** L1 for Dream: one chunk's messages at the current epoch. */
  chunkSnapshot(range: { startRecordedAt: number; startMessageId: string; endRecordedAt: number; endMessageId: string }): LearningSnapshot & { all: ConversationMessageRecord[]; refs: SourceRef[] } {
    return this.#db.transaction(() => {
      const epoch = this.forgetEpoch();
      const excluded = this.#exclusions(epoch);
      const rows = this.#db.query(`SELECT * FROM conversation_messages
        WHERE (recorded_at > ?1 OR (recorded_at = ?1 AND message_id >= ?2))
          AND (recorded_at < ?3 OR (recorded_at = ?3 AND message_id <= ?4))
        ${CHRONOLOGICAL}`)
        .all(range.startRecordedAt, range.startMessageId, range.endRecordedAt, range.endMessageId) as MessageRow[];
      const kept = rows.filter(r => MemoryLifecycleService.admissible(r, epoch, excluded));
      return {
        epoch, excluded,
        all: rows.map(messageFromRow),
        messages: kept.map(messageFromRow),
        excludedCount: rows.length - kept.length,
        refs: kept.map(r => ({ message_id: r.message_id, actor_id: r.actor_id, actor_kind: r.actor_kind,
          message_type: r.message_type, expires_at: r.expires_at })),
      };
    })();
  }

  messageSourceEpoch(messageId: string): number | null | undefined {
    const row = this.#db.query("SELECT source_forget_epoch FROM conversation_messages WHERE message_id=?")
      .get(messageId) as { source_forget_epoch: number | null } | null;
    return row === null ? undefined : row.source_forget_epoch;
  }

  // ---- reads ----

  get(candidateId: string): MemoryEntry | null {
    const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE candidate_id=?").get(candidateId) as CandidateRow | null;
    return row === null ? null : entryFromRow(row);
  }

  /** M6 replay: the entry an idempotent writer (run, call) already created. */
  bySourceRuntimeRunId(sourceRuntimeRunId: string): MemoryEntry | null {
    const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE source_runtime_run_id=?").get(sourceRuntimeRunId) as CandidateRow | null;
    return row === null ? null : entryFromRow(row);
  }

  getByShortCode(shortCode: string): MemoryEntry | null {
    const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE short_code=?").get(shortCode.trim().toUpperCase()) as CandidateRow | null;
    return row === null ? null : entryFromRow(row);
  }

  list(filter: MemoryListFilter = {}): MemoryEntry[] {
    const rows = this.#db.query(`SELECT * FROM dynamic_candidates
      WHERE (?1 IS NULL OR status=?1) AND (?2 IS NULL OR origin=?2) AND (?3 IS NULL OR tier=?3)
      ORDER BY created_at,candidate_id`).all(filter.status ?? null, filter.origin ?? null, filter.tier ?? null) as CandidateRow[];
    return rows.map(entryFromRow);
  }

  /** M2-c/M2-d: what a group may see; expired rows are invisible before cleanup runs. */
  listVisible(now: number, statuses: readonly MemoryStatus[] = ["active"]): MemoryEntry[] {
    const placeholders = statuses.map(() => "?").join(",");
    return (this.#db.query(`SELECT * FROM dynamic_candidates
      WHERE scope='group' AND status IN (${placeholders}) AND (expires_at IS NULL OR expires_at>?)
      ORDER BY created_at,candidate_id`).all(...statuses, now) as CandidateRow[]).map(entryFromRow);
  }

  audits(): Array<{ action: string; outcome: string; reason: string; candidateId: string | null; actorId: string | null; detail: Record<string, unknown> }> {
    return (this.#db.query("SELECT * FROM memory_audit_events ORDER BY sequence").all() as Array<{
      action: string; outcome: string; reason: string; candidate_id: string | null; actor_id: string | null; detail_json: string;
    }>).map(r => ({ action: r.action, outcome: r.outcome, reason: r.reason, candidateId: r.candidate_id, actorId: r.actor_id,
      detail: JSON.parse(r.detail_json) as Record<string, unknown> }));
  }

  #audit(action: string, outcome: "applied" | "rejected", input: { reason?: string; candidateId?: string | null; actor?: MemoryActor | null; detail?: Record<string, unknown> }): void {
    this.#db.query(`INSERT INTO memory_audit_events(action,outcome,reason,candidate_id,actor_id,actor_role,via,detail_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(action, outcome, input.reason ?? "", input.candidateId ?? null,
      input.actor?.actorId ?? null, input.actor?.role ?? null, input.actor?.via ?? null,
      JSON.stringify(input.detail ?? {}), this.#now());
  }

  // ---- P2-4 skill candidates (personal stores; table `memory_skill_candidates`) -------------------------------------------------

  skillCandidates(state?: SkillCandidateState): SkillCandidate[] {
    const rows = this.#db.query("SELECT * FROM memory_skill_candidates WHERE (?1 IS NULL OR state=?1) ORDER BY created_at,candidate_id").all(state ?? null) as SkillCandidateRow[];
    return rows.map(skillCandidateFromRow);
  }

  skillCandidate(candidateId: string): SkillCandidate | null {
    const row = this.#db.query("SELECT * FROM memory_skill_candidates WHERE candidate_id=?").get(candidateId) as SkillCandidateRow | null;
    return row === null ? null : skillCandidateFromRow(row);
  }

  /** Inserts a pending draft; a draft whose source set (or name) already exists in any state is not made again. Returns null then. */
  addSkillCandidate(input: { name: string; description: string; body: string; sourceIds: readonly string[]; createdAt: number }): SkillCandidate | null {
    const key = JSON.stringify([...input.sourceIds].sort());
    const clash = (this.#db.query("SELECT candidate_id,source_ids_json,name FROM memory_skill_candidates").all() as Array<{ candidate_id: string; source_ids_json: string; name: string }>)
      .some(row => row.name === input.name || JSON.stringify((JSON.parse(row.source_ids_json) as string[]).slice().sort()) === key);
    if (clash) return null;
    const candidateId = crypto.randomUUID();
    this.#db.query("INSERT INTO memory_skill_candidates(candidate_id,created_at,name,description,body,source_ids_json,state) VALUES(?,?,?,?,?,?,'pending')")
      .run(candidateId, input.createdAt, input.name, input.description, input.body, JSON.stringify([...input.sourceIds]));
    this.#audit("skill_candidate.created", "applied", { detail: { name: input.name, sources: input.sourceIds.length } });
    return this.skillCandidate(candidateId);
  }

  /**
   * C3: stores a pending revision draft of the installed skill `targetSkill`. At most one pending revision exists per target: a new
   * proposal replaces (deletes) the pending one. `description` is the target's current description (display only).
   */
  addSkillRevision(input: { targetSkill: string; description: string; body: string; reason: string; createdAt: number }): SkillCandidate {
    for (const row of this.#db.query("SELECT candidate_id FROM memory_skill_candidates WHERE kind='revision' AND state='pending' AND target_skill=?").all(input.targetSkill) as Array<{ candidate_id: string }>) {
      this.#db.query("DELETE FROM memory_skill_candidates WHERE candidate_id=?").run(row.candidate_id);
    }
    const candidateId = crypto.randomUUID();
    this.#db.query("INSERT INTO memory_skill_candidates(candidate_id,created_at,name,description,body,source_ids_json,state,kind,target_skill,reason) VALUES(?,?,?,?,?,'[]','pending','revision',?,?)")
      .run(candidateId, input.createdAt, input.targetSkill, input.description, input.body, input.targetSkill, input.reason);
    this.#audit("skill_candidate.created", "applied", { detail: { name: input.targetSkill, kind: "revision", sources: 0 } });
    return this.skillCandidate(candidateId)!;
  }

  /** `pending` -> promoted | dismissed; `promoted` -> reverted (revisions only; the caller checks the library). `previousMarkdown` is stored at promotion. */
  setSkillCandidateState(candidateId: string, state: "promoted" | "dismissed" | "reverted", now: number, previousMarkdown?: string): SkillCandidate {
    const found = this.skillCandidate(candidateId);
    if (found === null) throw new MemoryLifecycleError("not_found", "skill candidate not found");
    const from = state === "reverted" ? "promoted" : "pending";
    if (found.state !== from) throw new MemoryLifecycleError("invalid_state", `skill candidate is ${found.state}`);
    if (state === "reverted") {
      this.#db.query("UPDATE memory_skill_candidates SET state='reverted' WHERE candidate_id=?").run(candidateId);
    } else {
      this.#db.query("UPDATE memory_skill_candidates SET state=?,promoted_at=?,previous_markdown=COALESCE(?,previous_markdown) WHERE candidate_id=?")
        .run(state, state === "promoted" ? now : null, previousMarkdown ?? null, candidateId);
    }
    this.#audit(`skill_candidate.${state}`, "applied", { detail: { name: found.name } });
    return this.skillCandidate(candidateId)!;
  }

  /** C1: pending drafts nobody has been told about yet (no `skill_candidate.offered` row), oldest first. */
  unofferedSkillCandidates(limit = 2): SkillCandidate[] {
    const rows = this.#db.query("SELECT detail_json FROM memory_audit_events WHERE action='skill_candidate.offered'").all() as Array<{ detail_json: string }>;
    const offered = new Set(rows.map(row => { try { return String((JSON.parse(row.detail_json) as { candidateId?: unknown }).candidateId); } catch { return ""; } }));
    return this.skillCandidates("pending").filter(c => !offered.has(c.candidateId)).slice(0, Math.max(0, limit));
  }

  /** C1: records that these drafts were put in front of the owner in a conversation. A draft is offered once. */
  markSkillCandidatesOffered(candidateIds: readonly string[]): void {
    for (const candidateId of new Set(candidateIds)) this.#audit("skill_candidate.offered", "applied", { detail: { candidateId } });
  }

  /** A forget of a source fact erases the drafts built from it (their body quotes the fact). */
  dropSkillCandidatesFrom(candidateIds: readonly string[]): number {
    const gone = new Set(candidateIds);
    let dropped = 0;
    for (const row of this.#db.query("SELECT candidate_id,source_ids_json FROM memory_skill_candidates WHERE state='pending'").all() as Array<{ candidate_id: string; source_ids_json: string }>) {
      if ((JSON.parse(row.source_ids_json) as string[]).some(id => gone.has(id))) {
        this.#db.query("DELETE FROM memory_skill_candidates WHERE candidate_id=?").run(row.candidate_id);
        dropped += 1;
      }
    }
    return dropped;
  }

  /** Personal-memory migration (design 15.2): a generic audit row; it never carries entry text. */
  recordAudit(action: string, detail: Record<string, unknown>): void {
    this.#audit(action, "applied", { detail });
  }

  /**
   * Rows a direct installation may hand to a personal store: group-scope
   * active and pending entries only. Forgotten, retired, superseded and
   * rejected rows (and every tombstone) stay behind.
   */
  migratableRows(): CandidateRow[] {
    return this.#db.query(`SELECT * FROM dynamic_candidates WHERE scope='group' AND status IN ('active','pending')
      ORDER BY created_at,candidate_id`).all() as CandidateRow[];
  }

  /**
   * Copies rows exported by `migratableRows` into this store, preserving origin,
   * sources, revision, status, tier, use, claimed_by/verified and expiry. A row
   * is skipped when it is already here (same candidate or source run), or when
   * this store holds an active tombstone for its text (a withdrawn body is not
   * resurrected). Short codes are allocated here. Idempotent.
   */
  importMigratedRows(rows: readonly CandidateRow[], from: { installationId: string; migrationId?: string }): { copied: string[]; skipped: number } {
    return this.#db.transaction(() => {
      const copied: string[] = [];
      let skipped = 0;
      for (const row of rows) {
        const exists = this.#db.query("SELECT 1 FROM dynamic_candidates WHERE candidate_id=? OR source_runtime_run_id=?")
          .get(row.candidate_id, row.source_runtime_run_id);
        const tombstone = this.#tombstoneVerdict(tombstoneKey(row.title, row.content), row.origin, "group", null);
        if (exists !== null || tombstone.verdict !== "clear" || (row.status !== "active" && row.status !== "pending") || row.scope !== "group") {
          skipped += 1;
          if (exists === null) this.#audit("migration.import_skipped", "applied", { candidateId: row.candidate_id, detail: { migration_id: from.migrationId ?? null, from_installation_id: from.installationId } });
          continue;
        }
        const values: Record<string, unknown> = { ...row, short_code: this.#shortCode(this.#db) };
        const names = Object.keys(values);
        this.#db.query(`INSERT INTO dynamic_candidates(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`)
          .run(...names.map(name => values[name] as never));
        if (row.status === "active") this.#insertTerms(row.candidate_id, row.title, row.content);
        copied.push(row.candidate_id);
        this.#audit("migration.imported", "applied", { candidateId: row.candidate_id, detail: { migration_id: from.migrationId ?? null, from_installation_id: from.installationId } });
      }
      if (copied.length > 0) {
        this.#audit("migration.direct_installation_in", "applied", { detail: { from_installation_id: from.installationId, copied: copied.length, skipped } });
      }
      return { copied, skipped };
    }).immediate();
  }

  /**
   * M4 (seal first): selects the migratable rows and seals them in ONE source transaction, so a concurrent forget either precedes the
   * selection (the row is not offered) or follows the seal (the forget is replayed onto the target). A sealed row is `retired`
   * (invisible to listVisible, retrieval and dedup, never re-migrated) and carries a `migration.sealed` audit row naming the target
   * and the migration; `restore` refuses it. The audit keeps the original status/revision (never the text) so an interrupted import
   * can be finished from the sealed rows alone. Returns the sealed candidate ids.
   */
  sealForMigration(target: { installationId: string }, migrationId: string): string[] {
    return this.#db.transaction(() => {
      const sealed: string[] = [];
      const now = this.#now();
      for (const row of this.migratableRows()) {
        this.#db.query("UPDATE dynamic_candidates SET status='retired',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?")
          .run(now, now, row.candidate_id);
        this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(row.candidate_id);
        this.#audit("migration.sealed", "applied", { candidateId: row.candidate_id, detail: {
          migration_id: migrationId, to_installation_id: target.installationId, target_candidate_id: row.candidate_id,
          original_status: row.status, original_revision: row.revision, original_deactivated_at: row.deactivated_at, original_updated_at: row.updated_at,
        } });
        sealed.push(row.candidate_id);
      }
      return sealed;
    }).immediate();
  }

  /**
   * Sealed rows that were handed to `targetInstallationId`, with the source status now and the row as it was before sealing
   * (importable). One indexed audit query joined to the candidate rows.
   */
  sealedOutFor(targetInstallationId: string): Array<{ candidateId: string; migrationId: string | null; sourceStatus: string; row: CandidateRow }> {
    const rows = this.#db.query(`SELECT a.candidate_id AS candidate_id, a.detail_json AS detail_json, c.* FROM memory_audit_events a
      JOIN dynamic_candidates c ON c.candidate_id=a.candidate_id
      WHERE a.action='migration.sealed' AND a.outcome='applied' ORDER BY a.sequence`).all() as Array<CandidateRow & { detail_json: string }>;
    const found: Array<{ candidateId: string; migrationId: string | null; sourceStatus: string; row: CandidateRow }> = [];
    for (const raw of rows) {
      const { detail_json, ...row } = raw;
      const detail = JSON.parse(detail_json) as { to_installation_id?: string; migration_id?: string | null; original_status?: string;
        original_revision?: number; original_deactivated_at?: number | null; original_updated_at?: number };
      if (detail.to_installation_id !== targetInstallationId) continue;
      const original = { ...row } as CandidateRow;
      if (detail.original_status === "active" || detail.original_status === "pending") original.status = detail.original_status;
      if (typeof detail.original_revision === "number") original.revision = detail.original_revision;
      if (detail.original_deactivated_at !== undefined) original.deactivated_at = detail.original_deactivated_at;
      if (typeof detail.original_updated_at === "number") original.updated_at = detail.original_updated_at;
      found.push({ candidateId: row.candidate_id, migrationId: detail.migration_id ?? null, sourceStatus: row.status, row: original });
    }
    return found;
  }

  /** Personal store side: for each id, whether it is already here (any status) or its import was withheld on purpose. */
  migrationResolved(candidateIds: readonly string[]): Map<string, { status: string | null; skipped: boolean }> {
    const result = new Map<string, { status: string | null; skipped: boolean }>();
    const statusOf = this.#db.query("SELECT status FROM dynamic_candidates WHERE candidate_id=?");
    const skippedAudit = this.#db.query("SELECT 1 FROM memory_audit_events WHERE action='migration.import_skipped' AND candidate_id=? LIMIT 1");
    for (const id of candidateIds) {
      const row = statusOf.get(id) as { status: string } | null;
      result.set(id, { status: row?.status ?? null, skipped: skippedAudit.get(id) !== null });
    }
    return result;
  }

  /** Withholds sealed rows from the import (their source was forgotten): resolved without a copy, audited without text. */
  recordImportSkipped(candidateIds: readonly string[], from: { installationId: string; migrationId: string | null }): void {
    this.#db.transaction(() => {
      for (const id of candidateIds) this.#audit("migration.import_skipped", "applied", { candidateId: id, detail: { migration_id: from.migrationId, from_installation_id: from.installationId, reason: "source_forgotten" } });
    }).immediate();
  }

  isMigratedOut(candidateId: string): boolean {
    return this.#db.query("SELECT 1 FROM memory_audit_events WHERE action='migration.sealed' AND outcome='applied' AND candidate_id=? LIMIT 1")
      .get(candidateId) !== null;
  }

  /** Personal store side: which installation each migrated-in entry came from (per-row `migration.imported` audit rows). */
  migratedInSources(): Array<{ candidateId: string; installationId: string }> {
    return (this.#db.query("SELECT candidate_id,detail_json FROM memory_audit_events WHERE action='migration.imported' AND outcome='applied' ORDER BY sequence")
      .all() as Array<{ candidate_id: string; detail_json: string }>)
      .map(row => ({ candidateId: row.candidate_id, installationId: String((JSON.parse(row.detail_json) as { from_installation_id?: string }).from_installation_id ?? "") }))
      .filter(item => item.installationId !== "");
  }

  isForgotten(candidateId: string): boolean {
    const row = this.#db.query("SELECT status FROM dynamic_candidates WHERE candidate_id=?").get(candidateId) as { status: string } | null;
    return row !== null && row.status === "forgotten";
  }

  /** Installation store side: forgets a sealed (migrated-out) row because its personal copy was forgotten. */
  forgetMigratedOut(candidateId: string): boolean {
    if (!this.isMigratedOut(candidateId) || this.isForgotten(candidateId)) return false;
    this.forget(candidateId, { actorId: "system:migration", role: "operator", via: "cli" });
    return true;
  }

  /** M3 host validation refused a Dream entry; the audit keeps the reason, never the text. */
  recordDreamRejection(sourceRuntimeRunId: string, reason: string): void {
    this.#audit("dream_validation", "rejected", { reason, detail: { source: sourceRuntimeRunId } });
  }

  #freezeConfirmerRole(candidateId: string, actor: MemoryActor | null | undefined): void {
    this.#db.query("UPDATE dynamic_candidates SET confirmed_role=? WHERE candidate_id=?")
      .run(actor === null || actor === undefined ? null : actor.via === "group" ? actor.role : "operator", candidateId);
  }

  #row(candidateId: string): CandidateRow {
    const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE candidate_id=?").get(candidateId) as CandidateRow | null;
    if (row === null) throw new MemoryLifecycleError("not_found", "memory entry not found");
    return row;
  }

  #activeTombstones(scope: "group" | "member", subject: string | null): TombstoneRow[] {
    return this.#db.query(`SELECT tombstone_id,content_digest,title_digest,terms_signature,reason,candidate_id
      FROM memory_tombstones WHERE scope=? AND subject_actor_id=? AND revoked_at IS NULL`)
      .all(scope, subject ?? "") as TombstoneRow[];
  }

  /**
   * Tombstone decision by origin (plan "墓碑"): automatic origins are dropped
   * on exact or near matches; the three human origins only stop on an exact
   * match (explicit restore needed), and superseded tombstones never stop them.
   */
  #tombstoneVerdict(key: TombstoneKey, origin: string, scope: "group" | "member", subject: string | null, ignoreCandidateId?: string): { verdict: "clear" | "blocked" | "needs_restore"; tombstone?: TombstoneRow } {
    const human = isHumanOrigin(origin);
    for (const tombstone of this.#activeTombstones(scope, subject)) {
      if (tombstone.candidate_id === ignoreCandidateId) continue;
      const match = matchTombstone(key, { contentDigest: tombstone.content_digest, titleDigest: tombstone.title_digest, termsSignature: tombstone.terms_signature });
      if (match === null) continue;
      if (!human) return { verdict: "blocked", tombstone };
      if (match === "exact" && tombstone.reason !== "superseded") return { verdict: "needs_restore", tombstone };
    }
    return { verdict: "clear" };
  }

  #writeTombstone(row: CandidateRow, reason: TombstoneRow["reason"], actor: MemoryActor | null): void {
    const key = tombstoneKey(row.title, row.content);
    this.#db.query(`INSERT INTO memory_tombstones(tombstone_id,scope,subject_actor_id,content_digest,title_digest,
        terms_signature,reason,candidate_id,candidate_revision,actor_id,created_at,revoked_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(crypto.randomUUID(), row.scope, row.subject_actor_id ?? "",
      key.contentDigest, key.titleDigest, key.termsSignature, reason, row.candidate_id, row.revision,
      actor?.actorId ?? null, this.#now());
  }

  #revokeTombstones(candidateId: string, reasons: readonly TombstoneRow["reason"][]): void {
    const placeholders = reasons.map(() => "?").join(",");
    this.#db.query(`UPDATE memory_tombstones SET revoked_at=? WHERE candidate_id=? AND reason IN (${placeholders}) AND revoked_at IS NULL`)
      .run(this.#now(), candidateId, ...reasons);
  }

  #insertTerms(candidateId: string, title: string, content: string): void {
    this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(candidateId);
    const insert = this.#db.query("INSERT OR IGNORE INTO dynamic_terms(candidate_id,term) VALUES(?,?)");
    for (const term of indexTerms(`${title}\n${content}`)) insert.run(candidateId, term);
    // Aliases describe one text; an entry whose text changed waits for new ones.
    const stale = this.#db.query("DELETE FROM memory_aliases WHERE candidate_id=? AND content_digest<>(SELECT content_digest FROM dynamic_candidates WHERE candidate_id=?)")
      .run(candidateId, candidateId);
    if (Number(stale.changes) > 0) this.#db.query("DELETE FROM memory_alias_terms WHERE candidate_id=?").run(candidateId);
  }

  /** Entries that still need aliases for their current text, newest first; one that got none is offered at most {@link ALIAS_MAX_ATTEMPTS} times. */
  pendingAliases(now = this.#now()): MemoryEntry[] {
    return (this.#db.query(`SELECT c.* FROM dynamic_candidates c LEFT JOIN memory_aliases a ON a.candidate_id=c.candidate_id AND a.content_digest=c.content_digest
      WHERE c.status='active' AND (a.candidate_id IS NULL OR (a.aliases_json='[]' AND a.attempts<?))
      ORDER BY COALESCE(a.attempts,0),c.created_at DESC,c.candidate_id`).all(ALIAS_MAX_ATTEMPTS) as CandidateRow[])
      .map(entryFromRow).filter(entry => aliasEligible(entry, now));
  }

  /** Stores the aliases of entries whose text is still the described one; returns how many entries got at least one. Not a content change: no revision, no audit. */
  recordAliases(items: ReadonlyArray<{ candidateId: string; contentDigest: string; aliases: readonly string[] }>, now = this.#now()): number {
    return this.#db.transaction(() => {
      let stored = 0;
      const live = this.#db.query("SELECT 1 FROM dynamic_candidates WHERE candidate_id=? AND content_digest=? AND status='active'");
      const save = this.#db.query(`INSERT INTO memory_aliases(candidate_id,content_digest,aliases_json,attempts,updated_at) VALUES(?,?,?,1,?)
        ON CONFLICT(candidate_id) DO UPDATE SET content_digest=excluded.content_digest,aliases_json=excluded.aliases_json,attempts=attempts+1,updated_at=excluded.updated_at`);
      const clear = this.#db.query("DELETE FROM memory_alias_terms WHERE candidate_id=?");
      const insert = this.#db.query("INSERT OR IGNORE INTO memory_alias_terms(candidate_id,term) VALUES(?,?)");
      for (const item of items) {
        if (live.get(item.candidateId, item.contentDigest) === null) continue;
        save.run(item.candidateId, item.contentDigest, JSON.stringify(item.aliases), now);
        clear.run(item.candidateId);
        for (const term of aliasTerms(item.aliases.join("\n"))) insert.run(item.candidateId, term);
        if (item.aliases.length > 0) stored += 1;
      }
      return stored;
    }).immediate();
  }

  /**
   * L7: the final learning gate, evaluated inside the transaction that would
   * create a candidate. The current epoch is read here and nowhere earlier.
   */
  #learningVerdict(gate: LearningGate): "ok" | "stale_forget_epoch" | "unknown_forget_epoch" | "excluded_source" {
    const epoch = this.forgetEpoch();
    MemoryLifecycleService.onLearningGate?.(gate.sourceForgetEpoch, epoch);
    if (gate.sourceForgetEpoch === null) return "unknown_forget_epoch";
    if (gate.sourceForgetEpoch !== epoch) return "stale_forget_epoch";
    const excluded = this.#exclusions(epoch);
    if ((gate.requiredSourceMessageIds ?? []).some(id => excluded.has(id))) return "excluded_source";
    return "ok";
  }

  /** Test seam for the B1-b fixture: the gate alone, in its own IMMEDIATE transaction. */
  assertLearningEpoch(sourceForgetEpoch: number | null): "ok" | "stale_forget_epoch" | "unknown_forget_epoch" {
    return this.#db.transaction(() => {
      const verdict = this.#learningVerdict({ sourceForgetEpoch });
      return verdict === "excluded_source" ? "ok" : verdict;
    }).immediate();
  }

  #sourceShapes(refs: readonly SourceRef[]): Array<{ direction: string; message_type: string }> {
    const lookup = this.#db.query("SELECT direction,message_type FROM conversation_messages WHERE message_id=?");
    return refs.flatMap(ref => {
      const row = lookup.get(ref.message_id) as { direction: string; message_type: string } | null;
      return row === null ? [] : [row];
    });
  }

  #sourceRefs(ids: readonly string[], epoch: number): SourceRef[] {
    const excluded = this.#exclusions(epoch);
    const lookup = this.#db.query("SELECT * FROM conversation_messages WHERE message_id=?");
    return [...new Set(ids)].flatMap(id => {
      const row = lookup.get(id) as MessageRow | null;
      if (row === null || !MemoryLifecycleService.admissible(row, epoch, excluded)) return [];
      return [{ message_id: row.message_id, actor_id: row.actor_id, actor_kind: row.actor_kind,
        message_type: row.message_type, expires_at: row.expires_at }];
    });
  }

  /**
   * Distinct human actors behind the human inbound (non-announcement) messages
   * among `ids`, in first-seen order. Pure provenance: it grants nothing.
   */
  #humanInboundActors(ids: readonly string[], epoch: number): string[] {
    const excluded = this.#exclusions(epoch);
    const lookup = this.#db.query("SELECT * FROM conversation_messages WHERE message_id=?");
    const actors: string[] = [];
    for (const id of new Set(ids)) {
      const row = lookup.get(id) as MessageRow | null;
      if (row === null || !MemoryLifecycleService.admissible(row, epoch, excluded)) continue;
      if (row.direction !== "inbound" || row.message_type === "announcement" || row.actor_kind !== "human") continue;
      if (!actors.includes(row.actor_id)) actors.push(row.actor_id);
    }
    return actors;
  }

  /** Whether any of `ids` is a human inbound message (provenance for passive proposals). */
  hasHumanInboundSource(ids: readonly string[]): boolean {
    return this.#humanInboundActors(ids, this.forgetEpoch()).length > 0;
  }

  create(input: CreateMemoryInput): CreateMemoryResult {
    const title = input.title.normalize("NFKC").trim();
    const content = input.content.normalize("NFKC").trim();
    if (title === "" || title.length > 120 || content === "" || content.length > 64_000 ||
        input.sourceRuntimeRunId.trim() === "" || input.sourceRuntimeRunId.length > 512 ||
        (input.sourceMessageIds ?? []).length > 2_000) {
      throw new MemoryLifecycleError("invalid_input", "memory entry input is invalid");
    }
    if (input.learning === null && input.origin !== "operator") {
      throw new MemoryLifecycleError("invalid_input", "only operator writes may skip the learning gate");
    }
    return this.#db.transaction((): CreateMemoryResult => {
      const kind = input.kind ?? "solution";
      const scope = input.scope ?? "group";
      // P1-5: a credential never enters memory, whatever the origin. The audit names rules only, never text.
      const secrets = secretRules(title, input.evidence?.quote === undefined ? content : `${content}\n${input.evidence.quote}`);
      if (secrets.length > 0) {
        this.#audit("create", "rejected", { reason: "secret_detected", detail: { origin: input.origin, rules: secrets } });
        return { outcome: "suppressed", reason: "secret_detected" };
      }
      // P1-1: extracted facts exist only in personal stores (the group line keeps its structure).
      if (input.origin === EXTRACTOR_ORIGIN && !this.#personal()) {
        this.#audit("create", "rejected", { reason: "scope_rejected", detail: { origin: input.origin, kind, scope } });
        return { outcome: "suppressed", reason: "scope_rejected" };
      }
      if (scope !== "group" || (kind === "preference" && (input.installationKind ?? "group") === "group")) {
        // Groups never store member rows or preferences (a group-level
        // preference is a convention). A direct installation keeps its
        // entries at group scope, i.e. for the conversation itself.
        this.#audit("create", "rejected", { reason: "scope_rejected", detail: { origin: input.origin, kind, scope } });
        return { outcome: "suppressed", reason: "scope_rejected" };
      }
      if (input.learning !== null) {
        const verdict = this.#learningVerdict(input.learning);
        if (verdict !== "ok") {
          this.#audit("create", "rejected", { reason: verdict, detail: { origin: input.origin, sourceForgetEpoch: input.learning.sourceForgetEpoch, currentForgetEpoch: this.forgetEpoch() } });
          return { outcome: "suppressed", reason: verdict };
        }
      }
      const human = isHumanOrigin(input.origin);
      const replay = this.#db.query("SELECT * FROM dynamic_candidates WHERE source_runtime_run_id=?").get(input.sourceRuntimeRunId) as CandidateRow | null;
      if (replay !== null) {
        return human ? { outcome: "existing", entry: entryFromRow(replay) } : { outcome: "suppressed", reason: "replayed" };
      }
      if (!human) {
        const normalized = normalizeMemoryText(content);
        this.#backfillNormDigests();
        const live = this.#db.query("SELECT content FROM dynamic_candidates WHERE norm_digest=? AND status<>'forgotten'")
          .all(memoryDigest(content)) as { content: string }[];
        if (live.some(row => normalizeMemoryText(row.content) === normalized)) {
          this.#audit("create", "rejected", { reason: "duplicate", detail: { origin: input.origin } });
          return { outcome: "suppressed", reason: "duplicate" };
        }
      }
      const key = tombstoneKey(title, content);
      const tombstone = this.#tombstoneVerdict(key, input.origin, scope, null);
      let restoredFrom: string | null = null;
      if (tombstone.verdict === "blocked") {
        this.#audit("create", "rejected", { reason: "tombstone", detail: { origin: input.origin, tombstoneReason: tombstone.tombstone!.reason } });
        return { outcome: "suppressed", reason: "tombstone" };
      }
      if (tombstone.verdict === "needs_restore") {
        const blocked = tombstone.tombstone!;
        if (input.restore !== true) {
          const code = (this.#db.query("SELECT short_code FROM dynamic_candidates WHERE candidate_id=?").get(blocked.candidate_id) as { short_code: string } | null)?.short_code ?? null;
          this.#audit("create", "rejected", { reason: "needs_restore", candidateId: blocked.candidate_id, detail: { origin: input.origin } });
          return { outcome: "needs_restore", tombstonedCandidateId: blocked.candidate_id, shortCode: code };
        }
        restoredFrom = blocked.candidate_id;
        this.#db.query("UPDATE memory_tombstones SET revoked_at=? WHERE tombstone_id=?").run(this.#now(), blocked.tombstone_id);
      }
      const epoch = this.forgetEpoch();
      const refs = this.#sourceRefs(input.sourceMessageIds ?? [], epoch);
      // M3 "附加规则", host-enforced for every origin: announcements and
      // assistant replies alone never support a decision/convention/preference.
      if (unsupportedByBotOnlySources(kind, this.#sourceShapes(refs))) {
        this.#audit("create", "rejected", { reason: "unsupported_source", detail: { origin: input.origin, kind } });
        return { outcome: "suppressed", reason: "unsupported_source" };
      }
      const earliest = refs.length === 0 ? null : Math.min(...refs.map(ref => ref.expires_at));
      const humanActors = this.#humanInboundActors(refs.map(ref => ref.message_id), epoch);
      // An automatic observation must carry human inbound provenance unless it
      // is a Dream entry (validated against host handles) or an operator write.
      const wantsActivation = input.activate;
      const activate = wantsActivation?.tier === "observation" && !(input.provenElsewhere === true && this.#personal()) && input.origin !== "dream" && input.origin !== HOST_OUTCOME_ORIGIN && input.origin !== EXTRACTOR_ORIGIN && !(isGroupOrigin(input.origin) && this.#personal()) && !(input.origin === "a2a_dream" && this.#personal()) && humanActors.length === 0
        ? undefined : wantsActivation;
      const claimedBy = humanActors[0] ?? null;
      const verified = humanActors.length >= 2 ? "multi_source" : null;
      const status: MemoryStatus = activate === undefined ? "pending" : "active";
      // P0-7: a personal observation lives 90 days (renewed by use); pending and group rows keep the source/30-day rule.
      const personalObservation = activate?.tier === "observation" && input.origin !== HOST_OUTCOME_ORIGIN && this.#personal();
      const expiresAt = activate?.tier === "confirmed" ? null
        : personalObservation ? input.createdAt + PERSONAL_OBSERVATION_TTL_MS
        : earliest ?? input.createdAt + UNCONFIRMED_TTL_MS;
      const candidateId = crypto.randomUUID();
      const confirmer = activate?.tier === "confirmed" ? activate.actor ?? null : null;
      this.#db.query(`INSERT INTO dynamic_candidates(
          candidate_id,short_code,source_runtime_run_id,kind,source_message_ids_json,title,content,content_digest,
          title_digest,content_form,status,tier,use,scope,subject_actor_id,origin,proposer_actor_id,
          confirmed_by_actor_id,confirmed_via,created_by_agent_id,restored_from,source_refs_json,expires_at,revision,
          created_at,updated_at,activated_at,claimed_by,verified,norm_digest,
          fact_type,subject,valid_from,valid_until,confidence,sensitive,statement_digest,evidence_excerpt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'group',NULL,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(candidateId, this.#shortCode(this.#db), input.sourceRuntimeRunId, kind,
          JSON.stringify(refs.map(ref => ref.message_id)), title, content, rawDigest(content), memoryDigest(title),
          input.contentForm ?? "summary", status, activate?.tier ?? null,
          // Automatic writes never get profile (M3 "附加规则"); only a confirmed activation may.
          activate?.tier === "confirmed" ? activate.use ?? "retrieval" : "retrieval", input.origin,
          input.proposerActorId ?? null, confirmer?.actorId ?? null, confirmer?.via ?? null,
          input.createdByAgentId ?? null, restoredFrom, JSON.stringify(refs), expiresAt,
          input.createdAt, input.createdAt, activate === undefined ? null : input.createdAt, claimedBy, verified, memoryDigest(content),
          input.factType ?? null, input.subject ?? null, input.factType === undefined ? null : input.createdAt, input.validUntil ?? null,
          input.confidence ?? null, this.#sensitiveFlag(input.origin, title, content) ? 1 : 0, input.statementDigest ?? null,
          input.evidence === undefined || input.evidence === null ? "" : JSON.stringify(input.evidence));
      if (activate !== undefined) this.#insertTerms(candidateId, title, content);
      if (confirmer !== null) this.#freezeConfirmerRole(candidateId, confirmer);
      this.#audit("create", "applied", {
        candidateId, actor: confirmer,
        // A steward can see why something activated: the auto observation and its provenance.
        ...(activate?.tier === "observation" ? { reason: "activated_observation" } : {}),
        detail: { origin: input.origin, status, tier: activate?.tier ?? null, restoredFrom, has_claimed_by: claimedBy !== null, verified,
          ...(input.autoSediment === undefined ? {} : { auto_sediment: input.autoSediment }) },
      });
      return { outcome: "created", entry: this.get(candidateId)! };
    }).immediate();
  }

  /**
   * Confirms a pending entry. Who may confirm and the resulting `use` come
   * from `authorizeConfirm` (M3 activation matrix); `kind` plays no part.
   */
  confirm(candidateId: string, expectedRevision: number, actor: MemoryActor, now = this.#now(), requestedUse?: MemoryUse): MemoryEntry {
    return this.#audited(() => this.#db.transaction(() => {
      const row = this.#row(candidateId);
      if (row.status !== "pending" || row.revision !== expectedRevision) {
        throw new MemoryLifecycleError("revision_conflict", `dynamic candidate ${candidateId} revision conflict`);
      }
      if (row.expires_at !== null && row.expires_at <= now) throw new MemoryLifecycleError("expired", "memory entry has expired");
      if (actor.via === "group" && row.content_form === "transcript") {
        throw new MemoryLifecycleError("transcript_requires_edit", "transcript entries must be edited by an operator first");
      }
      const decision = authorizeConfirm({ source: storedSourceClass(row), scope: row.scope }, humanActor(actor), requestedUse);
      if (!decision.allowed) {
        const code = decision.reason === "member_scope" ? "forbidden" : decision.reason === "requires_steward" ? "needs_steward" : decision.reason;
        throw new MemoryLifecycleError(code, decision.reason, { action: "confirm", candidateId, actor });
      }
      const verdict = this.#tombstoneVerdict(tombstoneKey(row.title, row.content), row.origin, row.scope, row.subject_actor_id, row.candidate_id);
      if (verdict.verdict === "blocked" || (verdict.verdict === "needs_restore" && row.restored_from !== verdict.tombstone!.candidate_id)) {
        throw new MemoryLifecycleError("tombstoned", "this content was withdrawn earlier", { action: "confirm", candidateId, actor });
      }
      this.#db.query(`UPDATE dynamic_candidates SET status='active',tier='confirmed',use=?,confirmed_by_actor_id=?,confirmed_via=?,
          expires_at=NULL,revision=revision+1,updated_at=?,activated_at=? WHERE candidate_id=?`)
        .run(decision.use, actor.actorId, actor.via, now, now, candidateId);
      this.#freezeConfirmerRole(candidateId, actor);
      this.#insertTerms(candidateId, row.title, row.content);
      this.#audit("confirm", "applied", { candidateId, actor, detail: { use: decision.use } });
      return this.get(candidateId)!;
    }).immediate());
  }

  /**
   * Promotes an active observation or legacy_auto row to confirmed (M3):
   * stewards and operators only, `use` by the promoter's authority. Members
   * are refused (they may only propose an action, M5).
   */
  promote(candidateId: string, actor: MemoryActor, requestedUse?: MemoryUse, now = this.#now()): MemoryEntry {
    return this.#audited(() => this.#db.transaction(() => {
      const row = this.#row(candidateId);
      if (row.status !== "active" || (row.tier !== "observation" && row.tier !== "legacy_auto")) {
        throw new MemoryLifecycleError("invalid_state", "only active observations or legacy_auto rows can be promoted");
      }
      if (row.expires_at !== null && row.expires_at <= now) throw new MemoryLifecycleError("expired", "memory entry has expired");
      const decision = authorizeConfirm({ source: storedSourceClass(row), scope: row.scope }, humanActor(actor), requestedUse);
      if (!decision.allowed) {
        const code = decision.reason === "member_scope" ? "forbidden" : decision.reason === "requires_steward" ? "needs_steward" : decision.reason;
        throw new MemoryLifecycleError(code, decision.reason, { action: "promote", candidateId, actor });
      }
      // activated_at doubles as the confirmation time (M4 profile order).
      this.#db.query(`UPDATE dynamic_candidates SET tier='confirmed',use=?,confirmed_by_actor_id=?,confirmed_via=?,
          expires_at=NULL,revision=revision+1,updated_at=?,activated_at=? WHERE candidate_id=?`)
        .run(decision.use, actor.actorId, actor.via, now, now, candidateId);
      this.#freezeConfirmerRole(candidateId, actor);
      this.#audit("promote", "applied", { candidateId, actor, detail: { from: row.tier, use: decision.use } });
      return this.get(candidateId)!;
    }).immediate());
  }

  reject(candidateId: string, expectedRevision: number, actor: MemoryActor, now = this.#now()): MemoryEntry {
    return this.#db.transaction(() => {
      const row = this.#row(candidateId);
      if (row.status !== "pending" || row.revision !== expectedRevision) {
        throw new MemoryLifecycleError("revision_conflict", `dynamic candidate ${candidateId} revision conflict`);
      }
      this.#db.query("UPDATE dynamic_candidates SET status='rejected',revision=revision+1,updated_at=? WHERE candidate_id=?").run(now, candidateId);
      this.#writeTombstone(row, "rejected", actor);
      this.#audit("reject", "applied", { candidateId, actor });
      return this.get(candidateId)!;
    }).immediate();
  }

  /** Console/CLI edit of a pending draft (operator authority, unchanged behavior). */
  editPending(candidateId: string, expectedRevision: number, title: string, content: string, actor: MemoryActor, now = this.#now()): MemoryEntry {
    return this.#audited(() => this.#db.transaction(() => {
      const row = this.#row(candidateId);
      if (row.status !== "pending" || row.revision !== expectedRevision) {
        throw new MemoryLifecycleError("revision_conflict", `dynamic candidate ${candidateId} revision conflict`);
      }
      this.#refuseSecrets("edit_pending", candidateId, title, content, actor);
      this.#db.query(`UPDATE dynamic_candidates SET title=?,content=?,content_digest=?,title_digest=?,content_form='summary',
          norm_digest=?,sensitive=?,revision=revision+1,updated_at=? WHERE candidate_id=?`)
        .run(title, content, rawDigest(content), memoryDigest(title), memoryDigest(content), this.#sensitiveFlag(row.origin, title, content) ? 1 : 0, now, candidateId);
      this.#audit("edit_pending", "applied", { candidateId, actor });
      return this.get(candidateId)!;
    }).immediate());
  }

  #authorize(action: LifecycleAction, row: CandidateRow, actor: MemoryActor): void {
    const decision = authorizeLifecycle(action, {
      scope: row.scope, use: row.use, tier: row.tier, confirmedVia: row.confirmed_via,
      proposerActorId: row.proposer_actor_id, confirmedByActorId: row.confirmed_by_actor_id,
      confirmedBySteward: confirmedByPrivileged(row), origin: row.origin, personal: this.#personal(),
    }, actor);
    if (!decision.allowed) {
      throw new MemoryLifecycleError("forbidden", decision.reason, { action, candidateId: row.candidate_id, actor });
    }
  }

  /**
   * M5 operation proposals: the lifecycle matrix for one target, without
   * mutating or auditing. A rejected entry is restorable by anyone who may
   * propose (plan "各状态能否恢复"), so it is allowed here.
   */
  authorizationFor(action: "retire" | "supersede" | "restore", candidateId: string, actor: MemoryActor): { allowed: boolean; reason: string } {
    const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE candidate_id=?").get(candidateId) as CandidateRow | null;
    if (row === null) return { allowed: false, reason: "not_found" };
    if (action === "restore" && row.status === "rejected") return { allowed: true, reason: "propose_authority" };
    return authorizeLifecycle(action, {
      scope: row.scope, use: row.use, tier: row.tier, confirmedVia: row.confirmed_via,
      proposerActorId: row.proposer_actor_id, confirmedByActorId: row.confirmed_by_actor_id,
      confirmedBySteward: confirmedByPrivileged(row), origin: row.origin,
    }, actor);
  }

  /**
   * M5 `supersede` proposal: an existing pending entry replaces an active
   * one. The replacement becomes active with the old entry's use, confirmed
   * by the executor; the old entry becomes superseded with its tombstone.
   * The executor needs supersede authority over both rows (a pending row is
   * therefore steward/operator only), and the replacement passes the same
   * expiry and tombstone checks as a confirmation, in one transaction.
   */
  supersedeWith(oldCandidateId: string, replacementId: string, actor: MemoryActor, now = this.#now()): { old: MemoryEntry; entry: MemoryEntry } {
    return this.#audited(() => this.#db.transaction(() => {
      const old = this.#row(oldCandidateId);
      const replacement = this.#row(replacementId);
      this.#authorize("supersede", old, actor);
      this.#authorize("supersede", replacement, actor);
      if (old.status !== "active") throw new MemoryLifecycleError("invalid_state", "only active entries can be superseded");
      if (replacement.status !== "pending" || replacement.scope !== old.scope) {
        throw new MemoryLifecycleError("invalid_state", "the replacement must be a pending entry of the same scope");
      }
      if (replacement.expires_at !== null && replacement.expires_at <= now) throw new MemoryLifecycleError("expired", "memory entry has expired");
      if (actor.via === "group" && replacement.content_form === "transcript") {
        throw new MemoryLifecycleError("transcript_requires_edit", "transcript entries must be edited by an operator first");
      }
      const verdict = this.#tombstoneVerdict(tombstoneKey(replacement.title, replacement.content), replacement.origin,
        replacement.scope, replacement.subject_actor_id, replacement.candidate_id);
      if (verdict.verdict === "blocked" || (verdict.verdict === "needs_restore" && replacement.restored_from !== verdict.tombstone!.candidate_id)) {
        throw new MemoryLifecycleError("tombstoned", "this content was withdrawn earlier", { action: "supersede", candidateId: replacementId, actor });
      }
      this.#db.query(`UPDATE dynamic_candidates SET status='active',tier='confirmed',use=?,confirmed_by_actor_id=?,confirmed_via=?,
          supersedes_candidate_id=?,expires_at=NULL,revision=revision+1,updated_at=?,activated_at=? WHERE candidate_id=?`)
        .run(old.use, actor.actorId, actor.via, oldCandidateId, now, now, replacementId);
      this.#freezeConfirmerRole(replacementId, actor);
      this.#insertTerms(replacementId, replacement.title, replacement.content);
      this.#db.query("UPDATE dynamic_candidates SET status='superseded',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?")
        .run(now, now, oldCandidateId);
      this.#writeTombstone(old, "superseded", actor);
      this.#audit("supersede", "applied", { candidateId: oldCandidateId, actor, detail: { replacement: replacementId, via: "proposal" } });
      return { old: this.get(oldCandidateId)!, entry: this.get(replacementId)! };
    }).immediate());
  }

  /** A refused mutation rolls back; its audit row is written afterwards on its own. */
  #audited<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (error instanceof MemoryLifecycleError && error.audit !== undefined) {
        this.#audit(error.audit.action, "rejected", { reason: error.message, candidateId: error.audit.candidateId, actor: error.audit.actor });
      }
      throw error;
    }
  }

  retire(candidateId: string, actor: MemoryActor, now = this.#now()): MemoryEntry {
    return this.#audited(() => this.#db.transaction(() => this.#retireRow(this.#row(candidateId), actor, now)).immediate());
  }

  #retireRow(row: CandidateRow, actor: MemoryActor, now: number): MemoryEntry {
    this.#authorize("retire", row, actor);
    if (row.status !== "active") throw new MemoryLifecycleError("invalid_state", "only active entries can be retired");
    this.#db.query("UPDATE dynamic_candidates SET status='retired',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?")
      .run(now, now, row.candidate_id);
    // A host recovery note is not a human withdrawal: only people write tombstones.
    if (actor.role !== "host") this.#writeTombstone(row, "retired", actor);
    this.#audit("retire", "applied", { candidateId: row.candidate_id, actor });
    return this.get(row.candidate_id)!;
  }

  /** Bulk retire, e.g. legacy_auto rows (已定默认 1). Operator only. */
  retireWhere(filter: { tier?: MemoryTier; origin?: string }, actor: MemoryActor, now = this.#now()): string[] {
    return this.#db.transaction(() => {
      const rows = this.#db.query(`SELECT * FROM dynamic_candidates WHERE status='active'
        AND (?1 IS NULL OR tier=?1) AND (?2 IS NULL OR origin=?2)`).all(filter.tier ?? null, filter.origin ?? null) as CandidateRow[];
      return rows.map(row => this.#retireRow(row, actor, now).candidateId);
    }).immediate();
  }

  supersede(oldCandidateId: string, replacement: { title: string; content: string; restore?: boolean }, actor: MemoryActor, now = this.#now()): { old: MemoryEntry; entry: MemoryEntry } {
    return this.#audited(() => this.#db.transaction(() => {
      const old = this.#row(oldCandidateId);
      this.#authorize("supersede", old, actor);
      if (old.status !== "active") throw new MemoryLifecycleError("invalid_state", "only active entries can be superseded");
      const title = replacement.title.normalize("NFKC").trim();
      const content = replacement.content.normalize("NFKC").trim();
      if (title === "" || title.length > 120 || content === "" || content.length > 64_000) {
        throw new MemoryLifecycleError("invalid_input", "replacement is invalid");
      }
      const host = actor.role === "host";
      if (!host) this.#refuseSecrets("supersede", oldCandidateId, title, content, actor);
      const verdict = host ? { verdict: "clear" as const } : this.#tombstoneVerdict(tombstoneKey(title, content), "operator", old.scope, old.subject_actor_id);
      if (verdict.verdict === "needs_restore" && replacement.restore !== true) {
        throw new MemoryLifecycleError("tombstoned", "replacement matches withdrawn content; pass restore explicitly");
      }
      const candidateId = crypto.randomUUID();
      if (host) {
        // Host outcome revision: same automatic observation shape as create(), no confirmer, no tombstone for the old body.
        this.#db.query(`INSERT INTO dynamic_candidates(
            candidate_id,short_code,source_runtime_run_id,kind,source_message_ids_json,title,content,content_digest,title_digest,
            content_form,status,tier,use,scope,origin,created_by_agent_id,supersedes_candidate_id,
            source_refs_json,expires_at,revision,created_at,updated_at,activated_at)
          VALUES(?,?,?,?,'[]',?,?,?,?,'summary','active','observation','retrieval','group',?,?,?,'[]',?,1,?,?,?)`)
          .run(candidateId, this.#shortCode(this.#db), `supersede:${oldCandidateId}:${candidateId}`, old.kind, title, content,
            rawDigest(content), memoryDigest(title), HOST_OUTCOME_ORIGIN, old.created_by_agent_id, oldCandidateId,
            now + UNCONFIRMED_TTL_MS, now, now, now);
        this.#insertTerms(candidateId, title, content);
        this.#db.query("UPDATE dynamic_candidates SET status='superseded',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?")
          .run(now, now, oldCandidateId);
        this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(oldCandidateId);
        this.#audit("supersede", "applied", { candidateId: oldCandidateId, actor, detail: { replacement: candidateId } });
        return { old: this.get(oldCandidateId)!, entry: this.get(candidateId)! };
      }
      this.#db.query(`INSERT INTO dynamic_candidates(
          candidate_id,short_code,source_runtime_run_id,kind,source_message_ids_json,title,content,content_digest,title_digest,
          content_form,status,tier,use,scope,origin,proposer_actor_id,confirmed_by_actor_id,confirmed_via,supersedes_candidate_id,
          restored_from,source_refs_json,expires_at,revision,created_at,updated_at,activated_at)
        VALUES(?,?,?,?,'[]',?,?,?,?,'summary','active','confirmed',?,'group',?,?,?,?,?,?,'[]',NULL,1,?,?,?)`)
        .run(candidateId, this.#shortCode(this.#db), `supersede:${oldCandidateId}:${candidateId}`, old.kind, title, content,
          rawDigest(content), memoryDigest(title), old.use, actor.role === "operator" ? "operator" : "explicit_distill",
          actor.actorId, actor.actorId, actor.via, oldCandidateId,
          verdict.verdict === "needs_restore" ? verdict.tombstone!.candidate_id : null, now, now, now);
      if (verdict.verdict === "needs_restore") {
        this.#db.query("UPDATE memory_tombstones SET revoked_at=? WHERE tombstone_id=?").run(now, verdict.tombstone!.tombstone_id);
      }
      this.#freezeConfirmerRole(candidateId, actor);
      this.#insertTerms(candidateId, title, content);
      this.#db.query("UPDATE dynamic_candidates SET status='superseded',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?")
        .run(now, now, oldCandidateId);
      this.#writeTombstone(old, "superseded", actor);
      this.#audit("supersede", "applied", { candidateId: oldCandidateId, actor, detail: { replacement: candidateId } });
      return { old: this.get(oldCandidateId)!, entry: this.get(candidateId)! };
    }).immediate());
  }

  editActive(candidateId: string, expectedRevision: number, title: string, content: string, actor: MemoryActor, now = this.#now()): MemoryEntry {
    return this.#audited(() => this.#db.transaction(() => {
      const row = this.#row(candidateId);
      this.#authorize("edit", row, actor);
      if (row.status !== "active" || row.revision !== expectedRevision) {
        throw new MemoryLifecycleError("revision_conflict", `dynamic candidate ${candidateId} revision conflict`);
      }
      const nextTitle = title.normalize("NFKC").trim();
      const nextContent = content.normalize("NFKC").trim();
      if (nextTitle === "" || nextTitle.length > 120 || nextContent === "" || nextContent.length > 64_000) {
        throw new MemoryLifecycleError("invalid_input", "edited entry is invalid");
      }
      this.#refuseSecrets("edit", candidateId, nextTitle, nextContent, actor);
      // The old body gets an edited tombstone in the same transaction, so a
      // later Dream that reproduces it is dropped.
      this.#writeTombstone(row, "edited", actor);
      this.#db.query(`UPDATE dynamic_candidates SET title=?,content=?,content_digest=?,title_digest=?,content_form='summary',
          norm_digest=?,sensitive=?,statement_digest=NULL,evidence_excerpt='',revision=revision+1,content_revised_at=?,updated_at=? WHERE candidate_id=?`)
        .run(nextTitle, nextContent, rawDigest(nextContent), memoryDigest(nextTitle), memoryDigest(nextContent), this.#sensitiveFlag(row.origin, nextTitle, nextContent) ? 1 : 0, now, now, candidateId);
      this.#insertTerms(candidateId, nextTitle, nextContent);
      this.#audit("edit", "applied", { candidateId, actor });
      return this.get(candidateId)!;
    }).immediate());
  }

  restore(candidateId: string, actor: MemoryActor, now = this.#now()): MemoryEntry {
    return this.#audited(() => this.#db.transaction(() => {
      const row = this.#row(candidateId);
      if (this.isMigratedOut(candidateId)) {
        throw new MemoryLifecycleError("invalid_state", "entry was migrated to a personal store and cannot be restored here");
      }
      if (row.status === "forgotten") {
        throw new MemoryLifecycleError("forgotten_cannot_restore", "forgotten entries cannot be restored; write them again");
      }
      if (row.status === "rejected") {
        // Same authority as proposing: any human member or the operator.
        this.#db.query("UPDATE dynamic_candidates SET status='pending',expires_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?")
          .run(now + UNCONFIRMED_TTL_MS, now, candidateId);
        this.#revokeTombstones(candidateId, ["rejected"]);
        this.#audit("restore", "applied", { candidateId, actor, detail: { from: "rejected" } });
        return this.get(candidateId)!;
      }
      if (row.status === "retired") {
        this.#authorize("restore", row, actor);
        this.#db.query("UPDATE dynamic_candidates SET status='active',revision=revision+1,updated_at=? WHERE candidate_id=?").run(now, candidateId);
        this.#revokeTombstones(candidateId, ["retired"]);
        this.#insertTerms(candidateId, row.title, row.content);
        this.#audit("restore", "applied", { candidateId, actor, detail: { from: "retired" } });
        return this.get(candidateId)!;
      }
      if (row.status === "superseded") {
        this.#authorize("restore", row, actor);
        const current = this.#db.query("SELECT * FROM dynamic_candidates WHERE supersedes_candidate_id=? AND status='active'")
          .get(candidateId) as CandidateRow | null;
        if (current !== null) {
          // Reverse supersession needs retire authority over the current entry too.
          this.#authorize("retire", current, actor);
          this.#db.query("UPDATE dynamic_candidates SET status='superseded',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?")
            .run(now, now, current.candidate_id);
          this.#writeTombstone(current, "superseded", actor);
        }
        this.#db.query("UPDATE dynamic_candidates SET status='active',revision=revision+1,updated_at=? WHERE candidate_id=?").run(now, candidateId);
        this.#revokeTombstones(candidateId, ["superseded"]);
        this.#insertTerms(candidateId, row.title, row.content);
        this.#audit("restore", "applied", { candidateId, actor, detail: { from: "superseded", demoted: current?.candidate_id ?? null } });
        return this.get(candidateId)!;
      }
      throw new MemoryLifecycleError("invalid_state", "entry is not restorable");
    }).immediate());
  }

  // ---- forget (G3 copy list, C11 reports and cascade) ----

  #report(target: CandidateRow, forgetId: string, epoch: number, actor: MemoryActor, now: number): ForgetReport {
    const needles = [target.title, target.content].map(normalizeMemoryText).filter(text => text.length >= SHORT_TEXT);
    const related: ForgetReport["related"] = [];
    const scanStatus = needles.length === 0 ? "skipped_short_text" : "scanned";
    if (needles.length > 0) {
      const others = this.#db.query("SELECT candidate_id,revision,title,content,evidence_excerpt FROM dynamic_candidates WHERE candidate_id<>? AND status<>'forgotten' ORDER BY created_at,candidate_id")
        .all(target.candidate_id) as Array<{ candidate_id: string; revision: number; title: string; content: string; evidence_excerpt: string }>;
      for (const other of others) {
        const haystack = normalizeMemoryText(`${other.title}\n${other.content}\n${other.evidence_excerpt}`);
        if (needles.some(needle => haystack.includes(needle))) related.push({ candidate_id: other.candidate_id, revision: other.revision });
      }
    }
    const sources = [...new Set([
      ...(JSON.parse(target.source_refs_json) as SourceRef[]).map(ref => ref.message_id),
      ...(JSON.parse(target.source_message_ids_json) as string[]),
    ])];
    const insertExclusion = this.#db.query("INSERT OR IGNORE INTO forget_source_exclusions(message_id,forget_id,forget_epoch,created_at) VALUES(?,?,?,?)");
    for (const id of sources) insertExclusion.run(id, forgetId, epoch, now);
    const report: ForgetReport = {
      forgetId, candidateId: target.candidate_id, forgetEpoch: epoch, related, scanStatus,
      sourceStatus: sources.length === 0 ? "no_sources" : "excluded", createdAt: now,
    };
    this.#db.query(`INSERT INTO memory_forget_reports(forget_id,candidate_id,forget_epoch,related_json,scan_status,source_status,actor_id,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(forgetId, target.candidate_id, epoch, JSON.stringify(related), scanStatus,
      report.sourceStatus, actor.actorId ?? "operator", now);
    return report;
  }

  /** C1, C2, C5 for one entry; the caller owns the transaction and C3/C4. */
  #eraseEntry(target: CandidateRow, forgetId: string, epoch: number, actor: MemoryActor, now: number): void {
    const needles = [target.title, target.content].map(normalizeMemoryText).filter(text => text.length >= SHORT_TEXT);
    // C5 before C1: legacy prompts are matched against the text being erased.
    const referencing = this.#db.query(`SELECT message_id,runtime_run_id,retention_key FROM conversation_messages
        WHERE direction='assistant' AND EXISTS(
        SELECT 1 FROM json_each(conversation_messages.memory_refs_json) WHERE json_each.value=?)`)
      .all(target.candidate_id) as Array<{ message_id: string; runtime_run_id: string | null; retention_key: string | null }>;
    const promptInboxes = new Set<string>();
    // Receipts written before workspace 27 have no memory_disclosures rows, so the personal-side rows erased below are the only
    // link to the installation's copy (same runtime run id, same inbox): persist those ids as disclosure exclusions first.
    const insertDisclosure = this.#db.query(`INSERT OR IGNORE INTO forget_disclosure_exclusions(inbox_id,installation_id,runtime_run_id,forget_id,forget_epoch,created_at)
      VALUES(?,?,?,?,?,?)`);
    const excludeCopy = (inboxId: string, runId: string) => { insertDisclosure.run(inboxId, this.#installationId, runId, forgetId, epoch, now); };
    const inboxOf = (row: { runtime_run_id: string | null; retention_key: string | null }) => {
      if (row.retention_key?.startsWith("prompt:") === true) {
        const inboxId = row.retention_key.slice("prompt:".length);
        promptInboxes.add(inboxId);
        excludeCopy(inboxId, row.runtime_run_id ?? `control:${inboxId}`);
      } else if (row.runtime_run_id?.startsWith("control:") === true) {
        const inboxId = row.runtime_run_id.slice("control:".length);
        promptInboxes.add(inboxId);
        excludeCopy(inboxId, row.runtime_run_id);
      }
    };
    for (const row of referencing) {
      inboxOf(row);
      this.#db.query("DELETE FROM conversation_messages WHERE message_id=?").run(row.message_id);
    }
    const legacyPrompts = this.#db.query(`SELECT message_id,message_type,text,runtime_run_id,retention_key FROM conversation_messages
        WHERE direction='assistant' AND memory_refs_json='[]' AND message_type IN ('knowledge_candidate','control','announcement')`)
      .all() as Array<{ message_id: string; message_type: string; text: string; runtime_run_id: string | null; retention_key: string | null }>;
    const remove = this.#db.query("DELETE FROM conversation_messages WHERE message_id=?");
    for (const prompt of legacyPrompts) {
      const text = normalizeMemoryText(prompt.text);
      const matches = needles.length === 0
        ? prompt.message_type !== "announcement"
        : needles.some(needle => text.includes(needle));
      if (matches) {
        if (prompt.message_type !== "announcement") inboxOf(prompt);
        remove.run(prompt.message_id);
      }
    }
    // Prompts appended to foreground answers live only in the registry card.
    for (const ref of this.#db.query("SELECT inbox_id FROM memory_prompt_refs WHERE candidate_id=?").all(target.candidate_id) as { inbox_id: string }[]) {
      promptInboxes.add(ref.inbox_id);
    }
    this.#db.query("DELETE FROM memory_prompt_refs WHERE candidate_id=?").run(target.candidate_id);
    // M3: the durable link to every other store's copy of a receipt that disclosed this entry (the rows carry ids only).
    this.#db.query(`INSERT OR IGNORE INTO forget_disclosure_exclusions(inbox_id,installation_id,runtime_run_id,forget_id,forget_epoch,created_at)
      SELECT inbox_id,installation_id,runtime_run_id,?,?,? FROM memory_disclosures WHERE candidate_id=?`).run(forgetId, epoch, now, target.candidate_id);
    this.#db.query("DELETE FROM memory_disclosures WHERE candidate_id=?").run(target.candidate_id);
    // B2: usage signals are about this entry only; none survives its erasure.
    this.#db.query("DELETE FROM memory_usage_signals WHERE candidate_id=?").run(target.candidate_id);
    this.#db.query("DELETE FROM memory_group_meta WHERE candidate_id=?").run(target.candidate_id);
    // Registry copies of those prompts (outbound body, finalized card) are
    // redacted through mode A: the command carries inbox IDs only.
    if (promptInboxes.size > 0) {
      enqueueMemoryCommand(this.#db, {
        commandId: `prompt-redact:${target.candidate_id}:${forgetId}`,
        kind: "prompt_redact",
        payload: { inboxIds: [...promptInboxes].sort(), forgetId },
        now,
      });
    }
    // C6 (M5): every digest revision that listed E; the worker rewrites the
    // text of the announcements they created (events and projection).
    const digestCommands = new MemoryDigestStore(this.#db, this.#installationId).commandsListing(target.candidate_id);
    if (digestCommands.length > 0) {
      enqueueMemoryCommand(this.#db, {
        commandId: `announcement-redact:${target.candidate_id}:${forgetId}`,
        kind: "announcement_redact",
        payload: { commandIds: digestCommands, forgetId },
        now,
      });
    }
    this.#writeTombstone(target, "forgotten", actor);
    this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(target.candidate_id);
    this.#db.query("DELETE FROM memory_alias_terms WHERE candidate_id=?").run(target.candidate_id);
    this.#db.query("DELETE FROM memory_aliases WHERE candidate_id=?").run(target.candidate_id);
    this.#db.query(`UPDATE dynamic_candidates SET title='',content='',evidence_excerpt='',source_refs_json='[]',source_message_ids_json='[]',
        status='forgotten',deactivated_at=CASE WHEN status='active' THEN ? ELSE deactivated_at END,revision=revision+1,updated_at=?
      WHERE candidate_id=?`).run(now, now, target.candidate_id);
    this.#audit("forget", "applied", { candidateId: target.candidate_id, actor, detail: { forgetId, forgetEpoch: epoch } });
  }

  /** C3 and C4: all uncommitted Dream outputs and every free-text summary (V1 rule). */
  #redactDream(): void {
    // In-flight chunks are marked too; their late output is refused by the
    // epoch check in DreamLedger.prepare/commit and never reaches storage.
    this.#db.query(`UPDATE dream_chunks SET output_json=NULL,status='discarded_by_forget',error_text='discarded by forget'
      WHERE status NOT IN ('committed','expired','planned') OR (status='planned' AND output_json IS NOT NULL)`).run();
    this.#db.query("UPDATE dream_chunks SET summary='',summary_redacted=1 WHERE summary<>'' OR summary_redacted=0").run();
    this.#db.query("UPDATE dream_journal SET summary='',summary_redacted=1 WHERE summary<>'' OR summary_redacted=0").run();
  }

  /**
   * P2-3: an entry forgotten in the account's person store was injected into runs of every Agent store of that account. Those stores
   * advance their forget epoch (no entry is touched), so the Runtime host stops reusing a session that carries the erased text.
   */
  rotateForgetEpoch(now = this.#now()): number {
    return this.#db.transaction(() => {
      const epoch = this.#bumpEpoch(now);
      this.#audit("person.forget_rotated", "applied", { detail: { forgetEpoch: epoch } });
      return epoch;
    }).immediate();
  }

  #bumpEpoch(now: number): number {
    this.#db.query(`INSERT INTO dream_state(singleton,updated_at,forget_epoch) VALUES(1,?,1)
      ON CONFLICT(singleton) DO UPDATE SET forget_epoch=forget_epoch+1,updated_at=excluded.updated_at`).run(now);
    return this.forgetEpoch();
  }

  #withSecureDelete<T>(work: () => T): T {
    this.#db.exec("PRAGMA secure_delete=ON");
    const result = this.#db.transaction(work).immediate();
    // C9: commit, then truncate any WAL (no-op in rollback-journal mode).
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return result;
  }

  forget(candidateId: string, actor: MemoryActor, options: { cascade?: boolean; rebuildJournal?: () => void } = {}): ForgetResult {
    const now = this.#now();
    const result = this.#audited(() => this.#withSecureDelete(() => {
      const target = this.#row(candidateId);
      this.#authorize("forget", target, actor);
      if (target.status === "forgotten") throw new MemoryLifecycleError("invalid_state", "entry is already forgotten");
      const epoch = this.#bumpEpoch(now);
      const forgetId = crypto.randomUUID();
      // C11: the report is persisted before E's text is erased.
      const report = this.#report(target, forgetId, epoch, actor, now);
      const forgotten = [target.candidate_id];
      this.#eraseEntry(target, forgetId, epoch, actor, now);
      if (options.cascade === true) {
        for (const related of report.related) {
          const row = this.#row(related.candidate_id);
          if (row.status === "forgotten") continue;
          this.#authorize("forget", row, actor);
          this.#reportSources(row, forgetId, epoch, now);
          this.#eraseEntry(row, forgetId, epoch, actor, now);
          forgotten.push(row.candidate_id);
        }
      }
      this.#redactDream();
      options.rebuildJournal?.();
      return { forgetId, forgetEpoch: epoch, report, forgotten };
    }));
    this.#propagateForget(result.forgotten);
    return result;
  }

  #propagateForget(candidateIds: readonly string[]): void {
    if (candidateIds.length === 0) return;
    try { MemoryLifecycleService.forgetPropagators.get(this.#installationId)?.(candidateIds); } catch { /* best effort; re-migration reconciles */ }
    const targets = MemoryLifecycleService.sourceForgetPropagators.get(this.#installationId);
    if (targets !== undefined) {
      for (const [targetId, hook] of [...targets]) {
        try { hook(candidateIds); } catch { targets.delete(targetId); /* closed or unreachable target; the repair on the next DM open reconciles */ }
      }
    }
  }

  #reportSources(row: CandidateRow, forgetId: string, epoch: number, now: number): void {
    const sources = [...new Set([
      ...(JSON.parse(row.source_refs_json) as SourceRef[]).map(ref => ref.message_id),
      ...(JSON.parse(row.source_message_ids_json) as string[]),
    ])];
    const insert = this.#db.query("INSERT OR IGNORE INTO forget_source_exclusions(message_id,forget_id,forget_epoch,created_at) VALUES(?,?,?,?)");
    for (const id of sources) insert.run(id, forgetId, epoch, now);
  }

  /** --cascade-from: reads only the stored report; E's erased text is never consulted. */
  cascadeFrom(forgetId: string, actor: MemoryActor, options: { rebuildJournal?: () => void } = {}): CascadeFromResult {
    const now = this.#now();
    const outcome = this.#withSecureDelete(() => {
      const report = this.forgetReport(forgetId);
      if (report === null) throw new MemoryLifecycleError("not_found", "forget report not found");
      const result: CascadeFromResult = { forgetId: null, forgotten: [], skippedChanged: [], skippedForgotten: [], skippedForbidden: [] };
      const eligible: CandidateRow[] = [];
      for (const related of report.related) {
        const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE candidate_id=?").get(related.candidate_id) as CandidateRow | null;
        if (row === null || row.status === "forgotten") { result.skippedForgotten.push(related.candidate_id); continue; }
        if (row.revision !== related.revision) { result.skippedChanged.push(related.candidate_id); continue; }
        const decision = authorizeLifecycle("forget", { scope: row.scope, use: row.use, tier: row.tier, confirmedVia: row.confirmed_via,
          proposerActorId: row.proposer_actor_id, confirmedByActorId: row.confirmed_by_actor_id }, actor);
        if (!decision.allowed) { result.skippedForbidden.push(related.candidate_id); continue; }
        eligible.push(row);
      }
      if (eligible.length === 0) return result;
      const epoch = this.#bumpEpoch(now);
      const cascadeId = crypto.randomUUID();
      for (const row of eligible) {
        this.#reportSources(row, cascadeId, epoch, now);
        this.#eraseEntry(row, cascadeId, epoch, actor, now);
        result.forgotten.push(row.candidate_id);
      }
      this.#redactDream();
      options.rebuildJournal?.();
      this.#audit("forget_cascade_from", "applied", { actor, detail: { forgetId, cascadeId, forgotten: result.forgotten, skippedChanged: result.skippedChanged } });
      return { ...result, forgetId: cascadeId };
    });
    this.#propagateForget(outcome.forgotten);
    return outcome;
  }

  forgetReport(forgetId: string): ForgetReport | null {
    const row = this.#db.query("SELECT * FROM memory_forget_reports WHERE forget_id=?").get(forgetId) as {
      forget_id: string; candidate_id: string; forget_epoch: number; related_json: string;
      scan_status: ForgetReport["scanStatus"]; source_status: ForgetReport["sourceStatus"]; created_at: number;
    } | null;
    return row === null ? null : {
      forgetId: row.forget_id, candidateId: row.candidate_id, forgetEpoch: row.forget_epoch,
      related: JSON.parse(row.related_json) as ForgetReport["related"], scanStatus: row.scan_status,
      sourceStatus: row.source_status, createdAt: row.created_at,
    };
  }

  forgetReports(): ForgetReport[] {
    return (this.#db.query("SELECT forget_id FROM memory_forget_reports ORDER BY created_at,forget_id").all() as { forget_id: string }[])
      .map(row => this.forgetReport(row.forget_id)!);
  }

  /** forget --subject: member settings and any legacy member rows of that actor (C7). */
  forgetSubject(subjectActorId: string, actor: MemoryActor): { settingsDeleted: number; entriesForgotten: string[] } {
    if (actor.role !== "operator" && actor.actorId !== subjectActorId) throw new MemoryLifecycleError("forbidden", "forget_subject_requires_operator_or_self");
    const now = this.#now();
    const outcome = this.#withSecureDelete(() => {
      const settings = this.#db.query("DELETE FROM member_settings WHERE actor_id=?").run(subjectActorId);
      const rows = this.#db.query("SELECT * FROM dynamic_candidates WHERE scope='member' AND subject_actor_id=? AND status<>'forgotten'")
        .all(subjectActorId) as CandidateRow[];
      const forgotten: string[] = [];
      if (rows.length > 0) {
        const epoch = this.#bumpEpoch(now);
        const forgetId = crypto.randomUUID();
        for (const row of rows) {
          this.#reportSources(row, forgetId, epoch, now);
          this.#eraseEntry(row, forgetId, epoch, { ...actor, role: "operator" }, now);
          forgotten.push(row.candidate_id);
        }
        this.#redactDream();
      }
      this.#audit("forget_subject", "applied", { actor, detail: { settingsDeleted: Number(settings.changes), entries: forgotten.length } });
      return { settingsDeleted: Number(settings.changes), entriesForgotten: forgotten };
    });
    this.#propagateForget(outcome.entriesForgotten);
    return outcome;
  }

  /** C5 for prompts that exist only in a registry copy (e.g. appended to a streamed answer). */
  recordPromptRef(inboxId: string, candidateIds: readonly string[]): void {
    const insert = this.#db.query("INSERT OR IGNORE INTO memory_prompt_refs(inbox_id,candidate_id,created_at) VALUES(?,?,?)");
    for (const id of candidateIds) insert.run(inboxId, id, this.#now());
  }

  /**
   * M3: a retained receipt rendered these entries' content. Recorded in this store (ids only) so a later forget can exclude the
   * receipt's copies in other stores (the DM installation workspace) even after the receipt rows here are erased.
   */
  recordDisclosure(candidateIds: readonly string[], where: { installationId: string; inboxId: string; runtimeRunId?: string }): void {
    if (candidateIds.length === 0) return;
    const insert = this.#db.query("INSERT OR IGNORE INTO memory_disclosures(candidate_id,installation_id,inbox_id,runtime_run_id,recorded_at) VALUES(?,?,?,?,?)");
    const runId = where.runtimeRunId ?? `control:${where.inboxId}`;
    this.#db.transaction(() => {
      for (const id of new Set(candidateIds)) insert.run(id, where.installationId, where.inboxId, runId, this.#now());
    })();
  }

  // ---- member settings (M2-c) ----

  memberSettings(actorId: string): Record<string, string> {
    return Object.fromEntries((this.#db.query("SELECT key,value FROM member_settings WHERE actor_id=? ORDER BY key").all(actorId) as { key: string; value: string }[])
      .map(row => [row.key, row.value]));
  }

  memberSettingsCount(): number {
    return Number((this.#db.query("SELECT COUNT(*) AS n FROM member_settings").get() as { n: number }).n);
  }

  /** Only the member themself (group) or the operator (CLI) may set; never models or Dream. */
  setMemberSetting(subjectActorId: string, key: "reply_language", value: "zh" | "en", actor: MemoryActor): void {
    if (actor.role !== "operator" && actor.actorId !== subjectActorId) throw new MemoryLifecycleError("forbidden", "settings_are_personal");
    if (key !== "reply_language" || (value !== "zh" && value !== "en")) throw new MemoryLifecycleError("invalid_input", "unsupported member setting");
    this.#db.transaction(() => {
      this.#db.query(`INSERT INTO member_settings(actor_id,key,value,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(actor_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(subjectActorId, key, value, this.#now());
      this.#audit("member_setting", "applied", { actor, detail: { key } });
    }).immediate();
  }

  /** `清除我的设置`: only the member (stewards may not clear someone else's settings). */
  clearMemberSettings(subjectActorId: string, actor: MemoryActor): number {
    if (actor.role !== "operator" && actor.actorId !== subjectActorId) throw new MemoryLifecycleError("forbidden", "settings_are_personal");
    this.#db.exec("PRAGMA secure_delete=ON");
    return this.#db.transaction(() => {
      const changed = this.#db.query("DELETE FROM member_settings WHERE actor_id=?").run(subjectActorId);
      this.#audit("member_setting_clear", "applied", { actor, detail: { deleted: Number(changed.changes) } });
      return Number(changed.changes);
    }).immediate();
  }

  // ---- observer passes (L1 for the observer) ----

  /**
   * Persists the pass only when the epoch is still `epoch`; otherwise the
   * caller must reassemble its input (returns null).
   */
  beginObserverPass(inboxId: string, epoch: number, inputDigest: string, status: "running" | "skipped_all_excluded" = "running"): { passId: string; startForgetEpoch: number } | null {
    return this.#db.transaction(() => {
      if (this.forgetEpoch() !== epoch) return null;
      const passId = crypto.randomUUID();
      const now = this.#now();
      this.#db.query(`INSERT INTO observer_passes(pass_id,inbox_id,start_forget_epoch,input_digest,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?)`).run(passId, inboxId, epoch, inputDigest, status, now, now);
      return { passId, startForgetEpoch: epoch };
    }).immediate();
  }

  settleObserverPass(passId: string, status: "committed" | "no_candidate" | "discarded_by_forget" | "failed"): void {
    this.#db.query("UPDATE observer_passes SET status=?,updated_at=? WHERE pass_id=? AND status='running'").run(status, this.#now(), passId);
  }

  observerPasses(): Array<{ passId: string; inboxId: string; startForgetEpoch: number; status: string }> {
    return (this.#db.query("SELECT pass_id,inbox_id,start_forget_epoch,status FROM observer_passes ORDER BY created_at,pass_id").all() as Array<{
      pass_id: string; inbox_id: string; start_forget_epoch: number; status: string;
    }>).map(r => ({ passId: r.pass_id, inboxId: r.inbox_id, startForgetEpoch: r.start_forget_epoch, status: r.status }));
  }

  // ---- retention (M2-d) ----

  /**
   * Hourly cleanup: expired unconfirmed entries (pending, and active observation / legacy_auto; confirmed never expire) become forgotten with their
   * text removed (expiry writes no tombstone), and journal summaries older
   * than 30 days are cleared.
   */
  expireUnconfirmed(now: number): { expired: number; summariesCleared: number } {
    this.#db.exec("PRAGMA secure_delete=ON");
    return this.#db.transaction(() => {
      const rows = this.#db.query(`SELECT candidate_id FROM dynamic_candidates
        WHERE (status='pending' OR (status='active' AND tier IN ('observation','legacy_auto')))
        AND expires_at IS NOT NULL AND expires_at<=?`)
        .all(now) as { candidate_id: string }[];
      for (const row of rows) {
        this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(row.candidate_id);
        this.#db.query(`UPDATE dynamic_candidates SET title='',content='',evidence_excerpt='',source_refs_json='[]',
            source_message_ids_json='[]',status='forgotten',revision=revision+1,updated_at=? WHERE candidate_id=?`).run(now, row.candidate_id);
        this.#audit("expire", "applied", { candidateId: row.candidate_id });
      }
      const cutoff = now - JOURNAL_SUMMARY_RETENTION_MS;
      const journal = this.#db.query("UPDATE dream_journal SET summary='' WHERE summary<>'' AND created_at<=?").run(cutoff);
      const chunks = this.#db.query("UPDATE dream_chunks SET summary='' WHERE summary<>'' AND committed_at IS NOT NULL AND committed_at<=?").run(cutoff);
      // Exclusions live only as long as the message they name.
      this.#db.query("DELETE FROM forget_source_exclusions WHERE message_id NOT IN (SELECT message_id FROM conversation_messages)").run();
      // Observer passes only matter while their window's messages are retained.
      this.#db.query("DELETE FROM observer_passes WHERE updated_at<=?").run(cutoff);
      return { expired: rows.length, summariesCleared: Number(journal.changes) + Number(chunks.changes) };
    }).immediate();
  }

  /** P1-5: in a personal store, content matching the sensitive lexicon is stored (not refused) with sensitive=1. Outcome rows are exempt. */
  #sensitiveFlag(origin: string, title: string, content: string): boolean {
    return this.#personal() && origin !== HOST_OUTCOME_ORIGIN && isSensitiveContent(`${title}\n${content}`);
  }

  /** Throws `secret_detected` (audited with rule names only) when an edited or replacement body looks like a credential. */
  #refuseSecrets(action: string, candidateId: string, title: string, content: string, actor: MemoryActor): void {
    if (secretRules(title, content).length === 0) return;
    // #audited writes the rejection (reason only, never text) after the transaction rolls back.
    throw new MemoryLifecycleError("secret_detected", "secret_detected", { action, candidateId, actor });
  }

  /** P1-1: the live (active or pending) entry carrying this statement digest, if any. */
  findByStatementDigest(digest: string): MemoryEntry | null {
    const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE statement_digest=? AND status IN ('active','pending') ORDER BY created_at LIMIT 1")
      .get(digest) as CandidateRow | null;
    return row === null ? null : entryFromRow(row);
  }

  /** Fills `norm_digest` for rows written before the column existed (or by paths that do not set it); a no-op once all are set. */
  #backfillNormDigests(): void {
    const rows = this.#db.query("SELECT candidate_id,content FROM dynamic_candidates WHERE norm_digest IS NULL AND status<>'forgotten'")
      .all() as { candidate_id: string; content: string }[];
    if (rows.length === 0) return;
    const update = this.#db.query("UPDATE dynamic_candidates SET norm_digest=? WHERE candidate_id=?");
    for (const row of rows) update.run(memoryDigest(row.content), row.candidate_id);
  }

  /**
   * P0-7: use renews an observation. Personal governance only; extends `expires_at` of active, non-host-outcome observations to
   * now + 90 days (never shortens, never touches confirmed, pending or outcome rows). Returns how many rows were renewed.
   */
  renewObservations(candidateIds: readonly string[], now = this.#now()): number {
    if (!this.#personal() || candidateIds.length === 0) return 0;
    const target = now + PERSONAL_OBSERVATION_TTL_MS;
    const update = this.#db.query(`UPDATE dynamic_candidates SET expires_at=? WHERE candidate_id=? AND status='active' AND tier='observation'
      AND origin<>? AND expires_at IS NOT NULL AND expires_at>? AND expires_at<?`);
    return this.#db.transaction(() => {
      let renewed = 0;
      for (const id of new Set(candidateIds)) renewed += Number(update.run(target, id, HOST_OUTCOME_ORIGIN, now, target).changes);
      return renewed;
    }).immediate();
  }

  /**
   * P1-3: bound injections count as use. Increments use_count and sets last_used_at for the given active entries; called in the
   * same transaction as renewObservations. Returns how many rows were marked.
   */
  markUsed(candidateIds: readonly string[], now = this.#now()): number {
    if (candidateIds.length === 0) return 0;
    const update = this.#db.query("UPDATE dynamic_candidates SET use_count=use_count+1,last_used_at=? WHERE candidate_id=? AND status='active'");
    return this.#db.transaction(() => {
      let marked = 0;
      for (const id of new Set(candidateIds)) marked += Number(update.run(now, id).changes);
      return marked;
    }).immediate();
  }

  // ---- B2 usage signals (personal stores; table `memory_usage_signals`, workspace 31) -------------------------------------------

  /**
   * The dynamic entries (profile and retrieval channels, never outcome rows) that were really submitted with one run, in injection
   * order. Forgotten or emptied rows are skipped. Empty for a group store: usage signals are a personal-store concept.
   */
  injectedEntriesForRun(runtimeRunId: string): MemoryEntry[] {
    if (!this.#personal() || runtimeRunId === "") return [];
    const rows = this.#db.query(`SELECT candidate_id FROM memory_injections WHERE runtime_run_id=? AND state='submitted' AND channel IN ('profile','retrieval')
      GROUP BY candidate_id ORDER BY MIN(admission_seq),MIN(ordinal)`).all(runtimeRunId) as Array<{ candidate_id: string }>;
    const entries: MemoryEntry[] = [];
    for (const row of rows) {
      const entry = this.get(row.candidate_id);
      if (entry !== null && entry.status !== "forgotten" && entry.content !== "") entries.push(entry);
    }
    return entries;
  }

  /**
   * Idempotent by (candidate, run, signal): re-judging a run or re-confirming adds nothing. Personal stores only, and only for
   * entries that still exist (a forgotten one never gets a row). Returns the rows actually inserted.
   */
  recordUsageSignals(signals: ReadonlyArray<{ candidateId: string; signal: UsageSignal }>, runtimeRunId: string, at = this.#now()): number {
    if (!this.#personal() || signals.length === 0) return 0;
    const exists = this.#db.query("SELECT 1 FROM dynamic_candidates WHERE candidate_id=? AND status<>'forgotten'");
    const insert = this.#db.query("INSERT OR IGNORE INTO memory_usage_signals(signal_id,candidate_id,runtime_run_id,signal,at) VALUES(?,?,?,?,?)");
    return this.#db.transaction(() => {
      let inserted = 0;
      for (const item of signals) {
        if (exists.get(item.candidateId) === null) continue;
        inserted += Number(insert.run(crypto.randomUUID(), item.candidateId, runtimeRunId, item.signal, at).changes);
      }
      return inserted;
    }).immediate();
  }

  /**
   * `corrected` for each id plus the audit row `usage.corrected` linking it to the new fact that replaces it (null when the
   * correction produced no stored fact). Nothing is superseded here; nightly maintenance decides.
   */
  recordCorrections(corrected: ReadonlyArray<{ candidateId: string; byCandidateId: string | null }>, runtimeRunId: string, at = this.#now()): number {
    if (!this.#personal() || corrected.length === 0) return 0;
    return this.#db.transaction(() => {
      const inserted = this.recordUsageSignals(corrected.map(item => ({ candidateId: item.candidateId, signal: "corrected" as const })), runtimeRunId, at);
      for (const item of corrected) {
        this.#audit("usage.corrected", "applied", { candidateId: item.candidateId, detail: { runtimeRunId, correctedBy: item.byCandidateId } });
      }
      return inserted;
    }).immediate();
  }

  /** Signal counts per entry (one query); entries without signals are absent from the map. */
  usageCounts(candidateIds: readonly string[]): Map<string, UsageCounts> {
    const result = new Map<string, UsageCounts>();
    const unique = [...new Set(candidateIds)];
    for (let start = 0; start < unique.length; start += 400) {
      const chunk = unique.slice(start, start + 400);
      const rows = this.#db.query(`SELECT candidate_id,signal,COUNT(*) AS n FROM memory_usage_signals
        WHERE candidate_id IN (${chunk.map(() => "?").join(",")}) GROUP BY candidate_id,signal`).all(...chunk) as Array<{ candidate_id: string; signal: UsageSignal; n: number }>;
      for (const row of rows) {
        const counts = result.get(row.candidate_id) ?? emptyUsageCounts();
        counts[row.signal] = Number(row.n);
        result.set(row.candidate_id, counts);
      }
    }
    return result;
  }

  /** B3: every usage signal row of the store (evidence for the nightly maintenance planner); small by construction (one row per memory x run x signal). */
  usageSignalRows(): Array<{ candidateId: string; runtimeRunId: string; signal: UsageSignal; at: number }> {
    return (this.#db.query("SELECT candidate_id,runtime_run_id,signal,at FROM memory_usage_signals ORDER BY at,signal_id").all() as Array<{ candidate_id: string; runtime_run_id: string; signal: UsageSignal; at: number }>)
      .map(row => ({ candidateId: row.candidate_id, runtimeRunId: row.runtime_run_id, signal: row.signal, at: Number(row.at) }));
  }

  /** B3: audit rows of the given actions in write order, with their reason and candidate (detail parsed). */
  auditEvents(actions: readonly string[]): Array<{ sequence: number; action: string; reason: string; candidateId: string | null; detail: Record<string, unknown>; createdAt: number }> {
    if (actions.length === 0) return [];
    return (this.#db.query(`SELECT sequence,action,reason,candidate_id,detail_json,created_at FROM memory_audit_events
      WHERE action IN (${actions.map(() => "?").join(",")}) ORDER BY sequence`).all(...actions) as Array<{ sequence: number; action: string; reason: string; candidate_id: string | null; detail_json: string; created_at: number }>)
      .map(row => ({ sequence: Number(row.sequence), action: row.action, reason: row.reason, candidateId: row.candidate_id, detail: JSON.parse(row.detail_json) as Record<string, unknown>, createdAt: Number(row.created_at) }));
  }

  /**
   * B3 maintenance, personal stores only: an active UNCONFIRMED observation (tier observation / legacy_auto, retrieval use, not a host
   * outcome row) the host may change without the owner. Confirmed, profile and outcome rows are refused here whatever the planner says.
   */
  #autoChangeable(candidateId: string): CandidateRow | null {
    if (!this.#personal()) return null;
    const row = this.#db.query("SELECT * FROM dynamic_candidates WHERE candidate_id=?").get(candidateId) as CandidateRow | null;
    if (row === null || row.status !== "active" || row.use === "profile" || row.origin === HOST_OUTCOME_ORIGIN || row.kind === "outcome") return null;
    return row.tier === "observation" || row.tier === "legacy_auto" ? row : null;
  }

  /**
   * B3: the old observation becomes `superseded` by an existing active fact (pointer, terms and audit like consolidation's supersede; no
   * tombstone). `at` (the maintenance clock) is stored in the audit detail as the evidence watermark of the old entry.
   */
  maintenanceSupersede(oldCandidateId: string, byCandidateId: string, reason: string, now = this.#now()): boolean {
    return this.#db.transaction(() => {
      const old = this.#autoChangeable(oldCandidateId);
      const by = this.#db.query("SELECT candidate_id,status,supersedes_candidate_id FROM dynamic_candidates WHERE candidate_id=?").get(byCandidateId) as
        { candidate_id: string; status: string; supersedes_candidate_id: string | null } | null;
      if (old === null || by === null || by.status !== "active" || oldCandidateId === byCandidateId) return false;
      this.#db.query("UPDATE dynamic_candidates SET status='superseded',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=? AND status='active'").run(now, now, oldCandidateId);
      this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(oldCandidateId);
      if (by.supersedes_candidate_id === null) this.#db.query("UPDATE dynamic_candidates SET supersedes_candidate_id=? WHERE candidate_id=?").run(oldCandidateId, byCandidateId);
      this.#audit("supersede", "applied", { candidateId: oldCandidateId, actor: HOST_OUTCOME_ACTOR, reason, detail: { replacement: byCandidateId, at: now } });
      return true;
    }).immediate();
  }

  /** B3: the reversible retire of an unconfirmed observation (no tombstone, like the cap eviction); the owner's restore brings it back. */
  maintenanceRetire(candidateId: string, reason: string, now = this.#now()): boolean {
    return this.#db.transaction(() => {
      if (this.#autoChangeable(candidateId) === null) return false;
      this.#db.query("UPDATE dynamic_candidates SET status='retired',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=? AND status='active'").run(now, now, candidateId);
      this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(candidateId);
      this.#audit("retire", "applied", { candidateId, actor: HOST_OUTCOME_ACTOR, reason, detail: { at: now } });
      return true;
    }).immediate();
  }

  /**
   * P0-4: keeps at most `maxActive` active entries. Over the cap the oldest active observations are retired (audited, no tombstone);
   * confirmed, profile, legacy and outcome rows are never touched, so a store full of those simply stays over the cap.
   */
  enforceCaps(options: { maxActive: number }, now = this.#now()): { retired: number } {
    return this.#db.transaction(() => {
      const active = Number((this.#db.query("SELECT COUNT(*) AS n FROM dynamic_candidates WHERE status='active'").get() as { n: number }).n);
      const excess = active - options.maxActive;
      if (excess <= 0) return { retired: 0 };
      const rows = this.#db.query(`SELECT candidate_id FROM dynamic_candidates WHERE status='active' AND tier='observation' AND origin<>?
        ORDER BY COALESCE(activated_at,created_at),candidate_id LIMIT ?`).all(HOST_OUTCOME_ORIGIN, excess) as { candidate_id: string }[];
      for (const row of rows) {
        this.#db.query("UPDATE dynamic_candidates SET status='retired',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=?").run(now, now, row.candidate_id);
        this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(row.candidate_id);
        this.#audit("retire", "applied", { candidateId: row.candidate_id, reason: "cap_enforced", detail: { max_active: options.maxActive } });
      }
      return { retired: rows.length };
    }).immediate();
  }

  // ---- G1 (b) session reuse check: the forget-epoch rule rotates; entry changes are only reported (S5a) ----

  sessionReusable(session: { createdAt: number; createdForgetEpoch: number | null }, now: number): { reusable: boolean; reason: string; observedChange?: string } {
    return this.#db.transaction(() => {
      const epoch = this.forgetEpoch();
      if ((session.createdForgetEpoch ?? 0) < epoch) return { reusable: false, reason: "forget_epoch" };
      const created = session.createdAt;
      const deactivated = this.#db.query(`SELECT 1 FROM dynamic_candidates WHERE scope='group' AND activated_at IS NOT NULL
        AND status<>'active' AND deactivated_at IS NOT NULL AND deactivated_at>? LIMIT 1`).get(created);
      if (deactivated !== null) return { reusable: true, reason: "", observedChange: "entry_deactivated" };
      const expired = this.#db.query(`SELECT 1 FROM dynamic_candidates WHERE scope='group' AND activated_at IS NOT NULL
        AND expires_at IS NOT NULL AND expires_at>? AND expires_at<=? LIMIT 1`).get(created, now);
      if (expired !== null) return { reusable: true, reason: "", observedChange: "entry_expired" };
      const revised = this.#db.query(`SELECT 1 FROM dynamic_candidates WHERE scope='group'
        AND content_revised_at IS NOT NULL AND content_revised_at>? LIMIT 1`).get(created);
      if (revised !== null) return { reusable: true, reason: "", observedChange: "entry_revised" };
      return { reusable: true, reason: "" };
    })();
  }

  /**
   * P1-2 Dream consolidation (personal stores only): writes one merged observation (origin dream) and supersedes the cluster's
   * members. Confirmed / profile rows are never superseded here. The merged entry is created first (secret scan, tombstone,
   * forget-epoch gate and duplicate checks all apply); only when it was created are the members superseded, in one transaction.
   */
  consolidate(input: {
    supersededIds: readonly string[];
    merged: { statement: string; factType: FactType; kind: MemoryKind; confidence: number | null; useCount: number; subject?: string | null };
    sourceRuntimeRunId: string;
    sourceForgetEpoch: number | null;
    createdByAgentId: string | null;
    actor: MemoryActor;
    now?: number;
  }): { outcome: "merged"; entry: MemoryEntry; superseded: string[] } | { outcome: "suppressed"; reason: string } {
    if (!this.#personal() || input.actor.role !== "host") return { outcome: "suppressed", reason: "scope_rejected" };
    const now = input.now ?? this.#now();
    const targets = input.supersededIds.filter(id => {
      const row = this.#db.query("SELECT status,tier,use FROM dynamic_candidates WHERE candidate_id=?").get(id) as { status: string; tier: string | null; use: string } | null;
      return row !== null && row.status === "active" && row.tier !== "confirmed" && row.use !== "profile";
    });
    if (targets.length === 0) return { outcome: "suppressed", reason: "nothing_to_supersede" };
    const created = this.create({
      origin: "dream", sourceRuntimeRunId: input.sourceRuntimeRunId, kind: input.merged.kind, installationKind: "direct",
      title: input.merged.statement.slice(0, 120), content: input.merged.statement, factType: input.merged.factType,
      subject: input.merged.subject ?? null, confidence: input.merged.confidence, statementDigest: statementDigest(input.merged.statement),
      createdByAgentId: input.createdByAgentId, learning: { sourceForgetEpoch: input.sourceForgetEpoch },
      activate: { tier: "observation" }, createdAt: now,
    });
    if (created.outcome !== "created") return { outcome: "suppressed", reason: created.outcome === "suppressed" ? created.reason : created.outcome };
    const entryId = created.entry.candidateId;
    this.#db.transaction(() => {
      this.#db.query("UPDATE dynamic_candidates SET use_count=?,supersedes_candidate_id=? WHERE candidate_id=?").run(input.merged.useCount, targets[0]!, entryId);
      for (const id of targets) {
        this.#db.query("UPDATE dynamic_candidates SET status='superseded',deactivated_at=?,revision=revision+1,updated_at=? WHERE candidate_id=? AND status='active'").run(now, now, id);
        this.#db.query("DELETE FROM dynamic_terms WHERE candidate_id=?").run(id);
        this.#audit("supersede", "applied", { candidateId: id, actor: input.actor, reason: "dream_consolidated", detail: { replacement: entryId } });
      }
    }).immediate();
    return { outcome: "merged", entry: this.get(entryId)!, superseded: targets };
  }
}
