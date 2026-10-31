import {z} from 'zod';
import {fail} from '../control-validation.ts';
import type {TwinInstances,TwinInstance,TwinInstanceGroup} from './instances.ts';
import type {TwinIdentity,TwinCandidateInput} from './model.ts';
import {twinInstanceCreate,twinInstancePatch,twinInstanceArchive,twinInstanceGroupPatch,twinInstanceView,twinInstanceGroupView,twinInstanceStatusView,type TwinInstancesHttpPort,type TwinInstanceView,type TwinInstanceCreate,type TwinInstancePatch,type TwinInstanceGroupPatch} from './instance-http.ts';
import {twinCandidates,twinCatalogView,twinDecisionInput,twinDraftView,twinSearchInput,twinSelectionInput,twinShareRequest,twinShareConfirm,twinSharePlanView} from './http.ts';
type Store=Pick<TwinInstances,'list'|'get'|'legacyDefaultId'|'create'|'update'|'archive'|'listGroups'|'saveCandidates'|'selectGroups'|'updateGroupRouting'>;
type Callbacks=Pick<TwinInstancesHttpPort,'status'|'catalog'|'drafts'|'decide'|'sharePlan'|'confirmShare'>;
/** Host callbacks are instance-scoped trusted ports, never legacy-owner adapters.
 * Mutation callbacks must atomically recheck instance/group revisions, current
 * identity, draft/token ownership and authority at their own effect boundary.
 * The host retains drain/reconfigure and resource-provider lifetime ownership.
 */
export interface TwinInstanceServiceDeps extends Partial<Callbacks>{
 instances:Store;
 identity(owner:string):TwinIdentity;
 agentExists(owner:string,agentId:string):boolean;
 search?(identity:TwinIdentity,query:string,signal:AbortSignal,twinId:string):Promise<{candidates:TwinCandidateInput[];complete:boolean}>;
 changed?(owner:string,twinId:string):Promise<void>;
 now?:()=>number;
}
function parse<S extends z.ZodTypeAny>(schema:S,value:unknown):z.output<S> {const result=schema.safeParse(value);if(!result.success)fail('INVALID_INPUT');return result.data;}
const pureDisable=(patch:Record<string,unknown>)=>Object.keys(patch).length===1&&patch.enabled===false;
const same=(a:TwinIdentity,b:TwinIdentity)=>a.ownerAccountId===b.ownerAccountId&&a.organizationId===b.organizationId&&a.subjectId===b.subjectId&&a.generation===b.generation;
const groupView=(group:TwinInstanceGroup)=>parse(twinInstanceGroupView,{id:group.id,twinId:group.twinId,name:group.name,enabled:group.enabled,replyMode:group.replyMode,hostExecutionAuthorized:group.hostExecutionAuthorized,selfTriggerEnabled:group.selfTriggerEnabled,triggerAliases:group.triggerAliases,aliasOverride:group.aliasOverride,defaultReceiver:group.defaultReceiver,revision:group.revision,share:{skills:group.shareScope.skills.items.flatMap(item=>item.kind==='skill'?[item.name]:[]),plugins:group.shareScope.plugins.map(item=>({id:item.pluginId,level:item.confirmedLevel})),mcp:group.shareScope.mcp.map(server=>({serverId:server.serverId,tools:server.tools.map(tool=>({name:tool.name,level:tool.confirmedLevel}))}))}});
/** Instance-specific DTO/service adapter. No database handles or legacy fallback. */
export class TwinInstanceService implements TwinInstancesHttpPort {
 private stopped=false;
 private searches=new Set<AbortController>();
 constructor(private readonly deps:TwinInstanceServiceDeps){}
 stop():void {this.stopped=true;for(const controller of this.searches)controller.abort();this.searches.clear();}
 private live():void {if(this.stopped)fail('UNAVAILABLE');}
 private get(owner:string,id:string,write=false):TwinInstance {this.live();const instance=this.deps.instances.get(owner,id);if(!instance||instance.ownerAccountId!==owner||instance.id!==id)fail('NOT_FOUND');if(write){if(instance.archivedAt!==null)fail('CONFLICT');const identity=this.deps.identity(owner);if(identity.ownerAccountId!==owner||!same(instance.identity,identity))fail('CONFLICT');}return instance;}
 private current(before:TwinInstance,write=false):TwinInstance {const after=this.get(before.ownerAccountId,before.id,write);if(after.revision!==before.revision||!same(before.identity,after.identity)||after.archivedAt!==before.archivedAt)fail('CONFLICT');return after;}
 private group(owner:string,id:string,gid:string,revision?:number,write=true):TwinInstanceGroup {const instance=this.get(owner,id,write);const g=this.deps.instances.listGroups(owner,id).find(g=>g.id===gid);if(!g||g.twinId!==id)fail('NOT_FOUND');if(write&&!same(g.identity,instance.identity))fail('CONFLICT');if(revision!==undefined&&g.revision!==revision)fail('CONFLICT');return g;}
 private view(instance:TwinInstance):TwinInstanceView {const groups=this.deps.instances.listGroups(instance.ownerAccountId,instance.id);if(groups.some(g=>g.twinId!==instance.id))fail('CONFLICT');return parse(twinInstanceView,{id:instance.id,name:instance.name,agentId:instance.agentId,enabled:instance.enabled,revision:instance.revision,defaultAliases:instance.defaultAliases,archivedAt:instance.archivedAt,bindingCount:groups.length,state:null});}
 async list(owner:string){this.live();const instances=this.deps.instances.list(owner);if(instances.length>500||instances.some(i=>i.ownerAccountId!==owner))fail('CONFLICT');const legacyDefaultId=this.deps.instances.legacyDefaultId(owner);if(legacyDefaultId&&!instances.some(i=>i.id===legacyDefaultId))fail('CONFLICT');return {instances:instances.map(i=>this.view(i)),legacyDefaultId};}
 async config(owner:string,id:string){return this.view(this.get(owner,id));}
 async create(owner:string,input:TwinInstanceCreate){this.live();const data=parse(twinInstanceCreate,input);if(!this.deps.agentExists(owner,data.agentId))fail('NOT_FOUND');const identity=this.deps.identity(owner);if(identity.ownerAccountId!==owner)fail('CONFLICT');const created=this.deps.instances.create(owner,{...data,identity});if(created.enabled||created.archivedAt!==null||created.revision!==1)fail('CONFLICT');await this.changed(created);return this.view(created);}
 async saveConfig(owner:string,id:string,input:TwinInstancePatch){const {expectedRevision,...patch}=parse(twinInstancePatch,input),before=this.get(owner,id,!pureDisable(patch));if(before.revision!==expectedRevision)fail('CONFLICT');if(patch.agentId!==undefined&&!this.deps.agentExists(owner,patch.agentId))fail('NOT_FOUND');const saved=this.deps.instances.update(owner,id,expectedRevision,{...(patch.name===undefined?{}:{name:patch.name}),...(patch.agentId===undefined?{}:{agentId:patch.agentId}),...(patch.enabled===undefined?{}:{enabled:patch.enabled}),...(patch.defaultAliases===undefined?{}:{defaultAliases:patch.defaultAliases})});await this.changed(saved);return this.view(saved);}
 async archive(owner:string,id:string,input:Parameters<TwinInstancesHttpPort['archive']>[2]){this.get(owner,id);const data=parse(twinInstanceArchive,input);const saved=this.deps.instances.archive(owner,id,data.expectedRevision,this.now());await this.changed(saved);return this.view(saved);}
 private async changed(instance:TwinInstance):Promise<void>{if(this.deps.changed){try{await this.deps.changed(instance.ownerAccountId,instance.id);}catch{fail('UNAVAILABLE');}}this.current(instance);}
 private now(){return this.deps.now?.()??Date.now();}
 async search(owner:string,id:string,query:string){const before=this.get(owner,id,true),data=parse(twinSearchInput,{query});if(!this.deps.search)fail('UNAVAILABLE');const controller=new AbortController();this.searches.add(controller);try{
  const found=await this.deps.search({...before.identity},data.query,controller.signal,id);this.current(before,true);if(controller.signal.aborted)fail('CONFLICT');
  if(typeof found.complete!=='boolean'||!Array.isArray(found.candidates)||found.candidates.length>500)fail('INVALID_INPUT');
  const candidates=this.deps.instances.saveCandidates(owner,id,found.candidates,this.now());return parse(twinCandidates,{complete:found.complete,candidates:candidates.map(c=>({id:c.id,name:c.name,hint:c.conversationId.slice(-8),expiresAt:c.expiresAt}))});
 }finally{this.searches.delete(controller);}}
 async groups(owner:string,id:string){this.get(owner,id);return this.deps.instances.listGroups(owner,id).map(g=>{if(g.twinId!==id)fail('CONFLICT');return groupView(g);});}
 async selectGroups(owner:string,id:string,ids:string[]){const before=this.get(owner,id,true);const data=parse(twinSelectionInput,{candidateIds:ids});const selected=this.deps.instances.selectGroups(owner,id,data.candidateIds,this.now()).map(g=>{if(g.twinId!==id)fail('CONFLICT');return groupView(g);});await this.changed(before);return selected;}
 async updateGroup(owner:string,id:string,gid:string,input:TwinInstanceGroupPatch){const {expectedRevision,...patch}=parse(twinInstanceGroupPatch,input);this.group(owner,id,gid,expectedRevision,!pureDisable(patch));const result=this.deps.instances.updateGroupRouting(owner,id,gid,expectedRevision,{...(patch.enabled===undefined?{}:{enabled:patch.enabled}),...(patch.replyMode===undefined?{}:{replyMode:patch.replyMode}),...(patch.aliasOverride===undefined?{}:{aliasOverride:patch.aliasOverride}),...(patch.defaultReceiver===undefined?{}:{defaultReceiver:patch.defaultReceiver}),...(patch.hostExecutionAuthorized===undefined?{}:{hostExecutionAuthorized:patch.hostExecutionAuthorized}),...(patch.selfTriggerEnabled===undefined?{}:{selfTriggerEnabled:patch.selfTriggerEnabled})});if(result.twinId!==id||result.id!==gid)fail('CONFLICT');await this.changed(this.get(owner,id));return groupView(result);}
 async catalog(owner:string,id:string){const before=this.get(owner,id);if(!this.deps.catalog)fail('UNAVAILABLE');const value=await this.deps.catalog(owner,id);this.current(before);return parse(twinCatalogView,value);}
 async status(owner:string,id:string){const before=this.get(owner,id);if(!this.deps.status)fail('UNAVAILABLE');const value=await this.deps.status(owner,id);this.current(before);return parse(twinInstanceStatusView,value);}
 async drafts(owner:string,id:string){const before=this.get(owner,id);if(!this.deps.drafts)fail('UNAVAILABLE');const value=await this.deps.drafts(owner,id);this.current(before);return parse(z.array(twinDraftView).max(200),value);}
 async decide(owner:string,id:string,did:string,input:Parameters<TwinInstancesHttpPort['decide']>[3]){const before=this.get(owner,id,true),data=parse(twinDecisionInput,input);if(!this.deps.decide)fail('UNAVAILABLE');const drafts=await this.drafts(owner,id);this.current(before,true);const draft=drafts.find(d=>d.id===did);if(!draft)fail('NOT_FOUND');if(draft.revision!==data.revision||draft.digest!==data.digest)fail('CONFLICT');const result=await this.deps.decide(owner,id,did,data);this.current(before,true);if(result.id!==did)fail('CONFLICT');return parse(twinDraftView,result);}
 async sharePlan(owner:string,id:string,gid:string,input:Parameters<TwinInstancesHttpPort['sharePlan']>[3]){const before=this.get(owner,id,true),data=parse(twinShareRequest,input);this.group(owner,id,gid,data.expectedRevision);if(!this.deps.sharePlan)fail('UNAVAILABLE');const result=await this.deps.sharePlan(owner,id,gid,data);this.current(before,true);this.group(owner,id,gid,data.expectedRevision);return parse(twinSharePlanView,result);}
 async confirmShare(owner:string,id:string,gid:string,input:Parameters<TwinInstancesHttpPort['confirmShare']>[3]){const before=this.get(owner,id,true),data=parse(twinShareConfirm,input);this.group(owner,id,gid,data.expectedRevision);if(!this.deps.confirmShare)fail('UNAVAILABLE');const result=await this.deps.confirmShare(owner,id,gid,data);this.current(before,true);if(result.twinId!==id||result.id!==gid)fail('CONFLICT');const view=parse(twinInstanceGroupView,result);await this.changed(before);return view;}
}
