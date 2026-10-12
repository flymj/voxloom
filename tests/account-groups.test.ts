import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAccountAdminRequest } from "../src/accounts/admin-api.ts";
import { AccountError, type AccountGroup } from "../src/accounts/store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function open() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-groups-"));
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); removeAccountTestRoot(root); });
  return registry;
}

async function user(registry: Registry, username: string) {
  const accounts = registry.accounts();
  return (await accounts.register({ invitationCode: accounts.createInvitation({ maxUses: 5 }).code, username, password: "Password-123456" })).user.userId;
}

function expectCode(fn: () => unknown, code: string) {
  try { fn(); } catch (error) {
    expect(error).toBeInstanceOf(AccountError);
    expect((error as AccountError).code).toBe(code);
    return;
  }
  throw new Error("expected failure");
}

test("group CRUD, duplicate names, and member replacement", async () => {
  const registry = open();
  const accounts = registry.accounts();
  const a = await user(registry, "alice");
  const b = await user(registry, "bobby");
  const group = accounts.createGroup({ name: "Docs", description: "d" });
  expect(group.memberCount).toBe(0);
  expectCode(() => accounts.createGroup({ name: "docs" }), "GROUP_NAME_TAKEN");
  expect(accounts.updateGroup(group.groupId, { description: "x" }).description).toBe("x");
  const other = accounts.createGroup({ name: "Other" });
  expectCode(() => accounts.updateGroup(other.groupId, { name: "DOCS" }), "GROUP_NAME_TAKEN");
  expectCode(() => accounts.updateGroup("nope", { name: "z" }), "GROUP_NOT_FOUND");
  expectCode(() => accounts.setGroupMembers(group.groupId, [a, "ghost"]), "GROUP_MEMBER_UNKNOWN");
  expect(accounts.getGroup(group.groupId)!.memberIds).toEqual([]);
  expect(accounts.setGroupMembers(group.groupId, [a, b]).memberCount).toBe(2);
  expect(accounts.setGroupMembers(group.groupId, [b]).memberIds).toEqual([b]);
  expect(accounts.groupsOf(a)).toEqual([]);
  expect(accounts.groupsOf(b)).toEqual([{ groupId: group.groupId, name: "Docs" }]);
  expect(accounts.listGroups().map((g) => [g.name, g.memberCount])).toEqual([["Docs", 1], ["Other", 0]]);
  expect(accounts.deleteGroup(group.groupId)).toBe(true);
  expect(accounts.deleteGroup(group.groupId)).toBe(false);
  expect(accounts.groupsOf(b)).toEqual([]);
});

test("deleting an account removes its group membership", async () => {
  const registry = open();
  const accounts = registry.accounts();
  const a = await user(registry, "alice");
  const group = accounts.createGroup({ name: "G" });
  accounts.setGroupMembers(group.groupId, [a]);
  (registry as unknown as { db: { query(sql: string): { run(...a: unknown[]): unknown } } })
    .db.query("DELETE FROM app_users WHERE user_id=?").run(a);
  expect(accounts.getGroup(group.groupId)!.memberCount).toBe(0);
});

test("admin API CRUD, errors, and members hook", async () => {
  const registry = open();
  const a = await user(registry, "alice");
  const events: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handleAccountAdminRequest(new Request(`http://x/api/admin/v1${path}`, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), registry, { onGroupMembersChanged: (id) => events.push(id) });
    return { status: response!.status, body: await response!.json() as any };
  };
  const created = await call("POST", "/groups", { name: "Team", description: "t" });
  expect(created.status).toBe(201);
  const id = (created.body as AccountGroup).groupId;
  expect((await call("POST", "/groups", { name: "team" })).status).toBe(409);
  expect((await call("POST", "/groups", { name: "x", extra: 1 })).status).toBe(400);
  expect((await call("GET", "/groups")).body).toHaveLength(1);
  expect((await call("PATCH", `/groups/${id}`, { name: "Team2" })).body.name).toBe("Team2");
  expect((await call("PUT", `/groups/${id}/members`, { userIds: ["ghost"] })).status).toBe(400);
  expect((await call("PUT", `/groups/${id}/members`, { userIds: [a, a] })).status).toBe(400);
  expect(events).toEqual([]);
  const put = await call("PUT", `/groups/${id}/members`, { userIds: [a] });
  expect(put.status).toBe(200);
  expect(put.body.memberCount).toBe(1);
  expect((await call("GET", `/groups/${id}`)).body.memberIds).toEqual([a]);
  expect(events).toEqual([id]);
  expect(await call("DELETE", `/groups/${id}`)).toEqual({ status: 200, body: { deleted: true } });
  expect(events).toEqual([id, id]);
  expect((await call("DELETE", `/groups/${id}`)).status).toBe(404);
  expect((await call("GET", `/groups/${id}`)).status).toBe(404);
  expect(events).toHaveLength(2);
});

test("console: bearer reaches groups, session cookie is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-groups-console-"));
  const paths = resolvePaths(root);
  const console = await startAdminConsole({ paths, port: 0, token: "operator-fixture-token" });
  cleanups.push(async () => { await console.stop(); removeAccountTestRoot(root); });
  const bearer = { authorization: "Bearer operator-fixture-token", origin: console.origin, "content-type": "application/json" };
  expect((await fetch(`${console.origin}/api/admin/v1/groups`, { headers: bearer })).status).toBe(200);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const session = await accounts.register({ invitationCode: accounts.createInvitation().code, username: "alice", password: "Password-123456" });
  const denied = await fetch(`${console.origin}/api/admin/v1/groups`, { headers: { cookie: `voxloom_session=${session.sessionToken}` } });
  expect(denied.status).toBe(403);
});

// ---- group -> Agent grants through the operator API ----
import { mkdirSync, realpathSync } from "node:fs";
import { AgentCatalog } from "../src/accounts/agent-catalog.ts";

async function grantFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-grants-api-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => { registry.close(); removeAccountTestRoot(root); });
  const owner = await user(registry, "owner"), member = await user(registry, "member");
  mkdirSync(join(root, "users", owner), { recursive: true });
  const tenant = Registry.open(join(root, "users", owner, "registry.sqlite")); cleanups.push(() => tenant.close());
  const agent = tenant.createAgent({ displayName: "Owner helper", modelId: "secret-model", instructions: "SECRET-INSTRUCTIONS", pzoneAccess: "off" });
  const catalog = new AgentCatalog(paths, registry.accounts());
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handleAccountAdminRequest(new Request(`http://x/api/admin/v1${path}`, { method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), registry, { catalog });
    return { status: response!.status, body: await response!.json() as any };
  };
  return { registry, owner, member, agent, tenant, call };
}
test("grants API: PUT validates every ref against the catalog, GET /groups/:id lists sanitized agents with missing flags", async () => {
  const f = await grantFixture();
  const group = (await f.call("POST", "/groups", { name: "Team" })).body as AccountGroup;
  const ok = await f.call("PUT", `/groups/${group.groupId}/agents`, { agents: [{ ownerAccountId: f.owner, agentId: f.agent.agentId }] });
  expect(ok.status).toBe(200);
  expect(ok.body.agents).toEqual([{ ownerAccountId: f.owner, ownerDisplayName: "owner", agentId: f.agent.agentId, name: "Owner helper",
    serviceProfile: expect.any(Object), enabled: true, revision: f.agent.revision, pzoneAccess: "off",
    // Catalog rows carry the Agent kind, A2A target/publish fields and the runtime hint since the A2A work; still no instructions, model or paths.
    kind: "local", a2aCardUrl: "", a2aAuth: "none", a2aPublished: false, maxTaskRuntimeSeconds: null }]);
  expect(JSON.stringify(ok.body)).not.toMatch(/SECRET|secret-model/);
  for (const bad of [[{ ownerAccountId: f.owner, agentId: "ghost" }], [{ ownerAccountId: "ghost-owner", agentId: f.agent.agentId }], [{ ownerAccountId: f.owner }]]) {
    expect((await f.call("PUT", `/groups/${group.groupId}/agents`, { agents: bad })).status).toBe(400);
  }
  expect((await f.call("PUT", `/groups/${group.groupId}/agents`, { agents: [], extra: 1 })).status).toBe(400);
  expect((await f.call("PUT", `/groups/nope/agents`, { agents: [] })).status).toBe(404);
  expect((await f.call("GET", `/groups/${group.groupId}`)).body.agents).toHaveLength(1);
  f.tenant.setAgentEnabled(f.agent.agentId, false, f.agent.revision);
  expect((await f.call("GET", `/groups/${group.groupId}`)).body.agents[0]).toMatchObject({ enabled: false });
  f.registry.accounts().setGroupAgents(group.groupId, [{ ownerAccountId: f.owner, agentId: "deleted-later" }]);
  expect((await f.call("GET", `/groups/${group.groupId}`)).body.agents).toEqual([{ ownerAccountId: f.owner, agentId: "deleted-later", missing: true }]);
});
test("catalog endpoint and the account's effective Agents", async () => {
  const f = await grantFixture();
  const catalog = await f.call("GET", "/agent-catalog");
  expect(catalog.status).toBe(200);
  expect(catalog.body.agents.map((row: any) => row.agentId)).toEqual([f.agent.agentId]);
  expect(JSON.stringify(catalog.body)).not.toMatch(/SECRET|secret-model/);
  const group = (await f.call("POST", "/groups", { name: "Team" })).body as AccountGroup;
  await f.call("PUT", `/groups/${group.groupId}/members`, { userIds: [f.member] });
  await f.call("PUT", `/groups/${group.groupId}/agents`, { agents: [{ ownerAccountId: f.owner, agentId: f.agent.agentId }] });
  const effective = await f.call("GET", `/users/${f.member}`);
  expect(effective.status).toBe(200);
  expect(effective.body).toMatchObject({ userId: f.member, effectiveAgents: [{ agentId: f.agent.agentId, groups: [{ groupId: group.groupId, name: "Team" }] }] });
  expect((await f.call("GET", `/users/${f.owner}`)).body.effectiveAgents).toEqual([]);
  expect((await f.call("GET", "/users/ghost")).status).toBe(404);
});
test("the gateway refuses the catalog to non-operators", async () => {
  const { proxyAccountRequest } = await import("../src/accounts/gateway.ts");
  const auth = { user: () => ({ userId: "u1", username: "u", displayName: "u", enabled: true }) } as never;
  const response = await proxyAccountRequest(new Request("http://x/api/admin/v1/agent-catalog", { headers: { "x-voxloom-account-id": "u1" } }), { auth, workers: { ensure: async () => { throw new Error("must not be reached"); } } as never, kind: "console" });
  expect(response.status).toBe(403);
});
