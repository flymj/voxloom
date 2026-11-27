import { mkdirSync } from "node:fs";

import { enabledTextGuards } from "../domain.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { platformWebAccessEnabled } from "../web/platform-web-access.ts";
import { resolveWebAccess } from "../web/resolve-web-access.ts";
import { AUTHORIZED_CODING_AUTONOMY } from "../coding/autonomy-policy.ts";
import { effectiveGitHosts } from "../config/git-hosts.ts";
import { agentWorkspaceInstruction, agentWorkspaceRunScope, ensureAgentWorkspaces, type AgentWorkspaceRunScope } from "../workspaces/agent-workspaces.ts";
import { workspaceWriteDecision } from "../workspaces/write-isolation.ts";
import { redactSensitiveText } from "../secrets/credential-store.ts";
import type {
  GenericRunInput,
  RuntimeRunResult,
} from "../runtime/runtime-host.ts";
import type { Registry } from "../storage/registry.ts";
import { recordRoutineExecution, reportRoutineMetadataFailure, type DeliveryDiagnostic } from "../telemetry/delivery.ts";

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
  knownSecrets?: () => readonly string[];
  runtimeIdentity?: () => string;
  onTelemetryError?: DeliveryDiagnostic;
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
  readonly #knownSecrets: () => readonly string[];
  readonly #runtimeIdentity: (() => string) | undefined;
  readonly #onTelemetryError: DeliveryDiagnostic | undefined;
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
    this.#knownSecrets = options.knownSecrets ?? (() => []);
    this.#runtimeIdentity = options.runtimeIdentity;
    this.#onTelemetryError = options.onTelemetryError;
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
        else if (this.#registry.getAutomationJob(claimed.job.jobId)?.status === "failed") failedJobId = claimed.job.jobId;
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
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      try {
        this.#registry.heartbeatAutomationJob(
          jobId,
          this.#workerId,
          this.#now(),
          this.#leaseMs,
        );
      } catch {
        // A superseded worker must never publish a terminal result. The
        // replacement uses the retained allocation and Runtime request key.
        leaseLost = true;
      }
    }, Math.max(250, Math.floor(this.#leaseMs / 3)));
    heartbeat.unref?.();
    try {
      mkdirSync(allocationPath, { recursive: true });
      const refreshed = this.#registry.getAutomationJob(jobId);
      if (refreshed === null) throw new Error("claimed automation job disappeared");
      job = refreshed;
      if (job.status !== "running" || job.leaseOwner !== this.#workerId) return false;
      const routine = this.#registry.getRoutine(job.routineId);
      const currentAgent = this.#registry.getAgent(job.agentId);
      const agent = this.#registry.getAgentRevision(job.agentId, job.agentRevision);
      if (routine === null || !routine.enabled || routine.deletedAt !== null || currentAgent?.enabled !== true) {
        throw new Error("scheduled task or Agent is no longer enabled");
      }
      if (agent === null || agent.kind !== "local") {
        this.#registry.failAutomationJob(
          jobId,
          this.#workerId,
          "pinned Agent revision is unavailable",
          this.#now(),
        );
        return false;
      }
      const source = routine.owner.kind === "conversation"
        ? this.#registry.getInstallation(routine.owner.installationId)
        : null;
      if (routine.owner.kind === "conversation" && (source === null || !source.enabled || source.agentId !== job.agentId)) {
        throw new Error("the schedule creator's conversation authorization is no longer active");
      }
      // The routine is read live: jobs do not snapshot the write switch.
      let writeScope: AgentWorkspaceRunScope | null = null;
      let writeNote: string | null = null;
      if (routine.workspaceWrite) {
        try {
          const decision = workspaceWriteDecision(this.#paths);
          ensureAgentWorkspaces(this.#paths, agent);
          const scope = agentWorkspaceRunScope(this.#paths, agent, decision);
          if (scope.requestedCapabilities.includes("write")) writeScope = scope;
          else writeNote = decision.allowed ? "Agent 的工作目录都是只读" : decision.reason;
        } catch (error) {
          writeNote = error instanceof Error ? error.message : String(error);
        }
      }
      const result = await this.#runtime.run({
        // Reclaiming an expired lease retains its allocation: the Runtime
        // request is replayed, not executed again in a new workspace. An
        // explicit job retry gets a new allocation and a fresh request.
        correlationId: `${job.jobId}:${allocationId}`,
        sessionScopeId: `automation:${job.routineId}:${job.jobId}:${allocationId}`,
        workspaceId: allocationId,
        ...(writeScope === null ? { workspaceRoot: allocationPath } : {}),
        instructionRevision: agent.revision,
        agentId: agent.agentId,
        ...(source === null ? {} : { knowledgeInstallationId: source.installationId }),
        // Trusted: from the source installation record only; routines with no source installation never send it.
        ...(source === null || enabledTextGuards(source.textGuards).length === 0 ? {} : { textGuards: source.textGuards }),
        telemetry: {
          source: "routine",
          ...(source === null ? {} : { installationId: source.installationId }),
        },
        skills: agent.skills,
        ...(writeScope === null ? { requestedCapabilities: ["read"] as const } : {
          requestedCapabilities: ["read", "write"] as const,
          repositoryRoot: writeScope.repositoryRoot,
          defaultRepositoryId: writeScope.defaultRepositoryId,
          repositories: writeScope.repositories,
        }),
        instructions: writeScope === null ? [
          agent.instructions,
          "This is a scheduled background routine. Complete one bounded read-only run and return a concise final result. Do not repeat or quote the scheduled task prompt in your response. Do not create schedules, change Agent configuration, request interactive approval, or send messages yourself; the host delivers the saved result to the approved destination.",
          ...(writeNote === null ? [] : [`定时任务的工作目录写入未生效：${writeNote}`]),
        ] : [
          agent.instructions,
          "This is a scheduled background routine. Complete one bounded run and return a concise final result. Do not repeat or quote the scheduled task prompt in your response. You may read and modify files only inside the Agent working directories listed below; do not create schedules, change Agent configuration, request interactive approval, or send messages yourself; the host delivers the saved result to the approved destination.",
          agentWorkspaceInstruction(writeScope, { gitHosts: effectiveGitHosts(this.#paths), taskId: job.jobId }),
          AUTHORIZED_CODING_AUTONOMY,
        ],
        modelId: agent.modelId,
        thinkingEffort: agent.thinkingEffort,
        knowloomKbs: agent.knowloomKbs,
        webAccessEnabled: resolveWebAccess({
          settingsEnabled: platformWebAccessEnabled(this.#paths),
          installation: source === null ? null : source.webAccess,
          hostSupports: true,
          bindingActive: source === null || (source.enabled && source.state === "active"),
          answerOnly: source?.taskMode === "answer_only",
        }).effective,
        message: job.message,
        limits: agent.limits.maxTaskRuntimeSeconds === null ? {} : { max_wall_seconds: agent.limits.maxTaskRuntimeSeconds },
        intentMode: "fast",
      });
      const latest = this.#registry.getAutomationJob(jobId);
      if (leaseLost || latest?.status !== "running" || latest.leaseOwner !== this.#workerId) return false;
      if (result.status === "completed") {
        // Observe the actual completed Runtime result before effects can see the job.
        // A failed observer must not change job state or retry the execution/send.
        if (this.#runtimeIdentity) {
          try {
            recordRoutineExecution(this.#paths.root, {
              jobId, jobAttempt: job.attemptCount, allocationId, runtimeIdentity: this.#runtimeIdentity(),
              publicRunId: result.runtimeRunId, correlationId: result.correlationId,
              agentId: agent.agentId, agentRevision: agent.revision,
              installationId: source?.installationId ?? null, recordedAt: this.#now(),
            }, this.#onTelemetryError);
          } catch { reportRoutineMetadataFailure(this.#onTelemetryError); }
        }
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
        redactSensitiveText(result.errorText || "Scheduled Runtime run failed or requires interactive input", this.#knownSecrets()),
        this.#now(),
      );
      return false;
    } catch (error) {
      const current = this.#registry.getAutomationJob(jobId);
      if (!leaseLost && current?.status === "running" && current.leaseOwner === this.#workerId) {
        this.#registry.failAutomationJob(
          jobId,
          this.#workerId,
          redactSensitiveText(error instanceof Error ? error.message : String(error), this.#knownSecrets()),
          this.#now(),
        );
      }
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
