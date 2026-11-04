// P1-2: Dream consolidation of personal atomic facts (host half) and its Dream wiring.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DreamService } from "../src/dream/dream-service.ts";
import { recordExtractedFacts } from "../src/knowledge/fact-extractor.ts";
import { applyConsolidation, planPersonalConsolidation } from "../src/knowledge/memory-consolidation.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const OPERATOR: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const T0 = Date.UTC(2026, 10, 1);
const SECRET = "sk-abcdefghijklmnopqrstuvwx1234";

function personal() {
  const dir = mkdtempSync(join(tmpdir(), "consolidation-"));
  dirs.push(dir);
  const manager = new PersonalMemoryManager(dir);
  managers.push(manager);
  return manager.open({ accountId: "acct-1", agentId: "agent-1" });
}
const ctx = (now: number, i = 0) => ({ sourceRuntimeRunId: `seed-${i}`, sourceForgetEpoch: 0, createdByAgentId: "agent-1", now });
const seed = (store: ReturnType<typeof personal>, statement: string, i: number, extra: { type?: "fact" | "preference"; confidence?: number } = {}) =>
  recordExtractedFacts(store.memory(), [{ type: extra.type ?? "fact", statement, confidence: extra.confidence ?? 0.6 }], ctx(T0 + i * 1000, i));
const DUP = [
  "user deploys the billing service with blue green strategy every friday",
  "user deploys the billing service with blue green strategy each friday",
  "the user deploys billing service with blue green strategy every friday",
];
const key = { now: T0 + 60_000, forgetEpoch: 0, createdByAgentId: "agent-1", key: "k1" };

test("near-duplicate active facts cluster; unrelated and episode rows do not", () => {
  const store = personal();
  DUP.forEach((s, i) => seed(store, s, i));
  seed(store, "user lives in hangzhou and works remotely", 5);
  recordExtractedFacts(store.memory(), [{ type: "episode", statement: DUP[0]! + " yesterday", confidence: 0.6 }], ctx(T0 + 9000, 9));
  const clusters = planPersonalConsolidation(store.memory().list({ status: "active" }));
  expect(clusters).toHaveLength(1);
  expect(clusters[0]!.members).toHaveLength(3);
  expect(clusters[0]!.records.every(r => r.kind === "fact")).toBe(true);
});

test("at most three clusters are returned", () => {
  const store = personal();
  const topics = ["kubernetes cluster autoscaler tuning notes", "postgres vacuum replication lag alerts", "grafana latency dashboards review routine",
    "terraform module registry release checklist", "rust borrow checker lifetime refactoring habits"];
  topics.forEach((t, k) => ["every", "each"].forEach((w, j) => seed(store, `user keeps ${t} ${w} week`, k * 2 + j)));
  expect(planPersonalConsolidation(store.memory().list({ status: "active" }))).toHaveLength(3);
  expect(planPersonalConsolidation(store.memory().list({ status: "active" }), 1)).toHaveLength(1);
});

test("profile rows may sit in a cluster but are never superseded; a profile-only cluster is skipped", () => {
  const store = personal();
  const memory = store.memory();
  const pinned = memory.create({ origin: "operator", sourceRuntimeRunId: "p1", title: "t", content: DUP[0]!, learning: null, factType: "fact", confidence: 0.99,
    activate: { tier: "confirmed", actor: OPERATOR, use: "profile" }, createdAt: T0 });
  if (pinned.outcome !== "created") throw new Error(pinned.outcome);
  expect(planPersonalConsolidation(memory.list({ status: "active" }))).toHaveLength(0);
  seed(store, DUP[1]!, 1); seed(store, DUP[2]!, 2);
  const [cluster] = planPersonalConsolidation(memory.list({ status: "active" }));
  expect(cluster!.pinned.map(e => e.candidateId)).toEqual([pinned.entry.candidateId]);
  expect(cluster!.members).toHaveLength(2);
  const result = applyConsolidation(memory, cluster!, { kind: "fact", content: "user deploys billing service blue green every friday" }, key);
  expect(result.outcome).toBe("merged");
  expect(memory.get(pinned.entry.candidateId)!.status).toBe("active");
});

test("merged entry: origin dream, observation tier, max confidence, summed use_count; members superseded", () => {
  const store = personal();
  const memory = store.memory();
  seed(store, DUP[0]!, 0, { confidence: 0.5 }); seed(store, DUP[1]!, 1, { confidence: 0.9 }); seed(store, DUP[2]!, 2, { confidence: 0.7 });
  const ids = memory.list({ status: "active" }).map(e => e.candidateId);
  const [cluster] = planPersonalConsolidation(memory.list({ status: "active" }));
  const merged = "user deploys billing service with blue green strategy every friday";
  const result = applyConsolidation(memory, cluster!, { kind: "fact", content: merged }, key);
  if (result.outcome !== "merged") throw new Error(result.outcome);
  expect(result.entry).toMatchObject({ origin: "dream", tier: "observation", status: "active", factType: "fact", confidence: 0.9, content: merged });
  expect(result.entry.expiresAt).not.toBeNull();
  expect(result.superseded.sort()).toEqual([...ids].sort());
  for (const id of ids) expect(memory.get(id)!.status).toBe("superseded");
  expect(memory.list({ status: "active" }).map(e => e.candidateId)).toEqual([result.entry.candidateId]);
  expect(memory.audits().filter(a => a.action === "supersede" && a.reason === "dream_consolidated")).toHaveLength(3);
});

test("a contradiction merge worded from the newer fact replaces both", () => {
  const store = personal();
  const memory = store.memory();
  seed(store, "user deploys the billing service on tuesday through the blue green pipeline", 0);
  seed(store, "user deploys the billing service on friday through the blue green pipeline", 1);
  const [cluster] = planPersonalConsolidation(memory.list({ status: "active" }));
  expect(cluster!.records[0]!.createdAt < cluster!.records[1]!.createdAt).toBe(true);
  const result = applyConsolidation(memory, cluster!, { kind: "fact", content: "user deploys the billing service on friday through the blue green pipeline now" }, key);
  expect(result.outcome).toBe("merged");
  expect(memory.list({ status: "active" }).map(e => e.content)).toEqual(["user deploys the billing service on friday through the blue green pipeline now"]);
});

test("a secret in the merged content is refused and nothing is superseded", () => {
  const store = personal();
  const memory = store.memory();
  DUP.slice(0, 2).forEach((s, i) => seed(store, s, i));
  const [cluster] = planPersonalConsolidation(memory.list({ status: "active" }));
  const result = applyConsolidation(memory, cluster!, { kind: "fact", content: `deploy key ${SECRET} billing` }, key);
  expect(result).toEqual({ outcome: "suppressed", reason: "secret_detected" });
  expect(memory.list({ status: "active" })).toHaveLength(2);
  expect(JSON.stringify(memory.audits())).not.toContain(SECRET);
});

test("a group (non-personal) store refuses consolidate", () => {
  const f = makeDispatchFixture();
  const installation = f.bind("g1", "Agent", "协助。", { conversationKind: "group" });
  const memory = f.workspaceManager.open(installation).memory();
  expect(memory.consolidate({ supersededIds: ["x"], merged: { statement: "s", factType: "fact", kind: "solution", confidence: 0.5, useCount: 0 },
    sourceRuntimeRunId: "r", sourceForgetEpoch: 0, createdByAgentId: null, actor: { actorId: null, role: "host", via: "host" } })).toEqual({ outcome: "suppressed", reason: "scope_rejected" });
});

function dreamWorld(answer: (input: GenericRunInput) => string) {
  const f = makeDispatchFixture();
  const root = mkdtempSync(join(tmpdir(), "consolidation-dream-"));
  dirs.push(root);
  const installation = f.bind("d1", "Agent", "协助。", { conversationKind: "direct", dreamTime: "22:00" });
  const manager = new PersonalMemoryManager(join(root, "personal"));
  managers.push(manager);
  const store = manager.open({ accountId: "acct-a", agentId: installation.agentId });
  const calls: GenericRunInput[] = [];
  let now = new Date(2026, 10, 2, 3, 30).getTime();
  const runtime = { async run(input: GenericRunInput) {
    calls.push(input);
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${input.correlationId}`, status: "completed" as const, resultText: answer(input), errorText: "" };
  } };
  const service = new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => now });
  const agent = f.registry.resolveInstallationAgent(installation)!;
  return { store, calls, run: () => service.dream(installation, agent, "2026-11-02", store), setNow: (v: number) => { now = v; } };
}

test("personal Dream asks the model about a cluster and applies the merge; the audit counts it; the daily budget holds", async () => {
  const w = dreamWorld(() => JSON.stringify({ merged: { kind: "fact", content: "user deploys billing service with blue green strategy every friday", rationale: "same" } }));
  DUP.forEach((s, i) => recordExtractedFacts(w.store.memory(), [{ type: "fact", statement: s, confidence: 0.8 }], ctx(T0 + i * 1000, i)));
  const journal = await w.run();
  expect(journal).toBeDefined();
  expect(w.calls).toHaveLength(1);
  expect(w.calls[0]!.message).toContain("<records>");
  const active = w.store.memory().list({ status: "active" });
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({ origin: "dream", factType: "fact", confidence: 0.8 });
  expect(w.store.memory().list({ status: "superseded" })).toHaveLength(3);
  expect(w.store.memory().audits().find(a => a.action === "dream.consolidated")!.detail).toMatchObject({ clusters: 1, merged: 1, superseded: 3 });
  await w.run(); // nothing left to cluster: no further call
  expect(w.calls).toHaveLength(1);
});

test("a merged:null answer, garbage, or a failing run leaves the store untouched and the Dream day succeeds", async () => {
  for (const answer of [() => '{"merged":null}', () => "no json", () => { throw new Error("boom"); }]) {
    const w = dreamWorld(answer);
    DUP.slice(0, 2).forEach((s, i) => seed(w.store, s, i));
    await w.run();
    expect(w.store.memory().list({ status: "active" })).toHaveLength(2);
  }
});

test("installation (group) Dream never consolidates", async () => {
  const f = makeDispatchFixture();
  const root = mkdtempSync(join(tmpdir(), "consolidation-group-"));
  dirs.push(root);
  const installation = f.bind("g1", "Agent", "协助。", { conversationKind: "group", dreamTime: "22:00" });
  const calls: GenericRunInput[] = [];
  const runtime = { async run(input: GenericRunInput) { calls.push(input); return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "r", status: "completed" as const, resultText: "{}", errorText: "" }; } };
  const service = new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime });
  await service.dream(installation, f.registry.resolveInstallationAgent(installation)!, "2026-11-02");
  expect(calls).toHaveLength(0);
});
