import {offlineMigrateControlForTest,removeMultiTwinFixtureSchema} from './helpers/offline-control-migration.ts';
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, chmodSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
const A="11111111-1111-4111-8111-111111111111",B="22222222-2222-4222-8222-222222222222";
const roots:string[]=[],stores:PersonalControlStore[]=[];
function open(root:string){const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});stores.push(store);return store;}
function admit(store:PersonalControlStore,user=A){return store.admitRequest(user,{source:{provider:"web",connectionScope:"web",conversationId:"c",messageId:randomUUID()},agent:{ownerAccountId:B,agentId:"shared",revision:1},input:"task",policy:{revision:1,catalogRevision:1,actionIds:["a1.workitem.get"]},idempotencyKey:randomUUID()});}
afterEach(()=>{stores.splice(0).forEach(s=>s.close());roots.splice(0).forEach(removeBuiltinFixture);});
test("waiting run stays on v1 while new run uses v2; initiator and null generation stay frozen",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-snapshots-")));roots.push(root);const store=open(root),registry=new PluginRegistry(store.plugins());
 const v1=await registry.installDirectory(writePluginPackage(root,{id:"example"}));await registry.activate(v1.ref,0);
 store.installations().setInstalled(A,"example",{installed:true,expectedRevision:0,idempotencyKey:"install"});
 const run=admit(store),first=store.snapshots().get(run.requestId)!;expect(first.initiatorUserId).toBe(A);expect(first.entries[0]?.accountGeneration).toBeNull();
 const v2=await registry.installDirectory(writePluginPackage(root,{id:"example",version:"2.0.0"}));await registry.activate(v2.ref,1);
 expect(open(root).snapshots().get(run.requestId)).toEqual(first);expect(store.snapshots().capture(run.requestId,A)).toEqual(first);
 expect(()=>store.snapshots().capture(run.requestId,B)).toThrow();expect(store.snapshots().get(admit(store).requestId)?.entries[0]?.ref).toEqual(v2.ref);
 expect(first.entries[0]?.ref).toEqual(v1.ref);
 const old=store.installations().get(A,"example");store.installations().setInstalled(A,"example",{installed:false,expectedRevision:old.revision,idempotencyKey:"uninstall"});
 expect(()=>store.snapshots().assertGrant(run.requestId,"example")).toThrow();expect(store.snapshots().get(run.requestId)).toEqual(first);
});
test("release requires closed runtime and leaves a tombstone; restart cannot recapture legacy rows",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-snapshots-")));roots.push(root);const store=open(root),run=admit(store);
 expect(()=>store.snapshots().release(run.requestId)).toThrow();const claim=store.reserveRuntimeStart(A,run.requestId,run.revision);store.cancelReservedRuntime(claim);
 store.snapshots().release(run.requestId);store.snapshots().release(run.requestId);expect(store.snapshots().get(run.requestId)).toBeNull();expect(()=>store.snapshots().capture(run.requestId,A)).toThrow();
});

test("recovery reports corrupt exact assets while preserving the durable retention fact",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-recovery-")));roots.push(root);const store=open(root),registry=new PluginRegistry(store.plugins());
 const pkg=await registry.installDirectory(writePluginPackage(root,{id:"example"}));await registry.activate(pkg.ref,0);store.installations().setInstalled(A,"example",{installed:true,expectedRevision:0,idempotencyKey:"install"});const run=admit(store);
 registry.remove("example",1);
 const repairDb=new Database(join(root,"control/personal-tools.sqlite"));try{repairDb.query("DELETE FROM plugin_references WHERE owner_kind='run' AND owner_id=?").run(run.requestId);}finally{repairDb.close();}expect(store.plugins().retained(pkg.ref)).toBe(false);
 const file=join(pkg.root,"skills/guide/SKILL.md");chmodSync(file,0o600);writeFileSync(file,"corrupt");
 const reopened=open(root),result=reopened.recoverPluginReferences();expect(result.missing).toContainEqual({ref:pkg.ref,dependencyBindingRef:null});expect(result.retained).toBeGreaterThan(0);expect(reopened.plugins().retained(pkg.ref)).toBe(true);expect(reopened.snapshots().get(run.requestId)?.entries[0]?.ref).toEqual(pkg.ref);
});
test("migration does not authorize a legacy request without an explicit new admission marker",()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-legacy-")));roots.push(root);const store=open(root),run=admit(store),db=new Database(join(root,"control/personal-tools.sqlite"));
 try{db.exec("DELETE FROM personal_plugin_snapshots; DROP TRIGGER personal_capture_eligibility_immutable; UPDATE personal_requests SET plugin_capture_eligible=0;");}finally{db.close();}
 expect(open(root).snapshots().get(run.requestId)).toBeNull();expect(()=>store.snapshots().capture(run.requestId,A)).toThrow();
});

test("capture and retained references roll back with a failed admission",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-atomic-")));roots.push(root);const store=open(root),registry=new PluginRegistry(store.plugins());
 for(const id of ["example","zbroken"]){const pkg=await registry.installDirectory(writePluginPackage(root,{id}));await registry.activate(pkg.ref,0);store.installations().setInstalled(A,id,{installed:true,expectedRevision:0,idempotencyKey:id});if(id==="zbroken"){const path=join(pkg.root,"skills/guide/SKILL.md");chmodSync(path,0o600);writeFileSync(path,"corrupt");}}
 expect(()=>admit(store)).toThrow();const db=new Database(join(root,"control/personal-tools.sqlite"));try{expect(db.query("SELECT count(*) AS n FROM personal_requests").get()).toEqual({n:0});expect(db.query("SELECT count(*) AS n FROM personal_plugin_snapshots").get()).toEqual({n:0});expect(db.query("SELECT count(*) AS n FROM plugin_references WHERE owner_kind='run'").get()).toEqual({n:0});}finally{db.close();}
});


test.each(["corrupt","missing"])("recovery reports %s managed assets with a null deployment binding and restores retention",async(fault)=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-managed-recovery-")));roots.push(root);const store=open(root),registry=new PluginRegistry(store.plugins());
 const bytes="#!/bin/sh\nexit 0\n",source=writePluginPackage(root,{id:"managed-example"}),manifest=join(source,"plugin.json"),definition=JSON.parse(readFileSync(manifest,"utf8"));
 definition.dependencies=[{id:"cli",source:"managed",path:"managed-cli",sha256:createHash("sha256").update(bytes).digest("hex"),executable:true}];writeFileSync(manifest,JSON.stringify(definition));
 mkdirSync(store.plugins().managedRoot,{recursive:true});const asset=join(store.plugins().managedRoot,"managed-cli");writeFileSync(asset,bytes,{mode:0o700});
 const pkg=await registry.installDirectory(source);await registry.activate(pkg.ref,0);store.installations().setInstalled(A,"managed-example",{installed:true,expectedRevision:0,idempotencyKey:"install"});const run=admit(store),selection={ref:pkg.ref,dependencyBindingRef:null};
 expect(store.snapshots().get(run.requestId)?.entries[0]?.dependencyBindingRef).toBeNull();expect(store.recoverPluginReferences().missing).toEqual([]);
 const db=new Database(join(root,"control/personal-tools.sqlite"));try{db.query("DELETE FROM plugin_references WHERE owner_kind='run' AND owner_id=?").run(run.requestId);}finally{db.close();}
 if(fault==="missing")rmSync(asset);else writeFileSync(asset,"corrupt");
 const reopened=open(root),result=reopened.recoverPluginReferences();expect(result.missing).toContainEqual(selection);expect(result.retained).toBeGreaterThan(0);expect(reopened.plugins().retained(pkg.ref)).toBe(true);expect(reopened.snapshots().get(run.requestId)?.entries[0]?.ref).toEqual(pkg.ref);
});

test("preparation receipts join exact captured selection without mutating snapshot and are session scoped",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-receipts-")));roots.push(root);const store=open(root),registry=new PluginRegistry(store.plugins());
 const pkg=await registry.installDirectory(writePluginPackage(root,{id:"example"}));await registry.activate(pkg.ref,0);store.installations().setInstalled(A,"example",{installed:true,expectedRevision:0,idempotencyKey:"install"});
 const run=admit(store),before=store.snapshots().get(run.requestId)!;
 const transfers=await (await import("../src/executor/plugin-resources.ts")).buildPluginResourceTransfers([pkg]);
 const receipt={ref:pkg.ref,resourcesDigest:transfers[0]!.resourcesDigest,documentsReady:true,reason:null};
 const fact={sessionId:"session-a",preparationId:"prepare-a",receipts:[receipt]};
 store.snapshots().recordPreparation(run.requestId,transfers,fact);
 expect(store.snapshots().get(run.requestId)).toEqual(before);
 expect(store.snapshots().prepared(run.requestId,"session-a","prepare-a")?.entries[0]?.preparation).toEqual(receipt);
 expect(store.snapshots().prepared(run.requestId,"session-b","prepare-a")).toBeNull();
 expect(()=>store.snapshots().recordPreparation(run.requestId,transfers,{...fact,receipts:[{...receipt,resourcesDigest:"b".repeat(64)}]})).toThrow();
 expect(store.snapshots().get(run.requestId)?.entries[0]?.accountGeneration).toBeNull();
 const claim=store.reserveRuntimeStart(A,run.requestId,run.revision);store.cancelReservedRuntime(claim);store.snapshots().release(run.requestId);
 expect(store.snapshots().prepared(run.requestId,"session-a","prepare-a")).toBeNull();
 expect(()=>store.snapshots().recordPreparation(run.requestId,transfers,fact)).toThrow();
});

test("schema 22 migration preserves captured bytes and adds empty preparation facts",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-receipt-migration-")));roots.push(root);const store=open(root),run=admit(store);const file=join(root,"control/personal-tools.sqlite");
 const db=new Database(file);const before=db.query("SELECT snapshot_json FROM personal_plugin_snapshots WHERE request_id=?").get(run.requestId);removeMultiTwinFixtureSchema(db);db.exec("DROP TABLE personal_plugin_preparations; DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP TABLE twin_configs; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=22;");db.close();
 offlineMigrateControlForTest(root);const reopened=open(root);expect(reopened.snapshots().get(run.requestId)).toEqual(store.snapshots().get(run.requestId));const migrated=new Database(file);try{expect(migrated.query("PRAGMA user_version").get()).toEqual({user_version:36});expect(migrated.query("SELECT snapshot_json FROM personal_plugin_snapshots WHERE request_id=?").get(run.requestId)).toEqual(before);expect(migrated.query("SELECT count(*) AS n FROM personal_plugin_preparations").get()).toEqual({n:0});}finally{migrated.close();}
});

test("a delegated admission captures only the selected installed plugins and may carry an empty policy", async () => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-delegated-")));roots.push(root);const store=open(root),registry=new PluginRegistry(store.plugins());
 for(const id of ["example","other","notinstalled"]){const pkg=await registry.installDirectory(writePluginPackage(root,{id}));await registry.activate(pkg.ref,0);if(id!=="notinstalled")store.installations().setInstalled(A,id,{installed:true,expectedRevision:0,idempotencyKey:id});}
 const admission=(policy:{revision:number;catalogRevision:number;actionIds:string[]},key:string)=>({source:{provider:"dingtalk" as const,connectionScope:"dingtalk:app:corp",conversationId:"c",messageId:key},agent:{ownerAccountId:B,agentId:"shared",revision:1},input:"task",policy:policy as never,idempotencyKey:key});
 const plain=store.admitRequest(A,admission({revision:1,catalogRevision:1,actionIds:["a1.workitem.get"]},"plain"));
 expect(store.snapshots().get(plain.requestId)!.entries.map(e=>e.ref.pluginId).sort()).toEqual(["example","other"]);
 const delegated=store.admitRequest(A,admission({revision:1,catalogRevision:1,actionIds:[]},"delegated"),undefined,{pluginIds:["example","notinstalled"]});
 expect(delegated.policy.actionIds).toEqual([]);
 expect(store.snapshots().get(delegated.requestId)!.entries.map(e=>e.ref.pluginId)).toEqual(["example"]);
 expect(store.findAdmitted(A,admission({revision:1,catalogRevision:1,actionIds:[]},"delegated"),{pluginIds:["example","notinstalled"]})?.requestId).toBe(delegated.requestId);
 const none=store.admitRequest(A,admission({revision:1,catalogRevision:1,actionIds:[]},"none"),undefined,{pluginIds:["notinstalled"]});
 expect(store.snapshots().get(none.requestId)!.entries).toEqual([]);
 expect(()=>store.admitRequest(A,admission({revision:1,catalogRevision:1,actionIds:[]},"empty-without-delegation"))).toThrow();
});
