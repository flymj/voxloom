import {TwinStartupTimeout} from "./startup-failure.ts";
import type { TwinDwsPort, TwinTransportRecord } from "./dws-port.ts";
import type { TwinIdentity } from "./model.ts";
import type { TwinStore } from "./store.ts";

export type TwinListenerStatus = {state:"stopped"|"connecting"|"ready"|"degraded"|"held";reason?:string;lastEventAt?:number;coverage?:"uncertain"};
/** These callbacks are supplied only by trusted host composition, never request or model input. */
export interface TwinSelfEvidence {
  verifiedSelf(identity:TwinIdentity,signal:AbortSignal):Promise<string|null>;
  isKnownSent(identity:TwinIdentity,conversationId:string,messageId:string):Promise<boolean>;
  /** Trusted self message with a decoder-proven same-group reply reference; no body is forwarded. */
  observeOwnerReply?(identity:TwinIdentity,conversationId:string,triggerMessageId:string,messageId:string):void;
  /** Resolve the current enabled, owner-owned Agent at the moment the event becomes a trigger. */
  acceptSelfMessage?(identity:TwinIdentity,conversationId:string,messageId:string):boolean;
  agentRevision?(owner: string, agentId: string): number | null;
}

/** Owns one bounded transport window at a time and drains it before reconfiguration. */
export class TwinListener {
  private state:TwinListenerStatus={state:"stopped"};
  private controller:AbortController|undefined;
  private task:Promise<void>|undefined;
  private startup:Promise<string|null|undefined>|undefined;
  private epoch=0;
  private lastEventAt:number|undefined;
  private cleanupPending=false;
  constructor(private readonly store:TwinStore,private readonly port:TwinDwsPort,private readonly owner:string,private readonly evidence?:TwinSelfEvidence,private readonly options:{startupRetryDelaysMs?:readonly number[]}={}) {const delays=options.startupRetryDelaysMs;if(delays&&(delays.length>3||delays.some(ms=>!Number.isSafeInteger(ms)||ms<1||ms>60_000)))throw Error("invalid_startup_retry");}
  status():TwinListenerStatus {return {...this.state,...(this.lastEventAt===undefined?{}:{lastEventAt:this.lastEventAt})};}
  async reconcile():Promise<void> {
    const epoch=++this.epoch, previous=this.controller, pending=this.task, previousStartup=this.startup;
    previous?.abort();await Promise.allSettled([pending,previousStartup]);
    if(epoch!==this.epoch) return;
    if(this.cleanupPending) {this.state={state:"degraded",reason:"cleanup_pending",coverage:"uncertain"};throw Error("cleanup_pending");}
    this.controller=undefined;this.task=undefined;this.startup=undefined;this.state={state:"stopped"};
    const config=this.store.getConfig(this.owner);
    if(!config?.enabled) return;
    const groups=this.store.listGroups(this.owner).filter(g=>g.enabled && JSON.stringify(g.identity)===JSON.stringify(config.identity));
    if(!groups.length) {this.state={state:"degraded",reason:"no_enabled_groups"};return;}
    const controller=new AbortController();this.controller=controller;
    const startup=Promise.resolve().then(async()=>{
      const delays=this.options.startupRetryDelaysMs??[1000,5000,15_000];
      for(let attempt=0;;attempt++) {
        if(epoch!==this.epoch||controller.signal.aborted)return undefined;
        if(JSON.stringify(this.store.getConfig(this.owner))!==JSON.stringify(config)||JSON.stringify(this.store.listGroups(this.owner).filter(g=>g.enabled&&JSON.stringify(g.identity)===JSON.stringify(config.identity)))!==JSON.stringify(groups))return undefined;
        try{return await this.evidence?.verifiedSelf(config.identity,controller.signal);}
        catch(error){
          if(error instanceof Error&&error.message==="cleanup_pending")this.cleanupPending=true;
          if(!(error instanceof TwinStartupTimeout)||attempt>=delays.length||this.cleanupPending||controller.signal.aborted)return null;
          this.state={state:"connecting",reason:"self_identity_retry",coverage:"uncertain"};
          await new Promise<void>(resolve=>{const timer=setTimeout(done,delays[attempt]);function done(){clearTimeout(timer);controller.signal.removeEventListener("abort",done);resolve();}controller.signal.addEventListener("abort",done,{once:true});if(controller.signal.aborted)done();});
        }
      }
    });
    this.startup=startup;const self=await startup;
    if(this.startup===startup)this.startup=undefined;
    if(epoch!==this.epoch || controller.signal.aborted) return;
    if(this.cleanupPending){this.state={state:"degraded",reason:"cleanup_pending",coverage:"uncertain"};return;}
    if(JSON.stringify(this.store.getConfig(this.owner))!==JSON.stringify(config) || JSON.stringify(this.store.listGroups(this.owner).filter(g=>g.enabled && JSON.stringify(g.identity)===JSON.stringify(config.identity)))!==JSON.stringify(groups)) {this.state={state:"degraded",reason:"selection_changed"};return;}
    if(!self || !this.evidence) {this.state={state:"degraded",reason:"self_identity_unverified"};return;}
    this.state={state:"connecting",coverage:"uncertain"};
    this.task=this.run(config.identity,groups.map(g=>g.conversationId),self,controller.signal).catch(error=>{if(error instanceof Error && error.message==="cleanup_pending"){this.cleanupPending=true;this.state={state:"degraded",reason:"cleanup_pending",coverage:"uncertain"};}else if(!controller.signal.aborted)this.state={state:"degraded",reason:"listener_error",coverage:"uncertain"};});
  }
  private async run(identity:TwinIdentity,groups:string[],self:string,signal:AbortSignal):Promise<void> {
    let retries=0;
    while(!signal.aborted) {
      const config=this.store.getConfig(identity.ownerAccountId);
      const enabled=this.store.listGroups(identity.ownerAccountId).filter(g=>g.enabled && JSON.stringify(g.identity)===JSON.stringify(identity)).map(g=>g.conversationId).sort();
      if(!config?.enabled || JSON.stringify(config.identity)!==JSON.stringify(identity) || JSON.stringify(enabled)!==JSON.stringify([...groups].sort())) {this.state={state:"degraded",reason:"selection_changed",coverage:"uncertain"};break;}
      let failure:Extract<TwinTransportRecord,{type:"error"}>|undefined;
      try {
        for await(const record of this.port.listen(identity,groups,signal)) {
          if(signal.aborted) break;
          if(record.type==="ready") {this.state={state:"ready",coverage:"uncertain"};continue;}
          if(record.type==="error") {failure=record;this.state={state:"degraded",reason:record.reason,coverage:"uncertain"};continue;}
          this.lastEventAt=Date.now();
          if(!groups.includes(record.conversationId) || await this.evidence!.isKnownSent(identity,record.conversationId,record.messageId) || signal.aborted) continue;
          if(this.store.knownTwinReplyEcho(identity,record,self)) continue;
          if(record.senderId===self) {
            if(record.replyToMessageId) this.evidence!.observeOwnerReply?.(identity,record.conversationId,record.replyToMessageId,record.messageId);
            if(!this.store.selfTriggerEnabled(identity,record.conversationId) || this.evidence!.acceptSelfMessage?.(identity,record.conversationId,record.messageId)===false) continue;
          }
          const config = this.store.getConfig(identity.ownerAccountId);
          let revision: number | null = null;
          try { revision = config ? this.evidence!.agentRevision?.(identity.ownerAccountId, config.agentId) ?? null : null; } catch { /* no proof: ingestion records a refused trigger */ }
          this.store.ingest(identity,record,self,Date.now(),revision);
        }
      } catch (error) {if(error instanceof Error && error.message==="cleanup_pending") throw error;failure={type:"error",reason:"listener_error"};}
      if(signal.aborted) break;
      failure ??= {type:"error",reason:"coverage_uncertain_stream_closed"};
      if(failure.reason==="coverage_uncertain_window_elapsed") {
        this.state={state:"connecting",reason:failure.reason,coverage:"uncertain"};
        await new Promise<void>(resolve=>{const timer=setTimeout(done,100);function done(){clearTimeout(timer);signal.removeEventListener("abort",done);resolve();}signal.addEventListener("abort",done,{once:true});if(signal.aborted)done();});
        continue;
      }
      this.state={state:["personal_subscription_in_flight","personal_subscription_cooldown","personal_subscription_terminal_hold"].includes(failure.reason)?"held":"degraded",reason:failure.reason,coverage:"uncertain"};
      const limit=failure.retryable===false?0:failure.retryable===true?2:1;
      if(retries++>=limit) break;
      const wait=Math.max(0,failure.retryAfterMs ?? 1000);
      if(wait>15*60_000) {this.state={state:"held",reason:failure.reason,coverage:"uncertain"};break;}
      await new Promise<void>(resolve=>{const timer=setTimeout(done,wait);function done(){clearTimeout(timer);signal.removeEventListener("abort",done);resolve();}signal.addEventListener("abort",done,{once:true});if(signal.aborted)done();});
      if(!signal.aborted)this.state={state:"connecting",coverage:"uncertain"};
    }
  }
  async stop():Promise<void> {const epoch=++this.epoch,controller=this.controller,task=this.task,startup=this.startup;controller?.abort();await Promise.allSettled([task,startup]);if(epoch!==this.epoch)return;this.controller=undefined;this.task=undefined;this.startup=undefined;if(this.cleanupPending){this.state={state:"degraded",reason:"cleanup_pending",coverage:"uncertain"};throw Error("cleanup_pending");}this.state={state:"stopped"};}
  /** Account-host lifecycle hook. It drains the only owner before credential mutation. */
  async drain(user:string,plugin:string):Promise<void> {if(user===this.owner && plugin==="dws")await this.stop();}
}
