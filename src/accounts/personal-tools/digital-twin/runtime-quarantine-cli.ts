/** Internal offline CLI orchestration. Only the fixed maintenance entry point
 * supplies this session; no HTTP/model action or CLI flag may supply a gate,
 * evidence callback, SQL or a verified boolean. This module mints no OS permit. */
import type {Database} from 'bun:sqlite';
import {constants,openSync,closeSync,fstatSync,readSync,writeFileSync,fsyncSync,realpathSync} from 'node:fs';
import {dirname,basename,join} from 'node:path';
import {z} from 'zod';
import {prepareQuarantine,applyQuarantineInTransaction,readQuarantineFacts,type TrustedReadContext,type QuarantineReceipt} from './runtime-quarantine-producer.ts';
import {quarantineDigest,validatePlan,validateReceipt,type RuntimeQuarantinePlan} from './runtime-quarantine-validation.ts';

export interface QuarantineBackup {path:string;sha256:string}
export interface OfflineQuarantineMaintenance {
 /** Fresh real file/boot/UID evidence and target/policy from trusted clone. */
 context():TrustedReadContext;
 read<T>(read:(db:Database)=>T):T;
 /** Real gate owns IMMEDIATE and resamples OS before and inside transaction. */
 immediate<T>(write:(db:Database)=>T):T;
 /** Exclusive private fsynced backup, after committed revocation, before migration. */
 backupAfterFence():QuarantineBackup;
 /** Re-load exact nonce from the ledger and recheck fresh OS/global authority;
  * never trust a caller-supplied receipt or reuse a previous migration permit. */
 migrateVerified(nonce:string):{schemaVersion:number};
}
const uuid=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const path=z.string().min(1).max(4096).refine(value=>!value.includes('\0'));
const exactKey=z.object({ticket:uuid,ownerNonce:uuid,requestId:uuid,userId:uuid,generation:z.number().int().positive().safe()}).strict();
const command=z.discriminatedUnion('action',[
 z.object({action:z.literal('prepare'),selected:z.array(exactKey).min(1).max(500),manifestPath:path}).strict(),
 z.object({action:z.literal('apply'),manifestPath:path,confirmedDigest:digest}).strict(),
 z.object({action:z.literal('resume'),nonce:uuid}).strict(),
]);
export type RuntimeQuarantineCommand=z.infer<typeof command>;
export type RuntimeQuarantineOutcome=
 |{action:'prepared';manifestPath:string;digest:string;physicalCleanup:'unknown'}
 |{action:'migrated';receiptNonce:string;schemaVersion:number;authority:'revoked';physicalCleanup:'unknown';backup:QuarantineBackup};
function fail(reason:string):never{throw Error('runtime_quarantine_'+reason);}
function jsonFile(file:string):unknown {
 const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const maximum=16*1024*1024,info=fstatSync(fd);if(!info.isFile()||info.size<1||info.size>maximum)fail('manifest_file_invalid');const bytes=Buffer.alloc(maximum+1);let length=0;while(length<bytes.length){const size=readSync(fd,bytes,length,bytes.length-length,null);if(size===0)break;length+=size;}if(length>maximum)fail('manifest_file_invalid');return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)));}finally{closeSync(fd);}
}
/** Claims are an explicit tuple list, never an owner/phase wildcard. */
export function readQuarantineSelection(file:string):z.infer<typeof exactKey>[] {return z.array(exactKey).min(1).max(500).parse(jsonFile(file));}
function writeManifest(file:string,manifest:RuntimeQuarantinePlan):string {
 const target=join(realpathSync(dirname(file)),basename(file));
 const fd=openSync(target,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{writeFileSync(fd,JSON.stringify(manifest,null,2)+'\n');fsyncSync(fd);}finally{closeSync(fd);}
 return target;
}
/** Trusted DB ledger lookup, shared with the real gate. Given context is not an
 * OS proof; gate callers collect it themselves under the maintenance lease. */
export function readStoredQuarantineReceipt(db:Database,context:TrustedReadContext,nonce:string):QuarantineReceipt {
 uuid.parse(nonce);
 let row:{nonce:string;manifest_digest:string;receipt_json:string}|null;
 try{row=db.query<{nonce:string;manifest_digest:string;receipt_json:string},[string]>('SELECT nonce,manifest_digest,receipt_json FROM personal_runtime_quarantine_ledger WHERE nonce=?').get(nonce);}catch{fail('receipt_missing');}
 if(!row||row.nonce!==nonce||!digest.safeParse(row.manifest_digest).success||typeof row.receipt_json!=='string'||row.receipt_json.length>16*1024*1024)fail('receipt_missing');
 let value:unknown;try{value=JSON.parse(row.receipt_json);}catch{fail('receipt_invalid');}
 const verified=validateReceipt(value,readQuarantineFacts(db,context));if(!verified.ok)fail('receipt_'+verified.reason);
 const receipt=value as QuarantineReceipt;
 if(receipt.plan.nonce!==nonce||receipt.confirmedDigest!==row.manifest_digest||quarantineDigest(receipt.plan)!==row.manifest_digest)fail('receipt_association_invalid');
 return receipt;
}
/** Revocation has already committed when this error occurs. It must never be
 * handled by restoring a pre-fence database or replaying the original request. */
export class QuarantinePostFenceFailure extends Error {
 constructor(readonly receiptNonce:string,readonly backup:QuarantineBackup|null,cause:unknown){super('runtime_quarantine_post_fence_failure',{cause});}
}
function migrateAfterFence(maintenance:OfflineQuarantineMaintenance,receipt:QuarantineReceipt):RuntimeQuarantineOutcome {
 let backup:QuarantineBackup|null=null;
 try{
  backup=maintenance.backupAfterFence();
  if(!path.safeParse(backup.path).success||!digest.safeParse(backup.sha256).success)fail('backup_invalid');
  const result=maintenance.migrateVerified(receipt.plan.nonce);
  if(result.schemaVersion!==receipt.plan.targetSchema.version)fail('migration_target_invalid');
  return {action:'migrated',receiptNonce:receipt.plan.nonce,schemaVersion:result.schemaVersion,authority:'revoked',physicalCleanup:'unknown',backup};
 }catch(error){throw new QuarantinePostFenceFailure(receipt.plan.nonce,backup,error);}
}
/** Synchronous trusted-host primitive. Production CLI must call ONLY inside the
 * fixed withOfflineTwinMaintenance(path,handler), which owns lease/DB lifetime.
 * Neither this function nor a successful pure validator is a migration permit. */
export function executeQuarantineMaintenance(maintenance:OfflineQuarantineMaintenance,input:unknown):RuntimeQuarantineOutcome {
 const request=command.parse(input);
 if(request.action==='prepare'){
  const manifest=maintenance.read(db=>prepareQuarantine(db,maintenance.context(),request.selected));
  const manifestPath=writeManifest(request.manifestPath,manifest);
  return {action:'prepared',manifestPath,digest:quarantineDigest(manifest),physicalCleanup:'unknown'};
 }
 if(request.action==='resume'){
  const receipt=maintenance.read(db=>readStoredQuarantineReceipt(db,maintenance.context(),request.nonce));
  return migrateAfterFence(maintenance,receipt);
 }
 const raw=jsonFile(request.manifestPath);
 if(quarantineDigest(raw)!==request.confirmedDigest)fail('confirmation_mismatch');
 const receipt=maintenance.immediate(db=>{
  const context=maintenance.context(),facts=readQuarantineFacts(db,context),valid=validatePlan(raw,facts,context.now);
  if(!valid.ok)fail('plan_'+valid.reason);
  return applyQuarantineInTransaction(db,raw as RuntimeQuarantinePlan,facts,request.confirmedDigest,context.now);
 });
 // Deliberately outside the committed revocation transaction. Failure after this
 // point preserves its receipt/occupation and requires a new fresh gate session.
 return migrateAfterFence(maintenance,receipt);
}
/** Tests supply a fixture session; production CLI never selects this seam. */
export const executeQuarantineMaintenanceForTest=executeQuarantineMaintenance;
