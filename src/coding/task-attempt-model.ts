import type { AgentLimits, CodingExecutionMode } from "../domain.ts";
import { canonicalDigest } from "./canonical-digest.ts";

export type LogicalCodingTaskStatus = "open" | "closed";

export interface LogicalCodingTask {
  taskId: string;
  installationId: string;
  conversationSessionId: string;
  sourceInboxId: string;
  connectionId: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  actorId: string;
  actorDisplayName: string;
  intention: string;
  intentionDigest: string;
  codingWorkspaceId: string;
  executionMode: CodingExecutionMode;
  status: LogicalCodingTaskStatus;
  latestAttemptId: string;
  createdAt: number;
  closedAt: number | null;
}

export type CodingAttemptStatus =
  | "queued"
  | "running"
  | "waiting_user"
  | "completed"
  | "failed"
  | "cancelled";

export interface CodingTaskAttempt {
  attemptId: string;
  taskId: string;
  attemptNumber: number;
  continuesAttemptId: string | null;
  status: CodingAttemptStatus;
  taskSpecId: string;
  permissionSnapshotId: string;
  executorKind: "runtime" | "aerie" | "qca";
  executorIdentity: string;
  currentRunId: string | null;
  resultId: string | null;
  waitingPromptId: string | null;
  revision: number;
  queuedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  updatedAt: number;
}

export type CodingExecutionStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "lost";

export interface CodingExecutionRun {
  runId: string;
  attemptId: string;
  generation: number;
  replacesRunId: string | null;
  runtimeSessionId: string;
  runtimeRunId: string;
  role: "parent" | "child";
  status: CodingExecutionStatus;
  authorityDigest: string;
  effectiveInputDigest: string;
  receipt: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
}

export interface CodingAttemptInput {
  attemptId: string;
  ordinal: number;
  kind: "initial" | "waiting_reply";
  waitingPromptId: string | null;
  sourceInboxId: string;
  content: string;
  contentDigest: string;
  createdAt: number;
}

export type CodingResultQuality = "complete" | "with_gaps";

export interface CodingEvidence {
  kind: "source" | "test" | "command" | "artifact" | "commit" | "comment";
  label: string;
  locator: string;
  digest: string;
}

export interface CodingArtifact {
  kind: "comment" | "patch" | "commit" | "pull_request" | "report" | "other";
  label: string;
  reference: string;
  digest: string;
}

export interface CodingTaskResultDraft {
  quality: CodingResultQuality;
  summary: string;
  facts: string[];
  evidence: CodingEvidence[];
  artifacts: CodingArtifact[];
  gaps: string[];
}

export interface CodingTaskResult extends CodingTaskResultDraft {
  resultId: string;
  attemptId: string;
  resultDigest: string;
  createdAt: number;
}

export interface CodingTaskReference {
  taskId: string;
  resultId: string;
  resultDigest: string;
  summary: string;
  facts: string[];
  evidence: CodingEvidence[];
  artifacts: CodingArtifact[];
  gaps: string[];
}

export interface CodingPermissionSnapshot {
  permissionSnapshotId: string;
  attemptId: string;
  accessMode: "read_only" | "controlled_write";
  capabilities: ["coding"];
  limits: AgentLimits;
  codingWorkspaceId: string;
  codingWorkspaceRevision: number;
  codingWorkspaceRootDigest: string;
  toolCatalogDigest: string;
  knowledgeRevisions: Array<{
    bundleId: string;
    revision: number;
    releaseDigest: string;
  }>;
  authorizedBy: string;
  authorizedAt: number;
  expiresAt: number | null;
  snapshotDigest: string;
}

export interface CodingTaskSpec {
  schemaVersion: "voxloom.coding-task-spec.v1";
  taskSpecId: string;
  taskId: string;
  attemptId: string;
  goal: string;
  constraints: string[];
  acceptanceCriteria: string[];
  references: CodingTaskReference[];
  permissionSnapshot: CodingPermissionSnapshot;
  workspace: {
    workspaceId: string;
    displayName: string;
    rootDigest: string;
    worktreeMode: "none" | "isolated";
  };
  requestedOutputs: Array<"answer" | "comments" | "patch" | "commit" | "pr">;
  specDigest: string;
}

export type CodingDeliveryState =
  | "pending"
  | "delivering"
  | "retry"
  | "delivered"
  | "dead_letter";

interface CodingDeliveryBase {
  deliveryId: string;
  attemptId: string;
  state: CodingDeliveryState;
  content: string;
  contentDigest: string;
  providerReceipt: string;
  attemptCount: number;
  lastError: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type CodingAcceptanceDelivery = CodingDeliveryBase & {
  kind: "acceptance";
  resultId: null;
  terminalStatus: null;
};

export type CodingCompletionDelivery = CodingDeliveryBase & {
  kind: "completion_group" | "completion_direct";
  resultId: string | null;
  terminalStatus: "completed" | "failed" | "waiting_user" | "cancelled";
};

export type CodingTaskDelivery =
  | CodingAcceptanceDelivery
  | CodingCompletionDelivery;

export interface CodingWaitingPrompt {
  waitingPromptId: string;
  attemptId: string;
  prompt: string;
  promptDigest: string;
  state: "active" | "answered" | "expired";
  expectedAttemptRevision: number;
  expiresAt: number;
  answeredByInboxId: string | null;
  createdAt: number;
  updatedAt: number;
}

export function attemptId(taskId: string, attemptNumber: number): string {
  requireIdentity(taskId, "task id");
  if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) {
    throw new Error("attempt number must be positive");
  }
  return `${taskId}:attempt:${attemptNumber}`;
}

export function initialAttemptId(taskId: string): string {
  return attemptId(taskId, 1);
}

export function permissionSnapshotId(value: string): string {
  requireIdentity(value, "attempt id");
  return `${value}:authority`;
}

export function taskSpecId(value: string): string {
  requireIdentity(value, "attempt id");
  return `${value}:spec`;
}

export function resultId(value: string): string {
  requireIdentity(value, "attempt id");
  return `${value}:result`;
}

export function codingTaskResultDigest(
  result: Omit<CodingTaskResult, "resultDigest">,
): string {
  return canonicalDigest(result);
}

export function createCodingTaskResult(input: {
  resultId: string;
  attemptId: string;
  draft: CodingTaskResultDraft;
  createdAt: number;
}): CodingTaskResult {
  const withoutDigest = {
    resultId: input.resultId,
    attemptId: input.attemptId,
    ...input.draft,
    createdAt: input.createdAt,
  };
  const result = {
    ...withoutDigest,
    resultDigest: codingTaskResultDigest(withoutDigest),
  };
  assertCodingTaskResult(result);
  return result;
}

export function assertCodingTaskResult(result: CodingTaskResult): void {
  requireIdentity(result.resultId, "result id");
  requireIdentity(result.attemptId, "attempt id");
  requireText(result.summary, "coding task result summary", 6_000);
  requireBoundedArray(result.facts, "coding task result facts");
  requireBoundedArray(result.evidence, "coding task result evidence");
  requireBoundedArray(result.artifacts, "coding task result artifacts");
  requireBoundedArray(result.gaps, "coding task result gaps");
  if (result.quality === "with_gaps" && result.gaps.length === 0) {
    throw new Error("with_gaps result requires at least one gap");
  }
  if (result.quality === "complete" && result.gaps.length !== 0) {
    throw new Error("complete result cannot contain gaps");
  }
  if (!Number.isSafeInteger(result.createdAt) || result.createdAt < 0) {
    throw new Error("coding task result time is invalid");
  }
  const { resultDigest: _stored, ...withoutDigest } = result;
  if (result.resultDigest !== codingTaskResultDigest(withoutDigest)) {
    throw new Error("coding task result digest mismatch");
  }
}

function requireIdentity(value: string, label: string): void {
  if (value.trim() === "" || value.length > 1_024) {
    throw new Error(`${label} is invalid`);
  }
}

function requireText(value: string, label: string, maxLength: number): void {
  if (value.trim() === "" || value.length > maxLength) {
    throw new Error(`${label} is invalid`);
  }
}

function requireBoundedArray(value: readonly unknown[], label: string): void {
  if (!Array.isArray(value) || value.length > 256) {
    throw new Error(`${label} is invalid`);
  }
}
