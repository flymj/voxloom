// Browser-owned, validated subset of src/telemetry/query.ts. Never import the
// server DTO module here: its store dependency belongs to Bun, not the browser.
type Reader<T> = (value: unknown) => T;
function invalid(): never { throw new Error("Invalid telemetry response"); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function shape<S extends Record<string, Reader<unknown>>>(schema: S): Reader<{ [K in keyof S]: ReturnType<S[K]> }> {
  return value => {
    const source = record(value), result: Record<string, unknown> = {};
    for (const key of Object.keys(schema)) result[key] = schema[key]!(source[key]);
    return result as { [K in keyof S]: ReturnType<S[K]> };
  };
}
function oneOf<const T extends readonly string[]>(...choices: T): Reader<T[number]> {
  return value => typeof value === "string" && choices.includes(value) ? value : invalid();
}
function nullable<T>(read: Reader<T>): Reader<T | null> { return value => value === null ? null : read(value); }
function array<T>(read: Reader<T>, max: number): Reader<T[]> {
  return value => Array.isArray(value) && value.length <= max ? value.map(read) : invalid();
}
const bool: Reader<boolean> = value => typeof value === "boolean" ? value : invalid();
const integer: Reader<number> = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
const positive: Reader<number> = value => integer(value) > 0 ? value as number : invalid();
const decimal: Reader<number> = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : invalid();
const text: Reader<string> = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : invalid();
const traceId: Reader<string> = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) ? value : invalid();
const cursor: Reader<string> = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,4096}$/u.test(value) ? value : invalid();
const nullValue: Reader<null> = value => value === null ? null : invalid();
const coverage = oneOf("observed", "partial", "unavailable");
const quantityShape = shape({ value: nullable(integer), knownMinimum: nullable(integer), coverage, overflow: bool });
export type TelemetryQuantity = ReturnType<typeof quantityShape>;
function quantity(value: unknown): TelemetryQuantity {
  const q = quantityShape(value);
  if (q.coverage === "observed" ? q.value === null || q.value !== q.knownMinimum || q.overflow
    : q.value !== null || (q.coverage === "unavailable" ? q.knownMinimum !== null || q.overflow : q.knownMinimum === null)) invalid();
  return q;
}
export const usageLabels = {
  normalizedInputTokens: "归一化输入 Tokens", outputTokens: "输出 Tokens", normalizedTotalTokens: "归一化总 Tokens",
  inputTokens: "原始输入 Tokens", reportedTotalTokens: "提供方原始总 Tokens", cacheReadTokens: "缓存读取 Tokens",
  cacheWriteTokens: "缓存写入 Tokens", reasoningTokens: "推理 Tokens（不额外相加）", reportedCostMicrounits: "提供方上报 microunits（未计价）",
} as const;
const usage = shape({ eventCount: integer, inputTokens: quantity, outputTokens: quantity, normalizedInputTokens: quantity,
  normalizedTotalTokens: quantity, reportedTotalTokens: quantity, cacheReadTokens: quantity, cacheWriteTokens: quantity,
  reasoningTokens: quantity, reportedCostMicrounits: value => ({ ...quantity(value), ...shape({ provenance: oneOf("reported"), currency: nullValue })(value) }) });
export type TelemetryUsage = ReturnType<typeof usage>;
const model = shape({ providerAttemptCount: integer, startedFallbackCount: integer, missingUsageAttemptCount: integer,
  uncorrelatedUsageEventCount: integer, identityCoverage: coverage, countsCoverage: coverage });
const summary = shape({ coverage: oneOf("observed", "partial", "unavailable", "pending"), eventCount: integer, scannedEventCount: integer,
  eventScanLimit: positive, truncated: bool, pendingRunCount: integer, unavailableRunCount: integer, partialRunCount: integer,
  gapRunCount: integer, unsupportedContractEventCount: integer, contractVersions: array(positive, 32), gapReasons: array(text, 32),
  diagnosticsTruncated: bool, delivery: oneOf("unavailable") });
const totalsSchema = { publicRunCount: integer, physicalStreamCount: integer, usage, model, summary };
const totals = shape(totalsSchema);
export type TelemetryTotals = ReturnType<typeof totals>;
export interface TelemetryWindow { from: number; to: number; agentId?: string }
export const RUN_LIMIT = 20, STAGE_LIMIT = 50, MAX_WINDOW_MS = 366 * 86400000;
export function readWindow(value: unknown): TelemetryWindow {
  const r = record(value), from = integer(r.from), to = integer(r.to);
  if (from >= to || to - from > MAX_WINDOW_MS) invalid();
  return { from, to, ...(r.agentId === undefined ? {} : { agentId: text(r.agentId) }) };
}
export function defaultWindow(): TelemetryWindow { const to = Date.now(); return { from: Math.max(0, to - 7 * 86400000), to }; }
export function utcInput(value: number): string { return new Date(value).toISOString().slice(0, -1); }
export function windowFromInputs(from: string, to: string, agentId: string): TelemetryWindow {
  const parse = (value: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/u.test(value) ? Date.parse(value + "Z") : NaN;
  return readWindow({ from: parse(from), to: parse(to), ...(agentId ? { agentId } : {}) });
}
export function sameWindow(a: TelemetryWindow, b: TelemetryWindow): boolean { return a.from === b.from && a.to === b.to && a.agentId === b.agentId; }
export function windowQuery(window: TelemetryWindow): string {
  const p = new URLSearchParams({ from: String(window.from), to: String(window.to) });
  if (window.agentId) p.set("agentId", window.agentId);
  return p.toString();
}
const overview = shape({ ...totalsSchema, window: readWindow, agents: array(shape({ ...totalsSchema, agentId: nullable(text) }), 100),
  agentGroupLimit: positive, agentGroupsTruncated: bool });
export type TelemetryOverview = ReturnType<typeof overview>;
const run = shape({ traceId, runtimeIdentity: text, publicRunId: text, agentId: nullable(text), registeredAgentId: nullable(text),
  agentRevision: nullable(integer), installationId: nullable(text), taskId: nullable(text), attemptId: nullable(text), correlationId: nullable(text), modelId: nullable(text),
  source: oneOf("coding", "conversation", "chat", "intake", "routine", "analysis", "agent_assistant", "unknown"), startedAt: integer, updatedAt: integer,
  status: text, sequence: integer, latestSequence: integer, coverage: oneOf("pending", "retained", "partial", "unavailable"), gap: nullable(text) });
export type TelemetryRun = ReturnType<typeof run>;
const runs = shape({ window: readWindow, items: array(run, 100), publicRunCount: integer, limit: positive, offset: integer, nextOffset: nullable(integer) });
export type TelemetryRunsPage = ReturnType<typeof runs>;
const fact = shape({ availability: oneOf("observed", "partial", "unknown"), inputTokens: nullable(integer), outputTokens: nullable(integer),
  normalizedInputTokens: nullable(integer), normalizedTotalTokens: nullable(integer), reportedTotalTokens: nullable(integer), minimumTotalTokens: nullable(integer),
  cacheReadTokens: nullable(integer), cacheWriteTokens: nullable(integer), reasoningTokens: nullable(integer), reportedCostMicrounits: nullable(integer),
  cacheSemantics: oneOf("subset_of_input", "separate_from_input", "unknown"), cacheStatus: oneOf("observed", "unavailable"), currency: nullValue, costProvenance: oneOf("reported") });
const durationShape = shape({ valueMs: nullable(decimal), evidence: oneOf("reported_duration", "reported_elapsed", "requested_to_terminal", "unavailable"), fromSequence: nullable(positive) });
function duration(value: unknown) {
  const d = durationShape(value);
  if (d.evidence === "unavailable" ? d.valueMs !== null || d.fromSequence !== null
    : d.valueMs === null || (d.evidence === "requested_to_terminal" ? d.fromSequence === null : d.fromSequence !== null)) invalid();
  return d;
}
const attempt = shape({ evidence: oneOf("receipt", "started"), sequence: positive, providerAttempt: nullable(integer), identityCoverage: oneOf("observed", "partial") });
const baseStage = shape({ runtimeIdentity: text, rawRunId: text, sequence: positive, occurredAt: integer, kind: text, contractVersion: positive, unsupportedContract: bool });
const modelStage = shape({ category: oneOf("model"), requestId: nullable(text), providerId: nullable(text), modelBinding: nullable(text), upstreamModel: nullable(text), apiFormat: nullable(text),
  attempt: nullable(attempt), status: nullable(text), statusCode: nullable(integer), providerCode: nullable(text), errorCode: nullable(text), usage: nullable(fact), duration });
const toolStage = shape({ category: oneOf("tool"), requestId: nullable(text), toolId: nullable(text), status: nullable(text), errorCode: nullable(text), duration });
function stage(value: unknown) {
  const r = record(value), base = baseStage(value);
  switch (r.category) {
    case "model": return { ...base, ...modelStage(value) };
    case "tool": return { ...base, ...toolStage(value) };
    case "run": return { ...base, ...shape({ category: oneOf("run"), status: nullable(text) })(value) };
    case "other": return { ...base, category: "other" as const };
    default: return invalid();
  }
}
export type TelemetryStage = ReturnType<typeof stage>;
const deliveryEvidence = oneOf("latest_snapshot", "durable_event", "immutable_link");
// Fixed diagnostic codes only: a producer's free text must never be rendered as an error.
const fixedCode: Reader<string> = value => typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(value) ? value : invalid();
const deliveryRecord = shape({ source: oneOf("outbound", "message_effects", "coding", "announcement", "routine"), evidence: deliveryEvidence,
  id: text, kind: text, state: nullable(text), occurredAt: nullable(integer), timestampBasis: oneOf("producer_reported", "host_recorded"),
  sequence: nullable(integer), attemptCount: nullable(integer), providerSequence: nullable(integer), receipt: nullable(text),
  receiptKind: nullable(oneOf("provider_id", "host_generated", "tracking_id")), errorCode: nullable(fixedCode),
  taskId: nullable(text), attemptId: nullable(text), announcementId: nullable(text), targetId: nullable(text),
  jobId: nullable(text), jobAttempt: nullable(integer), allocationId: nullable(text), agentId: nullable(text), agentRevision: nullable(integer) });
export type TelemetryDeliveryRecord = ReturnType<typeof deliveryRecord>;
/** Association is reported per evidence source: one scalar let an ambiguous conversation
 * borrow announcement records, and let a bare linkage read as retained coverage. */
export const DELIVERY_SCOPES = ["conversation", "coding", "routine", "announcement"] as const;
export type DeliveryScope = typeof DELIVERY_SCOPES[number];
export const deliveryScopeOf = (source: TelemetryDeliveryRecord["source"]): DeliveryScope =>
  source === "coding" || source === "routine" || source === "announcement" ? source : "conversation";
const deliveryAssociation = shape({
  conversation: oneOf("run", "host_correlation", "completion_request", "ambiguous", "unavailable"),
  coding: oneOf("task_attempt", "ambiguous", "unavailable"),
  routine: oneOf("routine_execution", "ambiguous", "unavailable"),
  announcement: oneOf("announcement", "ambiguous", "unavailable"),
});
const deliveryShape = shape({ coverage: oneOf("partial", "unavailable"), association: deliveryAssociation,
  evidence: array(deliveryEvidence, 3), records: array(deliveryRecord, 200), truncated: bool, notes: array(text, 32) });
function delivery(value: unknown) {
  const result = deliveryShape(value);
  if (result.coverage === "unavailable" ? result.records.length > 0 : !result.records.length) invalid();
  if (result.records.some(row => !result.evidence.includes(row.evidence) || (row.receipt === null) !== (row.receiptKind === null))) invalid();
  // A record may only exist under a source that reports a concrete linkage for it; an
  // ambiguous or unavailable source never carries records.
  if (result.records.some(row => ["ambiguous", "unavailable"].includes(result.association[deliveryScopeOf(row.source)]))) invalid();
  return result;
}
export type TelemetryDelivery = ReturnType<typeof delivery>;
const detail = shape({ ...totalsSchema, run, stages: array(stage, 200), nextCursor: nullable(cursor), delivery });
export type TelemetryDetail = ReturnType<typeof detail>;
export type TelemetryResponse<T> = { availability: "available"; data: T } | { availability: "unavailable"; data: null };
function response<T>(value: unknown, read: Reader<T>): TelemetryResponse<T> {
  const r = record(value);
  if (r.schemaVersion !== "voxloom.telemetry.v1") invalid();
  if (r.availability === "unavailable" && r.reason === "not_collected" && r.data === null) return { availability: "unavailable", data: null };
  if (r.availability !== "available") invalid();
  return { availability: "available", data: read(r.data) };
}
export function readOverview(value: unknown, window: TelemetryWindow) {
  return response(value, value => {
    const o = overview(value);
    if (!sameWindow(o.window, window) || new Set(o.agents.map(a => a.agentId)).size !== o.agents.length || o.agents.length > o.agentGroupLimit
      || (window.agentId && o.agents.some(a => a.agentId !== window.agentId))) invalid();
    return o;
  });
}
export function readRuns(value: unknown, window: TelemetryWindow, offset: number) {
  return response(value, value => {
    const p = runs(value);
    if (!sameWindow(p.window, window) || p.limit !== RUN_LIMIT || p.offset !== offset || p.items.length > RUN_LIMIT
      || p.items.some(r => r.startedAt < window.from || r.startedAt >= window.to || (window.agentId && r.agentId !== window.agentId))
      || new Set(p.items.map(r => r.traceId)).size !== p.items.length
      || (p.nextOffset !== null && (!p.items.length || p.nextOffset !== offset + p.items.length || p.nextOffset >= p.publicRunCount))) invalid();
    return p;
  });
}
// SQLite BINARY ordering is Unicode code-point ordering, not locale ordering.
function compareRaw(a: string, b: string): number {
  const left = Array.from(a), right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const delta = left[i]!.codePointAt(0)! - right[i]!.codePointAt(0)!;
    if (delta) return delta;
  }
  return left.length - right.length;
}
export function compareStages(a: TelemetryStage, b: TelemetryStage): number {
  return a.occurredAt - b.occurredAt || compareRaw(a.rawRunId, b.rawRunId) || a.sequence - b.sequence;
}
export function readDetail(value: unknown, selected: TelemetryRun, after?: string) {
  return response(value, value => {
    const d = detail(value);
    if (d.run.traceId !== selected.traceId || d.run.runtimeIdentity !== selected.runtimeIdentity || d.run.publicRunId !== selected.publicRunId || d.run.agentId !== selected.agentId
      || d.stages.length > STAGE_LIMIT || d.nextCursor === after || (d.nextCursor !== null && !d.stages.length)
      || d.stages.some((s, i) => s.runtimeIdentity !== d.run.runtimeIdentity || (i > 0 && compareStages(d.stages[i - 1]!, s) >= 0))
      || new Set(d.stages.map(s => JSON.stringify([s.runtimeIdentity, s.rawRunId, s.sequence]))).size !== d.stages.length) invalid();
    return d;
  });
}
export function readAgentNames(value: unknown): Map<string, string> {
  const entries = array(value => { const r = record(value); return [text(r.agentId), r.displayName === undefined ? text(r.agentId) : text(r.displayName)] as const; }, 10000)(value);
  return new Map(entries);
}
export function formatQuantity(q: TelemetryQuantity): string {
  if (q.coverage === "observed" && q.value !== null) return String(q.value);
  if (q.knownMinimum !== null) return `至少 ${q.knownMinimum}（部分${q.overflow ? "，溢出下界" : ""}）`;
  return "不可用";
}
export function time(value: number): string { const d = new Date(value); return Number.isFinite(d.getTime()) ? d.toISOString() : "不可用"; }
