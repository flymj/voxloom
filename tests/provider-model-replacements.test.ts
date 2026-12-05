import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { sessionManager } from "@aerie/agent-core";
import { Registry } from "../src/storage/registry.ts";
import { emptyProvisions, readProvisionsRoot, withProviderProvision, withDefaultModel, writeProvisionsRoot, writeSharedProvisionsRoot, writeProvisionsStateRoot } from "../src/config/provisions.ts";
import { mutateProvisionsRoot } from "../src/config/provision-mutations.ts";
import { enablePlatformModelProjection, syncPlatformModels, acquirePlatformReferenceFence } from "../src/config/platform-model-sync.ts";
import { previewPlatformProviderModels, syncPlatformProviderModels, previewPlatformProviderDeletion, deletePlatformProvider } from "../src/admin/platform-provider-models.ts";
import { replaceProviderAgentModels } from "../src/admin/provider-model-replacements.ts";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "replacement-")), registry = Registry.open(join(root,"registry.sqlite"));
  cleanup.push(() => rmSync(root,{recursive:true,force:true}), () => registry.close());
  writeProvisionsRoot(root, withProviderProvision(emptyProvisions(), {providerId:"p",label:"P",baseUrl:"https://example.invalid",apiKey:"secret",apiFormat:"openai",models:["old","keep","backup"],sharedModels:["keep"]}));
  enablePlatformModelProjection(root,{providers:{},catalog:{}}); await syncPlatformModels({root,references:[]});
  const agent=registry.createAgent({displayName:"Old main",modelId:"p:old",memoryModelId:"p:old",backupModelId:"p:backup"});
  const disabled=registry.createAgent({displayName:"Disabled",modelId:"p:backup",backupModelId:"p:old"});
  registry.setAgentEnabled(disabled.agentId,false,disabled.revision);
  const discover=async()=>({provider_id:"p",models:[{upstream_model:"keep"},{upstream_model:"backup"}]});
  return {root,registry,agent,disabled,discover};
}
test("reviewed sync requires replacements then atomically revisions all current Agent fields", async()=>{
  const f=await fixture(), preview=await previewPlatformProviderModels(f.root,"p",f.discover);
  const plan=preview.body as any;
  expect(plan.syncToken).toBeString();
  expect(plan.usages.find((u:any)=>u.modelId==="p:old").agents).toContainEqual({agentId:f.agent.agentId,displayName:"Old main",fields:["modelId","memoryModelId"],modelId:"p:old",backupModelId:"p:backup"});
  const request={revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[]};
  expect((await syncPlatformProviderModels(f.root,"p",request)).body).toMatchObject({code:"provider_sync_replacement_required"});
  expect(f.registry.getAgent(f.agent.agentId)?.revision).toBe(1);
  const applied=await syncPlatformProviderModels(f.root,"p",{...request,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]});
  expect(applied.status).toBe(200);
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({modelId:"p:keep",memoryModelId:"p:keep",backupModelId:"p:backup",revision:2});
  expect(f.registry.getAgent(f.disabled.agentId)).toMatchObject({backupModelId:"p:keep",enabled:false,revision:3});
  expect(f.registry.getAgentRevision(f.agent.agentId,1)?.modelId).toBe("p:old");
  expect(readProvisionsRoot(f.root).providers[0]?.models).toEqual(["keep","backup"]);
  expect(JSON.parse(readFileSync(join(f.root,"runtime/runtime-models.json"),"utf8")).catalog["p:old"]).toBeUndefined();
});
test("stale reference revision rejects reviewed sync without touching catalog",async()=>{
  const f=await fixture(), plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  f.registry.updateAgent(f.agent.agentId,1,{displayName:"Changed"});
  const result=await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]});
  expect(result.body).toMatchObject({code:"provider_sync_stale"});
  expect(readProvisionsRoot(f.root).providers[0]?.models).toContain("old");
});
test("invalid and colliding targets do not change any Agent, scoped choices can differ",async()=>{
  const f=await fixture();
  const disabled=f.registry.getAgent(f.disabled.agentId)!;
  f.registry.updateAgent(disabled.agentId,disabled.revision,{modelId:"p:keep"});
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  const request={revision:plan.revision,models:plan.models,syncToken:plan.syncToken};
  for(const toModelId of ["p:old","p:new","p:keep"]){
    expect((await syncPlatformProviderModels(f.root,"p",{...request,replacements:[{fromModelId:"p:old",toModelId}]})).body).toMatchObject({code:"provider_sync_invalid_replacement"});
    expect(f.registry.getAgent(f.agent.agentId)?.revision).toBe(1);
  }
  expect((await syncPlatformProviderModels(f.root,"p",{...request,replacements:[{fromModelId:"p:old",toModelId:"p:keep",agentId:f.agent.agentId},{fromModelId:"p:old",toModelId:"p:backup",agentId:f.disabled.agentId}]})).status).toBe(200);
});
test("explicit empty discovery previews removal while malformed and changing discovery cannot delete",async()=>{
  const f=await fixture();
  const empty=(await previewPlatformProviderModels(f.root,"p",async()=>({provider_id:"p",models:[]}))).body as any;
  expect(empty.missingModels).toEqual(["old","keep","backup"]);
  expect((await previewPlatformProviderModels(f.root,"p",async()=>({provider_id:"p"}))).status).toBe(502);
  let models=[{upstream_model:"keep"}];
  const plan=(await previewPlatformProviderModels(f.root,"p",async()=>({provider_id:"p",models}))).body as any;
  models=[];
  expect((await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[]})).body).toMatchObject({code:"provider_sync_stale"});
  expect(readProvisionsRoot(f.root).providers[0]?.models).toContain("old");
});
test("idle Runtime session defaults are ignored and remain historical during model removal",async()=>{
  const f=await fixture(), store=new sessionManager.SqliteCodingSessionStore(join(f.root,"runtime/coding"));
  const session=store.createSession({owner:"local-single-user",repositoryId:"repo",approvalMode:"default",defaultModelId:"p:old"});
  store.close();
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect(plan.usages.find((u:any)=>u.modelId==="p:old").needsDefaultReplacement).toBe(false);
  const result=await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]});
  expect(result.status).toBe(200);
  const db=new Database(join(f.root,"runtime/coding/coding.sqlite3"),{readonly:true});
  try{expect(JSON.parse((db.query("SELECT payload FROM coding_sessions WHERE session_id=?").get(session.session_id) as any).payload).default_model_id).toBe("p:old");}finally{db.close();}
});

async function deletionFixture() {
  const f = await fixture();
  const source = readProvisionsRoot(f.root);
  writeProvisionsRoot(f.root, withProviderProvision(source, {providerId:"q",label:"Q",baseUrl:"https://example.invalid",apiKey:"replacement",apiFormat:"openai",models:["main","spare"],sharedModels:["main"]}));
  await syncPlatformModels({root:f.root,references:[]});
  const unrelated = f.registry.createAgent({displayName:"Unrelated",modelId:"q:main"});
  return {...f,unrelated};
}
test("provider deletion previews only affected fields, then migrates and removes the provider",async()=>{
  const f=await deletionFixture();
  const plan=(await previewPlatformProviderDeletion(f.root,"p")).body as any;
  expect(plan.usages.flatMap((u:any)=>u.agents).some((a:any)=>a.agentId===f.unrelated.agentId)).toBe(false);
  expect(plan.usages.find((u:any)=>u.modelId==="p:old").agents).toContainEqual(expect.objectContaining({displayName:"Old main",fields:["modelId","memoryModelId"]}));
  const request={revision:plan.revision,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"q:main"},{fromModelId:"p:backup",toModelId:"q:spare"}]};
  expect((await deletePlatformProvider(f.root,"p",{...request,replacements:[]})).body).toMatchObject({code:"provider_sync_replacement_required"});
  expect((await deletePlatformProvider(f.root,"p",request)).status).toBe(200);
  expect(readProvisionsRoot(f.root).providers.map(p=>p.providerId)).toEqual(["q"]);
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({modelId:"q:main",memoryModelId:"q:main",backupModelId:"q:spare"});
  expect(f.registry.getAgent(f.disabled.agentId)).toMatchObject({modelId:"q:spare",backupModelId:"q:main",enabled:false});
});
test("direct deletion errors contain only affected references and idle sessions never block deletion",async()=>{
  const f=await deletionFixture();
  const failed=await deletePlatformProvider(f.root,"p",{});
  expect(failed.body).toMatchObject({code:"platform_model_in_use"});
  const refs=(failed.body as any).references;
  expect(refs.length).toBeGreaterThan(0);
  expect(refs.every((r:any)=>r.modelId.startsWith("p:"))).toBe(true);
  f.registry.updateAgent(f.agent.agentId,1,{modelId:"q:main",memoryModelId:null,backupModelId:null});
  f.registry.updateAgent(f.disabled.agentId,2,{modelId:"q:main",backupModelId:null});
  const store=new sessionManager.SqliteCodingSessionStore(join(f.root,"runtime/coding"));
  for(const owner of ["host","local-single-user"])store.createSession({owner,repositoryId:"repo",approvalMode:"default",defaultModelId:"p:old"});
  store.close();
  const preview=(await previewPlatformProviderDeletion(f.root,"p")).body as any;
  expect(preview.usages).toEqual([]);
  expect(preview.blockers).toEqual([]);
  expect((await deletePlatformProvider(f.root,"p",{revision:preview.revision,syncToken:preview.syncToken})).status).toBe(200);
});
test("deletion reviews reject stale configuration, surviving-provider targets and sync-token substitution",async()=>{
  const f=await deletionFixture();
  const plan=(await previewPlatformProviderDeletion(f.root,"p")).body as any;
  const request={revision:plan.revision,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"},{fromModelId:"p:backup",toModelId:"q:spare"}]};
  expect((await deletePlatformProvider(f.root,"p",request)).body).toMatchObject({code:"provider_sync_invalid_replacement"});
  expect((await syncPlatformProviderModels(f.root,"p",{...request,models:[]})).body).toMatchObject({code:"provider_sync_stale"});
  f.registry.updateAgent(f.agent.agentId,1,{displayName:"Changed"});
  expect((await deletePlatformProvider(f.root,"p",request)).body).toMatchObject({code:"provider_sync_stale"});
});
test("reviewed provider deletion replaces the platform default and preserves follower sentinel",async()=>{
  const f=await deletionFixture(),source=readProvisionsRoot(f.root);
  source.providers[0]!.sharedModels.push("old");
  writeProvisionsRoot(f.root,withDefaultModel(source,{providerId:"p",model:"old"}));
  const follower=f.registry.createAgent({displayName:"Follower",modelId:"platform:default"});
  const plan=(await previewPlatformProviderDeletion(f.root,"p")).body as any;
  expect((await deletePlatformProvider(f.root,"p",{revision:plan.revision,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"q:main"},{fromModelId:"p:backup",toModelId:"q:spare"}]})).status).toBe(200);
  expect(readProvisionsRoot(f.root).defaultModel).toEqual({providerId:"q",model:"main"});
  expect(f.registry.getAgent(follower.agentId)?.modelId).toBe("platform:default");
});

test("reviewed deletion protects unfinished work and reports partial concurrent outcomes",async()=>{
  const f=await deletionFixture();
  const store=new sessionManager.SqliteCodingSessionStore(join(f.root,"runtime/coding"));
  const session=store.createSession({owner:"host",repositoryId:"repo",approvalMode:"default",defaultModelId:"q:main"});
  store.database.db.query("INSERT INTO coding_runs(run_id,session_id,task_id,owner,created_at,client_request_id,payload) VALUES(?,?,?,?,?,?,?)").run("active",session.session_id,"task","host",0,"",JSON.stringify({run_id:"active",session_id:session.session_id,status:"waiting_user",model_id:"p:old"}));
  let plan=(await previewPlatformProviderDeletion(f.root,"p")).body as any;
  expect(plan.blockers).toEqual([{modelId:"p:old",kind:"queued_attempt",id:"active",upstreamModel:"old"}]);
  const replacements=[{fromModelId:"p:old",toModelId:"q:main"},{fromModelId:"p:backup",toModelId:"q:spare"}];
  expect((await deletePlatformProvider(f.root,"p",{revision:plan.revision,syncToken:plan.syncToken,replacements})).body).toMatchObject({code:"platform_model_in_use"});
  expect(f.registry.getAgent(f.agent.agentId)?.revision).toBe(1);
  store.database.db.query("DELETE FROM coding_runs WHERE run_id='active'").run();
  store.close();
  plan=(await previewPlatformProviderDeletion(f.root,"p")).body as any;
  const result=await deletePlatformProvider(f.root,"p",{revision:plan.revision,syncToken:plan.syncToken,replacements},(root,changes)=>{
    replaceProviderAgentModels(root,changes);
    f.registry.createAgent({displayName:"Concurrent",modelId:"p:old"});
  });
  expect(result.body).toMatchObject({code:"provider_sync_partial",reloadRequired:true});
  expect(readProvisionsRoot(f.root).providers.some(p=>p.providerId==="p")).toBe(true);
});

test("reviewed deletion also works before managed Runtime model projection is enabled",async()=>{
  for(const hasCatalog of [false,true]){
    const root=mkdtempSync(join(tmpdir(),"unmanaged-delete-"));
    cleanup.push(()=>rmSync(root,{recursive:true,force:true}));
    writeProvisionsRoot(root,withProviderProvision(emptyProvisions(),{providerId:"p",label:"P",baseUrl:"https://example.invalid",apiFormat:"openai",apiKey:"secret",models:[],sharedModels:[]}));
    if(hasCatalog){mkdirSync(join(root,"runtime"),{recursive:true});writeFileSync(join(root,"runtime/runtime-models.json"),JSON.stringify({providers:{},catalog:{}}));}
    const plan=(await previewPlatformProviderDeletion(root,"p")).body as any;
    const result=await deletePlatformProvider(root,"p",{revision:plan.revision,syncToken:plan.syncToken});
    expect(result.status).toBe(200);
    expect(readProvisionsRoot(root).providers).toEqual([]);
  }
});
test("active Runtime runs block changes before Agent revisions are written",async()=>{
  const f=await fixture(), store=new sessionManager.SqliteCodingSessionStore(join(f.root,"runtime/coding"));
  const session=store.createSession({owner:"host",repositoryId:"repo",approvalMode:"default",defaultModelId:"p:old"});
  store.database.db.query("INSERT INTO coding_runs(run_id,session_id,task_id,owner,created_at,client_request_id,payload) VALUES(?,?,?,?,?,?,?)").run("run",session.session_id,"task","host",0,"",JSON.stringify({run_id:"run",session_id:session.session_id,status:"waiting_user",model_id:"p:old"}));
  store.close();
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect(plan.blockers).toContainEqual(expect.objectContaining({kind:"queued_attempt",modelId:"p:old"}));
  const result=await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]});
  expect(result.body).toMatchObject({code:"platform_model_in_use"});
  expect(f.registry.getAgent(f.agent.agentId)?.revision).toBe(1);
});
test("armed Loop templates block removal even without an active Run",async()=>{
  const f=await fixture(),store=new sessionManager.SqliteCodingSessionStore(join(f.root,"runtime/coding"));
  store.database.db.query("INSERT INTO journal_projections(kind,entity_id,payload,event_cursor,updated_at) VALUES(?,?,?,?,?)").run("session_loop","loop",JSON.stringify({status:"active",run_template:{request:{model_id:"p:old"}}}),1,0);
  store.close();
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect(plan.blockers).toContainEqual(expect.objectContaining({id:"loop",modelId:"p:old"}));
});
test("shared platform default is explicitly replaced and followers keep sentinel",async()=>{
  const f=await fixture(),source=readProvisionsRoot(f.root);
  source.providers[0]!.sharedModels.push("old");
  writeProvisionsRoot(f.root,withDefaultModel(source,{providerId:"p",model:"old"}));
  const follower=f.registry.createAgent({displayName:"Follower",modelId:"platform:default"});
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect(plan.usages.find((u:any)=>u.modelId==="p:old")).toMatchObject({globalDefault:true,needsDefaultReplacement:true,agents:expect.arrayContaining([expect.objectContaining({agentId:follower.agentId,displayName:"Follower",fields:["defaultModel"],modelId:"platform:default",backupModelId:null})])});
  const request={revision:plan.revision,models:plan.models,syncToken:plan.syncToken};
  expect((await syncPlatformProviderModels(f.root,"p",{...request,replacements:[{fromModelId:"p:old",toModelId:"p:backup"}]})).body).toMatchObject({code:"provider_sync_invalid_replacement"});
  expect((await syncPlatformProviderModels(f.root,"p",{...request,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]})).status).toBe(200);
  expect(readProvisionsRoot(f.root).defaultModel).toEqual({providerId:"p",model:"keep"});
  expect(f.registry.getAgent(follower.agentId)?.modelId).toBe("platform:default");
});
test("batch revision failure rolls back earlier Agent updates",async()=>{
  const f=await fixture();
  expect(()=>replaceProviderAgentModels(f.root,[{agentId:f.agent.agentId,revision:1,patch:{modelId:"p:keep"}},{agentId:f.disabled.agentId,revision:1,patch:{backupModelId:"p:keep"}}])).toThrow();
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({modelId:"p:old",revision:1});
  expect(f.registry.getAgentRevision(f.agent.agentId,2)).toBeNull();
});
test("intervening new reference returns partial outcome and retains source catalog",async()=>{
  const f=await fixture(),plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  const result=await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]},(root,changes)=>{
    replaceProviderAgentModels(root,changes);
    f.registry.createAgent({displayName:"Concurrent",modelId:"p:old"});
  });
  expect(result.body).toMatchObject({code:"provider_sync_partial",reloadRequired:true});
  expect(readProvisionsRoot(f.root).providers[0]?.models).toContain("old");
  expect(f.registry.getAgent(f.agent.agentId)?.modelId).toBe("p:keep");
});
test("pinned historical Agent revisions remain visible blockers",async()=>{
  const f=await fixture(),db=new Database(join(f.root,"registry.sqlite"));
  db.query("INSERT INTO installations(installation_id,workspace_id,provider,connection_id,conversation_id,agent_id,agent_revision_policy,pinned_agent_revision,enabled,revision,created_at,updated_at) VALUES('pin','workspace','chat','connection','conversation',?,'pinned',1,1,1,0,0)").run(f.agent.agentId);
  db.close();
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect(plan.blockers).toContainEqual(expect.objectContaining({modelId:"p:old",kind:"pinned_agent_revision",id:"pin"}));
  const result=await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]});
  expect(result.body).toMatchObject({code:"platform_model_in_use"});
  expect(f.registry.getAgent(f.agent.agentId)?.revision).toBe(1);
});
test("registered tenant shared aliases block deletion while private IDs remain outside platform ownership",async()=>{
  const f=await fixture(),accountId="11111111-1111-4111-8111-111111111111",tenantRoot=join(f.root,"users",accountId);
  const source=readProvisionsRoot(f.root);source.providers[0]!.sharedModels.push("old");writeProvisionsRoot(f.root,source);
  const db=new Database(join(f.root,"registry.sqlite"));db.query("INSERT INTO app_users(user_id,username,display_name,created_at) VALUES(?,'tenant','Tenant',0)").run(accountId);db.close();
  const tenant=Registry.open(join(tenantRoot,"registry.sqlite"));
  try{
    tenant.createAgent({displayName:"Shared",modelId:"proxy:old"});
    tenant.createAgent({displayName:"Private",modelId:"private:old"});
    mkdirSync(join(tenantRoot,"runtime"),{recursive:true});
    writeFileSync(join(tenantRoot,"runtime/runtime-models.json"),JSON.stringify({providers:{proxy:{base_url:"http://127.0.0.1:10000/p/p"}},catalog:{"proxy:old":{provider:"proxy",model:"old"},"private:old":{provider:"private",model:"old"}}}));
    writeSharedProvisionsRoot(tenantRoot,{schemaVersion:1,revision:1,channels:[],knowledge:[],providers:[{providerId:"p",label:"P",apiFormat:"openai",models:["old"]}]});
    writeProvisionsStateRoot(tenantRoot,{digest:"test",appliedAt:"now",errors:[],providers:{p:{digest:"test",models:["old"],runtimeProviderId:"proxy",modelIds:{old:"proxy:old"}}},channels:{}});
    const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
    expect(plan.blockers).toContainEqual(expect.objectContaining({modelId:"p:old",kind:"tenant_agent"}));
    expect(plan.blockers.some((ref:any)=>ref.modelId==="private:old")).toBe(false);
    expect((await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]})).body).toMatchObject({code:"platform_model_in_use"});
    expect(readProvisionsRoot(f.root).providers[0]?.models).toContain("old");
    const disabled=tenant.createAgent({displayName:"Disabled private",modelId:"private:old"});
    tenant.setAgentEnabled(disabled.agentId,false,disabled.revision);
    source.providers[0]!.models=source.providers[0]!.models.filter(model=>model!=="old");
    source.providers[0]!.sharedModels=source.providers[0]!.sharedModels.filter(model=>model!=="old");
    writeProvisionsRoot(f.root,source);
    expect(()=>tenant.createAgent({displayName:"Stale shared",modelId:"proxy:old"})).toThrow("platform_model_unavailable");
    expect(()=>tenant.updateAgent(disabled.agentId,2,{backupModelId:"proxy:old"})).toThrow("platform_model_unavailable");
    expect(tenant.createAgent({displayName:"Private collision",modelId:"p:old"}).modelId).toBe("p:old");
    writeSharedProvisionsRoot(tenantRoot,{schemaVersion:1,revision:1,channels:[],knowledge:[],providers:[]});
    expect(()=>tenant.createAgent({displayName:"Retired shared",modelId:"proxy:old"})).toThrow("platform_model_unavailable");
    const privateConfig=JSON.parse(readFileSync(join(tenantRoot,"runtime/runtime-models.json"),"utf8"));
    privateConfig.catalog["proxy:old"].provider="private";
    writeFileSync(join(tenantRoot,"runtime/runtime-models.json"),JSON.stringify(privateConfig));
    expect(tenant.createAgent({displayName:"Private overwritten alias",modelId:"proxy:old"}).modelId).toBe("proxy:old");
  }finally{tenant.close();}
});
test("reference fence initializes and locks already registered missing tenant registries",async()=>{
  const f=await fixture(),accountId="22222222-2222-4222-8222-222222222222",file=join(f.root,"users",accountId,"registry.sqlite");
  const rootDb=new Database(join(f.root,"registry.sqlite"));rootDb.query("INSERT INTO app_users(user_id,username,display_name,created_at) VALUES(?,'empty','Empty',0)").run(accountId);rootDb.close();
  expect(existsSync(file)).toBe(false);
  const release=await acquirePlatformReferenceFence(f.root);
  try{
    expect(existsSync(file)).toBe(true);
    const tenantDb=new Database(file);tenantDb.exec("PRAGMA busy_timeout=0");
    try{expect(()=>tenantDb.exec("BEGIN IMMEDIATE")).toThrow();}finally{tenantDb.close();}
  }finally{release();}
  const tenant=Registry.open(file);
  try{expect(tenant.listAgents()).toEqual([]);}finally{tenant.close();}
});
test("two concurrent applications of the same review serialize and only one writes",async()=>{
  const f=await fixture(),plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect(plan.syncToken).toMatch(/^[0-9a-f]{64}$/);
  const request={revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]};
  const results=await Promise.all([syncPlatformProviderModels(f.root,"p",request),syncPlatformProviderModels(f.root,"p",request)]);
  expect(results.map(result=>result.status).sort()).toEqual([200,409]);
  expect(results.find(result=>result.status===409)?.body).toMatchObject({code:"provider_sync_stale"});
  expect(f.registry.getAgent(f.agent.agentId)?.revision).toBe(2);
});
test("disabled targets are validated in the same atomic transaction before any write",async()=>{
  const f=await fixture(),source=readProvisionsRoot(f.root);
  source.providers[0]!.models=source.providers[0]!.models.filter(model=>model!=="keep");writeProvisionsRoot(f.root,source);
  expect(()=>replaceProviderAgentModels(f.root,[{agentId:f.disabled.agentId,revision:2,patch:{backupModelId:"p:keep"}}])).toThrow("platform_model_unavailable");
  expect(f.registry.getAgent(f.disabled.agentId)).toMatchObject({backupModelId:"p:old",revision:2});
});
test("tenant default followers do not pin the old shared default during explicit replacement",async()=>{
  const f=await fixture(),accountId="33333333-3333-4333-8333-333333333333",tenantRoot=join(f.root,"users",accountId);
  const source=readProvisionsRoot(f.root);source.providers[0]!.sharedModels.push("old");
  writeProvisionsRoot(f.root,withDefaultModel(source,{providerId:"p",model:"old"}));
  const db=new Database(join(f.root,"registry.sqlite"));db.query("INSERT INTO app_users(user_id,username,display_name,created_at) VALUES(?,'follower','Follower',0)").run(accountId);db.close();
  const tenant=Registry.open(join(tenantRoot,"registry.sqlite"));
  try{
    const follower=tenant.createAgent({displayName:"Tenant follower",modelId:"platform:default"});
    const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
    expect(plan.blockers).not.toContainEqual(expect.objectContaining({kind:"tenant_agent"}));
    expect((await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]})).status).toBe(200);
    expect(readProvisionsRoot(f.root).defaultModel).toEqual({providerId:"p",model:"keep"});
    expect(tenant.getAgent(follower.agentId)?.modelId).toBe("platform:default");
  }finally{tenant.close();}
});
async function defaultTenantFixture(backupModelId:string){
  const f=await fixture(),accountId="44444444-4444-4444-8444-444444444444",tenantRoot=join(f.root,"users",accountId);
  const source=readProvisionsRoot(f.root);source.providers[0]!.sharedModels.push("old");writeProvisionsRoot(f.root,withDefaultModel(source,{providerId:"p",model:"old"}));
  const db=new Database(join(f.root,"registry.sqlite"));db.query("INSERT INTO app_users(user_id,username,display_name,created_at) VALUES(?,'backup','Backup',0)").run(accountId);db.close();
  const tenant=Registry.open(join(tenantRoot,"registry.sqlite"));cleanup.push(()=>tenant.close());
  const follower=tenant.createAgent({displayName:"Tenant follower",modelId:"platform:default",backupModelId});
  mkdirSync(join(tenantRoot,"runtime"),{recursive:true});
  writeFileSync(join(tenantRoot,"runtime/runtime-models.json"),JSON.stringify({providers:{proxy:{base_url:"http://127.0.0.1:10000/p/p"},private:{base_url:"https://private.invalid"}},catalog:{"proxy:old":{provider:"proxy",model:"old"},"proxy:keep":{provider:"proxy",model:"keep"},"private:keep":{provider:"private",model:"keep"}}}));
  writeSharedProvisionsRoot(tenantRoot,{schemaVersion:1,revision:1,channels:[],knowledge:[],defaultModel:{providerId:"p",model:"old"},providers:[{providerId:"p",label:"P",apiFormat:"openai",models:["old","keep"]}]});
  writeProvisionsStateRoot(tenantRoot,{digest:"test",appliedAt:"now",errors:[],providers:{p:{digest:"test",models:["old","keep"],runtimeProviderId:"proxy",modelIds:{old:"proxy:old",keep:"proxy:keep"}}},channels:{}});
  return {...f,tenant,follower};
}
test("future shared default cannot collide with a tenant follower managed backup alias",async()=>{
  const f=await defaultTenantFixture("proxy:keep"),plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  const result=await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]});
  expect(result.body).toMatchObject({code:"platform_default_backup_collision"});
  expect(f.registry.getAgent(f.agent.agentId)?.revision).toBe(1);
  expect(readProvisionsRoot(f.root).defaultModel).toEqual({providerId:"p",model:"old"});
  const generic=await mutateProvisionsRoot(f.root,current=>({status:200,payload:withDefaultModel(current,{providerId:"p",model:"keep"})}));
  expect(generic).toMatchObject({status:409,failure:{code:"platform_default_backup_collision"}});
});
test("private backup names do not collide with future shared default; concurrent managed backup does",async()=>{
  const f=await defaultTenantFixture("private:keep"),plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  const result=await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]},(root,changes)=>{
    replaceProviderAgentModels(root,changes);
    f.tenant.updateAgent(f.follower.agentId,1,{backupModelId:"proxy:keep"});
  });
  expect(result.body).toMatchObject({code:"provider_sync_partial",reloadRequired:true,cause:{code:"platform_default_backup_collision"}});
  expect(readProvisionsRoot(f.root).defaultModel).toEqual({providerId:"p",model:"old"});
  expect(readProvisionsRoot(f.root).providers[0]?.models).toContain("old");
});
test("private follower backups matching the upstream name permit default replacement",async()=>{
  const f=await defaultTenantFixture("private:keep"),plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect((await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]})).status).toBe(200);
  // Local shared provisions still name old here; authoritative admission must
  // prevent a post-commit edit from recreating the collision before propagation.
  expect(()=>f.tenant.updateAgent(f.follower.agentId,1,{backupModelId:"proxy:keep"})).toThrow("platform_default_backup_collision");
});
test("failed resumable V2 Loops block catalog removal despite a surviving session default",async()=>{
  const f=await fixture(),store=new sessionManager.SqliteCodingSessionStore(join(f.root,"runtime/coding"));
  store.createSession({owner:"local-single-user",repositoryId:"repo",approvalMode:"default",defaultModelId:"p:keep"});
  store.database.db.query("INSERT INTO journal_projections(kind,entity_id,payload,event_cursor,updated_at) VALUES(?,?,?,?,?)").run("session_loop_v2","failed-loop",JSON.stringify({state:{status:"failed"}}),1,0);store.close();
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect(plan.blockers).toContainEqual(expect.objectContaining({modelId:"p:old",id:"failed-loop"}));
});
test("generic default updates validate root current and pinned default follower backup identities",async()=>{
  const f=await fixture(),source=readProvisionsRoot(f.root);source.providers[0]!.sharedModels.push("old");writeProvisionsRoot(f.root,withDefaultModel(source,{providerId:"p",model:"old"}));
  const follower=f.registry.createAgent({displayName:"Root follower",modelId:"platform:default",backupModelId:"p:keep"});
  const change=()=>mutateProvisionsRoot(f.root,current=>({status:200,payload:withDefaultModel(current,{providerId:"p",model:"keep"})}));
  expect(await change()).toMatchObject({status:409,failure:{code:"platform_default_backup_collision"}});
  f.registry.updateAgent(follower.agentId,1,{backupModelId:"p:backup"});
  const db=new Database(join(f.root,"registry.sqlite"));
  db.query("INSERT INTO installations(installation_id,workspace_id,provider,connection_id,conversation_id,agent_id,agent_revision_policy,pinned_agent_revision,enabled,revision,created_at,updated_at) VALUES('root-pin','root-workspace','chat','connection','conversation',?,'pinned',1,1,1,0,0)").run(follower.agentId);db.close();
  expect(await change()).toMatchObject({status:409,failure:{code:"platform_default_backup_collision"}});
});
test("tenant pinned default follower backup stays protected after current backup changes",async()=>{
  const f=await defaultTenantFixture("proxy:keep");
  f.tenant.updateAgent(f.follower.agentId,1,{backupModelId:"private:keep"});
  const db=new Database(join(f.root,"users","44444444-4444-4444-8444-444444444444","registry.sqlite"));
  db.query("INSERT INTO installations(installation_id,workspace_id,provider,connection_id,conversation_id,agent_id,agent_revision_policy,pinned_agent_revision,enabled,revision,created_at,updated_at) VALUES('tenant-pin','tenant-workspace','chat','connection','conversation',?,'pinned',1,1,1,0,0)").run(f.follower.agentId);db.close();
  const result=await mutateProvisionsRoot(f.root,current=>({status:200,payload:withDefaultModel(current,{providerId:"p",model:"keep"})}));
  expect(result).toMatchObject({status:409,failure:{code:"platform_default_backup_collision"}});
});
test("primary replacement resets fixed thinking effort while backup-only, auto and immutable revisions retain it",async()=>{
  const f=await fixture(),source=readProvisionsRoot(f.root);source.providers[0]!.sharedModels.push("old");writeProvisionsRoot(f.root,withDefaultModel(source,{providerId:"p",model:"old"}));
  f.registry.updateAgent(f.agent.agentId,1,{thinkingEffort:"high"});
  f.registry.updateAgent(f.disabled.agentId,2,{thinkingEffort:"high"});
  const automatic=f.registry.createAgent({displayName:"Automatic primary",modelId:"p:old",thinkingEffort:"auto"});
  const follower=f.registry.createAgent({displayName:"Default follower",modelId:"platform:default",thinkingEffort:"high"});
  const memory=f.registry.createAgent({displayName:"Memory only",modelId:"p:backup",memoryModelId:"p:old",thinkingEffort:"high"});
  const plan=(await previewPlatformProviderModels(f.root,"p",f.discover)).body as any;
  expect((await syncPlatformProviderModels(f.root,"p",{revision:plan.revision,models:plan.models,syncToken:plan.syncToken,replacements:[{fromModelId:"p:old",toModelId:"p:keep"}]})).status).toBe(200);
  expect(f.registry.getAgent(f.agent.agentId)?.thinkingEffort).toBeNull();
  expect(f.registry.getAgent(follower.agentId)?.thinkingEffort).toBeNull();
  expect(f.registry.getAgent(f.disabled.agentId)?.thinkingEffort).toBe("high");
  expect(f.registry.getAgent(memory.agentId)?.thinkingEffort).toBe("high");
  expect(f.registry.getAgent(automatic.agentId)?.thinkingEffort).toBe("auto");
  expect(f.registry.getAgentRevision(f.agent.agentId,2)?.thinkingEffort).toBe("high");
  expect(f.registry.getAgentRevision(follower.agentId,1)?.thinkingEffort).toBe("high");
});
