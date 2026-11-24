/**
 * agent_self.update_config on the parent: ordered gates, then one write forwarded to the owner's account worker.
 * The subject Agent and the initiator come from the tracked request, never from the arguments.
 */
import type { AgentChangeItem } from "../../admin/agent-change.ts";
import type { FrozenSelfChange } from "./self-approvals.ts";
import type { PersonalTaskRequest } from "./model.ts";
import { SELF_CONFIG_KEYS, SelfExecutionError, selfUpdateConfigArgsSchema, type SelfUpdateConfigResult } from "./self-protocol.ts";

/**
 * The owner worker's classified, audited self-write (source "self"). `acknowledged` is the only way to write a confirm-tier
 * item, and the worker re-classifies against the current definition, so a stale or widened patch is refused there too.
 */
export interface SelfApplyBody { expectedRevision: number; patch: Record<string, unknown>; acknowledged: string[]; actor: string; dryRun: boolean }
/** The owner worker's revision restore (the Console's route): old revision's allowed fields become a new revision, CAS on `expectedRevision`. */
export interface SelfRestoreBody { revision: number; expectedRevision: number; acknowledged: string[] }
export type SelfRestoreAgent = (ownerAccountId: string, agentId: string, body: SelfRestoreBody) => Promise<{ status: number; body: unknown }>;
export type SelfUpdateAgent = (ownerAccountId: string, agentId: string, body: SelfApplyBody) => Promise<{ status: number; body: unknown }>;

/** Run origins that are not the owner's own interactive conversation: another Agent's agent_call or an external A2A caller. */
export function isDelegatedRun(request: Pick<PersonalTaskRequest, "source">): boolean {
  return request.source.provider === "agent" || request.source.provider === "a2a";
}

/** A change the worker refused to write without acknowledgement; the items are the worker's own classification. */
export interface SelfChangePending { pending: FrozenSelfChange }

export function classifiedItems(value: unknown): AgentChangeItem[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) return null;
  const items: AgentChangeItem[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) return null;
    const item = raw as Record<string, unknown>;
    if (typeof item.key !== "string" || typeof item.field !== "string" || (item.tier !== "direct" && item.tier !== "confirm")) return null;
    items.push({ key: item.key, field: item.field, tier: item.tier, before: item.before ?? null, after: item.after ?? null });
  }
  return items;
}

export async function updateAgentConfig(input: {
  request: Pick<PersonalTaskRequest, "source" | "agent">;
  userId: string;
  args: unknown;
  /** Throws when the model does not resolve exactly as a dispatch would resolve it. */
  resolveModel(ownerAccountId: string, modelId: string): void;
  updateAgent?: SelfUpdateAgent;
}): Promise<SelfUpdateConfigResult | SelfChangePending> {
  const { request } = input;
  if (request.source.provider === "routine") throw new SelfExecutionError("self_scheduled_run");
  if (isDelegatedRun(request)) throw new SelfExecutionError("self_delegated_run");
  if (request.agent.ownerAccountId !== input.userId) throw new SelfExecutionError("self_not_owner");
  const parsed = selfUpdateConfigArgsSchema.safeParse(input.args);
  if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
  const patch = Object.fromEntries(Object.entries(parsed.data.patch).filter(([, value]) => value !== undefined));
  for (const model of [patch.modelId, patch.backupModelId]) {
    if (typeof model !== "string") continue;
    try { input.resolveModel(request.agent.ownerAccountId, model); }
    catch { throw new SelfExecutionError("self_model_unavailable"); }
  }
  if (input.updateAgent === undefined) throw new SelfExecutionError("self_unavailable");
  let response: { status: number; body: unknown };
  try {
    // A model's change to the Agent's own instructions is the owner's call (D3): preview first, and a changed instructions item
    // becomes an approval carrying the full text, whatever the classifier's tier for the Console's own edit is.
    if (Object.hasOwn(patch, "instructions")) {
      const preview = await input.updateAgent(request.agent.ownerAccountId, request.agent.agentId,
        { expectedRevision: parsed.data.expected_revision, patch, acknowledged: [], actor: input.userId, dryRun: true });
      const previewBody = typeof preview.body === "object" && preview.body !== null ? preview.body as Record<string, unknown> : {};
      const previewItems = preview.status === 200 ? classifiedItems(previewBody.items) : null;
      if (previewItems !== null && previewItems.some(item => item.field === "instructions")) {
        const items = previewItems.map(item => item.field === "instructions" ? { ...item, tier: "confirm" as const } : item);
        return { pending: { kind: "agent_config", expectedRevision: parsed.data.expected_revision, patch, items } };
      }
    }
    // Nothing is acknowledged here: a confirm-tier item is refused by the worker and becomes an owner approval instead.
    response = await input.updateAgent(request.agent.ownerAccountId, request.agent.agentId,
      { expectedRevision: parsed.data.expected_revision, patch, acknowledged: [], actor: input.userId, dryRun: false });
  } catch { throw new SelfExecutionError("self_failed"); }
  const body = typeof response.body === "object" && response.body !== null ? response.body as Record<string, unknown> : {};
  if (response.status === 409 && body.code === "revision_conflict") {
    const current = body.currentRevision;
    throw new SelfExecutionError("self_stale_revision", Number.isSafeInteger(current) && (current as number) >= 1 ? { current_revision: current as number } : undefined);
  }
  if (response.status === 404) throw new SelfExecutionError("self_unavailable");
  if (response.status === 400 && body.code === "thinking_effort_unsupported") throw new SelfExecutionError("self_thinking_unsupported");
  // A server id outside the owner's configuration is refused before any approval exists.
  if (response.status === 400 && (body.code === "mcp_server_unknown" || body.code === "assistant_field_not_allowed")) throw new SelfExecutionError("self_invalid_input");
  if (response.status === 409 && body.code === "confirmation_required") {
    const items = classifiedItems(body.items);
    if (items === null || !items.some(item => item.tier === "confirm")) throw new SelfExecutionError("self_failed");
    return { pending: { kind: "agent_config", expectedRevision: parsed.data.expected_revision, patch, items } };
  }
  if (response.status !== 200 || !Number.isSafeInteger(body.revision) || (body.revision as number) < 1) throw new SelfExecutionError("self_failed");
  return {
    agent_revision: body.revision as number, effective: "future_run",
    changed: SELF_CONFIG_KEYS.filter(key => Object.hasOwn(patch, key)),
  };
}
