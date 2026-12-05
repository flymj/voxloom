import {twinContextReadSql} from './passive-observation.ts';
import type {Database} from 'bun:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import type {TwinIdentity} from './model.ts';
import type {TwinMessage} from './admission.ts';
import {normalizeTwinAliases,matchesTwinAlias} from './aliases.ts';
import {TwinStore,noticeText} from './store.ts';
import type {TwinDraft} from './model.ts';
import {routeTwinReceipt,type TwinRouteSnapshot,type TwinRouteResult} from './routing.ts';
import {TwinMonitorStore,type MonitorState,type MonitorEvaluation} from './monitor-store.ts';
import {parseTwinInstanceScopeFingerprint,twinInstanceScopeFingerprint} from './knowledge-admission.ts';

export type TwinTelemetryTasks = {active:number;completed:number;failed:number;cancelled:number};
export const TWIN_REPLY_STATUSES = ['pending','awaiting_approval','sending','accepted','sent','failed','unknown','cancelled','expired','rejected'] as const;
export type TwinTelemetryReplies = Record<typeof TWIN_REPLY_STATUSES[number],number>;
export type TwinTelemetryOutcome = 'queued'|'active'|'completed'|'failed'|'cancelled'|'refused';
/** `triggers` = distinct messages routed to this twin/group (queued, admitted or finished; refusals are counted separately in `refused`). */
export interface TwinTelemetryGroup {id:string;name:string;enabled:boolean;messages:number;senders:number;messages24h:number;triggers:number;pending:number;lastMessageAt:number|null;refused:number;refusedByReason:Record<string,number>;tasks:TwinTelemetryTasks;replies:TwinTelemetryReplies}
export interface TwinTelemetryMessage {id:string;groupId:string;groupName:string;senderId:string;senderName:string|null;text:string;at:number|null;triggered:boolean;outcome:TwinTelemetryOutcome|null;reason:string|null;taskId:string|null;replyStatus:string|null;evaluationId?:string;monitorState?:MonitorState;monitorReason?:string|null}
export interface TwinTelemetry {generatedAt:number;retention:{perGroup:number;recent:number};totals:{messages:number;senders:number;messages24h:number;triggers:number;pending:number;active:number;lastMessageAt:number|null;refused:number;refusedByReason:Record<string,number>;tasks:TwinTelemetryTasks;replies:TwinTelemetryReplies};groups:TwinTelemetryGroup[];messages:TwinTelemetryMessage[]}
const zeroTasks=():TwinTelemetryTasks=>({active:0,completed:0,failed:0,cancelled:0});
const zeroReplies=():TwinTelemetryReplies=>Object.fromEntries(TWIN_REPLY_STATUSES.map(k=>[k,0])) as TwinTelemetryReplies;
const MONITOR_REASON_CODES=new Set(['monitor_invalid_result','monitor_completion_failed','evaluation_overflow','evaluation_expired','original_trigger_exists','message_expired','not_text','self_message','twin_monitor_model_unavailable']);
function monitorReasonCode(evaluation:MonitorEvaluation):string|null {
 if(evaluation.state==='skipped_stale')return 'monitor_stale';
 if(evaluation.state==='skipped_triggered')return 'original_trigger_exists';
 if(MONITOR_REASON_CODES.has(evaluation.reason??''))return evaluation.reason;
 if(evaluation.state==='pending'||evaluation.state==='failed'||evaluation.state==='overflow')return 'monitor_completion_failed';
 return null;
}
type Candidate = TwinRouteSnapshot['candidates'][number] & {configRevision:number;groupRevision:number;agentId:string;agentRevision:number|null;scopeFingerprint:string;contextEpoch:string};
type Frozen = {candidates:Candidate[]};
type Receipt = {state:string;first_intake:number|null;expires_at:number|null;snapshot_json:string|null;body:string|null;mentioned:number;sender_id:string|null;self_id:string|null};
export interface TwinInstanceTriggerClaim {
 token:string;record:TwinMessage;records?:readonly TwinMessage[];groupId:string;agentId:string;agentRevision:number;expiresAt:number;knowledgeFingerprint?:string;triggerReason?:'text_alias'|'platform_mention'|'content_monitor';monitorAction?:'owner'|'group'|'prompt';evaluationId?:string;groupRevision?:number;
}
export interface TwinInstanceKnowledgeExpectation {identityJson:string;conversationId:string;configRevision:number;groupRevision:number;agentId:string;agentRevision:number;groupFingerprint:string}
export type TwinInstanceKnowledgePreparer=(owner:string,twinId:string,groupId:string,expected:TwinInstanceKnowledgeExpectation)=>Promise<string|null>;
const instanceGroupScopeSql=`CASE WHEN substr(t.scope_fingerprint,1,1)='{' AND json_valid(t.scope_fingerprint) THEN json_extract(t.scope_fingerprint,'$.group') ELSE t.scope_fingerprint END`;
const BATCH_SETTLE_MS=2000,MAX_BATCH_MESSAGES=32,MAX_BATCH_BYTES=4*1024*1024;
/** Persists intake and routing in one write transaction. Call only after identity-wide AI echo filtering. */
export const OWNER_CONTEXT_MAX_BYTES=48*1024;
export interface TwinOwnerContext {twins:Array<{twinId:string;name:string;enabled:boolean;groups:Array<{groupId:string;name:string;enabled:boolean;messages:number}>}>;messages:Array<{twinId:string;groupId:string;groupName:string;messageId:string;senderId:string;senderName:string|null;text:string;at:number|null}>;truncated:boolean}
export class TwinReceipts {
 readonly #contextReadSql: string;
 readonly #knowledgePreparing=new Set<string>();
 readonly #legacyKnowledge=new Set<string>();
 constructor(private readonly db:Database,private readonly isUserEnabled:(owner:string)=>boolean,private readonly agentRevision:(owner:string,agentId:string)=>number|null,private readonly prepareKnowledge?:TwinInstanceKnowledgePreparer) { this.#contextReadSql=twinContextReadSql(db); }
 /** Start async catalog work outside SQLite. The next consumer tick claims the frozen composite or the proven-legacy row. */
 #prepareInstanceKnowledge(owner:string,twinId:string,now:number):boolean {
  if(!this.prepareKnowledge)return false;
  const row=this.db.query<{identity_json:string;conversation_id:string;group_id:string;config_revision:number;group_revision:number;agent_id:string;agent_revision:number;scope_fingerprint:string},[string,string,number,number]>(`SELECT t.identity_json,t.conversation_id,t.group_id,t.config_revision,t.group_revision,t.agent_id,t.agent_revision,t.scope_fingerprint FROM twin_instance_triggers t JOIN twin_instances i ON i.id=t.twin_id JOIN twin_groups g ON g.id=t.group_id AND g.twin_id=i.id WHERE i.owner=? AND t.twin_id=? AND t.expires_at>? AND (t.claim_until IS NULL OR t.claim_until<=?) AND substr(t.scope_fingerprint,1,1)<>'{' AND json_extract(g.scope_json,'$.fingerprint')=t.scope_fingerprint ORDER BY t.expires_at,t.message_id LIMIT 1`).get(owner,twinId,now,now);
  if(!row)return false;
  const expected={identityJson:row.identity_json,conversationId:row.conversation_id,configRevision:row.config_revision,groupRevision:row.group_revision,agentId:row.agent_id,agentRevision:row.agent_revision,groupFingerprint:row.scope_fingerprint};
  const key=JSON.stringify([owner,twinId,row.group_id,expected]);
  if(this.#legacyKnowledge.has(key))return false;
  if(this.#knowledgePreparing.has(key))return true;
  this.#knowledgePreparing.add(key);
  queueMicrotask(()=>{void (async()=>{
   try {
    const knowledge=await this.prepareKnowledge!(owner,twinId,row.group_id,expected);
    if(knowledge===null){this.#legacyKnowledge.add(key);return;}
    if(!/^[a-f0-9]{64}$/u.test(knowledge))throw Error('twin_knowledge_invalid');
    this.db.transaction(()=>{
     const current=this.db.query<{revision:number},[string,string]>('SELECT revision FROM twin_instances WHERE id=? AND owner=?').get(twinId,owner);
     if(!current||current.revision!==expected.configRevision)return;
     this.db.query(`UPDATE twin_instance_triggers SET scope_fingerprint=? WHERE twin_id=? AND group_id=? AND identity_json=? AND conversation_id=? AND config_revision=? AND group_revision=? AND agent_id=? AND agent_revision=? AND scope_fingerprint=?`).run(twinInstanceScopeFingerprint(expected.groupFingerprint,knowledge),twinId,row.group_id,row.identity_json,row.conversation_id,expected.configRevision,expected.groupRevision,expected.agentId,expected.agentRevision,expected.groupFingerprint);
    }).immediate();
   } catch { /* A failed or changed preparation stays queued and retries without acquiring authority. */ }
   finally {this.#knowledgePreparing.delete(key);}
  })();});
  return true;
 }
 history(owner:string,twinId:string):Array<{reason:string;recordedAt:number}> {
  if(!this.isUserEnabled(owner))return [];
  return this.db.query<{reason:string;recorded_at:number},[string,string]>('SELECT h.reason,h.recorded_at FROM twin_instance_trigger_history h JOIN twin_instances i ON i.id=h.twin_id WHERE i.owner=? AND i.id=? ORDER BY h.recorded_at DESC LIMIT 50').all(owner,twinId).map(row=>({reason:row.reason,recordedAt:row.recorded_at}));
 }
 /** Owner-only read of the retained group context of the owner's own (non-archived) twins. Bounded: limit 1..100, text 1000 chars, 48 KiB total. Never throws for unknown scope. */
 ownerContext(owner:string,filter:{twinId?:string|undefined;groupId?:string|undefined;since?:number|undefined;limit?:number|undefined}):TwinOwnerContext {
  const empty:TwinOwnerContext={twins:[],messages:[],truncated:false};
  if(!this.isUserEnabled(owner))return empty;
  const limit=Math.min(100,Math.max(1,Number.isFinite(filter.limit)?Math.trunc(filter.limit!):50));
  const twinRows=this.db.query<{id:string;name:string;enabled:number},[string,string|null]>('SELECT id,name,enabled FROM twin_instances WHERE owner=? AND archived_at IS NULL AND (?2 IS NULL OR id=?2) ORDER BY name,id').all(owner,filter.twinId??null);
  if(twinRows.length===0)return empty;
  const groupRows=this.db.query<{id:string;twin_id:string;name:string;enabled:number;messages:number},[string,string|null,string|null]>('SELECT g.id,g.twin_id,g.name,g.enabled,(SELECT count(*) FROM twin_instance_context x WHERE x.twin_id=g.twin_id AND x.identity_json=g.identity_json AND x.conversation_id=g.conversation_id AND x.context_epoch=g.context_epoch) AS messages FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE g.owner=?1 AND i.owner=?1 AND i.archived_at IS NULL AND (?2 IS NULL OR g.twin_id=?2) AND (?3 IS NULL OR g.id=?3) ORDER BY g.name,g.id').all(owner,filter.twinId??null,filter.groupId??null);
  const twins=twinRows.map(t=>({twinId:t.id,name:t.name,enabled:t.enabled===1,groups:groupRows.filter(g=>g.twin_id===t.id).map(g=>({groupId:g.id,name:g.name,enabled:g.enabled===1,messages:g.messages}))}));
  const since=filter.since!==undefined&&Number.isFinite(filter.since)?filter.since:null;
  const rows=this.db.query<{twin_id:string;group_id:string;group_name:string;message_id:string;sender_id:string|null;sender_name:string|null;text:string|null;at:number|null},[string,string|null,string|null,number|null,number]>(`SELECT x.twin_id,g.id AS group_id,g.name AS group_name,x.message_id,json_extract(x.message_json,'$.senderId') AS sender_id,json_extract(x.message_json,'$.senderName') AS sender_name,json_extract(x.message_json,'$.text') AS text,r.first_intake AS at FROM twin_instance_context x JOIN twin_groups g ON g.twin_id=x.twin_id AND g.identity_json=x.identity_json AND g.conversation_id=x.conversation_id AND g.context_epoch=x.context_epoch JOIN twin_instances i ON i.id=x.twin_id LEFT JOIN twin_route_receipts r ON r.identity_json=x.identity_json AND r.conversation_id=x.conversation_id AND r.message_id=x.message_id WHERE g.owner=?1 AND i.owner=?1 AND i.archived_at IS NULL AND (?2 IS NULL OR x.twin_id=?2) AND (?3 IS NULL OR g.id=?3) AND (?4 IS NULL OR r.first_intake>=?4) ORDER BY x.id DESC LIMIT ?5`).all(owner,filter.twinId??null,filter.groupId??null,since,limit+1);
  let truncated=rows.length>limit;
  const messages=rows.slice(0,limit).reverse().map(row=>({twinId:row.twin_id,groupId:row.group_id,groupName:row.group_name,messageId:row.message_id,senderId:String(row.sender_id??'').slice(0,200),senderName:row.sender_name===null?null:String(row.sender_name).slice(0,200),text:String(row.text??'').slice(0,1000),at:row.at}));
  const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value),'utf8');
  // Snake-case keys in the wire result are slightly longer; keep headroom.
  let budget=OWNER_CONTEXT_MAX_BYTES-bytes(twins)-1024-messages.length*48;
  let total=messages.reduce((n,m)=>n+bytes(m),0);
  while(messages.length>0&&total>budget){total-=bytes(messages.shift());truncated=true;}
  return {twins,messages,truncated};
 }
 /** Read-only observation surface. Counts come from durable receipts; the
  * message stream is the retained per-group window only (500 per group). */
 telemetry(owner:string,twinId:string,now:number):TwinTelemetry {
  const empty:TwinTelemetry={generatedAt:now,retention:{perGroup:500,recent:50},totals:{messages:0,senders:0,messages24h:0,triggers:0,pending:0,active:0,lastMessageAt:null,refused:0,refusedByReason:{},tasks:zeroTasks(),replies:zeroReplies()},groups:[],messages:[]};
  if(!this.isUserEnabled(owner) || !Number.isSafeInteger(now) || now<0)return empty;
  if(!this.db.query('SELECT 1 FROM twin_instances WHERE owner=? AND id=?').get(owner,twinId))return empty;
  const since=now-86_400_000;
  const groups=this.db.query<{id:string;name:string;enabled:number;conversation_id:string},[string,string]>('SELECT id,name,enabled,conversation_id FROM twin_groups WHERE owner=? AND twin_id=? ORDER BY name,id').all(owner,twinId);
  const counts=this.db.query<{group_id:string;messages:number;senders:number;messages24h:number;last_message_at:number|null},[number,string,string]>(`SELECT g.id AS group_id,count(x.id) AS messages,count(DISTINCT json_extract(x.message_json,'$.senderId')) AS senders,coalesce(sum(CASE WHEN r.first_intake>=? THEN 1 ELSE 0 END),0) AS messages24h,max(r.first_intake) AS last_message_at FROM twin_groups g LEFT JOIN twin_instance_context x ON x.twin_id=g.twin_id AND x.identity_json=g.identity_json AND x.conversation_id=g.conversation_id AND x.context_epoch=g.context_epoch LEFT JOIN twin_route_receipts r ON r.identity_json=x.identity_json AND r.conversation_id=x.conversation_id AND r.message_id=x.message_id WHERE g.owner=? AND g.twin_id=? GROUP BY g.id`).all(since,owner,twinId);
  const pending=this.db.query<{group_id:string;n:number},[string,string]>('SELECT t.group_id AS group_id,count(*) AS n FROM twin_instance_triggers t JOIN twin_instances i ON i.id=t.twin_id WHERE i.owner=? AND t.twin_id=? GROUP BY t.group_id').all(owner,twinId);
  const totals=this.db.query<{messages:number;senders:number;messages24h:number;last_message_at:number|null},[number,string,string]>(`SELECT count(x.id) AS messages,count(DISTINCT json_extract(x.message_json,'$.senderId')) AS senders,coalesce(sum(CASE WHEN r.first_intake>=? THEN 1 ELSE 0 END),0) AS messages24h,max(r.first_intake) AS last_message_at FROM twin_instance_context x JOIN twin_groups g ON g.twin_id=x.twin_id AND g.identity_json=x.identity_json AND g.conversation_id=x.conversation_id AND g.context_epoch=x.context_epoch LEFT JOIN twin_route_receipts r ON r.identity_json=x.identity_json AND r.conversation_id=x.conversation_id AND r.message_id=x.message_id WHERE x.twin_id=? AND g.owner=?`).get(since,twinId,owner)!;
  const pendingTotal=this.db.query<{n:number},[string,string]>('SELECT count(*) AS n FROM twin_instance_triggers t JOIN twin_instances i ON i.id=t.twin_id WHERE i.owner=? AND t.twin_id=?').get(owner,twinId)!.n;
  const active=this.db.query<{n:number},[string,string]>('SELECT count(*) AS n FROM twin_instance_active a JOIN twin_instances i ON i.id=a.twin_id WHERE i.owner=? AND a.twin_id=?').get(owner,twinId)!.n;
  const recent=this.db.query<{conversation_id:string;message_id:string;sender_id:string|null;sender_name:string|null;text:string|null;at:number|null},[string,string]>(`SELECT x.conversation_id,x.message_id,json_extract(x.message_json,'$.senderId') AS sender_id,json_extract(x.message_json,'$.senderName') AS sender_name,json_extract(x.message_json,'$.text') AS text,r.first_intake AS at FROM twin_instance_context x JOIN twin_groups g ON g.twin_id=x.twin_id AND g.identity_json=x.identity_json AND g.conversation_id=x.conversation_id AND g.context_epoch=x.context_epoch LEFT JOIN twin_route_receipts r ON r.identity_json=x.identity_json AND r.conversation_id=x.conversation_id AND r.message_id=x.message_id WHERE x.twin_id=? AND g.owner=? ORDER BY x.id DESC LIMIT 50`).all(twinId,owner);
  const groupByConv=new Map(groups.map(group=>[group.conversation_id,group.id])),byConversation=new Map(groups.map(group=>[group.conversation_id,group]));
  const countByGroup=new Map(counts.map(row=>[row.group_id,row])),pendingByGroup=new Map(pending.map(row=>[row.group_id,row.n]));
  // Routed messages (key conversation|message): queued triggers, admitted/finished task requests, and refusals.
  type Routed={groupId:string|null;queued:boolean;taskId:string|null;fact:string|null;factReason:string|null;refusal:string|null};
  const routed=new Map<string,Routed>(),keyOf=(conv:string,msg:string)=>conv+'\u0000'+msg,entry=(conv:string,msg:string)=>{const k=keyOf(conv,msg);let e=routed.get(k);if(!e){e={groupId:groupByConv.get(conv)??null,queued:false,taskId:null,fact:null,factReason:null,refusal:null};routed.set(k,e);}return e;};
  for(const t of this.db.query<{group_id:string;conversation_id:string;message_id:string},[string]>('SELECT group_id,conversation_id,message_id FROM twin_instance_triggers WHERE twin_id=?').all(twinId)){const e=entry(t.conversation_id,t.message_id);e.queued=true;e.groupId=t.group_id;}
  const activeTasks=new Set<string>();
  for(const a of this.db.query<{conversation_id:string;message_id:string;task_id:string},[string]>('SELECT conversation_id,message_id,task_id FROM twin_instance_active WHERE twin_id=?').all(twinId)){const e=entry(a.conversation_id,a.message_id);e.taskId=a.task_id;activeTasks.add(a.task_id);}
  const taskGroup=new Map<string,string|null>();
  for(const q of this.db.query<{request_id:string;group_id:string|null;conversation_id:string|null;message_id:string|null;batch_ids:string|null;fact:string|null;fact_reason:string|null},[string,string]>(`SELECT p.request_id,json_extract(p.source_json,'$.digitalTwin.groupId') AS group_id,json_extract(p.source_json,'$.conversationId') AS conversation_id,json_extract(p.source_json,'$.messageId') AS message_id,json_extract(p.source_json,'$.digitalTwin.batchMessageIds') AS batch_ids,(SELECT f.status FROM twin_result_facts f WHERE f.task_id=p.request_id ORDER BY f.recorded_at DESC LIMIT 1) AS fact,(SELECT f.reason FROM twin_result_facts f WHERE f.task_id=p.request_id ORDER BY f.recorded_at DESC LIMIT 1) AS fact_reason FROM personal_requests p WHERE p.user_id=? AND json_extract(p.source_json,'$.provider')='digital_twin' AND json_extract(p.source_json,'$.digitalTwin.twinId')=?`).all(owner,twinId)){
   taskGroup.set(q.request_id,q.group_id??(q.conversation_id?groupByConv.get(q.conversation_id)??null:null));
   if(q.conversation_id===null||q.message_id===null)continue;
   const ids=q.batch_ids?JSON.parse(q.batch_ids) as string[]:[q.message_id];for(const id of ids){const e=entry(q.conversation_id,id);e.taskId=q.request_id;e.fact=q.fact;e.factReason=q.fact_reason;if(q.group_id)e.groupId=q.group_id;}
  }
  const refusedTotal:Record<string,number>={},refusedByGroup=new Map<string,Record<string,number>>(),refusedN=new Map<string,number>();let refusedAll=0;
  for(const h of this.db.query<{conversation_id:string;message_id:string;reason:string},[string]>('SELECT conversation_id,message_id,reason FROM twin_instance_trigger_history WHERE twin_id=?').all(twinId)){
   refusedAll++;refusedTotal[h.reason]=(refusedTotal[h.reason]??0)+1;const gid=groupByConv.get(h.conversation_id);
   if(gid){refusedN.set(gid,(refusedN.get(gid)??0)+1);const m=refusedByGroup.get(gid)??{};m[h.reason]=(m[h.reason]??0)+1;refusedByGroup.set(gid,m);}
   const e=routed.get(keyOf(h.conversation_id,h.message_id));
   if(!e)routed.set(keyOf(h.conversation_id,h.message_id),{groupId:gid??null,queued:false,taskId:null,fact:null,factReason:null,refusal:h.reason});else if(!e.queued&&!e.taskId)e.refusal=h.reason;
  }
  // A message that was only refused is not "routed": it never reached the twin's queue.
  const isRouted=(e:Routed)=>e.queued||e.taskId!==null;
  const outcomeOf=(e:Routed):TwinTelemetryOutcome|null=>e.fact==='completed'||e.fact==='failed'||e.fact==='cancelled'?e.fact:e.taskId!==null?'active':e.queued?'queued':e.refusal!==null?'refused':null;
  const triggersByGroup=new Map<string,number>();let triggersAll=0;
  for(const e of routed.values()){if(!isRouted(e))continue;triggersAll++;if(e.groupId)triggersByGroup.set(e.groupId,(triggersByGroup.get(e.groupId)??0)+1);}
  const tasksAll=zeroTasks(),tasksByGroup=new Map<string,TwinTelemetryTasks>(),tasksOf=(gid:string)=>{let t=tasksByGroup.get(gid);if(!t){t=zeroTasks();tasksByGroup.set(gid,t);}return t;};
  tasksAll.active=active;
  for(const id of activeTasks){const gid=taskGroup.get(id);if(gid)tasksOf(gid).active++;}
  for(const q of this.db.query<{request_id:string;fact:string},[string,string]>(`SELECT p.request_id,(SELECT f.status FROM twin_result_facts f WHERE f.task_id=p.request_id ORDER BY f.recorded_at DESC LIMIT 1) AS fact FROM personal_requests p WHERE p.user_id=? AND json_extract(p.source_json,'$.provider')='digital_twin' AND json_extract(p.source_json,'$.digitalTwin.twinId')=?`).all(owner,twinId)){
   if(q.fact!=='completed'&&q.fact!=='failed'&&q.fact!=='cancelled')continue;tasksAll[q.fact]++;const gid=taskGroup.get(q.request_id);if(gid)tasksOf(gid)[q.fact]++;
  }
  // Replies: version-2 drafts authored for this twin; legacy drafts carry no twinId and resource notices are excluded (they are not task replies).
  const repliesAll=zeroReplies(),repliesByGroup=new Map<string,TwinTelemetryReplies>(),draftByTask=new Map<string,string>();
  for(const d of this.db.query<{task_id:string;status:string;group_id:string|null},[string,string]>(`SELECT task_id,status,json_extract(draft_json,'$.authority.groupId') AS group_id FROM twin_drafts WHERE owner=? AND json_extract(draft_json,'$.authority.twinId')=? AND coalesce(json_extract(draft_json,'$.kind'),'')<>'resource_notice'`).all(owner,twinId)){
   draftByTask.set(d.task_id,d.status);if(!(TWIN_REPLY_STATUSES as readonly string[]).includes(d.status))continue;const st=d.status as keyof TwinTelemetryReplies;repliesAll[st]++;
   if(d.group_id){let g=repliesByGroup.get(d.group_id);if(!g){g=zeroReplies();repliesByGroup.set(d.group_id,g);}g[st]++;}
  }
  const evaluations=new Map(new TwinMonitorStore(this.db,()=>null).list(twinId,200).map(evaluation=>[evaluation.conversationId+'\u0000'+evaluation.messageId,evaluation] as const));
  return {generatedAt:now,retention:{perGroup:500,recent:50},totals:{messages:totals.messages,senders:totals.senders,messages24h:totals.messages24h,triggers:triggersAll,pending:pendingTotal,active,lastMessageAt:totals.last_message_at,refused:refusedAll,refusedByReason:refusedTotal,tasks:tasksAll,replies:repliesAll},
   groups:groups.map(group=>{const row=countByGroup.get(group.id);return {id:group.id,name:group.name.slice(0,512),enabled:!!group.enabled,messages:row?.messages??0,senders:row?.senders??0,messages24h:row?.messages24h??0,triggers:triggersByGroup.get(group.id)??0,pending:pendingByGroup.get(group.id)??0,lastMessageAt:row?.last_message_at??null,refused:refusedN.get(group.id)??0,refusedByReason:refusedByGroup.get(group.id)??{},tasks:tasksByGroup.get(group.id)??zeroTasks(),replies:repliesByGroup.get(group.id)??zeroReplies()};}),
   messages:recent.flatMap(row=>{const group=byConversation.get(row.conversation_id);if(!group)return [];const e=routed.get(keyOf(row.conversation_id,row.message_id)),outcome=e?outcomeOf(e):null,monitor=evaluations.get(keyOf(row.conversation_id,row.message_id));return [{id:row.message_id.slice(0,128),groupId:group.id,groupName:group.name.slice(0,512),senderId:String(row.sender_id??'').slice(0,128),senderName:row.sender_name===null||row.sender_name===''?null:row.sender_name.slice(0,128),text:String(row.text??'').slice(0,280),at:row.at,triggered:outcome!==null,outcome,reason:e?(e.fact?e.factReason:e.refusal)?.slice(0,128)??null:null,...(monitor?{evaluationId:monitor.evaluationId,monitorState:monitor.state,monitorReason:monitorReasonCode(monitor)}:{}),taskId:e?.taskId??null,replyStatus:e?.taskId?draftByTask.get(e.taskId)??null:null}];})};
 }
 /** Called only by the instance cursor's IMMEDIATE transaction after its own window CAS. */
 ingestMember(window:import('./instance-catchup-store.ts').TwinInstanceCatchupWindow,event:TwinMessage,self:string,now:number):void {
  const identity=window.identity,owner=identity.ownerAccountId,ident=JSON.stringify(identity);
  if(!this.db.inTransaction || event.type!=='message' || !event.senderId || event.conversationId!==window.conversationId || !this.isUserEnabled(owner))throw Error('twin_catchup_member_invalid');
  const store=new TwinStore(this.db,()=>true);if(store.knownTwinSent(identity,event.conversationId,event.messageId)||store.knownTwinReplyEcho(identity,event,self))return;
  let prior=this.db.query<Receipt,[string,string,string]>('SELECT * FROM twin_route_receipts WHERE identity_json=? AND conversation_id=? AND message_id=?').get(ident,event.conversationId,event.messageId);
  if(prior && prior.state!=='history_routed')return;
  const row=this.db.query<{host_execution_authorized:number;alias_override_json:string|null;default_aliases_json:string;config_revision:number;group_revision:number;agent_id:string;scope_json:string;context_epoch:string},[string,string,string,string]>(`SELECT g.host_execution_authorized,g.alias_override_json,i.default_aliases_json,i.revision AS config_revision,g.revision AS group_revision,i.agent_id,g.scope_json,g.context_epoch FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE i.owner=? AND i.id=? AND g.id=? AND g.identity_json=? AND i.enabled=1 AND i.archived_at IS NULL AND g.enabled=1 AND ${this.#contextReadSql}`).get(owner,window.twinId,window.groupId,ident);
  if(!row || row.config_revision!==window.configRevision || row.group_revision!==window.groupRevision)throw Error('twin_catchup_member_invalid');
  const digest=createHash('sha256').update(JSON.stringify([event.senderId,event.text])).digest('hex');
  if(!prior){
   const rows=this.db.query<{id:string;twin_id:string;enabled:number;self_trigger_enabled:number;host_execution_authorized:number;default_receiver:number;alias_override_json:string|null;default_aliases_json:string;instance_enabled:number;archived_at:number|null;config_revision:number;group_revision:number;catchup_state:string|null;baseline_ids:string|null;agent_id:string;scope_json:string;context_epoch:string},[string,string,string]>(`SELECT g.id,g.twin_id,g.enabled,g.self_trigger_enabled,g.host_execution_authorized,g.default_receiver,g.context_epoch,g.alias_override_json,i.default_aliases_json,i.agent_id,g.scope_json,i.enabled AS instance_enabled,i.archived_at,i.revision AS config_revision,g.revision AS group_revision,c.state AS catchup_state,c.baseline_ids FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id LEFT JOIN twin_instance_catchup c ON c.group_id=g.id AND c.twin_id=g.twin_id AND c.binding_epoch=g.context_epoch WHERE g.owner=? AND i.owner=g.owner AND g.identity_json=? AND i.identity_json=g.identity_json AND g.conversation_id=?`).all(owner,ident,event.conversationId);
   const snapshot:Frozen={candidates:rows.map(r=>({twinId:r.twin_id,groupId:r.id,aliases:normalizeTwinAliases(JSON.parse(r.alias_override_json??r.default_aliases_json)),enabled:!!r.enabled&&!!r.instance_enabled&&r.archived_at===null,selfEligible:!!r.self_trigger_enabled&&!!r.host_execution_authorized&&r.catchup_state==='active'&&!JSON.parse(r.baseline_ids??'[]').includes(event.messageId),defaultReceiver:!!r.default_receiver,configRevision:r.config_revision,groupRevision:r.group_revision,agentId:r.agent_id,agentRevision:this.agentRevision(owner,r.agent_id),scopeFingerprint:JSON.parse(r.scope_json).fingerprint??'',contextEpoch:r.context_epoch}))};
   this.db.query("INSERT INTO twin_route_receipts(identity_json,conversation_id,message_id,state,first_intake,expires_at,snapshot_json,body) VALUES(?,?,?,'history_routed',?,?,?,?)").run(ident,event.conversationId,event.messageId,now,now+86_400_000,JSON.stringify(snapshot),digest);
   prior=this.db.query<Receipt,[string,string,string]>('SELECT * FROM twin_route_receipts WHERE identity_json=? AND conversation_id=? AND message_id=?').get(ident,event.conversationId,event.messageId)!;
  }
  if(prior.body!==digest || prior.first_intake===null || prior.expires_at===null || now>=prior.expires_at || !prior.snapshot_json)return;
  const seen=this.db.query('INSERT OR IGNORE INTO twin_instance_history_seen VALUES(?,?,?,?)').run(window.twinId,ident,event.conversationId,event.messageId);if(!seen.changes)return;
  const captured=(JSON.parse(prior.snapshot_json) as Frozen).candidates.find(c=>c.twinId===window.twinId&&c.groupId===window.groupId);
  if(!captured?.enabled || captured.configRevision!==row.config_revision || captured.groupRevision!==row.group_revision || captured.agentId!==row.agent_id || captured.contextEpoch!==row.context_epoch || captured.scopeFingerprint!==JSON.parse(row.scope_json).fingerprint || captured.agentRevision!==this.agentRevision(owner,row.agent_id))return;
  this.db.query('INSERT OR IGNORE INTO twin_events(identity_json,conversation_id,message_id,sender_id) VALUES(?,?,?,?)').run(ident,event.conversationId,event.messageId,'');
  this.db.query('INSERT OR IGNORE INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)').run(window.twinId,ident,event.conversationId,event.messageId,JSON.stringify(event),row.context_epoch);
  this.db.query('DELETE FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? AND id NOT IN (SELECT id FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? ORDER BY id DESC LIMIT 500)').run(window.twinId,ident,event.conversationId,window.twinId,ident,event.conversationId);
  if(!row.host_execution_authorized || (event.senderId===self && !captured.selfEligible) || !matchesTwinAlias(event.text,captured.aliases))return;
  const revision=this.agentRevision(owner,row.agent_id);if(!Number.isSafeInteger(revision)||revision===null||revision<1)return;
  if(this.db.query<{n:number},[string]>('SELECT count(*) AS n FROM twin_instance_triggers WHERE twin_id=?').get(window.twinId)!.n>=500){this.db.query('INSERT OR IGNORE INTO twin_instance_trigger_history VALUES(?,?,?,?,?,?)').run(window.twinId,ident,event.conversationId,event.messageId,'overflow',now);return;}
  this.db.query("INSERT OR IGNORE INTO twin_instance_triggers(twin_id,group_id,identity_json,conversation_id,message_id,message_json,expires_at,config_revision,group_revision,agent_id,agent_revision,scope_fingerprint,trigger_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'text_alias')").run(window.twinId,window.groupId,ident,event.conversationId,event.messageId,JSON.stringify(event),prior.expires_at,row.config_revision,row.group_revision,row.agent_id,revision,JSON.parse(row.scope_json).fingerprint);
 }
 refuseUnauthorized(owner:string,twinId:string,now:number,claimToken?:string,reason:'resource_changed'|'resource_unavailable'='resource_unavailable'):TwinDraft|null {
  if(!this.isUserEnabled(owner))return null;
  return this.db.transaction(()=>{
   const row=this.db.query<{identity_json:string;conversation_id:string;message_id:string;message_json:string;expires_at:number;group_id:string;agent_id:string;agent_revision:number;scope_fingerprint:string;config_revision:number;group_revision:number;reply_mode:'approval'|'automatic';trigger_reason:'platform_mention'|'text_alias'|'content_monitor';evaluation_id:string|null;monitor_action:'owner'|'group'|'prompt'},[string,string,number,string|null,string|null,number,string|null,number]>(`SELECT t.*,g.reply_mode FROM twin_instance_triggers t JOIN twin_instances i ON i.id=t.twin_id JOIN twin_groups g ON g.id=t.group_id AND g.twin_id=i.id WHERE i.owner=? AND i.id=? AND i.enabled=1 AND i.archived_at IS NULL AND i.revision=t.config_revision AND i.identity_json=t.identity_json AND g.identity_json=t.identity_json AND g.enabled=1 AND g.revision=t.group_revision AND t.expires_at>? AND ((? IS NOT NULL AND t.claim_token=? AND t.claim_until>?) OR (? IS NULL AND g.host_execution_authorized=0 AND (t.claim_until IS NULL OR t.claim_until<=?))) ORDER BY t.expires_at,t.message_id LIMIT 1`).get(owner,twinId,now,claimToken??null,claimToken??null,now,claimToken??null,now);
   if(!row || this.agentRevision(owner,row.agent_id)!==row.agent_revision)return null;
   const identity=JSON.parse(row.identity_json) as TwinIdentity,account=this.db.query<{state:string;generation:number;identity_json:string|null},[string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(owner);let principal:{organizationId?:string;subjectId?:string}|null=null;try{principal=account?.identity_json?JSON.parse(account.identity_json):null;}catch{}if(account?.state!=='connected'||account.generation!==identity.generation||principal?.organizationId!==identity.organizationId||principal?.subjectId!==identity.subjectId)return null;
   const sender=(JSON.parse(row.message_json) as TwinMessage).senderId,noticeId=randomUUID(),draftId=randomUUID(),text=noticeText(reason,'trigger'),queuedScope=parseTwinInstanceScopeFingerprint(row.scope_fingerprint);
   if(!queuedScope)return null;
   const monitor=row.trigger_reason==='content_monitor'&&row.evaluation_id?{id:row.evaluation_id,action:row.monitor_action}:null;
   if(row.trigger_reason==='content_monitor'&&!monitor)throw Error('twin_admission_conflict');
   if(monitor){const changed=this.db.query("UPDATE twin_monitor_evaluations SET state='failed',reason=?,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=? AND twin_id=? AND state='queued'").run(reason,now,monitor.id,twinId);if(changed.changes!==1)throw Error('twin_admission_conflict');}
   const authority={version:2 as const,twinId,identity,conversationId:row.conversation_id,triggerMessageId:row.message_id,senderId:sender,groupId:row.group_id,configRevision:row.config_revision,groupRevision:row.group_revision,replyMode:row.reply_mode,agentId:row.agent_id,agentRevision:row.agent_revision,scopeFingerprint:queuedScope.group,...(monitor?{triggerReason:'content_monitor' as const,monitorAction:monitor.action,evaluationId:monitor.id}:{})};
   const replied=this.db.query('SELECT 1 FROM twin_owner_replies WHERE identity_json=? AND conversation_id=? AND trigger_message_id=? AND ambiguous=0').get(row.identity_json,row.conversation_id,row.message_id);
   const draft:TwinDraft|null=monitor?.action==='owner'?null:{kind:'resource_notice',id:draftId,taskId:noticeId,authority,text,digest:createHash('sha256').update(text).digest('hex'),revision:1,status:replied?'cancelled':row.reply_mode==='approval'?'awaiting_approval':'pending',createdAt:now,updatedAt:now,expiresAt:row.expires_at,idempotencyKey:draftId};
   if(draft){
    this.db.query('INSERT INTO twin_instance_notices VALUES(?,?,?,?,?,?,?,?,?,?)').run(noticeId,draftId,twinId,row.identity_json,row.conversation_id,row.message_id,sender,reason,'trigger',JSON.stringify(authority));
    this.db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run(draftId,noticeId,owner,row.identity_json,row.conversation_id,row.message_id,draft.status,1,JSON.stringify(draft));
   }
   this.db.query('INSERT OR IGNORE INTO twin_instance_trigger_history VALUES(?,?,?,?,?,?)').run(twinId,row.identity_json,row.conversation_id,row.message_id,reason,now);
   if(claimToken){
    for(const member of this.db.query<{message_id:string},[string,string]>('SELECT message_id FROM twin_instance_triggers WHERE twin_id=? AND claim_token=?').all(twinId,claimToken))this.db.query('INSERT OR IGNORE INTO twin_instance_trigger_history VALUES(?,?,?,?,?,?)').run(twinId,row.identity_json,row.conversation_id,member.message_id,reason,now);
    this.db.query('DELETE FROM twin_instance_triggers WHERE twin_id=? AND claim_token=?').run(twinId,claimToken);
   }else this.db.query('DELETE FROM twin_instance_triggers WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?').run(twinId,row.identity_json,row.conversation_id,row.message_id);return draft;
  }).immediate();
 }
 active(owner:string,twinId:string):Array<{taskId:string;identity:TwinIdentity;conversationId:string;messageId:string;senderId:string;groupId:string;revoked:boolean}> {
  if(!this.isUserEnabled(owner))return [];
  return this.db.query<{task_id:string;identity_json:string;conversation_id:string;message_id:string;sender_id:string;group_id:string;revoked_at:number|null},[string,string]>("SELECT a.task_id,a.identity_json,a.conversation_id,a.message_id,json_extract(r.requester_json,'$.subject_id') AS sender_id,json_extract(r.source_json,'$.digitalTwin.groupId') AS group_id,r.revoked_at FROM twin_instance_active a JOIN twin_instances i ON i.id=a.twin_id JOIN personal_requests r ON r.request_id=a.task_id WHERE i.owner=? AND a.twin_id=? ORDER BY a.task_id").all(owner,twinId).map(row=>({taskId:row.task_id,identity:JSON.parse(row.identity_json),conversationId:row.conversation_id,messageId:row.message_id,senderId:row.sender_id,groupId:row.group_id,revoked:row.revoked_at!==null}));
 }
 context(owner:string,twinId:string,identity:TwinIdentity,conversationId:string):TwinMessage[] {
  if(owner!==identity.ownerAccountId || !this.isUserEnabled(owner))return [];
  const ident=JSON.stringify({ownerAccountId:owner,organizationId:identity.organizationId,subjectId:identity.subjectId,generation:identity.generation});
  const binding=this.db.query<{context_epoch:string},[string,string,string,string]>(`SELECT g.context_epoch FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id JOIN personal_accounts a ON a.user_id=i.owner AND a.provider='dws' WHERE i.owner=? AND i.id=? AND i.identity_json=? AND i.enabled=1 AND i.archived_at IS NULL AND g.identity_json=i.identity_json AND g.conversation_id=? AND g.enabled=1 AND a.state='connected' AND a.generation=json_extract(i.identity_json,'$.generation') AND json_extract(a.identity_json,'$.organizationId')=json_extract(i.identity_json,'$.organizationId') AND json_extract(a.identity_json,'$.subjectId')=json_extract(i.identity_json,'$.subjectId')`).get(owner,twinId,ident,conversationId);
  if(!binding)return [];
  return this.db.query<{message_json:string},[string,string,string,string]>('SELECT message_json FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? AND context_epoch=? ORDER BY id').all(twinId,ident,conversationId,binding.context_epoch).map(row=>JSON.parse(row.message_json) as TwinMessage);
 }
 claimNext(owner:string,twinId:string,now:number,leaseMs=300_000,batchReady=false):TwinInstanceTriggerClaim|null {
  if(!this.isUserEnabled(owner) || !Number.isSafeInteger(now) || !Number.isSafeInteger(leaseMs) || leaseMs<1 || leaseMs>300_000) return null;
  if(this.#prepareInstanceKnowledge(owner,twinId,now))return null;
  return this.db.transaction(()=>{
   const rows=this.db.query<{identity_json:string;conversation_id:string;message_id:string;message_json:string;group_id:string;agent_id:string;agent_revision:number;expires_at:number;scope_fingerprint:string;trigger_reason:'platform_mention'|'text_alias'|'content_monitor';evaluation_id:string|null;monitor_action:'owner'|'group'|'prompt';group_revision:number},[string,string,number,number,number,number,number]>(`SELECT t.identity_json,t.conversation_id,t.message_id,t.message_json,t.group_id,t.agent_id,t.agent_revision,t.expires_at,t.scope_fingerprint,t.trigger_reason,t.evaluation_id,t.monitor_action,t.group_revision FROM twin_instance_triggers t JOIN twin_instances i ON i.id=t.twin_id JOIN twin_groups g ON g.id=t.group_id AND g.twin_id=i.id WHERE i.owner=? AND i.id=? AND i.enabled=1 AND i.archived_at IS NULL AND i.revision=t.config_revision AND i.agent_id=t.agent_id AND i.identity_json=t.identity_json AND g.identity_json=t.identity_json AND g.conversation_id=t.conversation_id AND json_extract(g.scope_json,'$.fingerprint')=${instanceGroupScopeSql} AND g.enabled=1 AND g.host_execution_authorized=1 AND g.revision=t.group_revision AND t.expires_at>? AND (t.claim_until IS NULL OR t.claim_until<=?) AND NOT EXISTS(SELECT 1 FROM twin_instance_active a WHERE a.twin_id=t.twin_id AND a.identity_json=t.identity_json AND a.conversation_id=t.conversation_id) AND NOT EXISTS(SELECT 1 FROM twin_instance_triggers x WHERE x.twin_id=t.twin_id AND x.conversation_id=t.conversation_id AND x.message_id<>t.message_id AND x.claim_until>?) AND (?6=0 OR t.expires_at<=?7) AND (?6=0 OR NOT EXISTS(SELECT 1 FROM twin_instance_catchup c WHERE c.group_id=t.group_id AND (c.binding_epoch<>g.context_epoch OR c.state<>'active' OR c.reason IS NOT NULL OR c.through_ms<t.expires_at-86400000+2000))) ORDER BY t.expires_at,CASE WHEN ?6=1 THEN coalesce((SELECT x.id FROM twin_instance_context x WHERE x.twin_id=t.twin_id AND x.identity_json=t.identity_json AND x.conversation_id=t.conversation_id AND x.message_id=t.message_id),9223372036854775807) ELSE 0 END,t.message_id LIMIT 500`).all(owner,twinId,now,now,now,batchReady?1:0,now+86400000-BATCH_SETTLE_MS);
   let row:typeof rows[number]|undefined;
   for(const candidate of rows) {
    if(!parseTwinInstanceScopeFingerprint(candidate.scope_fingerprint))continue;
    const current=this.agentRevision(owner,candidate.agent_id);
    if(current===candidate.agent_revision){row=candidate;break;}
    this.db.query('INSERT OR IGNORE INTO twin_instance_trigger_history VALUES(?,?,?,?,?,?)').run(twinId,candidate.identity_json,candidate.conversation_id,candidate.message_id,current===null?'agent_unavailable':'agent_changed',now);
    this.db.query('DELETE FROM twin_instance_triggers WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?').run(twinId,candidate.identity_json,candidate.conversation_id,candidate.message_id);
   }
   if(!row)return null;
   const id=JSON.parse(row.identity_json) as TwinIdentity,account=this.db.query<{state:string;generation:number;identity_json:string|null},[string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(owner);let principal:{organizationId?:string;subjectId?:string}|null=null;try{principal=account?.identity_json?JSON.parse(account.identity_json):null;}catch{}
   if(account?.state!=='connected'||account.generation!==id.generation||principal?.organizationId!==id.organizationId||principal?.subjectId!==id.subjectId)return null;
   const token=randomUUID();this.db.query('UPDATE twin_instance_triggers SET claim_token=?,claim_until=? WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?').run(token,now+leaseMs,twinId,row.identity_json,row.conversation_id,row.message_id);
   const receipt=this.db.query<{state:string},[string,string,string]>('SELECT state FROM twin_route_receipts WHERE identity_json=? AND conversation_id=? AND message_id=?').get(row.identity_json,row.conversation_id,row.message_id);
   const triggerReason=row.trigger_reason==='content_monitor'?'content_monitor' as const:receipt?.state==='routed_alias'||receipt?.state==='history_routed'?'text_alias' as const:receipt?.state==='routed_default'?'platform_mention' as const:undefined;
   const knowledge=parseTwinInstanceScopeFingerprint(row.scope_fingerprint)!.knowledge;
   return {token,record:JSON.parse(row.message_json) as TwinMessage,groupId:row.group_id,agentId:row.agent_id,agentRevision:row.agent_revision,expiresAt:row.expires_at,groupRevision:row.group_revision,...(knowledge?{knowledgeFingerprint:knowledge}:{}),...(triggerReason?{triggerReason}:{}),...(row.trigger_reason==='content_monitor'?{monitorAction:row.monitor_action,...(row.evaluation_id===null?{}:{evaluationId:row.evaluation_id})}:{})};
  }).immediate();
 }
 claimBatch(owner:string,twinId:string,now:number): (TwinInstanceTriggerClaim & {records:TwinMessage[]})|null {
  return this.db.transaction(()=>{
   const head=this.claimNext(owner,twinId,now,300_000,true);if(!head)return null;
   if(head.triggerReason==='content_monitor')return {...head,records:[head.record]};
   const anchor=this.db.query<{identity_json:string;config_revision:number;group_revision:number;scope_fingerprint:string},[string,string]>('SELECT identity_json,config_revision,group_revision,scope_fingerprint FROM twin_instance_triggers WHERE twin_id=? AND claim_token=?').get(twinId,head.token)!;
   const rows=this.db.query<{message_id:string;message_json:string},[string,string,string,string,string,number,number,string,number,string,number,number,string,number]>(`SELECT t.message_id,t.message_json FROM twin_instance_triggers t WHERE t.twin_id=? AND t.trigger_reason<>'content_monitor' AND t.identity_json=? AND t.conversation_id=? AND t.group_id=? AND json_extract(t.message_json,'$.senderId')=? AND t.config_revision=? AND t.group_revision=? AND t.scope_fingerprint=? AND t.agent_revision=? AND t.agent_id=? AND t.expires_at>? AND t.expires_at<=? AND NOT EXISTS(SELECT 1 FROM twin_instance_catchup c JOIN twin_groups g ON g.id=c.group_id WHERE c.group_id=t.group_id AND (c.binding_epoch<>g.context_epoch OR c.state<>'active' OR c.reason IS NOT NULL OR c.through_ms<t.expires_at-86400000+2000)) AND (t.claim_token=? OR t.claim_until IS NULL OR t.claim_until<=?) ORDER BY t.expires_at,coalesce((SELECT x.id FROM twin_instance_context x WHERE x.twin_id=t.twin_id AND x.identity_json=t.identity_json AND x.conversation_id=t.conversation_id AND x.message_id=t.message_id),9223372036854775807),t.message_id LIMIT 32`).all(twinId,anchor.identity_json,head.record.conversationId,head.groupId,head.record.senderId,anchor.config_revision,anchor.group_revision,anchor.scope_fingerprint,head.agentRevision,head.agentId,now,now+86400000-BATCH_SETTLE_MS,head.token,now);
   const records:TwinMessage[]=[];let bytes=0;
   for(const row of rows){const message=JSON.parse(row.message_json) as TwinMessage;const size=Buffer.byteLength(row.message_json);if(records.length && (bytes+size>MAX_BATCH_BYTES || records.length>=MAX_BATCH_MESSAGES))break;records.push(message);bytes+=size;}
   if(records[0]?.messageId!==head.record.messageId)throw Error('twin_batch_anchor_changed');
   for(const message of records)this.db.query('UPDATE twin_instance_triggers SET claim_token=?,claim_until=? WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?').run(head.token,now+300_000,twinId,anchor.identity_json,message.conversationId,message.messageId);
   return {...head,records};
  }).immediate();
 }
 claimedMessages(owner:string,twinId:string,token:string,now:number):TwinMessage[] {
  if(!this.isUserEnabled(owner))throw Error('twin_admission_conflict');
  const rows=this.db.query<{message_json:string;expires_at:number;claim_until:number},[string,string,string]>(`SELECT t.message_json,t.expires_at,t.claim_until FROM twin_instance_triggers t JOIN twin_instances i ON i.id=t.twin_id WHERE i.owner=? AND t.twin_id=? AND t.claim_token=? ORDER BY t.expires_at,coalesce((SELECT x.id FROM twin_instance_context x WHERE x.twin_id=t.twin_id AND x.identity_json=t.identity_json AND x.conversation_id=t.conversation_id AND x.message_id=t.message_id),9223372036854775807),t.message_id`).all(owner,twinId,token);
  if(!rows.length || rows.length>MAX_BATCH_MESSAGES || rows.some(r=>r.expires_at<=now || r.claim_until<=now))throw Error('twin_admission_conflict');
  return rows.map(r=>JSON.parse(r.message_json) as TwinMessage);
 }
 releaseClaim(owner:string,twinId:string,token:string):void {
  this.db.transaction(()=>{const result=this.db.query('UPDATE twin_instance_triggers SET claim_token=NULL,claim_until=NULL WHERE twin_id=? AND claim_token=? AND twin_id IN (SELECT id FROM twin_instances WHERE owner=?)').run(twinId,token,owner);if(result.changes<1)throw Error('twin_admission_conflict');}).immediate();
 }
 markAdmitted(owner:string,twinId:string,token:string,taskId:string,now:number):void {
  this.db.transaction(()=>{
   const rows=this.db.query<{identity_json:string;conversation_id:string;message_id:string;claim_until:number;expires_at:number;agent_id:string;agent_revision:number;group_id:string;message_json:string;config_revision:number;group_revision:number;scope_fingerprint:string;trigger_reason:'platform_mention'|'text_alias'|'content_monitor';evaluation_id:string|null;monitor_action:'owner'|'group'|'prompt'},[string,string,string]>(`SELECT t.identity_json,t.conversation_id,t.message_id,t.claim_until,t.expires_at,t.agent_id,t.agent_revision,t.group_id,t.message_json,t.config_revision,t.group_revision,t.scope_fingerprint,t.trigger_reason,t.evaluation_id,t.monitor_action FROM twin_instance_triggers t JOIN twin_instances i ON i.id=t.twin_id JOIN twin_groups g ON g.id=t.group_id AND g.twin_id=i.id WHERE i.owner=? AND t.twin_id=? AND t.claim_token=? AND i.enabled=1 AND i.archived_at IS NULL AND i.revision=t.config_revision AND i.agent_id=t.agent_id AND i.identity_json=t.identity_json AND g.identity_json=t.identity_json AND g.conversation_id=t.conversation_id AND g.enabled=1 AND g.host_execution_authorized=1 AND g.revision=t.group_revision AND json_extract(g.scope_json,'$.fingerprint')=${instanceGroupScopeSql}`).all(owner,twinId,token);
   const request=this.db.query<{source_json:string;agent_json:string;requester_json:string|null;revoked_at:number|null},[string,string]>('SELECT source_json,agent_json,requester_json,revoked_at FROM personal_requests WHERE request_id=? AND user_id=?').get(taskId,owner);
   if(!request || request.revoked_at!==null || !this.isUserEnabled(owner))throw Error('twin_admission_conflict');
   const source=JSON.parse(request.source_json),agent=JSON.parse(request.agent_json),requester=request.requester_json?JSON.parse(request.requester_json):null;
   const row=rows.find(r=>r.message_id===source.messageId);
   const count=this.db.query<{n:number},[string,string]>('SELECT count(*) AS n FROM twin_instance_triggers WHERE twin_id=? AND claim_token=?').get(twinId,token)!.n;
   const ids:unknown=source.digitalTwin?.batchMessageIds??[source.messageId];
   if(!row || count!==rows.length || count>MAX_BATCH_MESSAGES || !Array.isArray(ids) || ids.length!==count || new Set(ids).size!==count || rows.some(r=>!ids.includes(r.message_id) || r.claim_until<=now || r.expires_at<=now || r.identity_json!==row.identity_json || r.conversation_id!==row.conversation_id || r.group_id!==row.group_id || r.agent_id!==row.agent_id || r.agent_revision!==row.agent_revision || r.config_revision!==row.config_revision || r.group_revision!==row.group_revision || r.scope_fingerprint!==row.scope_fingerprint || JSON.parse(r.message_json).senderId!==requester?.subject_id || this.agentRevision(owner,r.agent_id)!==r.agent_revision))throw Error('twin_admission_conflict');
   const queuedScope=parseTwinInstanceScopeFingerprint(row.scope_fingerprint);
   if(!queuedScope||queuedScope.group!==source.digitalTwin?.scopeFingerprint||queuedScope.knowledge!==(source.digitalTwin?.knowledge?.fingerprint??null))throw Error('twin_admission_conflict');
   const identity=JSON.parse(row.identity_json) as TwinIdentity;const account=this.db.query<{state:string;generation:number;identity_json:string|null},[string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(owner);let principal:{organizationId?:string;subjectId?:string}|null=null;try{principal=account?.identity_json?JSON.parse(account.identity_json):null;}catch{}if(account?.state!=='connected'||account.generation!==identity.generation||principal?.organizationId!==identity.organizationId||principal?.subjectId!==identity.subjectId)throw Error('twin_admission_conflict');
   const message=JSON.parse(row.message_json);if(requester?.kind!=='twin_member'||requester.organization_id!==identity.organizationId||requester.subject_id!==message.senderId||agent.ownerAccountId!==owner||agent.agentId!==row.agent_id||agent.revision!==row.agent_revision||JSON.stringify(source.digitalTwin?.identity)!==row.identity_json||source.provider!=='digital_twin'||source.digitalTwin?.version!==2||source.digitalTwin?.twinId!==twinId||source.digitalTwin?.groupId!==row.group_id||source.digitalTwin?.configRevision!==row.config_revision||source.digitalTwin?.groupRevision!==row.group_revision||source.digitalTwin?.agentId!==row.agent_id||source.digitalTwin?.scopeFingerprint!==queuedScope.group||source.conversationId!==row.conversation_id||source.messageId!==row.message_id)throw Error('twin_admission_conflict');
   if(row.trigger_reason==='content_monitor'){
    if(count!==1 || !row.evaluation_id || source.digitalTwin?.triggerReason!=='content_monitor' || source.digitalTwin.monitorAction!==row.monitor_action || source.digitalTwin.evaluationId!==row.evaluation_id)throw Error('twin_admission_conflict');
    const evaluation=this.db.query('SELECT task_id FROM twin_monitor_evaluations WHERE evaluation_id=? AND twin_id=? AND state=? AND group_revision=? AND monitor_action=?').get(row.evaluation_id,twinId,'queued',row.group_revision,row.monitor_action) as {task_id:string|null}|null;
    if(!evaluation || (evaluation.task_id!==null && evaluation.task_id!==taskId))throw Error('twin_admission_conflict');
    this.db.query('UPDATE twin_monitor_evaluations SET task_id=?,updated_at=? WHERE evaluation_id=?').run(taskId,now,row.evaluation_id);
   } else if(source.digitalTwin?.triggerReason==='content_monitor')throw Error('twin_admission_conflict');
   this.db.query('INSERT INTO twin_instance_active VALUES(?,?,?,?,?)').run(twinId,row.identity_json,row.conversation_id,row.message_id,taskId);
   this.db.query('DELETE FROM twin_instance_triggers WHERE twin_id=? AND identity_json=? AND conversation_id=? AND claim_token=?').run(twinId,row.identity_json,row.conversation_id,token);
  }).immediate();
 }
 complete(owner:string,twinId:string,taskId:string):void {
  this.db.transaction(()=>{
   if(!this.db.query("SELECT 1 FROM twin_result_facts WHERE task_id=? AND status IN ('completed','failed','cancelled')").get(taskId))throw Error('twin_result_not_durable');
   const result=this.db.query('DELETE FROM twin_instance_active WHERE twin_id=? AND task_id=? AND twin_id IN (SELECT id FROM twin_instances WHERE owner=?)').run(twinId,taskId,owner);if(result.changes!==1)throw Error('twin_admission_conflict');
  }).immediate();
 }
 expirePending(owner:string,now:number):number {
  return this.db.transaction(()=>{this.db.query(`UPDATE twin_events SET sender_id='',message_json=NULL WHERE (identity_json,conversation_id,message_id) IN (SELECT identity_json,conversation_id,message_id FROM twin_route_receipts WHERE json_extract(identity_json,'$.ownerAccountId')=? AND state IN ('pending_body','pending_mention','history_routed') AND expires_at<=?)`).run(owner,now);return this.db.query(`UPDATE twin_route_receipts SET state='expired',body=NULL,snapshot_json=NULL,sender_id=NULL,self_id=NULL WHERE json_extract(identity_json,'$.ownerAccountId')=? AND state IN ('pending_body','pending_mention','history_routed') AND expires_at<=?`).run(owner,now).changes;}).immediate();
 }
 ingest(identity:TwinIdentity,event:TwinMessage,self:string,now:number):TwinRouteResult {
  const ident=JSON.stringify({ownerAccountId:identity.ownerAccountId,organizationId:identity.organizationId,subjectId:identity.subjectId,generation:identity.generation});
  return this.db.transaction(()=>{
   const legacyStore=new TwinStore(this.db,()=>true);
   if(legacyStore.knownTwinSent(identity,event.conversationId,event.messageId) || legacyStore.knownTwinReplyEcho(identity,event,self))return {state:'suppressed' as const,recipients:[],expiresAt:now+86_400_000};
   let receipt=this.db.query<Receipt,[string,string,string]>('SELECT * FROM twin_route_receipts WHERE identity_json=? AND conversation_id=? AND message_id=?').get(ident,event.conversationId,event.messageId);
   if(receipt && !['pending_body','pending_mention'].includes(receipt.state))return {state:receipt.state==='expired'?'expired' as const:'suppressed' as const,recipients:[],expiresAt:receipt.expires_at??0};
   if(!receipt){
    const rows=this.db.query<{id:string;twin_id:string;enabled:number;self_trigger_enabled:number;host_execution_authorized:number;default_receiver:number;alias_override_json:string|null;default_aliases_json:string;instance_enabled:number;archived_at:number|null;config_revision:number;group_revision:number;catchup_state:string|null;baseline_ids:string|null;agent_id:string;scope_json:string;context_epoch:string},[string,string,string]>(`SELECT g.id,g.twin_id,g.enabled,g.self_trigger_enabled,g.host_execution_authorized,g.default_receiver,g.context_epoch,g.alias_override_json,i.default_aliases_json,i.agent_id,g.scope_json,i.enabled AS instance_enabled,i.archived_at,i.revision AS config_revision,g.revision AS group_revision,c.state AS catchup_state,c.baseline_ids FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id LEFT JOIN twin_instance_catchup c ON c.group_id=g.id AND c.twin_id=g.twin_id AND c.binding_epoch=g.context_epoch WHERE g.owner=? AND i.owner=g.owner AND g.identity_json=? AND i.identity_json=g.identity_json AND g.conversation_id=?`).all(identity.ownerAccountId,ident,event.conversationId);
    const snapshot:Frozen={candidates:rows.map(r=>({twinId:r.twin_id,groupId:r.id,aliases:normalizeTwinAliases(JSON.parse(r.alias_override_json??r.default_aliases_json)),enabled:!!r.enabled&&!!r.instance_enabled&&r.archived_at===null,selfEligible:!!r.self_trigger_enabled&&!!r.host_execution_authorized&&r.catchup_state==='active' && !JSON.parse(r.baseline_ids??'[]').includes(event.messageId),defaultReceiver:!!r.default_receiver,configRevision:r.config_revision,groupRevision:r.group_revision,agentId:r.agent_id,agentRevision:this.agentRevision(identity.ownerAccountId,r.agent_id),scopeFingerprint:JSON.parse(r.scope_json).fingerprint??'',contextEpoch:r.context_epoch}))};
    this.db.query("INSERT INTO twin_route_receipts(identity_json,conversation_id,message_id,state,first_intake,expires_at,snapshot_json,sender_id,self_id) VALUES(?,?,?,'pending_body',?,?,?,?,?)").run(ident,event.conversationId,event.messageId,now,now+86_400_000,JSON.stringify(snapshot),event.senderId,self);
    receipt=this.db.query<Receipt,[string,string,string]>('SELECT * FROM twin_route_receipts WHERE identity_json=? AND conversation_id=? AND message_id=?').get(ident,event.conversationId,event.messageId)!;
   }
   if(receipt.sender_id!==event.senderId || receipt.self_id!==self || receipt.first_intake===null || !receipt.snapshot_json)throw Error('twin_receipt_conflict');
   const account=this.db.query<{state:string;generation:number;identity_json:string|null},[string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(identity.ownerAccountId);
   let principal:{organizationId?:string;subjectId?:string}|null=null;try {principal=account?.identity_json?JSON.parse(account.identity_json):null;}catch{}
   if(!this.isUserEnabled(identity.ownerAccountId) || account?.state!=='connected' || account.generation!==identity.generation || principal?.organizationId!==identity.organizationId || principal?.subjectId!==identity.subjectId) {
    this.db.query("UPDATE twin_route_receipts SET state='suppressed',body=NULL,snapshot_json=NULL,sender_id=NULL,self_id=NULL WHERE identity_json=? AND conversation_id=? AND message_id=?").run(ident,event.conversationId,event.messageId);
    return {state:'suppressed' as const,recipients:[],expiresAt:receipt.expires_at??0};
   }
   const body=receipt.body ?? (event.type==='message' || event.text.length>0?event.text:null),mentioned=!!receipt.mentioned || event.type==='mention';
   this.db.query('INSERT OR IGNORE INTO twin_events(identity_json,conversation_id,message_id,sender_id) VALUES(?,?,?,?)').run(ident,event.conversationId,event.messageId,event.senderId);
   const snapshot=JSON.parse(receipt.snapshot_json) as Frozen;
   let result=routeTwinReceipt(snapshot,{body,mentioned,isSelf:event.senderId===self},receipt.first_intake,now);
   if(result.recipients.length) {
    const eligible=result.recipients.filter(target=>{const c=snapshot.candidates.find(x=>x.twinId===target.twinId&&x.groupId===target.groupId)!;return Number.isSafeInteger(c.agentRevision) && (c.agentRevision??0)>0 && !!c.scopeFingerprint && this.agentRevision(identity.ownerAccountId,c.agentId)===c.agentRevision && !!this.db.query(`SELECT 1 FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE g.id=? AND g.twin_id=? AND g.owner=? AND g.identity_json=? AND g.enabled=1 AND g.revision=? AND i.enabled=1 AND i.archived_at IS NULL AND i.revision=?`).get(target.groupId,target.twinId,identity.ownerAccountId,ident,c.groupRevision,c.configRevision);});
    const withinCap=eligible.filter(target=>{const n=this.db.query<{n:number},[string]>('SELECT count(*) AS n FROM twin_instance_triggers WHERE twin_id=?').get(target.twinId)!.n;if(n<500)return true;this.db.query("INSERT OR IGNORE INTO twin_instance_trigger_history VALUES(?,?,?,?,?,?)").run(target.twinId,ident,event.conversationId,event.messageId,'overflow',now);return false;});
    result={...result,recipients:withinCap,state:withinCap.length?result.state:'suppressed'};
   }
   if(body!==null && result.state!=='expired') for(const c of snapshot.candidates) {
    if(!c.enabled || (event.senderId===self&&!c.selfEligible))continue;
    const current=this.db.query(`SELECT 1 FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE g.id=? AND g.twin_id=? AND g.owner=? AND g.identity_json=? AND g.enabled=1 AND g.revision=? AND i.enabled=1 AND i.archived_at IS NULL AND i.revision=?`).get(c.groupId,c.twinId,identity.ownerAccountId,ident,c.groupRevision,c.configRevision);
    if(!current)continue;
    this.db.query('INSERT OR IGNORE INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)').run(c.twinId,ident,event.conversationId,event.messageId,JSON.stringify({...event,type:'message',text:body}),c.contextEpoch);
    this.db.query('DELETE FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? AND id NOT IN (SELECT id FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? ORDER BY id DESC LIMIT 500)').run(c.twinId,ident,event.conversationId,c.twinId,ident,event.conversationId);
   }
   if(result.state==='expired') {this.db.query("UPDATE twin_events SET sender_id='',message_json=NULL WHERE identity_json=? AND conversation_id=? AND message_id=?").run(ident,event.conversationId,event.messageId);this.db.query("UPDATE twin_route_receipts SET state='expired',body=NULL,snapshot_json=NULL,sender_id=NULL,self_id=NULL WHERE identity_json=? AND conversation_id=? AND message_id=?").run(ident,event.conversationId,event.messageId);return result;}
   this.db.query('UPDATE twin_route_receipts SET state=?,body=?,mentioned=? WHERE identity_json=? AND conversation_id=? AND message_id=?').run(result.state,body,Number(mentioned),ident,event.conversationId,event.messageId);
   for(const target of result.recipients){const c=snapshot.candidates.find(x=>x.twinId===target.twinId&&x.groupId===target.groupId)!;const triggerReason=result.state==='routed_alias'?'text_alias':'platform_mention';this.db.query('INSERT OR IGNORE INTO twin_instance_triggers(twin_id,group_id,identity_json,conversation_id,message_id,message_json,expires_at,config_revision,group_revision,agent_id,agent_revision,scope_fingerprint,trigger_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(target.twinId,target.groupId,ident,event.conversationId,event.messageId,JSON.stringify({...event,type:'message',text:body}),result.expiresAt,c.configRevision,c.groupRevision,c.agentId,c.agentRevision,c.scopeFingerprint,triggerReason);}
   if(!['pending_body','pending_mention'].includes(result.state)) this.db.query('UPDATE twin_route_receipts SET body=NULL,snapshot_json=NULL,sender_id=NULL,self_id=NULL WHERE identity_json=? AND conversation_id=? AND message_id=?').run(ident,event.conversationId,event.messageId);
   return result;
  }).immediate();
 }
}
