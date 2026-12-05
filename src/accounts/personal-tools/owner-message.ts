import { dwsSlotForTaskSource } from './twin-source-dws.ts';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { PluginCommandHost } from '../../plugins/command-host.ts';
import { PluginRegistry } from '../../plugins/registry.ts';
import type { PersonalControlStore, PersonalRunScope } from './control-store.ts';
import { ownerMessageArgsSchema, SelfExecutionError } from './self-protocol.ts';

export type Receipt = {status:'accepted'|'unknown'|'failed';reason?:string};
const unknown:Receipt={status:'unknown',reason:'delivery_unconfirmed'};
/** Private durable no-retry latch. Body, recipient and credentials never enter this database. */
export class OwnerMessageLedger {
 readonly #db:Database;
 constructor(path:string) {
  for(const suffix of ['', '-journal','-wal','-shm']) {let s;try{s=lstatSync(path+suffix);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}if(!s.isFile() || s.isSymbolicLink() || s.nlink!==1 || s.uid!==process.getuid?.() || (s.mode&0o077)!==0)throw Error('owner_ledger_invalid');}
  if(!existsSync(path)){const fd=openSync(path,'wx',0o600);closeSync(fd);}
  this.#db=new Database(path);chmodSync(path,0o600);
  this.#db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS messages(owner TEXT NOT NULL,task TEXT NOT NULL,key TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(owner,task,key))');
 }
 reserve(owner:string,task:string,key:string,digest:string):Receipt|null {
  return this.#db.transaction(()=>{
   const row=this.#db.query<{digest:string;result:string},[string,string,string]>('SELECT digest,result FROM messages WHERE owner=? AND task=? AND key=?').get(owner,task,key);
   if(row){if(row.digest!==digest)throw new SelfExecutionError('self_channel_conflict');return JSON.parse(row.result);}
   this.#db.query('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(owner,task,key,digest,JSON.stringify(unknown),Date.now());return null;
  }).immediate();
 }
 read(owner:string,task:string,key:string):Receipt|null {
  const row=this.#db.query<{result:string},[string,string,string]>('SELECT result FROM messages WHERE owner=? AND task=? AND key=?').get(owner,task,key);
  if(!row)return null;
  try {const value=JSON.parse(row.result) as Receipt;return value&&['accepted','unknown','failed'].includes(value.status)?value:null;} catch {return null;}
 }
 complete(owner:string,task:string,key:string,result:Receipt){this.#db.query('UPDATE messages SET result=? WHERE owner=? AND task=? AND key=?').run(JSON.stringify(result),owner,task,key);}
 close(){this.#db.close();}
}

/** Trusted host composition only. No arbitrary recipient, identity or CLI operation crosses this interface. */
export class OwnerMessageHost {
 readonly #host:PluginCommandHost;
 readonly #ledger:OwnerMessageLedger;
 constructor(readonly store:PersonalControlStore){this.#host=new PluginCommandHost(store);this.#ledger=new OwnerMessageLedger(join(store.plugins().platformRoot,'control','owner-messages.sqlite'));}
 available(userId:string,requestId?:string):boolean {try {const slot=dwsSlotForTaskSource(this.store,userId,requestId===undefined?undefined:this.store.readRequest(userId,requestId).source);const account=this.store.accounts(userId).find(a=>a.provider===slot);return this.store.installations().get(userId,'dws').installed && account?.state==='connected' && !!account.identity && !this.store.nativeDwsProfile(userId,slot,account.generation) && !!new PluginRegistry(this.store.plugins()).capture('dws')?.commandsReady;}catch{return false;}}
 async send(input:{userId:string;requestId:string;scope:PersonalRunScope;args:Record<string,unknown>;signal:AbortSignal;deadlineAt:number|null;authorize:()=>boolean}):Promise<Receipt> {
  const parsed=ownerMessageArgsSchema.safeParse(input.args);if(!parsed.success)throw new SelfExecutionError('self_invalid_input');
  const {userId,requestId,signal}=input;
  if(signal.aborted)throw new SelfExecutionError('self_cancelled');
  if(!input.authorize())throw new SelfExecutionError('self_unavailable');
  try {
   const bound=this.store.assertRuntimeConnection(input.scope.runtimeClaim,input.scope.connection);
   if(bound.userId!==userId || bound.requestId!==requestId)throw Error("owner_message_scope_mismatch");
  } catch {throw new SelfExecutionError('self_unavailable');}
  const request=this.store.readRequest(userId,requestId);
  if(request.agent.ownerAccountId!==userId || ['agent','a2a'].includes(request.source.provider))throw new SelfExecutionError('self_not_owner');
  let slot:string;try{slot=dwsSlotForTaskSource(this.store,userId,request.source);}catch{throw new SelfExecutionError('self_unavailable');}
  const account=this.store.accounts(userId).find(a=>a.provider===slot);
  if(account?.state!=='connected' || !account.identity?.organizationId)throw new SelfExecutionError('self_unavailable');
  const digest=createHash('sha256').update(JSON.stringify([account.generation,account.identity,parsed.data.text])).digest('hex');
  const old=this.#ledger.reserve(userId,requestId,parsed.data.idempotency_key,digest);if(old)return old;
  let claim:ReturnType<PersonalControlStore['claimOwnerMessage']>|undefined, armed=false;
  let result:Receipt={status:'failed',reason:'owner_message_unavailable'};
  try {
   if (this.store.nativeDwsProfile(userId,slot,account.generation)) {
     this.#ledger.complete(userId,requestId,parsed.data.idempotency_key,result={status:'failed',reason:'twin_native_owner_notify_unavailable'});
     return result;
   }
   const key=createHash('sha256').update(JSON.stringify([userId,requestId,parsed.data.idempotency_key])).digest('hex');
   const argv=['chat','+messages-send','--user',account.identity.subjectId,'--text',parsed.data.text,'--idempotency-key',key,'--format=json'];
   claim=this.store.claimOwnerMessage(userId,account.generation,input.scope,argv,input.authorize);
   const capture=this.store.claimPluginResources(claim);if(!capture?.commandsReady)throw Error('owner_message_unavailable');
   // Read-only executable contract check on the exact captured, hash-verified dependency.
   const dependencies=new PluginRegistry(this.store.plugins()).resolveDependencies(capture.selection);
   const binary=Object.values(dependencies).find(d=>d.executable);if(!binary)throw Error('owner_message_unavailable');
   const version=execFileSync(binary.path,['version'],{encoding:'utf8',timeout:5000,maxBuffer:8192});
   const commit=/^Commit:\s*([0-9a-f]{7,40})\s*$/m.exec(version)?.[1];
   if(!/^Version:\s*v1\.0\.62\s*$/m.test(version)||!commit||!'70323e1486e64b1ca823fa2bd9c48b9b07f88519'.startsWith(commit))throw Error('owner_message_contract_unavailable');
   const launch=await this.#host.prepare({userId,pluginId:'dws',generation:account.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:'owner_message',signal,deadline:Math.min(input.deadlineAt??Infinity,Date.now()+30_000),argv});
   const outcome=await this.#host.runPrepared(launch,()=>{const intent=this.store.armOwnerMessage(claim!,account.generation);armed=true;return intent;});
   result=unknown;
   if(outcome.cleanup==='confirmed'&&outcome.authority==='valid'&&!outcome.truncated&&outcome.processStatus==='completed'&&outcome.returncode===0){
    try {const data=JSON.parse(outcome.stdout);if(data?.ok===true&&data.identity==='user'&&data.tool==='send_personal_message'&&data.sendReceipt?.contractVersion==='im.message-send-receipt.v1'&&(typeof data.sendReceipt.openTaskId==='string'&&data.sendReceipt.openTaskId.length>0 || data.sendReceipt.readyForMessageActions===true))result={status:'accepted'};}catch{}
   }
  }catch {if(armed)result=unknown;}
  finally {if(claim)try{this.store.releaseClaim(claim);}catch{/* Retain unconfirmed process closure. */}}
  this.#ledger.complete(userId,requestId,parsed.data.idempotency_key,result);return result;
 }
 receipt(userId:string,requestId:string,key:string):Receipt|null {return this.#ledger.read(userId,requestId,key);}
 async shutdown(){await this.#host.shutdown();}
 close(){this.#ledger.close();}
}
