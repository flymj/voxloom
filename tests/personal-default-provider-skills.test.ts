import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PROVIDER_SKILL_NAMES, mergeDefaultProviderScope, resolveDefaultProviderSkillRoots } from "../src/skills/default-provider-skills.ts";

function makePackage(dir: string, name: string, extra: string[]): void {
  mkdirSync(join(dir, name, "references"), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: fixture ${name}\n---\n# ${name}\n`);
  for (const file of extra) writeFileSync(join(dir, name, file), `# ${file}\n`);
}

test("defaults list the pinned DWS bundle and a1 without guessing", () => {
  expect(DEFAULT_PROVIDER_SKILL_NAMES).toContain("dingtalk-chat");
  expect(DEFAULT_PROVIDER_SKILL_NAMES).toContain("dingtalk-aitable");
  expect(DEFAULT_PROVIDER_SKILL_NAMES).toContain("a1");
  expect(DEFAULT_PROVIDER_SKILL_NAMES.length).toBe(15);
});

test("skills=[] still resolves complete dirs and references without login", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-default-skills-"));
  try {
    const bundle = join(root, "bundle");
    mkdirSync(bundle, { recursive: true });
    for (const name of DEFAULT_PROVIDER_SKILL_NAMES) {
      makePackage(bundle, name, name === "a1" ? ["references/repo-commands.md", "references/ci-commands.md"] : ["references/guide.md"]);
    }
    const roots = resolveDefaultProviderSkillRoots(bundle);
    expect(roots.length).toBeGreaterThan(0);
    const merged = mergeDefaultProviderScope([], roots);
    expect(merged.roots.length).toBeGreaterThan(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("custom skills are preserved alongside defaults", () => {
  const merged = mergeDefaultProviderScope(["/custom/root"], ["/defaults/root"]);
  expect(merged.roots).toContain("/custom/root");
  expect(merged.roots).toContain("/defaults/root");
});

test("missing bundle reports a deployment problem", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-default-skills-missing-"));
  try {
    expect(() => resolveDefaultProviderSkillRoots(join(root, "absent"))).toThrow(/deploy/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("incomplete bundle names every missing skill and refuses to serve", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-default-skills-partial-"));
  try {
    const bundle = join(root, "bundle");
    mkdirSync(bundle, { recursive: true });
    for (const name of DEFAULT_PROVIDER_SKILL_NAMES) {
      if (name === "dingtalk-chat" || name === "a1") continue;
      makePackage(bundle, name, ["references/guide.md"]);
    }
    // Present but not a valid package: SKILL.md missing.
    mkdirSync(join(bundle, "dingtalk-chat", "references"), { recursive: true });
    expect(() => resolveDefaultProviderSkillRoots(bundle)).toThrow(/incomplete/i);
    try {
      resolveDefaultProviderSkillRoots(bundle);
      throw new Error("expected refusal");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("dingtalk-chat");
      expect(message).toContain("a1");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
