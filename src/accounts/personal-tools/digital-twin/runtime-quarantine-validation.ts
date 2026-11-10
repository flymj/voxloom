import {createHash} from 'node:crypto';
import {z} from 'zod';
import {scheduleDestinationSchema} from '../schedule-store.ts';
import {scheduleExecutionSourceSchema} from '../schedule-source.ts';
const hash=z.string().regex(/^[a-f0-9]{64}$/), id=z.string().uuid(), number=z.number().int().nonnegative().safe(), nonempty=z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/);
const schema=z.object({version:number,digest:hash}).strict();
const database=z.object({canonicalPath:nonempty,device:nonempty,inode:nonempty,ownerUid:number,uuid:id.nullable(),schema}).strict();
const claim=z.object({ticket:id,ownerNonce:id,requestId:id,userId:id,generation:number.min(1),phase:z.enum(['cleanup_pending','bound']),processRef:nonempty.nullable(),connectionRef:nonempty.nullable(),createdAt:number,closedAt:z.null()}).strict();
const slot=z.object({requestId:id,userId:id,generation:number.min(1),revision:number.min(1),phase:z.enum(['cleanup_pending','bound'])}).strict();
/** immutableHash covers every real request column except revision/revoked_at. */
const request=z.object({requestId:id,userId:id,revision:number.min(1),revokedAt:number.nullable(),runtimeJsonHash:hash.nullable(),runId:nonempty.nullable(),immutableHash:hash}).strict();
const entry=z.object({claim,claimHash:hash,slot,slotHash:hash,request,requestHash:hash}).strict();
const active=z.object({identityJson:nonempty,conversationId:nonempty,messageId:nonempty,senderId:nonempty,taskId:id,rowHash:hash}).strict();
export const QUARANTINED_SCHEDULE_DELIVERY='fallback:quarantine_delivery_unconfirmed' as const;
const jsonText=z.string().min(1).max(65536);
export const scheduleRunEvidenceSchema=z.object({schedule_id:id,scheduled_for:number,outcome:z.enum(['created','skipped']),request_id:id.nullable(),reason:z.string().nullable(),created_at:number,destination_json:jsonText,delivery_outcome:z.enum(['pending',QUARANTINED_SCHEDULE_DELIVERY]),send_key:z.null(),delivery_traced:z.union([z.literal(0),z.literal(1)]),execution_source_json:jsonText.nullable()}).strict();
const scheduleProof=z.object({scheduleId:id,userId:id,ownerAccountId:nonempty,agentId:nonempty,createdFromRequestId:nonempty,revision:number.min(1),destinationJson:jsonText,rowHash:hash}).strict();
const scheduleEvidence=z.object({run:scheduleRunEvidenceSchema,rowHash:hash,schedule:scheduleProof,request:z.object({requestId:id,immutableHash:hash,sourceJson:jsonText,agentJson:jsonText}).strict().optional()}).strict();
export type QuarantineScheduleEvidence=z.infer<typeof scheduleEvidence>;
const effects=z.object({complete:z.boolean(),digest:hash,snapshotDigest:hash,unreleasedProviderClaims:number,unclosedIntents:number,activeTasks:number,quarantinedActive:z.array(active).max(100).optional(),sendingDrafts:number,pendingEffects:number,scheduleDeliveries:z.array(scheduleEvidence).max(500).optional(),scheduleNoAdmissions:z.array(scheduleEvidence).max(1000).optional(),streamOwners:number,liveSubscriptions:number}).strict();
const session=z.object({bootId:nonempty,observedAt:number,operatorUid:number,migrationDigest:hash,targetSchema:schema}).strict();
const plan=z.object({version:z.literal(1),operation:z.literal('quarantine_runtime_authority'),database,proposedUuid:id.nullable(),entries:z.array(entry).min(1).max(500),effects,bootId:nonempty,operatorUid:number,migrationDigest:hash,targetSchema:schema,nonce:id,createdAt:number,expiresAt:number}).strict();
const facts=z.object({database,openClaims:z.array(entry).max(1000),effects,session,consumedNonces:z.array(id).max(10000)}).strict();
const receipt=z.object({version:z.literal(1),plan,confirmedDigest:hash,confirmedAt:number,appliedAt:number,physicalCleanup:z.literal('unknown'),authority:z.literal('revoked'),postDatabase:database,postEntries:z.array(entry).min(1).max(500),effects}).strict();
export type RuntimeQuarantinePlan=z.infer<typeof plan>;
export type RuntimeQuarantineFacts=z.infer<typeof facts>;
export type RuntimeQuarantineReceipt=z.infer<typeof receipt>;
export type RuntimeQuarantineEntry=z.infer<typeof entry>;
export type RuntimeQuarantineFailure='schema_invalid'|'projection_invalid'|'time_invalid'|'database_mismatch'|'session_mismatch'|'nonce_consumed'|'members_mismatch'|'effects_mismatch'|'digest_mismatch'|'receipt_not_recorded'|'confirmation_invalid'|'post_database_invalid'|'schema_lineage_mismatch'|'occupation_changed'|'revocation_mismatch';
export type RuntimeQuarantineResult={ok:true}|{ok:false;reason:RuntimeQuarantineFailure};
function canonical(value:unknown):string {
 if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
 if(typeof value==='number'&&Number.isSafeInteger(value))return String(value);
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype)return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}';
 throw Error('quarantine_noncanonical_value');
}
/** Integrity/audit digest, not a signature or authority token. */
export function quarantineDigest(value:unknown):string{return createHash('sha256').update('voxloom.runtime-quarantine.v1\n'+canonical(value)).digest('hex');}
export function quarantineRowHash(kind:'claim'|'slot'|'request',value:unknown):string{return quarantineDigest({kind,value});}
const no=(reason:RuntimeQuarantineFailure):RuntimeQuarantineResult=>({ok:false,reason});
const same=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
function coherent(entries:RuntimeQuarantineEntry[]):boolean {
 const tickets=new Set<string>(),requests=new Set<string>();
 for(const e of entries){
  if(tickets.has(e.claim.ticket)||requests.has(e.claim.requestId))return false;
  tickets.add(e.claim.ticket);requests.add(e.claim.requestId);
  if(e.claim.phase!==e.slot.phase||e.claim.phase==='bound'&&[e.claim.processRef,e.claim.connectionRef,e.request.runtimeJsonHash,e.request.runId].some(ref=>ref===null))return false;
  if(e.claim.requestId!==e.slot.requestId||e.claim.requestId!==e.request.requestId||e.claim.userId!==e.slot.userId||e.claim.userId!==e.request.userId||e.claim.generation!==e.slot.generation)return false;
  if(e.claimHash!==quarantineRowHash('claim',e.claim)||e.slotHash!==quarantineRowHash('slot',e.slot)||e.requestHash!==quarantineRowHash('request',e.request))return false;
 }
 return true;
}
function sameEntries(a:RuntimeQuarantineEntry[],b:RuntimeQuarantineEntry[]):boolean {
 if(a.length!==b.length)return false;
 const lookup=new Map(b.map(e=>[e.claim.ticket,e]));
 return a.every(e=>same(e,lookup.get(e.claim.ticket)??null));
}
function scheduleKey(row:QuarantineScheduleEvidence):string{return `${row.run.schedule_id}:${row.run.scheduled_for}`;}
/** Raw route/source payloads remain immutable; these checks never infer a new recipient. */
export function scheduleEvidenceMatches(e:Pick<z.infer<typeof effects>,'scheduleDeliveries'|'scheduleNoAdmissions'>,entries:RuntimeQuarantineEntry[],retired=false):boolean {
 const requests=new Map(entries.map(entry=>[entry.request.requestId,entry])),users=new Set(entries.map(entry=>entry.claim.userId)),seen=new Set<string>();
 for(const [kind,items] of [['delivery',e.scheduleDeliveries??[]],['skip',e.scheduleNoAdmissions??[]]] as const)for(const item of items){
  const {run,schedule}=item,key=scheduleKey(item);if(seen.has(key)||run.schedule_id!==schedule.scheduleId||!users.has(schedule.userId)||item.rowHash!==quarantineDigest(run))return false;seen.add(key);
  let destination:any,currentDestination:any,source:any,agent:any,execution:any;
  try{destination=scheduleDestinationSchema.parse(JSON.parse(run.destination_json));currentDestination=scheduleDestinationSchema.parse(JSON.parse(schedule.destinationJson));}catch{return false;}
  if(destination.kind!=='conversation'||destination.ownerAccountId!==schedule.userId||destination.agentId!==schedule.agentId||destination.consent.requestId!==schedule.createdFromRequestId||!same(destination,currentDestination))return false;
  if(kind==='skip'){
   if(item.request!==undefined||run.outcome!=='skipped'||run.reason!=='agent_unavailable'||run.request_id!==null||run.send_key!==null||run.execution_source_json!==null||run.delivery_outcome!=='pending')return false;
   continue;
  }
  const entry=run.request_id===null?undefined:requests.get(run.request_id);
  if(!entry||!item.request||item.request.requestId!==run.request_id||item.request.immutableHash!==entry.request.immutableHash||schedule.userId!==entry.claim.userId||run.outcome!=='created'||destination.conversationKind!=='direct'||run.delivery_outcome!==(retired?QUARANTINED_SCHEDULE_DELIVERY:'pending')||retired&&entry.request.revokedAt===null)return false;
  try{source=JSON.parse(item.request.sourceJson);agent=JSON.parse(item.request.agentJson);}catch{return false;}
  if(!source||source.provider!=='routine'||source.connectionScope!==destination.connectionScope||source.conversationId!==destination.conversationId||source.messageId!==`schedule:${run.schedule_id}:${run.scheduled_for}`||!same(source.schedule,{scheduleId:run.schedule_id,scheduledFor:run.scheduled_for,userId:schedule.userId})||source.installation?.installationId!==destination.installationId||source.installation?.hostAccountId!==destination.hostAccountId||source.installation?.conversationKind!==destination.conversationKind||agent?.ownerAccountId!==schedule.ownerAccountId||agent?.agentId!==schedule.agentId||!Number.isSafeInteger(agent?.revision)||agent.revision<1)return false;
  if(Object.keys(source).some(key=>!['provider','connectionScope','conversationId','messageId','schedule','correlationId','installation','ingressContext'].includes(key))||Object.keys(agent).sort().join()!==['agentId','ownerAccountId','revision'].join())return false;
  if(run.execution_source_json!==null){
   try{execution=scheduleExecutionSourceSchema.parse(JSON.parse(run.execution_source_json));}catch{return false;}
   if(execution.kind!=='conversation'||['installationId','connectionId','connectionScope','hostAccountId','conversationId','conversationKind','agentId','ownerAccountId'].some(key=>execution[key]!==destination[key])||!same(execution.recipient,destination.recipient))return false;
  }
 }
 return true;
}
/** Only the single approved delivery-outcome delta may normalize across a receipt. */
function normalizedScheduleEffects(e:z.infer<typeof effects>):z.infer<typeof effects> {
 if(!e.scheduleDeliveries?.length)return e;
 const retired=e.scheduleDeliveries.filter(item=>item.run.delivery_outcome===QUARANTINED_SCHEDULE_DELIVERY).length;
 return {...e,pendingEffects:e.pendingEffects+retired,scheduleDeliveries:e.scheduleDeliveries.map(item=>{const run={...item.run,delivery_outcome:'pending' as const};return {...item,run,rowHash:quarantineDigest(run)};})};
}
function closed(e:z.infer<typeof effects>):boolean{return e.complete&&e.unreleasedProviderClaims===0&&e.unclosedIntents===0&&e.activeTasks===(e.quarantinedActive?.length??0)&&e.sendingDrafts===0&&e.pendingEffects===(e.scheduleDeliveries??[]).filter(item=>item.run.delivery_outcome==='pending').length&&e.streamOwners===0&&e.liveSubscriptions===0;}
function activeMatches(e:z.infer<typeof effects>,entries:RuntimeQuarantineEntry[]):boolean {
 const requests=new Map(entries.map(x=>[x.claim.requestId,x.claim])),seen=new Set<string>();
 return (e.quarantinedActive??[]).every(a=>{const claim=requests.get(a.taskId);if(!claim||seen.has(a.taskId))return false;let identity:unknown;try{identity=JSON.parse(a.identityJson);}catch{return false;}if(!identity||typeof identity!=='object'||(identity as Record<string,unknown>).ownerAccountId!==claim.userId)return false;seen.add(a.taskId);return a.rowHash===quarantineDigest({kind:'twin_active',row:{identity_json:a.identityJson,conversation_id:a.conversationId,message_id:a.messageId,sender_id:a.senderId,task_id:a.taskId}});});
}
function validPlanProjection(p:RuntimeQuarantinePlan):boolean {
 return [26,35,36].includes(p.database.schema.version)&&(p.database.schema.version===26||(!(p.effects.scheduleDeliveries?.length)&&!(p.effects.scheduleNoAdmissions?.length)))&&p.entries.every(e=>p.database.schema.version===26||e.claim.phase==='cleanup_pending')&&p.expiresAt>p.createdAt&&p.expiresAt-p.createdAt<=300_000&&p.targetSchema.version>p.database.schema.version
  && (p.database.uuid===null?p.proposedUuid!==null:p.proposedUuid===null)
  && p.entries.length>=1&&p.entries.length<=500 && (p.database.schema.version!==35||p.entries.length!==3 || ((p.effects.quarantinedActive?.length??0)===0 && p.entries.every(e=>e.claim.processRef===null&&e.claim.connectionRef===null&&e.request.runtimeJsonHash===null&&e.request.runId===null&&e.request.revokedAt===null)))
  && p.database.canonicalPath.startsWith('/') && coherent(p.entries)&&p.entries.every(e=>e.request.revokedAt===null||e.request.revokedAt<=p.createdAt)
  &&closed(p.effects)&&activeMatches(p.effects,p.entries)&&scheduleEvidenceMatches(p.effects,p.entries);
}
function validPlan(p:RuntimeQuarantinePlan):boolean {return p.targetSchema.version===38&&validPlanProjection(p);}
function sameFile(a:z.infer<typeof database>,b:z.infer<typeof database>):boolean {
 return a.canonicalPath===b.canonicalPath&&a.device===b.device&&a.inode===b.inode&&a.ownerUid===b.ownerUid;
}
/** Compares supplied facts only. Success is not a permit, OS assertion or write authority. */
export function validatePlan(input:unknown,current:unknown,now:number):RuntimeQuarantineResult {
 const p=plan.safeParse(input),f=facts.safeParse(current);
 if(!p.success||!f.success)return no('schema_invalid');
 const v=p.data,c=f.data;
 if(!validPlan(v)||!coherent(c.openClaims))return no('projection_invalid');
 if(!Number.isSafeInteger(now)||now<v.createdAt||now>=v.expiresAt||c.session.observedAt<v.createdAt||c.session.observedAt>now||now-c.session.observedAt>30_000)return no('time_invalid');
 if(!same(v.database,c.database))return no('database_mismatch');
 if(v.bootId!==c.session.bootId||v.operatorUid!==c.session.operatorUid||v.migrationDigest!==c.session.migrationDigest||!same(v.targetSchema,c.session.targetSchema))return no('session_mismatch');
 if(c.consumedNonces.includes(v.nonce))return no('nonce_consumed');
 if(!sameEntries(v.entries,c.openClaims))return no('members_mismatch');
 if(!closed(c.effects)||!activeMatches(c.effects,c.openClaims)||!scheduleEvidenceMatches(c.effects,c.openClaims)||!same(v.effects,c.effects))return no('effects_mismatch');
 return {ok:true};
}
/** Permanent receipt: intentionally does not treat its old boot/expiry/nonce as a fresh permit. */
export function validateReceipt(input:unknown,current:unknown):RuntimeQuarantineResult {
 const r=receipt.safeParse(input),f=facts.safeParse(current);
 if(!r.success||!f.success)return no('schema_invalid');
 const v=r.data,c=f.data,p=v.plan;
 if(!validPlan(p)||!coherent(v.postEntries)||!coherent(c.openClaims))return no('projection_invalid');
 if(v.confirmedDigest!==quarantineDigest(p))return no('digest_mismatch');
 if(!c.consumedNonces.includes(p.nonce))return no('receipt_not_recorded');
 if(v.confirmedAt<p.createdAt||v.appliedAt<v.confirmedAt||v.appliedAt>=p.expiresAt)return no('confirmation_invalid');
 if(!sameFile(p.database,v.postDatabase)||v.postDatabase.uuid!==(p.database.uuid??p.proposedUuid)||v.postDatabase.schema.version!==p.database.schema.version)return no('post_database_invalid');
 if(!sameFile(v.postDatabase,c.database)||v.postDatabase.uuid!==c.database.uuid)return no('database_mismatch');
 if(!same(c.database.schema,v.postDatabase.schema)&&!same(c.database.schema,p.targetSchema))return no('schema_lineage_mismatch');
 if(v.postEntries.length!==p.entries.length)return no('members_mismatch');
 const before=new Map(p.entries.map(e=>[e.claim.ticket,e]));
 for(const post of v.postEntries){
  const pre=before.get(post.claim.ticket);
  if(!pre||!same(pre.claim,post.claim)||!same(pre.slot,post.slot))return no('occupation_changed');
  const expected=pre.request.revokedAt===null?{...pre.request,revision:pre.request.revision+1,revokedAt:v.appliedAt}:pre.request;
  if(!Number.isSafeInteger(expected.revision)||!same(expected,post.request))return no('revocation_mismatch');
 }
 if(!sameEntries(v.postEntries,c.openClaims))return no('members_mismatch');
 if(!closed(v.effects)||!closed(c.effects)||!activeMatches(v.effects,v.postEntries)||!activeMatches(c.effects,c.openClaims)||!scheduleEvidenceMatches(v.effects,v.postEntries,true)||!scheduleEvidenceMatches(c.effects,c.openClaims,true)||!same(normalizedScheduleEffects(p.effects),normalizedScheduleEffects(v.effects))||!same(normalizedScheduleEffects(v.effects).scheduleDeliveries??[],normalizedScheduleEffects(c.effects).scheduleDeliveries??[])||!same(v.effects.scheduleNoAdmissions??[],c.effects.scheduleNoAdmissions??[])||!same(v.effects.quarantinedActive??[],c.effects.quarantinedActive??[])||v.effects.digest!==c.effects.digest)return no('effects_mismatch');
 return {ok:true};
}
/** Audit-only parser for an already recorded target36 receipt. Its old boot,
 * expiry and migration digest never grant a current maintenance/write permit. */
export function readHistoricalQuarantineReceiptAudit(input:unknown):RuntimeQuarantineReceipt|null {
 const parsed=receipt.safeParse(input);if(!parsed.success)return null;
 const v=parsed.data,p=v.plan;
 if(p.targetSchema.version!==36||!validPlanProjection(p)||!coherent(v.postEntries)||v.confirmedDigest!==quarantineDigest(p))return null;
 if(v.confirmedAt<p.createdAt||v.appliedAt<v.confirmedAt||v.appliedAt>=p.expiresAt)return null;
 if(!sameFile(p.database,v.postDatabase)||v.postDatabase.uuid!==(p.database.uuid??p.proposedUuid)||v.postDatabase.schema.version!==p.database.schema.version||v.postEntries.length!==p.entries.length)return null;
 const before=new Map(p.entries.map(entry=>[entry.claim.ticket,entry]));
 for(const post of v.postEntries){
  const pre=before.get(post.claim.ticket);if(!pre||!same(pre.claim,post.claim)||!same(pre.slot,post.slot))return null;
  const expected=pre.request.revokedAt===null?{...pre.request,revision:pre.request.revision+1,revokedAt:v.appliedAt}:pre.request;
  if(!Number.isSafeInteger(expected.revision)||!same(expected,post.request))return null;
 }
 if(!closed(v.effects)||!activeMatches(v.effects,v.postEntries)||!scheduleEvidenceMatches(v.effects,v.postEntries,true)||!same(normalizedScheduleEffects(p.effects),normalizedScheduleEffects(v.effects)))return null;
 return v;
}
export const validateQuarantinePlan=validatePlan;
export const validateQuarantinedClaim=validateReceipt;
