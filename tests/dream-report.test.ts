// B4 (design 2026-11-10 section B.2 item 4): the Dream report of a personal store, the nightly metrics snapshot and the owner's manual
// "整理一下": limit, single flight, and the guarantee that a manual run does not cancel the scheduled one.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DreamScheduler } from "../src/dream/dream-scheduler.ts";
import { DREAM_LEASE_END_EVENT, DREAM_LEASE_EVENT, DREAM_MANUAL_EVENT, DREAM_METRICS_EVENT, DreamBusyError, DreamService, MANUAL_DREAMS_PER_DAY } from "../src/dream/dream-service.ts";
import { recordExtractedFacts } from "../src/knowledge/fact-extractor.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService } from "../src/knowledge/personal-memory-service.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const dayKey = (day: number) => `2026-11-${String(day).padStart(2, "0")}`;

function world(options: { handler?: (input: GenericRunInput) => Promise<string> | string } = {}) {
  const f = makeDispatchFixture();
  const installation = f.bind("d1", "Agent", "协助。", { conversationKind: "direct", dreamTime: "03:30" });
  const agent = f.registry.resolveInstallationAgent(installation)!;
  const dir = mkdtempSync(join(tmpdir(), "dream-report-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir); managers.push(manager);
  const store = manager.open({ accountId: "acct-a", agentId: agent.agentId });
  let now = at(2, 1);
  const calls: GenericRunInput[] = [];
  const runtime = { async run(input: GenericRunInput) {
    calls.push(input);
    const text = input.correlationId.startsWith("dream:")
      ? JSON.stringify({ summary: "完成。", entries: [{ title: "t", content: "用户发布前总是先跑 smoke-all", fact_type: "procedure", source_handles: ["m1"] }] })
      : input.correlationId.startsWith("dream-") ? (await options.handler?.(input)) ?? "[]" : "";
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${input.correlationId}`, status: "completed" as const, resultText: text, errorText: "" };
  } };
  const service = new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime: options.handler === undefined ? runtime : { run: input => options.handler!(input) as never }, now: () => now });
  return { f, installation, agent, store, memory: store.memory(), manager, calls, service, runtime, setNow: (n: number) => { now = n; },
    say: (id: string, text: string, when: number) => store.retainInboundMessage({ inboxId: `in-${id}`, messageType: "text", actorId: "u1", actorDisplayName: "小明", text, occurredAt: when, recordedAt: when, actorKind: "human" }) };
}
type World = ReturnType<typeof world>;
const reportOf = (w: World, now = at(2, 9)) => createPersonalMemoryService({ manager: w.manager, now: () => now }).dreamReport({ accountId: "acct-a", agentId: w.agent.agentId });
const fact = (store: WorkspaceStore, statement: string, type: "fact" | "preference" = "fact", subject?: string) => {
  recordExtractedFacts(store.memory(), [{ type, statement, confidence: 0.6, ...(subject === undefined ? {} : { subject }) }], { sourceRuntimeRunId: `seed-${statement}`, sourceForgetEpoch: 0, createdByAgentId: "a", now: at(1, 8) });
  return store.memory().list({ status: "active" }).find(e => e.content === statement)!.candidateId;
};

test("report: no Dream yet reads as an empty night with the manual allowance", () => {
  const w = world();
  expect(reportOf(w)).toMatchObject({ night: null, learned: 0, merged: 0, superseded: 0, retired: 0, review: [], suggestConfirm: [], skillDrafts: [], trend: [], manual: { used: 0, limit: 2, canRun: true, reason: null, running: false } });
});

test("report: the night's learned / superseded / retired counts, review and suggestion items with short codes and excerpts, new drafts and the trend", async () => {
  const w = world({});
  w.say("1", "我发布前总是先跑 smoke-all", at(1, 20));
  const pinned = (() => {
    const created = w.memory.create({ origin: "operator", sourceRuntimeRunId: "pin", kind: "convention", installationKind: "direct", title: "p", content: "用户的部署工具是 jenkins 流水线", factType: "fact", learning: null,
      activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" }, use: "retrieval" }, createdAt: at(1, 8) });
    if (created.outcome !== "created") throw new Error("seed");
    return created.entry.candidateId;
  })();
  const next = fact(w.store, "用户现在改用 github actions 做部署");
  w.memory.recordCorrections([{ candidateId: pinned, byCandidateId: next }], "run-x", at(1, 21));
  const stale = fact(w.store, "用户的旧端口记录 port9000");
  for (let k = 0; k < 5; k += 1) w.memory.recordUsageSignals([{ candidateId: stale, signal: "ignored" }], `ig-${k}`, at(1, 22));
  const liked = fact(w.store, "用户常用的 sprint 节奏 cadence", "preference");
  for (let k = 0; k < 3; k += 1) w.memory.recordUsageSignals([{ candidateId: liked, signal: "cited" }], `ci-${k}`, at(1, 22));
  w.memory.addSkillCandidate({ name: "release-smoke", description: "d", body: "# t\n", sourceIds: [next], createdAt: at(2, 3) });
  w.setNow(at(2, 3, 30));
  await w.service.dream(w.installation, w.agent, dayKey(2), w.store);
  const report = reportOf(w);
  expect(report.night).toMatchObject({ day: dayKey(2), status: "ok", reason: "" });
  expect(report.learned).toBe(1);
  expect(report.retired).toBe(1);
  expect(report.retiredItems.map(i => i.candidateId)).toEqual([stale]);
  expect(report.review).toHaveLength(1);
  expect(report.review[0]).toMatchObject({ candidateId: pinned, shortCode: w.memory.get(pinned)!.shortCode, excerpt: "用户的部署工具是 jenkins 流水线",
    contradictedBy: { shortCode: w.memory.get(next)!.shortCode, excerpt: "用户现在改用 github actions 做部署" } });
  expect(report.suggestConfirm.map(i => i.candidateId)).toEqual([liked]);
  expect(report.skillDrafts.map(d => d.name)).toEqual(["release-smoke"]);
  expect(report.trend).toHaveLength(1);
  expect(report.trend[0]).toMatchObject({ day: dayKey(2), citedRate7d: 3 / 8 });
  // What the owner already acted on drops out of the lists.
  w.memory.retire(pinned, { actorId: "acct-a", role: "steward", via: "console" });
  w.memory.promote(liked, { actorId: "acct-a", role: "steward", via: "console" });
  const after = reportOf(w);
  expect(after.review).toEqual([]);
  expect(after.suggestConfirm).toEqual([]);
});

test("report: the trend keeps the last 14 nightly points; a skipped or failed night says why", async () => {
  const w = world();
  for (let day = 1; day <= 16; day += 1) {
    w.setNow(at(day, 3, 30));
    await w.service.dream(w.installation, w.agent, dayKey(day), w.store);
    // vary the active count so each day's snapshot differs
    fact(w.store, `用户第${day}天记下的事实 item${day}`);
  }
  const report = reportOf(w, at(16, 9));
  expect(report.trend).toHaveLength(14);
  expect(report.trend[0]!.day).toBe(dayKey(3));
  expect(report.trend.at(-1)!.day).toBe(dayKey(16));
  expect(report.night).toMatchObject({ day: dayKey(16), status: "skipped", reason: "没有新的对话需要整理" });
  w.store.recordDreamOutcome({ journal: { dreamDay: dayKey(17), status: "failed", rangeStartAt: 0, rangeEndAt: 0, messageCount: 0, chunkCount: 0, summary: "", entryCount: 0, runtimeRunIds: [], errorText: "model down" }, cursor: null, now: at(17, 4) });
  expect(reportOf(w, at(17, 9)).night).toMatchObject({ day: dayKey(17), status: "failed", reason: "model down" });
});

test("metrics snapshot: one dream.metrics row per night, a repeat Dream with nothing new writes none", async () => {
  const w = world();
  w.setNow(at(2, 3, 30));
  await w.service.dream(w.installation, w.agent, dayKey(2), w.store);
  await w.service.dream(w.installation, w.agent, dayKey(2), w.store);
  const rows = w.memory.auditEvents([DREAM_METRICS_EVENT]);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).toMatchObject({ day: dayKey(2), active: 0, citedRate7d: null, signals7d: { cited: 0, ignored: 0, corrected: 0, confirmed: 0 } });
});

// ---- manual runs -------------------------------------------------------------------------------------------------------------

test("manual: starts in the background, is limited to 2 per local day, and the third answers limit_reached with the reason in the report", async () => {
  const w = world();
  w.say("1", "我发布前总是先跑 smoke-all", at(1, 20));
  w.setNow(at(2, 10));
  const first = w.service.startManualPersonal(w.store, w.agent);
  expect(first).toEqual({ state: "started", day: dayKey(2), used: 1, limit: MANUAL_DREAMS_PER_DAY });
  await w.service.settled();
  expect(w.memory.list({ status: "active" }).map(e => e.content)).toContain("用户发布前总是先跑 smoke-all");
  expect(w.service.startManualPersonal(w.store, w.agent)).toMatchObject({ state: "started", used: 2 });
  await w.service.settled();
  expect(w.service.startManualPersonal(w.store, w.agent)).toEqual({ state: "limit_reached", used: 2, limit: 2 });
  const report = reportOf(w, at(2, 11));
  expect(report.manual).toMatchObject({ used: 2, limit: 2, canRun: false, running: false });
  expect(report.manual.reason).toContain("已用完");
  // The next local day starts again.
  w.setNow(at(3, 10));
  expect(w.service.startManualPersonal(w.store, w.agent)).toMatchObject({ state: "started", used: 1 });
  await w.service.settled();
  expect(w.memory.auditEvents([DREAM_MANUAL_EVENT])).toHaveLength(3);
});

test("manual: a Dream already in flight answers already_running (and the scheduler leaves it alone); the lease is released afterwards", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const seen: string[] = [];
  const w = world({ handler: async input => {
    seen.push(input.correlationId);
    if (input.correlationId.startsWith("dream:")) { await gate; return JSON.stringify({ summary: "完成。", entries: [] }); }
    return "[]";
  } });
  w.say("1", "我发布前总是先跑 smoke-all", at(1, 20));
  w.setNow(at(2, 10));
  expect(w.service.startManualPersonal(w.store, w.agent).state).toBe("started");
  expect(reportOf(w, at(2, 10)).manual).toMatchObject({ running: true, canRun: false, reason: "正在整理中" });
  expect(w.service.startManualPersonal(w.store, w.agent)).toEqual({ state: "already_running" });
  await expect(w.service.dream(w.installation, w.agent, dayKey(2), w.store)).rejects.toBeInstanceOf(DreamBusyError);
  // The scheduler swallows the busy signal: no failed journal row, no second run.
  const scheduler = new DreamScheduler({ registry: w.f.registry, workspaces: w.f.workspaceManager, service: w.service, installations: false, now: () => at(2, 10),
    personalMemory: { stores: () => [{ accountId: "acct-a", agentId: w.agent.agentId, installationIds: [] }], open: () => w.store }, resolveOwnerAgent: () => w.agent });
  await scheduler.tick(at(2, 10));
  expect(w.store.listDreamJournal().filter(j => j.status === "failed")).toEqual([]);
  expect(seen.filter(id => id.startsWith("dream:"))).toHaveLength(1);
  release();
  await w.service.settled();
  const lease = w.memory.auditEvents([DREAM_LEASE_EVENT]), ended = w.memory.auditEvents([DREAM_LEASE_END_EVENT]);
  expect(ended.map(e => e.detail.id)).toEqual(lease.map(e => e.detail.id));
  expect(reportOf(w, at(2, 11)).manual.running).toBe(false);
});

test("manual: it does not set the scheduler's last_dream_day guard, so the scheduled Dream of that day still runs", async () => {
  const w = world();
  w.say("1", "我发布前总是先跑 smoke-all", at(1, 20));
  expect(w.store.getDreamState().lastDreamDay).toBe("");
  w.setNow(at(2, 1)); // before the 03:30 Dream time
  w.service.startManualPersonal(w.store, w.agent);
  await w.service.settled();
  expect(w.memory.list({ status: "active" })).toHaveLength(1); // the manual run really dreamed
  expect(w.store.getDreamState().lastDreamDay).toBe("");
  const scheduler = new DreamScheduler({ registry: w.f.registry, workspaces: w.f.workspaceManager, service: w.service, installations: false, now: () => at(2, 4),
    personalMemory: { stores: () => [{ accountId: "acct-a", agentId: w.agent.agentId, installationIds: [] }], open: () => w.store }, resolveOwnerAgent: () => w.agent });
  w.setNow(at(2, 4));
  await scheduler.tick(at(2, 4));
  expect(w.store.getDreamState().lastDreamDay).toBe(dayKey(2));
  expect(w.memory.auditEvents([DREAM_LEASE_EVENT])).toHaveLength(2); // the manual run and the scheduled one
  // Once the day was dreamed by the scheduler, a manual run leaves the guard where it is.
  w.service.startManualPersonal(w.store, w.agent);
  await w.service.settled();
  expect(w.store.getDreamState().lastDreamDay).toBe(dayKey(2));
});

test("manual: refuses a store that is not a personal memory store", () => {
  const w = world();
  expect(() => w.service.startManualPersonal(w.f.workspaceManager.open(w.installation), w.agent)).toThrow("personal Dream requires a personal memory store");
});
