import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { rpcServer } from "@aerie/agent-core";
import { TelemetryAttributionStore } from "./attribution.ts";
// The lowest-level telemetry module owns the shared diagnostic rate limit; this
// collector stays independent of the coding cursor and its store.
import { createDiagnosticLimiter } from "../observability/diagnostic-limiter.ts";
import { sanitizeRuntimeEvent } from "./normalize.ts";
import { TelemetryStore, type RunAttribution } from "./store.ts";

type CompletePromptObservationPage = rpcServer.CompletePromptObservationPage;

export interface CompletionTelemetryOptions {
  root: string;
  runtimeIdentity: string;
  read: (options: { afterCursor: number; limit: number }) => CompletePromptObservationPage | Promise<CompletePromptObservationPage>;
  onError?: (code: string) => void | Promise<void>;
}

const PAGE_SIZE = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** sanitizeRuntimeEvent refuses a longer kind, so such a row cannot be retained. */
const MAX_KIND = 128;
/**
 * A row whose payload this host cannot interpret is retained at a contract
 * version the normalizer classifies as unsupported, mirroring store.ts's
 * treatment of contract_version > 2: identity and stream position survive, the
 * payload is emptied, and coverage becomes explicitly partial. It is a
 * projection marker, never a claim about the source's schema_version.
 */
const UNINTERPRETED_CONTRACT = 3;
const ROW_SKIPPED = "telemetry_completion_row_skipped";
const bindingFields = ["provider_id", "provider_attempt", "upstream_model", "api_format", "endpoint_kind", "purpose", "tool_count"];
const errorFields = [...bindingFields, "code", "provider_code", "retryable", "status_code", "status",
  "transport_cause", "stream_timing", "base_url_host", "backoff_ms", "retry_decision"];
// Only the source's event-specific scalar metadata may reach the standard
// sanitizer. In particular, no receipt_id/content hash is retained or hashed.
const fields: Record<string, readonly string[]> = {
  start: ["purpose", "tool_count"],
  "model.request.receipt": bindingFields,
  "model.request.started": bindingFields,
  "model.request.attempt.failed": errorFields,
  "model.usage": ["status", "cache_status", "cache_semantics", "input_tokens", "output_tokens", "total_tokens", "context_input_tokens", "context_window_tokens",
    "cached_tokens", "cache_read_tokens", "cache_write_tokens", "cache_denominator_tokens", "reasoning_tokens", "cost_microunits", "cache_hit_ratio"],
  "model.stop": ["reason", "requested_model", "effective_model"],
  "model.error": errorFields,
  completed: ["status"],
  failed: errorFields,
};
function invalid(): never { throw new Error("telemetry_completion_collection_failed"); }
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return invalid();
  return value;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 512 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) return invalid();
  return value;
}
function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) return invalid();
  return value;
}
/** A kind the fact schema can carry, or null when the row must be skipped. */
function kind(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > MAX_KIND || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value;
}
function adapt(value: unknown): Row {
  const event = object(value);
  // Only the envelope carries identity, attribution and cursor position, so
  // only a corrupt envelope may reject a page. A payload this host cannot
  // interpret may never pin the durable cursor or take its siblings with it.
  if (event.schema_version !== "flyclaw.runtime.complete-prompt-observation.v1") return invalid();
  const invocationId = uuid(event.invocation_id), observationId = event.observation_id === null ? null : uuid(event.observation_id);
  const requestId = id(event.request_id), modelId = id(event.model_id), sequence = integer(event.sequence), cursor = integer(event.cursor);
  if (!sequence || !cursor) return invalid();
  const position = { invocationId, sequence, cursor };
  const type = kind(event.type);
  // An unrepresentable kind cannot become a fact at all: skip this row alone.
  if (type === null) return { ...position, event: null };
  const known = Object.hasOwn(fields, type);
  const data = event.data === null || typeof event.data !== "object" || Array.isArray(event.data) ? {} : event.data as Record<string, unknown>;
  const metadata: Record<string, unknown> = { request_id: requestId, model_binding: modelId };
  // The sanitizer keeps only what it can represent and drops every other value
  // (nested payloads, non-finite numbers, free-form text) key by key, so one bad
  // value can never reject the row, its siblings or the page.
  if (known) for (const key of fields[type]!) if (Object.hasOwn(data, key)) metadata[key] = data[key];
  const raw = { run_id: `complete-prompt:${invocationId}`, sequence, cursor, projection_position: null,
    contract_version: known ? 1 : UNINTERPRETED_CONTRACT, occurred_at: event.occurred_at,
    type: type === "start" ? "run.started" : type === "completed" ? "run.completed" : type === "failed" ? "run.failed" : type,
    data: metadata };
  const sanitized = sanitizeRuntimeEvent(raw);
  return { ...position, event: { ...position, observationId, requestId, modelId, occurredAt: sanitized.occurredAt,
    status: type === "completed" ? "completed" : type === "failed" ? "failed" : "running", raw: { ...raw, data: sanitized.data } } };
}
function parsePage(value: unknown, after: number) {
  const page = object(value), nextCursor = integer(page.nextCursor), latestCursor = integer(page.latestCursor);
  if (!Array.isArray(page.events) || page.events.length > PAGE_SIZE || typeof page.hasMore !== "boolean" || nextCursor < after) return invalid();
  // Pagination and ordering are properties of every source row, including the
  // ones this host must skip, so they are validated before any row is dropped.
  const rows = page.events.map(adapt);
  let previous = after;
  const sequences = new Map<string, number>();
  for (const row of rows) {
    if (row.cursor <= previous || row.cursor > latestCursor || row.sequence <= (sequences.get(row.invocationId) ?? 0)) return invalid();
    previous = row.cursor;
    sequences.set(row.invocationId, row.sequence);
  }
  if (nextCursor !== previous || page.hasMore !== (nextCursor < latestCursor)
    || (page.hasMore && (nextCursor === after || rows.length !== PAGE_SIZE))) return invalid();
  // The actual reader returns nextCursor=after and latestCursor=0 for a
  // missing source. Do not mistake that valid loss signal for a bad page.
  if (latestCursor < nextCursor && (rows.length !== 0 || latestCursor >= after)) return invalid();
  return { events: rows.flatMap(row => row.event === null ? [] : [row.event]), nextCursor, latestCursor, hasMore: page.hasMore,
    skipped: rows.filter(row => row.event === null).length };
}
interface AdaptedEvent {
  invocationId: string; observationId: string | null; requestId: string; modelId: string; sequence: number; cursor: number;
  occurredAt: number; status: "completed" | "failed" | "running";
  raw: { run_id: string; sequence: number; cursor: number; projection_position: null; contract_version: number;
    occurred_at: unknown; type: string; data: Record<string, string | number | boolean> };
}
/** One source row: its cursor position, and the fact it produced, if any. */
interface Row { invocationId: string; sequence: number; cursor: number; event: AdaptedEvent | null }
interface Invocation { observation_id: string | null; request_id: string; model_id: string }

/** Metadata-only complete_prompt collection, separate from the coding cursor. */
export class CompletionTelemetry {
  readonly #store: TelemetryStore;
  readonly #ledger: TelemetryAttributionStore;
  readonly #identity: string;
  #closing = false;
  #closePromise: Promise<void> | undefined;
  #inFlight: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #scheduling = false;
  readonly #diagnostics = createDiagnosticLimiter();

  constructor(private readonly options: CompletionTelemetryOptions) {
    this.#identity = `${options.runtimeIdentity}:complete-prompt-v1`;
    this.#store = new TelemetryStore(join(options.root, "telemetry.sqlite"));
    try {
      this.#ledger = new TelemetryAttributionStore(join(options.root, "telemetry-submissions.sqlite"));
      try {
        this.#store.db.query("ATTACH DATABASE ? AS completion_ledger").run(join(options.root, "telemetry-submissions.sqlite"));
        this.#store.db.exec(`CREATE TABLE IF NOT EXISTS telemetry_completion_invocations (
          runtime_identity TEXT NOT NULL, invocation_id TEXT NOT NULL, observation_id TEXT,
          request_id TEXT NOT NULL, model_id TEXT NOT NULL,
          PRIMARY KEY(runtime_identity, invocation_id), UNIQUE(runtime_identity, observation_id)
        )`);
      } catch { this.#ledger.close(); throw new Error("telemetry_completion_storage_failed"); }
    } catch { this.#store.close(); throw new Error("telemetry_completion_storage_failed"); }
  }

  #report(code: string): void {
    // A structurally corrupt source page repeats on every tick. The host log is
    // unrotated, so release the first occurrence and at most one repeat per hour.
    if (!this.#diagnostics(code)) return;
    try { void Promise.resolve(this.options.onError?.(code)).catch(() => {}); } catch { /* Best effort, never expose source/storage errors. */ }
  }

  /** A fresh nonsecret correlation UUID, durably prepared before each actual RPC. */
  prepare(attribution: Omit<RunAttribution, "runtimeIdentity" | "publicRunId">): string {
    if (this.#closing) throw new Error("telemetry_completion_closed");
    try {
      const observationId = randomUUID();
      this.#ledger.prepare({ ...attribution, runtimeIdentity: this.#identity, runtimeSessionId: "complete-prompt", clientRequestId: observationId });
      return observationId;
    } catch { this.#report("telemetry_completion_prepare_failed"); throw new Error("telemetry_completion_prepare_failed"); }
  }

  #accept(event: AdaptedEvent): void {
    const db = this.#store.db, publicRunId = event.raw.run_id;
    const old = db.query<Invocation, [string, string]>(`SELECT observation_id,request_id,model_id FROM telemetry_completion_invocations
      WHERE runtime_identity=? AND invocation_id=?`).get(this.#identity, event.invocationId);
    if (old && (old.observation_id !== event.observationId || old.request_id !== event.requestId || old.model_id !== event.modelId)) return invalid();
    // The unique observation key also protects tokens unknown to our ledger.
    if (!old) db.query(`INSERT INTO telemetry_completion_invocations(runtime_identity,invocation_id,observation_id,request_id,model_id) VALUES(?,?,?,?,?)`)
      .run(this.#identity, event.invocationId, event.observationId, event.requestId, event.modelId);
    const key = { runtimeIdentity: this.#identity, runtimeSessionId: "complete-prompt", clientRequestId: event.observationId! };
    const record = event.observationId === null ? null : this.#ledger.resolve(key);
    if (record?.publicRunId && record.publicRunId !== publicRunId) return invalid();
    if (record) {
      // Use the attached handle, not ledger.bind's independent transaction:
      // malformed/conflicting pages must roll back bindings together with facts.
      db.query(`UPDATE completion_ledger.submissions SET public_run_id=? WHERE runtime_identity=? AND session_id=? AND client_request_id=?`)
        .run(publicRunId, this.#identity, "complete-prompt", event.observationId);
    }
    const traceId = this.#store.registerRun({ ...(record ?? { source: "unknown", startedAt: event.occurredAt }), runtimeIdentity: this.#identity, publicRunId });
    const max = db.query<{ sequence: number }, [string, string]>("SELECT COALESCE(MAX(sequence),0) AS sequence FROM telemetry_events WHERE runtime_identity=? AND raw_run_id=?")
      .get(this.#identity, publicRunId)!.sequence;
    if (event.sequence <= max && !db.query("SELECT 1 FROM telemetry_events WHERE runtime_identity=? AND raw_run_id=? AND sequence=?")
      .get(this.#identity, publicRunId, event.sequence)) return invalid();
    // Existing facts are legal only as exact crash replays; ingestPage checks
    // their sanitized fingerprints. Missing sequence positions stay explicit.
    const run = this.#store.run(traceId)!;
    this.#store.ingestPage(traceId, { events: [event.raw], afterSequence: Math.min(run.sequence, event.sequence - 1),
      nextSequence: event.sequence, latestSequence: event.sequence, status: event.status });
    // A later suffix cannot repair the already-observed loss of source history.
    if (run.gap === "source_history_lost") db.query("UPDATE telemetry_runs SET gap=? WHERE trace_id=?").run(run.gap, traceId);
  }

  #historyLost(): void {
    this.#store.db.query(`UPDATE telemetry_runs SET gap='source_history_lost',coverage='partial',updated_at=?
      WHERE runtime_identity=? AND EXISTS (SELECT 1 FROM telemetry_stream_links l JOIN telemetry_events e
        ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id WHERE l.trace_id=telemetry_runs.trace_id)`)
      .run(Date.now(), this.#identity);
  }

  async #flushTurn(): Promise<void> {
    try {
      for (let turn = 0; turn < 2; turn++) {
        const after = this.#store.globalCursor(this.#identity);
        const page = parsePage(await this.options.read({ afterCursor: after, limit: PAGE_SIZE }), after);
        const accepted = this.#store.db.transaction(() => {
          // Another owner may have completed this read while we awaited Runtime.
          if (this.#store.globalCursor(this.#identity) !== after) return false;
          if (page.latestCursor < after) { this.#historyLost(); return false; }
          for (const event of page.events) this.#accept(event);
          return true;
        }).immediate();
        if (!accepted) break;
        // The page's facts and bindings are committed, so a row this host could
        // not represent was passed over once and for all: diagnose it, then let
        // the cursor move past it instead of replaying it every second.
        for (let skipped = 0; skipped < page.skipped; skipped++) this.#report(ROW_SKIPPED);
        // Commit BOTH databases before advancing. WAL attached commits are not
        // cross-file crash-atomic: a crash before this CAS replays and repairs
        // either side. Never persist a cursor ahead of accepted facts/bindings.
        // An unmoved cursor is a no-op CAS, and parsePage rejects hasMore with a
        // stalled nextCursor, so this turn ends here either way; skipping it keeps
        // an idle second from costing a synchronous=FULL write transaction.
        const advanced = page.nextCursor === after || this.#store.advanceGlobalCursor(this.#identity, after, page.nextCursor);
        if (!advanced || !page.hasMore) break;
      }
    } catch { this.#report("telemetry_completion_collection_failed"); }
  }

  /** A bounded turn shared by concurrent callers, never an unbounded queue. */
  flush(): Promise<void> {
    if (this.#inFlight) return this.#inFlight;
    if (this.#closing) return Promise.resolve();
    this.#inFlight = Promise.resolve().then(() => this.#flushTurn()).finally(() => { this.#inFlight = undefined; });
    return this.#inFlight;
  }

  start(): void {
    if (this.#closing || this.#scheduling) return;
    this.#scheduling = true;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#closing || !this.#scheduling) return;
    this.#timer = setTimeout(async () => {
      this.#timer = undefined;
      if (this.#closing) return;
      await this.flush();
      this.#schedule();
    }, 1000);
    this.#timer.unref();
  }

  /** Await before closing Runtime; the final bounded turn needs its reader. */
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#scheduling = false;
    if (this.#timer !== undefined) { clearTimeout(this.#timer); this.#timer = undefined; }
    this.#closePromise = (async () => {
      await this.#inFlight;
      try { await this.#flushTurn(); } finally {
        try { this.#ledger.close(); } finally { this.#store.close(); }
      }
    })();
    return this.#closePromise;
  }
}
