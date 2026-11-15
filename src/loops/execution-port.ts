import { loopArgsSchemas } from "./protocol.ts";
import { checkpointStateOf } from "./checkpoint-state.ts";
import { LoopStore, type LoopRecord } from "./store.ts";

export function loopView(loop: LoopRecord) {
  return {loopId:loop.loopId,goal:loop.goal,status:loop.status,revision:loop.revision,nextWakeAt:loop.nextWakeAt,summary:loop.summary,updatedAt:loop.updatedAt,
    ...(loop.checkpoint === null ? {} : {checkpoint:loop.checkpoint}), ...(loop.lastError === null ? {} : {lastError:loop.lastError}), resources:loop.resources, ...(loop.checkpointState === null ? {} : {checkpointState:loop.checkpointState})};
}
const empty=loopArgsSchemas.list;
const revision=loopArgsSchemas.pause;
const start=loopArgsSchemas.start;
const wait=loopArgsSchemas.wait;
const complete=loopArgsSchemas.complete;
export function createLoopExecutionPort(binding: {store:LoopStore; conversationKey:string; agentId:string; source:unknown; sessionKey:string; requestId:string; authorize:()=>boolean; now:()=>number; onStop?:(loop:LoopRecord)=>void}) {
  return { async invoke(operation:string,args:Record<string,unknown>, context:{toolCallId:string;signal:AbortSignal;deadlineAt:number|null}):Promise<Record<string,unknown>> {
    if (context.signal.aborted || (context.deadlineAt !== null && context.deadlineAt <= binding.now())) throw new Error("loop_unavailable");
    const now=binding.now();
    if (["start","wait","complete","resume"].includes(operation) && !binding.authorize()) throw new Error("loop_unavailable");
    const loops = () => binding.store.list(binding.conversationKey);
    const current = () => { const loop=loops().find(x => !["stopped","completed"].includes(x.status)); if (!loop) throw new Error("loop_not_found"); return loop; };
    const active = () => { const loop = loops().find(x => x.requestId === binding.requestId); if (!loop) throw new Error("loop_not_found"); return loop; };
    if (operation === "start") {
      const parsed=start.parse(args);
      const loop=binding.store.start({...binding,goal:parsed.goal,...(parsed.resources === undefined ? {} : {resources:parsed.resources}),now});
      return loopView(loop);
    }
    if (operation === "list") {empty.parse(args);return {loops:loops().map(loopView)};}
    if (operation === "state") {empty.parse(args);return {loop:loopView(current())};}
    if (operation === "wait") { const v=wait.parse(args), loop=active(); const wakeAt=binding.store.wait(loop.loopId,loop.generation,{wakeAt:v.wake_at ?? now+v.delay_seconds!*1000,checkpoint:v.checkpoint,summary:v.summary,state:checkpointStateOf(v)},now); return {wake_at:wakeAt}; }
    if (operation === "complete") {const v=complete.parse(args),loop=active();binding.store.complete(loop.loopId,loop.generation,v.summary,now);return {accepted:true};}
    if (operation === "pause" || operation === "resume" || operation === "stop") { const v=revision.parse(args); const loop=current(); const changed=binding.store.control(loop.loopId,v.expected_revision,operation,now); if (operation === "stop" && changed.status === "stopping") binding.onStop?.(changed); return {loop:loopView(changed)}; }
    throw new Error("loop_invalid_operation");
  }};
}
