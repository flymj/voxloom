import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import type { KnowloomKbBrief } from "../src/knowledge/kb-briefs.ts";
import { RuntimeHost, type RuntimeOutputEvent } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

test("isolated chat shows bound KB briefs and carries the same host directory whatever the message asks", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-kb-brief-chat-")));
  const paths = resolvePaths(root);
  const asked: string[][] = [];
  const prompts: string[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { content: string }[] };
    prompts.push(body.messages[0]!.content);
    const chunk = (delta: Record<string, unknown>, reason: string | null) =>
      `data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    return new Response(chunk({ role: "assistant", content: "按资料回答。" }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  }});
  const registry = Registry.open(paths.registryDb);
  let host: RuntimeHost | undefined;
  try {
    const catalog = async (kbIds: readonly string[]): Promise<KnowloomKbBrief[]> => {
      asked.push([...kbIds]);
      return [
        { ref: "kb_etch", title: "刻蚀工艺手册", summary: "覆盖选择比与终点检测", documentCount: 12, queryable: true },
        { ref: "kb_other", title: "不该出现的库", summary: "机密目录", documentCount: 1, queryable: true },
      ];
    };
    host = await RuntimeHost.start({ paths, sessionStore: registry, knowloomKbCatalog: catalog });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai", base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat", label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const base = {
      sessionScopeId: "room", workspaceId: "room", instructionRevision: 1, requestedCapabilities: ["read"] as const,
      instructions: ["只根据已绑定的工艺资料回答。"], modelId: "fixture:chat", knowloomKbs: ["kb_etch"], chatIsolation: true,
    };
    const outputs: RuntimeOutputEvent[] = [];
    const ordinary = await host.run({ ...base, correlationId: "etch", message: "选择比怎么计算？" }, { onOutput: async (event) => { outputs.push(event); } });
    expect(ordinary.status).toBe("completed");
    expect(prompts[0]).toContain("刻蚀工艺手册");
    expect(prompts[0]).toContain("覆盖选择比与终点检测");
    expect(prompts[0]).not.toContain("不该出现的库");
    expect(prompts[0]).not.toContain("kb_etch");
    expect(prompts[0]).toContain("问的是其他产品时不要读这些说明");
    const product = await host.run({ ...base, correlationId: "product", sessionScopeId: "room-product", message: "VoxLoom 怎么配置定时任务？" });
    expect(product.status).toBe("completed");
    expect(prompts[1]).toContain("voxloom-product-guide");
    expect(prompts[1]).toContain("voxloom_builtin_read");
    // The provider's prefix cache survives a change of topic: the system prompt is byte-identical.
    expect(prompts[1]).toBe(prompts[0]!);
    expect(asked).toEqual([["kb_etch"], ["kb_etch"]]);
    expect(outputs.map((event) => event.kind)).toEqual(["started", "delta", "accepted"]);
  } finally {
    await host?.close();
    registry.close();
    await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
