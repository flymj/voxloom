import { RunEventLog, type AppendItem } from "./log-store.ts";
import type { LoggedEvent, SourceIdentity, TerminalCode, UserRunEvent } from "./model.ts";
import type { ProducerBatch } from "./producer.ts";

export interface ParentEventSinkOptions {
  log: RunEventLog;
  taskId: string;
  userId: string;
  isTerminal: () => boolean;
}

/**
 * Parent-process sink of one task's run-event stream. Appends are serialised per sink; producer batches are
 * acknowledged only once the shared log append landed, a failed write surfaces as RunEventLogWriteError and leaves
 * the batch unacked for retransmit. Events the parent itself authors (status/question/terminal) are written
 * directly with their own source identity, in the same serial order.
 */
export class ParentEventSink {
  readonly #log: RunEventLog;
  readonly #taskId: string;
  readonly #userId: string;
  readonly #isTerminal: () => boolean;
  #tail: Promise<void> = Promise.resolve();

  constructor(opts: ParentEventSinkOptions) {
    this.#log = opts.log;
    this.#taskId = opts.taskId;
    this.#userId = opts.userId;
    this.#isTerminal = opts.isTerminal;
  }

  async accept(batch: ProducerBatch): Promise<void> {
    const items: AppendItem[] = batch.events.map((event, i) => ({
      source: batch.source[i] ?? { taskId: this.#taskId, runRound: 0, sourceSeq: i + 1 },
      event,
    }));
    await this.#enqueue(() => { this.#log.appendBatch(this.#taskId, this.#userId, this.#terminalFlag(batch.events), items); });
  }

  async writeParentEvent(event: UserRunEvent, source: SourceIdentity): Promise<LoggedEvent> {
    return this.#enqueue(() => this.#log.appendBatch(this.#taskId, this.#userId, this.#terminalFlag([event]), [{ source, event }])[0]!);
  }

  async writeTerminal(code: TerminalCode, opts: { producerDrained: boolean; resultOutputId?: string | undefined }): Promise<LoggedEvent> {
    if (!opts.producerDrained && code !== "stream_lost") throw new Error("terminal_before_drain");
    return this.#enqueue(() => {
      const existing = this.#existingTerminal();
      if (existing !== null) return existing;
      const event: UserRunEvent = { kind: "terminal", code, ...(opts.resultOutputId === undefined ? {} : { resultOutputId: opts.resultOutputId }) };
      return this.#log.appendBatch(this.#taskId, this.#userId, this.#terminalFlag([event]), [{ source: { taskId: this.#taskId, runRound: 0, sourceSeq: 0 }, event }])[0]!;
    });
  }

  /** The service publishes the authoritative result and terminal in one serialized append, before retirement. */
  async writeFinal(code: TerminalCode, opts: { taskStatus: "completed" | "failed" | "cancelled"; text: string | null; outputId?: string; reasonCode?: string; modelFailureLine?: string | null }): Promise<LoggedEvent> {
    return this.#enqueue(() => {
      const existing = this.#existingTerminal();
      if (existing !== null) return existing;
      const source = { taskId: this.#taskId, runRound: 0, sourceSeq: 0 };
      const items: AppendItem[] = [];
      const outputId = opts.outputId ?? "result";
      if (opts.text !== null) items.push({ source, event: { kind: "body.commit", outputId, text: opts.text } });
      items.push({ source, event: { kind: "terminal", code, ...(opts.reasonCode === undefined ? {} : { reasonCode: opts.reasonCode }), ...(opts.modelFailureLine == null ? {} : { modelFailureLine: opts.modelFailureLine }), ...(opts.text === null ? {} : { resultOutputId: outputId }) } });
      return this.#log.appendBatch(this.#taskId, this.#userId, true, items, opts.taskStatus).at(-1)!;
    });
  }

  /** A terminal event is always the last one appended, so the tail page of one log read settles whether this task already ended. */
  #existingTerminal(): LoggedEvent | null {
    const page = this.#log.readPage(this.#taskId, 0, Number.MAX_SAFE_INTEGER);
    const last = page.events[page.events.length - 1];
    return last !== undefined && last.event.kind === "terminal" ? last : null;
  }

  async #enqueue<T>(fn: () => T): Promise<T> {
    const next = this.#tail.then(fn, fn);
    this.#tail = next.then(() => undefined, () => undefined);
    return next;
  }

  #terminalFlag(events: UserRunEvent[]): boolean {
    return this.#isTerminal() || events.some((e) => e.kind === "terminal");
  }
}
