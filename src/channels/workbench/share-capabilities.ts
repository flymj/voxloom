import { prepareAccountTenant } from "../../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { readSettings } from "../../config/settings.ts";
import { peerFactsOf, type PeerFactsDefinition } from "../../accounts/agent-capability.ts";
import type { McpScopeServer, McpScopeToolsResult } from "../../mcp/mount-host.ts";
import type { ShareCapabilities } from "./group-sharing.ts";

const LISTING_TIMEOUT_MS = 5_000;

export interface ShareCapabilityDeps {
  definition(ref: { ownerAccountId: string; agentId: string }): PeerFactsDefinition | null;
  servers(ownerId: string): readonly McpScopeServer[];
  /** Ids of the owner's servers that need no credential at all; they count as ready the way a configured credential does. */
  openServers?(ownerId: string): ReadonlySet<string>;
  tools(ownerId: string, serverId: string, signal: AbortSignal): Promise<McpScopeToolsResult>;
}

/**
 * What the owner would be lending with each share choice: the labels of the Agent's own knowledge bases, and the Agent's own MCP
 * servers that are ready (a credential is configured, or the server takes none), each with how many of its tools a read-only run could call (null when the server
 * could not be listed in time). Only the Agent's own definition is read; never the requester's and never any URL or credential.
 */
export async function shareCapabilitiesOf(deps: ShareCapabilityDeps, ownerId: string, agentId: string): Promise<ShareCapabilities> {
  const definition = deps.definition({ ownerAccountId: ownerId, agentId });
  if (definition === null) return { knowledge: [], tools: [] };
  const wanted = new Set(definition.mcpServers ?? []);
  // A run lends every MCP server the Agent has, so a server that needs no credential is lent too and has to be shown to the owner.
  let open: ReadonlySet<string> = new Set();
  try { open = deps.openServers?.(ownerId) ?? open; } catch { /* without the list only credentialed servers show */ }
  const servers = deps.servers(ownerId).filter(server => wanted.has(server.serverId) && (server.credentialConfigured || open.has(server.serverId)));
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

/** The ids of the owner's MCP servers that take no credential. Throws for an unusable owner. */
export function credentialFreeServers(paths: VoxLoomPaths, ownerId: string): ReadonlySet<string> {
  return new Set(readSettings(prepareAccountTenant(paths, ownerId).paths).mcpServers.filter(server => server.transport === "streamable-http" && server.auth.kind === "none" && server.profile !== "knowloom").map(server => server.serverId));
}
