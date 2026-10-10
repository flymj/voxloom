import { afterEach, expect, test } from "bun:test";
import { fetchDirectLoopback } from "@aerie/agent-core";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { preparePersonalKnowledge, type PersonalKnowledgeGrant } from "../src/knowledge/personal-knowledge.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-knowledge-authority-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const invitation = accounts.createInvitation({ maxUses: 1 });
  const owner = (await accounts.register({ username: "owner", password: "a-secure-password", invitationCode: invitation.code })).user.userId;
  const ownerPaths = prepareAccountTenant(paths, owner).paths;
  const registry = Registry.open(ownerPaths.registryDb);
  cleanups.push(() => registry.close());
  const definition = registry.createAgent({ displayName: "Research", modelId: "local:model", knowloomKbs: ["manual"] });
  const agent = { ownerAccountId: owner, agentId: definition.agentId, revision: definition.revision };
  const token = "OWNER-" + "a".repeat(40);
  let beforeCatalog = async () => {};
  let catalogReads = 0;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
    const body = await request.json() as { id: string; method: string; params: { name: string } };
    if (body.method !== "tools/call" || body.params.name !== "list_kbs") return new Response(null, { status: 400 });
    catalogReads++;
    await beforeCatalog();
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({
      schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [{
        kb_id: "manual", name: "Manual", document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null,
      }],
    }) }] } });
  } });
  cleanups.push(() => upstream.stop(true));
  mkdirSync(join(ownerPaths.root, "knowloom"), { recursive: true });
  writeFileSync(join(ownerPaths.root, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1", url: `http://127.0.0.1:${upstream.port}/mcp/`, token,
  }));
  const prepare = async (beforeAccess: () => void | Promise<void> = () => {}) => {
    const lease = await preparePersonalKnowledge({ platformPaths: paths, userId: owner, agent,
      requestedKbIds: ["manual"], isLive: () => true, beforeAccess });
    cleanups.push(() => lease.close());
    return lease;
  };
  return { platform, registry, accounts, owner, prepare, catalogReads: () => catalogReads,
    blockCatalog: (callback: () => Promise<void>) => { beforeCatalog = callback; } };
}

async function list(grant: PersonalKnowledgeGrant) {
  const response = await fetchDirectLoopback(grant.url, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_kbs", arguments: { response_format: "json" } } }),
  });
  return await response.json() as { result?: { content: Array<{ text: string }> }; error?: unknown };
}

function expectManual(result: Awaited<ReturnType<typeof list>>) {
  expect(result.error).toBeUndefined();
  expect(JSON.parse(result.result!.content[0]!.text).knowledge_bases).toEqual([{
    kb_id: "manual", name: "Manual", document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null,
  }]);
}

test("same-owner knowledge lists its bound catalog without an authority change", async () => {
  const f = await fixture();
  const lease = await f.prepare();
  expectManual(await list(lease.grant));
});

test("an unrelated platform Agent write during beforeAccess does not deny knowledge", async () => {
  const f = await fixture();
  let written = false;
  const lease = await f.prepare(() => {
    if (written) return;
    written = true;
    f.platform.createAgent({ displayName: "Unrelated", modelId: "local:model" });
  });
  expectManual(await list(lease.grant));
});

test("an unrelated platform Agent write while the catalog is pending does not deny knowledge", async () => {
  const f = await fixture();
  const entered = deferred(), release = deferred();
  f.blockCatalog(async () => { entered.resolve(); await release.promise; });
  const lease = await f.prepare();
  const pending = list(lease.grant);
  await entered.promise;
  f.platform.createAgent({ displayName: "Unrelated", modelId: "local:model" });
  release.resolve();
  expectManual(await pending);
});

test("an unrelated owner Agent write during beforeAccess does not deny knowledge", async () => {
  const f = await fixture();
  let written = false;
  const lease = await f.prepare(() => {
    if (written) return;
    written = true;
    f.registry.createAgent({ displayName: "Unrelated", modelId: "local:model" });
  });
  expectManual(await list(lease.grant));
});

test("disabling the caller during beforeAccess still denies knowledge", async () => {
  const f = await fixture();
  const lease = await f.prepare(() => { f.accounts.setUserEnabled(f.owner, false); });
  expect((await list(lease.grant)).error).toBeDefined();
  expect(f.catalogReads()).toBe(0);
});
