import { GRANT_PLATFORM_HOST_ID, type GrantActor, type GrantAudience, type GrantPrincipal } from "./model.ts";

export interface GrantParties { principal: GrantPrincipal; audience: GrantAudience }
export interface GrantOwnership extends GrantParties { issuedBy: GrantActor }

function sameActor(a: GrantActor, b: GrantActor): boolean {
  return a.kind === "operator" ? b.kind === "operator" : b.kind === "account" && b.accountId === a.accountId;
}

/** Create: the operator for platform installations; an account only for itself on its own installation. */
export function canIssue(actor: GrantActor, draft: GrantParties): boolean {
  if (actor.kind === "operator") return draft.audience.hostAccountId === GRANT_PLATFORM_HOST_ID;
  return draft.principal.kind === "account" && draft.principal.accountId === actor.accountId && draft.audience.hostAccountId === actor.accountId;
}

/** Suspend / resume: the operator or whoever issued the grant. */
export function canChangeStatus(actor: GrantActor, grant: GrantOwnership): boolean {
  return actor.kind === "operator" || sameActor(actor, grant.issuedBy);
}

/** Update items / policy: the issuer, or the operator on platform installations. */
export function canUpdate(actor: GrantActor, grant: GrantOwnership): boolean {
  return actor.kind === "operator" ? grant.audience.hostAccountId === GRANT_PLATFORM_HOST_ID : sameActor(actor, grant.issuedBy);
}

/** Revoke: the operator, the issuer, or the principal account (who is withdrawing its own credentials or content). */
export function canRevoke(actor: GrantActor, grant: GrantOwnership): boolean {
  if (canChangeStatus(actor, grant)) return true;
  return actor.kind === "account" && grant.principal.kind === "account" && grant.principal.accountId === actor.accountId;
}

/** True when the revoke is the principal's withdrawal rather than an operator or issuer action. */
export function isWithdrawal(actor: GrantActor, grant: GrantOwnership): boolean {
  return actor.kind === "account" && grant.principal.kind === "account" && grant.principal.accountId === actor.accountId;
}
