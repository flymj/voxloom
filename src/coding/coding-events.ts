import type {
  CodingAttemptInput,
  CodingExecutionRun,
  CodingExecutionStatus,
  CodingPermissionSnapshot,
  CodingTaskAttempt,
  CodingTaskReference,
  CodingTaskResult,
  CodingTaskSpec,
  CodingWaitingPrompt,
  LogicalCodingTask,
} from "./task-attempt-model.ts";
import type { FinalizedPresentation } from "../channels/contracts.ts";

export type CodingChannel = "dingtalk" | "feishu" | "workbench" | "pzone" | "chat";

export type FinalizedCodingPresentation = FinalizedPresentation;

export interface CodingDeliveryRequestV1 {
  deliveryId: string;
  attemptId: string;
  resultId: string | null;
  terminalStatus: "completed" | "failed" | "waiting_user" | "cancelled" | null;
  stage: "acceptance" | "terminal";
  channel: CodingChannel;
  targetConversationId: string;
  sourceTransportMessageId: string;
  providerIdempotencyKey: string;
  presentation: FinalizedCodingPresentation;
  contentDigest: string;
  createdAt: number;
}

export interface CodingTaskAdmittedV1 {
  task: LogicalCodingTask;
  protocolVersion: 3;
  sourceTransportMessageId: string;
  sourceMessageDigest: string;
}

export interface CodingAttemptCreatedV1 {
  attempt: CodingTaskAttempt;
  permissionSnapshot: CodingPermissionSnapshot;
  taskSpec: CodingTaskSpec;
  initialInput: CodingAttemptInput;
  references: CodingTaskReference[];
  migrationGaps?: string[];
}

export interface CodingAttemptQueuedV1 {
  attemptId: string;
  availableAt: number;
}

export interface CodingWaitingReplyAcceptedV1 {
  attemptId: string;
  waitingPromptId: string;
  expectedAttemptRevision: number;
  input: CodingAttemptInput;
  answeredAt: number;
}

export interface CodingActivationResendApprovedV1 {
  attemptId: string;
  waitingPromptId: string;
  expectedAttemptRevision: number;
  approvedSourceRunId: string;
  authorityDigest: string;
  approvedAt: number;
}

export interface CodingRunStartedV1 {
  run: CodingExecutionRun;
}

export interface CodingRunTerminalObservedV1 {
  attemptId: string;
  runId: string;
  status: CodingExecutionStatus;
  terminalContentId: string;
  terminalDigest: string;
  observedAt: number;
}

export interface CodingResultPublishedV1 {
  result: CodingTaskResult;
}

export interface CodingAttemptTerminalV1 {
  attemptId: string;
  endedAt: number;
  reasonCode: string;
}

export interface CodingAttemptWaitingV1 {
  attemptId: string;
  waitingPrompt: CodingWaitingPrompt;
}

export interface CodingDeliveryRequestedV1 {
  delivery: CodingDeliveryRequestV1;
}

export interface CodingDeliveryStartedV1 {
  deliveryId: string;
  attemptNumber: number;
  startedAt: number;
  capabilitySnapshot: {
    nativeReply: boolean;
    finalizedResultCard: boolean;
    feedbackActions: boolean;
    templateRevision: string | null;
    templateDigest: string | null;
  };
}

export interface CodingDeliverySucceededV1 {
  deliveryId: string;
  providerReceipt: string;
  providerMessageId: string;
  deliveredAt: number;
}

export interface CodingDeliveryFailedV1 {
  deliveryId: string;
  classification: "transient" | "permanent";
  reasonCode: string;
  retryAt: number | null;
  failedAt: number;
}

export interface CodingDeliveryRecoveryRequestedV1 {
  deliveryId: string;
  attemptId: string;
  availableAt: number;
  reasonCode: "projection_registry_divergence" | "operator_retry";
  recoveredAt: number;
}

export interface CodingFeedbackRecordedV1 {
  feedback: {
    feedbackId: string;
    responseId: string;
    sourceInboxId: string;
    provider: CodingChannel;
    attemptId: string;
    resultId: string | null;
    deliveryId: string;
    actorId: string;
    reaction: "positive" | "negative";
    comment: {
      contentId: string;
      content: string;
      contentDigest: string;
    } | null;
    providerEventId: string;
    createdAt: number;
  };
}

export interface CodingTaskDelegatedV1 {
  taskId: string;
  attemptId: string;
  delegateAgentId: string;
  delegateDisplayName: string;
  qcaAgentId: string;
  qcaAgentVersion: number;
  qcaEnvironmentId: string;
  qcaSessionId: string;
  delegatedAt: number;
}

export interface CodingEvent<K extends string, P> {
  eventType: K;
  eventSchemaVersion: 1;
  payload: P;
}

export type CodingDomainEvent =
  | CodingEvent<"CodingTaskAdmitted", CodingTaskAdmittedV1>
  | CodingEvent<"CodingTaskDelegated", CodingTaskDelegatedV1>
  | CodingEvent<"CodingAttemptCreated", CodingAttemptCreatedV1>
  | CodingEvent<"CodingAttemptQueued", CodingAttemptQueuedV1>
  | CodingEvent<"CodingWaitingReplyAccepted", CodingWaitingReplyAcceptedV1>
  | CodingEvent<"CodingActivationResendApproved", CodingActivationResendApprovedV1>
  | CodingEvent<"AcceptanceDeliveryRequested", CodingDeliveryRequestedV1>
  | CodingEvent<"CodingRunStarted", CodingRunStartedV1>
  | CodingEvent<"CodingRunTerminalObserved", CodingRunTerminalObservedV1>
  | CodingEvent<"CodingResultPublished", CodingResultPublishedV1>
  | CodingEvent<"CodingAttemptCompleted", CodingAttemptTerminalV1>
  | CodingEvent<"CodingAttemptFailed", CodingAttemptTerminalV1>
  | CodingEvent<"CodingAttemptWaitingForUser", CodingAttemptWaitingV1>
  | CodingEvent<"CodingAttemptCancelled", CodingAttemptTerminalV1>
  | CodingEvent<"TerminalDeliveryRequested", CodingDeliveryRequestedV1>
  | CodingEvent<"CodingDeliveryStarted", CodingDeliveryStartedV1>
  | CodingEvent<"CodingDeliverySucceeded", CodingDeliverySucceededV1>
  | CodingEvent<"CodingDeliveryFailed", CodingDeliveryFailedV1>
  | CodingEvent<"CodingDeliveryRecoveryRequested", CodingDeliveryRecoveryRequestedV1>
  | CodingEvent<"CodingFeedbackRecorded", CodingFeedbackRecordedV1>;

export const CODING_EVENT_TYPES = new Set<CodingDomainEvent["eventType"]>([
  "CodingTaskAdmitted",
  "CodingTaskDelegated",
  "CodingAttemptCreated",
  "CodingAttemptQueued",
  "CodingWaitingReplyAccepted",
  "CodingActivationResendApproved",
  "AcceptanceDeliveryRequested",
  "CodingRunStarted",
  "CodingRunTerminalObserved",
  "CodingResultPublished",
  "CodingAttemptCompleted",
  "CodingAttemptFailed",
  "CodingAttemptWaitingForUser",
  "CodingAttemptCancelled",
  "TerminalDeliveryRequested",
  "CodingDeliveryStarted",
  "CodingDeliverySucceeded",
  "CodingDeliveryFailed",
  "CodingDeliveryRecoveryRequested",
  "CodingFeedbackRecorded",
]);
