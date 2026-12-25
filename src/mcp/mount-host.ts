import { mcpCredentialComplete } from "./credential-view.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings, type McpServerConfig } from "../config/settings.ts";
import { MCP_INSTRUCTION_TOOLS_PER_SERVER, type McpRunGrant } from "../executor/mcp-mount.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import {
  startMcpMountServer,
  type McpAuditLine,
  type McpGrantBudget,
  type McpConfirmationPort,
  type McpDryRunHook,
  type McpGrantRestriction,
  type McpMountGrantInput,
  type McpMountServerHandle,
  type McpRouteLine,
} from "./mount-server.ts";
import { accountIntegrationEnvironment } from "../config/account-integrations.ts";
import { WEB_ACCESS_SERVER_NAME, resolveWebAccessConfig } from "../web/access-config.ts";
import { startWebAccessServer, type WebAccessServerHandle } from "../web/access-server.ts";
import { McpClient, McpError, type McpTaskInfo, type McpTool, type McpToolResult, type McpTransportClient } from "./client.ts";
import {
  classifyTool, createMcpClient, declaredToolLevel, mcpLevelRank, mcpToolTier,
  type McpHighReason, type McpLevelSource, type McpServiceOptions, type McpToolLevel, type McpToolTier,
} from "./servers.ts";
import { McpStatusStore } from "./server-status.ts";

/** One run's mount: the grant that goes to the executor, and the call that revokes it. */
export interface McpMountLease {
  grant: McpRunGrant;
  /** Layer server ids that were not mounted because the base (own) set already has a server with that id. */
  skippedShared?: string[];
  /** Call counters so far; null after the lease closed. */
  budget?(): McpGrantBudget | null;
  close(): Promise<void>;
}

export interface McpMountLayer {
  /** Whose MCP configuration the ids refer to. */
  ownerAccountId: string;
  principalAccountId?: string | undefined;
  serverIds: readonly string[];
  restrict: McpGrantRestriction;
  confirmation?: McpConfirmationPort | undefined;
  /** How the group names the source of these servers (the mount instruction says 「共享自 …」). */
  sourceLabel?: string | undefined;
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
  /** Names of its text arguments: what an owner can hold to fixed values when granting the tool to an A2A caller. */
  textArguments?: string[];
  /** Effective risk level (read / write / high) and where it came from. */
  level: McpToolLevel;
  levelSource: McpLevelSource;
  reason?: McpHighReason;
  /** What the upstream annotations alone say, shown next to an override. */
  declared: { level: McpToolLevel; reason?: McpHighReason };
  /** True when an overridden tool's upstream declaration differs from what it was when first seen under the override. */
  declarationChanged?: boolean;
}

export type McpScopeToolsResult =
  | { ok: true; server: Pick<McpScopeServer, "serverId" | "label" | "readOnly">; tools: McpScopeTool[] }
  | { ok: false; reason: "unknown_server" | "not_authenticated" | "unauthorized" | "unreachable" | "failed"; status?: number; detail?: string };

export type McpReadToolCallResult =
  | { ok: true; result: McpToolResult }
  | {
    ok: false;
    reason: "unknown_server" | "not_authenticated" | "unauthorized" | "unreachable" | "unknown_tool" | "refused_not_read" | "tool_error" | "failed";
    status?: number;
    detail?: string;
  };

export type McpTaskPollResult =
  | { ok: true; task: McpTaskInfo; result?: McpToolResult }
  | {
    ok: false;
    reason: "unknown_server" | "not_authenticated" | "unauthorized" | "unreachable" | "not_found" | "unsupported" | "failed";
    status?: number;
    detail?: string;
  };

const TOOL_CACHE_MS = 60_000;
const TOOL_CACHE_MAX = 128;
/** A slow upstream must not hold a run's start: its server is then listed without tools. */
const GRANT_TOOLS_TIMEOUT_MS = 8_000;
const DESCRIPTION_MAX = 160;
/** The string properties of a tool's input schema (also `["string","null"]` and string enums), in the server's order. */
function textArgumentsOf(schema: Record<string, unknown>): string[] {
  const properties = schema.properties;
  if (typeof properties !== "object" || properties === null) return [];
  return Object.entries(properties as Record<string, unknown>).flatMap(([name, value]) => {
    const type = (value as { type?: unknown } | null)?.type;
    return (type === "string" || (Array.isArray(type) && type.includes("string"))) && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u.test(name) ? [name] : [];
  }).slice(0, 32);
}
const GRANT_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,100}$/u;

export interface McpMountHost {
  /** Built-in web tools can be mounted without an owner-configured MCP entry. */
  readonly supportsWebAccess?: boolean;
  /** The non-knowledge servers configured in the owner's scope (platform settings for the platform owner, else that user's tenant). Throws for an unusable owner. */
  list(ownerAccountId: string): McpScopeServer[];
  /** `tools/list` of one server in the owner's scope with run-time tiers; failures map to fixed reasons. */
  tools(ownerAccountId: string, serverId: string, signal?: AbortSignal, options?: { fresh?: boolean }): Promise<McpScopeToolsResult>;
  /**
   * Direct host-side invocation of a single READ-tier MCP tool (used by zero-LLM Watch probes).
   * Strictly re-verifies that the tool is allowed and classified as `read`-tier on every call; never invokes write/high/denied tools.
   */
  callReadTool?(
    ownerAccountId: string,
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpReadToolCallResult>;
  /**
   * Direct host-side poll of a standard MCP Task (`tasks/get`, and `tasks/result` once completed).
   */
  pollTask?(
    ownerAccountId: string,
    serverId: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<McpTaskPollResult>;
  /** Null when none of `serverIds` is a configured server any more. */
  prepare(input: {
    runRef: string;
    /** Copied onto the grant's audit lines. */
    correlationId?: string | undefined;
    /** Copied onto the grant's audit lines: the account whose scope serves the call, and who asked for the run. */
    principalAccountId?: string | undefined;
    requesterSubjectId?: string | undefined;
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
    /**
     * R13: a read-only Agent. The base servers are mounted with a read ceiling: tools judged above read are refused (`refused_level`).
     */
    readCeiling?: boolean | undefined;
    /** When set, write/high-risk MCP calls are intercepted before confirmation or upstream execution. */
    dryRun?: McpDryRunHook | undefined;
    /** Re-checked on every list and call of the base servers; false revokes the run's access at once. */
    guard?: ((serverId: string, tool: string | null) => boolean) | undefined;
    /** Whether a write or high-risk call of the base servers was approved by the user in advance; see `McpMountGrantInput.approve`. */
    approve?: McpMountGrantInput["approve"];
    /** Identity of the base servers when the grant is restricted (`shared`). */
    identity?: "shared" | undefined;
    /**
     * R6-2: the group's shared servers inside a member's own run. Each layer reads ANOTHER account's scope under its own restriction
     * and budgets; a server id the base already mounts is skipped (the member's own copy wins). The base servers become identity `self`.
     */
    layers?: readonly McpMountLayer[] | undefined;
    /** Routing facts of every call of a grant with an identity (`tool.route`). */
    onRoute?: ((line: McpRouteLine) => void) | undefined;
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
  /** True only in personal host-env mode; multi-tenant / dedicated-executor deployments refuse stdio MCP. */
  allowStdio?: boolean | undefined;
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
        transport: "streamable-http", auth: { kind: "none" }, timeoutMs: 30000, readOnly: true, trusted: false,
        tools: { allow: ["web_search", "web_fetch"] }, createdAt: new Date().toISOString() });
    } catch (error) { webServers.delete(owner); throw error; }
  };
  const allowStdio = options.allowStdio === true;
  const mountable = (item: McpServerConfig): boolean =>
    (item.transport !== "stdio" || allowStdio)
    && (item.transport !== "streamable-http" || item.profile !== "knowloom")
    && (!supportsWebAccess || item.serverId !== WEB_ACCESS_SERVER_NAME);
  const configs = (owner: string, scope: OwnerScope): McpServerConfig[] => [
    ...readSettings(scope.paths).mcpServers.filter(mountable), ...(webConfigs.has(owner) ? [webConfigs.get(owner)!] : []),
  ];
  const clientFor = (owner: string, scope: OwnerScope, config: McpServerConfig): McpTransportClient => {
    const web = webConfigs.get(owner);
    if (web && config.serverId === WEB_ACCESS_SERVER_NAME && config.transport === "streamable-http" && web.transport === "streamable-http" && config.url === web.url) {
      return new McpClient({ url: web.url, timeoutMs: web.timeoutMs,
        tokenProvider: { header: async () => `Bearer ${(await webServers.get(owner)!).token}` } });
    }
    return createMcpClient(scope.credentials, config, { ...(options.service ?? {}), allowStdio });
  };
  // Raw tools/list per owner+server for a short while; tiers are recomputed from the current policy on every read.
  const toolCache = new Map<string, { at: number; tools: McpTool[] }>();
  const fetchTools = async (owner: string, scope: OwnerScope, config: McpServerConfig, signal: AbortSignal, fresh = false): Promise<McpTool[]> => {
    const endpointKey = config.transport === "stdio" ? `stdio:${config.command}\0${JSON.stringify(config.args)}` : config.url;
    const key = `${owner}\u0000${config.serverId}\u0000${endpointKey}`;
    const cached = toolCache.get(key);
    if (!fresh && cached !== undefined && Date.now() - cached.at < TOOL_CACHE_MS) return cached.tools;
    if (!mcpCredentialComplete(config, scope.credentials.getMcpCredential(config.serverId))) throw new McpError("unauthorized", "not authenticated");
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
  /**
   * Tool names whose upstream declaration changed since they were first seen under a user override. The baseline is kept
   * per server next to the status cache and dropped for tools that no longer have an override.
   */
  const declarationChanges = (root: string, config: McpServerConfig, tools: readonly McpTool[]): Set<string> => {
    const changed = new Set<string>();
    const levels = config.tools?.levels;
    const store = new McpStatusStore(root);
    try {
      const before = store.readDeclared(config.serverId);
      const next: Record<string, string> = {};
      for (const tool of tools) {
        if (levels?.[tool.name] === undefined) continue;
        const declared = declaredToolLevel(tool);
        const key = `${declared.level}:${declared.reason ?? ""}`;
        next[tool.name] = before[tool.name] ?? key;
        if (next[tool.name] !== key) changed.add(tool.name);
      }
      if (JSON.stringify(before) !== JSON.stringify(next)) store.writeDeclared(config.serverId, next);
    } catch {
      // best effort: a note about a changed declaration must never fail the listing
    }
    return changed;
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
        credentialConfigured: mcpCredentialComplete(item, scope.credentials.getMcpCredential(item.serverId)) && (item.auth.kind !== "none" || (item.transport === "stdio" && (item.secretEnvNames?.length ?? 0) > 0)),
      }));
    },
    async tools(ownerAccountId, serverId, signal, options) {
      const scope = scopeOf(ownerAccountId);
      const config = readSettings(scope.paths).mcpServers.find((item) => item.serverId === serverId && mountable(item));
      if (config === undefined) return { ok: false, reason: "unknown_server" };
      if (!mcpCredentialComplete(config, scope.credentials.getMcpCredential(serverId))) return { ok: false, reason: "not_authenticated" };
      try {
        const raw = await fetchTools(ownerAccountId, scope, config, AbortSignal.any([...(signal === undefined ? [] : [signal]), AbortSignal.timeout(config.timeoutMs)]), options?.fresh === true);
        const changed = declarationChanges(scope.paths.root, config, raw);
        return {
          ok: true,
          server: { serverId: config.serverId, label: config.label, readOnly: config.readOnly },
          tools: raw.map((tool) => {
            const verdict = classifyTool(config, tool);
            return {
              name: tool.name,
              tier: mcpToolTier(config, tool),
              share: mcpToolTier({ ...config, readOnly: false }, tool),
              description: tool.description.replace(/\s+/gu, " ").trim().slice(0, DESCRIPTION_MAX),
              textArguments: textArgumentsOf(tool.inputSchema),
              level: verdict.level,
              levelSource: verdict.levelSource,
              ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
              declared: (({ level, reason }) => ({ level, ...(reason === undefined ? {} : { reason }) }))(declaredToolLevel(tool)),
              ...(changed.has(tool.name) ? { declarationChanged: true } : {}),
            };
          }),
        };
      } catch (error) {
        if (error instanceof McpError) {
          const reason = error.code === "unauthorized" ? "unauthorized" : error.code === "unreachable" ? "unreachable" : "failed";
          return { ok: false, reason, ...(error.status === undefined ? {} : { status: error.status }), detail: error.message };
        }
        return { ok: false, reason: "failed" };
      }
    },
    async callReadTool(ownerAccountId, serverId, toolName, args, signal) {
      const scope = scopeOf(ownerAccountId);
      const config = readSettings(scope.paths).mcpServers.find((item) => item.serverId === serverId && mountable(item));
      if (config === undefined) return { ok: false, reason: "unknown_server" };
      if (!mcpCredentialComplete(config, scope.credentials.getMcpCredential(serverId))) return { ok: false, reason: "not_authenticated" };
      const effectiveSignal = AbortSignal.any([...(signal === undefined ? [] : [signal]), AbortSignal.timeout(config.timeoutMs)]);
      let rawTools: McpTool[];
      try {
        rawTools = await fetchTools(ownerAccountId, scope, config, effectiveSignal, false);
      } catch (error) {
        if (error instanceof McpError) {
          const reason = error.code === "unauthorized" ? "unauthorized" : error.code === "unreachable" ? "unreachable" : "failed";
          return { ok: false, reason, ...(error.status === undefined ? {} : { status: error.status }), detail: error.message };
        }
        return { ok: false, reason: "failed" };
      }
      const definition = rawTools.find((item) => item.name === toolName);
      if (definition === undefined) return { ok: false, reason: "unknown_tool", detail: `tool "${toolName}" not found on server "${serverId}"` };
      const verdict = classifyTool(config, definition);
      // Hard invariant: background watch probes may ONLY execute read-tier tools.
      if (!verdict.allowed || verdict.level !== "read" || verdict.confirm) {
        return { ok: false, reason: "refused_not_read", detail: `tool "${toolName}" is not read-tier (level=${verdict.level})` };
      }
      const client = clientFor(ownerAccountId, scope, config);
      try {
        const raw = await client.callTool(toolName, args, { signal: effectiveSignal });
        const redactedContent = raw.content.map((item: unknown) =>
          typeof item === "object" && item !== null && !Array.isArray(item) && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string"
            ? { ...(item as Record<string, unknown>), text: client.redact((item as { text: string }).text) }
            : item,
        );
        return {
          ok: true,
          result: {
            text: client.redact(raw.text),
            content: redactedContent,
            ...(raw.structuredContent === undefined ? {} : { structuredContent: raw.structuredContent }),
            ...(raw.task === undefined ? {} : { task: raw.task }),
          },
        };
      } catch (error) {
        if (error instanceof McpError) {
          const reason = error.code === "unauthorized"
            ? "unauthorized"
            : error.code === "unreachable"
              ? "unreachable"
              : error.code === "tool_error"
                ? "tool_error"
                : "failed";
          return { ok: false, reason, ...(error.status === undefined ? {} : { status: error.status }), detail: error.message };
        }
        return { ok: false, reason: "failed" };
      } finally {
        await client.close().catch(() => {});
      }
    },
    async pollTask(ownerAccountId, serverId, taskId, signal) {
      const scope = scopeOf(ownerAccountId);
      const config = readSettings(scope.paths).mcpServers.find((item) => item.serverId === serverId && mountable(item));
      if (config === undefined) return { ok: false, reason: "unknown_server" };
      if (!mcpCredentialComplete(config, scope.credentials.getMcpCredential(serverId))) return { ok: false, reason: "not_authenticated" };
      const effectiveSignal = AbortSignal.any([...(signal === undefined ? [] : [signal]), AbortSignal.timeout(config.timeoutMs)]);
      const client = clientFor(ownerAccountId, scope, config);
      if (client.getTask === undefined) {
        await client.close().catch(() => {});
        return { ok: false, reason: "unsupported", detail: "MCP transport does not support tasks/get" };
      }
      try {
        const task = await client.getTask(taskId, { signal: effectiveSignal });
        let result: McpToolResult | undefined;
        if (task.status === "completed" && client.getTaskResult !== undefined) {
          const raw = await client.getTaskResult(taskId, { signal: effectiveSignal });
          result = {
            text: client.redact(raw.text),
            content: raw.content,
            ...(raw.structuredContent === undefined ? {} : { structuredContent: raw.structuredContent }),
          };
        }
        return { ok: true, task, ...(result === undefined ? {} : { result }) };
      } catch (error) {
        if (error instanceof McpError) {
          const reason = error.code === "unauthorized"
            ? "unauthorized"
            : error.code === "unreachable"
              ? "unreachable"
              : error.details.rpcCode === -32601
                ? "unsupported"
                : error.details.rpcCode === -32602 || error.message.toLowerCase().includes("not found")
                  ? "not_found"
                  : "failed";
          return { ok: false, reason, ...(error.status === undefined ? {} : { status: error.status }), detail: error.message };
        }
        return { ok: false, reason: "failed" };
      } finally {
        await client.close().catch(() => {});
      }
    },
    async prepare({ runRef, correlationId, principalAccountId, requesterSubjectId, serverIds, confirmation, ownerAccountId, restrict, readCeiling, dryRun, guard, approve, identity, layers, onRoute }) {
      const scope = scopeOf(ownerAccountId);
      if (supportsWebAccess && serverIds.includes(WEB_ACCESS_SERVER_NAME)) await ensureWeb(ownerAccountId, scope);
      const configured = configs(ownerAccountId, scope).filter(item => serverIds.includes(item.serverId));
      // Layers: configured servers of each layer's own owner scope, minus ids the base already mounts (the member's own copy wins).
      const baseIds = new Set(configured.map(item => item.serverId));
      const skippedShared: string[] = [];
      const layerPlans = (layers ?? []).map(layer => {
        const layerScope = scopeOf(layer.ownerAccountId);
        const items = configs(layer.ownerAccountId, layerScope).filter(item => layer.serverIds.includes(item.serverId));
        const mounted = items.filter(item => { if (baseIds.has(item.serverId)) { skippedShared.push(item.serverId); return false; } baseIds.add(item.serverId); return true; });
        return { layer, layerScope, items: mounted };
      }).filter(plan => plan.items.length > 0);
      if (configured.length === 0 && layerPlans.length === 0) return null;
      const handle = await server(options.confirmation ?? confirmation ?? { request: async () => "rejected" });
      const layered = layerPlans.length > 0;
      const issued = handle.issueGrant({
        runRef, correlationId, principalAccountId, requesterSubjectId, serverIds: configured.map((item) => item.serverId), scope: ownerAccountId, restrict,
        ...(readCeiling === true ? { readCeiling: true } : {}),
        ...(dryRun === undefined ? {} : { dryRun }),
        ...(guard === undefined ? {} : { guard }),
        ...(approve === undefined ? {} : { approve }),
        ...(layered ? { identity: "self" as const } : identity === undefined ? {} : { identity }),
        ...(layered ? { layers: layerPlans.map(plan => ({ serverIds: plan.items.map(item => item.serverId), scope: plan.layer.ownerAccountId, principalAccountId: plan.layer.principalAccountId,
          restrict: plan.layer.restrict, confirmation: plan.layer.confirmation })) } : {}),
        ...(onRoute === undefined ? {} : { onRoute }),
      });
      // Tool tiers for the run instruction. Best effort: an unreachable server is listed without tools, never blocks the run.
      const signal = AbortSignal.timeout(GRANT_TOOLS_TIMEOUT_MS);
      const describe = async (owner: string, ownerScope: OwnerScope, item: McpServerConfig, restriction: McpGrantRestriction | undefined, tag: { identity?: "self" | "shared"; source?: string }) => {
        const access = restriction?.tools.get(item.serverId);
        // Restricted: only allow-listed tools are named; `readOnly` is true only while every listed tool is a read.
        const base = {
          serverId: item.serverId, label: item.label,
          readOnly: restriction === undefined ? item.readOnly : ![...(access?.values() ?? [])].some((level) => level !== "read"),
          ...(tag.identity === undefined ? {} : { identity: tag.identity }), ...(tag.source === undefined ? {} : { source: tag.source }),
        };
        try {
          const visible = (await fetchTools(owner, ownerScope, item, signal))
            .filter((tool) => restriction === undefined || access?.has(tool.name) === true || restriction.readRest?.has(item.serverId) === true)
            .flatMap((tool) => {
              const verdict = classifyTool({ ...item, readOnly: false }, tool);
              const shared = access?.get(tool.name) ?? (restriction?.readRest?.has(item.serverId) === true ? "read" : undefined);
              // Same rule as the proxy: a restricted entry counts only while the upstream level still fits it, and the server is writable.
              const tier = restriction === undefined ? mcpToolTier(item, tool)
                : !verdict.allowed ? "denied"
                  : shared === "read" ? (verdict.level === "read" ? "read" : "denied")
                    : shared === "write" ? (!item.readOnly && verdict.level === "write" ? "write" : "denied")
                      : shared === "high" ? (!item.readOnly && verdict.level !== "read" ? "write" : "denied") : "denied";
              if (tier === "denied" || !GRANT_TOOL_NAME.test(tool.name)) return [];
              return [{ name: tool.name, tier, level: verdict.level, ...(verdict.level === "high" && verdict.reason !== undefined ? { reason: verdict.reason } : {}) }];
            })
            .sort((a, b) => mcpLevelRank(a.level) - mcpLevelRank(b.level) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          return { ...base, tools: visible.slice(0, MCP_INSTRUCTION_TOOLS_PER_SERVER), more: Math.max(0, visible.length - MCP_INSTRUCTION_TOOLS_PER_SERVER) };
        } catch {
          return base;
        }
      };
      const servers = await Promise.all([
        ...configured.map((item) => describe(ownerAccountId, scope, readCeiling === true ? { ...item, readOnly: true } : item, restrict, layered ? { identity: "self" } : {})),
        ...layerPlans.flatMap(plan => plan.items.map(item => describe(plan.layer.ownerAccountId, plan.layerScope, item, plan.layer.restrict,
          { identity: "shared", ...(plan.layer.sourceLabel === undefined ? {} : { source: plan.layer.sourceLabel }) }))),
      ]);
      return {
        grant: { url: handle.url, token: issued.token, servers },
        ...(skippedShared.length === 0 ? {} : { skippedShared }),
        budget: () => handle.grantBudget(issued.grantId),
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
