import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import {
  readProvisionsRoot,
  readSharedProvisionsRoot,
  withKnowledgeProvision,
  writeProvisionsRoot,
  writeProvisionsStateRoot,
  writeSharedProvisionsRoot,
} from "../src/config/provisions.ts";
import { listVisibleKnowledge, queryVisibleKnowledge } from "../src/knowledge/knowledge-visible-api.ts";
import { KnowledgeEntitlementAuthority } from "../src/knowledge/knowledge-entitlement-authority.ts";
import { KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import { readTenantKnowLoomEndpoint } from "../src/knowledge/endpoint.ts";
import { KNOWLEDGE_STATE_FILE } from "../src/knowledge/knowledge-provision-state.ts";
import type { KnowledgeProvisionIssuer } from "../src/knowledge/supervise-client.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const ownerToken = `OWNER-${"a".repeat(40)}`;
const callerToken = `CALLER-${"b".repeat(40)}`;
const sharedToken = `SHARED-${"c".repeat(40)}`;
const staleToken = `STALE-${"d".repeat(40)}`;

function upstream(label: string, tokens: readonly string[]) {
  let beforeList = async () => {}, beforeQuery = async () => {};
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (!tokens.includes((request.headers.get("authorization") ?? "").slice(7))) return new Response("denied", { status: 401 });
    const body = await request.json() as { id?: string; method: string; params?: { name: string; arguments: { kb?: string } } };
    if (body.id === undefined) return new Response(null, { status: 202 });
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: label, version: "1" },
    } });
    if (body.params?.name === "list_kbs") await beforeList();
    else await beforeQuery();
    const text = body.params?.name === "list_kbs"
      ? `| Name | KB ID | State | Queryable | Documents | Recipe | Path |\n| --- | --- | --- | --- | --- | --- | --- |\n| ${label} manual | manual | ready | yes | 1 | default | /manual |`
      : `${label} protected answer`;
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  } });
  cleanups.push(() => server.stop(true));
  return {
    url: `http://127.0.0.1:${server.port}/mcp/`,
    blockList: (fn: () => Promise<void>) => { beforeList = fn; },
    blockQuery: (fn: () => Promise<void>) => { beforeQuery = fn; },
  };
}

function endpoint(root: string, url: string, token: string) {
  mkdirSync(join(root, "knowloom"), { recursive: true });
  writeFileSync(join(root, "knowloom", "endpoint.json"), JSON.stringify({ schema: "voxloom.knowloom.endpoint.v1", url, token }));
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-visible-kb-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {}), platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const owner = (await accounts.register({ username: "owner", password: "a-secure-password" })).user.userId;
  const callerRegistration = await accounts.register({ username: "caller", password: "a-secure-password" });
  const caller = callerRegistration.user.userId, callerSession = callerRegistration.sessionToken;
  const group = accounts.createGroup({ name: "Readers" });
  accounts.setGroupMembers(group.groupId, [owner, caller]);
  const ownerPaths = prepareAccountTenant(paths, owner).paths, callerPaths = prepareAccountTenant(paths, caller).paths;
  const ownerServer = upstream("owner", [ownerToken, sharedToken]), callerServer = upstream("caller", [callerToken]);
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
  const authority = new KnowledgeEntitlementAuthority({ paths, registry: platform, issuer, entitlements: accountId => provisioner.entitlements(accountId) });
  const context = () => ({ paths: callerPaths, credentials: CredentialStore.open(callerPaths.credentialsFile), host: {
    userId: caller, snapshot: () => authority.snapshot(caller),
  } });
  const share = async (sourceAccountId = owner) => {
    writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), {
      knowledgeId: "docs", label: "Docs", source: { accountId: sourceAccountId }, kbIds: ["manual"], groupIds: [group.groupId],
    }));
    await provisioner.reconcile();
  };
  return { root, paths, platform, accounts, owner, caller, group, ownerPaths, callerPaths, callerSession, ownerServer, callerServer, provisioner, authority, issuer, context, share };
}

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };

test("visible list and query require live entitlements rather than a cached tenant p row", async () => {
  const f = await fixture();
  writeSharedProvisionsRoot(f.callerPaths.root, { ...readSharedProvisionsRoot(f.callerPaths.root), knowledge: [
    { knowledgeId: "docs", label: "Stale docs", url: f.ownerServer.url, token: staleToken, kbIds: ["manual"] },
  ] });
  const initial = await listVisibleKnowledge(f.context());
  expect(initial.kbs.filter(kb => kb.sourceId === "p:docs")).toEqual([]);
  expect(initial.sources.some(source => source.sourceId === "p:docs")).toBe(false);
  await expect(queryVisibleKnowledge(f.context(), "p:docs/manual", "question")).rejects.toThrow("not visible");

  await f.share();
  const listed = await listVisibleKnowledge(f.context());
  expect(listed.kbs).toContainEqual(expect.objectContaining({ ref: "p:docs/manual", source: "provisioned" }));
  expect((await queryVisibleKnowledge(f.context(), "p:docs/manual", "question")).text).toContain("owner protected answer");
});

test("AdminService validates only newly added refs against live entitlements and retains an old revoked ref", async () => {
  const f = await fixture();
  const tenant = Registry.open(f.callerPaths.registryDb); cleanups.push(() => tenant.close());
  const credentials = CredentialStore.open(f.callerPaths.credentialsFile);
  const service = new AdminService({ registry: tenant, workspaces: new WorkspaceManager(f.callerPaths.workspacesDir), credentials,
    paths: f.callerPaths, knowledgeEntitlements: () => f.provisioner.entitlements(f.caller) });
  writeSharedProvisionsRoot(f.callerPaths.root, { ...readSharedProvisionsRoot(f.callerPaths.root), knowledge: [
    { knowledgeId: "docs", label: "Stale docs", url: f.ownerServer.url, token: staleToken, kbIds: ["manual", "other"] },
  ] });
  expect(() => service.createAgent({ displayName: "Denied", modelId: "local:model", knowloomKbs: ["p:docs/manual"] })).toThrow("not available");
  await f.share();
  expect(f.provisioner.entitlements(f.caller).map(entry => ({ knowledgeId: entry.knowledgeId, kbIds: entry.kbIds }))).toEqual([{ knowledgeId: "docs", kbIds: ["manual"] }]);
  const agent = service.createAgent({ displayName: "Allowed", modelId: "local:model", knowloomKbs: ["p:docs/manual"] });
  f.accounts.setGroupMembers(f.group.groupId, []);
  const edited = service.updateAgent(agent.agentId, agent.revision, { displayName: "Still present" });
  expect(edited.knowloomKbs).toEqual(["p:docs/manual"]);
  expect(() => service.updateAgent(agent.agentId, edited.revision, { knowloomKbs: ["p:docs/manual", "p:docs/other"] })).toThrow("not available");
  expect(service.agent(agent.agentId).knowloomKbs).toEqual(["p:docs/manual"]);
});

test("root console validates new p refs and assistant catalog with live authority instead of the worker cache", async () => {
  const f = await fixture(); await f.share();
  let workerCalls = 0, assistantPrompt = "";
  const host = await startAdminConsole({
    paths: f.paths,
    port: 0,
    token: "operator-token-for-test",
    personalRehearsal: true,
    knowledgeIssuer: f.issuer,
    runtimeConfig: async () => ({ config: { catalog: { "local:model": { label: "Local" } } } }),
    agentAssistant: { complete: async input => { assistantPrompt = input.message; return JSON.stringify({ reply: "ok" }); } },
    accountWorkers: {
      ensure: async () => { workerCalls++; throw new Error("knowledge writes must stay on the live root"); },
      reconcile: async () => {}, close: async () => {},
    },
  });
  cleanups.push(() => host.stop());
  const call = (path: string, body: unknown) => fetch(`${host.origin}/api/admin/v1/${path}`, {
    method: "POST",
    headers: {
      cookie: `voxloom_session=${f.callerSession}`,
      "x-voxloom-account-id": f.caller,
      origin: host.origin,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const created = await call("agents", { displayName: "Live", modelId: "local:model", knowloomKbs: ["p:docs/manual"] });
  expect(created.status).toBe(201);
  const agent = await created.json() as { agentId: string; revision: number; knowloomKbs: string[] };
  expect(agent.knowloomKbs).toEqual(["p:docs/manual"]);
  expect(JSON.stringify(agent)).not.toContain(sharedToken);
  expect(JSON.stringify(agent)).not.toContain(f.ownerServer.url);
  const denied = await call("agents", { displayName: "Denied", modelId: "local:model", knowloomKbs: ["p:docs/other"] });
  expect(denied.status).toBe(400);
  const assisted = await call(`agents/${agent.agentId}/assistant/message`, { expectedRevision: agent.revision, messages: [], message: "catalog" });
  expect(assisted.status).toBe(200);
  expect(assistantPrompt).toContain("p:docs/manual");
  expect(assistantPrompt).not.toContain(sharedToken);
  expect(assistantPrompt).not.toContain(f.ownerServer.url);
  f.accounts.setGroupMembers(f.group.groupId, []);
  await f.provisioner.reconcile();
  const revoked = await call("agents", { displayName: "Revoked", modelId: "local:model", knowloomKbs: ["p:docs/manual"] });
  expect(revoked.status).toBe(400);
  expect(workerCalls).toBe(0);
});

test("root console refreshes entitlement after the default-model await before creating an Agent", async () => {
  const f = await fixture(); await f.share();
  const started = deferred(), release = deferred();
  let block = false;
  const { buildExecutorModelConfig } = await import("../src/executor/link-server.ts");
  const host = await startAdminConsole({
    paths: f.paths, port: 0, token: "operator-token-for-test", personalRehearsal: true, knowledgeIssuer: f.issuer,
    runtimeConfig: async () => {
      if (block) { started.resolve(); await release.promise; }
      return { config: modelConfig };
    },
    accountWorkers: { ensure: async () => { throw new Error("knowledge writes must stay on the live root"); }, reconcile: async () => {}, close: async () => {} },
  });
  cleanups.push(() => host.stop());
  writeProvisionsRoot(f.root, { ...readProvisionsRoot(f.root), defaultModel: { providerId: "shared", model: "gpt-a" }, providers: [{
    providerId: "shared", label: "Shared", baseUrl: "https://example.invalid/v1", apiKey: "", apiFormat: "openai", models: ["gpt-a"], sharedModels: ["gpt-a"],
  }] });
  writeSharedProvisionsRoot(f.callerPaths.root, { ...readSharedProvisionsRoot(f.callerPaths.root), defaultModel: { providerId: "shared", model: "gpt-a" }, providers: [{
    providerId: "shared", label: "Shared", apiFormat: "openai", models: ["gpt-a"],
  }] });
  writeProvisionsStateRoot(f.callerPaths.root, {
    digest: "fixture", appliedAt: new Date().toISOString(), errors: [], channels: {},
    providers: { shared: { digest: "fixture", models: ["gpt-a"], runtimeProviderId: "shared", modelIds: { "gpt-a": "shared.gpt-a" } } },
  });
  const modelConfig = buildExecutorModelConfig(f.paths.root).runtimeModels;
  const { applyAgentModelDefault } = await import("../src/admin/agent-model-defaults.ts");
  const probe = await applyAgentModelDefault({}, { provisionsRoot: f.callerPaths.root, loadCatalog: async () => modelConfig });
  expect(probe).toMatchObject({ ok: true, modelSource: "platform_default", effectiveModelId: "shared.gpt-a" });
  block = true;
  const pending = fetch(`${host.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: { cookie: `voxloom_session=${f.callerSession}`, "x-voxloom-account-id": f.caller, origin: host.origin, "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Revoked during model wait", knowloomKbs: ["p:docs/manual"] }),
  });
  await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []);
  await f.provisioner.reconcile();
  release.resolve();
  const response = await pending;
  expect(response.status).toBe(400);
  const tenant = Registry.open(f.callerPaths.registryDb); cleanups.push(() => tenant.close());
  expect(tenant.listAgents().some(agent => agent.displayName === "Revoked during model wait")).toBe(false);
});

test.each(["assistant/apply", "owner-apply", "self-apply", "restore"] as const)("root %s refreshes a stale entitlement before writing", async route => {
  const f = await fixture(); await f.share();
  const host = await startAdminConsole({
    paths: f.paths, port: 0, token: "operator-token-for-test", personalRehearsal: true, knowledgeIssuer: f.issuer,
    runtimeConfig: async () => ({ config: { catalog: { "local:model": { label: "Local" } } } }),
    accountWorkers: { ensure: async () => { throw new Error("knowledge writes must stay on the live root"); }, reconcile: async () => {}, close: async () => {} },
  });
  cleanups.push(() => host.stop());
  const headers = { cookie: `voxloom_session=${f.callerSession}`, "x-voxloom-account-id": f.caller, origin: host.origin, "content-type": "application/json" };
  const write = async (path: string, body: unknown, method = "POST") => fetch(`${host.origin}/api/admin/v1/${path}`, { method, headers, body: JSON.stringify(body) });
  const created = await write("agents", { displayName: "Delayed body", modelId: "local:model", knowloomKbs: ["p:docs/manual"] });
  expect(created.status).toBe(201); const agent = await created.json() as { agentId: string };
  expect((await write(`agents/${agent.agentId}`, { expectedRevision: 1, knowloomKbs: [] }, "PATCH")).status).toBe(200);
  const body = route === "restore"
    ? { revision: 1, expectedRevision: 2, acknowledged: ["knowloomKbs+:p:docs/manual"] }
    : { expectedRevision: 2, patch: { knowloomKbs: ["p:docs/manual"] }, acknowledged: ["knowloomKbs+:p:docs/manual"], ...(route === "assistant/apply" ? { source: "assistant" } : route === "self-apply" ? { actor: "owner", dryRun: false } : { dryRun: false }) };

  // accountAdminFor has already captured its valid snapshot when this method is
  // invoked. Revoke inside the write-refresh seam, then let the real refresh read.
  const originalRefresh = AdminService.prototype.refreshKnowledgeEntitlements; let refreshes = 0;
  AdminService.prototype.refreshKnowledgeEntitlements = async function () {
    refreshes++;
    f.accounts.setGroupMembers(f.group.groupId, []); await f.provisioner.reconcile();
    return originalRefresh.call(this);
  };
  cleanups.push(() => { AdminService.prototype.refreshKnowledgeEntitlements = originalRefresh; });
  const response = await write(`agents/${agent.agentId}/${route}`, body);
  expect(refreshes).toBe(1); expect(response.status).toBe(400);
  const tenant = Registry.open(f.callerPaths.registryDb); cleanups.push(() => tenant.close());
  expect(tenant.getAgent(agent.agentId)).toMatchObject({ revision: 2, knowloomKbs: [] });
});

test("root skills/apply refreshes and validates knowledge in the same final commit", async () => {
  const f = await fixture(); await f.share();
  const runtimeConfig = async () => ({ config: { catalog: { "local:model": { label: "Local" } } } });
  const leaf = await startAdminConsole({ paths: f.callerPaths, port: 0, token: "worker-token-123456", accountWorker: true, runtimeConfig });
  cleanups.push(() => leaf.stop());
  const host = await startAdminConsole({ paths: f.paths, port: 0, token: "operator-token-for-test", personalRehearsal: true, knowledgeIssuer: f.issuer, runtimeConfig,
    accountWorkers: { ensure: async () => leaf, reconcile: async () => {}, close: async () => {} } });
  cleanups.push(() => host.stop());
  const headers = { cookie: `voxloom_session=${f.callerSession}`, "x-voxloom-account-id": f.caller, origin: host.origin, "content-type": "application/json" };
  const write = async (path: string, body: unknown, method = "POST") => fetch(`${host.origin}/api/admin/v1/${path}`, { method, headers, body: JSON.stringify(body) });
  const created = await write("agents", { displayName: "Skill knowledge", modelId: "local:model", knowloomKbs: ["p:docs/manual"] });
  expect(created.status).toBe(201); const agent = await created.json() as { agentId: string };
  expect((await write(`agents/${agent.agentId}`, { expectedRevision: 1, knowloomKbs: [] }, "PATCH")).status).toBe(200);
  const originalRefresh = AdminService.prototype.refreshKnowledgeEntitlements; let refreshes = 0;
  AdminService.prototype.refreshKnowledgeEntitlements = async function () {
    refreshes++; f.accounts.setGroupMembers(f.group.groupId, []); await f.provisioner.reconcile();
    return originalRefresh.call(this);
  };
  cleanups.push(() => { AdminService.prototype.refreshKnowledgeEntitlements = originalRefresh; });
  const response = await write(`agents/${agent.agentId}/skills/apply`, { expectedRevision: 2, sources: [], retained: [],
    agentPatch: { knowloomKbs: ["p:docs/manual"] }, acknowledged: ["knowloomKbs+:p:docs/manual"] });
  expect(refreshes).toBe(1); expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: "knowledge_source_unknown", selectionChanged: false });
  const tenant = Registry.open(f.callerPaths.registryDb); cleanups.push(() => tenant.close());
  expect(tenant.getAgent(agent.agentId)).toMatchObject({ revision: 2, knowloomKbs: [] });
});

test("visible catalog cannot revive a response after an unobserved group remove and restore", async () => {
  const f = await fixture(); await f.share();
  const started = deferred(), released = deferred();
  f.ownerServer.blockList(async () => { started.resolve(); await released.promise; });
  const pending = listVisibleKnowledge(f.context()); await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []);
  f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.caller]);
  released.resolve();
  await expect(pending).rejects.toThrow("knowledge authorization changed");
});

test("visible catalog drops an identical entitlement when its issuance generation changes", async () => {
  const f = await fixture(); await f.share();
  const started = deferred(), released = deferred();
  f.ownerServer.blockList(async () => { started.resolve(); await released.promise; });
  const pending = listVisibleKnowledge(f.context()); await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []);
  await f.provisioner.reconcile();
  f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.caller]);
  await f.provisioner.reconcile();
  released.resolve();
  await expect(pending).rejects.toThrow("knowledge authorization changed");
});

test("visible list and query discard identical responses after source reassignment and reconcile", async () => {
  for (const operation of ["list", "query"] as const) {
    const f = await fixture(); await f.share();
    const replacement = (await f.accounts.register({ username: `replacement-${operation}`, password: "a-secure-password" })).user.userId;
    f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.caller, replacement]);
    const replacementPaths = prepareAccountTenant(f.paths, replacement).paths;
    endpoint(replacementPaths.root, f.ownerServer.url, ownerToken);
    await f.provisioner.reconcile();
    const started = deferred(), released = deferred();
    if (operation === "list") f.ownerServer.blockList(async () => { started.resolve(); await released.promise; });
    else f.ownerServer.blockQuery(async () => { started.resolve(); await released.promise; });
    const pending = operation === "list"
      ? listVisibleKnowledge(f.context())
      : queryVisibleKnowledge(f.context(), "p:docs/manual", "question");
    await started.promise;
    await f.share(replacement);
    released.resolve();
    await expect(pending, operation).rejects.toThrow("knowledge authorization changed");
  }
});

test("visible catalog never converts root configuration or state failures to an empty catalog", async () => {
  for (const file of ["provisions.json", KNOWLEDGE_STATE_FILE]) {
    const f = await fixture(); await f.share();
    writeFileSync(join(f.root, file), "{");
    await expect(listVisibleKnowledge(f.context()), file).rejects.toThrow();
    await expect(queryVisibleKnowledge(f.context(), "p:docs/manual", "question"), file).rejects.toThrow();
  }
});

test("visible query discards a protected response when its provision is revoked or reassigned while awaited", async () => {
  for (const change of ["revoke", "reassign"] as const) {
    const f = await fixture(); await f.share();
    const started = deferred(), released = deferred();
    f.ownerServer.blockQuery(async () => { started.resolve(); await released.promise; });
    const pending = queryVisibleKnowledge(f.context(), "p:docs/manual", "question"); await started.promise;
    if (change === "revoke") f.accounts.setGroupMembers(f.group.groupId, []);
    else writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), {
      knowledgeId: "docs", label: "Reassigned", source: { accountId: f.caller }, kbIds: ["manual"], groupIds: [f.group.groupId],
    }));
    released.resolve();
    let failure: unknown;
    try { await pending; } catch (error) { failure = error; }
    expect(failure, change).toBeDefined();
    expect(JSON.stringify(failure)).not.toContain("protected answer");
  }
});
