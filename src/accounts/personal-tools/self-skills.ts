/**
 * host_skills.* on the personal path (parent side): ordered gates, then one call forwarded to the owner's account worker.
 * The subject Agent, the pinned revision and the session identity come from the tracked run, never from the executor.
 */
import type { PersonalTaskRequest } from "./model.ts";
import { SelfExecutionError, type SkillsOperation } from "./self-protocol.ts";

export type InvokeAgentSkills = (ownerAccountId: string, agentId: string, body: {
  context: { subject_revision: number; session_id: string; run_id: string; call_id: string };
  operation: SkillsOperation;
  args: Record<string, unknown>;
}) => Promise<{ status: number; body: unknown }>;

export async function invokeAgentSkills(input: {
  request: Pick<PersonalTaskRequest, "source" | "agent">;
  userId: string;
  requestId: string;
  /** The Agent revision this run was admitted with. */
  pinnedRevision: number;
  operation: SkillsOperation;
  args: Record<string, unknown>;
  runId: string;
  callId: string;
  invokeAgentSkills?: InvokeAgentSkills;
}): Promise<Record<string, unknown>> {
  const { request } = input;
  if (request.source.provider === "routine") throw new SelfExecutionError("self_scheduled_run");
  if (request.agent.ownerAccountId !== input.userId) throw new SelfExecutionError("self_not_owner");
  if (input.invokeAgentSkills === undefined) throw new SelfExecutionError("self_unavailable");
  let response: { status: number; body: unknown };
  try {
    response = await input.invokeAgentSkills(request.agent.ownerAccountId, request.agent.agentId, {
      context: { subject_revision: input.pinnedRevision, session_id: `personal:${input.requestId}`, run_id: input.runId, call_id: input.callId },
      operation: input.operation, args: input.args,
    });
  } catch { throw new SelfExecutionError("self_failed"); }
  const body = typeof response.body === "object" && response.body !== null && !Array.isArray(response.body) ? { ...(response.body as Record<string, unknown>) } : null;
  if (response.status === 409 && body?.code === "revision_conflict") throw new SelfExecutionError("self_stale_revision");
  if (response.status === 404) throw new SelfExecutionError("self_unavailable");
  if (response.status !== 200 || body === null) throw new SelfExecutionError("self_failed");
  // The owner's tenant paths are not reachable from this run and are not the model's business.
  if (input.operation === "info") delete body.directories;
  return body;
}
