import type { Provider } from "../domain.ts";
import type { ANNOUNCEMENT_EVENT_TYPES } from "./schema.ts";

export type AnnouncementStatus =
  | "draft"
  | "queued"
  | "delivering"
  | "completed"
  | "partial"
  | "failed"
  | "expired"
  | "cancelled";

export type AnnouncementTargetStatus =
  | "draft"
  | "pending"
  | "processing"
  | "retry"
  | "delivered"
  | "dead_letter";

/** `memory_digest` (M5): the daily group-memory digest, created through the memory outbox. */
export type AnnouncementOrigin = "operator" | "agent_request" | "memory_digest";

/** A conversation installation: the pre-existing announcement target. */
export interface ConversationTargetSnapshot {
  kind?: "conversation";
  targetId: string;
  installationId: string;
  provider: Provider;
  connectionId: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  senderId: string;
  displayName: string;
}

/** A DingTalk custom robot bound to the announcing Agent (a peer of a conversation). */
export interface RobotTargetSnapshot {
  kind: "robot";
  targetId: string;
  bindingId: string;
  robotId: string;
  displayName: string;
}

export type AnnouncementTargetSnapshot = ConversationTargetSnapshot | RobotTargetSnapshot;

export function isRobotTarget(target: { kind?: string }): target is RobotTargetSnapshot {
  return target.kind === "robot";
}

export function destinationKey(target: AnnouncementTargetSnapshot): string {
  return isRobotTarget(target) ? `robot:${target.robotId}` : `installation:${target.installationId}`;
}

interface TargetDeliveryState {
  ordinal: number;
  status: AnnouncementTargetStatus;
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  availableAt: number;
  providerMessageId: string;
  lastError: string;
  deliveredAt: number | null;
  memoryRetained: boolean;
  updatedAt: number;
}

export type AnnouncementTarget =
  | (ConversationTargetSnapshot & { kind: "conversation" } & TargetDeliveryState)
  | (RobotTargetSnapshot & TargetDeliveryState);

export interface AnnouncementLink {
  title: string;
  url: string;
}

export interface AnnouncementRequest {
  installationId: string;
  senderId: string;
  displayName: string;
  sourceKind: "conversation" | "coding_task";
  sourceId: string;
  sourceRunId: string;
  intentAnchor: "robot_name" | "push_verb" | "owner" | "none";
  confirmCode: string;
  expiresAt: number | null;
}

export interface AgentAnnouncement {
  announcementId: string;
  agentId: string;
  agentRevision: number;
  agentDisplayName: string;
  prompt: string;
  body: string;
  status: AnnouncementStatus;
  revision: number;
  targetCount: number;
  deliveredCount: number;
  failedCount: number;
  createdAt: number;
  confirmedAt: number | null;
  updatedAt: number;
  origin: AnnouncementOrigin;
  /** Robot card/notification title; empty for operator conversation announcements. */
  title: string;
  links: AnnouncementLink[];
  /** Present only for origin=agent_request. */
  request: AnnouncementRequest | null;
  targets: AnnouncementTarget[];
}

export type AnnouncementEventType = typeof ANNOUNCEMENT_EVENT_TYPES[number];

export interface AnnouncementEvent {
  sequence: number;
  eventId: string;
  commandId: string;
  announcementId: string;
  targetId: string | null;
  type: AnnouncementEventType;
  payload: Record<string, unknown>;
  occurredAt: number;
}

export interface ClaimedAnnouncementDelivery {
  announcement: AgentAnnouncement;
  target: AnnouncementTarget;
}
