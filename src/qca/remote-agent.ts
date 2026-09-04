import type { AgentDefinition } from "../domain.ts";

/**
 * Whether an Agent can own a conversation. A kind:"qca" Agent delegates to a
 * remote session and has no channel of its own, so it cannot.
 *
 * Fail-closed on purpose: assertConversationFacadeAgent below is the Registry's
 * last line of defence and is written in terms of this predicate, so the
 * opposite polarity (`kind !== "qca"`) would make a future third kind frontable
 * and disarm that defence in the same edit, with nothing to signal either
 * change. tests/registry.test.ts pins it.
 *
 * Rosters that offer Agents as conversation fronts filter on this instead of on
 * `enabled` alone. The browser copy in src/admin/console-assets.ts restates the
 * predicate, because a bundle can interpolate a value but not import a
 * function; tests/console-server.test.ts pins its text, so the two cannot drift
 * in silence. Remote delegation needs none of this: IntakeRouter's
 * remote_delegate route pins a delegate without binding it to a conversation.
 */
export function canFrontConversation(
  agent: Pick<AgentDefinition, "kind">,
): boolean {
  return agent.kind === "local";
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
