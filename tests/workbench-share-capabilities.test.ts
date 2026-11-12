// What the share dialog offers as lendable MCP servers: REAL mount host and settings in a tenant; the Agent definition and tool listing are stood in.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { credentialFreeServers, shareCapabilitiesOf } from "../src/channels/workbench/share-capabilities.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "share-caps-"))); roots.push(root);
  const paths = resolvePaths(root), tenant = prepareAccountTenant(paths, OWNER).paths;
  const server = (serverId: string, auth: unknown) => ({ serverId, label: serverId.toUpperCase(), url: `http://127.0.0.1:1/${serverId}`, transport: "streamable-http", auth, readOnly: false, timeoutMs: 1000, createdAt: new Date().toISOString() }) as never;
  writeSettings(tenant, { mcpServers: [server("open", { kind: "none" }), server("keyed", { kind: "bearer" }), server("bare", { kind: "bearer" }), server("other", { kind: "none" })] });
  CredentialStore.open(tenant.credentialsFile).putMcpCredential("keyed", { kind: "bearer", accessToken: "token-0123456789abcdef" });
  const host = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile) });
  const deps = (open = true) => ({
    definition: () => ({ mcpServers: ["open", "keyed", "bare"] }) as never, servers: (id: string) => host.list(id),
    tools: async () => ({ ok: true as const, server: { serverId: "x", label: "x", readOnly: false }, tools: [{ share: "read" }, { share: "read" }, { share: "write" }] as never }),
    ...(open ? { openServers: (id: string) => credentialFreeServers(paths, id) } : {}),
  });
  return { paths, host, deps };
}

test("a server that takes no credential is offered like a credentialed one, and one that lacks its credential or is not the Agent's is not", async () => {
  const f = setup();
  expect(credentialFreeServers(f.paths, OWNER)).toEqual(new Set(["open", "other"]));
  const offered = await shareCapabilitiesOf(f.deps(), OWNER, "agent");
  expect(offered.tools.map(tool => [tool.serverId, tool.readTools]).sort()).toEqual([["keyed", 2], ["open", 2]]);
  // Without the open-server list the old behaviour holds, which is why the list is passed.
  expect((await shareCapabilitiesOf(f.deps(false), OWNER, "agent")).tools.map(tool => tool.serverId)).toEqual(["keyed"]);
  await f.host.close();
});

test("an owner whose settings cannot be read still gets the credentialed servers", async () => {
  const f = setup();
  const deps = { ...f.deps(), openServers: () => { throw new Error("unreadable"); } };
  expect((await shareCapabilitiesOf(deps, OWNER, "agent")).tools.map(tool => tool.serverId)).toEqual(["keyed"]);
  await f.host.close();
});
