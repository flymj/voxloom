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

  /** The first enabled team this Agent coordinates (creation order), or null. */
  coordinatorTeam(ownerAccountId: string, agentId: string): AgentTeam | null {
    return this.teamsOf(ownerAccountId).find(team => team.enabled && team.coordinator.ownerAccountId === ownerAccountId && team.coordinator.agentId === agentId) ?? null;
  }

  /** Enabled teams in which this Agent is a member (the team may belong to any account). */
  memberTeams(ref: AgentGrantRef): AgentTeam[] {
    return this.accounts.listUsers().flatMap(user => this.teamsOf(user.userId))
      .filter(team => team.enabled && team.members.some(member => member.ref.ownerAccountId === ref.ownerAccountId && member.ref.agentId === ref.agentId));
  }
}

type TeamLookup = Pick<TeamResolver, "coordinatorTeam" | "memberTeams">;
const sameRef = (a: AgentGrantRef, b: AgentGrantRef): boolean => a.ownerAccountId === b.ownerAccountId && a.agentId === b.agentId;

/**
 * Narrows what `parent` may agent_call (design §2.2). `available` is already the initiator's usable set, so a restricted
 * coordinator gets members ∩ available; an unrestricted one keeps `available`. In both cases team member rows carry the
 * team role and division of work. A member of a team that forbids member-to-member calls loses that team's other members
 * and its coordinator; anyone else is unchanged.
 */
export function narrowCallables<T extends { ownerAccountId: string; agentId: string; summary: string }>(
  available: T[], parent: AgentGrantRef, teams: TeamLookup,
): Array<T & { role?: string; whenToCall?: string; expectedOutputs?: string; suggestedWaitSeconds?: number | null }> {
  const team = teams.coordinatorTeam(parent.ownerAccountId, parent.agentId);
  // Every team member row carries the team's division of work; the summary keeps the Agent's own capability apart from the team duty.
  const annotate = (row: T, member: AgentTeam["members"][number]) => ({ ...row, summary: rosterSummary({ capability: row.summary, brief: member.brief }), role: member.role,
    whenToCall: member.whenToCall, expectedOutputs: member.expectedOutputs, suggestedWaitSeconds: member.suggestedWaitSeconds });
  if (team !== null && team.policy.restrictCalls) {
    return team.members.flatMap(member => {
      const row = available.find(agent => sameRef(agent, member.ref));
      return row === undefined ? [] : [annotate(row, member)];
    });
  }
  const annotated = team === null ? available : available.map(row => {
    const member = team.members.find(item => sameRef(row, item.ref));
    return member === undefined ? row : annotate(row, member);
  });
  const blocked = teams.memberTeams(parent).filter(item => !item.policy.allowMemberToMember);
  if (blocked.length === 0) return annotated;
  return annotated.filter(agent => !blocked.some(item => sameRef(agent, item.coordinator) || item.members.some(member => sameRef(agent, member.ref) && !sameRef(member.ref, parent))));
}
