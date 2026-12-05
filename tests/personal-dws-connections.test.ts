import { test,expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync,realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { dwsConnections,dwsSlotForIdentity,newDwsSlot,isDwsSlot,resolveDwsSlot,dwsConnectionLabel } from "../src/accounts/personal-tools/dws-connections.ts";
import { installAccountTestPlugin,removeAccountTestRoot } from "./helpers/plugin-account.ts";

test("same owner reserves, uses, pauses and fences two managed DingTalk connections independently",()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"dws-slots-"))), owner=randomUUID(), slot=newDwsSlot();
  const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});
  const db=new Database(join(root,"control/personal-tools.sqlite"));
  try {
    installAccountTestPlugin(store,owner,"dws");
    const begin=(p:string)=>{const claim=store.claimProvider(owner,p,"auth");const generation=store.beginCandidate(claim,"login").generation;return {p,claim,generation};};
    const publish=(a:ReturnType<typeof begin>,org:string)=>{
      store.activateCandidate(a.claim,"login",a.generation,{organizationId:org,subjectId:"same-user",displayName:"林",organizationName:"企业"+org},[{id:"dws",ready:true,reason:null}]);
      store.releaseClaim(a.claim);
      return {ownerAccountId:owner,organizationId:org,subjectId:"same-user",generation:a.generation};
    };
    const a=begin("dws"),b=begin(slot);
    expect(b.generation).toBeGreaterThan(a.generation);
    const ib=publish(b,"B"),ia=publish(a,"A");
    expect(dwsSlotForIdentity(store,ib)).toBe(slot);
    expect(dwsConnections(store,owner).map(row=>row.label)).toEqual(["企业A","企业B"]);
    expect(dwsConnections(store,owner).map(row=>row.aliases)).toEqual([["企业A"],["企业B"]]);
    expect(dwsConnections(store,randomUUID())).toEqual([]);
    expect(()=>dwsSlotForIdentity(store,{...ia,generation:ib.generation})).toThrow();
    expect(()=>dwsSlotForIdentity(store,{...ib,ownerAccountId:randomUUID()})).toThrow();
    for (const [n,id] of [ia,ib].entries()) {
      const twin=store.twinInstances().create(owner,{name:"值守"+n,agentId:"helper",identity:id,defaultAliases:[]});
      db.query("UPDATE twin_instances SET enabled=1 WHERE id=?").run(twin.id);
      db.query("INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES(?,?,?,?,?,?,'same-room','Room',1,'approval','{}',1,?)")
        .run(randomUUID(),owner,JSON.stringify(id),id.organizationId,id.subjectId,id.generation,twin.id);
    }
    const x=store.claimTwinStream(owner,ia.generation),y=store.claimTwinStream(owner,ib.generation);
    expect(store.providerOfClaim(x.mention)).toBe("dws");expect(store.providerOfClaim(y.mention)).toBe(slot);
    expect(store.claimPluginResources(y.mention)?.selection.ref.pluginId).toBe("dws");
    expect(store.twinStreamProviders(owner)).toEqual(["dws",slot]);store.releaseTwinStream(x);
    expect(store.hasTwinStreamOwner(owner,slot)).toBe(true);
    expect(()=>store.assertTwinStreamLaunch(y.mention,owner,ia.generation,{organizationId:"A",subjectId:"same-user",displayName:"林"},["event","consume","user_im_message_receive_at","--flatten"])).toThrow();
    store.assertTwinStreamLaunch(y.mention,owner,ib.generation,{organizationId:"B",subjectId:"same-user",displayName:"林"},["event","consume","user_im_message_receive_at","--flatten"]);
    store.releaseTwinStream(y);
    const duplicate=begin(newDwsSlot());
    expect(()=>publish(duplicate,"B")).toThrow();store.cancelCandidate(duplicate.claim,"login",duplicate.generation);store.releaseClaim(duplicate.claim);
    const revoked=store.beginRevoke(owner,slot);store.finishRevoke(owner,slot,revoked.generation);
    expect(()=>dwsSlotForIdentity(store,ib)).toThrow();
    expect(dwsSlotForIdentity(store,ia)).toBe("dws");
  } finally {db.close();store.close();removeAccountTestRoot(root);}
});

test("DWS profile syntax, labels and exact principal selection fail closed",()=>{
  const slot=newDwsSlot();expect(isDwsSlot(slot)).toBe(true);expect(isDwsSlot("dws-neighbor")).toBe(false);
  expect(dwsConnectionLabel(undefined)).toBe("组织名待确认");
  expect(dwsConnectionLabel("平头哥半导体")).toBe("平头哥半导体");
  const long=dwsConnectionLabel("😀".repeat(129));expect(long.length).toBeLessThanOrEqual(256);expect(long.isWellFormed()).toBe(true);
  const identity={ownerAccountId:"owner",organizationId:"tenant",subjectId:"user",generation:1}, row={provider:slot,state:"connected",generation:1,identity};
  expect(resolveDwsSlot([{...row,provider:"dws",identity:{...identity,organizationId:"other"}},row],identity)).toBe(slot);
  expect(resolveDwsSlot([row,{...row,generation:2,provider:"dws"}],identity)).toBeNull();
});

test("new enrollment cannot overflow the bounded plugin catalog",()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"dws-catalog-bound-"))), owner=randomUUID();
  const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});
  const db=new Database(join(root,"control/personal-tools.sqlite"));
  try {
    installAccountTestPlugin(store,owner,"dws");
    const visible=new Set(store.plugins().versions().filter(v=>v.visible).map(v=>v.pkg.ref.pluginId));
    const add=db.prepare("INSERT INTO personal_plugin_installations VALUES(?,?,1,1,1,0,NULL,'{}')");
    db.transaction(()=>{for(let n=visible.size;n<256;n++)add.run(owner,"fixture-"+n);})();
    expect(()=>store.reserveAuthSession(owner,newDwsSlot(),10_000)).toThrow();
    expect(store.accounts(owner).some(a=>a.provider.startsWith("dws-"))).toBe(false);
    db.query("DELETE FROM personal_plugin_installations WHERE user_id=? AND plugin_id='fixture-255'").run(owner);
    expect(store.reserveAuthSession(owner,newDwsSlot(),10_000).session.provider.startsWith("dws-")).toBe(true);
  }finally {db.close();store.close();removeAccountTestRoot(root);}
});
