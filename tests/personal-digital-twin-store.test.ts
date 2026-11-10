import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { PersonalControlError, PersonalControlStore, SCHEMA_V35, migratePersonalControlToCurrent } from "../src/accounts/personal-tools/control-store.ts";
import {TwinStore} from "../src/accounts/personal-tools/digital-twin/store.ts";
import {runOfflineGateForTest} from "../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts";
import { TwinService } from "../src/accounts/personal-tools/digital-twin/service.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";

function legacyFixture(path:string):PersonalControlStore {
 mkdirSync(join(path,'control'),{mode:0o700});const file=join(path,'control/personal-tools.sqlite');const db=new Database(file);db.exec(SCHEMA_V35);chmodSync(file,0o600);let closed=false;
 return {digitalTwins:()=>new TwinStore(db,()=>true),close:()=>{if(!closed){db.close();closed=true;}}} as unknown as PersonalControlStore;
}
function offlineOpen(path:string):PersonalControlStore {
 const db=new Database(join(path,'control/personal-tools.sqlite'));
 try {runOfflineGateForTest(db,path,()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]}),()=>migratePersonalControlToCurrent(db));} finally {db.close();}
 return PersonalControlStore.open(path,{isUserEnabled:()=>true});
}
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const identity = { ownerAccountId: A, organizationId: "org", subjectId: "subject", generation: 1 };
test("personal host execution requires an explicit per-group opt-in and resets on identity rotation", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-host-opt-in-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    let store = control.digitalTwins();
    store.saveConfig(A, { agentId: "own", identity }, 0);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 10);
    const [group] = store.selectGroups(identity, [candidate!.id], 11);
    expect(group!.hostExecutionAuthorized).toBe(false);
    expect(group!.triggerAliases).toEqual([]);
    const authorized = store.updateGroup(A, group!.id, { hostExecutionAuthorized: true }, 1);
    expect(authorized.hostExecutionAuthorized).toBe(true);
    control.close(); control = PersonalControlStore.open(path, { isUserEnabled: () => true }); store = control.digitalTwins();
    expect(store.listGroups(A)[0]!.hostExecutionAuthorized).toBe(true);
    store.saveConfig(A, { agentId: "own", identity: { ...identity, generation: 2 } }, 1);
    expect(store.listGroups(A)[0]!.hostExecutionAuthorized).toBe(false);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("v32 migration preserves configured groups and defaults host authorization off", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v32-")));
  let control = legacyFixture(path);
  try {
    const store = control.digitalTwins();
    store.saveConfig(A, { agentId: "own", identity }, 0);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 10);
    const [group] = store.selectGroups(identity, [candidate!.id], 11);
    store.updateGroup(A, group!.id, { enabled: true }, 1);
    control.close();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    db.exec("ALTER TABLE twin_groups DROP COLUMN host_execution_authorized; ALTER TABLE twin_groups DROP COLUMN trigger_aliases_json; ALTER TABLE twin_triggers DROP COLUMN trigger_reason; ALTER TABLE twin_groups DROP COLUMN self_trigger_enabled; DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=32;"); db.close();
    control = offlineOpen(path);
    expect(control.digitalTwins().listGroups(A)[0]).toMatchObject({ id: group!.id, enabled: true, hostExecutionAuthorized: false, triggerAliases: [], revision: 2 });
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("text aliases trigger once without becoming platform mention evidence or reviving old messages", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-alias-store-"))), control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const store = control.digitalTwins();
    store.saveConfig(A, { agentId: "own", identity }, 0); store.saveConfig(A, { agentId: "own", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 10);
    const [selected] = store.selectGroups(identity, [candidate!.id], 11);
    const group = store.updateGroup(A, selected!.id, { enabled: true } , 1);
    const old = { type: "message" as const, conversationId: "room", messageId: "old", senderId: "member", text: "@kafe old" };
    expect(store.ingest(identity, old, "self", 20, 1)).toBeNull();
    for (let i = 0; i < 501; i++) store.ingest(identity, { ...old, messageId: `filler-${i}`, text: "ordinary" }, "self", 20, 1);
    store.updateGroup(A, group.id, { triggerAliases: ["Kafe", "kafe"] }, group.revision);
    expect(store.ingest(identity, old, "self", 21, 1)).toBeNull();
    const current = { ...old, messageId: "new", text: "@kafe 看一下" };
    expect(store.ingest(identity, current, "self", 22, 1)).toMatchObject({ type: "message" });
    expect(store.ingest(identity, { ...current, type: "mention" }, "self", 23, 1)).toBeNull();
    expect(store.pendingTriggers(identity)).toHaveLength(1);
    expect(store.triggerReason(identity, "room", "new")).toBe("text_alias");
    expect(store.ingest(identity, { ...current, messageId: "self", senderId: "self" }, "self", 24, 1)).toBeNull();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("current generation selection stays bounded atomically while historical groups remain stored", () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-group-limit-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  try {
    const store=control.digitalTwins();store.saveConfig(A,{agentId:"own",identity},0);
    const initial=store.saveCandidates(identity,Array.from({length:500},(_,i)=>({conversationId:`room-${i}`,name:`Room ${i}`})),1);
    expect(store.selectGroups(identity,initial.map(item=>item.id),2)).toHaveLength(500);
    const next=store.saveCandidates(identity,[{conversationId:"room-0",name:"Existing"},{conversationId:"new-room",name:"New"}],3);
    expect(store.selectGroups(identity,[next[0]!.id],4)).toHaveLength(1);
    expect(()=>store.selectGroups(identity,next.map(item=>item.id),4)).toThrow(expect.objectContaining({code:"twin_group_limit"}));
    expect(store.listGroups(A)).toHaveLength(500);
    const db=new Database(join(path,"control/personal-tools.sqlite"));
    try {
      db.query("INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) SELECT 'legacy-extra',owner,identity_json,organization_id,subject_id,generation,'legacy-extra',name,enabled,reply_mode,scope_json,revision,twin_id FROM twin_groups WHERE conversation_id='room-0'").run();
      expect(()=>store.listCurrentGroups(A)).toThrow(expect.objectContaining({code:"twin_group_limit"}));
      db.query("DELETE FROM twin_groups WHERE id='legacy-extra'").run();
    } finally {db.close();}
    const rotated={...identity,generation:2};store.saveConfig(A,{agentId:"own",identity:rotated},1);
    const [candidate]=store.saveCandidates(rotated,[{conversationId:"new-room",name:"New"}],5);
    const [selected]=store.selectGroups(rotated,[candidate!.id],6);
    expect(store.listCurrentGroups(A)).toEqual([selected!]);expect(store.listGroups(A)).toHaveLength(501);
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});
test("retains only active or unexpired prelaunch and sending result evidence", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-retain-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const store = control.digitalTwins();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    const draft = (taskId: string, status: string, expiresAt: number) => {
      const json = JSON.stringify({ taskId, status, expiresAt });
      db.query("INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(taskId, taskId, A, JSON.stringify(identity), "room", taskId, status, 1, json);
    };
    draft("waiting", "awaiting_approval", 200); draft("expired", "pending", 99);
    draft("sending", "sending", 99); draft("accepted", "accepted", 200);
    db.query("INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)").run(JSON.stringify(identity), "room", "trigger", "sender", "active");
    expect(store.retainsRun("waiting", 100)).toBe(true);
    expect(store.retainsRun("sending", 100)).toBe(true);
    expect(store.retainsRun("active", 100)).toBe(true);
    expect(store.retainsRun("expired", 100)).toBe(false);
    expect(store.retainsRun("accepted", 100)).toBe(false);
    db.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("host recovery discovers disabled owners and bounded history remains owner scoped", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-recovery-owners-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => false });
  try {
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    db.query("INSERT INTO personal_twin_stream_owners VALUES(?,?,?,?,?)").run(A, "dws", "nonce", 1, "hash");
    const draft = (id: string, owner: string) => db.query("INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id, id, owner, "{}", "room", id, "accepted", 1, JSON.stringify({ id, taskId: id, status: "accepted", updatedAt: 100 }));
    draft("a", A); draft("b", B);
    const C = "33333333-3333-4333-8333-333333333333";
    db.query("INSERT INTO twin_instances(id,owner,name,agent_id,identity_json,enabled,revision,default_aliases_json,archived_at) VALUES(?,?,?,?,?,?,?,?,NULL)").run("33333333-3333-4333-8333-333333333334",C,"new","agent",JSON.stringify({ownerAccountId:C,organizationId:"org",subjectId:"subject",generation:1}),0,1,'["new"]');
    expect(control.twinRecoveryOwners()).toEqual([A, B, C]);
    expect(control.digitalTwins().deliveryHistory(A, 10).map(d => d.id)).toEqual(["a"]);
    db.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("instance delivery history filters before applying the limit",()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-history-scope-'))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 try{const db=new Database(join(path,'control/personal-tools.sqlite'));const insert=(id:string,twinId:string)=>db.query("INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)").run(id,id,A,'{}','room',id,'accepted',1,JSON.stringify({id,authority:{version:2,twinId}}));insert('a','instance-a');for(let i=0;i<201;i++)insert(`b${i}`,'instance-b');expect(control.digitalTwins().deliveryHistory(A,200,'instance-a').map(d=>d.id)).toEqual(['a']);db.close();}finally{control.close();rmSync(path,{recursive:true,force:true});}
});
test("service reopening preserves live twin result evidence during its first prune", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-first-prune-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const db = new Database(join(path, "control/personal-tools.sqlite"));
  const old = Date.now() - 31 * 86_400_000;
  const log = new RunEventLog(path, { now: () => old });
  for (const taskId of ["held", "expired"]) {
    log.appendBatch(taskId, A, true, [{ source: { taskId, runRound: 0, sourceSeq: 0 }, event: { kind: "terminal", code: "completed" } }], "completed");
    db.query("INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(taskId, taskId, A, "{}", "room", taskId, "awaiting_approval", 1, JSON.stringify({ taskId, expiresAt: taskId === "held" ? Date.now() + 60_000 : old }));
  }
  db.close(); control.close();
  const service = new PersonalToolsService({ platformRoot: path, rehearsal: true, isUserEnabled: () => true, resolveAgent: () => null });
  try {
    expect(service.runEventLog.terminal("held")?.event.kind).toBe("terminal");
    expect(service.runEventLog.terminal("expired")).toBeNull();
    service.setRunEventRetain(() => false);
    service.runEventLog.prune(Date.now());
    expect(service.runEventLog.terminal("held")?.event.kind).toBe("terminal");
  } finally { await service.drain(); service.close(); rmSync(path, { recursive: true, force: true }); }
});
test("v30 delivery migration retains existing configuration and queue metadata", () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-v30-")));
  let control=legacyFixture(path);
  try {
    const config=control.digitalTwins().saveConfig(A,{agentId:"own",identity},0);control.close();
    const db=new Database(join(path,"control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; ALTER TABLE twin_groups DROP COLUMN host_execution_authorized; ALTER TABLE twin_groups DROP COLUMN trigger_aliases_json; ALTER TABLE twin_triggers DROP COLUMN trigger_reason; ALTER TABLE twin_groups DROP COLUMN self_trigger_enabled; DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=30;");db.close();
    control=offlineOpen(path);expect(control.digitalTwins().getConfig(A)).toEqual(config);
    const migrated=new Database(join(path,"control/personal-tools.sqlite"));
    expect(migrated.query("PRAGMA user_version").get()).toEqual({user_version:38});
    expect(migrated.query("SELECT name FROM sqlite_master WHERE name IN ('twin_drafts','twin_owner_replies','twin_result_facts') ORDER BY name").all()).toEqual([{name:"twin_drafts"},{name:"twin_owner_replies"},{name:"twin_result_facts"}]);migrated.close();
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});
test("v31 notice migration preserves delivery and result facts and rolls back on conflict", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v31-")));
  let control = legacyFixture(path);
  const file = join(path, "control/personal-tools.sqlite");
  try {
    control.close();
    let db = new Database(file);
    db.exec("DROP TABLE twin_resource_notices; ALTER TABLE twin_groups DROP COLUMN host_execution_authorized; ALTER TABLE twin_groups DROP COLUMN trigger_aliases_json; ALTER TABLE twin_triggers DROP COLUMN trigger_reason; ALTER TABLE twin_groups DROP COLUMN self_trigger_enabled; INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES('d1','t1','owner','{}','c','m1','accepted',1,'{}'),('d2','t2','owner','{}','c','m2','unknown',1,'{}'); INSERT INTO twin_result_facts VALUES('t1','completed',NULL,123); DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=31;"); db.close();
    control = offlineOpen(path); control.close();
    db = new Database(file);
    expect(db.query("SELECT task_id,status FROM twin_drafts ORDER BY task_id").all()).toEqual([{ task_id: "t1", status: "accepted" }, { task_id: "t2", status: "unknown" }]);
    expect(db.query("SELECT * FROM twin_result_facts").all()).toEqual([{ task_id: "t1", status: "completed", reason: null, recorded_at: 123 }]);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    db.exec("DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=31"); db.close();
    expect(() => offlineOpen(path)).toThrow();
    db = new Database(file);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 31 });
    expect(db.query("SELECT task_id,status FROM twin_drafts ORDER BY task_id").all()).toEqual([{ task_id: "t1", status: "accepted" }, { task_id: "t2", status: "unknown" }]); db.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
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
  let control = legacyFixture(path);
  try {
    control.close();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit;");
    db.exec("DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP TABLE twin_configs; CREATE TABLE twin_sentinel(value TEXT); INSERT INTO twin_sentinel VALUES('kept'); DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=26;");
    db.close();
    control = offlineOpen(path);
    expect(control.digitalTwins().getConfig(A)).toBeNull();
    const check = new Database(join(path, "control/personal-tools.sqlite"));
    expect(check.query("SELECT value FROM twin_sentinel").get()).toEqual({ value: "kept" });
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    check.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("v27 migration preserves configuration and rolls back all transport tables on failure", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v27-")));
  let control = legacyFixture(path);
  try {
    const config = control.digitalTwins().saveConfig(A, { agentId: "own", identity }, 0);
    const [candidate] = control.digitalTwins().saveCandidates(identity, [{ conversationId: "room", name: "Team" }], 1);
    const [group] = control.digitalTwins().selectGroups(identity, [candidate!.id], 2);
    expect(group).toBeDefined();
    control.close();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; ALTER TABLE twin_groups DROP COLUMN host_execution_authorized; ALTER TABLE twin_groups DROP COLUMN trigger_aliases_json; ALTER TABLE twin_groups DROP COLUMN self_trigger_enabled;");
    db.exec("DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; CREATE TABLE twin_context(sentinel TEXT); INSERT INTO twin_context VALUES('kept'); DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=27;");
    db.close();
    expect(() => offlineOpen(path)).toThrow();
    const failed = new Database(join(path, "control/personal-tools.sqlite"));
    expect(failed.query("PRAGMA user_version").get()).toEqual({ user_version: 27 });
    expect(failed.query("SELECT sentinel FROM twin_context").get()).toEqual({ sentinel: "kept" });
    expect(failed.query("SELECT name FROM sqlite_master WHERE name IN ('twin_events','twin_triggers')").all()).toEqual([]);
    failed.exec("DROP TABLE twin_context;"); failed.close();
    control = offlineOpen(path);
    expect(control.digitalTwins().getConfig(A)).toEqual(config);
    expect(control.digitalTwins().listGroups(A)).toEqual([group!]);
    const migrated = new Database(join(path, "control/personal-tools.sqlite"));
    expect(migrated.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    migrated.close();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("v28 migration preserves the existing twin configuration and group", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v28-")));
  let control = legacyFixture(path);
  try {
    const config=control.digitalTwins().saveConfig(A,{agentId:"own",identity},0);
    const [candidate]=control.digitalTwins().saveCandidates(identity,[{conversationId:"room",name:"Team"}],1);
    const [group]=control.digitalTwins().selectGroups(identity,[candidate!.id],2);
    control.close();
    const db=new Database(join(path,"control/personal-tools.sqlite"));
    db.exec("DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; ALTER TABLE twin_groups DROP COLUMN host_execution_authorized; ALTER TABLE twin_groups DROP COLUMN trigger_aliases_json; ALTER TABLE twin_triggers DROP COLUMN trigger_reason; ALTER TABLE twin_groups DROP COLUMN self_trigger_enabled; ALTER TABLE twin_triggers DROP COLUMN created_at; ALTER TABLE twin_triggers DROP COLUMN agent_id; ALTER TABLE twin_triggers DROP COLUMN scope_fingerprint; ALTER TABLE twin_triggers DROP COLUMN agent_revision;");
    db.exec("DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=28;"); db.close();
    control=offlineOpen(path);
    expect(control.digitalTwins().getConfig(A)).toEqual(config);
    expect(group).toBeDefined(); expect(control.digitalTwins().listGroups(A)).toEqual([group!]);
  } finally { control.close(); rmSync(path,{recursive:true,force:true}); }
});

test("v29 queue migration preserves config, groups, context and pending data and rolls back on schema conflict", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-v29-")));
  let control = legacyFixture(path);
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
    db.exec("DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; ALTER TABLE twin_groups DROP COLUMN host_execution_authorized; ALTER TABLE twin_groups DROP COLUMN trigger_aliases_json; ALTER TABLE twin_triggers DROP COLUMN trigger_reason; ALTER TABLE twin_groups DROP COLUMN self_trigger_enabled; ALTER TABLE twin_triggers DROP COLUMN created_at; ALTER TABLE twin_triggers DROP COLUMN agent_id; ALTER TABLE twin_triggers DROP COLUMN scope_fingerprint; ALTER TABLE twin_triggers DROP COLUMN agent_revision; CREATE TABLE twin_trigger_history(sentinel TEXT); INSERT INTO twin_trigger_history VALUES('kept'); DROP TABLE IF EXISTS twin_self_catchup; PRAGMA user_version=29;");
    db.close();
    expect(() => offlineOpen(path)).toThrow();
    const failed = new Database(join(path, "control/personal-tools.sqlite"));
    expect(failed.query("PRAGMA user_version").get()).toEqual({ user_version: 29 });
    expect(failed.query("SELECT sentinel FROM twin_trigger_history").get()).toEqual({ sentinel: "kept" });
    expect(failed.query<{name:string}, []>("PRAGMA table_info(twin_triggers)").all().some(column => column.name === "created_at")).toBe(false);
    failed.exec("DROP TABLE twin_trigger_history"); failed.close();
    control = offlineOpen(path);
    const migrated = control.digitalTwins();
    expect(migrated.getConfig(A)).toEqual(config);
    expect(migrated.listGroups(A)).toEqual([group]);
    expect(migrated.context(identity, "room")).toMatchObject([event]);
    expect(migrated.pendingTriggers(identity)).toMatchObject([event]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("owner self-trigger is an explicit per-group opt-in that defaults off and survives reopen", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-self-trigger-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    let store = control.digitalTwins();
    store.saveConfig(A, { agentId: "own", identity }, 0);
    store.saveConfig(A, { agentId: "own", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 10);
    const [group] = store.selectGroups(identity, [candidate!.id], 11);
    expect(group!.selfTriggerEnabled).toBe(false);
    const own = { type: "message" as const, conversationId: "room", messageId: "own", senderId: "self", text: "@kafe hi" };
    expect(store.ingest(identity, own, "self", 20, 1)).toBeNull();
    const updated = store.updateGroup(A, group!.id, { enabled: true, selfTriggerEnabled: true, triggerAliases: ["kafe"] }, 1);
    expect(updated.selfTriggerEnabled).toBe(true);
    store.ingest(identity, { ...own, messageId: "own-on" }, "self", 21, 1);
    expect(store.pendingTriggers(identity).map(value => value.messageId)).toEqual(["own-on"]);
    control.close(); control = PersonalControlStore.open(path, { isUserEnabled: () => true }); store = control.digitalTwins();
    expect(store.listGroups(A)[0]!.selfTriggerEnabled).toBe(true);
    const back = store.updateGroup(A, group!.id, { selfTriggerEnabled: false }, store.listGroups(A)[0]!.revision);
    expect(back.selfTriggerEnabled).toBe(false);
    expect(store.ingest(identity, { ...own, messageId: "own2" }, "self", 22, 1)).toBeNull();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
