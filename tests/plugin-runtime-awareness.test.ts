import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { buildPluginResourceTransfers, preparePluginResources } from "../src/executor/plugin-resources.ts";
import { bindRunPluginResources, pluginSkillIndex, readRunPluginResource, pluginAwareness } from "../src/skills/plugin-skills.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { completeBuiltinChat } from "../src/runtime/builtin-chat.ts";
const A="11111111-1111-4111-8111-111111111111", B="22222222-2222-4222-8222-222222222222";
const cleanups:(()=>void)[]=[];
afterEach(()=>cleanups.splice(0).reverse().forEach(fn=>fn()));
async function fixture() {
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-awareness-")));cleanups.push(()=>removeBuiltinFixture(root));
 const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});cleanups.push(()=>store.close());
 const registry=new PluginRegistry(store.plugins());
 const source=writePluginPackage(root,{id:"github",files:{"skills/guide/nested/help.md":"captured help","auth.ts":"export function createAuthAdapter(){throw Error(123)}"}});
 const file=join(source,"plugin.json"),manifest=JSON.parse(readFileSync(file,"utf8"));manifest.auth={adapter:"auth.ts",kinds:["device_code"],allowedAuthorizationOrigins:["https://example.test"]};manifest.skills[0].name="usage";manifest.skills[0].resources=["skills/guide/nested/help.md"];writeFileSync(file,JSON.stringify(manifest));
 const pkg=await registry.installDirectory(source);await registry.activate(pkg.ref,0);
 store.installations().setInstalled(A,"github",{installed:true,expectedRevision:0,idempotencyKey:"install"});
 const admit=(user:string)=>store.admitRequest(user,{source:{provider:"web",connectionScope:"web",conversationId:"c",messageId:randomUUID()},agent:{ownerAccountId:B,agentId:"shared",revision:1},input:"task",policy:{revision:1,catalogRevision:1,actionIds:["a1.workitem.get"]},idempotencyKey:randomUUID()});
 const a=admit(A),b=admit(B),transfers=await buildPluginResourceTransfers([pkg]);
 const resources={...await preparePluginResources({root:join(root,"prepared"),preparationId:"prepared",packages:transfers}),transfers};
 const snapshot=bindRunPluginResources(store.snapshots().get(a.requestId)!,resources,{canExecute:false});
 return {root,store,resources,snapshot,other:store.snapshots().get(b.requestId)!};
}
test("installed disconnected common Skills are qualified and private to the initiator; Chat has no commands",async()=>{
 const {snapshot,other}=await fixture();
 expect(pluginSkillIndex(snapshot).map(s=>s.name)).toContain("github:usage");expect(pluginSkillIndex(other)).toEqual([]);
 expect(pluginSkillIndex(snapshot)[0]?.description).toBe("Plugin guide");
 expect(pluginAwareness(snapshot).plugins[0]?.commands).toEqual([]);
 expect(pluginAwareness(snapshot).plugins[0]?.connection).toBe("not_connected");
 expect(await readRunPluginResource(snapshot,"github:usage","SKILL.md")).toContain("Use the plugin");
 expect(await readRunPluginResource(snapshot,"github:usage","nested/help.md")).toBe("captured help");
 for(const path of ["../plugin.json","/etc/passwd","nested/../../plugin.json","plugin.json"])expect(await readRunPluginResource(snapshot,"github:usage",path)).toBeNull();
 expect(await readRunPluginResource(snapshot,"usage","SKILL.md")).toBeNull();
 expect(JSON.stringify(pluginAwareness(snapshot))).not.toMatch(/root|digest|config|generation/i);
});
test("unprepared or cancelled plugin documents are unavailable",async()=>{
 const {snapshot,store}=await fixture(),raw=store.snapshots().get(snapshot.runId)!;
 expect(await readRunPluginResource(raw,"github:usage","SKILL.md")).toBeNull();
 const abort=new AbortController();abort.abort();
 expect(await readRunPluginResource(snapshot,"github:usage","SKILL.md",{signal:abort.signal})).toBeNull();
});
test("Chat awaits async documents and cancellation interrupts the reader",async()=>{
 const controller=new AbortController();let rounds=0;let seenSignal:AbortSignal|undefined;
 const result=completeBuiltinChat({systemPrompt:"",skills:[{name:"github:usage",description:"usage"}],signal:controller.signal,cancelled:()=>controller.signal.aborted,onDelta:()=>{throw Error("no output after cancel")},
 read:async(_skill,_path,signal)=>{seenSignal=signal;controller.abort();return "private";},complete:async()=>{rounds++;return '{"voxloom_builtin_read":[{"skill":"github:usage"}]}';}});
 expect(await result).toBeNull();expect(seenSignal).toBe(controller.signal);expect(rounds).toBe(1);
});
test("Chat refuses oversized documents without truncation and bounds total bytes",async()=>{
 let rounds=0;
 const answer=await completeBuiltinChat({systemPrompt:"",skills:[{name:"github:usage",description:"usage"}],cancelled:()=>false,onDelta:()=>{},read:async()=>"x".repeat(256*1024+1),complete:async({systemPrompt})=>{if(rounds++===0)return '{"voxloom_builtin_read":[{"skill":"github:usage"}]}';expect(systemPrompt).toContain("unavailable");expect(systemPrompt).not.toContain("x".repeat(100));return "answer";}});
 expect(answer).toBe("answer");
});

test("authless package uses real supervised exec without manufacturing an account; reinstall cannot restore old grant",async()=>{
 const {root,store}=await fixture();
 const {createHash}=await import("node:crypto"),{chmodSync}=await import("node:fs");
 const {createNativeCliHost}=await import("../src/accounts/personal-tools/native-cli-host.ts");
 const {createDwsProviderRuntime}=await import("../src/accounts/personal-tools/provider-runtime.ts");
 const {pluginRunScope}=await import("./helpers/plugin-run.ts");
 const binary="#!/bin/sh\nprintf 'authless-marker'\n";
 const adapter=`export function createCommandAdapter(){return {async prepare(ctx,argv){if(ctx.credentialGeneration!==null||ctx.identity!==null||ctx.launchScope.credentialRoot!==null)throw Error('invented_account');const root=ctx.launchScope.temporaryRoot;return {prepared:ctx.launchScope.prepare({dependencyId:'cli',argv,environment:{HOME:root,TMPDIR:root},cwd:root}),deadlineAt:ctx.deadline,cleanup(){},credentialMasks:[]}}}}`;
 const source=writePluginPackage(root,{id:"no-auth",files:{"cli":binary,"command.ts":adapter}});
 const manifest=join(source,"plugin.json"),def=JSON.parse(readFileSync(manifest,"utf8"));
 def.commands=[{alias:"probe",adapter:"command.ts",executable:"cli",platforms:[process.platform]}];
 def.dependencies=[{id:"cli",source:"package",path:"cli",sha256:createHash("sha256").update(binary).digest("hex"),executable:true}];
 writeFileSync(manifest,JSON.stringify(def));chmodSync(join(source,"cli"),0o755);const registry=new PluginRegistry(store.plugins()),pkg=await registry.installDirectory(source);await registry.activate(pkg.ref,0);
 store.installations().setInstalled(A,"no-auth",{installed:true,expectedRevision:0,idempotencyKey:"install-noauth"});
 const scope=pluginRunScope(store,A),request=store.assertRuntimeConnection(scope.runtimeClaim,scope.connection).requestId;
 const captured=store.snapshots().get(request)!,entry=captured.entries.find(e=>e.ref.pluginId==="no-auth")!;
 const transfers=await buildPluginResourceTransfers(captured.entries.map(e=>store.plugins().version(e.ref).pkg));
 const prepared=await preparePluginResources({root:join(root,"exec-prepared"),preparationId:"exec-prepare",packages:transfers});
 store.snapshots().recordPreparation(request,transfers,{sessionId:"session",preparationId:"exec-prepare",receipts:prepared.receipts});
 const runtime=createDwsProviderRuntime({platformRoot:root,store,env:{}}),host=createNativeCliHost({store,runtime});
 const invoke=()=>host.execute({userId:A,cli:"probe",bindingId:entry.commandBindings[0]!.id,preparation:{sessionId:"session",preparationId:"exec-prepare"},argv:["--version"],runScope:scope,signal:new AbortController().signal,deadlineAt:Date.now()+8000,runTag:request});
 try {
  let spawns=0;const start=store.startClaimedProcess.bind(store);store.startClaimedProcess=((...args:Parameters<typeof start>)=>{spawns++;return start(...args);}) as typeof start;
  const result=await invoke();expect(result.status).toBe("completed");expect(result.stdout).toBe("authless-marker");
  expect(store.snapshots().get(request)?.entries.find(e=>e.ref.pluginId==="no-auth")?.accountGeneration).toBeNull();
  expect(store.accounts(A).some(a=>a.provider==="no-auth"&&a.state==="connected")).toBe(false);
  expect(spawns).toBe(1);
  const {existsSync,readdirSync}=await import("node:fs");
  const invocation=join(root,"personal-auth-invocations");if(existsSync(invocation))expect(readdirSync(invocation)).toEqual([]);
  const arm=store.armExec.bind(store);
  store.armExec=((...args:Parameters<typeof arm>)=>{const installed=store.installations().get(A,"no-auth");store.installations().setInstalled(A,"no-auth",{installed:false,expectedRevision:installed.revision,idempotencyKey:"remove-noauth"});return arm(...args);}) as typeof arm;
  expect((await invoke()).status).toBe("failed");expect(spawns).toBe(1);store.armExec=arm;
  expect((await invoke()).reason).toBe("plugin_installation_revoked");
  const removed=store.installations().get(A,"no-auth");store.installations().setInstalled(A,"no-auth",{installed:true,expectedRevision:removed.revision,idempotencyKey:"reinstall-noauth"});
  expect((await invoke()).reason).toBe("plugin_installation_revoked");
  expect(store.inspectProviderClaim(A,"no-auth")).toBeNull();
 } finally {await runtime.shutdown();}
});

test("Chat cancels a pending asynchronous read without waiting for it or starting another completion",async()=>{
 const controller=new AbortController();let calls=0;let entered!:()=>void;const reading=new Promise<void>(resolve=>entered=resolve);
 const task=completeBuiltinChat({systemPrompt:"",skills:[{name:"github:usage",description:"usage"}],signal:controller.signal,cancelled:()=>controller.signal.aborted,onDelta:()=>{throw Error("leak")},read:(_s,_p,signal)=>{expect(signal).toBe(controller.signal);entered();return new Promise<string|null>(()=>{});},complete:async()=>{calls++;return '{"voxloom_builtin_read":[{"skill":"github:usage"}]}';}});
 await reading;controller.abort();expect(await Promise.race([task,Bun.sleep(50).then(()=>"hung")])).toBeNull();expect(calls).toBe(1);
});
test("Chat byte budget spans both document rounds",async()=>{
 let rounds=0;const doc="a".repeat(256*1024);
 const answer=await completeBuiltinChat({systemPrompt:"",skills:[{name:"github:usage",description:"usage"}],cancelled:()=>false,onDelta:()=>{},read:async()=>doc,complete:async({systemPrompt})=>{
  if(rounds++===0)return '{"voxloom_builtin_read":[{"skill":"github:usage"},{"skill":"github:usage"}]}';
  if(rounds===2)return '{"voxloom_builtin_read":[{"skill":"github:usage"}]}';
  expect(systemPrompt.match(new RegExp(doc,"g"))).toHaveLength(2);expect(systemPrompt).toContain("unavailable");return "bounded";
 }});expect(answer).toBe("bounded");
});

test("actual tool-free Chat reads trusted prepared installed documents and unprepared Chat stays core-only",async()=>{
 const {root,resources}=await fixture();
 const {RuntimeHost}=await import("../src/runtime/runtime-host.ts"),{Registry}=await import("../src/storage/registry.ts"),{resolvePaths}=await import("../src/config/paths.ts");
 const paths=resolvePaths(join(root,"chat")),registry=Registry.open(paths.registryDb);
 let requests=0;const prompts:string[]=[];
 const provider=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request){
  const body=await request.json() as {messages:{content:string}[];tools?:unknown[]};expect(body.tools??[]).toEqual([]);const prompt=body.messages[0]!.content;prompts.push(prompt);
  const text=requests++%2===0?'{"voxloom_builtin_read":[{"skill":"github:usage","path":"nested/help.md"}]}':prompt.includes("captured help")?"prepared answer":"core only";
  return new Response(`data: ${JSON.stringify({id:"chat",object:"chat.completion.chunk",created:0,model:"chat",choices:[{index:0,delta:{role:"assistant",content:text},finish_reason:null}]})}\n\ndata: [DONE]\n\n`,{headers:{"content-type":"text/event-stream"}});
 }});
 let host:Awaited<ReturnType<typeof RuntimeHost.start>>|undefined;
 try {
  host=await RuntimeHost.start({paths,sessionStore:registry});
  await host.config("runtime.config.upsert_provider",{provider_id:"fixture",label:"Fixture",api_format:"openai",base_url:`${provider.url.origin}/v1`,api_key:"fixture"});
  await host.config("runtime.config.upsert_model",{model_id:"fixture:chat",provider_id:"fixture",upstream_model:"chat",label:"Chat",api_format:"openai",capabilities:["text_generation","tool_use"]});
  const input={chatIsolation:true,correlationId:"prepared",sessionScopeId:"shared:prepared",workspaceId:"room",instructionRevision:1,requestedCapabilities:["read"] as const,instructions:["Agent"],modelId:"fixture:chat",message:"Read docs"};
  expect((await host.run({...input,pluginResources:resources})).resultText).toBe("prepared answer");
  expect((await host.run({...input,correlationId:"anonymous",sessionScopeId:"shared:anonymous"})).resultText).toBe("core only");
  expect(prompts[0]).toContain("github:usage");expect(prompts[2]).not.toContain("github:usage");expect(prompts[2]).not.toContain("voxloom-product-guide");
 }finally{await host?.close();registry.close();await provider.stop(true);}
},15000);

test("real prepared reader promptly refuses a FIFO without leaving an open reader after cancellation", async () => {
 const {resources,snapshot}=await fixture();
 const {chmodSync,unlinkSync,openSync,closeSync,constants}=await import("node:fs");
 const path=join(resources.packages[0]!.root,"skills/guide/nested/help.md");
 chmodSync(join(path,".."),0o700);unlinkSync(path);
 expect(Bun.spawnSync(["/usr/bin/mkfifo",path]).exitCode).toBe(0);
 const controller=new AbortController();
 const pending=readRunPluginResource(snapshot,"github:usage","nested/help.md",{signal:controller.signal});
 await Bun.sleep(25);controller.abort();
 const result=await Promise.race([pending,Bun.sleep(150).then(()=>"blocked")]);
 // A nonblocking writer succeeds only if a leaked/pending FIFO reader remains.
 let lingeringReader=false;
 try {const writer=openSync(path,constants.O_WRONLY|constants.O_NONBLOCK);lingeringReader=true;closeSync(writer);} catch(error) {expect((error as NodeJS.ErrnoException).code).toBe("ENXIO");}
 await pending;
 expect(result).toBeNull();expect(lingeringReader).toBe(false);
});
