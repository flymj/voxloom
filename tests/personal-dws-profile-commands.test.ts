import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { newDwsSlot } from "../src/accounts/personal-tools/dws-connections.ts";
import { TwinMonitorRunner } from "../src/accounts/personal-tools/digital-twin/monitor-runner.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { createNativeCliHost } from "../src/accounts/personal-tools/native-cli-host.ts";
import { DelegatedActionBroker } from "../src/accounts/personal-tools/delegated-actions.ts";
import { OwnerMessageHost } from "../src/accounts/personal-tools/owner-message.ts";
import { createTwinSharedPluginLayer } from "../src/accounts/personal-tools/shared-plugin-layer.ts";
import { PluginCommandHost } from "../src/plugins/command-host.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { actEvaluator } from "./helpers/twin-monitor.ts";

const user = "11111111-1111-4111-8111-111111111111";
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dws-profile-test-")));
  const binary = join(root, "fixture-dws");
  // Local test program only. Records each invocation under the credential HOME that actually executed it.
  const script = '#!/bin/sh\nif [ "$1" = version ]; then printf "Version: v1.0.62\\nCommit: 70323e14\\n"; exit 0; fi\nprintf "%s\\n" "$@" >> "$HOME/invoked"\necho \'{"ok":true,"identity":"user","tool":"send_personal_message","sendReceipt":{"contractVersion":"im.message-send-receipt.v1","openTaskId":"one"}}\'\n';
  writeFileSync(binary, script, { mode: 0o700 });
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  bootstrapBuiltinPlugins(store, { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: createHash("sha256").update(script).digest("hex") });
  store.installations().setInstalled(user, "dws", { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
  const connect = (slot:string, org:string, subject:string) => {
    const claim = store.claimProvider(user, slot, "auth");
    const {generation} = store.beginCandidate(claim, "test-login");
    const principal = { subjectId: subject, organizationId: org, displayName: "same display name" };
    store.activateCandidate(claim, "test-login", generation, principal, [{ id: "dws", ready: true, reason: null }]);
    store.releaseClaim(claim);
    return { slot, principal, generation, identity: { ownerAccountId:user, organizationId:org, subjectId:subject, generation },
      dirs: createPersonalCredentialDirs(root).ensureGenerationDir(user,slot,generation) };
  };
  const a=connect("dws","org-a","a"), b=connect(newDwsSlot(),"org-b","b");
  return { root, store, a, b, env: { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: createHash("sha256").update(script).digest("hex") }, close(){store.close();removeAccountTestRoot(root);} };
}

test("managed DWS commands get their profile and private HOME from the same live claim", async () => {
  const f=fixture(), host=new PluginCommandHost(f.store);
  try {
    for (const [current, other] of [[f.a,f.b],[f.b,f.a]] as const) {
      const claim=f.store.claimProvider(user,current.slot,"health");
      try {
        const capture=f.store.claimPluginResources(claim)!;
        const request = { userId:user, pluginId:"dws", generation:current.generation, claim, selection:capture.selection, config:capture.config,
          identity:current.principal, purpose:"health" as const, signal:new AbortController().signal, deadline:Date.now()+10000, argv:["auth","status"] };
        const launch=await host.prepare(request);
        try {
          expect(launch.prepared.command).toContain(current.principal.organizationId+":"+current.principal.subjectId);
          expect(launch.prepared.environment.HOME).toBe(current.dirs.home);
        } finally {await launch.cleanup();}
        await expect(host.prepare({...request,identity:other.principal})).rejects.toThrow();
        await expect(host.prepare({...request,generation:other.generation})).rejects.toThrow();
        await expect(host.prepare({...request,pluginId:"a1"})).rejects.toThrow();
      } finally { f.store.releaseClaim(claim); }
    }
  } finally {await host.shutdown();f.close();}
});

test("a second-profile monitor sends one owner notification and executes its shared CLI on the same identity", async () => {
  const f=fixture(), host=new OwnerMessageHost(f.store), db=new Database(join(f.root,"control","personal-tools.sqlite"));
  try {
    const {identity}=f.b, instances=f.store.twinInstances(()=>true,()=>true);
    const created=instances.create(user,{name:"Monitor",agentId:"agent",identity,defaultAliases:["helper"]});
    const [candidate]=instances.saveCandidates(user,created.id,[{conversationId:"room",name:"Release"}],1000);
    const [selected]=instances.selectGroups(user,created.id,[candidate!.id],1001);
    const group=instances.updateGroupRouting(user,created.id,selected!.id,1,{enabled:true,hostExecutionAuthorized:true,instructions:"关注发布",monitorEnabled:true,monitorAction:"owner"});
    const instance=instances.update(user,created.id,1,{enabled:true});
    const receipts=f.store.twinReceipts(()=>1);
    const event={type:"message" as const,conversationId:"room",messageId:"event",senderId:"member",text:"生产发布事故"};
    const routed=receipts.ingest(identity,event,"self",Date.now());
    const runner=new TwinMonitorRunner(db,{evaluator:actEvaluator,maxConcurrentInbox:1,now:Date.now});
    runner.observe(identity,event,routed,"self");await runner.drain();await runner.stop();
    const claim=receipts.claimBatch(user,instance.id,Date.now()+3000)!;
    expect(claim.monitorAction).toBe("owner");
    const request=f.store.admitRequest(user,{agent:{ownerAccountId:user,agentId:instance.agentId,revision:1},
      input:"告知负责人",idempotencyKey:claim.token,policy:{revision:1,catalogRevision:1,actionIds:[]},
      source:{provider:"digital_twin",connectionScope:"twin:"+createHash("sha256").update(JSON.stringify([instance.id,identity])).digest("hex"),conversationId:"room",messageId:event.messageId}},
      undefined,{ allowEmptyPolicy:true, requester:{kind:"twin_member",organization_id:identity.organizationId,subject_id:event.senderId},
        digitalTwin:{version:2,twinId:instance.id,identity,configRevision:instance.revision,groupId:group.id,groupRevision:group.revision,replyMode:group.replyMode,agentId:instance.agentId,
          scopeFingerprint:group.shareScope.fingerprint,batchMessageIds:[event.messageId],triggerReason:"content_monitor",monitorAction:"owner",evaluationId:claim.evaluationId!},
        twinInstanceClaim:{token:claim.token,agentRevision:()=>1} });
    const runtimeClaim=f.store.reserveRuntimeStart(user,request.requestId,request.revision),connection={};
    f.store.startReservedRuntime(runtimeClaim,randomUUID);f.store.bindReservedRuntime(runtimeClaim,connection,{runtimeRunId:randomUUID(),executionRunId:randomUUID()});
    const input={userId:user,requestId:request.requestId,scope:{runtimeClaim,connection},args:{text:"B group summary",idempotency_key:"once"},signal:new AbortController().signal,deadlineAt:Date.now()+10000,authorize:()=>true};
    expect(host.available(user,request.requestId)).toBe(true);
    expect(await host.send(input)).toEqual({status:"accepted"});
    expect(await host.send(input)).toEqual({status:"accepted"});
    const argv=readFileSync(join(f.b.dirs.home,"invoked"),"utf8");
    expect(argv).toContain("--profile\norg-b:b\nchat\n+messages-send\n--user\nb\n");
    expect(argv.split("--idempotency-key")).toHaveLength(2);
    expect(existsSync(join(f.a.dirs.home,"invoked"))).toBe(false);
    const shareScope={...group.shareScope,plugins:[{pluginId:"dws",confirmedLevel:"high" as const},{pluginId:"a1",confirmedLevel:"read" as const}]};
    const layer=createTwinSharedPluginLayer({dwsSlot:f.b.slot,group:{id:group.id,shareScope},ownerAccountId:user,isLive:()=>true});
    expect(layer.check("dws","high")).toEqual({ok:true});
    expect(layer.check("a1","read")).toEqual({ok:true});
    const runtime=createDwsProviderRuntime({platformRoot:f.root,store:f.store,env:f.env});
    const native=createNativeCliHost({store:f.store,runtime});
    const broker=new DelegatedActionBroker({store:f.store,port:{} as never,runs:{register:()=>({admissionRef:"test"}),end(){}} as never});
    const scope=await broker.commandScope({sender:{requestId:request.requestId,agent:request.agent,source:request.source,correlationId:"test",requester:{kind:"twin_member"}},
      layer:{installationId:group.id,hostAccountId:user,sourceAccountId:user,plugins:new Set(["dws"])}});
    await expect(host.send({...input,scope:scope.runScope,args:{text:"wrong task",idempotency_key:"wrong"}})).rejects.toMatchObject({code:"self_unavailable"});
    expect(readFileSync(join(f.b.dirs.home,"invoked"),"utf8")).toBe(argv);
    expect(f.store.snapshots().get(scope.requestId)!.entries.find(e=>e.ref.pluginId==="dws")!.accountGeneration).toBe(f.b.generation);
    const call={userId:user,runScope:scope.runScope,cli:"dws",argv:["chat","thread","get"],runTag:"native-"+randomUUID(),signal:new AbortController().signal,deadlineAt:Date.now()+10000};
    try {
      expect((await native.execute(call)).status).toBe("completed");
      expect(readFileSync(join(f.b.dirs.home,"invoked"),"utf8")).toContain("--profile\norg-b:b\nchat\nthread\nget");
      expect(existsSync(join(f.a.dirs.home,"invoked"))).toBe(false);
      expect((await native.execute({...call,argv:["--profile","org-a:a","chat","thread","get"]})).status).toBe("failed");
      // An unbound profile no longer authorizes this task, even while A is still connected.
      const revoked=f.store.beginRevoke(user,f.b.slot);
      f.store.finishRevoke(user,f.b.slot,revoked.generation);
      expect(host.available(user,request.requestId)).toBe(false);
      await expect(host.send({...input,args:{text:"now stale",idempotency_key:"stale"}})).rejects.toMatchObject({code:"self_unavailable"});
      expect(existsSync(join(f.a.dirs.home,"invoked"))).toBe(false);
      expect((await native.execute(call)).status).toBe("failed");
      expect(existsSync(join(f.a.dirs.home,"invoked"))).toBe(false);
    } finally {broker.end(request.requestId);await runtime.shutdown();}
  } finally {await host.shutdown();host.close();db.close();f.close();}
});
