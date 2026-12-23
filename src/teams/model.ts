/**
 * Teams: people with an account on this server who can use each other's opened Agents ("team bots").
 *
 * A team is a list of accounts plus a list of Agents their owners opened to it. A team code lets a person join without anybody approving.
 * Being in a team opens nothing by itself, and an opened Agent only chats: its runs are caused by someone other than the owner, so
 * `run-restrictions.ts` keeps them away from the owner's computer, files and accounts.
 */
import { createHash, randomBytes } from "node:crypto";

export const TEAM_ROLES = ["admin", "member", "owner"] as const;
export type TeamRole = typeof TEAM_ROLES[number];

export const TEAM_CODE_PREFIX = "vxt1_";
export const TEAM_LIMITS = {
  nameMaxChars: 80, descriptionMaxChars: 200, teamsPerAccountMax: 50, membersMax: 200, botsPerMemberMax: 32,
  codeDefaultDays: 7, codeMaxDays: 30, codeDefaultUses: 20, codeMaxUses: 200,
  dailyRunsDefault: 40, dailyRunsMax: 10_000,
  /** Wrong codes one account may try in a window before it has to wait. */
  codeFailuresMax: 10, codeFailuresWindowMs: 15 * 60_000,
  teamIdPattern: "^tm_[A-Za-z0-9_-]{16}$",
  codePattern: `^${TEAM_CODE_PREFIX}[A-Za-z0-9_-]{32}$`,
} as const;

/** The distinct reasons a team call is refused with (`details.toolCode`). */
export const TEAM_REASONS = [
  "agent_not_found", "agent_not_open", "bots_full", "budget_exceeded", "code_attempts", "code_expired", "code_full", "code_invalid", "invalid_team",
  "member_not_found", "members_full", "not_team_admin", "not_team_owner", "owner_cannot_leave", "team_bot_offline", "team_bot_unavailable", "team_not_found", "teams_full",
] as const;
export type TeamReason = typeof TEAM_REASONS[number];

export class TeamError extends Error {
  constructor(readonly code: "invalid_request" | "not_found" | "not_granted" | "unavailable", readonly reason: TeamReason, message: string) {
    super(message);
    this.name = "TeamError";
  }
}

export const newTeamId = (): string => `tm_${randomBytes(12).toString("base64url")}`;
export const newCodeId = (): string => `tc_${randomBytes(9).toString("base64url")}`;
/** 192 random bits: a team code cannot be guessed. */
export const newTeamCode = (): string => `${TEAM_CODE_PREFIX}${randomBytes(24).toString("base64url")}`;
export const digestTeamCode = (code: string): string => createHash("sha256").update(`voxloom.team-code.v1\n${code}`, "utf8").digest("hex");

export interface TeamMemberView {
  accountId: string;
  name: string;
  role: TeamRole;
  joinedAt: number;
  you: boolean;
  /** Which team code this person joined with; only owners and admins see it. */
  codeId?: string;
}
export interface TeamBotView {
  ownerAccountId: string;
  ownerName: string;
  agentId: string;
  name: string;
  description: string;
  /** Requests a day from everyone but the owner. */
  dailyRuns: number;
  usedToday: number;
  /** The caller owns this Agent. */
  yours: boolean;
  /** Set for an Agent that runs on its owner's own computer; `offline` while that computer is not connected. Send it single requests (`GetTask`), no streams. */
  remote?: "online" | "offline";
}
export interface TeamView {
  teamId: string;
  name: string;
  description: string;
  createdAt: number;
  role: TeamRole;
  members: TeamMemberView[];
  bots: TeamBotView[];
}
export interface TeamCodeView {
  codeId: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
  /** `open`: someone can still join with it. */
  state: "open" | "expired" | "full";
}
/** What a person sees before joining. */
export interface TeamPreview { teamId: string; name: string; description: string; ownerName: string; memberCount: number; joined: boolean }
