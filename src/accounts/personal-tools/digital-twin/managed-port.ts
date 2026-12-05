import { fail } from "../control-validation.ts";
import { classifyDwsSearchFailure } from "./group-search-failure.ts";
import {twinReplyArgv} from "./reply-dialect.ts";
import { dwsSlotForIdentity } from "../dws-connections.ts";
import {groupSearchArgv,readGroupSearchPages} from "./group-search-page.ts";
import {historyArgv,parseTwinHistory,acceptsHistorySchema} from './history-parser.ts';
import type {TwinCatchupWindow} from './catchup-store.ts';
import { log } from "../../../observability/logger.ts";
import { TwinSendBusyError, type PersonalControlStore } from "../control-store.ts";
import { DwsEventDecoder, matchesDwsEventSlot, parseDwsGroupSearch, classifyDwsStreamFailure, type TwinDwsPort, type TwinTransportRecord, type TwinSendReceipt, type TwinSendInput } from "./dws-port.ts";
import { parseTwinCardCreate, parseTwinCardUpdate, twinCardCreateArgv, twinCardUpdateArgv, type TwinCardCreateCommand, type TwinCardCreateReceipt, type TwinCardDwsPort, type TwinCardUpdateCommand, type TwinCardUpdateReceipt } from "./card-port.ts";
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
export class ManagedTwinDwsPort implements TwinDwsPort, TwinCardDwsPort {
  constructor(private readonly store:PersonalControlStore, private readonly managed:ReturnType<typeof createManagedDwsContractHost>,
    private readonly sendPermits?:TwinSendPermitSource, private readonly assertSelfSelection?:(identity:TwinIdentity,selection:PluginResourceSelection)=>boolean,
    private readonly options:{windowMs?:number}={}) {
    if(options.windowMs!==undefined && (!Number.isSafeInteger(options.windowMs) || options.windowMs<250 || options.windowMs>15*60_000)) throw Error("twin_window_invalid");
  }
  private readonly historySchemas=new Set<string>();
  async history(window:TwinCatchupWindow,signal:AbortSignal,batch?:import('./history-batch.ts').TwinHistoryBatch) {
    const instanceWindow=batch?window as import('./instance-catchup-store.ts').TwinInstanceCatchupWindow:null;
    const cursors=instanceWindow?this.store.twinInstanceCatchup():this.store.digitalTwins().selfCatchup(),identity=window.identity;
    const queryWindow=batch?{...window,from:batch.from,to:batch.to}:window;
    let stage="authority";
    try {
    cursors.assertCurrent(window);stage="probe";
    const outcome=await this.managed.probeDetailed(identity,signal);if(!outcome.ok)throw new TwinContractFailure(outcome.failure);
    cursors.assertCurrent(window);if(signal.aborted)throw Error("catchup_cancelled");stage="self";
    const self=await this.managed.resolveSelf(identity,signal);if(!self)throw Error("self_identity_unverified");
    cursors.assertCurrent(window);if(signal.aborted)throw Error("catchup_cancelled");
    const account=this.store.currentBinding(identity.ownerAccountId,dwsSlotForIdentity(this.store,identity),identity.generation);
    if(!account.identity || account.identity.organizationId!==identity.organizationId || account.identity.subjectId!==identity.subjectId)throw Error("twin_identity_invalid");
    stage="schema";
    const schemaClaim=instanceWindow?this.store.claimTwinInstanceHistory(instanceWindow,queryWindow.from,queryWindow.to,'schema'):this.store.claimTwinHistory(window,"schema");
    try {
      const capture=this.store.claimPluginResources(schemaClaim);if(!capture?.commandsReady || !this.managed.selfMatchesSelection(identity,capture.selection,self))throw Error("twin_contract_unavailable");
      const key=JSON.stringify([identity,capture.selection]);
      if(!this.historySchemas.has(key)){
       const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim:schemaClaim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_history",signal,deadline:Date.now()+5000,argv:["schema","--cli-path","chat +chat-messages","--compact"]});
       const result=await this.managed.host.runPrepared(launch,()=>this.store.armTwinHistory(schemaClaim,identity.generation),undefined,131072);
       if(result.cleanup!=="confirmed"||result.authority!=="valid"||result.processStatus!=="completed"||result.returncode!==0||result.truncated||!acceptsHistorySchema(result.stdout))throw Error("twin_contract_unavailable");
       this.historySchemas.add(key);
      }
    }finally{try{this.store.releaseClaim(schemaClaim);}catch{/* Keep uncertain closure occupied. */}}
    stage="claim";cursors.assertCurrent(window);if(signal.aborted)throw Error("catchup_cancelled");
    const claim=instanceWindow?this.store.claimTwinInstanceHistory(instanceWindow,queryWindow.from,queryWindow.to):this.store.claimTwinHistory(window);
    try {
      const capture=this.store.claimPluginResources(claim);if(!capture?.commandsReady || !this.managed.selfMatchesSelection(identity,capture.selection,self))throw Error("twin_contract_unavailable");
      stage="process";
      const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_history",signal,deadline:Date.now()+30000,argv:historyArgv(queryWindow)});
      const result=await this.managed.host.runPrepared(launch,()=>this.store.armTwinHistory(claim,identity.generation),undefined,1048576);
      if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || result.returncode===null || !["completed","failed"].includes(result.processStatus))throw Error("catchup_unavailable");
      stage="parser";cursors.assertCurrent(window);return {...parseTwinHistory(result.stdout,result.returncode,queryWindow,self),self};
    }finally{try{this.store.releaseClaim(claim);}catch{/* Uncertain process closure retains the claim. */}}
    }catch(error){
      const reason=error instanceof Error&&["dws_history_incomplete","dws_history_unsupported","self_identity_unverified","twin_contract_unavailable","catchup_cancelled"].includes(error.message)?error.message:"catchup_unavailable";
      log("warn","digital-twin","catchup_failed",{stage,reason,kind:window.kind});throw error;
    }
  }
  async historyBatch(batch:import('./history-batch.ts').TwinHistoryBatch,signal:AbortSignal) {
    const anchor=batch.members.find(w=>w.from<=batch.from&&w.to>=batch.to&&this.store.twinInstanceCatchup().current(w));
    if(!anchor || JSON.stringify(anchor.identity)!==JSON.stringify(batch.identity) || anchor.conversationId!==batch.conversationId)throw Error('catchup_unavailable');
    // history() returns only after parseTwinHistory has proved complete pagination.
    return {...await this.history(anchor,signal,batch),complete:true as const};
  }
  async searchGroups(identity:TwinIdentity,query:string,signal:AbortSignal,twinId?:string) {
    const outcome=await this.managed.probeDetailed(identity,signal,{scope:"groupSearch"});
    if(!outcome.ok) throw new TwinContractFailure(outcome.failure);
    const proof=this.managed.captureGroupSearch(identity);
    const deadline=Date.now()+30_000;
    const read=async(cursor?:string)=>{
      proof.assertCurrent();
      const account=this.store.currentBinding(identity.ownerAccountId,dwsSlotForIdentity(this.store,identity),identity.generation);
      if(!account.identity || account.identity.organizationId!==identity.organizationId || account.identity.subjectId!==identity.subjectId) throw Error("twin_identity_invalid");
      const claim=this.store.claimTwinSearch(identity.ownerAccountId,identity.generation,query,twinId,cursor);
      try {
        const capture=this.store.claimPluginResources(claim); if(!capture?.commandsReady) throw Error("twin_contract_unavailable");
        const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_search",signal,deadline,argv:groupSearchArgv(query,cursor)});
        const result=await this.managed.host.runPrepared(launch,()=>this.store.armTwinSearch(claim,identity.generation),undefined,1_048_576);
        // Uncertain cleanup/authority, cancellation and truncation never return partial rows or provider diagnostics.
        if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || signal.aborted)throw Error("twin_search_unavailable");
        proof.assertCurrent();
        if(result.processStatus==="timeout")return {stdout:"",returncode:1,failure:"twin_dws_search_network_unavailable" as const};
        if(result.returncode===null || !["completed","failed"].includes(result.processStatus))throw Error("twin_search_unavailable");
        return {stdout:result.stdout,returncode:result.returncode,failure:classifyDwsSearchFailure(result.stdout,result.stderr,result.returncode!==0)};
      } finally {try {this.store.releaseClaim(claim);} catch {throw Error("cleanup_pending");}}
    };
    try {
      if(proof.command==="search")return await readGroupSearchPages(read,signal);
      const result=await read();
      // A process that failed without the shortcut's structured partial projection did not finish the search.
      if(result.returncode!==0) {
        // A valid partial result from a later page remains usable even if stderr explains that failure.
        let partial;
        try{partial=parseDwsGroupSearch(result.stdout,result.returncode);}catch{fail(result.failure??"twin_dws_command_failed");}
        if(!partial.candidates.length && result.failure && result.failure!=="twin_dws_command_failed")fail(result.failure);
        return partial;
      }
      if(result.failure)fail(result.failure);
      return parseDwsGroupSearch(result.stdout,result.returncode);
    } catch(error) {
      if(error instanceof Error && error.message==="dws_search_unsupported")throw new TwinContractFailure("twin_probe_schema_mismatch");
      if(error instanceof Error && error.message==="twin_search_unavailable")throw new TwinContractFailure("twin_probe_execution_failed");
      throw error;
    }
  }
  async *listen(identity:TwinIdentity,groupIds:string[],signal:AbortSignal):AsyncIterable<TwinTransportRecord> {
    if(!await this.managed.probe(identity,signal)) {yield {type:"error",reason:"twin_contract_unavailable",retryable:false};return;}
    const account=this.store.currentBinding(identity.ownerAccountId,dwsSlotForIdentity(this.store,identity),identity.generation);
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
          {
          const error=classifyDwsStreamFailure(outcome);
          log("warn","digital-twin","stream_exited",{event_key:slot.key,reason:error.reason,process_status:outcome.processStatus,returncode:outcome.returncode,authority:outcome.authority,cleanup:outcome.cleanup,public_error:outcome.publicError,ready:slot.ready});
          failure??=error;
        }
      } catch {if(!combined.aborted){log("warn","digital-twin","stream_launch_failed",{event_key:slot.key,ready:slot.ready});failure??={type:"error",reason:"stream_launch_failed"};}}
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
        for(let attempt=1;attempt<=3;attempt++) {
          try {
            const capture=this.store.claimPluginResources(slot.claim); if(!capture) break;
            const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim:slot.claim,selection:capture.selection,config:{...capture.config},identity:principal,purpose:"twin_stop",signal:new AbortController().signal,deadline:Date.now()+5000,argv:["event","stop",slot.id]});
            const result=await this.managed.host.runPrepared(launch,()=>this.store.armTwinStop(slot.claim,identity.generation));
            if(result.cleanup==="confirmed")break;
          } catch { /* The store still fences an unclosed helper or revoked authority. */ }
          log("warn","digital-twin","stream_stop_retry",{event_key:slot.key,attempt});
          if(attempt<3)await new Promise<void>(resolve=>setTimeout(resolve,100*attempt));
        }
      }
      try {this.store.releaseTwinStream(pair);} catch { throw Error("cleanup_pending"); }
    }
  }
  async createCard(identity:TwinIdentity,input:TwinCardCreateCommand,signal:AbortSignal):Promise<TwinCardCreateReceipt> {
    const argv=twinCardCreateArgv(input);
    const outcome=await this.#runCard(identity,input.twinId,input.conversationId,argv,signal);
    if(!outcome.ok) return outcome.stdout.length>0 ? parseTwinCardCreate(outcome.stdout) : {status:"failed",reason:outcome.reason};
    return parseTwinCardCreate(outcome.stdout);
  }
  async updateCard(identity:TwinIdentity,input:TwinCardUpdateCommand,signal:AbortSignal):Promise<TwinCardUpdateReceipt> {
    const argv=twinCardUpdateArgv(input);
    const outcome=await this.#runCard(identity,input.twinId,input.conversationId,argv,signal);
    if(!outcome.ok) return outcome.stdout.length>0 ? parseTwinCardUpdate(outcome.stdout) : {status:"failed",reason:outcome.reason};
    return parseTwinCardUpdate(outcome.stdout);
  }
  async #runCard(identity:TwinIdentity,twinId:string,conversationId:string,argv:string[],signal:AbortSignal):Promise<{ok:true;stdout:string}|{ok:false;stdout:string;reason:string}> {
    let claim:ReturnType<PersonalControlStore["claimProvider"]>|undefined;
    let stage="binding";
    const failed=(reason:string,stdout=""):{ok:false;stdout:string;reason:string}=>{log("warn","digital-twin","card_unavailable",{stage,reason,code:"returned"});return {ok:false,stdout,reason};};
    try {
      const account=this.store.currentBinding(identity.ownerAccountId,dwsSlotForIdentity(this.store,identity),identity.generation);
      if(!account.identity || account.identity.organizationId!==identity.organizationId || account.identity.subjectId!==identity.subjectId) return failed("twin_identity_invalid");
      const group=this.store.twinInstances().listGroups(identity.ownerAccountId,twinId).find(item=>item.enabled && item.conversationId===conversationId && JSON.stringify(item.identity)===JSON.stringify(identity));
      if(!group) return failed("twin_card_group_unavailable");
      stage="probe";
      if(!await this.managed.probe(identity,signal,{reportBusy:true})) return failed("twin_contract_unavailable");
      stage="claim";
      claim=this.store.claimTwinCard(identity.ownerAccountId,identity.generation,twinId,argv);
      stage="capture";
      const capture=this.store.claimPluginResources(claim); if(!capture?.commandsReady) return failed("twin_contract_unavailable");
      stage="prepare";
      const launch=await this.managed.host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_card",signal,deadline:Date.now()+30_000,argv});
      stage="run";
      const result=await this.managed.host.runPrepared(launch,()=>this.store.armTwinSearch(claim!,identity.generation),undefined,1_048_576);
      if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || result.processStatus!=="completed") return failed("twin_card_unconfirmed",result.stdout);
      if(result.returncode!==0) return failed("twin_card_command_failed",result.stdout);
      return {ok:true,stdout:result.stdout};
    } catch (error) {
      if(error instanceof TwinSendBusyError) return {ok:false,stdout:"",reason:"twin_dws_busy"};
      // PersonalControlError keeps its machine code in `code`; its message is human text.
      const raw=error instanceof Error?((error as unknown as {code?:unknown}).code ?? error.message):"";
      const candidate=typeof raw==="string"?raw:"";
      const code=/^(?:CONFLICT|INVALID_INPUT|NOT_READY|CANCELLED|cleanup_pending|twin_card_[a-z_]+)$/.test(candidate)?candidate:"twin_card_unavailable";
      log("warn","digital-twin","card_unavailable",{stage,reason:code,code:/^[a-z0-9_]{1,64}$/i.test(candidate)?candidate:"unclassified"});
      return {ok:false,stdout:"",reason:code};
    } finally { if(claim) try{this.store.releaseClaim(claim);}catch{/* Uncertain closure remains occupied. */} }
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
      const account=this.store.currentBinding(frozen.identity.ownerAccountId,dwsSlotForIdentity(this.store,frozen.identity),frozen.identity.generation);
      if(!account.identity || account.identity.organizationId!==frozen.identity.organizationId || account.identity.subjectId!==frozen.identity.subjectId) return {status:"failed",reason:"twin_identity_invalid"};
      const dialect=this.managed.replyDialect(frozen.identity);
      if(!dialect)return {status:"failed",reason:"twin_contract_unavailable"};
      try {const draft=this.store.digitalTwins().deliveryDraft(frozen.input.idempotencyKey);claim=this.store.claimTwinSend(frozen.identity.ownerAccountId,frozen.identity.generation,frozen.input,authorized,draft?.authority.version===2?draft.authority.twinId:undefined,dialect);}
      catch(error) {if(error instanceof TwinSendBusyError) return {status:"not_started_busy"};throw error;}
      const capture=this.store.claimPluginResources(claim); if(!capture?.commandsReady) return {status:"failed",reason:"twin_contract_unavailable"};
      if(this.managed.replyDialect(frozen.identity,capture.selection)!==dialect)return {status:"failed",reason:"twin_contract_unavailable"};
      const argv=twinReplyArgv(dialect,frozen.input);
      const launch=await this.managed.host.prepare({userId:frozen.identity.ownerAccountId,pluginId:"dws",generation:frozen.identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_send",signal,deadline:Date.now()+30_000,argv});
      const result=await this.managed.host.runPrepared(launch,()=>{const intent=this.store.armTwinSend(claim!,frozen.identity.generation);armed=true;return intent;},undefined,1_048_576);
      const unconfirmed=(stage:string,details:Record<string,unknown>={})=>{
        log('warn','digital-twin','send_unconfirmed',{stage,draft_id:frozen.input.idempotencyKey,process_status:result.processStatus,returncode:result.returncode,cleanup:result.cleanup,authority:result.authority,truncated:result.truncated,public_error:result.publicError,stdout_bytes:Buffer.byteLength(result.stdout),stderr_bytes:Buffer.byteLength(result.stderr),confirmation_error:/confirmation|required.*yes/i.test(result.stderr),authentication_error:/unauthorized|authentication|token.*expired/i.test(result.stderr),...details});
        return {status:'unknown' as const,reason:'delivery_unconfirmed'};
      };
      if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || result.processStatus!=="completed" || result.returncode!==0) return unconfirmed('process');
      try {
        const receipt=JSON.parse(result.stdout);
        const summary={contract_matches:receipt?.contractVersion==='im.message-reply.v1',conversation_matches:receipt?.conversationId===frozen.input.conversationId,message_matches:receipt?.referencedMessage?.messageId===frozen.input.replyToMessageId,sender_matches:receipt?.referencedMessage?.senderOpenDingTalkId===frozen.input.expectedSenderId,key_matches:receipt?.idempotencyKey===frozen.input.idempotencyKey,dry_run:receipt?.dryRun===true,delivery_status_known:receipt?.deliveryStatusKnown===true,delivery_accepted:receipt?.deliveryStatus==='accepted'};
        if(receipt?.contractVersion!=="im.message-reply.v1" || receipt?.conversationId!==frozen.input.conversationId || receipt?.referencedMessage?.messageId!==frozen.input.replyToMessageId || receipt?.referencedMessage?.senderOpenDingTalkId!==frozen.input.expectedSenderId || receipt?.idempotencyKey!==frozen.input.idempotencyKey || receipt?.dryRun===true) return unconfirmed('receipt',summary);
        if(receipt.deliveryStatusKnown===true && receipt.deliveryStatus==="accepted") {
          if(receipt.messageId===undefined) return {status:"accepted"};
          if(typeof receipt.messageId==="string" && receipt.messageId.length>0 && receipt.messageId.length<=512) return {status:"accepted",messageId:receipt.messageId};
          return unconfirmed('message_id',summary);
        }
        // The pinned shortcut projects an unconstrained lower-layer status; it
        // does not define which values prove delivery or rejection.
        return unconfirmed('delivery_status',summary);
      } catch { return unconfirmed('json'); }
    } catch(error) {
      const known=['CONFLICT','INVALID_INPUT','NOT_READY','CANCELLED','plugin_launch_cancelled','plugin_launch_refused','plugin_launch_invalid','plugin_launch_plan_invalid'];
      log('warn','digital-twin','send_exception',{draft_id:frozen.input.idempotencyKey,armed,code:error instanceof Error&&known.includes(error.message)?error.message:'unclassified'});
      return armed?{status:"unknown",reason:"delivery_unconfirmed"}:{status:"failed",reason:"twin_send_not_authorized"};
    }
    finally {if(claim)try {this.store.releaseClaim(claim);} catch {/* Uncertain closure remains occupied. */}}
  }
}

/** Composition root supplies its durable send-ledger lookup; HTTP inputs cannot provide it. */
export function createManagedTwinListener(store:PersonalControlStore,managed:ReturnType<typeof createManagedDwsContractHost>,owner:string,
  isKnownSent:(identity:TwinIdentity,conversationId:string,messageId:string)=>Promise<boolean>,options:{windowMs?:number; agents?: { list(owner: string): Array<{ownerAccountId: string; agentId: string; revision: number}> }; observeOwnerReply?:(identity:TwinIdentity,conversationId:string,triggerMessageId:string,messageId:string)=>void}={}):TwinListener {
  let self:string|null=null;
  const port=new ManagedTwinDwsPort(store,managed,undefined,(identity,selection)=>self!==null && managed.selfMatchesSelection(identity,selection,self),options);
  return new TwinListener(store.digitalTwins(),port,owner,{verifiedSelf:async(identity,signal)=>(self=await managed.resolveSelf(identity,signal)),isKnownSent,
    acceptSelfMessage:(identity,conversationId,messageId)=>{const twins=store.digitalTwins(),group=twins.listCurrentGroups(identity.ownerAccountId).find(g=>g.conversationId===conversationId&&JSON.stringify(g.identity)===JSON.stringify(identity));return !!group&&twins.selfCatchup().acceptsSelfMessage(group.id,messageId);},
    agentRevision: (id, agentId) => options.agents?.list(id).find(agent => agent.ownerAccountId === id && agent.agentId === agentId)?.revision ?? null,
    ...(options.observeOwnerReply ? {observeOwnerReply:options.observeOwnerReply} : {}) });
}
