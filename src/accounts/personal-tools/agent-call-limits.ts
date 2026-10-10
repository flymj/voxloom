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
  messageMaxChars: 32_000,
  resultMaxChars: 60_000,
} as const);

/** Defaults of the administrator-configurable global limits (settings.json `agentCallLimits`). */
export const DEFAULT_AGENT_CALL_LIMITS = Object.freeze({ maxChildrenPerTask: 6, maxDepth: 2 } as const);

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
