import { createHash } from "node:crypto";

import type { InstallationSharedMcpServer, InstallationSharedMcpTool } from "../domain.ts";
import type { McpServerConfig } from "../config/settings.ts";

export const SHARED_MCP_MAX_SERVERS = 8;
export const SHARED_MCP_MAX_TOOLS = 64;
/** Approved shared calls per installation and hour: write tools, and (lower) high-risk tools. */
export const SHARED_MCP_WRITE_HOURLY_LIMIT = 20;
export const SHARED_MCP_HIGH_HOURLY_LIMIT = 5;
const ACCESS_RANK = { read: 0, write: 1, high: 2 } as const;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,100}$/u;

export type SharedMcpErrorCode =
  | "shared_mcp_invalid"
  | "shared_mcp_server_unknown"
  | "shared_mcp_not_authenticated"
  | "shared_mcp_upstream_unavailable"
  | "shared_mcp_tool_unknown"
  | "shared_mcp_tool_not_read_only"
  | "shared_mcp_tool_not_write"
  | "shared_mcp_server_read_only"
  | "shared_mcp_direct_conversation"
  | "shared_mcp_provider_unsupported"
  | "group_share_invalid"
  | "group_share_source_invalid"
  | "group_share_knowledge_unavailable"
  | "group_share_source_must_be_host"
  | "group_share_plugin_not_installed"
  | "group_share_direct_conversation"
  | "group_share_provider_unsupported"
  | "group_share_unavailable";

export class SharedMcpError extends Error {
  readonly status = 400;
  constructor(readonly code: SharedMcpErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "SharedMcpError";
  }
}

type FingerprintConfig = Pick<McpServerConfig, "serverId" | "auth"> & {
  transport?: "streamable-http" | "stdio" | undefined;
  url?: string | undefined;
  command?: string | undefined;
  args?: readonly string[] | undefined;
  headers?: Record<string, string> | undefined;
  secretHeaderNames?: readonly string[] | undefined;
};

/**
 * Identity of what the operator confirmed: server id, URL, auth kind, the secret header name set and the plain header
 * name set. A different value of any of these invalidates the share; rotating a credential (same names) does not.
 * Servers without any custom header hash exactly as before (`serverId\0url\0auth`), so existing confirmations stay valid.
 */
export function sharedMcpFingerprint(config: FingerprintConfig): string {
  const secret = [...(config.secretHeaderNames ?? [])].map((name) => name.toLowerCase()).sort();
  const plain = Object.keys(config.headers ?? {}).map((name) => name.toLowerCase()).sort();
  const target = config.transport === "stdio" ? `stdio:${config.command ?? ""}` : (config.url ?? "");
  const base = `${config.serverId}\0${target}\0${config.auth.kind}`;
  const text = secret.length === 0 && plain.length === 0 ? base : `${base}\0secret:${secret.join(",")}\0plain:${plain.join(",")}`;
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * The upstream a server points at, without its local id: URL, auth kind and the header name sets (no values). Two configs with the same
 * endpoint fingerprint are the same service reached under possibly different local names (R6-2: a member's own copy of a shared server).
 */
export function sharedMcpEndpointFingerprint(config: FingerprintConfig): string {
  const secret = [...(config.secretHeaderNames ?? [])].map((name) => name.toLowerCase()).sort();
  const plain = Object.keys(config.headers ?? {}).map((name) => name.toLowerCase()).sort();
  const target = config.transport === "stdio" ? `stdio:${config.command ?? ""}` : (config.url ?? "");
  return createHash("sha256").update(`${target}\0${config.auth.kind}\0secret:${secret.join(",")}\0plain:${plain.join(",")}`).digest("hex").slice(0, 16);
}

/**
 * What a future grant (G2 design 2.5 `bindings.fingerprints`) records about an MCP server: the fingerprint and the
 * identity facts behind it (auth kind and secret header names, no values). No behaviour depends on it yet.
 */
export function mcpSharingBindings(config: FingerprintConfig): { fingerprint: string; authKind: McpServerConfig["auth"]["kind"]; secretHeaderNames: string[] } {
  return {
    fingerprint: sharedMcpFingerprint(config),
    authKind: config.auth.kind,
    secretHeaderNames: [...(config.secretHeaderNames ?? [])].sort(),
  };
}

export interface SharedMcpInputEntry {
  serverId: string;
  tools: InstallationSharedMcpTool[];
}

/** Validates the submitted shape; a tool is a name (read) or `{name, access}`; dedupes and sorts by name. Order of servers is kept. */
export function normalizeSharedMcp(input: unknown): SharedMcpInputEntry[] {
  const invalid = (message: string): never => {
    throw new SharedMcpError("shared_mcp_invalid", message);
  };
  if (!Array.isArray(input)) return invalid("servers must be an array");
  if (input.length > SHARED_MCP_MAX_SERVERS) return invalid(`at most ${SHARED_MCP_MAX_SERVERS} servers can be shared`);
  const seen = new Set<string>();
  const result: SharedMcpInputEntry[] = [];
  for (const item of input as unknown[]) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return invalid("each server must be an object");
    const { serverId, tools } = item as { serverId?: unknown; tools?: unknown };
    if (typeof serverId !== "string" || serverId === "" || serverId.length > 200) return invalid("serverId is invalid");
    if (seen.has(serverId)) return invalid(`duplicate server ${serverId}`);
    seen.add(serverId);
    if (!Array.isArray(tools) || tools.length === 0) return invalid(`server ${serverId} needs at least one tool`);
    const access = new Map<string, "read" | "write" | "high">();
    for (const tool of tools as unknown[]) {
      let name: unknown = tool;
      let level: unknown = "read";
      if (typeof tool === "object" && tool !== null && !Array.isArray(tool)) {
        ({ name, access: level } = tool as { name?: unknown; access?: unknown });
      }
      if (typeof name !== "string" || !TOOL_NAME.test(name)) return invalid(`tool name is invalid for server ${serverId}`);
      if (level !== "read" && level !== "write" && level !== "high") return invalid(`tool access is invalid for server ${serverId}`);
      const known = access.get(name);
      if (known !== undefined && known !== level) return invalid(`tool ${name} on server ${serverId} is listed with conflicting access`);
      access.set(name, level);
    }
    if (access.size > SHARED_MCP_MAX_TOOLS) return invalid(`server ${serverId} shares more than ${SHARED_MCP_MAX_TOOLS} tools`);
    const sorted = [...access].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([name, level]) => ({ name, access: level }));
    result.push({ serverId, tools: sorted });
  }
  return result;
}

export type SharedMcpStatus = "active" | "needs_reconfirm" | "unavailable";

export function sharedMcpEntryStatus(
  entry: Pick<InstallationSharedMcpServer, "fingerprint">,
  scope: { config: (FingerprintConfig & { profile?: "knowloom" | undefined }) | null; credentialConfigured: boolean },
): SharedMcpStatus {
  const { config } = scope;
  if (config === null || config.transport === "stdio" || config.profile === "knowloom") return "unavailable";
  if (config.auth.kind !== "none" && !scope.credentialConfigured) return "unavailable";
  return sharedMcpFingerprint(config) === entry.fingerprint ? "active" : "needs_reconfirm";
}

/** True when `next` shares a server, a tool or a write upgrade that `prev` did not. Shrinking or clearing is never an expansion. */
export function isShareExpansion(
  prev: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
  next: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
): boolean {
  const before = new Map(prev.map((entry) => [entry.serverId, new Map(entry.tools.map((tool) => [tool.name, tool.access] as const))]));
  return next.some((entry) => {
    const known = before.get(entry.serverId);
    // Lowering a tool's access (high -> write -> read) is never an expansion.
    return known === undefined || entry.tools.some((tool) => {
      const had = known.get(tool.name);
      return had === undefined || ACCESS_RANK[tool.access] > ACCESS_RANK[had];
    });
  });
}

/** True when `next` adds a write or high-risk tool, or raises a read tool to write or high. */
export function isWriteExpansion(
  prev: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
  next: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
): boolean {
  const before = new Map(prev.map((entry) => [entry.serverId, new Map(entry.tools.map((tool) => [tool.name, tool.access] as const))]));
  return next.some((entry) => entry.tools.some((tool) => {
    if (tool.access === "read") return false;
    const had = before.get(entry.serverId)?.get(tool.name);
    return had === undefined || had === "read";
  }));
}

/** True when `next` adds a high-risk tool or raises a tool to high. */
export function isHighExpansion(
  prev: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
  next: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
): boolean {
  const before = new Map(prev.map((entry) => [entry.serverId, new Map(entry.tools.map((tool) => [tool.name, tool.access] as const))]));
  return next.some((entry) => entry.tools.some((tool) => tool.access === "high" && before.get(entry.serverId)?.get(tool.name) !== "high"));
}

const HIGH_REASON = { destructive: "破坏性", external_send: "对外发送" } as const;

/** `reasons` maps `<serverId>\0<tool>` to why an upstream tool is high risk (shown next to the tool name). */
export function sharedMcpPreviewText(
  servers: readonly { serverId: string; label: string; tools: readonly InstallationSharedMcpTool[] }[],
  reasons: ReadonlyMap<string, "destructive" | "external_send"> = new Map(),
): string {
  const names = servers.map((server) => `「${server.label}」`).join("、");
  const group = (access: "read" | "write" | "high") => servers.flatMap((server) => {
    const tools = server.tools.filter((tool) => tool.access === access).map((tool) => {
      const reason = access === "high" ? reasons.get(`${server.serverId}\0${tool.name}`) : undefined;
      return reason === undefined ? tool.name : `${tool.name}（${HIGH_REASON[reason]}）`;
    });
    return tools.length === 0 ? [] : [`「${server.label}」：${tools.join("、")}`];
  });
  const reads = group("read");
  const writes = group("write");
  const highs = group("high");
  const parts: string[] = [];
  if (reads.length > 0) {
    parts.push(`本群任何成员（含外部成员，无需绑定）@机器人时，可以用你在${names}的凭据调用以下只读工具：\n${reads.join("\n")}\n结果会公开在本群；这些对话将不能联网；范围由该服务凭据的可读范围决定。`);
  }
  if (writes.length > 0) {
    parts.push(`写操作工具：\n${writes.join("\n")}\n群内任何成员都可以发起这些写操作，每次需发起人在群里确认，使用你的凭据执行。`
      + (reads.length === 0 && highs.length === 0 ? "\n结果会公开在本群；这些对话将不能联网。" : ""));
  }
  if (highs.length > 0) {
    parts.push(`高风险工具：\n${highs.join("\n")}\n群内任何成员都可以发起这些高风险操作，每次需发起人在群里确认；每小时最多 ${SHARED_MCP_HIGH_HOURLY_LIMIT} 次。`
      + (reads.length === 0 && writes.length === 0 ? "\n结果会公开在本群；这些对话将不能联网。" : ""));
  }
  return parts.join("\n");
}
