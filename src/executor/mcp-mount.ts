import { createHash } from "node:crypto";
import { z } from "zod";
import { KNOWLOOM_SERVER_NAME } from "../knowledge/knowloom-runtime.ts";
import { inventoryRows, type PreparedRunKnowledgeScope, type RunKnowledgeScopeAdapter, type RunKnowledgeScopeIdentity } from "../knowledge/run-knowledge-scope.ts";
import { WEB_ACCESS_SERVER_NAME } from "../web/access-config.ts";
import { MCP_SERVER_ID_PATTERN } from "../config/settings.ts";

/** Runtime server name and tool prefix of the single mounted MCP entry (tool ids become `mcp.mcp.<serverId>__<tool>`). */
export const MCP_MOUNT_TOOL_PREFIX = "mcp";
/** The Runtime rejects an MCP request timeout above 300 seconds. */
export const MCP_MOUNT_TIMEOUT_SECONDS = 300;

/** A parent-issued run grant for the loopback mount proxy. Its bearer reaches only that proxy, never an upstream service. */
export const mcpRunGrantSchema = z.object({
  url: z.string().refine(value => {
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(value);
    return match !== null && Number(match[1]) <= 65535;
  }),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  servers: z.array(z.object({
    serverId: z.string().regex(MCP_SERVER_ID_PATTERN),
    label: z.string().min(1).max(200),
    readOnly: z.boolean(),
  }).strict()).min(1).max(16)
    .refine(servers => new Set(servers.map(server => server.serverId)).size === servers.length),
}).strict();

export type McpRunGrant = z.infer<typeof mcpRunGrantSchema>;

/** Deterministic, secret-free Runtime server name for a grant. */
export function mcpMountServerName(grant: Pick<McpRunGrant, "token">): string {
  return `mcp-mount-${createHash("sha256").update(grant.token).digest("hex").slice(0, 24)}`;
}

/** The instruction paragraph for a run with mounted MCP servers (host text; server labels are operator-configured). */
export function mcpMountInstruction(grant: McpRunGrant): string {
  const lines = grant.servers.map(server => `- ${server.serverId}（${server.label}）：${server.readOnly ? "只读" : "可写，写操作需用户确认"}`);
  return [
    "MCP SERVERS",
    "本次运行挂载了下列外部 MCP 服务，工具名为 <serverId>__<工具名>：",
    ...lines,
    "标注为写操作的工具（下单、修改、撤销等）在执行前会暂停，等用户在钉钉回复「确认 <码>」；用户拒绝或超时时调用会失败，不要重试或换用其它途径绕过确认。",
    "只使用这些工具访问对应服务，不要自行调用其网络接口或用凭据直连。",
  ].join("\n");
}

/**
 * Called only after authenticated dispatch captured the grant outside model-controlled run input. Upserts one run-scoped HTTP
 * MCP entry for the proxy and adds it to the run's `mcp_scope`. `base` is the knowledge scope prepared for the same run, if any;
 * the mount joins it rather than replacing it.
 */
export async function prepareExecutorMcp(
  identity: RunKnowledgeScopeIdentity,
  grant: McpRunGrant,
  adapter: RunKnowledgeScopeAdapter,
  base: PreparedRunKnowledgeScope | null,
  webAccessEnabled: boolean,
): Promise<PreparedRunKnowledgeScope> {
  const parsed = mcpRunGrantSchema.safeParse(grant);
  if (!parsed.success) throw new Error("Executor MCP grant is invalid");
  const accepted = parsed.data;
  const name = mcpMountServerName(accepted);
  let rows;
  try {
    await adapter.upsert(name, {
      type: "http", url: accepted.url, headers: { Authorization: `Bearer ${accepted.token}` }, enabled: true,
      timeout: MCP_MOUNT_TIMEOUT_SECONDS, label: "MCP", tool_prefix: MCP_MOUNT_TOOL_PREFIX, run_scoped: true,
    });
    rows = inventoryRows(await adapter.inventory([...(base?.serverId === undefined ? [] : [base.serverId]), name]));
  } catch {
    // Control errors can contain provider configuration; never expose the scoped bearer in a trace.
    throw new Error("Executor MCP scope is unavailable");
  }
  if (!rows.some(row => row.id === name && row.run_scoped && row.available)) throw new Error("Executor MCP scope is unavailable");
  const selected = base !== null
    ? [...base.mcp_scope.server_ids, name]
    : rows.filter(row => row.available
      && (row.run_scoped ? row.id === name : row.id !== KNOWLOOM_SERVER_NAME && (webAccessEnabled || row.id !== WEB_ACCESS_SERVER_NAME)))
      .map(row => row.id);
  const unique = [...new Set(selected)].sort();
  if (unique.length > 64) throw new Error("Executor MCP scope is unavailable");
  return Object.freeze({
    scopeId: base?.scopeId ?? `executor-mcp-${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`,
    kbIds: base?.kbIds ?? Object.freeze([]),
    ...(base?.serverId === undefined ? {} : { serverId: base.serverId }),
    mcp_scope: Object.freeze({ schema_version: "flyclaw.runtime.mcp-scope.v1" as const, server_ids: Object.freeze(unique) }),
  });
}
