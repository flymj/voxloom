import { expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { MESSAGE_RETENTION_MS } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("retains one inbound and one canonical assistant message across duplicate delivery", async () => {
  const fixture = makeDispatchFixture();
  fixture.createDefaultAgent();
  const inboxId = fixture.acceptDirect("direct-a", "event-a", "保留这条问题");
  fixture.acceptDirect("direct-a", "event-a", "保留这条问题");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(2_000);

  const installation = fixture.registry.findInstallation("dingtalk", "c1", "direct-a")!;
  const store = fixture.workspaceManager.open(installation);
  expect(store.listConversationMessages()).toEqual([
    expect.objectContaining({
      inboxId,
      direction: "inbound",
      text: "保留这条问题",
      recordedAt: 1_000,
      expiresAt: 1_000 + MESSAGE_RETENTION_MS,
    }),
    expect.objectContaining({
      runtimeRunId: `run:${inboxId}`,
      direction: "assistant",
      text: "answer:保留这条问题",
      recordedAt: 1_000,
      expiresAt: 1_000 + MESSAGE_RETENTION_MS,
    }),
  ]);
});

test("purges messages at the exact 30-day boundary", async () => {
  const fixture = makeDispatchFixture();
  fixture.createDefaultAgent();
  fixture.acceptDirect("direct-a", "event-a", "过期测试");
  await new Dispatcher(fixture.dependencies).tick(5_000);
  const installation = fixture.registry.findInstallation("dingtalk", "c1", "direct-a")!;
  const store = fixture.workspaceManager.open(installation);
  const boundary = 5_000 + MESSAGE_RETENTION_MS;

  expect(store.purgeExpiredMessages(boundary - 1)).toBe(0);
  expect(store.count("conversation_messages")).toBe(2);
  expect(store.purgeExpiredMessages(boundary)).toBe(2);
  expect(store.count("conversation_messages")).toBe(0);
});

test("retains delivered bound non-mentions but excludes unbound and disabled conversations", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("bound", "Agent", "Instruction");
  fixture.accept("bound", "event-bound", false);
  fixture.accept("unbound", "event-unbound", false);
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);

  const store = fixture.workspaceManager.open(installation);
  expect(store.listConversationMessages()).toEqual([
    expect.objectContaining({ direction: "inbound", text: "question" }),
  ]);
  expect(fixture.runtime.calls).toHaveLength(0);

  fixture.registry.unbindGroup(installation.installationId, installation.revision);
  fixture.accept("bound", "event-disabled", true);
  await dispatcher.tick(2_000);
  expect(store.count("conversation_messages")).toBe(1);
});

test("recent conversation windows are bounded and remain chronological", async () => {
  const fixture = makeDispatchFixture();
  fixture.createDefaultAgent();
  fixture.acceptDirect("direct-a", "event-a", "第一条");
  fixture.acceptDirect("direct-a", "event-b", "第二条");
  fixture.acceptDirect("direct-a", "event-c", "第三条");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(2_000);
  await dispatcher.tick(3_000);

  const installation = fixture.registry.findInstallation("dingtalk", "c1", "direct-a")!;
  const store = fixture.workspaceManager.open(installation);
  expect(store.listRecentConversationMessages(3).map((message) => message.text)).toEqual([
    "answer:第二条",
    "第三条",
    "answer:第三条",
  ]);
});

test("CodingTask context retention is idempotent and independently queryable", () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Builder", "Build", {
    capabilityPacks: ["assistant", "coding"],
    codingWorkspace: true,
  });
  const store = fixture.workspaceManager.open(installation);
  const input = {
    retentionKey: "coding-task:task-1:terminal",
    runtimeRunId: "coding-context:task-1:terminal",
    actorId: installation.agentId,
    actorDisplayName: "Builder",
    text: "任务 task-1 状态 failed，可恢复：否",
    recordedAt: 1_000,
  };
  expect(store.retainAssistantContextOnce(input)).toBe(true);
  expect(store.retainAssistantContextOnce(input)).toBe(false);
  expect(store.listRecentCodingContexts(5)).toEqual([
    expect.objectContaining({
      retentionKey: "coding-task:task-1:terminal",
      messageType: "coding_context",
      text: input.text,
    }),
  ]);
});
