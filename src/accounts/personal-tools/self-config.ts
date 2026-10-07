/**
 * agent_self.update_config on the parent: ordered gates, then one write forwarded to the owner's account worker.
 * The subject Agent and the initiator come from the tracked request, never from the arguments.
 */
import type { PersonalTaskRequest } from "./model.ts";
import { SELF_CONFIG_KEYS, SelfExecutionError, selfUpdateConfigArgsSchema, type SelfUpdateConfigResult } from "./self-protocol.ts";

export type SelfUpdateAgent = (ownerAccountId: string, agentId: string, body: Record<string, unknown> & { expectedRevision: number }) =>
  Promise<{ status: number; body: unknown }>;

export async function updateAgentConfig(input: {
  request: Pick<PersonalTaskRequest, "source" | "agent">;
  userId: string;
  args: unknown;
  /** Throws when the model does not resolve exactly as a dispatch would resolve it. */
  resolveModel(ownerAccountId: string, modelId: string): void;
  updateAgent?: SelfUpdateAgent;
}): Promise<SelfUpdateConfigResult> {
  const { request } = input;
  if (request.source.provider === "routine") throw new SelfExecutionError("self_scheduled_run");
  if (request.agent.ownerAccountId !== input.userId) throw new SelfExecutionError("self_not_owner");
  const parsed = selfUpdateConfigArgsSchema.safeParse(input.args);
  if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
  const patch = Object.fromEntries(Object.entries(parsed.data.patch).filter(([, value]) => value !== undefined));
  if (typeof patch.modelId === "string") {
    try { input.resolveModel(request.agent.ownerAccountId, patch.modelId); }
    catch { throw new SelfExecutionError("self_model_unavailable"); }
  }
  if (input.updateAgent === undefined) throw new SelfExecutionError("self_unavailable");
  let response: { status: number; body: unknown };
  try {
    response = await input.updateAgent(request.agent.ownerAccountId, request.agent.agentId, { expectedRevision: parsed.data.expected_revision, ...patch });
  } catch { throw new SelfExecutionError("self_failed"); }
  const body = typeof response.body === "object" && response.body !== null ? response.body as Record<string, unknown> : {};
  if (response.status === 409 && body.code === "revision_conflict") {
    const current = body.currentRevision;
    throw new SelfExecutionError("self_stale_revision", Number.isSafeInteger(current) && (current as number) >= 1 ? { current_revision: current as number } : undefined);
  }
  if (response.status === 404) throw new SelfExecutionError("self_unavailable");
  if (response.status !== 200 || !Number.isSafeInteger(body.revision) || (body.revision as number) < 1) throw new SelfExecutionError("self_failed");
  return {
    agent_revision: body.revision as number, effective: "future_run",
    changed: SELF_CONFIG_KEYS.filter(key => Object.hasOwn(patch, key)),
  };
}
