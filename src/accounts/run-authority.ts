import type { ChannelSender } from "./personal-tools/channel-ledger.ts";

/** Whose credentials and permissions a run uses: plugins, claims, executor, knowledge, machines, owned resources. */
export type RunPrincipal =
  | { kind: "account"; accountId: string }
  | { kind: "host"; hostAccountId: string };

/** Who asked for the run: addressing (confirmer, delivery, session separation, follow-up matching), never permissions. */
export type RunRequester =
  | { kind: "account"; accountId: string }
  | { kind: "channel_member"; sender: ChannelSender; accountId: string | null }
  | { kind: "twin_member"; organizationId: string; openDingTalkId: string; accountId: string | null; displayName?: string }
  | { kind: "a2a_key"; tokenId: string }
  | { kind: "schedule"; scheduleId: string }
  | { kind: "parent_task"; requestId: string };

export interface RunAuthority { principal: RunPrincipal; requester: RunRequester }

/** The principal's account id. A host principal carries no personal account, so asking for one is a programming error. */
export function principalAccountId(a: RunAuthority): string {
  if (a.principal.kind !== "account") throw new Error("run_authority_principal_not_account");
  return a.principal.accountId;
}

/** The requesting account, or null when the requester has none (unbound or foreign group member, A2A key, schedule, parent task). */
export function requesterAccountId(a: RunAuthority): string | null {
  const r = a.requester;
  return r.kind === "account" || r.kind === "channel_member" || r.kind === "twin_member" ? r.accountId : null;
}

/** An account running its own task: principal and requester are the same account. */
export function authorityForAccount(userId: string): RunAuthority {
  return { principal: { kind: "account", accountId: userId }, requester: { kind: "account", accountId: userId } };
}

/** Stable one-line description for tests and traces; never enters a prompt and carries no sender display names. */
export function describeAuthority(a: RunAuthority): string {
  const p = a.principal.kind === "account" ? `account:${a.principal.accountId}` : `host:${a.principal.hostAccountId}`;
  const r = a.requester;
  const q = r.kind === "account" ? `account:${r.accountId}`
    : r.kind === "channel_member" ? `channel_member:${r.sender.subjectKind}:${r.sender.subjectId}:${r.accountId ?? "unbound"}`
    : r.kind === "twin_member" ? `twin_member:${r.organizationId}:${r.openDingTalkId}:${r.accountId ?? "unbound"}`
    : r.kind === "a2a_key" ? `a2a_key:${r.tokenId}`
    : r.kind === "schedule" ? `schedule:${r.scheduleId}`
    : `parent_task:${r.requestId}`;
  return `principal=${p} requester=${q}`;
}

export interface RequesterDetail { kind: RunRequester["kind"]; subject_kind?: string; subject_id?: string; account_id?: string; organization_id?: string }
export interface AuthorityDetail {
  principal: { kind: RunPrincipal["kind"]; account_id: string };
  requester: RequesterDetail;
}
/** Ids only, never display names or tokens: the persisted/traced form of a requester. */
export function requesterDetail(r: RunRequester): RequesterDetail {
  return r.kind === "account" ? { kind: r.kind, account_id: r.accountId }
    : r.kind === "channel_member" ? { kind: r.kind, subject_kind: r.sender.subjectKind, subject_id: r.sender.subjectId, ...(r.accountId === null ? {} : { account_id: r.accountId }) }
    : r.kind === "twin_member" ? { kind: r.kind, subject_kind: "open_dingtalk_id", subject_id: r.openDingTalkId, organization_id: r.organizationId, ...(r.accountId === null ? {} : { account_id: r.accountId }) }
    : r.kind === "a2a_key" ? { kind: r.kind, subject_kind: "token", subject_id: r.tokenId }
    : r.kind === "schedule" ? { kind: r.kind, subject_kind: "schedule", subject_id: r.scheduleId }
    : { kind: r.kind, subject_kind: "task", subject_id: r.requestId };
}
/** The `authority.resolved` trace detail: who the run acts as and who asked. Shared layers (MCP, plugins) trace their own calls with `tool.route`. */
export function authorityDetail(a: RunAuthority): AuthorityDetail {
  const principalId = a.principal.kind === "account" ? a.principal.accountId : a.principal.hostAccountId;
  return {
    principal: { kind: a.principal.kind, account_id: principalId },
    requester: requesterDetail(a.requester),
  };
}
