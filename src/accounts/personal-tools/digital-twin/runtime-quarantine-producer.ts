/** Internal offline maintenance primitive. This module grants no OS/lease authority.
 * Callers must hold the real offline gate; facts/digests are not permits.
 * No HTTP or runtime-model entry point may expose these functions.
 */
import {Database} from 'bun:sqlite';
import {readScheduleQuarantine,retireScheduleDeliveries} from './runtime-quarantine-schedules.ts';
import {canonicalQuarantineSql} from './runtime-quarantine-sql.ts';
import {SCHEMA26_OBJECTS,SCHEMA26_COLUMNS,SCHEMA26_NON_TABLE_SQL} from './runtime-quarantine-schema26.ts';
import {randomUUID,createHash} from 'node:crypto';
import {quarantineDigest,quarantineRowHash,validatePlan,validateReceipt,type RuntimeQuarantinePlan,type RuntimeQuarantineFacts,type RuntimeQuarantineReceipt,type RuntimeQuarantineEntry} from './runtime-quarantine-validation.ts';
export type QuarantineManifest=RuntimeQuarantinePlan;
export type QuarantineReceipt=RuntimeQuarantineReceipt;
export interface ExactClaimKey {ticket:string;ownerNonce:string;requestId:string;userId:string;generation:number}
export interface TrustedReadContext {
 file:Pick<RuntimeQuarantineFacts['database'],'canonicalPath'|'device'|'inode'|'ownerUid'>;
 session:RuntimeQuarantineFacts['session'];
 now:number;
}
type Row=Record<string,string|number|null>;
const META='personal_runtime_quarantine_metadata',LEDGER='personal_runtime_quarantine_ledger';
const REQUEST_COLUMNS=['request_id','user_id','source_key','idempotency_key','admission_json','source_json','agent_json','input','input_digest','policy_json','catalog_revision','audience','created_at','revision','revoked_at','runtime_json','runtime_run_id','team_context_json','plugin_capture_eligible','requester_json'] as const;
// Global superset of the source/consumer/operation/approval/task/notice closure.
// This deliberately rejects unrelated pending drafts; it never cancels them.
const EFFECT_TABLES=['personal_request_accounts','personal_request_actions','personal_operations','personal_approvals','personal_provider_claims','personal_process_intents','personal_plugin_claim_resources','personal_twin_stream_owners','personal_twin_stream_subscriptions','twin_active_tasks','twin_drafts','twin_resource_notices','twin_owner_replies','twin_result_facts','agent_calls','agent_messages','agent_waiters','agent_artifacts','agent_artifact_grants','a2a_inbound_tasks','a2a_artifact_links','personal_schedule_runs'] as const;
// Fixed schema35 effect projections plus the explicitly supported schema36 tables.
const EFFECT_COLUMNS:Record<string,string[]>={"twin_instance_history_seen":["conversation_id","identity_json","message_id","twin_id"],"twin_instance_catchup":["baseline_ids","binding_epoch","enabled_at","epoch","group_id","identity_json","owner","reason","revision","state","through_ms","twin_id"],"twin_instance_notices":["authority_json","conversation_id","draft_id","identity_json","notice_id","reason","sender_id","source","trigger_message_id","twin_id"],"personal_request_accounts":["generation","identity_json","provider","request_id","user_id"],"personal_request_actions":["action_id","descriptor_json","provider","request_id"],"personal_operations":["action_id","admission_json","approval_class","arguments_json","binding_generation","call_id","catalog_revision","created_at","descriptor_json","digest","effect_summary","identity_json","operation_id","provider","released_at","request_id","revision","runtime_json","target_summary"],"personal_approvals":["approval_id","created_at","expires_at","operation_id","operation_json","operation_revision","request_id","revision","state"],"personal_provider_claims":["attempt_id","cancel","claim_kind","consumer_request_id","consumer_runtime_ticket","created_at","fence","generation","owner_nonce","phase","provider","purpose","released_at","stream_slot","ticket","user_id"],"personal_process_intents":["armed_at","cancel","closed_at","consumer_request_id","nonce","operation_id","os_boot_id","os_boot_time_ms","os_pgid","os_start_fingerprint","phase","request_id","snapshot_json","supervisor_handle","ticket"],"personal_plugin_claim_resources":["capture_json","ticket"],"personal_twin_stream_owners":["config_hash","generation","owner_nonce","provider","user_id"],"personal_twin_stream_subscriptions":["stopped_at","subscription_id","ticket"],"twin_active_tasks":["conversation_id","identity_json","message_id","sender_id","task_id"],"twin_drafts":["attempt_boot_id","attempt_boot_time","attempt_owner_fingerprint","attempt_owner_pid","attempt_token","conversation_id","draft_json","id","identity_json","owner","revision","status","task_id","trigger_message_id"],"twin_resource_notices":["authority_json","conversation_id","draft_id","identity_json","notice_id","reason","sender_id","source","trigger_message_id"],"twin_owner_replies":["ambiguous","conversation_id","identity_json","observed_at","observed_message_id","trigger_message_id"],"twin_result_facts":["reason","recorded_at","status","task_id"],"agent_calls":["call_id","caller_agent_id","caller_owner_account_id","chain_id","child_kind","child_request_id","created_at","deadline_at","depth","external_refs_json","parent_request_id","parent_tool_call_id","path_json","question","reason","remote_auth","remote_card_url","remote_context_id","remote_reconcile_reason","remote_reconciled_at","remote_task_id","result_text","state","target_agent_id","target_owner_account_id","updated_at","user_id"],"agent_messages":["call_id","created_at","direction","message_id","parts_json","protocol_message_id","purpose","reply_to_message_id","seq","text","user_id"],"agent_waiters":["call_id","created_at","deadline_at","parent_request_id","parent_run_round","state","tool_call_id","updated_at","waiter_id"],"agent_artifacts":["artifact_id","call_id","created_at","derived_from_revision_id","description","kind","media_type","name","producer_request_id","retention_until","revision_id","sha256","size_bytes","source_json","state","storage_ref","supersedes_revision_id","user_id"],"agent_artifact_grants":["call_id","granted_at","grantee_request_id","permission","revision_id","revoked_at","source"],"a2a_inbound_tasks":["agent_id","context_id","created_at","message_id","owner_account_id","projected_read_seq","projected_revisions_json","request_id","state","task_id","task_json","terminal_projected","token_id","updated_at","user_id"],"a2a_artifact_links":["client_token_id","created_at","expires_at","link_id","revision_id","revoked_at","task_id","token_digest"],"personal_schedule_runs":["created_at","delivery_outcome","delivery_traced","destination_json","execution_source_json","outcome","reason","request_id","schedule_id","scheduled_for","send_key"],"twin_instance_active":["conversation_id","identity_json","message_id","task_id","twin_id"],"twin_instance_triggers":["agent_id","agent_revision","claim_token","claim_until","config_revision","conversation_id","expires_at","group_id","group_revision","identity_json","message_id","message_json","scope_fingerprint","twin_id"],"twin_instance_context":["context_epoch","conversation_id","id","identity_json","message_id","message_json","twin_id"],"twin_instance_trigger_history":["conversation_id","identity_json","message_id","reason","recorded_at","twin_id"],"twin_monitor_evaluations":["attempts","conversation_id","created_at","evaluation_id","group_id","group_revision","identity_json","lease_owner","lease_until","message_id","monitor_action","next_attempt_at","owner","reason","scope_fingerprint","state","task_id","twin_id","updated_at"]};
export const QUARANTINE_DDL=`CREATE TABLE ${META}(singleton INTEGER PRIMARY KEY CHECK(singleton=1),db_uuid TEXT NOT NULL UNIQUE);
CREATE TABLE ${LEDGER}(nonce TEXT PRIMARY KEY,manifest_digest TEXT NOT NULL UNIQUE,receipt_json TEXT NOT NULL);
CREATE TRIGGER runtime_quarantine_metadata_no_update BEFORE UPDATE ON ${META} BEGIN SELECT RAISE(ABORT,'immutable quarantine identity'); END;
CREATE TRIGGER runtime_quarantine_metadata_no_delete BEFORE DELETE ON ${META} BEGIN SELECT RAISE(ABORT,'immutable quarantine identity'); END;
CREATE TRIGGER runtime_quarantine_ledger_no_update BEFORE UPDATE ON ${LEDGER} BEGIN SELECT RAISE(ABORT,'append-only quarantine ledger'); END;
CREATE TRIGGER runtime_quarantine_ledger_no_delete BEFORE DELETE ON ${LEDGER} BEGIN SELECT RAISE(ABORT,'append-only quarantine ledger'); END;`;
function fail(reason:string):never{throw Error('runtime_quarantine_'+reason);}
function rows(db:Database,sql:string):Row[]{const r=db.query(sql).all() as Row[];if(r.length>100_000)fail('evidence_limit');return r;}
function has(db:Database,name:string):boolean{return db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)!==null;}
function digestRows(value:Row[]):string{return quarantineDigest(value.map(row=>quarantineDigest(row)).sort());}
function schema(db:Database):RuntimeQuarantineFacts['database']['schema']{
 const version=(db.query('PRAGMA user_version').get() as {user_version:number}).user_version;
 if(![26,35,36,37,38].includes(version))fail('unsupported_schema');
 assertOverlaySchema(db);
 if(version===26){
  // schema26 predates every Twin table. Only this explicitly known projection
  // may interpret their absence as empty; arbitrary tables/columns never do.
  const quarantineNames=new Set([META,LEDGER,'runtime_quarantine_metadata_no_update','runtime_quarantine_metadata_no_delete','runtime_quarantine_ledger_no_update','runtime_quarantine_ledger_no_delete']);
  const objects=rows(db,"SELECT type,name,tbl_name FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name");
  const overlay=objects.filter(row=>quarantineNames.has(String(row.name)));
  const expectedOverlay=[{type:'table',name:META,tbl_name:META},{type:'table',name:LEDGER,tbl_name:LEDGER},
   ...(['metadata','ledger'] as const).flatMap(kind=>['update','delete'].map(action=>({type:'trigger',name:`runtime_quarantine_${kind}_no_${action}`,tbl_name:kind==='metadata'?META:LEDGER})))].sort((a,b)=>`${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
  if(overlay.length&&quarantineDigest(overlay)!==quarantineDigest(expectedOverlay))fail('unknown_schema26_overlay');
  const actual=objects.filter(row=>!quarantineNames.has(String(row.name)));
  if(quarantineDigest(actual)!==quarantineDigest(SCHEMA26_OBJECTS))fail('unknown_schema26_projection');
  for(const row of rows(db,"SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL AND type<>'table' ORDER BY name")){if(quarantineNames.has(String(row.name)))continue;const expected=SCHEMA26_NON_TABLE_SQL[String(row.name)];if(!expected||canonicalQuarantineSql(String(row.sql))!==canonicalQuarantineSql(expected))fail('unknown_schema26_executable_sql');}
  const columns={...SCHEMA26_COLUMNS,...(overlay.length?{[META]:['db_uuid','singleton'],[LEDGER]:['manifest_digest','nonce','receipt_json']}:{})};
  for(const [table,expected] of Object.entries(columns))if(rows(db,`PRAGMA table_info(${table})`).map(r=>String(r.name)).sort().join()!==expected.join())fail('unknown_schema26_columns');
 }
 return {version,digest:quarantineDigest(rows(db,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name"))};
}
let expectedOverlaySql:Row[]|undefined;
/** Existing audit objects are executable SQL, not merely names and columns. */
function assertOverlaySchema(db:Database):void {
 if(!expectedOverlaySql){const trusted=new Database(':memory:');try{trusted.exec(QUARANTINE_DDL);expectedOverlaySql=rows(trusted,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name");}finally{trusted.close();}}
 const names=new Set(expectedOverlaySql.map(row=>String(row.name)));
 const actual=rows(db,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").filter(row=>names.has(String(row.name))||row.tbl_name===META||row.tbl_name===LEDGER);
 if(!actual.length)return;
 const normalized=(objects:Row[])=>objects.map(row=>({...row,sql:canonicalQuarantineSql(String(row.sql))}));
 if(quarantineDigest(normalized(actual))!==quarantineDigest(normalized(expectedOverlaySql)))fail('untrusted_audit_schema');
}
function metadata(db:Database):{uuid:string|null;nonces:string[]}{
 assertOverlaySchema(db);
 if(!has(db,META)&&!has(db,LEDGER))return {uuid:null,nonces:[]};
 if(!has(db,META)||!has(db,LEDGER))fail('metadata_incomplete');
 const m=rows(db,`SELECT singleton,db_uuid FROM ${META}`);if(m.length!==1||m[0]!.singleton!==1||typeof m[0]!.db_uuid!=='string')fail('metadata_invalid');
 return {uuid:m[0]!.db_uuid,nonces:rows(db,`SELECT nonce FROM ${LEDGER} ORDER BY nonce`).map(r=>String(r.nonce))};
}
function entries(db:Database):RuntimeQuarantineEntry[]{
 const cs=rows(db,'SELECT * FROM personal_runtime_claims WHERE closed_at IS NULL ORDER BY ticket');
 return cs.map(c=>{
 const s=db.query('SELECT * FROM personal_runtime_slots WHERE request_id=?').get(c.request_id!) as Row|null;
 const r=db.query('SELECT * FROM personal_requests WHERE request_id=?').get(c.request_id!) as Row|null;
 if(!s||!r)fail('missing_relation');
 if(!['cleanup_pending','bound'].includes(String(c.phase))||c.closed_at!==null||s.phase!==c.phase||[c.process_ref,c.connection_ref,r.runtime_json,r.runtime_run_id].some(v=>v!==null&&(typeof v!=='string'||!v.length)))fail('unsupported_occupation');
 if(c.phase==='bound'&&[c.process_ref,c.connection_ref,r.runtime_json,r.runtime_run_id].some(v=>typeof v!=='string'||!v.length))fail('bound_refs_required');
 if(c.phase==='bound'&&![26,36,37,38].includes((db.query('PRAGMA user_version').get() as {user_version:number}).user_version))fail('unsupported_occupation');
 if(Object.keys(c).sort().join()!==['ticket','owner_nonce','request_id','user_id','generation','phase','process_ref','connection_ref','created_at','closed_at'].sort().join()||Object.keys(s).sort().join()!==['request_id','user_id','generation','revision','phase'].sort().join())fail('unknown_projection');
 if(Object.keys(r).sort().join()!==[...REQUEST_COLUMNS].sort().join())fail('unknown_request_projection');
 const immutable=Object.fromEntries(REQUEST_COLUMNS.filter(k=>k!=='revision'&&k!=='revoked_at').map(k=>[k,r[k]]));
 const claim={ticket:c.ticket,ownerNonce:c.owner_nonce,requestId:c.request_id,userId:c.user_id,generation:c.generation,phase:c.phase,processRef:c.process_ref,connectionRef:c.connection_ref,createdAt:c.created_at,closedAt:c.closed_at} as RuntimeQuarantineEntry['claim'];
 const slot={requestId:s.request_id,userId:s.user_id,generation:s.generation,revision:s.revision,phase:s.phase} as RuntimeQuarantineEntry['slot'];
 const request={requestId:r.request_id,userId:r.user_id,revision:r.revision,revokedAt:r.revoked_at,runtimeJsonHash:r.runtime_json===null?null:createHash('sha256').update(String(r.runtime_json)).digest('hex'),runId:r.runtime_run_id,immutableHash:quarantineDigest(immutable)} as RuntimeQuarantineEntry['request'];
 return {claim,claimHash:quarantineRowHash('claim',claim),slot,slotHash:quarantineRowHash('slot',slot),request,requestHash:quarantineRowHash('request',request)};
 });
}
const INSTANCE_EFFECT_TABLES=['twin_instance_history_seen','twin_instance_catchup','twin_instance_notices','twin_instance_active','twin_instance_triggers','twin_instance_context','twin_instance_trigger_history','twin_monitor_evaluations'] as const;
function cohortDigest(db:Database,collection:Record<string,Row[]>,open:RuntimeQuarantineEntry[]):{digest:string;pendingOperations:number} {
 const tokens=new Set(open.flatMap(e=>[e.claim.ticket,e.claim.requestId]));
 const sourceKeys=new Set<string>();
 const requests=rows(db,'SELECT * FROM personal_requests LIMIT 100001');
 const refs=['request_id','parent_request_id','child_request_id','consumer_request_id','consumer_runtime_ticket','producer_request_id','grantee_request_id','task_id','operation_id','ticket','call_id','draft_id','revision_id'];
 const identities=['request_id','child_request_id','parent_request_id','operation_id','ticket','call_id','draft_id','notice_id','task_id','id','artifact_id','revision_id'];
 const selected=new Map<string,Row[]>();
 const key=(r:Row)=>typeof r.identity_json==='string'&&typeof r.conversation_id==='string'&&typeof (r.trigger_message_id??r.message_id)==='string'
  ?quarantineDigest([JSON.parse(r.identity_json),r.conversation_id,r.trigger_message_id??r.message_id]):null;
 // Descendant edges, consumer tickets and source notices are a fixed-point graph.
 // Source keys include identity, so another account's identical message ID cannot join.
 let changed=true,round=0;
 while(changed){if(++round>100)fail('closure_depth');changed=false;
  for(const r of requests)if(tokens.has(String(r.request_id))){
   let source:any;try{source=JSON.parse(String(r.source_json));}catch{fail('source_projection');}
   if(!source||typeof source!=='object'||Array.isArray(source))fail('source_projection');
   if(source.provider==='digital_twin'){
    if(!source.digitalTwin?.identity||typeof source.conversationId!=='string'||typeof source.messageId!=='string')fail('source_projection');
    const k=quarantineDigest([source.digitalTwin.identity,source.conversationId,source.messageId]);if(!sourceKeys.has(k)){sourceKeys.add(k);changed=true;}
   }
  }
  for(const [table,rs] of Object.entries(collection))for(const r of rs){
   const k=key(r);if(!refs.some(field=>typeof r[field]==='string'&&tokens.has(r[field] as string))&&!(k&&sourceKeys.has(k)))continue;
   const picked=selected.get(table)??[];if(picked.includes(r))continue;picked.push(r);selected.set(table,picked);changed=true;
   for(const field of identities)if(typeof r[field]==='string')tokens.add(r[field] as string);
   if(k)sourceKeys.add(k);
  }
 }
 // Schema36 may attach an instance scope column to legacy rows. The original
 // authority JSON and every schema35 column remain the immutable audit projection.
 const projection=(table:string,r:Row):Row=>Object.fromEntries((EFFECT_COLUMNS[table]??Object.keys(r)).map(k=>[k,r[k]!])) as Row;
 const result=Object.fromEntries(Object.keys(collection).sort().map(table=>[table,digestRows((selected.get(table)??[]).map(r=>projection(table,r)))]));
 const roots=new Set(open.map(e=>e.claim.requestId));
 return {digest:quarantineDigest({effects:result,descendantRequests:digestRows(requests.filter(r=>tokens.has(String(r.request_id))&&!roots.has(String(r.request_id))))}),pendingOperations:(selected.get('personal_operations')??[]).filter(r=>r.released_at===null).length};
}
function checkedEffectRows(db:Database,table:string,version:number):Row[]{
 const expected=version===26?SCHEMA26_COLUMNS[table]:EFFECT_COLUMNS[table];if(!expected)fail('unsupported_effect_table');
 const actual=rows(db,`PRAGMA table_info(${table})`).map(r=>String(r.name)).sort();
 const withInstance=version>=36&&['twin_drafts','twin_resource_notices'].includes(table)&&actual.includes('twin_id')?[...expected,'twin_id'].sort():expected;
 const allowed=version>=37&&table==='twin_instance_triggers'?[...withInstance,'trigger_reason','evaluation_id','monitor_action'].sort():withInstance;
 if(actual.join()!==allowed.join())fail('effect_columns');
 // The known v28→29 migration adds these exact defaults. Normalize only
 // this audited projection so a permanent receipt survives that migration.
 const rs=rows(db,`SELECT * FROM ${table} LIMIT 100001`).map(row=>version===26&&table==='personal_provider_claims'?{...row,claim_kind:'ordinary',stream_slot:null}:row);
 const time=(r:Row,k:string)=>{if(r[k]!==null&&(typeof r[k]!=='number'||!Number.isSafeInteger(r[k])||(r[k] as number)<0))fail('effect_timestamp');};
 const state=(r:Row,k:string,values:readonly string[])=>{if(typeof r[k]!=='string'||!values.includes(r[k] as string))fail('effect_state');};
 for(const r of rs){
  if(table==='personal_provider_claims'){time(r,'released_at');state(r,'phase',['reserved','armed','spawned','cleanup_pending','sealed','released']);if((r.phase==='released')!==(r.released_at!==null))fail('effect_phase');}
  if(table==='personal_process_intents'){time(r,'closed_at');state(r,'phase',['armed','spawned','cleanup_pending','closed']);if((r.phase==='closed')!==(r.closed_at!==null))fail('effect_phase');}
  if(table==='personal_operations')time(r,'released_at');
  if(table==='personal_twin_stream_subscriptions')time(r,'stopped_at');
  if(table==='twin_drafts')state(r,'status',['pending','awaiting_approval','sending','accepted','sent','rejected','cancelled','expired','failed','unknown']);
  if(table==='agent_calls')state(r,'state',['submitted','running','input_required','auth_required','completed','failed','cancelled','unknown']);
  if(table==='agent_waiters')state(r,'state',['pending','consumed','expired','invalidated']);
  if(table==='personal_schedule_runs'){state(r,'outcome',['pending','created','skipped']);if(r.delivery_outcome!=='pending'&&r.delivery_outcome!=='delivered'&&r.delivery_outcome!=='silent'&&r.delivery_outcome!=='suppressed'&&!(typeof r.delivery_outcome==='string'&&/^merged:[0-9]{1,16}$/.test(r.delivery_outcome))&&!(typeof r.delivery_outcome==='string'&&r.delivery_outcome.startsWith('fallback:')&&r.delivery_outcome.length>9))fail('effect_state');}
  if(table==='a2a_inbound_tasks')state(r,'state',['submitted','working','input-required','auth-required','completed','failed','canceled','rejected','unknown']);
  if(table==='twin_monitor_evaluations'){state(r,'state',['pending','ignored','skipped_triggered','skipped_stale','matched','queued','failed','overflow']);time(r,'lease_until');}
 }
 return rs;
}

function effects(db:Database,open:RuntimeQuarantineEntry[]):RuntimeQuarantineFacts['effects']{
 const version=(db.query('PRAGMA user_version').get() as {user_version:number}).user_version;
 const instanceCollection=Object.fromEntries(INSTANCE_EFFECT_TABLES.map(table=>{
  if(table==='twin_monitor_evaluations'&&version<37){if(has(db,table))fail('unexpected_monitor_table');return [table,[]];}
  if(version===26||version===35){if(has(db,table))fail('unexpected_instance_table');return [table,[]];}
  return [table,checkedEffectRows(db,table,version)];
 })) as Record<typeof INSTANCE_EFFECT_TABLES[number],Row[]>;
 const collection=Object.fromEntries(EFFECT_TABLES.map(table=>[table,version===26&&!(table in SCHEMA26_COLUMNS)?[]:checkedEffectRows(db,table,version)])) as Record<typeof EFFECT_TABLES[number],Row[]>;
 const schedules=readScheduleQuarantine(db,collection.personal_schedule_runs,open);
 const immutableCollection={...collection,personal_schedule_runs:schedules.normalizedRows};
 const cohort=cohortDigest(db,{...immutableCollection,...instanceCollection},open);
 const count=(table:typeof EFFECT_TABLES[number],fn:(row:Row)=>boolean)=>collection[table].filter(fn).length;
 // Unknown states are not interpreted as terminal; closure cannot be inferred.
 const terminalDrafts=new Set(['accepted','sent','unknown','rejected','expired','failed','cancelled']);
 const pendingEffects=count('twin_drafts',r=>!terminalDrafts.has(String(r.status)))
  +instanceCollection.twin_instance_triggers.length
  +instanceCollection.twin_monitor_evaluations.filter(r=>['pending','matched'].includes(String(r.state))||r.lease_until!==null).length
  +cohort.pendingOperations
  +count('agent_calls',r=>!['completed','failed','cancelled'].includes(String(r.state)))
  +count('agent_waiters',r=>r.state==='pending')
  +count('a2a_inbound_tasks',r=>!['completed','failed','canceled','rejected'].includes(String(r.state)))
  +count('personal_schedule_runs',r=>r.outcome==='pending'||r.delivery_outcome==='pending'&&!schedules.noAdmissions.some(item=>item.run.schedule_id===r.schedule_id&&item.run.scheduled_for===r.scheduled_for));
 // Every notice must have an actual outbox row. A dangling notice is not closed.
 const draftIds=new Set(collection.twin_drafts.map(r=>r.id));
 if([...collection.twin_resource_notices,...instanceCollection.twin_instance_notices].some(r=>!draftIds.has(r.draft_id)))fail('notice_closure_incomplete');
 const selected=new Map(open.map(e=>[e.claim.requestId,e]));
 const quarantinedActive=collection.twin_active_tasks.flatMap(row=>{
  const entry=selected.get(String(row.task_id));if(!entry)return [];
  const request=db.query<{source_json:string},[string]>('SELECT source_json FROM personal_requests WHERE request_id=?').get(entry.claim.requestId);let source:any,identity:any;
  try{source=JSON.parse(request?.source_json??'');identity=JSON.parse(String(row.identity_json));}catch{fail('active_projection');}
  if(source?.provider!=='digital_twin'||quarantineDigest(source.digitalTwin?.identity)!==quarantineDigest(identity)||source.conversationId!==row.conversation_id||source.messageId!==row.message_id||identity?.ownerAccountId!==entry.claim.userId)fail('active_projection');
  const projected={identity_json:row.identity_json,conversation_id:row.conversation_id,message_id:row.message_id,sender_id:row.sender_id,task_id:row.task_id};
  return [{identityJson:String(row.identity_json),conversationId:String(row.conversation_id),messageId:String(row.message_id),senderId:String(row.sender_id),taskId:String(row.task_id),rowHash:quarantineDigest({kind:'twin_active',row:projected})}];
 }).sort((a,b)=>a.taskId.localeCompare(b.taskId));
 return {complete:true,digest:cohort.digest,snapshotDigest:quarantineDigest({legacy:Object.fromEntries(EFFECT_TABLES.map(t=>[t,digestRows(immutableCollection[t])])),instances:Object.fromEntries(INSTANCE_EFFECT_TABLES.map(t=>[t,digestRows(instanceCollection[t])]))}),
 unreleasedProviderClaims:count('personal_provider_claims',r=>r.released_at===null),unclosedIntents:count('personal_process_intents',r=>r.closed_at===null),activeTasks:collection.twin_active_tasks.length+instanceCollection.twin_instance_active.length,...(quarantinedActive.length?{quarantinedActive}:{}),
 sendingDrafts:count('twin_drafts',r=>r.status==='sending'),pendingEffects,...(schedules.deliveries.length?{scheduleDeliveries:schedules.deliveries}:{}),...(schedules.noAdmissions.length?{scheduleNoAdmissions:schedules.noAdmissions}:{}),streamOwners:collection.personal_twin_stream_owners.length,liveSubscriptions:count('personal_twin_stream_subscriptions',r=>r.stopped_at===null)};
}
/** Reads SQL facts only; file/session evidence must come from the real offline gate. */
export function readQuarantineFacts(db:Database,context:TrustedReadContext):RuntimeQuarantineFacts{
 const m=metadata(db),open=entries(db);
 return {database:{...context.file,uuid:m.uuid,schema:schema(db)},openClaims:open,effects:effects(db,open),session:context.session,consumedNonces:m.nonces};
}
function exactKey(e:RuntimeQuarantineEntry):ExactClaimKey {const {ticket,ownerNonce,requestId,userId,generation}=e.claim;return {ticket,ownerNonce,requestId,userId,generation};}
export function prepareQuarantine(db:Database,context:TrustedReadContext,selected:readonly ExactClaimKey[]):QuarantineManifest{
 const f=readQuarantineFacts(db,context);
 if(![26,35,36].includes(f.database.schema.version))fail('prepare_requires_known_source_schema');
 if(selected.length<1||selected.length>500||new Set(selected.map(k=>k.ticket)).size!==selected.length||f.openClaims.length!==selected.length||quarantineDigest(selected.map(k=>quarantineDigest(k)).sort())!==quarantineDigest(f.openClaims.map(e=>quarantineDigest(exactKey(e))).sort()))fail('exact_cohort_required');
 const p:QuarantineManifest={version:1,operation:'quarantine_runtime_authority',database:f.database,proposedUuid:f.database.uuid===null?randomUUID():null,entries:f.openClaims,effects:f.effects,bootId:f.session.bootId,operatorUid:f.session.operatorUid,migrationDigest:f.session.migrationDigest,targetSchema:f.session.targetSchema,nonce:randomUUID(),createdAt:context.now,expiresAt:context.now+300_000};
 for(const key of ['unreleasedProviderClaims','unclosedIntents','sendingDrafts','streamOwners','liveSubscriptions'] as const)if(f.effects[key]!==0)fail('blocked_'+key);
 if(f.effects.pendingEffects!==(f.effects.scheduleDeliveries??[]).filter(item=>item.run.delivery_outcome==='pending').length)fail('blocked_pendingEffects');
 if(f.effects.activeTasks!==(f.effects.quarantinedActive?.length??0))fail('blocked_activeTasks');
 const result=validatePlan(p,f,context.now);if(!result.ok)fail(result.reason);return p;
}
/** Requires an existing caller-owned IMMEDIATE transaction and lease. A savepoint
 * guarantees no partial write even if the caller catches this function's error.
 * SQL whitelist: request revoked_at/revision; UUID + append-only receipt only.
 */
export function applyQuarantineInTransaction(db:Database,manifest:QuarantineManifest,facts:RuntimeQuarantineFacts,confirmedDigest:string,now:number):QuarantineReceipt{
 if(!db.inTransaction)fail('transaction_required');
 if(confirmedDigest!==quarantineDigest(manifest))fail('digest_mismatch');
 if(manifest.entries.length<1||manifest.entries.length>500||![26,35,36].includes(manifest.database.schema.version))fail('exact_cohort_known_source_required');
 const context:TrustedReadContext={file:{canonicalPath:facts.database.canonicalPath,device:facts.database.device,inode:facts.database.inode,ownerUid:facts.database.ownerUid},session:facts.session,now};
 const actual=readQuarantineFacts(db,context);
 if(quarantineDigest(actual)!==quarantineDigest(facts))fail('stale_facts');
 const checked=validatePlan(manifest,actual,now);if(!checked.ok)fail(checked.reason);
 return db.transaction(()=>{
  if(manifest.database.uuid===null){db.exec(QUARANTINE_DDL);db.query(`INSERT INTO ${META}(singleton,db_uuid) VALUES(1,?)`).run(manifest.proposedUuid);}
  for(const e of manifest.entries){if(e.request.revokedAt!==null)continue;const changed=db.query('UPDATE personal_requests SET revoked_at=?,revision=revision+1 WHERE request_id=? AND user_id=? AND revision=? AND revoked_at IS NULL').run(now,e.request.requestId,e.request.userId,e.request.revision);if(changed.changes!==1)fail('request_cas');}
  retireScheduleDeliveries(db,manifest.effects.scheduleDeliveries??[]);
  const after=readQuarantineFacts(db,context);
  const receipt:QuarantineReceipt={version:1,plan:manifest,confirmedDigest,confirmedAt:now,appliedAt:now,physicalCleanup:'unknown',authority:'revoked',postDatabase:after.database,postEntries:after.openClaims,effects:after.effects};
  db.query(`INSERT INTO ${LEDGER}(nonce,manifest_digest,receipt_json) VALUES(?,?,?)`).run(manifest.nonce,confirmedDigest,JSON.stringify(receipt));
  const valid=validateReceipt(receipt,readQuarantineFacts(db,context));if(!valid.ok)fail(valid.reason);
  return receipt;
 })();
}

export {schema as readQuarantineSchema};
