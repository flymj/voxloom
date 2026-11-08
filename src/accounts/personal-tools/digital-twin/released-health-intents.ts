/** Offline additive preservation only. No cleanup, release or recovery is asserted. */
import type {Database} from 'bun:sqlite';
import {readProcessIdentity,probeProcessGroup,type ProcessIdentity} from '../process-evidence.ts';
import {readFinalizedRows,readFinalizedRow} from './additive-upgrade.ts';
import {quarantineDigest} from './runtime-quarantine-validation.ts';
export interface HealthProcessEvidence {readIdentity:(pgid:number)=>ProcessIdentity|null;probeGroup:(pgid:number)=>'gone'|'present'}
const realEvidence:HealthProcessEvidence={readIdentity:readProcessIdentity,probeGroup:probeProcessGroup};
function fail():never {throw Error('twin_upgrade_durable_work_outstanding');}
const integer=(value:unknown,min=0):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=min;
/** A released ordinary health claim has no surviving execution authority. Only
 * its exact historical intent may remain, with BOTH PID and group absent now. */
export function retainedReleasedHealthIntents(db:Database,evidence:HealthProcessEvidence=realEvidence):Array<{nonce:string;rowHash:string}> {
 const intents=readFinalizedRows<Record<string,unknown>>(db,'SELECT * FROM personal_process_intents WHERE closed_at IS NULL ORDER BY nonce');
 return intents.map(intent=>{
  const claim=readFinalizedRow<Record<string,unknown>>(db,'SELECT * FROM personal_provider_claims WHERE ticket=?',String(intent.ticket));
  if(!claim||claim.phase!=='released'||!integer(claim.released_at,1)||claim.purpose!=='health'||claim.claim_kind!=='ordinary'||claim.attempt_id!==null||claim.stream_slot!==null||claim.consumer_request_id!==null||claim.consumer_runtime_ticket!==null||!integer(claim.generation,1))fail();
  if(intent.phase!=='spawned'||intent.closed_at!==null||intent.request_id!==null||intent.operation_id!==null||intent.consumer_request_id!==null||!integer(intent.armed_at,1)||!integer(claim.created_at,1)||claim.created_at>intent.armed_at||claim.released_at<intent.armed_at)fail();
  if(typeof intent.nonce!=='string'||!intent.nonce||typeof intent.supervisor_handle!=='string'||! /^[A-Za-z0-9_-]{16,128}$/.test(intent.supervisor_handle)||/^\d+$/.test(intent.supervisor_handle)||!integer(intent.os_pgid,2)||intent.os_pgid>0x7fffffff||typeof intent.os_start_fingerprint!=='string'||intent.os_start_fingerprint.length>256||! /^(?:linux:\d+|ps:[^\0]+)$/.test(intent.os_start_fingerprint))fail();
  if(intent.os_boot_id!==null&&(typeof intent.os_boot_id!=='string'||! /^[A-Za-z0-9-]{8,64}$/.test(intent.os_boot_id)))fail();
  if(intent.os_boot_time_ms!==null&&!integer(intent.os_boot_time_ms))fail();
  let snapshot:unknown;try{snapshot=JSON.parse(String(intent.snapshot_json));}catch{fail();}
  if(!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot))fail();
  const health=snapshot as Record<string,unknown>;
  if(Object.keys(health).sort().join()!=='accountHash,attemptId,generation,kind'||health.kind!=='health'||health.attemptId!==null||health.generation!==claim.generation||typeof health.accountHash!=='string'||! /^[a-f0-9]{64}$/.test(health.accountHash))fail();
  if(evidence.readIdentity(intent.os_pgid)!==null||evidence.probeGroup(intent.os_pgid)!=='gone')fail();
  return{nonce:intent.nonce,rowHash:quarantineDigest({kind:'released-health-intent-preservation-v1',intent,claim})};
 });
}
