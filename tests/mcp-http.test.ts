import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { startMockMcpServer, type MockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

const TOKEN = "operator-bearer-SECRET-0001";
const noQca = async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }) as never;
const mock = (options: Parameters<typeof startMockMcpServer>[0] = {}): MockMcpServer => {
  const server = startMockMcpServer(options);
  cleanups.push(() => server.stop());
  return server;
};
const body = (upstream: MockMcpServer, extra: Record<string, unknown> = {}) => {
  const { acknowledged = [], ...rest } = extra;
  return {
    label: "Quotes", url: upstream.url, auth: { kind: "bearer" }, readOnly: true, ...rest,
    // The mock upstream is loopback, so every save explicitly acknowledges a private endpoint.
    acknowledged: ["private", ...(acknowledged as string[])],
  };
};

async function operator() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-http-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  const host = await startAdminConsole({ paths, port: 0, token: "platform-console-token", qcaReadiness: noQca });
  cleanups.push(() => host.stop());
  const callRaw = (path: string, method = "GET", payload?: unknown) => fetch(host.origin + "/api/admin/v1" + path, {
    method, headers: { authorization: "Bearer platform-console-token", origin: host.origin, "content-type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  // The mock upstream is loopback; a save or draft without an explicit private ack would (correctly) be refused.
  const call = (path: string, method = "GET", payload?: unknown) => {
    const write = (method === "PUT" && /^\/mcp\/servers\/[^/]+$/u.test(path)) || (method === "POST" && path === "/mcp/test-draft");
    const withAck = write && payload !== null && typeof payload === "object" && !Array.isArray(payload) && !("acknowledged" in payload)
      ? { acknowledged: ["private"], ...(payload as Record<string, unknown>) }
      : payload;
    return callRaw(path, method, withAck);
  };
  return { root, paths, host, call, callRaw, store: () => CredentialStore.open(paths.credentialsFile) };
}

test("operator: create, ack for write, update in place, list, delete; bearer is never returned", async () => {
  const f = await operator();
  const up = mock();
  expect((await f.call("/mcp/servers")).status).toBe(200);
  // read-only create with a bearer
  const created = await f.call("/mcp/servers/quotes", "PUT", body(up, { bearer: TOKEN }));
  expect(created.status).toBe(201);
  const text = await created.text();
  expect(text).not.toContain(TOKEN);
  expect(JSON.parse(text)).toMatchObject({ serverId: "quotes", readOnly: true, credentialConfigured: true, auth: { kind: "bearer" } });
  expect(f.store().getMcpCredential("quotes")).toMatchObject({ accessToken: TOKEN });
  // flipping to writable needs the "write" acknowledgement and writes nothing without it
  const refused = await f.call("/mcp/servers/quotes", "PUT", body(up, { readOnly: false }));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "confirmation_required", changes: ["write"] });
  expect(readSettings(f.paths).mcpServers[0]!.readOnly).toBe(true);
  // a new writable server needs it as well
  expect((await f.call("/mcp/servers/other", "PUT", body(up, { readOnly: false }))).status).toBe(409);
  expect(readSettings(f.paths).mcpServers).toHaveLength(1);
  // acknowledged update: in place, bearer omitted keeps the credential, createdAt preserved
  const createdAt = readSettings(f.paths).mcpServers[0]!.createdAt;
  const updated = await f.call("/mcp/servers/quotes", "PUT", body(up, { label: "Quotes 2", readOnly: false, acknowledged: ["write"] }));
  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({ label: "Quotes 2", readOnly: false, credentialConfigured: true });
  expect(readSettings(f.paths).mcpServers[0]!.createdAt).toBe(createdAt);
  expect(f.store().getMcpCredential("quotes")).toMatchObject({ accessToken: TOKEN });
  // flipping back to read-only needs no acknowledgement
  expect((await f.call("/mcp/servers/quotes", "PUT", body(up, { readOnly: true }))).status).toBe(200);
  // Plain http is allowed for any host, private or public.
  const remoteHttp = await f.call("/mcp/servers/remote-http", "PUT", body(up, { url: "http://10.1.2.3/mcp", bearer: TOKEN }));
  expect(remoteHttp.status).toBe(201);
  const remoteCfg = readSettings(f.paths).mcpServers.find(item => item.serverId === "remote-http");
  expect(remoteCfg?.transport === "streamable-http" ? remoteCfg.url : undefined).toBe("http://10.1.2.3/mcp");
  expect((await f.call("/mcp/servers/remote-http", "DELETE", {})).status).toBe(204);
  const publicHttp = await f.call("/mcp/servers/public-http", "PUT", body(up, { url: "http://example.com/mcp" }));
  expect(publicHttp.status).toBe(201);
  const publicCfg = readSettings(f.paths).mcpServers.find(item => item.serverId === "public-http");
  expect(publicCfg?.transport === "streamable-http" ? publicCfg.url : undefined).toBe("http://example.com/mcp");
  expect((await f.call("/mcp/servers/public-http", "DELETE", {})).status).toBe(204);
  // A private endpoint is refused until the owner explicitly acknowledges it.
  const noAck = await f.callRaw("/mcp/servers/no-ack", "PUT", { label: "No ack", url: up.url, auth: { kind: "none" }, readOnly: true });
  expect(noAck.status).toBe(409);
  expect(await noAck.json()).toMatchObject({ code: "confirmation_required", changes: ["private"] });
  // validation errors
  const bad = await f.call("/mcp/servers/bad", "PUT", body(up, { url: "ftp://example.com/mcp" }));
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ code: "invalid_request" });
  expect((await f.call("/mcp/servers/Bad Id", "PUT", body(up))).status).toBe(400);
  expect((await f.call("/mcp/servers/x", "PUT", { ...body(up), extra: 1 })).status).toBe(400);
  const listed = await (await f.call("/mcp/servers")).text();
  expect(listed).not.toContain(TOKEN);
  expect((await f.call("/mcp/available")).status).toBe(200);
  expect(await (await f.call("/mcp/available")).json()).toEqual({ servers: [{ serverId: "quotes", label: "Quotes", readOnly: true, credentialConfigured: true, credentialState: "configured" }] });
  expect((await f.call("/mcp/servers/quotes", "DELETE", {})).status).toBe(204);
  expect((await f.call("/mcp/servers/quotes", "DELETE", {})).status).toBe(404);
  expect(f.store().getMcpCredential("quotes")).toBeNull();
});

test("operator: mutations keep the origin and JSON content-type checks", async () => {
  const f = await operator();
  const up = mock();
  const foreign = await fetch(f.host.origin + "/api/admin/v1/mcp/servers/q", {
    method: "PUT", headers: { authorization: "Bearer platform-console-token", origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify(body(up)),
  });
  expect(foreign.status).toBe(403);
  const plain = await fetch(f.host.origin + "/api/admin/v1/mcp/servers/q", {
    method: "PUT", headers: { authorization: "Bearer platform-console-token", origin: f.host.origin, "content-type": "text/plain" }, body: JSON.stringify(body(up)),
  });
  expect(plain.status).toBe(415);
  expect(readSettings(f.paths).mcpServers).toEqual([]);
});

test("operator: test, credential (bearer, headless code, clear) and failures without secret material", async () => {
  const f = await operator();
  const up = mock();
  await f.call("/mcp/servers/quotes", "PUT", body(up));
  const missing = await (await f.call("/mcp/servers/quotes/test", "POST", {})).json() as { ok: boolean; reason?: string };
  expect(missing).toMatchObject({ ok: false, reason: "not_authenticated" });
  const set = await f.call("/mcp/servers/quotes/credential", "POST", { bearer: up.accessToken });
  expect(set.status).toBe(200);
  expect(await set.text()).not.toContain(up.accessToken);
  const tested = await f.call("/mcp/servers/quotes/test", "POST", {});
  expect(tested.status).toBe(200);
  expect(await tested.json()).toMatchObject({ ok: true, tools: expect.arrayContaining([expect.objectContaining({ name: "get_quote", confirm: false }), expect.objectContaining({ name: "submit_order", confirm: true })]) });
  const wrong = await f.call("/mcp/servers/quotes/credential", "POST", { bearer: "x" });
  expect(wrong.status).toBe(400);
  expect((await f.call("/mcp/servers/quotes/credential", "POST", { bearer: "aaaaaaaa", clear: true })).status).toBe(400);
  expect((await f.call("/mcp/servers/quotes/credential", "POST", {})).status).toBe(400);
  const cleared = await f.call("/mcp/servers/quotes/credential", "POST", { clear: true });
  expect(await cleared.json()).toMatchObject({ credentialConfigured: false });
  expect(f.store().getMcpCredential("quotes")).toBeNull();
  // a bad token is reported by the test as ok:false but still 200
  await f.call("/mcp/servers/quotes/credential", "POST", { bearer: "wrong-token-123" });
  const rejected = await f.call("/mcp/servers/quotes/test", "POST", {});
  expect(rejected.status).toBe(200);
  expect(await rejected.json()).toMatchObject({ ok: false, reason: "unauthorized" });
  // headless
  await f.call("/mcp/servers/hl", "PUT", { label: "HL", url: up.url, readOnly: true, auth: { kind: "oauth", headless: { endpoint: up.agentUrl } } });
  const bad = await f.call("/mcp/servers/hl/credential", "POST", { code: "WRONG-CODE" });
  expect(bad.status).toBe(422);
  const badBody = await bad.text();
  expect(badBody).not.toContain("WRONG-CODE");
  expect(JSON.parse(badBody).code).toMatch(/^(headless_code_rejected|headless_response_unrecognised|unauthorized)$/u);
  const good = await f.call("/mcp/servers/hl/credential", "POST", { code: "ONE-TIME-CODE" });
  expect(good.status).toBe(200);
  const goodText = await good.text();
  expect(goodText).not.toContain(up.accessToken);
  expect(JSON.parse(goodText)).toMatchObject({ serverId: "hl", credentialConfigured: true });
  expect(f.store().getMcpCredential("hl")?.kind).toBe("oauth");
  // headless on a server with none configured
  expect((await f.call("/mcp/servers/quotes/credential", "POST", { code: "ONE-TIME-CODE" })).status).toBe(422);
  expect((await f.call("/mcp/servers/ghost/test", "POST", {})).status).toBe(404);
});

test("operator: oauth begin/finish is single use, bound to a flow and expires with 410", async () => {
  const f = await operator();
  const up = mock();
  await f.call("/mcp/servers/oa", "PUT", { label: "OA", url: up.url, readOnly: true, auth: { kind: "oauth", clientId: "client-1" } });
  const begun = await f.call("/mcp/servers/oa/oauth/begin", "POST", {});
  expect(begun.status).toBe(200);
  const { flowId, url } = await begun.json() as { flowId: string; url: string };
  expect(url).toContain("/oauth2/authorize");
  expect((await f.call("/mcp/servers/oa/oauth/finish", "POST", { flowId: "nope", code: "ONE-TIME-CODE" })).status).toBe(410);
  const finished = await f.call("/mcp/servers/oa/oauth/finish", "POST", { flowId, code: "ONE-TIME-CODE" });
  expect(finished.status).toBe(200);
  expect(await finished.json()).toMatchObject({ serverId: "oa", credentialConfigured: true });
  const again = await f.call("/mcp/servers/oa/oauth/finish", "POST", { flowId, code: "ONE-TIME-CODE" });
  expect(again.status).toBe(410);
  expect(await again.json()).toMatchObject({ code: "flow_expired" });
  // a flow cannot be finished against another server
  await f.call("/mcp/servers/ob", "PUT", { label: "OB", url: up.url, readOnly: true, auth: { kind: "oauth", clientId: "client-1" } });
  const second = await (await f.call("/mcp/servers/oa/oauth/begin", "POST", {})).json() as { flowId: string };
  expect((await f.call("/mcp/servers/ob/oauth/finish", "POST", { flowId: second.flowId, code: "ONE-TIME-CODE" })).status).toBe(410);
  // begin without a client id is refused
  await f.call("/mcp/servers/oc", "PUT", { label: "OC", url: up.url, readOnly: true, auth: { kind: "oauth" } });
  expect((await f.call("/mcp/servers/oc/oauth/begin", "POST", {})).status).toBe(400);
});

test("operator: knowloom-profile entries are hidden from every route", async () => {
  const f = await operator();
  const up = mock();
  writeSettings(f.paths, { mcpServers: [{ serverId: "kb", label: "KB", url: "https://kb.example.internal/mcp/", transport: "streamable-http", auth: { kind: "bearer" }, readOnly: true, profile: "knowloom", createdAt: new Date().toISOString() }] });
  await f.call("/mcp/servers/quotes", "PUT", body(up));
  expect((await (await f.call("/mcp/servers")).json() as { servers: Array<{ serverId: string }> }).servers.map(s => s.serverId)).toEqual(["quotes"]);
  expect((await (await f.call("/mcp/available")).json() as { servers: Array<{ serverId: string }> }).servers.map(s => s.serverId)).toEqual(["quotes"]);
  expect((await f.call("/mcp/servers/kb", "DELETE", {})).status).toBe(404);
  expect((await f.call("/mcp/servers/kb/test", "POST", {})).status).toBe(404);
  expect((await f.call("/mcp/servers/kb/credential", "POST", { clear: true })).status).toBe(404);
  expect((await f.call("/mcp/servers/kb", "PUT", body(up))).status).toBe(409);
  expect(readSettings(f.paths).mcpServers.map(s => s.serverId).sort()).toEqual(["kb", "quotes"]);
});

test("agents: mounting a server needs mcpServers+:<id>; removal does not; in_use blocks delete", async () => {
  const f = await operator();
  const up = mock();
  await f.call("/mcp/servers/quotes", "PUT", body(up));
  await f.call("/mcp/servers/other", "PUT", body(up));
  const agentBody = { displayName: "Ana", modelId: "fixture.model", instructions: "x" };
  const noAck = await f.call("/agents", "POST", { ...agentBody, mcpServers: ["quotes"] });
  expect(noAck.status).toBe(409);
  expect(await noAck.json()).toMatchObject({ code: "confirmation_required", changes: ["mcpServers+:quotes"] });
  expect(await (await f.call("/agents")).json()).toEqual([]);
  const made = await f.call("/agents", "POST", { ...agentBody, mcpServers: ["quotes"], acknowledged: ["mcpServers+:quotes"] });
  expect(made.status).toBe(201);
  const agent = await made.json() as { agentId: string; revision: number; mcpServers: string[] };
  expect(agent.mcpServers).toEqual(["quotes"]);
  expect((await (await f.call("/agents/" + agent.agentId, "PATCH", { expectedRevision: 1, displayName: "Ana2" })).json() as { mcpServers: string[] }).mcpServers).toEqual(["quotes"]);
  const add = await f.call("/agents/" + agent.agentId, "PATCH", { expectedRevision: 2, mcpServers: ["quotes", "other"] });
  expect(add.status).toBe(409);
  expect(await add.json()).toMatchObject({ code: "confirmation_required", changes: ["mcpServers+:other"] });
  expect((await f.call("/agents/" + agent.agentId, "PATCH", { expectedRevision: 2, mcpServers: ["quotes", "other"], acknowledged: ["mcpServers+:quotes"] })).status).toBe(409);
  const acked = await f.call("/agents/" + agent.agentId, "PATCH", { expectedRevision: 2, mcpServers: ["quotes", "other"], acknowledged: ["mcpServers+:other"] });
  expect(acked.status).toBe(200);
  const inUse = await f.call("/mcp/servers/quotes", "DELETE", {});
  expect(inUse.status).toBe(409);
  expect(await inUse.json()).toMatchObject({ code: "in_use", agents: [agent.agentId] });
  expect(readSettings(f.paths).mcpServers).toHaveLength(2);
  // removals are free, then the server can go
  expect((await f.call("/agents/" + agent.agentId, "PATCH", { expectedRevision: 3, mcpServers: [] })).status).toBe(200);
  expect((await f.call("/mcp/servers/quotes", "DELETE", {})).status).toBe(204);
});

test("operator: group-shared tools block delete (in_use lists installations) and show a live status", async () => {
  const f = await operator();
  const up = mock();
  await f.call("/mcp/servers/quotes", "PUT", body(up, { bearer: up.accessToken }));
  const agent = await (await f.call("/agents", "POST", { displayName: "Ana", modelId: "fixture.model", instructions: "x" })).json() as { agentId: string };
  const registry = Registry.open(f.paths.registryDb);
  cleanups.push(() => registry.close());
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  const put = (payload: unknown) => f.call(`/installations/${installation.installationId}/shared-mcp`, "PUT", payload);
  const servers = [{ serverId: "quotes", tools: ["get_quote"] }];
  const needsAck = await put({ servers, expectedRevision: installation.revision });
  expect(needsAck.status).toBe(409);
  expect(await needsAck.json()).toMatchObject({ code: "confirmation_required", details: { preview: expect.stringContaining("本群") } });
  const writeTool = await put({ servers: [{ serverId: "quotes", tools: ["submit_order"] }], expectedRevision: installation.revision, acknowledged: ["group_share"] });
  expect(writeTool.status).toBe(400);
  expect(await writeTool.json()).toMatchObject({ code: "shared_mcp_tool_not_read_only" });
  const ok = await put({ servers, expectedRevision: installation.revision, acknowledged: ["group_share"] });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ sharedMcp: [{ serverId: "quotes", tools: [{ name: "get_quote", access: "read" }], status: "active" }] });
  const stale = await put({ servers: [], expectedRevision: installation.revision });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "revision_conflict" });
  const listed = await (await f.call("/installations")).json() as Array<{ sharedMcp: Array<{ status: string }> }>;
  expect(listed[0]!.sharedMcp[0]!.status).toBe("active");
  const inUse = await f.call("/mcp/servers/quotes", "DELETE", {});
  expect(inUse.status).toBe(409);
  expect(await inUse.json()).toMatchObject({ code: "in_use", agents: [], installations: [installation.installationId] });
  expect((await put({ servers: [], expectedRevision: installation.revision + 1 })).status).toBe(200);
  expect((await f.call("/mcp/servers/quotes", "DELETE", {})).status).toBe(204);
});

test("operator: GET servers/:id/tools lists live tools with tiers; unknown server is 404", async () => {
  const f = await operator();
  const up = mock();
  await f.call("/mcp/servers/quotes", "PUT", body(up, { bearer: up.accessToken }));
  const res = await f.call("/mcp/servers/quotes/tools");
  expect(res.status).toBe(200);
  const json = await res.json() as { server: { serverId: string }; tools: Array<{ name: string; tier: string; share: string }> };
  expect(json.server.serverId).toBe("quotes");
  // `share` is the tier as if the server were writable: a write tool on this read-only server is denied now but shareable as write.
  expect(json.tools.find((tool) => tool.name === "get_quote")?.share).toBe("read");
  expect(json.tools.find((tool) => tool.name === "submit_order")).toMatchObject({ tier: "denied", share: "write" });
  expect(json.tools.find((tool) => tool.name === "get_quote")?.tier).toBe("read");
  expect(json.tools.find((tool) => tool.name === "submit_order")?.tier).not.toBe("read");
  expect((await f.call("/mcp/servers/nope/tools")).status).toBe(404);
  expect((await f.call("/mcp/servers/quotes/tools", "POST", {})).status).toBe(405);
});

async function accounts() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-http-accounts-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const users = registry.accounts();
  const leaves = new Map<string, { origin: string; token: string }>();
  const sessions = [];
  const leafPaths = new Map<string, ReturnType<typeof resolvePaths>>();
  for (const username of ["alice", "bobby"]) {
    const session = await users.register({ username, password: "Account-password-123" });
    sessions.push(session);
    const leaf = resolvePaths(join(root, username));
    mkdirSync(leaf.root, { recursive: true });
    writeFileSync(join(leaf.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
    leafPaths.set(session.user.userId, leaf);
    const worker = await startAdminConsole({ paths: leaf, port: 0, accountWorker: true, token: `private-${username}-token`, qcaReadiness: noQca,
      runtimeConfig: async (method) => method === "runtime.config.get" ? { config: { providers: {}, catalog: { "self:model": { provider: "self" } } } } : { ok: true } });
    cleanups.push(() => worker.stop());
    leaves.set(session.user.userId, { origin: worker.origin, token: worker.token });
  }
  const pool = { ensure: async (id: string) => leaves.get(id)!, reconcile: async () => {}, close: async () => {} };
  const parent = await startAdminConsole({ paths, port: 0, accountWorkers: pool, token: "platform-console-token", qcaReadiness: noQca });
  cleanups.push(() => parent.stop());
  const [alice, bob] = sessions;
  const as = (session: NonNullable<typeof alice>) => (path: string, method = "GET", payload?: unknown) => fetch(parent.origin + "/api/admin/v1" + path, {
    method, headers: { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin: parent.origin, "content-type": "application/json" },
    ...(method === "GET" || method === "HEAD" ? {} : { body: JSON.stringify(payload ?? {}) }),
  });
  const root_ = (path: string, method = "GET", payload?: unknown) => fetch(parent.origin + "/api/admin/v1" + path, {
    method, headers: { authorization: "Bearer platform-console-token", origin: parent.origin, "content-type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  return { paths, parent, alice: as(alice!), bob: as(bob!), root: root_, aliceId: alice!.user.userId, leafPaths };
}

test("account workers: each user manages only their own servers behind the gateway; platform servers stay invisible", async () => {
  const f = await accounts();
  const up = mock();
  expect((await f.root("/mcp/servers/platform-only", "PUT", body(up, { bearer: TOKEN }))).status).toBe(201);
  const mine = await f.alice("/mcp/servers/mine", "PUT", body(up, { bearer: up.accessToken }));
  expect(mine.status).toBe(201);
  expect(await mine.text()).not.toContain(up.accessToken);
  const aliceView = await (await f.alice("/mcp/servers")).json() as { servers: Array<{ serverId: string }> };
  expect(aliceView.servers.map(s => s.serverId)).toEqual(["mine"]);
  expect(await (await f.bob("/mcp/servers")).json()).toEqual({ servers: [] });
  expect(await (await f.bob("/mcp/available")).json()).toEqual({ servers: [] });
  expect((await f.bob("/mcp/servers/mine/test", "POST")).status).toBe(404);
  expect((await f.bob("/mcp/servers/mine", "DELETE")).status).toBe(404);
  expect((await f.bob("/mcp/servers/platform-only", "DELETE")).status).toBe(404);
  expect((await f.alice("/mcp/servers/platform-only/credential", "POST", { clear: true })).status).toBe(404);
  const rootView = await (await f.root("/mcp/servers")).json() as { servers: Array<{ serverId: string }> };
  expect(rootView.servers.map(s => s.serverId)).toEqual(["platform-only"]);
  // the proxy path works end to end for test, oauth and write acknowledgement
  expect((await (await f.alice("/mcp/servers/mine/test", "POST")).json() as { ok: boolean }).ok).toBe(true);
  expect((await f.alice("/mcp/servers/mine", "PUT", body(up, { readOnly: false }))).status).toBe(409);
  expect((await f.alice("/mcp/servers/mine", "PUT", body(up, { readOnly: false, acknowledged: ["write"] }))).status).toBe(200);
  expect((await f.alice("/mcp/servers/mine", "DELETE")).status).toBe(204);
});

test("account workers: a cookie user never reaches the root's platform MCP routes", async () => {
  const f = await accounts();
  const up = mock();
  await f.root("/mcp/servers/platform-only", "PUT", body(up));
  // Without the operator bearer a cookie is served by the worker, never by the root handler.
  const viaCookie = await f.alice("/mcp/servers");
  expect((await viaCookie.json() as { servers: unknown[] }).servers).toEqual([]);
  // A user cannot mutate platform servers by id either.
  expect((await f.alice("/mcp/servers/platform-only", "DELETE")).status).toBe(404);
  expect(readSettings(f.paths).mcpServers.map(s => s.serverId)).toEqual(["platform-only"]);
  // No credentials at all is unauthorized.
  expect((await fetch(f.parent.origin + "/api/admin/v1/mcp/servers")).status).toBe(401);
  // An agent in a user's account cannot mount a server that only exists on the platform.
  const attempt = await f.alice("/agents", "POST", { displayName: "A", modelId: "self:model", mcpServers: ["platform-only"], acknowledged: ["mcpServers+:platform-only"] });
  expect(attempt.status).toBe(400);
  expect(await attempt.json()).toMatchObject({ code: "mcp_server_unknown" });
});

test("mount host is owner-scoped: a platform-only id is not mounted for a user-owned agent, the user's own server is, with the user's credential", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-scope-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const platform = resolvePaths(join(root, "platform"));
  mkdirSync(platform.root, { recursive: true });
  const operatorUp = mock({ accessToken: "operator-upstream-token" });
  const userUp = mock({ accessToken: "user-upstream-token" });
  const userId = "11111111-1111-4111-8111-111111111111";
  const otherId = "22222222-2222-4222-8222-222222222222";
  const now = new Date().toISOString();
  const entry = (serverId: string, url: string) => ({ serverId, label: serverId, url, transport: "streamable-http" as const, auth: { kind: "bearer" as const }, readOnly: true, createdAt: now });
  writeSettings(platform, { mcpServers: [entry("platform-only", operatorUp.url), entry("shared-id", operatorUp.url)] });
  const platformStore = CredentialStore.open(platform.credentialsFile);
  platformStore.putMcpCredential("platform-only", { kind: "bearer", accessToken: operatorUp.accessToken });
  platformStore.putMcpCredential("shared-id", { kind: "bearer", accessToken: operatorUp.accessToken });
  const tenant = prepareAccountTenant(platform, userId).paths;
  writeSettings(tenant, { mcpServers: [entry("mine", userUp.url), entry("shared-id", userUp.url)] });
  const tenantStore = CredentialStore.open(tenant.credentialsFile);
  tenantStore.putMcpCredential("mine", { kind: "bearer", accessToken: userUp.accessToken });
  tenantStore.putMcpCredential("shared-id", { kind: "bearer", accessToken: userUp.accessToken });
  prepareAccountTenant(platform, otherId);
  const host = createMcpMountHost({ paths: platform, credentials: platformStore, audit: () => {} });
  cleanups.push(() => host.close());
  const confirmation = { request: async () => "denied" as never };
  // an id that exists only on the platform is not mounted for the user's agent
  expect(await host.prepare({ runRef: "r1", serverIds: ["platform-only"], confirmation, ownerAccountId: userId })).toBeNull();
  // another user cannot see the first user's server
  expect(await host.prepare({ runRef: "r2", serverIds: ["mine"], confirmation, ownerAccountId: otherId })).toBeNull();
  // a malformed owner fails closed
  await expect(host.prepare({ runRef: "r3", serverIds: ["mine"], confirmation, ownerAccountId: "../x" })).rejects.toThrow();
  // the user's own servers mount, using the tenant's credential
  const lease = await host.prepare({ runRef: "r4", serverIds: ["mine", "platform-only", "shared-id"], confirmation, ownerAccountId: userId });
  expect(lease!.grant.servers.map(s => s.serverId).sort()).toEqual(["mine", "shared-id"]);
  const rpc = (method: string, params: unknown = {}) => fetch(lease!.grant.url, {
    method: "POST", headers: { authorization: `Bearer ${lease!.grant.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }).then(r => r.json()) as Promise<{ result?: { tools?: Array<{ name: string }> } }>;
  const listed = await rpc("tools/list");
  expect(listed.result!.tools!.map(t => t.name)).toEqual(expect.arrayContaining(["mine__get_quote", "shared-id__get_quote"]));
  expect(operatorUp.calls.some(c => c.tool !== undefined || c.rpc === "tools/list")).toBe(false);
  expect(userUp.rpcCalls("tools/list").length).toBeGreaterThan(0);
  expect(userUp.calls.every(c => c.status !== 401)).toBe(true);
  await lease!.close();
  // the platform owner still resolves from the platform settings and credential
  const platformLease = await host.prepare({ runRef: "r5", serverIds: ["platform-only", "mine"], confirmation, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID });
  expect(platformLease!.grant.servers.map(s => s.serverId)).toEqual(["platform-only"]);
  await platformLease!.close();
});

test("operator: GET then PUT with the listed auth is a no-op for a full OAuth server", async () => {
  const f = await operator();
  const up = mock();
  const created = await f.call("/mcp/servers/full", "PUT", { label: "Full", url: up.url, readOnly: true, auth: {
    kind: "oauth", clientId: "cid", resource: up.url, authorizationServer: "https://auth.example.com", scopes: ["read", "write"],
    headless: { endpoint: up.agentUrl, tool: "redeem", codeArgument: "otp" } } });
  expect(created.status).toBe(201);
  const before = readSettings(f.paths).mcpServers[0]!;
  const listed = (await (await f.call("/mcp/servers")).json() as { servers: Array<Record<string, any>> }).servers[0]!;
  expect(listed.auth).toEqual({ kind: "oauth", headless: true, clientId: "cid", resource: up.url, authorizationServer: "https://auth.example.com/", scopes: ["read", "write"], headlessConfig: { endpoint: up.agentUrl, tool: "redeem", codeArgument: "otp" } });
  const { headless: _flag, headlessConfig, ...rest } = listed.auth;
  const put = await f.call("/mcp/servers/full", "PUT", { label: listed.label, url: listed.url, readOnly: listed.readOnly, auth: { ...rest, headless: headlessConfig } });
  expect(put.status).toBe(200);
  expect(readSettings(f.paths).mcpServers[0]).toEqual(before);
});

test("operator: tool levels in the listing; lowering needs a per-tool ack and is audited; raising does not", async () => {
  const f = await operator();
  const extra = [{ name: "wipe_all", annotations: { destructiveHint: true } }, { name: "send_mail", annotations: { openWorldHint: true } }];
  const up = mock({ extraTools: extra });
  const registry = Registry.open(f.paths.registryDb);
  cleanups.push(() => registry.close());
  await f.call("/mcp/servers/quotes", "PUT", body(up, { bearer: up.accessToken, readOnly: false, acknowledged: ["write"] }));
  const tools = async () => (await (await f.call("/mcp/servers/quotes/tools")).json() as { tools: Array<Record<string, any>> }).tools;
  const first = await tools();
  expect(first.find((tool) => tool.name === "get_quote")).toMatchObject({ level: "read", levelSource: "annotation" });
  expect(first.find((tool) => tool.name === "submit_order")).toMatchObject({ level: "write", levelSource: "undeclared", tier: "write" });
  expect(first.find((tool) => tool.name === "wipe_all")).toMatchObject({ level: "high", reason: "destructive", tier: "write", share: "write" });
  expect(first.find((tool) => tool.name === "send_mail")).toMatchObject({ level: "high", reason: "external_send" });
  // Raising (write -> high) needs no acknowledgement.
  const raise = await f.call("/mcp/servers/quotes", "PUT", body(up, { readOnly: false, tools: { levels: { submit_order: "high" } } }));
  expect(raise.status).toBe(200);
  expect((await tools()).find((tool) => tool.name === "submit_order")).toMatchObject({ level: "high", levelSource: "override", declared: { level: "write" } });
  // Lowering needs the per-tool ack, and nothing is written without it.
  const lower = { readOnly: false, tools: { levels: { submit_order: "write", wipe_all: "read" } } };
  const refused = await f.call("/mcp/servers/quotes", "PUT", body(up, lower));
  expect(refused.status).toBe(409);
  const refusedBody = await refused.json() as { code: string; message: string; changes: string[]; details: { changes: string[] } };
  expect(refusedBody).toMatchObject({ code: "confirmation_required", message: "你确认此工具不会修改数据或对外发送" });
  expect(refusedBody.changes.sort()).toEqual(["tool_level:submit_order", "tool_level:wipe_all"]);
  expect(refusedBody.details.changes.sort()).toEqual(refusedBody.changes.sort());
  expect(readSettings(f.paths).mcpServers[0]!.tools?.levels).toEqual({ submit_order: "high" });
  // Acknowledging only one still refuses the other.
  const partial = await f.call("/mcp/servers/quotes", "PUT", body(up, { ...lower, acknowledged: ["tool_level:submit_order"] }));
  expect(partial.status).toBe(409);
  expect((await partial.json() as { changes: string[] }).changes).toEqual(["tool_level:wipe_all"]);
  const ok = await f.call("/mcp/servers/quotes", "PUT", body(up, { ...lower, acknowledged: ["tool_level:submit_order", "tool_level:wipe_all"] }));
  expect(ok.status).toBe(200);
  expect(readSettings(f.paths).mcpServers[0]!.tools?.levels).toEqual({ submit_order: "write", wipe_all: "read" });
  const rows = (registry as unknown as { db: { query: (sql: string) => { all: () => Array<{ detail_json: string; entity_id: string }> } } }).db
    .query("SELECT detail_json, entity_id FROM audit WHERE action='mcp.tool_level'").all();
  const details = rows.map((row) => JSON.parse(row.detail_json) as Record<string, string>);
  expect(details.map((row) => [row.serverId, row.tool, row.from, row.to]).sort()).toEqual([
    ["quotes", "submit_order", "default", "high"], ["quotes", "submit_order", "high", "write"], ["quotes", "wipe_all", "default", "read"],
  ]);
  // Removing an override that lowers (read override over a high declaration) is a lowering too; an unreachable lookup is judged conservatively.
  const dropRead = await f.call("/mcp/servers/quotes", "PUT", body(up, { readOnly: false, tools: { levels: { submit_order: "write" } } }));
  expect(dropRead.status).toBe(200); // wipe_all override removed -> back to high declared: raising
  // Legacy confirm input is still accepted.
  expect((await f.call("/mcp/servers/quotes", "PUT", body(up, { readOnly: false, tools: { confirm: ["get_*"] } }))).status).toBe(200);
  expect(readSettings(f.paths).mcpServers[0]!.tools).toEqual({ confirm: ["get_*"] });
});

test("operator: an overridden tool whose upstream declaration changed is flagged declarationChanged", async () => {
  const f = await operator();
  const up = mock({ extraTools: [{ name: "sync_all", annotations: { destructiveHint: true } }] });
  await f.call("/mcp/servers/quotes", "PUT", body(up, { bearer: up.accessToken, readOnly: false, acknowledged: ["write", "tool_level:sync_all", "tool_level:get_quote"], tools: { levels: { sync_all: "write", get_quote: "read" } } }));
  const find = async (name: string) => ((await (await f.call("/mcp/servers/quotes/tools")).json() as { tools: Array<Record<string, any>> }).tools).find((tool) => tool.name === name)!;
  const first = await find("sync_all");
  expect(first).toMatchObject({ level: "write", levelSource: "override", declared: { level: "high", reason: "destructive" } });
  expect(first.declarationChanged).toBeUndefined();
  // The first sighting under an override is remembered per tool, and only overridden tools are tracked.
  const file = join(f.paths.root, "control", "mcp-status", "quotes.declared.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ sync_all: "high:destructive", get_quote: "read:" });
  // Earlier the upstream said plain write: the declaration has changed since.
  writeFileSync(file, JSON.stringify({ sync_all: "write:", get_quote: "read:" }));
  const changed = await find("sync_all");
  expect(changed.declarationChanged).toBe(true);
  expect((await find("get_quote")).declarationChanged).toBeUndefined();
});

const KEY1 = "api-key-secret-value-AAAA-1111";
const KEY2 = "api-key-secret-value-BBBB-2222";
const TENANT = "tenant-secret-value-CCCC-3333";
const settingsText = (paths: ReturnType<typeof resolvePaths>) => JSON.stringify(readSettings(paths));

test("secret headers: PUT is write-only, names live in settings, values only in the credential store, listing never shows a value", async () => {
  const f = await operator();
  const up = mock({ requiredHeaders: { "x-api-key": KEY1, "x-tenant": TENANT } });
  const created = await f.call("/mcp/servers/keyed", "PUT", {
    label: "Keyed", url: up.url, auth: { kind: "headers" }, readOnly: true, secretHeaders: { "X-API-Key": KEY1, "X-Tenant": TENANT },
  });
  expect(created.status).toBe(201);
  const text = await created.text();
  for (const secret of [KEY1, TENANT]) expect(text).not.toContain(secret);
  const view = JSON.parse(text);
  expect(view).toMatchObject({ auth: { kind: "headers" }, secretHeaderNames: ["X-API-Key", "X-Tenant"], credentialConfigured: true });
  expect(view.credential).toMatchObject({
    state: "configured", bearer: null, oauth: null,
    headers: [{ name: "X-API-Key", configured: true, last4: "1111" }, { name: "X-Tenant", configured: true, last4: "3333" }],
  });
  expect(typeof view.credential.headers[0].updatedAt).toBe("number");
  // settings hold names, never values
  const firstCfg = readSettings(f.paths).mcpServers[0]!;
  expect(firstCfg.transport === "streamable-http" ? firstCfg.secretHeaderNames : undefined).toEqual(["X-API-Key", "X-Tenant"]);
  for (const secret of [KEY1, TENANT]) expect(settingsText(f.paths)).not.toContain(secret);
  expect(f.store().getMcpCredential("keyed")).toMatchObject({ kind: "headers", headers: { "X-API-Key": KEY1, "X-Tenant": TENANT } });
  // listing, available and tools never carry a value
  const listed = await (await f.call("/mcp/servers")).text();
  const available = await (await f.call("/mcp/available")).text();
  for (const secret of [KEY1, TENANT]) { expect(listed).not.toContain(secret); expect(available).not.toContain(secret); }
  expect(JSON.parse(listed).servers[0]).toMatchObject({ credentialState: "configured", credential: { state: "configured" } });
  // the saved server is reachable only with the headers; the explicit test sends them
  const tested = await (await f.call("/mcp/servers/keyed/test", "POST")).json();
  expect(tested).toMatchObject({ ok: true });
  expect(up.rpcCalls("initialize").every((call) => call.headers["x-api-key"] === KEY1 && call.headers["authorization"] === undefined)).toBe(true);
  // an update that omits secretHeaders keeps every value
  const kept = await f.call("/mcp/servers/keyed", "PUT", { label: "Keyed 2", url: up.url, auth: { kind: "headers" }, readOnly: true });
  expect(kept.status).toBe(200);
  expect(f.store().getMcpCredential("keyed")).toMatchObject({ headers: { "X-API-Key": KEY1, "X-Tenant": TENANT } });
});

test("secret headers: rotate, clear some, clear all go through the credential route", async () => {
  const f = await operator();
  const required = { "x-api-key": KEY1, "x-tenant": TENANT };
  const up = mock({ requiredHeaders: required });
  await f.call("/mcp/servers/keyed", "PUT", { label: "Keyed", url: up.url, auth: { kind: "headers" }, readOnly: true, secretHeaders: { "X-API-Key": KEY1, "X-Tenant": TENANT } });
  const stamp = (name: string) => f.store().getMcpCredential("keyed")!.headerMeta![name]!.updatedAt!;
  const tenantStamp = stamp("X-Tenant");
  // undeclared names are refused and write nothing
  const undeclared = await f.call("/mcp/servers/keyed/credential", "POST", { secretHeaders: { "X-Other": "other-secret-value-1" } });
  expect(undeclared.status).toBe(400);
  expect(f.store().getMcpCredential("keyed")!.headers).not.toHaveProperty("X-Other");
  // rotate one header: the server accepts only the new value, the other stamp is untouched
  required["x-api-key"] = KEY2;
  await Bun.sleep(5);
  const rotated = await f.call("/mcp/servers/keyed/credential", "POST", { secretHeaders: { "x-api-key": KEY2 } }); // names match case-insensitively
  expect(rotated.status).toBe(200);
  const rotatedText = await rotated.text();
  for (const secret of [KEY1, KEY2, TENANT]) expect(rotatedText).not.toContain(secret);
  expect(JSON.parse(rotatedText).credential.headers[0]).toMatchObject({ name: "X-API-Key", last4: "2222" });
  expect(stamp("X-Tenant")).toBe(tenantStamp);
  expect(stamp("X-API-Key")).toBeGreaterThan(tenantStamp);
  expect(await (await f.call("/mcp/servers/keyed/test", "POST")).json()).toMatchObject({ ok: true });
  // clear some: partial, which the U2 state counts as missing
  const cleared = await f.call("/mcp/servers/keyed/credential", "POST", { clearHeaders: ["X-Tenant"] });
  const partial = await cleared.json() as any;
  expect(partial.credential).toMatchObject({ state: "partial", headers: [{ name: "X-API-Key", configured: true }, { name: "X-Tenant", configured: false, last4: null, updatedAt: null }] });
  const listed = ((await (await f.call("/mcp/servers")).json()) as any).servers[0];
  expect(listed).toMatchObject({ credentialState: "missing", status: { state: "missing_credential" } });
  expect(await (await f.call("/mcp/servers/keyed/test", "POST")).json()).toMatchObject({ ok: false, reason: "not_authenticated" });
  // clear all
  const all = await (await f.call("/mcp/servers/keyed/credential", "POST", { clear: true })).json() as any;
  expect(all.credential).toMatchObject({ state: "missing", headers: [{ configured: false }, { configured: false }] });
  expect(f.store().getMcpCredential("keyed")).toBeNull();
  // the names stay declared so a later set works
  expect((await f.call("/mcp/servers/keyed/credential", "POST", { secretHeaders: { "X-API-Key": KEY1 } })).status).toBe(200);
});

test("secret headers: bearer plus headers; rotating the bearer keeps the headers; changing the name set drops removed values", async () => {
  const f = await operator();
  const up = mock();
  const created = await f.call("/mcp/servers/both", "PUT", body(up, { bearer: up.accessToken, secretHeaders: { "X-Extra": "extra-secret-value-0001" } }));
  expect(created.status).toBe(201);
  const text = await created.text();
  expect(text).not.toContain("extra-secret-value-0001");
  expect(JSON.parse(text).credential).toMatchObject({ state: "configured", bearer: { configured: true }, headers: [{ name: "X-Extra", configured: true }] });
  expect(await (await f.call("/mcp/servers/both/test", "POST")).json()).toMatchObject({ ok: true });
  expect(up.rpcCalls("initialize").at(-1)!.headers["x-extra"]).toBe("extra-secret-value-0001");
  // rotate the bearer: the secret header survives
  up.accessToken = "rotated-bearer-token-0002";
  expect((await f.call("/mcp/servers/both/credential", "POST", { bearer: up.accessToken })).status).toBe(200);
  expect(f.store().getMcpCredential("both")).toMatchObject({ kind: "bearer", accessToken: "rotated-bearer-token-0002", headers: { "X-Extra": "extra-secret-value-0001" } });
  // dropping the name from the declared set drops its value
  const shrunk = await f.call("/mcp/servers/both", "PUT", body(up, { secretHeaderNames: [] }));
  expect(shrunk.status).toBe(200);
  const shrunkCfg = readSettings(f.paths).mcpServers[0]!;
  expect(shrunkCfg.transport === "streamable-http" ? shrunkCfg.secretHeaderNames : undefined).toBeUndefined();
  expect(f.store().getMcpCredential("both")!.headers).toBeUndefined();
  expect(f.store().getMcpCredential("both")).toMatchObject({ kind: "bearer", accessToken: "rotated-bearer-token-0002" });
  // forbidden names are refused with a field message and no secret echo
  const forbidden = await f.call("/mcp/servers/bad", "PUT", body(up, { secretHeaders: { Authorization: "must-not-be-echoed-value" } }));
  expect(forbidden.status).toBe(400);
  expect(await forbidden.text()).not.toContain("must-not-be-echoed-value");
  expect(readSettings(f.paths).mcpServers.map((s) => s.serverId)).toEqual(["both"]);
});

test("test-draft takes secretHeaders transiently and sends them upstream; nothing is stored", async () => {
  const f = await operator();
  const up = mock({ requiredHeaders: { "x-api-key": KEY1 } });
  const draft = await f.call("/mcp/test-draft", "POST", { label: "Keyed", url: up.url, auth: { kind: "headers" }, readOnly: true, secretHeaders: { "X-API-Key": KEY1 } });
  const text = await draft.text();
  expect(JSON.parse(text)).toMatchObject({ ok: true, serverInfo: { name: "mock-mcp" } });
  expect(text).not.toContain(KEY1);
  expect(up.rpcCalls("initialize")[0]!.headers["x-api-key"]).toBe(KEY1);
  expect(readSettings(f.paths).mcpServers).toEqual([]);
  expect(f.store().getMcpCredential("draft")).toBeNull();
  // a wrong or missing value is reported, not thrown
  const wrong = await (await f.call("/mcp/test-draft", "POST", { label: "Keyed", url: up.url, auth: { kind: "headers" }, readOnly: true, secretHeaders: { "X-API-Key": "wrong-secret-value-0000" } })).json();
  expect(wrong).toMatchObject({ ok: false, reason: "unauthorized" });
  // headers authentication without any header cannot be a draft
  expect((await f.call("/mcp/test-draft", "POST", { label: "Keyed", url: up.url, auth: { kind: "headers" }, readOnly: true })).status).toBe(400);
});
