import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { intentResolution, llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import {
  RuntimeHost,
  type RuntimeOutputEvent,
} from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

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
        original_language_summary: "你好",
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
      new llmGateway.ScriptedCorpusGateway([...turns, ...turns]),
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
        instructions: ["Be concise."],
        modelId: "fixture:model",
        message: "你好",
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
        instructions: ["Be concise."],
        modelId: "fixture:model",
        message: "你好",
      }, {
        afterSequence: Number(firstOutput[0]!.sequence),
        onOutput: async (event) => {
          replayedOutput.push(event);
        },
      });
      expect(replayedOutput.map((event) => event.kind)).toEqual(["delta", "accepted"]);
      expect(replayed.resultText).toBe(first.resultText);

      const second = await host.run({
        correlationId: "event-2",
        sessionScopeId: "scope-2",
        workspaceId: "workspace-2",
        instructionRevision: 1,
        instructions: ["Be concise."],
        modelId: "fixture:model",
        message: "你好",
      });

      expect(first.resultText).toBe("你好，我是 VoxLoom。");
      expect(second.runtimeSessionId).not.toBe(first.runtimeSessionId);
      expect(registry.count("runtime_sessions")).toBe(2);
      const requests = JSON.stringify(gateway.requests);
      expect(requests).not.toContain("conversationId");
      expect(requests).not.toContain("connectionId");
      expect(requests).not.toContain("agentId");
    } finally {
      await host.close();
      registry.close();
    }
  },
  30_000,
);
