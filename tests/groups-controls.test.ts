// Group chat G5: the owner's controls for their Agent in a group, the day budget (and its rollover), the owner's presence state machine (TTL, appear offline, the
// single-person legacy rule), and the rate window. Pure.
import { expect, test } from "bun:test";
import { bestOwnerState, budgetRefusal, controlsOf, dayOf, defaultControls, effectiveOwnerState, ownerGate, parseControls, PRESENCE_TTL_MS, RateWindow } from "../src/groups/controls.ts";
import { GroupError } from "../src/groups/model.ts";

const reason = (task: () => unknown): string => { try { task(); } catch (error) { if (error instanceof GroupError) return error.reason; throw error; } return "none"; };

test("defaults: a room of one person is as it was before; a room with people has a budget and takes only images from others", () => {
  expect(defaultControls(false)).toEqual({ reply: "automatic", muted: false, dailyRuns: null, dailyRunsFromOthers: null, files: "all" });
  expect(defaultControls(true)).toEqual({ reply: "automatic", muted: false, dailyRuns: 100, dailyRunsFromOthers: 40, files: "images_only" });
  expect(controlsOf(null, true)).toEqual(defaultControls(true));
  // stored values win; a stored `null` is "no limit"; a bad stored value falls back
  expect(controlsOf({ reply: "ask_me", dailyRuns: null, files: "none", muted: true }, true)).toEqual({ reply: "ask_me", muted: true, dailyRuns: null, dailyRunsFromOthers: 40, files: "none" });
  expect(controlsOf({ reply: "x", muted: "yes", dailyRuns: -4, files: 9 }, false)).toEqual(defaultControls(false));
});

test("a PUT carries all five controls and nothing else, each in bounds", () => {
  const good = { reply: "ask_me" as const, muted: false, dailyRuns: 5, dailyRunsFromOthers: null, files: "images_only" as const };
  expect(parseControls(good)).toEqual(good);
  for (const bad of [null, [], { ...good, extra: 1 }, { ...good, reply: "never" }, { ...good, muted: "no" }, { ...good, dailyRuns: -1 }, { ...good, dailyRuns: 1.5 }, { ...good, dailyRuns: 10_001 }, { ...good, dailyRunsFromOthers: "5" }, { ...good, files: "some" }, { reply: "automatic" }]) {
    expect(reason(() => parseControls(bad))).toBe("invalid_controls");
  }
});

test("the budget: runs of the day and runs started by others; zero is a closed door; a new UTC day counts from nothing", () => {
  const controls = { ...defaultControls(true), dailyRuns: 3, dailyRunsFromOthers: 1 };
  expect(budgetRefusal(controls, { runs: 2, foreignRuns: 0 }, true)).toBeNull();
  expect(budgetRefusal(controls, { runs: 3, foreignRuns: 0 }, false)).toBe("budget_used_up");
  expect(budgetRefusal(controls, { runs: 1, foreignRuns: 1 }, true)).toBe("budget_used_up");
  expect(budgetRefusal(controls, { runs: 1, foreignRuns: 1 }, false)).toBeNull(); // the owner's own words still run
  expect(budgetRefusal({ ...controls, dailyRuns: 0 }, { runs: 0, foreignRuns: 0 }, false)).toBe("budget_used_up");
  expect(budgetRefusal(defaultControls(false), { runs: 1e6, foreignRuns: 1e6 }, true)).toBeNull();
  const noon = Date.UTC(2026, 10, 25, 12);
  expect(dayOf(noon)).toBe(dayOf(Date.UTC(2026, 10, 25, 0, 0, 0)));
  expect(dayOf(noon)).toBe(dayOf(Date.UTC(2026, 10, 25, 23, 59, 59)));
  expect(dayOf(Date.UTC(2026, 10, 26, 0, 0, 0))).toBe(dayOf(noon) + 1);
});

test("the owner's state: unknown until a client reports, then its report until the time to live lapses, offline after, always offline while appearing offline", () => {
  const now = 1_000_000;
  const state = (over: Partial<Parameters<typeof effectiveOwnerState>[0]>) => effectiveOwnerState({ report: null, everReported: false, appearOffline: false, now, ...over });
  expect(state({})).toBe("unknown");
  expect(state({ everReported: true })).toBe("offline");
  expect(state({ report: { state: "online", expiresAt: now + PRESENCE_TTL_MS } })).toBe("online");
  expect(state({ report: { state: "away", expiresAt: now } })).toBe("away"); // the last instant of the time to live
  expect(state({ report: { state: "online", expiresAt: now - 1 } })).toBe("offline");
  expect(state({ report: { state: "online", expiresAt: now + 5 }, appearOffline: true })).toBe("offline");
  expect(state({ appearOffline: true })).toBe("offline");
  expect(PRESENCE_TTL_MS).toBe(60_000);
});

test("the gate: offline always refuses; unknown only where other people are; away and online run; a person with several engines is as present as their best", () => {
  expect(ownerGate("online", true)).toBeNull();
  expect(ownerGate("away", true)).toBeNull();
  expect(ownerGate("offline", false)).toBe("owner_offline");
  expect(ownerGate("offline", true)).toBe("owner_offline");
  expect(ownerGate("unknown", false)).toBeNull(); // the single-person legacy rule
  expect(ownerGate("unknown", true)).toBe("owner_offline");
  expect(bestOwnerState(["offline", "online"])).toBe("online");
  expect(bestOwnerState(["offline", "away"])).toBe("away");
  expect(bestOwnerState(["unknown", "offline"])).toBe("offline");
  expect(bestOwnerState(["unknown"])).toBe("unknown");
  expect(bestOwnerState([])).toBe("unknown");
});

test("the rate window: so many hits a minute per key, then a refusal that does not count; each key has its own", () => {
  const window = new RateWindow(3, 60_000);
  expect([0, 1, 2, 3, 4].map(offset => window.hit("bob", 1_000 + offset))).toEqual([true, true, true, false, false]);
  expect(window.hit("carol", 1_005)).toBe(true);
  expect(window.hit("bob", 1_000 + 60_000)).toBe(true); // the oldest hit left the window
  expect(window.hit("bob", 1_001 + 60_000)).toBe(true);
  expect(window.hit("bob", 1_002 + 60_000)).toBe(true);
  expect(window.hit("bob", 1_003 + 60_000)).toBe(false);
});
