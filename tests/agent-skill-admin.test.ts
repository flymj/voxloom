import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-agent-skill-admin-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  const admin = new AdminService({ registry, workspaces, credentials, paths });
  const source = join(root, "source", "research");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: research\ndescription: Collect and verify sources\n---\nUse original sources.\n");
  const agent = admin.createAgent({ displayName: "Research", modelId: "fixture:model" });
  return { root, paths, registry, admin, source, agent };
}

test("operator installs privately and revision-selects an immutable Agent skill", () => {
  const { admin, registry, source, agent } = fixture();
  const other = admin.createAgent({ displayName: "Other", modelId: "fixture:model" });
  const installed = admin.installAgentSkill(agent.agentId, source);
  expect(admin.listAgentSkills(other.agentId)).toEqual([]);
  expect(admin.agent(agent.agentId).skills).toEqual([]);
  const selected = admin.selectAgentSkills(agent.agentId, agent.revision, ["research"]);
  expect(selected.skills).toEqual([{ name: "research", digest: installed.digest }]);
  expect(() => admin.removeAgentSkill(agent.agentId, "research")).toThrow();
  expect(() => admin.selectAgentSkills(agent.agentId, agent.revision, [])).toThrow("revision conflict");
  writeFileSync(join(source, "SKILL.md"), "---\nname: research\ndescription: Updated research\n---\nNew instructions.\n");
  const replaced = admin.installAgentSkill(agent.agentId, source, { force: true });
  expect(replaced.digest).not.toBe(installed.digest);
  expect(registry.getAgentRevision(agent.agentId, selected.revision)?.skills).toEqual(selected.skills);
  const disabled = admin.selectAgentSkills(agent.agentId, selected.revision, []);
  expect(disabled.skills).toEqual([]);
  admin.removeAgentSkill(agent.agentId, "research");
  expect(admin.listAgentSkills(agent.agentId)).toEqual([]);
});

test("Agent patches reject invented and foreign skill package references", () => {
  const { admin, source, agent } = fixture();
  const other = admin.createAgent({ displayName: "Other", modelId: "fixture:model" });
  const installed = admin.installAgentSkill(agent.agentId, source);
  expect(() => admin.updateAgent(other.agentId, other.revision, {
    skills: [{ name: installed.name, digest: installed.digest }],
  })).toThrow();
  expect(admin.agent(other.agentId).revision).toBe(other.revision);
  expect(() => admin.updateAgent(agent.agentId, agent.revision, {
    skills: [{ name: "research", digest: "0".repeat(64) }],
  })).toThrow();
  expect(admin.agent(agent.agentId).revision).toBe(agent.revision);
});

test("scoped CLI installation does not start Runtime or alter global skill roots", async () => {
  const { root, paths, source, agent } = fixture();
  const invoke = (args: string[]) => runCli(["--data-dir", root, ...args, "--json"]);
  const result = await invoke(["skill", "install", source, "--agent", agent.agentId]);
  expect(result.code).toBe(0);
  const installed = JSON.parse(result.stdout).installed;
  expect(installed.path).toContain(join("agents", agent.agentId, "skills"));
  const listed = await invoke(["skill", "list", "--agent", agent.agentId]);
  expect(listed.code).toBe(0);
  expect(JSON.parse(listed.stdout).skills).toEqual([expect.objectContaining({ name: "research" })]);
  const updated = await invoke(["agent", "update", "--agent", agent.agentId,
    "--expected-revision", String(agent.revision), "--skills", "research", "--ack", "skills+:research"]);
  expect(updated.code).toBe(0);
  expect(JSON.parse(updated.stdout).skills).toEqual([{ name: "research", digest: installed.digest }]);
  expect(() => readFileSync(join(paths.runtimeDataDir, "runtime-skill-roots.json"))).toThrow();
  const invalid = await invoke(["skill", "install", source, "--agent", agent.agentId, "--root", root]);
  expect(invalid.code).toBe(2);
});


test("console Skill routes enforce authentication and revisioned enablement", async () => {
  const { paths, source, agent } = fixture();
  const host = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "skill-test-token" });
  const route = `/api/admin/v1/agents/${agent.agentId}`;
  const headers = { authorization: "Bearer skill-test-token", origin: host.origin, "content-type": "application/json" };
  const request = (path: string, method = "GET", body?: unknown) => fetch(host.origin + path, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    expect((await fetch(host.origin + route + "/skills")).status).toBe(401);
    const response = await request(route + "/skills", "POST", { source });
    expect(response.status).toBe(201);
    const { installed } = await response.json() as { installed: { name: string; digest: string } };
    const ref = { name: installed.name, digest: installed.digest };
    expect(await (await request(route + "/skills")).json()).toMatchObject({ selected: [], skills: [ref] });
    const enabled = await request(route, "PATCH", { expectedRevision: agent.revision, skills: [ref] });
    expect(enabled.status).toBe(200);
    const selected = await enabled.json() as { revision: number };
    expect((await request(route + "/skills/research", "DELETE")).status).toBe(400);
    expect((await request(route, "PATCH", { expectedRevision: agent.revision, skills: [] })).status).toBe(409);
    expect((await request(route, "PATCH", { expectedRevision: selected.revision, skills: [] })).status).toBe(200);
    expect((await request(route + "/skills/research", "DELETE")).status).toBe(200);
    expect(await (await request(route + "/skills")).json()).toEqual({ selected: [], skills: [] });
  } finally { await host.stop(); }
});
