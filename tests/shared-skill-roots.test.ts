import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSharedSkillRoots } from "../src/config/skill-roots.ts";

const cleanup: Array<() => void> = [];
const previous = { P: process.env.VOXLOOM_PLATFORM_ROOT, S: process.env.VOXLOOM_SHARED_SKILL_ROOTS, W: process.env.VOXLOOM_ACCOUNT_WORKER };
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  for (const [key, value] of [["VOXLOOM_PLATFORM_ROOT", previous.P], ["VOXLOOM_SHARED_SKILL_ROOTS", previous.S], ["VOXLOOM_ACCOUNT_WORKER", previous.W]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("worker shared-root snapshots fail closed for malformed grants, private paths and unsafe filesystem replacements", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-root-projection-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const platform = join(base, "platform"), shared = join(base, "shared"), foreign = join(platform, "users", "other", "projects");
  for (const path of [platform, shared, foreign]) mkdirSync(path, { recursive: true });
  const valid = [{ id: "team", label: "Team", path: shared }];
  process.env.VOXLOOM_ACCOUNT_WORKER = "1"; process.env.VOXLOOM_PLATFORM_ROOT = platform;
  process.env.VOXLOOM_SHARED_SKILL_ROOTS = JSON.stringify(valid);
  expect(readSharedSkillRoots()).toEqual(valid);
  for (const snapshot of ["not-json", "{}", "x".repeat(32_769), JSON.stringify([...valid, ...valid]),
    JSON.stringify([{ ...valid[0], secret: "must-not-pass" }]), JSON.stringify([{ ...valid[0], path: foreign }]),
    JSON.stringify([{ ...valid[0], path: base }]),
    JSON.stringify([{ ...valid[0], path: shared + "/../shared" }])]) {
    process.env.VOXLOOM_SHARED_SKILL_ROOTS = snapshot; expect(readSharedSkillRoots()).toEqual([]);
  }
  process.env.VOXLOOM_SHARED_SKILL_ROOTS = JSON.stringify(valid);
  rmSync(shared, { recursive: true }); symlinkSync(foreign, shared);
  expect(readSharedSkillRoots()).toEqual([]);
});
