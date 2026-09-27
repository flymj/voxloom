import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REGISTRY_SCHEMA_VERSION, Registry, RevisionConflictError } from "../src/storage/registry.ts";
import { registryContinuityDigest, registryContinuitySnapshot } from "../src/deploy/registry-continuity.ts";

const roots: string[] = [];
const handles: Registry[] = [];
afterEach(() => {
  for (const registry of handles.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-multi-bindings-")));
  roots.push(root);
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path); handles.push(registry);
  const agent = registry.createAgent({ displayName: "Builder", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  for (const conversationId of ["g1", "g2"]) registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: conversationId, seenAt: 1 });
  const repositories = ["alpha", "bravo", "charlie"].map(name => {
    const rootPath = join(root, name); mkdirSync(rootPath);
    return registry.createCodingWorkspace({ displayName: name, rootPath });
  });
  const [a, b, c] = repositories;
  return { registry, root, path, agent, a: a!, b: b!, c: c! };
}

describe("conversation repository bindings", () => {
  test("persists ordered bindings and reads the default through every installation lookup", () => {
    const { registry, agent, a, b } = fixture();
    const installation = registry.bindGroup("c1", "g1", agent.agentId, null, {
      repositoryBindings: [
        { codingWorkspaceId: a.codingWorkspaceId, accessMode: "read_only" },
        { codingWorkspaceId: b.codingWorkspaceId, isDefault: true },
      ],
    });
    expect(installation.codingWorkspaceId).toBe(b.codingWorkspaceId);
    expect(installation.repositoryBindings).toEqual([
      { bindingId: expect.any(String), codingWorkspaceId: a.codingWorkspaceId, ordinal: 0, revision: 1, accessMode: "read_only", isDefault: false },
      { bindingId: expect.any(String), codingWorkspaceId: b.codingWorkspaceId, ordinal: 1, revision: 1, accessMode: "controlled_write", isDefault: true },
    ]);
    for (const binding of installation.repositoryBindings) expect(binding.bindingId).toMatch(/^[0-9a-f-]{36}$/);
    expect(registry.getInstallation(installation.installationId)).toEqual(installation);
    expect(registry.findInstallation("dingtalk", "c1", "g1")).toEqual(installation);
    expect(registry.listInstallations()).toEqual([installation]);
  });

  test("preserves IDs for retained members, increments mode revisions and renews IDs after revocation", () => {
    const { registry, agent, a, b } = fixture();
    let current = registry.bindGroup("c1", "g1", agent.agentId, null, {
      repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, isDefault: true }, { codingWorkspaceId: b.codingWorkspaceId }],
    });
    const original = current.repositoryBindings;
    current = registry.rebindInstallation(current.installationId, agent.agentId, current.revision, {
      repositoryBindings: [{ codingWorkspaceId: b.codingWorkspaceId, isDefault: true }, { codingWorkspaceId: a.codingWorkspaceId, accessMode: "read_only" }],
    });
    expect(current.repositoryBindings[0]).toMatchObject({ bindingId: original[1]!.bindingId, revision: 1, ordinal: 0, isDefault: true });
    expect(current.repositoryBindings[1]).toMatchObject({ bindingId: original[0]!.bindingId, revision: 2, accessMode: "read_only" });
    current = registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, accessMode: "read_only" }] });
    current = registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, accessMode: "read_only", isDefault: true }, { codingWorkspaceId: b.codingWorkspaceId }] });
    expect(current.repositoryBindings[0]!.bindingId).toBe(original[0]!.bindingId);
    expect(current.repositoryBindings[1]!.bindingId).not.toBe(original[1]!.bindingId);
  });

  test("legacy unchanged/omitted scalar preserves a set; changed scalar replaces and null clears", () => {
    const { registry, agent, a, b, c } = fixture();
    let current = registry.bindGroup("c1", "g1", agent.agentId, null, { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, isDefault: true }, { codingWorkspaceId: b.codingWorkspaceId }] });
    const original = current.repositoryBindings;
    current = registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { codingWorkspaceId: a.codingWorkspaceId });
    expect(current.repositoryBindings).toEqual(original);
    current = registry.bindGroup("c1", "g1", agent.agentId, current.revision);
    expect(current.repositoryBindings).toEqual(original);
    current = registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { codingWorkspaceId: c.codingWorkspaceId });
    expect(current.repositoryBindings).toHaveLength(1);
    expect(current.repositoryBindings[0]).toMatchObject({ codingWorkspaceId: c.codingWorkspaceId, isDefault: true, accessMode: "controlled_write" });
    current = registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { codingWorkspaceId: null });
    expect(current.repositoryBindings).toEqual([]);
    expect(current.codingWorkspaceId).toBeNull();
  });

  test("rejects mixed inputs, invalid defaults, duplicate roots, unknown or disabled members atomically", () => {
    const { registry, agent, a, b, root, path } = fixture();
    const current = registry.bindGroup("c1", "g1", agent.agentId, null, { codingWorkspaceId: a.codingWorkspaceId });
    const badInputs = [
      { codingWorkspaceId: a.codingWorkspaceId, repositoryBindings: [] },
      { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId }, { codingWorkspaceId: b.codingWorkspaceId }] },
      { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, isDefault: true }, { codingWorkspaceId: b.codingWorkspaceId, isDefault: true }] },
      { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, isDefault: false }] },
      { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, isDefault: true }, { codingWorkspaceId: a.codingWorkspaceId }] },
      { repositoryBindings: [{ codingWorkspaceId: crypto.randomUUID() }] },
    ];
    for (const options of badInputs) {
      expect(() => registry.rebindInstallation(current.installationId, agent.agentId, current.revision, options)).toThrow();
      expect(registry.getInstallation(current.installationId)).toEqual(current);
    }
    registry.setCodingWorkspaceEnabled(b.codingWorkspaceId, false, b.revision);
    expect(() => registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { repositoryBindings: [{ codingWorkspaceId: b.codingWorkspaceId }] })).toThrow(/active|disabled/i);
    const alias = join(root, "alias"); symlinkSync(a.rootPath, alias);
    const db = new Database(path); const aliasId = crypto.randomUUID();
    db.query("INSERT INTO coding_workspaces VALUES(?,?,?,1,1,1,1)").run(aliasId, "alias", alias); db.close();
    expect(() => registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId, isDefault: true }, { codingWorkspaceId: aliasId }] })).toThrow(/same|duplicate|canonical/i);
    expect(registry.getInstallation(current.installationId)).toEqual(current);
  });

  test("accepts 16 bindings and rejects 17 before changing an installation", () => {
    const { registry, agent, root } = fixture();
    const repositories = Array.from({ length: 17 }, (_, ordinal) => {
      const rootPath = join(root, `bounded-${ordinal}`); mkdirSync(rootPath);
      const repository = registry.createCodingWorkspace({ displayName: String(ordinal), rootPath });
      return { codingWorkspaceId: repository.codingWorkspaceId, isDefault: ordinal === 0 };
    });
    const current = registry.bindGroup("c1", "g1", agent.agentId, null, { repositoryBindings: repositories.slice(0, 16) });
    expect(current.repositoryBindings).toHaveLength(16);
    expect(() => registry.rebindInstallation(current.installationId, agent.agentId, current.revision,
      { repositoryBindings: repositories })).toThrow(/16|too many|limit/i);
    expect(registry.getInstallation(current.installationId)).toEqual(current);
  });

  test("rejects malformed binding modes and defaults without changing state", () => {
    const { registry, agent, a } = fixture();
    const current = registry.bindGroup("c1", "g1", agent.agentId, null);
    const invalid: unknown[] = [null, {}, [null], [{ codingWorkspaceId: a.codingWorkspaceId, accessMode: "full_access" }],
      [{ codingWorkspaceId: a.codingWorkspaceId, accessMode: null }],
      [{ codingWorkspaceId: a.codingWorkspaceId, isDefault: "true" }], [{ codingWorkspaceId: 123 }]];
    for (const repositoryBindings of invalid) {
      expect(() => registry.rebindInstallation(current.installationId, agent.agentId, current.revision,
        { repositoryBindings: repositoryBindings as never })).toThrow();
      expect(registry.getInstallation(current.installationId)).toEqual(current);
    }
  });

  test("CAS failure cannot mutate membership or binding identities", () => {
    const { registry, agent, a, b } = fixture();
    const current = registry.bindGroup("c1", "g1", agent.agentId, null, { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId }] });
    const updated = registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { repositoryBindings: [{ codingWorkspaceId: b.codingWorkspaceId }] });
    expect(() => registry.rebindInstallation(current.installationId, agent.agentId, current.revision, { repositoryBindings: [{ codingWorkspaceId: a.codingWorkspaceId }] })).toThrow(RevisionConflictError);
    expect(registry.getInstallation(current.installationId)).toEqual(updated);
  });

  test("migration backfills schema 38 singletons and preserves empty and disabled historical bindings", () => {
    const { registry, agent, a, path } = fixture();
    const bound = registry.bindGroup("c1", "g1", agent.agentId, null, { codingWorkspaceId: a.codingWorkspaceId });
    const empty = registry.bindGroup("c1", "g2", agent.agentId, null);
    registry.setCodingWorkspaceEnabled(a.codingWorkspaceId, false, a.revision);
    handles.splice(handles.indexOf(registry), 1); registry.close();
    const db = new Database(path); db.exec("DROP TABLE IF EXISTS installation_repository_bindings; UPDATE schema_meta SET version=38"); db.close();
    const before = registryContinuityDigest(path);
    const reopened = Registry.open(path); handles.push(reopened);
    expect(reopened.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(reopened.getInstallation(bound.installationId)?.repositoryBindings).toEqual([{
      bindingId: expect.any(String), codingWorkspaceId: a.codingWorkspaceId, ordinal: 0, revision: 1, accessMode: "controlled_write", isDefault: true,
    }]);
    expect(reopened.getInstallation(empty.installationId)?.repositoryBindings).toEqual([]);
    expect(registryContinuityDigest(path)).toBe(before);
    expect(registryContinuitySnapshot(path).installations[0]).toHaveProperty("repositoryBindings");
  });
});

describe("canonical repository lease sets", () => {
  test("acquires sorted canonical identities atomically across conversations and aliases", () => {
    const { registry, root, a, b, c, path } = fixture();
    const alias = join(root, "repo-alias"); symlinkSync(a.rootPath, alias);
    const second = Registry.open(path); handles.push(second);
    const leases = registry.acquireCodingRepositoryLeases({ repositoryIdentities: [b.rootPath, alias, a.rootPath], owner: "conversation-a:run", now: 100, leaseMs: 100 });
    expect(leases?.map(item => item.repositoryIdentity)).toEqual([a.rootPath, b.rootPath].sort());
    expect(second.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath, c.rootPath], owner: "conversation-b:run", now: 150, leaseMs: 100 })).toBeNull();
    expect(second.acquireCodingRepositoryLeases({ repositoryIdentities: [c.rootPath], owner: "third", now: 150, leaseMs: 100 })).toHaveLength(1);
    expect(second.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath, b.rootPath], owner: "conversation-b:run", now: 200, leaseMs: 100 })).toHaveLength(2);
  });

  test("renewal requires every live owned lease; stale owners cannot release a replacement", () => {
    const { registry, a, b } = fixture();
    const ids = [a.rootPath, b.rootPath];
    const args = { repositoryIdentities: ids, owner: "first", now: 100, leaseMs: 100 };
    registry.acquireCodingRepositoryLeases(args);
    expect(registry.renewCodingRepositoryLeases({ ...args, owner: "other", now: 150 })).toBeNull();
    expect(registry.renewCodingRepositoryLeases({ ...args, now: 150 })?.every(item => item.leaseUntil === 250)).toBe(true);
    registry.releaseCodingRepositoryLeases({ repositoryIdentities: [b.rootPath], owner: "first" });
    expect(registry.renewCodingRepositoryLeases({ ...args, now: 200 })).toBeNull();
    expect(registry.acquireCodingRepositoryLeases({ ...args, owner: "second", now: 250 })).toHaveLength(2);
    registry.releaseCodingRepositoryLeases({ repositoryIdentities: ids, owner: "first" });
    expect(registry.acquireCodingRepositoryLeases({ ...args, owner: "third", now: 260 })).toBeNull();
    expect(registry.renewCodingRepositoryLeases({ ...args, owner: "second", now: 350 })).toBeNull();
    registry.releaseCodingRepositoryLeases({ repositoryIdentities: ids, owner: "second" });
    expect(registry.acquireCodingRepositoryLeases({ ...args, owner: "third", now: 350 })).toHaveLength(2);
  });

  test("invalid lease requests do not create locks", () => {
    const { registry, a } = fixture();
    for (const repositoryIdentities of [[], ["relative"], [join(a.rootPath, "missing")]]) {
      expect(() => registry.acquireCodingRepositoryLeases({ repositoryIdentities, owner: "owner", now: 1, leaseMs: 10 })).toThrow();
    }
    expect(() => registry.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath], owner: "", now: 1, leaseMs: 10 })).toThrow();
    expect(() => registry.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath], owner: "owner", now: 1, leaseMs: 0 })).toThrow();
    expect(registry.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath], owner: "owner", now: 1, leaseMs: 10 })).toHaveLength(1);
  });
});
