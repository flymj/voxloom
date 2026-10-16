import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { writeAccountIntegrationSettings } from "../src/config/account-integrations.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { McpClient } from "../src/mcp/client.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { mcpRunGrantSchema } from "../src/executor/mcp-mount.ts";
import { WEB_ACCESS_SERVER_NAME } from "../src/web/access-config.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
for (const owner of [PLATFORM_OWNER_ACCOUNT_ID, "11111111-1111-4111-8111-111111111111"]) {
  test(`basic web mount executes search/fetch without account opt-in and revokes its token (${owner})`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-web-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePaths(root);
    const own = owner === PLATFORM_OWNER_ACCOUNT_ID ? paths : prepareAccountTenant(paths, owner).paths;
    writeSettings(own, { webAccessEnabled: false });
    writeAccountIntegrationSettings(own, { braveApiKey: "synthetic-brave-key" });
    const fetched: string[] = [];
    const webFetch = (async (url: string | URL | Request) => {
      const value = String(url); fetched.push(value);
      if (value.includes("api.search.brave.com")) return Response.json({ web: { results: [{ title: "Public result", url: "https://example.com/", description: "Public snippet" }] } });
      return new Response("<html><body>Public page content</body></html>", { headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    const host = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile), webAccess: { fetchImpl: webFetch }, audit: () => {} });
    cleanups.push(() => host.close());
    const lease = await host.prepare({ runRef: "public-web", serverIds: [WEB_ACCESS_SERVER_NAME], ownerAccountId: owner });
    expect(lease).not.toBeNull();
    expect(lease!.grant.servers).toMatchObject([{ serverId: WEB_ACCESS_SERVER_NAME, readOnly: true, tools: [{ name: "web_fetch", tier: "read" }, { name: "web_search", tier: "read" }] }]);
    expect(JSON.stringify(lease!.grant)).not.toContain("synthetic-brave-key");
    const client = new McpClient({ url: lease!.grant.url, tokenProvider: { header: async () => `Bearer ${lease!.grant.token}` } });
    cleanups.push(() => client.close());
    const names = (await client.listTools()).map(tool => tool.name);
    const search = names.find(name => name.endsWith("__web_search"))!, fetchName = names.find(name => name.endsWith("__web_fetch"))!;
    expect(JSON.stringify(await client.callTool(search, { query: "public test" }))).toContain("Public result");
    expect(JSON.stringify(await client.callTool(fetchName, { url: "https://example.com/" }))).toContain("Public page content");
    const before = fetched.length;
    await lease!.close();
    await expect(client.callTool(search, { query: "revoked" })).rejects.toThrow();
    expect(fetched).toHaveLength(before);
  });
}

test("sixteen configured MCP servers retain room for the built-in web server", () => {
  const server = (serverId: string) => ({ serverId, label: serverId, readOnly: true });
  const base = { url: "http://127.0.0.1:1234/mcp", token: "a".repeat(43) };
  const configured = Array.from({ length: 16 }, (_, i) => server(`own-${i}`));
  expect(mcpRunGrantSchema.safeParse({ ...base, servers: [...configured, server(WEB_ACCESS_SERVER_NAME)] }).success).toBe(true);
  expect(mcpRunGrantSchema.safeParse({ ...base, servers: [...configured, server("own-17")] }).success).toBe(false);
});
