import { describe, expect, test } from "bun:test";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import {
  acceptedOrThrow, classifyAnswerError, createAnswerCollector, createDeliveryPort, deliveryStatus, planDelivery,
  type AnswerIntake, type DeliveryAdapter, type DeliveryHandle, type DeliveryIntent, type DeliveryReceipt, type DeliveryState, type PaceVerdict,
} from "../src/accounts/personal-tools/delivery-port.ts";
import { RUN_OUTCOME_KINDS } from "../src/accounts/personal-tools/run-outcome-kind.ts";

const route = { adapter: "channel" as const, ref: "intake-1" };
const intent = (over: Partial<DeliveryIntent> = {}): DeliveryIntent => ({ kind: "outcome", outcomeKind: "notify", audience: "initiator", idempotencyKey: "k1", body: { text: "hello" }, urgency: "immediate", route, ...over });

/** An adapter that records what it was asked, with one send per idempotency key (the property every real mechanism has). */
function fakeAdapter(id: DeliveryAdapter["id"] = "channel") {
  const sends = new Map<string, { intent: DeliveryIntent; notBefore?: number }>();
  const suppressed: Array<{ key: string; reason: string }> = [];
  const adapter: DeliveryAdapter & { nativeSuppression: boolean } = {
    id, nativeSuppression: false,
    deliver(i, options) { if (!sends.has(i.idempotencyKey)) sends.set(i.idempotencyKey, { intent: i, ...(options?.notBefore === undefined ? {} : { notBefore: options.notBefore }) }); return { adapter: id, ref: i.route.ref, key: i.idempotencyKey }; },
    recordSuppressed(i, reason) { if (!adapter.nativeSuppression) return null; suppressed.push({ key: i.idempotencyKey, reason }); return { adapter: id, ref: i.route.ref, key: i.idempotencyKey }; },
    receipt(handle) { return sends.has(handle.key) ? { state: "queued", attempts: 0, resentAfterUnknown: false, at: 1 } : suppressed.some(item => item.key === handle.key) ? { state: "suppressed", attempts: 0, resentAfterUnknown: false, at: 1, reason: "silent" } : null; },
  };
  return { adapter, sends, suppressed };
}

describe("rule table", () => {
  test("silent delivers nothing; failed, uncertain and needs_decision are immediate and bypass pacing; only a proactive unrequested notify is paced", () => {
    expect(planDelivery({ kind: "outcome", outcomeKind: "silent", proactive: true })).toEqual({ action: "suppress", reason: "silent" });
    for (const outcomeKind of ["failed", "uncertain", "needs_decision"] as const) {
      expect(planDelivery({ kind: "outcome", outcomeKind, proactive: true })).toMatchObject({ action: "send", urgency: "immediate", pacing: "bypass", reason: outcomeKind });
    }
    expect(planDelivery({ kind: "decision_request", proactive: true })).toMatchObject({ action: "send", pacing: "bypass", reason: "needs_decision" });
    expect(planDelivery({ kind: "outcome", outcomeKind: "notify", proactive: true })).toMatchObject({ action: "send", urgency: "pace", pacing: "apply" });
    expect(planDelivery({ kind: "outcome", outcomeKind: "notify", proactive: true, requested: true })).toMatchObject({ pacing: "bypass", reason: "requested" });
    expect(planDelivery({ kind: "outcome", outcomeKind: "notify", proactive: false })).toMatchObject({ pacing: "bypass", reason: "not_proactive" });
    expect(planDelivery({ kind: "progress" })).toMatchObject({ action: "send", pacing: "bypass" });
    expect(planDelivery({ kind: "notice", proactive: true })).toMatchObject({ action: "send", pacing: "bypass" });
  });

  test("the table agrees with the attention policy for every outcome kind", () => {
    for (const outcomeKind of RUN_OUTCOME_KINDS) {
      const plan = planDelivery({ kind: "outcome", outcomeKind, proactive: true });
      expect(plan.action === "send" && plan.pacing === "apply").toBe(outcomeKind === "notify");
    }
  });

  test("a caller asking for `immediate` cannot skip pacing of a proactive notify, and asking for `pace` cannot delay a failure", () => {
    const f = fakeAdapter();
    let asked = 0;
    const port = createDeliveryPort({ adapters: [f.adapter], pace: (): PaceVerdict => { asked += 1; return { action: "defer_until", until: 9_000 }; } });
    port.deliver(intent({ idempotencyKey: "a", proactive: true, urgency: "immediate" }));
    expect(asked).toBe(1);
    expect(f.sends.get("a")?.notBefore).toBe(9_000);
    port.deliver(intent({ idempotencyKey: "b", outcomeKind: "failed", proactive: true, urgency: "pace" }));
    port.deliver(intent({ idempotencyKey: "c", outcomeKind: "uncertain", proactive: true, urgency: "pace" }));
    port.deliver(intent({ idempotencyKey: "d", kind: "decision_request", proactive: true, urgency: "pace" }));
    expect(asked).toBe(1);
    expect(["b", "c", "d"].map(key => f.sends.get(key)?.notBefore)).toEqual([undefined, undefined, undefined]);
  });

  test("a paced intent the policy suppresses is recorded as suppressed and not sent; a throwing pace hook fails open", () => {
    const f = fakeAdapter();
    const port = createDeliveryPort({ adapters: [f.adapter], pace: () => ({ action: "suppress", reason: "repeat" }) });
    const handle = port.deliver(intent({ proactive: true }))!;
    expect(f.sends.size).toBe(0);
    expect(port.receipt(handle)).toMatchObject({ state: "suppressed", reason: "repeat" });
    const open = createDeliveryPort({ adapters: [fakeAdapter().adapter], pace: () => { throw new Error("policy down"); } });
    expect(open.receipt(open.deliver(intent({ proactive: true }))!)?.state).toBe("queued");
  });
});

describe("silent outcome", () => {
  test("no send, a suppressed receipt, a trace step where the adapter has no native record, and a repeat changes nothing", () => {
    const f = fakeAdapter();
    const traces: unknown[] = [];
    const port = createDeliveryPort({ adapters: [f.adapter], trace: step => traces.push(step), now: () => 5 });
    const silent = intent({ outcomeKind: "silent", proactive: true });
    const handle = port.deliver(silent)!;
    port.deliver(silent);
    expect(f.sends.size).toBe(0);
    expect(port.receipt(handle)).toEqual({ state: "suppressed", attempts: 0, resentAfterUnknown: false, at: 5, reason: "silent" });
    expect(traces).toHaveLength(1);
  });

  test("an adapter with a native record is asked to write it and the port adds no second record", () => {
    const f = fakeAdapter(); f.adapter.nativeSuppression = true;
    const traces: unknown[] = [];
    const port = createDeliveryPort({ adapters: [f.adapter], trace: step => traces.push(step) });
    const handle = port.deliver(intent({ outcomeKind: "silent", proactive: true }))!;
    expect(f.suppressed).toEqual([{ key: "k1", reason: "silent" }]);
    expect(traces).toHaveLength(0);
    expect(port.receipt(handle)?.state).toBe("suppressed");
  });
});

describe("idempotency and routing", () => {
  test("the same intent delivered twice yields one send", () => {
    const f = fakeAdapter();
    const port = createDeliveryPort({ adapters: [f.adapter] });
    const a = port.deliver(intent())!, b = port.deliver(intent())!;
    expect(a).toEqual(b);
    expect(f.sends.size).toBe(1);
  });
  test("an unknown adapter or an adapter that cannot take the intent yields no handle", () => {
    const port = createDeliveryPort({ adapters: [{ id: "twin", deliver: () => null, receipt: () => null }] });
    expect(port.deliver(intent())).toBeNull();
    expect(port.deliver(intent({ route: { adapter: "twin", ref: "t" } }))).toBeNull();
  });
});

describe("answer funnel", () => {
  const reply: AnswerIntake = { kind: "reply", userId: "u", taskId: "t", text: "yes", source: "channel_message" };
  test("classifies by the service error: stale or invalid is a conflict, an unavailable service or an unknown failure is retry_later", () => {
    for (const code of ["CONFLICT", "NOT_FOUND", "INVALID_INPUT"] as const) expect(classifyAnswerError(new PersonalControlError(code)).outcome).toBe("conflict");
    expect(classifyAnswerError(new PersonalControlError("UNAVAILABLE"))).toEqual({ outcome: "retry_later", reason: "UNAVAILABLE" });
    expect(classifyAnswerError(new Error("socket closed")).outcome).toBe("retry_later");
    expect(classifyAnswerError("boom").outcome).toBe("retry_later");
  });
  test("routes each kind to its entry point with the arguments unchanged and returns the service view", async () => {
    const calls: unknown[][] = [];
    const answers = createAnswerCollector<string>({
      reply: async (...args) => { calls.push(["reply", ...args]); return "r"; },
      choice: async (...args) => { calls.push(["choice", ...args]); return "c"; },
      decide: async input => { calls.push(["decide", input.approvalId, input.expectedRevision, input.decision, input.ownerDoor]); return "d"; },
    });
    expect(await answers.collect({ ...reply, expectedRevision: 3 })).toEqual({ outcome: "accepted", view: "r" });
    expect(await answers.collect({ kind: "choice", userId: "u", taskId: "t", token: "tok", choiceIndex: 1, source: "card_click" })).toEqual({ outcome: "accepted", view: "c" });
    expect(await answers.collect({ kind: "decision", userId: "u", taskId: "t", approvalId: "a", expectedRevision: 2, decision: "reject", ownerDoor: true, source: "agent_api" })).toEqual({ outcome: "accepted", view: "d" });
    expect(calls).toEqual([["reply", "u", "t", 3, "yes"], ["choice", "u", "t", "tok", 1], ["decide", "a", 2, "reject", true]]);
  });
  test("a bad token or revision is a conflict, a task that cannot be rehydrated yet is retry_later, and acceptedOrThrow rethrows the original", async () => {
    let failure: unknown = new PersonalControlError("CONFLICT");
    const answers = createAnswerCollector({ reply: async () => { throw failure; } });
    expect(await answers.collect(reply)).toMatchObject({ outcome: "conflict", reason: "CONFLICT" });
    failure = new PersonalControlError("UNAVAILABLE");
    const later = await answers.collect(reply);
    expect(later).toMatchObject({ outcome: "retry_later", reason: "UNAVAILABLE" });
    expect(() => acceptedOrThrow(later)).toThrow(failure as Error);
  });
  test("a path that did not wire an answer kind refuses it as a conflict instead of guessing", async () => {
    expect(await createAnswerCollector({ reply: async () => 1 }).collect({ kind: "choice", userId: "u", taskId: "t", token: "x", choiceIndex: 0, source: "card_click" }))
      .toMatchObject({ outcome: "conflict", reason: "unsupported_answer_kind" });
  });
});

describe("deliveryStatus", () => {
  const adapter = (state: DeliveryState, resentAfterUnknown = false, extra: Partial<DeliveryReceipt> = {}): DeliveryAdapter => ({ id: "channel", deliver: () => null, receipt: () => null,
    outcomeOf: () => ({ state, attempts: 1, resentAfterUnknown, at: 1, ...extra }) });
  const none: DeliveryAdapter = { id: "task_card", deliver: () => null, receipt: () => null, outcomeOf: () => null };
  test("null when no adapter knows the task; a single adapter's state otherwise", () => {
    expect(deliveryStatus("t", [none])).toBeNull();
    expect(deliveryStatus("t", [none, adapter("accepted")])).toEqual({ state: "accepted", resentAfterUnknown: false });
  });
  test("the least proven state wins: one lost send is never hidden behind another's success", () => {
    expect(deliveryStatus("t", [adapter("accepted"), adapter("uncertain", true)])).toEqual({ state: "uncertain", resentAfterUnknown: true });
    expect(deliveryStatus("t", [adapter("accepted"), adapter("failed")])?.state).toBe("failed");
    expect(deliveryStatus("t", [adapter("accepted"), adapter("queued")])?.state).toBe("queued");
  });
  test("suppressed from any adapter wins (the schedule record knows a silent end that the card record cannot tell from a sent card)", () => {
    expect(deliveryStatus("t", [adapter("accepted"), adapter("suppressed", false, { reason: "silent" })])?.state).toBe("suppressed");
  });
  test("an adapter that throws is skipped, not fatal", () => {
    const broken: DeliveryAdapter = { id: "twin", deliver: () => null, receipt: () => null, outcomeOf: () => { throw new Error("db closed"); } };
    expect(deliveryStatus("t", [broken, adapter("accepted")])?.state).toBe("accepted");
  });
});

test("a handle is just adapter, ref and key", () => {
  const handle: DeliveryHandle = { adapter: "channel", ref: "r", key: "k" };
  expect(Object.keys(handle).sort()).toEqual(["adapter", "key", "ref"]);
});
