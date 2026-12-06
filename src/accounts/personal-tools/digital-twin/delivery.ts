import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readBootIdentity, readProcessIdentity } from "../process-evidence.ts";
import type { TwinAdmissionPort, TwinTaskResult } from "./admission.ts";
import type { TwinDwsPort, TwinSendInput, TwinSendReceipt } from "./dws-port.ts";
import type { TwinSendPermitSource } from "./managed-port.ts";
import type { TwinDeliveryAuthority, TwinDraft, TwinIdentity } from "./model.ts";
import type { TwinStore } from "./store.ts";
import { planResult } from "../delivery-port.ts";
import type { Receipt as OwnerMessageReceipt } from "../owner-message.ts";

type Terminal = "completed" | "failed" | "cancelled";
type Active = { identity:TwinIdentity; conversationId:string; messageId:string; senderId:string; taskId:string; revoked?:boolean };
/** The twin may end silently (its NO_REPLY); whether that sends nothing is the delivery rule table's answer. */
const isSilentPlan=(text:string):boolean=>planResult({status:"completed",text,silenceAllowed:true,proactive:true})?.action==="suppress";
export interface TwinDeliveryConsumer {
  recoverActive(): Active[];
  result(taskId:string): Promise<TwinTaskResult>;
  complete(conversationId:string,taskId:string,status:Terminal): Promise<void>;
}
export interface TwinDeliveryAuthorityPort {
  snapshot(taskId:string): TwinDeliveryAuthority;
  refresh?(taskId:string): Promise<boolean>;
  release?(taskId:string): void;
  isCurrent(taskId:string): boolean;
  isResultCurrent(taskId:string,digest:string): boolean;
  isNoticeCurrent?(draft:TwinDraft): boolean;
}
/** Adapt the real owner-bound admission port; missing trusted methods fail closed. */
export function deliveryAuthorityFromAdmission(port:TwinAdmissionPort):TwinDeliveryAuthorityPort {
  return {
    snapshot(taskId) { if(!port.snapshot) throw Error("twin_authority_unavailable");return port.snapshot(taskId); },
    async refresh(taskId) { try { return port.refresh === undefined || await port.refresh(taskId); } catch { return false; } },
    release(taskId) { try { port.release?.(taskId); } catch { /* cleanup is best-effort; durable fences remain authoritative */ } },
    isCurrent(taskId) { try { return port.isCurrent?.(taskId) === true; } catch { return false; } },
    isResultCurrent(taskId,digest) { try { return port.isResultCurrent?.(taskId,digest) === true; } catch { return false; } },
    isNoticeCurrent(draft) { try { return port.isNoticeCurrent?.(draft) === true; } catch { return false; } },
  };
}
type Sender = Pick<TwinDwsPort,"send">;
const DAY = 86_400_000;
const hash = (value:string) => createHash("sha256").update(value,"utf8").digest("hex");
const same = (a:unknown,b:unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Metadata-only recovery; this neither owns a listener nor starts a send. */
export function recoverInterruptedDeliveries(store:TwinStore,owner:string,now:()=>number=Date.now):void {
  for(const draft of store.deliverySending(owner)) {
    const attempt=store.deliveryAttempt(draft.id); if(!attempt) continue;
    try {
      const boot=readBootIdentity(), current=readProcessIdentity(attempt.pid);
      // Wall-clock boot-time estimates can move; only stable boot IDs prove a reboot.
      const differentBoot=attempt.bootId!==null && boot.bootId!==null && attempt.bootId!==boot.bootId;
      if(differentBoot || current===null || current.fingerprint!==attempt.fingerprint) store.transitionDelivery(draft.id,draft.revision,"sending","unknown",now(),{status:"unknown",reason:"delivery_unconfirmed"});
    } catch { /* Cannot prove owner closure. */ }
  }
}

/** Host-owned final-result delivery; neither the authority nor the permit source is a client API. */
export class TwinDelivery {
  private readonly sender:Sender;
  private stopped = false;
  private readonly work = new Set<Promise<unknown>>();
  private readonly sendingDrafts = new Map<string, Promise<TwinDraft>>();
  private readonly instanceSends = new Map<string,Set<Promise<unknown>>>();
  private readonly invocation = new AsyncLocalStorage<{token?:string}>();
  readonly permits:TwinSendPermitSource;
  constructor(private readonly store:TwinStore,private readonly consumer:TwinDeliveryConsumer,
    private readonly authority:TwinDeliveryAuthorityPort, makeSender:(source:TwinSendPermitSource)=>Sender,
    private readonly now:()=>number = Date.now,
    private readonly ownerReceipt:(userId:string,taskId:string,key:string)=>OwnerMessageReceipt|null = ()=>null,
    private readonly onDraftChanged?: (owner: string, draft: TwinDraft) => void) {
    this.permits = Object.freeze({ acquire: ({identity,input}:{identity:TwinIdentity;input:TwinSendInput}) => this.acquire(identity,input) });
    this.sender = makeSender(this.permits);
  }
  private notifyDraft(draft: TwinDraft | null | undefined): void {
    if (!draft || !this.onDraftChanged) return;
    try { this.onDraftChanged(draft.authority.identity.ownerAccountId, draft); } catch { /* observation only */ }
  }
  private track<T>(operation:()=>Promise<T>,taskIds?:()=>Iterable<string>):Promise<T> {
    if(this.stopped) return Promise.reject(Error("twin_delivery_stopped"));
    const promise=Promise.resolve().then(operation); this.work.add(promise);
    void promise.finally(()=>{
      this.work.delete(promise);
      if(taskIds) for(const taskId of taskIds()) { try { this.authority.release?.(taskId); } catch { /* proof cleanup never changes delivery outcome */ } }
    }).catch(()=>{}); return promise;
  }
  private valid(draft:TwinDraft):boolean {
    return draft.expiresAt > this.now() && this.authorized(draft);
  }
  private authorized(draft:TwinDraft):boolean {
    try { return draft.kind === "resource_notice" ? this.store.noticeCurrent(draft) && this.authority.isNoticeCurrent?.(draft) === true : this.store.deliveryCurrent(draft) && this.authority.isCurrent(draft.taskId) && this.authority.isResultCurrent(draft.taskId,draft.sourceDigest ?? draft.digest); } catch { return false; }
  }
  private async refreshed(draft:TwinDraft):Promise<boolean> {
    if (draft.kind === "resource_notice" || this.authority.refresh === undefined) return true;
    try { return await this.authority.refresh(draft.taskId); } catch { return false; }
  }
  private acquire(identity:TwinIdentity,input:TwinSendInput):{isCurrent():boolean}|null {
    const invocation=this.invocation.getStore();
    if(!invocation || invocation.token) return null;
    const draft=this.store.deliveryDraft(input.idempotencyKey);
    if(!draft || draft.status!=="pending" || !this.valid(draft) || !same(draft.authority.identity,identity)
      || input.conversationId!==draft.authority.conversationId || input.replyToMessageId!==draft.authority.triggerMessageId
      || input.expectedSenderId!==draft.authority.senderId || input.text!==draft.text || hash(input.text)!==draft.digest) return null;
    let boot, owner;
    try {boot=readBootIdentity();owner=readProcessIdentity(process.pid);} catch {return null;}
    if(!owner) return null;
    const token=randomUUID();
    const sending=this.store.transitionDelivery(draft.id,draft.revision,"pending","sending",this.now(),undefined,
      {token,pid:process.pid,fingerprint:owner.fingerprint,bootId:boot.bootId,bootTime:boot.bootTimeMs});
    if(!sending) return null;
    invocation.token=token;
    return Object.freeze({isCurrent:()=>{
      const current=this.store.deliveryDraft(draft.id), attempt=this.store.deliveryAttempt(draft.id);
      return !!current && current.status==="sending" && attempt?.token===token && this.valid(current);
    }});
  }
  /** Record terminal task fact before releasing the group's admission lock. */
  onTaskResult(taskId:string,result:TwinTaskResult):Promise<TwinDraft|null> {
    return this.track(()=>this.processResult(taskId,result),()=>[taskId]);
  }
  private async processResult(taskId:string,result:TwinTaskResult):Promise<TwinDraft|null> {
      const prior=this.store.deliveryForTask(taskId);
      const active=this.consumer.recoverActive().find(item=>item.taskId===taskId);
      if(!active) {if(prior) return prior;throw Error("twin_task_not_active");}
      const actual=await this.consumer.result(taskId);
      if(actual.status!=="completed" || result.status!=="completed" || actual.text===null || actual.text!==result.text) throw Error("twin_result_not_completed");
      const capture=this.authority.snapshot(taskId);
      if(!same(active.identity,capture.identity) || active.conversationId!==capture.conversationId || active.messageId!==capture.triggerMessageId || active.senderId!==capture.senderId) throw Error("twin_result_authority_mismatch");
      if(capture.monitorAction === "owner") {
        if(prior) throw Error("twin_result_authority_mismatch");
        const evaluationId = capture.evaluationId ?? "";
        if(isSilentPlan(actual.text) || actual.text.trim() === "") {
          this.store.recordTwinResult(taskId,"failed","empty_result",this.now());
          await this.consumer.complete(active.conversationId,taskId,"failed");
          return null;
        }
        const accepted = this.authority.isCurrent(taskId) && this.authority.isResultCurrent(taskId,hash(actual.text))
          && /^[a-f0-9]{32}$/u.test(evaluationId) && this.ownerReceipt(capture.identity.ownerAccountId,taskId,evaluationId)?.status === "accepted";
        if(!accepted) {
          this.store.recordTwinResult(taskId,"failed","owner_message_unconfirmed",this.now());
          await this.consumer.complete(active.conversationId,taskId,"failed");
          return null;
        }
        this.store.recordTwinResult(taskId,"completed",actual.reason ?? null,this.now());
        await this.consumer.complete(active.conversationId,taskId,"completed");
        return null;
      }
      if(isSilentPlan(actual.text)) {
        if(prior) throw Error("twin_result_authority_mismatch");
        if(!this.authority.isCurrent(taskId) || !this.authority.isResultCurrent(taskId,hash(actual.text))) throw Error("twin_authority_changed");
        this.store.recordTwinResult(taskId,"completed","observed_without_reply",this.now());
        await this.consumer.complete(active.conversationId,taskId,"completed");
        return null;
      }
      const at=this.now(), id=randomUUID();
      let draft:TwinDraft=prior ?? {id,taskId,authority:capture,text:actual.text,digest:hash(actual.text),revision:1,status:capture.replyMode==="approval"?"awaiting_approval":"pending",createdAt:at,updatedAt:at,expiresAt:at+DAY,idempotencyKey:id};
      if(prior && (!same(prior.authority,capture) || prior.text!==actual.text)) throw Error("twin_result_authority_mismatch");
      if(!await this.refreshed(draft) || !this.authorized(draft)) {this.cancelPending(taskId);throw Error("twin_authority_changed");}
      if(prior && draft.expiresAt<=at && (draft.status==="pending" || draft.status==="awaiting_approval")) draft=this.store.transitionDelivery(draft.id,draft.revision,draft.status,"expired",at) ?? this.store.deliveryDraft(draft.id)!;
      draft=this.store.insertDelivery(draft);
      if (draft.status === "awaiting_approval") this.notifyDraft(draft);
      this.store.recordTwinResult(taskId,"completed",actual.reason ?? null,at);
      try { await this.consumer.complete(active.conversationId,taskId,"completed"); }
      catch(error) { if(!this.valid(draft)) this.cancelPending(taskId); throw error; }
      if(draft.status==="pending") return this.send(draft);
      if(draft.kind===undefined&&(draft.status==="sent"||draft.status==="accepted")){
        try { this.store.recordAnswerContext(taskId,capture,actual.text,at); } catch { /* context continuity is best-effort */ }
      }
      return draft;
  }
  /** Reconcile cancelling/closing until a provable terminal status exists; never release on an intermediate result. */
  reconcileTask(taskId:string):Promise<TwinDraft|null> {
    return this.track(async()=>{
      const active=this.consumer.recoverActive().find(item=>item.taskId===taskId); if(!active) return this.store.deliveryForTask(taskId);
      const result=await this.consumer.result(taskId);
      if(active.revoked===true && (result.status==="unknown" || result.status==="cancelling")) {
        this.cancelPending(taskId);
        this.store.recordTwinResult(taskId,"cancelled",result.reason ?? "authority_changed",this.now());
        await this.consumer.complete(active.conversationId,taskId,"cancelled");
        return this.store.deliveryForTask(taskId);
      }
      if(result.status==="cancelling" || result.status==="cancelled" || result.status==="failed") this.cancelPending(taskId);
      if(result.status==="completed" && result.text!==null) return this.processResult(taskId,result);
      if(result.status==="completed") this.cancelPending(taskId);
      if(result.status!=="completed" && result.status!=="failed" && result.status!=="cancelled") return this.store.deliveryForTask(taskId);
      this.store.recordTwinResult(taskId,result.status,result.reason ?? null,this.now());
      await this.consumer.complete(active.conversationId,taskId,result.status);
      return this.store.deliveryForTask(taskId);
    },()=>[taskId]);
  }
  private cancelPending(taskId:string):void {
    const draft=this.store.deliveryForTask(taskId);
    if(draft && (draft.status==="pending" || draft.status==="awaiting_approval")) this.store.transitionDelivery(draft.id,draft.revision,draft.status,"cancelled",this.now());
  }
  decide(owner:string,id:string,input:{revision:number;digest:string;decision:"approve"|"reject";text?:string|undefined}):Promise<TwinDraft> {
    let taskId:string|undefined;
    return this.track(async()=>{
      const draft=this.store.deliveryDraft(id);
      if(!draft || draft.authority.identity.ownerAccountId!==owner || draft.status!=="awaiting_approval" || draft.revision!==input.revision || draft.digest!==input.digest || !["approve","reject"].includes(input.decision)) throw Error("twin_decision_conflict");
      taskId=draft.taskId;
      let edit: { text: string; digest: string; sourceDigest: string } | undefined;
      if (input.decision === "approve" && input.text !== undefined && input.text !== draft.text) {
        if (draft.kind === "resource_notice") throw Error("twin_decision_conflict");
        if (typeof input.text !== "string" || input.text.trim() === "" || input.text.length > 40_000) throw Error("twin_draft_text_invalid");
        edit = { text: input.text, digest: hash(input.text), sourceDigest: draft.sourceDigest ?? draft.digest };
      }
      if(draft.expiresAt<=this.now() || (input.decision === "approve" && !await this.refreshed(draft)) || !this.valid(draft)) {
        const next=this.store.transitionDelivery(id,draft.revision,draft.status,draft.expiresAt<=this.now()?"expired":"cancelled",this.now());
        if(!next) throw Error("twin_decision_conflict");
        this.notifyDraft(next);
        return next;
      }
      const next=this.store.transitionDelivery(id,draft.revision,draft.status,input.decision==="reject"?"rejected":"pending",this.now(),undefined,undefined,edit);
      if(!next) throw Error("twin_decision_conflict");
      this.notifyDraft(next);
      return next.status==="pending"?this.send(next):next;
    },()=>taskId===undefined?[]:[taskId]);
  }
  /** Resume only a persisted pre-launch pending draft; sending/unknown/accepted never retry. */
  resumePending(owner:string,id:string):Promise<TwinDraft> {
    let taskId:string|undefined;
    return this.track(async()=>{
      const draft=this.store.deliveryDraft(id);
      if(!draft || draft.authority.identity.ownerAccountId!==owner) throw Error("twin_draft_not_found");
      taskId=draft.taskId;
      if(draft.status!=="pending") return draft;
      return this.send(draft);
    },()=>taskId===undefined?[]:[taskId]);
  }
  /** Host retention driver expires and invalidates pre-launch drafts without resending. */
  sweep(owner:string, identity?: TwinIdentity):Promise<void> {
    const taskIds=new Set<string>();
    return this.track(async()=>{
      for(const draft of this.store.deliveryPending(owner)) {
        if(identity && JSON.stringify(draft.authority.identity)!==JSON.stringify(identity))continue;
        taskIds.add(draft.taskId);
        const target=draft.expiresAt<=this.now()?"expired":!await this.refreshed(draft) || !this.valid(draft)?"cancelled":null;
        if(target) {
          const updated = this.store.transitionDelivery(draft.id,draft.revision,draft.status,target,this.now());
          this.notifyDraft(updated);
        }
      }
    },()=>taskIds);
  }
  private send(draft:TwinDraft):Promise<TwinDraft> {
    // Coalesce concurrent sends of the same draft (e.g. decide() racing with tick()'s resumePending()
    // while card delivery retries), so a second caller never sees status='sending' and fails the draft.
    const existing = this.sendingDrafts.get(draft.id);
    if (existing) return existing;
    const pending=this.sendInternal(draft).then(result=>{
      this.notifyDraft(result);
      if(result.kind===undefined&&(result.status==="sent"||result.status==="accepted")){
        try { this.store.recordAnswerContext(result.taskId,result.authority,result.text,this.now()); } catch { /* context continuity is best-effort; delivery already succeeded */ }
      }
      return result;
    }).finally(() => {
      if (this.sendingDrafts.get(draft.id) === pending) this.sendingDrafts.delete(draft.id);
    }),authority=draft.authority,twinId=authority.version===2?authority.twinId:authority.version===undefined&&authority.twinId===undefined&&this.store.legacyAuthorityOwned(authority.identity.ownerAccountId,draft.taskId,authority.groupId)?this.store.legacyDefaultId(authority.identity.ownerAccountId)??undefined:undefined;
    this.sendingDrafts.set(draft.id, pending);
    if(twinId){const sends=this.instanceSends.get(twinId)??new Set<Promise<unknown>>();sends.add(pending);this.instanceSends.set(twinId,sends);void pending.then(()=>{sends.delete(pending);if(!sends.size)this.instanceSends.delete(twinId);},()=>{sends.delete(pending);if(!sends.size)this.instanceSends.delete(twinId);});}
    return pending;
  }
  private async sendInternal(draft:TwinDraft):Promise<TwinDraft> {
    if(!await this.refreshed(draft)) return this.store.transitionDelivery(draft.id,draft.revision,"pending","cancelled",this.now()) ?? this.store.deliveryDraft(draft.id)!;
    if(!this.valid(draft)) return this.store.transitionDelivery(draft.id,draft.revision,"pending",draft.expiresAt<=this.now()?"expired":"cancelled",this.now()) ?? this.store.deliveryDraft(draft.id)!;
    let receipt:TwinSendReceipt;const invocation:{token?:string}={};
    try {
      const pending=this.invocation.run(invocation,()=>this.sender.send(draft.authority.identity,{conversationId:draft.authority.conversationId,replyToMessageId:draft.authority.triggerMessageId,expectedSenderId:draft.authority.senderId,text:draft.text,idempotencyKey:draft.id},new AbortController().signal));
      receipt=await pending;
    }
    catch {receipt={status:"unknown",reason:"delivery_unconfirmed"};}
    let current=this.store.deliveryDraft(draft.id)!;
    if(!invocation.token) {
      // The host-owned card path does not acquire a text permit; its explicit marker is the proof.
      if(current.status==="pending" && receipt.status==="sent" && receipt.via==="card") return this.store.transitionDelivery(current.id,current.revision,"pending","sent",this.now(),receipt) ?? current;
      if(current.status==="pending" && !this.valid(current)) return this.store.transitionDelivery(current.id,current.revision,"pending",current.expiresAt<=this.now()?"expired":"cancelled",this.now()) ?? this.store.deliveryDraft(current.id)!;
      if(current.status==="pending") return this.store.transitionDelivery(current.id,current.revision,"pending","failed",this.now(),{status:"failed",reason:"twin_send_not_authorized"}) ?? this.store.deliveryDraft(current.id)!;
      return current;
    }
    if(this.store.deliveryAttempt(draft.id)?.token!==invocation.token) return current;
    if(receipt.status==="not_started_busy") {
      if(current.status==="sending") return this.store.releaseUnstartedDelivery(current.id,current.revision,invocation.token,this.valid(current)?"pending":current.expiresAt<=this.now()?"expired":"cancelled",this.now()) ?? this.store.deliveryDraft(current.id)!;
      return current;
    }
    if(current.status==="sending") return this.store.transitionDelivery(current.id,current.revision,"sending",receipt.status,this.now(),receipt) ?? this.store.deliveryDraft(current.id)!;
    // A proven receipt from the original attempt can refine a crash-recovery unknown.
    if(current.status==="unknown" && (receipt.status==="accepted" || receipt.status==="sent")) current=this.store.transitionDelivery(current.id,current.revision,"unknown",receipt.status,this.now(),receipt) ?? current;
    return current;
  }
  isKnownSent(identity:TwinIdentity,conversationId:string,messageId:string):Promise<boolean> {return this.track(async()=>this.store.knownTwinSent(identity,conversationId,messageId));}
  observeOwnerReply(identity:TwinIdentity,conversationId:string,triggerMessageId:string,messageId:string):void {
    if(this.stopped) throw Error("twin_delivery_stopped");
    this.store.observeTwinOwnerReply(identity,conversationId,triggerMessageId,messageId,this.now());
  }
  /** A standby never fences a live owner; ambiguous OS evidence stays sending. */
  recoverInterrupted(owner:string):void {
    if(this.stopped) throw Error("twin_delivery_stopped");
    recoverInterruptedDeliveries(this.store,owner,this.now);
  }
  async drain():Promise<void> {this.stopped=true;await Promise.allSettled([...this.work]);}
  async drainInstance(twinId:string):Promise<void> {await Promise.allSettled([...(this.instanceSends.get(twinId)??[])]);}
}
