import type {TwinIdentity} from './model.ts';
import type {TwinDwsPort,TwinTransportRecord} from './dws-port.ts';
import type {TwinListenerStatus} from './listener.ts';
type Message=Extract<TwinTransportRecord,{type:'message'|'mention'}>;
/** One physical subscription set for an identity; demand is the union of instance bindings. */
export class SharedTwinListener {
 private groups:string[]=[];private controller:AbortController|null=null;private task:Promise<void>|null=null;private epoch=0;private stopping=false;private held=false;
 private state:TwinListenerStatus={state:'stopped'};private lastEventAt:number|undefined;
 constructor(private readonly identity:TwinIdentity,private readonly port:Pick<TwinDwsPort,'listen'>,private readonly demand:()=>readonly string[],private readonly ingest:(event:Message)=>Promise<void>|void) {}
 get cleanupPending():boolean{return this.held;}
 status():TwinListenerStatus{return {...this.state,...(this.lastEventAt===undefined?{}:{lastEventAt:this.lastEventAt})};}
 async reconcile():Promise<void> {
  if(this.stopping)return;
  if(this.held)throw Error('cleanup_pending');
  const groups=[...new Set(this.demand())].sort();
  if(this.controller && !this.controller.signal.aborted && JSON.stringify(groups)===JSON.stringify(this.groups))return;
  const epoch=++this.epoch,previous=this.controller,task=this.task;previous?.abort();if(task)await task;
  if(this.stopping || epoch!==this.epoch)return;
  if(this.held)throw Error('cleanup_pending');
  this.controller=null;this.task=null;this.groups=groups;if(!groups.length){this.state={state:'stopped'};return;}
  this.state={state:'connecting',coverage:'uncertain'};
  const controller=new AbortController();this.controller=controller;
  this.task=this.run(groups,controller.signal).finally(()=>{if(this.controller===controller){this.controller=null;this.task=null;}});
 }
 private async run(groups:string[],signal:AbortSignal):Promise<void> {
  while(!signal.aborted && !this.held){
   try{for await(const record of this.port.listen(this.identity,groups,signal)){
    if(signal.aborted)break;
    if(record.type==='ready'){this.state={state:'ready',coverage:'uncertain'};continue;}
    if(record.type==='error'){this.state={state:'degraded',reason:record.reason,coverage:'uncertain'};if(record.retryable===false){this.held=true;return;}continue;}
    this.lastEventAt=Date.now();
    if(groups.includes(record.conversationId) && this.demand().includes(record.conversationId))await this.ingest(record);
   }}catch(error){if(this.held)return;if(error instanceof Error && error.message==='cleanup_pending'){this.held=true;this.state={state:'degraded',reason:'cleanup_pending',coverage:'uncertain'};return;}if(signal.aborted)return;this.state={state:'degraded',reason:'listener_error',coverage:'uncertain'};}
   if(!signal.aborted && this.state.state==='ready')this.state={state:'degraded',reason:'coverage_uncertain_stream_closed',coverage:'uncertain'};
   if(!signal.aborted)await new Promise<void>(resolve=>{const timer=setTimeout(done,1000);function done(){clearTimeout(timer);signal.removeEventListener('abort',done);resolve();}signal.addEventListener('abort',done,{once:true});if(signal.aborted)done();});
  }
 }
 async stop():Promise<void>{this.stopping=true;++this.epoch;this.controller?.abort();if(this.task)await this.task;this.controller=null;this.task=null;this.groups=[];if(this.held)throw Error('cleanup_pending');this.state={state:'stopped'};}
}
