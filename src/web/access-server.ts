import { randomUUID } from "node:crypto";

import { validateHttpProxy } from "../config/http-proxy.ts";
import { WebSearchError } from "./search-contract.ts";
import { describeSearchChain, searchWebWithFallback } from "./search-chain.ts";
import { fetchPage, PageFetchError } from "./page-fetch.ts";

import { warnWebAccessMcp, type WebAccessConfig } from "./access-config.ts";

export interface WebAccessServerHandle {
  url: string;
  token: string;
  close(): Promise<void>;
}

const PROTOCOL_VERSION = "2024-11-05";

const TOOL_DESCRIPTORS = [
  {
    name: "web_search",
    description:
      "Search the public web and return titles, URLs, and snippets. Tries keyless Exa public search with Bing HTML fallback first, then configured Exa and Brave Search if keyless search fails or returns no results.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        count: { type: "number", description: "Result count between 1 and 10" },
      },
      required: ["query"],
    },
    // Read-only public lookups: lets the runtime admit them without an
    // interactive approval (e.g. in scheduled routines).
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "web_fetch",
    description:
      "Fetch one public http(s) page and return its readable text. Loopback and private-network addresses are refused.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http(s) URL to fetch" },
      },
      required: ["url"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
] as const;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function jsonBody(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rpcError(id: unknown, code: number, message: string): Response {
  return jsonBody({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function toolFailure(id: unknown, message: string): Response {
  return jsonBody({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: message }], isError: true },
  });
}

function toolText(id: unknown, text: string): Response {
  return jsonBody({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }], isError: false },
  });
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function startWebAccessServer(options: {
  config: WebAccessConfig | (() => WebAccessConfig);
  fetchImpl?: typeof fetch;
  /** Bind address. Defaults to every interface; the URL handed to callers names loopback unless a host is given. */
  hostname?: string;
  port?: number;
}): Promise<WebAccessServerHandle> {
  const token = randomUUID().replaceAll("-", "");
  const configSource = options.config;
  const currentConfig = (): WebAccessConfig =>
    typeof configSource === "function" ? configSource() : configSource;
  const proxy = process.env.VOXLOOM_WEB_HTTP_PROXY;
  const fetchImpl: typeof fetch | undefined = options.fetchImpl ?? (proxy
    ? Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      fetch(input, { ...init, proxy: validateHttpProxy(proxy, "web_proxy_invalid") }), { preconnect: fetch.preconnect })
    : undefined);

  const bindHost = options.hostname ?? "0.0.0.0";
  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: bindHost,
    // Match the MCP budget: five sequential 15s search attempts plus overhead.
    idleTimeout: 90,
    fetch: async (request: Request): Promise<Response> => {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ error: "method not allowed" }), {
          status: 405,
          headers: { allow: "POST", "content-type": "application/json" },
        });
      }
      const authorization = request.headers.get("authorization") ?? "";
      if (authorization !== `Bearer ${token}`) {
        return jsonBody({ error: "unauthorized" }, 401);
      }
      let parsed: JsonRpcRequest;
      try {
        parsed = (await request.json()) as JsonRpcRequest;
      } catch {
        return rpcError(null, -32700, "body is not valid JSON");
      }
      const id = parsed.id;
      const method = String(parsed.method ?? "");
      if (id === undefined) {
        return new Response(null, { status: 202 });
      }
      const params = record(parsed.params);
      switch (method) {
        case "initialize":
          return jsonBody({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion:
                typeof params.protocolVersion === "string"
                  ? params.protocolVersion
                  : PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "voxloom-web", version: "1.0.0" },
            },
          });
        case "ping":
          return jsonBody({ jsonrpc: "2.0", id, result: {} });
        case "tools/list":
          return jsonBody({ jsonrpc: "2.0", id, result: { tools: TOOL_DESCRIPTORS } });
        case "tools/call": {
          const name = String(params.name ?? "");
          const args = record(params.arguments);
          if (name === "web_search") {
            const query = String(args.query ?? "").trim();
            if (query === "") return rpcError(id, -32602, "web_search requires a query");
            try {
              const config = currentConfig();
              const shared = {
                query,
                ...(typeof args.count === "number" ? { count: args.count } : {}),
                ...(fetchImpl === undefined ? {} : { fetchImpl }),
              };
              const chain = await searchWebWithFallback({
                ...shared,
                config,
                onFallback: (failure, next) =>
                  warnWebAccessMcp(`web_search ${failure.provider} failed (${failure.reason}); ${next === null ? "no provider left" : `falling back to ${next}`}`),
              });
              const summary = describeSearchChain(chain);
              const text = chain.results.length === 0
                ? `No web results.\n${summary}`
                : `${chain.results
                    .map((item) => `- ${item.title} (${item.url})\n  ${item.description}`)
                    .join("\n")}\n${summary}`;
              return toolText(id, text);
            } catch (error) {
              const code = error instanceof WebSearchError ? error.code : "network";
              return toolFailure(
                id,
                `web_search failed (${code}): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          if (name === "web_fetch") {
            const url = String(args.url ?? "").trim();
            if (url === "") return rpcError(id, -32602, "web_fetch requires a url");
            try {
              const page = await fetchPage({
                url,
                ...(fetchImpl === undefined ? {} : { fetchImpl }),
              });
              return toolText(id, `URL: ${page.url}\n\n${page.text}`);
            } catch (error) {
              const code = error instanceof PageFetchError ? error.code : "network";
              return toolFailure(
                id,
                `web_fetch failed (${code}): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          return rpcError(id, -32602, `unknown tool ${name}`);
        }
        default:
          return rpcError(id, -32601, `unsupported method ${method}`);
      }
    },
  });

  return {
    url: `http://${bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost}:${server.port}/mcp`,
    token,
    close: async () => {
      await server.stop(true);
    },
  };
}
