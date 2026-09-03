import { expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import {
  RECOVERABLE_FAILURE_CONTENT,
} from "../src/dispatch/stream-delivery.ts";
import { renderCodingTaskAcknowledgement } from "../src/dispatch/task-admission-service.ts";
import { runtimeRequestedMode } from "../src/runtime/runtime-host.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("C1 concurrent knowledge questions: a failed Runtime turn is recoverable and does not pin the lane", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "小志刚", "Answer from knowledge", {
    capabilityPacks: ["assistant", "coding"],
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

  expect(fixture.channel.updates.at(-1)?.content).toBe(RECOVERABLE_FAILURE_CONTENT);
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
    capabilityPacks: ["assistant", "coding"],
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

test("C4 write-eligible hosted turns request Build; read-only cannot exceed Aerie's Plan ceiling", () => {
  expect(runtimeRequestedMode(["read"])).toBe("plan");
  expect(runtimeRequestedMode(["read", "write"])).toBe("build");
});
