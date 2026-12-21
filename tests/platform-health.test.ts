import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectPlatformHealth, HEALTH_EXCEPTION_CAP, type PersonalHealthPort } from "../src/admin/platform-health.ts";
import { handleAccountAdminRequest } from "../src/accounts/admin-api.ts";
import { proxyAccountRequest } from "../src/accounts/gateway.ts";
import { ensureLocalAutomationResources } from "../src/automation/scheduler.ts";
import { collectPlatformRooms } from "../src/admin/platform-rooms.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsStateRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const NOW = Date.now();
const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) { try { fn(); } catch { /* best effort */ } } });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-platform-health-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const platform = Registry.open(paths.registryDb); cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const make = async (username: string, displayName: string) => (await accounts.register({ username, password: "Password-123456", displayName })).user.userId;
  const tenant = (userId: string) => {
    mkdirSync(join(root, "users", userId), { recursive: true });
    const registry = Registry.open(join(root, "users", userId, "registry.sqlite")); cleanups.push(() => registry.close());
    return registry;
  };
  const healthy = await make("healthy", "A 健康"), broken = await make("broken", "B 异常"), unreadable = await make("unreadable", "C 不可读"), idle = await make("idle", "D 无库");
  const h = tenant(healthy);
  const ok = h.createConnection({ displayName: "ok", clientId: "c1", robotCode: "r1", secretRef: "s1", secretGeneration: 1 });
  h.updateConnectionHealth(ok.connectionId, "ready", "");
  const b = tenant(broken);
  const stopped = b.createConnection({ displayName: "stopped-bot", clientId: "c2", robotCode: "r2", secretRef: "s2", secretGeneration: 1 });
  b.updateConnectionHealth(stopped.connectionId, "stopped", "down");
  const stale = b.createConnection({ displayName: "stale-bot", clientId: "c3", robotCode: "r3", secretRef: "s3", secretGeneration: 1 });
  b.updateConnectionHealth(stale.connectionId, "ready", "");
  (b as unknown as { db: { query(sql: string): { run(...a: unknown[]): unknown } } }).db.query("UPDATE connections SET health_checked_at=1 WHERE connection_id=?").run(stale.connectionId);
  const agent = b.createAgent({ displayName: "Assistant", modelId: "m" });
  const resources = ensureLocalAutomationResources(b, resolvePaths(join(root, "users", broken)), NOW);
  const routine = b.createRoutine({ displayName: "nightly", agentId: agent.agentId, message: "go", everySeconds: 3600, firstRunAt: NOW + 1_000, workspacePoolId: resources.workspacePoolId }, NOW);
  const queued = b.enqueueRoutineNow(routine.routineId, NOW + 5_000);
  if (b.claimAutomationJob("w", resources.nodeId, NOW + 6_000, 60_000) === null) throw new Error("fixture: no job claimed");
  b.failAutomationJob(queued.jobId, "w", "boom", NOW + 7_000);
  // Delivery failure: a bound installation + coding schedule + failed notification.
  const live = b.createConnection({ displayName: "bound-bot", clientId: "c4", robotCode: "r4", secretRef: "s4", secretGeneration: 1 });
  b.updateConnectionHealth(live.connectionId, "ready", "");
  (b as unknown as { db: { query(sql: string): { run(...a: unknown[]): unknown } } }).db.query("UPDATE connections SET health_checked_at=? WHERE connection_id=?").run(Date.now() + 3_600_000, live.connectionId);
  b.discover({ provider: "dingtalk", connectionId: live.connectionId, conversationId: "bound-room", conversationKind: "group", displayName: "room", seenAt: NOW });
  const installation = b.bindGroup(live.connectionId, "bound-room", agent.agentId, null);
  const raw = new Database(join(root, "users", broken, "registry.sqlite"));
  raw.query("INSERT INTO coding_task_schedule(task_id,installation_id,status,attempt_count,available_at,created_at,updated_at) VALUES('task-aaaaaaaa-1',?,'completed',1,1,1,1)").run(installation.installationId);
  raw.query("INSERT INTO coding_notification_schedule(task_id,installation_id,status,attempt_count,available_at,created_at,updated_at) VALUES('task-aaaaaaaa-1',?,'failed',3,1,1,1)").run(installation.installationId);
  raw.close();
  mkdirSync(join(root, "users", unreadable), { recursive: true });
  writeFileSync(join(root, "users", unreadable, "registry.sqlite"), "this is not a database");
  const personal: PersonalHealthPort = {
    waitingForAccount: () => [{ userId: broken, requestId: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", providers: ["dws"] }, { userId: healthy, requestId: "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa", providers: ["dws"] }],
    activeAuthProviders: userId => new Set(userId === healthy ? ["dws"] : []),
  };
  return { root, paths, platform, accounts, healthy, broken, unreadable, idle, h, b, stopped, stale, routine, personal, tenant, make };
}

test("a healthy tenant yields nothing; each exception kind appears once for the broken tenant, labelled and linked", async () => {
  const f = await fixture();
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, personal: f.personal, now: NOW + 1_000 });
  expect(health.accounts).toBe(4);
  expect(health.exceptions.filter(item => item.accountId === f.healthy)).toEqual([]);
  const mine = health.exceptions.filter(item => item.accountId === f.broken);
  expect(mine.map(item => item.kind)).toEqual(["connection_attention", "connection_attention", "delivery_failed", "routine_stopped", "task_waiting_expired"]);
  for (const item of mine) { expect(item.accountDisplayName).toBe("B 异常"); expect(item.link).toMatch(/^#health\//); expect(item.label.length).toBeGreaterThan(0); }
  expect(mine.find(item => item.kind === "delivery_failed")!.objectId).toBe("task-aaaaaaaa-1");
  expect(mine.find(item => item.kind === "task_waiting_expired")!.objectId).toBe("11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
});
test("an unreadable registry is listed as unknown, never counted as healthy; an account without a registry is neither", async () => {
  const f = await fixture();
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, personal: f.personal, now: NOW + 1_000 });
  expect(health.unknown).toEqual([{ accountId: f.unreadable, reason: "registry_unreadable" }]);
  expect(health.exceptions.some(item => item.accountId === f.unreadable)).toBe(false);
  expect(health.unknown.some(item => item.accountId === f.idle)).toBe(false);
});
test("a failing personal-task read becomes unknown instead of zero", async () => {
  const f = await fixture();
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, personal: { waitingForAccount: () => { throw new Error("x"); }, activeAuthProviders: () => new Set() }, now: NOW + 1_000 });
  expect(health.unknown).toContainEqual({ accountId: "*", reason: "personal_tasks_unreadable" });
  expect(health.exceptions.some(item => item.kind === "task_waiting_expired")).toBe(false);
});
test("accounts are ordered by display name and disabled accounts are skipped", async () => {
  const f = await fixture();
  f.accounts.setUserEnabled(f.healthy, false);
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, personal: f.personal, now: NOW + 1_000 });
  expect(health.accounts).toBe(3);
  expect([...new Set(health.exceptions.map(item => item.accountDisplayName))]).toEqual(["B 异常"]);
});
test("pending rooms: discovered conversations on provisioned connections without an active installation, summed", async () => {
  const f = await fixture();
  const connection = f.b.createConnection({ displayName: "provisioned", clientId: "c9", robotCode: "r9", secretRef: "s9", secretGeneration: 1 });
  f.b.updateConnectionHealth(connection.connectionId, "ready", "");
  const other = f.b.createConnection({ displayName: "own", clientId: "c10", robotCode: "r10", secretRef: "s10", secretGeneration: 1 });
  writeProvisionsStateRoot(join(f.root, "users", f.broken), { digest: "d", appliedAt: new Date(NOW).toISOString(), errors: [], providers: {}, channels: { shared: { digest: "x", connectionId: connection.connectionId, retired: false } } } as never);
  for (const [id, conn] of [["g1", connection], ["g2", connection], ["g3", other]] as const) f.b.discover({ provider: "dingtalk", connectionId: conn.connectionId, conversationId: id, conversationKind: "group", displayName: id, seenAt: NOW });
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, now: NOW + 1_000 });
  expect(health.rooms.pending).toBe(2);
  // One definition: the 群接入 page's collector says the same.
  expect(collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW + 1_000 }).pending).toHaveLength(health.rooms.pending);
});
test("exceptions are capped at 200 and the cap is reported", async () => {
  const f = await fixture();
  for (let i = 0; i < HEALTH_EXCEPTION_CAP + 20; i += 1) {
    const connection = f.b.createConnection({ displayName: `bot-${String(i).padStart(3, "0")}`, clientId: `cap-${i}`, robotCode: `cap-r-${i}`, secretRef: `cap-s-${i}`, secretGeneration: 1 });
    f.b.updateConnectionHealth(connection.connectionId, "stopped", "down");
  }
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, now: NOW + 1_000 });
  expect(health.exceptions).toHaveLength(HEALTH_EXCEPTION_CAP); expect(health.truncated).toBe(true);
  const again = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, now: NOW + 1_000 });
  expect(again.exceptions.map(item => item.objectId)).toEqual(health.exceptions.map(item => item.objectId));
});
test("collection over 20 tenants stays cheap enough to call on every render", async () => {
  const f = await fixture();
  for (let i = 0; i < 16; i += 1) {
    const id = await f.make(`bulk${i}`, `Z${String(i).padStart(2, "0")}`);
    const registry = f.tenant(id);
    const connection = registry.createConnection({ displayName: `bot${i}`, clientId: `bulk-${i}`, robotCode: `bulk-r-${i}`, secretRef: `bulk-s-${i}`, secretGeneration: 1 });
    registry.updateConnectionHealth(connection.connectionId, "ready", "");
    registry.createAgent({ displayName: "A", modelId: "m" });
  }
  const started = performance.now();
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, personal: f.personal, now: Date.now() });
  const elapsed = performance.now() - started;
  console.log(`PLATFORM_HEALTH_MS tenants=${health.accounts} ms=${elapsed.toFixed(1)}`);
  expect(health.accounts).toBe(20);
  expect(elapsed).toBeLessThan(500);
});
test("the health route is operator-only: the gateway refuses it to a signed-in account, the parent serves it", async () => {
  const f = await fixture();
  const logs = "http://x/api/admin/v1/platform/logs";
  const denied = await proxyAccountRequest(new Request(logs), {
    auth: { user: () => ({ userId: "u1", username: "u", displayName: "u", enabled: true }) } as never,
    workers: { ensure: async () => { throw new Error("must not be reached"); } } as never, kind: "console" });
  expect(denied.status).toBe(403);
  const options = { paths: f.paths, health: () => ({}) };
  const snapshot = await handleAccountAdminRequest(new Request(logs), f.platform, options);
  expect(snapshot?.status).toBe(200);
  expect(await snapshot!.json()).toHaveProperty("totals");
  expect((await handleAccountAdminRequest(new Request(logs, { method: "POST" }), f.platform, options))?.status).toBe(405);
  const response = await proxyAccountRequest(new Request("http://x/api/admin/v1/platform/health", { headers: { "x-voxloom-account-id": "u1" } }), {
    auth: { user: () => ({ userId: "u1", username: "u", displayName: "u", enabled: true }) } as never, workers: { ensure: async () => { throw new Error("must not be reached"); } } as never, kind: "console" });
  expect(response.status).toBe(403);
  const served = await handleAccountAdminRequest(new Request("http://x/api/admin/v1/platform/health"), f.platform, { health: () => collectPlatformHealth({ accounts: f.accounts, paths: f.paths, personal: f.personal, now: NOW + 1_000 }) });
  expect(served!.status).toBe(200);
  expect((await served!.json() as { exceptions: unknown[] }).exceptions.length).toBeGreaterThan(0);
  expect((await handleAccountAdminRequest(new Request("http://x/api/admin/v1/platform/health", { method: "POST", body: "{}" }), f.platform, { health: () => ({}) as never }))!.status).toBe(405);
});
