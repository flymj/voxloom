import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCreateSchema, providerSchema, type Provider } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";
import type { TargetRegistry } from "../src/ops/target-registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-board-channel-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path);
  cleanups.push(() => registry.close());
  return { root, path, registry };
}

function connection(registry: Registry, provider: Provider, suffix: string) {
  return registry.createConnection({
    provider, displayName: `Fixture ${suffix}`, clientId: `fixture-${suffix}`,
    robotCode: `fixture-${suffix}`, secretRef: `synthetic/${suffix}`, secretGeneration: 1,
  });
}

function discover(registry: Registry, provider: Provider, connectionId: string, conversationId: string) {
  registry.discover({ provider, connectionId, conversationId, conversationKind: "direct", displayName: "Fixture", seenAt: 1 });
}

test("board is an explicit provider without changing the existing provider identities", () => {
  expect(providerSchema.safeParse("board").success).toBe(true);
  for (const provider of ["dingtalk", "feishu", "workbench", "pzone", "chat"] as const) {
    expect(providerSchema.parse(provider)).toBe(provider);
  }
  expect(providerSchema.safeParse("untrusted-provider").success).toBe(false);
});

test("exec is an orthogonal capability with a three-capability ceiling", () => {
  const base = { displayName: "Execution", modelId: "fixture:model" };
  expect(agentCreateSchema.safeParse({ ...base, capabilityPacks: ["exec"] }).success).toBe(true);
  expect(agentCreateSchema.safeParse({ ...base, capabilityPacks: ["assistant", "coding", "exec"] }).success).toBe(true);
  expect(agentCreateSchema.safeParse({ ...base, capabilityPacks: ["exec", "exec"] }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ ...base, capabilityPacks: ["assistant", "coding", "exec", "other"] }).success).toBe(false);
});

test("a board connection and binding are separate from a conversation using the same Agent", () => {
  const { registry } = fixture();
  const agent = registry.createAgent({ displayName: "Shared definition", modelId: "fixture:model" });
  let board: ReturnType<Registry["createConnection"]> | undefined;
  expect(() => { board = connection(registry, "board" as Provider, "board"); }).not.toThrow();
  const chat = connection(registry, "chat", "chat");
  const conversationId = "same-visible-task-name";
  discover(registry, "board" as Provider, board!.connectionId, conversationId);
  discover(registry, "chat", chat.connectionId, conversationId);
  const boardBinding = registry.bindGroup(board!.connectionId, conversationId, agent.agentId, null);
  const chatBinding = registry.bindGroup(chat.connectionId, conversationId, agent.agentId, null);
  expect(boardBinding.provider).toBe("board");
  expect(boardBinding.agentId).toBe(chatBinding.agentId);
  expect(boardBinding.installationId).not.toBe(chatBinding.installationId);
  expect(boardBinding.workspaceId).not.toBe(chatBinding.workspaceId);
  expect(registry.findInstallation("board" as Provider, board!.connectionId, conversationId)?.installationId).toBe(boardBinding.installationId);
  expect(registry.findInstallation("chat", board!.connectionId, conversationId)).toBeNull();
  const unbound = registry.unbindInstallation(boardBinding.installationId, boardBinding.revision);
  const rebound = registry.bindGroup(board!.connectionId, conversationId, agent.agentId, unbound.revision);
  expect(rebound.bindingEpoch).toBeGreaterThan(boardBinding.bindingEpoch);
  expect(registry.getInstallation(chatBinding.installationId)).toEqual(chatBinding);
});

test("exec-only Agents may bind to a board without acquiring a repository", () => {
  const { registry } = fixture();
  const parsed = agentCreateSchema.safeParse({ displayName: "Ops only", modelId: "fixture:model", capabilityPacks: ["exec"] });
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const agent = registry.createAgent(parsed.data);
  const board = connection(registry, "board" as Provider, "exec-board");
  discover(registry, "board" as Provider, board.connectionId, "ops");
  const binding = registry.bindGroup(board.connectionId, "ops", agent.agentId, null);
  expect(binding.agentId).toBe(agent.agentId);
  expect(binding.provider).toBe("board");
  expect(binding.codingWorkspaceId).toBeNull();
  expect(binding.repositoryBindings).toEqual([]);
  expect(registry.getAgent(agent.agentId)?.capabilityPacks).toEqual(["exec"]);
});

test("registry migration exposes persistent shared execution targets without changing Agent revisions", () => {
  const { path, registry } = fixture();
  const factory = (registry as unknown as { executionTargets?: () => TargetRegistry }).executionTargets;
  expect(factory).toBeFunction();
  if (!factory) return;
  const targets = factory.call(registry);
  const first = registry.createAgent({ displayName: "First", modelId: "fixture:model" });
  const second = registry.createAgent({ displayName: "Second", modelId: "fixture:model" });
  const target = targets.createTarget({
    targetId: "lab-one", displayName: "Lab", transport: "ssh", host: "localhost",
    user: "fixture", credentialRef: "credential:synthetic-key", knownHostsRef: "knownhosts:synthetic",
    defaultCwd: "/srv/fixture", enforcement: "supervised",
  });
  targets.bind({ agentId: first.agentId, targetId: target.targetId });
  targets.bind({ agentId: second.agentId, targetId: target.targetId });
  expect(targets.listBindings({ targetId: target.targetId })).toHaveLength(2);
  expect(registry.getAgent(first.agentId)?.revision).toBe(first.revision);
  expect(registry.getAgent(second.agentId)?.revision).toBe(second.revision);
  expect(targets.getPublicTarget(target.targetId)).not.toHaveProperty("credentialRef");
  const reopened = Registry.open(path);
  try {
    const otherFactory = (reopened as unknown as { executionTargets: () => TargetRegistry }).executionTargets;
    expect(otherFactory.call(reopened).getTarget(target.targetId)).toEqual(target);
    expect(otherFactory.call(reopened).listBindings({ targetId: target.targetId })).toHaveLength(2);
  } finally { reopened.close(); }
});

test("the board provider migration preserves old connection identities and data", () => {
  const { path, registry } = fixture();
  expect(registry.schemaVersion()).toBeGreaterThan(53);
  const original = connection(registry, "dingtalk", "retained");
  // Reconstruct only the changed v53 CHECK constraint while retaining the rest
  // of the fully initialized historical schema and actual old-provider rows.
  const db = new Database(path);
  try {
    const row = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='connections'").get() as { sql: string };
    const legacySql = row.sql.replace(/,\s*'board'/u, "");
    expect(legacySql).not.toBe(row.sql);
    expect(legacySql).not.toContain("'board'");
    db.transaction(() => {
      db.exec("ALTER TABLE connections RENAME TO connections_before_fixture");
      db.exec(legacySql);
      db.exec("INSERT INTO connections SELECT * FROM connections_before_fixture");
      db.exec("DROP TABLE connections_before_fixture");
      db.exec("UPDATE schema_meta SET version=53 WHERE singleton=1");
    })();
  } finally { db.close(); }
  const reopened = Registry.open(path);
  try {
    expect(reopened.schemaVersion()).toBeGreaterThan(53);
    expect(reopened.getConnection(original.connectionId)).toEqual(original);
    expect(() => connection(reopened, "board" as Provider, "after-upgrade")).not.toThrow();
  } finally { reopened.close(); }
});
