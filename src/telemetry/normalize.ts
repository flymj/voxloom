export interface UsageFact {
  availability: "observed" | "partial" | "unknown";
  inputTokens: number | null;
  outputTokens: number | null;
  reportedTotalTokens: number | null;
  normalizedInputTokens: number | null;
  normalizedTotalTokens: number | null;
  minimumTotalTokens: number | null;
  cacheStatus: "observed" | "unavailable";
  cacheSemantics: "subset_of_input" | "separate_from_input" | "unknown";
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheHitRatio: number | null;
  reasoningTokens: number | null;
  reportedCostMicrounits: number | null;
  currency: null;
}
export interface TelemetryEvent {
  rawRunId: string;
  sequence: number;
  sourceCursor: number | null;
  projectionPosition: number | null;
  contractVersion: number;
  kind: string;
  /** Unix milliseconds, rounded from Runtime's Unix-second occurred_at. */
  occurredAt: number;
  unsupportedContract: boolean;
  data: Record<string, string | number | boolean>;
}
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const integer = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const unixMilliseconds = (seconds: unknown): number | null => typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? integer(Math.round(seconds * 1000)) : null;
function sum(...values: Array<number | null>): number | null {
  if (values.some(value => value === null)) return null;
  const total = values.reduce<number>((result, value) => result + value!, 0);
  return Number.isSafeInteger(total) ? total : null;
}
function bigintSum(values: Array<number | null>): bigint | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length ? known.reduce((total, value) => total + BigInt(value), 0n) : null;
}
export interface UsageMinimumInput {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheSemantics: UsageFact["cacheSemantics"];
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}
/** The single conservative cache-minimum arithmetic shared by normalizeUsage and the
 * query-side accumulator. For separate_from_input, known cache tokens remain a lower
 * bound even when input_tokens is missing; unknown components never impute zero and a
 * missing input alone never discards the cache evidence. */
export function usageMinimums(fact: UsageMinimumInput): { minimumInput: bigint | null; minimumTotal: bigint | null } {
  const minimumInput = fact.cacheSemantics === "separate_from_input"
    ? bigintSum([fact.inputTokens, fact.cacheReadTokens, fact.cacheWriteTokens])
    : fact.inputTokens === null ? null : BigInt(fact.inputTokens);
  const minimumTotal = minimumInput === null && fact.outputTokens === null ? null : (minimumInput ?? 0n) + BigInt(fact.outputTokens ?? 0);
  return { minimumInput, minimumTotal };
}
/** Number projection of a bigint minimum with the same overflow semantics as sum():
 * anything outside the safe-integer range stays an explicit null, never a rounded value. */
export function safeIntegerOrNull(value: bigint | null): number | null {
  if (value === null) return null;
  return value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER) ? null : Number(value);
}
export function normalizeUsage(value: unknown): UsageFact {
  const data = record(value);
  const empty: UsageFact = { availability: "unknown", inputTokens: null, outputTokens: null, reportedTotalTokens: null,
    normalizedInputTokens: null, normalizedTotalTokens: null, minimumTotalTokens: null, cacheStatus: "unavailable", cacheSemantics: "unknown",
    cacheReadTokens: null, cacheWriteTokens: null, cacheHitRatio: null, reasoningTokens: null, reportedCostMicrounits: null, currency: null };
  if (data.status !== "observed") return empty;
  const inputTokens = integer(data.input_tokens), outputTokens = integer(data.output_tokens);
  const cacheSemantics = data.cache_semantics === "subset_of_input" || data.cache_semantics === "separate_from_input" ? data.cache_semantics : "unknown";
  const cacheReadTokens = data.cache_status === "observed" ? integer(data.cache_read_tokens ?? data.cached_tokens) : null;
  const cacheWriteTokens = data.cache_status === "observed" ? integer(data.cache_write_tokens) : null;
  const cacheStatus = cacheReadTokens !== null && cacheWriteTokens !== null ? "observed" : "unavailable";
  const normalizedInputTokens = cacheSemantics === "subset_of_input" ? inputTokens : cacheSemantics === "separate_from_input" ? sum(inputTokens, cacheReadTokens, cacheWriteTokens) : null;
  const normalizedTotalTokens = sum(normalizedInputTokens, outputTokens);
  const minimumTotalTokens = safeIntegerOrNull(usageMinimums({ inputTokens, outputTokens, cacheSemantics, cacheReadTokens, cacheWriteTokens }).minimumTotal);
  const cacheHitRatio = cacheStatus === "observed" && normalizedInputTokens !== null && normalizedInputTokens > 0 && cacheReadTokens! <= normalizedInputTokens ? cacheReadTokens! / normalizedInputTokens : null;
  return { availability: normalizedTotalTokens !== null ? "observed" : inputTokens !== null || outputTokens !== null ? "partial" : "unknown",
    inputTokens, outputTokens, reportedTotalTokens: integer(data.total_tokens), normalizedInputTokens, normalizedTotalTokens, minimumTotalTokens,
    cacheStatus, cacheSemantics, cacheReadTokens, cacheWriteTokens, cacheHitRatio, reasoningTokens: integer(data.reasoning_tokens),
    reportedCostMicrounits: integer(data.cost_microunits), currency: null };
}

// receipt_id is a request-content hash, not a correlation ID. Like content
// digests and artifact handles, it must never enter the projection or its hash.
const textKeys = ["run_id", "parent_run_id", "child_run_id", "request_id", "tool_call_id", "tool_id", "call_id", "provider_id", "model_binding", "upstream_model", "base_url_host", "retry_decision", "api_format", "endpoint_kind", "purpose", "name", "status", "reason", "code", "phase", "cache_status", "cache_semantics",
  "scene", "reason_code", "limit_name", "gate_authority", "outcome", "rejection_class", "algorithm", "domain", "profile_id", "requested_mode", "interaction_mode", "execution_mode", "access_mode", "approval_mode", "source", "event", "feedback_kind", "tier", "prompt_tier", "output_id", "lane_reason"];
const numericKeys = ["provider_attempt", "attempt", "input_tokens", "output_tokens", "total_tokens", "context_input_tokens", "context_window_tokens", "cache_denominator_tokens", "cached_tokens", "cache_read_tokens", "cache_write_tokens", "cost_microunits", "reasoning_tokens", "tool_count", "http_status", "status_code",
  "backoff_ms", "turn", "continuation", "cap", "repetition", "grace_turns", "synthesis_turn", "previous_max_turns", "max_turns", "restored_turn", "verification_reserve_turns", "tool_exposure_count", "conversation_memory_bytes", "input_sequence", "transcript_revision"];
const metadataKinds = new Set([
  "model.request.receipt", "model.request.started", "model.request.attempt.failed", "model.request.attempt.completed", "model.usage", "model.stop", "model.error",
  "tool.requested", "tool.policy_decided", "tool.waiting_approval", "tool.queued_resource", "tool.started", "tool.progress", "tool.completed", "tool.failed", "tool.cancelled",
  "run.started", "run.completed", "run.failed", "run.cancelled", "run.suspended",
  // Harness intervention kinds: only identifier-shaped reason fields and counters pass; free text (final_answer, message, next_step) never does.
  "model.retry", "model.requested", "model.thinking_selected", "run.output.discarded", "run.output.progress", "phase.changed", "harness.no_progress", "harness.evidence_grace.armed",
  "harness.evidence_grace.disarmed", "harness.stop_hook.continued", "completion.rejected", "completion.candidate", "run.partial", "run.input.accepted", "budget.auto_extended", "harness.auto_thinking",
  // Concurrency diagnostics: queue reason and the ids of the Runs queued behind (identifiers only).
  "run_queued",
]);
// Required identifier fields per allowlisted concurrency kind; an absent one is reported in data.missing.
const requiredFields: Readonly<Record<string, readonly string[]>> = { run_queued: ["reason"] };
const eventId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);

export function sanitizeRuntimeEvent(value: unknown): TelemetryEvent {
  const envelope = record(value);
  const sequence = integer(envelope.sequence), occurredAt = unixMilliseconds(envelope.occurred_at), contractVersion = integer(envelope.contract_version);
  if (!eventId(envelope.run_id) || sequence === null || sequence === 0 || occurredAt === null || contractVersion === null || contractVersion === 0 || !eventId(envelope.type) || envelope.type.length > 128) throw new Error("Invalid Runtime telemetry envelope");
  const unsupportedContract = contractVersion > 2;
  const data: TelemetryEvent["data"] = {};
  if (!unsupportedContract && metadataKinds.has(envelope.type)) {
    const source = record(envelope.data);
    for (const key of textKeys) {
      const item = source[key];
      // Identifiers and state labels, never free-form messages, URLs or bodies.
      if (typeof item === "string" && /^[\p{L}\p{N}_.:/-]{1,512}$/u.test(item) && !/^https?:\/\//iu.test(item)) data[key] = item;
    }
    if (envelope.type === "run.started") {
      // Boolean guard switches only: the names of the enabled guards, never values.
      const guards = record(source.text_guards);
      const enabled = Object.entries(guards).filter(([key, flag]) => flag === true && /^[a-z_]{1,64}$/u.test(key)).map(([key]) => key).sort();
      if (Object.keys(guards).length > 0) data.text_guards = enabled.join(",");
    }
    for (const key of ["error_code", "provider_code"]) {
      const item = source[key];
      if (typeof item === "string" && /^[a-z0-9][a-z0-9_.-]{0,127}$/iu.test(item)) data[key] = item;
    }
    for (const key of numericKeys) { const item = integer(source[key]); if (item !== null) data[key] = item; }
    // This producer's numeric status is authoritative, and must not collide
    // with the string status labels used by usage and completed attempts.
    if (envelope.type === "model.request.attempt.failed") {
      const status = integer(source.status);
      if (status !== null) data.status_code = status;
    }
    for (const key of ["elapsed_ms", "duration_ms"]) if (typeof source[key] === "number" && Number.isFinite(source[key]) && source[key] >= 0) data[key] = source[key];
    if (envelope.type === "model.request.attempt.failed" || envelope.type === "model.error") {
      // Transport diagnostics: scalars only (hop/name/code labels, timings, counters); never message text or headers.
      const cause = record(source.transport_cause), timing = record(source.stream_timing);
      for (const [key, from] of [["transport_hop", "hop"], ["transport_name", "name"], ["transport_code", "code"]] as const) {
        const item = cause[from];
        if (typeof item === "string" && /^[A-Za-z0-9_.:-]{1,64}$/u.test(item)) data[key] = item;
      }
      if (typeof cause.local_idle_timeout === "boolean") data.local_idle_timeout = cause.local_idle_timeout;
      for (const key of ["elapsed_ms", "since_last_chunk_ms", "bytes", "chunks"]) {
        const item = integer(cause[key] ?? timing[key]);
        if (item !== null) data[key] = item;
      }
    }
    if (envelope.type === "run_queued" && Array.isArray(source.queued_behind)) {
      data.queued_behind_count = source.queued_behind.filter(eventId).length;
    }
    const required = requiredFields[envelope.type];
    if (required !== undefined) {
      const missing = required.filter((key) => data[key] === undefined);
      if (missing.length > 0) data.missing = missing.join(",");
    }
    for (const key of ["retryable", "cancelled"]) if (typeof source[key] === "boolean") data[key] = source[key];
  }
  return { rawRunId: envelope.run_id, sequence, sourceCursor: integer(envelope.cursor), projectionPosition: integer(envelope.projection_position), contractVersion,
    kind: envelope.type, occurredAt, unsupportedContract, data };
}
