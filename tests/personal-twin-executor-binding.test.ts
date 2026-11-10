import { afterEach, expect, test } from "bun:test";
import { fetchDirectLoopback } from "@aerie/agent-core";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { attachTwinInstanceKnowledgeContext, createTwinInstanceKnowledgeReader } from "../src/accounts/personal-tools/digital-twin/knowledge-context-host.ts";
import { createTwinKnowledgeAdmissionSnapshot } from "../src/accounts/personal-tools/digital-twin/knowledge-admission.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { preparePersonalKnowledge, type PersonalKnowledgeGrant } from "../src/knowledge/personal-knowledge.ts";
import { KnowledgeEntitlementAuthority } from "../src/knowledge/knowledge-entitlement-authority.ts";
import { KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import { probeKnowledgeSource } from "../src/knowledge/knowledge-sources.ts";
import { createKnowledgeProvisionIssuer } from "../src/knowledge/supervise-client.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-executor-binding-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root, {});
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{
    providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture-key", apiFormat: "openai", models: ["model"], sharedModels: ["model"],
  }] });
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const owner = (await registry.accounts().register({ username: "owner", password: "a-secure-password" })).user.userId;
  const ownerPaths = prepareAccountTenant(paths, owner).paths, tenant = Registry.open(ownerPaths.registryDb);
  cleanups.push(() => tenant.close());
  const definition = tenant.createAgent({ displayName: "Twin Agent", modelId: "fixture.model", knowloomKbs: ["kb_agent"] });
  const agent = { ownerAccountId: owner, agentId: definition.agentId, revision: definition.revision };
  const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: 1 };
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  installBuiltinFixture(control, owner, "dws");
  const provider = control.claimProvider(owner, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(provider, attempt);
  control.activateCandidate(provider, attempt, candidate.generation, { organizationId: "org", subjectId: "subject", displayName: "Owner" }, [{ id: "dws", ready: true, reason: null }]);
  control.releaseClaim(provider);

  const token = "OWNER-" + "c".repeat(40);
  let protectedReads = 0;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
    const body = await request.json() as { id?: string; method: string; params?: { name?: string; arguments?: { response_format?: string } } };
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result });
    if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ tools: [{ name: "list_kbs", description: "List KBs", inputSchema: { type: "object", properties: {} } }] });
    if (body.method !== "tools/call" || body.params?.name !== "list_kbs") return new Response(null, { status: 400 });
    protectedReads++;
    const text = body.params?.arguments?.response_format === "json" ? JSON.stringify({
      schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [{
        kb_id: "kb_custom", name: "Custom", document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null,
      }],
    }) : "| Name | KB ID | State | Queryable | Documents | Recipe | Path |\n| Custom | kb_custom | ready | yes | 1 | minimal_fts | /fixture |";
    return reply({ content: [{ type: "text", text }] });
  } });
  cleanups.push(() => upstream.stop(true));
  mkdirSync(join(ownerPaths.root, "knowloom"), { recursive: true });
  writeFileSync(join(ownerPaths.root, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1", url: `http://127.0.0.1:${upstream.port}/mcp/`, token,
  }));
  const probe = await probeKnowledgeSource({ url: `http://127.0.0.1:${upstream.port}/mcp/`, token });
  expect(probe).toMatchObject({ ok: true, kbs: [{ kbId: "kb_custom" }] });

  const dispatched: Array<{ input: { knowloomKbs?: readonly string[] }; knowledge?: PersonalKnowledgeGrant }> = [], executorEvidence: string[] = [];
  const list = async (grant: PersonalKnowledgeGrant) => {
    const response = await fetchDirectLoopback(grant.url, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_kbs", arguments: { response_format: "json" } } }),
    });
    const body = await response.json() as { result?: { content: Array<{ text: string }> }; error?: unknown };
    if (body.error) throw new Error("scoped executor read failed");
    return JSON.parse(body.result!.content[0]!.text).knowledge_bases as Array<{ kb_id: string }>;
  };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async input => {
      dispatched.push(input as typeof dispatched[number]);
      if (!input.knowledge) throw new Error("missing scoped executor knowledge");
      for (const row of await list(input.knowledge)) executorEvidence.push(row.kb_id);
      return { runRef: "run-twin", runtimeRunId: "runtime-twin", taskId: "task-twin" };
    },
    resumeRun: async () => ({ runtimeRunId: "runtime-twin", taskId: "task-twin" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {}, awaitRun: async () => ({ status: "completed", resultText: "done" }), releaseRun: () => {},
  };
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, nativeCliOwner: () => owner, rehearsal: false,
    resolveAgent: () => ({ revision: definition.revision, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, executor: { mode: "local", link: () => link, boundaryVerified: () => true },
      knowledge: input => preparePersonalKnowledge({ ...input, platformPaths: paths }) } });
  cleanups.push(() => service.close());
  const agents = { list: () => [{ ownerAccountId: owner, agentId: definition.agentId, revision: definition.revision, kind: "local" as const }] };
  const host = service.createTwinHost(agents, paths, { list: () => [], tools: async () => { throw new Error("not used"); } });
  cleanups.push(async () => { await host.stop(); host.close(); });
  host.resourcesCurrent = () => true;
  const issuer = createKnowledgeProvisionIssuer(), provisioner = new KnowledgeProvisioner({ paths, registry, issuer });
  const authority = new KnowledgeEntitlementAuthority({ paths, registry, issuer, entitlements: accountId => provisioner.entitlements(accountId) });
  const knowledgeReader = createTwinInstanceKnowledgeReader({ platformPaths: paths, authority });
  const knowledgeContext = await knowledgeReader(owner, { ownerAccountId: owner, agentId: definition.agentId });
  expect(knowledgeContext.catalog.status).toBe("ready");
  expect(knowledgeContext.catalog.kbs.map(kb => kb.ref)).toContain("kb_custom");
  attachTwinInstanceKnowledgeContext(host, knowledgeReader);
  const instances = control.twinInstances(() => true, () => true);
  const twin = instances.create(owner, { name: "A", agentId: definition.agentId, identity, defaultAliases: ["a"] });
  const [candidateGroup] = instances.saveCandidates(owner, twin.id, [{ conversationId: "room", name: "Room" }], 1);
  let [group] = instances.selectGroups(owner, twin.id, [candidateGroup!.id], 2);
  group = instances.updateGroupRouting(owner, twin.id, group!.id, 1, { enabled: true, hostExecutionAuthorized: true });
  const { fingerprint: _fingerprint, ...share } = group.shareScope;
  instances.updateShareScope(owner, twin.id, group.id, group.revision, { ...share, knowledge: { items: [], mode: "follow_twin" } });
  instances.update(owner, twin.id, 1, { enabled: true, knowledge: { mode: "custom", kbRefs: ["kb_custom"] } });
  control.setTwinKnowledgePreparer(async (account, twinId, groupId, expected) => {
    const current = instances.get(account, twinId)!, currentGroup = instances.listGroups(account, twinId).find(item => item.id === groupId)!;
    if (current.revision !== expected.configRevision || currentGroup.revision !== expected.groupRevision) throw new Error("changed");
    const view = (await host.instanceHttp.catalog(account, twinId)).knowledge;
    return createTwinKnowledgeAdmissionSnapshot({ context: view, selection: current.knowledge, grant: currentGroup.shareScope.knowledge, agentRevision: expected.agentRevision }).fingerprint;
  });
  const receipts = control.twinReceipts(() => definition.revision), now = Date.now();
  receipts.ingest(identity, { type: "message", conversationId: "room", messageId: "one", senderId: "member", text: "@a run" }, "self", now - 3000);
  let claim: ReturnType<typeof receipts.claimNext> = null;
  for (let index = 0; index < 100 && !(claim = receipts.claimNext(owner, twin.id, now)); index++) await Bun.sleep(5);
  if (!claim) throw new Error("claim did not become ready");
  const selected = instances.get(owner, twin.id)!, granted = instances.listGroups(owner, twin.id)[0]!.shareScope.knowledge;
  const expectedFingerprint = createTwinKnowledgeAdmissionSnapshot({
    context: { ...knowledgeContext, agentRefs: [...knowledgeContext.agentRefs], selection: selected.knowledge, selectedRefs: ["kb_custom"] },
    selection: selected.knowledge, grant: granted, agentRevision: definition.revision,
  }).fingerprint;
  expect(claim.knowledgeFingerprint).toBe(expectedFingerprint);
  let view = await service.admitDigitalTwinInstanceTask({ twinId: twin.id, claim, agent });
  let outcome = await service.channelTaskOutcome(owner, view.request.requestId);
  for (let index = 0; index < 100 && outcome.status === "running"; index++) {
    await Bun.sleep(5);
    view = await service.task(owner, view.request.requestId);
    outcome = await service.channelTaskOutcome(owner, view.request.requestId);
  }
  return { view, outcome, dispatched, executorEvidence, protectedReads: () => protectedReads };
}

test("the production twin executor grants a custom KB outside Agent defaults and reaches its real source", async () => {
  const f = await fixture();
  expect(f.outcome).toMatchObject({ status: "completed" });
  expect(f.view).toMatchObject({ status: "completed" });
  expect(f.dispatched).toHaveLength(1);
  expect(f.dispatched[0]!.input.knowloomKbs).toEqual(["kb_custom"]);
  expect(f.dispatched[0]!.knowledge?.kbIds).toEqual(["kb_custom"]);
  expect(f.executorEvidence).toEqual(["kb_custom"]);
  expect(f.protectedReads()).toBeGreaterThanOrEqual(2);
});
