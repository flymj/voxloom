import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { applyAttentionPolicy, AttentionPolicyError, contentDigest, DEFAULT_ATTENTION_POLICY, decide, isAttentionExempt, mergeNotification, quietWindowAt,
  type AttentionContext, type AttentionPolicy } from "../src/accounts/personal-tools/attention-policy.ts";
import { AttentionStore } from "../src/accounts/personal-tools/attention-store.ts";
import type { RunOutcomeKind } from "../src/accounts/personal-tools/run-outcome-kind.ts";

const NOW = Date.parse("2026-10-19T00:00:00Z"); // 08:00 in Asia/Shanghai
const ctx = (patch: Partial<AttentionContext> = {}): AttentionContext => ({ now: NOW, timezone: "Asia/Shanghai", digest: contentDigest("a"), told: null, arrivedAt: NOW, deferredUntil: null, peers: { inFlight: 0, ready: 0 }, ...patch });
const notify = { kind: "notify" as RunOutcomeKind, proactive: true };
const quiet = (start: string, end: string): AttentionPolicy => ({ ...DEFAULT_ATTENTION_POLICY, quietHours: { start, end } });

describe("defaults", () => {
  test("quiet hours off, repeat suppression 24 h on, merge window 10 min on", () => {
    expect(DEFAULT_ATTENTION_POLICY).toEqual({ quietHours: null, repeatSuppression: { enabled: true, windowHours: 24 }, mergeWindow: { enabled: true, windowMinutes: 10 } });
    expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx())).toEqual({ action: "deliver" });
  });
});

describe("importance override", () => {
  test.each(["needs_decision", "failed", "uncertain", "silent"] as const)("%s is never deferred, suppressed or merged", kind => {
    const busy = ctx({ told: { digest: contentDigest("a"), at: NOW - 1000 }, peers: { inFlight: 2, ready: 2 } });
    expect(decide(quiet("07:00", "09:00"), { kind, proactive: true }, busy)).toEqual({ action: "deliver" });
  });
  test("what a person asked for, and non-proactive work, is exempt", () => {
    expect(isAttentionExempt({ kind: "notify", proactive: true, requested: true })).toBe(true);
    expect(isAttentionExempt({ kind: "notify", proactive: false })).toBe(true);
    expect(isAttentionExempt(notify)).toBe(false);
    expect(decide(quiet("07:00", "09:00"), { kind: "notify", proactive: false }, ctx())).toEqual({ action: "deliver" });
  });
});

describe("repeat suppression", () => {
  test("the same digest inside the window is suppressed; another digest, an older one, or a disabled rule is not", () => {
    const told = (at: number, text = "a") => ({ digest: contentDigest(text), at });
    expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx({ told: told(NOW - 3_600_000) }))).toEqual({ action: "suppress", reason: "repeat" });
    expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx({ told: told(NOW - 3_600_000, "b") }))).toEqual({ action: "deliver" });
    expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx({ told: told(NOW - 24 * 3_600_000) }))).toEqual({ action: "deliver" }); // edge: exactly the window is out
    expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx({ told: told(NOW - 24 * 3_600_000 + 1) }))).toEqual({ action: "suppress", reason: "repeat" });
    expect(decide({ ...DEFAULT_ATTENTION_POLICY, repeatSuppression: { enabled: false, windowHours: 24 } }, notify, ctx({ told: told(NOW - 1000) }))).toEqual({ action: "deliver" });
  });
  test("whitespace differences do not make new content", () => { expect(contentDigest(" a  b\n")).toBe(contentDigest("a b")); expect(contentDigest("a b")).not.toBe(contentDigest("a c")); });
});

describe("quiet hours", () => {
  test("inside the window the notify waits for the window end in the schedule's timezone", () => {
    expect(decide(quiet("07:00", "09:00"), notify, ctx())).toEqual({ action: "defer_until", until: NOW + 3_600_000, reason: "quiet_hours" });
  });
  test("start is inclusive, end is exclusive", () => {
    expect(quietWindowAt({ start: "08:00", end: "09:00" }, NOW, "Asia/Shanghai")).toEqual({ inside: true, endsAt: NOW + 3_600_000 });
    expect(quietWindowAt({ start: "07:00", end: "08:00" }, NOW, "Asia/Shanghai")).toEqual({ inside: false });
    expect(quietWindowAt({ start: "07:00", end: "08:00" }, NOW - 1, "Asia/Shanghai")).toMatchObject({ inside: true });
  });
  test("a window across midnight, and the timezone boundary", () => {
    const night = { start: "22:00", end: "07:00" };
    expect(quietWindowAt(night, Date.parse("2026-10-19T14:30:00Z"), "Asia/Shanghai")).toEqual({ inside: true, endsAt: Date.parse("2026-10-18T23:00:00Z") + 24 * 3_600_000 });
    expect(quietWindowAt(night, Date.parse("2026-10-19T14:30:00Z"), "UTC")).toEqual({ inside: false });   // 14:30 UTC is 22:30 in Shanghai only
    expect(quietWindowAt(night, Date.parse("2026-10-19T02:00:00Z"), "America/New_York")).toMatchObject({ inside: true }); // 22:00 the evening before
  });
  test("seconds into the minute still end at the window's end", () => {
    expect(quietWindowAt({ start: "07:00", end: "09:00" }, NOW + 30_500, "Asia/Shanghai")).toEqual({ inside: true, endsAt: NOW + 3_600_000 });
  });
  test("a deferral that was decided is honoured until it passes and is not renewed by the clock it waited for", () => {
    expect(decide(quiet("07:00", "09:00"), notify, ctx({ now: NOW + 600_000, deferredUntil: NOW + 3_600_000 }))).toMatchObject({ action: "defer_until", until: NOW + 3_600_000 });
    expect(decide(quiet("07:00", "09:00"), notify, ctx({ now: NOW + 3_600_000, deferredUntil: NOW + 3_600_000 }))).toEqual({ action: "deliver" });
  });
  test("an unknown timezone is read as UTC rather than failing", () => { expect(quietWindowAt({ start: "00:00", end: "01:00" }, NOW, "Not/AZone")).toEqual({ inside: true, endsAt: NOW + 3_600_000 }); });
});

describe("merge window", () => {
  test("waits while a peer is still running, only until the window closes", () => {
    expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx({ peers: { inFlight: 1, ready: 0 } }))).toEqual({ action: "defer_until", until: NOW + 600_000, reason: "merge_window" });
    expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx({ now: NOW + 600_000, peers: { inFlight: 1, ready: 0 } }))).toEqual({ action: "deliver" });
  });
  test("merges with peers that are ready", () => { expect(decide(DEFAULT_ATTENTION_POLICY, notify, ctx({ peers: { inFlight: 0, ready: 2 } }))).toEqual({ action: "merge", with: 2 }); });
  test("disabled, it never waits or merges", () => {
    const off = { ...DEFAULT_ATTENTION_POLICY, mergeWindow: { enabled: false, windowMinutes: 10 } };
    expect(decide(off, notify, ctx({ peers: { inFlight: 3, ready: 3 } }))).toEqual({ action: "deliver" });
  });
  test("repeat suppression is decided before quiet hours, quiet hours before merging", () => {
    const policy = quiet("07:00", "09:00");
    expect(decide(policy, notify, ctx({ told: { digest: contentDigest("a"), at: NOW - 1000 }, peers: { inFlight: 1, ready: 1 } })).action).toBe("suppress");
    expect(decide(policy, notify, ctx({ peers: { inFlight: 1, ready: 1 } })).action).toBe("defer_until");
  });
  test("the combined text is host-written: a header, each item, bounded", () => {
    const text = mergeNotification([{ label: "晨报", text: "甲" }, { text: "乙".repeat(10_000) }], 1000);
    expect(text.startsWith("合并 2 条检查结果")).toBe(true); expect(text).toContain("【1/2】 晨报\n甲"); expect(text).toContain("（已截断）"); expect(text.length).toBeLessThanOrEqual(1100);
  });
});

describe("configuration", () => {
  const store = () => new AttentionStore(new Database(":memory:"));
  test("default policy, then the Agent's setting, then the schedule's override", () => {
    const s = store();
    expect(s.policyFor("owner", "agent", "sched")).toEqual(DEFAULT_ATTENTION_POLICY);
    s.setPolicy("agent", AttentionStore.agentKey("owner", "agent"), "owner", { quietHours: { start: "22:00", end: "07:00" }, mergeWindow: { enabled: true, windowMinutes: 30 } }, 1);
    expect(s.policyFor("owner", "agent", "sched")).toMatchObject({ quietHours: { start: "22:00", end: "07:00" }, mergeWindow: { windowMinutes: 30 }, repeatSuppression: { enabled: true, windowHours: 24 } });
    expect(s.policyFor("owner", "other", "sched").quietHours).toBeNull();
    s.setPolicy("schedule", "sched", "owner", { quietHours: null, repeatSuppression: { enabled: false, windowHours: 24 } }, 2);
    expect(s.policyFor("owner", "agent", "sched")).toMatchObject({ quietHours: null, repeatSuppression: { enabled: false }, mergeWindow: { windowMinutes: 30 } });
    s.setPolicy("schedule", "sched", "owner", null, 3);
    expect(s.policyFor("owner", "agent", "sched").quietHours).not.toBeNull();
  });
  test.each([
    [{ quietHours: { start: "25:00", end: "07:00" } }], [{ quietHours: { start: "07:00", end: "07:00" } }], [{ quietHours: { start: "7:00", end: "9:00" } }],
    [{ repeatSuppression: { enabled: true, windowHours: 0 } }], [{ repeatSuppression: { enabled: true, windowHours: 500 } }], [{ mergeWindow: { enabled: true, windowMinutes: 1.5 } }],
    [{ mergeWindow: { enabled: true, windowMinutes: 500 } }], [{ unknown: 1 }], [{ quietHours: { start: "07:00", end: "09:00", tz: "UTC" } }], ["quiet"], [null], [[1]],
  ])("invalid value %j is rejected and nothing is stored", patch => {
    const s = store();
    if (patch === null) { expect(() => applyAttentionPolicy(DEFAULT_ATTENTION_POLICY, patch)).toThrow(AttentionPolicyError); return; }
    expect(() => s.setPolicy("agent", "k", "u", patch, 1)).toThrow(AttentionPolicyError);
    expect(s.policyFor("u", "a", "s")).toEqual(DEFAULT_ATTENTION_POLICY);
  });
  test("a stored value that no longer validates is ignored, never trusted", () => {
    const db = new Database(":memory:"), s = new AttentionStore(db);
    db.query("INSERT INTO attention_policies(scope,key,user_id,policy_json,updated_at) VALUES('agent','o:a','o','{\"quietHours\":{\"start\":\"99:99\",\"end\":\"07:00\"}}',1)").run();
    expect(s.policyFor("o", "a", "x")).toEqual(DEFAULT_ATTENTION_POLICY);
  });
  test("another user cannot overwrite a setting", () => {
    const s = store(); s.setPolicy("schedule", "sched", "owner", { quietHours: { start: "22:00", end: "07:00" } }, 1);
    s.setPolicy("schedule", "sched", "intruder", { quietHours: null }, 2);
    expect(s.policyFor("owner", "a", "sched").quietHours).not.toBeNull();
  });
});

describe("quiet hours with their own timezone and layer revisions", () => {
  test("a window's own timezone wins over the schedule's; an invalid one is rejected", () => {
    // 00:00Z is 08:00 in Asia/Shanghai and 00:00 UTC.
    const own = { ...DEFAULT_ATTENTION_POLICY, quietHours: { start: "00:00", end: "02:00", timezone: "UTC" } };
    expect(decide(own, notify, ctx({ timezone: "Asia/Shanghai" }))).toEqual({ action: "defer_until", until: NOW + 2 * 3_600_000, reason: "quiet_hours" });
    expect(decide({ ...own, quietHours: { start: "00:00", end: "02:00" } }, notify, ctx({ timezone: "Asia/Shanghai" }))).toEqual({ action: "deliver" });
    expect(() => applyAttentionPolicy(DEFAULT_ATTENTION_POLICY, { quietHours: { start: "22:00", end: "07:00", timezone: "Not/AZone" } })).toThrow(AttentionPolicyError);
  });
  test("writeLayer is a compare-and-set with strictly increasing revisions; a clear reads as unset", () => {
    const s = new AttentionStore(new Database(":memory:"));
    expect(s.layer("agent", "o:a")).toBeNull();
    const first = s.writeLayer("agent", "o:a", "o", { mergeWindow: { enabled: false, windowMinutes: 10 } }, 100, 0) as { revision: number };
    expect(first.revision).toBe(100);
    expect(s.writeLayer("agent", "o:a", "o", { mergeWindow: { enabled: true, windowMinutes: 20 } }, 100, 0)).toBe("conflict");
    expect(s.writeLayer("agent", "o:a", "o", { mergeWindow: { enabled: true, windowMinutes: 20 } }, 50, 100)).toEqual({ revision: 101 });
    expect(s.writeLayer("agent", "o:a", "intruder", { mergeWindow: { enabled: false, windowMinutes: 1 } }, 500)).toBe("conflict");
    expect(() => s.writeLayer("agent", "o:a", "o", { mergeWindow: { enabled: true, windowMinutes: 999 } }, 200)).toThrow(AttentionPolicyError);
    expect(s.layer("agent", "o:a")).toEqual({ patch: { mergeWindow: { enabled: true, windowMinutes: 20 } }, revision: 101 });
    expect(s.writeLayer("agent", "o:a", "o", null, 300, 101)).toEqual({ revision: 0 });
    expect(s.layer("agent", "o:a")).toBeNull();
  });
});
