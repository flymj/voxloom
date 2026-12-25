import type { Database } from "bun:sqlite";

export interface StaticSegmentRecord {
  segmentId: string;
  docId: string;
  sectionId: string;
  segmentSet: string;
  text: string;
  sourceLocatorJson: string;
  contentDigest: string;
}

export interface StaticCandidateRecord extends StaticSegmentRecord {
  /** Dynamic rows only (M4): observation and legacy_auto are ranked lower. */
  memoryTier?: string | null;
  /** Dynamic rows only (P1-3): ranking inputs of the personal score. */
  createdAt?: number | null;
  activatedAt?: number | null;
  lastUsedAt?: number | null;
  useCount?: number;
  /** B2: usage-signal counts of the entry (zeros when unjudged); the personal rank bonus reads these, not useCount. */
  usage?: { cited: number; ignored: number; corrected: number; confirmed: number };
  confidence?: number | null;
  factType?: string | null;
  /** Dynamic rows only: the entry's own text lacks this term, one of its aliases has it. */
  alias?: boolean;
  /** Dynamic rows only: never shown to a model through a search (sensitive, an episode or a host outcome row). */
  hidden?: boolean;
  bundleId: string;
  bundleLabel: string;
  buildId: string;
  bundleRevision: number;
  term: string;
  documentFrequency: number;
}

interface DynamicCandidateQueryRow {
  candidate_id: string;
  revision: number;
  content: string;
  content_digest: string;
  term: string;
  alias: number;
  kind: string;
  sensitive?: number;
  document_frequency: number;
  tier?: string | null;
  created_at?: number;
  activated_at?: number | null;
  last_used_at?: number | null;
  use_count?: number;
  confidence?: number | null;
  fact_type?: string | null;
  sig_cited: number;
  sig_ignored: number;
  sig_corrected: number;
  sig_confirmed: number;
}

/**
 * M2-c/M2-d read filter for group/personal dynamic memory: only active rows that have
 * not expired. Expiry is checked at read time, not by the hourly cleanup.
 */
export const VISIBLE_DYNAMIC = (alias: string, nowParameter = "?") =>
  `${alias}.status='active' AND ${alias}.scope='group' AND (${alias}.expires_at IS NULL OR ${alias}.expires_at>${nowParameter})`;

export function countVisibleDynamicDocuments(db: Database, now: number): number {
  const row = db
    .query(`SELECT COUNT(*) AS count FROM dynamic_candidates WHERE ${VISIBLE_DYNAMIC("dynamic_candidates")}`)
    .get(now) as { count: number };
  return Number(row.count);
}

export function countActiveStaticDocuments(db: Database, now: number): number {
  const row = db
    .query(
      `SELECT COUNT(*) AS count FROM (
         SELECT s.bundle_id,s.doc_id
         FROM static_segments s
         JOIN static_bundles b ON b.bundle_id=s.bundle_id
         WHERE b.active=1 AND b.status='active'
         GROUP BY s.bundle_id,s.doc_id
       )`,
    )
    .get() as { count: number };
  return Number(row.count) + countVisibleDynamicDocuments(db, now);
}

/**
 * Leaf-pure SQLite candidate lookup for dynamic memory rows.
 * Used both in-process by WorkspaceStore and out-of-process by `--memory-retrieval-worker-v1`
 * so the worker never imports CLI/runtime/QuickJS bundles.
 */
export function queryDynamicCandidatesFromDatabase(
  db: Database,
  terms: readonly string[],
  now: number,
  options: { includeExpired?: boolean } = {},
): StaticCandidateRecord[] {
  if (terms.length === 0) return [];
  const uniqueTerms = [...new Set(terms)];
  const termsJson = JSON.stringify(uniqueTerms);
  const currentOnly = (alias: string): string => options.includeExpired === true ? "" : ` AND (${alias}.valid_until IS NULL OR ${alias}.valid_until>?1)`;
  const dynamicRows = db
    .query(
      `WITH matched AS MATERIALIZED (
         SELECT candidate_id,term,MIN(alias) AS alias FROM (
           SELECT c.candidate_id,t.term,0 AS alias
           FROM json_each(?2) q
           JOIN dynamic_terms t INDEXED BY idx_dynamic_term ON t.term=q.value
           JOIN dynamic_candidates c ON c.candidate_id=t.candidate_id
           WHERE ${VISIBLE_DYNAMIC("c", "?1")}${currentOnly("c")}
           UNION ALL
           SELECT c.candidate_id,t.term,1 AS alias
           FROM json_each(?2) q
           JOIN memory_alias_terms t INDEXED BY idx_memory_alias_term ON t.term=q.value
           JOIN memory_aliases a ON a.candidate_id=t.candidate_id
           JOIN dynamic_candidates c ON c.candidate_id=t.candidate_id AND c.content_digest=a.content_digest
           WHERE ${VISIBLE_DYNAMIC("c", "?1")}${currentOnly("c")}
         )
         GROUP BY candidate_id,term
       ),
       df AS (
         SELECT term,COUNT(*) AS document_frequency
         FROM matched
         GROUP BY term
       ),
       usage AS (
         SELECT candidate_id,
                SUM(signal='cited') AS cited,
                SUM(signal='ignored') AS ignored,
                SUM(signal='corrected') AS corrected,
                SUM(signal='confirmed') AS confirmed
         FROM memory_usage_signals
         WHERE candidate_id IN (SELECT DISTINCT candidate_id FROM matched)
         GROUP BY candidate_id
       )
       SELECT c.*,m.term,m.alias,df.document_frequency,
              COALESCE(u.cited,0) AS sig_cited,
              COALESCE(u.ignored,0) AS sig_ignored,
              COALESCE(u.corrected,0) AS sig_corrected,
              COALESCE(u.confirmed,0) AS sig_confirmed
       FROM matched m
       JOIN dynamic_candidates c ON c.candidate_id=m.candidate_id
       JOIN df ON df.term=m.term
       LEFT JOIN usage u ON u.candidate_id=m.candidate_id
       ORDER BY c.candidate_id,m.term`,
    )
    .all(now, termsJson) as DynamicCandidateQueryRow[];
  return dynamicRows.map((row) => ({
    bundleId: `dynamic:${row.candidate_id}`,
    bundleLabel: "会话积累",
    buildId: "dynamic:v1",
    bundleRevision: row.revision,
    segmentId: row.candidate_id,
    docId: row.candidate_id,
    sectionId: "",
    segmentSet: "dynamic",
    text: row.content,
    sourceLocatorJson: JSON.stringify({ kind: "conversation-accumulation" }),
    contentDigest: row.content_digest,
    term: row.term,
    documentFrequency: row.document_frequency,
    memoryTier: row.tier ?? null,
    createdAt: row.created_at ?? null,
    activatedAt: row.activated_at ?? null,
    lastUsedAt: row.last_used_at ?? null,
    useCount: row.use_count ?? 0,
    usage: { cited: row.sig_cited, ignored: row.sig_ignored, corrected: row.sig_corrected, confirmed: row.sig_confirmed },
    confidence: row.confidence ?? null,
    factType: row.fact_type ?? null,
    alias: row.alias === 1,
    hidden: row.sensitive === 1 || row.fact_type === "episode" || row.kind === "outcome",
  }));
}
