import type { AgentDefinition, AgentSkillRef, AgentLimits } from "../domain.ts";

// R11: no longer an Agent setting; coding tasks of the (feature-gated) pipeline always run in the background.
export type CodingExecutionMode = "background" | "foreground";

interface CodingTaskBriefBase {
  intention: string;
  steps: string[];
  deliverables: string[];
  source: "model" | "fallback";
}

export interface CodingTaskBriefV1 extends CodingTaskBriefBase {
  schemaVersion: "voxloom.coding-task-brief.v1";
}

export interface CodingTaskBriefV2 extends CodingTaskBriefBase {
  schemaVersion: "voxloom.coding-task-brief.v2";
  spoken?: string | undefined;
  assumptions: string[];
  userVisibleScope: string;
}

export type CodingTaskBrief = CodingTaskBriefV1 | CodingTaskBriefV2;

export type CodingTaskMessageKind =
  | "acceptance"
  | "completion_group"
  | "completion_direct";

export interface CodingTaskMessageEffect {
  taskId: string;
  kind: CodingTaskMessageKind;
  state: "pending" | "delivering" | "retry" | "delivered" | "failed";
  attemptCount: number;
  content: string;
  contentDigest: string;
  providerReceipt: string;
  lastError: string;
  revision: number;
  updatedAt: number;
}

export type CodingTaskStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export interface CodingPublicProjection {
  schemaVersion: "voxloom.coding-public-projection.v1";
  intention: string;
  status: CodingTaskStatus;
  summary: string;
  resumable: boolean;
}

export type CodingExecutionTier =
  | "unattended_read_only"
  | "plan_read_only"
  | "build";

export interface CodingTaskAuthoritySnapshot {
  capabilities: ["coding"];
  requiresWrite: boolean;
  // Three-tier auto-escalation lane decided at intake. build writes; the two
  // read tiers differ only in whether the Run gets repository tools. Optional
  // because persisted records predate it; consumers fall back to requiresWrite.
  executionTier?: CodingExecutionTier;
  limits: AgentLimits;
  toolCatalogDigest: string;
  knowledgeRevisions: Array<{
    bundleId: string;
    revision: number;
    releaseDigest: string;
  }>;
}

export interface CodingTaskDelegate {
  agentId: string;
  displayName: string;
  agentRevision: number;
  qcaAgentId: string;
  qcaAgentVersion: number;
  qcaEnvironmentId: string;
  qcaSessionId: string;
}

export interface CodingTaskRecord {
  taskId: string;
  installationId: string;
  sourceInboxId: string;
  connectionId: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  actorId: string;
  actorDisplayName: string;
  request: string;
  requestDigest: string;
  agentId: string;
  agentRevision: number;
  agentSnapshot: {
    // Optional for persisted tasks admitted before Agent-owned skills.
    skills?: AgentSkillRef[];
    displayName: string;
    instructions: string;
    modelId: string;
    backupModelId?: string | null;
    // Older durable snapshots omit this key; null is the execution fallback.
    thinkingEffort?: AgentDefinition["thinkingEffort"];
    // R11: no longer written; durable snapshots of earlier tasks still carry them.
    capabilityPacks?: string[];
    codingExecutionMode?: CodingExecutionMode;
    limits: AgentLimits;
    /**
     * Frozen at admission so a long-running task keeps the disclosure it was
     * authorized with even if the Agent is edited mid-flight. Part of
     * agentSnapshotDigest, so flipping it starts a fresh snapshot identity.
     */
    discloseCodePaths: boolean;
  };
  agentSnapshotDigest: string;
  codingWorkspaceId: string;
  codingWorkspaceRevision: number;
  codingWorkspaceRootDigest: string;
  authoritySnapshot: CodingTaskAuthoritySnapshot;
  executionMode: CodingExecutionMode;
  taskBrief: CodingTaskBrief;
  taskBriefDigest: string;
  messageProtocolVersion: 1 | 2;
  completionDelivery:
    | "source_stream_pending"
    | "source_stream_delivered"
    | "proactive_required";
  status: CodingTaskStatus;
  executorKind: "runtime" | "aerie" | "qca";
  executorIdentity: string;
  delegate: CodingTaskDelegate | null;
  attemptCount: number;
  revision: number;
  runtimeSessionId: string;
  parentRuntimeRunId: string;
  resumeId: string;
  childRuntimeRunIds: string[];
  integrationState: "pending" | "integrating" | "completed" | "conflict";
  resultText: string;
  errorText: string;
  notificationState: "pending" | "delivering" | "delivered" | "failed";
  publicProjection: CodingPublicProjection;
  publicProjectionDigest: string;
  admittedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
}

export type CodingTaskMutablePatch = Partial<
  Pick<
    CodingTaskRecord,
    | "attemptCount"
    | "runtimeSessionId"
    | "parentRuntimeRunId"
    | "resumeId"
    | "childRuntimeRunIds"
    | "integrationState"
    | "resultText"
    | "errorText"
    | "notificationState"
    | "publicProjection"
    | "publicProjectionDigest"
    | "completionDelivery"
    | "delegate"
    | "startedAt"
    | "completedAt"
  >
>;

export interface CodingTaskRunRecord {
  taskId: string;
  runtimeRunId: string;
  runtimeSessionId: string;
  role: "parent" | "child";
  status: string;
  receipt: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface CodingTaskEventRecord {
  taskId: string;
  sequence: number;
  eventType: string;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface CodingTaskNotificationRecord {
  taskId: string;
  state: "pending" | "delivering" | "retry" | "delivered" | "failed";
  attemptCount: number;
  targetKind: "direct" | "group";
  providerReceipt: string;
  lastError: string;
  revision: number;
  updatedAt: number;
}
