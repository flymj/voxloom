import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fixture from "./memory-eval/fixtures/production-three-account-continuity.json";
import { ExecutorWorkspaceBindings } from "../src/executor/workspace-bindings.ts";
import { personalMemoryIdentity } from "../src/knowledge/personal-memory.ts";
import { planForegroundMemory, renderMemorySections } from "../src/knowledge/memory-profile.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];
const managers: WorkspaceManager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const actor = { actorId: null, role: "operator" as const, via: "cli" as const };
const NOW = 1_800_000_000_000;

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-memory-continuity-")));
  roots.push(root);
  const manager = new WorkspaceManager(join(root, "canonical-memory"));
  managers.push(manager);
  const scopes = new Map(fixture.scopes.map(scope => [scope.id, {
    installationId: crypto.randomUUID(), workspaceId: crypto.randomUUID(),
  }]));
  for (const scope of fixture.scopes) {
    const store = manager.open(scopes.get(scope.id)!);
    for (const status of ["pending", "active", "forgotten", "rejected"] as const) {
      for (let n = 0; n < scope[status]; n++) {
        const result = store.memory().create({ origin: "operator", learning: null,
          sourceRuntimeRunId: `${scope.id}:${status}:${n}`,
          title: `Synthetic ${status} ${n}`, content: `Synthetic ${scope.id} ${status} entry ${n}.`,
          ...(status === "active" ? { activate: { tier: "confirmed" as const, actor, use: "retrieval" as const } } : {}),
          createdAt: NOW,
        });
        if (result.outcome !== "created" && result.outcome !== "existing") throw Error("Synthetic memory seed refused");
        if (status === "rejected") store.memory().reject(result.entry.candidateId, result.entry.revision, actor, NOW);
        const shape = scope as typeof scope & { activeTiers?: string[]; expiredPending?: number; expiredActive?: number };
        if (status === "active" && shape.activeTiers) {
          const tier = shape.activeTiers[n]!;
          const expiresAt = n >= scope.active - (shape.expiredActive ?? 0) ? NOW - 1 : tier === "observation" ? NOW + 10_000 : null;
          // Restore a historical snapshot shape only inside this disposable fixture. The public create API
          // intentionally cannot mint legacy_auto, and tier/expiry must survive migration without promotion.
          const db = new Database(store.paths.database);
          db.query("UPDATE dynamic_candidates SET tier=?,use='retrieval',expires_at=? WHERE candidate_id=?")
            .run(tier, expiresAt, result.entry.candidateId);
          db.close();
        }
        if (status === "pending" && n < (shape.expiredPending ?? 0)) {
          const db = new Database(store.paths.database);
          db.query("UPDATE dynamic_candidates SET expires_at=? WHERE candidate_id=?").run(NOW - 1, result.entry.candidateId);
          db.close();
        }
        if (status === "forgotten") {
            // Historical source rows can predate tombstone bookkeeping. Seed only this local disposable fixture;
            // production readers below must retain that legacy state rather than reactivate it during migration.
            const db = new Database(store.paths.database);
            db.query("UPDATE dynamic_candidates SET status='forgotten',content='',title='' WHERE candidate_id=?").run(result.entry.candidateId);
            db.close();
        }
      }
    }
  }
  return { root, manager, scopes };
}

function snapshot(path: string) {
  const db = new Database(path, { readonly: true, create: false });
  try {
    const rows = db.query("SELECT * FROM dynamic_candidates ORDER BY candidate_id").all();
    const states = Object.fromEntries(db.query("SELECT status,COUNT(*) count FROM dynamic_candidates GROUP BY status").all()
      .map(row => [(row as any).status, (row as any).count]));
    return { sha256: hash(JSON.stringify(rows)), states,
      tombstones: (db.query("SELECT COUNT(*) count FROM memory_tombstones").get() as { count: number }).count };
  } finally { db.close(); }
}

test("observed legacy DM memories survive file-workspace adoption without creating empty personal stores", () => {
  const w = world();
  const executor = join(w.root, "executor");
  mkdirSync(executor);
  const bindings = new ExecutorWorkspaceBindings(executor);
  try {
    for (const account of fixture.accounts) {
      const identity = w.scopes.get(account.directScope)!;
      const store = w.manager.open(identity);
      const before = snapshot(store.paths.database);
      const legacy = join(executor, "workspaces", "personal", `session-${account.id}`);
      mkdirSync(legacy, { recursive: true });
      bindings.adopt({ version: 1, accountId: account.id, agentOwnerId: "platform", agentId: "shared-agent", contextKey: hash(account.directScope) }, legacy);
      expect(snapshot(store.paths.database)).toEqual(before);
      expect(store.memoryScopeKind()).toBe("group");
      expect(existsSync(join(store.paths.root, "personal-memory-scope.json"))).toBe(false);
      expect(existsSync(join(w.root, "resource-workspaces", "personal-memory"))).toBe(false);
    }
  } finally { bindings.close(); }
});

test("reopening source stores preserves lifecycle rows and never retrieves forgotten, rejected or pending text", () => {
  const w = world();
  const before = new Map([...w.scopes].map(([id, identity]) => [id, snapshot(w.manager.open(identity).paths.database)]));
  w.manager.close();
  const reopened = new WorkspaceManager(join(w.root, "canonical-memory"));
  managers.push(reopened);
  for (const scope of fixture.scopes) {
    const store = reopened.open(w.scopes.get(scope.id)!);
    expect(snapshot(store.paths.database)).toEqual(before.get(scope.id)!);
    expect(snapshot(store.paths.database).tombstones).toBe(scope.tombstones);
    expect(snapshot(store.paths.database).states).toEqual(Object.fromEntries(
      (["pending", "active", "forgotten", "rejected"] as const).filter(status => scope[status] > 0).map(status => [status, scope[status]]),
    ));
    const active = store.memory().listVisible(NOW, ["active"]);
    expect(active).toHaveLength(scope.active - ((scope as typeof scope & { expiredActive?: number }).expiredActive ?? 0));
    const text = renderMemorySections({ profile: [], retrieval: active, settings: {} }).join("\n");
    for (const forbidden of [" pending entry ", " forgotten entry ", " rejected entry "]) expect(text).not.toContain(forbidden);
    if (scope.active > 0) expect(text).toContain("MEMORY_RETRIEVAL");
    expect(text).not.toContain("MEMORY_PROFILE");
  }
});

test("linked-account history and shared group references preserve source identity instead of cloning private memory", () => {
  const w = world();
  const linked = fixture.accounts.find(account => "linkedSource" in account)!;
  expect(personalMemoryIdentity(linked.id, "shared-agent")).not.toEqual(personalMemoryIdentity(linked.linkedSource!, "shared-agent"));
  const shared = fixture.sharedReferences;
  const first = w.manager.open(w.scopes.get(shared["account-b"])!);
  const second = w.manager.open(w.scopes.get(shared["account-c"])!);
  expect(first).toBe(second);
  expect(first.memory().list()).toHaveLength(34);
  expect(w.manager.open(w.scopes.get("direct-b")!).memory().list()).toHaveLength(0);
  expect(w.manager.open(w.scopes.get("direct-c")!).paths.database).not.toBe(first.paths.database);
});


test("adoption and reopening retain mixed legacy tiers, retrieval use and expiration boundaries", () => {
  const w = world();
  const identity = w.scopes.get("historical-mixed-tiers")!;
  const store = w.manager.open(identity);
  const before = snapshot(store.paths.database);
  const prior = store.memory().list().map(entry => ({ id: entry.candidateId, tier: entry.tier, use: entry.use, expiresAt: entry.expiresAt }));
  const executor = join(w.root, "mixed-executor");
  const legacy = join(executor, "workspaces", "personal", "historical-context");
  mkdirSync(legacy, { recursive: true });
  const bindings = new ExecutorWorkspaceBindings(executor);
  try {
    bindings.adopt({ version: 1, accountId: "account-c", agentOwnerId: "platform", agentId: "shared-agent", contextKey: hash("mixed-group") }, legacy);
  } finally { bindings.close(); }
  expect(snapshot(store.paths.database)).toEqual(before);
  w.manager.close();
  const reopened = new WorkspaceManager(join(w.root, "canonical-memory"));
  managers.push(reopened);
  const restored = reopened.open(identity);
  expect(snapshot(restored.paths.database)).toEqual(before);
  expect(restored.memory().list().map(entry => ({ id: entry.candidateId, tier: entry.tier, use: entry.use, expiresAt: entry.expiresAt }))).toEqual(prior);
  expect(restored.memory().list().filter(entry => entry.status === "pending" && entry.expiresAt! < NOW)).toHaveLength(2);
  const active = restored.memory().listVisible(NOW, ["active"]);
  expect(active.map(entry => entry.tier).sort()).toEqual(["confirmed", "legacy_auto", "observation"]);
  const plan = planForegroundMemory({ entries: restored.memory().list(), retrieval: restored.memory().list(), senderId: "synthetic-member", now: NOW });
  expect(plan.selection).toHaveLength(3);
  expect(plan.selection.every(item => item.channel === "retrieval")).toBe(true);
  const rendered = renderMemorySections({ profile: [], retrieval: active, settings: {} }).join("\n");
  expect(rendered).not.toContain("MEMORY_PROFILE");
  expect(restored.memory().listVisible(NOW + 10_001, ["active"]).map(entry => entry.tier).sort()).toEqual(["confirmed", "legacy_auto"]);
  expect(snapshot(restored.paths.database)).toEqual(before);
});
