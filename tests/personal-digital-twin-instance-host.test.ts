import {test,expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PersonalControlStore} from '../src/accounts/personal-tools/control-store.ts';
import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import {createTwinInstanceHttpHostForTest} from '../src/accounts/personal-tools/digital-twin/instance-host.ts';
const owner='11111111-1111-4111-8111-111111111111';
type KnowledgeReader=(owner:string,ref:{ownerAccountId:string;agentId:string})=>Promise<{agentRevision:number;agentRefs:readonly string[];catalog:{status:'ready'|'partial'|'unavailable';kbs:Array<{ref:string;source:'self'|'provisioned'|'user'|'shared';sourceId:string;label:string;kbId:string;name:string;queryable:boolean;docs:number}>;sourceVersions:Record<string,string>}}>;
const kb=(ref:string)=>({ref,source:ref.includes(':')?'provisioned' as const:'self' as const,sourceId:ref.includes(':')?ref.slice(0,ref.indexOf('/')):'self',label:'知识',kbId:ref.slice(ref.indexOf('/')+1),name:ref,queryable:true,docs:1});
const readyContext=(refs:readonly string[]=['kb_a'],agentRevision=1):Awaited<ReturnType<KnowledgeReader>>=>({agentRevision,agentRefs:[...refs],catalog:{status:'ready',kbs:refs.map(kb),sourceVersions:{self:'v1','p:docs':'v1'}}});
function fixture(resources?:Parameters<typeof createTwinInstanceHttpHostForTest>[3]["resources"],knowledge?:(owner:string,ref:{ownerAccountId:string;agentId:string})=>readonly string[]|null){const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-instance-host-'))),control=PersonalControlStore.open(root,{isUserEnabled:()=>true});installBuiltinFixture(control,owner,'dws');const c=control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),candidate=control.beginCandidate(c,attempt);control.activateCandidate(c,attempt,candidate.generation,{organizationId:'org',subjectId:'person',displayName:'owner'},[{id:'dws',ready:true,reason:null}]);control.releaseClaim(c);const changed:string[]=[];const host={instanceChanged:async(_o:string,id:string)=>{changed.push(id);},instanceDeleted:async(_o:string,id:string)=>{changed.push(id);},instanceCatchupStatus:(_o:string,_id:string):Array<{groupId:string;state:'active'|'initializing';reason:string|null;through:number}>=>[],accountTransportStatus:async()=>({state:'ready' as const,reason:null,coverage:'uncertain' as const,lastEventAt:10}),catalog:async()=>({skills:[] as Array<{name:string;level:'read'|'write'|'high'}>,plugins:[] as Array<{id:string;name:string}>,mcp:[]}),resourcesCurrent:()=>true,prepareForAdmission:async()=>true,noticeTransportCurrent:()=>true,knowledgeContext:undefined as KnowledgeReader|undefined};const agent={ownerAccountId:owner,agentId:'agent',revision:1,kind:'local'};const agents={list:()=>[{...agent}],...(knowledge?{knowledge}:{})};const searches:unknown[]=[];const port=createTwinInstanceHttpHostForTest(control,agents,host,{searchGroups:async(identity,query,signal,twinId)=>{searches.push([identity.ownerAccountId,query,signal.aborted,twinId]);return{candidates:[{conversationId:'room',name:'群'}],complete:true};},...(resources?{resources}:{})});return{control,host,port,agent,agents,changed,searches,async close(){await port.stop();removeBuiltinFixture(root);control.close();rmSync(root,{recursive:true,force:true});}};}
test('plural host creates and searches with actual instance scope without requiring a legacy default',async()=>{const f=fixture();try{const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),b=await f.port.create(owner,{name:'乙',agentId:'agent',defaultAliases:['b']});expect((await f.port.list(owner)).legacyDefaultId).toBeNull();const found=await f.port.search(owner,a.id,'群');expect(f.searches).toEqual([[owner,'群',false,a.id]]);await expect(f.port.selectGroups(owner,b.id,[found.candidates[0]!.id])).rejects.toThrow();const [g]=await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]);expect(g).toMatchObject({twinId:a.id,aliasOverride:null,triggerAliases:['a'],enabled:false});expect(f.changed).toEqual([a.id,b.id,a.id]);}finally{await f.close();}});
test('instance status filters account-level group diagnostics while keeping transport explicitly shared',async()=>{const f=fixture();try{const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});const status=await f.port.status(owner,a.id);expect(status).toMatchObject({state:'ready',transportScope:'account',lastEventAt:10,resourceIssues:[],history:[],catchup:[]});f.host.knowledgeContext=async()=>readyContext();expect(await f.port.catalog(owner,a.id)).toEqual({skills:[],plugins:[],mcp:[],knowledge:{...readyContext(),agentRefs:['kb_a'],selection:{mode:'inherit'},selectedRefs:['kb_a']}});}finally{await f.close();}});
test('enable preflights only this instance and can never enable a foreign Agent',async()=>{const f=fixture();try{const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});expect((await f.port.saveConfig(owner,a.id,{expectedRevision:1,enabled:true})).enabled).toBe(true);await expect(f.port.create(owner,{name:'foreign',agentId:'other',defaultAliases:['x']})).rejects.toThrow();}finally{await f.close();}});
test('port stop fences mutations and joins an accepted resource read before storage closes',async()=>{const f=fixture();try{const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});let release!:(value:any)=>void,entered!:()=>void;const begun=new Promise<void>(r=>entered=r),wait=new Promise<any>(r=>release=r);f.host.catalog=async()=>{entered();return wait;};const reading=f.port.catalog(owner,a.id);await begun;let stopped=false;const closing=f.port.stop().then(()=>{stopped=true;});await Promise.resolve();expect(stopped).toBe(false);await expect(f.port.create(owner,{name:'late',agentId:'agent',defaultAliases:['late']})).rejects.toThrow();release({skills:[],plugins:[],mcp:[]});await expect(reading).rejects.toThrow();await closing;expect(stopped).toBe(true);}finally{await f.close();}});
test('shared resources and confirmation tokens are bound to the exact instance group',async()=>{const scope={skills:{items:[],maxLevel:'read' as const},plugins:[{pluginId:'dws',requestedLevel:'read' as const,confirmedLevel:'read' as const}],mcp:[],confirmations:[{item:'plugin:dws',level:'read' as const,confirmedBy:{kind:'account' as const,id:owner},confirmedAt:1,fingerprint:'resource'}]};const f=fixture({prepare:async()=>({scope,proof:'resource-proof',preview:['DWS read']}),current:()=>true});try{const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),b=await f.port.create(owner,{name:'乙',agentId:'agent',defaultAliases:['b']});const groups=[];for(const twin of [a,b]){const found=await f.port.search(owner,twin.id,'群');groups.push((await f.port.selectGroups(owner,twin.id,[found.candidates[0]!.id]))[0]!);}const ga=groups[0]!,gb=groups[1]!,plan=await f.port.sharePlan(owner,a.id,ga.id,{expectedRevision:ga.revision,skills:[],plugins:[{id:'dws',level:'read'}],mcp:[]});await expect(f.port.confirmShare(owner,b.id,gb.id,{expectedRevision:gb.revision,token:plan.token})).rejects.toThrow();const saved=await f.port.confirmShare(owner,a.id,ga.id,{expectedRevision:ga.revision,token:plan.token});expect(saved.share.plugins).toEqual([{id:'dws',level:'read'}]);expect(saved.revision).toBe(ga.revision+1);expect((await f.port.groups(owner,b.id))[0]).toEqual(gb);await expect(f.port.confirmShare(owner,a.id,ga.id,{expectedRevision:saved.revision,token:plan.token})).rejects.toThrow();}finally{await f.close();}});
test('group knowledge is checked against the Agent, previewed and persisted',async()=>{
 const allowed=['kb_a','kb_b'],scope={skills:{items:[],maxLevel:'read' as const},plugins:[],mcp:[],confirmations:[]};
 const f=fixture({prepare:async()=>({scope,proof:'proof',preview:['DWS read']}),current:()=>true},(_owner)=>allowed);
 try{
  const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!;
  await expect(f.port.sharePlan(owner,a.id,g.id,{expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:['kb_x']}})).rejects.toThrow();
  const plan=await f.port.sharePlan(owner,a.id,g.id,{expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:['kb_a']}});
  expect(plan.preview).toContain('知识库 kb_a');
  const saved=await f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:plan.token});
  expect(saved.share.knowledge).toEqual({items:['kb_a']});expect(saved.revision).toBe(g.revision+1);
  await expect(f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_x']}})).rejects.toThrow();
  expect(f.control.twinInstances().get(owner,a.id)).toMatchObject({revision:1,knowledge:{mode:'inherit'}});
  await expect(f.port.sharePlan(owner,a.id,g.id,{expectedRevision:saved.revision,skills:[],plugins:[],mcp:[],knowledge:{items:['kb_x'],mode:'subset'}})).rejects.toThrow();
  f.host.knowledgeContext=async()=>readyContext(allowed);expect((await f.port.catalog(owner,a.id)).knowledge.selectedRefs).toEqual(['kb_a','kb_b']);
 }finally{await f.close();}
});
test('trusted visible context permits custom KBs beyond Agent defaults and follow preview binds current and future selections',async()=>{
 const scope={skills:{items:[],maxLevel:'read' as const},plugins:[],mcp:[],confirmations:[]},outside='p:docs/manual';
 const f=fixture({prepare:async()=>({scope,proof:'resource-proof',preview:[]}),current:()=>true},()=>['kb_a']);
 try{
  f.host.knowledgeContext=async()=>{const value=readyContext(['kb_a']);value.catalog.kbs.push(kb(outside));return value;};
  const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),other=await f.port.create(owner,{name:'乙',agentId:'agent',defaultAliases:['b']});
  await f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:[outside]}});
  const resources=await f.port.catalog(owner,a.id);expect(resources.knowledge).toMatchObject({agentRevision:1,agentRefs:['kb_a'],selection:{mode:'custom',kbRefs:[outside]},selectedRefs:[outside],catalog:{status:'ready'}});
  expect((await f.port.catalog(owner,other.id)).knowledge.selectedRefs).toEqual(['kb_a']);
  const found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!;
  const subset=await f.port.sharePlan(owner,a.id,g.id,{expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:[outside],mode:'subset'}});
  expect(subset.preview).toContain(`知识库 ${outside}`);const saved=await f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:subset.token});
  expect(saved.share.knowledge).toEqual({items:[outside],mode:'subset'});expect((await f.port.groups(owner,a.id))[0]!.share.knowledge).toEqual(saved.share.knowledge);
  const follow=await f.port.sharePlan(owner,a.id,g.id,{expectedRevision:saved.revision,skills:[],plugins:[],mcp:[],knowledge:{items:[],mode:'follow_twin'}});
  expect(follow.preview.some(line=>line.includes('当前及以后')&&line.includes(outside))).toBe(true);
  const following=await f.port.confirmShare(owner,a.id,g.id,{expectedRevision:saved.revision,token:follow.token});expect(following.share.knowledge).toEqual({items:[],mode:'follow_twin'});
  expect((await f.port.groups(owner,a.id))[0]!.share.knowledge).toEqual({items:[],mode:'follow_twin'});
 }finally{await f.close();}
});
test('missing or failed context keeps independent resources readable and never fabricates empty Agent refs or inherit defaults',async()=>{
 const f=fixture({prepare:async()=>({scope:{skills:{items:[],maxLevel:'read'},plugins:[],mcp:[],confirmations:[]},proof:'proof',preview:[]}),current:()=>true});
 try{
  f.host.catalog=async()=>({skills:[{name:'skill',level:'read'}],plugins:[{id:'dws',name:'DWS'}],mcp:[]});
  const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});await f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:[]}});
  const missing=await f.port.catalog(owner,a.id);expect(missing).toMatchObject({skills:[{name:'skill',level:'read'}],plugins:[{id:'dws',name:'DWS'}],knowledge:{agentRefs:null,selectedRefs:null,selection:{mode:'custom',kbRefs:[]},catalog:{status:'unavailable'}}});
  expect(f.control.twinInstances().get(owner,a.id)!.knowledge).toEqual({mode:'custom',kbRefs:[]});
  f.host.knowledgeContext=async()=>{throw Error('catalog unavailable');};const failed=await f.port.catalog(owner,a.id);expect(failed).toMatchObject({skills:[{name:'skill',level:'read'}],plugins:[{id:'dws',name:'DWS'}],knowledge:{agentRefs:null,selectedRefs:null,catalog:{status:'unavailable'}}});
  expect(f.control.twinInstances().get(owner,a.id)!.knowledge).toEqual({mode:'custom',kbRefs:[]});
 }finally{await f.close();}
});
test('follow confirmation rejects Agent, source entitlement, source version and instance selection changes after preview',async()=>{
 const value=readyContext(['kb_a']);const f=fixture({prepare:async()=>({scope:{skills:{items:[],maxLevel:'read'},plugins:[],mcp:[],confirmations:[]},proof:'proof',preview:[]}),current:()=>true});
 try{
  f.host.knowledgeContext=async()=>structuredClone(value);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!;
  const input={expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:[],mode:'follow_twin' as const}};
  const agent=await f.port.sharePlan(owner,a.id,g.id,input);value.agentRevision++;await expect(f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:agent.token})).rejects.toThrow();value.agentRevision=1;
  const defaults=await f.port.sharePlan(owner,a.id,g.id,input);value.agentRefs=['kb_other'];await expect(f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:defaults.token})).rejects.toThrow();value.agentRefs=['kb_a'];
  const version=await f.port.sharePlan(owner,a.id,g.id,input);value.catalog.sourceVersions!.self='v2';await expect(f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:version.token})).rejects.toThrow();
  const entitlement=await f.port.sharePlan(owner,a.id,g.id,input);value.catalog.kbs=[];await expect(f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:entitlement.token})).rejects.toThrow();
  value.catalog.kbs=[kb('kb_a')];const selection=await f.port.sharePlan(owner,a.id,g.id,input);await f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_a']}});await expect(f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:selection.token})).rejects.toThrow();
  const group=await f.port.sharePlan(owner,a.id,g.id,input);await f.port.updateGroup(owner,a.id,g.id,{expectedRevision:g.revision,instructions:'changed'});await expect(f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:group.token})).rejects.toThrow();
  expect(f.control.twinInstances().listGroups(owner,a.id)[0]!.shareScope.knowledge).toBeUndefined();
 }finally{await f.close();}
});
test('a changed resource proof cannot grant scope after preview',async()=>{let current=true;const f=fixture({prepare:async()=>({scope:{skills:{items:[],maxLevel:'read'},plugins:[],mcp:[],confirmations:[]},proof:'proof',preview:[]}),current:()=>current});try{const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!,plan=await f.port.sharePlan(owner,a.id,g.id,{expectedRevision:g.revision,skills:[],plugins:[],mcp:[]});current=false;await expect(f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:plan.token})).rejects.toThrow();expect((await f.port.groups(owner,a.id))[0]).toEqual(g);}finally{await f.close();}});
test('B catchup status uses the instance cursor source rather than the legacy default filter',async()=>{const f=fixture();try{const b=await f.port.create(owner,{name:'乙',agentId:'agent',defaultAliases:['b']}),found=await f.port.search(owner,b.id,'群'),g=(await f.port.selectGroups(owner,b.id,[found.candidates[0]!.id]))[0]!;f.host.instanceCatchupStatus=(_owner,id)=>id===b.id?[{groupId:g.id,state:'active',reason:null,through:123}]:[];expect((await f.port.status(owner,b.id)).catchup).toEqual([{groupId:g.id,state:'active',reason:null,through:123}]);}finally{await f.close();}});

test('save authorizes only newly effective refs and preserves invalid retained refs on unrelated edits and deletion',async()=>{
 const value=readyContext(['kb_a']);value.catalog.kbs.push(kb('kb_b'));const f=fixture();
 try{
  f.host.knowledgeContext=async()=>structuredClone(value);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});
  for(const invalidate of [()=>{value.catalog.kbs=value.catalog.kbs.filter(item=>item.ref!=='kb_b');},()=>{value.catalog.kbs.find(item=>item.ref==='kb_b')!.queryable=false;},()=>{value.catalog.status='unavailable';},()=>{value.catalog.sourceVersions={};}]){
   Object.assign(value,structuredClone(readyContext(['kb_a'])));value.catalog.kbs.push(kb('kb_b'));invalidate();
   await expect(f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_b']}})).rejects.toThrow();
   expect(f.control.twinInstances().get(owner,a.id)).toMatchObject({revision:1,knowledge:{mode:'inherit'}});
  }
  Object.assign(value,structuredClone(readyContext(['kb_a'])));value.catalog.kbs.push(kb('kb_b'));
  expect((await f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_a','kb_b']}})).revision).toBe(2);
  value.catalog.kbs=[];value.catalog.sourceVersions={};
  expect((await f.port.saveConfig(owner,a.id,{expectedRevision:2,knowledge:{mode:'custom',kbRefs:['kb_a']}})).revision).toBe(3);
  expect((await f.port.saveConfig(owner,a.id,{expectedRevision:3,name:'保留旧配置'})).revision).toBe(4);
  expect((await f.port.saveConfig(owner,a.id,{expectedRevision:4,knowledge:{mode:'custom',kbRefs:[]}})).revision).toBe(5);
  value.agentRefs=['kb_missing'];value.catalog.kbs=[];
  await expect(f.port.saveConfig(owner,a.id,{expectedRevision:5,knowledge:{mode:'inherit'}})).rejects.toThrow();
  expect(f.control.twinInstances().get(owner,a.id)).toMatchObject({revision:5,knowledge:{mode:'custom',kbRefs:[]}});
 }finally{await f.close();}
});

test('save without a reader rejects new custom and follow expansion but still permits empty deletion and legacy subset',async()=>{
 const scope={skills:{items:[],maxLevel:'read' as const},plugins:[],mcp:[],confirmations:[]};const f=fixture({prepare:async()=>({scope,proof:'proof',preview:[]}),current:()=>true},()=>['kb_a']);
 try{
  const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});
  await expect(f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_b']}})).rejects.toThrow();
  expect(f.control.twinInstances().get(owner,a.id)!.revision).toBe(1);
  expect((await f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:[]}})).revision).toBe(2);
  const found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!;
  await expect(f.port.sharePlan(owner,a.id,g.id,{expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:[],mode:'follow_twin'}})).rejects.toThrow();
  await expect(f.port.sharePlan(owner,a.id,g.id,{expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:['kb_a'],mode:'subset'}})).rejects.toThrow();
 }finally{await f.close();}
});

test('save does not reauthorize retained effective refs or an empty inherit restore when catalog is unavailable',async()=>{
 const f=fixture();try{const value=readyContext(['kb_a']);value.catalog.status='unavailable';value.catalog.kbs=[];value.catalog.sourceVersions={};f.host.knowledgeContext=async()=>structuredClone(value);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});expect((await f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_a']}})).revision).toBe(2);expect((await f.port.saveConfig(owner,a.id,{expectedRevision:2,knowledge:{mode:'inherit'}})).revision).toBe(3);value.agentRefs=[];expect((await f.port.saveConfig(owner,a.id,{expectedRevision:3,knowledge:{mode:'custom',kbRefs:[]}})).revision).toBe(4);expect((await f.port.saveConfig(owner,a.id,{expectedRevision:4,knowledge:{mode:'inherit'}})).revision).toBe(5);}finally{await f.close();}
});

test('switching Agent and restoring inherit authorizes only newly inherited defaults against the new Agent context',async()=>{
 const f=fixture();try{
  const other=readyContext(['kb_a']);other.agentRefs=['kb_a','kb_b'];const contexts={agent:readyContext(['kb_a']),other};f.agents.list=()=>[{ownerAccountId:owner,agentId:'agent',revision:1,kind:'local'},{ownerAccountId:owner,agentId:'other',revision:1,kind:'local'}];f.host.knowledgeContext=async(_owner,ref)=>structuredClone(contexts[ref.agentId as keyof typeof contexts]);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});
  await expect(f.port.saveConfig(owner,a.id,{expectedRevision:1,agentId:'other',knowledge:{mode:'inherit'}})).rejects.toThrow();expect(f.control.twinInstances().get(owner,a.id)).toMatchObject({revision:1,agentId:'agent'});
  contexts.other.catalog.kbs.push(kb('kb_b'));expect((await f.port.saveConfig(owner,a.id,{expectedRevision:1,agentId:'other',knowledge:{mode:'inherit'}})).revision).toBe(2);
 }finally{await f.close();}
});

test('group subset rejects an unavailable catalog without writing a new scope',async()=>{
 const scope={skills:{items:[],maxLevel:'read' as const},plugins:[],mcp:[],confirmations:[]},f=fixture({prepare:async()=>({scope,proof:'proof',preview:[]}),current:()=>true});try{const value=readyContext(['kb_a']);value.catalog.status='unavailable';f.host.knowledgeContext=async()=>structuredClone(value);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!,before=f.control.twinInstances().listGroups(owner,a.id)[0]!;await expect(f.port.sharePlan(owner,a.id,g.id,{expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:['kb_a'],mode:'subset'}})).rejects.toThrow();expect(f.control.twinInstances().listGroups(owner,a.id)[0]).toEqual(before);}finally{await f.close();}
});

test('ready context without complete source versions cannot authorize a new selection',async()=>{
 const f=fixture();try{const malformed=readyContext(['kb_a']) as any;malformed.catalog.kbs.push(kb('kb_b'));delete malformed.catalog.sourceVersions;f.host.knowledgeContext=async()=>structuredClone(malformed);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});await expect(f.port.saveConfig(owner,a.id,{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_b']}})).rejects.toThrow();expect(f.control.twinInstances().get(owner,a.id)!.revision).toBe(1);}finally{await f.close();}
});

test('deferred confirmation reprepare rejects Agent revision defaults and source versions changed after preview',async()=>{
 for(const scenario of ['revision','defaults','source'] as const){
  const value=readyContext(['kb_a']),scope={skills:{items:[],maxLevel:'read' as const},plugins:[],mcp:[],confirmations:[]};let defer=false,release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),begun=new Promise<void>(resolve=>{entered=resolve;});
  const f=fixture({prepare:async()=>{if(defer){entered();await gate;}return{scope,proof:'proof',preview:[]};},current:()=>true});
  try{
   f.host.knowledgeContext=async()=>structuredClone(value);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!;
   const input={expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:[],mode:'follow_twin' as const}};const plan=await f.port.sharePlan(owner,a.id,g.id,input);defer=true;const confirming=f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:plan.token});await begun;
   if(scenario==='revision'){f.agent.revision++;value.agentRevision++;}else if(scenario==='defaults'){value.agentRefs=['kb_b'];value.catalog.kbs=[kb('kb_b')];}else value.catalog.sourceVersions!.self='v2';
   release();await expect(confirming).rejects.toThrow();expect(f.control.twinInstances().listGroups(owner,a.id)[0]!.shareScope.knowledge).toBeUndefined();
  }finally{release();await f.close();}
 }
});

test('knowledge-only instance and group enabling reject Agent evidence changed during deferred admission',async()=>{
 for(const target of ['instance','group'] as const)for(const scenario of ['revision','defaults','source'] as const){
  const value=readyContext(['kb_a']),scope={skills:{items:[],maxLevel:'read' as const},plugins:[],mcp:[],confirmations:[]};let defer=false,release!:()=>void,entered!:()=>void,knowledgeReads=0;const gate=new Promise<void>(resolve=>{release=resolve;}),begun=new Promise<void>(resolve=>{entered=resolve;});
  const f=fixture({prepare:async()=>({scope,proof:'proof',preview:[]}),current:()=>true});
  try{
   f.host.knowledgeContext=async()=>{knowledgeReads++;return structuredClone(value);};const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),found=await f.port.search(owner,a.id,'群'),g=(await f.port.selectGroups(owner,a.id,[found.candidates[0]!.id]))[0]!;
   const input={expectedRevision:g.revision,skills:[],plugins:[],mcp:[],knowledge:{items:['kb_a'],mode:'subset' as const}};const plan=await f.port.sharePlan(owner,a.id,g.id,input);await f.port.confirmShare(owner,a.id,g.id,{expectedRevision:g.revision,token:plan.token});
   if(target==='instance')await f.port.updateGroup(owner,a.id,g.id,{expectedRevision:g.revision+1,enabled:true});
   const original=f.host.prepareForAdmission;f.host.prepareForAdmission=async(...args)=>{if(defer){entered();await gate;}return original(...args);};defer=true;
   const readsBefore=knowledgeReads;const enabling=target==='instance'?f.port.saveConfig(owner,a.id,{expectedRevision:1,enabled:true}):f.port.updateGroup(owner,a.id,g.id,{expectedRevision:g.revision+1,enabled:true});
   await begun;if(scenario==='revision'){f.agent.revision++;value.agentRevision++;}else if(scenario==='defaults'){value.agentRefs=['kb_b'];value.catalog.kbs=[kb('kb_b')];}else value.catalog.sourceVersions!.self='v2';release();await expect(enabling).rejects.toThrow();
   expect(knowledgeReads).toBeGreaterThan(readsBefore);expect(f.control.twinInstances().get(owner,a.id)!.enabled).toBe(false);expect(f.control.twinInstances().listGroups(owner,a.id)[0]!.enabled).toBe(target==='instance');
  }finally{release();await f.close();}
 }
});

test('instance enabling rechecks the enabled group set after a knowledge group appears during admission',async()=>{
 const value=readyContext(['kb_a']),scope={skills:{items:[],maxLevel:'read' as const},plugins:[],mcp:[],confirmations:[]};let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),begun=new Promise<void>(resolve=>{entered=resolve;});
 const f=fixture({prepare:async()=>({scope,proof:'proof',preview:[]}),current:()=>true});
 try{
  f.host.knowledgeContext=async()=>structuredClone(value);const a=await f.port.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']}),store=f.control.twinInstances();
  const candidates=store.saveCandidates(owner,a.id,[{conversationId:'room-a',name:'A'},{conversationId:'room-b',name:'B'}],Date.now()),groups=await f.port.selectGroups(owner,a.id,candidates.map(candidate=>candidate.id)),ga=groups.find(group=>group.name==='A')!,gb=groups.find(group=>group.name==='B')!;
  await f.port.updateGroup(owner,a.id,ga.id,{expectedRevision:ga.revision,enabled:true,hostExecutionAuthorized:true});
  const plan=await f.port.sharePlan(owner,a.id,gb.id,{expectedRevision:gb.revision,skills:[],plugins:[],mcp:[],knowledge:{items:['kb_a'],mode:'subset'}}),knowledgeB=await f.port.confirmShare(owner,a.id,gb.id,{expectedRevision:gb.revision,token:plan.token});
  const original=f.host.prepareForAdmission;f.host.prepareForAdmission=async(...args:unknown[])=>{if((args[1] as {id:string}|undefined)?.id===ga.id){entered();await gate;}return original();};
  const enabling=f.port.saveConfig(owner,a.id,{expectedRevision:1,enabled:true});await begun;
  await f.port.updateGroup(owner,a.id,gb.id,{expectedRevision:knowledgeB.revision,enabled:true,hostExecutionAuthorized:true});
  value.agentRefs=['kb_b'];value.catalog.kbs=[kb('kb_b')];release();await expect(enabling).rejects.toThrow();
  expect(store.get(owner,a.id)!.enabled).toBe(false);expect(store.listGroups(owner,a.id).find(group=>group.id===gb.id)!.enabled).toBe(true);
 }finally{release();await f.close();}
});

test('Agent-scoped duties reuse native candidates, binding and CAS; pause preserves instructions', async () => {
 const f=fixture(), name=()=>'SLA Assistant', duty=(action:Parameters<typeof f.port.agentDuties>[2])=>f.port.agentDuties(owner,'agent',action,name);
 try {
  await Promise.all([duty({kind:'create'}),duty({kind:'create'})]);
  const initial=await duty({kind:'list'}); if(initial.kind!=='list')throw Error('expected list');
  expect(initial.twins).toHaveLength(1);const twin=initial.twins[0]!;
  expect(twin).toMatchObject({name:'SLA Assistant',enabled:false,groups:[]});
  expect(Object.keys(twin).sort()).toEqual(['enabled','groups','id','name','profileId','profileLabel','revision','state']);
  const search=await duty({kind:'search',twinId:twin.id,query:'群'});if(search.kind!=='search')throw Error('expected search');
  const candidateId=search.candidates[0]!.id;
  await duty({kind:'bind',twinId:twin.id,candidateId});
  const [group]=await f.port.groups(owner,twin.id);expect(group!.enabled).toBe(false);
  expect(group!.hostExecutionAuthorized).toBe(false);
  const edit={kind:'configure' as const,twinId:twin.id,groupId:group!.id,expectedRevision:group!.revision,patch:{instructions:'观察 SLA 风险',enabled:true,replyMode:'approval' as const,aliasOverride:[],defaultReceiver:false}};
  await duty(edit);
  await duty({kind:'toggleTwin',twinId:twin.id,expectedRevision:twin.revision,enabled:true});
  expect((await f.port.config(owner,twin.id)).enabled).toBe(true);
  await expect(duty(edit)).rejects.toMatchObject({code:'CONFLICT'});
  const [enabled]=await f.port.groups(owner,twin.id);
  await duty({...edit,expectedRevision:enabled!.revision,patch:{enabled:false}});
  const [paused]=await f.port.groups(owner,twin.id);
  expect(paused).toMatchObject({enabled:false,instructions:'观察 SLA 风险',hostExecutionAuthorized:false,aliasOverride:[]});
  expect(await f.port.agentDuties(owner,'other',{kind:'list'},name)).toMatchObject({kind:'list',twins:[]});
  await expect(f.port.agentDuties(owner,'other',{kind:'bind',twinId:twin.id,candidateId},name)).rejects.toMatchObject({code:'NOT_FOUND'});
  await f.port.archive(owner,twin.id,{expectedRevision:(await f.port.config(owner,twin.id)).revision});expect(await duty({kind:'list'})).toMatchObject({kind:'list',twins:[]});
 } finally {await f.close();}
});

test('an Agent reassignment during a DWS admission check prevents a cross-Agent group change',async()=>{
 const f=fixture();try{
  const twin=await f.port.create(owner,{agentId:'agent',name:'first'});
  const found=await f.port.search(owner,twin.id,'群'),[group]=await f.port.selectGroups(owner,twin.id,[found.candidates[0]!.id]);
  const observed=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  f.host.prepareForAdmission=async()=>{observed.resolve();await release.promise;return true;};
  const pending=f.port.agentDuties(owner,'agent',{kind:'configure',twinId:twin.id,groupId:group!.id,expectedRevision:group!.revision,patch:{enabled:true}},()=>'first');
  await observed.promise;
  // A parallel Console save moves this instance while checking group resources.
  f.control.twinInstances().update(owner,twin.id,twin.revision,{agentId:'other'});
  release.resolve();await expect(pending).rejects.toMatchObject({code:'CONFLICT'});
  expect((await f.port.groups(owner,twin.id))[0]).toMatchObject({enabled:false,revision:group!.revision});
 }finally{await f.close();}
});

test('reconnecting DWS starts a new Agent duty scope and never reuses the previous generation',async()=>{
 const f=fixture(),name=()=>'同一位助手',duty=(action:Parameters<typeof f.port.agentDuties>[2])=>f.port.agentDuties(owner,'agent',action,name);
 try {
  await duty({kind:'create'});const first=await duty({kind:'list'});if(first.kind!=='list')throw Error();const old=first.twins[0]!;
  const c=f.control.claimProvider(owner,'dws','auth'),attempt=randomUUID(),next=f.control.beginCandidate(c,attempt);
  f.control.activateCandidate(c,attempt,next.generation,{organizationId:'org',subjectId:'person',displayName:'owner'},[{id:'dws',ready:true,reason:null}]);f.control.releaseClaim(c);
  expect(await duty({kind:'list'})).toMatchObject({kind:'list',twins:[]});
  await expect(duty({kind:'toggleTwin',twinId:old.id,expectedRevision:old.revision,enabled:true})).rejects.toMatchObject({code:'NOT_FOUND'});
  await duty({kind:'create'});const second=await duty({kind:'list'});if(second.kind!=='list')throw Error();
  expect(second.twins).toHaveLength(1);expect(second.twins[0]!.id).not.toBe(old.id);
 }finally{await f.close();}
});

test('an Agent selects exact DWS identities, with isolated candidates and stale profile menus',async()=>{
 const f=fixture(),name=()=>'值班助理',duty=(action:Parameters<typeof f.port.agentDuties>[2])=>f.port.agentDuties(owner,'agent',action,name);
 const slot='dws-'+randomUUID();
 const enroll=(org:string,who:string)=>{
  const c=f.control.claimProvider(owner,slot,'auth'),attempt=randomUUID();
  try{const next=f.control.beginCandidate(c,attempt);f.control.activateCandidate(c,attempt,next.generation,
   {organizationId:org,subjectId:who,displayName:who},[{id:'dws',ready:true,reason:null}]);}finally{f.control.releaseClaim(c);}
 };
 const list=async()=>{const r=await duty({kind:'list'});if(r.kind!=='list')throw Error();return r;};
 try{
  const [first]=(await list()).profiles;enroll('secondcorp','seconduser');const both=await list();
  expect(both.profiles.length).toBe(2);const second=both.profiles.find(p=>p.id!==first!.id)!;
  expect(second.id).not.toBe(slot);await expect(duty({kind:'create'})).rejects.toMatchObject({code:'CONFLICT'});
  for(const p of both.profiles)await duty({kind:'create',profileId:p.id});
  const {twins}=await list(), a=twins.find(t=>t.profileId===first!.id)!,b=twins.find(t=>t.profileId===second.id)!;
  expect(f.control.twinInstances().get(owner,a.id)!.identity.organizationId).toBe('org');
  expect(f.control.twinInstances().get(owner,b.id)!.identity.organizationId).toBe('secondcorp');
  const found=await duty({kind:'search',twinId:b.id,query:'同名群'});if(found.kind!=='search')throw Error();
  const candidateId=found.candidates[0]!.id;
  await expect(duty({kind:'bind',twinId:a.id,candidateId})).rejects.toThrow();
  await duty({kind:'bind',twinId:b.id,candidateId});
  expect((await f.port.groups(owner,a.id))).toHaveLength(0);
  expect((await f.port.groups(owner,b.id))).toHaveLength(1);
  enroll('secondcorp','replacement');
  await expect(duty({kind:'create',profileId:second.id})).rejects.toMatchObject({code:'CONFLICT'});
  await expect(duty({kind:'search',twinId:b.id,query:'同名群'})).rejects.toMatchObject({code:'NOT_FOUND'});
  expect((await list()).twins.map(t=>t.id)).toEqual([a.id]);
 }finally{await f.close();}
});

test('native-only owner notification cannot be enabled, and observing the same group remains available',async()=>{
 const f=fixture();
 try{
  f.control.setNativeDwsHost({ownerAccountId:owner,listProfiles:async()=>[{corpId:"native-org",userId:"native-self"}]});
  await f.control.refreshNativeDwsProfiles(owner);
  const account=f.control.accounts(owner).find(a=>a.identity?.organizationId==="native-org")!;
  const identity={ownerAccountId:owner,organizationId:"native-org",subjectId:"native-self",generation:account.generation};
  const instances=f.control.twinInstances(),instance=instances.create(owner,{name:"native",agentId:"agent",identity,defaultAliases:[]});
  const [candidate]=instances.saveCandidates(owner,instance.id,[{conversationId:"room",name:"群"}],Date.now());
  const [group]=instances.selectGroups(owner,instance.id,[candidate!.id],Date.now());
  await expect(f.port.updateGroup(owner,instance.id,group!.id,{expectedRevision:group!.revision,monitorAction:"owner",monitorEnabled:true})).rejects.toMatchObject({code:"twin_native_owner_notify_unavailable"});
  const bulk={id:group!.id,expectedRevision:group!.revision,monitorAction:"owner" as const,monitorEnabled:true,enabled:true,replyMode:"approval" as const,hostExecutionAuthorized:false,selfTriggerEnabled:false,aliasOverride:null,defaultReceiver:false,instructions:""};
  await expect(f.port.saveConfiguration(owner,instance.id,{expectedRevision:instance.revision,groups:[bulk]})).rejects.toMatchObject({code:"twin_native_owner_notify_unavailable"});
  expect(instances.listGroups(owner,instance.id)[0]!.revision).toBe(group!.revision);
  const observed=await f.port.updateGroup(owner,instance.id,group!.id,{expectedRevision:group!.revision,monitorEnabled:false});
  expect(observed.monitorEnabled).toBe(false);
 }finally{await f.close();}
});
