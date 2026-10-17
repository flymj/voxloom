import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { AdminService, type SharedMcpToolsSource } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import {
  isShareExpansion,
  mcpSharingBindings,
  normalizeSharedMcp,
  sharedMcpFingerprint,
  sharedMcpPreviewText,
  SharedMcpError,
} from "../src/mcp/shared-mcp.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const server = (serverId: string, url: string, extra: Record<string, unknown> = {}) => ({
  serverId, label: serverId.toUpperCase(), url, transport: "streamable-http" as const, auth: { kind: "bearer" as const },
  readOnly: true, timeoutMs: 5000, createdAt: new Date().toISOString(), ...extra,
});

function setup(options: { tools?: "real" | SharedMcpToolsSource; extraTools?: Parameters<typeof startMockMcpServer>[0] extends infer O ? (O extends { extraTools?: infer T } ? T : never) : never } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-shared-mcp-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const mock = startMockMcpServer(options.extraTools === undefined ? {} : { extraTools: options.extraTools });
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
const readGet = { name: "get_quote", access: "read" as const };
const writeSubmit = { name: "submit_order", access: "write" as const };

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
  const entry = { serverId: "quotes", tools: [readGet], fingerprint: "f", confirmedAt: 5 };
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
  const r = (name: string) => ({ name, access: "read" as const });
  expect(normalizeSharedMcp([{ serverId: "a", tools: ["z", "b", "z"] }])).toEqual([{ serverId: "a", tools: [r("b"), r("z")] }]);
  expect(normalizeSharedMcp([{ serverId: "a", tools: ["z", { name: "b", access: "write" }, { name: "z", access: "read" }] }]))
    .toEqual([{ serverId: "a", tools: [{ name: "b", access: "write" }, r("z")] }]);
  const code = (input: unknown) => { try { normalizeSharedMcp(input); } catch (error) { return (error as SharedMcpError).code; } return "ok"; };
  expect(code({})).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: [] }])).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: ["bad name"] }])).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: ["x"] }, { serverId: "a", tools: ["y"] }])).toBe("shared_mcp_invalid");
  expect(code(Array.from({ length: 9 }, (_, i) => ({ serverId: `s${i}`, tools: ["x"] })))).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: Array.from({ length: 65 }, (_, i) => `t${i}`) }])).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: [{ name: "x", access: "read" }, { name: "x", access: "write" }] }])).toBe("shared_mcp_invalid");
  expect(code([{ serverId: "a", tools: [{ name: "x", access: "admin" }] }])).toBe("shared_mcp_invalid");
  const prev = [{ serverId: "a", tools: [r("x"), r("y")] }];
  expect(isShareExpansion(prev, [{ serverId: "a", tools: [r("x")] }])).toBe(false);
  expect(isShareExpansion(prev, [])).toBe(false);
  expect(isShareExpansion(prev, [{ serverId: "a", tools: [r("x"), r("z")] }])).toBe(true);
  expect(isShareExpansion(prev, [{ serverId: "b", tools: [r("x")] }])).toBe(true);
  // read -> write is an expansion; write -> read is a shrink
  expect(isShareExpansion(prev, [{ serverId: "a", tools: [r("x"), { name: "y", access: "write" }] }])).toBe(true);
  expect(isShareExpansion([{ serverId: "a", tools: [{ name: "y", access: "write" }] }], [{ serverId: "a", tools: [r("y")] }])).toBe(false);
  const config = { serverId: "a", url: "https://x/mcp", auth: { kind: "none" as const } };
  expect(sharedMcpFingerprint(config)).toMatch(/^[0-9a-f]{16}$/u);
  expect(sharedMcpFingerprint({ ...config, url: "https://y/mcp" })).not.toBe(sharedMcpFingerprint(config));
  expect(sharedMcpPreviewText([{ serverId: "a", label: "报价", tools: [r("get_quote")] }])).toContain("「报价」");
  const mixed = sharedMcpPreviewText([{ serverId: "a", label: "报价", tools: [r("get_quote"), { name: "submit_order", access: "write" }] }]);
  expect(mixed).toContain("get_quote");
  expect(mixed).toContain("群内任何成员都可以发起这些写操作，每次需发起人在群里确认，使用你的凭据执行");
});

test("expansion needs group_share; shrinking and clearing do not", async () => {
  const f = setup();
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision })).rejects.toMatchObject({
    code: "confirmation_required", status: 409, details: { preview: expect.stringContaining("QUOTES") },
  });
  expect(f.admin.installation(f.id).sharedMcp).toEqual([]);
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision, acknowledged: ["group_share"] });
  expect(set.sharedMcp).toEqual([{ serverId: "quotes", tools: [readGet], fingerprint: sharedMcpFingerprint(server("quotes", f.mock.url)), confirmedAt: expect.any(Number) }]);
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

test("two-level confirmation: write tools need group_share_write; reads alone only group_share", async () => {
  const f = setup();
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { readOnly: false })] });
  const withWrite = [{ serverId: "quotes", tools: ["get_quote", { name: "submit_order", access: "write" }] }];
  const revision = () => f.admin.installation(f.id).revision;
  // read only: group_share is enough
  const first = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: revision(), acknowledged: ["group_share"] });
  // adding a write tool: group_share alone is refused with the write key and a preview listing the write tool
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: withWrite, expectedRevision: first.revision, acknowledged: ["group_share"] }))
    .rejects.toMatchObject({ code: "confirmation_required", status: 409, details: { changes: ["group_share_write"], preview: expect.stringContaining("submit_order") } });
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: withWrite, expectedRevision: first.revision }))
    .rejects.toMatchObject({ details: { changes: ["group_share_write"] } });
  expect(f.admin.installation(f.id).sharedMcp[0]!.tools).toEqual([readGet]);
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers: withWrite, expectedRevision: first.revision, acknowledged: ["group_share_write"] });
  expect(set.sharedMcp[0]!.tools).toEqual([readGet, writeSubmit]);
  // unchanged re-save needs nothing; dropping the write tool is a shrink
  const same = await f.admin.setInstallationSharedMcp(f.id, { servers: withWrite, expectedRevision: set.revision });
  expect(same.sharedMcp[0]!.confirmedAt).toBe(set.sharedMcp[0]!.confirmedAt);
  const shrunk = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: same.revision });
  expect(shrunk.sharedMcp[0]!.tools).toEqual([readGet]);
  // read -> write upgrade of an existing tool needs the write key again
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: [{ serverId: "quotes", tools: [{ name: "submit_order", access: "write" }, "get_quote"] }], expectedRevision: shrunk.revision }))
    .rejects.toMatchObject({ details: { changes: ["group_share_write"] } });
});

test("write validation: shared_mcp_server_read_only and shared_mcp_tool_not_write", async () => {
  const f = setup();
  const attempt = (servers: unknown) => f.admin.setInstallationSharedMcp(f.id, { servers, expectedRevision: f.admin.installation(f.id).revision, acknowledged: ["group_share", "group_share_write"] });
  // the default fixture server is read-only
  await expect(attempt([{ serverId: "quotes", tools: [writeSubmit] }])).rejects.toMatchObject({ code: "shared_mcp_server_read_only", status: 400 });
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { readOnly: false })] });
  await expect(attempt([{ serverId: "quotes", tools: [{ name: "get_quote", access: "write" }] }])).rejects.toMatchObject({ code: "shared_mcp_tool_not_write" });
  // a write-tier tool still cannot be shared as a read, even on a writable server
  await expect(attempt([{ serverId: "quotes", tools: ["submit_order"] }])).rejects.toMatchObject({ code: "shared_mcp_tool_not_read_only" });
  const ok = await attempt([{ serverId: "quotes", tools: [readGet, writeSubmit] }]);
  expect(ok.sharedMcp[0]!.tools).toEqual([readGet, writeSubmit]);
});

test("legacy string tool entries parse as read", () => {
  const f = setup();
  const db = new Database(f.paths.registryDb);
  // A row written only through the legacy columns (older binary) still reads: share_source_json is NULL, mode follows group_share_mode.
  db.query("UPDATE installations SET share_source_json=NULL, group_share_mode='mcp', shared_mcp_json=?").run(JSON.stringify([{ serverId: "quotes", tools: ["get_quote", { name: "submit_order", access: "write" }], fingerprint: "f", confirmedAt: 1 }]));
  db.close();
  expect(f.registry.getInstallation(f.id)!.sharedMcp[0]!.tools).toEqual([readGet, writeSubmit]);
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
  const parsed = JSON.parse(written.stdout) as { sharedMcp: Array<{ serverId: string; tools: Array<{ name: string; access: string }> }>; revision: number };
  expect(parsed.sharedMcp).toMatchObject([{ serverId: "quotes", tools: [readGet] }]);
  const withWrite = JSON.stringify([{ serverId: "quotes", tools: ["get_quote", { name: "submit_order", access: "write" }] }]);
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { readOnly: false })] });
  const needsWrite = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--servers", withWrite, "--expected-revision", String(parsed.revision), "--ack", "--json"]);
  expect(needsWrite.code).toBe(2);
  expect(needsWrite.stderr).toContain("--ack-write");
  const wrote = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--servers", withWrite, "--expected-revision", String(parsed.revision), "--ack-write", "--json"]);
  expect(wrote.code).toBe(0);
  expect(JSON.parse(wrote.stdout).sharedMcp[0].tools).toEqual([readGet, writeSubmit]);
  parsed.revision = JSON.parse(wrote.stdout).revision;
  const cleared = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--clear", "--expected-revision", String(parsed.revision), "--json"]);
  expect(cleared.code).toBe(0);
  expect(JSON.parse(cleared.stdout).sharedMcp).toEqual([]);
  const both = await runCli([...base, "installation", "shared-mcp", "--installation", f.id, "--expected-revision", "1"]);
  expect(both.code).toBe(2);
});

test("schema 66 adds the audit entity/action index; v65 databases migrate", () => {
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(66);
  const f = setup();
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  db.exec("DROP INDEX idx_audit_entity_action");
  db.exec("UPDATE schema_meta SET version=65");
  db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    const raw = new Database(file, { readonly: true });
    expect(raw.query("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_audit_entity_action'").all()).toHaveLength(1);
    raw.close();
  } finally { upgraded.close(); }
});

test("registry shared write audit: record, count by outcome and time, list newest first", () => {
  const f = setup();
  const detail = { senderId: "s1", serverId: "quotes", tool: "submit_order", inboxId: "i1" };
  f.registry.recordSharedMcpWrite(f.id, { ...detail, outcome: "approved" });
  f.registry.recordSharedMcpWrite(f.id, { ...detail, outcome: "approved" });
  f.registry.recordSharedMcpWrite(f.id, { ...detail, outcome: "rejected" });
  f.registry.recordSharedMcpWrite("other", { ...detail, outcome: "approved" });
  expect(f.registry.countSharedMcpWrites(f.id, { outcome: "approved", since: 0 })).toBe(2);
  expect(f.registry.countSharedMcpWrites(f.id, { outcome: "approved", since: Date.now() + 1000 })).toBe(0);
  expect(f.registry.countSharedMcpWrites(f.id, { outcome: "expired", since: 0 })).toBe(0);
  const listed = f.registry.listSharedMcpWrites(f.id, 2);
  expect(listed.map((row) => row.outcome)).toEqual(["rejected", "approved"]);
  expect(listed[0]).toMatchObject({ ...detail, outcome: "rejected" });
});

test("audit API and CLI show the latest 20 shared write records", async () => {
  const f = setup();
  for (let i = 0; i < 25; i++) f.registry.recordSharedMcpWrite(f.id, { outcome: i % 2 ? "ok" : "approved", senderId: "s1", serverId: "quotes", tool: `t${i}`, inboxId: `i${i}` });
  f.registry.close();
  const consoleServer = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  cleanups.push(consoleServer.stop);
  const headers = { authorization: "Bearer test-console-token", origin: consoleServer.origin };
  const response = await fetch(`${consoleServer.origin}/api/admin/v1/installations/${f.id}/shared-mcp/audit`, { headers });
  expect(response.status).toBe(200);
  const body = await response.json() as { writes: Array<{ tool: string }> };
  expect(body.writes).toHaveLength(20);
  expect(body.writes[0]!.tool).toBe("t24");
  const missing = await fetch(`${consoleServer.origin}/api/admin/v1/installations/nope/shared-mcp/audit`, { headers });
  expect(missing.status).toBe(404);
  const json = await runCli(["--data-dir", f.root, "installation", "shared-mcp-audit", "--installation", f.id, "--json"]);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout).writes).toHaveLength(20);
  const text = await runCli(["--data-dir", f.root, "installation", "shared-mcp-audit", "--installation", f.id]);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("quotes/t24");
});

const HIGH_TOOLS = [{ name: "wipe_all", annotations: { destructiveHint: true } }, { name: "send_mail", annotations: { openWorldHint: true } }];
const highWipe = { name: "wipe_all", access: "high" as const };

test("high-risk entries: validation by upstream level, group_share_high implies write and share, preview lists reasons and the cap", async () => {
  const f = setup({ extraTools: HIGH_TOOLS });
  const revision = () => f.admin.installation(f.id).revision;
  const attempt = (servers: unknown, acknowledged?: string[]) =>
    f.admin.setInstallationSharedMcp(f.id, { servers, expectedRevision: revision(), ...(acknowledged === undefined ? {} : { acknowledged }) });
  const all = ["group_share", "group_share_write", "group_share_high"];
  // read-only server: a high tool cannot be shared at all
  await expect(attempt([{ serverId: "quotes", tools: [highWipe] }], all)).rejects.toMatchObject({ code: "shared_mcp_server_read_only" });
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { readOnly: false })] });
  // upstream high cannot be shared as write or read; upstream read cannot be shared as high
  await expect(attempt([{ serverId: "quotes", tools: [{ name: "wipe_all", access: "write" }] }], all)).rejects.toMatchObject({ code: "shared_mcp_tool_not_write" });
  await expect(attempt([{ serverId: "quotes", tools: ["wipe_all"] }], all)).rejects.toMatchObject({ code: "shared_mcp_tool_not_read_only" });
  await expect(attempt([{ serverId: "quotes", tools: [{ name: "get_quote", access: "high" }] }], all)).rejects.toMatchObject({ code: "shared_mcp_tool_not_write" });
  // a write-level upstream may be shared as high (the sharer treats it as riskier than declared)
  const extra = [readGet, { name: "submit_order", access: "high" as const }];
  await expect(attempt([{ serverId: "quotes", tools: extra }], ["group_share", "group_share_write"])).rejects.toMatchObject({ details: { changes: ["group_share_high"] } });
  // the API defaults nothing: no ack at all asks for the strongest key first, with a preview
  const servers = [{ serverId: "quotes", tools: [readGet, writeSubmit, highWipe, { name: "send_mail", access: "high" }] }];
  const refused = await attempt(servers).catch((error) => error);
  expect(refused).toMatchObject({ code: "confirmation_required", details: { changes: ["group_share_high"] } });
  const preview = (refused as { details: { preview: string } }).details.preview;
  expect(preview).toContain("wipe_all（破坏性）");
  expect(preview).toContain("send_mail（对外发送）");
  expect(preview).toContain("群内任何成员都可以发起这些高风险操作，每次需发起人在群里确认；每小时最多 5 次");
  expect(preview).toContain("submit_order");
  expect(f.admin.installation(f.id).sharedMcp).toEqual([]);
  // group_share_high alone covers the read, write and high parts
  const set = await attempt(servers, ["group_share_high"]);
  expect(set.sharedMcp[0]!.tools).toEqual([
    { name: "get_quote", access: "read" }, { name: "send_mail", access: "high" }, { name: "submit_order", access: "write" }, { name: "wipe_all", access: "high" },
  ]);
  // unchanged re-save needs nothing; lowering high -> write is not possible for an upstream high tool, but dropping it is a shrink
  expect((await attempt(servers)).sharedMcp[0]!.confirmedAt).toBe(set.sharedMcp[0]!.confirmedAt);
  const shrunk = await attempt([{ serverId: "quotes", tools: [readGet, writeSubmit] }]);
  expect(shrunk.sharedMcp[0]!.tools).toEqual([readGet, writeSubmit]);
  // write -> high on an existing tool needs the high key again (persisted and parsed back)
  await expect(attempt([{ serverId: "quotes", tools: [readGet, { name: "submit_order", access: "high" }] }], ["group_share_write"]))
    .rejects.toMatchObject({ details: { changes: ["group_share_high"] } });
  const raised = await attempt([{ serverId: "quotes", tools: [readGet, { name: "submit_order", access: "high" }] }], ["group_share_high"]);
  expect(f.registry.getInstallation(f.id)!.sharedMcp[0]!.tools).toEqual([readGet, { name: "submit_order", access: "high" }]);
  // high -> write lowering is a shrink without any key
  const lowered = await attempt([{ serverId: "quotes", tools: [readGet, writeSubmit] }]);
  expect(lowered.revision).toBeGreaterThan(raised.revision);
});

test("sharedMcpPreviewText and normalizeSharedMcp know the high access", () => {
  expect(normalizeSharedMcp([{ serverId: "q", tools: [{ name: "a", access: "high" }, "b"] }])[0]!.tools).toEqual([{ name: "a", access: "high" }, { name: "b", access: "read" }]);
  expect(() => normalizeSharedMcp([{ serverId: "q", tools: [{ name: "a", access: "root" }] }])).toThrow(SharedMcpError);
  expect(() => normalizeSharedMcp([{ serverId: "q", tools: [{ name: "a", access: "high" }, { name: "a", access: "write" }] }])).toThrow(SharedMcpError);
  const text = sharedMcpPreviewText([{ serverId: "q", label: "Q", tools: [{ name: "a", access: "high" }] }], new Map([["q\0a", "external_send" as const]]));
  expect(text).toContain("高风险工具：\n「Q」：a（对外发送）");
  expect(text).not.toContain("写操作工具");
  expect(text).toContain("每小时最多 5 次");
  expect(isShareExpansion([{ serverId: "q", tools: [{ name: "a", access: "high" }] }], [{ serverId: "q", tools: [{ name: "a", access: "write" }] }])).toBe(false);
  expect(isShareExpansion([{ serverId: "q", tools: [{ name: "a", access: "write" }] }], [{ serverId: "q", tools: [{ name: "a", access: "high" }] }])).toBe(true);
});

test("fingerprint: secret and plain header name sets and the auth kind count, credential values do not; legacy servers keep their fingerprint", async () => {
  const base = { serverId: "quotes", url: "https://q.example.test/mcp", auth: { kind: "bearer" as const } };
  // a server with no custom headers hashes exactly as before (existing confirmations stay valid)
  expect(sharedMcpFingerprint(base)).toBe(createHash("sha256").update("quotes\0https://q.example.test/mcp\0bearer").digest("hex").slice(0, 16));
  const withSecret = sharedMcpFingerprint({ ...base, secretHeaderNames: ["X-API-Key"] });
  expect(withSecret).not.toBe(sharedMcpFingerprint(base));
  expect(sharedMcpFingerprint({ ...base, secretHeaderNames: ["x-api-key"] })).toBe(withSecret); // case-insensitive
  expect(sharedMcpFingerprint({ ...base, secretHeaderNames: ["X-API-Key", "X-Tenant"] })).toBe(sharedMcpFingerprint({ ...base, secretHeaderNames: ["X-Tenant", "X-API-Key"] }));
  expect(sharedMcpFingerprint({ ...base, secretHeaderNames: ["X-Tenant"] })).not.toBe(withSecret);
  expect(sharedMcpFingerprint({ ...base, headers: { "x-mode": "a" } })).toBe(sharedMcpFingerprint({ ...base, headers: { "x-mode": "b" } })); // plain values are not identity
  expect(sharedMcpFingerprint({ ...base, headers: { "x-mode": "a" } })).not.toBe(sharedMcpFingerprint(base));
  expect(sharedMcpFingerprint({ ...base, auth: { kind: "headers" }, secretHeaderNames: ["X-API-Key"] })).not.toBe(withSecret);
  expect(mcpSharingBindings({ ...base, secretHeaderNames: ["X-Tenant", "X-API-Key"] })).toEqual({
    fingerprint: sharedMcpFingerprint({ ...base, secretHeaderNames: ["X-Tenant", "X-API-Key"] }), authKind: "bearer", secretHeaderNames: ["X-API-Key", "X-Tenant"],
  });
});

test("entry status: rotating a bearer or secret header keeps it active; changing the auth kind or header-name set needs reconfirm", async () => {
  const f = setup();
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { secretHeaderNames: ["X-API-Key"] })] });
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: f.mock.accessToken, headers: { "X-API-Key": "first-key-value-0001" } });
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision, acknowledged: ["group_share"] });
  const status = () => f.admin.installationSharedMcpView(f.admin.installation(f.id)).sharedMcp[0]!.status;
  expect(status()).toBe("active");
  // rotation by the source: same names, new values
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: "rotated-bearer-token-9", headers: { "X-API-Key": "second-key-value-0002" } });
  expect(status()).toBe("active");
  // a missing secret header makes it unavailable, not a reconfirm
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: "rotated-bearer-token-9" });
  expect(status()).toBe("unavailable");
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: "rotated-bearer-token-9", headers: { "X-API-Key": "second-key-value-0002", "X-Tenant": "tenant-value-0003" } });
  // adding a name changes the set
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { secretHeaderNames: ["X-API-Key", "X-Tenant"] })] });
  expect(status()).toBe("needs_reconfirm");
  // back to the confirmed set: active again
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { secretHeaderNames: ["X-API-Key"] })] });
  expect(status()).toBe("active");
  // a plain header name or a different auth kind also changes the identity
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { secretHeaderNames: ["X-API-Key"], headers: { "x-mode": "demo" } })] });
  expect(status()).toBe("needs_reconfirm");
  writeSettings(f.paths, { mcpServers: [server("quotes", f.mock.url, { auth: { kind: "headers" }, secretHeaderNames: ["X-API-Key"] })] });
  expect(status()).toBe("needs_reconfirm");
  // re-saving the share after such a change needs the group_share acknowledgement again
  await expect(f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: set.revision })).rejects.toMatchObject({ code: "confirmation_required" });
});

const auditRow = (file: string, id: string, action: string) => {
  const db = new Database(file, { readonly: true });
  try {
    const row = db.query("SELECT actor_kind,actor_id,detail_json FROM audit WHERE entity_id=? AND action=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id, action) as { actor_kind: string | null; actor_id: string | null; detail_json: string } | null;
    return row === null ? null : { actorKind: row.actor_kind, actorId: row.actor_id, detail: JSON.parse(row.detail_json) as Record<string, any> };
  } finally { db.close(); }
};

test("O7 share changes carry an actor; shared_mcp detail has fingerprint, confirmedAt and the acknowledged keys", async () => {
  const f = setup();
  const set = await f.admin.setInstallationSharedMcp(f.id, { servers: quotes, expectedRevision: f.installation.revision, acknowledged: ["group_share"] });
  const row = auditRow(f.paths.registryDb, f.id, "installation.shared_mcp")!;
  expect(row).toMatchObject({ actorKind: "operator", actorId: null });
  expect(row.detail).toMatchObject({ acknowledged: ["group_share"], revision: set.revision, servers: [{ serverId: "quotes", fingerprint: set.sharedMcp[0]!.fingerprint, confirmedAt: set.sharedMcp[0]!.confirmedAt }] });
  // An explicit actor (an account's session) is recorded as given.
  const next = await f.admin.setInstallationSharedMcp(f.id, { servers: [], expectedRevision: set.revision }, { kind: "account", id: "acct-1" });
  expect(auditRow(f.paths.registryDb, f.id, "installation.shared_mcp")).toMatchObject({ actorKind: "account", actorId: "acct-1", detail: { acknowledged: [] } });
  const web = f.admin.setInstallationWebAccess(f.id, "on", next.revision);
  expect(auditRow(f.paths.registryDb, f.id, "installation.web_access")).toMatchObject({ actorKind: "operator", detail: { webAccess: "on", previous: "inherit" } });
  f.admin.setInstallationWebAccess(f.id, "off", web.revision, { kind: "system" });
  expect(auditRow(f.paths.registryDb, f.id, "installation.web_access")).toMatchObject({ actorKind: "system", actorId: null });
});

test("O7 group sharing audit records the actor and the account_share acknowledgement", async () => {
  const f = setup();
  const updated = await f.admin.setInstallationGroupSharing(f.id, { mode: "mcp", sourceAccountId: null, expectedRevision: f.installation.revision, acknowledged: ["account_share"] });
  expect(auditRow(f.paths.registryDb, f.id, "installation.group_sharing")).toMatchObject({ actorKind: "operator", detail: { mode: "mcp", by: "operator", acknowledged: ["account_share"], account_share: true } });
  await f.admin.setInstallationGroupSharing(f.id, { mode: "none", expectedRevision: updated.revision });
  expect(auditRow(f.paths.registryDb, f.id, "installation.group_sharing")).toMatchObject({ actorKind: "operator", detail: { mode: "none", acknowledged: [], account_share: false } });
  expect(f.registry.latestAuditActor("installation", f.id, "installation.group_sharing")).toEqual({ kind: "operator" });
});

test("O7 a v68 registry migrates to 69: audit gains nullable actor columns (old rows null) and mcp_audit exists", () => {
  const f = setup();
  f.registry.setInstallationWebAccess(f.id, "on", f.installation.revision);
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  db.exec("ALTER TABLE audit DROP COLUMN actor_kind; ALTER TABLE audit DROP COLUMN actor_id; DROP TABLE mcp_audit; UPDATE schema_meta SET version=68");
  db.close();
  const upgraded = Registry.open(file);
  cleanups.push(() => upgraded.close());
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(upgraded.latestAuditActor("installation", f.id, "installation.web_access")).toBeNull();
  expect(upgraded.listMcpAudit()).toEqual([]);
  upgraded.recordMcpAudit({ runRef: "r", serverId: "s", tool: "t", tier: "read", level: "read", outcome: "ok" });
  expect(upgraded.listMcpAudit()).toHaveLength(1);
});

test("O2 trace endpoints: list and read an installation run trace, with the run's MCP audit rows", async () => {
  const f = setup();
  f.registry.recordMcpAudit({ correlationId: "corr-1", runRef: "corr-1", serverId: "quotes", tool: "get_quote", tier: "read", level: "read", outcome: "ok", installationId: f.id, senderId: "s1", principalAccountId: "acct", requesterSubjectId: "s1" });
  f.registry.close();
  const traces = new PersonalTraceStore(f.root);
  traces.appendTo({ ownerKind: "installation", ownerId: f.id, fileId: "corr-1" }, [
    { at: 1, origin: "host", kind: "authority.resolved", level: "info", title: "x", detail: { principal: { kind: "host", account_id: "p" } } },
    { at: 2, origin: "host", kind: "run.settled", level: "info", title: "y", detail: { outcome: "completed" } },
  ], { correlationId: "corr-1" });
  const consoleServer = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  cleanups.push(consoleServer.stop);
  const headers = { authorization: "Bearer test-console-token", origin: consoleServer.origin };
  const list = await fetch(`${consoleServer.origin}/api/admin/v1/installations/${f.id}/traces`, { headers });
  expect(list.status).toBe(200);
  expect((await list.json() as { traces: Array<{ correlationId: string }> }).traces.map((t) => t.correlationId)).toEqual(["corr-1"]);
  const read = await fetch(`${consoleServer.origin}/api/admin/v1/installations/${f.id}/traces/corr-1`, { headers });
  expect(read.status).toBe(200);
  const body = await read.json() as { steps: Array<{ kind: string }>; total: number; mcpAudit: Array<{ tool: string; principalAccountId: string }> };
  expect(body.steps.map((s) => s.kind)).toEqual(["authority.resolved", "run.settled"]);
  expect(body.mcpAudit).toMatchObject([{ tool: "get_quote", principalAccountId: "acct" }]);
  expect((await fetch(`${consoleServer.origin}/api/admin/v1/installations/${f.id}/traces/..%2Fx`, { headers })).status).toBe(404);
  expect((await fetch(`${consoleServer.origin}/api/admin/v1/installations/nope/traces/corr-1`, { headers })).status).toBe(404);
  expect((await fetch(`${consoleServer.origin}/api/admin/v1/installations/${f.id}/traces`)).status).toBe(401);
});
