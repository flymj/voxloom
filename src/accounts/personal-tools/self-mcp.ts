/**
 * agent_self.mcp_list / mcp_tools on the parent: read-only discovery of the MCP servers in the Agent OWNER's scope.
 * The scope is the owner's (platform settings for a platform-owned Agent, that user's tenant otherwise), never the caller's.
 * Results carry ids, labels, flags, tool names, tiers and short descriptions only: no URLs, headers or credentials.
 */
import type { AgentChangeItem } from "../../admin/agent-change.ts";
import type { McpMountHost } from "../../mcp/mount-host.ts";
import type { PersonalTaskRequest } from "./model.ts";
import { MCP_TOOLS_RESULT_MAX, SelfExecutionError, mcpToolsArgsSchema, selfDescribeArgsSchema, type McpOperation } from "./self-protocol.ts";

export const MCP_APPROVAL_NOTE = "挂载后，写操作工具仍需每次调用时由用户确认";

export async function runMcpOperation(input: {
  host: McpMountHost | undefined;
  request: Pick<PersonalTaskRequest, "agent">;
  userId: string;
  operation: McpOperation;
  args: unknown;
  /** Ids mounted on the Agent for this run. */
  mountedIds: readonly string[];
  signal: AbortSignal;
}): Promise<Record<string, unknown>> {
  const { request } = input;
  if (input.host === undefined) throw new SelfExecutionError("self_unavailable");
  if (request.agent.ownerAccountId !== input.userId) throw new SelfExecutionError("self_not_owner");
  const owner = request.agent.ownerAccountId;
  const mounted = new Set(input.mountedIds);
  if (input.operation === "mcp_list") {
    if (!selfDescribeArgsSchema.safeParse(input.args).success) throw new SelfExecutionError("self_invalid_input");
    let servers;
    try { servers = input.host.list(owner); } catch { throw new SelfExecutionError("self_failed"); }
    return {
      servers: servers.slice(0, 32).map(server => ({
        id: server.serverId, label: server.label.slice(0, 400), read_only: server.readOnly,
        credential_configured: server.credentialConfigured, mounted: mounted.has(server.serverId),
      })),
    };
  }
  const parsed = mcpToolsArgsSchema.safeParse(input.args);
  if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
  let result;
  try { result = await input.host.tools(owner, parsed.data.server_id, input.signal); } catch { throw new SelfExecutionError("self_failed"); }
  if (!result.ok) {
    throw new SelfExecutionError(result.reason === "unknown_server" ? "self_mcp_server_unknown"
      : result.reason === "not_authenticated" ? "self_mcp_not_authenticated" : "self_mcp_upstream_unavailable");
  }
  const rank = { read: 0, write: 1, denied: 2 } as const;
  const sorted = [...result.tools].sort((a, b) => rank[a.tier] - rank[b.tier] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    server: { id: result.server.serverId, label: result.server.label.slice(0, 400), read_only: result.server.readOnly },
    tools: sorted.slice(0, MCP_TOOLS_RESULT_MAX).map(tool => ({ name: tool.name.slice(0, 400), tier: tool.tier, description: tool.description.slice(0, 200) })),
    truncated: sorted.length > MCP_TOOLS_RESULT_MAX,
  };
}

/**
 * Approval text for an `mcpServers` addition: names the server by label and says write-tier tools still need per-call
 * confirmation. Display only: the frozen patch and the confirmation keys are unchanged.
 */
export function annotateMcpApprovalItems(items: readonly AgentChangeItem[], labelOf: (serverId: string) => string | undefined): AgentChangeItem[] {
  return items.map(item => {
    if (item.field !== "mcpServers" || item.tier !== "confirm" || typeof item.after !== "string") return item;
    const label = labelOf(item.after);
    return { ...item, after: `${label === undefined ? item.after : `${label}（${item.after}）`}。${MCP_APPROVAL_NOTE}` };
  });
}
