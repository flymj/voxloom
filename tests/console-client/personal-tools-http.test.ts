import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole, type ExecutorConsoleOptions } from "../../src/admin/console-server.ts";
import { ensureLlmProxy } from "../../src/admin/llm-proxy.ts";
import { LinkChannel, bunLinkSocketHandlers } from "../../src/executor/link-channel.ts";
import { z } from "zod";
import { resolvePaths } from "../../src/config/paths.ts";
import { Registry } from "../../src/storage/registry.ts";
import { PersonalControlStore } from "../../src/accounts/personal-tools/control-store.ts";
import type { PluginCatalogItem } from "../../src/accounts/personal-tools/plugin-http-contract.ts";
import type { PluginAuthSessionView } from "../../src/plugins/auth-contract.ts";
import { PluginRegistry } from "../../src/plugins/registry.ts";
import { pathToFileURL } from "node:url";
import { writePluginPackage } from "../helpers/plugin-package.ts";
import { removeAccountTestRoot } from "../helpers/plugin-account.ts";
import { featureHarness } from "./support/feature-harness.ts";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(options: { executor?: ExecutorConsoleOptions; hostname?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-client-http-"))); cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root, {}), registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const alice = await accounts.register({ username: "alice", password: "Temporary-account-password" });
  const bob = await accounts.register({ username: "bobby", password: "Temporary-account-password" });
  const tenantRoot = join(root, "users", alice.user.userId); mkdirSync(tenantRoot, { recursive: true, mode: 0o700 });
  const tenant = Registry.open(join(tenantRoot, "registry.sqlite")); cleanups.push(() => tenant.close());
  const agent = tenant.createAgent({ displayName: "Personal assistant", modelId: "local:model", pzoneAccess: "off" });
  let workerCalls = 0;
  const host = await startAdminConsole({ paths, port: 0, token: "temporary-test-operator", personalRehearsal: false, ...options, personalTaskPolicy: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), accountWorkers: { ensure: async () => { workerCalls++; throw new Error("Personal calls must stay in parent"); }, reconcile: async () => {}, close: async () => {} } }); cleanups.push(() => host.stop());
  const call = (session: typeof alice, path: string, options?: any) => fetch(host.origin + path, { method: options?.method || "GET", headers: { cookie: "voxloom_session=" + session.sessionToken, "x-voxloom-account-id": session.user.userId, origin: host.origin, "content-type": "application/json", ...options?.headers }, ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const request = (session: typeof alice) => async (path: string, options?: any) => { const reply = await call(session, path, options); if (!reply.ok) throw new Error("Private HTTP request rejected"); return reply.status === 204 ? undefined : await reply.json(); };
  return { root, accounts, alice, bob, host, agent, call, request, workerCalls: () => workerCalls };
}
async function until(check: () => boolean) { for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(5); } throw new Error("Client event did not settle"); }
test("bundled Key buttons issue/read/verify/revoke through real parent HTTP and clear retained one-time control", async () => {
  const f = await fixture(); const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", f.request(f.alice), false, [], f.alice.user.userId);
  await h.page.refresh(); expect(h.page.node.textContent).toContain("还没有访问 Key"); h.button("＋ 创建 Key").click(); await Bun.sleep(0); h.button("创建").click(); await until(() => !!h.document.getElementById("personal-key-once") && !h.page.isBusy());
  const once = h.byId("personal-key-once"), key = once.value; expect(key).toMatch(/^vlu_[A-Za-z0-9_-]{43}$/);
  const metadata = f.accounts.listAccessTokens(f.alice.user.userId); expect(metadata).toHaveLength(1); expect(metadata[0]?.expiresAt! - metadata[0]?.createdAt!).toBe(14 * 86400000); expect(metadata[0]?.scope).toBe("chat"); expect(h.page.node.textContent).toContain(metadata[0]!.tokenId.slice(0, 8));
  const me = await fetch(f.host.origin + "/api/auth/v1/me", { headers: { authorization: "Bearer " + key } }); expect(me.status).toBe(200); expect((await me.json() as any).user.userId).toBe(f.alice.user.userId);
  expect(await (await f.call(f.bob, "/api/auth/v1/tokens")).json()).toEqual({ tokens: [] });
  h.button("关闭").click(); expect(once.value).toBe(""); expect(h.notices).toEqual([]);
  h.button("吊销").click(); await until(() => !h.page.isBusy()); expect(f.accounts.getAccessToken(key, f.host.origin)).toBeNull(); expect(h.page.node.textContent).toContain("已吊销");
  expect(h.calls.filter(c => c.options?.method === "POST")).toEqual([{ path: "/api/auth/v1/tokens", options: { method: "POST", body: {} } }]); expect(h.calls.filter(c => c.options?.method === "DELETE")).toEqual([{ path: "/api/auth/v1/tokens/" + metadata[0]!.tokenId, options: { method: "DELETE" } }]); h.dispose();
});
test("a login-issued MCP Key stays readable and revocable in the web Key page, including after revocation", async () => {
  const f = await fixture();
  const issued = await f.call(f.alice, "/api/auth/v1/tokens", { method: "POST", body: { scope: "mcp" } });
  expect(issued.status).toBe(201);
  const metadata = await issued.json() as { token: string; tokenId: string };
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", f.request(f.alice), false, [], f.alice.user.userId);
  try {
    await h.page.refresh();
    expect(h.page.node.textContent).not.toContain("Key 读取失败");
    expect(h.page.node.textContent).toContain("MCP");
    expect(h.page.node.textContent).not.toContain(metadata.token);
    expect(h.button("＋ 创建 Key").disabled).toBe(false);
    h.button("吊销").click();
    await until(() => !h.page.isBusy());
    expect(f.accounts.getMcpAccessToken(metadata.token, f.host.origin)).toBeNull();
    await h.page.refresh();
    expect(h.page.node.textContent).toContain("已吊销");
    expect(h.page.node.textContent).not.toContain("Key 读取失败");
  } finally { h.dispose(); }
});

test("bundled private list/detail reload real persisted owner request while foreign and missing HTTP are identical", async () => {
  const f = await fixture(), path = "/api/auth/v1/personal-tasks";
  const reply = await f.call(f.alice, path, { method: "POST", body: { agent: { ownerAccountId: f.alice.user.userId, agentId: f.agent.agentId, revision: f.agent.revision }, input: "Private original request", idempotencyKey: randomUUID() } }); expect(reply.status).toBe(201);
  const created = await reply.json() as any, id = created.request.requestId; expect(created.status).toBe("unavailable"); // no executor is configured: admitted, never run in this process
  const list = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", f.request(f.alice), false, [], f.alice.user.userId); await list.page.refresh(); list.page.node.querySelectorAll(".vl-row")[0].click(); expect(list.navigations).toEqual(["#tasks/" + id]); list.dispose();
  for (let reload = 0; reload < 2; reload++) {
    const detail = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", f.request(f.alice), false, [id], f.alice.user.userId); await detail.page.refresh(); expect(detail.page.node.textContent).toContain("Private original request"); detail.page.node.querySelectorAll(".detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === "执行过程").click(); expect(detail.page.node.textContent).toContain(f.alice.user.userId); expect(detail.page.node.textContent).toContain("执行尚不可用"); /* no executor configured: admitted, unavailable */ expect(detail.page.node.textContent).not.toContain("执行已完成"); detail.dispose();
  }
  const foreign = await f.call(f.bob, path + "/" + id), missing = await f.call(f.bob, path + "/" + randomUUID()); expect(foreign.status).toBe(404); expect(missing.status).toBe(404); expect(await foreign.json()).toEqual(await missing.json());
  const work = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", f.request(f.alice), false, [], f.alice.user.userId); await work.page.refresh(); expect(work.page.node.textContent).toContain("已安装 0 ·"); expect(work.page.node.textContent).toContain("尚未安装插件"); expect(work.calls.every(c => c.path === "/api/auth/v1/plugins" && !c.options?.method)).toBe(true); work.dispose();
});

/** Real parent composition; the package adapter has local input only and never starts a process or network login. */
async function marketplaceFixture(options: { executor?: ExecutorConsoleOptions; hostname?: string } = {}) {
  const keys = ["VOXLOOM_DWS_BINARY", "VOXLOOM_DWS_SHA256", "VOXLOOM_PERSONAL_REHEARSAL"] as const;
  const previous = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  cleanups.push(() => keys.forEach((key, index) => {
    const value = previous[index];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }));
  const f = await fixture(options);
  const store = PersonalControlStore.open(f.root, { isUserEnabled: user => f.accounts.getUser(user)?.enabled === true });
  cleanups.push(() => store.close());
  const plugins = new PluginRegistry(store.plugins());
  async function add(pluginId: string, version = "1.0.0") {
    const device = pluginId === "github";
    const adapter = `
export let loginCount = 0;
const identity = { subjectId: 'local-fixture', displayName: 'Local fixture', organizationId: null };
export function createAuthAdapter() { return {
  async login(ctx) {
    loginCount++;
    const step = ctx.publishStep(${device
      ? "{ kind: 'device_code', verificationUrl: 'https://github.com/login/device', userCode: 'ABCD-EFGH', expiresAt: ctx.deadline }"
      : "{ kind: 'browser_authorization', authorizationUrl: 'https://example.com/local-auth', acceptsCallback: true, expiresAt: ctx.deadline }"});
    await ctx.consumeInput(step.id, step.revision, value => { if (value !== 'local-confirm') throw Error('Invalid local input'); });
    await ctx.credentials.writeText('identity.txt', 'local-fixture');
    return identity;
  },
  async check(ctx) {
    if (await ctx.credentials.readText('identity.txt') !== 'local-fixture') throw Error('Missing local identity');
    return { status: 'verified', identity, capabilities: [{ id: '${pluginId}', ready: true, reason: null }] };
  },
  async disconnect() { return { providerRevoked: false }; }
}; }
`;
    const source = writePluginPackage(f.root, { id: pluginId, version, files: { "auth/adapter.ts": adapter } });
    const manifest = join(source, "plugin.json"), definition = JSON.parse(readFileSync(manifest, "utf8"));
    definition.display = { name: `${pluginId} ${version}`, description: "Local package\nSecond paragraph", icon: "package" };
    definition.configFields = [{ key: "notes", type: "text", label: "Notes", required: false, default: "first\nsecond\tcolumn\r\nlast" }];
    definition.capabilities = [pluginId];
    definition.auth = { adapter: "auth/adapter.ts", kinds: [device ? "device_code" : "browser_authorization"], allowedAuthorizationOrigins: [device ? "https://github.com" : "https://example.com"] };
    const active = store.plugins().active(pluginId);
    if (active?.version && active.digest) {
      definition.credentialFormat = store.plugins().version({ pluginId, version: active.version, digest: active.digest }).pkg.definition.credentialFormat;
    }
    writeFileSync(manifest, JSON.stringify(definition));
    const pkg = await plugins.installDirectory(source);
    await plugins.activate(pkg.ref, active?.revision ?? 0);
    const module = await import(pathToFileURL(join(pkg.root, "auth/adapter.ts")).href) as { loginCount: number };
    return { pkg, loginCount: () => module.loginCount };
  }
  const fourth = await add("fourth");
  return { ...f, store, plugins, add, fourth };
}
type MarketplaceFixture = Awaited<ReturnType<typeof marketplaceFixture>>;
type OwnerSession = MarketplaceFixture["alice"];
const PLUGINS = "/api/auth/v1/plugins";
const PLUGIN_SESSIONS = "/api/auth/v1/plugin-auth-sessions";
async function catalog(f: MarketplaceFixture, owner = f.alice): Promise<PluginCatalogItem[]> {
  const response = await f.call(owner, PLUGINS);
  // A missing production port must never masquerade as a successful empty marketplace.
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return await response.json() as PluginCatalogItem[];
}
async function install(f: MarketplaceFixture, pluginId = "fourth", input = { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() }) {
  return f.call(f.alice, `${PLUGINS}/${pluginId}/installation`, { method: "PUT", body: input });
}
async function authView(f: MarketplaceFixture, sessionId: string, matches: (view: PluginAuthSessionView) => boolean, owner: OwnerSession = f.alice) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const response = await f.call(owner, `${PLUGIN_SESSIONS}/${sessionId}`);
    expect(response.status).toBe(200);
    const view = await response.json() as PluginAuthSessionView;
    if (matches(view)) return view;
    await Bun.sleep(5);
  }
  throw new Error("Local authentication did not settle");
}
async function startFourth(f: MarketplaceFixture) {
  expect((await install(f)).status).toBe(200);
  const response = await f.call(f.alice, `${PLUGINS}/fourth/auth`, { method: "POST", body: {} });
  expect(response.status).toBe(201);
  const started = await response.json() as PluginAuthSessionView;
  return authView(f, started.sessionId, view => view.status === "awaiting_user" && view.step !== null);
}
async function completeFourth(f: MarketplaceFixture) {
  const view = await startFourth(f);
  expect((await f.call(f.alice, `${PLUGIN_SESSIONS}/${view.sessionId}/input`, {
    method: "POST", body: { stepId: view.step!.id, expectedRevision: view.step!.revision, value: "local-confirm" },
  })).status).toBe(200);
  return authView(f, view.sessionId, value => value.status === "connected");
}

test("mounted marketplace authenticates fourth package without a DWS binary and keeps legacy account projection bounded", async () => {
  const f = await marketplaceFixture();
  expect(process.env.VOXLOOM_DWS_BINARY).toBeUndefined();
  const before = await catalog(f);
  expect(before.map(item => item.id).sort()).toEqual(["a1", "dws", "fourth", "gerrit", "github", "gitlab"]);
  expect(before.find(item => item.id === "fourth")).toMatchObject({ account: null, activeAuthSessionId: null });
  expect((await f.call(f.alice, `${PLUGINS}/fourth/auth`, { method: "POST", body: {} })).status).toBe(409);
  expect(f.fourth.loginCount()).toBe(0);
  await completeFourth(f);
  expect(f.fourth.loginCount()).toBe(1);
  const item = (await catalog(f)).find(value => value.id === "fourth")!;
  expect(item.account).toMatchObject({ provider: "fourth", state: "connected", identity: { subjectId: "local-fixture" } });
  expect(item.availability.execution.supported).toBe(false); // No executor; parent account authentication remains usable.
  expect(item.availability.execution.reason).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
  expect((await f.call(f.alice, `${PLUGINS}/fourth/check`, { method: "POST", body: {} })).status).toBe(200);
  const legacy = await f.call(f.alice, "/api/auth/v1/personal-accounts");
  expect(legacy.status).toBe(200);
  expect((await legacy.json() as Array<{ provider: string }>).map(account => account.provider).sort()).toEqual(["a1", "dws", "github"]);
  expect(JSON.stringify(await catalog(f))).not.toContain(f.root);
  expect(f.workerCalls()).toBe(0);
});

test("mounted marketplace guards cookie owners and preserves installation CAS replay without starting authentication", async () => {
  const f = await marketplaceFixture();
  await catalog(f);
  const body = { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() };
  expect((await f.call(f.alice, `${PLUGINS}/fourth/installation`, { method: "PUT", body: { ...body, userId: f.bob.user.userId } })).status).toBe(400);
  for (const [headers, status] of [
    [{ origin: "https://foreign.example" }, 403],
    [{ "x-voxloom-account-id": f.bob.user.userId }, 409],
    [{ authorization: "Bearer temporary-test-operator" }, 401],
  ] as const) {
    expect((await f.call(f.alice, `${PLUGINS}/fourth/installation`, { method: "PUT", body, headers })).status).toBe(status);
  }
  expect(f.store.installations().get(f.alice.user.userId, "fourth").revision).toBe(0);
  const first = await install(f, "fourth", body);
  expect(first.status).toBe(200);
  const installed = await first.json() as PluginCatalogItem;
  expect(installed.installation).toMatchObject({ installed: true, revision: 1 });
  expect(installed.activeAuthSessionId).toBeNull();
  expect(f.fourth.loginCount()).toBe(0);
  expect((await install(f, "fourth", { ...body, idempotencyKey: randomUUID() })).status).toBe(409);
  expect((await install(f, "fourth", { installed: false, expectedRevision: 1, idempotencyKey: randomUUID() })).status).toBe(200);
  const replay = await install(f, "fourth", body);
  expect(replay.status).toBe(200);
  expect((await replay.json() as PluginCatalogItem).installation).toEqual(installed.installation);
  expect((await catalog(f)).find(item => item.id === "fourth")!.installation.installed).toBe(false);
  expect((await catalog(f, f.bob)).find(item => item.id === "fourth")!.installation).toMatchObject({ installed: false, revision: 0 });
  expect(f.fourth.loginCount()).toBe(0);
  expect(f.workerCalls()).toBe(0);
});

test("Gerrit installation accepts a same-origin alias on a non-loopback listener and still rejects foreign origins", async () => {
  const f = await marketplaceFixture({ hostname: "0.0.0.0" });
  const alias = `http://127.0.0.1:${new URL(f.host.origin).port}`;
  const body = { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() };
  const installGerrit = (origin: string) => fetch(`${alias}${PLUGINS}/gerrit/installation`, {
    method: "PUT",
    headers: {
      cookie: `voxloom_session=${f.alice.sessionToken}`,
      "x-voxloom-account-id": f.alice.user.userId,
      origin,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const foreign = await installGerrit("https://foreign.example");
  expect(foreign.status).toBe(403);
  expect(await foreign.json()).toMatchObject({ code: "origin_rejected" });
  expect(f.store.installations().get(f.alice.user.userId, "gerrit")).toMatchObject({ installed: false, revision: 0 });

  const response = await installGerrit(alias);
  expect(response.status).toBe(200);
  expect((await response.json() as PluginCatalogItem).installation).toMatchObject({ installed: true, revision: 1 });
  expect(f.store.installations().get(f.alice.user.userId, "gerrit")).toMatchObject({ installed: true, revision: 1 });
});

test("mounted marketplace resumes one owned session, rejects stale input and never restarts cancelled or expired auth", async () => {
  const f = await marketplaceFixture();
  await catalog(f);
  const started = await startFourth(f);
  for (let reopen = 0; reopen < 2; reopen++) {
    const item = (await catalog(f)).find(value => value.id === "fourth")!;
    expect(item.activeAuthSessionId).toBe(started.sessionId);
    expect(JSON.stringify(item)).not.toContain("https://example.com/local-auth");
    expect((await authView(f, item.activeAuthSessionId!, () => true)).step).toEqual(started.step);
  }
  expect(f.fourth.loginCount()).toBe(1);
  expect((await catalog(f, f.bob)).find(item => item.id === "fourth")!.activeAuthSessionId).toBeNull();
  for (const [method, suffix, body] of [["GET", "", undefined], ["DELETE", "", undefined], ["POST", "/input", { stepId: started.step!.id, expectedRevision: started.step!.revision, value: "local-confirm" }]] as const) {
    const foreign = await f.call(f.bob, `${PLUGIN_SESSIONS}/${started.sessionId}${suffix}`, { method, body });
    const missing = await f.call(f.bob, `${PLUGIN_SESSIONS}/${randomUUID()}${suffix}`, { method, body });
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());
  }
  expect((await f.call(f.alice, `/api/auth/v1/personal-auth-sessions/${started.sessionId}`)).status).toBe(404);
  expect((await f.call(f.alice, `${PLUGIN_SESSIONS}/${started.sessionId}/input`, { method: "POST", body: {
    stepId: started.step!.id, expectedRevision: started.step!.revision + 1, value: "local-confirm",
  } })).status).toBe(409);
  expect((await f.call(f.alice, `${PLUGIN_SESSIONS}/${started.sessionId}`, { method: "DELETE" })).status).toBe(204);
  await authView(f, started.sessionId, view => view.status === "cancelled");
  expect((await catalog(f)).find(item => item.id === "fourth")!.activeAuthSessionId).toBeNull();
  expect(f.fourth.loginCount()).toBe(1);
  const response = await f.call(f.alice, `${PLUGINS}/fourth/auth`, { method: "POST", body: {} });
  expect(response.status).toBe(201);
  const next = await response.json() as PluginAuthSessionView;
  await authView(f, next.sessionId, view => view.step !== null);
  f.store.readAuthSession(f.alice.user.userId, next.sessionId, Date.now() + 1_000_000);
  await authView(f, next.sessionId, view => view.status === "expired");
  expect((await catalog(f)).find(item => item.id === "fourth")!.activeAuthSessionId).toBeNull();
  expect(f.fourth.loginCount()).toBe(2);
  expect(f.workerCalls()).toBe(0);
});

test("mounted legacy and generic builtin URLs share the same host session and enforce installed ownership", async () => {
  const f = await marketplaceFixture();
  const github = await f.add("github", "9.0.0");
  await catalog(f);
  expect((await f.call(f.alice, "/api/auth/v1/personal-accounts/github/authorize", { method: "POST", body: {} })).status).toBe(409);
  expect(f.store.installations().get(f.alice.user.userId, "github").installed).toBe(false);
  expect((await install(f, "github")).status).toBe(200);
  const oldStart = await f.call(f.alice, "/api/auth/v1/personal-accounts/github/authorize", { method: "POST", body: {} });
  expect(oldStart.status).toBe(201);
  const oldSession = await oldStart.json() as { sessionId: string };
  const generic = await authView(f, oldSession.sessionId, view => view.step !== null);
  const legacy = await f.call(f.alice, `/api/auth/v1/personal-auth-sessions/${oldSession.sessionId}`);
  expect(legacy.status).toBe(200);
  expect(await legacy.json()).toMatchObject({ sessionId: generic.sessionId, provider: "github", status: generic.status, step: { kind: "github_device", userCode: "ABCD-EFGH" } });
  expect(github.loginCount()).toBe(1);
  for (const prefix of [PLUGIN_SESSIONS, "/api/auth/v1/personal-auth-sessions"]) {
    expect((await f.call(f.bob, `${prefix}/${generic.sessionId}`)).status).toBe(404);
  }
  expect((await f.call(f.alice, `${PLUGIN_SESSIONS}/${generic.sessionId}`, { method: "DELETE" })).status).toBe(204);
  expect(await (await f.call(f.alice, `/api/auth/v1/personal-auth-sessions/${generic.sessionId}`)).json()).toMatchObject({ status: "cancelled" });
  const newStart = await f.call(f.alice, `${PLUGINS}/github/auth`, { method: "POST", body: {} });
  expect(newStart.status).toBe(201);
  const next = await newStart.json() as PluginAuthSessionView;
  await authView(f, next.sessionId, view => view.step !== null);
  expect((await f.call(f.alice, `/api/auth/v1/personal-auth-sessions/${next.sessionId}`, { method: "DELETE" })).status).toBe(204);
  await authView(f, next.sessionId, view => view.status === "cancelled");
  expect(github.loginCount()).toBe(2);
  expect(f.workerCalls()).toBe(0);
});

test("mounted marketplace retains exact removed binding metadata and permits check and revoke after uninstall", async () => {
  const f = await marketplaceFixture();
  await catalog(f);
  await completeFourth(f);
  const notes = "  first\nsecond\tcolumn\r\nlast\u0085value  ";
  const configured = await f.call(f.alice, `${PLUGINS}/fourth/config`, { method: "PUT", body: { config: { notes }, expectedRevision: 1 } });
  expect(configured.status).toBe(200);
  expect((await configured.json() as PluginCatalogItem).installation.config.notes).toBe(notes);
  await f.add("fourth", "2.0.0");
  expect((await install(f, "fourth", { installed: false, expectedRevision: 2, idempotencyKey: randomUUID() })).status).toBe(200);
  f.plugins.remove("fourth", f.store.plugins().active("fourth")!.revision);
  const retained = (await catalog(f)).find(item => item.id === "fourth")!;
  expect(retained).toMatchObject({ display: { name: "fourth 1.0.0", description: "Local package\nSecond paragraph" }, availability: { global: "removed" }, account: { state: "connected" } });
  expect(retained.installation.config.notes).toBe(notes);
  expect((await catalog(f, f.bob)).some(item => item.id === "fourth")).toBe(false);
  const checked = await f.call(f.alice, `${PLUGINS}/fourth/check`, { method: "POST", body: {} });
  expect(checked.status).toBe(200);
  expect(await checked.json()).toMatchObject({ provider: "fourth", state: "connected" });
  expect((await f.call(f.alice, `${PLUGINS}/fourth/account`, { method: "DELETE" })).status).toBe(200);
  expect(f.store.accounts(f.alice.user.userId).find(account => account.provider === "fourth")!.state).toBe("not_connected");
  expect(f.store.bindingPluginResources(f.alice.user.userId, "fourth", retained.account!.generation)).toBeNull();
  expect(f.workerCalls()).toBe(0);
});

test("mounted parent shutdown drains active fourth-plugin authentication through the existing shared host", async () => {
  const f = await marketplaceFixture();
  const session = await startFourth(f);
  expect(f.store.liveAuthSession(f.alice.user.userId, "fourth")?.sessionId).toBe(session.sessionId);
  await f.host.stop();
  expect(f.store.readAuthSession(f.alice.user.userId, session.sessionId).status).toBe("cancelled");
  expect(f.store.hasUnreleasedProviderClaim(f.alice.user.userId, "fourth")).toBe(false);
  expect(f.fourth.loginCount()).toBe(1);
});

test("mounted catalog probes real authenticated plugin support, retries failure and invalidates on reconnect and bridge changes", async () => {
  const linkDir = realpathSync(mkdtempSync(join(tmpdir(), "marketplace-support-")));
  chmodSync(linkDir, 0o750);
  cleanups.push(() => removeAccountTestRoot(linkDir));
  const secret = "marketplace-local-support-secret-0123456789", secretFile = join(linkDir, "secret");
  writeFileSync(secretFile, secret, { mode: 0o600 });
  const f = await marketplaceFixture({ executor: { mode: "local", linkDir, secretFile, linkGroupGid: process.getgid!() } });
  f.accounts.setUserEnabled(f.bob.user.userId, false); // The existing native bridge requires exactly one enabled owner.
  const proxy = ensureLlmProxy(f.root);
  cleanups.push(() => proxy.stop());
  let dispatches = 0;
  async function connect(handler?: () => unknown) {
    let channel!: LinkChannel;
    const socket = await Bun.connect({ unix: join(linkDir, "executor.sock"), socket: bunLinkSocketHandlers(transport => {
      channel = new LinkChannel({ side: "client", secret, transport });
      if (handler) channel.register("plugins.support", { params: z.object({}).strict(), codes: ["plugin_unsupported"], handler });
      channel.register("run.dispatch", { params: z.unknown(), codes: [], handler: () => { dispatches++; throw Error("No admission in catalog tests"); } });
      return channel;
    }) });
    cleanups.push(() => { socket.end(); });
    await channel.ready;
    await Bun.sleep(5);
    return channel;
  }
  const fourthSupport = async () => (await catalog(f)).find(item => item.id === "fourth")!.availability.execution;
  const untilUnavailable = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const support = await fourthSupport();
      if (support.reason === "personal_executor_unavailable") return;
      await Bun.sleep(5);
    }
    throw Error("Disconnected catalog retained plugin support");
  };
  expect(await fourthSupport()).toEqual({ supported: false, reason: "personal_executor_unavailable" });
  let probes = 0;
  const current = await connect(() => { probes++; return { resourceProtocol: 1, commandProtocol: 1 }; });
  expect(await fourthSupport()).toEqual({ supported: true, reason: null });
  expect(await fourthSupport()).toEqual({ supported: true, reason: null });
  expect(probes).toBe(1);
  f.accounts.setUserEnabled(f.bob.user.userId, true);
  expect(await fourthSupport()).toEqual({ supported: false, reason: "native_cli_requires_single_user_local_mode" });
  f.accounts.setUserEnabled(f.bob.user.userId, false);
  expect(await fourthSupport()).toEqual({ supported: true, reason: null });
  current.close();
  await untilUnavailable();
  const old = await connect();
  expect(await fourthSupport()).toEqual({ supported: false, reason: "plugin_protocol_unsupported" });
  old.close();
  await untilUnavailable();
  let refuse = true, attempts = 0;
  const retrying = await connect(() => { attempts++; if (refuse) throw Error("plugin_unsupported"); return { resourceProtocol: 1, commandProtocol: 1 }; });
  expect(await fourthSupport()).toEqual({ supported: false, reason: "plugin_support_unavailable" });
  refuse = false;
  expect(await fourthSupport()).toEqual({ supported: true, reason: null });
  expect(attempts).toBeGreaterThan(1);
  retrying.close();
  await untilUnavailable();
  const pending = Promise.withResolvers<unknown>();
  let requested = false;
  const held = await connect(() => { requested = true; return pending.promise; });
  const reading = fourthSupport();
  await until(() => requested);
  held.close();
  pending.resolve({ resourceProtocol: 1, commandProtocol: 1 });
  expect((await reading).supported).toBe(false);
  await untilUnavailable();
  expect(dispatches).toBe(0);
  expect(f.workerCalls()).toBe(0);
});
