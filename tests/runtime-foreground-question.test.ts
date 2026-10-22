import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("foreground question reply and replay retain parent lineage without a new model run", async () => {
  const f = makeDispatchFixture(), installation = f.bind("g1", "Agent", "协助成员");
  const paths = resolvePaths(dirname(f.registry.chatDatabase().filename));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } }, catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", capabilities: ["text_generation"] } } }));
  let calls = 0;
  const corpus = new llmGateway.ScriptedCorpusGateway([
    [{ kind: "model.tool.request.started", payload: { index: 0, call_id: "q", name: "ask_user_question" } },
     { kind: "model.tool.request.completed", payload: { index: 0, call_id: "q", name: "ask_user_question", arguments: JSON.stringify({ prompt: "哪个格式？" }) } },
     { kind: "model.stop", payload: { reason: "tool_calls" } }],
    [{ kind: "model.content.delta", payload: { delta: "已完成说明" } }, { kind: "model.stop", payload: { reason: "stop" } }],
  ]);
  const host = await RuntimeHost.start({ paths, sessionStore: f.registry, modelGateway: { async *astream(request) {
    if (request.purpose === "completion_confirmation") {
      yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
      return;
    }
    calls++; yield* corpus.astream(request);
  } } });
  const agent = f.registry.getAgent(installation.agentId)!;
  const base = { sessionScopeId: `${installation.installationId}:foreground:user`, workspaceId: installation.workspaceId,
    instructionRevision: agent.revision, agentId: agent.agentId, modelId: "fixture:model", requestedCapabilities: ["read"] as const,
    instructions: ["协助成员"], allowQuestionReply: true, forgetEpoch: { expected: 0, current: () => 0 } };
  try {
    const originalId = f.acceptMention("g1", "question-original", "解释格式");
    const waiting = await host.run({ ...base, correlationId: originalId, message: "解释格式" });
    expect(waiting.status).toBe("partial");
    const lineage = f.registry.getRunLineage(waiting.runtimeRunId);
    expect(lineage?.inboxId).toBe(originalId);
    const replyId = f.acceptMention("g1", "question-answer", "本地格式");
    const reply = { ...base, correlationId: replyId, message: "本地格式" };
    const done = await host.run(reply);
    expect(done.status).toBe("completed");
    expect(done.runtimeRunId).toBe(waiting.runtimeRunId);
    expect(f.registry.getInboxRunAdmission(replyId)?.acceptedRunId).toBe(waiting.runtimeRunId);
    expect(f.registry.getRunLineage(waiting.runtimeRunId)).toEqual(lineage);
    await host.prepareForegroundReplay(replyId, 0);
    expect((await host.run(reply)).runtimeRunId).toBe(waiting.runtimeRunId);
    expect(calls).toBe(2);
  } finally { await host.close(); }
});
