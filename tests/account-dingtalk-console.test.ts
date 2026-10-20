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

test("the real console keeps the identity list and unbinding in the platform account store", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-binding-console-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const alice = await accounts.register({ username: "alice", password: "Alice-password-123" });
  const bob = await accounts.register({ username: "bobby", password: "Bobby-password-123" });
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
  const identity = { clientId: "configured-robot", corpId: "corp-1", subjectKind: "staff" as const, subjectId: "staff-123", displayName: "测试本人" };
  // Challenge routes are gone; the status has no challenge and lists the enabled robots by name.
  expect((await call(alice, "/challenges", "POST", {})).status).toBe(404);
  expect(await (await call(bob)).json()).toEqual({ bindings: [], robots: [], accountOrigin: "console", hasPassword: true });
  const bound = accounts.dingtalkBindings().bindAutoProvisioned(alice.user.userId, identity);
  const status = await (await call(alice)).json() as any;
  expect(status.bindings).toMatchObject([{ bindingId: bound.bindingId, identity, kind: "auto" }]);
  expect(accounts.dingtalkBindings().resolve(identity)?.userId).toBe(alice.user.userId);
  expect((await call(bob, `/bindings/${bound.bindingId}`, "DELETE")).status).toBe(404);
  expect((await call(alice, `/bindings/${bound.bindingId}`, "DELETE")).status).toBe(204);
  expect(accounts.dingtalkBindings().resolve(identity)).toBeNull();
  expect(workerCalls).toBe(0);
});
