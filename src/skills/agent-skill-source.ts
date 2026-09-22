import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { assertAccountResourcePath } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { idSchema } from "../domain.ts";
import type { AgentSkillSourceResolver } from "./agent-skill-manager.ts";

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
        if (bytes > 128 * 1024 * 1024) throw new Error("Skill Git download limit exceeded (128 MiB)");
      }
    }
  };
  walk(repository, 0);
}

export function createAgentSkillSourceResolver(paths: VoxLoomPaths, options: { git?: SkillGitRunner } = {}): AgentSkillSourceResolver {
  const git = options.git ?? runSkillGit;
  return { async resolve(input) {
    input.signal.throwIfAborted();
    const subject = idSchema.parse(input.subjectId).toLowerCase();
    const sub = subdirectory(input.subdirectory);
    if (isAbsolute(input.source)) {
      if (input.ref !== undefined) throw new Error("A Git ref cannot be used with a local Skill source");
      const source = realpathSync(input.source);
      const selected = realpathSync(join(source, sub));
      if (!inside(source, selected)) throw new Error("Skill subdirectory leaves its source");
      const data = realpathSync(paths.root);
      const ownSources = join(data, "agents", subject, "skill-sources");
      const projects = join(data, "projects");
      if (inside(data, selected) && !inside(ownSources, selected) && !inside(projects, selected)) throw new Error("Skill source cannot read private service state or other Agents");
      if (!inside(ownSources, selected)) assertAccountResourcePath(paths, selected);
      return { path: selected, provenance: { kind: "local", source: selected } };
    }
    gitSource(input.source);
    const ref = input.ref ?? "HEAD";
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
      await execute(["init", "--bare", "--quiet", repository]);
      await inRepo(["remote", "add", "origin", input.source]);
      await inRepo(["config", "remote.origin.promisor", "true"]);
      await inRepo(["config", "remote.origin.partialclonefilter", "blob:none"]);
      await inRepo(["fetch", "--quiet", "--depth=1", "--filter=blob:none", "--no-tags", "--no-recurse-submodules", "origin", ref]);
      const commit = (await inRepo(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).toString("utf8").trim();
      if (!/^[0-9a-f]{40,64}$/u.test(commit)) throw new Error("Invalid resolved Skill Git commit");
      const listing = (await inRepo(["ls-tree", "-r", "-l", "-z", commit, "--", ...(sub ? [sub] : [])])).toString("utf8");
      const files: Array<{ path: string; oid: string; size: number; mode: number }> = [];
      let total = 0;
      for (const entry of listing.split("\0").filter(Boolean)) {
        const match = /^(\d{6}) (\w+) ([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/u.exec(entry);
        if (!match || !["100644", "100755"].includes(match[1]!) || match[2] !== "blob") throw new Error("Skill Git package accepts only regular files");
        const path = sub ? match[5]!.slice(sub.length + 1) : match[5]!;
        if ((sub && !match[5]!.startsWith(`${sub}/`)) || subdirectory(path) !== path || !path || path.split("/").includes(".git") || path.split("/").length > 33) throw new Error("Invalid Skill Git package path");
        const size = Number(match[4]); total += size;
        if (size > 8 * 1024 * 1024 || total > 64 * 1024 * 1024 || files.length >= 1024) throw new Error("Skill Git package exceeds package limits");
        files.push({ path, oid: match[3]!, size, mode: match[1] === "100755" ? 0o700 : 0o600 });
      }
      if (!files.some(file => file.path === "SKILL.md")) throw new Error("Skill Git subdirectory must contain SKILL.md");
      mkdirSync(output, { mode: 0o700 });
      for (const file of files) {
        signal.throwIfAborted();
        const content = await inRepo(["cat-file", "blob", file.oid], 8 * 1024 * 1024 + 1024);
        if (content.length !== file.size) throw new Error("Skill Git resource size changed");
        const target = join(output, file.path); mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, content, { flag: "wx", mode: file.mode });
      }
      return { path: output, provenance: { kind: "git", source: input.source, ref, commit }, cleanup };
    } catch (error) { cleanup(); throw error; }
    finally { clearInterval(budgetCheck); }
  } };
}
