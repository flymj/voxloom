import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import type { ConversationInstallation } from "../domain.ts";
import type { CodingTaskScheduleRecord, Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type {
  CodingTaskExecutionOutcome,
  CodingTaskExecutor,
} from "./task-scheduler.ts";
import type { CodingTaskRecord } from "./task-model.ts";
import type { IntegrationCoordinator } from "./integration-coordinator.ts";
import type {
  CodingRuntimeLimits,
  CodingRuntimePort,
} from "../runtime/coding-task-runtime.ts";

export type {
  CodingRuntimePort,
  CodingRuntimeTaskInput,
} from "../runtime/coding-task-runtime.ts";

export class TaskRunner implements CodingTaskExecutor {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #runtime: CodingRuntimePort;
  readonly #integration: IntegrationCoordinator;
  readonly #now: () => number;

  constructor(options: {
    registry: Registry;
    workspaces: WorkspaceManager;
    runtime: CodingRuntimePort;
    integration: IntegrationCoordinator;
    now?: () => number;
  }) {
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#runtime = options.runtime;
    this.#integration = options.integration;
    this.#now = options.now ?? Date.now;
  }

  async execute(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
  }): Promise<CodingTaskExecutionOutcome> {
    const { installation, task } = input;
    if (
      input.schedule.taskId !== task.taskId ||
      input.schedule.installationId !== installation.installationId ||
      task.installationId !== installation.installationId
    ) {
      throw new Error("coding task execution identity mismatch");
    }
    const workspace = this.#registry.getCodingWorkspace(task.codingWorkspaceId);
    if (
      workspace === null ||
      !workspace.enabled ||
      workspace.revision !== task.codingWorkspaceRevision ||
      digest(realpathSync(workspace.rootPath)) !== task.codingWorkspaceRootDigest
    ) {
      throw new Error("coding task workspace authority changed after admission");
    }
    const store = this.#workspaces.open(installation);
    const retryGeneration = store
      .listCodingTaskEvents(task.taskId)
      .filter((event) => event.eventType === "operator.retry").length;
    const runtimeCorrelationId = retryGeneration === 0
      ? task.taskId
      : `${task.taskId}:retry:${retryGeneration}`;
    const result = await this.#runtime.runCodingTask({
      taskId: task.taskId,
      correlationId: runtimeCorrelationId,
      sessionScopeId: `coding-task:${task.taskId}`,
      workspaceId: installation.workspaceId,
      instructionRevision: task.agentRevision,
      repositoryRoot: workspace.rootPath,
      accessMode: task.accessMode,
      instructions: codingInstructions(task),
      modelId: task.agentSnapshot.modelId,
      message: task.request,
      limits: runtimeLimits(task),
      onStarted: async (started) => {
        const current = store.getCodingTask(task.taskId);
        if (
          current !== null &&
          (current.status === "running" || current.status === "cancelling")
        ) {
          store.transitionCodingTask({
            taskId: current.taskId,
            expectedRevision: current.revision,
            expectedStatus: current.status,
            nextStatus: current.status,
            updatedAt: this.#now(),
            eventType: "runtime.started",
            detail: {},
            patch: {
              runtimeSessionId: started.runtimeSessionId,
              parentRuntimeRunId: started.runtimeRunId,
            },
          });
        }
        store.recordCodingTaskRun({
          taskId: task.taskId,
          runtimeRunId: started.runtimeRunId,
          runtimeSessionId: started.runtimeSessionId,
          role: "parent",
          status: "running",
          receipt: {},
          createdAt: task.startedAt ?? this.#now(),
          updatedAt: this.#now(),
        });
      },
    });
    if (result.correlationId !== runtimeCorrelationId) {
      throw new Error("Runtime returned a foreign coding task correlation");
    }
    store.recordCodingTaskRun({
      taskId: task.taskId,
      runtimeRunId: result.runtimeRunId,
      runtimeSessionId: result.runtimeSessionId,
      role: "parent",
      status: result.status,
      receipt: {
        runtimeTaskId: result.runtimeTaskId,
        resultDigest: digest(result.resultText),
        errorDigest: digest(result.errorText),
      },
      createdAt: task.startedAt ?? this.#now(),
      updatedAt: this.#now(),
    });
    for (const child of result.childRuns) {
      store.recordCodingTaskRun({
        taskId: task.taskId,
        runtimeRunId: child.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "child",
        status: child.status,
        receipt: {
          ...child.receipt,
          role: child.role,
          readOnly: child.readOnly,
          summary: child.summary,
        },
        createdAt: task.startedAt ?? this.#now(),
        updatedAt: this.#now(),
      });
    }
    const current = store.getCodingTask(task.taskId);
    if (current === null) throw new Error(`coding task ${task.taskId} disappeared`);
    if (current.status === "running" || current.status === "cancelling") {
      store.transitionCodingTask({
        taskId: task.taskId,
        expectedRevision: current.revision,
        expectedStatus: current.status,
        nextStatus: current.status,
        updatedAt: this.#now(),
        eventType: "runtime.settled",
        detail: { status: result.status, childCount: result.childRuns.length },
        patch: {
          runtimeSessionId: result.runtimeSessionId,
          parentRuntimeRunId: result.runtimeRunId,
          childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
        },
      });
    }
    const runtimeSettledTask = store.getCodingTask(task.taskId);
    if (runtimeSettledTask?.status === "cancelling") {
      return {
        status: "cancelled",
        resultText: result.resultText,
        errorText: "cancelled by the originating user",
        integrationState: "pending",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    if (result.status === "failed") {
      return {
        status: "failed",
        resultText: result.resultText,
        errorText: result.errorText || "Runtime coding task failed",
        integrationState: "pending",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    if (task.accessMode === "read_only") {
      return {
        status: "completed",
        resultText: commentsResult(result.resultText),
        errorText: "",
        integrationState: "completed",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    const integration = await this.#integration.integrate({
      installationId: installation.installationId,
      runtimeTaskId: result.runtimeTaskId,
      children: result.childRuns,
    });
    for (const child of integration.children) {
      const prior = store.getCodingTaskRun(task.taskId, child.runtimeRunId);
      if (prior === null) continue;
      store.recordCodingTaskRun({
        ...prior,
        receipt: { ...child.receipt },
        updatedAt: this.#now(),
      });
    }
    if (integration.state === "conflict") {
      return {
        status: "failed",
        resultText: result.resultText,
        errorText: integration.errorText || "coding integration conflicted",
        integrationState: "conflict",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    const closure = deliveryReference(result.resultText, integration.children);
    if (closure === null) {
      return {
        status: "failed",
        resultText: result.resultText,
        errorText: "coding task completed without a commit or pull request reference",
        integrationState: "completed",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    return {
      status: "completed",
      resultText: closureResult(result.resultText, closure),
      errorText: "",
      integrationState: "completed",
      completedAt: this.#now(),
      childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
    };
  }

  async cancel(input: { task: CodingTaskRecord }): Promise<void> {
    if (input.task.parentRuntimeRunId === "") return;
    await this.#runtime.cancelCodingTask({
      runtimeRunId: input.task.parentRuntimeRunId,
      operationId: `voxloom:${input.task.taskId}:cancel`,
    });
  }
}

function runtimeLimits(task: CodingTaskRecord): CodingRuntimeLimits {
  const limits: CodingRuntimeLimits = {};
  if (task.authoritySnapshot.limits.maxToolCallsPerTask !== null) {
    limits.max_effects = task.authoritySnapshot.limits.maxToolCallsPerTask;
  }
  if (task.authoritySnapshot.limits.maxTaskRuntimeSeconds !== null) {
    limits.max_wall_seconds = task.authoritySnapshot.limits.maxTaskRuntimeSeconds;
  }
  return limits;
}

function codingInstructions(task: CodingTaskRecord): string[] {
  const limits = task.authoritySnapshot.limits;
  const constraints: string[] = [];
  if (limits.maxChildAgentsPerTask !== null) {
    constraints.push(
      `Spawn at most ${limits.maxChildAgentsPerTask} child AgentRuns for this task.`,
    );
  }
  if (limits.maxChildRuntimeSeconds !== null) {
    constraints.push(
      `Pass max_wall_seconds=${limits.maxChildRuntimeSeconds} in every agent_task.spawn limits object.`,
    );
  }
  if (limits.maxToolCallsPerTask !== null) {
    constraints.push(
      `The Host enforces at most ${limits.maxToolCallsPerTask} write effects for the parent.`,
    );
  }
  return [
    task.agentSnapshot.instructions,
    task.accessMode === "read_only"
      ? [
          "Inspect this repository as a durable read-only coding task.",
          "Do not modify files, create commits, or access paths outside the registered repository.",
          "Return concise Comments with source-grounded findings and explicitly state uncertainty.",
          ...constraints,
        ].join("\n")
      : [
          "Execute this durable coding task and verify the result before completion.",
          "Use only Runtime-governed tools. Use agent_task.spawn/list/wait/cancel for fan-out.",
          "Delegate repository writes to build.isolated children; do not edit the parent repository directly.",
          "Wait for every spawned child and report partial or failed children explicitly.",
          "The final result must include the commit or pull request reference and verification summary.",
          ...constraints,
        ].join("\n"),
  ];
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function commentsResult(value: string): string {
  const text = value.trim();
  if (/^comments\s*[:：]?/i.test(text)) return text;
  return text === "" ? "Comments\n\n没有形成可交付的分析结论。" : `Comments\n\n${text}`;
}

function deliveryReference(
  resultText: string,
  children: ReadonlyArray<{ receipt: Record<string, unknown> }>,
): { label: "Commit" | "Pull request"; value: string } | null {
  const pullRequest = resultText.match(/https?:\/\/\S+\/(?:pull|merge_requests)\/\d+/i);
  if (pullRequest !== null) {
    return { label: "Pull request", value: pullRequest[0] };
  }
  const namedCommit = resultText.match(/(?:commit|提交)\s*[:：#]?\s*([0-9a-f]{6,40})/i);
  if (namedCommit !== null) return { label: "Commit", value: namedCommit[1]! };
  for (const child of children) {
    const found = referenceInRecord(child.receipt);
    if (found !== null) return found;
  }
  return null;
}

function referenceInRecord(
  record: Record<string, unknown>,
): { label: "Commit" | "Pull request"; value: string } | null {
  const pullRequestKeys = new Set(["pullRequestUrl", "pull_request_url", "prUrl"]);
  const commitKeys = new Set([
    "commit",
    "commitId",
    "commit_id",
    "mergedHead",
    "headSha",
    "head_sha",
    "sha",
  ]);
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string" && value.trim() !== "") {
      if (pullRequestKeys.has(key)) {
        return { label: "Pull request", value: value.trim() };
      }
      if (commitKeys.has(key) && /^[0-9a-f]{6,40}$/i.test(value.trim())) {
        return { label: "Commit", value: value.trim() };
      }
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const nested = referenceInRecord(value as Record<string, unknown>);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function closureResult(
  value: string,
  closure: { label: "Commit" | "Pull request"; value: string },
): string {
  const text = value.trim();
  if (text.includes(closure.value)) return text;
  return `${text}\n\nClosure\n\n${closure.label}: ${closure.value}`.trim();
}
