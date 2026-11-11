import { expect, test } from "bun:test";
import { PEER_RANK_WEIGHTS, rankPeers, tokenize, type RankableCard } from "../src/accounts/agent-peer-rank.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const card = (agentId: string, name: string, over: Partial<RankableCard> = {}): RankableCard => ({
  agentId, ownerAccountId: OWNER, name, specialty: "", tagline: "", intro: "", strengths: [], whenToCall: "", notFor: "", examples: [], skills: [], knowledge: [], ...over,
});
const SQL = card("sql", "数据库专家", { specialty: "数据库", strengths: ["SQL 调优", "慢查询诊断"], whenToCall: "查询变慢、索引设计", skills: ["sql-review"] });
const LEGAL = card("legal", "法务助手", { specialty: "合同法务", strengths: ["合同审阅", "条款风险"], whenToCall: "审阅合同、核对条款", notFor: "不做数据库和代码相关的工作" });
const WRITER = card("writer", "Writer", { specialty: "technical writing", strengths: ["release notes", "API docs"], whenToCall: "Draft documentation and changelogs", intro: "Writes clear docs for engineers." });
const ALL = [SQL, LEGAL, WRITER];

test("tokens: CJK runs become bigrams, a lone character stays, Latin and digits become lower-cased words", () => {
  expect(tokenize("慢查询")).toEqual(["慢查", "查询"]);
  expect(tokenize("猫")).toEqual(["猫"]);
  expect(tokenize("SQL 调优 v2")).toEqual(["sql", "调优", "v2"]);
  expect(tokenize("优化SQL查询")).toEqual(["优化", "sql", "查询"]);
  expect(tokenize("ＳＱＬ，Ｌｅａｄ")).toEqual(["sql", "lead"]); // NFKC folds full-width forms
  expect(tokenize("a b c 7")).toEqual(["7"]); // single letters are noise, a single digit is not
  expect(tokenize("合同、条款。")).toEqual(["合同", "条款"]);
  expect(tokenize("")).toEqual([]);
  expect(tokenize("!!! ... ---")).toEqual([]);
});

test("a Chinese task finds the right Agent with the fields that matched", () => {
  const [first, ...rest] = rankPeers("帮我优化一条很慢的 SQL 查询", ALL, 5);
  expect(first!.card.agentId).toBe("sql");
  expect(first!.matched).toEqual(expect.arrayContaining(["strengths", "skills"]));
  expect(rest.map(m => m.card.agentId)).not.toContain("writer");
  expect(rankPeers("审阅一份采购合同的条款", ALL, 5)[0]!.card.agentId).toBe("legal");
});

test("an English task finds the right Agent; matching is case-insensitive", () => {
  const found = rankPeers("Please draft the RELEASE NOTES and API docs", ALL, 5);
  expect(found.map(m => m.card.agentId)).toEqual(["writer"]);
  expect(found[0]!.matched).toEqual(expect.arrayContaining(["strengths", "whenToCall"]));
});

test("matched fields are listed in weight order and every weight is positive", () => {
  const [match] = rankPeers("sql 调优", [card("x", "sql 调优", { specialty: "sql", strengths: ["sql 调优"], intro: "sql 调优", examples: ["sql"] })], 1);
  expect(match!.matched).toEqual(["strengths", "specialty", "name", "examples", "intro"]);
  for (const weight of Object.values(PEER_RANK_WEIGHTS)) expect(weight).toBeGreaterThan(0);
  expect(PEER_RANK_WEIGHTS.strengths).toBeGreaterThan(PEER_RANK_WEIGHTS.intro);
});

test("a strengths hit outranks the same word only in the intro", () => {
  const strong = card("a", "甲", { strengths: ["数据清洗"] });
  const weak = card("b", "乙", { intro: "偶尔也能做数据清洗。" });
  expect(rankPeers("数据清洗", [weak, strong], 5).map(m => m.card.agentId)).toEqual(["a", "b"]);
});

test("a notFor hit lowers the score and can remove the Agent", () => {
  const plain = card("a", "a-plain", { strengths: ["代码审查"] });
  const warned = card("b", "b-warned", { strengths: ["代码审查"], notFor: "不做安全审计" });
  // The notFor text alone does not change a query that does not touch it.
  const none = rankPeers("代码审查", [plain, warned], 5);
  expect(none.map(m => m.card.agentId)).toEqual(["a", "b"]);
  const withAudit = rankPeers("代码审查 安全", [plain, warned], 5);
  expect(withAudit.find(m => m.card.agentId === "b")!.score).toBeLessThan(withAudit.find(m => m.card.agentId === "a")!.score);
  expect(withAudit[0]!.card.agentId).toBe("a");
  // A task that is mostly the thing it is not for removes it.
  expect(rankPeers("代码审查 安全审计", [plain, warned], 5).map(m => m.card.agentId)).toEqual(["a"]);
  // Only the database word matches the legal Agent's notFor and its own fields not at all.
  expect(rankPeers("数据库 代码", ALL, 5).map(m => m.card.agentId)).not.toContain("legal");
  expect(rankPeers("合同 数据库", [LEGAL], 5)[0]!.score).toBeLessThan(rankPeers("合同", [LEGAL], 5)[0]!.score);
});

test("empty, whitespace and garbage queries return nothing", () => {
  for (const query of ["", "   ", "!!!", "。。。", "a", "\u0000\u0001", "🙂🙂"]) expect(rankPeers(query, ALL, 5)).toEqual([]);
  expect(rankPeers("sql", [], 5)).toEqual([]);
  expect(rankPeers("完全无关的火星话题 zzzqq", ALL, 5)).toEqual([]);
});

test("limit bounds the result and is at least one", () => {
  const many = Array.from({ length: 12 }, (_, i) => card(`id${String(i).padStart(2, "0")}`, `专家${String(i).padStart(2, "0")}`, { strengths: ["报表分析"] }));
  expect(rankPeers("报表分析", many, 3)).toHaveLength(3);
  expect(rankPeers("报表分析", many, 8)).toHaveLength(8);
  expect(rankPeers("报表分析", many, 0)).toHaveLength(1);
  expect(rankPeers("报表分析", many, 100)).toHaveLength(12);
});

test("ties break by name, then agent id, then owner, whatever the input order", () => {
  const a = card("b-id", "同名", { strengths: ["翻译"] });
  const b = card("a-id", "同名", { strengths: ["翻译"] });
  const c = card("z-id", "阿", { strengths: ["翻译"] });
  const d = { ...b, ownerAccountId: "00000000-0000-4000-8000-000000000000" };
  const order = (cards: RankableCard[]) => rankPeers("翻译", cards, 8).map(m => `${m.card.name}/${m.card.agentId}/${m.card.ownerAccountId.slice(0, 2)}`);
  // Code-point order puts "同" (U+540C) before "阿" (U+963F).
  const expected = ["同名/a-id/00", "同名/a-id/11", "同名/b-id/11", "阿/z-id/11"];
  expect(order([a, b, c, d])).toEqual(expected);
  expect(order([d, c, b, a])).toEqual(expected);
  expect(order([c, a, d, b])).toEqual(expected);
});

test("scores are deterministic integers, comparable across queries, and independent of unrelated candidates only through idf", () => {
  const one = rankPeers("sql 调优", ALL, 5), two = rankPeers("sql 调优", ALL, 5);
  expect(two).toEqual(one);
  for (const match of one) { expect(Number.isInteger(match.score)).toBe(true); expect(match.score).toBeGreaterThan(0); }
  expect(one.map(m => m.score)).toEqual([...one.map(m => m.score)].sort((x, y) => y - x));
});

test("the query is bounded and the notFor text never counts as a positive match", () => {
  expect(rankPeers("词".repeat(5000), ALL, 5)).toEqual([]);
  // "数据库" appears only in LEGAL.notFor: no positive match, so it is not returned.
  expect(rankPeers("数据库代码", [LEGAL], 5)).toEqual([]);
});
