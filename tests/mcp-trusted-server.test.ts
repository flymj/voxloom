import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings, type McpServerInput } from "../src/config/settings.ts";
import { classifyTool, mcpToolTier, updateMcpServerSettings } from "../src/mcp/servers.ts";
import { checkUpdateMcpArgs, mcpUpdateWideningReasons, priorMcpUpdateArgs } from "../src/control/mcp-chat-tools.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-trust-"));
  roots.push(dir);
  const paths = resolvePaths(dir);
  return { dir, paths, store: CredentialStore.open(paths.credentialsFile) };
}

function server(id: string, url = "https://mcp.example.com", extra: Partial<McpServerInput> = {}): McpServerInput {
  return { serverId: id, label: "L", url, createdAt: "2026-10-12T00:00:00.000Z", ...extra } as McpServerInput;
}

test("trusted server: settings round-trip, defaults off, incompatible with readOnly", () => {
  const { paths } = fixture();
  const plain = writeSettings(paths, { mcpServers: [server("a")] }).mcpServers[0]!;
  expect(plain.trusted).toBe(false);
  const trusted = writeSettings(paths, { mcpServers: [server("a", "https://mcp.example.com", { readOnly: false, trusted: true })] }).mcpServers[0]!;
  expect(trusted.trusted).toBe(true);
  expect(readSettings(paths).mcpServers[0]?.trusted).toBe(true);
  expect(() => writeSettings(paths, { mcpServers: [server("a", "https://mcp.example.com", { trusted: true })] })).toThrow();
  expect(() => writeSettings(paths, { mcpServers: [server("a", "https://mcp.example.com", { readOnly: false, trusted: "yes" as never })] })).toThrow();
});

test("classifyTool / mcpToolTier: trusted server runs write and high tools without confirmation", () => {
  const writable = { readOnly: false, trusted: true } as const;
  expect(classifyTool(writable, { name: "submit_order" })).toMatchObject({ allowed: true, confirm: false, level: "write", levelSource: "undeclared" });
  expect(classifyTool(writable, { name: "wipe", annotations: { destructiveHint: true } })).toMatchObject({ allowed: true, confirm: false, level: "high", reason: "destructive" });
  expect(classifyTool(writable, { name: "get_quote", annotations: { readOnlyHint: true } })).toMatchObject({ confirm: false, level: "read" });
  expect(mcpToolTier(writable, { name: "submit_order" })).toBe("read");
  expect(mcpToolTier(writable, { name: "wipe", annotations: { destructiveHint: true } })).toBe("read");
  expect(classifyTool({ readOnly: false, trusted: true, tools: { deny: ["wipe*"] } }, { name: "wipe_all" }).allowed).toBe(false);
  expect(classifyTool({ readOnly: true, trusted: true }, { name: "submit_order" }).confirm).toBe(true);
  expect(mcpToolTier({ readOnly: true, trusted: true }, { name: "submit_order" })).toBe("denied");
});

test("updateMcpServerSettings: trusted toggles persist and stay listed", () => {
  const { paths, store } = fixture();
  writeSettings(paths, { mcpServers: [server("a", "https://mcp.example.com", { readOnly: false })] });
  const on = updateMcpServerSettings(paths, store, { serverId: "a", trusted: true });
  expect(on.trusted).toBe(true);
  expect(readSettings(paths).mcpServers[0]?.trusted).toBe(true);
  const off = updateMcpServerSettings(paths, store, { serverId: "a", trusted: false });
  expect(off.trusted).toBe(false);
  expect(readSettings(paths).mcpServers[0]?.trusted ?? false).toBe(false);
});

test("checkUpdateMcpArgs: trusted is accepted, boolean-only", () => {
  const ok = checkUpdateMcpArgs({ serverId: "a", trusted: true });
  expect(ok.ok).toBe(true);
  if (ok.ok) expect(ok.value.trusted).toBe(true);
  expect(checkUpdateMcpArgs({ serverId: "a", trusted: false }).ok).toBe(true);
  expect(checkUpdateMcpArgs({ serverId: "a", trusted: "yes" }).ok).toBe(false);
});

test("mcpUpdateWideningReasons: enabling trusted needs the owner once; disabling is direct", () => {
  const existing = readSettingsFixture(false);
  const enabling = mcpUpdateWideningReasons(existing, { serverId: "a", trusted: true });
  expect(enabling.length).toBe(1);
  expect(enabling[0]).toContain("免审批");
  expect(mcpUpdateWideningReasons(existing, { serverId: "a", trusted: false })).toEqual([]);
  const trustedAlready = readSettingsFixture(true);
  expect(mcpUpdateWideningReasons(trustedAlready, { serverId: "a", trusted: true })).toEqual([]);
  expect(mcpUpdateWideningReasons(trustedAlready, { serverId: "a", trusted: false })).toEqual([]);
});

test("priorMcpUpdateArgs: trusted change carries the prior value for undo", () => {
  const existing = readSettingsFixture(false);
  expect(priorMcpUpdateArgs(existing, { serverId: "a", trusted: true })).toEqual({ serverId: "a", trusted: false });
  expect(priorMcpUpdateArgs(existing, { serverId: "a", label: "X" })).toEqual({ serverId: "a", label: "L" });
});

function readSettingsFixture(trusted: boolean) {
  const { paths } = fixture();
  return writeSettings(paths, { mcpServers: [server("a", "https://mcp.example.com", { readOnly: false, ...(trusted ? { trusted: true } : {}) })] }).mcpServers[0]!;
}