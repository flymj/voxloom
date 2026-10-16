import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings, type McpServerConfig } from "../config/settings.ts";
import { MCP_INSTRUCTION_TOOLS_PER_SERVER, type McpRunGrant } from "../executor/mcp-mount.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import {
  startMcpMountServer,
  type McpAuditLine,
  type McpConfirmationPort,
  type McpGrantRestriction,
  type McpMountServerHandle,
} from "./mount-server.ts";
import { accountIntegrationEnvironment } from "../config/account-integrations.ts";
import { WEB_ACCESS_SERVER_NAME, resolveWebAccessConfig } from "../web/access-config.ts";
import { startWebAccessServer, type WebAccessServerHandle } from "../web/access-server.ts";
import { McpClient, McpError, type McpTool } from "./client.ts";
import { createMcpClient, mcpToolTier, type McpServiceOptions, type McpToolTier } from "./servers.ts";

/** One run's mount: the grant that goes to the executor, and the call that revokes it. */
export interface McpMountLease {
  grant: McpRunGrant;
  close(): Promise<void>;
}

/** One server in an owner's scope, as an Agent may see it. Never carries a URL, header or token. */
export interface McpScopeServer {
  serverId: string;
  label: string;
  readOnly: boolean;
  credentialConfigured: boolean;
}

export interface McpScopeTool {
  name: string;
  tier: McpToolTier;
  /** Tier if the server were writable: what a group share can offer (`read`, `write` or `denied`). */
  share: McpToolTier;
  description: string;
}

export type McpScopeToolsResult =
  | { ok: true; server: Pick<McpScopeServer, "serverId" | "label" | "readOnly">; tools: McpScopeTool[] }
  | { ok: false; reason: "unknown_server" | "not_authenticated" | "unauthorized" | "unreachable" | "failed" };

const TOOL_CACHE_MS = 60_000;
const TOOL_CACHE_MAX = 128;
/** A slow upstream must not hold a run's start: its server is then listed without tools. */
const GRANT_TOOLS_TIMEOUT_MS = 8_000;
const DESCRIPTION_MAX = 160;
const GRANT_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,100}$/u;

export interface McpMountHost {
  /** Built-in web tools can be mounted without an owner-configured MCP entry. */
  readonly supportsWebAccess?: boolean;
  /** The non-knowledge servers configured in the owner's scope (platform settings for the platform owner, else that user's tenant). Throws for an unusable owner. */
  list(ownerAccountId: string): McpScopeServer[];
  /** `tools/list` of one server in the owner's scope with run-time tiers; failures map to fixed reasons. */
  tools(ownerAccountId: string, serverId: string, signal?: AbortSignal): Promise<McpScopeToolsResult>;
  /** Null when none of `serverIds` is a configured server any more. */
  prepare(input: {
    runRef: string;
    serverIds: readonly string[];
    /** Required unless the host was created with its own `confirmation` (the one port its proxy uses). */
    confirmation?: McpConfirmationPort | undefined;
    /**
     * Whose MCP configuration the ids refer to: the platform owner resolves from the platform settings and credentials,
     * any other account from its own tenant (`users/<id>`). The two are never mixed.
     */
    ownerAccountId: string;
    /** Group-shared grant: allow-listed read tools (and confirmed write tools), with guard and budgets; see `McpGrantRestriction`. */
    restrict?: McpGrantRestriction | undefined;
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
  /** The single confirmation port of this host's proxy (it captures the first port it is given); otherwise the first prepare's. */
  confirmation?: McpConfirmationPort | undefined;
  service?: McpServiceOptions | undefined;
  webAccess?: true | { fetchImpl?: typeof fetch };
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
  const webServers = new Map<string, Promise<WebAccessServerHandle>>();
  const webConfigs = new Map<string, McpServerConfig>();
  const supportsWebAccess = options.webAccess !== undefined;
  const ensureWeb = async (owner: string, scope: OwnerScope): Promise<void> => {
    let pending = webServers.get(owner);
    if (!pending) {
      pending = startWebAccessServer({
        config: () => {
          const env = accountIntegrationEnvironment(scope.paths.root);
          return resolveWebAccessConfig({ enabled: true, exaApiKey: env.VOXLOOM_EXA_API_KEY ?? null, braveApiKey: env.VOXLOOM_BRAVE_API_KEY ?? null });
        },
        ...(typeof options.webAccess === "object" && options.webAccess.fetchImpl ? { fetchImpl: options.webAccess.fetchImpl } : {}),
      });
      webServers.set(owner, pending);
    }
    try {
      const handle = await pending;
      webConfigs.set(owner, { serverId: WEB_ACCESS_SERVER_NAME, label: "网页搜索与读取", url: handle.url,
        transport: "streamable-http", auth: { kind: "none" }, timeoutMs: 30000, readOnly: true,
        tools: { allow: ["web_search", "web_fetch"] }, createdAt: new Date().toISOString() });
    } catch (error) { webServers.delete(owner); throw error; }
  };
  const mountable = (item: McpServerConfig): boolean => item.profile !== "knowloom" && (!supportsWebAccess || item.serverId !== WEB_ACCESS_SERVER_NAME);
  const configs = (owner: string, scope: OwnerScope): McpServerConfig[] => [
    ...readSettings(scope.paths).mcpServers.filter(mountable), ...(webConfigs.has(owner) ? [webConfigs.get(owner)!] : []),
  ];
  const clientFor = (owner: string, scope: OwnerScope, config: McpServerConfig): McpClient => {
    const web = webConfigs.get(owner);
    if (web && config.serverId === WEB_ACCESS_SERVER_NAME && config.url === web.url) {
      return new McpClient({ url: web.url, timeoutMs: web.timeoutMs,
        tokenProvider: { header: async () => `Bearer ${(await webServers.get(owner)!).token}` } });
    }
    return createMcpClient(scope.credentials, config, options.service ?? {});
  };
  // Raw tools/list per owner+server for a short while; tiers are recomputed from the current policy on every read.
  const toolCache = new Map<string, { at: number; tools: McpTool[] }>();
  const fetchTools = async (owner: string, scope: OwnerScope, config: McpServerConfig, signal: AbortSignal): Promise<McpTool[]> => {
    const key = `${owner}\u0000${config.serverId}\u0000${config.url}`;
    const cached = toolCache.get(key);
    if (cached !== undefined && Date.now() - cached.at < TOOL_CACHE_MS) return cached.tools;
    if (config.auth.kind !== "none" && scope.credentials.getMcpCredential(config.serverId) === null) throw new McpError("unauthorized", "not authenticated");
    const client = clientFor(owner, scope, config);
    try {
      const tools = await client.listTools({ signal });
      if (toolCache.size >= TOOL_CACHE_MAX) toolCache.delete(toolCache.keys().next().value!);
      toolCache.set(key, { at: Date.now(), tools });
      return tools;
    } finally {
      await client.close().catch(() => {});
    }
  };
  let starting: Promise<McpMountServerHandle> | null = null;
  const server = (confirmation: McpConfirmationPort): Promise<McpMountServerHandle> => {
    starting ??= startMcpMountServer({
      resolveServer: (serverId, owner) => {
        try {
          const account = owner ?? PLATFORM_OWNER_ACCOUNT_ID;
          return configs(account, scopeOf(account)).find(item => item.serverId === serverId) ?? null;
        } catch {
          return null;
        }
      },
      createClient: (config, owner) => { const account = owner ?? PLATFORM_OWNER_ACCOUNT_ID; return clientFor(account, scopeOf(account), config); },
      confirmation,
      audit: options.audit,
    }).catch((error: unknown) => {
      starting = null;
      throw error;
    });
    return starting;
  };
  return {
    supportsWebAccess,
    list(ownerAccountId) {
      const scope = scopeOf(ownerAccountId);
      return readSettings(scope.paths).mcpServers.filter(mountable).map((item) => ({
        serverId: item.serverId,
        label: item.label,
        readOnly: item.readOnly,
        credentialConfigured: scope.credentials.getMcpCredential(item.serverId) !== null,
      }));
    },
    async tools(ownerAccountId, serverId, signal) {
      const scope = scopeOf(ownerAccountId);
      const config = readSettings(scope.paths).mcpServers.find((item) => item.serverId === serverId && mountable(item));
      if (config === undefined) return { ok: false, reason: "unknown_server" };
      if (config.auth.kind !== "none" && scope.credentials.getMcpCredential(serverId) === null) return { ok: false, reason: "not_authenticated" };
      try {
        const raw = await fetchTools(ownerAccountId, scope, config, AbortSignal.any([...(signal === undefined ? [] : [signal]), AbortSignal.timeout(config.timeoutMs)]));
        return {
          ok: true,
          server: { serverId: config.serverId, label: config.label, readOnly: config.readOnly },
          tools: raw.map((tool) => ({
            name: tool.name,
            tier: mcpToolTier(config, tool),
            share: mcpToolTier({ ...config, readOnly: false }, tool),
            description: tool.description.replace(/\s+/gu, " ").trim().slice(0, DESCRIPTION_MAX),
          })),
        };
      } catch (error) {
        return { ok: false, reason: error instanceof McpError && error.code === "unauthorized" ? "unauthorized" : error instanceof McpError && error.code === "unreachable" ? "unreachable" : "failed" };
      }
    },
    async prepare({ runRef, serverIds, confirmation, ownerAccountId, restrict }) {
      const scope = scopeOf(ownerAccountId);
      if (supportsWebAccess && serverIds.includes(WEB_ACCESS_SERVER_NAME)) await ensureWeb(ownerAccountId, scope);
      const configured = configs(ownerAccountId, scope).filter(item => serverIds.includes(item.serverId));
      if (configured.length === 0) return null;
      const handle = await server(options.confirmation ?? confirmation ?? { request: async () => "rejected" });
      const issued = handle.issueGrant({ runRef, serverIds: configured.map((item) => item.serverId), scope: ownerAccountId, restrict });
      // Tool tiers for the run instruction. Best effort: an unreachable server is listed without tools, never blocks the run.
      const signal = AbortSignal.timeout(GRANT_TOOLS_TIMEOUT_MS);
      const servers = await Promise.all(configured.map(async (item) => {
        const access = restrict?.tools.get(item.serverId);
        // Restricted: only allow-listed tools are named; `readOnly` is true only while every listed tool is a read.
        const base = {
          serverId: item.serverId, label: item.label,
          readOnly: restrict === undefined ? item.readOnly : ![...(access?.values() ?? [])].includes("write"),
        };
        try {
          const visible = (await fetchTools(ownerAccountId, scope, item, signal))
            .filter((tool) => restrict === undefined || access?.has(tool.name) === true)
            .map((tool) => {
              const level = access?.get(tool.name);
              // A write entry is judged as on a writable server, and only counts while the server really is writable.
              const tier = restrict === undefined ? mcpToolTier(item, tool)
                : level === "write" ? (item.readOnly ? "denied" : mcpToolTier({ ...item, readOnly: false }, tool))
                  : mcpToolTier({ ...item, readOnly: true }, tool);
              return { name: tool.name, tier, level };
            })
            .filter((tool): tool is { name: string; tier: "read" | "write"; level: "read" | "write" | undefined } =>
              tool.tier !== "denied" && GRANT_TOOL_NAME.test(tool.name) && (restrict === undefined || tool.tier === tool.level))
            .map(({ name, tier }) => ({ name, tier }))
            .sort((a, b) => (a.tier === b.tier ? 0 : a.tier === "read" ? -1 : 1) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          return { ...base, tools: visible.slice(0, MCP_INSTRUCTION_TOOLS_PER_SERVER), more: Math.max(0, visible.length - MCP_INSTRUCTION_TOOLS_PER_SERVER) };
        } catch {
          return base;
        }
      }));
      return {
        grant: { url: handle.url, token: issued.token, servers },
        close: () => handle.revokeGrant(issued.grantId),
      };
    },
    async close() {
      const pending = starting;
      starting = null;
      if (pending !== null) await (await pending.catch(() => null))?.close();
      await Promise.all([...webServers.values()].map(async server => (await server.catch(() => null))?.close()));
      webServers.clear(); webConfigs.clear();
    },
  };
}
