import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CHANNEL_LEDGER_SCHEMA_VERSION, ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import type { VisibilityFacts } from "../src/accounts/personal-tools/run-events/visibility.ts";
import { StreamDeliveryPump, type StreamSendPort, type StreamTraceStep } from "../src/dispatch/stream-pump.ts";
import { PrivateTaskSendRejected } from "../src/dispatch/private-task-delivery.ts";
import { ChannelSendError } from "../src/channels/contracts.ts";
import { createStreamDeliveryAdapter } from "../src/dispatch/stream-delivery-adapter.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

/** A group card whose final answer overflows the card: head on the card, tail durable and sent as plain messages. */
function fixture(answerChars = 19_000, recipient: { subjectKind: "staff"; subjectId: string } | null = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-pump-tail-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const log = new RunEventLog(root), user = randomUUID();
  const { intakeId: id } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: "group", messageId: "m", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "T" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "Synthetic" });
  ledger.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "group", recipient, mode: "streaming" });
  let time = 0, seq = 0;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const state = {
    plain: [] as string[], cards: [] as string[], traces: [] as StreamTraceStep[], visible: true,
    startTargets: [] as Array<{ senderId: string; senderDisplayName?: string }>,
    finalized: [] as string[],
    plainHook: (_call: number, _text: string): Promise<void> | void => {},
    cardHook: (_final: boolean): void => {},
    updateHook: (_final: boolean): Promise<void> | void => {},
  };
  const send: StreamSendPort = {
    capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: false, structuredProgress: false }),
    startStream: async p => { state.startTargets.push(p.target); state.cards.push(p.content); return { providerMessageId: "card", mode: "proactive" }; },
    updateStream: async p => { state.cardHook(p.final === true); await state.updateHook(p.final === true); state.cards.push(p.content); return { providerMessageId: "card", mode: "proactive" }; },
    sendFinalized: async p => { state.finalized.push(p.presentation.kind === "text" ? p.presentation.text : ""); return { providerMessageId: "finalized", mode: "proactive" }; },
    sendPlain: async (_s, _t, text) => { const call = state.plain.length; state.plain.push(text); await state.plainHook(call, text); return { providerMessageId: `plain-${call}`, mode: "proactive" }; },
  };
  const pump = (opts: { plain?: boolean; visibility?: () => VisibilityFacts } = {}) => {
    const channel: StreamSendPort = opts.plain === false ? (({ sendPlain: _omit, ...rest }) => rest)(send) : send;
    const p = new StreamDeliveryPump({ ledger, log, send: channel, consoleUrl: "https://console.example.test/", now, throttleMs: 1000, updateTimeoutMs: 500, trace: s => state.traces.push(s),
      visibility: opts.visibility ?? (() => ({ conversationKind: "group", publicGroupResult: state.visible, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false })) });
    cleanup.push(() => p.stop()); p.start(); return p;
  };
  async function tick(ms = 1000) { time += ms; for (const fn of listeners) fn(); await Bun.sleep(5); }
  function publish(version: number, text: string, terminal = false) {
    log.appendBatch(id, user, false, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "body.commit", outputId: `o${version}`, text } }]);
    ledger.publishStreamVersion(id, version, `digest${version}`);
    if (terminal) {
      log.appendBatch(id, user, true, [{ source: { taskId: id, runRound: 1, sourceSeq: ++seq }, event: { kind: "terminal", code: "completed", resultOutputId: `o${version}` } }]);
      ledger.markStreamTerminal(id, version);
    }
  }
  // Distinct lines so every chunk is recognisable.
  const answer = Array.from({ length: Math.ceil(answerChars / 100) }, (_, i) => `L${String(i).padStart(4, "0")} ${"x".repeat(93)}`).join("\n");
  const tailRows = () => { const raw = new Database(join(root, "control", "channel-tasks.sqlite")); try { return raw.query("SELECT idx,total,state,attempts,next_attempt_at AS next,length(text) AS len,reason FROM stream_tail WHERE kind='tail' ORDER BY idx").all() as Array<{ idx: number; total: number; state: string; attempts: number; next: number; len: number; reason: string | null }>; } finally { raw.close(); } };
  return { root, id, ledger, state, pump, time: () => time, tick, publish, answer, tailRows };
}
async function finish(f: ReturnType<typeof fixture>) {
  f.publish(1, "draft"); await f.tick();
  f.publish(2, f.answer, true); await f.tick(); await f.tick();
}

test("the tail is recorded when the terminal card settles, then sent in order and its text cleared", async () => {
  const f = fixture();
  let seen = null as { acked: number; rows: number } | null;
  f.state.plainHook = call => { if (call === 0) seen = { acked: f.ledger.streamRecord(f.id)!.ackedVersion, rows: f.tailRows().length }; };
  f.pump(); await finish(f);
  expect(f.state.cards.at(-1)).toContain("后续内容见下方消息");
  expect(f.state.plain.length).toBeGreaterThan(1);
  const total = f.state.plain.length;
  expect(seen).toEqual({ acked: 2, rows: total });
  f.state.plain.forEach((text, i) => expect(text.startsWith(`（接上文 ${i + 1}/${total}）`)).toBe(true));
  // Reassembled, head + tail is the whole answer, in order.
  const body = f.state.plain.map(t => t.replace(/^（接上文 \d+\/\d+）\n\n/u, "")).join("\n");
  const lines = [...body.matchAll(/L(\d{4})/g)].map(m => Number(m[1]));
  expect(lines).toEqual([...lines].sort((a, b) => a - b));
  expect(lines.at(-1)).toBe(Math.ceil(19_000 / 100) - 1);
  expect(f.tailRows().every(r => r.state === "sent" && r.len === 0)).toBe(true);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ ackedVersion: 2, fallbackState: "none" });
});

test("a failed chunk is retried with backoff and chunks already sent are not sent again", async () => {
  const f = fixture();
  let failed = false, failedAt = -1;
  f.state.plainHook = call => { if (call === 1 && !failed) { failed = true; failedAt = f.time(); throw new Error("provider hiccup"); } };
  f.pump(); await finish(f);
  expect(f.state.plain.length).toBe(2); // chunk 1 ok, chunk 2 failed
  expect(f.tailRows().slice(0, 2).map(r => [r.state, r.attempts])).toEqual([["sent", 1], ["pending", 1]]);
  expect(f.tailRows()[1]!.next).toBe(failedAt + 2000); // the delivery pump's first backoff step
  while (f.time() < failedAt + 1999) await f.tick(Math.min(500, failedAt + 1999 - f.time()));
  expect(f.state.plain.length).toBe(2); // still inside the backoff
  await f.tick(2000);
  const labels = f.state.plain.map(t => /^（接上文 (\d+)\//u.exec(t)![1]);
  expect(labels.slice(0, 4)).toEqual(["1", "2", "2", "3"]);
  expect(labels.filter(l => l === "1")).toHaveLength(1);
  expect(f.tailRows().every(r => r.state === "sent")).toBe(true);
});

test("a permanent or exhausted failure fails the chunk and every later one, clears text and traces", async () => {
  const f = fixture();
  f.state.plainHook = call => { if (call === 1) throw new PrivateTaskSendRejected("no", "robot_content_rejected"); };
  f.pump(); await finish(f);
  const rows = f.tailRows();
  expect(rows[0]!.state).toBe("sent");
  expect(rows.slice(1).every(r => r.state === "failed" && r.len === 0 && r.reason === "robot_content_rejected")).toBe(true);
  expect(f.state.traces.some(s => s.kind === "channel.answer_messages_failed")).toBe(true);
  await f.tick(5000); expect(f.state.plain.length).toBe(2);
  expect(f.ledger.pendingStreamIds()).toEqual([]);

  const g = fixture();
  g.state.plainHook = call => { if (call >= 1) throw new Error("down"); };
  g.pump(); await finish(g);
  for (let i = 0; i < 6; i += 1) await g.tick(130_000);
  expect(g.state.plain.length).toBe(1 + 5); // chunk 1, then chunk 2 five times
  expect(g.tailRows().slice(1).every(r => r.state === "failed" && r.len === 0)).toBe(true);
});

test("a new pump resumes at the first chunk that is not sent; a chunk left sending is sent again", async () => {
  const f = fixture();
  const hang = Promise.withResolvers<void>();
  f.state.plainHook = call => call === 1 ? hang.promise : undefined; // the process "dies" inside chunk 2
  const first = f.pump(); await finish(f);
  expect(f.tailRows().slice(0, 2).map(r => r.state)).toEqual(["sent", "sending"]);
  first.stop();
  const before = f.state.plain.length;
  f.state.plainHook = () => {};
  f.pump(); await f.tick();
  const labels = f.state.plain.slice(before).map(t => /^（接上文 (\d+)\//u.exec(t)![1]);
  expect(labels[0]).toBe("2"); // duplicate of the unknown chunk, never chunk 1 again
  expect(labels).not.toContain("1");
  expect(f.tailRows().every(r => r.state === "sent")).toBe(true);
  hang.resolve();
  await Bun.sleep(5); // the stale instance finishing late changes nothing
  expect(f.tailRows().every(r => r.state === "sent")).toBe(true);
});

test("a stale claim token cannot settle a chunk the newer owner is sending", async () => {
  const f = fixture();
  f.pump(); f.state.plainHook = () => new Promise(() => {}); await finish(f);
  const stale = f.tailRows()[0]!;
  expect(stale.state).toBe("sending");
  f.ledger.releaseStreamClaims("stream-delivery-pump");
  const again = f.ledger.claimStreamTailChunk("stream-delivery-pump", f.id, "tail", 1e9);
  expect(again).toMatchObject({ status: "chunk", idx: 0, attempts: 2 });
  expect(() => f.ledger.settleStreamTailChunk("stream-delivery-pump", f.id, "tail", 0, 1, { status: "sent" })).toThrow();
  expect(f.tailRows()[0]!.state).toBe("sending");
});

test("visibility denied between chunks stops the tail and clears the rest", async () => {
  const f = fixture();
  let denied = false;
  f.state.plainHook = () => { denied = true; };
  f.pump({ visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: !denied, recipientAddressable: false }) });
  await finish(f);
  expect(f.state.plain).toHaveLength(1);
  const rows = f.tailRows();
  expect(rows[0]!.state).toBe("sent");
  expect(rows.slice(1).every(r => r.state === "failed" && r.len === 0 && r.reason === "visibility_denied")).toBe(true);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test("a channel without sendPlain settles the tail failed and says so", async () => {
  const f = fixture();
  f.pump({ plain: false });
  await finish(f);
  expect(f.state.traces.some(s => s.kind === "channel.answer_messages_unavailable")).toBe(true);
  expect(f.tailRows().every(r => r.state === "failed" && r.len === 0 && r.reason === "channel_unsupported")).toBe(true);
});

test("a retried plain-message fallback does not resend chunks the channel already accepted", async () => {
  const f = fixture(7_000);
  // The terminal card update is rejected, so the whole answer goes out as plain messages.
  let failedOnce = false;
  f.state.cardHook = final => { if (final) throw new PrivateTaskSendRejected("card rejected", "robot_content_rejected"); };
  f.state.plainHook = call => { if (call === 1 && !failedOnce) { failedOnce = true; throw new Error("provider hiccup"); } };
  f.pump(); await finish(f);
  for (let i = 0; i < 4; i += 1) await f.tick(2000);
  const labels = f.state.plain.map(t => /^（完整回答 (\d+)\//u.exec(t)?.[1]);
  expect(labels.slice(0, 4)).toEqual(["1", "2", "2", "3"]);
  expect(labels.filter(l => l === "1")).toHaveLength(1);
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ fallbackState: "sent" });
});

test("a ledger from the previous schema version gains stream_tail and keeps its stream rows", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-tail-migrate-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const user = randomUUID();
  const before = ChannelTaskLedger.open(root);
  const { intakeId } = before.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: "group", messageId: "m", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "T" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "x" });
  before.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "group", recipient: null, mode: "streaming" });
  before.publishStreamVersion(intakeId, 1, "d");
  const stream = before.streamRecord(intakeId);
  before.close();
  const file = join(root, "control", "channel-tasks.sqlite");
  const old = new Database(file);
  old.exec(`DROP TABLE stream_tail; PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION - 1}`);
  old.close();
  const after = ChannelTaskLedger.open(root);
  const check = new Database(file);
  expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: CHANNEL_LEDGER_SCHEMA_VERSION });
  expect(check.query("SELECT name FROM sqlite_master WHERE name='stream_tail'").all()).toHaveLength(1);
  expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
  check.close();
  expect(after.streamRecord(intakeId)).toEqual(stream);
  after.syncStreamTail(intakeId, "tail", ["a", "b"]);
  expect(after.streamTailState(intakeId, "tail")).toMatchObject({ total: 2, open: 2 });
  after.close();
});

test("a terminal card send that ends without a definite answer is recorded as uncertain until a later send is acknowledged", async () => {
  const f = fixture(2_000);
  let calls = 0;
  const adapter = createStreamDeliveryAdapter({ ledger: f.ledger, now: () => f.time() });
  const handle = { adapter: "task_card" as const, ref: f.id, key: f.id };
  const seen: Array<{ uncertain: boolean | undefined; state: string | undefined }> = [];
  f.state.cardHook = final => {
    if (!final) return;
    calls += 1;
    if (calls === 1) throw new ChannelSendError("transient", "timed out after dispatch", undefined, { outcomeUnknown: true });
    seen.push({ uncertain: f.ledger.streamRecord(f.id)!.sendUncertain, state: adapter.receipt(handle)?.state });
  };
  f.pump(); await finish(f);
  for (let i = 0; i < 3; i += 1) await f.tick(2000);
  // The send is still repeated (nothing about what is sent or when changed), and the doubt was on record while it was open.
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(seen[0]).toEqual({ uncertain: true, state: "uncertain" });
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ sendUncertain: false, unknownSends: 1, ackedVersion: 2 });
  expect(adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true });
});

test("a card send that is definitely rejected or fails with a clear transient error is not recorded as unknown", async () => {
  const f = fixture(2_000);
  let calls = 0;
  f.state.cardHook = final => { if (final && ++calls === 1) throw new ChannelSendError("transient", "503 from the gateway, refused before processing", undefined, { httpStatus: 429 }); };
  f.pump(); await finish(f);
  for (let i = 0; i < 3; i += 1) await f.tick(2000);
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ sendUncertain: false, unknownSends: 0, ackedVersion: 2 });
});

test("a tail chunk whose send has no definite answer is marked, reported uncertain while open, and accepted with the duplicate flag once sent", async () => {
  const f = fixture();
  let failed = false;
  const adapter = createStreamDeliveryAdapter({ ledger: f.ledger, now: () => f.time() });
  const handle = { adapter: "task_card" as const, ref: f.id, key: f.id };
  let during: string | undefined;
  f.state.plainHook = call => {
    if (call === 1 && !failed) { failed = true; throw new ChannelSendError("transient", "reset after the request was written", undefined, { outcomeUnknown: true }); }
    if (call === 2 && during === undefined) during = adapter.receipt(handle)?.state;
  };
  f.pump(); await finish(f);
  const marked = (): number => { const raw = new Database(join(f.root, "control", "channel-tasks.sqlite")); try { return raw.query<{ n: number }, []>("SELECT COALESCE(SUM(resent_after_unknown),0) AS n FROM stream_tail WHERE kind='tail'").get()!.n; } finally { raw.close(); } };
  expect(marked()).toBe(1);
  expect(f.ledger.streamTailState(f.id, "tail")).toMatchObject({ resent: 1 });
  for (let i = 0; i < 4; i += 1) await f.tick(130_000);
  expect(during).toBe("uncertain"); // while the marked chunk was being sent again
  expect(f.tailRows().every(r => r.state === "sent")).toBe(true);
  expect(adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true });
});

test("a chunk left sending by a crash is marked on release and reads uncertain until it is sent", () => {
  const f = fixture();
  f.publish(1, f.answer, true);
  const claim = f.ledger.claimStreamSend("pump", f.id)!;
  f.ledger.settleStreamSend("pump", f.id, claim.version, { status: "created", tail: ["a", "b"] });
  const adapter = createStreamDeliveryAdapter({ ledger: f.ledger, now: () => f.time() });
  const handle = { adapter: "task_card" as const, ref: f.id, key: f.id };
  const chunk = f.ledger.claimStreamTailChunk("pump", f.id, "tail", 0);
  if (chunk.status !== "chunk") throw new Error("expected a chunk");
  expect(adapter.receipt(handle)).toMatchObject({ state: "queued", reason: "tail_open" }); // in flight, nothing lost yet
  f.ledger.releaseStreamClaims("pump");
  expect(adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "tail_send_unknown", resentAfterUnknown: true });
  const again = f.ledger.claimStreamTailChunk("pump", f.id, "tail", 0);
  if (again.status !== "chunk") throw new Error("expected a chunk");
  f.ledger.settleStreamTailChunk("pump", f.id, "tail", again.idx, again.attempts, { status: "sent" });
  expect(adapter.receipt(handle)).toMatchObject({ state: "queued", reason: "tail_open" }); // the marked chunk is accepted; the unmarked one remains
  const last = f.ledger.claimStreamTailChunk("pump", f.id, "tail", 0);
  if (last.status !== "chunk") throw new Error("expected a chunk");
  f.ledger.settleStreamTailChunk("pump", f.id, "tail", last.idx, last.attempts, { status: "sent" });
  expect(adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true });
});

test("a fallback plain-message chunk whose send has no definite answer is marked and reads uncertain while the fallback is pending", async () => {
  const f = fixture(2_000);
  const adapter = createStreamDeliveryAdapter({ ledger: f.ledger, now: () => f.time() });
  const handle = { adapter: "task_card" as const, ref: f.id, key: f.id };
  f.state.cardHook = final => { if (final) throw new PrivateTaskSendRejected("card rejected", "robot_content_rejected"); };
  let reading: string | undefined;
  f.state.plainHook = call => { if (call === 0) throw new ChannelSendError("transient", "timed out", undefined, { outcomeUnknown: true }); reading ??= adapter.receipt(handle)?.state; };
  f.pump(); await finish(f);
  for (let i = 0; i < 3; i += 1) await f.tick(2000);
  expect(reading).toBe("uncertain");
  expect(f.ledger.streamTailState(f.id, "fallback")).toMatchObject({ resent: 1 });
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ fallbackState: "sent" });
  expect(adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true });
});

test("a ledger at the previous schema version gains the unknown-outcome columns, keeping its stream and tail rows", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-unknown-migrate-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const user = randomUUID();
  const before = ChannelTaskLedger.open(root);
  const { intakeId } = before.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: "group", messageId: "m", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "T" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "x" });
  before.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "group", recipient: null, mode: "streaming" });
  before.publishStreamVersion(intakeId, 1, "d");
  before.markStreamTerminal(intakeId, 1);
  const claim = before.claimStreamSend("pump", intakeId)!;
  before.settleStreamSend("pump", intakeId, claim.version, { status: "created", receipt: "card", tail: ["t1", "t2"] });
  const stream = before.streamRecord(intakeId);
  const tail = before.streamTailState(intakeId, "tail");
  before.close();
  const file = join(root, "control", "channel-tasks.sqlite");
  const old = new Database(file);
  old.exec("ALTER TABLE stream_record DROP COLUMN send_uncertain; ALTER TABLE stream_record DROP COLUMN unknown_sends; ALTER TABLE stream_tail DROP COLUMN resent_after_unknown; PRAGMA user_version=22;");
  old.close();
  const after = ChannelTaskLedger.open(root);
  const check = new Database(file);
  expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: CHANNEL_LEDGER_SCHEMA_VERSION });
  expect(CHANNEL_LEDGER_SCHEMA_VERSION).toBeGreaterThanOrEqual(23);
  expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
  check.close();
  expect(after.streamRecord(intakeId)).toEqual({ ...stream!, sendUncertain: false, unknownSends: 0 });
  expect(after.streamTailState(intakeId, "tail")).toMatchObject({ ...tail!, resent: 0 });
  after.close();
});

test("permanent plain-message fallback rejection stops after one attempt, clears chunks, and leaves pendingStreamIds empty", async () => {
  const f = fixture(7_000);
  const adapter = createStreamDeliveryAdapter({ ledger: f.ledger, now: () => f.time() });
  const handle = { adapter: "task_card" as const, ref: f.id, key: f.id };
  f.state.cardHook = final => { if (final) throw new PrivateTaskSendRejected("card rejected", "robot_content_rejected"); };
  f.state.plainHook = () => { throw new ChannelSendError("permanent", "oto not allowed", "dingtalk_oto_not_allowed"); };
  const first = f.pump();
  await finish(f);
  for (let i = 0; i < 4; i += 1) await f.tick(130_000);
  expect(f.state.plain).toHaveLength(1);
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ fallbackState: "failed" });
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  const raw = new Database(join(f.root, "control", "channel-tasks.sqlite"));
  const fallbackRows = raw.query("SELECT state,attempts,length(text) AS len,reason FROM stream_tail WHERE kind='fallback' ORDER BY idx").all() as Array<{ state: string; attempts: number; len: number; reason: string | null }>;
  raw.close();
  expect(fallbackRows.length).toBeGreaterThan(1);
  expect(fallbackRows.every(r => r.state === "failed" && r.len === 0 && r.reason === "dingtalk_oto_not_allowed")).toBe(true);
  expect(f.state.traces.some(s => s.kind === "channel.stream_fallback_failed" && s.detail?.abandoned === true)).toBe(true);
  expect(adapter.receipt(handle)).toMatchObject({ state: "failed", reason: "tail_failed" });
  // Restarting the pump never retries the permanently failed fallback.
  first.stop();
  f.pump();
  await f.tick(130_000);
  expect(f.state.plain).toHaveLength(1);
  expect(f.ledger.pendingStreamIds()).toEqual([]);
});

test("permanent sendFinalized fallback rejection stops after one attempt and leaves pendingStreamIds empty", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-pump-finalized-perm-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const log = new RunEventLog(root), user = randomUUID();
  const { intakeId: id } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: "direct", messageId: "m", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "T" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "Synthetic" });
  ledger.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  log.appendBatch(id, user, false, [{ source: { taskId: id, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "o1", text: "final answer" } }]);
  log.appendBatch(id, user, true, [{ source: { taskId: id, runRound: 1, sourceSeq: 2 }, event: { kind: "terminal", code: "completed", resultOutputId: "o1" } }]);
  ledger.publishStreamVersion(id, 1, "d1");
  ledger.markStreamTerminal(id, 1);

  let time = 0, finalizedCalls = 0;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const send: StreamSendPort = {
    capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: false, structuredProgress: false }),
    startStream: async () => { throw new PrivateTaskSendRejected("card rejected", "robot_content_rejected"); },
    updateStream: async () => { throw new Error("unexpected update"); },
    sendFinalized: async () => { finalizedCalls += 1; throw new ChannelSendError("permanent", "oto not allowed", "dingtalk_oto_not_allowed"); },
  };
  const makePump = () => {
    const p = new StreamDeliveryPump({ ledger, log, send, now, throttleMs: 1000, updateTimeoutMs: 500, visibility: () => ({ conversationKind: "direct", tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true }) });
    cleanup.push(() => p.stop()); p.start(); return p;
  };
  const tick = async (ms = 1000) => { time += ms; for (const fn of listeners) fn(); await Bun.sleep(5); };
  const first = makePump();
  await tick(); await tick(130_000); await tick(130_000);
  expect(finalizedCalls).toBe(1);
  expect(ledger.streamRecord(id)).toMatchObject({ fallbackState: "failed" });
  expect(ledger.pendingStreamIds()).toEqual([]);
  const adapter = createStreamDeliveryAdapter({ ledger, now: () => time });
  expect(adapter.receipt({ adapter: "task_card", ref: id, key: id })).toMatchObject({ state: "failed", reason: "fallback_failed" });
  first.stop();
  makePump();
  await tick(130_000);
  expect(finalizedCalls).toBe(1);
});

test("retryable plain-message fallback backs off, preserves chunk attempts, and gives up after five attempts", async () => {
  const f = fixture(2_000);
  f.state.cardHook = final => { if (final) throw new PrivateTaskSendRejected("card rejected", "robot_content_rejected"); };
  let firstFailAt = -1;
  f.state.plainHook = call => { if (call === 0) firstFailAt = f.time(); throw new Error("temporary provider error"); };
  f.pump();
  await finish(f);
  expect(f.state.plain).toHaveLength(1);
  const readFallback = () => {
    const raw = new Database(join(f.root, "control", "channel-tasks.sqlite"));
    try { return raw.query("SELECT state,attempts,next_attempt_at AS next,length(text) AS len FROM stream_tail WHERE kind='fallback' ORDER BY idx").all() as Array<{ state: string; attempts: number; next: number; len: number }>; }
    finally { raw.close(); }
  };
  expect(readFallback()[0]).toMatchObject({ state: "pending", attempts: 1, next: firstFailAt + 2_000 });
  // Inside the first 2s backoff window, no retry happens (finish already ticked once past firstFailAt).
  while (f.time() < firstFailAt + 1_999) await f.tick(Math.min(500, firstFailAt + 1_999 - f.time()));
  expect(f.state.plain).toHaveLength(1);
  // Advance past the remaining backoff steps until exhaustion (5 total attempts).
  for (let i = 0; i < 6; i += 1) await f.tick(130_000);
  expect(f.state.plain).toHaveLength(5);
  expect(readFallback().every(r => r.state === "failed" && r.len === 0 && r.attempts === 5)).toBe(true);
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ fallbackState: "failed" });
  expect(f.ledger.pendingStreamIds()).toEqual([]);
  // syncStreamTail never resurrects failed chunks.
  f.ledger.syncStreamTail(f.id, "fallback", ["new text"]);
  expect(readFallback().every(r => r.state === "failed" && r.len === 0)).toBe(true);
});

test("a v23 ledger migrates to v24 and allows settling a required fallback to failed", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-v24-migrate-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const user = randomUUID();
  const before = ChannelTaskLedger.open(root);
  const { intakeId } = before.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cv", conversationKind: "direct", messageId: "m", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "T" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "x" });
  before.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cv", conversationKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  before.publishStreamVersion(intakeId, 1, "d");
  before.markStreamTerminal(intakeId, 1);
  before.requireStreamFallback(intakeId);
  before.close();

  // Recreate the v23 stream_record table with the narrow fallback_state CHECK constraint.
  const file = join(root, "control", "channel-tasks.sqlite");
  const old = new Database(file);
  const streamSql = old.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='stream_record'").get()!.sql;
  const v23Sql = streamSql.replace("('none','required','sent','failed')", "('none','required','sent')");
  expect(v23Sql).not.toContain("'failed'");
  old.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;");
  old.exec("DROP INDEX IF EXISTS stream_record_intake; PRAGMA legacy_alter_table=ON; ALTER TABLE stream_record RENAME TO stream_record_cur;");
  old.exec(v23Sql);
  old.exec("CREATE INDEX stream_record_intake ON stream_record(intake_id);");
  old.exec("INSERT INTO stream_record SELECT * FROM stream_record_cur; DROP TABLE stream_record_cur; PRAGMA legacy_alter_table=OFF;");
  old.exec("PRAGMA user_version=23; COMMIT; PRAGMA foreign_keys=ON;");
  old.close();

  const after = ChannelTaskLedger.open(root);
  const check = new Database(file);
  expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: CHANNEL_LEDGER_SCHEMA_VERSION });
  expect(CHANNEL_LEDGER_SCHEMA_VERSION).toBeGreaterThanOrEqual(24);
  expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
  check.close();
  expect(after.streamRecord(intakeId)).toMatchObject({ fallbackState: "required", terminalVersion: 1 });
  const claim = after.claimStreamSend("pump", intakeId)!;
  after.settleStreamSend("pump", intakeId, claim.version, { status: "failed", errorCode: "dingtalk_oto_not_allowed" });
  expect(after.streamRecord(intakeId)).toMatchObject({ fallbackState: "failed" });
  expect(after.pendingStreamIds()).toEqual([]);
  after.close();
});

test("a quarantined card gets a best-effort finalize after the plain fallback", async () => {
  const f = fixture(200);
  let rejected = false;
  f.state.updateHook = final => {
    if (final && !rejected) { rejected = true; throw new PrivateTaskSendRejected("card update rejected", "robot_content_rejected"); }
  };
  f.pump(); await finish(f);
  expect(f.state.plain.some(text => text.startsWith("（完整回答）"))).toBe(true);
  expect(f.state.cards.at(-1)).toContain("本轮回复已改为消息送达");
  expect(f.state.traces.some(s => s.kind === "channel.stream_abandoned_finalize_failed")).toBe(false);
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ fallbackState: "sent" });
});

test("a failed abandoned-card finalize only traces; the fallback stays accepted", async () => {
  const f = fixture(200);
  f.state.updateHook = final => { if (final) throw new PrivateTaskSendRejected("card gone", "robot_content_rejected"); };
  f.pump(); await finish(f);
  expect(f.state.plain.some(text => text.startsWith("（完整回答）"))).toBe(true);
  expect(f.state.traces.some(s => s.kind === "channel.stream_abandoned_finalize_failed")).toBe(true);
  expect(f.ledger.streamRecord(f.id)).toMatchObject({ fallbackState: "sent" });
});

test("the group card target names the intake sender for the @ mention", async () => {
  const f = fixture(200, { subjectKind: "staff", subjectId: "staff" });
  f.pump(); await finish(f);
  expect(f.state.startTargets[0]).toMatchObject({ senderId: "staff", senderDisplayName: "T" });
});

test("a group card names the asker even when the record carries a different recipient", async () => {
  const f = fixture(200, { subjectKind: "staff", subjectId: "other" });
  f.pump(); await finish(f);
  expect(f.state.startTargets[0]).toMatchObject({ senderId: "staff", senderDisplayName: "T" });
});

test("the group reply leads with the asker's question quote", async () => {
  const f = fixture(200);
  f.pump(); await finish(f);
  expect(f.state.cards[0]?.startsWith("> T: Synthetic\n\n")).toBe(true);
  expect(f.state.cards.at(-1)?.startsWith("> T: Synthetic\n\n")).toBe(true);
});

test("the group task card opens the answer with an @ chip after the question quote", async () => {
  const f = fixture(200, { subjectKind: "staff", subjectId: "staff" });
  f.pump(); await finish(f);
  expect(f.state.cards.at(-1)?.startsWith("> T: Synthetic\n\n<a atId=\"staff\">T</a> ")).toBe(true);
});

test("a group card renders the asker @ chip even with a different recipient", async () => {
  const f = fixture(200, { subjectKind: "staff", subjectId: "other" });
  f.pump(); await finish(f);
  expect(f.state.cards.at(-1)?.startsWith("> T: Synthetic\n\n<a atId=\"staff\">T</a> ")).toBe(true);
});

test("the finalized fallback card carries the quote and @ chip, plain messages do not", async () => {
  const f = fixture(200, { subjectKind: "staff", subjectId: "staff" });
  f.state.cardHook = final => { if (final) throw new PrivateTaskSendRejected("card rejected", "robot_content_rejected"); };
  f.pump({ plain: false }); await finish(f);
  expect(f.state.finalized[0]?.startsWith("> T: Synthetic\n\n<a atId=\"staff\">T</a> ")).toBe(true);
});
