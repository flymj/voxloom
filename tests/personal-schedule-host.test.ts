import { randomUUID } from "node:crypto";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalScheduleHost, type ScheduleHostOptions } from "../src/accounts/personal-tools/schedule-host.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-10-07T00:00:00Z");
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) { try { s.close(); } catch { /* closed */ } } for (const r of roots.splice(0)) removeBuiltinFixture(r); });

function fixture(overrides: Partial<ScheduleHostOptions> = {}) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-schedule-host-")));
  roots.push(path);
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  stores.push(control);
  const store = control.schedules();
  const admitted: Array<{ userId: string; input: Record<string, unknown> }> = [];
  const state = { enabledUsers: new Set([A, B]), agentEnabled: true, listed: true, modelOk: true, admitFails: false };
  const hostOptions = (): ScheduleHostOptions => ({
    store,
    admit: async (userId, input) => { if (state.admitFails) throw new Error("boom"); admitted.push({ userId, input: { ...input } }); return { requestId: `req-${admitted.length}` }; },
    isUserEnabled: userId => state.enabledUsers.has(userId),
    agents: () => state.listed ? [{ ownerAccountId: A, agentId: "agent-1", revision: 7 }] : [],
    loadAgent: () => ({ agentId: "agent-1", enabled: state.agentEnabled, kind: "local", capabilityPacks: ["assistant"], modelId: "fixture.model", revision: 7 }) as never,
    resolveModel: () => { if (!state.modelOk) throw new Error("personal_model_unavailable"); },
    now: () => NOW,
    ...overrides,
  });
  const host = new PersonalScheduleHost(hostOptions());
  const create = (userId = A) => store.create({ userId, ownerAccountId: A, agentId: "agent-1", message: "run the check", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    destination: { kind: "task_page" }, createdFromRequestId: "req-0", now: NOW });
  return { control,path,store, host, admitted, state, create, anotherHost: () => new PersonalScheduleHost(hostOptions()) };
}

describe("schedule host", () => {
  test("a due occurrence is admitted once with the pair, the current directory revision and the schedule message", async () => {
    const f = fixture();
    const s = f.create();
    expect(await f.host.tick(s.nextRunAt! - 1)).toEqual({ fired: 0, skipped: 0 });
    expect(await f.host.tick(s.nextRunAt! + 10)).toEqual({ fired: 1, skipped: 0 });
    expect(f.admitted).toEqual([{ userId: A, input: { scheduleId: s.scheduleId, scheduledFor: s.nextRunAt, agent: { ownerAccountId: A, agentId: "agent-1", revision: 7 }, input: "run the check" } }]);
    expect(f.store.listRuns(A, s.scheduleId, 20)).toEqual([{ scheduledFor: s.nextRunAt!, outcome: "created", reason: null, requestId: "req-1", createdAt: s.nextRunAt! + 10 }]);
    expect(await f.host.tick(s.nextRunAt! + 20)).toEqual({ fired: 0, skipped: 0 });
    expect(f.admitted).toHaveLength(1);
  });
  test("an occurrence that is already resolved is never admitted again", async () => {
    const f = fixture();
    const s = f.create();
    f.store.materializeDue(s.nextRunAt! + 10);
    f.store.resolveRun(s.scheduleId, s.nextRunAt!, "created", { requestId: "earlier" }, NOW);
    expect(await f.host.tick(s.nextRunAt! + 10)).toEqual({ fired: 0, skipped: 0 });
    expect(f.admitted).toEqual([]);
  });
  test("a pending row survives a crash: a new host instance admits it exactly once", async () => {
    const f = fixture();
    const s = f.create();
    f.store.materializeDue(s.nextRunAt! + 10); // the process dies right after the occurrence was made durable
    expect(f.store.listRuns(A, s.scheduleId, 20).map(r => r.outcome)).toEqual(["pending"]);
    const restarted = f.anotherHost();
    expect(await restarted.tick(s.nextRunAt! + 20)).toEqual({ fired: 1, skipped: 0 });
    expect(await restarted.tick(s.nextRunAt! + 30)).toEqual({ fired: 0, skipped: 0 });
    expect(await f.host.tick(s.nextRunAt! + 40)).toEqual({ fired: 0, skipped: 0 });
    expect(f.admitted).toHaveLength(1);
    expect(f.admitted[0]!.input.scheduledFor).toBe(s.nextRunAt);
    expect(f.store.listRuns(A, s.scheduleId, 20).map(r => [r.outcome, r.requestId])).toEqual([["created", "req-1"]]);
  });
  test.each(["deleted", "paused"])("a pending row whose schedule was %s in between resolves skipped schedule_changed", async (change) => {
    const f = fixture();
    const s = f.create();
    f.store.materializeDue(s.nextRunAt! + 10);
    if (change === "deleted") f.store.remove(A, s.scheduleId, 1, NOW); else f.store.setEnabled(A, s.scheduleId, 1, false, NOW);
    expect(await f.host.tick(s.nextRunAt! + 20)).toEqual({ fired: 0, skipped: 1 });
    expect(f.admitted).toEqual([]);
    expect(f.store.listPending(10)).toEqual([]);
    if (change === "paused") expect(f.store.listRuns(A, s.scheduleId, 20).map(r => [r.outcome, r.reason])).toEqual([["skipped", "schedule_changed"]]);
  });
  test("history shows the occurrence as pending while its admission is in flight, then created", async () => {
    const gate = Promise.withResolvers<void>();
    const f = fixture({ admit: async () => { await gate.promise; return { requestId: "r-1" }; } });
    const s = f.create();
    const tick = f.host.tick(s.nextRunAt! + 10);
    await Bun.sleep(20);
    expect(f.store.listRuns(A, s.scheduleId, 20).map(r => r.outcome)).toEqual(["pending"]);
    gate.resolve();
    await tick;
    expect(f.store.listRuns(A, s.scheduleId, 20).map(r => [r.outcome, r.requestId])).toEqual([["created", "r-1"]]);
  });
  test.each([
    ["agent_unavailable", (st: ReturnType<typeof fixture>["state"]) => { st.listed = false; }],
    ["agent_unavailable", (st: ReturnType<typeof fixture>["state"]) => { st.agentEnabled = false; }],
    ["model_unavailable", (st: ReturnType<typeof fixture>["state"]) => { st.modelOk = false; }],
    ["admission_failed", (st: ReturnType<typeof fixture>["state"]) => { st.admitFails = true; }],
  ])("revalidation failure %s records a skipped occurrence and creates no task", async (reason, mutate) => {
    const f = fixture();
    const s = f.create();
    mutate(f.state);
    expect(await f.host.tick(s.nextRunAt! + 10)).toEqual({ fired: 0, skipped: 1 });
    expect(f.admitted).toEqual([]);
    expect(f.store.listRuns(A, s.scheduleId, 20).map(r => [r.outcome, r.reason, r.requestId])).toEqual([["skipped", reason, null]]);
    expect(f.store.get(A, s.scheduleId)).toMatchObject({ enabled: true });
  });
  test("a disabled user is skipped with user_disabled and all their schedules are paused", async () => {
    const f = fixture();
    const s = f.create(), other = f.create(B);
    f.state.enabledUsers.delete(A);
    expect(await f.host.tick(s.nextRunAt! + 10)).toEqual({ fired: 1, skipped: 1 });
    expect(f.admitted.map(a => a.userId)).toEqual([B]);
    expect(f.store.listRuns(A, s.scheduleId, 20).map(r => r.reason)).toEqual(["user_disabled"]);
    expect(f.store.get(A, s.scheduleId)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(f.store.get(B, other.scheduleId)).toMatchObject({ enabled: true });
  });
  test("missed while down: one run for the latest occurrence, the earlier ones skipped", async () => {
    const f = fixture();
    const s = f.create();
    expect(await f.host.tick(s.nextRunAt! + 2 * 86_400_000 + 5)).toEqual({ fired: 1, skipped: 0 });
    expect(f.admitted).toHaveLength(1);
    expect(f.admitted[0]!.input.scheduledFor).toBe(s.nextRunAt! + 2 * 86_400_000);
    expect(f.store.listRuns(A, s.scheduleId, 20).map(r => r.reason)).toEqual([null, "missed_while_down", "missed_while_down"]);
  });
  test("one tick in flight at a time; stop waits for it", async () => {
    const gate = Promise.withResolvers<void>();
    const f = fixture({ admit: async () => { await gate.promise; return { requestId: "r" }; } });
    const s = f.create();
    const first = f.host.tick(s.nextRunAt! + 10);
    expect(await f.host.tick(s.nextRunAt! + 10)).toEqual({ fired: 0, skipped: 0 });
    gate.resolve();
    expect(await first).toEqual({ fired: 1, skipped: 0 });
    await f.host.stop();
  });
});

test("scheduled occurrences use the initiator's fresh snapshot; a replay retains its original grant",async()=>{
 const f=fixture(),registry=new PluginRegistry(f.control.plugins());
 const v1=await registry.installDirectory(writePluginPackage(f.path,{id:"example"}));await registry.activate(v1.ref,0);
 for(const user of [A,B])f.control.installations().setInstalled(user,"example",{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
 const inputs:Parameters<PersonalControlStore['admitRequest']>[1][]=[],requests:string[]=[];
 const host=new PersonalScheduleHost({store:f.store,isUserEnabled:()=>true,agents:()=>[{ownerAccountId:A,agentId:"agent-1",revision:7}],loadAgent:()=>({enabled:true,kind:"local",capabilityPacks:["assistant"],modelId:"fixture.model"}) as never,resolveModel:()=>{},
 admit:async(user,input)=>{const admission={source:{provider:"routine" as const,connectionScope:input.scheduleId,conversationId:user,messageId:String(input.scheduledFor)},agent:input.agent,input:input.input,policy:{revision:1,catalogRevision:1,actionIds:["a1.workitem.get" as const]},idempotencyKey:`${input.scheduleId}:${input.scheduledFor}`};inputs.push(admission);const request=f.control.admitRequest(user,admission);requests.push(request.requestId);return request;}});
 const schedule=f.create(B);await host.tick(schedule.nextRunAt!);const first=f.control.snapshots().get(requests[0]!)!;expect(first.initiatorUserId).toBe(B);expect(first.entries[0]?.ref).toEqual(v1.ref);
 const v2=await registry.installDirectory(writePluginPackage(f.path,{id:"example",version:"2.0.0"}));await registry.activate(v2.ref,1);await host.tick(f.store.get(B,schedule.scheduleId)!.nextRunAt!);
 expect(requests[1]).not.toBe(requests[0]!);expect(f.control.snapshots().get(requests[1]!)?.entries[0]?.ref).toEqual(v2.ref);expect(f.control.snapshots().get(requests[0]!)).toEqual(first);
 const installation=f.control.installations().get(B,"example");f.control.installations().setInstalled(B,"example",{installed:false,expectedRevision:installation.revision,idempotencyKey:"remove"});
 const replay=f.control.admitRequest(B,inputs[0]!);expect(replay.requestId).toBe(requests[0]!);expect(f.control.snapshots().get(replay.requestId)).toEqual(first);
 await host.tick(f.store.get(B,schedule.scheduleId)!.nextRunAt!);expect(f.control.snapshots().get(requests[2]!)?.entries).toEqual([]);
});
