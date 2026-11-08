import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { LoopStore } from "./store.ts";

describe("durable loop store", () => {
  test("retained steering binds exact Loop revision and immutable source across replay", () => {
    const db = new Database(":memory:"), store = new LoopStore(db);
    try {
      const loop=store.start({conversationKey:"lane",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"cycle",now:0});
      store.wait(loop.loopId,1,{wakeAt:100,checkpoint:"x",summary:"x"},1); store.settle(loop.loopId,1,"cycle",2);
      const sleeping=store.get(loop.loopId)!;
      expect(store.lastCycleRequestId(loop.loopId)).toBe("cycle");
      const claimed=store.claimDue(100_000)!;
      store.deferAdmission(claimed.loopId,claimed.generation,claimed.requestId!,100_001);
      expect(store.lastCycleRequestId(loop.loopId)).toBe("cycle");
      const snapshot=store.get(loop.loopId)!;
      expect(store.steerAndWakeExact(loop.loopId,sleeping.revision-1,"m","A",3)).toBeNull();
      const accepted=store.steerAndWakeExact(loop.loopId,snapshot.revision,"m","A",100_002)!;
      expect(accepted.revision).toBe(snapshot.revision+1);
      expect(store.steerAndWakeExact(loop.loopId,snapshot.revision,"m","A",100_003)?.revision).toBe(accepted.revision);
      expect(()=>store.steerAndWakeExact(loop.loopId,sleeping.revision,"m","changed",4)).toThrow();
      store.control(loop.loopId,accepted.revision,"stop",5);
      const replacement=store.createQueued({conversationKey:"lane",agentId:"a",goal:"new",source:{},sessionKey:"s",now:6});
      expect(store.steerAndWakeExact(loop.loopId,accepted.revision,"new-message","B",7)).toBeNull();
      expect(store.get(replacement.loopId)?.revision).toBe(1);
    } finally {db.close();}
  });
  test("hands the originating run off only after it settles, and persists a minimum wait", () => {
    const db = new Database(":memory:");
    const store = new LoopStore(db);
    const loop = store.start({ conversationKey: "group-a", agentId: "agent", goal: "Track issues", source: { principal: "shared" }, sessionKey: "session", requestId: "request-1", now: 1000 });
    expect(store.start({ conversationKey: "group-a", agentId: "agent", goal: "Track issues", source: { principal: "shared" }, sessionKey: "session", requestId: "request-1", now: 1000 }).loopId).toBe(loop.loopId);
    expect(() => store.start({ conversationKey: "group-a", agentId: "agent", goal: "Other", source: {}, sessionKey: "s", requestId: "other", now: 1000 })).toThrow();
    expect(store.wait(loop.loopId, 1, { wakeAt: 2000, checkpoint: "checked", summary: "No changes" }, 1000)).toBe(16000);
    expect(store.claimDue(20000)).toBeNull();
    store.settle(loop.loopId, 1, "request-1", 20000);
    const reopened = new LoopStore(db);
    expect(reopened.get(loop.loopId)?.checkpoint).toBe("checked");
    const cycle = reopened.claimDue(20000)!;
    expect(cycle.generation).toBe(2);
    expect(reopened.claimDue(20000)).toBeNull();
  });

  test("fences stale settlement and persists steering across restart", () => {
    const db = new Database(":memory:");
    const store = new LoopStore(db);
    const loop = store.start({ conversationKey: "c", agentId: "a", goal: "g", source: {}, sessionKey: "s", requestId: "r", now: 1 });
    store.steer(loop.loopId, "message-1", "Please inspect CI", 2);
    store.steer(loop.loopId, "message-1", "Please inspect CI", 2);
    expect(new LoopStore(db).pendingSteering(loop.loopId)).toEqual([{ messageId: "message-1", text: "Please inspect CI" }]);
    const paused = store.control(loop.loopId, loop.revision, "pause", 3);
    expect(paused.status).toBe("pausing");
    expect(() => store.wait(loop.loopId, 1, { wakeAt: 10000, checkpoint: "old", summary: "old" }, 4)).toThrow();
    store.settle(loop.loopId, 1, "r", 5);
    expect(store.get(loop.loopId)?.status).toBe("paused");
  });
});

test("restart never replays an uncertain running cycle", () => {
  const db = new Database(":memory:");
  const store = new LoopStore(db);
  const loop = store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
  const reopened = new LoopStore(db);
  reopened.recoverUncertain(loop.loopId,1,"r",100);
  expect(reopened.claimDue(100000)).toBeNull();
  expect(reopened.get(loop.loopId)?.status).toBe("blocked");
  expect(reopened.get(loop.loopId)?.lastError).toContain("reconciliation");
  expect(() => reopened.settle(loop.loopId,1,"r",101)).toThrow();
});

test("wake while running is coalesced and the next cycle gets each human follow-up once", () => {
  const db = new Database(":memory:");
  const store = new LoopStore(db);
  const loop = store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
  store.steer(loop.loopId,"m","Investigate CI",1);
  store.control(loop.loopId,loop.revision,"wake",2);
  store.wait(loop.loopId,1,{wakeAt:60000,checkpoint:"saved",summary:"waiting"},3);
  store.settle(loop.loopId,1,"r",4);
  const cycle=store.claimDue(4)!;
  expect(cycle.generation).toBe(2);
  expect(store.takeSteering(loop.loopId,cycle.generation)).toEqual([{messageId:"m",text:"Investigate CI"}]);
  expect(store.takeSteering(loop.loopId,cycle.generation)).toEqual([{messageId:"m",text:"Investigate CI"}]);
});

test("acknowledging a cycle only consumes the steering it actually received", () => {
  const db = new Database(":memory:");
  const store = new LoopStore(db);
  const loop = store.start({ conversationKey: "c", agentId: "a", goal: "g", source: {}, sessionKey: "s", requestId: "r", now: 0 });
  store.steer(loop.loopId, "first", "Read CI", 1);
  const delivered = store.pendingSteering(loop.loopId);
  store.steer(loop.loopId, "later", "Also read tests", 2);
  store.complete(loop.loopId, 1, "done", 3);
  store.settle(loop.loopId, 1, "r", 4);
  store.acknowledgeSteering(loop.loopId, 1, delivered.map(item => item.messageId));
  expect(store.pendingSteering(loop.loopId)).toEqual([{ messageId: "later", text: "Also read tests" }]);
  db.close();
});

test("explicit human creation reserves a queued loop and its first cycle exactly once",()=>{
  const store=new LoopStore(new Database(":memory:"));
  const loop=store.createQueued({conversationKey:"c",agentId:"a",goal:"watch",source:{intakeId:"human"},sessionKey:"s",now:0});
  expect(loop.status).toBe("waiting");
  expect(loop.nextWakeAt).toBe(0);
  expect(store.claimDue(0)?.generation).toBe(1);
  expect(store.claimDue(0)).toBeNull();
});

test("pause during terminal handoff preserves the last staged checkpoint",()=>{
  const store=new LoopStore(new Database(":memory:"));
  const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
  store.wait(loop.loopId,1,{wakeAt:30000,checkpoint:"completed investigation",summary:"waiting"},1);
  store.control(loop.loopId,loop.revision,"pause",2);
  const paused=store.settle(loop.loopId,1,"r",3);
  expect(paused.status).toBe("paused");
  expect(paused.checkpoint).toBe("completed investigation");
});

test("pause cannot turn an uncertain or stopping run into a resumable loop",()=>{
 const store=new LoopStore(new Database(":memory:"));
 const blocked=store.start({conversationKey:"a",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r1",now:0});
 store.recoverUncertain(blocked.loopId,1,"r1",1);
 const current=store.get(blocked.loopId)!;
 expect(()=>store.control(current.loopId,current.revision,"pause",2)).toThrow();
 expect(()=>store.control(current.loopId,current.revision,"resume",2)).toThrow();
 const running=store.start({conversationKey:"b",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r2",now:0});
 const stopping=store.control(running.loopId,running.revision,"stop",1);
 expect(()=>store.control(stopping.loopId,stopping.revision,"pause",2)).toThrow();
 expect(()=>store.control(stopping.loopId,stopping.revision,"resume",2)).toThrow();
});
