import type { UserRunEvent } from "../accounts/personal-tools/run-events/model.ts";
import { LinkError } from "./link-protocol.ts";

export interface RunEventBatch { runRound: number; batchSeq: number; events: UserRunEvent[] }
export interface RunEventDeliveryLoss {
  state: "lost";
  runRound: number;
  batchSeq: number;
  reasonCode: "run_event_delivery_lost";
}
export interface RunEventSenderOptions {
  runRound: number;
  send: (batch: RunEventBatch, options: { signal: AbortSignal; deadlineAt: number }) => Promise<unknown>;
  onLoss?: (loss: RunEventDeliveryLoss) => void;
  maxAttempts?: number;
  attemptTimeoutMs?: number;
  retryDelayMs?: number;
  flushTimeoutMs?: number;
  maxQueuedEvents?: number;
  maxQueuedBytes?: number;
  /** Clock and cancellable timers also allow deterministic fault injection. */
  clock?: () => number;
  schedule?: (fn: () => void, ms: number) => () => void;
}
interface QueuedBatch { events: UserRunEvent[]; bytes: number; batch: RunEventBatch | null }
const BATCH_MAX_BYTES = 7 * 1024 * 1024;
const schedule = (fn: () => void, ms: number) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); };

/**
 * One execution round's ordered, bounded event sender. A sequence identifies the same immutable payload until
 * the parent acknowledges it. Exhausted retries stop the stream explicitly, allowing execution to finish.
 * Only an unknown method selects the old-parent compatibility path.
 */
export class RunEventSender {
  readonly #queue: QueuedBatch[] = [];
  readonly #schedule: NonNullable<RunEventSenderOptions["schedule"]>;
  #state: "active" | "legacy" | "lost" = "active";
  #nextSeq = 1;
  #queuedEvents = 0;
  #queuedBytes = 0;
  #pumping: Promise<void> | null = null;
  #abortAttempt: AbortController | null = null;
  #cancelRetry: (() => void) | null = null;
  #wakeRetry: (() => void) | null = null;
  #loss: RunEventDeliveryLoss | undefined;

  constructor(private readonly options: RunEventSenderOptions) { this.#schedule = options.schedule ?? schedule; }

  get deliveryLoss(): RunEventDeliveryLoss | undefined { return this.#loss; }
  get legacyParent(): boolean { return this.#state === "legacy"; }
  /** A final result outside the admitted body bound cannot be represented as an authoritative prefix. */
  markLost(): void { this.#lose(); }

  send(events: UserRunEvent[]): Promise<void> {
    if (this.#state !== "active" || events.length === 0) return this.#waitUntilIdle();
    if (this.#queuedEvents + events.length > (this.options.maxQueuedEvents ?? 1024)) {
      this.#lose(); return this.#waitUntilIdle();
    }
    const chunks: QueuedBatch[] = [];
    let chunk: QueuedBatch = { events: [], bytes: 2, batch: null };
    let incomingBytes = 0;
    for (const event of events) {
      const copy = Object.freeze({ ...event }) as UserRunEvent;
      const bytes = Buffer.byteLength(JSON.stringify(copy), "utf8") + 1;
      if (bytes + 2 > BATCH_MAX_BYTES) { this.#lose(); return this.#waitUntilIdle(); }
      if (chunk.events.length === 32 || chunk.bytes + bytes > BATCH_MAX_BYTES) {
        Object.freeze(chunk.events); chunks.push(chunk); incomingBytes += chunk.bytes;
        chunk = { events: [], bytes: 2, batch: null };
      }
      chunk.events.push(copy); chunk.bytes += bytes;
    }
    Object.freeze(chunk.events); chunks.push(chunk); incomingBytes += chunk.bytes;
    if (this.#queuedBytes + incomingBytes > (this.options.maxQueuedBytes ?? 16 * 1024 * 1024)) {
      this.#lose(); return this.#waitUntilIdle();
    }
    this.#queue.push(...chunks); this.#queuedEvents += events.length; this.#queuedBytes += incomingBytes;
    return this.#waitUntilIdle();
  }

  /** Final drain has a total budget, including a stalled transport. It never rejects or changes the run result. */
  async flush(): Promise<void> {
    const cancel = this.#schedule(() => this.#lose(), this.options.flushTimeoutMs ?? 10_000);
    try { await this.#waitUntilIdle(); } finally { cancel(); }
  }

  async #waitUntilIdle(): Promise<void> {
    while (this.#state === "active" && this.#queue.length > 0) {
      this.#pumping ??= Promise.resolve().then(() => this.#drain()).finally(() => { this.#pumping = null; });
      await this.#pumping;
    }
  }

  async #drain(): Promise<void> {
    while (this.#state === "active" && this.#queue.length > 0) {
      const head = this.#queue[0]!;
      head.batch ??= Object.freeze({ runRound: this.options.runRound, batchSeq: this.#nextSeq, events: head.events });
      let acknowledged = false;
      for (let attempt = 1; this.#state === "active" && attempt <= (this.options.maxAttempts ?? 5); attempt++) {
        try { await this.#attempt(head.batch); acknowledged = true; break; }
        catch (error) {
          if (error instanceof LinkError && error.code === "link_method_unknown") { this.#stop("legacy"); return; }
          if (attempt < (this.options.maxAttempts ?? 5) && this.#state === "active") {
            await new Promise<void>(resolve => {
              this.#wakeRetry = resolve;
              this.#cancelRetry = this.#schedule(() => {
                this.#wakeRetry = null; this.#cancelRetry = null; resolve();
              }, this.options.retryDelayMs ?? 250);
            });
          }
        }
      }
      if (this.#state !== "active") return;
      if (!acknowledged) { this.#lose(); return; }
      this.#nextSeq += 1;
      this.#queue.shift(); this.#queuedEvents -= head.events.length; this.#queuedBytes -= head.bytes;
    }
  }

  async #attempt(batch: RunEventBatch): Promise<void> {
    const controller = new AbortController();
    this.#abortAttempt = controller;
    const timeoutMs = this.options.attemptTimeoutMs ?? 2_000;
    let cancel = () => {};
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new LinkError("link_deadline_exceeded")), { once: true });
      cancel = this.#schedule(() => controller.abort(), timeoutMs);
    });
    try {
      await Promise.race([
        Promise.resolve().then(() => this.options.send(batch, {
          signal: controller.signal, deadlineAt: (this.options.clock ?? Date.now)() + timeoutMs,
        })), aborted,
      ]);
    } finally { cancel(); if (this.#abortAttempt === controller) this.#abortAttempt = null; }
  }

  #lose(): void {
    if (this.#state !== "active") return;
    this.#loss = Object.freeze({ state: "lost", runRound: this.options.runRound,
      batchSeq: this.#queue[0]?.batch?.batchSeq ?? this.#nextSeq, reasonCode: "run_event_delivery_lost" });
    this.#stop("lost");
    try { this.options.onLoss?.(this.#loss); } catch { /* observation cannot fail execution */ }
  }

  #stop(state: "legacy" | "lost"): void {
    this.#state = state; this.#abortAttempt?.abort();
    this.#cancelRetry?.(); this.#cancelRetry = null;
    this.#wakeRetry?.(); this.#wakeRetry = null;
    this.#queue.length = 0; this.#queuedEvents = 0; this.#queuedBytes = 0;
  }
}
