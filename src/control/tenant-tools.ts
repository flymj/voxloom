import { executeTenantAgentTool, type TenantAgentWriteDeps } from "./agent-writes.ts";
import { executeImportAgentBundle } from "../agents/bundle/tenant-import.ts";
import { DEFAULT_AGENT_SERVICE_PROFILE } from "../domain.ts";
import { TENANT_AGENT_WRITE_TOOLS, TENANT_CONVERSATION_TOOLS, TENANT_INTERNAL_TOOLS, TENANT_SKILL_TOOLS, TENANT_TEAM_TOOLS, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";
import { executeTenantInstallationTool, type WorkbenchThreadOpener } from "./installation-writes.ts";

export interface TenantToolDeps extends TenantAgentWriteDeps {
  workbench?: WorkbenchThreadOpener | undefined;
}

function executeTenantInternalA2a(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantToolDeps): ToolOutcome {
  if (principal.anonymous === true || principal.guest === true || principal.userId === "") {
    return toolError("auth_required", "An authenticated principal is required.");
  }
  if (principal.userId !== deps.ownerAccountId) {
    return toolError("forbidden", "The principal does not match this account.");
  }
  if (name === "import_a2a_agent_record") {
    const displayName = typeof args.displayName === "string" ? args.displayName.trim() : "";
    const a2aCardUrl = typeof args.a2aCardUrl === "string" ? args.a2aCardUrl.trim() : "";
    const a2aAuth = args.a2aAuth === "bearer" ? "bearer" as const : "none" as const;
    const a2aCertPin = typeof args.a2aCertPin === "string" ? args.a2aCertPin.trim() : "";
    const a2aAllowPrivate = args.a2aAllowPrivate === true;
    const a2aPeerPublicKey = typeof args.a2aPeerPublicKey === "string" ? args.a2aPeerPublicKey.trim() : "";
    const a2aRelayUrl = typeof args.a2aRelayUrl === "string" ? args.a2aRelayUrl.trim() : "";
    const a2aRelayCertPin = typeof args.a2aRelayCertPin === "string" ? args.a2aRelayCertPin.trim() : "";
    const a2aSkills = Array.isArray(args.a2aSkills) ? args.a2aSkills.filter((s): s is string => typeof s === "string" && s.trim() !== "") : [];
    const description = typeof args.description === "string" ? args.description.trim() : "";
    let created = deps.admin.createAgent({
      displayName,
      modelId: "a2a:remote",
      kind: "a2a",
      a2aCardUrl,
      a2aAuth,
      a2aSkills,
      a2aCertPin,
      a2aAllowPrivate,
      a2aPeerPublicKey,
      a2aRelayUrl,
      a2aRelayCertPin,
      ...(description === "" ? {} : {
        serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, intro: description.slice(0, 600), tagline: description.slice(0, 100) },
      }),
    });
    if (args.startDisabled === true) {
      created = deps.admin.setAgentEnabled(created.agentId, false, created.revision);
    }
    return {
      isError: false,
      payload: {
        agentId: created.agentId,
        revision: created.revision,
        name: created.displayName,
        a2aCardUrl: created.a2aCardUrl,
        a2aAuth: created.a2aAuth,
        a2aSkills: created.a2aSkills,
        a2aCertPin: created.a2aCertPin,
        a2aAllowPrivate: created.a2aAllowPrivate,
        a2aPeerPublicKey: created.a2aPeerPublicKey,
        a2aRelayUrl: created.a2aRelayUrl,
        a2aRelayCertPin: created.a2aRelayCertPin,
      },
    };
  }
  if (name === "enable_a2a_agent_record") {
    const agentId = typeof args.agentId === "string" ? args.agentId : "";
    const expectedRevision = typeof args.expectedRevision === "number" ? args.expectedRevision : 0;
    const enabled = deps.admin.setAgentEnabled(agentId, true, expectedRevision);
    return { isError: false, payload: { agentId: enabled.agentId, revision: enabled.revision, enabled: enabled.enabled } };
  }
  if (name === "refresh_a2a_agent_record") {
    const agentId = typeof args.agentId === "string" ? args.agentId : "";
    const current = deps.admin.agent(agentId);
    if (current.kind !== "a2a") return toolError("invalid_arguments", "Only kind: a2a Agents can be refreshed.");
    const expectedRevision = typeof args.expectedRevision === "number" ? args.expectedRevision : current.revision;
    const description = typeof args.description === "string" ? args.description.trim() : "";
    const a2aSkills = Array.isArray(args.a2aSkills) ? args.a2aSkills.filter((s): s is string => typeof s === "string" && s.trim() !== "") : current.a2aSkills;
    const updated = deps.admin.updateAgent(agentId, expectedRevision, {
      a2aSkills,
      ...(description === "" ? {} : {
        serviceProfile: { ...current.serviceProfile, intro: description.slice(0, 600), tagline: description.slice(0, 100) },
      }),
    });
    return {
      isError: false,
      payload: {
        agentId: updated.agentId,
        revision: updated.revision,
        name: updated.displayName,
        a2aSkills: updated.a2aSkills,
        description: updated.serviceProfile.intro,
      },
    };
  }
  return toolError("unknown_tool", `Unknown tool: ${name}`);
}

/** Routes a tenant-executed tool to the Agent-definition writes or the conversation tools. */
export async function executeTenantTool(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantToolDeps): Promise<ToolOutcome> {
  if (TENANT_AGENT_WRITE_TOOLS.has(name) || TENANT_SKILL_TOOLS.has(name) || TENANT_TEAM_TOOLS.has(name)) {
    return await executeTenantAgentTool(name, args, principal, deps);
  }
  if (name === "import_agent_bundle") return await executeImportAgentBundle(args, principal, deps);
  if (TENANT_INTERNAL_TOOLS.has(name)) return executeTenantInternalA2a(name, args, principal, deps);
  if (TENANT_CONVERSATION_TOOLS.has(name)) {
    return await executeTenantInstallationTool(name, args, principal, { admin: deps.admin, ownerAccountId: deps.ownerAccountId, workbench: deps.workbench });
  }
  return toolError("unknown_tool", `Unknown tool: ${name}`);
}
