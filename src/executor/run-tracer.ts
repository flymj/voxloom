/**
 * Executor side of the step trace: projects one run's Runtime stream into steps, adds the executor's own
 * observations (why a dispatch or a run failed before the parent collapses it to `run_failed`), and pushes them to
 * the parent in small ordered batches over `run.trace`.
 *
 * Strictly observation: nothing here can fail, block or change a run. Sending is serialized, bounded in memory, and
 * every wait on the parent has a time limit. If the parent does not know `run.trace`, sending stops for the session.
 */
import { boundTraceStep, RunTraceProjector, TRACE_LIMITS, type TraceLevel, type TraceMasks, type TraceWireStep } from "../trace/run-trace.ts";

const QUEUE_MAX = 4_000;
/** Serialized bytes of one batch; far below the link's 1 MiB frame. */
const BATCH_BYTES = 256 * 1024;
const FLUSH_DELAY_MS = 150;

export interface RunTracerOptions {
  /** Rejects when the parent did not take the batch. */
  send: (steps: TraceWireStep[]) => Promise<void>;
  enabled: () => boolean;
  masks?: TraceMasks;
}

export class RunTracer {
  readonly #projector: RunTraceProjector;
  readonly #queue: TraceWireStep[] = [];
  #dropped = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #pumping: Promise<void> | null = null;
  constructor(private readonly options: RunTracerOptions) { this.#projector = new RunTraceProjector(options.masks ?? []); }

  /** One raw run-stream envelope from RuntimeHost.run's `onEvent`. */
  event(envelope: unknown): void {
    try { this.#enqueue(this.#projector.push(envelope) as TraceWireStep[]); } catch { /* observation only */ }
  }

  /** An observation of the executor itself. */
  note(kind: string, title: string, detail?: Record<string, unknown>, level: TraceLevel = "info"): void {
    try {
      const step = boundTraceStep({ at: Date.now(), origin: "executor", kind, level, title, ...(detail === undefined ? {} : { detail: detail as never }) }, this.options.masks ?? []);
      if (step !== null) this.#enqueue([...(this.#projector.flush() as TraceWireStep[]), step as TraceWireStep]);
    } catch { /* observation only */ }
  }

  /** Sends everything recorded so far and waits for the parent to take it, at most `timeoutMs`. Never rejects. */
  async flush(timeoutMs = 2_000): Promise<void> {
    try {
      this.#enqueue(this.#projector.flush() as TraceWireStep[]);
      if (this.#timer !== null) { clearTimeout(this.#timer); this.#timer = null; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.#pump(), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      if (timer !== undefined) clearTimeout(timer);
    } catch { /* observation only */ }
  }

  #enqueue(steps: TraceWireStep[]): void {
    if (steps.length === 0 || !this.options.enabled()) return;
    for (const step of steps) {
      if (this.#queue.length >= QUEUE_MAX) { this.#dropped += 1; continue; }
      this.#queue.push(step);
    }
    if (this.#timer === null && this.#pumping === null) {
      this.#timer = setTimeout(() => { this.#timer = null; void this.#pump(); }, FLUSH_DELAY_MS);
      (this.#timer as { unref?: () => void }).unref?.();
    }
  }

  #pump(): Promise<void> {
    this.#pumping ??= this.#drain().finally(() => { this.#pumping = null; });
    return this.#pumping;
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0 && this.options.enabled()) {
      const batch: TraceWireStep[] = [];
      let bytes = 0;
      if (this.#dropped > 0) {
        batch.push({ at: Date.now(), origin: "executor", kind: "trace.dropped", level: "warn", title: `执行服务丢弃了 ${this.#dropped} 个轨迹步骤（发送队列已满）` });
        this.#dropped = 0;
      }
      while (this.#queue.length > 0 && batch.length < TRACE_LIMITS.batchSteps) {
        const size = Buffer.byteLength(JSON.stringify(this.#queue[0]), "utf8");
        if (batch.length > 0 && bytes + size > BATCH_BYTES) break;
        batch.push(this.#queue.shift()!); bytes += size;
      }
      // A batch the parent refused is not retried: order matters more than completeness, and the run goes on.
      try { await this.options.send(batch); } catch { /* dropped */ }
    }
    if (!this.options.enabled()) this.#queue.length = 0;
  }
}
