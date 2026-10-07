import { describe, expect, test } from "bun:test";
import { projectOutputEvent, projectRunEnvelope } from "../src/accounts/personal-tools/run-events/projection.ts";
test("output events map one-to-one", () => {
  expect(projectOutputEvent({ kind: "started", sequence: 1, outputId: "o", occurredAt: 1 })).toEqual([{ kind: "body.start", outputId: "o" }]);
  expect(projectOutputEvent({ kind: "delta", sequence: 2, outputId: "o", occurredAt: 1, delta: "hi" })).toEqual([{ kind: "body.delta", outputId: "o", delta: "hi" }]);
  expect(projectOutputEvent({ kind: "discarded", sequence: 3, outputId: "o", occurredAt: 1, reasonCode: "weird" })).toEqual([{ kind: "body.reset", outputId: "o", reasonCode: "provider_error" }]);
});
test("envelopes with payloads project to category-only stages", () => {
  expect(projectRunEnvelope({ type: "tool_call_started", tool: "exec", args: { cmd: "rm -rf /" } })).toEqual([{ kind: "stage", code: "tool_batch" }]);
  expect(projectRunEnvelope({ type: "tool_call_finished", result: "secret" })).toEqual([{ kind: "stage", code: "tool_batch_done" }]);
  expect(projectRunEnvelope({ type: "thinking", text: "plan" })).toEqual([]);
  expect(projectRunEnvelope({ type: "tool_result", payload: "x" })).toEqual([]);
});
test("native runtime tools and public progress project into the user stream", () => {
  expect(projectRunEnvelope({ type: "tool.requested", data: { tool_id: "machines.exec", command: "private" } })).toEqual([{ kind: "stage", code: "tool_batch" }]);
  expect(projectRunEnvelope({ type: "tool.completed", data: { stdout: "private" } })).toEqual([{ kind: "stage", code: "tool_batch_done" }]);
  expect(projectRunEnvelope({ type: "tool.failed", data: { error: "private" } })).toEqual([{ kind: "stage", code: "tool_batch_done" }]);
  expect(projectRunEnvelope({ type: "model.requested" })).toEqual([{ kind: "stage", code: "reply_started" }]);
  expect(projectRunEnvelope({ type: "run.output.progress", data: { output_id: "turn-1" } })).toEqual([{ kind: "body.commit", outputId: "turn-1", text: "" }]);
  expect(projectRunEnvelope({ type: "run.output.progress", data: {} })).toEqual([]);
  expect(projectRunEnvelope({ type: "model.reasoning", data: { text: "private" } })).toEqual([]);
});
