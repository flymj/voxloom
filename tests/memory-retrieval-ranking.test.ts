import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isKnowledgeQuestion } from "../src/knowledge/intent.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { ForegroundMemoryInjection, planForegroundMemory } from "../src/knowledge/memory-profile.ts";
import { KnowledgeRetriever, personalRankBonus } from "../src/knowledge/retriever.ts";
import { indexTerms, queryTerms, TERMS_VERSION } from "../src/knowledge/tokenizer.ts";
import { ZH_LEXICON } from "../src/knowledge/zh-lexicon.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0)) c(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "mrr-")); dirs.push(d); return d; };
const personal = (dir = tmp()) => {
  const manager = new PersonalMemoryManager(dir, { now: () => NOW }); closers.push(() => manager.close());
  return { dir, manager, store: manager.open({ accountId: "acc-1", agentId: "agent-1" }) };
};
let seq = 0;
function add(store: WorkspaceStore, content: string, extra: { createdAt?: number; factType?: "fact" | "episode"; confidence?: number } = {}): string {
  seq += 1;
  const created = store.memory().create({ origin: "dream", sourceRuntimeRunId: `dream:r${seq}#1`, title: `条目${seq}`, content,
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: extra.createdAt ?? NOW,
    ...(extra.factType === undefined ? {} : { factType: extra.factType }), ...(extra.confidence === undefined ? {} : { confidence: extra.confidence }) });
  if (created.outcome !== "created") throw new Error("seed");
  return created.entry.candidateId;
}
const ids = (store: WorkspaceStore, query: string, mode?: "small" | "large") =>
  new KnowledgeRetriever(store, { sources: "dynamic", now: () => NOW }).search(query, { trace: false, ...(mode === undefined ? {} : { mode }) }).hits.map(hit => hit.segmentId);

test("tokenization: Han bigrams, lexicon words, stop tokens and single characters", () => {
  expect(ZH_LEXICON.size).toBeGreaterThan(200);
  expect(ZH_LEXICON.size).toBeLessThanOrEqual(2000);
  const index = indexTerms("昨天的数据库脚本 myScript_v2");
  expect(index).toEqual(expect.arrayContaining(["昨天", "数据", "据库", "数据库", "脚本", "myscript", "script", "v2"]));
  expect(index.every(term => [...term].length >= 2)).toBe(true);
  const query = queryTerms("帮我把昨天那个脚本再跑一遍");
  expect(query).toEqual(expect.arrayContaining(["昨天", "脚本"]));
  expect(query).not.toContain("帮我");
  expect(query).not.toContain("一下");
  expect(queryTerms("看一下数据库")).toEqual(expect.arrayContaining(["数据库"]));
  expect(queryTerms("看一下数据库")).not.toContain("一下");
  expect(queryTerms("我 的 了")).toEqual([]);
  expect(queryTerms("Please use the running tests")).toEqual(expect.arrayContaining(["running", "run", "tests", "test"]));
  expect(queryTerms("Please use the running tests")).not.toContain("the");
});

test("scoring: recency, use count and confidence order otherwise equal entries", () => {
  const { store } = personal();
  const old = add(store, "报表导出脚本 alpha 使用旧模板", { createdAt: NOW - 60 * DAY });
  const fresh = add(store, "报表导出脚本 beta 使用新模板", { createdAt: NOW });
  expect(ids(store, "报表导出脚本")).toEqual([fresh, old]);
  // use: an old entry that was used often overtakes the equally old unused one
  const a = add(store, "归档流程 gamma 每周", { createdAt: NOW - 60 * DAY });
  const b = add(store, "归档流程 delta 每周", { createdAt: NOW - 60 * DAY });
  for (let i = 0; i < 6; i += 1) store.memory().markUsed([b], NOW - 60 * DAY);
  expect(ids(store, "归档流程")).toEqual([b, a]);
  // confidence
  const low = add(store, "巡检清单 epsilon 内容", { confidence: 0.1 });
  const high = add(store, "巡检清单 zeta 内容", { confidence: 0.95 });
  expect(ids(store, "巡检清单")).toEqual([high, low]);
  expect(personalRankBonus({ createdAt: NOW }, NOW)).toBeCloseTo(0.5 + 0.15, 5);
  expect(personalRankBonus({ createdAt: NOW - 90 * DAY, lastUsedAt: NOW, useCount: 3, confidence: 1 }, NOW)).toBeCloseTo(0.5 + 0.3 * Math.log(4) + 0.3, 5);
});

test("small vs large mode and episode exclusion", () => {
  const { store } = personal();
  for (let i = 0; i < 5; i += 1) add(store, `周会纪要 item${i} 讨论发布计划`);
  const episode = add(store, "周会纪要 episode 昨天开了很久", { factType: "episode" });
  const small = ids(store, "周会纪要", "small");
  expect(small).toHaveLength(3);
  expect(small).not.toContain(episode);
  const large = ids(store, "周会纪要", "large");
  expect(large).toHaveLength(6);
  expect(large).toContain(episode);
  // 1200-character rendered budget
  const longOnes = Array.from({ length: 3 }, (_, i) => add(store, `长文记录${"甲".repeat(30)} 巨量笔记 ${i} ${"乙".repeat(700)}`));
  const planned = planForegroundMemory({ entries: [], retrieval: longOnes.map(id => store.memory().get(id)!), senderId: "acc-1", now: NOW, retrievalMode: "small" });
  expect(planned.selection.length).toBe(1);
});

test("a non-question message retrieves a relevant fact through a personal run plan", () => {
  const { store } = personal();
  const id = add(store, "用户的夜间备份脚本是 nightly_backup.sh");
  expect(isKnowledgeQuestion("帮我把昨天那个脚本再跑一遍")).toBe(false);
  const hits = ids(store, "帮我把昨天那个脚本再跑一遍", "small");
  expect(hits).toEqual([id]);
  const plan = planForegroundMemory({ entries: [], retrieval: hits.map(h => store.memory().get(h)!), senderId: "acc-1", now: NOW, retrievalMode: "small" });
  const port = new ForegroundMemoryInjection(store.memoryInjections(), plan);
  const seqNo = port.freeze({ inboxId: "i1", runtimeSessionId: "s1", sourceForgetEpoch: 0 });
  port.bind("i1", seqNo, port.recheck("i1", seqNo).candidateIds, "run-1");
  const entry = store.memory().get(id)!;
  expect(entry.useCount).toBe(1);
  expect(entry.lastUsedAt).not.toBeNull();
});

test("stale terms_version rebuilds active dynamic_terms on open", () => {
  const { dir, manager, store } = personal();
  const id = add(store, "数据库迁移脚本 rollbackplan");
  manager.close();
  const file = (store as unknown as { paths: { database: string } }).paths.database;
  const db = new Database(file);
  expect(db.query("SELECT value FROM memory_meta WHERE key='terms_version'").get()).toEqual({ value: TERMS_VERSION });
  db.exec("DELETE FROM dynamic_terms");
  db.exec("UPDATE memory_meta SET value='old' WHERE key='terms_version'");
  db.close();
  const reopened = personal(dir);
  const hits = ids(reopened.store, "数据库迁移");
  expect(hits).toEqual([id]);
  const verify = new Database(file);
  expect(verify.query("SELECT value FROM memory_meta WHERE key='terms_version'").get()).toEqual({ value: TERMS_VERSION });
  verify.close();
});
