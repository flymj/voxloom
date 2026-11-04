import {ManagedTwinDwsPort} from '../src/accounts/personal-tools/digital-twin/managed-port.ts';
import {createManagedDwsContractHost} from '../src/accounts/personal-tools/digital-twin/managed-contract.ts';
import {test,expect} from 'bun:test';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID,createHash} from 'node:crypto';
import {PersonalControlStore} from '../src/accounts/personal-tools/control-store.ts';
import {bootstrapBuiltinPlugins} from '../src/plugins/builtin-packages.ts';
import {removeAccountTestRoot} from './helpers/plugin-account.ts';
import {createPersonalCredentialDirs} from '../src/accounts/personal-tools/credential-dirs.ts';
import {PluginCommandHost} from '../src/plugins/command-host.ts';
import {historyArgv} from '../src/accounts/personal-tools/digital-twin/history-parser.ts';
test('history scope binds exact opted-in group/window and loses ongoing authority on revoke',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'history-auth-'))),binary=join(root,'dws'),script='#!/bin/sh\nprintf \"%s\\n\" \"$*\"\nexit 0\n';writeFileSync(binary,script);chmodSync(binary,0o700);
 const s=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111';try{
 bootstrapBuiltinPlugins(s,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash('sha256').update(script).digest('hex')});s.installations().setInstalled(owner,'dws',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});const auth=s.claimProvider(owner,'dws','auth'),{generation}=s.beginCandidate(auth,'login'),principal={subjectId:'person',organizationId:'org',displayName:'Self'};s.activateCandidate(auth,'login',generation,principal,[{id:'dws',ready:true,reason:null}]);s.releaseClaim(auth);createPersonalCredentialDirs(root).ensureGenerationDir(owner,'dws',generation);
 const identity={ownerAccountId:owner,subjectId:'person',organizationId:'org',generation},t=s.digitalTwins();t.saveConfig(owner,{agentId:'agent',identity},0);t.saveConfig(owner,{agentId:'agent',identity,enabled:true},1);const[c]=t.saveCandidates(identity,[{conversationId:'room',name:'Room'}],Date.now());let[g]=t.selectGroups(identity,[c!.id],Date.now());g=t.updateGroup(owner,g!.id,{enabled:true,selfTriggerEnabled:true,hostExecutionAuthorized:true},g!.revision);const w=t.selfCatchup().prepare(owner,g.id,Date.now())!;const streams=s.claimTwinStream(owner,generation);const beside=s.claimProvider(owner,'dws','health');s.releaseClaim(beside);const schema=s.claimTwinHistory(w,'schema');s.assertTwinHistoryLaunch(schema,owner,generation,principal,['schema','--cli-path','chat +chat-messages','--compact']);s.releaseClaim(schema);const claim=s.claimTwinHistory(w);s.assertTwinHistoryLaunch(claim,owner,generation,principal,historyArgv(w));expect(()=>s.assertTwinHistoryLaunch(claim,owner,generation,principal,historyArgv({...w,conversationId:'other'}))).toThrow();const host=new PluginCommandHost(s,{verifyTwinContract:()=>true});const capture=s.claimPluginResources(claim)!;const launch=await host.prepare({userId:owner,pluginId:'dws',generation,claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:'twin_history',signal:new AbortController().signal,deadline:Date.now()+5000,argv:historyArgv(w)});const result=await host.runPrepared(launch,()=>s.armTwinHistory(claim,generation));expect(result.cleanup).toBe('confirmed');expect(result.authority).toBe('valid');expect(result.stdout).toContain('--profile org:person chat +chat-messages --group room');await host.shutdown();const intent=s.armTwinHistory(claim,generation);t.updateGroup(owner,g.id,{selfTriggerEnabled:false},g.revision);expect(()=>s.assertTwinHistoryLaunch(claim,owner,generation,principal,historyArgv(w))).toThrow();expect(()=>s.armTwinHistory(claim,generation)).toThrow();expect(intent).toBeDefined();
 }finally{s.close();removeAccountTestRoot(root);}
});
test('managed history schema and baseline run beside both stream claims without health bypass',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'history-streams-'))),binary=join(root,'dws');
 const script=`#!/usr/bin/python3
import json,sys
args=sys.argv[1:]
if 'schema' in args:
 print(json.dumps({'cli_path':'chat +chat-messages','availability':'available','effect':'read','parameters':{**{k:{'type':'string'} for k in ['group','start','end']},'order':{'type':'string','enum':['asc','desc']},'page-all':{'type':'boolean'},'page-limit':{'type':'integer'},'max-items':{'type':'integer'}}}))
else:
 print(json.dumps({'contractVersion':'im.message-list.v1','count':0,'messages':[],'complete':True,'paginationKnown':True,'hasMore':False,'partial':False,'truncated':False,'truncatedByPageLimit':False,'truncatedByResultLimit':False,'failedCount':0,'failures':[],'pagesFetched':1,'queryRange':{'startTime':args[args.index('--start')+1],'endTime':args[args.index('--end')+1],'order':'asc','semantics':'[start,end)'}}))
`;
 writeFileSync(binary,script);chmodSync(binary,0o700);const s=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111',host=new PluginCommandHost(s,{verifyTwinContract:()=>true});
 try{bootstrapBuiltinPlugins(s,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash('sha256').update(script).digest('hex')});s.installations().setInstalled(owner,'dws',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});const auth=s.claimProvider(owner,'dws','auth'),{generation}=s.beginCandidate(auth,'login');s.activateCandidate(auth,'login',generation,{subjectId:'person',organizationId:'org',displayName:'Self'},[{id:'dws',ready:true,reason:null}]);s.releaseClaim(auth);createPersonalCredentialDirs(root).ensureGenerationDir(owner,'dws',generation);
 const identity={ownerAccountId:owner,subjectId:'person',organizationId:'org',generation},t=s.digitalTwins();t.saveConfig(owner,{agentId:'agent',identity},0);t.saveConfig(owner,{agentId:'agent',identity,enabled:true},1);const[c]=t.saveCandidates(identity,[{conversationId:'room',name:'Room'}],Date.now());const[g]=t.selectGroups(identity,[c!.id],Date.now());t.updateGroup(owner,g!.id,{enabled:true,selfTriggerEnabled:true,hostExecutionAuthorized:true},g!.revision);const streams=s.claimTwinStream(owner,generation);expect(streams.groups).toHaveLength(1);const beside=s.claimProvider(owner,'dws','health');s.releaseClaim(beside);
 const managed={host,probeDetailed:async()=>({ok:true}),resolveSelf:async()=> 'self',selfMatchesSelection:()=>true} as unknown as ReturnType<typeof createManagedDwsContractHost>;
 const port=new ManagedTwinDwsPort(s,managed),cursor=t.selfCatchup(),baseline=cursor.prepare(owner,g!.id)!;const first=await port.history(baseline,new AbortController().signal);cursor.commitBaseline(baseline,first.selfMessageIds);expect(cursor.status(owner)[0]!.state).toBe('active');await Bun.sleep(1100);const w=cursor.prepare(owner,g!.id)!;const second=await port.history(w,new AbortController().signal);cursor.commit(w,second.records,second.self,1);expect(cursor.status(owner)[0]!.through).toBe(w.to);expect(s.hasTwinStreamOwner(owner)).toBe(true);
 }finally{await host.shutdown();s.close();removeAccountTestRoot(root);}
});

test('managed cold probe emits retryable startup timeout only after actual process timeout and cleanup',async()=>{
 const {TwinStartupTimeout}=await import('../src/accounts/personal-tools/digital-twin/startup-failure.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-probe-timeout-'))),binary=join(root,'dws'),script='#!/bin/sh\nexec sleep 30\n';writeFileSync(binary,script);chmodSync(binary,0o700);
 const s=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111',managed=createManagedDwsContractHost(s);
 try{bootstrapBuiltinPlugins(s,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash('sha256').update(script).digest('hex')});s.installations().setInstalled(owner,'dws',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});const auth=s.claimProvider(owner,'dws','auth'),{generation}=s.beginCandidate(auth,'login');s.activateCandidate(auth,'login',generation,{subjectId:'person',organizationId:'org',displayName:'Self'},[{id:'dws',ready:true,reason:null}]);s.releaseClaim(auth);createPersonalCredentialDirs(root).ensureGenerationDir(owner,'dws',generation);
 const identity={ownerAccountId:owner,subjectId:'person',organizationId:'org',generation};await expect(managed.resolveSelf(identity,new AbortController().signal)).rejects.toBeInstanceOf(TwinStartupTimeout);
 // Successful acquisition proves the timed-out probe left no occupied claim or unconfirmed child.
 const next=s.claimProvider(owner,'dws','health');s.releaseClaim(next);expect(s.hasTwinStreamOwner(owner)).toBe(false);
 }finally{await managed.host.shutdown();s.close();removeAccountTestRoot(root);}
},30_000);
test('instance batch claim binds covered physical range and current member authority',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'history-instance-auth-'))),binary=join(root,'dws'),script='#!/bin/sh\nexit 0\n';writeFileSync(binary,script);chmodSync(binary,0o700);const s=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111';
 try{bootstrapBuiltinPlugins(s,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash('sha256').update(script).digest('hex')});s.installations().setInstalled(owner,'dws',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});const auth=s.claimProvider(owner,'dws','auth'),{generation}=s.beginCandidate(auth,'login'),principal={subjectId:'person',organizationId:'org',displayName:'Self'};s.activateCandidate(auth,'login',generation,principal,[{id:'dws',ready:true,reason:null}]);s.releaseClaim(auth);createPersonalCredentialDirs(root).ensureGenerationDir(owner,'dws',generation);
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation},instances=s.twinInstances(()=>true),t=instances.create(owner,{name:'B',agentId:'agent',identity,defaultAliases:['b']}),[c]=instances.saveCandidates(owner,t.id,[{conversationId:'room',name:'Room'}],Date.now()),[g]=instances.selectGroups(owner,t.id,[c!.id],Date.now());instances.updateGroupRouting(owner,t.id,g!.id,1,{enabled:true,selfTriggerEnabled:true,hostExecutionAuthorized:true});instances.update(owner,t.id,1,{enabled:true});const cursor=s.twinInstanceCatchup(),window=cursor.prepare(owner,g!.id,Date.now())!;
 expect(()=>s.claimTwinInstanceHistory(window,window.from-1,window.to)).toThrow();const claim=s.claimTwinInstanceHistory(window,window.from,window.to);s.assertTwinHistoryLaunch(claim,owner,generation,principal,historyArgv(window));expect(()=>s.assertTwinHistoryLaunch(claim,owner,generation,principal,historyArgv({...window,conversationId:'other'}))).toThrow();instances.updateGroupRouting(owner,t.id,g!.id,2,{selfTriggerEnabled:false});expect(()=>s.assertTwinHistoryLaunch(claim,owner,generation,principal,historyArgv(window))).toThrow();s.releaseClaim(claim);
 }finally{s.close();removeAccountTestRoot(root);}
});
test('claim matrix: resident twin stream shares the provider with health while operation, auth and a second stream stay exclusive',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'claim-matrix-'))),binary=join(root,'dws'),script='#!/bin/sh\nexit 0\n';writeFileSync(binary,script);chmodSync(binary,0o700);const s=PersonalControlStore.open(root,{isUserEnabled:()=>true}),owner='11111111-1111-4111-8111-111111111111';
 try{bootstrapBuiltinPlugins(s,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash('sha256').update(script).digest('hex')});s.installations().setInstalled(owner,'dws',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});const auth=s.claimProvider(owner,'dws','auth'),{generation}=s.beginCandidate(auth,'login');s.activateCandidate(auth,'login',generation,{subjectId:'person',organizationId:'org',displayName:'Self'},[{id:'dws',ready:true,reason:null}]);s.releaseClaim(auth);createPersonalCredentialDirs(root).ensureGenerationDir(owner,'dws',generation);
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation},t=s.digitalTwins();t.saveConfig(owner,{agentId:'agent',identity},0);t.saveConfig(owner,{agentId:'agent',identity,enabled:true},1);const[c]=t.saveCandidates(identity,[{conversationId:'room',name:'Room'}],Date.now());const[g]=t.selectGroups(identity,[c!.id],Date.now());t.updateGroup(owner,g!.id,{enabled:true,selfTriggerEnabled:true},g!.revision);
 const streams=s.claimTwinStream(owner,generation);
 const beside=s.claimProvider(owner,'dws','health');s.releaseClaim(beside);
 const op=s.claimProvider(owner,'dws','operation');s.releaseClaim(op);
 expect(()=>s.claimProvider(owner,'dws','auth')).toThrow();
 expect(()=>s.claimTwinStream(owner,generation)).toThrow();
 s.releaseTwinStream(streams);
 const held=s.claimProvider(owner,'dws','health');
 const again=s.claimTwinStream(owner,generation);s.releaseTwinStream(again);
 s.releaseClaim(held);
 const heldOp=s.claimProvider(owner,'dws','operation');
 const besideOp=s.claimTwinStream(owner,generation);s.releaseTwinStream(besideOp);
 s.releaseClaim(heldOp);
 const heldAuth=s.claimProvider(owner,'dws','auth');
 expect(()=>s.claimTwinStream(owner,generation)).toThrow();
 s.releaseClaim(heldAuth);
 }finally{s.close();removeAccountTestRoot(root);}
});
