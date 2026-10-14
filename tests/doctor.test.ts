import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths, type VoxLoomPaths } from "../src/config/paths.ts";
import { AERIE_CODING_RESULT_V1_DIGEST } from "../src/aerie/coding-result-contract.ts";
import {
  inspectAerieReadiness,
  inspectCodingProtocolRelease,
  inspectCodingTaskDiagnostics,
  inspectConnectionReadiness,
  inspectIntakeRouting,
  inspectWorkspaceSummary,
} from "../src/doctor.ts";
import { IntakeDecisionCommandService } from "../src/intake/intake-events.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { BoardChannelService } from "../src/channels/board/adapter.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(): {
  paths: VoxLoomPaths;
  registry: Registry;
  credentials: CredentialStore;
} {
  const root = mkdtempSync(join(tmpdir(), "voxloom-doctor-unit-"));
  roots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(
    join(paths.runtimeDataDir, "runtime-models.json"),
    JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1",
      providers: { fixture: { label: "Fixture" } },
      catalog: {
        "fixture:model": {
          id: "fixture:model",
          provider: "fixture",
          label: "Fixture",
          capabilities: ["text_generation"],
        },
      },
    }),
    "utf8",
  );
  return {
    paths,
    registry: Registry.open(paths.registryDb),
    credentials: CredentialStore.open(paths.credentialsFile),
  };
}

function addConnection(
  value: ReturnType<typeof fixture>,
  input: {
    connectionId: string;
    clientId?: string;
    robotCode?: string;
    provider?: "dingtalk" | "feishu";
    streamingCardTemplateId?: string | null;
  },
): void {
  const secretRef = `dingtalk/${input.connectionId}`;
  const generation = value.credentials.putDingTalkSecret(
    secretRef,
    `secret-for-${input.connectionId}`,
  );
  value.registry.createConnection({
    ...(input.provider === undefined ? {} : { provider: input.provider }),
    connectionId: input.connectionId,
    displayName: input.connectionId,
    clientId: input.clientId ?? `client-${input.connectionId}`,
    robotCode: input.robotCode ?? `robot-${input.connectionId}`,
    secretRef,
    secretGeneration: generation,
  });
  if (input.streamingCardTemplateId === null) {
    const current = value.registry.getConnection(input.connectionId)!;
    value.registry.configureConnection(
      input.connectionId,
      {
        defaultAgentId: current.defaultAgentId,
        streamingCardTemplateId: null,
        streamingCardContentKey: current.streamingCardContentKey,
      },
      current.revision,
    );
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("doctor rebuilds intake routing health and safe telemetry from events", () => {
  const value = fixture();
  const workspaces = new WorkspaceManager(value.paths.workspacesDir);
  try {
    value.registry.createConnection({
      connectionId: "intake-connection",
      displayName: "DingTalk",
      clientId: "intake-client",
      robotCode: "intake-robot",
      secretRef: "dingtalk/intake",
      secretGeneration: 1,
    });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: "intake-connection",
      conversationId: "intake-group",
      conversationKind: "group",
      displayName: "Intake Group",
      seenAt: 1,
    });
    const agent = value.registry.createAgent({
      displayName: "Dual Agent",
      instructions: "Answer and code.",
      modelId: "fixture:model",
      capabilityPacks: ["assistant", "coding"],
    });
    const installation = value.registry.bindGroup(
      "intake-connection",
      "intake-group",
      agent.agentId,
      null,
    );
    const store = workspaces.open(installation);
    new IntakeDecisionCommandService(store, { now: () => 10 }).recordSuccess({ sourceForgetEpoch: 0,
      inboxId: "intake-inbox",
      correlationId: "intake-inbox",
      agentId: agent.agentId,
      decision: {
        schemaVersion: "voxloom.intake-decision.v1",
        status: "ready",
        route: "sync_answer",
        confidence: 0.99,
        source: "model",
      },
      effectiveHandling: "sync_answer",
      modelId: "fixture:model",
      latencyMs: 120,
    });

    const report = inspectIntakeRouting(value.paths, value.registry);
    expect(report).toMatchObject({
      eventSchemaSupport: "ready",
      unsupportedEventCount: 0,
      projection: { lag: 0, divergenceCount: 0 },
      telemetry: {
        recordedCount: 1,
        syncAnswerCount: 1,
        latencyMs: { count: 1, maximum: 120 },
      },
      issues: [],
    });
    expect(JSON.stringify(report)).not.toContain("Answer and code");
  } finally {
    workspaces.close();
    value.registry.close();
  }
});

async function waitForProbePid(path: string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (existsSync(path)) return Number(readFileSync(path, "utf8"));
    await Bun.sleep(5);
  }
  throw new Error("timed out waiting for readiness probe pid");
}

function blockingReadinessFixture(mode: string): {
  root: string;
  paths: VoxLoomPaths;
  registry: Registry;
  pidFile: string;
} {
  const root = mkdtempSync(join(tmpdir(), "voxloom-doctor-aerie-blocking-"));
  roots.push(root);
  const binary = join(root, "private-bin", "aerie");
  mkdirSync(join(root, "private-bin"), { recursive: true });
  copyFileSync(join(import.meta.dir, "fixtures", "aerie-readiness-blocking.ts"), binary);
  chmodSync(binary, 0o755);
  const paths = resolvePaths(root, {
    VOXLOOM_CODING_EXECUTOR: "aerie",
    VOXLOOM_AERIE_BINARY: binary,
  });
  mkdirSync(paths.aerieDataDir, { recursive: true });
  writeFileSync(join(paths.aerieDataDir, "probe-mode"), mode, "utf8");
  const registry = Registry.open(paths.registryDb);
  registry.createAgent({
    displayName: "Coding Agent",
    instructions: "Code.",
    modelId: "fixture:model",
    capabilityPacks: ["coding"],
  });
  return {
    root,
    paths,
    registry,
    pidFile: join(paths.aerieDataDir, `${mode}.pid`),
  };
}

test("doctor rejects a configured default Agent that was later disabled", () => {
  const value = fixture();
  try {
    const agent = value.registry.createAgent({
      displayName: "Helper",
      instructions: "Answer.",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });
    addConnection(value, { connectionId: "connection-a" });
    value.registry.configureConnection(
      "connection-a",
      {
        defaultAgentId: agent.agentId,
        streamingCardTemplateId: "template-a",
        streamingCardContentKey: "content",
        reactionEmoji: "👀",
      },
      1,
    );
    value.registry.setAgentEnabled(agent.agentId, false, agent.revision);

    const report = inspectConnectionReadiness(
      value.registry,
      value.credentials,
    );

    expect(report.ok).toBe(false);
    expect(report.issues).toContain(
      "configured default Agent is unavailable for connection connection-a",
    );
  } finally {
    value.registry.close();
  }
});

test("doctor accepts a DingTalk connection that relies on the built-in card template", () => {
  const value = fixture();
  try {
    addConnection(value, { connectionId: "connection-b" });

    const report = inspectConnectionReadiness(
      value.registry,
      value.credentials,
    );

    expect(report.ok).toBe(true);
    expect(report.issues).not.toContain(
      "streaming card template is not configured for connection connection-b",
    );
    // Reactions now default to the built-in 👀 emoji, so a fresh channel is
    // not flagged for emotion configuration anymore.
    expect(
      report.issues.some((issue) => issue.includes("reaction")),
    ).toBe(false);
  } finally {
    value.registry.close();
  }
});

test("coding release readiness treats the built-in DingTalk template as presentation ready", () => {
  const value = fixture();
  try {
    addConnection(value, {
      connectionId: "connection-d",
      streamingCardTemplateId: null,
    });
    const agent = value.registry.createAgent({
      displayName: "Coder",
      modelId: "m",
    });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: "connection-d",
      conversationId: "group-d",
      conversationKind: "group",
      displayName: "Group D",
      seenAt: 1,
    });
    value.registry.bindGroup("connection-d", "group-d", agent.agentId, null);

    expect(
      inspectCodingProtocolRelease(value.paths, value.registry)
        .providerPresentationViolationCount,
    ).toBe(0);
  } finally {
    value.registry.close();
  }
});

test("coding release readiness keeps feishu presentation ready without a card template", () => {
  const value = fixture();
  try {
    addConnection(value, {
      connectionId: "connection-e",
      provider: "feishu",
      streamingCardTemplateId: null,
    });
    const agent = value.registry.createAgent({
      displayName: "Coder",
      modelId: "m",
    });
    value.registry.discover({
      provider: "feishu",
      connectionId: "connection-e",
      conversationId: "group-e",
      conversationKind: "group",
      displayName: "Group E",
      seenAt: 1,
    });
    value.registry.bindGroup("connection-e", "group-e", agent.agentId, null);

    expect(
      inspectCodingProtocolRelease(value.paths, value.registry)
        .providerPresentationViolationCount,
    ).toBe(0);
  } finally {
    value.registry.close();
  }
});

test("doctor accepts an internal board without an external card template", () => {
  const value = fixture();
  try {
    const boards = new BoardChannelService(value);
    const board = boards.createBoard({ displayName: "Operations" });
    expect(value.registry.getConnection(board.boardId)?.streamingCardTemplateId).toBeNull();
    expect(inspectConnectionReadiness(value.registry, value.credentials).ok).toBe(true);
  } finally {
    value.registry.close();
  }
});

test("coding release accepts internal board presentation but rejects a disabled connection", () => {
  const value = fixture();
  try {
    const boards = new BoardChannelService(value);
    const board = boards.createBoard({ displayName: "Operations" });
    const agent = value.registry.createAgent({ displayName: "Operator", modelId: "m" });
    boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
    expect(inspectCodingProtocolRelease(value.paths, value.registry).providerPresentationCapability).toBe("verified");
    value.registry.setConnectionEnabled(board.boardId, false, board.revision);
    expect(inspectCodingProtocolRelease(value.paths, value.registry).providerPresentationViolationCount).toBe(1);
  } finally {
    value.registry.close();
  }
});

test("doctor rejects a non-DingTalk connection without a streaming card template", () => {
  const value = fixture();
  try {
    addConnection(value, {
      connectionId: "connection-c",
      provider: "feishu",
      streamingCardTemplateId: null,
    });

    const report = inspectConnectionReadiness(
      value.registry,
      value.credentials,
    );

    expect(report.ok).toBe(false);
    expect(report.issues).toContain(
      "streaming card template is not configured for connection connection-c",
    );
  } finally {
    value.registry.close();
  }
});

test("doctor diagnostics do not echo provider identifiers or credentials", () => {
  const value = fixture();
  const firstClientId = "sensitive-client-id-a";
  const secondClientId = "sensitive-client-id-b";
  const firstRobotCode = "sensitive-robot-code-a";
  const secondRobotCode = "sensitive-robot-code-b";
  try {
    addConnection(value, {
      connectionId: "connection-c",
      clientId: firstClientId,
      robotCode: firstRobotCode,
    });
    addConnection(value, {
      connectionId: "connection-d",
      clientId: secondClientId,
      robotCode: secondRobotCode,
    });

    const report = inspectConnectionReadiness(
      value.registry,
      value.credentials,
    );
    const serialized = JSON.stringify(report);

    expect(report.duplicateClientIdCount).toBe(0);
    expect(serialized).not.toContain(firstClientId);
    expect(serialized).not.toContain(secondClientId);
    expect(serialized).not.toContain(firstRobotCode);
    expect(serialized).not.toContain(secondRobotCode);
    expect(serialized).not.toContain("secret-for-connection-c");
    expect(serialized).not.toContain("secret-for-connection-d");
  } finally {
    value.registry.close();
  }
});

test("doctor reports a verified Aerie coding executor without exposing its path", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-doctor-aerie-"));
  roots.push(root);
  const binary = join(root, "private-bin", "aerie");
  mkdirSync(join(root, "private-bin"), { recursive: true });
  writeFileSync(
    binary,
    `#!/bin/sh
if [ "$1" = "version" ]; then
  printf '%s\\n' '{"schema_version":"aerie.cli.output.v1","ok":true,"type":"version.result","data":{"cli":"0.1.8","runtime_contract":"flyclaw.coding.v3","machine_contract":"aerie.machine.v1","linked_resend_contract":"aerie.linked-resend.v1","coding_result_contract_digest":"${AERIE_CODING_RESULT_V1_DIGEST}","runtime_build_id":"fixture-runtime-build","coding_pack_digest":"sha256:${"a".repeat(64)}","runtime_transport":"in-process"}}'
elif [ "$1" = "config" ]; then
  printf '%s\\n' '{"schema_version":"aerie.cli.output.v1","ok":true,"type":"config.show","data":{"config":{},"models":[{"model_id":"fixture:model"}],"skill_roots":[]}}'
elif [ "$1" = "--check-in-process-runtime" ]; then
  printf '%s\\n' '{"ok":true,"result":{"transport":"in-process","activation_id":"sha256:${"b".repeat(64)}","runtime_build_id":"fixture-runtime-build","runtime_version":"0.0.1","agent_pack_id":"aerie.coding","agent_pack_digest":"sha256:${"a".repeat(64)}","coding_contract":"flyclaw.coding.v3","pid":42,"data_identity":"${"c".repeat(64)}"}}'
else
  exit 64
fi
`,
  );
  chmodSync(binary, 0o755);
  const paths = resolvePaths(root, {
    VOXLOOM_CODING_EXECUTOR: "aerie",
    VOXLOOM_AERIE_BINARY: binary,
  });
  const registry = Registry.open(paths.registryDb);
  try {
    const agent = registry.createAgent({
      displayName: "Coding Agent",
      instructions: "Code.",
      modelId: "fixture:model",
      capabilityPacks: ["coding"],
    });

    const report = await inspectAerieReadiness(paths, registry);

    expect(report).toMatchObject({
      kind: "aerie",
      status: "ready",
      version: "0.1.8",
      runtimeContract: "flyclaw.coding.v3",
      modelStatus: "ready",
      leasePolicy: "single_process_per_data_identity",
      resumableTaskCount: 0,
      pathFirewall: "passed",
      issues: [],
    });
    expect(report.identity).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(report.dataIdentity).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(report)).not.toContain(root);

    registry.createConnection({
      connectionId: "rollback-connection",
      displayName: "Rollback",
      clientId: "rollback-client",
      robotCode: "rollback-robot",
      secretRef: "dingtalk/rollback",
      secretGeneration: 1,
    });
    registry.discover({
      provider: "dingtalk",
      connectionId: "rollback-connection",
      conversationId: "rollback-group",
      conversationKind: "group",
      displayName: "Rollback Group",
      seenAt: 1,
    });
    const codingWorkspace = registry.createCodingWorkspace({
      displayName: "Rollback repository",
      rootPath: root,
    });
    const installation = registry.bindGroup(
      "rollback-connection",
      "rollback-group",
      agent.agentId,
      null,
      { codingWorkspaceId: codingWorkspace.codingWorkspaceId },
    );
    const accepted = registry.acceptEvent({
      provider: "dingtalk",
      connectionId: "rollback-connection",
      transportEventId: "rollback-event",
      conversationId: "rollback-group",
      conversationKind: "group",
      conversationTitle: "Rollback Group",
      senderId: "rollback-user",
      senderDisplayName: "Rollback User",
      mentioned: true,
      messageType: "text",
      text: "继续旧的 Aerie 编程任务",
      occurredAt: 10,
      receivedAt: 10,
    });
    const manager = new WorkspaceManager(paths.workspacesDir);
    new CodingTaskService(registry, manager, {
      executorKind: "aerie",
      executorIdentity: report.identity,
    }).admit({
      installation,
      inbox: registry.getInbox(accepted.inboxId)!,
      agent,
      codingWorkspace,
      admittedAt: 20,
    });
    manager.close();
    registry.updateAgent(agent.agentId, agent.revision, { modelId: "runtime-only:model" });

    const rollbackPaths = resolvePaths(root, {
      VOXLOOM_CODING_EXECUTOR: "runtime",
      VOXLOOM_AERIE_BINARY: binary,
    });
    const retainedTaskExecutor = await inspectAerieReadiness(
      rollbackPaths,
      registry,
      { requireAerie: true },
    );
    expect(retainedTaskExecutor).toMatchObject({
      kind: "aerie",
      status: "ready",
      resumableTaskCount: 0,
    });
    expect(retainedTaskExecutor.identity).toBe(report.identity);
  } finally {
    registry.close();
  }
});

test("doctor fails closed when a configured coding Agent cannot reach Aerie", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-doctor-aerie-missing-"));
  roots.push(root);
  const missing = join(root, "private-bin", "missing-aerie");
  const paths = resolvePaths(root, {
    VOXLOOM_CODING_EXECUTOR: "aerie",
    VOXLOOM_AERIE_BINARY: missing,
  });
  const registry = Registry.open(paths.registryDb);
  try {
    registry.createAgent({
      displayName: "Coding Agent",
      instructions: "Code.",
      modelId: "fixture:model",
      capabilityPacks: ["coding"],
    });

    const report = await inspectAerieReadiness(paths, registry);

    expect(report).toMatchObject({
      kind: "aerie",
      status: "failed",
      identity: "",
      version: "",
      issues: ["Aerie coding executor is configured but unavailable"],
    });
    expect(JSON.stringify(report)).not.toContain(missing);
  } finally {
    registry.close();
  }
});

test("Aerie readiness reaps a blocking probe after stdout or stderr overflow", async () => {
  for (const mode of ["stdout-overflow", "stderr-overflow"]) {
    const value = blockingReadinessFixture(mode);
    let pid = 0;
    try {
      const report = await inspectAerieReadiness(value.paths, value.registry);
      pid = await waitForProbePid(value.pidFile);
      expect(report).toMatchObject({ kind: "aerie", status: "failed" });
      expect(processIsAlive(pid)).toBe(false);
    } finally {
      if (pid > 0 && processIsAlive(pid)) process.kill(pid, "SIGKILL");
      value.registry.close();
    }
  }
});

test("Aerie readiness escalates and reaps a timed-out probe that ignores SIGTERM", async () => {
  const value = blockingReadinessFixture("timeout-block");
  const inspection = inspectAerieReadiness(value.paths, value.registry);
  let pid = 0;
  try {
    pid = await waitForProbePid(value.pidFile);
    const observed = await Promise.race([
      inspection.then((report) => ({ kind: "report" as const, report })),
      Bun.sleep(7_000).then(() => ({ kind: "deadline" as const })),
    ]);
    expect(observed.kind).toBe("report");
    if (observed.kind === "report") {
      expect(observed.report).toMatchObject({ kind: "aerie", status: "failed" });
    }
    expect(processIsAlive(pid)).toBe(false);
  } finally {
    if (pid > 0 && processIsAlive(pid)) process.kill(pid, "SIGKILL");
    await inspection.catch(() => {});
    value.registry.close();
  }
}, 12_000);

test("shipped AI card assets keep the official import envelope and no credentials", () => {
  for (const filename of [
    "voxloom-ai-card-template.json",
    "voxloom-code-review-card-template.json",
  ]) {
    const assetPath = join(import.meta.dir, "..", "assets", "dingtalk", filename);
    const source = readFileSync(assetPath, "utf8");
    const document = JSON.parse(source) as Record<string, unknown>;

    expect(Object.keys(document).sort()).toEqual(
      ["editorData", "mode", "type", "widgetInfo"].sort(),
    );
    expect(document.type).toBe("im");
    expect(document.mode).toBe("card");
    expect(typeof document.widgetInfo).toBe("string");
    const editor = JSON.parse(String(document.editorData)) as Record<string, any>;
    expect(editor.schemaVersion).toBe("3.0.0");
    expect(editor.extension.extendType).toBe("AI");
    expect(editor.extension.aiStatusList).toEqual([1, 2, 3, 5]);
    expect(editor.variableList).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "content", type: "markdown" }),
        expect.objectContaining({ name: "generationMeta", type: "markdown" }),
        expect.objectContaining({ name: "flowStatus", type: "string" }),
      ]),
    );
    const tree = JSON.stringify(editor.schema.componentsTree);
    expect(tree).toContain('"componentName":"AICardContainer"');
    expect(tree).toContain('"componentName":"MarkdownBlock"');
    expect(tree).toContain('"componentName":"Loop"');
    expect(tree).toContain('"componentName":"Image"');
    expect(tree).toContain('"variable":"loopArray[0].mediaId"');
    expect(tree).toContain('"enablePreview":true');
    expect(tree).toContain('"isStreaming":true');
    expect(tree).toContain('"variable":"content"');
    expect(tree).toContain('"variable":"generationMeta"');
    expect(editor.variableList).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "loopArray", type: "loopArray" }),
      ]),
    );
    expect(source).not.toMatch(
      /(?:client[_-]?id|app[_-]?key|client[_-]?secret|app[_-]?secret|access[_-]?token|robot[_-]?code|callback)/i,
    );
  }
});

test("workspace diagnostics expose only aggregate counts and release digests", () => {
  const value = fixture();
  try {
    const agent = value.registry.createAgent({
      displayName: "Helper",
      instructions: "Answer.",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });
    addConnection(value, { connectionId: "workspace-connection" });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: "workspace-connection",
      conversationId: "sensitive-conversation",
      conversationKind: "group",
      displayName: "Sensitive Group",
      seenAt: 1,
    });
    const installation = value.registry.bindGroup(
      "workspace-connection",
      "sensitive-conversation",
      agent.agentId,
      null,
    );
    const manager = new WorkspaceManager(value.paths.workspacesDir);
    const store = manager.open(installation);
    store.importStaticBundle(
      {
        bundleId: crypto.randomUUID(),
        label: "Sensitive Label",
        buildId: "sensitive-build",
        releaseDigest: "d".repeat(64),
        status: "active",
        revision: 1,
        segmentCount: 0,
        importedAt: 1,
        active: true,
      },
      [],
    );
    manager.close();

    const result = inspectWorkspaceSummary(value.paths, value.registry);
    expect(result.summary).toMatchObject({
      enabledInstallations: 1,
      readableWorkspaces: 1,
      degradedWorkspaces: 0,
      staticBundles: 1,
      activeReleaseDigests: ["d".repeat(64)],
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sensitive-conversation");
    expect(serialized).not.toContain("Sensitive Label");
    expect(serialized).not.toContain("sensitive-build");
    expect(serialized).not.toContain(value.paths.workspacesDir);
  } finally {
    value.registry.close();
  }
});

test("coding task diagnostics report schema and stranded ids without task content", () => {
  const value = fixture();
  const manager = new WorkspaceManager(value.paths.workspacesDir);
  try {
    const agent = value.registry.createAgent({
      displayName: "Sensitive Builder",
      instructions: "Build.",
      modelId: "fixture:model",
      capabilityPacks: ["coding"],
    });
    addConnection(value, { connectionId: "coding-diagnostics" });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: "coding-diagnostics",
      conversationId: "diagnostic-group",
      conversationKind: "group",
      displayName: "Diagnostic Group",
      seenAt: 1,
    });
    const codingWorkspace = value.registry.createCodingWorkspace({
      displayName: "Diagnostic repository",
      rootPath: value.paths.root,
    });
    const installation = value.registry.bindGroup(
      "coding-diagnostics",
      "diagnostic-group",
      agent.agentId,
      null,
      { codingWorkspaceId: codingWorkspace.codingWorkspaceId },
    );
    const accepted = (eventId: string, text: string) => {
      const result = value.registry.acceptEvent({
        provider: "dingtalk",
        connectionId: "coding-diagnostics",
        transportEventId: eventId,
        conversationId: "diagnostic-group",
        conversationKind: "group",
        conversationTitle: "Diagnostic Group",
        senderId: "sensitive-user",
        senderDisplayName: "Sensitive User",
        mentioned: true,
        messageType: "text",
        text,
        occurredAt: 10,
        receivedAt: 10,
      });
      return value.registry.getInbox(result.inboxId)!;
    };
    const missingScheduleTask = new CodingTaskService(
      { ensureCodingTaskSchedule() {} },
      manager,
    ).admit({
      installation,
      inbox: accepted("diagnostic-missing-schedule", "sensitive missing schedule request"),
      agent,
      codingWorkspace,
      admittedAt: 20,
    });
    const store = manager.open(installation);
    store.createCodingTaskMessageEffect({
      taskId: missingScheduleTask.taskId,
      kind: "acceptance",
      state: "pending",
      attemptCount: 0,
      content: "sensitive acceptance content",
      providerReceipt: "",
      lastError: "",
      revision: 1,
      updatedAt: 20,
    });

    const scheduledTask = new CodingTaskService(
      value.registry,
      manager,
    ).admit({
      installation,
      inbox: accepted("diagnostic-message-schedule", "sensitive scheduled request"),
      agent,
      codingWorkspace,
      admittedAt: 21,
    });
    const durableTask = store.getLogicalCodingTask(scheduledTask.taskId)!;
    const queuedAttempt = store.getCodingTaskAttempt(durableTask.latestAttemptId)!;
    const runningAttempt = store.transitionCodingTaskAttempt({
      attemptId: queuedAttempt.attemptId,
      expectedRevision: queuedAttempt.revision,
      expectedStatus: "queued",
      nextStatus: "running",
      updatedAt: 21,
    });
    store.transitionCodingTaskAttempt({
      attemptId: runningAttempt.attemptId,
      expectedRevision: runningAttempt.revision,
      expectedStatus: "running",
      nextStatus: "completed",
      updatedAt: 22,
      patch: { endedAt: 22 },
    });
    const durableAcceptance = store.getCodingTaskDelivery(
      `${queuedAttempt.attemptId}:delivery:acceptance`,
    )!;
    const deliveringAcceptance = store.transitionCodingTaskDelivery({
      deliveryId: durableAcceptance.deliveryId,
      expectedRevision: durableAcceptance.revision,
      expectedState: "pending",
      nextState: "delivering",
      attemptCount: 1,
      providerReceipt: "",
      lastError: "",
      updatedAt: 21,
    });
    store.transitionCodingTaskDelivery({
      deliveryId: deliveringAcceptance.deliveryId,
      expectedRevision: deliveringAcceptance.revision,
      expectedState: "delivering",
      nextState: "dead_letter",
      attemptCount: 1,
      providerReceipt: "",
      lastError: "diagnostic delivery failure",
      updatedAt: 22,
    });
    const acceptance = store.createCodingTaskMessageEffect({
      taskId: scheduledTask.taskId,
      kind: "acceptance",
      state: "pending",
      attemptCount: 0,
      content: "sensitive delivered acceptance",
      providerReceipt: "",
      lastError: "",
      revision: 1,
      updatedAt: 21,
    });
    store.transitionCodingTaskMessageEffect({
      taskId: scheduledTask.taskId,
      kind: "acceptance",
      expectedRevision: acceptance.revision,
      expectedState: "pending",
      nextState: "delivered",
      attemptCount: 1,
      providerReceipt: "receipt",
      lastError: "",
      updatedAt: 22,
    });
    store.createCodingTaskMessageEffect({
      taskId: scheduledTask.taskId,
      kind: "completion_group",
      state: "pending",
      attemptCount: 0,
      content: "sensitive completion content",
      providerReceipt: "",
      lastError: "",
      revision: 1,
      updatedAt: 22,
    });
    value.registry.ensureCodingTaskMessageSchedule({
      taskId: scheduledTask.taskId,
      kind: "completion_group",
      installationId: installation.installationId,
      status: "blocked",
      availableAt: 22,
    });
    value.registry.ensureCodingTaskMessageSchedule({
      taskId: scheduledTask.taskId,
      kind: "completion_direct",
      installationId: installation.installationId,
      status: "blocked",
      availableAt: 22,
    });
    value.registry.ensureCodingTaskSchedule({
      taskId: "orphan-global-task",
      installationId: installation.installationId,
      availableAt: 23,
    });

    const result = inspectCodingTaskDiagnostics(value.paths, value.registry);
    expect(result.diagnostics).toMatchObject({
      registrySchemaVersion: REGISTRY_SCHEMA_VERSION,
      workspaceSchemaVersions: [24], // current workspace version (Codex fix D1)
      schedulesWithoutTasks: { count: 1, ids: ["orphan-global-task"] },
      tasksWithoutSchedules: {
        count: 1,
        ids: [missingScheduleTask.taskId],
      },
      effectsWithoutSchedules: {
        count: 2,
        ids: [
          `${missingScheduleTask.taskId}:acceptance`,
          `${scheduledTask.taskId}:acceptance`,
        ].sort(),
      },
      schedulesWithoutEffects: {
        count: 1,
        ids: [`${scheduledTask.taskId}:completion_direct`],
      },
      blockedAfterAcceptance: {
        count: 2,
        ids: [
          `${scheduledTask.taskId}:completion_direct`,
          `${scheduledTask.taskId}:completion_group`,
        ],
      },
      strandedAttempts: {
        count: 0,
        ids: [],
      },
      authorityMismatches: { count: 0, ids: [] },
      missingResults: { count: 1, ids: [queuedAttempt.attemptId] },
      pendingOutboxIntents: {
        count: 0,
        ids: [],
      },
      deadLetterDeliveries: {
        count: 1,
        ids: [durableAcceptance.deliveryId],
      },
    });
    const serialized = JSON.stringify(result);
    expect(result.issues).not.toContain("unexpected workspace schemas 16");
    expect(serialized).not.toContain("sensitive missing schedule request");
    expect(serialized).not.toContain("sensitive acceptance content");
    expect(serialized).not.toContain("Sensitive User");
  } finally {
    manager.close();
    value.registry.close();
  }
});
