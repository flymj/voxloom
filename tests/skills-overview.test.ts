import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { builtinSkillIndex } from "../src/skills/host-skills.ts";
import { GRANT_PLATFORM_HOST_ID } from "../src/grants/model.ts";
import { GrantStore } from "../src/grants/store.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });
const noQca = async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }) as never;
// An absolute path anywhere in a body would leak the server layout.
const ABSOLUTE = /(?:^|[^A-Za-z0-9:/.])\/(?:tmp|var|home|workspace|private|Users|root|data)\//u;

function skill(dir: string, name: string, description = `${name} desc`): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`);
  return dir;
}

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-skills-overview-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  mkdirSync(paths.root, { recursive: true });
  const src = join(root, "src");
  // Seed through the service layer, then hand the data directory to the console.
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const admin = new AdminService({ registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile), paths });
  const agent = admin.createAgent({ displayName: "Research", modelId: "fixture:model" });
  const idle = admin.createAgent({ displayName: "Idle", modelId: "fixture:model" });
  // Agent-level skills: "ci" shadows the library's "ci"; "private-note" is installed but not enabled.
  const agentCi = admin.installAgentSkill(agent.agentId, skill(join(src, "agent-ci"), "ci", "agent version of ci"));
  admin.installAgentSkill(agent.agentId, skill(join(src, "private-note"), "private-note"));
  admin.selectAgentSkills(agent.agentId, agent.revision, ["ci"]);
  const library = SkillLibrary.open(paths.root);
  library.install({ kind: "path", path: skill(join(src, "ci"), "ci", "library ci") }, { actor: "operator" });
  library.install({ kind: "path", path: skill(join(src, "deploy"), "deploy") }, { actor: "operator" });
  workspaces.close(); registry.close();
  const grants = GrantStore.open(paths.root);
  const grant = grants.create({ kind: "operator" }, {
    family: "skill", principal: { kind: "platform" },
    audience: { kind: "installation_members", hostAccountId: GRANT_PLATFORM_HOST_ID, ref: "inst-9", bindingEpoch: 1 },
    items: [{ kind: "skill", name: "deploy" }],
  }, { acknowledged: ["grant:skill"] });
  grants.close();
  const host = await startAdminConsole({ paths, port: 0, token: "platform-console-token", qcaReadiness: noQca });
  cleanups.push(() => host.stop());
  const call = async (path: string, method = "GET", payload?: unknown) => {
    const response = await fetch(host.origin + "/api/admin/v1" + path, {
      method, headers: { authorization: "Bearer platform-console-token", origin: host.origin, "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: text === "" ? null : JSON.parse(text) as any };
  };
  return { root, paths, grant, agent, idle, agentCi, call };
}

test("overview: library, per-agent installs and enablement, effective set with shadowing, no absolute paths", async () => {
  const f = await setup();
  const { status, body, text } = await f.call("/skill-library/overview");
  expect(status).toBe(200);
  expect(body.owner).toBe("platform");
  expect(body.library.map((e: any) => e.name)).toEqual(["ci", "deploy"]);
  expect(body.library[0]).toMatchObject({ description: "library ci", source: { kind: "path", display: "ci" }, updateAvailable: null });
  expect(body.library[0].digest).toMatch(/^[0-9a-f]{64}$/u);
  const research = body.agents.find((a: any) => a.agentId === f.agent.agentId);
  expect(research.installed).toEqual([
    { name: "ci", digest: f.agentCi.digest, description: "agent version of ci", enabled: true, level: "write", access: expect.objectContaining({ effective: "write", declared: null, override: null }) },
    expect.objectContaining({ name: "private-note", enabled: false, level: "write" }),
  ]);
  expect(body.agents.find((a: any) => a.agentId === f.idle.agentId).installed).toEqual([]);

  const effective = body.effective.find((e: any) => e.agentId === f.agent.agentId);
  const origin = (name: string) => effective.visible.find((v: any) => v.name === name)?.origin;
  expect(origin("ci")).toBe("agent");
  expect(origin("deploy")).toBe("account_library");
  expect(origin("private-note")).toBeUndefined();
  expect(origin(builtinSkillIndex()[0]!.name)).toBe("builtin");
  expect(effective.visible.filter((v: any) => v.origin === "builtin").every((v: any) => v.level === null)).toBe(true);
  expect(effective.visible.filter((v: any) => v.origin !== "builtin").every((v: any) => v.level === "write")).toBe(true);
  expect(body.library.every((e: any) => e.level === "write" && e.access.effective === "write")).toBe(true);
  expect(effective.shadowed).toEqual([{ name: "ci", origin: "account_library", by: "agent" }]);
  const idleSet = body.effective.find((e: any) => e.agentId === f.idle.agentId);
  expect(idleSet.visible.filter((v: any) => v.origin === "account_library").map((v: any) => v.name)).toEqual(["ci", "deploy"]);
  expect(idleSet.shadowed).toEqual([]);
    // group grants are listed separately and never folded into the Agents' effective sets
  expect(body.shared).toEqual([{ grantId: f.grant.grantId, installationId: "inst-9", label: "inst-9", items: [{ kind: "skill", name: "deploy" }] }]);
  expect(body.sharedUnavailable).toBeUndefined();
  expect(effective.visible.some((v: any) => v.origin === "group_grant")).toBe(false);
  expect(text).not.toMatch(ABSOLUTE);
  expect(text).not.toContain(f.root);
});

test("an unknown account owner is 404", async () => {
  const f = await setup();
  const other = await f.call("/skill-library/overview?owner=account:no-such");
  expect(other.status).toBe(404);
});

test("GET and POST /agents/:id/skills carry no server paths; bad install paths map to skill_source_denied", async () => {
  const f = await setup();
  const listed = await f.call(`/agents/${f.agent.agentId}/skills`);
  expect(listed.status).toBe(200);
  expect(listed.body.skills).toHaveLength(2);
  expect(listed.body.skills[0]).toMatchObject({ name: "ci", location: "agent", source: { kind: "path", display: "agent-ci" } });
  expect(listed.body.skills[0].path).toBeUndefined();
  expect(listed.text).not.toMatch(ABSOLUTE);
  expect(listed.text).not.toContain(f.root);
  expect(listed.body.selected).toEqual([{ name: "ci", digest: f.agentCi.digest }]);

  const installed = await f.call(`/agents/${f.idle.agentId}/skills`, "POST", { source: join(f.root, "src", "deploy") });
  expect(installed.status).toBe(201);
  expect(installed.body.installed).toMatchObject({ name: "deploy", location: "agent" });
  expect(installed.text).not.toContain(f.root);

  const denied = await f.call(`/agents/${f.idle.agentId}/skills`, "POST", { source: join(f.root, "does-not-exist") });
  expect(denied.status).toBe(400);
  expect(denied.body.code).toBe("skill_source_denied");
  expect(denied.body.message).toMatch(/路径|目录/u);
  expect(denied.text).not.toContain(f.root);
});

test("library listing hides absolute path sources but keeps the string shape", async () => {
  const f = await setup();
  const listed = await f.call("/skill-library");
  expect(listed.body.entries[0].source).toBe("path:ci");
  expect(listed.text).not.toContain(f.root);
});

test("worker scope cannot read grants or other accounts: sharedUnavailable, agentsUnavailable without context", async () => {
  const { fixture } = await import("./helpers/skill-git-fixture.ts");
  const f = fixture();
  const overview = await f.call("/overview");
  expect(overview.status).toBe(200);
  expect(overview.body).toMatchObject({ owner: "account:alice", library: [], shared: [], sharedUnavailable: true, agentsUnavailable: true, agents: [], effective: [] });
  expect((await f.call("/overview?owner=account:bob")).status).toBe(403);
});

test("PUT /agents/:id/skills/:name/access overrides an Agent skill's level; lowering needs the acknowledgement; the overview shows it", async () => {
  const f = await setup();
  const path = `/agents/${f.agent.agentId}/skills/ci/access`;
  const refused = await f.call(path, "PUT", { override: "read" });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: "confirmation_required", details: { required: ["skill_level:ci"] } });
  const lowered = await f.call(path, "PUT", { override: "read", acknowledged: ["skill_level:ci"] });
  expect(lowered.status).toBe(200);
  expect(lowered.body.skill).toMatchObject({ name: "ci", level: "read", access: { override: "read", declared: null, effective: "read" } });
  expect(lowered.text).not.toMatch(ABSOLUTE);
  const listing = await f.call(`/agents/${f.agent.agentId}/skills`);
  expect(listing.body.skills.find((s: any) => s.name === "ci").level).toBe("read");
  const overview = (await f.call("/skill-library/overview")).body;
  const agent = overview.agents.find((a: any) => a.agentId === f.agent.agentId);
  expect(agent.installed.find((s: any) => s.name === "ci")).toMatchObject({ level: "read", access: { override: "read" } });
  expect(overview.effective.find((e: any) => e.agentId === f.agent.agentId).visible.find((v: any) => v.name === "ci").level).toBe("read");
  expect((await f.call(path, "PUT", { override: null })).body.skill.level).toBe("write");
  expect((await f.call(`/agents/${f.agent.agentId}/skills/missing/access`, "PUT", { override: "high" })).status).toBeGreaterThanOrEqual(400);
});
