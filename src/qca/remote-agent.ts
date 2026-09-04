import type { AgentDefinition } from "../domain.ts";

/**
 * A kind:"qca" Agent is a capability, not a facade: it has no channel of its
 * own, so it can never front a conversation.
 *
 * Every roster that offers Agents as conversation fronts filters on this, not
 * only on `enabled`. Offering one anyway is not a harmless extra entry: acting
 * on the offer reaches a Registry binding write, which
 * assertConversationFacadeAgent rejects, and the request that triggered it is
 * retried to exhaustion and dropped with no reply. Remote delegation has its
 * own route — IntakeRouter's remote_delegate — which pins a delegate without
 * binding it to any conversation.
 */
export function canFrontConversation(
  agent: Pick<AgentDefinition, "kind">,
): boolean {
  return agent.kind !== "qca";
}

/**
 * The Registry's last line of defence for the rule above. Write paths that would
 * make an Agent a conversation facade call this before persisting.
 */
export function assertConversationFacadeAgent(
  agent: AgentDefinition,
  role: "a conversation binding" | "a connection's default Agent",
): void {
  if (canFrontConversation(agent)) return;
  throw new Error(
    `a remote Agent cannot be ${role}: ${agent.agentId} delegates to ${agent.qcaAgentId} and has no channel of its own`,
  );
}
