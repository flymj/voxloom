import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { LoopStore } from "./store.ts";
import { createLoopExecutionPort } from "./execution-port.ts";

test("model loop tools bind to the originating conversation and cannot select another loop", async () => {
  const store = new LoopStore(new Database(":memory:"));
  const first = createLoopExecutionPort({store,conversationKey:"group-1",agentId:"a",source:{identity:"shared"},sessionKey:"s1",requestId:"r1",authorize:()=>true,now:()=>0});
  const other = createLoopExecutionPort({store,conversationKey:"group-2",agentId:"a",source:{identity:"shared"},sessionKey:"s2",requestId:"r2",authorize:()=>true,now:()=>0});
  const context = {toolCallId:"call",signal:new AbortController().signal,deadlineAt:null};
  const created = await first.invoke("start",{goal:"watch"},context);
  expect((await other.invoke("list",{},context)).loops).toEqual([]);
  await expect(other.invoke("stop",{loopId:created.loopId,expected_revision:1},context)).rejects.toThrow();
  expect(store.get(created.loopId as string)?.status).toBe("running");
});

test("revoked capability cannot start a loop", async () => {
  const store = new LoopStore(new Database(":memory:"));
  const port = createLoopExecutionPort({store,conversationKey:"c",agentId:"a",source:{},sessionKey:"s",requestId:"r",authorize:()=>false,now:()=>0});
  await expect(port.invoke("start",{goal:"watch"},{toolCallId:"x",signal:new AbortController().signal,deadlineAt:null})).rejects.toThrow();
  expect(store.list("c")).toEqual([]);
});

test("a later authorized run can resume its paused loop but cannot settle another run", async () => {
  const store = new LoopStore(new Database(":memory:"));
  const loop = store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"first",now:0});
  store.control(loop.loopId,1,"pause",1);store.settle(loop.loopId,1,"first",2);
  const port = createLoopExecutionPort({store,conversationKey:"c",agentId:"a",source:{},sessionKey:"s",requestId:"later",authorize:()=>true,now:()=>3});
  const ctx={toolCallId:"x",signal:new AbortController().signal,deadlineAt:null};
  const resumed=await port.invoke("resume",{expected_revision:3},ctx);
  expect((resumed.loop as {status:string}).status).toBe("waiting");
  await expect(port.invoke("wait",{wake_at:30000,checkpoint:"x",summary:"x"},ctx)).rejects.toThrow();
});

test("a model stop request invokes the host cancellation of its running cycle",async()=>{
 const store=new LoopStore(new Database(":memory:"));
 store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
 let stopped=false;
 const port=createLoopExecutionPort({store,conversationKey:"c",agentId:"a",source:{},sessionKey:"s",requestId:"r",authorize:()=>true,now:()=>1,onStop:()=>{stopped=true;}});
 await port.invoke("stop",{expected_revision:1},{toolCallId:"x",signal:new AbortController().signal,deadlineAt:null});
 expect(stopped).toBe(true);
});

test("a structured wait is stored with the loop and shown read-only in the view", async () => {
  const store = new LoopStore(new Database(":memory:"));
  const loop = store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
  const port = createLoopExecutionPort({store,conversationKey:"c",agentId:"a",source:{},sessionKey:"s",requestId:"r",authorize:()=>true,now:()=>1});
  const ctx={toolCallId:"x",signal:new AbortController().signal,deadlineAt:null};
  await port.invoke("wait",{delay_seconds:60,checkpoint:"c",summary:"s",remaining:["next"],unconfirmed:["sent mail"]},ctx);
  store.settle(loop.loopId,1,"r",2);
  const state=(await port.invoke("state",{},ctx)).loop as {checkpointState:{remaining:string[];unconfirmed:string[]}};
  expect(state.checkpointState).toMatchObject({remaining:["next"],unconfirmed:["sent mail"]});
});
