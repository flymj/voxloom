import { agentConfiguration } from "./agent-configuration.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AdminService } from "../admin/admin-service.ts";
import { AdminAgentDeleteError, AdminAssistantFieldError, AdminConfirmationRequiredError, AdminFeatureDisabledError, AdminKnowledgeSourceError, AdminMcpServerError, AdminRevisionConflictError } from "../admin/admin-service.ts";
import { classifyAgentChange, confirmationKeys, patchFromDefinition } from "../admin/agent-change.ts";
import { ThinkingEffortUnsupportedError } from "../runtime/thinking-profile.ts";
import { applyAgentModelDefault } from "../admin/agent-model-defaults.ts";
import type { AccountStore } from "../accounts/store.ts";
import type { AgentCreateInput } from "../domain.ts";
import { SkillLibraryError } from "../skills/skill-library.ts";
import { LibraryChangedError, sanitizeSkillOrigin } from "../skills/library-chat.ts";
import { hostSkillsFailure } from "../admin/host-skills-route.ts";
import { AgentWorkspaceError } from "../workspaces/agent-workspace-directories.ts";
import { meetsConfirmTier } from "./confirm-tier.ts";
import type { ControlProposal } from "./execute.ts";
import { executeTenantTeamTool } from "./team-tools.ts";
import {
  agentRef, McpToolError, ok, optionalBoolean, optionalInteger, optionalString, parseAgentRef, requireRevision, requireString, TENANT_TEAM_TOOLS, toolError, type McpPrincipal, type ToolOutcome,
} from "./catalog.ts";

export interface TenantAgentWriteDeps {
  admin: AdminService;
  accounts: AccountStore;
  /** The account whose tenant Registry the AdminService owns; a principal may never write another account's Agents. */
  ownerAccountId: string;
  /** The tenant root, for the shared default-model provision. */
  provisionsRoot: string;
  /** True only in personal host-env mode; permits `localPath` on install/update_library_skill. */
  allowLocalSkillPath?: boolean | undefined;
}

/**
 * `create_agent` / `update_agent` against one account's own Registry. The parent forwards these to that account's worker;
 * a single-process deployment calls the same logic with a tenant AdminService.
 */
export async function executeTenantAgentTool(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  try {
    return await executeTenantAgentToolInner(name, args, principal, deps);
  } catch (error) {
    return tenantError(error);
  }
}

/** What to do about a refused field, for the caller that has to fix its request. Host text, addressed to an Agent. */
const CREATE_FIELD_NEXT: Record<string, string> = {
  modelId: "Choose a model from list_models, or omit model to follow the platform default.",
  thinkingEffort: "Omit thinkingEffort (or use \"auto\") to use the model's default; set it later with update_agent if the model supports it.",
  knowloomKbs: "Omit this knowledge base for now; check list_knowledge_bases or create it first, then attach it later with update_agent.",
  mcpServers: "Omit this MCP server for now; check list_mcp_servers or add it first, then mount it later with update_agent.",
  workspaceDirectories: "Use an allowed absolute path or omit workspaceDirectories to use the default Agent home; add directories later with update_agent.",
  serviceProfile: "Fix the invalid serviceProfile field(s) (plain text within length limits) or omit serviceProfile and set it later with update_agent.",
  limits: "Use positive integers (or null) for limits, or omit limits to use defaults.",
  continuousTask: "Pass { enabled: true | false } or omit continuousTask.",
  backupModelId: "Choose a different model from list_models, or omit backupModelId.",
  memoryModelId: "Choose a model from list_models, or omit memoryModelId.",
  skills: "Create the Agent first, then attach skills with attach_agent_skills or update_agent.",
  features: "Omit fields of features disabled on this engine.",
};

const clipProblemMessage = (text: string, max = 180): string => {
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim();
  const chars = Array.from(clean);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
};

/** Bounded so the complete refusal + next steps survive Runtime's 1000-char capability message cap. */
function formatCreateProblems(problems: Array<{ field: string; code: string; message: string; next?: string }>): string {
  const header = `Cannot create Agent (${problems.length} field${problems.length === 1 ? "" : "s"} refused):`;
  const footer = "Fix or omit the refused field(s) and call create_agent again; omitted optional settings can be added later with update_agent.";
  const budget = 860 - header.length - footer.length - 4;
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < problems.length; i++) {
    const problem = problems[i]!;
    const next = problem.next === undefined ? "" : ` Next: ${problem.next}`;
    const line = `- ${problem.field}: ${clipProblemMessage(problem.message)}${next}`;
    if (lines.length > 0 && used + line.length + 1 > budget) {
      lines.push(`- (+${problems.length - i} more field(s))`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return `${header}\n${lines.join("\n")}\n${footer}`;
}

/** A create_agent dry run: one problem per refused field, each with the refusal and the next step; `valid: true` when nothing is refused. */
async function createDryRun(fields: Record<string, unknown>, modelResolved: boolean, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  const problems: Array<{ field: string; code: string; message: string }> = [];
  if (!modelResolved) problems.push({ field: "modelId", code: "default_model_unavailable", message: "No shared default model is available; pass an explicit model." });
  else problems.push(...deps.admin.agentCreateProblems(fields as AgentCreateInput));
  const effortFailed = problems.some(problem => problem.field === "thinkingEffort" || problem.field === "modelId");
  if (typeof fields.thinkingEffort === "string" && typeof fields.modelId === "string" && !effortFailed) {
    try { await deps.admin.assertThinkingEffortOffered(fields.modelId, fields.thinkingEffort, deps.provisionsRoot); } catch (error) {
      if (!(error instanceof ThinkingEffortUnsupportedError)) throw error;
      problems.push({ field: "thinkingEffort", code: error.code, message: error.message });
    }
  }
  if (problems.length === 0) return ok({ dryRun: true, valid: true });
  const detailed = problems.map(problem => ({ ...problem, ...(CREATE_FIELD_NEXT[problem.field] === undefined ? {} : { next: CREATE_FIELD_NEXT[problem.field] }) }));
  const code = detailed.every(problem => problem.code === "unavailable") ? "unavailable" : "invalid_arguments";
  return toolError(code, formatCreateProblems(detailed), { problems: detailed });
}

async function executeTenantAgentToolInner(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  if (principal.anonymous === true || principal.userId === "") return toolError("auth_required", "An authenticated principal is required.");
  if (principal.userId !== deps.ownerAccountId) return toolError("forbidden", "The principal does not match this account.");
  if (name === "create_agent") {
    // `placement` belongs to an owner-approved proposal; a direct create has nowhere to put it and must not silently ignore it.
    if (args.placement !== undefined) throw new McpToolError("invalid_arguments", "placement applies only to a proposed Agent that the owner approves.");
    const displayName = requireString(args.name, "name", 1, 120);
    const model = optionalString(args.model, "model", 1, 200);
    const instructions = optionalString(args.instructions, "instructions", 1, 64_000);
    const access = optionalString(args.access, "access", 1, 16);
    if (access !== undefined && !["off", "registered", "public"].includes(access)) {
      throw new McpToolError("invalid_arguments", "access must be off, registered or public.");
    }
    const a2aPublished = optionalBoolean(args.a2aPublished, "a2aPublished");
    const idempotencyKey = requireString(args.idempotencyKey, "idempotencyKey", 1, 200);
    // Canonical v1 uses a fixed field order and preserves omitted configuration choices, NOT today's resolved defaults.
    const requestDigest = createHash("sha256").update(JSON.stringify({
      version: 1, name: displayName, model: model ?? null, instructions: instructions ?? null,
      access: access ?? null, a2aPublished: a2aPublished ?? null,
      // Configuration is part of the request: reusing a key with different settings is a conflict, never a silent replay.
      configuration: agentConfiguration(args),
    })).digest("hex");
    const reconciliation = () => toolError("idempotency_reconciliation_required", "The prior outcome or request is unknown; reconcile this key before creating another Agent.");
    const dryRun = optionalBoolean(args.dryRun, "dryRun") === true;
    // Skills cannot be set at creation at all, so the same key must not replay an older success for a skills-bearing request.
    if (!dryRun && Array.isArray(args.skills) && args.skills.length > 0) {
      return toolError("invalid_arguments", "Install the Agent first, then select skills with update_agent.");
    }
    const replay = (): ToolOutcome | null => {
      const prior = deps.accounts.mcpIdempotencyRecord(principal.userId, name, idempotencyKey);
      if (prior === null) return null;
      if (prior.requestDigest === null) return reconciliation();
      if (prior.requestDigest !== requestDigest) return toolError("idempotency_conflict", "The idempotencyKey was used with different Agent configuration.");
      if (prior.response === null || typeof prior.response !== "object" || Array.isArray(prior.response) || Object.keys(prior.response).length === 0) {
        return reconciliation();
      }
      return ok(prior.response);
    };
    // A durable replay must work even if the default model has changed or the catalog is now unavailable.
    // A dry run never replays (nor claims) a key: it only reports what the create would refuse.
    const prior = dryRun ? null : replay();
    if (prior !== null) return prior;
    const fields: Record<string, unknown> = {
      displayName,
      ...(model === undefined ? {} : { modelId: model }),
      ...(instructions === undefined ? {} : { instructions }),
      ...(access === undefined ? {} : { pzoneAccess: access }),
      ...(a2aPublished === undefined ? {} : { a2aPublished }),
      ...agentConfiguration(args, { includeSkills: dryRun }),
    };
    const resolved = await applyAgentModelDefault(fields, { provisionsRoot: deps.provisionsRoot, loadCatalog: async () => await deps.admin.modelConfig() });
    // dryRun: every check the create would run, each field on its own, nothing claimed or written. The answer says which fields would be
    // refused, why, and what to do instead, so a caller (an Agent proposing the create) can fix the request before anyone approves it.
    if (dryRun) return await createDryRun(fields, resolved.ok, deps);
    // An effort the model does not offer is refused before any idempotency claim exists (a later retry with a valid effort is a new request).
    if (resolved.ok && typeof fields.thinkingEffort === "string" && typeof fields.modelId === "string") {
      await deps.admin.assertThinkingEffortOffered(fields.modelId, fields.thinkingEffort, deps.provisionsRoot);
    }
    return deps.accounts.mcpIdempotencyTransaction(() => {
      // Another caller may have committed while model resolution was awaiting. Check even on resolution failure.
      const current = replay();
      if (current !== null) return current;
      if (!resolved.ok) return toolError("default_model_unavailable", "No shared default model is available; pass an explicit model.");
      if (!deps.accounts.claimMcpIdempotency(principal.userId, name, idempotencyKey, Date.now(), requestDigest)) {
        throw new Error("MCP idempotency claim was not persisted");
      }
      const created = deps.admin.createAgent(fields as AgentCreateInput);
      const payload = {
        agentId: created.agentId, revision: created.revision, ref: agentRef({ ownerAccountId: deps.ownerAccountId, agentId: created.agentId }),
        name: created.displayName, modelId: created.modelId, modelSource: resolved.modelSource,
        ...(resolved.modelSource === "platform_default" ? { effectiveModelId: resolved.effectiveModelId } : {}),
        access: created.pzoneAccess, a2aPublished: created.a2aPublished, serviceProfile: created.serviceProfile,
        discloseKnowledgeSources: created.discloseKnowledgeSources, discloseCodePaths: created.discloseCodePaths,
        thinkingEffort: created.thinkingEffort,
        knowloomKbs: created.knowloomKbs, mcpServers: created.mcpServers,
        workspaceDirectories: created.workspaceDirectories, limits: created.limits, continuousTask: created.continuousTask,
      };
      // Let failures escape: the claim, Agent (including revisions), and receipt commit or roll back together.
      deps.accounts.completeMcpIdempotency(principal.userId, name, idempotencyKey, payload);
      return ok(payload);
    });
  }
  if (name === "update_agent") {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    const displayName = optionalString(args.name, "name", 1, 120);
    const model = optionalString(args.model, "model", 1, 200);
    const instructions = optionalString(args.instructions, "instructions", 1, 64_000);
    const access = optionalString(args.access, "access", 1, 16);
    if (access !== undefined && !["off", "registered", "public"].includes(access)) {
      throw new McpToolError("invalid_arguments", "access must be off, registered or public.");
    }
    const a2aPublished = optionalBoolean(args.a2aPublished, "a2aPublished");
    const enabled = optionalBoolean(args.enabled, "enabled");
    const configuration = agentConfiguration(args, { includeSkills: true });
    // Under OpenAI strict tool schemas, nullable optional fields (thinkingEffort, backupModelId, memoryModelId)
    // are always emitted as null when untouched. Treat null-only placeholders as omitted on pure enabled toggles.
    const hasEffectiveConfiguration = enabled !== undefined
      ? Object.values(configuration).some(value => value !== null)
      : Object.keys(configuration).length > 0;
    const dryRun = optionalBoolean(args.dryRun, "dryRun") ?? false;
    // A model may propose a widening change but never confirm it on the owner's behalf: there is no caller-supplied
    // acknowledgement on this channel. The owner confirms in an interactive CLI/Console session.
    if (args.acknowledged !== undefined) {
      throw new McpToolError("confirmation_required", "Capability-widening changes cannot be acknowledged over MCP. Ask the owner to confirm in the app or an interactive terminal.");
    }
    if (displayName === undefined && model === undefined && instructions === undefined && access === undefined && a2aPublished === undefined && !hasEffectiveConfiguration && enabled === undefined) {
      throw new McpToolError("invalid_arguments", "At least one Agent field or enabled is required.");
    }
    if (enabled !== undefined && (displayName !== undefined || model !== undefined || instructions !== undefined || access !== undefined || a2aPublished !== undefined || hasEffectiveConfiguration)) {
      throw new McpToolError("invalid_arguments", "enabled is a separate state change; send it alone.");
    }
    try {
      if (enabled !== undefined) {
        if (dryRun) return toolError("invalid_arguments", "dryRun applies to configuration patches, not enabled state changes.");
        const toggled = deps.admin.setAgentEnabled(ref.agentId, enabled, expectedRevision);
        return ok({
          agentId: toggled.agentId, revision: toggled.revision, ref: agentRef({ ownerAccountId: deps.ownerAccountId, agentId: toggled.agentId }),
          name: toggled.displayName, enabled: toggled.enabled,
        });
      }
      const patch = {
        ...(displayName === undefined ? {} : { displayName }), ...(model === undefined ? {} : { modelId: model }),
        ...(instructions === undefined ? {} : { instructions }),
        ...(access === undefined ? {} : { pzoneAccess: access as "off" | "registered" | "public" }),
        ...(a2aPublished === undefined ? {} : { a2aPublished }),
        ...configuration,
      };
      // The effort that will be saved must be one the model that will be saved offers (also when only the model changes).
      await deps.admin.assertAgentPatchThinkingEffort(ref.agentId, { modelId: model, thinkingEffort: configuration.thinkingEffort as string | null | undefined }, deps.provisionsRoot);
      if (dryRun) return ok({ ...deps.admin.previewAgentPatch(ref.agentId, expectedRevision, patch), dryRun: true });
      // An owner-interactive run carries the owner's presence: confirm-tier items are pre-acknowledged.
      // D3 (instructions wait for an explicit owner decision) is enforced at the chat door's preview, before this call.
      const acknowledged = principal.ownerConfirmed === true
        ? confirmationKeys(deps.admin.classifyAgentPatch(ref.agentId, patch as Partial<AgentCreateInput>).items)
        : [];
      const { agent: updated } = deps.admin.applyAgentAssistantPatch({
        agentId: ref.agentId, expectedRevision, patch, acknowledged, source: "assistant", actor: principal.userId,
      });
      return ok({
        agentId: updated.agentId, revision: updated.revision, ref: agentRef({ ownerAccountId: deps.ownerAccountId, agentId: updated.agentId }),
        name: updated.displayName, modelId: updated.modelId, access: updated.pzoneAccess, a2aPublished: updated.a2aPublished,
        serviceProfile: updated.serviceProfile, discloseKnowledgeSources: updated.discloseKnowledgeSources,
        discloseCodePaths: updated.discloseCodePaths, thinkingEffort: updated.thinkingEffort,
        skills: updated.skills, knowloomKbs: updated.knowloomKbs, mcpServers: updated.mcpServers,
        workspaceDirectories: updated.workspaceDirectories, limits: updated.limits, continuousTask: updated.continuousTask,
      });
    } catch (error) {
      return tenantError(error);
    }
  }
  if (name === "list_library_skills") {
    // The owner's own library, as the app and the model may see it: names, descriptions and levels. Never a path or a digest of the files.
    return ok({ skills: deps.admin.listLibrarySkills().map(({ name: skill, description, level }) => ({ name: skill, description, level })) });
  }
  if (name === "attach_agent_skills") return await attachAgentSkills(args, principal, deps);
  if (name === "detach_agent_skills") return detachAgentSkills(args, principal, deps);
  if (name === "inspect_library_skill") return inspectLibrarySkillTool(args, deps);
  if (name === "install_library_skill") return await installLibrarySkill(args, principal, deps);
  if (name === "update_library_skill") return await updateLibrarySkillTool(args, principal, deps);
  if (name === "remove_library_skill") return removeLibrarySkillTool(args, principal, deps);
  if (name === "install_agent_skill") return await installAgentSkillTool(args, principal, deps);
  if (name === "list_agent_skills") return listAgentSkillsTool(args, deps);
  if (name === "remove_agent_skill") return removeAgentSkillTool(args, principal, deps);
  if (name === "delete_agent") {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    try {
      deps.admin.deleteAgent(ref.agentId, expectedRevision);
      return ok({ deleted: true, agentId: ref.agentId, ref: agentRef(ref) });
    } catch (error) {
      return tenantError(error);
    }
  }
  if (name === "list_agent_revisions") {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const limit = optionalInteger(args.limit, "limit", 1, 50) ?? 20;
    try {
      const revisions = deps.admin.listAgentRevisions(ref.agentId, limit);
      return ok({ ref: agentRef(ref), agentId: ref.agentId, revisions });
    } catch (error) {
      return tenantError(error);
    }
  }
  if (name === "restore_agent_revision") {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const revision = requireRevision(args.revision, "revision");
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    try {
      const current = deps.admin.agent(ref.agentId);
      if (current.revision !== expectedRevision) throw new AdminRevisionConflictError(current.revision);
      const oldDef = deps.admin.agentRevision(ref.agentId, revision);
      const { patch, skipped } = patchFromDefinition(oldDef, current);
      const diff = deps.admin.classifyAgentPatch(ref.agentId, patch as Partial<AgentCreateInput>);
      const acks = confirmationKeys(diff.items);
      if (principal.ownerConfirmed !== true && meetsConfirmTier(principal)) {
        const items: ControlProposal["items"] = diff.items.length > 0
          ? diff.items.map(item => ({
            key: item.key,
            label: `${item.field}（${item.tier === "confirm" ? "需确认" : "可覆盖"}）`,
            before: typeof item.before === "string" ? item.before.slice(0, 80) : JSON.stringify(item.before)?.slice(0, 80) ?? "null",
            after: typeof item.after === "string" ? item.after.slice(0, 80) : JSON.stringify(item.after)?.slice(0, 80) ?? "null",
          }))
          : [{ key: "noop", label: "无差异可恢复", before: `v${current.revision}`, after: `v${revision}` }];
        if (skipped.length > 0) {
          items.push({ key: "skipped", label: "保持不变的只读字段", before: skipped.join(", "), after: "跳过不回滚" });
        }
        const proposal: ControlProposal = {
          tool: "restore_agent_revision",
          agentId: ref.agentId,
          args: { ref: args.ref, revision, expectedRevision },
          summary: `将 Agent ${current.displayName} 恢复到历史版本 v${revision}`,
          items,
        };
        return toolError("confirmation_required", "Restoring an Agent revision needs the owner's approval.", { proposal });
      }
      const restored = deps.admin.restoreAgentRevision({
        agentId: ref.agentId,
        revision,
        expectedRevision,
        acknowledged: acks,
        actor: principal.userId,
      });
      return ok({
        agentId: restored.agent.agentId,
        ref: agentRef(ref),
        revision: restored.agent.revision,
        restoredFrom: revision,
        changedFields: restored.items.map(item => item.field),
        skipped: restored.skipped,
      });
    } catch (error) {
      return tenantError(error);
    }
  }
  if (TENANT_TEAM_TOOLS.has(name)) {
    return executeTenantTeamTool(name, args, principal, { admin: deps.admin, ownerAccountId: deps.ownerAccountId });
  }
  return toolError("unknown_tool", `Unknown tool: ${name}`);
}

const LEVEL_LABEL: Record<string, string> = { read: "只读", write: "可写", high: "高风险" };

/**
 * Attaches library skills to an owned Agent. Giving an Agent a skill widens it, so a call the owner has not approved only builds the
 * host-written proposal (names and access levels read from the library, never from the arguments); the owner's approval re-runs
 * the frozen call with `principal.ownerConfirmed`, which only the parent can set. The frozen call carries the library digests the
 * owner saw, so a skill that changed in between is refused rather than attached.
 */
async function attachAgentSkills(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  try {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    if (!Array.isArray(args.skills) || args.skills.length < 1 || args.skills.length > 16) throw new McpToolError("invalid_arguments", "skills must list 1-16 library skill names.");
    const names = [...new Set((args.skills as unknown[]).map(item => requireString(item, "skills[]", 1, 128)))];
    const agent = deps.admin.agent(ref.agentId);
    if (agent.kind !== "local") throw new McpToolError("invalid_arguments", "Only a local Agent can be given skills.");
    if (agent.revision !== expectedRevision) throw new AdminRevisionConflictError(agent.revision);
    const library = new Map(deps.admin.listLibrarySkills().map(entry => [entry.name, entry] as const));
    const missing = names.filter(item => !library.has(item));
    if (missing.length > 0) return toolError("skill_not_found", `Not in the skill library: ${missing.slice(0, 8).join(", ")}. Call list_library_skills for the names.`);
    const attachedByName = new Map((agent.skills ?? []).map(skill => [skill.name, skill.digest] as const));
    const toAdd = names.filter(item => attachedByName.get(item) !== library.get(item)!.digest);
    if (toAdd.length === 0) return ok({ agentId: agent.agentId, revision: agent.revision, ref: agentRef(ref), attached: [], unchanged: true, skills: [...attachedByName.keys()] });
    if (principal.ownerConfirmed !== true) {
      const proposal: ControlProposal = {
        tool: "attach_agent_skills", agentId: agent.agentId,
        args: { ref: args.ref, expectedRevision, skills: toAdd, libraryDigests: Object.fromEntries(toAdd.map(item => [item, library.get(item)!.digest])) },
        summary: `为 Agent ${agent.displayName} 添加技能：${toAdd.slice(0, 5).join("、")}${toAdd.length > 5 ? " 等" : ""}`,
        items: toAdd.map(item => ({
          key: `skills+:${item}`,
          label: `技能 ${item}`,
          before: attachedByName.has(item) ? "已启用（旧版本）" : "未启用",
          after: `启用（访问级别：${LEVEL_LABEL[library.get(item)!.level] ?? library.get(item)!.level}）`,
        })),
      };
      return toolError("confirmation_required", "Giving an Agent a skill needs the owner's approval; it is applied after they approve the listed skills.", { proposal });
    }
    // The owner approved exactly these skills at these digests.
    const frozen = typeof args.libraryDigests === "object" && args.libraryDigests !== null ? args.libraryDigests as Record<string, unknown> : null;
    if (frozen === null || toAdd.some(item => frozen[item] !== library.get(item)!.digest)) return toolError("skill_changed", "A skill in the library changed after it was shown to the owner; ask again.");
    const installed = new Map(deps.admin.listAgentSkills(agent.agentId).map(item => [item.name, item.digest] as const));
    for (const item of toAdd) {
      const currentDigest = installed.get(item);
      if (currentDigest !== library.get(item)!.digest) {
        deps.admin.installAgentSkillFromLibrary(agent.agentId, item, { force: currentDigest !== undefined });
      }
    }
    const replacing = new Set(toAdd);
    const refs = [...(agent.skills ?? []).filter(skill => !replacing.has(skill.name)), ...deps.admin.resolveAgentSkills(agent.agentId, toAdd)];
    const { agent: updated } = deps.admin.applyAgentAssistantPatch({
      agentId: agent.agentId, expectedRevision, patch: { skills: refs }, acknowledged: toAdd.flatMap(item => [`skills+:${item}`, `skills~:${item}`]), source: "assistant", actor: principal.userId,
    });
    return ok({ agentId: updated.agentId, revision: updated.revision, ref: agentRef(ref), attached: toAdd, skills: updated.skills.map(skill => skill.name) });
  } catch (error) {
    if (error instanceof SkillLibraryError) return toolError(error.code === "skill_exists" ? "skill_conflict" : error.code, error.message);
    return tenantError(error);
  }
}

async function detachAgentSkills(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  try {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    if (!Array.isArray(args.skills) || args.skills.length < 1 || args.skills.length > 64) {
      throw new McpToolError("invalid_arguments", "skills must list 1-64 skill names.");
    }
    const toRemove = new Set((args.skills as unknown[]).map(item => requireString(item, "skills[]", 1, 128)));
    const agent = deps.admin.agent(ref.agentId);
    if (agent.kind !== "local") throw new McpToolError("invalid_arguments", "Only a local Agent has attached skills.");
    if (agent.revision !== expectedRevision) throw new AdminRevisionConflictError(agent.revision);
    const current = agent.skills ?? [];
    const detached = current.filter(skill => toRemove.has(skill.name)).map(skill => skill.name);
    if (detached.length === 0) {
      return ok({ agentId: agent.agentId, revision: agent.revision, ref: agentRef(ref), detached: [], unchanged: true, skills: current.map(skill => skill.name) });
    }
    const remaining = current.filter(skill => !toRemove.has(skill.name));
    const { agent: updated } = deps.admin.applyAgentAssistantPatch({
      agentId: agent.agentId,
      expectedRevision,
      patch: { skills: remaining },
      acknowledged: [],
      source: "assistant",
      actor: principal.userId,
    });
    return ok({ agentId: updated.agentId, revision: updated.revision, ref: agentRef(ref), detached, skills: updated.skills.map(skill => skill.name) });
  } catch (error) {
    return tenantError(error);
  }
}

function inspectLibrarySkillTool(args: Record<string, unknown>, deps: TenantAgentWriteDeps): ToolOutcome {
  try {
    const name = requireString(args.name, "name", 1, 128);
    return ok(deps.admin.inspectLibrarySkill(name));
  } catch (error) {
    return librarySkillError(error);
  }
}

/** Longer than the 75 s archive download bound: resolving a link is the slow part of a library install. */
export const LIBRARY_INSTALL_TIMEOUT_MS = 140_000;

/**
 * Adds skills to the account's skill library, which every Agent of the account sees, so the call is proposed only. The proposal
 * names each skill with its access level (host-read, never from the arguments) and freezes the content digests; the approved
 * call installs exactly those or nothing (`skill_changed`). The source is a Git/archive/SKILL.md link, `fromAgent`, or in
 * personal host-env mode `localPath`.
 */
async function installLibrarySkill(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  try {
    const force = args.force === true;
    const source = args.source === undefined ? undefined : requireString(args.source, "source", 1, 2048);
    const from = args.fromAgent;
    const localPath = args.localPath === undefined ? undefined : requireString(args.localPath, "localPath", 1, 2048);
    const providedCount = (source !== undefined ? 1 : 0) + (from !== undefined ? 1 : 0) + (localPath !== undefined ? 1 : 0);
    if (providedCount !== 1) throw new McpToolError("invalid_arguments", "Give exactly one of source, fromAgent, or localPath.");
    if (localPath !== undefined && deps.allowLocalSkillPath !== true) {
      return toolError("unavailable", "Installing library skills from localPath is only available in personal host-env mode.");
    }
    const link = source === undefined ? undefined : {
      source, ...(args.ref === undefined ? {} : { ref: requireString(args.ref, "ref", 1, 512) }),
      ...(args.subdirectory === undefined ? {} : { subdirectory: requireString(args.subdirectory, "subdirectory", 1, 1024) }),
    };
    let agentSkill: { agentId: string; ref: string; name: string; displayName: string } | undefined;
    if (from !== undefined) {
      if (typeof from !== "object" || from === null || Array.isArray(from)) throw new McpToolError("invalid_arguments", "fromAgent must be { ref, skill }.");
      const record = from as Record<string, unknown>;
      const ref = parseAgentRef(record.ref);
      if (ref === null) throw new McpToolError("invalid_arguments", "fromAgent.ref must be `<ownerAccountId>/<agentId>`.");
      if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
      agentSkill = { agentId: ref.agentId, ref: agentRef(ref), name: requireString(record.skill, "fromAgent.skill", 1, 128), displayName: deps.admin.agent(ref.agentId).displayName };
    }
    const signal = AbortSignal.timeout(LIBRARY_INSTALL_TIMEOUT_MS);
    if (principal.ownerConfirmed !== true) {
      let candidates: Awaited<ReturnType<typeof deps.admin.previewLibraryLink>>;
      let canonicalPath: string | undefined;
      if (localPath !== undefined) {
        const preview = await deps.admin.previewLibraryLocalPath(localPath);
        canonicalPath = preview.canonicalPath;
        candidates = preview.candidates;
      } else if (agentSkill !== undefined) {
        candidates = [await deps.admin.previewLibraryFromAgent(agentSkill.agentId, agentSkill.name)];
      } else {
        candidates = await deps.admin.previewLibraryLink(link!, signal);
      }
      const replacing = candidates.filter(item => item.replaces).map(item => item.name);
      if (replacing.length > 0 && !force) return toolError("skill_exists", `Already in the skill library: ${replacing.slice(0, 8).join(", ")}. Ask the owner whether to replace it, then call again with force: true.`);
      const names = candidates.map(item => item.name);
      const proposal: ControlProposal = {
        tool: "install_library_skill",
        args: {
          ...(link ?? {}),
          ...(agentSkill === undefined ? {} : { fromAgent: { ref: agentSkill.ref, skill: agentSkill.name } }),
          ...(canonicalPath === undefined ? {} : { localPath: canonicalPath }),
          force,
          libraryDigests: Object.fromEntries(candidates.map(item => [item.name, item.digest])),
        },
        summary: `把技能加入你的技能库（你所有的 Agent 都会看到）：${names.slice(0, 5).join("、")}${names.length > 5 ? " 等" : ""}${agentSkill !== undefined ? `（来自 Agent ${agentSkill.displayName}）` : canonicalPath !== undefined ? `（本机目录 ${canonicalPath}）` : ""}`,
        items: [
          ...(canonicalPath === undefined ? [] : [{ key: "localPath", label: "规范路径", before: "—", after: canonicalPath }]),
          ...candidates.map(item => ({ key: `library+:${item.name}`, label: `技能库 ${item.name}`, before: item.replaces ? "已在技能库（将被替换）" : "不在技能库", after: `加入技能库（访问级别：${LEVEL_LABEL[item.level] ?? item.level}）` })),
        ],
      };
      return toolError("confirmation_required", "Adding skills to the account's skill library needs the owner's approval; they are installed after the owner approves the listed skills.", { proposal });
    }
    const frozen = typeof args.libraryDigests === "object" && args.libraryDigests !== null && !Array.isArray(args.libraryDigests) ? args.libraryDigests as Record<string, unknown> : null;
    if (frozen === null || Object.values(frozen).some(digest => typeof digest !== "string")) return toolError("skill_changed", "The approved skills are missing from the call; ask again.");
    const expect = frozen as Record<string, string>;
    const installed = localPath !== undefined
      ? (await deps.admin.installLibraryLocalPath(localPath, expect, { force, actor: principal.userId })).entries
      : agentSkill === undefined
        ? await deps.admin.installLibraryLink(link!, expect, { force, actor: principal.userId, signal })
        : [await deps.admin.installLibraryFromAgent(agentSkill.agentId, agentSkill.name, expect[agentSkill.name] ?? "", { force, actor: principal.userId })];
    return ok({ installed: installed.map(entry => ({ name: entry.name, level: entry.level })), library: deps.admin.listLibrarySkills().map(entry => entry.name) });
  } catch (error) {
    return librarySkillError(error);
  }
}

async function updateLibrarySkillTool(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  try {
    const name = requireString(args.name, "name", 1, 128);
    const source = args.source === undefined ? undefined : requireString(args.source, "source", 1, 2048);
    const from = args.fromAgent;
    const localPath = args.localPath === undefined ? undefined : requireString(args.localPath, "localPath", 1, 2048);
    const providedCount = (source !== undefined ? 1 : 0) + (from !== undefined ? 1 : 0) + (localPath !== undefined ? 1 : 0);
    if (providedCount > 1) throw new McpToolError("invalid_arguments", "Specify at most one of source, fromAgent, or localPath.");
    if (localPath !== undefined && deps.allowLocalSkillPath !== true) {
      return toolError("unavailable", "Updating library skills from localPath is only available in personal host-env mode.");
    }
    let fromAgent: { agentId: string; ref: string; displayName: string; skill: string } | undefined;
    if (from !== undefined) {
      if (typeof from !== "object" || from === null || Array.isArray(from)) throw new McpToolError("invalid_arguments", "fromAgent must be { ref, skill }.");
      const record = from as Record<string, unknown>;
      const ref = parseAgentRef(record.ref);
      if (ref === null) throw new McpToolError("invalid_arguments", "fromAgent.ref must be `<ownerAccountId>/<agentId>`.");
      if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
      fromAgent = { agentId: ref.agentId, ref: agentRef(ref), displayName: deps.admin.agent(ref.agentId).displayName, skill: requireString(record.skill, "fromAgent.skill", 1, 128) };
    }
    const input = {
      ...(source === undefined ? {} : { source, ...(args.ref === undefined ? {} : { ref: requireString(args.ref, "ref", 1, 512) }), ...(args.subdirectory === undefined ? {} : { subdirectory: requireString(args.subdirectory, "subdirectory", 1, 1024) }) }),
      ...(fromAgent === undefined ? {} : { fromAgent }),
      ...(localPath === undefined ? {} : { localPath }),
    };
    const signal = AbortSignal.timeout(LIBRARY_INSTALL_TIMEOUT_MS);
    const preview = await deps.admin.previewLibrarySkillUpdate(name, input, { allowLocalPath: deps.allowLocalSkillPath === true, signal });
    if (principal.ownerConfirmed !== true) {
      const proposal: ControlProposal = {
        tool: "update_library_skill",
        args: {
          name,
          ...(preview.resolved.source === undefined ? {} : { source: preview.resolved.source }),
          ...(preview.resolved.ref === undefined ? {} : { ref: preview.resolved.ref }),
          ...(preview.resolved.subdirectory === undefined ? {} : { subdirectory: preview.resolved.subdirectory }),
          ...(preview.resolved.fromAgent === undefined ? {} : { fromAgent: { ref: preview.resolved.fromAgent.ref, skill: preview.resolved.fromAgent.skill } }),
          ...(preview.resolved.localPath === undefined ? {} : { localPath: preview.resolved.localPath }),
          targetDigest: preview.candidate.digest,
        },
        summary: `更新技能库技能 ${name}`,
        items: [
          { key: "source", label: "来源", before: "当前已安装", after: preview.sourceSummary },
          { key: `library~:${name}`, label: `技能 ${name}`, before: `${LEVEL_LABEL[preview.current.level] ?? preview.current.level}（${preview.current.digest.slice(0, 8)}）`, after: `${LEVEL_LABEL[preview.candidate.level] ?? preview.candidate.level}（${preview.candidate.digest.slice(0, 8)}）` },
        ],
      };
      return toolError("confirmation_required", "Updating a library skill needs the owner's approval with digest verification.", { proposal });
    }
    const frozenDigest = typeof args.targetDigest === "string" ? args.targetDigest : null;
    if (frozenDigest === null || frozenDigest !== preview.candidate.digest) {
      return toolError("skill_changed", "The skill source changed after it was shown to the owner; ask again.");
    }
    const updated = await deps.admin.applyLibrarySkillUpdate(name, frozenDigest, preview.resolved, {
      allowLocalPath: deps.allowLocalSkillPath === true,
      actor: principal.userId,
      signal,
    });
    return ok({ updated: { name: updated.name, level: updated.level, digest: updated.digest } });
  } catch (error) {
    return librarySkillError(error);
  }
}

/** Removing a skill from the library cannot be undone (Agents that were given it keep their own copy), so it is proposed first. */
function removeLibrarySkillTool(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): ToolOutcome {
  try {
    const skill = requireString(args.name, "name", 1, 128);
    const entry = deps.admin.listLibrarySkills().find(item => item.name === skill);
    if (entry === undefined) return toolError("skill_not_found", `The skill library has no skill named ${skill}. Call list_library_skills for the names.`);
    if (principal.ownerConfirmed !== true) {
      const proposal: ControlProposal = {
        tool: "remove_library_skill", args: { name: skill, libraryDigests: { [skill]: entry.digest } },
        summary: `从你的技能库删除技能 ${skill}（已经装到某个 Agent 上的副本不受影响）`,
        items: [{ key: `library-:${skill}`, label: `技能库 ${skill}`, before: `在技能库（访问级别：${LEVEL_LABEL[entry.level] ?? entry.level}）`, after: "删除" }],
      };
      return toolError("confirmation_required", "Removing a skill from the account's skill library needs the owner's approval.", { proposal });
    }
    const frozen = typeof args.libraryDigests === "object" && args.libraryDigests !== null ? (args.libraryDigests as Record<string, unknown>)[skill] : undefined;
    if (frozen !== entry.digest) return toolError("skill_changed", "The skill changed after it was shown to the owner; ask again.");
    deps.admin.removeLibrarySkill(skill, principal.userId);
    return ok({ removed: skill, library: deps.admin.listLibrarySkills().map(item => item.name) });
  } catch (error) {
    return librarySkillError(error);
  }
}

function listAgentSkillsTool(args: Record<string, unknown>, deps: TenantAgentWriteDeps): ToolOutcome {
  try {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const agent = deps.admin.agent(ref.agentId);
    if (agent.kind !== "local") throw new McpToolError("invalid_arguments", "Only a local Agent has skills.");
    const installed = deps.admin.listAgentSkills(agent.agentId);
    const library = deps.admin.listLibrarySkills();
    const enabledByName = new Map((agent.skills ?? []).map(skill => [skill.name, skill.digest] as const));
    const libraryByName = new Map(library.map(entry => [entry.name, entry] as const));
    return ok({
      agentId: agent.agentId,
      ref: agentRef(ref),
      name: agent.displayName,
      revision: agent.revision,
      enabled: (agent.skills ?? []).map(skill => ({ name: skill.name, digest: skill.digest })),
      installed: installed.map(item => {
        const lib = libraryByName.get(item.name);
        return {
          name: item.name,
          description: item.description,
          digest: item.digest,
          level: item.level,
          enabled: enabledByName.get(item.name) === item.digest,
          source: sanitizeSkillOrigin(item.source),
          shadowsLibrary: lib !== undefined,
          libraryDigestDiffers: lib !== undefined && lib.digest !== item.digest,
        };
      }),
      library: library.map(entry => ({
        name: entry.name,
        description: entry.description,
        level: entry.level,
        active: !enabledByName.has(entry.name),
        shadowedByAgent: enabledByName.has(entry.name),
      })),
    });
  } catch (error) {
    return librarySkillError(error);
  }
}

async function installAgentSkillTool(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  try {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const target = deps.admin.agent(ref.agentId);
    if (target.kind !== "local") throw new McpToolError("invalid_arguments", "Only a local Agent can be given skills.");
    const force = args.force === true;
    const enable = args.enable === undefined ? true : optionalBoolean(args.enable, "enable") === true;
    const source = args.source === undefined ? undefined : requireString(args.source, "source", 1, 2048);
    const from = args.fromAgent;
    const localPath = args.localPath === undefined ? undefined : requireString(args.localPath, "localPath", 1, 2048);
    const librarySkill = args.librarySkill === undefined ? undefined : requireString(args.librarySkill, "librarySkill", 1, 128);
    const providedCount = (source !== undefined ? 1 : 0) + (from !== undefined ? 1 : 0) + (localPath !== undefined ? 1 : 0) + (librarySkill !== undefined ? 1 : 0);
    if (providedCount !== 1) throw new McpToolError("invalid_arguments", "Give exactly one of source, localPath, fromAgent, or librarySkill.");
    if (localPath !== undefined && deps.allowLocalSkillPath !== true) {
      return toolError("unavailable", "Installing Agent skills from localPath is only available in personal host-env mode.");
    }
    const link = source === undefined ? undefined : {
      source,
      ...(args.gitRef === undefined ? {} : { ref: requireString(args.gitRef, "gitRef", 1, 512) }),
      ...(args.subdirectory === undefined ? {} : { subdirectory: requireString(args.subdirectory, "subdirectory", 1, 1024) }),
    };
    let sourceAgent: { agentId: string; ref: string; name: string; displayName: string } | undefined;
    if (from !== undefined) {
      if (typeof from !== "object" || from === null || Array.isArray(from)) throw new McpToolError("invalid_arguments", "fromAgent must be { ref, skill }.");
      const record = from as Record<string, unknown>;
      const parsedFrom = parseAgentRef(record.ref);
      if (parsedFrom === null) throw new McpToolError("invalid_arguments", "fromAgent.ref must be `<ownerAccountId>/<agentId>`.");
      if (parsedFrom.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Source Agent not found or not owned by this principal.");
      sourceAgent = { agentId: parsedFrom.agentId, ref: agentRef(parsedFrom), name: requireString(record.skill, "fromAgent.skill", 1, 128), displayName: deps.admin.agent(parsedFrom.agentId).displayName };
    }
    const signal = AbortSignal.timeout(LIBRARY_INSTALL_TIMEOUT_MS);
    if (principal.ownerConfirmed !== true) {
      let candidates: Awaited<ReturnType<typeof deps.admin.previewAgentSkillInstallLink>>;
      let canonicalPath: string | undefined;
      if (localPath !== undefined) {
        const preview = await deps.admin.previewAgentSkillInstallLocalPath(target.agentId, localPath);
        canonicalPath = preview.canonicalPath;
        candidates = preview.candidates;
      } else if (sourceAgent !== undefined) {
        candidates = [await deps.admin.previewAgentSkillInstallFromAgent(target.agentId, sourceAgent.agentId, sourceAgent.name)];
      } else if (librarySkill !== undefined) {
        candidates = [await deps.admin.previewAgentSkillInstallFromLibrary(target.agentId, librarySkill)];
      } else {
        candidates = await deps.admin.previewAgentSkillInstallLink(target.agentId, link!, signal);
      }
      const replacing = candidates.filter(item => item.replaces).map(item => item.name);
      if (replacing.length > 0 && !force) {
        return toolError("skill_exists", `Already installed on Agent ${target.displayName}: ${replacing.slice(0, 8).join(", ")}. Ask the owner whether to replace it, then call again with force: true.`);
      }
      const names = candidates.map(item => item.name);
      const originLabel = sourceAgent !== undefined
        ? `（来自 Agent ${sourceAgent.displayName}）`
        : canonicalPath !== undefined
          ? `（本机目录 ${canonicalPath}）`
          : librarySkill !== undefined
            ? "（来自技能库）"
            : "";
      const proposal: ControlProposal = {
        tool: "install_agent_skill",
        agentId: target.agentId,
        args: {
          ref: agentRef(ref),
          ...(link === undefined ? {} : { source: link.source, ...(link.ref === undefined ? {} : { gitRef: link.ref }), ...(link.subdirectory === undefined ? {} : { subdirectory: link.subdirectory }) }),
          ...(sourceAgent === undefined ? {} : { fromAgent: { ref: sourceAgent.ref, skill: sourceAgent.name } }),
          ...(canonicalPath === undefined ? {} : { localPath: canonicalPath }),
          ...(librarySkill === undefined ? {} : { librarySkill }),
          enable,
          force,
          skillDigests: Object.fromEntries(candidates.map(item => [item.name, item.digest])),
        },
        summary: `为 Agent ${target.displayName} 安装${enable ? "并启用" : ""}技能：${names.slice(0, 5).join("、")}${names.length > 5 ? " 等" : ""}${originLabel}`,
        items: [
          ...(canonicalPath === undefined ? [] : [{ key: "localPath", label: "规范路径", before: "—", after: canonicalPath }]),
          ...candidates.map(item => ({
            key: `agent-skill+:${item.name}`,
            label: `技能 ${item.name}`,
            before: item.replaces ? "已安装（将被替换）" : "未安装",
            after: `${enable ? "安装并启用" : "仅安装"}（访问级别：${LEVEL_LABEL[item.level] ?? item.level}）`,
          })),
        ],
      };
      return toolError("confirmation_required", "Installing skills onto an Agent needs the owner's approval; they are installed after the owner approves the listed skills.", { proposal });
    }
    const frozen = typeof args.skillDigests === "object" && args.skillDigests !== null && !Array.isArray(args.skillDigests)
      ? args.skillDigests as Record<string, unknown>
      : null;
    if (frozen === null || Object.keys(frozen).length === 0 || Object.values(frozen).some(digest => typeof digest !== "string")) {
      return toolError("skill_changed", "The approved skills are missing from the call; ask again.");
    }
    const expect = frozen as Record<string, string>;
    let installedPackages;
    if (localPath !== undefined) {
      installedPackages = (await deps.admin.installAgentSkillFromLocalPath(target.agentId, localPath, expect, { force })).packages;
    } else if (sourceAgent !== undefined) {
      installedPackages = [await deps.admin.installAgentSkillFromOtherAgent(target.agentId, sourceAgent.agentId, sourceAgent.name, expect[sourceAgent.name] ?? "", { force })];
    } else if (librarySkill !== undefined) {
      const current = await deps.admin.previewAgentSkillInstallFromLibrary(target.agentId, librarySkill);
      if (expect[librarySkill] !== current.digest) throw new LibraryChangedError();
      installedPackages = [deps.admin.installAgentSkillFromLibrary(target.agentId, librarySkill, { force })];
    } else {
      installedPackages = await deps.admin.installAgentSkillFromLink(target.agentId, link!, expect, { force, signal });
    }
    const installedNames = installedPackages.map(pkg => pkg.name);
    let current = deps.admin.agent(target.agentId);
    if (enable && installedNames.length > 0) {
      const replacing = new Set(installedNames);
      const nextRefs = [
        ...(current.skills ?? []).filter(skill => !replacing.has(skill.name)),
        ...deps.admin.resolveAgentSkills(target.agentId, installedNames),
      ];
      current = deps.admin.applyAgentAssistantPatch({
        agentId: target.agentId,
        expectedRevision: current.revision,
        patch: { skills: nextRefs },
        acknowledged: installedNames.flatMap(item => [`skills+:${item}`, `skills~:${item}`]),
        source: "assistant",
        actor: principal.userId,
      }).agent;
    }
    return ok({
      agentId: current.agentId,
      ref: agentRef(ref),
      revision: current.revision,
      enabled: enable,
      installed: installedPackages.map(pkg => ({ name: pkg.name, level: pkg.level, digest: pkg.digest })),
      skills: (current.skills ?? []).map(skill => skill.name),
    });
  } catch (error) {
    return librarySkillError(error);
  }
}

function removeAgentSkillTool(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): ToolOutcome {
  try {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    if (ref.ownerAccountId !== deps.ownerAccountId) return toolError("not_found", "Agent not found or not owned by this principal.");
    const skillName = requireString(args.name, "name", 1, 128);
    const agent = deps.admin.agent(ref.agentId);
    if (agent.kind !== "local") throw new McpToolError("invalid_arguments", "Only a local Agent has installed skills.");
    const existing = deps.admin.listAgentSkills(agent.agentId).find(item => item.name === skillName);
    if (existing === undefined) return toolError("skill_not_found", `Agent ${agent.displayName} has no privately installed skill named ${skillName}.`);
    const wasEnabled = (agent.skills ?? []).some(skill => skill.name === skillName);
    if (principal.ownerConfirmed !== true) {
      const hasLibraryCopy = deps.admin.listLibrarySkills().some(entry => entry.name === skillName);
      const proposal: ControlProposal = {
        tool: "remove_agent_skill",
        agentId: agent.agentId,
        args: { ref: agentRef(ref), name: skillName, skillDigest: existing.digest },
        summary: `从 Agent ${agent.displayName} 删除私有技能 ${skillName}${hasLibraryCopy ? "（将恢复使用账号技能库中的版本）" : ""}`,
        items: [{
          key: `agent-skill-:${skillName}`,
          label: `技能 ${skillName}`,
          before: `${wasEnabled ? "已安装并启用" : "已安装"}（访问级别：${LEVEL_LABEL[existing.level] ?? existing.level}）`,
          after: hasLibraryCopy ? "删除私有副本（回退到技能库版本）" : "删除",
        }],
      };
      return toolError("confirmation_required", "Removing an Agent's privately installed skill needs the owner's approval.", { proposal });
    }
    if (args.skillDigest !== existing.digest) {
      return toolError("skill_changed", "The skill changed after it was shown to the owner; ask again.");
    }
    let current = agent;
    if (wasEnabled) {
      const remaining = (current.skills ?? []).filter(skill => skill.name !== skillName);
      current = deps.admin.applyAgentAssistantPatch({
        agentId: current.agentId,
        expectedRevision: current.revision,
        patch: { skills: remaining },
        acknowledged: [],
        source: "assistant",
        actor: principal.userId,
      }).agent;
    }
    deps.admin.removeAgentSkill(current.agentId, skillName);
    return ok({
      agentId: current.agentId,
      ref: agentRef(ref),
      name: skillName,
      removed: true,
      detached: wasEnabled,
      revision: current.revision,
    });
  } catch (error) {
    return librarySkillError(error);
  }
}

/** Fixed codes the model can act on; a link's own failure text (git output, a temporary path) is not passed on. */
function librarySkillError(error: unknown): ToolOutcome {
  if (error instanceof LibraryChangedError) return toolError("skill_changed", "The source no longer holds exactly the skills the owner approved; nothing was installed. Ask again.");
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof SkillLibraryError && (error.code === "skill_not_found" || error.code === "skill_exists")) return toolError(error.code, error.message.replace(/\/[^\s:]+/gu, "…"));
  if (error instanceof SkillLibraryError && error.code === "skill_invalid" && /^The (name|source) /u.test(error.message)) return toolError("skill_invalid", error.message);
  const failure = hostSkillsFailure(error);
  if (failure.body.code === "host_skills_failed") return tenantError(error);
  return toolError(String(failure.body.code), String(failure.body.message));
}

function tenantError(error: unknown): ToolOutcome {
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof AdminRevisionConflictError) return toolError("revision_conflict", "The Agent changed since expectedRevision.");
  if (error instanceof AdminConfirmationRequiredError) return toolError("confirmation_required",
    "These capability-widening changes need the owner's confirmation. Ask the owner to approve in the app or run `voxloom my agent configure ...` in an interactive terminal with the listed keys.", { items: error.items });
  if (error instanceof AdminAgentDeleteError) {
    return error.code === "agent_delete_enabled"
      ? toolError("agent_enabled", "Disable the Agent (update_agent with enabled=false) before deleting it.")
      : toolError("agent_referenced", "The Agent is still referenced by an installation, team, group grant or schedule.");
  }
  if (error instanceof ThinkingEffortUnsupportedError) return toolError("invalid_arguments", error.message);
  if (error instanceof AdminKnowledgeSourceError || error instanceof AdminMcpServerError || error instanceof AgentWorkspaceError || error instanceof AdminAssistantFieldError) {
    return toolError("invalid_arguments", error.message);
  }
  if (error instanceof AdminFeatureDisabledError) return toolError("feature_disabled", error.message);
  if (error instanceof z.ZodError) {
    const parts = error.issues.slice(0, 4).map(issue => {
      const path = issue.path.join(".");
      return path === "" ? issue.message : `${path}: ${issue.message}`;
    });
    const extra = error.issues.length > 4 ? ` (+${error.issues.length - 4} more)` : "";
    return toolError("invalid_arguments", `Invalid Agent fields: ${parts.join("; ")}${extra}`);
  }
  if (error instanceof Error && /not found/iu.test(error.message)) return toolError("not_found", "Agent not found.");
  // A model the account cannot use (no longer shared, or not provisioned): say so, so the caller can choose another one (list_models).
  if (error instanceof Error && error.message === "platform_model_unavailable") return toolError("invalid_arguments", "That model is not available to this account; choose one that list_models lists.");
  if (error instanceof Error && error.message === "platform_default_backup_collision") return toolError("invalid_arguments", "Backup model resolves to the same model as the platform default; choose another model or omit backupModelId.");
  if (error instanceof Error && error.message === "platform_models_pending") return toolError("unavailable", "The model catalog is being updated; try again in a moment.");
  return toolError("internal_error", "The Agent operation could not be completed.");
}
