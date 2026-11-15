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
 const running=store.start({conversationKey:"b",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r2",now:0});
 const stopping=store.control(running.loopId,running.revision,"stop",1);
 expect(()=>store.control(stopping.loopId,stopping.revision,"pause",2)).toThrow();
 expect(()=>store.control(stopping.loopId,stopping.revision,"resume",2)).toThrow();
});

test("an owner resume turns a blocked loop into an immediately due waiting loop and keeps its checkpoint and reason", () => {
 const store=new LoopStore(new Database(":memory:"));
 const loop=store.start({conversationKey:"a",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r1",now:0});
 store.wait(loop.loopId,1,{wakeAt:100_000,checkpoint:"cp1",summary:"sum1"},1); store.settle(loop.loopId,1,"r1",2);
 const claimed=store.claimDue(100_000)!;
 store.recoverUncertain(claimed.loopId,claimed.generation,claimed.requestId!,100_001);
 const blocked=store.get(loop.loopId)!;
 expect(blocked).toMatchObject({status:"blocked",lastError:"Run outcome requires reconciliation",resumedBlockReason:null});
 expect(()=>store.control(loop.loopId,blocked.revision-1,"resume",100_002)).toThrow("stale_revision");
 const resumed=store.control(loop.loopId,blocked.revision,"resume",100_002);
 expect(resumed).toMatchObject({status:"waiting",nextWakeAt:100_002,checkpoint:"cp1",summary:"sum1",goal:"g",revision:blocked.revision+1,
   lastError:"Run outcome requires reconciliation",resumedBlockReason:"Run outcome requires reconciliation"});
 // A deferred admission is not a settled cycle: the reason must still reach the next one.
 const again=store.claimDue(100_003)!;
 store.deferAdmission(again.loopId,again.generation,again.requestId!,100_004);
 expect(store.get(loop.loopId)?.resumedBlockReason).toBe("Run outcome requires reconciliation");
 const next=store.claimDue(100_005)!;
 expect(next.resumedBlockReason).toBe("Run outcome requires reconciliation");
 store.wait(next.loopId,next.generation,{wakeAt:200_000,checkpoint:"cp2",summary:"sum2"},100_006);
 expect(store.settle(next.loopId,next.generation,next.requestId!,100_007)).toMatchObject({status:"waiting",lastError:null,resumedBlockReason:null,checkpoint:"cp2"});
});

test("a blocked loop can still be stopped, and stopping drops the retained reason; other invalid resumes still throw", () => {
 const store=new LoopStore(new Database(":memory:"));
 const loop=store.start({conversationKey:"a",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r1",now:0});
 store.recoverUncertain(loop.loopId,1,"r1",1);
 const blocked=store.get(loop.loopId)!;
 const resumed=store.control(loop.loopId,blocked.revision,"resume",2);
 const stopped=store.control(loop.loopId,resumed.revision,"stop",3);
 expect(stopped).toMatchObject({status:"stopped",resumedBlockReason:null});
 expect(()=>store.control(loop.loopId,stopped.revision,"resume",4)).toThrow("terminal_loop");
 const running=store.start({conversationKey:"b",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r2",now:0});
 expect(()=>store.control(running.loopId,running.revision,"resume",1)).toThrow("invalid_transition");
 const waiting=store.createQueued({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",now:0});
 expect(()=>store.control(waiting.loopId,waiting.revision,"resume",1)).toThrow("invalid_transition");
});

test("a block after a resumed cycle replaces the retained reason, and a legacy database gains the column", () => {
 const db=new Database(":memory:");
 db.exec("CREATE TABLE agent_loops (loop_id TEXT PRIMARY KEY, conversation_key TEXT NOT NULL, agent_id TEXT NOT NULL, goal TEXT NOT NULL, resources TEXT NOT NULL, source TEXT NOT NULL, session_key TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL, request_id TEXT, next_wake_at INTEGER, summary TEXT NOT NULL, checkpoint TEXT, last_error TEXT, updated_at INTEGER NOT NULL, intent TEXT, wake_requested INTEGER NOT NULL DEFAULT 0)");
 const store=new LoopStore(db);
 const loop=store.start({conversationKey:"a",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r1",now:0});
 store.recoverUncertain(loop.loopId,1,"r1",1);
 store.control(loop.loopId,store.get(loop.loopId)!.revision,"resume",2);
 const next=store.claimDue(3)!;
 store.settle(next.loopId,next.generation,next.requestId!,4); // no intent: blocked again
 expect(store.get(loop.loopId)).toMatchObject({status:"blocked",lastError:"Run ended without a wait or completion intent",resumedBlockReason:null});
});

describe("block notice marker and structured checkpoint", () => {
  const blocked = (store: LoopStore, key = "k") => {
    const loop = store.start({ conversationKey: key, agentId: "a", goal: "g", source: {}, sessionKey: "s", requestId: `r-${key}`, now: 0 });
    store.block(loop.loopId, 1, `r-${key}`, "Run outcome requires reconciliation", 1);
    return store.get(loop.loopId)!;
  };
  test("a block is unnotified until marked once; a later block after resume is a new event", () => {
    const db = new Database(":memory:"), store = new LoopStore(db);
    const first = blocked(store);
    expect(store.unnotifiedBlocked().map(l => l.loopId)).toEqual([first.loopId]);
    expect(store.markBlockNotified(first.loopId, first.revision)).toBe(true);
    expect(store.markBlockNotified(first.loopId, first.revision)).toBe(false);
    expect(store.unnotifiedBlocked()).toEqual([]);
    store.control(first.loopId, first.revision, "resume", 2);
    expect(store.unnotifiedBlocked()).toEqual([]);
    const cycle = store.claimDue(3)!;
    store.block(cycle.loopId, cycle.generation, cycle.requestId!, "Execution authority revoked", 4);
    const again = store.get(first.loopId)!;
    expect(again.revision).toBeGreaterThan(first.revision);
    expect(store.unnotifiedBlocked()).toHaveLength(1);
    expect(store.markBlockNotified(first.loopId, first.revision)).toBe(false);
    expect(store.markBlockNotified(first.loopId, again.revision)).toBe(true);
  });
  test("two reconcilers: exactly one wins the marker, and a stale revision never marks", () => {
    const db = new Database(":memory:"), a = new LoopStore(db), b = new LoopStore(db);
    const loop = blocked(a);
    expect([a.markBlockNotified(loop.loopId, loop.revision), b.markBlockNotified(loop.loopId, loop.revision)].filter(Boolean)).toHaveLength(1);
    expect(a.markBlockNotified(loop.loopId, loop.revision - 1)).toBe(false);
  });
  test("loops blocked before the column existed are not announced after migration", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE agent_loops (loop_id TEXT PRIMARY KEY, conversation_key TEXT NOT NULL, agent_id TEXT NOT NULL, goal TEXT NOT NULL, resources TEXT NOT NULL, source TEXT NOT NULL, session_key TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL, request_id TEXT, next_wake_at INTEGER, summary TEXT NOT NULL, checkpoint TEXT, last_error TEXT, updated_at INTEGER NOT NULL, intent TEXT, wake_requested INTEGER NOT NULL DEFAULT 0)");
    db.exec("INSERT INTO agent_loops VALUES('old','k','a','g','[]','{}','s','blocked',5,2,NULL,NULL,'',NULL,'x',0,NULL,0)");
    const store = new LoopStore(db);
    expect(store.unnotifiedBlocked()).toEqual([]);
    expect(store.get("old")!.checkpointState).toBeNull();
  });
  test("structured checkpoint is replaced on each wait, kept across block and resume, and never leaks from a bare wait", () => {
    const db = new Database(":memory:"), store = new LoopStore(db);
    const loop = store.start({ conversationKey: "k", agentId: "a", goal: "g", source: {}, sessionKey: "s", requestId: "r1", now: 0 });
    store.wait(loop.loopId, 1, { wakeAt: 100_000, checkpoint: "c1", summary: "s", state: { done: ["a"], remaining: ["b"], artifacts: [], unconfirmed: ["mail"] } }, 1);
    store.settle(loop.loopId, 1, "r1", 2);
    expect(new LoopStore(db).get(loop.loopId)!.checkpointState).toEqual({ done: ["a"], remaining: ["b"], artifacts: [], unconfirmed: ["mail"] });
    const c2 = store.claimDue(200_000)!;
    store.block(c2.loopId, c2.generation, c2.requestId!, "Run outcome requires reconciliation", 200_001);
    expect(store.get(loop.loopId)!.checkpointState?.unconfirmed).toEqual(["mail"]);
    store.control(loop.loopId, store.get(loop.loopId)!.revision, "resume", 200_002);
    expect(store.get(loop.loopId)!.checkpointState?.unconfirmed).toEqual(["mail"]);
    const c3 = store.claimDue(200_003)!;
    store.wait(c3.loopId, c3.generation, { wakeAt: 400_000, checkpoint: "c3", summary: "s" }, 200_004);
    store.settle(c3.loopId, c3.generation, c3.requestId!, 200_005);
    expect(store.get(loop.loopId)!.checkpointState).toBeNull();
    const c4 = store.claimDue(500_000)!;
    store.complete(c4.loopId, c4.generation, "done", 500_001);
    store.settle(c4.loopId, c4.generation, c4.requestId!, 500_002);
    expect(store.get(loop.loopId)!.status).toBe("completed");
  });
});
