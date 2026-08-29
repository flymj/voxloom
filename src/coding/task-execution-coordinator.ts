import { createHash } from "node:crypto";

import type { ConversationInstallation, RuntimeOutputEvent } from "../domain.ts";
import type {
  CodingTaskScheduleRecord,
  Registry,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import {
  ensureCodingTaskNotification,
  materializeCodingTaskCompletionEffects,
} from "./notification-service.ts";
import type { CodingTaskExecutor } from "./task-scheduler.ts";
import type { CodingTaskRecord, CodingTaskStatus } from "./task-model.ts";
import { retainCodingTaskContext } from "./task-context.ts";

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
      const current = store.getCodingTask(task.taskId);
      if (current === null) throw new Error(`coding task ${task.taskId} disappeared`);
      const attention = outcome.status === "waiting" || outcome.status === "partial";
      if (!isTerminal(current.status)) {
        const publicProjection = {
          ...current.publicProjection,
          status: outcome.status,
          summary: outcome.publicSummary?.trim() || current.publicProjection.summary,
          resumable: attention,
        };
        store.transitionCodingTask({
          taskId: current.taskId,
          expectedRevision: current.revision,
          expectedStatus: current.status,
          nextStatus: outcome.status,
          updatedAt: outcome.completedAt,
          eventType: `execution.${outcome.status}`,
          detail: {},
          patch: {
            resultText: outcome.resultText,
            errorText: outcome.errorText,
            publicProjection,
            publicProjectionDigest: projectionDigest(publicProjection),
            integrationState: outcome.integrationState,
            childRuntimeRunIds:
              outcome.childRuntimeRunIds ?? current.childRuntimeRunIds,
            resumeId: outcome.resumeId ?? current.resumeId,
            completedAt: attention ? null : outcome.completedAt,
          },
        });
      }
      if (attention) {
        const paused = store.getCodingTask(task.taskId);
        if (paused === null || paused.status !== outcome.status) {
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
          outcome.status,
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
        outcome.status,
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
                publicProjectionDigest: projectionDigest(cancelledProjection),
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
    } finally {
      clearInterval(heartbeat);
    }
  }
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

function projectionDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isTerminal(status: CodingTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
