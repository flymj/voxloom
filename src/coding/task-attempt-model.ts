import type { AgentLimits } from "../domain.ts";
import type { CodingExecutionMode } from "./task-model.ts";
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

export interface CodingRepositoryResult {
  repositoryId: string;
  status: "completed" | "partial" | "failed";
  summary: string;
  receipt: Record<string, unknown>;
}

export interface CodingTaskResultDraft {
  quality: CodingResultQuality;
  summary: string;
  facts: string[];
  evidence: CodingEvidence[];
  artifacts: CodingArtifact[];
  gaps: string[];
  repositoryResults?: CodingRepositoryResult[];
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

export type CodingRepositoryAccessMode = "read_only" | "controlled_write";

export interface FrozenCodingRepositoryPermission {
  bindingId: string;
  bindingRevision: number;
  codingWorkspaceId: string;
  codingWorkspaceRevision: number;
  rootDigest: string;
  accessMode: CodingRepositoryAccessMode;
  displayName?: string;
}

export interface CodingRepositoryScope {
  defaultRepositoryId: string;
  repositories: FrozenCodingRepositoryPermission[];
}

export interface CodingPermissionSnapshot {
  // Absent on legacy singleton controlled-write snapshots so their persisted
  // JSON and digest remain byte-for-byte compatible.
  schemaVersion?: "voxloom.coding-permission-snapshot.v2";
  repositoryScope?: CodingRepositoryScope;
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
  schemaVersion:
    | "voxloom.coding-task-spec.v1"
    | "voxloom.coding-task-spec.v2";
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

export function assertCodingPermissionSnapshot(
  permission: CodingPermissionSnapshot,
): void {
  const scope = permission.repositoryScope;
  if (permission.schemaVersion === undefined && scope === undefined) return;
  if (
    permission.schemaVersion !== "voxloom.coding-permission-snapshot.v2" ||
    scope === undefined
  ) {
    throw new Error("coding repository scope requires a V2 permission snapshot");
  }
  if (scope.repositories.length < 1 || scope.repositories.length > 16) {
    throw new Error("coding repository scope size is invalid");
  }
  const workspaceIds = new Set<string>();
  const bindingIds = new Set<string>();
  for (const repository of scope.repositories) {
    requireIdentity(repository.bindingId, "coding repository binding id");
    requireIdentity(repository.codingWorkspaceId, "coding repository workspace id");
    requireIdentity(repository.rootDigest, "coding repository root digest");
    if (
      !Number.isSafeInteger(repository.bindingRevision) ||
      repository.bindingRevision < 1 ||
      !Number.isSafeInteger(repository.codingWorkspaceRevision) ||
      repository.codingWorkspaceRevision < 1
    ) {
      throw new Error("coding repository scope revision is invalid");
    }
    if (
      workspaceIds.has(repository.codingWorkspaceId) ||
      bindingIds.has(repository.bindingId)
    ) {
      throw new Error("coding repository scope contains duplicate repositories");
    }
    workspaceIds.add(repository.codingWorkspaceId);
    bindingIds.add(repository.bindingId);
  }
  const defaultRepository = scope.repositories.find((repository) =>
    repository.codingWorkspaceId === scope.defaultRepositoryId
  );
  if (defaultRepository === undefined) {
    throw new Error("coding repository scope default is not selected");
  }
  if (
    defaultRepository.codingWorkspaceId !== permission.codingWorkspaceId ||
    defaultRepository.codingWorkspaceRevision !== permission.codingWorkspaceRevision ||
    defaultRepository.rootDigest !== permission.codingWorkspaceRootDigest
  ) {
    throw new Error("coding repository scope default differs from compatibility authority");
  }
  const effectiveAccess = scope.repositories.some((repository) =>
      repository.accessMode === "controlled_write"
    )
    ? "controlled_write"
    : "read_only";
  if (permission.accessMode !== effectiveAccess) {
    throw new Error("coding repository scope access differs from compatibility authority");
  }
}

export function assertCodingTaskSpec(spec: CodingTaskSpec): void {
  assertCodingPermissionSnapshot(spec.permissionSnapshot);
  const { snapshotDigest: _snapshotDigest, ...permissionContent } =
    spec.permissionSnapshot;
  if (canonicalDigest(permissionContent) !== spec.permissionSnapshot.snapshotDigest) {
    throw new Error("coding task specification permission digest mismatch");
  }
  const v2 = spec.permissionSnapshot.repositoryScope !== undefined;
  if (
    (v2 && spec.schemaVersion !== "voxloom.coding-task-spec.v2") ||
    (!v2 && spec.schemaVersion !== "voxloom.coding-task-spec.v1")
  ) {
    throw new Error("coding task specification version differs from permission scope");
  }
  if (
    spec.workspace.workspaceId !== spec.permissionSnapshot.codingWorkspaceId ||
    spec.workspace.rootDigest !== spec.permissionSnapshot.codingWorkspaceRootDigest
  ) {
    throw new Error("coding task specification workspace authority mismatch");
  }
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
  if (result.repositoryResults !== undefined) {
    requireBoundedArray(result.repositoryResults, "coding repository results");
    if (result.repositoryResults.length < 1 || result.repositoryResults.length > 16) {
      throw new Error("coding repository results size is invalid");
    }
    const repositoryIds = new Set<string>();
    for (const repository of result.repositoryResults) {
      requireIdentity(repository.repositoryId, "coding repository result id");
      if (repository.summary.length > 2_000) {
        throw new Error("coding repository result summary is invalid");
      }
      if (repositoryIds.has(repository.repositoryId)) {
        throw new Error("coding task result contains duplicate repository results");
      }
      repositoryIds.add(repository.repositoryId);
      if (repository.status !== "completed") {
        throw new Error("completed coding task result contains an incomplete repository");
      }
      if (
        typeof repository.receipt !== "object" ||
        repository.receipt === null ||
        Array.isArray(repository.receipt)
      ) {
        throw new Error("coding repository result receipt is invalid");
      }
    }
  }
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
