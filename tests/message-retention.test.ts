import { expect, test } from "bun:test";

import { Dispatcher, conversationSessionScopeId } from "../src/dispatch/dispatcher.ts";
import { retainCodingTaskResultContext } from "../src/coding/task-context.ts";
import {
  createCodingTaskResult,
  initialAttemptId,
} from "../src/coding/task-attempt-model.ts";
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
      retentionKey: `inbound:${inboxId}`,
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

test("retains one immutable result projection keyed by result identity", () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Builder", "Build", {
    capabilityPacks: ["assistant", "coding"],
    codingWorkspace: true,
  });
  const store = fixture.workspaceManager.open(installation);
  const taskId = "task-result-context";
  const attemptId = initialAttemptId(taskId);
  const result = createCodingTaskResult({
    resultId: `${attemptId}:result`,
    attemptId,
    draft: {
      quality: "with_gaps",
      summary: "已确认主调度路径",
      facts: ["主 Agent 持有对话记忆"],
      evidence: [],
      artifacts: [{
        kind: "comment",
        label: "实现说明",
        reference: "comment:1",
        digest: "sha256:comment",
      }],
      gaps: ["尚未覆盖重启测试"],
    },
    createdAt: 1_000,
  });
  const input = {
    store,
    task: {
      taskId,
      installationId: installation.installationId,
      conversationSessionId: `${installation.installationId}:foreground`,
      sourceInboxId: "inbox-1",
      connectionId: installation.connectionId,
      conversationId: installation.conversationId,
      conversationKind: "group" as const,
      actorId: "user",
      actorDisplayName: "User",
      intention: "解释调度架构",
      intentionDigest: "sha256:intention",
      codingWorkspaceId: installation.codingWorkspaceId!,
      executionMode: "background" as const,
      status: "closed" as const,
      latestAttemptId: attemptId,
      createdAt: 900,
      closedAt: 1_000,
    },
    attempt: {
      attemptId,
      taskId,
      attemptNumber: 1,
      continuesAttemptId: null,
      status: "completed" as const,
      taskSpecId: `${attemptId}:spec`,
      permissionSnapshotId: `${attemptId}:authority`,
      executorKind: "aerie" as const,
      executorIdentity: "aerie:test",
      currentRunId: "run-1",
      resultId: result.resultId,
      waitingPromptId: null,
      revision: 3,
      queuedAt: 900,
      startedAt: 950,
      endedAt: 1_000,
      updatedAt: 1_000,
    },
    result,
    actorId: installation.agentId,
    actorDisplayName: "Builder",
    recordedAt: 1_000,
  };

  expect(retainCodingTaskResultContext(input)).toBe(true);
  expect(retainCodingTaskResultContext(input)).toBe(false);
  expect(store.listRecentCodingContexts(5)).toEqual([
    expect.objectContaining({
      retentionKey: `coding-result:${result.resultId}`,
      text: expect.stringContaining("质量: with_gaps"),
    }),
  ]);
});

test("keeps the foreground session scope stable across Agent revisions", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Agent", "Instruction v1");
  fixture.acceptMention("group-a", "event-a", "第一问");
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);

  const agent = fixture.registry.getAgent(installation.agentId)!;
  fixture.registry.updateAgent(agent.agentId, agent.revision, {
    instructions: "Instruction v2",
  });
  fixture.acceptMention("group-a", "event-b", "第二问");
  await dispatcher.tick(2_000);

  expect(fixture.runtime.calls.map((call) => call.sessionScopeId)).toEqual([
    conversationSessionScopeId(installation.installationId, "user"),
    conversationSessionScopeId(installation.installationId, "user"),
  ]);
  expect(fixture.runtime.calls.map((call) => call.instructionRevision)).toEqual([1, 2]);
});
