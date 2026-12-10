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
test("DWS local token evidence verifies both active and renewable native orgs without a network contact call",async()=>{
  const now=Date.now(),later=new Date(now+3600_000).toISOString(),earlier=new Date(now-3600_000).toISOString();
  const rows=[a,b].map((p,i)=>({profile:p.corpId+":"+p.userId,corpId:p.corpId,userId:p.userId,corpName:p.organizationName,userName:p.userName,
    status:i?"expired":"active",expiresAt:i?earlier:later,refreshExpAt:later,isCurrent:i===0}));
  const seen:string[]=[];
  const invoke=async(argv:readonly string[])=>{
    seen.push(argv.join(" "));
    if(argv[0]!=="profile")throw Error("invalidParameter.authCode.notFound");
    return JSON.stringify({success:true,currentProfile:"wrong-current:wrong-user",profiles:rows});
  };
  expect(await discoverNativeDwsProfiles(invoke)).toEqual({verified:[a,b],unverified:[]});
  expect(seen).toEqual(["profile list --format json"]);
  await expect(discoverNativeDwsProfiles(async()=>JSON.stringify({success:true,profiles:[rows[0],rows[0]]}))).rejects.toThrow();
});
test("expired rows only get local renewal authority for a known past access expiry and a future refresh expiry",async()=>{
  const past=new Date(Date.now()-3600_000).toISOString(),future=new Date(Date.now()+3600_000).toISOString();
  for(const [expiresAt,refreshExpAt] of [[future,future],[undefined,future],["n/a",future],[past,past],[past,undefined],[past,"n/a"]]){
    const row={profile:"C:u",corpId:"C",userId:"u",corpName:"测试公司",status:"expired",expiresAt,refreshExpAt};
    const calls:string[]=[];
    const result=await discoverNativeDwsProfiles(async argv=>{
      calls.push(argv.join(" "));
      return JSON.stringify(argv[0]==="profile"?{success:true,profiles:[row]}:{success:true,authenticated:false});
    });
    expect(calls).toEqual(["profile list --format json","auth status --profile C:u --format json"]);
    expect(result).toEqual({verified:[],unverified:[{corpId:"C",userId:"u",organizationName:"测试公司",reason:"session_expired"}]});
  }
});
test.each(["1.0.52.1","1.0.52.2","1.0.57"])("legacy DWS %s attests a unique org by corpId, without trusting ambiguous or mismatched users",async(version)=>{
  const profiles=[a,b,{...b,userId:"otherUser"}].map(p=>({corpId:p.corpId,userId:p.userId,corpName:p.organizationName,status:"active"}));
  for(const user_id of [a.userId,"wrongUser"]){
    const calls:string[]=[];
    const result=await discoverNativeDwsProfiles(async argv=>{
      if(argv[0]==="profile")return JSON.stringify({success:true,profiles});
      calls.push(argv[3]!);
      return JSON.stringify({success:true,authenticated:true,corp_id:a.corpId,user_id,token_valid:true});
    },version);
    expect(calls).toEqual([a.corpId]);
    expect(result.verified.map(p=>p.corpId)).toEqual(user_id===a.userId?[a.corpId]:[]);
    expect(result.unverified.map(p=>[p.corpId,p.reason])).toEqual(user_id===a.userId
      ? [[b.corpId,"identity_mismatch"],[b.corpId,"identity_mismatch"]]
      : [[a.corpId,"identity_mismatch"],[b.corpId,"identity_mismatch"],[b.corpId,"identity_mismatch"]]);
  }
});
test.each(["1.0.58","1.0.62","1.0.100"])("modern DWS %s attests separate users in the same organization",async(version)=>{
  const profiles=[a,{...a,userId:"second"}];
  const result=await discoverNativeDwsProfiles(async argv=>{
    if(argv[0]==="profile") return JSON.stringify({success:true,profiles});
    const [corp_id,user_id]=argv[3]!.split(":");
    return JSON.stringify({success:true,authenticated:true,corp_id,user_id});
  },version);
  expect(result.verified.map(p=>p.userId)).toEqual([a.userId,"second"]);
});
test("older profile rows use exact auth status; incomplete, revoked, malformed, timed-out and mismatched sessions stay visible without authority",async()=>{
  const ids=["good","cross","revoked","missing","out","badJson","late","net","unknown","contradict","fake","refresh"];
  const rows=ids.map(userId=>({corpId:"corp",corpName:"公司"+userId,userId,
    ...(userId==="revoked"?{profile:"corp:"+userId,status:"revoked"}:userId==="contradict"?{profile:"other:contradict"}:{})}));
  const seen:string[]=[];
  const actual=await discoverNativeDwsProfiles(async(argv,signal)=>{
    expect(signal).toBeInstanceOf(AbortSignal);seen.push(argv.join(" "));
    if(argv[0]==="profile")return JSON.stringify({success:true,profiles:rows});
    expect(argv.slice(0,3)).toEqual(["auth","status","--profile"]);
    const [corp_id,user_id]=argv[3]!.split(":");
    const good={success:true,authenticated:true,corp_id,user_id,token_valid:true};
    switch(user_id){
      case "good":return JSON.stringify(good);
      case "cross":return JSON.stringify({...good,corp_id:"other"});
      case "missing":return JSON.stringify({...good,user_id:undefined});
      case "out":return JSON.stringify({success:true,authenticated:false});
      case "fake":return JSON.stringify({...good,token_valid:false,refresh_token_valid:false});
      case "refresh":return JSON.stringify({...good,token_valid:false,refresh_token_valid:true});
      case "badJson":return "garbage";
      case "late":throw Error("native_dws_discovery_timeout");
      case "net":throw Error("native_dws_discovery_network");
      default:throw Error("PRIVATE");
    }
  });
  expect(actual.verified.map(p=>p.userId)).toEqual(["good","refresh"]);
  expect(actual.unverified.map(p=>[p.userId,p.reason])).toEqual([["cross","identity_mismatch"],["revoked","session_expired"],["missing","unexpected_response"],["out","session_expired"],["badJson","unexpected_response"],["late","timeout"],["net","network"],["unknown","unknown"],["contradict","identity_mismatch"],["fake","session_expired"]]);
  for(const p of actual.unverified)expect(p.organizationName).toBe("公司"+p.userId);
  expect(seen.some(c=>c.includes("get-self")||c.includes("corp:revoked")||c.includes("corp:contradict"))).toBe(false);
  expect(JSON.stringify(actual)).not.toContain("PRIVATE");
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
    inventory={verified:[b],unverified:[{...a,reason:"session_expired"}]};await control.refreshNativeDwsProfiles(owner);
    expect(control.nativeDwsCatalogIncomplete(owner)).toBe(true);
    expect(control.nativeDwsUnavailableOrganizations(owner)).toEqual([{label:a.organizationName,reason:"session_expired"}]);
    expect(control.nativeDwsUnavailableOrganizations(peer)).toEqual([]);
    control.nativeDwsUnavailableOrganizations(owner)[0]!.label="changed";
    expect(control.nativeDwsUnavailableOrganizations(owner)[0]!.label).toBe(a.organizationName);
    expect(dwsConnections(control,owner)).toEqual([rb]);
    expect(twinIdentityCurrent(db,owner,ra.identity)).toBe(false);expect(twinIdentityCurrent(db,owner,rb.identity)).toBe(true);
    expect(()=>control.nativeDwsProfile(owner,"dws",g,true)).toThrow();expect(control.nativeDwsProfile(owner,"dws",g)).toBeNull();
    inventory={verified:[a,b],unverified:[]};await control.refreshNativeDwsProfiles(owner);expect(dwsConnections(control,owner)).toEqual(rows);
    inventory={verified:[a],unverified:[]};await control.refreshNativeDwsProfiles(owner);
    expect(control.nativeDwsCatalogIncomplete(owner)).toBe(false);expect(control.nativeDwsUnavailableOrganizations(owner)).toEqual([]);expect(dwsConnections(control,owner)).toEqual([ra]);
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
