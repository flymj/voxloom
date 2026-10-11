import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function roots() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "personal-console-root-")));
  cleanups.push(() => removeAccountTestRoot(base));
  const canonical = join(base, "platform"), alias = join(base, "configured-platform");
  mkdirSync(canonical, { mode: 0o700 }); symlinkSync(canonical, alias);
  return { canonical, alias };
}
const workers = { ensure: async () => { throw new Error("Personal cached reads must stay in the parent"); }, reconcile: async () => {}, close: async () => {} };

test("normal console resolves trusted configured root alias for cached personal reads", async () => {
  for (const name of ["VOXLOOM_DWS_BINARY", "VOXLOOM_DWS_SHA256", "VOXLOOM_A1_BINARY", "VOXLOOM_A1_SHA256", "VOXLOOM_GH_BINARY", "VOXLOOM_GH_SHA256", "VOXLOOM_PERSONAL_PROVIDER_SANDBOX"]) {
    const saved = process.env[name]; delete process.env[name];
    cleanups.push(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
  }
  const { canonical, alias } = roots();
  const registry = Registry.open(resolvePaths(alias, {}).registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts(), invitation = accounts.createInvitation();
  const session = await accounts.register({ username: "caller", password: "Account-password-123", invitationCode: invitation.code });
  const store = PersonalControlStore.open(canonical, { isUserEnabled: id => accounts.getUser(id)?.enabled === true });
  cleanups.push(() => store.close());
  // Synthetic cached identity fixture; does not perform or claim live DWS authentication.
  installAccountTestPlugin(store, session.user.userId, "dws");
  const claim = store.claimProvider(session.user.userId, "dws", "auth"), attempt = crypto.randomUUID();
  const candidate = store.beginCandidate(claim, attempt);
  store.activateCandidate(claim, attempt, candidate.generation,
    { subjectId: "synthetic-caller", displayName: "Cached caller", organizationId: null }, [{ id: "dws", ready: true, reason: null }]);
  store.releaseClaim(claim); store.close();
  const host = await startAdminConsole({ paths: resolvePaths(alias, {}), port: 0, accountWorkers: workers });
  cleanups.push(() => host.stop());
  const response = await fetch(host.origin + "/api/auth/v1/personal-accounts", { headers: { cookie: `voxloom_session=${session.sessionToken}` } });
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(JSON.parse(body)).toEqual([
    { provider: "a1", generation: 0, state: "not_connected", identity: null, checkedAt: null,
      capabilities: [{ id: "a1", ready: false, reason: "not_connected" }, { id: "acode", ready: false, reason: "not_connected" }],
      runtime: { runMode: "unsandboxed", ready: true, reason: null } },
    { provider: "dws", generation: 1, state: "connected", identity: { subjectId: "synthetic-caller", displayName: "Cached caller", organizationId: null }, checkedAt: expect.any(Number),
      capabilities: [{ id: "dws", ready: false, reason: "personal_executor_unavailable" }], // cached ready, but no executor session: the gate holds readiness back
      // The explicit fixture deployment is ready; the missing executor still holds account capability readiness back.
      runtime: { runMode: "unsandboxed", ready: true, reason: null } },
    { provider: "github", generation: 0, state: "not_connected", identity: null, checkedAt: null,
      capabilities: [{ id: "github", ready: false, reason: "not_connected" }],
      runtime: { runMode: "unsandboxed", ready: true, reason: null } },
  ]);
  expect(body).not.toContain(canonical); expect(body).not.toContain(alias);
  expect(realpathSync(join(alias, "control/personal-tools.sqlite"))).toBe(join(canonical, "control/personal-tools.sqlite"));
  await host.stop();
  const service = new PersonalToolsService({ platformRoot: canonical, isUserEnabled: id => accounts.getUser(id)?.enabled === true, resolveAgent: () => null });
  cleanups.push(() => service.close());
  expect((await service.accounts(session.user.userId))[1]?.identity?.subjectId).toBe("synthetic-caller");
});

test("direct service and store continue rejecting configured root aliases", () => {
  const { alias } = roots();
  for (const open of [
    () => PersonalControlStore.open(alias, { isUserEnabled: () => true }),
    () => new PersonalToolsService({ platformRoot: alias, isUserEnabled: () => true, resolveAgent: () => null }),
  ]) {
    let caught: unknown;
    try { open(); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "INVALID_INPUT" });
  }
});

test("aliased normal console still refuses unsupported canonical private schema", async () => {
  const { canonical, alias } = roots();
  const store = PersonalControlStore.open(canonical, { isUserEnabled: () => true }); store.close();
  const db = new Database(join(canonical, "control/personal-tools.sqlite")); db.exec("PRAGMA user_version=3"); db.close();
  await expect(startAdminConsole({ paths: resolvePaths(alias, {}), port: 0, accountWorkers: workers })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  const inspected = new Database(join(canonical, "control/personal-tools.sqlite"), { readonly: true, create: false });
  try { expect(inspected.query("PRAGMA user_version").get()).toEqual({ user_version: 3 }); } finally { inspected.close(); }
});
