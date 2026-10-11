import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { AccountStore, type AccountUser } from "../src/accounts/store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

async function fixture(kind: "console" | "workbench", workerFailure = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-knowledge-lifecycle-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const users: AccountUser[] = [];
  for (const username of ["alice", "bobby"]) {
    const session = await accounts.register({ invitationCode: invitation.code, username, password: "Account-password-123" });
    users.push(session.user);
  }
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  const supervisor = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path.endsWith(`/${users[0]!.userId}/ensure`)) {
      entered.resolve();
      await release.promise;
    }
    return new Response(null, { status: 204 });
  } });
  const oldUrl = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  const oldToken = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = supervisor.url.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "s".repeat(32);
  cleanups.push(() => {
    if (oldUrl === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
    else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = oldUrl;
    if (oldToken === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
    else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = oldToken;
    release.resolve();
    supervisor.stop(true);
  });
  const ticks: Array<() => void> = [];
  const setInterval = globalThis.setInterval;
  const interval = spyOn(globalThis, "setInterval").mockImplementation((...args: Parameters<typeof setInterval>) => {
    if (args[1] === 5_000) ticks.push(() => args[0]());
    return setInterval(...args);
  });
  cleanups.push(() => interval.mockRestore());
  const snapshots = spyOn(AccountStore.prototype, "listUsers");
  cleanups.push(() => snapshots.mockRestore());
  let workerCalls = 0;
  const pool = {
    ensure: async () => { throw new Error("unused"); },
    reconcile: async () => { workerCalls += 1; if (workerFailure) throw new Error("worker unavailable"); },
    close: async () => {},
  };
  let stop: () => Promise<void>;
  let started: Promise<unknown>;
  if (kind === "console") {
    const pending = startAdminConsole({ paths, port: 0, accountWorkers: pool, token: "private-console-token" });
    started = pending;
    stop = async () => { await (await pending).stop(); };
  } else {
    const credentials = CredentialStore.open(paths.credentialsFile);
    const connection = ensureWorkbenchConnection(registry, credentials);
    const adapter = new WorkbenchAdapter({
      paths, registry, credentials, accountWorkers: pool,
      listen: { hostname: "127.0.0.1", port: 0 },
      acceptInbound: async () => ({ inboxId: "unused", duplicate: false }),
    });
    started = adapter.connect(connection);
    stop = () => adapter.stopListening();
  }
  cleanups.push(async () => { release.resolve(); await started; await stop(); });
  return { accounts, users, entered, release, requests, ticks, started, stop, workerCalls: () => workerCalls, snapshots };
}

for (const kind of ["console", "workbench"] as const) {
  test(`${kind} knowledge waits do not delay startup or worker reconciliation`, async () => {
    const f = await fixture(kind);
    await f.entered.promise;
    expect(await Promise.race([f.started.then(() => true), Bun.sleep(100).then(() => false)])).toBe(true);
    f.ticks.forEach((tick) => tick());
    await until(() => f.workerCalls() >= 2);
    f.ticks.forEach((tick) => tick());
    await Bun.sleep(20);
    expect(f.requests).toEqual([`/v1/tenants/${f.users[0]!.userId}/ensure`]);
    expect(f.snapshots).toHaveBeenCalledTimes(1);
  });

  test(`${kind} rechecks disabled accounts after an earlier supervisor wait`, async () => {
    const f = await fixture(kind);
    await f.entered.promise;
    for (const user of f.users) f.accounts.setUserEnabled(user.userId, false);
    f.release.resolve();
    await f.started;
    await until(() => f.requests.length >= 3);
    expect(f.requests).toEqual([
      `/v1/tenants/${f.users[0]!.userId}/ensure`,
      `/v1/tenants/${f.users[0]!.userId}/stop`,
      `/v1/tenants/${f.users[1]!.userId}/stop`,
    ]);
  });

  test(`${kind} shutdown cancels knowledge reconciliation without late tenant requests`, async () => {
    const f = await fixture(kind);
    await f.entered.promise;
    const stopped = f.stop();
    expect(await Promise.race([stopped.then(() => true), Bun.sleep(100).then(() => false)])).toBe(true);
    f.release.resolve();
    await f.started;
    await stopped;
    f.ticks.forEach((tick) => tick());
    await Bun.sleep(30);
    expect(f.requests).toEqual([`/v1/tenants/${f.users[0]!.userId}/ensure`]);
  });

  test(`${kind} worker failure does not suppress knowledge lifecycle reconciliation`, async () => {
    const f = await fixture(kind, true);
    await until(() => f.requests.length > 0);
    expect(f.requests[0]).toBe(`/v1/tenants/${f.users[0]!.userId}/ensure`);
  });
}
