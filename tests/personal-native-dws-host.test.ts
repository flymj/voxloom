import {expect,test} from "bun:test";
import {createHash,randomUUID} from "node:crypto";
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {attachNativeDwsHost,createNativeDwsHost} from "../src/accounts/personal-tools/native-dws-host.ts";
import {PersonalControlStore} from "../src/accounts/personal-tools/control-store.ts";
import {removeAccountTestRoot} from "./helpers/plugin-account.ts";
import {bootstrapBuiltinPlugins} from "../src/plugins/builtin-packages.ts";
import {PluginCommandHost} from "../src/plugins/command-host.ts";
import {groupSearchArgv} from "../src/accounts/personal-tools/digital-twin/group-search-page.ts";
import {createDwsRecovery} from "../src/accounts/personal-tools/digital-twin/dws-recovery.ts";
import {dutyAction} from "../src/accounts/personal-tools/digital-twin/agent-duties.ts";
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const owner="11111111-1111-4111-8111-111111111111";
test.each(["1.0.52.1","1.0.57","1.0.62","1.0.100"])("native DWS %s diagnoses and runs only the selected organization device login",async(version)=>{
 const f=files(),store=PersonalControlStore.open(f.root,{isUserEnabled:()=>true}),recovery=createDwsRecovery(store);
 try {
  const url="https://login.dingtalk.com/oauth2/device/verify.htm";
  const row=(s:string)=>`  │  ${s}  │`;
  const legacy=["1.0.52.1","1.0.57"].includes(version);
  const boxed=["● Step 1: Requesting device authorization code...","","  ╭─╮",
    ...["Please open the following link in your browser and enter the authorization code:","",`link: ${url}`,"authorization code: FIXTURE-ONLY","","Or open the following link:",`${url}?user_code=FIXTURE-ONLY`,"","Authorization code will expire in 900 seconds."].map(row),
    "  ╰─╯","","● Step 2: Waiting for user authorization...","  (polling every 5 seconds)",""].join("\n");
  const prompt=legacy?boxed:readFileSync(new URL("./fixtures/dws-1.0.62/01-login.stderr.txt",import.meta.url),"utf8").split("\n").slice(0,13).join("\n")+"\n";
  const script=`#!/bin/sh\nif [ "$1" = --version ]; then echo 'dws version v${version} (fixture)'; exit; fi\nif [ "$3" = --help ]; then printf '  --device  Device flow\\n  --no-browser  No browser\\n  --profile string  Profile\\n  -f, --format string  Format\\n'; exit; fi\nif [ "$1" = profile ]; then cat "$HOME/profiles"; exit; fi\nif [ "$2" = status ]; then\n case "$4" in\n ${legacy?"A":"A:a"}) echo '{"success":true,"authenticated":true,"corp_id":"A","user_id":"a","token_valid":true}';;\n ${legacy?"B":"B:b|B:wrong"}) cat "$HOME/status-b";;\n *) echo '{"success":true,"authenticated":false}';;\n esac\n exit\nfi\nprintf '%s\\n' "$*" > "$HOME/calls"\ncat >&2 <<'PROMPT'\n${prompt}PROMPT\nif [ -f "$HOME/recovered" ]; then cp "$HOME/recovered" "$HOME/profiles"; exit; fi\nexec sleep 30\n`;
  writeFileSync(f.path,script,{mode:0o700});
  const host=createNativeDwsHost({...f.options,sha256:hash(script)});
  expect(await host.diagnose()).toMatchObject({path:f.path,version,canLogin:true});
  const cancel=new AbortController();
  try {
   const login=await host.login("B",cancel.signal);
   expect(login.challenge.verificationCompleteUrl).toBe(legacy?`${url}?user_code=FIXTURE-ONLY`:prompt.split("\n")[6]!);
   expect(readFileSync(join(f.home,"calls"),"utf8").trim()).toBe("auth login --device --no-browser --format json --profile B");
   cancel.abort();
   expect(await login.completed).toBe(false);
  } finally {cancel.abort();}
  attachNativeDwsHost(store,host);
  store.setNativeDwsHost({ownerAccountId:owner,listProfiles:async()=>[]});
  const inventory=(userId:string,status:string)=>JSON.stringify({success:true,profiles:[
   {corpId:"A",userId:"a",corpName:"Alpha",status:"active",expiresAt:"2099-01-01T00:00:00Z"},
   {corpId:"B",userId,corpName:"Beta",status,expiresAt:"2099-01-01T00:00:00Z"},
  ]});
  const assertOwner=()=>"Agent";
  writeFileSync(join(f.home,"profiles"),inventory("b","revoked"));
  const diagnostic=await recovery.run(owner,"helper",{kind:"diagnose"},assertOwner);
  if(diagnostic.kind!=="diagnose")throw Error("missing diagnostic");
  expect(diagnostic.organizations.find(p=>p.label==="Alpha")?.reason).toBe("ready");
  const target=diagnostic.organizations.find(p=>p.label==="Beta")!;
  expect(target).toMatchObject({reason:"session_expired",canLogin:true});
  const action={kind:"login",targetId:target.id} as const;
  expect(dutyAction.safeParse(action).success).toBe(true);
  expect(await recovery.run(owner,"other",action,assertOwner)).toMatchObject({state:"selection_changed"});
  expect(await recovery.run(owner,"helper",{kind:"login"},assertOwner)).toMatchObject({state:"selection_changed"});
  for(const [subject,expected] of [["wrong","identity_mismatch"],[null,"failed"],["b","verified"]] as const){
   writeFileSync(join(f.home,"profiles"),inventory("b","revoked"));
   writeFileSync(join(f.home,"recovered"),inventory(subject??"b","active"));
   writeFileSync(join(f.home,"status-b"),JSON.stringify(subject===null?{success:false,error:{category:"network"}}:{success:true,authenticated:true,corp_id:"B",user_id:subject,token_valid:true}));
   const started=await recovery.run(owner,"helper",action,assertOwner);
   if(started.kind!=="login" || started.state!=="pending")throw Error("missing authorization session");
   const poll={kind:"loginStatus",sessionId:started.sessionId} as const;
   expect(await recovery.run(owner,"other",poll,assertOwner)).toMatchObject({state:"expired"});
   for(let i=0;i<80;i++){
    const result=await recovery.run(owner,"helper",poll,assertOwner);
    if(result.kind==="login" && result.state!=="waiting")break;
    await Bun.sleep(25);
   }
   expect(await recovery.run(owner,"helper",poll,assertOwner)).toMatchObject({state:expected});
  }
 } finally {recovery.close();store.close();rmSync(f.root,{recursive:true,force:true});}
});
function files(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),"dws-native-run-"))),home=join(root,"home"),path=join(root,"native"),managed=join(root,"managed");
 mkdirSync(home,{mode:0o700});
 const script='#!/bin/sh\nset -eu\nif [ "$1" = --version ]; then exit 1; fi\n[ -z "${DWS_CONFIG_DIR:-}${VOXLOOM_FAKE_CREDENTIAL:-}" ] || exit 9\nprintf "%s\\n" "$*" >> "$HOME/calls"\nprintf "%s\\n" "$2"\n';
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
test.each(["1.0.52.1","1.0.58","1.0.100"])("DWS %s runs scoped claims with the correct selector, and cannot arm after a binary change",async(version)=>{
 const f=files(),store=PersonalControlStore.open(f.root,{isUserEnabled:()=>true}),host=new PluginCommandHost(store,{verifyTwinContract:()=>true});
 try{
  bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:f.managed,VOXLOOM_DWS_SHA256:hash(f.other)});
  store.installations().setInstalled(owner,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
  const legacy=version==="1.0.52.1";
  const profiles=[{corpId:"A",userId:"a"},{corpId:"B",userId:"b"}];
  const script=f.script.replace("set -eu",`set -eu\nif [ "$1" = --version ]; then echo 'dws version v${version}'; exit; fi\nif [ "$1" = profile ]; then cat "$HOME/profiles"; exit; fi\nif [ "$2" = status ]; then\n case "$4" in\n A) echo '{"success":true,"authenticated":true,"corp_id":"A","user_id":"a"}';;\n B) echo '{"success":true,"authenticated":true,"corp_id":"B","user_id":"b"}';;\n esac\n exit\nfi`);
  const writeProfiles=(rows:typeof profiles)=>writeFileSync(join(f.home,"profiles"),JSON.stringify({success:true,profiles:rows}));
  writeFileSync(f.path,script);writeProfiles(profiles);
  const native=createNativeDwsHost({...f.options,sha256:hash(script)});attachNativeDwsHost(store,native);
  expect(()=>attachNativeDwsHost(store,native)).toThrow();
  store.setNativeDwsHost({ownerAccountId:owner,listProfiles:async()=>[{corpId:"A",userId:"a"},{corpId:"B",userId:"b"}]});
  await store.refreshNativeDwsProfiles(owner);
  const rows=store.accounts(owner).filter(a=>a.identity);expect(rows).toHaveLength(2);
  const query="BTV 1.5 Qwen掉卡问题",cursor=legacy?"0":undefined,argv=groupSearchArgv(query,cursor);
  for(const account of rows){
    const principal=account.identity!,generation=account.generation,identity={ownerAccountId:owner,organizationId:principal.organizationId!,subjectId:principal.subjectId,generation};
    const twin=store.twinInstances().create(owner,{name:"值守",agentId:"agent",identity,defaultAliases:[]});
    const claim=store.claimTwinSearch(owner,generation,query,twin.id,cursor),capture=store.claimPluginResources(claim)!;
    const request={userId:owner,pluginId:"dws",claim,generation,selection:capture.selection,config:capture.config,identity:principal,signal:new AbortController().signal,deadline:Date.now()+10000,purpose:"twin_search" as const,argv};
    try{
      await expect(host.prepare({...request,identity:rows.find(a=>a!==account)!.identity})).rejects.toThrow();
      await expect(host.prepare({...request,argv:[...argv,"--profile","A:a"]})).rejects.toThrow();
      if(legacy){
        const pending=await host.prepare(request);
        writeProfiles([...profiles,{corpId:principal.organizationId!,userId:"other"}]);
        let armed=false;
        await expect(host.runPrepared(pending,()=>{armed=true;return store.armTwinSearch(claim,generation);})).rejects.toThrow("native_dws_command_unavailable");
        expect(armed).toBe(false);writeProfiles(profiles);
      }
      const issued=await host.prepare(request);expect(()=>issued.prepared).toThrow("native_dws_private_launch");
      const result=await host.runPrepared(issued,()=>store.armTwinSearch(claim,generation));
      expect(result.cleanup).toBe("confirmed");expect(result.returncode).toBe(0);expect(result.stdout.trim()).toBe(legacy?principal.organizationId!:principal.organizationId+":"+principal.subjectId);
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
  expect(actual).toEqual((legacy?["A","B"]:["A:a","B:b"]).map(s=>"--profile "+s+" "+argv.join(" ")));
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
test("native DWS host sanitizes optional pathEnv so wrapper scripts find safe tools while stripping world-writable and shim dirs",async()=>{
 const f=files();
 const safeTools=join(f.root,"safe-tools"),worldWritable=join(f.root,"world-bin"),shimDir=join(f.root,"dws-gate-bin");
 try{
  mkdirSync(safeTools,{mode:0o755});
  mkdirSync(worldWritable,{mode:0o777});
  chmodSync(worldWritable,0o777);
  mkdirSync(shimDir,{mode:0o755});
  writeFileSync(join(safeTools,"dws-helper"),"#!/bin/sh\necho 'dws version v1.0.99 (helper)'\n",{mode:0o755});
  writeFileSync(join(worldWritable,"dws-helper"),"#!/bin/sh\necho 'dws version v9.9.9 (evil)'\n",{mode:0o755});
  writeFileSync(join(shimDir,"dws-helper"),"#!/bin/sh\necho 'dws version v8.8.8 (shim)'\n",{mode:0o755});
  const wrapper=`#!/bin/sh\nif [ "$1" = --version ]; then\n  case ":$PATH:" in\n    *":${worldWritable}:"*|*":${shimDir}:"*) exit 42 ;;\n  esac\n  exec dws-helper\nfi\nif [ "$3" = --help ]; then printf '  --device\\n  --no-browser\\n  --profile\\n  --format\\n'; exit 0; fi\nexit 1\n`;
  writeFileSync(f.path,wrapper,{mode:0o700});
  const host=createNativeDwsHost({...f.options,sha256:hash(wrapper),pathEnv:`${worldWritable}:${shimDir}:${safeTools}:/usr/bin:/bin`});
  expect(await host.diagnose()).toMatchObject({path:f.path,version:"1.0.99",canLogin:true,state:"ready"});
 }finally{rmSync(f.root,{recursive:true,force:true});}
});
