import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { McpOAuthLoopbackManager } from "../src/mcp/oauth-loopback.ts";
import { addMcpServer } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const PUBLIC_LOOKUP = async () => [{ address: "93.184.216.34", family: 4 }];

function setupFixture(ttlMs = 30_000, authScheme: "https" | "http" = "https") {
  const root = mkdtempSync(join(tmpdir(), "voxloom-oauth-loopback-"));
  const paths = resolvePaths(root);
  const store = CredentialStore.open(paths.credentialsFile);
  let nowMs = 1_700_000_000_000;
  let exchangedCode: string | null = null;

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/.well-known/oauth-authorization-server")) {
      return new Response(JSON.stringify({
        issuer: `${authScheme}://127.0.0.1`,
        authorization_endpoint: `${authScheme}://127.0.0.1/oauth/authorize`,
        token_endpoint: `${authScheme}://127.0.0.1/oauth/token`,
        scopes_supported: ["read", "write"],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/.well-known/oauth-protected-resource")) {
      return new Response(JSON.stringify({
        resource: "https://127.0.0.1/mcp",
        authorization_servers: ["https://127.0.0.1"],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "https://127.0.0.1/oauth/token") {
      const raw = typeof init?.body === "string" ? init.body : "";
      const form = new URLSearchParams(raw);
      exchangedCode = form.get("code");
      if (exchangedCode === "bad-code") {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "code bad-code expired" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        access_token: "oauth-access-token-secret-9876",
        refresh_token: "oauth-refresh-secret-5432",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "read",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const manager = new McpOAuthLoopbackManager({
    now: () => nowMs,
    ttlMs,
    service: { fetchImpl },
  });
  cleanups.push(async () => {
    await manager.close();
    rmSync(root, { recursive: true, force: true });
  });

  addMcpServer(paths, store, {
    serverId: "oauth-srv",
    label: "OAuth MCP",
    url: "https://127.0.0.1/mcp",
    auth: { kind: "oauth", clientId: "voxloom-app", scopes: ["read"] },
    readOnly: true,
    allowPrivate: true,
  });

  return {
    paths,
    store,
    manager,
    advanceTime: (ms: number) => { nowMs += ms; },
    lastExchangedCode: () => exchangedCode,
  };
}

describe("McpOAuthLoopbackManager", () => {
  test("starts localhost listener, validates state, exchanges PKCE code into CredentialStore, and closes", async () => {
    const f = setupFixture();
    expect(f.manager.status({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store })).toEqual({
      serverId: "oauth-srv",
      status: "none",
      configured: false,
    });

    const started = await f.manager.start({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store });
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.protocol).toBe("https:");
    expect(authUrl.searchParams.get("client_id")).toBe("voxloom-app");
    const redirectUri = authUrl.searchParams.get("redirect_uri")!;
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/u);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    // Wrong state is rejected without marking completed.
    const badRes = await fetch(`${redirectUri}?code=code-1&state=wrong-state`);
    expect(badRes.status).toBe(400);
    expect(f.manager.status({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store }).status).toBe("pending");

    // Correct state completes flow and writes credential only to CredentialStore.
    const okRes = await fetch(`${redirectUri}?code=good-auth-code&state=${encodeURIComponent(started.state)}`);
    expect(okRes.status).toBe(200);
    expect(f.lastExchangedCode()).toBe("good-auth-code");

    const status = f.manager.status({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store });
    expect(status).toMatchObject({ serverId: "oauth-srv", status: "completed", configured: true });
    expect(JSON.stringify(status)).not.toContain("oauth-access-token-secret-9876");

    const cred = f.store.getMcpCredential("oauth-srv");
    expect(cred?.kind).toBe("oauth");
    if (cred?.kind === "oauth") {
      expect(cred.accessToken).toBe("oauth-access-token-secret-9876");
      expect(cred.refreshToken).toBe("oauth-refresh-secret-5432");
    }

    // Listener shuts down cleanly once completed.
    await expect(fetch(`${redirectUri}?code=reuse&state=${encodeURIComponent(started.state)}`)).rejects.toThrow();
  });

  test("expires flow after TTL and rejects non-HTTPS auth endpoints", async () => {
    const f = setupFixture(100);
    const started = await f.manager.start({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store });
    const redirectUri = new URL(started.authorizationUrl).searchParams.get("redirect_uri")!;
    f.advanceTime(1000);

    const expiredRes = await fetch(`${redirectUri}?code=late&state=${encodeURIComponent(started.state)}`);
    expect(expiredRes.status).toBe(410);
    expect(f.manager.status({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store }).status).toBe("expired");

    const badHttps = setupFixture(100, "http");
    await expect(badHttps.manager.start({ principal: "alice", serverId: "oauth-srv", paths: badHttps.paths, store: badHttps.store })).rejects.toThrow(/HTTPS/u);
  });

  test("redacts authorization code from failed token exchange error message", async () => {
    const f = setupFixture();
    const started = await f.manager.start({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store });
    const redirectUri = new URL(started.authorizationUrl).searchParams.get("redirect_uri")!;
    const res = await fetch(`${redirectUri}?code=bad-code&state=${encodeURIComponent(started.state)}`);
    expect(res.status).toBe(502);
    const status = f.manager.status({ principal: "alice", serverId: "oauth-srv", paths: f.paths, store: f.store });
    expect(status.status).toBe("failed");
    expect(status.error).not.toContain("bad-code");
  });
});
