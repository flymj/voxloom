/**
 * Step trace of one Agent run: what the host, the executor and the Runtime did, in order.
 *
 * This is a debugging record, not telemetry. `src/telemetry` keeps metadata only (identifiers, counters, codes) so it
 * can be aggregated safely; a trace keeps the content a person needs to see why a run stopped: the model's text, the
 * tool calls with their arguments, tool results and error messages. Everything is bounded and passes the secret
 * masks below before it is stored, and a trace is only ever read by the owner of the task it belongs to.
 */
import { z } from "zod";

export type TraceLevel = "info" | "warn" | "error";
/** Who observed the step: the trusted parent, the executor process, or the Runtime's own run stream. */
export type TraceOrigin = "host" | "executor" | "runtime";
export type TraceJson = null | boolean | number | string | TraceJson[] | { [key: string]: TraceJson };
/** What a producer supplies. The store assigns `seq`. */
export interface TraceStepInput {
  /** Unix milliseconds. */
  at: number;
  origin: TraceOrigin;
  /** Stable machine name, e.g. `run.failed`, `tool.completed`, `task.finished`. */
  kind: string;
  level: TraceLevel;
  /** One short human line. */
  title: string;
  detail?: Record<string, TraceJson> | undefined;
  /** The Runtime run-stream sequence the step was projected from (runtime origin only). */
  runtimeSequence?: number | undefined;
}
export interface TraceStep extends TraceStepInput { seq: number }

export const TRACE_LIMITS = Object.freeze({
  /** Characters kept of one string value. */
  stringChars: 4_000,
  titleChars: 300,
  depth: 6,
  /** Items kept of one array, keys kept of one object. */
  items: 40,
  /** Serialized bytes of one step's detail. */
  detailBytes: 16 * 1024,
  /** Steps in one executor -> parent batch. */
  batchSteps: 32,
});

const KIND = /^[a-z][a-z0-9_.]{0,95}$/;
const SECRET_KEY = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|authorization|proxy-authorization|cookie|set-cookie|token)$/i;
/** `[literal, label]` pairs replaced before the pattern masks, longest literal first (host paths, known secrets). */
export type TraceMasks = ReadonlyArray<readonly [string, string]>;

/** Pattern masks for credentials that commonly appear in provider errors, URLs and tool output. Not a guarantee. */
export function maskSecrets(text: string, masks: TraceMasks = []): string {
  let out = text;
  for (const [literal, label] of masks) if (literal.length >= 4) out = out.split(literal).join(label);
  return out
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [masked]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[masked-jwt]")
    .replace(/\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}/g, "[masked-key]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|authorization|token)["']?\s*[:=]\s*["']?)(?!\[masked)([^\s"',;&]{6,})/gi, "$1[masked]");
}

function boundString(value: string, max: number, masks: TraceMasks): string {
  const clean = maskSecrets(value.toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, ""), masks);
  const chars = Array.from(clean);
  return chars.length <= max ? clean : `${chars.slice(0, max).join("")}…[+${chars.length - max} chars]`;
}
function boundValue(value: unknown, depth: number, stringMax: number, masks: TraceMasks): TraceJson | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return boundString(value, stringMax, masks);
  if (typeof value !== "object") return undefined;
  if (depth >= TRACE_LIMITS.depth) return "[…]";
  if (Array.isArray(value)) {
    const items = value.slice(0, TRACE_LIMITS.items).map(item => boundValue(item, depth + 1, stringMax, masks) ?? null);
    if (value.length > TRACE_LIMITS.items) items.push(`…[+${value.length - TRACE_LIMITS.items} items]`);
    return items;
  }
  if (value instanceof Error) return boundString(`${value.name}: ${value.message}`, stringMax, masks);
  const out: { [key: string]: TraceJson } = {};
  let kept = 0, dropped = 0;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__") continue;
    if (kept >= TRACE_LIMITS.items) { dropped += 1; continue; }
    const name = boundString(key, 128, []);
    if (SECRET_KEY.test(key) && item !== null && item !== undefined && item !== "") { out[name] = "[masked]"; kept += 1; continue; }
    const bounded = boundValue(item, depth + 1, stringMax, masks);
    if (bounded === undefined) continue;
    out[name] = bounded; kept += 1;
  }
  if (dropped > 0) out["…"] = `+${dropped} keys`;
  return out;
}

/**
 * A plain, bounded, masked JSON copy of `detail`. Never throws: anything that cannot be represented is dropped, and a
 * detail that is still too large after shrinking its strings is replaced by a `truncated` marker.
 */
export function boundTraceDetail(detail: unknown, masks: TraceMasks = []): Record<string, TraceJson> | undefined {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return undefined;
  try {
    for (const stringMax of [TRACE_LIMITS.stringChars, 1_000, 200]) {
      const bounded = boundValue(detail, 0, stringMax, masks) as Record<string, TraceJson>;
      if (Object.keys(bounded).length === 0) return undefined;
      if (Buffer.byteLength(JSON.stringify(bounded), "utf8") <= TRACE_LIMITS.detailBytes) return bounded;
    }
  } catch { /* fall through to the marker */ }
  return { truncated: true };
}
export function boundTraceTitle(title: string, masks: TraceMasks = []): string {
  const line = boundString(title, TRACE_LIMITS.titleChars, masks).replace(/\s+/gu, " ").trim();
  return line === "" ? "(untitled)" : line;
}
/** Normalizes any producer's step into what the store keeps. Returns null for a step that cannot be kept. */
export function boundTraceStep(step: TraceStepInput, masks: TraceMasks = []): TraceStepInput | null {
  if (typeof step.kind !== "string" || !KIND.test(step.kind)) return null;
  const at = typeof step.at === "number" && Number.isFinite(step.at) && step.at >= 0 ? Math.round(step.at) : Date.now();
  const detail = boundTraceDetail(step.detail, masks);
  return {
    at, origin: step.origin === "executor" || step.origin === "runtime" ? step.origin : "host", kind: step.kind,
    level: step.level === "warn" || step.level === "error" ? step.level : "info", title: boundTraceTitle(String(step.title ?? ""), masks),
    ...(detail === undefined ? {} : { detail }),
    ...(typeof step.runtimeSequence === "number" && Number.isSafeInteger(step.runtimeSequence) && step.runtimeSequence > 0 ? { runtimeSequence: step.runtimeSequence } : {}),
  };
}

function plainJson(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || depth > TRACE_LIMITS.depth + 1) return false;
  if (Array.isArray(value)) return value.every(item => plainJson(item, depth + 1));
  return Object.getPrototypeOf(value) === Object.prototype
    && Object.entries(value as object).every(([key, item]) => key !== "__proto__" && plainJson(item, depth + 1));
}
const detailSchema = z.custom<Record<string, TraceJson>>(value => value !== null && typeof value === "object" && !Array.isArray(value)
  && plainJson(value) && Buffer.byteLength(JSON.stringify(value), "utf8") <= 2 * TRACE_LIMITS.detailBytes);
/**
 * One step as the executor sends it over the link. The executor is the untrusted side: the shape is strict, the origin
 * can never be `host`, and the parent bounds and masks every step again before storing it.
 */
export const traceWireStepSchema = z.object({
  at: z.number().finite().nonnegative(),
  origin: z.enum(["executor", "runtime"]),
  kind: z.string().regex(KIND),
  level: z.enum(["info", "warn", "error"]),
  title: z.string().min(1).max(4 * TRACE_LIMITS.titleChars),
  detail: detailSchema.optional(),
  runtimeSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
export type TraceWireStep = z.infer<typeof traceWireStepSchema>;

/** A stored step as readers (HTTP, CLI) return it. */
export const traceStepSchema = z.object({
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  origin: z.enum(["host", "executor", "runtime"]),
  kind: z.string().regex(KIND),
  level: z.enum(["info", "warn", "error"]),
  title: z.string().min(1).max(TRACE_LIMITS.titleChars + 32),
  detail: detailSchema.optional(),
  runtimeSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict() satisfies z.ZodType<TraceStep>;

// ------------------------------------------------------------------ Runtime run stream -> steps

/** High-volume or bookkeeping events that say nothing a reader needs; text deltas are coalesced instead. */
const DROPPED = new Set([
  "harness.snapshot.saved", "run.output.started", "run.output.delta", "run.output.accepted", "run.output.discarded", "run.output.control",
  "model.request.started", "model.request.receipt", "model.tool.request.started", "model.tool.arguments.delta", "model.provider.continuation",
]);
/** A run that waits for a person may go on for days, so `run.suspended` closes no account. */
const ENDED = new Set(["run.completed", "run.partial", "run.cancelled", "run.failed"]);
const NOISE_KEY = /(?:^|_)digest$|_handles?$|^attestation|^checkpoint_id$|^transition$/;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const label = (value: unknown, fallback = ""): string => typeof value === "string" && value !== "" ? value : typeof value === "number" ? String(value) : fallback;
/** Payload without digests, handles and empty values. */
function tidy(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (NOISE_KEY.test(key) || value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) continue;
    out[key] = value;
  }
  return out;
}
function parsedArguments(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}
const RUN_STARTED_SCALARS = ["profile_id", "requested_mode", "interaction_mode", "domain", "execution_mode", "access_mode", "approval_mode"] as const;
/** Safe profile facts only: identifiers, counters and boolean guards; never tokens, prompt bodies or instruction text. */
function runStartedDetail(data: Record<string, unknown>): Record<string, unknown> {
  const detail: Record<string, unknown> = { model: data.model_binding, harness: record(data.harness).id, algorithm: data.algorithm };
  for (const key of RUN_STARTED_SCALARS) if (typeof data[key] === "string" && data[key] !== "") detail[key] = data[key];
  for (const key of ["tool_exposure_count", "conversation_memory_bytes"]) if (typeof data[key] === "number" && Number.isFinite(data[key])) detail[key] = data[key];
  const guards = data.text_guards;
  if (guards !== null && typeof guards === "object" && !Array.isArray(guards)) {
    const flags: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(guards)) if (typeof value === "boolean" && /^[a-z_]{1,64}$/u.test(key)) flags[key] = value;
    detail.text_guards = flags;
  }
  return detail;
}
const RESPONSE_HEADER_ALLOW = /^(?:content-type|request-id|x-request-id|retry-after|cf-ray|anthropic-ratelimit-[a-z0-9-]{1,48})$/u;
const SAFE_LABEL = /^[A-Za-z0-9_.:-]{1,64}$/u;
/** Model failure diagnostics: keep the transport facts and drop everything else (no raw upstream bodies, no auth headers). */
function modelFailureDetail(data: Record<string, unknown>): Record<string, unknown> {
  const detail = tidy(data);
  // A URL's query string can carry a credential: keep scheme, host and path only.
  for (const [key, value] of Object.entries(detail)) if (typeof value === "string") detail[key] = value.replace(/(https?:\/\/[^\s?#"']*)[?#][^\s"']*/giu, "$1?[masked]");
  const cause = record(data.transport_cause);
  if (Object.keys(cause).length > 0) {
    const kept: Record<string, unknown> = {};
    for (const key of ["hop", "name", "code"]) if (typeof cause[key] === "string" && SAFE_LABEL.test(cause[key] as string)) kept[key] = cause[key];
    if (typeof cause.local_idle_timeout === "boolean") kept.local_idle_timeout = cause.local_idle_timeout;
    for (const key of ["elapsed_ms", "since_last_chunk_ms", "bytes", "chunks"]) if (typeof cause[key] === "number" && Number.isFinite(cause[key])) kept[key] = cause[key];
    detail.transport_cause = kept;
  } else delete detail.transport_cause;
  if (data.upstream_error !== undefined) {
    const upstream = record(data.upstream_error);
    const kept: Record<string, unknown> = {};
    if (typeof upstream.type === "string") kept.type = upstream.type.slice(0, 128);
    if (typeof upstream.message === "string") kept.message = upstream.message.slice(0, 500).replace(/(https?:\/\/[^\s?#"']*)[?#][^\s"']*/giu, "$1?[masked]");
    if (Object.keys(kept).length > 0) detail.upstream_error = kept; else delete detail.upstream_error;
  }
  if (data.response_headers !== undefined) {
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record(data.response_headers))) {
      const name = key.toLowerCase();
      if (RESPONSE_HEADER_ALLOW.test(name) && typeof value === "string") kept[name] = value.slice(0, 200);
    }
    if (Object.keys(kept).length > 0) detail.response_headers = kept; else delete detail.response_headers;
  }
  return detail;
}
export function seconds(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1)} 秒` : s < 60 ? `${Math.round(s)} 秒` : `${Math.floor(s / 60)} 分 ${Math.round(s) % 60} 秒`;
}
const took = (ms: unknown, brackets = false): string =>
  typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 ? "" : brackets ? `（${seconds(ms)}）` : `，${seconds(ms)}`;
/** What a call works on, in one line: the command, file, query or address. Secrets are masked with the rest of the title. */
function subjectOf(value: unknown): string {
  const args = record(parsedArguments(value));
  const found = Array.isArray(args.argv) ? args.argv.map(String).join(" ") : ["command", "path", "file_path", "pattern", "query", "url", "skill_id", "name"]
    .map(key => args[key]).find((item): item is string => typeof item === "string" && item.trim() !== "") ?? "";
  const line = Array.from(maskSecrets(found).replace(/\s+/gu, " ").trim());
  return line.length <= 80 ? line.join("") : `${line.slice(0, 79).join("")}…`;
}
function describe(type: string, data: Record<string, unknown>, subject = ""): { level: TraceLevel; title: string; detail: Record<string, unknown> } {
  const detail = tidy(data);
  const tool = label(data.projected_tool_name, label(data.tool_id, label(data.name, "?")));
  const about = subject === "" ? "" : `：${subject}`;
  switch (type) {
    case "run.started": return { level: "info", title: `运行开始（模型 ${label(data.model_binding, "?")}）`, detail: runStartedDetail(data) };
    case "model.requested": return { level: "info", title: `第 ${label(data.turn, "?")} 轮：请求模型`, detail };
    case "model.failover": return { level: "warn", title: "切换备用模型继续", detail };
    case "model.tool.request.completed": return { level: "info", title: `模型调用工具 ${label(data.name, "?")}`, detail: { name: data.name, call_id: data.call_id, arguments: parsedArguments(data.arguments) } };
    case "model.usage": return { level: "info", title: "模型用量", detail };
    case "model.stop": return { level: "info", title: `模型本轮结束（${label(data.reason, "?")}${took(data.model_ms)}）`, detail };
    case "model.error": return { level: "error", title: `模型错误：${label(data.code, "unknown")}`, detail: modelFailureDetail(data) };
    case "model.request.attempt.failed": return { level: "warn", title: `模型请求失败，将重试：${label(data.code, label(data.status, "unknown"))}`, detail: modelFailureDetail(data) };
    case "tool.requested": return { level: "info", title: `工具请求 ${tool}${about}`, detail };
    case "tool.started": return { level: "info", title: `工具开始 ${tool}${about}`, detail };
    case "tool.completed": return { level: "info", title: `工具完成 ${tool}${about}${took(data.duration_ms, true)}`, detail };
    case "tool.failed": return { level: "warn", title: `工具失败 ${tool}${about}：${label(data.error_code, "unknown")}${took(data.duration_ms, true)}`, detail };
    case "tool.cancelled": return { level: "warn", title: `工具已取消 ${tool}`, detail };
    case "tool.waiting_approval": return { level: "warn", title: `工具等待确认 ${tool}`, detail };
    case "run.suspended": return { level: "warn", title: `运行挂起（${label(data.status, "?")}）`, detail };
    case "run.completed": return { level: "info", title: "运行完成", detail };
    case "run.partial": return { level: "warn", title: `运行未完成（partial${data.reason || data.code ? `：${label(data.reason, label(data.code))}` : ""}）`, detail };
    case "run.cancelled": return { level: "warn", title: "运行已取消", detail };
    case "run.failed": return { level: "error", title: `运行失败：${label(data.code, "unknown")}`, detail };
    default: {
      const level: TraceLevel = /\.(?:failed|error)$/.test(type) ? "error" : /\.(?:cancelled|partial|suspended|denied|rejected)$|waiting/.test(type) ? "warn" : "info";
      return { level, title: type, detail };
    }
  }
}

/**
 * Turns the Runtime's public run-stream envelopes (`runtime.coding.run_events`) into trace steps. Text and reasoning
 * deltas are coalesced into one step each per model turn; bookkeeping events are dropped; every other event becomes
 * one step, including event types this code has never seen. Replayed envelopes (a resumed run is followed from the
 * start again) are skipped by sequence.
 */
export class RunTraceProjector {
  #lastSequence = 0;
  #text = ""; #reasoning = ""; #textAt = 0; #reasoningAt = 0; #pendingSequence = 0;
  // Time account of the run: where the wall clock went, whatever ran side by side.
  #startedAt = 0; #modelAt = 0; #modelMs = 0; #modelTurns = 0; #toolsAt = 0; #toolsMs = 0; #toolCalls = 0; #waitAt = 0; #waitMs = 0; #closed = false;
  readonly #subjects = new Map<string, string>();
  readonly #slowest: Array<{ title: string; ms: number }> = [];
  constructor(private readonly masks: TraceMasks = []) {}

  /** Follows the clock of the run; returns what this event adds to its own step. */
  #account(type: string, data: Record<string, unknown>, at: number): Record<string, unknown> {
    if (this.#startedAt === 0) this.#startedAt = at;
    // The tools of a turn end when the next model request starts or the run ends; their own times may overlap.
    if (this.#toolsAt > 0 && (type === "model.requested" || type === "run.suspended" || ENDED.has(type))) { this.#toolsMs += Math.max(0, at - this.#toolsAt); this.#toolsAt = 0; }
    if (this.#waitAt > 0) { this.#waitMs += Math.max(0, at - this.#waitAt); this.#waitAt = 0; }
    if (type === "run.suspended") this.#waitAt = at;
    if (type === "model.requested") this.#modelAt = at;
    if (type === "tool.requested" && this.#toolsAt === 0) this.#toolsAt = at;
    if (type === "model.tool.request.completed") this.#subjects.set(label(data.call_id), subjectOf(data.arguments));
    if (type === "tool.completed" || type === "tool.failed") {
      this.#toolCalls += 1;
      if (typeof data.duration_ms === "number") {
        this.#slowest.push({ title: [label(data.projected_tool_name, label(data.tool_id, "?")), this.#subject(data)].filter(Boolean).join("："), ms: data.duration_ms });
        this.#slowest.sort((a, b) => b.ms - a.ms).splice(3);
      }
    }
    if (type !== "model.stop" || this.#modelAt === 0) return data;
    const ms = Math.max(0, at - this.#modelAt);
    this.#modelMs += ms; this.#modelTurns += 1; this.#modelAt = 0;
    return { ...data, model_ms: ms };
  }

  /** The Runtime's request id ends in the model's own call id. */
  #subject(data: Record<string, unknown>): string {
    return this.#subjects.get(label(data.request_id).split(":").at(-1) ?? "") ?? "";
  }

  /** One line that says where the time went, after the step that ends the run. */
  #timing(at: number): TraceStepInput | null {
    const total = Math.max(0, at - this.#startedAt), other = Math.max(0, total - this.#modelMs - this.#toolsMs - this.#waitMs);
    return boundTraceStep({ at, origin: "runtime", kind: "run.timing", level: "info",
      title: `共 ${seconds(total)}：模型 ${this.#modelTurns} 次 ${seconds(this.#modelMs)}，工具 ${this.#toolCalls} 次 ${seconds(this.#toolsMs)}${this.#waitMs === 0 ? "" : `，等人 ${seconds(this.#waitMs)}`}，其他 ${seconds(other)}`,
      detail: { total_ms: total, model_ms: this.#modelMs, model_turns: this.#modelTurns, tools_ms: this.#toolsMs, tool_calls: this.#toolCalls, other_ms: other, ...(this.#waitMs === 0 ? {} : { waited_ms: this.#waitMs }),
        slowest: this.#slowest.map(item => `${item.title}（${seconds(item.ms)}）`) },
    }, this.masks);
  }

  push(envelope: unknown): TraceStepInput[] {
    const event = record(envelope);
    const sequence = typeof event.sequence === "number" && Number.isSafeInteger(event.sequence) ? event.sequence : 0;
    const type = typeof event.type === "string" ? event.type : "";
    if (sequence <= this.#lastSequence || !KIND.test(type)) return [];
    this.#lastSequence = sequence;
    // The Runtime journal stamps events with Unix seconds (float).
    const at = typeof event.occurred_at === "number" && Number.isFinite(event.occurred_at) && event.occurred_at >= 0 ? Math.round(event.occurred_at * 1000) : Date.now();
    const data = this.#account(type, record(event.data), at);
    if (type === "model.content.delta" || type === "model.reasoning.delta") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (type === "model.content.delta") { if (this.#text === "") this.#textAt = at; this.#text = (this.#text + delta).slice(0, 4 * TRACE_LIMITS.stringChars); }
      else { if (this.#reasoning === "") this.#reasoningAt = at; this.#reasoning = (this.#reasoning + delta).slice(0, 4 * TRACE_LIMITS.stringChars); }
      this.#pendingSequence = sequence;
      return [];
    }
    if (DROPPED.has(type)) return [];
    const steps = this.flush();
    const { level, title, detail } = describe(type, data, type.startsWith("tool.") ? this.#subject(data) : "");
    const step = boundTraceStep({ at, origin: "runtime", kind: type, level, title, detail: detail as Record<string, TraceJson>, runtimeSequence: sequence }, this.masks);
    if (step !== null) steps.push(step);
    if (ENDED.has(type) && !this.#closed) {
      this.#closed = true;
      const timing = this.#timing(at);
      if (timing !== null) steps.push(timing);
    }
    return steps;
  }

  /** Emits the coalesced text of the turn in progress, if any. Call when the stream ends or parks. */
  flush(): TraceStepInput[] {
    const steps: TraceStepInput[] = [];
    const emit = (kind: string, title: string, text: string, at: number) => {
      const step = boundTraceStep({ at, origin: "runtime", kind, level: "info", title, detail: { text }, ...(this.#pendingSequence > 0 ? { runtimeSequence: this.#pendingSequence } : {}) }, this.masks);
      if (step !== null) steps.push(step);
    };
    if (this.#reasoning.trim() !== "") emit("model.reasoning", "模型思考", this.#reasoning, this.#reasoningAt);
    if (this.#text.trim() !== "") emit("model.text", "模型输出", this.#text, this.#textAt);
    this.#reasoning = ""; this.#text = "";
    return steps;
  }
}

/** A fixed machine code and, for anything that is not one, a bounded message: what a caught error means for a trace. */
export function traceFailure(error: unknown): { code: string; message?: string } {
  const own = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/^[a-z][a-z0-9_]{0,63}$/.test(message)) return { code: message };
  if (typeof own === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(own)) return { code: own.toLowerCase(), ...(message !== "" && message !== own ? { message } : {}) };
  return { code: "unexpected_error", message: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
}
