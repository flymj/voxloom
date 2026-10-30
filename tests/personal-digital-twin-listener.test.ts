import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinListener } from "../src/accounts/personal-tools/digital-twin/listener.ts";
import { DwsEventDecoder } from "../src/accounts/personal-tools/digital-twin/dws-port.ts";

test("only verified self replies with same-group source reach the owner observation hook",async()=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-self-reply-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const identity={ownerAccountId:"owner",organizationId:"org",subjectId:"user",generation:1};
  try {
    const store=control.digitalTwins();store.saveConfig("owner",{agentId:"agent",identity},0);
    const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=store.selectGroups(identity,[candidate!.id],Date.now());store.updateGroup("owner",group!.id,{enabled:true},group!.revision);
    store.saveConfig("owner",{agentId:"agent",identity,enabled:true},1);
    const decoder=new DwsEventDecoder(),wire=(id:string,sender:string,quotedConversation:string)=>JSON.stringify({type:"user_im_message_receive_group",conversation_id:"room",message_id:id,sender_open_dingtalk_id:sender,content:"private text",quoted_message:{conversation_id:quotedConversation,message_id:"question"}})+"\n";
    const records=decoder.stdout(wire("known","self","room")+wire("unassociated","self","other")+wire("human","self","room"));
    const observations:string[]=[];
    const port={searchGroups:async()=>({candidates:[],complete:true}),async *listen(){for(const record of records)yield record;yield {type:"error" as const,reason:"done",retryable:false};},send:async()=>({status:"failed" as const,reason:"unused"})};
    const listener=new TwinListener(store,port,"owner",{verifiedSelf:async()=>"self",isKnownSent:async(_i,_c,id)=>id==="known",observeOwnerReply:(_i,_c,source,id)=>observations.push(`${source}:${id}`)});
    await listener.reconcile();const deadline=Date.now()+1000;while(!observations.length && Date.now()<deadline)await Bun.sleep(5);await listener.stop();
    expect(observations).toEqual(["question:human"]);expect(store.context(identity,"room")).toEqual([]);expect(store.pendingTriggers(identity)).toEqual([]);
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});

test("joins group and at-me events in either order exactly once, excluding other groups and self", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-ingest-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const store = control.digitalTwins();
    const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "self", generation: 1 };
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true }, 1);
    const event = { conversationId: "room", messageId: "1", senderId: "other", text: "hello" };
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "message", ...event }, "self", Date.now(), 1)).toMatchObject(event);
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    const second = { ...event, messageId: "2" };
    expect(store.ingest(identity, { type: "message", ...second }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...second }, "self", Date.now(), 1)).toMatchObject(second);
    expect(store.pendingTriggers(identity).map(value => value.messageId)).toEqual(["1", "2"]);
    const first = store.claimTrigger(identity, 100, 1000)!;
    expect(first.record.messageId).toBe("1");
    const otherControl = PersonalControlStore.open(path, { isUserEnabled: () => true });
    try { expect(otherControl.digitalTwins().claimTrigger(identity, 100, 1000)).toBeNull(); }
    finally { otherControl.close(); }
    expect(store.claimTrigger(identity, 101, 1000)).toBeNull();
    const reclaimed = store.claimTrigger(identity, 1100, 1000)!;
    expect(reclaimed.record.messageId).toBe("1");
    expect(() => store.settleTrigger(identity, first.token, 1100)).toThrow();
    store.releaseTrigger(identity, reclaimed.token, 1100);
    const claimedAgain = store.claimTrigger(identity, 1101, 1000)!;
    store.settleTrigger(identity, claimedAgain.token, 1101);
    expect(store.pendingTriggers(identity).map(value => value.messageId)).toEqual(["2"]);
    expect(store.ingest(identity, { type: "message", ...event, conversationId: "other" }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...event, messageId: "self", senderId: "self" }, "self")).toBeNull();
    for (let n = 0; n < 501; n++) store.ingest(identity, { type: "message", ...event, messageId: `retained-${n}` }, "self");
    expect(store.context(identity, "room")).toHaveLength(500);
    expect(store.context(identity, "room")[0]?.messageId).toBe("retained-1");
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity: { ...identity, generation: 2 } }, 2);
    expect(store.ingest(identity, { type: "mention", ...event, messageId: "new" }, "self")).toBeNull();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("late mention joins evicted ordinary evidence and survives reopen without duplicate trigger", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-late-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "user", generation: 1 };
  const event = { conversationId: "room", messageId: "early", senderId: "other", text: "original" };
  try {
    let store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true }, 1);
    expect(store.ingest(identity, { type: "message", ...event }, "self")).toBeNull();
    for (let n = 0; n < 500; n++) store.ingest(identity, { type: "message", ...event, messageId: `new-${n}` }, "self");
    expect(store.context(identity, "room").some(item => item.messageId === "early")).toBe(false);
    expect(store.ingest(identity, { type: "mention", ...event, senderId: "impostor" }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), 1)).toMatchObject(event);
    control.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    store = control.digitalTwins();
    expect(store.pendingTriggers(identity)).toMatchObject([event]);
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "message", ...event }, "self")).toBeNull();
    expect(store.pendingTriggers(identity)).toHaveLength(1);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("listener degrades before opening a stream when self exclusion is not proven", async () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-self-unavailable-"))), control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const identity={ownerAccountId:"11111111-1111-4111-8111-111111111111",organizationId:"org",subjectId:"user",generation:1};
  try {
    const store=control.digitalTwins(); store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity},0);
    const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=store.selectGroups(identity,[candidate!.id],Date.now());store.updateGroup(identity.ownerAccountId,group!.id,{enabled:true},group!.revision);
    store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity,enabled:true},1);
    let opens=0;
    const port={searchGroups:async()=>({candidates:[],complete:true}),async *listen(){opens++;yield {type:"ready" as const};},send:async()=>({status:"failed" as const,reason:"unused"})};
    const listener=new TwinListener(store,port,identity.ownerAccountId);
    await listener.reconcile();
    expect(listener.status()).toMatchObject({state:"degraded",reason:"self_identity_unverified"});
    expect(opens).toBe(0); expect(store.context(identity,"room")).toEqual([]);
    await listener.stop();
    const pending=new TwinListener(store,port,identity.ownerAccountId,{verifiedSelf:async()=>{throw Error("cleanup_pending");},isKnownSent:async()=>false});
    await pending.reconcile();expect(pending.status()).toMatchObject({state:"degraded",reason:"cleanup_pending"});
    await expect(pending.drain(identity.ownerAccountId,"dws")).rejects.toThrow("cleanup_pending");expect(opens).toBe(0);
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});

test("stop while self verification is pending cannot start a listener later",async()=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-self-stop-"))), control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const identity={ownerAccountId:"11111111-1111-4111-8111-111111111111",organizationId:"org",subjectId:"user",generation:1};
  try {
    const store=control.digitalTwins();store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity},0);
    const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=store.selectGroups(identity,[candidate!.id],Date.now());store.updateGroup(identity.ownerAccountId,group!.id,{enabled:true},group!.revision);
    store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity,enabled:true},1);
    let release!:(value:string)=>void;const proof=new Promise<string>(resolve=>{release=resolve;});let opens=0,entered=false;
    const port={searchGroups:async()=>({candidates:[],complete:true}),async *listen(){opens++;yield {type:"ready" as const};},send:async()=>({status:"failed" as const,reason:"unused"})};
    const listener=new TwinListener(store,port,identity.ownerAccountId,{verifiedSelf:()=>{entered=true;return proof;},isKnownSent:async()=>false});
    const reconcile=listener.reconcile();while(!entered)await Bun.sleep(5);let stopped=false;const stopping=listener.stop().then(()=>{stopped=true;});await Promise.resolve();
    expect(stopped).toBe(false);release("self");await stopping;await reconcile;
    expect(opens).toBe(0);expect(listener.status()).toEqual({state:"stopped"});
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});

test.each([[false,1],[true,3],[undefined,2]] as const)("listener bounds retryable=%s to %s attempts",async(retryable,want)=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-retry-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const identity={ownerAccountId:"11111111-1111-4111-8111-111111111111",organizationId:"org",subjectId:"user",generation:1};
  try {
    const store=control.digitalTwins();store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity},0);
    const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=store.selectGroups(identity,[candidate!.id],Date.now());store.updateGroup(identity.ownerAccountId,group!.id,{enabled:true},group!.revision);
    store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity,enabled:true},1);
    let opens=0;
    const port={searchGroups:async()=>({candidates:[],complete:true}),async *listen(){opens++;yield {type:"error" as const,reason:"provider_failure",...(retryable===undefined?{}:{retryable}),retryAfterMs:0};},send:async()=>({status:"failed" as const,reason:"unused"})};
    const listener=new TwinListener(store,port,identity.ownerAccountId,{verifiedSelf:async()=>"self",isKnownSent:async()=>false});
    await listener.reconcile();const deadline=Date.now()+1000;while(opens<want && Date.now()<deadline)await Bun.sleep(5);await Bun.sleep(30);
    expect(opens).toBe(want);expect(listener.status()).toEqual({state:"degraded",reason:"provider_failure",coverage:"uncertain"});await listener.stop();
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});

test("lifecycle drain reports uncertain subscription cleanup",async()=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-drain-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const identity={ownerAccountId:"11111111-1111-4111-8111-111111111111",organizationId:"org",subjectId:"user",generation:1};
  try {
    const store=control.digitalTwins();store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity},0);
    const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=store.selectGroups(identity,[candidate!.id],Date.now());store.updateGroup(identity.ownerAccountId,group!.id,{enabled:true},group!.revision);
    store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity,enabled:true},1);
    const port={searchGroups:async()=>({candidates:[],complete:true}),async *listen(_identity:typeof identity,_groups:string[],signal:AbortSignal){yield {type:"ready" as const};await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));throw Error("cleanup_pending");},send:async()=>({status:"failed" as const,reason:"unused"})};
    const listener=new TwinListener(store,port,identity.ownerAccountId,{verifiedSelf:async()=>"self",isKnownSent:async()=>false});
    await listener.reconcile();while(listener.status().state!=="ready")await Bun.sleep(5);
    await expect(listener.drain(identity.ownerAccountId,"dws")).rejects.toThrow("cleanup_pending");
    expect(listener.status()).toEqual({state:"degraded",reason:"cleanup_pending",coverage:"uncertain"});
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});

test("a provider terminal hold is visible and does not retry",async()=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-hold-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const identity={ownerAccountId:"11111111-1111-4111-8111-111111111111",organizationId:"org",subjectId:"user",generation:1};
  try {
    const store=control.digitalTwins();store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity},0);
    const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=store.selectGroups(identity,[candidate!.id],Date.now());store.updateGroup(identity.ownerAccountId,group!.id,{enabled:true},group!.revision);
    store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity,enabled:true},1);let opens=0;
    const port={searchGroups:async()=>({candidates:[],complete:true}),async *listen(){opens++;yield {type:"error" as const,reason:"personal_subscription_terminal_hold",retryable:false};},send:async()=>({status:"failed" as const,reason:"unused"})};
    const listener=new TwinListener(store,port,identity.ownerAccountId,{verifiedSelf:async()=>"self",isKnownSent:async()=>false});await listener.reconcile();await Bun.sleep(20);
    expect(opens).toBe(1);expect(listener.status()).toEqual({state:"held",reason:"personal_subscription_terminal_hold",coverage:"uncertain"});await listener.stop();
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});

test("stop while sent-ledger lookup is pending does not ingest the late result",async()=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-late-ledger-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const identity={ownerAccountId:"11111111-1111-4111-8111-111111111111",organizationId:"org",subjectId:"user",generation:1};
  try {
    const store=control.digitalTwins();store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity},0);
    const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
    const [group]=store.selectGroups(identity,[candidate!.id],Date.now());store.updateGroup(identity.ownerAccountId,group!.id,{enabled:true},group!.revision);
    store.saveConfig(identity.ownerAccountId,{agentId:"agent",identity,enabled:true},1);
    let release!:(value:boolean)=>void,checking=false;const lookup=new Promise<boolean>(resolve=>{release=resolve;});
    const port={searchGroups:async()=>({candidates:[],complete:true}),async *listen(){yield {type:"message" as const,conversationId:"room",messageId:"m",senderId:"other",text:"hello"};},send:async()=>({status:"failed" as const,reason:"unused"})};
    const listener=new TwinListener(store,port,identity.ownerAccountId,{verifiedSelf:async()=>"self",isKnownSent:()=>{checking=true;return lookup;}});
    await listener.reconcile();while(!checking)await Bun.sleep(5);const stopping=listener.stop();release(false);await stopping;
    expect(store.context(identity,"room")).toEqual([]);
  } finally {control.close();rmSync(path,{recursive:true,force:true});}
});
