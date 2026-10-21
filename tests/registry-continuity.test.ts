import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  registryContinuityDigest,
  registryContinuitySnapshot,
} from "../src/deploy/registry-continuity.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

test("captures effective Agent and installation configuration in the deployment continuity digest", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-continuity-data-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-continuity-code-"));
  roots.push(dataDir, codeRoot);
  mkdirSync(join(codeRoot, "repo"));
  const registryPath = join(dataDir, "registry.sqlite");
  const registry = Registry.open(registryPath);
  const agentV1 = registry.createAgent({
    displayName: "Builder",
    instructions: "Build safely.",
    modelId: "fixture:model",
  });
  registry.createConnection({
    connectionId: "connection-1",
    displayName: "DingTalk",
    clientId: "app-1",
    robotCode: "robot-1",
    secretRef: "dingtalk/connection-1",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "direct",
    displayName: "Direct chat",
    seenAt: 1,
  });
  const installationV1 = registry.bindGroup(
    "connection-1",
    "conversation-1",
    agentV1.agentId,
    null,
  );
  const initialDigest = registryContinuityDigest(registryPath);

  const codingWorkspace = registry.createCodingWorkspace({
    displayName: "voxloom",
    rootPath: join(codeRoot, "repo"),
  });
  const agentV2 = registry.updateAgent(agentV1.agentId, agentV1.revision, {
    instructions: "Build safely.",
  });
  const installationV2 = registry.rebindInstallation(
    installationV1.installationId,
    agentV2.agentId,
    installationV1.revision,
    {},
  );
  const configuredDigest = registryContinuityDigest(registryPath);
  const snapshot = registryContinuitySnapshot(registryPath);

  expect(configuredDigest).not.toBe(initialDigest);
  // R12: repository bindings and coding workspaces are no longer part of the effective configuration.
  expect(snapshot).not.toHaveProperty("codingWorkspaces");
  expect(snapshot.installations[0]).not.toHaveProperty("repositoryBindings");
  expect(snapshot.installations[0]).not.toHaveProperty("codingWorkspaceId");
  expect(snapshot).toMatchObject({
    agents: [{
      agentId: agentV2.agentId,
      enabled: true,
      instructions: "Build safely.",
      revision: agentV2.revision,
    }],
    installations: [{
      agentId: agentV2.agentId,
      enabled: true,
      installationId: installationV2.installationId,
      revision: installationV2.revision,
      state: "active",
    }],
  });
  registry.close();
});

test("preserves the continuity digest while upgrading a schema v26 registry", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-continuity-v26-"));
  roots.push(dataDir);
  const registryPath = join(dataDir, "registry.sqlite");
  const registry = Registry.open(registryPath);
  registry.createAgent({
    displayName: "Legacy assistant",
    instructions: "Answer from the bound knowledge base.",
    modelId: "fixture:model",
    knowloomKb: "legacy-kb",
  });
  registry.close();

  const legacy = new Database(registryPath);
  legacy.exec(`
    ALTER TABLE agents DROP COLUMN knowloom_kbs;
    ALTER TABLE agent_revisions DROP COLUMN knowloom_kbs;
    -- A real v26 registry has v26-shaped (empty here) announcement tables;
    -- SCHEMA recreates them at their historical shape before the ladder runs.
    DROP TABLE agent_announcement_delivery_schedule;
    DROP TABLE agent_announcements;
    DROP TABLE agent_announcement_events;
    UPDATE schema_meta SET version=26 WHERE singleton=1;
  `);
  legacy.close();

  const beforeUpgrade = registryContinuityDigest(registryPath);
  const upgraded = Registry.open(registryPath);
  upgraded.close();

  expect(registryContinuityDigest(registryPath)).toBe(beforeUpgrade);
  expect(registryContinuitySnapshot(registryPath).agents[0]?.knowloomKbs).toEqual([
    "legacy-kb",
  ]);
});

test.each([0, 1])("schema v67 preserves legacy web access %i in the continuity digest", (enabled) => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-continuity-v67-"));
  roots.push(dataDir);
  const registryPath = join(dataDir, "registry.sqlite");
  const registry = Registry.open(registryPath);
  const agent = registry.createAgent({ displayName: "Legacy", instructions: "Answer.", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app-1", robotCode: "robot-1", secretRef: "dingtalk/c1", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "Group", seenAt: 1 });
  registry.bindGroup("c1", "g1", agent.agentId, null);
  registry.close();
  const legacy = new Database(registryPath);
  legacy.query("UPDATE installations SET web_access_enabled=?").run(enabled);
  legacy.exec("ALTER TABLE installations DROP COLUMN web_access; UPDATE schema_meta SET version=67 WHERE singleton=1;");
  legacy.close();
  const before = registryContinuityDigest(registryPath);
  expect(registryContinuitySnapshot(registryPath).installations[0]?.webAccess).toBe(enabled === 0 ? "off" : "inherit");
  Registry.open(registryPath).close();
  expect(registryContinuityDigest(registryPath)).toBe(before);
});

test("prints the registry continuity digest for deployment scripts", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-continuity-cli-"));
  roots.push(dataDir);
  const registryPath = join(dataDir, "registry.sqlite");
  const registry = Registry.open(registryPath);
  registry.createAgent({
    displayName: "Assistant",
    instructions: "Answer.",
    modelId: "fixture:model",
  });
  registry.close();

  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      join(import.meta.dir, "..", "scripts", "registry-continuity.ts"),
      registryPath,
    ],
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe(
    registryContinuityDigest(registryPath),
  );
});

test("rejects a deployment when effective registry configuration changed", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-continuity-assert-"));
  roots.push(dataDir);
  const registryPath = join(dataDir, "registry.sqlite");
  const registry = Registry.open(registryPath);
  const agent = registry.createAgent({
    displayName: "Assistant",
    instructions: "Answer.",
    modelId: "fixture:model",
  });
  const expectedDigest = registryContinuityDigest(registryPath);
  registry.updateAgent(agent.agentId, agent.revision, {
    instructions: "Answer differently.",
  });
  registry.close();

  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      join(import.meta.dir, "..", "scripts", "registry-continuity.ts"),
      registryPath,
      expectedDigest,
    ],
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(
    "effective registry configuration changed during deployment",
  );
});

test("R6-1: sharing is part of the snapshot and survives the v70 -> v71 upgrade with an identical digest", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-continuity-v70-"));
  roots.push(dataDir);
  const registryPath = join(dataDir, "registry.sqlite");
  const registry = Registry.open(registryPath);
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "DingTalk", clientId: "app-1", robotCode: "robot-1", secretRef: "dingtalk/c1", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  registry.setInstallationSharedMcp(installation.installationId, [{
    serverId: "crm", tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "write" }], fingerprint: "fp", confirmedAt: 42,
  }], installation.revision);
  const shared = registryContinuitySnapshot(registryPath).installations[0]!;
  expect(shared.shareSource!.accountId).toBeNull();
  expect(shared.shareSource!.mcp[0]!.tools.map(tool => [tool.name, tool.confirmedLevel])).toEqual([["lookup", "read"], ["submit", "write"]]);
  registry.close();

  // back to a v70 database: only the legacy columns carry the share
  const legacy = new Database(registryPath);
  legacy.exec("ALTER TABLE installations DROP COLUMN share_source_json; UPDATE schema_meta SET version=70 WHERE singleton=1;");
  legacy.close();
  const beforeUpgrade = registryContinuityDigest(registryPath);
  const legacySnapshot = registryContinuitySnapshot(registryPath).installations[0]!.shareSource;
  expect(legacySnapshot!.mcp[0]!.tools).toEqual(shared.shareSource!.mcp[0]!.tools); // the old columns fold into the same shape
  Registry.open(registryPath).close();
  expect(registryContinuityDigest(registryPath)).toBe(beforeUpgrade);
  expect(registryContinuitySnapshot(registryPath).installations[0]!.shareSource).toEqual(legacySnapshot);
});

test("GitLab shared-only legacy data retains its routing flag and continuity digest on migration", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-continuity-v70-"));
  roots.push(dataDir);
  const registryPath = join(dataDir, "registry.sqlite");
  const registry = Registry.open(registryPath);
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "DingTalk", clientId: "app-1", robotCode: "robot-1", secretRef: "dingtalk/c1", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  registry.setInstallationSharedMcp(installation.installationId, [{
    serverId: "crm", tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "write" }], fingerprint: "fp", confirmedAt: 42,
  }], installation.revision);
  const shared = registryContinuitySnapshot(registryPath).installations[0]!;
  expect(shared.shareSource!.accountId).toBeNull();
  expect(shared.shareSource!.mcp[0]!.tools.map(tool => [tool.name, tool.confirmedLevel])).toEqual([["lookup", "read"], ["submit", "write"]]);
  registry.close();

  // back to a v70 database: only the legacy columns carry the share
  const legacy = new Database(registryPath);
  legacy.exec("ALTER TABLE installations DROP COLUMN share_source_json; UPDATE installations SET group_share_mode='mcp_shared_only'; UPDATE schema_meta SET version=70 WHERE singleton=1;");
  legacy.close();
  const beforeUpgrade = registryContinuityDigest(registryPath);
  const legacySnapshot = registryContinuitySnapshot(registryPath).installations[0]!.shareSource;
  expect(legacySnapshot).toMatchObject({ sharedOnly: true });
  expect(legacySnapshot!.mcp[0]!.tools).toEqual(shared.shareSource!.mcp[0]!.tools); // the old columns fold into the same shape
  Registry.open(registryPath).close();
  expect(registryContinuityDigest(registryPath)).toBe(beforeUpgrade);
  expect(registryContinuitySnapshot(registryPath).installations[0]!.shareSource).toEqual(legacySnapshot);
});


test("additive workspace history initializes without changing existing identities or continuity", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-workspace-history-upgrade-"));
  roots.push(dataDir);
  const path = join(dataDir, "registry.sqlite");
  const original = Registry.open(path);
  const agent = original.createAgent({ displayName: "Existing", instructions: "Preserve state", modelId: "fixture:model" });
  original.createConnection({ connectionId: "legacy", displayName: "Legacy", clientId: "app", robotCode: "robot", secretRef: "legacy/secret", secretGeneration: 1 });
  original.discover({ provider: "dingtalk", connectionId: "legacy", conversationId: "group", conversationKind: "group", displayName: "Group", seenAt: 1 });
  const installation = original.bindGroup("legacy", "group", agent.agentId, null);
  original.close();
  const old = new Database(path);
  old.exec("DROP TABLE installation_workspace_history");
  old.close();
  const before = registryContinuityDigest(path);
  const readonly = Registry.openReadOnly(path)!;
  expect(readonly.listInstallationWorkspaces(installation.installationId)).toEqual([{ installationId: installation.installationId, workspaceId: installation.workspaceId }]);
  expect(readonly.installationWorkspaceAtEpoch(installation.installationId, 1)?.workspaceId).toBe(installation.workspaceId);
  readonly.close();
  const upgraded = Registry.open(path);
  expect(upgraded.getInstallation(installation.installationId)).toEqual(installation);
  expect(registryContinuityDigest(path)).toBe(before);
  const other = upgraded.createAgent({ displayName: "New", instructions: "Independent", modelId: "fixture:model" });
  const rebound = upgraded.rebindInstallation(installation.installationId, other.agentId, installation.revision);
  upgraded.close();
  const reopened = Registry.openReadOnly(path)!;
  expect(reopened.installationWorkspaceAtEpoch(installation.installationId, 1)?.workspaceId).toBe(installation.workspaceId);
  expect(reopened.installationWorkspaceAtEpoch(installation.installationId, rebound.bindingEpoch)?.workspaceId).toBe(rebound.workspaceId);
  expect(reopened.listInstallationWorkspaces(installation.installationId)).toHaveLength(2);
  reopened.close();
});
