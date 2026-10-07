import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { skillSystem } from "@aerie/agent-core";
import { join } from "node:path";
import { HOST_SKILL_NAME, hostSkillScopeRoots, materializeHostSkills, embeddedHostSkillFiles } from "../src/skills/host-skills.ts";
import { SELF_PROVIDER_ID } from "../src/executor/self-capability.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });
const root = () => { const d = mkdtempSync(join(tmpdir(), "host-skills-")); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };

test("the embedded skill is the file on disk and teaches the required content", () => {
  const files = embeddedHostSkillFiles();
  const skill = files.find(f => f.path === "SKILL.md")!.content;
  expect(skill).toBe(readFileSync(join(import.meta.dir, "../skills/voxloom-self-management/SKILL.md"), "utf8"));
  expect(files.find(f => f.path === "references/receipts.md")!.content).toBe(readFileSync(join(import.meta.dir, "../skills/voxloom-self-management/references/receipts.md"), "utf8"));
  expect(skill).toMatch(/^---\nname: voxloom-self-management\ndescription: .+\n---/);
  for (const part of ["关于你自己", "agent_self.describe", "self_not_owner", "self_scheduled_run", "self_stale_revision", "self_model_unavailable", "self_unavailable", "原样"]) expect(skill).toContain(part);
});

test("materialization is deterministic and a digest mismatch is rewritten", () => {
  const dataRoot = root();
  const first = materializeHostSkills(dataRoot);
  expect(first.rewritten).toBe(true);
  expect(first.root).toBe(join(dataRoot, "host-skills"));
  const file = join(first.root, HOST_SKILL_NAME, "SKILL.md");
  expect(readFileSync(file, "utf8")).toBe(embeddedHostSkillFiles().find(f => f.path === "SKILL.md")!.content);
  const again = materializeHostSkills(dataRoot);
  expect(again.rewritten).toBe(false);
  expect(again.digest).toBe(first.digest);
  writeFileSync(file, "tampered");
  expect(materializeHostSkills(dataRoot).rewritten).toBe(true);
  expect(readFileSync(file, "utf8")).not.toBe("tampered");
  rmSync(join(first.root, HOST_SKILL_NAME, "references"), { recursive: true });
  expect(materializeHostSkills(dataRoot).rewritten).toBe(true);
  expect(existsSync(join(first.root, HOST_SKILL_NAME, "references", "receipts.md"))).toBe(true);
});

test("the scope includes the host skill root for a personal run only", () => {
  const dataRoot = root();
  const personal = { schema_version: "flyclaw.runtime.host-capability-binding.v1" as const, subject_id: "voxloom.personal:x", subject_revision: 1, grants: [{ provider_id: SELF_PROVIDER_ID, operations: ["describe"] }] };
  expect(hostSkillScopeRoots(dataRoot, personal)).toEqual([join(dataRoot, "host-skills")]);
  expect(hostSkillScopeRoots(dataRoot, undefined)).toEqual([]);
  expect(hostSkillScopeRoots(dataRoot, { ...personal, grants: [{ provider_id: "voxloom.machines", operations: ["list"] }] })).toEqual([]);
});

test("Runtime strict discovery accepts the materialized skill and its references", () => {
  const dataRoot = root();
  const { root: skillRoot } = materializeHostSkills(dataRoot);
  const discovered = skillSystem.listExternalSkillsStrict([skillRoot], { requiredManifestRoots: [skillRoot] });
  skillSystem.validateSkillResources(discovered);
  expect(discovered).toHaveLength(1);
  expect(discovered[0]!.qualified_skill_id).toBe(HOST_SKILL_NAME);
  expect(discovered[0]!.path).toBe(join(skillRoot, HOST_SKILL_NAME));
  expect(existsSync(join(skillRoot, HOST_SKILL_NAME, "references", "receipts.md"))).toBe(true);
});

test("materialization into an unwritable parent throws instead of returning a root", () => {
  const parent = root();
  const locked = join(parent, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  try {
    if (process.getuid?.() === 0) return; // root bypasses permission bits
    expect(() => materializeHostSkills(locked)).toThrow();
    expect(existsSync(join(locked, "host-skills"))).toBe(false);
  } finally { chmodSync(locked, 0o700); }
});
