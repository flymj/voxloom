// Shared by the U2 skill tests: a local git repository standing in for github.com/org/repo, plus the library HTTP handler wired to it.
import { afterEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolvePaths } from "../../src/config/paths.ts";
import { DEFAULT_SKILL_SOURCE_HOSTS } from "../../src/config/settings.ts";
import { createAgentSkillSourceResolver, runSkillGit, type SkillGitRunner } from "../../src/skills/agent-skill-source.ts";
import { createSkillLibraryHandler, type SkillLibraryHttpOptions } from "../../src/skills/skill-library-http.ts";
import { SkillLibrary } from "../../src/skills/skill-library.ts";
import { SKILL_MD } from "./archive-builders.ts";

export const REPO_URL = "https://github.com/org/repo.git";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

export function write(repo: string, path: string, content: string): void { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); }

export function skillMd(name: string, description = `${name} skill`): string {
  return SKILL_MD(name).replace(/description:.*/u, `description: ${description}`);
}

export function fixture(extra: Pick<Partial<SkillLibraryHttpOptions>, "overview" | "agentConflict" | "now"> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-skill-u2-"))); roots.push(base);
  const data = join(base, "data"); mkdirSync(data);
  const repo = join(base, "repo");
  execFileSync("git", ["init", "--quiet", "-b", "main", repo]);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], { stdio: "pipe" }).toString();
  const commit = () => { git("add", "."); git("commit", "--quiet", "-m", "c"); };
  write(repo, "README.md", "readme");
  write(repo, "skills/devops/deploy/SKILL.md", skillMd("deploy"));
  write(repo, "skills/devops/ci/SKILL.md", skillMd("ci"));
  write(repo, "skills/writing/blog/SKILL.md", skillMd("blog"));
  commit();
  const gitRunner: SkillGitRunner = (args, options) => runSkillGit(args.map(arg => arg === REPO_URL ? repo : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg),
    { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file:https:ssh" } });
  const resolver = createAgentSkillSourceResolver(resolvePaths(data), { allowCollection: true, git: gitRunner, allowedHosts: () => DEFAULT_SKILL_SOURCE_HOSTS });
  const library = SkillLibrary.open(data);
  const handler = createSkillLibraryHandler({ kind: "worker", root: data, accountId: "alice", sourceResolver: resolver, ...extra });
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await handler(new Request(`http://console.test/api/admin/v1/skill-library${path}`, {
      method, ...(body === undefined ? {} : body instanceof FormData ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }));
    const text = await response!.text();
    return { status: response!.status, text, body: text === "" ? null : JSON.parse(text) as any };
  };
  return { base, data, repo, git, commit, library, handler, call, resolver, previewDirs: () => join(library.root, ".staging") };
}
