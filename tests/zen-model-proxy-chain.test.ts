import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";

import { InMemoryCredentialStore } from "../node_modules/@aerie/agent-core/src/llm-gateway/credentials.ts";
import { RuntimeModelGatewayV2 } from "../node_modules/@aerie/agent-core/src/llm-gateway/gateway.ts";
import { RuntimeModelConfigStore } from "../node_modules/@aerie/agent-core/src/llm-gateway/model-config-store.ts";
import { RuntimeModelRouteResolver } from "../node_modules/@aerie/agent-core/src/llm-gateway/routes.ts";
import { zenFreeTierToolAliasesForModel } from "../node_modules/@aerie/agent-core/src/llm-gateway/zen-free-tier-shape.ts";
import { reduceAgentRunState } from "../node_modules/@aerie/agent-core/src/agent-run/coordinator-admission.ts";
import { CoordinatorToolExposureService } from "../node_modules/@aerie/agent-core/src/agent-run/tool-exposure.ts";
import { snapshotFromResolvedView } from "../node_modules/@aerie/agent-core/src/tool-execution/catalog-snapshot.ts";
import { resolvedToolView, runtimeToolDescriptor } from "../node_modules/@aerie/agent-core/src/tool-execution/descriptor.ts";
import { readPrivateModelRoute } from "../src/accounts/private-model-route.ts";
import { startLlmProxy } from "../src/admin/llm-proxy.ts";
import { readProvisionsRoot, withProviderProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { buildExecutorModelConfig } from "../src/executor/link-server.ts";
import { startModelRelay } from "../src/executor/model-connection.ts";

const ZEN_URL = "https://opencode.ai/zen/v1";
const UPSTREAM_MODEL = "fixture-free-model";
const SESSION_ID = "coding-session-proxy-chain";
const roots: string[] = [];
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function streamResponse(toolCall: boolean): Response {
  const delta = toolCall
    ? { tool_calls: [{ index: 0, id: "read-call", type: "function", function: { name: "read", arguments: '{"path":"README.md"}' } }] }
    : { content: "through both proxies" };
  const chunks = [
    { id: "chain-response", model: UPSTREAM_MODEL, choices: [{ index: 0, delta, finish_reason: null }] },
    { id: "chain-response", choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }] },
  ];
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream", "x-request-id": "upstream-chain" } });
}

function chain(kind: "shared" | "private", toolCall = false, upstreamUrl = ZEN_URL) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-zen-chain-"));
  roots.push(root);
  const seen: CapturedRequest[] = [];
  const upstreamFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    seen.push({ url: request.url, headers: request.headers, body: await request.json() as Record<string, unknown> });
    return streamResponse(toolCall);
  }) as typeof fetch;
  const proxy = startLlmProxy(root, { fetchImpl: upstreamFetch });
  cleanup.push(() => proxy.stop());
  let token = proxy.issueToken("executor-chain");
  let tokenReads = 0;
  const relay = startModelRelay({ fetchToken: async () => { tokenReads += 1; return { token, url: proxy.url }; } });
  cleanup.push(() => relay.stop());

  let runtimeModels: { providers: Record<string, unknown>; catalog: Record<string, unknown> };
  let route: string;
  let modelBinding: string;
  let providerId: string;
  if (kind === "shared") {
    providerId = "aliased-zen";
    writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
      providerId, label: "Aliased Zen", baseUrl: upstreamUrl, apiKey: "sk-shared-chain",
      apiFormat: "openai", models: [UPSTREAM_MODEL], sharedModels: [UPSTREAM_MODEL],
    }));
    runtimeModels = buildExecutorModelConfig(root).runtimeModels;
    modelBinding = Object.keys(runtimeModels.catalog)[0]!;
    route = `/p/${providerId}`;
  } else {
    const tenantRoot = join(root, "users", "alice");
    mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
    writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { "owner-alias": { base_url: upstreamUrl, api_format: "openai", credential_ref: "file:zen-key" } },
      catalog: { "owner-model": { provider: "owner-alias", model: UPSTREAM_MODEL, capabilities: ["tool_use"] } },
    }));
    writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ "zen-key": "sk-owner-chain" }));
    const privateRoute = readPrivateModelRoute(tenantRoot, "owner-model")!;
    const grantId = proxy.grantPrivateModel({ principal: "executor-chain", route: privateRoute });
    providerId = modelBinding = "private:run-chain";
    route = `/u/${grantId}`;
    // The private dispatch contains only this metadata; the executor rewrites
    // the provider identity and route when it registers the run's model.
    runtimeModels = {
      providers: { [providerId]: { label: "Private Zen", base_url: `http://127.0.0.1${route}`, api_format: privateRoute.apiFormat, request_profile: privateRoute.requestProfile } },
      catalog: { [modelBinding]: { ...privateRoute.entry, provider: providerId, model: privateRoute.model, api_format: privateRoute.apiFormat } },
    };
  }
  const encoded = JSON.stringify(runtimeModels);
  expect(encoded).not.toContain("opencode.ai");
  expect(encoded).not.toContain("sk-shared-chain");
  expect(encoded).not.toContain("sk-owner-chain");
  expect(runtimeModels.providers[providerId]).toHaveProperty("request_profile", upstreamUrl === ZEN_URL ? "opencode-zen" : "opencode-go");
  const configPath = join(root, "executor", "runtime-models.json");
  mkdirSync(join(root, "executor"), { recursive: true });
  writeFileSync(configPath, encoded);
  const store = new RuntimeModelConfigStore(configPath);
  const resolver = new RuntimeModelRouteResolver(store, new InMemoryCredentialStore(), (id) => {
    expect(id).toBe(providerId);
    return { baseUrl: `${relay.url}${route}`, apiKey: relay.secret };
  });
  const gateway = new RuntimeModelGatewayV2({ resolver, cancellation: { is_cancelled: () => false } });
  return {
    seen, store, gateway, modelBinding, relay, proxy,
    tokenReads: () => tokenReads,
    rotateToken() { proxy.revokeToken("executor-chain"); token = proxy.issueToken("executor-chain"); },
  };
}

async function collect(fixture: ReturnType<typeof chain>, toolSchemas: readonly Record<string, unknown>[] = []) {
  const events: llmGateway.ModelStreamEvent[] = [];
  for await (const event of fixture.gateway.astream({
    run_id: "run-chain", request_id: "request-chain", purpose: "agent", model_binding: fixture.modelBinding,
    session_id: SESSION_ID, messages: [{ role: "user", content: "hello" }], options: {},
    tool_schemas: toolSchemas, tool_exposure_digest: "chain-tools",
  })) events.push(event);
  return events;
}

for (const kind of ["shared", "private"] as const) {
  test(`${kind} Zen model streams shaped requests through Runtime, executor relay and Console proxy`, async () => {
    const fixture = chain(kind);
    const events = await collect(fixture);
    expect(events.find((event) => event.kind === "model.content.delta")?.payload.delta).toBe("through both proxies");
    expect(events.at(-1)?.kind).toBe("model.stop");
    fixture.rotateToken();
    await collect(fixture);
    expect(fixture.tokenReads()).toBe(2);
    expect(fixture.seen).toHaveLength(2);
    for (const request of fixture.seen) {
      expect(request.url).toBe(`${ZEN_URL}/chat/completions`);
      expect(request.headers.get("authorization")).toBe(`Bearer ${kind === "shared" ? "sk-shared-chain" : "sk-owner-chain"}`);
      expect(request.headers.get("authorization")).not.toContain(fixture.relay.secret);
      expect(request.headers.get("user-agent")).toBe(llmGateway.ZEN_FREE_TIER_USER_AGENT);
      expect(llmGateway.isZenFreeTierSession(request.headers.get("x-opencode-session"))).toBe(true);
      expect(request.headers.get("x-opencode-session")).not.toBe(SESSION_ID);
      expect(request.body.model).toBe(UPSTREAM_MODEL);
      expect(request.body.stream).toBe(true);
      expect((request.body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)).toEqual(["bash", "read"]);
      expect(request.body.tool_choice).toBeUndefined();
    }
    expect(fixture.seen[0]!.headers.get("x-opencode-session")).toBe(fixture.seen[1]!.headers.get("x-opencode-session"));
  });
}

test("private provider alias survives the proxy chain and maps a returned read call to read_file", async () => {
  const fixture = chain("private", true);
  const aliases = zenFreeTierToolAliasesForModel(fixture.store.snapshot(), fixture.modelBinding);
  expect(aliases.read_file).toBe("read");
  const catalog = snapshotFromResolvedView({
    run_id: "run-chain", capability_profile_digest: "sha256:chain",
    view: resolvedToolView(1, { read_file: { descriptor: runtimeToolDescriptor({
      tool_id: "read_file", description: "Read a workspace file", effect: "read", approval: "none",
      replay: "idempotent", concurrency: "parallel_read", backend_binding: "in_process:read_file",
      input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    }) } }),
  });
  let state: Record<string, unknown> = {
    revision: 1, agent_run_id: "run-chain",
    tool_catalog: { catalog_digest: catalog.catalog_digest, run_id: catalog.run_id, definitions: catalog.definitions },
    tool_exposures: {}, catalog_activation_generation: 0, catalog_activations: [],
  };
  const exposure = new CoordinatorToolExposureService({
    get: () => state,
    transition: (_runId, options) => {
      state = reduceAgentRunState(state, options.action, options.payload);
      state.revision = Number(state.revision) + 1;
      return state;
    },
  }, catalog, {
    runtime_names: { "flyclaw.read_file@1": "read_file" },
    active_canonical_ids: new Set(["flyclaw.read_file@1"]), provider_name_aliases: aliases,
  });
  const prepared = exposure.prepare("request-chain", { provider: "openai" });
  const events = await collect(fixture, prepared.tool_schemas);
  const toolCall = events.find((event) => event.kind === "model.tool.request.completed")!;
  expect(toolCall.payload.name).toBe("read");
  expect(exposure.resolve_runtime_name(String(toolCall.payload.name), { model_request_id: "request-chain" })).toBe("read_file");
  expect((fixture.seen[0]!.body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)).toEqual(["read", "bash"]);
});

for (const kind of ["shared", "private"] as const) {
  test(`${kind} Go model preserves session affinity through both proxies without Zen payload shaping`, async () => {
    const fixture = chain(kind, false, "https://opencode.ai/zen/go/v1");
    const events = await collect(fixture);
    expect(events.at(-1)?.kind).toBe("model.stop");
    const request = fixture.seen[0]!;
    expect(request.url).toBe("https://opencode.ai/zen/go/v1/chat/completions");
    expect(request.headers.get("x-opencode-session")).toBe(SESSION_ID);
    expect(request.body.tools ?? []).toEqual([]);
    expect(request.headers.get("authorization")).toBe(`Bearer ${kind === "shared" ? "sk-shared-chain" : "sk-owner-chain"}`);
  });
}
