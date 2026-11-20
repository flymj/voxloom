import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings, type McpHttpServerInput, type McpServerInput } from "../src/config/settings.ts";
import { classifyTool, mcpToolTier, resolveToolLevel } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-set-"));
  roots.push(dir);
  const paths = resolvePaths(dir);
  return { dir, paths, store: CredentialStore.open(paths.credentialsFile) };
}

function server(id: string, url = "https://mcp.example.com", extra: Partial<McpHttpServerInput> = {}): McpServerInput {
  return { serverId: id, label: "L", url, createdAt: "2026-10-12T00:00:00.000Z", ...extra };
}

test("settings validation matrix", () => {
  const { paths } = fixture();
  const set = (...items: McpServerInput[]) => writeSettings(paths, { mcpServers: items });
  const first = set(server("a")).mcpServers[0]!;
  expect(first).toMatchObject({ transport: "streamable-http", timeoutMs: 30_000, readOnly: true, auth: { kind: "none" } });
  expect(set(server("a", "http://127.0.0.1:8100/mcp")).mcpServers).toHaveLength(1);
  expect(set(server("a", "http://localhost:1")).mcpServers).toHaveLength(1);
  expect(set(server("a", "http://[::1]:1/x")).mcpServers).toHaveLength(1);
  const firstHttp = set(server("a", "http://mcp.example.com")).mcpServers[0];
  expect(firstHttp?.transport === "streamable-http" ? firstHttp.url : undefined).toBe("http://mcp.example.com/");
  expect(() => set(server("a", "ftp://mcp.example.com"))).toThrow();
  expect(() => set(server("a", "https://u:p@mcp.example.com"))).toThrow();
  expect(() => set(server("a", "https://mcp.example.com/x?k=1"))).toThrow();
  expect(() => set(server("a", "https://mcp.example.com/x#f"))).toThrow();
  expect(() => set(server("A!"))).toThrow();
  expect(() => set(server("a"), server("a"))).toThrow();
  expect(() => set(server("a", "https://mcp.example.com", { timeoutMs: 999 }))).toThrow();
  expect(() => set(server("a", "https://mcp.example.com", { timeoutMs: 300_001 }))).toThrow();
  expect(() => set(server("a", "https://mcp.example.com", { transport: "stdio" as never }))).toThrow();
  expect(() => set(server("a", "https://mcp.example.com", { auth: { kind: "bearer", accessToken: "x" } as never }))).toThrow();
  const many = Array.from({ length: 33 }, (_, index) => server(`s${index}`));
  expect(() => set(...many)).toThrow();
  expect(set(...many.slice(0, 32)).mcpServers).toHaveLength(32);
  expect(set(server("only")).mcpServers.map((item) => item.serverId)).toEqual(["only"]);
});

test("oauth auth, headers and tool patterns validate and default", () => {
  const { paths } = fixture();
  const saved = writeSettings(paths, {
    mcpServers: [server("broker", "https://mcp.example.com", {
      auth: { kind: "oauth", clientId: "cid", scopes: ["read"], headless: { endpoint: "https://mcp.example.com/agent" } as never },
      headers: { "x-example-mode": "demo" },
      tools: { allow: ["get_*"], confirm: ["submit_*"] },
    })],
  }).mcpServers[0]!;
  expect(saved.auth).toMatchObject({ kind: "oauth", headless: { tool: "authenticate", codeArgument: "code" } });
  const savedHeaders = readSettings(paths).mcpServers[0];
  expect(savedHeaders?.transport === "streamable-http" ? savedHeaders.headers : undefined).toEqual({ "x-example-mode": "demo" });
  const bad = (extra: Partial<McpHttpServerInput>) => () => writeSettings(paths, { mcpServers: [server("broker", "https://mcp.example.com", extra)] });
  expect(bad({ headers: { Authorization: "Bearer x" } })).toThrow();
  expect(bad({ headers: { "mcp-session-id": "x" } })).toThrow();
  expect(bad({ headers: { "x-a": "line\nbreak" } })).toThrow();
  expect(bad({ tools: { allow: ["bad pattern"] } })).toThrow();
  expect(writeSettings(paths, { mcpServers: [server("broker", "http://remote.example.com/mcp", {
    auth: { kind: "oauth", headless: { endpoint: "http://remote.example.com/agent" } as never },
  })] }).mcpServers[0]?.auth).toMatchObject({ kind: "oauth", headless: { endpoint: "http://remote.example.com/agent" } });
});

test("classifyTool: read-only default, hints, patterns", () => {
  const readOnly = { readOnly: true };
  expect(classifyTool(readOnly, { name: "get_quote", annotations: { readOnlyHint: true } })).toMatchObject({ allowed: true, confirm: false, readOnlyHint: true, level: "read" });
  expect(classifyTool(readOnly, { name: "submit_order" })).toMatchObject({ allowed: true, confirm: true, level: "write", levelSource: "undeclared" });
  expect(classifyTool(readOnly, { name: "x", annotations: { readOnlyHint: false } })).toMatchObject({ allowed: true, confirm: true, readOnlyHint: false, level: "write" });
  const writable = { readOnly: false };
  expect(classifyTool(writable, { name: "submit_order" }).confirm).toBe(true);
  expect(classifyTool({ readOnly: false, tools: { confirm: ["submit_*"] } }, { name: "submit_order" }).confirm).toBe(true);
  expect(classifyTool({ readOnly: false, tools: { confirm: ["submit_*"] } }, { name: "get_quote", annotations: { readOnlyHint: true } }).confirm).toBe(false);
  expect(classifyTool({ readOnly: true, tools: { confirm: ["get_*"] } }, { name: "get_quote", annotations: { readOnlyHint: true } }).confirm).toBe(true);
  const filtered = { readOnly: true, tools: { allow: ["get_*", "list_*"], deny: ["get_secret*"] } };
  expect(classifyTool(filtered, { name: "get_quote" }).allowed).toBe(true);
  expect(classifyTool(filtered, { name: "get_secret_x" }).allowed).toBe(false);
  expect(classifyTool(filtered, { name: "submit_order" }).allowed).toBe(false);
  expect(classifyTool({ readOnly: true, tools: { deny: ["a.b"] } }, { name: "axb" }).allowed).toBe(true);
});

test("mcp credentials: validation, 0600 file, redaction deny-list", () => {
  const { paths, store } = fixture();
  store.putMcpCredential("broker", { kind: "oauth", accessToken: "access-token-value-1", refreshToken: "refresh-token-value-1", expiresAt: 1_800_000_000_000, tokenType: "Bearer" });
  expect(store.getMcpCredential("broker")).toMatchObject({ kind: "oauth", accessToken: "access-token-value-1", refreshToken: "refresh-token-value-1", expiresAt: 1_800_000_000_000, tokenType: "Bearer" });
  expect(store.getMcpCredential("other")).toBeNull();
  expect(statSync(paths.credentialsFile).mode & 0o777).toBe(0o600);
  const secrets = store.redactionSecrets();
  expect(secrets).toContain("access-token-value-1");
  expect(secrets).toContain("refresh-token-value-1");
  store.putMcpCredential("bear", { kind: "bearer", accessToken: "bearer-token-value" });
  expect(store.redactionSecrets()).toContain("bearer-token-value");
  expect(() => store.putMcpCredential("broker", { kind: "bearer", accessToken: "short" })).toThrow();
  expect(() => store.putMcpCredential("broker", { kind: "bearer", accessToken: "has space token" })).toThrow();
  expect(() => store.putMcpCredential("BAD ID", { kind: "bearer", accessToken: "bearer-token-value" })).toThrow();
  expect(() => store.putMcpCredential("broker", { kind: "oauth", accessToken: "access-token-value-1", expiresAt: -1 })).toThrow();
  store.deleteMcpCredential("broker");
  expect(store.getMcpCredential("broker")).toBeNull();
  // arbitrary *_token fields of other JSON values are deny-listed as well
  store.putCliSession("https://example.test", JSON.stringify({ session_token: "session-token-secret", id_token: "id-token-secret" }));
  expect(store.redactionSecrets()).toEqual(expect.arrayContaining(["session-token-secret", "id-token-secret"]));
  expect(readFileSync(paths.credentialsFile, "utf8")).toContain("mcp:bear");
});

test("tools.levels: exact names, three levels, at most 64, round-trips; confirm stays accepted", () => {
  const { paths } = fixture();
  const set = (tools: unknown) => writeSettings(paths, { mcpServers: [server("a", "https://mcp.example.com", { tools: tools as never })] });
  expect(set({ levels: { wipe: "high", look: "read", edit: "write" }, confirm: ["x_*"] }).mcpServers[0]?.tools)
    .toEqual({ levels: { wipe: "high", look: "read", edit: "write" }, confirm: ["x_*"] });
  expect(readSettings(paths).mcpServers[0]?.tools?.levels).toEqual({ wipe: "high", look: "read", edit: "write" });
  expect(() => set({ levels: { "get_*": "read" } })).toThrow();
  expect(() => set({ levels: { wipe: "critical" } })).toThrow();
  expect(() => set({ levels: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`t${i}`, "read"])) })).toThrow();
  expect(() => set({ levels: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`t${i}`, "read"])) })).not.toThrow();
});

test("resolveToolLevel: annotation defaults, override, legacy confirm, tier mapping", () => {
  const cfg = { readOnly: false } as const;
  const level = (annotations?: Record<string, unknown>, config: Parameters<typeof resolveToolLevel>[0] & { readOnly?: boolean } = cfg) =>
    resolveToolLevel(config, { name: "t", ...(annotations === undefined ? {} : { annotations }) });
  expect(level({ readOnlyHint: true })).toMatchObject({ level: "read", source: "annotation" });
  expect(level({ readOnlyHint: true, destructiveHint: true, openWorldHint: true })).toMatchObject({ level: "read" });
  expect(level({ destructiveHint: true })).toMatchObject({ level: "high", reason: "destructive", source: "annotation" });
  expect(level({ openWorldHint: true })).toMatchObject({ level: "high", reason: "external_send" });
  expect(level({ readOnlyHint: false, destructiveHint: true, openWorldHint: true })).toMatchObject({ level: "high", reason: "destructive" });
  expect(level({ readOnlyHint: false })).toMatchObject({ level: "write", source: "annotation" });
  expect(level({ destructiveHint: false, openWorldHint: false })).toMatchObject({ level: "write", source: "undeclared" });
  expect(level(undefined)).toMatchObject({ level: "write", source: "undeclared" });
  const overridden = level({ destructiveHint: true }, { tools: { levels: { t: "read" } } });
  expect(overridden).toMatchObject({ level: "read", source: "override", declared: { level: "high", reason: "destructive" } });
  expect(level({ readOnlyHint: true }, { tools: { levels: { t: "high" } } })).toMatchObject({ level: "high", source: "override" });
  expect(level({ readOnlyHint: true }, { tools: { confirm: ["t"] } })).toMatchObject({ level: "write", source: "legacy_confirm" });
  expect(level({ destructiveHint: true }, { tools: { confirm: ["t"] } })).toMatchObject({ level: "high", source: "annotation" });
  expect(level({ readOnlyHint: true }, { tools: { confirm: ["t"], levels: { t: "read" } } })).toMatchObject({ level: "read", source: "override" });
  // high maps to the write tier for visibility; allow/deny still deny
  const tool = { name: "t", annotations: { destructiveHint: true } };
  expect(mcpToolTier({ readOnly: false }, tool)).toBe("write");
  expect(mcpToolTier({ readOnly: true }, tool)).toBe("denied");
  expect(mcpToolTier({ readOnly: false, tools: { deny: ["t"] } }, tool)).toBe("denied");
});

test("secretHeaderNames: names only in settings, validated like header names, forbidden names refused, max 8", () => {
  const { paths } = fixture();
  const set = (...items: McpServerInput[]) => writeSettings(paths, { mcpServers: items });
  const ok = set(server("a", "https://mcp.example.com", { auth: { kind: "bearer" }, secretHeaderNames: ["X-API-Key", "X-Tenant"], headers: { "x-mode": "demo" } })).mcpServers[0]!;
  expect(ok.transport === "streamable-http" ? ok.secretHeaderNames : undefined).toEqual(["X-API-Key", "X-Tenant"]);
  // headers-only authentication needs at least one name
  expect(set(server("b", "https://mcp.example.com", { auth: { kind: "headers" }, secretHeaderNames: ["X-Key"] })).mcpServers[0]!.auth.kind).toBe("headers");
  expect(() => set(server("b", "https://mcp.example.com", { auth: { kind: "headers" } }))).toThrow();
  // forbidden and malformed names, duplicates (case-insensitive), overlap with a plain header, too many, wrong auth kind
  for (const bad of ["Authorization", "cookie", "Proxy-Authorization", "bad name", "", "x".repeat(65)]) {
    expect(() => set(server("c", "https://mcp.example.com", { auth: { kind: "bearer" }, secretHeaderNames: [bad] }))).toThrow();
  }
  expect(() => set(server("c", "https://mcp.example.com", { auth: { kind: "bearer" }, secretHeaderNames: ["X-K", "x-k"] }))).toThrow();
  expect(() => set(server("c", "https://mcp.example.com", { auth: { kind: "bearer" }, secretHeaderNames: ["X-K"], headers: { "x-k": "v" } }))).toThrow();
  expect(() => set(server("c", "https://mcp.example.com", { auth: { kind: "bearer" }, secretHeaderNames: Array.from({ length: 9 }, (_, i) => `X-K${i}`) }))).toThrow();
  const eight = set(server("c", "https://mcp.example.com", { auth: { kind: "bearer" }, secretHeaderNames: Array.from({ length: 8 }, (_, i) => `X-K${i}`) })).mcpServers[0]!;
  expect(eight.transport === "streamable-http" ? eight.secretHeaderNames : undefined).toHaveLength(8);
  expect(() => set(server("c", "https://mcp.example.com", { auth: { kind: "none" }, secretHeaderNames: ["X-K"] }))).toThrow();
  expect(() => set(server("c", "https://mcp.example.com", { auth: { kind: "oauth" }, secretHeaderNames: ["X-K"] }))).toThrow();
});
