import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CHANNEL_LEDGER_SCHEMA_VERSION, ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import type { UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { projectOutputEvent } from "../src/accounts/personal-tools/run-events/projection.ts";
import { StreamDeliveryPump, type StreamSendPort, type StreamTraceStep } from "../src/dispatch/stream-pump.ts";
import type { TraceStep } from "../src/trace/run-trace.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function fixture(kind: "direct" | "group" = "direct", structuredProgress = false, logClock?: () => number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-pump-production-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const log = new RunEventLog(root, logClock === undefined ? undefined : { now: logClock }), user = randomUUID();
  const { intakeId: id } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: kind, messageId: "fixture-message", sender: { clientId: "app", corpId: "fixture", subjectKind: "staff", subjectId: "staff", displayName: "Test" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "Synthetic" });
  ledger.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: kind === "group" ? "conversation" : "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: kind, recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  let time = 0, seq = 0, updatesHang = false;
  const createGate = Promise.withResolvers<void>(); let holdCreate = false;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const calls: Array<{ op: string; content: string; final?: boolean; error?: boolean; progress?: readonly string[]; generationMeta?: string }> = [], traces: StreamTraceStep[] = [];
  const fallback = Promise.withResolvers<void>(); let holdFallback = false;
  const send: StreamSendPort = {
    capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: false, structuredProgress }),
    startStream: async p => { calls.push({ op: "start", content: p.content, ...(p.progress === undefined ? {} : {progress:p.progress}) }); if (holdCreate) await createGate.promise; return { providerMessageId: "one", mode: "proactive" }; },
    updateStream: async p => { calls.push({ op: "update", content: p.content, final: p.final, error: p.error, ...(p.progress === undefined ? {} : {progress:p.progress}), ...(p.generationMeta === undefined ? {} : { generationMeta: p.generationMeta }) }); if (updatesHang) await new Promise(() => {}); return { providerMessageId: "one", mode: "proactive" }; },
    sendFinalized: async p => { calls.push({ op: "fallback", content: p.presentation.kind === "text" ? p.presentation.text : "" }); if (holdFallback) await fallback.promise; return { providerMessageId: "finalized", mode: "proactive" }; },
  };
  const replies: Array<{ streamId: string; questionReadSeq: number }> = [];
  let reactionFails = false;
  const pump = (conversationKind: "direct" | "group" = "direct", publicGroupResult = false, tainted = false, consoleUrl?: string) => {
    const p = new StreamDeliveryPump({ ledger, log, send, ...(consoleUrl === undefined ? {} : { consoleUrl }), replyStarted: async (record, window) => { replies.push({ streamId: record.streamId, ...window }); if (reactionFails) throw new Error("reaction unavailable"); }, visibility: () => ({ conversationKind, publicGroupResult, tainted, epoch: 1, approvalActive: true, recipientAddressable: true }), now, throttleMs: 1000, updateTimeoutMs: 500, trace: s => traces.push(s) });
    cleanup.push(() => p.stop()); p.start(); return p;
  };
  async function tick(ms = 1000) { time += ms; for (const fn of listeners) fn(); await Bun.sleep(0); }
  function publish(version: number, text: string, terminal = false, code: "completed" | "failed" | "cancelled" = "completed") {
    const events = [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "body.commit" as const, outputId: `o${version}`, text } }];
    log.appendBatch(id, user, false, events);
    ledger.publishStreamVersion(id, version, `digest${version}`);
    if (terminal) {
      log.appendBatch(id, user, true, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "terminal", code, resultOutputId: `o${version}` } }]);
      ledger.markStreamTerminal(id, version);
    }
  }
  return { root, id, user, ledger, log, calls, traces, replies, pump, tick, publish, failReaction: () => { reactionFails = true; }, holdCreate: () => { holdCreate = true; }, releaseCreate: () => createGate.resolve(), hangUpdates: () => { updatesHang = true; }, holdFallback: () => { holdFallback = true; }, resolveFallback: () => fallback.resolve() };
}

test("interim timeout waits for actual terminal; fallback survives pump restart and acknowledges durably", async () => {
  const f = fixture(); const first = f.pump();
  f.publish(1, "PARTIAL ONE"); await f.tick();
  f.hangUpdates(); f.publish(2, "PARTIAL TWO"); await f.tick(); await f.tick();
  expect(f.calls.filter(c => c.op === "fallback")).toHaveLength(0);
  expect(f.ledger.streamRecord(f.id)?.terminalVersion).toBeNull();
  expect(f.traces.some(s => s.kind === "channel.stream_timeout")).toBe(true);
  first.stop();
  const resumed = f.pump();
  f.publish(3, "FULL AUTHORITATIVE FINAL", true); await f.tick();
  expect(f.calls.filter(c => c.op === "fallback")).toHaveLength(1);
  expect(f.calls.find(c => c.op === "fallback")?.content).toContain("FULL AUTHORITATIVE FINAL");
  expect(f.calls.find(c => c.op === "fallback")?.content).not.toContain("本轮运行已结束");
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  resumed.stop(); f.pump(); await f.tick();
  expect(f.calls.filter(c => c.op === "fallback")).toHaveLength(1);
  expect(f.ledger.streamRecord(f.id)?.ackedVersion).toBe(3);
});

test("a task completed before its first delivery creates then finalizes the card", async () => {
  const f = fixture(); f.publish(1, "COMPLETE BEFORE DELIVERY", true); f.pump(); await f.tick();
  expect(f.calls.map(c => [c.op, c.final])).toEqual([["start", undefined], ["update", true]]);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test("slow finalized fallback has only one in-flight send", async () => {
  const f = fixture(); f.pump(); f.publish(1, "First"); await f.tick();
  f.hangUpdates(); f.holdFallback(); f.publish(2, "FINAL", true); await f.tick(); await f.tick();
  for (let i = 0; i < 4; i++) await f.tick();
  expect(f.calls.filter(c => c.op === "fallback")).toHaveLength(1);
  f.resolveFallback(); await f.tick();
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test("previous ledger migration preserves stream identity and durable finalized receipt", () => {
  const f = fixture(); f.ledger.close();
  const raw = new Database(join(f.root, "control", "channel-tasks.sqlite"));
  raw.exec(`DROP INDEX IF EXISTS stream_record_pending; ALTER TABLE stream_record DROP COLUMN fallback_state; PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION - 1}`); raw.close();
  const migrated = ChannelTaskLedger.open(f.root); cleanup.push(() => migrated.close());
  expect(migrated.streamRecord(f.id)?.fallbackState).toBe("none");
  migrated.publishStreamVersion(f.id, 1, "final-digest"); migrated.markStreamTerminal(f.id, 1); migrated.requireStreamFallback(f.id);
  expect(migrated.claimStreamSend("fixture", f.id)?.terminal).toBe(true);
  migrated.settleStreamSend("fixture", f.id, 1, { status: "finalized", receipt: "finalized-receipt" }); migrated.close();
  const reopened = ChannelTaskLedger.open(f.root); cleanup.push(() => reopened.close());
  expect(reopened.streamRecord(f.id)?.fallbackState).toBe("sent");
  expect(reopened.streamRecord(f.id)?.providerReceipt).toBe("finalized-receipt");
  expect(reopened.pendingStreamIds()).toEqual([]);
});

test("a failed fallback acknowledgement retries without resending the delivered result", async () => {
  const f = fixture(); f.pump(); f.publish(1, "First"); await f.tick();
  const settle = f.ledger.settleStreamSend.bind(f.ledger); let reject = true;
  const mock = spyOn(f.ledger, "settleStreamSend").mockImplementation((owner, id, version, result) => {
    if (result.status === "finalized" && reject) { reject = false; throw new Error("fixture disk failure"); }
    settle(owner, id, version, result);
  }); cleanup.push(() => mock.mockRestore());
  f.hangUpdates(); f.publish(2, "DELIVERED FINAL", true); await f.tick(); await f.tick();
  for (let i = 0; i < 4; i++) await f.tick();
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  expect(f.calls.filter(c => c.op === "fallback")).toHaveLength(1);
});

test("eight unknown terminal send failures release the claim for finalized fallback", async () => {
  const f = fixture(); const sends = { capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: true }),
    startStream: async () => { throw new Error("synthetic unknown failure"); }, updateStream: async () => {},
    sendFinalized: async () => ({ providerMessageId: "fallback-final", mode: "proactive" as const }) };
  let time = 0; const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const p = new StreamDeliveryPump({ ledger: f.ledger, log: f.log, send: sends, now, visibility: () => ({ conversationKind: "direct", tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true }) }); cleanup.push(() => p.stop());
  f.publish(1, "COMPLETE", true); p.start();
  for (let i = 0; i < 10; i++) { time += 31_000; for (const tick of listeners) tick(); await Bun.sleep(0); }
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  expect(f.ledger.streamRecord(f.id)?.fallbackState).toBe("sent");
});

test("terminal completed delivers the answer cleanly without a status banner", async () => {
  const f = fixture(); f.publish(1, "Partial or final text", true, "completed"); f.pump(); await f.tick();
  expect(f.calls.at(-1)?.content).toBe("Partial or final text");
  expect(f.calls.at(-1)?.content).not.toContain("本轮运行已结束");
  expect(f.calls.at(-1)?.error).toBe(false);
});

for (const [code, label, error] of [["failed", "任务失败", true], ["cancelled", "任务已取消", false]] as const) {
  test(`terminal ${code} has a clear final card state`, async () => {
    const f = fixture(); f.publish(1, "Partial or final text", true, code); f.pump(); await f.tick();
    expect(f.calls.at(-1)?.content).toContain(label);
    expect(f.calls.at(-1)?.error).toBe(error);
  });
}

test("failed card retains public progress and the concrete reason", async () => {
 const f = fixture();
 f.publish(1, "已读取机器清单", false);
 f.log.appendBatch(f.id, f.user, true, [{ source: { taskId: f.id, runRound: 0, sourceSeq: 0 }, event: {kind: "terminal", code: "failed", reasonCode: "personal_tools_unavailable"} }]);
 f.ledger.publishStreamVersion(f.id, 2, "failure"); f.ledger.markStreamTerminal(f.id, 2);
 f.pump(); await f.tick();
 expect(f.calls.at(-1)?.content).toContain("personal_tools_unavailable");
 expect(f.calls.at(-1)?.content).toContain("已读取机器清单");
});

test("a sealed question card cannot consume a resumed answer, even when first sent after completion", async () => {
  const f = fixture();
  const [q] = f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: 1 }, event: { kind: "question", text: "Which project?" } }]);
  const resumed = `${f.id}:after-question:${q!.readSeq}`;
  f.ledger.ensureStreamRecord({ streamId: resumed, intakeId: f.id, targetKind: "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  f.ledger.publishStreamVersion(f.id, 1, "question"); f.ledger.markStreamTerminal(f.id, 1);
  f.log.appendBatch(f.id, f.user, true, [
    { source: { taskId: f.id, runRound: 2, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "answer", text: "NEW ANSWER" } },
    { source: { taskId: f.id, runRound: 2, sourceSeq: 2 }, event: { kind: "terminal", code: "completed", resultOutputId: "answer" } },
  ]);
  f.ledger.publishStreamVersion(resumed, 1, "answer"); f.ledger.markStreamTerminal(resumed, 1);
  f.pump(); await f.tick(); await f.tick();
  const cards = f.calls.filter(c => c.op === "start");
  expect(cards).toHaveLength(2);
  expect(cards[0]!.content).toContain("Which project?");
  expect(cards[0]!.content).not.toContain("NEW ANSWER");
  expect(cards[0]!.content).not.toContain("本轮运行已结束");
  expect(cards[1]!.content).toContain("NEW ANSWER");
  expect(cards[1]!.content).not.toContain("Which project?");
});


test("sealed group question fallback preserves the public question and excludes private answer text", async () => {
  const f = fixture();
  f.log.appendBatch(f.id, f.user, false, [
    { source: { taskId: f.id, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "private", text: "PRIVATE BODY" } },
    { source: { taskId: f.id, runRound: 1, sourceSeq: 2 }, event: { kind: "question", text: "Which public project?" } },
  ]);
  f.ledger.publishStreamVersion(f.id, 1, "question"); f.ledger.markStreamTerminal(f.id, 1);
  f.ledger.requireStreamFallback(f.id);
  f.pump("group"); await f.tick();
  const fallback = f.calls.find(c => c.op === "fallback")!;
  expect(fallback.content).toContain("Which public project?");
  expect(fallback.content).not.toContain("PRIVATE BODY");
});


test("processing cards keep the receipt reaction until an answer is actually delivered", async () => {
  const f = fixture();
  f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: 100 }, event: { kind: "status", code: "running" } }]);
  f.ledger.publishStreamVersion(f.id, 1, "processing");
  f.pump(); await f.tick();
  expect(f.replies).toEqual([]);
  f.publish(2, "First real answer"); await f.tick();
  expect(f.replies).toEqual([{ streamId: f.id, questionReadSeq: 0 }]);
});


test("reaction recall failure cannot retry or duplicate a delivered answer", async () => {
  const f = fixture(); f.failReaction(); f.pump();
  f.publish(1, "Final answer", true); await f.tick(); await f.tick();
  expect(f.calls.filter(c => c.op === "start")).toHaveLength(1);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  expect(f.traces.some(t => t.kind === "channel.reaction_removal_failed")).toBe(true);
});

test("a group card with only hidden model text has not started a visible answer", async () => {
  const f = fixture(); f.pump("group");
  f.publish(1, "PRIVATE MODEL TEXT"); await f.tick();
  expect(f.replies).toEqual([]);
});


test("a processing send in flight cannot consume a body that has not been delivered yet", async () => {
  const f = fixture(); f.holdCreate();
  f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: 100 }, event: { kind: "status", code: "running" } }]);
  f.ledger.publishStreamVersion(f.id, 1, "processing"); f.pump(); await f.tick();
  f.publish(2, "Answer produced while placeholder is in flight");
  f.releaseCreate(); await Bun.sleep(0);
  expect(f.replies).toEqual([]);
  await f.tick();
  expect(f.replies).toEqual([{ streamId: f.id, questionReadSeq: 0 }]);
});


test("a shared group keeps the reaction until the committed final answer is visible", async () => {
  const f = fixture(); f.pump("group", true);
  f.publish(1, "NOT YET PUBLIC"); await f.tick();
  expect(f.replies).toEqual([]);
  f.publish(2, "PUBLIC FINAL", true); await f.tick();
  expect(f.replies).toEqual([{ streamId: f.id, questionReadSeq: 0 }]);
});


test("a reset candidate that is absent from the actual card cannot clear the reaction", async () => {
  const f = fixture();
  f.log.appendBatch(f.id, f.user, false, [
    { source: { taskId: f.id, runRound: 1, sourceSeq: 100 }, event: { kind: "body.delta", outputId: "draft", delta: "Discarded" } },
    { source: { taskId: f.id, runRound: 1, sourceSeq: 101 }, event: { kind: "body.reset", outputId: "draft", reasonCode: "fixture_reset" } },
  ]);
  f.ledger.publishStreamVersion(f.id, 1, "reset"); f.pump(); await f.tick();
  expect(f.calls[0]!.content).not.toContain("Discarded");
  expect(f.replies).toEqual([]);
});

test("direct completion retries retain a provisional draft through empty tool turns and interruption", async () => {
  const f = fixture(); let seq = 0, version = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  const deliver = async () => { f.ledger.publishStreamVersion(f.id, ++version, `draft-${version}`); await f.tick(); };
  append({ kind: "body.commit", outputId: "intro", text: "我先确认一下上下文", purpose: "progress" });
  append({ kind: "body.start", outputId: "draft" });
  const draft = "已有分析：本体需要区分概念、关系和证据。".repeat(60);
  append({ kind: "body.delta", outputId: "draft", delta: draft });
  f.pump(); await deliver();
  expect(f.calls.at(-1)!.content).toContain(draft);
  for (const event of projectOutputEvent({ kind: "discarded", outputId: "draft", reasonCode: "termination_goal_misaligned", sequence: 1, occurredAt: 0 })) append(event);
  await deliver();
  expect(f.calls.at(-1)!.content).toContain(draft);
  expect(f.calls.at(-1)!.content).toContain("尚未验证");
  append({ kind: "body.start", outputId: "tools" }); await deliver();
  expect(f.calls.at(-1)!.content).toContain(draft);
  append({ kind: "body.reset", outputId: "tools", reasonCode: "tool_turn" }); await deliver();
  expect(f.calls.at(-1)!.content).toContain(draft);
  append({ kind: "terminal", code: "failed", reasonCode: "executor_disconnected" });
  f.ledger.publishStreamVersion(f.id, ++version, "interrupted"); f.ledger.markStreamTerminal(f.id, version); await f.tick();
  expect(f.calls.at(-1)!.content).toContain(draft);
  expect(f.calls.at(-1)!.content).toContain("尚未验证");
  expect(f.calls.at(-1)!.content).toContain("未完成");
  expect(f.calls.at(-1)!.content).not.toContain("我先确认一下上下文");
  expect(f.log.finalBody(f.id)).toBe("我先确认一下上下文");
});

test("direct interrupted streaming keeps unfinished text even without a completion retry", async () => {
  const f = fixture();
  f.log.appendBatch(f.id, f.user, true, [
    { source: { taskId: f.id, runRound: 1, sourceSeq: 1 }, event: { kind: "body.delta", outputId: "draft", delta: "PARTIAL ANALYSIS" } },
    { source: { taskId: f.id, runRound: 1, sourceSeq: 2 }, event: { kind: "terminal", code: "stream_lost" } },
  ]);
  f.ledger.publishStreamVersion(f.id, 1, "interrupted"); f.ledger.markStreamTerminal(f.id, 1); f.pump(); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("PARTIAL ANALYSIS");
  expect(f.calls.at(-1)!.content).toMatch(/未完成.*尚未验证/);
});

test.each([undefined, "intro"])("direct failed task with progress alone never presents commentary as its answer (result %s)", async resultOutputId => {
  const f = fixture();
  f.log.appendBatch(f.id, f.user, true, [
    { source: { taskId: f.id, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "intro", text: "STALE INTRO", purpose: "progress" } },
    { source: { taskId: f.id, runRound: 1, sourceSeq: 2 }, event: { kind: "terminal", code: "failed", ...(resultOutputId === undefined ? {} : { resultOutputId }) } },
  ]);
  f.ledger.publishStreamVersion(f.id, 1, "failed"); f.ledger.markStreamTerminal(f.id, 1); f.pump(); await f.tick();
  expect(f.calls.at(-1)!.content).not.toContain("STALE INTRO");
});

test("direct interrupted retained reply survives pump restart and terminal fallback", async () => {
  const f = fixture(); let seq = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  append({ kind: "body.delta", outputId: "draft", delta: "RETAINED ANALYSIS" });
  append({ kind: "body.reset", outputId: "draft", reasonCode: "completion_rejected" });
  f.ledger.publishStreamVersion(f.id, 1, "draft"); const first = f.pump(); await f.tick(); first.stop();
  f.hangUpdates(); f.pump();
  append({ kind: "stage", code: "tool_batch" });
  append({ kind: "terminal", code: "failed", reasonCode: "executor_disconnected" });
  f.ledger.publishStreamVersion(f.id, 2, "failed"); f.ledger.markStreamTerminal(f.id, 2); await f.tick(); await f.tick();
  const fallback = f.calls.find(call => call.op === "fallback");
  expect(fallback?.content).toContain("RETAINED ANALYSIS");
  expect(fallback?.content).toMatch(/未完成.*尚未验证/);
});

test("retained direct drafts cannot cross a sealed question into its resumed card", async () => {
  const f = fixture();
  const events: UserRunEvent[] = [
    { kind: "body.delta", outputId: "old", delta: "PRE-QUESTION DRAFT" },
    { kind: "body.reset", outputId: "old", reasonCode: "completion_rejected" },
    { kind: "question", text: "Which project?" },
  ];
  const written = f.log.appendBatch(f.id, f.user, false, events.map((event, index) => ({ source: { taskId: f.id, runRound: 1, sourceSeq: index + 1 }, event })));
  const resumed = `${f.id}:after-question:${written.at(-1)!.readSeq}`;
  f.ledger.ensureStreamRecord({ streamId: resumed, intakeId: f.id, targetKind: "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  f.ledger.publishStreamVersion(f.id, 1, "question"); f.ledger.markStreamTerminal(f.id, 1);
  f.log.appendBatch(f.id, f.user, true, [{ source: { taskId: f.id, runRound: 2, sourceSeq: 1 }, event: { kind: "terminal", code: "failed" } }]);
  f.ledger.publishStreamVersion(resumed, 1, "resumed-failed"); f.ledger.markStreamTerminal(resumed, 1);
  f.pump(); await f.tick(); await f.tick();
  expect(f.calls.filter(call => call.op === "start")).toHaveLength(2);
  expect(f.calls[0]!.content).toContain("Which project?");
  expect(f.calls.every(call => !call.content.includes("PRE-QUESTION DRAFT"))).toBe(true);
});

test("direct retry replaces retained draft with meaningful text and then the accepted result", async () => {
  const f = fixture(); let seq = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  append({ kind: "body.start", outputId: "old" });
  append({ kind: "body.delta", outputId: "old", delta: "PREVIOUS DRAFT" });
  append({ kind: "body.reset", outputId: "old", reasonCode: "completion_rejected" });
  append({ kind: "body.start", outputId: "new" });
  append({ kind: "body.delta", outputId: "new", delta: "  \n" });
  f.ledger.publishStreamVersion(f.id, 1, "whitespace"); f.pump(); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("PREVIOUS DRAFT");
  append({ kind: "body.delta", outputId: "new", delta: "REVISED ANSWER" });
  f.ledger.publishStreamVersion(f.id, 2, "replacement"); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("REVISED ANSWER");
  expect(f.calls.at(-1)!.content).not.toContain("PREVIOUS DRAFT");
  append({ kind: "body.commit", outputId: "new", text: "ACCEPTED ANSWER" });
  append({ kind: "terminal", code: "completed", resultOutputId: "new" });
  f.ledger.publishStreamVersion(f.id, 3, "accepted"); f.ledger.markStreamTerminal(f.id, 3); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("ACCEPTED ANSWER");
  expect(f.calls.at(-1)!.content).not.toMatch(/PREVIOUS DRAFT|REVISED ANSWER|尚未验证/);
});

test.each(["permission_denied", "attestation_rejected", "completion_verification_rejected", "unknown", "tool_turn"])("direct %s rejection clears draft retention", async reasonCode => {
  const f = fixture(); let seq = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  append({ kind: "body.start", outputId: "draft" });
  append({ kind: "body.delta", outputId: "draft", delta: "UNSAFE DRAFT" });
  append({ kind: "body.reset", outputId: "draft", reasonCode: "completion_rejected" });
  append({ kind: "body.start", outputId: "next" });
  append({ kind: "body.delta", outputId: "next", delta: "UNSAFE REPLACEMENT" });
  append({ kind: "body.reset", outputId: "next", reasonCode });
  append({ kind: "terminal", code: "failed" });
  f.ledger.publishStreamVersion(f.id, 1, "rejected"); f.ledger.markStreamTerminal(f.id, 1); f.pump(); await f.tick();
  expect(f.calls.at(-1)!.content).not.toContain("UNSAFE");
});

test("group progress renders a rolling 4-thought Markdown monologue, final streaming replaces it, and history remains durable",async()=>{
 const f=fixture("group");let seq=0;
 const append=(event:UserRunEvent)=>f.log.appendBatch(f.id,f.user,false,[{source:{taskId:f.id,runRound:1,sourceSeq:++seq},event}]);
 for(let i=1;i<=12;i++)append({kind:"body.commit",purpose:"progress",outputId:`p${i}`,text:`进展${i}：已核对第${i}项事实，继续检查剩余事项。`});
 f.ledger.publishStreamVersion(f.id,1,"progress");f.pump("group",true);await f.tick();
 let card=f.calls.at(-1)!.content;
 expect(card).not.toContain("思考与排查中");
 expect(card).toContain("> 进展12：");expect(card).toContain("> 进展11：");expect(card).toContain("> 进展10：");expect(card).toContain("> 进展9：");expect(card).not.toContain("进展8：");
 append({kind:"body.commit",purpose:"progress",outputId:"p13",text:"进展13：已确认边界，接下来整理适用方案。"});
 f.ledger.publishStreamVersion(f.id,2,"progress-next");await f.tick();
 card=f.calls.at(-1)!.content;
 expect(card).toContain("进展13：");expect(card).toContain("进展12：");expect(card).toContain("进展11：");expect(card).toContain("进展10：");expect(card).not.toContain("进展9：");
 expect(card.split("\n").filter(line=>line.startsWith("> 进展"))).toHaveLength(4);
 expect(card.split("\n").filter(line=>line.includes("进展13："))).toHaveLength(1);
 append({kind:"body.start",outputId:"final"});append({kind:"body.delta",outputId:"final",delta:"最终结论正在输出"});
 f.ledger.publishStreamVersion(f.id,3,"answer");await f.tick();
 card=f.calls.at(-1)!.content;expect(card).not.toContain("最终结论正在输出");expect(card).toContain("进展12：");
 append({kind:"body.reset",outputId:"final",reasonCode:"termination_gate"});
 append({kind:"body.start",outputId:"accepted"});
 append({kind:"body.delta",outputId:"accepted",delta:"完整最终结论"});
 f.ledger.publishStreamVersion(f.id,4,"replacement");await f.tick();
 expect(f.calls.some(call=>call.content.includes("完整最终结论"))).toBe(false);
 append({kind:"body.commit",outputId:"accepted",text:"完整最终结论"});append({kind:"terminal",code:"completed",resultOutputId:"accepted"});
 f.ledger.publishStreamVersion(f.id,5,"done");f.ledger.markStreamTerminal(f.id,5);await f.tick();
 card=f.calls.at(-1)!.content;expect(card).toContain("完整最终结论");expect(card).not.toContain("进展12：");expect(card).not.toContain("思考与排查中");expect(card).not.toContain("查看完整执行过程");
 expect(f.log.readPage(f.id,0,100).events.filter(x=>x.event.kind==="body.commit")).toHaveLength(14);
 expect(f.calls.filter(x=>x.op==="start")).toHaveLength(1);
});

test.each([false,true])("shared group progress and streaming answer stay hidden after private taint (native %s)",async(native)=>{
 const f=fixture("group",native);
 f.log.appendBatch(f.id,f.user,false,[{source:{taskId:f.id,runRound:1,sourceSeq:1},event:{kind:"body.commit",purpose:"progress",outputId:"p",text:"PRIVATE PROGRESS"}},{source:{taskId:f.id,runRound:1,sourceSeq:2},event:{kind:"body.delta",outputId:"a",delta:"PRIVATE ANSWER"}}]);
 f.ledger.publishStreamVersion(f.id,1,"private");f.pump("group",true,true);await f.tick();
 expect(JSON.stringify(f.calls)).not.toContain("PRIVATE");
});

test("group progress bounds each item while keeping the full original in the log",async()=>{
 const f=fixture("group"),text="已确认事实。"+"长内容".repeat(200);
 f.log.appendBatch(f.id,f.user,false,[{source:{taskId:f.id,runRound:1,sourceSeq:1},event:{kind:"body.commit",purpose:"progress",outputId:"p",text}}]);
 f.ledger.publishStreamVersion(f.id,1,"bounded");f.pump("group",true);await f.tick();
 expect(f.calls.at(-1)!.content.length).toBeLessThan(250);
 expect(f.log.readPage(f.id,0,10).events[0]!.event).toMatchObject({text});
});
test.each(["direct", "group"] as const)("%s tool-only activity keeps a live card without manufacturing progress", async kind => {
  const { projectRunEnvelope } = await import("../src/accounts/personal-tools/run-events/projection.ts");
  const f = fixture(kind); let seq = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  append({ kind: "status", code: "running" });
  for (const envelope of [
    { type: "run.started" },
    { type: "tool.completed", data: { tool_id: "run_command", output: { exit_code: 0, stdout: "" } } },
    { type: "tool.completed", data: { tool_id: "unknown", output: { stdout: "PRIVATE" } } },
  ]) for (const event of projectRunEnvelope(envelope)) append(event);
  f.ledger.publishStreamVersion(f.id, 1, "tool-only"); f.pump(kind, true); await f.tick();
  expect(f.calls.at(-1)?.content).toBe(kind === "group" ? "> Test: Synthetic\n\n<a atId=\"staff\">Test</a> 思考中" : "思考中");
  expect(f.calls.at(-1)?.final).not.toBe(true);
});

test.each(["direct", "group"] as const)("%s card shows calm human monologue while tool-only without mechanical step counters", async kind => {
  const f = fixture(kind); let seq = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  append({ kind: "status", code: "running" });
  for (let step = 1; step <= 3; step += 1) { append({ kind: "stage", code: "tool_batch" }); append({ kind: "stage", code: "tool_batch_done" }); }
  f.ledger.publishStreamVersion(f.id, 1, "steps"); f.pump(kind, true); await f.tick();
  const card = f.calls.at(-1)!.content;
  expect(card).not.toContain("思考与排查中");
  expect(card).toContain("> 先理一下这个问题，看看相关上下文…");
  expect(card).not.toContain("正在处理第");
  expect(card).not.toContain("进展");
  expect(card).not.toMatch(/返回 \d+ 条/);
  append({ kind: "stage", code: "tool_batch" });
  f.ledger.publishStreamVersion(f.id, 2, "step-4"); await f.tick();
  expect(f.calls.at(-1)!.content).not.toContain("正在处理第");
  // Bare reply_started (emitted on every intermediate model.requested) must not falsely announce final-reply drafting.
  append({ kind: "stage", code: "reply_started" });
  f.ledger.publishStreamVersion(f.id, 3, "reply-thinking"); await f.tick();
  expect(f.calls.at(-1)!.content).not.toContain("思路理清了");
  // Once an answer actually starts streaming (body.start), the monologue appends the natural closing thought.
  append({ kind: "body.start", outputId: "answer" });
  f.ledger.publishStreamVersion(f.id, 4, "reply-start"); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("思路理清了，正在整理最终答复…");
  append({ kind: "body.commit", outputId: "answer", text: "结论正文" });
  f.ledger.publishStreamVersion(f.id, 5, "answer"); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("结论正文");
  expect(f.calls.at(-1)!.content).not.toContain("思考与排查中");
});

test.each(["direct", "group"] as const)("%s restored progress shows direction while retaining host receipts only in history", async kind => {
  const f = fixture(kind); let seq = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  const direction = "已找到两种启动方式；接下来核对版本限制，确认哪种适合当前环境。";
  append({ kind: "status", code: "running" });
  append({ kind: "body.commit", purpose: "progress", outputId: "host-progress:started", text: "已开始处理本次请求。" });
  append({ kind: "body.commit", purpose: "progress", outputId: "direction", text: direction });
  append({ kind: "body.commit", purpose: "progress", outputId: "host-progress:command", text: "命令执行已完成，没有返回结果。" });
  append({ kind: "body.commit", purpose: "progress", outputId: "host-progress:step", text: "当前步骤已完成。" });
  f.ledger.publishStreamVersion(f.id, 1, "restored"); f.pump(kind, true); await f.tick();
  expect(f.calls.at(-1)?.content).toContain(direction);
  expect(f.calls.at(-1)?.content).not.toMatch(/已开始处理|当前步骤已完成|命令执行已完成|没有返回结果/);
  expect(f.log.readPage(f.id, 0, 20).events).toHaveLength(5);
  append({ kind: "body.start", outputId: "answer" });
  append({ kind: "body.delta", outputId: "answer", delta: "应选择第二种方式" });
  append({ kind: "body.commit", purpose: "progress", outputId: "host-progress:late", text: "当前步骤已完成。" });
  f.ledger.publishStreamVersion(f.id, 2, "answer"); await f.tick();
  expect(f.calls.at(-1)?.content.includes("应选择第二种方式")).toBe(kind === "direct");
  expect(f.calls.at(-1)?.content).not.toContain("当前步骤已完成");
});

test.each(["direct", "group"] as const)("%s card presents the long answer while retaining the complete terminal result", async kind => {
  const f = fixture(kind);
  const answer = "开头必须保留\n\n" + "核对完整正文🙂。\n".repeat(1600) + "\n结尾必须保留";
  f.pump(kind, true);
  f.publish(1, "正在核对"); await f.tick();
  f.log.appendBatch(f.id, f.user, false, [
    { source: { taskId: f.id, runRound: 1, sourceSeq: 2 }, event: { kind: "body.start", outputId: "answer" } },
    { source: { taskId: f.id, runRound: 1, sourceSeq: 3 }, event: { kind: "body.delta", outputId: "answer", delta: answer } },
  ]);
  f.ledger.publishStreamVersion(f.id, 2, "long-answer"); await f.tick();
  // A draft only previews what the card can show; the whole text arrives with the result.
  expect(f.calls.some(call => call.content.includes(answer))).toBe(false);
  f.log.appendBatch(f.id, f.user, true, [
    { source: { taskId: f.id, runRound: 1, sourceSeq: 4 }, event: { kind: "body.commit", outputId: "answer", text: answer } },
    { source: { taskId: f.id, runRound: 1, sourceSeq: 5 }, event: { kind: "terminal", code: "completed", resultOutputId: "answer" } },
  ]);
  f.ledger.publishStreamVersion(f.id, 3, "long-final"); f.ledger.markStreamTerminal(f.id, 3); await f.tick();
  expect(f.calls.at(-1)?.content).toContain("开头必须保留");
  // This fixture's channel has no follow-up messages: a private card is handed the whole answer, a group card its first part.
  if (kind === "direct") expect(f.calls.at(-1)?.content).toContain(answer);
  else expect(f.calls.at(-1)?.content.length).toBeLessThanOrEqual(10_000);
  expect(f.log.finalBody(f.id)).toBe(answer);
  expect(f.calls.at(-1)?.content).not.toContain("全文：");
  expect(f.calls.filter(c => c.op === "start")).toHaveLength(1);
  expect(f.calls.filter(c => c.op === "fallback")).toHaveLength(0);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test.each(["direct", "group"] as const)("%s stream failure fallback preserves the entire long final answer", async kind => {
  const f = fixture(kind);
  f.pump(kind, true);
  f.publish(1, "准备中"); await f.tick();
  f.hangUpdates(); f.publish(2, "更新中"); await f.tick(); await f.tick();
  const answer = "完整回答的开头\n" + "正文内容🙂\n".repeat(1600) + "完整回答的结尾";
  f.publish(3, answer, true); await f.tick();
  const fallback = f.calls.filter(c => c.op === "fallback");
  expect(fallback).toHaveLength(1);
  expect(fallback[0]?.content).toContain(answer);
  expect(fallback[0]?.content).not.toContain("全文：");
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test.each([undefined, "https://console.example.test/"])("a completed group answer carries no execution link (console base %s)", async consoleUrl => {
  const f = fixture("group");
  f.publish(1, "完整回答", true); f.pump("group", true, false, consoleUrl); await f.tick();
  const text = f.calls.at(-1)!.content;
  expect(text).not.toContain("](/#tasks/");
  expect(text).not.toContain("查看完整执行过程");
});


test("structuredProgress group cards keep plain-text progress empty and render rolling Markdown monologue across unclassified prose", async () => {
  const f = fixture("group", true); let seq = 0; let version = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  const flush = async () => { f.ledger.publishStreamVersion(f.id, ++version, `native-${version}`); await f.tick(); };
  for (let i = 1; i <= 5; i++) append({kind:"body.commit",purpose:"progress",outputId:`p${i}`,text:`已确认事实${i}`});
  f.pump("group",true); await flush();
  expect(f.calls.at(-1)?.progress).toEqual([]);
  expect(f.calls.at(-1)?.content).toContain("> 已确认事实2\n>\n> 已确认事实3\n>\n> 已确认事实4\n>\n> 已确认事实5");
  expect(f.calls.at(-1)?.content).not.toContain("思考与排查中");
  expect(f.calls.at(-1)?.content).not.toContain("已确认事实1");
  append({kind:"body.start",outputId:"next"}); append({kind:"body.delta",outputId:"next",delta:"接下来核对剩余边界。"}); await flush();
  expect(f.calls.at(-1)?.progress).toEqual([]);
  expect(f.calls.at(-1)?.content).not.toContain("接下来核对剩余边界。");
  append({kind:"body.commit",purpose:"progress",outputId:"next",text:"接下来核对剩余边界。"}); await flush();
  expect(f.calls.at(-1)?.progress).toEqual([]);
  expect(f.calls.at(-1)?.content).toContain("> 已确认事实3\n>\n> 已确认事实4\n>\n> 已确认事实5\n>\n> 接下来核对剩余边界。");
  append({kind:"body.start",outputId:"answer"}); append({kind:"body.delta",outputId:"answer",delta:"最终答复"}); await flush();
  expect(f.calls.at(-1)?.content).not.toContain("最终答复");
  append({kind:"body.commit",outputId:"answer",text:"最终答复"}); append({kind:"terminal",code:"completed",resultOutputId:"answer"});
  f.ledger.publishStreamVersion(f.id, ++version, "native-final"); f.ledger.markStreamTerminal(f.id,version); await f.tick();
  expect(f.calls.at(-1)?.progress).toEqual([]);
  expect(f.calls.at(-1)?.content).toContain("最终答复");
  expect(f.calls.at(-1)?.content).not.toContain("思考与排查中");
});


test("monologue progress sanitizes local paths before rendering", async () => {
 const f=fixture("group",true);
 f.log.appendBatch(f.id,f.user,false,[{source:{taskId:f.id,runRound:1,sourceSeq:1},event:{kind:"body.commit",purpose:"progress",outputId:"p",text:`已读取 ${homedir()}/.voxloom/data/private.json`}}]);
 f.ledger.publishStreamVersion(f.id,1,"sanitized");f.pump("group",true);await f.tick();
 expect(f.calls.at(-1)!.progress).toEqual([]);
 expect(f.calls.at(-1)!.content).toContain("> 已读取");
 expect(f.calls.at(-1)!.content).not.toContain("思考与排查中");
 expect(JSON.stringify(f.calls)).not.toContain(homedir());
});


function narrationFixture(kind: "direct" | "group", native = false) {
  const clock = { at: 1_000_000 };
  const f = fixture(kind, native, () => clock.at); let seq = 0, version = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  const flush = async () => { f.ledger.publishStreamVersion(f.id, ++version, `n-${version}`); await f.tick(); };
  const note = (id: string, text: string) => append({ kind: "body.commit", purpose: "progress", outputId: id, text });
  const turn = () => { append({ kind: "stage", code: "tool_batch" }); append({ kind: "stage", code: "tool_batch_done" }); };
  return { f, clock, append, flush, note, turn, version: () => version, nextVersion: () => ++version };
}

test("group card appends human monologue thoughts chronologically in a Markdown blockquote", async () => {
  const { f, append, flush, note, turn } = narrationFixture("group");
  append({ kind: "status", code: "running" });
  f.pump("group", true);
  note("a", "我先核对一下发布限制"); turn(); await flush();
  const firstCard = f.calls.at(-1)!.content;
  expect(firstCard).toContain('<a atId="staff">Test</a>\n\n> 我先核对一下发布限制');
  expect(firstCard).not.toContain("思考与排查中");
  expect(firstCard).not.toContain("进展");
  note("b", "限制已经清楚，接着看迁移方案"); turn(); await flush();
  const secondCard = f.calls.at(-1)!.content;
  // Chronological append-only prefix match keeps DingTalk streaming flicker-free.
  expect(secondCard.startsWith(firstCard)).toBe(true);
  expect(secondCard).toContain("> 我先核对一下发布限制\n>\n> 限制已经清楚，接着看迁移方案");
});

test("group card shows calm human fallback rather than step counts when tool turns have no notes", async () => {
  const { f, append, flush, turn } = narrationFixture("group");
  append({ kind: "status", code: "running" });
  f.pump("group", true);
  turn(); turn(); turn(); await flush();
  const card = f.calls.at(-1)!.content;
  expect(card).toContain("> 先理一下这个问题，看看相关上下文…");
  expect(card).not.toContain("思考与排查中");
  expect(card).not.toContain("正在处理第");
  expect(card).not.toContain("进展");
});

test.each([false, true])("an unusable progress commit falls back to calm monologue and never shows raw text (native %s)", async native => {
  const { f, append, flush, note, turn } = narrationFixture("group", native);
  append({ kind: "status", code: "running" });
  f.pump("group", true);
  const raw = "## 草稿\n- 第一项 RAWMARK\n- 第二项\n```ts\ncode\n```";
  note("long", raw); turn(); await flush();
  const shown = JSON.stringify(f.calls.at(-1));
  expect(shown).not.toContain("RAWMARK");
  expect(shown).toContain("先理一下这个问题，看看相关上下文…");
  expect(shown).not.toContain("正在处理第");
});

test("structuredProgress group cards keep progress array empty and render monologue in Markdown body", async () => {
  const { f, append, flush, note, turn } = narrationFixture("group", true);
  append({ kind: "status", code: "running" });
  f.pump("group", true);
  await flush();
  expect(f.calls.at(-1)?.progress).toEqual([]);
  note("a", "先看第一件事"); turn(); await flush();
  note("b", "再看第二件事"); turn(); await flush();
  note("c", "最后确认第三件事"); turn(); await flush();
  const call = f.calls.at(-1)!;
  expect(call.progress).toEqual([]);
  expect(call.content).toContain("> 先看第一件事\n>\n> 再看第二件事\n>\n> 最后确认第三件事");
  expect(call.content).not.toContain("思考与排查中");
});

test("direct card renders human monologue thoughts in a Markdown blockquote", async () => {
  const { f, append, flush, note, turn } = narrationFixture("direct");
  append({ kind: "status", code: "running" });
  f.pump("direct");
  note("a", "先看第一件事"); turn(); note("b", "再看第二件事"); turn(); await flush();
  const card = f.calls.at(-1)!.content;
  expect(card).toBe("> 先看第一件事\n>\n> 再看第二件事");
});

test("narration never changes what degraded, blocked or private-tainted cards show", async () => {
  const { f, append, flush, note, turn } = narrationFixture("group");
  append({ kind: "status", code: "running" });
  note("a", "PRIVATE NOTE"); turn();
  f.pump("group", false);
  await flush();
  expect(JSON.stringify(f.calls)).not.toContain("PRIVATE NOTE");
  expect(f.calls.at(-1)!.content).not.toContain("正在处理第");
});

for (const kind of ["direct", "group"] as const) {
  test(`${kind} completed plain answer stays purely conversational with no tool-count or elapsed footer`, async () => {
    const { f, clock, append, note, turn } = narrationFixture(kind);
    f.pump(kind, true);
    append({ kind: "status", code: "running" });
    note("a", "我先查一下资料"); turn(); turn();
    f.ledger.publishStreamVersion(f.id, 1, "run"); await f.tick();
    f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: 100 }, event: { kind: "body.commit", outputId: "answer", text: "最终答复正文" } }]);
    clock.at += 20_000;
    f.log.appendBatch(f.id, f.user, true, [{ source: { taskId: f.id, runRound: 1, sourceSeq: 101 }, event: { kind: "terminal", code: "completed", resultOutputId: "answer" } }]);
    f.ledger.publishStreamVersion(f.id, 2, "done"); f.ledger.markStreamTerminal(f.id, 2); await f.tick();
    const last = f.calls.at(-1)!;
    expect(last.content).toContain("最终答复正文");
    expect(last.content).not.toContain("用时");
    expect(last.generationMeta).toBeUndefined();
    if (kind === "group") {
      const reply = f.ledger.publicReply(f.id)?.body;
      expect(reply).toContain("最终答复正文");
      expect(reply).not.toContain("用时");
      expect(reply).not.toContain("（执行");
    }
  });
}

async function finishedRun(kind: "direct" | "group", answer: string, setup?: (f: ReturnType<typeof fixture>) => void) {
  const n = narrationFixture(kind);
  setup?.(n.f);
  n.f.pump(kind, true);
  n.append({ kind: "status", code: "running" }); n.note("a", "我先查一下资料"); n.turn();
  n.f.ledger.publishStreamVersion(n.f.id, 1, "run"); await n.f.tick();
  n.clock.at += 20_000;
  n.f.log.appendBatch(n.f.id, n.f.user, false, [{ source: { taskId: n.f.id, runRound: 1, sourceSeq: 100 }, event: { kind: "body.commit", outputId: "answer", text: answer } }]);
  n.f.log.appendBatch(n.f.id, n.f.user, true, [{ source: { taskId: n.f.id, runRound: 1, sourceSeq: 101 }, event: { kind: "terminal", code: "completed", resultOutputId: "answer" } }]);
  n.f.ledger.publishStreamVersion(n.f.id, 2, "done"); n.f.ledger.markStreamTerminal(n.f.id, 2); await n.f.tick();
  return n.f;
}

test("tool-count recap footer stays absent on both plain and split completed answers", async () => {
  const plain = await finishedRun("group", "短答案");
  expect(plain.calls.at(-1)!.content).not.toContain("用时");
  expect(plain.calls.at(-1)!.generationMeta).toBeUndefined();
  const long = await finishedRun("group", "开头\n\n" + "核对完整正文。\n".repeat(1600) + "\n结尾");
  expect(long.calls.at(-1)!.content).not.toContain("后续内容见下方消息");
  expect(long.calls.at(-1)!.content.length).toBeLessThanOrEqual(10_000);
  expect(long.calls.at(-1)!.content).not.toContain("用时");
  expect(long.calls.at(-1)!.generationMeta).toBeUndefined();
});

test("recap is absent from a failed task", async () => {
  const n = narrationFixture("group");
  n.f.pump("group", true);
  n.append({ kind: "status", code: "running" }); n.note("a", "我先查一下"); n.turn();
  n.clock.at += 20_000;
  n.f.log.appendBatch(n.f.id, n.f.user, false, [{ source: { taskId: n.f.id, runRound: 1, sourceSeq: 100 }, event: { kind: "body.commit", outputId: "answer", text: "答复" } }]);
  n.f.log.appendBatch(n.f.id, n.f.user, true, [{ source: { taskId: n.f.id, runRound: 1, sourceSeq: 101 }, event: { kind: "terminal", code: "failed", resultOutputId: "answer" } }]);
  n.f.ledger.publishStreamVersion(n.f.id, 1, "done"); n.f.ledger.markStreamTerminal(n.f.id, 1); await n.f.tick();
  expect(n.f.calls.at(-1)!.content).not.toContain("用时");
  expect(n.f.calls.at(-1)!.generationMeta).toBeUndefined();
});

test("default create timeout (15s) survives a slow card creation while update timeout remains 5s", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-pump-create-timeout-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const log = new RunEventLog(root), user = randomUUID();
  const { intakeId: id } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: "group", messageId: "m-timeout", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "T" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "Synthetic" });
  ledger.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "group", recipient: null, mode: "streaming" });
  let time = 0, seq = 0;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const createGate = Promise.withResolvers<void>();
  const traces: StreamTraceStep[] = [];
  const send: StreamSendPort = {
    capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: false }),
    startStream: async () => { await createGate.promise; return { providerMessageId: "card-1", mode: "proactive" }; },
    updateStream: async () => new Promise(() => {}),
    sendFinalized: async () => ({ providerMessageId: "final-1", mode: "proactive" }),
  };
  // Deliberately omit updateTimeoutMs and createTimeoutMs to verify production defaults.
  const pump = new StreamDeliveryPump({ ledger, log, send, now, throttleMs: 1000, trace: step => traces.push(step), visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  cleanup.push(() => pump.stop());
  pump.start();
  const tick = async (ms: number) => { time += ms; for (const fn of listeners) fn(); await Bun.sleep(5); };
  const publish = (version: number, text: string) => {
    log.appendBatch(id, user, false, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "body.commit", outputId: `o${version}`, text } }]);
    ledger.publishStreamVersion(id, version, `d${version}`);
  };

  publish(1, "creating");
  await tick(1_000);
  // 8s exceeds the 5s update timeout, but is within the 15s create timeout.
  await tick(8_000);
  expect(traces.some(step => step.kind === "channel.stream_timeout")).toBe(false);
  expect(ledger.streamRecord(id)?.fallbackState).toBe("none");

  createGate.resolve();
  await Bun.sleep(5);
  expect(ledger.streamRecord(id)).toMatchObject({ createState: "created", ackedVersion: 1 });

  // Once created, a hung update times out after 5s.
  publish(2, "updating");
  await tick(1_000);
  await tick(6_000);
  expect(traces.some(step => step.kind === "channel.stream_timeout")).toBe(true);
  expect(ledger.streamRecord(id)?.fallbackState).toBe("required");
});

test("live trace from traceSteps renders sticky human monologue in Markdown, hides skills/tools, caps at 4 thoughts, and collapses on terminal", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-pump-trace-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const log = new RunEventLog(root), user = randomUUID();
  const { intakeId: id } = ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst",
    conversationId: "cv", conversationKind: "group", messageId: "m-trace",
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "T" },
    agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "帮我查下 MR 32000314 为什么挂了"
  });
  ledger.ensureStreamRecord({
    streamId: id, intakeId: id, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "conn", conversationId: "cv", conversationKind: "group", recipient: null, mode: "streaming"
  });
  let time = 0, seq = 0, version = 0;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const calls: Array<{ content: string; progress?: readonly string[]; final?: boolean }> = [];
  let traceSteps: TraceStep[] = [];
  const step = (kind: string, detail?: Record<string, unknown>): TraceStep => ({
    seq: ++seq, at: time, origin: "runtime", kind, level: "info", title: kind,
    ...(detail === undefined ? {} : { detail: detail as TraceStep["detail"] }),
  });
  const send: StreamSendPort = {
    capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: false, structuredProgress: true }),
    startStream: async p => { calls.push({ content: p.content, ...(p.progress === undefined ? {} : { progress: p.progress }) }); return { providerMessageId: "c1", mode: "proactive" }; },
    updateStream: async p => { calls.push({ content: p.content, ...(p.progress === undefined ? {} : { progress: p.progress }), final: p.final }); return { providerMessageId: "c1", mode: "proactive" }; },
    sendFinalized: async () => ({ providerMessageId: "f1", mode: "proactive" }),
  };
  const pump = new StreamDeliveryPump({
    ledger, log, send, now, throttleMs: 1000,
    traceSteps: () => traceSteps,
    visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }),
  });
  cleanup.push(() => pump.stop());
  pump.start();
  const push = async (event: UserRunEvent, terminal = false) => {
    log.appendBatch(id, user, terminal, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event }]);
    ledger.publishStreamVersion(id, ++version, `v${version}`);
    if (terminal) ledger.markStreamTerminal(id, version);
    time += 1000; for (const fn of listeners) fn(); await Bun.sleep(0);
  };

  // Turn 1: model opens with human intent; Turns 2–4: silent skill loading & bash commands MUST NOT erase it.
  traceSteps = [
    step("task.admitted"),
    step("run.started"),
    step("model.requested"),
    step("model.text", { text: "我先查这笔 MR 关联的流水 run，再定位失败 job 的日志签名。" }),
    step("model.tool.request.completed", { name: "control.submit_plan", arguments: { items: [{ id: "p1", title: "获取 MR 32000314 信息", status: "in_progress" }] } }),
    step("model.requested"),
    step("model.tool.request.completed", { name: "skill.activate", arguments: { skill_id: "a1:usage" } }),
    step("model.requested"),
    step("model.tool.request.completed", { name: "skill.read_resource", arguments: { resource_ref: "skill://abc" } }),
    step("model.requested"),
    step("model.tool.request.completed", { name: "bash", arguments: { command: "a1 repo mr view 32000314" } }),
  ];
  await push({ kind: "status", code: "running" });
  const first = calls.at(-1)!;
  expect(first.progress).toEqual([]);
  expect(first.content).toContain('<a atId="staff">T</a>\n\n> 我先查这笔 MR 关联的流水 run，再定位失败 job 的日志签名。');
  expect(first.content).not.toMatch(/思考与排查中|skill|bash|control|正在使用工具|正在执行|正在处理第|思考中/);

  // Plan milestone findings and subsequent model monologue thoughts roll up to 4 lines cleanly.
  traceSteps = [
    ...traceSteps,
    step("model.requested"),
    step("model.tool.request.completed", { name: "control.update_plan_item", arguments: { changes: [{ id: "p1", status: "completed", note: "MR 只改了 perf 单测，先把日志签名拉出来核对。" }] } }),
    step("model.requested"),
    step("model.text", { text: "失败签名已定位：onnx 精度分片 118 个子例全挂。接下来做跨分支对照，确认是否公共基线回归。" }),
    step("model.tool.request.completed", { name: "bash", arguments: { command: "a1 ci run list" } }),
    step("model.requested"),
    step("model.text", { text: "跨分支对照已确认：无关分支挂同一批 118 个子例，再核对一下 daily 基线语义。" }),
    step("model.tool.request.completed", { name: "mcp_knowloom-scope-abc_5d89bbaef138", arguments: { question: "HOLMES_DAILY_BRANCH 语义" } }),
  ];
  await push({ kind: "stage", code: "tool_batch" });
  const mid = calls.at(-1)!;
  expect(mid.progress).toEqual([]);
  expect(mid.content).toContain("> 我先查这笔 MR 关联的流水 run，再定位失败 job 的日志签名。");
  expect(mid.content).toContain("> MR 只改了 perf 单测，先把日志签名拉出来核对。");
  expect(mid.content).toContain("> 失败签名已定位：onnx 精度分片 118 个子例全挂。接下来做跨分支对照，确认是否公共基线回归。");
  expect(mid.content).toContain("> 跨分支对照已确认：无关分支挂同一批 118 个子例，再核对一下 daily 基线语义。");
  expect(mid.content).not.toMatch(/knowloom|5d89bbaef138|skill|bash|正在使用工具|使用了/);

  // 5th thought (entering answer turn) slides the 4-line rolling window (drops the oldest 1st thought).
  await push({ kind: "stage", code: "reply_started" });
  await push({ kind: "body.start", outputId: "answer" });
  const replying = calls.at(-1)!;
  expect(replying.content).not.toContain("我先查这笔 MR 关联的流水 run");
  expect(replying.content).toContain("> 思路理清了，正在整理最终答复…");

  // Terminal answer replaces the entire monologue blockquote cleanly.
  log.appendBatch(id, user, false, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "body.commit", outputId: "answer", text: "挂的是公共 onnx 精度基线回归，不是这笔 MR 改坏的。" } }]);
  await push({ kind: "terminal", code: "completed", resultOutputId: "answer" }, true);
  const done = calls.at(-1)!;
  expect(done.final).toBe(true);
  expect(done.progress).toEqual([]);
  expect(done.content).toContain("挂的是公共 onnx 精度基线回归，不是这笔 MR 改坏的。");
  expect(done.content).not.toContain("思考与排查中");
});
