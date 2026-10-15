import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { Registry } from "../src/storage/registry.ts";
import { handleAccountAdminRequest } from "../src/accounts/admin-api.ts";

const fixtures: Array<{ root: string; registry: Registry; stop: () => Promise<void> }> = [];
afterEach(async () => {
  for (const item of fixtures.splice(0)) {
    await item.stop();
    item.registry.close();
    removeAccountTestRoot(item.root);
  }
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-account-admin-"));
  const paths = resolvePaths(root);
  const console = await startAdminConsole({ paths, port: 0, token: "operator-fixture-token" });
  const registry = Registry.open(paths.registryDb);
  fixtures.push({ root, registry, stop: () => console.stop() });
  const headers = { authorization: "Bearer operator-fixture-token", origin: console.origin, "content-type": "application/json" };
  const call = (path: string, body?: unknown) => fetch(`${console.origin}/api/admin/v1${path}`, {
    method: body === undefined ? "GET" : "POST", headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { registry, console, call, paths };
}

test("operator can issue and revoke invitation codes, but listing never returns the secret", async () => {
  const { call } = await fixture();
  const issued = await call("/invitations", { maxUses: 3 });
  expect(issued.status).toBe(201);
  const invitation = await issued.json() as { invitationId: string; code: string };
  expect(invitation.code).toHaveLength(43);
  const listed = await call("/invitations");
  const body = await listed.json() as Array<{ maxUses: number }>;
  expect(body[0]!.maxUses).toBe(3);
  expect(JSON.stringify(body)).not.toContain(invitation.code);
  expect((await call(`/invitations/${invitation.invitationId}/revoke`, {})).status).toBe(200);
  const after = await (await call("/invitations")).json() as Array<{ revoked: boolean }>;
  expect(after[0]!.revoked).toBe(true);
});

test("account sessions do not authorize administration, while admin reset and disable revoke them", async () => {
  const { registry, console, call } = await fixture();
  const accounts = registry.accounts();
  const session = await accounts.register({ invitationCode: accounts.createInvitation().code, username: "alice", password: "Alice-password-123" });
  const unauthorized = await fetch(`${console.origin}/api/admin/v1/users`, {
    headers: { cookie: `voxloom_session=${session.sessionToken}` },
  });
  expect(unauthorized.status).toBe(403);
  const users = await (await call("/users")).json() as Array<{ userId: string }>;
  expect(users.map((item) => item.userId)).toEqual([session.user.userId]);
  expect((await call(`/users/${session.user.userId}/reset-password`, { password: "New-alice-password-456" })).status).toBe(200);
  expect(accounts.getSession(session.sessionToken)).toBeNull();
  const next = await accounts.login({ username: "alice", password: "New-alice-password-456" });
  expect((await call(`/users/${session.user.userId}/disable`, {})).status).toBe(200);
  expect(accounts.getSession(next.sessionToken)).toBeNull();
});

test("platform accounts do not expose the obsolete machine-catalog grant API", async () => {
  const { registry } = await fixture();
  const response = await handleAccountAdminRequest(new Request("http://localhost/api/admin/v1/users/example/knowledge-bases", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kbId: "machine-kb" }),
  }), registry);
  expect(response?.status).toBe(404);
});

test("operator grants and revokes DingTalk tasks without changing other users or the access mode", async () => {
  const { registry, console, call } = await fixture();
  const accounts = registry.accounts();
  const first = await accounts.register({ username: "task-first", password: "password-long-123" });
  const second = await accounts.register({ username: "task-second", password: "password-long-123" });
  const path = `/users/${first.user.userId}/channel-task-permission`;
  const change = (enabled: boolean) => call(path, { enabled });
  expect((await change(true)).status).toBe(200);
  const users = await (await call("/users")).json() as Array<{ userId: string; channelTaskPermission: { mode: string; enabled: boolean } }>;
  expect(users.find(user => user.userId === first.user.userId)?.channelTaskPermission).toEqual({ mode: "allowlist", enabled: true });
  expect(users.find(user => user.userId === second.user.userId)?.channelTaskPermission).toEqual({ mode: "allowlist", enabled: true });
  const denied = await fetch(`${console.origin}/api/admin/v1${path}`, { method: "POST", headers: { cookie: `voxloom_session=${first.sessionToken}`, origin: console.origin, "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
  expect(denied.status).toBe(403);
  expect((await change(false)).status).toBe(200);
  expect((await change(false)).status).toBe(200);
  expect(accounts.channelTaskPermission(first.user.userId)).toBe(false);
  expect(accounts.channelTaskPermission(second.user.userId)).toBe(true);
  expect((await call("/users/missing/channel-task-permission", { enabled: true })).status).toBe(404);
  expect((await call(path, { enabled: "yes" })).status).toBe(400);
});

test("bound-user policy cannot be silently changed through the allowlist control", async () => {
  const { registry, call, paths } = await fixture();
  const account = await registry.accounts().register({ username: "bound-user", password: "password-long-123" });
  writeSettings(paths, { channelTaskAccess: "bound_users" });
  expect((await call(`/users/${account.user.userId}/channel-task-permission`, { enabled: true })).status).toBe(409);
  expect(readSettings(paths).channelTaskAccess).toBe("bound_users");
  expect(readSettings(paths).channelTaskUsers).toEqual([]);
});

test("Agent deletion API checks state and revision, and removes only the current definition", async () => {
  const { registry, console } = await fixture();
  let agent = registry.createAgent({ displayName: "delete-me", modelId: "fixture:model" });
  const remove = (expectedRevision: number) => fetch(`${console.origin}/api/admin/v1/agents/${agent.agentId}`, {
    method: "DELETE", headers: { authorization: "Bearer operator-fixture-token", origin: console.origin, "content-type": "application/json" }, body: JSON.stringify({ expectedRevision }),
  });
  expect((await remove(agent.revision)).status).toBe(409);
  agent = registry.setAgentEnabled(agent.agentId, false, agent.revision);
  expect((await remove(1)).status).toBe(409);
  expect((await remove(agent.revision)).status).toBe(200);
  expect(registry.getAgent(agent.agentId)).toBeNull();
  expect(registry.getAgentRevision(agent.agentId, 1)).not.toBeNull();
});
