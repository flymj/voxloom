import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTwinInstanceKnowledgeReader } from "../src/accounts/personal-tools/digital-twin/knowledge-context-host.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot, withKnowledgeProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { KnowledgeEntitlementAuthority } from "../src/knowledge/knowledge-entitlement-authority.ts";
import { KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import { readTenantKnowLoomEndpoint } from "../src/knowledge/endpoint.ts";
import { KNOWLEDGE_STATE_FILE } from "../src/knowledge/knowledge-provision-state.ts";
import type { KnowledgeProvisionIssuer } from "../src/knowledge/supervise-client.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const ownerToken = `OWNER-${"a".repeat(40)}`;
const callerToken = `CALLER-${"b".repeat(40)}`;
const sharedToken = `SHARED-${"c".repeat(40)}`;

function upstream(label: string, tokens: readonly string[]) {
  let beforeList = async () => {}, failList = false, completedLists = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (!tokens.includes((request.headers.get("authorization") ?? "").slice(7))) return new Response("denied", { status: 401 });
    const body = await request.json() as { id?: string; method: string; params?: { name: string } };
    if (body.id === undefined) return new Response(null, { status: 202 });
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: label, version: "1" },
    } });
    if (failList) return new Response("unavailable", { status: 503 });
    await beforeList();
    completedLists += 1;
    const text = `| Name | KB ID | State | Queryable | Documents | Recipe | Path |\n| --- | --- | --- | --- | --- | --- | --- |\n| ${label} manual | manual | ready | yes | 1 | default | /manual |`;
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  } });
  cleanups.push(() => server.stop(true));
  return {
    url: `http://127.0.0.1:${server.port}/mcp/`,
    blockList: (fn: () => Promise<void>) => { beforeList = fn; },
    failList: (fail: boolean) => { failList = fail; },
    completedLists: () => completedLists,
  };
}

function endpoint(root: string, url: string, token: string) {
  mkdirSync(join(root, "knowloom"), { recursive: true });
  writeFileSync(join(root, "knowloom", "endpoint.json"), JSON.stringify({ schema: "voxloom.knowloom.endpoint.v1", url, token }));
}

async function fixture(refs = ["manual", "p:docs/manual"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-twin-knowledge-host-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {}), platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const owner = (await accounts.register({ username: "owner", password: "a-secure-password" })).user.userId;
  const caller = (await accounts.register({ username: "caller", password: "a-secure-password" })).user.userId;
  const group = accounts.createGroup({ name: "Readers" }); accounts.setGroupMembers(group.groupId, [owner, caller]);
  const ownerPaths = prepareAccountTenant(paths, owner).paths, callerPaths = prepareAccountTenant(paths, caller).paths;
  const ownerServer = upstream("owner", [ownerToken, sharedToken]), callerServer = upstream("caller", [callerToken]);
  endpoint(ownerPaths.root, ownerServer.url, ownerToken); endpoint(callerPaths.root, callerServer.url, callerToken);
  const tenant = Registry.open(callerPaths.registryDb); cleanups.push(() => tenant.close());
  const created = tenant.createAgent({ displayName: "Twin", modelId: "local:model", knowloomKbs: refs });
  const agent = tenant.updateAgent(created.agentId, created.revision, { displayName: "Current twin" });
  const issuer: KnowledgeProvisionIssuer = {
    describe: async source => {
      if (source.kind !== "account") return null;
      const endpoint = readTenantKnowLoomEndpoint(join(root, "users", source.accountId));
      if (endpoint.url === "") return null;
      return { source, authorityId: `legacy:${source.accountId}`, issuerOrigin: `legacy:${source.accountId}`, mcpUrl: endpoint.url };
    },
    inspect: async () => ({ status: "unavailable" }),
    issue: async () => sharedToken,
    revoke: async () => "revoked",
  };
  const provisioner = new KnowledgeProvisioner({ paths, registry: platform, issuer });
  const authority = new KnowledgeEntitlementAuthority({ paths, registry: platform, issuer, entitlements: accountId => provisioner.entitlements(accountId) });
  writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), {
    knowledgeId: "docs", label: "Docs", source: { accountId: owner }, kbIds: ["manual"], groupIds: [group.groupId],
  }));
  await provisioner.reconcile();
  const reader = createTwinInstanceKnowledgeReader({ platformPaths: paths, authority });
  return { root, paths, platform, accounts, owner, caller, group, ownerPaths, callerPaths, ownerServer, callerServer, tenant, agent, provisioner, authority, reader };
}

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };

test("Twin reader uses the full current Agent and live visible catalog with non-secret issuance versions", async () => {
  const f = await fixture();
  const first = await f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  expect(first.agentRevision).toBe(f.agent.revision);
  expect(first.agentRefs).toEqual(["manual", "p:docs/manual"]);
  expect(first.catalog.status).toBe("ready");
  expect(first.catalog.kbs.map(kb => kb.ref).sort()).toEqual(["manual", "p:docs/manual"]);
  expect(Object.keys(first.catalog.sourceVersions ?? {}).sort()).toEqual(["p:docs", "self"]);
  for (const version of Object.values(first.catalog.sourceVersions ?? {})) expect(version).toMatch(/^[a-f0-9]{64}$/u);
  const serialized = JSON.stringify(first);
  for (const secret of [ownerToken, callerToken, sharedToken, f.ownerServer.url, f.callerServer.url, f.root]) expect(serialized).not.toContain(secret);

  f.accounts.setGroupMembers(f.group.groupId, []); await f.provisioner.reconcile();
  f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.caller]); await f.provisioner.reconcile();
  const rotated = await f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  expect(rotated.catalog.sourceVersions?.["p:docs"]).not.toBe(first.catalog.sourceVersions?.["p:docs"]);
  expect(rotated.catalog.sourceVersions?.["p:docs"]).toMatch(/^[a-f0-9]{64}$/u);
});

test("Twin reader changes self source versions for identical catalogs after endpoint replacement and ABA", async () => {
  const f = await fixture(["manual"]), replacement = upstream("caller", [callerToken]);
  const first = await f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  endpoint(f.callerPaths.root, replacement.url, callerToken);
  const replaced = await f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  expect(replaced.catalog.kbs).toEqual(first.catalog.kbs);
  expect(replaced.catalog.sourceVersions?.self).not.toBe(first.catalog.sourceVersions?.self);
  endpoint(f.callerPaths.root, f.callerServer.url, callerToken);
  const restored = await f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  expect(restored.catalog.kbs).toEqual(first.catalog.kbs);
  expect(restored.catalog.sourceVersions?.self).not.toBe(replaced.catalog.sourceVersions?.self);
  expect(restored.catalog.sourceVersions?.self).not.toBe(first.catalog.sourceVersions?.self);
});

test.each(["revision", "refs"] as const)("Twin reader rejects an Agent %s changed while the catalog is awaited", async change => {
  const f = await fixture();
  const started = deferred(), released = deferred();
  // Pause catalog authorization rather than an HTTP response: the race is
  // against the Agent read, while both real MCP catalogs still finish normally.
  const reader = createTwinInstanceKnowledgeReader({ platformPaths: f.paths, authority: {
    async snapshot(owner) {
      started.resolve();
      await released.promise;
      return f.authority.snapshot(owner);
    },
  } });
  const pending = reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  try {
    await started.promise;
    f.tenant.updateAgent(f.agent.agentId, f.agent.revision, change === "refs"
      ? { knowloomKbs: ["manual"] } : { displayName: "Changed during catalog read" });
  } finally { released.resolve(); }
  await expect(pending).rejects.toThrow("twin knowledge Agent changed while reading");
  expect(f.callerServer.completedLists()).toBe(1);
  expect(f.ownerServer.completedLists()).toBe(1);
});

test("Twin catalog distinguishes partial and unavailable and never converts resolution failure to an empty ready catalog", async () => {
  const f = await fixture();
  f.ownerServer.failList(true);
  const partial = await f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  expect(partial.catalog.status).toBe("partial");
  expect(partial.catalog.kbs.map(kb => kb.ref)).toEqual(["manual"]);
  f.callerServer.failList(true);
  const unavailable = await f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId });
  expect(unavailable.catalog).toMatchObject({ status: "unavailable", kbs: [] });
  expect(unavailable.catalog.sourceVersions).toBeDefined();

  writeFileSync(join(f.callerPaths.root, "settings.json"), "{");
  await expect(f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId })).rejects.toThrow();
});

test("Twin catalog fails explicitly when root knowledge authority is unreadable", async () => {
  for (const file of ["provisions.json", KNOWLEDGE_STATE_FILE]) {
    const f = await fixture();
    writeFileSync(join(f.root, file), "{");
    await expect(f.reader(f.caller, { ownerAccountId: f.caller, agentId: f.agent.agentId }), file).rejects.toThrow();
  }
});
