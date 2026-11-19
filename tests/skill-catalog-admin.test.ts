import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole, type AdminConsoleHost } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import type { AgentSkillRef } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { AgentSkillStore, inspectAgentSkillPackage } from "../src/skills/agent-skill-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const originalEnvironment = { HOME: process.env.HOME, VOXLOOM_ACCOUNT_WORKER: process.env.VOXLOOM_ACCOUNT_WORKER, VOXLOOM_PLATFORM_ROOT: process.env.VOXLOOM_PLATFORM_ROOT };
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

function fixture() {
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  delete process.env.VOXLOOM_PLATFORM_ROOT;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-catalog-admin-")));
  cleanups.push(() => removeAccountTestRoot(root));
  process.env.HOME = join(root, "home");
  mkdirSync(process.env.HOME);
  const paths = resolvePaths(join(root, "data"), {});
  mkdirSync(paths.root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => workspaces.close());
  const admin = new AdminService({ paths, registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile) });
  const agent = registry.createAgent({ displayName: "Fixture", modelId: "fixture:model" });
  const store = new AgentSkillStore(paths.root);
  return { root, paths, registry, admin, agent, store };
}
type Fixture = ReturnType<typeof fixture>;
async function helper(f: Fixture) {
  const module = await import("../src/skills/skill-catalog-admin.ts").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") return undefined;
    throw error;
  });
  expect(module?.AgentSkillCatalogAdmin).toBeFunction();
  return new module!.AgentSkillCatalogAdmin({ paths: f.paths, registry: f.registry });
}
async function server(f: Fixture, accountWorker = false) {
  const host = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "catalog-fixture-token", accountWorker, runtimeConfig: async () => ({}) });
  cleanups.push(host.stop);
  return host;
}
function headers(host: AdminConsoleHost) {
  return { authorization: "Bearer catalog-fixture-token", origin: host.origin, "content-type": "application/json" };
}
function api(f: Fixture, suffix: string) { return `/api/admin/v1/agents/${f.agent.agentId}/${suffix}`; }
async function get(host: AdminConsoleHost, path: string) {
  const response = await fetch(host.origin + path, { headers: headers(host) });
  return { status: response.status, body: await response.json() as any };
}
async function apply(host: AdminConsoleHost, f: Fixture, body: unknown) {
  const response = await fetch(host.origin + api(f, "skills/apply"), { method: "POST", headers: headers(host), body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function source(f: Fixture, relativePath: string, name = "research", body = "Fixture guidance.") {
  const path = join(f.paths.root, "projects", relativePath);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} guidance\n---\n${body}\n`);
  const inspection = await inspectAgentSkillPackage(path);
  return { rootId: "projects", relativePath, digest: inspection.digest };
}
function ref(value: AgentSkillRef): AgentSkillRef { return { name: value.name, digest: value.digest }; }
function tree(path: string): string {
  const hash = createHash("sha256");
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      hash.update(entry.name);
      if (entry.isDirectory()) walk(join(directory, entry.name));
      else if (entry.name.endsWith(".sqlite-shm")) {
        // SQLite reader marks/locks change during reads and background Console
        // polling. Preserve the file-set assertion and compare the complete
        // corresponding database image instead of volatile coordination bytes.
        const database = new Database(join(directory, entry.name.slice(0, -4)), { readonly: true, create: false });
        try { hash.update(database.serialize()); } finally { database.close(); }
      } else hash.update(readFileSync(join(directory, entry.name)));
    }
  };
  walk(path);
  return hash.digest("hex");
}
function draftError(body: any, code: string, installed: AgentSkillRef[] = []) {
  expect(body).toMatchObject({ code, draftPreserved: true, selectionChanged: false, installedUnselected: installed });
}

test("loopback catalog routes require auth and apply requires the existing same-origin protection", async () => {
  const f = fixture(); const host = await server(f);
  for (const suffix of ["skill-sources", "skill-sources/browse?rootId=projects&path=", "skill-sources/scan?rootId=projects&path="]) {
    expect((await fetch(host.origin + api(f, suffix))).status).toBe(401);
    expect((await get(host, api(f, suffix))).status).toBe(200);
  }
  for (const origin of [undefined, "https://untrusted.invalid"]) {
    const requestHeaders: Record<string, string> = { authorization: "Bearer catalog-fixture-token", "content-type": "application/json" };
    if (origin) requestHeaders.origin = origin;
    const response = await fetch(host.origin + api(f, "skills/apply"), { method: "POST", headers: requestHeaders, body: "{}" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "origin_rejected" });
  }
});

test("roots and browsing are read-only, show missing own/projects roots, and omit full paths", async () => {
  const f = fixture(); const host = await server(f);
  const before = tree(f.paths.root);
  const roots = await get(host, api(f, "skill-sources"));
  expect(roots.body).toEqual({ roots: [
    { id: "agent-sources", label: "Agent Skill sources", status: "missing", source: "builtin" },
    { id: "projects", label: "Projects", status: "missing", source: "builtin" },
    { id: "home", label: "Home", status: "empty", source: "builtin" },
  ] });
  expect((await get(host, api(f, "skill-sources/browse?rootId=agent-sources&path="))).body).toMatchObject({ status: "missing", complete: false, directories: [] });
  expect(tree(f.paths.root)).toBe(before);
  expect(JSON.stringify(roots.body)).not.toContain(f.root);
  expect(existsSync(f.store.locations(f.agent.agentId).sourcesDir)).toBe(false);
});

test("trusted pool roots are deterministic and missing configured paths are not recreated", async () => {
  const f = fixture(); const service = await helper(f);
  const poolPath = join(f.root, "pool"); mkdirSync(poolPath);
  const node = f.registry.ensureLocalExecutionNode();
  f.registry.createWorkspacePool({ nodeId: node.nodeId, displayName: "Team sources", rootPath: poolPath, labels: [], maxConcurrentLeases: 1 });
  const first = await service.roots(f.agent.agentId);
  const pool = first.find(root => root.label === "Workspace pool: Team sources")!;
  expect(pool.id).toMatch(/^pool-[a-f0-9]+$/);
  expect(pool.status).toBe("empty");
  rmSync(poolPath, { recursive: true });
  const second = await service.roots(f.agent.agentId);
  expect(second.find(root => root.id === pool.id)).toEqual({ ...pool, status: "missing" });
  expect(existsSync(poolPath)).toBe(false);
});

test("account catalog exposes only projects and this Agent sources, never HOME or foreign/private paths", async () => {
  const f = fixture(); process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  const host = await server(f, true);
  await source(f, "local");
  mkdirSync(f.store.locations(f.agent.agentId).sourcesDir, { recursive: true });
  symlinkSync(process.env.HOME!, join(f.paths.root, "projects", "escape"));
  const roots = await get(host, api(f, "skill-sources"));
  expect(roots.status).toBe(200);
  expect(roots.body.roots.map((item: any) => item.id)).toEqual(["agent-sources", "projects"]);
  for (const query of ["rootId=home&path=", "rootId=foreign&path=", "rootId=projects&path=escape", "rootId=projects&path=../home"]) {
    expect((await get(host, api(f, `skill-sources/browse?${query}`))).status).toBe(query.includes("..") ? 400 : 403);
  }
  expect((await get(host, api(f, "skill-sources/browse?rootId=agent-sources&path="))).body.status).toBe("empty");
});

test("scan returns valid Plugin members and retains invalid/incomplete evidence under query filtering", async () => {
  const f = fixture(); const host = await server(f);
  const selected = await source(f, "demo/skills/research");
  let scan = await get(host, api(f, "skill-sources/scan?rootId=projects&path=demo"));
  expect(scan.status).toBe(200);
  expect(scan.body).toMatchObject({ complete: true, discoveredCount: 1, entries: [{ status: "valid", name: "research", digest: selected.digest, rootId: "projects", relativePath: selected.relativePath }], plugins: [{ label: "demo", relativePath: "demo", complete: true }] });
  await source(f, "demo/skills/broken", "broken");
  writeFileSync(join(f.paths.root, "projects/demo/skills/broken/SKILL.md"), "PRIVATE INVALID MANIFEST");
  symlinkSync(f.root, join(f.paths.root, "projects/demo/escape"));
  scan = await get(host, api(f, "skill-sources/scan?rootId=projects&path=demo&query=no-match"));
  expect(scan.body).toMatchObject({ complete: false, discoveredCount: 2, entries: [{ status: "invalid", reason: expect.any(String) }], plugins: [{ complete: false }] });
  expect(scan.body.plugins[0].entryIds).toHaveLength(2);
  expect(JSON.stringify(scan.body)).not.toContain("PRIVATE INVALID MANIFEST");
  expect(JSON.stringify(scan.body)).not.toContain(f.root);
});

test("query parameters are bounded, strict, and cannot configure roots", async () => {
  const f = fixture(); const host = await server(f);
  for (const query of ["", "rootId=projects&rootId=home", "rootId=projects&path=/etc", "rootId=projects&path=a%00b", `rootId=projects&query=${"x".repeat(257)}`, `rootId=projects&path=${"x".repeat(4097)}`, "rootId=projects&roots=/etc"]) {
    const result = await get(host, api(f, `skill-sources/scan?${query}`));
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("invalid_request");
  }
});

test("explicit apply combines retained historical snapshots and selected sources in one CAS", async () => {
  const f = fixture(); const host = await server(f);
  await source(f, "old", "retained");
  const old = f.store.install(f.agent.agentId, join(f.paths.root, "projects/old"));
  await source(f, "old", "retained", "Replacement not selected");
  f.store.install(f.agent.agentId, join(f.paths.root, "projects/old"), { force: true });
  const selected = await source(f, "new", "selected");
  const result = await apply(host, f, { expectedRevision: f.agent.revision, sources: [selected], retained: [ref(old)] });
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ agentId: f.agent.agentId, revision: f.agent.revision + 1, agent: f.registry.getAgent(f.agent.agentId), skills: [ref(old), { name: "selected", digest: selected.digest }], installed: [{ name: "selected", digest: selected.digest }], reused: [] });
  expect(f.registry.getAgent(f.agent.agentId)!.skills).toEqual(result.body.skills);
  expect(f.store.scope(f.agent.agentId, result.body.skills).roots).toHaveLength(2);
});

test("combined apply saves validated metadata and Skills in exactly one revision and returns the saved Agent", async () => {
  const f = fixture(); const host = await server(f); const selected = await source(f, "combined");
  const initial = f.registry.updateAgent(f.agent.agentId, 1, { instructions: "Preserve these instructions", memoryModelId: "fixture:memory", limits: { maxConcurrentTasks: 3 } });
  const update = spyOn(Registry.prototype, "updateAgent"); cleanups.push(() => update.mockRestore());
  const result = await apply(host, f, { expectedRevision: initial.revision, sources: [selected], retained: [], agentPatch: { displayName: "  Combined Agent  ", modelId: "fixture:new-model", thinkingEffort: "high", discloseCodePaths: true } });
  expect(result.status).toBe(200);
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]![1]).toBe(initial.revision);
  expect(update.mock.calls[0]![2]).toEqual({ displayName: "Combined Agent", modelId: "fixture:new-model", thinkingEffort: "high", discloseCodePaths: true, skills: [{ name: "research", digest: selected.digest }] });
  const saved = f.registry.getAgent(f.agent.agentId)!;
  expect(result.body.agent).toEqual(saved);
  expect(saved).toEqual({ ...initial, displayName: "Combined Agent", modelId: "fixture:new-model", thinkingEffort: "high", discloseCodePaths: true, revision: initial.revision + 1, skills: result.body.skills });
  expect(result.body.revision).toBe(saved.revision);
  expect(result.body.skills).toEqual(saved.skills);
  expect(f.registry.getAgentRevision(f.agent.agentId, saved.revision)).toEqual(saved);
});

test("combined apply rejects an unentitled provision ref instead of writing it through agentPatch", async () => {
  const f = fixture(); process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  await expect(f.admin.applyAgentSkills(f.agent.agentId, { expectedRevision: 1, sources: [], retained: [], agentPatch: { knowloomKbs: ["p:unentitled/private"] } }))
    .rejects.toMatchObject({ code: "knowledge_source_unknown", status: 400 });
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({ revision: 1, knowloomKbs: [] });
});

test("combined apply returns its CAS result rather than a racing newer Agent revision", async () => {
  const f = fixture(); const service = await helper(f);
  const original = f.registry.updateAgent.bind(f.registry);
  const update = spyOn(f.registry, "updateAgent").mockImplementation((id, revision, patch) => {
    const saved = original(id, revision, patch);
    original(id, saved.revision, { displayName: "Later edit" });
    return saved;
  });
  cleanups.push(() => update.mockRestore());
  const result = await service.apply(f.agent.agentId, { expectedRevision: 1, sources: [], retained: [], agentPatch: { displayName: "Combined edit" } });
  expect(result.agent).toEqual(f.registry.getAgentRevision(f.agent.agentId, 2)!);
  expect(result.agent.displayName).toBe("Combined edit");
  expect(result.revision).toBe(2);
  expect(f.registry.getAgent(f.agent.agentId)!.displayName).toBe("Later edit");
});

test("combined apply with a stale revision preserves both metadata and selection before source work", async () => {
  const f = fixture(); const host = await server(f);
  await source(f, "old"); const installed = f.store.install(f.agent.agentId, join(f.paths.root, "projects/old"));
  const current = f.registry.updateAgent(f.agent.agentId, 1, { displayName: "Concurrent name", skills: [ref(installed)] });
  const stage = spyOn(AgentSkillStore.prototype, "stage"); cleanups.push(() => stage.mockRestore());
  const result = await apply(host, f, { expectedRevision: 1, sources: [{ rootId: "unknown", relativePath: "missing", digest: "0".repeat(64) }], retained: [], agentPatch: { displayName: "Unsaved draft", instructions: "Unsaved instructions" } });
  expect(result.status).toBe(409); draftError(result.body, "revision_conflict");
  expect(f.registry.getAgent(f.agent.agentId)).toEqual(current);
  expect(stage).not.toHaveBeenCalled();
});

test("combined apply staging failure preserves both existing metadata and selected refs", async () => {
  const f = fixture(); const host = await server(f);
  await source(f, "old", "old"); const old = f.store.install(f.agent.agentId, join(f.paths.root, "projects/old"));
  const current = f.registry.updateAgent(f.agent.agentId, 1, { displayName: "Original name", skills: [ref(old)] });
  const selected = await source(f, "new", "new");
  const stage = spyOn(AgentSkillStore.prototype, "stage").mockImplementation(() => { throw new Error("PRIVATE staging failure"); });
  cleanups.push(() => stage.mockRestore());
  const result = await apply(host, f, { expectedRevision: current.revision, sources: [selected], retained: [], agentPatch: { displayName: "Unsaved draft", modelId: "fixture:unsaved" } });
  expect(stage).toHaveBeenCalledTimes(1);
  expect(result.status).toBe(400); draftError(result.body, "prepare_failed");
  expect(f.registry.getAgent(f.agent.agentId)).toEqual(current);
  expect(f.store.list(f.agent.agentId).map(ref)).toEqual([ref(old)]);
  expect(JSON.stringify(result.body)).not.toContain("PRIVATE");
});

test("combined apply strictly rejects invented fields, selection/revision overrides and invalid normal Agent fields", async () => {
  const f = fixture(); const host = await server(f); const selected = await source(f, "one");
  for (const agentPatch of [
    { inventedField: true }, { skills: [] }, { expectedRevision: 1 }, { revision: 1 }, { enabled: true },
    { grants: [{ targetId: "invented", role: "admin" }] }, { limits: { grantAll: true } },
    { displayName: " " }, { thinkingEffort: "invented" }, { limits: { maxConcurrentTasks: -1 } },
    { kind: "local", qcaAgentId: "agent_invalid_for_local" },
  ]) {
    const result = await apply(host, f, { expectedRevision: 1, sources: [selected], retained: [], agentPatch });
    expect(result.status).toBe(400); draftError(result.body, "invalid_request");
    expect(f.registry.getAgent(f.agent.agentId)).toEqual(f.agent);
    expect(existsSync(f.store.locations(f.agent.agentId).snapshotsDir)).toBe(false);
  }
  const valid = await apply(host, f, { expectedRevision: 1, sources: [], retained: [], agentPatch: {} });
  expect(valid.status).toBe(200);
  expect(valid.body.agent).toEqual({ ...f.agent, revision: 2 });
});

test("combined apply rejects QCA conversion with local sources or retained refs before staging", async () => {
  const f = fixture(); const host = await server(f); const selected = await source(f, "one");
  const agentPatch = { kind: "qca", qcaAgentId: "agent_fixture", qcaEnvironmentId: "env_fixture" };
  for (const selection of [
    { sources: [selected], retained: [] },
    { sources: [], retained: [{ name: "research", digest: selected.digest }] },
  ]) {
    const result = await apply(host, f, { expectedRevision: 1, ...selection, agentPatch });
    expect(result.status).toBe(400); draftError(result.body, "local_skills_unsupported");
    expect(f.registry.getAgent(f.agent.agentId)).toEqual(f.agent);
    expect(existsSync(f.store.locations(f.agent.agentId).snapshotsDir)).toBe(false);
  }
});

test("combined apply permits an otherwise valid QCA conversion only with an empty local selection", async () => {
  const f = fixture(); const host = await server(f);
  const result = await apply(host, f, { expectedRevision: 1, sources: [], retained: [], agentPatch: { kind: "qca", qcaAgentId: "agent_fixture", qcaEnvironmentId: "env_fixture" } });
  expect(result.status).toBe(200);
  expect(result.body.agent).toEqual(f.registry.getAgent(f.agent.agentId));
  expect(result.body.agent.kind).toBe("qca");
  expect(result.body.agent.skills).toEqual([]);
});

test("stale revision is rejected before inspection, and changed source digest leaves no published selection", async () => {
  const f = fixture(); const host = await server(f);
  const selected = await source(f, "candidate");
  f.registry.updateAgent(f.agent.agentId, f.agent.revision, { displayName: "New revision" });
  let result = await apply(host, f, { expectedRevision: f.agent.revision, sources: [{ ...selected, rootId: "unknown" }], retained: [] });
  expect(result.status).toBe(409); draftError(result.body, "revision_conflict");
  expect(result.body.currentRevision).toBe(f.agent.revision + 1);
  await source(f, "candidate", "research", "Changed after scan");
  result = await apply(host, f, { expectedRevision: f.agent.revision + 1, sources: [selected], retained: [] });
  expect(result.status).toBe(409); draftError(result.body, "source_changed");
  expect(f.store.list(f.agent.agentId)).toEqual([]);
  expect(existsSync(f.store.locations(f.agent.agentId).snapshotsDir)).toBe(false);
});

test("identical name/digest refs deduplicate and exact installed packages are not republished", async () => {
  const f = fixture(); const host = await server(f);
  const selected = await source(f, "one"); const duplicate = await source(f, "two");
  const installed = f.store.install(f.agent.agentId, join(f.paths.root, "projects/one"));
  const publish = spyOn(AgentSkillStore.prototype, "installPrepared"); cleanups.push(() => publish.mockRestore());
  const result = await apply(host, f, { expectedRevision: f.agent.revision, sources: [selected, selected, duplicate], retained: [ref(installed), ref(installed)] });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ skills: [ref(installed)], installed: [], reused: [ref(installed)] });
  expect(publish).not.toHaveBeenCalled();
});

test("conflicting names and a final set above 64 reject before any installation", async () => {
  const f = fixture(); const host = await server(f);
  const one = await source(f, "one"); const two = await source(f, "two", "research", "Conflicting package");
  let result = await apply(host, f, { expectedRevision: 1, sources: [one, two], retained: [] });
  expect(result.status).toBe(409); draftError(result.body, "skill_conflict");
  const sources = [];
  for (let i = 0; i < 65; i++) sources.push(await source(f, `item-${i}`, `item-${i}`));
  result = await apply(host, f, { expectedRevision: 1, sources, retained: [] });
  expect(result.status).toBe(400); draftError(result.body, "skill_limit");
  expect(f.store.list(f.agent.agentId)).toEqual([]);
});

test("replacement requires explicit name confirmation and does not discard the old selected snapshot", async () => {
  const f = fixture(); const host = await server(f);
  await source(f, "one"); const old = f.store.install(f.agent.agentId, join(f.paths.root, "projects/one"));
  const current = f.registry.updateAgent(f.agent.agentId, 1, { skills: [ref(old)] });
  const next = await source(f, "one", "research", "New version");
  let result = await apply(host, f, { expectedRevision: current.revision, sources: [next], retained: [] });
  expect(result.status).toBe(409); draftError(result.body, "overwrite_required");
  expect(f.registry.getAgent(f.agent.agentId)!.skills).toEqual([ref(old)]);
  result = await apply(host, f, { expectedRevision: current.revision, sources: [next], retained: [], replaceNames: ["research"] });
  expect(result.status).toBe(200);
  expect(f.store.scope(f.agent.agentId, [ref(old)]).roots).toHaveLength(1);
});

test("partial installation failure reports installed unselected packages and preserves Agent selection", async () => {
  const f = fixture(); const host = await server(f);
  const one = await source(f, "one", "one"); const two = await source(f, "two", "two");
  const original = AgentSkillStore.prototype.installPrepared;
  const publish = spyOn(AgentSkillStore.prototype, "installPrepared").mockImplementation(function (this: AgentSkillStore, id, prepared, options) {
    if (prepared.name === "two") throw new Error("PRIVATE MANIFEST CONTENT");
    return original.call(this, id, prepared, options);
  });
  cleanups.push(() => publish.mockRestore());
  const result = await apply(host, f, { expectedRevision: 1, sources: [one, two], retained: [] });
  expect(result.status).toBe(500); draftError(result.body, "install_failed", [{ name: "one", digest: one.digest }]);
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({ revision: 1, skills: [] });
  expect(f.store.list(f.agent.agentId).map(ref)).toEqual([{ name: "one", digest: one.digest }]);
  expect(JSON.stringify(result.body)).not.toContain("PRIVATE");
});

test("CAS failure after installation reports leftovers without changing selection", async () => {
  const f = fixture(); const service = await helper(f); const one = await source(f, "one", "one");
  const original = AgentSkillStore.prototype.installPrepared;
  const publish = spyOn(AgentSkillStore.prototype, "installPrepared").mockImplementation(function (this: AgentSkillStore, id, prepared, options) {
    const installed = original.call(this, id, prepared, options);
    f.registry.updateAgent(f.agent.agentId, 1, { displayName: "Concurrent edit" });
    return installed;
  });
  cleanups.push(() => publish.mockRestore());
  await expect(service.apply(f.agent.agentId, { expectedRevision: 1, sources: [one], retained: [] })).rejects.toMatchObject({ code: "revision_conflict", currentRevision: 2, installedUnselected: [{ name: "one", digest: one.digest }], selectionChanged: false });
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({ revision: 2, skills: [] });
});

test("retained references cannot import another Agent snapshot or a forged digest", async () => {
  const f = fixture(); const host = await server(f);
  const other = f.registry.createAgent({ displayName: "Other", modelId: "fixture:model" });
  const selected = await source(f, "one"); const foreign = f.store.install(other.agentId, join(f.paths.root, "projects/one"));
  for (const retained of [[ref(foreign)], [{ name: "research", digest: "0".repeat(64) }]]) {
    const result = await apply(host, f, { expectedRevision: 1, sources: [selected], retained });
    expect(result.status).toBe(400); draftError(result.body, "retained_invalid");
  }
  expect(f.store.list(f.agent.agentId)).toEqual([]);
});

test("apply accepts only strict descriptors and rejects QCA before local reads", async () => {
  const f = fixture(); const host = await server(f);
  for (const body of [
    { expectedRevision: 1, sources: [], retained: [], roots: [] },
    { expectedRevision: 1, sources: [{ rootId: "projects", relativePath: "one", digest: "0".repeat(64), path: "/etc" }], retained: [] },
    { expectedRevision: 1, sources: [], retained: [{ name: "one", digest: "0".repeat(64), agentId: f.agent.agentId }] },
    { expectedRevision: 1, sources: [], retained: [], replaceNames: ["unused"] },
  ]) {
    const result = await apply(host, f, body);
    expect(result.status).toBe(400); draftError(result.body, "invalid_request");
  }
  const remote = f.registry.createAgent({ displayName: "Remote", modelId: "qca:model", kind: "qca", qcaAgentId: "agent_fixture", qcaEnvironmentId: "env_fixture" });
  expect((await get(host, `/api/admin/v1/agents/${remote.agentId}/skill-sources`)).body.code).toBe("local_skills_unsupported");
  const service = await helper(f);
  await expect(service.apply(remote.agentId, { expectedRevision: 1, sources: [], retained: [] })).rejects.toMatchObject({ code: "local_skills_unsupported" });
});

test("apply revalidates source containment and private-state exclusions after discovery", async () => {
  const f = fixture(); const host = await server(f); const selected = await source(f, "one");
  rmSync(join(f.paths.root, "projects/one"), { recursive: true });
  mkdirSync(join(f.paths.root, "runtime"));
  symlinkSync(join(f.paths.root, "runtime"), join(f.paths.root, "projects/one"));
  const result = await apply(host, f, { expectedRevision: 1, sources: [selected], retained: [] });
  expect(result.status).toBe(403); draftError(result.body, "source_denied");
  expect(f.store.list(f.agent.agentId)).toEqual([]);
});

test("apply preserves a safe source-changed category when authorization detects a changed ancestor", async () => {
  const f = fixture(); const host = await server(f); const selected = await source(f, "one");
  const original = fs.opendirSync;
  let changed = false;
  const open = spyOn(fs, "opendirSync").mockImplementation((...args) => {
    const handle = original(...args);
    if (!changed && String(args[0]) === join(f.paths.root, "projects/one")) {
      changed = true;
      writeFileSync(join(f.paths.root, "projects/new-entry"), "Concurrent change");
    }
    return handle;
  });
  cleanups.push(() => open.mockRestore());
  const result = await apply(host, f, { expectedRevision: 1, sources: [selected], retained: [] });
  expect(changed).toBe(true);
  expect(result.status).toBe(409); draftError(result.body, "source_changed");
  expect(f.store.list(f.agent.agentId)).toEqual([]);
});

test("server account-worker mode is authoritative even without the process environment flag", async () => {
  const f = fixture(); const host = await server(f, true);
  const poolPath = join(f.root, "foreign-pool"); mkdirSync(poolPath);
  const node = f.registry.ensureLocalExecutionNode();
  f.registry.createWorkspacePool({ nodeId: node.nodeId, displayName: "Foreign", rootPath: poolPath, labels: [], maxConcurrentLeases: 1 });
  const result = await get(host, api(f, "skill-sources"));
  expect(result.body.roots.map((item: any) => item.id)).toEqual(["agent-sources", "projects"]);
  expect((await get(host, api(f, "skill-sources/scan?rootId=home&path="))).status).toBe(403);
});

test("own source packages can be applied in account mode without publishing paths", async () => {
  const f = fixture(); process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  const host = await server(f, true);
  const directory = join(f.store.locations(f.agent.agentId).sourcesDir, "local");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), "---\nname: local\ndescription: Local guidance\n---\nFixture.");
  const scan = await get(host, api(f, "skill-sources/scan?rootId=agent-sources&path=local"));
  expect(scan.status).toBe(200);
  const entry = scan.body.entries[0];
  const result = await apply(host, f, { expectedRevision: 1, sources: [{ rootId: entry.rootId, relativePath: entry.relativePath, digest: entry.digest }], retained: [] });
  expect(result.status).toBe(200);
  expect(result.body.skills).toEqual([{ name: "local", digest: entry.digest }]);
  expect(JSON.stringify(result.body)).not.toContain(f.root);
});

test("an aggregate 512 MiB source inspection budget cannot be reset for each selected package", async () => {
  const f = fixture(); const service = await helper(f);
  const sources = [];
  const bytes = Buffer.alloc(64 * 1024 * 1024 - 1024, 1);
  for (let i = 0; i < 9; i++) {
    const selected = await source(f, `large-${i}`, `large-${i}`);
    const directory = join(f.paths.root, "projects", selected.relativePath);
    writeFileSync(join(directory, "resource.bin"), bytes);
    sources.push({ ...selected, digest: (await inspectAgentSkillPackage(directory)).digest });
  }
  await expect(service.apply(f.agent.agentId, { expectedRevision: 1, sources, retained: [] })).rejects.toMatchObject({ code: "inspection_limit", status: 413, installedUnselected: [] });
  expect(existsSync(f.store.locations(f.agent.agentId).snapshotsDir)).toBe(false);
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({ revision: 1, skills: [] });
}, 30_000);

test("all selected snapshots are prepared before any install, including staged digest confirmation", async () => {
  const f = fixture(); const host = await server(f);
  const one = await source(f, "one", "one"); const two = await source(f, "two", "two");
  const original = AgentSkillStore.prototype.stage;
  const stage = spyOn(AgentSkillStore.prototype, "stage").mockImplementation(function (this: AgentSkillStore, id, path, options) {
    const prepared = original.call(this, id, path, options);
    return prepared.name === "two" ? { ...prepared, digest: "0".repeat(64) } : prepared;
  });
  cleanups.push(() => stage.mockRestore());
  const result = await apply(host, f, { expectedRevision: 1, sources: [one, two], retained: [] });
  expect(result.status).toBe(409); draftError(result.body, "source_changed");
  expect(f.store.list(f.agent.agentId)).toEqual([]);
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({ revision: 1, skills: [] });
});

test("scope failure after publication leaves the draft unchanged with safe leftover diagnostics", async () => {
  const f = fixture(); const host = await server(f); const one = await source(f, "one");
  const original = AgentSkillStore.prototype.scope;
  const scope = spyOn(AgentSkillStore.prototype, "scope").mockImplementation(function (this: AgentSkillStore, id, refs) {
    if (this.list(id).length) throw new Error("PRIVATE scope failure");
    return original.call(this, id, refs);
  });
  cleanups.push(() => scope.mockRestore());
  const result = await apply(host, f, { expectedRevision: 1, sources: [one], retained: [] });
  expect(result.status).toBe(400); draftError(result.body, "scope_invalid", [{ name: "research", digest: one.digest }]);
  expect(JSON.stringify(result.body)).not.toContain("PRIVATE");
  expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({ revision: 1, skills: [] });
});

test("facades pass cancellation to discovery and apply without returning the abort reason", async () => {
  const f = fixture(); const one = await source(f, "one");
  const controller = new AbortController(); controller.abort("PRIVATE abort reason");
  const scan = await f.admin.scanAgentSkillSources(f.agent.agentId, "projects", "", { signal: controller.signal });
  expect(scan.complete).toBe(false);
  expect(scan.entries).toEqual([]);
  const browse = await f.admin.browseAgentSkillSources(f.agent.agentId, "projects", "", controller.signal);
  expect(browse.complete).toBe(false);
  const failure = await f.admin.applyAgentSkills(f.agent.agentId, { expectedRevision: 1, sources: [one], retained: [] }, controller.signal).catch(error => error);
  expect(failure).toMatchObject({ code: "request_cancelled", installedUnselected: [] });
  expect(JSON.stringify([scan, browse, failure])).not.toContain("PRIVATE");
  expect(f.store.list(f.agent.agentId)).toEqual([]);
});

function mcpEntry(serverId: string, profile?: "knowloom") {
  return { serverId, label: serverId, url: profile ? "https://kb.example.internal/mcp/" : "https://mcp.example.com/mcp", transport: "streamable-http" as const, auth: { kind: "bearer" as const }, readOnly: true, createdAt: new Date().toISOString(), ...(profile ? { profile } : {}) };
}
test("apply: adding an MCP server needs acknowledgement, validates ids, and removal is free", async () => {
  const f = fixture(); const host = await server(f);
  writeSettings(f.paths, { mcpServers: [mcpEntry("docs"), mcpEntry("crm"), mcpEntry("kb", "knowloom")] });
  const revision = () => f.registry.getAgent(f.agent.agentId)!.revision;
  const base = (extra: Record<string, unknown>) => ({ expectedRevision: revision(), sources: [], retained: [], ...extra });
  const before = revision();
  // addition without ack: 409 with the keys, nothing written
  const refused = await apply(host, f, base({ agentPatch: { mcpServers: ["docs"] } }));
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: "confirmation_required", changes: ["mcpServers+:docs"] });
  expect(revision()).toBe(before); expect(f.registry.getAgent(f.agent.agentId)!.mcpServers).toEqual([]);
  // a partial ack still refuses
  const partial = await apply(host, f, base({ agentPatch: { mcpServers: ["docs", "crm"] }, acknowledged: ["mcpServers+:docs"] }));
  expect(partial.status).toBe(409); expect(partial.body.changes).toEqual(["mcpServers+:crm"]); expect(revision()).toBe(before);
  // with ack: applied
  const ok = await apply(host, f, base({ agentPatch: { mcpServers: ["docs", "crm"] }, acknowledged: ["mcpServers+:docs", "mcpServers+:crm"] }));
  expect(ok.status).toBe(200); expect(f.registry.getAgent(f.agent.agentId)!.mcpServers).toEqual(["docs", "crm"]);
  // removal needs no ack; existing ids are not re-asked
  const removed = await apply(host, f, base({ agentPatch: { mcpServers: ["crm"] } }));
  expect(removed.status).toBe(200); expect(f.registry.getAgent(f.agent.agentId)!.mcpServers).toEqual(["crm"]);
  // unknown and knowledge-profile ids are rejected before anything else, even when acknowledged
  const mark = revision();
  for (const id of ["ghost", "kb"]) {
    const bad = await apply(host, f, base({ agentPatch: { mcpServers: ["crm", id] }, acknowledged: ["mcpServers+:" + id] }));
    expect(bad.status).toBe(400); expect(bad.body.code).toBe("mcp_server_unknown");
  }
  expect(revision()).toBe(mark); expect(f.registry.getAgent(f.agent.agentId)!.mcpServers).toEqual(["crm"]);
});
