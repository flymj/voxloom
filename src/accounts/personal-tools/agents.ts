import type { AgentCatalog, CatalogRow } from "../agent-catalog.ts";
import type { AccountStore, AgentGrantRef } from "../store.ts";
import type { PersonalAgentView } from "./http-contract.ts";

const view = (row: CatalogRow): PersonalAgentView => ({
  ownerAccountId: row.ownerAccountId, agentId: row.agentId, revision: row.revision, name: row.name, access: row.pzoneAccess, serviceProfile: { ...row.serviceProfile },
  kind: row.kind, a2aCardUrl: row.kind === "a2a" ? row.a2aCardUrl : null, a2aAuth: row.a2aAuth, a2aPublished: row.a2aPublished,
  maxTaskRuntimeSeconds: row.maxTaskRuntimeSeconds,
});

/**
 * The one definition of which Agents a signed-in person may use inside VoxLoom (Home picker, personal tasks, schedules):
 * the Agents granted to their groups, plus their own. Disabled Agents, disabled owners and unreadable registries drop out.
 * `access` (the PZone setting) is informational and never a filter; the PZone directory keeps its own list for chat.
 * Only public summaries leave: no instructions, model, skills, resources or paths.
 */
export class PersonalAgentResolver {
  constructor(
    private readonly catalog: Pick<AgentCatalog, "rowsOf">,
    private readonly accounts: Pick<AccountStore, "getUser" | "agentsGrantedTo" | "groupsGrantedAgent">,
  ) {}

  list(userId: string): PersonalAgentView[] {
    if (this.accounts.getUser(userId)?.enabled !== true) return [];
    const byOwner = new Map<string, CatalogRow[]>();
    const rowsOf = (owner: string) => byOwner.get(owner) ?? byOwner.set(owner, this.catalog.rowsOf(owner)).get(owner)!;
    const own = rowsOf(userId).filter(row => row.enabled);
    const seen = new Set(own.map(row => row.agentId));
    const granted: CatalogRow[] = [];
    for (const ref of this.accounts.agentsGrantedTo(userId)) {
      const row = rowsOf(ref.ownerAccountId).find(item => item.agentId === ref.agentId);
      if (row === undefined || !row.enabled || (ref.ownerAccountId === userId && seen.has(ref.agentId))) continue;
      granted.push(row);
    }
    granted.sort((a, b) => a.name.localeCompare(b.name) || a.agentId.localeCompare(b.agentId));
    return [...own, ...granted].map(view);
  }

  get(userId: string, ref: AgentGrantRef): PersonalAgentView | null {
    return this.list(userId).find(item => item.ownerAccountId === ref.ownerAccountId && item.agentId === ref.agentId) ?? null;
  }

  /** Groups an Agent the caller owns is granted to (read-only for the owner); null when the caller does not own it. */
  grantsOfOwnAgent(userId: string, agentId: string): Array<{ groupId: string; name: string }> | null {
    if (this.accounts.getUser(userId)?.enabled !== true || !this.catalog.rowsOf(userId).some(row => row.agentId === agentId)) return null;
    return this.accounts.groupsGrantedAgent({ ownerAccountId: userId, agentId });
  }
}
