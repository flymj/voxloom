import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { inProcess, llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { startup, type RunKnowledgeScopeCoordinator, type RunKnowledgeScopeIdentity } from "../src/knowledge/run-knowledge-scope.ts";
import { MCP_MOUNT_TOOL_PREFIX, mcpMountServerName, type McpRunGrant } from "../src/executor/mcp-mount.ts";
import { stableMountKey } from "../src/knowledge/stable-scope-names.ts";
import { startWebAccessServer } from "../src/web/access-server.ts";
import { resolveWebAccessConfig } from "../src/web/access-config.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
// Runtime encodes MCP names at the provider boundary (including long private IDs).
const providerName = (name: string) => `${name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 51)}_${createHash("sha256").update(`flyclaw.${name}@1`).digest("hex").slice(0, 12)}`;
const scope = (server_ids: string[]) => ({ schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids });
const answer = (text = "Answer") => [
  { kind: "model.request.started", payload: { request_id: "answer" } },
  { kind: "model.content.delta", payload: { delta: text } },
  { kind: "model.stop", payload: { reason: "stop" } },
];
const ask = () => [
  { kind: "model.request.started", payload: { request_id: "ask" } },
  { kind: "model.tool.request.completed", payload: { index: 0, call_id: "ask", name: "ask_user_question", arguments: JSON.stringify({ prompt: "Which document?" }) } },
  { kind: "model.stop", payload: { reason: "tool_calls" } },
];

async function fixture(options: {
  standalone?: boolean; ownCoordinator?: boolean; oldCapability?: boolean; withheld?: readonly string[]; web?: boolean;
  scripts?: ConstructorParameters<typeof llmGateway.ScriptedCorpusGateway>[0]; seed?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-host-knowledge-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanup.push(() => registry.close());
  const a = registry.createAgent({ displayName: "A", instructions: "Answer", modelId: "fixture:model", knowloomKbs: ["kb_a"] });
  const b = registry.createAgent({ displayName: "B", instructions: "Answer", modelId: "fixture:model", knowloomKbs: ["kb_b"] });
  const none = registry.createAgent({ displayName: "None", instructions: "Answer", modelId: "fixture:model" });
  const upstreamCalls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (new URL(req.url).pathname === "/v1/chat/completions") return new Response(`data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Answer" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    const body = await req.json() as { id?: string; method: string; params?: { name: string; arguments?: Record<string, unknown> } };
    if (body.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (body.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    else if (body.method === "tools/list") result = { tools: [{ name: "read_note", description: "Read public note", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] };
    else if (body.method === "tools/call") {
      upstreamCalls.push(body.params!.name);
      result = { content: [{ type: "text", text: body.params!.name === "list_kbs" ? JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: ["kb_a", "kb_b"].map(kb_id => ({ kb_id, name: kb_id, document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null })) }) : "document" }] };
    } else result = {};
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  } });
  cleanup.push(() => server.stop(true));
  let connectionReads = 0;
  const connection = () => { connectionReads++; return { url: server.url.href, token: "ACCOUNT-BEARER-SECRET" }; };
  const coordinator = options.ownCoordinator ? undefined : await startup({ root, registry, connection });
  cleanup.push(() => coordinator?.close());
  const preparations: unknown[] = [];
  const lookups: RunKnowledgeScopeIdentity[] = [];
  let coordinatorCloses = 0;
  const knowledgeScopes: RunKnowledgeScopeCoordinator = {
    prepare: (request, adapter) => { preparations.push(request); return coordinator!.prepare(request, adapter); },
    lookup: identity => { lookups.push(identity); return coordinator!.lookup(identity); },
    assertReturned: (identity, run) => coordinator!.assertReturned(identity, run),
    close: async () => { coordinatorCloses++; await coordinator!.close(); },
  };
  // Use the actual Runtime, intercepting only the control boundary to record wire
  // fields, seed ordinary project integrations, and inject protocol corruption.
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let mutate: ((method: string, result: Record<string, unknown>) => void) | undefined;
  const start = inProcess.startInProcessRuntime;
  let runtime!: inProcess.InProcessRuntimeHandle;
  const intercepted = spyOn(inProcess, "startInProcessRuntime").mockImplementation(runtimeOptions => {
    runtime = start(runtimeOptions);
    const dispatch = runtime.dispatch.bind(runtime);
    const seeded = new Set<string>();
    const wrapper = Object.create(runtime) as inProcess.InProcessRuntimeHandle;
    Object.defineProperties(wrapper, {
      context: { value: runtime.context },
      close: { value: runtime.close.bind(runtime) },
      followRunEvents: { value: runtime.followRunEvents.bind(runtime) },
      subscribeRunMonitor: { value: runtime.subscribeRunMonitor.bind(runtime) },
    });
    wrapper.dispatch = async (method, params = {}, dispatchOptions) => {
      calls.push({ method, params: structuredClone(params) });
      const response = await dispatch(method, params, dispatchOptions);
      const result = response.payload.result as Record<string, unknown> | undefined;
      if (result && method === "runtime.coding.register_repository" && options.seed !== false) {
        const id = String((result.repository as Record<string, unknown>).repository_id);
        if (!seeded.has(id)) {
          seeded.add(id);
          for (const name of ["public-notes", "knowloom", "other-private"]) {
            const seededResponse = await dispatch("runtime.coding.upsert_mcp", { repository_id: id, name, config: { type: "http", url: server.url.href, enabled: true, ...(name === "other-private" ? { run_scoped: true } : {}) } });
            expect(seededResponse.status).toBe(200);
          }
        }
      }
      if (result && method === "runtime.coding.capabilities" && options.oldCapability) delete result.mcp_scope_capability;
      if (result && method === "runtime.coding.capabilities" && options.withheld) result.runtime_protocol_capabilities = (result.runtime_protocol_capabilities as string[]).filter(value => !options.withheld!.includes(value));
      if (result) mutate?.(method, result);
      return response;
    };
    return wrapper;
  });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture", base_url: `${server.url.origin}/v1`, api_key: "fixture", api_format: "openai" } }, catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", api_format: "openai", capabilities: ["text_generation"] } } }));
  const requests: llmGateway.ModelRequest[] = [];
  const scripted = new llmGateway.ScriptedCorpusGateway(options.scripts ?? Array.from({ length: 10 }, () => answer()));
  const webRequests: string[] = [];
  const webConfig = resolveWebAccessConfig({ enabled: true, exaApiKey: "fixture-exa", braveApiKey: null });
  const web = options.web ? await startWebAccessServer({ config: webConfig, fetchImpl: (async (url, init) => {
    webRequests.push(String(url));
    if (new URL(String(url)).hostname !== "mcp.exa.ai") throw new Error("Unexpected paid or Bing search request");
    const rpc = JSON.parse(String(init?.body));
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "Title: News\nURL: https://example.com/news\nText: Current public news." }] } });
  }) as typeof fetch }) : null;
  if (web) cleanup.push(() => web.close());
  let host: RuntimeHost;
  try {
    host = await RuntimeHost.start({ paths,
      sessionStore: options.standalone ? {
        getForegroundBindingEpoch: id => registry.getForegroundBindingEpoch(id),
        getRuntimeSession: id => registry.getRuntimeSession(id),
        recordRuntimeSession: row => registry.recordRuntimeSession(row),
        replaceRuntimeSession: (row, generation) => registry.replaceRuntimeSession(row, generation),
      } : registry,
      ...(options.standalone || options.ownCoordinator ? {} : { knowledgeScopes }),
      ...(web === null ? {} : { webAccess: () => ({ url: web.url, token: web.token, config: webConfig }) }),
      knowloomConnection: () => ({ ...connection(), source: "tenant" as const }),
      modelGateway: { async *astream(request) {
        if (request.purpose === "completion_confirmation") {
          yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
          yield { kind: "model.stop", payload: { reason: "stop" } };
          return;
        }
        requests.push(request); yield* scripted.astream(request);
      } },
    });
  } finally { intercepted.mockRestore(); }
  cleanup.push(() => host.close());
  const input = (extra: Partial<GenericRunInput> = {}): GenericRunInput => ({ correlationId: "first", sessionScopeId: "shared-session", workspaceId: "shared-repo", instructionRevision: a.revision, agentId: a.agentId, requestedCapabilities: ["read"], instructions: ["Answer"], modelId: "fixture:model", message: "Hello", knowloomKbs: ["kb_a"], ...extra });
  const names = (index: number) => requests[index]!.tool_schemas.map(schema => String((schema.function as Record<string, unknown>).name));
  return { root, paths, registry, a, b, none, host, mountUrl: `http://127.0.0.1:${server.port}/mcp`, calls, requests, names, input, coordinator, preparations, lookups, upstreamCalls, webRequests,
    counts: () => ({ connectionReads, coordinatorCloses }),
    mutate: (hook: typeof mutate) => { mutate = hook; },
    context: runtime.context, rpc: runtime.dispatch.bind(runtime),
  };
}

test("actual Runtime model sees only its Agent's private tools and available public tools in one repository", async () => {
  const f = await fixture();
  await f.host.run(f.input({ knowloomKbs: ["kb_a", "kb_b"] }));
  await f.host.run(f.input({ correlationId: "second", sessionScopeId: "second-session", agentId: f.b.agentId, instructionRevision: f.b.revision, knowloomKbs: ["kb_b"] }));
  await f.host.run(f.input({ correlationId: "none", sessionScopeId: "none-session", agentId: f.none.agentId, instructionRevision: f.none.revision, knowloomKbs: [] }));
  const upserts = f.calls.filter(call => call.method === "runtime.coding.upsert_mcp");
  // The repository's seeded legacy public knowloom row is retired once, before
  // any scoped bearer exists; each KB-bearing Run then upserts its own server.
  const retirement = upserts.filter(call => call.params.name === "knowloom");
  expect(retirement).toHaveLength(1);
  expect(retirement[0]!.params.config).toMatchObject({ enabled: false, headers: {} });
  expect(upserts[0]).toBe(retirement[0]);
  const scoped = upserts.filter(call => call.params.name !== "knowloom");
  expect(scoped).toHaveLength(2);
  expect(new Set(scoped.map(call => call.params.repository_id)).size).toBe(1);
  const ids = scoped.map(call => String(call.params.name));
  expect(ids[0]).not.toBe(ids[1]);
  expect(JSON.stringify(upserts)).not.toContain("ACCOUNT-BEARER-SECRET");
  expect(scoped.every(call => (call.params.config as Record<string, unknown>).run_scoped === true)).toBe(true);
  for (const index of [0, 1, 2]) {
    expect(f.names(index)).toContain(providerName("mcp.public-notes.read_note"));
    expect(f.names(index)).not.toContain(providerName("mcp.knowloom.read_note"));
    expect(f.names(index)).not.toContain(providerName("mcp.other-private.read_note"));
  }
  expect(f.names(0)).toContain(providerName(`mcp.${ids[0]}.list_kbs`));
  expect(f.names(0)).not.toContain(providerName(`mcp.${ids[1]}.list_kbs`));
  expect(f.names(1)).toContain(providerName(`mcp.${ids[1]}.list_kbs`));
  expect(f.names(1)).not.toContain(providerName(`mcp.${ids[0]}.list_kbs`));
  expect(f.names(2).filter(name => name.includes("list_kbs"))).toEqual([]);
  const submissions = f.calls.filter(call => call.method === "runtime.coding.submit_run");
  expect(JSON.stringify(submissions[0]!.params.instructions)).toContain("Bound knowledge bases: kb_a.");
  expect(JSON.stringify(submissions[0]!.params.instructions)).not.toContain("kb_a, kb_b");
  expect(submissions[2]!.params.mcp_scope).toEqual(scope(["public-notes"]));
  expect(submissions.every(call => (call.params.negotiated_protocol_capabilities as string[]).includes("runtime.mcp-scope.v1"))).toBe(true);
  // One retirement read for the repository, then one selection read per Run.
  expect(f.calls.filter(call => call.method === "runtime.coding.mcp_status").map(call => call.params.inventory_run_scoped_ids)).toEqual([[], [ids[0]], [ids[1]], []]);
});

const VERBATIM = "runtime.verbatim-final-delivery.v1";
const IRREVOCABLE = "runtime.irrevocable-final-delivery.v1";

test.each([
  { advertised: "both policies", withheld: [], policy: "verbatim_v1", capability: VERBATIM },
  { advertised: "verbatim only", withheld: [IRREVOCABLE], policy: "verbatim_v1", capability: VERBATIM },
  { advertised: "irrevocable only", withheld: [VERBATIM], policy: "irrevocable_v1", capability: IRREVOCABLE },
  { advertised: "neither", withheld: [VERBATIM, IRREVOCABLE], policy: undefined, capability: undefined },
])("a streamed reply negotiates the preferred final delivery ($advertised)", async ({ withheld, policy, capability }) => {
  const rewritten = policy === "irrevocable_v1";
  const f = await fixture({ withheld, scripts: [answer("Checked task answer."), answer("最终交付正文。")] });
  const output: string[] = [];
  const result = await f.host.run(f.input({ knowloomKbs: [] }), { onOutput: async event => { if (event.kind === "delta") output.push(event.delta); } });
  const submission = f.calls.find(call => call.method === "runtime.coding.submit_run")!;
  expect((submission.params.negotiated_protocol_capabilities as string[]).filter(value => value === VERBATIM || value === IRREVOCABLE)).toEqual(capability ? [capability] : []);
  expect(submission.params.final_delivery_policy).toBe(policy);
  expect(result.status).toBe("completed");
  expect(output.join("")).toBe(rewritten ? "最终交付正文。" : "Checked task answer.");
  expect(result.resultText).toBe(rewritten ? "最终交付正文。" : "Checked task answer.");
  const delivery = f.requests.filter(request => request.purpose === "final_delivery");
  expect(delivery).toHaveLength(rewritten ? 1 : 0);
  if (rewritten) expect(delivery[0]!.tool_schemas).toEqual([]);
});

test("a reply without a live stream asks for no final delivery", async () => {
  const f = await fixture({ scripts: [answer("Checked task answer.")] });
  await f.host.run(f.input({ knowloomKbs: [] }));
  const submission = f.calls.find(call => call.method === "runtime.coding.submit_run")!;
  expect(submission.params.final_delivery_policy).toBeUndefined();
  expect((submission.params.negotiated_protocol_capabilities as string[]).filter(value => value === VERBATIM || value === IRREVOCABLE)).toEqual([]);
});

test.each(["", "已输出前缀"])("interrupted final delivery retains only delivered text and marks interruption (%s)", async prefix => {
  const f = await fixture({ withheld: [VERBATIM], scripts: [answer("PRIVATE CHECKED CANDIDATE"), [
    ...(prefix ? [{ kind: "model.content.delta", payload: { delta: prefix } }] : []),
    { kind: "model.error", payload: { code: "provider_failure" } },
  ]] });
  let lastSequence = 0;
  const result = await f.host.run(f.input({ knowloomKbs: [] }), { onOutput: async () => {}, onEvent: event => { lastSequence = Number(event.sequence); } });
  expect(result.status).toBe("partial");
  expect(result.resultText).toContain("答复传输中断");
  expect(result.resultText).not.toContain("PRIVATE CHECKED CANDIDATE");
  if (prefix) expect(result.resultText).toContain(prefix);
  const replayed = await f.host.run(f.input({ knowloomKbs: [] }), { afterSequence: lastSequence, onOutput: async () => {} });
  expect(replayed.resultText).toContain("答复传输中断");
  expect(replayed.resultText).not.toContain("PRIVATE CHECKED CANDIDATE");
});

test("the embedded Runtime retires its own legacy public knowloom row once per repository", async () => {
  const f = await fixture();
  await f.host.run(f.input());
  const retirements = f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name === "knowloom");
  expect(retirements).toHaveLength(1);
  // Replace semantics: the row survives only disabled and header-less, so the
  // account-wide bearer the deleted persist path wrote is gone from this store.
  expect(retirements[0]!.params.config).toMatchObject({ type: "http", enabled: false, headers: {} });
  expect(f.calls.filter(call => call.method === "runtime.coding.mcp_status")
    .filter(call => (call.params.inventory_run_scoped_ids as string[]).length === 0)).toHaveLength(1);
  // A second Run in the same repository repeats neither the read nor the write.
  await f.host.run(f.input({ correlationId: "second", sessionScopeId: "second-session" }));
  expect(f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name === "knowloom")).toHaveLength(1);
  expect(f.calls.filter(call => call.method === "runtime.coding.mcp_status")
    .filter(call => (call.params.inventory_run_scoped_ids as string[]).length === 0)).toHaveLength(1);
});

test("old Runtime scope capability is refused before private upsert or endpoint access", async () => {
  const f = await fixture({ oldCapability: true, seed: false });
  await expect(f.host.run(f.input())).rejects.toThrow(/scope/i);
  expect(f.calls.filter(call => call.method === "runtime.coding.upsert_mcp")).toEqual([]);
  expect(f.counts().connectionReads).toBe(0);
  expect(f.preparations).toEqual([]);
});

test("standalone without KB explicitly preserves public inventory, but knowledge without a coordinator fails closed", async () => {
  const f = await fixture({ standalone: true });
  const input = f.input({ knowloomKbs: [] });
  delete input.agentId;
  await f.host.run(input);
  expect(f.names(0)).toContain(providerName("mcp.public-notes.read_note"));
  expect(f.names(0)).not.toContain(providerName("mcp.knowloom.read_note"));
  expect(f.names(0)).not.toContain(providerName("mcp.other-private.read_note"));
  expect(f.calls.find(call => call.method === "runtime.coding.submit_run")!.params.mcp_scope).toEqual(scope(["public-notes"]));
  // The deleted legacy writer needed no Registry, so a standalone host retires
  // the same at-rest bearer from the inventory it already read.
  const retirement = f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name === "knowloom");
  expect(retirement).toHaveLength(1);
  expect(retirement[0]!.params.config).toMatchObject({ enabled: false, headers: {} });
  await expect(f.host.run(f.input({ correlationId: "knowledge" }))).rejects.toThrow(/coordinator/i);
  expect(f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name === "knowloom")).toHaveLength(1);
  expect(f.counts().connectionReads).toBe(0);
});

test("explicit empty scope is not omitted, even when the Agent metadata or telemetry names knowledge", async () => {
  const f = await fixture({ seed: false });
  await f.host.run(f.input({ knowloomKbs: [], telemetry: { source: "conversation", installationId: "spoof" } }));
  const omitted = f.input({ correlationId: "omitted", telemetry: { source: "conversation", installationId: "spoof" } });
  delete omitted.knowloomKbs;
  await f.host.run(omitted);
  expect(f.calls.filter(call => call.method === "runtime.coding.submit_run").map(call => call.params.mcp_scope)).toEqual([scope([]), scope([])]);
  expect(f.preparations).toHaveLength(2);
  expect(f.preparations.every(value => !("installationId" in (value as Record<string, unknown>)))).toBe(true);
  expect(f.counts().connectionReads).toBe(0);
  expect(f.names(0).filter(name => name.includes("list_kbs"))).toEqual([]);
});

test("returned scope mismatch is rejected before onStarted, including omitted versus empty", async () => {
  const f = await fixture({ seed: false });
  f.mutate((method, result) => {
    if (method === "runtime.coding.submit_run") {
      const run = result.run as Record<string, unknown>;
      delete run.mcp_scope;
      if (run.catalog) delete (run.catalog as Record<string, unknown>).mcp_scope;
    }
  });
  let started = false;
  await expect(f.host.run(f.input({ knowloomKbs: [] }), { onStarted: async () => { started = true; } })).rejects.toThrow(/scope/i);
  expect(started).toBe(false);
});

test("replay and question reply use the parent origin without preparing or reconfiguring again", async () => {
  const f = await fixture({ scripts: [ask(), answer("Continued")] });
  const input = f.input({ allowQuestionReply: true });
  const waiting = await f.host.run(input);
  expect(waiting.waitingForInput).toBe(true);
  const baseline = f.calls.filter(call => /upsert_mcp|mcp_status/.test(call.method)).length;
  const reply = { ...input, correlationId: "reply", message: "The first one" };
  const resumed = await f.host.run(reply);
  expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
  expect((await f.host.run(reply)).runtimeRunId).toBe(waiting.runtimeRunId);
  expect((await f.host.run(input)).runtimeRunId).toBe(waiting.runtimeRunId);
  expect(f.preparations).toHaveLength(1);
  expect(f.calls.filter(call => /upsert_mcp|mcp_status/.test(call.method))).toHaveLength(baseline);
  expect(f.lookups.every(identity => identity.correlationId === "first")).toBe(true);
  expect(f.requests).toHaveLength(2);
});

test("shared coordinator is not closed by RuntimeHost", async () => {
  const f = await fixture();
  await f.host.close();
  expect(f.counts().coordinatorCloses).toBe(0);
});

for (const phase of ["submit", "reply"] as const) {
  test(`scope changed by get_run after ${phase} is rejected before onStarted`, async () => {
    const f = await fixture({ seed: false, scripts: phase === "reply" ? [ask(), answer()] : [answer()] });
    const input = f.input({ knowloomKbs: [], allowQuestionReply: true });
    if (phase === "reply") await f.host.run(input);
    let replied = phase === "submit";
    f.mutate((method, result) => {
      if (method === "runtime.coding.reply_question") replied = true;
      if (replied && method === "runtime.coding.get_run") (result.run as Record<string, unknown>).mcp_scope = scope(["other-private"]);
    });
    let started = false;
    await expect(f.host.run({ ...input, correlationId: phase === "reply" ? "reply" : "first" }, {
      onStarted: async () => { started = true; },
    })).rejects.toThrow(/scope/i);
    expect(started).toBe(false);
  });
}

test("own Registry coordinator is lazy for chat-only and closed with its host", async () => {
  const f = await fixture({ ownCoordinator: true });
  await f.host.run(f.input({ chatIsolation: true }));
  expect(f.counts().connectionReads).toBe(0);
  expect(f.calls.some(call => /mcp|create_session|submit_run/.test(call.method))).toBe(false);
  await f.host.run(f.input());
  const config = f.calls.find(call => call.method === "runtime.coding.upsert_mcp"
    && String(call.params.name).startsWith("knowloom-scope-"))!.params.config as Record<string, unknown>;
  const probe = () => fetch(String(config.url), { method: "POST", headers: { "content-type": "application/json", ...(config.headers as Record<string, string>) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  expect((await probe()).status).toBe(200);
  await f.host.close();
  await expect(probe()).rejects.toThrow();
});

test("trusted installation context conflicts fail before private configuration; telemetry cannot repair it", async () => {
  const f = await fixture({ seed: false });
  const input = f.input({ knowledgeInstallationId: "authorized", hostGrant: {
    source: "conversation", sourceId: "inbox", installationId: "different", senderId: "human", senderDisplayName: "Human", requestText: "Hello",
  }, telemetry: { source: "conversation", installationId: "authorized" } });
  await expect(f.host.run(input)).rejects.toThrow(/installation conflicts/);
  expect(f.preparations).toEqual([]);
  expect(f.calls.some(call => call.method === "runtime.coding.upsert_mcp")).toBe(false);
  expect(f.counts().connectionReads).toBe(0);
});

test("coding task installation is explicit knowledge authority without granting human control tools", async () => {
  const f = await fixture({ seed: false });
  f.registry.createConnection({ connectionId: "c", displayName: "D", clientId: "app", robotCode: "robot", secretRef: "dingtalk/c", secretGeneration: 1 });
  f.registry.discover({ provider: "dingtalk", connectionId: "c", conversationId: "g", conversationKind: "group", displayName: "G", seenAt: 1 });
  const installation = f.registry.bindGroup("c", "g", f.a.agentId, null);
  await f.host.runCodingTask({ taskId: "task", correlationId: "task", sessionScopeId: "task", workspaceId: "repo", repositoryRoot: f.root,
    agentId: f.a.agentId, installationId: installation.installationId, instructionRevision: f.a.revision, instructions: ["Answer"],
    modelId: "fixture:model", message: "Hello", limits: {}, knowloomKbs: ["kb_a"] });
  expect(f.preparations[0]).toMatchObject({ installationId: installation.installationId, requestedKbIds: ["kb_a"] });
  expect(f.names(0).some(name => /host_skills|robot_push|routine/.test(name))).toBe(false);
});

// Legacy policy is read-only replay, not a silent migration of executing Runs.
// This protocol fixture represents pre-scope data without changing the real
// Runtime's durable admission records to manufacture an impossible live Run.
test("legacy unscoped results can replay but cannot answer a pending question", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-legacy-scope-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanup.push(() => registry.close());
  const methods: string[] = [];
  const run = { run_id: "legacy", session_id: "session", task_id: "task", client_request_id: "voxloom:original" };
  const task = { task_id: "task", status: "waiting_user", message: "Which one?", error: "" };
  const question = { question_id: "question", run_id: "legacy", session_id: "session", task_id: "task", status: "open", prompt: "Which one?" };
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      methods.push(method);
      if (method === "runtime.coding.lookup_submission" && params.client_request_id !== "voxloom:original") return { status: 404, payload: { error: { code: "not_found" } } };
      const result = method === "runtime.coding.register_repository" ? { repository: { repository_id: "repo" } }
        : method === "runtime.coding.create_session" ? { session: { session_id: "session", capability_defaults: ["read"] } }
        : method === "runtime.coding.lookup_submission" ? { run, receipt: { run_id: "legacy" } }
        : method === "runtime.coding.get_run" ? { run, task }
        : method === "runtime.coding.delivery_state" ? { delivery_state: { status: "waiting_user", questions: [question] } }
        : method === "runtime.coding.questions" ? { questions: [question] }
        : (() => { throw new Error(`Unexpected operation ${method}`); })();
      return { status: 200, payload: { result } };
    }, async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  cleanup.push(() => host.close());
  const input: GenericRunInput = { correlationId: "original", sessionScopeId: "session", workspaceId: "repo", instructionRevision: 1, instructions: [], modelId: "fixture:model", requestedCapabilities: ["read"], message: "Hello", allowQuestionReply: true };
  expect((await host.run(input)).waitingForInput).toBe(true);
  await expect(host.run({ ...input, correlationId: "reply", message: "First one" })).rejects.toThrow(/no saved knowledge scope/);
  expect(methods.some(method => /upsert_mcp|mcp_status|submit_run|reply_question/.test(method))).toBe(false);
});

test("a run MCP mount joins the coordinator selection, is checked as merged, and is retired with its tracked entry", async () => {
  const f = await fixture({ scripts: [ask(), answer("Continued")] });
  const grant: McpRunGrant = { url: f.mountUrl, token: "A".repeat(43), servers: [{ serverId: "shared", label: "Shared", readOnly: true }] };
  const name = mcpMountServerName(grant);
  const input = f.input({ allowQuestionReply: true, externalMcp: grant });
  const waiting = await f.host.run(input);
  expect(waiting.waitingForInput).toBe(true);
  const submissions = f.calls.filter(call => call.method === "runtime.coding.submit_run");
  const ids = (submissions[0]!.params.mcp_scope as { server_ids: string[] }).server_ids;
  expect(ids).toContain(name);
  expect(ids).toContain("public-notes");
  expect(ids.length).toBeGreaterThan(2);
  expect(f.names(0)).toContain(providerName(`mcp.${MCP_MOUNT_TOOL_PREFIX}.read_note`));
  // The merged selection is what question replies are validated against.
  const resumed = await f.host.run({ ...input, correlationId: "reply", message: "The first one" });
  expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
  const mountUpserts = f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name === name);
  expect(mountUpserts).toHaveLength(1);
  expect((mountUpserts[0]!.params.config as Record<string, unknown>)).toMatchObject({ run_scoped: true, enabled: true });
  await f.host.releaseExternalKnowledge(name);
  const retired = f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name === name).at(-1)!;
  expect(retired.params.config).toMatchObject({ enabled: false, run_scoped: true });
  expect(JSON.stringify(f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name !== name))).not.toContain("A".repeat(43));
});

// C1e-2: the Runtime pins a server admitted as run-scoped by its id and tool surface only, so a task re-prepared after a Console restart
// (same names, new listener URL and bearer) continues; a changed tool surface or a missing server does not.
function mountServer(tools: string[]): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { id?: string; method: string };
    if (body.id === undefined) return new Response(null, { status: 202 });
    let result: unknown = {};
    if (body.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mount", version: "1" } };
    else if (body.method === "tools/list") result = { tools: tools.map(name => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } })) };
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  } });
  cleanup.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/mcp`;
}
const stableGrant = (url: string, token: string): McpRunGrant => ({ url, token: token.repeat(43), mount: stableMountKey("task-c1e2"), servers: [{ serverId: "shared", label: "Shared", readOnly: true }] });

test("C1e-2: a continuation re-sent with a new URL and bearer but the same mount name and tools is accepted by the Runtime", async () => {
  const f = await fixture({ standalone: true, scripts: [ask(), answer("Continued")] });
  const first = stableGrant(mountServer(["read_note"]), "A");
  const second = stableGrant(mountServer(["read_note"]), "B");
  expect(mcpMountServerName(second)).toBe(mcpMountServerName(first));
  expect(second.token).not.toBe(first.token);
  const input = f.input({ allowQuestionReply: true, externalMcp: first, knowloomKbs: [] });
  const waiting = await f.host.run(input);
  expect(waiting.waitingForInput).toBe(true);
  // A second host call carries only the new grant: the old URL is dead, as after a Console restart.
  const resumed = await f.host.run({ ...input, correlationId: "reply", message: "The first one", externalMcp: second, requireQuestionContinuation: true });
  expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
  expect(resumed.status).toBe("completed");
  const upserts = f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && call.params.name === mcpMountServerName(first));
  expect(upserts.map(call => (call.params.config as { url: string }).url)).toEqual([first.url, second.url]);
});

test("C1e-2: a continuation whose tool surface changed, or that brings no grant for the frozen mount, is refused", async () => {
  const f = await fixture({ standalone: true, scripts: [ask(), answer("Continued"), answer("Continued")] });
  const first = stableGrant(mountServer(["read_note"]), "A");
  const input = f.input({ allowQuestionReply: true, externalMcp: first, knowloomKbs: [] });
  const waiting = await f.host.run(input);
  expect(waiting.waitingForInput).toBe(true);
  const changed = stableGrant(mountServer(["read_note", "delete_note"]), "B");
  // The Runtime refuses the changed tool surface (mcp_scope_invalid) when it assembles the continued turn: the run FAILS, it never continues on it.
  const refused = await f.host.run({ ...input, correlationId: "reply", message: "x", externalMcp: changed, requireQuestionContinuation: true });
  expect(refused.status).toBe("failed");
  expect(refused.errorText).toBe("Selected MCP scope is invalid or unavailable");
  // No grant at all: the frozen run-scoped name cannot be restored.
  const { externalMcp: _grant, ...withoutGrant } = input;
  await expect(f.host.run({ ...withoutGrant, correlationId: "reply", message: "x", requireQuestionContinuation: true })).rejects.toMatchObject({ code: "park_scope_revoked" });
  // A different mount key is a different name: the frozen one is missing.
  const renamed: McpRunGrant = { ...stableGrant(mountServer(["read_note"]), "C"), mount: stableMountKey("another-task") };
  await expect(f.host.run({ ...input, correlationId: "reply", message: "x", externalMcp: renamed, requireQuestionContinuation: true })).rejects.toMatchObject({ code: "park_scope_revoked" });
  expect(waiting.runtimeRunId).toBeDefined();
});

test("VoxLoom host omits native web tools when web access is disabled", async () => {
  const f = await fixture({ web: true });
  expect(f.context.nativeWebToolsEnabled).toBe(false);
  await f.host.run(f.input({ knowloomKbs: [], webAccessEnabled: false }));
  expect(f.names(0).some(name => /^web_search(?:_|$)/u.test(name))).toBe(false);
  expect(f.names(0).some(name => /^web_fetch(?:_|$)/u.test(name))).toBe(false);
  expect(f.names(0).some(name => name.includes("voxloom_web"))).toBe(false);
  expect(f.calls.find(call => call.method === "runtime.coding.submit_run")!.params.mcp_scope).toEqual(scope(["public-notes"]));
});

test("enabled web access executes configured read-only web MCP without native web approval", async () => {
  const f = await fixture({ web: true, scripts: [[
    { kind: "model.request.started", payload: { request_id: "search" } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: "search", name: providerName("mcp.voxloom_web.web_search"), arguments: JSON.stringify({ query: "current news" }) } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ], answer()] });
  const result = await f.host.run(f.input({ knowloomKbs: [], webAccessEnabled: true }));
  expect(f.names(0).some(name => /^web_search(?:_|$)/u.test(name))).toBe(false);
  expect(f.names(0).some(name => /^web_fetch(?:_|$)/u.test(name))).toBe(false);
  expect(f.names(0)).toContain(providerName("mcp.voxloom_web.web_search"));
  expect(f.names(0)).toContain(providerName("mcp.voxloom_web.web_fetch"));
  expect(f.webRequests).toEqual(["https://mcp.exa.ai/mcp"]);
  expect(result.status).toBe("completed");
  expect(JSON.stringify(f.requests[1]?.messages)).toContain("Current public news.");
});

test("two run MCP grants coexist in one repository while each Run selects only its own mount", async () => {
  const f = await fixture({ scripts: [ask(), answer("Second finished"), answer("First resumed")] });
  const firstGrant: McpRunGrant = { url: f.mountUrl, token: "A".repeat(43), servers: [{ serverId: "first", label: "First", readOnly: true }] };
  const secondGrant: McpRunGrant = { ...firstGrant, token: "B".repeat(43), servers: [{ serverId: "second", label: "Second", readOnly: true }] };
  const firstInput = f.input({ allowQuestionReply: true, externalMcp: firstGrant });
  const parked = await f.host.run(firstInput);
  expect(parked.waitingForInput).toBe(true);
  expect((await f.host.run(f.input({ correlationId: "second", sessionScopeId: "second-session", externalMcp: secondGrant }))).status).toBe("completed");
  const submissions = f.calls.filter(call => call.method === "runtime.coding.submit_run");
  const selected = submissions.map(call => (call.params.mcp_scope as { server_ids: string[] }).server_ids);
  const [firstName, secondName] = [mcpMountServerName(firstGrant), mcpMountServerName(secondGrant)];
  expect(selected[0]).toContain(firstName); expect(selected[0]).not.toContain(secondName);
  expect(selected[1]).toContain(secondName); expect(selected[1]).not.toContain(firstName);
  const upserts = f.calls.filter(call => call.method === "runtime.coding.upsert_mcp" && [firstName, secondName].includes(String(call.params.name)));
  expect(new Set(upserts.map(call => call.params.repository_id)).size).toBe(1);
  // The model sees the same tool names in both Runs: a name that changed per Run would invalidate the provider's prompt cache from the tool list on.
  expect(upserts.map(call => (call.params.config as { tool_prefix: string }).tool_prefix)).toEqual([MCP_MOUNT_TOOL_PREFIX, MCP_MOUNT_TOOL_PREFIX]);
  const noteTool = providerName(`mcp.${MCP_MOUNT_TOOL_PREFIX}.read_note`);
  expect(f.names(0)).toContain(noteTool); expect(f.names(1)).toContain(noteTool);
  expect((await f.host.run({ ...firstInput, correlationId: "reply", message: "Continue" })).runtimeRunId).toBe(parked.runtimeRunId);
});

// A run admitted before Runtime 5f8d16dc holds pins WITHOUT `run_scoped`: after a Console restart (new URL and bearer) the Runtime would fail
// such a continuation with mcp_scope_invalid after a wasted model request. The host reads the admission pins and refuses it before dispatch.
test("a frozen run-scoped pin without run_scoped (admitted before the relaxation) is refused before dispatch; a pin with it continues", async () => {
  const f = await fixture({ standalone: true, scripts: [ask(), answer("Continued")] });
  const first = stableGrant(mountServer(["read_note"]), "A");
  const input = f.input({ allowQuestionReply: true, externalMcp: first, knowloomKbs: [] });
  const waiting = await f.host.run(input);
  expect(waiting.waitingForInput).toBe(true);
  const name = mcpMountServerName(first);
  // Fabricate the old format: strip `run_scoped` from the mount's pin in the Runtime's own stored admission record.
  const db = new Database(join(f.root, "runtime/coding/coding.sqlite3"));
  let stripped = 0;
  try {
    for (const row of db.query("SELECT kind, entity_id, payload FROM journal_projections WHERE kind = 'agent_run'").all() as { kind: string; entity_id: string; payload: string }[]) {
      const state = JSON.parse(row.payload) as { admission?: { mcp_scope_servers?: { id: string; run_scoped?: true }[] } };
      for (const pin of state.admission?.mcp_scope_servers ?? []) if (pin.id === name && pin.run_scoped === true) { delete pin.run_scoped; stripped++; }
      if (stripped > 0) { db.query("UPDATE journal_projections SET payload = ? WHERE kind = ? AND entity_id = ?").run(JSON.stringify(state), row.kind, row.entity_id); break; }
    }
  } finally { db.close(); }
  expect(stripped).toBe(1);
  const before = f.calls.length;
  const second = stableGrant(mountServer(["read_note"]), "B");
  await expect(f.host.run({ ...input, correlationId: "reply", message: "The first one", externalMcp: second, requireQuestionContinuation: true })).rejects.toMatchObject({ code: "park_scope_pinned_before_upgrade" });
  // Nothing was prepared, mounted or submitted for the refused continuation.
  expect(f.calls.slice(before).some(call => /upsert_mcp|submit_run|reply_question/.test(call.method))).toBe(false);
});
