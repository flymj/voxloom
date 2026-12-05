import {expect,test} from "bun:test";
import {Database} from "bun:sqlite";
import {SCHEMA_V35} from "../src/accounts/personal-tools/control-store.ts";
import {migrateTwins35To36,migrateTwins36To37} from "../src/accounts/personal-tools/digital-twin/multi-migration.ts";
import {TwinInstances} from "../src/accounts/personal-tools/digital-twin/instances.ts";
import {TwinStore} from "../src/accounts/personal-tools/digital-twin/store.ts";
import {TwinReceipts} from "../src/accounts/personal-tools/digital-twin/receipts.ts";
import {TwinInstanceCatchupStore} from "../src/accounts/personal-tools/digital-twin/instance-catchup-store.ts";
import {twinIdentityCurrent} from "../src/accounts/personal-tools/digital-twin/dws-authority.ts";
import type {TwinIdentity} from "../src/accounts/personal-tools/digital-twin/model.ts";

const owner="11111111-1111-4111-8111-111111111111",slot="dws-22222222-2222-4222-8222-222222222222";
const a:TwinIdentity={ownerAccountId:owner,organizationId:"org-a",subjectId:"same-user",generation:1},b:TwinIdentity={...a,organizationId:"org-b"};
function fixture(){
 const db=new Database(":memory:"); db.exec(SCHEMA_V35); db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();
 const insert=(owner:string,provider:string,identity:TwinIdentity)=>db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,?,?,1,?,'connected',?)")
    .run(owner,provider,identity.generation,identity.generation,JSON.stringify(identity));
 const instances=new TwinInstances(db,()=>true,()=>true);
 const create=(identity:TwinIdentity)=>{
   // Both organizations have a conversation and an agent with deliberately identical handles.
   const twin=instances.create(owner,{name:identity.organizationId,agentId:"agent",identity,defaultAliases:["release"]});
   const selected=instances.saveCandidates(owner,twin.id,[{conversationId:"room",name:"发布群"}],1)[0]!;
   const group=instances.selectGroups(owner,twin.id,[selected.id],2)[0]!;
   const ready=instances.updateGroupRouting(owner,twin.id,group.id,group.revision,{enabled:true,hostExecutionAuthorized:true});
   instances.update(owner,twin.id,twin.revision,{enabled:true});
   return {id:twin.id,groupId:ready.id};
 };
 return {db,insert,instances,create,receipts:new TwinReceipts(db,()=>true,()=>1),catchup:new TwinInstanceCatchupStore(db,()=>true)};
}
const message=(id:string)=>({type:"message" as const,conversationId:"room",messageId:id,senderId:"member",text:"@release"});
test("distinct organizations sharing generation and subject stay isolated from receipt to claim and history window",()=>{
 const f=fixture();try{
  f.insert(owner,"dws",a); f.insert(owner,slot,b);
  const ta=f.create(a),tb=f.create(b);
  const wa=f.catchup.windows(owner,10_500).find(w=>w.twinId===ta.id)!,wb=f.catchup.windows(owner,10_500).find(w=>w.twinId===tb.id)!;
  expect(wa.identity).toEqual(a); expect(wb.identity).toEqual(b);
  expect(f.receipts.ingest(a,message("qa"),"same-user",10_001).recipients.map(r=>r.twinId)).toEqual([ta.id]);
  expect(f.receipts.ingest(b,message("qb"),"same-user",10_002).recipients.map(r=>r.twinId)).toEqual([tb.id]);
  expect(f.receipts.context(owner,tb.id,b,"room").map(m=>m.messageId)).toEqual(["qb"]);
  expect(f.receipts.context(owner,tb.id,a,"room")).toEqual([]);
  const store=new TwinStore(f.db,()=>true),gb=f.instances.listGroups(owner,tb.id)[0]!,bc=f.instances.get(owner,tb.id)!;
  const snapshot={version:2 as const,twinId:tb.id,identity:b,conversationId:"room",triggerMessageId:"qb",senderId:"member",groupId:tb.groupId,groupRevision:gb.revision,configRevision:bc.revision,replyMode:gb.replyMode,agentId:"agent",agentRevision:1,scopeFingerprint:gb.shareScope.fingerprint};
  store.recordAnswerContext("b-result",snapshot,"B only",10_003);
  store.recordAnswerContext("wrong-account",{...snapshot,identity:a},"not B",10_004);
  store.recordAnswerContext("wrong-group",{...snapshot,groupId:ta.groupId},"not B",10_005);
  expect(f.receipts.context(owner,tb.id,b,"room").map(m=>m.messageId)).toEqual(["qb","assistant:b-result"]);
  // Withdraw B without touching A. A's active credentials can no longer authorize any B intake or recovery.
  f.db.query("DELETE FROM personal_accounts WHERE user_id=? AND provider=?").run(owner,slot);
  store.recordAnswerContext("revoked-b",snapshot,"not delivered",11_000);
  expect(f.db.query("SELECT message_id FROM twin_instance_context WHERE message_id=?").get("assistant:revoked-b")).toBeNull();
  expect(f.catchup.current(wb)).toBe(false); expect(f.catchup.current(wa)).toBe(true);
  expect(f.receipts.context(owner,tb.id,b,"room")).toEqual([]);
  expect(f.receipts.claimNext(owner,tb.id,11_000)).toBeNull();
  expect(f.receipts.ingest(b,message("after-revocation"),"same-user",11_001).state).toBe("suppressed");
  expect(f.receipts.context(owner,ta.id,a,"room").map(m=>m.messageId)).toEqual(["qa"]);
  expect(f.receipts.claimNext(owner,ta.id,11_000)?.groupId).toBe(ta.groupId);
 }finally{f.db.close();}
});
test("expired generation, foreign owners, fake slot names and duplicate active principals cannot authorize a persisted binding",()=>{
 const f=fixture();try{
   f.insert(owner,"dws",a); f.insert("another-owner",slot,b);f.insert(owner,"dws-fake",b);
   expect(twinIdentityCurrent(f.db,owner,b)).toBe(false);
   expect(twinIdentityCurrent(f.db,"another-owner",b)).toBe(false);
   f.insert(owner,slot,{...b,generation:2});
   expect(twinIdentityCurrent(f.db,owner,b)).toBe(false);
   expect(twinIdentityCurrent(f.db,owner,{...b,generation:2})).toBe(true);
   f.insert(owner,"dws-33333333-3333-4333-8333-333333333333",{...b,generation:3});
   expect(twinIdentityCurrent(f.db,owner,{...b,generation:2})).toBe(false);
   expect(twinIdentityCurrent(f.db,owner,{...b,generation:3})).toBe(false);
   expect(twinIdentityCurrent(f.db,owner,a)).toBe(true);
 }finally{f.db.close();}
});
