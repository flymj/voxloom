import type {TwinIdentity} from './model.ts';
import type {TwinMessage} from './admission.ts';
import type {TwinReceipts} from './receipts.ts';

export type TwinInstanceClaim=NonNullable<ReturnType<TwinReceipts['claimNext']>>;
export interface TwinInstanceAdmissionInput {
 twinId:string;
 claim:TwinInstanceClaim;
 agent:{agentId:string;revision:number};
 context:readonly TwinMessage[];
}
export interface TwinInstanceAdmissionPort {
 /** The host creates/reuses the request and marks its active lock in one
  * transaction, rechecking this original claim and its expiry. No runtime
  * effect may start before that commit. The consumer must not mark it again. */
 admit(input:TwinInstanceAdmissionInput):Promise<{taskId:string}>;
}
export type TwinInstanceQueuePort=Pick<TwinReceipts,'claimNext'|'context'|'releaseClaim'|'complete'> & Partial<Pick<TwinReceipts,'claimBatch'>>;
export interface TwinInstanceAcceptedTask {
 twinId:string;conversationId:string;messageId:string;senderId:string;taskId:string;
}
/** Instance-local admission orchestration. Durable queue/active locks and all
 * execution authority remain in the store and host transaction. It neither
 * interprets migrated legacy queues nor sends messages. */
export class TwinInstanceTriggerConsumer {
 private stopping=false;
 private readonly inFlight=new Set<Promise<unknown>>();
 private readonly identity:TwinIdentity;
 constructor(private readonly owner:string,private readonly twinId:string,identity:TwinIdentity,private readonly queue:TwinInstanceQueuePort,private readonly admission:TwinInstanceAdmissionPort,private readonly clock:()=>number=Date.now,private readonly options:{batch?:boolean}={}){
  if(identity.ownerAccountId!==owner)throw Error('twin_consumer_identity_mismatch');
  this.identity=Object.freeze({...identity});
 }
 private run<T>(work:()=>T|Promise<T>):Promise<T>{
  if(this.stopping)throw Error('twin_consumer_stopped');
  // Register before entering host callbacks, including a callback that drains.
  const pending=Promise.resolve().then(work);this.inFlight.add(pending);
  void pending.then(()=>this.inFlight.delete(pending),()=>this.inFlight.delete(pending));
  return pending;
 }
 async consumeNext():Promise<TwinInstanceAcceptedTask|null>{
  return this.run(async()=>{
   if(this.options.batch && !this.queue.claimBatch)throw Error('twin_batch_queue_unavailable');
   const claim=this.options.batch?this.queue.claimBatch!(this.owner,this.twinId,this.clock()):this.queue.claimNext(this.owner,this.twinId,this.clock());
   if(!claim)return null;
   try{
    const context=this.queue.context(this.owner,this.twinId,this.identity,claim.record.conversationId);
    const result=await this.admission.admit({twinId:this.twinId,claim,agent:{agentId:claim.agentId,revision:claim.agentRevision},context});
    if(!result||typeof result.taskId!=='string'||!result.taskId)throw Error('twin_admission_result_invalid');
    return {twinId:this.twinId,conversationId:claim.record.conversationId,messageId:claim.record.messageId,senderId:claim.record.senderId,taskId:result.taskId};
   }catch(error){
    // One exact-token release only. A committed request retains its active lock;
    // uncertainty and a failed release never justify a new task or lease reset.
    try{this.queue.releaseClaim(this.owner,this.twinId,claim.token);}catch{}
    throw error;
   }
  });
 }
 /** The result owner persists its terminal fact before acknowledging completion.
  * The store checks that fact and the exact instance/task lock atomically. */
 async complete(taskId:string):Promise<void>{return this.run(()=>this.queue.complete(this.owner,this.twinId,taskId));}
 /** Synchronous admission fence, then join every previously accepted operation. */
 async drain():Promise<void>{this.stopping=true;await Promise.allSettled([...this.inFlight]);}
}
