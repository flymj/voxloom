import type { AgentLimits } from "../domain.ts";

export type CodingTaskStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled";

export type CodingTaskAccessMode = "read_only" | "controlled_write";

export interface CodingTaskAuthoritySnapshot {
  capabilities: ["coding"];
  accessMode: CodingTaskAccessMode;
  limits: AgentLimits;
  toolCatalogDigest: string;
  knowledgeRevisions: Array<{
    bundleId: string;
    revision: number;
    releaseDigest: string;
  }>;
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
    displayName: string;
    instructions: string;
    modelId: string;
    capabilityPacks: Array<"assistant" | "coding">;
    limits: AgentLimits;
  };
  agentSnapshotDigest: string;
  codingWorkspaceId: string;
  codingWorkspaceRevision: number;
  codingWorkspaceRootDigest: string;
  accessMode: CodingTaskAccessMode;
  authoritySnapshot: CodingTaskAuthoritySnapshot;
  status: CodingTaskStatus;
  attemptCount: number;
  revision: number;
  runtimeSessionId: string;
  parentRuntimeRunId: string;
  childRuntimeRunIds: string[];
  integrationState: "pending" | "integrating" | "completed" | "conflict";
  resultText: string;
  errorText: string;
  notificationState: "pending" | "delivering" | "delivered" | "failed";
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
    | "childRuntimeRunIds"
    | "integrationState"
    | "resultText"
    | "errorText"
    | "notificationState"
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
