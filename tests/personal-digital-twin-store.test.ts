import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinService } from "../src/accounts/personal-tools/digital-twin/service.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const identity = { ownerAccountId: A, organizationId: "org", subjectId: "subject", generation: 1 };
test("selection is explicit, scoped, expiring and durable with optimistic updates", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    let store = control.digitalTwins();
    const service = new TwinService(store, { list: () => [{ ownerAccountId: A, agentId: "own" }, { ownerAccountId: B, agentId: "foreign" }] });
    expect(() => service.saveConfig(A, { agentId: "foreign", identity }, 0)).toThrow();
    expect(() => service.saveConfig(A, { agentId: "disabled", identity }, 0)).toThrow();
    const config = service.saveConfig(A, { agentId: "own", identity }, 0);
    expect(config).toMatchObject({ enabled: false, revision: 1 });
    expect(() => service.saveConfig(A, { agentId: "own", identity }, 0)).toThrow();
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Team" }], 1000);
    expect(store.listGroups(A)).toEqual([]);
    expect(() => store.selectGroups(identity, ["forged"], 1001)).toThrow();
    expect(() => store.selectGroups({ ...identity, ownerAccountId: B }, [candidate!.id], 1001)).toThrow();
    expect(() => store.selectGroups({ ...identity, generation: 2 }, [candidate!.id], 1001)).toThrow();
    expect(() => store.selectGroups(identity, [candidate!.id], 601000)).toThrow();
    const [fresh] = store.saveCandidates(identity, [{ conversationId: "room", name: "Team" }], 2000);
    expect(() => store.selectGroups(identity, [candidate!.id], 2001)).toThrow();
    const [group] = store.selectGroups(identity, [fresh!.id], 2001);
    expect(group).toMatchObject({ enabled: false, replyMode: "approval", revision: 1 });
    expect(store.listGroups(B)).toEqual([]);
    expect(() => store.updateGroup(B, group!.id, { enabled: true }, 1)).toThrow();
    const updated = store.updateGroup(A, group!.id, { enabled: true }, 1);
    expect(updated.revision).toBe(2);
    expect(() => store.updateGroup(A, group!.id, { enabled: false }, 1)).toThrow();
    control.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    store = control.digitalTwins();
    expect(store.getConfig(A)).toEqual(config);
    expect(store.listGroups(A)).toEqual([updated]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("share snapshots preserve confirmed levels and identity changes revoke old selections", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-scope-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const store = control.digitalTwins();
    store.saveConfig(A, { agentId: "own", identity }, 0);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Team" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    const shareScope = { plugins: [{ pluginId: "dws", confirmedLevel: "read" as const, requestedLevel: "write" as const }],
      mcp: [{ serverId: "server", fingerprint: "upstream", tools: [{ name: "tool", level: "write" as const, requestedLevel: "write" as const, confirmedLevel: "read" as const }] }],
      confirmations: [], skills: { items: [{ kind: "skill" as const, name: "deploy" }], maxLevel: "high" as const } };
    const updated = store.updateGroup(A, group!.id, { enabled: true, shareScope }, 1);
    expect(updated.shareScope).toMatchObject(shareScope);
    expect(updated.shareScope.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    shareScope.plugins[0]!.pluginId = "changed";
    expect(store.listGroups(A)[0]!.shareScope.plugins[0]!.pluginId).toBe("dws");
    store.saveConfig(A, { agentId: "own", identity: { ...identity, generation: 2 } }, 1);
    expect(() => store.selectGroups(identity, [candidate!.id], 3)).toThrow();
    expect(store.listGroups(A)[0]).toMatchObject({ enabled: false, shareScope: { plugins: [], mcp: [] } });
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("v26 migration adds twin tables while retaining existing data", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-migration-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    control.close();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE twin_configs; CREATE TABLE twin_sentinel(value TEXT); INSERT INTO twin_sentinel VALUES('kept'); PRAGMA user_version=26;");
    db.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    expect(control.digitalTwins().getConfig(A)).toBeNull();
    const check = new Database(join(path, "control/personal-tools.sqlite"));
    expect(check.query("SELECT value FROM twin_sentinel").get()).toEqual({ value: "kept" });
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 27 });
    check.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
