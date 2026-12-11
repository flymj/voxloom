import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExecutorModelConfig } from "../src/executor/link-server.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { discoverProviderModels } from "../src/admin/provider-discover.ts";

test("shared executor models retain declared vision capabilities without copying secret or endpoint fields", () => {
  const root = mkdtempSync(join(tmpdir(), "executor-vision-"));
  try {
    writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "vision", label: "Vision", baseUrl: "https://example.com/v1", apiKey: "secret-provider-key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
    mkdirSync(join(root, "runtime"));
    writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({ catalog: { "vision:model": { capabilities: ["text_generation", "image_input", "not-a-capability"], supports_vision: true, api_key: "secret-catalog-key", base_url: "https://private.example.com" } } }));
    const config = buildExecutorModelConfig(root);
    expect(config.runtimeModels.catalog["vision.model"]).toMatchObject({ capabilities: ["text_generation", "image_input"], supports_vision: true });
    expect(JSON.stringify(config)).not.toContain("secret-");
    expect(JSON.stringify(config)).not.toContain("private.example.com");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("shared executor models propagate explicit, provider-discovered, and family-default context windows", () => {
  const root = mkdtempSync(join(tmpdir(), "executor-context-window-"));
  try {
    writeProvisionsRoot(root, {
      schemaVersion: 1,
      revision: 1,
      channels: [],
      providers: [{
        providerId: "magpie",
        label: "Magpie",
        baseUrl: "https://example.com/v1",
        apiKey: "",
        apiFormat: "openai",
        models: ["codex/gpt-6.2-sol", "ptg-qwen4-max", "custom-model"],
        sharedModels: ["codex/gpt-6.2-sol", "ptg-qwen4-max", "custom-model"],
        modelCapabilities: { "custom-model": { contextWindow: 512_000 } },
      }],
    });
    mkdirSync(join(root, "runtime"));
    writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({
      catalog: {
        "magpie:ptg-qwen4-max": { provider_limits: { context: 262_144 } },
      },
    }));
    const config = buildExecutorModelConfig(root);
    expect(config.runtimeModels.catalog["magpie.codex-gpt-6.2-sol"]).toMatchObject({
      context_window: 272_000,
      context_window_source: "family_default",
    });
    expect(config.runtimeModels.catalog["magpie.ptg-qwen4-max"]).toMatchObject({
      context_window: 262_144,
      context_window_source: "provider",
    });
    expect(config.runtimeModels.catalog["magpie.custom-model"]).toMatchObject({
      context_window: 512_000,
      context_window_source: "explicit",
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("discoverProviderModels extracts reported context_window and context_length metadata", async () => {
  const result = await discoverProviderModels(
    { baseUrl: "https://example.com/v1", apiKey: "", apiFormat: "openai" },
    {
      fetch: (async () => Response.json({
        data: [
          { id: "qwen4-max", context_window: 262_144 },
          { id: "codex-gpt-6.2", context_length: 400_000 },
          { id: "plain-model" },
        ],
      })) as unknown as typeof fetch,
    },
  );
  expect(result).toEqual({
    status: "listed",
    models: ["qwen4-max", "codex-gpt-6.2", "plain-model"],
    contextWindows: { "qwen4-max": 262_144, "codex-gpt-6.2": 400_000 },
  });
});
