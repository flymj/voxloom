import type { IntegrableCodingChild } from "../coding/integration-coordinator.ts";
import type { CodingExecutionTier, CodingTaskBrief } from "../coding/task-model.ts";
import type {
  CodingAttemptInput,
  CodingRepositoryResult,
  CodingTaskSpec,
} from "../coding/task-attempt-model.ts";
import type { AgentDefinition, AgentSkillRef, RuntimeOutputEvent } from "../domain.ts";
import type { AerieCodingResultV1 } from "../aerie/coding-result-contract.ts";
import type { RuntimeFileAttachment, RuntimeImageAttachment } from "../intake/intake-model.ts";

export const ACTIVATION_RESEND_REQUIRED =
  "Aerie Runtime changed; explicit operator approval is required before linked resend";

export interface CodingRuntimeLimits {
  max_effects?: number;
  max_wall_seconds?: number;
}

export type CodingRuntimeRepositoryAccessMode = "read_only" | "controlled_write";

export interface CodingRuntimeRepository {
  repositoryId: string;
  rootPath: string;
  accessMode: CodingRuntimeRepositoryAccessMode;
}

export interface CodingRuntimeCapabilities {
  /** The Runtime accepts `concurrency.max_parallel_runs` on sessions and `asker_subject_id` on Runs. */
  sessionConcurrency?: boolean;
  /** Step 3: the Runtime can resume or deny a parked personal-authority wait by id (`personal_authority_resume`). */
  personalAuthorityResume?: boolean;
  repositoryScopeV1?: {
    maxRepositories: number;
  };
}

export type CodingRuntimeRepositoryResult = CodingRepositoryResult;

export interface CodingRuntimeChild extends IntegrableCodingChild {
  summary: string;
}

/**
 * Present only on runs a human directly triggered: a conversation turn or a
 * coding task admitted from one. Host control grants (Agent Skill management
 * and robot push) are attached to a Runtime Run only when this is present, so
 * dream, observer, team, routine and draft runs never receive them.
 */
export interface HostRunGrant {
  source: "conversation" | "coding_task";
  /** inboxId for a conversation turn, taskId for a coding task. */
  sourceId: string;
  installationId: string;
  senderId: string;
  senderDisplayName: string;
  /** The triggering human text; used only for host-side intent checks. */
  requestText: string;
  /**
   * Chat push-intent turns (Aerie → VoxLoom, design 2026-09-28): the only
   * host capabilities this run may receive. Absent means the channel default
   * (group_memory, robot_push, routine, Agent Skill management as eligible).
   */
  capabilities?: readonly "robot_push"[];
  /** Grant policy recorded with a robot_push grant; enforced by the broker. */
  robotPush?: {
    origin: "chat_push_intent";
    /** A robot the requester pinned; a send to any other robot is refused. */
    destinationRobotId: string | null;
  };
}

export interface CodingRuntimeTaskInput {
  hostGrant?: HostRunGrant;
  agentId?: string;
  installationId?: string;
  skills?: readonly AgentSkillRef[];
  taskId: string;
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  repositoryRoot: string;
  // Present for an explicitly selected repository scope, including a
  // singleton read-only ceiling. repositoryRoot remains the default alias.
  repositories?: readonly CodingRuntimeRepository[];
  defaultRepositoryId?: string;
  instructions: string[];
  modelId: string;
  backupModelId?: string | null;
  thinkingEffort?: AgentDefinition["thinkingEffort"];
  message: string;
  attachments?: ReadonlyArray<RuntimeImageAttachment>;
  files?: ReadonlyArray<RuntimeFileAttachment>;
  taskBrief?: CodingTaskBrief;
  limits: CodingRuntimeLimits;
  requiresWrite?: boolean;
  // Three-tier lane decided at intake. Drives the Aerie access-mode and
  // execution-contract flags. Undefined keeps the legacy requiresWrite mapping.
  executionTier?: CodingExecutionTier | undefined;
  knowloomKbs?: readonly string[];
  attemptId?: string;
  taskSpec?: CodingTaskSpec;
  taskSpecDigest?: string;
  authorityDigest?: string;
  effectiveInputDigest?: string;
  attemptInputs?: CodingAttemptInput[];
  existingSessionId?: string;
  existingRunId?: string;
  existingChildRunIds?: string[];
  allowActivationResend?: boolean;
  onSessionPrepared?: (runtimeSessionId: string) => Promise<void>;
  onStarted?: (input: {
    runtimeSessionId: string;
    runtimeRunId: string;
    replacement?: {
      sourceRunId: string;
      requestId: string;
    };
  }) => Promise<void>;
  onOutput?: (event: RuntimeOutputEvent) => Promise<void>;
}

export interface CodingRuntimeTaskResult {
  correlationId: string;
  runtimeSessionId: string;
  runtimeRunId: string;
  runtimeTaskId: string;
  resumeId?: string;
  status: "completed" | "waiting" | "partial" | "failed" | "cancelled";
  resultText: string;
  errorText: string;
  childRuns: CodingRuntimeChild[];
  repositoryResults?: readonly CodingRuntimeRepositoryResult[];
  codingResult?: AerieCodingResultV1;
  terminalDigest?: string;
  replacement?: {
    sourceRunId: string;
    requestId: string;
  };
}

export interface CodingRuntimePort {
  readonly capabilities?: CodingRuntimeCapabilities;
  supportsImageInput?(modelId: string): Promise<boolean>;
  runCodingTask(input: CodingRuntimeTaskInput): Promise<CodingRuntimeTaskResult>;
  mergeCodingChild(input: {
    installationId: string;
    runtimeTaskId: string;
    childRunId: string;
  }): Promise<Record<string, unknown>>;
  cancelCodingTask(input: {
    runtimeRunId: string;
    operationId: string;
  }): Promise<void>;
}
