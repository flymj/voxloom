// The delivery port's adapters against the REAL stores of each mechanism: every row of each adapter's mapping table (see the module
// doc comments) is produced by driving the store through its own API, then projected. Cross-adapter invariants follow at the end.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { createDeliveryPort, deliveryStatus, type DeliveryAdapter, type DeliveryIntent, type DeliveryState } from "../src/accounts/personal-tools/delivery-port.ts";
import { createChannelDeliveryAdapter } from "../src/dispatch/private-task-delivery-adapter.ts";
import { createGroupReplyDeliveryAdapter } from "../src/dispatch/group-reply-delivery-adapter.ts";
import { createStreamDeliveryAdapter } from "../src/dispatch/stream-delivery-adapter.ts";
import { createScheduleDeliveryAdapter, scheduleRef } from "../src/accounts/personal-tools/schedule-delivery-adapter.ts";
import { decideOutcomeKind } from "../src/accounts/personal-tools/run-outcome-kind.ts";
import { createTwinDeliveryAdapter, refineTwinOutcome, twinOutcomeHint } from "../src/accounts/personal-tools/digital-twin/delivery-adapter.ts";
import { apiViewState, createAgentApiDeliveryAdapter } from "../src/agents/api/delivery-adapter.ts";
import type { TwinDraft, TwinDraftStatus } from "../src/accounts/personal-tools/digital-twin/model.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) { try { close(); } catch { /* closed */ } } for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = (prefix: string): string => { const root = realpathSync(mkdtempSync(join(tmpdir(), prefix))); roots.push(root); return root; };
const OWNER = "11111111-1111-4111-8111-111111111111";
const STALE = 120_000;

function ledgerFixture() {
  const clock = { t: 1_000_000 };
  const ledger = ChannelTaskLedger.open(tmp("delivery-adapters-"), { now: () => clock.t }); closers.push(() => ledger.close());
  let n = 0;
  const submit = (over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cid", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff-1", displayName: "Ada" }, agentOwnerId: OWNER, agentId: "assistant", agentRevision: 1, text: "hello", ...over,
  }).intakeId;
  const adapter = createChannelDeliveryAdapter({ ledger, now: () => clock.t, staleAfterMs: STALE });
  const intent = (intakeId: string, over: Partial<DeliveryIntent> = {}): DeliveryIntent => ({ kind: "outcome", outcomeKind: "notify", audience: "initiator", idempotencyKey: "result", body: { text: "the answer" }, urgency: "immediate", route: { adapter: "channel", ref: intakeId }, ...over });
  const claim = () => ledger.claimDeliveries("sender", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10, now: clock.t });
  return { clock, ledger, submit, adapter, intent, claim };
}

describe("channel (ledger outbox) adapter", () => {
  test("every outbox state projects as documented, and an unknown send is never accepted", () => {
    const f = ledgerFixture();
    const intake = f.submit();
    const handle = f.adapter.deliver(f.intent(intake))!;
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "queued", attempts: 0, resentAfterUnknown: false });
    // in flight, claim younger than the stale threshold
    const [claimed] = f.claim();
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "queued", attempts: 1 });
    // the sender vanished: the claim is older than the threshold, the send's outcome is unknown
    f.clock.t += STALE + 1;
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "send_outcome_unknown" });
    // the pump releases it: queued again, but an earlier attempt may have reached the channel
    expect(f.ledger.releaseStale(undefined, { staleAfterMs: STALE })).toBe(1);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", resentAfterUnknown: true });
    // the resend succeeds: accepted, flagged as a possible duplicate
    const [again] = f.claim();
    f.ledger.settleDelivery("sender", again!.deliveryId, { status: "sent" }, again!.attempts);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true, attempts: 2 });
    expect(claimed!.deliveryId).toBe(again!.deliveryId);
  });

  test("a clear failure retries as queued, a permanent one is failed, and a give-up after an unknown send is uncertain", () => {
    const f = ledgerFixture();
    const a = f.adapter.deliver(f.intent(f.submit(), { idempotencyKey: "a" }))!;
    const [first] = f.claim();
    f.ledger.settleDelivery("sender", first!.deliveryId, { status: "retry", errorCode: "send_failed", nextAttemptAt: f.clock.t + 1000 }, first!.attempts);
    expect(f.adapter.receipt(a)).toMatchObject({ state: "queued", reason: "send_failed", resentAfterUnknown: false });
    f.clock.t += 2000;
    const [second] = f.claim();
    f.ledger.settleDelivery("sender", second!.deliveryId, { status: "failed", errorCode: "dingtalk_oto_not_allowed" }, second!.attempts);
    expect(f.adapter.receipt(a)).toMatchObject({ state: "failed", reason: "dingtalk_oto_not_allowed" });

    const b = f.adapter.deliver(f.intent(f.submit(), { idempotencyKey: "b" }))!;
    f.claim(); f.clock.t += STALE + 1; f.ledger.releaseStale(undefined, { staleAfterMs: STALE });
    const [resend] = f.claim();
    f.ledger.settleDelivery("sender", resend!.deliveryId, { status: "failed", errorCode: "send_failed" }, resend!.attempts);
    expect(f.adapter.receipt(b)).toMatchObject({ state: "uncertain", resentAfterUnknown: true });
  });

  test("intent kinds map to outbox kinds and the same idempotency key is one row", () => {
    const f = ledgerFixture();
    const intake = f.submit();
    for (const [kind, outcomeKind, key] of [["progress", undefined, "p"], ["decision_request", undefined, "d"], ["notice", undefined, "n"], ["outcome", "failed", "f"], ["outcome", "notify", "r"]] as const) {
      f.adapter.deliver(f.intent(intake, { kind, idempotencyKey: key, ...(outcomeKind === undefined ? {} : { outcomeKind }) }));
    }
    f.adapter.deliver(f.intent(intake, { idempotencyKey: "r" }));
    expect(f.ledger.listDeliveries({ intakeId: intake }).map(row => [row.dedupeKey, row.kind])).toEqual([["p", "status"], ["d", "question"], ["n", "notice"], ["f", "failure"], ["r", "result"]]);
  });

  test("outcomeOf reads the result of a task by its request id", () => {
    const f = ledgerFixture();
    const requestId = "22222222-2222-4222-8222-222222222222";
    const intake = f.submit();
    f.ledger.claimIntakeById("o", intake); f.ledger.settleIntake("o", intake, { outcome: "task", userId: OWNER, requestId });
    expect(f.adapter.outcomeOf!(requestId)).toBeNull();
    f.adapter.deliver(f.intent(intake));
    expect(f.adapter.outcomeOf!(requestId)?.state).toBe("queued");
    expect(f.adapter.outcomeOf!("33333333-3333-4333-8333-333333333333")).toBeNull();
  });

  test("a deferral from pacing sets the first attempt time; a failure of another task bypasses it (within one intake the outbox keeps order, see the module note)", () => {
    const f = ledgerFixture();
    const port = createDeliveryPort({ adapters: [f.adapter], pace: () => ({ action: "defer_until", until: f.clock.t + 3_600_000 }) });
    port.deliver(f.intent(f.submit(), { idempotencyKey: "slow", proactive: true }));
    port.deliver(f.intent(f.submit(), { idempotencyKey: "fail", outcomeKind: "failed", proactive: true }));
    expect(f.claim().map(row => row.dedupeKey)).toEqual(["fail"]);
    f.clock.t += 3_600_001;
    expect(f.claim().map(row => row.dedupeKey)).toEqual(["slow"]);
  });
});

describe("group reply (registry outbound) adapter", () => {
  function fixture() {
    const registry = Registry.open(join(tmp("delivery-group-"), "registry.sqlite")); closers.push(() => registry.close());
    const adapter = createGroupReplyDeliveryAdapter({ registry, now: () => clock.t });
    const clock = { t: 10_000 };
    const intent = (over: Partial<DeliveryIntent> = {}): DeliveryIntent => ({ kind: "outcome", outcomeKind: "notify", audience: "conversation", idempotencyKey: "inbox-1", body: { text: "group answer" }, urgency: "immediate",
      route: { adapter: "group_reply", ref: "inbox-1", address: { connectionId: "conn", conversationId: "group-1", inboundTransportEventId: "ev-1" } }, ...over });
    return { registry, adapter, clock, intent };
  }
  test("every queue state projects as documented", () => {
    const f = fixture();
    const handle = f.adapter.deliver(f.intent())!;
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "queued", attempts: 0 });
    const claimed = f.registry.claimOutbound("w1", f.clock.t, 50)!;
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "queued", attempts: 1 });
    f.registry.deferOutbound(claimed.outboundId, { owner: "w1", attempt: 1 }, "channel down", f.clock.t);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "queued", attempts: 0, reason: "channel down" });
    const second = f.registry.claimOutbound("w1", f.clock.t, 50)!;
    // the worker vanishes mid-send: the lease expires with the row still processing
    f.clock.t += 100;
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "send_outcome_unknown" });
    // the next claim sends again and records that the earlier outcome is unknown
    const third = f.registry.claimOutbound("w2", f.clock.t, 50)!;
    expect(third.resentAfterUnknown).toBe(1);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", resentAfterUnknown: true });
    f.registry.completeOutbound(third.outboundId, { owner: "w2", attempt: third.attemptCount }, "provider-msg-1");
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true, providerReceipt: "provider-msg-1" });
    expect(second.outboundId).toBe(third.outboundId);
  });
  test("dead is failed, dead after an unknown send is uncertain, and the same inbox key is one row", () => {
    const f = fixture();
    const a = f.adapter.deliver(f.intent())!;
    expect(f.adapter.deliver(f.intent())).toEqual(a);
    const row = f.registry.claimOutbound("w", f.clock.t, 50)!;
    f.registry.deadLetterOutbound(row.outboundId, { owner: "w", attempt: row.attemptCount }, "rejected");
    expect(f.adapter.receipt(a)).toMatchObject({ state: "failed", reason: "rejected" });
    const bIntent = f.intent({ idempotencyKey: "inbox-2", route: { adapter: "group_reply", ref: "inbox-2", address: { connectionId: "conn", conversationId: "group-1", inboundTransportEventId: "ev-2" } } });
    const b = f.adapter.deliver(bIntent)!;
    f.registry.claimOutbound("w", f.clock.t, 50); f.clock.t += 100;
    const resent = f.registry.claimOutbound("w2", f.clock.t, 50)!;
    f.registry.deadLetterOutbound(resent.outboundId, { owner: "w2", attempt: resent.attemptCount }, "gave up");
    expect(f.adapter.receipt(b)).toMatchObject({ state: "uncertain", resentAfterUnknown: true });
  });
  test("a send with no definite answer is retried as uncertain until a retry is accepted (the lease is not involved)", () => {
    const f = fixture();
    const handle = f.adapter.deliver(f.intent())!;
    const row = f.registry.claimOutbound("w", f.clock.t, 50)!;
    expect(f.registry.retryOutbound(row.outboundId, { owner: "w", attempt: row.attemptCount }, "timeout", f.clock.t, { outcomeUnknown: true })).toBe(true);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "send_outcome_unknown", resentAfterUnknown: true });
    const again = f.registry.claimOutbound("w", f.clock.t, 50)!;
    expect(again.resentAfterUnknown).toBe(1);
    f.registry.completeOutbound(again.outboundId, { owner: "w", attempt: again.attemptCount }, "p-1");
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true });
  });
  test("a clear retry stays queued and a give-up after an unknown send is uncertain", () => {
    const f = fixture();
    const a = f.adapter.deliver(f.intent())!;
    const row = f.registry.claimOutbound("w", f.clock.t, 50)!;
    f.registry.retryOutbound(row.outboundId, { owner: "w", attempt: row.attemptCount }, "refused", f.clock.t);
    expect(f.adapter.receipt(a)).toMatchObject({ state: "queued", resentAfterUnknown: false });
    const again = f.registry.claimOutbound("w", f.clock.t, 50)!;
    f.registry.deadLetterOutbound(again.outboundId, { owner: "w", attempt: again.attemptCount }, "gave up", { outcomeUnknown: true });
    expect(f.adapter.receipt(a)).toMatchObject({ state: "uncertain", resentAfterUnknown: true });
  });
  test("an intent without the group address facts is not taken", () => {
    const f = fixture();
    expect(f.adapter.deliver(f.intent({ route: { adapter: "group_reply", ref: "inbox-9" } }))).toBeNull();
  });
});

describe("task card (stream record) adapter", () => {
  function fixture() {
    const l = ledgerFixture();
    const adapter = createStreamDeliveryAdapter({ ledger: l.ledger, now: () => l.clock.t });
    const intakeId = l.submit();
    const stream = (id: string, mode: "streaming" | "legacy" = "streaming", intake = intakeId) => {
      l.ledger.ensureStreamRecord({ streamId: id, intakeId: intake, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cid", conversationKind: "direct", mode });
      return id;
    };
    const intent = (streamId: string, over: Partial<DeliveryIntent> = {}): DeliveryIntent => ({ kind: "outcome", outcomeKind: "notify", audience: "initiator", idempotencyKey: "final", body: { text: "answer" }, urgency: "immediate", route: { adapter: "task_card", ref: streamId }, ...over });
    const send = (streamId: string, tail?: string[], receipt = "card-1") => {
      const claim = l.ledger.claimStreamSend("pump", streamId)!;
      l.ledger.settleStreamSend("pump", streamId, claim.version, { status: "created", receipt, ...(tail === undefined ? {} : { tail }) });
    };
    return { ...l, adapter, intakeId, stream, intent, send };
  }
  test("progress is queued, the delivered terminal card is accepted with the provider receipt, and a second outcome changes nothing", () => {
    const f = fixture();
    const id = f.stream("s1");
    expect(f.adapter.receipt({ adapter: "task_card", ref: id, key: id })).toMatchObject({ state: "queued" });
    f.adapter.present!({ route: { adapter: "task_card", ref: id }, text: "working" });
    expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 1, terminalVersion: null });
    const handle = f.adapter.deliver(f.intent(id))!;
    expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 2, terminalVersion: 2 });
    expect(f.adapter.receipt(handle)?.state).toBe("queued"); // terminal published, not yet sent
    f.send(id);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "accepted", providerReceipt: "card-1" });
    f.adapter.deliver(f.intent(id));
    expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 2, terminalVersion: 2 });
    f.adapter.present!({ route: { adapter: "task_card", ref: id }, text: "late progress" }); // ignored once terminal
    expect(f.ledger.streamRecord(id)!.targetVersion).toBe(2);
  });
  test("a tail still being sent is queued (accepted chunks are known), a chunk lost to a crash is uncertain until sent, and a failed chunk is failed", () => {
    const f = fixture();
    const id = f.stream("s2");
    f.adapter.deliver(f.intent(id));
    f.send(id, ["part two", "part three"]);
    const handle = { adapter: "task_card" as const, ref: id, key: id };
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "queued", reason: "tail_open" });
    const first = f.ledger.claimStreamTailChunk("pump", id, "tail", f.clock.t);
    expect(first.status).toBe("chunk");
    // in flight: nothing is lost yet, so it stays queued (unchanged)
    expect(f.adapter.receipt(handle)?.state).toBe("queued");
    // the process died with the chunk `sending`; the release hands it back marked, and the adapter now says so (was: queued)
    f.ledger.releaseStreamClaims("pump");
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "tail_send_unknown", resentAfterUnknown: true });
    const retried = f.ledger.claimStreamTailChunk("pump", id, "tail", f.clock.t);
    if (retried.status !== "chunk") throw new Error("expected a chunk");
    f.ledger.settleStreamTailChunk("pump", id, "tail", retried.idx, retried.attempts, { status: "sent", receipt: "t0" });
    expect(f.adapter.receipt(handle)?.state).toBe("queued");
    const next = f.ledger.claimStreamTailChunk("pump", id, "tail", f.clock.t);
    if (next.status !== "chunk") throw new Error("expected a chunk");
    f.ledger.settleStreamTailChunk("pump", id, "tail", next.idx, next.attempts, { status: "failed", errorCode: "send_rejected" });
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "failed", reason: "tail_failed" });
  });
  test("a terminal send with no definite answer is uncertain until a later send is acknowledged, then accepted with the duplicate flag", () => {
    const f = fixture();
    const id = f.stream("s5");
    const handle = f.adapter.deliver(f.intent(id))!;
    const claim = f.ledger.claimStreamSend("pump", id)!;
    f.ledger.settleStreamSend("pump", id, claim.version, { status: "retry", sendUnknown: true });
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "card_send_unknown", resentAfterUnknown: true });
    f.send(id);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true, providerReceipt: "card-1" });
    expect(f.ledger.streamRecord(id)).toMatchObject({ sendUncertain: false, unknownSends: 1 });
  });
  test("an unknown outcome on a non-terminal version is not recorded; a clean retry stays queued", () => {
    const f = fixture();
    const id = f.stream("s6");
    f.adapter.present!({ route: { adapter: "task_card", ref: id }, text: "working" });
    const claim = f.ledger.claimStreamSend("pump", id)!;
    f.ledger.settleStreamSend("pump", id, claim.version, { status: "retry", sendUnknown: true });
    expect(f.ledger.streamRecord(id)).toMatchObject({ sendUncertain: false, unknownSends: 0 });
    expect(f.adapter.receipt({ adapter: "task_card", ref: id, key: id })?.state).toBe("queued");
  });
  test("a card given up on after an unknown send reads uncertain, not failed, and a plain fallback that is accepted settles it", () => {
    const f = fixture();
    const id = f.stream("s7");
    f.adapter.deliver(f.intent(id));
    const claim = f.ledger.claimStreamSend("pump", id)!;
    f.ledger.settleStreamSend("pump", id, claim.version, { status: "failed", errorCode: "send_rejected", sendUnknown: true });
    const handle = { adapter: "task_card" as const, ref: id, key: id };
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "card_send_unknown" });
    f.ledger.requireStreamFallback(id);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "uncertain", reason: "card_send_unknown" });
    const again = f.ledger.claimStreamSend("pump", id)!;
    f.ledger.settleStreamSend("pump", id, again.version, { status: "finalized", receipt: "plain-1" });
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true });
  });
  test("a finished tail is accepted", () => {
    const f = fixture();
    const id = f.stream("s3");
    f.adapter.deliver(f.intent(id)); f.send(id, ["only tail"]);
    const chunk = f.ledger.claimStreamTailChunk("pump", id, "tail", f.clock.t);
    if (chunk.status !== "chunk") throw new Error("expected a chunk");
    f.ledger.settleStreamTailChunk("pump", id, "tail", chunk.idx, chunk.attempts, { status: "sent" });
    expect(f.adapter.receipt({ adapter: "task_card", ref: id, key: id })?.state).toBe("accepted");
  });
  test("a failed card send is failed until the fallback is required (queued) and sent (accepted)", () => {
    const f = fixture();
    const id = f.stream("s4");
    f.adapter.deliver(f.intent(id));
    const claim = f.ledger.claimStreamSend("pump", id)!;
    f.ledger.settleStreamSend("pump", id, claim.version, { status: "failed", errorCode: "send_rejected" });
    const handle = { adapter: "task_card" as const, ref: id, key: id };
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "failed", reason: "card_not_created" });
    f.ledger.requireStreamFallback(id);
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "queued", reason: "fallback_pending" });
    const again = f.ledger.claimStreamSend("pump", id)!;
    f.ledger.settleStreamSend("pump", id, again.version, { status: "finalized", receipt: "plain-1" });
    expect(f.adapter.receipt(handle)).toMatchObject({ state: "accepted", providerReceipt: "plain-1" });
  });
  test("a permanently failed fallback projects as failed, or uncertain when an unknown send preceded it", () => {
    const f = fixture();
    const clean = f.stream("s-fb-fail");
    f.adapter.deliver(f.intent(clean));
    const c1 = f.ledger.claimStreamSend("pump", clean)!;
    f.ledger.settleStreamSend("pump", clean, c1.version, { status: "failed", errorCode: "send_rejected" });
    f.ledger.requireStreamFallback(clean);
    const c2 = f.ledger.claimStreamSend("pump", clean)!;
    f.ledger.settleStreamSend("pump", clean, c2.version, { status: "failed", errorCode: "dingtalk_oto_not_allowed" });
    expect(f.ledger.streamRecord(clean)?.fallbackState).toBe("failed");
    expect(f.adapter.receipt({ adapter: "task_card", ref: clean, key: clean })).toMatchObject({ state: "failed", reason: "fallback_failed" });

    const uncertain = f.stream("s-fb-uncertain");
    f.adapter.deliver(f.intent(uncertain));
    const u1 = f.ledger.claimStreamSend("pump", uncertain)!;
    f.ledger.settleStreamSend("pump", uncertain, u1.version, { status: "failed", errorCode: "send_rejected", sendUnknown: true });
    f.ledger.requireStreamFallback(uncertain);
    const u2 = f.ledger.claimStreamSend("pump", uncertain)!;
    f.ledger.settleStreamSend("pump", uncertain, u2.version, { status: "failed", errorCode: "send_rejected" });
    expect(f.ledger.streamRecord(uncertain)?.fallbackState).toBe("failed");
    expect(f.adapter.receipt({ adapter: "task_card", ref: uncertain, key: uncertain })).toMatchObject({ state: "uncertain", reason: "card_send_unknown", resentAfterUnknown: true });
  });
  test("a legacy stream is not this adapter's, a decision request publishes without closing the card, and a notice is not taken", () => {
    const f = fixture();
    const legacy = f.stream("legacy", "legacy", f.submit());
    expect(f.adapter.receipt({ adapter: "task_card", ref: legacy, key: legacy })).toBeNull();
    const id = f.stream("s5");
    f.adapter.deliver(f.intent(id, { kind: "decision_request", idempotencyKey: "q" }));
    expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 1, terminalVersion: null });
    expect(f.adapter.deliver(f.intent(id, { kind: "notice" }))).toBeNull();
  });
});

describe("schedule adapter", () => {
  function fixture() {
    const root = tmp("delivery-schedule-");
    const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); closers.push(() => control.close());
    const store = control.schedules();
    const NOW = Date.parse("2026-11-16T00:00:00Z");
    const adapter = createScheduleDeliveryAdapter({ store, now: () => NOW });
    const occurrence = () => {
      const schedule = store.create({ userId: OWNER, ownerAccountId: OWNER, agentId: "agent", message: "digest", schedule: { kind: "interval", everySeconds: 900 }, destination: { kind: "task_page" }, createdFromRequestId: "console:t", now: NOW });
      store.materializeDue(schedule.nextRunAt!);
      return { scheduleId: schedule.scheduleId, scheduledFor: schedule.nextRunAt! };
    };
    const state = (o: { scheduleId: string; scheduledFor: number }) => adapter.receipt({ adapter: "schedule", ref: scheduleRef(o.scheduleId, o.scheduledFor), key: "k" });
    return { store, adapter, occurrence, state };
  }
  test("every delivery outcome projects as documented; suppressed and merged are suppressed; a lost send is uncertain", () => {
    const f = fixture();
    const table: Array<[string | null, DeliveryState, string | undefined]> = [
      [null, "queued", undefined], ["delivered", "accepted", undefined], ["suppressed", "suppressed", "repeat"], ["merged:3", "suppressed", "merged"],
      ["fallback:send_rejected:send_uncertain", "uncertain", "send_rejected:send_uncertain"], ["fallback:binding_invalid:schedule_changed", "failed", "binding_invalid:schedule_changed"],
      ["fallback:send_timeout", "failed", "send_timeout"],
    ];
    for (const [outcome, state, reason] of table) {
      const o = f.occurrence();
      if (outcome !== null) expect(f.store.recordDelivery(o.scheduleId, o.scheduledFor, outcome as never)).toBe(true);
      expect(f.state(o)).toMatchObject({ state, ...(reason === undefined ? {} : { reason }) });
    }
  });
  test("a started send with no recorded result is queued (in flight), and a silent record never overrides it", () => {
    const f = fixture();
    const o = f.occurrence();
    expect(f.store.beginSend(o.scheduleId, o.scheduledFor, "key-1")).toBe(true);
    expect(f.state(o)).toMatchObject({ state: "queued", reason: "send_in_flight" });
    const handle = f.adapter.recordSuppressed!({ kind: "outcome", outcomeKind: "silent", audience: "initiator", idempotencyKey: "k", body: { text: "" }, urgency: "immediate", route: { adapter: "schedule", ref: scheduleRef(o.scheduleId, o.scheduledFor) } }, "silent")!;
    expect(handle).not.toBeNull();
    expect(f.state(o)?.state).toBe("queued");
  });
  test("a silent outcome through the port is recorded on the occurrence, sends nothing and is idempotent", () => {
    const f = fixture();
    const o = f.occurrence();
    const port = createDeliveryPort({ adapters: [f.adapter] });
    const silent: DeliveryIntent = { kind: "outcome", outcomeKind: "silent", audience: "initiator", idempotencyKey: "s", body: { text: "NO_REPLY" }, urgency: "pace", proactive: true, route: { adapter: "schedule", ref: scheduleRef(o.scheduleId, o.scheduledFor) } };
    const handle = port.deliver(silent)!;
    port.deliver(silent);
    expect(f.store.occurrence(o.scheduleId, o.scheduledFor)?.deliveryOutcome).toBe("silent");
    expect(port.receipt(handle)).toMatchObject({ state: "suppressed", reason: "silent" });
    expect(f.adapter.deliver(silent)).toBeNull(); // the schedule record is not a sender
  });
});

describe("digital twin adapter", () => {
  function fixture() {
    const root = tmp("delivery-twin-");
    const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); closers.push(() => control.close());
    const store = control.digitalTwins();
    const identity = { ownerAccountId: "owner", organizationId: "org", subjectId: "self", generation: 1 };
    const authority = { version: 2 as const, twinId: "twin-1", identity, conversationId: "room", triggerMessageId: "question", senderId: "sender", groupId: "g", groupRevision: 1, configRevision: 1, replyMode: "approval" as const, agentId: "agent", agentRevision: 1, scopeFingerprint: "fp" };
    let n = 0;
    const draft = (status: TwinDraftStatus = "pending", taskId = `task-${++n}`): TwinDraft => store.insertDelivery({ id: `draft-${taskId}`, taskId, authority: { ...authority, triggerMessageId: `q-${taskId}` }, text: "answer", digest: "d", revision: 1, status, createdAt: 1, updatedAt: 1, expiresAt: 10_000_000, idempotencyKey: `draft-${taskId}` });
    const adapter = createTwinDeliveryAdapter({ store, now: () => 5 });
    return { store, adapter, draft };
  }
  test("every draft status projects as documented, and `unknown` is uncertain, never accepted", () => {
    const f = fixture();
    const table: Array<[TwinDraftStatus, DeliveryState, string | undefined, TwinDraft["receipt"]?]> = [
      ["pending", "queued", undefined], ["awaiting_approval", "queued", "awaiting_approval"], ["sending", "queued", "sending"],
      ["accepted", "accepted", undefined, { status: "accepted", messageId: "m1" }], ["sent", "accepted", undefined, { status: "sent", messageId: "m2" }],
      ["unknown", "uncertain", "delivery_unconfirmed", { status: "unknown", reason: "delivery_unconfirmed" }], ["failed", "failed", "twin_send_not_authorized", { status: "failed", reason: "twin_send_not_authorized" }],
      ["rejected", "suppressed", "rejected"], ["cancelled", "suppressed", "cancelled"], ["expired", "suppressed", "expired"],
    ];
    for (const [status, state, reason, receipt] of table) {
      const draft = f.draft("pending");
      if (status !== "pending") expect(f.store.transitionDelivery(draft.id, draft.revision, "pending", status, 7, receipt)).not.toBeNull();
      expect(f.adapter.outcomeOf!(draft.taskId)).toMatchObject({ state, ...(reason === undefined ? {} : { reason }) });
    }
    const accepted = f.draft("pending"); f.store.transitionDelivery(accepted.id, 1, "pending", "accepted", 7, { status: "accepted", messageId: "m1" });
    expect(f.adapter.outcomeOf!(accepted.taskId)?.providerReceipt).toBe("m1");
  });
  test("the task view's outcomeKind (from twinOutcomeHint) agrees with the adapter and the Agent API projection for every draft status", () => {
    const f = fixture();
    const kindOf = (taskId: string) => { const hint = twinOutcomeHint(f.store, taskId); return refineTwinOutcome(decideOutcomeKind({ status: "completed", text: "answer", silenceAllowed: true, held: hint.held }), hint); };
    const table: Array<[TwinDraftStatus, string, DeliveryState]> = [
      ["pending", "notify", "queued"], ["awaiting_approval", "needs_decision", "queued"], ["accepted", "notify", "accepted"], ["sent", "notify", "accepted"],
      ["failed", "failed", "failed"], ["unknown", "uncertain", "uncertain"], ["rejected", "silent", "suppressed"], ["cancelled", "silent", "suppressed"], ["expired", "silent", "suppressed"],
    ];
    for (const [status, kind, state] of table) {
      const draft = f.draft("pending");
      if (status !== "pending") expect(f.store.transitionDelivery(draft.id, draft.revision, "pending", status, 7, status === "accepted" || status === "sent" ? { status, messageId: "m" } : undefined)).not.toBeNull();
      const outcomeKind = kindOf(draft.taskId);
      expect(outcomeKind).toBe(kind as never);
      expect(f.adapter.outcomeOf!(draft.taskId)?.state).toBe(state);
      // The Agent API projection of that view: silent is suppressed, a held or sent result is served (the view is the channel).
      expect(apiViewState({ status: "completed", outcomeKind: outcomeKind as never }, 1)?.state).toBe(outcomeKind === "silent" ? "suppressed" : "accepted");
    }
    // A held draft that the owner approves and the twin sends moves needs_decision to notify.
    const held = f.draft("awaiting_approval");
    expect(kindOf(held.taskId)).toBe("needs_decision");
    f.store.transitionDelivery(held.id, held.revision, "awaiting_approval", "sent", 8, { status: "sent", messageId: "m" });
    expect(kindOf(held.taskId)).toBe("notify");
    // No draft: an observed_without_reply fact is silent; an unknown task leaves the ordinary decision.
    f.store.recordTwinResult("obs-9", "completed", "observed_without_reply", 9);
    expect(twinOutcomeHint(f.store, "obs-9")).toEqual({ held: false, silent: true, failed: false, uncertain: false });
    expect(twinOutcomeHint(f.store, "never-seen")).toEqual({ held: false, silent: false, failed: false, uncertain: false });
  });
  test("a lost send recovered as unknown can later be refined by a proven receipt", () => {
    const f = fixture();
    const d = f.draft("pending");
    f.store.transitionDelivery(d.id, 1, "pending", "sending", 6, undefined, { token: "t", pid: 1, fingerprint: "f", bootId: "b", bootTime: 1 });
    f.store.transitionDelivery(d.id, 2, "sending", "unknown", 7, { status: "unknown", reason: "delivery_unconfirmed" });
    expect(f.adapter.outcomeOf!(d.taskId)?.state).toBe("uncertain");
    f.store.transitionDelivery(d.id, 3, "unknown", "sent", 8, { status: "sent", messageId: "late" });
    expect(f.adapter.outcomeOf!(d.taskId)).toMatchObject({ state: "accepted", providerReceipt: "late" });
  });
  test("a NO_REPLY observation (no draft) is suppressed, through the port too: no draft is created and a repeat changes nothing", () => {
    const f = fixture();
    const port = createDeliveryPort({ adapters: [f.adapter] });
    const silent: DeliveryIntent = { kind: "outcome", outcomeKind: "silent", audience: "conversation", idempotencyKey: "s", body: { text: "NO_REPLY" }, urgency: "pace", proactive: true, route: { adapter: "twin", ref: "obs-1" } };
    const handle = port.deliver(silent)!;
    port.deliver(silent);
    expect(f.store.deliveryForTask("obs-1")).toBeNull();
    expect(f.store.deliveryResultFacts("obs-1").map(x => [x.status, x.reason])).toEqual([["completed", "observed_without_reply"]]);
    expect(port.receipt(handle)).toMatchObject({ state: "suppressed", reason: "silent" });
    f.store.recordTwinResult("fail-1", "failed", "owner_message_unconfirmed", 9);
    expect(f.adapter.outcomeOf!("fail-1")).toMatchObject({ state: "failed", reason: "owner_message_unconfirmed" });
  });
});

describe("Agent API adapter", () => {
  test("only a final or waiting view is delivered, and it is accepted: the view is the channel", () => {
    expect(apiViewState({ status: "running" }, 1)).toBeNull();
    expect(apiViewState({ status: "queued" }, 1)).toBeNull();
    for (const status of ["completed", "failed", "cancelled", "waiting_for_input", "waiting_for_approval", "unknown"]) expect(apiViewState({ status }, 1)).toMatchObject({ state: "accepted", reason: status });
    expect(apiViewState({ status: "completed", outcomeKind: "silent" }, 1)?.state).toBe("suppressed");
    expect(apiViewState({ status: "failed", outcomeKind: "uncertain" }, 1)?.state).toBe("accepted"); // the outcome is uncertain; its reporting is not
  });
  test("an unknown task has no delivery", () => {
    expect(createAgentApiDeliveryAdapter({ view: () => null }).outcomeOf!("t")).toBeNull();
  });
});

describe("cross-adapter", () => {
  test("a channel task reads uncertain from deliveryStatus while the API view alone would say accepted", () => {
    const f = ledgerFixture();
    const requestId = "44444444-4444-4444-8444-444444444444";
    const intake = f.submit(); f.ledger.claimIntakeById("o", intake); f.ledger.settleIntake("o", intake, { outcome: "task", userId: OWNER, requestId });
    const handle = f.adapter.deliver(f.intent(intake))!;
    f.claim(); f.clock.t += STALE + 1;
    const api = createAgentApiDeliveryAdapter({ view: () => ({ status: "completed", outcomeKind: "notify" }) });
    expect(deliveryStatus(requestId, [api])).toEqual({ state: "accepted", resentAfterUnknown: false });
    expect(deliveryStatus(requestId, [api, f.adapter])).toEqual({ state: "uncertain", resentAfterUnknown: false });
    expect(f.adapter.receipt(handle)?.state).toBe("uncertain");
  });
  test("a schedule record that says silent wins over a card the pump closed without sending", () => {
    const l = ledgerFixture();
    const root = tmp("delivery-cross-");
    const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); closers.push(() => control.close());
    const schedules = control.schedules();
    const NOW = Date.parse("2026-11-16T00:00:00Z");
    const schedule = schedules.create({ userId: OWNER, ownerAccountId: OWNER, agentId: "agent", message: "digest", schedule: { kind: "interval", everySeconds: 900 }, destination: { kind: "task_page" }, createdFromRequestId: "console:t", now: NOW });
    schedules.materializeDue(schedule.nextRunAt!);
    schedules.recordSilent(schedule.scheduleId, schedule.nextRunAt!);
    const requestId = "55555555-5555-4555-8555-555555555555";
    const intake = l.ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cid", conversationKind: "direct", messageId: "sched-1",
      sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff-1", displayName: "Ada" }, agentOwnerId: OWNER, agentId: "assistant", agentRevision: 1, text: "digest",
      scheduleOrigin: { scheduleId: schedule.scheduleId, scheduledFor: schedule.nextRunAt!, userId: OWNER } } as SubmitIntakeInput).intakeId;
    l.ledger.claimIntakeById("o", intake); l.ledger.settleIntake("o", intake, { outcome: "task", userId: OWNER, requestId });
    // the pump ends a silent schedule card by settling it `created` with no send: the card record alone reads accepted
    l.ledger.ensureStreamRecord({ streamId: "sched-card", intakeId: intake, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cid", conversationKind: "direct", mode: "streaming" });
    l.ledger.publishStreamVersion("sched-card", 1, "d"); l.ledger.markStreamTerminal("sched-card", 1);
    const claim = l.ledger.claimStreamSend("pump", "sched-card")!; l.ledger.settleStreamSend("pump", "sched-card", claim.version, { status: "created" });
    const card = createStreamDeliveryAdapter({ ledger: l.ledger });
    const schedule_ = createScheduleDeliveryAdapter({ store: schedules, ledger: l.ledger, now: () => NOW });
    expect(card.outcomeOf!(requestId)?.state).toBe("accepted");
    expect(schedule_.outcomeOf!(requestId)?.state).toBe("suppressed");
    expect(deliveryStatus(requestId, [card, schedule_])?.state).toBe("suppressed");
  });
  test("every adapter that can be asked about an unknown task answers null", () => {
    const l = ledgerFixture();
    const adapters: DeliveryAdapter[] = [l.adapter, createStreamDeliveryAdapter({ ledger: l.ledger }), createScheduleDeliveryAdapter({ store: { occurrence: () => null, recordSilent: () => false, recordDelivery: () => false }, ledger: l.ledger })];
    expect(deliveryStatus("66666666-6666-4666-8666-666666666666", adapters)).toBeNull();
  });
});
