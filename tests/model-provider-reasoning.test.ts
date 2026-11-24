// add_model_provider / update_model_provider `reasoning`: strict argument checks, the proposal, and what is stored.
import { expect, test } from "bun:test";
import { checkModelProviderArgs, checkUpdateModelProviderArgs, modelProviderProposal, resolveEffectiveProviderPatch, updateModelProviderProposal } from "../src/control/model-provider-tool.ts";
import { CONTROL_TOOLS } from "../src/control/catalog.ts";

const base = { providerId: "local", label: "Local", baseUrl: "http://127.0.0.1:8000/v1", models: ["m1", "m2"] };
const declared = { m1: { levels: ["none", "low", "high"], default: "low" } };

test("add_model_provider accepts a strict reasoning declaration for its own models only", () => {
  const checked = checkModelProviderArgs({ ...base, reasoning: declared });
  expect(checked).toMatchObject({ ok: true, value: { reasoning: declared } });
  expect(checkModelProviderArgs(base)).toMatchObject({ ok: true });
  expect((checkModelProviderArgs(base) as { value: object }).value).not.toHaveProperty("reasoning");
  for (const reasoning of [
    "low", [], { m1: "low" }, { m1: {} }, { m1: { levels: ["turbo"] } }, { m1: { levels: ["low"], default: "high" } }, { m1: { levels: ["low"], offAllowed: true } },
    { m1: { levels: ["none", "low"], offAllowed: false } }, { m1: { levels: ["low"], source: "heuristic" } }, { missing: { levels: ["low"] } },
  ]) {
    const result = checkModelProviderArgs({ ...base, reasoning });
    expect(result.ok).toBe(false);
    expect(JSON.stringify((result as { error: unknown }).error)).toContain("invalid_arguments");
  }
  // Only the openai chat format carries a reasoning effort.
  for (const apiFormat of ["anthropic", "openai-responses"]) expect(checkModelProviderArgs({ ...base, apiFormat, reasoning: declared }).ok).toBe(false);
  expect(checkModelProviderArgs({ ...base, apiFormat: "anthropic", reasoning: {} }).ok).toBe(true);
});

test("the approval lists the declaration the owner is asked to confirm", () => {
  const checked = checkModelProviderArgs({ ...base, reasoning: declared });
  if (!checked.ok) throw new Error("expected valid arguments");
  const proposal = modelProviderProposal(checked.value, undefined);
  expect(proposal.items.find(item => item.key === "reasoning")?.after).toContain("m1: none/low/high");
  expect(proposal.args).toMatchObject({ reasoning: declared });
});

test("update_model_provider: reasoning alone is an update, replaces the declarations, and {} clears them", () => {
  const alone = checkUpdateModelProviderArgs({ providerId: "local", reasoning: declared });
  expect(alone).toMatchObject({ ok: true, value: { providerId: "local", reasoning: declared } });
  expect(checkUpdateModelProviderArgs({ providerId: "local", reasoning: {} })).toMatchObject({ ok: true, value: { reasoning: {} } });
  expect(checkUpdateModelProviderArgs({ providerId: "local" }).ok).toBe(false);
  expect(checkUpdateModelProviderArgs({ providerId: "local", reasoning: { m1: { levels: [] } } }).ok).toBe(false);
  expect(checkUpdateModelProviderArgs({ providerId: "local", models: ["m2"], reasoning: declared }).ok).toBe(false);

  const existing = { providerId: "local", label: "Local", baseUrl: "http://127.0.0.1:8000/v1", apiFormat: "openai" as const, apiKeyConfigured: false, models: ["m1", "m2"], sharedModels: ["m1", "m2"], revision: 3 };
  // Keys are checked against the models the provider will have after the update, and the format that can carry them.
  expect(resolveEffectiveProviderPatch({ providerId: "local", reasoning: declared }, existing)).toMatchObject({ ok: true, reasoning: declared });
  expect(resolveEffectiveProviderPatch({ providerId: "local", reasoning: { m3: { levels: ["low"] } } }, existing).ok).toBe(false);
  expect(resolveEffectiveProviderPatch({ providerId: "local", apiFormat: "anthropic", reasoning: declared }, existing).ok).toBe(false);
  expect(resolveEffectiveProviderPatch({ providerId: "local", label: "x" }, existing)).not.toHaveProperty("reasoning");
  // Leaving the openai format drops the stored declarations rather than advertising levels that format cannot send.
  expect(resolveEffectiveProviderPatch({ providerId: "local", apiFormat: "anthropic" }, existing)).toMatchObject({ ok: true, reasoning: {} });

  const proposal = updateModelProviderProposal({ providerId: "local", reasoning: declared }, { modelProviderDetail: () => existing } as never);
  expect(proposal.ok && proposal.proposal.items.map(item => item.key)).toEqual(["reasoning"]);
});

test("the tool schemas describe the argument", () => {
  for (const name of ["add_model_provider", "update_model_provider"]) {
    const tool = CONTROL_TOOLS.find(item => item.name === name)!;
    const reasoning = (tool.inputSchema as { properties: Record<string, { additionalProperties: { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> } }> }).properties.reasoning!;
    expect(reasoning.additionalProperties.required).toEqual(["levels"]);
    expect(reasoning.additionalProperties.additionalProperties).toBe(false);
    expect(Object.keys(reasoning.additionalProperties.properties).sort()).toEqual(["default", "levels", "offAllowed"]);
  }
});
