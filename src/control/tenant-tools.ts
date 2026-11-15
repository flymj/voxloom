import { executeTenantAgentTool, type TenantAgentWriteDeps } from "./agent-writes.ts";
import { executeImportAgentBundle } from "../agents/bundle/tenant-import.ts";
import { TENANT_AGENT_WRITE_TOOLS, TENANT_CONVERSATION_TOOLS, TENANT_INTERNAL_TOOLS, TENANT_SKILL_TOOLS, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";
import { executeTenantInstallationTool, type WorkbenchThreadOpener } from "./installation-writes.ts";

export interface TenantToolDeps extends TenantAgentWriteDeps {
  workbench?: WorkbenchThreadOpener | undefined;
}

/** Routes a tenant-executed tool to the Agent-definition writes or the conversation tools. */
export async function executeTenantTool(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantToolDeps): Promise<ToolOutcome> {
  if (TENANT_AGENT_WRITE_TOOLS.has(name) || TENANT_SKILL_TOOLS.has(name)) return await executeTenantAgentTool(name, args, principal, deps);
  if (TENANT_INTERNAL_TOOLS.has(name)) return await executeImportAgentBundle(args, principal, deps);
  if (TENANT_CONVERSATION_TOOLS.has(name)) {
    return await executeTenantInstallationTool(name, args, principal, { admin: deps.admin, ownerAccountId: deps.ownerAccountId, workbench: deps.workbench });
  }
  return toolError("unknown_tool", `Unknown tool: ${name}`);
}
