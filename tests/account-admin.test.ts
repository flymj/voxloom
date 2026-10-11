import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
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
  return { registry, console, call };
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
