/** Exact, host-only retirement of historical scheduled-delivery authority.
 * No sender, schedule edit, retry, acknowledgement or physical-cleanup claim.
 */
import type {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {SCHEMA26_COLUMNS} from './runtime-quarantine-schema26.ts';
import {QUARANTINED_SCHEDULE_DELIVERY,quarantineDigest,scheduleRunEvidenceSchema,scheduleEvidenceMatches,type QuarantineScheduleEvidence,type RuntimeQuarantineEntry} from './runtime-quarantine-validation.ts';
type Row=Record<string,string|number|null>;
const RUN_COLUMNS=SCHEMA26_COLUMNS.personal_schedule_runs!;
function fail(reason:string):never{throw Error('runtime_quarantine_schedule_'+reason);}
const key=(row:Row)=>`${row.schedule_id}:${row.scheduled_for}`;
export function readScheduleQuarantine(db:Database,runs:Row[],open:RuntimeQuarantineEntry[]):{deliveries:QuarantineScheduleEvidence[];noAdmissions:QuarantineScheduleEvidence[];normalizedRows:Row[]} {
 const version=(db.query('PRAGMA user_version').get() as {user_version:number}).user_version;
 // The new authority delta is approved only for this audited legacy source;
 // schema36 can verify its permanent receipt, schema35 keeps the old gate.
 if(version===35){if(runs.some(row=>row.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY))fail('unsupported_retirement_source');return {deliveries:[],noAdmissions:[],normalizedRows:runs};}
 const selected=new Map(open.map(entry=>[entry.request.requestId,entry])),deliveries:QuarantineScheduleEvidence[]=[],noAdmissions:QuarantineScheduleEvidence[]=[];
 let requestSources:Row[]|undefined;
 for(const row of runs){
  if(row.delivery_outcome!=='pending'&&row.delivery_outcome!==QUARANTINED_SCHEDULE_DELIVERY)continue;
  const parsed=scheduleRunEvidenceSchema.safeParse(row);if(!parsed.success){if(row.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY)fail('retirement_projection');continue;}
  const schedule=db.query('SELECT * FROM personal_schedules WHERE schedule_id=?').get(row.schedule_id!) as Row|null;if(!schedule){if(row.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY)fail('retirement_schedule_missing');continue;}
  if(Object.keys(schedule).sort().join()!==SCHEMA26_COLUMNS.personal_schedules!.join())fail('unknown_schedule_columns');
  const proof={run:parsed.data,rowHash:quarantineDigest(row),schedule:{scheduleId:String(schedule.schedule_id),userId:String(schedule.user_id),ownerAccountId:String(schedule.owner_account_id),agentId:String(schedule.agent_id),createdFromRequestId:String(schedule.created_from_request_id),revision:Number(schedule.revision),destinationJson:String(schedule.destination_json),rowHash:quarantineDigest(schedule)}};
  if(row.outcome==='skipped'){
   if(!scheduleEvidenceMatches({scheduleNoAdmissions:[proof]},open)){if(row.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY)fail('retirement_skip_invalid');continue;}
   // A preflight skip must not mask an admission committed before a crash.
   requestSources??=db.query('SELECT request_id,source_json FROM personal_requests LIMIT 100001').all() as Row[];if(requestSources.length>100000)fail('request_evidence_limit');
   const privateMessage=createHash('sha256').update(`${row.schedule_id}:${row.scheduled_for}`).digest('hex');
   for(const request of requestSources){let source:any;try{source=JSON.parse(String(request.source_json));}catch{fail('source_invalid');}
    if(source?.schedule?.scheduleId===row.schedule_id&&source?.schedule?.scheduledFor===row.scheduled_for||source?.messageId===`schedule:${row.schedule_id}:${row.scheduled_for}`||source?.provider==='routine'&&source?.connectionScope===`routine:${row.schedule_id}`&&source?.messageId===privateMessage)fail('skip_has_admission');
   }
   noAdmissions.push(proof);continue;
  }
  const entry=row.request_id===null?undefined:selected.get(String(row.request_id));if(!entry){if(row.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY)fail('retirement_not_selected');continue;}
  const request=db.query('SELECT source_json,agent_json FROM personal_requests WHERE request_id=?').get(row.request_id!) as Row|null;if(!request)fail('missing_request');
  const item={...proof,request:{requestId:entry.request.requestId,immutableHash:entry.request.immutableHash,sourceJson:String(request.source_json),agentJson:String(request.agent_json)}};
  if(!scheduleEvidenceMatches({scheduleDeliveries:[item]},open,row.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY))fail('provenance');
  deliveries.push(item);
 }
 deliveries.sort((a,b)=>key(a.run).localeCompare(key(b.run)));noAdmissions.sort((a,b)=>key(a.run).localeCompare(key(b.run)));
 const retired=new Set(deliveries.filter(item=>item.run.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY).map(item=>key(item.run)));
 return {deliveries,noAdmissions,normalizedRows:runs.map(row=>retired.has(key(row))?{...row,delivery_outcome:'pending'}:row)};
}
/** Full raw-row CAS. The sole approved write is the unknown retirement marker. */
export function retireScheduleDeliveries(db:Database,deliveries:readonly QuarantineScheduleEvidence[]):void {
 for(const item of deliveries){
  if(item.run.delivery_outcome!=='pending'||quarantineDigest(item.run)!==item.rowHash)fail('invalid_retirement');
  const sql=`UPDATE personal_schedule_runs SET delivery_outcome=? WHERE ${RUN_COLUMNS.map(column=>`${column} IS ?`).join(' AND ')}`;
  const changed=db.query(sql).run(QUARANTINED_SCHEDULE_DELIVERY,...RUN_COLUMNS.map(column=>item.run[column as keyof typeof item.run]));
  if(changed.changes!==1)fail('delivery_cas');
 }
}
export function scheduleQuarantinePolicy():unknown{return {outcome:QUARANTINED_SCHEDULE_DELIVERY,read:readScheduleQuarantine.toString(),cas:retireScheduleDeliveries.toString(),provenance:scheduleEvidenceMatches.toString(),columns:RUN_COLUMNS};}
