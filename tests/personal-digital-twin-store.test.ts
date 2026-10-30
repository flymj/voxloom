import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { PersonalControlError, PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinService } from "../src/accounts/personal-tools/digital-twin/service.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const identity = { ownerAccountId: A, organizationId: "org", subjectId: "subject", generation: 1 };
test("v30 delivery migration retains existing configuration and queue metadata", () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-v30-")));
  let control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  try {
    const config=control.digitalTwins().saveConfig(A,{agentId:"own",identity},0);control.close();
    const db=new Database(join(path,"control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; PRAGMA user_version=30;");db.close();
    control=PersonalControlStore.open(path,{isUserEnabled:()=>true});expect(control.digitalTwins().getConfig(A)).toEqual(config);
    const migrated=new Database(join(path,"control/personal-tools.sqlite"));
    expect(migrated.query("PRAGMA user_version").get()).toEqual({user_version:31});
    expect(migrated.query("SELECT name FROM sqlite_master WHERE name IN ('twin_drafts','twin_owner_replies','twin_result_facts') ORDER BY name").all()).toEqual([{name:"twin_drafts"},{name:"twin_owner_replies"},{name:"twin_result_facts"}]);migrated.close();
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});
function expectConflict(fn: () => unknown) {
  let error: unknown;
  try { fn(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(PersonalControlError);
  expect(error).toMatchObject({ status: 409, code: "CONFLICT" });
}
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
    expectConflict(() => service.saveConfig(A, { agentId: "own", identity }, 0));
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
    expectConflict(() => store.updateGroup(A, group!.id, { enabled: false }, 1));
    control.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    store = control.digitalTwins();
    expect(store.getConfig(A)).toEqual(config);
    expect(store.listGroups(A)).toEqual([updated]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("same-name candidates require an explicit selection and enroll only the chosen group", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-ambiguous-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const store = control.digitalTwins();
    store.saveConfig(A, { agentId: "own", identity }, 0);
    const candidates = store.saveCandidates(identity, [
      { conversationId: "room-1", name: "Team" },
      { conversationId: "room-2", name: "Team" },
    ], 1000);
    expect(candidates).toHaveLength(2);
    expect(store.listGroups(A)).toEqual([]);
    const selected = store.selectGroups(identity, [candidates[1]!.id], 1001);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({ conversationId: "room-2", name: "Team", enabled: false, replyMode: "approval" });
    expect(store.listGroups(A)).toEqual(selected);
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
    db.exec("DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit;");
    db.exec("DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE twin_configs; CREATE TABLE twin_sentinel(value TEXT); INSERT INTO twin_sentinel VALUES('kept'); DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=26;");
    db.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    expect(control.digitalTwins().getConfig(A)).toBeNull();
    const check = new Database(join(path, "control/personal-tools.sqlite"));
    expect(check.query("SELECT value FROM twin_sentinel").get()).toEqual({ value: "kept" });
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 31 });
    check.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("v27 migration preserves configuration and rolls back all transport tables on failure", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v27-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const config = control.digitalTwins().saveConfig(A, { agentId: "own", identity }, 0);
    const [candidate] = control.digitalTwins().saveCandidates(identity, [{ conversationId: "room", name: "Team" }], 1);
    const [group] = control.digitalTwins().selectGroups(identity, [candidate!.id], 2);
    expect(group).toBeDefined();
    control.close();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit;");
    db.exec("DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; CREATE TABLE twin_context(sentinel TEXT); INSERT INTO twin_context VALUES('kept'); DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=27;");
    db.close();
    expect(() => PersonalControlStore.open(path, { isUserEnabled: () => true })).toThrow();
    const failed = new Database(join(path, "control/personal-tools.sqlite"));
    expect(failed.query("PRAGMA user_version").get()).toEqual({ user_version: 27 });
    expect(failed.query("SELECT sentinel FROM twin_context").get()).toEqual({ sentinel: "kept" });
    expect(failed.query("SELECT name FROM sqlite_master WHERE name IN ('twin_events','twin_triggers')").all()).toEqual([]);
    failed.exec("DROP TABLE twin_context;"); failed.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    expect(control.digitalTwins().getConfig(A)).toEqual(config);
    expect(control.digitalTwins().listGroups(A)).toEqual([group!]);
    const migrated = new Database(join(path, "control/personal-tools.sqlite"));
    expect(migrated.query("PRAGMA user_version").get()).toEqual({ user_version: 31 });
    migrated.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("v28 migration preserves the existing twin configuration and group", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v28-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const config=control.digitalTwins().saveConfig(A,{agentId:"own",identity},0);
    const [candidate]=control.digitalTwins().saveCandidates(identity,[{conversationId:"room",name:"Team"}],1);
    const [group]=control.digitalTwins().selectGroups(identity,[candidate!.id],2);
    control.close();
    const db=new Database(join(path,"control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; ALTER TABLE twin_triggers DROP COLUMN created_at; ALTER TABLE twin_triggers DROP COLUMN agent_id; ALTER TABLE twin_triggers DROP COLUMN scope_fingerprint; ALTER TABLE twin_triggers DROP COLUMN agent_revision;");
    db.exec("DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=28;"); db.close();
    control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
    expect(control.digitalTwins().getConfig(A)).toEqual(config);
    expect(group).toBeDefined(); expect(control.digitalTwins().listGroups(A)).toEqual([group!]);
  } finally { control.close(); rmSync(path,{recursive:true,force:true}); }
});

test("v29 queue migration preserves config, groups, context and pending data and rolls back on schema conflict", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v29-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const store = control.digitalTwins();
    store.saveConfig(A, { agentId: "own", identity }, 0);
    const config = store.saveConfig(A, { agentId: "own", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(A, selected!.id, { enabled: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "preserved" };
    store.ingest(identity, { type: "message", ...event }, "self", 100, 1);
    store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    control.close();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; ALTER TABLE twin_triggers DROP COLUMN created_at; ALTER TABLE twin_triggers DROP COLUMN agent_id; ALTER TABLE twin_triggers DROP COLUMN scope_fingerprint; ALTER TABLE twin_triggers DROP COLUMN agent_revision; CREATE TABLE twin_trigger_history(sentinel TEXT); INSERT INTO twin_trigger_history VALUES('kept'); PRAGMA user_version=29;");
    db.close();
    expect(() => PersonalControlStore.open(path, { isUserEnabled: () => true })).toThrow();
    const failed = new Database(join(path, "control/personal-tools.sqlite"));
    expect(failed.query("PRAGMA user_version").get()).toEqual({ user_version: 29 });
    expect(failed.query("SELECT sentinel FROM twin_trigger_history").get()).toEqual({ sentinel: "kept" });
    expect(failed.query<{name:string}, []>("PRAGMA table_info(twin_triggers)").all().some(column => column.name === "created_at")).toBe(false);
    failed.exec("DROP TABLE twin_trigger_history"); failed.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    const migrated = control.digitalTwins();
    expect(migrated.getConfig(A)).toEqual(config);
    expect(migrated.listGroups(A)).toEqual([group]);
    expect(migrated.context(identity, "room")).toMatchObject([event]);
    expect(migrated.pendingTriggers(identity)).toMatchObject([event]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
