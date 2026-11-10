import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HOST_OUTCOME_ACTOR } from "../src/knowledge/memory-lifecycle.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { computeMemoryMetrics, METRICS_WINDOW_MS } from "../src/knowledge/memory-metrics.ts";
import { ForegroundMemoryInjection, planForegroundMemory } from "../src/knowledge/memory-profile.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const stores: WorkspaceStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const DAY = 24 * 3_600_000;
// The injection store stamps bound_at with the wall clock, so the metrics clock is the wall clock too.
const T0 = Date.now();
const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

function open(): WorkspaceStore {
  const dir = mkdtempSync(join(tmpdir(), "metrics-")); dirs.push(dir);
  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  stores.push(store);
  return store;
}
const learning = (store: WorkspaceStore) => ({ sourceForgetEpoch: store.memory().forgetEpoch(), requiredSourceMessageIds: [] as string[] });
function profile(store: WorkspaceStore, title: string, at: number) {
  const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content: `${title} 的正文`, learning: null,
    activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt: at });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry;
}
function observation(store: WorkspaceStore, title: string, at: number) {
  const created = store.memory().create({ origin: "dream", sourceRuntimeRunId: `obs:${title}`, kind: "solution", title, content: `${title} 观察内容`,
    learning: learning(store), activate: { tier: "observation", actor: HOST_OUTCOME_ACTOR, use: "retrieval" }, createdAt: at });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry;
}
function inject(store: WorkspaceStore, inbox: string, at: number, ids: string[]) {
  // bound_at is stamped by the store; move it to the scenario time afterwards.
  const entries = ids.map(id => store.memory().get(id)!);
  const plan = planForegroundMemory({ entries, retrieval: [], senderId: "u", now: at });
  const port = new ForegroundMemoryInjection(store.memoryInjections(), plan);
  const seq = port.freeze({ inboxId: inbox, runtimeSessionId: `s:${inbox}`, sourceForgetEpoch: 0 });
  port.bind(inbox, seq, port.recheck(inbox, seq).candidateIds, `run:${inbox}`);
  withDb(store, db => db.query("UPDATE memory_injections SET bound_at=? WHERE inbox_id=?").run(at, inbox));
}
function withDb(store: WorkspaceStore, work: (db: Database) => void) {
  const db = new Database(store.paths.database);
  try { work(db); } finally { db.close(); }
}

test("an empty store reports zeros", () => {
  expect(computeMemoryMetrics(open(), T0)).toEqual({ active: 0, pending: 0, observation: 0, profile: 0, outcome: 0, retired: 0, created7d: 0,
    injections7d: 0, injectedEntries7d: 0, topUsed: [], expired7d: 0, evictedByCap7d: 0,
    signals7d: { cited: 0, ignored: 0, corrected: 0, confirmed: 0 }, citedRate7d: null });
});

test("classes follow the Console grouping and the 7-day window counts creations", () => {
  const store = open();
  profile(store, "旧档案", T0 - 30 * DAY);
  const fresh = profile(store, "新档案", T0 - DAY);
  observation(store, "观察甲", T0 - 2 * DAY);
  const outcome = store.memory().create({ origin: "host_outcome", sourceRuntimeRunId: "out-1", kind: "outcome", title: "部署结果", content: "部署失败",
    learning: learning(store), activate: { tier: "observation", actor: HOST_OUTCOME_ACTOR, use: "retrieval" }, createdAt: T0 - DAY });
  expect(outcome.outcome).toBe("created");
  store.memory().retire(fresh.candidateId, operator, T0);
  const metrics = computeMemoryMetrics(store, T0);
  expect(metrics).toMatchObject({ active: 3, profile: 1, observation: 1, outcome: 1, retired: 1, pending: 0, created7d: 3 });
});

test("injections count submitted runs and distinct entries; topUsed ranks by uses and ignores frozen rows", () => {
  const store = open();
  const a = profile(store, "常用档案", T0 - 10 * DAY);
  const b = profile(store, "偶尔档案", T0 - 10 * DAY);
  const old = profile(store, "久远档案", T0 - 10 * DAY);
  inject(store, "in-1", T0 - 20 * DAY, [old.candidateId]);          // outside the window
  inject(store, "in-2", T0 - 3 * DAY, [a.candidateId, b.candidateId]);
  inject(store, "in-3", T0 - 2 * DAY, [a.candidateId]);
  // Frozen only (never bound): not an injection.
  const plan = planForegroundMemory({ entries: [store.memory().get(a.candidateId)!], retrieval: [], senderId: "u", now: T0 });
  new ForegroundMemoryInjection(store.memoryInjections(), plan).freeze({ inboxId: "in-4", runtimeSessionId: "s:in-4", sourceForgetEpoch: 0 });
  const metrics = computeMemoryMetrics(store, T0);
  expect(metrics.injections7d).toBe(2);
  expect(metrics.injectedEntries7d).toBe(2);
  expect(metrics.topUsed.map(row => [row.candidateId, row.uses])).toEqual([[a.candidateId, 2], [b.candidateId, 1]]);
  expect(metrics.topUsed[0]).toMatchObject({ title: "常用档案", shortCode: store.memory().get(a.candidateId)!.shortCode });
});

test("topUsed is capped at five and forgotten entries drop out", () => {
  const store = open();
  const ids = Array.from({ length: 7 }, (_, i) => profile(store, `档案${i}`, T0 - 5 * DAY).candidateId);
  inject(store, "in-1", T0 - DAY, ids);
  expect(computeMemoryMetrics(store, T0).topUsed).toHaveLength(5);
  store.memory().forget(ids[0]!, operator);
  const after = computeMemoryMetrics(store, T0);
  expect(after.topUsed.every(row => row.candidateId !== ids[0])).toBe(true);
});

test("expired and cap-evicted observations of the last 7 days are counted", () => {
  const store = open();
  const e1 = observation(store, "将过期甲", T0 - 40 * DAY);
  const e2 = observation(store, "将过期乙", T0 - 40 * DAY);
  const ancient = observation(store, "早已过期", T0 - 200 * DAY);
  const expireAt = (id: string, at: number) => {
    withDb(store, db => db.query("UPDATE dynamic_candidates SET expires_at=? WHERE candidate_id=?").run(at, id));
  };
  expireAt(e1.candidateId, T0 - 2 * DAY);
  expireAt(e2.candidateId, T0 - METRICS_WINDOW_MS - DAY);
  expireAt(ancient.candidateId, T0 - 100 * DAY);
  expect(computeMemoryMetrics(store, T0).expired7d).toBe(1);

  const capped = open();
  for (let i = 0; i < 4; i++) observation(capped, `观察${i}`, T0 - DAY + i);
  expect(capped.memory().enforceCaps({ maxActive: 2 }, T0 + 1_000).retired).toBe(2);
  // The audit row carries the store clock; at `now` far in the future the event is outside the window.
  const m = computeMemoryMetrics(capped, Date.now());
  expect(m.evictedByCap7d).toBe(2);
  expect(m.active).toBe(2);
  expect(computeMemoryMetrics(capped, Date.now() + 30 * DAY).evictedByCap7d).toBe(0);
});
