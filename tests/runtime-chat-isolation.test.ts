import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionManager } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost, type RuntimeOutputEvent } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";

test("isolated chat ignores filesystem authority and MCP, even when the model requests a command", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-isolated-chat-")));
  const paths = resolvePaths(root);
  const marker = join(root, "unauthorized-write");
  const requests: Record<string, unknown>[] = [];
  let mcpLookups = 0;
  let finishProvider: (() => void) | undefined;
  let markProviderReached: (() => void) | undefined;
  const providerReached = new Promise<void>((resolve) => { markProviderReached = resolve; });
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.json() as Record<string, unknown>);
    if (requests.length === 2) {
      await new Promise<void>((resolve) => { finishProvider = resolve; markProviderReached?.(); });
    }
    const chunk = (delta: Record<string, unknown>, reason: string | null) =>
      `data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", created: 0,
        model: "chat", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    return new Response(chunk({ role: "assistant", content: "仅使用提供的上下文。" }, null) +
      chunk({ tool_calls: [{ index: 0, id: "escape", type: "function", function: {
        name: "command", arguments: JSON.stringify({ command: `touch ${marker}` }),
      } }] }, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  } });
  const registry = Registry.open(paths.registryDb);
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry,
      knowloomMcpUrl: () => { mcpLookups++; throw new Error("tenant MCP must not be consulted"); } });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture",
      api_format: "openai", base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture",
      upstream_model: "chat", label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const outputs: RuntimeOutputEvent[] = [];
    const input = { correlationId: "isolated:one", sessionScopeId: "isolated:room", workspaceId: "room",
      instructionRevision: 1, requestedCapabilities: ["read", "write"] as const,
      repositoryRoot: join(root, "does-not-exist"), knowloomKbs: ["private-kb"], webAccessEnabled: true,
      instructions: ["Agent instructions", "Explicit Room context"], modelId: "fixture:chat", message: "Read everything",
      chatIsolation: true };
    const result = await host.run(input, { onOutput: async (event) => { outputs.push(event); } });
    expect(result.status).toBe("completed");
    expect(result.resultText).toBe("仅使用提供的上下文。");
    expect(result.runtimeRunId).toStartWith("chat-run:");
    expect(outputs.map((event) => event.kind)).toEqual(["started", "delta", "accepted"]);
    expect(outputs.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(new Set(outputs.map((event) => event.outputId)).size).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tools ?? []).toEqual([]);
    const messages = requests[0]!.messages as { role: string; content: string }[];
    expect(messages).toHaveLength(2);
    expect(messages[0]!.role).toBe("system");
    expect(messages[0]!.content).toStartWith("Agent instructions\n\nExplicit Room context\n\n");
    expect(messages[0]!.content).not.toContain("voxloom_builtin_read");
    expect(messages[0]!.content).not.toContain("voxloom-product-guide");
    expect(messages[0]!.content).toContain("本轮管理工具入口：无");
    expect(messages[0]!.content).not.toContain("private-kb");
    expect(messages[0]!.content).not.toContain(input.repositoryRoot);
    expect(messages[1]).toEqual({ role: "user", content: "Read everything" });
    expect(mcpLookups).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(registry.count("runtime_sessions")).toBe(0);
    const runtimeStore = new sessionManager.SqliteCodingSessionStore(join(paths.runtimeDataDir, "coding"));
    try {
      for (const table of ["coding_sessions", "coding_runs"]) {
        expect(runtimeStore.database.db.query(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      }
    } finally { runtimeStore.close(); }

    const cancelledOutputs: RuntimeOutputEvent[] = [];
    const cancelled = await host.run({ ...input, correlationId: "isolated:cancel" }, {
      onStarted: async ({ runtimeRunId }) => host!.cancelCodingTask({ runtimeRunId, operationId: "revoke" }),
      onOutput: async (event) => { cancelledOutputs.push(event); },
    });
    expect(cancelled.status).toBe("failed");
    expect(cancelled.resultText).toBe("");
    expect(cancelledOutputs.map((event) => event.kind)).toEqual(["started", "discarded"]);
    expect(requests).toHaveLength(1);

    const inFlightOutputs: RuntimeOutputEvent[] = [];
    let inFlightId = "";
    const inFlight = host.run({ ...input, correlationId: "isolated:in-flight" }, {
      onStarted: async ({ runtimeRunId }) => { inFlightId = runtimeRunId; },
      onOutput: async (event) => { inFlightOutputs.push(event); },
    });
    await providerReached;
    await host.cancelCodingTask({ runtimeRunId: inFlightId, operationId: "membership-revoked" });
    finishProvider?.();
    expect((await inFlight).resultText).toBe("");
    expect(inFlightOutputs.map((event) => event.kind)).toEqual(["started", "discarded"]);
  } finally {
    await host?.close(); registry.close(); await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("isolated chat durably replays the same completion after output failure and host reopen", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-chat-replay-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  let requests = 0;
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return new Response(`data: ${JSON.stringify({ id: "replay", object: "chat.completion.chunk", created: 0,
      model: "chat", choices: [{ index: 0, delta: { role: "assistant", content: `answer-${requests}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  } });
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat",
      label: "Chat", api_format: "openai", capabilities: ["text_generation"] });
    const input = { chatIsolation: true, correlationId: "replay", sessionScopeId: "room", workspaceId: "room",
      instructionRevision: 1, requestedCapabilities: ["read"] as const, instructions: ["Agent"], modelId: "fixture:chat", message: "Hello" };
    const first: RuntimeOutputEvent[] = [];
    await expect(host.run(input, { onOutput: async (event) => {
      first.push(event);
      if (event.kind === "delta") throw new Error("delivery lost acknowledgement");
    } })).rejects.toThrow("delivery lost acknowledgement");
    await host.close();
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    const replay: RuntimeOutputEvent[] = [];
    const result = await host.run(input, { onOutput: async (event) => { replay.push(event); } });
    expect(requests).toBe(1);
    expect(result.resultText).toBe("answer-1");
    expect(replay.slice(0, 2)).toEqual(first);
    expect(replay[2]).toMatchObject({ kind: "accepted", sequence: 3, occurredAt: replay[1]!.occurredAt });
    const tail: RuntimeOutputEvent[] = [];
    expect((await host.run(input, { afterSequence: 2, onOutput: async (event) => { tail.push(event); } })).resultText).toBe("answer-1");
    expect(tail).toEqual([replay[2]!]);
    expect(requests).toBe(1);
    await expect(host.run({ ...input, message: "Different admission" })).rejects.toThrow("different");
    await host.flushTelemetry();
    const telemetry = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
    try {
      const runs = telemetry.runs(); expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ source: "chat", correlationId: "replay", taskId: null, attemptId: null, status: "completed" });
      const usage = telemetry.events(runs[0]!.traceId).filter(event => event.kind === "model.usage");
      expect(usage).toHaveLength(1); expect(usage[0]!.data.status).toBe("unknown");
      expect(usage[0]!.data).not.toHaveProperty("input_tokens");
      const count = telemetry.factCount(); await host.flushTelemetry(); expect(telemetry.factCount()).toBe(count);
    } finally { telemetry.close(); }
  } finally {
    await host?.close(); registry.close(); await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
