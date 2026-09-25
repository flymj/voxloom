import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodingEventImporter } from "../src/coding/coding-event-import.ts";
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
