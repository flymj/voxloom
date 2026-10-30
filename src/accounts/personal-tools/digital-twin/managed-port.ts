import { TwinSendBusyError, type PersonalControlStore } from "../control-store.ts";
import { DwsEventDecoder, matchesDwsEventSlot, parseDwsGroupSearch, parseDwsSubscriptionError, type TwinDwsPort, type TwinTransportRecord, type TwinSendReceipt, type TwinSendInput } from "./dws-port.ts";
import type { TwinIdentity } from "./model.ts";
import type { createManagedDwsContractHost, TwinProbeFailure } from "./managed-contract.ts";
import { TwinListener } from "./listener.ts";
import type { PluginResourceSelection } from "../../../plugins/model.ts";

export interface TwinSendPermitSource {
  /** Atomically acquire the one-shot durable Task 4 sending permit for these exact fields. */
  acquire(request:{identity:TwinIdentity;input:TwinSendInput}):{isCurrent():boolean}|null;
}
/** The pin probe or the claimed command set failed; callers translate this into a distinct HTTP code. */
export class TwinContractFailure extends Error {
  constructor(readonly failure: TwinProbeFailure) { super("twin_contract_unavailable"); this.name = "TwinContractFailure"; }
}
/** The exact probe cause, when the failure came from the managed contract probe. */
export function twinContractFailure(error:unknown):TwinProbeFailure|null {
  return error instanceof TwinContractFailure ? error.failure : null;
}
export function isTwinContractUnavailable(error:unknown):boolean {
  if (error instanceof TwinContractFailure) return true;
  return typeof error === "object" && error !== null && Object.getPrototypeOf(error) === Error.prototype && (error as Error).message === "twin_contract_unavailable";
}
/** Host-private adapter for the captured DWS account. */
export class ManagedTwinDwsPort implements TwinDwsPort {
  constructor(private readonly store:PersonalControlStore, private readonly managed:ReturnType<typeof createManagedDwsContractHost>,
    private readonly sendPermits?:TwinSendPermitSource, private readonly assertSelfSelection?:(identity:TwinIdentity,selection:PluginResourceSelection)=>boolean,
    private readonly options:{windowMs?:number}={}) {
    if(options.windowMs!==undefined && (!Number.isSafeInteger(options.windowMs) || options.windowMs<250 || options.windowMs>15*60_000)) throw Error("twin_window_invalid");
  }
  async searchGroups(identity:TwinIdentity,query:string,signal:AbortSignal) {
    const outcome=await this.managed.probeDetailed(identity,signal);
    if(!outcome.ok) throw new TwinContractFailure(outcome.failure);
    const account=this.store.currentBinding(identity.ownerAccountId,"dws",identity.generation);
    if(!account.identity || account.identity.organizationId!==identity.organizationId || account.identity.subjectId!==identity.subjectId) throw Error("twin_identity_invalid");
    const claim=this.store.claimTwinSearch(identity.ownerAccountId,identity.generation,query);
    try {
      const capture=this.store.claimPluginResources(claim); if(!capture?.commandsReady) throw Error("twin_contract_unavailable");
      const argv=["chat","+chat-search","--query",query,"--page-all","--page-limit","10","-f","json"];
      const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_search",signal,deadline:Date.now()+30_000,argv});
      const result=await this.managed.host.runPrepared(launch,()=>this.store.armTwinSearch(claim,identity.generation),undefined,1_048_576);
      if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || result.returncode===null || !["completed","failed"].includes(result.processStatus)) throw Error("twin_search_unavailable");
      return parseDwsGroupSearch(result.stdout,result.returncode);
    } finally {try {this.store.releaseClaim(claim);} catch {/* Uncertain closure remains occupied. */}}
  }
  async *listen(identity:TwinIdentity,groupIds:string[],signal:AbortSignal):AsyncIterable<TwinTransportRecord> {
    if(!await this.managed.probe(identity,signal)) {yield {type:"error",reason:"twin_contract_unavailable",retryable:false};return;}
    const account=this.store.currentBinding(identity.ownerAccountId,"dws",identity.generation);
    if(!account.identity || account.identity.organizationId!==identity.organizationId || account.identity.subjectId!==identity.subjectId) throw Error("twin_identity_invalid");
    const principal=account.identity, pair=this.store.claimTwinStream(identity.ownerAccountId,identity.generation);
    const expected=pair.groups.map(g=>g.conversationId).sort();
    if(groupIds.length!==expected.length || new Set(groupIds).size!==groupIds.length || JSON.stringify([...groupIds].sort())!==JSON.stringify(expected)) {
      this.store.releaseTwinStream(pair); throw Error("twin_selection_changed");
    }
    const local=new AbortController(), combined=AbortSignal.any([signal,local.signal]);
    const slots=[...pair.groups.map(g=>({claim:g.claim,group:g.conversationId as string|null,key:"user_im_message_receive_group",argv:["event","consume","user_im_message_receive_group","--group",g.conversationId,"--flatten"],id:undefined as string|undefined,ready:false,closed:false})),
      {claim:pair.mention,group:null as string|null,key:"user_im_message_receive_at",argv:["event","consume","user_im_message_receive_at","--flatten"],id:undefined as string|undefined,ready:false,closed:false}];
    type Item={slot:typeof slots[number];record:TwinTransportRecord}|{done:true};
    const queue:Item[]=[]; let wake:(()=>void)|undefined, saturated=false, completed=0, announced=false, windowElapsed=false;
    let failure:Extract<TwinTransportRecord,{type:"error"}>|undefined;
    const notify=()=>{const next=wake;wake=undefined;next?.();};
    const push=(item:Item)=>{if(queue.length>=256){saturated=true;local.abort();notify();return;} queue.push(item);notify();};
    const tasks=slots.map(async slot=>{
      try {
        const capture=this.store.claimPluginResources(slot.claim); if(!capture?.commandsReady) throw Error("twin_contract_unavailable");
        if(this.assertSelfSelection && !this.assertSelfSelection(identity,capture.selection)) throw Error("self_identity_unverified");
        const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim:slot.claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:"twin_stream",signal:combined,deadline:Date.now()+(this.options.windowMs??15*60_000),argv:slot.argv});
        const decoder=new DwsEventDecoder();
        const outcome=await this.managed.host.runPrepared(launch,()=>this.store.armTwinStream(slot.claim,identity.generation),(stream,chunk)=>{
          for(const record of stream==="stdout"?decoder.stdout(chunk):decoder.stderr(chunk)) push({slot,record});
        },1_048_576);
        if(outcome.publicError==="STREAM_OUTPUT_SATURATED") saturated=true;
        if(!combined.aborted && outcome.processStatus==="timeout") windowElapsed=true;
        else if(!combined.aborted && !saturated && (outcome.processStatus!=="completed" || outcome.returncode!==0))
          failure??=parseDwsSubscriptionError(outcome.stderr,Date.now())??{type:"error",reason:"stream_error_unrecognized",retryable:false};
      } catch {if(!combined.aborted)failure??={type:"error",reason:"stream_error_unrecognized",retryable:false};}
      finally {slot.closed=true;completed++;push({done:true});local.abort();notify();}
    });
    try {
      while(completed<slots.length || queue.length) {
        if(!queue.length) {await new Promise<void>(resolve=>{wake=resolve; if(queue.length || completed===slots.length || saturated) notify();}); if(!queue.length && saturated) break; continue;}
        const item=queue.shift()!;
        if("done" in item) continue;
        const {slot,record}=item;
        if(record.type==="ready") {
          if(record.eventKey!==slot.key || !record.subscriptionId || slot.id) {local.abort();continue;}
          try {this.store.recordTwinSubscription(slot.claim,record.subscriptionId);slot.id=record.subscriptionId;slot.ready=true;} catch {local.abort();continue;}
          if(!announced && slots.every(s=>s.ready && !s.closed)) {announced=true;yield {type:"ready"};}
        } else if(record.type!=="error" && matchesDwsEventSlot(record,slot.group,expected)) yield record;
      }
      if(!signal.aborted) yield saturated?{type:"error",reason:"coverage_uncertain_output_saturated"}:failure??{type:"error",reason:windowElapsed?"coverage_uncertain_window_elapsed":"coverage_uncertain_stream_closed"};
    } finally {
      local.abort(); await Promise.allSettled(tasks);
      // Drain ready markers that arrived while the consumer was closing; otherwise
      // a fast exit could make an owned subscription impossible to stop.
      for(const item of queue) if(!("done" in item) && item.record.type==="ready" && item.record.eventKey===item.slot.key && item.record.subscriptionId && !item.slot.id) {
        try {this.store.recordTwinSubscription(item.slot.claim,item.record.subscriptionId);item.slot.id=item.record.subscriptionId;} catch { /* Fail closed below. */ }
      }
      for(const slot of slots) if(slot.id) {
        try {
          const capture=this.store.claimPluginResources(slot.claim); if(!capture) continue;
          const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim:slot.claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:"twin_stop",signal:new AbortController().signal,deadline:Date.now()+5000,argv:["event","stop",slot.id]});
          await this.managed.host.runPrepared(launch,()=>this.store.armTwinStop(slot.claim,identity.generation));
        } catch { /* Unverified cleanup retains ownership. */ }
      }
      try {this.store.releaseTwinStream(pair);} catch { throw Error("cleanup_pending"); }
    }
  }
  async send(identity:TwinIdentity,input:TwinSendInput,signal:AbortSignal):Promise<TwinSendReceipt> {
    const frozen=Object.freeze({identity:Object.freeze({...identity}),input:Object.freeze({...input})});
    let permit:ReturnType<TwinSendPermitSource["acquire"]>;
    try {permit=this.sendPermits?.acquire(frozen)??null;}catch {permit=null;}
    const authorized=()=>{try{return permit?.isCurrent()===true;}catch{return false;}};
    if(!authorized()) return {status:"failed",reason:"twin_send_not_authorized"};
    try {
      if(!await this.managed.probe(frozen.identity,signal,{reportBusy:true})) return {status:"failed",reason:"twin_contract_unavailable"};
    } catch(error) {
      if(error instanceof TwinSendBusyError) return {status:"not_started_busy"};
      return {status:"failed",reason:error instanceof Error && error.message==="cleanup_pending" ? "cleanup_pending" : "twin_contract_unavailable"};
    }
    let claim:ReturnType<PersonalControlStore["claimProvider"]>|undefined, armed=false;
    try {
      const account=this.store.currentBinding(frozen.identity.ownerAccountId,"dws",frozen.identity.generation);
      if(!account.identity || account.identity.organizationId!==frozen.identity.organizationId || account.identity.subjectId!==frozen.identity.subjectId) return {status:"failed",reason:"twin_identity_invalid"};
      try {claim=this.store.claimTwinSend(frozen.identity.ownerAccountId,frozen.identity.generation,frozen.input,authorized);}
      catch(error) {if(error instanceof TwinSendBusyError) return {status:"not_started_busy"};throw error;}
      const capture=this.store.claimPluginResources(claim); if(!capture?.commandsReady) return {status:"failed",reason:"twin_contract_unavailable"};
      const argv=["chat","+messages-reply","--group",frozen.input.conversationId,"--message-id",frozen.input.replyToMessageId,"--content",frozen.input.text,"--idempotency-key",frozen.input.idempotencyKey];
      const launch=await this.managed.host.prepare({userId:frozen.identity.ownerAccountId,pluginId:"dws",generation:frozen.identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_send",signal,deadline:Date.now()+30_000,argv});
      const result=await this.managed.host.runPrepared(launch,()=>{const intent=this.store.armTwinSend(claim!,frozen.identity.generation);armed=true;return intent;},undefined,1_048_576);
      if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || result.processStatus!=="completed" || result.returncode!==0) return {status:"unknown",reason:"delivery_unconfirmed"};
      try {
        const receipt=JSON.parse(result.stdout);
        if(receipt?.contractVersion!=="im.message-reply.v1" || receipt?.conversationId!==frozen.input.conversationId || receipt?.referencedMessage?.messageId!==frozen.input.replyToMessageId || receipt?.referencedMessage?.senderOpenDingTalkId!==frozen.input.expectedSenderId || receipt?.idempotencyKey!==frozen.input.idempotencyKey || receipt?.dryRun===true) return {status:"unknown",reason:"delivery_unconfirmed"};
        if(receipt.deliveryStatusKnown===true && receipt.deliveryStatus==="accepted") {
          if(receipt.messageId===undefined) return {status:"accepted"};
          if(typeof receipt.messageId==="string" && receipt.messageId.length>0 && receipt.messageId.length<=512) return {status:"accepted",messageId:receipt.messageId};
          return {status:"unknown",reason:"delivery_unconfirmed"};
        }
        // The pinned shortcut projects an unconstrained lower-layer status; it
        // does not define which values prove delivery or rejection.
      } catch { /* A malformed response does not establish the delivery outcome. */ }
      return {status:"unknown",reason:"delivery_unconfirmed"};
    } catch {return armed?{status:"unknown",reason:"delivery_unconfirmed"}:{status:"failed",reason:"twin_send_not_authorized"};}
    finally {if(claim)try {this.store.releaseClaim(claim);} catch {/* Uncertain closure remains occupied. */}}
  }
}

/** Composition root supplies its durable send-ledger lookup; HTTP inputs cannot provide it. */
export function createManagedTwinListener(store:PersonalControlStore,managed:ReturnType<typeof createManagedDwsContractHost>,owner:string,
  isKnownSent:(identity:TwinIdentity,conversationId:string,messageId:string)=>Promise<boolean>,options:{windowMs?:number; agents?: { list(owner: string): Array<{ownerAccountId: string; agentId: string; revision: number}> }; observeOwnerReply?:(identity:TwinIdentity,conversationId:string,triggerMessageId:string,messageId:string)=>void}={}):TwinListener {
  let self:string|null=null;
  const port=new ManagedTwinDwsPort(store,managed,undefined,(identity,selection)=>self!==null && managed.selfMatchesSelection(identity,selection,self),options);
  return new TwinListener(store.digitalTwins(),port,owner,{verifiedSelf:async(identity,signal)=>(self=await managed.resolveSelf(identity,signal)),isKnownSent,
    agentRevision: (id, agentId) => options.agents?.list(id).find(agent => agent.ownerAccountId === id && agent.agentId === agentId)?.revision ?? null,
    ...(options.observeOwnerReply ? {observeOwnerReply:options.observeOwnerReply} : {}) });
}
