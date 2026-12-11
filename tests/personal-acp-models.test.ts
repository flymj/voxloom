import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { assertManagedModelSelection } from "../src/config/managed-model-selection.ts";
import { listTenantModelChoices, listTenantModels } from "../src/mcp/inbound/models.ts";
import {
  acpPresetForModelId,
  detectHostAcpModels,
  isAcpModelId,
  resolveHostAcpModel,
} from "../src/personal/acp-models.ts";
import {
  modelTakesImages,
  resolveAgentBackupModel,
  resolveDispatchModel,
} from "../src/accounts/personal-tools/agent-run.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ACP host model discovery and routing", () => {
  test("detectHostAcpModels finds installed ACP CLIs, ignores shim dirs and raw codex", () => {
    const root = makeTempDir("voxloom-acp-path-");
    const binDir = join(root, "bin");
    const shimDir = join(root, "dws-gate-bin");
    const qoderBin = writeExecutable(binDir, "qodercli");
    const opencodeBin = writeExecutable(binDir, "opencode");
    const aerieBin = writeExecutable(binDir, "aerie");
    // Raw `codex` does not speak ACP; only `codex-acp` should match `acp:codex`.
    writeExecutable(binDir, "codex");
    // Non-executable file must be ignored.
    writeFileSync(join(binDir, "qoderclicn"), "#!/bin/sh\n", "utf8");
    chmodSync(join(binDir, "qoderclicn"), 0o644);
    // VoxLoom shim dir must be ignored.
    writeExecutable(shimDir, "codex-acp");

    const env = { PATH: `${shimDir}${delimiter}${binDir}` };
    const found = detectHostAcpModels(env, "darwin");
    expect(found.map((entry) => entry.preset.modelId)).toEqual([
      "acp:qodercli",
      "acp:opencode",
      "acp:aerie",
    ]);
    expect(found.find((entry) => entry.preset.modelId === "acp:qodercli")?.binary).toBe(qoderBin);
    expect(found.find((entry) => entry.preset.modelId === "acp:opencode")?.binary).toBe(opencodeBin);
    expect(found.find((entry) => entry.preset.modelId === "acp:aerie")?.binary).toBe(aerieBin);

    // Installing codex-acp in real binDir enables acp:codex.
    const codexAcpBin = writeExecutable(binDir, "codex-acp");
    const foundWithCodex = detectHostAcpModels(env, "darwin");
    expect(foundWithCodex.find((entry) => entry.preset.modelId === "acp:codex")?.binary).toBe(codexAcpBin);
  });

  test("isAcpModelId and resolveHostAcpModel gate strictly on hostEnv enabled", () => {
    const binDir = makeTempDir("voxloom-acp-gate-");
    writeExecutable(binDir, "qodercli");
    const env = { PATH: binDir };

    expect(isAcpModelId("acp:qodercli")).toBe(true);
    expect(isAcpModelId("acp:unknown")).toBe(false);
    expect(isAcpModelId("claude-sonnet-4")).toBe(false);

    expect(resolveHostAcpModel("acp:qodercli", { enabled: false, env, platform: "darwin" })).toBeNull();
    expect(resolveHostAcpModel("acp:qodercli", { enabled: true, env, platform: "darwin" })?.preset.modelId).toBe("acp:qodercli");
    expect(resolveHostAcpModel("acp:opencode", { enabled: true, env, platform: "darwin" })).toBeNull();
  });

  test("listTenantModels and listTenantModelChoices expose ACP models with or without runtime-models.json", () => {
    const root = makeTempDir("voxloom-acp-catalog-");
    const paths = resolvePaths(root, {});
    const userId = "11111111-1111-4111-8111-111111111111";
    const acpPresets = [acpPresetForModelId("acp:qodercli")!, acpPresetForModelId("acp:aerie")!];

    // Without runtime-models.json: ACP models still appear (never default).
    const freshChoices = listTenantModelChoices(paths, userId, acpPresets);
    expect(freshChoices).toEqual([
      {
        modelId: "acp:qodercli",
        label: "Qoder CLI (ACP)",
        default: false,
        capabilities: { imageInput: true, pdfInput: false, source: "inferred" },
        contextWindow: 128_000,
        contextWindowSource: "fallback",
      },
      {
        modelId: "acp:aerie",
        label: "Aerie (ACP)",
        default: false,
        capabilities: { imageInput: false, pdfInput: false, source: "inferred" },
        contextWindow: 128_000,
        contextWindowSource: "fallback",
      },
    ]);
    expect(listTenantModels(paths, userId, acpPresets).map((row) => row.modelId)).toEqual([
      "acp:qodercli",
      "acp:aerie",
    ]);

    // With runtime-models.json: provider models + ACP models merge cleanly.
    const tenant = prepareAccountTenant(paths, userId).paths;
    mkdirSync(join(tenant.root, "runtime"), { recursive: true });
    writeFileSync(
      join(tenant.root, "runtime", "runtime-models.json"),
      JSON.stringify({
        catalog: {
          "openai:gpt-5": { provider: "openai", model: "gpt-5", label: "GPT-5" },
        },
      }),
      "utf8",
    );
    const mergedChoices = listTenantModelChoices(paths, userId, acpPresets);
    expect(mergedChoices.map((row) => row.modelId)).toEqual([
      "openai:gpt-5",
      "acp:qodercli",
      "acp:aerie",
    ]);
  });

  test("resolveDispatchModel, modelTakesImages, backup model, and managed model selection handle ACP models", () => {
    const root = makeTempDir("voxloom-acp-dispatch-");
    const binDir = makeTempDir("voxloom-acp-dispatch-bin-");
    writeExecutable(binDir, "qodercli");
    writeExecutable(binDir, "aerie");
    const paths = resolvePaths(root, {});
    const userId = "22222222-2222-4222-8222-222222222222";
    const env = { PATH: binDir };

    // Refused when hostEnv is disabled or omitted.
    expect(() => resolveDispatchModel(paths, userId, "acp:qodercli")).toThrow("personal_model_unavailable");
    expect(() => resolveDispatchModel(paths, userId, "acp:qodercli", { enabled: false, env })).toThrow("personal_model_unavailable");

    // Resolved when hostEnv is enabled and CLI is installed.
    expect(resolveDispatchModel(paths, userId, "acp:qodercli", { enabled: true, env })).toEqual({
      modelId: "acp:qodercli",
      privateRoute: null,
    });
    expect(modelTakesImages(paths, userId, "acp:qodercli", { enabled: true, env })).toBe(true);
    expect(modelTakesImages(paths, userId, "acp:aerie", { enabled: true, env })).toBe(false);
    expect(modelTakesImages(paths, userId, "acp:qodercli", { enabled: false, env })).toBe(false);

    // Backup model with ACP primary or ACP backup.
    expect(resolveAgentBackupModel(paths, {
      ownerAccountId: userId,
      agentId: "agent-1",
      modelId: "acp:qodercli",
      backupModelId: "acp:aerie",
    }, { enabled: true, env })).toEqual({ modelId: "acp:aerie", privateRoute: null });
    expect(() => resolveAgentBackupModel(paths, {
      ownerAccountId: userId,
      agentId: "agent-1",
      modelId: "acp:qodercli",
      backupModelId: "acp:qodercli",
    }, { enabled: true, env })).toThrow("backup_model_same_as_primary");

    // Managed platform projection allows ACP as primary modelId, rejects ACP as memoryModelId.
    mkdirSync(join(root, "runtime"), { recursive: true });
    writeFileSync(join(root, "runtime", "platform-model-projection.json"), "{}", "utf8");
    writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({ catalog: {} }), "utf8");
    writeFileSync(join(root, "provisions.json"), JSON.stringify({ providers: [] }), "utf8");

    expect(() => assertManagedModelSelection(root, { kind: "local", modelId: "acp:qodercli" })).not.toThrow();
    expect(() => assertManagedModelSelection(root, { kind: "local", modelId: "acp:qodercli", memoryModelId: "acp:qodercli" })).toThrow("platform_model_unavailable");
  });
});
