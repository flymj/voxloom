import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { assertAccountResourcePath } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { idSchema } from "../domain.ts";
import { agentHomePath } from "../workspaces/agent-workspaces.ts";
import type { AgentSkillSourceResolver, ResolvedAgentSkillSource } from "./agent-skill-manager.ts";
import { extractSkillArchive } from "./skill-archive.ts";
import { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } from "./agent-skill-store.ts";
import { SkillLibraryError, type SkillLibraryErrorCode } from "./skill-library.ts";
import { resolveSkillLink, SkillLinkError, skillRedirectAllowed, type SkillLinkResult } from "./skill-link.ts";

/** A refusal with a stable code; the code is also the message prefix so it survives plain `Error` transport. */
export class SkillSourceError extends SkillLibraryError {
  constructor(code: SkillLibraryErrorCode, message: string) { super(code, `${code}: ${message}`); this.name = "SkillSourceError"; }
}
const ARCHIVE_MAX_BYTES = MAX_TOTAL_BYTES;
const ARCHIVE_TIMEOUT_MS = 75_000;
const ARCHIVE_MAX_REDIRECTS = 3;
const SKILL_MD_MAX_BYTES = MAX_FILE_BYTES;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const archiveExtension = (pathname: string): ".zip" | ".tar.gz" | ".tgz" | null => {
  const lower = pathname.toLowerCase();
  return lower.endsWith(".zip") ? ".zip" : lower.endsWith(".tar.gz") ? ".tar.gz" : lower.endsWith(".tgz") ? ".tgz" : null;
};
/** The Agent's own working directory, resolved (it may not exist yet). */
export function ownAgentHome(paths: VoxLoomPaths, agentId: string): string {
  const home = agentHomePath(paths, agentId);
  try { return realpathSync(home); } catch { return home; }
}

export interface SkillGitOptions { signal: AbortSignal; env: NodeJS.ProcessEnv; maxBytes?: number }
export type SkillGitRunner = (args: string[], options: SkillGitOptions) => Promise<Buffer>;

/** No shell; each child owns a process group so cancellation also reaps transport children. */
export const runSkillGit: SkillGitRunner = (args, options) => {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { env: options.env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = []; let bytes = 0; let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already exited */ }
    };
    const abort = () => stop(options.signal.reason instanceof Error ? options.signal.reason : new Error("Skill Git download cancelled or timed out"));
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
    child.stdout.on("data", (value: Buffer) => {
      bytes += value.length;
      if (bytes > (options.maxBytes ?? 2 * 1024 * 1024)) stop(new Error("Skill Git output exceeds package limits"));
      else chunks.push(value);
    });
    child.stderr.on("data", (value: Buffer) => {
      bytes += value.length;
      if (bytes > (options.maxBytes ?? 2 * 1024 * 1024)) stop(new Error("Skill Git output exceeds package limits"));
    });
    child.once("error", error => { failure = error; });
    child.once("close", code => {
      options.signal.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`Skill Git command failed (${code ?? "signal"}); check repository access and ref`));
      else resolve(Buffer.concat(chunks));
    });
  });
};

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}
function subdirectory(value = ""): string {
  if (value === "" || value === ".") return "";
  if (isAbsolute(value) || /[\\\u0000-\u001f\u007f]/u.test(value) || value.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid Skill subdirectory");
  return value;
}
function gitSource(value: string): boolean {
  if (/[\u0000-\u0020\u007f]/u.test(value)) throw new Error("Invalid Skill source");
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9_./~-]+$/u.test(value)) return true;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Skill source must be an absolute local path or HTTPS/SSH Git repository"); }
  if (!["https:", "ssh:"].includes(url.protocol) || !url.hostname || url.search || url.hash || url.password ||
    (url.protocol === "https:" && url.username)) throw new Error("Skill Git source must use HTTPS or SSH without inline credentials");
  return true;
}
function gitEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:ssh", GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oStrictHostKeyChecking=yes" };
}
const GIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never", "-c", "fetch.recurseSubmodules=false", "-c", "http.followRedirects=false"];

function checkDownloadBudget(repository: string): void {
  let entries = 0; let bytes = 0;
  const walk = (directory: string, depth: number) => {
    if (depth > 32) throw new Error("Skill Git download limit exceeded");
    let names: string[];
    try { names = readdirSync(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const name of names) {
      if (++entries > 16_384) throw new Error("Skill Git download limit exceeded");
      const path = join(directory, name);
      let stat;
      try { stat = lstatSync(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (stat.isDirectory()) walk(path, depth + 1);
      else {
        if (!stat.isFile()) throw new Error("Skill Git download contains unsupported files");
        bytes += stat.size;
        if (bytes > 2 * MAX_TOTAL_BYTES) throw new Error(`Skill Git download limit exceeded (${Math.round(2 * MAX_TOTAL_BYTES / (1024 * 1024))} MiB)`);
      }
    }
  };
  walk(repository, 0);
}

export type SkillArchiveFetch = (url: string, init: { redirect: "manual"; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

/**
 * https only; at most 3 redirects, each to https on the very same host and port; content-length and streamed size capped;
 * the body is hashed while it is written. Returns the file path and its sha256.
 */
interface DownloadPolicy { hosts: readonly string[] | undefined; allowCodeload: boolean; fileName?: string; label: string }
async function downloadArchive(start: URL, directory: string, fetchImpl: SkillArchiveFetch, signal: AbortSignal, maxBytes: number, policy: DownloadPolicy = { hosts: undefined, allowCodeload: true, label: "archive" }): Promise<{ file: string; sha256: string }> {
  const deny = (reason: string): never => { throw new SkillSourceError("skill_source_denied", reason); };
  if (start.protocol !== "https:") deny("Skill archive sources must use https");
  if (start.username || start.password) deny("Skill archive URL must not carry credentials");
  let current = start;
  let response: Response | undefined;
  for (let hop = 0; ; hop += 1) {
    signal.throwIfAborted();
    response = await fetchImpl(current.href, { redirect: "manual", signal, headers: { accept: "application/zip, application/gzip, application/octet-stream" } });
    if (!REDIRECTS.has(response.status)) break;
    if (hop >= ARCHIVE_MAX_REDIRECTS) deny("Skill archive download redirected too many times");
    const location = response.headers.get("location");
    try { await response.body?.cancel(); } catch { /* nothing to read */ }
    if (!location) deny("Skill archive redirect has no location");
    let next: URL;
    try { next = new URL(location!, current); } catch { return deny("Skill archive redirect is invalid"); }
    if (!skillRedirectAllowed(current, next, policy.hosts, policy.allowCodeload)) deny("Skill archive redirects may only stay on the same https host (or github.com to codeload.github.com)");
    current = next;
  }
  if (!response.ok) throw new Error(`Skill archive download failed (HTTP ${response.status})`);
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`Skill archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB download limit`);
  if (response.body === null) throw new Error("Skill archive response has no body");
  const extension = archiveExtension(current.pathname) ?? archiveExtension(start.pathname) ?? ".zip";
  const file = join(directory, policy.fileName ?? `archive${extension}`);
  const hash = createHash("sha256");
  const fd = openSync(file, "wx", 0o600);
  let received = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) { void reader.cancel().catch(() => undefined); throw new Error(`Skill archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB download limit`); }
      hash.update(value);
      writeSync(fd, value);
    }
  } finally { closeSync(fd); }
  if (policy.fileName === undefined && archiveExtension(current.pathname) === null && archiveExtension(start.pathname) === null) {
    // Extensionless archive URLs (codeload.github.com/<o>/<r>/zip/<ref>): the magic bytes decide the format.
    const head = Buffer.alloc(2); const probe = openSync(file, "r");
    try { readSync(probe, head, 0, 2, 0); } finally { closeSync(probe); }
    if (head[0] === 0x1f && head[1] === 0x8b) { const renamed = `${file.slice(0, -extension.length)}.tar.gz`; renameSync(file, renamed); return { file: renamed, sha256: hash.digest("hex") }; }
  }
  return { file, sha256: hash.digest("hex") };
}

export interface AgentSkillSourceOptions {
  allowCollection?: boolean;
  git?: SkillGitRunner;
  /** Test seam; defaults to the global fetch. */
  fetch?: SkillArchiveFetch;
  archiveTimeoutMs?: number;
  archiveMaxBytes?: number;
  /** Live Skill link host whitelist (platform setting); absent means no host policy. */
  allowedHosts?: () => readonly string[];
  /** Test seam for `git ls-remote`; defaults to the hardened git runner. */
  listRemoteRefs?: (repoUrl: string, signal?: AbortSignal) => Promise<string[]>;
}

/** Alibaba code web links name the same repositories served by the GitLab SSH endpoint; use the server's SSH identity. */
function gitTransport(source: string): string {
  if (source.startsWith("https://")) {
    const url = new URL(source);
    if (url.hostname === "code.alibaba-inc.com" && !url.port) return `git@gitlab.alibaba-inc.com:${url.pathname.slice(1)}`;
  }
  return source;
}

/** Branch and tag names via `git ls-remote --heads --tags` under the same hardened environment as clones. */
export function createRemoteRefLister(git: SkillGitRunner = runSkillGit): (repoUrl: string, signal?: AbortSignal) => Promise<string[]> {
  return async (repoUrl, signal) => {
    gitSource(repoUrl);
    const combined = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
    const output = (await git([...GIT_CONFIG, "ls-remote", "--heads", "--tags", gitTransport(repoUrl)], { signal: combined, env: gitEnvironment(), maxBytes: 8 * 1024 * 1024 })).toString("utf8");
    const refs = new Set<string>();
    for (const line of output.split("\n")) {
      const match = /^[0-9a-f]{40,64}\trefs\/(?:heads|tags)\/(\S+)$/u.exec(line.trim());
      if (match !== null && !match[1]!.endsWith("^{}")) refs.add(match[1]!);
    }
    return [...refs];
  };
}

/** Commit a branch, tag or HEAD points to (`git ls-remote`); a 40-hex ref is already a commit. Null when the ref is gone. */
export function createRemoteCommitResolver(git: SkillGitRunner = runSkillGit): (repoUrl: string, ref: string | undefined, signal?: AbortSignal) => Promise<string | null> {
  return async (repoUrl, ref, signal) => {
    gitSource(repoUrl);
    if (ref !== undefined && /^[0-9a-f]{40}$/u.test(ref)) return ref;
    if (ref !== undefined && (ref === "" || ref.startsWith("-") || /[\u0000-\u0020\u007f:]/u.test(ref))) throw new Error("Invalid Skill Git ref");
    const combined = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
    const patterns = ref === undefined || ref === "HEAD" ? ["HEAD"] : [`refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`];
    const output = (await git([...GIT_CONFIG, "ls-remote", gitTransport(repoUrl), ...patterns], { signal: combined, env: gitEnvironment(), maxBytes: 1024 * 1024 })).toString("utf8");
    const found = new Map<string, string>();
    for (const line of output.split("\n")) {
      const match = /^([0-9a-f]{40,64})\t(\S+)$/u.exec(line.trim());
      if (match !== null) found.set(match[2]!, match[1]!);
    }
    if (ref === undefined || ref === "HEAD") return found.get("HEAD") ?? null;
    return found.get(`refs/heads/${ref}`) ?? found.get(`refs/tags/${ref}^{}`) ?? found.get(`refs/tags/${ref}`) ?? null;
  };
}

export function createAgentSkillSourceResolver(paths: VoxLoomPaths, options: AgentSkillSourceOptions = {}): AgentSkillSourceResolver {
  const git = options.git ?? runSkillGit;
  const listRemoteRefs = options.listRemoteRefs ?? createRemoteRefLister(git);
  const hosts = (): readonly string[] | undefined => options.allowedHosts?.();
  const asSourceError = (error: unknown): unknown => error instanceof SkillLinkError ? new SkillSourceError(error.code, error.message) : error;
  const fetchImpl: SkillArchiveFetch = options.fetch ?? ((url, init) => fetch(url, init));
  return { ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}), listRemoteRefs, remoteCommit: createRemoteCommitResolver(git), async resolve(input) {
    input.signal.throwIfAborted();
    const subject = idSchema.parse(input.subjectId).toLowerCase();
    let link: SkillLinkResult | undefined;
    if (!isAbsolute(input.source)) {
      try { link = await resolveSkillLink({ source: input.source, ...(input.ref !== undefined ? { ref: input.ref } : {}), ...(input.subdirectory !== undefined ? { subdirectory: input.subdirectory } : {}) },
        { allowedHosts: hosts(), listRemoteRefs: repo => listRemoteRefs(repo, input.signal) }); }
      catch (error) { throw asSourceError(error); }
    }
    const sub = subdirectory(input.subdirectory ?? (link?.kind === "git" ? link.subdirectory : undefined));
    const singleFile = async (rawUrl: string): Promise<ResolvedAgentSkillSource> => {
      const url = new URL(rawUrl);
      const temporary = mkdtempSync(join(tmpdir(), "vox-skill-raw-"));
      const cleanup = () => rmSync(temporary, { recursive: true, force: true });
      try {
        const signal = AbortSignal.any([input.signal, AbortSignal.timeout(options.archiveTimeoutMs ?? ARCHIVE_TIMEOUT_MS)]);
        const output = join(temporary, "package"); mkdirSync(output, { mode: 0o700 });
        const { sha256 } = await downloadArchive(url, output, fetchImpl, signal, SKILL_MD_MAX_BYTES, { hosts: hosts(), allowCodeload: false, fileName: "SKILL.md", label: "SKILL.md" });
        return { path: output, provenance: { kind: "raw", source: url.href, sha256 }, cleanup };
      } catch (error) { cleanup(); throw error; }
    };
    if (link?.kind === "skill_md") return singleFile(link.url);
    if (link?.kind === "archive") {
      const remote = new URL(link.url);
      if (input.ref !== undefined) throw new Error("A Git ref cannot be used with a Skill archive source");
      const temporary = mkdtempSync(join(tmpdir(), "vox-skill-archive-"));
      const cleanup = () => rmSync(temporary, { recursive: true, force: true });
      try {
        const signal = AbortSignal.any([input.signal, AbortSignal.timeout(options.archiveTimeoutMs ?? ARCHIVE_TIMEOUT_MS)]);
        const { file, sha256 } = await downloadArchive(remote, temporary, fetchImpl, signal, options.archiveMaxBytes ?? ARCHIVE_MAX_BYTES, { hosts: hosts(), allowCodeload: true, label: "archive" });
        const output = join(temporary, "package");
        extractSkillArchive(file, output, { subdirectory: sub, allowCollection: options.allowCollection ?? false });
        return { path: output, provenance: { kind: "archive", source: remote.href, sha256 }, cleanup };
      } catch (error) { cleanup(); throw error; }
    }
    if (isAbsolute(input.source)) {
      if (input.ref !== undefined) throw new Error("A Git ref cannot be used with a local Skill source");
      const source = realpathSync(input.source);
      const selected = realpathSync(join(source, sub));
      if (!inside(source, selected)) throw new Error("Skill subdirectory leaves its source");
      const data = realpathSync(paths.root);
      const ownSources = join(data, "agents", subject, "skill-sources");
      const projects = join(data, "projects");
      // The Agent's own working directory (agent-homes/<agentId>) is a source; other Agents' homes are private state.
      const ownHome = ownAgentHome(paths, input.subjectId);
      const own = inside(ownSources, selected) || inside(ownHome, selected);
      if (inside(data, selected) && !own && !inside(projects, selected)) throw new Error("Skill source cannot read private service state or other Agents");
      if (!own) assertAccountResourcePath(paths, selected);
      return { path: selected, provenance: { kind: "local", source: selected } };
    }
    const gitLink = link as Extract<SkillLinkResult, { kind: "git" }>;
    const fallbackUrl = input.fallbackSkillMd ?? gitLink.fallbackSkillMd;
    const clone = async (): Promise<ResolvedAgentSkillSource> => {
    const repo = gitLink.repo;
    gitSource(repo);
    const ref = gitLink.ref ?? "HEAD";
    if (!ref || ref.startsWith("-") || /[\u0000-\u0020\u007f]/u.test(ref) || ref.includes(":")) throw new Error("Invalid Skill Git ref");
    const temporary = mkdtempSync(join(tmpdir(), "vox-skill-download-"));
    const cleanup = () => rmSync(temporary, { recursive: true, force: true });
    const quota = new AbortController();
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(75_000), quota.signal]);
    const repository = join(temporary, "repository.git");
    const output = join(temporary, "package");
    const execute = async (args: string[], maxBytes?: number) => {
      signal.throwIfAborted();
      const result = await git([...GIT_CONFIG, ...args], { signal, env: gitEnvironment(), ...(maxBytes === undefined ? {} : { maxBytes }) });
      checkDownloadBudget(repository);
      return result;
    };
    const inRepo = (args: string[], maxBytes?: number) => execute(["--git-dir", repository, ...args], maxBytes);
    const budgetCheck = setInterval(() => {
      try { checkDownloadBudget(repository); } catch (error) { quota.abort(error); }
    }, 100);
    try {
      const transport = gitTransport(repo);
      try {
        await execute(["init", "--bare", "--quiet", repository]);
        await inRepo(["remote", "add", "origin", transport]);
        if (!options.allowCollection) {
          await inRepo(["config", "remote.origin.promisor", "true"]);
          await inRepo(["config", "remote.origin.partialclonefilter", "blob:none"]);
        }
        // Collections consume every selected blob: one bounded fetch avoids an SSH connection per file.
        await inRepo(["fetch", "--quiet", "--depth=1", ...(options.allowCollection ? [] : ["--filter=blob:none"]), "--no-tags", "--no-recurse-submodules", "origin", ref]);
      } catch (error) {
        if (signal.aborted) throw error;
        throw new SkillSourceError(gitLink.generic ? "skill_link_invalid" : "skill_source_unreachable", error instanceof Error ? error.message : String(error));
      }
      const commit = (await inRepo(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).toString("utf8").trim();
      if (!/^[0-9a-f]{40,64}$/u.test(commit)) throw new Error("Invalid resolved Skill Git commit");
      const listing = (await inRepo(["ls-tree", "-r", "-l", "-z", commit, "--", ...(sub ? [sub] : [])])).toString("utf8");
      const files: Array<{ path: string; oid: string; size: number; mode: number }> = [];
      let total = 0;
      const entries = listing.split("\0").filter(Boolean).map(entry => /^(\d{6}) (\w+) ([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/u.exec(entry));
      if (entries.some(entry => entry === null)) throw new Error("Invalid Skill Git tree listing");
      const packageRoots = entries.flatMap(entry => {
        const path = entry![5]!;
        return path === "SKILL.md" || path.endsWith("/SKILL.md") ? [path.slice(0, -"SKILL.md".length)] : [];
      });
      for (const match of entries) {
        // Repository management files and unrelated submodules are not Skill package resources.
        if (options.allowCollection && !packageRoots.some(root => match![5]!.startsWith(root))) continue;
        if (!["100644", "100755"].includes(match![1]!) || match![2] !== "blob") throw new Error("Skill Git package accepts only regular files");
        const path = sub ? match![5]!.slice(sub.length + 1) : match![5]!;
        if ((sub && !match![5]!.startsWith(`${sub}/`)) || subdirectory(path) !== path || !path || path.split("/").includes(".git") || path.split("/").length > 33) throw new Error("Invalid Skill Git package path");
        const size = Number(match![4]); total += size;
        if (size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES || files.length >= MAX_FILES) throw new Error("Skill Git package exceeds package limits");
        files.push({ path, oid: match![3]!, size, mode: match![1] === "100755" ? 0o700 : 0o600 });
      }
      if (!files.some(file => file.path === "SKILL.md" || (options.allowCollection === true && file.path.endsWith("/SKILL.md")))) throw new Error("Skill Git subdirectory must contain SKILL.md");
      mkdirSync(output, { mode: 0o700 });
      for (const file of files) {
        signal.throwIfAborted();
        const content = await inRepo(["cat-file", "blob", file.oid], MAX_FILE_BYTES + 1024);
        if (content.length !== file.size) throw new Error("Skill Git resource size changed");
        const target = join(output, file.path); mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, content, { flag: "wx", mode: file.mode });
      }
      return { path: output, provenance: { kind: "git", source: repo, ref, commit }, cleanup };
    } catch (error) { cleanup(); throw error; }
    finally { clearInterval(budgetCheck); }
    };
    try { return await clone(); }
    catch (error) {
      if (fallbackUrl === undefined || input.signal.aborted) throw error;
      return singleFile(fallbackUrl);
    }
  } };
}
