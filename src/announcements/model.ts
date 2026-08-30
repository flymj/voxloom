import type { Provider } from "../domain.ts";

export type AnnouncementStatus =
  | "draft"
  | "queued"
  | "delivering"
  | "completed"
  | "partial"
  | "failed";

export type AnnouncementTargetStatus =
  | "draft"
  | "pending"
  | "processing"
  | "retry"
  | "delivered"
  | "dead_letter";

export interface AnnouncementTargetSnapshot {
  targetId: string;
  installationId: string;
  provider: Provider;
  connectionId: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  senderId: string;
  displayName: string;
}

export interface AnnouncementTarget extends AnnouncementTargetSnapshot {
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
  targets: AnnouncementTarget[];
}

export type AnnouncementEventType =
  | "draft_created"
  | "draft_edited"
  | "confirmed"
  | "target_claimed"
  | "target_retry_scheduled"
  | "target_delivered"
  | "target_memory_retained"
  | "target_dead_lettered"
  | "target_retry_requested";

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
