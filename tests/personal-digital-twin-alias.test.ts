import { expect, test } from "bun:test";
import { matchesTwinAlias, normalizeTwinAliases } from "../src/accounts/personal-tools/digital-twin/aliases.ts";

test("trigger names normalize and match only whole authored tokens", () => {
  expect(normalizeTwinAliases(["Kafe", "kafe", "agent_1"])).toEqual(["kafe", "agent_1"]);
  expect(matchesTwinAlias("@kafe 看一下", ["kafe"])).toBe(true);
  for (const text of ["@kafeteria", "user@kafe", "https://example.com/@kafe", "foo/@kafe", "https://example.com/#@kafe", "www.example.com/#@kafe", "a@kafe.com", "ftp://host?q=(@kafe)"]) expect(matchesTwinAlias(text, ["kafe"])).toBe(false);
  expect(() => normalizeTwinAliases(["@kafe"])).toThrow();
  expect(() => normalizeTwinAliases(Array.from({ length: 9 }, (_, i) => `name${i}`))).toThrow();
});
