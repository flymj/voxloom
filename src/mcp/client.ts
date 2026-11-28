import { fetchDirectLoopback, isLoopbackHttpUrl } from "@aerie/agent-core";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
/**
 * Default Accept-Encoding for outbound MCP HTTP requests. Bun's fetch defaults to
 * `gzip, deflate, br, zstd`, which causes HTTP content-inspection gateways that
 * cannot inspect zstd-compressed responses to reject requests with HTTP 502.
 */
export const MCP_DEFAULT_ACCEPT_ENCODING = "gzip, deflate";
export const MCP_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MCP_DEFAULT_TIMEOUT_MS = 30_000;
/** Message of the `invalid_response` raised when a response exceeds `maxResponseBytes`. */
export const MCP_RESPONSE_TOO_LARGE = "MCP response is too large";
const MAX_TOOL_PAGES = 10;
const MAX_ERROR_TEXT = 300;
const FORBIDDEN_STATIC_HEADERS = new Set(["authorization", "mcp-session-id", "mcp-protocol-version", "content-type", "accept", "host", "content-length"]);

export type McpErrorCode = "unauthorized" | "unreachable" | "invalid_response" | "tool_error" | "protocol_error";

/** Failure of an MCP call. The message never contains a token or a URL with credentials. */
export class McpError extends Error {
  constructor(
    readonly code: McpErrorCode,
    message: string,
    readonly details: {
      status?: number | undefined;
      resourceMetadataUrl?: string | undefined;
      rpcCode?: number | undefined;
      /** JSON-RPC method of the failed request (protocol_error and transport failures of a request). */
      method?: string | undefined;
      /** Scrubbed transport failure text; only set with the `networkDetail` option. */
      detail?: string | undefined;
    } = {},
  ) {
    super(message);
    this.name = "McpError";
  }

  get status(): number | undefined {
    return this.details.status;
  }

  /** RFC 9728 protected-resource metadata URL from `WWW-Authenticate`, when the server sent one. */
  get resourceMetadataUrl(): string | undefined {
    return this.details.resourceMetadataUrl;
  }
}

export interface TokenProvider {
  /** Full `Authorization` header value (for example `Bearer abc`), or null for an unauthenticated request. */
  header(): Promise<string | null>;
  /** Called after a 401/403. Try to refresh once; return true to retry the request with a fresh `header()`. */
  onUnauthorized?(): Promise<boolean>;
}

export type McpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface McpClientOptions {
  url: string;
  tokenProvider?: TokenProvider | undefined;
  /** Non-secret static headers (for example `x-example-mode`). */
  headers?: Readonly<Record<string, string>> | undefined;
  /** Secret headers, read at send time of every request (so a rotation applies to the next call). */
  secretHeaders?: (() => Readonly<Record<string, string>>) | undefined;
  timeoutMs?: number | undefined;
  /** `lazy` (default): `initialize` runs once before the first call. `none`: stateless server, never initialize. */
  handshake?: "lazy" | "none" | undefined;
  fetchImpl?: McpFetch | undefined;
  /** Runs before every request with the exact URL; a thrown error aborts before any credential is attached. */
  beforeRequest?: ((url: string) => Promise<void>) | undefined;
  clientInfo?: { name: string; version: string } | undefined;
  maxResponseBytes?: number | undefined;
  /** `fetch` redirect policy for requests. Default `error` (a redirect never carries a credential elsewhere). */
  redirect?: "error" | "follow" | "manual" | undefined;
  /**
   * Exact-response mode: anything on the wire that is neither a notification nor the response with the request's id
   * (a response with another id, a server request, a JSON batch) is `invalid_response` instead of being skipped.
   */
  strictResponses?: boolean | undefined;
  /** `isError` tool results throw `tool_error` with the full, unmodified text instead of a truncated single-line summary. */
  verbatimToolErrors?: boolean | undefined;
  /** Keep the scrubbed transport failure text (for example `connection refused`) in `McpError.details.detail`. */
  networkDetail?: boolean | undefined;
  /** Optional listener for `notifications/progress` frames delivered over SSE. */
  onProgress?: ((event: McpProgressNotification) => void) | undefined;
  /** Optional listener for `notifications/tasks/status` frames delivered over SSE. */
  onTaskStatus?: ((event: McpTaskStatusNotification) => void) | undefined;
}

export type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface McpTaskInfo {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string | undefined;
  pollInterval?: number | undefined;
  createdAt?: string | undefined;
  lastUpdatedAt?: string | undefined;
  ttl?: number | null | undefined;
}

export interface McpProgressNotification {
  progressToken: string | number;
  progress: number;
  total?: number | undefined;
  message?: string | undefined;
}

export type McpTaskStatusNotification = McpTaskInfo;

export interface McpServerInfo {
  protocolVersion: string;
  serverInfo: { name: string; version: string };
  capabilities: Record<string, unknown>;
  instructions: string;
}

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpToolResult {
  /** Text content parts joined with newlines. */
  text: string;
  content: unknown[];
  structuredContent?: Record<string, unknown>;
  /** Standard MCP Tasks handle returned when a server executes the tool asynchronously. */
  task?: McpTaskInfo;
}

export interface McpTransportClient {
  initialize(signal?: AbortSignal): Promise<McpServerInfo | null>;
  listTools(options?: { signal?: AbortSignal }): Promise<McpTool[]>;
  callTool(name: string, args?: Record<string, unknown>, options?: { signal?: AbortSignal; task?: { ttl?: number } }): Promise<McpToolResult>;
  getTask?(taskId: string, options?: { signal?: AbortSignal }): Promise<McpTaskInfo>;
  getTaskResult?(taskId: string, options?: { signal?: AbortSignal }): Promise<McpToolResult>;
  ping(options?: { signal?: AbortSignal }): Promise<void>;
  redact(text: string): string;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
  return isLoopbackHttpUrl(url) ? fetchDirectLoopback(url, init) : fetch(url, init);
}

/** The `resource_metadata` URL of a `WWW-Authenticate: Bearer ...` challenge. */
export function parseResourceMetadataUrl(header: string | null): string | undefined {
  if (header === null) return undefined;
  const match = /resource_metadata\s*=\s*"([^"]{1,2048})"/iu.exec(header) ?? /resource_metadata\s*=\s*([^\s,"]{1,2048})/iu.exec(header);
  if (match === null) return undefined;
  try {
    const url = new URL(match[1]!);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") return undefined;
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

class BodyTooLarge extends Error {}

async function readBoundedText(response: Response, maximum: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maximum) throw new BodyTooLarge();
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw new BodyTooLarge();
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
  }
}

type RequestId = number | string;

/** Is this value a JSON-RPC response (result or error) with the expected id? */
function isResponseFor(value: unknown, id: RequestId): value is Record<string, unknown> {
  return isRecord(value) && value.jsonrpc === "2.0" && value.id === id && ("result" in value || "error" in value);
}

/** A JSON-RPC notification: a method without an id. */
function isNotification(value: unknown): value is { jsonrpc: "2.0"; method: string; params?: unknown } {
  return isRecord(value) && value.jsonrpc === "2.0" && !("id" in value) && typeof value.method === "string"
    && !("result" in value) && !("error" in value);
}

const VALID_MCP_TASK_STATUSES = new Set<McpTaskStatus>(["working", "input_required", "completed", "failed", "cancelled"]);

export function parseMcpTaskInfo(raw: unknown): McpTaskInfo | null {
  if (!isRecord(raw)) return null;
  const taskId = typeof raw.taskId === "string" && raw.taskId.trim() !== "" ? raw.taskId.trim() : null;
  const status = typeof raw.status === "string" && VALID_MCP_TASK_STATUSES.has(raw.status as McpTaskStatus)
    ? (raw.status as McpTaskStatus)
    : null;
  if (taskId === null || status === null) return null;
  return {
    taskId,
    status,
    ...(typeof raw.statusMessage === "string" ? { statusMessage: raw.statusMessage } : {}),
    ...(typeof raw.pollInterval === "number" && Number.isFinite(raw.pollInterval) && raw.pollInterval > 0 ? { pollInterval: raw.pollInterval } : {}),
    ...(typeof raw.createdAt === "string" ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.lastUpdatedAt === "string" ? { lastUpdatedAt: raw.lastUpdatedAt } : {}),
    ...(typeof raw.ttl === "number" || raw.ttl === null ? { ttl: raw.ttl } : {}),
  };
}

/**
 * Strict SSE read: events are separated by blank lines, `data:` lines are joined; the first JSON-RPC response with
 * the expected id wins. Notifications are optionally forwarded (`notifications/progress`, `notifications/tasks/status`)
 * and server requests are skipped; malformed event data is invalid_response.
 */
async function readSseResponse(
  response: Response,
  id: RequestId,
  maximum: number,
  strict: boolean,
  onNotification?: (method: string, params: unknown) => void,
): Promise<Record<string, unknown>> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maximum) throw new BodyTooLarge();
  if (response.body === null) throw new McpError("invalid_response", "MCP server returned an empty event stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let data: string[] = [];
  let skipLf = false;
  let bytes = 0;
  const dispatch = (): Record<string, unknown> | null => {
    const payload = data.join("\n");
    data = [];
    if (payload === "") return null; // comment / heartbeat
    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      throw new McpError("invalid_response", "MCP server sent a malformed event");
    }
    if (isResponseFor(value, id)) return value;
    if (isNotification(value)) {
      try {
        onNotification?.(value.method, value.params);
      } catch {
        // notification observers must never abort the RPC stream
      }
      return null;
    }
    if (strict) throw new McpError("invalid_response", "MCP server sent an unexpected message");
    return null;
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        // A final event without its terminating blank line still counts.
        if (pending.startsWith("data:")) data.push(pending.slice(5).replace(/^ /u, ""));
        const final = dispatch();
        if (final !== null) return final;
        throw new McpError("invalid_response", "MCP server ended the event stream without a response");
      }
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw new BodyTooLarge();
      let decoded: string;
      try {
        decoded = decoder.decode(chunk.value, { stream: true });
      } catch {
        throw new McpError("invalid_response", "MCP server sent invalid UTF-8");
      }
      if (skipLf && decoded.startsWith("\n")) decoded = decoded.slice(1);
      skipLf = false;
      if (decoded === "") continue;
      skipLf = decoded.endsWith("\r");
      pending += decoded;
      let match: RegExpExecArray | null;
      while ((match = /\r\n|[\r\n]/u.exec(pending)) !== null) {
        const line = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        if (line === "") {
          const found = dispatch();
          if (found !== null) return found;
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /u, ""));
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function truncate(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > MAX_ERROR_TEXT ? `${flat.slice(0, MAX_ERROR_TEXT)}...` : flat;
}

export class McpClient {
  readonly url: string;
  readonly #provider: TokenProvider | undefined;
  readonly #headers: Record<string, string>;
  readonly #secretHeaders: (() => Readonly<Record<string, string>>) | undefined;
  readonly #timeoutMs: number;
  readonly #handshake: "lazy" | "none";
  readonly #fetch: McpFetch;
  readonly #clientInfo: { name: string; version: string };
  readonly #maxBytes: number;
  readonly #redirect: "error" | "follow" | "manual";
  readonly #strict: boolean;
  readonly #verbatimErrors: boolean;
  readonly #networkDetail: boolean;
  readonly #onProgress: ((event: McpProgressNotification) => void) | undefined;
  readonly #onTaskStatus: ((event: McpTaskStatusNotification) => void) | undefined;
  #id = 0;
  #sessionId: string | null = null;
  #info: McpServerInfo | null = null;
  #initializing: Promise<McpServerInfo> | null = null;
  #lastAuthorization: string | null = null;

  constructor(options: McpClientOptions) {
    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch {
      throw new McpError("protocol_error", "MCP server URL is invalid");
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new McpError("protocol_error", "MCP server URL must not contain credentials");
    }
    this.url = parsed.toString();
    this.#provider = options.tokenProvider;
    this.#headers = {};
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (!FORBIDDEN_STATIC_HEADERS.has(name.toLowerCase())) this.#headers[name.toLowerCase()] = value;
    }
    this.#secretHeaders = options.secretHeaders;
    this.#timeoutMs = options.timeoutMs ?? MCP_DEFAULT_TIMEOUT_MS;
    this.#handshake = options.handshake ?? "lazy";
    const baseFetch = options.fetchImpl ?? defaultFetch;
    const before = options.beforeRequest;
    this.#fetch = before === undefined ? baseFetch : async (url, init) => {
      await before(url);
      return baseFetch(url, init);
    };
    this.#clientInfo = options.clientInfo ?? { name: "voxloom", version: "0.1" };
    this.#maxBytes = options.maxResponseBytes ?? MCP_MAX_RESPONSE_BYTES;
    this.#redirect = options.redirect ?? "error";
    this.#strict = options.strictResponses ?? false;
    this.#verbatimErrors = options.verbatimToolErrors ?? false;
    this.#networkDetail = options.networkDetail ?? false;
    this.#onProgress = options.onProgress;
    this.#onTaskStatus = options.onTaskStatus;
  }

  /** Server details after the handshake; null before it (or in `handshake: "none"` mode). */
  get serverInfo(): McpServerInfo | null {
    return this.#info;
  }

  /** True when the server advertised standard MCP Tasks support (`capabilities.tasks`) during initialize. */
  get supportsTasks(): boolean {
    return this.#info !== null && isRecord(this.#info.capabilities.tasks);
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  /** Run (once) the `initialize` handshake. A no-op returning null in `handshake: "none"` mode. */
  async initialize(signal?: AbortSignal): Promise<McpServerInfo | null> {
    if (this.#handshake === "none") return null;
    return await this.#ensureInitialized(signal);
  }

  async listTools(options: { signal?: AbortSignal } = {}): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await this.#request("tools/list", cursor === undefined ? {} : { cursor }, options.signal);
      if (!isRecord(result) || !Array.isArray(result.tools)) {
        throw new McpError("invalid_response", "MCP tools/list returned an unexpected shape");
      }
      for (const item of result.tools) {
        if (!isRecord(item) || typeof item.name !== "string" || item.name.trim() === "") continue;
        tools.push({
          name: item.name,
          ...(typeof item.title === "string" ? { title: item.title } : {}),
          description: typeof item.description === "string" ? item.description : "",
          inputSchema: isRecord(item.inputSchema) ? item.inputSchema : { type: "object", properties: {} },
          ...(isRecord(item.annotations) ? { annotations: item.annotations } : {}),
        });
      }
      cursor = typeof result.nextCursor === "string" && result.nextCursor !== "" ? result.nextCursor : undefined;
      if (cursor === undefined) break;
    }
    return tools;
  }

  /**
   * One raw JSON-RPC request; resolves to the unmodified `result`. `id` pins the request id (default: a counter); the
   * response must carry exactly that id. In `handshake: "none"` mode no `initialize` is sent.
   */
  async request(
    method: string,
    params: Record<string, unknown> = {},
    options: { signal?: AbortSignal; id?: number | string } = {},
  ): Promise<unknown> {
    return await this.#request(method, params, options.signal, options.id);
  }

  /** Call a tool. Supports standard MCP Task handle responses (`result.task`) as well as immediate content responses. */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: { signal?: AbortSignal; task?: { ttl?: number } } = {},
  ): Promise<McpToolResult> {
    const params: Record<string, unknown> = { name, arguments: args };
    if (options.task !== undefined) params.task = options.task;
    const result = await this.#request("tools/call", params, options.signal);
    return this.#parseToolResult(result, "MCP tools/call returned an unexpected shape");
  }

  /** Standard MCP Tasks: poll task status (`tasks/get`). */
  async getTask(taskId: string, options: { signal?: AbortSignal } = {}): Promise<McpTaskInfo> {
    const result = await this.#request("tasks/get", { taskId }, options.signal);
    const parsed = parseMcpTaskInfo(isRecord(result) && isRecord(result.task) ? result.task : result);
    if (parsed === null) throw new McpError("invalid_response", "MCP tasks/get returned an unexpected shape");
    return parsed;
  }

  /** Standard MCP Tasks: fetch completed task payload (`tasks/result`). */
  async getTaskResult(taskId: string, options: { signal?: AbortSignal } = {}): Promise<McpToolResult> {
    const result = await this.#request("tasks/result", { taskId }, options.signal);
    return this.#parseToolResult(result, "MCP tasks/result returned an unexpected shape");
  }

  #parseToolResult(result: unknown, invalidMsg: string): McpToolResult {
    if (!isRecord(result)) throw new McpError("invalid_response", invalidMsg);
    const task = parseMcpTaskInfo(result.task);
    if (task !== null && !Array.isArray(result.content)) {
      const jsonText = JSON.stringify(result);
      return {
        text: jsonText,
        content: [{ type: "text", text: jsonText }],
        structuredContent: result,
        task,
      };
    }
    if (!Array.isArray(result.content)) {
      throw new McpError("invalid_response", invalidMsg);
    }
    const text = result.content
      .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "text" && typeof item.text === "string")
      .map((item) => item.text as string)
      .join("\n");
    if (result.isError === true) {
      const scrubbed = this.#scrub(text);
      throw new McpError("tool_error", (this.#verbatimErrors ? scrubbed : truncate(scrubbed)) || "MCP tool reported an error");
    }
    return {
      text,
      content: result.content,
      ...(isRecord(result.structuredContent) ? { structuredContent: result.structuredContent } : {}),
      ...(task !== null ? { task } : {}),
    };
  }

  #handleNotification(method: string, params: unknown): void {
    if (!isRecord(params)) return;
    if (method === "notifications/progress" && this.#onProgress !== undefined) {
      const progressToken = params.progressToken;
      const progress = params.progress;
      if ((typeof progressToken === "string" || typeof progressToken === "number") && typeof progress === "number" && Number.isFinite(progress)) {
        this.#onProgress({
          progressToken,
          progress,
          ...(typeof params.total === "number" && Number.isFinite(params.total) ? { total: params.total } : {}),
          ...(typeof params.message === "string" ? { message: this.#scrub(params.message) } : {}),
        });
      }
      return;
    }
    if (method === "notifications/tasks/status" && this.#onTaskStatus !== undefined) {
      const parsed = parseMcpTaskInfo(params);
      if (parsed !== null) {
        this.#onTaskStatus({
          ...parsed,
          ...(parsed.statusMessage !== undefined ? { statusMessage: this.#scrub(parsed.statusMessage) } : {}),
        });
      }
    }
  }

  async ping(options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#request("ping", {}, options.signal);
  }

  /** Best-effort session termination. */
  async close(): Promise<void> {
    const session = this.#sessionId;
    this.#sessionId = null;
    this.#info = null;
    if (session === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.#timeoutMs, 5_000));
    try {
      const response = await this.#fetch(this.url, {
        method: "DELETE",
        headers: {
          "accept-encoding": MCP_DEFAULT_ACCEPT_ENCODING,
          ...this.#staticHeaders(),
          "mcp-session-id": session,
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        },
        signal: controller.signal,
        redirect: "error",
      });
      void response.body?.cancel().catch(() => {});
    } catch {
      // best effort
    } finally {
      clearTimeout(timer);
    }
  }

  async #ensureInitialized(signal?: AbortSignal): Promise<McpServerInfo> {
    if (this.#info !== null) return this.#info;
    if (this.#initializing === null) {
      const attempt = this.#initialize(signal).finally(() => {
        this.#initializing = null;
      });
      this.#initializing = attempt;
    }
    return await this.#initializing;
  }

  async #initialize(signal?: AbortSignal): Promise<McpServerInfo> {
    const result = await this.#send("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: this.#clientInfo,
    }, signal);
    if (!isRecord(result)) throw new McpError("invalid_response", "MCP initialize returned an unexpected shape");
    const serverInfo = isRecord(result.serverInfo) ? result.serverInfo : {};
    const info: McpServerInfo = {
      protocolVersion: typeof result.protocolVersion === "string" ? result.protocolVersion : "",
      serverInfo: {
        name: typeof serverInfo.name === "string" ? serverInfo.name : "",
        version: typeof serverInfo.version === "string" ? serverInfo.version : "",
      },
      capabilities: isRecord(result.capabilities) ? result.capabilities : {},
      instructions: typeof result.instructions === "string" ? result.instructions : "",
    };
    this.#info = info;
    try {
      await this.#post({ jsonrpc: "2.0", method: "notifications/initialized" }, signal, false);
    } catch (error) {
      if (error instanceof McpError && error.code === "unauthorized") throw error;
      // best effort: a server that rejects the notification may still serve requests
    }
    return info;
  }

  async #request(method: string, params: Record<string, unknown>, signal?: AbortSignal, id?: RequestId): Promise<unknown> {
    if (this.#handshake === "lazy") await this.#ensureInitialized(signal);
    try {
      return await this.#send(method, params, signal, id);
    } catch (error) {
      // An expired session is a 404 once a session id was issued: re-initialize and retry exactly once.
      if (error instanceof McpError && error.status === 404 && this.#sessionId !== null && this.#handshake === "lazy") {
        this.#sessionId = null;
        this.#info = null;
        await this.#ensureInitialized(signal);
        return await this.#send(method, params, signal, id);
      }
      throw error;
    }
  }

  async #send(method: string, params: Record<string, unknown>, signal?: AbortSignal, pinnedId?: RequestId): Promise<unknown> {
    this.#id += 1;
    const id = pinnedId ?? this.#id;
    let envelope: Record<string, unknown> | null;
    try {
      envelope = await this.#post({ jsonrpc: "2.0", id, method, params }, signal, true);
    } catch (error) {
      if (error instanceof McpError && error.details.method === undefined) {
        throw new McpError(error.code, error.message, { ...error.details, method });
      }
      throw error;
    }
    if (envelope === null) throw new McpError("invalid_response", "MCP server returned no response");
    if ("error" in envelope && envelope.error !== undefined) {
      const rpc = isRecord(envelope.error) ? envelope.error : {};
      const message = typeof rpc.message === "string" ? rpc.message : "request failed";
      const rpcCode = typeof rpc.code === "number" ? rpc.code : undefined;
      throw new McpError("protocol_error", truncate(this.#scrub(message)), { rpcCode, method });
    }
    if (!("result" in envelope)) throw new McpError("invalid_response", "MCP response has neither result nor error");
    return envelope.result;
  }

  /** `text` with the most recently sent credential (header and bare token) removed. */
  redact(text: string): string {
    return this.#scrub(text);
  }

  #scrub(text: string): string {
    const header = this.#lastAuthorization;
    if (header === null) return text;
    const token = header.replace(/^\S+\s+/u, "");
    let out = text.split(header).join("[REDACTED]");
    if (token.length >= 4) out = out.split(token).join("[REDACTED]");
    return out;
  }

  /** One HTTP exchange, retrying once after `onUnauthorized` reports a refreshed credential. */
  async #post(
    payload: Record<string, unknown>,
    signal: AbortSignal | undefined,
    expectResponse: boolean,
  ): Promise<Record<string, unknown> | null> {
    let refreshed = false;
    while (true) {
      try {
        return await this.#postOnce(payload, signal, expectResponse);
      } catch (error) {
        if (
          !refreshed
          && error instanceof McpError
          && error.code === "unauthorized"
          && this.#provider?.onUnauthorized !== undefined
        ) {
          refreshed = true;
          let retry = false;
          try {
            retry = await this.#provider.onUnauthorized();
          } catch {
            retry = false;
          }
          if (retry) continue;
        }
        throw error;
      }
    }
  }

  /** Plain static headers plus the secret headers as the store holds them right now. */
  #staticHeaders(): Record<string, string> {
    const merged = { ...this.#headers };
    if (this.#secretHeaders !== undefined) {
      let secrets: Readonly<Record<string, string>> = {};
      try { secrets = this.#secretHeaders(); } catch { /* the call proceeds without them and the server rejects it */ }
      for (const [name, value] of Object.entries(secrets)) {
        if (!FORBIDDEN_STATIC_HEADERS.has(name.toLowerCase())) merged[name.toLowerCase()] = value;
      }
    }
    return merged;
  }

  async #postOnce(
    payload: Record<string, unknown>,
    signal: AbortSignal | undefined,
    expectResponse: boolean,
  ): Promise<Record<string, unknown> | null> {
    const headers: Record<string, string> = {
      "accept-encoding": MCP_DEFAULT_ACCEPT_ENCODING,
      ...this.#staticHeaders(),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    let authorization: string | null = null;
    if (this.#provider !== undefined) {
      try {
        authorization = await this.#provider.header();
      } catch {
        throw new McpError("unauthorized", "MCP credential is unavailable");
      }
    }
    this.#lastAuthorization = authorization;
    if (authorization !== null) headers.authorization = authorization;
    if (this.#sessionId !== null) headers["mcp-session-id"] = this.#sessionId;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const onAbort = () => controller.abort();
    if (signal?.aborted === true) controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let response: Response | undefined;
    try {
      try {
        response = await this.#fetch(this.url, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
          redirect: this.#redirect,
        });
      } catch (cause) {
        const message = timedOut ? "MCP request timed out" : signal?.aborted === true ? "MCP request aborted" : "MCP server is unreachable";
        const detail = this.#networkDetail
          ? this.#scrub(cause instanceof Error ? cause.message : String(cause))
          : undefined;
        throw new McpError("unreachable", message, detail === undefined ? {} : { detail });
      }
      const status = response.status;
      if (status === 401 || status === 403) {
        void response.body?.cancel().catch(() => {});
        throw new McpError("unauthorized", `MCP server rejected the credential (HTTP ${status})`, {
          status,
          resourceMetadataUrl: parseResourceMetadataUrl(response.headers.get("www-authenticate")),
        });
      }
      if (status >= 500) {
        void response.body?.cancel().catch(() => {});
        throw new McpError("unreachable", `MCP server error (HTTP ${status})`, { status });
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new McpError("invalid_response", `MCP server refused the request (HTTP ${status})`, { status });
      }
      const session = response.headers.get("mcp-session-id");
      if (session !== null && session !== "" && /^[\x21-\x7e]{1,512}$/u.test(session)) this.#sessionId = session;
      if (!expectResponse) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      const id = payload.id as RequestId;
      try {
        if (type === "text/event-stream") {
          return await readSseResponse(response, id, this.#maxBytes, this.#strict, (method, params) => this.#handleNotification(method, params));
        }
        if (type !== "application/json") {
          void response.body?.cancel().catch(() => {});
          throw new McpError("invalid_response", "MCP server returned an unsupported content type");
        }
        const text = await readBoundedText(response, this.#maxBytes);
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch {
          throw new McpError("invalid_response", "MCP server returned malformed JSON");
        }
        if (this.#strict && !isResponseFor(value, id)) {
          throw new McpError("invalid_response", "MCP server returned no matching response");
        }
        const candidates = Array.isArray(value) ? value : [value];
        const found = candidates.find((item) => isResponseFor(item, id));
        if (found === undefined) throw new McpError("invalid_response", "MCP server returned no matching response");
        return found as Record<string, unknown>;
      } catch (error) {
        if (error instanceof McpError) throw error;
        if (error instanceof BodyTooLarge) throw new McpError("invalid_response", MCP_RESPONSE_TOO_LARGE);
        throw new McpError(timedOut || signal?.aborted === true ? "unreachable" : "invalid_response", timedOut ? "MCP request timed out" : "MCP response could not be read");
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
