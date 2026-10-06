import { describe, expect, test } from "bun:test";
import { RunEventProducer, type ProducerBatch } from "../src/accounts/personal-tools/run-events/producer.ts";
function harness(mergeWindowMs = 0) {
  const sent: ProducerBatch[] = [];
  const p = new RunEventProducer({ taskId: "t", runRound: 1, mergeWindowMs, sink: async (b) => { sent.push(b); } });
  return { p, sent };
}
test("deltas merge inside window, resets and commits never merge", () => {
  const { p, sent } = harness(1000);
  p.push([{ kind: "body.delta", outputId: "o", delta: "a" }]);
  p.push([{ kind: "body.delta", outputId: "o", delta: "b" }]);
  p.push([{ kind: "body.reset", outputId: "o", reasonCode: "tool_turn" }]);
  p.push([{ kind: "body.delta", outputId: "o", delta: "c" }]);
  return p.flush().then(() => {
    const kinds = sent.flatMap(b => b.events.map(e => e.kind));
    expect(kinds).toEqual(["body.delta", "body.reset", "body.delta"]);
    expect(sent[0]!.events[0]!).toEqual({ kind: "body.delta", outputId: "o", delta: "ab" });
  });
});
test("unacked batches are retained for retransmit in order", () => {
  const { p } = harness();
  p.push([{ kind: "stage", code: "tool_batch" }]);
  p.push([{ kind: "question", text: "q" }]);
  return p.flush().then(() => {
    expect(p.pendingBatches()).toHaveLength(2);
    p.ackThrough(1);
    expect(p.pendingBatches().flatMap(b => b.events.map(e => e.kind))).toEqual(["question"]);
  });
});
test("checkpoint carries watermark, committed paragraphs and candidate", () => {
  const { p } = harness();
  p.push([{ kind: "body.start", outputId: "o" }, { kind: "body.delta", outputId: "o", delta: "hi" }]);
  p.commitText("o", "hi");
  p.push([{ kind: "body.commit", outputId: "o", text: "hi" }]);
  p.push([{ kind: "body.delta", outputId: "o2", delta: "x" }]);
  const cp = p.checkpoint()!;
  expect(cp.watermark).toBe(4);
  expect(cp.committed).toEqual({ o: "hi" });
  expect(cp.candidate).toEqual({ outputId: "o2", text: "x" });
});
