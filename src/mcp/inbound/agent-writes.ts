import type { AdminService } from "../../admin/admin-service.ts";
import { AdminAgentDeleteError, AdminRevisionConflictError } from "../../admin/admin-service.ts";
import { applyAgentModelDefault } from "../../admin/agent-model-defaults.ts";
import type { AccountStore } from "../../accounts/store.ts";
import type { AgentCreateInput } from "../../domain.ts";
import {
  agentRef, McpToolError, ok, optionalBoolean, optionalString, parseAgentRef, requireRevision, requireString, toolError, type McpPrincipal, type ToolOutcome,
} from "./tools.ts";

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

async function executeTenantAgentToolInner(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  if (name === "create_agent") {
    const displayName = requireString(args.name, "name", 1, 120);
    const model = optionalString(args.model, "model", 1, 200);
    const instructions = optionalString(args.instructions, "instructions", 1, 64_000);
    const access = optionalString(args.access, "access", 1, 16);
    if (access !== undefined && !["off", "registered", "public"].includes(access)) {
      throw new McpToolError("invalid_arguments", "access must be off, registered or public.");
    }
    const a2aPublished = optionalBoolean(args.a2aPublished, "a2aPublished");
    const idempotencyKey = optionalString(args.idempotencyKey, "idempotencyKey", 1, 200);
    if (idempotencyKey !== undefined) {
      const prior = deps.accounts.mcpIdempotency(principal.userId, name, idempotencyKey);
      if (prior !== null && typeof prior === "object" && Object.keys(prior as object).length > 0) return ok(prior);
      if (!deps.accounts.claimMcpIdempotency(principal.userId, name, idempotencyKey)) {
        return toolError("idempotency_in_progress", "The same idempotencyKey is still being processed.");
      }
    }
    try {
      const fields: Record<string, unknown> = {
        displayName,
        ...(model === undefined ? {} : { modelId: model }),
        ...(instructions === undefined ? {} : { instructions }),
        ...(access === undefined ? {} : { pzoneAccess: access }),
        ...(a2aPublished === undefined ? {} : { a2aPublished }),
      };
      const resolved = await applyAgentModelDefault(fields, { provisionsRoot: deps.provisionsRoot, loadCatalog: async () => await deps.admin.modelConfig() });
      if (!resolved.ok) {
        if (idempotencyKey !== undefined) deps.accounts.releaseMcpIdempotency(principal.userId, name, idempotencyKey);
        return toolError("default_model_unavailable", "No shared default model is available; pass an explicit model.");
      }
      const created = deps.admin.createAgent(fields as AgentCreateInput);
      const payload = {
        agentId: created.agentId, revision: created.revision, ref: agentRef({ ownerAccountId: deps.ownerAccountId, agentId: created.agentId }),
        name: created.displayName, modelId: created.modelId, modelSource: resolved.modelSource,
        access: created.pzoneAccess, a2aPublished: created.a2aPublished,
      };
      // The Agent exists even if recording the retry result fails: never release the claim (that would duplicate it).
      if (idempotencyKey !== undefined) {
        try { deps.accounts.completeMcpIdempotency(principal.userId, name, idempotencyKey, payload); } catch { /* retry reports in-progress; the Agent is not duplicated */ }
      }
      return ok(payload);
    } catch (error) {
      if (idempotencyKey !== undefined) deps.accounts.releaseMcpIdempotency(principal.userId, name, idempotencyKey);
      return tenantError(error);
    }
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
    if (displayName === undefined && model === undefined && instructions === undefined && access === undefined && a2aPublished === undefined && enabled === undefined) {
      throw new McpToolError("invalid_arguments", "At least one of name, model, instructions, access, a2aPublished or enabled is required.");
    }
    if (enabled !== undefined && (displayName !== undefined || model !== undefined || instructions !== undefined || access !== undefined || a2aPublished !== undefined)) {
      throw new McpToolError("invalid_arguments", "enabled is a separate state change; send it alone.");
    }
    try {
      if (enabled !== undefined) {
        const toggled = deps.admin.setAgentEnabled(ref.agentId, enabled, expectedRevision);
        return ok({
          agentId: toggled.agentId, revision: toggled.revision, ref: agentRef({ ownerAccountId: deps.ownerAccountId, agentId: toggled.agentId }),
          name: toggled.displayName, enabled: toggled.enabled,
        });
      }
      const updated = deps.admin.updateAgent(ref.agentId, expectedRevision, {
        ...(displayName === undefined ? {} : { displayName }), ...(model === undefined ? {} : { modelId: model }),
        ...(instructions === undefined ? {} : { instructions }),
        ...(access === undefined ? {} : { pzoneAccess: access as "off" | "registered" | "public" }),
        ...(a2aPublished === undefined ? {} : { a2aPublished }),
      });
      return ok({
        agentId: updated.agentId, revision: updated.revision, ref: agentRef({ ownerAccountId: deps.ownerAccountId, agentId: updated.agentId }),
        name: updated.displayName, modelId: updated.modelId, access: updated.pzoneAccess, a2aPublished: updated.a2aPublished,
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
  if (error instanceof AdminAgentDeleteError) {
    return error.code === "agent_delete_enabled"
      ? toolError("agent_enabled", "Disable the Agent (update_agent with enabled=false) before deleting it.")
      : toolError("agent_referenced", "The Agent is still referenced by an installation, team, group grant or schedule.");
  }
  if (error instanceof Error && /not found/iu.test(error.message)) return toolError("not_found", "Agent not found.");
  return toolError("internal_error", "The Agent operation could not be completed.");
}
