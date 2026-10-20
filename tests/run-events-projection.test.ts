import { describe, expect, test } from "bun:test";
import { projectOutputEvent, projectRunEnvelope } from "../src/accounts/personal-tools/run-events/projection.ts";
import { RunEventSender } from "../src/executor/run-event-sender.ts";
import type { RuntimeOutputEvent } from "../src/domain.ts";
test("output events map one-to-one", () => {
  expect(projectOutputEvent({ kind: "started", sequence: 1, outputId: "o", occurredAt: 1 })).toEqual([{ kind: "body.start", outputId: "o" }]);
  expect(projectOutputEvent({ kind: "delta", sequence: 2, outputId: "o", occurredAt: 1, delta: "hi" })).toEqual([{ kind: "body.delta", outputId: "o", delta: "hi" }]);
  expect(projectOutputEvent({ kind: "discarded", sequence: 3, outputId: "o", occurredAt: 1, reasonCode: "weird" })).toEqual([{ kind: "body.reset", outputId: "o", reasonCode: "unknown" }]);
});
test.each([
  ["tool_protocol", "tool_protocol"],
  ["provider_error", "provider_error"],
  ["tool_turn", "tool_turn"],
  ["cancelled", "cancelled"],
  ["incomplete_turn", "incomplete_turn"],
  ["wrong_language", "wrong_language"],
  ["completion_verification_rejected", "completion_verification_rejected"],
  ["tool_protocol: private upstream payload", "unknown"],
])("executor discard pipeline publishes safe reset reason %s as %s", async (reasonCode, expectedReasonCode) => {
  const delivered: Array<ReturnType<typeof projectOutputEvent>[number]> = [];
  const sender = new RunEventSender({
    runRound: 1,
    send: async (batch) => { delivered.push(...batch.events); },
  });
  await sender.send(projectOutputEvent({
    kind: "discarded", sequence: 3, outputId: "candidate", occurredAt: 1, reasonCode,
  }));
  await sender.flush();
  expect(delivered).toEqual([
    { kind: "body.reset", outputId: "candidate", reasonCode: expectedReasonCode },
  ]);
  expect(JSON.stringify(delivered)).not.toContain("private upstream payload");
});
test("settled tool-turn progress projects to no additional user events", () => {
  // The raw run.output.progress envelope is already mapped to a settle
  // (body.commit of the streamed deltas) by projectRunEnvelope through the
  // onEvent path; the projected RuntimeOutputEvent must not duplicate that
  // settle nor turn intermediate progress into a final commit.
  expect(projectOutputEvent({ kind: "progress", sequence: 4, outputId: "turn-1", occurredAt: 1 })).toEqual([]);
  expect(projectOutputEvent({ kind: "progress", sequence: 5, outputId: "turn-1", occurredAt: 1, delta: "README.md" })).toEqual([]);
});
test("executor output pipeline survives a tool-turn progress event", async () => {
  // Mirrors executor-main: onOutput pipes each projected RuntimeOutputEvent
  // through projectOutputEvent into RunEventSender.send. A settle between
  // streamed turns must neither crash the sender (undefined events) nor
  // disturb the events that follow it.
  const batches: Array<Array<ReturnType<typeof projectOutputEvent>[number]>> = [];
  const sender = new RunEventSender({
    runRound: 1,
    send: async (batch) => { batches.push(batch.events as never); },
  });
  const onOutput = async (event: RuntimeOutputEvent): Promise<void> => {
    await sender.send(projectOutputEvent(event));
  };
  await onOutput({ kind: "started", sequence: 1, outputId: "turn-1", occurredAt: 1 });
  await onOutput({ kind: "delta", sequence: 2, outputId: "turn-1", occurredAt: 2, delta: "I will inspect README.md" });
  await onOutput({ kind: "progress", sequence: 3, outputId: "turn-1", occurredAt: 3 });
  await onOutput({ kind: "started", sequence: 4, outputId: "answer", occurredAt: 4 });
  await onOutput({ kind: "delta", sequence: 5, outputId: "answer", occurredAt: 5, delta: "最终答案" });
  await onOutput({ kind: "accepted", sequence: 6, outputId: "answer", occurredAt: 6 });
  await sender.flush();
  expect(batches.flat()).toEqual([
    { kind: "body.start", outputId: "turn-1" },
    { kind: "body.delta", outputId: "turn-1", delta: "I will inspect README.md" },
    { kind: "body.start", outputId: "answer" },
    { kind: "body.delta", outputId: "answer", delta: "最终答案" },
    { kind: "body.commit", outputId: "answer", text: "" },
  ]);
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
  expect(projectRunEnvelope({ type: "run.output.progress", data: { output_id: "turn-1" } })).toEqual([{ kind: "body.commit", outputId: "turn-1", text: "", purpose: "progress" }]);
  expect(projectRunEnvelope({ type: "run.output.progress", data: {} })).toEqual([]);
  expect(projectRunEnvelope({ type: "model.reasoning", data: { text: "private" } })).toEqual([]);
});

test("merging projected stages cannot mutate later envelope projections", async () => {
  const { RunEventProducer } = await import("../src/accounts/personal-tools/run-events/producer.ts");
  const producer = new RunEventProducer({ taskId: "template-owner", runRound: 1, now: () => 0, sink: async () => {} });
  producer.push(projectRunEnvelope({ type: "tool.requested" }));
  producer.push(projectRunEnvelope({ type: "model.requested" }));
  expect(producer.pendingBatches()[0]?.events).toEqual([{ kind: "stage", code: "reply_started" }]);
  expect(projectRunEnvelope({ type: "tool.requested" })).toEqual([{ kind: "stage", code: "tool_batch" }]);
});
test("host facts produce informative progress even when the model emits no commentary",()=>{
 const projected=projectRunEnvelope({type:"tool.completed",data:{tool_id:"run_command",request_id:"call1",output:{argv:["/bin/zsh","-c","gh api orgs/t-head/repos --jq secret"],exit_code:0,stdout:"PRIVATE",stderr:"TOKEN"}}});
 expect(projected).toContainEqual(expect.objectContaining({kind:"body.commit",purpose:"progress",outputId:"host-progress:call1",text:"仓库清单查询已完成，返回 1 条结果。"}));
 expect(JSON.stringify(projected)).not.toMatch(/PRIVATE|TOKEN|t-head|--jq|正在核对/);
 const failure=projectRunEnvelope({type:"tool.failed",data:{tool_id:"mcp.mcp.voxloom-web__web_fetch",error_code:"PRIVATE"}});
 const failureText=JSON.stringify(failure) ?? "";
 expect(failureText).toContain("资料检索尚未成功");expect(failureText).not.toContain("PRIVATE");expect(failureText).not.toContain("正在核对");
 const timedOut=projectRunEnvelope({type:"tool.completed",data:{tool_id:"run_command",request_id:"call2",output:{argv:["gh","api","repos/org/repo/issues"],timed_out:true,stdout:"SECRET"}}});
 expect(JSON.stringify(timedOut)).toContain("活跃问题检索超时，尚未成功");
 expect(JSON.stringify(timedOut)).not.toContain("SECRET");
 const exited=projectRunEnvelope({type:"tool.completed",data:{tool_id:"run_command",output:{argv:["gh","pr","list"],exit_code:2,stderr:"token"}}});
 expect(JSON.stringify(exited)).toContain("PR 检索尚未成功（退出码 2）");
 expect(JSON.stringify(exited)).not.toMatch(/token|正在核对/);
});

test("repository API issue and pull endpoints retain their own activity",()=>{
 for(const [endpoint,label] of [["repos/org/repo/issues","活跃问题"],["repos/org/repo/pulls","PR"]] as const){
 const events=projectRunEnvelope({type:"tool.completed",data:{tool_id:"run_command",output:{argv:["gh","api",endpoint],exit_code:0}}});
 expect(JSON.stringify(events)).toContain(label);expect(JSON.stringify(events)).not.toContain("仓库清单");
 }
});
