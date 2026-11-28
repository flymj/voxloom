import { createHash } from "node:crypto";
import { z } from "zod";
import { KNOWLOOM_SERVER_NAME } from "../knowledge/knowloom-runtime.ts";
import { inventoryRows, type PreparedRunKnowledgeScope, type RunKnowledgeScopeAdapter, type RunKnowledgeScopeIdentity } from "../knowledge/run-knowledge-scope.ts";
import { WEB_ACCESS_SERVER_NAME } from "../web/access-config.ts";
import { MCP_SERVER_ID_PATTERN } from "../config/settings.ts";

/** Base namespace; each grant receives its own deterministic prefix within a shared repository. */
export const MCP_MOUNT_TOOL_PREFIX = "mcp";
/** The Runtime rejects an MCP request timeout above 300 seconds. */
export const MCP_MOUNT_TIMEOUT_SECONDS = 300;

/** At most this many tools per server are named in the run instruction. */
export const MCP_INSTRUCTION_TOOLS_PER_SERVER = 40;

/** A parent-issued run grant for the loopback mount proxy. Its bearer reaches only that proxy, never an upstream service. */
export const mcpRunGrantSchema = z.object({
  url: z.string().refine(value => {
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(value);
    return match !== null && Number(match[1]) <= 65535;
  }),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  /**
   * Stable mount key (24 hex, derived from the task id by the parent, see stable-scope-names.ts). When present it names the Runtime server
   * and tool prefix instead of the token, so a parked task re-prepared after a Console restart (new token, same task) keeps the names the
   * Runtime run froze. Absent: the name derives from the token, as before.
   */
  mount: z.string().regex(/^[0-9a-f]{24}$/).optional(),
  servers: z.array(z.object({
    serverId: z.string().regex(MCP_SERVER_ID_PATTERN),
    label: z.string().min(1).max(200),
    readOnly: z.boolean(),
    /** Visible tools at grant time (read tier first); absent when the server's tool list could not be fetched. */
    tools: z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/), tier: z.enum(["read", "write"]), level: z.enum(["read", "write", "high"]).optional(), reason: z.enum(["destructive", "external_send"]).optional() }).strict()).max(MCP_INSTRUCTION_TOOLS_PER_SERVER).optional(),
    /** Visible tools beyond `tools`. */
    more: z.number().int().min(0).max(100_000).optional(),
    /** R6-2: on a grant that mixes the member's own servers with the group's shared ones, whose identity this server runs under. */
    identity: z.enum(["self", "shared"]).optional(),
    /** How the group names the share source (only for `identity: "shared"`). */
    source: z.string().max(100).optional(),
  }).strict()).min(1).max(17)
    .refine(servers => servers.filter(server => server.serverId !== WEB_ACCESS_SERVER_NAME).length <= 16)
    .refine(servers => new Set(servers.map(server => server.serverId)).size === servers.length),
}).strict();

export type McpRunGrant = z.infer<typeof mcpRunGrantSchema>;

/** Deterministic, secret-free Runtime server name for a grant. */
export function mcpMountServerName(grant: Pick<McpRunGrant, "token"> & { mount?: string | undefined }): string {
  return `mcp-mount-${grant.mount ?? createHash("sha256").update(grant.token).digest("hex").slice(0, 24)}`;
}

/** Secret-free, stable tool namespace for exactly one captured grant. */
export function mcpMountToolPrefix(grant: Pick<McpRunGrant, "token"> & { mount?: string | undefined }): string {
  return `${MCP_MOUNT_TOOL_PREFIX}_${mcpMountServerName(grant).slice("mcp-mount-".length, "mcp-mount-".length + 16)}`;
}

const REASON_LABEL = { destructive: "破坏性", external_send: "对外发送" } as const;

/** A server's visible tools split by risk level; a high-risk tool carries its reason in brackets. Tools without a level follow their tier. */
function toolGroups(serverId: string, tools: NonNullable<McpRunGrant["servers"][number]["tools"]>): { read: string[]; write: string[]; high: string[] } {
  const out: { read: string[]; write: string[]; high: string[] } = { read: [], write: [], high: [] };
  for (const tool of tools) {
    const name = `${serverId}__${tool.name}`;
    const level = tool.level ?? tool.tier;
    if (level === "high") out.high.push(tool.reason === undefined ? name : `${name}（${REASON_LABEL[tool.reason]}）`);
    else if (level === "read") out.read.push(name);
    else out.write.push(name);
  }
  return out;
}

/** The instruction paragraph for a run with mounted MCP servers (host text; server labels are operator-configured). */
export function mcpMountInstruction(grant: McpRunGrant): string {
  const lines = grant.servers.flatMap(server => {
    // R6-2: on a grant that mixes the member's own servers with the group's shared ones, say which copy is which.
    const whose = server.identity === "self" ? `${server.serverId}（你本人）`
      : server.identity === "shared" ? `${server.serverId}（共享自 ${server.source ?? "群共享人"}${server.readOnly ? "，只读" : ""}）` : `${server.serverId}`;
    const head = server.identity === undefined ? `- ${server.serverId}（${server.label}）：${server.readOnly ? "只读服务" : "可写服务"}`
      : `- ${whose}：${server.label}，${server.readOnly ? "只读服务" : "可写服务"}`;
    if (server.tools === undefined) return [head, "  工具清单暂时无法获取，以本次运行实际可见的工具为准。"];
    const grouped = toolGroups(server.serverId, server.tools);
    // Truncation cuts the tail (high-risk tools come last, then write), so the remainder count closes the last non-empty group.
    const last = grouped.high.length > 0 ? "high" : grouped.write.length > 0 ? "write" : "read";
    const rest = (group: "read" | "write" | "high") => (server.more ?? 0) > 0 && group === last ? `…等 ${server.more} 个` : "";
    return [
      head,
      `  只读：${grouped.read.length === 0 ? "（无）" : grouped.read.join("、")}${rest("read")}`,
      ...(server.readOnly ? [] : [
        `  写操作（需用户确认）：${grouped.write.length === 0 ? "（无）" : grouped.write.join("、")}${rest("write")}`,
        `  高风险（需用户逐次确认，原因）：${grouped.high.length === 0 ? "（无）" : grouped.high.join("、")}${rest("high")}`,
      ]),
    ];
  });
  return [
    "MCP SERVERS",
    "本次运行挂载了下列外部 MCP 服务，工具名为 <serverId>__<工具名>：",
    `本轮完整 Runtime 工具前缀为 mcp.${mcpMountToolPrefix(grant)}，请使用当前工具清单中的完整名称。`,
    ...lines,
    ...(grant.servers.some(server => server.serverId === WEB_ACCESS_SERVER_NAME)
      ? ["基础网页访问：请使用当前工具清单中包含 voxloom-web__web_search 和 voxloom-web__web_fetch 的完整工具名，不调用没有该服务标记的同名 Runtime 内置工具。"] : []),
    "写操作工具（下单、修改、撤销等）在执行前会暂停，等用户批准（在当前应用中直接审批，或在钉钉回复「确认 <码>」）；用户可能拒绝，也可能超时未确认，此时调用会失败，不要重试或换用其它途径绕过确认。",
    "高风险工具（破坏性或对外发送）同样会暂停，且每次调用都要单独确认，没有「本次都同意」。",
    ...(grant.servers.some(server => server.identity === "shared") ? [
      "标「共享自 …」的服务是群共享人授权的，用共享人的身份访问，只限共享人已确认的工具；标「你本人」的服务用你本人的身份。同一服务既有共享的又有你本人的时，写操作只用「你本人」的那一份；",
      "共享的那一份拒绝了写操作，就如实告诉用户：需要在管理台「个人资源 → MCP」连接他自己的服务，或请群管理员向共享人申请写权限。",
    ] : []),
    "被拒绝或被隐藏的工具无法调用；不要尝试调用未列出的工具。",
    "异步长耗时操作：若任何外部工具返回进行中的回执（如 queued/pending/running/in_progress + 任务 ID，或标准 MCP Task 句柄）且需要等它完成后再汇报或继续，切勿在当前轮次里循环 sleep 等待；请调用 agent_self.watch_create 注册后台监控（优先使用 mcp_tool 绑定同服务的只读查询工具或 mcp_task 跟踪标准任务，零模型开销；仅在需要多步判断时用 agent_check），告知用户后立即结束本轮。",
    "只使用这些工具访问对应服务，不要自行调用其网络接口或用凭据直连。",
  ].join("\n");
}

/** Host text for a group-shared run (design 5.2): read tools run freely, write tools wait for the initiator's confirmation in the group. */
export function sharedMcpInstruction(grant: McpRunGrant): string {
  const groups = grant.servers.map(server => toolGroups(server.serverId, server.tools ?? []));
  const read = groups.flatMap(group => group.read);
  const write = groups.flatMap(group => group.write);
  const high = groups.flatMap(group => group.high);
  return [
    "本群共享工具（由本群机器人所有者授权，使用其账号访问）：",
    `只读：${read.length === 0 ? "（无）" : read.join("、")}`,
    `写操作（需发起人在群里确认）：${write.length === 0 ? "（无）" : write.join("、")}`,
    `高风险（需发起人在群里逐次确认，原因）：${high.length === 0 ? "（无）" : high.join("、")}`,
    "结果会公开在本群。只用于回答本条请求，回答中注明使用了本群共享能力。不得调用未列出的工具。",
    "写调用会暂停，等待发起人在群里回复「@机器人 确认 CODE」；被拒绝或超时即失败，不要重试或换用其它途径绕过。",
    "高风险调用同样需要确认，每次单独确认，每小时次数有限。",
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
      timeout: MCP_MOUNT_TIMEOUT_SECONDS, label: "MCP", tool_prefix: mcpMountToolPrefix(accepted), run_scoped: true,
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
