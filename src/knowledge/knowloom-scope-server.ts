import { randomUUID } from "node:crypto";

import {
  parseKbTable,
  type FetchLike,
  type KnowLoomKb,
} from "./knowloom-bridge.ts";
import { normalizeKnowloomKbIds } from "./knowloom-runtime.ts";

// Token-scoped MCP proxy in front of the global KnowLoom endpoint. Agent
// bindings are advisory prompt text only; this proxy is the enforcement point
// so a coding run can never read a knowledge base its agent did not bind.
const PROTOCOL_VERSION = "2025-06-18";
const CATALOG_TTL_MS = 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface KnowLoomScopeServerHandle {
  url: string;
  issueScope(kbIds: readonly string[] | string | null | undefined): string;
  close(): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function envelopeResult(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  return isRecord(payload.result) ? payload.result : null;
}

function resultText(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .filter((item) => item.type === "text")
    .map((item) => String(item.text ?? ""))
    .join("\n");
}

function selectorValues(args: Record<string, unknown>): string[] {
  const values: string[] = [];
  if (typeof args.kb === "string" && args.kb.trim() !== "") values.push(args.kb.trim());
  if (Array.isArray(args.kbs)) {
    for (const item of args.kbs) {
      if (typeof item === "string" && item.trim() !== "") values.push(item.trim());
    }
  }
  return values;
}

export async function startKnowloomScopeServer(options: {
  upstream: string | (() => string);
  fetchImpl?: FetchLike;
  port?: number;
}): Promise<KnowLoomScopeServerHandle> {
  const scopes = new Map<string, Set<string>>();
  const scopeTokens = new Map<string, string>();
  const upstreamSource = options.upstream;
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
  let catalog: { at: number; kbs: KnowLoomKb[] } | null = null;

  const upstreamUrl = (): string =>
    (typeof upstreamSource === "function" ? upstreamSource() : upstreamSource).trim();

  async function upstreamPost(payload: Record<string, unknown>): Promise<string> {
    const url = upstreamUrl();
    if (url === "") throw new Error("KnowLoom MCP endpoint is not configured");
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
      },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new Error("KnowLoom MCP response exceeds the size limit");
    }
    if (!response.ok && text.trim() === "") {
      throw new Error(`KnowLoom MCP endpoint answered status ${response.status}`);
    }
    return text;
  }

  async function loadCatalog(force: boolean): Promise<KnowLoomKb[]> {
    if (!force && catalog !== null && Date.now() - catalog.at < CATALOG_TTL_MS) {
      return catalog.kbs;
    }
    const body = await upstreamPost({
      jsonrpc: "2.0",
      id: 0,
      method: "tools/call",
      params: { name: "list_kbs", arguments: {} },
    });
    let kbs: KnowLoomKb[] = [];
    try {
      const result = envelopeResult(JSON.parse(body) as unknown);
      if (result !== null) kbs = parseKbTable(resultText(result));
    } catch {
      kbs = [];
    }
    catalog = { at: Date.now(), kbs };
    return kbs;
  }

  function resolveSelector(kbs: KnowLoomKb[], selector: string): string | null {
    for (const kb of kbs) {
      if (kb.kbId === selector || kb.name === selector || kb.path === selector) {
        return kb.kbId;
      }
    }
    return null;
  }

  async function scopeViolation(
    args: Record<string, unknown>,
    allowed: Set<string>,
  ): Promise<string | null> {
    if (args.all_kbs === true) {
      return "KnowLoom scope violation: all_kbs is not permitted for a bound scope";
    }
    const selectors = selectorValues(args);
    if (selectors.length === 0) return null;
    let kbs = await loadCatalog(false);
    const unresolved: string[] = [];
    for (const selector of selectors) {
      const resolved = resolveSelector(kbs, selector);
      if (resolved === null) unresolved.push(selector);
      else if (!allowed.has(resolved)) {
        return `KnowLoom scope violation: knowledge base "${selector}" is not bound to this run`;
      }
    }
    if (unresolved.length === 0) return null;
    kbs = await loadCatalog(true);
    for (const selector of unresolved) {
      const resolved = resolveSelector(kbs, selector);
      if (resolved !== null && !allowed.has(resolved)) {
        return `KnowLoom scope violation: knowledge base "${selector}" is not bound to this run`;
      }
    }
    return null;
  }

  function filterListKbsBody(body: string, allowed: Set<string>): string {
    let payload: unknown;
    try {
      payload = JSON.parse(body) as unknown;
    } catch {
      return body;
    }
    const result = envelopeResult(payload);
    if (result === null || !Array.isArray(result.content)) return body;
    const content = result.content.map((item) => {
      if (!isRecord(item) || item.type !== "text") return item;
      const markdown = String(item.text ?? "");
      const kept = markdown
        .split("\n")
        .filter((line) => {
          const rows = parseKbTable(line);
          return rows.length === 0 || rows.every((row) => allowed.has(row.kbId));
        })
        .join("\n");
      return { ...item, text: kept };
    });
    return JSON.stringify({ ...((payload as Record<string, unknown>)), result: { ...result, content } });
  }

  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    fetch: async (request: Request): Promise<Response> => {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ error: "method not allowed" }), {
          status: 405,
          headers: { allow: "POST", "content-type": "application/json" },
        });
      }
      const authorization = request.headers.get("authorization") ?? "";
      const token = authorization.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length).trim()
        : "";
      const allowed = scopes.get(token);
      if (allowed === undefined) return jsonBody({ error: "unauthorized" }, 401);
      let parsed: JsonRpcRequest;
      try {
        parsed = (await request.json()) as JsonRpcRequest;
      } catch {
        return rpcError(null, -32700, "body is not valid JSON");
      }
      const id = parsed.id;
      const method = String(parsed.method ?? "");
      if (id === undefined) return new Response(null, { status: 202 });
      const params = isRecord(parsed.params) ? parsed.params : {};
      if (method === "initialize") {
        return jsonBody({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion:
              typeof params.protocolVersion === "string"
                ? params.protocolVersion
                : PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "voxloom-knowloom-scope", version: "1.0.0" },
          },
        });
      }
      if (method === "ping") return jsonBody({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/call") {
        const name = String(params.name ?? "");
        const args = isRecord(params.arguments) ? params.arguments : {};
        try {
          const violation = await scopeViolation(args, allowed);
          if (violation !== null) return toolFailure(id, violation);
          const body = await upstreamPost({ jsonrpc: "2.0", id, method, params });
          const filtered = name === "list_kbs" ? filterListKbsBody(body, allowed) : body;
          return new Response(filtered, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        } catch (error) {
          return toolFailure(
            id,
            `KnowLoom scope proxy failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      try {
        const body = await upstreamPost({ jsonrpc: "2.0", id, method, params });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch (error) {
        return rpcError(
          id,
          -32603,
          `KnowLoom scope proxy failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    issueScope(kbIds): string {
      const normalized = normalizeKnowloomKbIds(kbIds);
      const key = normalized.join(",");
      const existing = scopeTokens.get(key);
      if (existing !== undefined) return existing;
      const token = randomUUID().replaceAll("-", "");
      scopes.set(token, new Set(normalized));
      scopeTokens.set(key, token);
      return token;
    },
    close: async () => {
      await server.stop(true);
    },
  };
}
