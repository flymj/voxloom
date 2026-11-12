import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCallState } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import {
  AGENT_RECORD_CACHE_MS, AgentRecordReader, agentOwnerRecord, agentRecordLine, agentRecordsOf, type AgentRecord, type AgentRecordSource,
} from "../src/accounts/personal-tools/agent-record.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const DAY = 86_400_000;
const NOW = Date.parse("2026-11-12T00:00:00Z");
const target = (agentId = "worker", ownerAccountId = OWNER) => ({ ownerAccountId, agentId });

const roots: string[] = [];
const controls: PersonalControlStore[] = [];
afterEach(() => { for (const control of controls.splice(0)) { try { control.close(); } catch { /* closed */ } } for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-record-"))); roots.push(root);
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); controls.push(control);
  const store = control.collaboration();
  let n = 0;
  /** One call created at `createdAt`; `state` is the state it ends in, reached at `endedAt` (for a state that is not terminal, the last update). */
  function seed(over: { state: AgentCallState; createdAt?: number; endedAt?: number; durationMs?: number; target?: { ownerAccountId: string; agentId: string }; userId?: string; kind?: "personal" | "a2a"; caller?: string }) {
    n += 1;
    const createdAt = over.createdAt ?? NOW - DAY;
    const { record } = store.createCall({ userId: over.userId ?? OWNER, parentRequestId: `req-${n}`, parentToolCallId: `tool-${n}`, callerOwnerAccountId: over.userId ?? OWNER, callerAgentId: over.caller ?? "lead",
      target: over.target ?? target(), chainId: `chain-${n}`, depth: 1, path: ["a", "b"], deadlineAt: null, now: createdAt, ...(over.kind === undefined ? {} : { childKind: over.kind }) });
    const at = over.endedAt ?? createdAt + (over.durationMs ?? 60_000);
    if (over.state !== "submitted") store.transition(record.callId, over.state, { now: at, ...(over.state === "failed" || over.state === "cancelled" || over.state === "unknown" ? { reason: "why" } : {}), ...(over.state === "input_required" ? { question: "q" } : {}) });
    return record;
  }
  return { store, seed };
}
const recordOf = (store: AgentRecordSource, ref = target(), now = NOW) => agentRecordsOf(store, [ref], now)[0]!;

test("every terminal state is classified: completed and failed are handled, cancelled and unknown and in-flight are not", () => {
  const { store, seed } = fixture();
  seed({ state: "completed", createdAt: NOW - 3 * 3_600_000 - 60_000, endedAt: NOW - 3 * 3_600_000 });
  seed({ state: "failed", durationMs: 600_000 });
  seed({ state: "cancelled" }); seed({ state: "unknown" });
  seed({ state: "submitted" }); seed({ state: "running" }); seed({ state: "input_required" }); seed({ state: "auth_required" });
  seed({ state: "completed", kind: "a2a" });
  seed({ state: "completed", target: target("someone-else") });
  seed({ state: "completed", target: target("worker", OTHER) });
  expect(recordOf(store)).toEqual({ windowDays: 30, handled: 2, completed: 1, failed: 1, medianSeconds: 60, lastActiveAt: new Date(NOW - 3 * 3_600_000).toISOString() });
});

test("without a handled call there is no record, whatever else the Agent was asked", () => {
  const { store, seed } = fixture();
  expect(recordOf(store)).toBeNull();
  seed({ state: "cancelled" }); seed({ state: "running" }); seed({ state: "submitted" }); seed({ state: "unknown" });
  expect(recordOf(store)).toBeNull();
  seed({ state: "completed", target: target("elsewhere") });
  expect(recordOf(store)).toBeNull();
});

test("the window is on the settlement time: exactly 30 days ago counts, a millisecond earlier does not", () => {
  const { store, seed } = fixture();
  seed({ state: "completed", createdAt: NOW - 31 * DAY, endedAt: NOW - 30 * DAY });
  expect(recordOf(store)).toMatchObject({ handled: 1, completed: 1 });
  const stale = fixture();
  stale.seed({ state: "completed", createdAt: NOW - 31 * DAY, endedAt: NOW - 30 * DAY - 1 });
  expect(recordOf(stale.store)).toBeNull();
  // Created long ago but settled inside the window.
  const late = fixture();
  late.seed({ state: "failed", createdAt: NOW - 40 * DAY, endedAt: NOW - DAY });
  expect(recordOf(late.store)).toMatchObject({ handled: 1, failed: 1, medianSeconds: null });
});

test("the median is taken over completed calls only: odd count, even count, and rounding to whole seconds", () => {
  const odd = fixture();
  for (const seconds of [90, 10, 20]) odd.seed({ state: "completed", durationMs: seconds * 1000 });
  odd.seed({ state: "failed", durationMs: 5_000_000 });
  expect(recordOf(odd.store)!.medianSeconds).toBe(20);
  const even = fixture();
  for (const seconds of [10, 100, 30, 20]) even.seed({ state: "completed", durationMs: seconds * 1000 });
  expect(recordOf(even.store)!.medianSeconds).toBe(25);
  const rounded = fixture();
  rounded.seed({ state: "completed", durationMs: 1_000 }); rounded.seed({ state: "completed", durationMs: 2_000 });
  expect(recordOf(rounded.store)!.medianSeconds).toBe(2);
  const single = fixture();
  single.seed({ state: "completed", durationMs: 4 * 60_000 });
  expect(recordOf(single.store)!.medianSeconds).toBe(240);
});

test("calls of every initiator count for the Agent they went to, and targets are answered in order from one pass", () => {
  const { store, seed } = fixture();
  seed({ state: "completed", userId: OWNER }); seed({ state: "completed", userId: OTHER }); seed({ state: "failed", userId: OTHER });
  seed({ state: "completed", target: target("second") });
  const records = agentRecordsOf(store, [target("second"), target("none"), target()], NOW);
  expect(records.map(record => record === null ? null : [record.handled, record.completed, record.failed])).toEqual([[1, 1, 0], null, [3, 2, 1]]);
  const many = Array.from({ length: 450 }, (_, index) => target(`agent-${index}`));
  many.push(target());
  const found = agentRecordsOf(store, many, NOW);
  expect(found.slice(0, 450).every(record => record === null)).toBe(true);
  expect(found[450]!.handled).toBe(3);
});

test("the reader caches per owner and Agent, answers listings with one query, and expires on the injected clock", () => {
  const { store, seed } = fixture();
  seed({ state: "completed" });
  let now = NOW; const queries: number[] = [];
  const source = { targetOutcomes: (targets: Parameters<AgentRecordSource["targetOutcomes"]>[0], since: number) => { queries.push(targets.length); return store.targetOutcomes(targets, since); } };
  const reader = new AgentRecordReader(source, { now: () => now });
  expect(reader.recordsOf([target(), target("none")]).map(record => record?.handled ?? null)).toEqual([1, null]);
  expect(queries).toEqual([2]);
  reader.recordOf(target()); reader.recordOf(target("none")); reader.recordsOf([target(), target("none")]);
  expect(queries).toEqual([2]);
  seed({ state: "completed" });
  now += AGENT_RECORD_CACHE_MS - 1;
  expect(reader.recordOf(target())!.handled).toBe(1);
  now += 1;
  expect(reader.recordOf(target())!.handled).toBe(2);
  expect(queries).toEqual([2, 1]);
  // A new target alongside cached ones only asks for the new one.
  expect(reader.recordsOf([target(), target("fresh")]).map(record => record?.handled ?? null)).toEqual([2, null]);
  expect(queries).toEqual([2, 1, 1]);
  // Forgetting one Agent makes the next read ask again, and only for it.
  seed({ state: "failed" });
  reader.forget(target()); reader.forget(target("never-cached"));
  expect(reader.recordsOf([target(), target("fresh")]).map(record => record?.handled ?? null)).toEqual([3, null]);
  expect(queries).toEqual([2, 1, 1, 1]);
  // Another owner's Agent with the same id is a different key.
  expect(reader.recordOf(target("worker", OTHER))).toBeNull();
  expect(queries).toEqual([2, 1, 1, 1, 1]);
});

test("the reader's cache is bounded and a failing store means no record, never an error", () => {
  const { store } = fixture();
  let calls = 0;
  const reader = new AgentRecordReader({ targetOutcomes: (targets, since) => { calls += 1; return store.targetOutcomes(targets, since); } }, { now: () => NOW, maxEntries: 3 });
  reader.recordsOf([target("a"), target("b"), target("c"), target("d"), target("e")]);
  expect(calls).toBe(1);
  reader.recordOf(target("e")); expect(calls).toBe(1);
  reader.recordOf(target("a")); expect(calls).toBe(2);
  const broken = new AgentRecordReader({ targetOutcomes: () => { throw new Error("closed"); } }, { now: () => NOW });
  expect(broken.recordsOf([target(), target("b")])).toEqual([null, null]);
});

test("the one-line wording: counts always, a rate only from five handled calls, the median when there is one", () => {
  const record = (over: Partial<AgentRecord>): AgentRecord => ({ windowDays: 30, handled: 12, completed: 10, failed: 1, medianSeconds: 240, lastActiveAt: null, ...over });
  expect(agentRecordLine(record({}))).toBe("近30天被委派 12 次，完成 10（83%），失败 1，中位 4 分钟");
  expect(agentRecordLine(record({ handled: 4, completed: 3, failed: 1, medianSeconds: 45 }))).toBe("近30天被委派 4 次，完成 3，失败 1，中位 45 秒");
  expect(agentRecordLine(record({ handled: 5, completed: 0, failed: 5, medianSeconds: null }))).toBe("近30天被委派 5 次，完成 0（0%），失败 5");
  expect(agentRecordLine(record({ medianSeconds: 5400 }))).toContain("中位 1.5 小时");
  expect(agentRecordLine(record({ medianSeconds: 3600 }))).toContain("中位 1 小时");
  expect(Buffer.byteLength(agentRecordLine(record({ handled: 99999, completed: 99999, failed: 99999, medianSeconds: 359999 })), "utf8")).toBeLessThan(120);
});

test("owner view: newest calls first, at most twenty, names and task links only for calls the owner started", () => {
  const { store, seed } = fixture();
  for (let index = 0; index < 22; index += 1) seed({ state: "completed", createdAt: NOW - (30 - index) * 3_600_000, durationMs: 30_000, caller: "lead" });
  seed({ state: "failed", createdAt: NOW - 1000, durationMs: 500, userId: OTHER, caller: "their-private-lead" });
  seed({ state: "running", createdAt: NOW - 500, caller: "lead" });
  const view = agentOwnerRecord(store, { ...target(), now: NOW }, caller => caller.agentId === "lead" ? "Lead Agent" : "must not be asked");
  expect(view.record).toMatchObject({ handled: 23, completed: 22, failed: 1 });
  expect(view.recent).toHaveLength(20);
  expect(view.recent.map(row => row.state).slice(0, 3)).toEqual(["running", "failed", "completed"]);
  expect(view.recent[0]).toMatchObject({ callerAgentName: "Lead Agent", durationSeconds: null, taskId: expect.stringMatching(/^req-/) });
  const foreign = view.recent[1]!;
  expect(foreign).toMatchObject({ state: "failed", callerAgentName: null, taskId: null, durationSeconds: 1 });
  expect(Object.keys(foreign).sort()).toEqual(["at", "callId", "callerAgentName", "durationSeconds", "state", "taskId"]);
  expect(JSON.stringify(view)).not.toContain("their-private-lead");
  expect(agentOwnerRecord(store, { ...target("nobody"), now: NOW }, () => null)).toEqual({ record: null, recent: [] });
});
