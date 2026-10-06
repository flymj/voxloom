import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startLlmProxy, revokeLlmProxyToken } from "../src/admin/llm-proxy.ts";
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
