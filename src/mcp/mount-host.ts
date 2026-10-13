import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings, type McpServerConfig } from "../config/settings.ts";
import type { McpRunGrant } from "../executor/mcp-mount.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import {
  startMcpMountServer,
  type McpAuditLine,
  type McpConfirmationPort,
  type McpMountServerHandle,
} from "./mount-server.ts";
import { createMcpClient, type McpServiceOptions } from "./servers.ts";

/** One run's mount: the grant that goes to the executor, and the call that revokes it. */
export interface McpMountLease {
  grant: McpRunGrant;
  close(): Promise<void>;
}

export interface McpMountHost {
  /** Null when none of `serverIds` is a configured server any more. */
  prepare(input: {
    runRef: string;
    serverIds: readonly string[];
    confirmation: McpConfirmationPort;
    /**
     * Whose MCP configuration the ids refer to: the platform owner resolves from the platform settings and credentials,
     * any other account from its own tenant (`users/<id>`). The two are never mixed.
     */
    ownerAccountId: string;
  }): Promise<McpMountLease | null>;
  close(): Promise<void>;
}

interface OwnerScope {
  paths: VoxLoomPaths;
  credentials: CredentialStore;
}

/**
 * Servers with the `knowloom` profile are knowledge sources reached through the knowledge scope (grants, KB allowlists),
 * so they are never mounted here.
 * Configuration is owner-scoped: a platform Agent resolves ids against the platform settings and credentials, a user-owned
 * Agent against that user's tenant settings and credential store only. Starts the loopback mount proxy on first use.
 * Server configuration is re-read from settings on every call, so removing a server (or flipping it back to read-only)
 * takes effect for runs already in flight.
 */
export function createMcpMountHost(options: {
  paths: VoxLoomPaths;
  credentials: CredentialStore;
  audit?: ((line: McpAuditLine) => void) | undefined;
  service?: McpServiceOptions | undefined;
}): McpMountHost {
  const tenants = new Map<string, OwnerScope>();
  // Throws for a malformed account id or an unsafe tenant directory: the caller fails closed.
  const scopeOf = (owner: string | undefined): OwnerScope => {
    if (owner === undefined || owner === PLATFORM_OWNER_ACCOUNT_ID) return { paths: options.paths, credentials: options.credentials };
    let scope = tenants.get(owner);
    if (scope === undefined) {
      const tenant = prepareAccountTenant(options.paths, owner);
      scope = { paths: tenant.paths, credentials: CredentialStore.open(tenant.paths.credentialsFile) };
      tenants.set(owner, scope);
    }
    return scope;
  };
  const mountable = (item: McpServerConfig): boolean => item.profile !== "knowloom";
  let starting: Promise<McpMountServerHandle> | null = null;
  const server = (confirmation: McpConfirmationPort): Promise<McpMountServerHandle> => {
    starting ??= startMcpMountServer({
      resolveServer: (serverId, owner) => {
        try {
          return readSettings(scopeOf(owner).paths).mcpServers.find((item) => item.serverId === serverId && mountable(item)) ?? null;
        } catch {
          return null;
        }
      },
      createClient: (config, owner) => createMcpClient(scopeOf(owner).credentials, config, options.service ?? {}),
      confirmation,
      audit: options.audit,
    }).catch((error: unknown) => {
      starting = null;
      throw error;
    });
    return starting;
  };
  return {
    async prepare({ runRef, serverIds, confirmation, ownerAccountId }) {
      const scope = scopeOf(ownerAccountId);
      const configured = readSettings(scope.paths).mcpServers.filter((item) => mountable(item) && serverIds.includes(item.serverId));
      if (configured.length === 0) return null;
      const handle = await server(confirmation);
      const issued = handle.issueGrant({ runRef, serverIds: configured.map((item) => item.serverId), scope: ownerAccountId });
      return {
        grant: {
          url: handle.url,
          token: issued.token,
          servers: configured.map((item) => ({ serverId: item.serverId, label: item.label, readOnly: item.readOnly })),
        },
        close: () => handle.revokeGrant(issued.grantId),
      };
    },
    async close() {
      const pending = starting;
      starting = null;
      if (pending !== null) await (await pending.catch(() => null))?.close();
    },
  };
}
