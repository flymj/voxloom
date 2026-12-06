import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DEFAULT_SKILL_SOURCE_HOSTS, readSettings, writeSettings } from "../src/config/settings.ts";
import { effectiveSkillSourceHosts, readSharedSkillSourceHosts, SKILL_SOURCE_HOSTS_ENV } from "../src/config/skill-source-hosts.ts";
import { platformSkillSourceHosts, sharedSkillRootsSnapshot } from "../src/accounts/shared-skill-roots.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const saved = { W: process.env.VOXLOOM_ACCOUNT_WORKER, H: process.env[SKILL_SOURCE_HOSTS_ENV] };
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, value] of [["VOXLOOM_ACCOUNT_WORKER", saved.W], [SKILL_SOURCE_HOSTS_ENV, saved.H]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
function fixture() {
  delete process.env.VOXLOOM_ACCOUNT_WORKER; delete process.env[SKILL_SOURCE_HOSTS_ENV];
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-source-hosts-"))); cleanups.push(() => removeAccountTestRoot(base));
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

test("skillSourceHosts defaults, round-trips, normalizes case and survives unrelated patches", () => {
  const f = fixture();
  expect(readSettings(f.paths).skillSourceHosts).toEqual([...DEFAULT_SKILL_SOURCE_HOSTS]);
  expect(DEFAULT_SKILL_SOURCE_HOSTS).toEqual(["github.com", "gitlab.com", "code.alibaba-inc.com", "gitlab.alibaba-inc.com", "gitlab-sp.alibaba-inc.com"]);
  writeSettings(f.paths, { skillSourceHosts: [" GitHub.com ", "git.corp.example"] });
  expect(readSettings(f.paths).skillSourceHosts).toEqual(["github.com", "git.corp.example"]);
  writeSettings(f.paths, { webAccessEnabled: true });
  expect(readSettings(f.paths).skillSourceHosts).toEqual(["github.com", "git.corp.example"]);
  writeSettings(f.paths, { skillSourceHosts: [] });
  expect(readSettings(f.paths).skillSourceHosts).toEqual([]);
});

test("skillSourceHosts rejects schemes, paths, ports, credentials, duplicates and more than 32 entries", () => {
  const f = fixture();
  for (const bad of ["https://github.com", "github.com/path", "github.com:443", "u@github.com", "git hub.com", "", "*.github.com", "-x.com"]) {
    expect(() => writeSettings(f.paths, { skillSourceHosts: [bad] })).toThrow();
  }
  expect(() => writeSettings(f.paths, { skillSourceHosts: ["a.com", "A.com"] })).toThrow();
  expect(() => writeSettings(f.paths, { skillSourceHosts: Array.from({ length: 33 }, (_, i) => `h${i}.example`) })).toThrow();
  expect(() => writeSettings(f.paths, { skillSourceHosts: Array.from({ length: 32 }, (_, i) => `h${i}.example`) })).not.toThrow();
  expect(readSettings(f.paths).skillSourceHosts).toHaveLength(32);
});

test("the operator patches skillSourceHosts over HTTP; invalid rows are rejected without a write", async () => {
  const f = fixture();
  const ok = await call(f.paths, { skillSourceHosts: ["github.com", "git.corp.example"] });
  expect(ok.status).toBe(200);
  expect(ok.settings.skillSourceHosts).toEqual(["github.com", "git.corp.example"]);
  const bad = await call(f.paths, { skillSourceHosts: ["https://evil.example"] });
  expect(bad.status).toBeGreaterThanOrEqual(400); expect(bad.status).toBeLessThan(500);
  expect(readSettings(f.paths).skillSourceHosts).toEqual(["github.com", "git.corp.example"]);
});

test("an account worker cannot change skillSourceHosts (403) and reads the platform value from its environment", async () => {
  const f = fixture();
  writeSettings(f.paths, { skillSourceHosts: ["gitlab.com"] });
  process.env[SKILL_SOURCE_HOSTS_ENV] = JSON.stringify(["github.com", "git.corp.example"]);
  for (const body of [{ skillSourceHosts: ["evil.example"] }, { skillSourceHosts: [] }, { skillSourceHosts: null }, { skillSourceHosts: ["evil.example"], maxConcurrentInbox: 8 }]) {
    const rejected = await call(f.paths, body, true);
    expect(rejected.status).toBe(403);
    expect(rejected.body).toMatchObject({ code: "operator_required" });
    expect(readSettings(f.paths).skillSourceHosts).toEqual(["gitlab.com"]);
    expect(readSettings(f.paths).maxConcurrentInbox).toBe(4);
  }
  const read = await call(f.paths, { maxConcurrentInbox: 6 }, true);
  expect(read.status).toBe(200);
  expect(read.settings.skillSourceHosts).toEqual(["github.com", "git.corp.example"]);
});

test("workers use the environment snapshot, fall back to the defaults when it is missing or malformed, and the platform reads settings", () => {
  const f = fixture();
  writeSettings(f.paths, { skillSourceHosts: ["gitlab.com"] });
  expect(effectiveSkillSourceHosts(f.paths)).toEqual(["gitlab.com"]);
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  expect(effectiveSkillSourceHosts(f.paths)).toEqual([...DEFAULT_SKILL_SOURCE_HOSTS]);
  for (const bad of ["not json", JSON.stringify("github.com"), JSON.stringify(["https://x"]), JSON.stringify([1]), JSON.stringify(Array.from({ length: 33 }, (_, i) => `h${i}.example`))]) {
    process.env[SKILL_SOURCE_HOSTS_ENV] = bad;
    expect(readSharedSkillSourceHosts()).toEqual([...DEFAULT_SKILL_SOURCE_HOSTS]);
  }
  process.env[SKILL_SOURCE_HOSTS_ENV] = JSON.stringify(["git.corp.example"]);
  expect(effectiveSkillSourceHosts(f.paths)).toEqual(["git.corp.example"]);
});

test("the worker reconfiguration snapshot changes when the platform whitelist changes", () => {
  const f = fixture();
  const before = sharedSkillRootsSnapshot(f.paths.root);
  expect(platformSkillSourceHosts(f.paths.root)).toEqual([...DEFAULT_SKILL_SOURCE_HOSTS]);
  writeSettings(f.paths, { skillSourceHosts: ["gitlab.com"] });
  expect(sharedSkillRootsSnapshot(f.paths.root)).not.toBe(before);
});
