import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { memorySearchArgsSchema, memorySearchResultSchema } from "../src/accounts/personal-tools/self-protocol.ts";
import type { FactExtractorPort } from "../src/knowledge/fact-extractor.ts";
import { ALIAS_BATCH_SIZE, ALIAS_SYSTEM, indexMemoryAliases, parseAliases } from "../src/knowledge/memory-aliases.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { MemoryRetrievalWorkerPool } from "../src/knowledge/retrieval-worker-client.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { a2aMemorySearch } from "../src/memory/a2a-memory.ts";
import { agentMemorySearch } from "../src/memory/agent-memory.ts";
import { MemoryService } from "../src/memory/memory-service.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { loadParaphrases, measureParaphrases } from "./memory-eval/paraphrase.ts";

const NOW = 1_800_000_000_000;
const KEY = { accountId: "acc-1", agentId: "agent-1" };
const owner: MemoryActor = { actorId: "acc-1", role: "steward", via: "console" };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function world() {
  const dir = mkdtempSync(join(tmpdir(), "aliases-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => { const manager = new PersonalMemoryManager(dir, { now: () => NOW }); cleanups.push(() => manager.close()); return manager; };
  const manager = open();
  return { manager, open, store: manager.open(KEY) };
}
let seq = 0;
function add(store: WorkspaceStore, content: string, extra: { factType?: "fact" | "episode" } = {}): string {
  seq += 1;
  const created = store.memory().create({ origin: "dream", sourceRuntimeRunId: `dream:a${seq}`, title: content.slice(0, 60), content, learning: { sourceForgetEpoch: store.memory().forgetEpoch() }, activate: { tier: "observation" }, createdAt: NOW + seq, ...extra });
  if (created.outcome !== "created") throw new Error(`seed: ${JSON.stringify(created)}`);
  return created.entry.candidateId;
}
const find = (store: WorkspaceStore, query: string, also?: string[]) => new KnowledgeRetriever(store, { sources: "dynamic", now: () => NOW }).search(query, { trace: false, ...(also === undefined ? {} : { also }) }).hits.map(hit => hit.segmentId);
/** Answers every listed memory with the same aliases; records what it was asked. */
const port = (aliases: string[] | Error | string, seen: Array<{ system: string; user: string }> = []): FactExtractorPort => ({
  complete: async input => {
    seen.push({ system: input.system, user: input.user });
    if (aliases instanceof Error) throw aliases;
    if (typeof aliases === "string") return aliases;
    return JSON.stringify({ items: [...input.user.matchAll(/^(\d+)\. /gmu)].map(match => ({ n: Number(match[1]), aliases })) });
  },
});
const rows = (store: WorkspaceStore) => {
  const db = new Database(store.paths.database, { readonly: true });
  try { return { aliases: db.query("SELECT candidate_id,aliases_json,attempts FROM memory_aliases").all() as Array<{ aliases_json: string; attempts: number }>, terms: Number((db.query("SELECT COUNT(*) AS n FROM memory_alias_terms").get() as { n: number }).n) }; }
  finally { db.close(); }
};
const pass = (store: WorkspaceStore, using: FactExtractorPort) => indexMemoryAliases(store.memory(), { port: using, modelId: null, ownerAccountId: "acc-1", now: () => NOW });

test("a question in other words finds the entry once it has aliases, in process and through the worker", async () => {
  const { store } = world();
  const id = add(store, "用户每周四晚上发布生产环境。");
  expect(find(store, "今天能上线吗")).toEqual([]);
  const seen: Array<{ system: string; user: string }> = [];
  expect(await pass(store, port(["上线时间", "release schedule"], seen))).toEqual({ indexed: 1, failed: 0, remaining: 0 });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.system).toBe(ALIAS_SYSTEM);
  expect(seen[0]!.user).toContain("1. 用户每周四晚上发布生产环境。");
  expect(find(store, "今天能上线吗")).toEqual([id]);
  expect(find(store, "what is the release schedule")).toEqual([id]);
  expect(find(store, "写一首关于秋天的诗")).toEqual([]);
  const pool = new MemoryRetrievalWorkerPool({ timeoutMs: 20_000 });
  cleanups.push(() => pool.close());
  expect(await pool.search({ dbPath: store.paths.database, query: "今天能上线吗", mode: "small", now: NOW, personal: true })).toEqual([id]);
  // Described once: the next pass has nothing to ask.
  await pass(store, port(["别的"], seen));
  expect(seen).toHaveLength(1);
});

test("an entry's own words outrank another entry's aliases, and aliases are never part of the entry", async () => {
  const { store } = world();
  const aliased = add(store, "用户每周四晚上发布生产环境。");
  await pass(store, port(["部署窗口"]));
  const literal = add(store, "部署窗口由平台部登记。");
  expect(find(store, "部署窗口")).toEqual([literal, aliased]);
  expect(JSON.stringify(store.memory().get(aliased))).not.toContain("部署窗口");
});

test("edit, retire, restore and forget: aliases follow the text they describe", async () => {
  const { store, open } = world();
  const id = add(store, "用户每周四晚上发布生产环境。");
  await pass(store, port(["上线时间"]));
  const memory = store.memory();
  memory.retire(id, owner, NOW);
  expect(find(store, "上线时间")).toEqual([]);
  memory.restore(id, owner, NOW);
  expect(find(store, "上线时间")).toEqual([id]);
  memory.editActive(id, memory.get(id)!.revision, "例会", "用户每周一上午开例会。", owner, NOW);
  expect(find(store, "上线时间")).toEqual([]);
  expect(rows(store)).toEqual({ aliases: [], terms: 0 });
  await pass(store, port(["周会 standup"]));
  expect(find(store, "standup")).toEqual([id]);
  memory.forget(id, owner);
  expect(rows(store)).toEqual({ aliases: [], terms: 0 });
  // An older engine knows nothing of the alias tables: what it forgot is swept when the store is opened again.
  const other = add(store, "用户的周报先写结论。");
  await pass(store, port(["weekly report"]));
  const db = new Database(store.paths.database);
  db.query("UPDATE dynamic_candidates SET status='forgotten',title='',content='' WHERE candidate_id=?").run(other);
  db.close();
  expect(rows(open().open(KEY))).toEqual({ aliases: [], terms: 0 });
});

test("an entry edited or forgotten while the model answers keeps no aliases", async () => {
  const { store } = world();
  const id = add(store, "用户每周四晚上发布生产环境。");
  const gone = add(store, "用户的周报先写结论。");
  const memory = store.memory();
  await pass(store, { complete: async input => {
    if (memory.get(gone)!.status === "active") {
      memory.editActive(id, memory.get(id)!.revision, "例会", "用户每周一上午开例会。", owner, NOW);
      memory.forget(gone, owner);
      return JSON.stringify({ items: [{ n: 1, aliases: ["旧说法甲"] }, { n: 2, aliases: ["旧说法乙"] }] });
    }
    expect(input.user).not.toContain("周报");
    return JSON.stringify({ items: [{ n: 1, aliases: ["standup"] }] });
  } });
  expect(rows(store).aliases.map(row => row.aliases_json)).toEqual(['["standup"]']);
});

test("a failing or unreadable model is bounded: one completion a pass, three attempts an entry", async () => {
  const { store } = world();
  add(store, "用户每周四晚上发布生产环境。");
  const seen: Array<{ system: string; user: string }> = [];
  for (const answer of [new Error("offline"), "不是 JSON", new Error("offline"), new Error("offline")]) await pass(store, port(answer, seen));
  expect(seen).toHaveLength(3);
  expect(rows(store).aliases).toEqual([expect.objectContaining({ aliases_json: "[]", attempts: 3 })]);
});

test("old memories catch up in batches; sensitive entries and transcripts are not sent", async () => {
  const { store } = world();
  for (let i = 0; i < ALIAS_BATCH_SIZE * 2 + 5; i += 1) add(store, `项目 p${i}x 的负责人是同事 c${i}x`);
  add(store, "问：怎么发布 答：先跑测试再打标签", { factType: "episode" });
  const sensitive = add(store, "用户的身份证号码是保密的，工资也不要对外说。");
  expect(store.memory().get(sensitive)!.sensitive).toBe(true);
  const seen: Array<{ system: string; user: string }> = [];
  expect(await pass(store, port(["负责"], seen))).toEqual({ indexed: ALIAS_BATCH_SIZE * 2, failed: 0, remaining: 5 });
  expect(await pass(store, port(["负责"], seen))).toEqual({ indexed: 5, failed: 0, remaining: 0 });
  expect(seen).toHaveLength(3);
  expect(seen.map(item => item.user).join("\n")).not.toMatch(/身份证|打标签/u);
});

test("parseAliases keeps the usable items and drops the rest", () => {
  const parsed = parseAliases('```json\n{"items":[{"n":1,"aliases":[" 上线 ","上线",3,"' + "长".repeat(41) + '","password=hunter2hunter2"]},{"n":9,"aliases":["x"]},{"n":2,"aliases":"no"},null]}\n```', 2)!;
  expect([...parsed]).toEqual([[1, ["上线"]]]);
  expect(parseAliases("抱歉，我不能", 1)).toBeNull();
  expect(parseAliases('{"facts":[]}', 1)).toBeNull();
});

test("memory_search: `also` searches several wordings at once and none dilutes the others", () => {
  const { store, manager } = world();
  const id = add(store, "用户每周四晚上发布生产环境。");
  const service = new MemoryService({ manager, now: () => NOW });
  const args = memorySearchArgsSchema.parse({ query: "今天能上线吗", also: ["部署时间安排", "deploy window friday", "发布生产环境"] });
  expect(agentMemorySearch(service, KEY, { query: args.query }, NOW).results).toEqual([]);
  expect(agentMemorySearch(service, KEY, args, NOW).results.map(row => row.id)).toEqual([id]);
  expect(memorySearchArgsSchema.safeParse({ query: "x", also: Array(7).fill("y") }).success).toBe(false);
});

test("memory_search: long transcripts do not push a fact out of the result", () => {
  const { store, manager } = world();
  const id = add(store, "发布窗口是周四。", { factType: "fact" });
  for (let i = 0; i < 25; i += 1) add(store, `发布窗口 发布 窗口 周四 讨论 ${i} ${"记录".repeat(900)} n${i}`, { factType: "episode" });
  const service = new MemoryService({ manager, now: () => NOW });
  expect(agentMemorySearch(service, KEY, { query: "发布窗口 周四 讨论 记录" }, NOW).results.map(row => row.id)).toEqual([id]);
});

test("memory_search of an outside A2A caller: its result passes the tool's own result check", () => {
  const { manager } = world();
  const l1 = manager.openA2a({ ...KEY, callerScope: "a2a:caller" });
  add(l1, "对方每周四晚上发布生产环境。");
  const found = a2aMemorySearch({ ...KEY, agentOwnerId: "acc-1", callerScope: "a2a:caller", l1, l2: null, question: "", seq: 0, candidateIds: [], learned: false, sourceForgetEpoch: 0 }, { query: "发布生产环境" }, NOW);
  expect(found.results).toHaveLength(1);
  expect(memorySearchResultSchema.safeParse(found).success).toBe(true);
});

test("paraphrase set: aliases find most reworded and other-language questions and add little to unrelated ones", () => {
  const fixture = loadParaphrases();
  const second = measureParaphrases(fixture, { aliases: true, round: 2 });
  const without = measureParaphrases(fixture, { aliases: false, round: 2 });
  expect(second.reworded!.found + second.crosslingual!.found).toBeGreaterThanOrEqual(15);
  expect(without.reworded!.found + without.crosslingual!.found).toBeLessThanOrEqual(7);
  expect(second.unrelated!.extra).toBeLessThanOrEqual(4);
  const first = measureParaphrases(fixture, { aliases: true, round: 1 });
  expect(first.same!.found).toBe(first.same!.asked);
  expect(first.long_message!.found).toBe(first.long_message!.asked);
});
