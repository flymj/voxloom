import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { McpError } from "../src/mcp/client.ts";
import {
  buildAuthorizationUrl,
  credentialTokenProvider,
  discoverAuthorizationServer,
  discoverOAuthEndpoints,
  discoverProtectedResource,
  exchangeAuthorizationCode,
  extractCredential,
  headlessCodeExchange,
  parseAuthorizationInput,
  refreshAccessToken,
} from "../src/mcp/oauth.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer, type MockMcpServer } from "./fixtures/mcp-server.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function mock(options: Parameters<typeof startMockMcpServer>[0] = {}): MockMcpServer {
  const server = startMockMcpServer(options);
  cleanup.push(() => server.stop());
  return server;
}

function store(): CredentialStore {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-oauth-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return CredentialStore.open(resolvePaths(dir).credentialsFile);
}

test("discovers protected-resource and authorization-server metadata", async () => {
  const server = mock();
  const resource = await discoverProtectedResource(server.url);
  expect(resource.authorizationServers).toEqual([`${server.origin}/`]);
  expect(resource.scopesSupported).toEqual(["read"]);
  const viaChallenge = await discoverProtectedResource(server.url, { metadataUrl: `${server.origin}/.well-known/oauth-protected-resource` });
  expect(viaChallenge.metadataUrl).toBe(`${server.origin}/.well-known/oauth-protected-resource`);
  const metadata = await discoverAuthorizationServer(resource.authorizationServers[0]!);
  expect(metadata.tokenEndpoint).toBe(`${server.origin}/oauth2/token`);
  expect(metadata.authorizationEndpoint).toBe(`${server.origin}/oauth2/authorize`);
  expect(metadata.revocationEndpoint).toBe(`${server.origin}/oauth2/revoke`);
  const endpoints = await discoverOAuthEndpoints(server.url, {});
  expect(endpoints.tokenEndpoint).toBe(`${server.origin}/oauth2/token`);
  const hinted = await discoverOAuthEndpoints(server.url, { authorizationServer: server.origin });
  expect(hinted.tokenEndpoint).toBe(`${server.origin}/oauth2/token`);
  await expect(discoverAuthorizationServer("https://auth.example.com", { fetchImpl: async () => new Response("{}", { status: 404 }) })).rejects.toBeInstanceOf(McpError);
});

test("refresh grant is form-encoded, rotates tokens and keeps the old refresh token when not rotated", async () => {
  const server = mock({ expiresIn: 120 });
  const now = 1_000_000;
  const rotated = await refreshAccessToken(
    { tokenEndpoint: `${server.origin}/oauth2/token`, refreshToken: server.refreshToken, clientId: "cid" },
    { now: () => now },
  );
  expect(rotated).toMatchObject({ kind: "oauth", accessToken: server.accessToken, refreshToken: server.refreshToken, expiresAt: now + 120_000 });
  const call = server.calls.find((item) => item.path === "/oauth2/token")!;
  expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  expect(call.body).toEqual({ grant_type: "refresh_token", refresh_token: "rt-initial-token", client_id: "cid" });

  const sameRefresh = await refreshAccessToken({ tokenEndpoint: "https://auth.example.com/token", refreshToken: "keep-this-refresh" }, {
    fetchImpl: async () => new Response(JSON.stringify({ access_token: "brand-new-access" }), { headers: { "content-type": "application/json" } }),
  });
  expect(sameRefresh).toMatchObject({ kind: "oauth", accessToken: "brand-new-access", refreshToken: "keep-this-refresh" });

  const error = await refreshAccessToken({ tokenEndpoint: `${server.origin}/oauth2/token`, refreshToken: "stale-refresh-token" }).then(() => null, (e: unknown) => e as McpError);
  expect(error?.code).toBe("unauthorized");
  expect(error?.message).not.toContain("stale-refresh-token");
});

test("OAuth discovery honors beforeRequest before any metadata or token request", async () => {
  let fetched = false;
  await expect(discoverOAuthEndpoints("https://public.example/mcp", { authorizationServer: "http://169.254.169.254" }, {
    fetchImpl: async () => { fetched = true; return Response.json({}); },
    beforeRequest: async url => { if (url.includes("169.254.169.254")) throw new McpError("unreachable", "blocked"); },
  })).rejects.toBeInstanceOf(McpError);
  expect(fetched).toBe(false);
});

test("authorization URL uses PKCE S256 and the code exchange sends the verifier", async () => {
  const server = mock();
  const request = buildAuthorizationUrl({
    authorizationEndpoint: `${server.origin}/oauth2/authorize`,
    clientId: "cid",
    scopes: ["read", "trade"],
    resource: server.url,
  });
  const url = new URL(request.url);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(request.codeVerifier).digest("base64url"));
  expect(url.searchParams.get("scope")).toBe("read trade");
  expect(url.searchParams.get("state")).toBe(request.state);
  expect(url.searchParams.get("resource")).toBe(server.url);
  expect(request.codeVerifier.length).toBeGreaterThanOrEqual(43);

  const credential = await exchangeAuthorizationCode({ tokenEndpoint: `${server.origin}/oauth2/token`, clientId: "cid", code: "ONE-TIME-CODE", codeVerifier: request.codeVerifier });
  expect(credential.accessToken).toBe(server.accessToken);
  expect(server.calls.find((call) => call.path === "/oauth2/token")?.body).toMatchObject({ grant_type: "authorization_code", code_verifier: request.codeVerifier });

  expect(parseAuthorizationInput("  plain-code ")).toBe("plain-code");
  expect(parseAuthorizationInput(`http://127.0.0.1:8976/callback?code=abc&state=${request.state}`, request.state)).toBe("abc");
  expect(() => parseAuthorizationInput("http://127.0.0.1:8976/callback?code=abc&state=other", request.state)).toThrow();
  expect(() => parseAuthorizationInput("")).toThrow();
});

test("headless exchange accepts structuredContent and JSON text, and rejects other shapes", async () => {
  for (const authenticateAsText of [false, true]) {
    const server = mock({ authenticateAsText });
    const credential = await headlessCodeExchange({
      endpoint: server.agentUrl,
      tool: "authenticate",
      codeArgument: "code",
      code: "ONE-TIME-CODE",
      headers: { "x-example-mode": "demo" },
    }, { now: () => 5_000 });
    expect(credential).toMatchObject({ kind: "oauth", accessToken: server.accessToken, refreshToken: server.refreshToken, expiresAt: 5_000 + 3_600_000 });
    expect(server.calls.filter((call) => call.path === "/agent").every((call) => call.headers.authorization === undefined)).toBe(true);
    expect(server.rpcCalls("initialize")).toHaveLength(1);
    expect(server.calls.find((call) => call.tool === "authenticate")?.body).toMatchObject({ params: { name: "authenticate", arguments: { code: "ONE-TIME-CODE" } } });
  }

  const server = mock();
  const bad = await headlessCodeExchange({ endpoint: server.agentUrl, tool: "authenticate", codeArgument: "code", code: "WRONG-CODE" }).then(() => null, (e: unknown) => e as McpError);
  expect(bad?.code).toBe("tool_error");
  const wrongArgument = await headlessCodeExchange({ endpoint: server.agentUrl, tool: "authenticate", codeArgument: "otp", code: "ONE-TIME-CODE" }).then(() => null, (e: unknown) => e as McpError);
  expect(wrongArgument?.code).toBe("tool_error");
  const noToken = await headlessCodeExchange({ endpoint: server.agentUrl, tool: "tools-without-token", codeArgument: "code", code: "ONE-TIME-CODE" }).then(() => null, (e: unknown) => e as McpError);
  expect(noToken?.code).toBe("protocol_error");

  const echoing = await headlessCodeExchange({
    endpoint: "https://auth.example.com/agent",
    tool: "authenticate",
    codeArgument: "code",
    code: "SECRET-ONE-TIME",
  }, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize" ? {} : { content: [{ type: "text", text: "no credentials here" }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "content-type": "application/json" } });
    },
  }).then(() => null, (e: unknown) => e as McpError);
  expect(echoing?.code).toBe("invalid_response");
  expect(echoing?.message).not.toContain("SECRET-ONE-TIME");
});

test("extractCredential key variants", () => {
  expect(extractCredential({ token: "plain-token-1", expiresAt: 2_000_000_000 })).toMatchObject({ kind: "oauth", accessToken: "plain-token-1", expiresAt: 2_000_000_000_000 });
  expect(extractCredential({ accessToken: "camel-token-1", refreshToken: "camel-refresh-1", expiresIn: 10 }, 0)).toMatchObject({ kind: "oauth", accessToken: "camel-token-1", refreshToken: "camel-refresh-1", expiresAt: 10_000 });
  expect(extractCredential({ data: { access_token: "nested-token-1", expires_at: "2030-01-01T00:00:00Z" } })).toMatchObject({ accessToken: "nested-token-1", expiresAt: Date.parse("2030-01-01T00:00:00Z") });
  expect(extractCredential({ message: "hello" })).toBeNull();
  expect(extractCredential({ access_token: "short" })).toBeNull();
  expect(extractCredential(null)).toBeNull();
});

test("token provider refreshes ahead of expiry and persists the rotated credential", async () => {
  const server = mock();
  const credentials = store();
  let clock = 10_000_000;
  credentials.putMcpCredential("m", { kind: "oauth", accessToken: server.accessToken, refreshToken: server.refreshToken, expiresAt: clock + 3_600_000 });
  let resolved = 0;
  const provider = credentialTokenProvider(credentials, "m", {
    now: () => clock,
    clientId: "cid",
    tokenEndpoint: async () => {
      resolved += 1;
      return `${server.origin}/oauth2/token`;
    },
  });
  const original = server.accessToken;
  expect(await provider.header()).toBe(`Bearer ${original}`);
  expect(resolved).toBe(0);
  clock += 3_600_000 - 59_000; // inside the 60 s window
  const refreshed = await provider.header();
  expect(refreshed).toBe(`Bearer ${server.accessToken}`);
  expect(refreshed).not.toBe(`Bearer ${original}`);
  expect(credentials.getMcpCredential("m")).toMatchObject({ accessToken: server.accessToken, refreshToken: server.refreshToken });
  expect(await provider.onUnauthorized?.()).toBe(true);
  expect(resolved).toBe(2);

  credentials.putMcpCredential("bearer", { kind: "bearer", accessToken: "static-bearer-token" });
  const fixed = credentialTokenProvider(credentials, "bearer");
  expect(await fixed.header()).toBe("Bearer static-bearer-token");
  expect(await fixed.onUnauthorized?.()).toBe(false);
  expect(await credentialTokenProvider(credentials, "missing").header()).toBeNull();
});

test("OAuth HTTP requests send gzip, deflate Accept-Encoding without zstd", async () => {
  const seen: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const encoding = req.headers.get("accept-encoding");
      seen.push(encoding);
      if (encoding !== null && /\bzstd\b/iu.test(encoding)) return new Response("zstd unsupported", { status: 502 });
      const url = new URL(req.url);
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] });
      }
      return Response.json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/authorize`,
        token_endpoint: `${url.origin}/token`,
      });
    },
  });
  cleanup.push(() => server.stop(true));
  const endpoints = await discoverOAuthEndpoints(`${server.url}mcp`, {});
  expect(endpoints.tokenEndpoint).toBe(`${server.url}token`);
  expect(seen.length).toBeGreaterThanOrEqual(2);
  for (const encoding of seen) expect(encoding).toBe("gzip, deflate");
});
