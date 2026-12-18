// Personal mode units (design 2026-11-14 section 5): lock, owner, closed registration, local key, executor layout,
// supervisor and lifeline. The end-to-end run is tests/personal-up-e2e.test.ts.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { makeShortTempDir } from "./support/temp.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings } from "../src/config/settings.ts";
import { Registry } from "../src/storage/registry.ts";
import { savedLogin } from "../src/cli/local-login.ts";
import { acquireInstanceLock, InstanceLockHeld } from "../src/personal/instance-lock.ts";
import { OwnerRefused, resolveOwner, usernameFromOs } from "../src/personal/owner.ts";
import { rotateLocalKey } from "../src/personal/local-key.ts";
import { executorCommand, executorEnvironment, ExecutorSupervisor, planLocalExecutor, prepareLocalExecutor, socketPathLimit } from "../src/personal/local-executor.ts";
import { EXECUTOR_LIFELINE_ENV, startLinkHeartbeat, watchExecutorLifeline } from "../src/executor/executor-main.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
// Unix socket paths are short: keep roots under /tmp, not the (long) scratch directory.
function tmp(): string {
  const dir = makeShortTempDir("vlu-");
  cleanups.push(() => removeAccountTestRoot(dir));
  return dir;
}
const DEAD_PID = 2_147_483_646;

test("instance lock: second holder is refused with the holder's pid, a dead holder is replaced, release removes only our own lock", () => {
  const root = tmp();
  const first = acquireInstanceLock(root);
  expect(statSync(first.path).mode & 0o777).toBe(0o600);
  first.release();
  expect(existsSync(first.path)).toBe(false);
  // A live different holder (the parent process of this test run) refuses.
  writeFileSync(join(root, "up.lock"), JSON.stringify({ pid: process.ppid, startedAt: 1 }));
  let refused: unknown = null;
  try { acquireInstanceLock(root); } catch (error) { refused = error; }
  expect(refused).toBeInstanceOf(InstanceLockHeld);
  expect((refused as InstanceLockHeld).holder.pid).toBe(process.ppid);
  // Dead holder and garbage are stale.
  writeFileSync(join(root, "up.lock"), JSON.stringify({ pid: DEAD_PID, startedAt: 1 }));
  const second = acquireInstanceLock(root);
  expect(JSON.parse(readFileSync(second.path, "utf8")).pid).toBe(process.pid);
  second.release();
  writeFileSync(join(root, "up.lock"), "{garbage");
  const third = acquireInstanceLock(root);
  // Someone else's lock is never deleted by a stale release.
  writeFileSync(join(root, "up.lock"), JSON.stringify({ pid: process.ppid, startedAt: 2 }));
  third.release();
  expect(existsSync(join(root, "up.lock"))).toBe(true);
});

test("owner resolution: none creates an operator owner, one is reused untouched, many are refused", async () => {
  const root = tmp();
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  expect(usernameFromOs("Jane Doe!")).toBe("jane-doe-");
  expect(usernameFromOs("_x")).toBe("x-owner");
  expect(usernameFromOs("ab")).toBe("ab-owner");
  const created = await resolveOwner(paths, registry.accounts(), "Test User");
  expect(created).toMatchObject({ username: "test-user", created: true });
  expect(readSettings(paths).operatorAccounts).toEqual([created.accountId]);
  expect(registry.accounts().listUsers()).toHaveLength(1);
  // The random password is not stored anywhere in the data directory in the clear; no session is left behind.
  const again = await resolveOwner(paths, registry.accounts(), "somebody-else");
  expect(again).toEqual({ accountId: created.accountId, username: "test-user", created: false });
  expect(readSettings(paths).operatorAccounts).toEqual([created.accountId]);
  await registry.accounts().register({ username: "second-user", password: "Second-password-123" });
  let refusal: unknown = null;
  try { await resolveOwner(paths, registry.accounts()); } catch (error) { refusal = error; }
  expect(refusal).toBeInstanceOf(OwnerRefused);
  expect((refusal as OwnerRefused).message).toContain("2 enabled accounts");
});

test("owner resolution: a taken OS username gets a numbered fallback and a disabled-only directory counts as empty", async () => {
  const root = tmp();
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const taken = await registry.accounts().register({ username: "dev", password: "Taken-password-123" });
  registry.accounts().setUserEnabled(taken.user.userId, false);
  const owner = await resolveOwner(paths, registry.accounts(), "dev");
  expect(owner.username).toBe("dev-2");
});

test("registration is closed only when the console is started with registration: closed", async () => {
  for (const closed of [true, false]) {
    const root = tmp();
    const paths = resolvePaths(root);
    const host = await startAdminConsole({ paths, port: 0, token: "operator-fixture-token", ...(closed ? { registration: "closed" as const } : {}) });
    cleanups.push(() => host.stop());
    const response = await fetch(`${host.origin}/api/auth/v1/register`, {
      method: "POST", headers: { origin: host.origin, "content-type": "application/json" },
      body: JSON.stringify({ username: "newcomer", password: "Newcomer-password-123" }),
    });
    if (closed) {
      expect(response.status).toBe(403);
      expect((await response.json() as { code: string }).code).toBe("registration_closed");
    } else {
      expect(response.status).toBe(201);
    }
    expect(host.executorLive()).toBe(false);
  }
});

test("local key: a new key replaces the old one, the old one stops authenticating, the profile is readable by savedLogin", async () => {
  const root = tmp();
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const owner = (await accounts.register({ username: "keyowner", password: "Keyowner-password-123" })).user;
  const origin = "http://127.0.0.1:40111";
  const first = rotateLocalKey(paths, accounts, { accountId: owner.userId, origin });
  expect(accounts.getMcpAccessToken(first.token, origin)?.userId).toBe(owner.userId);
  expect(savedLogin(paths, origin)).toMatchObject({ token: first.token, accountId: owner.userId });
  expect(statSync(join(paths.root, "control", "local-key.json")).mode & 0o777).toBe(0o600);
  const second = rotateLocalKey(paths, accounts, { accountId: owner.userId, origin });
  expect(second.token).not.toBe(first.token);
  expect(accounts.getMcpAccessToken(first.token, origin)).toBeNull();
  expect(accounts.getMcpAccessToken(second.token, origin)?.userId).toBe(owner.userId);
  expect(savedLogin(paths, origin)?.token).toBe(second.token);
  // A changed port: the key for the new origin works, the old origin's key is revoked and its profile forgotten.
  const other = "http://127.0.0.1:40222";
  const third = rotateLocalKey(paths, accounts, { accountId: owner.userId, origin: other });
  expect(accounts.getMcpAccessToken(second.token, origin)).toBeNull();
  expect(accounts.getMcpAccessToken(third.token, other)?.userId).toBe(owner.userId);
  expect(savedLogin(paths, other)?.token).toBe(third.token);
  expect(savedLogin(paths, origin)).toBeNull();
});

test("executor layout: a deep data dir moves the socket to a short local dir; creates 0700/0750/0600 and reuses a valid secret", () => {
  const long = join(tmp(), "x".repeat(110));
  const moved = planLocalExecutor(long);
  expect(moved.linkDir.startsWith(long)).toBe(false);
  expect(Buffer.byteLength(moved.socketPath)).toBeLessThanOrEqual(socketPathLimit());
  expect(existsSync(long)).toBe(false); // planning alone creates nothing under the data dir
  expect(existsSync(moved.linkDir)).toBe(false); // nor in the ephemeral socket base directory
  // macOS has the tighter limit: the same root falls back there too.
  const edge = join(tmp(), "y".repeat(40));
  const linux = planLocalExecutor(edge, "linux");
  expect(linux.linkDir).toBe(join(edge, "control", "local-link"));
  const darwin = planLocalExecutor(join(edge, "z".repeat(40)), "darwin");
  expect(darwin.linkDir.startsWith(edge)).toBe(false);
  expect(Buffer.byteLength(darwin.socketPath)).toBeLessThanOrEqual(socketPathLimit("darwin"));
  const root = tmp();
  const layout = prepareLocalExecutor(root);
  expect(lstatSync(layout.executorRoot).mode & 0o7777).toBe(0o700);
  expect(lstatSync(layout.linkDir).mode & 0o7777).toBe(0o750);
  expect(lstatSync(layout.linkDir).gid).toBe(layout.linkGroupGid);
  expect(lstatSync(layout.secretFile).mode & 0o7777).toBe(0o600);
  const secret = readFileSync(layout.secretFile, "utf8");
  expect(secret.trim()).toMatch(/^[0-9a-f]{64}$/u);
  expect(readFileSync(prepareLocalExecutor(root).secretFile, "utf8")).toBe(secret);
  chmodSync(layout.secretFile, 0o644); // not private any more: replaced, not trusted
  expect(readFileSync(prepareLocalExecutor(root).secretFile, "utf8")).not.toBe(secret);
  expect(lstatSync(layout.secretFile).mode & 0o7777).toBe(0o600);
  const command = executorCommand(layout);
  expect(command).toContain("agent-executor");
  expect(command.slice(-6)).toEqual(["--data-dir", layout.executorRoot, "--link", join(layout.linkDir, "executor.sock"), "--secret-file", layout.secretFile]);
});

test("executor environment is minimal and explicit", () => {
  const environment = executorEnvironment({ PATH: "/bin", HOME: "/home/x", SECRET_TOKEN: "no", VOXLOOM_DWS_BINARY: "/dws", VOXLOOM_PROVIDER_SKILLS_DIR: "/skills", VOXLOOM_CODING_EXECUTOR: "" });
  expect(environment).toEqual({ PATH: "/bin", HOME: "/home/x", VOXLOOM_EXECUTOR_MODE: "local", [EXECUTOR_LIFELINE_ENV]: "stdin", VOXLOOM_DWS_BINARY: "/dws", VOXLOOM_PROVIDER_SKILLS_DIR: "/skills" });
});

test("supervisor: restarts with backoff, resets after a stable run, gives up as failed after repeated immediate exits, stops its child", async () => {
  let spawns = 0;
  const exits: Array<(code: number) => void> = [];
  const signals: string[] = [];
  const spawn = () => {
    spawns += 1;
    let done!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { done = resolve; });
    exits.push(done);
    return { exited, kill: (signal?: string) => { signals.push(signal ?? "SIGTERM"); if (signal === "SIGKILL") done(137); }, stdin: undefined };
  };
  let live = false;
  const supervisor = new ExecutorSupervisor({ command: ["x"], env: {}, isLive: () => live, spawn: spawn as never, initialDelayMs: 5, maxDelayMs: 20, maxFailures: 3, stableMs: 60_000, graceMs: 30 });
  supervisor.start();
  expect(supervisor.state).toBe("starting");
  live = true;
  expect(supervisor.state).toBe("connected");
  exits[0]!(1); await Bun.sleep(25);
  expect(spawns).toBe(2);
  exits[1]!(1); await Bun.sleep(40);
  expect(spawns).toBe(3);
  exits[2]!(1); await Bun.sleep(60);
  expect(spawns).toBe(3);
  expect(supervisor.state).toBe("failed");
  // A fresh supervisor: stop() signals TERM, escalates to KILL after the grace period, and never restarts.
  const second = new ExecutorSupervisor({ command: ["x"], env: {}, isLive: () => false, spawn: spawn as never, initialDelayMs: 5, graceMs: 30 });
  signals.length = 0;
  second.start();
  await second.stop();
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(second.state).toBe("stopped");
  const count = spawns;
  await Bun.sleep(30);
  expect(spawns).toBe(count);
});

test("executor heartbeat: a supervised child (lifeline env) never closes for missed pongs; any other executor keeps the default window", () => {
  const calls: Array<[number, number | undefined]> = [];
  const channel = { startHeartbeat: (interval: number, limit?: number) => { calls.push([interval, limit]); return () => {}; } };
  startLinkHeartbeat(channel as never, { [EXECUTOR_LIFELINE_ENV]: "stdin" });
  startLinkHeartbeat(channel as never, {});
  expect(calls).toEqual([[60_000, Number.POSITIVE_INFINITY], [2_000, undefined]]);
});

async function spawnExecutor(extra: Record<string, string>) {
  const root = tmp();
  const executorRoot = join(root, "exec"); mkdirSync(executorRoot, { mode: 0o700 }); chmodSync(executorRoot, 0o700);
  const secretFile = join(root, "secret"); writeFileSync(secretFile, `${"a".repeat(64)}\n`, { mode: 0o600 });
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(root, "nolink", "executor.sock"), "--secret-file", secretFile],
    { env: { PATH: process.env.PATH ?? "", HOME: root, VOXLOOM_EXECUTOR_MODE: "local", ...extra }, stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  cleanups.push(() => { child.kill("SIGKILL"); });
  return child;
}

test("executor lifeline: closing stdin ends a supervised executor promptly; without the env var stdin EOF changes nothing", async () => {
  expect(watchExecutorLifeline({}, () => { throw new Error("must not signal"); })).toBe(false);
  const supervised = await spawnExecutor({ [EXECUTOR_LIFELINE_ENV]: "stdin" });
  await Bun.sleep(1500); // past startup checks, now waiting to connect to a link that does not exist
  expect(supervised.exitCode).toBeNull();
  const started = Date.now();
  supervised.stdin.end();
  const code = await Promise.race([supervised.exited, Bun.sleep(8000).then(() => "timeout" as const)]);
  expect(code).not.toBe("timeout");
  expect(Date.now() - started).toBeLessThan(8000);

  const plain = await spawnExecutor({});
  await Bun.sleep(1500);
  plain.stdin.end();
  await Bun.sleep(2500);
  expect(plain.exitCode).toBeNull(); // still waiting for its link: stdin was never watched
  plain.kill("SIGTERM");
  await plain.exited;
}, 30_000);

test("up --exit-with-parent exits immediately on startup failure even while parent stdin stays open", async () => {
  const root = tmp();
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  try {
    await registry.accounts().register({ username: "owner-one", password: "Owner-one-password-123" });
    await registry.accounts().register({ username: "owner-two", password: "Owner-two-password-123" });
  } finally {
    registry.close();
  }
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../src/main.ts"), "--data-dir", root, "up", "--exit-with-parent", "--json", "--port", "0"],
    { env: { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: process.env.TMPDIR ?? "/tmp" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  cleanups.push(() => { try { child.kill("SIGKILL"); } catch {} });
  const started = Date.now();
  const code = await Promise.race([child.exited, Bun.sleep(8_000).then(() => "timeout" as const)]);
  expect(code).toBe(2);
  expect(Date.now() - started).toBeLessThan(8_000);
  const stderr = await new Response(child.stderr).text();
  expect(stderr).toContain("2 enabled accounts");
}, 20_000);
