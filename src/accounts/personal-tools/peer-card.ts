/**
 * The peer card of one directory row as a given viewer may see it. The host supplies how a definition is loaded and how an owner
 * is named; the derived facts come from that definition's skills, knowledge bases and MCP servers, never its instructions.
 */
import { peerCardOf, peerFactsOf, type AgentPeerCard, type PeerFactsDefinition } from "../agent-capability.ts";
import type { PersonalAgentView } from "./http-contract.ts";

export interface PeerCardHost {
  loadDefinition(ref: { ownerAccountId: string; agentId: string }): PeerFactsDefinition | null;
  ownerDisplayName(ownerAccountId: string): string;
}

export function peerCardOfView(host: PeerCardHost, viewerId: string, view: PersonalAgentView): AgentPeerCard {
  const definition = view.kind === "local" ? host.loadDefinition({ ownerAccountId: view.ownerAccountId, agentId: view.agentId }) : null;
  return peerCardOf({ ownerAccountId: view.ownerAccountId, agentId: view.agentId, name: view.name, kind: view.kind, serviceProfile: view.serviceProfile,
    maxTaskRuntimeSeconds: view.maxTaskRuntimeSeconds, facts: definition === null ? undefined : peerFactsOf(definition) },
  { ownerDisplayName: host.ownerDisplayName(view.ownerAccountId), viewer: viewerId === view.ownerAccountId ? "owner" : "other" });
}
