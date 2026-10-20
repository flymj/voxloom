// R6-2: the group's shared MCP servers as a layer of a member's own run (spec 6 / 9.1): own copies win, labels say which copy is which,
// a tenant-hosted group is clamped to reads, and the layer vanishes when nothing is shared.
import { afterEach, expect, test } from "bun:test";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { createPersonalSharedMcp } from "../src/accounts/personal-tools/shared-mcp-layer.ts";
import { mcpMountInstruction } from "../src/executor/mcp-mount.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { groupSelfRunWorld, MEMBER_ACCOUNT, REGISTERED_STAFF } from "./helpers/group-self-run.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });

const dispatched = async (w: Awaited<ReturnType<typeof groupSelfRunWorld>>) => {
  await w.send("m1", "查一下行情");
  for (let i = 0; i < 500 && w.dispatches.length === 0; i += 1) { await w.coordinator.tick().catch(() => {}); await Bun.sleep(10); }
  expect(w.dispatches).toHaveLength(1);
  const requestId = w.ledger.listIntake({ limit: 5 }).find(row => row.requestId !== null)!.requestId!;
  return { grant: w.dispatches[0]!.mcp!, requestId, steps: async () => (await w.service.trace(MEMBER_ACCOUNT, requestId, { after: 0, limit: 300 })).steps };
};

test("the member's own server with the same id wins: the shared copy is not mounted and the call runs as the member", async () => {
  const w = await groupSelfRunWorld(cleanups, { ownServer: { serverId: "quotes" } });
  const run = await dispatched(w);
  // With the shared copy skipped there is no shared layer left: the grant is the member's plain own grant.
  expect(run.grant.servers).toHaveLength(1);
  expect(run.grant.servers[0]).toMatchObject({ serverId: "quotes", readOnly: false });
  expect(run.grant.servers[0]!.identity).toBeUndefined();
  const steps = await run.steps();
  expect(steps.find(step => step.kind === "mcp.shared_skipped")?.detail).toEqual({ servers: ["quotes"] });
  // The member's own server is not limited by the share: its write tool is listed, and asks the member (not the sharer's confirmed levels).
  const names = ((await w.rpc(run.grant, "tools/list")).tools as Array<{ name: string }>).map(tool => tool.name).sort();
  expect(names).toContain("quotes__submit_order");
  expect((await w.call(run.grant, "quotes__get_quote")).isError).toBe(false);
  expect(w.mountAudit.at(-1)).toMatchObject({ tool: "get_quote", principalAccountId: MEMBER_ACCOUNT, requesterSubjectId: REGISTERED_STAFF });
  expect((await run.steps()).some(step => step.kind === "tool.route")).toBe(false);
  // The member's own server is private data of the member.
  expect(w.protectedRequests).toEqual([run.requestId]);
});

test("a member's own copy under another id is mounted beside the shared one, and the instruction tells which is which", async () => {
  const w = await groupSelfRunWorld(cleanups, { ownServer: { serverId: "own-quotes" } });
  const run = await dispatched(w);
  expect(run.grant.servers.map(server => [server.serverId, server.identity, server.source ?? null])).toEqual([["own-quotes", "self", null], ["quotes", "shared", "平台"]]);
  const text = mcpMountInstruction(run.grant);
  expect(text).toContain("own-quotes（你本人）");
  expect(text).toContain("quotes（共享自 平台）");
  expect(text).toContain("写操作只用「你本人」的那一份");
  // A call on the shared copy goes to the share's identity, a call on the member's own copy to theirs.
  await w.call(run.grant, "quotes__get_quote");
  await w.call(run.grant, "own-quotes__get_quote");
  const routes = (await run.steps()).filter(step => step.kind === "tool.route").map(step => step.detail as Record<string, unknown>);
  expect(routes.map(detail => [detail.server, detail.identity, detail.reason, detail.principal_account_id])).toEqual([
    ["quotes", "shared", "read_default", PLATFORM_OWNER_ACCOUNT_ID], ["own-quotes", "self", "self_own_server", MEMBER_ACCOUNT],
  ]);
});

test("the instruction of a read-only shared copy says so", () => {
  const grant = { url: "http://127.0.0.1:4242/mcp", token: "T".repeat(43), servers: [
    { serverId: "crm", label: "CRM", readOnly: false, identity: "self" as const, tools: [{ name: "update", tier: "write" as const }] },
    { serverId: "crm-shared", label: "CRM", readOnly: true, identity: "shared" as const, source: "小王", tools: [{ name: "lookup", tier: "read" as const }] },
  ] };
  const text = mcpMountInstruction(grant);
  expect(text).toContain("crm（你本人）");
  expect(text).toContain("crm-shared（共享自 小王，只读）");
  // a grant without identities reads as before
  expect(mcpMountInstruction({ ...grant, servers: [{ serverId: "crm", label: "CRM", readOnly: true, tools: [] }] })).toContain("- crm（CRM）：只读服务");
});

test("a group hosted by an account worker is read from its tenant registry and clamped to reads in a member's run", async () => {
  const TENANT = "99999999-9999-4999-8999-999999999999";
  const w = await groupSelfRunWorld(cleanups);
  // The worker's tenant holds the shared server (its process scope); the installation row is the one the Console reads from the tenant registry.
  const tenantPaths = prepareAccountTenant(w.paths, TENANT).paths;
  writeSettings(tenantPaths, { mcpServers: [readSettings(w.paths).mcpServers.find(server => server.serverId === "quotes")!] });
  CredentialStore.open(tenantPaths.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: w.mock.accessToken });
  const host = createMcpMountHost({ paths: w.paths, credentials: CredentialStore.open(w.paths.credentialsFile), audit: () => {} });
  cleanups.push(() => host.close());
  const port = createPersonalSharedMcp({
    paths: w.paths, host, installation: (hostAccountId, installationId) => hostAccountId === TENANT ? w.f.registry.getInstallation(installationId) : null,
    hourly: { count: () => 0, record: () => { throw new Error("a tenant-hosted share must not write the platform audit"); } },
  });
  const layer = port.forRun({ installation: { installationId: w.installation.installationId, hostAccountId: TENANT }, senderAccountId: MEMBER_ACCOUNT, senderSubjectId: REGISTERED_STAFF })!;
  expect(layer.ownerAccountId).toBe(TENANT);
  // The installation confirmed write and high; the clamp leaves only reads.
  expect([...layer.restrict.tools.get("quotes")!]).toEqual([["get_quote", "read"], ["purge_all", "read"], ["submit_order", "read"]]);
  expect(layer.hourlyLimitReached("high")).toBe(false);
});

test("nothing shared, or a direct installation, means no layer", async () => {
  const w = await groupSelfRunWorld(cleanups);
  const none = createPersonalSharedMcp({ paths: w.paths, host: { list: () => [] } as never, installation: () => null, hourly: { count: () => 0, record: () => {} } });
  expect(none.forRun({ installation: { installationId: "missing", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID }, senderAccountId: MEMBER_ACCOUNT, senderSubjectId: REGISTERED_STAFF })).toBeNull();
});
