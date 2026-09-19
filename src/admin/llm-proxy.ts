import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { readProvisionsRoot, type ProviderProvision } from "../config/provisions.ts";

export const LLM_PROXY_ENVIRONMENT = Object.freeze({
  url: "VOXLOOM_LLM_PROXY_URL",
  token: "VOXLOOM_LLM_PROXY_TOKEN",
} as const);

export interface LlmProxyHandle {
  readonly url: string;
  issueToken(userId: string): string;
  stop(): Promise<void>;
}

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

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
]);

function forwardHeaders(headers: Headers, upstreamKey: string | null, upstreamValue: string | null): Headers {
  const result = new Headers();
  for (const [name, value] of headers.entries()) {
    if (HOP_BY_HOP.has(name)) continue;
    if (name === "authorization" || name === "x-api-key" || name === "api-key") continue;
    result.set(name, value);
  }
  if (upstreamKey !== null && upstreamValue !== null) result.set(upstreamKey, upstreamValue);
  return result;
}

export function startLlmProxy(root: string): LlmProxyHandle {
  const secret = readSecret(root);
  const tokens = readTokens(root);
  const derive = (userId: string) =>
    createHmac("sha256", secret).update(`${PURPOSE}:${userId}`).digest("hex");

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const match = /^\/p\/([A-Za-z0-9._-]{1,128})(\/.*)?$/.exec(url.pathname);
      if (match === null) return jsonError(404, "Unknown proxy route");
      const providerId = match[1]!;
      const suffix = match[2] ?? "/";
      const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
        ?? request.headers.get("x-api-key");
      const userId = supplied === null || supplied === ""
        ? null
        : Object.entries(tokens).find(([, token]) => equalHex(token, supplied))?.[0] ?? null;
      if (userId === null) return jsonError(401, "Invalid proxy token");
      let provider: ProviderProvision | undefined;
      try {
        provider = readProvisionsRoot(root).providers.find((item) => item.providerId === providerId);
      } catch {
        return jsonError(500, "Platform provisions unavailable");
      }
      if (provider === undefined) return jsonError(404, `Unknown shared provider ${providerId}`);
      const upstream = new URL(`${provider.baseUrl.replace(/\/+$/u, "")}${suffix}${url.search}`);
      if (upstream.protocol !== "https:" && upstream.protocol !== "http:") {
        return jsonError(502, "Unsupported upstream protocol");
      }
      const anthropic = provider.apiFormat === "anthropic";
      const headers = forwardHeaders(
        request.headers,
        anthropic ? "x-api-key" : "authorization",
        anthropic ? provider.apiKey : `Bearer ${provider.apiKey}`,
      );
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
      let response: Response;
      try {
        response = await fetch(upstream, {
          method: request.method,
          headers,
          body,
          redirect: "manual",
        });
      } catch {
        return jsonError(502, `Upstream ${providerId} unreachable`);
      }
      const headersOut = new Headers();
      for (const [name, value] of response.headers.entries()) {
        if (HOP_BY_HOP.has(name)) continue;
        headersOut.set(name, value);
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: headersOut });
    },
  });

  // The proxy rides along with whatever keeps the platform process alive
  // (console, channels); it must never be the only handle pinning the loop.
  server.unref();

  const handle: LlmProxyHandle = {
    url: `http://${server.hostname}:${server.port}`,
    issueToken(userId: string): string {
      const token = tokens[userId] ?? derive(userId);
      if (tokens[userId] !== token) {
        tokens[userId] = token;
        writeTokens(root, tokens);
      }
      return token;
    },
    stop: () => server.stop(true),
  };
  return handle;
}

let singleton: LlmProxyHandle | null = null;

export function ensureLlmProxy(root: string): LlmProxyHandle {
  singleton ??= startLlmProxy(root);
  return singleton;
}
