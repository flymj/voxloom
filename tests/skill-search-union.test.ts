import { expect, test } from "bun:test";
import { searchSkillUnion } from "../src/skills/skill-search.ts";

const runtime = [{ name: "builtin-review", description: "Built-in code review helpers" }];
const library = [
  { name: "lib-only", description: "A library skill about quarterly plans", digest: "d1", level: "read" as const },
  { name: "shared-name", description: "the library copy", digest: "d2", level: "write" as const },
];
const group = [
  { name: "shared-name", description: "the group copy", digest: "d3", level: "read" as const },
  { name: "group-only", description: "shared by the group", digest: "d4" },
];

test("the union covers runtime, library and group skills, each hit tagged with its provenance", () => {
  const result = searchSkillUnion({ runtime, library, group });
  expect(result.total).toBe(5);
  expect(result.truncated).toBe(false);
  expect(result.hits.map(hit => [hit.name, hit.provenance])).toEqual([
    ["builtin-review", "runtime"], ["group-only", "group"], ["lib-only", "library"],
    ["shared-name", "library"], ["shared-name", "group"],
  ]);
  const libCopy = result.hits.find(hit => hit.name === "shared-name" && hit.provenance === "library")!;
  expect(libCopy).toMatchObject({ digest: "d2", level: "write", description: "the library copy" });
  const groupCopy = result.hits.find(hit => hit.name === "shared-name" && hit.provenance === "group")!;
  expect(groupCopy).toMatchObject({ digest: "d3", level: "read" });
  expect(result.hits.find(hit => hit.name === "group-only")).toMatchObject({ level: null });
});

test("an empty runtime index does not hide the account library (the 94-skill production case)", () => {
  const many = Array.from({ length: 94 }, (_, i) => ({ name: `skill-${String(i).padStart(2, "0")}`, description: `library skill ${i}` }));
  const result = searchSkillUnion({ runtime: [], library: many, group: [] });
  expect(result.total).toBe(94);
  expect(result.hits.every(hit => hit.provenance === "library")).toBe(true);
  expect(result.truncated).toBe(true); // default limit 50
  expect(result.hits).toHaveLength(50);
});

test("the query filters case-insensitively on name and description", () => {
  expect(searchSkillUnion({ query: "LIB-ONLY", runtime, library, group }).hits.map(hit => hit.name)).toEqual(["lib-only"]);
  expect(searchSkillUnion({ query: "quarterly", runtime, library, group }).hits.map(hit => hit.name)).toEqual(["lib-only"]);
  expect(searchSkillUnion({ query: "copy", runtime, library, group }).hits.map(hit => [hit.name, hit.provenance]))
    .toEqual([["shared-name", "library"], ["shared-name", "group"]]);
  expect(searchSkillUnion({ query: "nothing-matches", runtime, library, group })).toEqual({ hits: [], truncated: false, total: 0 });
  expect(searchSkillUnion({ query: "   ", runtime, library, group }).total).toBe(5);
});

test("duplicates within one provenance collapse; the limit bounds hits and marks truncation", () => {
  const result = searchSkillUnion({ library: [...library, { name: "lib-only", description: "duplicate", digest: "dup" }], limit: 2 });
  expect(result.total).toBe(2);
  expect(result.hits.map(hit => hit.name)).toEqual(["lib-only", "shared-name"]);
  expect(result.hits[0]!.digest).toBe("d1");
  expect(result.truncated).toBe(false);
  const bounded = searchSkillUnion({ runtime, library, group, limit: 3 });
  expect(bounded.hits).toHaveLength(3);
  expect(bounded.total).toBe(5);
  expect(bounded.truncated).toBe(true);
});

test("no sources at all is an empty result, never an error", () => {
  expect(searchSkillUnion({})).toEqual({ hits: [], truncated: false, total: 0 });
});