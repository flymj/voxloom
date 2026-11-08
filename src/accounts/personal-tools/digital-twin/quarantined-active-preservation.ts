/** Preserves an existing revoked marker; never creates or reapplies quarantine. */
import {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {QUARANTINE_DDL} from './runtime-quarantine-producer.ts';
import {canonicalQuarantineSql} from './runtime-quarantine-sql.ts';
import {quarantineDigest,quarantineRowHash,readHistoricalQuarantineReceiptAudit} from './runtime-quarantine-validation.ts';
import {readFinalizedRows,readFinalizedRow} from './additive-upgrade.ts';
function fail():never {throw Error('twin_upgrade_durable_work_outstanding');}
/** All SQL reads own and finalize their statements, including on Bun 1.3.14. */
export function retainedQuarantinedActive(db:Database,retainedTickets:readonly string[]):Array<{taskId:string;rowHash:string}> {
 const active=readFinalizedRows<Record<string,unknown>>(db,'SELECT * FROM twin_active_tasks');if(!active.length)return[];
 const trusted=new Database(':memory:');let expected:Record<string,unknown>[];
 try{trusted.exec(QUARANTINE_DDL);expected=readFinalizedRows(trusted,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name");}finally{trusted.close(true);}
 const names=new Set(expected.map(row=>row.name));
 const actual=readFinalizedRows<Record<string,unknown>>(db,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").filter(row=>names.has(row.name)||row.tbl_name==='personal_runtime_quarantine_metadata'||row.tbl_name==='personal_runtime_quarantine_ledger');
 const normalized=(rows:Record<string,unknown>[])=>rows.map(row=>({...row,sql:canonicalQuarantineSql(String(row.sql))}));
 if(quarantineDigest(normalized(actual))!==quarantineDigest(normalized(expected)))fail();
 const ledgers=readFinalizedRows<{nonce:string;manifest_digest:string;receipt_json:string}>(db,'SELECT nonce,manifest_digest,receipt_json FROM personal_runtime_quarantine_ledger');
 const metadata=readFinalizedRows<{singleton:number;db_uuid:string}>(db,'SELECT singleton,db_uuid FROM personal_runtime_quarantine_metadata');
 if(ledgers.length!==1||metadata.length!==1||metadata[0]!.singleton!==1)fail();
 const ledger=ledgers[0]!;if(typeof ledger.receipt_json!=='string'||ledger.receipt_json.length>16*1024*1024)fail();
 let raw:unknown;try{raw=JSON.parse(ledger.receipt_json);}catch{fail();}
 const receipt=readHistoricalQuarantineReceiptAudit(raw);
 if(!receipt||receipt.plan.nonce!==ledger.nonce||receipt.confirmedDigest!==ledger.manifest_digest||quarantineDigest(receipt.plan)!==ledger.manifest_digest||receipt.postDatabase.uuid!==metadata[0]!.db_uuid)fail();
 const tickets=new Set(retainedTickets),approved=new Map((receipt.effects.quarantinedActive??[]).map(row=>[row.taskId,row]));
 if(active.length!==approved.size)fail();
 return active.map(row=>{
  const taskId=String(row.task_id),approvedRow=approved.get(taskId),rowHash=quarantineDigest({kind:'twin_active',row});
  const post=receipt.postEntries.find(entry=>entry.claim.requestId===taskId);
  if(!approvedRow||approvedRow.rowHash!==rowHash||!post||!tickets.has(post.claim.ticket))fail();
  const request=readFinalizedRow<Record<string,unknown>>(db,'SELECT * FROM personal_requests WHERE request_id=?',taskId);
  const claim=readFinalizedRow<Record<string,unknown>>(db,'SELECT * FROM personal_runtime_claims WHERE ticket=?',post.claim.ticket);
  const slot=readFinalizedRow<Record<string,unknown>>(db,'SELECT * FROM personal_runtime_slots WHERE request_id=?',taskId);
  if(!request||!claim||!slot||request.revoked_at===null||request.user_id!==post.claim.userId||claim.phase!=='cleanup_pending'||claim.closed_at!==null||slot.phase!=='cleanup_pending'||claim.generation!==slot.generation||claim.request_id!==taskId||claim.user_id!==request.user_id||slot.user_id!==request.user_id)fail();
  const claimProjection={ticket:claim.ticket,ownerNonce:claim.owner_nonce,requestId:claim.request_id,userId:claim.user_id,generation:claim.generation,phase:claim.phase,processRef:claim.process_ref,connectionRef:claim.connection_ref,createdAt:claim.created_at,closedAt:claim.closed_at};
  const slotProjection={requestId:slot.request_id,userId:slot.user_id,generation:slot.generation,revision:slot.revision,phase:slot.phase};
  const immutable=Object.fromEntries(Object.keys(request).filter(key=>key!=='revision'&&key!=='revoked_at').map(key=>[key,request[key]]));
  const requestProjection={requestId:request.request_id,userId:request.user_id,revision:request.revision,revokedAt:request.revoked_at,runtimeJsonHash:request.runtime_json===null?null:createHash('sha256').update(String(request.runtime_json)).digest('hex'),runId:request.runtime_run_id,immutableHash:quarantineDigest(immutable)};
  if(quarantineRowHash('claim',claimProjection)!==post.claimHash||quarantineRowHash('slot',slotProjection)!==post.slotHash||quarantineRowHash('request',requestProjection)!==post.requestHash)fail();
  return{taskId,rowHash};
 });
}
