import type { InstallationShareSource, ShareLevel } from "../../../domain.ts";
import type { GrantItem } from "../../../grants/model.ts";
import type { TwinMonitorAction } from "./monitor-model.ts";

export interface TwinIdentity { ownerAccountId: string; organizationId: string; subjectId: string; generation: number }
export interface TwinConfig { ownerAccountId: string; agentId: string; identity: TwinIdentity; enabled: boolean; revision: number }
export type TwinKnowledgeSelection = { mode: "inherit" } | { mode: "custom"; kbRefs: string[] };
export type TwinGroupKnowledgeGrant = { items: string[]; mode?: "subset" | "follow_twin" };
export type TwinShareSelection = Pick<InstallationShareSource, "plugins" | "mcp" | "confirmations"> & {
  skills: { items: GrantItem[]; maxLevel: ShareLevel };
  /** KB refs this group may read; absent/empty means none. Missing mode is legacy subset. */
  knowledge?: TwinGroupKnowledgeGrant;
};
export type TwinShareScope = TwinShareSelection & { fingerprint: string };
export interface TwinGroup { id: string; identity: TwinIdentity; conversationId: string; name: string; enabled: boolean; replyMode: "approval" | "automatic"; hostExecutionAuthorized: boolean; selfTriggerEnabled: boolean; triggerAliases: string[]; shareScope: TwinShareScope; revision: number; instructions: string; monitorEnabled: boolean; monitorAction: TwinMonitorAction }
export interface TwinCandidateInput { conversationId: string; name: string }
export interface TwinCandidate extends TwinCandidateInput { id: string; expiresAt: number }
export interface TwinConfigInput { agentId: string; identity: TwinIdentity; enabled?: boolean }
export interface TwinGroupPatch { enabled?: boolean; replyMode?: "approval" | "automatic"; hostExecutionAuthorized?: boolean; selfTriggerEnabled?: boolean; triggerAliases?: string[]; shareScope?: TwinShareSelection; instructions?: string; monitorEnabled?: boolean; monitorAction?: TwinMonitorAction }

/** Captured by the trusted admission service, never supplied by the model or HTTP. */
export interface TwinDeliveryAuthority {
  version?: 2; twinId?: string;
  identity: TwinIdentity; conversationId: string; triggerMessageId: string; senderId: string;
  groupId: string; configRevision: number; groupRevision: number; replyMode: "approval" | "automatic";
  agentId: string; agentRevision: number; scopeFingerprint: string;
  triggerReason?: "platform_mention" | "text_alias" | "content_monitor";
  monitorAction?: TwinMonitorAction;
  evaluationId?: string;
}
export type TwinDraftStatus = "pending" | "awaiting_approval" | "sending" | "accepted" | "sent" | "rejected" | "cancelled" | "expired" | "failed" | "unknown";
export interface TwinDraft {
  kind?: "resource_notice";
  id: string; taskId: string; authority: TwinDeliveryAuthority; text: string; digest: string;
  /** Original task result SHA-256 preserved when the owner edits a draft before approving & sending. */
  sourceDigest?: string;
  revision: number; status: TwinDraftStatus; createdAt: number; updatedAt: number;
  expiresAt: number; idempotencyKey: string; receipt?: { status: "accepted" | "sent" | "failed" | "unknown"; messageId?: string; reason?: string };
}
