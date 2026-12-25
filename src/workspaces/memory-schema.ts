import type { Database } from "bun:sqlite";

import { memoryDigest, termsSignature } from "../knowledge/memory-tombstones.ts";
import { TERMS_VERSION, aliasTerms, indexTerms } from "../knowledge/tokenizer.ts";

/**
 * Group memory M2 (plan 2.10.2, M2-a) workspace schema. Idempotent: every
 * step detects its own completion, so it runs for fresh and migrated
 * workspaces alike inside WorkspaceStore.open's IMMEDIATE transaction.
 *
 * C8: none of the tables added here stores entry text except
 * dynamic_candidates itself. Tombstones keep digests and hashed term
 * signatures only; outbox payloads, reports and audit rows keep IDs,
 * revisions and digests.
 */

export const MEMORY_ORIGINS = [
  "observer", "observer_fallback", "qa_accumulator", "explicit_distill",
  "explicit_remember", "feedback", "dream", "a2a_dream", "operator", "agent_tool",
  "legacy_unknown", "host_outcome", "extractor", "bundle_import",
] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];

const DYNAMIC_CANDIDATES_V21 = `
  CREATE TABLE dynamic_candidates(
    candidate_id TEXT PRIMARY KEY,
    short_code TEXT,
    source_runtime_run_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'solution' CHECK(kind IN (
      'solution','decision','suggestion','issue','convention','preference','outcome'
    )),
    source_message_ids_json TEXT NOT NULL DEFAULT '[]',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    title_digest TEXT NOT NULL DEFAULT '',
    evidence_excerpt TEXT NOT NULL DEFAULT '',
    content_form TEXT NOT NULL DEFAULT 'summary' CHECK(content_form IN ('summary','transcript')),
    status TEXT NOT NULL CHECK(status IN (
      'pending','active','rejected','retired','superseded','forgotten'
    )),
    tier TEXT CHECK(tier IS NULL OR tier IN ('confirmed','observation','legacy_auto')),
    use TEXT NOT NULL DEFAULT 'retrieval' CHECK(use IN ('profile','retrieval')),
    scope TEXT NOT NULL DEFAULT 'group' CHECK(scope IN ('group','member')),
    subject_actor_id TEXT,
    origin TEXT NOT NULL,
    proposer_actor_id TEXT,
    confirmed_by_actor_id TEXT,
    confirmed_via TEXT CHECK(confirmed_via IS NULL OR confirmed_via IN ('group','cli','console')),
    created_by_agent_id TEXT,
    supersedes_candidate_id TEXT,
    restored_from TEXT,
    source_refs_json TEXT NOT NULL DEFAULT '[]',
    expires_at INTEGER,
    revision INTEGER NOT NULL,
    content_revised_at INTEGER,
    deactivated_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    activated_at INTEGER,
    CHECK(scope='group' OR subject_actor_id IS NOT NULL)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_dynamic_candidate_short_code ON dynamic_candidates(short_code);
  CREATE INDEX IF NOT EXISTS idx_dynamic_candidate_status ON dynamic_candidates(status,scope,expires_at);
`;

const MEMORY_TABLES = `
  CREATE TABLE IF NOT EXISTS memory_tombstones(
    tombstone_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK(scope IN ('group','member')),
    subject_actor_id TEXT NOT NULL DEFAULT '',
    content_digest TEXT NOT NULL,
    title_digest TEXT NOT NULL,
    terms_signature TEXT NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('rejected','retired','superseded','edited','forgotten')),
    candidate_id TEXT NOT NULL,
    candidate_revision INTEGER NOT NULL,
    actor_id TEXT,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_memory_tombstone_key
    ON memory_tombstones(scope,subject_actor_id,content_digest) WHERE revoked_at IS NULL;
  CREATE TABLE IF NOT EXISTS member_settings(
    actor_id TEXT NOT NULL,
    key TEXT NOT NULL CHECK(key IN ('reply_language')),
    value TEXT NOT NULL CHECK(value IN ('zh','en')),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(actor_id,key)
  );
  CREATE TABLE IF NOT EXISTS memory_outbox(
    command_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','applied','dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    applied_at INTEGER,
    last_error TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS forget_source_exclusions(
    message_id TEXT NOT NULL,
    forget_id TEXT NOT NULL,
    forget_epoch INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(message_id,forget_id)
  );
  CREATE INDEX IF NOT EXISTS idx_forget_exclusion_epoch ON forget_source_exclusions(forget_epoch);
  CREATE TABLE IF NOT EXISTS memory_forget_reports(
    forget_id TEXT PRIMARY KEY,
    candidate_id TEXT NOT NULL,
    forget_epoch INTEGER NOT NULL,
    related_json TEXT NOT NULL,
    scan_status TEXT NOT NULL CHECK(scan_status IN ('scanned','skipped_short_text')),
    source_status TEXT NOT NULL CHECK(source_status IN ('excluded','no_sources')),
    actor_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS observer_passes(
    pass_id TEXT PRIMARY KEY,
    inbox_id TEXT NOT NULL,
    start_forget_epoch INTEGER NOT NULL,
    input_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN (
      'running','committed','no_candidate','discarded_by_forget','skipped_all_excluded','failed'
    )),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memory_prompt_refs(
    inbox_id TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(inbox_id,candidate_id)
  );
  -- Workspace 27 (M3): where an entry's text was disclosed in a retained receipt (ids only). A forget moves these rows into
  -- forget_disclosure_exclusions, which outlive the erased receipt rows so the other store's copy stays out of the context.
  CREATE TABLE IF NOT EXISTS memory_disclosures(
    candidate_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    inbox_id TEXT NOT NULL,
    runtime_run_id TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY(candidate_id,installation_id,inbox_id)
  );
  CREATE TABLE IF NOT EXISTS forget_disclosure_exclusions(
    inbox_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    runtime_run_id TEXT NOT NULL,
    forget_id TEXT NOT NULL,
    forget_epoch INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(inbox_id,installation_id,forget_id)
  );
  CREATE INDEX IF NOT EXISTS idx_forget_disclosure_epoch ON forget_disclosure_exclusions(forget_epoch);
  CREATE TABLE IF NOT EXISTS memory_audit_events(
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('applied','rejected')),
    reason TEXT NOT NULL DEFAULT '',
    candidate_id TEXT,
    actor_id TEXT,
    actor_role TEXT,
    via TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_audit_action ON memory_audit_events(action,candidate_id);
`;

function columns(db: Database, table: string): Set<string> {
  return new Set((db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));
}

function tableExists(db: Database, table: string): boolean {
  return db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== null;
}

function addColumn(db: Database, table: string, column: string, ddl: string, backfill?: string): boolean {
  if (!tableExists(db, table) || columns(db, table).has(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  if (backfill !== undefined) db.exec(backfill);
  return true;
}

const DREAM_RUN_ID = /^[^#]+#\d+$/u;

interface LegacyCandidateRow {
  candidate_id: string;
  short_code: string | null;
  source_runtime_run_id: string;
  kind: string;
  source_message_ids_json: string;
  title: string;
  content: string;
  content_digest: string;
  status: "pending" | "active" | "rejected";
  revision: number;
  created_at: number;
  updated_at: number;
  activated_at: number | null;
}

export interface MemoryMigrationAudit {
  migratedRows: number;
  byOrigin: Record<string, number>;
  byTier: Record<string, number>;
  legacyAuto: number;
  rejectedTombstones: number;
}

const DAY_MS = 24 * 60 * 60 * 1_000;

function historicalOrigin(row: LegacyCandidateRow): { origin: MemoryOrigin; proposer: string | null } {
  const runId = row.source_runtime_run_id;
  if (DREAM_RUN_ID.test(runId)) return { origin: "dream", proposer: null };
  if (runId.startsWith("feedback:")) {
    // Written as feedback:<response or result digest>:<actor id>.
    const rest = runId.slice("feedback:".length);
    const split = rest.indexOf(":");
    const actor = split < 0 ? "" : rest.slice(split + 1).trim();
    return { origin: "feedback", proposer: actor === "" ? null : actor };
  }
  if (runId.startsWith("observation:")) return { origin: "observer_fallback", proposer: null };
  return { origin: "legacy_unknown", proposer: null };
}

/** Rebuilds a pre-v21 dynamic_candidates table without inventing provenance. */
function rebuildDynamicCandidates(db: Database, now: number): MemoryMigrationAudit | null {
  if (columns(db, "dynamic_candidates").has("tier")) return null;
  const rows = db.query("SELECT * FROM dynamic_candidates ORDER BY created_at,candidate_id").all() as LegacyCandidateRow[];
  const terms = db.query("SELECT candidate_id,term FROM dynamic_terms").all() as { candidate_id: string; term: string }[];
  db.exec(`
    DROP INDEX IF EXISTS idx_dynamic_candidate_short_code;
    DROP INDEX IF EXISTS idx_dynamic_term;
    DROP TABLE dynamic_terms;
    ALTER TABLE dynamic_candidates RENAME TO dynamic_candidates_v20;
    ${DYNAMIC_CANDIDATES_V21}
    CREATE TABLE dynamic_terms(
      candidate_id TEXT NOT NULL REFERENCES dynamic_candidates(candidate_id),
      term TEXT NOT NULL,
      PRIMARY KEY(candidate_id,term)
    );
    CREATE INDEX IF NOT EXISTS idx_dynamic_term ON dynamic_terms(term);
  `);
  const messageExpiry = db.query("SELECT expires_at FROM conversation_messages WHERE message_id=?");
  const insert = db.query(`INSERT INTO dynamic_candidates(
      candidate_id,short_code,source_runtime_run_id,kind,source_message_ids_json,title,content,
      content_digest,title_digest,status,tier,use,scope,origin,proposer_actor_id,source_refs_json,
      expires_at,revision,created_at,updated_at,activated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'retrieval','group',?,?,?,?,?,?,?,?)`);
  const audit: MemoryMigrationAudit = { migratedRows: 0, byOrigin: {}, byTier: {}, legacyAuto: 0, rejectedTombstones: 0 };
  for (const row of rows) {
    const { origin, proposer } = historicalOrigin(row);
    const tier = row.status !== "active" ? null : origin === "dream" ? "legacy_auto" : "confirmed";
    const sourceIds = JSON.parse(row.source_message_ids_json) as string[];
    let expiresAt: number | null = null;
    if (row.status === "pending") {
      // Unconfirmed rows need an expiry: the earliest retained source, else created_at + 30 days.
      const expiries = sourceIds.flatMap(id => {
        const found = messageExpiry.get(id) as { expires_at: number } | null;
        return found === null ? [] : [found.expires_at];
      });
      expiresAt = expiries.length > 0 ? Math.min(...expiries) : row.created_at + 30 * DAY_MS;
    }
    insert.run(row.candidate_id, row.short_code, row.source_runtime_run_id, row.kind,
      row.source_message_ids_json, row.title, row.content, row.content_digest,
      memoryDigest(row.title), row.status, tier, origin, proposer, "[]", expiresAt,
      row.revision, row.created_at, row.updated_at, row.activated_at);
    audit.migratedRows += 1;
    audit.byOrigin[origin] = (audit.byOrigin[origin] ?? 0) + 1;
    const tierKey = tier ?? "unconfirmed";
    audit.byTier[tierKey] = (audit.byTier[tierKey] ?? 0) + 1;
    if (tier === "legacy_auto") audit.legacyAuto += 1;
    if (row.status === "rejected") {
      db.query(`INSERT INTO memory_tombstones(tombstone_id,scope,subject_actor_id,content_digest,title_digest,
          terms_signature,reason,candidate_id,candidate_revision,actor_id,created_at,revoked_at)
        VALUES(?,'group','',?,?,?,'rejected',?,?,NULL,?,NULL)`)
        .run(crypto.randomUUID(), memoryDigest(row.content), memoryDigest(row.title),
          termsSignature(`${row.title}\n${row.content}`), row.candidate_id, row.revision, now);
      audit.rejectedTombstones += 1;
    }
  }
  const insertTerm = db.query("INSERT OR IGNORE INTO dynamic_terms(candidate_id,term) VALUES(?,?)");
  for (const term of terms) insertTerm.run(term.candidate_id, term.term);
  db.exec("DROP TABLE dynamic_candidates_v20");
  db.query(`INSERT INTO memory_audit_events(action,outcome,reason,detail_json,created_at)
    VALUES('migration.workspace_v21','applied','',?,?)`).run(JSON.stringify(audit), now);
  return audit;
}

/**
 * Group memory M4 (plan 2.10.2 "注入快照"): frozen injection rows (IDs,
 * revisions and digests only, never text), the batches that allocate
 * admission_seq, and tool reads (M6 writes them; M4 reads them in the
 * session reuse check).
 */
const MEMORY_INJECTION_TABLES = `
  CREATE TABLE IF NOT EXISTS memory_injection_batches(
    inbox_id TEXT NOT NULL,
    admission_seq INTEGER NOT NULL,
    runtime_session_id TEXT NOT NULL,
    source_forget_epoch INTEGER,
    profile_truncated INTEGER NOT NULL DEFAULT 0,
    frozen_at INTEGER NOT NULL,
    PRIMARY KEY(inbox_id, admission_seq)
  );
  CREATE TABLE IF NOT EXISTS memory_injections(
    inbox_id TEXT NOT NULL,
    admission_seq INTEGER NOT NULL,
    candidate_id TEXT NOT NULL,
    candidate_revision INTEGER NOT NULL,
    content_digest TEXT NOT NULL,
    channel TEXT NOT NULL CHECK(channel IN ('profile','retrieval','outcome')),
    ordinal INTEGER NOT NULL,
    runtime_session_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('frozen','submitted','dropped_before_submit')),
    drop_reason TEXT CHECK(drop_reason IS NULL OR drop_reason IN
      ('edited','retired','superseded','forgotten','expired','forget_epoch_changed','rebound','not_active')),
    frozen_at INTEGER NOT NULL,
    runtime_run_id TEXT,
    bound_at INTEGER,
    PRIMARY KEY(inbox_id, admission_seq, candidate_id, channel)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_injections_session ON memory_injections(runtime_session_id, state);
  CREATE INDEX IF NOT EXISTS idx_memory_injections_candidate ON memory_injections(candidate_id, state);
  CREATE TABLE IF NOT EXISTS memory_tool_reads(
    client_request_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    runtime_session_id TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    candidate_revision INTEGER NOT NULL,
    content_digest TEXT NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY(client_request_id, tool_call_id, candidate_id)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_tool_reads_session ON memory_tool_reads(runtime_session_id);
`;

/**
 * Group memory M5 (plan 2.10.2 M5). C8: none of these tables stores entry
 * text. memory_actions keeps candidate IDs and revisions; digests keep the
 * listed candidate IDs and revisions of every generated revision, so a
 * forget can find each announcement that quoted the entry (C6) without
 * touching digests that only listed other entries.
 */
const MEMORY_M5_TABLES = `
  CREATE TABLE IF NOT EXISTS memory_actions(
    action_id TEXT PRIMARY KEY,
    short_code TEXT NOT NULL UNIQUE,
    action TEXT NOT NULL CHECK(action IN ('retire','supersede','restore')),
    targets_json TEXT NOT NULL,
    proposer_actor_id TEXT,
    source TEXT NOT NULL CHECK(source IN ('feedback','agent_tool','member')),
    status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected','stale')),
    result_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by_actor_id TEXT,
    source_event_id TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS idx_memory_actions_status ON memory_actions(status, created_at);
  CREATE TABLE IF NOT EXISTS memory_digests(
    installation_id TEXT NOT NULL,
    digest_day TEXT NOT NULL,
    cutoff_at INTEGER NOT NULL,
    binding_epoch INTEGER NOT NULL,
    revision_seq INTEGER NOT NULL DEFAULT 0,
    candidate_refs_json TEXT NOT NULL DEFAULT '[]',
    command_id TEXT,
    announcement_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('planned','queued','delivered','cancelled','skipped_empty','skipped_inactive')),
    status_reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(installation_id, digest_day)
  );
  CREATE TABLE IF NOT EXISTS memory_digest_revisions(
    command_id TEXT PRIMARY KEY,
    installation_id TEXT NOT NULL,
    digest_day TEXT NOT NULL,
    revision_seq INTEGER NOT NULL,
    candidate_refs_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(installation_id, digest_day, revision_seq)
  );
`;

/**
 * Workspace 28 (outcome memory): per-target failure bookkeeping. Holds labels
 * and codes only (host-generated), never entry text; candidate_id points at the
 * current active failure row, NULL when none.
 */
const MEMORY_OUTCOME_INDEX_TABLE = `
  CREATE TABLE IF NOT EXISTS memory_outcome_index(
    target_key TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL,
    target_label TEXT NOT NULL,
    candidate_id TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    first_failed_at INTEGER,
    last_failed_at INTEGER,
    last_succeeded_at INTEGER,
    last_code TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_outcome_index_failed ON memory_outcome_index(last_failed_at);
  CREATE INDEX IF NOT EXISTS idx_memory_outcome_index_candidate ON memory_outcome_index(candidate_id);
`;

/**
 * Workspace 28: widens two CHECK constraints (dynamic_candidates.kind and
 * memory_injections.channel) by rebuilding the table from its own stored DDL,
 * so every column added by ALTER since v21 and every index is preserved.
 * Detects its own completion from the stored DDL. dynamic_terms references
 * dynamic_candidates, so it is dropped and refilled around the rebuild (as v21).
 */
function rebuildWithWiderCheck(db: Database, table: string, widen: (ddl: string) => string, terms: boolean): void {
  const found = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string } | null;
  if (found === null || found.sql.includes("'outcome'")) return;
  const indexes = (db.query("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table) as { sql: string }[]).map(row => row.sql);
  const saved = terms ? db.query("SELECT candidate_id,term FROM dynamic_terms").all() as { candidate_id: string; term: string }[] : [];
  const temp = `${table}_v28`;
  const ddl = widen(found.sql).replace(new RegExp(`^CREATE TABLE\\s+"?${table}"?`), `CREATE TABLE ${temp}`);
  if (terms) db.exec("DROP TABLE dynamic_terms");
  db.exec(ddl);
  db.exec(`INSERT INTO ${temp} SELECT * FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${temp} RENAME TO ${table}`);
  for (const sql of indexes) db.exec(sql);
  if (terms) {
    db.exec(`
      CREATE TABLE dynamic_terms(
        candidate_id TEXT NOT NULL REFERENCES dynamic_candidates(candidate_id),
        term TEXT NOT NULL,
        PRIMARY KEY(candidate_id,term)
      );
      CREATE INDEX IF NOT EXISTS idx_dynamic_term ON dynamic_terms(term);
    `);
    const insert = db.query("INSERT OR IGNORE INTO dynamic_terms(candidate_id,term) VALUES(?,?)");
    for (const row of saved) insert.run(row.candidate_id, row.term);
  }
}

/**
 * Workspace 30 (P2-4 procedure -> skill): Dream's SKILL.md drafts for the owner to adopt or dismiss. Personal stores only fill it;
 * nothing here installs anything. `source_ids_json` are the procedure facts the draft was built from.
 */
const MEMORY_SKILL_CANDIDATES_TABLE = `
  CREATE TABLE IF NOT EXISTS memory_skill_candidates(
    candidate_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    body TEXT NOT NULL,
    source_ids_json TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','promoted','dismissed','reverted')),
    promoted_at INTEGER,
    kind TEXT NOT NULL DEFAULT 'new' CHECK(kind IN ('new','revision')),
    target_skill TEXT,
    reason TEXT,
    previous_markdown TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_memory_skill_candidates_state ON memory_skill_candidates(state, created_at);
`;

/**
 * Workspace 32 (C3): revision drafts (`kind` 'revision', `target_skill`, `reason`, `previous_markdown` filled at adoption) and the state
 * `reverted`. The state CHECK of a v30/v31 table cannot be widened in place, so such a table is rebuilt once (rows keep kind 'new').
 */
function migrateSkillCandidates32(db: Database): void {
  const row = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_skill_candidates'").get() as { sql: string } | null;
  if (row === null || row.sql.includes("'reverted'")) return;
  db.exec("DROP INDEX IF EXISTS idx_memory_skill_candidates_state");
  db.exec("ALTER TABLE memory_skill_candidates RENAME TO memory_skill_candidates_v31");
  db.exec(MEMORY_SKILL_CANDIDATES_TABLE);
  db.exec(`INSERT INTO memory_skill_candidates(candidate_id,created_at,name,description,body,source_ids_json,state,promoted_at)
    SELECT candidate_id,created_at,name,description,body,source_ids_json,state,promoted_at FROM memory_skill_candidates_v31`);
  db.exec("DROP TABLE memory_skill_candidates_v31");
}

/**
 * Workspace 31 (B2): what happened to an injected memory. `runtime_run_id` is the run the injection was bound to
 * (memory_injections.runtime_run_id); '' for a signal that belongs to no run (an owner's explicit confirm), so the
 * UNIQUE key makes every judgement and every repeated confirm idempotent. No text is stored; a forget deletes the rows.
 */
const MEMORY_USAGE_SIGNALS_TABLE = `
  CREATE TABLE IF NOT EXISTS memory_usage_signals(
    signal_id TEXT PRIMARY KEY,
    candidate_id TEXT NOT NULL,
    runtime_run_id TEXT NOT NULL DEFAULT '',
    signal TEXT NOT NULL CHECK(signal IN ('cited','ignored','corrected','confirmed')),
    at INTEGER NOT NULL,
    UNIQUE(candidate_id, runtime_run_id, signal)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_usage_signals_candidate ON memory_usage_signals(candidate_id);
`;

/**
 * Other wordings of an entry, written by a model for retrieval only (see `knowledge/memory-aliases.ts`). A row belongs to one text of
 * the entry (`content_digest`); a query ignores it once the entry was edited. `attempts` bounds retries of entries that got none.
 * Additive: an engine that does not know these tables works on the same store.
 */
const MEMORY_ALIAS_TABLES = `
  CREATE TABLE IF NOT EXISTS memory_aliases(
    candidate_id TEXT PRIMARY KEY,
    content_digest TEXT NOT NULL,
    aliases_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memory_alias_terms(
    candidate_id TEXT NOT NULL,
    term TEXT NOT NULL,
    PRIMARY KEY(candidate_id, term)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_alias_term ON memory_alias_terms(term);
`;

/**
 * Group chat G3: where an entry came from. One row per entry that a group run wrote (L1) or the Dream promoted from a group (L2),
 * and per L2 entry whose owner set `shareable`. `provenance_json` is {@link GroupProvenance}; no entry text is stored here. A forget
 * of the entry removes its row.
 */
const MEMORY_GROUP_META_TABLE = `
  CREATE TABLE IF NOT EXISTS memory_group_meta(
    candidate_id TEXT PRIMARY KEY,
    group_id TEXT,
    provenance_json TEXT NOT NULL DEFAULT '{}',
    shareable TEXT,
    partition TEXT,
    kind TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_memory_group_meta_group ON memory_group_meta(group_id) WHERE group_id IS NOT NULL;
`;

/**
 * Group chat G3, in the Agent's own (L2) store: the candidates the group Dream stage proposed to promote (they carry the entry text,
 * so a forget of the group removes them), the nightly group reports, and the owner's per-(Agent, group) settings.
 */
const MEMORY_GROUP_DREAM_TABLES = `
  CREATE TABLE IF NOT EXISTS memory_group_candidates(
    candidate_id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    l1_entry_id TEXT NOT NULL,
    text TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('proposed','probation','confirmed','rejected','held')),
    partition TEXT,
    gates_json TEXT NOT NULL DEFAULT '[]',
    provenance_json TEXT NOT NULL DEFAULT '{}',
    l2_entry_id TEXT,
    auto INTEGER NOT NULL DEFAULT 0,
    hold_reason TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    UNIQUE(group_id, l1_entry_id)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_group_candidates_report ON memory_group_candidates(report_id);
  CREATE TABLE IF NOT EXISTS memory_group_reports(
    report_id TEXT PRIMARY KEY,
    day TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    body_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memory_group_settings(
    group_id TEXT PRIMARY KEY,
    promote TEXT NOT NULL DEFAULT 'ask' CHECK(promote IN ('ask','auto','never')),
    on_leave TEXT NOT NULL DEFAULT 'archive_30d' CHECK(on_leave IN ('purge','archive_30d')),
    last_pass_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
`;

export function ensureMemorySchema(db: Database, now: number): void {
  db.exec(MEMORY_TABLES);
  db.exec(MEMORY_GROUP_META_TABLE);
  db.exec(MEMORY_GROUP_DREAM_TABLES);
  db.exec(MEMORY_INJECTION_TABLES);
  db.exec(MEMORY_M5_TABLES);
  db.exec(MEMORY_OUTCOME_INDEX_TABLE);
  db.exec(MEMORY_SKILL_CANDIDATES_TABLE);
  migrateSkillCandidates32(db);
  db.exec(MEMORY_USAGE_SIGNALS_TABLE);
  // M4: diagnostics only (plan "knowledge_queries 增加 inbox_id").
  if (tableExists(db, "knowledge_queries")) addColumn(db, "knowledge_queries", "inbox_id", "TEXT");
  if (!tableExists(db, "dynamic_candidates")) db.exec(DYNAMIC_CANDIDATES_V21);
  rebuildDynamicCandidates(db, now);
  // Messages: actor kind, source epoch (L5/L6) and host prompt references (C5).
  addColumn(db, "conversation_messages", "actor_kind",
    "TEXT NOT NULL DEFAULT 'unknown' CHECK(actor_kind IN ('human','bot','unknown'))");
  // No forget existed before M2, so 0 is the exact source epoch of stored assistant rows.
  addColumn(db, "conversation_messages", "source_forget_epoch", "INTEGER",
    "UPDATE conversation_messages SET source_forget_epoch=0 WHERE direction='assistant'");
  addColumn(db, "conversation_messages", "memory_refs_json", "TEXT NOT NULL DEFAULT '[]'");
  // Codex review D1 (workspace 24): the confirmer's role frozen at confirmation.
  addColumn(db, "dynamic_candidates", "confirmed_role",
    "TEXT CHECK(confirmed_role IS NULL OR confirmed_role IN ('operator','steward','member'))");
  // Workspace 26: provenance. claimed_by = human actor of the (first) human inbound source; verified = multi_source when >=2 distinct human actors.
  addColumn(db, "dynamic_candidates", "claimed_by", "TEXT");
  addColumn(db, "dynamic_candidates", "verified", "TEXT CHECK(verified IS NULL OR verified IN ('multi_source'))");
  // Dream (L1, L2').
  addColumn(db, "dream_chunks", "excluded_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "dream_chunks", "input_digest", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "dream_journal", "excluded_message_count", "INTEGER NOT NULL DEFAULT 0");
  // C4: summaries cleared by a forget are marked redacted_by_forget.
  addColumn(db, "dream_chunks", "summary_redacted", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "dream_journal", "summary_redacted", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "dream_state", "forget_epoch", "INTEGER NOT NULL DEFAULT 0");
  // Coding lineage (L8). Stored tasks and runs predate any forget: 0.
  addColumn(db, "coding_tasks", "source_forget_epoch", "INTEGER",
    "UPDATE coding_tasks SET source_forget_epoch=0");
  // Codex D3 (workspace 24): binding epoch frozen at task admission; existing tasks stay NULL (unknown).
  addColumn(db, "coding_tasks", "binding_epoch", "INTEGER");
  addColumn(db, "coding_task_runs", "source_forget_epoch", "INTEGER",
    "UPDATE coding_task_runs SET source_forget_epoch=0");
  addColumn(db, "intake_decisions", "source_forget_epoch", "INTEGER DEFAULT 0");
  // M3 (P0-4): normalized content digest for the indexed exact-duplicate lookup in create(); rows written before it are filled lazily.
  addColumn(db, "dynamic_candidates", "norm_digest", "TEXT");
  if (tableExists(db, "dynamic_candidates")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_dynamic_candidate_norm ON dynamic_candidates(norm_digest) WHERE status<>'forgotten'");
  }
  // Workspace 25: what a retrieval injection actually rendered (full / truncated / dropped_budget); NULL = not recorded.
  addColumn(db, "memory_injections", "render_state",
    "TEXT CHECK(render_state IS NULL OR render_state IN ('full','truncated','dropped_budget'))");
  // Workspace 28: 'outcome' joins the kind and channel CHECKs of tables created before it.
  rebuildWithWiderCheck(db, "dynamic_candidates",
    ddl => ddl.replace(/'preference'(\s*)\)/, "'preference','outcome'$1)"), true);
  rebuildWithWiderCheck(db, "memory_injections",
    ddl => ddl.replace("IN ('profile','retrieval')", "IN ('profile','retrieval','outcome')"), false);
  // Workspace 29 (P1-1): atomic facts. Old rows keep NULL fact_type and are not migrated.
  addColumn(db, "dynamic_candidates", "fact_type",
    "TEXT CHECK(fact_type IS NULL OR fact_type IN ('fact','preference','procedure','episode','decision'))");
  addColumn(db, "dynamic_candidates", "subject", "TEXT");
  addColumn(db, "dynamic_candidates", "valid_from", "INTEGER");
  addColumn(db, "dynamic_candidates", "valid_until", "INTEGER");
  addColumn(db, "dynamic_candidates", "confidence", "REAL");
  addColumn(db, "dynamic_candidates", "sensitive", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "dynamic_candidates", "use_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "dynamic_candidates", "last_used_at", "INTEGER");
  addColumn(db, "dynamic_candidates", "statement_digest", "TEXT");
  if (tableExists(db, "dynamic_candidates")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_dynamic_candidate_statement ON dynamic_candidates(statement_digest) WHERE status<>'forgotten' AND statement_digest IS NOT NULL");
  }
  db.exec(MEMORY_ALIAS_TABLES);
  // An engine without these tables may have forgotten or edited entries since: their aliases go too.
  for (const table of ["memory_alias_terms", "memory_aliases"]) {
    db.exec(`DELETE FROM ${table} WHERE candidate_id NOT IN (SELECT c.candidate_id FROM dynamic_candidates c
      JOIN memory_aliases a ON a.candidate_id=c.candidate_id AND a.content_digest=c.content_digest WHERE c.status<>'forgotten')`);
  }
  rebuildDynamicTermsIfStale(db);
}

export function readMigrationAudit(db: Database): MemoryMigrationAudit | null {
  const row = db.query(`SELECT detail_json FROM memory_audit_events WHERE action='migration.workspace_v21'
    ORDER BY sequence DESC LIMIT 1`).get() as { detail_json: string } | null;
  return row === null ? null : JSON.parse(row.detail_json) as MemoryMigrationAudit;
}

/**
 * P1-3: dynamic_terms follow the tokenizer. A marker in memory_meta records the shape that was indexed; when it differs from
 * TERMS_VERSION the terms of every active row are rebuilt once (the caller's transaction makes it atomic). Other statuses get
 * their terms when they are activated.
 */
function rebuildDynamicTermsIfStale(db: Database): void {
  if (!tableExists(db, "dynamic_candidates") || !tableExists(db, "dynamic_terms")) return;
  db.exec("CREATE TABLE IF NOT EXISTS memory_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const current = db.query("SELECT value FROM memory_meta WHERE key='terms_version'").get() as { value: string } | null;
  if (current?.value === TERMS_VERSION) return;
  const rows = db.query("SELECT candidate_id,title,content FROM dynamic_candidates WHERE status='active'")
    .all() as Array<{ candidate_id: string; title: string; content: string }>;
  const remove = db.query("DELETE FROM dynamic_terms WHERE candidate_id=?");
  const insert = db.query("INSERT OR IGNORE INTO dynamic_terms(candidate_id,term) VALUES(?,?)");
  for (const row of rows) {
    remove.run(row.candidate_id);
    for (const term of indexTerms(`${row.title}\n${row.content}`)) insert.run(row.candidate_id, term);
  }
  db.exec("DELETE FROM memory_alias_terms");
  const insertAlias = db.query("INSERT OR IGNORE INTO memory_alias_terms(candidate_id,term) VALUES(?,?)");
  for (const row of db.query("SELECT candidate_id,aliases_json FROM memory_aliases").all() as Array<{ candidate_id: string; aliases_json: string }>) {
    for (const term of aliasTerms((JSON.parse(row.aliases_json) as string[]).join("\n"))) insertAlias.run(row.candidate_id, term);
  }
  db.query("INSERT INTO memory_meta(key,value) VALUES('terms_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(TERMS_VERSION);
}
