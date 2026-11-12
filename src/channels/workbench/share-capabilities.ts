import { peerFactsOf, type PeerFactsDefinition } from "../../accounts/agent-capability.ts";
import type { McpScopeServer, McpScopeToolsResult } from "../../mcp/mount-host.ts";
import type { ShareCapabilities } from "./group-sharing.ts";

const LISTING_TIMEOUT_MS = 5_000;

export interface ShareCapabilityDeps {
  definition(ref: { ownerAccountId: string; agentId: string }): PeerFactsDefinition | null;
  servers(ownerId: string): readonly McpScopeServer[];
  tools(ownerId: string, serverId: string, signal: AbortSignal): Promise<McpScopeToolsResult>;
}

/**
 * What the owner would be lending with each share choice: the labels of the Agent's own knowledge bases, and the Agent's own MCP
 * servers that are configured with credentials, each with how many of its tools a read-only run could call (null when the server
 * could not be listed in time). Only the Agent's own definition is read; never the requester's and never any URL or credential.
 */
export async function shareCapabilitiesOf(deps: ShareCapabilityDeps, ownerId: string, agentId: string): Promise<ShareCapabilities> {
  const definition = deps.definition({ ownerAccountId: ownerId, agentId });
  if (definition === null) return { knowledge: [], tools: [] };
  const wanted = new Set(definition.mcpServers ?? []);
  const servers = deps.servers(ownerId).filter(server => wanted.has(server.serverId) && server.credentialConfigured);
  const tools = await Promise.all(servers.map(async server => {
    let readTools: number | null = null;
    try {
      const listed = await deps.tools(ownerId, server.serverId, AbortSignal.timeout(LISTING_TIMEOUT_MS));
      if (listed.ok) readTools = listed.tools.filter(tool => tool.share === "read").length;
    } catch { /* an unreachable server is still offered, without a count */ }
    return { serverId: server.serverId, label: server.label, readTools };
  }));
  return { knowledge: [...peerFactsOf(definition).knowledge ?? []], tools };
}
