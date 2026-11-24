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

test("budget-style and forced-thinking formats offer no control: the Runtime cannot turn them off and this host sends no budget", () => {
  for (const param_format of ["anthropic_thinking", "anthropic_thinking_required", "bailian_thinking", "none", "unknown"]) {
    expect(thinkingControlOf({ param_format, levels: { min: 1024, max: 8192 }, default: 4096 })).toBeNull();
  }
  expect(thinkingControlOf(undefined)).toBeNull();
  expect(thinkingControlOf([])).toBeNull();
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
