import type { InstallationShareSource, ShareLevel } from "../../../domain.ts";
import type { GrantItem } from "../../../grants/model.ts";

export interface TwinIdentity { ownerAccountId: string; organizationId: string; subjectId: string; generation: number }
export interface TwinConfig { ownerAccountId: string; agentId: string; identity: TwinIdentity; enabled: boolean; revision: number }
export type TwinShareSelection = Pick<InstallationShareSource, "plugins" | "mcp" | "confirmations"> & {
  skills: { items: GrantItem[]; maxLevel: ShareLevel };
};
export type TwinShareScope = TwinShareSelection & { fingerprint: string };
export interface TwinGroup { id: string; identity: TwinIdentity; conversationId: string; name: string; enabled: boolean; replyMode: "approval" | "automatic"; shareScope: TwinShareScope; revision: number }
export interface TwinCandidateInput { conversationId: string; name: string }
export interface TwinCandidate extends TwinCandidateInput { id: string; expiresAt: number }
export interface TwinConfigInput { agentId: string; identity: TwinIdentity; enabled?: boolean }
export interface TwinGroupPatch { enabled?: boolean; replyMode?: "approval" | "automatic"; shareScope?: TwinShareSelection }
