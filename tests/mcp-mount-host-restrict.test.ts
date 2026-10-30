import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

test("trusted fresh tool discovery bypasses the ordinary cache", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-host-fresh-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root), options = { extraTools: [{ name: "changing", annotations: { readOnlyHint: true } }] };
  const mock = startMockMcpServer(options); cleanups.push(() => mock.stop());
  writeSettings(paths, { mcpServers: [{ serverId: "rw", label: "RW", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, timeoutMs: 5000, createdAt: new Date().toISOString() }] });
  const store = CredentialStore.open(paths.credentialsFile); store.putMcpCredential("rw", { kind: "bearer", accessToken: mock.accessToken });
  const host = createMcpMountHost({ paths, credentials: store, audit: () => {} }); cleanups.push(() => host.close());
  const first = await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "rw");
  expect(first.ok && first.tools.find(t => t.name === "changing")?.level).toBe("read");
  options.extraTools[0]!.annotations = { destructiveHint: true } as never;
  const cached = await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "rw");
  expect(cached.ok && cached.tools.find(t => t.name === "changing")?.level).toBe("read");
  const fresh = await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "rw", undefined, { fresh: true });
  expect(fresh.ok && fresh.tools.find(t => t.name === "changing")?.level).toBe("high");
});

test("restricted prepare names allow-listed tools by access level; readOnly only while all are reads", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-host-restrict-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const mock = startMockMcpServer(); cleanups.push(() => mock.stop());
  writeSettings(paths, { mcpServers: [{ serverId: "rw", label: "RW", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, timeoutMs: 5000, createdAt: new Date().toISOString() }] });
  const store = CredentialStore.open(paths.credentialsFile);
  store.putMcpCredential("rw", { kind: "bearer", accessToken: mock.accessToken });
  const host = createMcpMountHost({ paths, credentials: store, audit: () => {} });
  cleanups.push(() => host.close());
  const confirmation = { request: async () => "rejected" as const };
  const plain = await host.prepare({ runRef: "r0", serverIds: ["rw"], ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmation });
  expect(plain?.grant.servers[0]).toMatchObject({ readOnly: false });
  expect(plain?.grant.servers[0]?.tools?.map(tool => tool.name).sort()).toEqual(["broken", "get_quote", "submit_order"]);
  await plain?.close();
  const lease = await host.prepare({
    runRef: "r1", serverIds: ["rw"], ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmation,
    restrict: { tools: new Map([["rw", new Map<string, "read" | "write">([["get_quote", "read"], ["submit_order", "read"], ["missing", "read"]])]]) },
  });
  expect(lease?.grant.servers).toEqual([{ serverId: "rw", label: "RW", readOnly: true, tools: [{ name: "get_quote", tier: "read", level: "read" }], more: 0 }]);
  await lease?.close();
  // A write entry is listed (write tier) on a writable server and flips readOnly off; a read entry on a write-tier tool is not.
  const withWrite = await host.prepare({
    runRef: "r2", serverIds: ["rw"], ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmation,
    restrict: { tools: new Map([["rw", new Map<string, "read" | "write">([["get_quote", "read"], ["submit_order", "write"], ["broken", "write"]])]]) },
  });
  expect(withWrite?.grant.servers).toEqual([{ serverId: "rw", label: "RW", readOnly: false, tools: [{ name: "get_quote", tier: "read", level: "read" }, { name: "submit_order", tier: "write", level: "write" }], more: 0 }]);
  await withWrite?.close();
  // The tools catalogue reports what a share could offer even on a writable server.
  const catalogue = await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "rw");
  expect(catalogue.ok && catalogue.tools.map(tool => [tool.name, tool.tier, tool.share]).sort()).toEqual([["broken", "read", "read"], ["get_quote", "read", "read"], ["submit_order", "write", "write"]]);
  // Once the server turns read-only, a write entry is not named any more.
  writeSettings(paths, { mcpServers: [{ serverId: "rw", label: "RW", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: true, timeoutMs: 5000, createdAt: new Date().toISOString() }] });
  const demoted = await host.prepare({
    runRef: "r3", serverIds: ["rw"], ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmation,
    restrict: { tools: new Map([["rw", new Map<string, "read" | "write">([["get_quote", "read"], ["submit_order", "write"]])]]) },
  });
  expect(demoted?.grant.servers[0]).toMatchObject({ readOnly: false, tools: [{ name: "get_quote", tier: "read" }] });
  await demoted?.close();
  const roCatalogue = await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "rw");
  expect(roCatalogue.ok && roCatalogue.tools.map(tool => [tool.name, tool.tier, tool.share]).sort()).toEqual([["broken", "read", "read"], ["get_quote", "read", "read"], ["submit_order", "denied", "write"]]);
});

test("restricted prepare names high entries with their reason; a write entry whose upstream is high, and a high entry on a read-only server, are not named", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-host-restrict-high-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const mock = startMockMcpServer({ extraTools: [{ name: "wipe_all", annotations: { destructiveHint: true } }, { name: "send_mail", annotations: { openWorldHint: true } }] });
  cleanups.push(() => mock.stop());
  const config = (readOnly: boolean) => ({ serverId: "rw", label: "RW", url: mock.url, transport: "streamable-http" as const, auth: { kind: "bearer" as const }, readOnly, timeoutMs: 5000, createdAt: new Date().toISOString() });
  writeSettings(paths, { mcpServers: [config(false)] });
  const store = CredentialStore.open(paths.credentialsFile);
  store.putMcpCredential("rw", { kind: "bearer", accessToken: mock.accessToken });
  const host = createMcpMountHost({ paths, credentials: store, audit: () => {} });
  cleanups.push(() => host.close());
  const confirmation = { request: async () => "rejected" as const };
  const prepare = (runRef: string, entries: Array<[string, "read" | "write" | "high"]>) => host.prepare({
    runRef, serverIds: ["rw"], ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmation, restrict: { tools: new Map([["rw", new Map(entries)]]) },
  });
  const lease = await prepare("r1", [["get_quote", "read"], ["submit_order", "high"], ["wipe_all", "high"], ["send_mail", "write"]]);
  expect(lease?.grant.servers[0]).toEqual({
    serverId: "rw", label: "RW", readOnly: false, more: 0,
    tools: [
      { name: "get_quote", tier: "read", level: "read" }, { name: "submit_order", tier: "write", level: "write" },
      { name: "wipe_all", tier: "write", level: "high", reason: "destructive" },
    ],
  });
  await lease?.close();
  const catalogue = await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "rw");
  expect(catalogue.ok && catalogue.tools.find(tool => tool.name === "send_mail")).toMatchObject({ tier: "write", share: "write", level: "high", reason: "external_send", levelSource: "annotation", declared: { level: "high", reason: "external_send" } });
  writeSettings(paths, { mcpServers: [config(true)] });
  const demoted = await prepare("r2", [["get_quote", "read"], ["wipe_all", "high"]]);
  expect(demoted?.grant.servers[0]?.tools).toEqual([{ name: "get_quote", tier: "read", level: "read" }]);
  await demoted?.close();
});
