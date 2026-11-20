import type { AdminService } from "../admin/admin-service.ts";
import { AdminConfirmationRequiredError, AdminRevisionConflictError, AdminTeamError } from "../admin/admin-service.ts";
import { classifyTeamChange } from "../admin/team-change.ts";
import { confirmationKeys } from "../admin/agent-change.ts";
import type { AgentGrantRef } from "../accounts/store.ts";
import type { AgentTeam, AgentTeamCreateInput, AgentTeamMember } from "../domain.ts";
import type { ControlProposal } from "./execute.ts";
import { meetsConfirmTier } from "./confirm-tier.ts";
import { McpToolError, ok, optionalBoolean, optionalString, parseAgentRef, requireRevision, requireString, teamPayload, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";

function parseMemberRef(value: unknown, field: string): AgentGrantRef {
  const ref = parseAgentRef(value);
  if (ref === null) throw new McpToolError("invalid_arguments", `${field} must be \`<ownerAccountId>/<agentId>\` or { ownerAccountId, agentId }.`);
  return ref;
}

function parseTeamMembers(raw: unknown): AgentTeamCreateInput["members"] {
  if (!Array.isArray(raw) || raw.length > 12) throw new McpToolError("invalid_arguments", "members must be an array of at most 12 entries.");
  return raw.map((item, idx) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new McpToolError("invalid_arguments", `members[${idx}] must be an object.`);
    const rec = item as Record<string, unknown>;
    const ref = parseMemberRef(rec.ref, `members[${idx}].ref`);
    const role = requireString(rec.role, `members[${idx}].role`, 1, 60);
    const whenToCall = rec.whenToCall === undefined ? undefined : requireString(rec.whenToCall, `members[${idx}].whenToCall`, 0, 1000);
    const expectedOutputs = rec.expectedOutputs === undefined ? undefined : requireString(rec.expectedOutputs, `members[${idx}].expectedOutputs`, 0, 1000);
    let suggestedWaitSeconds: number | null | undefined;
    if (rec.suggestedWaitSeconds !== undefined) {
      if (rec.suggestedWaitSeconds === null) suggestedWaitSeconds = null;
      else if (Number.isSafeInteger(rec.suggestedWaitSeconds) && (rec.suggestedWaitSeconds as number) >= 1 && (rec.suggestedWaitSeconds as number) <= 600) {
        suggestedWaitSeconds = rec.suggestedWaitSeconds as number;
      } else throw new McpToolError("invalid_arguments", `members[${idx}].suggestedWaitSeconds must be 1..600 or null.`);
    }
    return {
      ref, role,
      ...(whenToCall === undefined ? {} : { whenToCall }),
      ...(expectedOutputs === undefined ? {} : { expectedOutputs }),
      ...(suggestedWaitSeconds === undefined ? {} : { suggestedWaitSeconds }),
    } as AgentTeamMember;
  });
}

function parseTeamPolicy(raw: unknown): AgentTeamCreateInput["policy"] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new McpToolError("invalid_arguments", "policy must be an object.");
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!["restrictCalls", "maxChildrenPerTask", "maxDepth", "allowMemberToMember"].includes(key)) {
      throw new McpToolError("invalid_arguments", `Unknown policy key: ${key}`);
    }
  }
  const out: NonNullable<AgentTeamCreateInput["policy"]> = {};
  if (rec.restrictCalls !== undefined) {
    const val = optionalBoolean(rec.restrictCalls, "policy.restrictCalls");
    if (val !== undefined) out.restrictCalls = val;
  }
  if (rec.allowMemberToMember !== undefined) {
    const val = optionalBoolean(rec.allowMemberToMember, "policy.allowMemberToMember");
    if (val !== undefined) out.allowMemberToMember = val;
  }
  if (rec.maxChildrenPerTask !== undefined) {
    if (rec.maxChildrenPerTask === null) out.maxChildrenPerTask = null;
    else if (Number.isSafeInteger(rec.maxChildrenPerTask) && (rec.maxChildrenPerTask as number) >= 1) out.maxChildrenPerTask = rec.maxChildrenPerTask as number;
    else throw new McpToolError("invalid_arguments", "policy.maxChildrenPerTask must be a positive integer or null.");
  }
  if (rec.maxDepth !== undefined) {
    if (rec.maxDepth === null) out.maxDepth = null;
    else if (Number.isSafeInteger(rec.maxDepth) && (rec.maxDepth as number) >= 1) out.maxDepth = rec.maxDepth as number;
    else throw new McpToolError("invalid_arguments", "policy.maxDepth must be a positive integer or null.");
  }
  return out;
}

function teamDetailPayload(team: AgentTeam): Record<string, unknown> {
  return {
    ...teamPayload(team),
    policy: team.policy,
    instructionsAddendum: team.instructionsAddendum,
    members: team.members.map(member => ({
      ref: `${member.ref.ownerAccountId}/${member.ref.agentId}`,
      ownerAccountId: member.ref.ownerAccountId,
      agentId: member.ref.agentId,
      role: member.role,
      whenToCall: member.whenToCall,
      expectedOutputs: member.expectedOutputs,
      suggestedWaitSeconds: member.suggestedWaitSeconds,
    })),
  };
}

function teamError(error: unknown): ToolOutcome {
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof AdminRevisionConflictError) return toolError("revision_conflict", "The team changed since expectedRevision.");
  if (error instanceof AdminConfirmationRequiredError) return toolError("confirmation_required", "Team policy widening requires confirmation.");
  if (error instanceof AdminTeamError) {
    if (error.code === "team_coordinator_invalid") return toolError("invalid_arguments", "Coordinator must be an enabled local Agent owned by this account.");
    if (error.code === "team_member_invalid") return toolError("invalid_arguments", "Every own-account member must be an existing non-QCA Agent.");
    return toolError("invalid_arguments", "Team configuration is invalid.");
  }
  if (error instanceof Error && /not found/iu.test(error.message)) return toolError("not_found", "Team not found.");
  if (error instanceof Error && error.name === "ZodError") return toolError("invalid_arguments", "Team parameters failed validation.");
  throw error;
}

export function executeTenantTeamTool(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: { admin: AdminService; ownerAccountId: string }): ToolOutcome {
  try {
    if (name === "create_team") {
      const teamName = requireString(args.name, "name", 1, 120);
      const description = optionalString(args.description, "description", 0, 2000);
      const enabled = optionalBoolean(args.enabled, "enabled");
      const coordinator = parseMemberRef(args.coordinator, "coordinator");
      const members = args.members === undefined ? [] : parseTeamMembers(args.members);
      const policy = parseTeamPolicy(args.policy);
      const instructionsAddendum = optionalString(args.instructionsAddendum, "instructionsAddendum", 0, 8000);
      const input: AgentTeamCreateInput = {
        name: teamName,
        ...(description === undefined ? {} : { description }),
        ...(enabled === undefined ? {} : { enabled }),
        coordinator,
        members,
        ...(policy === undefined ? {} : { policy }),
        ...(instructionsAddendum === undefined ? {} : { instructionsAddendum }),
      };
      const preview = deps.admin.previewTeamChange({ value: input });
      const acks = confirmationKeys(preview.items);
      if (acks.length > 0 && principal.ownerConfirmed !== true && meetsConfirmTier(principal)) {
        const proposal: ControlProposal = {
          tool: "create_team",
          args: { ...args },
          summary: `创建团队 ${preview.after.name}`,
          items: preview.items.filter(i => i.tier === "confirm").map(item => ({
            key: item.key, label: item.key, before: String(item.before), after: String(item.after),
          })),
        };
        return toolError("confirmation_required", "Creating a team with widening policy requires confirmation.", { proposal });
      }
      return ok(teamDetailPayload(deps.admin.createTeam(input, acks)));
    }
    if (name === "update_team") {
      const teamId = requireString(args.teamId, "teamId", 1, 128);
      const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
      const teamName = optionalString(args.name, "name", 1, 120);
      const description = optionalString(args.description, "description", 0, 2000);
      const enabled = optionalBoolean(args.enabled, "enabled");
      const coordinator = args.coordinator === undefined ? undefined : parseMemberRef(args.coordinator, "coordinator");
      const members = args.members === undefined ? undefined : parseTeamMembers(args.members);
      const policy = parseTeamPolicy(args.policy);
      const instructionsAddendum = optionalString(args.instructionsAddendum, "instructionsAddendum", 0, 8000);
      if (teamName === undefined && description === undefined && enabled === undefined && coordinator === undefined
        && members === undefined && policy === undefined && instructionsAddendum === undefined) {
        throw new McpToolError("invalid_arguments", "At least one team field is required.");
      }
      const patch: Partial<AgentTeamCreateInput> = {
        ...(teamName === undefined ? {} : { name: teamName }),
        ...(description === undefined ? {} : { description }),
        ...(enabled === undefined ? {} : { enabled }),
        ...(coordinator === undefined ? {} : { coordinator }),
        ...(members === undefined ? {} : { members }),
        ...(policy === undefined ? {} : { policy }),
        ...(instructionsAddendum === undefined ? {} : { instructionsAddendum }),
      };
      const preview = deps.admin.previewTeamChange({ teamId, expectedRevision, value: patch });
      const acks = confirmationKeys(preview.items);
      if (acks.length > 0 && principal.ownerConfirmed !== true && meetsConfirmTier(principal)) {
        const proposal: ControlProposal = {
          tool: "update_team",
          args: { ...args },
          summary: `放宽团队 ${preview.after.name} 的调用策略`,
          items: preview.items.filter(i => i.tier === "confirm").map(item => ({
            key: item.key,
            label: item.key === "policy~:restrictCalls" ? "取消成员调用限制（restrictCalls=false）" : "允许成员互调（allowMemberToMember=true）",
            before: String(item.before),
            after: String(item.after),
          })),
        };
        return toolError("confirmation_required", "Widening team call policy needs the owner's confirmation.", { proposal });
      }
      // On remote MCP/CLI without interactive UI, policy-widening items also require explicit confirmation or pass confirmed acks? Keep remote consistent with existing direct updates unless chat/app holds confirm.
      return ok(teamDetailPayload(deps.admin.updateTeam(teamId, expectedRevision, patch, acks)));
    }
    if (name === "delete_team") {
      const teamId = requireString(args.teamId, "teamId", 1, 128);
      const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
      const existing = deps.admin.team(teamId);
      if (existing.revision !== expectedRevision) return toolError("revision_conflict", "The team changed since expectedRevision.");
      if (principal.ownerConfirmed !== true && meetsConfirmTier(principal)) {
        const proposal: ControlProposal = {
          tool: "delete_team",
          args: { ...args },
          summary: `删除团队 ${existing.name}（${existing.members.length} 名成员；不会删除成员 Agent 本身）`,
          items: [{ key: "team", label: `团队 ${existing.name}`, before: `${existing.members.length} 名成员`, after: "删除（无法恢复）" }],
        };
        return toolError("confirmation_required", "Deleting a team needs the owner's confirmation.", { proposal });
      }
      deps.admin.deleteTeam(teamId, expectedRevision);
      return ok({ teamId, deleted: true });
    }
    return toolError("unknown_tool", `Unknown team tool: ${name}`);
  } catch (error) {
    return teamError(error);
  }
}
