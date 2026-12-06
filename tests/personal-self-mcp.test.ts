// agent_self.mcp_list / mcp_tools / describe.resources.mcp_servers and mcpServers proposals (additions need the owner's approval).
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { annotateMcpApprovalItems, MCP_APPROVAL_NOTE, runMcpOperation } from "../src/accounts/personal-tools/self-mcp.ts";
import type { SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { normalizeKnowledgeSourceUrl, writeSettings } from "../src/config/settings.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { createMcpMountHost, type McpMountHost, type McpScopeToolsResult } from "../src/mcp/mount-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 });

const QUOTES = { serverId: "quotes", label: "Quotes", readOnly: false, credentialConfigured: true };
const NOTES = { serverId: "notes", label: "Notes", readOnly: true, credentialConfigured: false };

/** A host whose scope is recorded: `tools` answers per owner, `list` per owner. */
function fakeHost(scopes: Record<string, typeof QUOTES[]>, failures: Record<string, McpScopeToolsResult> = {}) {
  const seen: string[] = [];
  const host: McpMountHost = {
    list: (owner) => { seen.push(`list:${owner}`); return scopes[owner] ?? []; },
    tools: async (owner, serverId) => {
      seen.push(`tools:${owner}:${serverId}`);
      const server = (scopes[owner] ?? []).find(item => item.serverId === serverId);
      if (server === undefined) return { ok: false, reason: "unknown_server" };
      return failures[serverId] ?? { ok: true, server, tools: [
        { name: "get_quote", tier: "read", share: "read", description: "Read a quote", level: "read", levelSource: "annotation", declared: { level: "read" } },
        { name: "submit_order", tier: "write", share: "write", description: "Place an order", level: "write", levelSource: "undeclared", declared: { level: "write" } },
        { name: "drop_all", tier: "denied", share: "denied", description: "Hidden", level: "write", levelSource: "undeclared", declared: { level: "write" } },
      ] };
    },
    prepare: async () => null, close: async () => {},
  };
  return { host, seen };
}

describe("runMcpOperation", () => {
  const request = (owner: string) => ({ agent: { ownerAccountId: owner, agentId: "agent-1", revision: 1 } });
  const base = { signal: new AbortController().signal, mountedIds: ["quotes"] };

  test("mcp_list answers from the Agent owner's scope with the mounted flag and no secrets", async () => {
    const { host, seen } = fakeHost({ [A]: [QUOTES, NOTES], [B]: [{ ...QUOTES, serverId: "other", label: "Other" }] });
    const result = await runMcpOperation({ ...base, host, request: request(A), userId: A, operation: "mcp_list", args: {} });
    expect(result).toEqual({ servers: [
      { id: "quotes", label: "Quotes", read_only: false, credential_configured: true, mounted: true },
      { id: "notes", label: "Notes", read_only: true, credential_configured: false, mounted: false },
    ] });
    expect(seen).toEqual([`list:${A}`]);
    expect(JSON.stringify(result)).not.toMatch(/url|token|header/u);
  });

  test("a caller who is not the owner never reads the owner's scope", async () => {
    const { host, seen } = fakeHost({ [B]: [QUOTES] });
    await expect(runMcpOperation({ ...base, host, request: request(B), userId: A, operation: "mcp_list", args: {} })).rejects.toMatchObject({ code: "self_not_owner" });
    await expect(runMcpOperation({ ...base, host, request: request(B), userId: A, operation: "mcp_tools", args: { server_id: "quotes" } })).rejects.toMatchObject({ code: "self_not_owner" });
    expect(seen).toEqual([]);
  });

  test("mcp_tools returns tiers sorted read, write, denied; a server outside the scope is refused", async () => {
    const { host } = fakeHost({ [A]: [QUOTES], [B]: [{ ...NOTES, serverId: "theirs" }] });
    const result = await runMcpOperation({ ...base, host, request: request(A), userId: A, operation: "mcp_tools", args: { server_id: "quotes" } });
    expect(result).toEqual({ server: { id: "quotes", label: "Quotes", read_only: false }, truncated: false, tools: [
      { name: "get_quote", tier: "read", description: "Read a quote" },
      { name: "submit_order", tier: "write", description: "Place an order" },
      { name: "drop_all", tier: "denied", description: "Hidden" },
    ] });
    await expect(runMcpOperation({ ...base, host, request: request(A), userId: A, operation: "mcp_tools", args: { server_id: "theirs" } })).rejects.toMatchObject({ code: "self_mcp_server_unknown" });
    await expect(runMcpOperation({ ...base, host, request: request(A), userId: A, operation: "mcp_tools", args: { server_id: "bad id" } })).rejects.toMatchObject({ code: "self_invalid_input" });
    await expect(runMcpOperation({ ...base, host, request: request(A), userId: A, operation: "mcp_tools", args: { server_id: "quotes", extra: 1 } })).rejects.toMatchObject({ code: "self_invalid_input" });
  });

  test("upstream failures map to fixed codes", async () => {
    const reasons: Array<[McpScopeToolsResult, string]> = [
      [{ ok: false, reason: "not_authenticated" }, "self_mcp_not_authenticated"],
      [{ ok: false, reason: "unauthorized" }, "self_mcp_upstream_unavailable"],
      [{ ok: false, reason: "unreachable" }, "self_mcp_upstream_unavailable"],
      [{ ok: false, reason: "failed" }, "self_mcp_upstream_unavailable"],
    ];
    for (const [failure, code] of reasons) {
      const { host } = fakeHost({ [A]: [QUOTES] }, { quotes: failure });
      await expect(runMcpOperation({ ...base, host, request: request(A), userId: A, operation: "mcp_tools", args: { server_id: "quotes" } })).rejects.toMatchObject({ code });
    }
  });

  test("no MCP host means unavailable", async () => {
    await expect(runMcpOperation({ ...base, host: undefined, request: request(A), userId: A, operation: "mcp_list", args: {} })).rejects.toMatchObject({ code: "self_unavailable" });
  });

  test("tool lists are bounded", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ name: `tool_${String(i).padStart(3, "0")}`, tier: "read" as const, share: "read" as const, description: "x".repeat(500), level: "read" as const, levelSource: "annotation" as const, declared: { level: "read" as const } }));
    const host: McpMountHost = { ...fakeHost({}).host, tools: async () => ({ ok: true, server: QUOTES, tools: many }) };
    const result = await runMcpOperation({ ...base, host, request: request(A), userId: A, operation: "mcp_tools", args: { server_id: "quotes" } }) as { tools: unknown[]; truncated: boolean };
    expect(result.tools).toHaveLength(80);
    expect(result.truncated).toBe(true);
  });
});

describe("annotateMcpApprovalItems", () => {
  test("names the server label and notes per-call confirmation; other items are untouched", () => {
    const items = [
      { key: "mcpServers+:quotes", field: "mcpServers", tier: "confirm" as const, before: null, after: "quotes" },
      { key: "mcpServers-:notes", field: "mcpServers", tier: "direct" as const, before: "notes", after: null },
      { key: "modelId", field: "modelId", tier: "confirm" as const, before: "a", after: "b" },
    ];
    const out = annotateMcpApprovalItems(items, id => (id === "quotes" ? "Quotes" : undefined));
    expect(out[0]!.after).toBe(`Quotes（quotes）。${MCP_APPROVAL_NOTE}`);
    expect(out[1]).toBe(items[1]!);
    expect(out[2]).toBe(items[2]!);
    expect(annotateMcpApprovalItems(items.slice(0, 1), () => undefined)[0]!.after).toBe(`quotes。${MCP_APPROVAL_NOTE}`);
    expect(items[0]!.after).toBe("quotes");
  });
});

describe("owner-scoped listing on the real mount host", () => {
  test("a user's Agent sees only that user's servers; the platform owner only the platform's; knowledge sources are never listed", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-mcp-scope-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePaths(root);
    const now = new Date().toISOString();
    const server = (serverId: string, label: string, extra: Record<string, unknown> = {}) => ({ serverId, label, url: "https://mcp.example.test/mcp", transport: "streamable-http" as const, auth: { kind: "none" as const }, readOnly: true, createdAt: now, ...extra });
    writeSettings(paths, { mcpServers: [server("platform-only", "Platform"), server("kb", "KB", { auth: { kind: "bearer" }, profile: "knowloom", url: normalizeKnowledgeSourceUrl("https://kb.example.test/mcp") })] });
    const tenant = prepareAccountTenant(paths, A).paths;
    writeSettings(tenant, { mcpServers: [server("mine", "Mine", { auth: { kind: "bearer" } })] });
    CredentialStore.open(tenant.credentialsFile).putMcpCredential("mine", { kind: "bearer", accessToken: "secret-token-value" });
    const host = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile), audit: () => {} });
    cleanups.push(() => { void host.close(); });
    expect(host.list(A)).toEqual([{ serverId: "mine", label: "Mine", readOnly: true, credentialConfigured: true }]);
    expect(host.list(PLATFORM_OWNER_ACCOUNT_ID)).toEqual([{ serverId: "platform-only", label: "Platform", readOnly: true, credentialConfigured: false }]);
    expect(host.list(B)).toEqual([]);
    expect(JSON.stringify(host.list(A))).not.toContain("secret-token-value");
    // An id that exists only in another scope, or a knowledge source, is unknown here.
    expect(await host.tools(A, "platform-only")).toEqual({ ok: false, reason: "unknown_server" });
    expect(await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "mine")).toEqual({ ok: false, reason: "unknown_server" });
    expect(await host.tools(PLATFORM_OWNER_ACCOUNT_ID, "kb")).toEqual({ ok: false, reason: "unknown_server" });
  });

  test("tools carry run-time tiers (read-only server hides write tier) and credentials stay out", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-mcp-tools-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePaths(root);
    const mock = startMockMcpServer(); cleanups.push(() => mock.stop());
    const tenant = prepareAccountTenant(paths, A).paths;
    const now = new Date().toISOString();
    const entry = (serverId: string, readOnly: boolean, tools?: Record<string, string[]>) => ({ serverId, label: serverId.toUpperCase(), url: mock.url, transport: "streamable-http" as const, auth: { kind: "bearer" as const }, readOnly, ...(tools === undefined ? {} : { tools }), createdAt: now });
    writeSettings(tenant, { mcpServers: [entry("ro", true), entry("rw", false), entry("deny", false, { deny: ["broken"] })] });
    const store = CredentialStore.open(tenant.credentialsFile);
    for (const id of ["ro", "rw", "deny"]) store.putMcpCredential(id, { kind: "bearer", accessToken: mock.accessToken });
    const host = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile), audit: () => {} });
    cleanups.push(() => { void host.close(); });
    const tiers = async (id: string) => {
      const result = await host.tools(A, id);
      expect(result.ok).toBe(true);
      return result.ok ? Object.fromEntries(result.tools.map(tool => [tool.name, tool.tier])) : {};
    };
    expect(await tiers("ro")).toEqual({ get_quote: "read", broken: "read", submit_order: "denied" });
    expect(await tiers("rw")).toEqual({ get_quote: "read", broken: "read", submit_order: "write" });
    expect(await tiers("deny")).toEqual({ get_quote: "read", broken: "denied", submit_order: "write" });
    expect(JSON.stringify(await host.tools(A, "rw"))).not.toContain(mock.accessToken);
    // A grant carries visible tools only, with the same tiers; a dead upstream degrades to a server without tools.
    const lease = await host.prepare({ runRef: "run-1", serverIds: ["ro", "rw"], ownerAccountId: A, confirmation: { request: async () => "rejected" } as never });
    expect(lease!.grant.servers).toEqual([
      { serverId: "ro", label: "RO", readOnly: true, tools: [{ name: "broken", tier: "read", level: "read" }, { name: "get_quote", tier: "read", level: "read" }], more: 0 },
      { serverId: "rw", label: "RW", readOnly: false, tools: [{ name: "broken", tier: "read", level: "read" }, { name: "get_quote", tier: "read", level: "read" }, { name: "submit_order", tier: "write", level: "write" }], more: 0 },
    ]);
    await lease!.close();
    mock.stop();
    const dead = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile), audit: () => {} });
    cleanups.push(() => { void dead.close(); });
    const lease2 = await dead.prepare({ runRef: "run-2", serverIds: ["ro"], ownerAccountId: A, confirmation: { request: async () => "rejected" } as never });
    expect(lease2!.grant.servers).toEqual([{ serverId: "ro", label: "RO", readOnly: true }]);
    await lease2!.close();
  });
});

/** The owner worker, reduced to revision CAS, id validation, classification and acknowledgement. */
function fakeWorker(initial: Parameters<typeof classifyAgentChange>[0] & { revision: number }, configured: string[]) {
  const state = { def: structuredClone(initial) as typeof initial, writes: [] as Array<{ patch: Record<string, unknown>; acknowledged: string[] }> };
  const updateAgent: SelfUpdateAgent = async (_owner, _id, body) => {
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    const next = { ...state.def, ...body.patch } as typeof state.def;
    const fresh = next.mcpServers.filter(id => !state.def.mcpServers.includes(id));
    if (fresh.some(id => !configured.includes(id))) return { status: 400, body: { code: "mcp_server_unknown" } };
    const { items } = classifyAgentChange(state.def, next);
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    state.def = { ...next, revision: state.def.revision + 1 };
    state.writes.push({ patch: body.patch, acknowledged: body.acknowledged });
    return { status: 200, body: { revision: state.def.revision, items } };
  };
  return { state, updateAgent };
}

function serviceFixture(host: McpMountHost | undefined, mounted: string[] = ["notes"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-mcp-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low", mcpServers: mounted });
  const worker = fakeWorker(agent, ["quotes", "notes"]);
  const state = { self: null as SelfExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { state.self = a.self ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => state.await.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, updateAgent: worker.updateAgent,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, ...(host === undefined ? {} : { mcp: host }), loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const start = async (owner = A) => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: owner, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => state.self !== null);
    return { id, self: state.self! };
  };
  return { service, worker, start };
}

describe("through the personal service", () => {
  test("describe lists the owner's in-scope servers with the mounted flag; mcp_list and mcp_tools answer for the owner", async () => {
    const { host, seen } = fakeHost({ [A]: [QUOTES, NOTES] });
    const f = serviceFixture(host);
    const { self } = await f.start();
    const described = await self.invoke("describe", {}, ctx()) as { resources: { mcp_servers?: unknown }; available_operations: string[] };
    expect(described.resources.mcp_servers).toEqual([
      { id: "quotes", label: "Quotes", read_only: false, mounted: false },
      { id: "notes", label: "Notes", read_only: true, mounted: true },
    ]);
    expect(described.available_operations).toEqual(expect.arrayContaining(["mcp_list", "mcp_tools"]));
    expect(JSON.stringify(described)).not.toMatch(/token|url/iu);
    const listed = await self.invoke("mcp_list", {}, ctx()) as { servers: Array<{ id: string; mounted: boolean }> };
    expect(listed.servers.map(server => [server.id, server.mounted])).toEqual([["quotes", false], ["notes", true]]);
    const tools = await self.invoke("mcp_tools", { server_id: "quotes" }, ctx()) as { tools: Array<{ name: string; tier: string }> };
    expect(tools.tools.map(tool => tool.tier)).toEqual(["read", "write", "denied"]);
    await expect(self.invoke("mcp_tools", { server_id: "ghost" }, ctx())).rejects.toMatchObject({ code: "self_mcp_server_unknown" });
    expect(seen.filter(entry => !entry.includes(A))).toEqual([]);
  });

  test("without an MCP host the operations are unavailable and describe has no server list", async () => {
    const f = serviceFixture(undefined, []);
    const { self } = await f.start();
    const described = await self.invoke("describe", {}, ctx()) as { resources: { mcp_servers?: unknown }; unavailable: Array<{ op: string; code: string }> };
    expect(described.resources.mcp_servers).toBeUndefined();
    expect(described.unavailable).toContainEqual({ op: "mcp_list", code: "self_unavailable" });
    await expect(self.invoke("mcp_list", {}, ctx())).rejects.toMatchObject({ code: "self_unavailable" });
  });

  test("a mounting proposal becomes an owner approval and is not applied; the approval names the label and per-call confirmation", async () => {
    const { host } = fakeHost({ [A]: [QUOTES, NOTES] });
    const f = serviceFixture(host);
    const { id, self } = await f.start();
    const call = self.invoke("update_config", { expected_revision: 1, patch: { mcpServers: ["notes", "quotes"] } }, ctx());
    // The call waits for the owner: the Change exists and nothing is written while it does.
    await until(() => f.service.changesOfRun(A, id).length === 1);
    expect(f.worker.state.writes).toEqual([]);
    const task = await f.service.task(A, id);
    expect(task.status).toBe("waiting_for_approval");
    const item = task.selfApprovals![0]!.items.find(entry => entry.key === "mcpServers+:quotes")!;
    expect(item).toMatchObject({ field: "mcpServers", tier: "confirm", action: "add", label: "MCP 服务：quotes" });
    expect(item.after).toContain("Quotes");
    expect(item.after).toContain("写操作工具仍需每次调用时由用户确认");
    // Only the owner's approval writes it, with the frozen key; the model never acknowledges.
    const approval = task.selfApprovals![0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(await call).toMatchObject({ agent_revision: 2, effective: "future_run" });
    expect(f.worker.state.writes).toEqual([{ patch: { mcpServers: ["notes", "quotes"] }, acknowledged: ["mcpServers+:quotes"] }]);
  });

  test("removing a server applies directly; an unknown id is refused and creates no approval", async () => {
    const { host } = fakeHost({ [A]: [QUOTES, NOTES] });
    const f = serviceFixture(host);
    const { id, self } = await f.start();
    await expect(self.invoke("update_config", { expected_revision: 1, patch: { mcpServers: ["ghost"] } }, ctx())).rejects.toMatchObject({ code: "self_invalid_input" });
    expect(f.worker.state.writes).toEqual([]);
    expect((await f.service.task(A, id)).selfApprovals).toBeUndefined();
    const removed = await self.invoke("update_config", { expected_revision: 1, patch: { mcpServers: [] } }, ctx());
    expect(removed).toEqual({ agent_revision: 2, effective: "future_run", changed: ["mcpServers"] });
    expect(f.worker.state.writes).toEqual([{ patch: { mcpServers: [] }, acknowledged: [] }]);
  });
});
