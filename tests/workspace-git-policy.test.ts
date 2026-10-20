import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { DEFAULT_GIT_HOSTS, readSettings, writeSettings } from "../src/config/settings.ts";
import { agentHomePath, agentWorkspaceInstruction, agentWorkspaceRunScope, ensureAgentWorkspaces, normalizeAgentWorkspaceDirectories } from "../src/workspaces/agent-workspaces.ts";
import {
  GIT_POLICY_CONFIG_TEXT, applyGitCredentialPolicy, auditAgentRepos, ensureAgentGitConfig, gitCommandRemoteHosts, gitHostRefusal,
  gitHostViolation, gitPolicyConfigPath, gitRemoteHost, listRepoCheckouts, repositoryRulesInstruction, scopedGitCredentialPolicy,
} from "../src/workspaces/git-policy.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
function tmp(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(path);
  return path;
}

const HOSTS = ["github.com", "gitlab.com", "code.alibaba-inc.com"];

test("remote hosts are extracted from URLs and scp-style operands; local paths and file:// are never remote", () => {
  expect(gitRemoteHost("https://github.com/acme/app.git")).toBe("github.com");
  expect(gitRemoteHost("https://user:pw@GitLab.com:8443/acme/app.git")).toBe("gitlab.com");
  expect(gitRemoteHost("ssh://git@code.alibaba-inc.com:2222/team/app.git")).toBe("code.alibaba-inc.com");
  expect(gitRemoteHost("git@github.com:acme/app.git")).toBe("github.com");
  expect(gitRemoteHost("evil.example:acme/app.git")).toBe("evil.example");
  for (const local of ["file:///tmp/bare.git", "/tmp/bare.git", "./bare.git", "../bare.git", "~/bare.git", "bare.git", "origin", "main", "--force", "a:b"]) expect(gitRemoteHost(local), local).toBeNull();
});

test("the host check refuses a non-whitelisted host with the fixed text and lets local paths and file:// through", () => {
  expect(gitHostRefusal("evil.example")).toBe("仓库主机 evil.example 不在允许列表（gitHosts）");
  expect(gitHostViolation("git clone https://evil.example/acme/app.git projects/evil.example/acme/app", HOSTS)).toBe("仓库主机 evil.example 不在允许列表（gitHosts）");
  expect(gitHostViolation("git clone https://github.com/acme/app.git", HOSTS)).toBeNull();
  expect(gitHostViolation("cd x && git -C repo remote add up git@evil.example:acme/app.git", HOSTS)).toContain("evil.example");
  expect(gitHostViolation("git fetch https://evil.example/a.git", HOSTS)).toContain("evil.example");
  expect(gitHostViolation("git pull ssh://git@evil.example/a.git main", HOSTS)).toContain("evil.example");
  expect(gitHostViolation("git push https://evil.example/a.git HEAD", HOSTS)).toContain("evil.example");
  expect(gitHostViolation("git submodule add https://evil.example/a.git vendor/a", HOSTS)).toContain("evil.example");
  expect(gitHostViolation("true; git -c http.sslVerify=false clone https://evil.example/a.git", HOSTS)).toContain("evil.example");
  expect(gitHostViolation("git clone file:///tmp/bare.git copy", HOSTS)).toBeNull();
  expect(gitHostViolation("git clone /tmp/bare.git copy && git -C copy push /tmp/other.git HEAD", HOSTS)).toBeNull();
  expect(gitHostViolation("git status && git log --oneline", [])).toBeNull();
  // Only repository-network subcommands are examined; an unrelated mention of a URL is not a git effect.
  expect(gitHostViolation("curl https://evil.example/x && echo git", HOSTS)).toBeNull();
  expect(gitCommandRemoteHosts("git clone https://a.example/x.git && git fetch git@b.example:y.git")).toEqual(["a.example", "b.example"]);
  // The check uses whatever list the caller passes, so a widened list admits the host.
  expect(gitHostViolation("git clone https://evil.example/a.git", [...HOSTS, "evil.example"])).toBeNull();
});

test("gitHosts setting: default list, host normalization, max 32, duplicates and bad names rejected, 'default' restores", () => {
  const paths = resolvePaths(tmp("voxloom-git-hosts-"));
  expect(readSettings(paths).gitHosts).toEqual([...DEFAULT_GIT_HOSTS]);
  expect(writeSettings(paths, { gitHosts: [" Git.Example.com ", "github.com"] }).gitHosts).toEqual(["git.example.com", "github.com"]);
  expect(readSettings(paths).gitHosts).toEqual(["git.example.com", "github.com"]);
  expect(() => writeSettings(paths, { gitHosts: ["a.com", "a.com"] })).toThrow();
  expect(() => writeSettings(paths, { gitHosts: ["not a host"] })).toThrow();
  expect(() => writeSettings(paths, { gitHosts: Array.from({ length: 33 }, (_, i) => `h${i}.example`) })).toThrow();
  expect(writeSettings(paths, { gitHosts: Array.from({ length: 32 }, (_, i) => `h${i}.example`) }).gitHosts).toHaveLength(32);
  expect(writeSettings(paths, { gitHosts: [...DEFAULT_GIT_HOSTS] }).gitHosts).toEqual([...DEFAULT_GIT_HOSTS]);
});

test("the managed gitconfig has an empty credential helper and a failing askpass; it is written 0600 next to the Agent checkouts", () => {
  const root = tmp("voxloom-git-config-");
  const paths = resolvePaths(root);
  expect(GIT_POLICY_CONFIG_TEXT).toContain("helper =\n");
  expect(GIT_POLICY_CONFIG_TEXT).toContain("askPass = /bin/false");
  const env: NodeJS.ProcessEnv = { SSH_AUTH_SOCK: "/run/agent.sock", GIT_SSH: "/usr/bin/ssh" };
  const file = applyGitCredentialPolicy(paths, env);
  expect(file).toBe(gitPolicyConfigPath(paths));
  expect(readFileSync(file, "utf8")).toBe(GIT_POLICY_CONFIG_TEXT);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(env).toMatchObject({ GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false" });
  expect(env.GIT_SSH_COMMAND).toContain("IdentityAgent=none");
  expect(env.GIT_SSH).toBeUndefined();
  // Idempotent.
  applyGitCredentialPolicy(paths, env);
  expect(readFileSync(file, "utf8")).toBe(GIT_POLICY_CONFIG_TEXT);

  const agent = { agentId: "00000000-0000-4000-8000-0000000000aa", workspaceDirectories: normalizeAgentWorkspaceDirectories([]) };
  expect(ensureAgentGitConfig(paths, agent.agentId)).toBeNull();
  ensureAgentWorkspaces(paths, agent);
  const home = agentHomePath(paths, agent.agentId);
  expect(ensureAgentGitConfig(paths, agent.agentId)).toBe(join(home, ".gitconfig"));
  expect(readFileSync(join(home, ".gitconfig"), "utf8")).toBe(GIT_POLICY_CONFIG_TEXT);
});

// Identity: a run's shell has no credential that belongs to somebody else. The ambient helper below stands in for any
// credential the host's OS user could reach (credential helper, shared token); with the policy none of it is usable.
function git(args: string[], env: Record<string, string>, input?: string, cwd?: string) {
  return spawnSync("git", args, { env: { PATH: process.env.PATH ?? "", ...env }, input, cwd, encoding: "utf8", timeout: 20_000 });
}

test("a member without their own connection has no usable git credential, while reading a repository still works", () => {
  const root = tmp("voxloom-git-identity-");
  const paths = resolvePaths(root);
  // A host user with a credential helper that would authenticate any https request as the shared identity.
  const ambientHome = join(root, "ambient-home");
  mkdirSync(ambientHome);
  writeFileSync(join(ambientHome, ".gitconfig"), `[credential]\n\thelper = \"!f() { echo username=shared-bot; echo password=SHARED-SECRET; }; f\"\n[user]\n\tname = Ambient\n\temail = ambient@example.test\n`);
  const question = "protocol=https\nhost=github.com\n\n";
  const before = git(["credential", "fill"], { HOME: ambientHome, GIT_CONFIG_NOSYSTEM: "1" }, question);
  expect(before.stdout).toContain("SHARED-SECRET");

  const env: NodeJS.ProcessEnv = {};
  applyGitCredentialPolicy(paths, env);
  const runEnv = { HOME: ambientHome, ...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")) };
  const after = git(["credential", "fill"], runEnv, question);
  expect(after.status).not.toBe(0);
  expect(after.stdout).not.toContain("SHARED-SECRET");
  expect(after.stderr).not.toContain("SHARED-SECRET");

  // Reads work: a local bare repository on disk (file:// is always allowed) can be cloned and read under the policy.
  const bare = join(root, "origin.git");
  expect(git(["init", "--bare", "-b", "main", bare], runEnv).status).toBe(0);
  const seed = join(root, "seed");
  expect(git(["clone", `file://${bare}`, seed], runEnv).status).toBe(0);
  writeFileSync(join(seed, "README.md"), "hello\n");
  expect(git(["add", "."], runEnv, undefined, seed).status).toBe(0);
  expect(git(["commit", "-m", "init"], runEnv, undefined, seed).status).toBe(0);
  expect(git(["push", "origin", "HEAD:main"], runEnv, undefined, seed).status).toBe(0);
  const checkout = join(paths.agentHomesDir, "agent-1", "projects", "github.com", "acme", "app");
  mkdirSync(join(checkout, ".."), { recursive: true });
  expect(git(["clone", `file://${bare}`, checkout], runEnv).status).toBe(0);
  expect(readFileSync(join(checkout, "README.md"), "utf8")).toBe("hello\n");
  // The committer is the managed identity, not the host user's.
  expect(git(["log", "-1", "--format=%an"], runEnv, undefined, seed).stdout.trim()).toBe("VoxLoom Agent");
});

function checkoutWithRemote(projects: string, relative: string, remote: string): string {
  const path = join(projects, relative);
  mkdirSync(path, { recursive: true });
  expect(git(["init", "-b", "main", path], { GIT_CONFIG_GLOBAL: "/dev/null" }).status).toBe(0);
  expect(git(["remote", "add", "origin", remote], { GIT_CONFIG_GLOBAL: "/dev/null" }, undefined, path).status).toBe(0);
  return path;
}

test("run-settle audit lists remotes of checkouts and warns for a non-whitelisted host; credentials in URLs are dropped", () => {
  const root = tmp("voxloom-git-audit-");
  const projects = join(root, "projects");
  checkoutWithRemote(projects, "github.com/acme/app", "https://token:s3cret@github.com/acme/app.git");
  checkoutWithRemote(projects, "evil.example/team/tool", "git@evil.example:team/tool.git");
  checkoutWithRemote(projects, "local/x/y", "/tmp/some-bare.git");
  expect(listRepoCheckouts(projects).map((item) => item.relative)).toEqual(["evil.example/team/tool", "github.com/acme/app", "local/x/y"]);
  const audit = auditAgentRepos(projects, HOSTS);
  expect(audit.repos.map((item) => item.repo)).toEqual(["evil.example/team/tool", "github.com/acme/app", "local/x/y"]);
  expect(JSON.stringify(audit)).not.toContain("s3cret");
  expect(audit.repos.find((item) => item.repo === "github.com/acme/app")!.remotes).toContain("origin https://github.com/acme/app.git");
  expect(audit.violations).toEqual([{ repo: "evil.example/team/tool", host: "evil.example", message: "仓库主机 evil.example 不在允许列表（gitHosts）" }]);
  expect(auditAgentRepos(join(root, "none"), HOSTS)).toEqual({ repos: [], violations: [] });
});

test("the clone rules appear in the workspace instruction only when a directory is writable, in at most 8 lines", () => {
  const root = tmp("voxloom-git-instruction-");
  const paths = resolvePaths(root);
  const agent = { agentId: "00000000-0000-4000-8000-0000000000bb", workspaceDirectories: normalizeAgentWorkspaceDirectories([]) };
  ensureAgentWorkspaces(paths, agent);
  const allow = { allowed: true, sandbox: "active" as const, override: false, shellSecretsSealed: true, reason: "沙箱已启用：工作目录可写" };
  const deny = { ...allow, allowed: false, sandbox: "off" as const, reason: "未启用沙箱" };
  const writable = agentWorkspaceInstruction(agentWorkspaceRunScope(paths, agent, allow), { gitHosts: HOSTS, taskId: "inbox-42" });
  const rules = repositoryRulesInstruction({ gitHosts: HOSTS, taskId: "inbox-42" });
  expect(writable).toContain(rules);
  expect(rules.split("\n").length).toBeLessThanOrEqual(8);
  expect(rules).toContain("projects/<主机>/<组织>/<仓库>");
  expect(rules).toContain("voxloom/inbox-42");
  expect(rules).toContain("github.com、gitlab.com、code.alibaba-inc.com");
  expect(rules).toContain("acode");
  expect(rules).toContain("gh");
  expect(rules).toContain("--force");
  expect(rules).toContain("保持干净");
  expect(rules).toContain("没有任何 git 凭据");
  expect(repositoryRulesInstruction()).toContain("voxloom/<任务 id>");
  const readOnly = agentWorkspaceInstruction(agentWorkspaceRunScope(paths, agent, deny), { gitHosts: HOSTS, taskId: "inbox-42" });
  expect(readOnly).not.toContain("仓库规则");
  expect(readOnly).not.toContain("voxloom/");
  expect(existsSync(agentHomePath(paths, agent.agentId))).toBe(true);
  chmodSync(root, 0o700);
});

test("the scoped policy restores the previous environment on release", () => {
  const paths = resolvePaths(tmp("voxloom-git-scope-"));
  const env: NodeJS.ProcessEnv = { GIT_ASKPASS: "/usr/bin/ask", GIT_SSH: "/usr/bin/ssh" };
  const scoped = scopedGitCredentialPolicy(paths, env);
  expect(env.GIT_ASKPASS).toBe("/bin/false");
  expect(env.GIT_CONFIG_GLOBAL).toBe(scoped.path);
  scoped.release();
  expect(env).toEqual({ GIT_ASKPASS: "/usr/bin/ask", GIT_SSH: "/usr/bin/ssh" });
  scoped.release();
  expect(env).toEqual({ GIT_ASKPASS: "/usr/bin/ask", GIT_SSH: "/usr/bin/ssh" });
});
