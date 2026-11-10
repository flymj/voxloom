import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { fetchDirectLoopback } from "@aerie/agent-core";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { attachTwinInstanceKnowledgeContext, createTwinInstanceKnowledgeReader } from "../src/accounts/personal-tools/digital-twin/knowledge-context-host.ts";
import { createTwinKnowledgeAdmissionSnapshot } from "../src/accounts/personal-tools/digital-twin/knowledge-admission.ts";
import type { TwinGroupKnowledgeGrant, TwinKnowledgeSelection } from "../src/accounts/personal-tools/digital-twin/model.ts";
import { personalWorkspaceScope } from "../src/accounts/personal-tools/workspace-scope.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot, withKnowledgeProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { handleKnowledgeAdminRequest } from "../src/knowledge/knowledge-admin-api.ts";
import { KnowledgeEntitlementAuthority } from "../src/knowledge/knowledge-entitlement-authority.ts";
import { KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import { listVisibleKnowledge, queryVisibleKnowledge } from "../src/knowledge/knowledge-visible-api.ts";
import { preparePersonalKnowledge, type PersonalKnowledgeGrant } from "../src/knowledge/personal-knowledge.ts";
import type { KnowledgeProvisionIssuer, KnowledgeTokenAuthority } from "../src/knowledge/supervise-client.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const A = "manual", B = "p:docs/manual", C = "p:docs/special", D = "p:docs/updates";
const sourceToken = `SOURCE-${"a".repeat(40)}`, selfToken = `SELF-${"b".repeat(40)}`, sharedToken = `SHARED-${"c".repeat(40)}`;
const sourceText: Record<string, string> = { manual: "SHARED_MANUAL", special: "SHARED_SPECIAL", updates: "SHARED_UPDATES" };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };

type SourceName = "source" | "alice";
function upstream(name: SourceName) {
  const allowed = new Map<string, Set<string> | "*">([[name === "source" ? sourceToken : selfToken, "*"]]);
  const calls: Array<{ name: string; kb: string | null; authorization: string | null }> = [];
  let beforeGet: (() => Promise<void>) | null = null;
  const visible = (token: string, kb: string) => { const rule = allowed.get(token); return rule === "*" || rule?.has(kb) === true; };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const authorization = request.headers.get("authorization"), token = authorization?.slice(7) ?? "";
    if (!allowed.has(token)) return new Response("denied", { status: 401 });
    const body = await request.json() as { id?: string; method: string; params?: { name?: string; arguments?: { kb?: string; doc_id?: string; response_format?: string } } };
    if (body.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result });
    if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1" } });
    const tool = body.params?.name ?? "", kb = body.params?.arguments?.kb ?? null;
    calls.push({ name: tool, kb, authorization });
    if (tool === "list_kbs") {
      const ids = (name === "source" ? ["manual", "special", "updates"] : ["manual"]).filter(kbId => visible(token, kbId));
      const text = body.params?.arguments?.response_format === "json"
        ? JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: ids.map(kbId => ({
          kb_id: kbId, name: `${name} ${kbId}`, document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null,
        })) })
        : `| Name | KB ID | State | Queryable | Documents | Recipe | Path |\n| --- | --- | --- | --- | --- | --- | --- |\n${ids.map(kbId => `| ${name} ${kbId} | ${kbId} | ready | yes | 1 | default | /fixture |`).join("\n")}`;
      return reply({ content: [{ type: "text", text }] });
    }
    if (tool === "get_document" || tool === "search") {
      if (kb === null || !visible(token, kb)) return reply({ isError: true, content: [{ type: "text", text: "not visible" }] });
      if (tool === "get_document" && beforeGet) await beforeGet();
      const text = name === "source" ? sourceText[kb] : "SELF_ONLY";
      if (!text) return reply({ isError: true, content: [{ type: "text", text: "not visible" }] });
      return reply({ content: [{ type: "text", text }] });
    }
    return reply({ isError: true, content: [{ type: "text", text: "unsupported" }] });
  } });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/mcp/`, calls,
    allow: (token: string, kbIds: readonly string[]) => { allowed.set(token, new Set(kbIds)); },
    revoke: (token: string) => { allowed.delete(token); },
    blockGet: (fn: (() => Promise<void>) | null) => { beforeGet = fn; } };
}

function endpoint(root: string, url: string, token: string) {
  mkdirSync(join(root, "knowloom"), { recursive: true });
  writeFileSync(join(root, "knowloom", "endpoint.json"), JSON.stringify({ schema: "voxloom.knowloom.endpoint.v1", url, token }));
}

async function scoped(grant: PersonalKnowledgeGrant, kb: string) {
  const response = await fetchDirectLoopback(grant.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_document", arguments: { kb, doc_id: "doc" } } }) });
  if (!response.ok) throw new Error(`scoped read denied (${response.status})`);
  const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: unknown }> }; error?: unknown };
  if (body.error || !body.result || body.result.isError === true || body.result.content?.length !== 1 || typeof body.result.content[0]?.text !== "string") {
    throw new Error("scoped read denied");
  }
  return body.result.content[0].text;
}

interface FixtureOptions {
  shareKbIds?: string[];
  betaRefs?: string[];
  alphaGrant?: TwinGroupKnowledgeGrant;
  betaGrant?: TwinGroupKnowledgeGrant;
  provision?: boolean;
  issuerAvailable?: boolean;
}

async function fixture(options: FixtureOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-platform-twin-e2e-"))); cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root, {}), registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts(), register = async (username: string) => (await accounts.register({ username, password: "a-secure-password" })).user.userId;
  const source = await register("source"), alice = await register("alice"), bob = await register("bob");
  const group = accounts.createGroup({ name: "Readers" }); accounts.setGroupMembers(group.groupId, [alice]);
  const sourcePaths = prepareAccountTenant(paths, source).paths, alicePaths = prepareAccountTenant(paths, alice).paths, bobPaths = prepareAccountTenant(paths, bob).paths;
  const sourceServer = upstream("source"), aliceServer = upstream("alice");
  endpoint(sourcePaths.root, sourceServer.url, sourceToken); endpoint(alicePaths.root, aliceServer.url, selfToken);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, providers: [{
    providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture-key", apiFormat: "openai", models: ["model"], sharedModels: ["model"],
  }], channels: [] });
  const issuerState = { available: options.issuerAvailable !== false, revokeAvailable: true, generation: 1 };
  const issuances: Array<{ principal: string; token: string; kbIds: string[] }> = [], lifecycle: string[] = [];
  const issuer: KnowledgeProvisionIssuer = {
    describe: async sourceRef => {
      if (!issuerState.available || sourceRef.kind !== "account") return null;
      const mcpUrl = sourceRef.accountId === source ? sourceServer.url : aliceServer.url;
      return { source: sourceRef, authorityId: `authority-${sourceRef.accountId}-${issuerState.generation}`, issuerOrigin: "fixture-issuer", mcpUrl } satisfies KnowledgeTokenAuthority;
    },
    inspect: async () => ({ status: "unavailable" }),
    issue: async (_authority, principal, kbIds) => {
      const token = `SHARED-${issuances.length + 1}-${"c".repeat(36)}`;
      sourceServer.allow(token, kbIds); issuances.push({ principal, token, kbIds: [...kbIds] }); lifecycle.push(`issue:${principal}`);
      return token;
    },
    revoke: async (_authority, principal) => {
      lifecycle.push(`revoke:${principal}`);
      if (!issuerState.revokeAvailable) return "unavailable";
      const issued = issuances.find(item => item.principal === principal);
      if (!issued) return "absent";
      sourceServer.revoke(issued.token); return "revoked";
    },
  };
  const provisioner = new KnowledgeProvisioner({ paths, registry, issuer });
  const authority = new KnowledgeEntitlementAuthority({ paths, registry, issuer, entitlements: accountId => provisioner.entitlements(accountId) });
  const adminOptions = { registry, provisionsRoot: root, provisioner, onChanged: () => { void provisioner.reconcile(); }, authority: issuer };
  const adminCall = (request: Request) => handleKnowledgeAdminRequest(request, adminOptions);
  if (options.provision !== false) {
    const put = await adminCall(new Request("http://operator/api/admin/v1/provisions/knowledge/docs", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
      expectedRevision: 1, label: "Docs", source: { kind: "account", accountId: source }, kbIds: options.shareKbIds ?? ["manual", "special", "updates"], groupIds: [group.groupId],
    }) }));
    expect(put?.status).toBe(200); await provisioner.reconcile();
    const catalog = await adminCall(new Request(`http://operator/api/admin/v1/knowledge/catalog?source=account&accountId=${source}`));
    expect(catalog?.status).toBe(200);
  }
  const tenant = Registry.open(alicePaths.registryDb); cleanups.push(() => tenant.close());
  const credentials = CredentialStore.open(alicePaths.credentialsFile), workspaces = new WorkspaceManager(alicePaths.workspacesDir); cleanups.push(() => workspaces.close());
  const admin = new AdminService({ paths: alicePaths, registry: tenant, workspaces, credentials,
    knowledgeEntitlements: () => provisioner.entitlements(alice),
    refreshKnowledgeEntitlements: async () => (await authority.snapshot(alice)).entitlements });
  const agent = admin.createAgent({ displayName: "Twin Agent", modelId: "fixture.model", knowloomKbs: options.provision === false ? [A] : [A, B] });
  const identity = { ownerAccountId: alice, organizationId: "org", subjectId: "alice-subject", generation: 1 };
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  installBuiltinFixture(control, alice, "dws");
  const provider = control.claimProvider(alice, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(provider, attempt);
  control.activateCandidate(provider, attempt, candidate.generation, { organizationId: "org", subjectId: identity.subjectId, displayName: "Alice" }, [{ id: "dws", ready: true, reason: null }]);
  control.releaseClaim(provider);

  const runs: Array<{ refs: string[]; grant?: PersonalKnowledgeGrant; documents: string[] }> = [];
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async input => {
      const runInput = input.input as { knowloomKbs?: readonly string[] };
      const run = { refs: [...(runInput.knowloomKbs ?? [])], ...(input.knowledge ? { grant: input.knowledge } : {}), documents: [] as string[] };
      runs.push(run);
      if (input.knowledge) for (const ref of input.knowledge.kbIds) run.documents.push(await scoped(input.knowledge, ref));
      return { runRef: `run-${runs.length}`, runtimeRunId: `runtime-${runs.length}`, taskId: `runtime-task-${runs.length}` };
    },
    resumeRun: async () => ({ runtimeRunId: "runtime", taskId: "task" }), runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {}, awaitRun: async () => ({ status: "completed", resultText: "done" }), releaseRun: () => {},
  };
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, nativeCliOwner: () => alice,
    resolveAgent: () => ({ revision: agent.revision, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, executor: { mode: "local", link: () => link, boundaryVerified: () => true },
      knowledge: input => preparePersonalKnowledge({ ...input, platformPaths: paths, authority }) } });
  cleanups.push(() => service.close());
  const agents = { list: () => [{ ownerAccountId: alice, agentId: agent.agentId, revision: agent.revision, kind: "local" as const }] };
  const host = service.createTwinHost(agents, paths, { list: () => [], tools: async () => { throw new Error("not used"); } });
  cleanups.push(async () => { await host.stop(); host.close(); });
  attachTwinInstanceKnowledgeContext(host, createTwinInstanceKnowledgeReader({ platformPaths: paths, authority }));
  const instances = control.twinInstances(() => true, () => true);
  async function makeTwin(name: string, selection: TwinKnowledgeSelection, grant: TwinGroupKnowledgeGrant) {
    const created = await host.instanceHttp.create(alice, { name, agentId: agent.agentId, defaultAliases: [name.toLowerCase()] });
    const [candidateGroup] = instances.saveCandidates(alice, created.id, [{ conversationId: `room-${name}`, name: `Room ${name}` }], 1);
    const [selectedGroup] = instances.selectGroups(alice, created.id, [candidateGroup!.id], 2);
    if (!selectedGroup) throw new Error("group selection did not persist");
    const groupRow = instances.updateGroupRouting(alice, created.id, selectedGroup.id, 1, { enabled: true, hostExecutionAuthorized: true });
    const knowledge = (await host.instanceHttp.catalog(alice, created.id)).knowledge;
    expect(knowledge.catalog.status).toBe("ready");
    for (const ref of agent.knowloomKbs) expect(knowledge.catalog.kbs.map(row => row.ref)).toContain(ref);
    const plan = await host.instanceHttp.sharePlan(alice, created.id, groupRow.id, { expectedRevision: groupRow.revision, skills: [], plugins: [], mcp: [], knowledge: grant });
    await host.instanceHttp.confirmShare(alice, created.id, groupRow.id, { expectedRevision: groupRow.revision, token: plan.token });
    await host.instanceHttp.saveConfig(alice, created.id, { expectedRevision: created.revision, enabled: true, knowledge: selection });
    return { id: created.id, groupId: groupRow.id };
  }
  const alpha = await makeTwin("alpha", { mode: "inherit" }, options.alphaGrant ?? { items: [], mode: "follow_twin" });
  const beta = await makeTwin("beta", { mode: "custom", kbRefs: options.betaRefs ?? (options.provision === false ? [A] : [A, C]) }, options.betaGrant ?? { items: [], mode: "follow_twin" });
  control.setTwinKnowledgePreparer(async (account, twinId, groupId, expected) => {
    const current = instances.get(account, twinId)!, currentGroup = instances.listGroups(account, twinId).find(item => item.id === groupId)!;
    if (current.revision !== expected.configRevision || currentGroup.revision !== expected.groupRevision) throw new Error("changed");
    const view = (await host.instanceHttp.catalog(account, twinId)).knowledge;
    return createTwinKnowledgeAdmissionSnapshot({ context: view, selection: current.knowledge, grant: currentGroup.shareScope.knowledge, agentRevision: expected.agentRevision }).fingerprint;
  });
  let receipts = control.twinReceipts(() => agent.revision); const now = Date.now();
  async function run(twinId: string, messageId: string, expected: "completed" | "failed" = "completed") {
    const twin = instances.get(alice, twinId)!, groupRow = instances.listGroups(alice, twinId)[0]!, runIndex = runs.length;
    receipts.ingest(identity, { type: "message", conversationId: groupRow.conversationId, messageId, senderId: "member", text: `@${twin.name} run` }, "self", now - 3000);
    let claim: ReturnType<typeof receipts.claimNext> = null;
    for (let index = 0; index < 100 && !(claim = receipts.claimNext(alice, twinId, now)); index++) await Bun.sleep(5);
    if (!claim) throw new Error("claim did not become ready");
    let view = await service.admitDigitalTwinInstanceTask({ twinId, claim, agent: { ownerAccountId: alice, agentId: agent.agentId, revision: agent.revision } });
    let outcome = await service.channelTaskOutcome(alice, view.request.requestId);
    for (let index = 0; index < 100 && outcome.status === "running"; index++) {
      await Bun.sleep(5); view = await service.task(alice, view.request.requestId); outcome = await service.channelTaskOutcome(alice, view.request.requestId);
    }
    if (outcome.status === "running") throw new Error(`task did not settle: ${view.request.requestId}`);
    if (expected === "completed" && outcome.status !== "completed") throw new Error(`task failed: ${outcome.reason ?? outcome.status}`);
    if (expected === "failed" && outcome.status === "completed") throw new Error("task unexpectedly completed");
    if (receipts.active(alice, twinId).some(item => item.taskId === view.request.requestId)) {
      const status = outcome.status === "completed" ? "completed" as const : outcome.status === "cancelled" ? "cancelled" as const : "failed" as const;
      control.digitalTwins().recordTwinResult(view.request.requestId, status, outcome.reason, now);
      receipts.complete(alice, twinId, view.request.requestId);
    }
    service.twinAdmissionPort(alice, agents).release?.(view.request.requestId);
    return { view, outcome, run: runs.length === runIndex + 1 ? runs[runIndex] : undefined, requestId: view.request.requestId };
  }
  async function saveSelection(twinId: string, selection: TwinKnowledgeSelection) {
    const current = instances.get(alice, twinId)!;
    return host.instanceHttp.saveConfig(alice, twinId, { expectedRevision: current.revision, knowledge: selection });
  }
  async function updateAgentRefs(knowloomKbs: string[]) {
    const current = tenant.getAgent(agent.agentId)!, updated = admin.updateAgent(agent.agentId, current.revision, { knowloomKbs });
    Object.assign(agent, updated); return updated;
  }
  const visibleContext = (accountId: string, tenantPaths = accountId === alice ? alicePaths : bobPaths) => ({
    paths: tenantPaths, credentials: CredentialStore.open(tenantPaths.credentialsFile), host: { userId: accountId, snapshot: () => authority.snapshot(accountId) },
  });
  return { root, paths, registry, accounts, source, alice, bob, group, sourcePaths, alicePaths, bobPaths, sourceServer, aliceServer, provisioner, authority, issuer, issuerState, issuances, lifecycle,
    adminOptions, admin, tenant, agent, control, service, host, instances, receipts, alpha, beta, runs, run, saveSelection, updateAgentRefs, visibleContext, scoped };
}

test("authorized visibility is restricted to members and guessed refs cannot cross the boundary", async () => {
  const f = await fixture({ shareKbIds: ["manual"], betaRefs: [A] });
  const alice = await listVisibleKnowledge(f.visibleContext(f.alice));
  expect(alice.kbs.filter(row => row.sourceId === "p:docs").map(row => row.ref)).toEqual([B]);
  expect(alice.kbs.map(row => row.ref)).not.toContain(C);
  const bob = await listVisibleKnowledge(f.visibleContext(f.bob));
  expect(bob.kbs.filter(row => row.sourceId === "p:docs")).toEqual([]);
  const beforeBob = f.sourceServer.calls.length;
  await expect(queryVisibleKnowledge(f.visibleContext(f.bob), B, "secret")).rejects.toThrow(/not visible/iu);
  expect(f.sourceServer.calls).toHaveLength(beforeBob);
  const beforeAlice = f.sourceServer.calls.length;
  await expect(queryVisibleKnowledge(f.visibleContext(f.alice), C, "secret")).rejects.toThrow(/not visible/iu);
  expect(f.sourceServer.calls).toHaveLength(beforeAlice);
});

test("default inheritance retrieves the Agent's current self and shared refs through the production executor", async () => {
  const f = await fixture(), before = f.sourceServer.calls.length, result = await f.run(f.alpha.id, "inherit");
  expect(result.outcome).toMatchObject({ status: "completed", reason: null });
  expect(f.control.readRequest(f.alice, result.requestId).source.digitalTwin?.knowledge?.effectiveRefs).toEqual([A, B]); expect(result.run?.refs).toEqual([A, B]);
  expect(result.run?.documents.sort()).toEqual(["SELF_ONLY", "SHARED_MANUAL"].sort());
  const added = f.sourceServer.calls.slice(before), documents = added.filter(call => call.name === "get_document");
  expect(documents.map(call => call.kb)).toEqual(["manual"]);
  expect(documents.every(call => call.authorization === `Bearer ${f.issuances[0]!.token}`)).toBe(true);
  expect(added.every(call => call.authorization !== `Bearer ${sourceToken}`)).toBe(true);
});

test("independent customization reaches C outside Agent defaults without changing Alpha or the Agent", async () => {
  const f = await fixture();
  const alpha = await f.run(f.alpha.id, "alpha-custom"), beta = await f.run(f.beta.id, "beta-custom");
  expect(alpha.run?.refs).toEqual([A, B]); expect(beta.run?.refs).toEqual([A, C]);
  expect(beta.run?.documents.sort()).toEqual(["SELF_ONLY", "SHARED_SPECIAL"].sort());
  expect(f.tenant.getAgent(f.agent.agentId)?.knowloomKbs).toEqual([A, B]);
  expect(f.instances.get(f.alice, f.alpha.id)?.knowledge).toEqual({ mode: "inherit" });
  expect(f.instances.get(f.alice, f.beta.id)?.knowledge).toEqual({ mode: "custom", kbRefs: [A, C] });
}, 30_000);

test("custom empty dispatches no knowledge lease and never falls back to Agent defaults", async () => {
  const f = await fixture(); await f.saveSelection(f.beta.id, { mode: "custom", kbRefs: [] });
  const before = [...f.sourceServer.calls, ...f.aliceServer.calls].filter(call => call.name === "get_document").length, result = await f.run(f.beta.id, "explicit-none");
  expect(result.outcome.status).toBe("completed"); expect(result.run?.refs).toEqual([]); expect(result.run?.grant).toBeUndefined();
  expect([...f.sourceServer.calls, ...f.aliceServer.calls].filter(call => call.name === "get_document")).toHaveLength(before);
});

test("restore returns to inheritance rather than merging the old custom draft", async () => {
  const f = await fixture(); await f.run(f.beta.id, "before-restore");
  await f.saveSelection(f.beta.id, { mode: "inherit" }); const restored = await f.run(f.beta.id, "after-restore");
  expect(restored.run?.refs).toEqual([A, B]); expect(restored.run?.documents.sort()).toEqual(["SELF_ONLY", "SHARED_MANUAL"].sort());
}, 30_000);

test("Agent changes affect inherited twins only while custom selections stay independent", async () => {
  const f = await fixture(); await f.updateAgentRefs([A, D]);
  const inherited = await f.run(f.alpha.id, "agent-updated-alpha"), custom = await f.run(f.beta.id, "agent-updated-beta");
  expect(inherited.run?.refs).toEqual([A, D]); expect(inherited.run?.documents.sort()).toEqual(["SELF_ONLY", "SHARED_UPDATES"].sort());
  expect(custom.run?.refs).toEqual([A, C]); expect(custom.run?.documents.sort()).toEqual(["SELF_ONLY", "SHARED_SPECIAL"].sort());
}, 30_000);

test("legacy empty and explicit subset grants never expand to newly available KBs", async () => {
  const f = await fixture({ alphaGrant: { items: [A], mode: "subset" }, betaGrant: { items: [], mode: "subset" } });
  const subset = await f.run(f.alpha.id, "legacy-subset"), empty = await f.run(f.beta.id, "legacy-empty");
  expect(subset.run?.refs).toEqual([A]); expect(subset.run?.documents).toEqual(["SELF_ONLY"]);
  expect(empty.run?.refs).toEqual([]); expect(empty.run?.grant).toBeUndefined();
});

test("changing Agent defaults after preview rejects confirmation without writing scope", async () => {
  const f = await fixture(), group = f.instances.listGroups(f.alice, f.beta.id)[0]!;
  const plan = await f.host.instanceHttp.sharePlan(f.alice, f.beta.id, group.id, { expectedRevision: group.revision, skills: [], plugins: [], mcp: [], knowledge: { items: [], mode: "follow_twin" } });
  await f.updateAgentRefs([A, D]);
  await expect(f.host.instanceHttp.confirmShare(f.alice, f.beta.id, group.id, { expectedRevision: group.revision, token: plan.token })).rejects.toThrow();
  expect(f.instances.listGroups(f.alice, f.beta.id)[0]).toMatchObject({ revision: group.revision, shareScope: group.shareScope });
});

test("membership removal and restoration during a read suppresses the old response and lease", async () => {
  const f = await fixture(), started = deferred(), released = deferred();
  f.sourceServer.blockGet(async () => { started.resolve(); await released.promise; });
  const pending = f.run(f.alpha.id, "revoked-in-flight", "failed"); await started.promise;
  f.accounts.setGroupMembers(f.group.groupId, []); await f.provisioner.reconcile();
  f.accounts.setGroupMembers(f.group.groupId, [f.alice]); await f.provisioner.reconcile();
  released.resolve(); const result = await pending;
  expect(result.outcome.status).not.toBe("completed"); expect(result.run?.grant).toBeDefined();
  expect(result.run?.documents ?? []).not.toContain("SHARED_MANUAL");
  await expect(f.scoped(result.run!.grant!, B)).rejects.toThrow();
  expect(f.runs).toHaveLength(1);
});

test("same-ID authority replacement revokes the old principal before reissue and recovers debt after restart", async () => {
  const f = await fixture();
  const lease = await preparePersonalKnowledge({ platformPaths: f.paths, userId: f.alice,
    agent: { ownerAccountId: f.alice, agentId: f.agent.agentId, revision: f.agent.revision }, requestedKbIds: [A, B], isLive: () => true, beforeAccess: () => {}, authority: f.authority });
  cleanups.push(() => lease.close());
  expect(await f.scoped(lease.grant, B)).toBe("SHARED_MANUAL");
  f.issuerState.revokeAvailable = false; f.issuerState.generation++;
  await f.provisioner.reconcile();
  await expect(f.scoped(lease.grant, B)).rejects.toThrow();
  expect(f.provisioner.distributedCounts().get("docs")?.pendingRevokeCount).toBeGreaterThan(0);
  expect(f.issuances).toHaveLength(1);
  const restarted = new KnowledgeProvisioner({ paths: f.paths, registry: f.registry, issuer: f.issuer });
  await restarted.reconcile();
  expect(restarted.distributedCounts().get("docs")?.pendingRevokeCount).toBeGreaterThan(0);
  expect(f.issuances).toHaveLength(1);
  f.issuerState.revokeAvailable = true;
  await restarted.reconcile();
  expect(f.issuances).toHaveLength(2);
  const oldRevoke = f.lifecycle.indexOf(`revoke:${f.issuances[0]!.principal}`), newIssue = f.lifecycle.indexOf(`issue:${f.issuances[1]!.principal}`);
  expect(oldRevoke).toBeGreaterThanOrEqual(0); expect(newIssue).toBeGreaterThan(oldRevoke);
  expect(restarted.distributedCounts().get("docs")?.pendingRevokeCount).toBe(0);
  await expect(f.scoped(lease.grant, B)).rejects.toThrow();
});

test("selection changes during production admission prevent dispatch and duplicate tasks", async () => {
  const f = await fixture(), group = f.instances.listGroups(f.alice, f.beta.id)[0]!, twin = f.instances.get(f.alice, f.beta.id)!;
  f.receipts.ingest({ ownerAccountId: f.alice, organizationId: "org", subjectId: "alice-subject", generation: 1 },
    { type: "message", conversationId: group.conversationId, messageId: "selection-race", senderId: "member", text: `@${twin.name} run` }, "self", Date.now() - 3000);
  let claim: ReturnType<typeof f.receipts.claimNext> = null;
  for (let index = 0; index < 100 && !(claim = f.receipts.claimNext(f.alice, f.beta.id, Date.now())); index++) await Bun.sleep(5);
  if (!claim) throw new Error("claim did not become ready");
  const started = deferred(), released = deferred();
  const reader = (f.host as unknown as { knowledgeContext: (owner: string, ref: { ownerAccountId: string; agentId: string }) => Promise<unknown> }).knowledgeContext;
  let first = true, admissionCalls = 0;
  (f.host as unknown as { knowledgeContext: unknown }).knowledgeContext = async (owner: string, ref: { ownerAccountId: string; agentId: string }) => {
    if (first) { first = false; started.resolve(); await released.promise; }
    return reader(owner, ref);
  };
  const pending = f.service.admitDigitalTwinInstanceTask({ twinId: f.beta.id, claim, agent: { ownerAccountId: f.alice, agentId: f.agent.agentId, revision: f.agent.revision } });
  admissionCalls++;
  await started.promise;
  await f.saveSelection(f.beta.id, { mode: "custom", kbRefs: [A] }); released.resolve();
  await expect(pending).rejects.toMatchObject({ code: "CONFLICT" });
  expect(admissionCalls).toBe(1); expect(f.runs).toHaveLength(0);
  const raw = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true });
  expect(raw.query<{ n: number }, []>("SELECT count(*) AS n FROM personal_requests").get()!.n).toBe(0); raw.close();
});

test("workspace partitions bind twin identity and the reduced knowledge fingerprint", async () => {
  const first = personalWorkspaceScope({ accountId: "account", agent: { ownerAccountId: "account", agentId: "agent", revision: 1 }, source: {
    provider: "digital_twin", connectionScope: "twin", conversationId: "room", messageId: "m1",
    digitalTwin: { version: 2, twinId: "alpha", identity: { ownerAccountId: "account", organizationId: "org", subjectId: "subject", generation: 1 },
      configRevision: 1, groupId: "group", groupRevision: 1, replyMode: "approval", agentId: "agent", scopeFingerprint: "scope",
      knowledge: { version: 1, selectionMode: "custom", selectedRefs: [A, C], effectiveRefs: [A, C], sourceVersions: { self: "a".repeat(64) }, fingerprint: "b".repeat(64) } },
  }, installation: null });
  const reduced = personalWorkspaceScope({ accountId: "account", agent: { ownerAccountId: "account", agentId: "agent", revision: 1 }, source: {
    provider: "digital_twin", connectionScope: "twin", conversationId: "room", messageId: "m1",
    digitalTwin: { version: 2, twinId: "alpha", identity: { ownerAccountId: "account", organizationId: "org", subjectId: "subject", generation: 1 },
      configRevision: 1, groupId: "group", groupRevision: 1, replyMode: "approval", agentId: "agent", scopeFingerprint: "scope",
      knowledge: { version: 1, selectionMode: "custom", selectedRefs: [A], effectiveRefs: [A], sourceVersions: { self: "a".repeat(64) }, fingerprint: "c".repeat(64) } },
  }, installation: null });
  expect(reduced).not.toEqual(first);
});

test("missing issuer reports sharing unavailable without a provision or fabricated entitlement", async () => {
  const f = await fixture({ provision: false, issuerAvailable: false });
  const response = await handleKnowledgeAdminRequest(new Request("http://operator/api/admin/v1/provisions/knowledge/docs", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
    expectedRevision: 1, label: "Docs", source: { kind: "account", accountId: f.source }, kbIds: ["manual"], groupIds: [f.group.groupId],
  }) }), f.adminOptions);
  expect(response?.status).toBe(503);
  const visible = await listVisibleKnowledge(f.visibleContext(f.alice));
  expect(visible.kbs.filter(row => row.sourceId === "p:docs")).toEqual([]);
  expect(JSON.stringify(visible)).not.toContain(sharedToken); expect(JSON.stringify(visible)).not.toContain(sourceToken);
});

test("group knowledge grant survives confirm, fresh reads and unrelated routing updates", async () => {
  const f = await fixture(), before = f.instances.listGroups(f.alice, f.beta.id)[0]!;
  const listed = await f.host.instanceHttp.groups(f.alice, f.beta.id);
  expect(listed[0]?.share.knowledge).toEqual({ items: [], mode: "follow_twin" });
  const updated = await f.host.instanceHttp.updateGroup(f.alice, f.beta.id, before.id, { expectedRevision: before.revision, instructions: "Unrelated routing edit" });
  expect(updated.share.knowledge).toEqual({ items: [], mode: "follow_twin" });
  expect(updated.revision).toBeGreaterThan(before.revision);
});
