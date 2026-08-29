import type { CodingTaskExecutor } from "./task-scheduler.ts";
import type { CodingTaskRecord } from "./task-model.ts";

interface ExecutorBinding {
  identity: string;
  executor: CodingTaskExecutor;
}

export class CodingTaskExecutorRouter implements CodingTaskExecutor {
  readonly #runtime: ExecutorBinding;
  readonly #aerie: ExecutorBinding | null;

  constructor(options: {
    runtime: ExecutorBinding;
    aerie?: ExecutorBinding | null;
  }) {
    this.#runtime = options.runtime;
    this.#aerie = options.aerie ?? null;
  }

  async execute(
    input: Parameters<CodingTaskExecutor["execute"]>[0],
  ): ReturnType<CodingTaskExecutor["execute"]> {
    return await this.#binding(input.task).executor.execute(input);
  }

  async cancel(
    input: Parameters<NonNullable<CodingTaskExecutor["cancel"]>>[0],
  ): Promise<void> {
    await this.#binding(input.task).executor.cancel?.(input);
  }

  #binding(task: CodingTaskRecord): ExecutorBinding {
    if (task.executorKind === "runtime") {
      if (
        task.executorIdentity !== "" &&
        task.executorIdentity !== this.#runtime.identity
      ) {
        throw new Error("coding task Runtime executor identity is unavailable");
      }
      return this.#runtime;
    }
    if (this.#aerie === null) {
      throw new Error("coding task Aerie executor is unavailable");
    }
    if (task.executorIdentity !== this.#aerie.identity) {
      throw new Error("coding task Aerie executor identity is unavailable");
    }
    return this.#aerie;
  }
}
