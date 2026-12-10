import {dwsConnections,dwsSlotForIdentity} from '../dws-connections.ts';
import {mayReadTwinContext} from './passive-observation.ts';
import {makeAgentDuties,type AgentDuties} from './agent-duties.ts';
import {createDwsRecovery} from './dws-recovery.ts';
import type {PersonalControlStore} from '../control-store.ts';
import {fail} from '../control-validation.ts';
import {TwinInstanceService} from './instance-service.ts';
import type {TwinInstancesHttpPort} from './instance-http.ts';
import {TwinSharePlanner} from './share-plan.ts';
import type {TwinInstance,TwinInstanceGroup} from './instances.ts';
import {resolveTwinKnowledgeSelection,twinKnowledgeRefsSchema} from './knowledge-selection.ts';
import {twinKnowledgeCatalogView,twinKnowledgeFingerprint,twinKnowledgeGrantCurrent,twinKnowledgeRefsAvailable,type TwinKnowledgeContextFact,type TwinKnowledgeContextView} from './knowledge-context.ts';
import {normalizeTwinShareScope} from './share-scope.ts';
import type {TwinIdentity,TwinGroup,TwinDraft,TwinKnowledgeSelection} from './model.ts';
import type {TwinResourceAuthority} from './resource-authority.ts';
import {ManagedTwinDwsPort,twinContractFailure,isTwinContractUnavailable} from './managed-port.ts';
import {createManagedDwsContractHost} from './managed-contract.ts';
import type {TwinProbeFailure} from './managed-contract.ts';
import type {TwinHttpPort} from './http.ts';
export type TwinInstanceHttpHost=TwinInstancesHttpPort&{agentDuties:AgentDuties;stop():Promise<void>};
export type TwinInstanceKnowledgeReader=(owner:string,ref:{ownerAccountId:string;agentId:string})=>Promise<TwinKnowledgeContextFact>;
type Agents={list(owner:string):Array<{ownerAccountId:string;agentId:string;revision:number;kind?:string}>;knowledge?(owner:string,ref:{ownerAccountId:string;agentId:string}):readonly string[]|null};
type TransportStatus={state:'stopped'|'connecting'|'ready'|'degraded'|'held';reason:string|null;coverage:'uncertain'|null;lastEventAt:number|null};
interface Host {
 instanceChanged(owner:string,twinId:string):Promise<void>;
 instanceDeleted(owner:string,twinId:string):Promise<void>;
 accountTransportStatus(owner:string,identity?:TwinIdentity):Promise<TransportStatus>;
 catalog(owner:string):ReturnType<TwinHttpPort['catalog']>;
 /** Base resources only; production instances must not inherit the legacy Agent-knowledge read. */
 baseCatalog?(owner:string):ReturnType<TwinHttpPort['catalog']>;
 resourcesCurrent(owner:string,group:TwinGroup):boolean;
 prepareForAdmission(owner:string,group:TwinGroup):Promise<boolean>;
 noticeTransportCurrent(owner:string,identity?:TwinIdentity):boolean;
 instanceCatchupStatus?(owner:string,twinId:string):Array<{groupId:string;state:'active'|'initializing';reason:string|null;through:number}>;
 instanceHistory?(owner:string,twinId:string):Array<{reason:string;recordedAt:number}>;
 instanceTelemetry?(owner:string,twinId:string):ReturnType<TwinInstancesHttpPort['telemetry']>;
 instanceResourceIssues?(owner:string,twinId:string):Array<{groupId:string;groupName:string;reason:'changed'|'unavailable'}>;
 instanceDecide?(owner:string,twinId:string,id:string,input:Parameters<TwinInstancesHttpPort['decide']>[3]):ReturnType<TwinInstancesHttpPort['decide']>;
 instanceMonitorRetry?(owner:string,twinId:string,evaluationId:string):Promise<import('./monitor-store.ts').MonitorEvaluation>;
 /** Trusted server adapter: Agent defaults/revision and the same account-visible KB catalog used by /knowledge/visible. */
 knowledgeContext?:TwinInstanceKnowledgeReader|undefined;
}
type ResourceAuthority=Pick<TwinResourceAuthority,'prepare'|'current'>;
type Search=ManagedTwinDwsPort['searchGroups'];
const PROBE_FAILURES={twin_probe_cancelled:'UNAVAILABLE',twin_probe_not_connected:'twin_dws_not_connected',twin_probe_commands_not_ready:'twin_dws_not_ready',twin_probe_claim_busy:'twin_dws_busy',twin_probe_claim_failed:'twin_dws_busy',twin_probe_timeout:'twin_dws_command_failed',twin_probe_execution_failed:'twin_dws_command_failed',twin_probe_authority_invalid:'twin_dws_authority_invalid',twin_probe_schema_mismatch:'twin_contract_unavailable'} as const satisfies Record<TwinProbeFailure,string>;
function identity(control:PersonalControlStore,owner:string,bound?:TwinIdentity):TwinIdentity {
 if (bound) {
  if (bound.ownerAccountId !== owner) fail('CONFLICT');
  dwsSlotForIdentity(control,bound);
  return bound;
 }
 // Historical Console creates target the original managed DWS account.
 const primary=dwsConnections(control,owner).find(c=>c.profileId==='dws');
 return primary?.identity ?? fail('twin_dws_not_connected');
}
const same=(a:TwinIdentity,b:TwinIdentity)=>a.ownerAccountId===b.ownerAccountId&&a.organizationId===b.organizationId&&a.subjectId===b.subjectId&&a.generation===b.generation;
const groupView=(g:TwinInstanceGroup)=>({id:g.id,twinId:g.twinId,name:g.name,enabled:g.enabled,replyMode:g.replyMode,hostExecutionAuthorized:g.hostExecutionAuthorized,selfTriggerEnabled:g.selfTriggerEnabled,triggerAliases:g.triggerAliases,aliasOverride:g.aliasOverride,defaultReceiver:g.defaultReceiver,revision:g.revision,instructions:g.instructions,monitorEnabled:g.monitorEnabled,monitorAction:g.monitorAction,share:{skills:g.shareScope.skills.items.flatMap(item=>item.kind==='skill'?[item.name]:[]),plugins:g.shareScope.plugins.map(p=>({id:p.pluginId,level:p.confirmedLevel})),mcp:g.shareScope.mcp.map(server=>({serverId:server.serverId,tools:server.tools.map(t=>({name:t.name,level:t.confirmedLevel}))})),knowledge:g.shareScope.knowledge??{items:[]}}});
function build(control:PersonalControlStore,agents:Agents,host:Host,resources:ResourceAuthority|undefined,search:Search):TwinInstanceHttpHost {
 const agentCurrent=(owner:string,id:string)=>agents.list(owner).find(agent=>agent.ownerAccountId===owner&&agent.agentId===id&&(agent.kind===undefined||agent.kind==='local'));
 const agentExists=(owner:string,id:string)=>agentCurrent(owner,id)!==undefined;
 const facts=new Map<string,TwinKnowledgeContextFact>(),scopeProofs=new Map<string,string>();
 const factKey=(owner:string,id:string)=>`${owner}:${id}`;
 const knowledgeFacts=async(owner:string,instance:TwinInstance,cache=true,allowUnknown=false):Promise<TwinKnowledgeContextFact>=>{
  const before=agentCurrent(owner,instance.agentId);if(!before)fail('CONFLICT');
  let fact:TwinKnowledgeContextFact;
  if(host.knowledgeContext){
   const value=await host.knowledgeContext(owner,{ownerAccountId:owner,agentId:instance.agentId});
   const catalog=twinKnowledgeCatalogView.safeParse(value.catalog),refs=twinKnowledgeRefsSchema.safeParse(value.agentRefs),after=agentCurrent(owner,instance.agentId);
   if(!catalog.success||!refs.success||!after||after.revision!==before.revision||value.agentRevision!==after.revision)fail('CONFLICT');
   fact={agentRevision:after.revision,agentRefs:[...refs.data],catalog:catalog.data};
  }else{
   const refs=agents.knowledge?.(owner,{ownerAccountId:owner,agentId:instance.agentId});
   const parsed=twinKnowledgeRefsSchema.safeParse(refs??[]);if((refs==null&&!allowUnknown)||!parsed.success||agentCurrent(owner,instance.agentId)?.revision!==before.revision)fail('CONFLICT');
   fact={agentRevision:before.revision,agentRefs:[...parsed.data],catalog:{status:'unavailable',kbs:[],sourceVersions:{}}};
  }
  if(cache)facts.set(factKey(owner,instance.id),fact);return fact;
 };
 const checkFactAgent=(owner:string,agentId:string,fact:TwinKnowledgeContextFact):void=>{if(agentCurrent(owner,agentId)?.revision!==fact.agentRevision)fail('CONFLICT');};
 const instances=control.twinInstances(instance=>{
  if(!agentExists(instance.ownerAccountId,instance.agentId)||!same(instance.identity,identity(control,instance.ownerAccountId,instance.identity)))return false;
  return instances.listGroups(instance.ownerAccountId,instance.id).filter(g=>g.enabled).every(g=>mayReadTwinContext(g)&&host.resourcesCurrent(instance.ownerAccountId,g));
 },(instance,_group,scope)=>agentExists(instance.ownerAccountId,instance.agentId)&&resources?.current(instance.ownerAccountId,scope,instance.identity)===true&&scopeProofs.has(scope.fingerprint));
 const planners=new Map<string,TwinSharePlanner<TwinInstanceGroup>>();
 const binding=(owner:string,twinId:string,id:string)=>{const instance=instances.get(owner,twinId),group=instances.listGroups(owner,twinId).find(g=>g.id===id);if(!instance||instance.archivedAt!==null||!group||group.twinId!==twinId||!same(instance.identity,group.identity)||!same(instance.identity,identity(control,owner,instance.identity)))fail('CONFLICT');return {instance,group};};
 const planner=(twinId:string)=>{
  if(!resources)fail('UNAVAILABLE');let value=planners.get(twinId);if(value)return value;
  value=new TwinSharePlanner<TwinInstanceGroup>({
   snapshot:(owner,id)=>{
    const {instance,group}=binding(owner,twinId,id),fact=facts.get(factKey(owner,twinId));if(!fact)fail('CONFLICT');
    const grant=group.shareScope.knowledge??{items:[]};
    return {configRevision:instance.revision,groupRevision:group.revision,identity:JSON.stringify(instance.identity),agentRevision:fact.agentRevision,knowledgeFingerprint:twinKnowledgeFingerprint({agentRefs:fact.agentRefs,selection:instance.knowledge,grant,catalog:fact.catalog})};
   },
   prepare:async(owner,id,selection)=>{
    const prepareKnowledge=(instance:TwinInstance,fact:TwinKnowledgeContextFact)=>{
     const requested=selection.knowledge??{items:[]},mode=requested.mode??'subset';
     if(new Set(requested.items).size!==requested.items.length)fail('CONFLICT');
     const grant={items:[...requested.items],...(requested.mode===undefined?{}:{mode:requested.mode})};
     const resolved=resolveTwinKnowledgeSelection(fact.agentRefs,instance.knowledge,grant);
     if(mode==='follow_twin'){
      if(!host.knowledgeContext||!twinKnowledgeGrantCurrent(fact,instance.knowledge,grant))fail('CONFLICT');
     }else{
      if(requested.items.some(ref=>!resolved.selectedRefs.includes(ref)))fail('CONFLICT');
      if(host.knowledgeContext){if(!twinKnowledgeRefsAvailable(fact,requested.items))fail('CONFLICT');}
      else if(instance.knowledge.mode!=='inherit'||requested.items.some(ref=>!fact.agentRefs.includes(ref)))fail('CONFLICT');
     }
     const preview=mode==='follow_twin'?[`知识库 · 跟随数字分身当前及以后所选知识库；当前：${resolved.selectedRefs.length?resolved.selectedRefs.join('、'):'空'}`]:requested.items.map(ref=>`知识库 ${ref}`);
     return {grant,knowledge:twinKnowledgeFingerprint({agentRefs:fact.agentRefs,selection:instance.knowledge,grant,catalog:fact.catalog}),preview};
    };
    const initial=binding(owner,twinId,id),initialFact=await knowledgeFacts(owner,initial.instance,true,true);prepareKnowledge(initial.instance,initialFact);
    const prepared=await resources.prepare(owner,{skills:selection.skills,plugins:selection.plugins,mcp:selection.mcp},initial.instance.identity);
    // The fresh authority read is the last await before the synchronous snapshot check and store CAS.
    const current=binding(owner,twinId,id),currentFact=await knowledgeFacts(owner,current.instance,true,true),knowledge=prepareKnowledge(current.instance,currentFact);
    const normalized=normalizeTwinShareScope({...prepared.scope,knowledge:knowledge.grant}),proof=JSON.stringify({resources:prepared.proof,knowledge:knowledge.knowledge});
    scopeProofs.set(normalized.fingerprint,proof);const {fingerprint:_fingerprint,...scope}=normalized;
    return {scope,proof,preview:[...prepared.preview,...knowledge.preview]};
   },
   current:(owner,id,proof,scope)=>{const normalized=normalizeTwinShareScope(scope);return scopeProofs.get(normalized.fingerprint)===proof&&resources.current(owner,normalized,binding(owner,twinId,id).instance.identity);},
   commit:(owner,id,revision,scope)=>{const {group}=binding(owner,twinId,id);if(group.revision!==revision)fail('CONFLICT');const confirmedAt=Math.max(Date.now(),...group.shareScope.confirmations.map(c=>c.confirmedAt+1)),selection={...scope,confirmations:scope.confirmations.map(c=>({...c,confirmedAt}))},before=normalizeTwinShareScope(scope),after=normalizeTwinShareScope(selection),proof=scopeProofs.get(before.fingerprint);if(!proof)fail('CONFLICT');scopeProofs.set(after.fingerprint,proof);return instances.updateShareScope(owner,twinId,id,revision,selection);},
   now:Date.now,
  });planners.set(twinId,value);return value;
 };
 const belongs=(owner:string,twinId:string,draft:TwinDraft)=>{const a=draft.authority;if(a.identity.ownerAccountId!==owner)return false;if(a.version===2)return a.twinId===twinId;if(a.version!==undefined||a.twinId!==undefined)return false;return instances.legacyDefaultId(owner)===twinId&&control.digitalTwins().legacyAuthorityOwned(owner,draft.taskId,a.groupId);};
 const unavailableKnowledge=(owner:string,instance:TwinInstance)=>{
  const agent=agentCurrent(owner,instance.agentId);if(!agent)fail('CONFLICT');let refs:readonly string[]|null=null;
  if(!host.knowledgeContext){try{const value=agents.knowledge?.(owner,{ownerAccountId:owner,agentId:instance.agentId}),parsed=twinKnowledgeRefsSchema.safeParse(value);if(value!=null&&parsed.success)refs=parsed.data;}catch{refs=null;}}
  const selectedRefs=refs===null?null:resolveTwinKnowledgeSelection(refs,instance.knowledge,undefined).selectedRefs;
  return {agentRevision:agent.revision,agentRefs:refs===null?null:[...refs],selection:instance.knowledge,selectedRefs,catalog:{status:'unavailable' as const,kbs:[],sourceVersions:{}}} as unknown as TwinKnowledgeContextView;
 };
 const service=new TwinInstanceService({instances,identity:(owner,bound)=>identity(control,owner,bound),agentExists,changed:(owner,twinId)=>host.instanceChanged(owner,twinId),deleted:(owner,twinId)=>host.instanceDeleted(owner,twinId),transport:async (owner,bound)=>(await host.accountTransportStatus(owner,bound)).state,monitorRetry:(owner,twinId,evaluationId)=>host.instanceMonitorRetry!(owner,twinId,evaluationId),search:async(i,q,s,id)=>{try{return await search(i,q,s,id);}catch(error){const reason=twinContractFailure(error);if(reason)fail(PROBE_FAILURES[reason]);if(isTwinContractUnavailable(error))fail('twin_contract_unavailable');throw error;}},catalog:async(owner,id)=>{const instance=instances.get(owner,id);if(!instance)fail('NOT_FOUND');const base=host.baseCatalog?await host.baseCatalog(owner):await host.catalog(owner);try{const fact=await knowledgeFacts(owner,instance),selectedRefs=resolveTwinKnowledgeSelection(fact.agentRefs,instance.knowledge,undefined).selectedRefs;return {...base,knowledge:{agentRevision:fact.agentRevision,agentRefs:[...fact.agentRefs],selection:instance.knowledge,selectedRefs,catalog:fact.catalog}};}catch{return {...base,knowledge:unavailableKnowledge(owner,instance)};}},status:async(owner,twinId)=>{
  const instance=instances.get(owner,twinId);if(!instance)fail('NOT_FOUND');const transport=await host.accountTransportStatus(owner,instance.identity),groups=instances.listGroups(owner,twinId),ids=new Set(groups.map(g=>g.id));
  return {...transport,transportScope:'account',history:host.instanceHistory?.(owner,twinId)??[],resourceIssues:(host.instanceResourceIssues?.(owner,twinId)??[]).filter(issue=>ids.has(issue.groupId)),catchup:(host.instanceCatchupStatus?.(owner,twinId)??[]).filter(c=>ids.has(c.groupId)).map(c=>({groupId:c.groupId,state:c.state,reason:c.reason,through:c.through}))};
 },drafts:async(owner,twinId)=>{const groups=instances.listGroups(owner,twinId);return control.digitalTwins().deliveryHistory(owner,200,twinId).filter(d=>belongs(owner,twinId,d)).map(d=>({id:d.id,kind:d.kind==='resource_notice'?'resource_notice' as const:'task' as const,taskId:d.kind==='resource_notice'?null:d.taskId,groupName:groups.find(g=>g.id===d.authority.groupId)?.name??'已移除的群',text:d.text,digest:d.digest,revision:d.revision,status:d.status,createdAt:d.createdAt,updatedAt:d.updatedAt,expiresAt:d.expiresAt}));},telemetry:async(owner,twinId)=>{if(!host.instanceTelemetry)fail('UNAVAILABLE');return host.instanceTelemetry(owner,twinId);},decide:async(owner,twinId,id,input)=>{const draft=control.digitalTwins().deliveryDraft(id);if(!draft||!belongs(owner,twinId,draft))fail('NOT_FOUND');if(!host.instanceDecide)fail('UNAVAILABLE');return host.instanceDecide(owner,twinId,id,input);},sharePlan:async(owner,twinId,id,input)=>{const {instance}=binding(owner,twinId,id);await knowledgeFacts(owner,instance,true,true);return planner(twinId).plan(owner,id,{skills:input.skills,plugins:input.plugins,mcp:input.mcp,knowledge:input.knowledge??{items:[]}});},confirmShare:async(owner,twinId,id,input)=>{const {instance}=binding(owner,twinId,id);await knowledgeFacts(owner,instance,true,true);return groupView(await planner(twinId).confirm(owner,id,input.token));}});
 const enableEvidence=(fact:TwinKnowledgeContextFact,selection:TwinKnowledgeSelection,groups:readonly TwinInstanceGroup[])=>JSON.stringify({agentRevision:fact.agentRevision,groups:groups.map(group=>({id:group.id,revision:group.revision,knowledge:twinKnowledgeFingerprint({agentRefs:fact.agentRefs,selection,grant:group.shareScope.knowledge??{items:[]},catalog:fact.catalog})}))});
 const groupSetEvidence=(groups:readonly TwinInstanceGroup[])=>JSON.stringify(groups.map(group=>({id:group.id,revision:group.revision})));
 const needsKnowledge=(groups:readonly TwinInstanceGroup[])=>groups.some(group=>group.shareScope.knowledge?.mode==='follow_twin'||(group.shareScope.knowledge?.items.length??0)>0);
 const authorizeSaveConfig=async(owner:string,id:string,input:Parameters<TwinInstancesHttpPort['saveConfig']>[2],beforeFinal?:()=>Promise<void>)=>{
  const before=instances.get(owner,id);if(!before||before.revision!==input.expectedRevision)fail('CONFLICT');
  const nextAgentId=input.agentId??before.agentId,nextKnowledge=input.knowledge??before.knowledge,selectionChanged=nextAgentId!==before.agentId||JSON.stringify(nextKnowledge)!==JSON.stringify(before.knowledge),proposed={...before,agentId:nextAgentId,knowledge:nextKnowledge};
  const enabling=input.enabled===true&&!before.enabled,enabledGroups=instances.listGroups(owner,id).filter(group=>group.enabled),initialGroupSetEvidence=groupSetEvidence(enabledGroups),knowledgeEnable=enabling&&needsKnowledge(enabledGroups);
  const initialEnableFact=knowledgeEnable?await knowledgeFacts(owner,proposed,false):null,initialEnableEvidence=initialEnableFact?enableEvidence(initialEnableFact,nextKnowledge,enabledGroups):null;
  if(input.enabled===true)for(const group of enabledGroups)if(!await host.prepareForAdmission(owner,group))fail('CONFLICT');
  const definitelyNonExpanding=nextKnowledge.mode==='custom'&&(nextKnowledge.kbRefs.length===0||(nextAgentId===before.agentId&&before.knowledge.mode==='custom'&&nextKnowledge.kbRefs.every(ref=>before.knowledge.mode==='custom'&&before.knowledge.kbRefs.includes(ref))));
  let oldFact:TwinKnowledgeContextFact|null=null,newFact:TwinKnowledgeContextFact|null=null;
  if(selectionChanged&&!definitelyNonExpanding){
   if(!host.knowledgeContext)fail('CONFLICT');
   oldFact=await knowledgeFacts(owner,before,false);newFact=nextAgentId===before.agentId?oldFact:await knowledgeFacts(owner,proposed,false);
  }
  if(beforeFinal)await beforeFinal();
  const finalEnableFact=knowledgeEnable?(newFact??await knowledgeFacts(owner,proposed,false)):null;
  // No await is permitted below: recheck every authority used above, then enter the synchronous store CAS.
  const current=instances.get(owner,id);if(!current||current.revision!==before.revision)fail('CONFLICT');
  const currentGroups=enabling?instances.listGroups(owner,id).filter(group=>group.enabled):[];if(enabling&&groupSetEvidence(currentGroups)!==initialGroupSetEvidence)fail('CONFLICT');
  if(oldFact)checkFactAgent(owner,before.agentId,oldFact);if(newFact)checkFactAgent(owner,nextAgentId,newFact);
  if(oldFact&&newFact){
   const oldRefs=resolveTwinKnowledgeSelection(oldFact.agentRefs,before.knowledge,undefined).selectedRefs,newRefs=resolveTwinKnowledgeSelection(newFact.agentRefs,nextKnowledge,undefined).selectedRefs,added=newRefs.filter(ref=>!oldRefs.includes(ref));
   if(added.length>0&&!twinKnowledgeRefsAvailable(newFact,added))fail('CONFLICT');
  }
  if(initialEnableFact&&finalEnableFact){
   checkFactAgent(owner,nextAgentId,finalEnableFact);
   if(initialEnableEvidence!==enableEvidence(finalEnableFact,nextKnowledge,currentGroups)||currentGroups.some(group=>!twinKnowledgeGrantCurrent(finalEnableFact,nextKnowledge,group.shareScope.knowledge)))fail('CONFLICT');
  }
 };
 const saveConfig=async(owner:string,id:string,input:Parameters<TwinInstancesHttpPort['saveConfig']>[2])=>{
  await authorizeSaveConfig(owner,id,input);return service.saveConfig(owner,id,input);
 };
 // A local-only profile has no verified private-message receipt. Check both single and bulk
 // changes before saving. Pausing a group never needs a functioning private-message route.
 const assertMonitorMode=(owner:string,group:TwinInstanceGroup,input:{enabled?:boolean|undefined;monitorEnabled?:boolean|undefined;monitorAction?:string|undefined})=>{
  const selected=(input.monitorEnabled??group.monitorEnabled) && (input.monitorAction??group.monitorAction)==="owner";
  if(selected && input.enabled!==false && (input.monitorEnabled===true || input.monitorAction==="owner" || (input.enabled===true&&!group.enabled))) {
    const slot=dwsSlotForIdentity(control,group.identity);
    if(control.nativeDwsProfile(owner,slot,group.identity.generation)) fail("twin_native_owner_notify_unavailable");
  }
 };
 const authorizeUpdateGroup=async(owner:string,id:string,gid:string,input:Parameters<TwinInstancesHttpPort['updateGroup']>[3])=>{
  const {instance,group}=binding(owner,id,gid);if(group.revision!==input.expectedRevision)fail('CONFLICT');const enabling=input.enabled===true&&!group.enabled,initialGroupSetEvidence=groupSetEvidence([group]),knowledgeEnable=enabling&&needsKnowledge([group]);
  assertMonitorMode(owner,group,input);
  const initialFact=knowledgeEnable?await knowledgeFacts(owner,instance,false):null,initialEvidence=initialFact?enableEvidence(initialFact,instance.knowledge,[group]):null;
  if(input.enabled===true&&!await host.prepareForAdmission(owner,group))fail('CONFLICT');
  const finalFact=knowledgeEnable?await knowledgeFacts(owner,instance,false):null;
  // Final synchronous group/instance CAS fence; no catalog or version read may follow it before the store update.
  const current=binding(owner,id,gid);if(current.instance.revision!==instance.revision||current.group.revision!==group.revision||(enabling&&groupSetEvidence([current.group])!==initialGroupSetEvidence))fail('CONFLICT');
  if(initialFact&&finalFact){checkFactAgent(owner,instance.agentId,finalFact);if(initialEvidence!==enableEvidence(finalFact,instance.knowledge,[current.group])||!twinKnowledgeGrantCurrent(finalFact,instance.knowledge,current.group.shareScope.knowledge))fail('CONFLICT');}
 };
 const updateGroup=async(owner:string,id:string,gid:string,input:Parameters<TwinInstancesHttpPort['updateGroup']>[3])=>{
  await authorizeUpdateGroup(owner,id,gid,input);return service.updateGroup(owner,id,gid,input);
 };
 let stopping=false,stopPromise:Promise<void>|null=null;const jobs=new Set<Promise<unknown>>();
 const track=<T>(work:()=>Promise<T>):Promise<T>=>{if(stopping)return Promise.reject(Error('twin_instance_host_stopped'));const job=Promise.resolve().then(work);jobs.add(job);void job.then(()=>jobs.delete(job),()=>jobs.delete(job));return job;};
 const agentDuties=makeAgentDuties(instances,service,owner=>dwsConnections(control,owner),authorizeUpdateGroup,authorizeSaveConfig);
 const recovery=createDwsRecovery(control);
 return {
  agentDuties:(...args)=>track(async()=>{
   args[3](); // Ownership is checked before touching the OS profile list, and checked again after discovery.
   // A user returning from DWS login must be able to refresh a previously incomplete
   // directory immediately. Successful listings keep the ordinary shared, short cache.
   const [owner,agent,action,assertOwner]=args;
   if(action.kind==='diagnose'||action.kind==='login'||action.kind==='loginStatus'||action.kind==='cancelLogin')return recovery.run(owner,agent,action,assertOwner);
   const retryDirectory = action.kind === "list" && (action.refresh || control.nativeDwsCatalogIncomplete(owner));
   await control.refreshNativeDwsProfiles(args[0],retryDirectory ? 0 : 30_000);
   const result=await agentDuties(owner,agent,action,assertOwner);
   if(result.kind!=="list" || !control.nativeDwsCatalogIncomplete(args[0]))return result;
   const unavailable=control.nativeDwsUnavailableOrganizations(args[0]);
   return {...result,organizationCatalogIncomplete:true as const,...(unavailable.length?{unavailableOrganizations:unavailable}:{})};
  }),
  list:owner=>track(()=>service.list(owner)),create:(owner,input)=>track(()=>service.create(owner,input)),config:(owner,id)=>track(()=>service.config(owner,id)),
  saveConfig:(owner,id,input)=>track(()=>saveConfig(owner,id,input)),
  saveConfiguration:(owner,id,input)=>track(async()=>{const before=instances.get(owner,id);if(!before||before.revision!==input.expectedRevision)fail('CONFLICT');const instanceInput={expectedRevision:input.expectedRevision,...(input.name===undefined?{}:{name:input.name}),...(input.agentId===undefined?{}:{agentId:input.agentId}),...(input.enabled===undefined?{}:{enabled:input.enabled}),...(input.defaultAliases===undefined?{}:{defaultAliases:input.defaultAliases}),...(input.additionalInstructions===undefined?{}:{additionalInstructions:input.additionalInstructions})};await authorizeSaveConfig(owner,id,instanceInput,async()=>{const patches=new Map(input.groups.map(group=>[group.id,group]));for(const group of instances.listGroups(owner,id)){const patch=patches.get(group.id);if(patch)assertMonitorMode(owner,group,patch);if((input.enabled??before.enabled)&&(patch?.enabled??group.enabled))await authorizeUpdateGroup(owner,id,group.id,{expectedRevision:patch?.expectedRevision??group.revision,enabled:true,...(patch?{monitorEnabled:patch.monitorEnabled,monitorAction:patch.monitorAction}:{})});}});return service.saveConfiguration(owner,id,input);}),
  archive:(owner,id,input)=>track(()=>service.archive(owner,id,input)),delete:(owner,id,input)=>track(()=>service.delete(owner,id,input)),search:(owner,id,q)=>track(()=>service.search(owner,id,q)),selectGroups:(owner,id,ids)=>track(()=>service.selectGroups(owner,id,ids)),groups:(owner,id)=>track(()=>service.groups(owner,id)),updateGroup:(owner,id,gid,input)=>track(()=>updateGroup(owner,id,gid,input)),catalog:(owner,id)=>track(()=>service.catalog(owner,id)),status:(owner,id)=>track(()=>service.status(owner,id)),drafts:(owner,id)=>track(()=>service.drafts(owner,id)),telemetry:(owner,id)=>track(()=>service.telemetry(owner,id)),monitorRetry:(owner,id,eid,input)=>track(()=>service.monitorRetry(owner,id,eid,input)),decide:(owner,id,did,input)=>track(()=>service.decide(owner,id,did,input)),sharePlan:(owner,id,gid,input)=>track(()=>service.sharePlan(owner,id,gid,input)),confirmShare:(owner,id,gid,input)=>track(()=>service.confirmShare(owner,id,gid,input)),
  stop:()=>{if(stopPromise)return stopPromise;stopping=true;recovery.close();service.stop();planners.clear();return stopPromise=Promise.allSettled([...jobs]).then(()=>{});},
 };
}
/** Production uses the managed DWS path with exact instance search authority, reusing the composition's contract host so a running listener's verification counts. */
export function createTwinInstanceHttpHost(control:PersonalControlStore,agents:Agents,host:Host,managed:ReturnType<typeof createManagedDwsContractHost>,resources?:ResourceAuthority):TwinInstanceHttpHost {
 const port=new ManagedTwinDwsPort(control,managed);return build(control,agents,host,resources,port.searchGroups.bind(port));
}
/** Fixture-only controlled search; never selected by production CLI or HTTP. */
export function createTwinInstanceHttpHostForTest(control:PersonalControlStore,agents:Agents,host:Host,options:{searchGroups:Search;resources?:ResourceAuthority}):TwinInstanceHttpHost {return build(control,agents,host,options.resources,options.searchGroups);}
