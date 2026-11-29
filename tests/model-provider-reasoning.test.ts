import { checkUpdateImagegenProviderArgs, rotateImagegenProviderKeyProposal } from "../src/control/imagegen-provider-tool.ts";
// add_model_provider / update_model_provider `reasoning`: strict argument checks, the proposal, and what is stored.
import { expect, test } from "bun:test";
import { checkModelProviderArgs, checkUpdateModelProviderArgs, modelProviderProposal, resolveEffectiveProviderPatch, rotateProviderKeyProposal, updateModelProviderProposal } from "../src/control/model-provider-tool.ts";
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
    // `levels` is required only for the default effort format, so the schema leaves requirement to the checker.
    expect(reasoning.additionalProperties.required).toBeUndefined();
    expect(reasoning.additionalProperties.additionalProperties).toBe(false);
    expect(Object.keys(reasoning.additionalProperties.properties).sort()).toEqual(["budget", "default", "effortLevels", "levels", "offAllowed", "paramFormat"]);
    expect(JSON.stringify(reasoning)).toContain("anthropic_thinking_required");
  }
});

const budgetDecl = { paramFormat: "anthropic_thinking" as const, budget: { min: 1024, max: 64000 }, default: 8000, effortLevels: ["low", "high", "none"], offAllowed: true };
const bailianDecl = { paramFormat: "bailian_thinking" as const, budget: { min: 1024, max: 38912 }, effortLevels: ["low", "medium", "high"], offAllowed: false };

test("budget declarations pair anthropic_thinking with anthropic and bailian_thinking with openai only", () => {
  expect(checkModelProviderArgs({ ...base, apiFormat: "anthropic", reasoning: { m1: budgetDecl } })).toMatchObject({ ok: true, value: { reasoning: { m1: budgetDecl } } });
  expect(checkModelProviderArgs({ ...base, apiFormat: "openai", reasoning: { m1: bailianDecl } }).ok).toBe(true);
  expect(checkModelProviderArgs({ ...base, apiFormat: "anthropic", reasoning: { m1: { paramFormat: "anthropic_thinking_required", budget: { min: 1024, max: 4096 } } } }).ok).toBe(true);
  // the default format is openai; a mismatched pairing is refused and says which face it needs
  for (const [apiFormat, decl] of [["openai", budgetDecl], ["openai-responses", budgetDecl], ["anthropic", bailianDecl], ["openai-responses", bailianDecl]] as const) {
    const result = checkModelProviderArgs({ ...base, apiFormat, reasoning: { m1: decl } });
    expect(result.ok).toBe(false);
    expect(JSON.stringify((result as { error: unknown }).error)).toMatch(/works only on an (anthropic|openai) provider/);
  }
  expect(checkModelProviderArgs({ ...base, reasoning: { m1: budgetDecl } }).ok).toBe(false);
  // the effort format keeps its openai-only rule
  expect(checkModelProviderArgs({ ...base, apiFormat: "anthropic", reasoning: declared }).ok).toBe(false);
});

test("update_model_provider validates budget declarations against the provider's resulting format", () => {
  const existing = { providerId: "local", label: "Local", baseUrl: "http://127.0.0.1:8000/v1", apiFormat: "anthropic" as const, apiKeyConfigured: false, models: ["m1", "m2"], sharedModels: ["m1", "m2"], revision: 3 };
  expect(resolveEffectiveProviderPatch({ providerId: "local", reasoning: { m1: budgetDecl } }, existing)).toMatchObject({ ok: true, reasoning: { m1: budgetDecl } });
  expect(resolveEffectiveProviderPatch({ providerId: "local", reasoning: { m1: bailianDecl } }, existing).ok).toBe(false);
  expect(resolveEffectiveProviderPatch({ providerId: "local", apiFormat: "openai", reasoning: { m1: bailianDecl } }, existing)).toMatchObject({ ok: true });
  // leaving the format a stored declaration needs drops it
  expect(resolveEffectiveProviderPatch({ providerId: "local", apiFormat: "openai" }, existing)).toMatchObject({ ok: true, reasoning: {} });
  const proposal = updateModelProviderProposal({ providerId: "local", reasoning: { m1: budgetDecl } }, { modelProviderDetail: () => existing } as never);
  expect(proposal.ok && proposal.proposal.items.find(item => item.key === "reasoning")?.after).toContain("anthropic_thinking 1024-64000 tokens low/high/none");
});

test("model and image generation tools report the same provider validation failures", () => {
  for (const check of [checkUpdateModelProviderArgs, checkUpdateImagegenProviderArgs]) {
    expect(check({ providerId: "my.Provider_1", baseUrl: "  https://example.test/v1?profile=one  " }))
      .toMatchObject({ ok: true, value: { providerId: "my.Provider_1", baseUrl: "https://example.test/v1?profile=one" } });
    expect(check({ providerId: "my-provider", baseUrl: "https://user:credential@example.test/v1" }))
      .toEqual({ ok: false, error: { isError: true, payload: {
        code: "invalid_arguments", message: "baseUrl must not contain credentials; the API key is entered when you approve.",
      } } });
    expect(check({ providerId: "my-provider", baseUrl: "https://example.test/v1#unsafe" }))
      .toMatchObject({ ok: false, error: { payload: { message: "baseUrl must not contain a fragment." } } });
    expect(check({ providerId: "my-provider", "Bearer-Token": "credential", extra: true }))
      .toMatchObject({ ok: false, error: { payload: { code: "secret_detected" } } });
  }
  for (const rotate of [rotateProviderKeyProposal, rotateImagegenProviderKeyProposal]) {
    expect(rotate({ providerId: "my-provider", revision: Number.MAX_SAFE_INTEGER + 1 }, undefined))
      .toEqual({ isError: true, payload: { code: "invalid_arguments", message: "revision must be a positive integer." } });
  }
});
