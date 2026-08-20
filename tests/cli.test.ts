import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AppHost, serveApp } from "../src/app.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];

afterEach(() => {
  delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("initializes and creates two distinct Agents", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-"));
  roots.push(dataDir);
  expect((await runCli(["--data-dir", dataDir, "init", "--json"])).code).toBe(0);
  const first = await runCli([
    "--data-dir",
    dataDir,
    "agent",
    "add",
    "--name",
    "Helper",
    "--model",
    "fixture:model",
    "--instructions",
    "Answer briefly.",
    "--json",
  ]);
  const second = await runCli([
    "--data-dir",
    dataDir,
    "agent",
    "add",
    "--name",
    "Coder",
    "--model",
    "fixture:model",
    "--instructions",
    "Read only.",
    "--json",
  ]);

  expect(first.code).toBe(0);
  expect(second.code).toBe(0);
  expect(JSON.parse(first.stdout).agentId).not.toBe(JSON.parse(second.stdout).agentId);
});

test("never accepts a ClientSecret command-line flag", async () => {
  const result = await runCli([
    "channel",
    "add",
    "--name",
    "D",
    "--client-id",
    "app",
    "--robot-code",
    "robot",
    "--client-secret",
    "leak",
  ]);

  expect(result.code).toBe(2);
  expect(result.stderr).toContain("unknown option --client-secret");
  expect(result.stderr).not.toContain("leak");
});

test("adds a channel from environment injection without exposing its secret", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-channel-"));
  roots.push(dataDir);
  process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = "environment-secret";

  const result = await runCli([
    "--data-dir",
    dataDir,
    "channel",
    "add",
    "--name",
    "DingTalk A",
    "--client-id",
    "app-a",
    "--robot-code",
    "robot-a",
    "--json",
  ]);

  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("environment-secret");
  expect(result.stderr).not.toContain("environment-secret");
  expect(process.env.VOXLOOM_DINGTALK_CLIENT_SECRET).toBeUndefined();
  expect(readFileSync(resolvePaths(dataDir).credentialsFile, "utf8")).toContain(
    "environment-secret",
  );
});

test("doctor deep proves two isolated groups without live credentials", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-doctor-"));
  roots.push(dataDir);
  await runCli(["--data-dir", dataDir, "init", "--json"]);

  const result = await runCli([
    "--data-dir",
    dataDir,
    "doctor",
    "--deep",
    "--json",
  ]);
  const report = JSON.parse(result.stdout);

  expect(result.code).toBe(0);
  expect(report.deepVerticalLoop).toBe("passed");
  expect(report.runtimeMode).toBe("in_process");
  expect(report).not.toHaveProperty("sidecarProcessesStarted");
  expect(report.voxloomSourceRevision).toBe("development");
  expect(report.voxloomSourceDirty).toBe(true);
  expect(report.configuredRuntimeModel).toBe("not_configured");
});

test("plain doctor rejects an enabled channel without a Runtime model", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-doctor-live-"));
  roots.push(dataDir);
  process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = "doctor-secret";
  await runCli([
    "--data-dir",
    dataDir,
    "channel",
    "add",
    "--name",
    "DingTalk",
    "--client-id",
    "doctor-app",
    "--robot-code",
    "doctor-robot",
    "--json",
  ]);

  const result = await runCli(["--data-dir", dataDir, "doctor", "--json"]);
  const report = JSON.parse(result.stdout);

  expect(result.code).toBe(1);
  expect(report.issues).toContain(
    "enabled channels require a configured Runtime model",
  );
  expect(result.stdout).not.toContain("doctor-secret");
});

test("keeps independently broken connections degraded without aborting startup", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-app-degraded-"));
  roots.push(dataDir);
  const paths = resolvePaths(dataDir);
  const registry = Registry.open(paths.registryDb);
  registry.createConnection({
    connectionId: "broken-a",
    displayName: "Broken A",
    clientId: "broken-client-a",
    robotCode: "robot-a",
    secretRef: "missing/a",
    secretGeneration: 1,
  });
  registry.createConnection({
    connectionId: "broken-b",
    displayName: "Broken B",
    clientId: "broken-client-b",
    robotCode: "robot-b",
    secretRef: "missing/b",
    secretGeneration: 1,
  });
  registry.close();

  const host = await AppHost.start(paths);
  expect(host.readiness.channels["broken-a"]?.state).toBe("degraded");
  expect(host.readiness.channels["broken-b"]?.state).toBe("degraded");
  await host.close();
});

test("starts and closes one in-process application host", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-app-"));
  roots.push(dataDir);
  const host = await AppHost.start(resolvePaths(dataDir));

  expect(host.readiness.storage).toBe("ready");
  expect(host.readiness.runtime).toBe("ready");
  await host.close();
});

test("serve closes cleanly when its shutdown waiter resolves", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-serve-"));
  roots.push(dataDir);

  await serveApp(resolvePaths(dataDir), async () => {});
});
