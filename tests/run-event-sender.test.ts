import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventSender, type RunEventBatch } from "../src/executor/run-event-sender.ts";
import { LinkError } from "../src/executor/link-protocol.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
import type { UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";

const turn = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function clock() {
  let now = 0, next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    clock: () => now,
    schedule(fn: () => void, ms: number) { const id = ++next; timers.set(id, { at: now + ms, fn }); return () => { timers.delete(id); }; },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const nextTimer = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (nextTimer === undefined) break;
        now = nextTimer[1].at; timers.delete(nextTimer[0]); nextTimer[1].fn(); await turn();
      }
      now = target; await turn();
    },
  };
}

test("final flush releases at its deadline while a retry backoff is pending", async () => {
  const time = clock();
  const sender = new RunEventSender({ ...time, runRound: 2, retryDelayMs: 10_000, flushTimeoutMs: 100,
    send: async () => { throw new Error("synthetic_disk_unavailable"); } });
  void sender.send([{ kind: "stage", code: "tool_batch" }]); await turn();
  let flushed = false;
  void sender.flush().then(() => { flushed = true; });
  await time.advance(100);
  expect(flushed).toBe(true);
  expect(sender.deliveryLoss).toEqual({ state: "lost", runRound: 2, batchSeq: 1, reasonCode: "run_event_delivery_lost" });
});

test("stalled requests are aborted and exhaust bounded retries without sending a later payload", async () => {
  const time = clock(), signals: AbortSignal[] = [], attempts: RunEventBatch[] = [];
  const sender = new RunEventSender({ ...time, runRound: 4, maxAttempts: 3, attemptTimeoutMs: 100, retryDelayMs: 10,
    send: async (batch, options) => { attempts.push(batch); signals.push(options.signal); return new Promise<never>(() => {}); } });
  const pending = sender.send([{ kind: "body.delta", outputId: "o", delta: "retained" }]); await turn();
  await time.advance(400); await pending;
  await sender.send([{ kind: "body.commit", outputId: "o", text: "later" }]);
  expect(attempts).toHaveLength(3);
  expect(attempts.every(batch => batch.batchSeq === 1 && batch.events[0]?.kind === "body.delta"
    && batch.events[0].delta === "retained")).toBe(true);
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(sender.deliveryLoss?.batchSeq).toBe(1);
});

test("lost ACK retries cannot duplicate persisted events or overtake the original batch", async () => {
  const root = mkdtempSync(join(tmpdir(), "sender-log-"));
  try {
    const log = new RunEventLog(root);
    const sink = new ParentEventSink({ log, taskId: "t", userId: "u", isTerminal: () => false });
    const attempts: number[] = [];
    const sender = new RunEventSender({ runRound: 1, retryDelayMs: 0,
      send: async batch => {
        attempts.push(batch.batchSeq);
        await sink.accept({ source: batch.events.map((_, index) => ({ taskId: "t", runRound: 1, sourceSeq: batch.batchSeq * 32 + index })), events: batch.events });
        if (attempts.length <= 2) throw new Error("synthetic_ack_lost");
      } });
    const first = sender.send([{ kind: "body.start", outputId: "o" }, { kind: "body.delta", outputId: "o", delta: "a" }]);
    const second = sender.send([{ kind: "body.reset", outputId: "o", reasonCode: "tool_turn" }, { kind: "body.commit", outputId: "o", text: "b" }]);
    await Promise.all([first, second, sender.flush()]);
    expect(attempts).toEqual([1, 1, 1, 2]);
    expect(log.readPage("t", 0, 10).events.map(item => item.event)).toEqual([
      { kind: "body.start", outputId: "o" }, { kind: "body.delta", outputId: "o", delta: "a" },
      { kind: "body.reset", outputId: "o", reasonCode: "tool_turn" }, { kind: "body.commit", outputId: "o", text: "b" },
    ]);
    expect(sender.deliveryLoss).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unknown method explicitly stops events for an old parent without declaring stream loss", async () => {
  let attempts = 0;
  const sender = new RunEventSender({ runRound: 1, send: async () => { attempts++; throw new LinkError("link_method_unknown"); } });
  await sender.send([{ kind: "stage", code: "run_started" }]);
  await sender.send([{ kind: "body.commit", outputId: "o", text: "complete" }]);
  await sender.flush();
  expect(attempts).toBe(1);
  expect(sender.deliveryLoss).toBeUndefined();
});

test("queue overflow reports loss and rejects all following batches instead of substituting a payload", async () => {
  const gate = Promise.withResolvers<void>(), attempts: RunEventBatch[] = [];
  const sender = new RunEventSender({ runRound: 1, maxQueuedEvents: 2,
    send: async batch => { attempts.push(batch); await gate.promise; } });
  const first = sender.send([{ kind: "body.start", outputId: "o" }]); await turn();
  const second = sender.send([{ kind: "body.delta", outputId: "o", delta: "a" }, { kind: "body.commit", outputId: "o", text: "a" }]);
  await Promise.all([first, second, sender.flush()]);
  gate.resolve(); await turn();
  expect(attempts).toEqual([{ runRound: 1, batchSeq: 1, events: [{ kind: "body.start", outputId: "o" }] }]);
  expect(sender.deliveryLoss?.reasonCode).toBe("run_event_delivery_lost");
});

test("batching bounds both event count and escaped UTF-8 bytes while preserving caller snapshots", async () => {
  const batches: RunEventBatch[] = [];
  const sender = new RunEventSender({ runRound: 1, send: async batch => { batches.push(batch); } });
  const original: UserRunEvent = { kind: "stage", code: "tool_batch" };
  const events: UserRunEvent[] = [original, ...Array.from({ length: 32 }, (): UserRunEvent => ({ kind: "stage", code: "tool_batch" }))];
  const sending = sender.send(events);
  original.code = "reply_started";
  await sending;
  expect(batches.map(batch => [batch.batchSeq, batch.events.length])).toEqual([[1, 32], [2, 1]]);
  expect(batches[0]!.events[0]).toEqual({ kind: "stage", code: "tool_batch" });
  const large = "\u0001".repeat(1_048_576);
  await sender.send([{ kind: "body.commit", outputId: "o", text: large }, { kind: "body.commit", outputId: "p", text: "x".repeat(1_048_576) }]);
  expect(batches.slice(2).map(batch => batch.events.length)).toEqual([1, 1]);
  expect(batches.slice(2).every(batch => Buffer.byteLength(JSON.stringify(batch), "utf8") < 8 * 1024 * 1024)).toBe(true);
  expect(sender.deliveryLoss).toBeUndefined();
});

test("the byte queue limit and a failed diagnostic still resolve without transport or execution failure", async () => {
  let attempts = 0;
  const sender = new RunEventSender({ runRound: 1, maxQueuedBytes: 1,
    onLoss: () => { throw new Error("synthetic_diagnostic_failure"); },
    send: async () => { attempts++; } });
  await sender.send([{ kind: "stage", code: "run_started" }]);
  await sender.flush();
  expect(attempts).toBe(0);
  expect(sender.deliveryLoss?.reasonCode).toBe("run_event_delivery_lost");
});
