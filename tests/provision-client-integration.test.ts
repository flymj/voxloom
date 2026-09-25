import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole } from "../src/admin/console-server.ts";
import { startLlmProxy } from "../src/admin/llm-proxy.ts";
import { distributeProvisions, readProvisionsRoot, readProvisionsStateRoot, withProviderProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { resolvePaths } from "../src/config/paths.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("an account console worker tests a shared model despite private provider and model ID collisions", async () => {
  const platformRoot = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-platform-client-"));
  const tenantRoot = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-tenant-client-"));
  roots.push(platformRoot, tenantRoot);
  const upstreamCalls: Array<{ path: string; authorization: string | null; model: string }> = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { model: string; stream?: boolean };
    upstreamCalls.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), model: body.model });
    if (!body.stream) return Response.json({ id: "completion", choices: [{ index: 0, message: { role: "assistant", content: "from-upstream" }, finish_reason: "stop" }] });
    return new Response('data: {"id":"completion","choices":[{"index":0,"delta":{"role":"assistant","content":"from-upstream"},"finish_reason":null}]}\n\ndata: {"id":"completion","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  } });
  let proxy: ReturnType<typeof startLlmProxy> | undefined;
  let consoleHost: Awaited<ReturnType<typeof startAdminConsole>> | undefined;
  const previousUrl = process.env.VOXLOOM_LLM_PROXY_URL;
  const previousToken = process.env.VOXLOOM_LLM_PROXY_TOKEN;
  const tenant = resolvePaths(tenantRoot, {});
  try {
    writeProvisionsRoot(platformRoot, withProviderProvision(readProvisionsRoot(platformRoot), {
      providerId: "shared", label: "Shared", baseUrl: `${upstream.url.origin}/v1`, apiKey: "",
      apiFormat: "openai", models: ["fixture"], sharedModels: ["fixture"],
    }));
    distributeProvisions(platformRoot, tenantRoot);
    mkdirSync(tenant.runtimeDataDir, { recursive: true });
    writeFileSync(join(tenant.runtimeDataDir, "runtime-models.json"), JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1",
      providers: { shared: { label: "Private", base_url: "https://private.invalid/v1", credential_ref: "", api_format: "openai" } },
      catalog: { "shared.fixture": { provider: "shared", model: "private-model", capabilities: ["text_generation"] } },
      purposes: {},
    }));
    proxy = startLlmProxy(platformRoot);
    process.env.VOXLOOM_LLM_PROXY_URL = proxy.url;
    process.env.VOXLOOM_LLM_PROXY_TOKEN = proxy.issueToken("tenant");
    consoleHost = await startAdminConsole({ paths: tenant, port: 0, accountWorker: true, token: "tenant-console-test-token" });
    const call = (path: string, method = "GET") => fetch(`${consoleHost!.origin}/api/admin/v1${path}`, {
      method, headers: { authorization: `Bearer ${consoleHost!.token}`, origin: consoleHost!.origin, "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    const models = await (await call("/models")).json() as { catalog: Record<string, { provider: string }> };
    const state = readProvisionsStateRoot(tenantRoot)?.providers.shared;
    expect(state?.runtimeProviderId).toBeDefined();
    expect(state?.runtimeProviderId).not.toBe("shared");
    const sharedModelId = state?.modelIds?.fixture;
    expect(sharedModelId).toBeDefined();
    expect(sharedModelId).not.toBe("shared.fixture");
    expect(models.catalog["shared.fixture"]).toMatchObject({ provider: "shared" });
    expect(models.catalog[sharedModelId!]).toMatchObject({ provider: state?.runtimeProviderId });
    expect(readFileSync(join(tenantRoot, "provisions.json"), "utf8")).not.toContain(upstream.url.origin);
    const testResponse = await call(`/models/${sharedModelId}/test`, "POST");
    expect(testResponse.status).toBe(200);
    expect(await testResponse.json()).toMatchObject({ test: { checks: { connectivity: "passed", streaming: "passed" }, sample: "from-upstream" } });
    expect(upstreamCalls.length).toBeGreaterThan(0);
    expect(upstreamCalls.every(call => call.path === "/v1/chat/completions" && call.authorization === null && call.model === "fixture")).toBe(true);
  } finally {
    await consoleHost?.stop();
    await proxy?.stop();
    await upstream.stop(true);
    if (previousUrl === undefined) delete process.env.VOXLOOM_LLM_PROXY_URL; else process.env.VOXLOOM_LLM_PROXY_URL = previousUrl;
    if (previousToken === undefined) delete process.env.VOXLOOM_LLM_PROXY_TOKEN; else process.env.VOXLOOM_LLM_PROXY_TOKEN = previousToken;
  }
}, 20_000);
