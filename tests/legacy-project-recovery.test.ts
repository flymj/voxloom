import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverLegacyProject } from "../scripts/lib/legacy-project-recovery.ts";
const cleanup: string[] = [];
afterEach(() => { for (const p of cleanup.splice(0)) rmSync(p, { recursive: true, force: true }); });
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "legacy-project-recovery-"))); cleanup.push(root);
  const source = join(root, "source"), workspace = join(root, "workspace"), staging = join(root, "skill-stage");
  mkdirSync(source); mkdirSync(workspace);
  const state = '{"updatedAt":"2026-01-09T11:31:33","bugs":{"bug-1":{"status":"open"}}}\n';
  const pending = '{"token":"retained-token","notifications":[{"uuid":"retained-uuid"}]}\n';
  const script = 'print("synthetic executable")\n';
  for (const [file, text] of [["state.json", state], ["pending.json", pending], ["monitor.py", script]]) writeFileSync(join(source, file!), text!);
  const old = "/Users/old-user/old-project", skill = `---\nname: synthetic-monitor\ndescription: Synthetic monitor\n---\n\ncd ${old}\npython3 monitor.py --prepare\n`;
  const skillFile = join(root, "SKILL.md"); writeFileSync(skillFile, skill);
  const input = { sourceProject: source, sourceSkill: skillFile, expectedSkillSha256: sha(skill), legacyReference: old,
    workspaceRoot: workspace, projectRelativePath: "projects/monitor", skillStagingDirectory: staging,
    files: ["state.json", "pending.json", "monitor.py"].map(path => ({ path, sha256: sha(readFileSync(join(source, path))) })) };
  return { root, source, workspace, staging, state, pending, skill, input };
}
test("verified project recovery is dry-run by default and retains exact cursor, pending delivery tokens and script bytes", () => {
  const f = fixture();
  expect(recoverLegacyProject(f.input).mode).toBe("dry_run");
  expect(existsSync(join(f.workspace, "projects"))).toBe(false);
  const result = recoverLegacyProject(f.input, { apply: true, servicesStopped: true });
  expect(result.mode).toBe("applied");
  for (const file of f.input.files) expect(sha(readFileSync(join(result.projectPath, file.path)))).toBe(file.sha256);
  expect(readFileSync(join(result.projectPath, "pending.json"), "utf8")).toBe(f.pending);
  expect(readFileSync(join(result.skillPackagePath, "SKILL.md"), "utf8")).toBe(f.skill.replace(f.input.legacyReference, "./projects/monitor"));
  expect(readFileSync(f.input.sourceSkill, "utf8")).toBe(f.skill);
  expect(readFileSync(join(f.source, "state.json"), "utf8")).toBe(f.state);
  expect(recoverLegacyProject(f.input, { apply: true, servicesStopped: true }).mode).toBe("applied");
});
test("changed source, omitted pending plan and stale skill evidence refuse before creating a target", () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => writeFileSync(join(f.source, "state.json"), "new live state"),
    (f: ReturnType<typeof fixture>) => { f.input.files = f.input.files.filter(x => x.path !== "pending.json"); },
    (f: ReturnType<typeof fixture>) => writeFileSync(f.input.sourceSkill, "different skill"),
  ]) {
    const f = fixture(); mutate(f);
    expect(() => recoverLegacyProject(f.input, { apply: true, servicesStopped: true })).toThrow();
    expect(existsSync(join(f.workspace, "projects"))).toBe(false);
  }
});
test("recovery refuses an existing divergent baseline instead of resetting its progress", () => {
  const f = fixture(); recoverLegacyProject(f.input, { apply: true, servicesStopped: true });
  const target = join(f.workspace, "projects/monitor/state.json"); writeFileSync(target, "newer progress");
  expect(() => recoverLegacyProject(f.input, { apply: true, servicesStopped: true })).toThrow("legacy_project_conflict");
  expect(readFileSync(target, "utf8")).toBe("newer progress");
});
test("traversal, symlinks, unproven reference and live-service apply are refused", () => {
  const f = fixture();
  expect(() => recoverLegacyProject(f.input, { apply: true })).toThrow("legacy_project_services_must_be_stopped");
  expect(() => recoverLegacyProject({ ...f.input, projectRelativePath: "../escape" })).toThrow();
  expect(() => recoverLegacyProject({ ...f.input, legacyReference: "/unmentioned/project" })).toThrow();
  symlinkSync(f.source, join(f.root, "symlink"));
  expect(() => recoverLegacyProject({ ...f.input, sourceProject: join(f.root, "symlink") })).toThrow();
  expect(existsSync(join(f.workspace, "projects"))).toBe(false);
});

test("recovery retains executable scripts without importing broader source permissions", () => {
  const f = fixture(); chmodSync(join(f.source, "monitor.py"), 0o755);
  const result = recoverLegacyProject(f.input, { apply: true, servicesStopped: true });
  expect(lstatSync(join(result.projectPath, "monitor.py")).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(result.projectPath, "state.json")).mode & 0o777).toBe(0o600);
});

test("only a complete evidenced path is repaired, never a longer neighboring project name", () => {
  const f = fixture(), skill = `${f.skill}\nLeave ${f.input.legacyReference}-backup unchanged.\n`;
  writeFileSync(f.input.sourceSkill, skill);
  const result = recoverLegacyProject({ ...f.input, expectedSkillSha256: sha(skill) }, { apply: true, servicesStopped: true });
  const repaired = readFileSync(join(result.skillPackagePath, "SKILL.md"), "utf8");
  expect(repaired).toContain(`Leave ${f.input.legacyReference}-backup unchanged.`);
  expect(repaired).toContain("cd ./projects/monitor\n");
});

test("legacy references are literal even when directory names contain regex punctuation", () => {
  const f = fixture(), legacyReference = "/Users/old.user/old-project", skill = `cd ${legacyReference}\nLeave /Users/oldXuser/old-project unchanged\n`;
  writeFileSync(f.input.sourceSkill, skill);
  const result = recoverLegacyProject({ ...f.input, legacyReference, expectedSkillSha256: sha(skill) }, { apply: true, servicesStopped: true });
  expect(readFileSync(join(result.skillPackagePath, "SKILL.md"), "utf8")).toBe("cd ./projects/monitor\nLeave /Users/oldXuser/old-project unchanged\n");
});
