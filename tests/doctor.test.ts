import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths, type VoxLoomPaths } from "../src/config/paths.ts";
import {
  inspectCodingTaskDiagnostics,
  inspectConnectionReadiness,
  inspectWorkspaceSummary,
} from "../src/doctor.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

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
  },
): void {
  const secretRef = `dingtalk/${input.connectionId}`;
  const generation = value.credentials.putDingTalkSecret(
    secretRef,
    `secret-for-${input.connectionId}`,
  );
  value.registry.createConnection({
    connectionId: input.connectionId,
    displayName: input.connectionId,
    clientId: input.clientId ?? `client-${input.connectionId}`,
    robotCode: input.robotCode ?? `robot-${input.connectionId}`,
    secretRef,
    secretGeneration: generation,
  });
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

test("doctor rejects an enabled connection without a streaming card template", () => {
  const value = fixture();
  try {
    addConnection(value, { connectionId: "connection-b" });

    const report = inspectConnectionReadiness(
      value.registry,
      value.credentials,
    );

    expect(report.ok).toBe(false);
    expect(report.issues).toContain(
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

test("shipped AI card asset keeps the official import envelope and no credentials", () => {
  const assetPath = join(
    import.meta.dir,
    "..",
    "assets",
    "dingtalk",
    "voxloom-ai-card-template.json",
  );
  const source = readFileSync(assetPath, "utf8");
  const document = JSON.parse(source) as Record<string, unknown>;

  expect(Object.keys(document).sort()).toEqual(
    ["editorData", "mode", "type", "widgetInfo"].sort(),
  );
  expect(document.type).toBe("im");
  expect(document.mode).toBe("card");
  expect(typeof document.widgetInfo).toBe("string");
  const editor = JSON.parse(String(document.editorData)) as Record<string, any>;
  expect(editor.schemaVersion).toBe("2.0.0");
  expect(editor.extension.extendType).toBe("AI");
  expect(editor.extension.aiStatusList).toEqual([1, 2, 3, 5]);
  expect(editor.variableList).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "content", type: "markdown" }),
      expect.objectContaining({ name: "flowStatus", type: "string" }),
    ]),
  );
  const tree = JSON.stringify(editor.schema.componentsTree);
  expect(tree).toContain('"componentName":"AICardContainer"');
  expect(tree).toContain('"componentName":"MarkdownBlock"');
  expect(tree).toContain('"isStreaming":true');
  expect(tree).toContain('"variable":"content"');
  expect(source).not.toMatch(
    /(?:client[_-]?id|app[_-]?key|client[_-]?secret|app[_-]?secret|access[_-]?token|robot[_-]?code|callback)/i,
  );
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
      registrySchemaVersion: 17,
      workspaceSchemaVersions: [5],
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
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sensitive missing schedule request");
    expect(serialized).not.toContain("sensitive acceptance content");
    expect(serialized).not.toContain("Sensitive User");
  } finally {
    manager.close();
    value.registry.close();
  }
});
