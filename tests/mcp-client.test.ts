import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { resolvePaths } from "../src/config/paths.ts";
import { MCP_DEFAULT_ACCEPT_ENCODING, McpClient, McpError, parseResourceMetadataUrl, type TokenProvider } from "../src/mcp/client.ts";
import { createMcpClient } from "../src/mcp/servers.ts";
import { parseMcpServerConfig } from "../src/config/settings.ts";
import { credentialTokenProvider } from "../src/mcp/oauth.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer, type MockMcpServer } from "./fixtures/mcp-server.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function mock(options: Parameters<typeof startMockMcpServer>[0] = {}): MockMcpServer {
  const server = startMockMcpServer(options);
  cleanup.push(() => server.stop());
  return server;
}

function bearer(token: () => string): TokenProvider {
  return { header: async () => `Bearer ${token()}` };
}

async function failureOf(promise: Promise<unknown>): Promise<McpError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(McpError);
    return error as McpError;
  }
  throw new Error("expected a failure");
}

test("every MCP request re-checks the endpoint, so a save-time public answer cannot become private later", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-guard-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const store = CredentialStore.open(paths.credentialsFile);
  const parsed = parseMcpServerConfig({
    serverId: "local", label: "Local", url: "http://localhost:9/mcp", transport: "streamable-http",
    auth: { kind: "none" }, readOnly: true, allowPrivate: false, createdAt: new Date().toISOString(),
  });
  if (parsed.transport !== "streamable-http") throw new Error("expected streamable-http");
  const config = parsed;
  let fetched = false;
  const fetchImpl = async () => { fetched = true; return Response.json({ jsonrpc: "2.0", id: 1, result: {} }); };
  const refused = createMcpClient(store, config, { handshake: "none", fetchImpl });
  const error = await failureOf(refused.request("ping"));
  expect(error.code).toBe("unreachable");
  expect(fetched).toBe(false);
  const allowed = createMcpClient(store, { ...config, allowPrivate: true }, { handshake: "none", fetchImpl });
  await allowed.request("ping");
  expect(fetched).toBe(true);
});

test("lazy handshake runs once and echoes the session id", async () => {
  const server = mock();
  const client = new McpClient({ url: server.url, tokenProvider: bearer(() => server.accessToken), headers: { "x-example-mode": "demo" } });
  expect(server.calls).toHaveLength(0);
  const tools = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual(["get_quote", "submit_order", "broken"]);
  const result = await client.callTool("get_quote", { symbol: "AAPL" });
  expect(result.text).toBe("quote AAPL 123.45");
  await client.ping();
  expect(server.rpcCalls("initialize")).toHaveLength(1);
  expect(server.rpcCalls("notifications/initialized")).toHaveLength(1);
  const followUps = [...server.rpcCalls("tools/list"), ...server.rpcCalls("tools/call"), ...server.rpcCalls("ping")];
  expect(followUps).toHaveLength(3);
  for (const call of followUps) {
    expect(call.headers["mcp-session-id"]).toMatch(/^sess-/u);
    expect(call.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(call.headers["x-example-mode"]).toBe("demo");
  }
  expect(server.rpcCalls("initialize")[0]?.headers["mcp-session-id"]).toBeUndefined();
  expect(client.serverInfo?.serverInfo).toEqual({ name: "mock-mcp", version: "1.2.3" });
  await client.close();
  expect(server.calls.at(-1)?.method).toBe("DELETE");
});

test("concurrent first calls share one initialize", async () => {
  const server = mock();
  const client = new McpClient({ url: server.url, tokenProvider: bearer(() => server.accessToken) });
  await Promise.all([client.listTools(), client.ping(), client.callTool("get_quote", {})]);
  expect(server.rpcCalls("initialize")).toHaveLength(1);
});

test("handshake none sends no initialize", async () => {
  const server = mock({ stateless: true });
  const client = new McpClient({ url: server.url, tokenProvider: bearer(() => server.accessToken), handshake: "none" });
  expect((await client.callTool("get_quote", { symbol: "X" })).text).toContain("quote X");
  await client.listTools();
  expect(server.rpcCalls("initialize")).toHaveLength(0);
  expect(server.rpcCalls("notifications/initialized")).toHaveLength(0);
  expect(server.calls.every((call) => call.headers["mcp-session-id"] === undefined)).toBe(true);
  expect(await client.initialize()).toBeNull();
});

test("parses JSON and SSE responses (skipping notifications and heartbeats)", async () => {
  for (const mode of ["json", "sse"] as const) {
    const server = mock({ mode });
    const client = new McpClient({ url: server.url, tokenProvider: bearer(() => server.accessToken) });
    expect((await client.callTool("get_quote", { symbol: "Z" })).text).toBe("quote Z 123.45");
    expect((await client.listTools()).length).toBe(3);
  }
});

test("SSE parser is strict about malformed events and missing responses", async () => {
  const sse = (body: string): typeof fetch => (async () => new Response(body, { headers: { "content-type": "text/event-stream" } })) as never;
  const make = (body: string) => new McpClient({ url: "https://mcp.example.com", handshake: "none", fetchImpl: sse(body) });
  expect((await failureOf(make("data: {not json}\n\n").ping())).code).toBe("invalid_response");
  expect((await failureOf(make("data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/x\"}\n\n").ping())).code).toBe("invalid_response");
  expect((await failureOf(make("data: {\"jsonrpc\":\"2.0\",\"id\":99,\"result\":{}}\n\n").ping())).code).toBe("invalid_response");
  await make("data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\r\n\r\n").ping();
  await make("data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}").ping(); // final event without blank line
  const html = new McpClient({ url: "https://mcp.example.com", handshake: "none", fetchImpl: (async () => new Response("<html>", { headers: { "content-type": "text/html" } })) as never });
  expect((await failureOf(html.ping())).code).toBe("invalid_response");
});

test("unauthorized maps 401 and surfaces the resource metadata URL", async () => {
  const server = mock();
  const client = new McpClient({ url: server.url, tokenProvider: bearer(() => "wrong-token-value") });
  const error = await failureOf(client.listTools());
  expect(error.code).toBe("unauthorized");
  expect(error.status).toBe(401);
  expect(error.resourceMetadataUrl).toBe(`${server.origin}/.well-known/oauth-protected-resource`);
  expect(error.message).not.toContain("wrong-token-value");
  const anonymous = await failureOf(new McpClient({ url: server.url }).ping());
  expect(anonymous.code).toBe("unauthorized");
  expect(parseResourceMetadataUrl('Bearer realm="x", resource_metadata="https://a.example/.well-known/oauth-protected-resource"')).toBe("https://a.example/.well-known/oauth-protected-resource");
  expect(parseResourceMetadataUrl('Bearer resource_metadata="javascript:alert(1)"')).toBeUndefined();
  expect(parseResourceMetadataUrl(null)).toBeUndefined();
});

test("error classes: unreachable, timeout without retry, oversize, rpc errors, redirect policy", async () => {
  const unreachable = new McpClient({ url: "http://127.0.0.1:1/mcp", handshake: "none", timeoutMs: 2_000 });
  expect((await failureOf(unreachable.ping())).code).toBe("unreachable");

  let attempts = 0;
  let redirectMode: unknown;
  const hanging = new McpClient({
    url: "https://mcp.example.com",
    handshake: "none",
    timeoutMs: 1_000,
    fetchImpl: ((_url: string, init: RequestInit) => {
      attempts += 1;
      redirectMode = init.redirect;
      return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }) as never,
  });
  const timeout = await failureOf(hanging.ping());
  expect(timeout.code).toBe("unreachable");
  expect(timeout.message).toContain("timed out");
  expect(attempts).toBe(1);
  expect(redirectMode).toBe("error");

  const big = new McpClient({
    url: "https://mcp.example.com",
    handshake: "none",
    maxResponseBytes: 64,
    fetchImpl: (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { pad: "x".repeat(500) } }), { headers: { "content-type": "application/json" } })) as never,
  });
  expect((await failureOf(big.ping())).code).toBe("invalid_response");

  const server = mock();
  const client = new McpClient({ url: server.url, tokenProvider: bearer(() => server.accessToken) });
  const rpc = await failureOf(client.callTool("nope", {}));
  expect(rpc.code).toBe("protocol_error");
  const status = new McpClient({ url: "https://mcp.example.com", handshake: "none", fetchImpl: (async () => new Response("", { status: 503 })) as never });
  expect((await failureOf(status.ping())).code).toBe("unreachable");
  expect(() => new McpClient({ url: "https://u:p@mcp.example.com" })).toThrow();
});

test("tool errors are scrubbed; token never reaches messages or console", async () => {
  const server = mock();
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-client-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("m", { kind: "bearer", accessToken: server.accessToken });

  const client = new McpClient({ url: server.url, tokenProvider: credentialTokenProvider(store, "m") });
  const error = await failureOf(client.callTool("broken", {}));
  expect(error.code).toBe("tool_error");
  expect(error.message).toContain("broken:");
  expect(error.message).not.toContain(server.accessToken);
  // The guard is process-global and installed once. Exercise its real output in
  // a fresh process instead of replacing console methods after another suite
  // has already installed it.
  const moduleUrl = pathToFileURL(join(import.meta.dir, "../src/secrets/credential-store.ts")).href;
  const child = Bun.spawn([process.execPath, "--eval", `
    import { CredentialStore, installRedactingConsole } from ${JSON.stringify(moduleUrl)};
    const store = CredentialStore.open(${JSON.stringify(resolvePaths(dir).credentialsFile)});
    installRedactingConsole(store.redactionSecrets());
    console.error(new Error(${JSON.stringify(error.message)}));
    console.error(${JSON.stringify(`failed: Bearer ${server.accessToken}`)});
    console.log(${JSON.stringify({ header: `Bearer ${server.accessToken}`, token: server.accessToken })});
  `], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(0);
  expect(stderr).toContain("broken:");
  expect(stderr).toContain("failed: Bearer [REDACTED]");
  expect(stdout).toContain("[REDACTED]");
  expect(stdout + stderr).not.toContain(server.accessToken);
});

test("refreshes once on 401 and then succeeds; a failed refresh surfaces unauthorized", async () => {
  const server = mock();
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-client-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("m", { kind: "oauth", accessToken: server.accessToken, refreshToken: server.refreshToken, expiresAt: Date.now() + 3_600_000 });
  const provider = credentialTokenProvider(store, "m", { tokenEndpoint: `${server.origin}/oauth2/token`, clientId: "cid" });
  const client = new McpClient({ url: server.url, tokenProvider: provider });

  expect((await client.callTool("get_quote", { symbol: "A" })).text).toContain("quote A");
  server.expireAccessToken();
  const before = server.calls.filter((call) => call.path === "/oauth2/token").length;
  expect((await client.callTool("get_quote", { symbol: "B" })).text).toContain("quote B");
  expect(server.calls.filter((call) => call.path === "/oauth2/token").length - before).toBe(1);
  expect(store.getMcpCredential("m")).toMatchObject({ kind: "oauth", accessToken: server.accessToken, refreshToken: server.refreshToken });
  expect(server.calls.find((call) => call.path === "/oauth2/token")?.body).toMatchObject({ grant_type: "refresh_token", client_id: "cid" });

  // Refresh token revoked: one refresh attempt, then unauthorized (no loop).
  server.expireAccessToken();
  server.refreshToken = "rt-revoked-elsewhere";
  const attemptsBefore = server.calls.filter((call) => call.path === "/oauth2/token").length;
  const error = await failureOf(client.callTool("get_quote", { symbol: "C" }));
  expect(error.code).toBe("unauthorized");
  expect(server.calls.filter((call) => call.path === "/oauth2/token").length - attemptsBefore).toBe(1);
});

test("session loss (404) re-initializes once", async () => {
  let posts = 0;
  let initializes = 0;
  const client = new McpClient({
    url: "https://mcp.example.com",
    fetchImpl: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string };
      posts += 1;
      const headers = { "content-type": "application/json", "mcp-session-id": `s${initializes}` };
      if (body.method === "initialize") {
        initializes += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "n", version: "1" } } }), { headers: { ...headers, "mcp-session-id": `s${initializes}` } });
      }
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (posts === 4) return new Response("", { status: 404 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { headers });
    }) as never,
  });
  await client.ping();
  expect(initializes).toBe(1);
  await client.ping();
  expect(initializes).toBe(2);
});

function rpcReply(id: unknown, result: unknown = { ok: true }): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function jsonFetch(handler: (body: { id?: unknown; method: string }, init: RequestInit) => string | Response): { fetchImpl: (url: string, init: RequestInit) => Promise<Response>; inits: RequestInit[] } {
  const inits: RequestInit[] = [];
  return {
    inits,
    fetchImpl: async (_url, init) => {
      inits.push(init);
      const out = handler(JSON.parse(String(init.body)) as { id?: unknown; method: string }, init);
      return typeof out === "string" ? new Response(out, { headers: { "content-type": "application/json" } }) : out;
    },
  };
}

test("request() pins the id, skips the handshake and returns the raw result", async () => {
  const double = jsonFetch((body) => rpcReply(body.id, { content: [], extra: 1 }));
  const client = new McpClient({ url: "http://127.0.0.1:1/mcp/", handshake: "none", fetchImpl: double.fetchImpl });
  expect(await client.request("tools/call", { name: "x", arguments: {} }, { id: "req-7" })).toEqual({ content: [], extra: 1 });
  expect(JSON.parse(String(double.inits[0]?.body))).toMatchObject({ id: "req-7", method: "tools/call" });
  // Without a pinned id the counter is used, and the response must still match exactly.
  const wrong = jsonFetch((body) => rpcReply(`${String(body.id)}-x`));
  const error = await failureOf(new McpClient({ url: "http://127.0.0.1:1/mcp/", handshake: "none", fetchImpl: wrong.fetchImpl }).request("ping"));
  expect(error.code).toBe("invalid_response");
});

test("strictResponses rejects foreign responses, batches and server requests but skips notifications", async () => {
  const make = (handler: Parameters<typeof jsonFetch>[0], strictResponses: boolean) =>
    new McpClient({ url: "http://127.0.0.1:1/mcp/", handshake: "none", strictResponses, fetchImpl: jsonFetch(handler).fetchImpl });
  const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} });
  const sse = (...events: string[]) => new Response(events.map((event) => `data: ${event}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  // Lenient (default): a foreign response is skipped and the right one is found, also inside a batch.
  expect(await make((body) => sse(rpcReply("other"), rpcReply(body.id, 1)), false).request("ping")).toBe(1);
  expect(await make((body) => `[${rpcReply("other")},${rpcReply(body.id, 2)}]`, false).request("ping")).toBe(2);
  // Strict: notifications are still skipped, everything else that is not our response is invalid.
  expect(await make((body) => sse(notification, rpcReply(body.id, 3)), true).request("ping")).toBe(3);
  expect((await failureOf(make((body) => sse(rpcReply("other"), rpcReply(body.id, 1)), true).request("ping"))).code).toBe("invalid_response");
  expect((await failureOf(make((body) => sse(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "sampling/createMessage" }), rpcReply(body.id)), true).request("ping"))).code).toBe("invalid_response");
  expect((await failureOf(make((body) => `[${rpcReply(body.id)}]`, true).request("ping"))).code).toBe("invalid_response");
});

test("verbatimToolErrors keeps the full multi-line text; the default summarizes", async () => {
  const text = `line one\nline two ${"x".repeat(400)}`;
  const double = jsonFetch((body) => rpcReply(body.id, { isError: true, content: [{ type: "text", text }] }));
  const options = { url: "http://127.0.0.1:1/mcp/", handshake: "none" as const, fetchImpl: double.fetchImpl };
  const summary = await failureOf(new McpClient(options).callTool("t"));
  expect(summary.code).toBe("tool_error");
  expect(summary.message).not.toContain("\n");
  expect(summary.message.length).toBeLessThan(text.length);
  expect((await failureOf(new McpClient({ ...options, verbatimToolErrors: true }).callTool("t"))).message).toBe(text);
});

test("networkDetail keeps a scrubbed transport failure text, off by default", async () => {
  const secret = "S".repeat(40);
  const fetchImpl = async () => {
    throw new Error(`connect ECONNREFUSED 127.0.0.1:1 with Bearer ${secret}`);
  };
  const options = { url: "http://127.0.0.1:1/mcp/", handshake: "none" as const, tokenProvider: bearer(() => secret), fetchImpl };
  const quiet = await failureOf(new McpClient(options).ping());
  expect(quiet.code).toBe("unreachable");
  expect(quiet.details.detail).toBeUndefined();
  const detailed = await failureOf(new McpClient({ ...options, networkDetail: true }).ping());
  expect(detailed.details.detail).toContain("ECONNREFUSED");
  expect(detailed.details.detail).not.toContain(secret);
  expect(detailed.message).not.toContain("ECONNREFUSED");
  expect(detailed.details.method).toBe("ping");
});

test("redirect policy defaults to error and can be relaxed; rpc failures name their method", async () => {
  const double = jsonFetch((body) => JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "nope" } }));
  const base = { url: "http://127.0.0.1:1/mcp/", handshake: "none" as const, fetchImpl: double.fetchImpl };
  const failure = await failureOf(new McpClient(base).callTool("t"));
  expect(failure.code).toBe("protocol_error");
  expect(failure.details.method).toBe("tools/call");
  await failureOf(new McpClient({ ...base, redirect: "follow" }).callTool("t"));
  expect(double.inits.map((init) => init.redirect)).toEqual(["error", "follow"]);
});

test("MCP HTTP requests omit zstd from default Accept-Encoding, decode gzip, and allow explicit override", async () => {
  const seenEncodings: Array<{ method: string; encoding: string | null }> = [];
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const encoding = req.headers.get("accept-encoding");
      seenEncodings.push({ method: req.method, encoding });
      // Reproduce gateways that reject zstd content negotiation with HTTP 502.
      if (encoding !== null && /\bzstd\b/iu.test(encoding)) {
        return new Response("cannot inspect zstd upstream response", { status: 502 });
      }
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      const body = (await req.json()) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize"
        ? { protocolVersion: "2025-06-18", serverInfo: { name: "gw-mcp", version: "1.0" }, capabilities: {} }
        : { tools: [{ name: "ping_gw", description: "ok", inputSchema: { type: "object", properties: {} } }] };
      const payload = gzipSync(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: body.id, result })));
      return new Response(payload, {
        headers: { "content-type": "application/json", "content-encoding": "gzip", "mcp-session-id": "sess-gw" },
      });
    },
  });
  cleanup.push(() => gateway.stop(true));

  const client = new McpClient({ url: `${gateway.url}mcp` });
  const tools = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual(["ping_gw"]);
  await client.close();
  expect(seenEncodings.length).toBeGreaterThanOrEqual(4); // initialize, notifications/initialized, tools/list, DELETE
  for (const entry of seenEncodings) {
    expect(entry.encoding).toBe(MCP_DEFAULT_ACCEPT_ENCODING);
    expect(entry.encoding).not.toContain("zstd");
  }

  // Explicit static Accept-Encoding overrides the default without duplicating the header.
  const custom = new McpClient({ url: `${gateway.url}mcp`, handshake: "none", headers: { "Accept-Encoding": "identity" } });
  const before = seenEncodings.length;
  await custom.listTools();
  expect(seenEncodings[before]?.encoding).toBe("identity");
});
