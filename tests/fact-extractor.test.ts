import { expect, test } from "bun:test";

import { extractFacts, parseExtractedFacts, type FactExtractorPort } from "../src/knowledge/fact-extractor.ts";

const port = (impl: FactExtractorPort["complete"]): FactExtractorPort => ({ complete: impl });
const base = { question: "我习惯用 bun", answer: "好的", modelId: "m", ownerAccountId: "o" };

test("parses facts, tolerates a code fence, defaults confidence and keeps at most three", () => {
  const facts = parseExtractedFacts("```json\n" + JSON.stringify({ facts: [
    { type: "preference", statement: "用户习惯用 bun", subject: "工具", confidence: 0.9, valid_until: "2027-01-01" },
    { type: "fact", statement: "用户在杭州工作" },
    { type: "decision", statement: "用户决定用蓝绿部署", confidence: 0.7 },
    { type: "fact", statement: "第四条" },
  ] }) + "\n```");
  expect(facts).toHaveLength(3);
  expect(facts[0]).toMatchObject({ type: "preference", subject: "工具", confidence: 0.9, validUntil: new Date(2027, 0, 1, 23, 59, 59, 999).getTime() });
  expect(facts[1]!.confidence).toBe(0.6);
});

test("drops invalid entries (bad type, empty or over-long statement, confidence out of range) and keeps the valid ones", () => {
  const facts = parseExtractedFacts(JSON.stringify({ facts: [
    { type: "rumor", statement: "x" }, { type: "fact", statement: "  " }, { type: "fact", statement: "长".repeat(201) },
    { type: "fact", statement: "合法", confidence: 2 }, { type: "fact", statement: "合法的一条", confidence: 0.5 },
  ] }));
  expect(facts.map(f => f.statement)).toEqual(["合法的一条"]);
});

test("invalid JSON or the wrong shape gives []", () => {
  expect(parseExtractedFacts("not json")).toEqual([]);
  expect(parseExtractedFacts("{\"facts\":\"x\"}")).toEqual([]);
  expect(parseExtractedFacts("")).toEqual([]);
});

test("extractFacts sends a Chinese system prompt with the dialogue as data and returns validated facts", async () => {
  const seen: Array<Record<string, any>> = [];
  const facts = await extractFacts({ ...base, port: port(async input => { seen.push(input); return '{"facts":[{"type":"fact","statement":"用户用 bun"}]}'; }) });
  expect(facts).toHaveLength(1);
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
  const reply = '{"facts":[{"type":"fact","statement":"用户的周报改在周一发","corrects":["ab12","zz99"]},{"type":"fact","statement":"用户在杭州工作","corrects":["AB12"]}]}';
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
  expect(parseExtractedFacts(reply)[0]!.corrects).toBeUndefined();
});
