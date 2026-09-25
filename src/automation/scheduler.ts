import { mkdirSync } from "node:fs";

import type { VoxLoomPaths } from "../config/paths.ts";
import type {
  GenericRunInput,
  RuntimeRunResult,
} from "../runtime/runtime-host.ts";
import type { Registry } from "../storage/registry.ts";

const DEFAULT_POLL_MS = 1_000;

export interface AutomationTickResult {
  materializedJobs: number;
  claimedJobId: string | null;
  completedJobId: string | null;
  failedJobId: string | null;
}

export interface AutomationSchedulerOptions {
  registry: Registry;
  runtime: AutomationRuntimePort;
  paths: VoxLoomPaths;
  nodeId: string;
  workerId: string;
  leaseMs: number;
  pollMs?: number;
  now?: () => number;
}

export interface AutomationRuntimePort {
  run(input: GenericRunInput): Promise<RuntimeRunResult>;
}

export class AutomationScheduler {
  readonly #registry: Registry;
  readonly #runtime: AutomationRuntimePort;
  readonly #paths: VoxLoomPaths;
  readonly #nodeId: string;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #pollMs: number;
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #active: Promise<void> | null = null;
  #stopping = false;

  constructor(options: AutomationSchedulerOptions) {
    if (options.workerId.trim() === "") throw new Error("automation worker is required");
    if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) {
      throw new Error("automation lease must be a positive integer");
    }
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
      throw new Error("automation poll interval must be a positive integer");
    }
    this.#registry = options.registry;
    this.#runtime = options.runtime;
    this.#paths = options.paths;
    this.#nodeId = options.nodeId;
    this.#workerId = options.workerId;
    this.#leaseMs = options.leaseMs;
    this.#pollMs = pollMs;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    if (this.#timer !== null) return;
    if (this.#stopping) throw new Error("automation scheduler is stopping");
    this.#timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  async tick(now = this.#now()): Promise<AutomationTickResult> {
    if (this.#stopping) {
      return {
        materializedJobs: 0,
        claimedJobId: null,
        completedJobId: null,
        failedJobId: null,
      };
    }
    if (this.#active !== null) {
      return {
        materializedJobs: 0,
        claimedJobId: null,
        completedJobId: null,
        failedJobId: null,
      };
    }
    const materialized = this.#registry.materializeDueRoutines(now);
    const claimed = this.#registry.claimAutomationJob(
      this.#workerId,
      this.#nodeId,
      now,
      this.#leaseMs,
    );
    if (claimed === null) {
      return {
        materializedJobs: materialized.length,
        claimedJobId: null,
        completedJobId: null,
        failedJobId: null,
      };
    }
    let completedJobId: string | null = null;
    let failedJobId: string | null = null;
    const work = this.#execute(claimed.job.jobId, claimed.lease.allocationId, claimed.lease.allocationPath)
      .then((completed) => {
        if (completed) completedJobId = claimed.job.jobId;
        else failedJobId = claimed.job.jobId;
      });
    this.#active = work;
    try {
      await work;
    } finally {
      if (this.#active === work) this.#active = null;
    }
    return {
      materializedJobs: materialized.length,
      claimedJobId: claimed.job.jobId,
      completedJobId,
      failedJobId,
    };
  }

  async runUntilIdle(maxJobs = 1_000): Promise<AutomationTickResult[]> {
    if (!Number.isSafeInteger(maxJobs) || maxJobs < 1) {
      throw new Error("maxJobs must be a positive integer");
    }
    const results: AutomationTickResult[] = [];
    for (let index = 0; index < maxJobs; index += 1) {
      const result = await this.tick(this.#now());
      results.push(result);
      if (result.claimedJobId === null) return results;
    }
    throw new Error("automation tick reached its maxJobs safety limit");
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopping = true;
    await this.#active;
  }

  async #execute(
    jobId: string,
    allocationId: string,
    allocationPath: string,
  ): Promise<boolean> {
    let job = this.#registry.getAutomationJob(jobId);
    if (job === null) throw new Error("claimed automation job disappeared");
    const heartbeat = setInterval(() => {
      try {
        this.#registry.heartbeatAutomationJob(
          jobId,
          this.#workerId,
          this.#now(),
          this.#leaseMs,
        );
      } catch {
        // Stable Runtime submission and the durable lease resolve recovery.
      }
    }, Math.max(250, Math.floor(this.#leaseMs / 3)));
    heartbeat.unref?.();
    try {
      mkdirSync(allocationPath, { recursive: false });
      const refreshed = this.#registry.getAutomationJob(jobId);
      if (refreshed === null) throw new Error("claimed automation job disappeared");
      job = refreshed;
      const agent = this.#registry.getAgentRevision(job.agentId, job.agentRevision);
      if (agent === null) {
        this.#registry.failAutomationJob(
          jobId,
          this.#workerId,
          "pinned Agent revision is unavailable",
          this.#now(),
        );
        return false;
      }
      const result = await this.#runtime.run({
        correlationId: job.jobId,
        sessionScopeId: `automation:${job.routineId}:${job.jobId}`,
        workspaceId: allocationId,
        workspaceRoot: allocationPath,
        instructionRevision: agent.revision,
        agentId: agent.agentId,
        skills: agent.skills,
        requestedCapabilities: ["read"],
        instructions: [
          agent.instructions,
          "This is a scheduled background routine. Complete one bounded run and return a concise final result.",
        ],
        modelId: agent.modelId,
        thinkingEffort: agent.thinkingEffort,
        message: job.message,
        ...(agent.limits.maxTaskRuntimeSeconds === null
          ? {}
          : {
              limits: {
                max_wall_seconds: agent.limits.maxTaskRuntimeSeconds,
              },
            }),
        intentMode: "fast",
      });
      if (result.status === "completed") {
        this.#registry.completeAutomationJob(
          jobId,
          this.#workerId,
          result.resultText,
          this.#now(),
        );
        return true;
      }
      this.#registry.failAutomationJob(
        jobId,
        this.#workerId,
        result.errorText || "Runtime run failed",
        this.#now(),
      );
      return false;
    } catch (error) {
      this.#registry.failAutomationJob(
        jobId,
        this.#workerId,
        error instanceof Error ? error.message : String(error),
        this.#now(),
      );
      return false;
    } finally {
      clearInterval(heartbeat);
    }
  }
}

export function ensureLocalAutomationResources(
  registry: Registry,
  paths: VoxLoomPaths,
  now = Date.now(),
): { nodeId: string; workspacePoolId: string } {
  const node = registry.ensureLocalExecutionNode("Local VoxLoom node", now);
  const pool = registry.ensureDefaultWorkspacePool(
    node.nodeId,
    paths.resourceWorkspacesDir,
  );
  return { nodeId: node.nodeId, workspacePoolId: pool.workspacePoolId };
}
