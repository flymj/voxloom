import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractFacts, MIN_EVIDENCE_CHARS, parseExtractedFacts, recordExtractedFacts, type ExtractedFact, type FactExtractorPort } from "../src/knowledge/fact-extractor.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";

const port = (impl: FactExtractorPort["complete"]): FactExtractorPort => ({ complete: impl });
const base = { question: "我习惯用 bun 来管理依赖，也在杭州工作，还决定用蓝绿部署", answer: "好的", modelId: "m", ownerAccountId: "o" };
const U = base.question;
const parse = (facts: unknown[], extra: { outline?: boolean; outlineText?: string; userText?: string } = {}, ids?: ReadonlySet<string>) =>
  parseExtractedFacts(JSON.stringify({ facts }), ids, { userText: U, ...extra });

test("parses facts, tolerates a code fence, defaults confidence and keeps at most three", () => {
  const facts = parseExtractedFacts("```json\n" + JSON.stringify({ facts: [
    { type: "preference", statement: "用户习惯用 bun", subject: "工具", confidence: 0.9, valid_until: "2027-01-01", evidence: "我习惯用 bun" },
    { type: "fact", statement: "用户在杭州工作", evidence: "在杭州工作" },
    { type: "decision", statement: "用户决定用蓝绿部署", confidence: 0.7, evidence: "决定用蓝绿部署" },
    { type: "fact", statement: "第四条", evidence: "管理依赖" },
  ] }) + "\n```", undefined, { userText: U });
  expect(facts).toHaveLength(3);
  expect(facts[0]).toMatchObject({ type: "preference", subject: "工具", confidence: 0.9, validUntil: new Date(2027, 0, 1, 23, 59, 59, 999).getTime() });
  expect(facts[1]!.confidence).toBe(0.6);
});

test("drops invalid entries (bad type, empty or over-long statement, confidence out of range) and keeps the valid ones", () => {
  const ev = "管理依赖";
  const facts = parse([
    { type: "rumor", statement: "x", evidence: ev }, { type: "fact", statement: "  ", evidence: ev }, { type: "fact", statement: "长".repeat(201), evidence: ev },
    { type: "fact", statement: "合法", confidence: 2, evidence: ev }, { type: "fact", statement: "合法的一条", confidence: 0.5, evidence: ev },
  ]);
  expect(facts.map(f => f.statement)).toEqual(["合法的一条"]);
});

test("invalid JSON or the wrong shape gives []", () => {
  expect(parseExtractedFacts("not json")).toEqual([]);
  expect(parseExtractedFacts("{\"facts\":\"x\"}")).toEqual([]);
  expect(parseExtractedFacts("")).toEqual([]);
});

test("extractFacts sends a Chinese system prompt with the dialogue as data and returns validated facts", async () => {
  const seen: Array<Record<string, any>> = [];
  const facts = await extractFacts({ ...base, port: port(async input => { seen.push(input); return '{"facts":[{"type":"fact","statement":"用户用 bun","evidence":"我习惯用 bun"}]}'; }) });
  expect(facts).toHaveLength(1);
  expect(facts[0]!.evidence).toEqual({ source: "user_message", quote: "我习惯用 bun" });
  expect(seen[0]!.system).toContain('"evidence":"用户原话中的连续片段"');
  expect(seen[0]!.system).toContain("只输出 JSON");
  expect(seen[0]!.user).toContain("我习惯用 bun");
  expect(seen[0]).toMatchObject({ modelId: "m", ownerAccountId: "o" });
});

test("garbage model output is an empty result, a port error rejects", async () => {
  expect(await extractFacts({ ...base, port: port(async () => "抱歉，我无法") })).toEqual([]);
  await expect(extractFacts({ ...base, port: port(async () => { throw new Error("down"); }) })).rejects.toThrow("down");
});

test("a port that never answers is aborted at the timeout", async () => {
  let aborted = false;
  const started = Date.now();
  await expect(extractFacts({ ...base, timeoutMs: 30, port: port(input => new Promise<string>(() => { input.signal.addEventListener("abort", () => { aborted = true; }); })) }))
    .rejects.toThrow("fact_extraction_timeout");
  expect(aborted).toBe(true);
  expect(Date.now() - started).toBeLessThan(2_000);
});

test("B2: without injected memories the prompt is exactly the old one; with them the list, the corrects instruction and the id filter appear", async () => {
  const seen: Array<{ system: string; user: string }> = [];
  const reply = '{"facts":[{"type":"fact","statement":"用户的周报改在周一发","corrects":["ab12","zz99"],"evidence":"管理依赖"},{"type":"fact","statement":"用户在杭州工作","corrects":["AB12"],"evidence":"在杭州工作"}]}';
  const p = port(async input => { seen.push({ system: input.system, user: input.user }); return reply; });
  const plain = await extractFacts({ ...base, port: p });
  expect(seen[0]!.user).not.toContain("injected_memories");
  expect(seen[0]!.system).not.toContain("corrects");
  expect(plain.every(fact => fact.corrects === undefined)).toBe(true);
  const empty = await extractFacts({ ...base, port: p, injected: [] });
  expect(seen[1]).toEqual(seen[0]!);
  expect(empty).toEqual(plain);
  const listed = Array.from({ length: 15 }, (_, i) => ({ id: i === 0 ? "AB12" : `C${i}`, statement: `第${i}条${"长".repeat(300)}` }));
  const facts = await extractFacts({ ...base, port: p, injected: listed });
  expect(seen[2]!.system).toContain("corrects");
  expect(seen[2]!.user).toContain("<injected_memories>\n1. [AB12] 第0条");
  expect(seen[2]!.user).toContain("12. [C11]");
  expect(seen[2]!.user).not.toContain("13. [");
  expect(seen[2]!.user.split("\n").find(line => line.startsWith("1. [AB12]"))!.length).toBeLessThan(230);
  // ids are matched case-insensitively and anything outside the handed list is dropped
  expect(facts.map(fact => fact.corrects)).toEqual([["AB12"], ["AB12"]]);
  expect(parseExtractedFacts(reply, undefined, { userText: U })[0]!.corrects).toBeUndefined();
});

test("C2: without an outline the prompt is byte-identical to the old one; with one the section, the instruction and one extra procedure fact appear", async () => {
  const seen: Array<Record<string, any>> = [];
  const answer = JSON.stringify({ facts: [
    { type: "fact", statement: "一", evidence: "管理依赖" }, { type: "fact", statement: "二", evidence: "在杭州工作" }, { type: "fact", statement: "三", evidence: "决定用蓝绿部署" },
    { type: "fact", statement: "四（多余）", evidence: "我习惯用 bun" }, { type: "procedure", statement: "用户要发布服务时：先跑冒烟，再打标签" }, { type: "procedure", statement: "第二条做法" },
  ] });
  const p = port(async input => { seen.push(input); return answer; });
  const plain = await extractFacts({ ...base, port: p });
  const none = await extractFacts({ ...base, port: p, outline: [] });
  expect(seen[1]!.system).toBe(seen[0]!.system);
  expect(seen[1]!.user).toBe(seen[0]!.user);
  expect(seen[0]!.user).not.toContain("本轮实际做法");
  expect(plain.map(f => f.statement)).toEqual(["一", "二", "三"]);
  expect(none).toHaveLength(3);
  const withOutline = await extractFacts({ ...base, port: p, outline: ["搜索了「发布流程」", "执行了 2 条命令", "修改了文件 a.md"] });
  expect(seen[2]!.system.startsWith(seen[0]!.system)).toBe(true);
  expect(seen[2]!.system).toContain("procedure");
  expect(seen[2]!.user.startsWith(seen[0]!.user)).toBe(true);
  expect(seen[2]!.user).toContain("本轮实际做法（宿主记录，按顺序）");
  expect(seen[2]!.user).toContain("1. 搜索了「发布流程」");
  expect(withOutline.map(f => f.statement)).toEqual(["一", "二", "三", "用户要发布服务时:先跑冒烟,再打标签"]);
});

test("C2: the raised cap is for one procedure fact only; no extra without outline mode", () => {
  const q = (statement: string, evidence: string) => ({ type: "fact", statement, evidence });
  const four = [q("一", "管理依赖"), q("二", "在杭州工作"), q("三", "决定用蓝绿部署"), q("四", "我习惯用 bun")];
  expect(parse(four, { outline: true })).toHaveLength(3);
  const withProc = [{ type: "procedure", statement: "p1" }, q("二", "在杭州工作"), q("三", "决定用蓝绿部署"), q("四", "管理依赖"), { type: "procedure", statement: "p2" }];
  expect(parse(withProc, { outline: true, outlineText: "a；b" }).map(f => f.statement)).toEqual(["p1", "二", "三", "四"]);
  expect(parse(withProc).map(f => f.statement)).toEqual(["二", "三", "四"]);
});

const evidenceOf = (facts: ExtractedFact[]) => facts.map(f => f.evidence);
const dropped = (facts: unknown) => (facts as { droppedEvidence?: number }).droppedEvidence;

test("E: a verbatim user quote is kept; the quote is stored NFKC-collapsed with its original case", () => {
  const facts = parse([{ type: "preference", statement: "用户习惯用 bun", evidence: "  我习惯用   bun  " }]);
  expect(evidenceOf(facts)).toEqual([{ source: "user_message", quote: "我习惯用 bun" }]);
  expect(dropped(facts)).toBe(0);
});

test("E: whitespace, width and case differences alone still verify", () => {
  const user = "我常用 Bun，版本是１．３；部署到 Ｋ８ｓ 集群";
  const facts = parseExtractedFacts(JSON.stringify({ facts: [
    { type: "fact", statement: "用户常用 bun", evidence: "我常用 bun,版本是1.3" },
    { type: "fact", statement: "用户部署到 k8s", evidence: "部署到\n k8s   集群" },
  ] }), undefined, { userText: user });
  expect(facts).toHaveLength(2);
  expect(dropped(facts)).toBe(0);
});

test("E: a quote that is only in the assistant answer, paraphrased, too short or missing is dropped and counted", () => {
  const facts = parseExtractedFacts(JSON.stringify({ facts: [
    { type: "fact", statement: "用户是医生", evidence: "你是一名医生" },            // assistant's words only
    { type: "fact", statement: "用户用 bun 管依赖", evidence: "用 bun 做依赖管理" },  // paraphrase
    { type: "fact", statement: "用户用 bun", evidence: "bun" },                      // too short
    { type: "fact", statement: "用户在杭州", evidence: "杭州工" },                   // 3 chars
    { type: "fact", statement: "无依据" },                                           // missing
    { type: "fact", statement: "空依据", evidence: "   " },
    { type: "fact", statement: "用户在杭州工作", evidence: "在杭州工作" },            // kept
  ] }), undefined, { userText: U });
  expect(facts.map(f => f.statement)).toEqual(["用户在杭州工作"]);
  expect(dropped(facts)).toBe(6);
  expect(MIN_EVIDENCE_CHARS).toBe(4);
});

test("E: an over-long quote and a missing user text fail closed", () => {
  const long = "字".repeat(250);
  expect(dropped(parseExtractedFacts(JSON.stringify({ facts: [{ type: "fact", statement: "x", evidence: long }] }), undefined, { userText: long }))).toBe(1);
  const noText = parseExtractedFacts(JSON.stringify({ facts: [{ type: "fact", statement: "用户在杭州工作", evidence: "在杭州工作" }] }));
  expect(noText).toEqual([]);
  expect(dropped(noText)).toBe(1);
});

test("E: the outline procedure fact needs no user quote and is marked outline; only one, and never with corrects", () => {
  const facts = parse([
    { type: "fact", statement: "用户在杭州工作", evidence: "在杭州工作" },
    { type: "procedure", statement: "用户要发布时：先冒烟再打标签" },
    { type: "procedure", statement: "第二条做法" },
    { type: "procedure", statement: "带更正的做法", corrects: ["AB12"] },
  ], { outline: true, outlineText: "搜索了发布流程；执行了 2 条命令" }, new Set(["AB12"]));
  expect(facts.map(f => f.evidence?.source)).toEqual(["user_message", "outline"]);
  expect(facts[1]!.evidence!.quote).toBe("搜索了发布流程；执行了 2 条命令");
  expect(dropped(facts)).toBe(2);
  // without an outline a quote-less procedure fact is dropped like any other
  expect(parse([{ type: "procedure", statement: "p" }])).toEqual([]);
});

test("E: a corrects fact needs its own user quote; the correction survives only when verified", () => {
  const ids = new Set(["AB12"]);
  const bad = parse([{ type: "fact", statement: "周报改周一", corrects: ["AB12"], evidence: "改成周一发" }], {}, ids);
  expect(bad).toEqual([]);
  expect(dropped(bad)).toBe(1);
  const ok = parse([{ type: "fact", statement: "用户在杭州工作", corrects: ["ab12"], evidence: "在杭州工作" }], {}, ids);
  expect(ok[0]!.corrects).toEqual(["AB12"]);
});

test("E: a secret inside the quote drops the fact; a rule-like quote alone does not (only the statement is rule-gated)", () => {
  const user = "我的密钥是 sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD 用来调接口；周报现在是每周一发";
  const facts = parseExtractedFacts(JSON.stringify({ facts: [
    { type: "fact", statement: "用户调接口", evidence: "我的密钥是 sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD" },
    { type: "fact", statement: "用户的周报改在周一发", evidence: "周报现在是每周一发" },
  ] }), undefined, { userText: user });
  expect(facts.map(f => f.statement)).toEqual(["用户的周报改在周一发"]);
  expect(dropped(facts)).toBe(1);
});

test("E: extractFacts verifies against the clipped message that was sent and reports the drops", async () => {
  const question = "前".repeat(6000) + "只在被截掉的末尾才有这句话";
  const facts = await extractFacts({ ...base, question, port: port(async () => JSON.stringify({ facts: [{ type: "fact", statement: "用户说了一句话", evidence: "只在被截掉的末尾才有这句话" }] })) });
  expect(facts).toEqual([]);
  expect(dropped(facts)).toBe(1);
});

test("E: extractFacts passes the outline text so the outline fact is stored with it", async () => {
  const facts = await extractFacts({ ...base, outline: ["搜索了「发布流程」", "执行了 2 条命令"], port: port(async () => JSON.stringify({ facts: [{ type: "procedure", statement: "用户要发布时：先搜索，再执行" }] })) });
  expect(facts[0]!.evidence).toEqual({ source: "outline", quote: "搜索了「发布流程」；执行了 2 条命令" });
});

// --- persistence, renewal ---

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0)) c(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function store() {
  const dir = mkdtempSync(join(tmpdir(), "fact-evidence-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => 1_000 });
  closers.push(() => manager.close());
  return manager.open({ accountId: "acc-1", agentId: "agent-1" });
}
const ctx = (run: string, now: number, epoch: number) => ({ sourceRuntimeRunId: run, sourceForgetEpoch: epoch, createdByAgentId: "agent-1", now });

test("E: evidence is stored with the row, read back, reported in the result, and cleared by forget", () => {
  const s = store();
  const facts = parse([{ type: "fact", statement: "用户在杭州工作", evidence: "在杭州工作" }]);
  const result = recordExtractedFacts(s.memory(), facts, ctx("r1", 1_000, s.memory().forgetEpoch()));
  expect(result).toMatchObject({ created: 1, droppedEvidence: 0 });
  const entry = s.memory().list().find(e => e.content === "用户在杭州工作")!;
  expect(entry.evidence).toEqual({ source: "user_message", quote: "在杭州工作" });
  const raw = parse([{ type: "fact", statement: "第二条", evidence: "x" }, { type: "fact", statement: "第三条" }]);
  expect(recordExtractedFacts(s.memory(), raw, ctx("r2", 1_001, s.memory().forgetEpoch())).droppedEvidence).toBe(2);
  s.memory().forget(entry.candidateId, { actorId: null, role: "operator", via: "cli" });
  expect(s.memory().get(entry.candidateId)).toMatchObject({ content: "", evidence: null });
});

test("E: a repeated statement renews only with verified evidence in this turn; an evidence-less repeat is dropped", () => {
  const s = store();
  const statement = "用户在杭州工作";
  const ev = parse([{ type: "fact", statement, evidence: "在杭州工作" }]);
  recordExtractedFacts(s.memory(), ev, ctx("r1", 1_000, s.memory().forgetEpoch()));
  const before = s.memory().list().find(e => e.content === statement)!;
  // the same statement from a turn whose quote does not verify never reaches renewal
  const guess = parse([{ type: "fact", statement, evidence: "助手猜的依据" }]);
  const r = recordExtractedFacts(s.memory(), guess, ctx("r2", 2_000, s.memory().forgetEpoch()));
  expect(r).toMatchObject({ renewed: 0, created: 0, droppedEvidence: 1 });
  // a caller handing over the bare fact (no evidence at all) cannot renew either
  const bare = recordExtractedFacts(s.memory(), [{ type: "fact", statement, confidence: 0.6 }], ctx("r3", 3_000, s.memory().forgetEpoch()));
  expect(bare).toMatchObject({ renewed: 0, created: 0, droppedEvidence: 1 });
  expect(s.memory().get(before.candidateId)!.expiresAt).toBe(before.expiresAt);
  // with verified evidence it renews
  const again = recordExtractedFacts(s.memory(), ev, ctx("r4", 4_000, s.memory().forgetEpoch()));
  expect(again).toMatchObject({ renewed: 1, created: 0 });
});

test("E: a secret quote handed straight to recordExtractedFacts is suppressed", () => {
  const s = store();
  const fact: ExtractedFact = { type: "fact", statement: "用户在杭州工作", confidence: 0.6, evidence: { source: "user_message", quote: "token=sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD" } };
  expect(recordExtractedFacts(s.memory(), [fact], ctx("r1", 1_000, s.memory().forgetEpoch()))).toMatchObject({ created: 0, suppressed: 1 });
});

test("alreadyNoted appends <already_noted> only when non-empty and recordExtractedFacts deduplicates against same-run memory_note", async () => {
  const seen: Array<{ system: string; user: string }> = [];
  const p = port(async input => { seen.push({ system: input.system, user: input.user }); return '{"facts":[]}'; });
  await extractFacts({ ...base, port: p });
  await extractFacts({ ...base, port: p, alreadyNoted: [] });
  expect(seen[1]).toEqual(seen[0]!);
  await extractFacts({ ...base, port: p, alreadyNoted: ["用户习惯用 bun 管理依赖"] });
  expect(seen[2]!.system).toContain("本轮已记录的记忆");
  expect(seen[2]!.user).toContain("<already_noted>\n1. 用户习惯用 bun 管理依赖\n</already_noted>");

  // Even if the extractor still emits an overlapping fact, recordExtractedFacts renews the same-run note instead of dual-writing.
  const dir = mkdtempSync(join(tmpdir(), "fact-dedup-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => 2_000 }); closers.push(() => manager.close());
  const agentStore = manager.open({ accountId: "acc-1", agentId: "agent-1" });
  agentStore.memory().create({
    origin: "extractor",
    sourceRuntimeRunId: "req-1#note:abc123",
    kind: "convention",
    installationKind: "direct",
    title: "风格偏好",
    content: "用户希望我自称 flyclaw，并在后续对话中保持简洁、有信息量、有层次。",
    factType: "preference",
    confidence: 0.7,
    learning: { sourceForgetEpoch: agentStore.memory().forgetEpoch() },
    activate: { tier: "observation" },
    createdAt: 2_000,
  });
  const facts: ExtractedFact[] = [{
    type: "preference",
    statement: "用户希望后续对话保持简洁、有信息量、有层次。",
    confidence: 0.8,
    evidence: { source: "user_message", quote: "保持简洁、有信息量、有层次" },
  }];
  const recorded = recordExtractedFacts(agentStore.memory(), facts, {
    ...ctx("run-1", 2_001, agentStore.memory().forgetEpoch()),
    sameRunNotePrefix: "req-1#note:",
    openPerson: () => manager.openPerson("acc-1").memory(),
  });
  expect(recorded).toMatchObject({ created: 0, renewed: 1, person: 0 });
  expect(manager.hasPerson("acc-1")).toBe(false);
});
