import { createHash } from "node:crypto";

import type { InstallationSharedMcpServer, InstallationSharedMcpTool } from "../domain.ts";
import type { McpServerConfig } from "../config/settings.ts";

export const SHARED_MCP_MAX_SERVERS = 8;
export const SHARED_MCP_MAX_TOOLS = 64;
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

/** Identity of what the operator confirmed: a different URL or auth kind invalidates the share. Credential rotation does not. */
export function sharedMcpFingerprint(config: Pick<McpServerConfig, "serverId" | "url" | "auth">): string {
  return createHash("sha256").update(`${config.serverId}\0${config.url}\0${config.auth.kind}`).digest("hex").slice(0, 16);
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
    const access = new Map<string, "read" | "write">();
    for (const tool of tools as unknown[]) {
      let name: unknown = tool;
      let level: unknown = "read";
      if (typeof tool === "object" && tool !== null && !Array.isArray(tool)) {
        ({ name, access: level } = tool as { name?: unknown; access?: unknown });
      }
      if (typeof name !== "string" || !TOOL_NAME.test(name)) return invalid(`tool name is invalid for server ${serverId}`);
      if (level !== "read" && level !== "write") return invalid(`tool access is invalid for server ${serverId}`);
      const known = access.get(name);
      if (known !== undefined && known !== level) return invalid(`tool ${name} on server ${serverId} is listed as both read and write`);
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
  scope: { config: Pick<McpServerConfig, "serverId" | "url" | "auth" | "profile"> | null; credentialConfigured: boolean },
): SharedMcpStatus {
  const { config } = scope;
  if (config === null || config.profile === "knowloom") return "unavailable";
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
    return known === undefined || entry.tools.some((tool) => known.get(tool.name) !== tool.access && !(tool.access === "read" && known.get(tool.name) === "write"));
  });
}

/** True when `next` adds a write tool or turns a read tool into a write tool. */
export function isWriteExpansion(
  prev: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
  next: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
): boolean {
  const before = new Map(prev.map((entry) => [entry.serverId, new Map(entry.tools.map((tool) => [tool.name, tool.access] as const))]));
  return next.some((entry) => entry.tools.some((tool) => tool.access === "write" && before.get(entry.serverId)?.get(tool.name) !== "write"));
}

export function sharedMcpPreviewText(
  servers: readonly { serverId: string; label: string; tools: readonly InstallationSharedMcpTool[] }[],
): string {
  const names = servers.map((server) => `「${server.label}」`).join("、");
  const group = (access: "read" | "write") => servers.flatMap((server) => {
    const tools = server.tools.filter((tool) => tool.access === access).map((tool) => tool.name);
    return tools.length === 0 ? [] : [`「${server.label}」：${tools.join("、")}`];
  });
  const reads = group("read");
  const writes = group("write");
  const parts: string[] = [];
  if (reads.length > 0) {
    parts.push(`本群任何成员（含外部成员，无需绑定）@机器人时，可以用你在${names}的凭据调用以下只读工具：\n${reads.join("\n")}\n结果会公开在本群；这些对话将不能联网；范围由该服务凭据的可读范围决定。`);
  }
  if (writes.length > 0) {
    parts.push(`写操作工具：\n${writes.join("\n")}\n群内任何成员都可以发起这些写操作，每次需发起人在群里确认，使用你的凭据执行。`
      + (reads.length === 0 ? "\n结果会公开在本群；这些对话将不能联网。" : ""));
  }
  return parts.join("\n");
}
