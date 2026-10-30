import type { ConversationInstallation } from "../../domain.ts";
import { readSettings } from "../../config/settings.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import type { McpMountHost } from "../../mcp/mount-host.ts";
import type { McpGrantRestriction } from "../../mcp/mount-server.ts";
import { SHARED_MCP_HIGH_HOURLY_LIMIT, SHARED_MCP_WRITE_HOURLY_LIMIT, sharedMcpEndpointFingerprint } from "../../mcp/shared-mcp.ts";
import { currentSharedEntries, ownerPaths, sharedMcpOwner, sharedMcpRestriction } from "../../dispatch/shared-mcp-run.ts";
import type { SharedMcpConfirmationAudit } from "../../dispatch/shared-mcp-confirm.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "./channel-ledger.ts";
import { prepareAccountTenant } from "../tenant-layout.ts";

/**
 * R6-2: the group's shared MCP servers as a layer of a member's OWN run. The host builds it per run; the personal service mounts it beside
 * the member's own servers on one grant. The principal of these calls is the share source (or the host's scope), the requester stays the
 * member, and the confirmed level per tool is the ceiling (`restrict.tools`).
 */
export interface PersonalSharedMcpLayer {
  installationId: string;
  /** Whose MCP scope serves the shared servers (share source account, or the host's own scope). */
  ownerAccountId: string;
  principalAccountId: string;
  serverIds: string[];
  restrict: McpGrantRestriction;
  /** How the group names the source (the mount instruction says 「共享自 …」). */
  sourceLabel: string;
  /** The member's OWN servers that point at the same upstream as a shared one (mounted as the member's, labelled 「你本人」). */
  ownServerIds: string[];
  /** Approved shared writes of `level` in the last hour already reached the installation's limit. */
  hourlyLimitReached(level: "write" | "high"): boolean;
  /** Same audit rows the in-group router writes (`installation.shared_mcp.write`). Never throws. */
  audit(detail: SharedMcpConfirmationAudit): void;
}

export interface PersonalSharedMcpPort {
  /** Null when the installation shares no MCP (or is unusable): the run mounts only the member's own servers. */
  forRun(input: { installation: { installationId: string; hostAccountId: string }; senderAccountId: string; senderSubjectId: string }): PersonalSharedMcpLayer | null;
}

/** Host-owned twin scope, projected without a conversation installation or owner-server fallback. */
export function createTwinSharedMcpLayer(input: {
  group: Pick<import("./digital-twin/model.ts").TwinGroup, "id" | "shareScope">;
  ownerAccountId: string;
  isLive: () => boolean;
  serverValid: (serverId: string, fingerprint: string) => boolean;
  hourlyLimitReached: (level: "write" | "high") => boolean;
  audit: (detail: SharedMcpConfirmationAudit) => void;
}): PersonalSharedMcpLayer {
  const entries = input.group.shareScope.mcp.filter(entry => input.serverValid(entry.serverId, entry.fingerprint));
  const tools = new Map(entries.map(entry => [entry.serverId, new Map(entry.tools.map(tool => [tool.name, tool.confirmedLevel] as const))] as const));
  return {
    installationId: input.group.id, ownerAccountId: input.ownerAccountId, principalAccountId: input.ownerAccountId,
    serverIds: entries.map(entry => entry.serverId), ownServerIds: [], sourceLabel: "数字分身所有者",
    restrict: { tools, maxWriteCalls: 4, maxHighCalls: 2, maxCalls: 16, maxResultChars: 32768,
      guard(serverId, tool) {
        try {
          const entry = entries.find(item => item.serverId === serverId);
          return input.isLive() && entry !== undefined && input.serverValid(entry.serverId, entry.fingerprint) && (tool === null || tools.get(serverId)?.has(tool) === true);
        } catch { return false; }
      } },
    hourlyLimitReached: input.hourlyLimitReached,
    audit: input.audit,
  };
}

export interface InstallationLookup {
  /** Reads the installation of a platform or account-worker registry; null when unknown. */
  (hostAccountId: string, installationId: string): ConversationInstallation | null;
}

/**
 * Builds the port from the Console's registries. `hourly` is the platform registry's audit counters (an installation hosted by an
 * account worker lives in that worker's registry, which this process only reads): there the layer is clamped to read-only.
 */
export function createPersonalSharedMcp(deps: {
  paths: VoxLoomPaths;
  host: McpMountHost;
  installation: InstallationLookup;
  hourly: { count(installationId: string, sinceMs: number, level: "write" | "high"): number; record(installationId: string, detail: SharedMcpConfirmationAudit): void };
  accountLabel?: ((accountId: string) => string | null | undefined) | undefined;
  now?: (() => number) | undefined;
}): PersonalSharedMcpPort {
  const now = deps.now ?? Date.now;
  return {
    forRun({ installation: ref, senderAccountId, senderSubjectId }) {
      try {
        const installation = deps.installation(ref.hostAccountId, ref.installationId);
        if (installation === null || !installation.enabled || installation.state !== "active" || installation.sharedMcp.length === 0) return null;
        const platform = ref.hostAccountId === PLATFORM_OWNER_ACCOUNT_ID;
        // An account worker's own tenant is its process scope: a share source equal to it resolves to that scope, whose settings are the tenant's.
        const dependency = { host: deps.host, ownerAccountId: ref.hostAccountId, ...(platform ? {} : { localAccountId: ref.hostAccountId }) };
        const scopePaths = platform ? deps.paths : prepareAccountTenant(deps.paths, ref.hostAccountId).paths;
        const entries = currentSharedEntries(dependency, scopePaths, installation);
        if (entries.length === 0) return null;
        const owner = sharedMcpOwner(dependency, installation);
        const restrict = sharedMcpRestriction({ dependency, paths: scopePaths, installation, entries, owner, senderId: senderSubjectId, getInstallation: id => deps.installation(ref.hostAccountId, id) });
        const tools = platform ? restrict.tools : new Map([...restrict.tools].map(([serverId, access]) => [serverId, new Map([...access.keys()].map(name => [name, "read" as const]))] as const));
        const sourceLabel = installation.shareSourceAccountId === null || installation.shareSourceAccountId === dependency.localAccountId
          ? (platform ? "平台" : "群所有者") : deps.accountLabel?.(installation.shareSourceAccountId) ?? "群共享人";
        return {
          installationId: installation.installationId, ownerAccountId: owner, principalAccountId: owner,
          serverIds: entries.map(entry => entry.serverId), restrict: { ...restrict, tools }, sourceLabel,
          ownServerIds: ownCopies(deps, ownerPaths(dependency, scopePaths, owner), owner, senderAccountId, entries.map(entry => entry.serverId)),
          hourlyLimitReached: level => platform && deps.hourly.count(installation.installationId, now() - 3_600_000, level) >= (level === "high" ? SHARED_MCP_HIGH_HOURLY_LIMIT : SHARED_MCP_WRITE_HOURLY_LIMIT),
          audit: detail => { if (!platform) return; try { deps.hourly.record(installation.installationId, detail); } catch { /* auditing never breaks a call */ } },
        };
      } catch {
        return null;
      }
    },
  };
}

/** Ids of the member's own servers (credentials in place) that reach the same upstream as one of the shared servers. */
function ownCopies(deps: { paths: VoxLoomPaths; host: McpMountHost }, sourcePaths: VoxLoomPaths, sourceOwner: string, senderAccountId: string, sharedIds: readonly string[]): string[] {
  try {
    if (senderAccountId === sourceOwner) return [];
    const shared = readSettings(sourcePaths).mcpServers.filter(config => sharedIds.includes(config.serverId));
    const wanted = new Set(shared.map(config => sharedMcpEndpointFingerprint(config)));
    const ready = new Set(deps.host.list(senderAccountId).filter(server => server.credentialConfigured).map(server => server.serverId));
    return readSettings(prepareAccountTenant(deps.paths, senderAccountId).paths).mcpServers
      .filter(config => ready.has(config.serverId) && wanted.has(sharedMcpEndpointFingerprint(config))).map(config => config.serverId);
  } catch {
    return [];
  }
}
