import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ClaimedDelivery, type IntakeView, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { CONSOLE_UNREACHABLE_TEXT, createChannelDeliverySend, PrivateTaskDeliveryPump, privateTaskSendTarget } from "../src/dispatch/private-task-delivery.ts";
import { createChannelDeliveryAdapter } from "../src/dispatch/private-task-delivery-adapter.ts";
import { ChannelSendError, type MessageTarget, type FinalizedSend } from "../src/channels/contracts.ts";

const roots: string[] = [];
const open: ChannelTaskLedger[] = [];
afterEach(() => {
  for (const l of open.splice(0)) { try { l.close(); } catch { /* closed */ } }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const OTHER_HOST = "99999999-9999-4999-8999-999999999999";
const OWNER = "11111111-1111-4111-8111-111111111111";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "private-delivery-")); roots.push(root);
  const clock = { t: 1_000_000 };
  const ledger = ChannelTaskLedger.open(root, { now: () => clock.t }); open.push(ledger);
  let n = 0;
  const submit = (over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst",
    conversationId: "cid", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff-1", displayName: "Ada" },
    agentOwnerId: OWNER, agentId: "assistant", agentRevision: 1, text: "hello", ...over,
  }).intakeId;
  const enqueue = (intakeId: string, key: string, text = `body-${key}`, over: Record<string, unknown> = {}) =>
    ledger.enqueueDelivery({ intakeId, dedupeKey: key, kind: "result", audience: "initiator", text, ...over }).deliveryId;
  const sent: Array<{ text: string; key: string }> = [];
  let behavior: (d: ClaimedDelivery) => void = () => {};
  const pump = (over: Record<string, unknown> = {}) => new PrivateTaskDeliveryPump({
    ledger, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, owner: "serve-test", now: () => clock.t,
    send: async (d) => { behavior(d); sent.push({ text: d.text, key: d.dedupeKey }); }, ...over,
  });
  const raw = () => new Database(join(root, "control", "channel-tasks.sqlite"), { readonly: true });
  return { root, clock, ledger, submit, enqueue, sent, pump, raw, setBehavior: (f: (d: ClaimedDelivery) => void) => { behavior = f; } };
}

describe("delivery attempts", () => {
  test("every attempt gets a row with the HTTP status and DingTalk code; the final success has none", async () => {
    const f = setup();
    const id = f.submit();
    const deliveryId = f.enqueue(id, "result");
    let calls = 0;
    f.setBehavior(() => {
      calls += 1;
      if (calls === 1) throw new ChannelSendError("transient", "boom", undefined, { httpStatus: 503, providerCode: "ServiceUnavailable" });
    });
    const p = f.pump();
    await p.tick();
    f.clock.t += 60_000;
    await p.tick();
    const rows = f.ledger.listDeliveryAttempts({ deliveryId });
    expect(rows.map(r => [r.attempt, r.httpStatus, r.dingtalkCode, r.errorCode])).toEqual([[1, 503, "ServiceUnavailable", "send_failed"], [2, null, null, null]]);
    expect(rows[0]!.detail).toBe("transient:ChannelSendError");
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "sent", attempts: 2 });
  });

  test("a permanent OTO rejection records the status, the raw code and the mapped error code", async () => {
    const f = setup();
    const id = f.submit();
    const deliveryId = f.enqueue(id, "result");
    f.setBehavior(() => { throw new ChannelSendError("permanent", "no", "dingtalk_oto_not_allowed", { httpStatus: 400, providerCode: "chatbotId.notAllow.sendOTO" }); });
    await f.pump().tick();
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "dingtalk_oto_not_allowed" });
    expect(f.ledger.listDeliveryAttempts({ deliveryId })).toMatchObject([{ attempt: 1, httpStatus: 400, dingtalkCode: "chatbotId.notAllow.sendOTO", errorCode: "dingtalk_oto_not_allowed", detail: "permanent:ChannelSendError" }]);
  });

  test("a repeating tick failure is logged at most once a minute", async () => {
    const { setLogWriterForTest, resetLoggerForTest } = await import("../src/observability/logger.ts");
    resetLoggerForTest();
    const lines: string[] = [];
    const restore = setLogWriterForTest(line => lines.push(line));
    try {
      const f = setup();
      f.ledger.close();
      const p = f.pump();
      await p.tick(); await p.tick(); await p.tick();
      expect(lines.filter(l => l.includes("private_task_delivery_tick_failed"))).toHaveLength(1);
    } finally { restore(); resetLoggerForTest(); }
  });
});

describe("PrivateTaskDeliveryPump", () => {
  test("sends once, settles sent and clears the body", async () => {
    const f = setup();
    const id = f.submit();
    f.enqueue(id, "result", "SECRET-REPLY");
    const p = f.pump();
    await p.tick(); await p.tick();
    expect(f.sent).toEqual([{ text: "SECRET-REPLY", key: "result" }]);
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "sent", attempts: 1, errorCode: null });
    const db = f.raw();
    expect((db.query("SELECT body FROM outbox").get() as { body: string | null }).body).toBeNull();
    db.close();
  });

  test("seq 2 waits for seq 1 to settle", async () => {
    const f = setup();
    const id = f.submit();
    f.enqueue(id, "a"); f.enqueue(id, "b");
    let fail = true;
    f.setBehavior((d) => { if (d.dedupeKey === "a" && fail) throw new Error("boom"); });
    const p = f.pump();
    await p.tick();
    expect(f.sent.map((s) => s.key)).toEqual([]);
    f.clock.t += 2_000; fail = false;
    await p.tick();
    await p.tick();
    expect(f.sent.map((s) => s.key)).toEqual(["a", "b"]);
  });

  test("retry follows the backoff schedule and fails after maxAttempts; error text never stored", async () => {
    const f = setup();
    const id = f.submit();
    f.enqueue(id, "r");
    f.setBehavior(() => { throw new Error("TOKEN-LEAK-123"); });
    const p = f.pump({ maxAttempts: 5 });
    const view = () => f.ledger.listDeliveries({ intakeId: id })[0]!;
    for (const delay of [2_000, 10_000, 30_000, 120_000]) {
      const before = f.clock.t;
      await p.tick();
      expect(view()).toMatchObject({ state: "queued", errorCode: "send_failed", nextAttemptAt: before + delay });
      const attempts = view().attempts;
      f.clock.t = before + delay - 1;
      await p.tick();
      expect(view().attempts).toBe(attempts); // not due yet
      f.clock.t = before + delay;
    }
    await p.tick();
    expect(view()).toMatchObject({ state: "failed", attempts: 5, errorCode: "send_failed" });
    const db = f.raw();
    expect(JSON.stringify(db.query("SELECT * FROM outbox").all())).not.toContain("TOKEN-LEAK");
    db.close();
  });

  test("a non-retryable error fails at once with send_rejected", async () => {
    const f = setup();
    const id = f.submit();
    f.enqueue(id, "x");
    f.setBehavior(() => { throw Object.assign(new Error("nope"), { retryable: false }); });
    await f.pump().tick();
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", attempts: 1, errorCode: "send_rejected" });
  });

  test("a permanent ChannelSendError is also rejected", async () => {
    const f = setup();
    const id = f.submit();
    f.enqueue(id, "x");
    f.setBehavior(() => { throw new ChannelSendError("permanent", "gone"); });
    await f.pump().tick();
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "send_rejected" });
  });

  test("a stale sending row is released and sent again", async () => {
    const f = setup();
    const id = f.submit();
    f.enqueue(id, "s");
    expect(f.ledger.claimDeliveries("crashed", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 5 })).toHaveLength(1);
    const p = f.pump({ staleAfterMs: 60_000 });
    await p.tick();
    expect(f.sent).toHaveLength(0);
    f.clock.t += 60_000;
    // releaseStale only releases this pump's own claims, so the crashed owner is the same identity on restart.
    await f.pump({ owner: "crashed", staleAfterMs: 60_000 }).tick();
    expect(f.sent).toEqual([{ text: "body-s", key: "s" }]);
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "sent", attempts: 2, resentAfterUnknown: 1 });
    expect(f.ledger.listDeliveryAttempts({ intakeId: id }).map((a) => a.detail)).toEqual(["sent:resent_after_unknown_1"]);
  });

  test("a send with no definite answer is retried, counted like a crash-lost send, recorded in the attempts, and reads uncertain until a retry is accepted", async () => {
    const f = setup();
    const id = f.submit();
    const deliveryId = f.enqueue(id, "u");
    const adapter = createChannelDeliveryAdapter({ ledger: f.ledger, now: () => f.clock.t });
    const handle = { adapter: "channel" as const, ref: id, key: deliveryId };
    let calls = 0;
    f.setBehavior(() => { if (++calls === 1) throw new ChannelSendError("transient", "reset after write", undefined, { outcomeUnknown: true }); });
    const p = f.pump();
    await p.tick();
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "queued", resentAfterUnknown: 1, errorCode: "send_failed" });
    expect(adapter.receipt(handle)).toMatchObject({ state: "uncertain", resentAfterUnknown: true });
    f.clock.t += 60_000;
    await p.tick();
    expect(f.ledger.listDeliveryAttempts({ deliveryId }).map(a => a.detail)).toEqual(["transient:ChannelSendError:outcome_unknown", "sent:resent_after_unknown_1"]);
    expect(adapter.receipt(handle)).toMatchObject({ state: "accepted", resentAfterUnknown: true });
  });

  test("a clear transient failure and a permanent one are not counted as unknown; a give-up after unknown is uncertain", async () => {
    const f = setup();
    const id = f.submit();
    const clear = f.enqueue(id, "clear");
    f.setBehavior(() => { throw new ChannelSendError("transient", "429", undefined, { httpStatus: 429 }); });
    await f.pump({ maxAttempts: 1 }).tick();
    expect(f.ledger.getDelivery(clear)).toMatchObject({ state: "failed", resentAfterUnknown: 0 });
    const other = f.submit();
    const perm = f.enqueue(other, "perm");
    f.setBehavior(() => { throw new ChannelSendError("permanent", "gone", undefined, { outcomeUnknown: true }); });
    await f.pump().tick();
    expect(f.ledger.getDelivery(perm)).toMatchObject({ state: "failed", resentAfterUnknown: 0 });
    const third = f.submit();
    const giveUp = f.enqueue(third, "giveup");
    f.setBehavior(() => { throw new ChannelSendError("transient", "timeout", undefined, { outcomeUnknown: true }); });
    await f.pump({ maxAttempts: 1 }).tick();
    const adapter = createChannelDeliveryAdapter({ ledger: f.ledger, now: () => f.clock.t });
    expect(f.ledger.getDelivery(giveUp)).toMatchObject({ state: "failed", resentAfterUnknown: 1 });
    expect(adapter.receipt({ adapter: "channel", ref: third, key: giveUp })).toMatchObject({ state: "uncertain" });
  });

  test("only deliveries of its own host account are taken", async () => {
    const f = setup();
    const mine = f.submit(); const theirs = f.submit({ hostAccountId: OTHER_HOST });
    f.enqueue(mine, "m"); f.enqueue(theirs, "t");
    await f.pump().tick();
    expect(f.sent.map((s) => s.key)).toEqual(["m"]);
    expect(f.ledger.listDeliveries({ intakeId: theirs })[0]!.state).toBe("queued");
  });

  test("robot targets of an intake without a known session fail robot_session_unknown and are not sent", async () => {
    const f = setup();
    const id = f.submit();
    f.enqueue(id, "rb", "x", { targetKind: "robot", robotId: "robot-1" });
    await f.pump().tick();
    expect(f.sent).toHaveLength(0);
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "robot_session_unknown" });
  });

  test("a session reset cannot release a queued robot result from a knowledge-protected task", async () => {
    const f = setup(), id = f.submit({ conversationKind: "group", ingressRobotCode: "robot" });
    const requestId = "22222222-2222-4222-8222-222222222222";
    f.ledger.claimIntake("console", { limit: 1, staleAfterMs: 1000 });
    f.ledger.settleIntake("console", id, { outcome: "task", userId: OWNER, requestId });
    const session = f.ledger.openSession({ userId: OWNER, agentOwnerId: OWNER, agentId: "assistant", connectionScope: "dingtalk:app:corp", conversationId: "cid" });
    f.enqueue(id, "result:robot", "KB-SECRET", { targetKind: "robot", robotId: "robot-1" });
    f.ledger.markRequestKnowledgeAccess(OWNER, requestId, session.scopeKey, session.epoch);
    f.ledger.resetSession(session.scopeKey);
    await f.pump().tick();
    expect(f.sent).toEqual([]);
    expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "robot_session_tainted" });
  });

  test("console-unreachable notice: once, after the threshold, only for queued intake of this host", async () => {
    const f = setup();
    const claimed = f.submit(); const settled = f.submit(); const other = f.submit({ hostAccountId: OTHER_HOST });
    f.ledger.claimIntake("console", { limit: 10, staleAfterMs: 60_000 }); // claims all three
    const fresh = f.submit(); const freshOther = f.submit({ hostAccountId: OTHER_HOST });
    f.ledger.settleIntake("console", settled, { outcome: "reply" });
    const p = f.pump({ unreachableAfterMs: 30_000 });
    await p.tick();
    expect(f.sent).toHaveLength(0);
    f.clock.t += 30_000;
    await p.tick(); await p.tick(); await p.tick();
    expect(f.sent).toEqual([{ text: CONSOLE_UNREACHABLE_TEXT, key: "console_unreachable" }]);
    const rows = (id: string) => f.ledger.listDeliveries({ intakeId: id });
    expect(rows(fresh)).toHaveLength(1);
    expect(rows(fresh)[0]).toMatchObject({ kind: "notice", audience: "conversation", targetKind: "conversation", state: "sent" });
    for (const id of [claimed, settled, other, freshOther]) expect(rows(id)).toHaveLength(0);
    // a new pump (restart) does not queue a second one
    await f.pump().tick();
    expect(rows(fresh)).toHaveLength(1);
  });
});

describe("privateTaskSendTarget", () => {
  const setupTargets = () => {
    const f = setup();
    const direct = f.submit();
    const group = f.submit({ conversationId: "gid", conversationKind: "group" });
    const open = f.submit({ sender: { clientId: "app", corpId: "corp", subjectKind: "open", subjectId: "open-1", displayName: "Bo" } });
    f.enqueue(direct, "conv"); f.enqueue(direct, "dir", "t", { targetKind: "direct" });
    f.enqueue(group, "conv"); f.enqueue(group, "dir", "t", { targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff-9" } });
    f.enqueue(open, "conv"); f.enqueue(open, "dir", "t", { targetKind: "direct" });
    const claimed = new Map<string, ClaimedDelivery>();
    for (const d of f.ledger.claimDeliveries("x", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 50 })) claimed.set(`${d.intakeId}|${d.dedupeKey}`, d);
    // seq 2 is only handed out after seq 1 settles
    for (const d of [...claimed.values()]) f.ledger.settleDelivery("x", d.deliveryId, { status: "sent" });
    for (const d of f.ledger.claimDeliveries("x", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 50 })) claimed.set(`${d.intakeId}|${d.dedupeKey}`, d);
    const target = (intake: string, key: string): MessageTarget => privateTaskSendTarget(claimed.get(`${intake}|${key}`)!, f.ledger.getIntake(intake) as IntakeView);
    return { f, direct, group, open, target, claimed };
  };

  test("conversation target: direct chat goes to the sender 1:1, a group to the group", () => {
    const { direct, group, target } = setupTargets();
    expect(target(direct, "conv")).toMatchObject({ connectionId: "conn", conversationKind: "direct", senderId: "staff-1", replyToMessageId: null });
    expect(target(group, "conv")).toMatchObject({ conversationKind: "group", conversationId: "gid" });
  });

  test("direct target goes to the recipient; an open id cannot be addressed", () => {
    const { direct, group, open, target } = setupTargets();
    expect(target(direct, "dir")).toMatchObject({ conversationKind: "direct", senderId: "staff-1" });
    expect(target(group, "dir")).toMatchObject({ conversationKind: "direct", senderId: "staff-9" });
    expect(() => target(open, "dir")).toThrow();
    try { target(open, "conv"); throw new Error("no"); } catch (e) { expect((e as { retryable?: boolean }).retryable).toBe(false); }
  });

  test("createChannelDeliverySend sends plain text exactly as stored", async () => {
    const { direct, claimed, f } = setupTargets();
    const calls: Array<{ t: MessageTarget; m: unknown }> = [];
    const send = createChannelDeliverySend({ send: async (t, m) => { calls.push({ t, m }); return { providerMessageId: "p", mode: "proactive" }; } });
    await send(claimed.get(`${direct}|dir`)!, f.ledger.getIntake(direct)!);
    expect(calls[0]!.m).toEqual({ format: "text", text: "t" });
    expect(calls[0]!.t.senderId).toBe("staff-1");
  });
});

test("private replies use the channel's finalized presentation port with a stable delivery identity", async () => {
  const f = setup(); const id = f.submit(); f.enqueue(id, "result", "private answer");
  const delivery = f.ledger.claimDeliveries("test", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, now: f.clock.t, limit: 1 })[0]!;
  const calls: FinalizedSend[] = [];
  const send = createChannelDeliverySend({
    send: async () => { throw new Error("plain-message path must not be used"); },
    sendFinalized: async (input) => { calls.push(input); return {providerMessageId:"card",mode:"proactive" as const}; },
  });
  await send(delivery, f.ledger.getIntake(id)!);
  await send(delivery, f.ledger.getIntake(id)!);
  expect(calls[0]!.presentation).toMatchObject({ kind: "text", text: "private answer", title: "本轮运行已结束" });
  expect(calls[0]!.target.senderId).toBe("staff-1");
  expect(calls[0]!.idempotencyKey).toBe(calls[1]!.idempotencyKey);
});

describe("registration help private recipient boundary", () => {
  function onboarding() {
    const f = setup(), id = f.submit({ conversationKind: "group", ingressRobotCode: "robot" });
    f.enqueue(id, "registration_help:private", "PRIVATE-ONBOARDING", { targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff-1" } });
    const delivery = f.ledger.claimDeliveries("guard-test", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })[0]!;
    const intake = f.ledger.getIntake(id)!;
    return { f, id, delivery, intake };
  }
  const connection = () => ({ connectionId: "conn", provider: "dingtalk" as const, enabled: true, clientId: "app", robotCode: "robot" });
  test("only the original employee receives onboarding via the original currently enabled bot", async () => {
    const { delivery, intake } = onboarding(), sent: MessageTarget[] = [];
    const send = createChannelDeliverySend({ send: async target => { sent.push(target); return { providerMessageId: "sent", mode: "proactive" }; } }, undefined, undefined, connection);
    await send(delivery, intake);
    expect(sent).toEqual([expect.objectContaining({ connectionId: "conn", conversationId: "cid", conversationKind: "direct", senderId: "staff-1" })]);
  });
  for (const [name, change] of [
    ["another employee", { recipient: { subjectKind: "staff", subjectId: "staff-2" } }],
    ["an open recipient", { recipient: { subjectKind: "open", subjectId: "open-1" } }],
    ["another host", { hostAccountId: OTHER_HOST }], ["another bot", { connectionId: "other-bot" }],
    ["another conversation", { conversationId: "other-chat" }], ["changed conversation kind", { conversationKind: "direct" }],
    ["group delivery", { targetKind: "conversation" }], ["notify robot", { targetKind: "robot", robotId: "robot" }],
    ["missing recipient", { recipient: null }], ["public audience", { audience: "public" }],
  ] as const) test("rejects onboarding to " + name + " before any transport", async () => {
    const { delivery, intake } = onboarding(), sent: unknown[] = [];
    const send = createChannelDeliverySend({ send: async target => { sent.push(target); return { providerMessageId: "sent", mode: "proactive" }; } }, async input => { sent.push(input); }, undefined, connection);
    await expect(send({ ...delivery, ...change } as ClaimedDelivery, intake)).rejects.toMatchObject({ retryable: false });
    expect(sent).toEqual([]);
  });
  for (const [name, change] of [
    ["open identity", { subjectKind: "open" }], ["account identity", { subjectKind: "account" }],
    ["empty employee id", { subjectId: "" }], ["empty bot identity", { clientId: "" }], ["empty corporate identity", { corpId: "" }],
  ] as const) test("rejects onboarding with " + name, async () => {
    const { delivery, intake } = onboarding(), sent: unknown[] = [];
    const send = createChannelDeliverySend({ send: async target => { sent.push(target); return { providerMessageId: "sent", mode: "proactive" }; } }, undefined, undefined, connection);
    await expect(send(delivery, { ...intake, sender: { ...intake.sender, ...change } })).rejects.toMatchObject({ retryable: false });
    expect(sent).toEqual([]);
  });
  for (const [name, getConnection] of [
    ["missing resolver", undefined], ["deleted connection", () => null], ["disabled connection", () => ({ ...connection(), enabled: false })],
    ["rotated bot", () => ({ ...connection(), clientId: "rotated" })], ["changed robot code", () => ({ ...connection(), robotCode: "rotated-robot" })], ["wrong provider", () => ({ ...connection(), provider: "workbench" as const })],
    ["wrong connection", () => ({ ...connection(), connectionId: "other" })], ["unreadable registry", () => { throw new Error("SECRET"); }],
  ] as const) test("fails closed for " + name, async () => {
    const { delivery, intake } = onboarding(), sent: unknown[] = [];
    const send = createChannelDeliverySend({ send: async target => { sent.push(target); return { providerMessageId: "sent", mode: "proactive" }; } }, undefined, undefined, getConnection);
    await expect(send(delivery, intake)).rejects.toMatchObject({ retryable: false }); expect(sent).toEqual([]);
  });
  test("duplicate intake retains the original sender and failed retry rechecks the live bot", async () => {
    const f = setup(), input = { messageId: "duplicate", conversationKind: "group" as const, ingressRobotCode: "robot" };
    const id = f.submit(input); expect(f.submit(input)).toBe(id); expect(() => f.submit({ ...input, sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "attacker", displayName: "Other" } })).toThrow("channel_ledger_conflict");
    f.enqueue(id, "registration_help:private", "PRIVATE", { targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff-1" } });
    f.enqueue(id, "registration_help:private", "PRIVATE", { targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "attacker" } });
    let current = connection(), network = 0;
    const send = createChannelDeliverySend({ send: async () => { network++; throw new Error("temporary failure"); } }, undefined, undefined, () => current);
    const pump = f.pump({ send }); await pump.tick(); expect(network).toBe(1);
    current = { ...current, clientId: "rotated" }; f.clock.t += 2_000; await pump.tick(); await pump.tick();
    expect(network).toBe(1); expect(f.ledger.listDeliveries({ intakeId: id })).toEqual([expect.objectContaining({ state: "failed", errorCode: "send_rejected", attempts: 2 })]);
  });
});

test("onboarding pump rejects a forged employee before invoking any send port", async () => {
  const f = setup(), id = f.submit();
  f.enqueue(id, "registration_help:private", "PRIVATE", { targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "other" } });
  await f.pump().tick();
  expect(f.sent).toEqual([]); expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "send_rejected", attempts: 1 });
});

test("legacy onboarding without a frozen receiving robot fails closed", async () => {
  const f = setup(), id = f.submit(); f.enqueue(id, "registration_help:private", "PRIVATE", { targetKind: "direct" });
  let sends = 0;
  const send = createChannelDeliverySend({ send: async () => { sends++; return { providerMessageId: "sent", mode: "proactive" }; } }, undefined, undefined,
    () => ({ connectionId: "conn", provider: "dingtalk", enabled: true, clientId: "app", robotCode: "robot" }));
  await f.pump({ send }).tick(); expect(sends).toBe(0); expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "send_rejected" });
});

test("guest failures retain their reason and render an unfinished card", async () => {
  const f = setup(); const id = f.submit();
  f.enqueue(id, "guest_answer", "模型服务调用失败，请稍后重试。", { kind: "failure", audience: "conversation", targetKind: "conversation" });
  const delivery = f.ledger.claimDeliveries("test", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, now: f.clock.t, limit: 1 })[0]!;
  const calls: FinalizedSend[] = [];
  await createChannelDeliverySend({
    send: async () => { throw new Error("unexpected plain message"); },
    sendFinalized: async input => { calls.push(input); return { providerMessageId: "card", mode: "proactive" }; },
  })(delivery, f.ledger.getIntake(id)!);
  expect(calls[0]!.presentation).toMatchObject({ kind: "text", title: "任务未完成", text: "模型服务调用失败，请稍后重试。" });
});
