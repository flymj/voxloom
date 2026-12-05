import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { dwsConnections, newDwsSlot } from "../src/accounts/personal-tools/dws-connections.ts";
import { TwinHost } from "../src/accounts/personal-tools/digital-twin/composition.ts";
import { ManagedTwinDwsPort } from "../src/accounts/personal-tools/digital-twin/managed-port.ts";
import type { TwinTransportRecord } from "../src/accounts/personal-tools/digital-twin/dws-port.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

test.each(["dws","extra"])("two verified DingTalk identities observe the same provider conversation independently when %s is fenced", async which => {
  const owner = randomUUID(), extra = newDwsSlot(), root = realpathSync(mkdtempSync(join(tmpdir(), "twin-profiles-")));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const db = new Database(join(root, "control/personal-tools.sqlite"));
  const host = new TwinHost(control, { twinAdmissionPort: () => ({
    admit: async () => { throw Error("Observers must never run this"); }, result: async () => ({ status: "cancelled", text: null }), cancel: async () => {},
  }) }, { list: () => [{ ownerAccountId: owner, agentId: "agent", kind: "local", revision: 1 }] });
  const original = ManagedTwinDwsPort.prototype.listen, history = ManagedTwinDwsPort.prototype.historyBatch;
  const listeners = new Map<string, number>(), stops = new Set<string>(), emit = new Map<string, (id: string) => void>();
  try {
    installBuiltinFixture(control, owner, "dws");
    for (const [slot, subject] of [["dws","work"], [extra,"other"]] as const) {
      const auth = control.claimProvider(owner, slot, "auth"), attempt = randomUUID(), candidate = control.beginCandidate(auth, attempt);
      control.activateCandidate(auth, attempt, candidate.generation, { subjectId: subject, organizationId: "org", displayName: subject }, [{id:"dws",ready:true,reason:null}]);
      control.releaseClaim(auth);
    }
    const connections = dwsConnections(control, owner); expect(connections).toHaveLength(2);
    const instances = control.twinInstances(()=>true);
    const other = connections.find(c=>c.profileId===extra)!.identity, work = connections.find(c=>c.profileId==="dws")!.identity;
    let otherTwin="";
    for (const { identity } of connections) {
      const twin = instances.create(owner, { name: identity.subjectId, agentId: "agent", identity, defaultAliases: [] });
      if(identity.subjectId==="other")otherTwin=twin.id;
      const [candidate] = instances.saveCandidates(owner, twin.id, [{ name: "同名群", conversationId: "same-chat" }], Date.now());
      const [g] = instances.selectGroups(owner, twin.id,[candidate!.id], Date.now());
      instances.updateGroupRouting(owner, twin.id, g!.id, g!.revision, {enabled: true, aliasOverride:[],defaultReceiver:false});
      instances.update(owner, twin.id, twin.revision, { enabled:true });
    }
    let verified!:()=>void; const verifyOther = new Promise<void>(resolve=>{verified=resolve;});
    const reads:string[]=[];let attempts=0;
    (host as any).managed.resolveSelf = async (id: { subjectId: string },_signal:AbortSignal,unavailable:(reason:string)=>void) => {
      if(id.subjectId==="other" && attempts++===0){await verifyOther;unavailable("twin_probe_claim_busy");return null;}
      return id.subjectId;
    };
    ManagedTwinDwsPort.prototype.historyBatch = async function (batch) {
      reads.push(batch.identity.subjectId);
      expect(batch.members.every(w=>w.identity.subjectId===batch.identity.subjectId)).toBe(true);
      return {self:batch.identity.subjectId,records:[],messageIds:[],complete:true};
    };
    ManagedTwinDwsPort.prototype.listen = async function*(identity, groups, signal) {
      expect(groups).toEqual(["same-chat"]);
      const sub = identity.subjectId;
      listeners.set(sub, (listeners.get(sub) ?? 0) + 1);
      let wake!:()=>void; const pending: TwinTransportRecord[]=[];
      emit.set(sub,id=>{pending.push({type:"message", conversationId:"same-chat", messageId:id, senderId:"colleague",text:sub+" sees "+id});wake?.();});
      try {
        yield {type:"ready"};
        while(!signal.aborted) {
          if (pending.length) {yield pending.shift()!;continue;}
          await new Promise<void>(resolve=>{wake=resolve;signal.addEventListener("abort",resolve as ()=>void,{once:true});});
        }
      } finally { stops.add(sub);emit.delete(sub); }
    };
    const starting=host.start();
    const wait = async(fn:()=>boolean)=>{for(let i=0;i<100&&!fn();i++)await Bun.sleep(5);expect(fn()).toBe(true);};
    try {
      await wait(()=>emit.has("work"));
      expect(emit.has("other")).toBe(false);
      expect(await host.accountTransportStatus(owner,other)).toMatchObject({state:"connecting"});
      expect(await host.accountTransportStatus(owner,work)).toMatchObject({state:"ready"});
    } finally { verified(); }
    await starting;
    expect(await host.accountTransportStatus(owner,other)).toMatchObject({state:"degraded",reason:"twin_dws_busy"});
    expect(await host.accountTransportStatus(owner,work)).toMatchObject({state:"ready"});
    await host.instanceChanged(owner,otherTwin);
    await wait(()=>emit.size===2 && reads.length>=2);
    expect([...reads].sort()).toEqual(["other","work"]);
    const context = () => db.query<{who:string; message:string},[]>("SELECT json_extract(identity_json,'$.subjectId') who,json_extract(message_json,'$.text') message FROM twin_instance_context ORDER BY message").all();
    emit.get("work")!("same-msg");emit.get("other")!("same-msg");await wait(()=>context().length===2);
    expect(context()).toEqual([{who:"other",message:"other sees same-msg"},{who:"work",message:"work sees same-msg"}]);
    const off=which==="dws"?work:other, keep=which==="dws"?other:work;
    const release=await host.beginAccountChange(owner,which==="dws"?"dws":extra,"revoke");
    expect(await host.accountTransportStatus(owner,off)).toMatchObject({state:"held",reason:"twin_dws_busy"});
    release();
    expect(await host.accountTransportStatus(owner,off)).toMatchObject({state:"stopped"});
    expect(stops).toEqual(new Set([off.subjectId]));expect([...emit.keys()]).toEqual([keep.subjectId]);
    emit.get(keep.subjectId)!("after-stop");await wait(()=>context().length===3);
    // Retention is an owner-level duty even with the default listener gone.
    const target=JSON.stringify(off);
    expect(db.query("UPDATE twin_route_receipts SET state='pending_mention',expires_at=? WHERE identity_json=? AND message_id='same-msg'").run(Date.now()-1,target).changes).toBe(1);
    const realNow=Date.now, later=realNow()+61_000;
    try {Date.now=()=>later;await (host as any).tick();}finally{Date.now=realNow;}
    expect(db.query("SELECT state,body FROM twin_route_receipts WHERE identity_json=? AND message_id='same-msg'").get(target)).toEqual({state:"expired",body:null});
    expect(listeners).toEqual(new Map([["work",1],["other",1]]));
    expect(db.query("SELECT * FROM twin_instance_triggers").all()).toHaveLength(0);
    expect(db.query("SELECT * FROM twin_drafts").all()).toHaveLength(0);
  } finally {
    await host.stop();host.close();ManagedTwinDwsPort.prototype.listen=original;ManagedTwinDwsPort.prototype.historyBatch=history;
    db.close();control.close();removeBuiltinFixture(root);rmSync(root,{recursive:true,force:true});
  }
});
