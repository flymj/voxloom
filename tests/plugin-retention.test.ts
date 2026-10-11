import { PluginRegistry } from "../src/plugins/registry.ts";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
const A="11111111-1111-4111-8111-111111111111";
const roots:string[]=[],stores:PersonalControlStore[]=[];
function open(root:string){const s=PersonalControlStore.open(root,{isUserEnabled:()=>true});stores.push(s);return s;}
function fixture(documentOnly=false){
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-retention-")));roots.push(root);let enabled=true;const store=PersonalControlStore.open(root,{isUserEnabled:()=>enabled});stores.push(store);installBuiltinFixture(store,A,"a1");
 const auth=store.claimProvider(A,"a1","auth"),candidate=store.beginCandidate(auth,"auth");store.activateCandidate(auth,"auth",candidate.generation,{subjectId:"alice",organizationId:null,displayName:"Alice"},[{id:"a1",ready:true,reason:null},{id:"acode",ready:true,reason:null}]);store.releaseClaim(auth);
 if(documentOnly)writeFileSync(join(root,"synthetic-plugin-cli"),"changed bytes");
 const request=store.admitRequest(A,{source:{provider:"web",connectionScope:"web",conversationId:"c",messageId:randomUUID()},agent:{ownerAccountId:A,agentId:"a",revision:1},input:"task",policy:{revision:1,catalogRevision:1,actionIds:["a1.workitem.get"]},idempotencyKey:randomUUID()});
 const runtimeClaim=store.reserveRuntimeStart(A,request.requestId,request.revision),connection={};store.startReservedRuntime(runtimeClaim,randomUUID);store.bindReservedRuntime(runtimeClaim,connection,{runtimeRunId:randomUUID(),executionRunId:randomUUID()});
 const scope={runtimeClaim,connection};
 if(documentOnly)writeFileSync(join(root,"synthetic-plugin-cli"),"#!/bin/sh\nexit 0\n");
 const claim=documentOnly?store.claimProvider(A,"a1","operation"):store.claimProvider(A,"a1","operation",undefined,scope);
 const fence=()=>store.beginRuntimeRecovery(A,request.requestId,1,store.readRequest(A,request.requestId).revision);
 return {root,store,request,scope,claim,fence,generation:candidate.generation,disable:()=>{enabled=false;}};
}
afterEach(()=>{stores.splice(0).forEach(s=>s.close());roots.splice(0).forEach(removeBuiltinFixture);});
test("claim before arm and closed intent before released claim retain run references",()=>{
 const f=fixture();f.fence();f.store.acknowledgeRuntimeClosed(f.scope.runtimeClaim);
 expect(()=>f.store.snapshots().release(f.request.requestId)).toThrow();expect(()=>f.store.armExec(f.claim,f.generation,f.scope)).toThrow();
 f.store.releaseClaim(f.claim);f.store.snapshots().release(f.request.requestId);expect(f.store.snapshots().get(f.request.requestId)).toBeNull();
});
test("arm before spawn: terminal fence denies start; positive never-started acknowledgement and claim release required",()=>{
 const f=fixture(),intent=f.store.armExec(f.claim,f.generation,f.scope);f.fence();let started=false;
 expect(()=>f.store.startClaimedProcess(intent,()=>{started=true;return randomUUID();})).toThrow();expect(started).toBe(false);
 expect(f.store.readClaimAuthority(intent)).toBe("cancel");expect(()=>f.store.acknowledgeRuntimeClosed(f.scope.runtimeClaim)).toThrow();
 f.store.acknowledgeClaimClosed(intent);f.store.acknowledgeRuntimeClosed(f.scope.runtimeClaim);expect(()=>f.store.snapshots().release(f.request.requestId)).toThrow();
 f.store.releaseClaim(f.claim);f.store.snapshots().release(f.request.requestId);expect(f.store.snapshots().get(f.request.requestId)).toBeNull();
});
test("spawn then disconnect/restart retains snapshot and exact resources, without adoption",()=>{
 const f=fixture(),intent=f.store.armExec(f.claim,f.generation,f.scope);f.store.startClaimedProcess(intent,randomUUID);f.fence();
 const snapshot=f.store.snapshots().get(f.request.requestId),other=open(f.root);expect(other.snapshots().get(f.request.requestId)).toEqual(snapshot);expect(()=>other.snapshots().release(f.request.requestId)).toThrow();
 expect(()=>other.acknowledgeRuntimeClosed(f.scope.runtimeClaim)).toThrow();expect(f.store.readClaimAuthority(intent)).toBe("cancel");
 expect(()=>f.store.snapshots().capture(f.request.requestId,A)).not.toThrow();
});
test("unknown unscoped claim blocks release; runtime scope cannot be forged or swapped",()=>{
 const f=fixture();f.store.releaseClaim(f.claim);const unknown=f.store.claimProvider(A,"a1","operation");
 expect(()=>f.store.armExec(unknown,f.generation,f.scope)).toThrow();expect(()=>f.store.claimProvider(A,"a1","operation",undefined,{...f.scope,connection:{}})).toThrow();
 f.fence();f.store.acknowledgeRuntimeClosed(f.scope.runtimeClaim);expect(()=>f.store.snapshots().release(f.request.requestId)).toThrow();f.store.releaseClaim(unknown);f.store.snapshots().release(f.request.requestId);
});
test("consumer columns and snapshot facts are immutable in SQLite",()=>{
 const f=fixture(),intent=f.store.armExec(f.claim,f.generation,f.scope),db=new Database(join(f.root,"control/personal-tools.sqlite"));
 try{expect(()=>db.exec("UPDATE personal_provider_claims SET consumer_request_id=NULL,consumer_runtime_ticket=NULL WHERE consumer_request_id IS NOT NULL")).toThrow();expect(()=>db.exec("UPDATE personal_process_intents SET consumer_request_id=NULL WHERE consumer_request_id IS NOT NULL")).toThrow();expect(()=>db.exec("UPDATE personal_plugin_snapshots SET snapshot_json='{}'")).toThrow();}finally{db.close();}
 expect(f.store.readClaimAuthority(intent)).toBe("allowed");
});

test("uninstall/reinstall cannot revive exec or change its captured grant",()=>{
 const f=fixture(),captured=f.store.snapshots().get(f.request.requestId)!;
 const intent=f.store.armExec(f.claim,f.generation,f.scope),old=f.store.installations().get(A,"a1");
 f.store.installations().setInstalled(A,"a1",{installed:false,expectedRevision:old.revision,idempotencyKey:"remove"});
 f.store.installations().setInstalled(A,"a1",{installed:true,expectedRevision:old.revision+1,idempotencyKey:"reinstall"});
 expect(f.store.readClaimAuthority(intent)).toBe("cancel");expect(f.store.snapshots().get(f.request.requestId)).toEqual(captured);
 f.store.acknowledgeClaimClosed(intent);f.store.releaseClaim(f.claim);expect(()=>f.store.claimProvider(A,"a1","operation",undefined,f.scope)).toThrow();
});
test("captured resources remain usable after global removal",()=>{
 const f=fixture();f.store.releaseClaim(f.claim);
 const capture=f.store.snapshots().get(f.request.requestId)!.entries[0]!;
 f.store.plugins().hide("a1",f.store.plugins().active("a1")!.revision+1);
 const scoped=f.store.claimProvider(A,"a1","operation",undefined,f.scope);
 expect(f.store.claimPluginResources(scoped)?.selection).toEqual({ref:capture.ref,dependencyBindingRef:capture.dependencyBindingRef});f.store.releaseClaim(scoped);
 expect(f.store.snapshots().get(f.request.requestId)!.entries[0]).toEqual(capture);
});

test("terminal owner fence and cleanup remain available for disabled users",()=>{
 const f=fixture();f.disable();expect(()=>f.store.fenceRuntimeConsumers(f.scope.runtimeClaim)).not.toThrow();expect(f.store.runtimeClaimPhase(f.scope.runtimeClaim)).toBe("cleanup_pending");f.store.acknowledgeRuntimeClosed(f.scope.runtimeClaim);expect(()=>f.store.snapshots().release(f.request.requestId)).toThrow();f.store.releaseClaim(f.claim);expect(f.store.snapshots().get(f.request.requestId)).toBeNull();
});

test("new dependency selection cannot replace a run's captured binding",()=>{
 const f=fixture();f.store.releaseClaim(f.claim);const entry=f.store.snapshots().get(f.request.requestId)!.entries[0]!,registry=new PluginRegistry(f.store.plugins());
 const path=join(f.root,"replacement-cli"),bytes="#!/bin/sh\nexit 9\n";writeFileSync(path,bytes,{mode:0o700});
 const selected=f.store.plugins().selectedDependencyBinding(entry.ref);registry.bind(entry.ref,{cli:{source:"external",path,sha256:createHash("sha256").update(bytes).digest("hex"),executable:true,platform:process.platform,arch:process.arch}},selected.revision);
 const claim=f.store.claimProvider(A,"a1","operation",undefined,f.scope);expect(f.store.claimPluginResources(claim)?.selection.dependencyBindingRef).toBe(entry.dependencyBindingRef);expect(f.store.plugins().selectedDependencyBinding(entry.ref).dependencyBindingRef).not.toBe(entry.dependencyBindingRef);f.store.releaseClaim(claim);
});
test("legacy operation claim binds once to exact request/runtime and keeps the operation foreign key",()=>{
 const f=fixture();f.store.releaseClaim(f.claim);const claim=f.store.claimProvider(A,"a1","operation"),assignment=f.store.assertRuntimeConnection(f.scope.runtimeClaim,f.scope.connection).assignment;
 const operation=f.store.registerOperation(A,f.request.requestId,assignment,{callId:"read",actionId:"a1.workitem.get",arguments:{id:"WI-1"}});
 const intent=f.store.armOperation(claim,f.request.requestId,operation.operationId,assignment,operation.revision,null);
 const db=new Database(join(f.root,"control/personal-tools.sqlite"));try{expect(db.query("SELECT request_id,operation_id,consumer_request_id FROM personal_process_intents WHERE operation_id=?").get(operation.operationId)).toEqual({request_id:f.request.requestId,operation_id:operation.operationId,consumer_request_id:f.request.requestId});}finally{db.close();}
 expect(f.store.readClaimAuthority(intent)).toBe("allowed");f.store.fenceRuntimeConsumers(f.scope.runtimeClaim);expect(f.store.readClaimAuthority(intent)).toBe("cancel");
});


test("repairing exact external bytes cannot grant commands absent at admission",()=>{
 const f=fixture(true),snapshot=f.store.snapshots().get(f.request.requestId)!,entry=snapshot.entries.find(e=>e.ref.pluginId==="a1")!;
 expect(entry.commandBindings).toEqual([]);
 const selection={ref:entry.ref,dependencyBindingRef:entry.dependencyBindingRef};
 writeFileSync(join(f.root,"synthetic-plugin-cli"),"#!/bin/sh\nexit 0\n");
 expect(new PluginRegistry(f.store.plugins()).capture("a1")).toMatchObject({selection,commandsReady:true});
 expect(f.store.claimPluginResources(f.claim)?.selection).toEqual(selection);
 const assignment=f.store.assertRuntimeConnection(f.scope.runtimeClaim,f.scope.connection).assignment;
 const operation=f.store.registerOperation(A,f.request.requestId,assignment,{callId:"read",actionId:"a1.workitem.get",arguments:{id:"WI-1"}});
 expect(()=>f.store.armOperation(f.claim,f.request.requestId,operation.operationId,assignment,operation.revision,null)).toThrow();
 expect(()=>f.store.armExec(f.claim,f.generation,f.scope)).toThrow();
 expect(f.store.snapshots().capture(f.request.requestId,A)).toEqual(snapshot);
 f.store.releaseClaim(f.claim);expect(()=>f.store.claimProvider(A,"a1","operation",undefined,f.scope)).toThrow();
});
