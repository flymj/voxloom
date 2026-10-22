import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {inProcess,llmGateway} from "@aerie/agent-core";
import {RuntimeHost,type GenericRunInput} from "../src/runtime/runtime-host.ts";
import {ExecutorSessionStore} from "../src/executor/session-store.ts";
import {resolvePaths} from "../src/config/paths.ts";
import {preparePluginResources,pluginResourcesDigest} from "../src/executor/plugin-resources.ts";
const cleanups:Array<()=>void|Promise<void>>=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
async function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-runtime-")));cleanups.push(()=>{execFileSync("chmod",["-R","u+w",root]);rmSync(root,{recursive:true,force:true});});const paths=resolvePaths(join(root,"data"));mkdirSync(paths.runtimeDataDir,{recursive:true});
 writeFileSync(join(paths.runtimeDataDir,"runtime-models.json"),JSON.stringify({schema_version:"flyclaw.runtime.models.v1",providers:{fixture:{label:"Fixture"}},catalog:{"fixture:model":{id:"fixture:model",provider:"fixture",label:"Fixture",capabilities:["text_generation"]}}}));
 const transfers=["dws","a1","github"].map(id=>{const content="---\nname: usage\ndescription: Original guide\n---\nOriginal "+id+" bytes\n",declaration={skills:[{id:`${id}:usage`,description:"Manifest guide",entry:"skills/usage/SKILL.md",resources:["references/api.md"]}],scripts:["scripts/check.py"]};const files=Object.entries({"skills/usage/SKILL.md":content,"references/api.md":"API exact\n","scripts/check.py":"print('exact')\n"}).map(([path,value])=>({path,sha256:sha(value),contentBase64:Buffer.from(value).toString("base64")}));return {ref:{pluginId:id,version:"1.0.0",digest:sha(id)},declaration,files,resourcesDigest:pluginResourcesDigest(declaration,files),skillIds:[`${id}:usage`]};});
 const prepared=await preparePluginResources({root:join(root,"prepared"),preparationId:"prepare-test",packages:transfers});
 const input:GenericRunInput={correlationId:"plugin-test",sessionScopeId:"plugin-session",workspaceId:"plugin-work",instructionRevision:1,requestedCapabilities:["read"],modelId:"fixture:model",instructions:["Read requested resources."],message:"Read the plugin guides.",limits:{max_wall_seconds:30,max_effects:16},pluginResources:{...prepared,transfers}} as GenericRunInput;
 return {root,paths,transfers,prepared,input};
}
function gateway(calls:Array<{name:string,args:Record<string,unknown>}>,requests:llmGateway.ModelRequest[]):llmGateway.ModelGateway{return {async *astream(request){requests.push(request);const call=calls[requests.length-1];if(!call){yield {kind:"model.content.delta",payload:{delta:"Done."}};yield {kind:"model.stop",payload:{reason:"stop"}};return;}const id=`call-${requests.length}`,argumentsText=JSON.stringify(call.args);yield {kind:"model.tool.request.started",payload:{index:0,call_id:id,name:call.name}};yield {kind:"model.tool.arguments.delta",payload:{index:0,call_id:id,delta:argumentsText}};yield {kind:"model.tool.request.completed",payload:{index:0,call_id:id,name:call.name,arguments:argumentsText}};yield {kind:"model.stop",payload:{reason:"tool_calls"}};}};}
test("actual Runtime freezes qualified plugin docs and reads original entry/reference/script bytes",async()=>{
 const f=await fixture(),requests:llmGateway.ModelRequest[]=[];
 const calls=[{name:"skill.list_resources",args:{skill_id:"github:usage"}},...["dws","a1","github"].map(id=>({name:"skill.read_resource",args:{resource_ref:`${id}:usage:references/package/skills/usage/SKILL.md`}})),{name:"skill.read_resource",args:{resource_ref:"github:usage:references/package/references/api.md"}},{name:"skill.read_resource",args:{resource_ref:"github:usage:references/package/scripts/check.py"}}];
 const host=await RuntimeHost.start({paths:f.paths,sessionStore:new ExecutorSessionStore(join(f.paths.runtimeDataDir,"sessions.json")),modelGateway:gateway(calls,requests)});cleanups.push(()=>host.close());let started:any;
 const result=await host.run(f.input,{onStarted:async(value)=>{started=value;}});
 expect({status:result.status,error:result.errorText}).toEqual({status:"completed",error:""});
 const outputs=requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(m=>m.role==="tool").map(m=>JSON.parse(String(m.content)));
 expect(outputs).toHaveLength(6);expect(outputs.every(o=>o.status==="completed")).toBe(true);
 for(let i=0;i<3;i++)expect(outputs[i+1].output.content).toContain(`Original ${["dws","a1","github"][i]} bytes`);
 expect(outputs[4].output.content).toBe("API exact\n");expect(outputs[5].output.content).toBe("print('exact')\n");
 expect(started.pluginResourceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);expect(f.transfers.map(p=>p.resourcesDigest)).not.toContain(started.pluginResourceDigest.slice(7));
});
test("actual started Runtime advertises the mounted process path and routes run_command with admitted triple",async()=>{
 const f=await fixture(),dir=join(f.root,"bin");mkdirSync(dir);writeFileSync(join(dir,"fourth"),"#!/bin/sh\necho trusted-fourth\n",{mode:0o755});const contexts:inProcess.HostProcessPathContext[]=[];const requests:llmGateway.ModelRequest[]=[];
 const host=await RuntimeHost.start({paths:f.paths,sessionStore:new ExecutorSessionStore(join(f.paths.runtimeDataDir,"sessions.json")),modelGateway:gateway([{name:"bash",args:{argv:["fourth"],purpose:"Verify trusted path",environment:{PATH:""}}}],requests),hostProcessPath:{forRun(context:inProcess.HostProcessPathContext){contexts.push(context);return {prependPath:[dir],bindingDigest:`sha256:${sha("binding")}`};}}} as any);cleanups.push(()=>host.close());
 expect(host.pluginCommandsSupported).toBe(true);let started:any;const result=await host.run({...f.input,requestedCapabilities:["read","write"],repositoryRoot:f.root},{onStarted:async value=>{started=value;}});
 expect(result.status).toBe("completed");expect(contexts.length).toBeGreaterThan(0);expect(contexts[0]).toEqual({runId:started.runtimeRunId,sessionId:started.runtimeSessionId,clientRequestId:"voxloom:plugin-test"});expect(JSON.stringify(requests.findLast(request => request.purpose !== "completion_confirmation")!.messages)).toContain("trusted-fourth");
});

test("actual Runtime refuses a selected user Skill colliding with a qualified plugin before admission",async()=>{
 const f=await fixture();const source=join(f.root,"usage");mkdirSync(source);writeFileSync(join(source,"SKILL.md"),"---\nname: usage\nid: github:usage\ndescription: User guide\n---\nUser body\n");
 const {AgentSkillStore}=await import("../src/skills/agent-skill-store.ts");const skills=new AgentSkillStore(f.paths.root);const installed=skills.install("11111111-1111-4111-8111-111111111111",source);
 const requests:llmGateway.ModelRequest[]=[];const host=await RuntimeHost.start({paths:f.paths,sessionStore:new ExecutorSessionStore(join(f.paths.runtimeDataDir,"sessions.json")),modelGateway:gateway([],requests)});cleanups.push(()=>host.close());let admitted=false;
 await expect(host.run({...f.input,agentId:"11111111-1111-4111-8111-111111111111",skills:[{name:installed.name,digest:installed.digest}]},{onStarted:async()=>{admitted=true;}})).rejects.toThrow("plugin_skill_conflict");expect(admitted).toBe(false);expect(requests).toEqual([]);
});
