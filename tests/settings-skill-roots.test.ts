import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { SkillRootError } from "../src/config/skill-roots.ts";

const temps: string[] = [];
afterEach(() => { for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-skill-roots-"))); temps.push(base);
  const data = join(base, "data"); mkdirSync(data);
  const outside = join(base, "skills"); mkdirSync(outside);
  return { base, outside, paths: resolvePaths(data, {}) };
}
function code(run: () => unknown): { code: string; index: number } {
  try { run(); } catch (error) { if (error instanceof SkillRootError) return { code: error.code, index: error.index }; throw error; }
  throw new Error("expected SkillRootError");
}

test("skillRoots default to empty and a valid list round-trips, replacing the previous list", () => {
  const f = fixture();
  expect(readSettings(f.paths).skillRoots).toEqual([]);
  writeSettings(f.paths, { skillRoots: [{ id: "team", label: "团队 Skills", path: f.outside }] });
  expect(readSettings(f.paths).skillRoots).toEqual([{ id: "team", label: "团队 Skills", path: f.outside }]);
  writeSettings(f.paths, { webAccessEnabled: true });
  expect(readSettings(f.paths).skillRoots).toHaveLength(1);
  writeSettings(f.paths, { skillRoots: [] });
  expect(readSettings(f.paths).skillRoots).toEqual([]);
});

test("duplicate ids and paths are rejected with the offending row index", () => {
  const f = fixture(); const other = join(f.base, "other"); mkdirSync(other);
  expect(code(() => writeSettings(f.paths, { skillRoots: [{ id: "a", label: "A", path: f.outside }, { id: "a", label: "B", path: other }] })))
    .toEqual({ code: "skill_root_duplicate", index: 1 });
  expect(code(() => writeSettings(f.paths, { skillRoots: [{ id: "a", label: "A", path: f.outside }, { id: "b", label: "B", path: f.outside }] })))
    .toEqual({ code: "skill_root_duplicate", index: 1 });
});

test("invalid, missing, non-directory, symlink and private paths each get a fixed code", () => {
  const f = fixture();
  const file = join(f.base, "file.txt"); writeFileSync(file, "x");
  const link = join(f.base, "link"); symlinkSync(f.outside, link);
  mkdirSync(join(f.paths.root, "inside"));
  const through = join(link, "child"); mkdirSync(join(f.outside, "child"));
  const cases: Array<[string, string]> = [
    ["relative/path", "skill_root_invalid_path"],
    [f.outside + "/", "skill_root_invalid_path"],
    [f.outside + "/../skills", "skill_root_invalid_path"],
    [join(f.base, "absent"), "skill_root_missing"],
    [file, "skill_root_not_directory"],
    [link, "skill_root_symlink"],
    [through, "skill_root_symlink"],
    [f.paths.root, "skill_root_private"],
    [join(f.paths.root, "inside"), "skill_root_private"],
    [join(f.paths.root, "not-created-yet"), "skill_root_private"],
  ];
  for (const [path, expected] of cases) {
    expect(code(() => writeSettings(f.paths, { skillRoots: [{ id: "ok", label: "ok", path: f.outside }, { id: "bad", label: "bad", path }] }))).toEqual({ code: expected, index: 1 });
  }
  expect(readSettings(f.paths).skillRoots).toEqual([]);
});

test("schema bounds: id pattern, label length and at most 16 roots", () => {
  const f = fixture();
  expect(() => writeSettings(f.paths, { skillRoots: [{ id: "Bad_ID", label: "x", path: f.outside }] })).toThrow();
  expect(() => writeSettings(f.paths, { skillRoots: [{ id: "ok", label: "", path: f.outside }] })).toThrow();
  expect(() => writeSettings(f.paths, { skillRoots: [{ id: "ok", label: "x".repeat(61), path: f.outside }] })).toThrow();
  const many = Array.from({ length: 17 }, (_, i) => ({ id: `r${i}`, label: "x", path: f.outside }));
  expect(() => writeSettings(f.paths, { skillRoots: many })).toThrow();
});
