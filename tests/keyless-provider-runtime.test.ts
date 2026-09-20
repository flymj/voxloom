import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { runCli } from "../src/cli.ts";

test("provider CLI saves keyless Runtime providers with omitted and empty API key options", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-keyless-cli-")));
  const paths = resolvePaths(root, {});
  try {
    for (const [index, keyArgs] of [[], ["--api-key", ""], ["--api-key="], ["--api-key", "   "]].entries()) {
      const providerId = `local${index}`;
      const result = await runCli([
        "--data-dir", root, "provider", "upsert", "--provider", providerId,
        "--label", "Local", "--base-url", "http://127.0.0.1:1234/v1", ...keyArgs, "--json",
      ]);
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      const stored = JSON.parse(readFileSync(join(paths.runtimeDataDir, "runtime-models.json"), "utf8"));
      expect(stored.providers[providerId].credential_ref).toBe("");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("keyless providers persist, discover models, and complete prompts and shared chat without authentication headers", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-keyless-provider-")));
  const paths = resolvePaths(root, {});
  const requests: Array<{ method: string; path: string; authorization: string | null; apiKey: string | null }> = [];
  const completions: Record<string, unknown>[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    const authorization = request.headers.get("authorization");
    const apiKey = request.headers.get("x-api-key");
    requests.push({ method: request.method, path, authorization, apiKey });
    if (authorization !== null || apiKey !== null) {
      return new Response("This provider does not accept authentication headers", { status: 401 });
    }
    if (request.method === "GET" && path === "/v1/models") {
      return Response.json({ data: [{ id: "local-chat", capabilities: ["text_generation"] }] });
    }
    if (request.method === "POST" && path === "/v1/chat/completions") {
      completions.push(await request.json() as Record<string, unknown>);
      return new Response(`data: ${JSON.stringify({
        id: "keyless-chat", object: "chat.completion.chunk", created: 0, model: "local-chat",
        choices: [{ index: 0, delta: { role: "assistant", content: "Keyless completion" }, finish_reason: "stop" }],
      })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("Unexpected provider route", { status: 404 });
  } });
  const registry = Registry.open(paths.registryDb);
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    const saved = await host.config("runtime.config.upsert_provider", {
      provider_id: "local", label: "Local", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "",
    });
    expect(saved.provider).toMatchObject({ provider_id: "local", credential_ref: "" });
    const stored = JSON.parse(readFileSync(join(paths.runtimeDataDir, "runtime-models.json"), "utf8"));
    expect(stored.providers.local).toMatchObject({ base_url: `${provider.url.origin}/v1`, credential_ref: "" });

    await host.close();
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    const discovered = await host.config("runtime.config.discover_provider_models", { provider_id: "local" });
    expect(discovered).toMatchObject({ provider_id: "local", models: [{ upstream_model: "local-chat" }] });
    await host.config("runtime.config.upsert_model", {
      model_id: "local:chat", provider_id: "local", upstream_model: "local-chat", label: "Local chat",
      api_format: "openai", capabilities: ["text_generation"],
    });
    expect(await host.completePrompt({
      requestId: "keyless:prompt", modelId: "local:chat", systemPrompt: "Be concise", message: "Hello",
    })).toBe("Keyless completion");
    const chat = await host.run({
      chatIsolation: true, correlationId: "keyless:chat", sessionScopeId: "keyless:room", workspaceId: "room",
      instructionRevision: 1, requestedCapabilities: ["read"], instructions: ["Be concise"],
      modelId: "local:chat", message: "Hello from shared chat",
    });
    expect(chat).toMatchObject({ status: "completed", resultText: "Keyless completion" });
    expect(requests).toEqual([
      { method: "GET", path: "/v1/models", authorization: null, apiKey: null },
      { method: "POST", path: "/v1/chat/completions", authorization: null, apiKey: null },
      { method: "POST", path: "/v1/chat/completions", authorization: null, apiKey: null },
    ]);
    expect(completions).toHaveLength(2);
    for (const completion of completions) expect(completion.model).toBe("local-chat");
    expect(completions[1]!.tools ?? []).toEqual([]);
  } finally {
    await host?.close();
    registry.close();
    await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
