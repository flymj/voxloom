import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fetchDirectLoopback, isLoopbackHttpUrl } from "@aerie/agent-core";

// Streamable-HTTP MCP client for a locally running `knowloom mcp serve`
// daemon. KnowLoom serves stateless JSON responses, so each JSON-RPC call is
// one POST; the session header is still echoed for stateful servers.
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const KNOWN_QUERY_MODES = new Set(["fast", "answer", "deep", "research"]);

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

type KnowLoomInitialization = Omit<KnowLoomDiscovery, "tools"> & { serverName: string; serverVersion: string };

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// json_response=True answers plain JSON; a stateful server may answer SSE.
function parseRpcBody(body: string): JsonRpcEnvelope {
  const text = body.trim();
  if (text.startsWith("{")) return JSON.parse(text) as JsonRpcEnvelope;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("data:")) {
      return JSON.parse(trimmed.slice("data:".length).trim()) as JsonRpcEnvelope;
    }
  }
  throw new Error("KnowLoom MCP returned an unrecognized response body");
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

function textContent(result: unknown): string {
  if (!isRecord(result)) throw new Error("KnowLoom tool returned an invalid result");
  const content = result.content;
  if (!Array.isArray(content)) {
    throw new Error("KnowLoom tool returned no content");
  }
  const parts = content
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .filter((item) => item.type === "text")
    .map((item) => String(item.text ?? ""));
  if (parts.length === 0) throw new Error("KnowLoom tool returned no text content");
  return parts.join("\n");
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
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  #requestId = 0;
  #sessionId: string | null = null;
  #initialized: KnowLoomInitialization | null = null;

  constructor(options: KnowLoomBridgeOptions) {
    const endpoint = options.endpoint.trim();
    if (endpoint === "") throw new Error("KnowLoom MCP endpoint is required");
    this.endpoint = endpoint;
    const authorization = options.authorization?.trim() ?? "";
    this.#authorization = authorization === "" ? null : authorization;
    this.#fetch = options.fetchFn ?? ((url, init) =>
      isLoopbackHttpUrl(url) ? fetchDirectLoopback(url, init) : fetch(url, init));
    this.#timeoutMs = options.timeoutMs ?? 60_000;
  }

  async listTools(): Promise<KnowLoomToolDescriptor[]> {
    await this.#ensureInitialized();
    const listed = await this.#rpc("tools/list", {});
    const raw = isRecord(listed) && Array.isArray(listed.tools) ? listed.tools : [];
    return raw.flatMap((item) => {
      if (!isRecord(item)) return [];
      const name = String(item.name ?? "").trim();
      if (name === "") return [];
      const schema = isRecord(item.inputSchema)
        ? item.inputSchema
        : isRecord(item.input_schema)
          ? item.input_schema
          : { type: "object", properties: {} };
      return [{
        name,
        description: String(item.description ?? ""),
        inputSchema: schema,
        ...(isRecord(item.annotations) ? { annotations: item.annotations } : {}),
      }];
    });
  }

  async discover(): Promise<KnowLoomDiscovery> {
    const initialized = await this.#ensureInitialized();
    return {
      protocolVersion: initialized.protocolVersion,
      serverInfo: initialized.serverInfo,
      capabilities: initialized.capabilities,
      instructions: initialized.instructions,
      tools: await this.listTools(),
    };
  }

  async status(): Promise<KnowLoomStatus> {
    try {
      const initialized = await this.#ensureInitialized();
      const tools = (await this.listTools()).map((tool) => tool.name).sort();
      return {
        endpoint: this.endpoint,
        reachable: true,
        serverName: initialized.serverName,
        serverVersion: initialized.serverVersion,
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
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async listKbs(): Promise<KnowLoomKbList> {
    const markdown = await this.#tool("list_kbs", {});
    return { markdown, kbs: parseKbTable(markdown) };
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
    await this.#ensureInitialized();
    const result = await this.#rpc("tools/call", { name, arguments: args });
    if (isRecord(result) && result.isError === true) {
      throw new Error(textContent(result));
    }
    return textContent(result);
  }

  async #ensureInitialized(): Promise<KnowLoomInitialization> {
    if (this.#initialized !== null) return this.#initialized;
    const result = await this.#rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "voxloom", version: "0.1.4" },
    });
    const serverInfo = isRecord(result) && isRecord(result.serverInfo)
      ? result.serverInfo
      : {};
    await this.#notify("notifications/initialized");
    this.#initialized = {
      serverName: String(serverInfo.name ?? ""),
      serverVersion: String(serverInfo.version ?? ""),
      protocolVersion: isRecord(result) ? String(result.protocolVersion ?? "") : "",
      serverInfo: { name: String(serverInfo.name ?? ""), version: String(serverInfo.version ?? "") },
      instructions: isRecord(result) ? String(result.instructions ?? "") : "",
      capabilities: isRecord(result) && isRecord(result.capabilities) ? result.capabilities : {},
    };
    return this.#initialized;
  }

  async #notify(method: string): Promise<void> {
    try {
      await this.#post({ jsonrpc: "2.0", method });
    } catch {
      // A stateless server may reject bare notifications; initialization has
      // already succeeded, so tool calls proceed either way.
    }
  }

  async #rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.#requestId += 1;
    const body = await this.#post({
      jsonrpc: "2.0",
      id: this.#requestId,
      method,
      params,
    });
    const envelope = parseRpcBody(body);
    if (envelope.error !== undefined) {
      throw new Error(
        `KnowLoom MCP ${method} failed: ${envelope.error.message ?? "unknown error"}`,
      );
    }
    return envelope.result;
  }

  async #post(payload: Record<string, unknown>): Promise<string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (this.#authorization !== null) headers.authorization = `Bearer ${this.#authorization}`;
    if (this.#sessionId !== null) headers["mcp-session-id"] = this.#sessionId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Awaited<ReturnType<FetchLike>>;
    let text: string;
    try {
      response = await this.#fetch(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
        ...(this.#authorization === null ? {} : { redirect: "error" as const }),
      });
      text = await response.text();
      if (this.#authorization !== null) text = text.replaceAll(this.#authorization, "[redacted]");
    } catch (error) {
      let detail = error instanceof Error ? error.message : String(error);
      if (this.#authorization !== null) detail = detail.replaceAll(this.#authorization, "[redacted]");
      throw new Error(
        `KnowLoom MCP endpoint is unreachable: ${detail}`,
      );
    } finally {
      clearTimeout(timer);
    }
    const session = response.headers.get("mcp-session-id");
    if (session !== null && session !== "") this.#sessionId = session;
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new Error("KnowLoom MCP response exceeds the size limit");
    }
    if (!response.ok && text.trim() === "") {
      throw new Error(`KnowLoom MCP endpoint answered status ${response.status}`);
    }
    if (payload.id === undefined) return text;
    if (text.trim() === "") {
      throw new Error(`KnowLoom MCP endpoint answered status ${response.status} without a body`);
    }
    return text;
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
