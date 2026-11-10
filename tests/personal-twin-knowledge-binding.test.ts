import { afterEach, expect, test } from "bun:test";
import { fetchDirectLoopback } from "@aerie/agent-core";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { createTwinKnowledgeSnapshot, type TwinKnowledgeSnapshot } from "../src/accounts/personal-tools/digital-twin/knowledge-authority.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { preparePersonalKnowledge, type PersonalKnowledgeGrant } from "../src/knowledge/personal-knowledge.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const deferred = () => { let resolve!: (value: TwinKnowledgeSnapshot | null) => void, reject!: (error: unknown) => void;
  const promise = new Promise<TwinKnowledgeSnapshot | null>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-twin-binding-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {}), platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts(), owner = (await accounts.register({ username: "owner", password: "a-secure-password" })).user.userId;
  const ownerPaths = prepareAccountTenant(paths, owner).paths, registry = Registry.open(ownerPaths.registryDb);
  cleanups.push(() => registry.close());
  const definition = registry.createAgent({ displayName: "Twin Agent", modelId: "local:model", knowloomKbs: ["kb_agent"] });
  const agent = { ownerAccountId: owner, agentId: definition.agentId, revision: definition.revision };
  const token = "OWNER-" + "b".repeat(40);
  let protectedReads = 0;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
    const body = await request.json() as { id: string; method: string; params: { name: string } };
    if (body.method !== "tools/call" || body.params.name !== "list_kbs") return new Response(null, { status: 400 });
    protectedReads++;
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({
      schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [{
        kb_id: "kb_custom", name: "Custom", document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null,
      }],
    }) }] } });
  } });
  cleanups.push(() => upstream.stop(true));
  mkdirSync(join(ownerPaths.root, "knowloom"), { recursive: true });
  writeFileSync(join(ownerPaths.root, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1", url: `http://127.0.0.1:${upstream.port}/mcp/`, token,
  }));
  const snapshot = createTwinKnowledgeSnapshot({
    agentRefs: ["kb_agent"], selection: { mode: "custom", kbRefs: ["kb_custom"] },
    grant: { items: [], mode: "follow_twin" }, sourceVersions: { self: digest("self-v1") },
  });
  let current: TwinKnowledgeSnapshot | null = snapshot, refresh: () => Promise<TwinKnowledgeSnapshot | null> = async () => current;
  const proof = {
    kind: "digital_twin", requestId: "request-twin", accountId: owner, agentId: definition.agentId,
    snapshot, current: () => current, refresh: () => refresh(),
  };
  const prepare = async (authority: unknown = proof) => {
    const options = {
      platformPaths: paths, userId: owner, agent, requestedKbIds: ["kb_custom"], isLive: () => true,
      beforeAccess: () => {}, ...(authority === false ? {} : { bindingAuthority: authority }),
    };
    const lease = await preparePersonalKnowledge(options as never);
    cleanups.push(() => lease.close());
    return lease;
  };
  return { owner, definition, snapshot, proof, prepare,
    replaceCurrent: (next: TwinKnowledgeSnapshot | null) => { current = next; },
    setRefresh: (next: () => Promise<TwinKnowledgeSnapshot | null>) => { refresh = next; },
    protectedReads: () => protectedReads };
}

async function list(grant: PersonalKnowledgeGrant) {
  const response = await fetchDirectLoopback(grant.url, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_kbs", arguments: { response_format: "json" } } }),
  });
  return await response.json() as { result?: { content: Array<{ text: string }> }; error?: unknown };
}

test("a host-only twin binding proof permits a selected KB outside Agent defaults and reaches the real source", async () => {
  const f = await fixture();
  await expect(f.prepare(false)).rejects.toThrow("personal_knowledge_binding_changed");
  const lease = await f.prepare();
  const result = await list(lease.grant);
  expect(result.error).toBeUndefined();
  expect(JSON.parse(result.result!.content[0]!.text).knowledge_bases).toEqual([{
    kb_id: "kb_custom", name: "Custom", document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null,
  }]);
  expect(f.protectedReads()).toBe(1);
});

test("wrong-owner, non-current or non-exact binding proofs never acquire or retain knowledge", async () => {
  const f = await fixture();
  await expect(f.prepare({ ...f.proof, accountId: "11111111-1111-4111-8111-111111111111" })).rejects.toThrow();
  await expect(f.prepare({ ...f.proof, snapshot: { ...f.snapshot, effectiveRefs: ["kb_agent"] } })).rejects.toThrow();
  const lease = await f.prepare();
  f.replaceCurrent(null);
  expect((await list(lease.grant)).error).toBeDefined();
  expect(f.protectedReads()).toBe(0);
});

test.each(["null", "error"] as const)("an older binding refresh %s cannot retire a newer valid lease", async outcome => {
  const f = await fixture(), lease = await f.prepare(), started = deferred(), release = deferred();
  f.setRefresh(() => { started.resolve(f.snapshot); return release.promise; });
  const stale = list(lease.grant); await started.promise;
  f.setRefresh(async () => f.snapshot);
  expect((await list(lease.grant)).error).toBeUndefined();
  if (outcome === "null") release.resolve(null); else release.reject(new Error("stale binding failure"));
  expect((await stale).error).toBeDefined();
  expect((await list(lease.grant)).error).toBeUndefined();
});

test("a source-version-only change fences an existing twin lease before protected I/O", async () => {
  const f = await fixture();
  const lease = await f.prepare();
  f.replaceCurrent(createTwinKnowledgeSnapshot({
    agentRefs: ["kb_agent"], selection: { mode: "custom", kbRefs: ["kb_custom"] },
    grant: { items: [], mode: "follow_twin" }, sourceVersions: { self: digest("self-v2") },
  }));
  expect((await list(lease.grant)).error).toBeDefined();
  expect(f.protectedReads()).toBe(0);
});
