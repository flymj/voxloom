import type { TaskDelegation } from "./team-snapshot.ts";

/**
 * What a requester's own Agent may do when another account's Agent consults it with the requester's consent. The brief is written by
 * someone else's Agent, so the run is held to reading: every capability is listed here, and a dispatch key that is not classified in
 * {@link DISPATCH_KEYS} is withheld by default (tests/personal-executor-agent-call.test.ts fails until a new one is classified).
 *
 *   knowledge        read-only: the Agent's own knowledge bases, for as long as the consent holds
 *   mcp              read ceiling: read-level tools of the Agent's own servers; write, high-risk and unclassified tools are refused, no approval
 *   plugins/accounts none: no plugin snapshot and no account operation (native commands have no read level)
 *   workspace        read: the run asks the Runtime for the read capability only
 *   agent_self       describe only
 *   schedules, loops, task connector, artifacts, agent_call, machines, admin, host skills, messaging on the user's behalf: withheld
 *   personal memory  withheld (read and write are not separable in the host today)
 */
export interface ConsultPolicy {
  readonly pluginIds: readonly string[];
  readonly knowledge: boolean;
  readonly readTools: boolean;
  readonly workspaceWrite: boolean;
  readonly selfOperations: readonly string[];
  readonly loops: boolean;
  readonly taskConnector: boolean;
  readonly artifacts: boolean;
  readonly agentCall: boolean;
  readonly memory: boolean;
  /** Dispatch keys the run may carry. Anything else is dropped before the run is dispatched. */
  readonly allowedDispatchKeys: ReadonlySet<string>;
}

/** Every key of the dispatch an ordinary run carries, classified. "port" keys are host capabilities; "plumbing" keys are not capabilities. */
export const DISPATCH_KEYS = {
  skillPackages: "plumbing", plugins: "port", knowledge: "port", mcp: "port", machines: "port", self: "port", selfMemory: "port", selfBackground: "port", admin: "port", adminOperator: "port",
  agents: "port", artifacts: "port", skills: "port", loop: "port", taskConnector: "port", imagegen: "port",
  trace: "plumbing", events: "plumbing", followupRouted: "plumbing", input: "plumbing", workspace: "plumbing", nativeCliGuidance: "plumbing",
  session: "plumbing", personal: "plumbing", privateModel: "plumbing", backupPrivateModel: "plumbing", continuation: "plumbing",
} as const;

const CONSULT_PORTS = new Set(["knowledge", "mcp", "self"]);

export const CONSULT_POLICY: ConsultPolicy = Object.freeze({
  pluginIds: [], knowledge: true, readTools: true, workspaceWrite: false, selfOperations: ["describe"],
  loops: false, taskConnector: false, artifacts: false, agentCall: false, memory: false,
  allowedDispatchKeys: new Set(Object.entries(DISPATCH_KEYS).filter(([key, kind]) => kind === "plumbing" || CONSULT_PORTS.has(key)).map(([key]) => key)),
});

/** The policy a delegation runs under, or null for a run that is not a consulted one. */
export function consultPolicyOf(delegation: TaskDelegation | null | undefined): ConsultPolicy | null {
  return delegation?.kind === "own_consult" ? CONSULT_POLICY : null;
}
