import {expect,test} from 'bun:test';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Database} from 'bun:sqlite';
import {PersonalControlStore} from '../src/accounts/personal-tools/control-store.ts';
import {PersonalToolsService} from '../src/accounts/personal-tools/service.ts';
import {TwinHost} from '../src/accounts/personal-tools/digital-twin/composition.ts';
import {ManagedTwinDwsPort} from '../src/accounts/personal-tools/digital-twin/managed-port.ts';
import {TwinStartupTimeout} from '../src/accounts/personal-tools/digital-twin/startup-failure.ts';
import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import {resolvePaths} from '../src/config/paths.ts';
import {prepareAccountTenant} from '../src/accounts/tenant-layout.ts';
import {Registry} from '../src/storage/registry.ts';

function seedEnabledAgent(root:string,owner:string){const paths=prepareAccountTenant(resolvePaths(root),owner).paths,registry=Registry.open(paths.registryDb);try{return registry.createAgent({displayName:'Twin Agent',modelId:'fixture.model',knowloomKbs:[]});}finally{registry.close();}}

test('a retryable stream failure reconnects without duplicate listeners',async()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-host-reconnect-'))),owner='11111111-1111-4111-8111-111111111111';
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation:1};
 const control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const definition=seedEnabledAgent(path,owner),service=new PersonalToolsService({platformRoot:path,isUserEnabled:()=>true,nativeCliOwner:()=>owner,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:['dws.doc.search']}),execution:{paths:resolvePaths(path),executor:{mode:'local',link:()=>({isLive:()=>true} as never),boundaryVerified:()=>true}}});
 const host=new TwinHost(control,{admitDigitalTwinInstanceTask:service.admitDigitalTwinInstanceTask.bind(service),twinAdmissionPort:service.twinAdmissionPort.bind(service)},{list:()=>[{ownerAccountId:owner,agentId:definition.agentId,revision:definition.revision,kind:'local'}]});
 const original=ManagedTwinDwsPort.prototype.listen;let listeners=0,ready!:()=>void;
 const reconnected=new Promise<void>(resolve=>{ready=resolve;});
 try{
  installBuiltinFixture(control,owner,'dws');const claim=control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);
  control.activateCandidate(claim,attempt,candidate.generation,{subjectId:'person',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);control.releaseClaim(claim);
  const instances=control.twinInstances(()=>true),twin=instances.create(owner,{name:'Reconnect',agentId:definition.agentId,identity,defaultAliases:['helper']});
  const [candidateGroup]=instances.saveCandidates(owner,twin.id,[{conversationId:'room',name:'Room'}],Date.now());
  const [group]=instances.selectGroups(owner,twin.id,[candidateGroup!.id],Date.now());
  instances.updateGroupRouting(owner,twin.id,group!.id,1,{enabled:true,hostExecutionAuthorized:true,replyMode:'approval'});
  instances.update(owner,twin.id,1,{enabled:true});
  (host as any).managed.resolveSelf=async()=> 'self';
  ManagedTwinDwsPort.prototype.listen=async function*(_identity,_groups,signal){listeners++;if(listeners===1){yield {type:'error' as const,reason:'stream_bus_unavailable',retryable:true};return;}yield {type:'ready' as const};ready();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));};
  await host.start();
  expect(listeners).toBe(1);
  await new Promise(resolve=>setTimeout(resolve,1100));
  await (host as any).tick();
  await reconnected;
  expect(listeners).toBe(2);
  expect((await host.status(owner)).state).toBe('ready');
  await (host as any).tick();
  expect(listeners).toBe(2);
 }finally{await host.stop();host.close();control.close();ManagedTwinDwsPort.prototype.listen=original;removeBuiltinFixture(path);rmSync(path,{recursive:true,force:true});}
});
test.each(['terminal_hold', 'cleanup_pending'] as const)('listener %s does not strand an admitted task or bypass its send permit', async failure => {
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-host-held-delivery-'))),owner='11111111-1111-4111-8111-111111111111';
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation:1};
 const control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const definition=seedEnabledAgent(path,owner),service=new PersonalToolsService({platformRoot:path,isUserEnabled:()=>true,nativeCliOwner:()=>owner,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:['dws.doc.search']}),execution:{paths:resolvePaths(path),executor:{mode:'local',link:()=>({isLive:()=>true} as never),boundaryVerified:()=>true}}});
 const agents={list:()=>[{ownerAccountId:owner,agentId:definition.agentId,revision:definition.revision,kind:'local'}]};
 let completed=false,listeners=0,failStream!:()=>void;
 const streamFailure=new Promise<void>(resolve=>{failStream=resolve;});
 const facade={admitDigitalTwinInstanceTask:service.admitDigitalTwinInstanceTask.bind(service),twinAdmissionPort:(user:string,list:typeof agents)=>{
  const port=service.twinAdmissionPort(user,list);
  return {...port,isResultCurrent:()=>completed,result:async()=>completed?{status:'completed' as const,text:'answer'}:{status:'running' as const,text:null}};
 }};
 const host=new TwinHost(control,facade,agents),originalListen=ManagedTwinDwsPort.prototype.listen,originalSend=ManagedTwinDwsPort.prototype.send;
 const sent:Array<{owner:string;conversationId:string;text:string}>=[];
 try {
  installBuiltinFixture(control,owner,'dws');const claim=control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);
  control.activateCandidate(claim,attempt,candidate.generation,{subjectId:'person',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);control.releaseClaim(claim);
  const instances=control.twinInstances(()=>true),twin=instances.create(owner,{name:'Held listener',agentId:definition.agentId,identity,defaultAliases:['helper']});
  const [candidateGroup]=instances.saveCandidates(owner,twin.id,[{conversationId:'room',name:'Room'}],Date.now());
  const [group]=instances.selectGroups(owner,twin.id,[candidateGroup!.id],Date.now());
  instances.updateGroupRouting(owner,twin.id,group!.id,1,{enabled:true,hostExecutionAuthorized:true,replyMode:'automatic'});
  instances.update(owner,twin.id,1,{enabled:true});
  (host as any).managed.resolveSelf=async()=> 'self';
  ManagedTwinDwsPort.prototype.listen=async function*(){
   listeners++;yield {type:'ready' as const};
   yield {type:'message' as const,conversationId:'room',messageId:'question',senderId:'member',text:'@helper task'};
   await streamFailure;
   if(failure==='cleanup_pending')throw Error('cleanup_pending');
   yield {type:'error' as const,reason:'personal_subscription_terminal_hold',retryable:false};
  };
  ManagedTwinDwsPort.prototype.send=async function(current,input){
   const permit=(this as any).sendPermits?.acquire({identity:current,input});
   if(!permit?.isCurrent())throw Error('unauthorized');
   sent.push({owner:current.ownerAccountId,conversationId:input.conversationId,text:input.text});
   return {status:'accepted',messageId:'answer-id'};
  };
  await host.start();
  const db=new Database(join(path,'control/personal-tools.sqlite'));
  try {
   let taskId:string|undefined;
   for(let attempt=0;attempt<100&&!taskId;attempt++){
    // The transport fixture has no history service; supply its completed coverage fact.
    db.query("UPDATE twin_instance_catchup SET state='active',reason=NULL,through_ms=?").run(Date.now());
    await (host as any).tick();
    taskId=db.query<{task_id:string},[]>('SELECT task_id FROM twin_instance_active').get()?.task_id;
    if(!taskId)await Bun.sleep(50);
   }
   expect(taskId).toBeDefined();
   failStream();
   const shared=(host as any).owners.get(owner).shared;
   for(let attempt=0;attempt<100&&!shared.cleanupPending;attempt++)await Bun.sleep(5);
   expect(shared.cleanupPending).toBe(true);
   const source={taskId:taskId!,runRound:0,sourceSeq:0};
   service.runEventLog.appendBatch(taskId!,owner,true,[{source,event:{kind:'body.commit',outputId:'result',text:'answer'}},{source,event:{kind:'terminal',code:'completed',resultOutputId:'result'}}],'completed');
   completed=true;
   await (host as any).tick();await (host as any).tick();
   expect(sent).toEqual([{owner,conversationId:'room',text:'answer'}]);
   expect(db.query('SELECT * FROM twin_instance_active').all()).toEqual([]);
   expect(listeners).toBe(1);
   expect(shared.cleanupPending).toBe(true);
   expect((await host.status(owner)).state).toBe('degraded');
  } finally {db.close();}
 } finally {
  failStream();
  try {await host.stop();} catch(error) {expect((error as Error).message).toBe('cleanup_pending');}
  host.close();service.close();control.close();ManagedTwinDwsPort.prototype.listen=originalListen;ManagedTwinDwsPort.prototype.send=originalSend;removeBuiltinFixture(path);rmSync(path,{recursive:true,force:true});
 }
},15_000);
test('one shared physical listener routes one message to two instance tasks',async()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-host-multi-'))),owner='11111111-1111-4111-8111-111111111111';
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation:1};
 const control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const definition=seedEnabledAgent(path,owner),service=new PersonalToolsService({platformRoot:path,isUserEnabled:()=>true,nativeCliOwner:()=>owner,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:['dws.doc.search']}),execution:{paths:resolvePaths(path),executor:{mode:'local',link:()=>({isLive:()=>true} as never),boundaryVerified:()=>true}}});
 const agents={list:()=>[{ownerAccountId:owner,agentId:definition.agentId,revision:definition.revision,kind:'local'}]};
 let ready=false;
 const facade={admitDigitalTwinInstanceTask:service.admitDigitalTwinInstanceTask.bind(service),twinAdmissionPort:(user:string,list:typeof agents)=>{const port=service.twinAdmissionPort(user,list);return {...port,isResultCurrent:()=>ready,result:async()=>ready?{status:'completed' as const,text:'answer'}:{status:'running' as const,text:null}};}};
 const host=new TwinHost(control,facade,agents);const original=ManagedTwinDwsPort.prototype.listen,originalSend=ManagedTwinDwsPort.prototype.send;let listeners=0;const sent:string[]=[];const ids:string[]=[];let emitSecond!:()=>void;const second=new Promise<void>(resolve=>{emitSecond=resolve;});
 try{
  installBuiltinFixture(control,owner,'dws');const claim=control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:'person',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);control.releaseClaim(claim);
  const instances=control.twinInstances(()=>true);
  for(const alias of ['a','b']){const instance=instances.create(owner,{name:alias,agentId:definition.agentId,identity,defaultAliases:[alias]});ids.push(instance.id);const [c]=instances.saveCandidates(owner,instance.id,[{conversationId:'room',name:'Room'}],Date.now());const [group]=instances.selectGroups(owner,instance.id,[c!.id],Date.now());instances.updateGroupRouting(owner,instance.id,group!.id,1,{enabled:true,hostExecutionAuthorized:true,replyMode:'automatic'});instances.update(owner,instance.id,1,{enabled:true});}
  let probes=0;(host as any).managed.resolveSelf=async()=>{if(++probes===1)throw new TwinStartupTimeout();return 'self';};
  ManagedTwinDwsPort.prototype.listen=async function*(_identity,groups,signal){listeners++;expect(groups).toEqual(['room']);yield {type:'message',conversationId:'room',messageId:'m',senderId:'member',text:'@a @b task'};await second;if(!signal.aborted)yield {type:'message',conversationId:'room',messageId:'auto1',senderId:'self',text:'answer',replyToMessageId:'m'};if(!signal.aborted)yield {type:'message',conversationId:'room',messageId:'m2',senderId:'member',text:'@b next'};if(!signal.aborted)await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));};
  ManagedTwinDwsPort.prototype.send=async function(identity,input){const permit=(this as any).sendPermits?.acquire({identity,input});if(!permit?.isCurrent())throw Error('unauthorized');sent.push(input.conversationId);return {status:'accepted',messageId:`auto${sent.length}`};};
  await host.start();expect(probes).toBe(2);
  const db=new Database(join(path,'control/personal-tools.sqlite'));
  try{let count=0;for(let i=0;i<100;i++){/* This stream-only fixture supplies a completed history coverage fact. */db.query("UPDATE twin_instance_catchup SET state='active',reason=NULL,through_ms=?").run(Date.now());count=(db.query<{n:number},[]>('SELECT count(*) AS n FROM twin_instance_active').get()!).n;if(count===2)break;await Bun.sleep(50);}expect(count).toBe(2);expect(listeners).toBe(1);expect(db.query('SELECT DISTINCT twin_id FROM twin_instance_active').all()).toHaveLength(2);
   for(const {task_id:taskId} of db.query<{task_id:string},[]>('SELECT task_id FROM twin_instance_active').all()){const source={taskId,runRound:0,sourceSeq:0};service.runEventLog.appendBatch(taskId,owner,true,[{source,event:{kind:'body.commit',outputId:'result',text:'answer'}},{source,event:{kind:'terminal',code:'completed',resultOutputId:'result'}}],'completed');}
   ready=true;for(let i=0;i<60&&sent.length<2;i++)await Bun.sleep(50);expect(sent).toEqual(['room','room']);
   instances.update(owner,ids[0]!,2,{enabled:false});await host.instanceChanged(owner,ids[0]!);expect(listeners).toBe(1);ready=false;emitSecond();for(let i=0;i<100;i++){db.query("UPDATE twin_instance_catchup SET state='active',reason=NULL,through_ms=?").run(Date.now());if((db.query<{n:number},[]>('SELECT count(*) AS n FROM personal_requests').get()!).n===3)break;await Bun.sleep(50);}expect((db.query<{n:number},[]>('SELECT count(*) AS n FROM personal_requests').get()!).n).toBe(3);expect(listeners).toBe(1);expect(db.query('SELECT * FROM twin_owner_replies').all()).toEqual([]);
  }
  finally{db.close();}
 }finally{emitSecond();await host.stop();host.close();service.close();control.close();ManagedTwinDwsPort.prototype.listen=original;ManagedTwinDwsPort.prototype.send=originalSend;removeBuiltinFixture(path);}
},15_000);

test('host shutdown aborts and joins in-flight self discovery',async()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-host-self-stop-'))),owner='11111111-1111-4111-8111-111111111111';
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation:1},control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const agents={list:()=>[{ownerAccountId:owner,agentId:'agent',revision:1,kind:'local'}]};
 const host=new TwinHost(control,{twinAdmissionPort:()=>({admit:async()=>{throw Error('unused');},cancel:async()=>{},result:async()=>({status:'running',text:null})})},agents);
 let release!:(value:string|null)=>void,seenAbort=false,entered!:()=>void;const begun=new Promise<void>(resolve=>{entered=resolve;});
 try{
  installBuiltinFixture(control,owner,'dws');const claim=control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:'person',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);control.releaseClaim(claim);
  const instances=control.twinInstances(()=>true),instance=instances.create(owner,{name:'A',agentId:'agent',identity,defaultAliases:['a']});const [c]=instances.saveCandidates(owner,instance.id,[{conversationId:'room',name:'Room'}],Date.now());const [group]=instances.selectGroups(owner,instance.id,[c!.id],Date.now());instances.updateGroupRouting(owner,instance.id,group!.id,1,{enabled:true});instances.update(owner,instance.id,1,{enabled:true});
  (host as any).managed.resolveSelf=async(_identity:unknown,signal:AbortSignal)=>new Promise<string|null>(resolve=>{release=resolve;signal.addEventListener('abort',()=>{seenAbort=true;},{once:true});entered();});
  const starting=host.start();await begun;let stopped=false;const stopping=host.stop().then(()=>{stopped=true;});await Bun.sleep(20);expect(seenAbort).toBe(true);expect(stopped).toBe(false);release(null);await starting;await stopping;expect(stopped).toBe(true);
 }finally{host.close();control.close();removeBuiltinFixture(path);}
});

test('host retry rejects a same-owner evaluation from another twin without mutation',async()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-host-retry-scope-'))),owner='11111111-1111-4111-8111-111111111111';
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation:1},control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const agents={list:()=>[{ownerAccountId:owner,agentId:'agent',revision:1,kind:'local'}]};
 const host=new TwinHost(control,{twinAdmissionPort:()=>({admit:async()=>{throw Error('unused');},cancel:async()=>{},result:async()=>({status:'running',text:null})})},agents,undefined,[],{complete:async()=>'{"decision":"ignore","reason":"ordinary"}'});
 const original=ManagedTwinDwsPort.prototype.listen;
 try{
  installBuiltinFixture(control,owner,'dws');const claim=control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:'person',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);control.releaseClaim(claim);
  const instances=control.twinInstances(()=>true),ids:string[]=[],groups=[];
  for(const alias of ['a','b']){const twin=instances.create(owner,{name:alias,agentId:'agent',identity,defaultAliases:[alias]});ids.push(twin.id);const [c]=instances.saveCandidates(owner,twin.id,[{conversationId:'room',name:'Room'}],Date.now());const [selected]=instances.selectGroups(owner,twin.id,[c!.id],Date.now());const group=instances.updateGroupRouting(owner,twin.id,selected!.id,1,{enabled:true,hostExecutionAuthorized:true,instructions:`${alias} monitor`,monitorEnabled:true,monitorAction:'prompt'});groups.push(group);instances.update(owner,twin.id,1,{enabled:true});}
  (host as any).managed.resolveSelf=async()=> 'self';
  ManagedTwinDwsPort.prototype.listen=async function*(_identity,_groups,signal){yield {type:'ready' as const};await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));};
  await host.start();
  const store=control.twinMonitorStore(()=>1),event={type:'message' as const,conversationId:'room',messageId:'other-twin-overflow',senderId:'member',text:'incident'};
  const evaluation=store.enqueue(groups[1]!,event,Date.now());store.skip(groups[1]!,event,'overflow','evaluation_overflow',Date.now());
  const before=store.get(evaluation.evaluationId);
  await expect(host.instanceMonitorRetry(owner,ids[0]!,evaluation.evaluationId)).rejects.toThrow();
  expect(store.get(evaluation.evaluationId)).toEqual(before);
 }finally{await host.stop();host.close();control.close();ManagedTwinDwsPort.prototype.listen=original;removeBuiltinFixture(path);rmSync(path,{recursive:true,force:true});}
});

test('monitor handoff observes new messages while the previous evaluation is stopping',async()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-monitor-handoff-'))),owner='11111111-1111-4111-8111-111111111111';
 const identity={ownerAccountId:owner,organizationId:'org',subjectId:'person',generation:1},control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const agents={list:()=>[{ownerAccountId:owner,agentId:'agent',revision:1,kind:'local'}]};
 let oldEvaluationId='',newEvaluationId='',oldCalls=0,newCalls=0,releaseOld!:()=>void,oldStarted!:()=>void,emitNew!:()=>void;
 const oldGate=new Promise<void>(resolve=>{releaseOld=resolve;}),started=new Promise<void>(resolve=>{oldStarted=resolve;}),newGate=new Promise<void>(resolve=>{emitNew=resolve;});
 const facade={twinAdmissionPort:()=>({admit:async()=>{throw Error('unused');},cancel:async()=>{},result:async()=>({status:'running' as const,text:null})}),twinMonitorModel:()=>({agentId:'agent',modelId:'fixture.model',agentRevision:1})};
 const host=new TwinHost(control,facade,agents,undefined,[],{complete:async input=>{
  if(input.requestId===oldEvaluationId&&oldCalls++===0){oldStarted();await oldGate;}
  if(input.requestId===newEvaluationId)newCalls++;
  return '{"decision":"ignore","reason":"ordinary"}';
 }});
 const original=ManagedTwinDwsPort.prototype.listen;let changing:Promise<void>|null=null;
 try{
  installBuiltinFixture(control,owner,'dws');const claim=control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),candidate=control.beginCandidate(claim,attempt);control.activateCandidate(claim,attempt,candidate.generation,{subjectId:'person',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);control.releaseClaim(claim);
  const instances=control.twinInstances(()=>true),twin=instances.create(owner,{name:'Monitor',agentId:'agent',identity,defaultAliases:['helper']});const [c]=instances.saveCandidates(owner,twin.id,[{conversationId:'room',name:'Room'}],Date.now());const [selected]=instances.selectGroups(owner,twin.id,[c!.id],Date.now());const group=instances.updateGroupRouting(owner,twin.id,selected!.id,1,{enabled:true,hostExecutionAuthorized:true,instructions:'incidents',monitorEnabled:true,monitorAction:'prompt'});instances.update(owner,twin.id,1,{enabled:true});
  const {monitorEvaluationId}=await import('../src/accounts/personal-tools/digital-twin/monitor-model.ts');oldEvaluationId=monitorEvaluationId(twin.id,JSON.stringify(identity),'room','old-monitor');newEvaluationId=monitorEvaluationId(twin.id,JSON.stringify(identity),'room','new-monitor');
  (host as any).managed.resolveSelf=async()=> 'self';
  ManagedTwinDwsPort.prototype.listen=async function*(_identity,_groups,signal){yield {type:'ready' as const};yield {type:'message' as const,conversationId:'room',messageId:'old-monitor',senderId:'member',text:'old incident'};await newGate;if(!signal.aborted)yield {type:'message' as const,conversationId:'room',messageId:'new-monitor',senderId:'member',text:'new incident'};await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));};
  await host.start();await started;
  instances.updateGroupRouting(owner,twin.id,group.id,group.revision,{instructions:'changed incidents'});changing=host.instanceChanged(owner,twin.id);emitNew();
  let observed=false;for(let index=0;index<50;index++){if(control.twinMonitorStore().get(newEvaluationId)){observed=true;break;}await Bun.sleep(10);}
  expect(observed).toBe(true);expect(newCalls).toBe(1);expect(control.twinMonitorStore().get(newEvaluationId)).toMatchObject({state:'ignored'});
 }finally{emitNew();releaseOld();if(changing)await changing;await host.stop();host.close();control.close();ManagedTwinDwsPort.prototype.listen=original;removeBuiltinFixture(path);rmSync(path,{recursive:true,force:true});}
});
