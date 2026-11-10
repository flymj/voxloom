// B1 (design 2026-11-10 section B): personal Dream prompt, atomic-fact entries, valid_until honoured on read, a relevance floor
// for personal retrieval, and the scope-aware truncation marker. Group behaviour is asserted unchanged next to each personal one.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DREAM_INSTRUCTION, DreamService, parseDreamOutput, PERSONAL_DREAM_INSTRUCTION } from "../src/dream/dream-service.ts";
import { parseValidUntil } from "../src/knowledge/atomic-fact.ts";
import { recordExtractedFacts } from "../src/knowledge/fact-extractor.ts";
import {
  PERSONAL_TRUNCATION_MARKER, planForegroundMemory, renderMemorySections, RETRIEVAL_ENTRY_CHAR_LIMIT, TRUNCATION_MARKER,
} from "../src/knowledge/memory-profile.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService } from "../src/knowledge/personal-memory-service.ts";
import { PERSONAL_RELEVANCE_FLOOR, KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { planPersonalConsolidation } from "../src/knowledge/memory-consolidation.ts";
import { planSkillClusters } from "../src/memory/skill-candidates.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
const stores: WorkspaceStore[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
const NOW = new Date(2026, 10, 2, 3, 30).getTime();
const SAID = new Date(2026, 10, 1, 8, 0).getTime();

function personalStore() {
  const manager = new PersonalMemoryManager(tmp("b1-"));
  managers.push(manager);
  return { manager, store: manager.open({ accountId: "acct-1", agentId: "agent-1" }), scope: { accountId: "acct-1", agentId: "agent-1" } };
}
function groupStore() {
  const store = WorkspaceStore.open({ workspacesDir: join(tmp("b1-g-"), "workspaces"), workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  stores.push(store);
  return store;
}
let seq = 0;
/** An active observation without lifecycle fact metadata, the shape both lines store. */
function observe(store: WorkspaceStore, content: string, extra: { validUntil?: number | null; createdAt?: number } = {}): string {
  seq += 1;
  const created = store.memory().create({
    origin: "dream", sourceRuntimeRunId: `b1:${seq}`, title: content.slice(0, 40), content, learning: { sourceForgetEpoch: 0 },
    activate: { tier: "observation" }, createdAt: extra.createdAt ?? NOW, ...(extra.validUntil === undefined ? {} : { validUntil: extra.validUntil }),
  });
  if (created.outcome !== "created") throw new Error(`seed ${created.outcome}`);
  return created.entry.candidateId;
}
const hits = (store: WorkspaceStore, query: string, mode: "small" | "large" = "small") =>
  new KnowledgeRetriever(store, { sources: "dynamic", unconfirmed: "include", now: () => NOW }).search(query, { trace: false, mode }).hits.map(hit => hit.segmentId);

// ---- D1 / D2: personal Dream -------------------------------------------------------------------------------------

function dreamWorld(entries: Array<Record<string, unknown>>, options: { group?: boolean; merge?: boolean } = {}) {
  const f = makeDispatchFixture();
  const installation = f.bind("d1", "Agent", "协助。", { conversationKind: options.group === true ? "group" : "direct", dreamTime: "22:00" });
  const manager = new PersonalMemoryManager(tmp("b1-dream-"));
  managers.push(manager);
  const personal = manager.open({ accountId: "acct-a", agentId: installation.agentId });
  const target = options.group === true ? f.workspaceManager.open(installation) : personal;
  target.retainInboundMessage({ inboxId: "in-1", messageType: "text", actorId: "u1", actorDisplayName: "小明", text: "我发布 billing 服务时总是先跑 smoke-all", occurredAt: SAID, recordedAt: SAID, actorKind: "human" });
  const calls: GenericRunInput[] = [];
  const runtime = { async run(input: GenericRunInput) {
    calls.push(input);
    const text = input.correlationId.startsWith("dream-skill:") ? "1. Run smoke-all\n2. Tag the release"
      : input.correlationId.startsWith("dream-consolidate:") ? options.merge === false ? '{"merged":null}' : JSON.stringify({ merged: { kind: "fact", content: "user deploys billing service with blue green strategy every friday", rationale: "same" } })
      : JSON.stringify({ summary: "完成。", entries: entries.map(entry => ({ source_handles: ["m1"], ...entry })) });
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${input.correlationId}`, status: "completed" as const, resultText: text, errorText: "" };
  } };
  const service = new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => NOW });
  const agent = f.registry.resolveInstallationAgent(installation)!;
  return { store: target, calls, run: () => service.dream(installation, agent, "2026-11-02", options.group === true ? undefined : personal) };
}
const dreamPrompt = (calls: GenericRunInput[]) => calls.find(call => call.correlationId.startsWith("dream:"))!.instructions.at(-1)!;

test("D1: a personal Dream uses the personal prompt; a group Dream keeps the group prompt", async () => {
  const personal = dreamWorld([]);
  await personal.run();
  expect(dreamPrompt(personal.calls)).toBe(PERSONAL_DREAM_INSTRUCTION);
  expect(PERSONAL_DREAM_INSTRUCTION).not.toContain("不要提炼关于某位成员个人的信息");
  for (const needle of ["偏好", "惯用的做法或流程", "source_handles", "fact_type", "200", "密钥"]) expect(PERSONAL_DREAM_INSTRUCTION).toContain(needle);
  const group = dreamWorld([], { group: true });
  await group.run();
  expect(dreamPrompt(group.calls)).toBe(DREAM_INSTRUCTION);
  expect(DREAM_INSTRUCTION).toContain("不要提炼关于某位成员个人的信息");
  expect(DREAM_INSTRUCTION).not.toContain("fact_type");
});

test("D1: the parser reads the optional atomic-fact fields and parses group output exactly as before", () => {
  const withFields = parseDreamOutput(JSON.stringify({ summary: "s", entries: [
    { title: "t", content: "用户喜欢红茶", fact_type: "preference", subject: "饮食", valid_until: "2099-01-01", confidence: 0.9, source_handles: ["m1"] },
    { title: "t2", content: "用户的值", valid_until: null, source_handles: ["m1"] },
  ] }));
  expect(withFields.entries[0]).toEqual({ title: "t", content: "用户喜欢红茶", fact_type: "preference", subject: "饮食", valid_until: "2099-01-01", confidence: 0.9, source_handles: ["m1"] });
  expect(withFields.entries[1]).toEqual({ title: "t2", content: "用户的值", source_handles: ["m1"] });
  expect(parseDreamOutput(JSON.stringify({ summary: "s", entries: [{ title: "t", content: "c", kind: "solution", source_handles: ["m1"] }] })).entries)
    .toEqual([{ title: "t", content: "c", kind: "solution", source_handles: ["m1"] }]);
});

test("D2: a personal Dream entry is stored with fact_type/subject/valid_until/confidence; unknown or missing type becomes fact", async () => {
  const w = dreamWorld([
    { title: "喝茶", content: "用户喜欢喝红茶,不加糖", fact_type: "preference", subject: "饮食", confidence: 0.9, valid_until: "2099-01-01" },
    { title: "未知类型", content: "用户的项目代号是 aurora", fact_type: "banana" },
    { title: "无类型", content: "用户在杭州工作" },
  ]);
  await w.run();
  const byContent = new Map(w.store.memory().list({ status: "active" }).map(entry => [entry.content, entry]));
  const tea = byContent.get("用户喜欢喝红茶,不加糖")!;
  expect(tea).toMatchObject({ origin: "dream", factType: "preference", subject: "饮食", confidence: 0.9 });
  expect(tea.validUntil).toBe(new Date(2099, 0, 1, 23, 59, 59, 999).getTime());
  expect(tea.statementDigest).not.toBeNull();
  expect(byContent.get("用户的项目代号是 aurora")).toMatchObject({ factType: "fact", confidence: 0.6 });
  expect(byContent.get("用户在杭州工作")).toMatchObject({ factType: "fact" });
});

test("D2: an entry over 200 characters is rejected for a personal store", async () => {
  const w = dreamWorld([{ title: "长", content: `用户${"很".repeat(205)}`, fact_type: "fact" }]);
  await w.run();
  expect(w.store.memory().list({ status: "active" })).toHaveLength(0);
  expect(w.store.memory().audits().some(a => a.action === "dream_validation")).toBe(true);
});

test("D2: a secret is refused through the shared gate", async () => {
  const w = dreamWorld([{ title: "凭证", content: "用户的密钥是 AKIAIOSFODNN7EXAMPLE", fact_type: "fact" }]);
  await w.run();
  expect(w.store.memory().list({ status: "active" })).toHaveLength(0);
});

test("D2: a statement whose digest already exists renews the row instead of adding a duplicate", async () => {
  const w = dreamWorld([{ title: "茶", content: "用户喜欢喝红茶", fact_type: "preference" }]);
  recordExtractedFacts(w.store.memory(), [{ type: "preference", statement: "用户喜欢喝红茶", confidence: 0.8 }],
    { sourceRuntimeRunId: "seed", sourceForgetEpoch: 0, createdByAgentId: "agent", now: NOW - 40 * 24 * 3_600_000 });
  const before = w.store.memory().list({ status: "active" });
  expect(before).toHaveLength(1);
  await w.run();
  const after = w.store.memory().list({ status: "active" });
  expect(after).toHaveLength(1);
  expect(after[0]!.candidateId).toBe(before[0]!.candidateId);
  expect(after[0]!.expiresAt!).toBeGreaterThan(before[0]!.expiresAt!);
});

test("D2: group Dream entries stay without fact metadata, even when the model claims some", async () => {
  const w = dreamWorld([{ title: "端口", content: "生产端口是 9443。", kind: "solution", fact_type: "procedure", subject: "x", valid_until: "2099-01-01" }], { group: true });
  await w.run();
  const rows = w.store.memory().list();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ factType: null, subject: null, validUntil: null, confidence: null, statementDigest: null });
});

test("D2: personal Dream procedure entries now form a skill candidate", async () => {
  const w = dreamWorld([
    { title: "发布", content: "when releasing the billing service user runs the smoke all script then tags the release", fact_type: "procedure" },
    { title: "发布", content: "when releasing billing service user runs the smoke all script and then tags the release", fact_type: "procedure" },
    { title: "发布", content: "when releasing the billing service user runs the smoke all script then tags the new release", fact_type: "procedure" },
  ], { merge: false });
  await w.run();
  expect(w.store.memory().list({ status: "active" }).every(entry => entry.factType === "procedure")).toBe(true);
  expect(planSkillClusters(w.store.memory().list({ status: "active" }), NOW)).toHaveLength(1);
  const candidates = w.store.memory().skillCandidates();
  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toMatchObject({ state: "pending" });
});

test("D2: near-duplicate personal Dream facts participate in consolidation", async () => {
  const w = dreamWorld([
    { title: "部署", content: "user deploys the billing service on friday through the blue green pipeline", fact_type: "fact" },
    { title: "部署", content: "user deploys billing service on friday through the blue green pipeline now", fact_type: "fact" },
  ]);
  // The entries are stored by the same Dream day; consolidation runs after ingestion and asks the model once for the cluster.
  expect(planPersonalConsolidation([], 3, NOW)).toEqual([]);
  await w.run();
  expect(w.calls.some(call => call.correlationId.startsWith("dream-consolidate:"))).toBe(true);
  const active = w.store.memory().list({ status: "active" });
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({ factType: "fact", content: "user deploys billing service with blue green strategy every friday" });
  expect(w.store.memory().list({ status: "superseded" })).toHaveLength(2);
});

// ---- D5: valid_until -----------------------------------------------------------------------------------------------

test("D5: parseValidUntil: date-only is valid through the end of that local day; epoch and ISO pass through; junk is dropped", () => {
  expect(parseValidUntil("2026-12-01")).toBe(new Date(2026, 11, 1, 23, 59, 59, 999).getTime());
  expect(parseValidUntil("2026-02-31")).toBeUndefined();
  expect(parseValidUntil(1_900_000_000_000)).toBe(1_900_000_000_000);
  expect(parseValidUntil("2026-12-01T10:00:00Z")).toBe(Date.UTC(2026, 11, 1, 10));
  expect(parseValidUntil("soon")).toBeUndefined();
  expect(parseValidUntil(null)).toBeUndefined();
});

test("D5: a fact past valid_until is not retrieved or injected, but the owner still lists it as expired and recall marks it", () => {
  const { manager, store, scope } = personalStore();
  const live = observe(store, "用户的发布窗口是周四，使用 releasewindow 流程", { validUntil: NOW + 86_400_000 });
  const past = observe(store, "用户的发布窗口曾经是周三，使用 releasewindow 流程", { validUntil: NOW - 1 });
  expect(hits(store, "releasewindow 发布窗口")).toEqual([live]);
  const planned = planForegroundMemory({ entries: store.memory().listVisible(NOW, ["active"]), retrieval: store.memory().list().filter(e => e.candidateId === past), senderId: "s", now: NOW });
  expect(planned.selection.map(item => item.candidateId)).not.toContain(past);
  const service = createPersonalMemoryService({ manager, now: () => NOW });
  const listed = service.list(scope, { status: "all" }).entries;
  expect(listed.find(entry => entry.candidateId === past)).toMatchObject({ expired: true });
  expect(listed.find(entry => entry.candidateId === live)).toMatchObject({ expired: false });
  const recalled = service.recall(scope, { query: "releasewindow 发布窗口" }).hits;
  expect(recalled.find(hit => hit.candidateId === past)).toMatchObject({ expired: true });
  expect(recalled.find(hit => hit.candidateId === live)).toMatchObject({ expired: false });
});

test("D5: expired profile/person entries are dropped from the always-on injection", () => {
  const { store } = personalStore();
  const id = observe(store, "用户的职位是工程师", { validUntil: NOW - 1 });
  const entry = store.memory().get(id)!;
  const planned = planForegroundMemory({ entries: [{ ...entry, use: "profile" }], retrieval: [], senderId: "s", now: NOW, personEntries: [entry] });
  expect(planned.selection).toEqual([]);
  expect(planned.person).toEqual([]);
});

// ---- D4: relevance floor ---------------------------------------------------------------------------------------------

const LONG_QUERY = "把部署数据库缓存日志配置环境变量异常崩溃性能都检查一遍";

test("D4: an unrelated row sharing one common word is no longer injected; a genuinely matching row still is", () => {
  const { store } = personalStore();
  const match = observe(store, "用户检查部署数据库缓存日志配置环境变量异常崩溃性能时先看监控");
  const unrelated = observe(store, "用户的部署窗口在周四晚上，周五冻结");
  observe(store, "用户的生日在十月");
  expect(PERSONAL_RELEVANCE_FLOOR).toBe(0.3);
  expect(hits(store, LONG_QUERY)).toEqual([match]);
  expect(hits(store, LONG_QUERY)).not.toContain(unrelated);
  // the same single-word row is returned by a query it actually answers
  expect(hits(store, "部署窗口什么时候")).toContain(unrelated);
});

test("D4: one rare whole-word identifier is a real hit; a common one is not", () => {
  const rare = personalStore();
  const row = observe(rare.store, "用户的备份任务叫 nightlybackup，每天凌晨跑");
  observe(rare.store, "用户的生日在十月");
  expect(hits(rare.store, `${LONG_QUERY} nightlybackup`)).toEqual([row]);
  const common = personalStore();
  const rows = [1, 2, 3].map(i => observe(common.store, `用户的第${i}个备份任务叫 nightlybackup，每天凌晨跑`));
  expect(rows).toHaveLength(3);
  // document frequency 3 is no longer rare: the long query's coverage is below the floor
  expect(hits(common.store, `${LONG_QUERY} nightlybackup`)).toEqual([]);
});

test("D4: group stores are unaffected: a row sharing a single word is still returned", () => {
  const group = groupStore();
  const unrelated = observe(group, "部署窗口在周四晚上，周五冻结");
  observe(group, "检查部署数据库缓存日志配置环境变量异常崩溃性能时先看监控");
  const found = new KnowledgeRetriever(group, { sources: "dynamic", unconfirmed: "include", now: () => NOW }).search(LONG_QUERY, { trace: false }).hits.map(hit => hit.segmentId);
  expect(found).toContain(unrelated);
});

// ---- D8: truncation marker -----------------------------------------------------------------------------------------

test("D8: the truncation marker names a tool the run actually has", () => {
  const { store } = personalStore();
  const id = observe(store, `用户的长笔记${"字".repeat(RETRIEVAL_ENTRY_CHAR_LIMIT + 50)}`);
  const entry = store.memory().get(id)!;
  const personal = renderMemorySections({ profile: [], retrieval: [entry], settings: {}, scope: "personal" }).join("\n");
  expect(personal).toContain(PERSONAL_TRUNCATION_MARKER);
  expect(personal).toContain("recall_memory");
  expect(personal).not.toContain("group_memory");
  const group = renderMemorySections({ profile: [], retrieval: [entry], settings: {} }).join("\n");
  expect(group).toContain(TRUNCATION_MARKER);
  expect(TRUNCATION_MARKER).toBe("…（已截断，可用 group_memory.recall 读取全文）");
});
