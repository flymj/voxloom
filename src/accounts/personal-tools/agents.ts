import type { AgentCatalog, CatalogRow } from "../agent-catalog.ts";
import type { AccountStore, AgentGrantRef } from "../store.ts";
import type { PersonalAgentGrants, PersonalAgentView } from "./http-contract.ts";

export const personalAgentView = (row: CatalogRow): PersonalAgentView => ({
  ownerAccountId: row.ownerAccountId, agentId: row.agentId, revision: row.revision, name: row.name, access: row.pzoneAccess, serviceProfile: { ...row.serviceProfile },
  kind: row.kind, a2aCardUrl: row.kind === "a2a" ? row.a2aCardUrl : null, a2aAuth: row.a2aAuth, a2aPublished: row.a2aPublished, readOnly: row.readOnly,
  maxTaskRuntimeSeconds: row.maxTaskRuntimeSeconds,
  ...(row.kind === "a2a" && row.a2aSkills !== undefined ? { a2aSkills: [...row.a2aSkills] } : {}),
  ...(row.kind === "a2a" && row.a2aCertPin !== undefined && row.a2aCertPin !== "" ? { a2aCertPin: row.a2aCertPin } : {}),
  ...(row.kind === "a2a" && row.a2aAllowPrivate === true ? { a2aAllowPrivate: true } : {}),
  ...(row.kind === "a2a" && row.a2aPeerPublicKey !== undefined && row.a2aPeerPublicKey !== "" ? { a2aPeerPublicKey: row.a2aPeerPublicKey } : {}),
  ...(row.kind === "a2a" && row.a2aRelayUrl !== undefined && row.a2aRelayUrl !== "" ? { a2aRelayUrl: row.a2aRelayUrl } : {}),
  ...(row.kind === "a2a" && row.a2aRelayCertPin !== undefined && row.a2aRelayCertPin !== "" ? { a2aRelayCertPin: row.a2aRelayCertPin } : {}),
});

/**
 * The one definition of which Agents a signed-in person may use inside VoxLoom (Home picker, personal tasks, schedules):
 * the Agents granted to their groups, plus their own. Disabled Agents, disabled owners and unreadable registries drop out.
 * `access` (the PZone setting) is informational and never a filter; the PZone directory keeps its own list for chat.
 * Only public summaries leave: no instructions, model, skills, resources or paths.
 */
export class PersonalAgentResolver {
  #publicCache: { at: number; rows: PersonalAgentView[] } | null = null;
  constructor(
    private readonly catalog: Pick<AgentCatalog, "rowsOf" | "rows" | "get" | "knowloomKbs">,
    private readonly accounts: Pick<AccountStore, "getUser" | "agentsGrantedTo" | "groupsGrantedAgent" | "groupsOf">,
    private readonly now: () => number = Date.now,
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
    return [...own, ...granted].map(personalAgentView);
  }

  get(userId: string, ref: AgentGrantRef): PersonalAgentView | null {
    return this.list(userId).find(item => item.ownerAccountId === ref.ownerAccountId && item.agentId === ref.agentId) ?? null;
  }

  /** Owner-authorized KB refs for a resolvable Agent; never exposed through the public view. */
  knowledge(userId: string, ref: AgentGrantRef): readonly string[] | null {
    if (this.get(userId, ref) === null) return null;
    return this.catalog.knowloomKbs(ref.ownerAccountId, ref.agentId);
  }

  /**
   * Discovery-only public Agents: sanitized summaries of other accounts' enabled public Agents that the caller does not
   * already own or hold a grant for. This never turns publication into an invocation grant; callers still need `get`.
   */
  publicList(userId: string): PersonalAgentView[] {
    if (this.accounts.getUser(userId)?.enabled !== true) return [];
    const known = new Set(this.list(userId).map(item => `${item.ownerAccountId}\u0000${item.agentId}`));
    return this.discoverPublic().filter(row => !known.has(`${row.ownerAccountId}\u0000${row.agentId}`));
  }

  /**
   * Every enabled account's published Agent, for unauthenticated discovery; never an invocation grant.
   * A short TTL bounds the tenant scans an anonymous caller can trigger; publish/withdraw is visible within it.
   */
  discoverPublic(): PersonalAgentView[] {
    const at = this.now();
    if (this.#publicCache !== null && at - this.#publicCache.at < 5_000) return this.#publicCache.rows.slice();
    const rows = this.catalog.rows()
      .filter(row => row.enabled && row.kind === "local" && row.pzoneAccess === "public")
      .map(personalAgentView);
    this.#publicCache = { at, rows };
    return rows.slice();
  }

  /** A public Agent summary by stable ref, discoverable without a grant but not thereby callable. */
  getPublic(ref: AgentGrantRef): PersonalAgentView | null {
    const row = this.catalog.get(ref);
    return row !== null && row.enabled && row.kind === "local" && row.pzoneAccess === "public" ? personalAgentView(row) : null;
  }

  /** True when the enabled account itself owns the Agent (a granted or shared one does not count). */
  ownsAgent(userId: string, agentId: string): boolean {
    return this.accounts.getUser(userId)?.enabled === true && this.catalog.rowsOf(userId).some(row => row.agentId === agentId);
  }

  /** Groups an Agent the caller owns is granted to (read-only for the owner); null when the caller does not own it. */
  grantsOfOwnAgent(userId: string, agentId: string): Array<{ groupId: string; name: string }> | null {
    if (!this.ownsAgent(userId, agentId)) return null;
    return this.accounts.groupsGrantedAgent({ ownerAccountId: userId, agentId });
  }

  /**
   * Grant facts for the team editor's check, safe for any signed-in participant. `groups` is only the caller's own groups. For an Agent
   * the caller owns, `groupIds` lists every group it is granted to (the owner may already read that); for any other Agent it is the
   * intersection with the caller's groups, so membership of groups the caller is not in never leaks.
   */
  grantsFor(userId: string, refs: readonly AgentGrantRef[]): PersonalAgentGrants {
    const mine = this.accounts.groupsOf(userId);
    const usable = this.list(userId);
    const mineIds = new Set(mine.map(group => group.groupId));
    const grants = refs.map(ref => {
      const ownedByCaller = ref.ownerAccountId === userId;
      const granted = this.accounts.groupsGrantedAgent(ref).map(group => group.groupId);
      return {
        ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, ownedByCaller,
        visible: usable.some(item => item.ownerAccountId === ref.ownerAccountId && item.agentId === ref.agentId),
        groupIds: ownedByCaller ? granted : granted.filter(id => mineIds.has(id)),
      };
    });
    return { groups: mine, grants };
  }
}
