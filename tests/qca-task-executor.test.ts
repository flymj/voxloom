import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { QcaTaskExecutor, type QcaSessionClientPort } from "../src/qca/qca-task-executor.ts";
import { QcaClientError, type QcaCreateSessionInput } from "../src/qca/qca-client.ts";
import type { QcaSession, QcaSessionEvent, QcaTurnEndEventType } from "../src/qca/wire.ts";
import type { ConversationInstallation, RuntimeOutputEvent } from "../src/domain.ts";
import type { CodingTaskScheduleRecord } from "../src/storage/registry.ts";
import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const SESSION_ID = "sess_00oavddqqlxq8xzqrxqx";
const INSTALLATION_ID = "00000000-0000-4000-8000-0000000000b1";
const WORKSPACE_ID = "00000000-0000-4000-8000-0000000000a1";
const QCA_AGENT_ID = "agent_00o8tennlspa8gg24bn9";
const QCA_ENVIRONMENT_ID = "env_00o8t90v62cxtaibrvv3";
const NOW = 1_000;

const roots: string[] = [];
const managers: WorkspaceManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function installation(): ConversationInstallation {
  return {
    bindingEpoch: 1,
    installationId: INSTALLATION_ID,
    workspaceId: WORKSPACE_ID,
    provider: "dingtalk",
    connectionId: "c1",
    conversationId: "conv-1",
    agentId: "agent-1",
    state: "active",
    agentRevisionPolicy: "follow_latest",
    pinnedAgentRevision: null,
    codingWorkspaceId: null,
    repositoryBindings: [],
    knowloomKb: null,
    replyMode: "mention_only",
    taskMode: "conversation",
    webAccessEnabled: false,
    sharedMcp: [],
    groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [],
    dreamTimeOverride: null,
    enabled: true,
    revision: 1,
  };
}

function qcaTask(taskId: string, sessionId = ""): CodingTaskRecord {
  const now = 10;
  return {
    taskId,
    installationId: INSTALLATION_ID,
    sourceInboxId: `${taskId}:inbox`,
    connectionId: "c1",
    conversationId: "conv-1",
    conversationKind: "group",
    actorId: "actor-1",
    actorDisplayName: "User",
    request: `请总结 ${taskId} 的现状`,
    requestDigest: `sha256:${taskId}`,
    agentId: "agent-1",
    agentRevision: 1,
    agentSnapshot: {
      displayName: "Facade",
      instructions: "Delegate remote questions.",
      modelId: "model-1",
      thinkingEffort: null,
      capabilityPacks: ["coding"],
      codingExecutionMode: "background",
      limits: {
        maxConcurrentTasks: null,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: null,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: null,
      },
      discloseCodePaths: false,
    },
    agentSnapshotDigest: `sha256:${taskId}:agent`,
    codingWorkspaceId: "",
    codingWorkspaceRevision: 0,
    codingWorkspaceRootDigest: "",
    authoritySnapshot: {
      capabilities: ["coding"],
      requiresWrite: false,
      limits: {
        maxConcurrentTasks: null,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: null,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: null,
      },
      toolCatalogDigest: "sha256:tools",
      knowledgeRevisions: [],
    },
    executionMode: "background",
    taskBrief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: `intention ${taskId}`,
      steps: [],
      deliverables: [],
      source: "fallback",
    },
    taskBriefDigest: `sha256:${taskId}:brief`,
    messageProtocolVersion: 2,
    completionDelivery: "proactive_required",
    status: "queued",
    executorKind: "qca",
    executorIdentity: "qca",
    delegate: {
      agentId: "00000000-0000-4000-8000-000000000042",
      displayName: "远端专家",
      agentRevision: 3,
      qcaAgentId: QCA_AGENT_ID,
      qcaAgentVersion: 5,
      qcaEnvironmentId: QCA_ENVIRONMENT_ID,
      qcaSessionId: sessionId,
    },
    attemptCount: 0,
    revision: 1,
    runtimeSessionId: "",
    parentRuntimeRunId: "",
    resumeId: "",
    childRuntimeRunIds: [],
    integrationState: "pending",
    resultText: "",
    errorText: "",
    notificationState: "pending",
    publicProjection: {
      schemaVersion: "voxloom.coding-public-projection.v1",
      intention: `intention ${taskId}`,
      status: "queued",
      summary: "",
      resumable: false,
    },
    publicProjectionDigest: `sha256:${taskId}:projection`,
    admittedAt: now,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
  };
}

function schedule(taskId: string): CodingTaskScheduleRecord {
  return {
    taskId,
    installationId: INSTALLATION_ID,
    status: "running",
    attemptCount: 1,
    leaseOwner: "worker",
    leaseUntil: 99_999,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

function fixture(taskId: string, sessionId = ""): {
  store: WorkspaceStore;
  workspaces: WorkspaceManager;
  task: CodingTaskRecord;
} {
  const root = mkdtempSync(join(tmpdir(), "voxloom-qca-executor-"));
  roots.push(root);
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  managers.push(workspaces);
  const store = workspaces.open(installation());
  store.createCodingTask(qcaTask(taskId, sessionId));
  const task = store.transitionCodingTask({
    taskId,
    expectedRevision: 1,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 20,
    eventType: "started",
    detail: {},
  });
  return { store, workspaces, task };
}

function qcaEvent(
  id: string,
  type: string,
  payload?: Record<string, unknown>,
): QcaSessionEvent {
  return {
    id,
    type,
    processedAt: "2026-09-03T10:00:00.000Z",
    ...(payload === undefined ? {} : { payload }),
  };
}

function agentMessage(id: string, text: string): QcaSessionEvent {
  return qcaEvent(id, "agent.message", { content: [{ type: "text", text }] });
}

interface FakeClient extends QcaSessionClientPort {
  calls: string[];
  createSessionInputs: QcaCreateSessionInput[];
  sentMessages: string[];
  listEventsInputs: Array<{ sessionId: string; afterId?: string }>;
  cancelledSessions: string[];
}

function fakeClient(options: {
  turns?: Array<{
    events: QcaSessionEvent[];
    end: QcaTurnEndEventType | undefined;
  }>;
  recorded?: QcaSessionEvent[][];
  onSendUserMessage?: () => void;
}): FakeClient {
  const calls: string[] = [];
  const createSessionInputs: QcaCreateSessionInput[] = [];
  const sentMessages: string[] = [];
  const listEventsInputs: Array<{ sessionId: string; afterId?: string }> = [];
  const cancelledSessions: string[] = [];
  const turns = [...(options.turns ?? [])];
  const recorded = [...(options.recorded ?? [])];
  let releaseTurn: (() => void) | null = null;
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  return {
    calls,
    createSessionInputs,
    sentMessages,
    listEventsInputs,
    cancelledSessions,
    async createSession(input: QcaCreateSessionInput): Promise<QcaSession> {
      calls.push("createSession");
      createSessionInputs.push(input);
      return {
        id: SESSION_ID,
        status: "running",
        environmentId: QCA_ENVIRONMENT_ID,
        agent: { id: input.agentId, version: input.agentVersion },
      };
    },
    async sendUserMessage(sessionId: string, text: string): Promise<void> {
      calls.push("sendUserMessage");
      sentMessages.push(`${sessionId}:${text}`);
      options.onSendUserMessage?.();
      releaseTurn?.();
    },
    async listEvents(input): Promise<QcaSessionEvent[]> {
      calls.push("listEvents");
      listEventsInputs.push({
        sessionId: input.sessionId,
        ...(input.afterId === undefined ? {} : { afterId: input.afterId }),
      });
      return recorded.shift() ?? [];
    },
    async cancelSession(sessionId: string): Promise<void> {
      calls.push("cancelSession");
      cancelledSessions.push(sessionId);
    },
    async *streamTurnEvents(
      _sessionId: string,
    ): AsyncGenerator<QcaSessionEvent, QcaTurnEndEventType | undefined> {
      calls.push("stream.open");
      // Live-only stream: nothing arrives until the user message lands.
      await turnGate;
      const turn = turns.shift();
      if (turn === undefined) return undefined;
      for (const event of turn.events) yield event;
      return turn.end;
    },
  };
}

function executor(
  workspaces: WorkspaceManager,
  client: QcaSessionClientPort,
): QcaTaskExecutor {
  return new QcaTaskExecutor({
    workspaces,
    client,
    now: () => NOW,
    pollMs: 1,
  });
}

test("delegates a fresh task: pins the agent, binds the session before sending, streams the answer", async () => {
  const value = fixture("qca-task-1");
  let delegateAtSend = "";
  let delegatedEventsAtSend = 0;
  const client = fakeClient({
    turns: [{
      events: [
        qcaEvent("evt_0001", "user.message"),
        qcaEvent("evt_0002", "agent.thinking", { text: "internal" }),
        agentMessage("evt_0003", "远端结论：一切正常。"),
        qcaEvent("evt_0004", "session.status_idle"),
      ],
      end: "session.status_idle",
    }],
    onSendUserMessage: () => {
      delegateAtSend =
        value.store.getCodingTask("qca-task-1")!.delegate!.qcaSessionId;
      delegatedEventsAtSend = value.store
        .domainEvents()
        .readAggregate("coding_task", "qca-task-1")
        .filter((event) => event.eventType === "CodingTaskDelegated").length;
    },
  });
  const outputs: RuntimeOutputEvent[] = [];

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-1"),
    installation: installation(),
    task: value.task,
    onPublicOutput: async (event) => {
      outputs.push(event);
    },
  });

  expect(client.createSessionInputs).toEqual([{
    agentId: QCA_AGENT_ID,
    agentVersion: 5,
    environmentId: QCA_ENVIRONMENT_ID,
    metadata: { voxloom_task_id: "qca-task-1" },
  }]);
  // The stream is live-only: subscribe first, then post, and the session was
  // durably bound (record + CodingTaskDelegated) before the message left.
  expect(client.calls.slice(0, 3)).toEqual([
    "createSession",
    "stream.open",
    "sendUserMessage",
  ]);
  expect(delegateAtSend).toBe(SESSION_ID);
  expect(delegatedEventsAtSend).toBe(1);
  expect(client.sentMessages).toHaveLength(1);
  expect(client.sentMessages[0]).toStartWith(`${SESSION_ID}:${value.task.request}\n\n`);
  expect(client.sentMessages[0]).toMatch(/定时任务|scheduled tasks/i);
  expect(client.sentMessages[0]).toMatch(/skill/i);
  expect(client.sentMessages[0]).toMatch(/reload/i);
  expect(client.sentMessages[0]).not.toContain(INSTALLATION_ID);
  expect(client.sentMessages[0]).not.toContain(WORKSPACE_ID);
  expect(client.sentMessages[0]).not.toContain("host_skills.load");
  const bound = value.store.getCodingTask("qca-task-1")!;
  expect(bound.delegate!.qcaSessionId).toBe(SESSION_ID);
  const delegated = value.store
    .domainEvents()
    .readAggregate("coding_task", "qca-task-1")
    .filter((event) => event.eventType === "CodingTaskDelegated");
  expect(delegated).toHaveLength(1);
  expect(delegated[0]!.payload).toMatchObject({
    taskId: "qca-task-1",
    qcaAgentId: QCA_AGENT_ID,
    qcaAgentVersion: 5,
    qcaSessionId: SESSION_ID,
  });
  // Only the final agent.message becomes public output; thinking never leaks.
  expect(outputs.map((event) => event.kind)).toEqual([
    "started",
    "delta",
    "accepted",
  ]);
  expect(outputs[1]).toMatchObject({ delta: "远端结论：一切正常。" });
  expect(new Set(outputs.map((event) => event.outputId)).size).toBe(1);
  expect(outcome).toMatchObject({
    status: "completed",
    resultText: "远端结论：一切正常。",
    errorText: "",
    integrationState: "completed",
    completedAt: NOW,
  });
});

test("caps the delegated public summary at the 6 000-character convention", async () => {
  const value = fixture("qca-task-summary-cap");
  const client = fakeClient({
    turns: [{
      events: [
        agentMessage("evt_0001", "远".repeat(9_000)),
        qcaEvent("evt_0002", "session.status_idle"),
      ],
      end: "session.status_idle",
    }],
  });

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-summary-cap"),
    installation: installation(),
    task: value.task,
  });

  // task-runner.ts:388-392 is the only other publicSummary producer and it caps
  // at 6 000. The coordinator writes publicSummary into publicProjection.summary
  // with no cap of its own (task-execution-coordinator.ts:380),
  // retainCodingTaskContext embeds that summary verbatim into retained history
  // (task-context.ts:109-120), and retainAssistantContextOnce does not bound it
  // either — so an uncapped remote answer grows the task row, the projection
  // digest, and a conversation_messages row without limit.
  expect(outcome.publicSummary).toHaveLength(6_000);
  // resultText stays the raw internal record: the local runner returns
  // result.resultText uncapped in every branch too.
  expect(outcome.resultText).toHaveLength(9_000);
});

test("sanitizes an absolute local path out of the delegated public summary", async () => {
  const value = fixture("qca-task-summary-sanitize");
  const client = fakeClient({
    turns: [{
      events: [
        agentMessage("evt_0001", "许可证在 /etc/voxloom/license.txt 里"),
        qcaEvent("evt_0002", "session.status_idle"),
      ],
      end: "session.status_idle",
    }],
  });

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-summary-sanitize"),
    installation: installation(),
    task: value.task,
  });

  expect(outcome.publicSummary).toContain("本地文件");
  expect(outcome.publicSummary).not.toContain("/etc/voxloom");
});

test("replays a delegated session idempotently: no new session, no resent message", async () => {
  const value = fixture("qca-task-2", SESSION_ID);
  const client = fakeClient({
    recorded: [[
      qcaEvent("evt_0001", "user.message"),
      agentMessage("evt_0002", "早已回答。"),
      qcaEvent("evt_0003", "session.status_idle"),
    ]],
  });

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-2"),
    installation: installation(),
    task: value.task,
  });

  expect(client.calls).not.toContain("createSession");
  expect(client.calls).not.toContain("sendUserMessage");
  expect(client.listEventsInputs[0]).toEqual({ sessionId: SESSION_ID });
  expect(outcome).toMatchObject({
    status: "completed",
    resultText: "早已回答。",
    errorText: "",
    integrationState: "completed",
  });
});

test("recovers from a silent stream close by polling the recorded events", async () => {
  const value = fixture("qca-task-3");
  const client = fakeClient({
    turns: [{
      events: [qcaEvent("evt_0001", "user.message")],
      end: undefined,
    }],
    recorded: [
      [],
      [
        agentMessage("evt_0002", "轮询补到的答案。"),
        qcaEvent("evt_0003", "session.status_idle"),
      ],
    ],
  });

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-3"),
    installation: installation(),
    task: value.task,
  });

  expect(client.listEventsInputs[0]).toEqual({
    sessionId: SESSION_ID,
    afterId: "evt_0001",
  });
  expect(outcome).toMatchObject({
    status: "completed",
    resultText: "轮询补到的答案。",
    integrationState: "completed",
  });
});

test("recovers from a retryable stream disconnect by polling the recorded events", async () => {
  const value = fixture("qca-task-3b");
  const base = fakeClient({
    turns: [],
    recorded: [[
      qcaEvent("evt_0001", "user.message"),
      agentMessage("evt_0002", "断流后补到的答案。"),
      qcaEvent("evt_0003", "session.status_idle"),
    ]],
  });
  const client: FakeClient = {
    ...base,
    async sendUserMessage(sessionId, text) {
      await base.sendUserMessage(sessionId, text);
    },
    async *streamTurnEvents(sessionId) {
      base.calls.push("stream.open");
      yield qcaEvent("evt_0001", "user.message");
      throw new QcaClientError("qca stream events could not reach the service", {
        retryable: true,
        status: 0,
        errorType: "",
        requestId: "",
      });
    },
  };

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-3b"),
    installation: installation(),
    task: value.task,
  });

  expect(client.listEventsInputs[0]).toEqual({
    sessionId: SESSION_ID,
    afterId: "evt_0001",
  });
  expect(outcome).toMatchObject({
    status: "completed",
    resultText: "断流后补到的答案。",
    integrationState: "completed",
  });
});

test("classifies a session error as a failed outcome", async () => {
  const value = fixture("qca-task-4");
  const client = fakeClient({
    turns: [{
      events: [
        qcaEvent("evt_0001", "user.message"),
        qcaEvent("evt_0002", "session.error", { message: "agent exploded" }),
      ],
      end: "session.error",
    }],
  });

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-4"),
    installation: installation(),
    task: value.task,
  });

  expect(outcome.status).toBe("failed");
  expect(outcome.errorText).toContain("agent exploded");
  expect(outcome.resultText).toBe("");
  expect(outcome.integrationState).toBe("pending");
});

test("classifies a terminated session as cancelled when cancellation was requested", async () => {
  const value = fixture("qca-task-5");
  const client = fakeClient({
    turns: [{
      events: [
        qcaEvent("evt_0001", "user.message"),
        qcaEvent("evt_0002", "session.status_terminated"),
      ],
      end: "session.status_terminated",
    }],
    onSendUserMessage: () => {
      const current = value.store.getCodingTask("qca-task-5")!;
      value.store.transitionCodingTask({
        taskId: current.taskId,
        expectedRevision: current.revision,
        expectedStatus: "running",
        nextStatus: "cancelling",
        updatedAt: 30,
        eventType: "cancel.requested",
        detail: {},
      });
    },
  });

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-5"),
    installation: installation(),
    task: value.task,
  });

  expect(outcome.status).toBe("cancelled");
  expect(outcome.integrationState).toBe("pending");
});

test("cancel forwards to the platform only when a session is bound", async () => {
  const bound = fixture("qca-task-6", SESSION_ID);
  const boundClient = fakeClient({});
  await executor(bound.workspaces, boundClient).cancel({
    schedule: schedule("qca-task-6"),
    installation: installation(),
    task: bound.task,
  });
  expect(boundClient.cancelledSessions).toEqual([SESSION_ID]);

  const unbound = fixture("qca-task-7");
  const unboundClient = fakeClient({});
  await executor(unbound.workspaces, unboundClient).cancel({
    schedule: schedule("qca-task-7"),
    installation: installation(),
    task: unbound.task,
  });
  expect(unboundClient.cancelledSessions).toEqual([]);
});

test("refuses foreign schedules and non-delegated tasks", async () => {
  const value = fixture("qca-task-8");
  const client = fakeClient({});
  const run = (
    task: CodingTaskRecord,
    scheduleRecord: CodingTaskScheduleRecord,
  ) =>
    executor(value.workspaces, client).execute({
      schedule: scheduleRecord,
      installation: installation(),
      task,
    });

  await expect(run(value.task, schedule("other-task"))).rejects.toThrow(
    "identity",
  );
  await expect(
    run({ ...value.task, executorKind: "runtime" }, schedule("qca-task-8")),
  ).rejects.toThrow("qca");
  await expect(
    run({ ...value.task, delegate: null }, schedule("qca-task-8")),
  ).rejects.toThrow("delegate");
  expect(client.calls).toEqual([]);
});

test("rolls the session binding back when the delegated event cannot be appended", async () => {
  const value = fixture("qca-task-9");
  // Poison the idempotency slot the executor will claim: same commandId,
  // different payload digest, so appendCommand must throw a collision.
  value.store.domainEvents().appendCommand({
    commandId: `qca-delegated:qca-task-9:${SESSION_ID}`,
    correlationId: "qca-task-9",
    appends: [{
      aggregateType: "coding_task",
      aggregateId: "qca-task-9",
      expectedSequence: 0,
      events: [{
        eventId: "poison:delegated",
        eventType: "CodingTaskDelegated",
        eventSchemaVersion: 1,
        occurredAt: 1,
        actor: { kind: "operator", id: "test" },
        causationEventId: null,
        payload: { poison: true },
      }],
    }],
    result: {},
  });
  const client = fakeClient({});

  await expect(
    executor(value.workspaces, client).execute({
      schedule: schedule("qca-task-9"),
      installation: installation(),
      task: value.task,
    }),
  ).rejects.toThrow("idempotency collision");

  expect(client.sentMessages).toEqual([]);
  expect(value.store.getCodingTask("qca-task-9")!.delegate!.qcaSessionId).toBe("");
});

test("backfills the answer when the stream reports idle without the message", async () => {
  const value = fixture("qca-task-10");
  const client = fakeClient({
    turns: [{
      events: [qcaEvent("evt_0003", "session.status_idle")],
      end: "session.status_idle",
    }],
    recorded: [[
      qcaEvent("evt_0001", "user.message"),
      agentMessage("evt_0002", "补录到的答案。"),
      qcaEvent("evt_0003", "session.status_idle"),
    ]],
  });
  const outputs: RuntimeOutputEvent[] = [];

  const outcome = await executor(value.workspaces, client).execute({
    schedule: schedule("qca-task-10"),
    installation: installation(),
    task: value.task,
    onPublicOutput: async (event) => {
      outputs.push(event);
    },
  });

  expect(client.listEventsInputs).toEqual([{ sessionId: SESSION_ID }]);
  expect(outputs.map((event) => event.kind)).toEqual([
    "started",
    "delta",
    "accepted",
  ]);
  expect(outcome).toMatchObject({
    status: "completed",
    resultText: "补录到的答案。",
    integrationState: "completed",
  });
});

test("fails the turn and cancels the session when the poll loop exceeds the deadline", async () => {
  const value = fixture("qca-task-11", SESSION_ID);
  let clock = NOW;
  const base = fakeClient({ recorded: [] });
  const client: FakeClient = {
    ...base,
    async listEvents(input) {
      clock += 400;
      return base.listEvents(input);
    },
  };

  const outcome = await new QcaTaskExecutor({
    workspaces: value.workspaces,
    client,
    now: () => clock,
    pollMs: 1,
    turnTimeoutMs: 1_000,
  }).execute({
    schedule: schedule("qca-task-11"),
    installation: installation(),
    task: value.task,
  });

  expect(outcome.status).toBe("failed");
  expect(outcome.errorText).toContain("timed out");
  expect(outcome.integrationState).toBe("pending");
  expect(client.cancelledSessions).toEqual([SESSION_ID]);
});

test("bounds the streaming phase by the same deadline as the poll loop", async () => {
  const value = fixture("qca-task-12");
  let clock = NOW;
  let produced = 0;
  const base = fakeClient({ recorded: [] });
  const client: FakeClient = {
    ...base,
    async listEvents(input) {
      clock += 400;
      return base.listEvents(input);
    },
    // A remote agent that never stops emitting non-turn-end events. Each one
    // resets the transport's idle deadline, so only the turn bound can stop it.
    async *streamTurnEvents() {
      for (let index = 0; index < 50; index += 1) {
        clock += 400;
        produced += 1;
        yield qcaEvent(`evt_${index}`, "agent.thinking", { text: "still working" });
      }
      return undefined;
    },
  };

  const outcome = await new QcaTaskExecutor({
    workspaces: value.workspaces,
    client,
    now: () => clock,
    pollMs: 1,
    turnTimeoutMs: 1_000,
  }).execute({
    schedule: schedule("qca-task-12"),
    installation: installation(),
    task: value.task,
  });

  expect(produced).toBeLessThan(10);
  expect(outcome.status).toBe("failed");
  expect(outcome.errorText).toContain("timed out");
  expect(outcome.integrationState).toBe("pending");
  expect(client.cancelledSessions).toEqual([SESSION_ID]);
});

test("classifies a turn that times out after a cancellation request as cancelled", async () => {
  const value = fixture("qca-task-13", SESSION_ID);
  let clock = NOW;
  let polls = 0;
  const base = fakeClient({ recorded: [] });
  const client: FakeClient = {
    ...base,
    async listEvents(input) {
      clock += 400;
      polls += 1;
      if (polls === 1) {
        const current = value.store.getCodingTask("qca-task-13")!;
        value.store.transitionCodingTask({
          taskId: current.taskId,
          expectedRevision: current.revision,
          expectedStatus: "running",
          nextStatus: "cancelling",
          updatedAt: 30,
          eventType: "cancel.requested",
          detail: {},
        });
      }
      return base.listEvents(input);
    },
  };

  const outcome = await new QcaTaskExecutor({
    workspaces: value.workspaces,
    client,
    now: () => clock,
    pollMs: 1,
    turnTimeoutMs: 1_000,
  }).execute({
    schedule: schedule("qca-task-13"),
    installation: installation(),
    task: value.task,
  });

  expect(outcome.status).toBe("cancelled");
  expect(outcome.integrationState).toBe("pending");
  expect(client.cancelledSessions).toEqual([SESSION_ID]);
});
