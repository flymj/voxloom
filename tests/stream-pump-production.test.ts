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
import { formatGroupProgress, groupProgressLines, StreamDeliveryPump, type StreamSendPort, type StreamTraceStep } from "../src/dispatch/stream-pump.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function fixture(kind: "direct" | "group" = "direct", structuredProgress = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-pump-production-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const log = new RunEventLog(root), user = randomUUID();
  const { intakeId: id } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: kind, messageId: "fixture-message", sender: { clientId: "app", corpId: "fixture", subjectKind: "staff", subjectId: "staff", displayName: "Test" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "Synthetic" });
  ledger.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: kind === "group" ? "conversation" : "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: kind, recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  let time = 0, seq = 0, updatesHang = false;
  const createGate = Promise.withResolvers<void>(); let holdCreate = false;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const calls: Array<{ op: string; content: string; final?: boolean; error?: boolean; progress?: readonly string[] }> = [], traces: StreamTraceStep[] = [];
  const fallback = Promise.withResolvers<void>(); let holdFallback = false;
  const send: StreamSendPort = {
    capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: false, structuredProgress }),
    startStream: async p => { calls.push({ op: "start", content: p.content, ...(p.progress === undefined ? {} : {progress:p.progress}) }); if (holdCreate) await createGate.promise; return { providerMessageId: "one", mode: "proactive" }; },
    updateStream: async p => { calls.push({ op: "update", content: p.content, final: p.final, error: p.error, ...(p.progress === undefined ? {} : {progress:p.progress}) }); if (updatesHang) await new Promise(() => {}); return { providerMessageId: "one", mode: "proactive" }; },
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
  raw.exec(`ALTER TABLE stream_record DROP COLUMN fallback_state; PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION - 1}`); raw.close();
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

for (const [code, label, error] of [["completed", "本轮运行已结束", false], ["failed", "任务失败", true], ["cancelled", "任务已取消", false]] as const) {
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

test("group progress is a five-entry window, final streaming replaces it, and history remains durable",async()=>{
 const f=fixture("group");let seq=0;
 const append=(event:UserRunEvent)=>f.log.appendBatch(f.id,f.user,false,[{source:{taskId:f.id,runRound:1,sourceSeq:++seq},event}]);
 for(let i=1;i<=12;i++)append({kind:"body.commit",purpose:"progress",outputId:`p${i}`,text:`进展${i}：已核对第${i}项事实，继续检查剩余事项。`});
 f.ledger.publishStreamVersion(f.id,1,"progress");f.pump("group",true);await f.tick();
 let card=f.calls.at(-1)!.content;expect(card).toContain("进展12：");expect(card).toContain("进展8：");expect(card).not.toContain("进展7：");
 append({kind:"body.commit",purpose:"progress",outputId:"p13",text:"进展13：已确认边界，接下来整理适用方案。"});
 f.ledger.publishStreamVersion(f.id,2,"progress-next");await f.tick();
 card=f.calls.at(-1)!.content;expect(card).toContain("进展13：");expect(card).toContain("进展9：");expect(card).not.toContain("进展8：");
 expect(card.split("\n").filter(line=>line.startsWith("- "))).toHaveLength(5);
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
 card=f.calls.at(-1)!.content;expect(card).toContain("完整最终结论");expect(card).not.toContain("进展12：");expect(card).toContain("查看完整执行过程");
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
  expect(f.calls.at(-1)?.content).toBe("思考中");
  expect(f.calls.at(-1)?.final).not.toBe(true);
});

test.each(["direct", "group"] as const)("%s card rewrites one measured step line while the run is tool-only", async kind => {
  const f = fixture(kind); let seq = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  append({ kind: "status", code: "running" });
  for (let step = 1; step <= 3; step += 1) { append({ kind: "stage", code: "tool_batch" }); append({ kind: "stage", code: "tool_batch_done" }); }
  f.ledger.publishStreamVersion(f.id, 1, "steps"); f.pump(kind, true); await f.tick();
  const card = f.calls.at(-1)!.content;
  expect(card).toContain("已完成 3 步工具调用，正在推进下一步");
  expect(card.split("\n").filter(line => line.includes("步工具调用"))).toHaveLength(1);
  expect(card).not.toMatch(/返回 \d+ 条/);
  append({ kind: "stage", code: "tool_batch" });
  f.ledger.publishStreamVersion(f.id, 2, "step-4"); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("正在执行第 4 步工具调用");
  expect(f.calls.at(-1)!.content).not.toContain("已完成 3 步工具调用");
  append({ kind: "stage", code: "reply_started" });
  f.ledger.publishStreamVersion(f.id, 3, "reply"); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("已完成 4 步工具调用，正在整理结论");
  append({ kind: "body.start", outputId: "answer" });
  append({ kind: "body.commit", outputId: "answer", text: "结论正文" });
  f.ledger.publishStreamVersion(f.id, 4, "answer"); await f.tick();
  expect(f.calls.at(-1)!.content).toContain("结论正文");
  expect(f.calls.at(-1)!.content).not.toContain("步工具调用");
});

test("progress window keeps the latest five lines and refreshes the same window", () => {
  const lines = Array.from({ length: 12 }, (_, index) => `第${index + 1}行：已完成该步骤。`);
  expect(groupProgressLines([`${lines[0]}\n${lines[1]}`, lines.slice(2).join("\n")])).toEqual(lines.slice(7));
  const text = formatGroupProgress([lines.join("\n")]);
  expect(text.split("\n").slice(1)).toEqual(lines.slice(7).map(line => `- ${line}`));
  expect(text).not.toContain("第1行");
  expect(text).not.toContain("第2行");
  expect(text).not.toContain("第7行");
  expect(text).toContain("第8行");
  expect(text).toContain("第12行");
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
  expect(f.calls.some(call => call.content.includes(answer))).toBe(kind === "direct");
  f.log.appendBatch(f.id, f.user, true, [
    { source: { taskId: f.id, runRound: 1, sourceSeq: 4 }, event: { kind: "body.commit", outputId: "answer", text: answer } },
    { source: { taskId: f.id, runRound: 1, sourceSeq: 5 }, event: { kind: "terminal", code: "completed", resultOutputId: "answer" } },
  ]);
  f.ledger.publishStreamVersion(f.id, 3, "long-final"); f.ledger.markStreamTerminal(f.id, 3); await f.tick();
  if (kind === "direct") expect(f.calls.at(-1)?.content).toContain(answer);
  else {
    expect(f.calls.at(-1)?.content).toContain("开头必须保留");
    expect(f.calls.at(-1)?.content.length).toBeLessThan(answer.length);
  }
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

test.each([undefined, "https://console.example.test/"])("group history never publishes an unusable relative URL (%s)", async consoleUrl => {
  const f = fixture("group");
  f.publish(1, "完整回答", true); f.pump("group", true, false, consoleUrl); await f.tick();
  const text = f.calls.at(-1)!.content;
  expect(text).not.toContain("](/#tasks/");
  expect(text).toContain("查看完整执行过程");
  if (consoleUrl) expect(text).toContain(`](https://console.example.test/#tasks/${f.id})`);
  else expect(text).toContain("Console");
});


test("progress headings stay stable as each entry arrives", () => {
  expect(formatGroupProgress(["先核对限制"]).startsWith("进展\n")).toBe(true);
  expect(formatGroupProgress(["先核对限制", "再确认方案"]).startsWith("进展\n")).toBe(true);
});


test("native progress rows remain visible across unclassified streamed tool-turn prose", async () => {
  const f = fixture("group", true); let seq = 0; let version = 0;
  const append = (event: UserRunEvent) => f.log.appendBatch(f.id, f.user, false, [{ source: { taskId: f.id, runRound: 1, sourceSeq: ++seq }, event }]);
  const flush = async () => { f.ledger.publishStreamVersion(f.id, ++version, `native-${version}`); await f.tick(); };
  for (let i = 1; i <= 5; i++) append({kind:"body.commit",purpose:"progress",outputId:`p${i}`,text:`已确认事实${i}`});
  f.pump("group",true); await flush();
  expect(f.calls.at(-1)?.progress).toEqual([1,2,3,4,5].map(i=>`已确认事实${i}`));
  expect(f.calls.at(-1)?.content).not.toContain("已确认事实");
  append({kind:"body.start",outputId:"next"}); append({kind:"body.delta",outputId:"next",delta:"接下来核对剩余边界。"}); await flush();
  expect(f.calls.at(-1)?.progress).toEqual([1,2,3,4,5].map(i=>`已确认事实${i}`));
  expect(f.calls.at(-1)?.content).not.toContain("接下来核对剩余边界。");
  append({kind:"body.commit",purpose:"progress",outputId:"next",text:"接下来核对剩余边界。"}); await flush();
  expect(f.calls.at(-1)?.progress).toEqual(["已确认事实2","已确认事实3","已确认事实4","已确认事实5","接下来核对剩余边界。"]);
  append({kind:"body.start",outputId:"answer"}); append({kind:"body.delta",outputId:"answer",delta:"最终答复"}); await flush();
  expect(f.calls.at(-1)?.progress).toHaveLength(5);
  append({kind:"body.commit",outputId:"answer",text:"最终答复"}); append({kind:"terminal",code:"completed",resultOutputId:"answer"});
  f.ledger.publishStreamVersion(f.id, ++version, "native-final"); f.ledger.markStreamTerminal(f.id,version); await f.tick();
  expect(f.calls.at(-1)?.progress).toEqual([]);
  expect(f.calls.at(-1)?.content).toContain("最终答复");
});


test("native progress sanitizes local paths before clipping", async () => {
 const f=fixture("group",true);
 f.log.appendBatch(f.id,f.user,false,[{source:{taskId:f.id,runRound:1,sourceSeq:1},event:{kind:"body.commit",purpose:"progress",outputId:"p",text:`已读取 ${homedir()}/.voxloom/data/private.json`}}]);
 f.ledger.publishStreamVersion(f.id,1,"sanitized");f.pump("group",true);await f.tick();
 expect(f.calls.at(-1)!.progress).toHaveLength(1);
 expect(JSON.stringify(f.calls)).not.toContain(homedir());
});
