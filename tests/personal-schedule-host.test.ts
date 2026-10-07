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
afterEach(() => { for (const s of stores.splice(0)) { try { s.close(); } catch { /* closed */ } } for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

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
  return { store, host, admitted, state, create, anotherHost: () => new PersonalScheduleHost(hostOptions()) };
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
