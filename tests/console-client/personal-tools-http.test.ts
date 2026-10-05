import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../../src/admin/console-server.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { Registry } from "../../src/storage/registry.ts";
import { featureHarness } from "./support/feature-harness.ts";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-client-http-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {}), registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts(), invitation = accounts.createInvitation({ maxUses: 2 });
  const alice = await accounts.register({ username: "alice", password: "Temporary-account-password", invitationCode: invitation.code });
  const bob = await accounts.register({ username: "bobby", password: "Temporary-account-password", invitationCode: invitation.code });
  const tenantRoot = join(root, "users", alice.user.userId); mkdirSync(tenantRoot, { recursive: true, mode: 0o700 });
  const tenant = Registry.open(join(tenantRoot, "registry.sqlite")); cleanups.push(() => tenant.close());
  const agent = tenant.createAgent({ displayName: "Personal assistant", modelId: "local:model", pzoneAccess: "off" });
  const host = await startAdminConsole({ paths, port: 0, token: "temporary-test-operator", personalTaskPolicy: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), accountWorkers: { ensure: async () => { throw new Error("Personal calls must stay in parent"); }, reconcile: async () => {}, close: async () => {} } }); cleanups.push(() => host.stop());
  const call = (session: typeof alice, path: string, options?: any) => fetch(host.origin + path, { method: options?.method || "GET", headers: { cookie: "voxloom_session=" + session.sessionToken, "x-voxloom-account-id": session.user.userId, origin: host.origin, "content-type": "application/json" }, ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const request = (session: typeof alice) => async (path: string, options?: any) => { const reply = await call(session, path, options); if (!reply.ok) throw new Error("Private HTTP request rejected"); return reply.status === 204 ? undefined : await reply.json(); };
  return { accounts, alice, bob, host, agent, call, request };
}
async function until(check: () => boolean) { for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(5); } throw new Error("Client event did not settle"); }
test("bundled Key buttons issue/read/verify/revoke through real parent HTTP and clear retained one-time control", async () => {
  const f = await fixture(); const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", f.request(f.alice), false, [], f.alice.user.userId);
  await h.page.refresh(); expect(h.page.node.textContent).toContain("尚无个人访问 Key"); h.button("创建 Key").click(); await until(() => !!h.document.getElementById("personal-key-once") && !h.page.isBusy());
  const once = h.byId("personal-key-once"), key = once.value; expect(key).toMatch(/^vlu_[A-Za-z0-9_-]{43}$/);
  const metadata = f.accounts.listAccessTokens(f.alice.user.userId); expect(metadata).toHaveLength(1); expect(metadata[0]?.expiresAt! - metadata[0]?.createdAt!).toBe(14 * 86400000); expect(metadata[0]?.scope).toBe("chat"); expect(h.page.node.textContent).toContain(metadata[0]!.tokenId);
  const me = await fetch(f.host.origin + "/api/auth/v1/me", { headers: { authorization: "Bearer " + key } }); expect(me.status).toBe(200); expect((await me.json() as any).user.userId).toBe(f.alice.user.userId);
  expect(await (await f.call(f.bob, "/api/auth/v1/tokens")).json()).toEqual({ tokens: [] });
  h.button("关闭并清除 Key").click(); expect(once.value).toBe(""); expect(h.notices).toEqual([]);
  h.button("撤销 Key").click(); await until(() => !h.page.isBusy()); expect(f.accounts.getAccessToken(key, f.host.origin)).toBeNull(); expect(h.page.node.textContent).toContain("已撤销");
  expect(h.calls.filter(c => c.options?.method === "POST")).toEqual([{ path: "/api/auth/v1/tokens", options: { method: "POST", body: {} } }]); expect(h.calls.filter(c => c.options?.method === "DELETE")).toEqual([{ path: "/api/auth/v1/tokens/" + metadata[0]!.tokenId, options: { method: "DELETE" } }]); h.dispose();
});
test("bundled private list/detail reload real persisted owner request while foreign and missing HTTP are identical", async () => {
  const f = await fixture(), path = "/api/auth/v1/personal-tasks";
  const reply = await f.call(f.alice, path, { method: "POST", body: { agent: { ownerAccountId: f.alice.user.userId, agentId: f.agent.agentId, revision: f.agent.revision }, input: "Private original request", idempotencyKey: randomUUID() } }); expect(reply.status).toBe(201);
  const created = await reply.json() as any, id = created.request.requestId; expect(created.status).toBe("unavailable"); // no executor is configured: admitted, never run in this process
  const list = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", f.request(f.alice), false, [], f.alice.user.userId); await list.page.refresh(); list.page.node.querySelectorAll(".task-row")[0].click(); expect(list.navigations).toEqual(["#tasks/" + id]); list.dispose();
  for (let reload = 0; reload < 2; reload++) {
    const detail = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", f.request(f.alice), false, [id], f.alice.user.userId); await detail.page.refresh(); expect(detail.page.node.textContent).toContain("Private original request"); detail.page.node.querySelectorAll(".detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === "执行过程").click(); expect(detail.page.node.textContent).toContain(f.alice.user.userId); expect(detail.page.node.textContent).toContain("执行尚不可用"); /* no executor configured: admitted, unavailable */ expect(detail.page.node.textContent).not.toContain("执行已完成"); detail.dispose();
  }
  const foreign = await f.call(f.bob, path + "/" + id), missing = await f.call(f.bob, path + "/" + randomUUID()); expect(foreign.status).toBe(404); expect(missing.status).toBe(404); expect(await foreign.json()).toEqual(await missing.json());
  const work = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", f.request(f.alice), false, [], f.alice.user.userId); await work.page.refresh(); expect(work.page.node.querySelectorAll(".personal-row")).toHaveLength(2); expect(work.page.node.textContent).toContain("未连接"); expect(work.calls.every(c => !c.options?.method)).toBe(true); work.dispose();
});
