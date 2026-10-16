import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import type { SkillsExecutionPort, SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { GrantStore } from "../src/grants/store.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { groupSkillInstallAccount } from "../src/skills/group-skill-install.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch {} } });
const until = async (check: () => boolean) => { for (let i=0;i<400;i++) { if (check()) return; await Bun.sleep(10); } throw Error("timeout"); };
const ctx = (callId: string) => ({ signal: new AbortController().signal, deadlineAt: Date.now()+30000, runId: "r", callId });
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-group-install-")));
  cleanups.push(() => rmSync(root,{recursive:true,force:true}));
  const paths = resolvePaths(root), registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const invitation = registry.accounts().createInvitation({maxUses:2});
  const sourceAccount = (await registry.accounts().register({invitationCode:invitation.code,username:"source",password:"Account-password-123"})).user;
  const requester = (await registry.accounts().register({invitationCode:invitation.code,username:"requester",password:"Account-password-123"})).user;
  const sourcePaths = prepareAccountTenant(paths,sourceAccount.userId).paths;
  prepareAccountTenant(paths,requester.userId);
  const agent = registry.createAgent({displayName:"Group",modelId:"fixture.model",instructions:"Go"});
  registry.createConnection({connectionId:"c",displayName:"D",clientId:"app",robotCode:"robot",secretRef:"dingtalk/c",secretGeneration:1});
  registry.discover({provider:"dingtalk",connectionId:"c",conversationId:"g",conversationKind:"group",displayName:"G",seenAt:1});
  const installation = registry.bindGroup("c","g",agent.agentId,null);
  const grants = GrantStore.open(root); cleanups.push(() => grants.close());
  const grant = grants.create({kind:"operator"},{family:"skill",principal:{kind:"account",accountId:sourceAccount.userId},audience:{kind:"installation_members",hostAccountId:PLATFORM_OWNER_ACCOUNT_ID,ref:installation.installationId,bindingEpoch:installation.bindingEpoch},items:[{kind:"skill_library",all:true}]},{acknowledged:["grant:skill"]});
  const scope = {installationId:installation.installationId,hostAccountId:PLATFORM_OWNER_ACCOUNT_ID,bindingEpoch:installation.bindingEpoch,accountId:sourceAccount.userId};
  const source = join(root,"agent-homes",agent.agentId,"package"); mkdirSync(source,{recursive:true});
  writeFileSync(join(source,"SKILL.md"),"---\nname: group-installed\ndescription: Group installed skill\n---\nGROUP_INSTALL_MARKER\n");
  writeProvisionsRoot(root,{schemaVersion:1,revision:1,channels:[],providers:[{providerId:"fixture",label:"Fixture",baseUrl:"http://127.0.0.1:1",apiKey:"key",apiFormat:"openai",models:["model"],sharedModels:["model"]}]});
  mkdirSync(paths.runtimeDataDir,{recursive:true});
  writeFileSync(join(paths.runtimeDataDir,"runtime-models.json"),JSON.stringify({schema_version:"flyclaw.runtime.models.v1",providers:{fixture:{label:"Fixture"}},catalog:{"fixture.model":{id:"fixture.model",provider:"fixture",label:"Fixture",capabilities:["text_generation"]}}}));
  return {root,paths,registry,agent,installation,grants,grant,scope,source,sourcePaths,sourceAccount,requester};
}
function assertTarget(f: Awaited<ReturnType<typeof fixture>>) {
  expect(SkillLibrary.open(f.sourcePaths.root).list().map(s=>s.name)).toEqual(["group-installed"]);
  expect(SkillLibrary.open(prepareAccountTenant(f.paths,f.requester.userId).root).list()).toEqual([]);
  expect(new AgentSkillStore(f.root).list(f.agent.agentId)).toEqual([]);
  expect(f.registry.getAgent(f.agent.agentId)!.skills).toEqual([]);
}
function tool(name: string,args: Record<string,unknown>,id: string): llmGateway.ModelStreamEvent[] {
 const body=JSON.stringify(args); return [{kind:"model.request.started",payload:{request_id:id}},{kind:"model.tool.request.started",payload:{index:0,call_id:id,name}},{kind:"model.tool.arguments.delta",payload:{index:0,call_id:id,delta:body}},{kind:"model.tool.request.completed",payload:{index:0,call_id:id,name,arguments:body}},{kind:"model.stop",payload:{reason:"tool_calls"}}];
}
test("foreground real Runtime installs in the unique shared skill source library and only the next run can load it",async()=>{
 const f=await fixture(); const requests:llmGateway.ModelRequest[]=[];
 const script=new llmGateway.ScriptedCorpusGateway([tool("host_skills.install",{source:f.source,enable:true},"install"),tool("skill.load",{skill_id:"group-installed"},"too-early"),[{kind:"model.content.delta",payload:{delta:"ok"}},{kind:"model.stop",payload:{reason:"stop"}}],tool("skill.load",{skill_id:"group-installed"},"next"),[{kind:"model.content.delta",payload:{delta:"ok"}},{kind:"model.stop",payload:{reason:"stop"}}]]);
 const host=await RuntimeHost.start({paths:f.paths,sessionStore:f.registry,modelGateway:{async *astream(req){requests.push(req);yield* script.astream(req);}}}); cleanups.push(()=>host.close());
 const input:GenericRunInput={correlationId:"first",sessionScopeId:"first",workspaceId:f.installation.workspaceId,agentId:f.agent.agentId,instructionRevision:f.agent.revision,skills:[],requestedCapabilities:["read"],modelId:f.agent.modelId,instructions:["Install"],message:"Install",groupSkillInstall:f.scope,hostGrant:{source:"conversation",sourceId:"message",installationId:f.installation.installationId,senderId:"human",senderDisplayName:"Human",requestText:"Install"}};
 expect((await host.run(input)).status).toBe("completed"); assertTarget(f);
 const first=JSON.stringify(requests); expect(first).toContain("future_run"); expect(first).not.toContain("GROUP_INSTALL_MARKER");
 const entries=SkillLibrary.open(f.sourcePaths.root).list();
 await host.run({...input,correlationId:"next",sessionScopeId:"next",extraSkillScope:{refs:entries.map(e=>({name:e.name,digest:e.digest,origin:"group_grant",owner:{kind:"account",accountId:f.sourceAccount.userId}}))}});
 expect(JSON.stringify(requests)).toContain("GROUP_INSTALL_MARKER");
},30000);

test.each(["valid","revoked","rebound","forged","owner-argument","subset"])("personal service group installation: %s",async mode=>{
 const f=await fixture(); const resolver=new GrantResolver(f.grants,{accountEnabled:id=>f.registry.accounts().getUser(id)?.enabled===true});
 let port:SkillsExecutionPort|null=null,self:SelfExecutionPort|null=null; const runs:GenericRunInput[]=[]; const extraPackages:Array<ReadonlyArray<{name:string}>>=[]; const done=Promise.withResolvers<{status:string}>();
 const link:PersonalExecutorLink={isLive:()=>true,dispatchRun:async a=>{port=a.skills??null;self=a.self??null;runs.push(a.input as never);extraPackages.push(a.skillPackages?.extra??[]);return{runRef:"ref",runtimeRunId:"rt",taskId:"task"};},resumeRun:async()=>({runtimeRunId:"rt",taskId:"task"}),runStatus:async()=>({status:"completed"}),cancelRun:async()=>{},awaitRun:()=>done.promise,releaseRun:()=>{}};
 const service=new PersonalToolsService({platformRoot:f.root,isUserEnabled:()=>true,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:["dws.doc.search"]}),skillSharing:{grants:resolver,bindingEpoch:()=>f.installation.bindingEpoch,groupInstallation:request=>mode==="forged"||request.agent.agentId!==f.agent.agentId?null:{...f.scope,bindingEpoch:mode==="rebound"&&port!==null?999:f.scope.bindingEpoch}},execution:{paths:f.paths,loadAgent:(_p,ref)=>f.registry.getAgent(ref.agentId),executor:{link:()=>link,boundaryVerified:()=>true}}}); cleanups.push(()=>service.close()); service.executorCallbacks();
 const admit=()=>service.admitChannelTask(f.requester.userId,{source:{provider:"dingtalk",connectionScope:"s",conversationId:"g",messageId:randomUUID()},agent:{ownerAccountId:PLATFORM_OWNER_ACCOUNT_ID,agentId:f.agent.agentId,revision:f.agent.revision},input:"install",policy:{revision:1,catalogRevision:1,actionIds:["dws.doc.search"]},idempotencyKey:randomUUID(),installation:f.scope,delegation:{kind:"account_share",installationId:f.installation.installationId,pluginIds:["dws"],requester:{subjectKind:"staff",subjectId:"sender",displayName:"Sender"}}});
 const task=await admit();
 await until(()=>port!==null);
 if(mode==="revoked") f.grants.revoke({kind:"operator"},f.grant.grantId,f.grant.revision);
 if(mode==="subset") f.grants.update({kind:"operator"},f.grant.grantId,{items:[{kind:"skill",name:"existing"}]},f.grant.revision,{acknowledged:["grant:skill"]});
 const operation=port!.invoke("install",{source:f.source,...mode==="owner-argument"?{accountId:f.requester.userId}:{}},ctx("install"));
 if(["revoked","rebound","forged","owner-argument"].includes(mode)) {await expect(operation).rejects.toBeDefined();expect(SkillLibrary.open(f.sourcePaths.root).list()).toEqual([]);}
 else {expect(await operation).toMatchObject({effective:mode==="subset"?"installed_unshared":"future_run"});assertTarget(f);expect(extraPackages[0]!.some(r=>r.name==="group-installed")).toBe(false);}
 await expect(port!.invoke("enable",{names:[],expected_revision:1},ctx("enable"))).rejects.toBeDefined();
 await expect(self!.invoke("update_config",{expected_revision:1,patch:{displayName:"Changed"}},ctx("config"))).rejects.toBeDefined();
 expect((await service.task(f.requester.userId,task.request.requestId)).request.agent.agentId).toBe(f.agent.agentId);
 if(mode==="valid") { done.resolve({status:"completed"}); await until(()=>runs.length===1); await admit(); await until(()=>runs.length===2); expect(extraPackages[1]!.map(r=>r.name)).toEqual(["group-installed"]); }

},30000);

test.each(["revoked","unbound","forged-target","forged-epoch","owner-argument","enable"])("foreground denies %s without touching any library or Agent",async mode=>{
 const f=await fixture(); const requests:llmGateway.ModelRequest[]=[];
 const script=new llmGateway.ScriptedCorpusGateway([tool(mode==="enable"?"host_skills.enable":"host_skills.install",mode==="enable"?{names:[],expected_revision:1}:{source:f.source,...mode==="owner-argument"?{accountId:f.requester.userId}:{}},"install"),[{kind:"model.content.delta",payload:{delta:"refused"}},{kind:"model.stop",payload:{reason:"stop"}}]]);
 const host=await RuntimeHost.start({paths:f.paths,sessionStore:f.registry,modelGateway:{async *astream(req){requests.push(req);if(requests.length===1){if(mode==="revoked")f.grants.revoke({kind:"operator"},f.grant.grantId,f.grant.revision);if(mode==="unbound")f.registry.unbindGroup(f.installation.installationId,f.installation.revision);}yield* script.astream(req);}}});cleanups.push(()=>host.close());
 await host.run({correlationId:mode,sessionScopeId:mode,workspaceId:f.installation.workspaceId,agentId:f.agent.agentId,instructionRevision:f.agent.revision,skills:[],requestedCapabilities:["read"],modelId:f.agent.modelId,instructions:["Install"],message:"Install",groupSkillInstall:{...f.scope,...mode==="forged-target"?{accountId:f.requester.userId}:{},...mode==="forged-epoch"?{bindingEpoch:999}:{}},hostGrant:{source:"conversation",sourceId:"message",installationId:f.installation.installationId,senderId:"human",senderDisplayName:"Human",requestText:"Install"}});
 expect(SkillLibrary.open(f.sourcePaths.root).list()).toEqual([]);expect(SkillLibrary.open(prepareAccountTenant(f.paths,f.requester.userId).root).list()).toEqual([]);expect(new AgentSkillStore(f.root).list(f.agent.agentId)).toEqual([]);expect(f.registry.getAgent(f.agent.agentId)!.skills).toEqual([]);
 expect(requests.at(-1)!.messages.filter(m=>m.role==="tool").map(m=>JSON.parse(String(m.content)))).toEqual([expect.objectContaining({status:"failed"})]);
},30000);

test("a waiting group run restores its original library target after RuntimeHost restart", async () => {
  const f = await fixture();
  const first = new llmGateway.ScriptedCorpusGateway([tool("ask_user_question", { prompt: "Install the shared skill?" }, "ask")]);
  let host = await RuntimeHost.start({ paths: f.paths, sessionStore: f.registry, modelGateway: first });
  const input: GenericRunInput = { correlationId: "restart-root", sessionScopeId: "restart-scope", workspaceId: f.installation.workspaceId,
    agentId: f.agent.agentId, instructionRevision: f.agent.revision, skills: [], requestedCapabilities: ["read"], modelId: f.agent.modelId,
    instructions: ["Install"], message: "Install", allowQuestionReply: true, groupSkillInstall: f.scope,
    hostGrant: { source: "conversation", sourceId: "message", installationId: f.installation.installationId, senderId: "human", senderDisplayName: "Human", requestText: "Install" } };
  expect((await host.run(input)).waitingForInput).toBe(true);
  await host.close();
  // A separate process clears Runtime executor caches, matching a real host restart.
  const scriptFile = join(f.root, "resume-test.ts");
  const source = `
    import { llmGateway } from ${JSON.stringify(import.meta.resolve("@aerie/agent-core"))};
    import { RuntimeHost } from ${JSON.stringify(new URL("../src/runtime/runtime-host.ts", import.meta.url).pathname)};
    import { Registry } from ${JSON.stringify(new URL("../src/storage/registry.ts", import.meta.url).pathname)};
    import { resolvePaths } from ${JSON.stringify(new URL("../src/config/paths.ts", import.meta.url).pathname)};
    const paths = resolvePaths(${JSON.stringify(f.root)}), registry = Registry.open(paths.registryDb);
    const script = new llmGateway.ScriptedCorpusGateway(${JSON.stringify([tool("host_skills.install", { source: f.source }, "restored-install"), [{ kind: "model.content.delta", payload: { delta: "ok" } }, { kind: "model.stop", payload: { reason: "stop" } }]])});
    const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: script });
    try { const result = await host.run(${JSON.stringify({ ...input, correlationId: "restart-answer", message: "Yes" })}); console.log(JSON.stringify({ status: result.status })); }
    finally { await host.close(); registry.close(); }
  `;
  await Bun.write(scriptFile, source);
  const child = Bun.spawn([process.execPath, "run", scriptFile], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, error: exit === 0 ? "" : error }).toEqual({ exit: 0, error: "" });
  expect(JSON.parse(output.trim()).status).toBe("completed");
  assertTarget(f);
}, 30000);

test("forget during a shared archive download fences the library write", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(url) !== "https://github.com/org/shared/archive/main.zip") return originalFetch(url, init);
    started.resolve(); await release.promise;
    const { buildZip } = await import("./helpers/archive-builders.ts");
    return new Response(buildZip([{ name: "SKILL.md", data: "---\nname: group-installed\ndescription: Group skill\n---\nInstructions\n" }]));
  }) as typeof fetch;
  cleanups.push(() => { globalThis.fetch = originalFetch; });
  const script = new llmGateway.ScriptedCorpusGateway([tool("host_skills.install", { source: "https://github.com/org/shared/archive/main.zip" }, "download"),
    [{ kind: "model.content.delta", payload: { delta: "refused" } }, { kind: "model.stop", payload: { reason: "stop" } }]]);
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: f.registry, modelGateway: script }); cleanups.push(() => host.close());
  const running = host.run({ correlationId: "forget-root", sessionScopeId: "forget-scope", workspaceId: f.installation.workspaceId,
    agentId: f.agent.agentId, instructionRevision: f.agent.revision, skills: [], requestedCapabilities: ["read"], modelId: f.agent.modelId,
    instructions: ["Install"], message: "Install", groupSkillInstall: f.scope,
    hostGrant: { source: "conversation", sourceId: "message", installationId: f.installation.installationId, senderId: "human", senderDisplayName: "Human", requestText: "Install" } });
  await started.promise;
  f.registry.invalidateRuntimeSession("forget-scope", Date.now());
  release.resolve(); await running;
  expect(SkillLibrary.open(f.sourcePaths.root).list()).toEqual([]);
  expect(new AgentSkillStore(f.root).list(f.agent.agentId)).toEqual([]);
}, 30000);
