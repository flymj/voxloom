/**
 * Read-only view of every enabled account's Agent teams (design 2026-10-08 §2.2), in the pattern of AgentCatalog: tenant
 * registries are opened read-only per lookup. Reads are cached for a few seconds so a run start and its agent_call
 * operations do not reopen the file each time; a failed read (unreadable or not-yet-migrated registry) is never cached.
 */
import { tenantRegistryFile } from "../chat/directory.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { AgentTeam } from "../domain.ts";
import { Registry } from "../storage/registry.ts";
import { rosterSummary } from "./agent-capability.ts";
import { memberOf, type TeamRole, type TeamSnapshot, type TeamSnapshotMember } from "./personal-tools/team-snapshot.ts";
import type { AccountStore, AgentGrantRef } from "./store.ts";

export const TEAM_CACHE_TTL_MS = 5_000;

export class TeamResolver {
  readonly #cache = new Map<string, { at: number; teams: AgentTeam[] }>();
  constructor(
    private readonly paths: VoxLoomPaths,
    private readonly accounts: Pick<AccountStore, "listUsers" | "getUser">,
    private readonly now: () => number = Date.now,
  ) {}

  /** Every team of one enabled account (enabled or not); nothing when the account is disabled, unknown or unreadable. */
  teamsOf(ownerAccountId: string): AgentTeam[] {
    const hit = this.#cache.get(ownerAccountId);
    if (hit !== undefined && this.now() - hit.at < TEAM_CACHE_TTL_MS) return hit.teams;
    if (this.accounts.getUser(ownerAccountId)?.enabled !== true) return [];
    let registry: Registry | null = null;
    try {
      const file = tenantRegistryFile(this.paths, ownerAccountId);
      registry = file === null ? null : Registry.openReadOnly(file);
      if (registry === null) return [];
      const teams = registry.listTeams();
      this.#cache.set(ownerAccountId, { at: this.now(), teams });
      return teams;
    } catch { return []; }
    finally { registry?.close(); }
  }

  /**
   * Every team of one account read afresh, bypassing the cache. Unlike {@link teamsOf} a failed read THROWS, so admission can
   * tell "the lookup failed" (service unavailable) from "there are no teams" (an ordinary Agent task).
   */
  teamsOfFresh(ownerAccountId: string): AgentTeam[] {
    if (this.accounts.getUser(ownerAccountId)?.enabled !== true) throw new Error("team_owner_unavailable");
    const file = tenantRegistryFile(this.paths, ownerAccountId);
    if (file === null) return [];
    // The file exists but cannot be read (locked, corrupt, not yet migrated): a failure, not an empty team list.
    const registry = Registry.openReadOnly(file) ?? (() => { throw new Error("team_registry_unreadable"); })();
    try {
      const teams = registry.listTeams();
      this.#cache.set(ownerAccountId, { at: this.now(), teams });
      return teams;
    } finally { registry.close(); }
  }

  /** The first enabled team this Agent coordinates (creation order), or null. Cached; a failed read is "none" (use coordinatedEnabledTeams to tell them apart). */
  coordinatorTeam(ownerAccountId: string, agentId: string): AgentTeam | null {
    return this.teamsOf(ownerAccountId).find(team => team.enabled && team.coordinator.ownerAccountId === ownerAccountId && team.coordinator.agentId === agentId) ?? null;
  }

  /** Enabled teams in which this Agent is a member (the team may belong to any account). */
  memberTeams(ref: AgentGrantRef): AgentTeam[] {
    return this.accounts.listUsers().flatMap(user => this.teamsOf(user.userId))
      .filter(team => team.enabled && team.members.some(member => member.ref.ownerAccountId === ref.ownerAccountId && member.ref.agentId === ref.agentId));
  }

  /** Fresh read of the enabled teams this owner's Agent coordinates (creation order); throws when the read fails. */
  coordinatedEnabledTeams(ownerAccountId: string, agentId: string): AgentTeam[] {
    return this.teamsOfFresh(ownerAccountId)
      .filter(team => team.enabled && team.coordinator.ownerAccountId === ownerAccountId && team.coordinator.agentId === agentId);
  }
}

const sameRef = (a: AgentGrantRef, b: AgentGrantRef): boolean => a.ownerAccountId === b.ownerAccountId && a.agentId === b.agentId;

/**
 * Narrows what `parent` may agent_call, from the task's frozen team snapshot (design 2026-10-10 §4.3). `available` is already
 * the initiator's usable set. Team member rows carry the team role and division of work; the summary keeps the Agent's own
 * capability apart from the team duty (an inherited duty shows only the capability). Without a team the set is unchanged: a
 * team member's ordinary task no longer inherits restrictions from teams it belongs to (design §8).
 */
export function narrowCallables<T extends { ownerAccountId: string; agentId: string; summary: string }>(
  available: T[], parent: { ref: AgentGrantRef; team: TeamSnapshot | null; role: TeamRole | null },
): Array<T & { role?: string; whenToCall?: string; expectedOutputs?: string; suggestedWaitSeconds?: number | null }> {
  const { team, role } = parent;
  if (team === null || role === null) return available;
  const annotate = (row: T, member: TeamSnapshotMember) => ({ ...row, summary: rosterSummary({ capability: row.summary, brief: member.brief }), role: member.role,
    whenToCall: member.whenToCall, expectedOutputs: member.expectedOutputs, suggestedWaitSeconds: member.suggestedWaitSeconds });
  const members = (except?: AgentGrantRef) => team.members.flatMap(member => {
    if (except !== undefined && sameRef(member.ref, except)) return [];
    const row = available.find(agent => sameRef(agent, member.ref));
    return row === undefined ? [] : [annotate(row, member)];
  });
  switch (role) {
    case "coordinator":
      if (team.policy.restrictCalls) return members();
      return available.map(row => { const member = memberOf(team, row); return member === undefined ? row : annotate(row, member); });
    case "member": return team.policy.allowMemberToMember ? members(parent.ref) : [];
    case "collaborator": return [];
  }
}
