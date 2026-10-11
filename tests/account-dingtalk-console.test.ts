import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

test("the real console keeps the full binding lifecycle in the platform account store", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-binding-console-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const alice = await accounts.register({ username: "alice", password: "Alice-password-123", invitationCode: invitation.code });
  const bob = await accounts.register({ username: "bobby", password: "Bobby-password-123", invitationCode: invitation.code });
  let workerCalls = 0;
  const server = await startAdminConsole({ paths, port: 0, token: "test-operator-token-not-used", accountWorkers: {
    ensure: async () => { workerCalls++; throw new Error("Binding must not be proxied to an account worker"); },
    reconcile: async () => {}, close: async () => {},
  } });
  cleanups.push(() => server.stop());
  const call = (session: typeof alice, suffix = "", method = "GET", body?: unknown) => fetch(server.origin + "/api/auth/v1/dingtalk" + suffix, {
    method, redirect: "error", headers: {
      cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId,
      origin: server.origin, "content-type": "application/json",
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const created = await call(alice, "/challenges", "POST", {});
  expect(created.status).toBe(201);
  const issued = await created.json() as any;
  expect(issued.command).toBe(`绑定 ${issued.code}`);
  expect(created.headers.get("cache-control")).toBe("no-store");
  const identity = { clientId: "configured-robot", corpId: "", subjectKind: "staff" as const, subjectId: "staff-123", displayName: "测试本人" };
  // Only the trusted ingress writes this observation. No public route accepts an identity.
  expect(accounts.dingtalkBindings().observe(issued.code, identity, "synthetic-private-message")).toBe("observed");
  const observed = await (await call(alice)).json() as any;
  expect(observed.challenge.identity).toEqual(identity);
  expect(observed.bindings).toEqual([]);
  expect(JSON.stringify(observed)).not.toContain(issued.code);
  const other = await (await call(bob)).json() as any;
  expect(other).toEqual({ challenge: null, bindings: [] });
  expect((await call(bob, `/challenges/${issued.challenge.challengeId}/confirm`, "POST", {})).status).toBe(404);
  const response = await call(alice, `/challenges/${issued.challenge.challengeId}/confirm`, "POST", {});
  expect(response.status).toBe(200);
  const { binding } = await response.json() as any;
  expect(accounts.dingtalkBindings().resolve(identity)?.userId).toBe(alice.user.userId);
  expect((await call(bob, `/bindings/${binding.bindingId}`, "DELETE")).status).toBe(404);
  expect((await call(alice, `/bindings/${binding.bindingId}`, "DELETE")).status).toBe(204);
  expect(accounts.dingtalkBindings().resolve(identity)).toBeNull();
  expect(workerCalls).toBe(0);
});
