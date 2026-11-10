import { PersonalMemoryError, type PersonalMemoryService } from "../knowledge/personal-memory-service.ts";
import { McpToolError, ok, optionalInteger, requireRevision, requireString, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlContext } from "./execute.ts";

/** Personal memory tools (domain `knowledge`): thin argument parsing over the shared {@link PersonalMemoryService}. */
export const MEMORY_TOOLS: ReadonlySet<string> = new Set([
  "list_memories", "get_memory", "remember", "recall_memory", "retire_memory", "restore_memory", "forget_memory", "memory_metrics",
  "list_skill_candidates", "promote_skill_candidate", "dismiss_skill_candidate", "propose_skill_revision", "revert_skill_revision", "dream_report", "dream_now",
]);

/** The person layer ignores the Agent; the scope type still carries one. */
const PERSON_AGENT_PLACEHOLDER = "-";

/** Stable codes of the service map one to one onto the tool contract. */
export function mapMemoryError(error: unknown): ToolOutcome {
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof PersonalMemoryError) return toolError(error.code, error.message);
  return toolError("internal_error", "The memory operation could not be completed.");
}

function agentVisible(context: ControlContext, agentId: string): boolean {
  const userId = context.principal.userId;
  return (context.currentMemoryAgent?.accountId === userId && context.currentMemoryAgent.agentId === agentId)
    || context.agents.list(userId).some(view => view.agentId === agentId)
    || (context.ownedAgents?.() ?? []).some(agent => agent.agentId === agentId);
}

export function executeMemoryTool(name: string, args: Record<string, unknown>, context: ControlContext): ToolOutcome {
  try {
    const { principal } = context;
    if (principal.anonymous === true || principal.guest === true || principal.userId === "") {
      return toolError("auth_required", "An authenticated principal is required.");
    }
    // Validate before availability so malformed calls are diagnosed the same everywhere.
    // P2-3: scope "person" addresses the account's cross-Agent layer; agentId is then not needed.
    if (args.scope !== undefined && args.scope !== "agent" && args.scope !== "person") throw new McpToolError("invalid_arguments", "scope must be agent or person.");
    const person = args.scope === "person";
    const agentId = person && args.agentId === undefined ? "" : requireString(args.agentId, "agentId", 1, 128);
    const candidateId = (): string => requireString(args.candidateId, "candidateId", 1, 128);
    let run: (service: PersonalMemoryService, scope: { accountId: string; agentId: string; layer?: "agent" | "person" }) => unknown;
    switch (name) {
      case "list_memories": {
        const status = args.status === undefined ? undefined : args.status;
        if (status !== undefined && status !== "active" && status !== "pending" && status !== "all") throw new McpToolError("invalid_arguments", "status must be active, pending or all.");
        const limit = optionalInteger(args.limit, "limit", 1, 500);
        run = (service, scope) => service.list(scope, { ...(status === undefined ? {} : { status }), ...(limit === undefined ? {} : { limit }) });
        break;
      }
      case "memory_metrics": run = (service, scope) => service.metrics(scope); break;
      case "get_memory": { const id = candidateId(); run = (service, scope) => service.get(scope, id); break; }
      case "remember": {
        const text = requireString(args.text, "text", 1, 4000);
        const key = requireString(args.idempotencyKey, "idempotencyKey", 1, 200);
        run = (service, scope) => service.remember(scope, { text, idempotencyKey: key, ...(person ? { scope: "person" as const } : {}) });
        break;
      }
      case "recall_memory": {
        const query = requireString(args.query, "query", 1, 2000);
        const limit = optionalInteger(args.limit, "limit", 1, 20);
        run = (service, scope) => service.recall(scope, { query, ...(limit === undefined ? {} : { limit }) });
        break;
      }
      case "retire_memory": { const id = candidateId(); const rev = requireRevision(args.expectedRevision, "expectedRevision"); run = (service, scope) => service.retire(scope, id, rev); break; }
      case "restore_memory": { const id = candidateId(); run = (service, scope) => service.restore(scope, id); break; }
      case "forget_memory": { const id = candidateId(); const rev = requireRevision(args.expectedRevision, "expectedRevision"); run = (service, scope) => service.forget(scope, id, rev); break; }
      case "dream_report": run = (service, scope) => service.dreamReport(scope); break;
      case "dream_now": run = (service, scope) => service.dreamNow(scope); break;
      case "list_skill_candidates": run = (service, scope) => service.skillCandidates(scope); break;
      case "promote_skill_candidate": { const id = candidateId(); run = (service, scope) => service.promoteSkillCandidate(scope, id); break; }
      case "dismiss_skill_candidate": { const id = candidateId(); run = (service, scope) => service.dismissSkillCandidate(scope, id); break; }
      case "propose_skill_revision": {
        const skill = requireString(args.skill, "skill", 1, 128), reason = requireString(args.reason, "reason", 1, 300), body = requireString(args.body, "body", 1, 8000);
        run = (service, scope) => service.proposeSkillRevision(scope, { skill, reason, body });
        break;
      }
      case "revert_skill_revision": { const id = candidateId(); run = (service, scope) => service.revertSkillRevision(scope, id); break; }
      default: throw new McpToolError("unknown_tool", `Unknown tool: ${name}`);
    }
    const service = context.personalMemory;
    if (service === undefined) return toolError("unavailable", "Personal memory is unavailable in this deployment.");
    if (!person && !agentVisible(context, agentId)) return toolError("not_found", "Agent not found for this principal.");
    return ok(run(service, { accountId: principal.userId, agentId: person && agentId === "" ? PERSON_AGENT_PLACEHOLDER : agentId, ...(person ? { layer: "person" as const } : {}) }));
  } catch (error) {
    return mapMemoryError(error);
  }
}
