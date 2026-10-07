import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExecutorModelConfig } from "../src/executor/link-server.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";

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
