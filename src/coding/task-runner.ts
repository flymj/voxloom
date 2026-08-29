import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import type { ConversationInstallation } from "../domain.ts";
import type { CodingTaskScheduleRecord, Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import type {
  CodingTaskExecutionOutcome,
  CodingTaskExecutor,
} from "./task-scheduler.ts";
import type { CodingTaskRecord } from "./task-model.ts";
import type { IntegrationCoordinator } from "./integration-coordinator.ts";
import type {
  CodingRuntimeLimits,
  CodingRuntimePort,
  CodingRuntimeTaskInput,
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
  readonly #knownSecrets: () => readonly string[];

  constructor(options: {
    registry: Registry;
    workspaces: WorkspaceManager;
    runtime: CodingRuntimePort;
    integration: IntegrationCoordinator;
    now?: () => number;
    knownSecrets?: () => readonly string[];
  }) {
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#runtime = options.runtime;
    this.#integration = options.integration;
    this.#now = options.now ?? Date.now;
    this.#knownSecrets = options.knownSecrets ?? (() => []);
  }

  async execute(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
    onPublicOutput?: CodingRuntimeTaskInput["onOutput"];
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
      instructions: codingInstructions(task),
      modelId: task.agentSnapshot.modelId,
      message: task.request,
      taskBrief: task.taskBrief,
      limits: runtimeLimits(task),
      requiresWrite: task.authoritySnapshot.requiresWrite,
      ...(task.runtimeSessionId === ""
        ? {}
        : { existingSessionId: task.runtimeSessionId }),
      ...(task.parentRuntimeRunId === ""
        ? {}
        : { existingRunId: task.resumeId || task.parentRuntimeRunId }),
      ...(task.childRuntimeRunIds.length === 0
        ? {}
        : { existingChildRunIds: [...task.childRuntimeRunIds] }),
      ...(input.onPublicOutput === undefined
        ? {}
        : { onOutput: input.onPublicOutput }),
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
      onSessionPrepared: async (runtimeSessionId) => {
        const current = store.getCodingTask(task.taskId);
        if (
          current !== null &&
          (current.status === "running" || current.status === "cancelling") &&
          current.runtimeSessionId === ""
        ) {
          store.transitionCodingTask({
            taskId: current.taskId,
            expectedRevision: current.revision,
            expectedStatus: current.status,
            nextStatus: current.status,
            updatedAt: this.#now(),
            eventType: "runtime.session_prepared",
            detail: {},
            patch: { runtimeSessionId },
          });
        }
      },
    });
    const publicSummary = new PublicPathPolicy({
      roots: [{ path: workspace.rootPath, displayName: workspace.displayName }],
      knownSecrets: this.#knownSecrets(),
    }).sanitize(
      (result.status === "failed" || result.status === "cancelled"
        ? result.errorText || result.resultText
        : result.resultText || result.errorText),
    ).trim().slice(0, 6_000);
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
          resumeId: result.resumeId ?? result.runtimeRunId,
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
        publicSummary,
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
        publicSummary,
        integrationState: "pending",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    if (result.status === "cancelled") {
      return {
        status: "cancelled",
        resultText: result.resultText,
        errorText: result.errorText,
        publicSummary,
        integrationState: "pending",
        completedAt: this.#now(),
        ...(result.resumeId === undefined ? {} : { resumeId: result.resumeId }),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    if (result.status === "waiting" || result.status === "partial") {
      return {
        status: result.status,
        resultText: result.resultText,
        errorText: result.errorText,
        publicSummary,
        integrationState: "pending",
        completedAt: this.#now(),
        resumeId: result.resumeId ?? result.runtimeRunId,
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
        publicSummary,
        integrationState: "conflict",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    return {
      status: "completed",
      resultText: result.resultText,
      errorText: "",
      publicSummary,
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
    [
      "Execute this durable coding task and verify the result before completion.",
      "Use only Runtime-governed tools. Use agent_task.spawn/list/wait/cancel for fan-out.",
      "Delegate repository writes to build.isolated children; do not edit the parent repository directly.",
      "Wait for every spawned child and report partial or failed children explicitly.",
      ...constraints,
    ].join("\n"),
  ];
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}
