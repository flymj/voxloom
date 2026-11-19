// resolveSkillLink wired into the Skill library import: local git fixture (no network), injected fetch for archives and raw files.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_SKILL_SOURCE_HOSTS } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { createAgentSkillSourceResolver, runSkillGit, type SkillArchiveFetch, type SkillGitRunner } from "../src/skills/agent-skill-source.ts";
import { importLibraryLink } from "../src/skills/skill-library-import.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { buildTarGz, buildZip, SKILL_MD } from "./helpers/archive-builders.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const REPO_URL = "https://github.com/org/repo.git";
const signal = () => new AbortController().signal;

function write(repo: string, path: string, content: string) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); }
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-skill-link-import-"))); roots.push(base);
  const data = join(base, "data"); mkdirSync(data);
  const repo = join(base, "repo");
  execFileSync("git", ["init", "--quiet", "-b", "main", repo]);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], { stdio: "pipe" });
  const commit = () => { git("add", "."); git("commit", "--quiet", "-m", "c"); };
  write(repo, "README.md", "readme");
  write(repo, "skills/devops/deploy/SKILL.md", SKILL_MD("deploy"));
  write(repo, "skills/devops/deploy/references/nested/SKILL.md", SKILL_MD("inner-must-not-import"));
  write(repo, "skills/devops/ci/SKILL.md", SKILL_MD("ci"));
  write(repo, "skills/writing/blog/SKILL.md", SKILL_MD("blog"));
  write(repo, "solo/SKILL.md", SKILL_MD("solo"));
  commit(); git("tag", "v1");
  git("checkout", "--quiet", "-b", "release/1.2");
  write(repo, "skills/devops/release-only/SKILL.md", SKILL_MD("release-only")); commit();
  git("checkout", "--quiet", "main");
  // Real git against the local repository; only the transport URL and file-protocol policy are rewritten.
  const gitRunner: SkillGitRunner = (args, options) => runSkillGit(args.map(arg => arg === REPO_URL ? repo : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg),
    { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file:https:ssh" } });
  const library = SkillLibrary.open(data);
  const resolverFor = (extra: Parameters<typeof createAgentSkillSourceResolver>[1] = {}) => createAgentSkillSourceResolver(resolvePaths(data), { allowCollection: true, git: gitRunner, allowedHosts: () => DEFAULT_SKILL_SOURCE_HOSTS, ...extra });
  const run = (source: string, extra: Parameters<typeof createAgentSkillSourceResolver>[1] = {}, args: Record<string, unknown> = {}) =>
    importLibraryLink(library, resolverFor(extra), { source, ...args }, { actor: "fixture", signal: signal() });
  const names = () => library.list().map(entry => entry.name).sort();
  return { base, data, repo, library, gitRunner, resolverFor, run, names };
}
const rejected = async (promise: Promise<unknown>): Promise<string> => { try { await promise; } catch (error) { return (error as { code?: string }).code ?? String(error); } return "none"; };
const respond = (body: Uint8Array | string, init: ResponseInit = {}) => new Response(body, init);

describe("git links", () => {
  test("a tree link to a parent directory imports every skill beneath it, nested two levels, and stops at a SKILL.md", async () => {
    const f = fixture();
    const result = await f.run("https://github.com/org/repo/tree/main/skills");
    expect(result.failures).toEqual([]);
    expect(f.names()).toEqual(["blog", "ci", "deploy"]);
    expect(result.entries[0]!.source).toMatch(/^git:https:\/\/github\.com\/org\/repo\.git@[0-9a-f]{40}$/u);
  });
  test("a tree link one level down imports only that category", async () => {
    const f = fixture(); await f.run("https://github.com/org/repo/tree/main/skills/devops");
    expect(f.names()).toEqual(["ci", "deploy"]);
  });
  test("a tree link to one skill directory", async () => {
    const f = fixture(); await f.run("https://github.com/org/repo/tree/main/skills/devops/deploy");
    expect(f.names()).toEqual(["deploy"]);
  });
  test("a branch containing a slash resolves by longest ref prefix", async () => {
    const f = fixture(); await f.run("https://github.com/org/repo/tree/release/1.2/skills/devops");
    expect(f.names()).toEqual(["ci", "deploy", "release-only"]);
  });
  test("tags resolve like branches", async () => {
    const f = fixture(); await f.run("https://github.com/org/repo/tree/v1/skills/writing");
    expect(f.names()).toEqual(["blog"]);
  });
  test("a repository root link imports the whole collection", async () => {
    const f = fixture(); await f.run("https://github.com/org/repo");
    expect(f.names()).toEqual(["blog", "ci", "deploy", "solo"]);
  });
  test("a blob link to SKILL.md imports its directory", async () => {
    const f = fixture(); await f.run("https://github.com/org/repo/blob/main/skills/devops/ci/SKILL.md");
    expect(f.names()).toEqual(["ci"]);
  });
  test("a blob link to another file is skill_link_not_skill_md", async () => {
    const f = fixture();
    expect(await rejected(f.run("https://github.com/org/repo/blob/main/README.md"))).toBe("skill_link_not_skill_md");
    expect(f.names()).toEqual([]);
  });
  test("an unknown branch is skill_ref_not_found", async () => {
    const f = fixture();
    expect(await rejected(f.run("https://github.com/org/repo/tree/nope/skills"))).toBe("skill_ref_not_found");
  });
  test("a raw SKILL.md link imports the directory from git", async () => {
    const f = fixture(); const result = await f.run("https://raw.githubusercontent.com/org/repo/main/skills/devops/deploy/SKILL.md");
    expect(f.names()).toEqual(["deploy"]);
    expect(result.entries[0]!.source).toStartWith("git:https://github.com/org/repo.git@");
  });
  test("a raw link falls back to the single file when refs cannot be listed", async () => {
    const f = fixture(); const bytes = SKILL_MD("deploy"); const urls: string[] = [];
    const failing: SkillGitRunner = async () => { throw new Error("private repository"); };
    const fetchImpl: SkillArchiveFetch = async url => { urls.push(url); return respond(bytes); };
    const result = await f.run("https://raw.githubusercontent.com/org/repo/main/skills/devops/deploy/SKILL.md", { git: failing, fetch: fetchImpl });
    expect(urls).toEqual(["https://raw.githubusercontent.com/org/repo/main/skills/devops/deploy/SKILL.md"]);
    expect(f.names()).toEqual(["deploy"]);
    expect(result.entries[0]!.source).toMatch(/^raw:https:\/\/raw\.githubusercontent\.com\/.+#sha256=[0-9a-f]{64}$/u);
  });
  test("a raw link falls back to the single file when the clone fails after refs were listed", async () => {
    const f = fixture();
    const runner: SkillGitRunner = async (args, options) => { if (args.includes("fetch")) throw new Error("clone failed"); return f.gitRunner(args, options); };
    await f.run("https://raw.githubusercontent.com/org/repo/main/skills/devops/deploy/SKILL.md", { git: runner, fetch: async () => respond(SKILL_MD("deploy")) });
    expect(f.names()).toEqual(["deploy"]);
  });
  test("an unreachable repository is skill_source_unreachable for tree links and the real resolver", async () => {
    const f = fixture(); const failing: SkillGitRunner = async () => { throw new Error("down"); };
    expect(await rejected(f.run("https://github.com/org/repo/tree/main/skills", { git: failing }))).toBe("skill_source_unreachable");
    expect(await rejected(f.run("https://github.com/org/repo", { git: failing }))).toBe("skill_source_unreachable");
  });
  test("the host whitelist is enforced before any git or network access", async () => {
    const f = fixture(); let calls = 0; const counting: SkillGitRunner = async () => { calls += 1; throw new Error("unexpected"); };
    expect(await rejected(f.run("https://evil.example/org/repo", { git: counting }))).toBe("skill_source_denied");
    expect(await rejected(f.run("https://github.com/org/repo", { git: counting, allowedHosts: () => ["gitlab.com"] }))).toBe("skill_source_denied");
    expect(calls).toBe(0);
  });
  test("the resolver used by host_skills.install accepts the same link forms and denies the same hosts", async () => {
    const f = fixture(); const resolver = f.resolverFor({ allowedHosts: () => ["github.com"] });
    const subjectId = "11111111-1111-4111-8111-111111111111";
    const resolved = await resolver.resolve({ subjectId, source: "https://github.com/org/repo/blob/release/1.2/skills/devops/release-only/SKILL.md", signal: signal() });
    expect(resolved.provenance).toMatchObject({ kind: "git", source: REPO_URL, ref: "release/1.2" });
    await resolved.cleanup?.();
    await expect(resolver.resolve({ subjectId, source: "https://evil.example/o/r", signal: signal() })).rejects.toThrow("skill_source_denied");
    await expect(resolver.resolve({ subjectId, source: "https://github.com/org/repo/blob/main/README.md", signal: signal() })).rejects.toThrow("skill_link_not_skill_md");
  });
});

describe("archives", () => {
  const nested = [
    { name: "repo-main/skills/devops/deploy/SKILL.md", data: SKILL_MD("deploy") },
    { name: "repo-main/skills/devops/deploy/references/x/SKILL.md", data: SKILL_MD("inner") },
    { name: "repo-main/skills/writing/blog/SKILL.md", data: SKILL_MD("blog") },
    { name: "repo-main/README.md", data: "r" },
    { name: "__MACOSX/repo-main/skills/devops/deploy/SKILL.md", data: "junk" },
  ];
  test("a zip with a nested collection imports every skill", async () => {
    const f = fixture(); const zip = buildZip(nested);
    await f.run("https://github.com/org/repo/archive/main.zip", { fetch: async () => respond(zip) });
    expect(f.names()).toEqual(["blog", "deploy"]);
  });
  test("a tgz with a nested collection imports every skill and records the digest", async () => {
    const f = fixture(); const tgz = buildTarGz(nested.slice(0, 4));
    const result = await f.run("https://gitlab.com/g/r/-/archive/main/r-main.tar.gz", { fetch: async () => respond(tgz) });
    expect(f.names()).toEqual(["blog", "deploy"]);
    expect(result.entries[0]!.source).toMatch(/^archive:https:\/\/gitlab\.com\/.+#sha256=[0-9a-f]{64}$/u);
  });
  test("an archive link to a parent subdirectory imports only that subtree", async () => {
    const f = fixture(); await f.run("https://github.com/org/repo/archive/main.zip", { fetch: async () => respond(buildZip(nested)) }, { subdirectory: "skills/writing" });
    expect(f.names()).toEqual(["blog"]);
  });
  test("more than 64 skills are refused with guidance to import a subdirectory", async () => {
    const f = fixture(); const many = Array.from({ length: 65 }, (_, i) => ({ name: `p/s${i}/SKILL.md`, data: SKILL_MD(`skill-${i}`) }));
    const code = await rejected(f.run("https://github.com/org/repo/archive/main.zip", { fetch: async () => respond(buildZip(many)) }));
    expect(["skill_invalid", "skill_archive_invalid"]).toContain(code);
    expect(f.names()).toEqual([]);
  });
  test("codeload extensionless archives are sniffed by content", async () => {
    const f = fixture();
    await f.run("https://codeload.github.com/org/repo/tar.gz/refs/heads/main", { fetch: async () => respond(buildTarGz(nested.slice(0, 4))) });
    expect(f.names()).toEqual(["blog", "deploy"]);
  });
});

describe("redirects", () => {
  const zip = () => buildZip([{ name: "SKILL.md", data: SKILL_MD("one") }]);
  test("github.com to codeload.github.com is allowed", async () => {
    const f = fixture(); const seen: string[] = [];
    await f.run("https://github.com/org/repo/archive/main.zip", { fetch: async url => { seen.push(url); return url.startsWith("https://github.com/") ? new Response(null, { status: 302, headers: { location: "https://codeload.github.com/org/repo/zip/refs/heads/main" } }) : respond(zip()); } });
    expect(seen).toEqual(["https://github.com/org/repo/archive/main.zip", "https://codeload.github.com/org/repo/zip/refs/heads/main"]);
    expect(f.names()).toEqual(["one"]);
  });
  test("every other cross-host redirect is skill_source_denied", async () => {
    for (const [start, target] of [
      ["https://github.com/org/repo/archive/main.zip", "https://objects.githubusercontent.com/x.zip"],
      ["https://github.com/org/repo/archive/main.zip", "https://evil.example/x.zip"],
      ["https://gitlab.com/g/r/-/archive/main/r.zip", "https://github.com/x.zip"],
      ["https://codeload.github.com/o/r/zip/main", "https://github.com/x.zip"],
      ["https://github.com/org/repo/archive/main.zip", "http://codeload.github.com/x.zip"],
    ] as const) {
      const f = fixture();
      expect(await rejected(f.run(start, { fetch: async () => new Response(null, { status: 302, headers: { location: target } }) }))).toBe("skill_source_denied");
    }
  });
  test("a redirect to a host the operator removed is denied even for the codeload pair", async () => {
    const f = fixture();
    expect(await rejected(f.run("https://github.com/org/repo/archive/main.zip", { allowedHosts: () => ["gitlab.com"], fetch: async () => respond(zip()) }))).toBe("skill_source_denied");
  });
});

describe("single SKILL.md files", () => {
  const hosts = () => ["github.com", "skills.corp.example"];
  test("imports one file as a one-file package and records sha256", async () => {
    const f = fixture(); const md = SKILL_MD("solo-file");
    const result = await f.run("https://skills.corp.example/a/SKILL.md", { allowedHosts: hosts, fetch: async () => respond(md) });
    expect(f.names()).toEqual(["solo-file"]);
    expect(result.entries[0]!.source).toMatch(/^raw:https:\/\/skills\.corp\.example\/a\/SKILL\.md#sha256=[0-9a-f]{64}$/u);
  });
  test("invalid frontmatter is reported per skill", async () => {
    const f = fixture();
    const result = await f.run("https://skills.corp.example/a/SKILL.md", { allowedHosts: hosts, fetch: async () => respond("---\ndescription: x\n---\nbody") });
    expect(result.entries).toEqual([]); expect(result.failures[0]!.message).toContain("name");
  });
  test("files above 64 MiB are refused", async () => {
    const f = fixture();
    expect(await rejected(f.run("https://skills.corp.example/a/SKILL.md", { allowedHosts: hosts, fetch: async () => respond(SKILL_MD("big") + "x".repeat(64 * 1024 * 1024)) }))).not.toBe("none");
    expect(f.names()).toEqual([]);
  });
  test("a cross-host redirect is denied, including github to codeload", async () => {
    const f = fixture();
    expect(await rejected(f.run("https://skills.corp.example/a/SKILL.md", { allowedHosts: hosts, fetch: async () => new Response(null, { status: 302, headers: { location: "https://github.com/x/SKILL.md" } }) }))).toBe("skill_source_denied");
    expect(await rejected(f.run("https://raw.githubusercontent.com/o/r/main/SKILL.md", { git: async () => { throw new Error("x"); }, fetch: async () => new Response(null, { status: 302, headers: { location: "https://codeload.github.com/x" } }) }))).toBe("skill_source_denied");
  });
});
