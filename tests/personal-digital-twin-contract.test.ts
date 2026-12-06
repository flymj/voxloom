import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { createManagedDwsContractHost, parseSelfOpenId } from "../src/accounts/personal-tools/digital-twin/managed-contract.ts";
import { ManagedTwinDwsPort, createManagedTwinListener } from "../src/accounts/personal-tools/digital-twin/managed-port.ts";
import { TwinService } from "../src/accounts/personal-tools/digital-twin/service.ts";
import { TwinDelivery } from "../src/accounts/personal-tools/digital-twin/delivery.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { PluginCommandHost } from "../src/plugins/command-host.ts";
import { PersonalProcessHost } from "../src/accounts/personal-tools/process-host.ts";
import { runtimeProcessGroupId } from "../src/accounts/personal-tools/process-evidence.ts";
import { agentRun } from "@aerie/agent-core";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { createNativeCliHost } from "../src/accounts/personal-tools/native-cli-host.ts";
import { pluginRunScope } from "./helpers/plugin-run.ts";

test.each(["normal", "v1.0.58", "v1.0.58-bad-schema", "v1.0.67", "rebuilt", "1.0.71-beta-1", "no-version-command", "v1.0.67-bad-schema", "revoked", "live-revoke", "startup-drain", "missing-stop-id", "transient-stop"] as const)("managed verifier and recovery: %s", async mode => {
  const classic=mode.startsWith("v1.0.58");
  const supported=mode!=="missing-stop-id" && !mode.endsWith("-bad-schema");
  const version=classic ? "v1.0.58" : mode==="rebuilt" || mode==="v1.0.67" ? "v1.0.67" : mode==="1.0.71-beta-1" ? mode : "1.0.71";
  const commit=mode==="rebuilt"?"DEADBEEF":classic?"1b06d010":mode==="v1.0.67"?"63a7c49":"3c41d40";
  const root=realpathSync(mkdtempSync(join(tmpdir(),"twin-contract-"))), binary=join(root,"dws");
  const fields={type:{type:"string"},conversation_id:{type:"string",format:"open_conversation_id"},message_id:{type:"string",format:"open_message_id"},sender_open_dingtalk_id:{type:"string",format:"open_dingtalk_id"},content:{type:"string"}};
  const event=(key:string,rule:string,required:string[])=>JSON.stringify({event_key:key,rule_type:rule,required_params:required,schema:{type:"object",properties:fields}});
  const search=JSON.stringify({cli_path:"chat +chat-search",availability:"available",effect:"read",parameters:{query:{type:"string"},"page-all":{type:"boolean"},"page-limit":{type:"integer"}}});
  const reply=JSON.stringify({cli_path:"chat +messages-reply",canonical_path:"chat.shortcut_messages_reply",availability:"available",effect:"write",confirmation:"user_required",parameters:{group:{type:"string"},"message-id":{type:"string"},content:{type:"string"},"idempotency-key":{type:"string"}}});
  const script=`#!/bin/sh\ncase "$*" in\n*' version') echo called >> "$HOME/version-calls"; ${mode==="no-version-command"?"exit 9":`printf 'Version: ${version}\\nCommit: ${commit}\\n'`} ;;\n*' event schema user_im_message_receive_group --flatten') echo '${event("user_im_message_receive_group","group",["group"])}' ;;\n*' event schema user_im_message_receive_at --flatten') echo '${event("user_im_message_receive_at","at",[])}' ;;\n*' schema --cli-path chat +chat-search --compact') echo '${search}' ;;\n*' schema --cli-path chat +messages-reply --compact') echo '${reply}' ;;\n*' schema --cli-path contact user search --compact') echo '{"cli_path":"contact user search","canonical_path":"contact.search_contact_by_key_word","availability":"available","effect":"read","parameters":{"query":{"type":"string","property":"keyword"}}}' ;;\n*' contact user search --query person --format json') echo '{"result":[{"userId":"person","openDingTalkId":"D-person"}]}' ;;\n*' event consume --help') echo 'Usage: dws event consume --flatten --group' ;;\n*' event stop --help') echo 'Usage: dws event stop [subscribe_id] --yes' ;;\n*' chat +chat-search --query test --page-all --page-limit 10 -f json') echo '{"chats":[{"openConversationId":"room","name":"Room"}],"count":1,"complete":false,"hasMore":true,"partial":true,"failedCount":1,"failures":[{}]}'; exit 1 ;;\n*' event consume user_im_message_receive_group --group room --flatten') sleep 0.2; echo '[event] ready event_key=user_im_message_receive_group bus_pid=1 subscribe_id=group' >&2 ;;\n*' event consume user_im_message_receive_at --flatten') echo '[event] ready event_key=user_im_message_receive_at bus_pid=1 subscribe_id=mention' >&2; trap 'exit 0' TERM; while :; do sleep 1; done ;;\n*' event stop group --yes') echo 'cancelled personal subscription group; personal bus still running' ;;\n*' event stop mention --yes') echo 'cancelled personal subscription mention; personal bus still running' ;;\n*) exit 8 ;; esac\n`;
  const line=(type:string,id:string,sender:string)=>JSON.stringify({type,conversation_id:"room",message_id:id,sender_open_dingtalk_id:sender,content:"hello"});
  const events=`echo '${line("user_im_message_receive_group","self","D-person")}'; echo '${line("user_im_message_receive_group","known","other")}'; echo '${line("user_im_message_receive_group","go","other")}'`;
  const scriptWithEvents=script.replace("#!/bin/sh\n",`#!/bin/sh\nif [ -f "$HOME/probehold" ] && [ "$3 $4 $5" = "event consume --help" ]; then trap ':' TERM; echo started > "$HOME/probestarted"; while [ ! -f "$HOME/probeexit" ]; do sleep 0.05; done; echo closed > "$HOME/probeclosed"; exit 0; fi\nif [ -f "$HOME/badcontract" ] && [ "$3 $4 $5" = "event stop --help" ]; then echo 'Usage: other command'; exit 0; fi\nif [ -f "$HOME/stopfail" ] && [ "$3" = event ] && [ "$4" = stop ]; then exit 7; fi\nif [ -f "$HOME/slowreply" ] && [ "$3" = chat ] && [ "$4" = +messages-reply ]; then echo started > "$HOME/replystarted"; sleep 10; exit 0; fi\nif [ -f "$HOME/wrongreceipt" ] && [ "$3" = chat ] && [ "$4" = +messages-reply ]; then echo '{"contractVersion":"im.message-reply.v1","conversationId":"wrong","referencedMessage":{"messageId":"go"},"idempotencyKey":"key","deliveryStatus":"accepted","deliveryStatusKnown":true}'; exit 0; fi\nif [ -f "$HOME/wrongsender" ] && [ "$3" = chat ] && [ "$4" = +messages-reply ]; then echo '{"contractVersion":"im.message-reply.v1","conversationId":"room","referencedMessage":{"messageId":"go","senderOpenDingTalkId":"impostor"},"idempotencyKey":"key","deliveryStatus":"accepted","deliveryStatusKnown":true}'; exit 0; fi\n`)
    .replace("subscribe_id=group' >&2",`subscribe_id=group' >&2; echo x >> "$HOME/windows"; ${events}; if [ -f "$HOME/burst" ]; then head -c 600000 /dev/zero; exit 0; fi; if [ -f "$HOME/failure" ]; then printf '{\\n  "error": {"operation":"event.consume.personal.subscribe", "reason":"personal_subscription_terminal_hold", "retryable":true}\\n}\\n' >&2; exit 1; fi; if [ -f "$HOME/hold" ]; then trap 'exit 0' TERM; while :; do sleep 1; done; fi`)
    .replace("subscribe_id=mention' >&2",`subscribe_id=mention' >&2; echo '${line("user_im_message_receive_at","go","other")}'`)
    .replace("echo '[event] ready event_key=user_im_message_receive_group bus_pid=1 subscribe_id=group' >&2",`if [ -f "$HOME/missing" ]; then echo '[event] ready event_count=1 bus_pid=1' >&2; else echo '[event] ready event_key=user_im_message_receive_group bus_pid=1 subscribe_id=group' >&2; fi`)
    .replace("*) exit 8 ;; esac",`*' chat +messages-reply --group room --message-id go --content hello --idempotency-key key --yes') echo '{"contractVersion":"im.message-reply.v1","conversationId":"room","referencedMessage":{"messageId":"go","senderOpenDingTalkId":"other"},"idempotencyKey":"key","deliveryStatus":"accepted","deliveryStatusKnown":true}' ;;\n*' chat +messages-reply --group room --message-id go --content hello --idempotency-key '* ) while [ "$#" -gt 0 ]; do if [ "$1" = "--idempotency-key" ]; then shift; key="$1"; break; fi; shift; done; printf '{"contractVersion":"im.message-reply.v1","conversationId":"room","referencedMessage":{"messageId":"go","senderOpenDingTalkId":"other"},"idempotencyKey":"%s","deliveryStatus":"accepted","deliveryStatusKnown":true,"messageId":"out-id"}' "$key" ;;\n*' chat thread get') echo '{"success":true}' ;;\n*) exit 8 ;; esac`);
  const classicSchema={cli_path:"chat +messages-reply",canonical_path:"chat.shortcut_messages_reply",availability:"available",effect:"write",confirmation:"user_required",parameters:{
    "conversation-id":{type:"string",required:true},"message-id":{type:"string"},text:{type:"string",required:true},"idempotency-key":{type:"string"}}};
  const fixture=classic ? scriptWithEvents.replace(reply,JSON.stringify({...classicSchema,confirmation:mode==="v1.0.58-bad-schema"?"not_required":"user_required"}))
    .replaceAll("+messages-reply --group room --message-id go --content hello","+messages-reply --conversation-id room --message-id go --text hello")
    : mode==="v1.0.67-bad-schema" ? scriptWithEvents.replace('"page-limit":{"type":"integer"}','"page-limit":{"type":"string"}')
    : mode==="missing-stop-id" ? scriptWithEvents.replace("Usage: dws event stop [subscribe_id] --yes","Usage: dws event stop --all --yes") : scriptWithEvents;
  writeFileSync(binary,fixture); chmodSync(binary,0o700);
  const store=PersonalControlStore.open(root,{isUserEnabled:()=>true}), user="11111111-1111-4111-8111-111111111111";
  const managed=createManagedDwsContractHost(store);
  try {
    bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash("sha256").update(fixture).digest("hex")});
    store.installations().setInstalled(user,"dws",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
    const auth=store.claimProvider(user,"dws","auth"), {generation}=store.beginCandidate(auth,"login");
    store.activateCandidate(auth,"login",generation,{subjectId:"person",organizationId:"org",displayName:"Alice"},[{id:"dws",ready:true,reason:null}]); store.releaseClaim(auth);
    const dirs=createPersonalCredentialDirs(root).ensureGenerationDir(user,"dws",generation);
    const identity={ownerAccountId:user,organizationId:"org",subjectId:"person",generation};
    store.digitalTwins().saveConfig(user,{agentId:"agent",identity},0);
    if(mode==="startup-drain") {
      const twins=store.digitalTwins(),[candidate]=twins.saveCandidates(identity,[{conversationId:"room",name:"Room"}],Date.now());
      const [group]=twins.selectGroups(identity,[candidate!.id],Date.now());twins.updateGroup(user,group!.id,{enabled:true},group!.revision);twins.saveConfig(user,{agentId:"agent",identity,enabled:true},1);
      writeFileSync(join(dirs.home,"probehold"),"1");const listener=createManagedTwinListener(store,managed,user,async()=>false),startup=listener.reconcile();
      const deadline=Date.now()+3000;while(!existsSync(join(dirs.home,"probestarted")) && Date.now()<deadline)await Bun.sleep(10);
      expect(existsSync(join(dirs.home,"probestarted"))).toBe(true);
      let returned=false;const stopped=listener.drain(user,"dws").then(()=>{returned=true;});await Bun.sleep(100);const returnedBeforeClose=returned;
      writeFileSync(join(dirs.home,"probeexit"),"1");await stopped;await startup;
      expect(returnedBeforeClose).toBe(false);expect(existsSync(join(dirs.home,"probeclosed"))).toBe(true);
      const claim=store.claimProvider(user,"dws","operation");store.releaseClaim(claim);return;
    }
    const result=await managed.probeDetailed(identity,new AbortController().signal);
    expect(result).toEqual(supported?{ok:true}:{ok:false,failure:mode==="missing-stop-id"?"twin_probe_commands_not_ready":"twin_probe_schema_mismatch"});
    expect(existsSync(join(dirs.home,"version-calls"))).toBe(false);
    const claim=store.claimTwinSearch(user,generation,"test"), capture=store.claimPluginResources(claim)!;
    try {
      const promise=managed.host.prepare({userId:user,pluginId:"dws",generation,claim,selection:capture.selection,config:{...capture.config},identity:{subjectId:"person",organizationId:"org",displayName:"Alice"},purpose:"twin_search",signal:new AbortController().signal,deadline:Date.now()+5000,argv:["chat","+chat-search","--query","test","--page-all","--page-limit","10","-f","json"]});
      if(supported) { const launch=await promise; await launch.cleanup(); }
      else await expect(promise).rejects.toThrow("twin_contract_unavailable");
    } finally {store.releaseClaim(claim);}
    if(supported) {
      const service=new TwinService(store.digitalTwins(),{list:()=>[{ownerAccountId:user,agentId:"agent"}]});
      const result=await service.searchGroups(new ManagedTwinDwsPort(store,managed),identity,"test",new AbortController().signal);
      expect(result.complete).toBe(false);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({conversationId:"room",name:"Room"});
      const [group]=store.digitalTwins().selectGroups(identity,[result.candidates[0]!.id],Date.now());
      expect(group).toMatchObject({conversationId:"room",enabled:false});
      store.digitalTwins().updateGroup(user,group!.id,{enabled:true},group!.revision);
      store.digitalTwins().saveConfig(user,{agentId:"agent",identity,enabled:true},1);
      // Self discovery requires current account-level physical receive demand.
      expect(await managed.resolveSelf(identity,new AbortController().signal)).toBe("D-person");
      const selectionClaim=store.claimTwinSelf(user,generation), selection=store.claimPluginResources(selectionClaim)!.selection;store.releaseClaim(selectionClaim);
      expect(managed.selfMatchesSelection(identity,selection,"D-person")).toBe(true);
      expect(managed.selfMatchesSelection(identity,{...selection,dependencyBindingRef:null},"D-person")).toBe(false);
      if(classic){
        expect(managed.replyDialect(identity,selection)).toBe("classic58");
        expect(managed.replyDialect({...identity,subjectId:"other"},selection)).toBeNull();
        expect(managed.replyDialect(identity,{...selection,dependencyBindingRef:null})).toBeNull();
      }
      if(mode==="v1.0.67" || mode==="rebuilt" || mode==="no-version-command" || mode==="1.0.71-beta-1") {
        expect(managed.replyDialect(identity,selection)).toBe("current");return;
      }
      if(mode==="live-revoke") {
        const current=store.digitalTwins().listGroups(user).find(item=>item.id===group!.id)!;
        const captured={version:2 as const,twinId:store.digitalTwins().legacyDefaultId(user)!,identity,conversationId:"room",triggerMessageId:"go",senderId:"other",groupId:current.id,configRevision:2,groupRevision:current.revision,replyMode:current.replyMode,agentId:"agent",agentRevision:1,scopeFingerprint:current.shareScope.fingerprint};
        const consumer={recoverActive:()=>[{identity,conversationId:"room",messageId:"go",senderId:"other",taskId:"task-delivery"}],result:async()=>({status:"completed",text:"hello"}),complete:async()=>{}};
        const delivery=new TwinDelivery(store.digitalTwins(),consumer,{snapshot:()=>captured,isCurrent:()=>true,isResultCurrent:()=>true},permits=>new ManagedTwinDwsPort(store,managed,permits));
        const draft=(await delivery.onTaskResult("task-delivery",{status:"completed",text:"hello"}))!;
        const sent=await delivery.decide(user,draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"});
        expect(sent.status).toBe("accepted");expect(await delivery.isKnownSent(identity,"room","out-id")).toBe(true);await delivery.drain();
        let resultCurrent=true;
        const pollConsumer={recoverActive:()=>[{identity,conversationId:"room",messageId:"go",senderId:"other",taskId:"task-poll"}],result:async()=>({status:"completed",text:"hello"}),complete:async()=>{}};
        const pollDelivery=new TwinDelivery(store.digitalTwins(),pollConsumer,{snapshot:()=>captured,isCurrent:()=>true,isResultCurrent:()=>resultCurrent},permits=>new ManagedTwinDwsPort(store,managed,permits));
        const pollDraft=(await pollDelivery.onTaskResult("task-poll",{status:"completed",text:"hello"}))!;
        writeFileSync(join(dirs.home,"slowreply"),"1");
        const pollSend=pollDelivery.decide(user,pollDraft.id,{revision:pollDraft.revision,digest:pollDraft.digest,decision:"approve"});
        const sendUntil=Date.now()+3000;while(!existsSync(join(dirs.home,"replystarted")) && Date.now()<sendUntil)await Bun.sleep(10);
        expect(existsSync(join(dirs.home,"replystarted"))).toBe(true);resultCurrent=false;
        expect((await pollSend).status).toBe("unknown");await pollDelivery.drain();
        unlinkSync(join(dirs.home,"slowreply"));unlinkSync(join(dirs.home,"replystarted"));
      }
      if(mode==="transient-stop") {
        const prepare=managed.host.prepare.bind(managed.host);let failures=1;
        managed.host.prepare=async request=>{
          if(request.purpose==="twin_stop" && failures-->0)throw Error('temporary cleanup preparation failure');
          return prepare(request);
        };
      }
      const records=[];
      for await(const record of new ManagedTwinDwsPort(store,managed).listen(identity,["room"],new AbortController().signal)) records.push(record);
      expect(records).toContainEqual({type:"error",reason:"coverage_uncertain_stream_closed"});
      // Immediate child exit cannot lose the ready ID and strand an otherwise clean owner.
      const next=store.claimTwinStream(user,generation); store.releaseTwinStream(next);
      if(mode==="transient-stop")return;
      const listener=createManagedTwinListener(store,managed,user,async (_identity,_conversation,message)=>message==="known",{agents:{list:()=>[{ownerAccountId:user,agentId:"agent",revision:1}]}});
      await listener.reconcile();
      const until=Date.now()+3000;
      while(store.digitalTwins().pendingTriggers(identity).length===0 && Date.now()<until) await Bun.sleep(10);
      await listener.stop();
      expect(store.digitalTwins().pendingTriggers(identity).map(event=>event.messageId)).toEqual(["go"]);
      expect(store.digitalTwins().context(identity,"room").map(event=>event.messageId)).toEqual(["go"]);
      const input={conversationId:"room",replyToMessageId:"go",expectedSenderId:"other",text:"hello",idempotencyKey:"key"};
      expect(await new ManagedTwinDwsPort(store,managed).send(identity,input,new AbortController().signal)).toEqual({status:"failed",reason:"twin_send_not_authorized"});
      let acquired=false;writeFileSync(join(dirs.home,"slowreply"),"1");
      const unavailable={...managed,probe:async()=>{throw Error("cleanup_pending");}};
      const unavailableSend=new ManagedTwinDwsPort(store,unavailable,{acquire:()=>{acquired=true;return {isCurrent:()=>true};}});
      expect(await unavailableSend.send(identity,input,new AbortController().signal)).toEqual({status:"failed",reason:"cleanup_pending"});
      expect(acquired).toBe(true);expect(existsSync(join(dirs.home,"replystarted"))).toBe(false);unlinkSync(join(dirs.home,"slowreply"));
      const failedPermit=new ManagedTwinDwsPort(store,managed,{acquire:()=>({isCurrent:()=>{throw Error("unavailable");}})});
      expect(await failedPermit.send(identity,input,new AbortController().signal)).toEqual({status:"failed",reason:"twin_send_not_authorized"});
      const sending=new ManagedTwinDwsPort(store,managed,{acquire:request=>JSON.stringify(request)===JSON.stringify({identity,input})?{isCurrent:()=>true}:null});
      expect(await sending.send(identity,input,new AbortController().signal)).toEqual({status:"accepted"});
      writeFileSync(join(dirs.home,"wrongsender"),"1");expect(await sending.send(identity,input,new AbortController().signal)).toEqual({status:"unknown",reason:"delivery_unconfirmed"});unlinkSync(join(dirs.home,"wrongsender"));
      expect(await sending.send(identity,{...input,conversationId:"other"},new AbortController().signal)).toEqual({status:"failed",reason:"twin_send_not_authorized"});
      writeFileSync(join(dirs.home,"wrongreceipt"),"1");expect(await sending.send(identity,input,new AbortController().signal)).toEqual({status:"unknown",reason:"delivery_unconfirmed"});unlinkSync(join(dirs.home,"wrongreceipt"));
      writeFileSync(join(dirs.home,"slowreply"),"1");const sendAbort=new AbortController(), uncertain=sending.send(identity,input,sendAbort.signal);
      const startUntil=Date.now()+3000;while(!existsSync(join(dirs.home,"replystarted")) && Date.now()<startUntil)await Bun.sleep(10);
      expect(existsSync(join(dirs.home,"replystarted"))).toBe(true);sendAbort.abort();
      expect(await uncertain).toEqual({status:"unknown",reason:"delivery_unconfirmed"});unlinkSync(join(dirs.home,"slowreply"));
      writeFileSync(join(dirs.home,"hold"),"1");
      const controller=new AbortController();let ready=false;
      const listening=(async()=>{for await(const record of new ManagedTwinDwsPort(store,managed).listen(identity,["room"],controller.signal)) if(record.type==="ready")ready=true;})();
      const readyUntil=Date.now()+3000;while(!ready && Date.now()<readyUntil)await Bun.sleep(10);
      expect(ready).toBe(true);
      try {
        const competing=PersonalControlStore.open(root,{isUserEnabled:()=>false}),attempt=createManagedDwsContractHost(competing);
        try {expect(await attempt.recoverOwner(user,new AbortController().signal)).toEqual({state:"cleanup_pending"});}
        finally {await attempt.host.shutdown();competing.close();}
        expect((await new ManagedTwinDwsPort(store,managed).searchGroups(identity,"test",new AbortController().signal)).complete).toBe(false);
        expect(await sending.send(identity,input,new AbortController().signal)).toEqual({status:"accepted"});
        const runtime=createDwsProviderRuntime({platformRoot:root,store,env:{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash("sha256").update(fixture).digest("hex")}});
        try {
          const native=await createNativeCliHost({store,runtime}).execute({userId:user,cli:"dws",argv:["chat","thread","get"],signal:new AbortController().signal,deadlineAt:Date.now()+5000,runTag:`native-${randomUUID()}`,runScope:pluginRunScope(store,user)});
          expect(native.status).toBe("completed");expect(native.stdout).toContain('"success":true');
        } finally {await runtime.shutdown();}
        if(mode==="live-revoke") {
          const revoked=store.beginRevoke(user,"dws");await listening;
          expect(()=>store.finishRevoke(user,"dws",revoked.generation)).not.toThrow();
          return;
        }
      } finally {controller.abort();await listening;}
      writeFileSync(join(dirs.home,"windows"),"");
      const rotating=createManagedTwinListener(store,managed,user,async()=>false,{windowMs:700});await rotating.reconcile();
      const rotationUntil=Date.now()+5000;
      while(readFileSync(join(dirs.home,"windows"),"utf8").trim().split("\n").filter(Boolean).length<2 && Date.now()<rotationUntil)await Bun.sleep(20);
      expect(readFileSync(join(dirs.home,"windows"),"utf8").trim().split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(2);
      expect(rotating.status()).toMatchObject({coverage:"uncertain"});await rotating.stop();
      unlinkSync(join(dirs.home,"hold"));
      writeFileSync(join(dirs.home,"failure"),"1");const failures=[];
      for await(const record of new ManagedTwinDwsPort(store,managed).listen(identity,["room"],new AbortController().signal)) failures.push(record);
      expect(failures).toContainEqual({type:"error",reason:"personal_subscription_terminal_hold",retryable:false});unlinkSync(join(dirs.home,"failure"));
      writeFileSync(join(dirs.home,"burst"),"1");const saturated=[];
      for await(const record of new ManagedTwinDwsPort(store,managed).listen(identity,["room"],new AbortController().signal)) saturated.push(record);
      expect(saturated).toContainEqual({type:"error",reason:"coverage_uncertain_output_saturated"});unlinkSync(join(dirs.home,"burst"));
      const orphan=store.claimTwinStream(user,generation), orphanClaim=orphan.groups[0]!.claim, orphanCapture=store.claimPluginResources(orphanClaim)!;
      const runtime=new agentRun.ProcessControlService();let actual:ReturnType<typeof runtime.wait>|undefined;
      const supervisor={start:(options:Parameters<typeof runtime.start>[0])=>{const started=runtime.start(options);actual=runtime.wait(started.process_id,{run_id:options.run_id});return started;},
        wait:()=>actual!.then(()=>{throw Error("synthetic lost supervisor receipt");}),terminate:(id:string,run:string)=>runtime.terminate(id,run),processGroupId:(id:string)=>runtimeProcessGroupId(runtime,id)};
      const orphanHost=mode==="normal"?new PluginCommandHost(store,{verifyTwinContract:()=>true,processHost:new PersonalProcessHost({store,assertReady:()=>{},supervisor})}):managed.host;
      const launch=await orphanHost.prepare({userId:user,pluginId:"dws",generation,claim:orphanClaim,selection:orphanCapture.selection,config:{...orphanCapture.config},identity:{subjectId:"person",organizationId:"org",displayName:"Alice"},purpose:"twin_stream",signal:new AbortController().signal,deadline:Date.now()+5000,argv:["event","consume","user_im_message_receive_group","--group","room","--flatten"]});
      let sawReady=false;
      const closed=await orphanHost.runPrepared(launch,()=>store.armTwinStream(orphanClaim,generation),(stream,chunk)=>{if(stream==="stderr" && chunk.includes("subscribe_id=group"))sawReady=true;});
      expect(closed.cleanup).toBe(mode==="normal"?"pending":"confirmed");expect(sawReady).toBe(true);store.recordTwinSubscription(orphanClaim,"group");
      await runtime.shutdown();if(orphanHost!==managed.host)await orphanHost.shutdown();
      const revoked=mode==="revoked" ? store.beginRevoke(user,"dws") : null;
      const restarted=PersonalControlStore.open(root,{isUserEnabled:()=>false});const recovery=createManagedDwsContractHost(restarted);
      try {
        writeFileSync(join(dirs.home,"badcontract"),"1");expect(await recovery.recoverOwner(user,new AbortController().signal)).toEqual({state:"cleanup_pending"});unlinkSync(join(dirs.home,"badcontract"));
        writeFileSync(join(dirs.home,"stopfail"),"1");expect(await recovery.recoverOwner(user,new AbortController().signal)).toEqual({state:"cleanup_pending"});unlinkSync(join(dirs.home,"stopfail"));
        expect(await recovery.recoverOwner(user,new AbortController().signal)).toEqual({state:"recovered"});
        expect(existsSync(join(dirs.home,"version-calls"))).toBe(false);
      }
      finally {await recovery.host.shutdown();restarted.close();}
      if(revoked) expect(()=>store.finishRevoke(user,"dws",revoked.generation)).not.toThrow();
      else {
        const afterRecovery=store.claimTwinStream(user,generation);store.releaseTwinStream(afterRecovery);
        writeFileSync(join(dirs.home,"missing"),"1");
        const missing=(async()=>{for await(const _record of new ManagedTwinDwsPort(store,managed).listen(identity,["room"],new AbortController().signal)) {/* Drain until closure. */}})();
        await expect(missing).rejects.toThrow("cleanup_pending");
        expect(()=>store.claimTwinStream(user,generation)).toThrow();
        const missingStore=PersonalControlStore.open(root,{isUserEnabled:()=>false}),missingRecovery=createManagedDwsContractHost(missingStore);
        try {expect(await missingRecovery.recoverOwner(user,new AbortController().signal)).toEqual({state:"cleanup_pending"});}finally{await missingRecovery.host.shutdown();missingStore.close();}
      }
    }
  } finally {await managed.host.shutdown(); store.close(); removeAccountTestRoot(root);}
},30_000);

test("self mapping requires the exact subject and a unique returned open identity",()=>{
  expect(parseSelfOpenId('{"result":[{"userId":"person","openDingTalkId":"D1"}]}',"person")).toBe("D1");
  expect(parseSelfOpenId('{"result":[{"userId":"other","openDingTalkId":"D1"}]}',"person")).toBeNull();
  expect(parseSelfOpenId('{"result":[{"userId":"person","openDingTalkId":"D1"},{"userId":"person","openDingTalkId":"D2"}]}',"person")).toBeNull();
  expect(parseSelfOpenId('{"result":[{"userId":"person"}]}',"person")).toBeNull();
  expect(parseSelfOpenId('{"result":[{"userId":"person","openDingTalkId":"D1","openDingtalkId":"D2"}]}',"person")).toBeNull();
  expect(parseSelfOpenId('{"result":[{"userId":"person","openDingTalkId":" D1 "}]}',"person")).toBe("D1");
});

test("version is accepted only as a previously recorded cleanup metadata intent, never issued by a new twin",async()=>{
  const {DWS_RECORDED_CLEANUP_PROBES,isDwsTwinContractProbe}=await import("../src/accounts/personal-tools/digital-twin/contract-probes.ts");
  expect(isDwsTwinContractProbe(["version"])).toBe(false);
  expect(DWS_RECORDED_CLEANUP_PROBES).toContainEqual(["version"]);
  for(const argv of [["version","--profile","other"],["event","stop","--all"],["auth","print-token"]]) {
    expect(isDwsTwinContractProbe(argv)).toBe(false);
    expect(DWS_RECORDED_CLEANUP_PROBES.map(item=>JSON.stringify(item))).not.toContain(JSON.stringify(argv));
  }
});
