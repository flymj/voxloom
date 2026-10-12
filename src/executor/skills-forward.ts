/**
 * Executor side of the forwarded host_skills.* tools. The Runtime calls this port; it forwards over the link to the
 * parent, which owns identity, ownership and the write. Failures surface to the model as a structured tool failure:
 * the Runtime maps a TypeError carrying `code` to a failed result with that error_code and the message as summary.
 */
import type { inProcess } from "@aerie/agent-core";
import { SELF_ERROR_CODES, type SelfErrorCode, type SkillsOperation } from "../accounts/personal-tools/self-protocol.ts";
import { selfRefusalMessage } from "./self-capability.ts";

export const SKILLS_FORWARD_PROVIDER_ID = "voxloom.agent-skills-forward";

export class HostSkillCallError extends TypeError {
  readonly code: SelfErrorCode;
  constructor(code: SelfErrorCode) { super(selfRefusalMessage(code)); this.name = "HostSkillCallError"; this.code = code; }
}

export interface SkillsForwardRun {
  runRef: string;
  personal: unknown | null;
  skillsEnabled: boolean;
  runtimeRunId: string | null;
  deadlineAt: number | null;
  final: boolean;
  cancelled: boolean;
}
export interface SkillsForwardOptions {
  runForRuntimeRunId(runId: string): SkillsForwardRun | undefined;
  invoke(runRef: string, context: inProcess.HostSkillInvocationContext, operation: SkillsOperation, args: Record<string, unknown>, deadlineAt: number | null): Promise<Record<string, unknown>>;
}

/** Trusted binding for a personal run the parent gave a skills port. subject_id equals the run's agentId by construction. */
export function hostSkillBindingForDispatch(input: {
  enabled: boolean; personal: unknown | null; agentId: unknown; instructionRevision: unknown;
}): inProcess.HostSkillBinding | null {
  if (!input.enabled || input.personal === null || typeof input.agentId !== "string" || input.agentId === "" ||
    typeof input.instructionRevision !== "number" || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-skill-binding.v1", subject_id: input.agentId, subject_revision: input.instructionRevision,
    allowed_operations: ["info", "list", "install", "enable"],
  };
}

export function createHostSkillForwardingPort(options: SkillsForwardOptions): inProcess.HostSkillManagementPort {
  return {
    provider_id: SKILLS_FORWARD_PROVIDER_ID, revision: "1",
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw new HostSkillCallError("self_cancelled");
      const record = options.runForRuntimeRunId(context.run_id);
      if (!record || record.personal === null || !record.skillsEnabled || record.final) throw new HostSkillCallError("self_unavailable");
      if (record.cancelled) throw new HostSkillCallError("self_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw new HostSkillCallError("self_timed_out");
      try {
        const result = await options.invoke(record.runRef, context, operation, args, record.deadlineAt);
        if (context.signal.aborted || record.cancelled) throw new HostSkillCallError("self_cancelled");
        return result;
      } catch (error) {
        if (error instanceof HostSkillCallError) throw error;
        if (context.signal.aborted || record.cancelled) throw new HostSkillCallError("self_cancelled");
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (typeof code === "string" && (SELF_ERROR_CODES as readonly string[]).includes(code)) throw new HostSkillCallError(code as SelfErrorCode);
        if (code === "link_aborted") throw new HostSkillCallError("self_cancelled");
        if (code === "link_deadline_exceeded") throw new HostSkillCallError("self_timed_out");
        if (code === "link_closed" || code === "link_method_unknown" || code === "link_not_ready" || code === "link_heartbeat_lost") throw new HostSkillCallError("self_unavailable");
        throw new HostSkillCallError("self_failed");
      }
    },
  };
}
