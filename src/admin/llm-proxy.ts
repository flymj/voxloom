import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { llmGateway } from "@aerie/agent-core";

import { forwardModelResponseBody, hostOnly, logUpstreamFetchFailure } from "../runtime/model-response-body.ts";
import { readProvisionsRoot, type ProviderProvision } from "../config/provisions.ts";
import { PRIVATE_MODEL_ROUTES, resolvePrivateModelUpstream, type PrivateModelRoute } from "../accounts/private-model-route.ts";

export const LLM_PROXY_ENVIRONMENT = Object.freeze({
  url: "VOXLOOM_LLM_PROXY_URL",
  token: "VOXLOOM_LLM_PROXY_TOKEN",
} as const);

/**
 * One run's access to its owner's private model route (`/u/<grantId>/...`). Only `principal`'s proxy token can use
 * it, only for this owner's model, and only until it is revoked (the run ends). Memory only.
 */
export interface PrivateModelGrant {
  principal: string;
  route: Pick<PrivateModelRoute, "tenantRoot" | "modelId" | "providerId" | "model">
    & Partial<Pick<PrivateModelRoute, "requestProfile">>;
}

export interface LlmProxyOptions {
  /** Internal transport seam for local upstream tests. */
  fetchImpl?: typeof fetch;
}

type ActivePrivateModelGrant = PrivateModelGrant & { requestProfile: llmGateway.ProviderRequestProfile };

export interface LlmProxyHandle {
  readonly url: string;
  issueToken(userId: string): string;
  revokeToken(userId: string): void;
  /** Mints an opaque grant id for one run's private model route. */
  grantPrivateModel(grant: PrivateModelGrant): string;
  revokePrivateModel(grantId: string): void;
  stop(): Promise<void>;
}

/** Completion bodies carry whole conversations and tool schemas; anything larger is not a tenant request. */
export const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

const SECRET_FILE = "llm-proxy-secret";
const TOKEN_FILE = "llm-proxy-tokens.json";
const PURPOSE = "voxloom-llm-proxy-v1";

function jsonError(status: number, message: string): Response {
  return Response.json({ error: { message, type: "proxy_error" } }, { status });
}

function equalHex(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function readSecret(root: string): string {
  const path = join(root, SECRET_FILE);
  if (existsSync(path)) {
    const secret = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(secret)) return secret;
  }
  const secret = createHash("sha256").update(randomBytes(64)).digest("hex");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${secret}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  return secret;
}

function readTokens(root: string): Record<string, string> {
  const path = join(root, TOKEN_FILE);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const tokens: Record<string, string> = {};
    for (const [userId, token] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof token === "string" && /^[0-9a-f]{64}$/.test(token)) tokens[userId] = token;
    }
    return tokens;
  } catch {
    return {};
  }
}

function writeTokens(root: string, tokens: Record<string, string>): void {
  const path = join(root, TOKEN_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(tokens, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

// Tenants only ever need the completion entrypoints of their shared providers;
// every other upstream route (files, fine-tunes, admin, ...) stays unreachable.
const ALLOWED_ROUTES: Record<ProviderProvision["apiFormat"], string> = {
  openai: "/chat/completions",
  "openai-responses": "/responses",
  anthropic: "/messages",
};

// Connection probes and model discovery list models before any completion; both spellings appear because the
// Runtime prefixes anthropic base URLs with `/v1`.
const MODEL_LIST_SUFFIXES = new Set(["/models", "/v1/models"]);

/** The Runtime prefixes anthropic base URLs with `/v1` before appending the route, so both spellings are one route. */
function matchesRoute(suffix: string, route: string): boolean {
  return suffix === route || suffix === `/v1${route}`;
}

const FORWARDED_REQUEST_HEADERS = new Set(["content-type", "accept"]);
// Anthropic's Messages API rejects requests without anthropic-version, and
// anthropic-beta opts into features; both are protocol headers, not secrets.
const ANTHROPIC_REQUEST_HEADERS = new Set(["anthropic-version", "anthropic-beta"]);
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const ZEN_REQUEST_HEADERS = new Set(["user-agent", "x-opencode-session"]);
const FORWARDED_RESPONSE_HEADERS = new Set([
  "content-type", "retry-after", "x-request-id", "request-id",
]);

function forwardHeaders(headers: Headers, upstreamKey: string, upstreamValue: string | null, profile: llmGateway.ProviderRequestProfile): Headers {
  const result = new Headers();
  result.set("accept-encoding", "gzip, deflate");
  for (const [name, value] of headers.entries()) {
    const anthropicHeader = upstreamKey === "x-api-key" && ANTHROPIC_REQUEST_HEADERS.has(name);
    if (!FORWARDED_REQUEST_HEADERS.has(name) && !anthropicHeader && !((profile === "opencode-zen" || profile === "opencode-go") && ZEN_REQUEST_HEADERS.has(name))) continue;
    result.set(name, value);
  }
  if (upstreamKey === "x-api-key" && !result.has("anthropic-version")) result.set("anthropic-version", DEFAULT_ANTHROPIC_VERSION);
  if (upstreamValue !== null) result.set(upstreamKey, upstreamValue);
  return result;
}

function requestMatchesProfile(headers: Headers, profile: llmGateway.ProviderRequestProfile): boolean {
  const userAgent = headers.get("user-agent") ?? "";
  const zenSession = llmGateway.isZenFreeTierSession(headers.get("x-opencode-session"));
  return profile === "opencode-zen"
    ? userAgent === llmGateway.ZEN_FREE_TIER_USER_AGENT && zenSession
    : !userAgent.toLowerCase().startsWith("opencode/") && !zenSession;
}

export function startLlmProxy(root: string, options: LlmProxyOptions = {}): LlmProxyHandle {
  const previous = liveProxies.get(root);
  if (previous !== undefined) void previous.stop();
  const secret = readSecret(root);
  const tokens = readTokens(root);
  const privateGrants = new Map<string, ActivePrivateModelGrant>();
  const doFetch = options.fetchImpl ?? fetch;
  const mint = (userId: string) =>
    createHmac("sha256", secret).update(`${PURPOSE}:${userId}:${randomBytes(16).toString("hex")}`).digest("hex");

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    // Model streams can stay silent longer than the provider's ~30 s ping interval (adaptive thinking sends no deltas).
    // Bun's default 10 s idle timeout would reset them; stream liveness is owned by agent-core's per-read
    // `readWithIdleTimeout` (request.timeout), so this hop never times out on idleness.
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
        ?? request.headers.get("x-api-key");
      const userId = supplied === null || supplied === ""
        ? null
        : Object.entries(tokens).find(([, token]) => equalHex(token, supplied))?.[0] ?? null;
      if (userId === null) return jsonError(401, "Invalid proxy token");

      const privateMatch = /^\/u\/([A-Za-z0-9_-]{1,128})(\/.*)?$/.exec(url.pathname);
      if (privateMatch !== null) {
        const grantId = privateMatch[1]!;
        const suffix = privateMatch[2] ?? "/";
        const grant = privateGrants.get(grantId);
        if (grant === undefined || grant.principal !== userId) return jsonError(404, "Unknown private model grant");
        let upstream;
        try {
          upstream = resolvePrivateModelUpstream(grant.route);
        } catch {
          return jsonError(500, "Private model configuration unavailable");
        }
        if (upstream.requestProfile !== grant.requestProfile) return jsonError(409, "model_request_profile_mismatch");
        if (request.method === "GET" && MODEL_LIST_SUFFIXES.has(suffix)) {
          return Response.json({ object: "list", data: [{ id: grant.route.model, object: "model" }] });
        }
        const route = ALLOWED_ROUTES[upstream.apiFormat];
        if (request.method !== "POST" || !matchesRoute(suffix, route)) {
          return jsonError(404, "Unknown proxy route");
        }
        let buffer: ArrayBuffer;
        try {
          buffer = await request.arrayBuffer();
        } catch {
          console.warn(`VoxLoom llm-proxy private body read failed for grant ${grantId}`);
          return jsonError(413, "Request body too large or incomplete");
        }
        if (!privateGrants.has(grantId)) return jsonError(404, "Unknown private model grant");
        if (!(userId in tokens)) return jsonError(401, "Invalid proxy token");
        try {
          upstream = resolvePrivateModelUpstream(grant.route);
        } catch {
          return jsonError(500, "Private model configuration unavailable");
        }
        if (upstream.requestProfile !== grant.requestProfile || !requestMatchesProfile(request.headers, upstream.requestProfile)) {
          return jsonError(409, "model_request_profile_mismatch");
        }
        if (!matchesRoute(suffix, ALLOWED_ROUTES[upstream.apiFormat])) return jsonError(404, "Unknown proxy route");
        let requestedModel: unknown;
        try {
          requestedModel = (JSON.parse(Buffer.from(buffer).toString("utf8")) as { model?: unknown }).model;
        } catch {
          return jsonError(400, "Proxy request body must be JSON");
        }
        if (typeof requestedModel !== "string" || requestedModel !== grant.route.model) {
          return jsonError(403, "Model does not match private model grant");
        }
        const upstreamUrl = new URL(upstream.url);
        upstreamUrl.search = url.search;
        if (upstreamUrl.protocol !== "https:" && upstreamUrl.protocol !== "http:") {
          return jsonError(502, "Unsupported upstream protocol");
        }
        const anthropic = upstream.apiFormat === "anthropic";
        const headers = forwardHeaders(
          request.headers,
          anthropic ? "x-api-key" : "authorization",
          upstream.apiKey === "" ? null : anthropic ? upstream.apiKey : `Bearer ${upstream.apiKey}`,
          upstream.requestProfile,
        );
        let response: Response;
        try {
          response = await doFetch(upstreamUrl, {
            method: request.method,
            headers,
            body: buffer,
            redirect: "manual",
          });
        } catch (error) {
          logUpstreamFetchFailure({ hop: "llm-proxy", providerId: "private", model: grant.route.model, baseUrlHost: hostOnly(upstreamUrl) }, error);
          return jsonError(502, "Upstream private model unreachable");
        }
        if (response.status >= 300 && response.status < 400) {
          return jsonError(502, "Upstream private model redirected");
        }
        const headersOut = new Headers();
        for (const [name, value] of response.headers.entries()) {
          if (!FORWARDED_RESPONSE_HEADERS.has(name)) continue;
          headersOut.set(name, value);
        }
        return new Response(forwardModelResponseBody(response, { hop: "llm-proxy", providerId: "private", model: grant.route.model, baseUrlHost: hostOnly(upstreamUrl) }), { status: response.status, statusText: response.statusText, headers: headersOut });
      }

      const match = /^\/p\/([A-Za-z0-9._-]{1,128})(\/.*)?$/.exec(url.pathname);
      if (match === null) return jsonError(404, "Unknown proxy route");
      const providerId = match[1]!;
      const suffix = match[2] ?? "/";
      let provider: ProviderProvision | undefined;
      try {
        provider = readProvisionsRoot(root).providers.find((item) => item.providerId === providerId);
      } catch {
        return jsonError(500, "Platform provisions unavailable");
      }
      if (provider === undefined) return jsonError(404, `Unknown shared provider ${providerId}`);
      if (request.method === "GET" && MODEL_LIST_SUFFIXES.has(suffix)) {
        return Response.json({ object: "list", data: provider.sharedModels.map((model) => ({ id: model, object: "model" })) });
      }
      const route = ALLOWED_ROUTES[provider.apiFormat];
      if (request.method !== "POST" || !matchesRoute(suffix, route)) {
        return jsonError(404, "Unknown proxy route");
      }
      let buffer: ArrayBuffer;
      try {
        buffer = await request.arrayBuffer();
      } catch {
        console.warn(`VoxLoom llm-proxy shared body read failed for provider ${providerId}`);
        return jsonError(413, "Request body too large or incomplete");
      }
      if (!(userId in tokens)) return jsonError(401, "Invalid proxy token");
      // Configuration can change while a large completion body is uploading.
      try {
        provider = readProvisionsRoot(root).providers.find((item) => item.providerId === providerId);
      } catch {
        return jsonError(500, "Platform provisions unavailable");
      }
      if (provider === undefined) return jsonError(404, `Unknown shared provider ${providerId}`);
      const profile = llmGateway.resolveProviderRequestProfile({ base_url: provider.baseUrl,request_profile:provider.requestProfile });
      if (!requestMatchesProfile(request.headers, profile)) return jsonError(409, "model_request_profile_mismatch");
      if (!matchesRoute(suffix, ALLOWED_ROUTES[provider.apiFormat])) return jsonError(404, "Unknown proxy route");
      let requestedModel: unknown;
      try {
        requestedModel = (JSON.parse(Buffer.from(buffer).toString("utf8")) as { model?: unknown }).model;
      } catch {
        return jsonError(400, "Proxy request body must be JSON");
      }
      if (typeof requestedModel !== "string" || !provider.sharedModels.includes(requestedModel)) {
        return jsonError(403, "Model is not shared through the platform proxy");
      }
      const canonical = suffix.startsWith("/v1/") ? suffix.slice("/v1".length) : suffix;
      let baseUrl = provider.baseUrl.replace(/\/+$/u, "");
      if (provider.apiFormat === "anthropic" && !baseUrl.endsWith("/v1")) baseUrl = `${baseUrl}/v1`;
      let upstream: URL;
      try {
        upstream = new URL(`${baseUrl}${canonical}${url.search}`);
        if (upstream.protocol !== "https:" && upstream.protocol !== "http:") {
          return jsonError(502, "Unsupported upstream protocol");
        }
      } catch {
        return jsonError(502, "Invalid upstream URL");
      }
      const anthropic = provider.apiFormat === "anthropic";
      const headers = forwardHeaders(
        request.headers,
        anthropic ? "x-api-key" : "authorization",
        provider.apiKey === "" ? null : anthropic ? provider.apiKey : `Bearer ${provider.apiKey}`,
        profile,
      );
      let response: Response;
      try {
        response = await doFetch(upstream, {
          method: request.method,
          headers,
          body: buffer,
          redirect: "manual",
        });
      } catch (error) {
        logUpstreamFetchFailure({ hop: "llm-proxy", providerId, model: requestedModel, baseUrlHost: hostOnly(upstream) }, error);
        return jsonError(502, `Upstream ${providerId} unreachable`);
      }
      if (response.status >= 300 && response.status < 400) {
        return jsonError(502, `Upstream ${providerId} redirected`);
      }
      const headersOut = new Headers();
      for (const [name, value] of response.headers.entries()) {
        if (!FORWARDED_RESPONSE_HEADERS.has(name)) continue;
        headersOut.set(name, value);
      }
      return new Response(forwardModelResponseBody(response, { hop: "llm-proxy", providerId, model: requestedModel, baseUrlHost: hostOnly(upstream) }), { status: response.status, statusText: response.statusText, headers: headersOut });
    },
  });

  // The proxy rides along with whatever keeps the platform process alive
  // (console, channels); it must never be the only handle pinning the loop.
  server.unref();

  const handle: LlmProxyHandle = {
    url: `http://${server.hostname}:${server.port}`,
    issueToken(userId: string): string {
      const token = tokens[userId] ?? mint(userId);
      if (tokens[userId] !== token) {
        tokens[userId] = token;
        writeTokens(root, tokens);
      }
      return token;
    },
    revokeToken(userId: string): void {
      if (!(userId in tokens)) return;
      delete tokens[userId];
      writeTokens(root, tokens);
    },
    grantPrivateModel(grant: PrivateModelGrant): string {
      const grantId = randomBytes(24).toString("base64url");
      const requestProfile = llmGateway.resolveProviderRequestProfile({
        request_profile: grant.route.requestProfile ?? resolvePrivateModelUpstream(grant.route).requestProfile,
      });
      privateGrants.set(grantId, { ...grant, route: { ...grant.route }, requestProfile });
      return grantId;
    },
    revokePrivateModel(grantId: string): void {
      privateGrants.delete(grantId);
    },
    stop: async () => {
      privateGrants.clear();
      if (liveProxies.get(root) === handle) liveProxies.delete(root);
      if (singleton === handle) {
        singleton = null;
        singletonRoot = null;
      }
      await server.stop(true);
    },
  };
  liveProxies.set(root, handle);
  return handle;
}

let singleton: LlmProxyHandle | null = null;
let singletonRoot: string | null = null;
const liveProxies = new Map<string, LlmProxyHandle>();

export function ensureLlmProxy(root: string): LlmProxyHandle {
  if (singleton === null) {
    singleton = startLlmProxy(root);
    singletonRoot = root;
  }
  // One process normally serves one root. A caller with another root must never be handed the first root's proxy
  // (its providers and tokens are different: every model request would 404); it gets the proxy of its own root.
  if (singletonRoot !== root) return liveProxies.get(root) ?? startLlmProxy(root);
  return singleton;
}

/**
 * Invalidate an account's proxy token, e.g. when the account is disabled.
 * Reaches a proxy live in this process; otherwise the token file is the
 * source of truth for the next start.
 */
export function revokeLlmProxyToken(root: string, userId: string): void {
  const live = liveProxies.get(root);
  if (live !== undefined) {
    live.revokeToken(userId);
    return;
  }
  if (singleton !== null && singletonRoot === root) {
    singleton.revokeToken(userId);
    return;
  }
  const tokens = readTokens(root);
  if (!(userId in tokens)) return;
  delete tokens[userId];
  writeTokens(root, tokens);
}
