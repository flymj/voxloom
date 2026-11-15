// B2: usage signals (cited / ignored / corrected / confirmed) of injected personal memories, and the ranking that reads them.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractFacts, recordExtractedFacts, type FactExtractorPort } from "../src/knowledge/fact-extractor.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { computeMemoryMetrics } from "../src/knowledge/memory-metrics.ts";
import { correctionRecorder, judgeMemoryUse, recordRunMemoryUsage, usefulness } from "../src/knowledge/memory-usage.ts";
import { ForegroundMemoryInjection, planForegroundMemory } from "../src/knowledge/memory-profile.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService } from "../src/knowledge/personal-memory-service.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { WORKSPACE_SCHEMA_VERSION } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0)) c(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (prefix = "usage-") => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
const NOW = Date.now();
const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

function personal() {
  const manager = new PersonalMemoryManager(tmp(), { now: () => NOW });
  closers.push(() => manager.close());
  return { manager, store: manager.open({ accountId: "acc-1", agentId: "agent-1" }) };
}
function groupStore(): WorkspaceStore {
  const store = WorkspaceStore.open({ workspacesDir: tmp("usage-group-"), workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  closers.push(() => store.close());
  return store;
}
let seq = 0;
function add(store: WorkspaceStore, content: string, createdAt = NOW, confirmed = false): string {
  seq += 1;
  if (confirmed) {
    const made = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:u${seq}`, title: `条目${seq}`, content, learning: null,
      activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt });
    if (made.outcome !== "created") throw new Error(made.outcome);
    return made.entry.candidateId;
  }
  const created = store.memory().create({ origin: "dream", sourceRuntimeRunId: `dream:u${seq}#1`, title: `条目${seq}`, content,
    learning: { sourceForgetEpoch: store.memory().forgetEpoch() }, activate: { tier: "observation" }, createdAt });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry.candidateId;
}
/** One bound injection (retrieval channel) of the entries into `runId`, the same calls the foreground path makes. */
function inject(store: WorkspaceStore, runId: string, ids: string[], channel: "retrieval" | "profile" = "retrieval") {
  const entries = ids.map(id => store.memory().get(id)!);
  const plan = planForegroundMemory({ entries: channel === "profile" ? entries : [], retrieval: channel === "retrieval" ? entries : [], senderId: "u", now: NOW });
  const port = new ForegroundMemoryInjection(store.memoryInjections(), plan);
  const inbox = `inbox-${runId}`;
  const at = port.freeze({ inboxId: inbox, runtimeSessionId: `s:${inbox}`, sourceForgetEpoch: store.memory().forgetEpoch() });
  port.bind(inbox, at, port.recheck(inbox, at).candidateIds, runId);
}
function signals(store: WorkspaceStore): Array<{ candidate_id: string; runtime_run_id: string; signal: string }> {
  const db = new Database(store.paths.database, { readonly: true });
  try { return db.query("SELECT candidate_id,runtime_run_id,signal FROM memory_usage_signals ORDER BY candidate_id,runtime_run_id,signal").all() as never; } finally { db.close(); }
}
const rank = (store: WorkspaceStore, query: string) =>
  new KnowledgeRetriever(store, { sources: "dynamic", now: () => NOW }).search(query, { trace: false }).hits.map(hit => hit.segmentId);

// ---- judgeMemoryUse (pure) --------------------------------------------------------------------------------------------------

test("judgeMemoryUse: Chinese paraphrase that reuses the content is cited, an unrelated answer is ignored", () => {
  const statement = "用户习惯用 pnpm 管理依赖，不用 npm";
  expect(judgeMemoryUse(statement, "好的，已按你的习惯用 pnpm 来管理依赖，没有再用 npm。")).toBe("cited");
  expect(judgeMemoryUse(statement, "已经把报表导出脚本修好了，你可以重新跑一遍。")).toBe("ignored");
  expect(judgeMemoryUse(statement, "")).toBe("ignored");
});

test("judgeMemoryUse: English statement needs half of its tokens and at least two of them", () => {
  const statement = "The user prefers TypeScript with strict mode enabled";
  expect(judgeMemoryUse(statement, "I enabled strict mode and kept everything in TypeScript as you prefer.")).toBe("cited");
  expect(judgeMemoryUse(statement, "Here is a summary of the quarterly report.")).toBe("ignored");
  // one token alone is not enough, however much of a short statement it is
  expect(judgeMemoryUse(statement, "TypeScript is a language.")).toBe("ignored");
  expect(judgeMemoryUse("用户用 bun", "我用 bun 跑了测试")).toBe("ignored");
});

test("judgeMemoryUse: partial coverage below one half stays ignored", () => {
  const statement = "用户在杭州工作，负责支付团队的后端开发，常用 golang 和 kafka";
  expect(judgeMemoryUse(statement, "这个 kafka 的问题可以这样排查。")).toBe("ignored");
  expect(judgeMemoryUse(statement, "你负责支付团队的后端开发，常用 golang 和 kafka，所以我按这个栈来写。")).toBe("cited");
});

test("usefulness: formula, clamp and neutrality", () => {
  expect(usefulness(undefined)).toBe(0);
  expect(usefulness({ cited: 0, ignored: 0, corrected: 0, confirmed: 0 })).toBe(0);
  expect(usefulness({ cited: 4, ignored: 0, corrected: 0, confirmed: 0 })).toBeCloseTo(4 / 7, 10);
  expect(usefulness({ cited: 0, ignored: 0, corrected: 3, confirmed: 0 })).toBe(-1);
  expect(usefulness({ cited: 0, ignored: 0, corrected: 30, confirmed: 0 })).toBe(-1);
});

// ---- end to end on a personal store -----------------------------------------------------------------------------------------

test("injection -> completed run -> cited/ignored signals -> ranking follows usefulness, not the injection count", () => {
  const { store } = personal();
  const early = NOW - 60 * 86_400_000;
  const injectedOften = add(store, "归档流程 gamma 使用冷存储桶并保留三年", early);
  const citedOften = add(store, "归档流程 delta 每周五执行归档脚本", early);
  // Without signals both are equal; the entry injected over and over gains nothing from its use_count.
  for (let i = 0; i < 4; i += 1) inject(store, `run-warm-${i}`, [injectedOften]);
  expect(store.memory().get(injectedOften)!.useCount).toBe(4);
  for (let i = 0; i < 4; i += 1) {
    inject(store, `run-a${i}`, [citedOften, injectedOften]);
    recordRunMemoryUsage(store.memory(), { runtimeRunId: `run-a${i}`, answer: "按计划每周五执行归档脚本，归档流程 delta 已更新。", now: NOW });
  }
  const rows = signals(store);
  expect(rows.filter(row => row.candidate_id === citedOften).map(row => row.signal)).toEqual(["cited", "cited", "cited", "cited"]);
  expect(rows.filter(row => row.candidate_id === injectedOften).map(row => row.signal)).toEqual(["ignored", "ignored", "ignored", "ignored"]);
  expect(store.memory().usageCounts([citedOften, injectedOften]).get(citedOften)).toEqual({ cited: 4, ignored: 0, corrected: 0, confirmed: 0 });
  expect(rank(store, "归档流程")[0]).toBe(citedOften);
});

test("a profile-channel injection is judged too, and a run with nothing injected writes nothing", () => {
  const { store } = personal();
  const id = add(store, "用户喜欢简洁直接的回答，不要铺垫", NOW, true);
  inject(store, "run-p", [id], "profile");
  expect(recordRunMemoryUsage(store.memory(), { runtimeRunId: "run-none", answer: "x", now: NOW })).toEqual([]);
  expect(signals(store)).toEqual([]);
  const injected = recordRunMemoryUsage(store.memory(), { runtimeRunId: "run-p", answer: "好的，回答会简洁直接，不铺垫。", now: NOW });
  expect(injected.map(item => item.candidateId)).toEqual([id]);
  expect(injected[0]!.id).toBe(store.memory().get(id)!.shortCode);
  expect(signals(store)).toEqual([{ candidate_id: id, runtime_run_id: "run-p", signal: "cited" }]);
});

test("re-judging the same run adds no duplicate rows", () => {
  const { store } = personal();
  const id = add(store, "发布前必须先跑全量测试再合并");
  inject(store, "run-i", [id]);
  const input = { runtimeRunId: "run-i", answer: "发布前先跑全量测试，再合并。", now: NOW };
  recordRunMemoryUsage(store.memory(), input);
  recordRunMemoryUsage(store.memory(), { ...input, now: NOW + 5 });
  expect(signals(store)).toHaveLength(1);
});

test("a group store writes no usage signals, whatever is asked", () => {
  const store = groupStore();
  const id = add(store, "群里约定：发布前必须先跑全量测试再合并");
  inject(store, "run-g", [id]);
  expect(recordRunMemoryUsage(store.memory(), { runtimeRunId: "run-g", answer: "发布前先跑全量测试，再合并。", now: NOW })).toEqual([]);
  expect(store.memory().recordUsageSignals([{ candidateId: id, signal: "confirmed" }], "", NOW)).toBe(0);
  expect(store.memory().recordCorrections([{ candidateId: id, byCandidateId: null }], "run-g", NOW)).toBe(0);
  expect(signals(store)).toEqual([]);
});

test("forgetting a memory leaves no signal rows behind, and the others keep theirs", () => {
  const { store } = personal();
  const gone = add(store, "用户的项目代号叫 aurora，部署在内网");
  const kept = add(store, "用户的周报每周一早上发给团队");
  inject(store, "run-f", [gone, kept]);
  recordRunMemoryUsage(store.memory(), { runtimeRunId: "run-f", answer: "项目代号 aurora 部署在内网；周报每周一早上发给团队。", now: NOW });
  store.memory().recordUsageSignals([{ candidateId: gone, signal: "confirmed" }], "", NOW);
  store.memory().recordCorrections([{ candidateId: gone, byCandidateId: kept }], "run-f2", NOW);
  expect(signals(store).filter(row => row.candidate_id === gone).length).toBeGreaterThanOrEqual(3);
  store.memory().forget(gone, { ...operator });
  expect(signals(store).filter(row => row.candidate_id === gone)).toEqual([]);
  expect(signals(store).filter(row => row.candidate_id === kept)).toHaveLength(1);
  // a forgotten entry never gets a new row either
  expect(store.memory().recordUsageSignals([{ candidateId: gone, signal: "cited" }], "run-late", NOW)).toBe(0);
});

// ---- corrected: the extractor ----------------------------------------------------------------------------------------------

test("the extractor lists the injected memories, parses corrects against that list, and the correction writes a signal and an audit row", async () => {
  const { store } = personal();
  const old = add(store, "用户的周报在周五发给团队");
  inject(store, "run-c", [old]);
  const injected = recordRunMemoryUsage(store.memory(), { runtimeRunId: "run-c", answer: "好的，我会在周五提醒你发周报。", now: NOW });
  const code = injected[0]!.id;
  const seen: Array<{ system: string; user: string }> = [];
  const port: FactExtractorPort = { complete: async input => {
    seen.push({ system: input.system, user: input.user });
    return JSON.stringify({ facts: [
      { type: "fact", statement: "用户的周报改在周一发给团队", corrects: [code, "ZZZZ"], evidence: "周报现在是每周一发" },
      { type: "preference", statement: "用户喜欢简洁的周报", corrects: ["NOPE"], evidence: "不对，周报现在" },
    ] });
  } };
  const facts = await extractFacts({ question: "不对，周报现在是每周一发", answer: "好的", port, modelId: null, ownerAccountId: "acc-1", injected });
  expect(seen[0]!.user).toContain(`1. [${code}] 用户的周报在周五发给团队`);
  expect(seen[0]!.system).toContain("corrects");
  expect(facts[0]!.corrects).toEqual([code]);
  expect(facts[1]!.corrects).toBeUndefined();
  recordExtractedFacts(store.memory(), facts, {
    sourceRuntimeRunId: "run-c", sourceForgetEpoch: store.memory().forgetEpoch(), createdByAgentId: "agent-1", now: NOW,
    onFactStored: correctionRecorder(store.memory(), { runtimeRunId: "run-c", injected, now: NOW }),
  });
  expect(signals(store).filter(row => row.signal === "corrected")).toEqual([{ candidate_id: old, runtime_run_id: "run-c", signal: "corrected" }]);
  const audit = store.memory().audits().find(row => row.action === "usage.corrected")!;
  expect(audit.candidateId).toBe(old);
  const fresh = store.memory().list().find(entry => entry.content === "用户的周报改在周一发给团队")!;
  expect(audit.detail).toMatchObject({ runtimeRunId: "run-c", correctedBy: fresh.candidateId });
  // nothing was superseded or retired in this slice
  expect(store.memory().get(old)!.status).toBe("active");
  // a repeated extraction of the same run adds no second signal
  recordExtractedFacts(store.memory(), facts, {
    sourceRuntimeRunId: "run-c", sourceForgetEpoch: store.memory().forgetEpoch(), createdByAgentId: "agent-1", now: NOW + 1,
    onFactStored: correctionRecorder(store.memory(), { runtimeRunId: "run-c", injected, now: NOW + 1 }),
  });
  expect(signals(store).filter(row => row.signal === "corrected")).toHaveLength(1);
});

test("a corrected memory sinks in the ranking below an unjudged twin", () => {
  const { store } = personal();
  const wrong = add(store, "巡检清单 eta 每天早上九点");
  const twin = add(store, "巡检清单 theta 每天早上九点");
  store.memory().recordCorrections([{ candidateId: wrong, byCandidateId: null }], "r1", NOW);
  store.memory().recordCorrections([{ candidateId: wrong, byCandidateId: null }], "r2", NOW);
  expect(rank(store, "巡检清单")).toEqual([twin, wrong]);
});

// ---- confirmed: the owner ---------------------------------------------------------------------------------------------------

test("an owner's confirm writes one confirmed signal however often it is repeated; entry views and metrics expose the counts", () => {
  const { manager, store } = personal();
  const service = createPersonalMemoryService({ manager, now: () => NOW });
  const scope = { accountId: "acc-1", agentId: "agent-1" };
  const id = add(store, "用户习惯在周四发布");
  service.confirm(scope, id);
  expect(signals(store)).toEqual([{ candidate_id: id, runtime_run_id: "", signal: "confirmed" }]);
  store.memory().recordUsageSignals([{ candidateId: id, signal: "confirmed" }], "", NOW + 10);
  expect(signals(store)).toHaveLength(1);
  store.memory().recordUsageSignals([{ candidateId: id, signal: "cited" }], "r-x", NOW);
  store.memory().recordUsageSignals([{ candidateId: id, signal: "ignored" }], "r-y", NOW);
  store.memory().recordUsageSignals([{ candidateId: id, signal: "ignored" }], "r-z", NOW);
  expect(service.get(scope, id).usage).toEqual({ cited: 1, ignored: 2, corrected: 0, confirmed: 1 });
  expect(service.list(scope, { status: "all" }).entries.find(entry => entry.candidateId === id)!.usage.confirmed).toBe(1);
  const metrics = computeMemoryMetrics(store, NOW);
  expect(metrics.signals7d).toEqual({ cited: 1, ignored: 2, corrected: 0, confirmed: 1 });
  expect(metrics.citedRate7d).toBeCloseTo(1 / 3, 10);
});

// ---- schema 31 --------------------------------------------------------------------------------------------------------------

test("workspace schema 31: a v30 workspace gains the table and keeps its rows; the CHECK and the uniqueness hold", () => {
  const dir = tmp("schema31-");
  const workspaceId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const first = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  const made = first.memory().create({ origin: "operator", sourceRuntimeRunId: "seed", title: "旧条目", content: "迁移前已有的内容", learning: null,
    activate: { tier: "confirmed", actor: operator, use: "retrieval" }, createdAt: 1_000 });
  if (made.outcome !== "created") throw new Error(made.outcome);
  first.close();
  const path = join(dir, workspaceId, "workspace.sqlite");
  const raw = new Database(path);
  raw.exec("DROP TABLE memory_usage_signals");
  raw.exec("UPDATE workspace_meta SET schema_version=30");
  raw.close();
  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  try {
    expect(WORKSPACE_SCHEMA_VERSION).toBe(32);
    expect(store.identity().schemaVersion).toBe(32);
    expect(store.memory().get(made.entry.candidateId)).toMatchObject({ title: "旧条目", status: "active" });
    const check = new Database(path);
    expect(check.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_memory_usage_signals_candidate'").get()).not.toBeNull();
    expect(() => check.exec("INSERT INTO memory_usage_signals(signal_id,candidate_id,runtime_run_id,signal,at) VALUES('a','c','r','nonsense',1)")).toThrow();
    check.exec("INSERT INTO memory_usage_signals(signal_id,candidate_id,runtime_run_id,signal,at) VALUES('a','c','r','cited',1)");
    expect(() => check.exec("INSERT INTO memory_usage_signals(signal_id,candidate_id,runtime_run_id,signal,at) VALUES('b','c','r','cited',2)")).toThrow();
    check.close();
  } finally { store.close(); }
});
