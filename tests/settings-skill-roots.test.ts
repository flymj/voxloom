import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { SkillRootError } from "../src/config/skill-roots.ts";

const temps: string[] = [];
const originalWorker = process.env.VOXLOOM_ACCOUNT_WORKER;
afterEach(() => {
  for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true });
  if (originalWorker === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER; else process.env.VOXLOOM_ACCOUNT_WORKER = originalWorker;
});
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
    [f.base, "skill_root_private"],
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

test("account-scoped settings accept only the own projects tree even without a worker environment flag", () => {
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  const f = fixture(), projects = join(f.paths.root, "projects"), shared = join(projects, "team", "skills");
  mkdirSync(shared, { recursive: true });
  const roots = [{ id: "team", label: "Team", path: shared }];
  expect(writeSettings(f.paths, { skillRoots: roots }, { accountWorker: true }).skillRoots).toEqual(roots);
  const foreign = join(f.base, "other-account", "projects"), agentSources = join(f.paths.root, "agents", "own-agent", "skill-sources");
  for (const path of [foreign, agentSources]) mkdirSync(path, { recursive: true });
  for (const path of [f.base, f.outside, f.paths.root, foreign, agentSources, projects + "-foreign"]) {
    expect(code(() => writeSettings(f.paths, { skillRoots: [{ id: "bad", label: "Bad", path }] }, { accountWorker: true })))
      .toEqual({ code: "skill_root_private", index: 0 });
    expect(readSettings(f.paths).skillRoots).toEqual(roots);
  }
  expect(writeSettings(f.paths, { skillRoots: [{ id: "all", label: "All", path: projects }] }, { accountWorker: true }).skillRoots[0]?.path).toBe(projects);
});

test("worker environment enforces account root validation and symlink containment for direct settings writes", () => {
  const f = fixture(), projects = join(f.paths.root, "projects"), shared = join(projects, "skills");
  mkdirSync(shared, { recursive: true }); process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  expect(writeSettings(f.paths, { skillRoots: [{ id: "team", label: "T", path: shared }] }).skillRoots).toHaveLength(1);
  expect(code(() => writeSettings(f.paths, { skillRoots: [{ id: "external", label: "E", path: f.outside }] })))
    .toEqual({ code: "skill_root_private", index: 0 });
  const link = join(projects, "escape"); symlinkSync(f.outside, link);
  expect(code(() => writeSettings(f.paths, { skillRoots: [{ id: "escape", label: "E", path: link }] })))
    .toEqual({ code: "skill_root_symlink", index: 0 });
  expect(code(() => writeSettings(f.paths, { skillRoots: [{ id: "missing", label: "M", path: join(projects, "missing") }] })))
    .toEqual({ code: "skill_root_missing", index: 0 });
});
