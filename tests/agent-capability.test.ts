import { expect, test } from "bun:test";
import { autoRoleName, CAPABILITY_MISSING_TEXT, publicCapabilitySummary, rosterSummary } from "../src/accounts/agent-capability.ts";
import { AGENT_CALL_LIMITS, DEFAULT_AGENT_CALL_LIMITS, effectiveCallLimits } from "../src/accounts/personal-tools/agent-call-limits.ts";

test("publicCapabilitySummary takes the first non-empty of intro, tagline, specialty after trimming", () => {
  expect(publicCapabilitySummary({ intro: "  能写代码  ", tagline: "T", specialty: "S" })).toBe("能写代码");
  expect(publicCapabilitySummary({ intro: "   ", tagline: " T ", specialty: "S" })).toBe("T");
  expect(publicCapabilitySummary({ intro: "", tagline: "", specialty: "S" })).toBe("S");
  expect(publicCapabilitySummary({ intro: " ", tagline: undefined, specialty: null })).toBe("");
  expect(publicCapabilitySummary(null)).toBe("");
  expect(publicCapabilitySummary(undefined)).toBe("");
  expect(CAPABILITY_MISSING_TEXT).toBe("尚未填写能力说明");
});

test("rosterSummary labels both layers, omits an inherited brief and cuts by code point", () => {
  expect(rosterSummary({ capability: "分析", brief: "做评审" })).toBe("能力：分析；本队职责：做评审");
  expect(rosterSummary({ capability: "分析", brief: "  " })).toBe("能力：分析");
  expect(rosterSummary({ capability: "", brief: "" })).toBe(`能力：${CAPABILITY_MISSING_TEXT}`);
  const long = rosterSummary({ capability: "😀".repeat(300), brief: "字".repeat(300) });
  expect(long).toBe(`能力：${"😀".repeat(180)}；本队职责：${"字".repeat(180)}`);
  expect(Array.from(long).length).toBeLessThanOrEqual(400);
  expect(long.isWellFormed()).toBe(true);
});

test("autoRoleName trims, caps at 60 code points and suffixes collisions case-insensitively", () => {
  expect(autoRoleName("  Reviewer ", [])).toBe("Reviewer");
  expect(autoRoleName("Reviewer", ["reviewer"])).toBe("Reviewer 2");
  expect(autoRoleName("Reviewer", new Set(["REVIEWER", "reviewer 2"]))).toBe("Reviewer 3");
  const long = "😀".repeat(80);
  expect(Array.from(autoRoleName(long, [])).length).toBe(60);
  const second = autoRoleName(long, [autoRoleName(long, [])]);
  expect(Array.from(second).length).toBe(60);
  expect(second.endsWith(" 2")).toBe(true);
  expect(second.isWellFormed()).toBe(true);
});

test("effectiveCallLimits is min(team, global, ceiling)", () => {
  expect(effectiveCallLimits(DEFAULT_AGENT_CALL_LIMITS)).toEqual({ maxChildrenPerTask: 12, maxDepth: 4 });
  expect(DEFAULT_AGENT_CALL_LIMITS).toEqual({ maxChildrenPerTask: AGENT_CALL_LIMITS.maxChildrenPerTask, maxDepth: AGENT_CALL_LIMITS.maxDepth }); // budgets, not walls
  // An explicitly stored admin value wins over the default; the team only tightens further.
  expect(effectiveCallLimits({ maxChildrenPerTask: 6, maxDepth: 2 })).toEqual({ maxChildrenPerTask: 6, maxDepth: 2 });
  expect(effectiveCallLimits({ maxChildrenPerTask: 6, maxDepth: 2 }, { maxChildrenPerTask: 9, maxDepth: 4 })).toEqual({ maxChildrenPerTask: 6, maxDepth: 2 });
  expect(effectiveCallLimits(DEFAULT_AGENT_CALL_LIMITS, { maxChildrenPerTask: 3, maxDepth: 1 })).toEqual({ maxChildrenPerTask: 3, maxDepth: 1 });
  expect(effectiveCallLimits({ maxChildrenPerTask: 8, maxDepth: 3 }, { maxChildrenPerTask: 5, maxDepth: null })).toEqual({ maxChildrenPerTask: 5, maxDepth: 3 });
  expect(effectiveCallLimits({ maxChildrenPerTask: 4, maxDepth: 1 }, { maxChildrenPerTask: 9, maxDepth: 4 })).toEqual({ maxChildrenPerTask: 4, maxDepth: 1 });
  expect(effectiveCallLimits({ maxChildrenPerTask: 99, maxDepth: 99 })).toEqual({ maxChildrenPerTask: AGENT_CALL_LIMITS.maxChildrenPerTask, maxDepth: AGENT_CALL_LIMITS.maxDepth });
  expect([AGENT_CALL_LIMITS.maxChildrenPerTask, AGENT_CALL_LIMITS.maxDepth]).toEqual([12, 4]);
});
