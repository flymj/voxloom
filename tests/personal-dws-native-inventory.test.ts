import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { discoverNativeDwsProfiles, type NativeDwsInventory } from "../src/accounts/personal-tools/native-dws-profiles.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { dwsConnections } from "../src/accounts/personal-tools/dws-connections.ts";
import { twinIdentityCurrent } from "../src/accounts/personal-tools/digital-twin/dws-authority.ts";
import { installAccountTestPlugin,removeAccountTestRoot } from "./helpers/plugin-account.ts";
const a={corpId:"corpA",userId:"sameUser",organizationName:"甲公司",userName:"甲"}, b={corpId:"corpB",userId:"sameUser",organizationName:"乙公司",userName:"乙"};
test("native directory checks each one-shot selector independently and never trusts current, a duplicate, or mismatched get-self",async()=>{
  const seen:string[]=[];
  const raw={success:true,profiles:[a,b].map(({corpId,userId,organizationName})=>({corpId,userId,corpName:organizationName}))};
  const info=await discoverNativeDwsProfiles(async(argv,signal)=>{
    expect(signal).toBeInstanceOf(AbortSignal);
    if(argv[0]==="profile")return JSON.stringify(raw);
    seen.push(argv.join(" "));
    return JSON.stringify({result:{corpId:a.corpId,userId:a.userId,name:"已核实"}});
  });
  expect(seen.sort()).toEqual(["--profile corpA:sameUser contact user get-self --format json","--profile corpB:sameUser contact user get-self --format json"]);
  expect(info).toEqual({verified:[{...a,userName:"已核实"}],unverified:[{corpId:b.corpId,userId:b.userId}]});
  await expect(discoverNativeDwsProfiles(async()=>JSON.stringify({...raw,profiles:[raw.profiles[0],raw.profiles[0]]}))).rejects.toThrow();
});
test("prelogged company A already managed, B native only: independent routing, partial refresh, revocation and restart",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"dws-native-org-"))),owner=randomUUID(),peer=randomUUID();
  const open=()=>PersonalControlStore.open(root,{isUserEnabled:()=>true});
  let control=open(),calls=0,broken=false,inventory:NativeDwsInventory={verified:[a,b],unverified:[]};
  const host={ownerAccountId:owner,listProfiles:async()=>{calls++;if(broken)throw Error("private error");return inventory;}};
  const db=new Database(join(root,"control/personal-tools.sqlite"));
  try {
    installAccountTestPlugin(control,owner,"dws");
    const claim=control.claimProvider(owner,"dws","auth"),g=control.beginCandidate(claim,"managed").generation;
    control.activateCandidate(claim,"managed",g,{subjectId:a.userId,organizationId:a.corpId,displayName:"托管账号"},[{id:"dws",ready:true,reason:null}]);
    control.releaseClaim(claim);
    const original=control.twinInstances(()=>true,()=>true).create(owner,{name:"早先暂停的员工",agentId:"agent",defaultAliases:["SLA"],identity:{ownerAccountId:owner,subjectId:a.userId,organizationId:a.corpId,generation:g}});
    control.setNativeDwsHost(host);
    await control.refreshNativeDwsProfiles(peer);expect(calls).toBe(0);
    await Promise.all([control.refreshNativeDwsProfiles(owner),control.refreshNativeDwsProfiles(owner)]);expect(calls).toBe(1);
    await control.refreshNativeDwsProfiles(owner,30_000);expect(calls).toBe(1);
    const rows=dwsConnections(control,owner),ra=rows.find(x=>x.identity.organizationId===a.corpId)!,rb=rows.find(x=>x.identity.organizationId===b.corpId)!;
    expect(rows.length).toBe(2);expect(ra.profileId).toBe("dws");expect(ra.identity.generation).toBe(g);expect(ra.label).toContain(a.organizationName);expect(rb.label).toContain(b.organizationName);
    expect(control.twinInstances().get(owner,original.id)?.identity).toEqual(ra.identity);
    expect(control.nativeDwsProfile(owner,"dws",g)).toBeNull();
    expect(control.nativeDwsProfile(owner,"dws",g,true)).toEqual({corpId:a.corpId,userId:a.userId,generation:g});
    expect(control.nativeDwsProfile(owner,rb.profileId,rb.identity.generation)?.corpId).toBe(b.corpId);
    expect(()=>control.nativeDwsProfile(peer,rb.profileId,rb.identity.generation,true)).toThrow();
    expect(()=>control.claimProvider(owner,rb.profileId,"auth")).toThrow();expect(()=>control.beginRevoke(owner,rb.profileId)).toThrow();
    inventory={verified:[b],unverified:[a]};await control.refreshNativeDwsProfiles(owner);
    expect(control.nativeDwsCatalogIncomplete(owner)).toBe(true);
    expect(dwsConnections(control,owner)).toEqual([rb]);
    expect(twinIdentityCurrent(db,owner,ra.identity)).toBe(false);expect(twinIdentityCurrent(db,owner,rb.identity)).toBe(true);
    expect(()=>control.nativeDwsProfile(owner,"dws",g,true)).toThrow();expect(control.nativeDwsProfile(owner,"dws",g)).toBeNull();
    inventory={verified:[a,b],unverified:[]};await control.refreshNativeDwsProfiles(owner);expect(dwsConnections(control,owner)).toEqual(rows);
    inventory={verified:[a],unverified:[]};await control.refreshNativeDwsProfiles(owner);
    expect(control.nativeDwsCatalogIncomplete(owner)).toBe(false);expect(dwsConnections(control,owner)).toEqual([ra]);
    expect(()=>control.nativeDwsProfile(owner,rb.profileId,rb.identity.generation)).toThrow();
    inventory={verified:[a,b],unverified:[]};await control.refreshNativeDwsProfiles(owner);
    const freshB=dwsConnections(control,owner).find(x=>x.profileId===rb.profileId)!;
    expect(freshB.identity.generation).toBeGreaterThan(rb.identity.generation);
    broken=true;await expect(control.refreshNativeDwsProfiles(owner)).rejects.toMatchObject({code:"twin_native_dws_profiles_unavailable"});
    expect(dwsConnections(control,owner)).toEqual([]);
    broken=false;await control.refreshNativeDwsProfiles(owner);
    control.close();control=open();expect(dwsConnections(control,owner)).toEqual([]);
    expect(()=>control.nativeDwsProfile(owner,freshB.profileId,freshB.identity.generation)).toThrow();
    control.setNativeDwsHost(host);expect(()=>control.nativeDwsProfile(owner,"dws",g,true)).toThrow();
    await control.refreshNativeDwsProfiles(owner);expect(dwsConnections(control,owner)).toEqual([ra,freshB]);
    // A retained managed binding may claim cleanup after uninstall. It cannot be repurposed
    // for a new native probe, including on a managed/native overlap.
    const grant=control.installations().get(owner,"dws");
    control.installations().setInstalled(owner,"dws",{installed:false,expectedRevision:grant.revision,idempotencyKey:randomUUID()});
    expect(()=>control.claimTwinProbe(owner,"dws",g)).toThrow();
    const maintenance=control.claimPluginMaintenance(owner,"dws");
    try {expect(()=>control.assertTwinProbeLaunch(maintenance,owner,g)).toThrow();}
    finally {control.releaseClaim(maintenance);}
  } finally {db.close();control.close();removeAccountTestRoot(root);}
});
