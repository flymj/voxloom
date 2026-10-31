import {createHash} from 'node:crypto';
import {z} from 'zod';
const hash=z.string().regex(/^[a-f0-9]{64}$/), id=z.string().uuid(), number=z.number().int().nonnegative().safe(), nonempty=z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/);
const schema=z.object({version:number,digest:hash}).strict();
const database=z.object({canonicalPath:nonempty,device:nonempty,inode:nonempty,ownerUid:number,uuid:id.nullable(),schema}).strict();
const claim=z.object({ticket:id,ownerNonce:id,requestId:id,userId:id,generation:number.min(1),phase:z.literal('cleanup_pending'),processRef:nonempty.nullable(),connectionRef:nonempty.nullable(),createdAt:number,closedAt:z.null()}).strict();
const slot=z.object({requestId:id,userId:id,generation:number.min(1),revision:number.min(1),phase:z.literal('cleanup_pending')}).strict();
/** immutableHash covers every real request column except revision/revoked_at. */
const request=z.object({requestId:id,userId:id,revision:number.min(1),revokedAt:number.nullable(),runtimeJsonHash:hash.nullable(),runId:nonempty.nullable(),immutableHash:hash}).strict();
const entry=z.object({claim,claimHash:hash,slot,slotHash:hash,request,requestHash:hash}).strict();
const active=z.object({identityJson:nonempty,conversationId:nonempty,messageId:nonempty,senderId:nonempty,taskId:id,rowHash:hash}).strict();
const effects=z.object({complete:z.boolean(),digest:hash,snapshotDigest:hash,unreleasedProviderClaims:number,unclosedIntents:number,activeTasks:number,quarantinedActive:z.array(active).max(100).optional(),sendingDrafts:number,pendingEffects:number,streamOwners:number,liveSubscriptions:number}).strict();
const session=z.object({bootId:nonempty,observedAt:number,operatorUid:number,migrationDigest:hash,targetSchema:schema}).strict();
const plan=z.object({version:z.literal(1),operation:z.literal('quarantine_runtime_authority'),database,proposedUuid:id.nullable(),entries:z.array(entry).min(1).max(100),effects,bootId:nonempty,operatorUid:number,migrationDigest:hash,targetSchema:schema,nonce:id,createdAt:number,expiresAt:number}).strict();
const facts=z.object({database,openClaims:z.array(entry).max(1000),effects,session,consumedNonces:z.array(id).max(10000)}).strict();
const receipt=z.object({version:z.literal(1),plan,confirmedDigest:hash,confirmedAt:number,appliedAt:number,physicalCleanup:z.literal('unknown'),authority:z.literal('revoked'),postDatabase:database,postEntries:z.array(entry).min(1).max(100),effects}).strict();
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
function closed(e:z.infer<typeof effects>):boolean{return e.complete&&e.unreleasedProviderClaims===0&&e.unclosedIntents===0&&e.activeTasks===(e.quarantinedActive?.length??0)&&e.sendingDrafts===0&&e.pendingEffects===0&&e.streamOwners===0&&e.liveSubscriptions===0;}
function activeMatches(e:z.infer<typeof effects>,entries:RuntimeQuarantineEntry[]):boolean {
 const requests=new Map(entries.map(x=>[x.claim.requestId,x.claim])),seen=new Set<string>();
 return (e.quarantinedActive??[]).every(a=>{const claim=requests.get(a.taskId);if(!claim||seen.has(a.taskId))return false;let identity:unknown;try{identity=JSON.parse(a.identityJson);}catch{return false;}if(!identity||typeof identity!=='object'||(identity as Record<string,unknown>).ownerAccountId!==claim.userId)return false;seen.add(a.taskId);return a.rowHash===quarantineDigest({kind:'twin_active',row:{identity_json:a.identityJson,conversation_id:a.conversationId,message_id:a.messageId,sender_id:a.senderId,task_id:a.taskId}});});
}
function validPlan(p:RuntimeQuarantinePlan):boolean {
 return p.expiresAt>p.createdAt&&p.expiresAt-p.createdAt<=300_000&&p.targetSchema.version>p.database.schema.version
  && (p.database.uuid===null?p.proposedUuid!==null:p.proposedUuid===null)
  && [3,4].includes(p.entries.length) && (p.entries.length!==3 || ((p.effects.quarantinedActive?.length??0)===0 && p.entries.every(e=>e.claim.processRef===null&&e.claim.connectionRef===null&&e.request.runtimeJsonHash===null&&e.request.runId===null&&e.request.revokedAt===null)))
  && p.database.canonicalPath.startsWith('/') && coherent(p.entries)&&p.entries.every(e=>e.request.revokedAt===null||e.request.revokedAt<=p.createdAt)
  &&closed(p.effects)&&activeMatches(p.effects,p.entries);
}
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
 if(!closed(c.effects)||!activeMatches(c.effects,c.openClaims)||!same(v.effects,c.effects))return no('effects_mismatch');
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
 if(!closed(v.effects)||!closed(c.effects)||!activeMatches(v.effects,v.postEntries)||!activeMatches(c.effects,c.openClaims)||!same(p.effects,v.effects)||!same(v.effects.quarantinedActive??[],c.effects.quarantinedActive??[])||v.effects.digest!==c.effects.digest)return no('effects_mismatch');
 return {ok:true};
}
export const validateQuarantinePlan=validatePlan;
export const validateQuarantinedClaim=validateReceipt;
