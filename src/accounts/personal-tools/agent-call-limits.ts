// Standalone (no imports) so the Console bundle can share the limits with domain.ts without pulling in the wire protocol.
/** Default limits of the controlled call graph (see the collaboration design §7). Enforced by the parent only. */
export const AGENT_CALL_LIMITS = Object.freeze({
  /** Root tasks have depth 0; a call from depth d creates a child at d+1, refused once d+1 would exceed this. */
  maxDepth: 2,
  /** Direct child calls one task may create (reworks and follow-ups included). */
  maxChildrenPerTask: 3,
  /** Tasks in one chain, the root included. */
  maxChainTasks: 12,
  /** Default and ceiling of one blocking wait; the parent's own deadline always wins. */
  defaultWaitSeconds: 120,
  maxWaitSeconds: 600,
  /** Bounds of the text the model may send and the text it gets back. */
  messageMaxChars: 32_000,
  resultMaxChars: 60_000,
} as const);
