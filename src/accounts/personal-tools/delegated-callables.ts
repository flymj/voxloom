import type { PersonalAgentView } from "./http-contract.ts";
import type { CallableAgent } from "./agent-calls.ts";
import { limitFactsToShare } from "../agent-capability.ts";
import { NO_SHARE_CHOICES, type ChildDelegation, type ConsultTarget, type DelegatedSurface } from "./delegated-surface.ts";

type AgentKey = { ownerAccountId: string; agentId: string };
export interface DelegatedPeer { view: PersonalAgentView; delegation: ChildDelegation }

export interface ConsultPeer { view: PersonalAgentView; consult: ConsultTarget }

export interface DelegatedCallableDeps {
  /** The Agents the requester opens from the group-shared list, each with the live share delegation (the list's own enumeration). */
  sharedPeers: (requesterId: string) => DelegatedPeer[];
  /** The room's current roster for a member under the room's share; empty for a non-member. */
  roomPeers: (roomId: string, requesterId: string) => DelegatedPeer[];
  callableOf: (requesterId: string, view: PersonalAgentView) => CallableAgent;
  /** The requester's own Agents the requester has agreed this shared lead may consult, read live from the consent. */
  consultPeers?: (requesterId: string, lead: AgentKey) => ConsultPeer[];
}

/**
 * What a lead running under a Workbench delegation may dispatch to: exactly the Agents its requester can open directly on the same
 * surface, never the lead itself and never remote Agents. Group-shared chat: the Agents in the requester's group-shared list (the
 * requester's own Agents are not in it, but see below). Room: the room's current roster for that member. Every peer runs under the Workbench share
 * it would have if opened directly. Admin grants and Agents only the lead's owner can use never enter the set. The requester's own
 * Agents enter it only on the group-shared surface, for the shared Agent the requester opened, and only the ones the requester has
 * agreed it may consult.
 */
export function delegatedCallableAgents(deps: DelegatedCallableDeps, requesterId: string, surface: DelegatedSurface, lead: AgentKey): CallableAgent[] {
  const peers = surface.kind === "room" ? deps.roomPeers(surface.roomId, requesterId) : deps.sharedPeers(requesterId);
  // Only the shared Agent the requester opened, in the requester's own request, ever sees the requester's own Agents.
  const consulted: CallableAgent[] = surface.kind !== "shared" || surface.nested === true || deps.consultPeers === undefined ? []
    : deps.consultPeers(requesterId, lead).filter(({ view }) => view.kind === "local" && view.ownerAccountId === requesterId)
      .map(({ view, consult }) => ({ ...deps.callableOf(requesterId, view), consult }));
  const shared = peers.filter(({ view }) => view.kind === "local" && !(view.ownerAccountId === lead.ownerAccountId && view.agentId === lead.agentId))
    .map(({ view, delegation }) => {
      const callable = deps.callableOf(requesterId, view), card = callable.card;
      // The peer runs under its own share, so its card lists the knowledge and tools that share actually gives it.
      return { ...callable, delegation, ...(card === undefined ? {} : { card: () => limitFactsToShare(card(), delegation.shareChoices ?? NO_SHARE_CHOICES) }) };
    });
  return [...shared, ...consulted];
}
