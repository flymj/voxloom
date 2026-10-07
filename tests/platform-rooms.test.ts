import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAccountAdminRequest } from "../src/accounts/admin-api.ts";
import { proxyAccountRequest } from "../src/accounts/gateway.ts";
import { collectPlatformHealth } from "../src/admin/platform-health.ts";
import { collectPlatformRooms, ROOMS_CAP } from "../src/admin/platform-rooms.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsStateRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const NOW = Date.now();
const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) { try { fn(); } catch { /* best effort */ } } });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-platform-rooms-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const platform = Registry.open(paths.registryDb); cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const make = async (username: string, displayName: string) => (await accounts.register({ invitationCode: accounts.createInvitation({ maxUses: 99 }).code, username, password: "Password-123456", displayName })).user.userId;
  const alpha = await make("alpha", "A 甲"), beta = await make("beta", "B 乙"), gamma = await make("gamma", "C 丙"), off = await make("off", "D 停用");
  accounts.setUserEnabled(off, false);
  mkdirSync(join(root, "users", alpha), { recursive: true });
  const registry = Registry.open(join(root, "users", alpha, "registry.sqlite")); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Helper", modelId: "m", capabilityPacks: ["assistant"] });
  const connection = (name: string) => { const c = registry.createConnection({ displayName: name, clientId: "cid-" + name, robotCode: "rc-" + name, secretRef: "sr-" + name, secretGeneration: 1 }); registry.updateConnectionHealth(c.connectionId, "ready", ""); return c; };
  const shared = connection("shared"), retired = connection("old"), own = connection("own");
  writeProvisionsStateRoot(join(root, "users", alpha), { digest: "d", appliedAt: new Date(NOW).toISOString(), errors: [], providers: {}, channels: {
    shared: { digest: "x", connectionId: shared.connectionId, retired: false }, old: { digest: "y", connectionId: retired.connectionId, retired: true } } } as never);
  const room = (conn: { connectionId: string }, id: string, seenAt: number, name = id) => registry.discover({ provider: "dingtalk", connectionId: conn.connectionId, conversationId: id, conversationKind: "group", displayName: name, seenAt });
  room(shared, "p-old", 100, "待分配旧群"); room(shared, "p-new", 200, "待分配新群");
  room(shared, "p-active", 150, "已分配群"); room(shared, "p-paused", 160, "已暂停群");
  room(retired, "r1", 300, "退役渠道群"); room(own, "o1", 400, "自有连接群");
  const active = registry.bindGroup(shared.connectionId, "p-active", agent.agentId, null);
  const paused = registry.bindGroup(shared.connectionId, "p-paused", agent.agentId, null);
  registry.pauseInstallation(paused.installationId, paused.revision);
  mkdirSync(join(root, "users", beta), { recursive: true });
  writeFileSync(join(root, "users", beta, "registry.sqlite"), "not a database");
  return { root, paths, platform, accounts, alpha, beta, gamma, off, registry, agent, shared, retired, own, active, paused, room };
}

test("pending and active rooms of provisioned connections, with ignored rows left out", async () => {
  const f = await fixture();
  const rooms = collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW });
  expect(rooms.pending.map(item => item.conversationId)).toEqual(["p-new", "p-old"]); // lastSeenAt desc
  expect(rooms.pending[0]).toEqual({ accountId: f.alpha, accountDisplayName: "A 甲", channelKey: "shared", connectionId: f.shared.connectionId, conversationId: "p-new",
    displayName: "待分配新群", conversationKind: "group", firstSeenAt: 200, lastSeenAt: 200 });
  expect(rooms.active.map(item => item.conversationId).sort()).toEqual(["p-active", "p-paused"]);
  const active = rooms.active.find(item => item.conversationId === "p-active")!;
  expect(active).toMatchObject({ accountId: f.alpha, accountDisplayName: "A 甲", channelKey: "shared", installationId: f.active.installationId, displayName: "已分配群",
    agent: { agentId: f.agent.agentId, name: "Helper", enabled: true }, state: "active", replyMode: "mention_only", taskMode: "conversation", revisionPolicy: "follow_latest" });
  expect(rooms.active.find(item => item.conversationId === "p-paused")!.state).toBe("paused");
  const all = JSON.stringify(rooms);
  for (const ignored of ["r1", "o1", "退役渠道群", "自有连接群"]) expect(all).not.toContain(ignored);
  expect(rooms.truncated).toBe(false);
});
test("a paused installation counts as active, not pending", async () => {
  const f = await fixture();
  const rooms = collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW });
  expect(rooms.pending.some(item => item.conversationId === "p-paused")).toBe(false);
});
test("an Agent disabled in its tenant is flagged on the active room", async () => {
  const f = await fixture();
  f.registry.setAgentEnabled(f.agent.agentId, false, f.agent.revision);
  const rooms = collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW });
  expect(rooms.active.every(item => item.agent.enabled === false)).toBe(true);
});
test("an unreadable tenant is unknown, a disabled one is skipped, and an account without a registry is neither", async () => {
  const f = await fixture();
  const rooms = collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW });
  expect(rooms.unknown).toEqual([{ accountId: f.beta, reason: "registry_unreadable" }]);
  expect(JSON.stringify(rooms)).not.toContain(f.off);
  expect(rooms.unknown.some(item => item.accountId === f.gamma)).toBe(false);
});
test("each list is capped at 500, newest pending first, and the cap is reported", async () => {
  const f = await fixture();
  for (let i = 0; i < ROOMS_CAP + 10; i += 1) f.room(f.shared, `bulk-${String(i).padStart(4, "0")}`, 1_000 + i);
  const rooms = collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW });
  expect(rooms.pending).toHaveLength(ROOMS_CAP); expect(rooms.truncated).toBe(true);
  expect(rooms.pending[0]!.conversationId).toBe(`bulk-${String(ROOMS_CAP + 9).padStart(4, "0")}`);
  const again = collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW });
  expect(again.pending.map(item => item.conversationId)).toEqual(rooms.pending.map(item => item.conversationId));
});
test("rooms.pending in the health collection is exactly the rooms collector's pending count", async () => {
  const f = await fixture();
  const rooms = collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW });
  const health = collectPlatformHealth({ accounts: f.accounts, paths: f.paths, now: NOW });
  expect(health.rooms.pending).toBe(rooms.pending.length);
  expect(health.rooms.pending).toBe(2);
});
test("operator-only through the gateway, GET only at the route", async () => {
  const f = await fixture();
  const refused = await proxyAccountRequest(new Request("http://x/api/admin/v1/platform/rooms", { headers: { "x-voxloom-account-id": "u1" } }), {
    auth: { user: () => ({ userId: "u1", username: "u", displayName: "u", enabled: true }) } as never, workers: { ensure: async () => { throw new Error("must not be reached"); } } as never, kind: "console" });
  expect(refused.status).toBe(403);
  const options = { rooms: () => collectPlatformRooms({ accounts: f.accounts, paths: f.paths, now: NOW }) };
  const served = await handleAccountAdminRequest(new Request("http://x/api/admin/v1/platform/rooms"), f.platform, options);
  expect(served!.status).toBe(200);
  expect((await served!.json() as { pending: unknown[] }).pending).toHaveLength(2);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await handleAccountAdminRequest(new Request("http://x/api/admin/v1/platform/rooms", { method, body: "{}" }), f.platform, options))!.status).toBe(405);
  expect((await handleAccountAdminRequest(new Request("http://x/api/admin/v1/platform/rooms"), f.platform, {}))!.status).toBe(503);
});
