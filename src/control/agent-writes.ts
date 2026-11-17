import { createHash } from "node:crypto";
import type { AdminService } from "../admin/admin-service.ts";
import { AdminAgentDeleteError, AdminConfirmationRequiredError, AdminKnowledgeSourceError, AdminMcpServerError, AdminRevisionConflictError } from "../admin/admin-service.ts";
import { applyAgentModelDefault } from "../admin/agent-model-defaults.ts";
import type { AccountStore } from "../accounts/store.ts";
import type { AgentCreateInput } from "../domain.ts";
import { SkillLibraryError } from "../skills/skill-library.ts";
import type { ControlProposal } from "./execute.ts";
import {
  agentRef, McpToolError, ok, optionalBoolean, optionalString, parseAgentRef, requireRevision, requireString, toolError, type McpPrincipal, type ToolOutcome,
} from "./catalog.ts";

export interface TenantAgentWriteDeps {
  admin: AdminService;
  accounts: AccountStore;
  /** The account whose tenant Registry the AdminService owns; a principal may never write another account's Agents. */
  ownerAccountId: string;
  /** The tenant root, for the shared default-model provision. */
  provisionsRoot: string;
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

const AGENT_CONFIGURATION_KEYS = [
  "serviceProfile", "knowloomKbs", "mcpServers", "workspaceDirectories", "limits", "continuousTask",
  "discloseKnowledgeSources", "discloseCodePaths", "thinkingEffort", "memoryModelId", "backupModelId",
] as const;
function agentConfiguration(args: Record<string, unknown>, includeSkills: boolean): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of AGENT_CONFIGURATION_KEYS) if (args[key] !== undefined) patch[key] = args[key];
  if (includeSkills && args.skills !== undefined) patch.skills = args.skills;
  return patch;
}

async function executeTenantAgentToolInner(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  if (principal.anonymous === true || principal.userId === "") return toolError("auth_required", "An authenticated principal is required.");
  if (principal.userId !== deps.ownerAccountId) return toolError("forbidden", "The principal does not match this account.");
  if (name === "create_agent") {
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
      configuration: agentConfiguration(args, false),
    })).digest("hex");
    const reconciliation = () => toolError("idempotency_reconciliation_required", "The prior outcome or request is unknown; reconcile this key before creating another Agent.");
    // Skills cannot be set at creation at all, so the same key must not replay an older success for a skills-bearing request.
    if (Array.isArray(args.skills) && args.skills.length > 0) {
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
    const prior = replay();
    if (prior !== null) return prior;
    const fields: Record<string, unknown> = {
      displayName,
      ...(model === undefined ? {} : { modelId: model }),
      ...(instructions === undefined ? {} : { instructions }),
      ...(access === undefined ? {} : { pzoneAccess: access }),
      ...(a2aPublished === undefined ? {} : { a2aPublished }),
      ...agentConfiguration(args, false),
    };
    const resolved = await applyAgentModelDefault(fields, { provisionsRoot: deps.provisionsRoot, loadCatalog: async () => await deps.admin.modelConfig() });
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
    const configuration = agentConfiguration(args, true);
    const hasConfiguration = Object.keys(configuration).length > 0;
    const dryRun = optionalBoolean(args.dryRun, "dryRun") ?? false;
    // A model may propose a widening change but never confirm it on the owner's behalf: there is no caller-supplied
    // acknowledgement on this channel. The owner confirms in an interactive CLI/Console session.
    if (args.acknowledged !== undefined) {
      throw new McpToolError("confirmation_required", "Capability-widening changes cannot be acknowledged over MCP. Ask the owner to confirm in an interactive terminal or the Console.");
    }
    if (displayName === undefined && model === undefined && instructions === undefined && access === undefined && a2aPublished === undefined && !hasConfiguration && enabled === undefined) {
      throw new McpToolError("invalid_arguments", "At least one Agent field or enabled is required.");
    }
    if (enabled !== undefined && (displayName !== undefined || model !== undefined || instructions !== undefined || access !== undefined || a2aPublished !== undefined || hasConfiguration)) {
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
      if (dryRun) return ok({ ...deps.admin.previewAgentPatch(ref.agentId, expectedRevision, patch), dryRun: true });
      const { agent: updated } = deps.admin.applyAgentAssistantPatch({
        agentId: ref.agentId, expectedRevision, patch, acknowledged: [], source: "assistant", actor: principal.userId,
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
    const attached = new Set((agent.skills ?? []).map(skill => skill.name));
    const toAdd = names.filter(item => !attached.has(item));
    if (toAdd.length === 0) return ok({ agentId: agent.agentId, revision: agent.revision, ref: agentRef(ref), attached: [], unchanged: true, skills: [...attached] });
    if (principal.ownerConfirmed !== true) {
      const proposal: ControlProposal = {
        tool: "attach_agent_skills", agentId: agent.agentId,
        args: { ref: args.ref, expectedRevision, skills: toAdd, libraryDigests: Object.fromEntries(toAdd.map(item => [item, library.get(item)!.digest])) },
        summary: `为 Agent ${agent.displayName} 添加技能：${toAdd.slice(0, 5).join("、")}${toAdd.length > 5 ? " 等" : ""}`,
        items: toAdd.map(item => ({ key: `skills+:${item}`, label: `技能 ${item}`, before: "未启用", after: `启用（访问级别：${LEVEL_LABEL[library.get(item)!.level] ?? library.get(item)!.level}）` })),
      };
      return toolError("confirmation_required", "Giving an Agent a skill needs the owner's approval; it is applied after they approve the listed skills.", { proposal });
    }
    // The owner approved exactly these skills at these digests.
    const frozen = typeof args.libraryDigests === "object" && args.libraryDigests !== null ? args.libraryDigests as Record<string, unknown> : null;
    if (frozen === null || toAdd.some(item => frozen[item] !== library.get(item)!.digest)) return toolError("skill_changed", "A skill in the library changed after it was shown to the owner; ask again.");
    const installed = new Map(deps.admin.listAgentSkills(agent.agentId).map(item => [item.name, item.digest] as const));
    for (const item of toAdd) if (installed.get(item) !== library.get(item)!.digest) deps.admin.installAgentSkillFromLibrary(agent.agentId, item);
    const refs = [...(agent.skills ?? []), ...deps.admin.resolveAgentSkills(agent.agentId, toAdd)];
    const { agent: updated } = deps.admin.applyAgentAssistantPatch({
      agentId: agent.agentId, expectedRevision, patch: { skills: refs }, acknowledged: toAdd.map(item => `skills+:${item}`), source: "assistant", actor: principal.userId,
    });
    return ok({ agentId: updated.agentId, revision: updated.revision, ref: agentRef(ref), attached: toAdd, skills: updated.skills.map(skill => skill.name) });
  } catch (error) {
    if (error instanceof SkillLibraryError) return toolError(error.code === "skill_exists" ? "skill_conflict" : error.code, error.message);
    return tenantError(error);
  }
}

function tenantError(error: unknown): ToolOutcome {
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof AdminRevisionConflictError) return toolError("revision_conflict", "The Agent changed since expectedRevision.");
  if (error instanceof AdminConfirmationRequiredError) return toolError("confirmation_required",
    "These capability-widening changes need the owner's confirmation. Ask the owner to run `voxloom my agent configure ...` in an interactive terminal (or use the Console) with the listed keys.", { items: error.items });
  if (error instanceof AdminAgentDeleteError) {
    return error.code === "agent_delete_enabled"
      ? toolError("agent_enabled", "Disable the Agent (update_agent with enabled=false) before deleting it.")
      : toolError("agent_referenced", "The Agent is still referenced by an installation, team, group grant or schedule.");
  }
  if (error instanceof AdminKnowledgeSourceError || error instanceof AdminMcpServerError) {
    return toolError("invalid_arguments", error.message);
  }
  if (error instanceof Error && /not found/iu.test(error.message)) return toolError("not_found", "Agent not found.");
  // A model the account cannot use (no longer shared, or not provisioned): say so, so the caller can choose another one (list_models).
  if (error instanceof Error && error.message === "platform_model_unavailable") return toolError("invalid_arguments", "That model is not available to this account; choose one that list_models lists.");
  if (error instanceof Error && error.message === "platform_models_pending") return toolError("unavailable", "The model catalog is being updated; try again in a moment.");
  return toolError("internal_error", "The Agent operation could not be completed.");
}
