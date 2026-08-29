import type { Registry } from "../storage/registry.ts";

export interface CodingChildMergePort {
  mergeCodingChild(input: {
    installationId: string;
    runtimeTaskId: string;
    childRunId: string;
  }): Promise<Record<string, unknown>>;
}

export interface IntegrableCodingChild {
  runtimeRunId: string;
  status: string;
  role: string;
  readOnly: boolean;
  receipt: Record<string, unknown>;
}

export interface CodingIntegrationResult {
  state: "completed" | "conflict";
  children: IntegrableCodingChild[];
  errorText: string;
}

export class IntegrationBusyError extends Error {}

export class IntegrationCoordinator {
  readonly #registry: Registry;
  readonly #runtime: CodingChildMergePort;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #now: () => number;
  readonly #lanes = new Map<string, Promise<CodingIntegrationResult>>();

  constructor(options: {
    registry: Registry;
    runtime: CodingChildMergePort;
    workerId: string;
    leaseMs: number;
    now?: () => number;
  }) {
    if (options.workerId.trim() === "") throw new Error("workerId is required");
    if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) {
      throw new Error("leaseMs must be a positive integer");
    }
    this.#registry = options.registry;
    this.#runtime = options.runtime;
    this.#workerId = options.workerId;
    this.#leaseMs = options.leaseMs;
    this.#now = options.now ?? Date.now;
  }

  integrate(input: {
    installationId: string;
    runtimeTaskId: string;
    children: IntegrableCodingChild[];
  }): Promise<CodingIntegrationResult> {
    const previous = this.#lanes.get(input.installationId);
    const work = (previous === undefined
      ? Promise.resolve()
      : previous.then(() => {}, () => {}))
      .then(async () => await this.#integrateOnce(input));
    this.#lanes.set(input.installationId, work);
    void work.then(
      () => this.#removeLane(input.installationId, work),
      () => this.#removeLane(input.installationId, work),
    );
    return work;
  }

  async #integrateOnce(input: {
    installationId: string;
    runtimeTaskId: string;
    children: IntegrableCodingChild[];
  }): Promise<CodingIntegrationResult> {
    const owner = `${this.#workerId}:${input.runtimeTaskId}`;
    const lease = this.#registry.acquireCodingIntegrationLease({
      installationId: input.installationId,
      owner,
      now: this.#now(),
      leaseMs: this.#leaseMs,
    });
    if (lease === null) {
      throw new IntegrationBusyError("coding integration is busy");
    }
    const children = input.children.map((child) => ({
      ...child,
      receipt: { ...child.receipt },
    }));
    try {
      for (const child of children) {
        if (
          child.readOnly ||
          child.status !== "completed" ||
          mergeAlreadyCompleted(child.receipt)
        ) {
          continue;
        }
        try {
          const merge = await this.#runtime.mergeCodingChild({
            installationId: input.installationId,
            runtimeTaskId: input.runtimeTaskId,
            childRunId: child.runtimeRunId,
          });
          child.receipt = { ...child.receipt, integration: merge };
        } catch (error) {
          return {
            state: "conflict",
            children,
            errorText: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return { state: "completed", children, errorText: "" };
    } finally {
      this.#registry.releaseCodingIntegrationLease(input.installationId, owner);
    }
  }

  #removeLane(
    installationId: string,
    work: Promise<CodingIntegrationResult>,
  ): void {
    if (this.#lanes.get(installationId) === work) {
      this.#lanes.delete(installationId);
    }
  }
}

function mergeAlreadyCompleted(receipt: Record<string, unknown>): boolean {
  for (const key of ["integration", "merge"]) {
    const merge = receipt[key];
    if (typeof merge !== "object" || merge === null || Array.isArray(merge)) {
      continue;
    }
    const status = String((merge as Record<string, unknown>)["status"] ?? "");
    if (status === "merged" || status === "committed") return true;
  }
  return false;
}
