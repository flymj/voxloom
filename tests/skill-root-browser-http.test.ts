import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { Registry } from "../src/storage/registry.ts";
import { browseSkillRootDirectories } from "../src/skills/skill-root-browser.ts";

const prefix = "/api/admin/v1/settings/skill-roots/browse";
const cleanups: Array<() => void | Promise<void>> = [];
const environment = { HOME: process.env.HOME, worker: process.env.VOXLOOM_ACCOUNT_WORKER, platform: process.env.VOXLOOM_PLATFORM_ROOT, shared: process.env.VOXLOOM_SHARED_SKILL_ROOTS };
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, value] of [["HOME", environment.HOME], ["VOXLOOM_ACCOUNT_WORKER", environment.worker], ["VOXLOOM_PLATFORM_ROOT", environment.platform], ["VOXLOOM_SHARED_SKILL_ROOTS", environment.shared]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
async function fixture(accountWorker = false) {
  delete process.env.VOXLOOM_ACCOUNT_WORKER; delete process.env.VOXLOOM_PLATFORM_ROOT; delete process.env.VOXLOOM_SHARED_SKILL_ROOTS;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-root-browser-"))); cleanups.push(() => removeAccountTestRoot(base));
  const home = join(base, "home"), paths = resolvePaths(join(home, "private-data"), {}), projects = join(paths.root, "projects"), outside = join(base, "outside");
  for (const path of [home, projects, outside]) mkdirSync(path, { recursive: true }); process.env.HOME = home;
  const host = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "browse-token-0123456789", accountWorker, runtimeConfig: async () => ({}) }); cleanups.push(host.stop);
  const headers = { authorization: "Bearer " + host.token };
  const call = async (suffix = "") => { const response = await fetch(host.origin + prefix + suffix, { headers }); return { status: response.status, body: await response.json() as any }; };
  const browse = (path: string) => call("?path=" + encodeURIComponent(path));
  const roots = [{ label: accountWorker ? "项目目录" : "Home", path: accountWorker ? projects : home }];
  return { base, home, paths, projects, outside, host, headers, call, browse, roots };
}

test("operator shared directory browser works before any Agent exists and lists only sorted safe directories", async () => {
  const f = await fixture();
  for (const name of ["zeta", "alpha"]) mkdirSync(join(f.home, name));
  writeFileSync(join(f.home, "private-file.txt"), "FILE CONTENT MUST NEVER BE READ"); symlinkSync(f.outside, join(f.home, "linked-source"));
  const agents = await fetch(f.host.origin + "/api/admin/v1/agents", { headers: f.headers }); expect(await agents.json()).toEqual([]);
  expect(await f.call()).toEqual({ status: 200, body: { path: f.home, parentPath: f.base, roots: f.roots, directories: [{ name: "alpha", path: join(f.home, "alpha") }, { name: "zeta", path: join(f.home, "zeta") }], complete: true, status: "ready" } });
  const parent = await f.browse(f.base); expect(parent.status).toBe(200); expect(parent.body.parentPath).toBe(dirname(f.base));
  expect(parent.body.directories.map((entry: any) => entry.name)).toEqual(["home", "outside"]);
});

test("operator directory browser rejects private data and symlink aliases with fixed errors", async () => {
  const f = await fixture(), link = join(f.home, "link"); symlinkSync(f.outside, link);
  for (const path of [f.paths.root, f.projects, join(f.paths.root, "missing")]) {
    const result = await f.browse(path); expect(result.status).toBe(403); expect(result.body).toMatchObject({ code: "skill_root_private" }); expect(JSON.stringify(result.body)).not.toContain(f.paths.root);
  }
  for (const path of [link, join(link, "child")]) { const result = await f.browse(path); expect(result.status).toBe(403); expect(result.body.code).toBe("skill_root_symlink"); }
});

test("directory browse query rejects duplicates, unknown fields, control characters and noncanonical paths", async () => {
  const f = await fixture();
  const queries = ["?unknown=1", "?path=&unknown=1", "?path=", "?path=relative", "?path=" + encodeURIComponent(f.home + "/"), "?path=" + encodeURIComponent(f.home + "/../home"), "?path=" + encodeURIComponent(f.home + "\n"), "?path=" + encodeURIComponent(f.home + "\u0000"), "?path=" + encodeURIComponent(f.home) + "&path=" + encodeURIComponent(f.home)];
  for (const query of queries) { const response = await f.call(query); expect(response.status).toBe(400); expect(response.body).toMatchObject({ code: "invalid_request" }); expect(JSON.stringify(response.body)).not.toContain("ENOENT"); }
});

test("empty and missing directories retain distinct browse statuses without filesystem error details", async () => {
  const f = await fixture(), empty = join(f.home, "empty"), missing = join(f.home, "missing"), file = join(f.home, "file"); mkdirSync(empty); writeFileSync(file, "private content");
  expect(await f.browse(empty)).toEqual({ status: 200, body: { path: empty, parentPath: f.home, roots: f.roots, directories: [], complete: true, status: "empty" } });
  expect(await f.browse(missing)).toEqual({ status: 200, body: { path: missing, parentPath: f.home, roots: f.roots, directories: [], complete: true, status: "missing" } });
  const unreadable = await f.browse(file); expect(unreadable.status).toBe(200); expect(unreadable.body).toMatchObject({ directories: [], complete: false, status: "unreadable" }); expect(JSON.stringify(unreadable.body)).not.toMatch(/ENOTDIR|private content/);
});

test("private account workers deny directory browsing even inside their own projects", async () => {
  const f = await fixture(true);
  for (const query of ["", "?path=" + encodeURIComponent(f.projects), "?path=" + encodeURIComponent(f.outside), "?unknown=1"]) {
    const response = await f.call(query); expect(response.status).toBe(403); expect(response.body).toMatchObject({ code: "operator_required" });
    expect(JSON.stringify(response.body)).not.toContain(f.paths.root);
  }
});

test("authenticated participant cookie cannot browse directories or start an account worker", async () => {
  const f = await fixture(true), child = join(f.projects, "团队 shared"); mkdirSync(child);
  const platform = resolvePaths(join(f.base, "platform"), {}), registry = Registry.open(platform.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts(), invitation = accounts.createInvitation({ maxUses: 1 }), session = await accounts.register({ invitationCode: invitation.code, username: "browser-user", password: "Browser-test-password-123" });
  const ensured: string[] = [], workers = { ensure: async (userId: string) => { ensured.push(userId); return { origin: f.host.origin, token: f.host.token }; }, reconcile: async () => {}, close: async () => {} };
  const parent = await startAdminConsole({ paths: platform, hostname: "127.0.0.1", port: 0, token: "parent-browse-0123456789", accountWorkers: workers, runtimeConfig: async () => ({}) }); cleanups.push(parent.stop);
  const headers = { cookie: "voxloom_session=" + session.sessionToken, "x-voxloom-account-id": session.user.userId };
  for (const query of ["", "?path=" + encodeURIComponent(child), "?path=" + encodeURIComponent(f.outside)]) {
    const response = await fetch(parent.origin + prefix + query, { headers }); expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ code: "operator_required" });
  }
  expect(ensured).toEqual([]);
});

test("operator browse shortcuts include configured shared directories and Home", async () => {
  const f = await fixture(), shared = join(f.base, ".aerie", "skills"); mkdirSync(shared, { recursive: true });
  writeSettings(f.paths, { skillRoots: [{ id: "aerie", label: "Aerie Skills", path: shared }] });
  const roots = [{ label: "Aerie Skills", path: shared }, ...f.roots];
  expect((await f.call()).body.roots).toEqual(roots);
  expect((await f.browse(shared)).body).toMatchObject({ roots, parentPath: dirname(shared), status: "empty" });
});

test("directory inspection is bounded across files and cannot report a truncated listing as empty", async () => {
  const f = await fixture(), many = join(f.home, "many"); mkdirSync(many);
  for (let index = 0; index < 2001; index++) writeFileSync(join(many, "file-" + index), "not read");
  const result = await f.browse(many); expect(result.status).toBe(200); expect(result.body).toMatchObject({ directories: [], complete: false, status: "ready" });
});

test("directory browsing observes cancellation before access and during its yielded scan", async () => {
  const f = await fixture(), cancelled = new AbortController(); cancelled.abort();
  await expect(browseSkillRootDirectories(f.paths.root, { path: f.home, signal: cancelled.signal })).rejects.toMatchObject({ code: "request_cancelled", status: 499 });
  const controller = new AbortController(), reading = browseSkillRootDirectories(f.paths.root, { path: f.home, signal: controller.signal }); controller.abort();
  await expect(reading).rejects.toMatchObject({ code: "request_cancelled", status: 499 });
});
