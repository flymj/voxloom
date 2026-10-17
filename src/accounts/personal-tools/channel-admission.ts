/**
 * Admission for DingTalk private tasks (R7). Pure: every fact is an input. One rule applies in both isolation modes: the
 * account's task-permission row (`accountTaskPermission`, default enabled when the account has none). In
 * `dedicated_executors` mode (the operator's multi-user deployment) four technical gates also apply.
 */
import type { ChannelSender, IntakeView } from "./channel-ledger.ts";

export type IsolationMode = "shared_host" | "dedicated_executors";

export type ChannelAdmissionReason =
  | "sender_not_allowed" | "local_execution_enabled" | "console_not_isolated" | "ingress_not_isolated"
  | "dedicated_executor_required" | "dedicated_executor_unavailable" | "dedicated_executor_unverified";

export interface ChannelAdmissionInput {
  userId: string;
  /** The account's task-permission row; null/absent means no row, which is enabled by default. */
  accountTaskPermission?: boolean | null;
  intake: Pick<IntakeView, "ingressIsolated">;
  settings: { isolation: { mode: IsolationMode; localExecution: "allowed" | "disabled" } };
  /** The Console process itself resolved local execution as disabled at its own start. */
  consoleIsolated: boolean;
  isolation: { dedicated: boolean; live: boolean; boundaryVerified: boolean };
}

export type WorkbenchAdmissionReason = "workbench_agent_not_own" | "workbench_user_disabled";

export type ChannelAdmissionDecision = { allowed: true } | { allowed: false; reason: ChannelAdmissionReason };

const deny = (reason: ChannelAdmissionReason): ChannelAdmissionDecision => ({ allowed: false, reason });

/** `row`: the account has an explicit task-permission row. `default`: it has none and the default (enabled) applies. */
export function taskPermissionSource(accountTaskPermission: boolean | null | undefined): "row" | "default" {
  return accountTaskPermission === null || accountTaskPermission === undefined ? "default" : "row";
}

export function decideChannelAdmission(input: ChannelAdmissionInput): ChannelAdmissionDecision {
  const { settings, intake, isolation } = input;
  if (!(input.accountTaskPermission ?? true)) return deny("sender_not_allowed");
  if (settings.isolation.mode !== "dedicated_executors") return { allowed: true };
  if (settings.isolation.localExecution !== "disabled") return deny("local_execution_enabled");
  if (!input.consoleIsolated) return deny("console_not_isolated");
  if (!intake.ingressIsolated) return deny("ingress_not_isolated");
  if (!isolation.dedicated) return deny("dedicated_executor_required");
  if (!isolation.live) return deny("dedicated_executor_unavailable");
  if (!isolation.boundaryVerified) return deny("dedicated_executor_unverified");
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
 * as creating a task in Console「我的任务」. So only ownership and the account state matter; the DingTalk task permission and
 * the isolation gates guard bound identities, which do not exist here.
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
 * Whether the personal service must refuse the shared executor. Dedicated-executors mode always requires a dedicated one; a pool
 * file that exists but is invalid fails closed; a valid pool in `shared_host` mode must not push everyone onto dedicated ones.
 */
export function computeRequireDedicated(input: { isolationMode: IsolationMode; poolReason: string | null }): boolean {
  return input.isolationMode === "dedicated_executors" || input.poolReason !== null;
}
