import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost, type RuntimeOutputEvent } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { readBuiltinSkill } from "../src/skills/host-skills.ts";

function streamed(parts: string[]): Response {
  return new Response(parts.map((content, index) => `data: ${JSON.stringify({
    id: "builtin-chat", object: "chat.completion.chunk", created: 0, model: "chat",
    choices: [{ index: 0, delta: { ...(index === 0 ? { role: "assistant" } : {}), content }, finish_reason: null }],
  })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

test("isolated chat consumes embedded documents without tools or leaking its request, then replays only the answer", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-builtin-chat-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const guide = readBuiltinSkill("voxloom-product-guide")!;
  const configuration = readBuiltinSkill("voxloom-product-guide", "references/configuration.md")!;
  expect(guide).toContain("# VoxLoom 产品指南");
  expect(configuration).toContain("# 配置、逻辑目录与生效时间");
  const requests: { messages: { role: string; content: string }[]; tools?: unknown[] }[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.json() as typeof requests[number]);
    if (requests.length === 1)
      return streamed(["`", "``json\n", '{ "voxloom_', 'builtin_read": [{"skill":"voxloom-product-guide",', '"path":"SKILL.md"}] }', "\n```"]);
    const system = requests.at(-1)!.messages[0]!.content;
    if (!system.includes(guide)) return streamed(["产品说明没有到达模型"]);
    if (requests.length === 2)
      return streamed(['{"voxloom_builtin_read":[{"skill":"voxloom-product-guide","path":"references/configuration.md"}]}']);
    return system.includes(configuration) ? streamed(["文档", "已读取。"]) : streamed(["配置说明没有到达模型"]);
  } });
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry,
      knowloomMcpUrl: () => { throw new Error("Chat cannot consult MCP"); } });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat",
      label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const input = { chatIsolation: true, correlationId: "builtin", sessionScopeId: "shared:room", workspaceId: "room",
      instructionRevision: 1, requestedCapabilities: ["read", "write"] as const, instructions: ["Agent"],
      modelId: "fixture:chat", message: "VoxLoom 支持哪些设置？" };
    const outputs: RuntimeOutputEvent[] = [];
    const result = await host.run(input, { onOutput: async event => { outputs.push(event); } });
    expect(result.resultText).toBe("文档已读取。");
    expect(requests).toHaveLength(3);
    expect(requests.every(request => (request.tools ?? []).length === 0)).toBe(true);
    expect(requests[0]!.messages[0]!.content).toContain("voxloom_builtin_read");
    expect(requests[0]!.messages[0]!.content).not.toContain(guide);
    expect(requests[1]!.messages[0]!.content).toContain(guide);
    expect(requests[1]!.messages[0]!.content).not.toContain(configuration);
    expect(requests[2]!.messages[0]!.content).toContain(configuration);
    expect(outputs.filter(event => event.kind === "delta").map(event => event.delta)).toEqual(["文档", "已读取。"]);
    await host.close();
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    const replay: RuntimeOutputEvent[] = [];
    expect((await host.run(input, { onOutput: async event => { replay.push(event); } })).resultText).toBe(result.resultText);
    expect(requests).toHaveLength(3);
    expect(replay.filter(event => event.kind === "delta")).toEqual(outputs.filter(event => event.kind === "delta"));
  } finally {
    await host?.close(); registry.close(); await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("isolated chat reads common account docs but refuses uninstalled provider docs while remaining tool-free", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-builtin-account-chat-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const requests: { messages: { role: string; content: string }[]; tools?: unknown[] }[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as typeof requests[number];
    requests.push(body);
    if (requests.length <= 2) return streamed([JSON.stringify({ voxloom_builtin_read: [{
      skill: "voxloom-connected-accounts", path: requests.length === 1 ? "SKILL.md" : "references/github.md",
    }] })]);
    const system = body.messages[0]!.content;
    const loaded = system.includes('<builtin_document skill="voxloom-connected-accounts" path="SKILL.md">')
      && !system.includes('<builtin_document skill="voxloom-connected-accounts" path="references/github.md">')
      && system.includes("The requested builtin document is unavailable.");
    return streamed([loaded ? "账号指南已读取，仅提供说明。" : "账号说明未到达模型"]);
  } });
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry,
      knowloomMcpUrl: () => { throw new Error("Chat cannot consult MCP"); } });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat",
      label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const outputs: RuntimeOutputEvent[] = [];
    const result = await host.run({ chatIsolation: true, correlationId: "account-docs", sessionScopeId: "shared:account-docs",
      workspaceId: "room", instructionRevision: 1, skills: [], requestedCapabilities: ["read", "write"], instructions: ["Agent"],
      modelId: "fixture:chat", message: "连接 GitHub 后怎么使用？" }, {
      onOutput: async event => { outputs.push(event); },
    });
    expect(result.status).toBe("completed");
    expect(result.resultText).toBe("账号指南已读取，仅提供说明。");
    expect(requests).toHaveLength(3);
    expect(requests.every(request => (request.tools ?? []).length === 0)).toBe(true);
    expect(requests[0]!.messages[0]!.content).not.toContain("<builtin_document");
    expect(outputs.filter(event => event.kind === "delta").map(event => event.delta)).toEqual([result.resultText]);
  } finally {
    await host?.close(); registry.close(); await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("isolated chat rejects arbitrary document scopes and bounds repeated requests at the actual model boundary", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-builtin-chat-limits-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const requests: { messages: { role: string; content: string }[]; tools?: unknown[] }[] = [];
  const counts = new Map<string, number>();
  const read = (skill: string, path: string) => JSON.stringify({ voxloom_builtin_read: [{ skill, path }] });
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as typeof requests[number];
    requests.push(body);
    const user = body.messages[1]!.content;
    const count = (counts.get(user) ?? 0) + 1;
    counts.set(user, count);
    if (user === "repeat") return streamed([read("voxloom-product-guide", "SKILL.md")]);
    if (count === 1) return streamed([user === "unknown"
      ? read("private-customer-skill", "SKILL.md") : read("voxloom-product-guide", "../../settings.json")]);
    const context = body.messages[0]!.content;
    const rejected = context.includes("The requested builtin document is unavailable.") &&
      !context.includes("private-customer-skill") && !context.includes("../../settings.json");
    return streamed([rejected ? "该内嵌说明不可用" : "错误地泄漏了请求"]);
  } });
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat",
      label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const input = { chatIsolation: true, sessionScopeId: "shared:limits", workspaceId: "room", instructionRevision: 1,
      requestedCapabilities: ["read", "write"] as const, instructions: ["Agent"], modelId: "fixture:chat" };
    for (const message of ["unknown", "traversal", "repeat"]) {
      const outputs: RuntimeOutputEvent[] = [];
      const result = await host.run({ ...input, correlationId: message, message }, {
        onOutput: async event => { outputs.push(event); },
      });
      expect(result.status).toBe("completed");
      expect(result.resultText).not.toContain("voxloom_builtin_read");
      expect(outputs.filter(event => event.kind === "delta").map(event => event.delta).join("")).toBe(result.resultText);
      if (message !== "repeat") expect(result.resultText).toBe("该内嵌说明不可用");
    }
    expect(Object.fromEntries(counts)).toEqual({ unknown: 2, traversal: 2, repeat: 3 });
    expect(requests.every(request => (request.tools ?? []).length === 0)).toBe(true);
  } finally {
    await host?.close(); registry.close(); await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("cancelling isolated chat during a builtin request prevents its follow-up model call", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-builtin-chat-cancel-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  let calls = 0;
  let release: (() => void) | undefined;
  let reached: (() => void) | undefined;
  const providerReached = new Promise<void>(resolve => { reached = resolve; });
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    calls++;
    await new Promise<void>(resolve => { release = resolve; reached?.(); });
    return streamed(['{"voxloom_builtin_read":[{"skill":"voxloom-product-guide"}]}']);
  } });
  let host: RuntimeHost | undefined;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat",
      label: "Chat", api_format: "openai", capabilities: ["text_generation"] });
    const outputs: RuntimeOutputEvent[] = [];
    let runtimeRunId = "";
    const run = host.run({ chatIsolation: true, correlationId: "cancel-docs", sessionScopeId: "shared:cancel",
      workspaceId: "room", instructionRevision: 1, requestedCapabilities: ["read"], instructions: ["Agent"],
      modelId: "fixture:chat", message: "Read product docs" }, {
      onStarted: async started => { runtimeRunId = started.runtimeRunId; },
      onOutput: async event => { outputs.push(event); },
    });
    await providerReached;
    await host.cancelCodingTask({ runtimeRunId, operationId: "cancel-docs" });
    release?.();
    const result = await run;
    expect(result.status).toBe("failed");
    expect(result.resultText).toBe("");
    expect(calls).toBe(1);
    expect(outputs.map(event => event.kind)).toEqual(["started", "discarded"]);
  } finally {
    release?.(); await host?.close(); registry.close(); await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
