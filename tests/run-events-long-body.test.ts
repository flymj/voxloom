import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
import { RunEventProducer } from "../src/accounts/personal-tools/run-events/producer.ts";
import { eventPage, foldPage, initialStreamState } from "../src/admin/console/client/features/personal-tasks/event-stream.ts";
import { FrameDecoder, encodeMessage } from "../src/executor/link-protocol.ts";
import { linkSchemas } from "../src/executor/link-server.ts";
import { createHarness } from "./helpers/scripted-event-source.ts";

test.each(["accumulated", "direct"])("complete %s long body survives log reopen and console replay", async mode => {
  const root = mkdtempSync(join(tmpdir(), "run-event-full-body-"));
  try {
    const log = new RunEventLog(root);
    const sink = new ParentEventSink({ log, taskId: "t", userId: "u", isTerminal: () => false });
    const p = new RunEventProducer({ taskId: "t", runRound: 1, mergeWindowMs: 1000, sink: batch => sink.accept(batch).then(() => {}) });
    const text = `${"A".repeat(70_000)}END-MARKER`;
    if (mode === "accumulated") {
      p.push([{ kind: "body.start", outputId: "o" }]);
      p.push([{ kind: "body.delta", outputId: "o", delta: text.slice(0, 35_000) }]);
      p.push([{ kind: "body.delta", outputId: "o", delta: text.slice(35_000) }]);
      p.push([{ kind: "body.commit", outputId: "o", text: "" }]);
    } else p.push([{ kind: "body.commit", outputId: "o", text }]);
    await p.flush();
    await sink.writeTerminal("completed", { producerDrained: true, resultOutputId: "o" });
    const reopened = new RunEventLog(root);
    const page = reopened.readPage("t", 0, 10);
    expect(reopened.finalBody("t")).toBe(text);
    const parsed = eventPage(JSON.parse(JSON.stringify({ events: page.events, next: page.next })));
    const state = foldPage(initialStreamState(), parsed.events);
    expect(state.terminal?.resultText).toBe(text);
    expect(state.terminal?.resultText?.endsWith("END-MARKER")).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("long admitted body retains the card tail and its full-text entry", async () => {
  const h = createHarness();
  try {
    const text = `${"A".repeat(70_000)}END-MARKER`;
    h.task.push([{ kind: "body.commit", outputId: "o", text }]);
    await h.task.drain();
    h.clock.advance(2000);
    await h.settle();
    const content = h.adapterCalls().at(-1)?.content ?? "";
    expect(content).toContain("END-MARKER");
    expect(content).toContain("全文：");
    expect(content.length).toBeLessThanOrEqual(2100);
    expect(h.consoleLog().finalBody(h.task.taskId)).toBe(text);
  } finally { h.close(); }
});

test.each(["body.delta", "body.commit"] as const)("executor wire admits complete long %s and rejects body overflow", kind => {
  const text = `${"A".repeat(70_000)}END-MARKER`;
  const event = (value: string) => kind === "body.delta" ? { kind, outputId: "o", delta: value } : { kind, outputId: "o", text: value };
  const params = (value: string) => ({ runRef: "r", runRound: 1, batchSeq: 1, events: [event(value)] });
  expect(linkSchemas.eventsParams.parse(params(text)).events[0]).toEqual(event(text));
  expect(linkSchemas.eventsParams.safeParse(params("A".repeat(1_048_576))).success).toBe(true);
  expect(linkSchemas.eventsParams.safeParse(params("A".repeat(1_048_577))).success).toBe(false);
});

test.each(["界", "\u0000"])("executor frame can carry an admitted body even with multi-byte or escaped characters", character => {
  const text = character.repeat(1_048_576);
  const params = linkSchemas.eventsParams.parse({ runRef: "r", runRound: 1, batchSeq: 1, events: [{ kind: "body.commit", outputId: "o", text }] });
  const frame = encodeMessage({ type: "call", id: 1, method: "run.events", params, deadlineAt: null });
  const decoder = new FrameDecoder();
  decoder.push(frame);
  const message = decoder.next();
  expect(message?.type).toBe("call");
  if (message?.type !== "call") throw new Error("missing call");
  expect(linkSchemas.eventsParams.parse(message.params).events[0]).toEqual({ kind: "body.commit", outputId: "o", text });
});

test("executor final result uses the same admitted full-text cap", () => {
  const text = `${"A".repeat(1_048_566)}END-MARKER`;
  expect(linkSchemas.final.parse({ status: "completed", resultText: text }).resultText).toBe(text);
  expect(linkSchemas.final.safeParse({ status: "completed", resultText: `${text}EXCESS` }).success).toBe(false);
});
