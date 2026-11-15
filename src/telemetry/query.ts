import type { Database } from "bun:sqlite";
import { normalizeUsage, usageMinimums, type TelemetryEvent, type UsageFact } from "./normalize.ts";
import { prunedGapReason, type TelemetryRun, type TelemetryStore } from "./store.ts";
import { unavailableDelivery, type DeliveryReader, type DeliveryReport } from "./delivery.ts";

export interface TelemetryWindow { from: number; to: number; agentId?: string }
export interface TelemetryRunsOptions extends TelemetryWindow { limit?: number; offset?: number }
export interface TelemetryDetailOptions { limit?: number; after?: string }
export type QuantityCoverage = "observed" | "partial" | "unavailable";

/** Stable machine codes for the public query failures. HTTP status mapping keys on these
 * codes, never on message text, so rewording a message cannot change a 400/404 into 503. */
export type TelemetryQueryErrorCode = "invalid_cursor" | "invalid_trace_target" | "unknown_trace" | "unknown_agent";
export class TelemetryQueryError extends Error {
  constructor(readonly code: TelemetryQueryErrorCode, message: string) {
    super(message);
    this.name = "TelemetryQueryError";
  }
}

/** Per-source availability marker (additive DTO field): a silent or stalled evidence
 * source stays visible even while the remaining sources keep summary.coverage exact. */
export interface TelemetrySourceAvailability {
  source: "coding" | "completion";
  availability: "observed" | "unavailable";
}
export interface TelemetryQuantity {
  value: number | null;
  /** A conservative lower bound; capped at MAX_SAFE_INTEGER on overflow. Never an imputed zero. */
  knownMinimum: number | null;
  coverage: QuantityCoverage;
  overflow: boolean;
}
export interface TelemetryUsage {
  /** Persisted model.usage rows examined, not requests or provider attempts. */
  eventCount: number;
  inputTokens: TelemetryQuantity;
  outputTokens: TelemetryQuantity;
  reportedTotalTokens: TelemetryQuantity;
  normalizedInputTokens: TelemetryQuantity;
  normalizedTotalTokens: TelemetryQuantity;
  cacheReadTokens: TelemetryQuantity;
  cacheWriteTokens: TelemetryQuantity;
  reasoningTokens: TelemetryQuantity;
  reportedCostMicrounits: TelemetryQuantity & { provenance: "reported"; currency: null };
}
export interface TelemetryModelSummary {
  providerAttemptCount: number;
  startedFallbackCount: number;
  /** Attempts in the scope with no model.usage row in the scope. */
  missingUsageAttemptCount: number;
  uncorrelatedUsageEventCount: number;
  identityCoverage: QuantityCoverage;
  countsCoverage: QuantityCoverage;
}
export interface TelemetrySummary {
  coverage: QuantityCoverage | "pending";
  eventCount: number;
  scannedEventCount: number;
  eventScanLimit: number;
  truncated: boolean;
  pendingRunCount: number;
  unavailableRunCount: number;
  partialRunCount: number;
  gapRunCount: number;
  unsupportedContractEventCount: number;
  contractVersions: number[];
  gapReasons: string[];
  diagnosticsTruncated: boolean;
  delivery: "unavailable";
}
export interface TelemetryTotals {
  /** Public registrations whose host startedAt is in [from,to); aliases remain public registrations. */
  publicRunCount: number;
  /** Distinct (runtimeIdentity,rawRunId) with persisted events in the event-time scope. */
  physicalStreamCount: number;
  usage: TelemetryUsage;
  model: TelemetryModelSummary;
  summary: TelemetrySummary;
}
export interface TelemetryOverview extends TelemetryTotals {
  window: TelemetryWindow;
  agents: Array<TelemetryTotals & { agentId: string | null }>;
  agentGroupLimit: number;
  agentGroupsTruncated: boolean;
  /** Additive: per-source availability so one silent evidence source cannot hide
   * behind the remaining sources' healthy coverage. */
  sources: TelemetrySourceAvailability[];
}
export interface TelemetryRunRow extends TelemetryRun {
  /** agentId may be resolved from direct, same-owner stream links; this is the registration's value. */
  registeredAgentId: string | null;
}
export interface TelemetryRunsPage {
  window: TelemetryWindow;
  items: TelemetryRunRow[];
  publicRunCount: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}
export interface TelemetryAttemptReference {
  evidence: "receipt" | "started";
  sequence: number;
  providerAttempt: number | null;
  identityCoverage: "observed" | "partial";
}
export interface TelemetryDuration {
  valueMs: number | null;
  evidence: "reported_duration" | "reported_elapsed" | "requested_to_terminal" | "unavailable";
  fromSequence: number | null;
}
export interface TelemetryStageBase {
  runtimeIdentity: string;
  rawRunId: string;
  sequence: number;
  occurredAt: number;
  kind: string;
  contractVersion: number;
  unsupportedContract: boolean;
}
export type TelemetryStage = TelemetryStageBase & (
  | { category: "model"; requestId: string | null; providerId: string | null; modelBinding: string | null;
      upstreamModel: string | null; apiFormat: string | null; attempt: TelemetryAttemptReference | null;
      status: string | null; statusCode: number | null; providerCode: string | null; errorCode: string | null;
      usage: (UsageFact & { costProvenance: "reported" }) | null; duration: TelemetryDuration }
  | { category: "tool"; requestId: string | null; toolId: string | null; status: string | null;
      errorCode: string | null; duration: TelemetryDuration }
  | { category: "run"; status: string | null }
  | { category: "other" }
);
export interface TelemetryDetail extends TelemetryTotals {
  run: TelemetryRunRow;
  stages: TelemetryStage[];
  nextCursor: string | null;
  delivery: DeliveryReport;
}

export interface CacheUsageRow {
  agentId: string | null; providerId: string | null; apiFormat: string | null; modelBinding: string | null;
  upstreamModel: string | null; purpose: string | null; usage: UsageFact;
}
export interface CacheUsageScan { window: TelemetryWindow; rows: CacheUsageRow[]; truncated: boolean }
const cacheIdentityKeys = ["provider_id", "model_binding", "upstream_model", "api_format", "purpose"] as const;
const CACHE_SCAN_LIMIT = 200_000;
const EVENT_SCAN_LIMIT = 5000, SCAN_PAGE_SIZE = 256, AGENT_GROUP_LIMIT = 100, DIAGNOSTIC_LIMIT = 32;
const MAX_WINDOW_MS = 366 * 86400000, MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const modelKinds = new Set(["model.request.receipt", "model.request.started", "model.request.attempt.failed", "model.request.attempt.completed", "model.usage", "model.stop", "model.error"]);
const toolKinds = new Set(["tool.requested", "tool.policy_decided", "tool.waiting_approval", "tool.queued_resource", "tool.started", "tool.progress", "tool.completed", "tool.failed", "tool.cancelled"]);
const runKinds = new Set(["run.started", "run.completed", "run.failed", "run.cancelled", "run.suspended"]);
const text = (value: unknown): string | null => typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;
/** Strict code-token charset, identical to the sanitizer's error_code/provider_code
 * filter. Every field that lands in the DTO as a *code* passes through here, so a
 * general-charset value like `code` (which may carry `/` or `:`) can never smuggle a
 * path-bearing producer string into the projection. */
const codeToken = (value: unknown): string | null => typeof value === "string" && /^[a-z0-9][a-z0-9_.-]{0,127}$/iu.test(value) ? value : null;
const integer = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
function boundedInteger(value: unknown, minimum: number, maximum: number, name: string): number {
  const n = integer(value);
  if (n === null || n < minimum || n > maximum) throw new Error(`Invalid telemetry ${name}`);
  return n;
}
function identifier(value: unknown): string {
  const id = text(value);
  if (id === null || id.trim() !== id || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error("Invalid telemetry target");
  return id;
}
class QuantityAccumulator {
  minimum: bigint | null = null;
  exact = true;
  count = 0;
  add(value: number | null, minimum = value === null ? null : BigInt(value)) {
    this.count++;
    if (value === null) this.exact = false;
    if (minimum !== null) this.minimum = (this.minimum ?? 0n) + minimum;
  }
  finish(incomplete: boolean): TelemetryQuantity {
    const overflow = this.minimum !== null && this.minimum > MAX_SAFE;
    const knownMinimum = this.minimum === null ? null : Number(overflow ? MAX_SAFE : this.minimum);
    const exact = this.count > 0 && this.exact && !incomplete && !overflow;
    return { value: exact ? knownMinimum : null, knownMinimum,
      coverage: exact ? "observed" : knownMinimum === null ? "unavailable" : "partial", overflow };
  }
}
const metricNames = ["inputTokens", "outputTokens", "reportedTotalTokens", "normalizedInputTokens", "normalizedTotalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "reportedCostMicrounits"] as const;
type Metric = typeof metricNames[number];
class Accumulator {
  scanned = 0;
  usageEvents = 0;
  receipts = 0;
  fallbacks = 0;
  uncorrelatedUsage = 0;
  partialIdentity = false;
  observedIdentity = false;
  attempts = new Set<string>();
  usedAttempts = new Set<string>();
  metrics = Object.fromEntries(metricNames.map(name => [name, new QuantityAccumulator()])) as Record<Metric, QuantityAccumulator>;
  usage(fact: UsageFact) {
    this.usageEvents++;
    // One shared cache-minimum arithmetic with normalizeUsage (normalize.ts).
    const { minimumInput, minimumTotal } = usageMinimums(fact);
    for (const name of metricNames) this.metrics[name].add(fact[name], name === "normalizedInputTokens" ? minimumInput : name === "normalizedTotalTokens" ? minimumTotal : undefined);
  }
}
interface EventRow {
  runtime_identity: string; raw_run_id: string; sequence: number; occurred_at: number;
  kind: string; unsupported_contract: number; event_json: string; request_id: string | null; effective_agent_id: string | null;
}
interface TimelineEntry { sequence: number; kind: string; providerAttempt: number | null }
const correlationKinds = "('model.request.receipt','model.request.started','model.stop','model.error')";
/** Memoized terminal/receipt resolution per (stream, request_id). Every lookup hits the
 * indexed (runtime_identity, raw_run_id, request_id, sequence) projection exactly once
 * per scan instead of issuing json_extract range scans per model row. */
class AttemptResolver {
  readonly #db: Database;
  readonly #cache = new Map<string, TimelineEntry[]>();
  constructor(db: Database) { this.#db = db; }
  timeline(runtimeIdentity: string, rawRunId: string, requestId: string): TimelineEntry[] {
    const key = `${runtimeIdentity}\u0000${rawRunId}\u0000${requestId}`;
    let entries = this.#cache.get(key);
    if (entries === undefined) {
      entries = (this.#db.query(`SELECT sequence,kind,event_json FROM telemetry_events
        WHERE runtime_identity=? AND raw_run_id=? AND request_id=? AND unsupported_contract=0
        AND kind IN ${correlationKinds} ORDER BY sequence`).all(runtimeIdentity, rawRunId, requestId) as { sequence: number; kind: string; event_json: string }[])
        .map(row => ({ sequence: row.sequence, kind: row.kind,
          providerAttempt: integer((JSON.parse(row.event_json) as TelemetryEvent).data.provider_attempt) }));
      this.#cache.set(key, entries);
    }
    return entries;
  }
  reference(entry: TimelineEntry): TelemetryAttemptReference {
    const receipt = entry.kind === "model.request.receipt";
    // entry rows always matched a non-null indexed request_id projection.
    return { evidence: receipt ? "receipt" : "started", sequence: entry.sequence, providerAttempt: receipt ? entry.providerAttempt : null,
      identityCoverage: receipt && entry.providerAttempt !== null && entry.providerAttempt > 0 ? "observed" : "partial" };
  }
}
interface Scope { window?: TelemetryWindow; traceId?: string; agent?: string | null | undefined }
interface SQLScope { sql: string; args: Array<string | number | null> }
interface Counts {
  publicRunCount: number; physicalStreamCount: number; eventCount: number;
  pendingRunCount: number; unavailableRunCount: number; partialRunCount: number; gapRunCount: number; unsupportedContractEventCount: number;
}
interface AggregateEntry {
  counts: Counts;
  versions: Set<number | null>;
  gaps: Set<string>;
}
function emptyAggregateEntry(): AggregateEntry {
  return { counts: { publicRunCount: 0, physicalStreamCount: 0, eventCount: 0, pendingRunCount: 0,
    unavailableRunCount: 0, partialRunCount: 0, gapRunCount: 0, unsupportedContractEventCount: 0 },
    versions: new Set(), gaps: new Set() };
}
interface Cursor { version: 1; traceId: string; occurredAt: number; rawRunId: string; sequence: number }
const owners = `WITH stream_owners AS (
  SELECT l.runtime_identity,l.raw_run_id,CASE WHEN COUNT(DISTINCT r.agent_id)=1 THEN MIN(r.agent_id) END AS agent_id
  FROM telemetry_stream_links l JOIN telemetry_runs r ON r.trace_id=l.trace_id GROUP BY l.runtime_identity,l.raw_run_id
), run_owners AS (
  SELECT r.*,COALESCE(r.agent_id,(SELECT CASE WHEN COUNT(DISTINCT s.agent_id)=1 THEN MIN(s.agent_id) END
    FROM telemetry_stream_links l JOIN stream_owners s ON s.runtime_identity=l.runtime_identity AND s.raw_run_id=l.raw_run_id
    WHERE l.trace_id=r.trace_id)) AS effective_agent_id FROM telemetry_runs r
)`;
const runColumns = `trace_id AS traceId,runtime_identity AS runtimeIdentity,public_run_id AS publicRunId,
  source,started_at AS startedAt,effective_agent_id AS agentId,agent_id AS registeredAgentId,
  agent_revision AS agentRevision,installation_id AS installationId,task_id AS taskId,attempt_id AS attemptId,
  correlation_id AS correlationId,model_id AS modelId,status,sequence,latest_sequence AS latestSequence,
  updated_at AS updatedAt,coverage,gap`;

/** Read-only projections. Totals describe retained evidence, never provider billing completeness.
 * Scans are keyset-paged and capped; incomplete scans/collection never produce exact usage sums.
 * Model correlation uses stream sequence, not wall-clock ordering or globally unique request IDs.
 */
export class TelemetryQuery {
  constructor(private readonly store: TelemetryStore, private readonly deliveryReader?: DeliveryReader) {}

  overview(input: TelemetryWindow): TelemetryOverview {
    const window = this.#window(input), scope: Scope = { window, agent: window.agentId };
    const sql = this.#scope(scope);
    const ids = this.store.db.query(`${sql.sql} SELECT effective_agent_id AS agentId FROM (
      SELECT effective_agent_id FROM public_scope UNION SELECT effective_agent_id FROM event_scope
    ) ORDER BY effective_agent_id LIMIT ?`).all(...sql.args, AGENT_GROUP_LIMIT + 1) as { agentId: string | null }[];
    const groups = new Map<string | null, Accumulator>(ids.slice(0, AGENT_GROUP_LIMIT).map(row => [row.agentId, new Accumulator()]));
    const resolver = new AttemptResolver(this.store.db);
    const accumulator = this.#scan(scope, groups, resolver);
    // One grouped pass produces the overall and every per-agent total; the previous
    // per-agent CTE count queries made overview O(agentGroups) full-scope scans.
    const aggregate = this.#aggregate(scope);
    const retentionReason = this.#retentionReason(scope, null);
    return { window, ...this.#finish(aggregate.total, accumulator, retentionReason),
      agents: [...groups].map(([agentId, value]) => ({ agentId,
        ...this.#finish(aggregate.byAgent.get(agentId) ?? emptyAggregateEntry(), value, retentionReason) })),
      agentGroupLimit: AGENT_GROUP_LIMIT, agentGroupsTruncated: ids.length > AGENT_GROUP_LIMIT,
      sources: this.#sources(scope) };
  }

  /** Read-only per-request cache facts for the window (one row per persisted model.usage fact).
   * Identity dimensions come from the usage fact itself and fall back to the latest earlier
   * model event of the same (stream, request_id) that carries the field. Identifiers and
   * counters only; the scan is capped and reports truncation instead of a silent partial. */
  cacheUsage(input: TelemetryWindow, limit = CACHE_SCAN_LIMIT): CacheUsageScan {
    const window = this.#window(input), sql = this.#scope({ window, agent: window.agentId });
    const requestEvents = new Map<string, Array<{ sequence: number; data: TelemetryEvent["data"] }>>();
    const identityOf = (row: EventRow, data: TelemetryEvent["data"]) => {
      const out: Record<typeof cacheIdentityKeys[number], string | null> = { provider_id: null, model_binding: null, upstream_model: null, api_format: null, purpose: null };
      const requestId = text(data.request_id);
      let earlier: Array<{ sequence: number; data: TelemetryEvent["data"] }> = [];
      if (requestId !== null) {
        const key = `${row.runtime_identity}\u0000${row.raw_run_id}\u0000${requestId}`;
        let cached = requestEvents.get(key);
        if (cached === undefined) {
          cached = (this.store.db.query(`SELECT sequence,event_json FROM telemetry_events WHERE runtime_identity=? AND raw_run_id=? AND request_id=?
            AND unsupported_contract=0 AND kind IN ('model.request.receipt','model.request.started','model.request.attempt.completed','model.usage') ORDER BY sequence`)
            .all(row.runtime_identity, row.raw_run_id, requestId) as Array<{ sequence: number; event_json: string }>)
            .map(item => ({ sequence: item.sequence, data: (JSON.parse(item.event_json) as TelemetryEvent).data }));
          requestEvents.set(key, cached);
        }
        earlier = cached.filter(item => item.sequence < row.sequence);
      }
      for (const name of cacheIdentityKeys) {
        out[name] = text(data[name]);
        for (let index = earlier.length - 1; out[name] === null && index >= 0; index--) out[name] = text(earlier[index]!.data[name]);
      }
      return out;
    };
    const rows: CacheUsageRow[] = [];
    let last: EventRow | undefined, truncated = false;
    while (true) {
      const page = this.store.db.query(`${sql.sql} SELECT * FROM event_scope WHERE kind='model.usage'
        ${last ? "AND (occurred_at,runtime_identity,raw_run_id,sequence)>(?,?,?,?)" : ""}
        ORDER BY occurred_at,runtime_identity,raw_run_id,sequence LIMIT ?`).all(...sql.args,
        ...(last ? [last.occurred_at, last.runtime_identity, last.raw_run_id, last.sequence] : []), SCAN_PAGE_SIZE) as EventRow[];
      for (const row of page) {
        if (rows.length >= limit) { truncated = true; break; }
        const event = this.#parse(row), data = event.unsupportedContract ? {} : event.data;
        const identity = identityOf(row, data);
        rows.push({ agentId: row.effective_agent_id, providerId: identity.provider_id, apiFormat: identity.api_format,
          modelBinding: identity.model_binding, upstreamModel: identity.upstream_model, purpose: identity.purpose, usage: normalizeUsage(data) });
      }
      last = page.at(-1);
      if (truncated || page.length < SCAN_PAGE_SIZE) break;
    }
    return { window, rows, truncated };
  }

  runs(input: TelemetryRunsOptions): TelemetryRunsPage {
    const window = this.#window(input);
    const limit = boundedInteger(input.limit === undefined ? 50 : input.limit, 1, 100, "limit");
    const offset = boundedInteger(input.offset === undefined ? 0 : input.offset, 0, Number.MAX_SAFE_INTEGER, "offset");
    const scope = this.#scope({ window, agent: window.agentId });
    const items = this.store.db.query(`${scope.sql} SELECT ${runColumns} FROM public_scope ORDER BY started_at DESC,trace_id LIMIT ? OFFSET ?`)
      .all(...scope.args, limit, offset) as TelemetryRunRow[];
    const { count } = this.store.db.query(`${scope.sql} SELECT COUNT(*) AS count FROM public_scope`).get(...scope.args) as { count: number };
    return { window, items, publicRunCount: count, limit, offset, nextOffset: offset + items.length < count ? offset + items.length : null };
  }

  detail(traceId: string, options: TelemetryDetailOptions = {}): TelemetryDetail {
    if (typeof traceId !== "string" || !/^[a-f0-9]{64}$/u.test(traceId)) throw new TelemetryQueryError("invalid_trace_target", "Invalid telemetry trace target");
    const run = this.store.db.query(`${owners} SELECT ${runColumns} FROM run_owners WHERE trace_id=?`).get(traceId) as TelemetryRunRow | null;
    if (!run) throw new TelemetryQueryError("unknown_trace", "Unknown telemetry trace target");
    const limit = boundedInteger(options.limit === undefined ? 100 : options.limit, 1, 200, "limit");
    const scope: Scope = { traceId }, sql = this.#scope(scope);
    const cursor = options.after === undefined ? null : this.#cursor(traceId, options.after, sql);
    const rows = this.store.db.query(`${sql.sql} SELECT * FROM event_scope
      ${cursor ? "WHERE (occurred_at,raw_run_id,sequence)>(?,?,?)" : ""}
      ORDER BY occurred_at,raw_run_id,sequence LIMIT ?`).all(...sql.args,
      ...(cursor ? [cursor.occurredAt, cursor.rawRunId, cursor.sequence] : []), limit + 1) as EventRow[];
    const visible = rows.slice(0, limit), last = visible.at(-1);
    const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({ version: 1, traceId,
      occurredAt: last.occurred_at, rawRunId: last.raw_run_id, sequence: last.sequence } satisfies Cursor)).toString("base64url") : null;
    let delivery = unavailableDelivery();
    try { delivery = this.deliveryReader?.read(run, this.store) ?? delivery; }
    catch { delivery = unavailableDelivery("source_unavailable"); }
    const resolver = new AttemptResolver(this.store.db);
    const stages = visible.map(row => this.#stage(row, resolver));
    const accumulator = this.#scan(scope, undefined, resolver);
    const aggregate = this.#aggregate(scope);
    return { run, stages, nextCursor, delivery,
      ...this.#finish(aggregate.total, accumulator, this.#retentionReason(scope, run.startedAt)) };
  }

  #window(input: TelemetryWindow): TelemetryWindow {
    if (!input || typeof input !== "object") throw new Error("Invalid telemetry window");
    const from = boundedInteger(input.from, 0, Number.MAX_SAFE_INTEGER, "from"), to = boundedInteger(input.to, 0, Number.MAX_SAFE_INTEGER, "to");
    if (from >= to || to - from > MAX_WINDOW_MS) throw new Error("Invalid telemetry window bounds");
    if (input.agentId === undefined) return { from, to };
    const agentId = identifier(input.agentId);
    if (!this.store.db.query("SELECT 1 FROM telemetry_runs WHERE agent_id=? LIMIT 1").get(agentId)) throw new TelemetryQueryError("unknown_agent", "Unknown telemetry agent target");
    return { from, to, agentId };
  }

  #scope(scope: Scope): SQLScope {
    const args: Array<string | number | null> = [], eventConditions: string[] = [], publicConditions: string[] = [];
    if (scope.window) {
      eventConditions.push("e.occurred_at>=? AND e.occurred_at<?"); args.push(scope.window.from, scope.window.to);
    }
    if (scope.traceId) {
      eventConditions.push("EXISTS (SELECT 1 FROM telemetry_stream_links l WHERE l.trace_id=? AND l.runtime_identity=e.runtime_identity AND l.raw_run_id=e.raw_run_id)"); args.push(scope.traceId);
    }
    if (scope.agent !== undefined) { eventConditions.push("s.agent_id IS ?"); args.push(scope.agent); }
    if (scope.window) { publicConditions.push("r.started_at>=? AND r.started_at<?"); args.push(scope.window.from, scope.window.to); }
    if (scope.traceId) { publicConditions.push("r.trace_id=?"); args.push(scope.traceId); }
    if (scope.agent !== undefined) { publicConditions.push("r.effective_agent_id IS ?"); args.push(scope.agent); }
    return { args, sql: `${owners}, event_scope AS (
      SELECT e.*,s.agent_id AS effective_agent_id FROM telemetry_events e LEFT JOIN stream_owners s
      ON s.runtime_identity=e.runtime_identity AND s.raw_run_id=e.raw_run_id WHERE ${eventConditions.join(" AND ") || "1"}
    ), public_scope AS (SELECT r.* FROM run_owners r WHERE ${publicConditions.join(" AND ") || "1"}), relevant_scope AS (
      SELECT r.* FROM run_owners r WHERE r.trace_id IN (SELECT trace_id FROM public_scope) OR EXISTS (
        SELECT 1 FROM telemetry_stream_links l JOIN event_scope e ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id WHERE l.trace_id=r.trace_id)
    )` };
  }

  #cursor(traceId: string, token: string, scope: SQLScope): Cursor {
    const invalid = () => new TelemetryQueryError("invalid_cursor", "Invalid telemetry cursor");
    if (typeof token !== "string" || token.length === 0 || token.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(token)) throw invalid();
    let cursor: Cursor;
    try {
      const bytes = Buffer.from(token, "base64url");
      if (bytes.toString("base64url") !== token) throw invalid();
      cursor = JSON.parse(bytes.toString("utf8"));
      if (!cursor || Object.keys(cursor).sort().join(",") !== "occurredAt,rawRunId,sequence,traceId,version" || cursor.version !== 1 || cursor.traceId !== traceId
        || integer(cursor.occurredAt) === null || integer(cursor.sequence) === null || cursor.sequence < 1
        || text(cursor.rawRunId) === null || /[\u0000-\u001f\u007f]/u.test(cursor.rawRunId)) throw invalid();
    } catch { throw invalid(); }
    if (!this.store.db.query(`${scope.sql} SELECT 1 FROM event_scope WHERE occurred_at=? AND raw_run_id=? AND sequence=? LIMIT 1`)
      .get(...scope.args, cursor.occurredAt, cursor.rawRunId, cursor.sequence)) throw invalid();
    return cursor;
  }

  #parse(row: EventRow): TelemetryEvent { return JSON.parse(row.event_json) as TelemetryEvent; }
  #reference(row: EventRow, event: TelemetryEvent): TelemetryAttemptReference {
    const providerAttempt = integer(event.data.provider_attempt);
    const receipt = row.kind === "model.request.receipt";
    return { evidence: receipt ? "receipt" : "started", sequence: row.sequence, providerAttempt: receipt ? providerAttempt : null,
      identityCoverage: receipt && text(event.data.request_id) !== null && providerAttempt !== null && providerAttempt > 0 ? "observed" : "partial" };
  }

  #attempt(row: EventRow, event: TelemetryEvent, resolver: AttemptResolver): TelemetryAttemptReference | null {
    if (event.unsupportedContract) return null;
    if (row.kind === "model.request.receipt") return this.#reference(row, event);
    const requestId = text(event.data.request_id);
    if (requestId === null) return row.kind === "model.request.started" ? this.#reference(row, event) : null;
    // One indexed, memoized timeline per (stream, request_id) replaces the previous
    // per-row json_extract range scans. Sequence semantics are unchanged.
    const timeline = resolver.timeline(row.runtime_identity, row.raw_run_id, requestId);
    const receiptKind = (entry: TimelineEntry) => entry.kind === "model.request.receipt";
    const startedKind = (entry: TimelineEntry) => entry.kind === "model.request.started";
    // Invocation terminals close every retry receipt for this stream/request. Use
    // strictly earlier terminals so the terminal itself still belongs to its attempt.
    let afterSequence = 0;
    for (const entry of timeline) {
      if (entry.sequence >= row.sequence) break;
      if (entry.kind === "model.stop" || entry.kind === "model.error") afterSequence = entry.sequence;
    }
    /** Latest timeline entry with afterSequence < sequence and sequence <= upto (or < upto when exclusive). */
    const latest = (upto: number, exclusive: boolean, match: (entry: TimelineEntry) => boolean): TimelineEntry | null => {
      for (let index = timeline.length - 1; index >= 0; index--) {
        const entry = timeline[index]!;
        if (entry.sequence > upto || (exclusive && entry.sequence === upto)) continue;
        if (entry.sequence <= afterSequence) break;
        if (match(entry)) return entry;
      }
      return null;
    };
    const providerAttempt = integer(event.data.provider_attempt);
    if (providerAttempt !== null && row.kind !== "model.request.started") {
      let secondStart: TimelineEntry | null = null;
      for (let index = timeline.length - 1, seen = 0; index >= 0 && seen < 2; index--) {
        const entry = timeline[index]!;
        if (entry.sequence > row.sequence) continue;
        if (entry.sequence <= afterSequence) break;
        if (startedKind(entry)) { seen++; if (seen === 2) secondStart = entry; }
      }
      const boundary = secondStart?.sequence ?? afterSequence;
      const receipt = latest(row.sequence, false, entry => receiptKind(entry) && entry.providerAttempt === providerAttempt
        && entry.sequence > boundary && entry.sequence > afterSequence);
      if (receipt) return resolver.reference(receipt);
      // An explicit attempt number cannot be silently attached to a different receipt.
      const started = latest(row.sequence, false, entry => receiptKind(entry) || startedKind(entry));
      return started !== null && startedKind(started) ? resolver.reference(started) : null;
    }
    // A started row belongs to the immediately preceding receipt after the previous
    // started row. A later started-only call reusing request_id must not borrow an old receipt.
    const anchor = latest(row.sequence, false, entry => receiptKind(entry) || startedKind(entry));
    if (anchor === null) return null;
    if (receiptKind(anchor)) return resolver.reference(anchor);
    const receipt = latest(anchor.sequence, true, entry => receiptKind(entry) || startedKind(entry));
    return resolver.reference(receipt !== null && receiptKind(receipt) ? receipt : anchor);
  }

  #duration(row: EventRow, event: TelemetryEvent, tool = false): TelemetryDuration {
    const unavailable: TelemetryDuration = { valueMs: null, evidence: "unavailable", fromSequence: null };
    if (event.unsupportedContract) return unavailable;
    for (const [key, evidence] of [["duration_ms", "reported_duration"], ["elapsed_ms", "reported_elapsed"]] as const) {
      const value = event.data[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) return { valueMs: value, evidence, fromSequence: null };
    }
    if (!tool || !["tool.completed", "tool.failed", "tool.cancelled"].includes(row.kind)) return unavailable;
    const requestId = text(event.data.request_id), toolId = text(event.data.tool_id);
    if (requestId === null || toolId === null) return unavailable;
    // request_id uses the indexed projection column; only the tool_id tie-break still
    // reads JSON, and only within the already-narrowed (stream, request) index range.
    const previous = this.store.db.query(`SELECT occurred_at,sequence,kind FROM telemetry_events WHERE runtime_identity=? AND raw_run_id=? AND sequence<?
      AND unsupported_contract=0 AND kind IN ('tool.requested','tool.completed','tool.failed','tool.cancelled')
      AND request_id=? AND json_extract(event_json,'$.data.tool_id')=? ORDER BY sequence DESC LIMIT 1`)
      .get(row.runtime_identity, row.raw_run_id, row.sequence, requestId, toolId) as { occurred_at: number; sequence: number; kind: string } | null;
    const valueMs = previous ? integer(row.occurred_at - previous.occurred_at) : null;
    return previous?.kind === "tool.requested" && valueMs !== null ? { valueMs, evidence: "requested_to_terminal", fromSequence: previous.sequence } : unavailable;
  }

  #stage(row: EventRow, resolver: AttemptResolver): TelemetryStage {
    const event = this.#parse(row), data = event.unsupportedContract ? {} : event.data;
    const base: TelemetryStageBase = { runtimeIdentity: row.runtime_identity, rawRunId: row.raw_run_id, sequence: row.sequence,
      occurredAt: row.occurred_at, kind: row.kind, contractVersion: event.contractVersion, unsupportedContract: event.unsupportedContract };
    if (modelKinds.has(row.kind)) return { ...base, category: "model", requestId: text(data.request_id), providerId: text(data.provider_id),
      modelBinding: text(data.model_binding), upstreamModel: text(data.upstream_model), apiFormat: text(data.api_format),
      attempt: this.#attempt(row, event, resolver), status: text(data.status), statusCode: integer(data.status_code), providerCode: codeToken(data.provider_code),
      errorCode: codeToken(data.error_code ?? data.code), usage: row.kind === "model.usage" && !event.unsupportedContract ? { ...normalizeUsage(data), costProvenance: "reported" } : null,
      duration: this.#duration(row, event) };
    if (toolKinds.has(row.kind)) return { ...base, category: "tool", requestId: text(data.request_id), toolId: text(data.tool_id),
      status: text(data.status), errorCode: codeToken(data.error_code), duration: this.#duration(row, event, true) };
    if (runKinds.has(row.kind)) return { ...base, category: "run", status: text(data.status) };
    return { ...base, category: "other" };
  }

  #scan(scope: Scope, groups: Map<string | null, Accumulator> | undefined, resolver: AttemptResolver): Accumulator {
    const result = new Accumulator(), sql = this.#scope(scope);
    let last: EventRow | undefined;
    while (result.scanned < EVENT_SCAN_LIMIT) {
      const limit = Math.min(SCAN_PAGE_SIZE, EVENT_SCAN_LIMIT - result.scanned);
      const rows = this.store.db.query(`${sql.sql} SELECT * FROM event_scope
        ${last ? "WHERE (occurred_at,runtime_identity,raw_run_id,sequence)>(?,?,?,?)" : ""}
        ORDER BY occurred_at,runtime_identity,raw_run_id,sequence LIMIT ?`).all(...sql.args,
        ...(last ? [last.occurred_at, last.runtime_identity, last.raw_run_id, last.sequence] : []), limit) as EventRow[];
      for (const row of rows) {
        const event = this.#parse(row);
        const attempt = modelKinds.has(row.kind) ? this.#attempt(row, event, resolver) : null;
        const key = attempt ? JSON.stringify([row.runtime_identity, row.raw_run_id, attempt.sequence]) : null;
        const group = groups?.get(row.effective_agent_id);
        for (const accumulator of group ? [result, group] : [result]) {
          accumulator.scanned++;
          if (row.kind === "model.request.receipt" && !event.unsupportedContract) {
            accumulator.receipts++; if (key) accumulator.attempts.add(key);
          }
          if (row.kind === "model.request.started" && attempt?.evidence === "started") {
            accumulator.fallbacks++; if (key) accumulator.attempts.add(key);
          }
          if (attempt?.identityCoverage === "partial") accumulator.partialIdentity = true;
          if (attempt?.identityCoverage === "observed") accumulator.observedIdentity = true;
          if (row.kind === "model.usage") {
            accumulator.usage(normalizeUsage(event.unsupportedContract ? {} : event.data));
            if (key) accumulator.usedAttempts.add(key); else accumulator.uncorrelatedUsage++;
          }
        }
      }
      last = rows.at(-1);
      if (rows.length < limit) break;
    }
    return result;
  }

  /** Grouped counts and diagnostics for the whole scope and every effective agent in a
   * single pass. The previous per-agent #totals re-ran the owners/event/relevant CTEs
   * (8 count subqueries + 2 diagnostic scans) for each of up to 100 agent groups. */
  #aggregate(scope: Scope): { total: AggregateEntry; byAgent: Map<string | null, AggregateEntry> } {
    const sql = this.#scope(scope);
    const all = (fragment: string): unknown[] => this.store.db.query(`${sql.sql} ${fragment}`).all(...sql.args);
    const byAgent = new Map<string | null, AggregateEntry>();
    const entry = (agentId: string | null): AggregateEntry => {
      let value = byAgent.get(agentId);
      if (value === undefined) { value = emptyAggregateEntry(); byAgent.set(agentId, value); }
      return value;
    };
    for (const row of all(`SELECT effective_agent_id AS agentId, COUNT(*) AS eventCount,
        COALESCE(SUM(unsupported_contract<>0),0) AS unsupportedContractEventCount FROM event_scope GROUP BY effective_agent_id`) as Array<{ agentId: string | null; eventCount: number; unsupportedContractEventCount: number }>) {
      const target = entry(row.agentId);
      target.counts.eventCount = row.eventCount;
      target.counts.unsupportedContractEventCount = row.unsupportedContractEventCount;
    }
    for (const row of all(`SELECT effective_agent_id AS agentId, COUNT(*) AS n FROM
        (SELECT DISTINCT effective_agent_id, runtime_identity, raw_run_id FROM event_scope) GROUP BY effective_agent_id`) as Array<{ agentId: string | null; n: number }>) {
      entry(row.agentId).counts.physicalStreamCount = row.n;
    }
    for (const row of all(`SELECT effective_agent_id AS agentId, COUNT(*) AS n FROM public_scope GROUP BY effective_agent_id`) as Array<{ agentId: string | null; n: number }>) {
      entry(row.agentId).counts.publicRunCount = row.n;
    }
    for (const row of all(`SELECT effective_agent_id AS agentId,
        COALESCE(SUM(coverage='pending' OR latest_sequence>sequence),0) AS pendingRunCount,
        COALESCE(SUM(coverage='unavailable'),0) AS unavailableRunCount,
        COALESCE(SUM(coverage='partial'),0) AS partialRunCount,
        COALESCE(SUM(gap IS NOT NULL),0) AS gapRunCount FROM relevant_scope GROUP BY effective_agent_id`) as Array<{ agentId: string | null; pendingRunCount: number; unavailableRunCount: number; partialRunCount: number; gapRunCount: number }>) {
      const target = entry(row.agentId);
      target.counts.pendingRunCount = row.pendingRunCount;
      target.counts.unavailableRunCount = row.unavailableRunCount;
      target.counts.partialRunCount = row.partialRunCount;
      target.counts.gapRunCount = row.gapRunCount;
    }
    for (const row of all(`SELECT DISTINCT effective_agent_id AS agentId, json_extract(event_json,'$.contractVersion') AS version FROM event_scope`) as Array<{ agentId: string | null; version: number }>) {
      entry(row.agentId).versions.add(row.version);
    }
    for (const row of all(`SELECT DISTINCT effective_agent_id AS agentId, gap FROM relevant_scope WHERE gap IS NOT NULL`) as Array<{ agentId: string | null; gap: string }>) {
      entry(row.agentId).gaps.add(row.gap);
    }
    const total = emptyAggregateEntry();
    for (const value of byAgent.values()) {
      total.counts.publicRunCount += value.counts.publicRunCount;
      total.counts.physicalStreamCount += value.counts.physicalStreamCount;
      total.counts.eventCount += value.counts.eventCount;
      total.counts.pendingRunCount += value.counts.pendingRunCount;
      total.counts.unavailableRunCount += value.counts.unavailableRunCount;
      total.counts.partialRunCount += value.counts.partialRunCount;
      total.counts.gapRunCount += value.counts.gapRunCount;
      total.counts.unsupportedContractEventCount += value.counts.unsupportedContractEventCount;
      for (const version of value.versions) total.versions.add(version);
      for (const gap of value.gaps) total.gaps.add(gap);
    }
    return { total, byAgent };
  }

  /** Explicit coverage-gap reason for a recorded pruning range when the scope overlaps it.
   * Overview windows overlap when they start before the range; a detail scope overlaps
   * when the registration itself predates the range. Pruning must never read as "no runs
   * happened", so the reason joins the existing gapReasons and coverage computation. */
  #retentionReason(scope: Scope, runStartedAt: number | null): string | null {
    let prunedBefore: number | null = null;
    try {
      prunedBefore = (this.store.db.query("SELECT pruned_before FROM telemetry_retention WHERE name='window'").get() as { pruned_before: number | null } | null)?.pruned_before ?? null;
    } catch { return null; }
    if (prunedBefore === null || !Number.isSafeInteger(prunedBefore)) return null;
    const overlaps = scope.window !== undefined ? scope.window.from < prunedBefore : runStartedAt !== null && runStartedAt < prunedBefore;
    return overlaps ? prunedGapReason(prunedBefore) : null;
  }

  #sources(scope: Scope): TelemetrySourceAvailability[] {
    const sql = this.#scope(scope);
    const completion = "%:complete-prompt-v1";
    const row = this.store.db.query(`${sql.sql} SELECT
      (EXISTS(SELECT 1 FROM public_scope WHERE runtime_identity NOT LIKE ?) OR EXISTS(SELECT 1 FROM event_scope WHERE runtime_identity NOT LIKE ?)) AS coding,
      (EXISTS(SELECT 1 FROM public_scope WHERE runtime_identity LIKE ?) OR EXISTS(SELECT 1 FROM event_scope WHERE runtime_identity LIKE ?)) AS completion`)
      .get(...sql.args, completion, completion, completion, completion) as { coding: number; completion: number };
    return [
      { source: "coding", availability: row.coding ? "observed" : "unavailable" },
      { source: "completion", availability: row.completion ? "observed" : "unavailable" },
    ];
  }

  #finish(entry: AggregateEntry, accumulator: Accumulator, retentionReason: string | null): TelemetryTotals {
    const counts = entry.counts;
    const versions = [...entry.versions].sort((a, b) => a === b ? 0 : a === null ? -1 : b === null ? 1 : Number(a) - Number(b));
    const gaps = [...entry.gaps];
    if (retentionReason !== null && !gaps.includes(retentionReason)) gaps.push(retentionReason);
    gaps.sort();
    const truncated = counts.eventCount > accumulator.scanned;
    const incomplete = truncated || counts.pendingRunCount > 0 || counts.unavailableRunCount > 0 || counts.partialRunCount > 0
      || counts.gapRunCount > 0 || counts.unsupportedContractEventCount > 0 || retentionReason !== null;
    const missingUsageAttemptCount = [...accumulator.attempts].filter(key => !accumulator.usedAttempts.has(key)).length;
    const metrics = Object.fromEntries(metricNames.map(name => [name, accumulator.metrics[name].finish(incomplete || missingUsageAttemptCount > 0)])) as Record<Metric, TelemetryQuantity>;
    return { publicRunCount: counts.publicRunCount, physicalStreamCount: counts.physicalStreamCount,
      usage: { eventCount: accumulator.usageEvents, ...metrics, reportedCostMicrounits: { ...metrics.reportedCostMicrounits, provenance: "reported", currency: null } },
      model: { providerAttemptCount: accumulator.receipts, startedFallbackCount: accumulator.fallbacks, missingUsageAttemptCount,
        uncorrelatedUsageEventCount: accumulator.uncorrelatedUsage,
        identityCoverage: accumulator.partialIdentity || accumulator.uncorrelatedUsage > 0 || truncated ? "partial" : accumulator.observedIdentity ? "observed" : "unavailable",
        countsCoverage: incomplete ? "partial" : counts.eventCount ? "observed" : "unavailable" },
      summary: { coverage: counts.eventCount ? incomplete ? "partial" : "observed" : counts.pendingRunCount ? "pending" : "unavailable",
        eventCount: counts.eventCount, scannedEventCount: accumulator.scanned, eventScanLimit: EVENT_SCAN_LIMIT, truncated,
        pendingRunCount: counts.pendingRunCount, unavailableRunCount: counts.unavailableRunCount, partialRunCount: counts.partialRunCount,
        gapRunCount: counts.gapRunCount, unsupportedContractEventCount: counts.unsupportedContractEventCount,
        contractVersions: versions.slice(0, DIAGNOSTIC_LIMIT).map(version => version as number),
        gapReasons: gaps.slice(0, DIAGNOSTIC_LIMIT),
        diagnosticsTruncated: versions.length > DIAGNOSTIC_LIMIT || gaps.length > DIAGNOSTIC_LIMIT, delivery: "unavailable" } };
  }
}
