import { RuntimeHostError } from "../runtime/runtime-host.ts";
import { featureEnabled } from "../config/features.ts";
import type { CodingTaskExecutor } from "./task-scheduler.ts";
import type { CodingTaskRecord } from "./task-model.ts";

interface ExecutorBinding {
  identity: string;
  executor: CodingTaskExecutor;
}

export class CodingTaskExecutorRouter implements CodingTaskExecutor {
  readonly #runtime: ExecutorBinding;
  readonly #aerie: ExecutorBinding | null;
  readonly #qca: ExecutorBinding | null;
  readonly #localExecutionDisabled: boolean;

  constructor(options: {
    runtime: ExecutorBinding;
    aerie?: ExecutorBinding | null;
    qca?: ExecutorBinding | null;
    /** Multi-user mode: the local Runtime and Aerie executors never start (QCA runs remotely). */
    localExecutionDisabled?: boolean;
  }) {
    this.#localExecutionDisabled = options.localExecutionDisabled === true;
    this.#runtime = options.runtime;
    this.#aerie = options.aerie ?? null;
    this.#qca = options.qca ?? null;
  }

  async execute(
    input: Parameters<CodingTaskExecutor["execute"]>[0],
  ): ReturnType<CodingTaskExecutor["execute"]> {
    if (this.#localExecutionDisabled && input.task.executorKind !== "qca") {
      // Non-retryable: the coordinator settles the attempt as failed instead of requeueing it.
      throw new RuntimeHostError(
        "local_execution_disabled",
        "Local execution is disabled in this process",
        false,
      );
    }
    return await this.#binding(input.task).executor.execute(input);
  }

  async cancel(
    input: Parameters<NonNullable<CodingTaskExecutor["cancel"]>>[0],
  ): Promise<void> {
    await this.#binding(input.task).executor.cancel?.(input);
  }

  #binding(task: CodingTaskRecord): ExecutorBinding {
    switch (task.executorKind) {
      case "runtime":
        if (
          task.executorIdentity !== "" &&
          task.executorIdentity !== this.#runtime.identity
        ) {
          throw new Error("coding task Runtime executor identity is unavailable");
        }
        return this.#runtime;
      case "aerie":
        if (this.#aerie === null) {
          throw new Error("coding task Aerie executor is unavailable");
        }
        if (task.executorIdentity !== this.#aerie.identity) {
          throw new Error("coding task Aerie executor identity is unavailable");
        }
        return this.#aerie;
      case "qca":
        if (this.#qca === null) {
          throw new Error(featureEnabled("qca")
            ? "coding task QCA executor is unavailable"
            : "feature_disabled: qca. 该功能未在本构建中启用（VOXLOOM_FEATURES）");
        }
        if (task.executorIdentity !== this.#qca.identity) {
          throw new Error("coding task QCA executor identity is unavailable");
        }
        return this.#qca;
      default:
        throw new Error(
          `coding task executor kind ${task.executorKind satisfies never as string} is unrecognized`,
        );
    }
  }
}
