import { expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import {
  SERVICE_FAILURE_CONTENT,
} from "../src/dispatch/stream-delivery.ts";
import { renderCodingTaskAcknowledgement } from "../src/dispatch/task-admission-service.ts";
import { runtimeRequestedMode } from "../src/runtime/runtime-host.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("C1 concurrent knowledge questions: a failed Runtime turn is recoverable and does not pin the lane", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "小志刚", "Answer from knowledge", {
    codingWorkspace: true,
  });
  fixture.runtime.intentPreview = {
    selectedCapability: "assistant",
    intent: "conversation",
    workflow: "conversation",
    confidence: 1,
    requiresWrite: false,
  };
  fixture.runtime.runStatus = "failed";
  fixture.runtime.emptyFailedResult = true;
  fixture.acceptMention(
    "group-a",
    "event-nvidia",
    "关于Nvidia最新的芯片，你有什么振奋人心的硬件特性要分享给我们吗？",
  );

  await new Dispatcher(fixture.dependencies).tick(1_000);

  expect(fixture.channel.updates.at(-1)?.content).toBe(`> User: 关于Nvidia最新的芯片，你有什么振奋人心的硬件特性要分享给我们吗？\n\n<a atId="user">User</a> ${SERVICE_FAILURE_CONTENT}`);
  expect(fixture.channel.updates.at(-1)?.content).not.toBe("这次没有顺利完成，请稍后再试。");

  fixture.runtime.runStatus = "completed";
  fixture.runtime.emptyFailedResult = false;
  fixture.acceptMention("group-a", "event-kb", "你有哪些知识库？");
  await new Dispatcher(fixture.dependencies).tick(1_001);

  expect(
    fixture.channel.updates.some((update) => update.content.includes("你有哪些知识库？")),
  ).toBe(true);
});

test("C2 spoken coding acknowledgement stays a sentence, not an investigation form", () => {
  const spoken = renderCodingTaskAcknowledgement({
    schemaVersion: "voxloom.coding-task-brief.v2",
    intention: "在代码里定位这句话为什么出现",
    steps: [
      "在代码中定位这句话的产生分支",
      "沿消息入站链路检查共享状态",
      "输出结论；本次只读排查，不改代码",
    ],
    deliverables: ["代码审阅结论"],
    assumptions: [
      "以当前绑定工作区为准",
      "只排查不修改",
    ],
    userVisibleScope: "在绑定编程空间内只读排查",
    source: "model",
  }, "group");

  expect(spoken).toBe(
    "好，我去处理：在代码里定位这句话为什么出现\n\n完成后我会回复你最初的这条消息。",
  );
  expect(spoken).not.toContain("任务拆分");
  expect(spoken).not.toContain("默认假设");
  expect(spoken).not.toContain("沿消息入站链路");
});

test("C3 invalid intake JSON falls back to answering instead of a routing dead-end", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "小志刚", "Answer from knowledge", {
    codingWorkspace: true,
  });
  fixture.runtime.malformedIntake = true;
  fixture.acceptMention(
    "group-a",
    "event-serial",
    "所以你是单线程按顺序返回的吗？",
  );

  await new Dispatcher(fixture.dependencies).tick(1_000);

  expect(fixture.runtime.calls).toHaveLength(1);
  expect(fixture.channel.sent).toHaveLength(0);
  expect(fixture.channel.updates.some((update) => update.final)).toBe(true);
  expect(
    fixture.channel.updates.find((update) => update.final)?.content,
  ).toContain("所以你是单线程按顺序返回的吗？");
});

test("C4 hosted turns request the general mode; access_mode carries the ceiling", () => {
  expect(runtimeRequestedMode(["read"])).toBe("general");
  expect(runtimeRequestedMode(["read", "write"])).toBe("general");
});

test("C5 the first follow-up can see an earlier request that was never answered", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "天才小强", "Answer from evidence");
  fixture.runtime.runStatus = "failed";
  fixture.runtime.emptyFailedResult = true;
  fixture.acceptMention(
    "group-a",
    "event-frozen",
    "review.step: failed to freeze review patch，这个该从哪里查？",
    "hejianan",
  );
  await new Dispatcher(fixture.dependencies).tick(1_000);

  fixture.runtime.runStatus = "completed";
  fixture.runtime.emptyFailedResult = false;
  const followupId = fixture.acceptMention("group-a", "event-alive", "你现在活过来了吗？", "flymj");
  await new Dispatcher(fixture.dependencies).tick(1_500);

  const followup = fixture.runtime.calls.find((call) => call.correlationId === followupId);
  const instructions = followup?.instructions.join("\n") ?? "";
  expect(instructions).toContain("UNANSWERED_CONVERSATION_REQUESTS");
  expect(instructions).toContain("hejianan");
  expect(instructions).toContain("这个该从哪里查？");
  expect(instructions).not.toContain("你现在活过来了吗？");
});

test("C6 a question that was already answered is not replayed as an open request", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "天才小强", "Answer from evidence");
  fixture.acceptMention("group-a", "event-asked", "你有哪些知识库？", "hejianan");
  await new Dispatcher(fixture.dependencies).tick(1_000);

  const followupId = fixture.acceptMention("group-a", "event-next", "再说说第二个", "flymj");
  await new Dispatcher(fixture.dependencies).tick(1_500);

  const followup = fixture.runtime.calls.find((call) => call.correlationId === followupId);
  expect(followup?.instructions.join("\n")).not.toContain("UNANSWERED_CONVERSATION_REQUESTS");
});

test("C7 an unanswered request from the same sender is shown once the reply failed", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "天才小强", "Answer from evidence");
  fixture.runtime.runStatus = "failed";
  fixture.runtime.emptyFailedResult = true;
  fixture.acceptMention("group-a", "event-first", "第一条问题", "flymj");
  await new Dispatcher(fixture.dependencies).tick(1_000);
  fixture.runtime.runStatus = "completed";
  fixture.runtime.emptyFailedResult = false;
  const followupId = fixture.acceptMention("group-a", "event-second", "怎么不说话了？", "flymj");
  await new Dispatcher(fixture.dependencies).tick(1_500);

  const followup = fixture.runtime.calls.find((call) => call.correlationId === followupId);
  expect(followup?.instructions.join("\n")).toContain("第一条问题");
  expect(
    fixture.workspaceManager.open(installation).listUnansweredRequestMessages({}),
  ).toHaveLength(1);
});

test("a failed foreground run whose model connection died says why in the final reply", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "小志刚", "Answer from knowledge", { codingWorkspace: true });
  fixture.runtime.runStatus = "failed";
  fixture.runtime.emptyFailedResult = true;
  const failed = { status: 0, retry_decision: "retry", transport_cause: { hop: "llm-proxy", name: "Error", code: "ECONNRESET", elapsed_ms: 12000 }, upstream_error: { type: "upstream_error", message: "sk-ant-SECRET" } };
  fixture.runtime.runtimeEvents = [
    { sequence: 1, type: "model.request.attempt.failed", occurred_at: 1, data: failed },
    { sequence: 2, type: "model.error", occurred_at: 2, data: { ...failed, code: "upstream_error", retry_decision: "exhausted" } },
  ];
  fixture.acceptMention("group-a", "event-model-lost", "总结一下");

  await new Dispatcher(fixture.dependencies).tick(1_000);

  const content = fixture.channel.updates.at(-1)?.content ?? "";
  expect(content).toBe(`> User: 总结一下\n\n<a atId="user">User</a> ${SERVICE_FAILURE_CONTENT}\n模型流中断：本地代理 ECONNRESET @12.0s，0 token（已重试 1 次）`);
  expect(content).not.toContain("sk-ant");
});
