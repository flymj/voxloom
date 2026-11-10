import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinHost } from "../src/accounts/personal-tools/digital-twin/composition.ts";
import * as composition from "../src/accounts/personal-tools/digital-twin/composition.ts";
import { TwinDelivery } from "../src/accounts/personal-tools/digital-twin/delivery.ts";
import { TwinTriggerConsumer } from "../src/accounts/personal-tools/digital-twin/admission.ts";
import { normalizeTwinShareScope } from "../src/accounts/personal-tools/digital-twin/share-scope.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const owner = "11111111-1111-4111-8111-111111111111";
test.each(["fence-unreadable", "disabled"])("completion ACK respects real resource preflight for %s groups", async scenario => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-completion-fence-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true }), store = control.digitalTwins();
  const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "self", generation: 1 };
  store.saveConfig(owner, { agentId: "agent", identity }, 0);
  const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], Date.now());
  const [group] = store.selectGroups(identity, [candidate!.id], Date.now());
  const host = new TwinHost(control, { twinAdmissionPort: () => ({ snapshot: () => ({ groupId: group!.id }) } as never) }, { list: () => [] });
  let acknowledged = false;
  try {
    if (scenario === "fence-unreadable") {
      const scope = normalizeTwinShareScope({
        plugins: [], mcp: [], confirmations: [], skills: { items: [], maxLevel: "read" }, knowledge: { items: [], mode: "follow_twin" },
      });
      const db = new Database(join(path, "control", "personal-tools.sqlite"));
      try { db.query("UPDATE twin_groups SET scope_json=? WHERE id=?").run(JSON.stringify(scope), group!.id); } finally { db.close(); }
      (host as any).resourceFence.has = () => { throw Error("fence storage unavailable"); };
      await expect((host as any).completeDeliveryTask(owner, "task", async () => { acknowledged = true; })).rejects.toThrow("twin_resource_unavailable");
      expect(acknowledged).toBe(false);
      expect((host as any).held.has(owner)).toBe(true);
    } else {
      // The selected group is disabled and has no resource issue: no notice or
      // speculative retry should block its ordinary cancellation ACK.
      await (host as any).completeDeliveryTask(owner, "task", async () => { acknowledged = true; });
      expect(acknowledged).toBe(true);
    }
    expect(store.deliveryHistory(owner, 10)).toEqual([]);
  } finally { await host.stop(); host.close(); control.close(); rmSync(path, { recursive: true, force: true }); }
});
test.each(["unknown", "cancelling", "cancelled"] as const)("resource notice precedes the revoked %s task ACK and survives repeated reconciliation", async status => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-completion-notice-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true }), store = control.digitalTwins();
  installBuiltinFixture(control, owner, "dws");
  const claim = control.claimProvider(owner, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
  control.activateCandidate(claim, attempt, candidate.generation, { subjectId: "self", organizationId: "org", displayName: "Owner" }, [{ id: "dws", ready: true, reason: null }]);
  control.releaseClaim(claim);
  const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "self", generation: candidate.generation };
  store.saveConfig(owner, { agentId: "agent", identity }, 0);
  store.saveConfig(owner, { agentId: "agent", identity, enabled: true }, 1);
  const [found] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], Date.now());
  const [selected] = store.selectGroups(identity, [found!.id], Date.now());
  const group = store.updateGroup(owner, selected!.id, { enabled: true, replyMode: "automatic" }, 1);
  const snapshot = { version: 2 as const, twinId: store.legacyDefaultId(owner)!, identity, conversationId: "room", triggerMessageId: "question", senderId: "sender", groupId: group.id, groupRevision: group.revision, configRevision: 2, replyMode: "automatic" as const, agentId: "agent", agentRevision: 1, scopeFingerprint: group.shareScope.fingerprint };
  let resultReads = 0;
  const port = { admit: async () => ({ taskId: "task" }), cancel: async () => {}, result: async () => ({ status: resultReads++ === 0 ? "running" : status, text: null, reason: "authority_changed" }), snapshot: () => snapshot };
  const host = new TwinHost(control, { twinAdmissionPort: () => port }, { list: () => [] });
  // Resource detection itself is covered by resource-authority tests. Hold its
  // answer fixed here to exercise the terminal ACK boundary without a timer.
  let preparationFails = true;
  (host as any).prepareGroup = async () => { if (preparationFails) throw Error("resource read interrupted"); return false; };
  (host as any).resourceIssues.set(group.id, "changed");
  const trigger = { conversationId: "room", messageId: "question", senderId: "sender", text: "question" }, now = Date.now();
  store.ingest(identity, { type: "message", ...trigger }, "self", now, 1);
  store.ingest(identity, { type: "mention", ...trigger }, "self", now, 1);
  const admission = new TwinTriggerConsumer(store, identity, port);
  let acknowledgements = 0, noticeBeforeAck = false, sends = 0;
  const delivery = new TwinDelivery(store, {
    recoverActive: () => store.activeForOwner(owner).map(active => ({ ...active, revoked: true })),
    result: port.result,
    complete: async (_conversation, taskId) => (host as any).completeDeliveryTask(owner, taskId, async () => {
      acknowledgements++;
      noticeBeforeAck = store.deliveryHistory(owner, 10).some(draft => draft.kind === "resource_notice");
      store.completeAdmittedTrigger(identity, "room", taskId);
    }),
  }, { snapshot: () => snapshot, isCurrent: () => false, isResultCurrent: () => false }, () => ({ send: async () => { sends++; return { status: "accepted" }; } }));
  try {
    await admission.consumeNext(now + 1);
    // tick's first read can still be running; delivery sees the newer outcome.
    expect((await port.result()).status).toBe("running");
    await expect(delivery.reconcileTask("task")).rejects.toThrow("resource read interrupted");
    expect(store.activeForOwner(owner)).toHaveLength(1);
    expect(acknowledgements).toBe(0);
    preparationFails = false;
    await delivery.reconcileTask("task");
    await delivery.reconcileTask("task");
    expect(noticeBeforeAck).toBe(true);
    expect(acknowledgements).toBe(1);
    expect(store.activeForOwner(owner)).toEqual([]);
    const drafts = store.deliveryHistory(owner, 10);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ kind: "resource_notice", text: "本次结果未发送：本群共享授权已发生变化，请共享所有者重新确认授权。" });
    expect(JSON.stringify(drafts)).not.toContain("Controlled answer");
    expect(sends).toBe(0);
  } finally { await delivery.drain(); await admission.drain(); await host.stop(); host.close(); removeBuiltinFixture(path); control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("the owner group facade shows only the current identity without deleting history", async () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-groups-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true}),store=control.digitalTwins();
  const first={ownerAccountId:owner,organizationId:"org",subjectId:"person",generation:1};
  const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},{list:()=>[]});
  try {
    store.saveConfig(owner,{agentId:"own",identity:first},0);
    const [old]=store.saveCandidates(first,[{conversationId:"room",name:"Old"}],1);store.selectGroups(first,[old!.id],2);
    const current={...first,generation:2};store.saveConfig(owner,{agentId:"own",identity:current},1);
    const [next]=store.saveCandidates(current,[{conversationId:"room",name:"New"}],3);store.selectGroups(current,[next!.id],4);
    expect(await host.groups(owner)).toMatchObject([{name:"New",share:{knowledge:{items:[]}}}]);expect(store.listGroups(owner)).toHaveLength(2);
  } finally {await host.stop();host.close();control.close();rmSync(path,{recursive:true,force:true});}
});
test("knowledge-only scopes are resources and legacy empty knowledge remains the only empty scope", () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-knowledge-current-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},{list:()=>[]},{issue:()=>null} as never);
  const base={id:"group",identity:{ownerAccountId:owner,organizationId:"org",subjectId:"self",generation:1},conversationId:"room",name:"群",enabled:true,replyMode:"approval" as const,hostExecutionAuthorized:true,selfTriggerEnabled:false,triggerAliases:[],instructions:"",monitorEnabled:false,monitorAction:"owner" as const,revision:1};
  const empty={plugins:[],mcp:[],skills:{items:[],maxLevel:"read" as const},confirmations:[],fingerprint:"empty"};
  try{
    expect(host.resourcesCurrent(owner,{...base,shareScope:empty})).toBe(true);
    expect(host.resourcesCurrent(owner,{...base,shareScope:{...empty,knowledge:{items:[]},fingerprint:"empty-subset"}})).toBe(true);
    expect(host.resourcesCurrent(owner,{...base,shareScope:{...empty,knowledge:{items:["kb_a"]},fingerprint:"knowledge"}})).toBe(false);
    expect(host.resourcesCurrent(owner,{...base,shareScope:{...empty,knowledge:{items:[],mode:"follow_twin"},fingerprint:"follow"}})).toBe(false);
  }finally{host.close();control.close();rmSync(path,{recursive:true,force:true});}
});
test("resource preparation failures become terminal, visible admission refusals", async () => {
  const guard = (composition as any).guardTwinAdmission; expect(typeof guard).toBe("function");
  let calls = 0;
  const admission = guard({ admit: async () => { calls++; return { taskId: "task" }; }, cancel: async () => {}, result: async () => ({ status: "failed", text: null }) }, async () => "unavailable");
  await expect(admission.admit({ group: {}, trigger: {}, context: [] })).rejects.toMatchObject({ reason: "resource_unavailable" });
  expect(calls).toBe(0);
});
test("host derives config identity from connected DWS and starts disabled", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-host-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    installBuiltinFixture(control, owner, "dws");
    const claim = control.claimProvider(owner, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
    control.activateCandidate(claim, attempt, candidate.generation, { subjectId: "subject", organizationId: "org", displayName: "Owner" }, [{ id: "dws", ready: true, reason: null }]);
    control.releaseClaim(claim);
    const host = new TwinHost(control, { twinAdmissionPort: () => { throw Error("not started"); } }, { list: () => [{ ownerAccountId: owner, agentId: "own", revision: 1, kind: "local" }] });
    expect(await host.saveConfig(owner, { agentId: "own", enabled: false, expectedRevision: 0 })).toEqual({ agentId: "own", enabled: false, revision: 1 });
    expect(control.digitalTwins().getConfig(owner)?.identity).toEqual({ ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: candidate.generation });
    await expect(host.saveConfig(owner, { agentId: "other", enabled: false, expectedRevision: 1 })).rejects.toThrow();
    let release!: () => void, drains = 0; const gate = new Promise<void>(done => { release = done; });
    host.drainOwner = async () => { if (++drains === 1) await gate; };
    const first = host.saveConfig(owner, { agentId: "own", enabled: false, expectedRevision: 1 });
    const second = host.saveConfig(owner, { agentId: "own", enabled: false, expectedRevision: 1 });
    await Bun.sleep(10); expect(drains).toBe(1); release();
    expect((await first).revision).toBe(2); await expect(second).rejects.toThrow();
    await host.stop(); host.close();
  } finally { removeBuiltinFixture(path); control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("account change fences the owner until its final release and revocation prevents stale restart", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-host-fence-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: 1 };
  control.digitalTwins().saveConfig(owner, { agentId: "own", identity }, 0);
  let created = 0;
  const host = new TwinHost(control, { twinAdmissionPort: () => { created++; return { admit: async () => { throw Error("not invoked"); }, cancel: async () => {}, result: async () => ({ status: "cancelled", text: null }) }; } }, { list: () => [] });
  try {
    await host.start(); expect(created).toBe(1);
    const releaseAuth = await host.beginAccountChange(owner, "dws", "authorize");
    const releaseCheck = await host.beginAccountChange(owner, "dws", "check");
    releaseAuth(); await Bun.sleep(10); expect(created).toBe(1);
    releaseCheck(); await Bun.sleep(10); expect(created).toBe(2);
    const old = await host.beginAccountChange(owner, "dws", "authorize");
    const revoke = await host.beginAccountChange(owner, "dws", "revoke");
    old(); revoke(); await Bun.sleep(10); expect(created).toBe(2);
  } finally { await host.stop(); host.close(); control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("shutdown joins an accepted asynchronous resource read before the store can close", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-host-drain-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  let resolve!: (value: { skills: never[]; plugins: never[]; mcp: never[] }) => void;
  const pending = new Promise<{ skills: never[]; plugins: never[]; mcp: never[] }>(done => { resolve = done; });
  const host = new TwinHost(control, { twinAdmissionPort: () => { throw Error("unused"); } }, { list: () => [] }, { catalog: () => pending } as never);
  try {
    const reading = host.catalog(owner); let stopped = false;
    const stopping = host.stop().then(() => { stopped = true; });
    let stoppedAgain = false; const stoppingAgain = host.stop().then(() => { stoppedAgain = true; });
    await Bun.sleep(10); expect(stopped).toBe(false); expect(stoppedAgain).toBe(false);
    resolve({ skills: [], plugins: [], mcp: [] }); await reading; await stopping; await stoppingAgain; expect(stopped).toBe(true); expect(stoppedAgain).toBe(true);
  } finally { host.close(); control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("instance catalog stop joins the real base-resource read and fences later reads", async () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-instance-drain-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  let release!:(value:{skills:never[];plugins:never[];mcp:never[]})=>void,entered!:()=>void;
  const pending=new Promise<{skills:never[];plugins:never[];mcp:never[]}>(resolve=>{release=resolve;}),begun=new Promise<void>(resolve=>{entered=resolve;});
  const agents={list:()=>[{ownerAccountId:owner,agentId:"agent",revision:1,kind:"local"}]};
  const resources={catalog:async()=>{entered();return pending;}};
  const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},agents,resources as never);
  try{
    installBuiltinFixture(control,owner,"dws");const claim=control.claimProvider(owner,"dws","auth"),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:"subject",organizationId:"org",displayName:"Owner"},[{id:"dws",ready:true,reason:null}]);control.releaseClaim(claim);
    const instance=await host.instanceHttp.create(owner,{name:"A",agentId:"agent",defaultAliases:["a"]});
    const reading=host.instanceHttp.catalog(owner,instance.id);await begun;
    let stopped=false;const stopping=host.stop().then(()=>{stopped=true;});
    await Promise.resolve();expect(stopped).toBe(false);
    await expect(host.instanceHttp.catalog(owner,instance.id)).rejects.toThrow();
    release({skills:[],plugins:[],mcp:[]});
    await expect(reading).rejects.toThrow();await stopping;expect(stopped).toBe(true);
  }finally{await host.stop();host.close();removeBuiltinFixture(path);control.close();rmSync(path,{recursive:true,force:true});}
});

test("production TwinHost forwards its optional knowledge reader to the instance host", async () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-reader-injection-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const agents={list:()=>[{ownerAccountId:owner,agentId:"agent",revision:1,kind:"local"}]};const resources={prepare:async()=>({scope:{skills:{items:[],maxLevel:"read"},plugins:[],mcp:[],confirmations:[]},proof:"proof",preview:[]}),current:()=>true,issue:()=>null,catalog:async()=>({skills:[],plugins:[],mcp:[]})};
  const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},agents,resources as never);
  try{
    installBuiltinFixture(control,owner,"dws");const claim=control.claimProvider(owner,"dws","auth"),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:"subject",organizationId:"org",displayName:"Owner"},[{id:"dws",ready:true,reason:null}]);control.releaseClaim(claim);
    (host as any).knowledgeContext=async()=>({agentRevision:1,agentRefs:["kb_a"],catalog:{status:"ready",kbs:[{ref:"kb_b",source:"self",sourceId:"self",label:"B",kbId:"kb_b",name:"B",queryable:true,docs:1}],sourceVersions:{self:"v1"}}});
    const instance=await host.instanceHttp.create(owner,{name:"A",agentId:"agent",defaultAliases:["a"]});const saved=await host.instanceHttp.saveConfig(owner,instance.id,{expectedRevision:1,knowledge:{mode:"custom",kbRefs:["kb_b"]}});expect(saved).toMatchObject({revision:2,knowledge:{mode:"custom",kbRefs:["kb_b"]}});
  }finally{await host.stop();host.close();removeBuiltinFixture(path);control.close();rmSync(path,{recursive:true,force:true});}
});

test("legacy knowledge-only instance and group enabling reject Agent evidence changed during deferred drain", async () => {
  for(const target of ["instance","group"] as const)for(const scenario of ["revision","defaults","source"] as const){
    const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-legacy-enable-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
    const kb=(ref:string)=>({ref,source:"self" as const,sourceId:"self",label:ref,kbId:ref,name:ref,queryable:true,docs:1});const value={agentRevision:1,agentRefs:["kb_a"],catalog:{status:"ready" as const,kbs:[kb("kb_a")],sourceVersions:{self:"v1"}}};
    const agent={ownerAccountId:owner,agentId:"agent",revision:1,kind:"local"};const agents={list:()=>[agent],knowledge:()=>[...value.agentRefs]};const resources={prepare:async()=>({scope:{skills:{items:[],maxLevel:"read" as const},plugins:[],mcp:[],confirmations:[]},proof:"proof",preview:[]}),current:()=>true,issue:()=>null};
    const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},agents,resources as never);let release!:()=>void,entered!:()=>void,defer=false,knowledgeReads=0;const gate=new Promise<void>(resolve=>{release=resolve;}),begun=new Promise<void>(resolve=>{entered=resolve;});
    try{
      installBuiltinFixture(control,owner,"dws");const claim=control.claimProvider(owner,"dws","auth"),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:"subject",organizationId:"org",displayName:"Owner"},[{id:"dws",ready:true,reason:null}]);control.releaseClaim(claim);(host as any).knowledgeContext=async()=>{knowledgeReads++;return structuredClone(value);};
      const config=await host.saveConfig(owner,{agentId:"agent",enabled:false,expectedRevision:0}),store=control.digitalTwins(),current=store.getConfig(owner)!;const [candidateGroup]=store.saveCandidates(current.identity,[{conversationId:"room",name:"Room"}],1);store.selectGroups(current.identity,[candidateGroup!.id],2);const group=store.listGroups(owner)[0]!;
      const plan=await host.sharePlan(owner,group.id,{expectedRevision:group.revision,skills:[],plugins:[],mcp:[],knowledge:{items:["kb_a"],mode:"subset"}});const confirmed=await host.confirmShare(owner,group.id,{expectedRevision:group.revision,token:plan.token});
      if(target==="instance")await host.updateGroup(owner,group.id,{expectedRevision:confirmed.revision,enabled:true});
      const original=host.drainOwner.bind(host);host.drainOwner=async(...args)=>{if(defer){entered();await gate;}return original(...args);};defer=true;
      const readsBefore=knowledgeReads;const enabling=target==="instance"?host.saveConfig(owner,{agentId:"agent",enabled:true,expectedRevision:config.revision}):host.updateGroup(owner,group.id,{expectedRevision:confirmed.revision,enabled:true});
      await begun;if(scenario==="revision"){agent.revision++;value.agentRevision++;}else if(scenario==="defaults"){value.agentRefs=["kb_b"];value.catalog.kbs=[kb("kb_b")];}else value.catalog.sourceVersions.self="v2";release();await expect(enabling).rejects.toThrow();
      expect(knowledgeReads).toBeGreaterThan(readsBefore);expect(store.getConfig(owner)!.enabled).toBe(false);expect(store.listGroups(owner)[0]!.enabled).toBe(target==="instance");
    }finally{release();await host.stop();host.close();removeBuiltinFixture(path);control.close();rmSync(path,{recursive:true,force:true});}
  }
});

test("legacy empty subset stays empty when Agent defaults later appear without a reader", async () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-legacy-empty-subset-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});let refs:readonly string[]|null=null;
  const agents={list:()=>[{ownerAccountId:owner,agentId:"agent",revision:1,kind:"local"}],knowledge:()=>refs};const resources={prepare:async()=>({scope:{skills:{items:[],maxLevel:"read" as const},plugins:[],mcp:[],confirmations:[]},proof:"proof",preview:[]}),current:()=>true,issue:()=>null};const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},agents,resources as never);
  try{
    installBuiltinFixture(control,owner,"dws");const claim=control.claimProvider(owner,"dws","auth"),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:"subject",organizationId:"org",displayName:"Owner"},[{id:"dws",ready:true,reason:null}]);control.releaseClaim(claim);
    const config=await host.saveConfig(owner,{agentId:"agent",enabled:false,expectedRevision:0}),store=control.digitalTwins(),current=store.getConfig(owner)!;const [candidateGroup]=store.saveCandidates(current.identity,[{conversationId:"room",name:"Room"}],1);store.selectGroups(current.identity,[candidateGroup!.id],2);const group=store.listGroups(owner)[0]!;
    await expect(host.sharePlan(owner,group.id,{expectedRevision:group.revision,skills:[],plugins:[],mcp:[],knowledge:{items:["kb_a"],mode:"subset"}})).rejects.toThrow();await expect(host.sharePlan(owner,group.id,{expectedRevision:group.revision,skills:[],plugins:[],mcp:[],knowledge:{items:[],mode:"follow_twin"}})).rejects.toThrow();
    const plan=await host.sharePlan(owner,group.id,{expectedRevision:group.revision,skills:[],plugins:[],mcp:[],knowledge:{items:[],mode:"subset"}}),confirmed=await host.confirmShare(owner,group.id,{expectedRevision:group.revision,token:plan.token});expect(confirmed.share.knowledge).toEqual({items:[],mode:"subset"});
    refs=["kb_a"];const enabledGroup=await host.updateGroup(owner,group.id,{expectedRevision:confirmed.revision,enabled:true});expect(enabledGroup.share.knowledge).toEqual({items:[],mode:"subset"});expect((await host.saveConfig(owner,{agentId:"agent",enabled:true,expectedRevision:config.revision})).enabled).toBe(true);expect(store.listGroups(owner)[0]!.shareScope.knowledge).toEqual({items:[],mode:"subset"});
  }finally{await host.stop();host.close();removeBuiltinFixture(path);control.close();rmSync(path,{recursive:true,force:true});}
});

test("real TwinHost instance catalog keeps base resources available when Agent knowledge fails",async()=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-catalog-isolation-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  let knowledgeThrows=true;const agents={list:()=>[{ownerAccountId:owner,agentId:"agent",revision:1,kind:"local"}],knowledge:()=>{if(knowledgeThrows)throw Error("knowledge read failed");return null;}};const resources={catalog:async()=>({skills:[{name:"skill",level:"read" as const}],plugins:[{id:"dws",name:"DWS"}],mcp:[]}),issue:()=>null};const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},agents,resources as never,[{id:"platform",name:"Platform"}]);
  try{
    installBuiltinFixture(control,owner,"dws");const claim=control.claimProvider(owner,"dws","auth"),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:"subject",organizationId:"org",displayName:"Owner"},[{id:"dws",ready:true,reason:null}]);control.releaseClaim(claim);
    await host.saveConfig(owner,{agentId:"agent",enabled:false,expectedRevision:0});const instance=await host.instanceHttp.create(owner,{name:"A",agentId:"agent",defaultAliases:["a"]}),catalog=await host.instanceHttp.catalog(owner,instance.id);
    expect(catalog).toMatchObject({skills:[{name:"skill",level:"read"}],plugins:[{id:"dws",name:"DWS"}],platformKnowledge:[{id:"platform",name:"Platform"}],knowledge:{agentRevision:1,agentRefs:null,selectedRefs:null,catalog:{status:"unavailable"}}});
    await expect(host.catalog(owner)).rejects.toThrow("knowledge read failed");knowledgeThrows=false;await expect(host.catalog(owner)).rejects.toThrow();
  }finally{await host.stop();host.close();removeBuiltinFixture(path);control.close();rmSync(path,{recursive:true,force:true});}
});

test("legacy enabling rechecks the enabled group set after a knowledge group appears during drain",async()=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-legacy-group-race-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
  const kb=(ref:string)=>({ref,source:"self" as const,sourceId:"self",label:ref,kbId:ref,name:ref,queryable:true,docs:1}),value={agentRevision:1,agentRefs:["kb_a"],catalog:{status:"ready" as const,kbs:[kb("kb_a")],sourceVersions:{self:"v1"}}};
  const agents={list:()=>[{ownerAccountId:owner,agentId:"agent",revision:1,kind:"local"}],knowledge:()=>[...value.agentRefs]};const resources={prepare:async()=>({scope:{skills:{items:[],maxLevel:"read" as const},plugins:[],mcp:[],confirmations:[]},proof:"proof",preview:[]}),current:()=>true,issue:()=>null};const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},agents,resources as never);let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),begun=new Promise<void>(resolve=>{entered=resolve;});
  try{
    installBuiltinFixture(control,owner,"dws");const claim=control.claimProvider(owner,"dws","auth"),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:"subject",organizationId:"org",displayName:"Owner"},[{id:"dws",ready:true,reason:null}]);control.releaseClaim(claim);(host as any).knowledgeContext=async()=>structuredClone(value);
    const config=await host.saveConfig(owner,{agentId:"agent",enabled:false,expectedRevision:0}),store=control.digitalTwins(),current=store.getConfig(owner)!,candidates=store.saveCandidates(current.identity,[{conversationId:"room-a",name:"A"},{conversationId:"room-b",name:"B"}],1),groups=store.selectGroups(current.identity,candidates.map(item=>item.id),2),ga=groups.find(group=>group.name==="A")!,gb=groups.find(group=>group.name==="B")!;
    await host.updateGroup(owner,ga.id,{expectedRevision:ga.revision,enabled:true});const plan=await host.sharePlan(owner,gb.id,{expectedRevision:gb.revision,skills:[],plugins:[],mcp:[],knowledge:{items:["kb_a"],mode:"subset"}}),knowledgeB=await host.confirmShare(owner,gb.id,{expectedRevision:gb.revision,token:plan.token});
    const original=host.drainOwner.bind(host);host.drainOwner=async(...args)=>{entered();await gate;return original(...args);};const enabling=host.saveConfig(owner,{agentId:"agent",enabled:true,expectedRevision:config.revision});await begun;
    store.updateGroup(owner,gb.id,{enabled:true},knowledgeB.revision);value.agentRefs=["kb_b"];value.catalog.kbs=[kb("kb_b")];release();await expect(enabling).rejects.toThrow();
    expect(store.getConfig(owner)!.enabled).toBe(false);expect(store.listGroups(owner).find(group=>group.id===gb.id)!.enabled).toBe(true);
  }finally{release();await host.stop();host.close();removeBuiltinFixture(path);control.close();rmSync(path,{recursive:true,force:true});}
});
