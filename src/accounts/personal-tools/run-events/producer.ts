import { isMergeable, type BodyCheckpoint, type SourceIdentity, type UserRunEvent } from "./model.ts";

export interface ProducerBatch {
  source: SourceIdentity[];
  events: UserRunEvent[];
}

interface QueueEntry {
  batch: ProducerBatch;
  sent: boolean;
}

interface MergeState {
  entry: QueueEntry;
  openedAt: number;
  kind: "body.delta" | "stage";
  outputId: string | null;
}

export interface RunEventProducerOptions {
  taskId: string;
  runRound: number;
  sink: (batch: ProducerBatch) => Promise<void>;
  now?: () => number;
  mergeWindowMs?: number;
}

export class RunEventProducer {
  readonly #taskId: string;
  readonly #runRound: number;
  readonly #sink: (batch: ProducerBatch) => Promise<void>;
  readonly #now: () => number;
  readonly #mergeWindowMs: number;
  #nextSeq = 1;
  #queue: QueueEntry[] = [];
  #merge: MergeState | null = null;
  #committed = new Map<string, string>();
  #candidates = new Map<string, string>();
  #candidateOrder: string[] = [];

  constructor(opts: RunEventProducerOptions) {
    this.#taskId = opts.taskId;
    this.#runRound = opts.runRound;
    this.#sink = opts.sink;
    this.#now = opts.now ?? (() => Date.now());
    this.#mergeWindowMs = opts.mergeWindowMs ?? 1000;
  }

  push(events: UserRunEvent[]): void {
    for (const raw of events) {
      const event = this.#settle(this.#bound(raw));
      this.#track(event);
      this.#batch(event);
    }
  }

  async flush(): Promise<void> {
    this.#merge = null;
    for (const entry of this.#queue) {
      if (entry.sent) continue;
      entry.sent = true;
      try {
        await this.#sink(entry.batch);
      } catch (err) {
        entry.sent = false;
        throw err;
      }
    }
  }

  pendingBatches(): ProducerBatch[] {
    return this.#queue.map((entry) => entry.batch);
  }

  ackThrough(sourceSeq: number): void {
    for (;;) {
      const head = this.#queue[0];
      if (head === undefined || this.#maxSeq(head.batch) > sourceSeq) break;
      this.#queue.shift();
    }
  }

  checkpoint(): BodyCheckpoint | null {
    const watermark = this.#nextSeq - 1;
    if (watermark === 0 && this.#committed.size === 0 && this.#candidateOrder.length === 0) return null;
    const lastId = this.#candidateOrder.at(-1);
    return {
      watermark,
      committed: Object.fromEntries(this.#committed),
      candidate: lastId === undefined ? null : { outputId: lastId, text: this.#candidates.get(lastId) ?? "" },
    };
  }

  restore(cp: BodyCheckpoint): void {
    this.#nextSeq = cp.watermark + 1;
    this.#committed = new Map(Object.entries(cp.committed));
    this.#candidates = new Map();
    this.#candidateOrder = [];
    if (cp.candidate !== null) {
      this.#candidates.set(cp.candidate.outputId, cp.candidate.text);
      this.#candidateOrder.push(cp.candidate.outputId);
    }
    this.#merge = null;
  }

  commitText(outputId: string, text: string): void {
    this.#committed.set(outputId, text);
    this.#candidates.delete(outputId);
    this.#candidateOrder = this.#candidateOrder.filter((id) => id !== outputId);
  }

  #bound(event: UserRunEvent): UserRunEvent {
    if (event.kind === "body.delta" && event.delta.length > 65_536) return { ...event, delta: event.delta.slice(0, 65_536) };
    if (event.kind === "body.commit" && event.text.length > 65_536) return { ...event, text: event.text.slice(0, 65_536) };
    if (event.kind === "question" && event.text.length > 6_000) return { ...event, text: event.text.slice(0, 6_000) };
    return event;
  }

  #settle(event: UserRunEvent): UserRunEvent {
    if (event.kind === "body.commit" && event.text === "") {
      const full = this.#committed.get(event.outputId) ?? this.#candidates.get(event.outputId) ?? "";
      return { ...event, text: full };
    }
    return event;
  }

  #track(event: UserRunEvent): void {
    if (event.kind === "body.delta") {
      this.#candidates.set(event.outputId, (this.#candidates.get(event.outputId) ?? "") + event.delta);
      this.#touch(event.outputId);
    } else if (event.kind === "body.reset") {
      this.#candidates.set(event.outputId, "");
      this.#touch(event.outputId);
    } else if (event.kind === "body.commit") {
      this.#committed.set(event.outputId, event.text);
      this.#candidates.delete(event.outputId);
      this.#candidateOrder = this.#candidateOrder.filter((id) => id !== event.outputId);
    }
  }

  #touch(outputId: string): void {
    this.#candidateOrder = this.#candidateOrder.filter((id) => id !== outputId);
    this.#candidateOrder.push(outputId);
  }

  #batch(event: UserRunEvent): void {
    const mergeKind = isMergeable(event) ? (event.kind as "body.delta" | "stage") : null;
    if (mergeKind !== null && this.#merge !== null) {
      const m = this.#merge;
      const withinWindow = this.#mergeWindowMs > 0 && this.#now() - m.openedAt <= this.#mergeWindowMs;
      const compatible = m.kind === mergeKind && (mergeKind === "stage" || (event.kind === "body.delta" && m.outputId === event.outputId));
      if (withinWindow && compatible) {
        const last = m.entry.batch.events.at(-1);
        if (mergeKind === "body.delta" && last?.kind === "body.delta" && event.kind === "body.delta") {
          last.delta = (last.delta + event.delta).slice(0, 65_536);
          return;
        }
        if (mergeKind === "stage" && last?.kind === "stage" && event.kind === "stage") {
          last.code = event.code;
          return;
        }
      }
    }
    this.#openBatch(event);
  }

  #openBatch(event: UserRunEvent): void {
    const sourceSeq = this.#nextSeq++;
    const entry: QueueEntry = {
      batch: {
        source: [{ taskId: this.#taskId, runRound: this.#runRound, sourceSeq }],
        events: [event],
      },
      sent: false,
    };
    this.#queue.push(entry);
    this.#merge = isMergeable(event)
      ? {
          entry,
          openedAt: this.#now(),
          kind: event.kind as "body.delta" | "stage",
          outputId: event.kind === "body.delta" ? event.outputId : null,
        }
      : null;
  }

  #maxSeq(batch: ProducerBatch): number {
    return batch.source.at(-1)?.sourceSeq ?? 0;
  }
}
