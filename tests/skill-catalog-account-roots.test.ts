import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { inspectAgentSkillPackage } from "../src/skills/agent-skill-store.ts";
import { AgentSkillCatalogAdmin } from "../src/skills/skill-catalog-admin.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void> = [];
const environment = { W: process.env.VOXLOOM_ACCOUNT_WORKER, P: process.env.VOXLOOM_PLATFORM_ROOT, S: process.env.VOXLOOM_SHARED_SKILL_ROOTS };
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const [key, value] of [["VOXLOOM_ACCOUNT_WORKER", environment.W], ["VOXLOOM_PLATFORM_ROOT", environment.P], ["VOXLOOM_SHARED_SKILL_ROOTS", environment.S]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
function fixture() {
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  delete process.env.VOXLOOM_SHARED_SKILL_ROOTS;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-account-roots-"))); cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const platform = resolvePaths(join(base, "platform"), {}), paths = resolvePaths(join(platform.root, "users", "own"), {});
  const shared = join(paths.root, "projects", "shared-skills"), foreign = join(platform.root, "users", "other", "projects", "skills");
  for (const path of [shared, foreign]) mkdirSync(path, { recursive: true });
  process.env.VOXLOOM_PLATFORM_ROOT = platform.root;
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const workspaces = new WorkspaceManager(paths.workspacesDir); cleanups.push(() => workspaces.close());
  const a = registry.createAgent({ displayName: "A", modelId: "fixture:model" }), b = registry.createAgent({ displayName: "B", modelId: "fixture:model" });
  const admin = new AdminService({ paths, registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile), skillCatalogAccountWorker: true });
  const service = new AgentSkillCatalogAdmin({ paths, registry, accountWorker: true });
  return { base, platform, paths, shared, foreign, registry, a, b, admin, service };
}
async function source(directory: string, name = "shared-research") {
  const path = join(directory, name); mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: Shared research\n---\nFixture.\n`);
  return (await inspectAgentSkillPackage(path)).digest;
}
function seed(paths: ReturnType<typeof resolvePaths>, roots: Array<{ id: string; label: string; path: string }>) {
  writeFileSync(join(paths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, skillRoots: roots }));
}

test("account configured roots are shared by its Agents and cannot read platform settings without the parent projection", async () => {
  const f = fixture(), digest = await source(f.shared);
  const outside = join(f.base, "platform-skills"); mkdirSync(outside);
  writeSettings(f.platform, { skillRoots: [{ id: "platform", label: "Platform", path: outside }] });
  seed(f.paths, [{ id: "team", label: "Team", path: f.shared }]);
  for (const agent of [f.a, f.b]) {
    const roots = await f.service.roots(agent.agentId);
    expect(roots.find(root => root.id === "cfg-team")).toEqual({ id: "cfg-team", label: "Team", status: "ready", source: "configured" });
    expect(roots.some(root => root.id === "cfg-platform" || root.id === "home")).toBe(false);
    expect(JSON.stringify(roots)).not.toContain(f.shared);
    const scan = await f.service.scan(agent.agentId, "cfg-team", "");
    expect(scan.entries, JSON.stringify(scan)).toContainEqual(expect.objectContaining({ status: "valid", name: "shared-research", digest }));
    const result = await f.service.apply(agent.agentId, { expectedRevision: agent.revision, retained: [], sources: [{ rootId: "cfg-team", relativePath: "shared-research", digest }] });
    expect(result.skills).toEqual([{ name: "shared-research", digest }]);
  }
  f.admin.updateSettings({ skillRoots: [] });
  await expect(f.service.scan(f.a.agentId, "cfg-team", "")).rejects.toMatchObject({ code: "source_denied" });
});

test("approved parent projection is automatic, deduplicates legacy roots, and revalidates symlinks on every catalog use", async () => {
  const f = fixture(), outside = join(f.base, "approved"); mkdirSync(outside);
  const digest = await source(outside);
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  process.env.VOXLOOM_SHARED_SKILL_ROOTS = JSON.stringify([{ id: "team", label: "Team", path: outside }]);
  seed(f.paths, [{ id: "legacy", label: "Legacy", path: outside }]);
  for (const agent of [f.a, f.b]) {
    const roots = await f.service.roots(agent.agentId);
    expect(roots.filter(root => root.id === "shared-team" || root.id === "cfg-legacy"))
      .toEqual([{ id: "shared-team", label: "Team", status: "ready", source: "configured" }]);
    expect((await f.service.scan(agent.agentId, "shared-team", "")).entries)
      .toContainEqual(expect.objectContaining({ status: "valid", name: "shared-research", digest }));
  }
  rmSync(outside, { recursive: true }); symlinkSync(f.foreign, outside);
  expect((await f.service.roots(f.a.agentId)).some(root => root.id === "shared-team")).toBe(false);
  await expect(f.service.scan(f.a.agentId, "shared-team", "")).rejects.toMatchObject({ code: "source_denied" });
  await expect(f.service.apply(f.a.agentId, { expectedRevision: f.a.revision, retained: [], sources: [{ rootId: "shared-team", relativePath: "shared-research", digest }] }))
    .rejects.toMatchObject({ code: "source_denied" });
});

test("worker AdminService validates account directories at save instead of accepting external or other Agent roots", async () => {
  const f = fixture(), roots = [{ id: "team", label: "Team", path: f.shared }];
  expect(f.admin.updateSettings({ skillRoots: roots }).skillRoots).toEqual(roots);
  const ownSources = join(f.paths.root, "agents", f.a.agentId.toLowerCase(), "skill-sources"), otherSources = join(f.paths.root, "agents", f.b.agentId.toLowerCase(), "skill-sources");
  for (const path of [ownSources, otherSources]) mkdirSync(path, { recursive: true });
  for (const path of [f.base, f.platform.root, f.foreign, ownSources, otherSources]) {
    expect(() => f.admin.updateSettings({ skillRoots: [{ id: "bad", label: "Bad", path }] })).toThrow("skill_root_private");
    expect(readSettings(f.paths).skillRoots).toEqual(roots);
  }
});

test("account settings edited by hand cannot grant external, platform or foreign Agent sources", async () => {
  const f = fixture(), ownSources = join(f.paths.root, "agents", f.a.agentId.toLowerCase(), "skill-sources");
  mkdirSync(ownSources, { recursive: true });
  for (const path of [f.base, f.platform.root, f.foreign, ownSources]) {
    seed(f.paths, [{ id: "bad", label: "Bad", path }]);
    expect((await f.service.roots(f.b.agentId)).find(root => root.id === "cfg-bad"))
      .toMatchObject({ status: "unreadable", source: "configured", reason: "skill_root_private" });
    await expect(f.service.scan(f.b.agentId, "cfg-bad", "")).rejects.toMatchObject({ code: "source_denied" });
    await expect(f.service.apply(f.b.agentId, { expectedRevision: f.b.revision, retained: [], sources: [{ rootId: "cfg-bad", relativePath: "anything", digest: "a".repeat(64) }] }))
      .rejects.toMatchObject({ code: "source_denied" });
  }
});

test("account root equal to own projects remains a usable configured source alias", async () => {
  const f = fixture(), projects = join(f.paths.root, "projects"); await source(projects);
  seed(f.paths, [{ id: "all", label: "All projects", path: projects }]);
  expect((await f.service.roots(f.a.agentId)).find(root => root.id === "cfg-all")).toMatchObject({ status: "ready", source: "configured" });
  expect((await f.service.scan(f.a.agentId, "cfg-all", "")).entries.some(entry => entry.status === "valid" && entry.name === "shared-research")).toBe(true);
});

test("account configured roots are revalidated when replaced with a foreign symlink", async () => {
  const f = fixture(); await source(f.shared); seed(f.paths, [{ id: "team", label: "Team", path: f.shared }]);
  expect((await f.service.scan(f.a.agentId, "cfg-team", "")).status).toBe("ready");
  rmSync(f.shared, { recursive: true }); symlinkSync(f.foreign, f.shared);
  expect((await f.service.roots(f.a.agentId)).find(root => root.id === "cfg-team")).toMatchObject({ status: "unreadable", reason: "skill_root_symlink" });
  await expect(f.service.scan(f.a.agentId, "cfg-team", "")).rejects.toMatchObject({ code: "source_denied" });
});
