import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { AdminService, type SharedMcpToolsSource } from "../src/admin/admin-service.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import {
  isShareExpansion,
  normalizeSharedMcp,
  sharedMcpFingerprint,
  sharedMcpPreviewText,
  SharedMcpError,
} from "../src/mcp/shared-mcp.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const server = (serverId: string, url: string, extra: Record<string, unknown> = {}) => ({
  serverId, label: serverId.toUpperCase(), url, transport: "streamable-http" as const, auth: { kind: "bearer" as const },
  readOnly: true, timeoutMs: 5000, createdAt: new Date().toISOString(), ...extra,
});

function setup(options: { tools?: "real" | SharedMcpToolsSource } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-shared-mcp-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const mock = startMockMcpServer();
  cleanups.push(() => mock.stop());
  writeSettings(paths, { mcpServers: [server("quotes", mock.url)] });
  const credentials = CredentialStore.open(paths.credentialsFile);
  credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: mock.accessToken });
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const host = createMcpMountHost({ paths, credentials, audit: () => {} });
  cleanups.push(async () => { await host.close(); workspaces.close(); registry.close(); });
  const sharedMcpTools: SharedMcpToolsSource = options.tools === undefined || options.tools === "real"
    ? { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, list: (o) => host.list(o), tools: (o, s) => host.tools(o, s) }
    : options.tools;
  const admin = new AdminService({ registry, workspaces, paths, credentials, sharedMcpTools });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const channel = admin.setChannelDefaultAgent({ connectionId: "c1", expectedRevision: registry.getConnection("c1")!.revision, defaultAgentId: agent.agentId });
  admin.setChannelEnabled("c1", true, channel.revision);
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  return { root, paths, mock, credentials, registry, admin, agent, installation, id: installation.installationId };
}

const quotes = [{ serverId: "quotes", tools: ["get_quote"] }];

test("schema 65 migrates a v64 database with shared_mcp_json defaulting to an empty list", () => {
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(65);
  const f = setup();
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  db.exec("ALTER TABLE installations DROP COLUMN shared_mcp_json");
  db.exec("UPDATE schema_meta SET version=64");
  db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getInstallation(f.id)).toMatchObject({ sharedMcp: [], revision: f.installation.revision });
    const raw = new Database(file, { readonly: true });
    expect(raw.query("SELECT shared_mcp_json FROM installations").all()).toEqual([{ shared_mcp_json: "[]" }]);
    raw.close();
  } finally { upgraded.close(); }
});

test("invalid persisted JSON reads as no shares", () => {
  const f = setup();
  const db = new Database(f.paths.registryDb);
  db.query("UPDATE installations SET shared_mcp_json='{nope'").run();
  db.close();
  expect(f.registry.getInstallation(f.id)!.sharedMcp).toEqual([]);
});

test("registry setInstallationSharedMcp is a revision CAS; rebind and unbind clear, pause and resume keep", () => {
  const f = setup();
  const entry = { serverId: "quotes", tools: ["get_quote"], fingerprint: "f", confirmedAt: 5 };
  const set = f.registry.setInstallationSharedMcp(f.id, [entry], f.installation.revision);
  expect(set.sharedMcp).toEqual([entry]);
  expect(() => f.registry.setInstallationSharedMcp(f.id, [], f.installation.revision)).toThrow("revision conflict");
  const paused = f.registry.pauseInstallation(f.id, set.revision);
  expect(paused.sharedMcp).toEqual([entry]);
  const resumed = f.registry.resumeInstallation(f.id, paused.revision);
  expect(resumed.sharedMcp).toEqual([entry]);
  const rebound = f.registry.rebindInstallation(f.id, f.agent.agentId, resumed.revision);
  expect(rebound.sharedMcp).toEqual([]);
  const again = f.registry.setInstallationSharedMcp(f.id, [entry], rebound.revision);
  expect(f.registry.unbindInstallation(f.id, again.revision).sharedMcp).toEqual([]);
});

test("pure helpers: normalize, expansion, fingerprint, preview", () => {
  expect(normalizeSharedMcp([{ serverId: "a", tools: ["z", "b", "z"] }])).toEqual([{ serverId: "a", tools: ["b", "z"] }]);
  const code = (input: unknown) => { try { normalizeSharedMcp(input); } catch (error) { return (error as SharedMcpError).code; } return "ok"; };
  expect(code({})).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: [] }])).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: ["bad name"] }])).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: ["x"] }, { serverId: "a", tools: ["y"] }])).toBe("shared_mcp_invalid");
  expect(code(Array.from({ length: 9 }, (_, i) => ({ serverId: `s${i}`, tools: ["x"] })))).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: Array.from({ length: 65 }, (_, i) => `t${i}`) }])).toBe("shared_mcp_invalid");
  const prev = [{ serverId: "a", tools: ["x", "y"] }];
  expect(isShareExpansion(prev, [{ serverId: "a", tools: ["x"] }])).toBe(false);
  expect(isShareExpansion(prev, [])).toBe(false);
  expect(isShareExpansion(prev, [{ serverId: "a", tools: ["x", "z"] }])).toBe(true);
  expect(isShareExpansion(prev, [{ serverId: "b", tools: ["x"] }])).toBe(true);
  const config = { serverId: "a", url: "https://x/mcp", auth: { kind: "none" as const } };
  expect(sharedMcpFingerprint(config)).toMatch(/^[0-9a-f]{16}$/u);
  expect(sharedMcpFingerprint({ ...config, url: "https://y/mcp" })).not.toBe(sharedMcpFingerprint(config));
  expect(sharedMcpPreviewText([{ serverId: "a", label: "报价", tools: ["get_quote"] }])).toContain("「报价」");
});

test("expansion needs group_share; shrinking and clearing do not", async () => {
  const f = setup();
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision })).rejects.toMatchObject({
    code: "confirmation_required", status: 409, details: { preview: expect.stringContaining("QUOTES") },
  });
  expect(f.admin.installation(f.id).sharedMcp).toEqual([]);
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision, acknowledged: ["group_share"] });
  expect(set.sharedMcp).toEqual([{ serverId: "quotes", tools: ["get_quote"], fingerprint: sharedMcpFingerprint(server("quotes", f.mock.url)), confirmedAt: expect.any(Number) }]);
  // same list again: unchanged, no ack needed, confirmedAt kept
  const same = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: set.revision });
  expect(same.sharedMcp[0]!.confirmedAt).toBe(set.sharedMcp[0]!.confirmedAt);
  const cleared = await f.admin.setInstallationSharedMcp(f.id, { servers: [], expectedRevision: same.revision });
  expect(cleared.sharedMcp).toEqual([]);
  // stale revision
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: [], expectedRevision: f.installation.revision })).rejects.toMatchObject({ currentRevision: cleared.revision });
});

test("each validation failure has its own code", async () => {
  const f = setup();
  const attempt = (servers: unknown, id = f.id) => f.admin.setInstallationSharedMcp(id, { servers, expectedRevision: f.admin.installation(id).revision, acknowledged: ["group_share"] });
  await expect(attempt([{ serverId: "nope", tools: ["x"] }])).rejects.toMatchObject({ code: "shared_mcp_server_unknown", status: 400 });
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url), server("kb", "https://kb.example.internal/mcp/", { profile: "knowloom" })] });
  await expect(attempt([{ serverId: "kb", tools: ["x"] }])).rejects.toMatchObject({ code: "shared_mcp_server_unknown" });
  await expect(attempt([{ serverId: "quotes", tools: ["submit_order"] }])).rejects.toMatchObject({ code: "shared_mcp_tool_not_read_only" });
  await expect(attempt([{ serverId: "quotes", tools: ["ghost"] }])).rejects.toMatchObject({ code: "shared_mcp_tool_unknown" });
  await expect(attempt([{ serverId: "quotes", tools: ["bad name"] }])).rejects.toMatchObject({ code: "shared_mcp_invalid" });
  f.credentials.deleteMcpCredential("quotes");
  await expect(attempt(quotes)).rejects.toMatchObject({ code: "shared_mcp_not_authenticated" });
  // direct conversation
  f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "d1", conversationKind: "direct", displayName: "d1", seenAt: 2 });
  const direct = f.registry.bindGroup("c1", "d1", f.agent.agentId, null);
  await expect(attempt(quotes, direct.installationId)).rejects.toMatchObject({ code: "shared_mcp_direct_conversation" });
  expect(f.admin.installation(f.id).sharedMcp).toEqual([]);
});

test("an unreachable upstream is reported as shared_mcp_upstream_unavailable", async () => {
  const f = setup({ tools: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, list: () => [], tools: async () => ({ ok: false, reason: "unreachable" }) } });
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision, acknowledged: ["group_share"] }))
    .rejects.toMatchObject({ code: "shared_mcp_upstream_unavailable" });
});

test("entry status follows the live configuration: URL change needs reconfirm, rotation stays active, removal is unavailable", async () => {
  const f = setup();
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision, acknowledged: ["group_share"] });
  const status = () => f.admin.installationSharedMcpView(f.admin.installation(f.id)).sharedMcp[0]!.status;
  expect(status()).toBe("active");
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: "rotated-token" });
  expect(status()).toBe("active");
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.origin + "/other-mcp")] });
  expect(status()).toBe("needs_reconfirm");
  f.credentials.deleteMcpCredential("quotes");
  expect(status()).toBe("unavailable");
  writeSettings(f.paths, { mcpServers: [] });
  expect(status()).toBe("unavailable");
  expect(set.sharedMcp).toHaveLength(1);
});

test("re-saving an entry whose upstream changed needs group_share again", async () => {
  const f = setup();
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision, acknowledged: ["group_share"] });
  const moved = startMockMcpServer();
  cleanups.push(() => moved.stop());
  writeSettings(f.paths, { mcpServers: [server("quotes", moved.url)] });
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: moved.accessToken });
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: set.revision }))
    .rejects.toMatchObject({ code: "confirmation_required" });
  const again = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: set.revision, acknowledged: ["group_share"] });
  expect(again.sharedMcp[0]!.fingerprint).toBe(sharedMcpFingerprint(server("quotes", moved.url)));
  expect(f.admin.installationSharedMcpView(again).sharedMcp[0]!.status).toBe("active");
});

test("CLI: shared-mcp without --ack prints the preview and exits 2; with --ack writes; --clear needs no ack", async () => {
  const f = setup();
  f.registry.close();
  const base = ["--data-dir", f.root];
  const servers = JSON.stringify(quotes);
  const refused = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--servers", servers, "--expected-revision", String(f.installation.revision), "--json"]);
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("QUOTES");
  expect(refused.stderr).toContain("--ack");
  const written = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--servers", servers, "--expected-revision", String(f.installation.revision), "--ack", "--json"]);
  expect(written.code).toBe(0);
  const parsed = JSON.parse(written.stdout) as { sharedMcp: Array<{ serverId: string; tools: string[] }>; revision: number };
  expect(parsed.sharedMcp).toMatchObject([{ serverId: "quotes", tools: ["get_quote"] }]);
  const cleared = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--clear", "--expected-revision", String(parsed.revision), "--json"]);
  expect(cleared.code).toBe(0);
  expect(JSON.parse(cleared.stdout).sharedMcp).toEqual([]);
  const both = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--expected-revision", "1"]);
  expect(both.code).toBe(2);
});
