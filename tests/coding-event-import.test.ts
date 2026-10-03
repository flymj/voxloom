import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodingEventImporter } from "../src/coding/coding-event-import.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { canonicalDigest, sha256Text } from "../src/coding/canonical-digest.ts";
import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import { verifyCodingProjection } from "../src/coding/coding-projection-verifier.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-import-"));
  roots.push(root);
  const installationId = crypto.randomUUID();
  const store = WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId,
    now: () => 500,
  });
  return { store, installationId };
}

function legacyTask(
  installationId: string,
  taskId: string,
  status: CodingTaskRecord["status"],
  input: { result?: string; error?: string; explicitWaiting?: boolean } = {},
): CodingTaskRecord {
  const result = input.result ?? "";
  const projection = {
    schemaVersion: "voxloom.coding-public-projection.v1" as const,
    intention: `分析 ${taskId}`,
    status,
    summary: result,
    resumable: status === "waiting",
  };
  return {
    taskId,
    installationId,
    sourceInboxId: `${taskId}:inbox`,
    connectionId: "connection-1",
    conversationId: "conversation-1",
    conversationKind: "group",
    actorId: "user-1",
    actorDisplayName: "User",
    request: `request ${taskId}`,
    requestDigest: sha256Text(`request ${taskId}`),
    agentId: "agent-1",
    agentRevision: 2,
    agentSnapshot: {
      displayName: "Agent",
      instructions: "Help",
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
    agentSnapshotDigest: sha256Text(`${taskId}:agent`),
    codingWorkspaceId: "workspace-code",
    codingWorkspaceRevision: 3,
    codingWorkspaceRootDigest: sha256Text("workspace-root"),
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
      toolCatalogDigest: sha256Text("tools"),
      knowledgeRevisions: [],
    },
    executionMode: "background",
    taskBrief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: `分析 ${taskId}`,
      steps: ["inspect"],
      deliverables: ["answer"],
      source: "fallback",
    },
    taskBriefDigest: sha256Text(`${taskId}:brief`),
    messageProtocolVersion: 2,
    completionDelivery: "proactive_required",
    status,
    executorKind: "aerie",
    executorIdentity: "aerie:test",
    delegate: null,
    attemptCount: 1,
    revision: 2,
    runtimeSessionId: `session:${taskId}`,
    parentRuntimeRunId: `run:${taskId}`,
    resumeId: input.explicitWaiting ? `resume:${taskId}` : "",
    childRuntimeRunIds: [],
    integrationState: "completed",
    resultText: result,
    errorText: input.error ?? "",
    notificationState: "delivered",
    publicProjection: projection,
    publicProjectionDigest: canonicalDigest(projection),
    admittedAt: 100,
    startedAt: status === "queued" ? null : 110,
    completedAt: ["completed", "failed", "cancelled"].includes(status) ? 150 : null,
    updatedAt: 150,
  };
}

describe("legacy coding event import", () => {
  test("imports a completed QCA task after its delegation ledger without repeating effects", () => {
    const { store, installationId } = fixture();
    const task: CodingTaskRecord = {
      ...legacyTask(installationId, "legacy-delegated", "completed", { result: "QCA result" }),
      executorKind: "qca",
      executorIdentity: "qca:agent-external",
      delegate: {
        agentId: "delegate-agent",
        displayName: "Delegate",
        agentRevision: 3,
        qcaAgentId: "agent-external",
        qcaAgentVersion: 4,
        qcaEnvironmentId: "env-external",
        qcaSessionId: "sess_external",
      },
    };
    store.createCodingTask(task);
    for (const kind of ["acceptance", "completion_group"] as const) {
      store.createCodingTaskMessageEffect({
        taskId: task.taskId,
        kind,
        state: "delivered",
        attemptCount: 1,
        content: `${kind} message`,
        providerReceipt: `receipt:${kind}`,
        lastError: "",
        revision: 1,
        updatedAt: 150,
      });
    }
    const events = store.domainEvents();
    events.appendCommand({
      commandId: "qca-delegated:legacy-delegated:sess_external",
      correlationId: task.taskId,
      appends: [{
        aggregateType: "coding_task",
        aggregateId: task.taskId,
        expectedSequence: 0,
        events: [{
          eventId: "delegation-before-import",
          eventType: "CodingTaskDelegated",
          eventSchemaVersion: 1,
          occurredAt: 110,
          actor: { kind: "operator", id: "qca-executor" },
          causationEventId: null,
          payload: {
            taskId: task.taskId,
            attemptId: `${task.taskId}:attempt:1`,
            delegateAgentId: "delegate-agent",
            delegateDisplayName: "Delegate",
            qcaAgentId: "agent-external",
            qcaAgentVersion: 4,
            qcaEnvironmentId: "env-external",
            qcaSessionId: "sess_external",
            delegatedAt: 110,
          },
        }],
      }],
      result: { taskId: task.taskId },
    });
    const prefix = events.readAggregate("coding_task", task.taskId);
    const effects = store.listCodingTaskMessageEffects(task.taskId);
    const importer = new CodingEventImporter(store);
    const options = { channel: "dingtalk" as const };
    const [imported] = importer.importAll(options);

    expect(imported?.status).toBe("completed");
    expect(events.readAggregate("coding_task", task.taskId).slice(0, prefix.length)).toEqual(prefix);
    expect(events.readAggregate("coding_task", task.taskId).map((event) => event.eventType))
      .toEqual(["CodingTaskDelegated", "CodingTaskAdmitted"]);
    expect(store.getCodingTask(task.taskId)).toEqual(task);
    expect(store.getCodingTaskAttempt(imported!.attemptId)?.executorKind).toBe("qca");
    expect(store.getCodingTaskAttempt(imported!.attemptId)?.status).toBe("completed");
    expect(store.listCodingExecutionRuns(imported!.attemptId).map((run) => run.status))
      .toEqual(["succeeded"]);
    expect(store.listCodingTaskDeliveries(imported!.attemptId).map((delivery) => delivery.state))
      .toEqual(["delivered", "delivered"]);
    expect(store.listCodingTaskMessageEffects(task.taskId)).toEqual(effects);
    events.appendCommand({
      commandId: "later-delegation-ledger",
      correlationId: task.taskId,
      appends: [{
        aggregateType: "coding_task",
        aggregateId: task.taskId,
        expectedSequence: 2,
        events: [{
          eventId: "delegation-after-import",
          eventType: "CodingTaskDelegated",
          eventSchemaVersion: 1,
          occurredAt: 160,
          actor: { kind: "operator", id: "qca-executor" },
          causationEventId: null,
          payload: prefix[0]!.payload,
        }],
      }],
      result: {},
    });
    store.projectionRunner().catchUp(codingEventProjector);
    const position = events.latestPosition();
    const command = events.readCommand(`legacy-import:${task.taskId}`);
    const digest = store.projectionDigest(codingEventProjector);

    expect(importer.importStoredTask(task, options)).toEqual(imported!);
    expect(() => importer.importStoredTask(task, {
      ...options,
      sourceTransportMessageId: "changed-import-input",
    })).toThrow("idempotency collision");
    expect(importer.importAll(options)).toEqual([]);
    expect(events.latestPosition()).toBe(position);
    expect(events.readCommand(`legacy-import:${task.taskId}`)).toEqual(command);
    expect(events.readAggregate("coding_task", task.taskId).slice(0, prefix.length)).toEqual(prefix);
    expect(store.listCodingTaskAttempts(task.taskId)).toHaveLength(1);
    expect(store.listCodingExecutionRuns(imported!.attemptId)).toHaveLength(1);
    expect(store.listCodingTaskDeliveries(imported!.attemptId)).toHaveLength(2);
    expect(store.listCodingTaskMessageEffects(task.taskId)).toEqual(effects);
    store.projectionRunner().rebuild(codingEventProjector);
    expect(store.projectionDigest(codingEventProjector)).toBe(digest);
    expect(verifyCodingProjection(store).matches).toBeTrue();
    expect(store.getCodingTask(task.taskId)?.delegate).toEqual(task.delegate);
    store.close();
  });

  test("does not overwrite a task admitted by another command", () => {
    const { store, installationId } = fixture();
    const task = legacyTask(installationId, "already-admitted", "completed", { result: "result" });
    store.createCodingTask(task);
    const events = store.domainEvents();
    events.appendCommand({
      commandId: "native-admission",
      correlationId: task.taskId,
      appends: [{
        aggregateType: "coding_task",
        aggregateId: task.taskId,
        expectedSequence: 0,
        events: [{
          eventId: "native-task-admitted",
          eventType: "CodingTaskAdmitted",
          eventSchemaVersion: 1,
          occurredAt: 100,
          actor: { kind: "operator", id: "native-admission" },
          causationEventId: null,
          payload: {
            task: {
              taskId: task.taskId,
              installationId,
              conversationSessionId: `${installationId}:foreground`,
              sourceInboxId: task.sourceInboxId,
              connectionId: task.connectionId,
              conversationId: task.conversationId,
              conversationKind: task.conversationKind,
              actorId: task.actorId,
              actorDisplayName: task.actorDisplayName,
              intention: task.request,
              intentionDigest: task.requestDigest,
              codingWorkspaceId: task.codingWorkspaceId,
              executionMode: task.executionMode,
              status: "closed",
              latestAttemptId: `${task.taskId}:attempt:1`,
              createdAt: 100,
              closedAt: 150,
            },
            protocolVersion: 3,
            sourceTransportMessageId: "native-message",
            sourceMessageDigest: task.requestDigest,
          },
        }],
      }],
      result: {},
    }, (appended) => {
      store.replaceLegacyCodingProjection(task.taskId);
      store.projectionRunner().applyInline(codingEventProjector, appended);
    });
    const history = events.readAggregate("coding_task", task.taskId);
    const position = events.latestPosition();
    const importer = new CodingEventImporter(store);
    expect(importer.importAll({ channel: "dingtalk" })).toEqual([]);
    expect(() => importer.importStoredTask(task, { channel: "dingtalk" })).toThrow();
    expect(events.readAggregate("coding_task", task.taskId)).toEqual(history);
    expect(events.latestPosition()).toBe(position);
    expect(events.readCommand(`legacy-import:${task.taskId}`)).toEqual([]);
    expect(store.getLogicalCodingTask(task.taskId)?.intention).toBe(task.request);
    store.close();
  });

  for (const eventType of ["UnknownTaskEvent", "CodingRunStarted"]) {
    test(`refuses ${eventType} in pre-admission task history without changing it`, () => {
      const { store, installationId } = fixture();
      const task = legacyTask(installationId, "unknown-task-history", "completed", { result: "result" });
      store.createCodingTask(task);
      const events = store.domainEvents();
      events.appendCommand({
        commandId: "unknown-task-command",
        correlationId: task.taskId,
        appends: [{
          aggregateType: "coding_task",
          aggregateId: task.taskId,
          expectedSequence: 0,
          events: [{
            eventId: "unknown-task-event",
            eventType,
            eventSchemaVersion: 1,
            occurredAt: 100,
            actor: { kind: "operator", id: "test" },
            causationEventId: null,
            payload: { run: { attemptId: `${task.taskId}:attempt:1`, runId: "foreign-run" } },
          }],
        }],
        result: {},
      });
      const history = events.readAggregate("coding_task", task.taskId);
      expect(() => new CodingEventImporter(store).importStoredTask(task, { channel: "dingtalk" }))
        .toThrow();
      expect(events.readAggregate("coding_task", task.taskId)).toEqual(history);
      expect(events.readCommand(`legacy-import:${task.taskId}`)).toEqual([]);
      expect(store.getCodingTask(task.taskId)).toEqual(task);
      store.close();
    });
  }

  const cases = [
    { name: "queued", legacy: "queued", expected: "queued" },
    { name: "running", legacy: "running", expected: "running" },
    { name: "cancelling", legacy: "cancelling", expected: "running" },
    { name: "waiting with anchor", legacy: "waiting", expected: "waiting_user", explicitWaiting: true, error: "请确认分支" },
    { name: "waiting without anchor", legacy: "waiting", expected: "failed", error: "" },
    { name: "partial with result", legacy: "completed", override: "partial", expected: "completed", result: "有用的源码分析" },
    { name: "partial without result", legacy: "failed", override: "partial", expected: "failed", result: "" },
    { name: "completed", legacy: "completed", expected: "completed", result: "完整结论" },
    { name: "failed", legacy: "failed", expected: "failed", error: "executor failed" },
    { name: "cancelled", legacy: "cancelled", expected: "cancelled" },
  ] as const;

  for (const [index, item] of cases.entries()) {
    test(`maps ${item.name} deterministically`, () => {
      const value = fixture();
      const task = legacyTask(
        value.installationId,
        `legacy-${index}`,
        item.legacy,
        {
          result: "result" in item ? item.result : "",
          error: "error" in item ? item.error : "",
          explicitWaiting: "explicitWaiting" in item && item.explicitWaiting,
        },
      );
      value.store.createCodingTask(task, {
        taskId: task.taskId,
        kind: "acceptance",
        state: "delivered",
        attemptCount: 1,
        content: "收到，任务已进入后台。",
        providerReceipt: `receipt:${task.taskId}`,
        lastError: "",
        revision: 1,
        updatedAt: 120,
      });
      const importer = new CodingEventImporter(value.store);
      const first = importer.importStoredTask(task, {
        channel: "dingtalk",
        sourceTransportMessageId: `message:${task.taskId}`,
        ...("override" in item ? { legacyStatusOverride: item.override } : {}),
      });
      const replay = importer.importStoredTask(task, {
        channel: "dingtalk",
        sourceTransportMessageId: `message:${task.taskId}`,
        ...("override" in item ? { legacyStatusOverride: item.override } : {}),
      });

      expect(first).toEqual(replay);
      expect(first.status).toBe(item.expected);
      expect(value.store.getCodingTask(task.taskId)).not.toBeNull();
      expect(value.store.getCodingTaskAttempt(first.attemptId)?.status).toBe(item.expected);
      expect(value.store.listCodingDomainEvents(task.taskId).length).toBeGreaterThan(0);
      expect(value.store.getCodingTaskDelivery(first.deliveryIds[0]!)?.providerReceipt)
        .toBe(`receipt:${task.taskId}`);
      expect(verifyCodingProjection(value.store).matches).toBeTrue();

      const importedResult = first.resultId === null
        ? null
        : value.store.getCodingTaskResult(first.resultId);
      if ("override" in item && item.override === "partial" && "result" in item && item.result !== "") {
        expect(importedResult?.quality).toBe("with_gaps");
        expect(importedResult?.gaps.length).toBeGreaterThan(0);
      }
      if (item.name === "completed") expect(importedResult?.quality).toBe("complete");
    });
  }

  test("replaces only a legacy compatibility projection and keeps the legacy row", () => {
    const value = fixture();
    const task = legacyTask(value.installationId, "legacy-existing", "completed", {
      result: "existing result",
    });
    const identity = value.store.identity();
    const workspacesDir = join(value.store.paths.root, "..");
    value.store.createCodingTask(task);
    value.store.close();
    const reopened = WorkspaceStore.open({
      workspacesDir,
      workspaceId: identity.workspaceId,
      installationId: value.installationId,
      now: () => 500,
    });
    const before = reopened.getLogicalCodingTask(task.taskId);
    expect(before).not.toBeNull();
    expect(before?.taskId).toBe(task.taskId);

    new CodingEventImporter(reopened).importStoredTask(task, {
      channel: "feishu",
      sourceTransportMessageId: `message:${task.taskId}`,
    });

    expect(reopened.getCodingTask(task.taskId)?.resultText).toBe("existing result");
    expect(reopened.getLogicalCodingTask(task.taskId)?.taskId).toBe(task.taskId);
    expect(reopened.domainEvents().readCommand(`legacy-import:${task.taskId}`)).not.toHaveLength(0);
    expect(verifyCodingProjection(reopened).matches).toBeTrue();
    reopened.close();
  });

  test("sanitizes private paths before a legacy result becomes referenceable", () => {
    const value = fixture();
    const task = legacyTask(value.installationId, "legacy-private-path", "completed", {
      result: "结论来自 /Users/example/private-repository/src/secret.ts",
      error: "缺少 /home/runner/private.log 的证据",
    });
    value.store.createCodingTask(task);
    const imported = new CodingEventImporter(value.store).importStoredTask(task, {
      channel: "dingtalk",
      sourceTransportMessageId: "message-private-path",
    });
    const result = value.store.getCodingTaskResult(imported.resultId!)!;
    expect(result.summary).toContain("本地文件");
    expect(result.gaps.join(" ")).toContain("本地文件");
    expect(JSON.stringify(result)).not.toContain("/Users/example");
    expect(JSON.stringify(result)).not.toContain("/home/runner");
  });
});
