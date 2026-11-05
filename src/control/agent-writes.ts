import { createHash } from "node:crypto";
import type { AdminService } from "../admin/admin-service.ts";
import { AdminAgentDeleteError, AdminConfirmationRequiredError, AdminKnowledgeSourceError, AdminMcpServerError, AdminRevisionConflictError } from "../admin/admin-service.ts";
import { applyAgentModelDefault } from "../admin/agent-model-defaults.ts";
import type { AccountStore } from "../accounts/store.ts";
import type { AgentCreateInput } from "../domain.ts";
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
  return toolError("internal_error", "The Agent operation could not be completed.");
}
