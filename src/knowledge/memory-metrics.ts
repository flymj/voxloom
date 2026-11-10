import { Database } from "bun:sqlite";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";

/**
 * P1-4 "先立尺子": counts of one memory store, computed from its own rows (no telemetry pipeline). Entry classes follow the
 * Console grouping: pending; then among active rows outcome (kind `outcome`), profile (tier `confirmed`), observation (the rest).
 * Injection numbers come from submitted `memory_injections` (state `submitted` = the text really went to the model).
 */
export interface MemoryMetrics {
  active: number;
  pending: number;
  observation: number;
  profile: number;
  outcome: number;
  retired: number;
  created7d: number;
  /** Distinct runs (inbox x admission) that received at least one memory entry in the last 7 days. */
  injections7d: number;
  /** Distinct entries injected in the last 7 days. */
  injectedEntries7d: number;
  topUsed: Array<{ candidateId: string; shortCode: string; title: string; uses: number }>;
  /** Entries whose `expires_at` fell inside the last 7 days. */
  expired7d: number;
  /** Observations retired by the active-entry cap (audit reason `cap_enforced`) in the last 7 days. */
  evictedByCap7d: number;
  /** B2: usage signals written in the last 7 days. */
  signals7d: { cited: number; ignored: number; corrected: number; confirmed: number };
  /** cited / (cited + ignored) over the same window; null when nothing was judged. */
  citedRate7d: number | null;
}

export const METRICS_WINDOW_MS = 7 * 24 * 3_600_000;
export const METRICS_TOP_USED = 5;

export function computeMemoryMetrics(store: WorkspaceStore, now: number): MemoryMetrics {
  const since = now - METRICS_WINDOW_MS;
  const db = new Database(store.paths.database, { readonly: true });
  try {
    const one = (sql: string, ...params: Array<string | number>): number => Number((db.query(sql).get(...params) as { n: number }).n);
    const classes = db.query(`SELECT CASE WHEN status='pending' THEN 'pending' WHEN status='retired' THEN 'retired'
        WHEN kind='outcome' THEN 'outcome' WHEN tier='confirmed' THEN 'profile' ELSE 'observation' END AS cls, COUNT(*) AS n
      FROM dynamic_candidates WHERE status IN ('active','pending','retired') GROUP BY cls`).all() as Array<{ cls: string; n: number }>;
    const count = (cls: string): number => Number(classes.find(row => row.cls === cls)?.n ?? 0);
    const top = db.query(`SELECT i.candidate_id AS candidateId, c.short_code AS shortCode, c.title AS title, COUNT(*) AS uses
      FROM memory_injections i JOIN dynamic_candidates c ON c.candidate_id=i.candidate_id
      WHERE i.state='submitted' AND i.bound_at>=? AND c.status<>'forgotten'
      GROUP BY i.candidate_id ORDER BY uses DESC, i.candidate_id LIMIT ?`).all(since, METRICS_TOP_USED) as Array<{ candidateId: string; shortCode: string | null; title: string; uses: number }>;
    const signalRows = db.query("SELECT signal,COUNT(*) AS n FROM memory_usage_signals WHERE at>=? GROUP BY signal").all(since) as Array<{ signal: keyof MemoryMetrics["signals7d"]; n: number }>;
    const signals7d = { cited: 0, ignored: 0, corrected: 0, confirmed: 0 };
    for (const row of signalRows) signals7d[row.signal] = Number(row.n);
    return {
      signals7d, citedRate7d: signals7d.cited + signals7d.ignored === 0 ? null : signals7d.cited / (signals7d.cited + signals7d.ignored),
      active: one("SELECT COUNT(*) AS n FROM dynamic_candidates WHERE status='active'"),
      pending: count("pending"), observation: count("observation"), profile: count("profile"), outcome: count("outcome"), retired: count("retired"),
      created7d: one("SELECT COUNT(*) AS n FROM dynamic_candidates WHERE created_at>=?", since),
      injections7d: one("SELECT COUNT(DISTINCT inbox_id||'#'||admission_seq) AS n FROM memory_injections WHERE state='submitted' AND bound_at>=?", since),
      injectedEntries7d: one("SELECT COUNT(DISTINCT candidate_id) AS n FROM memory_injections WHERE state='submitted' AND bound_at>=?", since),
      topUsed: top.map(row => ({ candidateId: row.candidateId, shortCode: row.shortCode ?? "", title: row.title, uses: Number(row.uses) })),
      expired7d: one("SELECT COUNT(*) AS n FROM dynamic_candidates WHERE expires_at IS NOT NULL AND expires_at>? AND expires_at<=? AND status<>'forgotten'", since, now),
      evictedByCap7d: one("SELECT COUNT(*) AS n FROM memory_audit_events WHERE action='retire' AND reason='cap_enforced' AND created_at>=?", since),
    };
  } finally { db.close(); }
}
