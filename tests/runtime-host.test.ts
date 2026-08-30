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

import { intentResolution, llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import {
  mapRuntimeRunStatus,
  RuntimeHost,
  type RuntimeOutputEvent,
} from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

test("run status mapping keeps partial distinct instead of flattening to failed", () => {
  expect(mapRuntimeRunStatus("completed")).toBe("completed");
  expect(mapRuntimeRunStatus("partial")).toBe("partial");
  expect(mapRuntimeRunStatus("failed")).toBe("failed");
  expect(mapRuntimeRunStatus("cancelled")).toBe("failed");
  expect(mapRuntimeRunStatus("")).toBe("failed");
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
  const gateway = new llmGateway.ScriptedCorpusGateway([
    [
      { kind: "model.request.started", payload: { request_id: "answer" } },
      { kind: "model.content.delta", payload: { delta: "代码事实。" } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
  ]);
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({
    paths,
    sessionStore: registry,
    modelGateway: gateway,
  });

  try {
    const result = await host.run({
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

    expect(result.status).toBe("completed");
    expect(registry.getRuntimeSession("scope-read-repo", 1)).toMatchObject({
      requestedCapabilitiesDigest:
        "sha256:8a2d0b87e8c712cc8e06c5c3f8de5e7f9dc8edcca03079a7aec0cb6436294927",
      repositoryRootDigest: `sha256:${createHash("sha256")
        .update(realpathSync(repositoryRoot), "utf8")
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
    const decision: Record<string, unknown> = {
      schema_version: "flyclaw.intent.model-decision.v1",
      status: "resolved",
      goal: {
        goal: "Answer.",
        original_language_summary: "请介绍一下你自己",
        constraints: [],
        requested_output: "brief response",
        referenced_turn_refs: [],
        referenced_resource_refs: [],
        grounding_scope: {},
      },
      capability_requirements: [],
      path: {
        revision: 1,
        hypotheses: [],
        steps: [
          {
            step_id: "respond",
            purpose: "answer directly",
            capability_requirement_ids: [],
            expected_observations: [],
            evidence_goal_ids: [],
            adaptable: true,
          },
        ],
        stop_conditions: [
          {
            condition_id: "answered",
            kind: "goal_satisfied",
            description: "Answered.",
          },
        ],
        clarification_points: [],
      },
      evidence_requirements: [],
      requested_effects: [],
      clarification: { required: false, question: "", reason_code: "" },
      confidence: 0.99,
    };
    const digest = intentResolution.digestJson(
      intentResolution.dumpModelIntentDecision(
        intentResolution.makeModelIntentDecision(decision),
      ),
    );
    const turns: llmGateway.ModelStreamEvent[][] = [
      [
        { kind: "model.request.started", payload: { request_id: "intent" } },
        {
          kind: "model.content.delta",
          payload: { delta: JSON.stringify(decision) },
        },
        { kind: "model.stop", payload: { reason: "stop" } },
      ],
      [
        { kind: "model.request.started", payload: { request_id: "coverage" } },
        {
          kind: "model.content.delta",
          payload: {
            delta: JSON.stringify({
              schema_version: "flyclaw.intent.model-coverage-review.v1",
              reviewed_resolution_digest: digest,
              verdict: "complete",
              omissions: [],
              clarification_question: "",
              confidence: 0.99,
            }),
          },
        },
        { kind: "model.stop", payload: { reason: "stop" } },
      ],
      [
        { kind: "model.request.started", payload: { request_id: "answer" } },
        {
          kind: "model.content.delta",
          payload: { delta: "你好，我是 VoxLoom。" },
        },
        { kind: "model.stop", payload: { reason: "stop" } },
      ],
    ];
    const gateway = new RecordingGateway(
      new llmGateway.ScriptedCorpusGateway([
        ...turns,
        ...turns,
        [
          { kind: "model.request.started", payload: { request_id: "task-answer" } },
          { kind: "model.content.delta", payload: { delta: "任务完成。" } },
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
        registry.getRuntimeSession("scope-1", 1)?.requestedCapabilitiesDigest,
      ).toBe("sha256:8a2d0b87e8c712cc8e06c5c3f8de5e7f9dc8edcca03079a7aec0cb6436294927");
      expect(
        registry.getRuntimeSession("scope-2", 1)?.requestedCapabilitiesDigest,
      ).not.toBe(registry.getRuntimeSession("scope-1", 1)?.requestedCapabilitiesDigest);
      expect(registry.getRuntimeSession("scope-2", 1)?.repositoryRootDigest).toMatch(
        /^sha256:[0-9a-f]{64}$/,
      );
      const requests = JSON.stringify(gateway.requests);
      expect(requests).not.toContain("conversationId");
      expect(requests).not.toContain("connectionId");
      expect(requests).not.toContain("agentId");
      expect(gateway.requests[2]?.tool_schemas).toEqual([]);
      for (const forbidden of [
        "agent_task.spawn",
        "shell",
        "git.push",
        "filesystem.write",
        "deploy",
      ]) {
        const assistantRequests = JSON.stringify(
          gateway.requests.slice(0, 3).map((request) => request.tool_schemas),
        );
        expect(assistantRequests).not.toContain(forbidden);
      }
      const taskRun = await host.runCodingTask({
        taskId: "task-1",
        correlationId: "task-1",
        sessionScopeId: "coding-task:task-1",
        workspaceId: "workspace-3",
        instructionRevision: 1,
        repositoryRoot: codingRoot,
        accessMode: "controlled_write",
        instructions: [
          "Use Runtime controls.",
          "Use agent_task.spawn/list/wait/cancel for fan-out.",
        ],
        modelId: "fixture:model",
        message: "请修改 README 并运行测试",
        limits: { max_wall_seconds: 600, max_effects: 20 },
      });
      expect(taskRun).toMatchObject({
        correlationId: "task-1",
        status: "completed",
        childRuns: [],
      });
      expect(taskRun.runtimeTaskId).toMatch(/^coding-run-/);
      expect(
        gateway.requests
          .slice(6)
          .some((request) =>
            JSON.stringify(request.tool_schemas).includes("agent_task.spawn")
          ),
      ).toBe(true);
      expect(registry.getRuntimeSession("coding-task:task-1", 1)).not.toBeNull();

      expect(
        await host.resolveIntent({
          correlationId: "preview-1",
          message: "请修改 README 并运行测试",
        }),
      ).toMatchObject({
        selectedCapability: "coding",
        workflow: "implement",
        requiresWrite: true,
      });
      expect(
        await host.resolveIntent({
          correlationId: "preview-2",
          message: "你好",
        }),
      ).toMatchObject({
        selectedCapability: "assistant",
        workflow: "conversation",
        requiresWrite: false,
      });

      await expect(
        host.run({
          correlationId: "event-mismatch",
          sessionScopeId: "scope-1",
          workspaceId: "workspace-1",
          instructionRevision: 1,
          requestedCapabilities: ["read", "write"],
          repositoryRoot: codingRoot,
          instructions: ["Be concise."],
          modelId: "fixture:model",
          message: "你好",
        }),
      ).rejects.toThrow("Runtime session authority mismatch");
    } finally {
      await host.close();
      registry.close();
    }
  },
  30_000,
);
