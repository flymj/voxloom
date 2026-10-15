/**
 * host_skills.* on the personal path (parent side): ordered gates, then one call forwarded to the owner's account worker.
 * The subject Agent, the pinned revision and the session identity come from the tracked run, never from the executor.
 */
import type { PersonalTaskRequest } from "./model.ts";
import type { FrozenSelfChange } from "./self-approvals.ts";
import { classifiedItems, isDelegatedRun, type SelfUpdateAgent } from "./self-config.ts";
import { SelfExecutionError, type SkillsOperation } from "./self-protocol.ts";

/** A skill selection the worker refused to write without acknowledgement. `partial` is the result the model may see meanwhile. */
export interface SkillsPending { pending: FrozenSelfChange; partial: Record<string, unknown> }
export const isSkillsPending = (value: Record<string, unknown> | SkillsPending): value is SkillsPending =>
  typeof value.partial === "object" && value.partial !== null && typeof value.pending === "object" && value.pending !== null;
interface SkillRef { name: string; digest: string }
const isRef = (value: unknown): value is SkillRef => typeof value === "object" && value !== null
  && typeof (value as SkillRef).name === "string" && /^[0-9a-f]{64}$/u.test(String((value as SkillRef).digest));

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
  /** The classified self-write. Selecting skills is an Agent write, so it goes through the same gate as update_config. */
  updateAgent?: SelfUpdateAgent;
}): Promise<Record<string, unknown> | SkillsPending> {
  const { request } = input;
  if (request.source.provider === "routine") throw new SelfExecutionError("self_scheduled_run");
  const mutating = input.operation === "install" || input.operation === "enable";
  if (mutating && isDelegatedRun(request)) throw new SelfExecutionError("self_delegated_run");
  if (request.agent.ownerAccountId !== input.userId) throw new SelfExecutionError("self_not_owner");
  if (input.invokeAgentSkills === undefined) throw new SelfExecutionError("self_unavailable");
  const forward = async (operation: SkillsOperation, args: Record<string, unknown>, callId: string): Promise<Record<string, unknown>> => {
    let response: { status: number; body: unknown };
    try {
      response = await input.invokeAgentSkills!(request.agent.ownerAccountId, request.agent.agentId, {
        context: { subject_revision: input.pinnedRevision, session_id: `personal:${input.requestId}`, run_id: input.runId, call_id: callId },
        operation, args,
      });
    } catch { throw new SelfExecutionError("self_failed"); }
    const body = typeof response.body === "object" && response.body !== null && !Array.isArray(response.body) ? { ...(response.body as Record<string, unknown>) } : null;
    if (response.status === 409 && body?.code === "revision_conflict") throw new SelfExecutionError("self_stale_revision");
    if (response.status === 404) throw new SelfExecutionError("self_unavailable");
    if (response.status !== 200 || body === null) throw new SelfExecutionError("self_failed");
    return body;
  };
  const selecting = input.operation === "enable" || (input.operation === "install" && input.args.enable === true);
  if (!selecting) {
    const body = await forward(input.operation, input.args, input.callId);
    // The owner's tenant paths are not reachable from this run and are not the model's business.
    if (input.operation === "info") delete body.directories;
    return body;
  }
  if (input.updateAgent === undefined) throw new SelfExecutionError("self_unavailable");
  // Selecting a skill widens the Agent. The install itself only stages the package unselected; the selection is a classified
  // write that the owner must acknowledge (skills+: / skills~:), and removing a selection stays direct.
  let installed: Record<string, unknown> | null = null;
  let wanted: { name: string; digest: string } | null = null;
  let names: string[];
  let expected: number;
  if (input.operation === "install") {
    installed = await forward("install", { ...input.args, enable: false }, input.callId);
    const summary = installed.installed as { name?: unknown; digest?: unknown } | undefined;
    if (!isRef(summary)) throw new SelfExecutionError("self_failed");
    wanted = { name: summary.name, digest: summary.digest };
    names = [];
    expected = 0;
  } else {
    const parsed = input.args as { names?: unknown; expected_revision?: unknown };
    if (!Array.isArray(parsed.names) || !parsed.names.every(name => typeof name === "string") || !Number.isSafeInteger(parsed.expected_revision)) throw new SelfExecutionError("self_invalid_input");
    names = parsed.names as string[];
    expected = parsed.expected_revision as number;
  }
  const listing = await forward("list", {}, `${input.callId}:sel`);
  const revision = listing.current_revision;
  const installedNow = Array.isArray(listing.skills) ? listing.skills as Array<Record<string, unknown>> : [];
  const latest = Array.isArray(listing.latest_selected) ? listing.latest_selected.filter(isRef) : [];
  if (!Number.isSafeInteger(revision) || (revision as number) < 1) throw new SelfExecutionError("self_failed");
  if (input.operation === "enable" && revision !== expected) throw new SelfExecutionError("self_stale_revision", { current_revision: revision as number });
  let target: SkillRef[];
  if (wanted !== null) target = [...latest.filter(ref => ref.name !== wanted!.name), wanted];
  else {
    target = [];
    for (const name of names) {
      const found = installedNow.find(item => item.name === name);
      if (!isRef(found)) throw new SelfExecutionError("self_failed");
      target.push({ name: found.name, digest: found.digest });
    }
  }
  let response: { status: number; body: unknown };
  try {
    response = await input.updateAgent(request.agent.ownerAccountId, request.agent.agentId,
      { expectedRevision: revision as number, patch: { skills: target }, acknowledged: [], actor: input.userId, dryRun: false });
  } catch { throw new SelfExecutionError("self_failed"); }
  const body = typeof response.body === "object" && response.body !== null ? response.body as Record<string, unknown> : {};
  if (response.status === 409 && body.code === "revision_conflict") throw new SelfExecutionError("self_stale_revision", Number.isSafeInteger(body.currentRevision) ? { current_revision: body.currentRevision as number } : undefined);
  if (response.status === 409 && body.code === "confirmation_required") {
    const items = classifiedItems(body.items);
    if (items === null || !items.some(item => item.tier === "confirm")) throw new SelfExecutionError("self_failed");
    const partial = installed === null ? {} : { ...installed, enabled: false, effective: "installed_unselected" };
    return { pending: { kind: "agent_skills", expectedRevision: revision as number, patch: { skills: target }, items, ...(installed === null ? {} : { installed: true }) }, partial };
  }
  if (response.status === 404) throw new SelfExecutionError("self_unavailable");
  if (response.status !== 200 || !Number.isSafeInteger(body.revision) || (body.revision as number) < 1) throw new SelfExecutionError("self_failed");
  const written = body.revision as number;
  return installed === null
    ? { agent_revision: written, selected: target, effective: "future_run" }
    : { ...installed, enabled: true, current_revision: written, effective: "future_run" };
}
