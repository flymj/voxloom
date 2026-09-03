import type { AgentDefinition } from "../domain.ts";

/**
 * A kind:"qca" Agent is a capability, not a facade: it has no channel of its
 * own and must never front a conversation. Registry write paths that would
 * make an Agent a conversation facade call this before persisting.
 */
export function assertConversationFacadeAgent(
  agent: AgentDefinition,
  role: "a conversation binding" | "a connection's default Agent",
): void {
  if (agent.kind !== "qca") return;
  throw new Error(
    `a remote Agent cannot be ${role}: ${agent.agentId} delegates to ${agent.qcaAgentId} and has no channel of its own`,
  );
}
