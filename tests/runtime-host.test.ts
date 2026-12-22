import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import { IntakeContractError } from "../src/intake/intake-model.ts";
import {
  codingTaskRequestedCapabilities,
  conversationRunAuthority,
  mapRuntimeRunStatus,
  runtimeRequestedMode,
  codingTaskRequestedMode,
  RuntimeHost,
  RuntimeHostError,
  type GenericRunInput,
  type RuntimeRunOptions,
  type RuntimeOutputEvent,
} from "../src/runtime/runtime-host.ts";

test("coding Runtime requests write-eligible Build (documented ceiling; repo scope stays read_only)", () => {
  expect(codingTaskRequestedCapabilities(false)).toEqual(["read", "write"]);
  expect(codingTaskRequestedCapabilities(true)).toEqual(["read", "write"]);
});

test("conversation Runs are general; the durable coding task keeps Build/Plan", () => {
  expect(runtimeRequestedMode(["read"])).toBe("general");
  expect(runtimeRequestedMode(["read", "write"])).toBe("general");
});

test("the durable coding task keeps Build only on a write-eligible session", () => {
  expect(codingTaskRequestedMode(["read"])).toBe("plan");
  expect(codingTaskRequestedMode(["read", "write"])).toBe("build");
});

test("conversation with a coding workspace requests the coding tool surface", () => {
  expect(conversationRunAuthority({ mayWrite: false })).toEqual({
    requestedCapabilities: ["read"],
  });
  expect(conversationRunAuthority({
    mayWrite: true,
    codingWorkspaceRoot: null,
  })).toEqual({
    requestedCapabilities: ["read"],
  });
  expect(conversationRunAuthority({
    mayWrite: true,
    codingWorkspaceRoot: "/authorized/repo",
  })).toEqual({
    requestedCapabilities: ["read", "write"],
    repositoryRoot: "/authorized/repo",
  });
});
import { Registry } from "../src/storage/registry.ts";

test("run status mapping keeps partial distinct instead of flattening to failed", () => {
  expect(mapRuntimeRunStatus("completed")).toBe("completed");
  expect(mapRuntimeRunStatus("partial")).toBe("partial");
  expect(mapRuntimeRunStatus("failed")).toBe("failed");
  expect(mapRuntimeRunStatus("cancelled")).toBe("failed");
  expect(mapRuntimeRunStatus("")).toBe("failed");
});

test("unified intake resolves route and coding brief in one tool-free model completion", async () => {
  const calls: Parameters<RuntimeHost["completePrompt"]>[0][] = [];
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "completePrompt", {
    value: async (input: Parameters<RuntimeHost["completePrompt"]>[0]) => {
      calls.push(input);
      return JSON.stringify({
          schemaVersion: "voxloom.intake-decision.v1",
          status: "ready",
          route: "coding_task",
          confidence: 0.96,
          requiresWrite: false,
          brief: {
            schemaVersion: "voxloom.coding-task-brief.v1",
            intention: "解释 VoxLoom 与 Aerie 的关系",
            steps: ["定位集成边界", "追踪调用路径"],
            deliverables: ["有源码依据的说明"],
            source: "model",
          },
          source: "model",
        });
    },
  });

  const result = await host.resolveIntake({
    correlationId: "intake:inbox-1",
    sessionScopeId: "intake:inbox-1",
    workspaceId: "workspace-1",
    instructionRevision: 2,
    modelId: "fixture:model",
    message: "我想理解一下voxloom和aerie的关系",
    currentTime: Date.UTC(2026, 7, 30),
    codingWorkspace: { available: true, displayName: "VoxLoom" },
  });

  expect(result).toMatchObject({
    route: "coding_task",
    requiresWrite: false,
    brief: { steps: ["定位集成边界", "追踪调用路径"] },
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    requestId: "voxloom:intake:inbox-1",
    modelId: "fixture:model",
  });
  expect(calls[0]?.message).not.toContain("repositoryRoot");
  expect(JSON.parse(calls[0]!.message)).toMatchObject({
    current_time: "2026-08-30T00:00:00.000Z",
    routing_defaults: {
      recent_window_days: 7,
      silent_repository_days: 90,
    },
  });
  expect(calls[0]?.systemPrompt).toContain("低风险");
  expect(calls[0]?.systemPrompt).toContain("最近 7 天");
  expect(calls[0]?.systemPrompt).toContain("中等置信度");
});

test("invalid unified intake projections carry a deterministic contract error", async () => {
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "completePrompt", {
    value: async () => "[]",
  });

  let caught: unknown = null;
  try {
    await host.resolveIntake({
      correlationId: "intake:invalid",
      sessionScopeId: "intake:invalid",
      workspaceId: "workspace-1",
      instructionRevision: 1,
      modelId: "fixture:model",
      message: "解释实现",
      codingWorkspace: { available: true, displayName: "VoxLoom" },
    });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(IntakeContractError);
});

test("unified intake recovers a fenced final decision instead of failing the inbox", async () => {
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "completePrompt", {
    value: async () => [
        "判断结果：",
        "```json",
        JSON.stringify({
          schemaVersion: "voxloom.intake-decision.v2",
          status: "ready",
          route: "sync_answer",
          confidence: 0.9,
          reasoning: "一般知识即可回答",
          source: "model",
        }),
        "```",
      ].join("\n"),
  });

  await expect(host.resolveIntake({
    correlationId: "intake:fenced",
    sessionScopeId: "intake:fenced",
    workspaceId: "workspace-1",
    instructionRevision: 1,
    modelId: "fixture:model",
    message: "所以你是单线程按顺序返回的吗？",
    codingWorkspace: { available: true, displayName: "VoxLoom" },
  })).resolves.toMatchObject({ route: "sync_answer", confidence: 0.9 });
});

test("unified intake never submits or cancels a coding run to classify a message", async () => {
  const calls: Parameters<RuntimeHost["completePrompt"]>[0][] = [];
  const host = intakeHostWith(calls);
  Object.defineProperty(host, "run", {
    value: async () => { throw new Error("intake must not enter an agent run"); },
  });
  Object.defineProperty(host, "cancelCodingTask", {
    value: async () => { throw new Error("intake must not need a run cancellation"); },
  });

  await expect(host.resolveIntake(intakeInput)).resolves.toMatchObject({
    status: "ready",
    route: "sync_answer",
  });
  expect(calls).toHaveLength(1);
});

const intakeInput = {
  correlationId: "intake:inbox-1",
  sessionScopeId: "intake:inbox-1",
  workspaceId: "workspace-1",
  instructionRevision: 2,
  modelId: "fixture:model",
  message: "帮我确认这个开源库的许可证是否允许商用",
  codingWorkspace: { available: true, displayName: "VoxLoom" },
};

function intakeHostWith(calls: Parameters<RuntimeHost["completePrompt"]>[0][]): RuntimeHost {
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "completePrompt", {
    value: async (input: Parameters<RuntimeHost["completePrompt"]>[0]) => {
      calls.push(input);
      return JSON.stringify({
          schemaVersion: "voxloom.intake-decision.v2",
          status: "ready",
          route: "sync_answer",
          confidence: 0.95,
          source: "model",
        });
    },
  });
  return host;
}

test("the intake prompt says nothing about delegation when no remote delegate exists", async () => {
  const calls: Parameters<RuntimeHost["completePrompt"]>[0][] = [];
  await intakeHostWith(calls).resolveIntake(intakeInput);
  const instructions = calls[0]!.systemPrompt;
  expect(instructions).toContain("三种结构之一");
  expect(instructions).toContain("不得输出绝对路径");
  expect(instructions).not.toContain("remote_delegate");
  expect(instructions).not.toContain("remote_delegates");
  expect(instructions).not.toContain("远程委派");
  expect(JSON.parse(calls[0]!.message)).not.toHaveProperty("remote_delegates");
});

test("the intake prompt offers remote_delegate and warns it has no team knowledge when a roster exists", async () => {
  const calls: Parameters<RuntimeHost["completePrompt"]>[0][] = [];
  await intakeHostWith(calls).resolveIntake({
    ...intakeInput,
    remoteDelegates: [
      {
        agentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
        displayName: "远端专家",
        summary: "在云端沙箱里执行独立的调研与验证任务。",
      },
      {
        agentId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        displayName: "许可证审查",
        summary: "核对开源许可证条款。",
      },
    ],
  });
  const instructions = calls[0]!.systemPrompt;
  expect(instructions).toContain("四种结构之一");
  expect(instructions).toContain('"route":"remote_delegate"');
  expect(instructions).toContain('"delegateAgentId"');
  expect(instructions).toContain("不得输出绝对路径");
  // Section 7.1: a delegate is a different venue, not a better assistant.
  expect(instructions).toContain("读不到本会话绑定的任何团队知识库");
  expect(instructions).toContain("不是更强的助手");
  expect(instructions).toContain("正确选择是本地路由");
  expect(instructions).toContain("逐字取自");
  expect(JSON.parse(calls[0]!.message)).toMatchObject({
    remote_delegates: [
      {
        agent_id: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
        display_name: "远端专家",
        summary: "在云端沙箱里执行独立的调研与验证任务。",
      },
      {
        agent_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        display_name: "许可证审查",
        summary: "核对开源许可证条款。",
      },
    ],
  });
});

test("an empty delegate roster is indistinguishable from no roster at all", async () => {
  const calls: Parameters<RuntimeHost["completePrompt"]>[0][] = [];
  await intakeHostWith(calls).resolveIntake({ ...intakeInput, remoteDelegates: [] });
  const instructions = calls[0]!.systemPrompt;
  expect(instructions).toContain("三种结构之一");
  expect(instructions).not.toContain("remote_delegate");
  expect(JSON.parse(calls[0]!.message)).not.toHaveProperty("remote_delegates");
});

const processLifetimeRoots: string[] = [];
process.once("exit", () => {
  for (const root of processLifetimeRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function modelImageHost(catalog: Record<string, Record<string, unknown>>) {
  const methods: string[] = [];
  const handle = {
    async dispatch(method: string) {
      methods.push(method);
      const result = method === "runtime.config.get"
        ? { config: { catalog } }
        : method === "runtime.model.complete_prompt"
          ? { content: "文字回答" }
          : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, {
    paths: resolvePaths(join(tmpdir(), "voxloom-image-capability-fixture")),
    sessionStore: {},
  }, undefined, null]) as RuntimeHost;
  return { host, methods };
}

test("image support follows explicit catalog declarations rather than a model name", async () => {
  const { host } = modelImageHost({
    "fixture-text-only": {
      model: "fixture-text-only",
      capabilities: ["text_generation", "streaming", "tool_use"],
    },
    "fixture:vision": { capabilities: ["text_generation", "image_input"] },
    "fixture:legacy-vision": { capabilities: ["text_generation"], supports_vision: true },
    "fixture:vision-disabled": { capabilities: ["text_generation", "image_input"], supports_vision: false },
  });
  expect(await host.supportsImageInput("fixture-text-only")).toBe(false);
  expect(await host.supportsImageInput("fixture:vision")).toBe(true);
  expect(await host.supportsImageInput("fixture:legacy-vision")).toBe(true);
  expect(await host.supportsImageInput("fixture:vision-disabled")).toBe(false);
  expect(await host.supportsImageInput("fixture:missing")).toBe(false);
});

test("image completion fails clearly before a text-only model request", async () => {
  const { host, methods } = modelImageHost({
    "fixture-text-only": {
      model: "fixture-text-only",
      capabilities: ["text_generation", "streaming", "tool_use"],
    },
  });
  const request = {
    requestId: "image-intake",
    modelId: "fixture-text-only",
    systemPrompt: "判断消息类型",
    message: "看看图片",
    attachments: [{ mime: "image/png", filename: "image.png", dataBase64: "aW1hZ2U=" }],
  };
  await expect(host.completePrompt(request)).rejects.toMatchObject({
    code: "runtime_model_image_unsupported",
    retryable: false,
  });
  expect(methods).not.toContain("runtime.model.complete_prompt");
  await expect(host.completePrompt({ ...request, attachments: [] })).resolves.toBe("文字回答");
});

test("isolated chat submits the selected thinking effort and keeps the legacy default for null", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-chat-thinking-"));
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  const completions: Record<string, unknown>[] = [];
  let profileChecks = 0;
  let profileAvailable = true;
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.config.coding_models") {
        profileChecks += 1;
        return { status: 200, payload: { ok: true, result: { models: [{
          model_id: "fixture:model",
          reasoning_profile: { param_format: "openai_reasoning_effort", levels: profileAvailable ? ["high", "none"] : [] },
        }] } } };
      }
      if (method !== "runtime.model.complete_prompt") throw new Error(`Unexpected Runtime dispatch: ${method}`);
      completions.push(params);
      return { status: 200, payload: { ok: true, result: { content: "回答" } } };
    },
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: {} }, undefined, null]) as RuntimeHost;
  const input = {
    chatIsolation: true,
    sessionScopeId: "chat-thinking",
    workspaceId: "workspace-thinking",
    instructionRevision: 1,
    requestedCapabilities: ["read"] as const,
    instructions: ["回答问题"],
    modelId: "fixture:model",
    message: "你好",
  };
  try {
    const first = await host.run({ ...input, correlationId: "explicit", thinkingEffort: "high" });
    await host.run({ ...input, correlationId: "explicit-none", thinkingEffort: "none" });
    profileAvailable = false;
    const replay = await host.run({ ...input, correlationId: "explicit", thinkingEffort: "high" });
    expect(replay.runtimeRunId).toBe(first.runtimeRunId);
    await host.run({ ...input, correlationId: "default", thinkingEffort: null });
    expect(completions.map((request) => request.options)).toEqual([
      { reasoning_effort: "high" },
      { reasoning_effort: "none" },
      { enable_thinking: false },
    ]);
    expect(profileChecks).toBe(2);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("direct completion rejects an unsupported thinking format before model submission", async () => {
  const methods: string[] = [];
  const handle = {
    async dispatch(method: string) {
      methods.push(method);
      if (method !== "runtime.config.coding_models") throw new Error(`Unexpected Runtime dispatch: ${method}`);
      return { status: 200, payload: { ok: true, result: { models: [{
        model_id: "fixture:model",
        reasoning_profile: { param_format: "anthropic_thinking", levels: ["high"] },
      }] } } };
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, {
    paths: resolvePaths(join(tmpdir(), "voxloom-unsupported-thinking-fixture")),
    sessionStore: {},
  }, undefined, null]) as RuntimeHost;

  await expect(host.completePrompt({
    requestId: "unsupported-thinking",
    modelId: "fixture:model",
    thinkingEffort: "high",
    systemPrompt: "回答问题",
    message: "你好",
  })).rejects.toMatchObject({ code: "runtime_model_thinking_unsupported", retryable: false });
  expect(methods).toEqual(["runtime.config.coding_models"]);
});

test("ordinary Runtime submission carries thinking effort in model_options only when selected", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-run-thinking-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const submissions: Record<string, unknown>[] = [];
  const receipts = new Map<string, string>();
  const runFor = (runId: string) => ({ run_id: runId, session_id: "session-thinking",
    client_request_id: [...receipts].find(([, id]) => id === runId)?.[0],
    mcp_scope: { schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [] } });
  let supportsMax = true;
  let profileChecks = 0;
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        const runId = receipts.get(String(params.client_request_id));
        if (runId !== undefined) return { status: 200, payload: { ok: true, result: {
          receipt: { run_id: runId }, run: runFor(runId),
        } } };
        return { status: 404, payload: { ok: false, error: { code: "not_found" } } };
      }
      if (method === "runtime.config.coding_models") {
        profileChecks += 1;
        return { status: 200, payload: { ok: true, result: { models: [{
          model_id: "fixture:model",
          reasoning_profile: { param_format: "moonshot_reasoning_effort", levels: supportsMax ? { max: 16384 } : { low: 1024 } },
        }] } } };
      }
      const result = method === "runtime.coding.capabilities"
        ? { runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128,
          empty_selection: "deny_all", unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow",
        } }
        : method === "runtime.coding.mcp_status"
          ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] } }
        : method === "runtime.coding.register_repository"
        ? { repository: { repository_id: "repo-thinking" } }
        : method === "runtime.coding.create_session"
          ? { session: { session_id: "session-thinking", capability_defaults: ["read"] } }
          : method === "runtime.coding.submit_run"
            ? (() => {
                submissions.push(params);
                const runId = `run-thinking-${submissions.length}`;
                receipts.set(String(params.client_request_id), runId);
                return { receipt: { run_id: runId }, run: runFor(runId) };
              })()
            : method === "runtime.coding.get_run"
              ? { run: runFor(String(params.run_id)), task: { status: "completed", message: "回答", error: "" } }
              : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  const input = {
    sessionScopeId: "scope-thinking",
    workspaceId: "workspace-thinking",
    instructionRevision: 1,
    requestedCapabilities: ["read"] as const,
    instructions: ["回答问题"],
    modelId: "fixture:model",
    message: "你好",
  };
  try {
    const first = await host.run({ ...input, correlationId: "explicit", thinkingEffort: "max" });
    supportsMax = false;
    const replay = await host.run({ ...input, correlationId: "explicit", thinkingEffort: "max" });
    expect(replay.runtimeRunId).toBe(first.runtimeRunId);
    await expect(host.run({ ...input, correlationId: "unsupported", thinkingEffort: "max" }))
      .rejects.toMatchObject({ code: "runtime_model_thinking_unsupported", retryable: false });
    await host.run({ ...input, correlationId: "default", thinkingEffort: null });
    await host.run({ ...input, correlationId: "auto", thinkingEffort: "auto" });
    expect(submissions[2]?.model_options).toEqual({ thinking: "auto" });
    expect(submissions[0]?.model_options).toEqual({ reasoning_effort: "max" });
    expect(submissions[1]).not.toHaveProperty("model_options");
    expect(profileChecks).toBe(2);
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("model options per thinking format on both run paths: none, a level, default and auto", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-run-formats-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const submissions: Record<string, unknown>[] = [];
  const completions: Record<string, unknown>[] = [];
  const receipts = new Map<string, string>();
  const runFor = (runId: string) => ({ run_id: runId, session_id: "session-formats",
    client_request_id: [...receipts].find(([, id]) => id === runId)?.[0],
    mcp_scope: { schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [] } });
  let profile: Record<string, unknown> = {};
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        const runId = receipts.get(String(params.client_request_id));
        return runId === undefined ? { status: 404, payload: { ok: false, error: { code: "not_found" } } }
          : { status: 200, payload: { ok: true, result: { receipt: { run_id: runId }, run: runFor(runId) } } };
      }
      if (method === "runtime.config.coding_models") return { status: 200, payload: { ok: true, result: { models: [{ model_id: "fixture:model", reasoning_profile: profile }] } } };
      if (method === "runtime.model.complete_prompt") { completions.push(params); return { status: 200, payload: { ok: true, result: { content: "回答" } } }; }
      const result = method === "runtime.coding.capabilities"
        ? { runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128,
          empty_selection: "deny_all", unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow",
        } }
        : method === "runtime.coding.mcp_status"
          ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] } }
        : method === "runtime.coding.register_repository" ? { repository: { repository_id: "repo-formats" } }
        : method === "runtime.coding.create_session" ? { session: { session_id: "session-formats", capability_defaults: ["read"] } }
        : method === "runtime.coding.submit_run"
          ? (() => { submissions.push(params); const runId = `run-formats-${submissions.length}`; receipts.set(String(params.client_request_id), runId); return { receipt: { run_id: runId }, run: runFor(runId) }; })()
          : method === "runtime.coding.get_run" ? { run: runFor(String(params.run_id)), task: { status: "completed", message: "回答", error: "" } }
          : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  const input = { sessionScopeId: "scope-formats", workspaceId: "workspace-formats", instructionRevision: 1, requestedCapabilities: ["read"] as const,
    instructions: ["回答问题"], modelId: "fixture:model", message: "你好" };
  const table = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const cases: Array<{ name: string; profile: Record<string, unknown>; none: unknown; level: [string, unknown] }> = [
    { name: "anthropic budget", profile: { param_format: "anthropic_thinking", levels: { min: 1024, max: 64000 }, effort_levels: [...table, "none"], off_allowed: true }, none: { enable_thinking: false }, level: ["xhigh", { reasoning_effort: "xhigh" }] },
    { name: "bailian budget", profile: { param_format: "bailian_thinking", levels: { min: 1024, max: 38912 }, effort_levels: [...table, "none"], off_allowed: true }, none: { enable_thinking: false }, level: ["low", { reasoning_effort: "low" }] },
    { name: "toggle", profile: { param_format: "moonshot_thinking_toggle", levels: [], effort_levels: [], off_allowed: true }, none: { enable_thinking: false }, level: ["medium", { enable_thinking: true }] },
    { name: "effort with none level", profile: { param_format: "openai_reasoning_effort", levels: ["none", "high"] }, none: { reasoning_effort: "none" }, level: ["high", { reasoning_effort: "high" }] },
    { name: "effort off by flag", profile: { param_format: "openai_reasoning_effort", levels: ["high"], off_allowed: true }, none: { enable_thinking: false }, level: ["high", { reasoning_effort: "high" }] },
  ];
  try {
    for (const item of cases) {
      profile = item.profile;
      const tag = item.name.replaceAll(" ", "-");
      const submitted = async (effort: string | null, id: string) => {
        const before = submissions.length;
        await host.run({ ...input, correlationId: `${tag}-${id}`, thinkingEffort: effort as never });
        return submissions.slice(before)[0]?.model_options;
      };
      expect([item.name, "submit none", await submitted("none", "none")]).toEqual([item.name, "submit none", item.none]);
      expect([item.name, "submit level", await submitted(item.level[0], "level")]).toEqual([item.name, "submit level", item.level[1]]);
      expect([item.name, "submit auto", await submitted("auto", "auto")]).toEqual([item.name, "submit auto", { thinking: "auto" }]);
      expect(await submitted(null, "default")).toBeUndefined();
      const complete = async (effort: string | null) => {
        const before = completions.length;
        await host.completePrompt({ requestId: `${tag}-${String(effort)}`, modelId: "fixture:model", systemPrompt: "s", message: "m", thinkingEffort: effort as never } as never);
        return completions.slice(before)[0]?.options;
      };
      expect([item.name, "complete none", await complete("none")]).toEqual([item.name, "complete none", item.none]);
      expect([item.name, "complete level", await complete(item.level[0])]).toEqual([item.name, "complete level", item.level[1]]);
      expect(await complete("auto")).toEqual({ thinking: "auto" });
      expect(await complete(null)).toEqual({ enable_thinking: false });
    }
    // A forced-thinking model, and a budget row from an older Runtime (no effort_levels), offer no level: the run is refused, not guessed at.
    for (const refused of [
      { param_format: "anthropic_thinking_required", levels: { min: 1024, max: 8192 }, effort_levels: [], off_allowed: false },
      { param_format: "anthropic_thinking", levels: { min: 1024, max: 8192 } },
    ]) {
      profile = refused;
      await expect(host.run({ ...input, correlationId: `refused-${refused.param_format}`, thinkingEffort: "low" })).rejects.toMatchObject({ code: "runtime_model_thinking_unsupported" });
    }
    // A thinking-only budget model (no none level) refuses an off request but takes a level.
    profile = { param_format: "bailian_thinking", levels: { min: 1, max: 8192 }, effort_levels: table, off_allowed: false };
    await expect(host.run({ ...input, correlationId: "qwq-none", thinkingEffort: "none" })).rejects.toMatchObject({ code: "runtime_model_thinking_unsupported" });
    await host.run({ ...input, correlationId: "qwq-high", thinkingEffort: "high" });
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a thinking switch model is driven by enable_thinking in model_options, never by reasoning_effort", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-run-toggle-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const submissions: Record<string, unknown>[] = [];
  const receipts = new Map<string, string>();
  const runFor = (runId: string) => ({ run_id: runId, session_id: "session-thinking",
    client_request_id: [...receipts].find(([, id]) => id === runId)?.[0],
    mcp_scope: { schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [] } });
  let supportsMax = true;
  let profileChecks = 0;
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        const runId = receipts.get(String(params.client_request_id));
        if (runId !== undefined) return { status: 200, payload: { ok: true, result: {
          receipt: { run_id: runId }, run: runFor(runId),
        } } };
        return { status: 404, payload: { ok: false, error: { code: "not_found" } } };
      }
      if (method === "runtime.config.coding_models") {
        profileChecks += 1;
        return { status: 200, payload: { ok: true, result: { models: [{
          model_id: "fixture:model",
          reasoning_profile: { param_format: "moonshot_thinking_toggle", levels: supportsMax ? ["enabled", "disabled"] : ["enabled"], default: "enabled" },
        }] } } };
      }
      const result = method === "runtime.coding.capabilities"
        ? { runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128,
          empty_selection: "deny_all", unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow",
        } }
        : method === "runtime.coding.mcp_status"
          ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] } }
        : method === "runtime.coding.register_repository"
        ? { repository: { repository_id: "repo-thinking" } }
        : method === "runtime.coding.create_session"
          ? { session: { session_id: "session-thinking", capability_defaults: ["read"] } }
          : method === "runtime.coding.submit_run"
            ? (() => {
                submissions.push(params);
                const runId = `run-thinking-${submissions.length}`;
                receipts.set(String(params.client_request_id), runId);
                return { receipt: { run_id: runId }, run: runFor(runId) };
              })()
            : method === "runtime.coding.get_run"
              ? { run: runFor(String(params.run_id)), task: { status: "completed", message: "回答", error: "" } }
              : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  const input = {
    sessionScopeId: "scope-thinking",
    workspaceId: "workspace-thinking",
    instructionRevision: 1,
    requestedCapabilities: ["read"] as const,
    instructions: ["回答问题"],
    modelId: "fixture:model",
    message: "你好",
  };
  try {
    await host.run({ ...input, correlationId: "off", thinkingEffort: "none" });
    await host.run({ ...input, correlationId: "on", thinkingEffort: "medium" });
    await host.run({ ...input, correlationId: "auto", thinkingEffort: "auto" });
    await host.run({ ...input, correlationId: "default", thinkingEffort: null });
    expect(submissions[0]?.model_options).toEqual({ enable_thinking: false });
    expect(submissions[1]?.model_options).toEqual({ enable_thinking: true });
    expect(submissions[2]?.model_options).toEqual({ thinking: "auto" });
    expect(submissions[3]).not.toHaveProperty("model_options");
    // "high" is not a level of a switch; and once the profile stops listing the disabled mode, "none" is refused too.
    await expect(host.run({ ...input, correlationId: "high", thinkingEffort: "high" })).rejects.toMatchObject({ code: "runtime_model_thinking_unsupported" });
    supportsMax = false;
    await expect(host.run({ ...input, correlationId: "off-gone", thinkingEffort: "none" })).rejects.toMatchObject({ code: "runtime_model_thinking_unsupported" });
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("direct completion on a thinking switch sends enable_thinking false for none and true for an on level", async () => {
  const completions: Record<string, unknown>[] = [];
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.config.coding_models") return { status: 200, payload: { ok: true, result: { models: [{
        model_id: "fixture:model", reasoning_profile: { param_format: "moonshot_thinking_toggle", levels: ["enabled", "disabled"] },
      }] } } };
      if (method !== "runtime.model.complete_prompt") throw new Error(`Unexpected Runtime dispatch: ${method}`);
      completions.push(params);
      return { status: 200, payload: { ok: true, result: { content: "回答" } } };
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths: resolvePaths(join(tmpdir(), "voxloom-toggle-complete-fixture")), sessionStore: {} }, undefined, null]) as RuntimeHost;
  const base = { modelId: "fixture:model", systemPrompt: "回答问题", message: "你好" };
  await host.completePrompt({ ...base, requestId: "toggle-off", thinkingEffort: "none" });
  await host.completePrompt({ ...base, requestId: "toggle-on", thinkingEffort: "medium" });
  expect(completions.map(request => request.options)).toEqual([{ enable_thinking: false }, { enable_thinking: true }]);
});

test("Runtime submission carries text_guards only for trusted installation opt-ins", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-run-guards-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const submissions: Record<string, unknown>[] = [];
  const receipts = new Map<string, string>();
  const runFor = (runId: string) => ({ run_id: runId, session_id: "session-thinking",
    client_request_id: [...receipts].find(([, id]) => id === runId)?.[0],
    mcp_scope: { schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [] } });
  let supportsMax = true;
  let profileChecks = 0;
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        const runId = receipts.get(String(params.client_request_id));
        if (runId !== undefined) return { status: 200, payload: { ok: true, result: {
          receipt: { run_id: runId }, run: runFor(runId),
        } } };
        return { status: 404, payload: { ok: false, error: { code: "not_found" } } };
      }
      if (method === "runtime.config.coding_models") {
        profileChecks += 1;
        return { status: 200, payload: { ok: true, result: { models: [{
          model_id: "fixture:model",
          reasoning_profile: { param_format: "moonshot_reasoning_effort", levels: supportsMax ? { max: 16384 } : { low: 1024 } },
        }] } } };
      }
      const result = method === "runtime.coding.capabilities"
        ? { runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128,
          empty_selection: "deny_all", unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow",
        } }
        : method === "runtime.coding.mcp_status"
          ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] } }
        : method === "runtime.coding.register_repository"
        ? { repository: { repository_id: "repo-thinking" } }
        : method === "runtime.coding.create_session"
          ? { session: { session_id: "session-thinking", capability_defaults: ["read"] } }
          : method === "runtime.coding.submit_run"
            ? (() => {
                submissions.push(params);
                const runId = `run-thinking-${submissions.length}`;
                receipts.set(String(params.client_request_id), runId);
                return { receipt: { run_id: runId }, run: runFor(runId) };
              })()
            : method === "runtime.coding.get_run"
              ? { run: runFor(String(params.run_id)), task: { status: "completed", message: "回答", error: "" } }
              : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  const input = {
    sessionScopeId: "scope-thinking",
    workspaceId: "workspace-thinking",
    instructionRevision: 1,
    requestedCapabilities: ["read"] as const,
    instructions: ["回答问题"],
    modelId: "fixture:model",
    message: "你好",
  };
  try {
    const on = { incompleteTurn: true, language: false, fragmentary: false, emptyDeliveryWording: true, conversationCollapse: false };
    const off = { incompleteTurn: false, language: false, fragmentary: false, emptyDeliveryWording: false, conversationCollapse: false };
    await host.run({ ...input, correlationId: "g-on", textGuards: on });
    await host.run({ ...input, correlationId: "g-off", textGuards: off });
    await host.run({ ...input, correlationId: "g-none" });
    expect(submissions[0]?.text_guards).toEqual({ incomplete_turn: true, language: false, fragmentary: false, empty_delivery_wording: true, conversation_collapse: false });
    expect(submissions[1]).not.toHaveProperty("text_guards");
    expect(submissions[2]).not.toHaveProperty("text_guards");
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

class RecordingGateway implements llmGateway.ModelGateway {
  readonly requests: llmGateway.ModelRequest[] = [];

  constructor(private readonly delegate: llmGateway.ModelGateway) {}

  async *astream(request: llmGateway.ModelRequest) {
    // Record the agent conversation separately from the independent examiner.
    if (request.purpose === "completion_confirmation") {
      yield { kind: "model.content.delta" as const, payload: { delta: '{"aligned":true,"gaps":[]}' } };
      yield { kind: "model.stop" as const, payload: { reason: "stop" } };
      return;
    }
    this.requests.push(request);
    for await (const event of this.delegate.astream(request)) yield event;
  }
}

test("selected thinking effort reaches the embedded Runtime model request", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-thinking-request-"));
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: {
      "fixture:model": {
        id: "fixture:model",
        provider: "fixture",
        label: "Fixture",
        capabilities: ["text_generation"],
        reasoning_profile: {
          param_format: "openai_reasoning_effort",
          levels: ["high"],
          default: "high",
          source: "user",
        },
      },
    },
  }));
  const gateway = new RecordingGateway(new llmGateway.ScriptedCorpusGateway([[
    { kind: "model.request.started", payload: { request_id: "thinking-request" } },
    { kind: "model.content.delta", payload: { delta: "已完成。" } },
    { kind: "model.stop", payload: { reason: "stop" } },
  ]]));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  try {
    const result = await host.run({
      correlationId: "thinking-request",
      sessionScopeId: "thinking-session",
      workspaceId: "thinking-workspace",
      instructionRevision: 1,
      requestedCapabilities: ["read"],
      instructions: ["简明回答"],
      modelId: "fixture:model",
      thinkingEffort: "high",
      message: "你好",
    });
    expect(result.status).toBe("completed");
    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]?.options.reasoning_effort).toBe("high");
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function suspendedRuntimeHost(input: {
  initialStatus: string;
  suspendedStatus: string;
  wait: Record<string, unknown>;
  questions?: Record<string, unknown>[];
  settledResult?: string;
  projectionDelayReads?: number;
}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-suspension-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  let projectionReads = 0;
  const handle = {
    async dispatch(method: string) {
      const result = (() => {
        switch (method) {
          case "runtime.coding.register_repository":
            return { repository: { repository_id: "repo-wait" } };
          case "runtime.coding.create_session":
            return { session: { session_id: "session-wait", capability_defaults: ["read"] } };
          case "runtime.coding.lookup_submission":
            return {
              receipt: { run_id: "run-wait" },
              run: { run_id: "run-wait", session_id: "session-wait" },
            };
          case "runtime.coding.get_run":
            return { task: { task_id: "task-wait", status: input.initialStatus, message: input.settledResult ?? "", error: "" } };
          case "runtime.coding.delivery_state":
            if (projectionReads++ < (input.projectionDelayReads ?? 0)) {
              return { delivery_state: { status: "running", wait: {}, questions: [] } };
            }
            return { delivery_state: { status: input.settledResult === undefined ? input.suspendedStatus : "completed", wait: input.wait, questions: input.questions ?? [] } };
          default:
            throw new Error(`Unexpected Runtime dispatch: ${method}`);
        }
      })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents(_runId: string, afterSequence: number) {
      if (afterSequence < 7) {
        yield {
          type: "run.suspended", sequence: 7, occurred_at: 1,
          data: { status: input.suspendedStatus, wait: input.wait },
        };
      }
      if (input.settledResult !== undefined) return;
      // The actual Runtime tail stays open until the question is answered.
      // Throwing here catches a consumer that would park indefinitely.
      throw new Error("RuntimeHost kept following a suspended Run");
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined]) as RuntimeHost;
  return {
    host,
    input: {
      correlationId: "inbox-wait", sessionScopeId: "scope-wait",
      workspaceId: "workspace-wait", instructionRevision: 1,
      requestedCapabilities: ["read"], instructions: [],
      modelId: "fixture:model", message: "继续处理",
    } satisfies GenericRunInput,
    close() {
      registry.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("returns the actual clarification when a live Runtime Run suspends", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "running",
    suspendedStatus: "waiting_user",
    wait: {
      kind: "user", question_id: "question-private-id",
      questions: [{
        question: "应兼容哪个插件格式？",
        options: [{ label: "当前会话提供的格式", description: "按已有示例处理" }],
      }],
    },
  });
  try {
    const result = await fixture.host.run(fixture.input);
    expect(result.status).toBe("partial");
    expect(result.resultText).toContain("应兼容哪个插件格式？");
    expect(result.resultText).toContain("当前会话提供的格式");
    expect(result.resultText).not.toContain("question-private-id");
  } finally {
    fixture.close();
  }
});

test("renders canonical suspension questions once instead of repeating the legacy summary", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "running", suspendedStatus: "waiting_user",
    wait: {
      kind: "user", question_id: "question-current",
      prompt: "确认按以上摘要创建定时提醒吗？",
      choices: [{ label: "确认创建" }, { label: "改为每天下午3点" }, { label: "只发给我个人" }],
      questions: [{
        question: "确认按以上摘要创建定时提醒吗？", multi_select: false,
        options: [{ label: "确认创建" }, { label: "改为每天下午3点" }, { label: "只发给我个人" }],
      }],
    },
  });
  try {
    const result = await fixture.host.run(fixture.input);
    expect(result.resultText).toBe("确认按以上摘要创建定时提醒吗？\n- 确认创建\n- 改为每天下午3点\n- 只发给我个人");
  } finally { fixture.close(); }
});

test("preserves separate canonical questions even when their prompt matches", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "waiting_user", suspendedStatus: "waiting_user",
    wait: { kind: "user", question_id: "question-current" },
    questions: [{
      question_id: "question-current", status: "open", prompt: "旧版摘要",
      questions: [
        { question: "选择投递方式？", options: [{ label: "群通知" }] },
        { question: "选择投递方式？", options: [{ label: "单聊通知" }] },
      ],
    }],
  });
  try {
    const result = await fixture.host.run(fixture.input, { afterSequence: 7 });
    expect(result.resultText).toBe("选择投递方式？\n- 群通知\n\n选择投递方式？\n- 单聊通知");
  } finally { fixture.close(); }
});

test("falls back to the legacy suspension prompt when canonical questions have no renderable prompt", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "running", suspendedStatus: "waiting_user",
    wait: { kind: "user", prompt: "请确认提醒时间。", choices: [{ label: "15:00" }], questions: [{ question: " " }] },
  });
  try {
    const result = await fixture.host.run(fixture.input);
    expect(result.resultText).toBe("请确认提醒时间。\n- 15:00");
  } finally { fixture.close(); }
});

test("exposes a single canonical question choice interaction without repeating its legacy summary", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "running", suspendedStatus: "waiting_user",
    wait: { kind: "user", question_id: "question-current", prompt: "确认？", choices: [{ label: "旧摘要" }],
      questions: [{ question: "确认？", multi_select: false, options: [{ label: "确认创建" }, { label: "取消" }] }] },
  });
  try {
    const result = await fixture.host.run(fixture.input);
    expect(result.questionInteraction).toEqual({ questionId: "question-current", choices: ["确认创建", "取消"] });
    expect(result.resultText).toBe("确认？\n- 确认创建\n- 取消");
  } finally { fixture.close(); }
});

test("recovers interaction identity and legacy choices from the durable canonical question record", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "waiting_user", suspendedStatus: "waiting_user", wait: { kind: "user" },
    questions: [{ status: "open", question_id: "question-durable", prompt: "确认？", choices: [{ label: "是" }, { label: "否" }] }],
  });
  try {
    const result = await fixture.host.run(fixture.input, { afterSequence: 7 });
    expect(result.questionInteraction).toEqual({ questionId: "question-durable", choices: ["是", "否"] });
  } finally { fixture.close(); }
});

test("does not expose native choices for unsupported or ambiguous question structures", async () => {
  const base = { question: "确认？", options: [{ label: "确认" }, { label: "取消" }] };
  const waits = [
    { questions: [base] },
    { question_id: "q", questions: [{ ...base, multi_select: true }] },
    { question_id: "q", questions: [base, base] },
    { question_id: "q", questions: [{ ...base, options: [] }] },
    { question_id: "q", questions: [{ ...base, options: [{ label: " " }] }] },
    { question_id: "q", questions: [{ ...base, options: [{ label: "确认" }, { label: " 确认 " }] }] },
    { question_id: "q", questions: [{ ...base, options: [{ label: "x".repeat(201) }] }] },
    { question_id: "q", questions: [{ ...base, options: Array.from({ length: 9 }, (_, n) => ({ label: String(n) })) }] },
  ];
  for (const wait of waits) {
    const fixture = suspendedRuntimeHost({ initialStatus: "running", suspendedStatus: "waiting_user", wait });
    try { expect((await fixture.host.run(fixture.input)).questionInteraction).toBeUndefined(); }
    finally { fixture.close(); }
  }
});

test("recovers an unanswered question when replay starts after its suspension event", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "waiting_user",
    suspendedStatus: "waiting_user",
    wait: { kind: "user", question_id: "question-current" },
    questions: [
      { question_id: "question-old", status: "answered", prompt: "过期的问题" },
      { question_id: "question-current", status: "open", prompt: "目标分支是哪一个？", choices: [{ label: "main" }] },
    ],
  });
  try {
    const result = await fixture.host.run(fixture.input, { afterSequence: 7 });
    expect(result.status).toBe("partial");
    expect(result.resultText).toContain("目标分支是哪一个？");
    expect(result.resultText).toContain("main");
    expect(result.resultText).not.toContain("过期的问题");
  } finally {
    fixture.close();
  }
});

test("loads the durable question when a live suspension carries only its identity", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "running",
    suspendedStatus: "waiting_user",
    wait: { kind: "user", question_id: "question-current" },
    questions: [{ question_id: "question-current", status: "open", prompt: "请提供缺失的插件示例。" }],
  });
  try {
    const result = await fixture.host.run(fixture.input);
    expect(result.status).toBe("partial");
    expect(result.resultText).toContain("请提供缺失的插件示例。");
  } finally {
    fixture.close();
  }
});

test("surfaces an unexpected plan approval without approving or following forever", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "waiting_approval",
    suspendedStatus: "waiting_approval",
    wait: { kind: "waiting_plan_approval", plan_digest: "private-plan-digest" },
  });
  try {
    const result = await fixture.host.run(fixture.input, { afterSequence: 7 });
    expect(result.status).toBe("partial");
    expect(result.resultText).toContain("审批");
    expect(result.resultText).not.toContain("private-plan-digest");
  } finally {
    fixture.close();
  }
});

test("recognizes the live waiting_plan_approval status before the Run row is projected", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "running",
    suspendedStatus: "waiting_plan_approval",
    wait: { kind: "waiting_plan_approval", plan_digest: "private-plan-digest" },
    projectionDelayReads: 2,
  });
  try {
    const result = await fixture.host.run(fixture.input);
    expect(result.status).toBe("partial");
    expect(result.resultText).toContain("审批");
  } finally {
    fixture.close();
  }
});

test("does not re-ask a historical suspension after its Run has completed", async () => {
  const fixture = suspendedRuntimeHost({
    initialStatus: "completed",
    suspendedStatus: "waiting_user",
    wait: { kind: "user", prompt: "旧的问题" },
    settledResult: "已经按提供的插件格式完成修改。",
  });
  try {
    const result = await fixture.host.run(fixture.input);
    expect(result.status).toBe("completed");
    expect(result.resultText).toBe("已经按提供的插件格式完成修改。");
  } finally {
    fixture.close();
  }
});

test("answers a real Runtime question and replays the reply without another model call", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-question-reply-"));
  processLifetimeRoots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const argumentsText = JSON.stringify({ prompt: "应解释哪个插件格式？" });
  const gateway = new RecordingGateway(new llmGateway.ScriptedCorpusGateway([
    [
      { kind: "model.request.started", payload: { request_id: "ask-format" } },
      { kind: "model.tool.request.started", payload: { index: 0, call_id: "ask-format-call", name: "ask_user_question" } },
      { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "ask-format-call", delta: argumentsText } },
      { kind: "model.tool.request.completed", payload: { index: 0, call_id: "ask-format-call", name: "ask_user_question", arguments: argumentsText } },
      { kind: "model.stop", payload: { reason: "tool_calls" } },
    ],
    [
      { kind: "model.request.started", payload: { request_id: "other-sender" } },
      { kind: "model.content.delta", payload: { delta: "这是另一位用户的独立会话。" } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
    [
      { kind: "model.request.started", payload: { request_id: "answer-format" } },
      { kind: "model.content.delta", payload: { delta: "已按本地插件格式继续说明。" } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
  ]));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const input: GenericRunInput = {
    correlationId: "question-inbox", sessionScopeId: "question-sender-scope",
    workspaceId: "question-workspace", instructionRevision: 1,
    requestedCapabilities: ["read"], instructions: ["回答当前问题。"],
    modelId: "fixture:model", message: "请解释插件格式。", allowQuestionReply: true,
  };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const waiting = await Promise.race([
      host.run(input),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("question did not reach the conversation")), 3_000);
      }),
    ]);
    clearTimeout(deadline);
    expect(waiting.status).toBe("partial");
    expect(waiting.resultText).toContain("应解释哪个插件格式？");
    expect(await host.hasPendingQuestion(input.sessionScopeId)).toBe(true);
    expect(await host.hasPendingQuestion("other-sender-scope")).toBe(false);
    const other = await host.run({ ...input, correlationId: "other-inbox", sessionScopeId: "other-sender-scope", message: "你好" });
    expect(other.runtimeSessionId).not.toBe(waiting.runtimeSessionId);
    expect(other.status).toBe("completed");
    expect(await host.hasPendingQuestion(input.sessionScopeId)).toBe(true);
    await expect(host.run({
      ...input, correlationId: "generated-input", allowQuestionReply: false,
    })).rejects.toMatchObject({ code: "session_has_pending_work" });
    await expect(host.run({
      ...input, correlationId: "too-long-reply", message: "字".repeat(4_001),
    })).rejects.toMatchObject({ code: "runtime_question_reply_invalid" });
    await expect(host.run({
      ...input, correlationId: "image-reply", message: "使用图中的格式。",
      attachments: [{ mime: "image/png", filename: "format.png", dataBase64: "aW1hZ2U=" }],
    })).rejects.toMatchObject({ code: "runtime_question_attachments_unsupported" });
    expect(await host.hasPendingQuestion(input.sessionScopeId)).toBe(true);
    const replyInput = { ...input, correlationId: "question-reply-inbox", message: "当前会话里的本地插件格式。" };
    const resumed = await host.run(replyInput);
    expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
    expect(resumed.status).toBe("completed");
    expect(resumed.resultText).toContain("已按本地插件格式继续说明。");
    const modelCalls = gateway.requests.length;
    expect(await host.hasPendingQuestion(input.sessionScopeId)).toBe(false);
    expect(await host.hasPendingQuestion(input.sessionScopeId, replyInput.correlationId)).toBe(true);
    const replay = await host.run(replyInput);
    expect(replay.runtimeRunId).toBe(resumed.runtimeRunId);
    expect(replay.resultText).toBe(resumed.resultText);
    expect(gateway.requests).toHaveLength(modelCalls);
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    await host.close();
    registry.close();
  }
}, 10_000);

test("surfaces a real Plan transition approval without approving the transition", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-plan-wait-"));
  processLifetimeRoots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const gateway = new RecordingGateway(new llmGateway.ScriptedCorpusGateway([
    [
      { kind: "model.request.started", payload: { request_id: "plan" } },
      { kind: "model.tool.request.completed", payload: {
        index: 0, call_id: "plan-call", name: "control.submit_plan",
        arguments: JSON.stringify({ items: [{ id: "plugin", title: "兼容插件格式", status: "pending" }] }),
      } },
      { kind: "model.stop", payload: { reason: "tool_calls" } },
    ],
    [
      { kind: "model.request.started", payload: { request_id: "transition" } },
      { kind: "model.tool.request.completed", payload: {
        index: 0, call_id: "transition-call", name: "control.request_transition",
        arguments: JSON.stringify({ target: "build" }),
      } },
      { kind: "model.stop", payload: { reason: "tool_calls" } },
    ],
  ]));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      host.run({
        correlationId: "plan-inbox", sessionScopeId: "plan-scope", workspaceId: "plan-workspace",
        instructionRevision: 1, requestedCapabilities: ["read"], instructions: [],
        codingTask: true, // Plan transitions gate only coding tasks; general Runs do not
        modelId: "fixture:model", message: "规划插件兼容修改。",
      }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Plan approval did not reach the conversation")), 3_000);
      }),
    ]);
    expect(result.status).toBe("partial");
    expect(result.resultText).toContain("审批");
    expect(await host.hasPendingQuestion("plan-scope")).toBe(false);
    expect(gateway.requests).toHaveLength(2);
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    await host.close();
    registry.close();
  }
}, 10_000);

test("binds an authorized repository to a read-only Runtime session", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-read-repo-"));
  processLifetimeRoots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(
    join(paths.runtimeDataDir, "runtime-models.json"),
    JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1",
      providers: { fixture: { label: "Fixture" } },
      catalog: {
        "fixture:model": {
          id: "fixture:model",
          provider: "fixture",
          label: "Fixture",
          capabilities: ["text_generation"],
        },
      },
    }),
  );
  const repositoryRoot = join(root, "authorized-read-repository");
  mkdirSync(repositoryRoot);
  const gateway = new RecordingGateway(
    new llmGateway.ScriptedCorpusGateway([
      [
        { kind: "model.request.started", payload: { request_id: "answer" } },
        { kind: "model.content.delta", payload: { delta: "代码事实。" } },
        { kind: "model.stop", payload: { reason: "stop" } },
      ],
      [
        { kind: "model.request.started", payload: { request_id: "answer-2" } },
        { kind: "model.content.delta", payload: { delta: "仍然记得。" } },
        { kind: "model.stop", payload: { reason: "stop" } },
      ],
      [
        { kind: "model.request.started", payload: { request_id: "answer-3" } },
        { kind: "model.content.delta", payload: { delta: "新权限边界。" } },
        { kind: "model.stop", payload: { reason: "stop" } },
      ],
    ]),
  );
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({
    paths,
    sessionStore: registry,
    modelGateway: gateway,
  });

  try {
    const first = await host.run({
      correlationId: "read-repo",
      sessionScopeId: "scope-read-repo",
      workspaceId: "workspace-read-repo",
      instructionRevision: 1,
      requestedCapabilities: ["read"],
      repositoryRoot,
      instructions: ["只读代码并提取事实。"],
      modelId: "fixture:model",
      message: "你好",
    });
    const second = await host.run({
      correlationId: "read-repo-followup",
      sessionScopeId: "scope-read-repo",
      workspaceId: "workspace-read-repo",
      instructionRevision: 2,
      requestedCapabilities: ["read"],
      repositoryRoot,
      instructions: ["使用更新后的指令继续对话。"],
      modelId: "fixture:model",
      message: "刚才说了什么？",
    });

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(second.runtimeSessionId).toBe(first.runtimeSessionId);
    expect(
      gateway.requests[1]?.tool_schemas.map((schema) =>
        String((schema.function as Record<string, unknown>)?.name ?? "")
      ),
    ).toContain("read_file");
    expect(registry.count("runtime_sessions")).toBe(1);
    expect(registry.getRuntimeSession("scope-read-repo")).toMatchObject({
      createdInstructionRevision: 1,
      generation: 1,
      requestedCapabilitiesDigest:
        "sha256:8a2d0b87e8c712cc8e06c5c3f8de5e7f9dc8edcca03079a7aec0cb6436294927",
      repositoryRootDigest: `sha256:${createHash("sha256")
        .update(realpathSync(repositoryRoot), "utf8")
        .digest("hex")}`,
    });

    const replacementRoot = join(root, "replacement-read-repository");
    mkdirSync(replacementRoot);
    const replaced = await host.run({
      correlationId: "read-repo-new-authority",
      sessionScopeId: "scope-read-repo",
      workspaceId: "workspace-read-repo",
      instructionRevision: 3,
      requestedCapabilities: ["read"],
      repositoryRoot: replacementRoot,
      instructions: ["使用新的只读权限边界。"],
      modelId: "fixture:model",
      message: "检查新的仓库",
    });
    expect(replaced.runtimeSessionId).not.toBe(first.runtimeSessionId);
    expect(registry.count("runtime_sessions")).toBe(1);
    expect(registry.getRuntimeSession("scope-read-repo")).toMatchObject({
      createdInstructionRevision: 3,
      generation: 2,
      runtimeSessionId: replaced.runtimeSessionId,
      repositoryRootDigest: `sha256:${createHash("sha256")
        .update(realpathSync(replacementRoot), "utf8")
        .digest("hex")}`,
    });
  } finally {
    await host.close();
    registry.close();
  }
});

test(
  "runs two generic scopes without leaking application identities",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-"));
    processLifetimeRoots.push(root);
    const paths = resolvePaths(root);
    mkdirSync(paths.runtimeDataDir, { recursive: true });
    writeFileSync(
      join(paths.runtimeDataDir, "runtime-models.json"),
      JSON.stringify({
        schema_version: "flyclaw.runtime.models.v1",
        providers: { fixture: { label: "Fixture" } },
        catalog: {
          "fixture:model": {
            id: "fixture:model",
            provider: "fixture",
            label: "Fixture",
            capabilities: ["text_generation"],
          },
        },
      }),
    );
    const gateway = new RecordingGateway(
      new llmGateway.ScriptedCorpusGateway([
        [
          { kind: "model.request.started", payload: { request_id: "answer-1" } },
          { kind: "model.content.delta", payload: { delta: "你好，我是 VoxLoom。" } },
          { kind: "model.stop", payload: { reason: "stop" } },
        ],
        [
          { kind: "model.request.started", payload: { request_id: "answer-2" } },
          { kind: "model.content.delta", payload: { delta: "你好，我是 VoxLoom。" } },
          { kind: "model.stop", payload: { reason: "stop" } },
        ],
        [
          { kind: "model.request.started", payload: { request_id: "task-answer" } },
          { kind: "model.content.delta", payload: { delta: "任务完成。" } },
          { kind: "model.stop", payload: { reason: "stop" } },
        ],
        [
          { kind: "model.request.started", payload: { request_id: "answer-3" } },
          { kind: "model.content.delta", payload: { delta: "新权限边界。" } },
          { kind: "model.stop", payload: { reason: "stop" } },
        ],
        [
          { kind: "model.content.delta", payload: { delta: "新权限边界。" } },
          { kind: "model.stop", payload: { reason: "stop" } },
        ],
        [
          { kind: "model.content.delta", payload: { delta: "新权限边界。" } },
          { kind: "model.stop", payload: { reason: "stop" } },
        ],
      ]),
    );
    const registry = Registry.open(paths.registryDb);
    const host = await RuntimeHost.start({
      paths,
      sessionStore: registry,
      modelGateway: gateway,
    });

    try {
      const firstOutput: RuntimeOutputEvent[] = [];
      const first = await host.run({
        correlationId: "event-1",
        sessionScopeId: "scope-1",
        workspaceId: "workspace-1",
        instructionRevision: 1,
        requestedCapabilities: ["read"],
        instructions: ["Be concise."],
        modelId: "fixture:model",
        message: "请介绍一下你自己",
      }, {
        onOutput: async (event) => {
          firstOutput.push(event);
        },
      });
      expect(firstOutput.map((event) => event.kind)).toEqual([
        "started",
        "delta",
        "accepted",
      ]);
      expect(firstOutput[1]).toMatchObject({
        kind: "delta",
        outputId: expect.stringMatching(/:final-delivery-v1$/),
        delta: "你好，我是 VoxLoom。",
      });
      expect(JSON.stringify(firstOutput)).not.toContain("model-coverage-review");
      expect(JSON.stringify(firstOutput)).not.toContain("model-decision");

      const replayedOutput: RuntimeOutputEvent[] = [];
      const replayed = await host.run({
        correlationId: "event-1",
        sessionScopeId: "scope-1",
        workspaceId: "workspace-1",
        instructionRevision: 1,
        requestedCapabilities: ["read"],
        instructions: ["Be concise."],
        modelId: "fixture:model",
        message: "请介绍一下你自己",
      }, {
        afterSequence: Number(firstOutput[0]!.sequence),
        onOutput: async (event) => {
          replayedOutput.push(event);
        },
      });
      expect(replayedOutput.map((event) => event.kind)).toEqual(["delta", "accepted"]);
      expect(replayed.resultText).toBe(first.resultText);

      const codingRoot = join(root, "authorized-code");
      mkdirSync(codingRoot);
      const second = await host.run({
        correlationId: "event-2",
        sessionScopeId: "scope-2",
        workspaceId: "workspace-2",
        instructionRevision: 1,
        requestedCapabilities: ["read", "write"],
        repositoryRoot: codingRoot,
        instructions: ["Be concise."],
        modelId: "fixture:model",
        message: "请介绍一下你自己",
      });

      expect(first.resultText).toBe("你好，我是 VoxLoom。");
      expect(second.runtimeSessionId).not.toBe(first.runtimeSessionId);
      expect(registry.count("runtime_sessions")).toBe(2);
      expect(
        registry.getRuntimeSession("scope-1")?.requestedCapabilitiesDigest,
      ).toBe("sha256:8a2d0b87e8c712cc8e06c5c3f8de5e7f9dc8edcca03079a7aec0cb6436294927");
      expect(
        registry.getRuntimeSession("scope-2")?.requestedCapabilitiesDigest,
      ).not.toBe(registry.getRuntimeSession("scope-1")?.requestedCapabilitiesDigest);
      expect(registry.getRuntimeSession("scope-2")?.repositoryRootDigest).toMatch(
        /^sha256:[0-9a-f]{64}$/,
      );
      const requests = JSON.stringify(gateway.requests);
      expect(requests).not.toContain("conversationId");
      expect(requests).not.toContain("connectionId");
      expect(requests).not.toContain("agentId");
      expect(gateway.requests).toHaveLength(2);
      expect(gateway.requests.filter((request) => request.purpose === "final_delivery")).toEqual([]);
      expect(gateway.requests[0]?.tool_schemas.length).toBeGreaterThan(0);
      expect(gateway.requests[1]?.tool_schemas.length).toBeGreaterThan(0);
      const readOnlyToolNames = gateway.requests[0]!.tool_schemas.map((schema) =>
        String((schema.function as Record<string, unknown>)?.name ?? "")
      );
      for (const forbidden of ["apply_patch", "bash", "write_file", "git_push", "deploy"]) {
        expect(readOnlyToolNames).not.toContain(forbidden);
      }
      const codingOutput: RuntimeOutputEvent[] = [];
      let codingOutputForwarded = false;
      const originalRun = host.run.bind(host);
      Object.defineProperty(host, "run", {
        configurable: true,
        value: async (
          input: GenericRunInput,
          options: RuntimeRunOptions = {},
        ) => {
          if (input.correlationId === "task-1") {
            codingOutputForwarded = options.onOutput !== undefined;
          }
          return await originalRun(input, options);
        },
      });
      const taskRun = await host.runCodingTask({
        taskId: "task-1",
        correlationId: "task-1",
        sessionScopeId: "coding-task:task-1",
        workspaceId: "workspace-3",
        instructionRevision: 1,
        repositoryRoot: codingRoot,
        instructions: [
          "Use Runtime controls.",
          "Use agent_task.spawn/list/wait/cancel for fan-out.",
        ],
        modelId: "fixture:model",
        message: "请修改 README 并运行测试",
        limits: { max_wall_seconds: 600, max_effects: 20 },
        onOutput: async (event) => {
          codingOutput.push(event);
        },
      });
      expect(taskRun).toMatchObject({
        correlationId: "task-1",
        status: "completed",
        childRuns: [],
      });
      expect(taskRun.runtimeTaskId).toMatch(/^coding-run-/);
      expect(codingOutputForwarded).toBe(true);
      expect(codingOutput.every((event) =>
        event.kind === "started" ||
        event.kind === "delta" ||
        event.kind === "discarded" ||
        event.kind === "accepted"
      )).toBe(true);
      expect(JSON.stringify(codingOutput)).not.toContain("tool_schemas");
      expect(JSON.stringify(codingOutput)).not.toContain("agent_task.spawn");
      expect(
        gateway.requests
          .slice(2)
          .some((request) =>
            JSON.stringify(request.tool_schemas).includes("agent_task.spawn")
          ),
      ).toBe(true);
      expect(registry.getRuntimeSession("coding-task:task-1")).not.toBeNull();

      const replacedAuthority = await host.run({
        correlationId: "event-mismatch",
        sessionScopeId: "scope-1",
        workspaceId: "workspace-1",
        instructionRevision: 1,
        requestedCapabilities: ["read", "write"],
        repositoryRoot: codingRoot,
        instructions: ["Be concise."],
        modelId: "fixture:model",
        message: "你好",
      });
      expect(replacedAuthority.runtimeSessionId).not.toBe(first.runtimeSessionId);
      expect(registry.getRuntimeSession("scope-1")).toMatchObject({
        generation: 2,
        runtimeSessionId: replacedAuthority.runtimeSessionId,
      });
    } finally {
      await host.close();
      registry.close();
    }
  },
  30_000,
);

test("projects a run.output.progress event without rejecting the contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-output-progress-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const outputs: RuntimeOutputEvent[] = [];
  const handle = {
    async dispatch(method: string) {
      const result = (() => {
        switch (method) {
          case "runtime.coding.register_repository":
            return { repository: { repository_id: "repo-progress" } };
          case "runtime.coding.create_session":
            return {
              session: { session_id: "session-progress", capability_defaults: ["read"] },
            };
          case "runtime.coding.lookup_submission":
            return {
              receipt: { run_id: "run-progress" },
              run: { run_id: "run-progress", session_id: "session-progress" },
            };
          case "runtime.coding.get_run":
            return {
              task: { task_id: "task-progress", status: "completed", message: "完成", error: "" },
            };
          default:
            throw new Error(`Unexpected Runtime dispatch: ${method}`);
        }
      })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents(_runId: string, afterSequence: number) {
      if (afterSequence < 3) {
        yield {
          type: "run.output.delta",
          sequence: 3,
          occurred_at: 1_788_031_230.5,
          data: { output_id: "output-progress", delta: "我先查一下" },
        };
      }
      if (afterSequence < 4) {
        yield {
          type: "run.output.progress",
          sequence: 4,
          occurred_at: 1_788_031_231.25,
          data: { output_id: "output-progress" },
        };
      }
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined]) as RuntimeHost;
  try {
    const result = await host.run(
      {
        correlationId: "inbox-progress",
        sessionScopeId: "scope-progress",
        workspaceId: "workspace-progress",
        instructionRevision: 1,
        requestedCapabilities: ["read"],
        instructions: [],
        modelId: "fixture:model",
        message: "检索后回答",
      },
      {
        onOutput: async (event) => {
          outputs.push(event);
        },
      },
    );
    expect(result.status).toBe("completed");
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
  expect(outputs).toEqual([
    {
      sequence: 3,
      outputId: "output-progress",
      occurredAt: 1_788_031_230_500,
      kind: "delta",
      delta: "我先查一下",
    },
    {
      sequence: 4,
      outputId: "output-progress",
      occurredAt: 1_788_031_231_250,
      kind: "progress",
    },
  ]);
});

test("projects Runtime run-stream occurred_at seconds into domain milliseconds", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-output-units-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const outputs: RuntimeOutputEvent[] = [];
  const handle = {
    async dispatch(method: string) {
      const result = (() => {
        switch (method) {
          case "runtime.coding.register_repository":
            return { repository: { repository_id: "repo-units" } };
          case "runtime.coding.create_session":
            return {
              session: { session_id: "session-units", capability_defaults: ["read"] },
            };
          case "runtime.coding.lookup_submission":
            return {
              receipt: { run_id: "run-units" },
              run: { run_id: "run-units", session_id: "session-units" },
            };
          case "runtime.coding.get_run":
            return {
              task: { task_id: "task-units", status: "completed", message: "完成", error: "" },
            };
          default:
            throw new Error(`Unexpected Runtime dispatch: ${method}`);
        }
      })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents(_runId: string, afterSequence: number) {
      if (afterSequence < 3) {
        yield {
          type: "run.output.delta",
          sequence: 3,
          occurred_at: 1_788_031_230.5,
          data: { output_id: "output-units", delta: "你好" },
        };
      }
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined]) as RuntimeHost;
  try {
    const result = await host.run(
      {
        correlationId: "inbox-units",
        sessionScopeId: "scope-units",
        workspaceId: "workspace-units",
        instructionRevision: 1,
        requestedCapabilities: ["read"],
        instructions: [],
        modelId: "fixture:model",
        message: "问候",
      },
      {
        onOutput: async (event) => {
          outputs.push(event);
        },
      },
    );
    expect(result.status).toBe("completed");
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
  expect(outputs).toEqual([
    {
      sequence: 3,
      outputId: "output-units",
      occurredAt: 1_788_031_230_500,
      kind: "delta",
      delta: "你好",
    },
  ]);
});

test("tool-turn output progress does not abort the run or publish a final answer", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-output-units-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const outputs: RuntimeOutputEvent[] = [];
  const handle = {
    async dispatch(method: string) {
      const result = (() => {
        switch (method) {
          case "runtime.coding.register_repository":
            return { repository: { repository_id: "repo-units" } };
          case "runtime.coding.create_session":
            return {
              session: { session_id: "session-units", capability_defaults: ["read"] },
            };
          case "runtime.coding.lookup_submission":
            return {
              receipt: { run_id: "run-units" },
              run: { run_id: "run-units", session_id: "session-units" },
            };
          case "runtime.coding.get_run":
            return {
              task: { task_id: "task-units", status: "completed", message: "完成", error: "" },
            };
          default:
            throw new Error(`Unexpected Runtime dispatch: ${method}`);
        }
      })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents(_runId: string, afterSequence: number) {
      if (afterSequence < 3) {
        yield {
          type: "run.output.progress", sequence: 2, occurred_at: 1_788_031_230.4,
          data: { output_id: "model-turn-5" },
        };
        yield {
          type: "run.output.delta",
          sequence: 3,
          occurred_at: 1_788_031_230.5,
          data: { output_id: "output-units", delta: "你好" },
        };
      }
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined]) as RuntimeHost;
  try {
    const result = await host.run(
      {
        correlationId: "inbox-units",
        sessionScopeId: "scope-units",
        workspaceId: "workspace-units",
        instructionRevision: 1,
        requestedCapabilities: ["read"],
        instructions: [],
        modelId: "fixture:model",
        message: "问候",
      },
      {
        onOutput: async (event) => {
          outputs.push(event);
        },
      },
    );
    expect(result.status).toBe("completed");
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
  expect(outputs).toEqual([
    {
      sequence: 2,
      outputId: "model-turn-5",
      occurredAt: 1_788_031_230_400,
      kind: "progress",
    },
    {
      sequence: 3,
      outputId: "output-units",
      occurredAt: 1_788_031_230_500,
      kind: "delta",
      delta: "你好",
    },
  ]);
});

test("R12: gitCredentialPolicy points the process at the managed gitconfig only while the Runtime host is open", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-git-policy-host-")));
  const paths = resolvePaths(root);
  const keys = ["GIT_CONFIG_GLOBAL", "GIT_ASKPASS", "GIT_TERMINAL_PROMPT", "GIT_SSH_COMMAND"] as const;
  const before = keys.map((key) => process.env[key]);
  const registry = Registry.open(paths.registryDb);
  try {
    const plain = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: new llmGateway.ScriptedCorpusGateway([[{ kind: "model.stop", payload: { reason: "stop" } }]]) });
    expect(keys.map((key) => process.env[key])).toEqual(before);
    await plain.close();
    const host = await RuntimeHost.start({ paths, sessionStore: registry, gitCredentialPolicy: true, modelGateway: new llmGateway.ScriptedCorpusGateway([[{ kind: "model.stop", payload: { reason: "stop" } }]]) });
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(join(paths.root, "git", "gitconfig"));
    expect(process.env.GIT_ASKPASS).toBe("/bin/false");
    expect(process.env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(process.env.GIT_SSH_COMMAND).toContain("IdentityAgent=none");
    await host.close();
    expect(keys.map((key) => process.env[key])).toEqual(before);
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["verbatim_v1", "irrevocable_v1"])("an interrupted %s delivery is reported as interrupted and keeps only the published text", async policy => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-interrupted-delivery-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  let clientRequestId: unknown = null;
  let mcpScope: unknown = null;
  const run = () => ({ run_id: "run-cut", session_id: "session-cut", client_request_id: clientRequestId, mcp_scope: mcpScope, terminal_reason: "cancel_requested" });
  const handle = {
    async dispatch(method: string, params?: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") return { status: 404, payload: { ok: false, error: { code: "not_found", message: "not found" } } };
      if (method === "runtime.coding.submit_run") { clientRequestId = params?.client_request_id; mcpScope = params?.mcp_scope; }
      const result = method === "runtime.coding.register_repository" ? { repository: { repository_id: "repo-cut" } }
        : method === "runtime.coding.create_session" ? { session: { session_id: "session-cut", capability_defaults: ["read"] } }
        : method === "runtime.coding.mcp_status" ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, servers: [], total: 0 } }
        : method === "runtime.coding.list_mcp_servers" ? { servers: [] }
        : method === "runtime.coding.submit_run" ? { receipt: { run_id: "run-cut" }, run: run() }
        : method === "runtime.coding.get_run" ? { run: run(), task: { task_id: "run-cut", status: "cancelled", message: "已发布前缀", error: "" } }
        : method === "runtime.coding.capabilities" ? { runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128, empty_selection: "deny_all",
          unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow" } }
        : null;
      if (result === null) throw new Error(`Unexpected Runtime dispatch: ${method}`);
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {
      yield { type: "run.cancelled", sequence: 1, occurred_at: 1_788_031_231.0, data: { delivery_policy: policy, delivery_status: "interrupted", final_answer: "已发布前缀" } };
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined]) as RuntimeHost;
  try {
    const result = await host.run({ correlationId: "cut", sessionScopeId: "scope-cut", workspaceId: "workspace-cut", instructionRevision: 1,
      requestedCapabilities: ["read"], instructions: [], modelId: "fixture:model", message: "你好" });
    // The host's run status has no cancelled value; a cancelled Run maps to failed.
    expect(result.status).toBe("failed");
    expect(result.resultText).toBe("已发布前缀\n\n答复传输中断，已输出内容予以保留。可回复“继续”获取完整答复。");
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("RuntimeHost spills > 18,000 char prompts to workspace and saves+summarizes termination_goal_unconfirmed partial drafts", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-partial-fallback-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const submittedMessages: string[] = [];
  const longInput = "# 推理论文简报\n" + "正文内容片段。\n".repeat(3_200) + "\n请复核 OPD 口径。";
  const draftBody = "已完成三项核查：SandWeaver 8×GH200 + 30×8 vCPU；TraCT P99 TTFT 1.61s。";
  let submittedMcpScope: unknown = null;
  let submittedClientRequestId: unknown = null;
  const handle = {
    async dispatch(method: string, params?: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        return { status: 404, payload: { ok: false, error: { code: "not_found", message: "not found" } } };
      }
      const result = (() => {
        switch (method) {
          case "runtime.coding.register_repository":
            return { repository: { repository_id: "repo-partial" } };
          case "runtime.coding.create_session":
            return { session: { session_id: "session-partial", capability_defaults: ["read"] } };
          case "runtime.coding.capabilities":
            return {
              runtime_protocol_capabilities: ["runtime.mcp-scope.v1"],
              mcp_scope_capability: {
                schema_version: "flyclaw.runtime.mcp-scope.v1",
                max_servers: 64,
                max_server_id_length: 128,
                empty_selection: "deny_all",
                unscoped_run_scoped_servers: "hidden",
                child_scope: "inherit_or_narrow",
              },
            };
          case "runtime.coding.mcp_status":
            return { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, servers: [], total: 0 } };
          case "runtime.coding.list_mcp_servers":
            return { servers: [] };
          case "runtime.coding.submit_run":
            submittedMessages.push(String(params?.message ?? ""));
            submittedMcpScope = params?.mcp_scope ?? null;
            submittedClientRequestId = params?.client_request_id ?? null;
            return {
              receipt: { run_id: "run-partial-draft" },
              run: { run_id: "run-partial-draft", session_id: "session-partial", client_request_id: submittedClientRequestId, mcp_scope: submittedMcpScope },
            };
          case "runtime.coding.get_run":
            return {
              run: { run_id: "run-partial-draft", session_id: "session-partial", client_request_id: submittedClientRequestId, terminal_reason: "termination_goal_unconfirmed", mcp_scope: submittedMcpScope },
              task: { task_id: "task-partial", status: "partial", message: "", error: "" },
            };
          default:
            throw new Error(`Unexpected Runtime dispatch: ${method}`);
        }
      })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents(_runId: string, afterSequence: number) {
      if (afterSequence < 2) {
        yield {
          type: "run.partial",
          sequence: 2,
          occurred_at: 1_788_031_231.0,
          data: {
            reason: "termination_goal_unconfirmed",
            final_answer: "",
            partial_draft: draftBody,
            delivery_policy: "irrevocable_v1",
            delivery_status: "not_started",
            outstanding: { goal_gaps: ["UnifiedKV goodput gain baseline unverified."] },
          },
        };
      }
    },
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined]) as RuntimeHost;
  try {
    const result = await host.run({
      correlationId: "inbox-partial-draft",
      sessionScopeId: "scope-partial-draft",
      workspaceId: "workspace-partial-draft",
      instructionRevision: 1,
      requestedCapabilities: ["read"],
      instructions: [],
      modelId: "fixture:model",
      message: longInput,
    });
    expect(submittedMessages).toHaveLength(1);
    expect(submittedMessages[0]!.length).toBeLessThanOrEqual(18_000);
    expect(submittedMessages[0]!).toContain(".voxloom/inputs/input-");
    const runtimeRoot = join(paths.workspacesDir, "workspace-partial-draft", "runtime-root");
    const inputMatch = /\.voxloom\/inputs\/input-[a-f0-9]+\.md/.exec(submittedMessages[0]!);
    expect(inputMatch).not.toBeNull();
    expect(readFileSync(join(runtimeRoot, inputMatch![0]!), "utf8")).toBe(longInput);

    expect(result.status).toBe("partial");
    expect(result.resultText).toContain(".voxloom/saved-outputs/partial-run-partial-draft.md");
    expect(result.resultText).toContain("UnifiedKV goodput gain baseline unverified.");
    expect(result.resultText).toContain(draftBody);
    const savedDraft = readFileSync(join(runtimeRoot, ".voxloom/saved-outputs/partial-run-partial-draft.md"), "utf8");
    expect(savedDraft).toContain(draftBody);
    expect(savedDraft).toContain("UnifiedKV goodput gain baseline unverified.");
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});
