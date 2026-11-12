import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AppHost, serveApp } from "../src/app.ts";
import { AERIE_CODING_RESULT_V1_DIGEST } from "../src/aerie/coding-result-contract.ts";
import { runCli } from "../src/cli.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import { CodingDeliveryCommandService } from "../src/coding/delivery-command-service.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { ChannelSendError } from "../src/channels/contracts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

delete process.env.VOXLOOM_QCA_ENDPOINT;
delete process.env.VOXLOOM_QCA_PAT;

test("resolves an Aerie coding executor with an explicit Runtime rollback", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-executor-paths-"));
  roots.push(dataDir);
  expect(resolvePaths(dataDir, {
    VOXLOOM_CODING_EXECUTOR: "aerie",
    VOXLOOM_AERIE_BINARY: "/opt/aerie/bin/aerie",
    VOXLOOM_AERIE_DATA_DIR: "/srv/aerie-data",
  })).toMatchObject({
    codingExecutor: "aerie",
    aerieBinary: "/opt/aerie/bin/aerie",
    aerieDataDir: "/srv/aerie-data",
  });
  expect(resolvePaths(dataDir).codingExecutor).toBe("runtime");
  expect(resolvePaths(dataDir, { VOXLOOM_CODING_EXECUTOR: "runtime" }).codingExecutor)
    .toBe("runtime");
  expect(() => resolvePaths(dataDir, { VOXLOOM_CODING_EXECUTOR: "other" }))
    .toThrow("VOXLOOM_CODING_EXECUTOR");
});

function codingTaskCliFixture(status: "queued" | "failed" = "queued") {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-task-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-cli-task-code-"));
  roots.push(dataDir, codeRoot);
  const paths = resolvePaths(dataDir);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const agent = registry.createAgent({
    displayName: "Builder",
    instructions: "Build and verify.",
    modelId: "fixture:model",
  });
  registry.createConnection({
    connectionId: "task-connection",
    displayName: "DingTalk",
    clientId: `task-${crypto.randomUUID()}`,
    robotCode: "task-robot",
    secretRef: "dingtalk/task",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "task-connection",
    conversationId: "task-group",
    conversationKind: "group",
    displayName: "Task Group",
    seenAt: 1,
  });
  const codingWorkspace = registry.createCodingWorkspace({
    displayName: "Product repository",
    rootPath: codeRoot,
  });
  const installation = registry.bindGroup(
    "task-connection",
    "task-group",
    agent.agentId,
    null,
    {},
  );
  const accepted = registry.acceptEvent({
    provider: "dingtalk",
    connectionId: "task-connection",
    transportEventId: "task-message",
    conversationId: "task-group",
    conversationKind: "group",
    conversationTitle: "Task Group",
    senderId: "staff-task-user",
    senderDisplayName: "Task User",
    mentioned: true,
    messageType: "text",
    text: "请修复构建并运行测试",
    occurredAt: 10,
    receivedAt: 10,
  });
  let task = new CodingTaskService(registry, workspaces).admit({
    installation,
    inbox: registry.getInbox(accepted.inboxId)!,
    agent,
    codingWorkspace,
    admittedAt: 20,
  });
  const store = workspaces.open(installation);
  if (status === "failed") {
    registry.claimCodingTask("fixture-worker", 25, 1_000);
    task = store.transitionCodingTask({
      taskId: task.taskId,
      expectedRevision: task.revision,
      expectedStatus: "queued",
      nextStatus: "failed",
      updatedAt: 30,
      eventType: "execution.failed",
      detail: {},
      patch: {
        runtimeSessionId: "runtime-session",
        parentRuntimeRunId: "runtime-parent",
        childRuntimeRunIds: ["runtime-child"],
        errorText: "provider detail",
        completedAt: 30,
      },
    });
    store.recordCodingTaskRun({
      taskId: task.taskId,
      runtimeRunId: "runtime-parent",
      runtimeSessionId: "runtime-session",
      role: "parent",
      status: "failed",
      receipt: { resultDigest: "sha256:result" },
      createdAt: 25,
      updatedAt: 30,
    });
    store.recordCodingTaskRun({
      taskId: task.taskId,
      runtimeRunId: "runtime-child",
      runtimeSessionId: "runtime-session",
      role: "child",
      status: "failed",
      receipt: { merge: { status: "not_run" } },
      createdAt: 25,
      updatedAt: 30,
    });
    registry.completeCodingTaskSchedule(task.taskId, "failed", 30);
    const notification = store.ensureCodingTaskNotification(task.taskId, 30);
    store.transitionCodingTaskNotification({
      taskId: task.taskId,
      expectedRevision: notification.revision,
      expectedState: "pending",
      nextState: "delivered",
      targetKind: "direct",
      attemptCount: 1,
      providerReceipt: "notification-receipt",
      lastError: "",
      updatedAt: 31,
    });
    registry.ensureCodingNotificationSchedule({
      taskId: task.taskId,
      installationId: installation.installationId,
      availableAt: 30,
    });
    registry.claimCodingNotification("fixture-notification", 30, 1_000);
    registry.completeCodingNotification(task.taskId, "completed", 31);
  }
  workspaces.close();
  registry.close();
  return {
    dataDir,
    codeRoot,
    installationId: installation.installationId,
    taskId: task.taskId,
    taskRevision: task.revision,
    attemptId: `${task.taskId}:attempt:1`,
    attemptRevision: 1,
  };
}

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

test("config set carries the global agent call limits", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-call-limits-"));
  roots.push(dataDir);
  expect((await runCli(["--data-dir", dataDir, "init", "--json"])).code).toBe(0);
  const shown = await runCli(["--data-dir", dataDir, "config", "show", "--json"]);
  expect(JSON.parse(shown.stdout).agentCallLimits).toEqual({ maxChildrenPerTask: 12, maxDepth: 4 });
  const set = await runCli(["--data-dir", dataDir, "config", "set", "--agent-call-max-children", "10", "--agent-call-max-depth", "3", "--json"]);
  expect(set.code).toBe(0);
  expect(JSON.parse(set.stdout).agentCallLimits).toEqual({ maxChildrenPerTask: 10, maxDepth: 3 });
  const partial = await runCli(["--data-dir", dataDir, "config", "set", "--agent-call-max-depth", "1", "--json"]);
  expect(JSON.parse(partial.stdout).agentCallLimits).toEqual({ maxChildrenPerTask: 10, maxDepth: 1 });
  expect((await runCli(["--data-dir", dataDir, "config", "set", "--agent-call-max-children", "13", "--json"])).code).not.toBe(0);
  expect((await runCli(["--data-dir", dataDir, "config", "set", "--agent-call-max-depth", "x", "--json"])).code).not.toBe(0);
  expect(JSON.parse((await runCli(["--data-dir", dataDir, "config", "show", "--json"])).stdout).agentCallLimits).toEqual({ maxChildrenPerTask: 10, maxDepth: 1 });
});

test("R7: `isolation` and `channel users` replace the personal channel-access, local-execution, channel-users and task-mode commands", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-isolation-"));
  roots.push(dataDir);
  expect((await runCli(["--data-dir", dataDir, "init", "--json"])).code).toBe(0);
  const show = await runCli(["--data-dir", dataDir, "isolation", "show", "--json"]);
  expect(JSON.parse(show.stdout)).toMatchObject({ mode: "shared_host", localExecution: "allowed", gates: null, restartRequired: false });
  const set = await runCli(["--data-dir", dataDir, "isolation", "set", "--mode", "dedicated_executors", "--local-execution", "disabled", "--json"]);
  expect(JSON.parse(set.stdout)).toMatchObject({ mode: "dedicated_executors", localExecution: "disabled", restartRequired: true });
  expect((await runCli(["--data-dir", dataDir, "isolation", "set", "--mode", "everyone", "--json"])).code).not.toBe(0);
  const registry = Registry.open(resolvePaths(dataDir).registryDb);
  const id = (await registry.accounts().register({ username: "cli-user", password: "Account-password-123" })).user.userId;
  registry.close();
  expect(JSON.parse((await runCli(["--data-dir", dataDir, "channel", "users", "list", "--json"])).stdout).users).toMatchObject([{ userId: id, taskPermission: "enabled" }]);
  expect(JSON.parse((await runCli(["--data-dir", dataDir, "channel", "users", "disable", id, "--json"])).stdout).users).toMatchObject([{ userId: id, taskPermission: "disabled" }]);
  expect(JSON.parse((await runCli(["--data-dir", dataDir, "channel", "users", "enable", id, "--json"])).stdout).users).toMatchObject([{ userId: id, taskPermission: "enabled" }]);
  expect((await runCli(["--data-dir", dataDir, "channel", "users", "enable", "--json"])).code).not.toBe(0);
  for (const old of ["channel-access", "channel-users", "local-execution", "task-mode"]) {
    expect((await runCli(["--data-dir", dataDir, "personal", old, "show"])).code).not.toBe(0);
  }
});

test("config set controls DingTalk auto-provisioning and its per-corp cap", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-auto-prov-"));
  roots.push(dataDir);
  expect((await runCli(["--data-dir", dataDir, "init", "--json"])).code).toBe(0);
  expect(JSON.parse((await runCli(["--data-dir", dataDir, "config", "show", "--json"])).stdout).dingtalkAutoProvision).toEqual({ enabled: true, maxAccountsPerCorp: null });
  const capped = await runCli(["--data-dir", dataDir, "config", "set", "--dingtalk-auto-provision", "on", "--max-auto-accounts-per-corp", "20", "--json"]);
  expect(capped.code).toBe(0);
  expect(JSON.parse(capped.stdout).dingtalkAutoProvision).toEqual({ enabled: true, maxAccountsPerCorp: 20 });
  const off = await runCli(["--data-dir", dataDir, "config", "set", "--dingtalk-auto-provision", "off", "--json"]);
  expect(JSON.parse(off.stdout).dingtalkAutoProvision).toEqual({ enabled: false, maxAccountsPerCorp: 20 });
  const none = await runCli(["--data-dir", dataDir, "config", "set", "--max-auto-accounts-per-corp", "none", "--json"]);
  expect(JSON.parse(none.stdout).dingtalkAutoProvision).toEqual({ enabled: false, maxAccountsPerCorp: null });
  for (const bad of [["--dingtalk-auto-provision", "maybe"], ["--max-auto-accounts-per-corp", "0"], ["--max-auto-accounts-per-corp", "x"], ["--max-auto-accounts-per-corp", "1.5"]]) {
    expect((await runCli(["--data-dir", dataDir, "config", "set", ...bad, "--json"])).code).not.toBe(0);
  }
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
    knowloomKbs: [],
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
  });
});

test("binds multiple KnowLoom KBs from a comma-separated CLI flag", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-kbs-"));
  roots.push(dataDir);
  const created = await runCli([
    "--data-dir",
    dataDir,
    "agent",
    "add",
    "--name",
    "Guru",
    "--model",
    "fixture:model",
    "--knowloom-kb",
    "kb_cuda,kb_semi",
    "--json",
  ]);
  expect(created.code).toBe(0);
  expect(JSON.parse(created.stdout).knowloomKbs).toEqual(["kb_cuda", "kb_semi"]);
  const agentId = JSON.parse(created.stdout).agentId as string;
  const updated = await runCli([
    "--data-dir",
    dataDir,
    "agent",
    "update",
    "--agent",
    agentId,
    "--expected-revision",
    "1",
    "--knowloom-kb",
    "none",
    "--json",
  ]);
  expect(updated.code).toBe(0);
  expect(JSON.parse(updated.stdout).knowloomKbs).toEqual([]);
});

test("creates an Agent with built-in behavior when instructions are omitted", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-agent-defaults-"));
  roots.push(dataDir);
  const result = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Natural Helper",
    "--model", "fixture:model",
    "--json",
  ]);

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    displayName: "Natural Helper",
    instructions: expect.stringContaining("直接、自然地回答用户的问题"),
  });
});

test("creates and revision-updates an Agent with limits", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-agent-config-"));
  roots.push(dataDir);
  const createdResult = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Builder",
    "--model", "fixture:model",
    "--instructions", "Build safely.",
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
    "--max-concurrent-tasks", "4",
    "--max-child-agents", "unbounded",
    "--max-task-runtime-seconds", "1200",
    "--max-child-runtime-seconds", "300",
    "--max-tool-calls", "500",
    // Confirm-tier since the Agent-config assistant slice: an unbounded child limit.
    "--ack", "limits.maxChildAgentsPerTask",
    "--json",
  ]);

  expect(updatedResult.code).toBe(0);
  expect(JSON.parse(updatedResult.stdout)).toMatchObject({
    agentId: created.agentId,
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

test("the removed --capabilities and --coding-execution-mode options are refused on add and update", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-agent-mode-"));
  roots.push(dataDir);
  const refused = "该参数已移除：Agent 不再区分能力包";
  for (const removed of [["--capabilities", "coding"], ["--coding-execution-mode", "foreground"]]) {
    const added = await runCli(["--data-dir", dataDir, "agent", "add", "--name", "Builder", "--model", "fixture:model", ...removed, "--json"]);
    expect(added.code).toBe(2);
    expect(added.stderr).toContain(refused);
  }
  const createdResult = await runCli(["--data-dir", dataDir, "agent", "add", "--name", "Builder", "--model", "fixture:model", "--json"]);
  expect(createdResult.code).toBe(0);
  const created = JSON.parse(createdResult.stdout) as Record<string, unknown> & { agentId: string; revision: number };
  expect("capabilityPacks" in created).toBe(false);
  expect("codingExecutionMode" in created).toBe(false);
  for (const removed of [["--capabilities", "assistant"], ["--coding-execution-mode", "background"]]) {
    const updated = await runCli(["--data-dir", dataDir, "agent", "update", "--agent", created.agentId,
      "--expected-revision", String(created.revision), ...removed, "--json"]);
    expect(updated.code).toBe(2);
    expect(updated.stderr).toContain(refused);
  }
  const shown = JSON.parse((await runCli(["--data-dir", dataDir, "agent", "show", "--agent", created.agentId, "--json"])).stdout);
  expect(shown.revision).toBe(created.revision);
});

test("sets and clears Agent thinking effort through the CLI", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-agent-thinking-"));
  roots.push(dataDir);
  const created = await runCli(["--data-dir", dataDir, "agent", "add", "--name", "Thinker", "--model", "fixture:model", "--thinking-effort", "high", "--json"]);
  expect(created.code).toBe(0);
  const agent = JSON.parse(created.stdout) as { agentId: string; revision: number; thinkingEffort: string | null };
  expect(agent.thinkingEffort).toBe("high");
  const changed = await runCli(["--data-dir", dataDir, "agent", "update", "--agent", agent.agentId,
    "--expected-revision", String(agent.revision), "--thinking-effort", "ultra", "--ack", "thinkingEffort", "--json"]);
  expect(changed.code).toBe(0);
  expect(JSON.parse(changed.stdout).thinkingEffort).toBe("ultra");
  const cleared = await runCli(["--data-dir", dataDir, "agent", "update", "--agent", agent.agentId,
    "--expected-revision", String(agent.revision + 1), "--thinking-effort", "default", "--json"]);
  expect(cleared.code).toBe(0);
  expect(JSON.parse(cleared.stdout).thinkingEffort).toBeNull();
  const invalid = await runCli(["--data-dir", dataDir, "agent", "update", "--agent", agent.agentId,
    "--expected-revision", String(agent.revision + 2), "--thinking-effort", "extreme"]);
  expect(invalid.code).toBe(2);
  expect(invalid.stderr).toContain("--thinking-effort");
});

test("configures and validates per-Agent path disclosure", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-agent-disclosure-"));
  roots.push(dataDir);
  const createdResult = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Open Books",
    "--model", "fixture:model",
    "--disclose-knowledge-sources", "true",
    "--disclose-code-paths", "true",
    "--json",
  ]);
  expect(createdResult.code).toBe(0);
  const created = JSON.parse(createdResult.stdout) as {
    agentId: string;
    revision: number;
  };
  expect(JSON.parse(createdResult.stdout)).toMatchObject({
    discloseKnowledgeSources: true,
    discloseCodePaths: true,
  });

  const closedResult = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Closed Books",
    "--model", "fixture:model",
    "--json",
  ]);
  expect(closedResult.code).toBe(0);
  expect(JSON.parse(closedResult.stdout)).toMatchObject({
    discloseKnowledgeSources: false,
    discloseCodePaths: false,
  });

  const invalid = await runCli([
    "--data-dir", dataDir,
    "agent", "update",
    "--agent", created.agentId,
    "--expected-revision", String(created.revision),
    "--disclose-code-paths", "yes",
    "--json",
  ]);
  expect(invalid.code).toBe(2);
  expect(invalid.stderr).toContain("--disclose-code-paths must be true or false");

  // Omitting a toggle preserves it; naming one turns it off.
  const partial = await runCli([
    "--data-dir", dataDir,
    "agent", "update",
    "--agent", created.agentId,
    "--expected-revision", String(created.revision),
    "--disclose-code-paths", "false",
    "--json",
  ]);
  expect(partial.code).toBe(0);
  expect(JSON.parse(partial.stdout)).toMatchObject({
    discloseKnowledgeSources: true,
    discloseCodePaths: false,
    revision: created.revision + 1,
  });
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
    "--name", "Renamed DingTalk",
    "--client-id", "configure-app-updated",
    "--robot-code", "configure-robot-updated",
    "--streaming-card-template-id", "template-v1",
    "--coding-card-template-id", "coding-template-v1",
    "--streaming-card-content-key", "content",
    "--reaction-emoji", "👀",
    "--expected-revision", String(connection.revision),
    "--json",
  ]);
  const configured = JSON.parse(configuredResult.stdout) as Record<string, unknown>;
  expect(configuredResult.code).toBe(0);
  expect(configured).toMatchObject({
    defaultAgentId: null,
    displayName: "Renamed DingTalk",
    clientId: "configure-app-updated",
    robotCode: "configure-robot-updated",
    streamingCardTemplateId: "template-v1",
    codingCardTemplateId: "coding-template-v1",
    streamingCardContentKey: "content",
    reactionEmoji: "👀",
    revision: 2,
  });
  expect(configuredResult.stdout).not.toContain("configuration-secret");

  const boundResult = await runCli([
    "--data-dir", dataDir,
    "channel", "default-agent",
    "--connection", connection.connectionId,
    "--agent", agent.agentId,
    "--expected-revision", "2",
    "--json",
  ]);
  const bound = JSON.parse(boundResult.stdout) as Record<string, unknown>;
  expect(boundResult.code).toBe(0);
  expect(bound).toMatchObject({
    defaultAgentId: agent.agentId,
    streamingCardTemplateId: "template-v1",
    codingCardTemplateId: "coding-template-v1",
    revision: 3,
  });

  const stale = await runCli([
    "--data-dir", dataDir,
    "channel", "default-agent",
    "--connection", connection.connectionId,
    "--agent", agent.agentId,
    "--expected-revision", String(connection.revision),
  ]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("revision conflict");

  const unknownAgent = await runCli([
    "--data-dir", dataDir,
    "channel", "default-agent",
    "--connection", connection.connectionId,
    "--agent", "00000000-0000-4000-8000-000000000099",
    "--expected-revision", "3",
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

test("configures dream schedules and reads the dream journal from the CLI", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-dream-"));
  roots.push(dataDir);
  const registry = Registry.open(resolvePaths(dataDir).registryDb);
  registry.createConnection({
    connectionId: "dream-c",
    displayName: "D",
    clientId: "dream-app",
    robotCode: "dream-robot",
    secretRef: "dingtalk/dream-c",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "dream-c",
    conversationId: "dream-group",
    conversationKind: "group",
    displayName: "Dream Group",
    seenAt: 1,
  });
  registry.close();

  const invalidAgent = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Dreamer",
    "--model", "fixture:model",
    "--instructions", "Answer.",
    "--dream-time", "25:99",
    "--json",
  ]);
  expect(invalidAgent.code).not.toBe(0);
  expect(invalidAgent.stderr).toContain("--dream-time");

  const agentResult = await runCli([
    "--data-dir", dataDir,
    "agent", "add",
    "--name", "Dreamer",
    "--model", "fixture:model",
    "--instructions", "Answer.",
    "--dream-time", "03:30",
    "--json",
  ]);
  expect(agentResult.code).toBe(0);
  const agent = JSON.parse(agentResult.stdout) as {
    agentId: string;
    revision: number;
    dreamTime: string | null;
  };
  expect(agent.dreamTime).toBe("03:30");

  const cleared = await runCli([
    "--data-dir", dataDir,
    "agent", "update",
    "--agent", agent.agentId,
    "--expected-revision", String(agent.revision),
    "--dream-time", "none",
    "--json",
  ]);
  expect(JSON.parse(cleared.stdout).dreamTime).toBeNull();

  const boundResult = await runCli([
    "--data-dir", dataDir,
    "conversation", "bind",
    "--connection", "dream-c",
    "--conversation", "dream-group",
    "--agent", agent.agentId,
    "--dream-time", "none",
    "--json",
  ]);
  expect(boundResult.code).toBe(0);
  const bound = JSON.parse(boundResult.stdout) as {
    installationId: string;
    workspaceId: string;
    revision: number;
    dreamTimeOverride: string | null;
  };
  expect(bound.dreamTimeOverride).toBe("none");

  const rebound = await runCli([
    "--data-dir", dataDir,
    "installation", "rebind",
    "--installation", bound.installationId,
    "--agent", agent.agentId,
    "--expected-revision", String(bound.revision),
    "--dream-time", "07:15",
    "--json",
  ]);
  expect(JSON.parse(rebound.stdout).dreamTimeOverride).toBe("07:15");
  const reboundRevision = JSON.parse(rebound.stdout).revision as number;

  const inherited = await runCli([
    "--data-dir", dataDir,
    "installation", "rebind",
    "--installation", bound.installationId,
    "--agent", agent.agentId,
    "--expected-revision", String(reboundRevision),
    "--dream-time", "inherit",
    "--json",
  ]);
  expect(JSON.parse(inherited.stdout).dreamTimeOverride).toBeNull();

  const workspaces = new WorkspaceManager(resolvePaths(dataDir).workspacesDir);
  workspaces.open({
    workspaceId: bound.workspaceId,
    installationId: bound.installationId,
  }).recordDreamOutcome({
    journal: {
      dreamDay: "2026-09-01",
      status: "completed",
      rangeStartAt: 1,
      rangeEndAt: 9,
      messageCount: 4,
      chunkCount: 1,
      summary: "沉淀了部署要点",
      entryCount: 2,
      runtimeRunIds: ["run-dream"],
      errorText: "",
    },
    cursor: { recordedAt: 9, messageId: "msg-9" },
    now: 10,
  });
  workspaces.close();

  const journalResult = await runCli([
    "--data-dir", dataDir,
    "dream", "journal",
    "--installation", bound.installationId,
    "--json",
  ]);
  expect(journalResult.code).toBe(0);
  expect(JSON.parse(journalResult.stdout)).toMatchObject({
    installationId: bound.installationId,
    dreamState: { lastDreamDay: "2026-09-01" },
    journal: [{ dreamDay: "2026-09-01", status: "completed", entryCount: 2 }],
  });

  const rebuild = await runCli(["--data-dir", dataDir, "dream", "journal", "rebuild", "--installation", bound.installationId, "--json"]);
  expect(rebuild.code).toBe(0);
  expect(JSON.parse(rebuild.stdout)).toEqual(JSON.parse(journalResult.stdout));

  const missingInstallation = await runCli([
    "--data-dir", dataDir,
    "dream", "journal",
    "--json",
  ]);
  expect(missingInstallation.code).not.toBe(0);
});

test("manages a retained installation lifecycle and rejects the removed repository options", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-installation-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-cli-code-"));
  roots.push(dataDir, codeRoot);
  const registry = Registry.open(resolvePaths(dataDir).registryDb);
  const first = registry.createAgent({
    displayName: "First",
    instructions: "Build.",
    modelId: "fixture:model",
  });
  const second = registry.createAgent({
    displayName: "Second",
    instructions: "Answer.",
    modelId: "fixture:model",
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

  const bindResult = await runCli([
    "--data-dir", dataDir,
    "group", "bind",
    "--connection", "installation-c",
    "--conversation", "group-1",
    "--agent", first.agentId,
    "--revision-policy", "pinned",
    "--agent-revision", String(first.revision),
    "--json",
  ]);
  expect(bindResult.code).toBe(0);
  const bound = JSON.parse(bindResult.stdout) as {
    installationId: string;
    workspaceId: string;
    revision: number;
  };

  const oldMemory = new WorkspaceManager(resolvePaths(dataDir).workspacesDir);
  const oldStore = oldMemory.open({ workspaceId: bound.workspaceId, installationId: bound.installationId });
  const oldDatabase = oldStore.paths.database;
  const retainedMarker = join(oldStore.paths.root, "preserved-memory.txt");
  writeFileSync(retainedMarker, "memory from the first Agent");
  oldMemory.close();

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
    "--expected-revision", String(resumed.revision),
    "--json",
  ]);
  expect(rebindResult.code).toBe(0);
  const rebound = JSON.parse(rebindResult.stdout) as { revision: number; workspaceId: string };
  expect(rebound.workspaceId).not.toBe(bound.workspaceId);
  expect(rebound.workspaceId).toMatch(/^[0-9a-f-]{36}$/u);
  expect(existsSync(oldDatabase)).toBe(true);
  expect(readFileSync(retainedMarker, "utf8")).toBe("memory from the first Agent");
  expect(existsSync(join(resolvePaths(dataDir).workspacesDir, rebound.workspaceId, "preserved-memory.txt"))).toBe(false);
  expect(JSON.parse(rebindResult.stdout)).toMatchObject({
    agentId: second.agentId,
    agentRevisionPolicy: "follow_latest",
  });

  for (const removed of [["--coding-workspace", "00000000-0000-4000-8000-000000000001"], ["--repositories", "[]"], ["--clear-coding-workspace"]]) {
    const refused = await runCli([
      "--data-dir", dataDir,
      "installation", "rebind",
      "--installation", bound.installationId,
      "--agent", second.agentId,
      ...removed,
      "--expected-revision", String(rebound.revision),
    ]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("该参数已移除：仓库由 Agent 在工作目录里自行管理");
  }
  const refusedBind = await runCli([
    "--data-dir", dataDir,
    "conversation", "bind",
    "--connection", "installation-c",
    "--conversation", "group-1",
    "--agent", first.agentId,
    "--coding-workspace", "00000000-0000-4000-8000-000000000001",
  ]);
  expect(refusedBind.code).not.toBe(0);
  expect(refusedBind.stderr).toContain("该参数已移除：仓库由 Agent 在工作目录里自行管理");
  const retiredGroup = await runCli(["--data-dir", dataDir, "coding-workspace", "list"]);
  expect(retiredGroup.code).not.toBe(0);

  const unbindResult = await runCli([
    "--data-dir", dataDir,
    "installation", "unbind",
    "--installation", bound.installationId,
    "--expected-revision", String(rebound.revision),
    "--json",
  ]);
  expect(unbindResult.code).toBe(0);
  expect(JSON.parse(unbindResult.stdout)).toMatchObject({
    workspaceId: rebound.workspaceId,
    state: "unbound_retained",
  });
});

test("lists task aggregates without leaking task content and scopes installation lists", async () => {
  const value = codingTaskCliFixture();

  const aggregate = await runCli([
    "--data-dir", value.dataDir,
    "task", "list",
    "--json",
  ]);
  expect(aggregate.code).toBe(0);
  expect(JSON.parse(aggregate.stdout)).toEqual({
    total: 1,
    states: { queued: 1 },
  });
  expect(aggregate.stdout).not.toContain("请修复构建");
  expect(aggregate.stdout).not.toContain("staff-task-user");
  expect(aggregate.stdout).not.toContain(value.codeRoot);

  const scoped = await runCli([
    "--data-dir", value.dataDir,
    "task", "list",
    "--installation", value.installationId,
    "--state", "queued",
    "--json",
  ]);
  expect(scoped.code).toBe(0);
  expect(JSON.parse(scoped.stdout)).toMatchObject({
    installationId: value.installationId,
    tasks: [{
      taskId: value.taskId,
      status: "queued",
      revision: value.taskRevision,
      integrationState: "pending",
    }],
  });
  expect(scoped.stdout).not.toContain("请修复构建");
  expect(scoped.stdout).not.toContain("staff-task-user");
  expect(scoped.stdout).not.toContain(value.codeRoot);
});

test("verifies coding projections by rebuilding an isolated shadow workspace", async () => {
  const value = codingTaskCliFixture();

  const result = await runCli([
    "--data-dir", value.dataDir,
    "coding", "projection", "verify",
    "--installation", value.installationId,
    "--json",
  ]);

  expect(result.code).toBe(0);
  const report = JSON.parse(result.stdout) as {
    schemaVersion: string;
    installationId: string;
    livePosition: number;
    shadowPosition: number;
    liveDigest: string;
    shadowDigest: string;
    matches: boolean;
  };
  expect(report).toMatchObject({
    schemaVersion: "voxloom.coding-projection-verification.v1",
    installationId: value.installationId,
    livePosition: 0,
    shadowPosition: 0,
    matches: true,
  });
  expect(report.liveDigest).toBe(report.shadowDigest);
  expect(result.stdout).not.toContain(value.codeRoot);
});

test("shows one task with attribution, Runtime receipts, events, and notification", async () => {
  const value = codingTaskCliFixture("failed");
  const result = await runCli([
    "--data-dir", value.dataDir,
    "task", "show",
    "--task", value.taskId,
    "--json",
  ]);

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    task: {
      taskId: value.taskId,
      installationId: value.installationId,
      actorId: "staff-task-user",
      actorDisplayName: "Task User",
      request: "请修复构建并运行测试",
      status: "failed",
      integrationState: "pending",
    },
    runs: [
      { runtimeRunId: "runtime-parent", role: "parent" },
      { runtimeRunId: "runtime-child", role: "child" },
    ],
    notification: {
      state: "delivered",
      targetKind: "direct",
      providerReceipt: "notification-receipt",
    },
  });
  expect(JSON.parse(result.stdout).events).toHaveLength(2);
  expect(result.stdout).not.toContain(value.codeRoot);
});

test("cancels with revision checks and retries only a failed task as a new attempt", async () => {
  const cancellable = codingTaskCliFixture();
  const staleCancel = await runCli([
    "--data-dir", cancellable.dataDir,
    "task", "cancel",
    "--task", cancellable.taskId,
    "--expected-revision", String(cancellable.taskRevision + 1),
    "--attempt", cancellable.attemptId,
    "--expected-attempt-revision", String(cancellable.attemptRevision),
  ]);
  expect(staleCancel.code).toBe(2);
  expect(staleCancel.stderr).toContain("revision conflict");

  const cancelled = await runCli([
    "--data-dir", cancellable.dataDir,
    "task", "cancel",
    "--task", cancellable.taskId,
    "--expected-revision", String(cancellable.taskRevision),
    "--attempt", cancellable.attemptId,
    "--expected-attempt-revision", String(cancellable.attemptRevision),
    "--json",
  ]);
  expect(cancelled.code).toBe(0);
  expect(JSON.parse(cancelled.stdout)).toMatchObject({ status: "cancelled" });

  const retryable = codingTaskCliFixture("failed");
  const retried = await runCli([
    "--data-dir", retryable.dataDir,
    "task", "retry",
    "--task", retryable.taskId,
    "--expected-revision", String(retryable.taskRevision),
    "--attempt", retryable.attemptId,
    "--expected-attempt-revision", String(retryable.attemptRevision),
    "--json",
  ]);
  expect(retried.code).toBe(0);
  expect(JSON.parse(retried.stdout)).toMatchObject({
    taskId: retryable.taskId,
    status: "queued",
    revision: retryable.taskRevision + 1,
    attemptId: `${retryable.taskId}:attempt:2`,
    attemptNumber: 2,
    continuesAttemptId: retryable.attemptId,
    resultText: "",
    errorText: "",
    parentRuntimeRunId: "",
    childRuntimeRunIds: [],
  });

  const registry = Registry.open(resolvePaths(retryable.dataDir).registryDb);
  const workspaces = new WorkspaceManager(
    resolvePaths(retryable.dataDir).workspacesDir,
  );
  try {
    expect(registry.getCodingTaskSchedule(retryable.taskId)).toMatchObject({
      status: "queued",
    });
    expect(registry.getCodingNotificationSchedule(retryable.taskId)).toMatchObject({
      status: "pending",
    });
    expect(
      workspaces
        .open(registry.getInstallation(retryable.installationId)!)
        .getCodingTaskNotification(retryable.taskId),
    ).toMatchObject({ state: "pending", targetKind: "direct" });
  } finally {
    workspaces.close();
    registry.close();
  }
});

test("retries one dead-letter task delivery through an auditable recovery event", async () => {
  const value = codingTaskCliFixture();
  const paths = resolvePaths(value.dataDir);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const installation = registry.getInstallation(value.installationId)!;
  const store = workspaces.open(installation);
  const deliveryId = `${value.attemptId}:delivery:acceptance`;
  const projectedDelivery = store.getCodingTaskDelivery(deliveryId)!;
  const logicalTask = store.getLogicalCodingTask(value.taskId)!;
  store.domainEvents().appendCommand({
    commandId: "fixture-acceptance-request",
    correlationId: value.taskId,
    appends: [{
      aggregateType: "coding_delivery",
      aggregateId: deliveryId,
      expectedSequence: 0,
      events: [{
        eventId: "fixture-acceptance-request:event",
        eventType: "AcceptanceDeliveryRequested",
        eventSchemaVersion: 1,
        occurredAt: 20,
        actor: { kind: "operator", id: "fixture" },
        causationEventId: null,
        payload: {
          delivery: {
            deliveryId,
            attemptId: value.attemptId,
            resultId: null,
            terminalStatus: null,
            stage: "acceptance",
            channel: "dingtalk",
            targetConversationId: logicalTask.conversationId,
            sourceTransportMessageId: "task-message",
            providerIdempotencyKey: deliveryId,
            presentation: {
              kind: "text",
              format: "text",
              text: projectedDelivery.content,
            },
            contentDigest: projectedDelivery.contentDigest,
            createdAt: projectedDelivery.createdAt,
          },
        },
      }],
    }],
    result: { deliveryId },
  });
  store.projectionRunner().catchUp(codingEventProjector);
  new CodingTaskOutboxReconciler({ registry, workspaces })
    .reconcileInstallation(installation, 35);
  await new CodingDeliveryCommandService({
    registry,
    workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "", updatedAt: 40 }),
      capabilities: () => ({
        reaction: false,
        streamingMessage: true,
        directSend: true,
        nativeReply: false,
        finalizedResultCard: true,
        feedbackActions: true,
        templateRevision: "template-1",
        templateDigest: "sha256:template",
      }),
      sendFinalized: async () => {
        throw new ChannelSendError("permanent", "fixture permanent failure");
      },
    },
    workerId: "delivery-fixture",
    leaseMs: 1_000,
    maxAttempts: 1,
  }).deliverNow(deliveryId, 40);
  const deadLetter = store.getCodingTaskDelivery(deliveryId)!;
  expect(deadLetter.state).toBe("dead_letter");
  workspaces.close();
  registry.close();

  const recovered = await runCli([
    "--data-dir", value.dataDir,
    "task", "retry-delivery",
    "--task", value.taskId,
    "--attempt", value.attemptId,
    "--stage", "acceptance",
    "--expected-delivery-revision", String(deadLetter.revision),
    "--json",
  ]);
  expect(recovered.code).toBe(0);
  expect(JSON.parse(recovered.stdout)).toMatchObject({
    deliveryId,
    state: "pending",
    attemptCount: 0,
  });

  const reopenedRegistry = Registry.open(paths.registryDb);
  expect(reopenedRegistry.getCodingDeliverySchedule(deliveryId)).toMatchObject({
    status: "pending",
    attemptCount: 1,
  });
  reopenedRegistry.close();
});

test("repairs one historical task public summary through an explicit revision check", async () => {
  const repairable = codingTaskCliFixture("failed");
  const repaired = await runCli([
    "--data-dir", repairable.dataDir,
    "task", "repair-summary",
    "--task", repairable.taskId,
    "--expected-revision", String(repairable.taskRevision),
    "--summary", "已确认：UI 与 CLI 的环境变量解析不一致。",
    "--json",
  ]);

  expect(repaired.code).toBe(0);
  expect(JSON.parse(repaired.stdout)).toMatchObject({
    taskId: repairable.taskId,
    status: "failed",
    revision: repairable.taskRevision + 1,
    publicProjection: {
      summary: "已确认：UI 与 CLI 的环境变量解析不一致。",
    },
  });
});

// This exercises multiple complete Runtime runs, including durable recovery.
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
  expect(report.agentCapabilityDefaults).toBe("passed");
  expect(report.runtimeAuthorityIsolation).toBe("passed");
  expect(report.codingForegroundResponsiveness).toBe("passed");
  expect(report.codingTaskIsolation).toBe("passed");
  expect(report.codingLeaseRecovery).toBe("passed");
  expect(report.codingNotificationRecovery).toBe("passed");
  expect(report.codingForegroundRecovery).toBe("passed");
  expect(report.codingProtocolCompatibility).toBe("passed");
  expect(report.codingTaskDiagnostics).toMatchObject({
    registrySchemaVersion: REGISTRY_SCHEMA_VERSION,
    workspaceSchemaVersions: [],
    schedulesWithoutTasks: { count: 0, ids: [] },
    tasksWithoutSchedules: { count: 0, ids: [] },
    effectsWithoutSchedules: { count: 0, ids: [] },
    schedulesWithoutEffects: { count: 0, ids: [] },
    blockedAfterAcceptance: { count: 0, ids: [] },
    strandedAttempts: { count: 0, ids: [] },
    authorityMismatches: { count: 0, ids: [] },
    missingResults: { count: 0, ids: [] },
    pendingOutboxIntents: { count: 0, ids: [] },
    deadLetterDeliveries: { count: 0, ids: [] },
  });
  expect(report.rebindTaskContinuity).toBe("passed");
  expect(report.restartSeededDurableRunRecovery).toBe("not_run");
  expect(report.runtimeMode).toBe("in_process");
  expect(report).not.toHaveProperty("sidecarProcessesStarted");
  expect(report.voxloomSourceRevision).toBe("development");
  expect(report.voxloomSourceDirty).toBe(true);
  expect(report.configuredRuntimeModel).toBe("not_configured");
}, 30_000);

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
    expect(JSON.parse(resumed.stdout).restartSeededDurableRunRecovery).toBe(
      "passed",
    );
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
  let port = 0;
  try {
    expect(host.readiness.storage).toBe("ready");
    expect(host.readiness.runtime).toBe("ready");
    const grantsPath = join(dataDir, "knowledge-scope-grants.sqlite3");
    expect(existsSync(grantsPath)).toBe(true);
    expect(statSync(grantsPath).mode & 0o077).toBe(0);
    const db = new Database(grantsPath, { readonly: true });
    try {
      port = (db.query("SELECT port FROM scope_listener WHERE singleton=1").get() as { port: number }).port;
    } finally { db.close(); }
    const response = await fetch(`http://127.0.0.1:${port}/mcp/`);
    expect(response.ok).toBe(false);
  } finally { await host.close(); }
  // The app owns the shared listener; shutdown must release it even though
  // both the embedded executor and external executor may hold the coordinator.
  const reused = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("closed") });
  try { expect(reused.port).toBe(port); } finally { await reused.stop(true); }
});

test("Aerie executor readiness fails closed for coding Agents and supports Runtime rollback", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-aerie-readiness-"));
  roots.push(dataDir);
  const missingPaths = resolvePaths(dataDir, {
    VOXLOOM_CODING_EXECUTOR: "aerie",
    VOXLOOM_AERIE_BINARY: join(dataDir, "missing-aerie"),
  });
  const registry = Registry.open(missingPaths.registryDb);
  registry.createAgent({
    displayName: "Coding Agent",
    instructions: "Code.",
    modelId: "fixture:model",
  });
  registry.close();
  await expect(AppHost.start(missingPaths)).rejects.toThrow("Aerie coding executor");

  const executable = join(dataDir, "aerie-fixture");
  writeFileSync(executable, `#!/bin/sh
if [ "$1" = "version" ]; then
  printf '%s\\n' '{"schema_version":"aerie.cli.output.v1","ok":true,"type":"version.result","data":{"cli":"0.1.8","runtime_contract":"flyclaw.coding.v3","machine_contract":"aerie.machine.v1","linked_resend_contract":"aerie.linked-resend.v1","coding_result_contract_digest":"${AERIE_CODING_RESULT_V1_DIGEST}","runtime_build_id":"fixture-runtime-build","coding_pack_digest":"sha256:${"a".repeat(64)}","runtime_transport":"in-process"}}'
elif [ "$1" = "config" ]; then
  printf '%s\\n' '{"schema_version":"aerie.cli.output.v1","ok":true,"type":"config.show","data":{"config":{},"models":[{"model_id":"fixture:model"}],"skill_roots":[]}}'
elif [ "$1" = "--check-in-process-runtime" ]; then
  printf '%s\\n' '{"ok":true,"result":{"transport":"in-process","activation_id":"sha256:${"b".repeat(64)}","runtime_build_id":"fixture-runtime-build","runtime_version":"0.0.1","agent_pack_id":"aerie.coding","agent_pack_digest":"sha256:${"a".repeat(64)}","coding_contract":"flyclaw.coding.v3","pid":42,"data_identity":"${"c".repeat(64)}"}}'
else
  exit 64
fi
`);
  chmodSync(executable, 0o755);
  const aerieHost = await AppHost.start(resolvePaths(dataDir, {
    VOXLOOM_CODING_EXECUTOR: "aerie",
    VOXLOOM_AERIE_BINARY: executable,
  }));
  expect(aerieHost.readiness.codingExecutor).toMatchObject({
    kind: "aerie",
    status: "ready",
  });
  expect(aerieHost.readiness.codingExecutor.identity).toMatch(/^sha256:[0-9a-f]{64}$/);
  await aerieHost.close();

  const runtimeHost = await AppHost.start(resolvePaths(dataDir, {
    VOXLOOM_CODING_EXECUTOR: "runtime",
  }));
  expect(runtimeHost.readiness.codingExecutor).toEqual({
    kind: "runtime",
    status: "ready",
    identity: "runtime",
  });
  await runtimeHost.close();
});

test("a remote-only installation does not make the Aerie executor mandatory", async () => {
  // The mirror of the test above, and the only thing that observes src/app.ts's
  // own codingConfigured site rather than the shared leaf it calls. Reverting
  // that site to the pre-fix inline scan -- some(agent => agent.enabled &&
  // agent.capabilityPacks.includes("coding")) -- makes a kind:"qca" Agent count
  // as needing an executor on this machine, so aerieRequired becomes true, the
  // strict probe runs against a binary that is not there, and AppHost.start
  // throws. That is the crash loop that restarted the local serve 24 times on
  // 2026-09-04. Mutating the shared leaf cannot reproduce it, because the leaf
  // is still correct in that scenario: only this site decides whether the probe
  // is mandatory, and typecheck does not catch the revert either, since
  // noUnusedLocals is off and the orphaned import stays silent.
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-remote-only-startup-"));
  roots.push(dataDir);
  const paths = resolvePaths(dataDir, {
    VOXLOOM_CODING_EXECUTOR: "aerie",
    VOXLOOM_AERIE_BINARY: join(dataDir, "missing-aerie"),
  });
  const registry = Registry.open(paths.registryDb);
  registry.createAgent({
    displayName: "Remote delegate",
    instructions: "Delegates coding work to the platform.",
    modelId: "qca:remote",
    kind: "qca",
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
  });
  registry.close();

  const host = await AppHost.start(paths);
  try {
    // Nothing on this machine codes, so the executor is configured but unused,
    // and the identity stays empty because no probe was allowed to demand one.
    expect(host.readiness.codingExecutor).toMatchObject({
      kind: "aerie",
      status: "unused",
    });
    expect(host.readiness.codingExecutor.identity).toBe("");
  } finally {
    await host.close();
  }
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
  const candidate = new DynamicKnowledgeService(manager.open(installation)).propose({ sourceForgetEpoch: 0,
    sourceRuntimeRunId: "run-cli-dynamic",
    question: "旧标题",
    answer: "旧内容",
    // M2-d: an unconfirmed entry expires 30 days after its sources/creation.
    createdAt: Date.now(),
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

test("version and doctor report the enabled features", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-features-cli-"));
  roots.push(dataDir);
  await runCli(["--data-dir", dataDir, "init", "--json"]);
  const prior = process.env["VOXLOOM_FEATURES"];
  process.env["VOXLOOM_FEATURES"] = "routines,qca";
  try {
    const version = await runCli(["--data-dir", dataDir, "version"]);
    expect(version.stdout).toContain("features: qca, routines");
    expect(JSON.parse((await runCli(["--data-dir", dataDir, "version", "--json"])).stdout).features).toEqual(["qca", "routines"]);
    const doctor = JSON.parse((await runCli(["--data-dir", dataDir, "doctor", "--json"])).stdout);
    expect(doctor.features).toEqual(["qca", "routines"]);
    process.env["VOXLOOM_FEATURES"] = "";
    expect(JSON.parse((await runCli(["--data-dir", dataDir, "doctor", "--json"])).stdout).features).toEqual([]);
    const gated = await runCli(["--data-dir", dataDir, "routine", "list"]);
    expect(gated).toMatchObject({ code: 2, stderr: "该功能未在本构建中启用（VOXLOOM_FEATURES）" });
  } finally {
    if (prior === undefined) delete process.env["VOXLOOM_FEATURES"];
    else process.env["VOXLOOM_FEATURES"] = prior;
  }
}, 30_000);
