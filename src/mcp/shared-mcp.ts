import { createHash } from "node:crypto";

import type { InstallationSharedMcpServer } from "../domain.ts";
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
  | "shared_mcp_direct_conversation"
  | "shared_mcp_provider_unsupported";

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
  tools: string[];
}

/** Validates the submitted shape; dedupes and sorts tool names. Order of servers is kept. */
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
    const names = new Set<string>();
    for (const tool of tools as unknown[]) {
      if (typeof tool !== "string" || !TOOL_NAME.test(tool)) return invalid(`tool name is invalid for server ${serverId}`);
      names.add(tool);
    }
    if (names.size > SHARED_MCP_MAX_TOOLS) return invalid(`server ${serverId} shares more than ${SHARED_MCP_MAX_TOOLS} tools`);
    result.push({ serverId, tools: [...names].sort() });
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

/** True when `next` shares a server or a tool that `prev` did not. Shrinking or clearing is never an expansion. */
export function isShareExpansion(
  prev: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
  next: readonly Pick<InstallationSharedMcpServer, "serverId" | "tools">[],
): boolean {
  const before = new Map(prev.map((entry) => [entry.serverId, new Set(entry.tools)]));
  return next.some((entry) => {
    const known = before.get(entry.serverId);
    return known === undefined || entry.tools.some((tool) => !known.has(tool));
  });
}

export function sharedMcpPreviewText(
  servers: readonly { serverId: string; label: string; tools: readonly string[] }[],
): string {
  const lines = servers.map((server) => `「${server.label}」：${server.tools.join("、")}`);
  const names = servers.map((server) => `「${server.label}」`).join("、");
  return `本群任何成员（含外部成员，无需绑定）@机器人时，可以用你在${names}的凭据调用以下只读工具：\n${lines.join("\n")}\n结果会公开在本群；这些对话将不能联网；范围由该服务凭据的可读范围决定。`;
}
