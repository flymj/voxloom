import type { PersonalAgentView } from "./http-contract.ts";
import type { CallableAgent } from "./agent-calls.ts";
import { limitFactsToShare } from "../agent-capability.ts";
import { NO_SHARE_CHOICES, type ChildDelegation, type DelegatedSurface } from "./delegated-surface.ts";

type AgentKey = { ownerAccountId: string; agentId: string };
export interface DelegatedPeer { view: PersonalAgentView; delegation: ChildDelegation }

export interface DelegatedCallableDeps {
  /** The Agents the requester opens from the group-shared list, each with the live share delegation (the list's own enumeration). */
  sharedPeers: (requesterId: string) => DelegatedPeer[];
  /** The room's current roster for a member under the room's share; empty for a non-member. */
  roomPeers: (roomId: string, requesterId: string) => DelegatedPeer[];
  callableOf: (requesterId: string, view: PersonalAgentView) => CallableAgent;
}

/**
 * What a lead running under a Workbench delegation may dispatch to: exactly the Agents its requester can open directly on the same
 * surface, never the lead itself and never remote Agents. Group-shared chat: the Agents in the requester's group-shared list (the
 * requester's own Agents are not in it). Room: the room's current roster for that member. Every peer runs under the Workbench share
 * it would have if opened directly. Admin grants, the requester's own personal Agents and Agents only the lead's owner can use never
 * enter the set.
 */
export function delegatedCallableAgents(deps: DelegatedCallableDeps, requesterId: string, surface: DelegatedSurface, lead: AgentKey): CallableAgent[] {
  const peers = surface.kind === "room" ? deps.roomPeers(surface.roomId, requesterId) : deps.sharedPeers(requesterId);
  return peers.filter(({ view }) => view.kind === "local" && !(view.ownerAccountId === lead.ownerAccountId && view.agentId === lead.agentId))
    .map(({ view, delegation }) => {
      const callable = deps.callableOf(requesterId, view), card = callable.card;
      // The peer runs under its own share, so its card lists the knowledge and tools that share actually gives it.
      return { ...callable, delegation, ...(card === undefined ? {} : { card: () => limitFactsToShare(card(), delegation.shareChoices ?? NO_SHARE_CHOICES) }) };
    });
}
