/**
 * R12 git policy: repositories are something an Agent does inside its working directory, not configuration.
 *
 * What is enforced, and where:
 *  - credentials: `applyGitCredentialPolicy` points the process at a managed global gitconfig (empty credential helper,
 *    `core.askPass=/bin/false`, no system config, no prompts, no ssh agent/keys) before the embedded Runtime starts. The
 *    Runtime spawns its shell children from `process.env`, so the variables reach `run_command` and the Runtime's own git.
 *    The same file is also written to `<agent home>/.gitconfig`.
 *  - hosts: the embedded Runtime offers the host no pre-effect hook that exposes command text (its hook engine is only
 *    loaded for runs without a repository scope, and reads the process user's ~/.flyclaw), so a refusal at the moment of
 *    the effect is not possible. `gitHostViolation` is the check that would run there; it is used as a post-hoc audit at
 *    run settle (`auditAgentRepos` -> trace step `workspace.repos`) together with the instruction text.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import type { VoxLoomPaths } from "../config/paths.ts";
import { agentHomePath } from "./agent-workspaces.ts";

export const GIT_POLICY_CONFIG_TEXT = [
  "# Managed by VoxLoom. Runs have no ambient git credentials: push and open MRs/PRs through the requester's own plugin CLI.",
  "[credential]",
  "\thelper =",
  "[core]",
  "\taskPass = /bin/false",
  "[user]",
  "\tname = VoxLoom Agent",
  "\temail = agent@voxloom.invalid",
  "[protocol \"ext\"]",
  "\tallow = never",
  "",
].join("\n");

/** ssh without agent, default keys, passwords or prompts: the shell cannot authenticate as the host's OS user. */
export const GIT_POLICY_SSH_COMMAND =
  "ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -o IdentityFile=/dev/null -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o GSSAPIAuthentication=no -o BatchMode=yes";

export function gitPolicyConfigPath(paths: VoxLoomPaths): string {
  return join(paths.root, "git", "gitconfig");
}

function writeIfChanged(path: string, text: string, mode: number): void {
  try {
    if (readFileSync(path, "utf8") === text) return;
  } catch { /* absent: write below */ }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, text, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
}

/** `<agent home>/.gitconfig`: the same policy, next to the checkouts. Never throws. */
export function ensureAgentGitConfig(paths: VoxLoomPaths, agentId: string): string | null {
  try {
    const home = agentHomePath(paths, agentId);
    if (!existsSync(home)) return null;
    const path = join(home, ".gitconfig");
    writeIfChanged(path, GIT_POLICY_CONFIG_TEXT, 0o600);
    return path;
  } catch { return null; }
}

/**
 * Process-wide: the Runtime's shell children inherit `process.env`, and one process serves every Agent, so the variable
 * names the shared managed file (identical in content to each Agent home's `.gitconfig`).
 */
export function applyGitCredentialPolicy(paths: VoxLoomPaths, env: NodeJS.ProcessEnv = process.env): string {
  const path = gitPolicyConfigPath(paths);
  writeIfChanged(path, GIT_POLICY_CONFIG_TEXT, 0o600);
  env.GIT_CONFIG_GLOBAL = path;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "/bin/false";
  env.SSH_ASKPASS = "/bin/false";
  env.SSH_ASKPASS_REQUIRE = "never";
  env.GIT_SSH_COMMAND = GIT_POLICY_SSH_COMMAND;
  delete env.GIT_SSH;
  return path;
}

const POLICY_ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "GIT_SSH_COMMAND", "GIT_SSH"] as const;

/**
 * `applyGitCredentialPolicy` for the lifetime of one Runtime host: `release()` puts the previous values back, so a host
 * that is closed (tests, restarts inside one process) leaves the process environment as it found it.
 */
export function scopedGitCredentialPolicy(paths: VoxLoomPaths, env: NodeJS.ProcessEnv = process.env): { path: string; release(): void } {
  const previous = POLICY_ENV_KEYS.map((key) => [key, env[key]] as const);
  const path = applyGitCredentialPolicy(paths, env);
  let released = false;
  return {
    path,
    release() {
      if (released) return;
      released = true;
      for (const [key, value] of previous) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Host extraction

/** Host of a git remote operand; null for local paths and `file://` (always allowed) and for anything that is not a remote. */
export function gitRemoteHost(operand: string): string | null {
  const value = operand.trim().replace(/^['"]|['"]$/gu, "");
  if (value === "" || value.startsWith("-") || value.startsWith("/") || value.startsWith(".") || value.startsWith("~")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(value);
  if (scheme !== null) {
    if (scheme[1]!.toLowerCase() === "file") return null;
    const rest = value.slice(scheme[0].length);
    const authority = rest.split(/[/?#]/u, 1)[0] ?? "";
    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    const host = hostPort.startsWith("[") ? hostPort.slice(0, hostPort.indexOf("]") + 1) : hostPort.split(":", 1)[0]!;
    return host === "" ? null : host.toLowerCase();
  }
  // scp-like: [user@]host:path (a bare "host:path" must look like a hostname to avoid local "a:b" names).
  const scp = /^(?:[^@/\s:]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):(?!\/\/)/u.exec(value);
  if (scp !== null) {
    const hasUser = value.includes("@");
    if (hasUser || scp[1]!.includes(".")) return scp[1]!.toLowerCase();
  }
  return null;
}

function tokens(segment: string): string[] {
  const out: string[] = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/gu;
  for (let match = pattern.exec(segment); match !== null; match = pattern.exec(segment)) out.push(match[1] ?? match[2] ?? match[3] ?? "");
  return out;
}

const NETWORK_SUBCOMMANDS = new Set(["clone", "fetch", "pull", "push", "submodule"]);

/** Hosts named by URL operands of `git clone|fetch|pull|push|remote add|remote set-url|submodule` in a shell command line. */
export function gitCommandRemoteHosts(command: string): string[] {
  const hosts: string[] = [];
  for (const segment of command.split(/&&|\|\||[;|\n]|\$\(|`|\(|\)/u)) {
    const words = tokens(segment);
    for (let start = 0; start < words.length; start++) {
      const name = words[start]!;
      if (name !== "git" && !name.endsWith("/git")) continue;
      let index = start + 1;
      while (index < words.length && words[index]!.startsWith("-")) {
        // Options taking a separate value before the subcommand.
        index += words[index] === "-C" || words[index] === "-c" || words[index] === "--git-dir" || words[index] === "--work-tree" ? 2 : 1;
      }
      const sub = words[index];
      if (sub === undefined) break;
      const remoteWrite = sub === "remote" && (words[index + 1] === "add" || words[index + 1] === "set-url");
      if (!NETWORK_SUBCOMMANDS.has(sub) && !remoteWrite) continue;
      for (const operand of words.slice(index + 1)) {
        const host = gitRemoteHost(operand);
        if (host !== null) hosts.push(host);
      }
      break;
    }
  }
  return [...new Set(hosts)];
}

export function gitHostRefusal(host: string): string {
  return `仓库主机 ${host} 不在允许列表（gitHosts）`;
}

/** The refusal text for the first non-whitelisted host in a shell command, or null when the command is fine. */
export function gitHostViolation(command: string, allowedHosts: readonly string[]): string | null {
  const allowed = new Set(allowedHosts.map((host) => host.toLowerCase()));
  for (const host of gitCommandRemoteHosts(command)) if (!allowed.has(host)) return gitHostRefusal(host);
  return null;
}

// ---------------------------------------------------------------------------
// Checkouts under <agent home>/projects

const MAX_CHECKOUTS = 200;
const MAX_DEPTH = 4;

export interface RepoCheckout {
  /** Absolute checkout directory (contains `.git`). */
  path: string;
  /** Path relative to the Agent home's `projects/`, e.g. `github.com/acme/app`. */
  relative: string;
}

export function agentProjectsDir(paths: VoxLoomPaths, agentId: string): string {
  return join(agentHomePath(paths, agentId), "projects");
}

/** Checkouts (directories holding `.git`) below a `projects/` directory; symlinks are never followed. */
export function listRepoCheckouts(projectsDir: string): RepoCheckout[] {
  const found: RepoCheckout[] = [];
  const walk = (dir: string, depth: number): void => {
    if (found.length >= MAX_CHECKOUTS || depth > MAX_DEPTH) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    if (depth > 0 && entries.includes(".git")) {
      found.push({ path: dir, relative: relative(projectsDir, dir) });
      return;
    }
    for (const name of entries.sort()) {
      if (name === ".git") continue;
      const child = join(dir, name);
      try { if (!lstatSync(child).isDirectory()) continue; } catch { continue; }
      walk(child, depth + 1);
    }
  };
  try { if (lstatSync(projectsDir).isDirectory()) walk(projectsDir, 0); } catch { /* no projects directory */ }
  return found;
}

function gitEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

/** Runs a read-only git command in a checkout with a bare environment; null on any failure. */
export function gitRead(cwd: string, args: readonly string[], timeoutMs = 5_000): string | null {
  try {
    const result = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env: gitEnv(), encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    return result.status === 0 && typeof result.stdout === "string" ? result.stdout : null;
  } catch { return null; }
}

function stripCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/iu, "$1");
}

export interface AuditedRepo { repo: string; remotes: string[] }
export interface RepoViolation { repo: string; host: string; message: string }
export interface RepoAudit { repos: AuditedRepo[]; violations: RepoViolation[] }

/** Post-hoc: the remotes of every checkout under the Agent home's `projects/`, with non-whitelisted hosts flagged. */
export function auditAgentRepos(projectsDir: string, allowedHosts: readonly string[]): RepoAudit {
  const allowed = new Set(allowedHosts.map((host) => host.toLowerCase()));
  const repos: AuditedRepo[] = [];
  const violations: RepoViolation[] = [];
  for (const checkout of listRepoCheckouts(projectsDir)) {
    const output = gitRead(checkout.path, ["remote", "-v"]);
    const remotes = [...new Set((output ?? "").split("\n").map((line) => line.trim()).filter(Boolean)
      .map((line) => {
        const [name, url] = line.split(/\s+/u);
        return name === undefined || url === undefined ? "" : `${name} ${stripCredentials(url)}`;
      }).filter(Boolean))];
    repos.push({ repo: checkout.relative, remotes });
    for (const remote of remotes) {
      const host = gitRemoteHost(remote.split(" ")[1] ?? "");
      if (host !== null && !allowed.has(host)) violations.push({ repo: checkout.relative, host, message: gitHostRefusal(host) });
    }
  }
  return { repos, violations };
}

// ---------------------------------------------------------------------------
// Instruction text (<= 8 lines)

export interface RepoRulesOptions {
  gitHosts?: readonly string[];
  taskId?: string;
}

export function repositoryRulesInstruction(options: RepoRulesOptions = {}): string {
  const hosts = options.gitHosts === undefined || options.gitHosts.length === 0 ? null : options.gitHosts.join("、");
  return [
    "仓库规则（在可写的工作目录里使用 git）：",
    "- 仓库检出放在默认工作目录的 projects/<主机>/<组织>/<仓库>（例如 projects/github.com/acme/app）；已有检出就直接复用来阅读，不要重复克隆。",
    `- 只能访问${hosts === null ? "管理员允许的" : `这些主机：${hosts}；其他`}主机的仓库；shell 里没有任何 git 凭据，需要凭据的操作会失败，不要寻找或索要凭据。`,
    `- 需要改动时先切到分支 voxloom/${options.taskId ?? "<任务 id>"} 再提交，不要在默认分支上改。`,
    "- 推送以及创建 MR/PR 只通过发起人本人的插件命令行：code.alibaba-inc.com 用 acode，GitHub 用 gh；没有可用连接时如实告诉用户，不要改用其他方式。",
    "- 永远不要使用 --force（包括 --force-with-lease）。",
    "- 完成后让检出保持干净：没有未提交的改动，也没有遗留的临时文件。",
  ].join("\n");
}
