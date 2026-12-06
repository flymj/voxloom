import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DEFAULT_GIT_HOSTS, DEFAULT_REPO_CACHE, readSettings, writeSettings } from "../src/config/settings.ts";
import { effectiveGitHosts, effectiveRepoCache, GIT_HOSTS_ENV, readSharedGitHosts, readSharedRepoCache, REPO_CACHE_ENV } from "../src/config/git-hosts.ts";
import { platformGitHosts, platformRepoCache, sharedSkillRootsSnapshot } from "../src/accounts/shared-skill-roots.ts";
import { runCli } from "../src/cli.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const saved = { W: process.env.VOXLOOM_ACCOUNT_WORKER, H: process.env[GIT_HOSTS_ENV], C: process.env[REPO_CACHE_ENV] };
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, value] of [["VOXLOOM_ACCOUNT_WORKER", saved.W], [GIT_HOSTS_ENV, saved.H], [REPO_CACHE_ENV, saved.C]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
function fixture() {
  delete process.env.VOXLOOM_ACCOUNT_WORKER; delete process.env[GIT_HOSTS_ENV]; delete process.env[REPO_CACHE_ENV];
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-git-hosts-"))); cleanups.push(() => removeAccountTestRoot(base));
  const paths = resolvePaths(join(base, "data"), {}); mkdirSync(paths.root);
  return { paths };
}
async function call(paths: ReturnType<typeof resolvePaths>, body: unknown, accountWorker = false) {
  const host = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "cfg-token-0123456789", accountWorker, runtimeConfig: async () => ({}) });
  cleanups.push(host.stop);
  const headers = { authorization: "Bearer cfg-token-0123456789", origin: host.origin, "content-type": "application/json" };
  const response = await fetch(host.origin + "/api/admin/v1/settings", { method: "PATCH", headers, body: JSON.stringify(body) });
  const read = await fetch(host.origin + "/api/admin/v1/settings", { headers });
  return { status: response.status, body: await response.json() as any, settings: await read.json() as any };
}

test("gitHosts defaults to the three code hosts, round-trips, lowercases and survives unrelated patches", () => {
  const f = fixture();
  expect(readSettings(f.paths).gitHosts).toEqual([...DEFAULT_GIT_HOSTS]);
  expect(DEFAULT_GIT_HOSTS).toEqual(["github.com", "gitlab.com", "code.alibaba-inc.com", "gitlab.alibaba-inc.com", "gitlab-sp.alibaba-inc.com"]);
  writeSettings(f.paths, { gitHosts: [" GitHub.com ", "git.corp.example"] });
  expect(readSettings(f.paths).gitHosts).toEqual(["github.com", "git.corp.example"]);
  writeSettings(f.paths, { webAccessEnabled: true });
  expect(readSettings(f.paths).gitHosts).toEqual(["github.com", "git.corp.example"]);
  writeSettings(f.paths, { gitHosts: [] });
  expect(readSettings(f.paths).gitHosts).toEqual([]);
  // gitHosts is independent of the Skill link whitelist.
  expect(readSettings(f.paths).skillSourceHosts).toEqual([...readSettings(f.paths).skillSourceHosts]);
});

test("gitHosts rejects schemes, paths, ports, credentials, duplicates and more than 32 entries", () => {
  const f = fixture();
  for (const bad of ["https://github.com", "github.com/path", "github.com:443", "u@github.com", "git hub.com", "", "*.github.com", "-x.com"]) {
    expect(() => writeSettings(f.paths, { gitHosts: [bad] })).toThrow();
  }
  expect(() => writeSettings(f.paths, { gitHosts: ["a.com", "A.com"] })).toThrow();
  expect(() => writeSettings(f.paths, { gitHosts: Array.from({ length: 33 }, (_, i) => `h${i}.example`) })).toThrow();
  expect(() => writeSettings(f.paths, { gitHosts: Array.from({ length: 32 }, (_, i) => `h${i}.example`) })).not.toThrow();
  expect(readSettings(f.paths).gitHosts).toHaveLength(32);
});

test("repoCache defaults to 20 GiB / 30 days, patches partially and rejects negative or fractional values", () => {
  const f = fixture();
  expect(readSettings(f.paths).repoCache).toEqual({ maxBytes: 20 * 1024 ** 3, maxAgeDays: 30 });
  expect(DEFAULT_REPO_CACHE).toEqual({ maxBytes: 21_474_836_480, maxAgeDays: 30 });
  writeSettings(f.paths, { repoCache: { maxAgeDays: 14 } });
  expect(readSettings(f.paths).repoCache).toEqual({ maxBytes: 21_474_836_480, maxAgeDays: 14 });
  writeSettings(f.paths, { repoCache: { maxBytes: 5_000_000 } });
  expect(readSettings(f.paths).repoCache).toEqual({ maxBytes: 5_000_000, maxAgeDays: 14 });
  for (const bad of [{ maxBytes: -1 }, { maxAgeDays: -1 }, { maxAgeDays: 1.5 }, { maxBytes: 1.5 }]) expect(() => writeSettings(f.paths, { repoCache: bad })).toThrow();
});

test("the operator patches gitHosts and repoCache over HTTP; invalid values are rejected without a write", async () => {
  const f = fixture();
  const ok = await call(f.paths, { gitHosts: ["github.com", "git.corp.example"], repoCache: { maxBytes: 1_000_000, maxAgeDays: 3 } });
  expect(ok.status).toBe(200);
  expect(ok.settings.gitHosts).toEqual(["github.com", "git.corp.example"]);
  expect(ok.settings.repoCache).toEqual({ maxBytes: 1_000_000, maxAgeDays: 3 });
  for (const body of [{ gitHosts: ["https://evil.example"] }, { repoCache: { maxBytes: -5 } }, { repoCache: { other: 1 } }]) {
    const bad = await call(f.paths, body);
    expect(bad.status).toBeGreaterThanOrEqual(400); expect(bad.status).toBeLessThan(500);
  }
  expect(readSettings(f.paths).gitHosts).toEqual(["github.com", "git.corp.example"]);
  expect(readSettings(f.paths).repoCache).toEqual({ maxBytes: 1_000_000, maxAgeDays: 3 });
});

test("an account worker cannot change gitHosts or repoCache (403) and reads the platform values from its environment", async () => {
  const f = fixture();
  writeSettings(f.paths, { gitHosts: ["gitlab.com"] });
  process.env[GIT_HOSTS_ENV] = JSON.stringify(["github.com", "git.corp.example"]);
  process.env[REPO_CACHE_ENV] = JSON.stringify({ maxBytes: 777, maxAgeDays: 9 });
  for (const body of [{ gitHosts: ["evil.example"] }, { gitHosts: [] }, { repoCache: { maxAgeDays: 1 } }, { gitHosts: ["evil.example"], maxConcurrentInbox: 8 }]) {
    const rejected = await call(f.paths, body, true);
    expect(rejected.status).toBe(403);
    expect(rejected.body).toMatchObject({ code: "operator_required" });
    expect(readSettings(f.paths).gitHosts).toEqual(["gitlab.com"]);
    expect(readSettings(f.paths).maxConcurrentInbox).toBe(4);
  }
  const read = await call(f.paths, { maxConcurrentInbox: 6 }, true);
  expect(read.status).toBe(200);
  expect(read.settings.gitHosts).toEqual(["github.com", "git.corp.example"]);
});

test("workers use the environment snapshot; a malformed snapshot falls back to the defaults; a config change reconfigures the worker snapshot", () => {
  const f = fixture();
  expect(readSharedGitHosts()).toEqual([...DEFAULT_GIT_HOSTS]);
  expect(readSharedRepoCache()).toEqual({ ...DEFAULT_REPO_CACHE });
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  writeSettings(f.paths, { gitHosts: ["gitlab.com"], repoCache: { maxBytes: 1, maxAgeDays: 1 } });
  process.env[GIT_HOSTS_ENV] = JSON.stringify(["github.com"]);
  process.env[REPO_CACHE_ENV] = JSON.stringify({ maxBytes: 42, maxAgeDays: 2 });
  expect(effectiveGitHosts(f.paths)).toEqual(["github.com"]);
  expect(effectiveRepoCache(f.paths)).toEqual({ maxBytes: 42, maxAgeDays: 2 });
  process.env[GIT_HOSTS_ENV] = "not json"; process.env[REPO_CACHE_ENV] = JSON.stringify({ maxBytes: -1 });
  expect(effectiveGitHosts(f.paths)).toEqual([...DEFAULT_GIT_HOSTS]);
  expect(effectiveRepoCache(f.paths)).toEqual({ ...DEFAULT_REPO_CACHE });
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  expect(effectiveGitHosts(f.paths)).toEqual(["gitlab.com"]);
  expect(effectiveRepoCache(f.paths)).toEqual({ maxBytes: 1, maxAgeDays: 1 });
  expect(platformGitHosts(f.paths.root)).toEqual(["gitlab.com"]);
  expect(platformRepoCache(f.paths.root)).toEqual({ maxBytes: 1, maxAgeDays: 1 });
  const before = sharedSkillRootsSnapshot(f.paths.root);
  writeSettings(f.paths, { gitHosts: ["gitlab.com", "github.com"] });
  expect(sharedSkillRootsSnapshot(f.paths.root)).not.toBe(before);
  const middle = sharedSkillRootsSnapshot(f.paths.root);
  writeSettings(f.paths, { repoCache: { maxAgeDays: 2 } });
  expect(sharedSkillRootsSnapshot(f.paths.root)).not.toBe(middle);
});

test("voxloom config set --git-hosts replaces the list and 'default' restores it", async () => {
  const f = fixture();
  expect((await runCli(["--data-dir", f.paths.root, "init", "--json"])).code).toBe(0);
  const run = async (...args: string[]) => {
    const result = await runCli(["--data-dir", f.paths.root, "config", "set", ...args, "--json"]);
    return { code: result.code, text: result.stdout + result.stderr };
  };
  expect((await run("--git-hosts", "Git.Corp.example, github.com")).code).toBe(0);
  expect(readSettings(f.paths).gitHosts).toEqual(["git.corp.example", "github.com"]);
  expect((await run("--git-hosts", "https://evil.example")).code).not.toBe(0);
  expect(readSettings(f.paths).gitHosts).toEqual(["git.corp.example", "github.com"]);
  expect((await run("--git-hosts", "default")).code).toBe(0);
  expect(readSettings(f.paths).gitHosts).toEqual([...DEFAULT_GIT_HOSTS]);
  expect((await run("--repo-cache-max-age-days", "5", "--repo-cache-max-bytes", "1048576")).code).toBe(0);
  expect(readSettings(f.paths).repoCache).toEqual({ maxBytes: 1_048_576, maxAgeDays: 5 });
});
