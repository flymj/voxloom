import {expect,test} from 'bun:test';
import {z} from 'zod';
import {twinInstancesRoute,handleTwinInstanceRoute,type TwinInstancesHttpPort} from '../src/accounts/personal-tools/digital-twin/instance-http.ts';
const base='/api/auth/v1/personal-digital-twins',owner='11111111-1111-4111-8111-111111111111',a='aaaaaaaa-1111-4111-8111-111111111111',b='bbbbbbbb-1111-4111-8111-111111111111',groupId='cccccccc-1111-4111-8111-111111111111';
const parse=<T>(schema:z.ZodType<T>,value:unknown):T=>schema.parse(value);
const instance={id:a,name:'研究助理',agentId:'agent',enabled:false,revision:1,defaultAliases:['alpha'],archivedAt:null,bindingCount:0,state:null,observer:{organizationId:'org',subjectId:'self',generation:1},additionalInstructions:'',knowledge:{mode:'inherit' as const}};
const group={id:groupId,name:'群',enabled:false,replyMode:'approval' as const,hostExecutionAuthorized:false,selfTriggerEnabled:false,triggerAliases:['alpha'],revision:1,instructions:'',monitorEnabled:false,monitorAction:'prompt' as const,share:{skills:[],plugins:[],mcp:[]},twinId:a,aliasOverride:null,defaultReceiver:false};
const response=async<T>(effect:()=>Promise<T>,schema:z.ZodType<T>,status=200)=>{const value=schema.parse(await effect());return status===204?new Response(null,{status}):Response.json(value,{status});};
async function dispatch(suffix:string,method:string,body:unknown,port:Partial<TwinInstancesHttpPort>){const route=twinInstancesRoute(base+suffix,method,parse);expect(route).not.toBeNull();return handleTwinInstanceRoute(route!,owner,body,port as TwinInstancesHttpPort,parse,response);}
test('plural routes distinguish the exact collection, supported methods and canonical instance IDs',()=>{
 expect(twinInstancesRoute(base,'GET',parse)).toEqual({kind:'twinInstances',action:'list'});
 expect(twinInstancesRoute(base+'/'+a+'/config','PATCH',parse)).toEqual({kind:'twinInstances',action:'saveConfig',twinId:a});
 expect(twinInstancesRoute(base.slice(0,-1)+'/config','GET',parse)).toBeNull();
 expect(twinInstancesRoute(base+'-other','GET',parse)).toBeNull();
 expect(twinInstancesRoute(base+'/'+a+'/archive','GET',parse)).toBeNull();
 expect(()=>twinInstancesRoute(base+'/not-a-uuid/config','GET',parse)).toThrow();
 expect(()=>twinInstancesRoute(base+'/'+a.toUpperCase()+'/config','GET',parse)).toThrow();
});
test('creation derives owner outside body and only accepts a disabled unbound configuration request',async()=>{
 const seen:unknown[]=[];const port={create:async(user:string,input:unknown)=>{seen.push([user,input]);return instance;}};
 const body={name:'研究助理',agentId:'agent',defaultAliases:['ALPHA','alpha']};
 const result=await dispatch('','POST',body,port);expect(result.status).toBe(201);expect(await result.json()).toEqual(instance);
 expect(seen).toEqual([[owner,{...body,defaultAliases:['alpha']}]]);
 for(const extra of [{owner},{enabled:true},{identity:{}},{groups:[]},{share:{}}])await expect(dispatch('','POST',{...body,...extra},port)).rejects.toThrow();
 expect(seen).toHaveLength(1);
});
test('list keeps the persisted legacy mapping and rejects duplicate or missing default views',async()=>{
 const result=await dispatch('','GET',undefined,{list:async()=>({instances:[instance],legacyDefaultId:a})});expect(await result.json()).toMatchObject({legacyDefaultId:a});
 for(const value of [{instances:[instance,instance],legacyDefaultId:a},{instances:[instance],legacyDefaultId:b}])await expect(dispatch('','GET',undefined,{list:async()=>value})).rejects.toThrow();
});
test('config updates carry instance and CAS while output cannot silently switch instances',async()=>{
 const seen:unknown[]=[];const port={saveConfig:async(user:string,id:string,input:unknown)=>{seen.push([user,id,input]);return {...instance,revision:2};}};
 await dispatch('/'+a+'/config','PATCH',{expectedRevision:1,name:'新名字'},port);
 expect(seen).toEqual([[owner,a,{expectedRevision:1,name:'新名字'}]]);
 for(const body of [{expectedRevision:0,name:'x'},{expectedRevision:1},{expectedRevision:1,enabled:1},{expectedRevision:1,defaultAliases:['.*']},{expectedRevision:1,twinId:b}])await expect(dispatch('/'+a+'/config','PATCH',body,port)).rejects.toThrow();
 await expect(dispatch('/'+a+'/config','GET',undefined,{config:async()=>({...instance,id:b})})).rejects.toThrow();
 expect(seen).toHaveLength(1);
});
test('one configuration route saves instance and complete group patches atomically',async()=>{
 const seen:unknown[]=[];
 const port={saveConfiguration:async(user:string,id:string,input:unknown)=>{seen.push([user,id,input]);return{instance:{...instance,revision:2,additionalInstructions:'先给结论'},groups:[{...group,revision:2,instructions:'关注发布'}]};}};
 expect(twinInstancesRoute(base+'/'+a+'/configuration','PUT',parse)).toEqual({kind:'twinInstances',action:'saveConfiguration',twinId:a});
 const body={expectedRevision:1,additionalInstructions:'先给结论',groups:[{id:groupId,expectedRevision:1,enabled:false,replyMode:'approval',hostExecutionAuthorized:false,selfTriggerEnabled:false,aliasOverride:null,defaultReceiver:false,instructions:'关注发布',monitorEnabled:false,monitorAction:'prompt'}]};
 const result=await dispatch('/'+a+'/configuration','PUT',body,port);expect(result.status).toBe(200);expect(seen).toEqual([[owner,a,body]]);expect(await result.json()).toMatchObject({instance:{additionalInstructions:'先给结论'},groups:[{id:groupId,revision:2}]});
 for(const bad of [{...body,extra:true},{...body,groups:[body.groups[0],body.groups[0]]},{...body,expectedRevision:0}])await expect(dispatch('/'+a+'/configuration','PUT',bad,port)).rejects.toThrow();
 expect(seen).toHaveLength(1);
});
test('config PATCH accepts strict custom and inherit knowledge selections without implicit defaults',async()=>{
 const seen:unknown[]=[];const port={saveConfig:async(user:string,id:string,input:unknown)=>{seen.push(input);return {...instance,revision:2,knowledge:(input as any).knowledge};}};
 for(const knowledge of [{mode:'custom',kbRefs:['kb_a','p:docs/manual']},{mode:'custom',kbRefs:[]},{mode:'inherit'}])await dispatch('/'+a+'/config','PATCH',{expectedRevision:1,knowledge},port);
 expect(seen).toEqual([{expectedRevision:1,knowledge:{mode:'custom',kbRefs:['kb_a','p:docs/manual']}},{expectedRevision:1,knowledge:{mode:'custom',kbRefs:[]}},{expectedRevision:1,knowledge:{mode:'inherit'}}]);
 for(const knowledge of [{mode:'custom'},{mode:'custom',kbRefs:['kb_a'],extra:true},{mode:'inherit',kbRefs:[]},{mode:'follow_twin'},{mode:'custom',kbRefs:['kb_a','kb_a']},{mode:'custom',kbRefs:['bad ref']}])await expect(dispatch('/'+a+'/config','PATCH',{expectedRevision:1,knowledge},port)).rejects.toThrow();
 expect(seen).toHaveLength(3);
});
test('group routing supports inherit and explicit empty overrides but rejects invented authority',async()=>{
 const seen:unknown[]=[];const port={updateGroup:async(user:string,id:string,gid:string,input:unknown)=>{seen.push([user,id,gid,input]);return group;}};
 for(const aliasOverride of [null,[]])await dispatch('/'+a+'/groups/'+groupId,'PATCH',{expectedRevision:1,aliasOverride,defaultReceiver:true},port);
 expect(seen).toEqual([null,[]].map(aliasOverride=>[owner,a,groupId,{expectedRevision:1,aliasOverride,defaultReceiver:true}]));
 for(const patch of [{triggerAliases:['x']},{identity:{}},{share:{}},{defaultReceiver:'yes'}])await expect(dispatch('/'+a+'/groups/'+groupId,'PATCH',{expectedRevision:1,...patch},port)).rejects.toThrow();
 await expect(dispatch('/'+a+'/groups','GET',undefined,{groups:async()=>[{...group,twinId:b}]})).rejects.toThrow();
});
test('resources expose the trusted Agent selection and visible knowledge catalog with source versions',async()=>{
 const kb={ref:'p:docs/manual',source:'provisioned' as const,sourceId:'p:docs',label:'平台文档',kbId:'manual',name:'手册',queryable:true,docs:3};
 const knowledge={agentRevision:7,agentRefs:['kb_a'],selection:{mode:'custom' as const,kbRefs:['p:docs/manual']},selectedRefs:['p:docs/manual'],catalog:{status:'ready' as const,kbs:[kb],sourceVersions:{'p:docs':'revision-2'}}};
 const result=await dispatch('/'+a+'/resources','GET',undefined,{catalog:async()=>({skills:[],plugins:[],mcp:[],knowledge})});
 expect(await result.json()).toEqual({skills:[],plugins:[],mcp:[],knowledge});
 for(const catalog of [{status:'ready',kbs:[{...kb,url:'https://secret'}]},{status:'unknown',kbs:[]},{status:'ready',kbs:[kb],sourceVersions:{'p:docs':2}}])await expect(dispatch('/'+a+'/resources','GET',undefined,{catalog:async()=>({skills:[],plugins:[],mcp:[],knowledge:{...knowledge,catalog}} as any)})).rejects.toThrow();
});
test('share requests normalize legacy arrays to subset and preserve explicit canonical modes',async()=>{
 const seen:unknown[]=[];const port={sharePlan:async(_o:string,_t:string,_g:string,input:unknown)=>{seen.push(input);return {token:b,preview:['知识库'],expiresAt:10};}};
 for(const knowledge of [['kb_a'],{items:['kb_a']},{items:['kb_a'],mode:'subset'},{items:[],mode:'follow_twin'}])await dispatch('/'+a+'/groups/'+groupId+'/share-plan','POST',{expectedRevision:1,skills:[],plugins:[],mcp:[],knowledge},port);
 expect(seen.map((value:any)=>value.knowledge)).toEqual([{items:['kb_a']},{items:['kb_a']},{items:['kb_a'],mode:'subset'},{items:[],mode:'follow_twin'}]);
 for(const knowledge of [{items:[],mode:'subset',extra:true},{items:['kb_a'],mode:'follow_twin'},{mode:'subset',items:['bad ref']},{items:[],mode:'inherit'}])await expect(dispatch('/'+a+'/groups/'+groupId+'/share-plan','POST',{expectedRevision:1,skills:[],plugins:[],mcp:[],knowledge},port)).rejects.toThrow();
 expect(seen).toHaveLength(4);
});
test('archive, decision and share confirmation carry all instance resource and revision boundaries',async()=>{
 const seen:unknown[]=[];
 await dispatch('/'+a+'/archive','POST',{expectedRevision:1},{archive:async(user,id,input)=>{seen.push([user,id,input]);return {...instance,archivedAt:2,revision:2};}});
 await dispatch('/'+a+'/groups/'+groupId+'/share-confirm','POST',{expectedRevision:1,token:b},{confirmShare:async(user,id,gid,input)=>{seen.push([user,id,gid,input]);return group;}});
 expect(seen).toEqual([[owner,a,{expectedRevision:1}],[owner,a,groupId,{expectedRevision:1,token:b}]]);
 await expect(dispatch('/'+a+'/archive','POST',{expectedRevision:1,force:true},{archive:async()=>instance})).rejects.toThrow();
 const draft={id:groupId,kind:'task' as const,taskId:b,groupName:'群',text:'answer',digest:'a'.repeat(64),revision:1,status:'pending' as const,createdAt:1,updatedAt:1,expiresAt:2};
 await dispatch('/'+a+'/drafts/'+groupId+'/decision','POST',{revision:1,digest:draft.digest,decision:'approve'},{decide:async(user,id,did,input)=>{seen.push([user,id,did,input]);return draft;}});
 expect(seen.at(-1)).toEqual([owner,a,groupId,{revision:1,digest:draft.digest,decision:'approve'}]);
});
test('delete accepts any instance state with the expected revision and returns no body',async()=>{
 const seen:unknown[]=[];const port={delete:async(user:string,id:string,input:unknown)=>{seen.push([user,id,input]);}};
 expect(twinInstancesRoute(base+'/'+a+'/delete','GET',parse)).toBeNull();
 expect(twinInstancesRoute(base+'/'+a+'/delete','POST',parse)).toEqual({kind:'twinInstances',action:'delete',twinId:a});
 const res=await dispatch('/'+a+'/delete','POST',{expectedRevision:3},port);
 expect(res.status).toBe(204);expect(res.body).toBeNull();
 expect(seen).toEqual([[owner,a,{expectedRevision:3}]]);
 await expect(dispatch('/'+a+'/delete','POST',{expectedRevision:0},port)).rejects.toThrow();
});
test('status reports shared account transport and scoped groups do not disclose a sibling',async()=>{
 const status={state:'ready' as const,reason:null,coverage:'uncertain' as const,history:[],resourceIssues:[],lastEventAt:null,catchup:[],transportScope:'account' as const};
 expect(await (await dispatch('/'+a+'/status','GET',undefined,{status:async()=>status})).json()).toMatchObject({transportScope:'account'});
 await expect(dispatch('/'+a+'/groups/'+groupId,'PATCH',{expectedRevision:1,enabled:true},{updateGroup:async()=>({...group,id:b})})).rejects.toThrow();
});
test('instance views allow empty default aliases while group overrides may remain empty',async()=>{
 const empty={...instance,defaultAliases:[]};
 expect(await (await dispatch('','POST',{name:instance.name,agentId:instance.agentId,defaultAliases:[]},{create:async()=>empty})).json()).toMatchObject({defaultAliases:[]});
 expect(await (await dispatch('','GET',undefined,{list:async()=>({instances:[empty],legacyDefaultId:a})})).json()).toMatchObject({instances:[{defaultAliases:[]}]});
 expect(await (await dispatch('/'+a+'/config','GET',undefined,{config:async()=>empty})).json()).toMatchObject({defaultAliases:[]});
});
test('monitor retry accepts only failed or overflow and returns the strict evaluation view',async()=>{
 const eid='a'.repeat(32),baseEvaluation={evaluationId:eid,twinId:a,groupId,messageId:'message',state:'pending' as const,reason:null,attempts:0,nextAttemptAt:1,taskId:null,groupRevision:3,monitorAction:'prompt' as const,createdAt:1,updatedAt:1};
 const seen:unknown[]=[];const port={monitorRetry:async(user:string,twin:string,evaluation:string,input:unknown)=>{seen.push([user,twin,evaluation,input]);return baseEvaluation;}};
 const result=await dispatch('/'+a+'/monitor-evaluations/'+eid+'/retry','POST',{},port);expect(result.status).toBe(200);expect(await result.json()).toEqual(baseEvaluation);expect(seen).toEqual([[owner,a,eid,{}]]);
 await expect(dispatch('/'+a+'/monitor-evaluations/'+eid+'/retry','POST',{force:true},port)).rejects.toThrow();
 const queued={...baseEvaluation,state:'queued' as const};await expect(dispatch('/'+a+'/monitor-evaluations/'+eid+'/retry','POST',{}, {monitorRetry:async()=>queued})).rejects.toThrow();
 const stale={...baseEvaluation,state:'skipped_stale' as const};const staleResult=await dispatch('/'+a+'/monitor-evaluations/'+eid+'/retry','POST',{}, {monitorRetry:async()=>stale});expect(await staleResult.json()).toMatchObject({state:'skipped_stale'});
});

test('monitor retry preserves the producer messageId limit',async()=>{
 const eid='a'.repeat(32),messageId='m'.repeat(4096),evaluation={evaluationId:eid,twinId:a,groupId,messageId,state:'pending' as const,reason:null,attempts:0,nextAttemptAt:1,taskId:null,groupRevision:3,monitorAction:'prompt' as const,createdAt:1,updatedAt:1};
 const result=await dispatch('/'+a+'/monitor-evaluations/'+eid+'/retry','POST',{}, {monitorRetry:async()=>evaluation});
 expect(result.status).toBe(200);const body=await result.json() as {messageId:string};expect(body.messageId).toHaveLength(4096);
});

test('telemetry is a read-only scoped route with strict view validation',async()=>{
 expect(twinInstancesRoute(base+'/'+a+'/telemetry','GET',parse)).toEqual({kind:'twinInstances',action:'telemetry',twinId:a});
 expect(twinInstancesRoute(base+'/'+a+'/telemetry','POST',parse)).toBeNull();
 const view={generatedAt:1,retention:{perGroup:500,recent:50},totals:{messages:1,senders:1,messages24h:1,triggers:0,pending:0,active:0,lastMessageAt:1},groups:[{id:groupId,name:'群',enabled:true,messages:1,senders:1,messages24h:1,triggers:0,pending:0,lastMessageAt:1}],messages:[{id:'m1',groupId,groupName:'群',senderId:'u',senderName:null,text:'hi',at:1,triggered:false}]};
 const seen:unknown[]=[];
 expect(await (await dispatch('/'+a+'/telemetry','GET',undefined,{telemetry:async(...args)=>{seen.push(args);return view;}})).json()).toMatchObject({totals:{messages:1}});
 expect(seen).toEqual([[owner,a]]);
 await expect(dispatch('/'+a+'/telemetry','GET',undefined,{telemetry:async()=>({...view,totals:{...view.totals,messages:-1}})})).rejects.toThrow();
 await expect(dispatch('/'+a+'/telemetry','GET',undefined,{telemetry:async()=>({...view,extra:true})})).rejects.toThrow();
});
