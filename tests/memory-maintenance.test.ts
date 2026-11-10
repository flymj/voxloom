// B3 (design 2026-11-10 section B.2 item 3): the nightly maintenance of a personal store: corrections, stale, promotion suggestions and
// the optional model contradiction check; plus its Dream wiring, idempotency and the guarantee that confirmed rows are never changed.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DreamService } from "../src/dream/dream-service.ts";
import { recordExtractedFacts } from "../src/knowledge/fact-extractor.ts";
import type { FactType, MemoryActor, MemoryLifecycleService } from "../src/knowledge/memory-lifecycle.ts";
import {
  CONTRADICTION_GROUPS_PER_DAY, CORRECTED_RETIRE_MIN_RUNS, MAINTENANCE_EVENT, parseContradictionPairs, planContradictionGroups, planMaintenance, runNightlyMaintenance,
  STALE_MIN_IGNORED, STALE_RETIRES_PER_NIGHT, SUGGEST_CONFIRM_MAX, type MaintenanceDeps, type MaintenanceEventDetail,
} from "../src/knowledge/memory-maintenance.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };

const OWNER: MemoryActor = { actorId: "acct-1", role: "steward", via: "console" };
const OPERATOR: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const T0 = new Date(2026, 9, 20, 9, 0).getTime();
const NOW = new Date(2026, 10, 2, 3, 30).getTime();
const DAY = "2026-11-02";

function personal(): WorkspaceStore {
  const manager = new PersonalMemoryManager(tmp("maint-"));
  managers.push(manager);
  return manager.open({ accountId: "acct-1", agentId: "agent-1" });
}
let seq = 0;
/** An active unconfirmed observation (extractor origin) with a statement unlike any other seeded one. */
function fact(store: WorkspaceStore, statement: string, type: FactType = "fact", subject?: string): string {
  seq += 1;
  recordExtractedFacts(store.memory(), [{ type, statement, confidence: 0.6, ...(subject === undefined ? {} : { subject }) }],
    { sourceRuntimeRunId: `seed-${seq}`, sourceForgetEpoch: 0, createdByAgentId: "agent-1", now: T0 + seq * 1000 });
  const entry = store.memory().list({ status: "active" }).find(e => e.content === statement);
  if (entry === undefined) throw new Error(`seed failed: ${statement}`);
  return entry.candidateId;
}
function confirmed(store: WorkspaceStore, statement: string, use: "retrieval" | "profile" = "retrieval", subject: string | null = null): string {
  seq += 1;
  const created = store.memory().create({
    origin: "operator", sourceRuntimeRunId: `conf-${seq}`, kind: "convention", installationKind: "direct", title: statement.slice(0, 40), content: statement,
    factType: "fact", subject, learning: null, activate: { tier: "confirmed", actor: OPERATOR, use }, createdAt: T0 + seq * 1000,
  });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry.candidateId;
}
/** `n` signals of one kind, each from its own run, all recorded before NOW. */
function signal(memory: MemoryLifecycleService, id: string, kind: "cited" | "ignored" | "corrected" | "confirmed", n: number, base = T0 + 100_000): void {
  for (let k = 0; k < n; k += 1) memory.recordUsageSignals([{ candidateId: id, signal: kind }], `${kind}-${id}-${k}-${base}`, base + k);
}
/** A `corrected` signal in one run with the audit row that names the replacing fact. */
function correct(memory: MemoryLifecycleService, id: string, by: string | null, run: string, at = T0 + 200_000): void {
  memory.recordCorrections([{ candidateId: id, byCandidateId: by }], run, at);
}
const NO_MODEL: Pick<MaintenanceDeps, "ask" | "stable"> = { ask: async () => { throw new Error("no model call expected"); }, stable: () => true };
const night = (memory: MemoryLifecycleService, over: Partial<MaintenanceDeps> = {}) =>
  runNightlyMaintenance(memory, { day: DAY, now: NOW, mergedTonight: new Set(), budget: 0, ...NO_MODEL, ...over });
const status = (memory: MemoryLifecycleService, id: string) => memory.get(id)!.status;
const events = (memory: MemoryLifecycleService) => memory.auditEvents([MAINTENANCE_EVENT]).map(e => e.detail as unknown as MaintenanceEventDetail);

// ---- rule 1: corrections ----------------------------------------------------------------------------------------------------

test("a corrected unconfirmed observation is superseded by the active fact that corrected it (status, pointer, audit)", async () => {
  const store = personal(), memory = store.memory();
  const old = fact(store, "用户的部署工具是 jenkins 流水线");
  const next = fact(store, "用户现在改用 github actions 做部署");
  correct(memory, old, next, "run-c1");
  const result = await night(memory);
  expect(status(memory, old)).toBe("superseded");
  expect(status(memory, next)).toBe("active");
  expect(memory.get(next)!.supersedesCandidateId).toBe(old);
  expect(memory.audits().filter(a => a.action === "supersede" && a.reason === "dream_maint_corrected" && a.candidateId === old)).toHaveLength(1);
  expect(result.superseded).toEqual([memory.get(old)!.shortCode]);
  expect(result.counts).toMatchObject({ superseded: 1, retired: 0 });
});

test("a confirmed or profile memory is never changed automatically: it is listed under review with the contradicting fact", async () => {
  const store = personal(), memory = store.memory();
  const pinned = confirmed(store, "用户的部署工具是 jenkins 流水线");
  const profile = confirmed(store, "用户习惯用 vim 编辑器写代码", "profile");
  const next = fact(store, "用户现在改用 github actions 做部署");
  correct(memory, pinned, next, "run-p1");
  correct(memory, profile, null, "run-p2");
  correct(memory, profile, null, "run-p3");
  const result = await night(memory);
  expect(status(memory, pinned)).toBe("active");
  expect(status(memory, profile)).toBe("active");
  expect(memory.get(pinned)!.tier).toBe("confirmed");
  expect(result.review.sort()).toEqual([memory.get(pinned)!.shortCode, memory.get(profile)!.shortCode].sort());
  expect(result.reviewBy[memory.get(pinned)!.shortCode]).toBe(memory.get(next)!.shortCode);
  expect(result.counts).toMatchObject({ superseded: 0, retired: 0, review: 2 });
  // The lifecycle primitives refuse them even when a plan names them.
  expect(memory.maintenanceRetire(pinned, "dream_maint_stale", NOW)).toBe(false);
  expect(memory.maintenanceSupersede(profile, next, "dream_maint_corrected", NOW)).toBe(false);
  expect(status(memory, pinned)).toBe("active");
});

test("a correction made before the owner confirmed the memory is not a review item; one made after it is", async () => {
  const store = personal(), memory = store.memory();
  const id = fact(store, "用户的评审习惯是先看测试再看实现");
  correct(memory, id, null, "run-before", T0 + 1000);
  memory.promote(id, OWNER, undefined, T0 + 5000);
  memory.recordUsageSignals([{ candidateId: id, signal: "confirmed" }], "", T0 + 5000);
  expect((await night(memory)).review).toEqual([]);
  correct(memory, id, null, "run-after", T0 + 9000);
  expect((await night(memory, { now: NOW + 1 })).review).toEqual([memory.get(id)!.shortCode]);
  expect(status(memory, id)).toBe("active");
});

test("no surviving correctedBy: one correcting run changes nothing, two distinct runs retire the observation (reversibly)", async () => {
  const store = personal(), memory = store.memory();
  const once = fact(store, "用户的周报发给团队群");
  const twice = fact(store, "用户的预算归口部门是财务运营");
  const replaced = fact(store, "用户把周报改成发邮件");
  correct(memory, once, null, "r1");
  correct(memory, twice, replaced, "r2");
  correct(memory, twice, null, "r3");
  memory.maintenanceRetire(replaced, "test_setup", T0 + 300_000); // the replacement did not survive
  expect(CORRECTED_RETIRE_MIN_RUNS).toBe(2);
  const result = await night(memory);
  expect(status(memory, once)).toBe("active");
  expect(status(memory, twice)).toBe("retired");
  expect(result.retired).toEqual([memory.get(twice)!.shortCode]);
  // The owner can bring it back, and the same evidence does not retire it again.
  memory.restore(twice, OWNER, NOW + 1000);
  expect(status(memory, twice)).toBe("active");
  await night(memory, { now: NOW + 2000 });
  expect(status(memory, twice)).toBe("active");
});

// ---- rule 2: stale ----------------------------------------------------------------------------------------------------------

test("stale: fact, decision and episode with >=5 ignored and no cited/confirmed are retired; preference and procedure are not", async () => {
  const store = personal(), memory = store.memory();
  const types: FactType[] = ["fact", "decision", "episode", "preference", "procedure"];
  const ids = types.map((type, i) => { const id = fact(store, `用户记录了第${i}号事项 ${type} 关于 vendor${i}`, type); signal(memory, id, "ignored", STALE_MIN_IGNORED); return id; });
  const fewer = fact(store, "用户只被忽略了四次的事实 alpha"); signal(memory, fewer, "ignored", STALE_MIN_IGNORED - 1);
  const used = fact(store, "用户被引用过一次的事实 beta"); signal(memory, used, "ignored", 8); signal(memory, used, "cited", 1, T0 + 500_000);
  const kept = fact(store, "用户确认过的事实 gamma"); signal(memory, kept, "ignored", 8); signal(memory, kept, "confirmed", 1, T0 + 500_000);
  const result = await night(memory);
  expect(ids.map(id => status(memory, id))).toEqual(["retired", "retired", "retired", "active", "active"]);
  for (const id of [fewer, used, kept]) expect(status(memory, id)).toBe("active");
  expect(result.retired).toHaveLength(3);
  expect(memory.audits().filter(a => a.reason === "dream_maint_stale")).toHaveLength(3);
});

test("stale retires at most 20 per night (across that night's runs), the rest on the next night", async () => {
  const store = personal(), memory = store.memory();
  const ids = Array.from({ length: 25 }, (_, i) => { const id = fact(store, `用户的旧事实编号${i} 主题 topic${i}x`); signal(memory, id, "ignored", 5 + (i % 3)); return id; });
  const first = await night(memory);
  expect(first.counts.retired).toBe(STALE_RETIRES_PER_NIGHT);
  expect(ids.filter(id => status(memory, id) === "retired")).toHaveLength(20);
  const again = await night(memory);
  expect(again.counts.retired).toBe(0);
  expect(ids.filter(id => status(memory, id) === "retired")).toHaveLength(20);
  await night(memory, { day: "2026-11-03", now: NOW + 86_400_000 });
  expect(ids.filter(id => status(memory, id) === "retired")).toHaveLength(25);
});

test("stale evidence older than the owner's restore does not retire it again; new evidence does", async () => {
  const store = personal(), memory = store.memory();
  const id = fact(store, "用户去年的搬家计划 relocate");
  signal(memory, id, "ignored", 5);
  await night(memory);
  expect(status(memory, id)).toBe("retired");
  memory.restore(id, OWNER, NOW + 10);
  await night(memory, { day: "2026-11-03", now: NOW + 86_400_000 });
  expect(status(memory, id)).toBe("active");
  signal(memory, id, "ignored", 5, NOW + 100_000);
  await night(memory, { day: "2026-11-04", now: NOW + 2 * 86_400_000 });
  expect(status(memory, id)).toBe("retired");
});

// ---- rule 3: promotion suggestions -------------------------------------------------------------------------------------------

test("suggestConfirm: >=3 cited runs and never corrected, most cited first, at most 5, no status change", async () => {
  const store = personal(), memory = store.memory();
  const cited = Array.from({ length: 7 }, (_, i) => { const id = fact(store, `用户常被引用的偏好${i} 关于 theme${i}q`, "preference"); signal(memory, id, "cited", 3 + i); return id; });
  const twice = fact(store, "用户只被引用两次的事实 delta"); signal(memory, twice, "cited", 2);
  const corrected = fact(store, "用户被引用又被纠正的事实 epsilon"); signal(memory, corrected, "cited", 9); correct(memory, corrected, null, "rc");
  const result = await night(memory);
  expect(SUGGEST_CONFIRM_MAX).toBe(5);
  expect(result.suggestConfirm).toEqual([6, 5, 4, 3, 2].map(i => memory.get(cited[i]!)!.shortCode));
  for (const id of [...cited, twice, corrected]) expect(memory.get(id)!.tier).toBe("observation");
  expect(status(memory, corrected)).toBe("active");
  expect(result.suggestConfirm).not.toContain(memory.get(twice)!.shortCode);
});

// ---- idempotency ------------------------------------------------------------------------------------------------------------

test("running maintenance twice changes nothing the second time (statuses, audit rows, event)", async () => {
  const store = personal(), memory = store.memory();
  const old = fact(store, "用户的部署工具是 jenkins 流水线"); const next = fact(store, "用户现在改用 github actions 做部署"); correct(memory, old, next, "i1");
  const stale = fact(store, "用户的旧端口记录 port9000"); signal(memory, stale, "ignored", 6);
  const good = fact(store, "用户常用的 sprint 节奏 cadence", "preference"); signal(memory, good, "cited", 4);
  const pinned = confirmed(store, "用户确认的发布窗口是周四"); correct(memory, pinned, null, "i2");
  await night(memory);
  const snapshot = () => JSON.stringify([memory.list({ status: "all" as never }).map(e => [e.candidateId, e.status, e.revision]), memory.audits().length]);
  const before = snapshot();
  const second = await night(memory);
  expect(snapshot()).toBe(before);
  expect(second.counts).toMatchObject({ superseded: 0, retired: 0, review: 1, suggestConfirm: 1 });
  expect(events(memory)).toHaveLength(1);
});

test("the planner is pure: the same evidence gives the same plan and nothing is mutated", () => {
  const store = personal(), memory = store.memory();
  const id = fact(store, "用户的旧端口记录 port9000"); signal(memory, id, "ignored", 6);
  const input = { entries: memory.list({ status: "active" }), signals: memory.usageSignalRows(), corrections: [], marks: new Map<string, number>(), now: NOW };
  const a = planMaintenance(input), b = planMaintenance(input);
  expect(a).toEqual(b);
  expect(a.retire).toEqual([{ id, reason: "dream_maint_stale" }]);
  expect(status(memory, id)).toBe("active");
});

// ---- rule 4: contradiction check ---------------------------------------------------------------------------------------------

function pairWorld() {
  const store = personal(), memory = store.memory();
  const older = fact(store, "用户的主力编辑器是 vscode", "fact", "编辑器");
  const newer = fact(store, "用户已经换成 zed 作为日常编辑器", "fact", " 编辑器 ");
  return { store, memory, older, newer };
}
const answering = (text: string | null, seen: ContradictionSeen[] = []): MaintenanceDeps["ask"] => async group => { seen.push(group.entries.map(e => e.candidateId)); return text; };
type ContradictionSeen = string[];

test("contradiction: the older unconfirmed observation is superseded by the newer fact; one call per group, counted for the budget", async () => {
  const { memory, older, newer } = pairWorld();
  const seen: ContradictionSeen[] = [];
  const result = await night(memory, { budget: 3, ask: answering('[{"older":1,"newer":2}]', seen) });
  expect(seen).toEqual([[older, newer]]);
  expect(status(memory, older)).toBe("superseded");
  expect(status(memory, newer)).toBe("active");
  expect(result.contradictionGroups).toBe(1);
  expect(result.superseded).toEqual([memory.get(older)!.shortCode]);
  expect(memory.audits().some(a => a.action === "supersede" && a.reason === "dream_maint_contradicted" && a.candidateId === older)).toBe(true);
});

test("contradiction: a confirmed older statement goes to review, not to supersede; a reversed pair is ignored", async () => {
  const store = personal(), memory = store.memory();
  const pinned = confirmed(store, "用户的主力编辑器是 vscode", "retrieval", "编辑器");
  const newer = fact(store, "用户已经换成 zed 作为日常编辑器", "fact", "编辑器");
  const group = planContradictionGroups(memory.list({ status: "active" }), NOW)[0]!;
  expect(group.entries.map(e => e.candidateId)).toEqual([pinned, newer]);
  const result = await night(memory, { budget: 3, ask: answering('[{"older":1,"newer":2}]') });
  expect(status(memory, pinned)).toBe("active");
  expect(memory.get(pinned)!.tier).toBe("confirmed");
  expect(result.review).toEqual([memory.get(pinned)!.shortCode]);
  expect(result.reviewBy[memory.get(pinned)!.shortCode]).toBe(memory.get(newer)!.shortCode);
  const w = pairWorld();
  await night(w.memory, { budget: 3, ask: answering('[{"older":2,"newer":1}]') });
  expect(status(w.memory, w.older)).toBe("active");
  expect(status(w.memory, w.newer)).toBe("active");
});

test("contradiction: invalid JSON or a failed call changes nothing and is recorded as skipped; invalid ids are dropped", async () => {
  const bad = pairWorld();
  const invalid = await night(bad.memory, { budget: 3, ask: answering("没有矛盾") });
  expect(invalid.skipped).toEqual({ contradictionInvalid: 1 });
  const failed = pairWorld();
  const result = await night(failed.memory, { budget: 3, ask: answering(null) });
  expect(result.skipped).toEqual({ contradictionFailed: 1 });
  expect(result.contradictionGroups).toBe(1);
  for (const w of [bad, failed]) { expect(status(w.memory, w.older)).toBe("active"); expect(status(w.memory, w.newer)).toBe("active"); }
  expect(parseContradictionPairs('[{"older":1,"newer":9},{"older":2,"newer":2},{"older":"a"},{"older":1,"newer":2}]', 3)).toEqual([{ older: 1, newer: 2 }]);
  expect(parseContradictionPairs("{}", 3)).toBeNull();
  // An invalid answer is remembered as judged; a failed call is retried the next night.
  const again = await night(bad.memory, { day: "2026-11-03", now: NOW + 86_400_000, budget: 3, ask: answering("[]") });
  expect(again.contradictionGroups).toBe(0);
  const retry = await night(failed.memory, { day: "2026-11-03", now: NOW + 86_400_000, budget: 3, ask: answering("[]") });
  expect(retry.contradictionGroups).toBe(1);
});

test("contradiction: an exhausted budget skips the model silently; at most 2 groups a day; a judged group is not asked again", async () => {
  const store = personal(), memory = store.memory();
  const groups = ["编辑器", "浏览器", "终端"].map(subject => [fact(store, `用户旧的${subject}选择 ${subject}A`, "fact", subject), fact(store, `用户新的${subject}选择 ${subject}B`, "fact", subject)]);
  const seen: ContradictionSeen[] = [];
  const silent = await night(memory, { budget: 0, ask: answering("[]", seen) });
  expect(seen).toEqual([]);
  expect(silent.contradictionGroups).toBe(0);
  expect(silent.skipped).toEqual({});
  const first = await night(memory, { day: "2026-11-03", now: NOW + 86_400_000, budget: 3, ask: answering("[]", seen) });
  expect(CONTRADICTION_GROUPS_PER_DAY).toBe(2);
  expect(first.contradictionGroups).toBe(2);
  expect(seen).toHaveLength(2);
  const second = await night(memory, { day: "2026-11-04", now: NOW + 2 * 86_400_000, budget: 3, ask: answering("[]", seen) });
  expect(second.contradictionGroups).toBe(1);
  expect(new Set(seen.map(g => g.join())).size).toBe(3);
  void groups;
  // One remaining unit of the shared budget limits the day to one group.
  const solo = personal(); fact(solo, "用户旧的字体选择 fontA", "fact", "字体"); fact(solo, "用户新的字体选择 fontB", "fact", "字体");
  fact(solo, "用户旧的主题选择 themeA", "fact", "主题"); fact(solo, "用户新的主题选择 themeB", "fact", "主题");
  expect((await night(solo.memory(), { budget: 1, ask: answering("[]") })).contradictionGroups).toBe(1);
});

test("contradiction groups: 2..8 members, a shared normalised subject, at least one unconfirmed observation; sensitive, expired, merged-tonight excluded", () => {
  const store = personal(), memory = store.memory();
  fact(store, "用户的单条主题事实 solo", "fact", "孤立");
  const nine = Array.from({ length: 9 }, (_, i) => fact(store, `用户的大主题事实第${i}条 big${i}z`, "fact", "大主题"));
  const ok = [fact(store, "用户的语言偏好之一 langA", "fact", "Language"), fact(store, "用户的语言偏好之二 langB", "fact", " language ")];
  const merged = [fact(store, "用户的构建工具之一 buildA", "fact", "构建"), fact(store, "用户的构建工具之二 buildB", "fact", "构建")];
  const onlyPinned = [confirmed(store, "用户的证书之一 certA", "retrieval", "证书"), confirmed(store, "用户的证书之二 certB", "retrieval", "证书")];
  void nine; void onlyPinned;
  const groups = planContradictionGroups(memory.list({ status: "active" }), NOW, { mergedTonight: new Set([merged[0]!]) });
  expect(groups.map(g => g.entries.map(e => e.candidateId))).toEqual([ok]);
  expect(groups[0]!.subject).toBe("language");
  expect(planContradictionGroups(memory.list({ status: "active" }), NOW, { checked: new Set([groups[0]!.key]), mergedTonight: new Set(merged) })).toEqual([]);
});

// ---- the Dream wiring --------------------------------------------------------------------------------------------------------

function dreamWorld(handler: (input: GenericRunInput) => string = () => "[]") {
  const f = makeDispatchFixture();
  const installation = f.bind("m1", "Agent", "协助。", { conversationKind: "direct", dreamTime: "03:30" });
  const manager = new PersonalMemoryManager(tmp("maint-dream-"));
  managers.push(manager);
  const store = manager.open({ accountId: "acct-a", agentId: installation.agentId });
  const calls: GenericRunInput[] = [];
  let now = NOW;
  const runtime = { async run(input: GenericRunInput) {
    calls.push(input);
    const text = input.correlationId.startsWith("dream:") ? JSON.stringify({ summary: "完成。", entries: [] }) : handler(input);
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${input.correlationId}`, status: "completed" as const, resultText: text, errorText: "" };
  } };
  const service = new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => now });
  const agent = f.registry.resolveInstallationAgent(installation)!;
  return { store, memory: store.memory(), calls, service, agent, installation, f, setNow: (n: number) => { now = n; },
    dream: (day = DAY) => service.dream(installation, agent, day, store) };
}

test("Dream: a personal Dream runs maintenance after consolidation and writes one dream.maintenance event; a second Dream the same day changes nothing", async () => {
  const w = dreamWorld(input => input.correlationId.startsWith("dream-contradiction:") ? '[{"older":1,"newer":2}]' : '{"merged":null}');
  const old = fact(w.store, "用户的主力编辑器是 vscode", "fact", "编辑器");
  const next = fact(w.store, "用户已经换成 zed 作为日常编辑器", "fact", "编辑器");
  const stale = fact(w.store, "用户的旧端口记录 port9000"); signal(w.memory, stale, "ignored", 6);
  await w.dream();
  expect(status(w.memory, old)).toBe("superseded");
  expect(status(w.memory, stale)).toBe("retired");
  expect(status(w.memory, next)).toBe("active");
  const [event] = events(w.memory);
  expect(event).toMatchObject({ day: DAY, superseded: [w.memory.get(old)!.shortCode], retired: [w.memory.get(stale)!.shortCode], contradictionGroups: 1 });
  expect(w.calls.filter(c => c.correlationId.startsWith("dream-contradiction:"))).toHaveLength(1);
  const before = JSON.stringify([w.memory.list({ status: "all" as never }).map(e => [e.candidateId, e.status, e.revision]), w.memory.audits().filter(a => a.action !== "dream.lease" && a.action !== "dream.lease_end").length]);
  const callsBefore = w.calls.length;
  await w.dream();
  expect(JSON.stringify([w.memory.list({ status: "all" as never }).map(e => [e.candidateId, e.status, e.revision]), w.memory.audits().filter(a => a.action !== "dream.lease" && a.action !== "dream.lease_end").length])).toBe(before);
  expect(w.calls.length).toBe(callsBefore);
  expect(events(w.memory)).toHaveLength(1);
});

test("Dream: consolidation and skill polish take the shared daily model budget first; with it spent the contradiction check is skipped silently", async () => {
  const w = dreamWorld();
  fact(w.store, "用户的主力编辑器是 vscode", "fact", "编辑器");
  fact(w.store, "用户已经换成 zed 作为日常编辑器", "fact", "编辑器");
  w.memory.recordAudit("dream.consolidated", { day: DAY, clusters: 3, merged: 0, superseded: 0 });
  await w.dream();
  expect(w.calls.filter(c => c.correlationId.startsWith("dream-contradiction:"))).toHaveLength(0);
  expect(events(w.memory)[0]).toMatchObject({ contradictionGroups: 0, skipped: {} });
});

test("Dream: a failing maintenance step never fails the Dream day", async () => {
  const w = dreamWorld(() => { throw new Error("model down"); });
  fact(w.store, "用户的主力编辑器是 vscode", "fact", "编辑器");
  fact(w.store, "用户已经换成 zed 作为日常编辑器", "fact", "编辑器");
  const journal = await w.dream();
  expect(journal.dreamDay).toBe(DAY);
  expect(events(w.memory)[0]).toMatchObject({ skipped: { contradictionFailed: 1 } });
});

test("a group (installation) Dream is untouched: no maintenance, metrics or lease rows, no extra model calls", async () => {
  const f = makeDispatchFixture();
  const installation = f.bind("g1", "Agent", "协助。", { conversationKind: "group", dreamTime: "03:30" });
  const store = f.workspaceManager.open(installation);
  store.retainInboundMessage({ inboxId: "in-1", messageType: "text", actorId: "u1", actorDisplayName: "小明", text: "生产端口是 9443", occurredAt: T0, recordedAt: T0, actorKind: "human" });
  const calls: string[] = [];
  const runtime = { async run(input: GenericRunInput) {
    calls.push(input.correlationId);
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "r", status: "completed" as const, resultText: JSON.stringify({ summary: "完成。", entries: [] }), errorText: "" };
  } };
  await new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => NOW }).dream(installation, f.registry.resolveInstallationAgent(installation)!, DAY);
  expect(calls.every(id => id.startsWith("dream:"))).toBe(true);
  expect(store.memory().audits().map(a => a.action).filter(a => a.startsWith("dream."))).toEqual([]);
});
