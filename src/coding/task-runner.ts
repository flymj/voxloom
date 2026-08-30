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
import { ACTIVATION_RESEND_REQUIRED } from "../runtime/coding-task-runtime.ts";
import { canonicalDigest } from "./canonical-digest.ts";
import type {
  CodingArtifact,
  CodingEvidence,
  CodingExecutionStatus,
} from "./task-attempt-model.ts";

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
    const logicalTask = store.getLogicalCodingTask(task.taskId);
    const attempt = logicalTask === null
      ? null
      : store.getCodingTaskAttempt(logicalTask.latestAttemptId);
    const permission = attempt === null
      ? null
      : store.getCodingPermissionSnapshot(attempt.permissionSnapshotId);
    const spec = attempt === null
      ? null
      : store.getCodingTaskSpec(attempt.taskSpecId);
    if (
      logicalTask === null ||
      attempt === null ||
      permission === null ||
      spec === null ||
      spec.specDigest !== canonicalDigest(
        (({ specDigest: _digest, ...content }) => content)(spec),
      ) ||
      permission.snapshotDigest !== canonicalDigest(
        (({ snapshotDigest: _digest, ...content }) => content)(permission),
      ) ||
      spec.permissionSnapshot.snapshotDigest !== permission.snapshotDigest ||
      permission.codingWorkspaceRootDigest !== task.codingWorkspaceRootDigest ||
      (permission.accessMode === "controlled_write") !==
        task.authoritySnapshot.requiresWrite
    ) {
      throw new Error("coding attempt frozen authority changed after admission");
    }
    const attemptInputs = store.listCodingAttemptInputs(attempt.attemptId);
    const effectiveInputDigest = canonicalDigest(attemptInputs.map((item) => ({
      ordinal: item.ordinal,
      kind: item.kind,
      waitingPromptId: item.waitingPromptId,
      contentDigest: item.contentDigest,
    })));
    const recordDurableRun = (record: {
      runtimeRunId: string;
      runtimeSessionId: string;
      role: "parent" | "child";
      status: CodingExecutionStatus;
      receipt: Record<string, unknown>;
      replacesRuntimeRunId?: string;
      endedAt?: number | null;
    }) => {
      const runs = store.listCodingExecutionRuns(attempt.attemptId);
      const existing = runs.find((item) =>
        item.runtimeRunId === record.runtimeRunId && item.role === record.role
      );
      const latestParentGeneration = Math.max(
        0,
        ...runs.filter((item) => item.role === "parent")
          .map((item) => item.generation),
      );
      const generation = existing?.generation ??
        (record.role === "parent"
          ? latestParentGeneration + 1
          : Math.max(1, latestParentGeneration));
      const predecessor = record.replacesRuntimeRunId === undefined
        ? null
        : runs.find((item) =>
            item.runtimeRunId === record.replacesRuntimeRunId &&
            item.role === "parent"
          ) ?? null;
      const durable = store.recordCodingExecutionRun({
        runId: existing?.runId ??
          `${attempt.attemptId}:execution:${generation}:${record.role}:${digest(record.runtimeRunId)}`,
        attemptId: attempt.attemptId,
        generation,
        replacesRunId: existing?.replacesRunId ?? predecessor?.runId ?? null,
        runtimeSessionId: record.runtimeSessionId,
        runtimeRunId: record.runtimeRunId,
        role: record.role,
        status: record.status,
        authorityDigest: permission.snapshotDigest,
        effectiveInputDigest,
        receipt: record.receipt,
        createdAt: existing?.createdAt ?? task.startedAt ?? this.#now(),
        updatedAt: this.#now(),
        endedAt: record.endedAt ?? existing?.endedAt ?? null,
      });
      if (record.role === "parent") {
        const currentAttempt = store.getCodingTaskAttempt(attempt.attemptId);
        if (
          currentAttempt?.status === "running" &&
          currentAttempt.currentRunId !== durable.runId
        ) {
          store.transitionCodingTaskAttempt({
            attemptId: currentAttempt.attemptId,
            expectedRevision: currentAttempt.revision,
            expectedStatus: "running",
            nextStatus: "running",
            updatedAt: this.#now(),
            patch: { currentRunId: durable.runId },
          });
        }
      }
      return durable;
    };
    const taskEvents = store.listCodingTaskEvents(task.taskId);
    const retryEvents = taskEvents.filter((event) =>
      event.eventType === "operator.retry" ||
      event.eventType === "operator.activation_resend"
    );
    const retryGeneration = retryEvents.length;
    // The latest operator retry decision is the authority. Scheduler retries may
    // reuse that decision, but a later ordinary retry must consume/replace it so
    // an approval can never leak into a future activation mismatch.
    const latestRetry = retryEvents.at(-1);
    const currentResumeTarget = task.resumeId || task.parentRuntimeRunId;
    const activationResendApproved =
      latestRetry?.eventType === "operator.activation_resend" &&
      String(latestRetry.detail["approvedSourceRunId"] ?? "") === currentResumeTarget;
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
      attemptId: attempt.attemptId,
      taskSpec: spec,
      taskSpecDigest: spec.specDigest,
      authorityDigest: permission.snapshotDigest,
      effectiveInputDigest,
      attemptInputs,
      ...(task.runtimeSessionId === ""
        ? {}
        : { existingSessionId: task.runtimeSessionId }),
      ...(task.parentRuntimeRunId === ""
        ? {}
        : { existingRunId: task.resumeId || task.parentRuntimeRunId }),
      ...(task.childRuntimeRunIds.length === 0
        ? {}
        : { existingChildRunIds: [...task.childRuntimeRunIds] }),
      ...(activationResendApproved && task.parentRuntimeRunId !== ""
        ? { allowActivationResend: true }
        : {}),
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
            detail: started.replacement === undefined
              ? {}
              : {
                  replacementSourceRunId: started.replacement.sourceRunId,
                  replacementRunId: started.runtimeRunId,
                  replacementRequestId: started.replacement.requestId,
                },
            patch: {
              runtimeSessionId: started.runtimeSessionId,
              parentRuntimeRunId: started.runtimeRunId,
              resumeId: started.runtimeRunId,
            },
          });
        }
        store.recordCodingTaskRun({
          taskId: task.taskId,
          runtimeRunId: started.runtimeRunId,
          runtimeSessionId: started.runtimeSessionId,
          role: "parent",
          status: "running",
          receipt: started.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: started.replacement.sourceRunId,
                replacementRequestId: started.replacement.requestId,
              },
          createdAt: task.startedAt ?? this.#now(),
          updatedAt: this.#now(),
        });
        recordDurableRun({
          runtimeRunId: started.runtimeRunId,
          runtimeSessionId: started.runtimeSessionId,
          role: "parent",
          status: "running",
          receipt: started.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: started.replacement.sourceRunId,
                replacementRequestId: started.replacement.requestId,
              },
          ...(started.replacement === undefined
            ? {}
            : { replacesRuntimeRunId: started.replacement.sourceRunId }),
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
    const publicPolicy = new PublicPathPolicy({
      roots: [{ path: workspace.rootPath, displayName: workspace.displayName }],
      knownSecrets: this.#knownSecrets(),
    });
    const publicSummary = publicPolicy.sanitize(
      (result.status === "cancelled"
        ? result.errorText || result.resultText
        : result.resultText || result.errorText),
    ).trim().slice(0, 6_000);
    if (result.correlationId !== runtimeCorrelationId) {
      throw new Error("Runtime returned a foreign coding task correlation");
    }
    const activationAttention =
      result.status === "waiting" &&
      result.errorText === ACTIVATION_RESEND_REQUIRED &&
      result.runtimeRunId === (task.resumeId || task.parentRuntimeRunId);
    if (!activationAttention) {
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
          ...(result.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: result.replacement.sourceRunId,
                replacementRequestId: result.replacement.requestId,
              }),
        },
        createdAt: task.startedAt ?? this.#now(),
        updatedAt: this.#now(),
      });
      recordDurableRun({
        runtimeRunId: result.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "parent",
        status: executionStatus(result.status),
        receipt: {
          runtimeTaskId: result.runtimeTaskId,
          resultDigest: digest(result.resultText),
          errorDigest: digest(result.errorText),
          ...(result.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: result.replacement.sourceRunId,
                replacementRequestId: result.replacement.requestId,
              }),
        },
        ...(result.replacement === undefined
          ? {}
          : { replacesRuntimeRunId: result.replacement.sourceRunId }),
        endedAt: this.#now(),
      });
    }
    const durableChildren = result.childRuns.map((child) => {
      const prior = store.getCodingTaskRun(task.taskId, child.runtimeRunId);
      const receipt = {
        ...(prior?.receipt ?? {}),
        ...child.receipt,
        ...(completedReceipt(prior?.receipt["integration"])
          ? { integration: prior?.receipt["integration"] }
          : {}),
        role: child.role,
        readOnly: child.readOnly,
        summary: child.summary,
      };
      store.recordCodingTaskRun({
        taskId: task.taskId,
        runtimeRunId: child.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "child",
        status: child.status,
        receipt,
        createdAt: prior?.createdAt ?? task.startedAt ?? this.#now(),
        updatedAt: this.#now(),
      });
      recordDurableRun({
        runtimeRunId: child.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "child",
        status: executionStatus(child.status),
        receipt,
        endedAt: this.#now(),
      });
      return { ...child, receipt };
    });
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
        detail: {
          status: result.status,
          childCount: result.childRuns.length,
          ...(activationAttention ? { attention: "activation_resend_required" } : {}),
        },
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
      children: durableChildren,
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
      const integratedPublicSummary = appendIntegrationArtifacts(
        publicSummary,
        integration.children,
        publicPolicy,
      );
      return {
        status: "failed",
        resultText: result.resultText,
        errorText: integration.errorText || "coding integration conflicted",
        publicSummary: integratedPublicSummary,
        integrationState: "conflict",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      };
    }
    const integratedPublicSummary = appendIntegrationArtifacts(
      publicSummary,
      integration.children,
      publicPolicy,
    );
    const closure = integrationClosure(integration.children, publicPolicy);
    return {
      status: "completed",
      resultText: result.resultText,
      errorText: "",
      publicSummary: integratedPublicSummary,
      evidence: closure.evidence,
      artifacts: closure.artifacts,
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

function integrationClosure(
  children: ReadonlyArray<{ receipt: Record<string, unknown> }>,
  policy: PublicPathPolicy,
): { evidence: CodingEvidence[]; artifacts: CodingArtifact[] } {
  const evidence: CodingEvidence[] = [];
  const artifacts: CodingArtifact[] = [];
  const seen = new Set<string>();
  for (const child of children) {
    const integration = recordValue(child.receipt["integration"]);
    const status = String(integration?.["status"] ?? "").toLowerCase();
    if (status !== "merged" && status !== "committed") continue;
    const commit = ["commit", "mergedHead", "merged_head"]
      .map((key) => String(integration?.[key] ?? "").trim())
      .find((value) => /^[0-9a-f]{7,64}$/iu.test(value));
    if (commit !== undefined && !seen.has(`commit:${commit}`)) {
      seen.add(`commit:${commit}`);
      const commitDigest = digest(commit);
      evidence.push({
        kind: "commit",
        label: "已验证的集成提交",
        locator: commit,
        digest: commitDigest,
      });
      artifacts.push({
        kind: "commit",
        label: "集成提交",
        reference: commit,
        digest: commitDigest,
      });
    }
    const branch = String(child.receipt["branch"] ?? "").trim();
    if (isSafeGitRef(branch) && !seen.has(`branch:${branch}`)) {
      seen.add(`branch:${branch}`);
      const publicBranch = policy.sanitize(branch);
      artifacts.push({
        kind: "other",
        label: "集成分支",
        reference: publicBranch,
        digest: digest(publicBranch),
      });
    }
  }
  return { evidence, artifacts };
}

function appendIntegrationArtifacts(
  summary: string,
  children: ReadonlyArray<{ receipt: Record<string, unknown> }>,
  policy: PublicPathPolicy,
): string {
  const lines = new Set<string>();
  for (const child of children) {
    const integration = recordValue(child.receipt["integration"]);
    const status = String(integration?.["status"] ?? "").toLowerCase();
    if (status !== "merged" && status !== "committed") continue;
    const commit = ["commit", "mergedHead", "merged_head"]
      .map((key) => String(integration?.[key] ?? "").trim())
      .find((value) => /^[0-9a-f]{7,64}$/iu.test(value));
    if (commit !== undefined) lines.add(`集成提交: ${commit}`);
    const branch = String(child.receipt["branch"] ?? "").trim();
    if (isSafeGitRef(branch)) lines.add(`集成分支: ${policy.sanitize(branch)}`);
  }
  if (lines.size === 0) return Array.from(summary).slice(0, 6_000).join("");
  const artifacts = [...lines].join("\n");
  const baseLimit = Math.max(0, 6_000 - Array.from(artifacts).length - 1);
  const base = Array.from(summary).slice(0, baseLimit).join("").trimEnd();
  return base === "" ? artifacts : `${base}\n${artifacts}`;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function completedReceipt(value: unknown): boolean {
  const receipt = recordValue(value);
  const status = String(receipt?.["status"] ?? "").toLowerCase();
  return status === "merged" || status === "committed";
}

function isSafeGitRef(value: string): boolean {
  return /^(?![./])(?!.*(?:\.\.|\/\/|@\{|\\|\s))[A-Za-z0-9][A-Za-z0-9._/-]{0,255}(?<![/.])$/u
    .test(value);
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
  if (task.executorKind === "aerie") {
    return [
      task.agentSnapshot.instructions,
      [
        "Execute this durable coding task in the Aerie-managed repository context and verify the result before completion.",
        task.authoritySnapshot.requiresWrite
          ? "Implement the requested change in the managed worktree, run relevant verification, and finish with a commit that can be integrated."
          : "Keep the repository unchanged and return concise source-grounded comments with the evidence needed to support each conclusion.",
        "Do not expose absolute filesystem paths, credentials, or other private executor details in the result.",
      ].join("\n"),
    ];
  }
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

function executionStatus(value: string): CodingExecutionStatus {
  if (value === "completed" || value === "partial") return "succeeded";
  if (value === "waiting") return "waiting_input";
  if (value === "cancelled") return "cancelled";
  if (value === "timed_out") return "timed_out";
  return "failed";
}
