import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { decide, type AttentionPolicy } from "../src/accounts/personal-tools/attention-policy.ts";
import { planDelivery, planResult } from "../src/accounts/personal-tools/delivery-port.ts";
import { NO_REPLY, decideOutcomeKind } from "../src/accounts/personal-tools/run-outcome-kind.ts";

const STATUSES = ["queued", "running", "completed", "failed", "cancelled", "partial", "unknown", "waiting_approval"];
const TEXTS: Array<string | null> = [null, "hello", NO_REPLY, ` ${NO_REPLY}\n`];

describe("the delivery rule table is the one decision for every send edge", () => {
  test("planResult is decideOutcomeKind then planDelivery for every combination of facts", () => {
    for (const status of STATUSES) for (const text of TEXTS) for (const silenceAllowed of [true, false]) for (const proactive of [true, false]) for (const requested of [true, false]) {
      const kind = decideOutcomeKind({ status, text, silenceAllowed });
      const expected = kind === null ? null : planDelivery({ kind: "outcome", outcomeKind: kind, proactive, requested });
      expect(planResult({ status, text, silenceAllowed, proactive, requested })).toEqual(expected);
    }
  });

  test("the edges' questions: a scheduled, loop or twin result that is the bare sentinel sends nothing; failed and uncertain never do", () => {
    // What stream-pump, the loop cycle, the schedule task page and the twin ask: completed text, silence allowed, proactive.
    expect(planResult({ status: "completed", text: NO_REPLY, silenceAllowed: true, proactive: true })).toEqual({ action: "suppress", reason: "silent" });
    expect(planResult({ status: "completed", text: "changed", silenceAllowed: true, proactive: true })).toMatchObject({ action: "send", pacing: "apply" });
    for (const status of ["failed", "unknown"]) expect(planResult({ status, text: NO_REPLY, silenceAllowed: true, proactive: true })).toMatchObject({ action: "send", pacing: "bypass" });
    // A person's own request is never silent and is not paced.
    expect(planResult({ status: "completed", text: NO_REPLY, silenceAllowed: false, proactive: true })).toMatchObject({ action: "send", pacing: "apply" });
    expect(planResult({ status: "completed", text: "x", silenceAllowed: false, requested: true })).toMatchObject({ action: "send", pacing: "bypass" });
  });

  test("the attention policy exempts exactly what the table does not pace", () => {
    const policy = { quietHours: { start: "00:00", end: "23:59" }, mergeWindow: { enabled: false, windowMinutes: 0 }, repeatSuppression: { enabled: false, windowHours: 0 } } as unknown as AttentionPolicy;
    const context = { now: Date.parse("2026-10-07T12:00:00Z"), timezone: "UTC", digest: "d", told: null, arrivedAt: 0, deferredUntil: null, peers: { inFlight: 0, ready: 0 } };
    for (const kind of ["notify", "needs_decision", "failed", "uncertain"] as const) for (const proactive of [true, false]) for (const requested of [true, false]) {
      const plan = planDelivery({ kind: "outcome", outcomeKind: kind, proactive, requested }); const paced = plan.action === "send" && plan.pacing === "apply";
      expect(decide(policy, { kind, proactive, requested }, context).action === "deliver").toBe(!paced);
    }
  });

  test("no production send edge decides silence by itself", () => {
    for (const file of ["src/dispatch/stream-pump.ts", "src/accounts/personal-tools/channel-coordinator.ts", "src/accounts/personal-tools/digital-twin/delivery.ts", "src/accounts/personal-tools/schedule-conversation.ts"]) {
      expect(readFileSync(file, "utf8")).not.toContain("isSilentResult");
    }
    const service = readFileSync("src/accounts/personal-tools/service.ts", "utf8");
    expect(service).not.toContain("isSilentResult");
  });
});
