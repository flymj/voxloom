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

test("restricted prepare names only allow-listed read tools and marks servers read-only", async () => {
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
    restrict: { readOnly: true, tools: new Map([["rw", new Set(["get_quote", "submit_order", "missing"])]]) },
  });
  expect(lease?.grant.servers).toEqual([{ serverId: "rw", label: "RW", readOnly: true, tools: [{ name: "get_quote", tier: "read" }], more: 0 }]);
  await lease?.close();
});
