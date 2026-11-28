import { randomBytes, timingSafeEqual } from "node:crypto";

import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { MCP_DEFAULT_ACCEPT_ENCODING, McpError } from "./client.ts";
import {
  buildAuthorizationUrl,
  discoverOAuthEndpoints,
  exchangeAuthorizationCode,
  type OAuthHttpOptions,
} from "./oauth.ts";
import { endpointGuard, McpServerError, type McpServiceOptions } from "./servers.ts";
import { mcpCredentialView } from "./credential-view.ts";

const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_ACTIVE_FLOWS = 16;
const MAX_PER_PRINCIPAL_FLOWS = 4;
const MAX_BAD_ATTEMPTS = 5;

export type LoopbackOAuthState = "none" | "pending" | "completed" | "expired" | "failed";

export interface LoopbackOAuthStartResult {
  serverId: string;
  authorizationUrl: string;
  state: string;
  expiresAt: number;
}

export interface LoopbackOAuthStatus {
  serverId: string;
  status: LoopbackOAuthState;
  configured: boolean;
  expiresAt?: number;
  error?: string;
}

interface FlowEntry {
  key: string;
  principal: string;
  serverId: string;
  state: string;
  expiresAt: number;
  status: Exclude<LoopbackOAuthState, "none">;
  error?: string;
  badAttempts: number;
  stopServer: (force?: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/gu, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

function htmlPage(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  options: { fetchImpl?: OAuthHttpOptions["fetchImpl"] | undefined; beforeRequest?: ((url: string) => Promise<void>) | undefined },
): Promise<string> {
  if (new URL(registrationEndpoint).protocol !== "https:") {
    throw new McpServerError("unsupported", "Dynamic OAuth client registration requires HTTPS.");
  }
  await options.beforeRequest?.(registrationEndpoint);
  const fetcher = options.fetchImpl ?? fetch;
  const response = await fetcher(registrationEndpoint, {
    method: "POST",
    headers: { "accept-encoding": MCP_DEFAULT_ACCEPT_ENCODING, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "VoxLoom",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (!response.ok) {
    throw new McpServerError("invalid_request", `Dynamic OAuth client registration failed (${response.status}).`);
  }
  const data = (await response.json()) as { client_id?: unknown };
  if (typeof data.client_id !== "string" || data.client_id.trim() === "") {
    throw new McpServerError("invalid_request", "Dynamic OAuth registration returned no client_id.");
  }
  return data.client_id.trim();
}

/**
 * Ephemeral localhost (`127.0.0.1:<port>`) PKCE OAuth listener for personal MCP servers.
 * Authorization codes and token exchanges stay strictly inside VoxLoom backend and never cross into chat or renderer.
 */
export class McpOAuthLoopbackManager {
  readonly #flows = new Map<string, FlowEntry>();
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #serviceOptions: McpServiceOptions;

  constructor(options: { now?: () => number; ttlMs?: number; service?: McpServiceOptions } = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#serviceOptions = options.service ?? {};
  }

  #key(principal: string, serverId: string): string {
    return `${principal}\0${serverId}`;
  }

  #prune(): void {
    const now = this.#now();
    for (const entry of this.#flows.values()) {
      if (entry.status === "pending" && now >= entry.expiresAt) {
        entry.status = "expired";
        entry.stopServer(true);
        clearTimeout(entry.timer);
      }
    }
  }

  #stopEntry(entry: FlowEntry, force = false): void {
    clearTimeout(entry.timer);
    entry.stopServer(force);
  }

  async start(input: {
    principal: string;
    serverId: string;
    paths: VoxLoomPaths;
    store: CredentialStore;
    ttlMs?: number;
  }): Promise<LoopbackOAuthStartResult> {
    this.#prune();
    const { principal, serverId, paths, store } = input;
    const config = readSettings(paths).mcpServers.find((item) => item.serverId === serverId);
    if (config === undefined) throw new McpServerError("not_found", `Unknown MCP server: ${serverId}`);
    if (config.transport !== "streamable-http" || config.auth.kind !== "oauth") {
      throw new McpServerError("unsupported", "Only streamable-http OAuth MCP servers support OAuth login.");
    }

    const endpoints = await discoverOAuthEndpoints(
      config.url,
      { resource: config.auth.resource, authorizationServer: config.auth.authorizationServer },
      { ...this.#serviceOptions, beforeRequest: endpointGuard(config, "OAuth") },
    );
    if (endpoints.authorizationEndpoint === undefined) {
      throw new McpServerError("unsupported", "The authorization server publishes no authorization endpoint.");
    }
    if (endpoints.tokenEndpoint === undefined) {
      throw new McpServerError("unsupported", "The authorization server publishes no token endpoint.");
    }
    let authProto: string;
    let tokenProto: string;
    try {
      authProto = new URL(endpoints.authorizationEndpoint).protocol;
      tokenProto = new URL(endpoints.tokenEndpoint).protocol;
    } catch {
      throw new McpServerError("unsupported", "Authorization endpoints must be valid HTTPS URLs.");
    }
    if (authProto !== "https:" || tokenProto !== "https:") {
      throw new McpServerError("unsupported", "OAuth authorizationUrl and token endpoint must use HTTPS.");
    }

    const flowKey = this.#key(principal, serverId);
    const existing = this.#flows.get(flowKey);
    if (existing !== undefined) {
      this.#stopEntry(existing);
      this.#flows.delete(flowKey);
    }

    let pendingPrincipalCount = 0;
    let pendingTotalCount = 0;
    for (const entry of this.#flows.values()) {
      if (entry.status === "pending") {
        pendingTotalCount += 1;
        if (entry.principal === principal) pendingPrincipalCount += 1;
      }
    }
    if (pendingPrincipalCount >= MAX_PER_PRINCIPAL_FLOWS) {
      throw new McpServerError("invalid_request", "Too many pending OAuth flows for this account.");
    }
    if (pendingTotalCount >= MAX_ACTIVE_FLOWS) {
      throw new McpServerError("invalid_request", "Too many concurrent OAuth listeners active.");
    }

    const state = randomBytes(24).toString("hex");
    let server: ReturnType<typeof Bun.serve> | null = null;
    let entryRef: FlowEntry | null = null;

    // Bind ephemeral localhost listener first so exact redirectUri port is known for authorization & token requests.
    let authorizationRequest!: ReturnType<typeof buildAuthorizationUrl>;
    let resolvedRedirectUri = "";
    let resolvedClientId = config.auth.clientId;
    let inflightExchange = false;

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname !== "/oauth/callback") return new Response("Not Found", { status: 404 });
        if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
        const entry = entryRef;
        if (entry === null) return htmlPage("授权失败", "OAuth 会话未就绪。", 400);
        if (this.#now() >= entry.expiresAt) {
          entry.status = "expired";
          this.#stopEntry(entry);
          return htmlPage("授权已过期", "此登录链接已超时，请重新发起授权。", 410);
        }
        const cbError = url.searchParams.get("error");
        const cbErrorDesc = url.searchParams.get("error_description");
        const cbState = url.searchParams.get("state") ?? "";
        if (!constantTimeEqual(cbState, entry.state)) {
          entry.badAttempts += 1;
          if (entry.badAttempts >= MAX_BAD_ATTEMPTS) {
            entry.status = "failed";
            entry.error = "OAuth state verification failed.";
            this.#stopEntry(entry);
          }
          return htmlPage("授权校验失败", "State 参数不匹配。", 400);
        }
        if (cbError !== null && cbError !== "") {
          entry.status = "failed";
          entry.error = (cbErrorDesc && cbErrorDesc.trim() !== "" ? `${cbError}: ${cbErrorDesc}` : cbError).slice(0, 200);
          this.#stopEntry(entry);
          return htmlPage("授权未完成", `授权服务返回错误（${cbError}）。你可以关闭此页面重试。`, 400);
        }
        const code = url.searchParams.get("code")?.trim() ?? "";
        if (code === "" || code.length > 4_096) {
          return htmlPage("授权失败", "缺少有效的授权码。", 400);
        }
        if (inflightExchange || entry.status !== "pending") {
          return htmlPage("授权已处理", "此授权请求正在处理或已完成。", 200);
        }
        inflightExchange = true;
        try {
          const credential = await exchangeAuthorizationCode(
            {
              tokenEndpoint: endpoints.tokenEndpoint!,
              code,
              codeVerifier: authorizationRequest.codeVerifier,
              redirectUri: resolvedRedirectUri,
              clientId: resolvedClientId!,
              resource: endpoints.resource,
            },
            { ...this.#serviceOptions, beforeRequest: endpointGuard(config, "OAuth") },
          );
          store.putMcpCredential(serverId, credential);
          entry.status = "completed";
          this.#stopEntry(entry);
          return htmlPage("授权成功", "已完成 MCP 服务授权，请关闭此页面回到 Flybots。", 200);
        } catch (error) {
          entry.status = "failed";
          if (error instanceof McpError) {
            const safe = error.message.includes(code) ? error.message.split(code).join("[REDACTED]") : error.message;
            entry.error = safe.slice(0, 240);
          } else {
            entry.error = "OAuth token exchange failed.";
          }
          this.#stopEntry(entry);
          return htmlPage("授权交换失败", "交换访问令牌时出错，请关闭此页面后在 Flybots 重试。", 502);
        }
      },
    });

    const port = server.port;
    if (typeof port !== "number" || port <= 0) {
      server.stop(true);
      throw new McpServerError("invalid_request", "Could not allocate loopback OAuth listener port.");
    }
    resolvedRedirectUri = `http://127.0.0.1:${port}/oauth/callback`;

    try {
      if (resolvedClientId === undefined) {
        if (endpoints.registrationEndpoint === undefined) {
          throw new McpServerError("invalid_request", "OAuth server requires clientId (no dynamic client registration endpoint published).");
        }
        resolvedClientId = await registerDynamicClient(endpoints.registrationEndpoint, resolvedRedirectUri, {
          ...this.#serviceOptions,
          beforeRequest: endpointGuard(config, "OAuth"),
        });
      }
      const scopes = config.auth.scopes ?? endpoints.scopesSupported;
      authorizationRequest = buildAuthorizationUrl({
        authorizationEndpoint: endpoints.authorizationEndpoint,
        clientId: resolvedClientId,
        scopes,
        resource: endpoints.resource,
        redirectUri: resolvedRedirectUri,
        state,
      });
      if (new URL(authorizationRequest.url).protocol !== "https:") {
        throw new McpServerError("unsupported", "authorizationUrl must be HTTPS.");
      }
    } catch (error) {
      server.stop(true);
      throw error;
    }

    const ttlMs = input.ttlMs ?? this.#ttlMs;
    const expiresAt = this.#now() + ttlMs;
    const stopServer = (force = false) => {
      try { server?.stop(force); } catch { /* ignore */ }
      server = null;
    };
    const timer = setTimeout(() => {
      if (entryRef !== null && entryRef.status === "pending") {
        entryRef.status = "expired";
        stopServer(true);
      }
    }, ttlMs);
    timer.unref?.();

    const entry: FlowEntry = {
      key: flowKey,
      principal,
      serverId,
      state,
      expiresAt,
      status: "pending",
      badAttempts: 0,
      stopServer,
      timer,
    };
    entryRef = entry;
    this.#flows.set(flowKey, entry);

    return {
      serverId,
      authorizationUrl: authorizationRequest.url,
      state,
      expiresAt,
    };
  }

  /** Simulates/handles callback delivery for a flow without exposing tokens; primarily for tests. */
  callbackUrlFor(principal: string, serverId: string): string | null {
    void principal;
    void serverId;
    return null;
  }

  status(input: { principal: string; serverId: string; paths: VoxLoomPaths; store: CredentialStore }): LoopbackOAuthStatus {
    this.#prune();
    const config = readSettings(input.paths).mcpServers.find((item) => item.serverId === input.serverId);
    if (config === undefined) throw new McpServerError("not_found", `Unknown MCP server: ${input.serverId}`);
    const configured = mcpCredentialView(config, input.store.getMcpCredential(input.serverId)).state === "configured";
    const entry = this.#flows.get(this.#key(input.principal, input.serverId));
    if (entry === undefined) {
      return { serverId: input.serverId, status: configured ? "completed" : "none", configured };
    }
    return {
      serverId: input.serverId,
      status: entry.status,
      configured,
      ...(entry.status === "pending" ? { expiresAt: entry.expiresAt } : {}),
      ...(entry.error === undefined ? {} : { error: entry.error }),
    };
  }

  close(): void {
    for (const entry of this.#flows.values()) {
      if (entry.status === "pending") entry.status = "expired";
      this.#stopEntry(entry, true);
    }
    this.#flows.clear();
  }
}
