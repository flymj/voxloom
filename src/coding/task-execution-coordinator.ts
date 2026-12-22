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
  codingTaskResultActor,
  retainCodingTaskContext,
  retainCodingTaskResultContext,
} from "./task-context.ts";
import { canonicalDigest, sha256Text } from "./canonical-digest.ts";
import {
  createCodingTaskResult,
  resultId,
  type CodingExecutionRun,
  type CodingTaskAttempt,
} from "./task-attempt-model.ts";
import { reduceCodingExecutorObservation } from "./task-result-reducer.ts";
import { repositorySettlementStatus } from "./repository-evidence.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { machinePathRoots } from "../config/paths.ts";
import { DEFAULT_WAITING_PROMPT_TTL_MS } from "./task-lineage.ts";
import { CodingTaskOutboxReconciler } from "./task-outbox-reconciler.ts";
import {
  mapAerieCodingResult,
  type CodingTerminalDecision,
} from "./aerie-result-mapper.ts";
import { CodingCommandService } from "./coding-command-service.ts";
import { clipResultText } from "../presentation/task-outcome-text.ts";

const MAX_EXECUTION_ATTEMPTS = 5;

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
    if (store.hasIncompleteScopedCodingAdmission(input.task.taskId)) {
      registry.completeCodingTaskSchedule(input.task.taskId, "failed", owned.updatedAt);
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
    const eventSourced = store.domainEvents().readAggregate(
      "coding_task",
      input.task.taskId,
    ).some((event) => event.eventType === "CodingTaskAdmitted");
    let task = store.getCodingTask(input.task.taskId) ?? input.task;
    const observedRun = durableAttempt.currentRunId === null
      ? null
      : store.getCodingExecutionRun(durableAttempt.currentRunId);
    if (
      owned.attemptCount >= MAX_EXECUTION_ATTEMPTS &&
      observedRun !== null &&
      (observedRun.status === "failed" || observedRun.status === "cancelled")
    ) {
      // Recovery can itself hang before returning an error. Enforce the retry
      // ceiling from the durable task lease before invoking the executor again;
      // the immutable failed/cancelled Run is sufficient to close safely.
      settleTerminalExecution({
        registry,
        workspaces,
        store,
        installation: input.installation,
        task,
        logicalTask,
        attempt: durableAttempt,
        status: observedRun.status,
        detail: observedRun.status === "cancelled"
          ? "编程执行已取消。"
          : "编程执行已经结束，但结果归约未完成；恢复次数已达上限，任务已按失败关闭。",
        completedAt: now(),
      });
      return;
    }
    if (
      owned.status === "cancel_requested" &&
      task.parentRuntimeRunId === ""
    ) {
      settleTerminalExecution({
        registry,
        workspaces,
        store,
        installation: input.installation,
        task,
        logicalTask,
        attempt: durableAttempt,
        status: "cancelled",
        detail: "cancelled by the originating user",
        completedAt: owned.updatedAt,
      });
      return;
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
      const currentRun = durableAttempt.currentRunId === null
        ? null
        : store.getCodingExecutionRun(durableAttempt.currentRunId);
      if (
        currentSchedule !== null &&
        (currentSchedule.status === "completed" ||
          currentSchedule.status === "failed" ||
          currentSchedule.status === "cancelled") &&
        currentRun !== null &&
        currentRun.status !== "running"
      ) {
        // The event stream is authoritative. A crash or historical repair can
        // leave the registry schedule terminal after the Run observation but
        // before attempt reduction. Re-executing that immutable Run is unsafe;
        // close the stranded attempt from its durable terminal receipt.
        settleTerminalExecution({
          registry,
          workspaces,
          store,
          installation: input.installation,
          task,
          logicalTask,
          attempt: durableAttempt,
          status: currentRun.status === "cancelled" ? "cancelled" : "failed",
          detail: currentRun.status === "cancelled"
            ? "编程执行已取消。"
            : "编程执行已经结束，但结果归约未完成；为避免重复执行，任务已按失败关闭。",
          completedAt: now(),
        });
        return;
      }
      if (
        currentSchedule?.leaseOwner !== input.workerId ||
        (currentSchedule.status !== "running" &&
          currentSchedule.status !== "cancel_requested")
      ) {
        return;
      }
      ownedAttemptSchedule = currentSchedule;
    }
    if (
      !eventSourced &&
      (durableAttempt.status === "queued" || durableAttempt.status === "waiting_user")
    ) {
      durableAttempt = store.transitionCodingTaskAttempt({
        attemptId: durableAttempt.attemptId,
        expectedRevision: durableAttempt.revision,
        expectedStatus: durableAttempt.status,
        nextStatus: "running",
        updatedAt: now(),
        patch: { startedAt: durableAttempt.startedAt ?? now() },
      });
    } else if (
      durableAttempt.status !== "running" &&
      !(eventSourced && durableAttempt.status === "queued")
    ) {
      return;
    }
    const durableAttemptId = durableAttempt.attemptId;
    const recoveringForeground =
      input.onPublicOutput === undefined &&
      task.completionDelivery === "source_stream_pending";
    const recovering = task.status !== "queued" || recoveringForeground;
    if (!(eventSourced && isTerminal(task.status))) {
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
    }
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
      if (
        eventSourced &&
        store.domainEvents().readAggregate("coding_attempt", durableAttempt.attemptId)
          .at(-1)?.eventType !== "CodingRunTerminalObserved"
      ) {
        const permission = store.getCodingPermissionSnapshot(
          durableAttempt.permissionSnapshotId,
        );
        const spec = store.getCodingTaskSpec(durableAttempt.taskSpecId);
        if (permission === null || spec === null) {
          throw new Error("coding executor terminal observation lost frozen authority");
        }
        const runtimeRunId = current.parentRuntimeRunId ||
          `executor:${durableAttempt.attemptId}:${durableAttempt.revision}`;
        const run: CodingExecutionRun = {
          runId: `${durableAttempt.attemptId}:execution:1:parent:${sha256Text(runtimeRunId)}`,
          attemptId: durableAttempt.attemptId,
          generation: 1,
          replacesRunId: null,
          runtimeSessionId: current.runtimeSessionId || `executor:${durableAttempt.attemptId}`,
          runtimeRunId,
          role: "parent",
          status: "running",
          authorityDigest: permission.snapshotDigest,
          effectiveInputDigest: spec.specDigest,
          receipt: { synthesizedBy: "execution_coordinator" },
          createdAt: current.startedAt ?? owned.updatedAt,
          updatedAt: outcome.completedAt,
          endedAt: null,
        };
        const commands = new CodingCommandService(store);
        commands.startRun({
          commandId: `coding-run-start:${run.runId}`,
          correlationId: current.taskId,
          actor: { kind: "executor", id: durableAttempt.executorIdentity || durableAttempt.executorKind },
          run,
        });
        const terminalDigest = outcome.terminalDigest ?? canonicalDigest({
          status: outcome.status,
          resultText: outcome.resultText,
          errorText: outcome.errorText,
        });
        commands.observeTerminal({
          commandId: `executor-terminal:${durableAttempt.attemptId}:${run.runId}:${terminalDigest}`,
          correlationId: current.taskId,
          actor: { kind: "executor", id: durableAttempt.executorIdentity || durableAttempt.executorKind },
          attemptId: durableAttempt.attemptId,
          runId: run.runId,
          status: outcome.status === "waiting"
            ? "waiting_input"
            : outcome.status === "failed"
            ? "failed"
            : outcome.status === "cancelled"
            ? "cancelled"
            : "succeeded",
          terminalDigest,
          observedAt: outcome.completedAt,
        });
        durableAttempt = store.getCodingTaskAttempt(durableAttempt.attemptId)!;
      }
      const terminalDecision = eventSourced
        ? terminalDecisionFromOutcome(outcome)
        : null;
      const repositoryIncomplete = outcome.repositoryResults?.some((item) =>
        repositorySettlementStatus(item) !== "completed"
      ) ?? false;
      const persistedStatus = terminalDecision === null
        ? outcome.status === "partial"
          ? repositoryIncomplete ||
              (outcome.resultText.trim() === "" &&
                (outcome.publicSummary?.trim() ?? "") === "")
            ? "failed"
            : "completed"
          : outcome.status
        : terminalDecision.lifecycle === "waiting_user"
        ? "waiting"
        : terminalDecision.lifecycle;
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
      durableAttempt = terminalDecision === null
        ? persistDurableAttemptOutcome({
            registry,
            store,
            attempt: durableAttempt,
            logicalTask,
            legacyTask: current,
            outcome,
          })
        : persistEventSourcedAttemptOutcome({
            registry,
            store,
            attempt: durableAttempt,
            legacyTask: current,
            outcome,
            decision: terminalDecision,
          });
      new CodingTaskOutboxReconciler({ registry, workspaces })
        .reconcileInstallation(input.installation, outcome.completedAt);
      if (attention) {
        const paused = store.getCodingTask(task.taskId);
        if (paused === null || paused.status !== persistedStatus) {
          throw new Error(`coding task ${task.taskId} did not enter attention state`);
        }
        retainCodingTaskContext(store, paused, "attention", outcome.completedAt);
        if (eventSourced) {
          // Protocol v3 delivery is projected exclusively from domain events.
        } else if (paused.messageProtocolVersion === 1) {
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
      if (eventSourced) {
        // Protocol v3 delivery is projected exclusively from domain events.
      } else if (terminal.messageProtocolVersion === 1) {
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
      const current = store.getCodingTask(task.taskId);
      const latestSchedule = registry.getCodingTaskSchedule(task.taskId);
      const cancelling =
        current?.status === "cancelling" ||
        latestSchedule?.status === "cancel_requested";
      const cancellationConfirmed = cancelling &&
        (current?.parentRuntimeRunId === "" || await observeCancellation());
      if (cancellationConfirmed) {
        if (ownershipLost || !stillOwns(registry, task.taskId, input.workerId)) {
          return;
        }
        settleTerminalExecution({
          registry,
          workspaces,
          store,
          installation: input.installation,
          task: current ?? task,
          logicalTask,
          attempt: durableAttempt,
          status: "cancelled",
          detail: "cancelled by the originating user",
          completedAt: now(),
        });
        return;
      }
      const retryable = isRetryableExecutionError(error);
      if (
        (!cancelling && !retryable) ||
        owned.attemptCount >= MAX_EXECUTION_ATTEMPTS
      ) {
        settleTerminalExecution({
          registry,
          workspaces,
          store,
          installation: input.installation,
          task: current ?? task,
          logicalTask,
          attempt: durableAttempt,
          status: "failed",
          detail: error instanceof Error ? error.message : String(error),
          completedAt: now(),
        });
        return;
      }
      const retryAt = now() + executionRetryDelay(retryMs, owned.attemptCount);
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

export function settleTerminalExecution(input: {
  registry: Registry;
  workspaces: WorkspaceManager;
  store: ReturnType<WorkspaceManager["open"]>;
  installation: ConversationInstallation;
  task: CodingTaskRecord;
  logicalTask: NonNullable<ReturnType<ReturnType<WorkspaceManager["open"]>["getLogicalCodingTask"]>>;
  attempt: CodingTaskAttempt;
  status: "failed" | "cancelled";
  detail: string;
  completedAt: number;
}): void {
  const latest = input.store.getCodingTask(input.task.taskId);
  if (latest === null) throw new Error(`coding task ${input.task.taskId} disappeared`);
  const workspace = input.registry.getCodingWorkspace(latest.codingWorkspaceId);
  const permission = input.store.getCodingPermissionSnapshot(
    input.attempt.permissionSnapshotId,
  );
  const policy = new PublicPathPolicy({
    roots: codingPublicRoots(input.registry, permission, workspace),
    systemRoots: machinePathRoots(input.registry),
    discloseCodePaths: latest.agentSnapshot.discloseCodePaths,
    allowedPathLiterals: [],
  });
  const safeDetail = policy.sanitize(input.detail).trim().slice(0, 2_000);
  const summary = input.status === "cancelled"
    ? "任务已取消。"
    : safeDetail || "编程任务执行失败。";
  const eventSourced = input.store.domainEvents().readAggregate(
    "coding_task",
    input.task.taskId,
  ).some((event) => event.eventType === "CodingTaskAdmitted");
  if (eventSourced) {
    const commands = new CodingCommandService(input.store);
    const currentAttempt = input.store.getCodingTaskAttempt(input.attempt.attemptId);
    const currentRun = currentAttempt?.currentRunId === null || currentAttempt === null
      ? null
      : input.store.getCodingExecutionRun(currentAttempt.currentRunId);
    const terminalDigest = canonicalDigest({
      status: input.status,
      detailDigest: sha256Text(safeDetail),
    });
    if (currentRun?.status === "running") {
      commands.observeTerminal({
        commandId: `coding-terminal-fallback:${currentRun.runId}:${terminalDigest}`,
        correlationId: input.task.taskId,
        actor: {
          kind: "executor",
          id: input.attempt.executorIdentity || input.attempt.executorKind,
        },
        attemptId: input.attempt.attemptId,
        runId: currentRun.runId,
        status: input.status === "cancelled" ? "cancelled" : "failed",
        terminalDigest,
        observedAt: input.completedAt,
      });
    }
    commands.settleAttempt({
      commandId: `coding-settle:${input.attempt.attemptId}:${terminalDigest}`,
      correlationId: input.task.taskId,
      actor: { kind: "agent", id: input.task.agentId },
      attemptId: input.attempt.attemptId,
      decision: input.status === "cancelled"
        ? { lifecycle: "cancelled", reason: safeDetail || "coding task was cancelled" }
        : {
            lifecycle: "failed",
            code: "coding_executor_failed",
            message: safeDetail || "coding executor failed",
            retryable: false,
          },
      endedAt: input.completedAt,
      waitingExpiresAt: input.completedAt + DEFAULT_WAITING_PROMPT_TTL_MS,
    });
    const attemptSchedule = input.registry.getCodingAttemptSchedule(input.attempt.attemptId);
    if (
      attemptSchedule?.status === "running" ||
      attemptSchedule?.status === "cancel_requested"
    ) {
      input.registry.completeCodingAttemptSchedule(
        input.attempt.attemptId,
        input.status,
        input.completedAt,
      );
    }
  }
  const projection = {
    ...latest.publicProjection,
    status: input.status,
    summary,
    resumable: false,
  };
  const terminal = isTerminal(latest.status)
    ? latest
    : input.store.transitionCodingTask({
        taskId: latest.taskId,
        expectedRevision: latest.revision,
        expectedStatus: latest.status,
        nextStatus: input.status,
        updatedAt: input.completedAt,
        eventType: input.status === "cancelled"
          ? "cancellation.completed"
          : "execution.failed",
        detail: {},
        patch: {
          resultText: "",
          errorText: safeDetail,
          publicProjection: projection,
          publicProjectionDigest: canonicalDigest(projection),
          completedAt: input.completedAt,
        },
      });

  const currentAttempt = input.store.getCodingTaskAttempt(input.attempt.attemptId);
  if (currentAttempt !== null && !isTerminalAttempt(currentAttempt.status)) {
    if (currentAttempt.status === "running") {
      persistDurableAttemptOutcome({
        registry: input.registry,
        store: input.store,
        attempt: currentAttempt,
        logicalTask: input.logicalTask,
        legacyTask: terminal,
        outcome: {
          status: input.status,
          resultText: "",
          errorText: safeDetail,
          publicSummary: summary,
          integrationState: terminal.integrationState,
          completedAt: input.completedAt,
        },
      });
    } else if (
      input.status === "cancelled" &&
      (currentAttempt.status === "queued" ||
        currentAttempt.status === "waiting_user")
    ) {
      input.store.cancelCodingTaskAttempt({
        attemptId: currentAttempt.attemptId,
        expectedRevision: currentAttempt.revision,
        expectedStatus: currentAttempt.status,
        endedAt: input.completedAt,
      });
      const schedule = input.registry.getCodingAttemptSchedule(currentAttempt.attemptId);
      if (schedule?.status === "running" || schedule?.status === "cancel_requested") {
        input.registry.completeCodingAttemptSchedule(
          currentAttempt.attemptId,
          "cancelled",
          input.completedAt,
        );
      }
    }
  }

  new CodingTaskOutboxReconciler({
    registry: input.registry,
    workspaces: input.workspaces,
  }).reconcileInstallation(input.installation, input.completedAt);
  retainCodingTaskContext(input.store, terminal, "terminal", input.completedAt);
  if (eventSourced) {
    // Protocol v3 delivery is projected exclusively from domain events.
  } else if (terminal.messageProtocolVersion === 1) {
    ensureCodingTaskNotification(
      input.registry,
      input.store,
      terminal,
      input.completedAt,
    );
  } else if (terminal.completionDelivery === "proactive_required") {
    materializeCodingTaskCompletionEffects(
      input.registry,
      input.store,
      terminal,
      input.completedAt,
    );
  }
  input.registry.completeCodingTaskSchedule(
    terminal.taskId,
    input.status,
    input.completedAt,
  );
}

function isRetryableExecutionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as { code?: unknown; retryable?: unknown };
  return value.code === "aerie_retryable" || value.retryable === true;
}

function executionRetryDelay(baseMs: number, attemptCount: number): number {
  return Math.min(30_000, baseMs * 2 ** Math.max(0, attemptCount - 1));
}

function terminalDecisionFromOutcome(
  outcome: Awaited<ReturnType<CodingTaskExecutor["execute"]>>,
): CodingTerminalDecision {
  if (outcome.codingResult !== undefined) {
    const decision = mapAerieCodingResult(outcome.codingResult);
    if (decision.lifecycle !== "completed") return decision;
    if (outcome.repositoryResults?.some((item) =>
      repositorySettlementStatus(item) !== "completed"
    )) {
      return {
        lifecycle: "failed",
        code: "coding_repository_incomplete",
        message: outcome.errorText.trim() ||
          "one or more repository outcomes are incomplete",
        retryable: false,
      };
    }
    return outcome.repositoryResults === undefined
      ? decision
      : {
          ...decision,
          result: {
            ...decision.result,
            repositoryResults: outcome.repositoryResults.map((item) => ({
              ...item,
              // The settled projection records the settlement meaning; the
              // Runtime's own per-repository verdict stays preserved in the
              // receipt and the raw executor outcome.
              status: repositorySettlementStatus(item),
              receipt: { ...item.receipt },
            })),
          },
        };
  }
  const reduction = reduceCodingExecutorObservation({
    executorStatus: outcome.status,
    resultText: outcome.publicSummary?.trim() || outcome.resultText,
    errorText: outcome.errorText,
    missingEvidence: [],
    facts: [],
    evidence: outcome.evidence ?? [],
    artifacts: outcome.artifacts ?? [],
    ...(outcome.repositoryResults === undefined
      ? {}
      : { repositoryResults: outcome.repositoryResults }),
  });
  if (reduction.status === "completed") {
    return { lifecycle: "completed", result: reduction.result };
  }
  if (reduction.status === "waiting_user") {
    return { lifecycle: "waiting_user", question: reduction.prompt };
  }
  if (reduction.status === "cancelled") {
    return { lifecycle: "cancelled", reason: reduction.failure };
  }
  return {
    lifecycle: "failed",
    code: "coding_executor_failed",
    message: reduction.failure,
    retryable: false,
  };
}

function persistEventSourcedAttemptOutcome(input: {
  registry: Registry;
  store: ReturnType<WorkspaceManager["open"]>;
  attempt: CodingTaskAttempt;
  legacyTask: CodingTaskRecord;
  outcome: Awaited<ReturnType<CodingTaskExecutor["execute"]>>;
  decision: CodingTerminalDecision;
}): CodingTaskAttempt {
  const current = input.store.getCodingTaskAttempt(input.attempt.attemptId);
  if (current === null) throw new Error("coding task attempt disappeared");
  const permission = input.store.getCodingPermissionSnapshot(
    current.permissionSnapshotId,
  );
  if (permission === null) throw new Error("coding task attempt authority disappeared");
  let decision = input.decision;
  if (decision.lifecycle === "completed") {
    const artifacts = [...decision.result.artifacts];
    const gaps = [...decision.result.gaps];
    if (
      permission.accessMode === "read_only" &&
      !artifacts.some((artifact) => artifact.kind === "comment" || artifact.kind === "report")
    ) {
      artifacts.push({
        kind: "comment",
        label: "代码审阅结论",
        reference: `result:${resultId(current.attemptId)}`,
        digest: sha256Text(decision.result.summary),
      });
    }
    if (
      permission.accessMode === "controlled_write" &&
      !artifacts.some((artifact) =>
        artifact.kind === "patch" || artifact.kind === "commit" || artifact.kind === "pull_request"
      )
    ) {
      gaps.push("未提供 Patch、Commit 或 PR 产物");
    }
    if (permission.accessMode === "controlled_write" && decision.result.evidence.length === 0) {
      gaps.push("未提供结构化验证证据");
    }
    decision = {
      lifecycle: "completed",
      result: {
        ...decision.result,
        quality: gaps.length === 0 ? "complete" : "with_gaps",
        artifacts,
        gaps: [...new Set(gaps)],
      },
    };
  }
  const terminalDigest = input.outcome.terminalDigest ?? canonicalDigest({
    status: input.outcome.status,
    resultTextDigest: sha256Text(input.outcome.resultText),
    errorTextDigest: sha256Text(input.outcome.errorText),
  });
  new CodingCommandService(input.store).settleAttempt({
    commandId: `coding-settle:${current.attemptId}:${terminalDigest}`,
    correlationId: input.legacyTask.taskId,
    actor: { kind: "agent", id: input.legacyTask.agentId },
    attemptId: current.attemptId,
    decision,
    endedAt: input.outcome.completedAt,
    waitingExpiresAt: input.outcome.completedAt + DEFAULT_WAITING_PROMPT_TTL_MS,
  });
  const settled = input.store.getCodingTaskAttempt(current.attemptId);
  if (settled === null) throw new Error("settled coding attempt disappeared");
  input.registry.completeCodingAttemptSchedule(
    current.attemptId,
    decision.lifecycle,
    input.outcome.completedAt,
  );
  return settled;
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
  const current = input.store.getCodingTaskAttempt(input.attempt.attemptId);
  if (current === null) throw new Error("coding task attempt disappeared");
  const permission = input.store.getCodingPermissionSnapshot(
    current.permissionSnapshotId,
  );
  if (permission === null) throw new Error("coding task attempt authority disappeared");
  const policy = new PublicPathPolicy({
    roots: codingPublicRoots(input.registry, permission, workspace),
    systemRoots: machinePathRoots(input.registry),
    discloseCodePaths: input.legacyTask.agentSnapshot.discloseCodePaths,
    allowedPathLiterals: [],
  });
  const resultText = clipResultText(policy.sanitize(
    input.outcome.publicSummary?.trim() || input.outcome.resultText,
  ).trim(), 6_000);
  const errorText = policy.sanitize(input.outcome.errorText).trim().slice(0, 2_000);
  const reduction = reduceCodingExecutorObservation({
    executorStatus: input.outcome.status,
    resultText,
    errorText,
    missingEvidence: [],
    facts: [],
    evidence: input.outcome.evidence ?? [],
    artifacts: input.outcome.artifacts ?? [],
    ...(input.outcome.repositoryResults === undefined
      ? {}
      : { repositoryResults: input.outcome.repositoryResults }),
  });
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
        delegate: input.legacyTask.delegate,
      }),
      endedAt: input.outcome.completedAt,
    });
    retainCodingTaskResultContext({
      store: input.store,
      task: { ...input.logicalTask, status: "closed", closedAt: input.outcome.completedAt },
      attempt: completed,
      result,
      ...codingTaskResultActor(input.legacyTask),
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
      delegate: input.legacyTask.delegate,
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

function codingPublicRoots(
  registry: Registry,
  permission: ReturnType<ReturnType<WorkspaceManager["open"]>["getCodingPermissionSnapshot"]>,
  fallback: ReturnType<Registry["getCodingWorkspace"]>,
): Array<{ path: string; displayName: string }> {
  if (permission?.repositoryScope !== undefined) {
    return permission.repositoryScope.repositories.flatMap((repository) => {
      const workspace = registry.getCodingWorkspace(repository.codingWorkspaceId);
      return workspace === null
        ? []
        : [{
            path: workspace.rootPath,
            displayName: repository.displayName ?? workspace.displayName,
          }];
    });
  }
  return fallback === null
    ? []
    : [{ path: fallback.rootPath, displayName: fallback.displayName }];
}

function isTerminal(status: CodingTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isTerminalAttempt(status: CodingTaskAttempt["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
