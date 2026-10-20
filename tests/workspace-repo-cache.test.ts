import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_REPO_CACHE, readSettings, writeSettings } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { checkoutLastUsedMs, directoryBytes, pruneRepoCaches, type WorkspacePruned } from "../src/workspaces/repo-cache.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 18);
const env = { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
const git = (cwd: string, ...args: string[]) => { const r = spawnSync("git", args, { cwd, env, encoding: "utf8" }); expect(r.status, args.join(" ")).toBe(0); };

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-repo-cache-")));
  scratch.push(root);
  const homes = join(root, "agent-homes");
  return { root, homes, paths: { agentHomesDir: homes } };
}

/** A real checkout `projects/<rel>` of `bytes` payload, last used `ageDays` before NOW. */
function checkout(homes: string, agentId: string, rel: string, bytes: number, ageDays: number, options: { dirty?: boolean } = {}): string {
  const path = join(homes, agentId, "projects", rel);
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "data.bin"), Buffer.alloc(bytes, 1));
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "init");
  if (options.dirty === true) writeFileSync(join(path, "scratch.txt"), "uncommitted");
  const when = new Date(NOW - ageDays * DAY);
  for (const target of [path, join(path, ".git"), join(path, ".git", "HEAD"), join(path, ".git", "index"), join(path, ".git", "logs", "HEAD"), join(path, ".git", "FETCH_HEAD")]) {
    try { utimesSync(target, when, when); } catch { /* absent */ }
  }
  return path;
}

test("repoCache setting: defaults of 20 GiB / 30 days, partial patches, validation", () => {
  const paths = resolvePaths(realpathSync(mkdtempSync(join(tmpdir(), "voxloom-repo-cache-settings-"))));
  scratch.push(paths.root);
  expect(readSettings(paths).repoCache).toEqual({ maxBytes: 20 * 1024 ** 3, maxAgeDays: 30 });
  expect(DEFAULT_REPO_CACHE).toEqual({ maxBytes: 20 * 1024 ** 3, maxAgeDays: 30 });
  expect(writeSettings(paths, { repoCache: { maxAgeDays: 7 } }).repoCache).toEqual({ maxBytes: 20 * 1024 ** 3, maxAgeDays: 7 });
  expect(writeSettings(paths, { repoCache: { maxBytes: 1024 } }).repoCache).toEqual({ maxBytes: 1024, maxAgeDays: 7 });
  expect(() => writeSettings(paths, { repoCache: { maxBytes: -1 } })).toThrow();
  expect(() => writeSettings(paths, { repoCache: { maxAgeDays: 1.5 } })).toThrow();
});

test("checkouts idle for longer than maxAgeDays are removed with a workspace.pruned record; recent ones stay", () => {
  const f = fixture();
  const old = checkout(f.homes, "agent-a", "github.com/acme/old", 2_000, 45);
  const fresh = checkout(f.homes, "agent-a", "github.com/acme/fresh", 2_000, 2);
  const events: unknown[] = [];
  const removed = pruneRepoCaches({ paths: f.paths, policy: { maxBytes: 0, maxAgeDays: 30 }, now: NOW, log: (event) => events.push(event) });
  expect(removed).toHaveLength(1);
  expect(removed[0]).toMatchObject({ agentId: "agent-a", repo: "github.com/acme/old", reason: "age" });
  expect(removed[0]!.bytes).toBeGreaterThan(2_000);
  expect(events).toEqual([{ kind: "workspace.pruned", ...removed[0] }]);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(join(f.homes, "agent-a", "projects", "github.com", "acme", "old"))).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(join(f.homes, "agent-a", "projects"))).toBe(true);
});

test("a dirty checkout is never removed, by age or by size", () => {
  const f = fixture();
  const dirty = checkout(f.homes, "agent-a", "github.com/acme/dirty", 5_000, 90, { dirty: true });
  const clean = checkout(f.homes, "agent-a", "github.com/acme/clean", 5_000, 80);
  const removed = pruneRepoCaches({ paths: f.paths, policy: { maxBytes: 1, maxAgeDays: 30 }, now: NOW, log: () => {} });
  expect(removed.map((item) => item.repo)).toEqual(["github.com/acme/clean"]);
  expect(existsSync(dirty)).toBe(true);
  expect(existsSync(clean)).toBe(false);
});

test("over maxBytes the least recently used checkouts go first, across Agent homes, until the total fits", () => {
  const f = fixture();
  const a = checkout(f.homes, "agent-a", "github.com/acme/a", 30_000, 10);
  const b = checkout(f.homes, "agent-b", "gitlab.com/org/b", 30_000, 5);
  const c = checkout(f.homes, "agent-a", "github.com/acme/c", 30_000, 1);
  const sizes = [a, b, c].map((path) => directoryBytes(path));
  const limit = sizes[1]! + sizes[2]! + 1_000;
  const removed: WorkspacePruned[] = pruneRepoCaches({ paths: f.paths, policy: { maxBytes: limit, maxAgeDays: 0 }, now: NOW, log: () => {} });
  expect(removed.map((item) => [item.agentId, item.repo, item.reason])).toEqual([["agent-a", "github.com/acme/a", "size"]]);
  expect(existsSync(a)).toBe(false);
  expect(existsSync(b)).toBe(true);
  expect(existsSync(c)).toBe(true);
  const second = pruneRepoCaches({ paths: f.paths, policy: { maxBytes: sizes[2]! + 1_000, maxAgeDays: 0 }, now: NOW, log: () => {} });
  expect(second.map((item) => item.repo)).toEqual(["gitlab.com/org/b"]);
  expect(existsSync(c)).toBe(true);
});

test("zero limits disable the rules; non-repositories and symlinked directories are left alone", () => {
  const f = fixture();
  const keep = checkout(f.homes, "agent-a", "github.com/acme/keep", 1_000, 400);
  const plain = join(f.homes, "agent-a", "projects", "notes");
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, "todo.txt"), "x");
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  checkout(f.homes, "agent-z", "outside-source", 1_000, 400);
  symlinkSync(join(f.homes, "agent-z", "projects", "outside-source"), join(f.homes, "agent-a", "projects", "linked"));
  expect(pruneRepoCaches({ paths: f.paths, policy: { maxBytes: 0, maxAgeDays: 0 }, now: NOW, log: () => {} })).toEqual([]);
  const removed = pruneRepoCaches({ paths: f.paths, policy: { maxBytes: 0, maxAgeDays: 30 }, now: NOW, log: () => {} });
  expect(removed.map((item) => `${item.agentId}:${item.repo}`).sort()).toEqual(["agent-a:github.com/acme/keep", "agent-z:outside-source"]);
  expect(existsSync(keep)).toBe(false);
  expect(existsSync(join(plain, "todo.txt"))).toBe(true);
  expect(existsSync(outside)).toBe(true);
});

test("last use is the newest mtime/atime of the checkout and its git bookkeeping files", () => {
  const f = fixture();
  const path = checkout(f.homes, "agent-a", "github.com/acme/used", 100, 60);
  const old = checkoutLastUsedMs(path);
  expect(old).toBeLessThan(NOW - 55 * DAY);
  const recent = new Date(NOW - DAY);
  utimesSync(join(path, ".git", "HEAD"), recent, recent);
  expect(checkoutLastUsedMs(path)).toBeGreaterThanOrEqual(NOW - DAY - 1_000);
  expect(pruneRepoCaches({ paths: f.paths, policy: { maxBytes: 0, maxAgeDays: 30 }, now: NOW, log: () => {} })).toEqual([]);
});

test("the hourly maintenance tick prunes with the effective repoCache setting and leaves other homes' fresh checkouts alone", async () => {
  const { maintainRepoCache } = await import("../src/app.ts");
  const f = fixture();
  const paths = resolvePaths(f.root);
  writeSettings(paths, { repoCache: { maxBytes: 0, maxAgeDays: 10 } });
  const old = checkout(paths.agentHomesDir, "agent-a", "github.com/acme/old", 500, 20);
  const fresh = checkout(paths.agentHomesDir, "agent-b", "github.com/acme/fresh", 500, 1);
  const infos: string[] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => { infos.push(args.map(String).join(" ")); };
  try { maintainRepoCache(paths, NOW); } finally { console.info = original; }
  expect(existsSync(old)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  const logged = infos.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((event) => event?.kind === "workspace.pruned");
  expect(logged).toHaveLength(1);
  expect(logged[0]).toMatchObject({ kind: "workspace.pruned", agentId: "agent-a", repo: "github.com/acme/old", reason: "age" });
  expect(logged[0].bytes).toBeGreaterThan(500);
});
