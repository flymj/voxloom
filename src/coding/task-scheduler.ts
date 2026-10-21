import { persistedCodingStore } from "./historical-workspace.ts";
import type {
  ConversationInstallation,
  RuntimeOutputEvent,
} from "../domain.ts";
import type {
  CodingTaskScheduleRecord,
  Registry,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import {
  ensureCodingTaskNotification,
  materializeCodingTaskCompletionEffects,
} from "./notification-service.ts";
import { CodingTaskExecutionCoordinator, settleTerminalExecution } from "./task-execution-coordinator.ts";
import type { CodingTaskRecord } from "./task-model.ts";
import type {
  CodingArtifact,
  CodingEvidence,
} from "./task-attempt-model.ts";
import type { AerieCodingResultV1 } from "../aerie/coding-result-contract.ts";
import type { CodingRuntimeRepositoryResult } from "../runtime/coding-task-runtime.ts";

const DEFAULT_POLL_MS = 250;

export interface CodingTaskExecutionOutcome {
  // `partial` is accepted only at the executor boundary. The coordinator
  // reduces it before persisting compatibility or attempt lifecycle state.
  status: "completed" | "waiting" | "partial" | "failed" | "cancelled";
  resultText: string;
  errorText: string;
  publicSummary?: string;
  evidence?: CodingEvidence[];
  artifacts?: CodingArtifact[];
  integrationState: CodingTaskRecord["integrationState"];
  completedAt: number;
  resumeId?: string;
  childRuntimeRunIds?: string[];
  codingResult?: AerieCodingResultV1;
  terminalDigest?: string;
  repositoryResults?: readonly CodingRuntimeRepositoryResult[];
}

export interface CodingTaskExecutor {
  execute(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
    onPublicOutput?: (event: RuntimeOutputEvent) => Promise<void>;
  }): Promise<CodingTaskExecutionOutcome>;
  cancel?(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
  }): Promise<void>;
}

export interface CodingTaskSchedulerOptions {
  registry: Registry;
  workspaces: WorkspaceManager;
  executor: CodingTaskExecutor;
  workerId: string;
  leaseMs: number;
  pollMs?: number;
  now?: () => number;
}

export class CodingTaskScheduler {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #coordinator: CodingTaskExecutionCoordinator;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #pollMs: number;
  readonly #now: () => number;
  readonly #active = new Map<
    string,
    { installationId: string; work: Promise<void> }
  >();
  #timer: ReturnType<typeof setInterval> | null = null;
  #stopping = false;

  constructor(options: CodingTaskSchedulerOptions) {
    if (options.workerId.trim() === "") throw new Error("workerId is required");
    if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) {
      throw new Error("leaseMs must be a positive integer");
    }
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
      throw new Error("pollMs must be a positive integer");
    }
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#workerId = options.workerId;
    this.#leaseMs = options.leaseMs;
    this.#pollMs = pollMs;
    this.#now = options.now ?? Date.now;
    this.#coordinator = new CodingTaskExecutionCoordinator({
      registry: options.registry,
      workspaces: options.workspaces,
      executor: options.executor,
      retryMs: pollMs,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }

  get activeCount(): number {
    return this.#active.size;
  }

  start(): void {
    if (this.#timer !== null) return;
    if (this.#stopping) throw new Error("coding task scheduler is stopping");
    this.#timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  async tick(now = this.#now()): Promise<void> {
    if (this.#stopping) return;
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("coding task scheduler time is invalid");
    }
    const schedule = this.#registry.claimCodingTask(
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (schedule === null) return;
    const installation = this.#registry.getInstallation(schedule.installationId);
    if (installation === null) {
      this.#registry.retryCodingTaskSchedule(schedule.taskId, now + this.#pollMs);
      return;
    }
    const store = persistedCodingStore(this.#registry, this.#workspaces, installation.installationId, candidate => candidate.getCodingTask(schedule.taskId) !== null);
    let task = store?.getCodingTask(schedule.taskId) ?? null;
    if (task === null || store === null) {
      this.#registry.retryCodingTaskSchedule(schedule.taskId, now + this.#pollMs);
      return;
    }
    const logicalTask = store.getLogicalCodingTask(task.taskId);
    const latestAttempt = logicalTask === null
      ? null
      : store.getCodingTaskAttempt(logicalTask.latestAttemptId);
    if (store.identity().workspaceId !== installation.workspaceId) {
      if (logicalTask !== null && latestAttempt !== null && !["completed", "failed", "cancelled"].includes(task.status)) {
        settleTerminalExecution({ registry: this.#registry, workspaces: this.#workspaces, store,
          installation: { ...installation, workspaceId: store.identity().workspaceId }, task, logicalTask, attempt: latestAttempt,
          status: "cancelled", detail: "binding_changed", completedAt: now });
      } else {
        if (!["completed", "failed", "cancelled"].includes(task.status)) store.transitionCodingTask({ taskId: task.taskId,
          expectedRevision: task.revision, expectedStatus: task.status, nextStatus: "cancelled", updatedAt: now,
          eventType: "binding.changed", detail: { reason: "binding_changed" }, patch: { errorText: "binding_changed", completedAt: now } });
        this.#registry.completeCodingTaskSchedule(task.taskId,
          task.status === "completed" || task.status === "failed" || task.status === "cancelled" ? task.status : "cancelled", now);
      }
      if (latestAttempt !== null) {
        const pending = this.#registry.getCodingAttemptSchedule(latestAttempt.attemptId);
        if (pending !== null && !["completed", "failed", "cancelled"].includes(pending.status)) this.#registry.requestCodingAttemptCancellation(latestAttempt.attemptId, now);
      }
      return;
    }
    const eventSourcedAttemptPending = latestAttempt !== null &&
      !["completed", "failed", "cancelled"].includes(latestAttempt.status) &&
      store.domainEvents().readAggregate("coding_task", task.taskId)
        .some((event) => event.eventType === "CodingTaskAdmitted");
    if (
      !eventSourcedAttemptPending &&
      (task.status === "completed" ||
        task.status === "failed" ||
        task.status === "cancelled")
    ) {
      if (
        task.messageProtocolVersion === 2 &&
        task.completionDelivery === "source_stream_pending"
      ) {
        task = store.transitionCodingTask({
          taskId: task.taskId,
          expectedRevision: task.revision,
          expectedStatus: task.status,
          nextStatus: task.status,
          updatedAt: now,
          eventType: "foreground.delivery_recovered",
          detail: {},
          patch: { completionDelivery: "proactive_required" },
        });
      }
      if (task.messageProtocolVersion === 1) {
        ensureCodingTaskNotification(this.#registry, store, task, now);
      } else if (task.completionDelivery === "proactive_required") {
        materializeCodingTaskCompletionEffects(this.#registry, store, task, now);
      }
      this.#registry.completeCodingTaskSchedule(
        task.taskId,
        task.status === "completed"
          ? "completed"
          : task.status === "cancelled"
          ? "cancelled"
          : "failed",
        now,
      );
      return;
    }
    const concurrentLimit = task.authoritySnapshot.limits.maxConcurrentTasks;
    if (
      concurrentLimit !== null &&
      this.#registry.countLiveCodingTaskLeases(
          installation.installationId,
          now,
        ) > concurrentLimit
    ) {
      this.#registry.retryCodingTaskSchedule(schedule.taskId, now + this.#pollMs);
      return;
    }
    const work = this.#coordinator.executeClaimed({
      schedule,
      installation,
      task,
      workerId: this.#workerId,
      leaseMs: this.#leaseMs,
    });
    const settled = work.catch(() => {});
    this.#active.set(schedule.taskId, {
      installationId: installation.installationId,
      work: settled,
    });
    void settled.then(() => {
      const active = this.#active.get(schedule.taskId);
      if (active?.work === settled) this.#active.delete(schedule.taskId);
    });
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopping = true;
    await Promise.all([...this.#active.values()].map((item) => item.work));
  }
}
