import type {PersonalControlStore} from '../control-store.ts';
import {fail} from '../control-validation.ts';
import {TwinInstanceService} from './instance-service.ts';
import type {TwinInstancesHttpPort} from './instance-http.ts';
import {TwinSharePlanner} from './share-plan.ts';
import type {TwinInstanceGroup} from './instances.ts';
import type {TwinIdentity,TwinGroup,TwinDraft} from './model.ts';
import type {TwinResourceAuthority} from './resource-authority.ts';
import {ManagedTwinDwsPort,twinContractFailure,isTwinContractUnavailable} from './managed-port.ts';
import {createManagedDwsContractHost} from './managed-contract.ts';
import type {TwinProbeFailure} from './managed-contract.ts';
import type {TwinHttpPort} from './http.ts';
export type TwinInstanceHttpHost=TwinInstancesHttpPort&{stop():Promise<void>};
type Agents={list(owner:string):Array<{ownerAccountId:string;agentId:string;revision:number;kind?:string}>;knowledge?(owner:string,ref:{ownerAccountId:string;agentId:string}):readonly string[]|null};
type TransportStatus={state:'stopped'|'connecting'|'ready'|'degraded'|'held';reason:string|null;coverage:'uncertain'|null;lastEventAt:number|null};
interface Host {
 instanceChanged(owner:string,twinId:string):Promise<void>;
 instanceDeleted(owner:string,twinId:string):Promise<void>;
 accountTransportStatus(owner:string):Promise<TransportStatus>;
 catalog(owner:string):ReturnType<TwinHttpPort['catalog']>;
 resourcesCurrent(owner:string,group:TwinGroup):boolean;
 prepareForAdmission(owner:string,group:TwinGroup):Promise<boolean>;
 noticeTransportCurrent(owner:string):boolean;
 instanceCatchupStatus?(owner:string,twinId:string):Array<{groupId:string;state:'active'|'initializing';reason:string|null;through:number}>;
 instanceHistory?(owner:string,twinId:string):Array<{reason:string;recordedAt:number}>;
 instanceTelemetry?(owner:string,twinId:string):ReturnType<TwinInstancesHttpPort['telemetry']>;
 instanceResourceIssues?(owner:string,twinId:string):Array<{groupId:string;groupName:string;reason:'changed'|'unavailable'}>;
 instanceDecide?(owner:string,twinId:string,id:string,input:Parameters<TwinInstancesHttpPort['decide']>[3]):ReturnType<TwinInstancesHttpPort['decide']>;
 instanceMonitorRetry?(owner:string,twinId:string,evaluationId:string):Promise<import('./monitor-store.ts').MonitorEvaluation>;
}
type ResourceAuthority=Pick<TwinResourceAuthority,'prepare'|'current'>;
type Search=ManagedTwinDwsPort['searchGroups'];
const PROBE_FAILURES={twin_probe_cancelled:'UNAVAILABLE',twin_probe_not_connected:'twin_dws_not_connected',twin_probe_commands_not_ready:'twin_dws_not_ready',twin_probe_claim_busy:'twin_dws_busy',twin_probe_claim_failed:'twin_dws_busy',twin_probe_timeout:'twin_dws_command_failed',twin_probe_execution_failed:'twin_dws_command_failed',twin_probe_authority_invalid:'twin_dws_authority_invalid',twin_probe_version_mismatch:'twin_contract_unavailable',twin_probe_schema_mismatch:'twin_contract_unavailable'} as const satisfies Record<TwinProbeFailure,string>;
function identity(control:PersonalControlStore,owner:string):TwinIdentity {
 const account=control.accounts(owner).find(item=>item.provider==='dws'&&item.state==='connected');
 if(!account?.generation||!account.identity?.organizationId||!account.identity.subjectId)fail('twin_dws_not_connected');
 const current=control.currentBinding(owner,'dws',account.generation);
 if(!current.identity?.organizationId||!current.identity.subjectId)fail('twin_dws_not_connected');
 return {ownerAccountId:owner,organizationId:current.identity.organizationId,subjectId:current.identity.subjectId,generation:current.generation};
}
const same=(a:TwinIdentity,b:TwinIdentity)=>JSON.stringify(a)===JSON.stringify(b);
const groupView=(g:TwinInstanceGroup)=>({id:g.id,twinId:g.twinId,name:g.name,enabled:g.enabled,replyMode:g.replyMode,hostExecutionAuthorized:g.hostExecutionAuthorized,selfTriggerEnabled:g.selfTriggerEnabled,triggerAliases:g.triggerAliases,aliasOverride:g.aliasOverride,defaultReceiver:g.defaultReceiver,revision:g.revision,instructions:g.instructions,monitorEnabled:g.monitorEnabled,monitorAction:g.monitorAction,share:{skills:g.shareScope.skills.items.flatMap(item=>item.kind==='skill'?[item.name]:[]),plugins:g.shareScope.plugins.map(p=>({id:p.pluginId,level:p.confirmedLevel})),mcp:g.shareScope.mcp.map(server=>({serverId:server.serverId,tools:server.tools.map(t=>({name:t.name,level:t.confirmedLevel}))})),knowledge:g.shareScope.knowledge?.items??[]}});
function build(control:PersonalControlStore,agents:Agents,host:Host,resources:ResourceAuthority|undefined,search:Search):TwinInstanceHttpHost {
 const agentExists=(owner:string,id:string)=>agents.list(owner).some(agent=>agent.ownerAccountId===owner&&agent.agentId===id&&(agent.kind===undefined||agent.kind==='local'));
 const instances=control.twinInstances(instance=>{
  if(!agentExists(instance.ownerAccountId,instance.agentId)||!same(instance.identity,identity(control,instance.ownerAccountId)))return false;
  return instances.listGroups(instance.ownerAccountId,instance.id).filter(g=>g.enabled).every(g=>g.hostExecutionAuthorized&&host.resourcesCurrent(instance.ownerAccountId,g));
 },(instance,_group,scope)=>agentExists(instance.ownerAccountId,instance.agentId)&&resources?.current(instance.ownerAccountId,scope)===true);
 const planners=new Map<string,TwinSharePlanner<TwinInstanceGroup>>();
 const binding=(owner:string,twinId:string,id:string)=>{const instance=instances.get(owner,twinId),group=instances.listGroups(owner,twinId).find(g=>g.id===id);if(!instance||instance.archivedAt!==null||!group||group.twinId!==twinId||!same(instance.identity,group.identity)||!same(instance.identity,identity(control,owner)))fail('CONFLICT');return {instance,group};};
 const planner=(twinId:string)=>{
  if(!resources)fail('UNAVAILABLE');let value=planners.get(twinId);if(value)return value;
  value=new TwinSharePlanner<TwinInstanceGroup>({snapshot:(owner,id)=>{const {instance,group}=binding(owner,twinId,id);return {configRevision:instance.revision,groupRevision:group.revision,identity:JSON.stringify(instance.identity)};},prepare:async(owner,_id,selection)=>{const instance=instances.get(owner,twinId);if(!instance||instance.archivedAt!==null)fail('CONFLICT');const knowledge=selection.knowledge??[],allowed=new Set(agents.knowledge?.(owner,{ownerAccountId:owner,agentId:instance.agentId})??[]);if(knowledge.some(id=>!allowed.has(id))||new Set(knowledge).size!==knowledge.length)fail('CONFLICT');const prepared=await resources.prepare(owner,selection);return {scope:{...prepared.scope,...(knowledge.length?{knowledge:{items:knowledge}}:{})},proof:prepared.proof,preview:[...prepared.preview,...knowledge.map(id=>`知识库 ${id}`)]};},current:(owner,_id,_proof,scope)=>resources.current(owner,{...scope,fingerprint:'pending'}),commit:(owner,id,revision,scope)=>{const {group}=binding(owner,twinId,id);if(group.revision!==revision)fail('CONFLICT');const confirmedAt=Math.max(Date.now(),...group.shareScope.confirmations.map(c=>c.confirmedAt+1));return instances.updateShareScope(owner,twinId,id,revision,{...scope,confirmations:scope.confirmations.map(c=>({...c,confirmedAt}))});},now:Date.now});planners.set(twinId,value);return value;
 };
 const belongs=(owner:string,twinId:string,draft:TwinDraft)=>{const a=draft.authority;if(a.identity.ownerAccountId!==owner)return false;if(a.version===2)return a.twinId===twinId;if(a.version!==undefined||a.twinId!==undefined)return false;return instances.legacyDefaultId(owner)===twinId&&control.digitalTwins().legacyAuthorityOwned(owner,draft.taskId,a.groupId);};
 const service=new TwinInstanceService({instances,identity:owner=>identity(control,owner),agentExists,changed:(owner,twinId)=>host.instanceChanged(owner,twinId),deleted:(owner,twinId)=>host.instanceDeleted(owner,twinId),transport:async owner=>(await host.accountTransportStatus(owner)).state,monitorRetry:(owner,twinId,evaluationId)=>host.instanceMonitorRetry!(owner,twinId,evaluationId),search:async(i,q,s,id)=>{try{return await search(i,q,s,id);}catch(error){const reason=twinContractFailure(error);if(reason)fail(PROBE_FAILURES[reason]);if(isTwinContractUnavailable(error))fail('twin_contract_unavailable');throw error;}},catalog:(owner)=>host.catalog(owner),status:async(owner,twinId)=>{
  const transport=await host.accountTransportStatus(owner),groups=instances.listGroups(owner,twinId),ids=new Set(groups.map(g=>g.id));
  return {...transport,transportScope:'account',history:host.instanceHistory?.(owner,twinId)??[],resourceIssues:(host.instanceResourceIssues?.(owner,twinId)??[]).filter(issue=>ids.has(issue.groupId)),catchup:(host.instanceCatchupStatus?.(owner,twinId)??[]).filter(c=>ids.has(c.groupId)).map(c=>({groupId:c.groupId,state:c.state,reason:c.reason,through:c.through}))};
 },drafts:async(owner,twinId)=>{const groups=instances.listGroups(owner,twinId);return control.digitalTwins().deliveryHistory(owner,200,twinId).filter(d=>belongs(owner,twinId,d)).map(d=>({id:d.id,kind:d.kind==='resource_notice'?'resource_notice' as const:'task' as const,taskId:d.kind==='resource_notice'?null:d.taskId,groupName:groups.find(g=>g.id===d.authority.groupId)?.name??'已移除的群',text:d.text,digest:d.digest,revision:d.revision,status:d.status,createdAt:d.createdAt,updatedAt:d.updatedAt,expiresAt:d.expiresAt}));},telemetry:async(owner,twinId)=>{if(!host.instanceTelemetry)fail('UNAVAILABLE');return host.instanceTelemetry(owner,twinId);},decide:async(owner,twinId,id,input)=>{const draft=control.digitalTwins().deliveryDraft(id);if(!draft||!belongs(owner,twinId,draft))fail('NOT_FOUND');if(!host.instanceDecide)fail('UNAVAILABLE');return host.instanceDecide(owner,twinId,id,input);},sharePlan:async(owner,twinId,id,input)=>planner(twinId).plan(owner,id,{skills:input.skills,plugins:input.plugins,mcp:input.mcp,knowledge:input.knowledge??[]}),confirmShare:async(owner,twinId,id,input)=>groupView(await planner(twinId).confirm(owner,id,input.token))});
 let stopping=false,stopPromise:Promise<void>|null=null;const jobs=new Set<Promise<unknown>>();
 const track=<T>(work:()=>Promise<T>):Promise<T>=>{if(stopping)return Promise.reject(Error('twin_instance_host_stopped'));const job=Promise.resolve().then(work);jobs.add(job);void job.then(()=>jobs.delete(job),()=>jobs.delete(job));return job;};
 return {
  list:owner=>track(()=>service.list(owner)),create:(owner,input)=>track(()=>service.create(owner,input)),config:(owner,id)=>track(()=>service.config(owner,id)),
  saveConfig:(owner,id,input)=>track(async()=>{if(input.enabled===true){const before=instances.get(owner,id);if(!before||before.revision!==input.expectedRevision)fail('CONFLICT');for(const group of instances.listGroups(owner,id).filter(g=>g.enabled))if(!await host.prepareForAdmission(owner,group))fail('CONFLICT');}return service.saveConfig(owner,id,input);}),
  saveConfiguration:(owner,id,input)=>track(async()=>{const before=instances.get(owner,id);if(!before||before.revision!==input.expectedRevision)fail('CONFLICT');if(input.enabled??before.enabled){const patches=new Map(input.groups.map(group=>[group.id,group.enabled]));for(const group of instances.listGroups(owner,id))if((patches.get(group.id)??group.enabled)&&!await host.prepareForAdmission(owner,group))fail('CONFLICT');}return service.saveConfiguration(owner,id,input);}),
  archive:(owner,id,input)=>track(()=>service.archive(owner,id,input)),delete:(owner,id,input)=>track(()=>service.delete(owner,id,input)),search:(owner,id,q)=>track(()=>service.search(owner,id,q)),selectGroups:(owner,id,ids)=>track(()=>service.selectGroups(owner,id,ids)),groups:(owner,id)=>track(()=>service.groups(owner,id)),updateGroup:(owner,id,gid,input)=>track(()=>service.updateGroup(owner,id,gid,input)),catalog:(owner,id)=>track(async()=>{const base=await service.catalog(owner,id);const instance=instances.get(owner,id);const knowledge=instance?[...(agents.knowledge?.(owner,{ownerAccountId:owner,agentId:instance.agentId})??[])]:[];return {...base,knowledge};}),status:(owner,id)=>track(()=>service.status(owner,id)),drafts:(owner,id)=>track(()=>service.drafts(owner,id)),telemetry:(owner,id)=>track(()=>service.telemetry(owner,id)),monitorRetry:(owner,id,eid,input)=>track(()=>service.monitorRetry(owner,id,eid,input)),decide:(owner,id,did,input)=>track(()=>service.decide(owner,id,did,input)),sharePlan:(owner,id,gid,input)=>track(()=>service.sharePlan(owner,id,gid,input)),confirmShare:(owner,id,gid,input)=>track(()=>service.confirmShare(owner,id,gid,input)),
  stop:()=>{if(stopPromise)return stopPromise;stopping=true;service.stop();planners.clear();return stopPromise=Promise.allSettled([...jobs]).then(()=>{});},
 };
}
/** Production uses the managed DWS path with exact instance search authority, reusing the composition's contract host so a running listener's verification counts. */
export function createTwinInstanceHttpHost(control:PersonalControlStore,agents:Agents,host:Host,managed:ReturnType<typeof createManagedDwsContractHost>,resources?:ResourceAuthority):TwinInstanceHttpHost {
 const port=new ManagedTwinDwsPort(control,managed);return build(control,agents,host,resources,port.searchGroups.bind(port));
}
/** Fixture-only controlled search; never selected by production CLI or HTTP. */
export function createTwinInstanceHttpHostForTest(control:PersonalControlStore,agents:Agents,host:Host,options:{searchGroups:Search;resources?:ResourceAuthority}):TwinInstanceHttpHost {return build(control,agents,host,options.resources,options.searchGroups);}
