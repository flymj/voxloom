import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSharedProvisionsRoot, writeSharedProvisionsRoot, type SharedKnowledgeProvision } from "../src/config/provisions.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { resolveKnowLoomScopeSources } from "../src/knowledge/endpoint.ts";
import { KNOWLOOM_SERVER_NAME } from "../src/knowledge/knowloom-runtime.ts";
import { WEB_ACCESS_SERVER_NAME } from "../src/web/access-config.ts";
import { retireLegacyPublicKnowloom, startup, normalizeReturnedRunScope, type RunKnowledgeScopeOptions, type RunKnowledgeScopeRequest, type RunKnowledgeScopeAdapter, type RunMcpInventory } from "../src/knowledge/run-knowledge-scope.ts";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const scope = (server_ids: string[]) => ({ schema_version: "flyclaw.runtime.mcp-scope.v1" as const, server_ids });
const row = (id: string, run_scoped = false) => ({ id, enabled: true, run_scoped, status: "connected", available: true });
function deferred() { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; }

async function fixture(kbIds = ["kb_a", "kb_b"], options: { legacyProvisioned?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "vox-run-knowledge-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  let registry = Registry.open(join(root, "registry.sqlite3"));
  let registryClosed = false;
  cleanup.push(() => { if (!registryClosed) registry.close(); });
  const createAgent = (kbIds: string[]) => registry.createAgent({ displayName: "Agent", instructions: "Answer", modelId: "fixture:model", knowloomKbs: kbIds });
  const a = createAgent(kbIds); const b = createAgent(["kb_c"]);
  const upstreamCalls: string[] = [];
  const upstreamAuth: string[] = [];
  let upstreamHook: ((name: string) => Promise<void>) | undefined;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { id: string; params: { name: string } };
    upstreamCalls.push(body.params.name); upstreamAuth.push(req.headers.get("authorization") ?? "");
    await upstreamHook?.(body.params.name);
    const text = body.params.name === "list_kbs" ? JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: ["kb_a", "kb_b", "kb_c"].map((kb_id) => ({ kb_id, name: kb_id, document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null })) }) : "allowed document";
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  } });
  cleanup.push(() => upstream.stop(true));
  let connectionReads = 0;
  let connectionVersion: string | undefined;
  const connection = (): ReturnType<NonNullable<RunKnowledgeScopeOptions["connection"]>> => {
    connectionReads++;
    const source: ReturnType<NonNullable<RunKnowledgeScopeOptions["connection"]>> = { url: `http://127.0.0.1:${upstream.port}/mcp?private=UPSTREAM-URL-SECRET`, token: "UPSTREAM-READ-SECRET" };
    if (connectionVersion !== undefined) source.version = connectionVersion;
    return source;
  };
  let entitlements: SharedKnowledgeProvision[] = [];
  const cached: SharedKnowledgeProvision = { knowledgeId: "eng", label: "Engineering", url: `http://127.0.0.1:${upstream.port}/mcp`, token: "UPSTREAM-READ-SECRET", kbIds: ["kb_a"] };
  const paths = resolvePaths(root);
  const credentials = CredentialStore.open(paths.credentialsFile);
  if (options.legacyProvisioned === true) writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 1, providers: [], channels: [], knowledge: [cached] });
  const sources = () => resolveKnowLoomScopeSources(paths, credentials, { entitlements: () => entitlements });
  const upstreamOptions = options.legacyProvisioned === true ? { sources } : { connection };
  let host = await startup({ root, registry, ...upstreamOptions });
  cleanup.push(() => host.close());
  const records = new Map<string, RunMcpInventory["servers"][number]>();
  const configs = new Map<string, Record<string, unknown>>();
  const upserts: string[] = [];
  let inventoryReads = 0;
  let upsertHook: (() => Promise<void>) | undefined;
  let inventoryHook: (() => Promise<void>) | undefined;
  let inventoryOverride: unknown;
  async function rpc(id: string, method: string, params: unknown = {}) {
    const config = configs.get(id)!;
    return fetch(String(config.url), { method: "POST", headers: { "content-type": "application/json", ...(config.headers as Record<string, string>) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  }
  const adapter: RunKnowledgeScopeAdapter = {
    async upsert(name, config) {
      upserts.push(name); configs.set(name, config);
      expect(Object.keys(config).sort()).toEqual(["bearerToken", "enabled", "headers", "run_scoped", "timeout", "type", "url"]);
      expect(config.headers).toEqual({ Authorization: `Bearer ${config.bearerToken}`, "x-voxloom-knowledge-token": config.bearerToken });
      expect(config.run_scoped).toBe(true);
      const result = await (await rpc(name, "tools/list")).json() as { error?: unknown };
      records.set(name, { ...row(name, true), available: !result.error });
      await upsertHook?.();
    },
    async inventory() {
      inventoryReads++; await inventoryHook?.();
      return inventoryOverride === undefined ? { schema_version: "flyclaw.runtime.mcp-inventory.v1", servers: [...records.values()], total: records.size, complete: true } : inventoryOverride;
    },
  };
  const request = (extra: Partial<RunKnowledgeScopeRequest> = {}): RunKnowledgeScopeRequest => ({ executor: "runtime", sessionScopeId: "session-1", correlationId: "request-1", agentId: a.agentId, revision: a.revision, requestedKbIds: ["kb_a", "kb_b"], webAccessEnabled: false, ...extra });
  function install(agentId = a.agentId) {
    registry.createConnection({ connectionId: "c1", displayName: "D", clientId: "app-1", robotCode: "robot-1", secretRef: "dingtalk/c1", secretGeneration: 1 });
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
    return registry.bindGroup("c1", "g1", agentId, null);
  }
  return { root, registry, a, b, host, adapter, configs, records, upserts, upstreamCalls, upstreamAuth, rpc, request, install,
    counts: () => ({ connectionReads, inventoryReads }),
    onUpsert: (hook: () => Promise<void>) => { upsertHook = hook; },
    onInventory: (hook: () => Promise<void>) => { inventoryHook = hook; },
    onUpstream: (hook: (name: string) => Promise<void>) => { upstreamHook = hook; },
    setConnectionVersion: (version: string | undefined) => { connectionVersion = version; },
    setEntitlements: (value: SharedKnowledgeProvision[]) => { entitlements = value; },
    inventory: (value: unknown) => { inventoryOverride = value; },
    closeRegistry: () => { registry.close(); registryClosed = true; },
    restart: async () => { await host.close(); if (registryClosed) { registry = Registry.open(join(root, "registry.sqlite3")); registryClosed = false; } host = await startup({ root, registry, ...upstreamOptions }); return host; },
  };
}

async function tool(f: Awaited<ReturnType<typeof fixture>>, id: string, kb: string) {
  return (await f.rpc(id, "tools/call", { name: "get_document", arguments: { kb, doc_id: "doc" } })).json() as Promise<{ error?: unknown; result?: unknown }>;
}

test("startup and no-KB requests do not resolve connections or infer grants from metadata", async () => {
  const f = await fixture();
  expect(f.counts().connectionReads).toBe(0);
  const installation = f.install();
  const request = { ...f.request({ requestedKbIds: [] }), telemetry: { installationId: installation.installationId, requestedKbIds: ["kb_a"] }, metadata: { installationId: installation.installationId } };
  expect((await f.host.prepare(request, f.adapter)).mcp_scope).toEqual(scope([]));
  const { requestedKbIds: _omitted, ...absent } = f.request({ correlationId: "absent" });
  expect((await f.host.prepare(absent, f.adapter)).kbIds).toEqual([]);
  expect(f.upserts).toEqual([]); expect(f.upstreamCalls).toEqual([]);
  expect(f.counts().connectionReads).toBe(0);
});

test("two agents in the same repository get isolated private tools plus available project tools", async () => {
  const f = await fixture();
  for (const item of [row("project-z"), row("project-a"), row("other-private", true), row(KNOWLOOM_SERVER_NAME), row(WEB_ACCESS_SERVER_NAME), { ...row("offline"), available: false }]) f.records.set(item.id, item);
  const first = await f.host.prepare(f.request(), f.adapter);
  const second = await f.host.prepare(f.request({ executor: "aerie", agentId: f.b.agentId, revision: f.b.revision, requestedKbIds: ["kb_a", "kb_c"], webAccessEnabled: true }), f.adapter);
  expect(first.kbIds).toEqual(["kb_a", "kb_b"]); expect(second.kbIds).toEqual(["kb_c"]);
  expect(first.serverId).not.toBe(second.serverId);
  expect(first.mcp_scope).toEqual(scope([first.serverId!, "project-a", "project-z"].sort()));
  expect(second.mcp_scope).toEqual(scope([second.serverId!, "project-a", "project-z", WEB_ACCESS_SERVER_NAME].sort()));
  expect((await tool(f, first.serverId!, "kb_a")).error).toBeUndefined();
  expect((await tool(f, second.serverId!, "kb_a")).error).toBeDefined();
  expect((await tool(f, first.serverId!, "kb_c")).error).toBeDefined();
  expect(f.upstreamAuth.every((value) => value === "Bearer UPSTREAM-READ-SECRET")).toBe(true);
  // Runtime accepts 128-char canonical IDs; its gateway hashes provider names to 64.
  expect(`mcp.${first.serverId}.list_documents`.length).toBeLessThanOrEqual(128);
});

test("runtime p sources require current host entitlements, not only the legacy tenant cache", async () => {
  const f = await fixture(["p:eng/kb_a"], { legacyProvisioned: true });
  const request = f.request({ requestedKbIds: ["p:eng/kb_a"] });
  // No root provision/state exists in this fixture. The cached tenant row alone
  // must not make the coordinator's protected catalog or content read succeed.
  await expect(f.host.prepare(request, f.adapter)).rejects.toThrow("Knowledge scope");

  const cached = readSharedProvisionsRoot(f.root).knowledge[0]!;
  f.setEntitlements([cached]);
  const prepared = await f.host.prepare(request, f.adapter);
  expect(prepared.kbIds).toEqual(["p:eng/kb_a"]);
  expect((await tool(f, prepared.serverId!, "p:eng/kb_a")).error).toBeUndefined();

  f.setEntitlements([]);
  expect((await tool(f, prepared.serverId!, "p:eng/kb_a")).error).toBeDefined();
  f.setEntitlements([{ ...cached, kbIds: ["kb_b"] }]);
  expect((await tool(f, prepared.serverId!, "p:eng/kb_a")).error).toBeDefined();
});

for (const knowledgeRequested of [true, false]) {
  test(`filtered inventory with ${knowledgeRequested ? "the current private ID" : "explicit public-only selection"} ignores 1001 historical private records`, async () => {
    const f = await fixture();
    for (let index = 0; index < 1001; index++) f.records.set(`historical-${index}`, row(`historical-${index}`, true));
    for (const item of [row("public-a"), row("public-z"), row(KNOWLOOM_SERVER_NAME), row(WEB_ACCESS_SERVER_NAME)]) f.records.set(item.id, item);
    const inventoryRequests: Array<readonly string[]> = [];
    const adapter: RunKnowledgeScopeAdapter = { ...f.adapter, inventory: async (privateIds: readonly string[]) => {
      inventoryRequests.push(privateIds);
      const servers = [...f.records.values()].filter(item => !item.run_scoped || privateIds === undefined || privateIds.includes(item.id));
      return { schema_version: "flyclaw.runtime.mcp-inventory.v1", servers: servers.slice(0, 1000), total: servers.length, complete: servers.length <= 1000 };
    } };
    const request = f.request({ requestedKbIds: knowledgeRequested ? ["kb_a"] : [] });
    const outcome = await f.host.prepare(request, adapter).then(value => ({ value }), () => ({ value: null }));
    expect(inventoryRequests).toEqual([knowledgeRequested ? [f.upserts[0]!] : []]);
    expect(outcome.value).not.toBeNull();
    expect(outcome.value!.mcp_scope).toEqual(scope(["public-a", "public-z", ...(knowledgeRequested ? [f.upserts[0]!] : [])].sort()));
    expect(f.host.lookup(request)).toEqual(outcome.value);
    if (knowledgeRequested) expect((await tool(f, outcome.value!.serverId!, "kb_a")).error).toBeUndefined();
    else { expect(f.upserts).toEqual([]); expect(f.counts().connectionReads).toBe(0); }
    expect(await f.host.prepare(request, adapter)).toEqual(outcome.value!);
    expect(inventoryRequests).toHaveLength(1);
  });
}

test("filtered inventory must contain the current private server as available and private", async () => {
  for (const failure of ["missing", "unavailable", "public", "disabled"] as const) {
    const f = await fixture();
    let requested: readonly string[] | undefined;
    const adapter: RunKnowledgeScopeAdapter = { ...f.adapter, inventory: async (privateIds: readonly string[]) => {
      requested = privateIds;
      const target = { ...row(f.upserts[0]!, failure !== "public"), available: failure !== "unavailable" && failure !== "disabled", enabled: failure !== "disabled" };
      const servers = [row("public"), ...(failure === "missing" ? [] : [target])];
      return { schema_version: "flyclaw.runtime.mcp-inventory.v1", servers, total: servers.length, complete: true };
    } };
    await expect(f.host.prepare(f.request(), adapter)).rejects.toThrow("Knowledge scope");
    expect(requested).toEqual([f.upserts[0]!]);
    expect(f.host.lookup(f.request())).toBeNull();
    expect((await tool(f, f.upserts[0]!, "kb_a")).error).toBeDefined();
  }
});

test("pinned snapshot survives metadata revisions but intersects live bindings on every tool", async () => {
  const f = await fixture();
  let current = f.registry.updateAgent(f.a.agentId, f.a.revision, { displayName: "Renamed", knowloomKbs: ["kb_a", "kb_c"] });
  const prepared = await f.host.prepare(f.request({ requestedKbIds: ["kb_a", "kb_b", "kb_c"] }), f.adapter);
  expect(prepared.kbIds).toEqual(["kb_a"]);
  expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeUndefined();
  current = f.registry.updateAgent(f.a.agentId, current.revision, { knowloomKbs: ["kb_c"] });
  expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeDefined();
  expect((await tool(f, prepared.serverId!, "kb_c")).error).toBeDefined();
});

test("explicit installation must stay active, enabled and owned by the agent", async () => {
  for (const action of ["pause", "unbind", "rebind"] as const) {
    const f = await fixture(); const installation = f.install();
    const prepared = await f.host.prepare(f.request({ installationId: installation.installationId }), f.adapter);
    if (action === "pause") f.registry.pauseInstallation(installation.installationId, installation.revision);
    if (action === "unbind") f.registry.unbindInstallation(installation.installationId, installation.revision);
    if (action === "rebind") f.registry.rebindInstallation(installation.installationId, f.b.agentId, installation.revision);
    expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeDefined();
  }
});

test("an unresolved or inactive installation narrows knowledge to nothing instead of failing the run", async () => {
  // A human-triggered grant can name an installation that this account's
  // Registry cannot resolve (an unbound inbox) or that is paused. Knowledge
  // scope is not a run-admission gate: the run proceeds with no KB grant,
  // no private server and no upstream traffic, rather than failing outright.
  const f = await fixture();
  const synthetic = await f.host.prepare(f.request({ installationId: "installation-missing" }), f.adapter);
  expect(synthetic.kbIds).toEqual([]);
  expect(synthetic.serverId).toBeUndefined();
  expect(synthetic.mcp_scope).toEqual(scope([]));
  const installation = f.install();
  f.registry.pauseInstallation(installation.installationId, installation.revision);
  const paused = await f.host.prepare(f.request({ correlationId: "paused-run", installationId: installation.installationId }), f.adapter);
  expect(paused.kbIds).toEqual([]);
  expect(paused.serverId).toBeUndefined();
  expect(paused.mcp_scope).toEqual(scope([]));
  expect(f.upstreamCalls).toEqual([]);
  expect(f.counts().connectionReads).toBe(0);
  // The same Agent with a live installation still receives its captured grant.
  const resumed = f.registry.resumeInstallation(installation.installationId, installation.revision + 1);
  const granted = await f.host.prepare(f.request({ correlationId: "active-run", installationId: resumed.installationId }), f.adapter);
  expect(granted.kbIds).toEqual(["kb_a", "kb_b"]);
});

test("installation pin permissions intersect captured revision and current Agent permissions", async () => {  const f = await fixture(["kb_a"]);
  const expanded = f.registry.updateAgent(f.a.agentId, f.a.revision, { knowloomKbs: ["kb_a", "kb_b"] });
  const installation = f.install();
  const pinned = f.registry.rebindInstallation(installation.installationId, f.a.agentId, installation.revision, { agentRevisionPolicy: "pinned", pinnedAgentRevision: f.a.revision });
  const req = f.request({ revision: expanded.revision, installationId: pinned.installationId });
  const prepared = await f.host.prepare(req, f.adapter);
  expect(prepared.kbIds).toEqual(["kb_a"]);
  expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeUndefined();
  expect((await tool(f, prepared.serverId!, "kb_b")).error).toBeDefined();
  f.registry.rebindInstallation(pinned.installationId, f.a.agentId, pinned.revision, { agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null });
  expect(await f.host.prepare(req, f.adapter)).toEqual(prepared);
  expect((await tool(f, prepared.serverId!, "kb_b")).error).toBeDefined();
  const fresh = await f.host.prepare({ ...req, correlationId: "follow-latest-fresh" }, f.adapter);
  expect(fresh.kbIds).toEqual(["kb_a", "kb_b"]);
  expect((await tool(f, fresh.serverId!, "kb_b")).error).toBeUndefined();
});

test("installation pin changes suppress an inflight KB read and deny reprepare of the old capture", async () => {
  const f = await fixture(["kb_a"]);
  const expanded = f.registry.updateAgent(f.a.agentId, f.a.revision, { knowloomKbs: ["kb_a", "kb_b"] });
  const installation = f.install();
  const req = f.request({ revision: expanded.revision, installationId: installation.installationId });
  const prepared = await f.host.prepare(req, f.adapter);
  const arrived = deferred(); const release = deferred();
  f.onUpstream(async name => { if (name === "get_document") { arrived.resolve(); await release.promise; } });
  const inflight = tool(f, prepared.serverId!, "kb_b");
  try {
    await arrived.promise;
    f.registry.rebindInstallation(installation.installationId, f.a.agentId, installation.revision, { agentRevisionPolicy: "pinned", pinnedAgentRevision: f.a.revision });
  } finally { release.resolve(); }
  const result = await inflight;
  expect(result.error).toBeDefined(); expect(result.result).toBeUndefined();
  expect((await tool(f, prepared.serverId!, "kb_b")).error).toBeDefined();
  expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeUndefined();
  const upserts = f.upserts.length;
  await expect(f.host.prepare(req, f.adapter)).rejects.toThrow("Knowledge scope");
  expect(f.upserts).toHaveLength(upserts);
  expect(f.host.lookup(req)).toEqual(prepared);
  const fresh = await f.host.prepare({ ...req, correlationId: "fresh-after-pin" }, f.adapter);
  expect(fresh.kbIds).toEqual(["kb_a"]);
});

for (const phase of ["upsert", "inventory"] as const) {
  test(`installation pin changes during ${phase} prevent preparation of a broader captured grant`, async () => {
    const f = await fixture(["kb_a"]);
    const expanded = f.registry.updateAgent(f.a.agentId, f.a.revision, { knowloomKbs: ["kb_a", "kb_b"] });
    const installation = f.install();
    const arrived = deferred(); const release = deferred();
    const hook = async () => { arrived.resolve(); await release.promise; };
    if (phase === "upsert") f.onUpsert(hook); else f.onInventory(hook);
    const req = f.request({ revision: expanded.revision, installationId: installation.installationId });
    const inflight = f.host.prepare(req, f.adapter);
    try {
      await arrived.promise;
      f.registry.rebindInstallation(installation.installationId, f.a.agentId, installation.revision, { agentRevisionPolicy: "pinned", pinnedAgentRevision: f.a.revision });
    } finally { release.resolve(); }
    await expect(inflight).rejects.toThrow("Knowledge scope");
    const upserts = f.upserts.length;
    await expect(f.host.prepare(req, f.adapter)).rejects.toThrow("Knowledge scope");
    expect(f.upserts).toHaveLength(upserts);
    const fresh = await f.host.prepare({ ...req, correlationId: "fresh-after-pin" }, f.adapter);
    expect(fresh.kbIds).toEqual(["kb_a"]);
    expect((await tool(f, fresh.serverId!, "kb_a")).error).toBeUndefined();
  });
}

for (const change of ["Agent disable-enable", "installation pause-resume", "installation pin-unpin"] as const) {
  test(`request-local authority version fences ${change} ABA without rejecting fresh reads`, async () => {
    const f = await fixture(["kb_a"]);
    const expanded = f.registry.updateAgent(f.a.agentId, f.a.revision, { knowloomKbs: ["kb_a", "kb_b"] });
    const installation = f.install();
    const req = f.request({ revision: expanded.revision, installationId: installation.installationId });
    const prepared = await f.host.prepare(req, f.adapter);
    const arrived = deferred(); const release = deferred();
    let held = false;
    f.onUpstream(async name => { if (name === "get_document" && !held) { held = true; arrived.resolve(); await release.promise; } });
    const oldRead = tool(f, prepared.serverId!, "kb_b");
    try {
      await arrived.promise;
      if (change === "Agent disable-enable") {
        const disabled = f.registry.setAgentEnabled(f.a.agentId, false, expanded.revision);
        f.registry.setAgentEnabled(f.a.agentId, true, disabled.revision);
      } else if (change === "installation pause-resume") {
        const paused = f.registry.pauseInstallation(installation.installationId, installation.revision);
        f.registry.resumeInstallation(installation.installationId, paused.revision);
      } else {
        const pinned = f.registry.rebindInstallation(installation.installationId, f.a.agentId, installation.revision, { agentRevisionPolicy: "pinned", pinnedAgentRevision: f.a.revision });
        f.registry.rebindInstallation(installation.installationId, f.a.agentId, pinned.revision, { agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null });
      }
      // The same grant can serve a new request at the new authority version while
      // the old request remains in flight; no permanent version pin on the grant.
      expect((await tool(f, prepared.serverId!, "kb_b")).error).toBeUndefined();
    } finally { release.resolve(); }
    const result = await oldRead;
    expect(result.error).toBeDefined(); expect(result.result).toBeUndefined();
    expect(await f.host.prepare(req, f.adapter)).toEqual(prepared);
    const fresh = await f.host.prepare({ ...req, correlationId: "fresh-after-aba" }, f.adapter);
    expect(fresh.kbIds).toEqual(["kb_a", "kb_b"]);
    expect((await tool(f, fresh.serverId!, "kb_b")).error).toBeUndefined();
  });
}

for (const change of ["replace", "remove"] as const) {
  test(`connection source version survives coordinator forwarding and fences ${change} with unchanged URL/token`, async () => {
    const f = await fixture(); f.setConnectionVersion("source-generation-1");
    const req = f.request(); const prepared = await f.host.prepare(req, f.adapter);
    const arrived = deferred(); const release = deferred(); let held = false;
    f.onUpstream(async name => { if (name === "get_document" && !held) { held = true; arrived.resolve(); await release.promise; } });
    const oldRead = tool(f, prepared.serverId!, "kb_a");
    try {
      await arrived.promise;
      // Models endpoint replacement/ABA metadata while credentials and URL are identical.
      f.setConnectionVersion(change === "replace" ? "source-generation-3" : undefined);
      expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeUndefined();
    } finally { release.resolve(); }
    const result = await oldRead;
    expect(result.error).toBeDefined(); expect(result.result).toBeUndefined();
    expect(await f.host.prepare(req, f.adapter)).toEqual(prepared);
    expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeUndefined();
    expect(JSON.stringify(f.host.lookup(req))).not.toContain("source-generation");
    expect(readFileSync(join(f.root, "run-knowledge-scopes.sqlite3")).includes(Buffer.from("source-generation"))).toBe(false);
  });
}

test("invalid installation, missing snapshots and nonlocal/disabled agents fail closed", async () => {
  // "missing-install" is deliberately absent: an unresolvable or paused
  // installation narrows knowledge to nothing instead of failing the run
  // (covered above), while a conflicting owner stays a hard identity error.
  for (const kind of ["missing-revision", "wrong-owner", "disabled", "remote"] as const) {
    const f = await fixture(); const req = { ...f.request() };
    if (kind === "missing-revision") req.revision = 1234;
    if (kind === "wrong-owner") req.installationId = f.install(f.b.agentId).installationId;
    if (kind === "disabled") f.registry.setAgentEnabled(f.a.agentId, false, f.a.revision);
    if (kind === "remote") f.registry.updateAgent(f.a.agentId, f.a.revision, { kind: "qca", qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" });
    await expect(f.host.prepare(req, f.adapter)).rejects.toThrow("Knowledge scope");
    expect(f.upserts).toEqual([]);
  }
});

test("authority changes during delayed upsert or inventory reject before preparation completes", async () => {
  for (const phase of ["upsert", "inventory"] as const) {
    const f = await fixture(); const arrived = deferred(); const release = deferred();
    const hook = async () => { arrived.resolve(); await release.promise; };
    if (phase === "upsert") f.onUpsert(hook); else f.onInventory(hook);
    const promise = f.host.prepare(f.request(), f.adapter);
    await arrived.promise;
    f.registry.setAgentEnabled(f.a.agentId, false, f.a.revision);
    release.resolve();
    await expect(promise).rejects.toThrow("Knowledge scope");
    expect((await tool(f, f.upserts[0]!, "kb_a")).error).toBeDefined();
    const goodRequest = f.request({ correlationId: "good-after-revocation", agentId: f.b.agentId, revision: f.b.revision, requestedKbIds: ["kb_c"] });
    const good = await f.host.prepare(goodRequest, f.adapter);
    expect(f.host.lookup(goodRequest)).toEqual(good);
    expect((await tool(f, good.serverId!, "kb_c")).error).toBeUndefined();
    const upserts = f.upserts.length;
    await expect(f.host.prepare(f.request({ requestedKbIds: ["kb_a", "kb_b", "kb_c"] }), f.adapter)).rejects.toThrow("Knowledge scope");
    expect(f.upserts).toHaveLength(upserts);
  }
});

test("invalid or revoked Agent preparation leaves other Agent requests and existing scopes usable", async () => {
  for (const failure of ["invalid-scope", "revoked-agent"] as const) {
    const f = await fixture();
    const goodRequest = f.request({ correlationId: "good-existing", agentId: f.b.agentId, revision: f.b.revision, requestedKbIds: ["kb_c"] });
    const existing = await f.host.prepare(goodRequest, f.adapter);
    if (failure === "revoked-agent") f.registry.setAgentEnabled(f.a.agentId, false, f.a.revision);
    const badRequest = f.request(failure === "invalid-scope" ? { revision: 999 } : {});
    await expect(f.host.prepare(badRequest, f.adapter)).rejects.toThrow("Knowledge scope");
    expect(f.upserts).toHaveLength(1);
    expect(f.host.lookup(goodRequest)).toEqual(existing);
    expect((await tool(f, existing.serverId!, "kb_c")).error).toBeUndefined();
    const next = await f.host.prepare({ ...goodRequest, correlationId: "good-next" }, f.adapter);
    expect((await tool(f, next.serverId!, "kb_c")).error).toBeUndefined();
    await expect(f.host.prepare(badRequest, f.adapter)).rejects.toThrow("Knowledge scope");
    expect(f.upserts).toHaveLength(2);
  }
});

test("transient prepare failure denies only its scope and explicit retry cannot widen its capture", async () => {
  const f = await fixture();
  const goodRequest = f.request({ correlationId: "good-existing", agentId: f.b.agentId, revision: f.b.revision, requestedKbIds: ["kb_c"] });
  const existing = await f.host.prepare(goodRequest, f.adapter);
  const badRequest = f.request({ requestedKbIds: ["kb_a"] });
  const failingAdapter: RunKnowledgeScopeAdapter = { ...f.adapter, inventory: async () => { throw new Error("temporary inventory failure"); } };
  await expect(f.host.prepare(badRequest, failingAdapter)).rejects.toThrow("Knowledge scope");
  const failedId = f.upserts[1]!;
  expect(f.host.lookup(badRequest)).toBeNull();
  expect((await tool(f, failedId, "kb_a")).error).toBeDefined();
  expect(f.host.lookup(goodRequest)).toEqual(existing);
  expect((await tool(f, existing.serverId!, "kb_c")).error).toBeUndefined();
  const next = await f.host.prepare({ ...goodRequest, correlationId: "good-next" }, f.adapter);
  expect((await tool(f, next.serverId!, "kb_c")).error).toBeUndefined();
  const retry = await f.host.prepare({ ...badRequest, requestedKbIds: ["kb_a", "kb_b"] }, f.adapter);
  expect(retry.serverId).toBe(failedId); expect(retry.kbIds).toEqual(["kb_a"]);
  expect((await tool(f, failedId, "kb_a")).error).toBeUndefined();
  expect((await tool(f, failedId, "kb_b")).error).toBeDefined();
  const counts = f.counts(); const upserts = f.upserts.length;
  expect(await f.host.prepare({ ...badRequest, requestedKbIds: ["kb_a", "kb_b"] }, failingAdapter)).toEqual(retry);
  expect(f.counts()).toEqual(counts); expect(f.upserts).toHaveLength(upserts);
});

test("same-origin retries retain immutable capture and selection; lookup and returned checks are read-only", async () => {
  const f = await fixture(); f.records.set("project", row("project"));
  const req = f.request({ requestedKbIds: ["kb_a"] });
  expect(f.host.lookup(req)).toBeNull();
  const before = f.counts(); expect(f.upserts).toEqual([]);
  const prepared = await f.host.prepare(req, f.adapter);
  f.records.delete("project"); f.records.set("new-project", row("new-project"));
  const counts = f.counts(); const calls = f.upserts.length;
  const retry = await f.host.prepare({ ...req, requestedKbIds: ["kb_a", "kb_b"], webAccessEnabled: true }, f.adapter);
  expect(retry).toEqual(prepared);
  expect(f.host.lookup(req)).toEqual(prepared);
  expect(f.host.assertReturned(req, { mcp_scope: scope([...prepared.mcp_scope.server_ids].reverse()) })).toEqual(prepared);
  expect(f.counts()).toEqual(counts); expect(f.upserts).toHaveLength(calls);
  expect(before.connectionReads).toBe(0);
  expect(Object.isFrozen(prepared)).toBe(true); expect(Object.isFrozen(prepared.mcp_scope.server_ids)).toBe(true);
  expect(() => f.host.lookup({ ...req, agentId: f.b.agentId })).toThrow("Knowledge scope");
  const db = new Database(join(f.root, "run-knowledge-scopes.sqlite3"), { readonly: true });
  try { expect(JSON.stringify(db.query("SELECT * FROM run_knowledge_scopes").all())).not.toMatch(/UPSTREAM|Bearer|127\.0\.0\.1/); } finally { db.close(); }
  expect(statSync(join(f.root, "run-knowledge-scopes.sqlite3")).mode & 0o077).toBe(0);
});

test("concurrent duplicate preparation issues and upserts only once", async () => {
  const f = await fixture(); const arrived = deferred(); const release = deferred();
  f.onUpsert(async () => { arrived.resolve(); await release.promise; });
  const first = f.host.prepare(f.request({ requestedKbIds: ["kb_a"] }), f.adapter);
  await arrived.promise;
  const second = f.host.prepare(f.request({ requestedKbIds: ["kb_b"] }), f.adapter);
  release.resolve();
  expect(await second).toEqual(await first); expect(f.upserts).toHaveLength(1);
});

test("stale failed waiters cannot erase the inflight entry of a reentrant retry", async () => {
  const f = await fixture(); const request = f.request({ requestedKbIds: [] });
  const firstArrived = deferred(); const failFirst = deferred(); const releaseRetry = deferred();
  let inventoryCalls = 0;
  const adapter: RunKnowledgeScopeAdapter = { ...f.adapter, inventory: async (runScopedIds) => {
    inventoryCalls++;
    if (inventoryCalls === 1) {
      firstArrived.resolve(); await failFirst.promise;
      throw new Error("first attempt failed");
    }
    await releaseRetry.promise;
    return f.adapter.inventory(runScopedIds);
  } };
  const first = f.host.prepare(request, adapter).then(() => "unexpected", () => "failed");
  await firstArrived.promise;
  const second = f.host.prepare(request, adapter).then(() => "unexpected", () => "failed");
  const db = new Database(join(f.root, "run-knowledge-scopes.sqlite3"), { readonly: true });
  let scopeId: string;
  try { scopeId = db.query<{ scope_id: string }, []>("SELECT scope_id FROM run_knowledge_scopes").get()!.scope_id; } finally { db.close(); }
  let retry: ReturnType<typeof f.host.prepare> | undefined;
  const realDelete = Map.prototype.delete;
  // Force the adverse scheduler boundary: a retry enters after the first waiter's
  // cleanup, but before the second old waiter's finally. Assertions stay on the
  // public adapter calls and results; no coordinator internals are exported.
  const deletion = spyOn(Map.prototype, "delete").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
    const deleted = realDelete.call(this, key);
    if (key === scopeId && !retry) retry = f.host.prepare(request, adapter);
    return deleted;
  });
  let third: ReturnType<typeof f.host.prepare> | undefined;
  try {
    failFirst.resolve();
    expect(await Promise.all([first, second])).toEqual(["failed", "failed"]);
    deletion.mockRestore();
    expect(retry).toBeDefined();
    third = f.host.prepare(request, adapter);
    expect(inventoryCalls).toBe(2);
  } finally {
    deletion.mockRestore(); releaseRetry.resolve();
    await Promise.allSettled([...(retry ? [retry] : []), ...(third ? [third] : [])]);
  }
  expect(await third!).toEqual(await retry!);
  expect(f.host.lookup(request)).toEqual(await retry!);
  expect(f.upserts).toEqual([]);
});

test("restart preserves token, port, private ID and project selection without upsert", async () => {
  const f = await fixture(); f.records.set("project", row("project"));
  const req = f.request(); const prepared = await f.host.prepare(req, f.adapter);
  const originalConfig = structuredClone(f.configs.get(prepared.serverId!));
  f.closeRegistry();
  const host = await f.restart();
  f.records.clear();
  expect(host.lookup(req)).toEqual(prepared);
  expect(await host.prepare(req, f.adapter)).toEqual(prepared);
  expect(f.upserts).toHaveLength(1);
  expect(f.configs.get(prepared.serverId!)).toEqual(originalConfig);
  expect((await tool(f, prepared.serverId!, "kb_a")).error).toBeUndefined();
});

test("unknown canonical catalog IDs and display-name/path lookalikes never fall back", async () => {
  // Legacy path/name-shaped ids still save, but never reach the scope; an unknown source ref is denied the same way.
  for (const kbId of ["kb_missing", "Alpha", "/tmp/kb_a", "p:gone/kb_a"]) {
    const f = await fixture();
    const changed = f.registry.updateAgent(f.a.agentId, f.a.revision, { knowloomKbs: [kbId] });
    await expect(f.host.prepare(f.request({ revision: changed.revision, requestedKbIds: [kbId] }), f.adapter)).rejects.toThrow("Knowledge scope");
    expect(f.upstreamCalls.every((call) => call === "list_kbs")).toBe(true);
  }
});

test("missing, incomplete, duplicate and malformed inventory rows fail visibly", async () => {
  const base = { schema_version: "flyclaw.runtime.mcp-inventory.v1", servers: [], complete: true, total: 0 };
  for (const value of [null, {}, { ...base, complete: false }, { ...base, total: 2 }, { ...base, servers: [row("valid"), { ...row("bad"), run_scoped: undefined }], total: 2 }, { ...base, servers: [row("same"), row("same")], total: 2 }, { ...base, servers: [{ ...row("bad"), status: "SECRET-ERROR" }], total: 1 }, { ...base, servers: [{ ...row("bad"), enabled: false }], total: 1 }]) {
    const f = await fixture(); f.inventory(value);
    await expect(f.host.prepare(f.request({ requestedKbIds: [] }), f.adapter)).rejects.toThrow("Knowledge scope");
  }
});

test("the 64 server limit is exact and empty selection is deliberate denial", async () => {
  const f = await fixture();
  for (let i = 0; i < 64; i++) f.records.set(`project-${i}`, row(`project-${i}`));
  expect((await f.host.prepare(f.request({ requestedKbIds: [] }), f.adapter)).mcp_scope.server_ids).toHaveLength(64);
  await expect(f.host.prepare(f.request({ correlationId: "with-private" }), f.adapter)).rejects.toThrow("Knowledge scope");
  const empty = await fixture();
  expect((await empty.host.prepare(empty.request({ requestedKbIds: [] }), empty.adapter)).mcp_scope).toEqual(scope([]));
});

test("returned Run scope matches Runtime grammar, keeps omitted distinct from empty, and rejects crossidentity", async () => {
  expect(normalizeReturnedRunScope({})).toBeNull();
  expect(normalizeReturnedRunScope({ mcp_scope: scope([]) })).toEqual(scope([]));
  expect(normalizeReturnedRunScope({ catalog: { mcp_scope: scope(["b", "A", "a"]) } })).toEqual(scope(["A", "a", "b"]));
  for (const mcp_scope of [null, [], { ...scope([]), extra: true }, scope(["duplicate", "duplicate"]), scope([" space"]), scope(["x".repeat(129)]), scope(Array.from({ length: 65 }, (_, i) => `s${i}`))]) expect(() => normalizeReturnedRunScope({ mcp_scope })).toThrow("Knowledge scope");
  expect(() => normalizeReturnedRunScope({ mcp_scope: scope(["a"]), catalog: { mcp_scope: scope(["b"]) } })).toThrow("Knowledge scope");
  const f = await fixture(); const req = f.request(); const prepared = await f.host.prepare(req, f.adapter);
  for (const run of [{}, { mcp_scope: scope([]) }, { mcp_scope: scope(["other-private"]) }]) expect(() => f.host.assertReturned(req, run)).toThrow("Knowledge scope");
  expect(() => f.host.assertReturned({ ...req, executor: "aerie" }, { mcp_scope: prepared.mcp_scope })).toThrow("Knowledge scope");
  expect(() => f.host.assertReturned({ ...req, agentId: f.b.agentId, revision: f.b.revision }, { mcp_scope: prepared.mcp_scope })).toThrow("Knowledge scope");
  // A durable replay legitimately carries drifted metadata for the same frozen
  // Run: a self-install bumps the Agent revision and a rebind changes the
  // installation. The capture stays authoritative and every proxy read still
  // re-checks live authority, so this cannot widen a grant.
  expect(f.host.assertReturned({ ...req, revision: req.revision! + 1 }, { mcp_scope: prepared.mcp_scope })).toEqual(prepared);
  expect(f.host.assertReturned({ ...req, installationId: "installation-drifted" }, { mcp_scope: prepared.mcp_scope })).toEqual(prepared);
});

test("sparse scope, inventory and requested-ID arrays are invalid just like Runtime wire arrays", async () => {
  expect(() => normalizeReturnedRunScope({ mcp_scope: scope(Array(1)) })).toThrow("Knowledge scope");
  const f = await fixture();
  f.inventory({ schema_version: "flyclaw.runtime.mcp-inventory.v1", servers: Array(1), complete: true, total: 1 });
  await expect(f.host.prepare(f.request({ requestedKbIds: [] }), f.adapter)).rejects.toThrow("Knowledge scope");
  const invalid = await fixture();
  await expect(invalid.host.prepare(invalid.request({ requestedKbIds: Array(1) }), invalid.adapter)).rejects.toThrow("Knowledge scope");
});

test("failed fresh preparation retains its original capture and token across restart", async () => {
  const f = await fixture();
  const req = f.request({ requestedKbIds: ["kb_a"] });
  f.inventory({ schema_version: "flyclaw.runtime.mcp-inventory.v1", servers: [], complete: false, total: 0 });
  await expect(f.host.prepare(req, f.adapter)).rejects.toThrow("Knowledge scope");
  const id = f.upserts[0]!; const config = structuredClone(f.configs.get(id));
  const host = await f.restart(); f.inventory(undefined);
  expect(host.lookup(req)).toBeNull();
  expect((await tool(f, id, "kb_a")).error).toBeDefined();
  const prepared = await host.prepare({ ...req, requestedKbIds: ["kb_a", "kb_b"] }, f.adapter);
  expect(prepared.kbIds).toEqual(["kb_a"]); expect(prepared.serverId).toBe(id);
  expect(f.configs.get(id)).toEqual(config);
  expect((await tool(f, id, "kb_b")).error).toBeDefined();
});

test("close during preparation never emits a selection or continues to inventory", async () => {
  const f = await fixture(); const arrived = deferred(); const release = deferred();
  f.onUpsert(async () => { arrived.resolve(); await release.promise; });
  const work = f.host.prepare(f.request(), f.adapter);
  await arrived.promise; await f.host.close(); release.resolve();
  await expect(work).rejects.toThrow("Knowledge scope");
  expect(f.counts().inventoryReads).toBe(0);
  const host = await f.restart(); expect(host.lookup(f.request())).toBeNull();
});

test("fresh denied selection cannot acquire newly bound KBs on same-origin retry", async () => {
  const f = await fixture(); const req = f.request({ requestedKbIds: ["kb_c"] });
  const first = await f.host.prepare(req, f.adapter); expect(first.kbIds).toEqual([]);
  f.registry.updateAgent(f.a.agentId, f.a.revision, { knowloomKbs: ["kb_a", "kb_b", "kb_c"] });
  expect(await f.host.prepare({ ...req, requestedKbIds: ["kb_a", "kb_b", "kb_c"] }, f.adapter)).toEqual(first);
  expect(f.upserts).toEqual([]);
});

test("malformed identities fail closed and prompt/telemetry do not change stable identity", async () => {
  for (const patch of [{ executor: "unknown" }, { sessionScopeId: "" }, { correlationId: " padded" }, { revision: 0 }, { installationId: 3 }]) {
    const f = await fixture();
    await expect(f.host.prepare({ ...f.request(), ...patch } as RunKnowledgeScopeRequest, f.adapter)).rejects.toThrow("Knowledge scope");
    expect(f.upserts).toEqual([]);
  }
  const f = await fixture(); const req = f.request({ requestedKbIds: [] });
  const first = await f.host.prepare({ ...req, prompt: "FIRST SECRET PROMPT" } as RunKnowledgeScopeRequest, f.adapter);
  const next = await f.host.prepare({ ...req, prompt: "SECOND SECRET PROMPT", telemetry: { installationId: "spoof" } } as RunKnowledgeScopeRequest, f.adapter);
  expect(next).toEqual(first);
  expect(readFileSync(join(f.root, "run-knowledge-scopes.sqlite3")).includes(Buffer.from("SECRET PROMPT"))).toBe(false);
});

test("closed Registry denies old server and public failures never expose transport secrets", async () => {
  const f = await fixture(); const prepared = await f.host.prepare(f.request(), f.adapter);
  const metadata = JSON.stringify(prepared);
  expect(metadata).not.toMatch(/UPSTREAM|Bearer|127\.0\.0\.1|https?:/);
  f.closeRegistry();
  let result: string;
  try { result = await (await f.rpc(prepared.serverId!, "tools/list")).text(); } catch { result = "closed"; }
  expect(result).not.toContain("tools\":"); expect(result).not.toMatch(/UPSTREAM|Bearer/);
  await f.host.close(); await f.host.close();
  const broken = await fixture();
  broken.onInventory(async () => { throw new Error("http://secret.invalid/?token=UPSTREAM-READ-SECRET"); });
  let message = "";
  try { await broken.host.prepare(broken.request(), broken.adapter); } catch (error) { message = String(error); }
  expect(message).toContain("Knowledge scope"); expect(message).not.toMatch(/UPSTREAM|http|Bearer/);
  expect(readFileSync(join(broken.root, "run-knowledge-scopes.sqlite3")).includes(Buffer.from("UPSTREAM"))).toBe(false);
});

test("an unusable inventory is never cached as a completed legacy retirement", async () => {
  const writes: Array<{ name: string; config: Record<string, unknown> }> = [];
  const adapter = {
    upsert: async (name: string, config: Record<string, unknown>) => { writes.push({ name, config }); return {}; },
    inventory: async () => ({}),
  };
  // A caller caches a true result per repository, so an unreadable inventory has
  // to report false and leave the door open for the next Run.
  expect(await retireLegacyPublicKnowloom(adapter, undefined)).toBe(false);
  expect(await retireLegacyPublicKnowloom(adapter, { servers: "nope" })).toBe(false);
  expect(await retireLegacyPublicKnowloom(adapter, {})).toBe(false);
  expect(writes).toEqual([]);
  const row = (enabled: boolean) => ({ id: "knowloom", enabled, run_scoped: false, status: enabled ? "connected" : "disabled", available: enabled });
  expect(await retireLegacyPublicKnowloom(adapter, { servers: [row(true)] })).toBe(true);
  expect(writes).toEqual([{ name: "knowloom", config: { type: "http", url: "http://127.0.0.1:9/mcp", enabled: false, headers: {} } }]);
  // Once retired the row stops matching, so retirement cannot repeat per Run,
  // and a control-lane refusal is reported rather than thrown.
  expect(await retireLegacyPublicKnowloom(adapter, { servers: [row(false)] })).toBe(true);
  expect(writes).toHaveLength(1);
  const refusing = { upsert: async () => { throw new Error("control lane down"); }, inventory: async () => ({}) };
  expect(await retireLegacyPublicKnowloom(refusing, { servers: [row(true)] })).toBe(false);
});

test("a closed Registry denies every proxied request but writes one bounded diagnostic", async () => {
  const f = await fixture(); const prepared = await f.host.prepare(f.request(), f.adapter);
  f.closeRegistry();
  // Step out of any window an earlier test may have opened: the limiter is
  // module state, so this test must own its first occurrence to count it.
  setSystemTime(Date.now() + 2 * 3_600_000);
  cleanup.push(() => setSystemTime());
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never);
  cleanup.push(() => spy.mockRestore());
  // scopeVersion re-enters the authority read at every fence checkpoint, so one
  // proxied tool call already reads it several times; an outage must not write
  // per read into an unrotated log.
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await tool(f, prepared.serverId!, "kb_a"); } catch { /* denied */ }
  }
  const diagnostics = lines.filter(line => line.includes("knowledge authority read denied"));
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toContain("knowledge_authority_read_denied");
  expect(diagnostics[0]).not.toMatch(/UPSTREAM|Bearer|https?:/);
  await f.host.close();
});

test("a private-shaped server id mislabelled as public fails closed instead of joining this Run's scope", async () => {
  const f = await fixture();
  const foreign = "knowloom-scope-" + "ab".repeat(18);
  f.inventory({ schema_version: "flyclaw.runtime.mcp-inventory.v1", servers: [row("public-a"), row(foreign, false)], total: 2, complete: true });
  const request = f.request({ requestedKbIds: [] });
  await expect(f.host.prepare(request, f.adapter)).rejects.toThrow("Knowledge scope");
  expect(f.host.lookup(request)).toBeNull();
});

test("a foreign private-shaped id labelled run_scoped is never selected into this Run's scope", async () => {
  const f = await fixture();
  const foreign = "knowloom-scope-" + "cd".repeat(18);
  // Set inside the inventory hook so the row set includes this Run's own
  // upserted private server (the override is read after the hook runs).
  f.onInventory(async () => { f.inventory({ schema_version: "flyclaw.runtime.mcp-inventory.v1", servers: [...f.records.values(), row(foreign, true)], total: f.records.size + 1, complete: true }); });
  const request = f.request({ requestedKbIds: ["kb_a"] });
  const prepared = await f.host.prepare(request, f.adapter);
  expect(prepared.mcp_scope.server_ids).toEqual([prepared.serverId!]);
  expect(prepared.mcp_scope.server_ids).not.toContain(foreign);
});
