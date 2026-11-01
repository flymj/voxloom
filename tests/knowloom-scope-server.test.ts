import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startKnowloomScopeServer } from "../src/knowledge/knowloom-scope-server.ts";
import { KnowLoomBridge } from "../src/knowledge/knowloom-bridge.ts";
import { knowloomMcpServerConfig } from "../src/knowledge/knowloom-runtime.ts";
import { McpClient } from "../src/mcp/client.ts";
import type { ScopeGrant } from "../src/knowledge/scope-grants.ts";
import { postScopeRpc, requestFence } from "../src/knowledge/scope-mcp-transport.ts";
import { mcpCallTool, mcpDiscoverServer, mcpServerConfigFromDict } from "../node_modules/@aerie/agent-core/src/rpc-server/mcp-client.ts";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const grant: ScopeGrant = { scopeId: "scope-a", agentId: "agent-a", revision: 1, kbIds: ["kb_a", "kb_b"] };
const record = (id: string, name = id) => ({ kb_id: id, name, document_count: 2, state: "ready", queryable: true, reason_codes: [], active_job_id: null });
const catalog = () => ({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [record("kb_a", "Alpha"), record("kb_b", "Beta"), record("kb_secret", "SECRET-CATALOG")] });
const textResult = (text: string) => ({ content: [{ type: "text", text }] });
function deferred() { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; }

type Rpc = { jsonrpc: string; id: string | number; method: string; params: { name: string; arguments: Record<string, unknown> } };
async function fixture(options: {
  handler?: (body: Rpc, req: Request) => unknown | Promise<unknown>;
  timeoutMs?: number;
  resolveScope?: (value: ScopeGrant) => readonly string[] | null;
  scopeVersion?: (value: ScopeGrant) => string | null;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "vox-scope-server-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const calls: Rpc[] = [];
  const auth: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as Rpc;
    calls.push(body); auth.push(req.headers.get("authorization") ?? "");
    const result = options.handler ? await options.handler(body, req) : textResult(body.params.name === "list_kbs" ? JSON.stringify(catalog()) : `ok:${body.params.name}`);
    if (result instanceof Response) return result;
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  } });
  cleanup.push(() => upstream.stop(true));
  let connection: { url: string; token: string | null; version?: string } = { url: `http://127.0.0.1:${upstream.port}/mcp`, token: "upstream-read-bearer" };
  let live: readonly string[] | null = ["kb_a", "kb_b", "kb_secret"];
  const start = () => startKnowloomScopeServer({
    root, connection: () => connection,
    resolveScope: options.resolveScope ?? ((value) => value.agentId === "agent-b" ? ["kb_secret"] : live),
    ...(options.scopeVersion === undefined ? {} : { scopeVersion: options.scopeVersion }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  let proxy = await start();
  cleanup.push(() => proxy.close());
  const issued = proxy.issueScope(grant);
  async function send(body: unknown, headers: Record<string, string> = {}) {
    return fetch(proxy.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${issued.token}`, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  }
  const rpc = (method: string, params: unknown = {}, headers: Record<string, string> = {}) => send({ jsonrpc: "2.0", id: 7, method, params }, headers);
  const tool = (name: string, args: unknown = {}, headers: Record<string, string> = {}) => rpc("tools/call", { name, arguments: args }, headers);
  return { root, calls, auth, issued, rpc, send, tool, proxy, setLive: (v: readonly string[] | null) => { live = v; }, rotate: (value: typeof connection) => { connection = value; }, getConnection: () => connection, restart: async () => { await proxy.close(); proxy = await start(); return proxy; } };
}
async function reply(response: Response) {
  return await response.json() as { result: {
    serverInfo: { name: string }; instructions?: string; isError?: boolean;
    content: [{ text: string }];
    tools: Array<{ name: string; inputSchema: { additionalProperties: boolean }; annotations: { readOnlyHint: boolean } }>;
  } };
}
async function denied(response: Response, secret = "SECRET") {
  const body = await response.text();
  expect(body).not.toContain(secret);
  const value = JSON.parse(body);
  expect(response.status >= 400 || !!value.error || value.result?.isError === true).toBe(true);
}

test("request fence latches authority failure across checks and pending waits", async () => {
  let allowed = true;
  const fence = requestFence(() => { if (!allowed) throw new Error("scope denied"); }, new AbortController().signal);
  const release = deferred();
  const pending = fence.wait(async () => { await release.promise; return "SECRET-LATE"; });
  allowed = false;
  expect(() => fence.check()).toThrow();
  allowed = true;
  release.resolve();
  await expect(pending).rejects.toThrow();
  expect(() => fence.check()).toThrow();
  let invoked = false;
  await expect(fence.wait(async () => { invoked = true; return "SECRET"; })).rejects.toThrow();
  expect(invoked).toBe(false);
});

test("issues durable scope credentials rather than a shared KB-set token", async () => {
  const f = await fixture();
  expect(f.issued.scopeId).toBe(grant.scopeId);
  expect(typeof f.issued.token).toBe("string");
  expect(typeof f.issued.serverId).toBe("string");
  expect(f.proxy.issueScope(grant)).toEqual(f.issued);
});

test("safe initialize and static schemas never forward upstream tools or instructions", async () => {
  const f = await fixture();
  const init = await reply(await f.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
  expect(init.result.serverInfo.name).toBe("voxloom-knowloom-scope");
  expect(init.result.instructions).toBeUndefined();
  const tools = await reply(await f.rpc("tools/list"));
  expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual(["list_kbs", "search", "query", "get_document", "list_documents"]);
  for (const t of tools.result.tools) {
    expect(t.inputSchema.additionalProperties).toBe(false);
    expect(t.annotations.readOnlyHint).toBe(true);
  }
  expect(f.calls.every((call) => call.method === "tools/call" && call.params.name === "list_kbs")).toBe(true);
  expect((await f.send({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
});

test("catalog is reconstructed from allowed JSON records, never unscoped fields or markdown", async () => {
  const f = await fixture({ handler: () => ({ ...textResult(JSON.stringify({ ...catalog(), extra: "SECRET-TOP", knowledge_bases: catalog().knowledge_bases.map((r) => ({ ...r, path: "SECRET-PATH", unknown: "SECRET-EXTRA" })) })), structuredContent: { secret: "SECRET-STRUCTURED" }, _meta: { secret: "SECRET-META" } }) });
  const response = await f.tool("list_kbs", { response_format: "json" });
  const body = await response.text();
  expect(body).not.toContain("SECRET");
  const result = JSON.parse(body).result;
  expect(Object.keys(result)).toEqual(["content"]);
  expect(JSON.parse(result.content[0].text)).toEqual({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [record("kb_a", "Alpha"), record("kb_b", "Beta")] });
  const markdown = await (await f.tool("list_kbs")).text();
  expect(markdown).toContain("Alpha");
  expect(markdown).not.toContain("SECRET");
  expect(f.auth.every((value) => value === "Bearer upstream-read-bearer")).toBe(true);
  expect(f.calls.every((call) => call.params.arguments.response_format === "json")).toBe(true);
});

test("catalog keeps a KnowLoom summary and still drops paths and unknown fields", async () => {
  const f = await fixture({ handler: () => textResult(JSON.stringify({
    ...catalog(),
    knowledge_bases: [
      { ...record("kb_a", "Alpha"), summary: "刻蚀与薄膜的内部规范", path: "SECRET-PATH", unknown: "SECRET-EXTRA" },
      record("kb_b", "Beta"),
      record("kb_secret", "SECRET-CATALOG"),
    ],
  })) });
  const result = await reply(await f.tool("list_kbs", { response_format: "json" }));
  const parsed = JSON.parse(result.result.content[0].text) as { knowledge_bases: Array<Record<string, unknown>> };
  expect(parsed.knowledge_bases.map((row) => row.kb_id)).toEqual(["kb_a", "kb_b"]);
  expect(parsed.knowledge_bases[0]).toMatchObject({ name: "Alpha", summary: "刻蚀与薄膜的内部规范" });
  expect(JSON.stringify(parsed)).not.toContain("SECRET");
});

test("explicit subset search, query, and document reads forward only validated arguments", async () => {
  const f = await fixture();
  const cases: Array<[string, Record<string, unknown>]> = [
    ["search", { question: "needle", kbs: ["kb_a"], top_k: 50, all_kbs: false }],
    ["query", { question: "needle", kb: "kb_b", mode: "research", include_evidence: true, answer_language: "zh-CN", response_format: "json" }],
    ["get_document", { kb: "kb_a", doc_id: "doc-1", section_id: "section-1", snapshot_id: "build-1", max_chars: 1000 }],
    ["list_documents", { kb: "kb_a", limit: 1000 }],
  ];
  for (const [name, args] of cases) {
    const result = await reply(await f.tool(name, args));
    expect(result.result.isError).toBeUndefined();
    expect(result.result.content[0].text).toBe(`ok:${name}`);
    expect(f.calls.findLast((c) => c.params.name === name)?.params.arguments).toEqual(args);
  }
});

test("the Runtime MCP client discovers and calls scoped knowledge with its negotiated protocol", async () => {
  const f = await fixture();
  const config = mcpServerConfigFromDict(f.issued.serverId, {
    transport: "http", url: f.proxy.url, headers: { Authorization: `Bearer ${f.issued.token}` },
  });
  const discovery = await mcpDiscoverServer(config);
  expect(discovery.protocol_version).toBe("2026-07-28");
  expect(discovery.tools.some(tool => tool.name === "query")).toBe(true);
  expect(await mcpCallTool(config, "query", { kb: "kb_a", question: "needle" }, {
    protocol_version: discovery.protocol_version,
  })).toEqual({ ok: true, text: "ok:query", content: [{ type: "text", text: "ok:query" }] });
  expect(f.calls.findLast(call => call.params.name === "query")?.params).toEqual({
    name: "query", arguments: { kb: "kb_a", question: "needle" },
  });
});

test("an explicit bridge timeout still aborts a pending deep query", async () => {
  const release = deferred();
  const f = await fixture({ handler: async (body) => {
    if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
    await release.promise;
    return textResult("Late deep answer");
  } });
  const bridge = new KnowLoomBridge({ endpoint: f.proxy.url, authorization: f.issued.token, timeoutMs: 40 });
  try {
    await expect(bridge.query({ kb: "kb_a", question: "Explain the architecture", mode: "deep" })).rejects.toThrow("aborted");
  } finally { release.resolve(); }
});

test("75-second deep answers survive the bridge, scope proxy, and Runtime KnowLoom deadlines", async () => {
  // Scale the actual transport deadlines and upstream latency equally: the old
  // 30/60-second defaults must abort before a successful 75-second deep answer.
  const realSetTimeout = globalThis.setTimeout;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign((...args: Parameters<typeof setTimeout>) => {
    const [callback, delay, ...rest] = args;
    return realSetTimeout(callback, delay === undefined ? undefined : delay / 100, ...rest);
  }, { __promisify__: realSetTimeout.__promisify__ }));
  try {
    const f = await fixture({ handler: async (body) => {
      if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
      if (body.params.name !== "query" || body.params.arguments.mode !== "deep") throw new Error("expected a deep query");
      await new Promise<void>(resolve => setTimeout(resolve, 75_000));
      return textResult("Complete deep answer with evidence");
    } });
    const runtimeSettings = knowloomMcpServerConfig(f.proxy.url, f.issued.token);
    const runtimeConfig = mcpServerConfigFromDict(f.issued.serverId, { ...runtimeSettings, transport: "http" });
    const bridge = new KnowLoomBridge({ endpoint: f.proxy.url, authorization: f.issued.token });
    const generic = new McpClient({ url: f.proxy.url, tokenProvider: { header: async () => `Bearer ${f.issued.token}` } });
    const args = { kb: "kb_a", question: "Explain the architecture", mode: "deep" };
    const [bridgeAnswer, runtimeAnswer, genericAnswer] = await Promise.allSettled([
      bridge.query({ kb: args.kb, question: args.question, mode: args.mode }),
      mcpCallTool(runtimeConfig, "query", args, { timeout: Number(runtimeSettings.timeout) }),
      generic.callTool("query", args),
    ]);
    expect(bridgeAnswer).toEqual({ status: "fulfilled", value: "Complete deep answer with evidence" });
    expect(runtimeAnswer).toEqual({ status: "fulfilled", value: { ok: true, text: "Complete deep answer with evidence", content: [{ type: "text", text: "Complete deep answer with evidence" }] } });
    // Ordinary MCP servers retain their shorter default instead of inheriting
    // the KnowLoom deep-query budget.
    expect(genericAnswer.status).toBe("rejected");
    if (genericAnswer.status === "rejected") expect(genericAnswer.reason.message).toContain("timed out");
  } finally { clock.mockRestore(); }
});

test("MCP request metadata is accepted without forwarding it or granting knowledge authority", async () => {
  const f = await fixture();
  const args = { kb: "kb_a", question: "needle" };
  const metadata = { scopeId: "other-scope", kbIds: ["kb_secret"], authorization: "SECRET-META" };
  const response = await reply(await f.rpc("tools/call", { name: "query", arguments: args, _meta: metadata }));
  expect(response.result?.content[0].text).toBe("ok:query");
  expect(f.calls.findLast(call => call.params.name === "query")?.params).toEqual({ name: "query", arguments: args });
  expect(JSON.stringify(f.calls)).not.toContain("SECRET-META");
  f.calls.length = 0;
  await denied(await f.rpc("tools/call", {
    name: "query", arguments: { ...args, kb: "kb_secret" }, _meta: { kbIds: ["kb_a"] },
  }));
  expect(f.calls.filter(call => call.params.name !== "list_kbs")).toHaveLength(0);
});

test("malformed MCP metadata and unexpected tool envelope fields remain denied", async () => {
  const f = await fixture();
  const params = { name: "query", arguments: { kb: "kb_a", question: "needle" } };
  for (const metadata of [null, [], "metadata", 7, false]) {
    await denied(await f.rpc("tools/call", { ...params, _meta: metadata }));
  }
  await denied(await f.rpc("tools/call", { ...params, _meta: {}, extra: true }));
  expect(f.calls).toHaveLength(0);
});

test("cross-agent access and missing, ambiguous, unknown, path, wrong-type selectors fail closed", async () => {
  const f = await fixture();
  const invalid: Array<[string, unknown]> = [
    ["search", { question: "q" }], ["search", { question: "q", kbs: [] }],
    ["search", { question: "q", kb: "Alpha" }], ["search", { question: "q", kb: "/kb_a" }],
    ["search", { question: "q", kb: "unknown" }], ["search", { question: "q", kb: "kb_secret" }],
    ["search", { question: "q", kb: "kb_a", kbs: ["kb_a"] }], ["search", { question: "q", kbs: ["kb_a", 7] }],
    ["search", { question: "q", kb: "kb_a", all_kbs: true }], ["search", { question: "q", kb: "kb_a", all_kbs: "false" }],
    ["search", { question: "q", kb: "kb_a", top_k: 51 }], ["search", { question: "q", kb: "kb_a", top_k: 1.1 }],
    ["search", { question: 7, kb: "kb_a" }], ["search", { question: "q", kb: "kb_a", extra: true }],
    ["query", { question: "q", kb: "kb_a", mode: "unbounded" }], ["query", { question: "q", kb: "kb_a", include_evidence: "true" }],
    ["get_document", { kb: "kb_a", doc_id: "" }], ["list_documents", { kb: "kb_a", limit: 1001 }],
    ["get_document", { kb: "kb_a", doc_id: "doc", max_chars: 200001 }], ["search", null],
  ];
  for (const [name, args] of invalid) await denied(await f.tool(name, args));
  expect(f.calls.filter((c) => c.params.name !== "list_kbs")).toHaveLength(0);
  const b = f.proxy.issueScope({ ...grant, scopeId: "scope-b", agentId: "agent-b", kbIds: ["kb_secret"] });
  await denied(await f.tool("get_document", { kb: "kb_a", doc_id: "doc" }, { authorization: `Bearer ${b.token}` }));
  const bList = await reply(await f.tool("list_kbs", { response_format: "json" }, { authorization: `Bearer ${b.token}` }));
  expect(JSON.parse(bList.result.content[0].text).knowledge_bases.map((r: { kb_id: string }) => r.kb_id)).toEqual(["kb_secret"]);
});

test("empty, stale, unknown and later-revoked live grants cannot read", async () => {
  const f = await fixture();
  expect(() => f.proxy.issueScope({ ...grant, scopeId: "empty", kbIds: [] })).toThrow();
  for (const live of [null, [], ["unknown"]]) {
    f.setLive(live);
    await denied(await f.tool("list_kbs"));
    await denied(await f.rpc("initialize"));
  }
  f.setLive(["kb_a"]);
  await denied(await f.tool("query", { question: "q", kb: "kb_b" }));
  expect((await reply(await f.tool("search", { question: "q", kb: "kb_a" }))).result.isError).toBeUndefined();
  f.setLive(null);
  await denied(await f.tool("search", { question: "q", kb: "kb_a" }));
  const unknown = f.proxy.issueScope({ ...grant, scopeId: "unknown", kbIds: ["kb_missing"] });
  f.setLive(["kb_missing"]);
  await denied(await f.tool("list_kbs", {}, { authorization: `Bearer ${unknown.token}` }));
});

test("authentication precedes RPC; wrong host, browser origin, malformed/oversize body and unsupported surfaces deny", async () => {
  const f = await fixture();
  expect((await f.send("not-json", { authorization: "Bearer wrong" })).status).toBe(401);
  expect((await f.rpc("ping", {}, { origin: "https://attacker.invalid" })).status).toBe(403);
  expect((await f.rpc("ping", {}, { host: "attacker.invalid" })).status).toBe(403);
  expect((await f.send("x".repeat(128 * 1024 + 1))).status).toBe(413);
  for (const body of ["{", "null", "[]", '{"jsonrpc":"1.0","id":7,"method":"ping"}', '{"jsonrpc":"2.0","id":{},"method":"ping"}']) await denied(await f.send(body));
  for (const method of ["resources/list", "resources/read", "prompts/list", "notifications/unknown"]) await denied(await f.rpc(method));
  for (const name of ["kb_info", "doctor_kb", "buildup", "delete_kb", "unknown"]) await denied(await f.tool(name));
  expect(f.calls).toHaveLength(0);
});

test("revocation during upstream fetch suppresses body and further requests", async () => {
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ handler: async (body) => {
    if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
    arrived.resolve(); await release.promise;
    return textResult("SECRET-REVOKED-BODY");
  } });
  const response = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
  await arrived.promise; f.setLive(["kb_b"]); release.resolve();
  await denied(await response);
});

test("an observed grant deny prevents an older response reviving after re-enable", async () => {
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ handler: async (body) => {
    if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
    arrived.resolve(); await release.promise;
    return textResult("SECRET-OLD-AUTHORITY");
  } });
  const pending = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
  try {
    await arrived.promise;
    f.setLive(null);
    await denied(await f.rpc("ping"));
    f.setLive(["kb_a", "kb_b"]);
  } finally { release.resolve(); }
  await denied(await pending);
  expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
  expect(f.proxy.issueScope(grant)).toEqual(f.issued);
});

test("observed catalog denial also invalidates an older request after catalog restoration", async () => {
  let rows = catalog().knowledge_bases;
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ handler: async (body) => {
    if (body.params.name === "list_kbs") return textResult(JSON.stringify({ ...catalog(), knowledge_bases: rows }));
    arrived.resolve(); await release.promise;
    return textResult("SECRET-RESTORED-CATALOG");
  } });
  const pending = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
  try {
    await arrived.promise;
    rows = [];
    await denied(await f.rpc("ping"));
    rows = catalog().knowledge_bases;
  } finally { release.resolve(); }
  await denied(await pending);
  expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
});

test("listener-wide observations fence token and URL ABA seen by another grant", async () => {
  for (const key of ["token", "url"] as const) {
    const arrived = deferred(); const release = deferred();
    const f = await fixture({ handler: async (body) => {
      if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
      arrived.resolve(); await release.promise;
      return textResult("SECRET-OLD-CONNECTION");
    } });
    const original = { ...f.getConnection() };
    const b = f.proxy.issueScope({ ...grant, scopeId: `observer-${key}`, agentId: "agent-b", kbIds: ["kb_secret"] });
    const pending = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
    try {
      await arrived.promise;
      f.rotate({ ...original, [key]: key === "token" ? "read-bearer-B" : `${original.url}?generation=b` });
      expect(Object.keys((await reply(await f.rpc("ping", {}, { authorization: `Bearer ${b.token}` }))).result)).toEqual([]);
      f.rotate(original);
    } finally { release.resolve(); }
    await denied(await pending);
    expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
  }
});

test("scopeVersion detects unobserved disable-enable and installation changes without requiring pinned latest", async () => {
  for (const restoredVersion of ["agent:21/install:4", "agent:19/install:6"]) {
    let version = "agent:19/install:4"; // The durable grant is deliberately pinned to revision 1.
    const arrived = deferred(); const release = deferred();
    const f = await fixture({ scopeVersion: () => version, handler: async (body) => {
      if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
      arrived.resolve(); await release.promise;
      return textResult("SECRET-STALE-VERSION");
    } });
    const pending = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
    await arrived.promise;
    f.setLive(null); version = "temporarily-disabled";
    f.setLive(["kb_a", "kb_b"]); version = restoredVersion;
    release.resolve();
    await denied(await pending);
    expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
  }
});

test("connection version detects unobserved bearer ABA with the same final URL and token", async () => {
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ handler: async (body) => {
    if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
    arrived.resolve(); await release.promise;
    return textResult("SECRET-STALE-FILE-IDENTITY");
  } });
  f.getConnection().version = "file-generation-1";
  const original = { ...f.getConnection() };
  const pending = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
  await arrived.promise;
  f.rotate({ ...original, token: "temporary-bearer", version: "file-generation-2" });
  f.rotate({ ...original, version: "file-generation-3" });
  release.resolve();
  await denied(await pending);
  expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
});

test("null scopeVersion is a grant denial and its observation survives version restoration", async () => {
  let version: string | null = "agent:19/install:4";
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ scopeVersion: () => version, handler: async (body) => {
    if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
    arrived.resolve(); await release.promise;
    return textResult("SECRET-AFTER-VERSION-DENIAL");
  } });
  const pending = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
  let disabledResponse!: Response;
  try {
    await arrived.promise;
    version = null;
    disabledResponse = await f.rpc("ping");
    version = "agent:19/install:4";
  } finally { release.resolve(); }
  const oldResponse = await pending;
  await denied(disabledResponse);
  await denied(oldResponse);
  expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
});

test("sparse live authority is rejected rather than silently skipping holes", async () => {
  const f = await fixture();
  const sparse: string[] = ["kb_a"];
  sparse.length = 2;
  f.setLive(sparse);
  await denied(await f.rpc("ping"));
  expect(f.calls).toHaveLength(0);
});

test("request-scoped connection fence blocks token or URL rotation during awaited catalog fetch", async () => {
  for (const kind of ["token", "url"] as const) {
    const arrived = deferred(); const release = deferred();
    const f = await fixture({ handler: async () => { arrived.resolve(); await release.promise; return textResult(JSON.stringify(catalog())); } });
    const response = f.tool("search", { question: "q", kb: "kb_a" });
    await arrived.promise;
    f.rotate({ ...f.getConnection(), [kind]: kind === "token" ? "ROTATED-SECRET" : "http://127.0.0.1:1/mcp" });
    release.resolve(); await denied(await response);
    expect(f.calls).toHaveLength(1);
    expect(f.auth).toEqual(["Bearer upstream-read-bearer"]);
  }
});

test("account catalog revocation after the tool read is revalidated before emission", async () => {
  let reads = 0;
  const f = await fixture({ handler: (body) => body.params.name === "list_kbs" ? textResult(JSON.stringify(++reads === 1 ? catalog() : { ...catalog(), knowledge_bases: [record("kb_b")] })) : textResult("SECRET-REMOVED-KB") });
  await denied(await f.tool("get_document", { kb: "kb_a", doc_id: "doc" }));
  expect(reads).toBe(2);
});

test("upstream JSON/SSE exact IDs and text-only results are enforced", async () => {
  const f = await fixture({ handler: (body) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: body.params.name === "list_kbs" ? textResult(JSON.stringify(catalog())) : { ...textResult("ok-sse"), _meta: "SECRET", structuredContent: "SECRET" } })}\n\n`, { headers: { "content-type": "text/event-stream" } }) });
  expect(await (await f.tool("search", { question: "q", kb: "kb_a" })).text()).toBe(JSON.stringify({ jsonrpc: "2.0", id: 7, result: textResult("ok-sse") }));
  for (const contentType of ["application/json", "text/event-stream"]) {
    const bad = await fixture({ handler: () => new Response(contentType === "application/json" ? '{"jsonrpc":"2.0","id":"wrong","result":{"content":[{"type":"text","text":"SECRET"}]}}' : 'data: {"jsonrpc":"2.0","id":"wrong","result":{"content":[{"type":"text","text":"SECRET"}]}}\n\n', { headers: { "content-type": contentType } }) });
    await denied(await bad.tool("list_kbs"));
  }
});

test("no catalog fallback and no upstream errors, instructions or resource content leak", async () => {
  for (const result of [textResult("# SECRET markdown catalog"), textResult('{"schema":"unknown","knowledge_bases":[]}'), { isError: true, ...textResult("SECRET") }, { content: [{ type: "resource", resource: { text: "SECRET" } }] }]) {
    const f = await fixture({ handler: () => result });
    await denied(await f.tool("list_kbs"));
  }
  for (const result of [{ isError: true, ...textResult("SECRET") }, textResult("# Error: KB not found\nAvailable knowledge bases: SECRET"), textResult('{"schema":"knowloom.query-tool.v1","status":"failed","message":"SECRET"}'), { content: [{ type: "resource", resource: { text: "SECRET" } }] }]) {
    const f = await fixture({ handler: (body) => body.params.name === "list_kbs" ? textResult(JSON.stringify(catalog())) : result });
    await denied(await f.tool("query", { question: "q", kb: "kb_a" }));
  }
});

test("tokens and port replay across restart with current authority and conflict detection", async () => {
  const f = await fixture();
  const url = f.proxy.url;
  const restarted = await f.restart();
  expect(restarted.url).toBe(url);
  expect(restarted.issueScope(grant)).toEqual(f.issued);
  expect((await reply(await f.tool("list_kbs"))).result.isError).toBeUndefined();
  expect(() => restarted.issueScope({ ...grant, revision: 2 })).toThrow("scope grant conflict");
  f.setLive(null);
  await denied(await f.rpc("ping"));
  await restarted.close();
  expect(() => restarted.issueScope(grant)).toThrow();
  const port = Number(new URL(url).port);
  const blocker = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  cleanup.push(() => blocker.stop(true));
  await expect(startKnowloomScopeServer({ root: f.root, connection: f.getConnection, resolveScope: () => ["kb_a"] })).rejects.toThrow();
});

test("a persisted port held by a shutting-down predecessor is reused instead of failing startup", async () => {
  // The account worker manager restarts a leaf while the previous process is
  // still releasing its listener. Failing startup there bricks the account and
  // crash-loops the worker; rebinding to a different port would orphan the
  // private MCP configs that already embed the persisted URL. So wait for the
  // predecessor to release the same port, and only fail if it never does.
  const f = await fixture();
  const url = f.proxy.url;
  const port = Number(new URL(url).port);
  await f.proxy.close();
  const blocker = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  const starting = startKnowloomScopeServer({ root: f.root, connection: f.getConnection, resolveScope: () => ["kb_a"] });
  await Bun.sleep(300);
  await blocker.stop(true);
  const revived = await starting;
  cleanup.push(() => revived.close());
  expect(revived.url).toBe(url);
  expect(revived.issueScope(grant)).toEqual(f.issued);
});

test("partial query failures and multi-KB diagnostic errors never expose upstream details", async () => {
  for (const text of [
    JSON.stringify({ schema: "knowloom.query-tool.v1", status: "partial", answer: "ok", child_runs: [{ status: "failed", error: "SECRET-UPSTREAM" }] }),
    JSON.stringify({ schema: "knowloom.query-tool.v1", status: "completed", answer: "ok", warnings: [{ message: "SECRET-UPSTREAM" }] }),
    "# Multi-KB query result\n\n## Per-KB retrieval\n\n| KB | KB ID | Status | Hits | Snapshot | Error |\n| Alpha | `kb_a` | `failed` | 0 | — | SECRET-UPSTREAM |",
    "# Multi-KB search result\n\n## Warnings\n\n- SECRET-UPSTREAM",
  ]) {
    const f = await fixture({ handler: (body) => body.params.name === "list_kbs" ? textResult(JSON.stringify(catalog())) : textResult(text) });
    await denied(await f.tool("query", { question: "q", kb: "kb_a" }));
  }
});

test("SSE accepts CR frame boundaries and ignores heartbeat/notification data", async () => {
  const f = await fixture({ handler: (body) => new Response(`:heartbeat\r\rdata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"secret":"SECRET"}}\r\rdata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: textResult(JSON.stringify(catalog())) })}\r\r`, { headers: { "content-type": "text/event-stream" } }) });
  const body = await (await f.tool("list_kbs", { response_format: "json" })).text();
  expect(body).not.toContain("SECRET");
  expect(JSON.parse(JSON.parse(body).result.content[0].text).knowledge_bases).toHaveLength(2);
});

test("SSE frames remain correct when CRLF and blank lines split across chunks", async () => {
  const chunks = [`data: ${JSON.stringify({ jsonrpc: "2.0", id: "id-1", result: textResult("ok") })}\r`, "\n", "\n"];
  const controller = new AbortController();
  const fence = requestFence(() => {}, controller.signal);
  const result = await postScopeRpc({ url: "http://127.0.0.1:1/mcp", token: null, id: "id-1", name: "list_kbs", args: {}, signal: controller.signal, fence,
    fetchImpl: async () => new Response(new ReadableStream({ pull(stream) {
      const chunk = chunks.shift();
      if (chunk === undefined) stream.close(); else stream.enqueue(new TextEncoder().encode(chunk));
    } }), { headers: { "content-type": "text/event-stream" } }),
  });
  expect(result).toEqual(textResult("ok"));
});

test("streamed upstream bytes are bounded even without content-length", async () => {
  let remaining = 24;
  const f = await fixture({ handler: () => new Response(new ReadableStream({
    pull(stream) {
      if (remaining-- === 0) stream.close();
      else stream.enqueue(new TextEncoder().encode("界".repeat(64 * 1024)));
    },
  }), { headers: { "content-type": "application/json" } }) });
  const response = await f.tool("list_kbs");
  expect(response.status).toBe(413);
  await denied(response);
});

test("revocation during body streaming suppresses all buffered data", async () => {
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ handler: (body) => {
    if (body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
    const encoded = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: textResult("SECRET-STREAMED") });
    return new Response(new ReadableStream({ async start(stream) {
      stream.enqueue(new TextEncoder().encode(encoded.slice(0, 10)));
      arrived.resolve(); await release.promise;
      try { stream.enqueue(new TextEncoder().encode(encoded.slice(10))); stream.close(); } catch { /* client cancelled */ }
    } }), { headers: { "content-type": "application/json" } });
  } });
  const response = f.tool("get_document", { kb: "kb_a", doc_id: "doc" });
  await arrived.promise; f.setLive(null); release.resolve();
  await denied(await response);
});

test("deadline covers upstream response body, not just response headers", async () => {
  let finish!: () => void;
  const f = await fixture({ timeoutMs: 40, handler: () => new Response(new ReadableStream({ start(stream) {
    stream.enqueue(new TextEncoder().encode("{"));
    finish = () => { try { stream.close(); } catch { /* cancelled */ } };
  } }), { headers: { "content-type": "application/json" } }) });
  try { await denied(await f.tool("list_kbs")); } finally { finish(); }
});

test("completed structured query results and current subset shrink remain readable", async () => {
  const payload = { schema: "knowloom.query-tool.v1", status: "completed", answer: "answer", references: [], child_runs: [{ kb_id: "kb_a", status: "completed", error: null }], warnings: [] };
  const f = await fixture({ handler: (body) => textResult(JSON.stringify(body.params.name === "list_kbs" ? catalog() : payload)) });
  f.setLive(["kb_a"]);
  const result = await reply(await f.tool("query", { question: "q", kb: "kb_a", mode: "fast", response_format: "json" }));
  expect(JSON.parse(result.result.content[0].text)).toEqual(payload);
  const listed = await reply(await f.tool("list_kbs", { response_format: "json" }));
  expect(JSON.parse(listed.result.content[0].text).knowledge_bases.map((r: { kb_id: string }) => r.kb_id)).toEqual(["kb_a"]);
});

test("even static metadata checks the catalog intersection at the final emission fence", async () => {
  let checks = 0; let revokeAt = Infinity;
  const f = await fixture({
    resolveScope: () => ++checks >= revokeAt ? ["kb_b"] : ["kb_a"],
    handler: () => textResult(JSON.stringify({ ...catalog(), knowledge_bases: [record("kb_a")] })),
  });
  expect(Object.keys((await reply(await f.rpc("ping"))).result)).toEqual([]);
  revokeAt = checks; // Repeat the same request, revoking exactly at its last authority read.
  checks = 0;
  await denied(await f.rpc("ping"));
});

test("streaming request size is counted without trusting content-length", async () => {
  const f = await fixture();
  let remaining = 3;
  const response = await fetch(f.proxy.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${f.issued.token}` },
    body: new ReadableStream({ pull(stream) {
      if (remaining-- === 0) stream.close(); else stream.enqueue(new TextEncoder().encode("x".repeat(64 * 1024)));
    } }),
  });
  expect(response.status).toBe(413);
  expect(f.calls).toHaveLength(0);
});

test("closing suppresses pending reads and forbids further in-memory use", async () => {
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ handler: async () => { arrived.resolve(); await release.promise; return textResult("SECRET-AFTER-CLOSE"); } });
  const pending = f.tool("list_kbs").then((r) => r.text(), () => "closed");
  await arrived.promise;
  await f.proxy.close(); release.resolve();
  expect(await pending).not.toContain("SECRET");
  expect(() => f.proxy.issueScope(grant)).toThrow("closed");
});

test("separate account stores cannot replay each other's tokens or server IDs", async () => {
  const a = await fixture(); const b = await fixture();
  expect(a.issued.token).not.toBe(b.issued.token);
  expect(a.issued.serverId).not.toBe(b.issued.serverId);
  expect((await b.rpc("ping", {}, { authorization: `Bearer ${a.issued.token}` })).status).toBe(401);
});

test("malformed or duplicate catalog identities never become selectors", async () => {
  for (const knowledge_bases of [[record("kb_a"), record("kb_a")], [{ ...record("kb_a"), queryable: "true" }], [{ ...record("kb_a"), kb_id: "/path" }], [{ ...record("kb_a"), reason_codes: [7] }]]) {
    const f = await fixture({ handler: () => textResult(JSON.stringify({ ...catalog(), knowledge_bases })) });
    await denied(await f.tool("search", { question: "q", kb: "kb_a" }));
    expect(f.calls).toHaveLength(1);
  }
});

test("rotating the existing connection object is fenced and read bearer never becomes a scope token", async () => {
  const arrived = deferred(); const release = deferred();
  const f = await fixture({ handler: async () => { arrived.resolve(); await release.promise; return textResult(JSON.stringify(catalog())); } });
  expect((await f.rpc("ping", {}, { authorization: "Bearer upstream-read-bearer" })).status).toBe(401);
  const response = f.tool("list_kbs");
  await arrived.promise; f.getConnection().token = "ROTATED-SECRET"; release.resolve();
  await denied(await response);
});

test("upstream body size, deadlines and redirects are bounded without forwarding secrets", async () => {
  const big = await fixture({ handler: () => new Response("X".repeat(4 * 1024 * 1024 + 1), { headers: { "content-type": "application/json" } }) });
  await denied(await big.tool("list_kbs"));
  const release = deferred();
  const slow = await fixture({ timeoutMs: 40, handler: async () => { await release.promise; return textResult("SECRET"); } });
  try { await denied(await slow.tool("list_kbs")); } finally { release.resolve(); }
  let targetHits = 0;
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { targetHits++; return new Response("SECRET"); } });
  cleanup.push(() => target.stop(true));
  const redirect = await fixture({ handler: () => Response.redirect(`http://127.0.0.1:${target.port}/steal`) });
  await denied(await redirect.tool("list_kbs"));
  expect(targetHits).toBe(0);
});

test("the proxy keeps KnowLoom's answer mode and its retrieval guidance", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const f = await fixture({
    handler: body => {
      if (body.method === "tools/call" && body.params.name === "query") seen.push(body.params.arguments);
      if (body.method === "tools/call" && body.params.name === "list_kbs") return textResult(JSON.stringify(catalog()));
      return textResult("answered");
    },
  });
  await f.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const list = await reply(await f.rpc("tools/list"));
  const tools = list.result.tools as unknown as Array<{ name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }>;
  const query = tools.find(tool => tool.name === "query")!;
  const search = tools.find(tool => tool.name === "search")!;
  // Regression lock: KnowLoom 0.2.4 answers conceptual questions through the
  // answer/deep modes; dropping "answer" here silently forced lexical fast
  // retrieval and made cross-concept questions miss.
  expect(query.inputSchema.properties.mode?.enum).toEqual(["fast", "answer", "deep", "research"]);
  expect(query.description).toContain("cross-concept");
  expect(query.description).toContain("multiple KB IDs, use deep or research");
  expect(search.description).toContain("not yet known");
  expect(query.description).toContain("Document names are not required");
  const result = await reply(await f.tool("query", { question: "为什么 fast 检索会漏", kb: "kb_a", mode: "answer" }));
  expect(result.result.isError).toBeUndefined();
  expect(result.result.content[0].text).toBe("answered");
  expect(seen[0]).toMatchObject({ mode: "answer" });
  await f.tool("query", { question: "跨库用法", kbs: ["kb_a", "kb_b"], mode: "deep" });
  expect(seen[1]).toMatchObject({ kbs: ["kb_a", "kb_b"], mode: "deep" });
});

// ---- multi-source routing ----
async function mixed(kbGrant: readonly string[], options: { pKbIds?: string[]; failUser?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "vox-scope-mixed-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const seen: Record<string, Array<{ name: string; args: Record<string, unknown>; auth: string }>> = { self: [], p: [], u: [] };
  const upstream = (key: string, ids: string[]) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const body = await req.json() as Rpc;
      seen[key]!.push({ name: body.params.name, args: body.params.arguments, auth: req.headers.get("authorization") ?? "" });
      if (key === "u" && options.failUser) return new Response("down", { status: 503 });
      const text = body.params.name === "list_kbs"
        ? JSON.stringify({ ...catalog(), knowledge_bases: [...ids, "kb_hidden"].map((id) => record(id, `${key}-${id}`)) })
        : `ok:${key}`;
      return Response.json({ jsonrpc: "2.0", id: body.id, result: textResult(text) });
    } });
    cleanup.push(() => server.stop(true));
    return `http://127.0.0.1:${server.port}/mcp`;
  };
  const selfUrl = upstream("self", ["kb_a"]);
  const pUrl = upstream("p", ["kb_p1", "kb_p2"]);
  const uUrl = upstream("u", ["kb_u1"]);
  let sources: Map<string, { kind: "provisioned" | "user"; label: string; url: string; token: string; kbIds: readonly string[] | null; version: string }> = new Map([
    ["p:eng", { kind: "provisioned", label: "Eng docs", url: pUrl, token: "provisioned-token", kbIds: options.pKbIds ?? ["kb_p1"], version: "p1" }],
    ["u:mine", { kind: "user", label: "Mine", url: uUrl, token: "user-token", kbIds: null, version: "u1" }],
  ]);
  const proxy = await startKnowloomScopeServer({
    root, sources: () => ({ self: { url: selfUrl, token: "self-token", version: "s1" }, sources, version: "all" }),
    resolveScope: () => ["kb_a", "p:eng/kb_p1", "p:eng/kb_p2", "u:mine/kb_u1", "p:eng/kb_hidden"],
  });
  cleanup.push(() => proxy.close());
  const issued = proxy.issueScope({ scopeId: "scope-m", agentId: "agent-m", revision: 1, kbIds: kbGrant });
  const tool = async (name: string, args: unknown = {}) => (await fetch(proxy.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${issued.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json() as Promise<{ result?: { content: [{ text: string }] }; error?: { code: number } }>;
  return { seen, tool, setSources: (next: typeof sources) => { sources = next; }, getSources: () => sources };
}
const ALL = ["kb_a", "p:eng/kb_p1", "p:eng/kb_p2", "u:mine/kb_u1", "p:eng/kb_hidden"];

test("list_kbs merges every source, prefixes refs, labels the source and filters provisioned ids", async () => {
  const f = await mixed(ALL);
  const out = await f.tool("list_kbs", { response_format: "json" });
  const rows = JSON.parse(out.result!.content[0].text).knowledge_bases as Array<{ kb_id: string; source: string }>;
  expect(rows.map((r) => [r.kb_id, r.source])).toEqual([["kb_a", "self"], ["p:eng/kb_p1", "Eng docs"], ["u:mine/kb_u1", "Mine"]]);
  expect(f.seen.p!.every((c) => c.auth === "Bearer provisioned-token")).toBe(true);
  expect(f.seen.u!.every((c) => c.auth === "Bearer user-token")).toBe(true);
  const md = await f.tool("list_kbs");
  expect(md.result!.content[0].text).toContain("| KB ID | Source |");
});

test("a failing source contributes nothing but the others still list", async () => {
  const f = await mixed(ALL, { failUser: true });
  const out = await f.tool("list_kbs", { response_format: "json" });
  const rows = JSON.parse(out.result!.content[0].text).knowledge_bases as Array<{ kb_id: string }>;
  expect(rows.map((r) => r.kb_id)).toEqual(["kb_a", "p:eng/kb_p1"]);
});

test("search on a provisioned ref goes to that url with its token and the bare kb id", async () => {
  const f = await mixed(ALL);
  const out = await f.tool("search", { question: "q", kb: "p:eng/kb_p1" });
  expect(out.result!.content[0].text).toBe("ok:p");
  const call = f.seen.p!.find((c) => c.name === "search")!;
  expect(call.args.kb).toBe("kb_p1");
  expect(call.auth).toBe("Bearer provisioned-token");
  expect(f.seen.self!.some((c) => c.name === "search")).toBe(false);
  const multi = await f.tool("search", { question: "q", kbs: ["u:mine/kb_u1"] });
  expect(multi.result!.content[0].text).toBe("ok:u");
  expect(f.seen.u!.find((c) => c.name === "search")!.args.kbs).toEqual(["kb_u1"]);
});

test("a provisioned ref outside the entry's kbIds is denied and never forwarded", async () => {
  const f = await mixed(ALL);
  for (const kb of ["p:eng/kb_p2", "p:eng/kb_hidden"]) {
    const out = await f.tool("search", { question: "q", kb });
    expect(out.error?.code).toBe(-32001);
  }
  expect(f.seen.p!.some((c) => c.name === "search")).toBe(false);
});

test("mixed-source ids in one call are rejected with -32602", async () => {
  const f = await mixed(ALL);
  const out = await f.tool("search", { question: "q", kbs: ["kb_a", "p:eng/kb_p1"] });
  expect(out.error?.code).toBe(-32602);
  expect(f.seen.p!.length + f.seen.self!.length + f.seen.u!.length).toBe(0);
});

test("a source that disappears between requests denies reads on its refs", async () => {
  const f = await mixed(ALL);
  expect((await f.tool("search", { question: "q", kb: "u:mine/kb_u1" })).result).toBeDefined();
  const next = new Map(f.getSources()); next.delete("u:mine");
  f.setSources(next);
  expect((await f.tool("search", { question: "q", kb: "u:mine/kb_u1" })).error?.code).toBe(-32001);
  const rows = JSON.parse((await f.tool("list_kbs", { response_format: "json" })).result!.content[0].text).knowledge_bases as Array<{ kb_id: string }>;
  expect(rows.map((r) => r.kb_id)).toEqual(["kb_a", "p:eng/kb_p1"]);
});
