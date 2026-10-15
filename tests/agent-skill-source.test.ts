import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSkillSourceResolver, runSkillGit } from "../src/skills/agent-skill-source.ts";
import { resolvePaths } from "../src/config/paths.ts";
const subjectId = "11111111-1111-4111-8111-111111111111";
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-skill-source-test-")));
  const paths = resolvePaths(join(root, "data")); mkdirSync(paths.root);
  const repo = join(root, "repo"); mkdirSync(join(repo, "skills", "research"), { recursive: true });
  writeFileSync(join(repo, "skills", "research", "SKILL.md"), "---\nname: research\ndescription: research\n---\nUseful guidance.\n");
  execFileSync("git", ["init", "--quiet", repo]);
  const commit = () => { execFileSync("git", ["-C", repo, "add", "."]); execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture"]); };
  commit();
  return { root, paths, repo, commit, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("Git source exports only the selected package at an evidenced commit without checkout", async () => {
  const f = fixture(); const invocations: string[][] = [];
  try {
    const resolver = createAgentSkillSourceResolver(f.paths, { git: async (args, options) => {
      invocations.push(args);
      // Transport fixture only: real Git reads a disposable local repository.
      return await runSkillGit(args.map(arg => arg === "https://skills.example/research.git" ? f.repo : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg), {
        ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file:https:ssh" },
      });
    } });
    const result = await resolver.resolve({ subjectId, source: "https://skills.example/research.git", subdirectory: "skills/research", signal: new AbortController().signal });
    expect(readFileSync(join(result.path, "SKILL.md"), "utf8")).toContain("Useful guidance");
    expect(existsSync(join(result.path, ".git"))).toBe(false);
    expect(result.provenance.commit).toBe(execFileSync("git", ["-C", f.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
    expect(invocations.some(args => args.includes("checkout"))).toBe(false);
    expect(invocations.every(args => args.includes("core.hooksPath=/dev/null"))).toBe(true);
    await result.cleanup?.(); expect(existsSync(result.path)).toBe(false);
  } finally { f.close(); }
});

test("sources reject private state, other Agent packages, invalid transports and traversal", async () => {
  const f = fixture();
  try {
    const resolver = createAgentSkillSourceResolver(f.paths);
    const base = { subjectId, signal: new AbortController().signal };
    for (const path of [join(f.paths.root, "runtime"), join(f.paths.root, "agents", "22222222-2222-4222-8222-222222222222", "skills")]) {
      mkdirSync(path, { recursive: true });
      await expect(resolver.resolve({ ...base, source: path })).rejects.toThrow("private");
    }
    for (const source of ["file:///tmp/repo", "https://user:secret@example.test/repo", "ext::command", "http://example.test/repo"])
      await expect(resolver.resolve({ ...base, source })).rejects.toThrow();
    await expect(resolver.resolve({ ...base, source: f.repo, subdirectory: "../data" })).rejects.toThrow();
    const local = await resolver.resolve({ ...base, source: f.repo, subdirectory: "skills/research" });
    expect(local.provenance.kind).toBe("local");
    const cancelled = new AbortController(); cancelled.abort();
    await expect(resolver.resolve({ ...base, source: f.repo, signal: cancelled.signal })).rejects.toThrow();
  } finally { f.close(); }
});

test("Git source refuses symlink resources before exporting a package", async () => {
  const f = fixture();
  try {
    symlinkSync("/tmp/irrelevant", join(f.repo, "skills/research/link")); f.commit();
    const resolver = createAgentSkillSourceResolver(f.paths, { git: (args, options) => runSkillGit(
      args.map(arg => arg === "https://skills.example/research.git" ? f.repo : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg),
      { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file:https:ssh" } },
    ) });
    await expect(resolver.resolve({ subjectId, source: "https://skills.example/research.git", subdirectory: "skills/research", signal: new AbortController().signal })).rejects.toThrow("regular");
  } finally { f.close(); }
});

test("Git source stops oversized repository downloads and removes the temporary repository", async () => {
  const f = fixture(); let repository = "";
  try {
    const resolver = createAgentSkillSourceResolver(f.paths, { git: async (args, options) => {
      const index = args.indexOf("--git-dir");
      if (index >= 0) repository = args[index + 1]!;
      if (args.includes("fetch")) {
        const { truncateSync } = await import("node:fs");
        const large = join(repository, "objects", "pack", "over-budget.pack");
        writeFileSync(large, ""); truncateSync(large, 129 * 1024 * 1024);
        return Buffer.alloc(0);
      }
      return runSkillGit(args, options);
    } });
    await expect(resolver.resolve({ subjectId, source: "https://skills.example/research.git", signal: new AbortController().signal })).rejects.toThrow("download limit");
    expect(repository).not.toBe(""); expect(existsSync(repository)).toBe(false);
  } finally { f.close(); }
});

test("the Agent's own working directory is a local source; another Agent's home stays refused", async () => {
  const f = fixture();
  try {
    const resolver = createAgentSkillSourceResolver(f.paths);
    const other = "22222222-2222-4222-8222-222222222222";
    const mine = join(f.paths.agentHomesDir, subjectId, "clone", "skill"); mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "SKILL.md"), "---\nname: mine\ndescription: mine\n---\nBody\n");
    const theirs = join(f.paths.agentHomesDir, other, "skill"); mkdirSync(theirs, { recursive: true });
    const base = { subjectId, signal: new AbortController().signal };
    const result = await resolver.resolve({ ...base, source: mine });
    expect(result.provenance).toEqual({ kind: "local", source: mine });
    await expect(resolver.resolve({ ...base, source: theirs })).rejects.toThrow("private");
    await expect(resolver.resolve({ ...base, source: join(f.paths.agentHomesDir, subjectId, "clone", "..", "..", other, "skill") })).rejects.toThrow("private");
  } finally { f.close(); }
});
