import type { ChannelSender } from "./personal-tools/channel-ledger.ts";
import type { TaskDelegation } from "./personal-tools/team-snapshot.ts";

/** Whose credentials and permissions a run uses: plugins, claims, executor, knowledge, machines, owned resources. */
export type RunPrincipal =
  | { kind: "account"; accountId: string }
  | { kind: "host"; hostAccountId: string };

/** Who asked for the run: addressing (confirmer, delivery, session separation, follow-up matching), never permissions. */
export type RunRequester =
  | { kind: "account"; accountId: string }
  | { kind: "channel_member"; sender: ChannelSender; accountId: string | null }
  | { kind: "a2a_key"; tokenId: string }
  | { kind: "schedule"; scheduleId: string }
  | { kind: "parent_task"; requestId: string };

export interface RunAuthority { principal: RunPrincipal; requester: RunRequester; delegation: TaskDelegation | null }

/** The principal's account id. A host principal carries no personal account, so asking for one is a programming error. */
export function principalAccountId(a: RunAuthority): string {
  if (a.principal.kind !== "account") throw new Error("run_authority_principal_not_account");
  return a.principal.accountId;
}

/** The requesting account, or null when the requester has none (unbound or foreign group member, A2A key, schedule, parent task). */
export function requesterAccountId(a: RunAuthority): string | null {
  const r = a.requester;
  return r.kind === "account" || r.kind === "channel_member" ? r.accountId : null;
}

/** An account running its own task: principal and requester are the same account, no delegation. */
export function authorityForAccount(userId: string): RunAuthority {
  return { principal: { kind: "account", accountId: userId }, requester: { kind: "account", accountId: userId }, delegation: null };
}

/** Stable one-line description for tests and traces; never enters a prompt and carries no sender display names. */
export function describeAuthority(a: RunAuthority): string {
  const p = a.principal.kind === "account" ? `account:${a.principal.accountId}` : `host:${a.principal.hostAccountId}`;
  const r = a.requester;
  const q = r.kind === "account" ? `account:${r.accountId}`
    : r.kind === "channel_member" ? `channel_member:${r.sender.subjectKind}:${r.sender.subjectId}:${r.accountId ?? "unbound"}`
    : r.kind === "a2a_key" ? `a2a_key:${r.tokenId}`
    : r.kind === "schedule" ? `schedule:${r.scheduleId}`
    : `parent_task:${r.requestId}`;
  return `principal=${p} requester=${q} delegation=${a.delegation === null ? "none" : "yes"}`;
}
