import { expect, test } from "bun:test";
import { normalizeRunPolicy, filterRunSkills, runPolicyInstruction } from "../src/conversations/run-policy.ts";

test("installation policy defaults preserve inherited skills and no added prompt", () => {
  expect(normalizeRunPolicy(undefined)).toEqual({ extraPrompt: "", skillMode: "inherit", skills: [] });
});

test("selected and none are explicit, and filtering never mutates the Agent", () => {
  const skills = [{ name: "review", digest: "a" }, { name: "research", digest: "b" }];
  expect(filterRunSkills(skills, { extraPrompt: "", skillMode: "selected", skills: ["review"] })).toEqual([skills[0]!]);
  expect(filterRunSkills(skills, { extraPrompt: "", skillMode: "none", skills: [] })).toEqual([]);
  expect(filterRunSkills(skills, normalizeRunPolicy(undefined))).toEqual(skills);
  expect(skills).toHaveLength(2);
});

test("group prompt is a separate instruction and invalid policy is rejected", () => {
  const policy = normalizeRunPolicy({ extraPrompt: "先说明已确认的事实", skillMode: "selected", skills: ["review"] });
  expect(runPolicyInstruction(policy)).toContain("先说明已确认的事实");
  expect(runPolicyInstruction(normalizeRunPolicy(undefined))).toBeNull();
  for (const bad of [{ extraPrompt: "", skillMode: "typo", skills: [] }, { extraPrompt: "", skillMode: "none", skills: ["review"] }, { extraPrompt: "", skillMode: "selected", skills: [] }]) {
    expect(() => normalizeRunPolicy(bad)).toThrow();
  }
});
