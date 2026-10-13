import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings, type McpServerInput } from "../src/config/settings.ts";
import { classifyTool } from "../src/mcp/servers.ts";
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

function server(id: string, url = "https://mcp.example.com", extra: Partial<McpServerInput> = {}): McpServerInput {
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
  expect(() => set(server("a", "http://mcp.example.com"))).toThrow();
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
  expect(readSettings(paths).mcpServers[0]?.headers).toEqual({ "x-example-mode": "demo" });
  const bad = (extra: Partial<McpServerInput>) => () => writeSettings(paths, { mcpServers: [server("broker", "https://mcp.example.com", extra)] });
  expect(bad({ headers: { Authorization: "Bearer x" } })).toThrow();
  expect(bad({ headers: { "mcp-session-id": "x" } })).toThrow();
  expect(bad({ headers: { "x-a": "line\nbreak" } })).toThrow();
  expect(bad({ tools: { allow: ["bad pattern"] } })).toThrow();
  expect(bad({ auth: { kind: "oauth", headless: { endpoint: "http://remote.example.com/agent" } as never } })).toThrow();
});

test("classifyTool: read-only default, hints, patterns", () => {
  const readOnly = { readOnly: true };
  expect(classifyTool(readOnly, { name: "get_quote", annotations: { readOnlyHint: true } })).toEqual({ allowed: true, confirm: false, readOnlyHint: true });
  expect(classifyTool(readOnly, { name: "submit_order" })).toEqual({ allowed: true, confirm: true });
  expect(classifyTool(readOnly, { name: "x", annotations: { readOnlyHint: false } })).toEqual({ allowed: true, confirm: true, readOnlyHint: false });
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
  expect(store.getMcpCredential("broker")).toEqual({ kind: "oauth", accessToken: "access-token-value-1", refreshToken: "refresh-token-value-1", expiresAt: 1_800_000_000_000, tokenType: "Bearer" });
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
