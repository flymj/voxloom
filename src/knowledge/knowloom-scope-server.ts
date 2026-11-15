import { randomUUID } from "node:crypto";
import { fetchDirectLoopback, isLoopbackHttpUrl } from "@aerie/agent-core";
import { KNOWLOOM_REQUEST_TIMEOUT_MS } from "./knowloom-runtime.ts";
import { ScopeGrantStore, isBareKbId, isScopeKbId, parseKbRef, type IssuedScope, type ScopeGrant } from "./scope-grants.ts";
import { BodyLimitError, isObject, postScopeRpc, readBoundedText, requestFence, type JsonObject, type ScopeFetch } from "./scope-mcp-transport.ts";

// Tenant knowledge traffic must never traverse an inherited HTTP(S) proxy: the
// upstream bearer is account-private. Loopback goes direct, exactly like the
// existing KnowLoom bridge; a configured non-loopback endpoint keeps default
// resolution rather than silently bypassing an operator's egress policy.
const directUpstreamFetch: ScopeFetch = (url, init) =>
  isLoopbackHttpUrl(url) ? fetchDirectLoopback(url, init) : fetch(url, init);

export type { ScopeGrant, IssuedScope } from "./scope-grants.ts";
export interface KnowLoomScopeServerHandle {
  url: string;
  issueScope(grant: ScopeGrant, serverId?: string): IssuedScope;
  close(): Promise<void>;
}
export interface KnowLoomScopeConnection {
  url: string;
  token: string | null;
  /** Host-supplied file/generation identity, not a hash of credentials. Never forwarded. */
  version?: string;
}
/** One non-self upstream. `kbIds` is the proxy-side allowlist (provisioned sources); null means unrestricted. */
export interface KnowLoomScopeSource {
  kind: "provisioned" | "user" | "shared";
  label: string;
  url: string;
  token: string;
  kbIds: readonly string[] | null;
  /** Per-source file/generation identity, never forwarded. */
  version?: string;
  /** K2: a share lent to one group installation. A grant for any other installation (or none) never sees this source. */
  audienceInstallationId?: string;
}
export interface KnowLoomScopeSources {
  self: KnowLoomScopeConnection | null;
  /** Keyed `p:<knowledgeId>` / `u:<sourceId>` / `s:<shareId>`. */
  sources: ReadonlyMap<string, KnowLoomScopeSource>;
  version: string;
}
export interface KnowLoomScopeServerOptions {
  /** A distinct, trusted storage root for this account, not the global VoxLoom root. */
  root: string;
  /** Lazy upstream sources: the account's own KnowLoom plus provisioned and user-added ones. */
  sources?: () => KnowLoomScopeSources;
  /** Compatibility: a single self upstream. Exactly one of `sources` / `connection` is required. */
  connection?: () => KnowLoomScopeConnection;
  /** Synchronous authority read: null for stale agent/revision/installation/account. */
  resolveScope: (grant: ScopeGrant) => readonly string[] | null;
  /** Current Agent + installation revisions; independent of the grant's pinned revision. */
  scopeVersion?: (grant: ScopeGrant) => string | null;
  /** Host privacy boundary; awaited before reading any protected upstream catalog or content. */
  /** `kbIds` are the grant refs this request is for (the named KBs of a read; the whole allowed set for catalog and protocol methods). */
  beforeAccess?: (access: { kbIds: readonly string[] }) => void | Promise<void>;
  fetchImpl?: ScopeFetch;
  port?: number;
  /** Bounded wait for a restarting predecessor to release the persisted port. */
  portRetryAttempts?: number;
  portRetryDelayMs?: number;
  /** Entire request deadline, including incoming and upstream bodies. */
  timeoutMs?: number;
}

const PROTOCOL_VERSION = "2025-06-18";
// ~3s covers the worker manager's own shutdown budget (2s) plus socket release.
const PORT_RETRY_ATTEMPTS = 20;
const PORT_RETRY_DELAY_MS = 150;
const MAX_REQUEST_BYTES = 128 * 1024;
const SUPPORTED_METHODS = new Set(["initialize", "ping", "notifications/initialized", "tools/list", "tools/call"]);
interface Property {
  type: "string" | "integer" | "boolean" | "array";
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  items?: Property;
}
const text: Property = { type: "string", minLength: 1, maxLength: 32768 };
// A bare KB id (self) or `p:<knowledgeId>/<kbId>` / `u:<sourceId>/<kbId>` / `s:<shareId>/<kbId>`.
const kb: Property = { type: "string", minLength: 1, maxLength: 512, pattern: "^(?:[pus]:[a-z0-9][a-z0-9-]{0,63}/)?[A-Za-z0-9][A-Za-z0-9_-]*$" };
const format: Property = { type: "string", enum: ["markdown", "json"] };
const selectors = {
  kb,
  kbs: { type: "array", minItems: 1, maxItems: 1000, uniqueItems: true, items: kb } as Property,
  all_kbs: { type: "boolean", enum: [false] } as Property,
};
const retrieval = { question: text, ...selectors, top_k: { type: "integer", minimum: 1, maximum: 50 } as Property };
const definitions: Array<{ name: string; description: string; properties: Record<string, Property>; required: string[]; explicitSelector?: boolean }> = [
  { name: "list_kbs", description: "List only knowledge bases currently authorized for this scope.", properties: { response_format: format }, required: [] },
  { name: "search", description: "Locate documents or specific evidence in an explicit canonical KB ID or subset of IDs. For a direct question with known KB scope, use query even if document names are not yet known. Use search when the user wants document discovery or a specific reference needs checking; it is not a prerequisite for query.", properties: retrieval, required: ["question"], explicitSelector: true },
  { name: "query", description: "Answer from an explicit canonical KB ID or subset of IDs in this scope. Use when the KB scope is already clear and a direct synthesized answer is wanted. For multiple KB IDs, use deep or research; answer and fast are supported only for a single KB. With one KB, choose answer or deep for conceptual and cross-concept questions (lexical fast retrieval misses combined concepts), fast only to locate a known document, research for multi-step comparison; Document names are not required: query retrieves and synthesizes within the selected KB scope. For a direct usage question, call query without first enumerating or repeatedly searching documents; use search/get_document only to check a concrete reference or new lead.", properties: {
    ...retrieval, mode: { type: "string", enum: ["fast", "answer", "deep", "research"] }, include_evidence: { type: "boolean" },
    answer_language: { type: "string", enum: ["auto", "zh-CN"] }, response_format: format,
  }, required: ["question"], explicitSelector: true },
  { name: "get_document", description: "Read a document or section in one explicitly authorized canonical KB ID.", properties: {
    kb, doc_id: text, section_id: text, max_chars: { type: "integer", minimum: 1000, maximum: 200000 }, snapshot_id: text,
  }, required: ["kb", "doc_id"] },
  { name: "list_documents", description: "List documents in one explicitly authorized canonical KB ID.", properties: {
    kb, limit: { type: "integer", minimum: 1, maximum: 1000 },
  }, required: ["kb"] },
];
const tools = definitions.map((definition) => ({
  name: definition.name, description: definition.description,
  inputSchema: {
    type: "object", properties: definition.properties, required: definition.required, additionalProperties: false,
    ...(definition.explicitSelector ? { oneOf: [{ required: ["kb"], not: { required: ["kbs"] } }, { required: ["kbs"], not: { required: ["kb"] } }] } : {}),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

function validProperty(value: unknown, property: Property): boolean {
  if (property.enum && !property.enum.includes(value)) return false;
  switch (property.type) {
    case "string":
      return typeof value === "string" && value.trim().length > 0
        && (property.minLength === undefined || value.length >= property.minLength)
        && (property.maxLength === undefined || value.length <= property.maxLength)
        && (property.pattern === undefined || new RegExp(property.pattern).test(value));
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value)
        && (property.minimum === undefined || value >= property.minimum)
        && (property.maximum === undefined || value <= property.maximum);
    case "boolean": return typeof value === "boolean";
    case "array":
      return Array.isArray(value) && value.length >= (property.minItems ?? 0)
        && value.length <= (property.maxItems ?? 1000) && (!property.uniqueItems || new Set(value).size === value.length)
        && value.every((item) => property.items && validProperty(item, property.items));
  }
}

function validateTool(params: JsonObject): { name: string; args: JsonObject; ids: string[] } {
  if (Object.keys(params).some((key) => key !== "name" && key !== "arguments" && key !== "_meta")
    || (Object.hasOwn(params, "_meta") && !isObject(params._meta))) throw new Error("invalid tool parameters");
  const definition = definitions.find((d) => d.name === params.name);
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!definition || !isObject(args)) throw new Error("unsupported tool");
  for (const required of definition.required) if (!(required in args)) throw new Error("missing argument");
  for (const [key, value] of Object.entries(args)) {
    const property = Object.hasOwn(definition.properties, key) ? definition.properties[key] : undefined;
    if (!property || !validProperty(value, property)) throw new Error("invalid argument");
  }
  if (definition.explicitSelector && (("kb" in args) === ("kbs" in args))) throw new Error("explicit selector required");
  if (!(Array.isArray(args.kbs) ? args.kbs : "kb" in args ? [args.kb] : []).every(isScopeKbId)) throw new Error("invalid argument");
  if (definition.name === "get_document" && "section_id" in args && Number(args.max_chars ?? 1000) > 100000) throw new Error("invalid section bound");
  const ids = typeof args.kb === "string" ? [args.kb] : Array.isArray(args.kbs) ? args.kbs as string[] : [];
  return { name: definition.name, args: { ...args }, ids };
}

function textContent(result: JsonObject): Array<{ type: "text"; text: string }> {
  if (result.isError !== undefined && result.isError !== false) throw new Error("upstream tool failed");
  if (!Array.isArray(result.content) || result.content.length === 0) throw new Error("invalid tool content");
  return result.content.map((item: unknown) => {
    if (!isObject(item) || item.type !== "text" || typeof item.text !== "string") throw new Error("unsupported content");
    // KnowLoom's _safe wrapper returns ordinary text (not MCP isError) for failures.
    if (/^\s*#\s+(?:Error:|KB not queryable)/i.test(item.text)) throw new Error("upstream tool failed");
    // Multi-KB diagnostics include raw child/provider error strings. Deny partial
    // diagnostic-bearing responses rather than trying to redact secrets from prose.
    if (/^\s*# Multi-KB (?:query|search) result/.test(item.text)
      && (/^## Warnings\s*$/m.test(item.text) || /\|\s*`(?:failed|error|partial|cancelled)`\s*\|/.test(item.text))) throw new Error("upstream tool failed");
    if (item.text.trimStart().startsWith("{")) {
      let value: unknown;
      try { value = JSON.parse(item.text); } catch { /* successful Markdown may start with a brace */ }
      if (isObject(value)) {
        if (value.status === "failed" || "error" in value) throw new Error("upstream tool failed");
        if (value.schema === "knowloom.query-tool.v1" && (value.status !== "completed"
          || (value.warnings !== undefined && (!Array.isArray(value.warnings) || value.warnings.length > 0))
          || (value.child_runs !== undefined && (!Array.isArray(value.child_runs) || value.child_runs.some((child) =>
            !isObject(child) || child.status !== "completed" || (child.error !== null && child.error !== undefined && child.error !== "")))))) throw new Error("upstream tool failed");
      }
    }
    return { type: "text", text: item.text };
  });
}

interface CatalogRecord {
  kb_id: string; name: string; document_count: number; state: string; queryable: boolean;
  reason_codes: string[]; active_job_id: string | null;
  /** Optional prose already published by KnowLoom. Absent when the catalog has none. */
  summary?: string;
  /** Present only on merged multi-source listings. */
  source?: string;
}

function catalogSummary(row: Record<string, unknown>): string | undefined {
  for (const key of ["summary", "description", "brief"] as const) {
    const value = row[key];
    if (typeof value !== "string") continue;
    const text = value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 500);
    if (text === "" || /^(?:\/|~\/)/u.test(text) || text.includes("..") || /\bbearer\s+/iu.test(text)) continue;
    return text;
  }
  return undefined;
}
function parseCatalog(result: JsonObject): CatalogRecord[] {
  const content = textContent(result);
  if (content.length !== 1) throw new Error("structured catalog required");
  const value: unknown = JSON.parse(content[0]!.text);
  if (!isObject(value) || value.schema !== "knowloom.kb-list.v1" || value.status !== "completed" || !Array.isArray(value.knowledge_bases)) {
    throw new Error("structured catalog required");
  }
  const seen = new Set<string>();
  return value.knowledge_bases.map((row: unknown) => {
    if (!isObject(row) || !isBareKbId(row.kb_id) || seen.has(row.kb_id)
      || typeof row.name !== "string" || !Number.isSafeInteger(row.document_count) || Number(row.document_count) < 0
      || typeof row.state !== "string" || typeof row.queryable !== "boolean"
      || !Array.isArray(row.reason_codes) || !row.reason_codes.every((code) => typeof code === "string")
      || !(row.active_job_id === null || typeof row.active_job_id === "string")) throw new Error("invalid catalog record");
    seen.add(row.kb_id);
    // Reconstruct the whole payload. No upstream paths, instructions, _meta,
    // structuredContent, annotations or extra catalog fields survive this boundary.
    // A prose summary/description/brief is the one optional field that is kept.
    const summary = catalogSummary(row);
    return { kb_id: row.kb_id, name: row.name, document_count: row.document_count as number,
      state: row.state, queryable: row.queryable, reason_codes: [...row.reason_codes] as string[], active_job_id: row.active_job_id,
      ...(summary === undefined ? {} : { summary }) };
  });
}
function catalogText(rows: CatalogRecord[], responseFormat: unknown): string {
  if (responseFormat === "json") return JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: rows });
  const cell = (value: string) => value.replaceAll("|", "\\|").replace(/[\r\n]/g, " ");
  if (rows.some((row) => row.source !== undefined)) {
    return ["| KB ID | Source | Name | Documents | State | Queryable |", "| --- | --- | --- | --- | --- | --- |",
      ...rows.map((row) => `| ${cell(row.kb_id)} | ${cell(row.source ?? "")} | ${cell(row.name)} | ${row.document_count} | ${cell(row.state)} | ${row.queryable} |`)].join("\n");
  }
  return ["| KB ID | Name | Documents | State | Queryable |", "| --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${cell(row.kb_id)} | ${cell(row.name)} | ${row.document_count} | ${cell(row.state)} | ${row.queryable} |`)].join("\n");
}
class InvalidParamsError extends Error {}
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
function rpcError(id: unknown, code: number, message: string): Response {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

export async function startKnowloomScopeServer(options: KnowLoomScopeServerOptions): Promise<KnowLoomScopeServerHandle> {
  const timeoutMs = options.timeoutMs ?? KNOWLOOM_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error("invalid scope request timeout");
  if (options.port !== undefined && (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65535)) throw new Error("invalid listener port");
  if ((options.sources === undefined) === (options.connection === undefined)) throw new Error("exactly one of sources or connection is required");
  const store = ScopeGrantStore.open(options.root);
  let closed = false;
  const active = new Set<AbortController>();
  // These epochs invalidate in-flight requests, not durable tokens or later requests.
  const grantEpochs = new Map<string, number>();
  // Per-source epochs: a request is fenced only by the sources it actually touches.
  interface Upstream { url: string; token: string | null; version: string | undefined; kbIds: readonly string[] | null; label: string; audience?: string }
  let globalEpoch = 0;
  const sourceEpochs = new Map<string, number>();
  const observed = new Map<string, Upstream>();
  const sameUpstream = (a: Upstream, b: Upstream) => a.url === b.url && a.token === b.token && a.version === b.version
    && a.label === b.label && a.audience === b.audience && (a.kbIds === null ? b.kbIds === null : b.kbIds !== null && a.kbIds.join("\n") === b.kbIds.join("\n"));
  const readSources = (): Map<string, Upstream> => {
    const result = new Map<string, Upstream>();
    if (options.sources) {
      const resolved = options.sources();
      if (resolved.self !== null) {
        result.set("self", { url: resolved.self.url, token: resolved.self.token, version: resolved.self.version ?? resolved.version, kbIds: null, label: "self" });
      }
      for (const [key, source] of resolved.sources) {
        if (!parseKbRef(`${key}/x`) || key === "self") throw new Error("invalid source key");
        result.set(key, { url: source.url, token: source.token, version: source.version ?? resolved.version,
          kbIds: source.kbIds === null ? null : [...source.kbIds], label: source.label,
          ...(source.audienceInstallationId === undefined ? {} : { audience: source.audienceInstallationId }) });
      }
    } else {
      const source = options.connection!();
      result.set("self", { url: source.url, token: source.token, version: source.version, kbIds: null, label: "self" });
    }
    return result;
  };
  const observeSources = (): Map<string, Upstream> => {
    let current: Map<string, Upstream>;
    try {
      current = readSources();
    } catch {
      observed.clear();
      globalEpoch++;
      throw new Error("upstream connection unavailable");
    }
    for (const [key, entry] of observed) {
      const next = current.get(key);
      if (next === undefined || !sameUpstream(entry, next)) sourceEpochs.set(key, (sourceEpochs.get(key) ?? 0) + 1);
      if (next === undefined) observed.delete(key);
    }
    for (const [key, entry] of current) observed.set(key, entry);
    return current;
  };
  const validUpstream = (entry: Upstream): boolean => {
    let url: URL;
    try { url = new URL(entry.url); } catch { return false; }
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash
      && !(entry.token !== null && (typeof entry.token !== "string" || !entry.token || /[\r\n]/.test(entry.token)))
      && !(entry.version !== undefined && (typeof entry.version !== "string" || !entry.version));
  };
  // Without a host version this sees only observed changes, never unobserved A→B→A.
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const persistedPort = store.getPort();
    if (persistedPort !== null && options.port !== undefined && options.port !== 0 && options.port !== persistedPort) {
      throw new Error("scope listener port conflict");
    }
    const requestedPort = persistedPort ?? options.port ?? 0;
    // A restarting predecessor (the account worker manager replaces a leaf while
    // the old process is still releasing its listener) can hold the persisted
    // port for a moment. Failing startup there crash-loops the whole host, and
    // rebinding to a different port would orphan the private MCP configs that
    // already embed this URL. So wait for the same port, then fail closed.
    const retryAttempts = persistedPort === null ? 1 : (options.portRetryAttempts ?? PORT_RETRY_ATTEMPTS);
    const retryDelayMs = options.portRetryDelayMs ?? PORT_RETRY_DELAY_MS;
    const idleTimeout = Math.min(255, Math.max(10, Math.ceil(timeoutMs / 1000) + 1));
    const fetchHandler = async (request: Request): Promise<Response> => {
        // Authenticate even initialize, ping, notifications, unsupported methods and HTTP verbs.
        let grant: ScopeGrant | null = null;
        const authorization = request.headers.get("authorization") ?? "";
        const custom = request.headers.get("x-voxloom-knowledge-token") ?? "";
        const bearer = /^Bearer [A-Za-z0-9_-]{43}$/.test(authorization) ? authorization.slice(7) : /^[A-Za-z0-9_-]{43}$/.test(custom) ? custom : "";
        if (!closed && bearer !== "") {
          try { grant = store.findByToken(bearer); } catch { /* fail closed */ }
        }
        if (!grant) return json({ error: "unauthorized" }, 401);
        const host = request.headers.get("host")?.toLowerCase();
        if (request.headers.has("origin") || !host || ![
          `127.0.0.1:${server!.port}`, `localhost:${server!.port}`, `[::1]:${server!.port}`,
        ].includes(host)) return json({ error: "forbidden" }, 403);
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const url = new URL(request.url);
        if (url.pathname !== "/mcp" || url.search !== "") return json({ error: "not found" }, 404);
        if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return json({ error: "unsupported media type" }, 415);
        const controller = new AbortController();
        active.add(controller);
        const deadline = setTimeout(() => controller.abort(), timeoutMs);
        const onDisconnect = () => controller.abort();
        request.signal.addEventListener("abort", onDisconnect, { once: true });
        let id: string | number | null = null;
        try {
          // Copy primitives, including the host's generation identity. Never refresh this snapshot.
          const captured = observeSources();
          const capturedGlobalEpoch = globalEpoch;
          const capturedEpochs = new Map([...captured.keys()].map((key) => [key, sourceEpochs.get(key) ?? 0]));
          let touched = new Set(captured.keys());
          const capturedGrantEpoch = grantEpochs.get(grant.scopeId) ?? 0;
          const denyScope = (): never => {
            grantEpochs.set(grant!.scopeId, (grantEpochs.get(grant!.scopeId) ?? 0) + 1);
            throw new Error("scope denied");
          };
          const readScopeVersion = (): string | undefined => {
            if (!options.scopeVersion) return undefined;
            let version: unknown;
            try { version = options.scopeVersion(grant!); } catch { return denyScope(); }
            if (typeof version !== "string" || !version) return denyScope();
            return version;
          };
          const capturedScopeVersion = readScopeVersion();
          let required: readonly string[] = [];
          // Allowed refs: grant ∩ live authority, minus refs whose source is gone or
          // (for provisioned sources) outside that entry's own allowlist.
          const currentIds = (sources: ReadonlyMap<string, Upstream> = observed): Set<string> => {
            let live: readonly string[] | null;
            try { live = options.resolveScope(grant!); } catch { return denyScope(); }
            if (!Array.isArray(live) || ![...live].every(isScopeKbId)) return denyScope();
            const allowed = new Set<string>();
            for (const ref of grant!.kbIds) {
              if (!live.includes(ref)) continue;
              const parsedRef = parseKbRef(ref);
              const entry = parsedRef === null ? undefined : sources.get(parsedRef.sourceId);
              if (parsedRef === null || entry === undefined) continue;
              if (entry.kbIds !== null && !entry.kbIds.includes(parsedRef.kbId)) continue;
              // K2: the installation comes from the grant (issued by the host from its run record), never from the request.
              if (entry.audience !== undefined && entry.audience !== grant!.installationId) continue;
              allowed.add(ref);
            }
            if (allowed.size === 0 || required.some((ref) => !allowed.has(ref))) return denyScope();
            return allowed;
          };
          const fence = requestFence(() => {
            if (closed) throw new Error("scope closed");
            const current = observeSources();
            if (globalEpoch !== capturedGlobalEpoch) throw new Error("connection changed");
            for (const key of touched) {
              const now = current.get(key);
              const before = captured.get(key);
              if (now === undefined || before === undefined || !sameUpstream(now, before)
                || (sourceEpochs.get(key) ?? 0) !== capturedEpochs.get(key)) throw new Error("connection changed");
            }
            // A stale request must not itself increment epochs and invalidate newer valid requests.
            if ((grantEpochs.get(grant!.scopeId) ?? 0) !== capturedGrantEpoch) throw new Error("scope invalidated");
            if (readScopeVersion() !== capturedScopeVersion) throw new Error("scope version changed");
            currentIds(current);
          }, controller.signal);
          fence.check();
          const body = await readBoundedText(request, MAX_REQUEST_BYTES, fence);
          fence.check();
          let parsed: unknown;
          try { parsed = JSON.parse(body); } catch { return rpcError(null, -32700, "Invalid JSON"); }
          if (!isObject(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string"
            || ("id" in parsed && typeof parsed.id !== "string" && !(typeof parsed.id === "number" && Number.isSafeInteger(parsed.id)))) return rpcError(null, -32600, "Invalid request");
          if (typeof parsed.id === "string" || typeof parsed.id === "number") id = parsed.id;
          if (!SUPPORTED_METHODS.has(parsed.method)) return rpcError(id, -32601, "Method not supported");
          if ((parsed.method === "notifications/initialized") !== !("id" in parsed)) return rpcError(id, -32600, "Invalid request");
          const params = parsed.params === undefined ? {} : parsed.params;
          if (!isObject(params)) return rpcError(id, -32602, "Invalid parameters");
          const call = parsed.method === "tools/call" ? validateTool(params) : null;
          let targetSource: string | null = null;
          if (call && call.name !== "list_kbs") {
            required = call.ids;
            // One tool call is answered by exactly one upstream; mixed sources are rejected.
            const sourceIds = new Set(call.ids.map((ref) => parseKbRef(ref)!.sourceId));
            if (sourceIds.size !== 1) throw new InvalidParamsError("mixed knowledge sources");
            targetSource = [...sourceIds][0]!;
          }
          fence.check();
          const post = (key: string, name: string, args: JsonObject) => {
            const entry = captured.get(key);
            if (entry === undefined || !validUpstream(entry)) throw new Error("invalid upstream connection");
            return postScopeRpc({
              url: entry.url, token: entry.token,
              id: randomUUID(), name, args, fetchImpl: options.fetchImpl ?? directUpstreamFetch,
              fence, signal: controller.signal,
            });
          };
          const allowed = currentIds(captured);
          const groups = new Map<string, Set<string>>();
          for (const ref of allowed) {
            const { sourceId, kbId } = parseKbRef(ref)!;
            if (targetSource !== null && sourceId !== targetSource) continue;
            let group = groups.get(sourceId);
            if (group === undefined) groups.set(sourceId, group = new Set());
            group.add(kbId);
          }
          const refOf = (key: string, kbId: string) => key === "self" ? kbId : `${key}/${kbId}`;
          if (options.beforeAccess) {
            const accessIds = call && call.name !== "list_kbs" ? [...call.ids] : [...allowed];
            await fence.wait(async () => { await options.beforeAccess!({ kbIds: accessIds }); });
          }
          // Query each source's catalog; a failing source contributes nothing unless
          // it is the only one in play. Fence failures are sticky and rethrown below.
          const queried = await Promise.all([...groups].map(async ([key, ids]) => {
            try {
              const catalog = await fence.wait(() => post(key, "list_kbs", { response_format: "json" }));
              return { key, rows: parseCatalog(catalog).filter((row) => ids.has(row.kb_id)) };
            } catch (error) {
              if (groups.size === 1) throw error;
              return { key, rows: null };
            }
          }));
          fence.check();
          const live = queried.filter((entry): entry is { key: string; rows: CatalogRecord[] } => entry.rows !== null);
          const multi = groups.size > 1 || (groups.size === 1 && !groups.has("self"));
          const rows: CatalogRecord[] = live.flatMap(({ key, rows: sourceRows }) => sourceRows.map((row) => ({
            ...row, kb_id: refOf(key, row.kb_id), ...(multi ? { source: captured.get(key)!.label } : {}),
          })));
          // A catalog denial is an observed revocation: it must also retire any
          // older in-flight request for this grant, so a later catalog
          // restoration cannot revive that response body.
          if (rows.length === 0 || required.some((ref) => !rows.some((row) => row.kb_id === ref))) return denyScope();
          touched = new Set(live.map((entry) => entry.key));
          // Metadata methods also retain their proven catalog intersection until
          // emission; another captured-but-absent KB cannot keep them authorized.
          if (!call || call.name === "list_kbs") required = rows.map((row) => row.kb_id);
          let result: JsonObject;
          if (call?.name === "list_kbs") {
            result = { content: [{ type: "text", text: catalogText(rows, call.args.response_format) }] };
          } else if (call) {
            const upstreamArgs: JsonObject = { ...call.args };
            if (typeof upstreamArgs.kb === "string") upstreamArgs.kb = parseKbRef(upstreamArgs.kb)!.kbId;
            if (Array.isArray(upstreamArgs.kbs)) upstreamArgs.kbs = (upstreamArgs.kbs as string[]).map((ref) => parseKbRef(ref)!.kbId);
            const upstream = await fence.wait(() => post(targetSource!, call.name, upstreamArgs));
            fence.check();
            // Account catalog removal while a read was in flight must also suppress its body.
            const latest = await fence.wait(() => post(targetSource!, "list_kbs", { response_format: "json" }));
            fence.check();
            const latestIds = new Set(parseCatalog(latest).map((row) => refOf(targetSource!, row.kb_id)));
            if (required.some((ref) => !latestIds.has(ref))) return denyScope();
            result = { content: textContent(upstream) };
          } else if (parsed.method === "initialize") {
            result = {
              protocolVersion: ["2024-11-05", "2025-03-26", PROTOCOL_VERSION].includes(String(params.protocolVersion)) ? params.protocolVersion : PROTOCOL_VERSION,
              capabilities: { tools: {} }, serverInfo: { name: "voxloom-knowloom-scope", version: "1.0.0" },
            };
          } else if (parsed.method === "tools/list") {
            result = { tools };
          } else {
            result = {};
          }
          // Buffered emission is the last authority boundary; no upstream chunk reaches callers.
          const response = parsed.method === "notifications/initialized" ? new Response(null, { status: 202 }) : json({ jsonrpc: "2.0", id, result });
          fence.check();
          return response;
        } catch (error) {
          if (error instanceof BodyLimitError) return json({ error: "body limit exceeded" }, 413);
          if (error instanceof InvalidParamsError) return rpcError(id, -32602, "Invalid parameters");
          return rpcError(id, -32001, "Knowledge scope request denied or unavailable");
        } finally {
          clearTimeout(deadline);
          request.signal.removeEventListener("abort", onDisconnect);
          controller.abort();
          active.delete(controller);
        }
    };
    for (let attempt = 1; ; attempt++) {
      try {
        server = Bun.serve({ hostname: "127.0.0.1", port: requestedPort, idleTimeout, fetch: fetchHandler });
        break;
      } catch (error) {
        if (attempt >= retryAttempts || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        await new Promise<void>((resolve) => { setTimeout(resolve, retryDelayMs); });
      }
    }
    store.setPort(server.port!);
  } catch (error) {
    closed = true;
    if (server) await server.stop(true);
    store.close();
    throw error;
  }
  const listener = server;
  return {
    url: `http://127.0.0.1:${listener.port}/mcp`,
    issueScope: (grant, serverId) => {
      if (closed) throw new Error("scope server is closed");
      return store.issueScope(grant, serverId);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      for (const controller of active) controller.abort();
      active.clear();
      grantEpochs.clear();
      observed.clear();
      store.close();
      await listener.stop(true);
    },
  };
}
