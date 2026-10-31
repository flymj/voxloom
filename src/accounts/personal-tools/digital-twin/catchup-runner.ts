import type {TwinStore} from './store.ts';
import type {TwinCatchupWindow,TwinCatchupMessage} from './catchup-store.ts';
export interface TwinHistoryPort {history(window:TwinCatchupWindow,signal:AbortSignal):Promise<{records:TwinCatchupMessage[];selfMessageIds:string[];self:string}>;agentRevision():number|null;}
/** One owner, one timer and one in-flight managed read. Disabled owners do no work. */
export class TwinCatchupRunner {
 private timer:ReturnType<typeof setInterval>|undefined;
 private controller:AbortController|undefined;
 private running:Promise<void>|undefined;
 private stopped=true;
 private nextGroup=0;
 constructor(private readonly store:TwinStore,private readonly owner:string,private readonly port:TwinHistoryPort,private readonly budgetMs=30000){if(!Number.isInteger(budgetMs)||budgetMs<1||budgetMs>30000)throw Error("catchup_budget_invalid");}
 scheduled(){return this.timer!==undefined;}
 start():void {
  if(!this.store.selfCatchup().eligible(this.owner).length)return;
  this.stopped=false;if(this.timer)return;
  this.timer=setInterval(()=>{void this.runOnce();},30000);this.timer.unref?.();void this.runOnce();
 }
 runOnce():Promise<void>{
  if(this.running)return this.running;
  if(this.stopped||!this.store.selfCatchup().eligible(this.owner).length)return Promise.resolve();
  const controller=new AbortController();this.controller=controller;
  const timeout=setTimeout(()=>controller.abort(),this.budgetMs);timeout.unref?.();
  const work=this.run(controller.signal).catch(()=>{/* A transient store failure retries on the next bounded tick. */}).finally(()=>{clearTimeout(timeout);if(this.controller===controller)this.controller=undefined;this.running=undefined;});this.running=work;return work;
 }
 private async run(signal:AbortSignal):Promise<void>{
  const cursors=this.store.selfCatchup();
  const groups=cursors.eligible(this.owner),start=this.nextGroup%Math.max(groups.length,1);
  for(let offset=0;offset<groups.length;offset++){
   const index=(start+offset)%groups.length,group=groups[index]!;
   if(signal.aborted||this.stopped)break;
   this.nextGroup=(index+1)%groups.length;
   let window=cursors.prepare(this.owner,group.id);if(!window)continue;
   for(let attempt=0;attempt<10&&!signal.aborted;attempt++){
    try{
     cursors.assertCurrent(window);const result=await this.port.history(window,signal);if(signal.aborted||this.stopped)break;
     if(window.kind==='baseline')cursors.commitBaseline(window,result.selfMessageIds);
     else {const revision=this.port.agentRevision();if(revision===null)throw Error('catchup_agent_unavailable');cursors.commit(window,result.records,result.self,revision);}
     break;
    }catch(error){
     const reason=error instanceof Error?error.message:'';
     if(reason==='dws_history_incomplete'&&window.kind==='messages'){
      // Keep the entire overlap; never discard unread records to make progress.
      const next:number=window.through+Math.floor((window.to-window.through)/2000)*1000;
      if(next>window.through&&next<window.to&&attempt<9){window={...window,to:next};continue;}
     }
     try{cursors.reason(window,reason==='dws_history_incomplete'?'catchup_gap':reason==='catchup_agent_unavailable'?reason:'catchup_unavailable');}catch{/* Revoked or replaced window cannot update the new epoch. */}
     break;
    }
   }
  }
 }
 async stop():Promise<void>{this.stopped=true;if(this.timer)clearInterval(this.timer);this.timer=undefined;this.controller?.abort();await this.running;}
}
