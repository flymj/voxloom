import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { LoopStore } from "./store.ts";
import { LoopScheduler } from "./scheduler.ts";

test("queued user work defers its loop without revoking it or starving another lane", async () => {
 const db = new Database(":memory:"), store = new LoopStore(db);
 try {
  const a = store.createQueued({conversationKey:"a",agentId:"a",goal:"g",source:{},sessionKey:"s",now:0});
  const b = store.createQueued({conversationKey:"b",agentId:"a",goal:"g",source:{},sessionKey:"s",now:1});
  let busy = true; const admitted: string[] = [];
  const scheduler = new LoopScheduler(store, {authorize:async()=>true, ready:async loop=>loop.loopId !== a.loopId || !busy, admit:async loop=>{admitted.push(loop.loopId);} });
  await scheduler.tick(2);
  expect(admitted).toEqual([b.loopId]);
  expect(store.get(a.loopId)).toMatchObject({status:"waiting",generation:0,requestId:null,lastError:null});
  busy = false; await scheduler.tick(3);
  expect(admitted).toEqual([b.loopId,a.loopId]);
 } finally {db.close();}
});
test("arrivals during readiness await and before admission yield without blocking a Loop", async () => {
 const db = new Database(":memory:"),store=new LoopStore(db);
 try {
  const loop=store.createQueued({conversationKey:"a",agentId:"a",goal:"g",source:{},sessionKey:"s",now:0});
  let canClaim=false, admitted=0, yieldAdmission=true;
  const scheduler=new LoopScheduler(store,{authorize:async()=>true,ready:async()=>true,canClaimNow:()=>canClaim,admit:async()=>{admitted++;if(yieldAdmission)throw new Error("loop_yield_user_work");}});
  expect(await scheduler.tick(1)).toBe(false);expect(store.get(loop.loopId)?.generation).toBe(0);
  canClaim=true;expect(await scheduler.tick(2)).toBe(false);
  expect(store.get(loop.loopId)).toMatchObject({status:"waiting",requestId:null,lastError:null});
  yieldAdmission=false;expect(await scheduler.tick(3)).toBe(true);expect(admitted).toBe(2);
 } finally {db.close();}
});

test("idle ticks and busy heartbeats write only when the lease needs refreshing", async () => {
  const db = new Database(":memory:");
  try {
    const store = new LoopStore(db);
    const scheduler = new LoopScheduler(store, { authorize: async () => true, admit: async () => {} });
    scheduler.recover(0);
    const changes = () => db.query("SELECT total_changes() AS count").get();
    const before = changes();
    await scheduler.tick(1_000);
    expect(changes()).toEqual(before);
    expect(store.renewScheduler("other", 2_000, 30_000)).toBe(false);
    await scheduler.tick(10_000);
    expect(changes()).not.toEqual(before);
    const refreshed = changes();
    await scheduler.tick(11_000);
    expect(changes()).toEqual(refreshed);
  } finally { db.close(); }
});

test("scheduler admits one real run and leaves settlement to its terminal boundary", async () => {
  const store = new LoopStore(new Database(":memory:"));
  const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
  store.wait(loop.loopId,1,{wakeAt:1,checkpoint:"old",summary:"none"},0);store.settle(loop.loopId,1,"r",1);
  let admitted:string[]=[];
  const scheduler=new LoopScheduler(store,{authorize:async()=>true,admit:async cycle=>{admitted.push(cycle.requestId!);}});
  await scheduler.tick(15000);await scheduler.tick(15000);
  expect(admitted).toHaveLength(1);
  expect(store.get(loop.loopId)?.status).toBe("running");
  expect(store.get(loop.loopId)?.requestId).toBe(admitted[0]);
});

test("revoked capability pauses a sleeping loop before its next wake", async () => {
  const store=new LoopStore(new Database(":memory:"));
  const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
  store.wait(loop.loopId,1,{wakeAt:100000,checkpoint:"x",summary:"x"},0);store.settle(loop.loopId,1,"r",1);
  const scheduler=new LoopScheduler(store,{authorize:async()=>false,admit:async()=>{throw new Error("unexpected");}});
  await scheduler.tick(2);
  expect(store.get(loop.loopId)?.status).toBe("paused");
  expect(store.get(loop.loopId)?.lastError).toBe("Execution authority revoked");
});

test("startup fences a pre-existing uncertain run instead of replaying it",()=>{
  const store=new LoopStore(new Database(":memory:"));
  const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:0});
  const scheduler=new LoopScheduler(store,{authorize:async()=>true,admit:async()=>{}});
  scheduler.recover(100);
  expect(store.get(loop.loopId)?.status).toBe("blocked");
  expect(store.get(loop.loopId)?.lastError).toContain("reconciliation");
});

test("shutdown waits for an admitted cycle to finish its parent-side handoff",async()=>{
 const store=new LoopStore(new Database(":memory:"));
 const loop=store.createQueued({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",now:0});
 const started=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
 const scheduler=new LoopScheduler(store,{authorize:async()=>true,admit:async()=>{started.resolve();await release.promise;}});
 const tick=scheduler.tick(0);await started.promise;
 let stopped=false;const stop=scheduler.stop().then(()=>{stopped=true;});
 await Promise.resolve();expect(stopped).toBe(false);
 release.resolve();await Promise.all([tick,stop]);
 expect(stopped).toBe(true);expect(store.get(loop.loopId)?.status).toBe("running");
});

test("another live scheduler cannot fence a running cycle; expired owner takeover blocks uncertain work",()=>{
 const root=import.meta.dir + "/.loop-lease-test-"+crypto.randomUUID()+".sqlite";
 const a=new Database(root), b=new Database(root);
 try {
  const first=new LoopStore(a), second=new LoopStore(b);
  const s1=new LoopScheduler(first,{authorize:async()=>true,admit:async()=>{}});
  const s2=new LoopScheduler(second,{authorize:async()=>true,admit:async()=>{}});
  s1.recover(0);
  const loop=first.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:1});
  s2.recover(2);
  expect(second.get(loop.loopId)?.status).toBe("running");
  s2.recover(30001);
  expect(second.get(loop.loopId)?.status).toBe("blocked");
  expect(()=>first.settle(loop.loopId,1,"r",30002)).toThrow();
 } finally {a.close();b.close();require("node:fs").rmSync(root,{force:true});}
});

test("takeover leaves a cycle whose task is durably parked on a question, and still blocks one that is not",()=>{
 const root=import.meta.dir + "/.loop-parked-test-"+crypto.randomUUID()+".sqlite";
 const a=new Database(root), b=new Database(root);
 try {
  const first=new LoopStore(a), second=new LoopStore(b);
  const s1=new LoopScheduler(first,{authorize:async()=>true,admit:async()=>{}});
  s1.recover(0);
  const parked=first.start({conversationKey:"parked",agentId:"a",goal:"g",source:{},sessionKey:"s1",requestId:"r-parked",now:1});
  const lost=first.start({conversationKey:"lost",agentId:"a",goal:"g",source:{},sessionKey:"s2",requestId:"r-lost",now:1});
  const s2=new LoopScheduler(second,{authorize:async()=>true,admit:async()=>{},parked:loop=>loop.requestId==="r-parked"});
  s2.recover(30001);
  expect(second.get(parked.loopId)?.status).toBe("running");
  expect(second.get(lost.loopId)?.status).toBe("blocked");
 } finally {a.close();b.close();require("node:fs").rmSync(root,{force:true});}
});

test("an expired owner cannot silently renew an old running cycle",()=>{
 const store=new LoopStore(new Database(":memory:"));
 const scheduler=new LoopScheduler(store,{authorize:async()=>true,admit:async()=>{}});
 scheduler.recover(0);
 const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:1});
 scheduler.recover(30001);
 expect(store.get(loop.loopId)?.status).toBe("blocked");
});

test("a takeover blocks, the scheduler never resumes it, and an explicit resume makes it claimable", async () => {
 const store=new LoopStore(new Database(":memory:"));
 const admitted:string[]=[];
 const scheduler=new LoopScheduler(store,{authorize:async()=>true,admit:async loop=>{admitted.push(loop.loopId);}});
 scheduler.recover(0);
 const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:1});
 scheduler.recover(30001);
 expect(store.get(loop.loopId)?.status).toBe("blocked");
 for (const t of [30002,60_000,200_000]) expect(await scheduler.tick(t)).toBe(false);
 expect(admitted).toEqual([]);
 expect(store.get(loop.loopId)?.status).toBe("blocked");
 store.control(loop.loopId,store.get(loop.loopId)!.revision,"resume",200_001);
 expect(await scheduler.tick(200_002)).toBe(true);
 expect(admitted).toEqual([loop.loopId]);
});

test("a resumed loop whose authority is still revoked is paused, not run", async () => {
 const store=new LoopStore(new Database(":memory:"));
 let admitted=0;
 const scheduler=new LoopScheduler(store,{authorize:async()=>false,admit:async()=>{admitted++;}});
 const loop=store.start({conversationKey:"c",agentId:"a",goal:"g",source:{},sessionKey:"s",requestId:"r",now:1});
 store.recoverUncertain(loop.loopId,1,"r",2);
 store.control(loop.loopId,store.get(loop.loopId)!.revision,"resume",3);
 await scheduler.tick(4);
 expect(admitted).toBe(0);
 expect(store.get(loop.loopId)).toMatchObject({status:"paused",lastError:"Execution authority revoked"});
});

test("a scheduler started under a previous process's live lease is not fenced, claims nothing until the lease expires, then schedules once", async () => {
  const db = new Database(":memory:"), store = new LoopStore(db);
  try {
    expect(store.acquireScheduler("dead-process", 0, 30_000).acquired).toBe(true);
    const admitted: string[] = [];
    const port = { authorize: async () => true, admit: async (l: { loopId: string }) => { admitted.push(l.loopId); }, parked: (l: { requestId: string | null }) => l.requestId === "live-run" };
    const a = new LoopScheduler(store, port), b = new LoopScheduler(store, port);
    a.recover(1_000); b.recover(1_000);
    // Window: neither holds the lease, neither has lost one, so run loop tools (guarded by !lostLease) stay available.
    expect(a.ownsLease(1_000)).toBe(false);
    expect(a.lostLease(1_000)).toBe(false);
    // A run admitted in the window starts a loop (store operation, no lease needed) and a cycle waits.
    const loop = store.start({ conversationKey: "c", agentId: "a", goal: "g", source: {}, sessionKey: "s", requestId: "live-run", now: 1_000 });
    store.wait(loop.loopId, 1, { wakeAt: 20_000, checkpoint: "x", summary: "x" }, 1_000);
    expect(await a.tick(25_000)).toBe(false);
    expect(await b.tick(25_000)).toBe(false);
    expect(admitted).toEqual([]);
    // The loop's own run is still live: a late takeover must not block it as uncertain.
    expect(store.get(loop.loopId)?.status).toBe("running");
    store.settle(loop.loopId, 1, "live-run", 26_000);
    // Previous lease expired: exactly one scheduler claims the cycle.
    const results = [await a.tick(31_000), await b.tick(31_000)];
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(admitted).toHaveLength(1);
    expect(a.ownsLease(31_000)).toBe(true);
    expect(b.ownsLease(31_000)).toBe(false);
    // Once another owner takes the lease over, the former holder is fenced.
    expect(a.lostLease(70_000)).toBe(true);
    expect(b.lostLease(70_000)).toBe(false);
    expect(store.get(loop.loopId)).toMatchObject({ status: "running", generation: 2 });
  } finally { db.close(); }
});

test("late takeover recovers an unfinished loop of a dead run but spares a live run's loop", async () => {
  const db = new Database(":memory:"), store = new LoopStore(db);
  try {
    store.acquireScheduler("dead-process", 0, 30_000);
    const live = store.start({ conversationKey: "l", agentId: "a", goal: "g", source: {}, sessionKey: "s", requestId: "live-run", now: 1 });
    const dead = store.start({ conversationKey: "d", agentId: "a", goal: "g", source: {}, sessionKey: "s", requestId: "dead-run", now: 1 });
    const s = new LoopScheduler(store, { authorize: async () => true, admit: async () => {}, parked: l => l.requestId === "live-run" });
    await s.tick(31_000);
    expect(store.get(live.loopId)?.status).toBe("running");
    expect(store.get(dead.loopId)?.status).toBe("blocked");
  } finally { db.close(); }
});
