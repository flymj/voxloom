/**
 * The multi-user admission decision for DingTalk private tasks (design §6A.1–6A.5). Pure: every fact is an input, so the
 * decision cannot be skipped by configuration; the only way back to the old behaviour is `channelTaskAccess: "allowlist"`.
 */
import type { IntakeView } from "./channel-ledger.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "./channel-ledger.ts";

export type ChannelTaskAccess = "allowlist" | "bound_users";

export type ChannelAdmissionReason =
  | "sender_not_allowed" | "local_execution_enabled" | "console_not_isolated" | "ingress_not_isolated"
  | "dedicated_executor_required" | "dedicated_executor_unavailable" | "dedicated_executor_unverified" | "task_mode_not_approved";

export interface ChannelAdmissionInput {
  userId: string;
  intake: Pick<IntakeView, "hostAccountId" | "ingressIsolated">;
  settings: { channelTaskAccess: ChannelTaskAccess; channelTaskUsers: readonly string[]; localExecution: "allowed" | "disabled" };
  /** The Console process itself resolved local execution as disabled at its own start. */
  consoleIsolated: boolean;
  isolation: { dedicated: boolean; live: boolean; boundaryVerified: boolean };
  /** An administrator approval pins this installation's current Agent revision (only consulted for another account's Agent). */
  approved: boolean;
  platformOwnerId?: string;
}

export type ChannelAdmissionDecision = { allowed: true } | { allowed: false; reason: ChannelAdmissionReason };

const deny = (reason: ChannelAdmissionReason): ChannelAdmissionDecision => ({ allowed: false, reason });

export function decideChannelAdmission(input: ChannelAdmissionInput): ChannelAdmissionDecision {
  const { settings, intake, isolation } = input;
  if (settings.channelTaskAccess !== "bound_users") {
    return settings.channelTaskUsers.includes(input.userId) ? { allowed: true } : deny("sender_not_allowed");
  }
  if (settings.localExecution !== "disabled") return deny("local_execution_enabled");
  if (!input.consoleIsolated) return deny("console_not_isolated");
  if (!intake.ingressIsolated) return deny("ingress_not_isolated");
  if (!isolation.dedicated) return deny("dedicated_executor_required");
  if (!isolation.live) return deny("dedicated_executor_unavailable");
  if (!isolation.boundaryVerified) return deny("dedicated_executor_unverified");
  const own = intake.hostAccountId === (input.platformOwnerId ?? PLATFORM_OWNER_ACCOUNT_ID) || intake.hostAccountId === input.userId;
  if (!own && !input.approved) return deny("task_mode_not_approved");
  return { allowed: true };
}

/**
 * Whether the personal service must refuse the shared executor. Bound-users mode always requires a dedicated one; a pool
 * file that exists but is invalid fails closed; a valid pool in `allowlist` mode must not push everyone onto dedicated ones.
 */
export function computeRequireDedicated(input: { channelTaskAccess: ChannelTaskAccess; poolReason: string | null }): boolean {
  return input.channelTaskAccess === "bound_users" || input.poolReason !== null;
}
