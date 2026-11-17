/**
 * `voxloom ops cache-report`: read-only prompt-cache measurement from facts VoxLoom already records.
 * Cache facts come from retained `model.usage` telemetry; prefix stability from the per-Run context
 * manifests in the registry. Output is identifiers and counters only: no prompt text, no digests.
 * A stable prefix digest is not proof of a cache hit; only cache_read_tokens is.
 */
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { TelemetryQuery, type CacheUsageRow } from "./query.ts";
import { TelemetryStore } from "./store.ts";

export const CACHE_REPORT_SCHEMA = "voxloom.cache-report.v1";
const UNKNOWN = "unknown";
const DAY_MS = 86_400_000;

export interface CacheGroup {
  agentId: string; providerId: string; apiFormat: string; modelBinding: string; upstreamModel: string; purpose: string;
  requests: number;
  /** Requests whose usage fact carried observed cache read AND write counters. */
  cacheObserved: number;
  /** Requests where caching could not be observed (no usage, or no cache counters). */
  cacheUnavailable: number;
  /** cacheUnavailable / requests. */
  unavailableShare: number | null;
  /** Sum over requests with a known normalized input (unknown cache semantics have none). */
  normalizedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Requests entering the ratio: cache observed, semantics known, normalized input known. */
  ratioRequests: number;
  /** Sum of normalized input over ratioRequests. */
  ratioInputTokens: number;
  /** read / normalized input over ratioRequests; null when that denominator is 0. */
  hitRatio: number | null;
  /** Observed-cache requests excluded from the ratio because cache semantics were unknown. */
  unknownSemanticsRequests: number;
}

const emptyGroup = (key: Pick<CacheGroup, "agentId" | "providerId" | "apiFormat" | "modelBinding" | "upstreamModel" | "purpose">): CacheGroup => ({
  ...key, requests: 0, cacheObserved: 0, cacheUnavailable: 0, unavailableShare: null, normalizedInputTokens: 0, cacheReadTokens: 0,
  cacheWriteTokens: 0, ratioRequests: 0, ratioInputTokens: 0, hitRatio: null, unknownSemanticsRequests: 0,
});

function add(group: CacheGroup, row: CacheUsageRow): void {
  const usage = row.usage;
  group.requests++;
  if (usage.normalizedInputTokens !== null) group.normalizedInputTokens += usage.normalizedInputTokens;
  if (usage.cacheStatus !== "observed") { group.cacheUnavailable++; return; }
  group.cacheObserved++;
  group.cacheReadTokens += usage.cacheReadTokens ?? 0;
  group.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
  if (usage.cacheSemantics === "unknown") { group.unknownSemanticsRequests++; return; }
  if (usage.normalizedInputTokens === null) return;
  group.ratioRequests++;
  group.ratioInputTokens += usage.normalizedInputTokens;
}
function finish(group: CacheGroup, readInRatio: number): CacheGroup {
  group.unavailableShare = group.requests === 0 ? null : group.cacheUnavailable / group.requests;
  group.hitRatio = group.ratioInputTokens > 0 ? readInRatio / group.ratioInputTokens : null;
  return group;
}

/** Pure aggregation, grouped by (agent, provider, api format, model binding, upstream model, purpose). */
export function aggregateCache(rows: readonly CacheUsageRow[]): { total: CacheGroup; groups: CacheGroup[] } {
  const groups = new Map<string, { group: CacheGroup; ratioRead: number }>();
  const total = { group: emptyGroup({ agentId: "*", providerId: "*", apiFormat: "*", modelBinding: "*", upstreamModel: "*", purpose: "*" }), ratioRead: 0 };
  for (const row of rows) {
    const key = { agentId: row.agentId ?? UNKNOWN, providerId: row.providerId ?? UNKNOWN, apiFormat: row.apiFormat ?? UNKNOWN,
      modelBinding: row.modelBinding ?? UNKNOWN, upstreamModel: row.upstreamModel ?? UNKNOWN, purpose: row.purpose ?? UNKNOWN };
    const id = JSON.stringify(Object.values(key));
    let entry = groups.get(id);
    if (entry === undefined) { entry = { group: emptyGroup(key), ratioRead: 0 }; groups.set(id, entry); }
    const eligible = row.usage.cacheStatus === "observed" && row.usage.cacheSemantics !== "unknown" && row.usage.normalizedInputTokens !== null;
    for (const target of [entry, total]) {
      add(target.group, row);
      if (eligible) target.ratioRead += row.usage.cacheReadTokens ?? 0;
    }
  }
  return {
    total: finish(total.group, total.ratioRead),
    groups: [...groups.values()].map(entry => finish(entry.group, entry.ratioRead))
      .sort((a, b) => b.requests - a.requests || a.agentId.localeCompare(b.agentId) || a.modelBinding.localeCompare(b.modelBinding)),
  };
}

export interface PrefixStabilityAgent {
  agentId: string;
  /** Runs with a recorded manifest in the window. */
  runs: number;
  /** Consecutive pairs (runs - 1). */
  pairs: number;
  identicalPairs: number;
  /** identicalPairs / pairs; null without any pair. */
  stablePrefixReuseRate: number | null;
  /** Same measure restricted to consecutive runs of one Runtime session. */
  sameSessionPairs: number;
  sameSessionIdenticalPairs: number;
  sameSessionReuseRate: number | null;
}
export type PrefixStability =
  | { status: "recorded"; agents: PrefixStabilityAgent[] }
  | { status: "not_recorded"; reason: string };

export interface ManifestRow { agentId: string | null; runtimeSessionId: string | null; prefixDigest: string | null }

/** Pure: rows must be in submission order. */
export function prefixStabilityFromManifests(rows: readonly ManifestRow[]): PrefixStabilityAgent[] {
  const byAgent = new Map<string, ManifestRow[]>();
  for (const row of rows) {
    if (row.prefixDigest === null) continue;
    const id = row.agentId ?? UNKNOWN;
    byAgent.set(id, [...(byAgent.get(id) ?? []), row]);
  }
  const rate = (identical: number, pairs: number) => pairs === 0 ? null : identical / pairs;
  return [...byAgent].map(([agentId, runs]) => {
    let identical = 0, sessionPairs = 0, sessionIdentical = 0;
    const lastBySession = new Map<string, string>();
    runs.forEach((run, index) => {
      if (index > 0 && runs[index - 1]!.prefixDigest === run.prefixDigest) identical++;
      if (run.runtimeSessionId === null) return;
      const previous = lastBySession.get(run.runtimeSessionId);
      if (previous !== undefined) { sessionPairs++; if (previous === run.prefixDigest) sessionIdentical++; }
      lastBySession.set(run.runtimeSessionId, run.prefixDigest!);
    });
    const pairs = Math.max(0, runs.length - 1);
    return { agentId, runs: runs.length, pairs, identicalPairs: identical, stablePrefixReuseRate: rate(identical, pairs),
      sameSessionPairs: sessionPairs, sameSessionIdenticalPairs: sessionIdentical, sameSessionReuseRate: rate(sessionIdentical, sessionPairs) };
  }).sort((a, b) => b.runs - a.runs || a.agentId.localeCompare(b.agentId));
}

function readPrefixStability(registryDb: string | undefined, from: number, to: number): PrefixStability {
  if (registryDb === undefined || !existsSync(registryDb)) return { status: "not_recorded", reason: "registry_unavailable" };
  let db: Database | undefined;
  try {
    db = new Database(registryDb, { readonly: true, create: false });
    const rows = db.query(`SELECT a.agent_id AS agentId, m.runtime_session_id AS runtimeSessionId,
        json_extract(m.manifest_json,'$.prefixDigest') AS prefixDigest
      FROM run_context_manifests m LEFT JOIN inbox_run_admissions a ON a.inbox_id=m.inbox_id
      WHERE m.created_at>=? AND m.created_at<? ORDER BY m.created_at, m.rowid`).all(from, to) as ManifestRow[];
    return { status: "recorded", agents: prefixStabilityFromManifests(rows) };
  } catch {
    return { status: "not_recorded", reason: "manifest_table_unavailable" };
  } finally { db?.close(); }
}

export interface CacheReport {
  schema: typeof CACHE_REPORT_SCHEMA;
  window: { from: number; to: number };
  telemetry: { availability: "available" | "unavailable"; reason: string | null; truncated: boolean };
  total: CacheGroup | null;
  groups: CacheGroup[];
  prefixStability: PrefixStability;
  /** Constant text, shown so the numbers are not over-read. */
  notes: string[];
}

export function parseSince(value: string | undefined): number {
  if (value === undefined) return DAY_MS;
  const match = /^(\d{1,6})(m|h|d)$/u.exec(value);
  if (!match) throw new Error("--since must look like 90m, 24h or 7d");
  const amount = Number(match[1]) * (match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : DAY_MS);
  if (amount <= 0 || amount > 366 * DAY_MS) throw new Error("--since must be between 1m and 366d");
  return amount;
}

export function runCacheReport(input: { root: string; registryDb?: string | undefined; sinceMs?: number; now?: number }): CacheReport {
  const to = input.now ?? Date.now(), from = to - (input.sinceMs ?? DAY_MS);
  const notes = [
    "A stable prefix digest is not proof of a cache hit; only cache read tokens are.",
    "Requests are persisted model.usage facts in the retained telemetry window (30 days).",
    "Explicit Anthropic caching is off unless FLYCLAW_PROMPT_CACHE_ANTHROPIC and the model's supports_prompt_cache are both set.",
  ];
  const prefixStability = readPrefixStability(input.registryDb, from, to);
  // Where model.usage lands depends on where the Runtime runs: in-process (and the Console's own Runtime) writes
  // <root>/telemetry.sqlite; the local executor is a separate process with --data-dir <root>/local-executor and writes
  // <root>/local-executor/telemetry.sqlite. Read every store that exists and merge the rows. An isolated executor
  // (another OS user) keeps its store in its own data dir: point --data-dir there.
  const candidates = [join(input.root, "telemetry.sqlite"), join(input.root, "local-executor", "telemetry.sqlite")];
  const present = candidates.filter(path => { try { return statSync(path).isFile(); } catch { return false; } });
  if (present.length === 0) return { schema: CACHE_REPORT_SCHEMA, window: { from, to }, telemetry: { availability: "unavailable", reason: "not_collected", truncated: false }, total: null, groups: [], prefixStability, notes };
  const rows: CacheUsageRow[] = [];
  let truncated = false, readable = 0;
  for (const path of present) {
    let store: TelemetryStore | undefined;
    try {
      store = new TelemetryStore(path, { readonly: true });
      const scan = new TelemetryQuery(store).cacheUsage({ from, to });
      rows.push(...scan.rows); truncated ||= scan.truncated; readable++;
    } catch { /* unreadable store: skipped; reported only when none is readable */ }
    finally { store?.close(); }
  }
  if (readable === 0) return { schema: CACHE_REPORT_SCHEMA, window: { from, to }, telemetry: { availability: "unavailable", reason: "telemetry_unreadable", truncated: false }, total: null, groups: [], prefixStability, notes };
  const { total, groups } = aggregateCache(rows);
  return { schema: CACHE_REPORT_SCHEMA, window: { from, to }, telemetry: { availability: "available", reason: null, truncated }, total, groups, prefixStability, notes };
}

const pct = (value: number | null) => value === null ? "-" : `${(value * 100).toFixed(1)}%`;
export function renderCacheReport(report: CacheReport): string {
  const lines = [`Prompt cache report ${new Date(report.window.from).toISOString()} .. ${new Date(report.window.to).toISOString()}`];
  if (report.telemetry.availability === "unavailable") lines.push(`Telemetry: unavailable (${report.telemetry.reason})`);
  else {
    const t = report.total!;
    lines.push(`Requests ${t.requests}, cache observed ${t.cacheObserved}, unavailable ${pct(t.unavailableShare)}, hit ratio ${pct(t.hitRatio)} (read ${t.cacheReadTokens}, write ${t.cacheWriteTokens}, normalized input ${t.normalizedInputTokens})`);
    if (report.telemetry.truncated) lines.push("Scan truncated: totals are a lower bound.");
    for (const g of report.groups) {
      lines.push(`  agent=${g.agentId} provider=${g.providerId} api=${g.apiFormat} binding=${g.modelBinding} upstream=${g.upstreamModel} purpose=${g.purpose}`);
      lines.push(`    requests ${g.requests}  observed ${g.cacheObserved}  unavailable ${pct(g.unavailableShare)}  input ${g.normalizedInputTokens}  read ${g.cacheReadTokens}  write ${g.cacheWriteTokens}  hit ${pct(g.hitRatio)} (over ${g.ratioRequests} req, ${g.ratioInputTokens} tok; unknown semantics ${g.unknownSemanticsRequests})`);
    }
  }
  const p = report.prefixStability;
  if (p.status === "not_recorded") lines.push(`Prefix stability: not recorded (${p.reason})`);
  else if (p.agents.length === 0) lines.push("Prefix stability: no manifests in window");
  else {
    lines.push("Prefix stability (stable-prefix reuse rate, consecutive runs per agent):");
    for (const a of p.agents) lines.push(`  agent=${a.agentId} runs ${a.runs}  reuse ${pct(a.stablePrefixReuseRate)} (${a.identicalPairs}/${a.pairs})  same-session ${pct(a.sameSessionReuseRate)} (${a.sameSessionIdenticalPairs}/${a.sameSessionPairs})`);
  }
  lines.push(...report.notes.map(note => `Note: ${note}`));
  return lines.join("\n");
}
