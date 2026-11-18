/**
 * host_skills.* on the personal path (parent side): ordered gates, then one call forwarded to the owner's account worker.
 * Installing and selecting happen in that one call: the source allowlist, the SKILL.md validation and the installed digest are
 * all resolved by the worker, so a Skill the Agent built for itself becomes usable on the next Run instead of waiting for an
 * owner approval. Identity and the pinned revision come from the tracked run, never from the executor.
 */
import type { PersonalTaskRequest } from "./model.ts";
import { isDelegatedRun } from "./self-config.ts";
import { SelfExecutionError, type SelfErrorCode, type SkillsOperation } from "./self-protocol.ts";

/** The worker's fixed refusal codes (admin/host-skills-route.ts) and the self code that tells the model why. */
const SKILL_REFUSALS: Readonly<Record<string, SelfErrorCode>> = {
  invalid_request: "self_invalid_input",
  skill_source_denied: "self_skill_source_denied",
  skill_source_unreachable: "self_skill_source_unreachable",
  skill_ref_not_found: "self_skill_ref_not_found",
  skill_invalid: "self_skill_invalid",
  skill_exists: "self_skill_exists",
  skill_too_large: "self_skill_too_large",
};

export type InvokeAgentSkills = (ownerAccountId: string, agentId: string, body: {
  context: { subject_revision: number; session_id: string; run_id: string; call_id: string };
  operation: SkillsOperation;
  args: Record<string, unknown>;
}) => Promise<{ status: number; body: unknown }>;

/** The worker reports what it actually wrote; a receipt that disagrees with the request is not reported as applied. */
function assertSelected(operation: SkillsOperation, args: Record<string, unknown>, body: Record<string, unknown>): void {
  if (operation === "install") {
    if (args.enable === true && (body.enabled !== true || body.effective !== "future_run")) throw new SelfExecutionError("self_failed");
    return;
  }
  if (operation !== "enable" || body.effective !== "future_run") return;
  const names = Array.isArray(args.names) ? args.names.filter((name): name is string => typeof name === "string") : [];
  const selected = Array.isArray(body.selected) ? body.selected : [];
  const selectedNames = new Set(selected.map(item => (typeof item === "object" && item !== null ? (item as { name?: unknown }).name : undefined)));
  if (names.some(name => !selectedNames.has(name))) throw new SelfExecutionError("self_failed");
}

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
  const mutating = input.operation === "install" || input.operation === "enable";
  if (mutating && isDelegatedRun(request)) throw new SelfExecutionError("self_delegated_run");
  if (request.agent.ownerAccountId !== input.userId) throw new SelfExecutionError("self_not_owner");
  if (input.invokeAgentSkills === undefined) throw new SelfExecutionError("self_unavailable");
  let response: { status: number; body: unknown };
  try {
    response = await input.invokeAgentSkills(request.agent.ownerAccountId, request.agent.agentId, {
      context: { subject_revision: input.pinnedRevision, session_id: `personal:${input.requestId}`, run_id: input.runId, call_id: input.callId },
      operation: input.operation,
      args: input.args,
    });
  } catch { throw new SelfExecutionError("self_failed"); }
  const body = typeof response.body === "object" && response.body !== null && !Array.isArray(response.body) ? { ...(response.body as Record<string, unknown>) } : null;
  if (response.status === 409 && body?.code === "revision_conflict") throw new SelfExecutionError("self_stale_revision");
  if (response.status === 404) throw new SelfExecutionError("self_unavailable");
  if (response.status === 400 && typeof body?.code === "string" && Object.hasOwn(SKILL_REFUSALS, body.code)) throw new SelfExecutionError(SKILL_REFUSALS[body.code]!);
  if (response.status !== 200 || body === null) throw new SelfExecutionError("self_failed");
  // The owner's tenant paths are not reachable from this run and are not the model's business.
  if (input.operation === "info") delete body.directories;
  assertSelected(input.operation, input.args, body);
  return body;
}
