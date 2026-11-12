// Standalone (no imports) so the Console bundle can share the limits with domain.ts without pulling in the wire protocol.
/**
 * Hard ceilings of the controlled call graph (see the collaboration design §7). Enforced by the parent only. The limits a
 * deployment actually applies are the administrator setting (`agentCallLimits`, default {@link DEFAULT_AGENT_CALL_LIMITS})
 * and a team's own policy, whichever is lowest; see {@link effectiveCallLimits}.
 */
export const AGENT_CALL_LIMITS = Object.freeze({
  /** Ceiling of the depth. Root tasks have depth 0; a call from depth d creates a child at d+1, refused once d+1 would exceed the effective depth. */
  maxDepth: 4,
  /** Ceiling of the direct child calls one task may create (reworks and follow-ups included). */
  maxChildrenPerTask: 12,
  /** Tasks in one chain, the root included. */
  maxChainTasks: 12,
  /** Default and ceiling of one blocking wait; the parent's own deadline always wins. */
  defaultWaitSeconds: 120,
  maxWaitSeconds: 600,
  /** Bounds of the text the model may send and the text it gets back. */
  /** Unsettled detached children per lead conversation; a fifth is refused. */
  maxDetachedPerConversation: 4,
  /** Detached children one original request (its whole chain, follow-up turns included) may create, and so the follow-up turns it can cause. */
  maxDetachedPerChain: 8,
  /** Follow-up turns one original request may cause in total (every delivered system follow-up counts, a re-delivery after send_input included). */
  maxFollowupTurnsPerChain: 8,
  /** Wall-clock ceiling of one detached child (seconds); the target's own limit applies below it, an unlimited target is held to it. No admin runtime limit exists to take it from. */
  detachedRuntimeCeilingSeconds: 6 * 3_600,
  messageMaxChars: 32_000,
  resultMaxChars: 60_000,
} as const);

/** Defaults of the administrator-configurable global limits (settings.json `agentCallLimits`): the ceilings, i.e. limits are budgets, not walls. A stored setting wins over them. */
export const DEFAULT_AGENT_CALL_LIMITS = Object.freeze({ maxChildrenPerTask: 12, maxDepth: 4 } as const);

export interface AgentCallLimitValues { maxChildrenPerTask: number; maxDepth: number }

/** min(team policy, global setting, hard ceiling) per dimension; a null/absent team value does not constrain. */
export function effectiveCallLimits(
  global: AgentCallLimitValues,
  teamPolicy?: { maxChildrenPerTask: number | null; maxDepth: number | null } | null,
): AgentCallLimitValues {
  return {
    maxChildrenPerTask: Math.min(teamPolicy?.maxChildrenPerTask ?? Infinity, global.maxChildrenPerTask, AGENT_CALL_LIMITS.maxChildrenPerTask),
    maxDepth: Math.min(teamPolicy?.maxDepth ?? Infinity, global.maxDepth, AGENT_CALL_LIMITS.maxDepth),
  };
}
