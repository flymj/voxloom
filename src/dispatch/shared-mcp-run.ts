import type { ConversationInstallation, InstallationSharedMcpServer } from "../domain.ts";
import { readSettings, type McpServerConfig } from "../config/settings.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { sharedMcpInstruction, type McpRunGrant } from "../executor/mcp-mount.ts";
import type { McpMountHost } from "../mcp/mount-host.ts";
import type { SharedMcpConfirmationRouter, SharedMcpRunContext } from "./shared-mcp-confirm.ts";
import { sharedMcpEntryStatus, sharedMcpFingerprint } from "../mcp/shared-mcp.ts";

/** Group-shared MCP dependency of the Dispatcher: the process-scope mount host and the account whose configuration it reads. */
export interface SharedMcpDependency {
  host: McpMountHost;
  ownerAccountId: string;
  /** Confirmation router behind the host's only confirmation port; write calls of a run wait on it. */
  confirmations: SharedMcpConfirmationRouter;
  /** How the group sees the account that executes shared writes. */
  hostLabel?: string | undefined;
}

/** Entries of `installation.sharedMcp` that are still valid against the current settings and credentials. */
export function validSharedEntries(
  installation: Pick<ConversationInstallation, "sharedMcp">,
  settingsServers: readonly McpServerConfig[],
  credentialConfigured: (serverId: string) => boolean,
): InstallationSharedMcpServer[] {
  return installation.sharedMcp.filter((entry) => {
    const config = settingsServers.find((item) => item.serverId === entry.serverId) ?? null;
    return sharedMcpEntryStatus(entry, { config, credentialConfigured: config !== null && credentialConfigured(config.serverId) }) === "active";
  });
}

/** Secret-free summary for intent classification. */
export function sharedToolsSummary(entries: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[]): { server: string; tools: { name: string; access: "read" | "write" }[] }[] {
  return entries.map((entry) => ({ server: entry.serverId, tools: entry.tools.map((tool) => ({ name: tool.name, access: tool.access })) }));
}

/** Valid entries right now; any failure to read settings or credentials means no shared tools. */
export function currentSharedEntries(
  dependency: SharedMcpDependency | undefined,
  paths: VoxLoomPaths | undefined,
  installation: Pick<ConversationInstallation, "sharedMcp">,
): InstallationSharedMcpServer[] {
  if (dependency === undefined || paths === undefined || installation.sharedMcp.length === 0) return [];
  try {
    const configured = new Set(dependency.host.list(dependency.ownerAccountId).filter((server) => server.credentialConfigured).map((server) => server.serverId));
    return validSharedEntries(installation, readSettings(paths).mcpServers, (serverId) => configured.has(serverId));
  } catch {
    return [];
  }
}

export interface SharedMcpRun {
  grant: McpRunGrant;
  instruction: string;
  close(): Promise<void>;
}

/**
 * Mounts a restricted grant (read tools, and write tools that wait for confirmation) for one group run. Null means the run proceeds without shared tools. The guard
 * re-reads the installation and the settings on every call, so clearing or rebinding the share revokes a run in flight.
 */
export async function prepareSharedMcpRun(input: {
  dependency: SharedMcpDependency;
  paths: VoxLoomPaths;
  installation: Pick<ConversationInstallation, "installationId" | "bindingEpoch">;
  entries: readonly InstallationSharedMcpServer[];
  inboxId: string;
  senderId: string;
  /** Where the confirmation prompt goes and who may answer it. */
  conversation: { connectionId: string; conversationId: string; senderDisplayName: string; inboundTransportEventId?: string | undefined };
  getInstallation: (installationId: string) => ConversationInstallation | null;
}): Promise<SharedMcpRun | null> {
  const { dependency, paths, installation, entries } = input;
  if (entries.length === 0) return null;
  const epoch = installation.bindingEpoch;
  const captured = new Map(entries.map((entry) => [entry.serverId, new Map(entry.tools.map((tool) => [tool.name, tool.access] as const))]));
  const fingerprints = new Map(entries.map((entry) => [entry.serverId, entry.fingerprint]));
  const guard = (serverId: string, tool: string | null): boolean => {
    const current = input.getInstallation(installation.installationId);
    if (current === null || !current.enabled || current.state !== "active" || current.bindingEpoch !== epoch) return false;
    const entry = current.sharedMcp.find((item) => item.serverId === serverId);
    const fingerprint = fingerprints.get(serverId);
    if (entry === undefined || fingerprint === undefined || entry.fingerprint !== fingerprint) return false;
    if (tool !== null && !entry.tools.some((item) => item.name === tool && item.access === captured.get(serverId)?.get(tool))) return false;
    const config = readSettings(paths).mcpServers.find((item) => item.serverId === serverId);
    return config !== undefined && config.profile !== "knowloom" && sharedMcpFingerprint(config) === fingerprint;
  };
  const context: SharedMcpRunContext = {
    installationId: installation.installationId, senderId: input.senderId, hostLabel: dependency.hostLabel ?? "Agent 宿主",
    ...input.conversation,
  };
  // Unregistering also ends the run's open confirmations: nothing is executed once the lease is gone.
  const release = dependency.confirmations.register(input.inboxId, context);
  try {
    const lease = await dependency.host.prepare({
      ownerAccountId: dependency.ownerAccountId,
      runRef: input.inboxId,
      serverIds: entries.map((entry) => entry.serverId),
      restrict: {
        tools: captured,
        maxWriteCalls: 4,
        guard,
        maxCalls: 16,
        maxResultChars: 32_768,
        context: { installationId: installation.installationId, senderId: input.senderId },
      },
    });
    if (lease === null) {
      release();
      console.warn("shared_mcp_unavailable", installation.installationId);
      return null;
    }
    return { grant: lease.grant, instruction: sharedMcpInstruction(lease.grant), close: async () => { release(); await lease.close(); } };
  } catch {
    release();
    console.warn("shared_mcp_unavailable", installation.installationId);
    return null;
  }
}
