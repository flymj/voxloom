import { createHash, randomBytes } from "node:crypto";
import { fetchDirectLoopback, isLoopbackHttpUrl } from "@aerie/agent-core";

import { normalizeMcpServerUrl } from "../config/settings.ts";
import { parseMcpCredential, type CredentialStore, type McpCredential } from "../secrets/credential-store.ts";
import { MCP_DEFAULT_ACCEPT_ENCODING, McpClient, McpError, MCP_MAX_RESPONSE_BYTES, type McpFetch, type TokenProvider } from "./client.ts";

const REFRESH_SKEW_MS = 60_000;
const DEFAULT_OAUTH_TIMEOUT_MS = 15_000;
export const DEFAULT_BROWSER_REDIRECT_URI = "http://127.0.0.1:8976/callback";

export interface OAuthHttpOptions {
  fetchImpl?: McpFetch | undefined;
  timeoutMs?: number | undefined;
  /** Clock seam (epoch ms). */
  now?: (() => number) | undefined;
  /** Runs before every OAuth HTTP request; a thrown error aborts before any token is sent. */
  beforeRequest?: ((url: string) => Promise<void>) | undefined;
}

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
  return isLoopbackHttpUrl(url) ? fetchDirectLoopback(url, init) : fetch(url, init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Bounded JSON exchange. Messages never contain the request body (it can carry codes and tokens). */
async function oauthJson(
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
  options: OAuthHttpOptions,
): Promise<{ status: number; body: unknown }> {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS);
  try {
    await options.beforeRequest?.(url);
    let response: Response;
    try {
      const headers: Record<string, string> = { "accept-encoding": MCP_DEFAULT_ACCEPT_ENCODING, accept: "application/json" };
      for (const [name, value] of Object.entries(init.headers ?? {})) headers[name.toLowerCase()] = value;
      response = await fetchImpl(url, {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: controller.signal,
        redirect: "error",
      });
    } catch {
      throw new McpError("unreachable", timedOut ? "OAuth request timed out" : "OAuth server is unreachable");
    }
    let text: string;
    try {
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > MCP_MAX_RESPONSE_BYTES) throw new Error("too large");
      text = await response.text();
      if (text.length > MCP_MAX_RESPONSE_BYTES) throw new Error("too large");
    } catch {
      throw new McpError("invalid_response", "OAuth response could not be read");
    }
    if (response.status >= 500) throw new McpError("unreachable", `OAuth server error (HTTP ${response.status})`, { status: response.status });
    if (text.trim() === "") return { status: response.status, body: null };
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      throw new McpError("invalid_response", "OAuth server returned malformed JSON", { status: response.status });
    }
  } finally {
    clearTimeout(timer);
  }
}

function endpointUrl(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new McpError("invalid_response", `${what} is not a URL`);
  try {
    return normalizeMcpServerUrl(value, what);
  } catch {
    throw new McpError("invalid_response", `${what} is not an acceptable URL`);
  }
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorizationServers: string[];
  scopesSupported: string[];
  metadataUrl: string;
}

/** Candidate RFC 9728 / RFC 8414 well-known URLs: path-inserted first, then the origin root. */
function wellKnownCandidates(base: string, suffix: string): string[] {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/u, "");
  const root = `${url.origin}/.well-known/${suffix}`;
  return path === "" ? [root] : [`${url.origin}/.well-known/${suffix}${path}`, root];
}

/**
 * RFC 9728: find the protected-resource metadata of an MCP server. `metadataUrl` (the `resource_metadata` value of a
 * `WWW-Authenticate` challenge) is tried first when given.
 */
export async function discoverProtectedResource(
  serverUrl: string,
  options: OAuthHttpOptions & { metadataUrl?: string | undefined } = {},
): Promise<ProtectedResourceMetadata> {
  const candidates = [
    ...(options.metadataUrl === undefined ? [] : [options.metadataUrl]),
    ...wellKnownCandidates(serverUrl, "oauth-protected-resource"),
  ];
  for (const candidate of candidates) {
    let result: { status: number; body: unknown };
    try {
      result = await oauthJson(candidate, { method: "GET" }, options);
    } catch (error) {
      if (error instanceof McpError && error.code === "invalid_response") continue;
      throw error;
    }
    if (result.status !== 200 || !isRecord(result.body)) continue;
    const servers = Array.isArray(result.body.authorization_servers) ? result.body.authorization_servers : [];
    const authorizationServers = servers.flatMap((item) => {
      try {
        return typeof item === "string" ? [normalizeMcpServerUrl(item, "authorization server")] : [];
      } catch {
        return [];
      }
    });
    if (authorizationServers.length === 0) continue;
    return {
      resource: typeof result.body.resource === "string" ? result.body.resource : serverUrl,
      authorizationServers,
      scopesSupported: Array.isArray(result.body.scopes_supported)
        ? result.body.scopes_supported.filter((item): item is string => typeof item === "string")
        : [],
      metadataUrl: candidate,
    };
  }
  throw new McpError("invalid_response", "OAuth protected-resource metadata was not found");
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint?: string | undefined;
  tokenEndpoint: string;
  revocationEndpoint?: string | undefined;
  registrationEndpoint?: string | undefined;
  codeChallengeMethodsSupported: string[];
}

/** RFC 8414 (with an OpenID Connect discovery fallback). */
export async function discoverAuthorizationServer(
  issuer: string,
  options: OAuthHttpOptions = {},
): Promise<AuthorizationServerMetadata> {
  const candidates = [
    ...wellKnownCandidates(issuer, "oauth-authorization-server"),
    ...wellKnownCandidates(issuer, "openid-configuration"),
  ];
  for (const candidate of candidates) {
    let result: { status: number; body: unknown };
    try {
      result = await oauthJson(candidate, { method: "GET" }, options);
    } catch (error) {
      if (error instanceof McpError && error.code === "invalid_response") continue;
      throw error;
    }
    if (result.status !== 200 || !isRecord(result.body)) continue;
    const tokenEndpoint = endpointUrl(result.body.token_endpoint, "token endpoint");
    if (tokenEndpoint === undefined) continue;
    const methods = result.body.code_challenge_methods_supported;
    return {
      issuer: typeof result.body.issuer === "string" ? result.body.issuer : issuer,
      authorizationEndpoint: endpointUrl(result.body.authorization_endpoint, "authorization endpoint"),
      tokenEndpoint,
      revocationEndpoint: endpointUrl(result.body.revocation_endpoint, "revocation endpoint"),
      registrationEndpoint: endpointUrl(result.body.registration_endpoint, "registration endpoint"),
      codeChallengeMethodsSupported: Array.isArray(methods) ? methods.filter((item): item is string => typeof item === "string") : [],
    };
  }
  throw new McpError("invalid_response", "OAuth authorization-server metadata was not found");
}

/** Discover the OAuth endpoints for an MCP server, honouring configured `authorizationServer` / `resource` hints. */
export async function discoverOAuthEndpoints(
  serverUrl: string,
  hints: { resource?: string | undefined; authorizationServer?: string | undefined; metadataUrl?: string | undefined },
  options: OAuthHttpOptions = {},
): Promise<AuthorizationServerMetadata & { resource: string; scopesSupported: string[] }> {
  if (hints.authorizationServer !== undefined) {
    const server = await discoverAuthorizationServer(hints.authorizationServer, options);
    return { ...server, resource: hints.resource ?? serverUrl, scopesSupported: [] };
  }
  const resource = await discoverProtectedResource(hints.resource ?? serverUrl, { ...options, metadataUrl: hints.metadataUrl });
  const issuer = resource.authorizationServers[0]!;
  const server = await discoverAuthorizationServer(issuer, options);
  return { ...server, resource: hints.resource ?? resource.resource, scopesSupported: resource.scopesSupported };
}

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

export interface AuthorizationRequest {
  url: string;
  state: string;
  codeVerifier: string;
}

/** Authorization-code request with PKCE S256 (RFC 7636). The verifier stays in memory for the exchange. */
export function buildAuthorizationUrl(input: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri?: string | undefined;
  scopes?: readonly string[] | undefined;
  resource?: string | undefined;
  state?: string | undefined;
  codeVerifier?: string | undefined;
}): AuthorizationRequest {
  const codeVerifier = input.codeVerifier ?? base64Url(randomBytes(32));
  const state = input.state ?? base64Url(randomBytes(16));
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri ?? DEFAULT_BROWSER_REDIRECT_URI);
  url.searchParams.set("code_challenge", base64Url(createHash("sha256").update(codeVerifier).digest()));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  if (input.scopes !== undefined && input.scopes.length > 0) url.searchParams.set("scope", input.scopes.join(" "));
  if (input.resource !== undefined) url.searchParams.set("resource", input.resource);
  return { url: url.toString(), state, codeVerifier };
}

/** Pull the authorization code out of a pasted bare code or a full redirect URL. Checks `state` when present. */
export function parseAuthorizationInput(input: string, expectedState?: string): string {
  const text = input.trim();
  if (text === "") throw new McpError("invalid_response", "authorization code is empty");
  if (!/^https?:\/\//iu.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new McpError("invalid_response", "pasted redirect URL is invalid");
  }
  const state = url.searchParams.get("state");
  if (expectedState !== undefined && state !== null && state !== expectedState) {
    throw new McpError("invalid_response", "authorization state does not match");
  }
  const code = url.searchParams.get("code");
  if (code === null || code === "") throw new McpError("invalid_response", "pasted redirect URL has no code");
  return code;
}

function oauthErrorCode(body: unknown): string | undefined {
  if (!isRecord(body) || typeof body.error !== "string") return undefined;
  return /^[a-z_]{1,64}$/u.test(body.error) ? body.error : undefined;
}

function tokenResponse(
  status: number,
  body: unknown,
  previousRefreshToken: string | undefined,
  now: number,
): Extract<McpCredential, { kind: "oauth" }> {
  if (status === 400 || status === 401 || status === 403) {
    const code = oauthErrorCode(body);
    throw new McpError(
      code === "invalid_grant" || code === "invalid_client" || status !== 400 ? "unauthorized" : "invalid_response",
      `OAuth token request was rejected${code === undefined ? "" : ` (${code})`}`,
      { status },
    );
  }
  if (status !== 200 || !isRecord(body)) throw new McpError("invalid_response", "OAuth token endpoint returned an unexpected response", { status });
  const credential = extractCredential(body, now);
  if (credential === null) throw new McpError("invalid_response", "OAuth token response has no access token");
  // The server did not rotate the refresh token: keep the one we have.
  if (credential.refreshToken === undefined && previousRefreshToken !== undefined) credential.refreshToken = previousRefreshToken;
  return credential;
}

/** `refresh_token` grant (form-encoded). Returns the rotated credential; the caller persists it. */
export async function refreshAccessToken(
  input: { tokenEndpoint: string; refreshToken: string; clientId?: string | undefined; resource?: string | undefined },
  options: OAuthHttpOptions = {},
): Promise<Extract<McpCredential, { kind: "oauth" }>> {
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: input.refreshToken });
  if (input.clientId !== undefined) form.set("client_id", input.clientId);
  if (input.resource !== undefined) form.set("resource", input.resource);
  const { status, body } = await oauthJson(
    input.tokenEndpoint,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() },
    options,
  );
  const now = (options.now ?? Date.now)();
  return tokenResponse(status, body, input.refreshToken, now);
}

/** Authorization-code grant with the PKCE verifier. */
export async function exchangeAuthorizationCode(
  input: {
    tokenEndpoint: string;
    clientId: string;
    code: string;
    codeVerifier: string;
    redirectUri?: string | undefined;
    resource?: string | undefined;
  },
  options: OAuthHttpOptions = {},
): Promise<Extract<McpCredential, { kind: "oauth" }>> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    client_id: input.clientId,
    redirect_uri: input.redirectUri ?? DEFAULT_BROWSER_REDIRECT_URI,
  });
  if (input.resource !== undefined) form.set("resource", input.resource);
  const { status, body } = await oauthJson(
    input.tokenEndpoint,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() },
    options,
  );
  return tokenResponse(status, body, undefined, (options.now ?? Date.now)());
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function expiryOf(record: Record<string, unknown>, now: number): number | undefined {
  const relative = record.expires_in ?? record.expiresIn;
  if (relative !== undefined) {
    const seconds = Number(relative);
    if (Number.isFinite(seconds) && seconds > 0) return Math.trunc(now + seconds * 1000);
  }
  const absolute = record.expires_at ?? record.expiresAt;
  if (absolute !== undefined) {
    if (typeof absolute === "string" && Number.isNaN(Number(absolute))) {
      const parsed = Date.parse(absolute);
      return Number.isNaN(parsed) ? undefined : parsed;
    }
    const value = Number(absolute);
    if (Number.isFinite(value) && value > 0) return Math.trunc(value < 1e11 ? value * 1000 : value);
  }
  return undefined;
}

/**
 * Credential from a token-shaped record. Accepts access_token|accessToken|token, refresh_token|refreshToken,
 * expires_in|expiresIn (seconds from now) and expires_at|expiresAt (epoch seconds or ms, or ISO 8601); also looks one
 * level into `data` / `result` / `credential` wrappers. Null when there is no access token.
 */
export function extractCredential(value: unknown, now: number = Date.now()): Extract<McpCredential, { kind: "oauth" }> | null {
  if (!isRecord(value)) return null;
  const records = [value, ...["data", "result", "credential"].map((key) => value[key]).filter(isRecord)];
  for (const record of records) {
    const accessToken = firstString(record, ["access_token", "accessToken", "token"]);
    if (accessToken === undefined) continue;
    const refreshToken = firstString(record, ["refresh_token", "refreshToken"]);
    const expiresAt = expiryOf(record, now);
    const tokenType = firstString(record, ["token_type", "tokenType"]);
    try {
      return parseMcpCredential({
        kind: "oauth",
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(tokenType === undefined || !/^[A-Za-z][A-Za-z0-9._-]{0,31}$/u.test(tokenType) ? {} : { tokenType }),
      }) as Extract<McpCredential, { kind: "oauth" }>;
    } catch {
      return null;
    }
  }
  return null;
}

function jsonFromText(text: string): unknown {
  const trimmed = text.trim();
  for (const candidate of [trimmed, trimmed.slice(trimmed.indexOf("{"), trimmed.lastIndexOf("}") + 1)]) {
    if (!candidate.startsWith("{")) continue;
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * Headless sign-in: a one-time code (obtained elsewhere, for example a provider "connect" page) is redeemed by calling
 * an MCP tool on the configured auth endpoint; the credential comes back in `structuredContent` or as JSON text.
 */
export async function headlessCodeExchange(
  input: {
    endpoint: string;
    tool: string;
    codeArgument: string;
    code: string;
    headers?: Readonly<Record<string, string>> | undefined;
    timeoutMs?: number | undefined;
  },
  options: OAuthHttpOptions = {},
): Promise<Extract<McpCredential, { kind: "oauth" }>> {
  const code = input.code.trim();
  if (code === "") throw new McpError("invalid_response", "one-time code is empty");
  const client = new McpClient({
    url: input.endpoint,
    headers: input.headers,
    timeoutMs: input.timeoutMs,
    fetchImpl: options.fetchImpl,
    handshake: "lazy",
  });
  try {
    const result = await client.callTool(input.tool, { [input.codeArgument]: code });
    const now = (options.now ?? Date.now)();
    const credential = extractCredential(result.structuredContent, now) ?? extractCredential(jsonFromText(result.text), now);
    if (credential === null) throw new McpError("invalid_response", "authentication tool returned no access token");
    return credential;
  } catch (error) {
    if (error instanceof McpError) {
      // A server may echo the one-time code in its error text.
      throw error.message.includes(code) ? new McpError(error.code, error.message.split(code).join("[REDACTED]"), error.details) : error;
    }
    throw error;
  } finally {
    await client.close();
  }
}

export interface CredentialProviderOptions extends OAuthHttpOptions {
  /** Token endpoint, or a resolver (called lazily, once, when a refresh is first needed). */
  tokenEndpoint?: string | (() => Promise<string | undefined>) | undefined;
  clientId?: string | undefined;
  resource?: string | undefined;
}

/**
 * Refresh the stored OAuth credential now and persist the rotated result. Returns the new credential, or null when
 * there is nothing to refresh with (no refresh token, no token endpoint, or a non-OAuth credential).
 */
export async function refreshStoredCredential(
  store: CredentialStore,
  serverId: string,
  options: CredentialProviderOptions,
): Promise<McpCredential | null> {
  const current = store.getMcpCredential(serverId);
  if (current?.kind !== "oauth" || current.refreshToken === undefined) return null;
  const endpoint = typeof options.tokenEndpoint === "function" ? await options.tokenEndpoint() : options.tokenEndpoint;
  if (endpoint === undefined) return null;
  const rotated = await refreshAccessToken(
    { tokenEndpoint: endpoint, refreshToken: current.refreshToken, clientId: options.clientId, resource: options.resource },
    options,
  );
  store.putMcpCredential(serverId, rotated);
  return rotated;
}

/** TokenProvider over the CredentialStore: refreshes ahead of expiry (60 s) and once after a 401. */
export function credentialTokenProvider(
  store: CredentialStore,
  serverId: string,
  options: CredentialProviderOptions = {},
): TokenProvider {
  const now = options.now ?? Date.now;
  let inflight: Promise<McpCredential | null> | null = null;
  const refresh = (): Promise<McpCredential | null> => {
    inflight ??= refreshStoredCredential(store, serverId, options).finally(() => {
      inflight = null;
    });
    return inflight;
  };
  return {
    async header() {
      const stored = store.getMcpCredential(serverId);
      if (stored === null || stored.kind === "headers" || stored.kind === "env") return null;
      let accessToken = stored.accessToken;
      if (stored.kind === "oauth" && stored.expiresAt !== undefined && stored.expiresAt - now() <= REFRESH_SKEW_MS) {
        try {
          const refreshed = await refresh();
          if (refreshed !== null && refreshed.kind !== "headers" && refreshed.kind !== "env") accessToken = refreshed.accessToken;
        } catch {
          // keep the old token: it may still be accepted, otherwise the 401 path reports the failure
        }
      }
      return `Bearer ${accessToken}`;
    },
    async onUnauthorized() {
      if (store.getMcpCredential(serverId)?.kind !== "oauth") return false;
      try {
        return (await refresh()) !== null;
      } catch {
        return false;
      }
    },
  };
}
