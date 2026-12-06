import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinDelivery, type TwinDeliveryConsumer } from "../src/accounts/personal-tools/digital-twin/delivery.ts";
import { TwinTriggerConsumer } from "../src/accounts/personal-tools/digital-twin/admission.ts";

function fixture(mode:"approval"|"automatic"="approval",options:{monitorAction?:"owner"|"group"|"prompt";evaluationId?:string;resultText?:string}={}) {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-delivery-fixture-"))), control=PersonalControlStore.open(path,{isUserEnabled:()=>true}), store=control.digitalTwins();
  const identity={ownerAccountId:"owner",organizationId:"org",subjectId:"self",generation:1};
  store.saveConfig("owner",{agentId:"agent",identity},0);store.saveConfig("owner",{agentId:"agent",identity,enabled:true},1);
  const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());const [selected]=store.selectGroups(identity,[candidate!.id],Date.now());
  const group=store.updateGroup("owner",selected!.id,{enabled:true,replyMode:mode},1);
  const snapshot={version:2 as const,twinId:store.legacyDefaultId("owner")!,identity,conversationId:"room",triggerMessageId:"question",senderId:"sender",groupId:group.id,groupRevision:group.revision,configRevision:2,replyMode:mode,agentId:"agent",agentRevision:1,scopeFingerprint:group.shareScope.fingerprint,...(options.monitorAction?{triggerReason:"content_monitor" as const,monitorAction:options.monitorAction,evaluationId:options.evaluationId}:{})};
  const ownerReceipts=new Map<string,{status:"accepted"|"unknown"|"failed";reason?:string}>(),ownerReceiptReads:Array<{taskId:string;key:string}>=[];
  return {path,control,store,identity,group,snapshot,ownerReceipts,ownerReceiptReads,resultText:options.resultText??"answer",close:()=>{control.close();rmSync(path,{recursive:true,force:true});}};
}

function ownerDelivery(f:ReturnType<typeof fixture>,consumer:TwinDeliveryConsumer):TwinDelivery {
  return new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"accepted"})}),Date.now,(_owner,taskId,key)=>{f.ownerReceiptReads.push({taskId,key});return f.ownerReceipts.get(key)??null;});
}

test("owner monitoring requires accepted owner evidence and never creates a group draft", async () => {
  const f=fixture("approval",{monitorAction:"owner",evaluationId:"a".repeat(32)});f.ownerReceipts.set("a".repeat(32),{status:"accepted"});
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:f.resultText}),complete:async()=>{}};
  const delivery=ownerDelivery(f,consumer);
  try {expect(await delivery.reconcileTask("task")).toBeNull();expect(f.store.deliveryForTask("task")).toBeNull();expect(f.ownerReceiptReads).toEqual([{taskId:"task",key:"a".repeat(32)}]);expect(f.store.deliveryResultFacts("task").map(x=>({status:x.status,reason:x.reason}))).toEqual([{status:"completed",reason:null}]);await delivery.drain();} finally {f.close();}
});

test("missing owner acceptance fails closed without a group draft", async () => {
  const f=fixture("approval",{monitorAction:"owner",evaluationId:"a".repeat(32)});
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:f.resultText}),complete:async()=>{}};
  const delivery=ownerDelivery(f,consumer);
  try {expect(await delivery.reconcileTask("task")).toBeNull();expect(f.store.deliveryResultFacts("task").map(x=>({status:x.status,reason:x.reason}))).toContainEqual({status:"failed",reason:"owner_message_unconfirmed"});expect(f.store.deliveryForTask("task")).toBeNull();await delivery.drain();} finally {f.close();}
});

test("owner action rejects NO_REPLY even when an owner receipt exists", async () => {
  const f=fixture("approval",{monitorAction:"owner",evaluationId:"a".repeat(32),resultText:"NO_REPLY"});f.ownerReceipts.set("a".repeat(32),{status:"accepted"});
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:f.resultText}),complete:async()=>{}};
  const delivery=ownerDelivery(f,consumer);
  try {expect(await delivery.reconcileTask("task")).toBeNull();expect(f.store.deliveryResultFacts("task").map(x=>({status:x.status,reason:x.reason}))).toContainEqual({status:"failed",reason:"empty_result"});expect(f.store.deliveryForTask("task")).toBeNull();await delivery.drain();} finally {f.close();}
});

for (const mode of ["approval", "automatic"] as const) test(`silent observation completes without a ${mode} group draft`, async () => {
  const f=fixture(mode),acks:string[]=[];let sends=0,active=true;
  const consumer={recoverActive:()=>active?[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}]:[],result:async()=>({status:"completed",text:"NO_REPLY"}),complete:async(_c:string,_t:string,status:string)=>{acks.push(status);active=false;}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>{sends++;return {status:"accepted"};}}));
  try {
    expect(await delivery.reconcileTask("task")).toBeNull();
    expect(f.store.deliveryForTask("task")).toBeNull();expect(sends).toBe(0);expect(acks).toEqual(["completed"]);
    expect(f.store.deliveryResultFacts("task").map(x=>({status:x.status,reason:x.reason}))).toEqual([{status:"completed",reason:"observed_without_reply"}]);
    expect(await delivery.reconcileTask("task")).toBeNull();expect(acks).toEqual(["completed"]);
    await delivery.drain();
  } finally {f.close();}
});

test("a host-owned card send is durable without a text permit", async () => {
  const f=fixture("automatic");
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"sent",via:"card"})}));
  try {
    const draft=await delivery.onTaskResult("task",{status:"completed",text:"answer"});
    expect(draft?.status).toBe("sent");
    expect(f.store.deliveryForTask("task")?.status).toBe("sent");
    await delivery.drain();
  } finally {f.close();}
});

test("a silent acknowledgement can recover after interruption without creating a group draft", async () => {
  const f=fixture();let attempts=0,sends=0;
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"NO_REPLY"}),complete:async()=>{if(++attempts===1)throw Error("interrupted");}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>{sends++;return {status:"accepted"};}}));
  try {await expect(delivery.reconcileTask("task")).rejects.toThrow("interrupted");expect(await delivery.reconcileTask("task")).toBeNull();expect(f.store.deliveryForTask("task")).toBeNull();expect(sends).toBe(0);expect(f.store.deliveryResultFacts("task")).toHaveLength(1);await delivery.drain();}finally{f.close();}
});

test("mentioning the silence marker inside a normal answer still produces a reply", async () => {
  const f=fixture(),text="The control value is NO_REPLY.";
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"accepted"})}));
  try {expect((await delivery.reconcileTask("task"))?.text).toBe(text);await delivery.drain();}finally{f.close();}
});

test("a proven unstarted busy attempt clears its permit and cannot outlive revoked authority", async () => {
  const f=fixture(); let current=true;
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>current,isResultCurrent:()=>true},permits=>({send:async(identity,input)=>{
    expect(permits.acquire({identity,input})?.isCurrent()).toBe(true);
    const active=f.store.deliveryDraft(input.idempotencyKey)!;
    expect(f.store.releaseUnstartedDelivery(active.id,active.revision,"wrong-token","pending",Date.now())).toBeNull();
    expect(f.store.deliveryDraft(active.id)?.status).toBe("sending"); current=false; return {status:"not_started_busy"};
  }}));
  try {
    const draft=(await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!;
    const result=await delivery.decide("owner",draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"});
    expect(result.status).toBe("cancelled"); expect(f.store.deliveryAttempt(draft.id)).toBeNull();
    await delivery.drain();
  } finally {f.close();}
});

test("a retention sweep expires an unanswered draft at 24 hours", async () => {
  const f=fixture();let now=1_000;
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}),()=>now);
  try {
    const draft=(await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!;
    now+=86_400_000;
    await delivery.sweep("owner");
    expect(f.store.deliveryDraft(draft.id)?.status).toBe("expired");
    await delivery.drain();
  } finally {f.close();}
});

test.each(["pending", "awaiting_approval"] as const)("sweep refreshes restart-empty proof before retaining a valid %s draft", async status => {
  const f=fixture(status==="awaiting_approval"?"approval":"automatic"),now=Date.now();let ready=false,refreshes=0,sends=0;
  const draft=f.store.insertDelivery({id:"restart-draft",taskId:"restart-task",authority:f.snapshot,text:"answer",digest:"0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9",revision:1,status,createdAt:now,updatedAt:now,expiresAt:now+86_400_000,idempotencyKey:"restart-draft"});
  const delivery=new TwinDelivery(f.store,{recoverActive:()=>[],result:async()=>{throw Error("not used");},complete:async()=>{}},{
    snapshot:()=>f.snapshot,refresh:async()=>{refreshes++;ready=true;return true;},isCurrent:()=>ready,isResultCurrent:()=>ready,
  },()=>({send:async()=>{sends++;return {status:"accepted"};}}),()=>now);
  try {
    await delivery.sweep("owner");
    expect(refreshes).toBe(1);expect(f.store.deliveryDraft(draft.id)?.status).toBe(status);expect(sends).toBe(0);
    await delivery.drain();
  } finally {f.close();}
});

test("a terminal delivery notifies the authority that proof can be reclaimed", async () => {
  const f=fixture("automatic"),now=Date.now(),releases:string[]=[];
  const draft=f.store.insertDelivery({id:"cleanup",taskId:"task-cleanup",authority:f.snapshot,text:"answer",digest:"0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9",revision:1,status:"pending",createdAt:now,updatedAt:now,expiresAt:now+86_400_000,idempotencyKey:"cleanup"});
  const delivery=new TwinDelivery(f.store,{recoverActive:()=>[],result:async()=>{throw Error("not used");},complete:async()=>{}},{
    snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true,release:taskId=>{releases.push(taskId);},
  },()=>({send:async()=>({status:"sent",via:"card"})}),()=>now);
  try {
    expect((await delivery.resumePending("owner",draft.id)).status).toBe("sent");
    expect(releases).toEqual(["task-cleanup"]);await delivery.drain();
  } finally {f.close();}
});

test("a matching owner reply before result survives restart and prevents a draft from sending", async () => {
  const f=fixture();
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  let sends=0;const create=()=>new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>{sends++;return {status:"accepted"};}}));
  try {
    const first=create();first.observeOwnerReply(f.identity,"room","unrelated","other-reply");
    first.observeOwnerReply(f.identity,"room","question","owner-reply");await first.drain();
    const second=create(),draft=(await second.onTaskResult("task",{status:"completed",text:"answer"}))!;
    expect(draft.status).toBe("cancelled");expect(sends).toBe(0);await second.drain();
  } finally {f.close();}
});

test("an unassociated owner reply leaves another trigger awaiting approval", async () => {
  const f=fixture(),consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  try {delivery.observeOwnerReply(f.identity,"room","other-question","reply");expect(((await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!).status).toBe("awaiting_approval");await delivery.drain();} finally {f.close();}
});

test("automatic mode records an uncertain submission and never retries it", async () => {
  const f=fixture("automatic");let sends=0;
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const make=()=>new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},permits=>({send:async(identity,input)=>{
    expect(permits.acquire({identity,input})?.isCurrent()).toBe(true);sends++;return {status:"unknown",reason:"timeout"};
  }}));
  try {
    const first=make(),draft=(await first.onTaskResult("task",{status:"completed",text:"answer"}))!;
    expect(draft.status).toBe("unknown");await first.drain();
    const second=make();expect((await second.resumePending("owner",draft.id)).status).toBe("unknown");
    expect(sends).toBe(1);await second.drain();
  } finally {f.close();}
});

test("the one-shot permit binds the complete captured identity, trigger, sender, text and key", async () => {
  const f=fixture("automatic"),denials:boolean[]=[];
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},source=>({send:async(identity,input)=>{
    const forged=[{identity:{...identity,generation:2},input},{identity,input:{...input,conversationId:"other"}},{identity,input:{...input,replyToMessageId:"other"}},
      {identity,input:{...input,expectedSenderId:"other"}},{identity,input:{...input,text:"changed"}},{identity,input:{...input,idempotencyKey:"other"}}];
    for(const attempt of forged)denials.push(source.acquire(attempt)===null);
    const permit=source.acquire({identity,input});expect(permit?.isCurrent()).toBe(true);denials.push(source.acquire({identity,input})===null);
    return {status:"accepted"};
  }}));
  try {expect(((await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!).status).toBe("accepted");expect(denials).toEqual([true,true,true,true,true,true,true]);await delivery.drain();} finally {f.close();}
});

test("drain joins accepted delivery work and fences later ledger reads before database access", async () => {
  const f=fixture("automatic"),consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},source=>({send:async(identity,input)=>{
    if(!source.acquire({identity,input})?.isCurrent())return {status:"failed",reason:"denied"};return {status:"accepted",messageId:"out"};
  }}));
  try {
    const work=delivery.onTaskResult("task",{status:"completed",text:"answer"}),drained=delivery.drain();
    expect((await work)?.status).toBe("accepted");await drained;f.control.close();
    await expect(delivery.isKnownSent(f.identity,"room","out")).rejects.toThrow("twin_delivery_stopped");
    await expect(delivery.resumePending("owner","missing")).rejects.toThrow("twin_delivery_stopped");
  } finally {f.close();}
});

test("instance drain waits for its armed send through durable settlement",async()=>{
 const f=fixture('automatic');let release!:()=>void,started!:()=>void;const ready=new Promise<void>(resolve=>{started=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
 const consumer={recoverActive:()=>[{identity:f.identity,conversationId:'room',messageId:'question',senderId:'sender',taskId:'task'}],result:async()=>({status:'completed',text:'answer'}),complete:async()=>{}};
 const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},permits=>({send:async(identity,input)=>{expect(permits.acquire({identity,input})?.isCurrent()).toBe(true);started();await gate;return {status:'accepted'};}}));
 try{const work=delivery.onTaskResult('task',{status:'completed',text:'answer'});await ready;let done=false;const draining=delivery.drainInstance(f.snapshot.twinId).then(()=>{done=true;});await Bun.sleep(10);expect(done).toBe(false);await delivery.drainInstance('other');release();await draining;expect(done).toBe(true);expect((await work)?.status).toBe('accepted');await delivery.drain();}finally{release();f.close();}
});

test("standby recovery and self reply cannot cancel a live submitted attempt", async () => {
  const f=fixture("automatic");let release!:()=>void,started!:()=>void;
  const startedPromise=new Promise<void>(resolve=>{started=resolve;}), hold=new Promise<void>(resolve=>{release=resolve;});
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const authority={snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true};
  const first=new TwinDelivery(f.store,consumer,authority,permits=>({send:async(identity,input)=>{
    expect(permits.acquire({identity,input})?.isCurrent()).toBe(true);started();await hold;return {status:"accepted",messageId:"sent"};
  }}));
  const second=new TwinDelivery(f.store,consumer,authority,()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  try {
    const pending=first.onTaskResult("task",{status:"completed",text:"answer"});await startedPromise;
    const draft=f.store.deliveryForTask("task")!;second.recoverInterrupted("owner");
    expect(f.store.deliveryDraft(draft.id)?.status).toBe("sending");
    second.observeOwnerReply(f.identity,"room","question","possibly-ours");
    expect(f.store.deliveryDraft(draft.id)?.status).toBe("sending");
    release();expect((await pending)?.status).toBe("accepted");
    expect(await second.isKnownSent(f.identity,"room","sent")).toBe(true);
    await first.drain();await second.drain();
  } finally {release();f.close();}
});

test("a separate standby process preserves a live owner's one-shot permit", async () => {
  const f=fixture("automatic"), marker=join(f.path,"child-started"), evidence=join(f.path,"child-permit");
  const script=`
    import {writeFileSync} from "node:fs";
    import {PersonalControlStore} from "./src/accounts/personal-tools/control-store.ts";
    import {TwinDelivery} from "./src/accounts/personal-tools/digital-twin/delivery.ts";
    const snapshot=JSON.parse(process.env.TWIN_TEST_SNAPSHOT),identity=snapshot.identity;
    const control=PersonalControlStore.open(process.env.TWIN_TEST_PATH,{isUserEnabled:()=>true}),store=control.digitalTwins();
    const consumer={recoverActive:()=>[{identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
    const delivery=new TwinDelivery(store,consumer,{snapshot:()=>snapshot,isCurrent:()=>true,isResultCurrent:()=>true},permits=>({send:async(identity,input)=>{
      const permit=permits.acquire({identity,input});if(!permit?.isCurrent())throw Error("permit absent");
      writeFileSync(process.env.TWIN_TEST_MARKER,String(process.pid));await Bun.sleep(1200);
      writeFileSync(process.env.TWIN_TEST_EVIDENCE,String(permit.isCurrent()));return {status:"accepted",messageId:"out"};
    }}));
    (await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!;await delivery.drain();control.close();`;
  const child=Bun.spawn([process.execPath,"-e",script],{cwd:process.cwd(),env:{...process.env,TWIN_TEST_PATH:f.path,TWIN_TEST_SNAPSHOT:JSON.stringify(f.snapshot),TWIN_TEST_MARKER:marker,TWIN_TEST_EVIDENCE:evidence},stdout:"ignore",stderr:"pipe"});
  const consumer={recoverActive:()=>[],result:async()=>({status:"failed",text:null}),complete:async()=>{}};
  const standby=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  try {
    const deadline=Date.now()+5000;while(!existsSync(marker)&&Date.now()<deadline)await Bun.sleep(10);
    expect(existsSync(marker)).toBe(true);expect(Number(readFileSync(marker,"utf8"))).not.toBe(process.pid);
    const draft=f.store.deliveryForTask("task")!;expect(draft.status).toBe("sending");
    standby.recoverInterrupted("owner");expect(f.store.deliveryDraft(draft.id)?.status).toBe("sending");
    const exit=await child.exited;const stderr=await new Response(child.stderr).text();expect({exit,stderr}).toEqual({exit:0,stderr:""});
    expect(readFileSync(evidence,"utf8")).toBe("true");expect(f.store.deliveryDraft(draft.id)?.status).toBe("accepted");
    await standby.drain();
  } finally {if(child.exitCode===null){child.kill();await child.exited;}f.close();}
},10_000);

test("a crashed sending owner becomes unknown and is never resent", async () => {
  const f=fixture("automatic"),marker=join(f.path,"child-started");
  const script=`
    import {writeFileSync} from "node:fs";
    import {PersonalControlStore} from "./src/accounts/personal-tools/control-store.ts";
    import {TwinDelivery} from "./src/accounts/personal-tools/digital-twin/delivery.ts";
    const snapshot=JSON.parse(process.env.TWIN_TEST_SNAPSHOT),identity=snapshot.identity;
    const control=PersonalControlStore.open(process.env.TWIN_TEST_PATH,{isUserEnabled:()=>true});
    const consumer={recoverActive:()=>[{identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
    const delivery=new TwinDelivery(control.digitalTwins(),consumer,{snapshot:()=>snapshot,isCurrent:()=>true,isResultCurrent:()=>true},permits=>({send:async(identity,input)=>{
      if(!permits.acquire({identity,input})?.isCurrent())throw Error("permit absent");writeFileSync(process.env.TWIN_TEST_MARKER,"ready");await Bun.sleep(30000);return {status:"accepted"};
    }}));(await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!;`;
  const child=Bun.spawn([process.execPath,"-e",script],{cwd:process.cwd(),env:{...process.env,TWIN_TEST_PATH:f.path,TWIN_TEST_SNAPSHOT:JSON.stringify(f.snapshot),TWIN_TEST_MARKER:marker},stdout:"ignore",stderr:"pipe"});
  let sends=0;const standby=new TwinDelivery(f.store,{recoverActive:()=>[],result:async()=>({status:"failed",text:null}),complete:async()=>{}},{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>{sends++;return {status:"accepted"};}}));
  try {
    const deadline=Date.now()+5000;while(!existsSync(marker)&&Date.now()<deadline)await Bun.sleep(10);
    expect(existsSync(marker)).toBe(true);child.kill("SIGKILL");await child.exited;
    const draft=f.store.deliveryForTask("task")!;standby.recoverInterrupted("owner");
    expect(f.store.deliveryDraft(draft.id)?.status).toBe("unknown");
    expect((await standby.resumePending("owner",draft.id)).status).toBe("unknown");expect(sends).toBe(0);await standby.drain();
  } finally {if(child.exitCode===null){child.kill();await child.exited;}f.close();}
},10_000);

test("a competing denied attempt cannot overwrite the live attempt's sending state", async () => {
  const f=fixture("automatic"),now=Date.now();let release!:()=>void,permitStarted!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{permitStarted=resolve;});
  const draft=f.store.insertDelivery({id:"draft",taskId:"task",authority:f.snapshot,text:"answer",digest:"0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9",revision:1,status:"pending",createdAt:now,updatedAt:now,expiresAt:now+86_400_000,idempotencyKey:"draft"});
  const consumer={recoverActive:()=>[],result:async()=>({status:"failed",text:null}),complete:async()=>{}};
  const authority={snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true};
  let opens=0,unblock!:()=>void;const both=new Promise<void>(resolve=>{unblock=resolve;});
  const make=()=>new TwinDelivery(f.store,consumer,authority,permits=>({send:async(identity,input)=>{
    if(++opens===2)unblock();await both;
    const permit=permits.acquire({identity,input});
    if(!permit)return {status:"failed",reason:"twin_send_not_authorized"};
    permitStarted();await gate;return {status:"accepted",messageId:"out"};
  }}));
  const first=make(),second=make();
  try {
    const a=first.resumePending("owner",draft.id),b=second.resumePending("owner",draft.id);await started;
    await Bun.sleep(10);expect(f.store.deliveryDraft(draft.id)?.status).toBe("sending");release();
    await Promise.all([a,b]);expect(f.store.deliveryDraft(draft.id)?.status).toBe("accepted");
    await first.drain();await second.drain();
  } finally {release();f.close();}
});

test("later terminal cancellation is acknowledged without rewriting an accepted receipt", async () => {
  const f=fixture();let current=true,finishAck!:(value?:unknown)=>void,entered!:()=>void;
  const pendingAck=new Promise((_resolve,reject)=>{finishAck=reject;}), ackEntered=new Promise<void>(resolve=>{entered=resolve;});
  let outcome:"completed"|"cancelled"="completed",acks:string[]=[];
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],
    result:async()=>({status:outcome,text:outcome==="completed"?"answer":null,reason:outcome==="cancelled"?"authority_changed":null}),
    complete:async(_group:string,_task:string,status:"completed"|"failed"|"cancelled")=>{acks.push(status);if(status==="completed"){entered();await pendingAck;}}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>current,isResultCurrent:()=>true},permits=>({send:async(identity,input)=>{
    if(!permits.acquire({identity,input})?.isCurrent()) throw Error("denied");return {status:"accepted",messageId:"out"};
  }}));
  try {
    const result=delivery.onTaskResult("task",{status:"completed",text:"answer"});await ackEntered;
    const draft=f.store.deliveryForTask("task")!;
    expect((await delivery.decide("owner",draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"})).status).toBe("accepted");
    current=false;outcome="cancelled";finishAck(Error("stale"));await expect(result).rejects.toThrow("stale");
    await delivery.reconcileTask("task");
    expect(f.store.deliveryDraft(draft.id)?.status).toBe("accepted");
    expect(f.store.deliveryResultFacts("task").map(item=>item.status)).toEqual(["completed","cancelled"]);
    expect(acks).toEqual(["completed","cancelled"]);await delivery.drain();
  } finally {f.close();}
});

test("an invalidated task keeps its group lock until cancellation is terminal and durable", async () => {
  const f=fixture();let status="completed",acks:string[]=[];
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],
    result:async()=>({status,text:status==="completed"?"answer":null,reason:"authority_changed"}),
    complete:async(_group:string,_task:string,ack:"completed"|"failed"|"cancelled")=>{if(ack==="completed")throw Error("stale");acks.push(ack);}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>status==="completed",isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  try {
    await expect(delivery.onTaskResult("task",{status:"completed",text:"answer"})).rejects.toThrow("stale");
    status="cancelling";await delivery.reconcileTask("task");
    expect(f.store.deliveryForTask("task")?.status).toBe("cancelled");expect(acks).toEqual([]);expect(f.store.deliveryResultFacts("task").map(fact=>fact.status)).toEqual(["completed"]);
    status="cancelled";await delivery.reconcileTask("task");
    expect(acks).toEqual(["cancelled"]);expect(f.store.deliveryResultFacts("task").map(fact=>fact.status)).toEqual(["completed","cancelled"]);await delivery.drain();
  } finally {f.close();}
});

test("a later failed task result cannot leave an old draft sendable", async () => {
  const f=fixture();let status="completed";
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status,text:status==="completed"?"answer":null}),complete:async(_c:string,_t:string,ack:string)=>{if(ack==="completed")throw Error("retry");}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  try {
    await expect(delivery.onTaskResult("task",{status:"completed",text:"answer"})).rejects.toThrow("retry");
    status="failed";await delivery.reconcileTask("task");expect(f.store.deliveryForTask("task")?.status).toBe("cancelled");await delivery.drain();
  } finally {f.close();}
});

test("approval directly after a task failure refuses an old completed draft", async () => {
  const f=fixture();let status="completed",sends=0;
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status,text:status==="completed"?"answer":null}),complete:async()=>{throw Error("retry");}};
  const authority={snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:(_task:string,digest:string)=>status==="completed" && digest==="0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9"};
  const delivery=new TwinDelivery(f.store,consumer,authority,source=>({send:async(identity,input)=>{if(source.acquire({identity,input})?.isCurrent())sends++;return {status:"accepted"};}}));
  try {
    await expect(delivery.onTaskResult("task",{status:"completed",text:"answer"})).rejects.toThrow("retry");
    const draft=f.store.deliveryForTask("task")!;status="failed";
    expect((await delivery.decide("owner",draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"})).status).toBe("cancelled");
    expect(sends).toBe(0);await delivery.drain();
  } finally {f.close();}
});

test("a pending restart refuses changed final text and a sending permit polls the result proof", async () => {
  const f=fixture("automatic"),now=Date.now();let final="answer",checks:boolean[]=[];
  const consumer={recoverActive:()=>[],result:async()=>({status:"completed",text:final}),complete:async()=>{}};
  const authority={snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:(_task:string,digest:string)=>final==="answer" && digest==="0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9"};
  const delivery=new TwinDelivery(f.store,consumer,authority,source=>({send:async(identity,input)=>{
    const permit=source.acquire({identity,input});checks.push(permit?.isCurrent()===true);final="changed";checks.push(permit?.isCurrent()===true);return {status:"unknown",reason:"authority_changed"};
  }}));
  const makeDraft=(id:string)=>f.store.insertDelivery({id,taskId:id,authority:f.snapshot,text:"answer",digest:"0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9",revision:1,status:"pending",createdAt:now,updatedAt:now,expiresAt:now+86_400_000,idempotencyKey:id});
  try {
    const first=makeDraft("one");final="changed";expect((await delivery.resumePending("owner",first.id)).status).toBe("cancelled");
    const second=makeDraft("two");final="answer";expect((await delivery.resumePending("owner",second.id)).status).toBe("unknown");
    expect(checks).toEqual([true,false]);await delivery.drain();
  } finally {f.close();}
});

test("result changes between send selection and permit acquisition prevent launch", async () => {
  const f=fixture("automatic"),now=Date.now();let current=true,acquired=false;
  const authority={snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>current};
  const delivery=new TwinDelivery(f.store,{recoverActive:()=>[],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}},authority,source=>({send:async(identity,input)=>{
    current=false;acquired=source.acquire({identity,input})!==null;return {status:"failed",reason:"denied"};
  }}));
  const draft=f.store.insertDelivery({id:"one",taskId:"one",authority:f.snapshot,text:"answer",digest:"0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9",revision:1,status:"pending",createdAt:now,updatedAt:now,expiresAt:now+86_400_000,idempotencyKey:"one"});
  try {expect((await delivery.resumePending("owner",draft.id)).status).toBe("cancelled");expect(acquired).toBe(false);await delivery.drain();} finally {f.close();}
});

test("real consumer releases the group only after a durable terminal cancellation fact", async () => {
  const f=fixture(),now=Date.now();let status="closing";
  const event={conversationId:"room",messageId:"question",senderId:"sender",text:"question"};
  f.store.ingest(f.identity,{type:"message",...event},"self",now,1);f.store.ingest(f.identity,{type:"mention",...event},"self",now,1);
  const port={admit:async()=>({taskId:"task"}),cancel:async()=>{},result:async()=>({status,text:null,reason:"authority_changed"}),isCurrent:()=>false,isResultCurrent:()=>true};
  const consumer=new TwinTriggerConsumer(f.store,f.identity,port);
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>false,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  try {
    await consumer.consumeNext(now+1);expect(consumer.recoverActive()).toHaveLength(1);
    await delivery.reconcileTask("task");expect(consumer.recoverActive()).toHaveLength(1);expect(f.store.deliveryResultFacts("task")).toEqual([]);
    status="cancelling";await delivery.reconcileTask("task");expect(consumer.recoverActive()).toHaveLength(1);
    status="cancelled";await delivery.reconcileTask("task");expect(consumer.recoverActive()).toHaveLength(0);
    expect(f.store.deliveryResultFacts("task").map(fact=>fact.status)).toEqual(["cancelled"]);
    await delivery.drain();await consumer.drain();
  } finally {f.close();}
});

for (const status of ["unknown", "cancelling"] as const) test(`a revoked ${status} task releases the group lock without sending`, async () => {
  const f=fixture();let active=true,sends=0;const acks:string[]=[];
  const consumer={
    recoverActive:()=>active?[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task",revoked:true}]:[],
    result:async()=>({status,text:null,reason:status==="unknown"?"revoked_unclosed":"authority_changed"}),
    complete:async(_conversation:string,_task:string,ack:"completed"|"failed"|"cancelled")=>{acks.push(ack);active=false;},
  };
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>false,isResultCurrent:()=>false},()=>({send:async()=>{sends++;return {status:"accepted"};}}));
  try {
    expect(await delivery.reconcileTask("task")).toBeNull();
    expect({acks,sends,active,facts:f.store.deliveryResultFacts("task").map(fact=>({status:fact.status,reason:fact.reason}))}).toEqual({
      acks:["cancelled"],sends:0,active:false,facts:[{status:"cancelled",reason:status==="unknown"?"revoked_unclosed":"authority_changed"}],
    });
    await delivery.drain();
  } finally {f.close();}
});

test("a completed task with no final text is recorded and releases the real consumer lock", async () => {
  const f=fixture(),now=Date.now();const event={conversationId:"room",messageId:"question",senderId:"sender",text:"question"};
  f.store.ingest(f.identity,{type:"message",...event},"self",now,1);f.store.ingest(f.identity,{type:"mention",...event},"self",now,1);
  const consumer=new TwinTriggerConsumer(f.store,f.identity,{admit:async()=>({taskId:"task"}),cancel:async()=>{},result:async()=>({status:"completed",text:null}),isCurrent:()=>true,isResultCurrent:()=>true});
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
  try {
    await consumer.consumeNext(now+1);await delivery.reconcileTask("task");
    expect(consumer.recoverActive()).toHaveLength(0);expect(f.store.deliveryForTask("task")).toBeNull();
    expect(f.store.deliveryResultFacts("task").map(fact=>fact.status)).toEqual(["completed"]);await delivery.drain();await consumer.drain();
  } finally {f.close();}
});

test("group revision changes invalidate approval even after disable and re-enable", async () => {
  const f=fixture();let sends=0;
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>{sends++;return {status:"accepted"};}}));
  try {
    const draft=(await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!;
    const disabled=f.store.updateGroup("owner",f.group.id,{enabled:false},f.group.revision);
    f.store.updateGroup("owner",f.group.id,{enabled:true},disabled.revision);
    expect((await delivery.decide("owner",draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"})).status).toBe("cancelled");
    expect(sends).toBe(0);await delivery.drain();
  } finally {f.close();}
});

test("approval is durable, bound to the captured requester, and sent once", async () => {
  const module = await import("../src/accounts/personal-tools/digital-twin/delivery.ts").catch(() => null);
  expect(typeof module?.TwinDelivery).toBe("function");
  if (!module) return;
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-delivery-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const identity = { ownerAccountId: "owner", organizationId: "org", subjectId: "self", generation: 1 };
    const store = control.digitalTwins();
    store.saveConfig("owner", { agentId: "agent", identity }, 0);
    store.saveConfig("owner", { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], Date.now());
    const [selected] = store.selectGroups(identity, [candidate!.id], Date.now());
    const group = store.updateGroup("owner", selected!.id, { enabled: true }, 1);
    const snapshot = { version:2 as const,twinId:store.legacyDefaultId("owner")!, identity, conversationId: "room", triggerMessageId: "question", senderId: "requester", groupId: group.id, groupRevision: group.revision, configRevision: 2, replyMode: "approval" as const, agentId: "agent", agentRevision: 1, scopeFingerprint: group.shareScope.fingerprint };
    let sends = 0;
    const consumer = { recoverActive: () => [{ ...snapshot, messageId: "question", taskId: "task" }], result: async () => ({ status: "completed", text: "answer" }), complete: async () => {} };
    const authority = { snapshot: () => snapshot, isCurrent: () => true, isResultCurrent: () => true };
    const delivery = new module.TwinDelivery(control.digitalTwins(), consumer, authority, source => ({
      send: async (identity, input) => { const permit = source.acquire({ identity, input }); if (!permit?.isCurrent()) throw Error("denied"); sends++; return { status: "accepted", messageId: "sent-id" }; },
    }));
    const draft = (await delivery.onTaskResult("task", { status: "completed", text: "answer" }))!;
    expect(draft.status).toBe("awaiting_approval");
    expect(sends).toBe(0);
    await expect(delivery.decide("other", draft.id, { revision: draft.revision, digest: draft.digest, decision: "approve" })).rejects.toThrow();
    await expect(delivery.decide("owner", draft.id, { revision: draft.revision, digest: "wrong", decision: "approve" })).rejects.toThrow();
    await expect(delivery.decide("owner", draft.id, { revision: draft.revision + 1, digest: draft.digest, decision: "approve" })).rejects.toThrow();
    const accepted = await delivery.decide("owner", draft.id, { revision: draft.revision, digest: draft.digest, decision: "approve" });
    expect(accepted.status).toBe("accepted");
    expect(sends).toBe(1);
    await expect(delivery.decide("owner", draft.id, { revision: draft.revision, digest: draft.digest, decision: "approve" })).rejects.toThrow();
    expect(sends).toBe(1);
    expect(await delivery.isKnownSent(identity, "room", "sent-id")).toBe(true);
    await delivery.drain();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("a crash after persisting a draft replays the terminal acknowledgement", async () => {
  const { TwinDelivery } = await import("../src/accounts/personal-tools/digital-twin/delivery.ts");
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-ack-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const identity = { ownerAccountId: "owner", organizationId: "org", subjectId: "self", generation: 1 }, store = control.digitalTwins();
    store.saveConfig("owner", {agentId:"agent",identity}, 0); store.saveConfig("owner", {agentId:"agent",identity,enabled:true}, 1);
    const [candidate] = store.saveCandidates(identity, [{conversationId:"room",name:"Room"}], Date.now());
    const [selected] = store.selectGroups(identity, [candidate!.id], Date.now());
    const group = store.updateGroup("owner",selected!.id,{enabled:true},1);
    const snapshot = {version:2 as const,twinId:store.legacyDefaultId("owner")!,identity,conversationId:"room",triggerMessageId:"question",senderId:"sender",groupId:group.id,groupRevision:group.revision,configRevision:2,replyMode:"approval" as const,agentId:"agent",agentRevision:1,scopeFingerprint:group.shareScope.fingerprint};
    let acks=0;
    const consumer = {recoverActive:()=>[{identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{if(++acks===1)throw Error("crash");}};
    const delivery = new TwinDelivery(store,consumer,{snapshot:()=>snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
    await expect(delivery.onTaskResult("task",{status:"completed",text:"answer"})).rejects.toThrow("crash");
    (await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!;
    expect(acks).toBe(2);
    await delivery.drain();
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});

test("an expired draft still allows its completed task to be acknowledged after restart", async () => {
  const f=fixture();let now=1_000,acks=0;
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{if(++acks===1)throw Error("crash");}};
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},()=>({send:async()=>({status:"failed",reason:"unexpected"})}),()=>now);
  try {
    await expect(delivery.onTaskResult("task",{status:"completed",text:"answer"})).rejects.toThrow("crash");now+=86_400_000;
    expect(((await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!).status).toBe("expired");
    expect(acks).toBe(2);await delivery.drain();
  } finally {f.close();}
});

test("concurrent resumePending during decide() send coalesces instead of failing with twin_send_not_authorized", async () => {
  const f=fixture("approval");
  const consumer={recoverActive:()=>[{identity:f.identity,conversationId:"room",messageId:"question",senderId:"sender",taskId:"task"}],result:async()=>({status:"completed",text:"answer"}),complete:async()=>{}};
  let sends=0,release!:()=>void,started!:()=>void;
  const gate=new Promise<void>(r=>{release=r;}),entered=new Promise<void>(r=>{started=r;});
  const delivery=new TwinDelivery(f.store,consumer,{snapshot:()=>f.snapshot,isCurrent:()=>true,isResultCurrent:()=>true},permits=>({send:async(identity,input)=>{
    sends++;started();await gate;
    const permit=permits.acquire({identity,input});
    if(!permit?.isCurrent())return {status:"failed",reason:"twin_send_not_authorized"};
    return {status:"accepted",messageId:"out"};
  }}));
  try {
    const draft=(await delivery.onTaskResult("task",{status:"completed",text:"answer"}))!;
    expect(draft.status).toBe("awaiting_approval");
    const approve=delivery.decide("owner",draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"});
    await entered;
    const concurrentResume=delivery.resumePending("owner",draft.id);
    release();
    const [a,b]=await Promise.all([approve,concurrentResume]);
    expect(sends).toBe(1);
    expect(a.status).toBe("accepted");
    expect(b.status).toBe("accepted");
    await delivery.drain();
  } finally {release();f.close();}
});
