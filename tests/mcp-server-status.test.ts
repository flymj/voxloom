import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings, type McpServerInput } from "../src/config/settings.ts";
import { createMcpHttpHandler } from "../src/mcp/servers-http.ts";
import { McpStatusStore } from "../src/mcp/server-status.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer, type MockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const stop of cleanups.splice(0).reverse()) stop(); });

function setup(options: { agents?: Record<string, string[]> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-status-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = resolvePaths(dir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const upstream: MockMcpServer = startMockMcpServer();
  cleanups.push(() => upstream.stop());
  let clock = 1_000_000;
  const handler = createMcpHttpHandler({
    paths, credentials, principal: "operator", now: () => clock,
    agentsUsing: (id) => options.agents?.[id] ?? [],
    agentName: (id) => `Agent ${id}`,
    installationsSharing: (id) => (id === "quotes" ? ["inst-1"] : []),
    installationLabel: (id) => `Group ${id}`,
  });
  const get = async (path: string, init?: RequestInit) => {
    const response = await handler(new Request(`http://console.test/api/admin/v1/mcp${path}`, init));
    return { status: response!.status, body: (await response!.text().then((t) => (t === "" ? null : JSON.parse(t)))) as any };
  };
  const server = (serverId: string, extra: Partial<McpServerInput> = {}): McpServerInput => ({
    serverId, label: serverId, url: upstream.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false,
    createdAt: "2026-01-01T00:00:00.000Z", ...extra,
  } as McpServerInput);
  return { paths, credentials, upstream, handler, get, server, tick: (ms: number) => { clock += ms; }, clock: () => clock };
}

test("list without refresh reports unchecked and writes no cache; usedBy names agents and installations", async () => {
  const f = setup({ agents: { quotes: ["a1"] } });
  writeSettings(f.paths, { mcpServers: [f.server("quotes")] });
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: f.upstream.accessToken });
  const { body } = await f.get("/servers");
  expect(body.servers[0]).toMatchObject({
    serverId: "quotes", credentialState: "configured", credentialConfigured: true,
    status: { state: "unchecked", checkedAt: null, counts: null },
    usedBy: { agents: [{ agentId: "a1", displayName: "Agent a1" }], installations: [{ installationId: "inst-1", label: "Group inst-1" }] },
  });
  expect(f.upstream.rpcCalls("initialize")).toHaveLength(0);
  expect(existsSync(join(f.paths.root, "control", "mcp-status"))).toBe(false);
});

test("refresh=stale probes once, persists 0600 under control/mcp-status, and skips fresh entries", async () => {
  const f = setup();
  writeSettings(f.paths, { mcpServers: [f.server("quotes")] });
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: f.upstream.accessToken });
  const first = await f.get("/servers?refresh=stale");
  expect(first.body.servers[0].status).toEqual({ state: "connected", checkedAt: f.clock(), counts: { read: 2, write: 1, denied: 0 } });
  const file = join(f.paths.root, "control", "mcp-status", "quotes.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(f.paths.root, "control", "mcp-status")).mode & 0o777).toBe(0o700);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  expect(stored).toMatchObject({ serverId: "quotes", checkedAt: f.clock(), result: { ok: true, serverInfo: { name: "mock-mcp" } } });
  expect(JSON.stringify(stored)).not.toContain(f.upstream.accessToken);
  const probes = f.upstream.rpcCalls("initialize").length;
  expect(probes).toBe(1);
  // within 10 minutes: cached
  f.tick(9 * 60_000);
  await f.get("/servers?refresh=stale");
  expect(f.upstream.rpcCalls("initialize")).toHaveLength(probes);
  // refresh=all re-probes anyway
  await f.get("/servers?refresh=all");
  expect(f.upstream.rpcCalls("initialize")).toHaveLength(probes + 1);
  // after 10 minutes stale re-probes
  f.tick(11 * 60_000);
  const again = await f.get("/servers?refresh=stale");
  expect(f.upstream.rpcCalls("initialize")).toHaveLength(probes + 2);
  expect(again.body.servers[0].status.checkedAt).toBe(f.clock());
  // cache-only read keeps the stored state
  expect((await f.get("/servers")).body.servers[0].status.state).toBe("connected");
});

test("a changed fingerprint (credential or url) makes the entry unchecked and refresh=stale re-probes it", async () => {
  const f = setup();
  writeSettings(f.paths, { mcpServers: [f.server("quotes")] });
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: f.upstream.accessToken });
  await f.get("/servers?refresh=stale");
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: "wrong-token-value" });
  expect((await f.get("/servers")).body.servers[0].status.state).toBe("unchecked");
  const refreshed = await f.get("/servers?refresh=stale");
  expect(refreshed.body.servers[0].status.state).toBe("unauthorized");
  expect(f.upstream.rpcCalls("initialize").length).toBeGreaterThanOrEqual(1);
});

test("missing_credential is computed without probing; auth none needs no credential", async () => {
  const f = setup();
  writeSettings(f.paths, { mcpServers: [f.server("locked"), f.server("open", { auth: { kind: "none" } })] });
  const { body } = await f.get("/servers?refresh=all");
  const locked = body.servers.find((s: any) => s.serverId === "locked");
  const open = body.servers.find((s: any) => s.serverId === "open");
  expect(locked).toMatchObject({ credentialState: "missing", credentialConfigured: false, status: { state: "missing_credential", checkedAt: null } });
  expect(open.credentialState).toBe("not_needed");
  // the open (no auth) server hit the bearer-protected mock and is unauthorized; the locked one never touched the network
  expect(open.status.state).toBe("unauthorized");
  expect(new McpStatusStore(f.paths.root).read("locked")).toBeNull();
  const available = await f.get("/available");
  expect(available.body.servers.find((s: any) => s.serverId === "open")).toMatchObject({ credentialState: "not_needed", credentialConfigured: true });
  expect(available.body.servers.find((s: any) => s.serverId === "locked")).toMatchObject({ credentialState: "missing", credentialConfigured: false });
});

test("unreachable server and an explicit POST test both write the cache", async () => {
  const f = setup();
  writeSettings(f.paths, { mcpServers: [f.server("quotes"), f.server("gone", { url: "http://127.0.0.1:1/mcp" })] });
  f.credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: f.upstream.accessToken });
  f.credentials.putMcpCredential("gone", { kind: "bearer", accessToken: "some-token-value" });
  const test = await f.get("/servers/quotes/test", { method: "POST" });
  expect(test.body.ok).toBe(true);
  const store = new McpStatusStore(f.paths.root);
  expect(store.read("quotes")?.result.ok).toBe(true);
  const { body } = await f.get("/servers?refresh=stale");
  expect(body.servers.find((s: any) => s.serverId === "gone").status.state).toBe("unreachable");
  expect(body.servers.find((s: any) => s.serverId === "quotes").status.state).toBe("connected");
  // delete drops the cache file
  await f.get("/servers/gone", { method: "DELETE" });
  expect(store.read("gone")).toBeNull();
});
