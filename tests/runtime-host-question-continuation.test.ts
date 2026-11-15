// C1.1: requireQuestionContinuation makes a parked-run continuation land on the pending question or fail; it never
// creates or rotates a session or submits a new Run.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

class RecordingGateway implements llmGateway.ModelGateway {
  readonly requests: llmGateway.ModelRequest[] = [];
  constructor(private readonly delegate: llmGateway.ModelGateway) {}
  async *astream(request: llmGateway.ModelRequest) {
    if (request.purpose === "completion_confirmation") {
      yield { kind: "model.content.delta" as const, payload: { delta: '{"aligned":true,"gaps":[]}' } };
      yield { kind: "model.stop" as const, payload: { reason: "stop" } };
      return;
    }
    this.requests.push(request);
    for await (const event of this.delegate.astream(request)) yield event;
  }
}

test("a continuation settles the pending question; without one it fails before any session or submission", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-question-continuation-"));
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const argumentsText = JSON.stringify({ prompt: "哪个项目？" });
  const gateway = new RecordingGateway(new llmGateway.ScriptedCorpusGateway([
    [
      { kind: "model.request.started", payload: { request_id: "ask" } },
      { kind: "model.tool.request.started", payload: { index: 0, call_id: "ask-call", name: "ask_user_question" } },
      { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "ask-call", delta: argumentsText } },
      { kind: "model.tool.request.completed", payload: { index: 0, call_id: "ask-call", name: "ask_user_question", arguments: argumentsText } },
      { kind: "model.stop", payload: { reason: "tool_calls" } },
    ],
    [
      { kind: "model.request.started", payload: { request_id: "answer" } },
      { kind: "model.content.delta", payload: { delta: "继续完成。" } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
  ]));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const input: GenericRunInput = {
    correlationId: "base-1", sessionScopeId: "continuation-scope", workspaceId: "continuation-workspace", instructionRevision: 1,
    requestedCapabilities: ["read"], instructions: ["回答当前问题。"], modelId: "fixture:model", message: "请开始。",
  };
  try {
    const parked = await host.run({ ...input, allowQuestionReply: true });
    expect(parked.status).toBe("partial");
    const session = registry.getRuntimeSession(input.sessionScopeId)!;
    const requests = gateway.requests.length;

    // No pending question on a session that never existed: refused, and nothing was created or submitted.
    const fresh = { ...input, correlationId: "base-1:reply:9", sessionScopeId: "never-existed-scope", message: "Project X", requireQuestionContinuation: true };
    await expect(host.run(fresh)).rejects.toMatchObject({ code: "question_continuation_not_found", retryable: false });
    expect(registry.getRuntimeSession("never-existed-scope")).toBeNull();

    // A changed scope would rotate the existing session: refused too, the session record is untouched.
    await expect(host.run({ ...input, correlationId: "base-1:reply:9", message: "Project X", requireQuestionContinuation: true, requestedCapabilities: ["read", "write"], repositoryRoot: root }))
      .rejects.toMatchObject({ code: "question_continuation_not_found" });
    expect(registry.getRuntimeSession(input.sessionScopeId)?.runtimeSessionId).toBe(session.runtimeSessionId);
    expect(gateway.requests).toHaveLength(requests);

    // With the question pending it replies as before, on the same Run.
    const replyInput = { ...input, correlationId: "base-1:reply:1", message: "Project X", requireQuestionContinuation: true };
    const resumed = await host.run(replyInput);
    expect(resumed.runtimeRunId).toBe(parked.runtimeRunId);
    expect(resumed.status).toBe("completed");
    const calls = gateway.requests.length;

    // Replaying the answered reply id keeps returning the settled result without another model call.
    const replay = await host.run(replyInput);
    expect(replay.runtimeRunId).toBe(resumed.runtimeRunId);
    expect(replay.resultText).toBe(resumed.resultText);
    expect(gateway.requests).toHaveLength(calls);

    // The question is answered now: a further continuation has nothing to settle.
    await expect(host.run({ ...replyInput, correlationId: "base-1:reply:2" })).rejects.toMatchObject({ code: "question_continuation_not_found" });
    expect(gateway.requests).toHaveLength(calls);
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
