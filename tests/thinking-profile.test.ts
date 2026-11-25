// What an Agent's thinkingEffort can drive for one model: the profile -> offered levels mapping, the request options, and the
// operator's reasoning declaration. Pure: no Runtime, no server.
import { expect, test } from "bun:test";
import { checkReasoningDeclaration, runtimeReasoningProfile } from "../src/config/reasoning-declaration.ts";
import { thinkingControlOf, thinkingRequestOptions, ThinkingEffortUnsupportedError } from "../src/runtime/thinking-profile.ts";
import { withReasoningProfiles } from "../src/mcp/inbound/models.ts";

test("effort-level formats keep their levels; off is reported only when none is a level and the profile allows it", () => {
  expect(thinkingControlOf({ param_format: "openai_reasoning_effort", levels: ["none", "low", "high", "bogus"], default: "low" }))
    .toEqual({ paramFormat: "openai_reasoning_effort", levels: ["none", "low", "high"], default: "low", offAllowed: true });
  expect(thinkingControlOf({ param_format: "moonshot_reasoning_effort", levels: { low: 1, high: 2 }, default: "max" }))
    .toEqual({ paramFormat: "moonshot_reasoning_effort", levels: ["low", "high"], offAllowed: false });
  // A profile that forbids off still lists none (as GET /models always did) but does not call it allowed.
  expect(thinkingControlOf({ param_format: "openai_reasoning_effort", levels: ["none", "high"], off_allowed: false })?.offAllowed).toBe(false);
  expect(thinkingControlOf({ param_format: "openai_reasoning_effort", levels: [] })).toBeNull();
});

test("a thinking switch offers none plus one on level, each only when the profile lists the matching mode", () => {
  expect(thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: ["enabled", "disabled"], default: "enabled" }))
    .toEqual({ paramFormat: "moonshot_thinking_toggle", levels: ["none", "medium"], default: "medium", offAllowed: true });
  // The adapter reads an empty level list as both modes; a disarmed default is simply not reported.
  expect(thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: [] })).toMatchObject({ levels: ["none", "medium"], offAllowed: true });
  expect(thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: [] })).not.toHaveProperty("default");
  expect(thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: ["enabled"] })).toEqual({ paramFormat: "moonshot_thinking_toggle", levels: ["medium"], offAllowed: false });
  expect(thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: ["enabled", "disabled"], off_allowed: false })).toMatchObject({ levels: ["medium"], offAllowed: false });
  expect(thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: ["disabled"] })).toBeNull();
});

const TABLE = ["minimal", "low", "medium", "high", "xhigh", "max"];
const budget = (param_format: string, extra: Record<string, unknown> = {}) =>
  ({ param_format, levels: { min: 1024, max: 128000 }, default: 16000, source: "heuristic", effort_levels: [...TABLE, "none"], off_allowed: true, ...extra });

test("budget formats offer the Runtime's effort_levels and off; a numeric default is not a level", () => {
  for (const format of ["anthropic_thinking", "bailian_thinking"]) {
    const control = thinkingControlOf(budget(format));
    expect(control).toEqual({ paramFormat: format, levels: [...TABLE, "none"], offAllowed: true, offWire: "enable_thinking" } as never);
    expect(control).not.toHaveProperty("default");
  }
  // qwq-style: the model always thinks; the Runtime lists no "none" and says off_allowed false.
  expect(thinkingControlOf(budget("bailian_thinking", { effort_levels: TABLE, off_allowed: false })))
    .toMatchObject({ levels: TABLE, offAllowed: false });
  // A profile whose off_allowed is false never counts "none" as allowed even if it were listed.
  expect(thinkingControlOf(budget("bailian_thinking", { off_allowed: false }))?.offAllowed).toBe(false);
  // Unknown or non-table names are dropped; nothing left means no control.
  expect(thinkingControlOf(budget("anthropic_thinking", { effort_levels: ["low", "turbo", 3] }))?.levels).toEqual(["low"]);
  expect(thinkingControlOf(budget("anthropic_thinking", { effort_levels: ["turbo"] }))).toBeNull();
  expect(thinkingControlOf(budget("anthropic_thinking", { effort_levels: [] }))).toBeNull();
});

test("an older Runtime row without effort_levels offers no control (permissive), as do forced-thinking and unknown formats", () => {
  for (const param_format of ["anthropic_thinking", "bailian_thinking"]) {
    expect(thinkingControlOf({ param_format, levels: { min: 1024, max: 8192 }, default: 4096 })).toBeNull();
    expect(thinkingControlOf({ param_format, levels: { min: 1024, max: 8192 }, default: 4096, off_allowed: true })).toBeNull();
  }
  for (const param_format of ["anthropic_thinking_required", "none", "unknown"]) {
    expect(thinkingControlOf({ param_format, levels: { min: 1024, max: 8192 }, default: 4096, effort_levels: [], off_allowed: false })).toBeNull();
  }
  expect(thinkingControlOf(undefined)).toBeNull();
  expect(thinkingControlOf([])).toBeNull();
});

test("an effort format that is off_allowed without a none level (DeepSeek) is offered none, sent as enable_thinking false", () => {
  const control = thinkingControlOf({ param_format: "openai_reasoning_effort", levels: ["high", "max"], off_allowed: true });
  expect(control).toEqual({ paramFormat: "openai_reasoning_effort", levels: ["high", "max", "none"], offAllowed: true, offWire: "enable_thinking" });
  expect(thinkingRequestOptions(control, "none")).toEqual({ enable_thinking: false });
  expect(thinkingRequestOptions(control, "high")).toEqual({ reasoning_effort: "high" });
  // null (unknown) and false never add an off level.
  expect(thinkingControlOf({ param_format: "openai_reasoning_effort", levels: ["high"], off_allowed: null })?.levels).toEqual(["high"]);
  expect(thinkingControlOf({ param_format: "openai_reasoning_effort", levels: ["high"], off_allowed: false })?.levels).toEqual(["high"]);
});

test("request options per format: none, a level, and (by the caller) default and auto", () => {
  const anthropic = thinkingControlOf(budget("anthropic_thinking"));
  const bailian = thinkingControlOf(budget("bailian_thinking"));
  const effort = thinkingControlOf({ param_format: "openai_reasoning_effort", levels: ["none", "high"] });
  const toggle = thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: [] });
  for (const control of [anthropic, bailian]) {
    expect(thinkingRequestOptions(control, "none")).toEqual({ enable_thinking: false });
    expect(thinkingRequestOptions(control, "xhigh")).toEqual({ reasoning_effort: "xhigh" });
  }
  expect(thinkingRequestOptions(effort, "none")).toEqual({ reasoning_effort: "none" });
  expect(thinkingRequestOptions(toggle, "none")).toEqual({ enable_thinking: false });
  expect(thinkingRequestOptions(toggle, "medium")).toEqual({ enable_thinking: true });
});

test("GET /models reasoning for budget models: level names incl. none, no default, offAllowed only when false", () => {
  const profiles = {
    claude: { levels: [...TABLE, "none"], off_allowed: true },
    qwq: { levels: TABLE, off_allowed: false },
  };
  const rows = withReasoningProfiles([{ modelId: "claude" }, { modelId: "qwq" }], profiles);
  expect(rows[0]).toEqual({ modelId: "claude", reasoning: { levels: [...TABLE, "none"] } });
  expect(rows[1]).toEqual({ modelId: "qwq", reasoning: { levels: TABLE, offAllowed: false } });
  expect((rows[0] as { reasoning: object }).reasoning).not.toHaveProperty("default");
});

test("a thinking switch is driven by enable_thinking, an effort-level model by reasoning_effort", () => {
  const toggle = thinkingControlOf({ param_format: "moonshot_thinking_toggle", levels: [] });
  const effort = thinkingControlOf({ param_format: "openai_reasoning_effort", levels: ["none", "high"] });
  expect(thinkingRequestOptions(toggle, "none")).toEqual({ enable_thinking: false });
  expect(thinkingRequestOptions(toggle, "medium")).toEqual({ enable_thinking: true });
  expect(thinkingRequestOptions(effort, "none")).toEqual({ reasoning_effort: "none" });
  expect(thinkingRequestOptions(effort, "high")).toEqual({ reasoning_effort: "high" });
});

test("GET /models rows carry offAllowed false explicitly, and only reasoning that a control exists for", () => {
  const rows = withReasoningProfiles([{ modelId: "a" }, { modelId: "b" }, { modelId: "c" }], {
    a: { levels: ["low", "high"], off_allowed: false },
    b: { levels: ["none", "medium"], default: "medium", off_allowed: true },
  });
  expect(rows[0]).toEqual({ modelId: "a", reasoning: { levels: ["low", "high"], offAllowed: false } });
  expect(rows[1]).toEqual({ modelId: "b", reasoning: { levels: ["none", "medium"], default: "medium" } });
  expect(rows[2]).toEqual({ modelId: "c" });
});

test("the refusal names the model, the effort and what is offered", () => {
  expect(new ThinkingEffortUnsupportedError("m", "max", ["low", "high"]).message).toContain("low, high");
  expect(new ThinkingEffortUnsupportedError("m", "max", []).message).toContain("no thinking-effort control");
});

test("reasoning declarations are strictly validated and map onto the Runtime profile", () => {
  const ok = checkReasoningDeclaration({ "my-model": { levels: ["none", "low", "high"], default: "high" } });
  expect(ok).toEqual({ ok: true, value: { "my-model": { levels: ["none", "low", "high"], default: "high" } } });
  expect(runtimeReasoningProfile({ levels: ["low", "high"], offAllowed: false })).toEqual({ param_format: "openai_reasoning_effort", levels: ["low", "high"], off_allowed: false });
  for (const bad of [
    "high", [], { m: [] }, { m: { levels: [] } }, { m: { levels: ["turbo"] } }, { m: { levels: ["low", "low"] } }, { m: { levels: ["auto"] } },
    { m: { levels: ["low"], default: "high" } }, { m: { levels: ["none", "low"], offAllowed: false } }, { m: { levels: ["low"], offAllowed: true } },
    { m: { levels: ["low"], extra: 1 } }, { "": { levels: ["low"] } },
  ]) expect(checkReasoningDeclaration(bad).ok).toBe(false);
  const refused = checkReasoningDeclaration({ m: { levels: ["turbo"] } });
  expect(refused.ok === false && refused.message).toContain("reasoning.m.levels");
});

test("budget declarations: emitted in the Runtime's stored form, validated, and bound to the right provider face", () => {
  const ok = checkReasoningDeclaration({
    c: { paramFormat: "anthropic_thinking", budget: { min: 1024, max: 64000 }, default: 8000, effortLevels: ["low", "high", "none"], offAllowed: true },
  });
  expect(ok.ok).toBe(true);
  if (!ok.ok) return;
  expect(runtimeReasoningProfile(ok.value.c!)).toEqual({
    param_format: "anthropic_thinking", levels: { min: 1024, max: 64000 }, default: 8000, effort_levels: ["low", "high", "none"], off_allowed: true,
  });
  // offAllowed false: the Runtime would strip none, so the emitted row already has.
  expect(runtimeReasoningProfile({ paramFormat: "bailian_thinking", budget: { min: 1, max: 2 }, effortLevels: ["low", "none"], offAllowed: false }))
    .toEqual({ param_format: "bailian_thinking", levels: { min: 1, max: 2 }, effort_levels: ["low"], off_allowed: false });
  // Only what was declared is emitted (the Runtime drops absent/non-boolean facts and derives them).
  expect(runtimeReasoningProfile({ paramFormat: "bailian_thinking", budget: { min: 1024, max: 4096 } })).toEqual({ param_format: "bailian_thinking", levels: { min: 1024, max: 4096 } });
  expect(runtimeReasoningProfile({ paramFormat: "anthropic_thinking_required", budget: { min: 1024, max: 4096 } })).toEqual({ param_format: "anthropic_thinking_required", levels: { min: 1024, max: 4096 } });
  const budget = { min: 1024, max: 4096 };
  for (const bad of [
    { m: { paramFormat: "anthropic_thinking" } }, { m: { paramFormat: "anthropic_thinking", budget: { min: 5000, max: 4096 } } },
    { m: { paramFormat: "anthropic_thinking", budget: { min: 0, max: 4096 } } }, { m: { paramFormat: "anthropic_thinking", budget: { min: 1.5, max: 4096 } } },
    { m: { paramFormat: "anthropic_thinking", budget, default: "high" } }, { m: { paramFormat: "anthropic_thinking", budget, default: 99999 } },
    { m: { paramFormat: "anthropic_thinking", budget, effortLevels: ["ultra"] } }, { m: { paramFormat: "anthropic_thinking", budget, effortLevels: ["low", "low"] } },
    { m: { paramFormat: "anthropic_thinking", budget, effortLevels: ["none"], offAllowed: false } }, { m: { paramFormat: "anthropic_thinking", budget, levels: ["low"] } },
    { m: { paramFormat: "anthropic_thinking_required", budget, effortLevels: ["low"] } }, { m: { paramFormat: "anthropic_thinking_required", budget, offAllowed: true } },
    { m: { paramFormat: "anthropic_thinking_required", budget, default: 2048 } }, { m: { paramFormat: "openai_reasoning_effort", levels: ["low"], budget } },
    { m: { paramFormat: "nope", budget } },
  ]) expect(checkReasoningDeclaration(bad).ok).toBe(false);
  const refused = checkReasoningDeclaration({ m: { paramFormat: "anthropic_thinking" } });
  expect(refused.ok === false && refused.message).toContain("budget");
  expect(refused.ok === false && refused.message).toContain("anthropic_thinking_required");
});
