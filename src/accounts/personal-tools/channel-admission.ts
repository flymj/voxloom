/**
 * The multi-user admission decision for DingTalk private tasks (design §6A.1–6A.5). Pure: every fact is an input, so the
 * decision cannot be skipped by configuration; the only way back to the old behaviour is `channelTaskAccess: "allowlist"`.
 */
import type { ChannelSender, IntakeView } from "./channel-ledger.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "./channel-ledger.ts";

export type ChannelTaskAccess = "allowlist" | "bound_users";

export type ChannelAdmissionReason =
  | "sender_not_allowed" | "local_execution_enabled" | "console_not_isolated" | "ingress_not_isolated"
  | "dedicated_executor_required" | "dedicated_executor_unavailable" | "dedicated_executor_unverified" | "task_mode_not_approved";

export interface ChannelAdmissionInput {
  userId: string;
  /** Transactional per-account grant; null/absent falls back to the legacy list. */
  accountTaskPermission?: boolean | null;
  intake: Pick<IntakeView, "hostAccountId" | "ingressIsolated">;
  settings: { channelTaskAccess: ChannelTaskAccess; channelTaskUsers: readonly string[]; localExecution: "allowed" | "disabled" };
  /** The Console process itself resolved local execution as disabled at its own start. */
  consoleIsolated: boolean;
  isolation: { dedicated: boolean; live: boolean; boundaryVerified: boolean };
  /** An administrator approval pins this installation's current Agent revision (only consulted for another account's Agent). */
  approved: boolean;
  platformOwnerId?: string;
}

export type WorkbenchAdmissionReason = "workbench_agent_not_own" | "workbench_user_disabled";

export type ChannelAdmissionDecision = { allowed: true } | { allowed: false; reason: ChannelAdmissionReason };

const deny = (reason: ChannelAdmissionReason): ChannelAdmissionDecision => ({ allowed: false, reason });

export function decideChannelAdmission(input: ChannelAdmissionInput): ChannelAdmissionDecision {
  const { settings, intake, isolation } = input;
  if (settings.channelTaskAccess !== "bound_users") {
    return (input.accountTaskPermission ?? settings.channelTaskUsers.includes(input.userId)) ? { allowed: true } : deny("sender_not_allowed");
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
 * The user a workbench intake belongs to, or null. The sender is an account the serve root derived from the sending worker; it
 * must still be the host account and the Agent's owner, and an enabled user. Nothing about it comes from DingTalk bindings.
 */
export function resolveWorkbenchSender(
  sender: ChannelSender,
  intake: Pick<IntakeView, "hostAccountId" | "agentOwnerId">,
  userEnabled: (userId: string) => boolean,
): { userId: string } | null {
  if (sender.subjectKind !== "account") return null;
  const accountId = sender.subjectId;
  if (accountId !== intake.hostAccountId || accountId !== intake.agentOwnerId || sender.corpId !== accountId || !userEnabled(accountId)) return null;
  return { userId: accountId };
}

/**
 * Workbench private tasks (design 2026-10-09): the person is already signed in and the Agent is their own, which is the same
 * as creating a task in Console「我的任务」. So only ownership and the account state matter; the DingTalk allow list and
 * the task-mode approval guard bound identities and other accounts' Agents, neither of which exists here.
 */
export function decideWorkbenchAdmission(input: {
  userId: string;
  intake: Pick<IntakeView, "hostAccountId" | "agentOwnerId">;
  userEnabled: boolean;
}): { allowed: true } | { allowed: false; reason: WorkbenchAdmissionReason } {
  const { userId, intake } = input;
  if (intake.agentOwnerId !== userId || intake.hostAccountId !== userId) return { allowed: false, reason: "workbench_agent_not_own" };
  if (!input.userEnabled) return { allowed: false, reason: "workbench_user_disabled" };
  return { allowed: true };
}

/**
 * Whether the personal service must refuse the shared executor. Bound-users mode always requires a dedicated one; a pool
 * file that exists but is invalid fails closed; a valid pool in `allowlist` mode must not push everyone onto dedicated ones.
 */
export function computeRequireDedicated(input: { channelTaskAccess: ChannelTaskAccess; poolReason: string | null }): boolean {
  return input.channelTaskAccess === "bound_users" || input.poolReason !== null;
}
