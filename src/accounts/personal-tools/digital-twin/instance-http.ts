import {z} from 'zod';
import {normalizeTwinAliases} from './aliases.ts';
import {twinKnowledgeSelectionSchema} from './knowledge-selection.ts';
import {twinKnowledgeContextView} from './knowledge-context.ts';
import {twinCandidates,twinCatalogView,twinDecisionInput,twinDraftView,twinGroupView,twinSearchInput,twinSelectionInput,twinShareConfirm,twinSharePlanView,twinShareRequest,twinStatusView} from './http.ts';

export const TWIN_INSTANCES_PREFIX='/api/auth/v1/personal-digital-twins';
const uuid=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const natural=z.number().int().nonnegative().safe();
const positive=natural.refine(n=>n>0);
const aliases=z.array(z.string().regex(/^[\p{L}\p{N}_-]{1,32}$/u)).max(8).transform(normalizeTwinAliases);
const name=z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f-\x9f]+$/u).refine(value=>value.isWellFormed());
const agent=z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const instructions=z.string().max(4000).refine(value=>value.isWellFormed() && ! /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value));
export const twinInstanceObserver=z.object({organizationId:z.string().min(1).max(128),subjectId:z.string().min(1).max(128),generation:natural}).strict();
export const twinInstanceView=z.object({id:uuid,name,agentId:agent,enabled:z.boolean(),revision:positive,defaultAliases:aliases,archivedAt:natural.nullable(),bindingCount:natural.nullable(),state:twinStatusView.shape.state.nullable(),observer:twinInstanceObserver,additionalInstructions:instructions,knowledge:twinKnowledgeSelectionSchema.default({mode:'inherit'})}).strict();
export const twinInstancesView=z.object({instances:z.array(twinInstanceView).max(500),legacyDefaultId:uuid.nullable()}).strict().refine(value=>new Set(value.instances.map(item=>item.id)).size===value.instances.length&&(!value.legacyDefaultId||value.instances.some(item=>item.id===value.legacyDefaultId)));
export const twinInstanceCreate=z.object({name,agentId:agent,defaultAliases:aliases.optional(),additionalInstructions:instructions.optional()}).strict();
export const twinInstancePatch=z.object({expectedRevision:positive,name:name.optional(),agentId:agent.optional(),enabled:z.boolean().optional(),defaultAliases:aliases.optional(),additionalInstructions:instructions.optional(),knowledge:twinKnowledgeSelectionSchema.optional()}).strict().refine(value=>Object.keys(value).some(key=>key!=='expectedRevision'));
export const twinInstanceArchive=z.object({expectedRevision:positive}).strict();
export const twinInstanceDelete=z.object({expectedRevision:positive}).strict();
export const twinInstanceGroupView=twinGroupView.extend({twinId:uuid,aliasOverride:aliases.nullable(),defaultReceiver:z.boolean()}).strict();
export const twinInstanceGroupPatch=z.object({expectedRevision:positive,enabled:z.boolean().optional(),replyMode:z.enum(['approval','automatic']).optional(),hostExecutionAuthorized:z.boolean().optional(),selfTriggerEnabled:z.boolean().optional(),aliasOverride:aliases.nullable().optional(),defaultReceiver:z.boolean().optional(),instructions:instructions.optional(),monitorEnabled:z.boolean().optional(),monitorAction:z.enum(['owner','group','prompt']).optional()}).strict().refine(value=>Object.keys(value).some(key=>key!=='expectedRevision'));
export const twinInstanceConfigurationGroup=z.object({expectedRevision:positive,enabled:z.boolean(),replyMode:z.enum(['approval','automatic']),hostExecutionAuthorized:z.boolean(),selfTriggerEnabled:z.boolean(),aliasOverride:aliases.nullable(),defaultReceiver:z.boolean(),instructions,monitorEnabled:z.boolean(),monitorAction:z.enum(['owner','group','prompt'])}).strict();
export const twinInstanceConfigurationPut=z.object({expectedRevision:positive,name:name.optional(),agentId:agent.optional(),enabled:z.boolean().optional(),defaultAliases:aliases.optional(),additionalInstructions:instructions.optional(),groups:z.array(twinInstanceConfigurationGroup.extend({id:uuid})).max(500).refine(items=>new Set(items.map(item=>item.id)).size===items.length)}).strict();
export const twinInstanceConfigurationView=z.object({instance:twinInstanceView,groups:z.array(twinInstanceGroupView).max(500)}).strict();
export const twinInstanceStatusView=twinStatusView.extend({transportScope:z.literal('account')}).strict();
export const twinMonitorEvaluationView=z.object({evaluationId:z.string().regex(/^[a-f0-9]{32}$/),twinId:uuid,groupId:uuid,messageId:z.string().min(1).max(4096),state:z.enum(['pending','ignored','skipped_triggered','skipped_stale','matched','queued','failed','overflow']),reason:z.string().max(160).nullable(),attempts:natural,nextAttemptAt:natural,taskId:z.string().max(128).nullable(),groupRevision:positive,monitorAction:z.enum(['owner','group','prompt']),createdAt:natural,updatedAt:natural}).strict();
export const twinMonitorRetryInput=z.object({}).strict();
export const twinInstanceCatalogView=twinCatalogView.omit({knowledge:true}).extend({knowledge:twinKnowledgeContextView}).strict();
const telemetryMessage=z.object({id:z.string().min(1).max(128),groupId:uuid,groupName:z.string().max(512),senderId:z.string().max(128),senderName:z.string().max(128).nullable(),text:z.string().max(512),at:natural.nullable(),triggered:z.boolean(),outcome:z.enum(['queued','active','completed','failed','cancelled','refused']).nullable().optional(),reason:z.string().max(128).nullable().optional(),taskId:z.string().max(128).nullable().optional(),replyStatus:z.string().max(32).nullable().optional(),evaluationId:z.string().regex(/^[a-f0-9]{32}$/).optional(),monitorState:z.enum(['pending','ignored','skipped_triggered','skipped_stale','matched','queued','failed','overflow']).optional(),monitorReason:z.string().max(160).nullable().optional()}).strict();
const telemetryTasks=z.object({active:natural,completed:natural,failed:natural,cancelled:natural}).strict();
const telemetryReplies=z.object({pending:natural,awaiting_approval:natural,sending:natural,accepted:natural,sent:natural,failed:natural,unknown:natural,cancelled:natural,expired:natural,rejected:natural}).strict();
const telemetryRefusals={refused:natural.optional(),refusedByReason:z.record(z.string().max(64),natural).optional(),tasks:telemetryTasks.optional(),replies:telemetryReplies.optional()};
const telemetryGroup=z.object({id:uuid,name:z.string().max(512),enabled:z.boolean(),messages:natural,senders:natural,messages24h:natural,triggers:natural,pending:natural,lastMessageAt:natural.nullable(),...telemetryRefusals}).strict();
/** Read-only observation surface: durable per-group totals plus the retained
 * window. It never exposes authority, drafts or outbound text. */
export const twinInstanceTelemetryView=z.object({generatedAt:natural,retention:z.object({perGroup:positive,recent:positive}).strict(),totals:z.object({messages:natural,senders:natural,messages24h:natural,triggers:natural,pending:natural,active:natural,lastMessageAt:natural.nullable(),...telemetryRefusals}).strict(),groups:z.array(telemetryGroup).max(500),messages:z.array(telemetryMessage).max(50)}).strict();
export type TwinInstanceView=z.infer<typeof twinInstanceView>;
export type TwinInstanceTelemetryView=z.infer<typeof twinInstanceTelemetryView>;
export type TwinInstanceCreate=z.infer<typeof twinInstanceCreate>;
export type TwinInstancePatch=z.infer<typeof twinInstancePatch>;
export type TwinInstanceGroupPatch=z.infer<typeof twinInstanceGroupPatch>;
export type TwinInstanceConfigurationPut=z.infer<typeof twinInstanceConfigurationPut>;
export interface TwinInstancesHttpPort {
 list(owner:string):Promise<z.infer<typeof twinInstancesView>>;
 create(owner:string,input:TwinInstanceCreate):Promise<TwinInstanceView>;
 config(owner:string,twinId:string):Promise<TwinInstanceView>;
 saveConfig(owner:string,twinId:string,input:TwinInstancePatch):Promise<TwinInstanceView>;
 saveConfiguration(owner:string,twinId:string,input:TwinInstanceConfigurationPut):Promise<z.infer<typeof twinInstanceConfigurationView>>;
 archive(owner:string,twinId:string,input:z.infer<typeof twinInstanceArchive>):Promise<TwinInstanceView>;
 delete(owner:string,twinId:string,input:z.infer<typeof twinInstanceDelete>):Promise<void>;
 search(owner:string,twinId:string,query:string):Promise<z.infer<typeof twinCandidates>>;
 selectGroups(owner:string,twinId:string,ids:string[]):Promise<Array<z.infer<typeof twinInstanceGroupView>>>;
 groups(owner:string,twinId:string):Promise<Array<z.infer<typeof twinInstanceGroupView>>>;
 updateGroup(owner:string,twinId:string,id:string,input:TwinInstanceGroupPatch):Promise<z.infer<typeof twinInstanceGroupView>>;
 catalog(owner:string,twinId:string):Promise<z.infer<typeof twinInstanceCatalogView>>;
 status(owner:string,twinId:string):Promise<z.infer<typeof twinInstanceStatusView>>;
 drafts(owner:string,twinId:string):Promise<Array<z.infer<typeof twinDraftView>>>;
 telemetry(owner:string,twinId:string):Promise<TwinInstanceTelemetryView>;
 monitorRetry(owner:string,twinId:string,evaluationId:string,input:z.infer<typeof twinMonitorRetryInput>):Promise<z.infer<typeof twinMonitorEvaluationView>>;
 decide(owner:string,twinId:string,id:string,input:z.infer<typeof twinDecisionInput>):Promise<z.infer<typeof twinDraftView>>;
 sharePlan(owner:string,twinId:string,id:string,input:z.infer<typeof twinShareRequest>):Promise<z.infer<typeof twinSharePlanView>>;
 confirmShare(owner:string,twinId:string,id:string,input:z.infer<typeof twinShareConfirm>):Promise<z.infer<typeof twinInstanceGroupView>>;
}
export type TwinInstancesRoute=
 |{kind:'twinInstances';action:'list'|'create'}
 |{kind:'twinInstances';action:'config'|'saveConfig'|'saveConfiguration'|'archive'|'delete'|'search'|'selectGroups'|'groups'|'catalog'|'status'|'drafts'|'telemetry';twinId:string}
 |{kind:'twinInstances';action:'updateGroup'|'sharePlan'|'confirmShare'|'decide';twinId:string;id:string}
 |{kind:'twinInstances';action:'monitorRetry';twinId:string;id:string};
type Input=<T>(schema:z.ZodType<T>,value:unknown)=>T;
type Reply=<T>(effect:()=>Promise<T>,schema:z.ZodType<T>,status?:number)=>Promise<Response>;
/** Route and DTO dispatch only. PersonalHttp retains authentication, Origin,
 * bounded body reads, pre/post-effect session checks and safe error rendering. */
export function twinInstancesRoute(path:string,method:string,input:Input):TwinInstancesRoute|null {
 if(path===TWIN_INSTANCES_PREFIX){if(method==='GET')return {kind:'twinInstances',action:'list'};if(method==='POST')return {kind:'twinInstances',action:'create'};return null;}
 if(!path.startsWith(TWIN_INSTANCES_PREFIX+'/'))return null;
 const detail=/^([^/]+)\/(config|configuration|archive|delete|group-search|groups|resources|status|drafts|telemetry)$/.exec(path.slice(TWIN_INSTANCES_PREFIX.length+1));
 if(detail){const suffix=detail[2],action=suffix==='config'?(method==='GET'?'config':method==='PATCH'?'saveConfig':null):suffix==='configuration'&&method==='PUT'?'saveConfiguration':suffix==='archive'&&method==='POST'?'archive':suffix==='delete'&&method==='POST'?'delete':suffix==='group-search'&&method==='POST'?'search':suffix==='groups'?(method==='GET'?'groups':method==='POST'?'selectGroups':null):method==='GET'?(suffix==='resources'?'catalog':suffix==='status'?'status':suffix==='drafts'?'drafts':suffix==='telemetry'?'telemetry':null):null;
  if(action)return {kind:'twinInstances',action,twinId:input(uuid,detail[1])};return null;}
 const monitor=/^([^/]+)\/monitor-evaluations\/([a-f0-9]{32})\/retry$/.exec(path.slice(TWIN_INSTANCES_PREFIX.length+1));
 if(monitor&&method==='POST')return {kind:'twinInstances',action:'monitorRetry',twinId:input(uuid,monitor[1]),id:monitor[2]!};
 const resource=/^([^/]+)\/(groups|drafts)\/([^/]+)(?:\/(share-plan|share-confirm|decision))?$/.exec(path.slice(TWIN_INSTANCES_PREFIX.length+1));
 if(resource){const action=resource[2]==='groups'?(resource[4]===undefined&&method==='PATCH'?'updateGroup':method==='POST'?(resource[4]==='share-plan'?'sharePlan':resource[4]==='share-confirm'?'confirmShare':null):null):resource[4]==='decision'&&method==='POST'?'decide':null;
  if(action)return {kind:'twinInstances',action,twinId:input(uuid,resource[1]),id:input(uuid,resource[3])};}
 return null;
}
export async function handleTwinInstanceRoute(route:TwinInstancesRoute,owner:string,body:unknown,port:TwinInstancesHttpPort,input:Input,reply:Reply):Promise<Response> {
 const instanceFor=(id:string)=>twinInstanceView.refine(value=>value.id===id);
 const groupFor=(twinId:string,id?:string)=>twinInstanceGroupView.refine(value=>value.twinId===twinId&&(id===undefined||value.id===id));
 switch(route.action){
  case 'list':return reply(()=>port.list(owner),twinInstancesView);
  case 'create':{const data=input(twinInstanceCreate,body);return reply(()=>port.create(owner,data),twinInstanceView.refine(value=>!value.enabled&&value.archivedAt===null&&value.bindingCount===0&&value.revision===1),201);}
  case 'config':return reply(()=>port.config(owner,route.twinId),instanceFor(route.twinId));
  case 'saveConfig':{const data=input(twinInstancePatch,body);return reply(()=>port.saveConfig(owner,route.twinId,data),instanceFor(route.twinId));}
  case 'saveConfiguration':{const data=input(twinInstanceConfigurationPut,body);return reply(()=>port.saveConfiguration(owner,route.twinId,data),twinInstanceConfigurationView.refine(value=>value.instance.id===route.twinId&&value.groups.every(group=>group.twinId===route.twinId)));}
  case 'archive':{const data=input(twinInstanceArchive,body);return reply(()=>port.archive(owner,route.twinId,data),instanceFor(route.twinId).refine(value=>!value.enabled&&value.archivedAt!==null));}
  case 'delete':{const data=input(twinInstanceDelete,body);return reply(()=>port.delete(owner,route.twinId,data),z.void(),204);}
  case 'search':{const data=input(twinSearchInput,body);return reply(()=>port.search(owner,route.twinId,data.query),twinCandidates);}
  case 'selectGroups':{const data=input(twinSelectionInput,body);return reply(()=>port.selectGroups(owner,route.twinId,data.candidateIds),z.array(groupFor(route.twinId)).max(500));}
  case 'groups':return reply(()=>port.groups(owner,route.twinId),z.array(groupFor(route.twinId)).max(500));
  case 'updateGroup':{const data=input(twinInstanceGroupPatch,body);return reply(()=>port.updateGroup(owner,route.twinId,route.id,data),groupFor(route.twinId,route.id));}
  case 'catalog':return reply(()=>port.catalog(owner,route.twinId),twinInstanceCatalogView);
  case 'status':return reply(()=>port.status(owner,route.twinId),twinInstanceStatusView);
  case 'drafts':return reply(()=>port.drafts(owner,route.twinId),z.array(twinDraftView).max(200));
  case 'telemetry':return reply(()=>port.telemetry(owner,route.twinId),twinInstanceTelemetryView);
  case 'monitorRetry':{const data=input(twinMonitorRetryInput,body);return reply(async()=>{const value=await port.monitorRetry(owner,route.twinId,route.id,data);if(!['pending','skipped_stale'].includes(value.state))throw Error('CONFLICT');return value;},twinMonitorEvaluationView.refine(value=>value.evaluationId===route.id&&value.twinId===route.twinId));}
  case 'decide':{const data=input(twinDecisionInput,body);return reply(()=>port.decide(owner,route.twinId,route.id,data),twinDraftView.refine(value=>value.id===route.id));}
  case 'sharePlan':{const data=input(twinShareRequest,body);return reply(()=>port.sharePlan(owner,route.twinId,route.id,data),twinSharePlanView);}
  case 'confirmShare':{const data=input(twinShareConfirm,body);return reply(()=>port.confirmShare(owner,route.twinId,route.id,data),groupFor(route.twinId,route.id));}
 }
}
