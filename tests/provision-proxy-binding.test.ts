import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcess } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

test("RuntimeHost binds only currently managed shared providers to its own parent connection", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-proxy-binding-"));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  const previousUrl = process.env.VOXLOOM_LLM_PROXY_URL, previousToken = process.env.VOXLOOM_LLM_PROXY_TOKEN;
  const start = inProcess.startInProcessRuntime;
  let connection: ((providerId: string) => { baseUrl: string; apiKey: string } | undefined) | undefined;
  const spy = spyOn(inProcess, "startInProcessRuntime").mockImplementation(options => {
    connection = Object.getOwnPropertyDescriptor(options ?? {}, "modelProviderConnection")?.value;
    return start(options);
  });
  let host: RuntimeHost | undefined;
  try {
    process.env.VOXLOOM_LLM_PROXY_URL = " http://127.0.0.1:43111/// ";
    process.env.VOXLOOM_LLM_PROXY_TOKEN = " parent-one ";
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    expect(typeof connection).toBe("function");
    expect(connection!("managed")).toBeUndefined();
    // Provisioning happens after Runtime startup; ownership must be read late.
    writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
      { providerId: "managed", label: "Managed", apiFormat: "openai", models: ["model"] },
      { providerId: "source", label: "Source", apiFormat: "openai", models: ["model"] },
      { providerId: "collision", label: "Collision", apiFormat: "openai", models: ["model"] },
      { providerId: "unshared", label: "Unshared", apiFormat: "openai", models: [] },
    ] });
    writeProvisionsStateRoot(root, { digest: "provisions", appliedAt: "now", errors: [], channels: {}, providers: {
      managed: { digest: "managed", models: ["model"] },
      source: { digest: "source", models: ["model"], runtimeProviderId: "voxloom-shared-source" },
      unshared: { digest: "unshared", models: [] },
      private: { digest: "old", models: ["model"] },
    } });
    for (const [runtimeId, sourceId] of [["managed", "managed"], ["voxloom-shared-source", "source"]]) {
      await host.config("runtime.config.upsert_provider", { provider_id: runtimeId, label: runtimeId,
        base_url: `http://127.0.0.1:38975/p/${sourceId}`, api_format: "openai" });
    }
    const first = connection!;
    expect(first("managed")).toEqual({ baseUrl: "http://127.0.0.1:43111/p/managed", apiKey: "parent-one" });
    expect(first("voxloom-shared-source")).toEqual({ baseUrl: "http://127.0.0.1:43111/p/source", apiKey: "parent-one" });
    await host.config("runtime.config.upsert_provider", { provider_id: "voxloom-shared-source", label: "Private",
      base_url: "https://private.invalid/v1", api_format: "openai" });
    expect(first("voxloom-shared-source")).toBeUndefined();
    for (const id of ["collision", "private", "unshared", "missing"]) expect(first(id)).toBeUndefined();
    process.env.VOXLOOM_LLM_PROXY_URL = "http://127.0.0.1:43222";
    process.env.VOXLOOM_LLM_PROXY_TOKEN = "parent-two";
    expect(first("managed")?.apiKey).toBe("parent-one");
    await host.close();
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    expect(connection!("managed")).toEqual({ baseUrl: "http://127.0.0.1:43222/p/managed", apiKey: "parent-two" });
    expect(first("managed")?.apiKey).toBe("parent-one");
    writeFileSync(join(root, "provisions.json"), "invalid");
    expect(connection!("managed")).toBeUndefined();
    writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 2, channels: [], providers: [
      { providerId: "managed", label: "Managed", apiFormat: "openai", models: ["model"] },
    ] });
    expect(connection!("managed")?.apiKey).toBe("parent-two");
    await host.close(); host = undefined;
    delete process.env.VOXLOOM_LLM_PROXY_TOKEN;
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    expect(connection!("managed")).toBeUndefined();
  } finally {
    await host?.close(); spy.mockRestore(); registry.close();
    if (previousUrl === undefined) delete process.env.VOXLOOM_LLM_PROXY_URL; else process.env.VOXLOOM_LLM_PROXY_URL = previousUrl;
    if (previousToken === undefined) delete process.env.VOXLOOM_LLM_PROXY_TOKEN; else process.env.VOXLOOM_LLM_PROXY_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed prompts and probes use the live parent despite stale shared disk configuration", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-proxy-restart-"));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  const previousUrl = process.env.VOXLOOM_LLM_PROXY_URL, previousToken = process.env.VOXLOOM_LLM_PROXY_TOKEN;
  const endpoint = (label: string) => {
    const requests: Array<{ path: string; authorization: string | null }> = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({ path, authorization: request.headers.get("authorization") });
      if (request.headers.get("authorization") !== `Bearer ${label}-token`) return new Response("wrong parent token", { status: 401 });
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "fixture" }] });
      const body = await request.json() as { stream?: boolean; tools?: unknown[]; messages?: Array<{ role: string }> };
      const wantsTool = body.tools?.length && !body.messages?.some(message => message.role === "tool");
      const delta = wantsTool
        ? { tool_calls: [{ index: 0, id: "echo", type: "function", function: { name: "flyclaw_capability_echo", arguments: '{"value":"probe"}' } }] }
        : { content: label };
      const finish = wantsTool ? "tool_calls" : "stop";
      if (!body.stream) return Response.json({ id: "fixture", choices: [{ index: 0, message: { role: "assistant", ...delta }, finish_reason: finish }] });
      return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    } });
    return { server, requests, url: server.url.origin, token: `${label}-token` };
  };
  const old = endpoint("old"), live = endpoint("live");
  let host: RuntimeHost | undefined;
  try {
    process.env.VOXLOOM_LLM_PROXY_URL = live.url;
    process.env.VOXLOOM_LLM_PROXY_TOKEN = live.token;
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    for (const providerId of ["shared", "private"]) {
      await host.config("runtime.config.upsert_provider", { provider_id: providerId, label: providerId,
        base_url: `${old.url}/p/${providerId}`, api_key: old.token, api_format: "openai" });
      await host.config("runtime.config.upsert_model", { model_id: providerId, provider_id: providerId,
        upstream_model: "fixture", capabilities: ["text_generation", "tool_use"] });
    }
    writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
      { providerId: "shared", label: "Shared", apiFormat: "openai", models: ["fixture"] },
    ] });
    writeProvisionsStateRoot(root, { digest: "shared", appliedAt: "now", errors: [], channels: {},
      providers: { shared: { digest: "shared", models: ["fixture"] } } });
    const complete = (modelId: string, requestId: string) => host!.completePrompt({ modelId, requestId, systemPrompt: "Be concise", message: "Hello" });
    expect(await complete("shared", "proxy:live")).toBe("live");
    expect(await complete("private", "proxy:private")).toBe("old");
    expect(await host.config("runtime.config.discover_provider_models", { provider_id: "shared" })).toMatchObject({ models: [{ upstream_model: "fixture" }] });
    expect(await host.config("runtime.config.test_model", { model_id: "shared" })).toMatchObject({ test: { status: "ok" } });
    process.env.VOXLOOM_LLM_PROXY_URL = old.url;
    process.env.VOXLOOM_LLM_PROXY_TOKEN = old.token;
    expect(await complete("shared", "proxy:stable")).toBe("live");
    const chat = await host.run({ chatIsolation: true, correlationId: "proxy:chat", sessionScopeId: "proxy:room", workspaceId: "room",
      instructionRevision: 1, requestedCapabilities: ["read"], instructions: ["Be concise"], modelId: "shared", message: "Hello" });
    expect(chat).toMatchObject({ status: "completed", resultText: "live" });
    expect(JSON.parse(readFileSync(join(paths.runtimeDataDir, "runtime-models.json"), "utf8")).providers.shared.base_url).toBe(`${old.url}/p/shared`);
    // Simulate another parent persisting its endpoint, then exiting. A restarted
    // host must use its own connection even while the durable URL is now dead.
    await host.config("runtime.config.upsert_provider", { provider_id: "shared", base_url: `${live.url}/p/shared`, api_key: live.token });
    await host.close(); host = undefined;
    await live.server.stop(true);
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    expect(await complete("shared", "proxy:restarted")).toBe("old");
    expect(live.requests.every(request => request.path.startsWith("/p/shared/"))).toBe(true);
    expect(old.requests.every(request => request.authorization === `Bearer ${old.token}`)).toBe(true);
  } finally {
    await host?.close(); registry.close(); await old.server.stop(true); await live.server.stop(true);
    if (previousUrl === undefined) delete process.env.VOXLOOM_LLM_PROXY_URL; else process.env.VOXLOOM_LLM_PROXY_URL = previousUrl;
    if (previousToken === undefined) delete process.env.VOXLOOM_LLM_PROXY_TOKEN; else process.env.VOXLOOM_LLM_PROXY_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
