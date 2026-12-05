import { expect, test } from "bun:test";
import {
  emptyProvisions,
  withProviderProvision,
} from "../src/config/provisions.ts";
import {
  assertPlatformModelPlanCurrent,
  planPlatformModels,
} from "../src/config/platform-model-plan.ts";

const snapshot = () => ({
  providers: {
    genius: {
      label: "Genius",
      base_url: "https://private.invalid/?token=hidden",
      credential_ref: "hidden-ref",
    },
    AMD: { label: "Unused" },
  },
  catalog: {
    "Qwen3.8-Max": {
      provider: "genius",
      model: "qwen",
      label: "Qwen",
      capabilities: ["text_generation"],
      coding_ready: true,
      supports_vision: true,
      compatibility: { supports_tool_choice: false },
      reasoning_profile: { levels: ["low"] },
    },
    "qwen3.8-max": { provider: "genius", model: "qwen", label: "Alias" },
    "AMD:unused": { provider: "AMD", model: "unused" },
  },
  purposes: {},
});
const ref = { modelId: "Qwen3.8-Max", kind: "agent" as const, id: "agent-1" };
function input() {
  return {
    snapshot: snapshot(),
    provisions: withProviderProvision(emptyProvisions(), {
      providerId: "idealab",
      label: "Idealab",
      baseUrl: "https://platform.invalid",
      apiKey: "must-not-leak",
      apiFormat: "openai",
      models: ["qwen-other"],
      sharedModels: ["qwen-other"],
    }),
    references: [ref],
  };
}

test("migration preserves both model aliases and nested metadata while registering referenced providers without sharing", () => {
  const i = input(),
    before = structuredClone(i);
  const p = planPlatformModels(i);
  expect(p.bindings.find((x) => x.modelId === "Qwen3.8-Max")?.entry).toEqual(
    { ...i.snapshot.catalog["Qwen3.8-Max"], capabilities: ["text_generation", "image_input"] },
  );
  expect(p.bindings.find((x) => x.modelId === "qwen3.8-max")?.entry).toEqual(
    { ...i.snapshot.catalog["qwen3.8-max"], capabilities: ["text_generation", "streaming", "tool_use"] },
  );
  expect(p.registerProviders).toEqual([
    {
      providerId: "genius",
      label: "Genius",
      models: ["qwen"],
      sharedModels: [],
    },
  ]);
  expect(p.providerIds).toEqual(["genius", "idealab"]);
  expect(p.removeProviderIds).toEqual(["AMD"]);
  expect(p.removeModelIds).toEqual(["AMD:unused"]);
  expect(
    p.bindings.some(
      (x) => x.providerId === "idealab" && x.upstreamModel === "qwen-other",
    ),
  ).toBe(true);
  expect(i).toEqual(before);
  const wire = JSON.stringify(p);
  for (const secret of [
    "must-not-leak",
    "hidden-ref",
    "private.invalid",
    "platform.invalid",
  ])
    expect(wire).not.toContain(secret);
});
test("existing sharing is not changed and every in-use model remains present", () => {
  const i = input();
  const p = planPlatformModels(i);
  expect(p.sharedModels).toEqual({ idealab: ["qwen-other"], genius: [] });
  expect(p.references).toEqual([ref]);
  expect(p.bindings.filter((x) => x.upstreamModel === "qwen")).toHaveLength(2);
});
test("unknown references or providers fail closed", () => {
  expect(() =>
    planPlatformModels({
      ...input(),
      references: [{ ...ref, modelId: "missing" }],
    }),
  ).toThrow("platform_model_reference_missing");
  const i = input();
  delete (i.snapshot.providers as Record<string, unknown>).genius;
  expect(() => planPlatformModels(i)).toThrow(
    "platform_model_provider_missing",
  );
});
test("changed source or a new reference rejects an old preview", () => {
  const i = input(),
    p = planPlatformModels(i);
  assertPlatformModelPlanCurrent(p, planPlatformModels(i));
  expect(() =>
    assertPlatformModelPlanCurrent(
      p,
      planPlatformModels({
        ...i,
        references: [...i.references, { ...ref, id: "new-agent" }],
      }),
    ),
  ).toThrow("platform_model_plan_stale");
  const changed = input();
  changed.snapshot.catalog["Qwen3.8-Max"].label = "Changed";
  expect(() =>
    assertPlatformModelPlanCurrent(p, planPlatformModels(changed)),
  ).toThrow("platform_model_plan_stale");
});
test("registered models cannot silently remove a referenced old model", () => {
  const i = input();
  i.provisions = withProviderProvision(i.provisions, {
    providerId: "genius",
    label: "Managed",
    baseUrl: "https://platform.invalid",
    apiKey: "",
    apiFormat: "openai",
    models: ["different"],
    sharedModels: [],
  });
  expect(() => planPlatformModels(i)).toThrow("platform_model_in_use");
});
test("generated model IDs cannot occupy another provider's existing alias", () => {
  const i = input();
  (i.snapshot.catalog as Record<string, unknown>)["idealab:qwen-other"] = {
    provider: "genius",
    model: "qwen",
  };
  expect(() => planPlatformModels(i)).toThrow("platform_model_id_conflict");
});
test("unrecognized model metadata cannot be silently lost in migration", () => {
  const i = input();
  (
    i.snapshot.catalog["Qwen3.8-Max"] as Record<string, unknown>
  ).unknown_provider_options = { key: "sensitive" };
  expect(() => planPlatformModels(i)).toThrow(
    "platform_model_metadata_unsupported",
  );
});
test("registered provider remains authoritative when the legacy provider row is missing", () => {
  const snapshot = {
    providers: {},
    catalog: {
      "genius.old": {
        id: "genius.old",
        provider: "genius",
        model: "m",
        compatibility_sources: { supports_tool_choice: "manual" },
        compatibility: { supports_tool_choice: false },
      },
    },
  };
  const provisions = withProviderProvision(emptyProvisions(), {
    providerId: "genius",
    label: "Genius",
    baseUrl: "https://p.invalid",
    apiKey: "key",
    apiFormat: "openai",
    models: ["m"],
    sharedModels: [],
  });
  const plan = planPlatformModels({
    snapshot,
    provisions,
    references: [{ kind: "agent", id: "a", modelId: "genius.old" }],
  });
  expect(plan.bindings[0]?.entry).toEqual({ ...snapshot.catalog["genius.old"], capabilities: ["text_generation", "streaming", "tool_use"] });
});
test("nested model token limits are metadata rather than credentials", () => {
  const input = {
    snapshot: {
      providers: { p: {} },
      catalog: {
        m: {
          provider: "p",
          model: "m",
          reasoning_profile: { levels: { high: { max_tokens: 4096 } } },
        },
      },
    },
    provisions: withProviderProvision(emptyProvisions(), {
      providerId: "p",
      label: "P",
      baseUrl: "https://p.invalid",
      apiKey: "private-key",
      apiFormat: "openai",
      models: ["m"],
      sharedModels: [],
    }),
    references: [],
  };
  expect(
    (planPlatformModels(input).bindings[0]?.entry.reasoning_profile as any)
      .levels.high.max_tokens,
  ).toBe(4096);
});

test("an operator-declared reasoning profile lands on the platform catalog row as a user-owned profile", () => {
  const i = input();
  i.provisions = withProviderProvision(i.provisions, {
    providerId: "idealab", label: "Idealab", baseUrl: "https://platform.invalid", apiKey: "must-not-leak", apiFormat: "openai",
    models: ["qwen-other", "qwen-plain"], sharedModels: ["qwen-other", "qwen-plain"],
    reasoning: { "qwen-other": { levels: ["none", "low", "high"], default: "low" } },
  });
  const rows = planPlatformModels(i).bindings;
  expect(rows.find((row) => row.upstreamModel === "qwen-other")?.entry.reasoning_profile).toEqual({
    param_format: "openai_reasoning_effort", levels: ["none", "low", "high"], default: "low", source: "user",
  });
  expect(rows.find((row) => row.upstreamModel === "qwen-plain")?.entry).not.toHaveProperty("reasoning_profile");
  // A pre-existing catalog row keeps its metadata unless the operator declared a profile for it.
  expect(rows.find((row) => row.modelId === "Qwen3.8-Max")?.entry.reasoning_profile).toEqual({ levels: ["low"] });
});

test("a dropped declaration clears the carried-over user-owned profile; discovered and unsourced profiles stay", () => {
  const i = input();
  i.snapshot.catalog["Qwen3.8-Max"]!.reasoning_profile = { param_format: "openai_reasoning_effort", levels: ["low"], source: "user" } as never;
  (i.snapshot.catalog as Record<string, unknown>)["qwen3.8-max"] = { provider: "genius", model: "qwen", label: "Alias", reasoning_profile: { param_format: "anthropic_thinking", levels: { min: 1024, max: 8192 }, source: "heuristic" } };
  i.provisions = withProviderProvision(i.provisions, {
    providerId: "genius", label: "Genius", baseUrl: "https://platform.invalid", apiKey: "k", apiFormat: "openai", models: ["qwen"], sharedModels: ["qwen"],
  });
  const rows = planPlatformModels(i).bindings;
  // No declaration for "qwen" any more: the user-owned profile is cleared (null), not carried forward.
  expect(rows.find((row) => row.modelId === "Qwen3.8-Max")?.entry).toHaveProperty("reasoning_profile", null);
  // A discovered profile is the Runtime's to refresh and stays as it was.
  expect(rows.find((row) => row.modelId === "qwen3.8-max")?.entry.reasoning_profile).toMatchObject({ source: "heuristic" });
  // Declaring it again replaces rather than clears.
  i.provisions = withProviderProvision(i.provisions, {
    providerId: "genius", label: "Genius", baseUrl: "https://platform.invalid", apiKey: "k", apiFormat: "openai", models: ["qwen"], sharedModels: ["qwen"],
    reasoning: { qwen: { levels: ["low", "high"] } },
  });
  expect(planPlatformModels(i).bindings.find((row) => row.modelId === "Qwen3.8-Max")?.entry.reasoning_profile)
    .toEqual({ param_format: "openai_reasoning_effort", levels: ["low", "high"], source: "user" });
});

test("a declared budget profile lands on the platform row in the Runtime's stored form, user-owned", () => {
  const i = input();
  i.provisions = withProviderProvision(i.provisions, {
    providerId: "claude", label: "Claude", baseUrl: "https://platform.invalid", apiKey: "k", apiFormat: "anthropic", models: ["claude-x"], sharedModels: ["claude-x"],
    reasoning: { "claude-x": { paramFormat: "anthropic_thinking", budget: { min: 1024, max: 64000 }, default: 8000, effortLevels: ["low", "high", "none"], offAllowed: true } },
  });
  expect(planPlatformModels(i).bindings.find((row) => row.upstreamModel === "claude-x")?.entry.reasoning_profile).toEqual({
    param_format: "anthropic_thinking", levels: { min: 1024, max: 64000 }, default: 8000, effort_levels: ["low", "high", "none"], off_allowed: true, source: "user",
  });
});
