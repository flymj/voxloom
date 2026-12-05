import { expect, test } from "bun:test";
import { DwsEventDecoder, parseDwsGroupSearch, parseDwsSubscriptionError, matchesDwsEventSlot } from "../src/accounts/personal-tools/digital-twin/dws-port.ts";
import { PersonalControlStore, TwinSendBusyError } from "../src/accounts/personal-tools/control-store.ts";
import { ManagedTwinDwsPort } from "../src/accounts/personal-tools/digital-twin/managed-port.ts";
import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { PluginCommandHost } from "../src/plugins/command-host.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { createNativeCliHost } from "../src/accounts/personal-tools/native-cli-host.ts";
import { pluginRunScope } from "./helpers/plugin-run.ts";
import { PluginAccountHost } from "../src/plugins/account-host.ts";
import { PersonalProcessHost } from "../src/accounts/personal-tools/process-host.ts";
import { agentRun } from "@aerie/agent-core";
import { createManagedDwsContractHost } from "../src/accounts/personal-tools/digital-twin/managed-contract.ts";

test("a busy-shaped error after arm is unknown and never classified as unstarted", async () => {
  const identity={ownerAccountId:"owner",organizationId:"org",subjectId:"person",generation:1};
  const input={conversationId:"room",replyToMessageId:"message",expectedSenderId:"sender",text:"answer",idempotencyKey:"key"};
  const control={accounts:()=>[{provider:"dws",state:"connected",generation:1,identity:{organizationId:"org",subjectId:"person"}}],currentBinding:()=>({identity:{organizationId:"org",subjectId:"person"}}),digitalTwins:()=>({deliveryDraft:()=>null}),claimTwinSend:()=>({}),claimPluginResources:()=>({commandsReady:true,selection:{},config:{}}),armTwinSend:()=>({}),releaseClaim:()=>{}} as unknown as PersonalControlStore;
  const managed={probe:async()=>true,replyDialect:()=>"current",host:{prepare:async()=>({}),runPrepared:async(_launch:unknown,arm:()=>unknown)=>{arm();throw new TwinSendBusyError();}}} as unknown as ReturnType<typeof createManagedDwsContractHost>;
  const port=new ManagedTwinDwsPort(control,managed,{acquire:()=>({isCurrent:()=>true})});
  expect(await port.send(identity,input,new AbortController().signal)).toEqual({status:"unknown",reason:"delivery_unconfirmed"});
});

test("fragmented event lines recover after malformed input and ready is distinct from subscription", () => {
  const decoder = new DwsEventDecoder();
  expect(decoder.stderr("[event] subscribed event_key=x\n")).toEqual([]);
  expect(decoder.stderr("[event] rea")).toEqual([]);
  expect(decoder.stderr("dy event_key=x bus_pid=1 subscribe_id=s\n")).toEqual([{ type: "ready", eventKey: "x", subscriptionId: "s" }]);
  // A summary line has no owned subscription ID and must not certify readiness.
  expect(decoder.stderr("[event] ready event_count=1 bus_pid=1\n")).toEqual([]);
  expect(decoder.stdout("{bad}\n{\"type\":\"user_im_message_receive_group\",\"conversation_id\":\"room\",\"message_id\":\"m\",\"sender_open_dingtalk_id\":\"u\",\"content\":\"he")).toEqual([]);
  expect(decoder.stdout("llo\"}\n")).toEqual([{ type: "message", conversationId: "room", messageId: "m", senderId: "u", text: "hello" }]);
});

test("the captured executable runs in a private profile and SIGTERM closes its stream", async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"twin-child-")));
  const binary=join(root,"dws-fixture");
  const script=`#!/bin/sh\ncase " $* " in *' event stop s --yes '*) if [ -f "$HOME/stopfail" ]; then exit 7; fi; echo 'cancelled personal subscription s; personal bus still running'; exit 0 ;; *' event consume '*) ;; *) echo '{"success":true}'; exit 0 ;; esac\nprintf '%s\\n' "$*" > "$HOME/argv"\ntrap 'echo terminated > "$HOME/terminated"; exit 0' TERM\nif [ -f "$HOME/burst" ]; then head -c 120000 /dev/zero; fi\nprintf '[event] ready event_key=user_im_message_receive_group bus_pid=1 subscribe_id=s\\n' >&2\nwhile :; do sleep 1; done\n`;
  writeFileSync(binary,script); chmodSync(binary,0o700);
  const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});
  const host=new PluginCommandHost(store,{verifyTwinContract:()=>true}); const controller=new AbortController();
  const user="11111111-1111-4111-8111-111111111111";
  try {
    bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash("sha256").update(script).digest("hex")});
    store.installations().setInstalled(user,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
    const auth=store.claimProvider(user,"dws","auth"); const {generation}=store.beginCandidate(auth,"login");
    const principal={subjectId:"person",organizationId:"org",displayName:"Alice"};
    store.activateCandidate(auth,"login",generation,principal,[{id:"dws",ready:true,reason:null}]); store.releaseClaim(auth);
    const dirs=createPersonalCredentialDirs(root).ensureGenerationDir(user,"dws",generation);
    const identity={ownerAccountId:user,organizationId:"org",subjectId:"person",generation}; const twins=store.digitalTwins();
    twins.saveConfig(user,{agentId:"agent",identity},0);
    const candidates=twins.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=twins.selectGroups(identity,[candidates[0]!.id],Date.now()); twins.updateGroup(user,group!.id,{enabled:true},group!.revision);
    twins.saveConfig(user,{agentId:"agent",identity,enabled:true},1);
    const stream=store.claimTwinStream(user,generation); const claim=stream.groups[0]!.claim; const capture=store.claimPluginResources(claim)!;
    await expect(new PluginCommandHost(store).prepare({userId:user,pluginId:"dws",generation,claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:"twin_stream",signal:controller.signal,deadline:Date.now()+10_000,argv:["event","consume","user_im_message_receive_group","--group","room","--flatten"]})).rejects.toThrow("twin_contract_unavailable");
    const launch=await host.prepare({userId:user,pluginId:"dws",generation,claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:"twin_stream",signal:controller.signal,deadline:Date.now()+10_000,argv:["event","consume","user_im_message_receive_group","--group","room","--flatten"]});
    let ready=false;
    const running=host.runPrepared(launch,()=>store.armTwinStream(claim,generation),(_stream,chunk)=>{if(chunk.includes("[event] ready")) ready=true;});
    const deadline=Date.now()+5000; while(!ready && Date.now()<deadline) await Bun.sleep(10);
    expect(ready).toBe(true);
    store.recordTwinSubscription(claim,"s");
    expect(readFileSync(join(dirs.home,"argv"),"utf8")).toContain("--profile org:person event consume user_im_message_receive_group --group room --flatten");
    const runtime=createDwsProviderRuntime({platformRoot:root,store,env:{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash("sha256").update(script).digest("hex")}});
    try {
      const generic=await createNativeCliHost({store,runtime}).execute({userId:user,cli:"dws",argv:["chat","thread","get"],signal:new AbortController().signal,deadlineAt:Date.now()+5000,runTag:`native-${randomUUID()}`,runScope:pluginRunScope(store,user)});
      expect(generic.status).toBe("completed"); expect(generic.stdout).toContain('"success":true');
    } finally { await runtime.shutdown(); }
    const search=store.claimTwinSearch(user,generation,"project"); const searchCapture=store.claimPluginResources(search)!;
    const uncached=createManagedDwsContractHost(store);
    await expect(uncached.probe(identity,new AbortController().signal,{reportBusy:true})).rejects.toHaveProperty("name","TwinSendBusyError");
    expect(await uncached.probe(identity,new AbortController().signal)).toBe(false);
    await uncached.host.shutdown();
    const searchLaunch=await host.prepare({userId:user,pluginId:"dws",generation,claim:search,selection:searchCapture.selection,config:{...searchCapture.config},identity:principal,purpose:"twin_search",signal:new AbortController().signal,deadline:Date.now()+5000,argv:["chat","+chat-search","--query","project","--page-all","--page-limit","10","-f","json"]});
    const searchResult=await host.runPrepared(searchLaunch,()=>store.armTwinSearch(search,generation));
    expect(searchResult.cleanup).toBe("confirmed"); expect(searchResult.stdout).toContain('"success":true');
    store.releaseClaim(search);
    const lifecycle=new PluginAccountHost(store,{dirs:createPersonalCredentialDirs(root),processHost:new PersonalProcessHost({store,assertReady:()=>{}}),commandHost:host,
      drainTwinStreams:async()=>{
        controller.abort(); await running;
        expect(()=>store.releaseTwinStream(stream)).toThrow();
        writeFileSync(join(dirs.home,"stopfail"),"yes");
        const failedStop=await host.prepare({userId:user,pluginId:"dws",generation,claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:"twin_stop",signal:new AbortController().signal,deadline:Date.now()+5000,argv:["event","stop","s"]});
        const failure=await host.runPrepared(failedStop,()=>store.armTwinStop(claim,generation));
        expect(failure.publicError).toBe("STREAM_CLEANUP_UNVERIFIED"); expect(()=>store.releaseTwinStream(stream)).toThrow();
        unlinkSync(join(dirs.home,"stopfail"));
        const stop=await host.prepare({userId:user,pluginId:"dws",generation,claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:"twin_stop",signal:new AbortController().signal,deadline:Date.now()+5000,argv:["event","stop","s"]});
        const stopped=await host.runPrepared(stop,()=>store.armTwinStop(claim,generation));
        expect(stopped.cleanup).toBe("confirmed"); expect(stopped.returncode).toBe(0);
        expect(()=>store.armTwinStream(claim,generation)).toThrow();
        store.releaseTwinStream(stream);
      }});
    await lifecycle.check(user,"dws");
    const result=await running;
    expect(result.cleanup).toBe("confirmed"); expect(existsSync(join(dirs.home,"terminated"))).toBe(true);
    writeFileSync(join(dirs.home,"burst"),"yes");
    const saturated=store.claimTwinStream(user,generation), saturatedClaim=saturated.groups[0]!.claim, saturatedCapture=store.claimPluginResources(saturatedClaim)!;
    const saturatedLaunch=await host.prepare({userId:user,pluginId:"dws",generation,claim:saturatedClaim,selection:saturatedCapture.selection,config:{...saturatedCapture.config},identity:principal,purpose:"twin_stream",signal:new AbortController().signal,deadline:Date.now()+3000,argv:["event","consume","user_im_message_receive_group","--group","room","--flatten"]});
    const saturatedResult=await host.runPrepared(saturatedLaunch,()=>store.armTwinStream(saturatedClaim,generation),()=>{});
    expect(saturatedResult.publicError).toBe("STREAM_OUTPUT_SATURATED");
    expect(saturatedResult.cleanup).toBe("confirmed");
    expect(()=>store.releaseTwinStream(saturated)).toThrow();
  } finally { controller.abort(); await host.shutdown(); store.close(); removeAccountTestRoot(root); }
});

test("at-me uses the provider event type and stable identifiers, not text", () => {
  const decoder = new DwsEventDecoder();
  expect(decoder.stdout(JSON.stringify({ type: "user_im_message_receive_at", conversation_id: "room", message_id: "m", sender_open_dingtalk_id: "u", content: "hello" }) + "\n"))
    .toEqual([{ type: "mention", conversationId: "room", messageId: "m", senderId: "u", text: "hello" }]);
});

test("a group consumer cannot contribute events for another selected group or at-me slot",()=>{
  const record={type:"message" as const,conversationId:"room-b",messageId:"m",senderId:"u",text:"x"};
  expect(matchesDwsEventSlot(record,"room-a",["room-a","room-b"])).toBe(false);
  expect(matchesDwsEventSlot(record,"room-b",["room-a","room-b"])).toBe(true);
  expect(matchesDwsEventSlot({...record,type:"mention"},"room-b",["room-a","room-b"])).toBe(false);
  expect(matchesDwsEventSlot({...record,type:"mention"},null,["room-a","room-b"])).toBe(true);
  expect(matchesDwsEventSlot(record,null,["room-a","room-b"])).toBe(false);
});

test("multiline subscription errors preserve retry and hold guidance without parsing messages",()=>{
  const stderr='[event] subscribed event_key=x\n{\n  "error": {"code": 4, "message":"untrusted {text}", "operation":"event.consume.personal.subscribe", "reason":"personal_subscription_cooldown", "retryable":true, "retry_after_seconds":10, "next_retry_at":"2026-10-30T00:00:20Z"}\n}\n';
  expect(parseDwsSubscriptionError(stderr,Date.parse("2026-10-30T00:00:00Z"))).toEqual({type:"error",reason:"personal_subscription_cooldown",retryable:true,retryAfterMs:20000});
  expect(parseDwsSubscriptionError('{"error":{"operation":"event.consume.personal.subscribe","reason":"personal_subscription_in_flight","retryable":true}}',0)).toEqual({type:"error",reason:"personal_subscription_in_flight",retryable:false});
  expect(parseDwsSubscriptionError('{"error":{"operation":"other","retryable":true}}',0)).toBeNull();
  expect(parseDwsSubscriptionError('{broken',0)).toBeNull();
});

test("search preserves source-documented partial candidates on a pagination failure", () => {
  const fixture={query:"project",count:2,chats:[{openConversationId:"room-1",name:"Team"},{openConversationId:"room-2",name:"Team"}],pagesFetched:1,paginationKnown:true,complete:false,hasMore:true,nextCursor:"next",stopReason:"page_failed",truncatedByPageLimit:false,failedCount:1,failures:[{reason:"unavailable"}],partial:true,requestedPageSize:20,effectivePageSize:20};
  expect(parseDwsGroupSearch(JSON.stringify(fixture), 1)).toEqual({candidates:[{conversationId:"room-1",name:"Team"},{conversationId:"room-2",name:"Team"}],complete:false});
  expect(()=>parseDwsGroupSearch(JSON.stringify({...fixture,chats:[{id:"guessed",name:"Team"}]}),1)).toThrow();
  expect(()=>parseDwsGroupSearch(JSON.stringify({...fixture,complete:true}),1)).toThrow();
});

test.each(["valid", "invalid", "wrong-id", "saturated"] as const)("late closure preserves the %s cleanup result", async (receipt) => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"twin-late-stop-")));
  const binary=join(root,"dws-fixture");
  const script=`#!/bin/sh\n${receipt === "valid" ? "echo 'cancelled personal subscription s; personal bus still running'" : receipt === "wrong-id" ? "echo 'cancelled personal subscription other; personal bus still running'" : receipt === "saturated" ? "head -c 120000 /dev/zero" : ":"}\n`;
  writeFileSync(binary,script); chmodSync(binary,0o700);
  const user="11111111-1111-4111-8111-111111111111";
  const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});
  const runtime=new agentRun.ProcessControlService();
  let waits=0;
  let closed: ReturnType<typeof runtime.wait> | undefined;
  const supervisor={
    start: (options:Parameters<typeof runtime.start>[0])=>runtime.start(options),
    wait: (id:string,options:Parameters<typeof runtime.wait>[1])=>{
      closed ??= runtime.wait(id,options);
      return ++waits <= 2 ? closed.then(()=>{throw Error("synthetic wait unavailable");}) : closed;
    },
    terminate: (id:string,runId:string)=>runtime.terminate(id,runId),
  };
  const processHost=new PersonalProcessHost({store,assertReady:()=>{},supervisor});
  const host=new PluginCommandHost(store,{processHost,verifyTwinContract:()=>true});
  try {
    bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash("sha256").update(script).digest("hex")});
    store.installations().setInstalled(user,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
    const auth=store.claimProvider(user,"dws","auth"), {generation}=store.beginCandidate(auth,"login");
    const principal={subjectId:"person",organizationId:"org",displayName:"Alice"};
    store.activateCandidate(auth,"login",generation,principal,[{id:"dws",ready:true,reason:null}]); store.releaseClaim(auth);
    createPersonalCredentialDirs(root).ensureGenerationDir(user,"dws",generation);
    const identity={ownerAccountId:user,organizationId:"org",subjectId:"person",generation}, twins=store.digitalTwins();
    twins.saveConfig(user,{agentId:"agent",identity},0);
    const [candidate]=twins.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=twins.selectGroups(identity,[candidate!.id],Date.now()); twins.updateGroup(user,group!.id,{enabled:true},group!.revision);
    twins.saveConfig(user,{agentId:"agent",identity,enabled:true},1);
    const stream=store.claimTwinStream(user,generation), claim=stream.groups[0]!.claim, capture=store.claimPluginResources(claim)!;
    if(receipt !== "saturated") {
      const consume=store.armTwinStream(claim,generation); store.startClaimedProcess(consume,randomUUID);
      store.recordTwinSubscription(claim,"s"); store.acknowledgeClaimClosed(consume);
    }
    const stop=await host.prepare({userId:user,pluginId:"dws",generation,claim,selection:capture.selection,config:{...capture.config},identity:principal,
      purpose:receipt === "saturated" ? "twin_stream" : "twin_stop",signal:new AbortController().signal,deadline:Date.now()+5000,
      argv:receipt === "saturated" ? ["event","consume","user_im_message_receive_group","--group","room","--flatten"] : ["event","stop","s"]});
    const pending=await host.runPrepared(stop,()=>receipt === "saturated" ? store.armTwinStream(claim,generation) : store.armTwinStop(claim,generation));
    expect(pending.cleanup).toBe("pending"); expect(()=>store.releaseTwinStream(stream)).toThrow();
    const resolved=await host.reconcilePrepared(stop);
    if(receipt === "valid") { expect(resolved.cleanup).toBe("confirmed"); expect(()=>store.releaseTwinStream(stream)).not.toThrow(); }
    else if(receipt !== "saturated") { expect(resolved).toMatchObject({cleanup:"pending",publicError:"STREAM_CLEANUP_UNVERIFIED"}); expect(()=>store.releaseTwinStream(stream)).toThrow(); }
    else { expect(resolved).toMatchObject({cleanup:"confirmed",truncated:true,publicError:"STREAM_OUTPUT_SATURATED"}); expect(()=>store.releaseTwinStream(stream)).toThrow(); }
    expect(await host.reconcilePrepared(stop)).toEqual(resolved);
  } finally { await runtime.shutdown(); await host.shutdown(); store.close(); removeAccountTestRoot(root); }
});

test("a stream survives short-operation fences but prevents another stream and lifecycle mutation until positively closed", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-stream-")));
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const other = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const user = "11111111-1111-4111-8111-111111111111";
  try {
    installAccountTestPlugin(store, user, "dws");
    const auth = store.claimProvider(user, "dws", "auth");
    const { generation } = store.beginCandidate(auth, "login");
    store.activateCandidate(auth, "login", generation, { subjectId: "person", organizationId: "org", displayName: "Alice" }, [{ id: "dws", ready: true, reason: null }]);
    store.releaseClaim(auth);
    const identity = { ownerAccountId: user, organizationId: "org", subjectId: "person", generation };
    const twins = store.digitalTwins();
    twins.saveConfig(user, { agentId: "agent", identity }, 0);
    const candidates = twins.saveCandidates(identity, [{ conversationId: "room-a", name: "A" }, { conversationId: "room-b", name: "B" }], Date.now());
    const groups = twins.selectGroups(identity, candidates.map(c => c.id), Date.now());
    for (const group of groups) twins.updateGroup(user, group.id, { enabled: true }, group.revision);
    twins.saveConfig(user, { agentId: "agent", identity, enabled: true }, 1);
    const existingOperation = other.claimProvider(user, "dws", "operation");
    const stream = store.claimTwinStream(user, generation);
    other.releaseClaim(existingOperation);
    expect(other.inspectProviderClaim(user, "dws")).toBeNull();
    expect(() => store.armHealth(stream.mention, generation)).toThrow();
    expect(() => store.assertPluginLaunch(stream.mention, user, "dws", generation, "health")).toThrow();
    expect(stream.groups.map(g => g.conversationId).sort()).toEqual(["room-a", "room-b"]);
    const intent = store.armTwinStream(stream.groups[0]!.claim, generation);
    const second = store.armTwinStream(stream.groups[1]!.claim, generation);
    const mention = store.armTwinStream(stream.mention, generation);
    store.startClaimedProcess(intent, randomUUID);
    store.startClaimedProcess(second, randomUUID);
    store.startClaimedProcess(mention, randomUUID);
    store.recordTwinSubscription(stream.groups[0]!.claim,"sub-a");
    expect(()=>store.recordTwinSubscription(stream.groups[1]!.claim,"sub-a")).toThrow();
    expect(store.readClaimAuthority(intent)).toBe("allowed");
    expect(() => other.claimTwinStream(user, generation)).toThrow();
    expect(() => other.claimProvider(user, "dws", "auth")).toThrow();
    const operation = other.claimProvider(user, "dws", "operation");
    expect(store.readClaimAuthority(intent)).toBe("allowed");
    other.releaseClaim(operation);
    const revoke = other.beginRevoke(user, "dws");
    expect(store.readClaimAuthority(intent)).toBe("cancel");
    expect(() => other.finishRevoke(user, "dws", revoke.generation)).toThrow();
    expect(() => store.releaseTwinStream(stream)).toThrow();
    store.acknowledgeClaimClosed(intent);
    expect(() => store.releaseTwinStream(stream)).toThrow();
    store.acknowledgeClaimClosed(mention);
    expect(() => store.releaseTwinStream(stream)).toThrow();
    store.acknowledgeClaimClosed(second);
    expect(() => store.releaseTwinStream(stream)).toThrow();
    expect(() => other.finishRevoke(user, "dws", revoke.generation)).toThrow();
  } finally { store.close(); other.close(); removeAccountTestRoot(root); }
});

test("an owner abandoned before any arm is fenced and released after reopen",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"twin-unarmed-recovery-"))),user="11111111-1111-4111-8111-111111111111";
  let store=PersonalControlStore.open(root,{isUserEnabled:()=>true});
  try {
    installAccountTestPlugin(store,user,"dws");const auth=store.claimProvider(user,"dws","auth"),{generation}=store.beginCandidate(auth,"login");
    store.activateCandidate(auth,"login",generation,{subjectId:"person",organizationId:"org",displayName:"Alice"},[{id:"dws",ready:true,reason:null}]);store.releaseClaim(auth);
    const identity={ownerAccountId:user,organizationId:"org",subjectId:"person",generation},twins=store.digitalTwins();
    twins.saveConfig(user,{agentId:"agent",identity},0);const [candidate]=twins.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=twins.selectGroups(identity,[candidate!.id],Date.now());twins.updateGroup(user,group!.id,{enabled:true},group!.revision);twins.saveConfig(user,{agentId:"agent",identity,enabled:true},1);
    store.claimTwinStream(user,generation);store.close();store=PersonalControlStore.open(root,{isUserEnabled:()=>true});
    const managed=createManagedDwsContractHost(store);
    try {
      expect(await managed.recoverOwner(user,new AbortController().signal)).toEqual({state:"recovered"});
      const fresh=store.claimTwinStream(user,generation);store.releaseTwinStream(fresh);
    } finally {await managed.host.shutdown();}
  } finally {store.close();removeAccountTestRoot(root);}
});

test('transport failure classification distinguishes bus discovery and authority from subscription hold', async () => {
 const {classifyDwsStreamFailure}=await import('../src/accounts/personal-tools/digital-twin/dws-port.ts');
 expect(classifyDwsStreamFailure({stderr:'consume: discover bus: busctl: discover deadline exceeded',authority:'valid',processStatus:'failed',returncode:5})).toEqual({type:'error',reason:'stream_bus_unavailable'});
 expect(classifyDwsStreamFailure({stderr:'arbitrary',authority:'unavailable',processStatus:'cancelled',returncode:143})).toEqual({type:'error',reason:'stream_authority_unavailable'});
 expect(classifyDwsStreamFailure({stderr:'arbitrary',authority:'valid',processStatus:'failed',returncode:5})).toEqual({type:'error',reason:'stream_error_unrecognized'});
});

test('shared stream authority survives an archived legacy default when another instance needs the group',()=>{
 const {Database}=require('bun:sqlite'),{TwinInstances}=require('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-stream-union-'))),store=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111';
 try{installAccountTestPlugin(store,owner,'dws');const auth=store.claimProvider(owner,'dws','auth'),{generation}=store.beginCandidate(auth,'login'),principal={organizationId:'org',subjectId:'person',displayName:'P'};store.activateCandidate(auth,'login',generation,principal,[{id:'dws',ready:true,reason:null}]);store.releaseClaim(auth);
  const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation};store.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);const db=new Database(join(root,'control/personal-tools.sqlite'));const twins=new TwinInstances(db,()=>true),a=twins.legacyDefaultId(owner)!,b=twins.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});
  db.query('UPDATE twin_instances SET enabled=1 WHERE id IN (?,?)').run(a,b.id);const insert=db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES(?,?,?,?,?,?,?, ?,1,'approval','{}',1,?)`);insert.run('ga',owner,JSON.stringify(identity),'org','person',generation,'room','Room',a);insert.run('gb',owner,JSON.stringify(identity),'org','person',generation,'room','Room',b.id);
  const streams=store.claimTwinStream(owner,generation);expect(streams.groups.map((g:any)=>g.conversationId)).toEqual(['room']);twins.archive(owner,a,1,100);expect(()=>store.claimTwinSearch(owner,generation,'project')).toThrow();store.assertTwinStreamLaunch(streams.groups[0]!.claim,owner,generation,principal,['event','consume','user_im_message_receive_group','--group','room','--flatten']);const self=store.claimTwinSelf(owner,generation);store.assertTwinSearchLaunch(self,owner,generation,principal,['contact','user','search','--query','person','--format','json']);store.releaseClaim(self);store.releaseTwinStream(streams);db.close();
 }finally{store.close();removeAccountTestRoot(root);}
});

test('self discovery is authorized by the connected identity with only a new twin',()=>{
 const {Database}=require('bun:sqlite'),{TwinInstances}=require('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-self-union-'))),store=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111';
 try{installAccountTestPlugin(store,owner,'dws');const auth=store.claimProvider(owner,'dws','auth'),{generation}=store.beginCandidate(auth,'login'),principal={organizationId:'org',subjectId:'person',displayName:'P'};store.activateCandidate(auth,'login',generation,principal,[{id:'dws',ready:true,reason:null}]);store.releaseClaim(auth);const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation};const db=new Database(join(root,'control/personal-tools.sqlite'));const b=new TwinInstances(db,()=>true).create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});db.query('UPDATE twin_instances SET enabled=1 WHERE id=?').run(b.id);db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('gb',?,?,?,?,?,?,?,1,'approval','{}',1,?)`).run(owner,JSON.stringify(identity),'org','person',generation,'room','Room',b.id);
  const claim=store.claimTwinSelf(owner,generation);store.assertTwinSearchLaunch(claim,owner,generation,principal,['contact','user','search','--query','person','--format','json']);store.releaseClaim(claim);const search=(store as any).claimTwinSearch(owner,generation,'project',b.id);store.assertTwinSearchLaunch(search,owner,generation,principal,['chat','+chat-search','--query','project','--page-all','--page-limit','10','-f','json']);store.releaseClaim(search);db.close();
 }finally{store.close();removeAccountTestRoot(root);}
});

test('instance send claim uses the selected instance instead of archived legacy default',()=>{
 const {Database}=require('bun:sqlite'),{TwinInstances}=require('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-send-scope-'))),store=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111';
 try{installAccountTestPlugin(store,owner,'dws');const auth=store.claimProvider(owner,'dws','auth'),{generation}=store.beginCandidate(auth,'login'),principal={organizationId:'org',subjectId:'person',displayName:'P'};store.activateCandidate(auth,'login',generation,principal,[{id:'dws',ready:true,reason:null}]);store.releaseClaim(auth);const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation};const db=new Database(join(root,'control/personal-tools.sqlite')),twins=new TwinInstances(db,()=>true),b=twins.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});db.query('UPDATE twin_instances SET enabled=1 WHERE id=?').run(b.id);db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('gb',?,?,?,?,?,?,?,1,'approval','{}',1,?)`).run(owner,JSON.stringify(identity),'org','person',generation,'room','Room',b.id);const input={conversationId:'room',replyToMessageId:'m',expectedSenderId:'member',text:'answer',idempotencyKey:'draft'};db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run('draft','task',owner,JSON.stringify(identity),'room','m','pending',1,JSON.stringify({id:'draft',authority:{version:2,twinId:b.id,groupId:'gb',identity,conversationId:'room',triggerMessageId:'m',senderId:'member'}}));
  const claim=(store as any).claimTwinSend(owner,generation,input,()=>true,b.id);store.assertTwinSendLaunch(claim,owner,generation,principal,['chat','+messages-reply','--group','room','--message-id','m','--content','answer','--idempotency-key','draft']);store.releaseClaim(claim);db.close();
 }finally{store.close();removeAccountTestRoot(root);}
});
