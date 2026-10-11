import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createHash } from "node:crypto";
import { LinkChannel, bunLinkSocketHandlers } from "../src/executor/link-channel.ts";
import { linkSchemas, startExecutorLinkServer } from "../src/executor/link-server.ts";
import { MAX_FRAME_BYTES, encodeMessageWithSizeError } from "../src/executor/link-protocol.ts";
import { pluginResourcesDigest } from "../src/executor/plugin-resources.ts";
const cleanup: Array<()=>void> = [];
afterEach(()=>{for(const fn of cleanup.splice(0).reverse()) fn();});
const declaration={skills:[],scripts:[]};
const ref={pluginId:"example",version:"1.0.0",digest:"a".repeat(64)};
const transfer={ref,declaration,resourcesDigest:pluginResourcesDigest(declaration,[]),files:[],skillIds:[]};
const receipt={ref,resourcesDigest:transfer.resourcesDigest,documentsReady:true,reason:null};
const snapshot=[{ref,skillIds:[],commandBindings:[{id:"binding-1",alias:"example"}],preparation:null}];
async function fixture(mode:"old"|"current"|"refused"|"bad-receipt"|"held"|"collision"="current") {
 const dir=mkdtempSync(join(tmpdir(),"plugin-link-")); chmodSync(dir,0o750);cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));
 const server=await startExecutorLinkServer({linkDir:dir,linkGroupGid:process.getgid!(),secret:"synthetic-plugin-secret-1234567890",parentPort:{async bindRun(){},async authorize(){return {status:"deny",code:"denied"};},async *execute(){}},endRun(){},readiness:()=>({state:"unknown",capabilityReady:false,reason:null}),modelToken:()=>({token:"unused",url:"http://127.0.0.1:9"})});
 cleanup.push(()=>server.stop());const dispatches:any[]=[],saved:any[]=[],exec:any[]=[]; const hold=Promise.withResolvers<any>();let client!:LinkChannel;
 const socket=await Bun.connect({unix:join(dir,"executor.sock"),socket:bunLinkSocketHandlers(transport=>{
  client=new LinkChannel({side:"client",secret:"synthetic-plugin-secret-1234567890",transport,maxQueuedWriteBytes:MAX_FRAME_BYTES+4});
  if(mode!=="old")client.register("plugins.support",{params:z.object({}).strict(),codes:["plugin_unsupported"],handler:()=>{if(mode==="refused")throw Error("plugin_unsupported");return {resourceProtocol:1,commandProtocol:1};}});
  client.register("plugins.prepare",{params:z.any(),codes:[],handler:p=>mode==="held"?hold.promise:p.packages.map((item:any)=>({...receipt,ref:item.ref,resourcesDigest:mode==="bad-receipt"?"b".repeat(64):item.resourcesDigest}))});
  client.register("run.dispatch",{params:mode==="old"?linkSchemas.dispatchParams:z.any(),codes:["plugin_namespace_conflict"],handler:p=>{if(mode==="collision")throw Error("plugin_namespace_conflict");dispatches.push(p);return {runtimeRunId:"runtime-1",taskId:"task-1"};}});
  client.register("echo",{params:z.any(),codes:[],handler:p=>p});
  return client;
 })});cleanup.push(()=>socket.end());await client.ready;
 while(!server.isLive())await Bun.sleep(1);
 const args={input:{},personal:{policyInput:{},deadlineAt:Date.now()+10000,bind:async()=>"admitted"},plugins:{snapshot,packages:[transfer],prepared:(fact:any)=>{saved.push(fact);},execute:async(id:string,argv:string[])=>{exec.push([id,argv]);return {status:"completed" as const,stdout:"ok",stderr:"",returncode:0,truncated:false,reason:null};}}};
 return {server,client,args,dispatches,saved,exec,hold};
}
test("only unknown plugins.support selects strict legacy and omits both plugin fields",async()=>{
 const f=await fixture("old");await f.server.dispatchRun(f.args);
 expect(f.dispatches[0]).not.toHaveProperty("pluginSnapshot");expect(f.dispatches[0]).not.toHaveProperty("pluginPreparationId");expect(f.saved).toEqual([]);
 const denied=await fixture("refused");await expect(denied.server.dispatchRun(denied.args)).rejects.toThrow();expect(denied.dispatches).toEqual([]);
});
test("accepted preparation is correlated and plugin dispatch contains only its public frozen projection",async()=>{
 const f=await fixture();await f.server.dispatchRun(f.args);
 expect(f.saved).toHaveLength(1);expect(f.saved[0]).toMatchObject({preparationId:expect.any(String),sessionId:expect.any(String),receipts:[receipt]});
 expect(f.dispatches[0]).toMatchObject({pluginPreparationId:f.saved[0].preparationId,pluginSnapshot:[{...snapshot[0],preparation:receipt}]});
 expect(linkSchemas.dispatchParams.safeParse(f.dispatches[0]).success).toBe(false);
});
test("digest mismatch never persists receipts or advertises documents",async()=>{
 const f=await fixture("bad-receipt");await expect(f.server.dispatchRun(f.args)).rejects.toThrow();expect(f.saved).toEqual([]);expect(f.dispatches).toEqual([]);
});
test("disconnected preparation cannot persist or dispatch after its response",async()=>{
 const f=await fixture("held");const promise=f.server.dispatchRun(f.args);promise.catch(()=>{});await Bun.sleep(30);f.client.close();f.hold.resolve([receipt]);await expect(promise).rejects.toThrow();expect(f.saved).toEqual([]);expect(f.dispatches).toEqual([]);
});
test("plugins.execute requires this authenticated bound run and captured binding",async()=>{
 const f=await fixture();const started=await f.server.dispatchRun(f.args);
 const request={runRef:started.runRef,bindingId:"binding-1",argv:["read"]};
 await expect(f.client.call("plugins.execute",request)).rejects.toThrow();expect(f.exec).toEqual([]);
 await f.client.call("personal.bindRun",{runRef:started.runRef,runtimeRunId:"runtime-1",executionRunId:"task-1"});
 await expect(f.client.call("plugins.execute",{...request,bindingId:"foreign"})).rejects.toThrow();
 expect(await f.client.call("plugins.execute",request)).toMatchObject({stdout:"ok"});expect(f.exec).toEqual([["binding-1",["read"]]]);
 f.server.releaseRun(started.runRef);await expect(f.client.call("plugins.execute",request)).rejects.toThrow();
});
test("actual oversized envelope refuses locally with fixed code and keeps connection usable",async()=>{
 const f=await fixture();let received=0;f.client.register("oversize",{params:z.any(),codes:[],handler:()=>{received++;return {};}});
 // Client-to-parent unknown method is useful here: oversize must fail before any remote dispatch.
 await expect(f.client.call("oversize","x".repeat(MAX_FRAME_BYTES),{oversizeErrorCode:"plugin_preparation_too_large"} as any)).rejects.toThrow("plugin_preparation_too_large");
 expect(f.client.isClosed).toBe(false);expect(received).toBe(0);
 await expect(f.client.call("unknown",{})).rejects.toThrow("link_method_unknown");
 expect(()=>encodeMessageWithSizeError({type:"call",id:0,method:"ok",params:{},deadlineAt:null} as any,"plugin_preparation_too_large" as any)).toThrow("link_protocol_error");
});

test("support belongs to selected authenticated connection and is independent of dispatch",async()=>{
 const f=await fixture();expect(await f.server.probePluginSupport()).toBe(true);expect(f.server.pluginSupport()).toBe(true);expect(f.dispatches).toEqual([]);f.client.close();await Bun.sleep(5);expect(f.server.pluginSupport()).toBeNull();
 const old=await fixture("old");expect(await old.server.probePluginSupport()).toBe(false);expect(old.server.pluginSupport()).toBe(false);
});

test("namespace collision remains an explicit fixed dispatch refusal",async()=>{
 const f=await fixture("collision");await expect(f.server.dispatchRun(f.args)).rejects.toThrow("executor_plugin_namespace_conflict");expect(f.dispatches).toEqual([]);
});

test("one maximum 16 MiB resource transfer crosses the actual plugin link atomically",async()=>{
 const f=await fixture();const bytes=Buffer.alloc(1024*1024,120),files=Array.from({length:16},(_,i)=>({path:`scripts/${i}.txt`,sha256:createHash("sha256").update(bytes).digest("hex"),contentBase64:bytes.toString("base64")}));const declaration={skills:[],scripts:files.map(f=>f.path)};const large={ref,declaration,files,skillIds:[],resourcesDigest:pluginResourcesDigest(declaration,files)};
 await f.server.dispatchRun({...f.args,plugins:{...f.args.plugins,packages:[large]}});expect(f.saved).toHaveLength(1);expect(f.saved[0].receipts[0].resourcesDigest).toBe(large.resourcesDigest);expect(f.dispatches).toHaveLength(1);expect(f.client.isClosed).toBe(false);
});
