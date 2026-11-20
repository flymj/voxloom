/**
 * Whose MCP configuration and secrets a run uses (analysis 5.3 / G2 2.5):
 * - personal task: only the Agent owner's servers and credentials (the owner's scope; never another account's same-id server)
 * - group MCP share: the share source's credentials (platform when the source is null); the requesting member confirms writes
 * - delegated (account-share) runs mount no MCP: asserted in account-share-run.test.ts ("it gets no MCP ...")
 * - one run never mixes principals; rotation by the source applies on the next call without reconfirmation
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings, type McpHttpServerInput, type McpServerInput } from "../src/config/settings.ts";
import { sharedMcpOwner, sharedMcpPrincipal } from "../src/dispatch/shared-mcp-run.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer, type MockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const SOURCE = "33333333-3333-4333-8333-333333333333";
const PLATFORM_KEY = "platform-api-key-value-0001";
const ACCOUNT_KEY = "account-api-key-value-0002";
const SOURCE_KEY = "source-api-key-value-0003";

const crm = (mock: MockMcpServer, extra: Partial<McpHttpServerInput> = {}): McpServerInput => ({
  serverId: "crm", label: "CRM", url: mock.url, auth: { kind: "headers" }, secretHeaderNames: ["X-API-Key"], readOnly: false, timeoutMs: 5000,
  createdAt: "2026-10-17T00:00:00.000Z", ...extra,
});

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-identity-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const required = { platform: { "x-api-key": PLATFORM_KEY }, account: { "x-api-key": ACCOUNT_KEY }, source: { "x-api-key": SOURCE_KEY } };
  const mocks = {
    platform: startMockMcpServer({ requiredHeaders: required.platform }),
    account: startMockMcpServer({ requiredHeaders: required.account }),
    source: startMockMcpServer({ requiredHeaders: required.source }),
  };
  cleanups.push(() => { for (const mock of Object.values(mocks)) mock.stop(); });
  const scopes = { platform: paths, account: prepareAccountTenant(paths, ACCOUNT).paths, source: prepareAccountTenant(paths, SOURCE).paths };
  const stores = { platform: CredentialStore.open(paths.credentialsFile), account: CredentialStore.open(scopes.account.credentialsFile), source: CredentialStore.open(scopes.source.credentialsFile) };
  writeSettings(scopes.platform, { mcpServers: [crm(mocks.platform)] });
  writeSettings(scopes.account, { mcpServers: [crm(mocks.account)] });
  writeSettings(scopes.source, { mcpServers: [crm(mocks.source)] });
  stores.platform.putMcpCredential("crm", { kind: "headers", headers: { "X-API-Key": PLATFORM_KEY } });
  stores.account.putMcpCredential("crm", { kind: "headers", headers: { "X-API-Key": ACCOUNT_KEY } });
  stores.source.putMcpCredential("crm", { kind: "headers", headers: { "X-API-Key": SOURCE_KEY } });
  const asked: Array<{ runRef: string; serverId: string; tool: string }> = [];
  const host = createMcpMountHost({ paths, credentials: stores.platform, audit: () => {} });
  cleanups.push(() => host.close());
  const confirmation = { request: async (input: { runRef: string; serverId: string; tool: string }) => { asked.push(input); return "approved" as const; } };
  const rpc = async (grant: { url: string; token: string }, method: string, params: unknown = {}) => {
    const response = await fetch(grant.url, {
      method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return await response.json() as { result?: { content?: Array<{ text: string }>; isError?: boolean; tools?: Array<{ name: string }> } };
  };
  return { paths, scopes, stores, mocks, required, host, confirmation, asked, rpc };
}

const toolCalls = (mock: MockMcpServer) => mock.calls.filter((call) => call.tool !== undefined);

test("personal task: each run reaches only its Agent owner's server with that owner's secret header", async () => {
  const w = world();
  // The scopes list only their own servers.
  expect(w.host.list(ACCOUNT).map((server) => [server.serverId, server.credentialConfigured])).toEqual([["crm", true]]);
  const mine = await w.host.prepare({ runRef: "personal-1", serverIds: ["crm"], ownerAccountId: ACCOUNT, confirmation: w.confirmation });
  const platform = await w.host.prepare({ runRef: "personal-2", serverIds: ["crm"], ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmation: w.confirmation });
  expect(mine).not.toBeNull();
  expect(platform).not.toBeNull();
  expect((await w.rpc(mine!.grant, "tools/call", { name: "crm__get_quote", arguments: { symbol: "A" } })).result?.content?.[0]?.text).toBe("quote A 123.45");
  expect((await w.rpc(platform!.grant, "tools/call", { name: "crm__get_quote", arguments: { symbol: "P" } })).result?.content?.[0]?.text).toBe("quote P 123.45");
  expect(toolCalls(w.mocks.account).map((call) => call.headers["x-api-key"])).toEqual([ACCOUNT_KEY]);
  expect(toolCalls(w.mocks.platform).map((call) => call.headers["x-api-key"])).toEqual([PLATFORM_KEY]);
  expect(toolCalls(w.mocks.source)).toEqual([]);
  // a user's scope never falls back to the platform's server of the same id
  writeSettings(w.scopes.account, { mcpServers: [] });
  expect(w.host.list(ACCOUNT)).toEqual([]);
  expect(await w.host.prepare({ runRef: "personal-3", serverIds: ["crm"], ownerAccountId: ACCOUNT, confirmation: w.confirmation })).toBeNull();
  await mine?.close();
  await platform?.close();
});

test("group MCP share: the source account's secret header is used, the requester confirms writes, rotation applies to the next call", async () => {
  const w = world();
  // principal resolution: a null source is the host (platform), a source account is that account
  const dependency = { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID };
  expect(sharedMcpOwner(dependency, { shareSourceAccountId: null })).toBe(PLATFORM_OWNER_ACCOUNT_ID);
  expect(sharedMcpPrincipal(dependency, { shareSourceAccountId: null })).toEqual({ kind: "host", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID });
  expect(sharedMcpOwner(dependency, { shareSourceAccountId: SOURCE })).toBe(SOURCE);
  expect(sharedMcpPrincipal(dependency, { shareSourceAccountId: SOURCE })).toEqual({ kind: "account", accountId: SOURCE });

  const lease = await w.host.prepare({
    runRef: "group-1", serverIds: ["crm"], ownerAccountId: SOURCE,
    restrict: { tools: new Map([["crm", new Map<string, "read" | "write">([["get_quote", "read"], ["submit_order", "write"]])]]), maxWriteCalls: 4 },
    confirmation: w.confirmation,
  });
  expect(lease).not.toBeNull();
  expect((await w.rpc(lease!.grant, "tools/call", { name: "crm__get_quote", arguments: { symbol: "G" } })).result?.content?.[0]?.text).toBe("quote G 123.45");
  expect(w.asked).toEqual([]);
  // a write waits for the confirmation port (the requesting member's answer) and then runs with the source's key
  expect((await w.rpc(lease!.grant, "tools/call", { name: "crm__submit_order", arguments: { symbol: "G" } })).result?.isError).not.toBe(true);
  expect(w.asked.map((request) => [request.serverId, request.tool])).toEqual([["crm", "submit_order"]]);
  expect(toolCalls(w.mocks.source).map((call) => call.headers["x-api-key"]).every((key) => key === SOURCE_KEY)).toBe(true);
  expect(toolCalls(w.mocks.source).map((call) => call.tool)).toEqual(["get_quote", "submit_order"]);
  expect(toolCalls(w.mocks.platform)).toEqual([]);
  expect(toolCalls(w.mocks.account)).toEqual([]);

  // X rotates the secret header while the lease is open: the very next call uses the new value, no remount, no reconfirmation
  const rotated = "source-api-key-value-ROTATED-9";
  w.required.source["x-api-key"] = rotated;
  const stale = await w.rpc(lease!.grant, "tools/call", { name: "crm__get_quote", arguments: { symbol: "G" } });
  expect(stale.result?.isError).toBe(true); // the old value is no longer accepted upstream
  w.stores.source.putMcpCredential("crm", { kind: "headers", headers: { "X-API-Key": rotated } });
  expect((await w.rpc(lease!.grant, "tools/call", { name: "crm__get_quote", arguments: { symbol: "G2" } })).result?.content?.[0]?.text).toBe("quote G2 123.45");
  expect(toolCalls(w.mocks.source).at(-1)!.headers["x-api-key"]).toBe(rotated);
  await lease?.close();
});

test("a server whose secret header is not stored yet is not mounted or listed as configured", async () => {
  const w = world();
  w.stores.account.deleteMcpCredential("crm");
  expect(w.host.list(ACCOUNT)).toEqual([{ serverId: "crm", label: "CRM", readOnly: false, credentialConfigured: false }]);
  expect(await w.host.tools(ACCOUNT, "crm")).toEqual({ ok: false, reason: "not_authenticated" });
});
