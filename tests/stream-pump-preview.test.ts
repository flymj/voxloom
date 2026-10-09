// The stream pump for a workbench conversation: a live preview of the answer text, nothing else. The DingTalk card behaviour is covered
// by stream-pump.test.ts and stream-pump-production.test.ts; here the same pump runs with `preview` selecting the workbench stream.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import type { UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
import { StreamDeliveryPump, type StreamSendPort } from "../src/dispatch/stream-pump.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const ACCOUNT = randomUUID();

function fixture(options: { startFails?: boolean; approvalActive?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-pump-preview-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const log = new RunEventLog(root);
  const { intakeId: id } = ledger.submitIntake({ provider: "workbench", hostAccountId: ACCOUNT, connectionId: "wb", installationId: "inst", conversationId: "agent:a", conversationKind: "direct", messageId: "m1", sender: { clientId: "wb", corpId: ACCOUNT, subjectKind: "account", subjectId: ACCOUNT, displayName: "Ada" }, agentOwnerId: ACCOUNT, agentId: "a", agentRevision: 1, text: "hi" });
  ledger.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: "direct", hostAccountId: ACCOUNT, connectionId: "wb", conversationId: "agent:a", conversationKind: "direct", recipient: { subjectKind: "account", subjectId: ACCOUNT }, mode: "streaming" });
  let time = 0, seq = 0, version = 0;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const calls: Array<{ op: string; content: string; final?: boolean; error?: boolean; title?: string }> = [];
  const send: StreamSendPort = {
    capabilities: () => { throw new Error("a preview never asks the channel for capabilities"); },
    startStream: async (p) => { calls.push({ op: "start", content: p.content, title: p.title }); if (options.startFails) throw new Error("worker down"); return undefined; },
    updateStream: async (p) => { calls.push({ op: "update", content: p.content, final: p.final, error: p.error }); return undefined; },
    sendFinalized: async (p) => { calls.push({ op: "finalized", content: p.presentation.kind === "text" ? p.presentation.text : "" }); return { providerMessageId: "x", mode: "proactive" }; },
  };
  const pump = new StreamDeliveryPump({
    ledger, log, send, now, throttleMs: 1000, previewThrottleMs: 250,
    preview: (record) => ledger.getIntake(record.intakeId)?.provider === "workbench",
    visibility: () => ({ conversationKind: "direct", tainted: true, epoch: 1, approvalActive: options.approvalActive ?? true, recipientAddressable: true }),
  });
  cleanup.push(() => pump.stop()); pump.start();
  async function tick(ms = 250) { time += ms; for (const fn of listeners) fn(); await Bun.sleep(0); await Bun.sleep(0); }
  const publish = (events: UserRunEvent[], terminal?: "completed" | "failed" | "cancelled") => {
    log.appendBatch(id, ACCOUNT, false, events.map((event) => ({ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event })));
    version += 1;
    ledger.publishStreamVersion(id, version, `digest${version}`);
    if (terminal !== undefined) {
      log.appendBatch(id, ACCOUNT, true, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "terminal", code: terminal } }]);
      version += 1;
      ledger.publishStreamVersion(id, version, `digest${version}`); ledger.markStreamTerminal(id, version);
    }
  };
  const finish = (code: "completed" | "failed" | "cancelled" = "completed") => {
    log.appendBatch(id, ACCOUNT, true, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "terminal", code } }]);
    version += 1;
    ledger.publishStreamVersion(id, version, `digest${version}`); ledger.markStreamTerminal(id, version);
  };
  return { id, ledger, log, calls, tick, publish, finish };
}

const delta = (text: string, outputId = "o1"): UserRunEvent => ({ kind: "body.delta", outputId, delta: text });

test("the preview carries the answer text only, grows with it, and starts with a plain title", async () => {
  const f = fixture();
  f.publish([{ kind: "status", code: "running" }, { kind: "stage", code: "run_started" }]);
  await f.tick(); // nothing to show yet: a start with an empty text opens the stream
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("Hel")]);
  await f.tick();
  f.publish([delta("lo, wor")]);
  await f.tick();
  f.publish([delta("ld")]);
  await f.tick();
  expect(f.calls.map((c) => [c.op, c.content])).toEqual([["start", ""], ["update", "Hel"], ["update", "Hello, wor"], ["update", "Hello, world"]]);
  expect(f.calls[0]!.title).toBe("任务回复");
  // no status line, no stage text, no progress notice: this is not the DingTalk card
  for (const call of f.calls) expect(call.content).not.toMatch(/执行中|已开始执行|进度暂不可用/u);
});

test("updates arrive at the preview cadence, not the card's, and an unchanged text is not sent again", async () => {
  const f = fixture();
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("A")]);
  await f.tick();
  f.publish([delta("B")]);
  await f.tick(100); // inside the preview throttle
  expect(f.calls.map((c) => c.content)).toEqual(["A"]);
  await f.tick(200);
  expect(f.calls.map((c) => c.content)).toEqual(["A", "AB"]);
  f.publish([{ kind: "stage", code: "tool_batch" }]);
  await f.tick(); await f.tick();
  // the stage ends the text: the empty text goes out once, then nothing repeats
  expect(f.calls.map((c) => c.content)).toEqual(["A", "AB", ""]);
  f.publish([{ kind: "stage", code: "tool_batch_done" }]);
  await f.tick(); await f.tick();
  expect(f.calls.map((c) => c.content)).toEqual(["A", "AB", ""]);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test("a settled turn stays visible until something else happens, a question ends it, and the next turn starts clean", async () => {
  const f = fixture();
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("First turn"), { kind: "body.commit", outputId: "o1", text: "First turn" }]);
  await f.tick();
  f.publish([{ kind: "question", text: "Which project?" }]);
  await f.tick(); await f.tick();
  f.publish([{ kind: "stage", code: "reply_started" }, { kind: "body.start", outputId: "o2" }, delta("Second")]);
  await f.tick(); await f.tick();
  expect(f.calls.map((c) => [c.op, c.content])).toEqual([["start", "First turn"], ["update", ""], ["update", "Second"]]);
});

test("a discarded candidate leaves nothing on screen", async () => {
  const f = fixture();
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("draft")]);
  await f.tick();
  f.publish([{ kind: "body.reset", outputId: "o1", reasonCode: "tool_turn" }]);
  await f.tick(); await f.tick();
  expect(f.calls.map((c) => c.content)).toEqual(["draft", ""]);
});

test("the end of the task closes the stream with an empty final update: the answer itself is the stored message", async () => {
  const f = fixture();
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("The answer"), { kind: "body.commit", outputId: "o1", text: "The answer" }]);
  await f.tick();
  f.finish("completed");
  await f.tick(); await f.tick();
  expect(f.calls.at(-1)).toMatchObject({ op: "update", content: "", final: true, error: false });
  expect(f.calls.some((c) => c.op === "finalized")).toBe(false);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test("a failed or cancelled task closes the same way, without the card's error state", async () => {
  for (const code of ["failed", "cancelled"] as const) {
    const f = fixture();
    f.publish([{ kind: "body.start", outputId: "o1" }, delta("partial")]);
    await f.tick();
    f.finish(code);
    await f.tick(); await f.tick();
    expect(f.calls.at(-1)).toMatchObject({ op: "update", content: "", final: true, error: false });
  }
});

test("a task that ends before anything was shown opens no stream at all", async () => {
  const f = fixture();
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("quick")]);
  f.finish("completed");
  await f.tick(); await f.tick();
  expect(f.calls).toEqual([]);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  expect(f.ledger.streamRecord(f.id)!.terminalVersion).not.toBeNull();
});

test("a stream that cannot start is dropped after its retries and never falls back to a finalized message", async () => {
  const f = fixture({ startFails: true });
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("text")]);
  for (let i = 0; i < 12; i += 1) await f.tick(31_000);
  f.finish("completed");
  for (let i = 0; i < 6; i += 1) await f.tick(31_000);
  expect(f.calls.every((c) => c.op === "start")).toBe(true);
  // the preview's own bookkeeping is settled (the fallback is acknowledged without a send): nothing keeps the pump busy
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  expect(f.calls.some((c) => c.op === "finalized")).toBe(false);
});

test("a task whose approval is no longer active shows no text", async () => {
  const f = fixture({ approvalActive: false });
  f.publish([{ kind: "body.start", outputId: "o1" }, delta("secret")]);
  await f.tick();
  expect(f.calls.map((c) => c.content)).toEqual([""]);
});
