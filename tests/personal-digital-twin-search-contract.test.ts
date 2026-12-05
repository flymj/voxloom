import { expect, test } from "bun:test";
import { createHash,randomUUID } from "node:crypto";
import { mkdirSync,mkdtempSync,realpathSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { createManagedDwsContractHost } from "../src/accounts/personal-tools/digital-twin/managed-contract.ts";
import { ManagedTwinDwsPort } from "../src/accounts/personal-tools/digital-twin/managed-port.ts";
import { attachNativeDwsHost,createNativeDwsHost } from "../src/accounts/personal-tools/native-dws-host.ts";
import { parseDwsGroupSearch } from "../src/accounts/personal-tools/digital-twin/dws-port.ts";
import { groupSearchArgv,parseGroupSearchPage,readGroupSearchPages } from "../src/accounts/personal-tools/digital-twin/group-search-page.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const owner="11111111-1111-4111-8111-111111111111",query="BTV 1.5 Qwen掉卡问题";
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const shortSchema={cli_path:"chat +chat-search",availability:"available",effect:"read",parameters:{query:{type:"string"},"page-all":{type:"boolean"},"page-limit":{type:"integer"}}};
const pageSchema={cli_path:"chat search",canonical_path:"chat.search_groups",availability:"available",effect:"read",confirmation:"not_required",parameters:{query:{type:"string"},limit:{type:"integer"},cursor:{type:"string"}}};
const s=()=>new AbortController().signal;
test("search proves only its own command, handles the installed legacy CLI, and re-probes the same identity on native takeover",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"search-source-"))),home=join(root,"home");
  mkdirSync(home,{mode:0o700});
  const exe=(name:string,lines:string)=>{
    const code='#!/bin/sh\nset -eu\n[ "$1" = --profile ] && [ "$2" = A:a ] || exit 9\nshift 2\ncase "$*" in\n'+lines+'\n*) exit 11;;\nesac\n';
    const path=join(root,name);writeFileSync(path,code,{mode:0o700});return {path,sha256:hash(code)};
  };
  const managed=exe("managed",[
    `'schema --cli-path chat +chat-search --compact') exit 3;;`,
    `'schema --cli-path chat search --compact') echo '${JSON.stringify(pageSchema)}';;`,
    `'${groupSearchArgv(query,"0").join(" ")}') echo '{"result":{"groups":[{"openConversationId":"g1","title":"会话 1"}],"hasMore":true,"nextCursor":"next"}}';;`,
    `'${groupSearchArgv(query,"next").join(" ")}') echo '{"result":{"groups":[{"openConversationId":"g2","title":"会话 2"}],"hasMore":false}}';;`,
  ].join('\n'));
  const schema=(cli:string,body:unknown)=>`'schema --cli-path ${cli} --compact') echo '${JSON.stringify(body)}';;`;
  const event=(key:string,rule:string,required:string[])=>{
    const properties={conversation_id:{type:"string",format:"open_conversation_id"},message_id:{type:"string",format:"open_message_id"},sender_open_dingtalk_id:{type:"string",format:"open_dingtalk_id"},type:{type:"string"},content:{type:"string"}};
    return `'event schema ${key} --flatten') echo '${JSON.stringify({event_key:key,rule_type:rule,required_params:required,schema:{type:"object",properties}})}';;`;
  };
  const native=exe("native",[
    "'version') printf 'Version: v1.0.58\\nCommit: 1b06d010\\n';;", "'event consume --help') echo 'event consume --flatten --group';;", "'event stop --help') echo 'event stop subscribe_id --yes';;",
    event("user_im_message_receive_group","group",["group"]),event("user_im_message_receive_at","at",[]),
    schema("chat +messages-reply",{cli_path:"chat +messages-reply",canonical_path:"chat.shortcut_messages_reply",availability:"available",effect:"write",confirmation:"user_required",parameters:{"conversation-id":{type:"string",required:true},text:{type:"string",required:true},"message-id":{type:"string"},"idempotency-key":{type:"string"}}}),
    schema("contact user search",{cli_path:"contact user search",canonical_path:"contact.search_contact_by_key_word",availability:"available",effect:"read",parameters:{query:{type:"string"}}}),
    `'schema --cli-path chat +chat-search --compact') echo '${JSON.stringify(shortSchema)}';;`,
    `'${groupSearchArgv(query).join(" ")}') echo '{"chats":[{"openConversationId":"g3","name":"本机"}],"count":1,"complete":true,"hasMore":false,"partial":false,"failedCount":0,"failures":[]}';;`,
  ].join('\n'));
  const store=PersonalControlStore.open(root,{isUserEnabled:()=>true}),host=createManagedDwsContractHost(store),port=new ManagedTwinDwsPort(store,host);
  try {
    bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:managed.path,VOXLOOM_DWS_SHA256:managed.sha256});
    store.installations().setInstalled(owner,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
    const auth=store.claimProvider(owner,"dws","auth"),{generation}=store.beginCandidate(auth,"fixture"),principal={organizationId:"A",subjectId:"a",displayName:"Alice"};
    store.activateCandidate(auth,"fixture",generation,principal,[{id:"dws",ready:true,reason:null}]);store.releaseClaim(auth);host.host.dirs.ensureGenerationDir(owner,"dws",generation);
    const identity={ownerAccountId:owner,organizationId:"A",subjectId:"a",generation};
    store.digitalTwins().saveConfig(owner,{identity,agentId:"agent"},0);
    expect(await port.searchGroups(identity,query,s())).toEqual({complete:true,candidates:[{conversationId:"g1",name:"会话 1"},{conversationId:"g2",name:"会话 2"}]});
    const managedProof=host.captureGroupSearch(identity);
    expect(managedProof.command).toBe("search");
    expect((await host.probeDetailed(identity,s())).ok).toBe(false);
    expect(host.replyDialect(identity)).toBeNull();
    const claim=store.claimTwinSearch(owner,generation,query,undefined,"0"),capture=store.claimPluginResources(claim)!;
    try{
      const request={userId:owner,pluginId:"dws",generation,claim,selection:capture.selection,config:capture.config,identity:principal,signal:s(),deadline:Date.now()+5000};
      for(const purpose of ["twin_self","twin_stream","twin_send","twin_card","twin_stop"] as const){
        await expect(host.host.prepare({...request,purpose,argv:groupSearchArgv(query,"0")})).rejects.toThrow("twin_contract_unavailable");
      }
      await expect(host.host.prepare({...request,purpose:"twin_search",argv:["chat","+messages-send-card"]})).rejects.toThrow("twin_contract_unavailable");
      await expect(host.host.prepare({...request,purpose:"twin_search",argv:groupSearchArgv(query,"unclaimed")})).rejects.toThrow();
    }finally{store.releaseClaim(claim);}
    attachNativeDwsHost(store,createNativeDwsHost({...native,home}));
    let available=true;store.setNativeDwsHost({ownerAccountId:owner,listProfiles:async()=>available?[{corpId:"A",userId:"a"}]:[]});
    await store.refreshNativeDwsProfiles(owner);
    expect(()=>host.captureGroupSearch(identity).command).toThrow();
    expect(managedProof.assertCurrent).toThrow();
    expect(await port.searchGroups(identity,query,s())).toEqual({complete:true,candidates:[{conversationId:"g3",name:"本机"}]});
    expect(host.captureGroupSearch(identity).command).toBe("+chat-search");
    expect(host.replyDialect(identity)).toBeNull();
    expect(await host.probeDetailed(identity,s())).toEqual({ok:true});
    expect(host.replyDialect(identity)).toBe("classic58");
    available=false;await store.refreshNativeDwsProfiles(owner);
    expect(host.replyDialect(identity)).toBeNull();
    expect(()=>host.captureGroupSearch(identity).command).toThrow();
    await expect(port.searchGroups(identity,query,s())).rejects.toThrow();
  } finally {await host.host.shutdown();store.close();removeAccountTestRoot(root);}
});

test("atomic group-search pagination never substitutes an error, an unknown collection or an unproven full window for a complete empty result",async()=>{
  for(const raw of [{error:{}},{result:{messages:[]}},{groups:[],chats:[]},{success:false,groups:[]},{_mock:true,result:[]},
    {groups:[{id:"x"}]},{groups:[],hasMore:"false"},{groups:[],hasMore:true,nextCursor:"--profile"}])expect(()=>parseGroupSearchPage(JSON.stringify(raw))).toThrow();
  const page=(value:unknown)=>Promise.resolve({stdout:JSON.stringify(value),returncode:0});
  const first={data:{items:[{openConversationId:"g",name:"群"}],hasMore:true,nextCursor:"c"}};
  expect(await readGroupSearchPages(cursor=>cursor==="0"?page(first):page(first),s())).toEqual({candidates:[{conversationId:"g",name:"群"}],complete:false});
  expect(await readGroupSearchPages(cursor=>cursor==="0"?page(first):Promise.resolve({returncode:1,stdout:"{}"}),s())).toEqual({candidates:[{conversationId:"g",name:"群"}],complete:false});
  expect((await readGroupSearchPages(()=>page({groups:Array.from({length:20},(_,i)=>({openConversationId:String(i),name:"群"})),hasMore:false}),s())).complete).toBe(false);
  expect(await readGroupSearchPages(()=>page({result:[],hasMore:false}),s())).toEqual({candidates:[],complete:true});
  let n=0;expect((await readGroupSearchPages(()=>page({groups:[],hasMore:true,nextCursor:String(++n)}),s())).complete).toBe(false);expect(n).toBe(10);
  const cancelled=new AbortController();let pages=0;
  await expect(readGroupSearchPages(()=>{pages++;cancelled.abort();return page(first);},cancelled.signal)).rejects.toThrow("twin_search_cancelled");
  expect(pages).toBe(1);
});

test("a shortcut page failure after an empty page stays incomplete",()=>{
  const value={chats:[],count:0,complete:false,hasMore:true,partial:false,pagesFetched:1,failedCount:1,failures:[{}]};
  expect(parseDwsGroupSearch(JSON.stringify(value),1)).toEqual({candidates:[],complete:false});
  expect(()=>parseDwsGroupSearch(JSON.stringify({...value,pagesFetched:0}),1)).toThrow();
});

test("a fresh owner can search a verified native organization without ever installing or granting general DWS commands",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"native-only-search-"))),home=join(root,"home");
  mkdirSync(home,{mode:0o700});
  const native=join(root,"native"),managed=join(root,"managed");
  const business=groupSearchArgv(query).join(" ");
  const script=`#!/bin/sh
set -eu
[ "$1" = --profile ] && [ "$2" = B:b ] || exit 15
shift 2
case "$*" in
'schema --cli-path chat +chat-search --compact') echo '${JSON.stringify(shortSchema)}';;
'${business}') echo '{"chats":[{"openConversationId":"b-group","name":"BTV 1.5 Qwen掉卡问题"}],"count":1,"complete":true,"hasMore":false,"partial":false,"failedCount":0,"failures":[]}';;
*) exit 17;;
esac
`;
  const unusable="#!/bin/sh\nexit 18\n";writeFileSync(native,script,{mode:0o700});writeFileSync(managed,unusable,{mode:0o700});
  const store=PersonalControlStore.open(root,{isUserEnabled:()=>true}),contracts=createManagedDwsContractHost(store),port=new ManagedTwinDwsPort(store,contracts);
  try{
    bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:managed,VOXLOOM_DWS_SHA256:hash(unusable)});
    expect(store.installations().get(owner,"dws").installed).toBe(false);
    attachNativeDwsHost(store,createNativeDwsHost({path:native,sha256:hash(script),home}));
    store.setNativeDwsHost({ownerAccountId:owner,listProfiles:async()=>[{corpId:"B",userId:"b"}]});
    await store.refreshNativeDwsProfiles(owner);
    const row=store.accounts(owner).find(a=>a.identity?.organizationId==="B")!;
    const identity={ownerAccountId:owner,organizationId:"B",subjectId:"b",generation:row.generation};
    const twin=store.twinInstances().create(owner,{name:"值守",agentId:"agent",identity,defaultAliases:[]});
    expect(await port.searchGroups(identity,query,s(),twin.id)).toEqual({complete:true,candidates:[{conversationId:"b-group",name:query}]});
    expect(store.installations().get(owner,"dws").installed).toBe(false);
    expect(()=>store.claimProvider(owner,row.provider,"operation")).toThrow();
    const probe=store.claimTwinProbe(owner,row.provider,identity.generation);
    const installed=store.installations().setInstalled(owner,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
    try {expect(()=>store.armHealth(probe,identity.generation)).toThrow();} finally {store.releaseClaim(probe);}
    store.installations().setInstalled(owner,"dws",{installed:false,expectedRevision:installed.revision,idempotencyKey:randomUUID()});
    expect(()=>store.claimTwinProbe(owner,row.provider,identity.generation)).toThrow();
    expect((await contracts.probeDetailed(identity,s(),{scope:"groupSearch"})).ok).toBe(false);
    await expect(port.searchGroups(identity,query,s(),twin.id)).rejects.toThrow();
  }finally{await contracts.host.shutdown();store.close();removeAccountTestRoot(root);}
});
