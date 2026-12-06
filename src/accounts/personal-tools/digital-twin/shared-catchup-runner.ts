import type {TwinCatchupWindow,TwinCatchupMessage} from './catchup-store.ts';
import {planHistoryBatch,memberCoveredThrough,baselineFullyCovered,type TwinHistoryBatch} from './history-batch.ts';
import {log} from '../../../observability/logger.ts';
export interface SharedTwinCatchupPort {
 /** Pure authorization/configuration read. No probe, claim or process spawn. */
 eligible(owner:string):boolean;
 windows(owner:string,now:number):TwinCatchupWindow[];
 /** Must own exact-range ongoing authority, abort and confirmed child cleanup.
  * Returning complete only means every page for the frozen range was verified. */
 read(batch:TwinHistoryBatch,signal:AbortSignal):Promise<{records:TwinCatchupMessage[];messageIds:string[];self:string;complete:boolean}>;
 current(window:TwinCatchupWindow):boolean;
 commitBaseline(window:TwinCatchupWindow,ids:string[],now:number):void;
 commitMessages(window:TwinCatchupWindow,batch:TwinHistoryBatch,records:TwinCatchupMessage[],self:string,now:number):void;
 report(window:TwinCatchupWindow,reason:string):void;
}
const key=(w:TwinCatchupWindow)=>JSON.stringify([w.identity.ownerAccountId,w.identity.organizationId,w.identity.subjectId,w.identity.generation,w.conversationId]);
const covers=(w:TwinCatchupWindow,b:TwinHistoryBatch)=>w.from<=b.from&&w.to>=b.to;
/** One runner per owner, one managed read at a time. Host configuration changes
 * must call start after an owner transitions from ineligible to eligible. */
export class SharedTwinCatchupRunner {
 private timer:ReturnType<typeof setInterval>|undefined;
 private nudgeTimer:ReturnType<typeof setTimeout>|undefined;
 private running:Promise<void>|undefined;
 private controller:AbortController|undefined;
 private stopped=true;
 private nextGroup=0;
 private readonly budgetMs:number;
 private readonly now:()=>number;
 constructor(private readonly owner:string,private readonly port:SharedTwinCatchupPort,options:{budgetMs?:number;now?:()=>number}={}){
  this.budgetMs=options.budgetMs??30_000;this.now=options.now??Date.now;
  if(!Number.isSafeInteger(this.budgetMs)||this.budgetMs<1||this.budgetMs>30_000)throw Error('catchup_budget_invalid');
 }
 scheduled():boolean{return this.timer!==undefined;}
 private clearTimer(){if(this.timer!==undefined)clearInterval(this.timer);this.timer=undefined;if(this.nudgeTimer!==undefined)clearTimeout(this.nudgeTimer);this.nudgeTimer=undefined;}
 private eligible():boolean{try{return this.port.eligible(this.owner);}catch{return false;}}
 start():void{
  if(this.stopped&&this.running)return; // stop must join before a new lifetime.
  if(!this.eligible()){this.clearTimer();this.controller?.abort();return;}
  this.stopped=false;if(this.timer!==undefined)return;
  this.timer=setInterval(()=>{void this.runOnce();},30_000);this.timer.unref?.();void this.runOnce();
 }
 /** Coalesced one-shot wakeup so real-time triggers do not sit waiting for the 30s periodic timer. */
 nudge(delayMs=2_200):void{
  if(this.stopped||!this.eligible())return;
  if(this.timer===undefined){this.start();return;}
  if(this.nudgeTimer!==undefined)return;
  const delay=Math.max(100,Math.min(10_000,Math.trunc(delayMs)));
  this.nudgeTimer=setTimeout(()=>{this.nudgeTimer=undefined;void this.runOnce();},delay);
  this.nudgeTimer.unref?.();
 }
 runOnce():Promise<void>{
  if(this.stopped)return this.running??Promise.resolve();
  if(!this.eligible()){this.clearTimer();this.controller?.abort();return this.running??Promise.resolve();}
  if(this.running)return this.running;
  const controller=new AbortController();this.controller=controller;
  const timeout=setTimeout(()=>controller.abort(),this.budgetMs);timeout.unref?.();
  const work=this.run(controller.signal).catch(()=>{/* Fail closed; next tick may retry a transient store read. */}).finally(()=>{clearTimeout(timeout);if(this.controller===controller)this.controller=undefined;this.running=undefined;});this.running=work;return work;
 }
 private current(w:TwinCatchupWindow):boolean{try{return this.port.current(w);}catch{return false;}}
 private report(w:TwinCatchupWindow,reason:string){if(!this.current(w))return;try{this.port.report(w,reason);}catch{/* Do not overwrite a replacement epoch or block siblings. */}}
 private plan(windows:TwinCatchupWindow[]):TwinHistoryBatch|null{
  const current=windows.filter(w=>this.current(w));
  const baselines=current.filter(w=>w.kind==='baseline').sort((a,b)=>a.from-b.from||a.to-b.to);
  if(baselines.length){const first=baselines[0]!;
   // Flat IDs contain no timestamp: only exactly equal baseline windows may share.
   return planHistoryBatch(baselines.filter(w=>w.from===first.from&&w.to===first.to));
  }
  return planHistoryBatch(current);
 }
 private async run(signal:AbortSignal):Promise<void>{
  const MAX_BACKLOG_SLICES=12;
  const groups=new Map<string,TwinCatchupWindow[]>();
  for(const w of this.port.windows(this.owner,this.now())){
   if(w.identity.ownerAccountId!==this.owner)continue;
   const k=key(w),list=groups.get(k)??[];list.push(w);groups.set(k,list);
  }
  const keys=[...groups.keys()].sort();const start=this.nextGroup%Math.max(keys.length,1);
  for(let offset=0;offset<keys.length;offset++){
   if(signal.aborted||this.stopped||!this.eligible())break;
   const index=(start+offset)%keys.length;this.nextGroup=(index+1)%keys.length;
   const groupKey=keys[index]!;
   let currentWindows=groups.get(groupKey)!;
   let prevTo=-Infinity;
   for(let slice=0;slice<MAX_BACKLOG_SLICES;slice++){
    if(signal.aborted||this.stopped||!this.eligible())break;
    const batch=this.plan(currentWindows);if(!batch)break;
    if(slice>0&&batch.to<=prevTo)break;
    if(!batch.members.some(w=>this.current(w)&&covers(w,batch)))break;
    let committedAny=false;
    try{
     const result=await this.port.read(batch,signal);
     if(signal.aborted||this.stopped||!this.eligible())break;
     if(result.complete!==true){for(const w of batch.members)this.report(w,'catchup_incomplete');break;}
     if(!Array.isArray(result.records)||!Array.isArray(result.messageIds)||typeof result.self!=='string'||!result.self)throw Error('catchup_unavailable');
     if(!batch.members.some(w=>this.current(w)&&covers(w,batch))){for(const w of batch.members)this.report(w,'catchup_unavailable');break;}
     for(const w of batch.members){
      if(signal.aborted||this.stopped||!this.eligible())break;
      if(!this.current(w)||!covers(w,batch))continue;
      try{
       if(w.kind==='baseline'){
        if(w.from===batch.from&&w.to===batch.to&&baselineFullyCovered(w,batch.from,batch.to)){this.port.commitBaseline(w,result.messageIds,this.now());committedAny=true;}
       }else if(memberCoveredThrough(w,batch.from,batch.to)!==null){this.port.commitMessages(w,batch,result.records,result.self,this.now());committedAny=true;}
      }catch{this.report(w,'catchup_commit_conflict');}
     }
    }catch(error){if(!signal.aborted&&!this.stopped){log('warn','digital-twin','catchup_cycle_failed',{reason:error instanceof Error&&/^[a-z0-9_]{1,64}$/i.test(error.message)?error.message:'unclassified'});for(const w of batch.members)this.report(w,'catchup_unavailable');}break;}
    if(!committedAny||this.now()-batch.to<5_000)break;
    prevTo=batch.to;
    currentWindows=this.port.windows(this.owner,this.now()).filter(w=>w.identity.ownerAccountId===this.owner&&key(w)===groupKey);
    if(!currentWindows.length)break;
   }
  }
  if(!this.eligible())this.clearTimer();
 }
 /** Synchronous fence and abort; completion waits for the read port's cleanup. */
 async stop():Promise<void>{this.stopped=true;this.clearTimer();this.controller?.abort();await this.running;}
}
