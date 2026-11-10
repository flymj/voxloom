import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AdminService, type GroupSharingPort, type SharedMcpToolsSource } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { parsePluginSpecs, runCli } from "../src/cli.ts";
import { writeSettings } from "../src/config/settings.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { sharedMcpFingerprint } from "../src/mcp/shared-mcp.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { installationKnowledgeRefs, pendingShareItems } from "../src/share-source.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const X = "11111111-1111-4111-8111-111111111111";
const Y = "22222222-2222-4222-8222-222222222222";
const server = (serverId: string, url: string) => ({
  serverId, label: serverId.toUpperCase(), url, transport: "streamable-http" as const, auth: { kind: "bearer" as const },
  readOnly: true, timeoutMs: 5000, createdAt: new Date().toISOString(),
});

function setup(options: { worker?: string; notice?: import("../src/accounts/share-notice.ts").ShareNotice; sourceTools?: Array<{ name: string; annotations?: Record<string, unknown> }> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-group-sharing-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const platformMock = startMockMcpServer();
  const sourceMock = startMockMcpServer({ accessToken: "at-source-account-token", ...(options.sourceTools === undefined ? {} : { extraTools: options.sourceTools }) });
  cleanups.push(() => platformMock.stop());
  cleanups.push(() => sourceMock.stop());
  writeSettings(paths, { mcpServers: [server("quotes", platformMock.url)] });
  const credentials = CredentialStore.open(paths.credentialsFile);
  credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: platformMock.accessToken });
  // X's tenant: same server id, different upstream and credential.
  const tenantX = prepareAccountTenant(paths, X).paths;
  writeSettings(tenantX, { mcpServers: [server("quotes", sourceMock.url), server("xonly", sourceMock.url)] });
  const credsX = CredentialStore.open(tenantX.credentialsFile);
  credsX.putMcpCredential("quotes", { kind: "bearer", accessToken: sourceMock.accessToken });
  credsX.putMcpCredential("xonly", { kind: "bearer", accessToken: sourceMock.accessToken });
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const host = createMcpMountHost({ paths, credentials, audit: () => {} });
  cleanups.push(async () => { await host.close(); workspaces.close(); registry.close(); });
  const sharedMcpTools: SharedMcpToolsSource = { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, list: (o) => host.list(o), tools: (o, s) => host.tools(o, s) };
  const enabled = new Set([X]);
  const plugins = new Map<string, { id: string; label: string }[]>([[X, [{ id: "a1", label: "Alpha" }, { id: "dws", label: "钉钉" }]]]);
  const offers = new Map<string, {kbId:string;name:string}[]>([[X,[{kbId:"offered",name:"Offered"}]]]);
  // K2: the operator's grant creates the installation-audience share straight away (the real port wraps KnowledgeShareService).
  let shareCounter = 0;
  const groupSharing: GroupSharingPort = {
    knowledgeBases: async id => offers.get(id) ?? [],
    knowledgeRequestAllowed: (id, kbIds) => enabled.has(id) && kbIds.every(kbId => offers.get(id)?.some(kb => kb.kbId === kbId) === true),
    accountEnabled: (id) => enabled.has(id),
    displayName: (id) => (id === X ? "小王" : null),
    installedPlugins: async (id) => plugins.get(id) ?? [],
    listCandidates: () => [...enabled].map((accountId) => ({ accountId, displayName: "小王" })),
    mcpServers: (id) => host.list(id).map(({ serverId, label }) => ({ serverId, label })),
    openKnowledgeShare: async ({ ownerAccountId, installationId, kbIds }) => {
      const shareId = `kb-share-${++shareCounter}`;
      const now = Date.now();
      registry.knowledgeShares().create({ shareId, ownerAccountId, kbIds: [...kbIds], audience: { kind: "installation", installationId }, label: "g1", now });
      return { shareId, confirmedAt: now };
    },
    revokeKnowledgeShare: async (_ownerAccountId, shareId) => { registry.knowledgeShares().withdraw(shareId, Date.now()); },
  };
  const admin = new AdminService({
    registry, workspaces, paths, credentials, sharedMcpTools,
    ...(options.worker === undefined ? { groupSharing } : { ownerAccountId: options.worker }),
    ...(options.notice === undefined ? {} : { shareNotice: options.notice }),
  });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  return { paths, registry, admin, agent, installation, id: installation.installationId, enabled, plugins, offers, groupSharing, platformMock, sourceMock, tenantX };
}

const rev = (f: ReturnType<typeof setup>) => f.admin.installation(f.id).revision;

test("schema 67 migrates a v66 database: mode mcp where shares exist, none elsewhere", () => {
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(67);
  const f = setup();
  f.registry.setInstallationSharedMcp(f.id, [{ serverId: "quotes", tools: [{ name: "get_quote", access: "read" }], fingerprint: "f", confirmedAt: 1 }], f.installation.revision);
  f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g2", conversationKind: "group", displayName: "g2", seenAt: 1 });
  const other = f.registry.bindGroup("c1", "g2", f.agent.agentId, null);
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  for (const column of ["group_share_mode", "share_source_account_id", "shared_plugin_ids_json"]) db.exec(`ALTER TABLE installations DROP COLUMN ${column}`);
  db.exec("UPDATE schema_meta SET version=66");
  db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getInstallation(f.id)).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: null, sharedPluginIds: [] });
    expect(upgraded.getInstallation(other.installationId)).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [] });
  } finally { upgraded.close(); }
});

test("registry setInstallationGroupSharing is a CAS with audit; a source change clears sharedMcp; rebind and unbind reset everything", () => {
  const f = setup();
  const shared = f.registry.setInstallationSharedMcp(f.id, [{ serverId: "quotes", tools: [{ name: "get_quote", access: "read" }], fingerprint: "f", confirmedAt: 1 }], f.installation.revision);
  const sameSource = f.registry.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: null, pluginIds: [] }, shared.revision, "operator");
  expect(sameSource.sharedMcp).toHaveLength(1);
  expect(() => f.registry.setInstallationGroupSharing(f.id, { mode: "none", sourceAccountId: null, pluginIds: [] }, shared.revision, "operator")).toThrow("revision conflict");
  const moved = f.registry.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: X, pluginIds: ["ignored"] }, sameSource.revision, "operator");
  expect(moved).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: X, sharedMcp: [], sharedPluginIds: [] });
  const account = f.registry.setInstallationGroupSharing(f.id, { mode: "account", sourceAccountId: X, pluginIds: ["a1", "a1"] }, moved.revision, "operator");
  expect(account).toMatchObject({ groupShareMode: "account", sharedPluginIds: ["a1"] });
  const latest = f.registry.latestGroupSharingChange(f.id)!;
  expect(latest).toMatchObject({ by: "operator", mode: "account" });
  const audit = new Database(f.paths.registryDb, { readonly: true }).query("SELECT detail_json FROM audit WHERE action='installation.group_sharing' ORDER BY rowid DESC LIMIT 1").get() as { detail_json: string };
  expect(JSON.parse(audit.detail_json)).toMatchObject({ mode: "account", sourceAccountId: X, pluginIds: ["a1"], by: "operator" });
  expect(f.registry.listInstallationsSharedFrom(X).map((i) => i.installationId)).toEqual([f.id]);
  const rebound = f.registry.rebindInstallation(f.id, f.agent.agentId, account.revision);
  expect(rebound).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [], sharedMcp: [] });
  const again = f.registry.setInstallationGroupSharing(f.id, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, rebound.revision, "operator");
  expect(f.registry.unbindInstallation(f.id, again.revision)).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [] });
});

test("platform host: any enabled account may be the source; unknown or disabled is rejected; none needs no confirmation", async () => {
  const f = setup();
  const set = (body: Record<string, unknown>) => f.admin.setInstallationGroupSharing(f.id, { expectedRevision: rev(f), ...body } as never);
  await expect(set({ mode: "bogus" })).rejects.toMatchObject({ code: "group_share_invalid" });
  await expect(set({ mode: "mcp", sourceAccountId: Y, acknowledged: ["account_share"] })).rejects.toMatchObject({ code: "group_share_source_invalid", status: 400 });
  f.enabled.add(Y);
  f.enabled.delete(Y);
  await expect(set({ mode: "account", sourceAccountId: null, pluginIds: ["a1"] })).rejects.toMatchObject({ code: "group_share_source_invalid" });
  const mcp = await set({ mode: "mcp", sourceAccountId: X, acknowledged: ["account_share"] });
  expect(mcp).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: X });
  expect(f.registry.latestGroupSharingChange(f.id)!.by).toBe("operator");
  const platformScope = await set({ mode: "mcp", sourceAccountId: null });
  expect(platformScope).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: null });
  const none = await set({ mode: "none" });
  expect(none).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [] });
});

test("account mode: plugins must be installed by the source; expansion needs account_share, narrowing does not", async () => {
  const f = setup();
  const set = (body: Record<string, unknown>) => f.admin.setInstallationGroupSharing(f.id, { expectedRevision: rev(f), ...body } as never);
  await expect(set({ mode: "account", sourceAccountId: X, pluginIds: [], acknowledged: ["account_share"] })).rejects.toMatchObject({ code: "group_share_plugin_not_installed" });
  await expect(set({ mode: "account", sourceAccountId: X, pluginIds: ["ghost"], acknowledged: ["account_share"] })).rejects.toMatchObject({ code: "group_share_plugin_not_installed", details: { pluginIds: ["ghost"] } });
  const refused = await set({ mode: "account", sourceAccountId: X, pluginIds: ["a1"] }).catch((error) => error);
  expect(refused).toMatchObject({ status: 409, code: "confirmation_required", details: { changes: ["account_share"] } });
  expect(refused.details.preview).toContain("小王");
  expect(refused.details.preview).toContain("Alpha");
  expect(f.admin.installation(f.id).groupShareMode).toBe("none");
  const one = await set({ mode: "account", sourceAccountId: X, pluginIds: ["a1"], acknowledged: ["account_share"] });
  expect(one).toMatchObject({ groupShareMode: "account", sharedPluginIds: ["a1"] });
  // Adding a plugin is an expansion; same set again and narrowing are not.
  await expect(set({ mode: "account", sourceAccountId: X, pluginIds: ["a1", "dws"] })).rejects.toMatchObject({ code: "confirmation_required" });
  const two = await set({ mode: "account", sourceAccountId: X, pluginIds: ["a1", "dws"], acknowledged: ["account_share"] });
  expect(two.sharedPluginIds).toEqual(["a1", "dws"]);
  expect((await set({ mode: "account", sourceAccountId: X, pluginIds: ["dws"] })).sharedPluginIds).toEqual(["dws"]);
  expect((await set({ mode: "account", sourceAccountId: X, pluginIds: ["dws"] })).sharedPluginIds).toEqual(["dws"]);
  expect((await set({ mode: "none" })).groupShareMode).toBe("none");
});

test("mcp mode with a new source needs account_share; direct conversations and other providers are refused", async () => {
  const f = setup();
  await expect(f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: X, expectedRevision: rev(f) }))
    .rejects.toMatchObject({ code: "confirmation_required", details: { changes: ["account_share"] } });
  f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "d1", conversationKind: "direct", displayName: "d1", seenAt: 2 });
  const direct = f.registry.bindGroup("c1", "d1", f.agent.agentId, null);
  await expect(f.admin.setInstallationGroupSharing(direct.installationId, { mode: "mcp", expectedRevision: direct.revision }))
    .rejects.toMatchObject({ code: "group_share_direct_conversation" });
});

test("shared-mcp validation and fingerprint come from the source's scope, not the platform's same-id server", async () => {
  const f = setup();
  const sourced = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: X, expectedRevision: rev(f), acknowledged: ["account_share"] });
  // A server only X has is shareable; the platform has no "xonly".
  const xonly = await f.admin.setInstallationSharedMcp(f.id, { servers: [{ serverId: "xonly", tools: ["get_quote"] }], expectedRevision: sourced.revision, acknowledged: ["group_share"] });
  expect(xonly.sharedMcp[0]!.fingerprint).toBe(sharedMcpFingerprint(server("xonly", f.sourceMock.url)));
  const quotes = await f.admin.setInstallationSharedMcp(f.id, { servers: [{ serverId: "quotes", tools: ["get_quote"] }], expectedRevision: xonly.revision, acknowledged: ["group_share"] });
  expect(quotes.sharedMcp[0]!.fingerprint).toBe(sharedMcpFingerprint(server("quotes", f.sourceMock.url)));
  expect(quotes.sharedMcp[0]!.fingerprint).not.toBe(sharedMcpFingerprint(server("quotes", f.platformMock.url)));
  // Live status reads X's tenant.
  expect(f.admin.installationSharedMcpView(quotes).sharedMcp[0]!.status).toBe("active");
  writeSettings(f.tenantX, { mcpServers: [server("quotes", f.platformMock.url)] });
  expect(f.admin.installationSharedMcpView(quotes).sharedMcp[0]!.status).toBe("needs_reconfirm");
  // X's credential missing -> not authenticated, even though the platform has one for "quotes".
  writeSettings(f.tenantX, { mcpServers: [server("quotes", f.sourceMock.url)] });
  CredentialStore.open(f.tenantX.credentialsFile).deleteMcpCredential("quotes");
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: [{ serverId: "quotes", tools: ["get_quote"] }], expectedRevision: quotes.revision }))
    .rejects.toMatchObject({ code: "shared_mcp_not_authenticated" });
  // Changing the source clears the entries (same names belong to another scope).
  const back = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: null, expectedRevision: rev(f) });
  expect(back.sharedMcp).toEqual([]);
  // The platform scope has "quotes" but not "xonly".
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: [{ serverId: "xonly", tools: ["get_quote"] }], expectedRevision: back.revision, acknowledged: ["group_share"] }))
    .rejects.toMatchObject({ code: "shared_mcp_server_unknown" });
});

test("candidates and view statuses on the platform host", async () => {
  const f = setup();
  const candidates = await f.admin.groupSharingCandidates(f.id);
  expect(candidates).toEqual([{ accountId: X, displayName: "小王", plugins: [{ id: "a1", label: "Alpha" }, { id: "dws", label: "钉钉" }], knowledgeBases: [{kbId:"offered",name:"Offered"}], mcpServers: [{ serverId: "quotes", label: "QUOTES" }, { serverId: "xonly", label: "XONLY" }] }]);
  expect((await f.admin.installationView(f.admin.installation(f.id))).sharingStatus).toBe("none");
  const account = await f.admin.setInstallationGroupSharing(f.id, { mode: "account", sourceAccountId: X, pluginIds: ["a1"], expectedRevision: rev(f), acknowledged: ["account_share"] });
  expect(await f.admin.installationView(account)).toMatchObject({ sharingStatus: "active", shareSourceAccountId: X, shareSourceDisplayName: "小王", sharedPluginIds: ["a1"] });
  f.plugins.set(X, []);
  expect((await f.admin.installationView(account)).sharingStatus).toBe("inactive_no_plugins");
  f.enabled.delete(X);
  expect((await f.admin.installationView(account)).sharingStatus).toBe("inactive_source_disabled");
  f.registry.setInstallationGroupSharing(f.id, { mode: "none", sourceAccountId: null, pluginIds: [] }, rev(f), "source_withdrawn");
  expect((await f.admin.installationView(f.admin.installation(f.id))).sharingStatus).toBe("withdrawn");
  await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", expectedRevision: rev(f) });
  await f.admin.setInstallationGroupSharing(f.id, { mode: "none", expectedRevision: rev(f) });
  expect((await f.admin.installationView(f.admin.installation(f.id))).sharingStatus).toBe("none");
});

test("account worker host: the source can only be the account itself; own plugins need the preview; by is the account id", async () => {
  const f = setup({ worker: X });
  await expect(f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: Y, expectedRevision: rev(f) })).rejects.toMatchObject({ code: "group_share_source_must_be_host" });
  await expect(f.admin.setInstallationGroupSharing(f.id, { mode: "account", sourceAccountId: X, pluginIds: ["a1"], expectedRevision: rev(f) }))
    .rejects.toMatchObject({ code: "confirmation_required" });
  const own = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: X, expectedRevision: rev(f) });
  expect(own).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: X });
  expect(f.registry.latestGroupSharingChange(f.id)!.by).toBe(X);
  // Shared tools are validated in the worker's own scope (the process paths), not a nested tenant.
  const shared = await f.admin.setInstallationSharedMcp(f.id, { servers: [{ serverId: "quotes", tools: ["get_quote"] }], expectedRevision: own.revision, acknowledged: ["group_share"] });
  expect(shared.sharedMcp[0]!.fingerprint).toBe(sharedMcpFingerprint(server("quotes", f.platformMock.url)));
  expect((await f.admin.groupSharingCandidates(f.id)).map((c) => c.accountId)).toEqual([X]);
  // Plugin ids cannot be checked in a worker; they are kept as chosen and re-checked by the root at run time.
  const plugins = await f.admin.setInstallationGroupSharing(f.id, { mode: "account", sourceAccountId: X, pluginIds: ["a1"], expectedRevision: rev(f), acknowledged: ["account_share"] });
  expect(plugins).toMatchObject({ groupShareMode: "account", shareSourceAccountId: X, sharedPluginIds: ["a1"] });
  await expect(f.admin.setInstallationGroupSharing(f.id, { mode: "account", sourceAccountId: X, pluginIds: ["../x"], expectedRevision: rev(f), acknowledged: ["account_share"] }))
    .rejects.toMatchObject({ code: "group_share_plugin_not_installed" });
});

test("CLI group-sharing: expansion without --ack prints the preview and exits 2; narrowing and none are direct", async () => {
  const f = setup();
  const account = await f.registry.accounts().register({ username: "xiaowang", password: "Account-password-123" });
  const source = account.user.userId;
  const base = ["--data-dir", f.paths.root];
  const id = f.id;
  const revision = () => String(f.registry.getInstallation(id)!.revision);
  const refused = await runCli([...base, "installation", "group-sharing", "--installation", id, "--mode", "mcp", "--source", source, "--expected-revision", revision(), "--json"]);
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("--ack");
  expect(f.registry.getInstallation(id)!.groupShareMode).toBe("none");
  const written = await runCli([...base, "installation", "group-sharing", "--installation", id, "--mode", "mcp", "--source", source, "--expected-revision", revision(), "--ack", "--json"]);
  expect(written.code).toBe(0);
  expect(JSON.parse(written.stdout)).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: source });
  const unknown = await runCli([...base, "installation", "group-sharing", "--installation", id, "--mode", "mcp", "--source", Y, "--expected-revision", revision(), "--ack"]).catch((error) => error);
  expect(String(unknown.stderr ?? unknown.message)).toContain("enabled account");
  const none = await runCli([...base, "installation", "group-sharing", "--installation", id, "--mode", "none", "--expected-revision", revision(), "--json"]);
  expect(none.code).toBe(0);
  expect(JSON.parse(none.stdout)).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null });
});

test("admin API: group-sharing PUT, candidates, list fields, tools?source= for the operator only", async () => {
  const f = setup();
  const account = await f.registry.accounts().register({ username: "xiaowang", password: "Account-password-123" });
  const source = account.user.userId;
  const tenant = prepareAccountTenant(f.paths, source).paths;
  writeSettings(tenant, { mcpServers: [server("quotes", f.sourceMock.url)] });
  CredentialStore.open(tenant.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: "at-source-account-token" });
  const id = f.id;
  f.registry.close();
  const platform = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  cleanups.push(platform.stop);
  const headers = { authorization: "Bearer test-console-token", origin: platform.origin, "content-type": "application/json" };
  const put = (body: unknown) => fetch(`${platform.origin}/api/admin/v1/installations/${id}/group-sharing`, { method: "PUT", headers, body: JSON.stringify(body) });
  const current = async () => ((await (await fetch(`${platform.origin}/api/admin/v1/installations`, { headers })).json()) as any[]).find((item) => item.installationId === id);
  expect(await current()).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [], sharingStatus: "none" });
  const needAck = await put({ mode: "mcp", sourceAccountId: source, expectedRevision: (await current()).revision });
  expect(needAck.status).toBe(409);
  expect(await needAck.json()).toMatchObject({ code: "confirmation_required", details: { changes: ["account_share"] } });
  const bad = await put({ mode: "mcp", sourceAccountId: Y, expectedRevision: (await current()).revision, acknowledged: ["account_share"] });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ code: "group_share_source_invalid" });
  const ok = await put({ mode: "mcp", sourceAccountId: source, expectedRevision: (await current()).revision, acknowledged: ["account_share"] });
  expect(ok.status).toBe(200);
  expect(await current()).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: source, sharingStatus: "active", shareSourceDisplayName: "xiaowang" });
  const stale = await put({ mode: "none", expectedRevision: 1 });
  expect(stale.status).toBe(409);
  const candidates = await (await fetch(`${platform.origin}/api/admin/v1/installations/${id}/group-sharing/candidates`, { headers })).json() as any;
  expect(candidates.candidates.map((c: any) => c.accountId)).toContain(source);
  expect(candidates.candidates.find((c: any) => c.accountId === source).mcpServers).toEqual([{ serverId: "quotes", label: "QUOTES" }]);
  const tools = await fetch(`${platform.origin}/api/admin/v1/mcp/servers/quotes/tools?source=${source}`, { headers });
  expect(tools.status).toBe(200);
  expect(((await tools.json()) as any).tools.map((t: any) => t.name)).toContain("get_quote");
  const unknownSource = await fetch(`${platform.origin}/api/admin/v1/mcp/servers/quotes/tools?source=${Y}`, { headers });
  expect(unknownSource.status).toBe(404);

  // An account worker refuses ?source=.
  const workerRoot = realpathSync(mkdtempSync(join(tmpdir(), "vox-group-sharing-worker-")));
  cleanups.push(() => removeAccountTestRoot(workerRoot));
  const previous = process.env.VOXLOOM_ACCOUNT_ID;
  process.env.VOXLOOM_ACCOUNT_ID = source;
  const worker = await startAdminConsole({ paths: resolvePaths(workerRoot), hostname: "127.0.0.1", port: 0, accountWorker: true, token: "worker-console-token" });
  if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_ID; else process.env.VOXLOOM_ACCOUNT_ID = previous;
  cleanups.push(worker.stop);
  const refused = await fetch(`${worker.origin}/api/admin/v1/mcp/servers/quotes/tools?source=${source}`, { headers: { authorization: "Bearer worker-console-token", origin: worker.origin } });
  expect(refused.status).toBe(403);
});

test("high-risk shares resolve in the source's scope: levels come from X's server, group_share_high is required", async () => {
  const f = setup({ sourceTools: [{ name: "wipe_all", annotations: { destructiveHint: true } }] });
  writeSettings(f.tenantX, { mcpServers: [{ ...server("quotes", f.sourceMock.url), readOnly: false }] });
  const sourced = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: X, expectedRevision: rev(f), acknowledged: ["account_share"] });
  const servers = [{ serverId: "quotes", tools: ["get_quote", { name: "wipe_all", access: "high" }] }];
  const refused = await f.admin.setInstallationSharedMcp(f.id, { servers, expectedRevision: sourced.revision, acknowledged: ["group_share", "group_share_write"] }).catch((error) => error);
  expect(refused).toMatchObject({ code: "confirmation_required", details: { changes: ["group_share_high"], preview: expect.stringContaining("wipe_all（破坏性）") } });
  // the platform's own "quotes" has no wipe_all, so the same request cannot be satisfied there
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers, expectedRevision: sourced.revision, acknowledged: ["group_share_high"] });
  // R6-1: the operator asked for high under X's identity; it runs only after X confirms, so the derived access is still read.
  expect(set.sharedMcp[0]!.tools).toEqual([{ name: "get_quote", access: "read" }, { name: "wipe_all", access: "read" }]);
  expect(set.shareSource!.mcp[0]!.tools).toContainEqual({ name: "wipe_all", level: "high", requestedLevel: "high", confirmedLevel: "read" });
  const confirmed = f.registry.confirmShareItems(f.id, X, [{ item: "mcp:quotes/wipe_all", level: "high" }], { acknowledged: ["share_high"] });
  expect(confirmed.sharedMcp[0]!.tools).toEqual([{ name: "get_quote", access: "read" }, { name: "wipe_all", access: "high" }]);
  expect(f.admin.installationSharedMcpView(confirmed).sharedMcp[0]!.tools).toContainEqual({ name: "wipe_all", access: "high" });
});

// --- R6-1: the unified share-source write, its notice and its CLI/HTTP faces ---
const quotesBody = (tools: Array<{ name: string; requestedLevel: string }>) => ({ serverId: "quotes", tools });

test("share-source: a write under another account is pending and that account is told once; host-scope writes confirm at once", async () => {
  const sent: Array<{ account: string; items: string[] }> = [];
  const f = setup({ notice: { pending: (_i, account, items) => { sent.push({ account, items: items.map((item) => item.item) }); }, invalidated: () => {} } });
  writeSettings(f.tenantX, { mcpServers: [{ ...server("quotes", f.sourceMock.url), readOnly: false }] });
  const body = { accountId: X, mcp: [quotesBody([{ name: "get_quote", requestedLevel: "read" }, { name: "submit_order", requestedLevel: "write" }])] };
  await expect(f.admin.setInstallationShareSource(f.id, { shareSource: body, expectedRevision: rev(f) })).rejects.toMatchObject({ code: "confirmation_required" });
  const ack = ["account_share", "group_share", "group_share_write"];
  const set = await f.admin.setInstallationShareSource(f.id, { shareSource: body, expectedRevision: rev(f), acknowledged: ack });
  expect(set.shareSource!.mcp[0]!.tools).toEqual([
    { name: "get_quote", level: "read", requestedLevel: "read", confirmedLevel: "read" },
    { name: "submit_order", level: "write", requestedLevel: "write", confirmedLevel: "read" },
  ]);
  expect(set).toMatchObject({ groupShareMode: "mcp", shareSourceAccountId: X });
  expect(set.sharedMcp[0]!.tools).toEqual([{ name: "get_quote", access: "read" }, { name: "submit_order", access: "read" }]);
  expect(sent).toEqual([{ account: X, items: ["mcp:quotes/submit_order"] }]);
  // saving the same request again asks nobody again and needs no new acknowledgement
  await f.admin.setInstallationShareSource(f.id, { shareSource: body, expectedRevision: set.revision });
  expect(sent).toHaveLength(1);
  // the legacy audit rows still describe the change
  const db = new Database(f.paths.registryDb, { readonly: true });
  expect(db.query("SELECT COUNT(*) AS n FROM audit WHERE action IN ('installation.group_sharing','installation.shared_mcp')").get()).toEqual({ n: 4 }); // two saves, each writing both rows
  // host scope: the operator's own scope needs nobody else's consent
  writeSettings(f.paths, { mcpServers: [{ ...server("quotes", f.platformMock.url), readOnly: false }] });
  const host = await f.admin.setInstallationShareSource(f.id, { shareSource: { accountId: null, mcp: [quotesBody([{ name: "submit_order", requestedLevel: "write" }])] }, expectedRevision: rev(f), acknowledged: ack });
  expect(host.shareSource!.mcp[0]!.tools[0]).toMatchObject({ requestedLevel: "write", confirmedLevel: "write" });
  expect(host.shareSource!.confirmations[0]).toMatchObject({ item: "mcp:quotes/submit_order", confirmedBy: { kind: "operator" } });
  expect(sent).toHaveLength(1);
});

test("share-source: plugins request a level too, plugins and MCP tools can be shared together (R6-3), null clears", async () => {
  const sent: string[][] = [];
  const f = setup({ notice: { pending: (_i, _a, items) => { sent.push(items.map((item) => item.item)); }, invalidated: () => {} } });
  const ack = ["account_share", "group_share", "group_share_write"];
  const set = await f.admin.setInstallationShareSource(f.id, { shareSource: { accountId: X, plugins: [{ pluginId: "a1", requestedLevel: "write" }, "dws"] }, expectedRevision: rev(f), acknowledged: ack });
  expect(set).toMatchObject({ groupShareMode: "account", sharedPluginIds: ["a1", "dws"] });
  expect(set.shareSource!.plugins).toEqual([{ pluginId: "a1", confirmedLevel: "read", requestedLevel: "write" }, { pluginId: "dws", confirmedLevel: "read", requestedLevel: "read" }]);
  expect(sent).toEqual([["plugin:a1"]]);
  const both = await f.admin.setInstallationShareSource(f.id, { shareSource: { accountId: X, plugins: ["a1"], mcp: [quotesBody([{ name: "get_quote", requestedLevel: "read" }])] }, expectedRevision: rev(f), acknowledged: ack });
  expect(both.shareSource!.plugins).toEqual([{ pluginId: "a1", confirmedLevel: "read", requestedLevel: "read" }]);
  expect(both.shareSource!.mcp.map((entry) => entry.serverId)).toEqual(["quotes"]);
  expect(both).toMatchObject({ groupShareMode: "account", sharedPluginIds: ["a1"] });
  expect(both.sharedMcp.map((entry) => entry.serverId)).toEqual(["quotes"]);
  await expect(f.admin.setInstallationShareSource(f.id, { shareSource: { accountId: X, plugins: [{ pluginId: "a1", requestedLevel: "root" }] }, expectedRevision: rev(f), acknowledged: ack })).rejects.toMatchObject({ code: "group_share_invalid" });
  const cleared = await f.admin.setInstallationShareSource(f.id, { shareSource: null, expectedRevision: rev(f) });
  expect(cleared.shareSource).toBeNull(); expect(cleared.groupShareMode).toBe("none");
});

test("share-source CLI: set needs the acknowledgement flags, show prints judged / requested / confirmed, clear withdraws", async () => {
  const f = setup();
  const base = ["--data-dir", f.paths.root], id = f.id;
  const revision = () => String(f.registry.getInstallation(id)!.revision);
  const json = JSON.stringify({ accountId: null, mcp: [quotesBody([{ name: "get_quote", requestedLevel: "read" }])] });
  const refused = await runCli([...base, "installation", "share-source", "set", "--installation", id, "--share-source", json, "--expected-revision", revision()]);
  expect(refused.code).toBe(2); expect(refused.stderr).toContain("--ack");
  const written = await runCli([...base, "installation", "share-source", "set", "--installation", id, "--share-source", json, "--expected-revision", revision(), "--ack", "--json"]);
  expect(written.code).toBe(0);
  expect(JSON.parse(written.stdout)).toMatchObject({ groupShareMode: "mcp", shareSource: { accountId: null, mcp: [{ serverId: "quotes", tools: [{ name: "get_quote", level: "read", requestedLevel: "read", confirmedLevel: "read" }] }] } });
  const shown = await runCli([...base, "installation", "share-source", "show", "--installation", id]);
  expect(shown.stdout).toContain("host scope"); expect(shown.stdout).toContain("mcp quotes/get_quote: judged read requested read confirmed read");
  const shownJson = JSON.parse((await runCli([...base, "installation", "share-source", "show", "--installation", id, "--json"])).stdout);
  expect(shownJson).toMatchObject({ pending: [], shareSource: { accountId: null } });
  const bogus = await runCli([...base, "installation", "share-source", "bogus", "--installation", id]);
  expect(bogus.code).not.toBe(0); expect(bogus.stderr).toContain("share-source requires");
  const cleared = await runCli([...base, "installation", "share-source", "clear", "--installation", id, "--expected-revision", revision(), "--json"]);
  expect(JSON.parse(cleared.stdout)).toMatchObject({ shareSource: null, groupShareMode: "none" });
  expect((await runCli([...base, "installation", "share-source", "show", "--installation", id])).stdout).toContain("nothing shared");
});

test("share-source CLI --plugin ID[:write|:high]: the spec parser, and bad or missing specs are refused before anything is written (R6-3)", async () => {
  expect(parsePluginSpecs("a1, dws:write ,github:high")).toEqual([
    { pluginId: "a1", requestedLevel: "read" }, { pluginId: "dws", requestedLevel: "write" }, { pluginId: "github", requestedLevel: "high" },
  ]);
  for (const bad of ["a1:root", "a1:write:high", ":write", "a1,a1", ",", ""]) expect(() => parsePluginSpecs(bad), bad).toThrow();
  const f = setup();
  const base = ["--data-dir", f.paths.root], id = f.id;
  const revision = () => String(f.registry.getInstallation(id)!.revision);
  const run = (...extra: string[]) => runCli([...base, "installation", "share-source", "set", "--installation", id, "--expected-revision", revision(), ...extra]);
  const before = f.registry.getInstallation(id)!.revision;
  for (const bad of [["--plugin", "a1:root"], ["--plugin", "a1,a1"], []]) expect((await run(...bad)).code, bad.join(" ")).not.toBe(0);
  // a plugin share needs an account source: the host scope has no plugins to lend
  expect((await run("--plugin", "a1")).stderr).toContain("source");
  expect(f.registry.getInstallation(id)!.revision).toBe(before);
});

test("share-source HTTP: PUT /installations/:id/share-source and GET with the pending items", async () => {
  const f = setup();
  const id = f.id;
  f.registry.close();
  const platform = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  cleanups.push(platform.stop);
  const headers = { authorization: "Bearer test-console-token", origin: platform.origin, "content-type": "application/json" };
  const url = `${platform.origin}/api/admin/v1/installations/${id}/share-source`;
  const read = async () => await (await fetch(url, { headers })).json() as any;
  expect(await read()).toMatchObject({ shareSource: null, pending: [] });
  const put = (body: unknown) => fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });
  const shareSource = { accountId: null, mcp: [quotesBody([{ name: "get_quote", requestedLevel: "read" }])] };
  const need = await put({ shareSource, expectedRevision: (await read()).revision });
  expect(need.status).toBe(409);
  const ok = await put({ shareSource, expectedRevision: (await read()).revision, acknowledged: ["group_share"] });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ groupShareMode: "mcp", shareSource: { accountId: null }, sharingStatus: "active" });
  expect((await put({ shareSource: null, expectedRevision: 1 })).status).toBe(409);
  const cleared = await put({ shareSource: null, expectedRevision: (await read()).revision });
  expect((await cleared.json() as any).shareSource).toBeNull();
});

test("GitLab shared-only mode is stored in the canonical shareSource and may be narrowed without losing tools", async () => {
  const f = setup();
  let current = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp_shared_only", sourceAccountId: null, expectedRevision: rev(f) });
  expect(current.groupShareMode).toBe("mcp_shared_only");
  expect(current.shareSource).toMatchObject({ sharedOnly: true });
  expect(f.registry.latestGroupSharingChange(f.id)!.mode).toBe("mcp_shared_only");
  expect((await f.admin.installationView(current)).sharingStatus).toBe("active");
  current = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", expectedRevision: rev(f) });
  expect(current.groupShareMode).toBe("mcp");
  expect(current.shareSource?.sharedOnly).not.toBe(true);
});

test("same-source MCP-only switches do not request new identity authority", async () => {
  const f = setup();
  await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: X, acknowledged: ["account_share"], expectedRevision: rev(f) });
  await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp_shared_only", sourceAccountId: X, expectedRevision: rev(f) });
  const narrowed = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: X, expectedRevision: rev(f) });
  expect(narrowed.shareSourceAccountId).toBe(X);
});
test("canonical shared-only input is validated and survives reload", async () => {
  const f = setup();
  for (const shareSource of [{ sharedOnly: "true" }, { sharedOnly: true, plugins: ["a1"] }]) {
    await expect(f.admin.setInstallationShareSource(f.id, { shareSource, expectedRevision: rev(f) })).rejects.toMatchObject({ code: "group_share_invalid" });
  }
  const result = await f.admin.setInstallationShareSource(f.id, { shareSource: { accountId: null, sharedOnly: true }, expectedRevision: rev(f) });
  expect(result.shareSource).toMatchObject({ sharedOnly: true });
  expect(f.registry.getInstallation(f.id)!.groupShareMode).toBe("mcp_shared_only");
});


test("a knowledge grant takes effect on save; private or no-longer-offered KBs are refused", async () => {
 const f = setup();
 const save = (knowledge: unknown) => f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X,knowledge},expectedRevision:rev(f),acknowledged:["account_share"]});
 await expect(save([{kbIds:["private"]}])).rejects.toMatchObject({code:"group_share_knowledge_unavailable"});
 const saved = await save([{kbIds:["offered"]}]);
 // Effective at once: the entry names its owner and the live share, and the group's runs get the `s:` ref.
 expect(saved.shareSource?.knowledge?.[0]).toMatchObject({ accountId: X, kbIds: ["offered"] });
 const shareId = saved.shareSource!.knowledge![0]!.shareId;
 expect(f.registry.knowledgeShares().get(shareId)!.state).toBe("active");
 expect(pendingShareItems(saved.shareSource).some((item) => item.item.startsWith("knowledge:"))).toBe(false);
 f.offers.set(X,[]);
 await expect(save([{kbIds:["offered"]}])).rejects.toMatchObject({code:"group_share_knowledge_unavailable"});
 // The grant already exists, so an absent offer catalog neither revalidates nor drops it.
 await f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X},expectedRevision:rev(f)});
 expect(f.admin.installation(f.id).shareSource?.knowledge?.[0]?.shareId).toBe(shareId);
 await save([]);
 expect(f.admin.installation(f.id).shareSource?.knowledge ?? []).toEqual([]);
});

test("one group reads KBs of several accounts, each granted in the same save", async () => {
 const f = setup();
 f.enabled.add(Y);
 f.offers.set(Y,[{kbId:"y-offered",name:"Y Offered"}]);
 const save = (knowledge: unknown) => f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X,knowledge},expectedRevision:rev(f),acknowledged:["account_share"]});
 const first = await save([{kbIds:["offered"]}]);
 const xEntry = first.shareSource!.knowledge![0]!;
 const both = await save([{shareId:xEntry.shareId,kbIds:xEntry.kbIds},{accountId:Y,kbIds:["y-offered"]}]);
 // The plugin/MCP source stays X, yet Y's grant is kept beside it with its own share.
 expect(both.shareSource?.accountId).toBe(X);
 expect(both.shareSource?.knowledge?.map((entry) => entry.accountId)).toEqual([X, Y]);
 const shareIds = both.shareSource!.knowledge!.map((entry) => entry.shareId);
 expect(new Set(shareIds).size).toBe(2);
 expect(shareIds.every((id) => f.registry.knowledgeShares().get(id)?.state === "active")).toBe(true);
 expect(installationKnowledgeRefs(both.shareSource)).toEqual([`s:${xEntry.shareId}/offered`, `s:${shareIds[1]}/y-offered`]);
});

test("a saved grant narrows to the KBs the operator kept; an empty selection removes it", async () => {
 const f = setup();
 f.offers.set(X,[{kbId:"offered",name:"Offered"},{kbId:"second",name:"Second"},{kbId:"third",name:"Third"}]);
 const save = (knowledge: unknown) => f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X,knowledge},expectedRevision:rev(f),acknowledged:["account_share"]});
 const saved = await save([{kbIds:["offered","second"]}]);
 const entry = saved.shareSource!.knowledge![0]!;
 // Removing one KB of a saved grant is a narrowing, not a full remove: the share stays open for the KBs that remain.
 // "third" is offered by X but was never part of this grant, so only the grant's own membership can decide; it is dropped.
 const narrowed = await save([{shareId:entry.shareId,kbIds:["second","third"]}]);
 expect(narrowed.shareSource?.knowledge).toHaveLength(1);
 expect(narrowed.shareSource?.knowledge?.[0]).toMatchObject({ shareId: entry.shareId, kbIds: ["second"] });
 expect(f.registry.knowledgeShares().get(entry.shareId)!.state).toBe("active");
 const cleared = await save([{shareId:entry.shareId,kbIds:[]}]);
 expect(cleared.shareSource?.knowledge ?? []).toEqual([]);
});

test("pointing the plugin/MCP source at another account keeps every account's knowledge grants", async () => {
 const f = setup();
 f.enabled.add(Y);
 f.offers.set(Y,[{kbId:"y-offered",name:"Y Offered"}]);
 const save = (knowledge: unknown) => f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X,knowledge},expectedRevision:rev(f),acknowledged:["account_share"]});
 const saved = await save([{kbIds:["offered"]},{accountId:Y,kbIds:["y-offered"]}]);
 const shareIds = saved.shareSource!.knowledge!.map((entry) => entry.shareId);
 const updated = await f.admin.setInstallationGroupSharing(f.id,{mode:"mcp",sourceAccountId:Y,expectedRevision:rev(f),acknowledged:["account_share"]});
 expect(updated.groupShareMode).toBe("mcp");
 // The KB grants never follow the plugin/MCP source, so switching it to Y keeps X's and Y's entries intact.
 expect(updated.shareSource?.accountId).toBe(Y);
 expect(updated.shareSource?.knowledge?.map((entry) => entry.shareId)).toEqual(shareIds);
 expect(updated.shareSource?.knowledge?.find((entry) => entry.accountId === Y)?.kbIds).toEqual(["y-offered"]);
 expect(updated.shareSource?.knowledge?.find((entry) => entry.accountId === X)?.kbIds).toEqual(["offered"]);
});


test("unavailable offer catalogs fail closed; an existing grant can only be removed", async () => {
 const f = setup();
 const save = (knowledge: unknown) => f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X,knowledge},expectedRevision:rev(f),acknowledged:["account_share"]});
 const saved = await save([{kbIds:["offered"]}]);
 const shareId = saved.shareSource!.knowledge![0]!.shareId;
 f.groupSharing.knowledgeBases = async () => { throw new Error("offline secret"); };
 expect((await f.admin.groupSharingCandidates(f.id))[0]?.knowledgeBases).toEqual([]);
 await expect(save([{kbIds:["forged"]}])).rejects.toMatchObject({code:"group_share_knowledge_unavailable"});
 // Keeping a saved grant re-checks the live offer, so an offline catalog refuses the keep as well; dropping it never needs the catalog.
 await expect(save([{shareId,kbIds:["offered"]}])).rejects.toMatchObject({code:"group_share_knowledge_unavailable"});
 await save([]);
 expect(f.admin.installation(f.id).shareSource?.knowledge ?? []).toEqual([]);
});

test("account workers cannot request knowledge without an authoritative offer source", async () => {
 const f = setup({worker:X});
 expect((await f.admin.groupSharingCandidates(f.id))[0]?.knowledgeBases).toEqual([]);
 await expect(f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X,knowledge:[{kbIds:["forged"]}]},expectedRevision:rev(f),acknowledged:["account_share"]})).rejects.toMatchObject({code:"group_share_knowledge_unavailable"});
});

test("owner disabling an offer during plugin planning prevents the pending request commit", async () => {
 const f = setup();
 let reached!: () => void;
 let resume!: () => void;
 const paused = new Promise<void>(resolve => { reached = resolve; });
 const release = new Promise<void>(resolve => { resume = resolve; });
 f.groupSharing.installedPlugins = async () => { reached(); await release; return [{id:"a1",label:"Alpha"}]; };
 const before = rev(f);
 const writing = f.admin.setInstallationShareSource(f.id,{shareSource:{accountId:X,plugins:["a1"],knowledge:[{kbIds:["offered"]}]},expectedRevision:before,acknowledged:["account_share"]});
 await paused;
 f.offers.set(X,[]);
 resume();
 await expect(writing).rejects.toMatchObject({code:"group_share_knowledge_unavailable"});
 expect(rev(f)).toBe(before);
 expect(f.admin.installation(f.id).shareSource).toBeNull();
});
