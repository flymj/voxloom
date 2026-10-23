import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { KNOWLOOM_REQUEST_TIMEOUT_MS } from "./knowloom-runtime.ts";

import { MCP_RESPONSE_TOO_LARGE, McpClient, McpError, type McpFetch, type McpTool } from "../mcp/client.ts";

// KnowLoom-specific wrapper over the generic MCP client (src/mcp/client.ts): it
// owns argument validation, the kb-table parser and the error vocabulary the
// console and tests pin; transport, handshake, session and parsing live in
// McpClient. KnowLoom serves stateless JSON, so the session header is simply
// not issued; a stateful server's is still echoed by the client.
const KNOWN_QUERY_MODES = new Set(["fast", "answer", "deep", "research"]);
const BRIDGE_CLIENT_INFO = { name: "voxloom", version: "0.1.4" } as const;

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
    redirect?: "error" | "follow" | "manual";
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface KnowLoomStatus {
  endpoint: string;
  reachable: boolean;
  serverName: string;
  serverVersion: string;
  tools: string[];
  detail: string;
}

export interface KnowLoomKb {
  name: string;
  kbId: string;
  state: string;
  queryable: boolean;
  docs: number;
  recipe: string;
  path: string;
}

export interface KnowLoomKbList {
  markdown: string;
  kbs: KnowLoomKb[];
}

export interface KnowLoomQueryInput {
  question: string;
  kb: string;
  mode?: string | undefined;
  topK?: number | undefined;
}

export interface KnowLoomRelease {
  buildId: string;
  releaseDir: string;
  createdAt: string;
}

export interface KnowLoomToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface KnowLoomDiscovery {
  protocolVersion: string;
  serverInfo: { name: string; version: string };
  instructions: string;
  capabilities: Record<string, unknown>;
  tools: KnowLoomToolDescriptor[];
}

/** Callers and tests may inject a minimal `fetch` that answers `{ ok, status, headers.get, text() }`. */
export function adaptFetchLike(fetchLike: FetchLike): McpFetch {
  return async (url, init) => {
    const response = await fetchLike(url, {
      method: String(init.method ?? "POST"),
      headers: init.headers as Record<string, string>,
      body: String(init.body ?? ""),
      ...(init.signal === null || init.signal === undefined ? {} : { signal: init.signal }),
      ...(init.redirect === undefined ? {} : { redirect: init.redirect }),
    });
    const text = await response.text();
    const headers = new Headers();
    for (const name of ["mcp-session-id", "content-type", "www-authenticate"]) {
      const value = response.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    if (!headers.has("content-type")) {
      // A bare fetch double has no content type: recognise a JSON body or SSE frames from the payload.
      const body = text.trimStart();
      if (body.startsWith("{")) headers.set("content-type", "application/json");
      else if (/^\s*data:/mu.test(text)) headers.set("content-type", "text/event-stream");
    }
    const nullBody = response.status === 204 || response.status === 205 || response.status === 304;
    return new Response(nullBody ? null : text, { status: response.status, headers });
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function markdownCell(value: string): string {
  return value.trim().replaceAll(/^`|`$/gu, "").replaceAll("\\|", "|");
}

// Parse knowloom's render_kb_table markdown so the console can offer a
// structured picker; the raw markdown stays available as a fallback.
export function parseKbTable(markdown: string): KnowLoomKb[] {
  const rows: KnowLoomKb[] = [];
  for (const line of markdown.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue;
    const cells = trimmed
      .slice(1, -1)
      .split(/(?<!\\)\|/u)
      .map(markdownCell);
    if (cells.length < 7) continue;
    if (cells[0] === "Name" || /^-+$/u.test(cells[0] ?? "")) continue;
    rows.push({
      name: cells[0] ?? "",
      kbId: cells[1] ?? "",
      state: cells[2] ?? "",
      queryable: (cells[3] ?? "").toLowerCase() === "yes",
      docs: Number.parseInt(cells[4] ?? "0", 10) || 0,
      recipe: cells[5] ?? "",
      path: cells[6] ?? "",
    });
  }
  return rows;
}

/** Legacy error vocabulary of the bridge, derived from the typed client error. */
function bridgeError(error: unknown): Error {
  if (!(error instanceof McpError)) return error instanceof Error ? error : new Error(String(error));
  if (error.status !== undefined) return new Error(`KnowLoom MCP endpoint answered status ${error.status}`);
  switch (error.code) {
    case "unreachable":
      return new Error(`KnowLoom MCP endpoint is unreachable: ${error.details.detail ?? error.message}`);
    case "protocol_error":
      return error.details.method === undefined
        ? new Error(`KnowLoom MCP endpoint is unreachable: ${error.message}`)
        : new Error(`KnowLoom MCP ${error.details.method} failed: ${error.message}`);
    case "tool_error":
      return new Error(error.message);
    case "invalid_response":
      if (error.message === MCP_RESPONSE_TOO_LARGE) return new Error("KnowLoom MCP response exceeds the size limit");
      if (error.message === "MCP tools/call returned an unexpected shape") return new Error("KnowLoom tool returned no content");
      return new Error(`KnowLoom MCP response is invalid: ${error.message}`);
    default:
      return new Error(error.message);
  }
}

function descriptor(tool: McpTool): KnowLoomToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
  };
}

export interface KnowLoomBridgeOptions {
  endpoint: string;
  authorization?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}

export class KnowLoomBridge {
  readonly endpoint: string;
  readonly #authorization: string | null;
  readonly #fetchFn: FetchLike | undefined;
  readonly #timeoutMs: number;
  #client: McpClient | null = null;

  constructor(options: KnowLoomBridgeOptions) {
    const endpoint = options.endpoint.trim();
    if (endpoint === "") throw new Error("KnowLoom MCP endpoint is required");
    this.endpoint = endpoint;
    const authorization = options.authorization?.trim() ?? "";
    this.#authorization = authorization === "" ? null : authorization;
    this.#fetchFn = options.fetchFn;
    this.#timeoutMs = options.timeoutMs ?? KNOWLOOM_REQUEST_TIMEOUT_MS;
  }

  /** Built on first use so an invalid endpoint surfaces as a call failure (status() reports it), as before. */
  #mcp(): McpClient {
    if (this.#client !== null) return this.#client;
    const token = this.#authorization;
    try {
      this.#client = new McpClient({
        url: this.endpoint,
        tokenProvider: token === null ? undefined : { header: async () => `Bearer ${token}` },
        timeoutMs: this.#timeoutMs,
        clientInfo: BRIDGE_CLIENT_INFO,
        ...(this.#fetchFn === undefined ? {} : { fetchImpl: adaptFetchLike(this.#fetchFn) }),
        // Redirects only fail a credentialed request; an anonymous one keeps following them.
        redirect: token === null ? "follow" : "error",
        verbatimToolErrors: true,
        networkDetail: true,
      });
    } catch (error) {
      throw bridgeError(error instanceof McpError ? new McpError("unreachable", error.message, { detail: error.message }) : error);
    }
    return this.#client;
  }

  async listTools(): Promise<KnowLoomToolDescriptor[]> {
    try {
      return (await this.#mcp().listTools()).map(descriptor);
    } catch (error) {
      throw bridgeError(error);
    }
  }

  async discover(): Promise<KnowLoomDiscovery> {
    try {
      const client = this.#mcp();
      const info = await client.initialize();
      const tools = (await client.listTools()).map(descriptor);
      return {
        protocolVersion: info?.protocolVersion ?? "",
        serverInfo: info?.serverInfo ?? { name: "", version: "" },
        capabilities: info?.capabilities ?? {},
        instructions: info?.instructions ?? "",
        tools,
      };
    } catch (error) {
      throw bridgeError(error);
    }
  }

  async status(): Promise<KnowLoomStatus> {
    try {
      const client = this.#mcp();
      const info = await client.initialize();
      const tools = (await client.listTools()).map((tool) => tool.name).sort();
      return {
        endpoint: this.endpoint,
        reachable: true,
        serverName: info?.serverInfo.name ?? "",
        serverVersion: info?.serverInfo.version ?? "",
        tools,
        detail: "",
      };
    } catch (error) {
      return {
        endpoint: this.endpoint,
        reachable: false,
        serverName: "",
        serverVersion: "",
        tools: [],
        detail: bridgeError(error).message,
      };
    }
  }

  async listKbs(): Promise<KnowLoomKbList> {
    const markdown = await this.#tool("list_kbs", {});
    return { markdown, kbs: parseKbTable(markdown) };
  }

  /** Raw `list_kbs` body with JSON requested. Callers parse and fall back to the markdown table. */
  async listKbCatalogText(): Promise<string> {
    return await this.#tool("list_kbs", { response_format: "json" });
  }

  async query(input: KnowLoomQueryInput): Promise<string> {
    const question = input.question.trim();
    if (question === "") throw new Error("KnowLoom query question is required");
    const kb = input.kb.trim();
    if (kb === "") throw new Error("KnowLoom query kb selector is required");
    const args: Record<string, unknown> = { question, kb };
    if (input.mode !== undefined && input.mode !== "") {
      if (!KNOWN_QUERY_MODES.has(input.mode)) {
        throw new Error("KnowLoom query mode must be fast, answer, deep, or research");
      }
      args.mode = input.mode;
    }
    if (input.topK !== undefined) {
      if (!Number.isSafeInteger(input.topK) || input.topK < 1 || input.topK > 50) {
        throw new Error("KnowLoom query topK must be between 1 and 50");
      }
      args.top_k = input.topK;
    }
    return await this.#tool("query", args);
  }

  async search(input: KnowLoomQueryInput): Promise<string> {
    const question = input.question.trim();
    if (question === "") throw new Error("KnowLoom search question is required");
    const kb = input.kb.trim();
    if (kb === "") throw new Error("KnowLoom search kb selector is required");
    const args: Record<string, unknown> = { question, kb };
    if (input.topK !== undefined) {
      if (!Number.isSafeInteger(input.topK) || input.topK < 1 || input.topK > 50) {
        throw new Error("KnowLoom search topK must be between 1 and 50");
      }
      args.top_k = input.topK;
    }
    return await this.#tool("search", args);
  }

  async #tool(name: string, args: Record<string, unknown>): Promise<string> {
    let result;
    try {
      result = await this.#mcp().callTool(name, args);
    } catch (error) {
      throw bridgeError(error);
    }
    const hasText = result.content.some((item) => isRecord(item) && item.type === "text");
    if (!hasText) throw new Error("KnowLoom tool returned no text content");
    return result.text;
  }
}

// A KnowLoom KB workspace keeps immutable releases under builds/<build_id>.
// Listing them locally lets the console import a verified release without
// hand-typing the directory; verifyKnowLoomRelease stays the actual gate.
export function listKnowLoomKbReleases(kbPath: string): KnowLoomRelease[] {
  const buildsDir = join(kbPath, "builds");
  let entries: string[];
  try {
    if (lstatSync(buildsDir).isSymbolicLink()) return [];
    entries = readdirSync(buildsDir);
  } catch {
    return [];
  }
  const releases: KnowLoomRelease[] = [];
  for (const name of entries) {
    const releaseDir = join(buildsDir, name);
    try {
      if (!lstatSync(releaseDir).isDirectory()) continue;
      const manifest = JSON.parse(
        readFileSync(join(releaseDir, "release_manifest.json"), "utf8"),
      ) as { build_id?: unknown; created_at?: unknown };
      releases.push({
        buildId: String(manifest.build_id ?? name),
        releaseDir,
        createdAt: String(manifest.created_at ?? ""),
      });
    } catch {
      continue;
    }
  }
  return releases.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
