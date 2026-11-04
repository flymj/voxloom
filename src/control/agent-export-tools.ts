/**
 * Owner-side Agent export tools (`voxloom_admin`): export one of the principal's Agents to the platform operator, list the
 * principal's exports and take one back. The operator side lives in operator-tools.ts. One AgentExportService serves the
 * Console HTTP, these tools and the CLI; this file only validates arguments and maps errors.
 */
import { AgentExportError, type AgentExportView } from "../agents/agent-export.ts";
import { KnowledgeShareError } from "../knowledge/knowledge-shares.ts";
import { McpToolError, ok, optionalString, requireString, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";

export const AGENT_EXPORT_TOOLS: ReadonlySet<string> = new Set(["export_agent_to_operator", "list_agent_exports", "withdraw_agent_export"]);

/** The owner's slice of the export service (root only). */
export interface AgentExportOwnerPort {
  list(userId: string): AgentExportView[];
  create(userId: string, input: { agentId: string; knowledgeKbIds?: string[]; note?: string }): Promise<AgentExportView>;
  withdraw(userId: string, exportId: string): Promise<AgentExportView | null>;
}

/** Maps the export / share domain errors to stable tool codes; null for anything else. */
export function mapAgentExportError(error: unknown): ToolOutcome | null {
  if (error instanceof AgentExportError || error instanceof KnowledgeShareError) return toolError(error.code, error.message);
  return null;
}

export async function executeAgentExportTool(
  name: string, args: Record<string, unknown>, principal: McpPrincipal, port: AgentExportOwnerPort | undefined, ownerConfirmed: boolean,
): Promise<ToolOutcome> {
  if (principal.guest === true || principal.anonymous === true || principal.userId === "") return toolError("auth_required", "Agent exports require a personal mcp-scoped token.");
  if (port === undefined) return toolError("unavailable", "Agent export is unavailable in this deployment.");
  try {
    switch (name) {
      case "list_agent_exports": return ok({ exports: port.list(principal.userId) });
      case "withdraw_agent_export": {
        const exportId = requireString(args.exportId, "exportId", 1, 64);
        const view = await port.withdraw(principal.userId, exportId);
        return view === null ? toolError("not_found", "Agent export not found.") : ok({ export: view });
      }
      case "export_agent_to_operator": {
        const agentId = requireString(args.agentId, "agentId", 1, 128);
        const note = optionalString(args.note, "note", 0, 1000);
        let kbIds: string[] = [];
        if (args.knowledgeKbIds !== undefined) {
          if (!Array.isArray(args.knowledgeKbIds) || args.knowledgeKbIds.length > 64) throw new McpToolError("invalid_arguments", "knowledgeKbIds must be an array of at most 64 knowledge base ids.");
          kbIds = [...new Set((args.knowledgeKbIds as unknown[]).map(item => requireString(item, "knowledgeKbIds[]", 1, 200)))];
        }
        // Lending a knowledge base to the platform widens who can read it: only the owner, in the channel, decides that.
        if (kbIds.length > 0 && !ownerConfirmed) {
          const proposal: ControlProposal = {
            tool: name, args: { ...args }, agentId, summary: `把 Agent ${agentId} 导出给 operator，并向平台开放 ${kbIds.length} 个知识库的只读检索`,
            items: kbIds.map(kbId => ({ key: `kb:${kbId}`, label: `知识库 ${kbId}`, before: "不共享", after: "平台只读检索" })),
          };
          return toolError("confirmation_required",
            "Lending knowledge bases to the platform needs the owner's confirmation. Ask the owner to approve it in chat, or use the Console export dialog.", { proposal });
        }
        const view = await port.create(principal.userId, { agentId, knowledgeKbIds: kbIds, ...(note === undefined || note === "" ? {} : { note }) });
        return ok({ export: view });
      }
      default: return toolError("unknown_tool", `Unknown tool: ${name}`);
    }
  } catch (error) {
    if (error instanceof McpToolError) return toolError(error.code, error.message);
    const mapped = mapAgentExportError(error);
    if (mapped !== null) return mapped;
    throw error;
  }
}
