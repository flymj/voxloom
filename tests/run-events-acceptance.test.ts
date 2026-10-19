import { expect, test } from "bun:test";
import { STAGE_TEXT } from "../src/accounts/personal-tools/run-events/model.ts";
import { createHarness } from "./helpers/scripted-event-source.ts";

const updates = (calls: { op: string }[]): number => calls.filter((c) => c.op === "update").length;
const finals = (calls: { op: string }[]): number => calls.filter((c) => c.op === "final").length;

test("acceptance 1: first event starts card within 2000ms then stage and body updates end with final", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    t.push([{ kind: "stage", code: "run_started" }]);
    await t.drain();
    h.clock.advance(2000);
    await h.settle();
    expect(h.adapterCalls()[0]?.op).toBe("start");
    t.push([{ kind: "stage", code: "tool_batch" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    t.push([{ kind: "body.start", outputId: "o1" }, { kind: "body.delta", outputId: "o1", delta: "hello " }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    t.push([{ kind: "body.commit", outputId: "o1", text: "hello world" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    const before = updates(h.adapterCalls());
    expect(before).toBeGreaterThanOrEqual(2);
    expect(h.adapterCalls().some((c) => c.content?.includes(STAGE_TEXT.tool_batch) === true)).toBe(false);
    expect(h.adapterCalls().some((c) => c.content?.includes("正在核对") === true)).toBe(false);
    const sawBody = h.adapterCalls().some((c) => c.content?.includes("hello world") === true);
    expect(sawBody).toBe(true);
    const bodyUpdates = h.adapterCalls().filter((c) => c.op === "update" && c.content?.includes("hello") === true);
    expect(bodyUpdates.length).toBeGreaterThanOrEqual(2);
    await h.setStatus(t, "completed", { resultText: "hello world" });
    h.clock.advance(1000);
    await h.settle();
    expect(finals(h.adapterCalls())).toBe(1);
    expect(h.adapterCalls()[h.adapterCalls().length - 1]?.op).toBe("final");
    expect(h.adapterCalls()[h.adapterCalls().length - 1]?.content).toContain("hello world");
  } finally {
    h.close();
  }
});

test("acceptance 2: two questions two answers keep one stream and no early final", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    await h.setStatus(t, "waiting_for_input", { question: "first?" });
    h.clock.advance(1000);
    await h.settle();
    t.push([{ kind: "body.commit", outputId: "o1", text: "answer one" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    expect(finals(h.adapterCalls())).toBe(0);
    await h.setStatus(t, "waiting_for_input", { question: "second?" });
    h.clock.advance(1000);
    await h.settle();
    t.push([{ kind: "body.commit", outputId: "o2", text: "answer two" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    expect(finals(h.adapterCalls())).toBe(0);
    await h.setStatus(t, "completed", { resultText: "answer two" });
    h.clock.advance(1000);
    await h.settle();
    const ids = [...new Set(h.adapter.streamIds())];
    expect(ids).toHaveLength(1);
    expect(finals(h.adapterCalls())).toBe(1);
    const log = h.log.readPage(t.taskId, 0, 100).events.map((e) => e.event);
    expect(log.filter((e) => e.kind === "question")).toHaveLength(2);
  } finally {
    h.close();
  }
});

test("acceptance 3: failed cancelled and channel failure split with clean diagnostics", async () => {
  const failed = createHarness();
  try {
    await failed.setStatus(failed.task, "failed", { reason: "owner_cancelled" });
    failed.clock.advance(1000);
    await failed.settle();
    const terminal = failed.log.readPage(failed.task.taskId, 0, 100).events.map((e) => e.event).filter((e) => e.kind === "terminal");
    expect(terminal).toHaveLength(1);
    if (terminal[0]?.kind === "terminal") expect(terminal[0].code).toBe("failed");
  } finally {
    failed.close();
  }
  const cancelled = createHarness();
  try {
    await cancelled.setStatus(cancelled.task, "cancelled", { reason: "owner_cancelled" });
    cancelled.clock.advance(1000);
    await cancelled.settle();
    const terminal = cancelled.log.readPage(cancelled.task.taskId, 0, 100).events.map((e) => e.event).filter((e) => e.kind === "terminal");
    expect(terminal).toHaveLength(1);
    if (terminal[0]?.kind === "terminal") expect(terminal[0].code).toBe("cancelled");
  } finally {
    cancelled.close();
  }
  const channel = createHarness();
  try {
    channel.faults.failUpdateOnCall = { n: 2, code: "robot_content_rejected" };
    channel.faults.failFinalized = new Error("sekrit-provider-raw-text");
    channel.task.push([{ kind: "body.commit", outputId: "o1", text: "body" }]);
    await channel.task.drain();
    channel.clock.advance(1000);
    await channel.settle();
    channel.task.push([{ kind: "body.commit", outputId: "o2", text: "body two" }]);
    await channel.task.drain();
    channel.clock.advance(1000);
    await channel.settle();
    const traceJson = JSON.stringify(channel.traces);
    expect(traceJson).toContain("channel.stream_send_failed");
    expect(traceJson).toContain("robot_content_rejected");
    expect(traceJson).not.toContain("stream update rejected");
    expect(channel.ledger.streamRecord(channel.task.streamId)?.degraded).toBe(true);
    expect(channel.log.readPage(channel.task.taskId, 0, 100).events.some((e) => e.event.kind === "terminal")).toBe(false);
    await channel.setStatus(channel.task, "completed", { resultText: "done" });
    channel.clock.advance(1000);
    await channel.settle();
    const terms = channel.log.readPage(channel.task.taskId, 0, 100).events.map((e) => e.event).filter((e) => e.kind === "terminal");
    expect(terms).toHaveLength(1);
    if (terms[0]?.kind === "terminal") expect(terms[0].code).toBe("completed");
    expect(JSON.stringify(channel.traces)).toContain("channel.stream_fallback_failed");
    const all = JSON.stringify(channel.traces) + channel.logRaw(channel.task) + JSON.stringify(channel.ledger.streamRecord(channel.task.streamId));
    expect(all).not.toContain("sekrit-provider-raw-text");
  } finally {
    channel.close();
  }
  const oto = createHarness();
  try {
    oto.faults.otoTextPort = true;
    oto.task.push([{ kind: "body.commit", outputId: "o1", text: "card body" }]);
    await oto.task.drain();
    oto.clock.advance(1000);
    await oto.settle();
    await oto.setStatus(oto.task, "completed", { resultText: "card wins" });
    oto.clock.advance(1000);
    await oto.settle();
    expect(finals(oto.adapterCalls())).toBe(1);
    expect(oto.adapterCalls().some((c) => c.content?.includes("card wins") === true)).toBe(true);
  } finally {
    oto.close();
  }
});

test("acceptance 4: five restarts resume or close cleanly with exactly one card", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    t.push([{ kind: "body.commit", outputId: "o1", text: "para" }]);
    await t.drain();
    h.clock.advance(2000);
    await h.settle();
    expect(h.createdCards()).toBe(1);
    h.restartServe();
    t.push([{ kind: "body.commit", outputId: "o2", text: "para2" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    expect(h.createdCards()).toBe(1);
    expect(h.adapterCalls().some((c) => c.op === "update" && c.content?.includes("para2") === true)).toBe(true);
    h.restartWorker();
    t.push([{ kind: "body.commit", outputId: "o3", text: "para3" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    expect(h.createdCards()).toBe(1);
    expect(h.adapterCalls().some((c) => c.op === "update" && c.content?.includes("para3") === true)).toBe(true);
    h.restartProducer(t);
    t.push([{ kind: "body.commit", outputId: "o4", text: "para4" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    expect(h.createdCards()).toBe(1);
    expect(h.adapterCalls().some((c) => c.op === "update" && c.content?.includes("para4") === true)).toBe(true);
    await h.restartBetweenCommitAndDelivery(t, "final result");
    h.clock.advance(1000);
    await h.settle();
    expect(h.createdCards()).toBe(1);
    expect(h.adapterCalls().some((c) => c.op === "final" && c.content?.includes("final result") === true)).toBe(true);
    const second = createHarness();
    second.task.push([{ kind: "body.commit", outputId: "o1", text: "x" }]);
    await second.task.drain();
    second.clock.advance(2000);
    await second.settle();
    second.restartConsole();
    second.clock.advance(1000);
    await second.settle();
    expect(second.createdCards()).toBe(1);
    const terminal = second.log.readPage(second.task.taskId, 0, 100).events.map((e) => e.event).filter((e) => e.kind === "terminal");
    expect(terminal).toHaveLength(1);
    if (terminal[0]?.kind === "terminal") expect(terminal[0].code).toBe("failed");
    second.close();
  } finally {
    h.close();
  }
});

test("acceptance 5: event log and outbound content carry no tool payloads or thinking text", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    t.pushEnvelope({ type: "tool_call_started", name: "exec", arguments: { token: "TOOL_SECRET_1" }, result: { token: "TOOL_SECRET_2" } });
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    t.pushEnvelope({ type: "assistant_reply_started", thinking: "THINKING_SECRET" });
    await t.drain();
    t.push([{ kind: "body.commit", outputId: "o1", text: "public answer" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    const raw = h.logRaw(t) + JSON.stringify(h.adapterCalls());
    expect(raw).not.toContain("TOOL_SECRET_1");
    expect(raw).not.toContain("TOOL_SECRET_2");
    expect(raw).not.toContain("THINKING_SECRET");
    expect(raw).toContain("public answer");
    expect(raw).not.toContain(STAGE_TEXT.tool_batch);
    expect(raw).not.toContain("正在核对已获取的信息");
  } finally {
    h.close();
  }
});

test("acceptance 6: full log replay projection equals adapter final content", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    t.push([{ kind: "stage", code: "reply_started" }]);
    t.push([{ kind: "body.commit", outputId: "o1", text: "first paragraph" }, { kind: "body.commit", outputId: "o2", text: "second paragraph" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    await h.setStatus(t, "completed", { resultText: "final body text" });
    h.clock.advance(2000);
    await h.settle();
    const finalCall = h.adapterCalls().filter((c) => c.op === "final").at(-1);
    expect(finalCall?.content).toBe(h.replayCard(t));
    expect(finalCall?.content).toContain("final body text");
  } finally {
    h.close();
  }
});

test("acceptance 7: group regression suppresses question after taint or epoch change while queued", async () => {
  const tainted = createHarness({ conversationKind: "group", streamingPorts: false });
  try {
    await tainted.queueStatus(tainted.task, "waiting_for_input", { question: "secret question" });
    tainted.setFacts(tainted.task, { tainted: true });
    await tainted.settle();
    tainted.clock.advance(2000);
    await tainted.settle();
    expect(JSON.stringify(tainted.adapterCalls())).not.toContain("secret question");
    expect(JSON.stringify(tainted.traces)).toContain("channel.delivery_suppressed");
  } finally {
    tainted.close();
  }
  const epoch = createHarness({ conversationKind: "group", streamingPorts: false });
  try {
    await epoch.queueStatus(epoch.task, "waiting_for_input", { question: "epoch question" });
    epoch.setFacts(epoch.task, { epoch: 2 });
    await epoch.settle();
    epoch.clock.advance(2000);
    await epoch.settle();
    expect(JSON.stringify(epoch.adapterCalls())).not.toContain("epoch question");
    expect(epoch.deliveries(epoch.task).every((d) => d.state !== "sent" || !d.dedupeKey.startsWith("question"))).toBe(true);
  } finally {
    epoch.close();
  }
});

test("acceptance 8: legacy pairs stay legacy and transient link errors do not fall back", async () => {
  const oldExecutor = createHarness({ producerSupported: false });
  try {
    await oldExecutor.setStatus(oldExecutor.task, "waiting_for_input", { question: "q" });
    oldExecutor.clock.advance(1000);
    await oldExecutor.settle();
    expect(oldExecutor.ledger.streamRecord(oldExecutor.task.streamId)?.mode).toBe("legacy");
    expect(oldExecutor.deliveries(oldExecutor.task).some((d) => d.dedupeKey.startsWith("question") && d.state === "sent")).toBe(true);
  } finally {
    oldExecutor.close();
  }
  const oldConsole = createHarness({ verdict: null });
  try {
    oldConsole.task.push([{ kind: "body.commit", outputId: "o1", text: "logged but legacy" }]);
    await oldConsole.task.drain();
    await oldConsole.setStatus(oldConsole.task, "completed", { resultText: "legacy result" });
    oldConsole.clock.advance(2000);
    await oldConsole.settle();
    expect(oldConsole.ledger.streamRecord(oldConsole.task.streamId)?.mode).toBe("legacy");
    expect(oldConsole.adapterCalls().filter((c) => c.op === "update")).toHaveLength(0);
    expect(oldConsole.deliveries(oldConsole.task).some((d) => d.dedupeKey === "result" && d.state === "sent")).toBe(true);
  } finally {
    oldConsole.close();
  }
  const transient = createHarness();
  try {
    transient.faults.failUpdatePlainOnCall = 2;
    transient.task.push([{ kind: "body.commit", outputId: "o1", text: "retry me" }]);
    await transient.task.drain();
    transient.clock.advance(1000);
    await transient.settle();
    transient.task.push([{ kind: "body.commit", outputId: "o2", text: "retry me too" }]);
    await transient.task.drain();
    transient.clock.advance(3000);
    await transient.settle();
    expect(transient.adapterCalls().some((c) => c.op === "finalized")).toBe(false);
    expect(transient.ledger.streamRecord(transient.task.streamId)?.mode).toBe("streaming");
    expect(transient.ledger.streamRecord(transient.task.streamId)?.degraded).toBe(false);
    expect(transient.adapterCalls().some((c) => c.content?.includes("retry me too") === true)).toBe(true);
  } finally {
    transient.close();
  }
});

test("acceptance 9: duplicate and reordered batches keep result; gaps retransmit; checkpoint restores; lost producer ends stream_lost", async () => {
  const dup = createHarness();
  try {
    const t = dup.task;
    const batch = { source: [{ taskId: t.taskId, runRound: 1, sourceSeq: 1 }], events: [{ kind: "body.commit", outputId: "o1", text: "RESULT" } as const] };
    await dup.task.sink.accept(batch);
    await dup.task.sink.accept(batch);
    await dup.task.sink.accept({ source: [{ taskId: t.taskId, runRound: 1, sourceSeq: 2 }], events: [{ kind: "body.delta", outputId: "o1", delta: "stale" } as const] });
    dup.clock.advance(1000);
    await dup.settle();
    await dup.setStatus(t, "completed", { resultText: null });
    dup.clock.advance(2000);
    await dup.settle();
    const finalCall = dup.adapterCalls().filter((c) => c.op === "final").at(-1);
    expect(finalCall?.content).toBe("本轮运行已结束\nRESULT");
    expect(dup.log.readPage(t.taskId, 0, 100).events.length).toBeGreaterThan(2);
  } finally {
    dup.close();
  }
  const gap = createHarness();
  try {
    const t = gap.task;
    gap.breakLog();
    t.push([{ kind: "body.delta", outputId: "o1", delta: "lost?" }]);
    await t.drain().catch(() => undefined);
    gap.clock.advance(1000);
    await gap.settle();
    gap.fixLog();
    await t.drain();
    t.push([{ kind: "body.commit", outputId: "o1", text: "lost? no" }]);
    await t.drain();
    gap.clock.advance(2000);
    await gap.settle();
    const events = gap.log.readPage(t.taskId, 0, 100).events.map((e) => e.event);
    expect(events.some((e) => e.kind === "body.delta" && e.delta === "lost?")).toBe(true);
    expect(gap.adapterCalls().some((c) => c.content?.includes("lost? no") === true)).toBe(true);
  } finally {
    gap.close();
  }
  const cp = createHarness();
  try {
    const t = cp.task;
    t.push([{ kind: "body.delta", outputId: "o1", delta: "partial " }]);
    cp.restartProducer(t);
    t.push([{ kind: "body.commit", outputId: "o1", text: "partial done" }]);
    await t.drain();
    cp.clock.advance(2000);
    await cp.settle();
    const seqs = cp.log.readPage(t.taskId, 0, 100).events.map((e) => e.readSeq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(cp.log.finalBody(t.taskId)).toBe("partial done");
  } finally {
    cp.close();
  }
  const lost = createHarness();
  try {
    const t = lost.task;
    t.push([{ kind: "body.commit", outputId: "o1", text: "kept paragraph" }]);
    await t.drain();
    lost.clock.advance(2000);
    await lost.settle();
    lost.restartProducerUnrecoverable(t);
    await lost.loseStream(t);
    lost.clock.advance(2000);
    await lost.settle();
    const terminal = lost.log.readPage(t.taskId, 0, 100).events.map((e) => e.event).filter((e) => e.kind === "terminal");
    expect(terminal).toHaveLength(1);
    if (terminal[0]?.kind === "terminal") expect(terminal[0].code).toBe("stream_lost");
    const finalCall = lost.adapterCalls().filter((c) => c.op === "final").at(-1);
    expect(finalCall?.content).toContain("kept paragraph");
  } finally {
    lost.close();
  }
});

test("acceptance 10: body reset keeps committed paragraphs and drops the discarded candidate", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    t.push([{ kind: "stage", code: "tool_batch" }, { kind: "body.commit", outputId: "o1", text: "committed para" }]);
    await t.drain();
    h.clock.advance(2000);
    await h.settle();
    t.push([{ kind: "body.reset", outputId: "o2", reasonCode: "tool_turn" }, { kind: "body.delta", outputId: "o3", delta: "dropped candidate" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    t.push([{ kind: "body.reset", outputId: "o3", reasonCode: "tool_turn" }, { kind: "stage", code: "reply_started" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    const last = h.adapterCalls().filter((c) => c.op === "update").at(-1);
    expect(last?.content).toContain("committed para");
    expect(last?.content).not.toContain(STAGE_TEXT.reply_started);
    expect(last?.content).not.toContain("正在核对已获取的信息");
    expect(last?.content).not.toContain("dropped candidate");
  } finally {
    h.close();
  }
});

test("acceptance 11: lost create receipt retries one card; timeout branches; restart sends final once", async () => {
  const retry = createHarness();
  try {
    retry.faults.failStartOnCall = 1;
    retry.task.push([{ kind: "body.commit", outputId: "o1", text: "one card" }]);
    await retry.task.drain();
    retry.clock.advance(3000);
    await retry.settle();
    expect(retry.createdCards()).toBe(1);
    expect(retry.adapterCalls().some((c) => c.content?.includes("one card") === true)).toBe(true);
  } finally {
    retry.close();
  }
  const isolated = createHarness({ updateTimeoutMs: 1000 });
  try {
    isolated.faults.slow.add(isolated.task.streamId);
    isolated.task.push([{ kind: "body.commit", outputId: "o1", text: "slow body" }]);
    await isolated.task.drain();
    isolated.clock.advance(1000);
    await isolated.settle();
    isolated.task.push([{ kind: "body.commit", outputId: "o2", text: "slow body two" }]);
    await isolated.task.drain();
    isolated.clock.advance(1000);
    await isolated.settle();
    isolated.clock.advance(2000);
    await isolated.settle();
    isolated.faults.slow.delete(isolated.task.streamId);
    isolated.releaseSlow();
    isolated.clock.advance(2000);
    await isolated.settle();
    expect(isolated.adapterCalls().some((c) => c.op === "finalized")).toBe(false);
    expect(isolated.ledger.streamRecord(isolated.task.streamId)?.degraded).toBe(false);
    expect(isolated.adapterCalls().filter((c) => c.op === "update").length).toBeGreaterThanOrEqual(2);
  } finally {
    isolated.close();
  }
  const nonIsolated = createHarness({ updateTimeoutMs: 1000, isolatesStaleUpdates: false });
  try {
    nonIsolated.faults.slow.add(nonIsolated.task.streamId);
    nonIsolated.task.push([{ kind: "body.commit", outputId: "o1", text: "stale body" }]);
    await nonIsolated.task.drain();
    nonIsolated.clock.advance(1000);
    await nonIsolated.settle();
    nonIsolated.task.push([{ kind: "body.commit", outputId: "o2", text: "stale body two" }]);
    await nonIsolated.task.drain();
    nonIsolated.clock.advance(1000);
    await nonIsolated.settle();
    nonIsolated.clock.advance(2000);
    await nonIsolated.settle();
    expect(nonIsolated.adapterCalls().some((c) => c.op === "finalized")).toBe(false);
    expect(nonIsolated.ledger.streamRecord(nonIsolated.task.streamId)?.terminalVersion).toBeNull();
    expect(nonIsolated.ledger.streamRecord(nonIsolated.task.streamId)?.degraded).toBe(true);
    await nonIsolated.setStatus(nonIsolated.task, "completed", { resultText: "Final after timeout" });
    nonIsolated.clock.advance(1000); await nonIsolated.settle();
    expect(nonIsolated.adapterCalls().filter(c => c.op === "finalized")).toHaveLength(1);
    expect(nonIsolated.adapterCalls().find(c => c.op === "finalized")?.content).toContain("Final after timeout");
  } finally {
    nonIsolated.close();
  }
  const once = createHarness();
  try {
    once.task.push([{ kind: "body.commit", outputId: "o1", text: "body" }]);
    await once.task.drain();
    once.clock.advance(1000);
    await once.settle();
    await once.setStatus(once.task, "completed", { resultText: "done" });
    once.clock.advance(1000);
    await once.settle();
    expect(finals(once.adapterCalls())).toBe(1);
    once.restartServe();
    once.clock.advance(3000);
    await once.settle();
    expect(finals(once.adapterCalls())).toBe(1);
  } finally {
    once.close();
  }
});

test("acceptance 12: long body remains complete in card and console; finalBody survives restart; prune expires", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    const long = `${"A".repeat(1500)}TAILMARK${"B".repeat(1500)}`;
    t.push([{ kind: "body.commit", outputId: "o1", text: long }]);
    await t.drain();
    h.clock.advance(2000);
    await h.settle();
    t.push([{ kind: "body.delta", outputId: "o2", delta: "more" }]);
    await t.drain();
    h.clock.advance(1000);
    await h.settle();
    const content = h.adapterCalls().filter((c) => c.op === "update").at(-1)?.content ?? "";
    expect(content).toContain(long);
    expect(content).toContain("more");
    expect(content).not.toContain("全文：");
    expect(h.consoleLog().finalBody(t.taskId)).toBe(long);
    await h.setStatus(t, "completed", { resultText: long });
    h.clock.advance(1000);
    await h.settle();
    expect(h.consoleLog().finalBody(t.taskId)).toContain(long);
    h.pruneLog();
    expect(h.log.readPage(t.taskId, 0, 10).expired).toBe(true);
  } finally {
    h.close();
  }
});

test("acceptance 13: non streaming channels deliver throttled stage messages and finalized result", async () => {
  const card = createHarness({ templateConfigured: false });
  try {
    await card.setStatus(card.task, "waiting_for_input", { question: "need input" });
    card.clock.advance(1000);
    await card.settle();
    card.clock.advance(1000);
    await card.settle();
    const questionSends = card.adapterCalls().filter((c) => c.content?.includes("need input") === true);
    expect(questionSends).toHaveLength(1);
    await card.setStatus(card.task, "completed", { resultText: "finished result" });
    card.clock.advance(1000);
    await card.settle();
    expect(card.adapterCalls().some((c) => c.op === "finalized" && c.content?.includes("finished result") === true)).toBe(true);
  } finally {
    card.close();
  }
  const textPort = createHarness({ verdict: null });
  try {
    textPort.faults.finalizedResultCard = false;
    await textPort.setStatus(textPort.task, "completed", { resultText: "plain text result" });
    textPort.clock.advance(1000);
    await textPort.settle();
    expect(textPort.adapterCalls().some((c) => c.op === "text" && c.content?.includes("plain text result") === true)).toBe(true);
    expect(textPort.adapterCalls().some((c) => c.op === "finalized")).toBe(false);
  } finally {
    textPort.close();
  }
});

test("acceptance 14: log failure blocks body, ledger failure stops promises, recovery resumes", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    h.breakLog();
    t.push([{ kind: "body.commit", outputId: "o1", text: "unwritable" }]);
    await t.drain().catch(() => undefined);
    h.clock.advance(2000);
    await h.settle();
    expect(JSON.stringify(h.traces)).toContain("channel.stream_log_write_failed");
    expect(JSON.stringify(h.adapterCalls())).not.toContain("unwritable");
    h.fixLog();
    h.breakLedger();
    await t.drain();
    h.clock.advance(2000);
    await h.settle();
    expect(JSON.stringify(h.traces)).toContain("channel.stream_ledger_unavailable");
    const frozen = h.adapterCalls().length;
    h.clock.advance(2000);
    await h.settle();
    expect(h.adapterCalls().length).toBe(frozen);
    h.fixLedger();
    h.clock.advance(2000);
    await h.settle();
    expect(h.adapterCalls().some((c) => c.content?.includes("unwritable") === true)).toBe(true);
  } finally {
    h.close();
  }
});

test("acceptance 15: revoked approval returns 403 and stops body updates", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    t.push([{ kind: "body.commit", outputId: "o1", text: "before revoke" }]);
    await t.drain();
    h.clock.advance(2000);
    await h.settle();
    expect(await h.httpEventsStatus(t)).toBe(200);
    h.revoke(t);
    expect(await h.httpEventsStatus(t)).toBe(403);
    t.push([{ kind: "body.commit", outputId: "o2", text: "after revoke" }]);
    await t.drain();
    h.clock.advance(3000);
    await h.settle();
    expect(JSON.stringify(h.adapterCalls())).not.toContain("after revoke");
  } finally {
    h.close();
  }
});

test("acceptance 16: migrated task never double exits", async () => {
  const legacy = createHarness({ streamingPorts: false });
  try {
    await legacy.setStatus(legacy.task, "waiting_for_input", { question: "legacy q" });
    legacy.clock.advance(1000);
    await legacy.settle();
    await legacy.setStatus(legacy.task, "completed", { resultText: "legacy r" });
    legacy.clock.advance(1000);
    await legacy.settle();
    expect(legacy.deliveries(legacy.task).some((d) => d.dedupeKey.startsWith("question") && d.state === "sent")).toBe(true);
    expect(legacy.ledger.streamRecord(legacy.task.streamId)?.targetVersion).toBe(0);
  } finally {
    legacy.close();
  }
  const streaming = createHarness();
  try {
    await streaming.setStatus(streaming.task, "waiting_for_input", { question: "stream q" });
    streaming.clock.advance(1000);
    await streaming.settle();
    await streaming.setStatus(streaming.task, "completed", { resultText: "stream r" });
    streaming.clock.advance(1000);
    await streaming.settle();
    expect(streaming.deliveries(streaming.task)).toHaveLength(0);
    const events = streaming.log.readPage(streaming.task.taskId, 0, 100).events.map((e) => e.event);
    expect(events.some((e) => e.kind === "question")).toBe(true);
    expect(events.some((e) => e.kind === "terminal")).toBe(true);
    expect((streaming.ledger.streamRecord(streaming.task.streamId)?.targetVersion ?? 0)).toBeGreaterThan(0);
  } finally {
    streaming.close();
  }
});

test("acceptance 17: slow channel does not starve another task updates", async () => {
  const h = createHarness();
  try {
    const slow = h.task;
    const fast = h.addTask();
    h.faults.slow.add(slow.streamId);
    slow.push([{ kind: "body.commit", outputId: "s1", text: "slow one" }]);
    await slow.drain();
    fast.push([{ kind: "body.commit", outputId: "f1", text: "fast one" }]);
    await fast.drain();
    h.clock.advance(1000);
    await h.settle();
    slow.push([{ kind: "body.commit", outputId: "s2", text: "slow two" }]);
    await slow.drain();
    fast.push([{ kind: "body.commit", outputId: "f2", text: "fast two" }]);
    await fast.drain();
    h.clock.advance(1000);
    await h.settle();
    fast.push([{ kind: "body.commit", outputId: "f3", text: "fast three" }]);
    await fast.drain();
    h.clock.advance(1000);
    await h.settle();
    const fastUpdates = h.adapterCalls().filter((c) => c.op === "update" && c.streamId === fast.streamId);
    expect(fastUpdates.length).toBeGreaterThanOrEqual(2);
    const slowPending = h.adapterCalls().filter((c) => c.op === "update" && c.streamId === slow.streamId);
    expect(slowPending).toHaveLength(1);
    h.releaseSlow();
    h.faults.slow.delete(slow.streamId);
    h.clock.advance(1000);
    await h.settle();
    expect(h.adapterCalls().filter((c) => c.op === "update" && c.streamId === slow.streamId).length).toBeGreaterThanOrEqual(1);
  } finally {
    h.close();
  }
});
test("native public commentary and the next tool step are visible before the final result", async () => {
  const h = createHarness();
  try {
    const t = h.task;
    t.push([{ kind: "body.start", outputId: "turn-1" }, { kind: "body.delta", outputId: "turn-1", delta: "已定位文件，下一步检查配置。" }]);
    t.pushEnvelope({ type: "run.output.progress", data: { output_id: "turn-1" } });
    t.pushEnvelope({ type: "tool.requested", data: { arguments: { secret: "TOOL_SECRET" } } });
    await t.drain(); h.clock.advance(2000); await h.settle();
    expect(h.adapterCalls().at(-1)?.content).toContain("已定位文件，下一步检查配置。");
    expect(h.adapterCalls().at(-1)?.content).not.toContain(STAGE_TEXT.tool_batch);
    t.pushEnvelope({ type: "tool.completed" });
    t.pushEnvelope({ type: "model.requested" });
    t.push([{ kind: "body.start", outputId: "turn-2" }, { kind: "body.delta", outputId: "turn-2", delta: "配置确认正常，接下来验证连接。" }]);
    t.pushEnvelope({ type: "run.output.progress", data: { output_id: "turn-2" } });
    await t.drain(); h.clock.advance(1000); await h.settle();
    const content = h.adapterCalls().at(-1)?.content;
    expect(content).toContain("已定位文件，下一步检查配置。");
    expect(content).toContain("配置确认正常，接下来验证连接。");
    expect(content).not.toContain(STAGE_TEXT.reply_started);
    expect(content).not.toContain("正在核对");
    expect(JSON.stringify(h.adapterCalls())).not.toContain("TOOL_SECRET");
    expect(finals(h.adapterCalls())).toBe(0);
    await h.setStatus(t, "completed", { resultText: "验证完成。" });
    h.clock.advance(1000); await h.settle();
    expect(h.adapterCalls().at(-1)?.content).toContain("验证完成。");
    expect(h.adapterCalls().at(-1)?.content).not.toContain("下一步检查配置");
  } finally { h.close(); }
});
