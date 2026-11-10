import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot, readSharedProvisionsRoot, withKnowledgeProvision, writeProvisionsRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings } from "../src/config/settings.ts";
import { preparePersonalKnowledge, type PersonalKnowledgeGrant } from "../src/knowledge/personal-knowledge.ts";
import { KnowledgeEntitlementAuthority } from "../src/knowledge/knowledge-entitlement-authority.ts";
import { KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import { readTenantKnowLoomEndpoint } from "../src/knowledge/endpoint.ts";
import type { KnowledgeProvisionSource } from "../src/knowledge/knowledge-provision-source.ts";
import type { KnowledgeProvisionIssuer } from "../src/knowledge/supervise-client.ts";
import { Registry } from "../src/storage/registry.ts";

type AuthoritySnapshot = ReturnType<KnowledgeEntitlementAuthority["snapshot"]>;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const ownerToken = "OWNER-" + "a".repeat(40), callerToken = "CALLER-" + "b".repeat(40), sharedToken = "SHARED-" + "c".repeat(40);
function upstream(label: string, tokens: string[]) {
  let beforeQuery = async () => {}, accesses = 0, respondNext: ((text: string) => Response) | null = null;
  const authorizations: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (!tokens.includes((request.headers.get("authorization") ?? "").slice(7))) return new Response("denied", { status: 401 });
    accesses++; authorizations.push(request.headers.get("authorization")!);
    const body = await request.json() as { id: string; params: { name: string; arguments: { kb?: string } } };
    if (body.params.name !== "list_kbs") await beforeQuery();
    const text = body.params.name === "list_kbs" ? JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases:
      ["manual", "other"].map(kb_id => ({ kb_id, name: `${label} ${kb_id}`, document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null })) })
      : `${label} ${body.params.arguments.kb}: protected document [source](https://example.test/${label}/manual)`;
    if (body.params.name !== "list_kbs" && respondNext !== null) { const respond = respondNext; respondNext = null; return respond(text); }
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  } });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/mcp/`, accesses: () => accesses, authorizations,
    block: (fn: () => Promise<void>) => { beforeQuery = fn; }, streamNext: (fn: (text: string) => Response) => { respondNext = fn; } };
}
async function fixture(kbs = ["manual"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-personal-kb-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {}), platform = Registry.open(paths.registryDb); cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "a-secure-password" })).user.userId;
  const owner = await register("owner"), caller = await register("caller");
  const ownerPaths = prepareAccountTenant(paths, owner).paths, callerPaths = prepareAccountTenant(paths, caller).paths;
  const registry = Registry.open(ownerPaths.registryDb); cleanups.push(() => registry.close());
  const definition = registry.createAgent({ displayName: "Research", modelId: "local:model", knowloomKbs: kbs });
  const agent = { ownerAccountId: owner, agentId: definition.agentId, revision: definition.revision };
  const group = accounts.createGroup({ name: "Readers" }); accounts.setGroupMembers(group.groupId, [owner, caller]); accounts.setGroupAgents(group.groupId, [agent]);
  const ownerServer = upstream("owner", [ownerToken, sharedToken]), callerServer = upstream("caller", [callerToken]);
  const endpoint = (tenantRoot: string, url: string, token: string) => {
    mkdirSync(join(tenantRoot, "knowloom"), { recursive: true });
    writeFileSync(join(tenantRoot, "knowloom", "endpoint.json"), JSON.stringify({ schema: "voxloom.knowloom.endpoint.v1", url, token }));
  };
  endpoint(ownerPaths.root, ownerServer.url, ownerToken); endpoint(callerPaths.root, callerServer.url, callerToken);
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
  const authorityFor = (writer: KnowledgeProvisioner, currentIssuer: KnowledgeProvisionIssuer) => new KnowledgeEntitlementAuthority({
    paths, registry: platform, issuer: currentIssuer, entitlements: accountId => writer.entitlements(accountId),
  });
  const delegateAuthority = authorityFor(provisioner, issuer);
  let snapshotCalls = 0, snapshotGate: ((call: number, pending: AuthoritySnapshot) => AuthoritySnapshot) | null = null;
  const authority = { snapshot: (accountId: string): AuthoritySnapshot => {
    const pending = delegateAuthority.snapshot(accountId), call = ++snapshotCalls;
    return snapshotGate?.(call, pending) ?? pending;
  } };
  const share = async (kbIds = ["manual"], sourceAccountId = owner, _url = ownerServer.url) => {
    writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), { knowledgeId: "docs", label: "Docs", source: { accountId: sourceAccountId }, kbIds, groupIds: [group.groupId] }));
    await provisioner.reconcile();
  };
  let live = true, accessed = false;
  const prepare = async (userId = caller, requestedKbIds = kbs, beforeAccess: (access: { kbIds: readonly string[] | null }) => void | Promise<void> = () => { accessed = true; }) => {
    const lease = await preparePersonalKnowledge({ platformPaths: paths, userId, agent, requestedKbIds, isLive: () => live, beforeAccess, authority });
    cleanups.push(() => lease.close()); return lease;
  };
  return { root, paths, platform, ownerPaths, callerPaths, accounts, registry, owner, caller, agent, group, ownerServer, callerServer, endpoint, share, prepare, authorityFor, provisioner, issuer, accessed: () => accessed, stop: () => { live = false; },
    gateSnapshots: (gate: ((call: number, pending: AuthoritySnapshot) => AuthoritySnapshot) | null) => { snapshotCalls = 0; snapshotGate = gate; } };
}
async function rpc(grant: PersonalKnowledgeGrant, name = "list_kbs", args: Record<string, unknown> = { response_format: "json" }) {
  const response = await fetch(grant.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  return await response.json() as { result?: { content: Array<{ text: string }> }; error?: unknown };
}
const document = (grant: PersonalKnowledgeGrant, kb: string) => rpc(grant, "get_document", { kb, doc_id: "doc1" });
const rows = (result: Awaited<ReturnType<typeof rpc>>) => JSON.parse(result.result!.content[0]!.text).knowledge_bases as Array<{ kb_id: string; name: string }>;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const platformIssuer = (url: string) => ({
  describe: async (source: KnowledgeProvisionSource) => source.kind === "platform"
    ? { source, authorityId: "platform-authority", issuerOrigin: "https://issuer.example.test", mcpUrl: url }
    : null,
  inspect: async () => ({ status: "unavailable" as const }),
  issue: async () => sharedToken,
  revoke: async () => "revoked" as const,
});

test("cross-owner self binding uses caller's restricted provision without caller-self collision", async () => {
  const f = await fixture(); await f.share(); const lease = await f.prepare();
  expect(lease.grant.kbIds).toEqual(["p:docs/manual"]);
  expect(Object.keys(lease.grant).sort()).toEqual(["kbIds", "serverId", "token", "url"]);
  expect(JSON.stringify(lease.grant)).not.toMatch(new RegExp(`${ownerToken}|${callerToken}|${sharedToken}`));
  expect(rows(await rpc(lease.grant))).toEqual([expect.objectContaining({ kb_id: "p:docs/manual", name: "owner manual" })]);
  expect((await document(lease.grant, "p:docs/manual")).result?.content[0]?.text).toContain("owner manual: protected document");
  expect((await document(lease.grant, "manual")).error).toBeDefined(); expect((await document(lease.grant, "p:docs/other")).error).toBeDefined();
  expect(f.callerServer.accesses()).toBe(0); expect(f.accessed()).toBe(true);
  expect(new Set(f.ownerServer.authorizations)).toEqual(new Set([`Bearer ${sharedToken}`]));
});
test("unshared owner KB refuses both root credentials", async () => {
  const f = await fixture(); await expect(f.prepare()).rejects.toThrow("personal_knowledge_not_entitled"); expect(f.ownerServer.accesses() + f.callerServer.accesses()).toBe(0);
});
test("partial entitlement fails admission instead of dropping a binding", async () => {
  const f = await fixture(["manual", "other"]); await f.share(); await expect(f.prepare()).rejects.toThrow("personal_knowledge_not_entitled");
});
test("same-owner uses self and only the captured bindings", async () => {
  const f = await fixture(), lease = await f.prepare(f.owner);
  expect(lease.grant.kbIds).toEqual(["manual"]); expect(rows(await rpc(lease.grant)).map(row => row.kb_id)).toEqual(["manual"]);
  expect((await document(lease.grant, "manual")).result?.content[0]?.text).toContain("owner manual:");
  await expect(f.prepare(f.owner, ["other"])).rejects.toThrow("personal_knowledge_binding_changed");
});
test("canonical provision binding preserves its exact source across owners", async () => {
  const f = await fixture(["p:docs/manual"]); await f.share(); const lease = await f.prepare();
  expect((await document(lease.grant, "p:docs/manual")).result).toBeDefined();
  await f.share(["manual"], f.caller, f.callerServer.url); expect((await document(lease.grant, "p:docs/manual")).error).toBeDefined();
});
test("cross-owner user source is not reinterpreted as caller source", async () => {
  const f = await fixture(["u:remote/manual"]); await f.share(); writeSettings(f.callerPaths, { knowledgeSources: [{ sourceId: "remote", label: "Remote", url: f.ownerServer.url }] });
  await expect(f.prepare()).rejects.toThrow("personal_knowledge_not_entitled");
});
test("group revocation suppresses an in-flight response even after restoration", async () => {
  const f = await fixture(); await f.share(); const lease = await f.prepare(), started = deferred(), released = deferred();
  f.ownerServer.block(async () => { started.resolve(); await released.promise; });
  const pending = document(lease.grant, "p:docs/manual"); await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []); expect((await rpc(lease.grant)).error).toBeDefined();
  f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.caller]); released.resolve();
  const result = await pending; expect(result.error).toBeDefined(); expect(JSON.stringify(result)).not.toContain("protected document");
});
test("global source reassignment revokes stale distributed tokens", async () => {
  const f = await fixture(); await f.share(); const lease = await f.prepare();
  writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), { knowledgeId: "docs", label: "Docs", source: { accountId: f.caller }, kbIds: ["manual"], groupIds: [f.group.groupId] }));
  expect((await document(lease.grant, "p:docs/manual")).error).toBeDefined();
});
test("source reassignment plus reconcile suppresses an identical in-flight response", async () => {
  const f = await fixture(["p:docs/manual"]); await f.share();
  const replacement = (await f.accounts.register({ username: "replacement", password: "a-secure-password" })).user.userId;
  f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.caller, replacement]);
  f.endpoint(prepareAccountTenant(f.paths, replacement).paths.root, f.ownerServer.url, ownerToken);
  await f.provisioner.reconcile();
  const lease = await f.prepare(), started = deferred(), released = deferred();
  f.ownerServer.block(async () => { started.resolve(); await released.promise; });
  const pending = document(lease.grant, "p:docs/manual"); await started.promise;
  await f.share(["manual"], replacement, f.ownerServer.url);
  released.resolve();
  const result = await pending;
  expect(result.error).toBeDefined();
  expect(JSON.stringify(result)).not.toContain("protected document");
});

test("endpoint replacement while reading suppresses the response", async () => {
  const f = await fixture(), lease = await f.prepare(f.owner), started = deferred(), released = deferred();
  f.ownerServer.block(async () => { started.resolve(); await released.promise; }); const pending = document(lease.grant, "manual"); await started.promise;
  f.endpoint(f.ownerPaths.root, f.callerServer.url, callerToken); released.resolve(); expect((await pending).error).toBeDefined();
});
test("binding removal and Agent disablement revoke captured revision", async () => {
  const f = await fixture(); await f.share(); const first = await f.prepare();
  const updated = f.registry.updateAgent(f.agent.agentId, f.agent.revision, { knowloomKbs: ["other"] }); expect((await rpc(first.grant)).error).toBeDefined();
  f.registry.updateAgent(f.agent.agentId, updated.revision, { knowloomKbs: ["manual"] }); const second = await f.prepare();
  f.registry.setAgentEnabled(f.agent.agentId, false, updated.revision + 1); expect((await rpc(second.grant)).error).toBeDefined();
});
test("a new lease cannot widen an old lease or accept its token", async () => {
  const f = await fixture(), first = await f.prepare(f.owner);
  const next = f.registry.updateAgent(f.agent.agentId, f.agent.revision, { knowloomKbs: ["manual", "other"] }); f.agent.revision = next.revision;
  const second = await f.prepare(f.owner, ["manual", "other"]);
  expect(rows(await rpc(first.grant)).map(row => row.kb_id)).toEqual(["manual"]); expect(rows(await rpc(second.grant)).map(row => row.kb_id).sort()).toEqual(["manual", "other"]);
  expect((await rpc({ ...second.grant, token: first.grant.token })).error).toBeDefined();
});
test("beforeAccess completes before protected upstream reads", async () => {
  const f = await fixture(), started = deferred(), released = deferred();
  const lease = await f.prepare(f.owner, ["manual"], async () => { started.resolve(); await released.promise; }); const pending = document(lease.grant, "manual"); await started.promise;
  expect(f.ownerServer.accesses()).toBe(0); released.resolve(); expect((await pending).result).toBeDefined();
});
test("beforeAccess reports the requested (Agent-bound) KB ids, also when the grant ref is a provision", async () => {
  const f = await fixture(); await f.share();
  const seen: Array<readonly string[] | null> = [];
  const lease = await f.prepare(f.caller, ["manual"], access => { seen.push(access.kbIds); });
  expect(lease.grant.kbIds).toEqual(["p:docs/manual"]);
  await document(lease.grant, "p:docs/manual"); await rpc(lease.grant);
  expect(seen.length).toBeGreaterThanOrEqual(2);
  expect(seen.every(ids => ids !== null && ids.length === 1 && ids[0] === "manual")).toBe(true);
});
test("task cancellation and disabled caller deny live endpoints", async () => {
  const f = await fixture(), lease = await f.prepare(f.owner); f.stop(); expect((await rpc(lease.grant)).error).toBeDefined();
  const g = await fixture(), other = await g.prepare(g.owner); g.accounts.setUserEnabled(g.owner, false); expect((await rpc(other.grant)).error).toBeDefined();
});
test("close retires listener and removes per-task tokens during stalled request", async () => {
  const f = await fixture(), lease = await f.prepare(f.owner), started = deferred(), released = deferred();
  f.ownerServer.block(async () => { started.resolve(); await released.promise; }); const pending = document(lease.grant, "manual").catch(() => ({ error: "closed" })); await started.promise;
  await lease.close(); released.resolve(); expect((await pending).error).toBeDefined(); await expect(rpc(lease.grant)).rejects.toThrow();
  expect(readdirSync(f.ownerPaths.root, { recursive: true }).filter(path => String(path).endsWith("knowledge-scope-grants.sqlite3"))).toEqual([]);
});


test("fresh admission rejects a same-ID provision's stale token after source reassignment", async () => {
  const f = await fixture(["p:docs/manual"]); await f.share();
  writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), {
    knowledgeId: "docs", label: "Docs", source: { accountId: f.caller }, kbIds: ["manual"], groupIds: [f.group.groupId],
  }));
  await expect(f.prepare()).rejects.toThrow("personal_knowledge_not_entitled");
  expect(f.ownerServer.accesses() + f.callerServer.accesses()).toBe(0);
});

test("unobserved group remove/restore cannot revive a response in flight", async () => {
  const f = await fixture(); await f.share(); const lease = await f.prepare(), started = deferred(), released = deferred();
  f.ownerServer.block(async () => { started.resolve(); await released.promise; });
  const pending = document(lease.grant, "p:docs/manual"); await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []);
  f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.caller]);
  released.resolve(); expect((await pending).error).toBeDefined();
});

test("unobserved endpoint replacement and restoration cannot revive an in-flight response", async () => {
  const f = await fixture(), lease = await f.prepare(f.owner), started = deferred(), released = deferred();
  f.ownerServer.block(async () => { started.resolve(); await released.promise; });
  const pending = document(lease.grant, "manual"); await started.promise;
  f.endpoint(f.ownerPaths.root, f.callerServer.url, callerToken);
  f.endpoint(f.ownerPaths.root, f.ownerServer.url, ownerToken);
  released.resolve(); expect((await pending).error).toBeDefined();
});

test("failed privacy marking refuses protected upstream access", async () => {
  const f = await fixture(), lease = await f.prepare(f.owner, ["manual"], () => { throw new Error("privacy marking unavailable"); });
  expect((await document(lease.grant, "manual")).error).toBeDefined();
  expect(f.ownerServer.accesses()).toBe(0);
});


test("missing self source and missing Agent have distinct bounded admission errors", async () => {
  const f = await fixture(); rmSync(join(f.ownerPaths.root, "knowloom", "endpoint.json"));
  await expect(f.prepare(f.owner)).rejects.toThrow("personal_knowledge_source_unavailable");
  f.agent.agentId = "missing-agent";
  await expect(f.prepare(f.owner)).rejects.toThrow("personal_knowledge_agent_unavailable");
});

test("revoking only the Agent-use grant leaves KB provision intact but retires the personal lease", async () => {
  const f = await fixture(); await f.share(); const lease = await f.prepare();
  f.accounts.setGroupAgents(f.group.groupId, []);
  expect((await document(lease.grant, "p:docs/manual")).error).toBeDefined();
  await expect(f.prepare()).rejects.toThrow("personal_knowledge_agent_unavailable");
});


test.each(["direct", "group"] as const)("platform %s knowledge is scoped to the active installation and revokes on unbind", async conversationKind => {
  const f = await fixture();
  const platformId = "00000000-0000-4000-8000-000000000000";
  writeSettings(f.paths, { knowloomMcpUrl: "" });
  f.endpoint(f.root, f.ownerServer.url, ownerToken);
  const agent = f.platform.createAgent({ displayName: "Platform helper", modelId: "local:model", knowloomKbs: ["manual"] });
  f.platform.createConnection({ connectionId: "platform-bot", displayName: "Bot", clientId: "app", robotCode: "robot", secretRef: "test", secretGeneration: 1 });
  f.platform.discover({ provider: "dingtalk", connectionId: "platform-bot", conversationId: "chat", conversationKind, displayName: "Chat", seenAt: 1 });
  const installation = f.platform.bindGroup("platform-bot", "chat", agent.agentId, null);
  const input = { platformPaths: f.paths, userId: f.caller, agent: { ownerAccountId: platformId, agentId: agent.agentId, revision: agent.revision }, requestedKbIds: ["manual"], isLive: () => true, beforeAccess: () => {},
    platformChannel: () => ({ installationId: installation.installationId, connectionId: "platform-bot", conversationId: "chat" }) };
  const lease = await preparePersonalKnowledge(input); cleanups.push(() => lease.close());
  const result = await rpc(lease.grant); expect(result).toHaveProperty("result");
  expect(rows(result).map(row => row.kb_id)).toEqual(["manual"]);
  expect((await document(lease.grant, "other")).error).toBeDefined();
  await expect(preparePersonalKnowledge({ ...input, platformChannel: undefined })).rejects.toThrow("personal_knowledge_agent_unavailable");
  await expect(preparePersonalKnowledge({ ...input, requestedKbIds: ["other"] })).rejects.toThrow("personal_knowledge_binding_changed");
  f.platform.unbindInstallation(installation.installationId, installation.revision);
  expect((await rpc(lease.grant)).error).toBeDefined();
});

test("p:platform is denied without an explicit current provision", async () => {
  const f = await fixture(["p:platform/manual"]);
  writeSharedProvisionsRoot(f.callerPaths.root, { ...readSharedProvisionsRoot(f.callerPaths.root), knowledge: [
    { knowledgeId: "platform", label: "Legacy platform", url: f.ownerServer.url, token: sharedToken, kbIds: ["manual"] },
  ] });
  await expect(f.prepare()).rejects.toThrow("personal_knowledge_not_entitled");
  expect(f.ownerServer.accesses() + f.callerServer.accesses()).toBe(0);
});

test("a source change after response headers but before the body completes suppresses the old document", async () => {
  const f = await fixture(["p:docs/manual"]);
  await f.share();
  const started = deferred(), released = deferred();
  f.ownerServer.streamNext(text => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: "body", result: { content: [{ type: "text", text }] } })));
        started.resolve();
        void released.promise.then(() => controller.close());
      },
    });
    return new Response(stream, { headers: { "content-type": "application/json" } });
  });
  const lease = await f.prepare();
  const pending = document(lease.grant, "p:docs/manual"); await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []);
  released.resolve();
  const result = await pending;
  expect(result.error).toBeDefined();
  expect(JSON.stringify(result)).not.toContain("protected document");
});

test("an older entitlement refresh cannot overwrite a newer snapshot or retire the valid lease", async () => {
  const f = await fixture(["p:docs/manual"]); await f.share(); const lease = await f.prepare();
  const started = deferred(), release = deferred();
  f.gateSnapshots((call, pending) => {
    if (call !== 1) return pending;
    return (async () => {
      const snapshot = await pending; started.resolve(); await release.promise;
      return { ...snapshot, status: "partial", entitlements: [], version: `stale-${snapshot.version}` };
    })();
  });
  const stale = document(lease.grant, "p:docs/manual"); await started.promise;
  expect((await document(lease.grant, "p:docs/manual")).result).toBeDefined();
  release.resolve(); expect((await stale).error).toBeDefined();
  expect((await document(lease.grant, "p:docs/manual")).result).toBeDefined();
  f.gateSnapshots(null);
});

test("an older entitlement refresh rejection cannot retire a newer valid lease", async () => {
  const f = await fixture(["p:docs/manual"]); await f.share(); const lease = await f.prepare();
  const started = deferred(), release = deferred();
  f.gateSnapshots((call, pending) => {
    if (call !== 1) return pending;
    void pending.catch(() => {});
    return (async () => { started.resolve(); await release.promise; throw new Error("stale snapshot failure"); })();
  });
  const stale = document(lease.grant, "p:docs/manual"); await started.promise;
  expect((await document(lease.grant, "p:docs/manual")).result).toBeDefined();
  release.resolve(); expect((await stale).error).toBeDefined();
  expect((await document(lease.grant, "p:docs/manual")).result).toBeDefined();
  f.gateSnapshots(null);
});

test("an explicit platform provision serves members and suppresses a response revoked in flight", async () => {
  const f = await fixture(["p:platform/manual"]);
  const provisioner = new KnowledgeProvisioner({ paths: f.paths, registry: f.platform, issuer: platformIssuer(f.ownerServer.url) });
  writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), {
    knowledgeId: "platform", label: "Platform knowledge", source: { kind: "platform" }, kbIds: ["manual"], groupIds: [f.group.groupId],
  }));
  await provisioner.reconcile();
  const authority = f.authorityFor(provisioner, platformIssuer(f.ownerServer.url));
  const current = await authority.snapshot(f.caller);
  expect(current.issues).toEqual([]);
  expect(current.status).toBe("ready");
  expect(current.sourceVersions["p:platform"]).toBeString();
  const lease = await preparePersonalKnowledge({ platformPaths: f.paths, userId: f.caller, agent: f.agent,
    requestedKbIds: ["p:platform/manual"], isLive: () => true, beforeAccess: () => {}, authority });
  cleanups.push(() => lease.close());
  expect(lease.grant.token).not.toBe(ownerToken);
  expect((await document(lease.grant, "p:platform/manual")).result?.content[0]?.text).toContain("owner manual");
  const started = deferred(), released = deferred();
  f.ownerServer.block(async () => { started.resolve(); await released.promise; });
  const pending = document(lease.grant, "p:platform/manual"); await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []); released.resolve();
  const result = await pending;
  expect(result.error).toBeDefined();
  expect(JSON.stringify(result)).not.toContain("protected document");
});

test("a platform provision does not extend to a non-member who can otherwise use the Agent", async () => {
  const f = await fixture(["p:platform/manual"]);
  const outsider = (await f.accounts.register({ username: "outsider", password: "a-secure-password" })).user.userId;
  const agentGroup = f.accounts.createGroup({ name: "Agent only" });
  f.accounts.setGroupMembers(agentGroup.groupId, [outsider]); f.accounts.setGroupAgents(agentGroup.groupId, [f.agent]);
  const provisioner = new KnowledgeProvisioner({ paths: f.paths, registry: f.platform, issuer: platformIssuer(f.ownerServer.url) });
  writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), {
    knowledgeId: "platform", label: "Platform knowledge", source: { kind: "platform" }, kbIds: ["manual"], groupIds: [f.group.groupId],
  }));
  await provisioner.reconcile();
  await expect(preparePersonalKnowledge({ platformPaths: f.paths, userId: outsider, agent: f.agent,
    requestedKbIds: ["p:platform/manual"], isLive: () => true, beforeAccess: () => {},
    authority: f.authorityFor(provisioner, platformIssuer(f.ownerServer.url)) })).rejects.toThrow("personal_knowledge_not_entitled");
  expect(f.ownerServer.accesses() + f.callerServer.accesses()).toBe(0);
});

test("a same-ID account provision cannot be reinterpreted as a platform source", async () => {
  const f = await fixture(["p:platform/manual"]);
  const accountProvisioner = new KnowledgeProvisioner({ paths: f.paths, registry: f.platform, issue: async () => sharedToken, revoke: async () => true });
  writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), {
    knowledgeId: "platform", label: "Account knowledge", source: { accountId: f.owner }, kbIds: ["manual"], groupIds: [f.group.groupId],
  }));
  await accountProvisioner.reconcile();
  writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), {
    knowledgeId: "platform", label: "Platform knowledge", source: { kind: "platform" }, kbIds: ["manual"], groupIds: [f.group.groupId],
  }));
  const before = f.ownerServer.accesses() + f.callerServer.accesses();
  await expect(preparePersonalKnowledge({ platformPaths: f.paths, userId: f.caller, agent: f.agent,
    requestedKbIds: ["p:platform/manual"], isLive: () => true, beforeAccess: () => {},
    authority: f.authorityFor(accountProvisioner, f.issuer) })).rejects.toThrow("personal_knowledge_source_unavailable");
  expect(f.ownerServer.accesses() + f.callerServer.accesses()).toBe(before);
});
