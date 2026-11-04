import { expect, test } from "bun:test";
import { matchesTwinAlias, normalizeTwinAliases } from "../src/accounts/personal-tools/digital-twin/aliases.ts";

test("trigger names normalize and match only whole authored tokens", () => {
  expect(normalizeTwinAliases(["Kafe", "kafe", "agent_1"])).toEqual(["kafe", "agent_1"]);
  expect(matchesTwinAlias("@kafe 看一下", ["kafe"])).toBe(true);
  for (const text of ["@kafeteria", "user@kafe", "https://example.com/@kafe", "foo/@kafe", "https://example.com/#@kafe", "www.example.com/#@kafe", "a@kafe.com", "ftp://host?q=(@kafe)", "查看 //example.com/path#@kafe", "example.com/path#@kafe", "/path#@kafe"]) expect(matchesTwinAlias(text, ["kafe"])).toBe(false);
  expect(() => normalizeTwinAliases(["@kafe"])).toThrow();
  expect(() => normalizeTwinAliases(Array.from({ length: 9 }, (_, i) => `name${i}`))).toThrow();
});

test("long nonmatching messages are scanned in bounded time", () => {
  const input = "@x ".repeat(32_000);
  const started = performance.now();
  expect(matchesTwinAlias(input, ["kafe"])).toBe(false);
  expect(matchesTwinAlias("a".repeat(96_000), ["kafe"])).toBe(false);
  expect(performance.now() - started).toBeLessThan(2000);
});

test("unicode trigger names normalize and match with CJK continuation", () => {
  expect(normalizeTwinAliases(["小K", "小k"])).toEqual(["小k"]);
  for (const text of ["@小K 看一下", "@小K看一下", "@小k，看看"]) expect(matchesTwinAlias(text, ["小k"])).toBe(true);
  expect(matchesTwinAlias("@kafe你好", ["kafe"])).toBe(true);
  for (const [text, alias] of [["@小", "小k"], ["@kafeteria", "kafe"], ["https://x/@小k", "小k"], ["user@小k", "小k"], ["foo/@小k", "小k"]] as const) expect(matchesTwinAlias(text, [alias])).toBe(false);
  expect(() => normalizeTwinAliases(["@小k"])).toThrow();
  expect(() => normalizeTwinAliases(["小".repeat(33)])).toThrow();
  expect(() => normalizeTwinAliases([""])).toThrow();
  expect(normalizeTwinAliases(["小".repeat(32)])).toHaveLength(1);
});
