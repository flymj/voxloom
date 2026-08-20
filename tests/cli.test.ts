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

test("configures a default Agent and streaming card with revision checks", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-configure-"));
  roots.push(dataDir);
  const agentResult = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Helper",
    "--model", "fixture:model",
    "--instructions", "Answer.",
    "--json",
  ]);
  const agent = JSON.parse(agentResult.stdout) as { agentId: string; revision: number };
  process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = "configuration-secret";
  const channelResult = await runCli([
    "--data-dir", dataDir,
    "channel", "add",
    "--name", "DingTalk",
    "--client-id", "configure-app",
    "--robot-code", "configure-robot",
    "--json",
  ]);
  const connection = JSON.parse(channelResult.stdout) as {
    connectionId: string;
    revision: number;
  };

  const configuredResult = await runCli([
    "--data-dir", dataDir,
    "channel", "configure",
    "--connection", connection.connectionId,
    "--default-agent", agent.agentId,
    "--streaming-card-template-id", "template-v1",
    "--streaming-card-content-key", "content",
    "--reaction-emotion-id", "tenant-eye-emotion",
    "--reaction-background-id", "tenant-eye-background",
    "--expected-revision", String(connection.revision),
    "--json",
  ]);
  const configured = JSON.parse(configuredResult.stdout) as Record<string, unknown>;
  expect(configuredResult.code).toBe(0);
  expect(configured).toMatchObject({
    defaultAgentId: agent.agentId,
    streamingCardTemplateId: "template-v1",
    streamingCardContentKey: "content",
    reactionEmotionId: "tenant-eye-emotion",
    reactionBackgroundId: "tenant-eye-background",
    revision: 2,
  });
  expect(configuredResult.stdout).not.toContain("configuration-secret");

  const stale = await runCli([
    "--data-dir", dataDir,
    "channel", "configure",
    "--connection", connection.connectionId,
    "--default-agent", agent.agentId,
    "--expected-revision", String(connection.revision),
  ]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("revision conflict");

  const unknownAgent = await runCli([
    "--data-dir", dataDir,
    "channel", "configure",
    "--connection", connection.connectionId,
    "--default-agent", "00000000-0000-4000-8000-000000000099",
    "--expected-revision", "2",
  ]);
  expect(unknownAgent.code).toBe(2);
  expect(unknownAgent.stderr).toContain("active default Agent not found");
});

test("conversation commands and legacy group aliases address the same installation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-conversation-"));
  roots.push(dataDir);
  const registry = Registry.open(resolvePaths(dataDir).registryDb);
  const agent = registry.createAgent({
    displayName: "Helper",
    instructions: "Answer.",
    modelId: "fixture:model",
    capabilityPacks: ["assistant"],
  });
  registry.createConnection({
    connectionId: "conversation-c",
    displayName: "D",
    clientId: "conversation-app",
    robotCode: "conversation-robot",
    secretRef: "dingtalk/conversation-c",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "conversation-c",
    conversationId: "group-1",
    conversationKind: "group",
    displayName: "Group",
    seenAt: 1,
  });
  registry.close();

  const boundResult = await runCli([
    "--data-dir", dataDir,
    "group", "bind",
    "--connection", "conversation-c",
    "--conversation", "group-1",
    "--agent", agent.agentId,
    "--json",
  ]);
  const bound = JSON.parse(boundResult.stdout) as {
    installationId: string;
    revision: number;
  };
  const listed = await runCli([
    "--data-dir", dataDir,
    "conversation", "list",
    "--json",
  ]);
  expect(JSON.parse(listed.stdout)).toEqual([expect.objectContaining({
    installationId: bound.installationId,
    conversationId: "group-1",
  })]);

  const unbound = await runCli([
    "--data-dir", dataDir,
    "conversation", "unbind",
    "--installation", bound.installationId,
    "--expected-revision", String(bound.revision),
    "--json",
  ]);
  expect(JSON.parse(unbound.stdout).enabled).toBe(false);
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
  expect(report.runtimeOutputProjection).toBe("passed");
  expect(report.messageLifecycle).toBe("passed");
  expect(report.directAutoBinding).toBe("passed");
  expect(report.directIsolation).toBe("passed");
  expect(report.singleLogicalCard).toBe("passed");
  expect(report.canonicalFinalContent).toBe("passed");
  expect(report.durableRetryReconciliation).toBe("passed");
  expect(report.restartWithoutRuntimeRerun).toBe("not_run");
  expect(report.runtimeMode).toBe("in_process");
  expect(report).not.toHaveProperty("sidecarProcessesStarted");
  expect(report.voxloomSourceRevision).toBe("development");
  expect(report.voxloomSourceDirty).toBe(true);
  expect(report.configuredRuntimeModel).toBe("not_configured");
});

test("doctor persists and resumes the compiled-process restart fixture", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-doctor-restart-"));
  roots.push(dataDir);
  await runCli(["--data-dir", dataDir, "init", "--json"]);
  const previous = process.env.VOXLOOM_DOCTOR_RESTART_PHASE;
  try {
    process.env.VOXLOOM_DOCTOR_RESTART_PHASE = "prepare";
    const prepared = await runCli([
      "--data-dir",
      dataDir,
      "doctor",
      "--deep",
      "--json",
    ]);
    expect(prepared.code).toBe(0);
    expect(JSON.parse(prepared.stdout).restartFixturePrepared).toBe("passed");

    process.env.VOXLOOM_DOCTOR_RESTART_PHASE = "resume";
    const resumed = await runCli([
      "--data-dir",
      dataDir,
      "doctor",
      "--deep",
      "--json",
    ]);
    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.stdout).restartWithoutRuntimeRerun).toBe("passed");
  } finally {
    if (previous === undefined) delete process.env.VOXLOOM_DOCTOR_RESTART_PHASE;
    else process.env.VOXLOOM_DOCTOR_RESTART_PHASE = previous;
  }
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
