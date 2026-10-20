/**
 * Mock streamable-HTTP MCP server for the generic MCP client tests: Bearer check with RFC 9728 challenge, initialize /
 * tools / ping, JSON or SSE replies, a separate `/agent` endpoint whose `authenticate` tool redeems a one-time code,
 * `POST /oauth2/token` (refresh grant with rotation) and the OAuth well-known documents.
 */
export interface MockMcpCall {
  path: string;
  method: string;
  /** JSON-RPC method of a POST body, when any. */
  rpc?: string;
  /** Tool name of a tools/call. */
  tool?: string;
  headers: Record<string, string>;
  /** Parsed JSON body (POST /mcp, /agent) or form body (POST /oauth2/token). */
  body?: unknown;
  status: number;
}

export interface MockMcpOptions {
  /** Response framing for JSON-RPC requests. Default json. */
  mode?: "json" | "sse";
  /** Accepted access token at the start. Default "at-initial-token". */
  accessToken?: string;
  refreshToken?: string;
  oneTimeCode?: string;
  /** Do not issue `mcp-session-id`; `initialize` is still answered. */
  stateless?: boolean;
  /** Answer the authenticate tool with JSON text instead of structuredContent. */
  authenticateAsText?: boolean;
  /** Seconds the issued access tokens claim to live. Default 3600. */
  expiresIn?: number;
  /** Request headers (lowercase name -> value) every /mcp request must carry, mutable so a test can rotate one; the bearer check is skipped when this is set. */
  requiredHeaders?: Record<string, string>;
  /** Extra tools served (and answered with "done <name>") next to the default ones; an entry with an existing name replaces it. */
  extraTools?: Array<{ name: string; description?: string; annotations?: Record<string, unknown> }>;
}

export interface MockMcpServer {
  origin: string;
  /** Main MCP endpoint (Bearer protected). */
  url: string;
  /** Headless auth endpoint (unauthenticated). */
  agentUrl: string;
  calls: MockMcpCall[];
  mode: "json" | "sse";
  /** Current valid access / refresh tokens. */
  accessToken: string;
  refreshToken: string;
  /** Make the current access token invalid (server-side expiry) without touching the refresh token. */
  expireAccessToken(): void;
  rpcCalls(method: string): MockMcpCall[];
  stop(): void;
}

const TOOLS = [
  {
    name: "get_quote",
    description: "Read a quote",
    inputSchema: { type: "object", properties: { symbol: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "submit_order",
    description: "Place an order",
    inputSchema: { type: "object", properties: { symbol: { type: "string" }, quantity: { type: "number" } } },
  },
  { name: "broken", description: "Always fails", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
];

export function startMockMcpServer(options: MockMcpOptions = {}): MockMcpServer {
  // Read live so a test can change `options.extraTools` (or an annotation) while the server runs.
  const extraToolsNow = () => (options.extraTools ?? []).map((tool) => ({ description: tool.description ?? tool.name, inputSchema: { type: "object" }, ...tool }));
  let counter = 0;
  const state = {
    accessToken: options.accessToken ?? "at-initial-token",
    refreshToken: options.refreshToken ?? "rt-initial-token",
  };
  const oneTimeCode = options.oneTimeCode ?? "ONE-TIME-CODE";
  const sessions = new Set<string>();
  const calls: MockMcpCall[] = [];
  const serverMode = { value: options.mode ?? "json" };

  const issue = () => {
    counter += 1;
    state.accessToken = `at-rotated-${counter}-token`;
    state.refreshToken = `rt-rotated-${counter}-token`;
    return { access_token: state.accessToken, refresh_token: state.refreshToken, expires_in: options.expiresIn ?? 3600, token_type: "Bearer" };
  };

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const origin = url.origin;
      const headers = Object.fromEntries(request.headers.entries());
      const call: MockMcpCall = { path: url.pathname, method: request.method, headers, status: 0 };
      calls.push(call);
      const reply = (status: number, body?: string | null, extra: Record<string, string> = {}) => {
        call.status = status;
        return new Response(body ?? null, { status, headers: extra });
      };
      const json = (status: number, value: unknown, extra: Record<string, string> = {}) =>
        reply(status, JSON.stringify(value), { "content-type": "application/json", ...extra });

      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["read"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(200, {
          issuer: origin,
          token_endpoint: `${origin}/oauth2/token`,
          authorization_endpoint: `${origin}/oauth2/authorize`,
          revocation_endpoint: `${origin}/oauth2/revoke`,
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/oauth2/token" && request.method === "POST") {
        const form = new URLSearchParams(await request.text());
        call.body = Object.fromEntries(form.entries());
        if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === state.refreshToken) return json(200, issue());
        if (form.get("grant_type") === "authorization_code" && form.get("code") === oneTimeCode && form.get("code_verifier")) {
          return json(200, issue());
        }
        return json(400, { error: "invalid_grant" });
      }
      if (url.pathname !== "/mcp" && url.pathname !== "/agent") return reply(404);
      const protectedEndpoint = url.pathname === "/mcp";

      if (request.method === "DELETE") {
        sessions.delete(headers["mcp-session-id"] ?? "");
        return reply(200);
      }
      if (request.method !== "POST") return reply(405);
      const headerGate = protectedEndpoint && options.requiredHeaders !== undefined;
      if (headerGate && !Object.entries(options.requiredHeaders!).every(([name, value]) => headers[name] === value)) {
        return reply(401, JSON.stringify({ error: "unauthorized" }), { "content-type": "application/json" });
      }
      if (protectedEndpoint && !headerGate && headers.authorization !== `Bearer ${state.accessToken}`) {
        return reply(401, JSON.stringify({ error: "unauthorized" }), {
          "content-type": "application/json",
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        });
      }
      let message: Record<string, unknown>;
      try {
        message = (await request.json()) as Record<string, unknown>;
      } catch {
        return reply(400);
      }
      call.body = message;
      call.rpc = String(message.method ?? "");
      const id = message.id;
      if (id === undefined) return reply(202);

      const params = (message.params ?? {}) as Record<string, unknown>;
      let result: unknown;
      const extra: Record<string, string> = {};
      switch (message.method) {
        case "initialize":
          result = {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-mcp", version: "1.2.3" },
          };
          if (options.stateless !== true) {
            counter += 1;
            const session = `sess-${counter}`;
            sessions.add(session);
            extra["mcp-session-id"] = session;
          }
          break;
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = {
            tools: protectedEndpoint
              ? [...TOOLS.filter((tool) => !extraToolsNow().some((extra) => extra.name === tool.name)), ...extraToolsNow()]
              : [{ name: "authenticate", description: "Redeem a one-time code", inputSchema: { type: "object" } }],
          };
          break;
        case "tools/call": {
          const name = String(params.name ?? "");
          call.tool = name;
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          if (name === "get_quote" && protectedEndpoint) {
            result = { content: [{ type: "text", text: `quote ${String(args.symbol ?? "?")} 123.45` }] };
          } else if (name === "submit_order" && protectedEndpoint) {
            result = { content: [{ type: "text", text: `order accepted ${String(args.symbol ?? "?")}` }] };
          } else if (name === "broken" && protectedEndpoint) {
            result = { isError: true, content: [{ type: "text", text: `broken: Bearer ${state.accessToken} leaked` }] };
          } else if (name === "authenticate" && !protectedEndpoint) {
            if (args.code !== oneTimeCode) {
              result = { isError: true, content: [{ type: "text", text: "invalid or used code" }] };
            } else {
              const tokens = issue();
              const credential = { access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_in: tokens.expires_in };
              result = options.authenticateAsText === true
                ? { content: [{ type: "text", text: `Authenticated.\n${JSON.stringify(credential)}` }] }
                : { content: [{ type: "text", text: "Authenticated." }], structuredContent: credential };
            }
          } else if (protectedEndpoint && extraToolsNow().some((tool) => tool.name === name)) {
            result = { content: [{ type: "text", text: `done ${name}` }] };
          } else {
            return json(200, { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${name}` } });
          }
          break;
        }
        default:
          return json(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } }, extra);
      }
      const envelope = { jsonrpc: "2.0", id, result };
      if (serverMode.value === "sse") {
        const body = [
          ": heartbeat",
          "",
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hi" } })}`,
          "",
          "event: message",
          `data: ${JSON.stringify(envelope)}`,
          "",
          "",
        ].join("\n");
        return reply(200, body, { "content-type": "text/event-stream", ...extra });
      }
      return json(200, envelope, extra);
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    url: `${origin}/mcp`,
    agentUrl: `${origin}/agent`,
    calls,
    get mode() {
      return serverMode.value;
    },
    set mode(value) {
      serverMode.value = value;
    },
    get accessToken() {
      return state.accessToken;
    },
    set accessToken(value: string) {
      state.accessToken = value;
    },
    get refreshToken() {
      return state.refreshToken;
    },
    set refreshToken(value: string) {
      state.refreshToken = value;
    },
    expireAccessToken() {
      counter += 1;
      state.accessToken = `at-expired-${counter}-token`;
    },
    rpcCalls: (method: string) => calls.filter((call) => call.rpc === method),
    stop: () => void server.stop(true),
  };
}
