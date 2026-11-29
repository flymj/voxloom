import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, chmodSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PluginReferences } from "../src/plugins/references.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { ChatPluginDocuments } from "../src/chat/plugin-documents.ts";
import { ChatStore } from "../src/chat/store.ts";
import { ChatWorkerClient } from "../src/chat/worker-client.ts";
import { ChatAdapter, ensureChatConnection } from "../src/channels/chat/adapter.ts";
import { withChatPluginResources, chatDocumentUseClosed, chatRoomPrompt } from "../src/channels/chat/run-context.ts";
import { preparedPluginSkillSnapshot, pluginSkillIndex, readRunPluginResource } from "../src/skills/plugin-skills.ts";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { PublishedAgent } from "../src/chat/model.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { removeBuiltinFixture, installBuiltinFixture } from "./helpers/plugin-builtins.ts";
const A="11111111-1111-4111-8111-111111111111", B="22222222-2222-4222-8222-222222222222";
const cleanups:Array<()=>unknown|Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
async function fixture() {
 const root=realpathSync(mkdtempSync(join(tmpdir(),"chat-doc-lifecycle-")));cleanups.push(()=>removeBuiltinFixture(root));
 const paths=resolvePaths(root,{}),registry=Registry.open(paths.registryDb);cleanups.push(()=>registry.close());
 const control=PersonalControlStore.open(root,{isUserEnabled:id=>id===A||id===B});cleanups.push(()=>control.close());
 const plugins=new PluginRegistry(control.plugins());
 const pkg=await plugins.installDirectory(writePluginPackage(root,{id:"manual"}));await plugins.activate(pkg.ref,0);
 control.installations().setInstalled(A,"manual",{installed:true,expectedRevision:0,idempotencyKey:"install"});
 const documents=new ChatPluginDocuments(root,registry.chatDatabase(),id=>id===A||id===B);cleanups.push(()=>documents.close());
 const store=new ChatStore(registry.chatDatabase(),documents);
 const workerPaths=resolvePaths(join(root,"worker"),{}),worker=Registry.open(workerPaths.registryDb);cleanups.push(()=>worker.close());
 const credentials=CredentialStore.open(workerPaths.credentialsFile);
 const definition=worker.createAgent({displayName:"Helper",modelId:"fixture:model",pzoneAccess:"public"});
 const agent:PublishedAgent={id:`agent:${B}:${definition.agentId}`,kind:"agent",handle:"Helper",displayName:"Helper",ownerAccountId:B,agentId:definition.agentId,ownerDisplayName:"Bob",pzoneAccess:"public",online:true,revision:definition.revision};
 const user={userId:A,username:"alice",displayName:"Alice",enabled:true};
 const adapter=new ChatAdapter({registry:worker,credentials,acceptInbound:async event=>{const value=worker.acceptEvent(event);return{inboxId:value.inboxId,duplicate:!value.inserted};}});
 const connection=ensureChatConnection(worker,credentials);await adapter.connect(connection);cleanups.push(()=>adapter.disconnect(connection.connectionId));
 const room=store.openDirect(user,agent);
 const admit=(key: string=crypto.randomUUID())=>store.admit(user,room.id,"Read docs",key,agent).run;
 const state=(id:string)=>registry.chatDatabase().query("SELECT state,envelope_json FROM chat_plugin_documents WHERE run_id=?").get(id) as {state:string;envelope_json:string|null};
 const retained=(id:string)=>control.plugins().retainedResources().some(r=>r.id===`chat:${id}`);
 const post=(body:unknown,path="")=>adapter.handle(new Request(`http://127.0.0.1/internal/chat/runs${path}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}));
 const deliver=async(run:ReturnType<typeof admit>)=>{const pluginDocuments=await documents.dispatch(run);const response=await post({run,pluginDocuments});expect(response?.status).toBe(202);const result=await response!.json() as {inboxId:string;pluginReceipts:unknown};documents.delivered(run,result.pluginReceipts);return{...result,pluginDocuments};};
 const uninstall=()=>{const old=control.installations().get(A,"manual");control.installations().setInstalled(A,"manual",{installed:false,expectedRevision:old.revision,idempotencyKey:crypto.randomUUID()});};
 return{root,paths,registry,control,plugins,pkg,documents,store,worker,workerPaths,adapter,agent,user,admit,state,retained,post,deliver,uninstall};
}

test("Chat document component open and close do not expire an active authentication",async()=>{
 const f=await fixture();
 installBuiltinFixture(f.control,A,"dws");
 const {session}=f.control.reserveAuthSession(A,"dws",60_000,1000);
 const another=new ChatPluginDocuments(f.root,f.registry.chatDatabase(),()=>true);another.close();
 expect(f.control.readAuthSession(A,session.sessionId,1001).status).toBe("active");
});
test("delivered manuals remain fixed after upgrade/uninstall, while new and queued turns cannot gain revoked docs",async()=>{
 const f=await fixture(),run=f.admit(),queued=f.admit();const accepted=await f.deliver(run);
 const newer=await f.plugins.installDirectory(writePluginPackage(f.root,{id:"manual",version:"2.0.0",files:{"skills/guide/SKILL.md":"---\nname: guide\ndescription: Plugin guide\n---\nnew manual"}}));await f.plugins.activate(newer.ref,1);
 f.uninstall();
 const replay=await f.documents.dispatch(run);expect(replay?.packages[0]?.ref).toEqual(f.pkg.ref);expect(replay).toEqual(accepted.pluginDocuments);
 await withChatPluginResources(f.worker,accepted.inboxId,async resources=>{expect(resources).toBeDefined();const snapshot=preparedPluginSkillSnapshot(resources!);expect(snapshot.entries.every(e=>e.commandBindings.length===0)).toBe(true);expect(await readRunPluginResource(snapshot,"manual:guide","SKILL.md")).toContain("Use the plugin");});
 expect((await f.documents.dispatch(queued))?.reason).toBe("plugin_documents_unavailable");
 const removed=f.control.installations().get(A,"manual");f.control.installations().setInstalled(A,"manual",{installed:true,expectedRevision:removed.revision,idempotencyKey:"reinstall"});
 expect((await f.documents.dispatch(queued))?.packages).toEqual([]);
 const fresh=f.admit();expect((await f.documents.dispatch(fresh))?.packages[0]?.ref).toEqual(newer.ref);
});
test("empty captures and legacy runs never acquire newly installed resources on retry",async()=>{
 const f=await fixture();f.uninstall();const empty=f.admit("empty");
 const removed=f.control.installations().get(A,"manual");f.control.installations().setInstalled(A,"manual",{installed:true,expectedRevision:removed.revision,idempotencyKey:"again"});
 const duplicate=f.admit("empty");expect(duplicate.runId).toBe(empty.runId);
 expect((await f.documents.dispatch(duplicate))?.snapshot).toEqual([]);
 const legacy=new ChatStore(f.registry.chatDatabase());const room=legacy.openDirect(f.user,f.agent);const old=legacy.admit(f.user,room.id,"old","old",f.agent).run;
 expect(await f.documents.dispatch(old)).toBeNull();
 const guest=f.store.issueGuest().user,guestRoom=f.store.openDirect(guest,f.agent),guestRun=f.store.admit(guest,guestRoom.id,"Guest","guest",f.agent).run;
 expect((await f.documents.dispatch(guestRun))?.snapshot).toEqual([]);
});
test("uncertain delivery becomes unavailable and cannot be renewed from a new grant",async()=>{
 const f=await fixture(),run=f.admit();await f.documents.dispatch(run);
 expect(f.state(run.runId).state).toBe("sending");
 f.documents.close();const reopened=new ChatPluginDocuments(f.root,f.registry.chatDatabase(),()=>true);cleanups.push(()=>reopened.close());
 await expect(reopened.dispatch(run)).rejects.toThrow("chat_plugin_delivery_unknown");
 expect(f.state(run.runId).state).toBe("unavailable");expect(f.retained(run.runId)).toBe(true);
});
test("parent capture and worker copies survive reopen with exact original selection",async()=>{
 const f=await fixture(),run=f.admit();const accepted=await f.deliver(run);
 f.documents.close();const reopened=new ChatPluginDocuments(f.root,f.registry.chatDatabase(),()=>true);cleanups.push(()=>reopened.close());reopened.recover();
 expect(await reopened.dispatch(run)).toEqual(accepted.pluginDocuments);
 const other=Registry.open(f.workerPaths.registryDb);cleanups.push(()=>other.close());
 await withChatPluginResources(other,accepted.inboxId,async resources=>{expect(pluginSkillIndex(preparedPluginSkillSnapshot(resources!)).map(s=>s.name)).toEqual(["manual:guide"]);});
 expect(f.retained(run.runId)).toBe(true);
});
test("recovery releases only committed tombstones and admission-rollback orphans",async()=>{
 const f=await fixture(),live=f.admit();let orphan="";
 expect(()=>f.registry.chatDatabase().transaction(()=>{const run=f.admit();orphan=run.runId;throw Error("rollback");}).immediate()).toThrow("rollback");
 expect(f.retained(orphan)).toBe(true);expect(f.store.getRun(orphan)).toBeNull();
 f.documents.recover();expect(f.retained(orphan)).toBe(false);expect(f.retained(live.runId)).toBe(true);
 f.documents.release(live.runId);expect(f.retained(live.runId)).toBe(false);expect(f.state(live.runId).state).toBe("released");
 await expect(f.documents.dispatch(live)).rejects.toThrow("chat_plugin_released");
});
test("worker rejects forged bindings, identities, changed replay selections and oversized legacy payloads",async()=>{
 const f=await fixture(),run=f.admit();const pluginDocuments=await f.documents.dispatch(run);
 for(const mutate of [
  (e:any)=>e.pluginDocuments.snapshot[0].commandBindings.push({id:"fake",alias:"cli"}),
  (e:any)=>e.pluginDocuments.initiatorUserId=B,
  (e:any)=>e.pluginDocuments.unknown="secret",
  (e:any)=>e.pluginDocuments.snapshot[0].ref.digest="0".repeat(64),
  (e:any)=>e.run.context.messages[0].body="forged",
 ]){const envelope=structuredClone({run,pluginDocuments});mutate(envelope);expect((await f.post(envelope))?.status).toBe(400);}
 const accepted=await f.post({run,pluginDocuments});expect(accepted?.status).toBe(202);
 const changed=structuredClone(pluginDocuments!);changed.captureId=crypto.randomUUID();expect((await f.post({run,pluginDocuments:changed}))?.status).toBe(409);
 expect((await f.post({...run,padding:"x".repeat(1024*1024)}))?.status).toBe(413);
 expect((await f.post({run,pluginDocuments,padding:"x".repeat(32*1024*1024)}))?.status).toBe(413);
});
test("legacy Chat admission limits received bytes including JSON whitespace and escape expansion",async()=>{
 const f=await fixture(),run=f.admit();
 for(const body of [JSON.stringify(run)+" ".repeat(1024*1024),JSON.stringify(run).replace("Read docs","\\u0020".repeat(180_000))]) {
  const response=await f.adapter.handle(new Request("http://127.0.0.1/internal/chat/runs",{method:"POST",headers:{"content-type":"application/json"},body}));
  expect(response?.status).toBe(413);
 }
 expect(f.worker.chatDatabase().query("SELECT run_id FROM worker_chat_runs WHERE run_id=?").get(run.runId)).toBeNull();
});
test("cancellation stays cleanup-pending until the actual host document use has returned",async()=>{
 const f=await fixture(),run=f.admit();const {inboxId}=await f.deliver(run);
 const entered=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
 const execution=withChatPluginResources(f.worker,inboxId,async resources=>{expect(resources).toBeDefined();entered.resolve();await finish.promise;});
 await entered.promise;expect(chatDocumentUseClosed(f.worker,run.runId)).toBe(false);
 expect((await f.post({},`/${run.runId}/cancel`))?.status).toBe(202);expect(f.retained(run.runId)).toBe(true);
 finish.resolve();await execution;
 expect((await f.post({},`/${run.runId}/cancel`))?.status).toBe(204);expect(chatDocumentUseClosed(f.worker,run.runId)).toBe(true);
 let ran=false;await expect(withChatPluginResources(f.worker,inboxId,async()=>{ran=true;})).rejects.toThrow("cancelled");expect(ran).toBe(false);
});

test("orphan recovery cannot enter while another connection is committing a live capture",async()=>{
 const f=await fixture();
 const other=Registry.open(f.paths.registryDb);cleanups.push(()=>other.close());
 const documents=new ChatPluginDocuments(f.root,other.chatDatabase(),()=>true);cleanups.push(()=>documents.close());
 other.chatDatabase().exec("PRAGMA busy_timeout=0");
 let id="";
 f.registry.chatDatabase().transaction(()=>{id=f.admit().runId;expect(()=>documents.recover()).toThrow();expect(f.retained(id)).toBe(true);}).immediate();
 documents.recover();expect(f.retained(id)).toBe(true);
});
test("terminal recovery finishes a crash between worker closure acknowledgment and ref release",async()=>{
 const f=await fixture(),run=f.admit();await f.deliver(run);
 // finish is written only after the coordinator receives the worker's complete page.
 f.store.finish(run.runId);expect(f.retained(run.runId)).toBe(true);
 f.documents.recover();expect(f.retained(run.runId)).toBe(false);expect(f.state(run.runId).state).toBe("released");
});
test("document dispatch and recovery use the persisted run and its closure acknowledgment", async () => {
  const f = await fixture();
  const queued = f.admit();
  const running = f.admit();
  const completed = f.admit();
  const cancelled = f.admit();
  const failed = f.admit();

  f.store.markRunning(running.runId);
  f.store.finish(completed.runId);
  f.store.cancel(cancelled.runId);
  f.store.fail(failed.runId);

  expect((await f.documents.dispatch(queued))?.packages[0]?.ref).toEqual(f.pkg.ref);
  expect((await f.documents.dispatch(running))?.packages[0]?.ref).toEqual(f.pkg.ref);
  for (const run of [completed, cancelled, failed]) {
    await expect(f.documents.dispatch(run)).rejects.toThrow("chat_plugin_run_closed");
  }

  f.documents.recover();
  expect(f.retained(completed.runId)).toBe(false);
  expect(f.state(completed.runId).state).toBe("released");
  for (const run of [queued, running, cancelled, failed]) {
    expect(f.retained(run.runId)).toBe(true);
  }

  for (const run of [cancelled, failed]) f.store.acknowledgeCancellation(run.runId);
  f.documents.recover();
  for (const run of [cancelled, failed]) {
    expect(f.retained(run.runId)).toBe(false);
    expect(f.state(run.runId).state).toBe("released");
  }
  expect(f.retained(queued.runId)).toBe(true);
  expect(f.retained(running.runId)).toBe(true);
});

test("parent preserves cleanup-pending refs on uncertain transport and releases only after acknowledged closure",async()=>{
 const f=await fixture(),run=f.admit();const token="private-worker-token";
 const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:request=>request.headers.get("authorization")===`Bearer ${token}`?f.adapter.handle(request).then(r=>r??new Response(null,{status:404})):new Response(null,{status:401})});cleanups.push(()=>server.stop(true));
 const client=new ChatWorkerClient({ensure:async()=>({origin:server.url.origin,token}),reconcile:async()=>{},close:async()=>{}},f.documents);
 await client.dispatch(run);
 const row=f.worker.chatDatabase().query("SELECT inbox_id FROM worker_chat_runs WHERE run_id=?").get(run.runId) as {inbox_id:string};
 const entered=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
 const executing=withChatPluginResources(f.worker,row.inbox_id,async()=>{entered.resolve();await finish.promise;});await entered.promise;
 await expect(client.cancel(run)).rejects.toThrow("chat_documents_cleanup_pending");expect(f.retained(run.runId)).toBe(true);
 finish.resolve();await executing;await client.cancel(run);
 // The coordinator durably acknowledges before calling the optional release hook.
 f.store.cancel(run.runId);f.store.acknowledgeCancellation(run.runId);client.release(run);
 expect(f.retained(run.runId)).toBe(false);
});

test("missing fixed package bytes yield explicit unavailability without substituting current resources",async()=>{
 const f=await fixture(),run=f.admit();
 chmodSync(join(f.pkg.root,"skills/guide"),0o700);unlinkSync(join(f.pkg.root,"skills/guide/SKILL.md"));
 const envelope=await f.documents.dispatch(run);expect(envelope?.reason).toBe("plugin_documents_unavailable");expect(envelope?.snapshot).toEqual([]);
 const response=await f.post({run,pluginDocuments:envelope});expect(response?.status).toBe(202);
 const accepted=await response!.json() as {inboxId:string};
 expect(chatRoomPrompt(f.worker,accepted.inboxId)?.instruction).toContain("Plugin help is unavailable");
 await withChatPluginResources(f.worker,accepted.inboxId,async resources=>{expect(resources).toBeUndefined();});
 expect(f.control.plugins().retainedResources().some(r=>r.id===`chat:${run.runId}`)).toBe(true);
});
test("a retained Chat selection survives global collection until positive terminal release",async()=>{
 const f=await fixture(),run=f.admit();await f.deliver(run);
 f.plugins.remove("manual",1);const references=new PluginReferences(f.control.plugins());
 expect(await references.collectUnreferencedPluginPackages()).toEqual([]);expect(existsSync(f.pkg.root)).toBe(true);
 f.store.finish(run.runId);f.documents.release(run.runId);
 expect(await references.collectUnreferencedPluginPackages()).toContainEqual(f.pkg.ref);expect(existsSync(f.pkg.root)).toBe(false);
});
