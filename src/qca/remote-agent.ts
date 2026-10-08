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
 * `enabled` alone. The console client under src/admin/console/client restates
 * the predicate per picker, because the client bundle boundary cannot import
 * server functions; the picker tests in tests/console-client (announcements,
 * robots, connections, installations) pin each roster, so the two cannot drift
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

/**
 * Whether an Agent's coding work runs on this machine.
 *
 * Same extension as canFrontConversation today, and deliberately a separate
 * function: their safe defaults for an unrecognised kind are opposite. Refusing
 * to let an unknown kind front a conversation is fail-closed, because the
 * Registry rejects the binding loudly at the write. Assuming an unknown kind
 * runs its coding remotely is fail-open — aerieRequired stays false, serve
 * starts without a ready executor, and the failure moves to task time, where
 * executor-router.ts rejects an identity it cannot match. So this one refuses to
 * guess. The throw shape follows executor-router.ts's own `satisfies never`.
 */
export function runsCodingLocally(
  agent: Pick<AgentDefinition, "kind">,
): boolean {
  switch (agent.kind) {
    case "local":
      return true;
    case "qca":
    case "a2a":
      return false;
    default:
      throw new Error(
        `unrecognized Agent kind ${agent.kind satisfies never as string}`,
      );
  }
}
