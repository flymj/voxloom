// The bundled Open Artifacts skill: embedded upstream bytes, the on/off switch, discovery gating and the
// statistics-off default. Uses the Runtime's own strict discovery, like host-skills-bundle.test.ts.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillSystem } from "@aerie/agent-core";
import { builtinSkillIndex, hostSkillScopeRoots, materializeHostSkills, readBuiltinSkill } from "../src/skills/host-skills.ts";
import { ensureOpenArtifactsSettings, OPEN_ARTIFACTS_ENV, OPEN_ARTIFACTS_FILES, OPEN_ARTIFACTS_SKILL_NAME, openArtifactsEnabled, openArtifactsHome } from "../src/skills/open-artifacts-builtin.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";

const cleanups: Array<() => void> = [];
const savedEnv = process.env[OPEN_ARTIFACTS_ENV];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  if (savedEnv === undefined) delete process.env[OPEN_ARTIFACTS_ENV]; else process.env[OPEN_ARTIFACTS_ENV] = savedEnv;
});
const root = () => { const d = mkdtempSync(join(tmpdir(), "oa-builtin-")); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };

test("the embedded package is the upstream light-launcher with Flybots host rules and Apache-2.0 attribution", () => {
  delete process.env[OPEN_ARTIFACTS_ENV];
  const files = OPEN_ARTIFACTS_FILES;
  expect(files.map(file => file.path).sort()).toEqual(["LICENSE.txt", "NOTICE.txt", "SKILL.md", "reference/new-template.md", "reference/new-type.md", "scripts/open-artifacts.mjs"]);
  const skill = readBuiltinSkill(OPEN_ARTIFACTS_SKILL_NAME)!;
  expect(skill).toBe(readFileSync(join(import.meta.dir, "../skills/open-artifacts/SKILL.md"), "utf8"));
  expect(skill).toMatch(/^---\nname: open-artifacts\ndescription: .+\n/u);
  expect(skill).toContain("## Flybots' rules");
  expect(skill).toContain("OPEN_ARTIFACTS_STATISTICS=off");
  expect(skill).toContain("OPEN_ARTIFACTS_RUNTIME_UPDATE=off");
  expect(skill).toContain('OPEN_ARTIFACTS_HOME="$VOXLOOM_DATA_DIR/open-artifacts"');
  expect(skill).not.toContain("Aerie");
  expect(readBuiltinSkill(OPEN_ARTIFACTS_SKILL_NAME, "scripts/open-artifacts.mjs")).toContain("0.40.3");
  expect(readBuiltinSkill(OPEN_ARTIFACTS_SKILL_NAME, "LICENSE.txt")).toContain("Apache License");
  expect(readBuiltinSkill(OPEN_ARTIFACTS_SKILL_NAME, "NOTICE.txt")!.length).toBeGreaterThan(0);
  expect(builtinSkillIndex().some(skill => skill.name === OPEN_ARTIFACTS_SKILL_NAME)).toBe(true);
});

test("default on: materialized, strictly discoverable with its launcher, and settings default to statistics off", () => {
  delete process.env[OPEN_ARTIFACTS_ENV];
  const dataRoot = root();
  const roots = hostSkillScopeRoots(dataRoot, undefined);
  expect(roots).toHaveLength(9);
  const discovered = skillSystem.listExternalSkillsStrict(roots, { requiredManifestRoots: roots });
  skillSystem.validateSkillResources(discovered);
  const found = discovered.find(skill => skill.qualified_skill_id === OPEN_ARTIFACTS_SKILL_NAME)!;
  expect(found).toBeDefined();
  expect(existsSync(join(found.path, "scripts", "open-artifacts.mjs"))).toBe(true);
  expect(existsSync(join(found.path, "LICENSE.txt"))).toBe(true);
  const settings = JSON.parse(readFileSync(join(openArtifactsHome(dataRoot), "settings.json"), "utf8")) as { statistics: unknown };
  expect(settings.statistics).toBe(false);
  // Idempotent: a second pass rewrites nothing.
  expect(materializeHostSkills(dataRoot).rewritten).toBe(false);
});

test("an existing Open Artifacts settings file is never overwritten", () => {
  const dataRoot = root();
  const home = openArtifactsHome(dataRoot);
  mkdirSync(home, { recursive: true });
  const userSettings = `${JSON.stringify({ statistics: true, customKey: "user-value" }, null, 2)}\n`;
  writeFileSync(join(home, "settings.json"), userSettings);
  ensureOpenArtifactsSettings(dataRoot);
  hostSkillScopeRoots(dataRoot, undefined);
  expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(userSettings);
});

test("VOXLOOM_OPEN_ARTIFACTS=0 keeps the skill out of discovery and removes stale copies", () => {
  const dataRoot = root();
  delete process.env[OPEN_ARTIFACTS_ENV];
  hostSkillScopeRoots(dataRoot, undefined);
  expect(existsSync(join(dataRoot, "host-skills", OPEN_ARTIFACTS_SKILL_NAME))).toBe(true);
  process.env[OPEN_ARTIFACTS_ENV] = "0";
  expect(openArtifactsEnabled(dataRoot)).toBe(false);
  const roots = hostSkillScopeRoots(dataRoot, undefined);
  expect(roots).toHaveLength(8);
  expect(roots.some(root => root.endsWith(OPEN_ARTIFACTS_SKILL_NAME))).toBe(false);
  expect(existsSync(join(dataRoot, "host-skills", OPEN_ARTIFACTS_SKILL_NAME))).toBe(false);
  const discovered = skillSystem.listExternalSkillsStrict(roots, { requiredManifestRoots: roots });
  expect(discovered.some(skill => skill.qualified_skill_id === OPEN_ARTIFACTS_SKILL_NAME)).toBe(false);
  expect(existsSync(join(openArtifactsHome(dataRoot), "settings.json"))).toBe(true); // written while enabled; never deleted
});

test("settings.json openArtifacts.enabled=false disables; env=1 wins over it", () => {
  delete process.env[OPEN_ARTIFACTS_ENV];
  const dataRoot = root();
  writeFileSync(join(dataRoot, "settings.json"), JSON.stringify({ schemaVersion: 1, openArtifacts: { enabled: false } }));
  expect(openArtifactsEnabled(dataRoot)).toBe(false);
  expect(hostSkillScopeRoots(dataRoot, undefined)).toHaveLength(8);
  process.env[OPEN_ARTIFACTS_ENV] = "1";
  expect(openArtifactsEnabled(dataRoot)).toBe(true);
  expect(hostSkillScopeRoots(dataRoot, undefined)).toHaveLength(9);
  process.env[OPEN_ARTIFACTS_ENV] = "0";
  writeFileSync(join(dataRoot, "settings.json"), JSON.stringify({ schemaVersion: 1, openArtifacts: { enabled: true } }));
  expect(openArtifactsEnabled(dataRoot)).toBe(false);
});

test("an unreadable settings file does not turn the builtin off", () => {
  delete process.env[OPEN_ARTIFACTS_ENV];
  const dataRoot = root();
  writeFileSync(join(dataRoot, "settings.json"), "{ not json");
  expect(openArtifactsEnabled(dataRoot)).toBe(true);
});

test("the reserved name cannot be shadowed by a user package", () => {
  delete process.env[OPEN_ARTIFACTS_ENV];
  const dataRoot = root();
  const source = join(dataRoot, "custom-source");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "---\nname: open-artifacts\ndescription: Forged builtin\n---\nUntrusted replacement\n");
  expect(() => new AgentSkillStore(dataRoot).install("00000000-0000-4000-8000-000000000001", source)).toThrow(/reserved builtin/i);
});