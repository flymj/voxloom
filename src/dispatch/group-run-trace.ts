import type { TraceJson, TraceLevel, TraceStepInput } from "../trace/run-trace.ts";
import { RunTraceProjector } from "../trace/run-trace.ts";
import type { PersonalTraceStore } from "../trace/trace-store.ts";

/** The slice of the trace store the dispatcher needs. */
export type GroupTraceSink = Pick<PersonalTraceStore, "appendTo">;

const FLUSH_EVERY = 20;

/**
 * Step trace of one dispatcher-started run (group or direct conversation), stored per installation under the message's
 * correlation id. Steps are buffered and written in batches so tracing never slows the run: a trace that is never
 * committed (a message that needed no run) leaves no file. Best effort by contract; the store counts failed appends.
 */
export class GroupRunTrace {
  readonly #pending: TraceStepInput[] = [];
  readonly #projector = new RunTraceProjector();
  #committed = false;

  constructor(
    private readonly sink: GroupTraceSink | undefined,
    readonly installationId: string,
    readonly correlationId: string,
  ) {}

  /** Records a host step. Written at the next flush. */
  step(kind: string, title: string, detail?: Record<string, unknown>, level: TraceLevel = "info"): void {
    if (this.sink === undefined) return;
    this.#pending.push({ at: Date.now(), origin: "host", kind, level, title, ...(detail === undefined ? {} : { detail: detail as Record<string, TraceJson> }) });
    if (this.#committed && this.#pending.length >= FLUSH_EVERY) this.flush();
  }

  /** From the first flush on, later steps are written as they accumulate. */
  commit(): void { this.#committed = true; this.flush(); }

  /** One raw Runtime run-stream envelope (`RuntimeRunOptions.onEvent`): projected to `tool.*` / `model.*` steps. */
  runtimeEvent(envelope: unknown): void {
    if (this.sink === undefined) return;
    try { this.#pending.push(...this.#projector.push(envelope)); } catch { /* observation only */ }
    if (this.#committed && this.#pending.length >= FLUSH_EVERY) this.flush();
  }

  /** Emits the text of the model turn in progress, then writes everything pending. */
  flush(final = false): void {
    if (this.sink === undefined) return;
    if (final) this.#pending.push(...this.#projector.flush());
    if (this.#pending.length === 0) return;
    const steps = this.#pending.splice(0);
    this.sink.appendTo({ ownerKind: "installation", ownerId: this.installationId, fileId: this.correlationId }, steps, { correlationId: this.correlationId });
  }
}
