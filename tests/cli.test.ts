import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AppHost, serveApp } from "../src/app.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

function knowledgeCliFixture(): {
  dataDir: string;
  installationId: string;
  releaseDir: string;
} {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-knowledge-"));
  roots.push(dataDir);
  const paths = resolvePaths(dataDir);
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({
    displayName: "Knowledge Agent",
    instructions: "Answer with references.",
    modelId: "fixture:model",
    capabilityPacks: ["assistant"],
  });
  registry.createConnection({
    connectionId: "knowledge-connection",
    displayName: "DingTalk",
    clientId: `knowledge-${crypto.randomUUID()}`,
    robotCode: "knowledge-robot",
    secretRef: "dingtalk/knowledge",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "knowledge-connection",
    conversationId: "knowledge-group",
    conversationKind: "group",
    displayName: "Knowledge Group",
    seenAt: 1,
  });
  const installation = registry.bindGroup(
    "knowledge-connection",
    "knowledge-group",
    agent.agentId,
    null,
  );
  registry.close();

  const releaseDir = join(dataDir, "release-source");
  mkdirSync(join(releaseDir, "store"), { recursive: true });
  const runtime = JSON.stringify({ schema_version: 1, build_id: "build-cli" });
  const segments = `${JSON.stringify({
    segment_id: "segment-cli",
    segment_set: "section",
    doc_id: "doc-cli",
    section_id: "section-cli",
    text: "CLI 专属知识的校验词是 amberneedle。",
    metadata: { source_locator: { normalized_path: "cli.md" } },
  })}\n`;
  writeFileSync(join(releaseDir, "runtime_manifest.json"), runtime);
  writeFileSync(join(releaseDir, "store", "segments.jsonl"), segments);
  writeFileSync(
    join(releaseDir, "release_manifest.json"),
    JSON.stringify({
      schema_version: 2,
      build_id: "build-cli",
      created_at: "2026-08-21T00:00:00Z",
      payload_checksums: {
        "runtime_manifest.json": createHash("sha256").update(runtime).digest("hex"),
        "store/segments.jsonl": createHash("sha256").update(segments).digest("hex"),
      },
    }),
  );
  return { dataDir, installationId: installation.installationId, releaseDir };
}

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
  expect(JSON.parse(first.stdout)).toMatchObject({
    capabilityPacks: ["assistant"],
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
  });
});

test("creates and revision-updates a coding-capable Agent", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-agent-config-"));
  roots.push(dataDir);
  const createdResult = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Builder",
    "--model", "fixture:model",
    "--instructions", "Build safely.",
    "--capabilities", "assistant,coding",
    "--max-concurrent-tasks", "unbounded",
    "--max-child-agents", "8",
    "--json",
  ]);
  expect(createdResult.code).toBe(0);
  const created = JSON.parse(createdResult.stdout) as {
    agentId: string;
    revision: number;
  };

  const updatedResult = await runCli([
    "--data-dir", dataDir,
    "agent", "update",
    "--agent", created.agentId,
    "--expected-revision", String(created.revision),
    "--capabilities", "coding",
    "--max-concurrent-tasks", "4",
    "--max-child-agents", "unbounded",
    "--max-task-runtime-seconds", "1200",
    "--max-child-runtime-seconds", "300",
    "--max-tool-calls", "500",
    "--json",
  ]);

  expect(updatedResult.code).toBe(0);
  expect(JSON.parse(updatedResult.stdout)).toMatchObject({
    agentId: created.agentId,
    capabilityPacks: ["coding"],
    limits: {
      maxConcurrentTasks: 4,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: 1200,
      maxChildRuntimeSeconds: 300,
      maxToolCallsPerTask: 500,
    },
    revision: 2,
  });

  const stale = await runCli([
    "--data-dir", dataDir,
    "agent", "update",
    "--agent", created.agentId,
    "--expected-revision", String(created.revision),
    "--name", "Stale",
  ]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("revision conflict");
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

test("registers a coding workspace and manages a retained installation lifecycle", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-installation-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-cli-code-"));
  roots.push(dataDir, codeRoot);
  const registry = Registry.open(resolvePaths(dataDir).registryDb);
  const first = registry.createAgent({
    displayName: "First",
    instructions: "Build.",
    modelId: "fixture:model",
    capabilityPacks: ["assistant", "coding"],
  });
  const second = registry.createAgent({
    displayName: "Second",
    instructions: "Answer.",
    modelId: "fixture:model",
    capabilityPacks: ["assistant"],
  });
  registry.createConnection({
    connectionId: "installation-c",
    displayName: "D",
    clientId: "installation-app",
    robotCode: "installation-robot",
    secretRef: "dingtalk/installation-c",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "installation-c",
    conversationId: "group-1",
    conversationKind: "group",
    displayName: "Group",
    seenAt: 1,
  });
  registry.close();

  const workspaceResult = await runCli([
    "--data-dir", dataDir,
    "coding-workspace", "add",
    "--name", "Product repository",
    "--path", codeRoot,
    "--json",
  ]);
  expect(workspaceResult.code).toBe(0);
  const codingWorkspace = JSON.parse(workspaceResult.stdout) as {
    codingWorkspaceId: string;
  };

  const bindResult = await runCli([
    "--data-dir", dataDir,
    "group", "bind",
    "--connection", "installation-c",
    "--conversation", "group-1",
    "--agent", first.agentId,
    "--revision-policy", "pinned",
    "--agent-revision", String(first.revision),
    "--coding-workspace", codingWorkspace.codingWorkspaceId,
    "--json",
  ]);
  expect(bindResult.code).toBe(0);
  const bound = JSON.parse(bindResult.stdout) as {
    installationId: string;
    workspaceId: string;
    revision: number;
  };

  const pauseResult = await runCli([
    "--data-dir", dataDir,
    "installation", "pause",
    "--installation", bound.installationId,
    "--expected-revision", String(bound.revision),
    "--json",
  ]);
  expect(pauseResult.code).toBe(0);
  const paused = JSON.parse(pauseResult.stdout) as { revision: number };
  expect(JSON.parse(pauseResult.stdout).state).toBe("paused");

  const resumeResult = await runCli([
    "--data-dir", dataDir,
    "installation", "resume",
    "--installation", bound.installationId,
    "--expected-revision", String(paused.revision),
    "--json",
  ]);
  const resumed = JSON.parse(resumeResult.stdout) as { revision: number };
  expect(resumeResult.code).toBe(0);
  expect(JSON.parse(resumeResult.stdout).state).toBe("active");

  const rebindResult = await runCli([
    "--data-dir", dataDir,
    "installation", "rebind",
    "--installation", bound.installationId,
    "--agent", second.agentId,
    "--revision-policy", "latest",
    "--clear-coding-workspace",
    "--expected-revision", String(resumed.revision),
    "--json",
  ]);
  expect(rebindResult.code).toBe(0);
  const rebound = JSON.parse(rebindResult.stdout) as { revision: number };
  expect(JSON.parse(rebindResult.stdout)).toMatchObject({
    workspaceId: bound.workspaceId,
    agentId: second.agentId,
    agentRevisionPolicy: "follow_latest",
    codingWorkspaceId: null,
  });

  const unbindResult = await runCli([
    "--data-dir", dataDir,
    "installation", "unbind",
    "--installation", bound.installationId,
    "--expected-revision", String(rebound.revision),
    "--json",
  ]);
  expect(unbindResult.code).toBe(0);
  expect(JSON.parse(unbindResult.stdout)).toMatchObject({
    workspaceId: bound.workspaceId,
    state: "unbound_retained",
  });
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
  expect(report.isolatedStaticKnowledge).toBe("passed");
  expect(report.messageRetention).toBe("passed");
  expect(report.exactExpiry).toBe("passed");
  expect(report.dynamicKnowledge).toBe("passed");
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

test("imports, searches, lists, shows, and revision-disables workspace knowledge", async () => {
  const value = knowledgeCliFixture();
  const imported = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "import",
    "--installation", value.installationId,
    "--release", value.releaseDir,
    "--label", "CLI 手册",
    "--json",
  ]);
  expect(imported.code).toBe(0);
  const bundle = JSON.parse(imported.stdout) as { bundleId: string; revision: number };

  const listed = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "list",
    "--installation", value.installationId,
    "--json",
  ]);
  expect(JSON.parse(listed.stdout)).toHaveLength(1);
  const shown = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "show",
    "--installation", value.installationId,
    "--bundle", bundle.bundleId,
    "--json",
  ]);
  expect(JSON.parse(shown.stdout)).toMatchObject({ buildId: "build-cli" });
  const searched = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "search",
    "--installation", value.installationId,
    "--query", "amberneedle",
    "--json",
  ]);
  expect(JSON.parse(searched.stdout).hits[0]).toMatchObject({ citation: "[K1]" });

  const disabled = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "disable",
    "--installation", value.installationId,
    "--bundle", bundle.bundleId,
    "--expected-revision", String(bundle.revision),
    "--json",
  ]);
  expect(JSON.parse(disabled.stdout).status).toBe("disabled");
  const stale = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "disable",
    "--installation", value.installationId,
    "--bundle", bundle.bundleId,
    "--expected-revision", String(bundle.revision),
  ]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("revision conflict");
});

test("reports workspace status and purges without exposing message content", async () => {
  const value = knowledgeCliFixture();
  const status = await runCli([
    "--data-dir", value.dataDir,
    "workspace", "status",
    "--installation", value.installationId,
    "--json",
  ]);
  expect(status.code).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({
    installationId: value.installationId,
    messageCount: 0,
    bundleCount: 0,
  });
  expect(status.stdout).not.toContain("amberneedle");

  const purge = await runCli([
    "--data-dir", value.dataDir,
    "workspace", "purge",
    "--installation", value.installationId,
    "--json",
  ]);
  expect(JSON.parse(purge.stdout)).toMatchObject({ purgedMessages: 0 });
  const purgeAll = await runCli([
    "--data-dir", value.dataDir,
    "workspace", "purge-all",
    "--json",
  ]);
  expect(JSON.parse(purgeAll.stdout)).toMatchObject({ workspaceCount: 1 });
});

test("edits and confirms a dynamic candidate with revision checks", async () => {
  const value = knowledgeCliFixture();
  const paths = resolvePaths(value.dataDir);
  const registry = Registry.open(paths.registryDb);
  const installation = registry.getInstallation(value.installationId)!;
  const manager = new WorkspaceManager(paths.workspacesDir);
  const candidate = new DynamicKnowledgeService(manager.open(installation)).propose({
    sourceRuntimeRunId: "run-cli-dynamic",
    question: "旧标题",
    answer: "旧内容",
    createdAt: 1,
  });
  manager.close();
  registry.close();

  const edited = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "candidate", "edit",
    "--installation", value.installationId,
    "--candidate", candidate.candidateId,
    "--title", "新标题",
    "--content", "动态答案是 silverotter。",
    "--expected-revision", String(candidate.revision),
    "--json",
  ]);
  const editedCandidate = JSON.parse(edited.stdout) as { revision: number };
  expect(edited.code).toBe(0);
  const confirmed = await runCli([
    "--data-dir", value.dataDir,
    "knowledge", "candidate", "confirm",
    "--installation", value.installationId,
    "--candidate", candidate.candidateId,
    "--expected-revision", String(editedCandidate.revision),
    "--json",
  ]);
  expect(JSON.parse(confirmed.stdout)).toMatchObject({
    status: "active",
    title: "新标题",
  });
});
