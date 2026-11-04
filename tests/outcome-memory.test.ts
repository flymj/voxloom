import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { HOST_OUTCOME_ACTOR } from "../src/knowledge/memory-lifecycle.ts";
import { OutcomeMemory } from "../src/knowledge/outcome-memory.ts";
import { OUTCOME_INDEX_MAX_TARGETS, outcomeTargetKey, type OutcomeObservation } from "../src/knowledge/outcome-observer.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const stores: WorkspaceStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function open(): WorkspaceStore {
  const dir = mkdtempSync(join(tmpdir(), "outcome-"));
  dirs.push(dir);
  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  stores.push(store);
  return store;
}

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;

function failed(id = "docs:search", code: OutcomeObservation["code"] = "unreachable"): OutcomeObservation {
  return { target: { kind: "mcp", id, label: `MCP ${id}` }, outcome: "failed", code, excerpt: "503 Service Unavailable" };
}
function succeeded(id = "docs:search"): OutcomeObservation {
  return { target: { kind: "mcp", id, label: `MCP ${id}` }, outcome: "succeeded", code: null, excerpt: "" };
}
const ctx = (run: string, now: number, epoch = 0) => ({ sourceRuntimeRunId: run, sourceForgetEpoch: epoch, createdByAgentId: "agent-1", now });
const key = (id = "docs:search") => outcomeTargetKey({ kind: "mcp", id });

test("first failure creates an active observation of kind outcome; second supersedes and counts 2", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  expect(outcomes.record([failed()], ctx("r1", T0))).toEqual({ recorded: 1, retired: 0, suppressed: 0 });
  const first = store.outcomeIndex().get(key())!;
  const entry = store.memory().get(first.candidateId!)!;
  expect(entry).toMatchObject({ kind: "outcome", origin: "host_outcome", status: "active", tier: "observation", use: "retrieval" });
  expect(entry.content).not.toContain("?");
  expect(first).toMatchObject({ failures: 1, lastCode: "unreachable", firstFailedAt: T0 });

  outcomes.record([failed()], ctx("r2", T0 + HOUR));
  const second = store.outcomeIndex().get(key())!;
  expect(second.failures).toBe(2);
  expect(second.candidateId).not.toBe(first.candidateId);
  expect(store.memory().get(first.candidateId!)!.status).toBe("superseded");
  expect(store.memory().get(second.candidateId!)).toMatchObject({ status: "active", origin: "host_outcome", kind: "outcome" });
  expect(outcomes.activeFailures(T0 + HOUR).map(e => e.candidateId)).toEqual([second.candidateId!]);
  expect(store.memory().audits().filter(a => a.action === "supersede" && a.outcome === "applied")).toHaveLength(1);
});

test("success retires and clears; a later failure restarts at 1 and remembers the recovery", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  outcomes.record([failed()], ctx("r1", T0));
  outcomes.record([failed()], ctx("r2", T0 + HOUR));
  const live = store.outcomeIndex().get(key())!.candidateId!;
  expect(outcomes.record([succeeded()], ctx("r3", T0 + 2 * HOUR))).toEqual({ recorded: 0, retired: 1, suppressed: 0 });
  expect(store.memory().get(live)!.status).toBe("retired");
  expect(store.outcomeIndex().get(key())).toMatchObject({ candidateId: null, failures: 0, lastSucceededAt: T0 + 2 * HOUR });
  expect(outcomes.activeFailures(T0 + 2 * HOUR)).toEqual([]);

  outcomes.record([failed()], ctx("r4", T0 + 3 * HOUR));
  expect(store.outcomeIndex().get(key())).toMatchObject({ failures: 1, lastSucceededAt: T0 + 2 * HOUR, firstFailedAt: T0 + 3 * HOUR });
  expect(outcomes.activeFailures(T0 + 3 * HOUR)).toHaveLength(1);
  // A success for a target that never failed creates nothing.
  outcomes.record([succeeded("never:seen")], ctx("r5", T0));
  expect(store.outcomeIndex().get(key("never:seen"))).toBeNull();
});

test("the host retire leaves no tombstone, so recovery never blocks the next failure", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  for (let i = 0; i < 3; i += 1) {
    outcomes.record([failed()], ctx(`f${i}`, T0 + i * 2 * HOUR));
    outcomes.record([succeeded()], ctx(`s${i}`, T0 + i * 2 * HOUR + HOUR));
  }
  outcomes.record([failed()], ctx("last", T0 + 10 * HOUR));
  expect(outcomes.activeFailures(T0 + 10 * HOUR)).toHaveLength(1);
});

test("a human retire writes a tombstone: the next failure is suppressed and audited, the index still counts", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  outcomes.record([failed()], ctx("r1", T0));
  const id = store.outcomeIndex().get(key())!.candidateId!;
  store.memory().retire(id, operator, T0 + 1);
  const result = outcomes.record([failed()], ctx("r2", T0 + HOUR));
  expect(result).toEqual({ recorded: 0, retired: 0, suppressed: 1 });
  expect(store.outcomeIndex().get(key())).toMatchObject({ failures: 2, candidateId: null });
  expect(outcomes.activeFailures(T0 + HOUR)).toEqual([]);
  expect(store.memory().list().filter(e => e.status === "active")).toEqual([]);
});

test("the host actor may touch only host_outcome rows", () => {
  const store = open();
  const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: "op", title: "人工条目", content: "人工写入的内容", learning: null,
    activate: { tier: "confirmed", actor: operator, use: "retrieval" }, createdAt: T0 });
  if (created.outcome !== "created") throw new Error(created.outcome);
  expect(() => store.memory().retire(created.entry.candidateId, HOST_OUTCOME_ACTOR)).toThrow();
  expect(() => store.memory().supersede(created.entry.candidateId, { title: "x", content: "y" }, HOST_OUTCOME_ACTOR)).toThrow();
  expect(() => store.memory().confirm(created.entry.candidateId, 1, HOST_OUTCOME_ACTOR)).toThrow();
  expect(store.memory().get(created.entry.candidateId)!.status).toBe("active");
  expect(store.memory().authorizationFor("retire", created.entry.candidateId, HOST_OUTCOME_ACTOR).allowed).toBe(false);
});

test("activeFailures: newest first, at most 5, within 14 days, skipping expired and retired", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  for (let i = 0; i < 7; i += 1) outcomes.record([failed(`t${i}`)], ctx(`r${i}`, T0 + i * HOUR));
  const now = T0 + 8 * HOUR;
  const active = outcomes.activeFailures(now);
  expect(active).toHaveLength(5);
  expect(active.map(e => e.title)).toEqual(["MCP t6 失败", "MCP t5 失败", "MCP t4 失败", "MCP t3 失败", "MCP t2 失败"]);
  // Retired rows are skipped, so older ones come up.
  store.memory().retire(active[0]!.candidateId, operator, now);
  expect(outcomes.activeFailures(now).map(e => e.title)[0]).toBe("MCP t5 失败");
  // Older than 14 days: gone.
  expect(outcomes.activeFailures(T0 + 15 * 24 * HOUR)).toEqual([]);
});

test("sweep evicts beyond 200 targets (oldest failure first) and retires their rows", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  for (let i = 0; i < OUTCOME_INDEX_MAX_TARGETS + 1; i += 1) {
    outcomes.record([failed(`t${String(i).padStart(3, "0")}`)], ctx(`r${i}`, T0 + i * 1000));
  }
  expect(store.outcomeIndex().count()).toBe(201);
  const oldest = store.outcomeIndex().get(key("t000"))!.candidateId!;
  expect(outcomes.sweep(T0 + 300_000)).toEqual({ evicted: 1 });
  expect(store.outcomeIndex().count()).toBe(200);
  expect(store.outcomeIndex().get(key("t000"))).toBeNull();
  expect(store.memory().get(oldest)!.status).toBe("retired");
  expect(outcomes.sweep(T0 + 300_000)).toEqual({ evicted: 0 });
});

test("a stale forget epoch suppresses the write", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  const seed = store.memory().create({ origin: "operator", sourceRuntimeRunId: "seed", title: "要忘记的条目", content: "这条会被忘记掉", learning: null,
    activate: { tier: "confirmed", actor: operator, use: "retrieval" }, createdAt: T0 });
  if (seed.outcome !== "created") throw new Error(seed.outcome);
  store.memory().forget(seed.entry.candidateId, operator);
  expect(store.memory().forgetEpoch()).toBeGreaterThan(0);
  expect(outcomes.record([failed()], ctx("r1", T0, 0))).toEqual({ recorded: 0, retired: 0, suppressed: 1 });
  expect(outcomes.activeFailures(T0)).toEqual([]);
  expect(outcomes.record([failed("other:tool")], ctx("r2", T0, store.memory().forgetEpoch()))).toMatchObject({ recorded: 1, suppressed: 0 });
});
