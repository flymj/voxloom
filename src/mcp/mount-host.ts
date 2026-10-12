import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";
import type { McpRunGrant } from "../executor/mcp-mount.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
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
  prepare(input: { runRef: string; serverIds: readonly string[]; confirmation: McpConfirmationPort }): Promise<McpMountLease | null>;
  close(): Promise<void>;
}

/**
 * Servers with the `knowloom` profile are knowledge sources reached through the knowledge scope (grants, KB allowlists),
 * so they are never mounted here.
 * Starts the loopback mount proxy on first use. Server configuration is re-read from settings on every call, so removing
 * a server (or flipping it back to read-only) takes effect for runs already in flight.
 */
export function createMcpMountHost(options: {
  paths: VoxLoomPaths;
  credentials: CredentialStore;
  audit?: ((line: McpAuditLine) => void) | undefined;
  service?: McpServiceOptions | undefined;
}): McpMountHost {
  let starting: Promise<McpMountServerHandle> | null = null;
  const server = (confirmation: McpConfirmationPort): Promise<McpMountServerHandle> => {
    starting ??= startMcpMountServer({
      resolveServer: (serverId) => readSettings(options.paths).mcpServers.find((item) => item.serverId === serverId && item.profile !== "knowloom") ?? null,
      createClient: (config) => createMcpClient(options.credentials, config, options.service ?? {}),
      confirmation,
      audit: options.audit,
    }).catch((error: unknown) => {
      starting = null;
      throw error;
    });
    return starting;
  };
  return {
    async prepare({ runRef, serverIds, confirmation }) {
      const configured = readSettings(options.paths).mcpServers.filter((item) => item.profile !== "knowloom" && serverIds.includes(item.serverId));
      if (configured.length === 0) return null;
      const handle = await server(confirmation);
      const issued = handle.issueGrant({ runRef, serverIds: configured.map((item) => item.serverId) });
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
