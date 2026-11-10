import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as runtimeCore from "@aerie/agent-core";

import {
  createKnowledgeProvisionIssuer,
  ensureKnowLoomTenant,
  issueKnowLoomTenantToken,
  revokeKnowLoomTenantToken,
  stopKnowLoomTenant,
  type KnowledgeProvisionIssuer,
  type KnowledgeTokenAuthority,
} from "../src/knowledge/supervise-client.ts";
import type { KnowledgeProvisionSource } from "../src/knowledge/knowledge-provision-source.ts";

const previousUrl = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
const previousToken = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;

afterEach(() => {
  if (previousUrl === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = previousUrl;
  if (previousToken === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
  else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = previousToken;
});

test("ensure posts to loopback supervise without returning the tenant token", async () => {
  const seen: { path: string; token: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({
        path: new URL(request.url).pathname,
        token: request.headers.get("x-knowloom-supervise-token"),
      });
      return Response.json({ url: "http://127.0.0.1:9/mcp/" });
    },
  });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = `http://127.0.0.1:${server.port}`;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  try {
    await ensureKnowLoomTenant("11111111-1111-4111-8111-111111111111");
    expect(seen).toEqual([{
      path: "/v1/tenants/11111111-1111-4111-8111-111111111111/ensure",
      token: "t".repeat(32),
    }]);
  } finally {
    server.stop(true);
  }
});

test("ensure ignores a non-loopback supervise URL", async () => {
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = "http://10.0.0.8:8110";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  await ensureKnowLoomTenant("11111111-1111-4111-8111-111111111111");
});

const accountId = "11111111-1111-4111-8111-111111111111";

test("concurrent ensures for an account share one supervisor request", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    requests += 1;
    entered.resolve();
    await release.promise;
    return new Response(null, { status: 204 });
  } });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = server.url.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  const pending = Array.from({ length: 8 }, () => ensureKnowLoomTenant(accountId));
  try {
    await entered.promise;
    await Bun.sleep(30);
    expect(requests).toBe(1);
  } finally {
    release.resolve();
    await Promise.all(pending);
    server.stop(true);
  }
});

test("supervisor redirects never forward the supervisor token", async () => {
  const forwarded: string[] = [];
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    forwarded.push(request.headers.get("x-knowloom-supervise-token") ?? "missing");
    return new Response(null, { status: 204 });
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect(target.url.href, 307) });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = server.url.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  try {
    await ensureKnowLoomTenant(accountId);
    expect(forwarded).toEqual([]);
  } finally { server.stop(true); target.stop(true); }
});

test("transport errors do not expose request credentials", async () => {
  const secret = "private-supervisor-token";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = "http://127.0.0.1:8110";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = secret;
  const transport = spyOn(runtimeCore, "fetchDirectLoopback").mockRejectedValue(new Error(`request failed with ${secret}`));
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await ensureKnowLoomTenant(accountId);
    expect(warnings.mock.calls.flat().join("")).not.toContain(secret);
  } finally { transport.mockRestore(); warnings.mockRestore(); }
});

test("stop rejects malformed tenant identifiers before making a request", async () => {
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = "http://127.0.0.1:8110";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  const transport = spyOn(runtimeCore, "fetchDirectLoopback").mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await stopKnowLoomTenant("../../admin");
    expect(transport).not.toHaveBeenCalled();
  } finally { transport.mockRestore(); }
});

test("a stalled supervisor request ends at the five-second deadline", async () => {
  const release = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    await release.promise;
    return new Response(null, { status: 204 });
  } });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = server.url.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  const setTimeout = globalThis.setTimeout;
  let deadline = 0;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign((...args: Parameters<typeof setTimeout>) => {
    if (args[1] === 5_000) { deadline = args[1]; return setTimeout(args[0], 20); }
    return setTimeout(...args);
  }, { __promisify__: setTimeout.__promisify__ }));
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await ensureKnowLoomTenant(accountId);
    expect(deadline).toBe(5_000);
    expect(warnings.mock.calls.flat().join("")).toContain("request timed out");
  } finally { release.resolve(); clock.mockRestore(); warnings.mockRestore(); server.stop(true); }
});

test("loopback supervisor credentials bypass inherited HTTP proxies", async () => {
  let supervisorCalls = 0;
  const proxyTokens: Array<string | null> = [];
  const supervisor = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    supervisorCalls += 1;
    return new Response(null, { status: 204 });
  } });
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    proxyTokens.push(request.headers.get("x-knowloom-supervise-token"));
    return new Response(null, { status: 204 });
  } });
  try {
    const modulePath = new URL("../src/knowledge/supervise-client.ts", import.meta.url).pathname;
    const child = Bun.spawn({
      cmd: [process.execPath, "--eval", `import { ensureKnowLoomTenant } from ${JSON.stringify(modulePath)}; await ensureKnowLoomTenant(${JSON.stringify(accountId)});`],
      env: {
        ...process.env,
        HTTP_PROXY: proxy.url.origin, HTTPS_PROXY: proxy.url.origin, ALL_PROXY: proxy.url.origin,
        http_proxy: proxy.url.origin, https_proxy: proxy.url.origin, all_proxy: proxy.url.origin,
        NO_PROXY: "", no_proxy: "",
        VOXLOOM_KNOWLOOM_SUPERVISE_URL: supervisor.url.origin,
        VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN: "private-supervisor-proxy-regression",
      },
      stdout: "ignore", stderr: "ignore",
    });
    expect(await child.exited).toBe(0);
    expect(proxyTokens).toEqual([]);
    expect(supervisorCalls).toBe(1);
  } finally { supervisor.stop(true); proxy.stop(true); }
});

type TestSource = KnowledgeProvisionSource;
type TestAuthority = KnowledgeTokenAuthority;

function newIssuer(): KnowledgeProvisionIssuer {
  return createKnowledgeProvisionIssuer();
}

function authorityPayload(origin: string, source: TestSource, authorityId = "authority-1") {
  return {
    schema: "knowloom.token-authority.v1",
    source,
    issuer: origin,
    mcp_url: `${origin}/mcp`,
    authority_id: authorityId,
    restricted_tokens: true,
  };
}

function testAuthority(origin: string, source: TestSource = { kind: "platform" }): TestAuthority {
  return { source, authorityId: "authority-1", issuerOrigin: origin, mcpUrl: `${origin}/mcp/` };
}

function configureSupervisor(origin: string): void {
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "s".repeat(32);
}

test("describe reads platform authority and normalizes its MCP endpoint and supervisor origin", async () => {
  const seen: Array<{ method: string; path: string; token: string | null }> = [];
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request): Response {
    const url = new URL(request.url);
    seen.push({ method: request.method, path: url.pathname, token: request.headers.get("x-knowloom-supervise-token") });
    return Response.json(authorityPayload(server.url.origin, { kind: "platform" }, "platform-authority"));
  } });
  configureSupervisor(`${server.url.origin}/ignored/supervisor/path`);
  try {
    await expect(newIssuer().describe({ kind: "platform" })).resolves.toEqual({
      source: { kind: "platform" },
      authorityId: "platform-authority",
      issuerOrigin: server.url.origin,
      mcpUrl: `${server.url.origin}/mcp/`,
    });
    expect(seen).toEqual([{ method: "GET", path: "/v1/platform/authority", token: "s".repeat(32) }]);
  } finally { server.stop(true); }
});

test("describe reads an existing tenant authority without starting the tenant", async () => {
  const paths: string[] = [];
  const source = { kind: "account", accountId } as const;
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request): Response {
    paths.push(new URL(request.url).pathname);
    return Response.json(authorityPayload(server.url.origin, source, "tenant-authority"));
  } });
  configureSupervisor(server.url.origin);
  try {
    await expect(newIssuer().describe(source)).resolves.toMatchObject({
      source,
      authorityId: "tenant-authority",
      issuerOrigin: server.url.origin,
      mcpUrl: `${server.url.origin}/mcp/`,
    });
    expect(paths).toEqual([`/v1/tenants/${accountId}/authority`]);
  } finally { server.stop(true); }
});

test("describe rejects malformed schemas, source mismatches, endpoints and authority identities", async () => {
  const source = { kind: "account", accountId } as const;
  const invalidPayloads = (origin: string) => [
    { ...authorityPayload(origin, source), schema: "knowloom.token-authority.v0" },
    { ...authorityPayload(origin, source), source: { kind: "platform" } },
    { ...authorityPayload(origin, source), mcp_url: "https://example.test/mcp" },
    { ...authorityPayload(origin, source), mcp_url: `${origin}/not-mcp` },
    { ...authorityPayload(origin, source), authority_id: "" },
    { ...authorityPayload(origin, source), restricted_tokens: false },
    { ...authorityPayload(origin, source), extra: "not-strict" },
  ];
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(): Response {
    const payload = invalidPayloads(server.url.origin)[requests++] ?? authorityPayload(server.url.origin, source);
    return Response.json(payload);
  } });
  let requests = 0;
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    for (let index = 0; index < 7; index += 1) {
      expect(await newIssuer().describe(source), `invalid authority response ${index}`).toBeNull();
    }
    expect(requests).toBe(7);
  } finally { warnings.mockRestore(); server.stop(true); }
});

test("inspect returns the upstream token digest and KB allowlist", async () => {
  const token = "restricted-token-for-metadata";
  const digest = createHash("sha256").update(token).digest("hex");
  const seen: Array<{ path: string; authorityId: string | null }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    seen.push({ path: url.pathname, authorityId: url.searchParams.get("authority_id") });
    return Response.json({ authority_id: "authority-1", principal: "agent:one", kb_ids: ["kb-a", "kb_b"], token_sha256: digest });
  } });
  configureSupervisor(server.url.origin);
  try {
    const result = await newIssuer().inspect(testAuthority(server.url.origin), "agent:one");
    expect(result).toEqual({ status: "found", tokenDigest: digest, kbIds: ["kb-a", "kb_b"] });
    expect(seen).toEqual([{ path: "/v1/platform/tokens/agent%3Aone/metadata", authorityId: "authority-1" }]);
  } finally { server.stop(true); }
});

test("inspect and revoke reject invalid principals before platform or account HTTP requests", async () => {
  configureSupervisor("http://127.0.0.1:8110");
  const transport = spyOn(runtimeCore, "fetchDirectLoopback").mockResolvedValue(new Response(null, { status: 404 }));
  const invalid = ["", ".", "..", "/", "../agent", "agent/other", "agent other", "agent:other@", "é", "a".repeat(201)];
  try {
    const issuer = newIssuer();
    for (const source of [{ kind: "platform" }, { kind: "account", accountId }] as const) {
      const authority = testAuthority("http://127.0.0.1:8110", source);
      for (const principal of invalid) {
        expect(await issuer.inspect(authority, principal), `inspect ${source.kind} ${JSON.stringify(principal)}`).toEqual({ status: "unavailable" });
        expect(await issuer.revoke(authority, principal), `revoke ${source.kind} ${JSON.stringify(principal)}`).toBe("unavailable");
      }
      expect(await issuer.issue(authority, "../agent", ["kb"])).toBeNull();
    }
    expect(transport).not.toHaveBeenCalled();
  } finally { transport.mockRestore(); }
});

test("current voxloom principals and the 200-character upstream boundary remain valid", async () => {
  const digest = "a".repeat(64);
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const principal = decodeURIComponent(new URL(request.url).pathname.split("/").at(-2) ?? "");
    seen.push(principal);
    return Response.json({ authority_id: "authority-1", principal, kb_ids: ["kb"], token_sha256: digest });
  } });
  configureSupervisor(server.url.origin);
  try {
    const issuer = newIssuer();
    const authority = testAuthority(server.url.origin);
    for (const principal of [
      `voxloom:${accountId}:knowledge-1`,
      `voxloom:${accountId}:knowledge-1:issuance_1.2`,
      "voxloom:share:share_1",
      "a".repeat(200),
    ]) {
      expect(await issuer.inspect(authority, principal), principal).toEqual({ status: "found", tokenDigest: digest, kbIds: ["kb"] });
    }
    expect(seen).toHaveLength(4);
  } finally { server.stop(true); }
});

test("inspect distinguishes absent metadata from unavailable or invalid metadata", async () => {
  const digest = "a".repeat(64);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const principal = decodeURIComponent(new URL(request.url).pathname.split("/").at(-2) ?? "");
    if (principal === "absent") return new Response(null, { status: 404 });
    if (principal === "down") return Response.json({ error: "down" }, { status: 503 });
    const bodies: Record<string, unknown> = {
      authority: { authority_id: "other", principal, kb_ids: ["kb"], token_sha256: digest },
      principal: { authority_id: "authority-1", principal: "someone-else", kb_ids: ["kb"], token_sha256: digest },
      digest: { authority_id: "authority-1", principal, kb_ids: ["kb"], token_sha256: "not-a-digest" },
      wildcard: { authority_id: "authority-1", principal, kb_ids: ["*"], token_sha256: digest },
      extra: { authority_id: "authority-1", principal, kb_ids: ["kb"], token_sha256: digest, token: "must-not-be-here" },
    };
    return Response.json(bodies[principal] ?? { authority_id: "authority-1", principal, kb_ids: ["kb"], token_sha256: digest });
  } });
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const issuer = newIssuer();
    const authority = testAuthority(server.url.origin);
    expect(await issuer.inspect(authority, "absent")).toEqual({ status: "absent" });
    expect(await issuer.inspect(authority, "down")).toEqual({ status: "unavailable" });
    for (const principal of ["authority", "principal", "digest", "wildcard", "extra"]) {
      expect(await issuer.inspect(authority, principal), principal).toEqual({ status: "unavailable" });
    }
  } finally { warnings.mockRestore(); server.stop(true); }
});

test("an empty platform registry supports first issuance and then exposes only its digest", async () => {
  const registry = new Map<string, { token: string; kbIds: string[] }>();
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === "GET" ? null : await request.json();
    requests.push({ method: request.method, path: url.pathname, body });
    if (request.method === "GET") {
      const held = registry.get("agent:first");
      if (!held) return new Response(null, { status: 404 });
      return Response.json({
        authority_id: "authority-1",
        principal: "agent:first",
        kb_ids: held.kbIds,
        token_sha256: createHash("sha256").update(held.token).digest("hex"),
      });
    }
    const input = body as { principal: string; kb_ids: string[]; expected_authority_id: string };
    const token = `restricted-${registry.size + 1}-${"r".repeat(32)}`;
    registry.set(input.principal, { token, kbIds: input.kb_ids });
    return Response.json({ token, principal: input.principal, authority_id: "authority-1", kb_ids: input.kb_ids }, { status: 201 });
  } });
  configureSupervisor(server.url.origin);
  try {
    const issuer = newIssuer();
    const authority = testAuthority(server.url.origin);
    expect(await issuer.inspect(authority, "agent:first")).toEqual({ status: "absent" });
    const issued = await issuer.issue(authority, "agent:first", ["kb-one", "kb_two"]);
    expect(issued).toBe(`restricted-1-${"r".repeat(32)}`);
    expect(await issuer.inspect(authority, "agent:first")).toEqual({
      status: "found",
      tokenDigest: createHash("sha256").update(issued!).digest("hex"),
      kbIds: ["kb-one", "kb_two"],
    });
    expect(requests[1]).toEqual({
      method: "POST",
      path: "/v1/platform/tokens",
      body: { principal: "agent:first", kb_ids: ["kb-one", "kb_two"], expected_authority_id: "authority-1" },
    });
  } finally { server.stop(true); }
});

test("platform issuance requires the exact returned KB allowlist", async () => {
  const responses = [
    { token: "missing-kbs", principal: "agent:platform", authority_id: "authority-1" },
    { token: "platform-restricted-token", principal: "agent:platform", authority_id: "authority-1", kb_ids: ["kb"] },
    { token: "wrong-kbs", principal: "agent:platform", authority_id: "authority-1", kb_ids: ["other"] },
  ];
  let responseIndex = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json(responses[responseIndex++] ?? responses[0], { status: 201 });
  } });
  configureSupervisor(server.url.origin);
  try {
    const issuer = newIssuer();
    const authority = testAuthority(server.url.origin);
    expect(await issuer.issue(authority, "agent:platform", ["kb"])).toBeNull();
    expect(await issuer.issue(authority, "agent:platform", ["kb"])).toBe("platform-restricted-token");
    expect(await issuer.issue(authority, "agent:platform", ["kb"])).toBeNull();
  } finally { server.stop(true); }
});

test("new tenant issuance accepts the real response shape and validates its principal and KB allowlist", async () => {
  let body: unknown;
  const source = { kind: "account", accountId } as const;
  const responses = [
    { token: "tenant-restricted-token", principal: "agent:tenant", kb_ids: ["kb"] },
    { token: "wrong-principal", principal: "agent:other", kb_ids: ["kb"] },
    { token: "wrong-kbs", principal: "agent:tenant", kb_ids: ["other"] },
    { token: "invented-authority", principal: "agent:tenant", kb_ids: ["kb"], authority_id: "authority-1" },
  ];
  let responseIndex = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    body = await request.json();
    return Response.json(responses[responseIndex++] ?? responses[0], { status: 201 });
  } });
  configureSupervisor(server.url.origin);
  try {
    const issuer = newIssuer();
    const authority = testAuthority(server.url.origin, source);
    expect(await issuer.issue(authority, "agent:tenant", ["kb"])).toBe("tenant-restricted-token");
    expect(body).toEqual({ principal: "agent:tenant", kb_ids: ["kb"], expected_authority_id: "authority-1" });
    for (let index = 1; index < responses.length; index += 1) {
      expect(await issuer.issue(authority, "agent:tenant", ["kb"])).toBeNull();
    }
  } finally { server.stop(true); }
});

test("issue never converts null or malformed token responses into a platform credential", async () => {
  const bodies = [
    { token: null, principal: "agent", authority_id: "authority-1" },
    { token: "restricted", principal: "other", authority_id: "authority-1" },
    { token: "restricted", principal: "agent", authority_id: "other" },
    { token: "restricted", principal: "agent", authority_id: "authority-1", extra: true },
  ];
  let request = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json(bodies[request++] ?? bodies[0], { status: 201 });
  } });
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const issuer = newIssuer();
    for (let index = 0; index < bodies.length; index += 1) {
      expect(await issuer.issue(testAuthority(server.url.origin), "agent", ["kb"])).toBeNull();
    }
  } finally { warnings.mockRestore(); server.stop(true); }
});

test("conditional revoke distinguishes revoked, absent, authority drift and unavailable using only the authority query", async () => {
  const requests: Array<{ authorityId: string | null; body: string }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const principal = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    requests.push({ authorityId: url.searchParams.get("authority_id"), body: await request.text() });
    if (principal === "absent") return new Response(null, { status: 404 });
    if (principal === "drift") return Response.json({ error: "authority drift" }, { status: 409 });
    if (principal === "down") return Response.json({ error: "down" }, { status: 503 });
    return Response.json({ revoked: true, authority_id: "authority-1" });
  } });
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const issuer = newIssuer();
    const authority = testAuthority(server.url.origin);
    expect(await issuer.revoke(authority, "revoked")).toBe("revoked");
    expect(await issuer.revoke(authority, "absent")).toBe("absent");
    expect(await issuer.revoke(authority, "drift")).toBe("drift");
    expect(await issuer.revoke(authority, "down")).toBe("unavailable");
    expect(requests).toEqual(Array.from({ length: 4 }, () => ({ authorityId: "authority-1", body: "" })));
  } finally { warnings.mockRestore(); server.stop(true); }
});

test("tenant conditional revoke keeps the legacy path, uses a query precondition and accepts the real response", async () => {
  let seen: { authorityId: string | null; body: string } | undefined;
  const source = { kind: "account", accountId } as const;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    expect(url.pathname).toBe(`/v1/tenants/${accountId}/tokens/agent%3Atenant`);
    seen = { authorityId: url.searchParams.get("authority_id"), body: await request.text() };
    return Response.json({ revoked: true });
  } });
  configureSupervisor(server.url.origin);
  try {
    expect(await newIssuer().revoke(testAuthority(server.url.origin, source), "agent:tenant")).toBe("revoked");
    expect(seen).toEqual({ authorityId: "authority-1", body: "" });
  } finally { server.stop(true); }
});

test("tenant conditional revoke does not invent or require an authority response field", async () => {
  const source = { kind: "account", accountId } as const;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json({ revoked: true, authority_id: "authority-1" });
  } });
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await newIssuer().revoke(testAuthority(server.url.origin, source), "agent:tenant")).toBe("unavailable");
  } finally { warnings.mockRestore(); server.stop(true); }
});

test("a successful revoke with the wrong authority is not accepted", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ revoked: true, authority_id: "other" }) });
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await newIssuer().revoke(testAuthority(server.url.origin), "agent")).toBe("unavailable");
  } finally { warnings.mockRestore(); server.stop(true); }
});

test("new authority reads do not follow redirects or forward the supervisor credential", async () => {
  const forwarded: Array<string | null> = [];
  const target: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request): Response {
    forwarded.push(request.headers.get("x-knowloom-supervise-token"));
    return Response.json(authorityPayload(target.url.origin, { kind: "platform" }));
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect(target.url.href, 307) });
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await newIssuer().describe({ kind: "platform" })).toBeNull();
    expect(forwarded).toEqual([]);
  } finally { warnings.mockRestore(); server.stop(true); target.stop(true); }
});

test("new authority reads enforce the existing five-second deadline", async () => {
  const release = Promise.withResolvers<void>();
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(): Promise<Response> {
    await release.promise;
    return Response.json(authorityPayload(server.url.origin, { kind: "platform" }));
  } });
  configureSupervisor(server.url.origin);
  const originalSetTimeout = globalThis.setTimeout;
  let deadline = 0;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign((...args: Parameters<typeof setTimeout>) => {
    if (args[1] === 5_000) { deadline = args[1]; return originalSetTimeout(args[0], 20); }
    return originalSetTimeout(...args);
  }, { __promisify__: originalSetTimeout.__promisify__ }));
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await newIssuer().describe({ kind: "platform" })).toBeNull();
    expect(deadline).toBe(5_000);
    expect(warnings.mock.calls.flat().join("")).toContain("request timed out");
  } finally { release.resolve(); clock.mockRestore(); warnings.mockRestore(); server.stop(true); }
});

test("unauthenticated and unconfigured supervisors are unavailable rather than successful", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "unauthenticated" }, { status: 401 }) });
  configureSupervisor(server.url.origin);
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await newIssuer().describe({ kind: "platform" })).toBeNull();
    delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
    expect(await newIssuer().describe({ kind: "platform" })).toBeNull();
  } finally { warnings.mockRestore(); server.stop(true); }
});

test("legacy tenant token calls retain their old request and response compatibility", async () => {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = request.method === "DELETE" ? null : await request.json();
    seen.push({ method: request.method, path: new URL(request.url).pathname, body });
    if (request.method === "DELETE") return new Response(null, { status: 404 });
    return Response.json({ token: "legacy-tenant-token" }, { status: 201 });
  } });
  configureSupervisor(server.url.origin);
  try {
    expect(await issueKnowLoomTenantToken(accountId, "legacy:principal", ["kb"])).toBe("legacy-tenant-token");
    expect(await revokeKnowLoomTenantToken(accountId, "legacy:principal")).toBe(true);
    expect(seen).toEqual([
      { method: "POST", path: `/v1/tenants/${accountId}/tokens`, body: { principal: "legacy:principal", kb_ids: ["kb"] } },
      { method: "DELETE", path: `/v1/tenants/${accountId}/tokens/legacy%3Aprincipal`, body: null },
    ]);
  } finally { server.stop(true); }
});
