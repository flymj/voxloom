import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { agentDraft, emptyAgentDraft, parseAgent, saveAgent, validateAgentSelection } from "../src/admin/console/client/features/agents/model.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-backup-"));
  const file = join(root, "registry.sqlite"), registry = Registry.open(file);
  cleanup.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  return { registry, file, root };
}

test("v86 migration preserves existing Agents and revisions with no backup", () => {
  const { registry, file } = fixture();
  const agent = registry.createAgent({ displayName: "Old", modelId: "primary" });
  const old = new Database(file);
  old.exec("ALTER TABLE agents DROP COLUMN backup_model_id; ALTER TABLE agent_revisions DROP COLUMN backup_model_id; UPDATE schema_meta SET version=86 WHERE singleton=1"); old.close();
  expect(Registry.openReadOnly(file)).toBeNull();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getAgent(agent.agentId)?.backupModelId).toBeNull();
    expect(upgraded.getAgentRevision(agent.agentId, 1)?.backupModelId).toBeNull();
  } finally { upgraded.close(); }
});

test("disabled backup references block model and provider removal, including catalog refresh", async () => {
  const { registry, root } = fixture(), paths = resolvePaths(root);
  const agent = registry.createAgent({ displayName: "A", modelId: "primary", backupModelId: "backup" });
  registry.setAgentEnabled(agent.agentId, false, agent.revision);
  const calls: string[] = [], workspaces = new WorkspaceManager(join(root, "workspaces"));
  const admin = new AdminService({ registry, paths, workspaces, credentials: CredentialStore.open(paths.credentialsFile), runtimeConfig: async method => {
    calls.push(method); return { config: { providers: { p: {} }, catalog: { backup: { provider: "p", model: "backup" } } } };
  } });
  try {
    await expect(admin.deleteModel("backup")).rejects.toThrow();
    await expect(admin.deleteModelProvider("p")).rejects.toThrow();
    await expect(admin.importProviderModels("p", true, { syncToken: "s", deleteModelIds: ["backup"] })).rejects.toThrow();
    expect(calls).not.toContain("runtime.config.delete_model");
    expect(calls).not.toContain("runtime.config.delete_provider");
    expect(calls).not.toContain("runtime.config.import_provider_models");
  } finally { workspaces.close(); }
});

test("backup is nullable by default and retained in immutable revision snapshots", () => {
  const { registry } = fixture();
  const first = registry.createAgent({ displayName: "A", modelId: "primary" });
  expect(first.backupModelId).toBeNull();
  const second = registry.updateAgent(first.agentId, first.revision, { backupModelId: "backup" });
  const third = registry.updateAgent(first.agentId, second.revision, { backupModelId: null });
  expect(registry.getAgentRevision(first.agentId, 1)?.backupModelId).toBeNull();
  expect(registry.getAgentRevision(first.agentId, 2)?.backupModelId).toBe("backup");
  expect(registry.getAgent(third.agentId)?.backupModelId).toBeNull();
});

test("same model is rejected and enabling or changing a backup requires confirmation", () => {
  const { registry } = fixture();
  expect(() => registry.createAgent({ displayName: "A", modelId: "primary", backupModelId: "primary" })).toThrow();
  const agent = registry.createAgent({ displayName: "A", modelId: "primary" });
  expect(classifyAgentChange(agent, { ...agent, backupModelId: "backup" }).items).toContainEqual(expect.objectContaining({ field: "backupModelId", tier: "confirm" }));
  expect(classifyAgentChange({ ...agent, backupModelId: "backup" }, agent).items).toContainEqual(expect.objectContaining({ field: "backupModelId", tier: "direct" }));
});

test("editor roundtrips backup and rejects a vanished or primary choice", async () => {
  const draft = { ...emptyAgentDraft(), displayName: "A", instructions: "help", modelId: "primary", backupModelId: "backup" };
  const record = parseAgent({ ...draft, agentId: "a", revision: 1, enabled: true });
  expect(agentDraft(record).backupModelId).toBe("backup");
  const models = { options: [{ id: "primary", label: "P" }, { id: "backup", label: "B" }], efforts: {} };
  expect(validateAgentSelection(draft, models, null)).toBeNull();
  expect(validateAgentSelection({ ...draft, backupModelId: "primary" }, models, record)).toBeString();
  expect(validateAgentSelection(draft, { options: [], efforts: {} }, record)).toBeString();
  let sent: unknown;
  await saveAgent(async (_path, options) => { sent = options?.body; return { ...record, backupModelId: null, revision: 2 }; }, record, { ...draft, backupModelId: null });
  expect(sent).toMatchObject({ expectedRevision: 1, backupModelId: null });
});
