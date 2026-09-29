import { expect, test } from "bun:test";

import { createFeedbackAcceptance } from "../src/app.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import {
  createCodingTaskResult,
  resultId,
} from "../src/coding/task-attempt-model.ts";
import { buildCodingAttemptCompletionDeliveries } from "../src/coding/notification-service.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { retainCodingTaskResultContext } from "../src/coding/task-context.ts";
import { verifyCodingProjection } from "../src/coding/coding-projection-verifier.ts";

test("positive card feedback is idempotent and creates one pending knowledge hint", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Agent", "Answer from context");
  const inboxId = fixture.acceptMention(
    "group-a",
    "event-a",
    "请解释架构层次",
  );
  await new Dispatcher(fixture.dependencies).tick(1_000);

  const responseId = fixture.registry.ensureMessageEffect(inboxId).outTrackId;
  const accept = createFeedbackAcceptance(
    fixture.registry,
    fixture.workspaceManager,
  );
  const event = {
    provider: "dingtalk" as const,
    connectionId: "c1",
    providerEventId: "feedback-1",
    responseId,
    actorId: "user",
    sentiment: "positive" as const,
    occurredAt: 2_000,
  };

  await expect(accept(event)).resolves.toEqual({ inboxId, duplicate: false });
  await expect(accept(event)).resolves.toEqual({ inboxId, duplicate: true });

  const store = fixture.workspaceManager.open(installation);
  expect(store.count("feedback_events")).toBe(1);
  expect(store.count("response_feedback")).toBe(1);
  expect(
    store.listConversationMessages().filter((message) =>
      message.messageType === "feedback"
    ),
  ).toHaveLength(1);
  expect(store.listDynamicCandidates()).toEqual([
    expect.objectContaining({
      status: "pending",
      kind: "solution",
      title: "请解释架构层次",
    }),
  ]);
});

test("feedback cannot cross connection ownership", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent", "Answer from context");
  const inboxId = fixture.acceptMention("group-a", "event-a", "问题");
  await new Dispatcher(fixture.dependencies).tick(1_000);

  const accept = createFeedbackAcceptance(
    fixture.registry,
    fixture.workspaceManager,
  );
  await expect(accept({
    provider: "dingtalk",
    connectionId: "another-connection",
    providerEventId: "feedback-foreign",
    responseId: fixture.registry.ensureMessageEffect(inboxId).outTrackId,
    actorId: "user",
    sentiment: "negative",
    occurredAt: 2_000,
  })).rejects.toThrow("feedback response is not owned by this connection");
});

test("coding result feedback links delivery, attempt, and immutable result", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-coding-feedback", "Builder", "Build", {
    capabilityPacks: ["coding"],
    codingWorkspace: true,
  });
  const inboxId = fixture.acceptMention(
    "group-coding-feedback",
    "event-coding-feedback",
    "解释编程任务架构",
  );
  const inbox = fixture.registry.getInbox(inboxId)!;
  const agent = fixture.registry.getAgent(installation.agentId)!;
  const workspace = fixture.registry.getCodingWorkspace(
    installation.codingWorkspaceId!,
  )!;
  const legacy = new CodingTaskService(
    fixture.registry,
    fixture.workspaceManager,
  ).admit({
    installation,
    inbox,
    agent,
    codingWorkspace: workspace,
    requiresWrite: false,
    admittedAt: 20,
    // L8: an intake at epoch 0; without it the task epoch is unknown and 👍 cannot learn.
    sourceForgetEpoch: 0,
  });
  const store = fixture.workspaceManager.open(installation);
  store.retainInboundMessage({
    inboxId,
    messageType: "text",
    actorId: "user",
    actorDisplayName: "User",
    text: inbox.event.text,
    occurredAt: 10,
    recordedAt: 20,
  });
  const logical = store.getLogicalCodingTask(legacy.taskId)!;
  const queued = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  const running = store.transitionCodingTaskAttempt({
    attemptId: queued.attemptId,
    expectedRevision: queued.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
  });
  const permission = store.getCodingPermissionSnapshot(running.permissionSnapshotId)!;
  const result = createCodingTaskResult({
    resultId: resultId(running.attemptId),
    attemptId: running.attemptId,
    draft: {
      quality: "complete",
      summary: "主 Agent 管理记忆，Aerie 执行单个 TaskSpec。",
      facts: ["引用不继承权限"],
      evidence: [],
      artifacts: [],
      gaps: [],
    },
    createdAt: 30,
  });
  const deliveries = buildCodingAttemptCompletionDeliveries({
    task: logical,
    attempt: running,
    permission,
    result,
    terminalStatus: "completed",
    now: 30,
    delegate: null,
  });
  const completed = store.publishCodingAttemptResult({
    attemptId: running.attemptId,
    expectedRevision: running.revision,
    result,
    deliveries,
    endedAt: 30,
  });
  retainCodingTaskResultContext({
    store,
    task: { ...logical, status: "closed", closedAt: 30 },
    attempt: completed,
    result,
    actorId: agent.agentId,
    actorDisplayName: agent.displayName,
    recordedAt: 30,
  });
  new CodingTaskOutboxReconciler({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
  }).reconcileInstallation(installation, 30);
  const direct = deliveries.find((delivery) =>
    delivery.kind === "completion_direct"
  )!;
  const schedule = fixture.registry.getCodingDeliverySchedule(direct.deliveryId)!;
  let storedDelivery = store.transitionCodingTaskDelivery({
    deliveryId: direct.deliveryId,
    expectedRevision: direct.revision,
    expectedState: "pending",
    nextState: "delivering",
    attemptCount: 1,
    providerReceipt: "",
    lastError: "",
    updatedAt: 31,
  });
  storedDelivery = store.transitionCodingTaskDelivery({
    deliveryId: direct.deliveryId,
    expectedRevision: storedDelivery.revision,
    expectedState: "delivering",
    nextState: "delivered",
    attemptCount: 1,
    providerReceipt: schedule.responseId,
    lastError: "",
    updatedAt: 32,
  });

  const accept = createFeedbackAcceptance(
    fixture.registry,
    fixture.workspaceManager,
  );
  await expect(accept({
    provider: "dingtalk",
    connectionId: "c1",
    providerEventId: "feedback-coding-result",
    responseId: schedule.responseId,
    actorId: "user",
    sentiment: "positive",
    occurredAt: 40,
  })).resolves.toEqual({ inboxId, duplicate: false });

  await expect(accept({
    provider: "dingtalk",
    connectionId: "c1",
    providerEventId: "feedback-coding-result-2",
    responseId: schedule.responseId,
    actorId: "user",
    sentiment: "negative",
    comment: "这个结论还缺少边界条件",
    occurredAt: 41,
  })).resolves.toEqual({ inboxId, duplicate: false });

  expect(store.getResponseFeedback(schedule.responseId, "user")).toMatchObject({
    attemptId: running.attemptId,
    resultId: result.resultId,
    deliveryId: direct.deliveryId,
    sentiment: "negative",
  });
  expect(store.listFeedbackEvents(direct.deliveryId)).toEqual([
    expect.objectContaining({ sentiment: "positive", comment: null }),
    expect.objectContaining({
      sentiment: "negative",
      comment: "这个结论还缺少边界条件",
      commentDigest: expect.stringMatching(/^sha256:/),
    }),
  ]);
  expect(
    store.domainEvents().readAggregate("coding_feedback", "feedback-coding-result")
      .map((event) => event.eventType),
  ).toEqual(["CodingFeedbackRecorded"]);
  expect(verifyCodingProjection(store)).toMatchObject({ matches: true });
  expect(
    store.domainEvents().readAggregate("coding_feedback", "feedback-coding-result-2")
      .map((event) => event.eventType),
  ).toEqual(["CodingFeedbackRecorded"]);
  expect(store.listDynamicCandidates()).toEqual([
    expect.objectContaining({
      status: "pending",
      title: "解释编程任务架构",
      content: expect.stringContaining("主 Agent 管理记忆"),
    }),
  ]);
  const candidate = store.listDynamicCandidates()[0]!;
  store.memory().reject(candidate.candidateId, candidate.revision, { actorId: "member", role: "member", via: "group" }, 42);
  await expect(accept({
    provider: "dingtalk", connectionId: "c1", providerEventId: "feedback-coding-second-member",
    responseId: schedule.responseId, actorId: "another-member", sentiment: "positive", occurredAt: 43,
  })).resolves.toEqual({ inboxId, duplicate: false });
  expect(store.listDynamicCandidates()).toHaveLength(1);
  expect(store.getDynamicCandidate(candidate.candidateId)?.status).toBe("rejected");
  expect(store.getResponseFeedback(schedule.responseId, "another-member")?.sentiment).toBe("positive");
});

test("failure-card feedback links null result and creates no knowledge hint", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-failed-feedback", "Builder", "Build", {
    capabilityPacks: ["coding"],
    codingWorkspace: true,
  });
  const inboxId = fixture.acceptMention(
    "group-failed-feedback",
    "event-failed-feedback",
    "修复构建",
  );
  const inbox = fixture.registry.getInbox(inboxId)!;
  const agent = fixture.registry.getAgent(installation.agentId)!;
  const workspace = fixture.registry.getCodingWorkspace(
    installation.codingWorkspaceId!,
  )!;
  const legacy = new CodingTaskService(
    fixture.registry,
    fixture.workspaceManager,
  ).admit({
    installation,
    inbox,
    agent,
    codingWorkspace: workspace,
    admittedAt: 20,
  });
  const store = fixture.workspaceManager.open(installation);
  const logical = store.getLogicalCodingTask(legacy.taskId)!;
  const queued = store.getCodingTaskAttempt(logical.latestAttemptId)!;
  const running = store.transitionCodingTaskAttempt({
    attemptId: queued.attemptId,
    expectedRevision: queued.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 25,
  });
  const permission = store.getCodingPermissionSnapshot(running.permissionSnapshotId)!;
  const deliveries = buildCodingAttemptCompletionDeliveries({
    task: logical,
    attempt: running,
    permission,
    result: null,
    terminalStatus: "failed",
    fallbackSummary: "执行器没有产生可用结果。",
    now: 30,
    delegate: null,
  });
  store.finishCodingTaskAttempt({
    attemptId: running.attemptId,
    expectedRevision: running.revision,
    expectedStatus: "running",
    nextStatus: "failed",
    endedAt: 30,
    deliveries,
  });
  new CodingTaskOutboxReconciler({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
  }).reconcileInstallation(installation, 30);
  const direct = deliveries.find((delivery) =>
    delivery.kind === "completion_direct"
  )!;
  const schedule = fixture.registry.getCodingDeliverySchedule(direct.deliveryId)!;
  let storedDelivery = store.transitionCodingTaskDelivery({
    deliveryId: direct.deliveryId,
    expectedRevision: direct.revision,
    expectedState: "pending",
    nextState: "delivering",
    attemptCount: 1,
    providerReceipt: "",
    lastError: "",
    updatedAt: 31,
  });
  storedDelivery = store.transitionCodingTaskDelivery({
    deliveryId: direct.deliveryId,
    expectedRevision: storedDelivery.revision,
    expectedState: "delivering",
    nextState: "delivered",
    attemptCount: 1,
    providerReceipt: schedule.responseId,
    lastError: "",
    updatedAt: 32,
  });

  const accept = createFeedbackAcceptance(
    fixture.registry,
    fixture.workspaceManager,
  );
  await accept({
    provider: "dingtalk",
    connectionId: "c1",
    providerEventId: "feedback-failed-result",
    responseId: schedule.responseId,
    actorId: "user",
    sentiment: "positive",
    occurredAt: 40,
  });

  expect(store.getResponseFeedback(schedule.responseId, "user")).toMatchObject({
    attemptId: running.attemptId,
    resultId: null,
    deliveryId: direct.deliveryId,
  });
  expect(store.listDynamicCandidates()).toEqual([]);
});
