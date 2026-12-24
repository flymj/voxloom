import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SkillLibrary, SkillLibraryError } from "../src/skills/skill-library.ts";
import { buildTarGz, buildZip, SKILL_MD } from "./helpers/archive-builders.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
function tmp(prefix = "vox-lib-"): string {
  const r = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  roots.push(r);
  return r;
}
function skillDir(name: string, body = "body"): string {
  const dir = join(tmp("vox-src-"), name);
  mkdirSync(dir);
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`);
  return dir;
}
function code(fn: () => unknown): string | undefined {
  try { fn(); } catch (e) { return (e as SkillLibraryError).code; }
  return undefined;
}

describe("SkillLibrary", () => {
  test("archives a full audit and reads across the boundary in order", () => {
    const data = tmp(), lib = SkillLibrary.open(data);
    lib.install({ kind: "path", path: skillDir("alpha") }, { actor: "tester" });
    const path = join(data, "skill-library", "audit.jsonl");
    writeFileSync(path, readFileSync(path, "utf8").padEnd(16 * 1024 ** 2, " "));
    lib.remove("alpha", "tester");
    expect(statSync(path).size).toBeLessThan(1024);
    expect(lib.audit().map(e => e.action)).toEqual(["install", "remove"]);
    expect(lib.audit(1).map(e => e.action)).toEqual(["remove"]);
  });
  test("install, list sorted, remove, audit", () => {
    const data = tmp();
    const lib = SkillLibrary.open(data);
    expect(lib.list()).toEqual([]);
    const b = lib.install({ kind: "path", path: skillDir("beta") }, { actor: "tester" });
    lib.install({ kind: "path", path: skillDir("alpha") }, { actor: "tester" });
    expect(b.description).toBe("beta description");
    expect(lib.list().map((e) => e.name)).toEqual(["alpha", "beta"]);
    expect(lib.list()[0]!.source.startsWith("path:")).toBe(true);
    expect(Number.isNaN(Date.parse(lib.list()[0]!.installedAt))).toBe(false);
    lib.remove("alpha", "tester2");
    expect(lib.list().map((e) => e.name)).toEqual(["beta"]);
    expect(code(() => lib.remove("alpha", "t"))).toBe("skill_not_found");
    const audit = lib.audit();
    expect(audit.map((a) => [a.action, a.name, a.actor])).toEqual([["install", "beta", "tester"], ["install", "alpha", "tester"], ["remove", "alpha", "tester2"]]);
    expect(audit[0]!.digest).toBe(b.digest);
    expect(statSync(join(data, "skill-library", "audit.jsonl")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(data, "skill-library", "audit.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
  });

  test("same name needs force and force replaces", () => {
    const lib = SkillLibrary.open(tmp());
    const first = lib.install({ kind: "path", path: skillDir("dup", "one") }, { actor: "a" });
    expect(code(() => lib.install({ kind: "path", path: skillDir("dup", "two") }, { actor: "a" }))).toBe("skill_exists");
    const second = lib.install({ kind: "path", path: skillDir("dup", "two") }, { actor: "a", force: true });
    expect(second.digest).not.toBe(first.digest);
    expect(lib.list()).toHaveLength(1);
    expect(lib.audit()).toHaveLength(2);
  });

  test("scope all vs names resolves immutable snapshots", () => {
    const data = tmp();
    const lib = SkillLibrary.open(data);
    const a = lib.install({ kind: "path", path: skillDir("alpha") }, { actor: "a" });
    lib.install({ kind: "path", path: skillDir("beta") }, { actor: "a" });
    const all = lib.scope("all");
    expect(all.refs.map((r) => r.name)).toEqual(["alpha", "beta"]);
    expect(all.roots).toHaveLength(2);
    expect(all.roots[0]!.startsWith(join(realpathSync(data), "skill-library", "snapshots"))).toBe(true);
    const some = lib.scope(["alpha"]);
    expect(some.refs).toEqual([{ name: "alpha", digest: a.digest }]);
    expect(some.roots).toEqual([join(realpathSync(data), "skill-library", "snapshots", a.digest)]);
    expect(code(() => lib.scope(["nope"]))).toBe("skill_not_found");
    expect(SkillLibrary.open(tmp()).scope("all")).toEqual({ roots: [], refs: [] });
    // snapshot survives a force replace
    lib.install({ kind: "path", path: skillDir("alpha", "changed") }, { actor: "a", force: true });
    expect(lib.scope(["alpha"]).refs[0]!.digest).not.toBe(a.digest);
  });

  test("source location rules and invalid skills", () => {
    const data = tmp();
    const lib = SkillLibrary.open(data);
    const inState = join(data, "agents", "x", "s");
    mkdirSync(inState, { recursive: true });
    writeFileSync(join(inState, "SKILL.md"), SKILL_MD("inner"));
    expect(code(() => lib.install({ kind: "path", path: inState }, { actor: "a" }))).toBe("skill_source_denied");
    const project = join(data, "projects", "p", "sk");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "SKILL.md"), SKILL_MD("proj-skill"));
    expect(lib.install({ kind: "path", path: project }, { actor: "a" }).name).toBe("proj-skill");
    const home = join(data, "agent-homes", "h", "sk");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "SKILL.md"), SKILL_MD("home-skill"));
    expect(lib.install({ kind: "path", path: join(home, "SKILL.md") }, { actor: "a" }).name).toBe("home-skill");
    const link = join(tmp(), "link");
    symlinkSync(skillDir("linked"), link);
    expect(code(() => lib.install({ kind: "path", path: link }, { actor: "a" }))).toBe("skill_source_denied");
    const bad = tmp();
    writeFileSync(join(bad, "SKILL.md"), "no frontmatter");
    expect(code(() => lib.install({ kind: "path", path: bad }, { actor: "a" }))).toBe("skill_invalid");
    const withLink = skillDir("haslink");
    symlinkSync("/etc/passwd", join(withLink, "evil"));
    expect(code(() => lib.install({ kind: "path", path: withLink }, { actor: "a" }))).toBe("skill_invalid");
  });

  test("archive, tgz and bare SKILL.md installs", () => {
    const lib = SkillLibrary.open(tmp());
    const dir = tmp("vox-up-");
    const zip = join(dir, "z.zip");
    writeFileSync(zip, buildZip([{ name: "zskill/SKILL.md", data: SKILL_MD("zskill") }, { name: "zskill/r.md", data: "r" }]));
    const tgz = join(dir, "t.tgz");
    writeFileSync(tgz, buildTarGz([{ name: "SKILL.md", data: SKILL_MD("tskill") }]));
    const md = join(dir, "SKILL.md");
    writeFileSync(md, SKILL_MD("mdskill"));
    expect(lib.install({ kind: "archive", file: zip }, { actor: "a" }).source).toBe(`archive:${zip}`);
    lib.install({ kind: "archive", file: tgz }, { actor: "a" });
    lib.install({ kind: "skill_md", file: md }, { actor: "a" });
    expect(lib.list().map((e) => e.name)).toEqual(["mdskill", "tskill", "zskill"]);
    expect(lib.scope("all").refs).toHaveLength(3);
    const evil = join(dir, "e.zip");
    writeFileSync(evil, buildZip([{ name: "SKILL.md", data: SKILL_MD("evil") }, { name: "../x", data: "x" }]));
    expect(code(() => lib.install({ kind: "archive", file: evil }, { actor: "a" }))).toBe("skill_archive_invalid");
    const reserved = join(dir, "r.zip");
    writeFileSync(reserved, buildZip([{ name: "SKILL.md", data: SKILL_MD("Bad_Name") }]));
    expect(code(() => lib.install({ kind: "archive", file: reserved }, { actor: "a" }))).toBe("skill_invalid");
  });

  test("archive inside the data root is denied", () => {
    const data = tmp();
    mkdirSync(join(data, "uploads"));
    const f = join(data, "uploads", "z.zip");
    writeFileSync(f, buildZip([{ name: "SKILL.md", data: SKILL_MD("zz") }]));
    expect(code(() => SkillLibrary.open(data).install({ kind: "archive", file: f }, { actor: "a" }))).toBe("skill_source_denied");
  });
});

async function cli(dataDir: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", "src/main.ts", "--data-dir", dataDir, ...args, "--json"], {
    cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: exit, stdout: stdout.trim(), stderr: stderr.trim() };
}

describe("skill-library CLI", () => {
  test("platform install, list, exists, force, remove and error codes", async () => {
    const data = tmp("vox-cli-");
    const dir = tmp("vox-cli-src-");
    const zip = join(dir, "s.zip");
    writeFileSync(zip, buildZip([{ name: "SKILL.md", data: SKILL_MD("cli-skill") }]));
    const installed = await cli(data, ["skill-library", "install", zip, "--platform"]);
    expect(installed.code).toBe(0);
    expect(JSON.parse(installed.stdout).installed.name).toBe("cli-skill");
    const list = await cli(data, ["skill-library", "list", "--platform"]);
    expect(JSON.parse(list.stdout).skill_count).toBe(1);
    const again = await cli(data, ["skill-library", "install", zip, "--platform"]);
    expect(again.code).toBe(2);
    expect(JSON.parse(again.stdout).code).toBe("skill_exists");
    expect((await cli(data, ["skill-library", "install", zip, "--platform", "--force"])).code).toBe(0);
    const bad = join(dir, "bad.zip");
    writeFileSync(bad, "junk");
    expect(JSON.parse((await cli(data, ["skill-library", "install", bad, "--platform"])).stdout).code).toBe("skill_archive_invalid");
    const missing = await cli(data, ["skill-library", "remove", "ghost", "--platform"]);
    expect([missing.code, JSON.parse(missing.stdout).code]).toEqual([2, "skill_not_found"]);
    expect((await cli(data, ["skill-library", "remove", "cli-skill", "--platform"])).code).toBe(0);
    expect(JSON.parse((await cli(data, ["skill-library", "list", "--platform"])).stdout).skill_count).toBe(0);
    const unknown = await cli(data, ["skill-library", "list", "--account", "nobody"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("unknown account");
    expect((await cli(data, ["skill-library", "list"])).code).toBe(2);
  }, 60_000);
});
