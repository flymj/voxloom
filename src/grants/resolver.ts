import { principalAccountId, type RunAuthority } from "../accounts/run-authority.ts";
import type { CapabilityGrant, GrantActor, GrantFamily } from "./model.ts";
import type { GrantStore } from "./store.ts";

export interface GrantRunContext { installationId: string; hostAccountId: string; bindingEpoch: number }
export interface GrantResolverDeps { accountEnabled(accountId: string): boolean }

/** Read-only view of the grants that apply to one run. It never changes the RunAuthority it is given. */
export class GrantResolver {
  constructor(private readonly store: GrantStore, private readonly deps: GrantResolverDeps) {}

  forRun(_authority: RunAuthority, context: GrantRunContext | null, family: GrantFamily): CapabilityGrant[] {
    if (context === null) return [];
    return this.store.list({ family, status: "active", audience: { kind: "installation_members", hostAccountId: context.hostAccountId, ref: context.installationId } })
      .filter((g) => g.audience.bindingEpoch === null || g.audience.bindingEpoch === context.bindingEpoch)
      .filter((g) => g.principal.kind === "platform" || this.deps.accountEnabled(g.principal.accountId));
  }

  actorFromAuthority(authority: RunAuthority): GrantActor {
    return { kind: "account", accountId: principalAccountId(authority) };
  }
}
