import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { inspectAgentSkillPackage } from "../src/skills/agent-skill-store.ts";
import { AgentSkillCatalogAdmin } from "../src/skills/skill-catalog-admin.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const savedEnv = { HOME: process.env.HOME, W: process.env.VOXLOOM_ACCOUNT_WORKER, P: process.env.VOXLOOM_PLATFORM_ROOT };
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.HOME = savedEnv.HOME;
  for (const [key, value] of [["VOXLOOM_ACCOUNT_WORKER", savedEnv.W], ["VOXLOOM_PLATFORM_ROOT", savedEnv.P]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
function fixture() {
  delete process.env.VOXLOOM_ACCOUNT_WORKER; delete process.env.VOXLOOM_PLATFORM_ROOT;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-cfg-roots-"))); cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  process.env.HOME = join(base, "home"); mkdirSync(process.env.HOME);
  const paths = resolvePaths(join(base, "data"), {}); mkdirSync(paths.root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Fixture", modelId: "fixture:model" });
  const shared = join(base, "shared-skills"); mkdirSync(shared);
  return { base, paths, registry, agent, shared, service: new AgentSkillCatalogAdmin({ paths, registry }) };
}
type F = ReturnType<typeof fixture>;
async function skill(dir: string, name: string) {
  const path = join(dir, name); mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} guidance\n---\nBody for ${name}.\n`);
  return (await inspectAgentSkillPackage(path)).digest;
}

test("a configured root is listed as configured and supports browse, scan and apply", async () => {
  const f = fixture();
  const d1 = await skill(f.shared, "alpha"), d2 = await skill(f.shared, "beta");
  writeSettings(f.paths, { skillRoots: [{ id: "team", label: "团队 Skills", path: f.shared }] });
  const roots = await f.service.roots(f.agent.agentId);
  expect(roots.find(r => r.id === "cfg-team")).toEqual({ id: "cfg-team", label: "团队 Skills", status: "ready", source: "configured" });
  expect(roots.find(r => r.id === "projects")?.source).toBe("builtin");
  expect(JSON.stringify(roots)).not.toContain(f.shared);
  const browse = await f.service.browse(f.agent.agentId, "cfg-team", "");
  expect(browse.directories.map(d => d.name).sort()).toEqual(["alpha", "beta"]);
  const scan = await f.service.scan(f.agent.agentId, "cfg-team", "");
  expect(scan.entries.filter(e => e.status === "valid").map(e => e.status === "valid" ? e.name : "").sort()).toEqual(["alpha", "beta"]);
  const result = await f.service.apply(f.agent.agentId, { expectedRevision: f.agent.revision, retained: [], sources: [
    { rootId: "cfg-team", relativePath: "alpha", digest: d1 }, { rootId: "cfg-team", relativePath: "beta", digest: d2 }] });
  expect(result.skills.map(s => s.name).sort()).toEqual(["alpha", "beta"]);
});

test("settings edits apply without restart; removing the root denies it", async () => {
  const f = fixture(); await skill(f.shared, "alpha");
  expect((await f.service.roots(f.agent.agentId)).some(r => r.id === "cfg-team")).toBe(false);
  writeSettings(f.paths, { skillRoots: [{ id: "team", label: "T", path: f.shared }] });
  expect((await f.service.browse(f.agent.agentId, "cfg-team", "")).status).toBe("ready");
  writeSettings(f.paths, { skillRoots: [] });
  await expect(f.service.browse(f.agent.agentId, "cfg-team", "")).rejects.toMatchObject({ code: "source_denied" });
});

test("a configured root removed afterwards shows unreadable with a reason code and is skipped", async () => {
  const f = fixture(); const digest = await skill(f.shared, "alpha");
  writeSettings(f.paths, { skillRoots: [{ id: "team", label: "T", path: f.shared }] });
  rmSync(f.shared, { recursive: true, force: true });
  const root = (await f.service.roots(f.agent.agentId)).find(r => r.id === "cfg-team");
  expect(root).toEqual({ id: "cfg-team", label: "T", status: "unreadable", source: "configured", reason: "skill_root_missing" });
  await expect(f.service.browse(f.agent.agentId, "cfg-team", "")).rejects.toMatchObject({ code: "source_denied" });
  await expect(f.service.apply(f.agent.agentId, { expectedRevision: f.agent.revision, retained: [], sources: [{ rootId: "cfg-team", relativePath: "alpha", digest }] }))
    .rejects.toMatchObject({ code: "source_denied" });
});

test("a configured path that later points into the data root is skipped even if settings.json was edited by hand", async () => {
  const f = fixture();
  const inside = join(f.paths.root, "secret"); mkdirSync(inside); await skill(inside, "leak");
  writeFileSync(join(f.paths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, skillRoots: [{ id: "bad", label: "Bad", path: inside }] }));
  expect(readSettings(f.paths).skillRoots).toHaveLength(1);
  const root = (await f.service.roots(f.agent.agentId)).find(r => r.id === "cfg-bad");
  expect(root).toMatchObject({ status: "unreadable", source: "configured", reason: "skill_root_private" });
  await expect(f.service.scan(f.agent.agentId, "cfg-bad", "")).rejects.toMatchObject({ code: "source_denied" });
});

async function patch(f: F, body: unknown) {
  const host = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "cfg-token-0123456789", runtimeConfig: async () => ({}) });
  cleanups.push(host.stop);
  const headers = { authorization: "Bearer cfg-token-0123456789", origin: host.origin, "content-type": "application/json" };
  const response = await fetch(host.origin + "/api/admin/v1/settings", { method: "PATCH", headers, body: JSON.stringify(body) });
  const read = await fetch(host.origin + "/api/admin/v1/settings", { headers });
  return { status: response.status, body: await response.json() as any, settings: await read.json() as any };
}

test("PATCH /settings accepts roots, reports status, and rejects bad rows with code and index", async () => {
  const f = fixture();
  const ok = await patch(f, { skillRoots: [{ id: "team", label: "T", path: f.shared }] });
  expect(ok.status).toBe(200);
  expect(ok.settings.skillRoots).toHaveLength(1);
  expect(ok.settings.skillRootStatus).toEqual([{ id: "team", ok: true }]);
  const bad = await patch(f, { skillRoots: [{ id: "team", label: "T", path: f.shared }, { id: "p", label: "P", path: f.paths.root }] });
  expect(bad.status).toBe(400);
  expect(bad.body).toMatchObject({ error: "skill_root_private", index: 1 });
  expect(readSettings(f.paths).skillRoots).toHaveLength(1);
});
