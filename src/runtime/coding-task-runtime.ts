import type { IntegrableCodingChild } from "../coding/integration-coordinator.ts";
import type { CodingExecutionTier, CodingTaskBrief } from "../coding/task-model.ts";
import type {
  CodingAttemptInput,
  CodingTaskSpec,
} from "../coding/task-attempt-model.ts";
import type { AgentSkillRef, RuntimeOutputEvent } from "../domain.ts";
import type { AerieCodingResultV1 } from "../aerie/coding-result-contract.ts";
import type { RuntimeImageAttachment } from "../intake/intake-model.ts";

export const ACTIVATION_RESEND_REQUIRED =
  "Aerie Runtime changed; explicit operator approval is required before linked resend";

export interface CodingRuntimeLimits {
  max_effects?: number;
  max_wall_seconds?: number;
}

export interface CodingRuntimeChild extends IntegrableCodingChild {
  summary: string;
}

export interface CodingRuntimeTaskInput {
  agentId?: string;
  skills?: readonly AgentSkillRef[];
  taskId: string;
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  repositoryRoot: string;
  instructions: string[];
  modelId: string;
  message: string;
  attachments?: ReadonlyArray<RuntimeImageAttachment>;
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
  codingResult?: AerieCodingResultV1;
  terminalDigest?: string;
  replacement?: {
    sourceRunId: string;
    requestId: string;
  };
}

export interface CodingRuntimePort {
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
