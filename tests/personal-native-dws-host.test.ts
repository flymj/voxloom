import {expect,test} from "bun:test";
import {createHash,randomUUID} from "node:crypto";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {attachNativeDwsHost,createNativeDwsHost} from "../src/accounts/personal-tools/native-dws-host.ts";
import {PersonalControlStore} from "../src/accounts/personal-tools/control-store.ts";
import {removeAccountTestRoot} from "./helpers/plugin-account.ts";
import {bootstrapBuiltinPlugins} from "../src/plugins/builtin-packages.ts";
import {PluginCommandHost} from "../src/plugins/command-host.ts";
import {groupSearchArgv} from "../src/accounts/personal-tools/digital-twin/group-search-page.ts";
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const owner="11111111-1111-4111-8111-111111111111";
function files(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),"dws-native-run-"))),home=join(root,"home"),path=join(root,"native"),managed=join(root,"managed");
 mkdirSync(home,{mode:0o700});
 const script='#!/bin/sh\nset -eu\n[ -z "${DWS_CONFIG_DIR:-}${VOXLOOM_FAKE_CREDENTIAL:-}" ] || exit 9\nprintf "%s\\n" "$*" >> "$HOME/calls"\nprintf "%s\\n" "$2"\n';
 writeFileSync(path,script,{mode:0o700});
 const other='#!/bin/sh\nexit 79\n';writeFileSync(managed,other,{mode:0o700});
 return {root,home,path,script,managed,other,options:{path,home,sha256:hash(script)}};
}
test("local DWS discovery only runs list and selector-bound status with a pinned CLI and replacement environment",async()=>{
 const f=files(),restore=process.env.VOXLOOM_FAKE_CREDENTIAL;
 try{
  process.env.VOXLOOM_FAKE_CREDENTIAL="test";
  const host=createNativeDwsHost(f.options);
  for(const argv of [["profile","use","B"],["auth","print-token"],["contact","user","get-self","--format","json"],
    ["auth","status","--profile","A:a,B:b","--format","json"],["auth","status","--profile","A:a","--format","json","--debug"],
    ["auth","status","--format","json"],["auth","status","--profile","A","--format","json"],
    ["--profile","A:a","contact","user","get-self","--format","json"]]){
    await expect(host.runDiscovery(argv)).rejects.toThrow("native_dws_command_unavailable");
  }
  expect(existsSync(join(f.home,"calls"))).toBe(false);
  expect((await host.runDiscovery(["profile","list","--format","json"])).trim()).toBe("list");
  expect((await host.runDiscovery(["auth","status","--profile","B:b","--format","json"])).trim()).toBe("status");
  expect(readFileSync(join(f.home,"calls"),"utf8")).toContain("auth status --profile B:b --format json");
  writeFileSync(f.path,f.script+"# changed");
  await expect(host.runDiscovery(["profile","list","--format","json"])).rejects.toThrow("native_dws_command_unavailable");
  expect(readFileSync(join(f.home,"calls"),"utf8").trim().split("\n")).toHaveLength(2);
 }finally{if(restore===undefined)delete process.env.VOXLOOM_FAKE_CREDENTIAL;else process.env.VOXLOOM_FAKE_CREDENTIAL=restore;rmSync(f.root,{recursive:true,force:true});}
});
test("two verified local DWS profiles run exact scoped claims using the native binary, and cannot arm after a binary change",async()=>{
 const f=files(),store=PersonalControlStore.open(f.root,{isUserEnabled:()=>true}),host=new PluginCommandHost(store,{verifyTwinContract:()=>true});
 try{
  bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:f.managed,VOXLOOM_DWS_SHA256:hash(f.other)});
  store.installations().setInstalled(owner,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
  const native=createNativeDwsHost(f.options);attachNativeDwsHost(store,native);
  expect(()=>attachNativeDwsHost(store,native)).toThrow();
  store.setNativeDwsHost({ownerAccountId:owner,listProfiles:async()=>[{corpId:"A",userId:"a"},{corpId:"B",userId:"b"}]});
  await store.refreshNativeDwsProfiles(owner);
  const rows=store.accounts(owner).filter(a=>a.identity);expect(rows).toHaveLength(2);
  const query="BTV 1.5 Qwen掉卡问题",argv=groupSearchArgv(query);
  for(const account of rows){
    const principal=account.identity!,generation=account.generation,identity={ownerAccountId:owner,organizationId:principal.organizationId!,subjectId:principal.subjectId,generation};
    const twin=store.twinInstances().create(owner,{name:"值守",agentId:"agent",identity,defaultAliases:[]});
    const claim=store.claimTwinSearch(owner,generation,query,twin.id),capture=store.claimPluginResources(claim)!;
    const request={userId:owner,pluginId:"dws",claim,generation,selection:capture.selection,config:capture.config,identity:principal,signal:new AbortController().signal,deadline:Date.now()+10000,purpose:"twin_search" as const,argv};
    try{
      await expect(host.prepare({...request,identity:rows.find(a=>a!==account)!.identity})).rejects.toThrow();
      await expect(host.prepare({...request,argv:[...argv,"--profile","A:a"]})).rejects.toThrow();
      const issued=await host.prepare(request);expect(()=>issued.prepared).toThrow("native_dws_private_launch");
      const result=await host.runPrepared(issued,()=>store.armTwinSearch(claim,generation));
      expect(result.cleanup).toBe("confirmed");expect(result.returncode).toBe(0);expect(result.stdout.trim()).toBe(principal.organizationId+":"+principal.subjectId);
    } finally {store.releaseClaim(claim);}
    const health=store.claimProvider(owner,account.provider,"health");
    try {
      const capture=store.claimPluginResources(health)!;
      const request={userId:owner,pluginId:"dws",claim:health,generation,selection:capture.selection,config:capture.config,identity:principal,signal:new AbortController().signal,deadline:Date.now()+10000,purpose:"health" as const,argv:["schema","--cli-path","chat +chat-search","--compact"]};
      for(const invalid of [["auth","status"],["profile","use","A:a"],["chat","thread","get"],[...request.argv,"--debug"]]) await expect(host.prepare({...request,argv:invalid})).rejects.toThrow("native_dws_command_unavailable");
      if(account===rows[rows.length-1]){
        const pending=await host.prepare({...request,purpose:"twin_probe"});writeFileSync(f.path,f.script+"# changed");let armed=false;
        await expect(host.runPrepared(pending,()=>{armed=true;return store.armHealth(health,generation);})).rejects.toThrow("native_dws_command_unavailable");
        expect(armed).toBe(false);
      }
    }finally{store.releaseClaim(health);}
  }
  const actual=readFileSync(join(f.home,"calls"),"utf8").trim().split("\n").sort();
  expect(actual).toEqual(["A:a","B:b"].map(s=>"--profile "+s+" "+argv.join(" ")));
 }finally{await host.shutdown();store.close();removeAccountTestRoot(f.root);}
});
test("a twin on a managed login can use a verified native profile, while generic plugin health stays isolated",async()=>{
 const f=files(),store=PersonalControlStore.open(f.root,{isUserEnabled:()=>true}),host=new PluginCommandHost(store);
 try{
  bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:f.managed,VOXLOOM_DWS_SHA256:hash(f.other)});
  store.installations().setInstalled(owner,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
  const slot="dws",auth=store.claimProvider(owner,slot,"auth"),{generation}=store.beginCandidate(auth,"fixture");
  const identity={organizationId:"A",subjectId:"a",displayName:"test"};
  store.activateCandidate(auth,"fixture",generation,identity,[{id:"dws",ready:true,reason:null}]);store.releaseClaim(auth);
  host.dirs.ensureGenerationDir(owner,slot,generation);
  const native=createNativeDwsHost(f.options);attachNativeDwsHost(store,native);
  let visible=true;store.setNativeDwsHost({ownerAccountId:owner,listProfiles:async()=>visible?[{corpId:"A",userId:"a"}]:[]});
  await store.refreshNativeDwsProfiles(owner);
  const claim=store.claimProvider(owner,slot,"health"),capture=store.claimPluginResources(claim)!;
  const request={userId:owner,pluginId:"dws",generation,claim,selection:capture.selection,config:capture.config,identity,signal:new AbortController().signal,deadline:Date.now()+10000,argv:["schema","--cli-path","chat +chat-search","--compact"]};
  try{
   const generic=await host.prepare({...request,purpose:"health",argv:["auth","status"]});
   expect(generic.prepared.environment.HOME).not.toBe(f.home);expect(generic.prepared.command[0]).toBe(f.managed);
   expect((await host.runPrepared(generic,()=>store.armHealth(claim,generation))).returncode).toBe(79);
   await expect(host.prepare({...request,purpose:"twin_probe",argv:["auth","status"]})).rejects.toThrow();
   const probe=await host.prepare({...request,purpose:"twin_probe"});
   const result=await host.runPrepared(probe,()=>store.armHealth(claim,generation));expect(result.stdout.trim()).toBe("A:a");
   const pending=await host.prepare({...request,purpose:"twin_probe"});visible=false;await store.refreshNativeDwsProfiles(owner);
   let armed=false;await expect(host.runPrepared(pending,()=>{armed=true;return store.armHealth(claim,generation);})).rejects.toThrow();expect(armed).toBe(false);
   expect(readFileSync(join(f.home,"calls"),"utf8").trim().split("\n")).toEqual(["--profile A:a "+request.argv.join(" ")]);
  }finally{store.releaseClaim(claim);}
 }finally{await host.shutdown();store.close();removeAccountTestRoot(f.root);}
});
