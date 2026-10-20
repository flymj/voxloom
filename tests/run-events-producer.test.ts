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
test("flush delivers every queued barrier in order when the sink acknowledges inside the callback", async () => {
  const delivered: number[] = [];
  const p = new RunEventProducer({ taskId: "t", runRound: 1, sink: async batch => {
    const seq = batch.source[0]!.sourceSeq;
    delivered.push(seq);
    p.ackThrough(seq);
  } });
  for (let seq = 1; seq <= 12; seq++) p.push([{ kind: "question", text: `question ${seq}` }]);
  await p.flush();
  expect(delivered).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  expect(p.pendingBatches()).toHaveLength(0);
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

describe("complete bounded body text", () => {
  const long = `${"A".repeat(70_000)}END-MARKER`;

  test("merged deltas and an accepted empty commit keep text beyond 64 KiB", () => {
    const { p } = harness(1000);
    p.push([{ kind: "body.start", outputId: "o" }]);
    p.push([{ kind: "body.delta", outputId: "o", delta: long.slice(0, 35_000) }]);
    p.push([{ kind: "body.delta", outputId: "o", delta: long.slice(35_000) }]);
    const merged = p.pendingBatches()[1]!.events[0];
    expect(merged).toEqual({ kind: "body.delta", outputId: "o", delta: long });
    expect(p.checkpoint()?.candidate?.text).toBe(long);
    p.push([{ kind: "body.commit", outputId: "o", text: "" }]);
    expect(p.pendingBatches().at(-1)?.events[0]).toEqual({ kind: "body.commit", outputId: "o", text: long });
    expect(p.checkpoint()?.committed.o).toBe(long);
  });

  test("direct long delta and commit retain their tail", () => {
    const { p } = harness();
    p.push([{ kind: "body.delta", outputId: "o", delta: long }]);
    p.push([{ kind: "body.commit", outputId: "o", text: long }]);
    expect(p.pendingBatches().flatMap(batch => batch.events)).toEqual([
      { kind: "body.delta", outputId: "o", delta: long },
      { kind: "body.commit", outputId: "o", text: long },
    ]);
  });

  test("a restored long candidate settles to a complete commit", () => {
    const { p } = harness();
    p.restore({ watermark: 3, committed: { prior: "earlier paragraph" }, candidate: { outputId: "o", text: long } });
    p.push([{ kind: "body.commit", outputId: "o", text: "" }]);
    expect(p.pendingBatches()[0]?.events[0]).toEqual({ kind: "body.commit", outputId: "o", text: long });
    expect(p.checkpoint()?.committed).toEqual({ prior: "earlier paragraph", o: long });
  });

  test.each(["body.delta", "body.commit"] as const)("over-limit %s is rejected without consuming state or sequence", kind => {
    const { p } = harness();
    p.push([{ kind: "stage", code: "run_started" }]);
    const before = p.checkpoint();
    const text = `${"X".repeat(1_048_576)}EXCESS`;
    const event = kind === "body.delta" ? { kind, outputId: "o", delta: text } : { kind, outputId: "o", text };
    expect(() => p.push([event])).toThrow("run_event_body_limit");
    expect(p.checkpoint()).toEqual(before);
    expect(p.pendingBatches()).toHaveLength(1);
    p.push([{ kind: "body.commit", outputId: "o", text: "complete" }]);
    expect(p.pendingBatches()[1]?.source[0]?.sourceSeq).toBe(2);
  });

  test("accumulated delta overflow keeps the last fully admitted body and batch", () => {
    const { p } = harness(1000);
    const admitted = "A".repeat(1_048_576);
    p.push([{ kind: "body.delta", outputId: "o", delta: admitted.slice(0, 524_288) }]);
    p.push([{ kind: "body.delta", outputId: "o", delta: admitted.slice(524_288) }]);
    const before = p.checkpoint();
    expect(() => p.push([{ kind: "body.delta", outputId: "o", delta: "EXCESS" }])).toThrow("run_event_body_limit");
    expect(p.checkpoint()).toEqual(before);
    expect(p.pendingBatches()[0]?.events[0]).toEqual({ kind: "body.delta", outputId: "o", delta: admitted });
    p.push([{ kind: "body.commit", outputId: "o", text: "" }]);
    expect(p.checkpoint()?.committed.o).toBe(admitted);
  });

  test("committed paragraphs and candidates share a finite retained-text budget", () => {
    const { p } = harness();
    const paragraph = "A".repeat(1_048_576);
    for (const outputId of ["a", "b", "c", "d"]) p.push([{ kind: "body.commit", outputId, text: paragraph }]);
    const before = p.checkpoint();
    expect(() => p.push([{ kind: "body.delta", outputId: "candidate", delta: "EXCESS" }])).toThrow("run_event_body_limit");
    expect(() => p.commitText("e", "EXCESS")).toThrow("run_event_body_limit");
    expect(p.checkpoint()).toEqual(before);
    p.commitText("a", "replacement");
    p.push([{ kind: "body.delta", outputId: "candidate", delta: "fits" }]);
    expect(p.checkpoint()?.candidate?.text).toBe("fits");
  });

  test("reset releases the admitted candidate budget", () => {
    const { p } = harness();
    const paragraph = "A".repeat(1_048_576);
    for (const outputId of ["a", "b", "c"]) p.commitText(outputId, paragraph);
    p.push([{ kind: "body.delta", outputId: "candidate", delta: paragraph }]);
    p.push([{ kind: "body.reset", outputId: "candidate", reasonCode: "tool_turn" }]);
    p.push([{ kind: "body.delta", outputId: "fresh", delta: paragraph }]);
    expect(p.checkpoint()?.candidate?.text).toBe(paragraph);
  });

  test("over-limit commitText and checkpoint restore preserve current state", () => {
    const { p } = harness();
    p.push([{ kind: "body.commit", outputId: "kept", text: "complete" }]);
    const before = p.checkpoint();
    const oversized = "X".repeat(1_048_577);
    expect(() => p.commitText("kept", oversized)).toThrow("run_event_body_limit");
    expect(() => p.restore({ watermark: 9, committed: {}, candidate: { outputId: "o", text: oversized } })).toThrow("run_event_body_limit");
    expect(() => p.restore({ watermark: 9, committed: { o: oversized }, candidate: null })).toThrow("run_event_body_limit");
    const paragraph = "A".repeat(1_048_576);
    expect(() => p.restore({ watermark: 9, committed: { a: paragraph, b: paragraph, c: paragraph, d: paragraph }, candidate: { outputId: "o", text: "EXCESS" } })).toThrow("run_event_body_limit");
    expect(p.checkpoint()).toEqual(before);
  });
});
test("public tool-turn commentary settles before the next turn and remains separate from the final answer", async () => {
  const { projectRunEnvelope, projectOutputEvent } = await import("../src/accounts/personal-tools/run-events/projection.ts");
  const { p, sent } = harness();
  p.push(projectOutputEvent({kind:"started",outputId:"turn-1",sequence:1,occurredAt:1}));
  p.push(projectOutputEvent({kind:"delta",outputId:"turn-1",sequence:2,occurredAt:1,delta:"已找到机器，接下来验证连接。"}));
  p.push(projectRunEnvelope({type:"run.output.progress",data:{output_id:"turn-1"}}));
  p.push(projectRunEnvelope({type:"tool.requested",data:{args:{secret:"NEVER_SHOW"}}}));
  p.push(projectRunEnvelope({type:"tool.completed"}));
  p.push(projectRunEnvelope({type:"model.requested"}));
  p.push(projectOutputEvent({kind:"started",outputId:"turn-2",sequence:3,occurredAt:2}));
  p.push(projectOutputEvent({kind:"delta",outputId:"turn-2",sequence:4,occurredAt:2,delta:"验证完成。"}));
  p.push(projectOutputEvent({kind:"accepted",outputId:"turn-2",sequence:5,occurredAt:2}));
  await p.flush();
  const events=sent.flatMap(batch=>batch.events);
  expect(events).toContainEqual({kind:"body.commit",outputId:"turn-1",text:"已找到机器，接下来验证连接。",purpose:"progress"});
  expect(events).toContainEqual({kind:"body.commit",outputId:"turn-2",text:"验证完成。"});
  expect(events).toContainEqual({kind:"stage",code:"reply_started"});
  expect(JSON.stringify(events)).not.toContain("NEVER_SHOW");
});
