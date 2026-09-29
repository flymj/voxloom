import type { RunAttribution, TelemetryPage, TelemetryRun, TelemetryStore } from "./store.ts";

export type TelemetryReadMethod = "runtime.coding.events" | "runtime.coding.run_events";
export interface TelemetryCollectorOptions {
  store: TelemetryStore;
  runtimeIdentity: string;
  /** Return the unwrapped RPC result; reject RPC failures with their `code`. */
  dispatch: (method: TelemetryReadMethod, params: Record<string, unknown>) => Promise<unknown>;
  /** Host-owned, durable pre-submit mapping, never raw Runtime child IDs. */
  resolveAttribution?: (publicRunId: string) => Promise<Partial<Omit<RunAttribution, "runtimeIdentity" | "publicRunId">> | null | undefined>;
  onError?: (error: unknown) => void | Promise<void>;
}
export interface TelemetryCollector {
  /** Returns an empty string on failure or after stop; telemetry is best effort. */
  track(input: Omit<RunAttribution, "runtimeIdentity">): string;
  /** One bounded turn; concurrent callers share the same promise, not a queue. */
  drain(): Promise<void>;
  start(intervalMs?: number): void;
  /** Final shutdown. Await before closing the store; create a new collector to restart. */
  stop(): Promise<void>;
}

const PAGE_SIZE = 200;
const RUNS_PER_TURN = 64;
/** Fixed, non-secret diagnostic for a discovery row this host cannot register. */
const DISCOVERY_ROW_SKIPPED = "telemetry_discovery_row_skipped";
const COLLECTION_FAILED = "telemetry_collection_failed";
/** Mirrors store.ts: a run in one of these states emits no further events. */
const terminalStatus = new Set(["completed", "partial", "failed", "cancelled"]);
/** Source losses that polling again can never repair. */
const unrecoverableGap = new Set(["not_found", "stale_run_event_sequence"]);
/**
 * Mirrors store.ts `prunedGapReason`: retention's own range marker. A pruned
 * prefix never comes back, so polling it again only rewrites the same row.
 */
const PRUNED_GAP_PREFIX = "pruned_before_";
function invalid(): never { throw new Error("Invalid Runtime telemetry page"); }
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return invalid();
  return value;
}
function identifier(value: unknown, max = 512): string {
  if (typeof value !== "string" || !value || value.length > max || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) return invalid();
  return value;
}
function timestampMillis(value: unknown): number {
  // Runtime event-journal.ts uses Unix seconds, including fractional seconds.
  // Host RunAttribution.startedAt is Unix milliseconds; never infer units.
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return invalid();
  return integer(Math.round(value * 1000));
}
/** A carrier for a fixed diagnostic code; never the offending row's content. */
function skippedRow(): Error { return Object.assign(new Error(DISCOVERY_ROW_SKIPPED), { diagnostic: DISCOVERY_ROW_SKIPPED }); }
/**
 * The fixed diagnostic code behind a collector error. Anything else — an RPC
 * failure, a storage failure — is a collection failure, and no raw message or
 * source value ever becomes a code.
 */
export function telemetryDiagnostic(error: unknown): string {
  const code = error !== null && typeof error === "object" ? (error as { diagnostic?: unknown }).diagnostic : undefined;
  return code === DISCOVERY_ROW_SKIPPED ? DISCOVERY_ROW_SKIPPED : COLLECTION_FAILED;
}
/**
 * True when re-reading this run cannot change what the store already holds, so
 * the 1Hz cycle must not spend an RPC and a synchronous=FULL write on it. A
 * purged or stale source is permanent. Otherwise the run must be terminal and
 * collected up to its own source high-water mark; a retention-pruned prefix is
 * permanent too, but only removes the gap condition from that requirement.
 */
function settled(run: TelemetryRun): boolean {
  // A source that is gone or provably stale can never answer again.
  if (run.gap !== null && unrecoverableGap.has(run.gap)) return true;
  const caughtUp = run.sequence === run.latestSequence && terminalStatus.has(run.status);
  // A pruned prefix never comes back, but retention says nothing about the
  // unread suffix: a Run that was still live when the window moved stays in the
  // roster until it is terminal and caught up, or its tail is silently lost.
  if (run.gap !== null && run.gap.startsWith(PRUNED_GAP_PREFIX)) return caughtUp;
  return run.gap === null && caughtUp;
}
interface ReadEvent extends Record<string, unknown> {
  sequence: number; type: string; data: Record<string, unknown>; occurred_at: number;
}
interface ReadPage {
  events: ReadEvent[]; afterSequence: number; nextSequence: number; latestSequence: number; hasMore: boolean;
}
function parsePage(value: unknown, after: number): ReadPage {
  const wire = object(value);
  const afterSequence = integer(wire.after_sequence), nextSequence = integer(wire.next_sequence), latestSequence = integer(wire.latest_sequence);
  if (afterSequence !== after || nextSequence < after || latestSequence < nextSequence || typeof wire.has_more !== "boolean"
    || wire.has_more !== (nextSequence < latestSequence) || (wire.has_more && nextSequence === after)
    || !Array.isArray(wire.events) || wire.events.length > PAGE_SIZE) return invalid();
  let previous = after;
  const events = wire.events.map(value => {
    const event = object(value), sequence = integer(event.sequence);
    if (sequence <= previous || sequence > nextSequence) return invalid();
    previous = sequence;
    identifier(event.type, 128); object(event.data); timestampMillis(event.occurred_at);
    return event as ReadEvent;
  });
  // Global pages may scan past filtered events: no contiguity or last-event
  // equality requirement here, including empty pages that advance the cursor.
  return { events, afterSequence, nextSequence, latestSequence, hasMore: wire.has_more };
}
function parseRunPage(value: unknown, after: number): TelemetryPage {
  const wire = object(value), page = parsePage(wire, after);
  if (typeof wire.run_status !== "string" || !/^[a-z_]{1,64}$/u.test(wire.run_status)) return invalid();
  let rawId: string | undefined;
  for (const event of page.events) {
    const id = identifier(event.run_id);
    if (rawId !== undefined && id !== rawId) return invalid();
    rawId = id;
    if (integer(event.contract_version) === 0) return invalid();
    integer(event.cursor); integer(event.projection_position);
  }
  if ((page.events.at(-1)?.sequence ?? after) !== page.nextSequence) return invalid();
  return { ...page, status: wire.run_status };
}

export function createTelemetryCollector({ store, runtimeIdentity, dispatch, resolveAttribution, onError }: TelemetryCollectorOptions): TelemetryCollector {
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false, scheduling = false, interval = 1000, runOffset = 0;
  let runAnchor: Pick<TelemetryRun, "startedAt" | "traceId"> | undefined;
  function report(error: unknown): void {
    // Diagnostics may be unavailable too; never send failures to model output
    // or leave a rejected timer/callback promise unobserved.
    try { void Promise.resolve(onError?.(error)).catch(() => {}); } catch {}
  }
  function markGap(traceId: string, reason: string): void {
    try { store.markGap(traceId, reason); } catch (error) { report(error); }
  }
  async function discover(): Promise<void> {
    for (let turn = 0; turn < 2; turn++) {
      const after = store.globalCursor(runtimeIdentity);
      const page = parsePage(await dispatch("runtime.coding.events", { after_sequence: after, limit: PAGE_SIZE }), after);
      const discovered: RunAttribution[] = [];
      for (const event of page.events) {
        if (event.type !== "task.created" && !event.type.startsWith("attempt.")) continue;
        const id = event.data.coding_run_id;
        if (id === undefined) continue;
        // A durable cursor may never be pinned by one row this host cannot
        // register: validate per row, skip the unregistrable ID alone with one
        // fixed-code diagnostic, and let the page's valid siblings through.
        try {
          discovered.push({ runtimeIdentity, publicRunId: identifier(id), source: "unknown", startedAt: timestampMillis(event.occurred_at) });
        } catch { report(skippedRow()); }
      }
      // Validate the entire page, then retain every discovered ID before CAS.
      // A crash in this loop is safe to replay; enrichment is independent.
      for (const run of discovered) store.registerRun(run);
      // An unmoved cursor is a no-op CAS, and parsePage rejects has_more with a
      // stalled next_sequence, so the turn ends here either way. Skipping it
      // keeps an idle second from costing a synchronous=FULL write transaction.
      if (page.nextSequence === after || !store.advanceGlobalCursor(runtimeIdentity, after, page.nextSequence) || !page.hasMore) break;
    }
  }
  function nextRuns(): TelemetryRun[] {
    const anchor = runAnchor;
    if (anchor) {
      // The store exposes only OFFSET paging, ordered by startedAt DESC,
      // traceId ASC. Seek past a stable sort key instead of blindly adding 64:
      // newer arrivals otherwise push old unfinished runs out of reach forever.
      // Exponential bracketing + binary search use at most 108 one-row probes
      // over the safe-integer offset domain, with no unbounded in-memory roster.
      const follows = (run: TelemetryRun | undefined) => !run || run.startedAt < anchor.startedAt
        || (run.startedAt === anchor.startedAt && run.traceId > anchor.traceId);
      let low = 0, high = Math.max(1, runOffset);
      while (!follows(store.runs(1, high)[0])) {
        if (high === Number.MAX_SAFE_INTEGER) throw new Error("Telemetry run scan exceeds supported offsets");
        low = high + 1; high = Math.min(Number.MAX_SAFE_INTEGER, high * 2);
      }
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        if (follows(store.runs(1, middle)[0])) high = middle;
        else low = middle + 1;
      }
      runOffset = low;
    }
    const runs = store.runs(RUNS_PER_TURN, runOffset);
    runAnchor = runs.length === RUNS_PER_TURN ? runs.at(-1) : undefined;
    runOffset = runAnchor ? runOffset + runs.length : 0;
    return runs;
  }
  async function drainTurn(): Promise<void> {
    try { await discover(); } catch (error) { report(error); }
    const runs = nextRuns();
    for (const run of runs) {
      if (run.runtimeIdentity !== runtimeIdentity) continue;
      // Attribution is missing only while the source is still unknown. An
      // already attributed run must not cost a resolve plus a registerRun write
      // transaction on every 1Hz cycle for as long as it is retained.
      if (resolveAttribution && run.source === "unknown") {
        try {
          const attribution = await resolveAttribution(run.publicRunId);
          if (attribution) store.registerRun({ ...run, ...attribution, runtimeIdentity, publicRunId: run.publicRunId });
        } catch (error) { report(error); }
      }
      // One page per run per turn, but only while another page could still add
      // something: a settled run is retired so steady-state load stops growing
      // with retained history. Each alias of a physical stream keeps its own
      // cursor and retires independently. Accepted trade-off: a source that
      // appends after reporting a terminal status at its own high-water mark is
      // never re-read, and a later purge cannot degrade an already complete run.
      if (settled(run)) continue;
      try {
        const after = store.cursor(run.traceId);
        const page = parseRunPage(await dispatch("runtime.coding.run_events", { run_id: run.publicRunId, after_sequence: after, limit: PAGE_SIZE }), after);
        if (page.latestSequence < run.latestSequence) markGap(run.traceId, "source_history_lost");
        store.ingestPage(run.traceId, page);
      } catch (error) {
        const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
        // Marking the permanent loss also retires the run, so this is reported
        // once per run rather than once per tick forever.
        if (code === "not_found" || code === "stale_run_event_sequence") markGap(run.traceId, code);
        report(error);
      }
    }
  }
  function drain(): Promise<void> {
    if (inFlight) return inFlight;
    if (stopped) return Promise.resolve();
    // Defer the turn until inFlight is assigned, including synchronous RPCs
    // and reentrant diagnostic callbacks.
    inFlight = Promise.resolve().then(drainTurn).catch(report).finally(() => { inFlight = undefined; });
    return inFlight;
  }
  function schedule(): void {
    if (!scheduling || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void drain().then(schedule);
    }, interval);
    timer.unref();
  }
  return {
    track(input): string {
      if (stopped) return "";
      try { return store.registerRun({ ...input, runtimeIdentity }); } catch (error) { report(error); return ""; }
    },
    drain,
    start(intervalMs = 1000): void {
      if (stopped || scheduling) return;
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2 ** 31 - 1) {
        report(new Error("Invalid telemetry collection interval")); return;
      }
      interval = intervalMs; scheduling = true; schedule();
    },
    async stop(): Promise<void> {
      stopped = true; scheduling = false;
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      await inFlight;
    },
  };
}
