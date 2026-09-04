// `voxloom connect` end to end through the real CLI: shared connect core →
// runtime config store, plus the --agent binding arm.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";

const dataDir = mkdtempSync(join(tmpdir(), "voxloom-connect-"));

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("voxloom connect", () => {
  test("wires a provider/model into the runtime config store", async () => {
    const result = await runCli([
      "--data-dir", dataDir,
      "connect", "smokeprov/test-v1",
      "--api-key", "sk-connect-test",
      "--base-url", "http://127.0.0.1:59996/v1",
      "--json",
    ]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const payload = parseJson(result.stdout);
    expect(payload.connected).toBe("smokeprov:test-v1");
    expect(payload.reusedStoredKey).toBe(false);

    const paths = resolvePaths(dataDir);
    const modelsFile = join(paths.runtimeDataDir, "runtime-models.json");
    expect(existsSync(modelsFile)).toBe(true);
    const models = readFileSync(modelsFile, "utf8");
    expect(models).toContain("smokeprov:test-v1");
    // The key lives in the credential store, never in the model config.
    expect(models).not.toContain("sk-connect-test");
  }, 30_000);

  test("--agent binds the connected model onto an existing agent", async () => {
    const created = await runCli([
      "--data-dir", dataDir,
      "agent", "add",
      "--name", "reader",
      "--model", "placeholder-model",
      "--instructions", "answer politely",
      "--json",
    ]);
    expect(created.code).toBe(0);
    const agent = parseJson(created.stdout);
    const agentId = String(agent.agentId ?? agent.id ?? "");
    expect(agentId).not.toBe("");

    const result = await runCli([
      "--data-dir", dataDir,
      "connect", "smokeprov/test-v2",
      "--api-key", "sk-connect-test",
      "--base-url", "http://127.0.0.1:59996/v1",
      "--agent", agentId,
      "--json",
    ]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(parseJson(result.stdout).agent).toBe(agentId);

    const shown = await runCli(["--data-dir", dataDir, "agent", "show", "--agent", agentId, "--json"]);
    expect(shown.stdout).toContain("smokeprov:test-v2");
  }, 30_000);

  test("rejects an unknown --format instead of passing it through", async () => {
    const result = await runCli([
      "--data-dir", dataDir,
      "connect", "smokeprov/test-v3",
      "--api-key", "sk-connect-test",
      "--base-url", "http://127.0.0.1:59996/v1",
      "--format", "sideways",
      "--json",
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--format");
    expect(result.stderr).toContain("openai-responses");
  }, 30_000);

  test("non-interactive connect without a key fails with an actionable error", async () => {
    const result = await runCli([
      "--data-dir", dataDir,
      "connect", "keyless/model",
      "--base-url", "http://127.0.0.1:59995/v1",
      "--json",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--api-key");
  }, 30_000);
});
