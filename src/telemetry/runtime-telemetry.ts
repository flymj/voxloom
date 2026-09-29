import { Database } from "bun:sqlite";
import { join } from "node:path";
import { TelemetryAttributionStore, type SubmissionAttribution, type SubmissionKey } from "./attribution.ts";
import { createTelemetryCollector, telemetryDiagnostic } from "./collector.ts";
import { createDiagnosticLimiter } from "../observability/diagnostic-limiter.ts";
import { TelemetryStore, type RunAttribution } from "./store.ts";

const RECOVERY_LIMIT = 100;
/** An unresolvable public run ID is not re-queried inside this window. */
const ATTRIBUTION_NEGATIVE_MS = 60 * 60 * 1000;
/** Bounds the negative cache; entries expire, so eviction only caps memory. */
const ATTRIBUTION_NEGATIVE_LIMIT = 4096;
type Attribution = Omit<RunAttribution, "runtimeIdentity" | "publicRunId">;
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("telemetry_invalid_response");
  return value as Record<string, unknown>;
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 512 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("telemetry_invalid_response");
  return value;
}
function runIdentifiers(result: unknown) {
  // Verified against Runtime session-run-reads.ts/publicCodingRun. Do not
  // enumerate, copy, log or persist the run/task/client_input bodies.
  const run = object(object(result).run);
  return { publicRunId: identifier(run.run_id), runtimeSessionId: identifier(run.session_id), clientRequestId: identifier(run.client_request_id) };
}
function attribution(value: SubmissionAttribution): Attribution {
  return { source: value.source, startedAt: value.startedAt, agentId: value.agentId ?? null, agentRevision: value.agentRevision ?? null,
    installationId: value.installationId ?? null, taskId: value.taskId ?? null, attemptId: value.attemptId ?? null,
    correlationId: value.correlationId ?? null, modelId: value.modelId ?? null };
}
function pendingLookup(error: unknown): boolean {
  try {
    const code = object(error).code;
    return code === "not_found" || code === "pending";
  } catch { return false; }
}

export interface RuntimeTelemetryOptions {
  root: string;
  runtimeIdentity: string;
  /** Return the unwrapped Runtime RPC result; reject RPC failures. Reads only. */
  dispatch: (method: "runtime.coding.events" | "runtime.coding.run_events" | "runtime.coding.lookup_submission" | "runtime.coding.get_run", params: Record<string, unknown>) => Promise<unknown>;
  onError?: (code: string) => void | Promise<void>;
}
export type RuntimeTelemetrySubmission = Omit<SubmissionAttribution, "runtimeIdentity">;
export type RuntimeTelemetryKey = Omit<SubmissionKey, "runtimeIdentity"> & { runtimeIdentity?: string };

/** Per-account, host-owned attribution and metadata-only Runtime collection. */
export class RuntimeTelemetry {
  readonly #store: TelemetryStore;
  readonly #ledger: TelemetryAttributionStore;
  readonly #collector: ReturnType<typeof createTelemetryCollector>;
  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | undefined;
  #inFlight: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #scheduling = false;
  #pendingOrder = 0;
  #boundOrder = 0;
  /** The bound-replay sweep is crash recovery, so it runs once, not per tick. */
  #boundComplete = false;
  /** public IDs whose attribution could not be resolved, with the attempt time. */
  #unresolved = new Map<string, number>();
  readonly #diagnostics = createDiagnosticLimiter();

  constructor(private readonly options: RuntimeTelemetryOptions) {
    this.#store = new TelemetryStore(join(options.root, "telemetry.sqlite"));
    try {
      this.#ledger = new TelemetryAttributionStore(join(options.root, "telemetry-submissions.sqlite"));
      try {
        this.#collector = createTelemetryCollector({ store: this.#store, runtimeIdentity: options.runtimeIdentity, dispatch: options.dispatch,
          resolveAttribution: publicRunId => this.#resolveAttribution(publicRunId),
          onError: error => this.#report(telemetryDiagnostic(error)),
        });
      } catch (error) { this.#ledger.close(); throw error; }
    } catch (error) { this.#store.close(); throw error; }
  }

  #report(code: string): void {
    // A permanent condition repeats on every tick. The host log is unrotated, so
    // release the first occurrence and at most one repeat per window.
    if (!this.#diagnostics(code)) return;
    try { void Promise.resolve(this.options.onError?.(code)).catch(() => {}); } catch { /* Diagnostics cannot stop collection. */ }
  }

  #assertOpen(): void {
    if (this.#closing || this.#closed) throw new Error("telemetry_closed");
  }

  /** Must complete synchronously before the caller submits to Runtime. */
  prepare(input: RuntimeTelemetrySubmission): SubmissionKey {
    this.#assertOpen();
    try {
      const value = { ...input, runtimeIdentity: this.options.runtimeIdentity };
      this.#ledger.prepare(value);
      return { runtimeIdentity: value.runtimeIdentity, runtimeSessionId: value.runtimeSessionId, clientRequestId: value.clientRequestId };
    } catch { this.#report("telemetry_prepare_failed"); throw new Error("telemetry_prepare_failed"); }
  }

  /** Bind durably and register before the caller invokes onStarted. */
  accepted(key: RuntimeTelemetryKey, publicRunId: string): string {
    this.#assertOpen();
    if (key.runtimeIdentity !== undefined && key.runtimeIdentity !== this.options.runtimeIdentity) throw new Error("telemetry_identity_mismatch");
    try { return this.#accept({ ...key, runtimeIdentity: this.options.runtimeIdentity }, publicRunId); }
    catch { this.#report("telemetry_accept_failed"); throw new Error("telemetry_accept_failed"); }
  }

  #accept(key: SubmissionKey, publicRunId: string): string {
    this.#ledger.bind(key, publicRunId);
    return this.#trackOriginal(publicRunId);
  }

  #trackOriginal(publicRunId: string): string {
    // Steering/retries may alias a run; only its original host attribution
    // may fill fields, never a later submission's unrelated task or attempt.
    return this.#collector.track({ ...attribution(this.#ledger.forRun(this.options.runtimeIdentity, publicRunId)!), publicRunId });
  }

  resolveAttribution(publicRunId: string): Promise<Attribution | null> {
    if (this.#closing || this.#closed) return Promise.resolve(null);
    return this.#resolveAttribution(publicRunId);
  }

  async #resolveAttribution(publicRunId: string): Promise<Attribution | null> {
    try {
      identifier(publicRunId);
      // Durable attribution always wins, so a binding that lands later retires
      // the negative entry without an RPC and without a stale null.
      const known = this.#ledger.forRun(this.options.runtimeIdentity, publicRunId);
      if (known) { this.#unresolved.delete(publicRunId); return attribution(known); }
      if (this.#negative(publicRunId)) return null;
      const result = await this.options.dispatch("runtime.coding.get_run", { run_id: publicRunId });
      if (this.#closed) return null;
      const run = runIdentifiers(result);
      if (run.publicRunId !== publicRunId) throw new Error("telemetry_invalid_response");
      const key = { runtimeIdentity: this.options.runtimeIdentity, runtimeSessionId: run.runtimeSessionId, clientRequestId: run.clientRequestId };
      const record = this.#ledger.resolve(key);
      if (!record) {
        const backfilled = this.#backfillPreLedgerSubmission(key, publicRunId);
        if (backfilled) {
          this.#unresolved.delete(publicRunId);
          return attribution(backfilled);
        }
        this.#rememberUnresolved(publicRunId); this.#report("telemetry_attribution_failed"); return null;
      }
      this.#ledger.bind(key, publicRunId);
      return attribution(this.#ledger.forRun(this.options.runtimeIdentity, publicRunId)!);
    } catch { this.#rememberUnresolved(publicRunId); this.#report("telemetry_attribution_failed"); return null; }
  }

  /**
   * Runs this host submitted before the telemetry ledger existed are absent
   * from it forever, yet the registry receipt proves they are ours. Synthesize
   * a durable ledger submission from that receipt so retained history stays
   * attributable instead of being reported failed on every observation. The
   * receipt's session and client request id are matched in the query itself,
   * and only ids this host mints (`voxloom:`) qualify, so a run another
   * executor submitted still falls through to the negative cache. Source stays
   * "unknown": the store upgrades it if a later observation knows better.
   */
  #backfillPreLedgerSubmission(key: SubmissionKey, publicRunId: string): SubmissionAttribution | null {
    if (!key.clientRequestId.startsWith("voxloom:")) return null;
    let db: Database | undefined;
    try {
      db = new Database(join(this.options.root, "registry.sqlite"), { readonly: true });
      const row = db.query<{ created_at: number; installation_id: string | null; agent_id: string | null; agent_revision: number | null }, [string, string, string]>(
        `SELECT r.created_at AS created_at, r.installation_id AS installation_id, i.agent_id AS agent_id, a.agent_revision AS agent_revision
         FROM runs r
         LEFT JOIN installations i ON i.installation_id = r.installation_id
         LEFT JOIN inbox_run_admissions a ON a.inbox_id = r.inbox_id
         WHERE r.runtime_run_id = ? AND r.client_request_id = ? AND r.runtime_session_id = ?`,
      ).get(publicRunId, key.clientRequestId, key.runtimeSessionId);
      if (!row || !Number.isSafeInteger(row.created_at) || row.created_at < 0) return null;
      const submission: SubmissionAttribution = {
        runtimeIdentity: key.runtimeIdentity,
        runtimeSessionId: key.runtimeSessionId,
        clientRequestId: key.clientRequestId,
        source: "unknown",
        startedAt: row.created_at,
        agentId: row.agent_id,
        agentRevision: row.agent_revision,
        installationId: row.installation_id,
        taskId: null,
        attemptId: null,
        correlationId: key.clientRequestId.slice("voxloom:".length).replace(/:epoch:\d+$/u, ""),
        modelId: null,
      };
      this.#ledger.prepare(submission);
      this.#ledger.bind(key, publicRunId);
      return this.#ledger.forRun(key.runtimeIdentity, publicRunId);
    } catch {
      // A missing or drifted registry schema degrades to the previous
      // behaviour (unattributable), never to a crash inside collection.
      return null;
    } finally {
      try { db?.close(); } catch { /* readonly handle */ }
    }
  }

  /** True while an unresolvable public run ID is negatively cached. */
  #negative(publicRunId: string): boolean {
    const at = this.#unresolved.get(publicRunId);
    if (at === undefined) return false;
    if (Date.now() - at < ATTRIBUTION_NEGATIVE_MS) return true;
    this.#unresolved.delete(publicRunId);
    return false;
  }

  /**
   * Cache one unresolvable attribution so a discovered run the host never
   * submitted cannot cost a get_run RPC on every turn for as long as it is
   * retained. Bounded by TTL and by insertion-order eviction.
   */
  #rememberUnresolved(publicRunId: string): void {
    if (this.#closed) return;
    this.#unresolved.delete(publicRunId);
    if (this.#unresolved.size >= ATTRIBUTION_NEGATIVE_LIMIT) {
      const oldest = this.#unresolved.keys().next();
      if (!oldest.done) this.#unresolved.delete(oldest.value);
    }
    this.#unresolved.set(publicRunId, Date.now());
  }

  #replayBound(): void {
    // The public ledger pending() intentionally excludes these crash windows.
    // Read only keys from its persisted v1 schema, never duplicate its JSON decoder.
    // This is startup crash recovery, not a per-turn sweep: re-registering every
    // bound row every second would cost one synchronous=FULL write transaction per
    // bound submission forever. Later bindings arrive through accepted()/#recover().
    if (this.#boundComplete) return;
    const reader = new Database(join(this.options.root, "telemetry-submissions.sqlite"), { readonly: true });
    try {
      const rows = reader.query(`SELECT rowid AS submission_order,session_id,client_request_id FROM submissions
        WHERE runtime_identity=? AND public_run_id IS NOT NULL AND rowid>? ORDER BY rowid LIMIT ?`)
        .all(this.options.runtimeIdentity, this.#boundOrder, RECOVERY_LIMIT) as Array<{ submission_order: number; session_id: string; client_request_id: string }>;
      for (const row of rows) {
        this.#boundOrder = row.submission_order;
        try {
          const record = this.#ledger.resolve({ runtimeIdentity: this.options.runtimeIdentity, runtimeSessionId: row.session_id, clientRequestId: row.client_request_id });
          if (record?.publicRunId) this.#trackOriginal(record.publicRunId);
        } catch { this.#report("telemetry_attribution_failed"); }
      }
      if (rows.length < RECOVERY_LIMIT) { this.#boundOrder = 0; this.#boundComplete = true; }
    } finally { reader.close(); }
  }

  async #recover(): Promise<void> {
    this.#replayBound();
    const pending = this.#ledger.pending(this.options.runtimeIdentity, RECOVERY_LIMIT, this.#pendingOrder);
    for (const record of pending) {
      this.#pendingOrder = record.submissionOrder;
      try {
        const result = await this.options.dispatch("runtime.coding.lookup_submission", {
          session_id: record.runtimeSessionId, client_request_id: record.clientRequestId,
        });
        const run = runIdentifiers(result), receipt = object(object(result).receipt);
        if (run.runtimeSessionId !== record.runtimeSessionId || run.clientRequestId !== record.clientRequestId
          || receipt.run_id !== run.publicRunId || receipt.client_request_id !== record.clientRequestId
          || (receipt.session_id !== undefined && receipt.session_id !== record.runtimeSessionId)) throw new Error("telemetry_invalid_response");
        this.#accept(record, run.publicRunId);
      } catch (error) {
        // prepare precedes Runtime admission, which can legitimately reject or
        // still be pending. Keep its ledger row; never resubmit or warn per tick.
        if (!pendingLookup(error)) this.#report("telemetry_lookup_failed");
      }
    }
    if (pending.length < RECOVERY_LIMIT) this.#pendingOrder = 0;
  }

  async #flushTurn(): Promise<void> {
    try { await this.#recover(); } catch { this.#report("telemetry_recovery_failed"); }
    try { await this.#collector.drain(); } catch { this.#report("telemetry_collection_failed"); }
  }

  /** One bounded turn; concurrent callers share work rather than queue it. */
  flush(): Promise<void> {
    if (this.#closing || this.#closed) return Promise.resolve();
    if (!this.#inFlight) this.#inFlight = Promise.resolve().then(() => this.#flushTurn()).finally(() => { this.#inFlight = undefined; });
    return this.#inFlight;
  }

  start(): void {
    if (this.#closing || this.#closed || this.#scheduling) return;
    this.#scheduling = true;
    this.#schedule();
  }

  #schedule(): void {
    if (!this.#scheduling || this.#closing || this.#closed) return;
    this.#timer = setTimeout(async () => {
      this.#timer = undefined;
      if (this.#closing || this.#closed) return;
      await this.flush();
      this.#schedule();
    }, 1000);
    this.#timer.unref();
  }

  /** Await before shutting down Runtime: its read RPCs are needed by the final turn. */
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#scheduling = false;
    if (this.#timer !== undefined) { clearTimeout(this.#timer); this.#timer = undefined; }
    this.#closePromise = (async () => {
      await this.#inFlight;
      await this.#flushTurn();
      await this.#collector.stop();
      this.#closed = true;
      try { this.#ledger.close(); } finally { this.#store.close(); }
    })();
    return this.#closePromise;
  }
}
