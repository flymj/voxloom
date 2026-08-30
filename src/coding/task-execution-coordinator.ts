import type { ConversationInstallation, RuntimeOutputEvent } from "../domain.ts";
import type {
  CodingTaskScheduleRecord,
  Registry,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import {
  buildCodingAttemptCompletionDeliveries,
  ensureCodingTaskNotification,
  materializeCodingTaskCompletionEffects,
} from "./notification-service.ts";
import type { CodingTaskExecutor } from "./task-scheduler.ts";
import type { CodingTaskRecord, CodingTaskStatus } from "./task-model.ts";
import {
  retainCodingTaskContext,
  retainCodingTaskResultContext,
} from "./task-context.ts";
import { canonicalDigest, sha256Text } from "./canonical-digest.ts";
import {
  createCodingTaskResult,
  resultId,
  type CodingTaskAttempt,
} from "./task-attempt-model.ts";
import { reduceCodingExecutorObservation } from "./task-result-reducer.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { DEFAULT_WAITING_PROMPT_TTL_MS } from "./task-lineage.ts";
import { CodingTaskOutboxReconciler } from "./task-outbox-reconciler.ts";

export class CodingTaskExecutionCoordinator {
  constructor(
    private readonly options: {
      registry: Registry;
      workspaces: WorkspaceManager;
      executor: CodingTaskExecutor;
      retryMs?: number;
      now?: () => number;
    },
  ) {}

  async executeClaimed(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
    workerId: string;
    leaseMs: number;
    onPublicOutput?: (event: RuntimeOutputEvent) => Promise<void>;
  }): Promise<void> {
    const { registry, workspaces, executor } = this.options;
    const retryMs = this.options.retryMs ?? 250;
    const store = workspaces.open(input.installation);
    const owned = registry.getCodingTaskSchedule(input.task.taskId);
    if (
      owned === null ||
      owned.leaseOwner !== input.workerId ||
      (owned.status !== "running" && owned.status !== "cancel_requested")
    ) {
      return;
    }
    const wallStartedAt = Date.now();
    const now = this.options.now ??
      (() => owned.updatedAt + Math.max(0, Date.now() - wallStartedAt));
    const logicalTask = store.getLogicalCodingTask(input.task.taskId);
    let durableAttempt = logicalTask === null
      ? null
      : store.getCodingTaskAttempt(logicalTask.latestAttemptId);
    if (logicalTask === null || durableAttempt === null) {
      throw new Error("coding task has no durable attempt");
    }
    let ownedAttemptSchedule = registry.claimCodingAttemptFor(
      durableAttempt.attemptId,
      input.workerId,
      now(),
      input.leaseMs,
    );
    if (ownedAttemptSchedule === null) {
      const currentSchedule = registry.getCodingAttemptSchedule(
        durableAttempt.attemptId,
      );
      if (
        currentSchedule?.leaseOwner !== input.workerId ||
        currentSchedule.status !== "running"
      ) {
        return;
      }
      ownedAttemptSchedule = currentSchedule;
    }
    if (durableAttempt.status === "queued" || durableAttempt.status === "waiting_user") {
      durableAttempt = store.transitionCodingTaskAttempt({
        attemptId: durableAttempt.attemptId,
        expectedRevision: durableAttempt.revision,
        expectedStatus: durableAttempt.status,
        nextStatus: "running",
        updatedAt: now(),
        patch: { startedAt: durableAttempt.startedAt ?? now() },
      });
    } else if (durableAttempt.status !== "running") {
      return;
    }
    const durableAttemptId = durableAttempt.attemptId;
    let task = store.getCodingTask(input.task.taskId) ?? input.task;
    const recoveringForeground =
      input.onPublicOutput === undefined &&
      task.completionDelivery === "source_stream_pending";
    const recovering = task.status !== "queued" || recoveringForeground;
    task = store.transitionCodingTask({
      taskId: task.taskId,
      expectedRevision: task.revision,
      expectedStatus: task.status,
      nextStatus:
        task.status === "cancelling" || owned.status === "cancel_requested"
          ? "cancelling"
          : "running",
      updatedAt: now(),
      eventType: recovering ? "schedule.recovered" : "schedule.claimed",
      detail: { attempt: owned.attemptCount },
      patch: {
        attemptCount: owned.attemptCount,
        startedAt: task.startedAt ?? now(),
        ...(recoveringForeground
          ? { completionDelivery: "proactive_required" as const }
          : {}),
      },
    });
    let cancellationAttempt: Promise<boolean> | null = null;
    let ownershipLost = false;
    const observeCancellation = async (): Promise<boolean> => {
      const latestSchedule = registry.getCodingTaskSchedule(task.taskId);
      if (latestSchedule?.status !== "cancel_requested") return false;
      let current = store.getCodingTask(task.taskId);
      if (current === null || isTerminal(current.status)) return false;
      if (current.status === "running") {
        current = store.transitionCodingTask({
          taskId: current.taskId,
          expectedRevision: current.revision,
          expectedStatus: "running",
          nextStatus: "cancelling",
          updatedAt: now(),
          eventType: "cancellation.observed",
          detail: {},
        });
      }
      if (current.parentRuntimeRunId === "" || executor.cancel === undefined) {
        return false;
      }
      if (cancellationAttempt === null) {
        const attempt = (async () => {
          try {
            await executor.cancel!({
              schedule: latestSchedule,
              installation: input.installation,
              task: current,
            });
            return true;
          } catch {
            return false;
          }
        })();
        cancellationAttempt = attempt;
        void attempt.then((confirmed) => {
          if (!confirmed && cancellationAttempt === attempt) cancellationAttempt = null;
        });
      }
      return await cancellationAttempt;
    };
    const heartbeat = setInterval(() => {
      void observeCancellation();
      try {
        registry.heartbeatCodingTask(
          task.taskId,
          input.workerId,
          now(),
          input.leaseMs,
        );
        registry.heartbeatCodingAttempt(
          durableAttemptId,
          input.workerId,
          now(),
          input.leaseMs,
        );
      } catch {
        ownershipLost = true;
      }
    }, Math.max(25, Math.floor(input.leaseMs / 3)));
    heartbeat.unref?.();
    try {
      const outcome = await executor.execute({
        schedule: owned,
        installation: input.installation,
        task,
        ...(input.onPublicOutput === undefined
          ? {}
          : { onPublicOutput: async (event: RuntimeOutputEvent) => {
              if (!ownershipLost) await input.onPublicOutput!(event);
            } }),
      });
      if (ownershipLost || !stillOwns(registry, task.taskId, input.workerId)) {
        return;
      }
      if (!stillOwnsAttempt(registry, durableAttempt.attemptId, input.workerId)) {
        return;
      }
      const current = store.getCodingTask(task.taskId);
      if (current === null) throw new Error(`coding task ${task.taskId} disappeared`);
      const persistedStatus = outcome.status === "partial"
        ? (outcome.resultText.trim() === "" &&
            (outcome.publicSummary?.trim() ?? "") === ""
          ? "failed"
          : "completed")
        : outcome.status;
      const attention = persistedStatus === "waiting";
      if (!isTerminal(current.status)) {
        const publicProjection = {
          ...current.publicProjection,
          status: persistedStatus,
          summary: outcome.publicSummary?.trim() || current.publicProjection.summary,
          resumable: attention,
        };
        store.transitionCodingTask({
          taskId: current.taskId,
          expectedRevision: current.revision,
          expectedStatus: current.status,
          nextStatus: persistedStatus,
          updatedAt: outcome.completedAt,
          eventType: `execution.${persistedStatus}`,
          detail: outcome.status === "partial"
            ? { executorObservation: "partial" }
            : {},
          patch: {
            resultText: outcome.resultText,
            errorText: outcome.errorText,
            publicProjection,
            publicProjectionDigest: canonicalDigest(publicProjection),
            integrationState: outcome.integrationState,
            childRuntimeRunIds:
              outcome.childRuntimeRunIds ?? current.childRuntimeRunIds,
            resumeId: outcome.resumeId ?? current.resumeId,
            completedAt: attention ? null : outcome.completedAt,
          },
        });
      }
      durableAttempt = persistDurableAttemptOutcome({
        registry,
        store,
        attempt: durableAttempt,
        logicalTask,
        legacyTask: current,
        outcome,
      });
      new CodingTaskOutboxReconciler({ registry, workspaces })
        .reconcileInstallation(input.installation, outcome.completedAt);
      if (attention) {
        const paused = store.getCodingTask(task.taskId);
        if (paused === null || paused.status !== persistedStatus) {
          throw new Error(`coding task ${task.taskId} did not enter attention state`);
        }
        retainCodingTaskContext(store, paused, "attention", outcome.completedAt);
        if (paused.messageProtocolVersion === 1) {
          ensureCodingTaskNotification(registry, store, paused, outcome.completedAt);
        } else if (paused.completionDelivery === "proactive_required") {
          materializeCodingTaskCompletionEffects(
            registry,
            store,
            paused,
            outcome.completedAt,
          );
        }
        registry.completeCodingTaskSchedule(
          task.taskId,
          persistedStatus,
          outcome.completedAt,
        );
        return;
      }
      const terminal = store.getCodingTask(task.taskId);
      if (terminal === null || !isTerminal(terminal.status)) {
        throw new Error(`coding task ${task.taskId} did not become terminal`);
      }
      retainCodingTaskContext(store, terminal, "terminal", outcome.completedAt);
      if (terminal.messageProtocolVersion === 1) {
        ensureCodingTaskNotification(registry, store, terminal, outcome.completedAt);
      } else if (terminal.completionDelivery === "proactive_required") {
        materializeCodingTaskCompletionEffects(
          registry,
          store,
          terminal,
          outcome.completedAt,
        );
      }
      registry.completeCodingTaskSchedule(
        task.taskId,
        persistedStatus,
        outcome.completedAt,
      );
    } catch (error) {
      if (ownershipLost || !stillOwns(registry, task.taskId, input.workerId)) {
        return;
      }
      const retryAt = now() + retryMs;
      const current = store.getCodingTask(task.taskId);
      const latestSchedule = registry.getCodingTaskSchedule(task.taskId);
      const cancelling =
        current?.status === "cancelling" ||
        latestSchedule?.status === "cancel_requested";
      if (cancelling && await observeCancellation()) {
        if (ownershipLost || !stillOwns(registry, task.taskId, input.workerId)) {
          return;
        }
        const cancellationAt = now();
        const latest = store.getCodingTask(task.taskId);
        if (latest === null) throw new Error(`coding task ${task.taskId} disappeared`);
        const cancelledProjection = {
          ...latest.publicProjection,
          status: "cancelled" as const,
          resumable: false,
        };
        const cancelled = isTerminal(latest.status)
          ? latest
          : store.transitionCodingTask({
              taskId: latest.taskId,
              expectedRevision: latest.revision,
              expectedStatus: latest.status,
              nextStatus: "cancelled",
              updatedAt: cancellationAt,
              eventType: "cancellation.completed",
              detail: {},
              patch: {
                errorText: "cancelled by the originating user",
                publicProjection: cancelledProjection,
                publicProjectionDigest: canonicalDigest(cancelledProjection),
                completedAt: cancellationAt,
              },
            });
        retainCodingTaskContext(store, cancelled, "terminal", cancellationAt);
        if (cancelled.messageProtocolVersion === 1) {
          ensureCodingTaskNotification(registry, store, cancelled, cancellationAt);
        } else if (cancelled.completionDelivery === "proactive_required") {
          materializeCodingTaskCompletionEffects(
            registry,
            store,
            cancelled,
            cancellationAt,
          );
        }
        registry.completeCodingTaskSchedule(
          task.taskId,
          "cancelled",
          cancellationAt,
        );
        return;
      }
      if (current !== null && !isTerminal(current.status)) {
        try {
          store.transitionCodingTask({
            taskId: current.taskId,
            expectedRevision: current.revision,
            expectedStatus: current.status,
            nextStatus: cancelling ? "cancelling" : "queued",
            updatedAt: retryAt,
            eventType: cancelling ? "cancellation.retry" : "execution.retry",
            detail: {},
            patch: {
              errorText: error instanceof Error ? error.message : String(error),
            },
          });
        } catch {
          // A concurrent cancellation or recovery owns the newer revision.
        }
      }
      if (latestSchedule?.status === "cancel_requested") {
        registry.retryCodingTaskCancellation(task.taskId, retryAt);
      } else if (latestSchedule?.status === "running") {
        registry.retryCodingTaskSchedule(task.taskId, retryAt);
      }
      const latestAttemptSchedule = registry.getCodingAttemptSchedule(
        durableAttempt.attemptId,
      );
      if (
        latestAttemptSchedule?.status === "running" ||
        latestAttemptSchedule?.status === "cancel_requested"
      ) {
        registry.retryCodingAttemptSchedule(durableAttempt.attemptId, retryAt);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}

function persistDurableAttemptOutcome(input: {
  registry: Registry;
  store: ReturnType<WorkspaceManager["open"]>;
  attempt: CodingTaskAttempt;
  logicalTask: NonNullable<ReturnType<ReturnType<WorkspaceManager["open"]>["getLogicalCodingTask"]>>;
  legacyTask: CodingTaskRecord;
  outcome: Awaited<ReturnType<CodingTaskExecutor["execute"]>>;
}): CodingTaskAttempt {
  const workspace = input.registry.getCodingWorkspace(input.legacyTask.codingWorkspaceId);
  const policy = new PublicPathPolicy({
    roots: workspace === null
      ? []
      : [{ path: workspace.rootPath, displayName: workspace.displayName }],
  });
  const resultText = policy.sanitize(
    input.outcome.publicSummary?.trim() || input.outcome.resultText,
  ).trim().slice(0, 6_000);
  const errorText = policy.sanitize(input.outcome.errorText).trim().slice(0, 2_000);
  const reduction = reduceCodingExecutorObservation({
    executorStatus: input.outcome.status,
    resultText,
    errorText,
    missingEvidence: [],
    facts: [],
    evidence: input.outcome.evidence ?? [],
    artifacts: input.outcome.artifacts ?? [],
  });
  const current = input.store.getCodingTaskAttempt(input.attempt.attemptId);
  if (current === null) throw new Error("coding task attempt disappeared");
  const permission = input.store.getCodingPermissionSnapshot(
    current.permissionSnapshotId,
  );
  if (permission === null) throw new Error("coding task attempt authority disappeared");
  if (reduction.status === "completed") {
    const requestedWrite = permission.accessMode === "controlled_write";
    const closureArtifacts = [...reduction.result.artifacts];
    const closureGaps = [...reduction.result.gaps];
    if (!requestedWrite && !closureArtifacts.some((artifact) =>
      artifact.kind === "comment" || artifact.kind === "report"
    )) {
      closureArtifacts.push({
        kind: "comment",
        label: "代码审阅结论",
        reference: `result:${resultId(current.attemptId)}`,
        digest: sha256Text(resultText),
      });
    }
    if (requestedWrite && !closureArtifacts.some((artifact) =>
      artifact.kind === "patch" ||
      artifact.kind === "commit" ||
      artifact.kind === "pull_request"
    )) {
      closureGaps.push("未提供 Patch、Commit 或 PR 产物");
    }
    if (requestedWrite && reduction.result.evidence.length === 0) {
      closureGaps.push("未提供结构化验证证据");
    }
    const result = createCodingTaskResult({
      resultId: resultId(current.attemptId),
      attemptId: current.attemptId,
      draft: {
        ...reduction.result,
        quality: closureGaps.length === 0 ? "complete" : "with_gaps",
        artifacts: closureArtifacts,
        gaps: [...new Set(closureGaps)],
      },
      createdAt: input.outcome.completedAt,
    });
    const completed = input.store.publishCodingAttemptResult({
      attemptId: current.attemptId,
      expectedRevision: current.revision,
      result,
      deliveries: buildCodingAttemptCompletionDeliveries({
        task: input.logicalTask,
        attempt: current,
        permission,
        result,
        terminalStatus: "completed",
        now: input.outcome.completedAt,
        pathPolicy: policy,
      }),
      endedAt: input.outcome.completedAt,
    });
    retainCodingTaskResultContext({
      store: input.store,
      task: { ...input.logicalTask, status: "closed", closedAt: input.outcome.completedAt },
      attempt: completed,
      result,
      actorId: input.legacyTask.agentId,
      actorDisplayName: input.legacyTask.agentSnapshot.displayName,
      recordedAt: input.outcome.completedAt,
    });
    input.registry.completeCodingAttemptSchedule(
      current.attemptId,
      "completed",
      input.outcome.completedAt,
    );
    return completed;
  }
  if (reduction.status === "waiting_user") {
    const waiting = input.store.createCodingWaitingPrompt({
      attemptId: current.attemptId,
      expectedRevision: current.revision,
      prompt: reduction.prompt,
      createdAt: input.outcome.completedAt,
      expiresAt: input.outcome.completedAt + DEFAULT_WAITING_PROMPT_TTL_MS,
    });
    input.registry.completeCodingAttemptSchedule(
      current.attemptId,
      "waiting_user",
      input.outcome.completedAt,
    );
    return waiting.attempt;
  }
  const terminal = input.store.finishCodingTaskAttempt({
    attemptId: current.attemptId,
    expectedRevision: current.revision,
    expectedStatus: "running",
    nextStatus: reduction.status,
    endedAt: input.outcome.completedAt,
    deliveries: buildCodingAttemptCompletionDeliveries({
      task: input.logicalTask,
      attempt: current,
      permission,
      result: null,
      terminalStatus: reduction.status,
      fallbackSummary: errorText || resultText,
      now: input.outcome.completedAt,
      pathPolicy: policy,
    }),
  });
  input.registry.completeCodingAttemptSchedule(
    current.attemptId,
    reduction.status,
    input.outcome.completedAt,
  );
  return terminal;
}

function stillOwns(
  registry: Registry,
  taskId: string,
  workerId: string,
): boolean {
  const schedule = registry.getCodingTaskSchedule(taskId);
  return schedule !== null &&
    schedule.leaseOwner === workerId &&
    (schedule.status === "running" || schedule.status === "cancel_requested");
}

function stillOwnsAttempt(
  registry: Registry,
  attemptId: string,
  workerId: string,
): boolean {
  const schedule = registry.getCodingAttemptSchedule(attemptId);
  return schedule !== null &&
    schedule.leaseOwner === workerId &&
    (schedule.status === "running" || schedule.status === "cancel_requested");
}

function isTerminal(status: CodingTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
