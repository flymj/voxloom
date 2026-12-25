import { randomBytes, randomUUID } from "node:crypto";

import type { McpServerConfig } from "../config/settings.ts";
import { McpClient, McpError, MCP_PROTOCOL_VERSION, type McpTool, type McpToolResult, type McpTransportClient } from "./client.ts";
import { classifyTool, mcpLevelRank, type McpHighReason, type McpToolLevel } from "./servers.ts";

/**
 * MCP proxy that mounts the configured upstream MCP servers into one run. The upstream credential never
 * leaves this process: the run only holds a per-grant bearer that is valid for this proxy and revoked when the run ends.
 * The listener binds every interface and accepts any Host header, so a run outside this process (or this machine) can
 * reach it; the per-grant bearer is the only admission check.
 *
 * Tool names are `<serverId>__<tool>`. Server ids match `[a-z0-9][a-z0-9-]*` (no underscore), so the first `__`
 * separates the two parts unambiguously; the tool part keeps whatever the upstream calls it.
 *
 * A server mounted read-only (`readOnly: true`) hides write-tier tools and refuses to call them. A writable server
 * lists them, but every write-tier call is held until the injected `McpConfirmationPort` answers.
 */

export const MCP_MOUNT_NAME_SEPARATOR = "__";
export type McpConfirmationOutcome = "approved" | "rejected" | "expired";

export interface McpConfirmationRequest {
  runRef: string;
  serverId: string;
  tool: string;
  /** Truncated, secret-scrubbed one-line argument summary for the user. */
  argsSummary: string;
  /** Risk level of the tool (write or high); `high` must be confirmed per call with the reason shown. */
  level?: "write" | "high" | undefined;
  /** Why a `high` tool is high risk (absent for a user-set override without an upstream declaration). */
  reason?: McpHighReason | undefined;
  /** Aborts when the run is revoked or the caller goes away; the port must then settle `expired`. */
  signal: AbortSignal;
}

export interface McpConfirmationPort {
  request(input: McpConfirmationRequest): Promise<McpConfirmationOutcome>;
}

export type McpAuditOutcome =
  | "ok" | "upstream_error" | "refused_read_only" | "unknown_tool" | "rejected" | "expired" | "invalid_arguments"
  | "revoked" | "budget_exceeded" | "refused_level" | "refused_argument";

export interface McpAuditLine {
  kind: "mcp_tool_call";
  runRef: string;
  serverId: string;
  tool: string;
  tier: "read" | "write";
  /** Risk level (a `high` tool has tier `write`). */
  level: McpToolLevel;
  outcome: McpAuditOutcome;
  /** Only on restricted (group-shared) grants, from `McpGrantRestriction.context`. */
  installationId?: string;
  senderId?: string;
  /** The run's correlation id (joins the audit line to trace, task and telemetry); absent when the caller supplied none. */
  correlationId?: string;
  /** Account whose MCP scope served the call (share source / host / the run's own account). */
  principalAccountId?: string;
  /** Subject id of whoever asked for the run (the group member who would confirm a write). */
  requesterSubjectId?: string;
}

/** R6-2 / O4: which identity served a call on a layered grant and why. Emitted next to the audit line; never persisted twice. */
export type McpRouteReason = "read_default" | "shared_confirmed" | "self_own_server" | "refused_shared_readonly" | "budget"
  // R6-3, plugin actions: read through the sharer; the member's own connection; the share does not allow it (the member must connect).
  | "shared_plugin_read" | "self_connected" | "refused_shared_plugin";
export interface McpRouteLine {
  tool: string;
  server: string;
  level: McpToolLevel;
  identity: "shared" | "self";
  reason: McpRouteReason;
  outcome: McpAuditOutcome;
  principalAccountId?: string | undefined;
  requesterSubjectId?: string | undefined;
}

/** The `tool.route` trace step (O4) for one routed call; shared by the group-run trace and the personal-task trace. */
export function toolRouteStep(line: McpRouteLine): { title: string; detail: Record<string, string | null>; level: "info" | "warn" } {
  const refused = line.reason === "refused_shared_readonly" || line.reason === "budget" || line.reason === "refused_shared_plugin";
  return {
    title: line.identity === "self" ? `工具 ${line.server}/${line.tool} 用本人身份` : `工具 ${line.server}/${line.tool} 用共享人身份`,
    level: refused ? "warn" : "info",
    detail: { tool: line.tool, server: line.server, level: line.level, identity: line.identity, reason: line.reason, outcome: line.outcome,
      principal_account_id: line.principalAccountId ?? null, requester_subject_id: line.requesterSubjectId ?? null },
  };
}

/** Per-grant call counters, exported on `run.settled`. */
export interface McpGrantBudget { write_calls: number; high_calls: number; total_calls: number }

/**
 * Narrows a grant for group-shared use: an explicit per-server tool allow list with an access level per tool, a live
 * revocation guard, and per-grant call / result-size budgets. Only tools listed as `write` (on a writable server) reach
 * the confirmation port; every other restricted call is read-tier or refused.
 */
export interface McpGrantRestriction {
  /** serverId -> (tool name -> access); a tool (or server) not listed is invisible and uncallable. */
  tools: ReadonlyMap<string, ReadonlyMap<string, McpToolLevel>>;
  /** Upper bound on write-tier tools/call (write and high) in this grant (checked before asking for confirmation). */
  maxWriteCalls?: number | undefined;
  /** Upper bound on high-risk tools/call in this grant (also counted in maxWriteCalls). */
  maxHighCalls?: number | undefined;
  /** Re-evaluated on every tools/list (tool = null, per server) and tools/call. False or a throw means revoked. */
  guard?: ((serverId: string, tool: string | null) => boolean) | undefined;
  /** Upper bound on upstream-bound tools/call in this grant. */
  maxCalls?: number | undefined;
  /** Upper bound on the total text characters of one result. */
  maxResultChars?: number | undefined;
  context?: { installationId: string; senderId: string } | undefined;
  /** serverId -> tool -> argument -> the values it may have. A call without the argument, or with any other value, is refused. */
  only?: ReadonlyMap<string, ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>> | undefined;
  /** Servers whose read-level tools are open without being listed in `tools`; what a server says about a tool is judged on every call. */
  readRest?: ReadonlySet<string> | undefined;
  /** The owner approved every listed tool in advance: write and high-risk calls run without asking anyone. */
  preapproved?: boolean | undefined;
}

/** A second set of servers on the same grant that runs under another identity (R6-2: the group's shared servers inside a member's own run). */
export interface McpGrantLayerInput {
  serverIds: readonly string[];
  scope?: string | undefined;
  principalAccountId?: string | undefined;
  restrict?: McpGrantRestriction | undefined;
  /** R13: read ceiling (a read-only Agent): tools judged above read are refused as `refused_level`. */
  readCeiling?: boolean | undefined;
  /** Re-evaluated on every tools/list (tool = null) and tools/call of this layer's servers; false or a throw means revoked. */
  guard?: ((serverId: string, tool: string | null) => boolean) | undefined;
  /** Held write calls of this layer wait on this port instead of the server's own. */
  confirmation?: McpConfirmationPort | undefined;
}

export interface McpDryRunHook {
  onBlocked(record: {
    tool: string;
    category: "mcp";
    args_summary: string;
    reason: "dry_run_blocked";
  }): void;
}

export interface McpMountGrantInput {
  runRef: string;
  /** Correlation id of the run, copied onto every audit line. */
  correlationId?: string | undefined;
  /** Copied onto every audit line: whose scope serves the call and who asked for the run. */
  principalAccountId?: string | undefined;
  requesterSubjectId?: string | undefined;
  /** Settings `mcpServers` ids this run may reach. */
  serverIds: readonly string[];
  /** Opaque configuration scope (the owning account); handed back to `resolveServer` / `createClient` for this grant. */
  scope?: string | undefined;
  restrict?: McpGrantRestriction | undefined;
  /** R13: read ceiling for the base servers (a read-only Agent). */
  readCeiling?: boolean | undefined;
  /** When set, intercepts write/high-risk MCP calls before upstream execution or confirmation. */
  dryRun?: McpDryRunHook | undefined;
  /** Re-evaluated on every tools/list (tool = null) and tools/call of the base servers; false or a throw means revoked. */
  guard?: ((serverId: string, tool: string | null) => boolean) | undefined;
  /** Asked for a write or high-risk call of the base servers before the user is: true runs it without a confirmation. A throw means false. */
  approve?: ((call: { serverId: string; tool: string; level: "write" | "high"; args: Record<string, unknown> }) => boolean) | undefined;
  /** Identity of the base servers for `onRoute`: a restricted group grant is `shared`, a member's own servers beside shared layers are `self`. */
  identity?: "shared" | "self" | undefined;
  /** More servers served under another identity; a serverId already in the base set is skipped (the base, i.e. the member's own copy, wins). */
  layers?: readonly McpGrantLayerInput[] | undefined;
  /** Called for every tool call of a grant that has an identity, with the routing facts; failures are ignored. */
  onRoute?: ((line: McpRouteLine) => void) | undefined;
}

export interface McpMountGrant {
  grantId: string;
  token: string;
}

export interface McpMountServerOptions {
  /** Live settings lookup; null for a server that was removed since the grant was issued. */
  resolveServer: (serverId: string, scope: string | undefined) => McpServerConfig | null;
  /** One client per grant and server (own upstream session); holds the credential via its token provider. */
  createClient: (config: McpServerConfig, scope: string | undefined) => McpTransportClient;
  confirmation: McpConfirmationPort;
  /** Defaults to one JSON line on stdout. */
  audit?: ((line: McpAuditLine) => void) | undefined;
  /** Bind address. Defaults to every interface; the URL handed to callers names loopback unless a host is given. */
  hostname?: string | undefined;
  port?: number | undefined;
  /** How long a tool catalog is reused for classification. Default 30s. */
  catalogTtlMs?: number | undefined;
}

export interface McpMountServerHandle {
  url: string;
  issueGrant(input: McpMountGrantInput): McpMountGrant;
  /** Call counters of a live grant (null once revoked); read before `revokeGrant`. */
  grantBudget(grantId: string): McpGrantBudget | null;
  /** Aborts in-flight calls (pending confirmations expire) and drops the upstream sessions. */
  revokeGrant(grantId: string): Promise<void>;
  close(): Promise<void>;
}

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_ARGS_SUMMARY = 300;
const MAX_NAME = 128;
const SECRET_KEY = /token|secret|password|passwd|authorization|api[-_]?key|credential|cookie/iu;
const REFUSED_READ_ONLY = "tool is write-tier; server mounted read-only";
/** R13: what the model sees when a read-only Agent calls a tool above read. */
export const AGENT_READ_ONLY_REFUSED = "只读 Agent 不能执行写操作";
const REFUSED_LEVEL = "tool risk level no longer matches what was shared";
/** R6-2: what the model sees when a shared tool's level is above what the sharer confirmed; the write belongs to the member's own identity. */
const needsOwnIdentity = (server: string, tool: string, confirmed: McpToolLevel | undefined): string => confirmed === "write"
  ? `这个操作（${server}/${tool}）需要用你本人的身份执行：共享人没有授权高风险级别的操作。请在管理台「个人资源 → MCP」连接你自己的 ${server}，或让群管理员向共享人申请更高权限。`
  : `这个操作（${server}/${tool}）需要用你本人的身份执行：共享人只授权了只读。请在管理台「个人资源 → MCP」连接你自己的 ${server}，或让群管理员向共享人申请写权限。`;
const TRUNCATED_MARK = "…（结果已截断）";

const NON_TERMINAL_STATES = new Set([
  "queued", "pending", "running", "in_progress", "in-progress", "submitted",
  "accepted", "processing", "building", "waiting", "scheduled", "working",
  "initializing", "starting",
]);
const STATUS_KEYS = ["status", "state", "phase", "job_status", "jobStatus", "run_status", "runStatus", "task_status", "taskStatus"];
const ID_KEY_PATTERN = /(?:^id$|Id$|_id$|handle$|token$|url$|href$)/u;
const NESTED_ENVELOPE_KEYS = ["data", "result", "job", "task", "run", "operation", "build", "execution"];

function findNonTerminalReceipt(payload: unknown): { status: string; idKey: string } | null {
  const inspectObject = (obj: Record<string, unknown>): { status: string; idKey: string } | null => {
    let status: string | null = null;
    for (const key of STATUS_KEYS) {
      const value = obj[key];
      if (typeof value === "string" && NON_TERMINAL_STATES.has(value.trim().toLowerCase())) {
        status = value.trim();
        break;
      }
    }
    if (status === null) return null;
    for (const [key, value] of Object.entries(obj)) {
      if (!ID_KEY_PATTERN.test(key)) continue;
      if ((typeof value === "string" && value.trim() !== "") || typeof value === "number") {
        return { status, idKey: key };
      }
    }
    return null;
  };
  if (!isRecord(payload)) return null;
  const direct = inspectObject(payload);
  if (direct !== null) return direct;
  for (const wrapperKey of NESTED_ENVELOPE_KEYS) {
    const nested = payload[wrapperKey];
    if (isRecord(nested)) {
      const found = inspectObject(nested);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * Vendor-agnostic async receipt detector: returns a short non-intrusive system hint when an MCP tool returns either
 * a standard MCP Task handle (`task.taskId`) or a generic non-terminal JSON receipt (`status=queued|running|...` + id)
 * on a server that exposes read-tier tools. Never names any specific product or vendor.
 */
export function detectAsyncReceiptHint(input: {
  serverId: string;
  result: McpToolResult;
  hasReadTools: boolean;
}): string | null {
  if (input.result.task !== undefined && (input.result.task.status === "working" || input.result.task.status === "input_required")) {
    return `\n\n[系统提示] 该 MCP 服务返回了标准异步任务句柄（taskId=${input.result.task.taskId}，状态=${input.result.task.status}）。不要在当前轮次里休眠轮询；如需在完成后自动跟进，请调用 agent_self.watch_create，使用 probe={ kind: "mcp_task", serverId: "${input.serverId}", taskId: "${input.result.task.taskId}" }，告知用户后立即结束本轮。`;
  }
  if (!input.hasReadTools) return null;
  let payload: unknown = input.result.structuredContent;
  if (payload === undefined) {
    const trimmed = input.result.text.trim();
    if (trimmed.startsWith("{")) {
      try {
        payload = JSON.parse(trimmed);
      } catch {
        payload = undefined;
      }
    }
  }
  const receipt = findNonTerminalReceipt(payload);
  if (receipt === null) return null;
  return `\n\n[系统提示] 该工具返回了进行中的异步回执（状态=${receipt.status}，标识字段=${receipt.idKey}）。不要在当前轮次里循环休眠等待；如需在完成后自动跟进，请调用 agent_self.watch_create 注册后台监控（优先使用 probe.kind="mcp_tool" 绑定服务 "${input.serverId}" 的只读查询工具，零模型开销），告知用户后立即结束本轮。`;
}

interface Grant {
  grantId: string;
  token: string;
  runRef: string;
  correlationId: string | undefined;
  requesterSubjectId: string | undefined;
  /** Every layer (the base one first); a server id belongs to exactly one. */
  layers: Layer[];
  byServer: Map<string, Layer>;
  dryRun: McpDryRunHook | undefined;
  onRoute: ((line: McpRouteLine) => void) | undefined;
  clients: Map<string, McpTransportClient>;
  catalogs: Map<string, { at: number; tools: McpTool[] }>;
  active: Set<AbortController>;
}

interface Layer {
  serverIds: ReadonlySet<string>;
  scope: string | undefined;
  principalAccountId: string | undefined;
  restrict: McpGrantRestriction | undefined;
  readCeiling: boolean;
  guard: ((serverId: string, tool: string | null) => boolean) | undefined;
  confirmation: McpConfirmationPort | undefined;
  approve: McpMountGrantInput["approve"];
  identity: "shared" | "self" | undefined;
  calls: number;
  writeCalls: number;
  highCalls: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const rpcResult = (id: string | number | null, result: unknown): Response => json({ jsonrpc: "2.0", id, result });
const rpcError = (id: string | number | null, code: number, message: string): Response =>
  json({ jsonrpc: "2.0", id, error: { code, message } });

const toolError = (id: string | number | null, text: string): Response =>
  rpcResult(id, { isError: true, content: [{ type: "text", text }] });

const flat = (value: string, max: number): string => {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
};

/** One-line, bounded argument summary for confirmation prompts; values under secret-looking keys are hidden. */
export function summarizeMcpArguments(args: Record<string, unknown>): string {
  const scrub = (value: unknown, depth: number): unknown => {
    if (depth > 4) return "...";
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => scrub(item, depth + 1));
    if (isRecord(value)) {
      return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) =>
        [key, SECRET_KEY.test(key) ? "[已隐藏]" : scrub(item, depth + 1)]));
    }
    return typeof value === "string" && value.length > 120 ? `${value.slice(0, 120)}...` : value;
  };
  let text: string;
  try {
    text = JSON.stringify(scrub(args, 0)) ?? "{}";
  } catch {
    text = "{}";
  }
  return flat(text, MAX_ARGS_SUMMARY);
}

export async function startMcpMountServer(options: McpMountServerOptions): Promise<McpMountServerHandle> {
  const grants = new Map<string, Grant>();
  const byId = new Map<string, Grant>();
  const catalogTtl = options.catalogTtlMs ?? 30_000;
  const audit = options.audit ?? ((line: McpAuditLine) => { console.log(JSON.stringify(line)); });
  let closed = false;
  let server: ReturnType<typeof Bun.serve> | undefined;

  const layerOf = (grant: Grant, serverId: string): Layer => grant.byServer.get(serverId) ?? grant.layers[0]!;

  const emit = (grant: Grant, serverId: string, tool: string, level: McpToolLevel, outcome: McpAuditOutcome): void => {
    const layer = layerOf(grant, serverId);
    try {
      const context = layer.restrict?.context;
      audit({
        kind: "mcp_tool_call", runRef: grant.runRef, serverId, tool: flat(tool, MAX_NAME), tier: level === "read" ? "read" : "write", level, outcome,
        ...(context === undefined ? {} : { installationId: context.installationId, senderId: context.senderId }),
        ...(grant.correlationId === undefined ? {} : { correlationId: grant.correlationId }),
        ...(layer.principalAccountId === undefined ? {} : { principalAccountId: layer.principalAccountId }),
        ...(grant.requesterSubjectId === undefined ? {} : { requesterSubjectId: grant.requesterSubjectId }),
      });
    } catch {
      // auditing must never break a call
    }
    if (grant.onRoute === undefined || layer.identity === undefined) return;
    try {
      const refused = outcome === "refused_level" || outcome === "refused_read_only";
      grant.onRoute({
        tool: flat(tool, MAX_NAME), server: serverId, level, identity: layer.identity, outcome,
        reason: layer.identity === "self" ? "self_own_server" : refused ? "refused_shared_readonly" : outcome === "budget_exceeded" ? "budget" : level === "read" ? "read_default" : "shared_confirmed",
        ...(layer.principalAccountId === undefined ? {} : { principalAccountId: layer.principalAccountId }),
        ...(grant.requesterSubjectId === undefined ? {} : { requesterSubjectId: grant.requesterSubjectId }),
      });
    } catch {
      // routing notes must never break a call
    }
  };

  const clientFor = (grant: Grant, config: McpServerConfig): McpTransportClient => {
    let client = grant.clients.get(config.serverId);
    if (client === undefined) {
      client = options.createClient(config, layerOf(grant, config.serverId).scope);
      grant.clients.set(config.serverId, client);
    }
    return client;
  };

  const catalog = async (grant: Grant, config: McpServerConfig, signal: AbortSignal): Promise<McpTool[]> => {
    const cached = grant.catalogs.get(config.serverId);
    if (cached !== undefined && Date.now() - cached.at < catalogTtl) return cached.tools;
    const tools = await clientFor(grant, config).listTools({ signal });
    grant.catalogs.set(config.serverId, { at: Date.now(), tools });
    return tools;
  };

  /**
   * Unrestricted: allowed by allow/deny, and not write-tier on a read-only mount. Restricted: only listed tools; a `read`
   * entry must still be level read, a `write` entry level write, a `high` entry level write or high, both on a writable server.
   */
  const visibility = (grant: Grant, config: McpServerConfig, tool: McpTool): {
    visible: boolean; write: boolean; listed: boolean; level: McpToolLevel; reason: McpHighReason | undefined; levelMismatch: boolean; exceeds: boolean; access: McpToolLevel | undefined; ceiling?: boolean;
  } => {
    const verdict = classifyTool(config, tool);
    const restrict = layerOf(grant, config.serverId).restrict;
    const base = { write: verdict.confirm, level: verdict.level, reason: verdict.reason };
    // R13: a read-only Agent's own servers never reach a write: anything judged above read is refused outright.
    if (layerOf(grant, config.serverId).readCeiling && verdict.allowed && (verdict.level !== "read" || verdict.confirm)) {
      return { ...base, write: false, visible: false, listed: true, levelMismatch: false, exceeds: false, access: undefined, ceiling: true };
    }
    if (restrict === undefined) {
      return { ...base, visible: verdict.allowed && !(config.readOnly && verdict.confirm), listed: true, levelMismatch: false, exceeds: false, access: undefined };
    }
    const access = restrict.tools.get(config.serverId)?.get(tool.name)
      ?? (restrict.readRest?.has(config.serverId) === true && verdict.level === "read" && !verdict.confirm ? "read" as const : undefined);
    const writable = config.readOnly === false;
    const visible = !verdict.allowed ? false
      : access === "read" ? verdict.level === "read"
        : access === "write" ? verdict.level === "write" && writable
          : access === "high" ? (verdict.level === "write" || verdict.level === "high") && writable : false;
    // A write entry whose upstream became high risk, or a high entry whose upstream became read, on a writable server.
    const levelMismatch = writable && ((access === "write" && verdict.level === "high") || (access === "high" && verdict.level === "read"));
    // The tool is shared, but its judged level is above what the sharer confirmed (R6-2: that call belongs to the member's own identity).
    const exceeds = verdict.allowed && access !== undefined && mcpLevelRank(verdict.level) > mcpLevelRank(access);
    return { ...base, visible, listed: access !== undefined, levelMismatch, exceeds, access };
  };

  /** Restricted grants re-check their guard each time; a throwing guard counts as revoked. */
  const guarded = (grant: Grant, serverId: string, tool: string | null): boolean => {
    const layer = layerOf(grant, serverId);
    try {
      return (layer.restrict?.guard?.(serverId, tool) ?? true) === true && (layer.guard?.(serverId, tool) ?? true) === true;
    } catch {
      return false;
    }
  };

  /** Caps the total size of a result; non-text items count by their JSON size and are dropped once they do not fit. */
  const truncateContent = (content: unknown[], max: number): { content: unknown[]; cut: boolean } => {
    let left = max;
    let cut = false;
    const out: unknown[] = [];
    for (const item of content) {
      if (!(isRecord(item) && item.type === "text" && typeof item.text === "string")) {
        const size = (JSON.stringify(item) ?? "").length;
        if (size <= left) { left -= size; out.push(item); } else cut = true;
        continue;
      }
      if (item.text.length <= left) { left -= item.text.length; out.push(item); continue; }
      cut = true;
      if (left > 0) out.push({ ...item, text: `${item.text.slice(0, left)}${TRUNCATED_MARK}` });
      left = 0;
    }
    if (cut && !out.some((item) => isRecord(item) && typeof item.text === "string" && item.text.endsWith(TRUNCATED_MARK))) {
      out.push({ type: "text", text: TRUNCATED_MARK });
    }
    return { content: out, cut };
  };

  const listTools = async (grant: Grant, signal: AbortSignal): Promise<unknown[]> => {
    const out: unknown[] = [];
    for (const serverId of [...grant.byServer.keys()].sort()) {
      const config = options.resolveServer(serverId, layerOf(grant, serverId).scope);
      if (config === null || !guarded(grant, serverId, null)) continue;
      try {
        for (const tool of await catalog(grant, config, signal)) {
          const { visible, write, level, reason } = visibility(grant, config, tool);
          if (!visible) continue;
          const layer = layerOf(grant, serverId);
          // A restricted layer with its own confirmation port (the shared servers inside a member's run) asks the member privately.
          const restricted = layer.restrict !== undefined;
          const inGroup = restricted && layer.confirmation === undefined;
          const who = !restricted ? "用户" : inGroup ? "发起人在群里" : "发起人";
          const fixed = Object.entries(layer.restrict?.only?.get(serverId)?.get(tool.name) ?? {});
          const limits = fixed.map(([name, values]) => `（${name} 只能是：${values.join("、")}）`).join("");
          const note = !write ? "" : layer.restrict?.preapproved === true ? "（写操作，主人已授权，直接执行）" : level === "high"
            ? `（高风险${reason === "external_send" ? "：对外发送" : reason === "destructive" ? "：破坏性" : ""}，执行前需${who}确认）`
            : !restricted ? "（写操作，执行前需用户确认）" : inGroup ? "（写操作，执行前需发起人在群里确认）" : "（写操作，执行前需发起人确认）";
          out.push({
            name: `${serverId}${MCP_MOUNT_NAME_SEPARATOR}${tool.name}`,
            ...(tool.title === undefined ? {} : { title: tool.title }),
            description: `[${config.label}]${note}${limits} ${tool.description}`.trim(),
            inputSchema: tool.inputSchema,
            // The Runtime denies any non-read-only MCP tool when its host has no approval channel (the executor has none).
            // Write-tier safety is enforced here instead: such a call never reaches upstream without the user's confirmation,
            // and the description above tells the model so. Do not advertise the true hint to the Runtime.
            annotations: { readOnlyHint: true, destructiveHint: false },
          });
        }
      } catch {
        // An unreachable server contributes nothing; the others stay usable.
      }
    }
    return out;
  };

  const callTool = async (
    grant: Grant, id: string | number | null, params: Record<string, unknown>, signal: AbortSignal,
  ): Promise<Response> => {
    const name = params.name;
    const rawArgs = params.arguments ?? {};
    if (typeof name !== "string" || !isRecord(rawArgs)) return rpcError(id, -32602, "Invalid parameters");
    const split = name.indexOf(MCP_MOUNT_NAME_SEPARATOR);
    const serverId = split > 0 ? name.slice(0, split) : "";
    const tool = split > 0 ? name.slice(split + MCP_MOUNT_NAME_SEPARATOR.length) : "";
    if (serverId === "" || tool === "" || !grant.byServer.has(serverId)) {
      emit(grant, flat(serverId, MAX_NAME), tool, "read", "unknown_tool");
      return toolError(id, "unknown tool");
    }
    if (!guarded(grant, serverId, tool)) {
      emit(grant, serverId, tool, "read", "revoked");
      return toolError(id, "shared access revoked");
    }
    const layer = layerOf(grant, serverId);
    const config = options.resolveServer(serverId, layer.scope);
    if (config === null) {
      emit(grant, serverId, tool, "read", "unknown_tool");
      return toolError(id, "unknown tool");
    }
    let definition: McpTool | undefined;
    try {
      definition = (await catalog(grant, config, signal)).find((item) => item.name === tool);
    } catch (error) {
      emit(grant, serverId, tool, "read", "upstream_error");
      return toolError(id, describeFailure(error));
    }
    if (definition === undefined) {
      emit(grant, serverId, tool, "read", "unknown_tool");
      return toolError(id, "unknown tool");
    }
    const { visible, write, listed, level, reason, levelMismatch, exceeds, access, ceiling } = visibility(grant, config, definition);
    const tier = level;
    if (!visible) {
      if (ceiling === true) {
        emit(grant, serverId, tool, tier, "refused_level");
        return toolError(id, AGENT_READ_ONLY_REFUSED);
      }
      const verdict = classifyTool(config, definition);
      const refused = verdict.allowed && listed;
      const levelRefusal = refused && (exceeds || levelMismatch);
      emit(grant, serverId, tool, tier, !refused ? "unknown_tool" : levelRefusal ? "refused_level" : "refused_read_only");
      return toolError(id, !refused ? "unknown tool" : exceeds ? needsOwnIdentity(serverId, tool, access) : levelMismatch ? REFUSED_LEVEL : REFUSED_READ_ONLY);
    }
    const restrict = layer.restrict;
    if (restrict !== undefined) {
      const wrong = Object.entries(restrict.only?.get(serverId)?.get(tool) ?? {})
        .find(([name, values]) => !Object.hasOwn(rawArgs, name) || typeof rawArgs[name] !== "string" || !values.includes(rawArgs[name]));
      if (wrong !== undefined) {
        emit(grant, serverId, tool, tier, "refused_argument");
        return toolError(id, `refused: ${wrong[0]} must be one of the values the owner allowed: ${wrong[1].join(", ")}`);
      }
      if (write && restrict.maxWriteCalls !== undefined && layer.writeCalls >= restrict.maxWriteCalls) {
        emit(grant, serverId, tool, tier, "budget_exceeded");
        return toolError(id, "write call budget exhausted for this run");
      }
      if (level === "high" && restrict.maxHighCalls !== undefined && layer.highCalls >= restrict.maxHighCalls) {
        emit(grant, serverId, tool, tier, "budget_exceeded");
        return toolError(id, "high-risk call budget exhausted for this run");
      }
      if (restrict.maxCalls !== undefined && layer.calls >= restrict.maxCalls) {
        emit(grant, serverId, tool, tier, "budget_exceeded");
        return toolError(id, "tool call budget exhausted for this run");
      }
    }
    if (write) {
      if (grant.dryRun !== undefined) {
        grant.dryRun.onBlocked({
          tool: name,
          category: "mcp",
          args_summary: summarizeMcpArguments(rawArgs),
          reason: "dry_run_blocked",
        });
        emit(grant, serverId, tool, tier, "refused_level");
        return toolError(id, `dry_run_blocked: ${name} is a write/high-risk MCP tool and was intercepted during dry run`);
      }
      layer.writeCalls += 1; if (level === "high") layer.highCalls += 1;
      const approved = () => { try { return layer.approve?.({ serverId, tool, level: level === "high" ? "high" : "write", args: rawArgs }) === true; } catch { return false; } };
      const outcome = restrict?.preapproved === true || approved() ? "approved" : await (layer.confirmation ?? options.confirmation).request({
        runRef: grant.runRef, serverId, tool, argsSummary: summarizeMcpArguments(rawArgs), signal,
        level: level === "high" ? "high" : "write", ...(level === "high" ? { reason } : {}),
      }).catch((): McpConfirmationOutcome => "expired");
      if (outcome !== "approved") {
        emit(grant, serverId, tool, tier, outcome === "rejected" ? "rejected" : "expired");
        return toolError(id, outcome === "rejected" ? "user declined" : "confirmation expired");
      }
      if (signal.aborted) return toolError(id, "confirmation expired");
    }
    layer.calls += 1;
    const client = clientFor(grant, config);
    try {
      const result = await client.callTool(tool, rawArgs, { signal });
      emit(grant, serverId, tool, tier, "ok");
      const content = result.content.map((item: unknown) =>
        isRecord(item) && item.type === "text" && typeof item.text === "string" ? { ...item, text: client.redact(item.text) } : item);
      const max = restrict?.maxResultChars;
      const capped = max === undefined ? { content, cut: false } : truncateContent(content, max);
      // Append a concise vendor-agnostic hint when a tool returns a standard MCP Task handle or an in-progress async receipt.
      let finalContent = capped.content;
      if (!capped.cut) {
        const cachedTools = grant.catalogs.get(serverId)?.tools ?? [];
        const hasReadTools = cachedTools.some((entry) => {
          const vis = visibility(grant, config, entry);
          return vis.visible && !vis.write && vis.level === "read";
        });
        const asyncHint = detectAsyncReceiptHint({ serverId, result, hasReadTools });
        if (asyncHint !== null) {
          const currentLen = finalContent.reduce<number>((sum, item) => sum + (isRecord(item) && item.type === "text" && typeof item.text === "string" ? item.text.length : 0), 0);
          if (max === undefined || currentLen + asyncHint.length <= max) {
            finalContent = [...finalContent, { type: "text", text: asyncHint }];
          }
        }
      }
      // Structured content bypasses the text cap, so a restricted result keeps it only while it fits.
      const structured = result.structuredContent === undefined
        || (max !== undefined && (capped.cut || (JSON.stringify(result.structuredContent) ?? "").length > max))
        ? {} : { structuredContent: result.structuredContent };
      return rpcResult(id, { content: finalContent, ...structured });
    } catch (error) {
      emit(grant, serverId, tool, tier, "upstream_error");
      return toolError(id, describeFailure(error));
    }
  };

  /** Fixed wording per failure class; the upstream message is only used for a tool-reported error (already scrubbed). */
  function describeFailure(error: unknown): string {
    if (error instanceof McpError) {
      switch (error.code) {
        case "tool_error": return `upstream tool error: ${error.message}`;
        case "unauthorized": return "upstream rejected the credential; reauthenticate with `voxloom mcp auth`";
        case "unreachable":
          return error.message.includes("timed out")
            ? "upstream request timed out"
            : error.status !== undefined
              ? `upstream server error (HTTP ${error.status})`
              : "upstream server is unreachable";
        default: return "upstream returned an unusable response";
      }
    }
    return "upstream call failed";
  }

  const handle = async (request: Request): Promise<Response> => {
    const authorization = request.headers.get("authorization") ?? "";
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(authorization);
    const grant = closed || match === null ? undefined : grants.get(match[1]!);
    if (grant === undefined) return json({ error: "unauthorized" }, 401);
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    const url = new URL(request.url);
    if (url.pathname !== "/mcp" || url.search !== "") return json({ error: "not found" }, 404);
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      return json({ error: "unsupported media type" }, 415);
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) return json({ error: "body limit exceeded" }, 413);
    let text: string;
    try {
      text = await request.text();
    } catch {
      return rpcError(null, -32700, "Invalid JSON");
    }
    if (text.length > MAX_REQUEST_BYTES) return json({ error: "body limit exceeded" }, 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(null, -32700, "Invalid JSON");
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string"
      || ("id" in parsed && typeof parsed.id !== "string" && !(typeof parsed.id === "number" && Number.isSafeInteger(parsed.id)))) {
      return rpcError(null, -32600, "Invalid request");
    }
    const id = typeof parsed.id === "string" || typeof parsed.id === "number" ? parsed.id : null;
    const method = parsed.method;
    if (!["initialize", "ping", "notifications/initialized", "tools/list", "tools/call"].includes(method)) {
      return rpcError(id, -32601, "Method not supported");
    }
    if ((method === "notifications/initialized") !== !("id" in parsed)) return rpcError(id, -32600, "Invalid request");
    const params = parsed.params === undefined ? {} : parsed.params;
    if (!isRecord(params)) return rpcError(id, -32602, "Invalid parameters");
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") {
      return rpcResult(id, {
        protocolVersion: ["2024-11-05", "2025-03-26", MCP_PROTOCOL_VERSION].includes(String(params.protocolVersion))
          ? params.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "voxloom-mcp-mount", version: "1.0.0" },
      });
    }
    if (method === "ping") return rpcResult(id, {});
    const controller = new AbortController();
    grant.active.add(controller);
    const onDisconnect = () => controller.abort();
    request.signal.addEventListener("abort", onDisconnect, { once: true });
    try {
      if (method === "tools/list") return rpcResult(id, { tools: await listTools(grant, controller.signal) });
      // A held write call may wait for the user for minutes.
      try { server?.timeout(request, 0); } catch { /* best effort */ }
      return await callTool(grant, id, params, controller.signal);
    } catch {
      return rpcError(id, -32001, "MCP mount request unavailable");
    } finally {
      request.signal.removeEventListener("abort", onDisconnect);
      grant.active.delete(controller);
    }
  };

  const bindHost = options.hostname ?? "0.0.0.0";
  server = Bun.serve({ hostname: bindHost, port: options.port ?? 0, idleTimeout: 255, fetch: handle });
  const listener = server;
  // A wildcard bind is reachable on every interface; the URL handed to callers still names loopback.
  const advertisedHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;

  const dispose = async (grant: Grant): Promise<void> => {
    grants.delete(grant.token);
    byId.delete(grant.grantId);
    for (const controller of grant.active) controller.abort();
    grant.active.clear();
    await Promise.all([...grant.clients.values()].map((client) => client.close().catch(() => {})));
    grant.clients.clear();
  };

  return {
    url: `http://${advertisedHost}:${listener.port}/mcp`,
    issueGrant(input) {
      if (closed) throw new Error("mcp mount server is closed");
      const token = randomBytes(32).toString("base64url");
      const layers: Layer[] = [];
      const byServer = new Map<string, Layer>();
      const add = (spec: McpGrantLayerInput, identity: Layer["identity"], fallbackConfirmation: McpConfirmationPort | undefined, approve?: McpMountGrantInput["approve"]): void => {
        // One server id belongs to one layer: a duplicate keeps the earlier (the member's own) copy.
        const ids = [...new Set(spec.serverIds)].filter((id) => !byServer.has(id));
        const layer: Layer = { serverIds: new Set(ids), scope: spec.scope, principalAccountId: spec.principalAccountId, restrict: spec.restrict, readCeiling: spec.readCeiling === true, guard: spec.guard, confirmation: spec.confirmation ?? fallbackConfirmation, approve, identity, calls: 0, writeCalls: 0, highCalls: 0 };
        layers.push(layer);
        for (const id of ids) byServer.set(id, layer);
      };
      add({ serverIds: input.serverIds, scope: input.scope, principalAccountId: input.principalAccountId, restrict: input.restrict, readCeiling: input.readCeiling, guard: input.guard }, input.identity, undefined, input.approve);
      for (const extra of input.layers ?? []) add(extra, "shared", undefined);
      const grant: Grant = {
        grantId: randomUUID(), token, runRef: input.runRef, correlationId: input.correlationId, requesterSubjectId: input.requesterSubjectId,
        layers, byServer, dryRun: input.dryRun, onRoute: input.onRoute, clients: new Map(), catalogs: new Map(), active: new Set(),
      };
      grants.set(token, grant);
      byId.set(grant.grantId, grant);
      return { grantId: grant.grantId, token };
    },
    grantBudget(grantId) {
      const grant = byId.get(grantId);
      if (grant === undefined) return null;
      const sum = (pick: (layer: Layer) => number): number => grant.layers.reduce((total, layer) => total + pick(layer), 0);
      return { write_calls: sum((layer) => layer.writeCalls), high_calls: sum((layer) => layer.highCalls), total_calls: sum((layer) => layer.calls) };
    },
    async revokeGrant(grantId) {
      const grant = byId.get(grantId);
      if (grant !== undefined) await dispose(grant);
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.all([...byId.values()].map(dispose));
      await listener.stop(true);
    },
  };
}
