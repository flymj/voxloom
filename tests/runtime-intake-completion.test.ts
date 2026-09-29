import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { llmGateway, sessionManager } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";

test("intake sends no tools to the model and creates no coding session or approval run", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-intake-completion-")));
  const paths = resolvePaths(root);
  const recordingDir = join(root, "recordings");
  const recordingKey = llmGateway.MODEL_RECORDING_ENV_VAR;
  const previousRecordingDir = process.env[recordingKey];
  process.env[recordingKey] = recordingDir;
  const decision = {
    schemaVersion: "voxloom.intake-decision.v2",
    status: "ready", route: "sync_answer", confidence: 0.95, source: "model",
  } as const;
  const wireRequests: Record<string, unknown>[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      wireRequests.push(await request.json() as Record<string, unknown>);
      const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
        `data: ${JSON.stringify({ id: "intake", object: "chat.completion.chunk", created: 0,
          model: "intake", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
      return new Response(
        chunk({ role: "assistant", content: JSON.stringify(decision) }, null) +
          chunk({}, "stop") + `data: ${JSON.stringify({ id: "intake", choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 2 } } })}\n\n` + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const registry = Registry.open(paths.registryDb);
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    await host.config("runtime.config.upsert_provider", {
      provider_id: "fixture", label: "Fixture", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "local-fixture",
    });
    await host.config("runtime.config.upsert_model", {
      model_id: "fixture:intake", provider_id: "fixture", upstream_model: "intake",
      label: "Intake", api_format: "openai", capabilities: ["text_generation", "tool_use", "vision"],
    });
    const result = await host.resolveIntake({
      agentId: "agent-intake-fixture", installationId: "installation-intake-fixture", inboxId: "inbox-intake-fixture",
      correlationId: "intake:no-plan", sessionScopeId: "intake:no-plan", workspaceId: "workspace",
      instructionRevision: 1, modelId: "fixture:intake", message: "这张图说明了什么？",
      currentTime: Date.UTC(2026, 8, 19), capabilityPacks: ["assistant", "coding"],
      codingWorkspace: { available: true, displayName: "VoxLoom" },
      conversationContext: [{ direction: "assistant", actorDisplayName: "助手", text: "请发图。" }],
      attachments: [{ mime: "image/png", filename: "diagram.png", dataBase64: "AAAA" }],
      remoteDelegates: [{ agentId: "cloud", displayName: "云端", summary: "公网调研" }],
    });
    expect(result).toEqual(decision);
    const recordings = readdirSync(recordingDir).filter((name) => name.endsWith(".json"));
    expect(recordings).toHaveLength(1);
    const recorded = JSON.parse(readFileSync(join(recordingDir, recordings[0]!), "utf8")) as {
      request: llmGateway.ModelRequest;
    };
    expect(recorded.request.tool_schemas).toEqual([]);
    expect(recorded.request.model_binding).toBe("fixture:intake");
    expect(recorded.request.options).toMatchObject({ enable_thinking: false });
    expect(recorded.request.messages).toHaveLength(2);
    const content = recorded.request.messages[1]!.content as Array<Record<string, unknown>>;
    expect(content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } });
    expect(JSON.parse(content[0]!.text as string)).toMatchObject({
      request: "这张图说明了什么？", current_time: "2026-09-19T00:00:00.000Z",
      recent_conversation: [{ direction: "assistant", actorDisplayName: "助手", text: "请发图。" }],
      remote_delegates: [{ agent_id: "cloud", display_name: "云端", summary: "公网调研" }],
    });
    expect(wireRequests).toHaveLength(1);
    expect(wireRequests[0]!.tools ?? []).toEqual([]);
    expect(registry.count("runtime_sessions")).toBe(0);
    const runtimeStore = new sessionManager.SqliteCodingSessionStore(join(paths.runtimeDataDir, "coding"));
    try {
      expect(runtimeStore.database.db.query("SELECT count(*) AS count FROM coding_sessions").get()).toEqual({ count: 0 });
      expect(runtimeStore.database.db.query("SELECT count(*) AS count FROM coding_runs").get()).toEqual({ count: 0 });
    } finally {
      runtimeStore.close();
    }
    await host.flushTelemetry();
    const telemetry = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
    try {
      const run = telemetry.runs().find(item => item.source === "intake");
      expect(run).toMatchObject({ agentId: "agent-intake-fixture", installationId: "installation-intake-fixture", taskId: null, attemptId: null, status: "completed" });
      const facts = telemetry.events(run!.traceId);
      expect(facts.some(event => event.kind === "model.usage" && event.data.input_tokens === 10 && event.data.output_tokens === 4)).toBe(true);
      expect(JSON.stringify(facts)).not.toContain("这张图说明了什么");
      expect(JSON.stringify(facts)).not.toContain("local-fixture");
      const count = telemetry.factCount(); await host.flushTelemetry(); expect(telemetry.factCount()).toBe(count);
    } finally { telemetry.close(); }
  } finally {
    await host?.close();
    registry.close();
    await provider.stop(true);
    if (previousRecordingDir === undefined) delete process.env[recordingKey];
    else process.env[recordingKey] = previousRecordingDir;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
