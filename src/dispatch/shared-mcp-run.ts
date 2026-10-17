import type { ConversationInstallation, InstallationSharedMcpServer } from "../domain.ts";
import { readSettings, type McpServerConfig } from "../config/settings.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { sharedMcpInstruction, type McpRunGrant } from "../executor/mcp-mount.ts";
import type { McpMountHost } from "../mcp/mount-host.ts";
import type { SharedMcpConfirmationRouter, SharedMcpRunContext } from "./shared-mcp-confirm.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { RunAuthority, RunPrincipal } from "../accounts/run-authority.ts";
import { sharedMcpEntryStatus, sharedMcpFingerprint } from "../mcp/shared-mcp.ts";
import type { McpGrantRestriction, McpRouteLine } from "../mcp/mount-server.ts";

/** High-risk calls per shared run (they also count toward the 4 write calls). */
export const SHARED_MCP_MAX_HIGH_CALLS = 2;

/** Group-shared MCP dependency of the Dispatcher: the process-scope mount host and the account whose configuration it reads. */
export interface SharedMcpDependency {
  host: McpMountHost;
  ownerAccountId: string;
  /** Confirmation router behind the host's only confirmation port; write calls of a run wait on it. */
  confirmations: SharedMcpConfirmationRouter;
  /** How the group sees the account that executes shared writes. */
  hostLabel?: string | undefined;
  /** Account id of the process's own tenant (set in an account worker); a share source equal to it resolves to `ownerAccountId`. */
  localAccountId?: string | undefined;
  /** Display name of a share source account as the group should see it; null/undefined falls back to `hostLabel`. */
  hostLabelFor?: ((sourceAccountId: string) => string | null | undefined) | undefined;
  /**
   * R6-1: shared servers whose live configuration no longer matches the share's fingerprint were found while serving a group message.
   * Confirmed write levels of those servers must fall back to read (and the identity owner be told); the legacy path still drops the entry.
   */
  onFingerprintStale?: ((installation: ConversationInstallation, serverIds: string[]) => void) | undefined;
}

type ShareScope = Pick<ConversationInstallation, "groupShareMode" | "shareSourceAccountId">;

/** The MCP scope owner an installation's shared entries resolve in: its share source, else the process's own scope. */
export function sharedMcpOwner(dependency: Pick<SharedMcpDependency, "ownerAccountId" | "localAccountId">, installation: Pick<ConversationInstallation, "shareSourceAccountId">): string {
  const source = installation.shareSourceAccountId;
  return source === null || source === dependency.localAccountId ? dependency.ownerAccountId : source;
}

/** The principal whose MCP scope serves an installation's shared entries: its share source account, else the process's own scope as host. Same resolution as `sharedMcpOwner`. */
export function sharedMcpPrincipal(dependency: Pick<SharedMcpDependency, "ownerAccountId" | "localAccountId">, installation: Pick<ConversationInstallation, "shareSourceAccountId">): RunPrincipal {
  const owner = sharedMcpOwner(dependency, installation);
  return owner === dependency.ownerAccountId && (installation.shareSourceAccountId === null || installation.shareSourceAccountId === dependency.localAccountId)
    ? { kind: "host", hostAccountId: dependency.ownerAccountId } : { kind: "account", accountId: owner };
}

/** Settings location of `owner`: the process paths for its own scope, the source account's tenant otherwise. */
export function ownerPaths(dependency: Pick<SharedMcpDependency, "ownerAccountId">, paths: VoxLoomPaths, owner: string): VoxLoomPaths {
  return owner === dependency.ownerAccountId ? paths : prepareAccountTenant(paths, owner).paths;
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

/** Valid entries right now; any failure to read settings or credentials means no shared tools. */
export function currentSharedEntries(
  dependency: Pick<SharedMcpDependency, "host" | "ownerAccountId" | "localAccountId"> | undefined,
  paths: VoxLoomPaths | undefined,
  installation: Pick<ConversationInstallation, "sharedMcp"> & ShareScope,
): InstallationSharedMcpServer[] {
  if (dependency === undefined || paths === undefined || installation.groupShareMode !== "mcp" || installation.sharedMcp.length === 0) return [];
  try {
    const owner = sharedMcpOwner(dependency, installation);
    const configured = new Set(dependency.host.list(owner).filter((server) => server.credentialConfigured).map((server) => server.serverId));
    return validSharedEntries(installation, readSettings(ownerPaths(dependency, paths, owner)).mcpServers, (serverId) => configured.has(serverId));
  } catch {
    return [];
  }
}

/** Server ids of the installation's shared entries whose upstream configuration changed since they were shared (status `needs_reconfirm`). */
export function staleSharedServerIds(
  dependency: Pick<SharedMcpDependency, "host" | "ownerAccountId" | "localAccountId"> | undefined,
  paths: VoxLoomPaths | undefined,
  installation: Pick<ConversationInstallation, "sharedMcp"> & ShareScope,
): string[] {
  if (dependency === undefined || paths === undefined || installation.groupShareMode !== "mcp" || installation.sharedMcp.length === 0) return [];
  try {
    const owner = sharedMcpOwner(dependency, installation);
    const configured = new Set(dependency.host.list(owner).filter((server) => server.credentialConfigured).map((server) => server.serverId));
    const servers = readSettings(ownerPaths(dependency, paths, owner)).mcpServers;
    return installation.sharedMcp.filter((entry) => {
      const config = servers.find((item) => item.serverId === entry.serverId) ?? null;
      return sharedMcpEntryStatus(entry, { config, credentialConfigured: config !== null && configured.has(config.serverId) }) === "needs_reconfirm";
    }).map((entry) => entry.serverId);
  } catch {
    return [];
  }
}

/**
 * The restriction of a group-shared grant: per tool the CONFIRMED level is the ceiling (a tool is callable under the shared identity iff its
 * judged level is at most that), the run caps (4 writes, 2 high, 16 calls) and a guard that re-reads the installation and the source's
 * settings on every call, so clearing, rebinding or changing the share revokes a run in flight. Used by the group's own read run and by the
 * shared layer of a member's self run.
 */
export function sharedMcpRestriction(input: {
  dependency: Pick<SharedMcpDependency, "ownerAccountId">;
  paths: VoxLoomPaths;
  installation: Pick<ConversationInstallation, "installationId" | "bindingEpoch"> & ShareScope;
  entries: readonly InstallationSharedMcpServer[];
  /** The account whose MCP scope serves the shared servers. */
  owner: string;
  senderId: string;
  getInstallation: (installationId: string) => ConversationInstallation | null;
}): McpGrantRestriction {
  const { dependency, paths, installation, entries, owner, senderId } = input;
  const epoch = installation.bindingEpoch;
  const source = installation.shareSourceAccountId;
  const captured = new Map(entries.map((entry) => [entry.serverId, new Map(entry.tools.map((tool) => [tool.name, tool.access] as const))]));
  const fingerprints = new Map(entries.map((entry) => [entry.serverId, entry.fingerprint]));
  const guard = (serverId: string, tool: string | null): boolean => {
    const current = input.getInstallation(installation.installationId);
    if (current === null || !current.enabled || current.state !== "active" || current.bindingEpoch !== epoch) return false;
    if (current.groupShareMode !== "mcp" || current.shareSourceAccountId !== source) return false;
    const entry = current.sharedMcp.find((item) => item.serverId === serverId);
    const fingerprint = fingerprints.get(serverId);
    if (entry === undefined || fingerprint === undefined || entry.fingerprint !== fingerprint) return false;
    if (tool !== null && !entry.tools.some((item) => item.name === tool && item.access === captured.get(serverId)?.get(tool))) return false;
    let config: McpServerConfig | undefined;
    try {
      config = readSettings(ownerPaths(dependency, paths, owner)).mcpServers.find((item) => item.serverId === serverId);
    } catch {
      return false;
    }
    return config !== undefined && config.profile !== "knowloom" && sharedMcpFingerprint(config) === fingerprint;
  };
  return { tools: captured, maxWriteCalls: 4, maxHighCalls: SHARED_MCP_MAX_HIGH_CALLS, guard, maxCalls: 16, maxResultChars: 32_768, context: { installationId: installation.installationId, senderId } };
}

export interface SharedMcpRun {
  grant: McpRunGrant;
  instruction: string;
  /** Call counters so far (write / high-risk / total upstream-bound calls); read before `close`. */
  budget(): { write_calls: number; high_calls: number; total_calls: number } | null;
  /** Server ids mounted for the run. */
  serverIds: string[];
  close(): Promise<void>;
}

/**
 * Mounts a restricted grant (read tools, and write tools that wait for confirmation) for one group run. Null means the run proceeds without shared tools. The guard
 * re-reads the installation and the settings on every call, so clearing or rebinding the share revokes a run in flight.
 */
export async function prepareSharedMcpRun(input: {
  dependency: SharedMcpDependency;
  paths: VoxLoomPaths;
  installation: Pick<ConversationInstallation, "installationId" | "bindingEpoch"> & ShareScope;
  entries: readonly InstallationSharedMcpServer[];
  inboxId: string;
  /** Principal is the MCP scope owner; the requester must be the channel member whose subject id confirms writes. */
  authority: RunAuthority;
  /** Where the confirmation prompt goes and who may answer it. */
  conversation: { connectionId: string; conversationId: string; senderDisplayName: string; inboundTransportEventId?: string | undefined };
  getInstallation: (installationId: string) => ConversationInstallation | null;
  /** `tool.route` sink of the group-run trace (O4). */
  onRoute?: ((line: McpRouteLine) => void) | undefined;
}): Promise<SharedMcpRun | null> {
  const { dependency, paths, installation, entries } = input;
  if (entries.length === 0) return null;
  const source = installation.shareSourceAccountId;
  const { principal, requester } = input.authority;
  if (requester.kind !== "channel_member") throw new Error("shared_mcp_requires_channel_member");
  const owner = principal.kind === "account" ? principal.accountId : principal.hostAccountId;
  const senderId = requester.sender.subjectId;
  const restrict = sharedMcpRestriction({ dependency, paths, installation, entries, owner, senderId, getInstallation: input.getInstallation });
  const context: SharedMcpRunContext = {
    installationId: installation.installationId, senderId, hostLabel: (source === null ? undefined : dependency.hostLabelFor?.(source) ?? undefined) ?? dependency.hostLabel ?? "Agent 宿主",
    ...input.conversation,
  };
  // Unregistering also ends the run's open confirmations: nothing is executed once the lease is gone.
  const release = dependency.confirmations.register(input.inboxId, context);
  try {
    const lease = await dependency.host.prepare({
      ownerAccountId: owner,
      runRef: input.inboxId,
      correlationId: input.inboxId,
      principalAccountId: owner,
      requesterSubjectId: senderId,
      serverIds: entries.map((entry) => entry.serverId),
      restrict,
      identity: "shared",
      ...(input.onRoute === undefined ? {} : { onRoute: input.onRoute }),
    });
    if (lease === null) {
      release();
      console.warn("shared_mcp_unavailable", installation.installationId);
      return null;
    }
    return { grant: lease.grant, instruction: sharedMcpInstruction(lease.grant), budget: () => lease.budget?.() ?? null, serverIds: entries.map((entry) => entry.serverId), close: async () => { release(); await lease.close(); } };
  } catch {
    release();
    console.warn("shared_mcp_unavailable", installation.installationId);
    return null;
  }
}
