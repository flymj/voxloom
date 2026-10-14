import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";

import { MAX_REQUEST_BODY_BYTES, ensureLlmProxy, startLlmProxy, revokeLlmProxyToken } from "../src/admin/llm-proxy.ts";
import { readProvisionsRoot, withProviderProvision, writeProvisionsRoot } from "../src/config/provisions.ts";

const roots: string[] = [];
const servers: Array<{ stop(close?: boolean): Promise<void> }> = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-proxy-"));
  roots.push(root);
  return root;
}

test("standard shared providers reject stale Zen shaping before forwarding", async () => {
  const root = fixture();
  let forwarded = 0;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    forwarded++;
    return Response.json({ ok: true });
  } });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "shared", label: "Shared", baseUrl: upstream.url.origin,
    apiKey: "platform-key", apiFormat: "openai", models: ["free-model"], sharedModels: ["free-model"],
  }));
  const proxy = startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("alice");
  for (const marker of [{ "user-agent": "opencode/old-version" }, { "x-opencode-session": "ses_0000000000000123456789abcd" }]) {
    const response = await fetch(`${proxy.url}/p/shared/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...marker },
      body: JSON.stringify({ model: "free-model", stream: true }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { message: "model_request_profile_mismatch", type: "proxy_error" } });
  }
  expect(forwarded).toBe(0);
});

test("Zen shared requests preserve validated shaping headers and reject stale shaping after a Go switch", async () => {
  const root = fixture();
  const seen: Request[] = [];
  const configure = (baseUrl: string) => writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "renamed", label: "Shared", baseUrl,
    apiKey: "upstream-key", apiFormat: "openai", models: ["free-model"], sharedModels: ["free-model"],
  }));
  configure("https://opencode.ai/zen/v1");
  const proxy = startLlmProxy(root, { fetchImpl: (async (input, init) => {
    seen.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
    return Response.json({ ok: true });
  }) as typeof fetch });
  servers.push(proxy);
  const headers = { authorization: `Bearer ${proxy.issueToken("alice")}`, "content-type": "application/json" };
  const zen = { "user-agent": llmGateway.ZEN_FREE_TIER_USER_AGENT, "x-opencode-session": "ses_0000000000000123456789abcd" };
  const post = (extra: Record<string, string>) => fetch(`${proxy.url}/p/renamed/chat/completions`, {
    method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ model: "free-model", stream: true }),
  });
  for (const extra of [{}, { "user-agent": zen["user-agent"] }, { ...zen, "x-opencode-session": "coding-session-1" }]) {
    const denied = await post(extra);
    expect(denied.status).toBe(409);
  }
  expect(seen).toHaveLength(0);
  expect((await post({ ...zen, "x-secret": "do-not-forward" })).status).toBe(200);
  expect(seen[0]!.url).toBe("https://opencode.ai/zen/v1/chat/completions");
  expect(seen[0]!.headers.get("authorization")).toBe("Bearer upstream-key");
  expect(seen[0]!.headers.get("user-agent")).toBe(zen["user-agent"]);
  expect(seen[0]!.headers.get("x-opencode-session")).toBe(zen["x-opencode-session"]);
  expect(seen[0]!.headers.get("x-secret")).toBeNull();
  configure("https://opencode.ai/zen/go/v1");
  expect((await post(zen)).status).toBe(409);
  expect(seen).toHaveLength(1);
  expect((await post({})).status).toBe(200);
  expect(seen[1]!.url).toBe("https://opencode.ai/zen/go/v1/chat/completions");
  expect(seen[1]!.headers.get("user-agent")).not.toBe(zen["user-agent"]);
  expect(seen[1]!.headers.get("x-opencode-session")).toBeNull();
});

test("private grants capture original profile while allowing same-profile endpoint and credential rotation", async () => {
  const root = fixture();
  const tenantRoot = join(root, "users", "alice");
  mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
  const configure = (baseUrl: string, profile: string, key: string) => {
    writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { owner: { base_url: baseUrl, request_profile: profile, credential_ref: "file:key", api_format: "openai" } },
      catalog: { "owner.free": { provider: "owner", model: "free-model", api_format: "openai" } },
    }));
    writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key }));
  };
  configure("https://opencode.ai/zen/v1", "opencode-zen", "key-one");
  const seen: Request[] = [];
  const proxy = startLlmProxy(root, { fetchImpl: (async (input, init) => {
    seen.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
    return Response.json({ ok: true });
  }) as typeof fetch });
  servers.push(proxy);
  const token = proxy.issueToken("agent-executor");
  const grantId = proxy.grantPrivateModel({
    principal: "agent-executor", route: { tenantRoot, modelId: "owner.free", providerId: "owner", model: "free-model" },
  });
  const post = () => fetch(`${proxy.url}/u/${grantId}/chat/completions`, {
    method: "POST", headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json",
      "user-agent": llmGateway.ZEN_FREE_TIER_USER_AGENT, "x-opencode-session": "ses_0000000000000123456789abcd",
    }, body: JSON.stringify({ model: "free-model", stream: true }),
  });
  expect((await post()).status).toBe(200);
  configure("https://www.opencode.ai/zen/v1", "opencode-zen", "key-two");
  expect((await post()).status).toBe(200);
  expect(seen.map((request) => request.headers.get("authorization"))).toEqual(["Bearer key-one", "Bearer key-two"]);
  expect(seen[1]!.url).toBe("https://www.opencode.ai/zen/v1/chat/completions");
  configure("https://www.opencode.ai/zen/v1", "standard", "key-two");
  const denied = await post();
  expect(denied.status).toBe(409);
  expect(await denied.json()).toEqual({ error: { message: "model_request_profile_mismatch", type: "proxy_error" } });
  expect(seen).toHaveLength(2);
});

for (const [apiFormat, route] of [
  ["openai", "/chat/completions"], ["openai-responses", "/responses"], ["anthropic", "/messages"],
] as const) {
  test(`keyless ${apiFormat} upstream receives no credentials while the proxy still authenticates tenants`, async () => {
    const root = fixture();
    const seen: Array<{ authorization: string | null; apiKey: string | null }> = [];
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      seen.push({ authorization: request.headers.get("authorization"), apiKey: request.headers.get("x-api-key") });
      return Response.json({ ok: true });
    } });
    servers.push(upstream);
    writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
      providerId: "local", label: "Local", baseUrl: upstream.url.origin,
      apiKey: "", apiFormat, models: ["local"], sharedModels: ["local"],
    }));
    const proxy = startLlmProxy(root);
    servers.push(proxy);
    const response = await fetch(`${proxy.url}/p/local${route}`, {
      method: "POST", headers: { authorization: `Bearer ${proxy.issueToken("alice")}`,
        "x-api-key": "must-not-leak", "content-type": "application/json" },
      body: JSON.stringify({ model: "local" }),
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual([{ authorization: null, apiKey: null }]);
    const anonymous = await fetch(`${proxy.url}/p/local${route}`, {
      method: "POST", body: JSON.stringify({ model: "local" }),
    });
    expect(anonymous.status).toBe(401);
    expect(seen).toHaveLength(1);
  });
}

test("proxy swaps account tokens for the platform key and hides upstream details", async () => {
  const root = fixture();
  const seen: Array<{ authorization: string | null; apiKey: string | null; path: string; body: string }> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push({
        authorization: request.headers.get("authorization"),
        apiKey: request.headers.get("x-api-key"),
        path: new URL(request.url).pathname,
        body: await request.text(),
      });
      return Response.json({ ok: true });
    },
  });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "shared",
    label: "Shared",
    baseUrl: `http://${upstream.hostname}:${upstream.port}/v1`,
    apiKey: "sk-platform",
    apiFormat: "openai",
    models: ["gpt-4o"],
    sharedModels: ["gpt-4o"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("alice");

  const response = await fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(seen.length).toBe(1);
  expect(seen[0]!.path).toBe("/v1/chat/completions");
  expect(seen[0]!.authorization).toBe("Bearer sk-platform");
  expect(seen[0]!.body).toContain("gpt-4o");

  const anonymous = await fetch(`${proxy.url}/p/shared/chat/completions`, { method: "POST", body: "{}" });
  expect(anonymous.status).toBe(401);
  const forged = await fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer deadbeef" },
    body: "{}",
  });
  expect(forged.status).toBe(401);
  const unknown = await fetch(`${proxy.url}/p/other/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: "{}",
  });
  expect(unknown.status).toBe(404);
  expect(seen.length).toBe(1);
});

test("anthropic providers receive x-api-key instead of a bearer header", async () => {
  const root = fixture();
  const seen: Array<string | null> = [];
  const keys: Array<string | null> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(request.headers.get("authorization"));
      keys.push(request.headers.get("x-api-key"));
      return Response.json({ ok: true });
    },
  });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "claude",
    label: "Claude",
    baseUrl: `http://${upstream.hostname}:${upstream.port}`,
    apiKey: "sk-ant",
    apiFormat: "anthropic",
    models: ["claude-sonnet"],
    sharedModels: ["claude-sonnet"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("bob");
  const response = await fetch(`${proxy.url}/p/claude/messages`, {
    method: "POST",
    headers: { "x-api-key": token, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet" }),
  });
  expect(response.status).toBe(200);
  expect(seen).toEqual([null]);
  expect(keys).toEqual(["sk-ant"]);
});

test("anthropic relay forwards anthropic-version/beta and defaults a missing version", async () => {
  const root = fixture();
  const seen: Array<{ version: string | null; beta: string | null; other: string | null }> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({
        version: request.headers.get("anthropic-version"),
        beta: request.headers.get("anthropic-beta"),
        other: request.headers.get("x-not-forwarded"),
      });
      return Response.json({ ok: true });
    },
  });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "claude",
    label: "Claude",
    baseUrl: `http://${upstream.hostname}:${upstream.port}`,
    apiKey: "sk-ant",
    apiFormat: "anthropic",
    models: ["claude-sonnet"],
    sharedModels: ["claude-sonnet"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("bob");
  const send = (extra: Record<string, string>) => fetch(`${proxy.url}/p/claude/messages`, {
    method: "POST",
    headers: { "x-api-key": token, "content-type": "application/json", "x-not-forwarded": "1", ...extra },
    body: JSON.stringify({ model: "claude-sonnet" }),
  });
  expect((await send({ "anthropic-version": "2024-01-01", "anthropic-beta": "tools-2024" })).status).toBe(200);
  expect((await send({})).status).toBe(200);
  expect(seen).toEqual([
    { version: "2024-01-01", beta: "tools-2024", other: null },
    { version: "2023-06-01", beta: null, other: null },
  ]);
});

test("revoking a token invalidates the live proxy immediately", async () => {
  const root = fixture();
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("tenant");
  revokeLlmProxyToken(root, "tenant");
  const denied = await fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  });
  expect(denied.status).toBe(401);
});

test("re-issued tokens after revocation are fresh instead of resurrected", async () => {
  const root = fixture();
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const first = proxy.issueToken("tenant");
  proxy.revokeToken("tenant");
  const second = proxy.issueToken("tenant");
  expect(second).not.toBe(first);
});

test("proxy refuses models the platform did not share", async () => {
  const root = fixture();
  const seen: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push(new URL(request.url).pathname);
      return Response.json({ ok: true });
    },
  });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "shared",
    label: "Shared",
    baseUrl: `http://${upstream.hostname}:${upstream.port}/v1`,
    apiKey: "sk-platform",
    apiFormat: "openai",
    models: ["gpt-4o", "gpt-4o-mini"],
    sharedModels: ["gpt-4o"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("alice");
  const response = await fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
  });
  expect(response.status).toBe(403);
  expect(seen).toEqual([]);
});

test("proxy routes /u/<grantId> calls using owner tenant credentials and revokes cleanly", async () => {
  const root = fixture();
  const tenantRoot = join(root, "users", "alice");
  mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
  const seen: Array<{ auth: string | null; body: Record<string, unknown> }> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push({ auth: request.headers.get("authorization"), body: await request.json() as Record<string, unknown> });
      return Response.json({ id: "resp-1", choices: [{ message: { content: "hello" } }] });
    },
  });
  servers.push(upstream);

  writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
    providers: { "user-p": { base_url: `http://127.0.0.1:${upstream.port}/v1`, credential_ref: "file:key", api_format: "openai" } },
    catalog: { "user-p.custom": { provider: "user-p", model: "upstream-v1", api_format: "openai" } },
  }));
  writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "sk-owner-secret-999" }));

  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const executorToken = proxy.issueToken("agent-executor");

  const grantId = proxy.grantPrivateModel({
    principal: "agent-executor",
    route: { tenantRoot, modelId: "user-p.custom", providerId: "user-p", model: "upstream-v1" },
  });

  // Call with correct model
  const res = await fetch(`${proxy.url}/u/${grantId}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${executorToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "upstream-v1", messages: [{ role: "user", content: "hi" }] }),
  });
  expect(res.status).toBe(200);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.auth).toBe("Bearer sk-owner-secret-999");
  expect(seen[0]!.body.model).toBe("upstream-v1");

  // Call with mismatching model returns 403
  const badModel = await fetch(`${proxy.url}/u/${grantId}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${executorToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "other-model", messages: [] }),
  });
  expect(badModel.status).toBe(403);

  // Revoke grant
  proxy.revokePrivateModel(grantId);
  const revoked = await fetch(`${proxy.url}/u/${grantId}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${executorToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "upstream-v1", messages: [] }),
  });
  expect(revoked.status).toBe(404);
});

test("anthropic private grants accept the Runtime's /v1 messages suffix and list their model", async () => {
  const root = fixture();
  const tenantRoot = join(root, "users", "alice");
  mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
  const seen: Array<{ path: string; apiKey: string | null }> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({ path: new URL(request.url).pathname, apiKey: request.headers.get("x-api-key") });
      return Response.json({ ok: true });
    },
  });
  servers.push(upstream);
  writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
    providers: { "user-a": { base_url: `http://127.0.0.1:${upstream.port}`, credential_ref: "file:key", api_format: "anthropic" } },
    catalog: { "user-a.custom": { provider: "user-a", model: "upstream-claude", api_format: "anthropic" } },
  }));
  writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "sk-owner-anthropic-1" }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("agent-executor");
  const grantId = proxy.grantPrivateModel({
    principal: "agent-executor",
    route: { tenantRoot, modelId: "user-a.custom", providerId: "user-a", model: "upstream-claude" },
  });
  for (const suffix of ["/v1/messages", "/messages"]) {
    const res = await fetch(`${proxy.url}/u/${grantId}${suffix}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "upstream-claude", messages: [] }),
    });
    expect(res.status).toBe(200);
  }
  expect(seen.map((item) => item.path)).toEqual(["/v1/messages", "/v1/messages"]);
  expect(seen.map((item) => item.apiKey)).toEqual(["sk-owner-anthropic-1", "sk-owner-anthropic-1"]);
  for (const suffix of ["/models", "/v1/models"]) {
    const list = await fetch(`${proxy.url}/u/${grantId}${suffix}`, { headers: { authorization: `Bearer ${token}` } });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ object: "list", data: [{ id: "upstream-claude", object: "model" }] });
  }
  const other = await fetch(`${proxy.url}/u/${grantId}/v1/files`, { headers: { authorization: `Bearer ${token}` } });
  expect(other.status).toBe(404);
  const stranger = proxy.issueToken("mallory");
  for (const suffix of ["/models", "/v1/models"]) {
    const denied = await fetch(`${proxy.url}/u/${grantId}${suffix}`, { headers: { authorization: `Bearer ${stranger}` } });
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ error: { message: "Unknown private model grant", type: "proxy_error" } });
  }
  expect(seen).toHaveLength(2);
  proxy.revokePrivateModel(grantId);
  const revokedList = await fetch(`${proxy.url}/u/${grantId}/models`, { headers: { authorization: `Bearer ${token}` } });
  expect(revokedList.status).toBe(404);
  expect(await revokedList.json()).toEqual({ error: { message: "Unknown private model grant", type: "proxy_error" } });
  expect(seen).toHaveLength(2);
});

test("shared providers list their shared models for connection probes", async () => {
  const root = fixture();
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return Response.json({ ok: true }); } });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "claude", label: "Claude", baseUrl: upstream.url.origin,
    apiKey: "sk-ant", apiFormat: "anthropic", models: ["claude-sonnet", "claude-hidden"], sharedModels: ["claude-sonnet"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("alice");
  for (const suffix of ["/models", "/v1/models"]) {
    const list = await fetch(`${proxy.url}/p/claude${suffix}`, { headers: { authorization: `Bearer ${token}` } });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ object: "list", data: [{ id: "claude-sonnet", object: "model" }] });
  }
  const denied = await fetch(`${proxy.url}/p/claude/models`);
  expect(denied.status).toBe(401);
});

test("completion bodies above the request cap are refused before reaching any upstream", async () => {
  const root = fixture();
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { seen.push(new URL(request.url).pathname); return Response.json({ ok: true }); } });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "shared", label: "Shared", baseUrl: upstream.url.origin,
    apiKey: "k", apiFormat: "openai", models: ["gpt-4o"], sharedModels: ["gpt-4o"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("alice");
  const body = JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "x".repeat(MAX_REQUEST_BODY_BYTES) }] });
  const res = await fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
  expect(res.status).toBe(413);
  expect(seen).toEqual([]);
});

test("shared providers forward both route spellings to one canonical upstream path", async () => {
  const root = fixture();
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { seen.push(new URL(request.url).pathname); return Response.json({ ok: true }); } });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(withProviderProvision(withProviderProvision(withProviderProvision(readProvisionsRoot(root), {
    providerId: "claude", label: "Claude", baseUrl: upstream.url.origin,
    apiKey: "sk-ant", apiFormat: "anthropic", models: ["claude-sonnet"], sharedModels: ["claude-sonnet"],
  }), {
    providerId: "gpt", label: "GPT", baseUrl: `${upstream.url.origin}/v1`,
    apiKey: "sk-openai", apiFormat: "openai", models: ["gpt-4o"], sharedModels: ["gpt-4o"],
  }), {
    providerId: "claude-v1", label: "Claude V1", baseUrl: `${upstream.url.origin}/v1`,
    apiKey: "sk-ant", apiFormat: "anthropic", models: ["claude-sonnet"], sharedModels: ["claude-sonnet"],
  }), {
    providerId: "bare", label: "Bare", baseUrl: upstream.url.origin,
    apiKey: "sk-openai", apiFormat: "openai", models: ["gpt-4o"], sharedModels: ["gpt-4o"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("alice");
  for (const suffix of ["/v1/messages", "/messages"]) {
    const res = await fetch(`${proxy.url}/p/claude${suffix}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet", messages: [] }),
    });
    expect(res.status).toBe(200);
  }
  for (const suffix of ["/v1/chat/completions", "/chat/completions"]) {
    const res = await fetch(`${proxy.url}/p/gpt${suffix}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", messages: [] }),
    });
    expect(res.status).toBe(200);
  }
  for (const suffix of ["/v1/messages", "/messages"]) {
    const res = await fetch(`${proxy.url}/p/claude-v1${suffix}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet", messages: [] }),
    });
    expect(res.status).toBe(200);
  }
  for (const suffix of ["/v1/chat/completions", "/chat/completions"]) {
    const res = await fetch(`${proxy.url}/p/bare${suffix}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", messages: [] }),
    });
    expect(res.status).toBe(200);
  }
  expect(seen).toEqual([
    "/v1/messages", "/v1/messages",
    "/v1/chat/completions", "/v1/chat/completions",
    "/v1/messages", "/v1/messages",
    "/chat/completions", "/chat/completions",
  ]);
});

test("private grant bodies above the request cap are refused before reaching the owner upstream", async () => {
  const root = fixture();
  const tenantRoot = join(root, "users", "alice");
  mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { seen.push(new URL(request.url).pathname); return Response.json({ ok: true }); } });
  servers.push(upstream);
  writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
    providers: { "user-a": { base_url: `http://127.0.0.1:${upstream.port}`, credential_ref: "file:key", api_format: "anthropic" } },
    catalog: { "user-a.custom": { provider: "user-a", model: "upstream-claude", api_format: "anthropic" } },
  }));
  writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "sk-owner-anthropic-1" }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("agent-executor");
  const grantId = proxy.grantPrivateModel({
    principal: "agent-executor",
    route: { tenantRoot, modelId: "user-a.custom", providerId: "user-a", model: "upstream-claude" },
  });
  const body = JSON.stringify({ model: "upstream-claude", messages: [{ role: "user", content: "x".repeat(MAX_REQUEST_BODY_BYTES) }] });
  const res = await fetch(`${proxy.url}/u/${grantId}/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
  expect(res.status).toBe(413);
  expect(seen).toEqual([]);
});

test("revoking a grant while its body is still uploading stops the forward", async () => {
  const root = fixture();
  const tenantRoot = join(root, "users", "alice");
  mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { seen.push(new URL(request.url).pathname); return Response.json({ ok: true }); } });
  servers.push(upstream);
  writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
    providers: { "user-a": { base_url: `http://127.0.0.1:${upstream.port}`, credential_ref: "file:key", api_format: "anthropic" } },
    catalog: { "user-a.custom": { provider: "user-a", model: "upstream-claude", api_format: "anthropic" } },
  }));
  writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "sk-owner-anthropic-1" }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("agent-executor");
  const grantId = proxy.grantPrivateModel({
    principal: "agent-executor",
    route: { tenantRoot, modelId: "user-a.custom", providerId: "user-a", model: "upstream-claude" },
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await gate;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ model: "upstream-claude", messages: [] })));
      controller.close();
    },
  });
  const pending = fetch(`${proxy.url}/u/${grantId}/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
  const control = await fetch(`${proxy.url}/u/${grantId}/models`, { headers: { authorization: `Bearer ${token}` } });
  expect(control.status).toBe(200);
  proxy.revokePrivateModel(grantId);
  release();
  const res = await pending;
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: { message: "Unknown private model grant", type: "proxy_error" } });
  expect(seen).toEqual([]);
});

test("private and shared error branches keep the proxy error envelope", async () => {
  const root = fixture();
  const tenantRoot = join(root, "users", "alice");
  mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
  const redirecting = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/" } }); } });
  servers.push(redirecting);
  const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return Response.json({ ok: true }); } });
  const deadPort = dead.port;
  await dead.stop(true);
  writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
    providers: {
      redir: { base_url: `http://127.0.0.1:${redirecting.port}`, credential_ref: "file:key", api_format: "anthropic" },
      dead: { base_url: `http://127.0.0.1:${deadPort}`, credential_ref: "file:key", api_format: "anthropic" },
    },
    catalog: {
      "redir.m": { provider: "redir", model: "upstream-claude", api_format: "anthropic" },
      "dead.m": { provider: "dead", model: "upstream-claude", api_format: "anthropic" },
    },
  }));
  writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "sk-owner-anthropic-1" }));
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "broken", label: "Broken", baseUrl: "not a url",
    apiKey: "k", apiFormat: "openai", models: ["gpt-4o"], sharedModels: ["gpt-4o"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("agent-executor");
  const grant = (modelId: string) => proxy.grantPrivateModel({
    principal: "agent-executor",
    route: { tenantRoot, modelId, providerId: modelId.split(".")[0]!, model: "upstream-claude" },
  });
  const post = (grantId: string, body: string) => fetch(`${proxy.url}/u/${grantId}/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
  const redirId = grant("redir.m");
  const nonJson = await post(redirId, "not json");
  expect(nonJson.status).toBe(400);
  expect(await nonJson.json()).toEqual({ error: { message: "Proxy request body must be JSON", type: "proxy_error" } });
  const redirected = await post(redirId, JSON.stringify({ model: "upstream-claude", messages: [] }));
  expect(redirected.status).toBe(502);
  expect(await redirected.json()).toEqual({ error: { message: "Upstream private model redirected", type: "proxy_error" } });
  const unreachable = await post(grant("dead.m"), JSON.stringify({ model: "upstream-claude", messages: [] }));
  expect(unreachable.status).toBe(502);
  expect(await unreachable.json()).toEqual({ error: { message: "Upstream private model unreachable", type: "proxy_error" } });
  rmSync(join(tenantRoot, "runtime", "runtime-models.json"));
  const unavailable = await post(redirId, JSON.stringify({ model: "upstream-claude", messages: [] }));
  expect(unavailable.status).toBe(500);
  expect(await unavailable.json()).toEqual({ error: { message: "Private model configuration unavailable", type: "proxy_error" } });
  const invalidUrl = await fetch(`${proxy.url}/p/broken/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  });
  expect(invalidUrl.status).toBe(502);
  expect(await invalidUrl.json()).toEqual({ error: { message: "Invalid upstream URL", type: "proxy_error" } });
});

test("truncated completion bodies never reach upstream and the proxy keeps serving", async () => {
  const root = fixture();
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { seen.push(new URL(request.url).pathname); return Response.json({ ok: true }); } });
  servers.push(upstream);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "shared", label: "Shared", baseUrl: upstream.url.origin,
    apiKey: "k", apiFormat: "openai", models: ["gpt-4o"], sharedModels: ["gpt-4o"],
  }));
  const proxy = await startLlmProxy(root);
  servers.push(proxy);
  const token = proxy.issueToken("alice");
  const port = Number(new URL(proxy.url).port);
  const socket = connect({ host: "127.0.0.1", port });
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write("POST /p/shared/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\n");
  socket.write(`Authorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 128\r\n\r\n`);
  socket.write('{"model": "gpt-4o"');
  socket.end();
  const head = await new Promise<string>((resolve, reject) => {
    socket.once("data", (chunk) => resolve(chunk.toString("utf8")));
    socket.once("error", reject);
    socket.once("close", () => resolve(""));
  });
  socket.destroy();
  expect(head === "" || head.includes("413")).toBe(true);
  const alive = await fetch(`${proxy.url}/p/shared/models`, { headers: { authorization: `Bearer ${token}` } });
  expect(alive.status).toBe(200);
  expect(seen).toEqual([]);
});

test("ensureLlmProxy never hands one root's proxy to a caller with another root", async () => {
  const first = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-proxy-a-")));
  const second = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-proxy-b-")));
  const a = ensureLlmProxy(first);
  const b = ensureLlmProxy(second);
  try {
    expect(b).not.toBe(a);
    expect(ensureLlmProxy(first)).toBe(a);
    expect(ensureLlmProxy(second)).toBe(b);
    // Tokens are per root: one minted by the second root's proxy is unknown to the first root's.
    const token = b.issueToken("someone");
    expect(a.issueToken("someone")).not.toBe(token);
  } finally {
    await b.stop(); await a.stop();
    rmSync(first, { recursive: true, force: true }); rmSync(second, { recursive: true, force: true });
  }
});
test("explicit Zen profile on a custom endpoint agrees with projected account profile",async()=>{const root=fixture();let sent=0;writeProvisionsRoot(root,withProviderProvision(readProvisionsRoot(root),{providerId:"custom",label:"Custom",baseUrl:"https://custom.invalid/v1",apiKey:"private-key",apiFormat:"openai",requestProfile:"opencode-zen",models:["m"],sharedModels:["m"]}));const proxy=startLlmProxy(root,{fetchImpl:(async()=>{sent++;return Response.json({ok:true});}) as unknown as typeof fetch});servers.push(proxy);const response=await fetch(proxy.url+"/p/custom/chat/completions",{method:"POST",headers:{authorization:`Bearer ${proxy.issueToken("alice")}`,"content-type":"application/json","user-agent":llmGateway.ZEN_FREE_TIER_USER_AGENT,"x-opencode-session":"ses_0000000000000123456789abcd"},body:JSON.stringify({model:"m",stream:true})});expect(response.status).toBe(200);expect(sent).toBe(1);});
