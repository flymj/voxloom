import { expect,test } from "bun:test";
import { Database } from "bun:sqlite";
import { LoopStore } from "./store.ts";
import { queueChannelSteering } from "./channel-steering.ts";

test("authenticated human follow-ups are queued once and wake only their conversation",()=>{
 const store=new LoopStore(new Database(":memory:"));
 const a=store.start({conversationKey:"a",agentId:"agent",goal:"watch",source:{},sessionKey:"s",requestId:"r",now:0});
 store.wait(a.loopId,1,{wakeAt:60000,checkpoint:"x",summary:"x"},0);store.settle(a.loopId,1,"r",1);
 expect(queueChannelSteering(store,"other","m","hello",2)).toBeNull();
 expect(queueChannelSteering(store,"a","m","Investigate CI",2)?.loopId).toBe(a.loopId);
 expect(queueChannelSteering(store,"a","m","Investigate CI",2)?.loopId).toBe(a.loopId);
 expect(store.claimDue(2)?.loopId).toBe(a.loopId);
 expect(store.pendingSteering(a.loopId)).toEqual([{messageId:"m",text:"Investigate CI"}]);
});

test("running human follow-up coalesces an immediate next wake without duplicating revisions",()=>{
 const store=new LoopStore(new Database(":memory:"));
 const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
 const first=queueChannelSteering(store,"c","m","立即检查",1)!;
 const duplicate=queueChannelSteering(store,"c","m","立即检查",2)!;
 expect(duplicate.revision).toBe(first.revision);
 store.wait(loop.loopId,1,{wakeAt:120000,checkpoint:"done",summary:"waiting"},3);
 store.settle(loop.loopId,1,"r",4);
 expect(store.claimDue(4)?.generation).toBe(2);
 expect(store.pendingSteering(loop.loopId)).toEqual([{messageId:"m",text:"立即检查"}]);
});
