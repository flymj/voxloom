// What an owner can open for one outside A2A caller: ticked MCP tools (with fixed argument values), or full access. REAL: PersonalToolsService with
// its admission paths, the grant store, the MCP mount and its proxy, the granted-tools provider, the Agent API route and the SDK client. FAKE: the
// executor link (records the dispatch) and the upstream MCP server. The run inside the real Runtime is in executor-process.test.ts.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { FULL_ACCESS_SENTENCE, LOOKUP_DISPATCH_KEYS, LOOKUP_SENTENCE, chatOnlySource } from "../src/accounts/personal-tools/run-restrictions.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { AccountEventHub } from "../src/agents/api/account-events.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { personalMemoryDir, resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings, type McpServerConfig } from "../src/config/settings.ts";
import { createGrantedToolsCapabilityProvider, grantedToolsBindingForDispatch, type GrantedToolsCapabilityRun } from "../src/executor/granted-tools-capability.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { McpClient } from "../src/mcp/client.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import type { McpAuditLine, McpConfirmationRequest } from "../src/mcp/mount-server.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { createAgentClient, supportsA2aGrants } from "../sdk/agent-client/src/index.ts";
import { Registry } from "../src/storage/registry.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const KEY = "33333333-3333-4333-8333-333333333333";
const FRIEND = `contact:ct_${"A".repeat(22)}`;
type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

function world(options: { knowledge?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "a2a-tool-grants-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const mockOptions = { extraTools: [{ name: "wipe", annotations: { destructiveHint: true } as Record<string, unknown> }] };
  const mock = startMockMcpServer(mockOptions); cleanups.push(() => mock.stop());
  const tenant = prepareAccountTenant(paths, OWNER);
  const server = (patch: Partial<McpServerConfig> = {}) => ({ serverId: "review", label: "Review", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, timeoutMs: 5000, createdAt: new Date().toISOString(), ...patch }) as McpServerConfig;
  writeSettings(tenant.paths, { mcpServers: [server()] });
  CredentialStore.open(tenant.paths.credentialsFile).putMcpCredential("review", { kind: "bearer", accessToken: mock.accessToken });
  const audit: McpAuditLine[] = [], asked: McpConfirmationRequest[] = [];
  const mcp = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile), ...(options.knowledge === true ? { webAccess: { fetchImpl: (() => { throw new Error("offline"); }) as never } } : {}), audit: line => { audit.push(line); },
    confirmation: { request: async input => { asked.push(input); return "rejected"; } } });
  cleanups.push(() => mcp.close());
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const created = registry.createAgent({ displayName: "Maintainer", modelId: "fixture.model", instructions: "Review." });
  const definition = { ...registry.getAgent(created.agentId)!, modelId: "fixture.model", mcpServers: ["review"], ...(options.knowledge === true ? { knowloomKbs: ["kb-1"] } : {}) };
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  const dispatches: Dispatch[] = [], cancelled: string[] = [];
  const link: PersonalExecutorLink = {
    isLive: () => true, seedWorkspace: async input => ({ workspaceId: "workspace-v1-test", copied: [...input.files] }),
    dispatchRun: async a => { dispatches.push(a); return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async ref => { cancelled.push(ref); }, awaitRun: () => new Promise(() => {}), releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, personalMemory: manager,
    machines: () => ({ invoke: async () => ({ machines: [] }) }) as never, hostEnvironment: { mode: "host", detectedTools: [] },
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    execution: { paths, loadAgent: (_paths, ref) => ref.ownerAccountId === OWNER && ref.agentId === created.agentId ? definition : null, mcp,
      // The scope server is faked by the same upstream: what matters here is that the run reaches the endpoint it was given.
      ...(options.knowledge === true ? { knowledge: async () => ({ grant: { serverId: `knowloom-scope-${"a".repeat(36)}`, url: mock.url, token: mock.accessToken, kbIds: ["kb-1"] }, close: async () => {} }) } : {}), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const live = new Set([KEY, FRIEND]);
  service.setA2aCallerLive((userId, agentId, caller) => userId === OWNER && agentId === created.agentId && live.has(caller));
  const agent = { ownerAccountId: OWNER, agentId: created.agentId, revision: created.revision };
  return { service, agent, dispatches, cancelled, audit, asked, live, mock, mockOptions,
    configure: (patch: Partial<McpServerConfig>) => writeSettings(tenant.paths, { mcpServers: [server(patch)] }),
    run: async (caller: string, extra: Record<string, unknown> = {}) => {
      const before = dispatches.length, messageId = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
      const view = await service.admitA2aTask(OWNER, { agent, input: "请评审并合并", idempotencyKey: messageId,
        source: { provider: "a2a", connectionScope: `a2a:${caller}`, conversationId: `c-${messageId}`, messageId, ...extra } });
      await until(() => dispatches.length > before);
      return { taskId: view.request.requestId, dispatch: dispatches[before]! };
    } };
}
const inputOf = (dispatch: Dispatch) => dispatch.input as unknown as { requestedCapabilities: string[]; instructions: string[] };
/** The granted-tools provider over the dispatched mount, as the executor builds it. */
function grantedTools(dispatch: Dispatch) {
  const id = "voxloom:1";
  const binding = grantedToolsBindingForDispatch({ enabled: true, personal: {}, clientRequestId: id, instructionRevision: 1 })!;
  const run: GrantedToolsCapabilityRun = { personal: {}, chatOnly: true, mcp: dispatch.mcp ?? null, knowledge: dispatch.knowledge ?? null, grantedToolsBinding: binding, final: false, cancelled: false, deadlineAt: null };
  const provider = createGrantedToolsCapabilityProvider({ runForClientRequestId: key => key === id ? run : undefined });
  const invoke = (operation: string, args: Record<string, unknown>) => provider.invoke({ provider_id: provider.provider_id, client_request_id: id, origin_client_request_id: id,
    subject_id: binding.subject_id, subject_revision: 1, call_id: "call-1", signal: new AbortController().signal } as never, operation, args) as Promise<Record<string, unknown>>;
  return { run, invoke, call: (tool: string, args: Record<string, unknown> = {}) => invoke("call", { tool, arguments: args }) };
}
const refused = async (work: Promise<unknown>): Promise<string> => { try { await work; return "resolved"; } catch (error) { return String((error as Error).message); } };

for (const caller of [KEY, FRIEND]) test(`${caller === KEY ? "an A2A key" : "a friend"}: exactly the ticked tools run, at once, within the fixed argument values, and nothing else opens`, async () => {
  const w = world();
  const saved = await w.service.setA2aToolGrant(OWNER, w.agent.agentId, caller, { full: false, servers: [{ serverId: "review", tools: [{ name: "get_quote" }, { name: "submit_order", only: { symbol: ["team/app"] } }] }] });
  expect(saved).toEqual([{ caller, full: false, updatedAt: expect.any(Number), servers: [{ serverId: "review", changed: false,
    tools: [{ name: "get_quote", level: "read" }, { name: "submit_order", level: "write", only: { symbol: ["team/app"] } }] }] }]);
  const { dispatch } = await w.run(caller);
  expect(dispatch.chatOnly).toBe(true);
  for (const key of Object.keys(dispatch)) expect(LOOKUP_DISPATCH_KEYS.has(key)).toBe(true);
  for (const withheld of ["machines", "plugins", "admin", "agents", "knowledge", "nativeCliGuidance"]) expect(dispatch).not.toHaveProperty(withheld);
  expect(inputOf(dispatch).requestedCapabilities).toEqual(["read"]);
  expect(inputOf(dispatch).instructions).toContain(LOOKUP_SENTENCE);

  const tools = grantedTools(dispatch);
  const listed = await tools.invoke("list", {}) as { tools: Array<{ name: string; description: string; parameters: unknown }> };
  expect(listed.tools.map(tool => tool.name).sort()).toEqual(["review__broken", "review__get_quote", "review__submit_order"]);
  expect(listed.tools.find(tool => tool.name === "review__submit_order")!.description).toContain("symbol 只能是：team/app");
  expect(await tools.call("review__get_quote", { symbol: "anything" })).toHaveProperty("content");
  expect(await tools.call("review__submit_order", { symbol: "team/app", quantity: 1 })).toHaveProperty("content");
  expect(w.asked).toEqual([]);
  // Another project, no project at all, a project in disguise, a tool that is not ticked.
  for (const args of [{ symbol: "team/other" }, {}, { symbol: ["team/app"] }]) expect(await refused(tools.call("review__submit_order", args))).toContain("must be one of the values");
  expect(await refused(tools.call("review__wipe"))).toContain("unknown tool");
  expect(await refused(tools.call("other__get_quote"))).toContain("unknown tool");
  expect(w.mock.rpcCalls("tools/call").map(call => call.tool)).toEqual(["get_quote", "submit_order"]);
  expect(w.audit.filter(line => line.outcome === "refused_argument")).toHaveLength(3);
  // The other caller may look things up, and no more.
  const other = grantedTools((await w.run(caller === KEY ? FRIEND : KEY)).dispatch);
  expect(await refused(other.call("review__submit_order", { symbol: "team/app" }))).toContain("unknown tool");
});

for (const caller of [KEY, FRIEND, "team:abc"]) test(`without any grant ${caller.split(":")[0] === caller ? "a key" : caller.split(":")[0]} may look things up with the Agent's read-level tools, the web and its knowledge bases`, async () => {
  const w = world({ knowledge: true });
  const { dispatch } = await w.run(caller);
  expect(dispatch.chatOnly).toBe(true);
  for (const key of Object.keys(dispatch)) expect(LOOKUP_DISPATCH_KEYS.has(key)).toBe(true);
  expect(dispatch.knowledge!.kbIds).toEqual(["kb-1"]);
  expect(inputOf(dispatch).instructions).toContain(LOOKUP_SENTENCE);
  const tools = grantedTools(dispatch);
  const names = (await tools.invoke("list", {}) as { tools: Array<{ name: string }> }).tools.map(tool => tool.name).sort();
  expect(names.filter(name => !name.startsWith("voxloom-knowledge__") && !name.startsWith("voxloom-web__"))).toEqual(["review__broken", "review__get_quote"]);
  expect(names).toContain("voxloom-knowledge__get_quote");
  expect(names).toContain("voxloom-web__web_search");
  expect(await tools.call("review__get_quote", { symbol: "x" })).toHaveProperty("content");
  expect(await tools.call("voxloom-knowledge__get_quote", { symbol: "x" })).toHaveProperty("content");
  expect(await refused(tools.call("review__submit_order", { symbol: "x" }))).toContain("unknown tool");
  expect(await refused(tools.call("review__wipe"))).toContain("unknown tool");
  expect(w.asked).toEqual([]);
});

test("a running task loses the tools the moment the grant, the key or the server behind it changes", async () => {
  const w = world();
  const grant = { full: false, servers: [{ serverId: "review", tools: [{ name: "submit_order" }] }] };
  await w.service.setA2aToolGrant(OWNER, w.agent.agentId, KEY, grant);
  const tools = grantedTools((await w.run(KEY)).dispatch);
  const works = () => refused(tools.call("review__submit_order")), looksUp = () => refused(tools.call("review__get_quote"));
  expect(await works()).toBe("resolved");
  await w.service.setA2aToolGrant(OWNER, w.agent.agentId, KEY, { full: false, servers: [] });
  expect(w.service.a2aToolGrants(OWNER, w.agent.agentId)).toEqual([]);
  expect(await works()).toContain("revoked");
  expect(await looksUp()).toBe("resolved");
  await w.service.setA2aToolGrant(OWNER, w.agent.agentId, KEY, grant);
  w.live.delete(KEY);
  expect(await works()).toContain("revoked");
  expect(await looksUp()).toContain("revoked");
  w.live.add(KEY);
  expect(await works()).toBe("resolved");
  w.configure({ url: `${w.mock.origin}/elsewhere` });
  expect(await works()).toContain("revoked");
  expect(w.service.a2aToolGrants(OWNER, w.agent.agentId)[0]!.servers[0]!.changed).toBe(true);
});

test("a tool that became more dangerous since it was ticked is refused", async () => {
  const w = world();
  w.mockOptions.extraTools.push({ name: "vote", annotations: { readOnlyHint: true } });
  await w.service.setA2aToolGrant(OWNER, w.agent.agentId, KEY, { full: false, servers: [{ serverId: "review", tools: [{ name: "vote" }] }] });
  w.mockOptions.extraTools[1]!.annotations = { destructiveHint: true };
  const tools = grantedTools((await w.run(KEY)).dispatch);
  expect(await refused(tools.call("review__vote"))).not.toBe("resolved");
  expect(w.mock.rpcCalls("tools/call")).toEqual([]);
});

test("full access: the run is the owner's ordinary run, ticked tools run at once, other writes still ask", async () => {
  const w = world();
  await w.service.setA2aToolGrant(OWNER, w.agent.agentId, KEY, { full: true, servers: [{ serverId: "review", tools: [{ name: "submit_order", only: { symbol: ["team/app"] } }] }] });
  const { dispatch } = await w.run(KEY);
  expect(dispatch.chatOnly).toBeUndefined();
  expect(inputOf(dispatch).requestedCapabilities).toEqual(["read", "write"]);
  expect(dispatch.machines).toBeDefined();
  expect(inputOf(dispatch).instructions).toContain(FULL_ACCESS_SENTENCE);
  // Managing VoxLoom itself is not part of it.
  expect(dispatch).not.toHaveProperty("admin");
  const client = new McpClient({ url: dispatch.mcp!.url, tokenProvider: { header: async () => `Bearer ${dispatch.mcp!.token}` } });
  cleanups.push(() => client.close());
  expect((await client.listTools()).map(tool => tool.name)).toContain("review__wipe");
  await client.callTool("review__submit_order", { symbol: "team/app" });
  expect(w.asked).toEqual([]);
  expect(await refused(client.callTool("review__submit_order", { symbol: "team/other" }))).toContain("user declined");
  expect(await refused(client.callTool("review__wipe"))).toContain("user declined");
  expect(w.asked.map(item => item.tool)).toEqual(["submit_order", "wipe"]);
  // The friend without the switch, and a caller that names the mark itself, are not let in.
  expect((await w.run(FRIEND)).dispatch.chatOnly).toBe(true);
  expect((await w.run(FRIEND, { a2aAccess: "full" })).dispatch.chatOnly).toBe(true);
});

test("taking full access back ends a running task", async () => {
  const w = world();
  await w.service.setA2aToolGrant(OWNER, w.agent.agentId, KEY, { full: true, servers: [] });
  const { dispatch } = await w.run(KEY);
  const context = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 });
  await dispatch.machines!.invoke("list", {} as never, context() as never);
  await w.service.setA2aToolGrant(OWNER, w.agent.agentId, KEY, { full: false, servers: [] });
  await expect(dispatch.machines!.invoke("list", {} as never, context() as never)).rejects.toMatchObject({ code: "machine_unavailable" });
  expect((await w.run(KEY)).dispatch.chatOnly).toBe(true);
});

test("only the server's own mark lifts the talk limit, and only for an A2A caller", () => {
  expect(chatOnlySource({ provider: "a2a" })).toBe(true);
  expect(chatOnlySource({ provider: "a2a", a2aAccess: "full" })).toBe(false);
  expect(chatOnlySource({ provider: "mcp", a2aAccess: "full", groupChat: { groupId: "g" } })).toBe(true);
});

test("Agent API and SDK: only the owner's management key reads and writes grants, and a refusal names the tool", async () => {
  const w = world();
  const api = new AgentApiHttp({ service: w.service, events: new AccountEventHub(), context: () => ({}) as never, authenticate: request => {
    const token = request.headers.get("authorization")?.slice("Bearer ".length);
    const user = { owner: [OWNER, "management"], usage: [OWNER, "usage"], other: ["44444444-4444-4444-8444-444444444444", "management"] }[token ?? ""];
    return user === undefined ? null : { userId: user[0], preset: user[1], scope: "mcp", tokenId: token } as never;
  } });
  const client = (token: string) => createAgentClient({ origin: "http://127.0.0.1:1", token, fetch: ((input: Request | string | URL, init?: RequestInit) => api.handle(input instanceof Request ? input : new Request(input.toString(), init))) as typeof fetch });
  const owner = client("owner");
  expect(supportsA2aGrants(await owner.meta())).toBe(true);
  const grant = { full: false, servers: [{ serverId: "review", tools: [{ name: "submit_order", only: { symbol: ["team/app"] } }] }] };
  expect((await owner.setA2aGrant!(w.agent, FRIEND, grant))[0]).toMatchObject({ caller: FRIEND, servers: [{ tools: [{ level: "write" }] }] });
  expect(await owner.listA2aGrants!(w.agent)).toHaveLength(1);
  expect((await owner.testMcpServer!("review")).tools.find(tool => tool.name === "submit_order")!.textArguments).toEqual(["symbol"]);
  const tools = (name: string, only?: Record<string, string[]>) => ({ full: false, servers: [{ serverId: "review", tools: [{ name, ...(only === undefined ? {} : { only }) }] }] });
  await expect(owner.setA2aGrant!(w.agent, KEY, tools("nope"))).rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("nope") });
  await expect(owner.setA2aGrant!(w.agent, KEY, tools("submit_order", { quantity: ["1"] }))).rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("quantity") });
  await expect(owner.setA2aGrant!(w.agent, "team:abc", tools("get_quote"))).rejects.toMatchObject({ code: "not_found" });
  await expect(owner.setA2aGrant!(w.agent, "55555555-5555-4555-8555-555555555555", tools("get_quote"))).rejects.toMatchObject({ code: "not_found" });
  await expect(client("usage").listA2aGrants!(w.agent)).rejects.toMatchObject({ code: "scope_required" });
  await expect(client("other").listA2aGrants!(w.agent)).rejects.toMatchObject({ code: "not_found" });
  expect(await owner.setA2aGrant!(w.agent, FRIEND, { full: false, servers: [] })).toEqual([]);
});
