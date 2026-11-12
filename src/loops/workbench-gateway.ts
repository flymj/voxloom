import { AccountHttpError } from '../accounts/http.ts';
import { loopView } from './execution-port.ts';
import type { LoopStore, LoopRecord } from './store.ts';
import type { LoopCommand, LoopOnlyCommand } from './workbench-transport.ts';
export interface ResolvedWorkbenchLoopSource {key:string;enabled:boolean;allowed():boolean; anchor?:unknown}
export function createWorkbenchLoopGateway(options:{
  store:LoopStore;
  resolve(command:LoopOnlyCommand):Promise<ResolvedWorkbenchLoopSource>;
  reserve(source:ResolvedWorkbenchLoopSource, command:Extract<LoopCommand,{action:'create'}>, current:()=>boolean):Promise<ReturnType<typeof loopView>>;
  cancel(loop:LoopRecord):Promise<void>;
  allowLoop?(loop:LoopRecord, source:ResolvedWorkbenchLoopSource, command:LoopOnlyCommand):boolean;
}) {
  const missing=()=>new AccountHttpError(404,'not_found','Not found.');
  return async (command:LoopOnlyCommand,current:()=>boolean):Promise<Record<string,unknown>> => {
    const source=await options.resolve(command), valid=()=>current() && source.allowed();
    if(!valid()) throw missing();
    const visible=(row:LoopRecord)=>options.allowLoop?.(row,source,command) ?? true;
    if(command.action==='list') return {loops:options.store.list(source.key).filter(visible).map(loopView),enabled:source.enabled};
    if(command.action==='create') {
      if(!source.enabled) throw new AccountHttpError(403,'loop_disabled','Continuous tasks are disabled.');
      return {loop:await options.reserve(source,command,valid)};
    }
    const row=options.store.get(command.loopId);
    if(!row||row.conversationKey!==source.key||!visible(row)||!valid()) throw missing();
    if(row.revision!==command.expectedRevision) throw new AccountHttpError(409,'revision_conflict','The task changed; reload and try again.');
    if(command.action==='resume'&&!source.enabled) throw new AccountHttpError(403,'loop_disabled','Continuous tasks are disabled.');
    let result:LoopRecord;
    try {result=options.store.control(row.loopId,command.expectedRevision,command.action,Date.now());}
    catch {throw new AccountHttpError(409,'invalid_transition','The task changed; reload and try again.');}
    if(command.action==='stop'&&result.status==='stopping'&&result.requestId) await options.cancel(result);
    return {loop:loopView(result)};
  };
}

import type { WorkbenchLoopTransport } from './workbench-transport.ts';
import type { ChannelTaskLedger, IntakeView, SubmitIntakeInput } from '../accounts/personal-tools/channel-ledger.ts';
import type { ChannelTaskCoordinator } from '../accounts/personal-tools/channel-coordinator.ts';
import type { PersonalToolsService } from '../accounts/personal-tools/service.ts';
import type { WorkbenchRooms } from '../channels/workbench/rooms.ts';
import type { WorkbenchGroupSharing } from '../channels/workbench/group-sharing.ts';
import type { Registry } from '../storage/registry.ts';
import type { VoxLoomPaths } from '../config/paths.ts';
import { resolveWorkbenchLoopSource } from './workbench-source.ts';
import { loadTenantAgentDefinition } from '../accounts/personal-tools/agent-run.ts';
import type { AgentCatalog } from '../accounts/agent-catalog.ts';
import { runActivityCommand } from '../channels/workbench/activity.ts';

/** Console root owns the only consumer and the business store. */
export function startWorkbenchLoopConsumer(o:{transport:WorkbenchLoopTransport;ledger:ChannelTaskLedger;coordinator:ChannelTaskCoordinator;service:PersonalToolsService;rooms:WorkbenchRooms;sharing:WorkbenchGroupSharing;catalog:Pick<AgentCatalog,'get'>;registry:Registry;paths:VoxLoomPaths}) {
  const store=o.service.loops(); let stopped=false,busy=false;
  const principal=(loop:LoopRecord)=>{const source=loop.source as {request?:{userId?:string}};return source.request?.userId ?? null;};
  const sourceIntake=(loop:LoopRecord):IntakeView|null=>{const source=loop.source as {intake?:IntakeView;request?:{requestId?:string}};return source.request?.requestId ? o.ledger.findIntakeByRequest(source.request.requestId) : source.intake ?? null;};
  const cancel=async (loop:LoopRecord)=>{const id=principal(loop);if(id&&loop.requestId)await o.service.cancelTask(id,loop.requestId);};
  const gateway=createWorkbenchLoopGateway({store,resolve:async c=>resolveWorkbenchLoopSource(o.paths,o.registry,o.sharing,c),
    reserve:async (source,c,current)=>{const anchor=o.ledger.registerLoopAnchor(source.anchor as SubmitIntakeInput);return o.coordinator.reserveWorkbenchLoop(anchor,c.accountId,c.goal,c.resources,current);},cancel,
    allowLoop:(row,source,c)=>{const anchor=sourceIntake(row), present=source.anchor as SubmitIntakeInput;
      if(!anchor || anchor.sender.subjectId!==c.accountId || anchor.connectionId!==present.connectionId || anchor.installationId!==present.installationId || anchor.conversationId!==present.conversationId || anchor.agentOwnerId!==present.agentOwnerId || anchor.agentId!==present.agentId) return false;
      const before=anchor.capabilitySource, now=present.capabilitySource ?? null;
      return before===null ? now===null : now!==null && before.accountId===now.accountId && before.bindingEpoch===now.bindingEpoch && JSON.stringify([...before.pluginIds].sort())===JSON.stringify([...now.pluginIds].sort());
    }});
  const execute=async(c:LoopCommand,current:()=>boolean):Promise<Record<string,unknown>>=>{
    if(c.action==='activity'||c.action==='activity_cancel') return runActivityCommand({service:o.service,catalog:o.catalog,rooms:o.rooms,sharing:o.sharing},c);
    if(c.action==='consult_revoked') return {cancelled:await o.service.cancelConsultedRuns(c.accountId,{ownerAccountId:c.leadOwnerId,agentId:c.leadAgentId},new Set(c.allowed))};
    if(c.action==='records') return {records:o.service.agentRecords(c.refs)};
    if(!c.conversationId.startsWith('room:')) return gateway(c,current);
    const account=o.registry.accounts().getSessionByDigest(c.sessionDigest);
    if(!account || account.userId!==c.accountId || !current())throw new AccountHttpError(404,'not_found','Not found.');
    const room=o.rooms.entries(c.accountId,c.connectionId).find(row=>row.conversationId===c.conversationId);
    if(!room)throw new AccountHttpError(404,'not_found','Not found.');
    if(c.action==='create') {
      const input=o.rooms.loopAnchor(account,c.connectionId,c.conversationId,c.goal), anchor=o.ledger.registerLoopAnchor(input);
      const valid=()=>current() && o.registry.accounts().getSessionByDigest(c.sessionDigest)?.userId===c.accountId && o.rooms.canAccessLoop(c.accountId,c.conversationId,anchor);
      if(!valid())throw new AccountHttpError(404,'not_found','Not found.');
      return {loop:await o.coordinator.reserveWorkbenchLoop(anchor,c.accountId,c.goal,c.resources,valid)};
    }
    const eligible=(loop:LoopRecord)=>{const anchor=sourceIntake(loop);return anchor!==null && o.rooms.canAccessLoop(c.accountId,c.conversationId,anchor);};
    if(c.action==='list') {
      const enabled=room.agentRefs.some(ref=>{const agent=loadTenantAgentDefinition(o.paths,{...ref,revision:0});return agent?.enabled===true && agent.kind==='local' && agent.continuousTask.enabled;});
      return {loops:store.all().filter(eligible).map(loopView),enabled};
    }
    const row=store.get(c.loopId), anchor=row && sourceIntake(row);
    if(!row||!anchor||anchor.sender.subjectId!==c.accountId||!eligible(row)||!current())throw new AccountHttpError(404,'not_found','Not found.');
    if(row.revision!==c.expectedRevision)throw new AccountHttpError(409,'revision_conflict','The task changed; reload and try again.');
    if(c.action==='resume') {const agent=loadTenantAgentDefinition(o.paths,{ownerAccountId:anchor.agentOwnerId,agentId:anchor.agentId,revision:0});if(!agent?.enabled||!agent.continuousTask.enabled)throw new AccountHttpError(403,'loop_disabled','Continuous tasks are disabled.');}
    let updated:LoopRecord;try{updated=store.control(row.loopId,c.expectedRevision,c.action,Date.now());}catch{throw new AccountHttpError(409,'invalid_transition','The task changed; reload and try again.');}
    if(c.action==='stop'&&updated.status==='stopping'&&updated.requestId)await cancel(updated);
    return {loop:loopView(updated)};
  };
  const tick=async()=>{
    if(stopped||busy)return;busy=true;
    try {
      const claim=o.transport.claim(Date.now());if(!claim)return;
      const current=()=>!stopped&&o.transport.valid(claim.id,claim.generation,Date.now()) && o.registry.accounts().getSessionByDigest(claim.command.sessionDigest)?.userId===claim.command.accountId;
      try{const result=await execute(claim.command,current);if(current())o.transport.finish(claim.id,claim.generation,{result},Date.now());}
      catch(error){const e=error instanceof AccountHttpError ? error : new AccountHttpError(error instanceof Error && error.message==='loop_exists'?409:503,error instanceof Error && error.message==='loop_exists'?'loop_exists':'loop_unavailable','Continuous task unavailable.');
        if(current())o.transport.finish(claim.id,claim.generation,{error:{status:e.status,code:e.code,message:e.message}},Date.now());}
    } finally {busy=false;}
  };
  const timer=setInterval(()=>{void tick().catch(()=>{});},25);timer.unref?.();
  return {tick,stop:async()=>{stopped=true;clearInterval(timer);while(busy)await Bun.sleep(5);}};
}
