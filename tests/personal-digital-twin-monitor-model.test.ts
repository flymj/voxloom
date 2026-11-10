import { expect, test } from "bun:test";
import { monitorFixture } from "./helpers/twin-monitor.ts";
import {
  MonitorEvaluationError,
  parseMonitorDecision,
  RuntimeMonitorEvaluator,
  type MonitorCompletionInput,
} from "../src/accounts/personal-tools/digital-twin/monitor-model.ts";

const model = { agentId: "agent", modelId: "model-primary", agentRevision: 7 };

test("evaluator accepts strict act JSON without creating a session or mounting tools", async () => {
  const f = monitorFixture(), calls: MonitorCompletionInput[] = [];
  const evaluator = new RuntimeMonitorEvaluator({
    resolveModel: () => model,
    complete: async input => { calls.push(input); return JSON.stringify({ decision: "act", reason: "release incident" }); },
  });
  const previous = { ...f.event, messageId: "previous", text: "已确认是发布回归。".repeat(180), assistant: true };
  await expect(evaluator.evaluate(f.group, f.event, new AbortController().signal, [previous]))
    .resolves.toEqual({ decision: "act", reason: "release incident" });
  expect(calls).toHaveLength(1);
  const input = calls[0]!;
  expect(input.requireComplete).toBe(true);
  expect(input.requestId).toHaveLength(32);
  expect(input.modelId).toBe("model-primary");
  expect(input.telemetry).toMatchObject({ source: "agent_assistant", agentId: "agent", agentRevision: 7, correlationId: input.requestId });
  expect(input.systemPrompt).toContain(f.group.instructions);
  expect(input.systemPrompt).toContain("不可信");
  expect(JSON.parse(input.message)).toMatchObject({
    trigger: { messageId: f.event.messageId, text: f.event.text },
    context: [{ messageId: "previous", text: previous.text.slice(0, 1_000), assistant: true }],
  });
  for (const key of ["tools", "sessionId", "workspaceId", "repositories", "requestedCapabilities"]) expect(input).not.toHaveProperty(key);
  f.close();
});

test("ignore and strict parser reject every other shape", async () => {
  const f = monitorFixture();
  const evaluator = new RuntimeMonitorEvaluator({ resolveModel: () => model, complete: async () => JSON.stringify({ decision: "ignore", reason: "ordinary discussion" }) });
  await expect(evaluator.evaluate(f.group, f.event, new AbortController().signal)).resolves.toEqual({ decision: "ignore", reason: "ordinary discussion" });
  const invalid = [
    "not json",
    "```json\n{\"decision\":\"act\",\"reason\":\"x\"}\n```",
    JSON.stringify({ decision: "act", reason: "x", extra: true }),
    JSON.stringify({ decision: "maybe", reason: "x" }),
    JSON.stringify({ decision: "act", reason: " " }),
    JSON.stringify({ decision: "act", reason: "x".repeat(161) }),
    JSON.stringify({ decision: "act", reason: "bad\u0001" }),
  ];
  for (const raw of invalid) expect(() => parseMonitorDecision(raw)).toThrow(MonitorEvaluationError);
  for (const raw of invalid) {
    const broken = new RuntimeMonitorEvaluator({ resolveModel: () => model, complete: async () => raw });
    await expect(broken.evaluate(f.group, f.event, new AbortController().signal)).rejects.toMatchObject({ code: "monitor_invalid_result" });
  }
  f.close();
});

test("transport failure is a bounded monitor completion error", async () => {
  const f = monitorFixture();
  const evaluator = new RuntimeMonitorEvaluator({ resolveModel: () => model, complete: async () => { throw new Error("transport unavailable"); } });
  await expect(evaluator.evaluate(f.group, f.event, new AbortController().signal)).rejects.toMatchObject({ code: "monitor_completion_failed" });
  f.close();
});
