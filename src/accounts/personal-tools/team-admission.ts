/**
 * Team resolution at admission (design 2026-10-10 §4.1), separate from the Console wiring so it can be tested on its own.
 * Reads are fresh (the 5 s cache is bypassed) and a failed read is `team_unavailable`, never "no team". An explicit reference
 * that cannot be honoured is rejected and never downgraded to an ordinary task.
 */
import { featureEnabled } from "../../config/features.ts";
import type { AgentTeam } from "../../domain.ts";
import { PersonalControlError } from "./control-validation.ts";
import type { PersonalAgentView } from "./http-contract.ts";
import { buildTeamSnapshot, type TeamSnapshot } from "./team-snapshot.ts";
import { publicCapabilitySummary } from "../agent-capability.ts";

export interface TeamAdmissionDeps {
  /** Fresh reads; both throw when the registry cannot be read. */
  teamsOfFresh(ownerAccountId: string): AgentTeam[];
  coordinatedEnabledTeams(ownerAccountId: string, agentId: string): AgentTeam[];
  /** The Agents the initiator may use right now (own plus granted, enabled). */
  usableAgents(userId: string): PersonalAgentView[];
  /** Structured facts of an initiator-owned member; best effort, absent when unknown. */
  factsOf?(view: PersonalAgentView): { capabilities: string[]; skills: string[] } | undefined;
}

export function resolveAdmissionTeam(deps: TeamAdmissionDeps, userId: string, agent: { ownerAccountId: string; agentId: string },
  ref: { teamId: string; revision: number } | undefined): TeamSnapshot | null {
  const unavailable = (detail: string) => new PersonalControlError("team_unavailable", detail);
  // Teams are not part of this build: an ordinary run proceeds, an explicit team reference is refused.
  if (!featureEnabled("teams")) {
    if (ref !== undefined) throw unavailable("feature_disabled: teams");
    return null;
  }
  let team: AgentTeam | null;
  try {
    if (ref !== undefined) {
      const found = deps.teamsOfFresh(userId).find(item => item.teamId === ref.teamId);
      if (found === undefined) throw unavailable("team not found");
      if (!found.enabled) throw unavailable("team disabled");
      if (found.revision !== ref.revision) throw unavailable("team revision is stale");
      if (found.coordinator.ownerAccountId !== agent.ownerAccountId || found.coordinator.agentId !== agent.agentId) throw unavailable("agent is not the coordinator");
      team = found;
    } else if (agent.ownerAccountId !== userId) {
      team = null; // a shared Agent never loads its owner's private teams
    } else {
      const candidates = deps.coordinatedEnabledTeams(userId, agent.agentId);
      if (candidates.length > 1) throw new PersonalControlError("team_selection_required");
      team = candidates[0] ?? null;
    }
  } catch (error) {
    throw error instanceof PersonalControlError ? error : unavailable("team lookup failed");
  }
  if (team === null) return null;
  const usable = deps.usableAgents(userId);
  return buildTeamSnapshot(team, member => {
    const view = usable.find(item => item.ownerAccountId === member.ownerAccountId && item.agentId === member.agentId);
    if (view === undefined) return null;
    // Structured facts only for the initiator's own members (cross-account members keep the public directory boundary).
    const facts = view.ownerAccountId === userId && view.kind === "local" ? safeFacts(deps, view) : undefined;
    return { agentRevision: view.revision, name: view.name, capability: publicCapabilitySummary(view.serviceProfile), facts };
  });
}

function safeFacts(deps: TeamAdmissionDeps, view: PersonalAgentView): { capabilities: string[]; skills: string[] } | undefined {
  try { return deps.factsOf?.(view); } catch { return undefined; }
}
