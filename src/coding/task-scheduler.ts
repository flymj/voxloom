import type { ConversationInstallation } from "../domain.ts";
import type {
  CodingTaskRecord,
  CodingTaskStatus,
} from "./task-model.ts";
import type {
  CodingTaskScheduleRecord,
  Registry,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { ensureCodingTaskNotification } from "./notification-service.ts";

const DEFAULT_POLL_MS = 250;

export interface CodingTaskExecutionOutcome {
  status: "completed" | "failed" | "cancelled";
  resultText: string;
  errorText: string;
  integrationState: CodingTaskRecord["integrationState"];
  completedAt: number;
  childRuntimeRunIds?: string[];
}

export interface CodingTaskExecutor {
  execute(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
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
  readonly #executor: CodingTaskExecutor;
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
    this.#executor = options.executor;
    this.#workerId = options.workerId;
    this.#leaseMs = options.leaseMs;
    this.#pollMs = pollMs;
    this.#now = options.now ?? Date.now;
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
      this.#registry.retryCodingTaskSchedule(
        schedule.taskId,
        now + this.#pollMs,
      );
      return;
    }
    const store = this.#workspaces.open(installation);
    const task = store.getCodingTask(schedule.taskId);
    if (task === null) {
      this.#registry.retryCodingTaskSchedule(
        schedule.taskId,
        now + this.#pollMs,
      );
      return;
    }
    if (
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled"
    ) {
      ensureCodingTaskNotification(this.#registry, store, task, now);
      this.#registry.completeCodingTaskSchedule(task.taskId, task.status, now);
      return;
    }
    const concurrentLimit = task.authoritySnapshot.limits.maxConcurrentTasks;
    const activeForInstallation = [...this.#active.values()].filter(
      (item) => item.installationId === installation.installationId,
    ).length;
    if (concurrentLimit !== null && activeForInstallation >= concurrentLimit) {
      this.#registry.retryCodingTaskSchedule(
        schedule.taskId,
        now + this.#pollMs,
      );
      return;
    }
    const work = this.#execute(schedule, installation, task, now, true);
    const settled = work.then(() => {}).catch(() => {});
    this.#active.set(schedule.taskId, {
      installationId: installation.installationId,
      work: settled,
    });
    void settled.then(() => {
      const active = this.#active.get(schedule.taskId);
      if (active?.work === settled) this.#active.delete(schedule.taskId);
    });
  }

  async executeNow(
    taskId: string,
    now = this.#now(),
  ): Promise<CodingTaskRecord | null> {
    if (this.#stopping) return null;
    if (taskId.trim() === "" || !Number.isSafeInteger(now) || now < 0) {
      throw new Error("foreground coding task request is invalid");
    }
    const active = this.#active.get(taskId);
    if (active !== undefined) {
      await active.work;
      const installation = this.#registry.getCodingTaskSchedule(taskId);
      if (installation === null) return null;
      const binding = this.#registry.getInstallation(installation.installationId);
      return binding === null
        ? null
        : this.#workspaces.open(binding).getCodingTask(taskId);
    }
    const schedule = this.#registry.claimCodingTaskById(
      taskId,
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (schedule === null) {
      const existing = this.#registry.getCodingTaskSchedule(taskId);
      if (existing === null) return null;
      const installation = this.#registry.getInstallation(existing.installationId);
      if (installation === null) return null;
      const task = this.#workspaces.open(installation).getCodingTask(taskId);
      return task !== null && isTerminal(task.status) ? task : null;
    }
    const installation = this.#registry.getInstallation(schedule.installationId);
    if (installation === null) {
      this.#registry.retryCodingTaskSchedule(taskId, now + this.#pollMs);
      return null;
    }
    const store = this.#workspaces.open(installation);
    const task = store.getCodingTask(taskId);
    if (task === null) {
      this.#registry.retryCodingTaskSchedule(taskId, now + this.#pollMs);
      return null;
    }
    if (isTerminal(task.status)) {
      const delivered = task.notificationState === "delivered"
        ? task
        : store.transitionCodingTask({
            taskId,
            expectedRevision: task.revision,
            expectedStatus: task.status,
            nextStatus: task.status,
            updatedAt: now,
            eventType: "foreground.presented",
            detail: {},
            patch: { notificationState: "delivered" },
          });
      this.#registry.completeCodingTaskSchedule(taskId, task.status, now);
      return delivered;
    }
    const concurrentLimit = task.authoritySnapshot.limits.maxConcurrentTasks;
    const activeForInstallation = [...this.#active.values()].filter(
      (item) => item.installationId === installation.installationId,
    ).length;
    if (concurrentLimit !== null && activeForInstallation >= concurrentLimit) {
      this.#registry.retryCodingTaskSchedule(taskId, now + this.#pollMs);
      return null;
    }
    const execution = this.#execute(schedule, installation, task, now, false);
    const settled = execution.then(() => {}).catch(() => {});
    this.#active.set(taskId, {
      installationId: installation.installationId,
      work: settled,
    });
    try {
      return await execution;
    } finally {
      const current = this.#active.get(taskId);
      if (current?.work === settled) this.#active.delete(taskId);
    }
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopping = true;
    await Promise.all([...this.#active.values()].map((item) => item.work));
  }

  async #execute(
    schedule: CodingTaskScheduleRecord,
    installation: ConversationInstallation,
    admittedTask: CodingTaskRecord,
    startedAt: number,
    notifyOnCompletion: boolean,
  ): Promise<CodingTaskRecord> {
    const store = this.#workspaces.open(installation);
    let task = admittedTask;
    const recovering = task.status !== "queued";
    task = store.transitionCodingTask({
      taskId: task.taskId,
      expectedRevision: task.revision,
      expectedStatus: task.status,
      nextStatus:
        task.status === "cancelling" || schedule.status === "cancel_requested"
          ? "cancelling"
          : "running",
      updatedAt: startedAt,
      eventType: recovering ? "schedule.recovered" : "schedule.claimed",
      detail: { attempt: schedule.attemptCount },
      patch: {
        attemptCount: schedule.attemptCount,
        startedAt: task.startedAt ?? startedAt,
      },
    });
    let cancellationSent = false;
    const observeCancellation = async (): Promise<void> => {
      const latestSchedule = this.#registry.getCodingTaskSchedule(task.taskId);
      if (latestSchedule?.status !== "cancel_requested") return;
      let current = store.getCodingTask(task.taskId);
      if (current === null || isTerminal(current.status)) return;
      if (current.status === "running") {
        current = store.transitionCodingTask({
          taskId: current.taskId,
          expectedRevision: current.revision,
          expectedStatus: "running",
          nextStatus: "cancelling",
          updatedAt: this.#now(),
          eventType: "cancellation.observed",
          detail: {},
        });
      }
      if (cancellationSent || current.parentRuntimeRunId === "") return;
      cancellationSent = true;
      try {
        await this.#executor.cancel?.({
          schedule: latestSchedule,
          installation,
          task: current,
        });
      } catch {
        cancellationSent = false;
      }
    };
    const heartbeat = setInterval(() => {
      void observeCancellation();
      try {
        this.#registry.heartbeatCodingTask(
          task.taskId,
          this.#workerId,
          this.#now(),
          this.#leaseMs,
        );
      } catch {
        // An expired or reassigned lease is resolved by the durable task state
        // and stable Runtime submission in the execution layer.
      }
    }, Math.max(25, Math.floor(this.#leaseMs / 3)));
    heartbeat.unref?.();
    try {
      const outcome = await this.#executor.execute({
        schedule,
        installation,
        task,
      });
      const current = store.getCodingTask(task.taskId);
      if (current === null) throw new Error(`coding task ${task.taskId} disappeared`);
      if (!isTerminal(current.status)) {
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
            integrationState: outcome.integrationState,
            childRuntimeRunIds:
              outcome.childRuntimeRunIds ?? current.childRuntimeRunIds,
            notificationState: notifyOnCompletion
              ? current.notificationState
              : "delivered",
            completedAt: outcome.completedAt,
          },
        });
      }
      const terminal = store.getCodingTask(task.taskId);
      if (terminal === null || !isTerminal(terminal.status)) {
        throw new Error(`coding task ${task.taskId} did not become terminal`);
      }
      if (notifyOnCompletion) {
        ensureCodingTaskNotification(
          this.#registry,
          store,
          terminal,
          outcome.completedAt,
        );
      }
      this.#registry.completeCodingTaskSchedule(
        task.taskId,
        outcome.status,
        outcome.completedAt,
      );
      return terminal;
    } catch (error) {
      const retryAt = this.#now() + this.#pollMs;
      const current = store.getCodingTask(task.taskId);
      const latestSchedule = this.#registry.getCodingTaskSchedule(task.taskId);
      const cancelling =
        current?.status === "cancelling" ||
        latestSchedule?.status === "cancel_requested";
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
        this.#registry.retryCodingTaskCancellation(task.taskId, retryAt);
      } else if (latestSchedule?.status === "running") {
        this.#registry.retryCodingTaskSchedule(task.taskId, retryAt);
      }
      return store.getCodingTask(task.taskId) ?? admittedTask;
    } finally {
      clearInterval(heartbeat);
    }
  }
}

function isTerminal(
  status: CodingTaskStatus,
): status is Extract<CodingTaskStatus, "completed" | "failed" | "cancelled"> {
  return status === "completed" || status === "failed" || status === "cancelled";
}
