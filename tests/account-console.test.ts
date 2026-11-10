import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsStateRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import { harness, tick } from "./console-client/support/app-harness.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-account-console-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(join(paths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const leaves = new Map<string, { origin: string; token: string }>();
  const stores = new Map<string, Registry>();
  const dispatches: Array<{ owner: string; method: string; params?: Record<string, unknown> }> = [];
  const sessions = [];
  for (const username of ["alice", "bobby"]) {
    const session = await accounts.register({ username, password: "Account-password-123" });
    sessions.push(session);
    // Root-hosted Agent writes and worker routes must open the same tenant,
    // just as AccountWorkerManager does in production.
    const leafPaths = prepareAccountTenant(paths, session.user.userId).paths;
    mkdirSync(leafPaths.root, { recursive: true });
    writeFileSync(join(leafPaths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
    const store = Registry.open(leafPaths.registryDb);
    stores.set(session.user.userId, store);
    cleanups.push(() => store.close());
    const leaf = await startAdminConsole({
      paths: leafPaths, port: 0, accountWorker: true, token: `private-${username}-console-token`,
      qcaReadiness: async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }),
      runtimeConfig: async (method, params) => {
        dispatches.push({ owner: session.user.userId, method, ...(params === undefined ? {} : { params }) });
        if (method === "runtime.config.get") return { config: { providers: { self: { label: username } }, catalog: { "self:model": { provider: "self" } } } };
        return { ok: true };
      },
    });
    cleanups.push(() => leaf.stop());
    leaves.set(session.user.userId, { origin: leaf.origin, token: leaf.token });
  }
  const pool = { ensure: async (id: string) => leaves.get(id)!, reconcile: async () => {}, close: async () => {} };
  const parent = await startAdminConsole({ paths, port: 0, accountWorkers: pool, token: "platform-console-token" });
  cleanups.push(() => parent.stop());
  const [alice, bob] = sessions;
  const call = (session: NonNullable<typeof alice>, path: string, method = "GET", body?: unknown) => fetch(parent.origin + "/api/admin/v1" + path, {
    method, headers: { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin: parent.origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { parent, registry, accounts, paths, alice: alice!, bob: bob!, stores, dispatches, call };
}

test("new registrations are enabled and can start channel tasks without operator approval", async () => {
  const f = await fixture();
  const response = await fetch(f.parent.origin + '/api/auth/v1/register', { method: 'POST',
    headers: { origin: f.parent.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'new-user', password: 'Account-password-123' }) });
  expect(response.status).toBe(201);
  const { user } = await response.json() as { user: { userId: string; enabled: boolean } };
  expect(user.enabled).toBe(true);
  expect(f.accounts.channelTaskPermission(user.userId)).toBe(true);
});

test("private leaf console transport token is ephemeral rather than tool-readable", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-private-console-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const host = await startAdminConsole({ paths: resolvePaths(root), port: 0, accountWorker: true });
  cleanups.push(() => host.stop());
  expect(host.token.length).toBeGreaterThanOrEqual(32);
  expect(existsSync(join(root, "console-token"))).toBe(false);
});

test("47821 supports account login and full console sessions instead of requiring the platform token", async () => {
  const f = await fixture();
  const login = await fetch(f.parent.origin + "/api/auth/v1/login", {
    method: "POST", headers: { origin: f.parent.origin, "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "Account-password-123" }),
  });
  expect(login.status).toBe(200);
  expect(login.headers.get("set-cookie")).toContain("HttpOnly");
  const session = await f.call(f.alice, "/session");
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ user: f.alice.user, operator: false });
  expect((await f.call(f.alice, "/users")).status).toBe(403);
});

test("explicit invalid operator Bearer never falls back to a personal cookie", async () => {
  const f = await fixture();
  const invalid = await fetch(f.parent.origin + "/api/admin/v1/session", {
    headers: {
      cookie: `voxloom_session=${f.alice.sessionToken}`,
      authorization: "Bearer invalid-operator-token",
    },
  });
  expect(invalid.status).toBe(401);
  expect(await invalid.json()).toMatchObject({ code: "unauthorized" });

  const personal = await f.call(f.alice, "/session");
  expect(personal.status).toBe(200);
  expect(await personal.json()).toMatchObject({ user: f.alice.user, operator: false });

  const operator = await fetch(f.parent.origin + "/api/admin/v1/session", {
    headers: {
      cookie: `voxloom_session=${f.alice.sessionToken}`,
      authorization: `Bearer ${f.parent.token}`,
    },
  });
  expect(operator.status).toBe(200);
  expect(await operator.json()).toMatchObject({ operator: true, user: null });
});

test("a provider form opened as Alice never submits its key into a later Bob login", async () => {
  const f = await fixture();
  let cookie = `voxloom_session=${f.alice.sessionToken}`;
  const requests: Array<Promise<Response>> = [];
  const responses: Array<{ path: string; headers: Headers; status: number; payload: unknown }> = [];
  const browserFetch = (path: string, init: RequestInit = {}) => {
    // Forward every request, preserving the app's captured account/command
    // headers. Only the browser-managed cookie and Origin come from the fixture.
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie); headers.set("origin", f.parent.origin);
    const pending = fetch(f.parent.origin + path, { ...init, headers }).then(async response => {
      const nextCookie = response.headers.get("set-cookie");
      if (nextCookie) cookie = nextCookie.split(";")[0]!;
      responses.push({ path, headers, status: response.status, payload: await response.clone().json() });
      return response;
    });
    requests.push(pending);
    return pending;
  };
  // Real HTTP needs I/O completion in addition to the shared microtask flush.
  let settled = 0;
  const settle = async () => {
    await tick();
    while (settled < requests.length) {
      const batch = requests.slice(settled); settled = requests.length;
      await Promise.all(batch); await tick();
    }
  };
  const h = await harness({ stored: { "voxloom.console.auth-mode": "" }, transport: browserFetch });
  await settle();
  expect(responses.find(response => response.path.endsWith("/session"))).toMatchObject({ status: 200, payload: { user: f.alice.user, operator: false } });
  expect(responses.find(response => response.path.endsWith("/qca/catalog"))).toMatchObject({ status: 200, payload: { status: "unused" } });
  // The participant lands on Home (the composer and 「需要你处理」); 设置 lives under the avatar menu.
  h.button("首页").click(); await settle(); expect(h.location.hash).toBe("#home"); expect(h.root.textContent).toContain("需要你处理");
  h.menuButton("设置").click(); await settle();
  h.button("编辑供应商 self").click(); await tick();
  expect(h.byId("provider-label").value).toBe("alice");
  const key = h.input("provider-apiKey", "alice-unsaved-key");
  h.input("provider-baseUrl", "https://model.invalid/v1");
  const form = h.byId("provider"), save = h.button("保存");
  const draft = form.querySelectorAll("input,select").map(control => [control, control.value] as const);
  const switched = await fetch(f.parent.origin + "/api/auth/v1/login", {
    method: "POST", headers: { cookie, origin: f.parent.origin, "content-type": "application/json" },
    body: JSON.stringify({ username: "bobby", password: "Account-password-123" }),
  });
  expect(switched.status).toBe(200);
  expect(await switched.json()).toMatchObject({ user: f.bob.user });
  cookie = switched.headers.get("set-cookie")!.split(";")[0]!;
  form.dispatch("submit"); await settle();
  const writes = h.calls.filter(call => call.init.method === "PUT");
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ path: "/api/admin/v1/models/providers/self", body: { apiKey: "alice-unsaved-key" } });
  expect(new Headers(writes[0]!.init.headers).get("x-voxloom-account-id")).toBe(f.alice.user.userId);
  const denied = responses.find(response => response.path.endsWith("/models/providers/self"))!;
  expect(denied).toMatchObject({ status: 409, payload: { code: "account_changed" } });
  expect(denied.headers.get("cookie")).toBe(cookie);
  expect(denied.headers.get("origin")).toBe(f.parent.origin);
  expect(denied.headers.get("x-voxloom-account-id")).toBe(f.alice.user.userId);
  expect(f.dispatches.filter(entry => entry.method === "runtime.config.upsert_provider")).toEqual([]);
  expect(key.value).toBe("");
  expect(form.isConnected).toBe(false);
  expect(h.document.getElementById("provider")).toBeNull();
  expect(h.byId("auth-password").value).toBe("");
  expect(h.root.textContent).toContain("帐号已在其他窗口切换，请重新登录。");

  // Even after a fresh real Bob login, a detached Alice form cannot replay.
  h.input("auth-username", "bobby"); h.input("auth-password", "Account-password-123");
  h.byId("auth-form").dispatch("submit"); await settle();
  expect(responses.filter(response => response.path.endsWith("/session")).at(-1)).toMatchObject({ status: 200, payload: { user: f.bob.user, operator: false } });
  // The participant lands on Home (the composer and 「需要你处理」); 设置 lives under the avatar menu.
  h.button("首页").click(); await settle(); expect(h.location.hash).toBe("#home"); expect(h.root.textContent).toContain("需要你处理");
  h.menuButton("设置").click(); await settle();
  h.button("编辑供应商 self").click(); await tick();
  expect(h.byId("provider-label").value).toBe("bobby");
  expect(h.byId("provider-apiKey").value).toBe("");
  const before = h.calls.length;
  for (const [control, value] of draft) control.value = value;
  form.dispatch("submit"); save.dispatch("click"); await settle();
  expect(h.calls).toHaveLength(before);
  expect(requests).toHaveLength(h.calls.length);
  expect(f.dispatches.filter(entry => entry.method === "runtime.config.upsert_provider")).toEqual([]);
  expect((await f.call(f.bob, "/models")).status).toBe(200);
}, 15_000);

test("accounts manage their own provider credentials using unchanged model configuration routes", async () => {
  const f = await fixture();
  for (const session of [f.alice, f.bob]) {
    const models = await f.call(session, "/models");
    expect(models.status).toBe(200);
    expect(await models.json()).toMatchObject({ providers: { self: { label: session.user.username } } });
    expect((await f.call(session, "/models/providers/self", "PUT", { label: session.user.username, baseUrl: "https://model.invalid/v1", apiKey: `test-key-${session.user.username}`, apiFormat: "openai" })).status).toBe(200);
  }
  const writes = f.dispatches.filter((call) => call.method === "runtime.config.upsert_provider");
  expect(writes.map((call) => [call.owner, call.params?.api_key])).toEqual([
    [f.alice.user.userId, "test-key-alice"], [f.bob.user.userId, "test-key-bobby"],
  ]);
});

test("account integration credentials are self-managed and never shared or returned", async () => {
  const f = await fixture();
  const saved = await f.call(f.alice, "/integrations", "PATCH", {
    qcaEndpoint: "https://alice-qca.invalid", qcaToken: "alice-qca-key", exaApiKey: "alice-search-key",
  });
  expect(saved.status).toBe(200);
  const payload = await saved.text();
  expect(payload).not.toContain("alice-qca-key");
  expect(payload).not.toContain("alice-search-key");
  expect(JSON.parse(payload)).toMatchObject({ qcaEndpoint: "https://alice-qca.invalid", qcaTokenConfigured: true, exaApiKeyConfigured: true });
  const other = await f.call(f.bob, "/integrations");
  expect(other.status).toBe(200);
  expect(await other.json()).toMatchObject({ qcaEndpoint: "", qcaTokenConfigured: false, exaApiKeyConfigured: false });
});

test("each account can locate its own writable project root without seeing another account", async () => {
  const f = await fixture();
  const alice = await f.call(f.alice, "/workspace-root");
  const bob = await f.call(f.bob, "/workspace-root");
  expect(alice.status).toBe(200);
  expect(bob.status).toBe(200);
  const first = await alice.json() as { rootPath: string };
  const second = await bob.json() as { rootPath: string };
  expect(first.rootPath).toBe(join(f.paths.root, "users", f.alice.user.userId, "projects"));
  expect(second.rootPath).toBe(join(f.paths.root, "users", f.bob.user.userId, "projects"));
  expect(first.rootPath).not.toBe(second.rootPath);
});

test("fresh account knowledge stays disconnected instead of exposing the machine catalog", async () => {
  const f = await fixture();
  const catalog = await f.call(f.alice, "/knowloom/kbs");
  expect(catalog.status).toBe(200);
  expect(await catalog.json()).toEqual({ kbs: [], markdown: "" });
  const status = await f.call(f.alice, "/knowloom/status");
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ endpoint: "", reachable: false, tools: [] });
  expect((await f.call(f.alice, "/settings", "PATCH", { knowloomMcpUrl: "https://alice-knowledge.invalid/mcp" })).status).toBe(200);
  expect(await (await f.call(f.bob, "/settings")).json()).toMatchObject({ knowloomMcpUrl: "" });
  expect((await f.call(f.alice, "/settings", "PATCH", { knowloomMcpUrl: "" })).status).toBe(200);
  expect(await (await f.call(f.alice, "/settings")).json()).toMatchObject({ knowloomMcpUrl: "" });
});

test("full-capability agents and channels are independent and foreign IDs cannot be modified", async () => {
  const f = await fixture();
  const created = await f.call(f.alice, "/agents", "POST", {
    displayName: "Coding assistant", modelId: "self:model", dreamTime: "03:00",
  });
  expect(created.status).toBe(201);
  const agent = await created.json() as { agentId: string };
  expect(agent).not.toHaveProperty("capabilityPacks");
  expect(await (await f.call(f.bob, "/agents")).json()).toEqual([]);
  expect((await f.call(f.bob, `/agents/${agent.agentId}`, "PATCH", { expectedRevision: 1, displayName: "stolen" })).status).toBe(404);
  expect(f.registry.listAgents()).toHaveLength(0);
  expect(f.stores.get(f.alice.user.userId)!.listAgents()).toHaveLength(1);
  expect((await f.call(f.alice, "/channels", "POST", { provider: "workbench", displayName: "My workbench" })).status).toBe(201);
  expect(await (await f.call(f.bob, "/channels")).json()).toEqual([]);
  for (const path of ["/overview", "/installations", "/tasks", "/announcements", "/settings"]) {
    expect((await f.call(f.alice, path)).status).toBe(200);
  }
});

test("account session binding accepts owned resources and rejects another account's Agent or connection", async () => {
  const f = await fixture();
  const own = f.stores.get(f.alice.user.userId)!, other = f.stores.get(f.bob.user.userId)!;
  const aliceAgent = own.createAgent({ displayName: "Alice Agent", modelId: "self:model" });
  const bobAgent = other.createAgent({ displayName: "Bob Agent", modelId: "self:model" });
  for (const [store, connectionId] of [[own, "alice-channel"], [other, "bob-channel"]] as const) {
    store.createConnection({ connectionId, displayName: "Personal DingTalk", clientId: connectionId, robotCode: connectionId, secretRef: "fixture/" + connectionId, secretGeneration: 1 });
    store.discover({ provider: "dingtalk", connectionId, conversationId: "fixture-group", conversationKind: "group", displayName: "Personal group", seenAt: 1 });
  }
  const binding = { conversationId: "fixture-group", agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, expectedRevision: null };
  const foreignAgent = await f.call(f.alice, "/installations/bind", "POST", { ...binding, connectionId: "alice-channel", agentId: bobAgent.agentId });
  expect(foreignAgent.status).toBe(404);
  const foreignConnection = await f.call(f.alice, "/installations/bind", "POST", { ...binding, connectionId: "bob-channel", agentId: aliceAgent.agentId });
  expect(foreignConnection.status).toBe(404);
  expect(own.listInstallations()).toHaveLength(0); expect(other.listInstallations()).toHaveLength(0);
  const response = await f.call(f.alice, "/installations/bind", "POST", { ...binding, connectionId: "alice-channel", agentId: aliceAgent.agentId });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ agentId: aliceAgent.agentId, connectionId: "alice-channel", state: "active" });
  expect(await (await f.call(f.bob, "/installations")).json()).toEqual([]);
  expect(f.registry.listInstallations()).toHaveLength(0);
});

test("platform-shared providers are visible and usable in account consoles but read-only and endpoint-masked", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-shared-console-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  writeFileSync(join(root, "provisions.json"), JSON.stringify({
    schemaVersion: 1,
    revision: 1,
    channels: [],
    providers: [
      { providerId: "platform", label: "Platform", apiFormat: "openai", models: ["gpt-4o"] },
      { providerId: "collision", label: "Collision", apiFormat: "openai", models: ["gpt-4o"] },
    ],
  }));
  writeProvisionsStateRoot(root, { digest: "provisions", appliedAt: "now", errors: [], channels: {}, providers: {
    platform: { digest: "platform", models: ["gpt-4o"] },
    collision: { digest: "collision", models: ["gpt-4o"], runtimeProviderId: "voxloom-shared-collision",
      modelIds: { "gpt-4o": "voxloom-shared-collision.gpt-4o" } },
  } });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ providers: {
    platform: { base_url: "http://127.0.0.1:9/p/platform" },
    collision: { base_url: "https://private.invalid/v1" },
    "voxloom-shared-collision": { base_url: "http://127.0.0.1:9/p/collision" },
  } }));
  const leaf = await startAdminConsole({
    paths,
    port: 0,
    accountWorker: true,
    token: "leaf-console-token",
    runtimeConfig: async (method) => method === "runtime.config.get"
      ? {
        config: {
          providers: {
            platform: { label: "Platform", base_url: "http://127.0.0.1:9/p/platform" },
            collision: { label: "Private Collision", base_url: "https://private.invalid/v1" },
            "voxloom-shared-collision": { label: "Shared Collision", base_url: "http://127.0.0.1:9/p/collision" },
            own: { label: "Own", base_url: "https://own.invalid/v1" },
          },
          catalog: {
            "platform.gpt-4o": { provider: "platform", model: "gpt-4o" },
            "collision.gpt-4o": { provider: "collision", model: "gpt-4o" },
            "voxloom-shared-collision.gpt-4o": { provider: "voxloom-shared-collision", model: "gpt-4o" },
            "own:model": { provider: "own", model: "model" },
          },
        },
      }
      : { ok: true },
  });
  cleanups.push(() => leaf.stop());
  const call = (path: string, method = "GET", body?: unknown) => fetch(`${leaf.origin}/api/admin/v1${path}`, {
    method,
    headers: { authorization: "Bearer leaf-console-token", origin: leaf.origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const models = await (await call("/models")).json() as {
    providers: Record<string, { base_url?: string; shared?: boolean }>;
    catalog: Record<string, { shared?: boolean }>;
  };
  expect(models.providers.platform).toMatchObject({ base_url: "", shared: true });
  expect(models.providers.own!).toMatchObject({ base_url: "https://own.invalid/v1" });
  expect(models.providers.own!.shared).toBeUndefined();
  expect(models.providers.collision).toMatchObject({ base_url: "https://private.invalid/v1" });
  expect(models.providers.collision!.shared).toBeUndefined();
  expect(models.providers["voxloom-shared-collision"]).toMatchObject({ base_url: "", shared: true });
  expect(models.catalog["platform.gpt-4o"]).toMatchObject({ shared: true });
  expect(models.catalog["collision.gpt-4o"]!.shared).toBeUndefined();
  expect(models.catalog["voxloom-shared-collision.gpt-4o"]).toMatchObject({ shared: true });
  expect(models.catalog["own:model"]!.shared).toBeUndefined();
  expect(JSON.stringify(models)).not.toContain("127.0.0.1:9");
  const providerWrite = await call("/models/providers/platform", "PUT", {
    label: "Hijack", baseUrl: "https://evil.invalid/v1", apiKey: "stolen", apiFormat: "openai",
  });
  expect(providerWrite.status).toBe(403);
  expect(await providerWrite.json()).toMatchObject({ code: "shared_provider_managed_by_platform" });
  const modelWrite = await call("/models/platform.gpt-4o", "PUT", { providerId: "platform", upstreamModel: "gpt-4o", label: "Hijack" });
  expect(modelWrite.status).toBe(403);
  const modelDelete = await call("/models/platform.gpt-4o/delete", "POST", {});
  expect(modelDelete.status).toBe(403);
  expect((await call("/models/providers/platform/delete", "POST", {})).status).toBe(403);
  expect((await call("/models/providers/collision", "PUT", {
    label: "Private", baseUrl: "https://private.invalid/v2", apiKey: "own-key", apiFormat: "openai",
  })).status).toBe(200);
  expect((await call("/models/providers/voxloom-shared-collision/delete", "POST", {})).status).toBe(403);
  expect((await call("/models/collision.gpt-4o/delete", "POST", {})).status).toBe(200);
  expect((await call("/models/voxloom-shared-collision.gpt-4o/delete", "POST", {})).status).toBe(403);
  expect((await call("/models/own:model/delete", "POST", {})).status).toBe(200);
});


test("service profile create and PATCH remain account-owned, strict and revision checked", async () => {
  const f = await fixture();
  const profile = { portrait: "engineering", specialty: "研发协作", tagline: "验证下一步", intro: "厘清问题与验证步骤。", example: "整理接口检查清单。" };
  const response = await f.call(f.alice, "/agents", "POST", { displayName: "Alice service", modelId: "self:model", serviceProfile: profile });
  expect(response.status).toBe(201); const created = await response.json() as { agentId: string; revision: number; serviceProfile: unknown };
  expect(created.serviceProfile).toEqual(profile);
  const path = "/agents/" + created.agentId;
  expect((await f.call(f.bob, path, "PATCH", { expectedRevision: 1, serviceProfile: { ...profile, intro: "Foreign edit" } })).status).toBe(404);
  expect((await f.call(f.alice, path, "PATCH", { serviceProfile: profile })).status).toBe(400);
  expect((await f.call(f.alice, path, "PATCH", { expectedRevision: 1, serviceProfile: { ...profile, secret: "unrecognized" } })).status).toBe(400);
  expect((await f.call(f.alice, path, "PATCH", { expectedRevision: 1, serviceProfile: { ...profile, intro: "<script>execute()</script>" } })).status).toBe(400);
  expect(f.stores.get(f.alice.user.userId)!.getAgent(created.agentId)).toMatchObject({ revision: 1, serviceProfile: profile });
  const saved = await f.call(f.alice, path, "PATCH", { expectedRevision: 1, serviceProfile: { ...profile, portrait: "project", intro: "整理协作进展。" } });
  expect(saved.status).toBe(200); expect(await saved.json()).toMatchObject({ revision: 2, serviceProfile: { ...profile, portrait: "project", intro: "整理协作进展。" } });
  expect((await f.call(f.alice, path, "PATCH", { expectedRevision: 1, serviceProfile: profile })).status).toBe(409);
  expect(f.stores.get(f.alice.user.userId)!.getAgentRevision(created.agentId, 1)).toHaveProperty("serviceProfile", profile);
  expect(await (await f.call(f.bob, "/agents")).json()).toEqual([]);
});

test("user-added KB MCP sources are account-owned in the worker and absent from the root console", async () => {
  const f = await fixture();
  const token = "a".repeat(40);
  const created = await f.call(f.alice, "/knowledge/sources/mine", "PUT", { label: "My KB", url: "https://kb.example.test/mcp", token });
  expect(created.status).toBe(201);
  const listed = await (await f.call(f.alice, "/knowledge/sources")).json() as { sources: Array<Record<string, unknown>> };
  expect(listed.sources.map((s) => s.sourceId)).toEqual(["mine"]);
  expect(listed.sources[0]!.tokenConfigured).toBe(true);
  expect(JSON.stringify(listed)).not.toContain(token);
  const bobView = await (await f.call(f.bob, "/knowledge/sources")).json() as { sources: unknown[] };
  expect(bobView.sources).toEqual([]);
  const rootView = await fetch(f.parent.origin + "/api/admin/v1/knowledge/sources", { headers: { authorization: `Bearer ${f.parent.token}` } });
  expect(rootView.status).toBe(404);
});

test("visible knowledge is served in both authenticated account and operator scopes", async () => {
  const f = await fixture();
  const own = await f.call(f.alice, "/knowledge/visible");
  expect(own.status).toBe(200);
  const body = await own.json() as { kbs: unknown[]; sources: unknown[] };
  expect(body.kbs).toEqual([]);
  expect(Array.isArray(body.sources)).toBe(true);
  const rootView = await fetch(f.parent.origin + "/api/admin/v1/knowledge/visible", { headers: { authorization: `Bearer ${f.parent.token}` } });
  expect(rootView.status).toBe(200);
  const rootBody = await rootView.json() as { kbs: unknown[]; sources: unknown[] };
  expect(rootBody.kbs).toEqual([]);
  expect(Array.isArray(rootBody.sources)).toBe(true);
  expect((await fetch(f.parent.origin + "/api/admin/v1/knowledge/visible")).status).toBe(401);
});
