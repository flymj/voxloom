import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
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
  RuntimeHost,
  RuntimeHostError,
  type GenericRunInput,
  type RuntimeRunOptions,
  type RuntimeOutputEvent,
} from "../src/runtime/runtime-host.ts";

test("coding Runtime always requests write-eligible Build like Aerie full_access", () => {
  expect(codingTaskRequestedCapabilities(false)).toEqual(["read", "write"]);
  expect(codingTaskRequestedCapabilities(true)).toEqual(["read", "write"]);
});

test("Build is requested only for write-eligible sessions; read-only stays on Aerie's Plan ceiling", () => {
  expect(runtimeRequestedMode(["read"])).toBe("plan");
  expect(runtimeRequestedMode(["read", "write"])).toBe("build");
});

test("conversation with a coding workspace requests the coding tool surface", () => {
  expect(conversationRunAuthority({ hasCoding: false })).toEqual({
    requestedCapabilities: ["read"],
  });
  expect(conversationRunAuthority({
    hasCoding: true,
    codingWorkspaceRoot: null,
  })).toEqual({
    requestedCapabilities: ["read"],
  });
  expect(conversationRunAuthority({
    hasCoding: true,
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

test("unified intake resolves route and coding brief in one read-only Runtime call", async () => {
  const calls: GenericRunInput[] = [];
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "run", {
    value: async (input: GenericRunInput) => {
      calls.push(input);
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-intake",
        runtimeRunId: "run-intake",
        status: "completed" as const,
        resultText: JSON.stringify({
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
        }),
        errorText: "",
      };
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
    capabilityPacks: ["assistant", "coding"],
    codingWorkspace: { available: true, displayName: "VoxLoom" },
  });

  expect(result).toMatchObject({
    route: "coding_task",
    requiresWrite: false,
    brief: { steps: ["定位集成边界", "追踪调用路径"] },
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    requestedCapabilities: ["read"],
    intentMode: "fast",
  });
  expect(calls[0]?.repositoryRoot).toBeUndefined();
  expect(calls[0]?.workspaceRoot).toBeUndefined();
  expect(calls[0]?.message).not.toContain("repositoryRoot");
  expect(JSON.parse(calls[0]!.message)).toMatchObject({
    current_time: "2026-08-30T00:00:00.000Z",
    routing_defaults: {
      recent_window_days: 7,
      silent_repository_days: 90,
    },
  });
  expect(calls[0]?.instructions.join("\n")).toContain("低风险");
  expect(calls[0]?.instructions.join("\n")).toContain("最近 7 天");
  expect(calls[0]?.instructions.join("\n")).toContain("中等置信度");
});

test("invalid unified intake projections carry a deterministic contract error", async () => {
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "run", {
    value: async () => ({
      correlationId: "prepare:invalid",
      runtimeSessionId: "session-invalid",
      runtimeRunId: "run-invalid",
      status: "completed" as const,
      resultText: "[]",
      errorText: "",
    }),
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
      capabilityPacks: ["assistant", "coding"],
      codingWorkspace: { available: true, displayName: "VoxLoom" },
    });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(IntakeContractError);
});

test("unified intake recovers a fenced final decision instead of failing the inbox", async () => {
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "run", {
    value: async () => ({
      correlationId: "prepare:fenced",
      runtimeSessionId: "session-fenced",
      runtimeRunId: "run-fenced",
      status: "completed" as const,
      resultText: [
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
      errorText: "",
    }),
  });

  await expect(host.resolveIntake({
    correlationId: "intake:fenced",
    sessionScopeId: "intake:fenced",
    workspaceId: "workspace-1",
    instructionRevision: 1,
    modelId: "fixture:model",
    message: "所以你是单线程按顺序返回的吗？",
    capabilityPacks: ["assistant", "coding"],
    codingWorkspace: { available: true, displayName: "VoxLoom" },
  })).resolves.toMatchObject({ route: "sync_answer", confidence: 0.9 });
});

test("unified intake accepts the first valid public output without expanding another model turn", async () => {
  const decision = JSON.stringify({
    schemaVersion: "voxloom.intake-decision.v2",
    status: "ready",
    route: "sync_answer",
    confidence: 0.8,
    source: "model",
  });
  const cancelled: Array<{ runtimeRunId: string; operationId: string }> = [];
  let expanded = false;
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "run", {
    value: async (
      input: GenericRunInput,
      options: RuntimeRunOptions = {},
    ) => {
      await options.onStarted?.({
        runtimeSessionId: "session-intake",
        runtimeRunId: "run-intake",
      });
      await options.onOutput?.({
        kind: "started",
        sequence: 1,
        outputId: "model-turn-1",
        occurredAt: 1,
      });
      await options.onOutput?.({
        kind: "delta",
        sequence: 2,
        outputId: "model-turn-1",
        occurredAt: 2,
        delta: decision,
      });
      expanded = true;
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-intake",
        runtimeRunId: "run-intake",
        status: "partial" as const,
        resultText: "This should never become the intake result.",
        errorText: "completion gate rejected the route and expanded the run",
      };
    },
  });
  Object.defineProperty(host, "cancelCodingTask", {
    value: async (input: { runtimeRunId: string; operationId: string }) => {
      cancelled.push(input);
    },
  });

  const result = await host.resolveIntake({
    correlationId: "intake:early-route",
    sessionScopeId: "intake:early-route",
    workspaceId: "workspace-1",
    instructionRevision: 1,
    modelId: "fixture:model",
    message: "怎么让 reviewing 停下来？",
    capabilityPacks: ["assistant", "coding"],
    codingWorkspace: { available: true, displayName: "VoxLoom" },
  });

  expect(result).toMatchObject({
    status: "ready",
    route: "sync_answer",
    confidence: 0.8,
  });
  expect(expanded).toBe(false);
  expect(cancelled).toEqual([{
    runtimeRunId: "run-intake",
    operationId: "voxloom:intake-accepted:intake:early-route",
  }]);
});

const intakeInput = {
  correlationId: "intake:inbox-1",
  sessionScopeId: "intake:inbox-1",
  workspaceId: "workspace-1",
  instructionRevision: 2,
  modelId: "fixture:model",
  message: "帮我确认这个开源库的许可证是否允许商用",
  capabilityPacks: ["assistant", "coding"] as Array<"assistant" | "coding">,
  codingWorkspace: { available: true, displayName: "VoxLoom" },
};

function intakeHostWith(calls: GenericRunInput[]): RuntimeHost {
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "run", {
    value: async (input: GenericRunInput) => {
      calls.push(input);
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-intake",
        runtimeRunId: "run-intake",
        status: "completed" as const,
        resultText: JSON.stringify({
          schemaVersion: "voxloom.intake-decision.v2",
          status: "ready",
          route: "sync_answer",
          confidence: 0.95,
          source: "model",
        }),
        errorText: "",
      };
    },
  });
  return host;
}

test("the intake prompt says nothing about delegation when no remote delegate exists", async () => {
  const calls: GenericRunInput[] = [];
  await intakeHostWith(calls).resolveIntake(intakeInput);
  const instructions = calls[0]!.instructions.join("\n");
  expect(instructions).toContain("三种结构之一");
  expect(instructions).toContain("不得输出绝对路径");
  expect(instructions).not.toContain("remote_delegate");
  expect(instructions).not.toContain("remote_delegates");
  expect(instructions).not.toContain("远程委派");
  expect(JSON.parse(calls[0]!.message)).not.toHaveProperty("remote_delegates");
});

test("the intake prompt offers remote_delegate and warns it has no team knowledge when a roster exists", async () => {
  const calls: GenericRunInput[] = [];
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
  const instructions = calls[0]!.instructions.join("\n");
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
  const calls: GenericRunInput[] = [];
  await intakeHostWith(calls).resolveIntake({ ...intakeInput, remoteDelegates: [] });
  const instructions = calls[0]!.instructions.join("\n");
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

class RecordingGateway implements llmGateway.ModelGateway {
  readonly requests: llmGateway.ModelRequest[] = [];

  constructor(private readonly delegate: llmGateway.ModelGateway) {}

  async *astream(request: llmGateway.ModelRequest) {
    this.requests.push(request);
    for await (const event of this.delegate.astream(request)) yield event;
  }
}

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
        outputId: "model-turn-1",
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
