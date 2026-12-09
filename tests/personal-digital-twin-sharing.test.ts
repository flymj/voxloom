import { afterEach, expect, test } from "bun:test";
import * as shared from "../src/accounts/personal-tools/shared-plugin-layer.ts";
import * as mcp from "../src/accounts/personal-tools/shared-mcp-layer.ts";
import { resolveRunSkillScope } from "../src/skills/run-skill-scope.ts";
import { sharedPluginWorld, SOURCE } from "./helpers/shared-plugin-world.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { preparePluginResources } from "../src/executor/plugin-resources.ts";
import { join } from "node:path";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { writeSettings, type McpServerConfig } from "../src/config/settings.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { sharedMcpFingerprint } from "../src/mcp/shared-mcp.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";
import { TwinTriggerConsumer } from "../src/accounts/personal-tools/digital-twin/admission.ts";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { createHash } from "node:crypto";
import { TwinDelivery, deliveryAuthorityFromAdmission } from "../src/accounts/personal-tools/digital-twin/delivery.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

for(const rewritten of [false,true])test(rewritten?'fresh service refuses a rewritten batch snapshot manifest before reserving execution':'fresh service resumes an admitted batch with its complete immutable attachment',async()=>{
 const world=await sharedPluginWorld(cleanups),dispatches:Array<Parameters<PersonalExecutorLink['dispatchRun']>[0]>=[];
 const link:PersonalExecutorLink={isLive:()=>true,dispatchRun:async args=>{dispatches.push(args);return {runRef:'ref',runtimeRunId:'rt',taskId:'execution'};},resumeRun:async()=>({runtimeRunId:'rt',taskId:'execution'}),runStatus:async()=>({status:'running'}),cancelRun:async()=>{},awaitRun:()=>new Promise(()=>{}),releaseRun:()=>{}};
 const build=()=>new PersonalToolsService({platformRoot:world.root,isUserEnabled:id=>world.enabled.has(id),nativeCliOwner:()=>SOURCE,resolveAgent:()=>({revision:world.agent.revision,catalogRevision:1,actionIds:['dws.doc.search']}),execution:{paths:world.paths,loadAgent:(_paths,ref)=>world.registry.getAgent(ref.agentId),executor:{mode:'local',link:()=>link,boundaryVerified:()=>true}}});
 const control=PersonalControlStore.open(world.root,{isUserEnabled:()=>true});cleanups.push(()=>control.close());
 const dws=control.accounts(SOURCE).find(a=>a.provider==='dws')!,identity={ownerAccountId:SOURCE,organizationId:dws.identity!.organizationId!,subjectId:dws.identity!.subjectId,generation:dws.generation};
 const instances=control.twinInstances(()=>true),created=instances.create(SOURCE,{name:'Batch',agentId:world.agent.agentId,identity,defaultAliases:['batch']});
 const [candidate]=instances.saveCandidates(SOURCE,created.id,[{conversationId:'batch-room',name:'Room'}],1);const [selected]=instances.selectGroups(SOURCE,created.id,[candidate!.id],2);
 const group=instances.updateGroupRouting(SOURCE,created.id,selected!.id,1,{enabled:true,hostExecutionAuthorized:true}),twin=instances.update(SOURCE,created.id,1,{enabled:true});
 const receipts=control.twinReceipts(()=>world.agent.revision),text='@batch '+ '完整请求'.repeat(20000),now=Date.now();
 receipts.ingest(identity,{type:'message',conversationId:'batch-room',messageId:'one',senderId:'member',text},'self',now-3000);
 const claim=receipts.claimBatch(SOURCE,twin.id,now)!;
 const {buildTwinBatchInput}=await import('../src/accounts/personal-tools/digital-twin/batch-input.ts'),{taskFilesIdentity}=await import('../src/accounts/personal-tools/task-files.ts');
 const payload=buildTwinBatchInput(claim.records,[]),key=createHash('sha256').update(JSON.stringify([twin.id,identity,'batch-room','one',SOURCE,world.agent.agentId])).digest('hex'),writer=build();
 const files=writer.storeTaskFiles(SOURCE,key,[{filename:'group-batch.json',mime:'application/json',bytes:payload.attachment!}]);
 const inbox=createHash('sha256').update(key).update('\0files\0').update(JSON.stringify(taskFilesIdentity(files))).digest('hex');
 const request=control.admitRequest(SOURCE,{agent:{ownerAccountId:SOURCE,agentId:world.agent.agentId,revision:world.agent.revision},input:payload.input,idempotencyKey:key,policy:{revision:1,catalogRevision:1,actionIds:['dws.doc.search']},source:{provider:'digital_twin',connectionScope:'twin:'+createHash('sha256').update(JSON.stringify([twin.id,identity])).digest('hex'),conversationId:'batch-room',messageId:'one'}},undefined,{requester:{kind:'twin_member',organization_id:identity.organizationId,subject_id:'member'},digitalTwin:{version:2,twinId:twin.id,identity,configRevision:twin.revision,groupId:group.id,groupRevision:group.revision,replyMode:group.replyMode,agentId:world.agent.agentId,scopeFingerprint:group.shareScope.fingerprint,batchMessageIds:['one'],batchFilesInboxId:inbox},twinInstanceClaim:{token:claim.token,agentRevision:()=>world.agent.revision}});
 expect(control.runtimeSlotPhase(SOURCE,request.requestId)).toBeNull();writer.close();
 if(rewritten){
  const replacement=new TextDecoder().decode(payload.attachment!).replaceAll('完整请求','替换内容');
  writeFileSync(files[0]!.path,replacement);
  const {personalInboundFilesDirectory}=await import('../src/media/inbound-file-store.ts');
  const manifestPath=join(personalInboundFilesDirectory(world.root,SOURCE,inbox),'.inbound-files',createHash('sha256').update(inbox).digest('hex')+'.json');
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));manifest.files[0].sha256=createHash('sha256').update(replacement).digest('hex');
  writeFileSync(manifestPath,JSON.stringify(manifest));
 }
 const service=build();cleanups.push(()=>service.close());service.executorCallbacks();
 await service.twinAdmissionPort(SOURCE,{list:()=>[{ownerAccountId:SOURCE,agentId:world.agent.agentId,revision:world.agent.revision}]}).resume!(request.requestId);
 if(rewritten){expect(dispatches).toHaveLength(0);expect(control.runtimeSlotPhase(SOURCE,request.requestId)).toBeNull();return;}
 await world.until(()=>dispatches.length===1);
 expect(JSON.parse(dispatches[0]!.input.message as string).requests[0].text).toBe(text);
 expect(dispatches[0]!.input.files).toBeUndefined();
 await service.twinAdmissionPort(SOURCE,{list:()=>[]}).resume!(request.requestId);expect(dispatches).toHaveLength(1);
});

for (const tamper of [false, true]) test(tamper ? "changed shared skill prevents a completed twin result from sending" : "real completed twin run retains its result proof and approval across a service restart", async () => {
  const world=await sharedPluginWorld(cleanups),dispatches:Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]>=[];
  const skillSource = mkdtempSync(join(tmpdir(), "twin-completed-skill-")); cleanups.push(() => rmSync(skillSource, { recursive: true, force: true }));
  const skillDir = join(skillSource, "shared-reader"); mkdirSync(skillDir);
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: shared-reader\ndescription: shared reader\nvoxloom-access: read\n---\nRead shared information.\n");
  SkillLibrary.open(prepareAccountTenant(world.paths, SOURCE).root).install({ kind: "path", path: skillDir }, { actor: SOURCE });
  const mount = createMcpMountHost({ paths: world.paths, credentials: CredentialStore.open(world.paths.credentialsFile) }); cleanups.push(() => mount.close());
  let finish!:(value:{status:"completed";resultText:string})=>void;
  const finished=new Promise<{status:"completed";resultText:string}>(resolve=>{finish=resolve;});
  const link:PersonalExecutorLink={isLive:()=>true,dispatchRun:async args=>{dispatches.push(args);return {runRef:"ref",runtimeRunId:"rt",taskId:"execution"};},resumeRun:async()=>({runtimeRunId:"rt",taskId:"execution"}),runStatus:async()=>({status:"completed"}),cancelRun:async()=>{},awaitRun:()=>finished,releaseRun:()=>{}};
  const previousPin = process.env.VOXLOOM_NATIVE_CLI_USER_ID;
  process.env.VOXLOOM_NATIVE_CLI_USER_ID = SOURCE;
  cleanups.push(() => { if (previousPin === undefined) delete process.env.VOXLOOM_NATIVE_CLI_USER_ID; else process.env.VOXLOOM_NATIVE_CLI_USER_ID = previousPin; });
  let soleOwner: string | null = SOURCE;
  const build=()=>new PersonalToolsService({platformRoot:world.root,isUserEnabled:id=>world.enabled.has(id),nativeCliOwner:()=>soleOwner,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:["dws.doc.search"]}),execution:{paths:world.paths,loadAgent:(_paths,ref)=>world.registry.getAgent(ref.agentId),executor:{mode:"local",link:()=>link,boundaryVerified:()=>true}}});
  const control=PersonalControlStore.open(world.root,{isUserEnabled:()=>true});cleanups.push(()=>control.close());
  let service=build();cleanups.push(()=>service.close());service.executorCallbacks();
  const dws=control.accounts(SOURCE).find(item=>item.provider==="dws")!,identity={ownerAccountId:SOURCE,organizationId:dws.identity!.organizationId!,subjectId:dws.identity!.subjectId,generation:dws.generation},store=control.digitalTwins();
  store.saveConfig(SOURCE,{agentId:world.agent.agentId,identity},0);store.saveConfig(SOURCE,{agentId:world.agent.agentId,identity,enabled:true},1);
  const [candidate]=store.saveCandidates(identity,[{conversationId:"real-room",name:"Room"}],Date.now());const [selected]=store.selectGroups(identity,[candidate!.id],Date.now());
  const agents={list:()=>[{ownerAccountId:SOURCE,agentId:world.agent.agentId,revision:world.agent.revision,kind:"local"}]};
  let twinHost=service.createTwinHost(agents,world.paths,mount);cleanups.push(async()=>{await twinHost.stop();twinHost.close();});
  const plan=await twinHost.sharePlan(SOURCE,selected!.id,{expectedRevision:1,plugins:[],skills:["shared-reader"],mcp:[]});
  await twinHost.confirmShare(SOURCE,selected!.id,{expectedRevision:1,token:plan.token});
  const group=store.updateGroup(SOURCE,selected!.id,{enabled:true,hostExecutionAuthorized:true},2);expect(await twinHost.prepareForAdmission(SOURCE,group)).toBe(true);
  const event={conversationId:"real-room",messageId:"question",senderId:"requester",text:"question"};store.ingest(identity,{type:"message",...event},"self",Date.now(),world.agent.revision);store.ingest(identity,{type:"mention",...event},"self",Date.now(),world.agent.revision);
  let port=service.twinAdmissionPort(SOURCE,agents),consumer=new TwinTriggerConsumer(store,identity,port);
  const active=await consumer.consumeNext();expect(active).not.toBeNull();await world.until(()=>dispatches.length===1);
  expect(dispatches[0]!.skillPackages?.sources.map(item=>item.name)).toContain("shared-reader");
  await dispatches[0]!.personal!.bind({runtimeRunId:"rt",executionRunId:"execution"});finish({status:"completed",resultText:"  answer  "});
  await world.until(()=>control.runtimeSlotPhase(SOURCE,active!.taskId)==="closed");
  const digest=createHash("sha256").update("answer").digest("hex");
  for(let i=0;i<400 && (await port.result(active!.taskId)).status!=="completed";i++)await Bun.sleep(10);
  expect(port.isResultCurrent!(active!.taskId,digest)).toBe(true);
  // An explicit native owner remains authorized when other local accounts exist.
  soleOwner = null; expect(port.isCurrent!(active!.taskId)).toBe(true);
  soleOwner = SOURCE; expect(port.isCurrent!(active!.taskId)).toBe(true);
  const first=new TwinDelivery(store,consumer,deliveryAuthorityFromAdmission(port),()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  const draft=(await first.onTaskResult(active!.taskId,{status:"completed",text:"answer"}))!;expect(draft.status).toBe("awaiting_approval");
  await first.drain();await consumer.drain();await twinHost.stop();twinHost.close();await service.close();
  service=build();service.executorCallbacks();twinHost=service.createTwinHost(agents,world.paths,mount);expect(await twinHost.prepareForAdmission(SOURCE,group)).toBe(true);port=service.twinAdmissionPort(SOURCE,agents);consumer=new TwinTriggerConsumer(store,identity,port);let sends=0;
  const reopened=new TwinDelivery(store,consumer,deliveryAuthorityFromAdmission(port),permits=>({send:async(identity,input)=>{if(!permits.acquire({identity,input})?.isCurrent())throw Error("denied");sends++;return {status:"accepted"};}}));
  const installedSkill = join(prepareAccountTenant(world.paths, SOURCE).root, "skill-library", "skills", "shared-reader", "SKILL.md");
  const originalSkill = readFileSync(installedSkill, "utf8");
  if (tamper) writeFileSync(installedSkill, "altered");
  expect((await reopened.decide(SOURCE,draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"})).status).toBe(tamper ? "cancelled" : "accepted");expect(sends).toBe(tamper ? 0 : 1);
  if (tamper) {
    const notice = store.noticeForTask(active!.taskId, port.snapshot!(active!.taskId), "resource_changed")!;
    expect(notice).toMatchObject({ kind: "resource_notice", status: "awaiting_approval", authority: { conversationId: "real-room", triggerMessageId: "question", senderId: "requester" } });
    expect(notice.text).toContain("结果未发送"); expect(notice.text).not.toContain("answer");
    expect(port.isNoticeCurrent!(notice)).toBe(true);
    writeFileSync(installedSkill, originalSkill); expect(await twinHost.prepareForAdmission(SOURCE, group)).toBe(false);
  }
  await reopened.drain();await consumer.drain();
  if (!tamper) {
    const revoked = store.updateGroup(SOURCE, group.id, { hostExecutionAuthorized: false }, group.revision);
    store.updateGroup(SOURCE, group.id, { hostExecutionAuthorized: true }, revoked.revision);
    expect(port.isCurrent!(active!.taskId)).toBe(false);
  }
  if (tamper) {
    await twinHost.stop(); twinHost.close(); await service.drain(); service.close();
    service = build(); service.executorCallbacks(); twinHost = service.createTwinHost(agents, world.paths, mount);
    expect(await twinHost.prepareForAdmission(SOURCE, group)).toBe(false);
    const disabled = store.updateGroup(SOURCE, group.id, { enabled: false }, group.revision);
    const enabled = store.updateGroup(SOURCE, group.id, { enabled: true, hostExecutionAuthorized: true }, disabled.revision);
    expect(await twinHost.prepareForAdmission(SOURCE, enabled)).toBe(false);
    const renewed = await twinHost.sharePlan(SOURCE, group.id, { expectedRevision: enabled.revision, skills: ["shared-reader"], plugins: [], mcp: [] });
    await twinHost.confirmShare(SOURCE, group.id, { expectedRevision: enabled.revision, token: renewed.token });
    const changed = store.listGroups(SOURCE).find(item => item.id === group.id)!;
    expect(changed.shareScope.fingerprint).not.toBe(group.shareScope.fingerprint);
    expect(await twinHost.prepareForAdmission(SOURCE, changed)).toBe(true);
  }
});

test("reconciliation starts the same persisted twin task once when the executor gate reopens", async () => {
  const world = await sharedPluginWorld(cleanups);
  let live = true, dispatches = 0, pinChecks = 0;
  const link: PersonalExecutorLink = { isLive: () => live, dispatchRun: async () => { dispatches++; return { runRef: "ref", runtimeRunId: "runtime", taskId: "task" }; }, resumeRun: async () => ({ runtimeRunId: "runtime", taskId: "task" }), runStatus: async () => ({ status: "running" }), cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {} };
  const service = new PersonalToolsService({ platformRoot: world.root, isUserEnabled: id => world.enabled.has(id), nativeCliOwner: () => { if (++pinChecks === 4) { live = false; return null; } return SOURCE; }, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: world.paths, loadAgent: (_paths, ref) => world.registry.getAgent(ref.agentId), executor: { mode: "local", link: () => link, boundaryVerified: () => true } } });
  cleanups.push(() => service.close()); service.executorCallbacks();
  const control = PersonalControlStore.open(world.root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const dws = control.accounts(SOURCE).find(item => item.provider === "dws")!;
  const identity = { ownerAccountId: SOURCE, organizationId: dws.identity!.organizationId!, subjectId: dws.identity!.subjectId, generation: dws.generation };
  const store = control.digitalTwins(); store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity }, 0); store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity, enabled: true }, 1);
  const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], Date.now());
  const [selected] = store.selectGroups(identity, [candidate!.id], Date.now()); store.updateGroup(SOURCE, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
  const event = { conversationId: "room", messageId: "m1", senderId: "external", text: "question" };
  store.ingest(identity, { type: "message", ...event }, "self", Date.now(), world.agent.revision); store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), world.agent.revision);
  const consumer = new TwinTriggerConsumer(store, identity, service.twinAdmissionPort(SOURCE, { list: () => [{ ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision }] }));
  const active = await consumer.consumeNext();
  expect(active).not.toBeNull(); expect(store.pendingTriggers(identity)).toEqual([]); expect(dispatches).toBe(0);
  live = true;
  await consumer.reconcileActive(); await world.until(() => dispatches === 1);
  await consumer.reconcileActive();
  expect(dispatches).toBe(1); expect(consumer.active()).toMatchObject([{ taskId: active!.taskId }]);
  expect((await service.tasks(SOURCE, 10)).map(item => item.request.requestId)).toEqual([active!.taskId]);
  await consumer.drain();
});

for (const changed of [true, false]) test(changed ? "resume refreshes remote MCP metadata before dispatch and fences changed scope" : "resume refreshes unchanged remote MCP metadata and dispatches the same task once", async () => {
  const world = await sharedPluginWorld(cleanups);
  const options = { extraTools: [{ name: "get_quote", annotations: { readOnlyHint: true, destructiveHint: false } }] };
  const mock = startMockMcpServer(options); cleanups.push(() => mock.stop());
  const tenant = prepareAccountTenant(world.paths, SOURCE);
  const config: McpServerConfig = { serverId: "quotes", label: "Quotes", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, trusted: false, timeoutMs: 5000, createdAt: new Date().toISOString() };
  writeSettings(tenant.paths, { mcpServers: [config] }); CredentialStore.open(tenant.paths.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: mock.accessToken });
  const mount = createMcpMountHost({ paths: world.paths, credentials: CredentialStore.open(world.paths.credentialsFile) }); cleanups.push(() => mount.close());
  let live = true, dispatches = 0, pinChecks = 0;
  const link: PersonalExecutorLink = { isLive: () => live, dispatchRun: async () => { dispatches++; return { runRef: "resume-ref", runtimeRunId: "runtime", taskId: "execution" }; }, resumeRun: async () => ({ runtimeRunId: "runtime", taskId: "execution" }), runStatus: async () => ({ status: "running" }), cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {} };
  const service = new PersonalToolsService({ platformRoot: world.root, isUserEnabled: id => world.enabled.has(id), nativeCliOwner: () => { if (++pinChecks === 4) { live = false; return null; } return SOURCE; }, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: world.paths, loadAgent: (_paths, ref) => world.registry.getAgent(ref.agentId), executor: { mode: "local", link: () => link, boundaryVerified: () => true }, mcp: mount } }); cleanups.push(() => service.close()); service.executorCallbacks();
  const control = PersonalControlStore.open(world.root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const account = control.accounts(SOURCE).find(item => item.provider === "dws")!, identity = { ownerAccountId: SOURCE, organizationId: account.identity!.organizationId!, subjectId: account.identity!.subjectId, generation: account.generation }, store = control.digitalTwins();
  store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity }, 0); store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity, enabled: true }, 1);
  const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], Date.now()); const [selected] = store.selectGroups(identity, [candidate!.id], Date.now());
  const agents = { list: () => [{ ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision, kind: "local" }] }, host = service.createTwinHost(agents, world.paths, mount); cleanups.push(async () => { await host.stop(); host.close(); });
  const plan = await host.sharePlan(SOURCE, selected!.id, { expectedRevision: 1, skills: [], plugins: [], mcp: [{ serverId: "quotes", tools: [{ name: "get_quote", level: "read" }] }] });
  await host.confirmShare(SOURCE, selected!.id, { expectedRevision: 1, token: plan.token }); const group = store.updateGroup(SOURCE, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 2); expect(await host.prepareForAdmission(SOURCE, group)).toBe(true);
  const event = { conversationId: "room", messageId: "m1", senderId: "member", text: "question" }; store.ingest(identity, { type: "message", ...event }, "self", Date.now(), world.agent.revision); store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), world.agent.revision);
  const port = service.twinAdmissionPort(SOURCE, agents), consumer = new TwinTriggerConsumer(store, identity, port); const active = await consumer.consumeNext();
  expect(active).not.toBeNull(); expect(dispatches).toBe(0); expect(store.activeForOwner(SOURCE)[0]?.taskId).toBe(active!.taskId);
  const before = mock.rpcCalls("tools/list").length; if (changed) options.extraTools[0]!.annotations = { readOnlyHint: false, destructiveHint: true };
  live = true; await consumer.reconcileActive(); await consumer.reconcileActive();
  expect(mock.rpcCalls("tools/list").length).toBeGreaterThan(before);
  if (changed) {
    expect(dispatches).toBe(0); expect(port.isCurrent!(active!.taskId)).toBe(false);
    expect((await port.result(active!.taskId)).status).toBe("cancelled");
    const notice = store.noticeForTask(active!.taskId, port.snapshot!(active!.taskId), "resource_changed")!;
    expect(notice).toMatchObject({ kind: "resource_notice", status: "awaiting_approval", authority: { triggerMessageId: "m1", senderId: "member" } }); expect(port.isNoticeCurrent!(notice)).toBe(true);
  }
  else { await world.until(() => dispatches === 1); expect(dispatches).toBe(1); expect(store.activeForOwner(SOURCE)[0]?.taskId).toBe(active!.taskId); }
  await consumer.drain();
});

test("trigger admission rejects a DWS generation revoked after intake", async () => {
  const world = await sharedPluginWorld(cleanups);
  const control = PersonalControlStore.open(world.root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const account = control.accounts(SOURCE).find(item => item.provider === "dws")!;
  const identity = { ownerAccountId: SOURCE, organizationId: account.identity!.organizationId!, subjectId: account.identity!.subjectId, generation: account.generation };
  const store = control.digitalTwins(); store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity }, 0);
  store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity, enabled: true }, 1);
  const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], Date.now());
  const [selected] = store.selectGroups(identity, [candidate!.id], Date.now());
  const group = store.updateGroup(SOURCE, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
  const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
  store.ingest(identity, { type: "message", ...event }, "self", Date.now(), world.agent.revision);
  store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), world.agent.revision);
  const trigger = store.pendingTriggers(identity)[0]!;
  control.beginRevoke(SOURCE, "dws");
  await expect(world.service.admitDigitalTwinTask({ group, trigger, agent: { ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision } })).rejects.toThrow();
  expect(await world.service.tasks(SOURCE, 10)).toEqual([]);
});

test("drain joins a dropped run's deferred MCP cleanup and terminal persistence", async () => {
  const world = await sharedPluginWorld(cleanups), closeGate = Promise.withResolvers<void>(), startedClose = Promise.withResolvers<void>(), runDone = Promise.withResolvers<{ status: string }>();
  const agent = world.registry.createAgent({ displayName: "MCP agent", modelId: "fixture.model", mcpServers: ["quotes"] });
  const link: PersonalExecutorLink = { isLive: () => true, dispatchRun: async () => ({ runRef: "drop-ref", runtimeRunId: "runtime", taskId: "execution" }), resumeRun: async () => ({ runtimeRunId: "runtime", taskId: "execution" }), runStatus: async () => ({ status: "failed" }), cancelRun: async () => {}, awaitRun: () => runDone.promise, releaseRun: () => {} };
  const mount = { prepare: async () => ({ grant: { url: "http://127.0.0.1:1", token: "fixture", servers: [] }, close: async () => { startedClose.resolve(); await closeGate.promise; } }) };
  const service = new PersonalToolsService({ platformRoot: world.root, isUserEnabled: () => true, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: world.paths, loadAgent: (_paths, ref) => world.registry.getAgent(ref.agentId), executor: { mode: "local", link: () => link, boundaryVerified: () => true }, mcp: mount as never } });
  const callbacks = service.executorCallbacks()!;
  try {
    const task = await service.createTask(SOURCE, { agent: { ownerAccountId: SOURCE, agentId: agent.agentId, revision: agent.revision }, input: "question", idempotencyKey: "shutdown-test" });
    await world.until(() => service.runEventLog.owner(task.request.requestId) === SOURCE && service.runEventLog.terminal(task.request.requestId) === null);
    await Bun.sleep(20); callbacks.onRunDropped("drop-ref"); await startedClose.promise;
    let drained = false; const waiting = service.drain().then(() => { drained = true; }); await Bun.sleep(25);
    expect(drained).toBe(false); expect(service.runEventLog.terminal(task.request.requestId)).toBeNull();
    closeGate.resolve(); await waiting; expect(service.runEventLog.terminal(task.request.requestId)).not.toBeNull();
    let stopped = false; const shutdown = service.shutdown(), repeated = service.shutdown(); expect(shutdown).toBe(repeated);
    void shutdown.then(() => { stopped = true; }); await Bun.sleep(20); expect(stopped).toBe(false);
    runDone.resolve({ status: "failed" }); await shutdown; expect(stopped).toBe(true);
    service.close(); callbacks.onRunDropped("drop-ref"); service.pushRunUserEvents(task.request.requestId, {});
    expect(await callbacks.readiness({ runRef: "drop-ref" }, "dws.doc.search")).toMatchObject({ state: "unknown", capabilityReady: false });
    await expect(callbacks.nativeCli!({ runRef: "drop-ref" }, "dws", [], { signal: new AbortController().signal })).rejects.toThrow();
  } finally { closeGate.resolve(); runDone.resolve({ status: "failed" }); await service.shutdown(); service.close(); }
});

test("shared MCP reaches the real mount, requires owner approval for writes, and revokes the next call", async () => {
  const world = await sharedPluginWorld(cleanups);
  const mock = startMockMcpServer(); cleanups.push(() => mock.stop());
  const tenant = prepareAccountTenant(world.paths, SOURCE);
  const config: McpServerConfig = { serverId: "quotes", label: "Quotes", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, trusted: false, timeoutMs: 5000, createdAt: new Date().toISOString() };
  writeSettings(tenant.paths, { mcpServers: [config] });
  CredentialStore.open(tenant.paths.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: mock.accessToken });
  const host = createMcpMountHost({ paths: world.paths, credentials: CredentialStore.open(world.paths.credentialsFile) });
  cleanups.push(() => host.close());
  const dispatches: Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]> = [];
  const link: PersonalExecutorLink = { isLive: () => true, dispatchRun: async args => { dispatches.push(args); return { runRef: `twin-mcp-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` }; }, resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }), runStatus: async () => ({ status: "running" }), cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {} };
  const service = new PersonalToolsService({ platformRoot: world.root, isUserEnabled: id => world.enabled.has(id), nativeCliMultiUser: true, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: world.paths, loadAgent: (_paths, ref) => world.registry.getAgent(ref.agentId), executor: { mode: "local", link: () => link, boundaryVerified: () => true }, mcp: host } });
  cleanups.push(() => service.close()); service.executorCallbacks();
  const control = PersonalControlStore.open(world.root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const dws = control.accounts(SOURCE).find(item => item.provider === "dws")!;
  const identity = { ownerAccountId: SOURCE, organizationId: dws.identity!.organizationId!, subjectId: dws.identity!.subjectId, generation: dws.generation };
  const store = control.digitalTwins();
  store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity }, 0);
  store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity, enabled: true }, 1);
  const [candidate] = store.saveCandidates(identity, [{ conversationId: "mcp-room", name: "Room" }], Date.now());
  const [selected] = store.selectGroups(identity, [candidate!.id], Date.now());
  const twinHost = service.createTwinHost({ list: () => [{ ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision, kind: "local" }] }, world.paths, host);
  cleanups.push(async () => { await twinHost.stop(); twinHost.close(); });
  const plan = await twinHost.sharePlan(SOURCE, selected!.id, { expectedRevision: 1, plugins: [], skills: [], mcp: [{ serverId: "quotes", tools: [{ name: "get_quote", level: "read" }, { name: "submit_order", level: "write" }] }] });
  await twinHost.confirmShare(SOURCE, selected!.id, { expectedRevision: 1, token: plan.token });
  const group = store.updateGroup(SOURCE, selected!.id, { enabled: true, hostExecutionAuthorized: true, replyMode: "automatic" }, 2);
  expect(await twinHost.prepareForAdmission(SOURCE, group)).toBe(true);
  const event = { conversationId: "mcp-room", messageId: "m1", senderId: "external", text: "quote" };
  store.ingest(identity, { type: "message", ...event }, "self", Date.now(), world.agent.revision); store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), world.agent.revision);
  const task = await service.admitDigitalTwinTask({ group, trigger: store.pendingTriggers(identity)[0]!, agent: { ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision } });
  await world.until(() => dispatches.length > 0);
  expect(dispatches[0]!.plugins).toBeUndefined();
  expect(dispatches[0]!.machines).toBeUndefined();
  expect(dispatches[0]!.knowledge).toBeUndefined();
  const grant = dispatches[0]!.mcp!;
  const rpc = async (method: string, params: unknown) => (await (await fetch(grant.url, { method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json() as any).result;
  const read = await rpc("tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } });
  expect(read.isError).not.toBe(true);
  const pending = rpc("tools/call", { name: "quotes__submit_order", arguments: { symbol: "AAPL" } });
  let approval: NonNullable<Awaited<ReturnType<typeof service.task>>["mcpApprovals"]>[number] | undefined;
  for (let n = 0; n < 400 && !approval; n++) { approval = (await service.task(SOURCE, task.request.requestId)).mcpApprovals?.find(item => item.state === "pending"); if (!approval) await Bun.sleep(10); }
  expect(approval).toBeDefined(); expect(mock.calls.some(call => call.tool === "submit_order")).toBe(false);
  await expect(service.decideApproval("22222222-2222-4222-8222-222222222222", task.request.requestId, approval!.approvalId, approval!.revision, "approve")).rejects.toThrow();
  await service.decideApproval(SOURCE, task.request.requestId, approval!.approvalId, approval!.revision, "approve");
  expect((await pending).isError).not.toBe(true);
  expect(mock.calls.filter(call => call.tool === "submit_order")).toHaveLength(1);
  expect(store.countMcpApproved(identity, group.id, "write", 0)).toBe(1);
  for (let n = 0; n < 19; n++) store.recordMcpDecision({ identity, groupId: group.id, approvalId: `prior-${n}`, serverId: "quotes", tool: "submit_order", fingerprint: sharedMcpFingerprint(config), level: "write", outcome: "approved", at: Date.now() });
  expect((await rpc("tools/call", { name: "quotes__submit_order", arguments: { symbol: "AAPL" } })).isError).toBe(true);
  expect(mock.calls.filter(call => call.tool === "submit_order")).toHaveLength(1);
  const readsBefore = mock.calls.filter(call => call.tool === "get_quote").length;
  writeSettings(tenant.paths, { mcpServers: [{ ...config, url: config.url + "/changed" }] });
  expect((await rpc("tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } })).isError).toBe(true);
  expect(mock.calls.filter(call => call.tool === "get_quote")).toHaveLength(readsBefore);
  writeSettings(tenant.paths, { mcpServers: [config] });
  const disabled = store.updateGroup(SOURCE, group.id, { enabled: false }, group.revision);
  expect((await rpc("tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } })).isError).toBe(true);
  store.updateGroup(SOURCE, group.id, { enabled: true, hostExecutionAuthorized: true }, disabled.revision);
  expect((await rpc("tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } })).isError).toBe(true);
  const [candidate2] = store.saveCandidates(identity, [{ conversationId: "mcp-room-2", name: "Room 2" }], Date.now());
  const [selected2] = store.selectGroups(identity, [candidate2!.id], Date.now());
  const plan2 = await twinHost.sharePlan(SOURCE, selected2!.id, { expectedRevision: 1, plugins: [], skills: [], mcp: [{ serverId: "quotes", tools: [{ name: "get_quote", level: "read" }] }] });
  await twinHost.confirmShare(SOURCE, selected2!.id, { expectedRevision: 1, token: plan2.token });
  const group2 = store.updateGroup(SOURCE, selected2!.id, { enabled: true, hostExecutionAuthorized: true }, 2);
  expect(await twinHost.prepareForAdmission(SOURCE, group2)).toBe(true);
  const event2 = { ...event, conversationId: "mcp-room-2", messageId: "m2", senderId: "owner-open" };
  store.ingest(identity, { type: "message", ...event2 }, "self", Date.now(), world.agent.revision); store.ingest(identity, { type: "mention", ...event2 }, "self", Date.now(), world.agent.revision);
  await service.admitDigitalTwinTask({ group: group2, trigger: store.pendingTriggers(identity).find(item => item.messageId === "m2")!, agent: { ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision } });
  await world.until(() => dispatches.length > 1);
  const grant2 = dispatches[1]!.mcp!;
  const list = await (await fetch(grant2.url, { method: "POST", headers: { authorization: `Bearer ${grant2.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).json() as { result: { tools: Array<{name:string}> } };
  expect(list.result.tools.map(tool => tool.name)).toContain("quotes__get_quote");
  expect(list.result.tools.map(tool => tool.name)).not.toContain("quotes__submit_order");
}, 30_000);

test("unregistered group sender reaches the real generic command adapter and loses access on revocation", async () => {
  const world = await sharedPluginWorld(cleanups, { plugins: ["a1"], level: "high", nativeCommands: true });
  const skillSource = mkdtempSync(join(tmpdir(), "twin-skill-source-")); cleanups.push(() => rmSync(skillSource, { recursive: true, force: true }));
  const library = SkillLibrary.open(prepareAccountTenant(world.paths, SOURCE).root);
  for (const name of ["shared-reader", "private-reader"]) {
    const dir = join(skillSource, name); mkdirSync(dir);
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\nvoxloom-access: read\n---\n${name} instructions\n`);
    library.install({ kind: "path", path: dir }, { actor: SOURCE });
  }
  const control = PersonalControlStore.open(world.root, { isUserEnabled: () => true });
  cleanups.push(() => control.close());
  const account = control.accounts(SOURCE).find(item => item.provider === "dws")!;
  const identity = { ownerAccountId: SOURCE, organizationId: account.identity!.organizationId!, subjectId: account.identity!.subjectId, generation: account.generation };
  const store = control.digitalTwins();
  store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity }, 0);
  store.saveConfig(SOURCE, { agentId: world.agent.agentId, identity, enabled: true }, 1);
  const [candidate] = store.saveCandidates(identity, [{ conversationId: "twin-room", name: "Room" }], Date.now());
  const [selected] = store.selectGroups(identity, [candidate!.id], Date.now());
  const mount = createMcpMountHost({ paths: world.paths, credentials: CredentialStore.open(world.paths.credentialsFile) }); cleanups.push(() => mount.close());
  const twinHost = world.service.createTwinHost({ list: () => [{ ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision, kind: "local" }] }, world.paths, mount); cleanups.push(async () => { await twinHost.stop(); twinHost.close(); });
  const plan = await twinHost.sharePlan(SOURCE, selected!.id, { expectedRevision: 1, plugins: [{ id: "a1", level: "high" }], skills: ["shared-reader"], mcp: [] });
  await twinHost.confirmShare(SOURCE, selected!.id, { expectedRevision: 1, token: plan.token });
  const group = store.updateGroup(SOURCE, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 2);
  expect(await twinHost.prepareForAdmission(SOURCE, group)).toBe(true);
  const event = { conversationId: "twin-room", messageId: "m1", senderId: "unregistered-open-id", text: "inspect" };
  store.ingest(identity, { type: "message", ...event }, "self", Date.now(), world.agent.revision);
  store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), world.agent.revision);
  const claim = store.claimTrigger(identity)!;
  const task = await world.service.admitDigitalTwinTask({ group, trigger: claim.record, agent: { ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision } });
  store.markTriggerAdmitted(identity, claim.token, task.request.requestId);
  store.settleTrigger(identity, claim.token);
  await world.until(() => world.dispatches.length > 0);
  const { run } = await world.bind();
  expect(run.skillPackages?.extra.map(item => item.name)).toEqual(["shared-reader"]);
  expect(run.skillPackages?.sources.map(item => item.name)).toEqual(["shared-reader"]);
  expect(readFileSync(join(run.skillPackages!.sources[0]!.dir, "SKILL.md"), "utf8")).toContain("shared-reader instructions");
  expect(run.knowledge).toBeUndefined();
  expect(run.machines).toBeUndefined();
  expect(run.agents).toBeUndefined();
  const context = { runId: "rt-1", callId: "self-1", deadlineAt: null, signal: new AbortController().signal };
  await expect(run.self!.invoke("update_config", {}, context as never)).rejects.toThrow();
  await expect(run.skills!.invoke("list", {}, context as never)).rejects.toThrow();
  const plugins = run.plugins!;
  expect(plugins.snapshot.map(entry => entry.ref.pluginId)).not.toContain("dws");
  const ready = await preparePluginResources({ root: join(world.root, "twin-prepared"), preparationId: "twin", packages: plugins.packages });
  plugins.prepared({ sessionId: "session", preparationId: "twin", receipts: ready.receipts });
  const binding = plugins.snapshot.flatMap(entry => entry.commandBindings).find(item => item.alias === "a1")!;
  const result = await plugins.execute(binding.id, ["future-plugin-feature", "outside-catalog"], { signal: new AbortController().signal });
  expect(result).toMatchObject({ status: "completed", returncode: 0 });
  expect(result.stdout).toContain("future-plugin-feature><outside-catalog");
  const db = new Database(join(world.root, "control/personal-tools.sqlite"), { readonly: true });
  try {
    const row = db.query<{source_json:string}, []>("SELECT source_json FROM personal_requests WHERE json_extract(requester_json,'$.delegated_for') IS NOT NULL").get();
    expect(JSON.parse(row!.source_json)).toMatchObject({ provider: "digital_twin", conversationId: "twin-room", digitalTwin: { groupId: group.id } });
    expect(JSON.parse(row!.source_json).installation).toBeUndefined();
  } finally { db.close(); }
  store.updateGroup(SOURCE, group.id, { enabled: false }, group.revision);
  expect(await plugins.execute(binding.id, ["future-plugin-feature"], { signal: new AbortController().signal })).toMatchObject({ status: "failed" });
  world.enabled.delete(SOURCE);
  const consumer = new TwinTriggerConsumer(store, identity, world.service.twinAdmissionPort(SOURCE, { list: () => [{ ownerAccountId: SOURCE, agentId: world.agent.agentId, revision: world.agent.revision }] }));
  await consumer.reconcileActive();
  expect(control.twinCleanupState(SOURCE, task.request.requestId).request.revokedAt).not.toBeNull();
  expect(consumer.active()).toMatchObject([{ taskId: task.request.requestId }]);
  expect(await consumer.result(task.request.requestId)).toMatchObject({ status: "cancelling", text: null, reason: "authority_changed" });
  await expect(consumer.complete(group.conversationId, task.request.requestId, "cancelled")).rejects.toThrow();
}, 30_000);

test("only explicitly shared skills at or below the group ceiling enter the run", () => {
  const owner = { kind: "account" as const, accountId: "owner" };
  const entries = [
    { name: "allowed", digest: "a", description: "", level: "read" as const },
    { name: "too-high", digest: "b", description: "", level: "high" as const },
    { name: "private", digest: "c", description: "", level: "read" as const },
  ];
  const scope = resolveRunSkillScope({ agentSkills: [], builtinNames: [], ownerLibrary: null, groupGrants: [], libraryOf: () => entries,
    groupSkillProjection: { owner, items: [{ kind: "skill", name: "allowed" }, { kind: "skill", name: "too-high" }], maxLevel: "read" } } as never);
  expect(scope.extraSkillScope?.refs.map(item => item.name)).toEqual(["allowed"]);
});

test("MCP group projection rechecks source and limits every call to shared tools", () => {
  const factory = (mcp as any).createTwinSharedMcpLayer;
  expect(typeof factory).toBe("function");
  let live = true, endpointCurrent = true;
  const group = { id: "group", shareScope: { mcp: [{ serverId: "server", fingerprint: "fp", tools: [{ name: "read", level: "read", requestedLevel: "read", confirmedLevel: "read" }, { name: "write", level: "write", requestedLevel: "write", confirmedLevel: "read" }] }] } };
  const layer = factory({ group, ownerAccountId: "owner", isLive: () => live, serverValid: () => endpointCurrent });
  expect(layer.serverIds).toEqual(["server"]);
  expect(layer.restrict.tools.get("server").get("write")).toBe("read");
  expect(layer.restrict.guard("server", "read")).toBe(true);
  expect(layer.restrict.guard("server", "private")).toBe(false);
  endpointCurrent = false;
  expect(layer.restrict.guard("server", "read")).toBe(false);
  endpointCurrent = true; live = false;
  expect(layer.restrict.guard("server", "read")).toBe(false);
});

test("group scope remains authoritative for its owner, including when empty or withdrawn", () => {
  const factory = (shared as any).createTwinSharedPluginLayer;
  expect(typeof factory).toBe("function");
  let live = true;
  const group = { id: "group", shareScope: { fingerprint: "f1", plugins: [{ pluginId: "dws", confirmedLevel: "high" }], mcp: [], confirmations: [], skills: { items: [], maxLevel: "read" } } };
  const layer = factory({ group, ownerAccountId: "owner", isLive: () => live });
  expect(layer.check("dws", "high")).toEqual({ ok: true });
  expect(layer.check("a1", "read").ok).toBe(false);
  live = false;
  expect(layer.check("dws", "read").ok).toBe(false);
  const empty = factory({ group: { ...group, shareScope: { ...group.shareScope, plugins: [] } }, ownerAccountId: "owner", isLive: () => true });
  expect(empty).not.toBeNull();
  expect(empty.check("dws", "read").ok).toBe(false);
});
