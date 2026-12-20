import {TWIN_INSTANCES_PREFIX,twinInstancesRoute,handleTwinInstanceRoute,type TwinInstancesRoute,type TwinInstancesHttpPort} from './digital-twin/instance-http.ts';
import { SelfExecutionError } from "./self-protocol.ts";
import { PLUGIN_HTTP_PREFIXES, pluginRoute, pluginBodyMaximum, handlePluginRoute, type PluginRoute } from "./plugin-http.ts";
import { featureEnabled } from "../../config/features.ts";
import type { PersonalPluginHttpService } from "./plugin-http-contract.ts";
import { isProxy } from "node:util/types";
import { z } from "zod";
import { twinConfigInput, twinConfigView, twinSearchInput, twinCandidates, twinSelectionInput, twinGroupView, twinGroupPatch, twinDecisionInput, twinDraftView, twinStatusView, twinShareRequest, twinSharePlanView, twinShareConfirm, twinCatalogView, type TwinHttpPort } from "./digital-twin/http.ts";
import { PERSON_STORE_DIR } from "../../knowledge/personal-memory.ts";
import { PersonalMemoryError } from "../../knowledge/personal-memory-service.ts";
import { AccountHttpError, accountJson, readAccountJson } from "../http.ts";
import { PersonalControlError } from "./control-validation.ts";
import { PersonalScheduleError } from "./schedule-store.ts";
import {
  personalAccountsSchema, personalAccountSchema, personalAuthSessionSchema, personalCallbackSchema,
  personalAgentsSchema, personalAgentGrantsSchema, personalAgentGrantsQuerySchema, personalAgentRecordSchema, personalAttentionSchema, PERSONAL_AGENT_GRANTS_MAX_REFS, type PersonalAgentGrants, PERSONAL_AGENTS_MAX, personalScheduleSchema, personalScheduleDetailSchema, personalScheduleUpdateSchema, personalScheduleCreateSchema, personalScheduleRunsSchema, personalSchedulesSchema, PERSONAL_SCHEDULE_RUNS_MAX, type PersonalSchedulesPort, personalDecisionSchema, personalEmptySchema, personalPublishBodySchema, personalPublishStateSchema, personalReplySchema, personalResumeSchema, personalTaskCreateSchema,
  personalCollaborationDetailSchema, personalTaskFilterSchema, personalTaskSchema, personalTaskSummarySchema, personalTeamCheckSchema, personalTeamLimitsSchema, personalTeamPreviewSchema, personalTraceSchema, personalUuidSchema, PERSONAL_TRACE_PAGE,
  type PersonalAgentView, type PersonalArtifactDownload, type PersonalHttpAuth, type PersonalHttpService, type PersonalTaskFilter, type PersonalTaskView, TeamRevisionConflict,
} from "./http-contract.ts";
import type { PersonalProvider } from "./model.ts";
import type { StandingApprovalView } from "./standing-approvals.ts";
import type { AgentOwnerRecord } from "./agent-record.ts";
import { mcpEntryInputSchema, mcpEntryViewSchema } from "./mcp-entry-store.ts";
import type { RunEventLog } from "./run-events/log-store.ts";
import { TERMINAL_CODES } from "./run-events/model.ts";
import { checkMcpEndpoint } from "../../mcp/endpoint-policy.ts";

const ACCOUNTS = "/api/auth/v1/personal-accounts";
const TWIN = "/api/auth/v1/personal-digital-twin";
const SESSIONS = "/api/auth/v1/personal-auth-sessions";
const TASKS = "/api/auth/v1/personal-tasks";
const AGENTS = "/api/auth/v1/agents";
const AGENT_ENTRIES = "/api/auth/v1/agent-entries";
const MODELS = "/api/auth/v1/models";
const AGENT_GRANTS = "/api/auth/v1/agent-grants";
const SCHEDULES = "/api/auth/v1/personal-schedules";
const TEAMS = "/api/auth/v1/teams";
const LOOPS = "/api/auth/v1/personal-loops";
const MCP_SERVERS = "/api/auth/v1/mcp-servers";
const MEMORY = "/api/auth/v1/personal-memory";
const STANDING = "/api/auth/v1/standing-approvals";
/** Standing approvals (D5) are managed only in the owner's own Settings surface; the service implements the port. */
type StandingHttpPort = {
  standingApprovals(userId: string): StandingApprovalView[];
  setStandingApproval(userId: string, input: { agentId: string; tool: string; ttlMs?: number | null | undefined }): StandingApprovalView;
  revokeStandingApproval(userId: string, standingId: string): boolean;
  setStandingApprovalExpiry(userId: string, standingId: string, expiresAt: number | null): boolean;
};
const standingViewSchema = z.object({
  standingId: personalUuidSchema, ownerAccountId: z.string().min(1).max(200), agentId: z.string().min(1).max(200),
  tool: z.string().min(1).max(64), label: z.string().min(1).max(200), createdAt: z.number().int(),
  expiresAt: z.number().int().nullable(), revokedAt: z.number().int().nullable(), sourceApprovalId: personalUuidSchema.nullable(),
}).strict() satisfies z.ZodType<StandingApprovalView>;
const standingSetSchema = z.object({
  agentId: z.string().min(1).max(200), tool: z.string().min(1).max(64), ttlMs: z.number().int().positive().nullable().optional(),
}).strict();
const standingExpirySchema = z.object({ expiresAt: z.number().int().nullable() }).strict();
// The owner's third card action (D5). The shared contract's decision union widens with its owner; the service already accepts it.
const personalStandingDecisionSchema = personalDecisionSchema.extend({ decision: z.enum(["approve", "reject", "approve_always"]) });
// The standing fields of a self-change view (D5) now ride the shared contract schema itself, so the task page parses them directly.
const taskWithStanding = personalTaskSchema;
const EVENTS_MAX_LIMIT = 200;
const EVENTS_DEFAULT_LIMIT = 50;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const FAILURES = {
  schedule_limit: [409, "This Agent already has 20 schedules."],
  unauthorized: [401, "Sign in to continue."],
  account_changed: [409, "The active account changed. Reload before continuing."],
  origin_rejected: [403, "Request origin was rejected."],
  not_found: [404, "Not found."],
  invalid_request: [400, "One or more fields are invalid."],
  json_required: [415, "JSON content type is required."],
  body_too_large: [413, "Request body is too large."],
  self_schedule_forbidden: [403, "只有本群当前共享身份的所有者才能修改或删除向本群投递的定时任务。"],
  unavailable: [503, "Personal control operation unavailable."],
  memory_conflict: [409, "这条记忆已经变化，请刷新后重试。"],
  memory_forbidden: [403, "这条记忆不能由你执行这个操作。"],
  memory_tombstoned: [409, "这段内容之前被撤下或拒绝过；需要时请先恢复那条记忆。"],
  memory_invalid_state: [409, "这条记忆当前的状态不能执行这个操作。"],
  permission_statement: [422, "授权、权限或凭证类的内容不会被记住，授权需要在当下明确给出。"],
  secret_detected: [422, "内容像是密钥或令牌，未保存。"],
  person_scope_refused: [422, "只有关于你本人的称呼、语言、时区、角色、团队等非敏感偏好或身份信息能跨 Agent 保存；请改为只对这个 Agent 记住。"],
  INVALID_INPUT: [400, "Invalid personal control input."],
  NOT_FOUND: [404, "Personal control resource not found."],
  CONFLICT: [409, "Personal control operation conflicts with current state."],
  UNAVAILABLE: [503, "Personal control operation unavailable."],
  placement_elsewhere: [409, "这个 Agent 被提议放在另一台机器上，没有在本机创建；请在应用里选择放置位置。"],
  fields_required: [409, "这项变更需要你亲自填写密钥等信息，请在应用或 Console 的变更确认里完成，这里不能批准。"],
  team_selection_required: [409, "该 Agent 协调多个团队，请选择一个团队运行。"],
  team_unavailable: [409, "所选团队当前不可用，请刷新后重试。"],
  twin_group_limit: [409, "当前身份的数字分身群数量已达上限。"],
  twin_contract_unavailable: [503, "当前钉钉 DWS 未通过数字分身兼容检查，请联系管理员核对部署版本。"],
  twin_dws_not_connected: [409, "钉钉 DWS 未连接或身份已变化，请重新连接 DWS 后重试。"],
  twin_dws_not_ready: [503, "钉钉 DWS 命令尚未就绪，请稍后重试。"],
  twin_dws_busy: [409, "钉钉 DWS 正在处理其他操作，请稍后重试。"],
  twin_dws_authority_invalid: [503, "钉钉 DWS 授权已失效，请重新连接 DWS 后重试。"],
  twin_dws_search_auth_rejected: [503, "所选钉钉组织的 DWS 授权未通过。请检查这个组织的登录状态，必要时重新授权后再搜。"],
  twin_dws_search_network_unavailable: [503, "所选钉钉组织的搜群请求未能连通或已超时。请检查网络后重试。"],
  twin_dws_command_failed: [503, "钉钉 DWS 探测命令执行失败，请检查连接与权限后重试。"],
  twin_configuration_committed_unrefreshed: [503, "配置已保存，但运行状态尚未刷新。请刷新运行状态；不要重复提交相同修改。"],
} as const;
type FailureCode = keyof typeof FAILURES;
const httpFailureCodes = new WeakMap<object, FailureCode>();
class HttpFailure extends Error {
  constructor(code: FailureCode) {
    super("Personal HTTP request rejected.");
    httpFailureCodes.set(this, code);
  }
}
function fail(code: FailureCode): never { throw new HttpFailure(code); }
function ownErrorCode(error: unknown, prototype: object): unknown {
  try {
    // Only ordinary, direct instances qualify. Unlike instanceof, this does not walk
    // potentially hostile prototype chains; revoked proxies are rejected without traps.
    if (typeof error !== "object" || error === null || isProxy(error) || Object.getPrototypeOf(error) !== prototype) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch { return undefined; }
}
// Branded out of band like HttpFailure, so a hostile thrown value can never look like a conflict.
const scheduleConflicts = new WeakMap<object, number>();
class ScheduleConflict extends Error { constructor(currentRevision: number) { super("schedule revision conflict"); scheduleConflicts.set(this, currentRevision); } }
function failure(error: unknown): Response {
  const conflict = typeof error === "object" && error !== null ? scheduleConflicts.get(error) : undefined;
  if (conflict !== undefined) {
    const current = conflict;
    return Response.json({ code: "revision_conflict", message: "The schedule changed. Reload before continuing.", ...(current >= 1 ? { currentRevision: current } : {}) }, { status: 409, headers: HEADERS });
  }
  if (ownErrorCode(error, TeamRevisionConflict.prototype) === "revision_conflict") {
    const descriptor = Object.getOwnPropertyDescriptor(error, "currentRevision");
    const current = descriptor && Object.hasOwn(descriptor, "value") && Number.isInteger(descriptor.value) ? Number(descriptor.value) : 0;
    return Response.json({ code: "revision_conflict", message: "团队已变化，请刷新后重试。", ...(current >= 1 ? { currentRevision: current } : {}) }, { status: 409, headers: HEADERS });
  }
  let code: FailureCode = "unavailable";
  try {
    // Internal errors are branded out of band: no public property/prototype can forge a code.
    const internal = typeof error === "object" && error !== null ? httpFailureCodes.get(error) : undefined;
    if (internal !== undefined) code = internal;
    else {
      // Snapshot an own DATA property once, then assign only allowlisted constants.
      // Never evaluate accessors, coerce values, or read status/message/cause/diagnostics.
      switch (ownErrorCode(error, PersonalControlError.prototype)) {
        case "INVALID_INPUT": code = "INVALID_INPUT"; break;
        case "NOT_FOUND": code = "NOT_FOUND"; break;
        case "CONFLICT": code = "CONFLICT"; break;
        case "UNAVAILABLE": code = "UNAVAILABLE"; break;
        case "fields_required": code = "fields_required"; break;
        case "placement_elsewhere": code = "placement_elsewhere"; break;
        case "team_selection_required": code = "team_selection_required"; break;
        case "team_unavailable": code = "team_unavailable"; break;
        case "twin_group_limit": code = "twin_group_limit"; break;
        case "twin_contract_unavailable": code = "twin_contract_unavailable"; break;
        case "twin_dws_not_connected": code = "twin_dws_not_connected"; break;
        case "twin_dws_not_ready": code = "twin_dws_not_ready"; break;
        case "twin_dws_busy": code = "twin_dws_busy"; break;
        case "twin_dws_authority_invalid": code = "twin_dws_authority_invalid"; break;
        case "twin_dws_search_auth_rejected": code = "twin_dws_search_auth_rejected"; break;
        case "twin_dws_search_network_unavailable": code = "twin_dws_search_network_unavailable"; break;
        case "twin_dws_command_failed": code = "twin_dws_command_failed"; break;
        case "twin_configuration_committed_unrefreshed": code = "twin_configuration_committed_unrefreshed"; break;
      }
    }
  } catch { code = "unavailable"; }
  const [status, message] = FAILURES[code];
  return Response.json({ code, message }, { status, headers: HEADERS });
}
function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) fail("invalid_request");
  return parsed.data;
}

/** Per-request event page reader; the release record behind `approvalActive` is re-read on every call. */
export interface PersonalRunEventsPort {
  log: RunEventLog;
  approvalActive(taskId: string): boolean;
}

const personalLoopViewSchema = z.object({
  loopId: z.string().min(1), goal: z.string(), status: z.string(), revision: z.number().int().positive(),
  nextWakeAt: z.number().int().nullable(), summary: z.string(), updatedAt: z.number().int(),
  checkpoint: z.string().optional(), lastError: z.string().optional(), resources: z.array(z.string()),
}).strict();
const personalLoopsSchema = z.object({ loops: z.array(personalLoopViewSchema).max(50) }).strict();
const loopActionBodySchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
const mcpServersSchema = z.object({ servers: z.array(z.object({
  serverId: z.string().min(1), label: z.string(), readOnly: z.boolean(),
}).strict()).max(1000) }).strict();
const mcpServerTestSchema = z.object({
  serverId: z.string().min(1), label: z.string(), readOnly: z.boolean(),
  tools: z.array(z.object({ name: z.string(), level: z.string(), levelSource: z.string(), description: z.string() }).strict()).max(10_000),
}).strict();
const mcpServerAddSchema = z.object({
  serverId: z.string().trim().min(1).max(128), label: z.string().trim().min(1).max(200), url: z.string().trim().min(1).max(2048),
  auth: z.enum(["none", "bearer"]).default("none"),
  bearerToken: z.string().min(1).max(8192).optional(),
  readOnly: z.boolean().default(true),
  allowPrivate: z.boolean().default(false),
  ack: z.array(z.string().min(1).max(64)).max(8).default([]),
}).strict().refine(value => value.auth === "bearer" ? value.bearerToken !== undefined : value.bearerToken === undefined, {
  message: "bearerToken is required only for bearer auth",
});
const mcpServerRemovedSchema = z.object({ serverId: z.string().min(1), removed: z.boolean() }).strict();

/** The same outbound policy as every other MCP write, including a public name that resolves inward. */
async function assertMcpEndpoint(urlText: string, allowPrivate: boolean): Promise<void> {
  let url: URL;
  try { url = new URL(urlText); } catch { throw new PersonalControlError("INVALID_INPUT", "MCP server URL is invalid."); }
  const decision = await checkMcpEndpoint(url, { allowPrivate });
  if (decision === "ok") return;
  throw new PersonalControlError("INVALID_INPUT", decision === "link_local"
    ? "Link-local and metadata MCP hosts are not allowed."
    : decision === "private" ? "Private MCP hosts need --allow-private and --ack private."
      : decision === "resolve" ? "The MCP server host could not be resolved."
        : "The MCP server endpoint is not allowed.");
}

const memoryEntrySchema = z.object({
  candidateId: z.string(), shortCode: z.string(), title: z.string(), excerpt: z.string().max(200), kind: z.string(), tier: z.string().nullable(),
  use: z.enum(["profile", "retrieval"]), status: z.string(), origin: z.string(), createdAt: z.number(), expiresAt: z.number().nullable(), revision: z.number().int(),
  usage: z.object({ cited: z.number().int(), ignored: z.number().int(), corrected: z.number().int(), confirmed: z.number().int() }),
});
const memoryListSchema = z.object({ entries: z.array(memoryEntrySchema).max(500), forgetEpoch: z.number().int() });
const memoryDetailSchema = memoryEntrySchema.extend({ content: z.string().max(64_000) });
const memoryReceiptSchema = z.object({
  candidateId: z.string(), shortCode: z.string(), revision: z.number().int(), status: z.string(), use: z.enum(["profile", "retrieval"]), forgetEpoch: z.number().int(),
});
const memoryRememberedSchema = z.union([
  memoryReceiptSchema.extend({ kind: z.literal("entry"), title: z.string() }),
  z.object({ kind: z.literal("setting"), key: z.literal("reply_language"), value: z.enum(["zh", "en"]) }),
]);
const memoryMetricsSchema = z.object({
  active: z.number().int(), pending: z.number().int(), observation: z.number().int(), profile: z.number().int(), outcome: z.number().int(), retired: z.number().int(),
  created7d: z.number().int(), injections7d: z.number().int(), injectedEntries7d: z.number().int(),
  topUsed: z.array(z.object({ candidateId: z.string(), shortCode: z.string(), title: z.string(), uses: z.number().int() })).max(5),
  expired7d: z.number().int(), evictedByCap7d: z.number().int(),
  signals7d: z.object({ cited: z.number().int(), ignored: z.number().int(), corrected: z.number().int(), confirmed: z.number().int() }),
  citedRate7d: z.number().nullable(),
});
const dreamItemSchema = z.object({
  candidateId: z.string(), shortCode: z.string(), excerpt: z.string().max(400), kind: z.string(), tier: z.string().nullable(), use: z.string(), status: z.string(), revision: z.number().int(),
  contradictedBy: z.object({ shortCode: z.string(), excerpt: z.string().max(400) }).optional(),
});
const dreamReportSchema = z.object({
  night: z.object({ day: z.string(), ranAt: z.number(), status: z.enum(["ok", "failed", "skipped", "running"]), reason: z.string().max(2000) }).nullable(),
  learned: z.number().int(), merged: z.number().int(), superseded: z.number().int(), retired: z.number().int(),
  retiredItems: z.array(dreamItemSchema).max(20), review: z.array(dreamItemSchema).max(20), suggestConfirm: z.array(dreamItemSchema).max(20),
  skillDrafts: z.array(z.object({ candidateId: z.string(), name: z.string(), description: z.string(), kind: z.enum(["new", "revision"]), targetSkill: z.string().nullable(), reason: z.string().nullable() })).max(20),
  trend: z.array(z.object({ day: z.string(), citedRate7d: z.number().nullable(), active: z.number().int() })).max(30),
  manual: z.object({ used: z.number().int(), limit: z.number().int(), canRun: z.boolean(), reason: z.string().nullable(), running: z.boolean(), lastError: z.string().nullable() }),
});
const dreamNowSchema = z.union([
  z.object({ state: z.literal("started"), day: z.string(), used: z.number().int(), limit: z.number().int() }),
  z.object({ state: z.literal("already_running") }),
  z.object({ state: z.literal("limit_reached"), used: z.number().int(), limit: z.number().int() }),
]);
const memorySkillCandidatesSchema = z.object({ candidates: z.array(z.object({
  candidateId: z.string(), name: z.string(), description: z.string(), body: z.string().max(16_000), sources: z.array(z.string()).max(200),
  state: z.enum(["pending", "promoted", "dismissed", "reverted"]), createdAt: z.number(), promotedAt: z.number().nullable(),
  kind: z.enum(["new", "revision"]), targetSkill: z.string().nullable(), reason: z.string().nullable(),
  diff: z.object({ added: z.number().int(), removed: z.number().int(), lines: z.array(z.object({ op: z.enum(["+", "-"]), text: z.string().max(2000) })).max(100) }).nullable(),
  revertible: z.boolean(),
})).max(100) });
const memorySkillPromotedSchema = z.object({ name: z.string(), digest: z.string(), level: z.string(), kind: z.enum(["new", "revision"]) });
const memorySkillRevertedSchema = z.object({ name: z.string(), digest: z.string(), level: z.string(), state: z.literal("reverted") });
const memorySkillDismissedSchema = z.object({ candidateId: z.string(), state: z.literal("dismissed") });
const memoryForgetSchema = z.object({ candidateId: z.string(), forgetEpoch: z.number().int(), forgotten: z.number().int() });
const memoryRememberBodySchema = z.object({ text: z.string().min(1).max(4000), idempotencyKey: z.string().min(1).max(200).optional(), scope: z.enum(["agent", "person"]).optional() }).strict();
const memoryActionBodySchema = z.object({
  expectedRevision: z.number().int().positive().optional(), use: z.enum(["profile", "retrieval"]).optional(),
}).strict();

/** The list read takes `agentId` (required) and `status` (active | pending | all), each at most once. */
function memoryQuery(url: URL): { agentId: string; status: "active" | "pending" | "all" } {
  if (url.hash) fail("invalid_request");
  const seen = new Set<string>();
  const result: { agentId?: string; status: "active" | "pending" | "all" } = { status: "active" };
  if (!url.href.includes("?")) fail("invalid_request");
  for (const part of url.search.slice(1).split("&")) {
    const match = /^(agentId|status)=([A-Za-z0-9._-]{1,128})$/.exec(part);
    if (!match || seen.has(match[1]!)) fail("invalid_request");
    seen.add(match[1]!);
    if (match[1] === "agentId") result.agentId = match[2]!;
    else if (match[2] === "active" || match[2] === "pending" || match[2] === "all") result.status = match[2];
    else fail("invalid_request");
  }
  if (result.agentId === undefined) fail("invalid_request");
  return { agentId: result.agentId, status: result.status };
}

type Route =
  | PluginRoute
  | { kind: "memoryList" }
  | { kind: "memoryMetrics"; agentId: string }
  | { kind: "memoryGet"; agentId: string; candidateId: string }
  | { kind: "memoryRemember"; agentId: string }
  | { kind: "memorySkills"; agentId: string }
  | { kind: "memoryDreamReport" | "memoryDreamNow"; agentId: string }
  | { kind: "memorySkillAction"; agentId: string; candidateId: string; action: "promote" | "dismiss" | "revert" }
  | { kind: "memoryAction"; agentId: string; candidateId: string; action: "retire" | "restore" | "confirm" | "forget" }
  | TwinInstancesRoute
  | { kind: "twinConfig" | "twinSaveConfig" | "twinSearch" | "twinSelectGroups" | "twinGroups" | "twinDrafts" | "twinStatus" | "twinCatalog" }
  | { kind: "twinDecide" | "twinUpdateGroup" | "twinSharePlan" | "twinShareConfirm"; id: string }
  | { kind: "accounts" | "tasks" | "createTask" | "taskSummary" | "agents" | "models" | "schedules" | "scheduleCreate" }
  | { kind: "scheduleRuns" | "scheduleDetail" | "scheduleUpdate"; id: string }
  | { kind: "agentGrants"; agentId: string }
  | { kind: "agentRecord"; agentId: string }
  | { kind: "attention"; agentId?: string; scheduleId?: string; write: boolean }
  | { kind: "agentGrantsQuery" }
  | { kind: "agentEntries" }
  | { kind: "agentEntry"; agentId: string }
  | { kind: "teamLimits" }
  | { kind: "loops" }
  | { kind: "loopAction"; id: string; action: "pause" | "resume" | "stop" }
  | { kind: "mcpServers" }
  | { kind: "mcpServerAdd" }
  | { kind: "mcpServerRemove"; id: string }
  | { kind: "mcpServerTest"; id: string }
  | { kind: "teamCheck" | "teamPreview"; id: string }
  | { kind: "scheduleAction"; id: string; action: "pause" | "resume" | "delete" }
  | { kind: "authorize" | "check" | "revoke"; provider: PersonalProvider }
  | { kind: "authSession" | "callback" | "cancelAuth" | "task" | "taskTrace" | "taskEvents" | "taskCollaboration" | "resumeTask" | "replyTask" | "cancelTask" | "publishState" | "publishTask"; id: string }
  | { kind: "decideApproval"; id: string; approvalId: string }
  | { kind: "standingList" | "standingSet" }
  | { kind: "standingRevoke" | "standingExpiry"; id: string }
  | { kind: "taskArtifact"; id: string; revisionId: string };

/** Unknown routes/methods are 404; supported routes with noncanonical UUIDs are generic 400. */
function route(path: string, method: string): Route {
  const instances=twinInstancesRoute(path,method,input);if(instances)return instances;
  const plugin = pluginRoute(path, method, input);
  if (plugin) return plugin;
  if (path === TWIN + "/config" && method === "GET") return { kind: "twinConfig" };
  if (path === TWIN + "/status" && method === "GET") return { kind: "twinStatus" };
  if (path === TWIN + "/resources" && method === "GET") return { kind: "twinCatalog" };
  if (path === TWIN + "/config" && method === "PATCH") return { kind: "twinSaveConfig" };
  if (path === TWIN + "/group-search" && method === "POST") return { kind: "twinSearch" };
  if (path === TWIN + "/groups" && method === "POST") return { kind: "twinSelectGroups" };
  if (path === TWIN + "/groups" && method === "GET") return { kind: "twinGroups" };
  const twinGroup = /^\/api\/auth\/v1\/personal-digital-twin\/groups\/([^/]+)$/.exec(path);
  if (twinGroup && method === "PATCH") return { kind: "twinUpdateGroup", id: input(personalUuidSchema, twinGroup[1]) };
  const twinShare = /^\/api\/auth\/v1\/personal-digital-twin\/groups\/([^/]+)\/(share-plan|share-confirm)$/.exec(path);
  if (twinShare && method === "POST") return { kind: twinShare[2] === "share-plan" ? "twinSharePlan" : "twinShareConfirm", id: input(personalUuidSchema, twinShare[1]) };
  if (path === TWIN + "/drafts" && method === "GET") return { kind: "twinDrafts" };
  const twinDecision = /^\/api\/auth\/v1\/personal-digital-twin\/drafts\/([^/]+)\/decision$/.exec(path);
  if (twinDecision && method === "POST") return { kind: "twinDecide", id: input(personalUuidSchema, twinDecision[1]) };
  // Teams are not part of this build: the personal team routes are plain 404s.
  if ((path === TEAMS || path.startsWith(TEAMS + "/")) && !featureEnabled("teams")) fail("not_found");
  if (path === ACCOUNTS && method === "GET") return { kind: "accounts" };
  if (path === TASKS && method === "GET") return { kind: "tasks" };
  if (path === TASKS && method === "POST") return { kind: "createTask" };
  if (path === TASKS + "/summary" && method === "GET") return { kind: "taskSummary" };
  if (path === AGENTS && method === "GET") return { kind: "agents" };
  if (path === AGENT_ENTRIES && method === "GET") return { kind: "agentEntries" };
  const agentEntry = /^\/api\/auth\/v1\/agent-entries\/([^/]+)$/.exec(path);
  if (agentEntry && (method === "PUT" || method === "DELETE")) return { kind: "agentEntry", agentId: input(personalUuidSchema, agentEntry[1]) };
  if (path === MODELS && method === "GET") return { kind: "models" };
  if (path === MCP_SERVERS && method === "GET") return { kind: "mcpServers" };
  if (path === MCP_SERVERS && method === "POST") return { kind: "mcpServerAdd" };
  const mcpServerRemove = /^\/api\/auth\/v1\/mcp-servers\/([^/]+)$/.exec(path);
  if (mcpServerRemove && method === "DELETE") return { kind: "mcpServerRemove", id: mcpServerRemove[1]! };
  const mcpServerTest = /^\/api\/auth\/v1\/mcp-servers\/([^/]+)\/test$/.exec(path);
  if (mcpServerTest && method === "POST") return { kind: "mcpServerTest", id: mcpServerTest[1]! };
  if (path === LOOPS && method === "GET") return { kind: "loops" };
  if (path === MEMORY && method === "GET") return { kind: "memoryList" };
  if (path === STANDING && method === "GET") return { kind: "standingList" };
  if (path === STANDING && method === "POST") return { kind: "standingSet" };
  const standingAction = /^\/api\/auth\/v1\/standing-approvals\/([^/]+)\/(revoke|expiry)$/.exec(path);
  if (standingAction && method === "POST") return { kind: standingAction[2] === "revoke" ? "standingRevoke" : "standingExpiry", id: input(personalUuidSchema, standingAction[1]) };
  const memoryRemember = /^\/api\/auth\/v1\/personal-memory\/([A-Za-z0-9._-]{1,128})\/remember$/.exec(path);
  if (memoryRemember && method === "POST") return { kind: "memoryRemember", agentId: memoryRemember[1]! };
  const memoryAction = /^\/api\/auth\/v1\/personal-memory\/([A-Za-z0-9._-]{1,128})\/([A-Za-z0-9-]{1,128})\/(retire|restore|confirm|forget)$/.exec(path);
  if (memoryAction && method === "POST") return { kind: "memoryAction", agentId: memoryAction[1]!, candidateId: memoryAction[2]!, action: memoryAction[3] as "retire" | "restore" | "confirm" | "forget" };
  const memorySkills = /^\/api\/auth\/v1\/personal-memory\/([A-Za-z0-9._-]{1,128})\/skill-candidates$/.exec(path);
  if (memorySkills && method === "GET") return { kind: "memorySkills", agentId: memorySkills[1]! };
  const memorySkillAction = /^\/api\/auth\/v1\/personal-memory\/([A-Za-z0-9._-]{1,128})\/skill-candidates\/([A-Za-z0-9-]{1,128})\/(promote|dismiss|revert)$/.exec(path);
  if (memorySkillAction && method === "POST") return { kind: "memorySkillAction", agentId: memorySkillAction[1]!, candidateId: memorySkillAction[2]!, action: memorySkillAction[3] as "promote" | "dismiss" | "revert" };
  const memoryMetrics = /^\/api\/auth\/v1\/personal-memory\/([A-Za-z0-9._-]{1,128})\/metrics$/.exec(path);
  if (memoryMetrics && method === "GET") return { kind: "memoryMetrics", agentId: memoryMetrics[1]! };
  const memoryDream = /^\/api\/auth\/v1\/personal-memory\/([A-Za-z0-9._-]{1,128})\/(dream-report|dream-now)$/.exec(path);
  if (memoryDream && method === (memoryDream[2] === "dream-report" ? "GET" : "POST")) return { kind: memoryDream[2] === "dream-report" ? "memoryDreamReport" : "memoryDreamNow", agentId: memoryDream[1]! };
  const memoryGet = /^\/api\/auth\/v1\/personal-memory\/([A-Za-z0-9._-]{1,128})\/([A-Za-z0-9-]{1,128})$/.exec(path);
  if (memoryGet && method === "GET") return { kind: "memoryGet", agentId: memoryGet[1]!, candidateId: memoryGet[2]! };
  const loopAction = /^\/api\/auth\/v1\/personal-loops\/([^/]+)\/(pause|resume|stop)$/.exec(path);
  if (loopAction && method === "POST") return { kind: "loopAction", id: input(personalUuidSchema, loopAction[1]), action: loopAction[2] as "pause" | "resume" | "stop" };
  if (path === SCHEDULES && method === "POST") return { kind: "scheduleCreate" };
  if (path === SCHEDULES && method === "GET") return { kind: "schedules" };
  if (path === AGENT_GRANTS && method === "GET") return { kind: "agentGrantsQuery" };
  if (path === TEAMS + "/limits" && method === "GET") return { kind: "teamLimits" };
  const team = /^\/api\/auth\/v1\/teams\/([^/]+)\/(check|preview)$/.exec(path);
  if (team && method === "GET") return { kind: team[2] === "check" ? "teamCheck" : "teamPreview", id: input(personalUuidSchema, team[1]) };
  const grants = /^\/api\/auth\/v1\/agents\/([A-Za-z0-9._-]{1,128})\/grants$/.exec(path);
  if (grants && method === "GET") return { kind: "agentGrants", agentId: grants[1]! };
  const record = /^\/api\/auth\/v1\/agents\/([A-Za-z0-9._-]{1,128})\/record$/.exec(path);
  if (record && method === "GET") return { kind: "agentRecord", agentId: record[1]! };
  const attentionAgent = /^\/api\/auth\/v1\/agents\/([A-Za-z0-9._-]{1,128})\/attention$/.exec(path);
  if (attentionAgent && (method === "GET" || method === "PUT")) return { kind: "attention", agentId: attentionAgent[1]!, write: method === "PUT" };
  const attentionSchedule = /^\/api\/auth\/v1\/personal-schedules\/([^/]+)\/attention$/.exec(path);
  if (attentionSchedule && (method === "GET" || method === "PUT")) return { kind: "attention", scheduleId: input(personalUuidSchema, attentionSchedule[1]), write: method === "PUT" };
  const scheduleDetail = /^\/api\/auth\/v1\/personal-schedules\/([^/]+)$/.exec(path);
  if (scheduleDetail && (method === "GET" || method === "PATCH")) return { kind: method === "GET" ? "scheduleDetail" : "scheduleUpdate", id: input(personalUuidSchema, scheduleDetail[1]) };
  const schedule = /^\/api\/auth\/v1\/personal-schedules\/([^/]+)\/(runs|pause|resume|delete)$/.exec(path);
  if (schedule) {
    if (schedule[2] === "runs" && method === "GET") return { kind: "scheduleRuns", id: input(personalUuidSchema, schedule[1]) };
    if (schedule[2] !== "runs" && method === "POST") return { kind: "scheduleAction", id: input(personalUuidSchema, schedule[1]), action: schedule[2] as "pause" | "resume" | "delete" };
  }
  const account = /^\/api\/auth\/v1\/personal-accounts\/([^/]+)(?:\/(authorize|check))?$/.exec(path);
  if (account && (account[1] === "a1" || account[1] === "dws" || account[1] === "github")) {
    if (method === "DELETE" && account[2] === undefined) return { kind: "revoke", provider: account[1] };
    if (method === "POST" && (account[2] === "authorize" || account[2] === "check")) return { kind: account[2], provider: account[1] };
  }
  const session = /^\/api\/auth\/v1\/personal-auth-sessions\/([^/]+)(\/callback)?$/.exec(path);
  if (session) {
    const kind = session[2] === undefined ? (method === "GET" ? "authSession" : method === "DELETE" ? "cancelAuth" : null)
      : method === "POST" ? "callback" : null;
    if (kind) return { kind, id: input(personalUuidSchema, session[1]) };
  }
  const task = /^\/api\/auth\/v1\/personal-tasks\/([^/]+)(?:\/(trace|events|collaboration|resume|reply|cancel|publish|approvals\/([^/]+)|artifacts\/([^/]+)))?$/.exec(path);
  if (task) {
    if (task[2] === undefined && method === "GET") return { kind: "task", id: input(personalUuidSchema, task[1]) };
    if (task[2] === "trace") { if (method === "GET") return { kind: "taskTrace", id: input(personalUuidSchema, task[1]) }; return fail("not_found"); }
    if (task[2] === "events") { if (method === "GET") return { kind: "taskEvents", id: input(personalUuidSchema, task[1]) }; return fail("not_found"); }
    if (task[2] === "collaboration") { if (method === "GET") return { kind: "taskCollaboration", id: input(personalUuidSchema, task[1]) }; return fail("not_found"); }
    if (task[4] !== undefined) {
      if (method === "GET") return { kind: "taskArtifact", id: input(personalUuidSchema, task[1]), revisionId: input(personalUuidSchema, task[4]) };
      return fail("not_found");
    }
    if (task[2] === "publish" && method === "GET") return { kind: "publishState", id: input(personalUuidSchema, task[1]) };
    if (method === "POST" && task[2] !== undefined) {
      const id = input(personalUuidSchema, task[1]);
      if (task[2] === "resume") return { kind: "resumeTask", id };
      if (task[2] === "reply") return { kind: "replyTask", id };
      if (task[2] === "cancel") return { kind: "cancelTask", id };
      if (task[2] === "publish") return { kind: "publishTask", id };
      return { kind: "decideApproval", id, approvalId: input(personalUuidSchema, task[3]) };
    }
  }
  return fail("not_found");
}

/** The trace read takes `after` (a step sequence) and `limit` (1-500), each at most once, in canonical spelling. */
function traceQuery(url: URL): { after: number; limit: number } {
  const result = { after: 0, limit: PERSONAL_TRACE_PAGE.defaultLimit as number };
  if (url.hash) fail("invalid_request");
  if (!url.href.includes("?")) return result;
  const seen = new Set<string>();
  for (const part of url.search.slice(1).split("&")) {
    const match = /^(after|limit)=(0|[1-9][0-9]{0,8})$/.exec(part);
    if (!match || seen.has(match[1]!)) fail("invalid_request");
    seen.add(match[1]!);
    const value = Number(match[2]);
    if (match[1] === "limit") { if (value < 1 || value > PERSONAL_TRACE_PAGE.maxLimit) fail("invalid_request"); result.limit = value; }
    else result.after = value;
  }
  return result;
}

/** The events read takes `after` (a read seq) and `limit` (1-200), each at most once, in canonical spelling. */
function eventsQuery(url: URL): { after: number; limit: number } {
  const result = { after: 0, limit: EVENTS_DEFAULT_LIMIT };
  if (url.hash) fail("invalid_request");
  if (!url.href.includes("?")) return result;
  const seen = new Set<string>();
  for (const part of url.search.slice(1).split("&")) {
    const match = /^(after|limit)=(0|[1-9][0-9]{0,8})$/.exec(part);
    if (!match || seen.has(match[1]!)) fail("invalid_request");
    seen.add(match[1]!);
    const value = Number(match[2]);
    if (match[1] === "limit") { if (value < 1 || value > EVENTS_MAX_LIMIT) fail("invalid_request"); result.limit = value; }
    else result.after = value;
  }
  return result;
}

/** The runs read takes `limit` (1-50), at most once, in canonical spelling. */
function runsQuery(url: URL): number {
  if (url.hash) fail("invalid_request");
  if (!url.href.includes("?")) return 20;
  const match = /^limit=([1-9][0-9]?)$/.exec(url.search.slice(1));
  if (!match || Number(match[1]) > PERSONAL_SCHEDULE_RUNS_MAX) fail("invalid_request");
  return Number(match[1]);
}

/** `agents=<ownerAccountId>/<agentId>,...`: canonical UUID owners, at most 32 distinct refs, nothing else in the query. */
function grantsRefs(url: URL): Array<{ ownerAccountId: string; agentId: string }> {
  if (url.hash) fail("invalid_request");
  const match = /^agents=([^&]*)$/.exec(url.search.slice(1));
  if (!match || match[1] === "") fail("invalid_request");
  const parts = match![1]!.split(",");
  if (parts.length > PERSONAL_AGENT_GRANTS_MAX_REFS) fail("invalid_request");
  const seen = new Set<string>();
  return parts.map(part => {
    const ref = /^([0-9a-f-]{36})(?:\/|%2F)([A-Za-z0-9._-]{1,128})$/i.exec(part);
    const owner = ref === null ? undefined : personalUuidSchema.safeParse(ref[1]);
    if (ref === null || !owner?.success || seen.has(part)) return fail("invalid_request");
    seen.add(part);
    return { ownerAccountId: owner.data, agentId: ref[2]! };
  });
}

/** Only the task list takes a query: `limit` (1-100), `filter` and `teamId` (at most 128 id characters), each at most once, in canonical spelling. */
function listQuery(url: URL, selected: Route): { limit: number; filter?: PersonalTaskFilter; teamId?: string } {
  if (url.hash) fail("invalid_request");
  // The trace read validates its own query (traceQuery).
  if (selected.kind === "memoryList") return { limit: 20 }; // memoryQuery validates its own query.
  if (selected.kind === "memoryGet" || selected.kind === "memoryMetrics" || selected.kind === "memorySkills" || selected.kind === "memoryDreamReport") { if (url.href.includes("?")) fail("invalid_request"); return { limit: 20 }; }
  if (selected.kind === "taskCollaboration" || selected.kind === "taskArtifact") { if (url.href.includes("?")) fail("invalid_request"); return { limit: 20 }; }
  if (selected.kind === "agentGrantsQuery" || selected.kind === "teamPreview") return { limit: 20 }; // grantsRefs / previewRevision validate their own query.
  if (selected.kind === "teamLimits" || selected.kind === "teamCheck") { if (url.href.includes("?")) fail("invalid_request"); return { limit: 20 }; }
  if (selected.kind === "taskTrace" || selected.kind === "taskEvents" || selected.kind === "scheduleRuns") return { limit: 20 };
  if (selected.kind === "attention") { if (url.href.includes("?")) fail("invalid_request"); return { limit: 20 }; }
  // URL.search is empty for a bare '?'; that is still an unapproved query.
  if (!url.href.includes("?")) return { limit: 20 };
  if (selected.kind !== "tasks") fail("invalid_request");
  const result: { limit: number; filter?: PersonalTaskFilter; teamId?: string } = { limit: 20 };
  const seen = new Set<string>();
  for (const part of url.search.slice(1).split("&")) {
    const match = /^(limit|filter|teamId)=([A-Za-z0-9_-]+)$/.exec(part);
    if (!match || seen.has(match[1]!)) fail("invalid_request");
    seen.add(match[1]!);
    if (match[1] === "limit") {
      if (!/^([1-9][0-9]?|100)$/.test(match[2]!)) fail("invalid_request");
      result.limit = Number(match[2]);
    } else if (match[1] === "teamId") {
      if (match[2]!.length > 128) fail("invalid_request");
      result.teamId = match[2]!;
    } else result.filter = input(personalTaskFilterSchema, match[2]);
  }
  return result;
}

/** The preview takes exactly one `revision=N` (a positive integer in canonical spelling). */
function previewRevision(url: URL): number {
  if (url.hash) fail("invalid_request");
  const match = /^revision=([1-9][0-9]{0,8})$/.exec(url.search.slice(1));
  if (!match) fail("invalid_request");
  return Number(match![1]);
}

/** Keeps the directory order, but the caller's own Agents come first, then truncates to the Console cap. Never fails the schema on size. */
function cappedAgents(items: PersonalAgentView[], userId: string): PersonalAgentView[] {
  if (!Array.isArray(items) || items.length <= PERSONAL_AGENTS_MAX) return items;
  const own = items.filter(item => item.ownerAccountId === userId);
  return [...own, ...items.filter(item => item.ownerAccountId !== userId)].slice(0, PERSONAL_AGENTS_MAX);
}

async function emptyBody(request: Request): Promise<void> {
  if (Number(request.headers.get("content-length") ?? "0") > 0) fail("invalid_request");
  if (request.body === null) return;
  const reader = request.body.getReader();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      if (chunk.value.byteLength > 0) {
        await reader.cancel();
        fail("invalid_request");
      }
    }
  } finally { reader.releaseLock(); }
}

/**
 * UNMOUNTED parent-only controller. Later parent wiring must run this before AccountHttp's
 * catch-all /api/auth/v1 handler and before tenant proxying; never instantiate in workerRegistry.
 * Only a cookie session port and an explicit internal service are accepted. No provider I/O here.
 */
export class PersonalHttp {
  private readonly origin: string;
  private readonly allowOrigin: ((request: Request) => boolean) | null;
  private readonly auth: PersonalHttpAuth;
  private readonly service: PersonalHttpService;
  private readonly plugins: PersonalPluginHttpService | null;
  private readonly agents: ((userId: string) => PersonalAgentView[]) | null;
  private readonly models: ((userId: string) => Array<Record<string, unknown>>) | null;
  private readonly runEvents: PersonalRunEventsPort | null;
  private readonly schedules: PersonalSchedulesPort | null;
  private readonly agentGrantsFor: ((userId: string, refs: Array<{ ownerAccountId: string; agentId: string }>) => PersonalAgentGrants) | null;
  private readonly ownedAgentGrants: ((userId: string, agentId: string) => Array<{ groupId: string; name: string }> | null) | null;
  private readonly ownedAgentRecord: ((userId: string, agentId: string) => AgentOwnerRecord | null) | null;
  private readonly twin: TwinHttpPort | null;
  private readonly twinInstances: TwinInstancesHttpPort | null;

  /**
   * `agents` lists the Agents the caller may use (the chat directory projection). The route lives here, not in a separate
   * handler, because it shares this controller's cookie-only auth, account-marker checks, no-store headers and strict
   * output parsing. Without it the route answers 503.
   */
  constructor(options: { origin: string; allowOrigin?: (request: Request) => boolean; auth: PersonalHttpAuth; service: PersonalHttpService; plugins?: PersonalPluginHttpService; agents?: (userId: string) => PersonalAgentView[]; models?: (userId: string) => Array<Record<string, unknown>>; runEvents?: PersonalRunEventsPort; schedules?: PersonalSchedulesPort; twin?: TwinHttpPort; twinInstances?: TwinInstancesHttpPort; ownedAgentGrants?: (userId: string, agentId: string) => Array<{ groupId: string; name: string }> | null; ownedAgentRecord?: (userId: string, agentId: string) => AgentOwnerRecord | null; agentGrantsFor?: (userId: string, refs: Array<{ ownerAccountId: string; agentId: string }>) => PersonalAgentGrants }) {
    let canonical = false;
    try {
      const url = new URL(options.origin);
      canonical = ["http:", "https:"].includes(url.protocol) && url.origin === options.origin;
    } catch {}
    if (!canonical || !options.auth || !options.service) throw new TypeError("Personal HTTP requires a canonical origin, session port and service.");
    this.origin = options.origin;
    this.allowOrigin = options.allowOrigin ?? null;
    this.auth = options.auth;
    this.service = options.service;
    this.plugins = options.plugins ?? null;
    this.agents = options.agents ?? null;
    this.models = options.models ?? null;
    this.twin = options.twin ?? null;
    this.twinInstances=options.twinInstances??null;
    this.runEvents = options.runEvents ?? null;
    this.schedules = options.schedules ?? null;
    this.ownedAgentGrants = options.ownedAgentGrants ?? null;
    this.ownedAgentRecord = options.ownedAgentRecord ?? null;
    this.agentGrantsFor = options.agentGrantsFor ?? null;
  }

  #user(request: Request, previous?: string): string {
    // Even an empty/malformed Authorization header forbids cookie fallback.
    if (request.headers.has("authorization")) fail("unauthorized");
    const user = this.auth.user(request);
    if (user === null) fail("unauthorized");
    if (previous !== undefined && user.userId !== previous) fail("account_changed");
    const marker = request.headers.get("x-voxloom-account-id");
    if ((request.method !== "GET" || marker !== null) && marker !== user.userId) fail("account_changed");
    if (request.method !== "GET") {
      const allowed = this.allowOrigin?.(request) ?? request.headers.get("origin") === this.origin;
      if (!allowed) fail("origin_rejected");
    }
    return user.userId;
  }

  /** Maps the memory service's stable codes onto the personal HTTP failures. */
  #memoryCall<T>(fn: () => T): T {
    try { return fn(); } catch (error) {
      if (!(error instanceof PersonalMemoryError)) throw error;
      switch (error.code) {
        case "not_found": return fail("not_found");
        case "invalid_arguments": return fail("invalid_request");
        case "revision_conflict": return fail("memory_conflict");
        case "forbidden": return fail("memory_forbidden");
        case "tombstoned": return fail("memory_tombstoned");
        case "permission_statement": return fail("permission_statement");
        case "secret_detected": return fail("secret_detected");
        case "person_scope_refused": return fail("person_scope_refused");
        case "invalid_state": return fail("memory_invalid_state");
        default: return fail("unavailable");
      }
    }
  }

  #schedules(): PersonalSchedulesPort {
    if (this.schedules === null) fail("unavailable");
    return this.schedules;
  }
  /** Maps schedule store errors: a foreign and a missing id are the same 404; a stale revision is a 409 carrying the current one. */
  #scheduleCall<T>(fn: () => T): T {
    try { return fn(); } catch (error) {
      if (ownErrorCode(error, SelfExecutionError.prototype) === "self_schedule_forbidden") return fail("self_schedule_forbidden");
      switch (ownErrorCode(error, PersonalScheduleError.prototype)) {
        case "not_found": return fail("not_found");
        case "invalid_input": return fail("invalid_request");
        case "schedule_limit": return fail("schedule_limit");
        case "stale": throw new ScheduleConflict(typeof (error as PersonalScheduleError).currentRevision === "number" ? (error as PersonalScheduleError).currentRevision! : 0);
      }
      throw error;
    }
  }
  /** The Agent's display name comes from the caller's own directory; an Agent the caller can no longer see stays unnamed. */
  #named<T extends { agent: { ownerAccountId: string; agentId: string; name: string | null } }>(items: T[], userId: string): T[] {
    const directory = this.agents === null ? [] : this.agents(userId);
    return items.map(item => ({ ...item, agent: { ...item.agent, name: directory.find(agent => agent.ownerAccountId === item.agent.ownerAccountId && agent.agentId === item.agent.agentId)?.name ?? null } }));
  }

  async #body(request: Request, selected: Route, userId: string): Promise<unknown> {
    try {
      if (request.method === "DELETE" && selected.kind !== "agentEntry") return await emptyBody(request);
      // JSON escaping may expand a valid 64 KiB input (or 8192-unit callback/prompt) sixfold.
      const maximum = selected.kind === "agentEntry" ? 1_048_576 : selected.kind === "plugins" ? pluginBodyMaximum(selected) : selected.kind === "createTask" || selected.kind === "replyTask" ? 6 * 65_536 + 8192
        : selected.kind === "callback" || selected.kind === "scheduleUpdate" || selected.kind === "scheduleCreate" ? 6 * 8192 + 1024
        : selected.kind === "memoryRemember" ? 6 * 4000 + 1024 : 8192;
      return await readAccountJson(request, maximum);
    } catch (error) {
      switch (ownErrorCode(error, AccountHttpError.prototype)) {
        case "json_required": fail("json_required");
        case "body_too_large": fail("body_too_large");
      }
      fail("invalid_request");
    } finally {
      // Runs even for an empty DELETE or a malformed body, before input validation/effects.
      this.#user(request, userId);
    }
  }

  async #reply<T>(request: Request, userId: string, effect: () => Promise<T>, schema: z.ZodType<T>, status = 200): Promise<Response> {
    // Awaiting #body adds a microtask boundary after its own recheck. Close that gap
    // immediately before dispatch; there must be no await between this check and the call.
    this.#user(request, userId);
    let value: T;
    try { value = await effect(); }
    finally {
      // A completed effect is NOT retried or rolled back when the session goes stale.
      // Also recheck read results and failures before disclosing anything to the browser.
      this.#user(request, userId);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) fail("unavailable");
    return status === 204 ? new Response(null, { status, headers: HEADERS })
      : Response.json(parsed.data, { status, headers: HEADERS });
  }

  /** Owner- and release-checked paginated read of the task's run-event log; unknown tasks are 404, expired pages 410. */
  async #eventsPage(request: Request, userId: string, taskId: string, query: { after: number; limit: number }): Promise<Response> {
    const port = this.runEvents;
    if (port === null) fail("unavailable");
    this.#user(request, userId);
    let view: PersonalTaskView;
    try { view = await this.service.task(userId, taskId); }
    catch (error) {
      if (ownErrorCode(error, PersonalControlError.prototype) !== "NOT_FOUND") throw error;
      return fail("not_found");
    }
    this.#user(request, userId);
    const forbidden = Response.json({ error: "events_forbidden" }, { status: 403, headers: HEADERS });
    if (view.request.userId !== userId) return forbidden;
    if (!port.approvalActive(taskId)) return forbidden;
    const page = port.log.readPage(taskId, query.after, query.limit);
    if (page.expired) {
      const terminal = (TERMINAL_CODES as readonly string[]).includes(view.status);
      if (!terminal && query.after === 0) return Response.json({ events: [], next: null }, { status: 200, headers: HEADERS });
      return Response.json({ error: "events_expired" }, { status: 410, headers: HEADERS });
    }
    this.#user(request, userId);
    return Response.json({ events: page.events, next: page.next }, { status: 200, headers: HEADERS });
  }

  /**
   * Owner-only file download. Bytes are always an attachment with nosniff, so a stored page can never render under this origin;
   * a foreign task and an unreadable revision are the same 404 (decided by the service).
   */
  async #download(request: Request, userId: string, taskId: string, revisionId: string): Promise<Response> {
    const read = this.service.artifactDownload?.bind(this.service);
    if (read === undefined) return fail("unavailable");
    this.#user(request, userId);
    let file: PersonalArtifactDownload;
    try { file = await read(userId, taskId, revisionId); }
    finally { this.#user(request, userId); }
    const mediaType = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/.test(file.mediaType) ? file.mediaType : "application/octet-stream";
    // ASCII fallback for old clients plus the RFC 5987 form for the real (possibly Chinese) name.
    const fallback = file.name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "artifact";
    const encoded = encodeURIComponent(file.name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200)).replace(/['()*]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
    return new Response(file.bytes, { status: 200, headers: { ...HEADERS, "content-type": mediaType, "content-length": String(file.bytes.byteLength),
      "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}` } });
  }

  /** The standing-approval port of the service, or unavailable: a service without it (an older wiring) fails closed, never guesses. */
  #standing(): StandingHttpPort {
    const port = this.service as PersonalHttpService & Partial<StandingHttpPort>;
    if (typeof port.standingApprovals !== "function" || typeof port.setStandingApproval !== "function"
      || typeof port.revokeStandingApproval !== "function" || typeof port.setStandingApprovalExpiry !== "function") fail("unavailable");
    return port as StandingHttpPort;
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (![...PLUGIN_HTTP_PREFIXES, ACCOUNTS, SESSIONS, TASKS, AGENTS, AGENT_ENTRIES, MODELS, AGENT_GRANTS, SCHEDULES, TEAMS, LOOPS, MCP_SERVERS, MEMORY, STANDING, TWIN, TWIN_INSTANCES_PREFIX].some(prefix => url.pathname === prefix || url.pathname.startsWith(prefix + "/"))) return null;
    try {
      const selected = route(url.pathname, request.method);
      const userId = this.#user(request); // Authenticate before acquiring/reading any body stream.
      const { limit, filter, teamId } = listQuery(url, selected);
      const body = request.method === "GET" ? undefined : await this.#body(request, selected, userId);
      const taskSchema = taskWithStanding.refine(value => value.request.userId === userId
        && (!("id" in selected) || value.request.requestId === selected.id));
      const sessionSchema = personalAuthSessionSchema.refine(value => !("id" in selected) || value.sessionId === selected.id);
      const reply = <T>(effect: () => Promise<T>, schema: z.ZodType<T>, status = 200) => this.#reply(request, userId, effect, schema, status);
      switch (selected.kind) {
        case "twinInstances": if(!this.twinInstances)return fail("unavailable");return await handleTwinInstanceRoute(selected,userId,body,this.twinInstances,input,reply);
        case "twinConfig": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.config(userId), twinConfigView.nullable());
        case "twinStatus": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.status(userId), twinStatusView);
        case "twinCatalog": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.catalog(userId), twinCatalogView);
        case "twinSaveConfig": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.saveConfig(userId, input(twinConfigInput, body)), twinConfigView);
        case "twinSearch": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.search(userId, input(twinSearchInput, body).query), twinCandidates);
        case "twinSelectGroups": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.selectGroups(userId, input(twinSelectionInput, body).candidateIds), z.array(twinGroupView).max(500));
        case "twinGroups": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.groups(userId), z.array(twinGroupView).max(500));
        case "twinUpdateGroup": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.updateGroup(userId, selected.id, input(twinGroupPatch, body)), twinGroupView);
        case "twinSharePlan": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.sharePlan(userId, selected.id, input(twinShareRequest, body)), twinSharePlanView);
        case "twinShareConfirm": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.confirmShare(userId, selected.id, input(twinShareConfirm, body)), twinGroupView);
        case "twinDrafts": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.drafts(userId), z.array(twinDraftView).max(200));
        case "twinDecide": if (!this.twin) return fail("unavailable"); return await reply(() => this.twin!.decide(userId, selected.id, input(twinDecisionInput, body)), twinDraftView);
        case "plugins":
          if (this.plugins === null) return fail("unavailable");
          return await handlePluginRoute(selected, userId, body, this.plugins, input, reply);
        case "accounts": return await reply(() => this.service.accounts(userId), personalAccountsSchema);
        case "authorize":
          input(personalEmptySchema, body);
          return await reply(() => this.service.authorize(userId, selected.provider), sessionSchema.refine(value => value.provider === selected.provider), 201);
        case "check":
          input(personalEmptySchema, body);
          return await reply(() => this.service.check(userId, selected.provider), personalAccountSchema.refine(value => value.provider === selected.provider));
        case "revoke": return await reply(() => this.service.revoke(userId, selected.provider), personalAccountSchema.refine(value => value.provider === selected.provider));
        case "authSession": return await reply(() => this.service.authSession(userId, selected.id), sessionSchema);
        case "callback": {
          const data = input(personalCallbackSchema, body);
          // This string is never logged, fetched or treated as proof of auth by HTTP.
          return await reply(() => this.service.callback(userId, selected.id, data.callbackUrl), sessionSchema);
        }
        case "cancelAuth": return await reply(() => this.service.cancelAuth(userId, selected.id), z.void(), 204);
        case "createTask": {
          const data = input(personalTaskCreateSchema, body);
          return await reply(() => this.service.createTask(userId, data), taskSchema, 201);
        }
        case "tasks": return await reply(() => teamId !== undefined ? this.service.tasks(userId, limit, filter, teamId) : filter === undefined ? this.service.tasks(userId, limit) : this.service.tasks(userId, limit, filter), z.array(taskSchema).max(limit));
        case "taskSummary": return await reply(() => this.service.taskSummary(userId), personalTaskSummarySchema);
        case "agents": return await reply(async () => { if (this.agents === null) throw new Error("agents unavailable"); return cappedAgents(this.agents(userId), userId); }, personalAgentsSchema);
        case "models": {
          if (this.models === null) return fail("unavailable");
          return accountJson(200, { models: this.models(userId) });
        }
        case "agentGrants": return await reply(async () => {
          if (this.ownedAgentGrants === null) throw new Error("grants unavailable");
          // An Agent the caller does not own looks exactly like a missing one.
          const groups = this.ownedAgentGrants(userId, selected.agentId);
          if (groups === null) return fail("not_found");
          return { groups };
        }, personalAgentGrantsSchema);
        case "agentRecord": return await reply(async () => {
          if (this.ownedAgentRecord === null) throw new Error("record unavailable");
          // An Agent the caller does not own looks exactly like a missing one.
          const record = this.ownedAgentRecord(userId, selected.agentId);
          if (record === null) return fail("not_found");
          return record;
        }, personalAgentRecordSchema);
        case "attention": {
          const target = { ...(selected.agentId === undefined ? {} : { agentId: selected.agentId }), ...(selected.scheduleId === undefined ? {} : { scheduleId: selected.scheduleId }) };
          if (!selected.write) {
            const read = this.service.attentionPolicy?.bind(this.service);
            if (read === undefined) return fail("unavailable");
            return await reply(() => read(userId, target), personalAttentionSchema);
          }
          const write = this.service.setAttentionPolicy?.bind(this.service);
          if (write === undefined) return fail("unavailable");
          const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
          const data = input(z.object({
            expectedRevision: z.number().int().min(0).optional(),
            quietHours: z.object({ start: clock, end: clock, timezone: z.string().min(1).max(64).optional() }).strict().nullable().optional(),
            repeatSuppression: z.object({ enabled: z.boolean(), windowHours: z.number().int().min(1).max(168) }).strict().optional(),
            mergeWindow: z.object({ enabled: z.boolean(), windowMinutes: z.number().int().min(1).max(120) }).strict().optional(),
            inherit: z.array(z.enum(["quietHours", "repeatSuppression", "mergeWindow"])).max(3).optional(),
          }).strict(), body);
          return await reply(() => write(userId, target, data), personalAttentionSchema);
        }
        case "agentGrantsQuery": {
          const refs = grantsRefs(url);
          return await reply(async () => {
            if (this.agentGrantsFor === null) throw new Error("grants unavailable");
            return this.agentGrantsFor(userId, refs);
          }, personalAgentGrantsQuerySchema);
        }
        case "agentEntries": {
          const list = this.service.mcpEntriesVisibleTo?.bind(this.service);
          if (list === undefined) return fail("unavailable");
          return await reply(async () => list(userId), z.array(mcpEntryViewSchema).max(1000));
        }
        case "agentEntry": {
          if (request.method === "PUT") {
            const publish = this.service.publishMcpEntry?.bind(this.service);
            if (publish === undefined) return fail("unavailable");
            const entryBody = input(z.object({
              expectedRevision: z.number().int().positive(),
              audience: z.enum(["granted", "registered", "public"]),
              anonymousExecution: z.boolean().optional(),
              knowledge: z.array(z.string().trim().min(1).max(512)).max(64).optional(),
              capabilities: z.object({
                plugins: z.array(z.object({ pluginId: z.string().min(1).max(128), level: z.enum(["read", "write", "high"]) }).strict()).max(64).default([]),
                mcp: z.array(z.object({
                  serverId: z.string().min(1).max(128),
                  tools: z.array(z.object({ name: z.string().min(1).max(200), level: z.enum(["read", "write", "high"]) }).strict()).min(1).max(200),
                }).strict()).max(32).default([]),
              }).strict(),
            }).strict(), body);
            return await reply(() => publish(userId, {
              agentId: selected.agentId, agentRevision: entryBody.expectedRevision, audience: entryBody.audience,
              anonymousExecution: entryBody.anonymousExecution ?? false, capabilities: entryBody.capabilities,
              knowledge: entryBody.knowledge ?? [],
            }), mcpEntryViewSchema);
          }
          const unpublish = this.service.unpublishMcpEntry?.bind(this.service);
          if (unpublish === undefined) return fail("unavailable");
          const deleteBody = input(z.object({ expectedRevision: z.number().int().positive() }).strict(), body);
          return await reply(async () => unpublish(userId, selected.agentId, deleteBody.expectedRevision), mcpEntryViewSchema);
        }
        case "mcpServers": {
          const list = this.service.listMcpServers?.bind(this.service);
          if (list === undefined) return fail("unavailable");
          return await reply(async () => ({ servers: list(userId) }), mcpServersSchema);
        }
        case "mcpServerAdd": {
          const add = this.service.addMcpServer?.bind(this.service);
          if (add === undefined) return fail("unavailable");
          const data = input(mcpServerAddSchema, body);
          return await reply(async () => {
            await assertMcpEndpoint(data.url, data.allowPrivate === true);
            add(userId, data);
            return { serverId: data.serverId, label: data.label, readOnly: data.readOnly };
          }, z.object({ serverId: z.string(), label: z.string(), readOnly: z.boolean() }).strict());
        }
        case "mcpServerRemove": {
          const remove = this.service.removeMcpServer?.bind(this.service);
          if (remove === undefined) return fail("unavailable");
          return await reply(async () => { remove(userId, selected.id); return { serverId: selected.id, removed: true }; }, mcpServerRemovedSchema);
        }
        case "mcpServerTest": {
          const test = this.service.testMcpServer?.bind(this.service);
          if (test === undefined) return fail("unavailable");
          return await reply(() => test(userId, selected.id), mcpServerTestSchema);
        }
        case "loops": {
          const list = this.service.listLoops?.bind(this.service);
          if (list === undefined) return fail("unavailable");
          return await reply(async () => ({ loops: list(userId) }), personalLoopsSchema);
        }
        case "loopAction": {
          const control = this.service.controlLoop?.bind(this.service);
          if (control === undefined) return fail("unavailable");
          const data = input(loopActionBodySchema, body);
          return await reply(() => control(userId, selected.id, data.expectedRevision, selected.action), personalLoopViewSchema);
        }
        case "memoryList": case "memoryGet": case "memoryMetrics": case "memoryRemember": case "memoryAction": case "memorySkills": case "memorySkillAction": case "memoryDreamReport": case "memoryDreamNow": {
          const memory = this.service.personalMemoryService?.() ?? null;
          if (memory === null) return fail("unavailable");
          const agentId = selected.kind === "memoryList" ? memoryQuery(url).agentId : selected.agentId;
          // P2-3: the pseudo Agent `_person` addresses the account's cross-Agent layer (no Agent of that name can exist).
          const person = agentId === PERSON_STORE_DIR;
          const scope = { accountId: userId, agentId, ...(person ? { layer: "person" as const } : {}) };
          // Memory is keyed by a name the caller chose: only an Agent the caller can use may open (and so create) a store.
          if (!person && (this.agents === null || !this.agents(userId).some(agent => agent.agentId === scope.agentId))) return fail("not_found");
          switch (selected.kind) {
            case "memoryDreamReport": if (person) return fail("not_found"); return await reply(async () => this.#memoryCall(() => memory.dreamReport(scope)), dreamReportSchema);
            case "memoryDreamNow": {
              if (person) return fail("not_found");
              input(memoryActionBodySchema, body);
              return await reply(async () => this.#memoryCall(() => memory.dreamNow(scope)), dreamNowSchema, 202);
            }
            case "memorySkills": if (person) return fail("not_found"); return await reply(async () => this.#memoryCall(() => memory.skillCandidates(scope)), memorySkillCandidatesSchema);
            case "memorySkillAction": {
              if (person) return fail("not_found");
              input(memoryActionBodySchema, body);
              const id = selected.candidateId;
              if (selected.action === "promote") return await reply(async () => this.#memoryCall(() => memory.promoteSkillCandidate(scope, id)), memorySkillPromotedSchema);
              if (selected.action === "revert") return await reply(async () => this.#memoryCall(() => memory.revertSkillRevision(scope, id)), memorySkillRevertedSchema);
              return await reply(async () => this.#memoryCall(() => memory.dismissSkillCandidate(scope, id)), memorySkillDismissedSchema);
            }
            case "memoryList": { const query = memoryQuery(url); return await reply(async () => this.#memoryCall(() => memory.list(scope, { status: query.status })), memoryListSchema); }
            case "memoryMetrics": return await reply(async () => this.#memoryCall(() => memory.metrics(scope)), memoryMetricsSchema);
            case "memoryGet": return await reply(async () => this.#memoryCall(() => memory.get(scope, selected.candidateId)), memoryDetailSchema);
            case "memoryRemember": {
              const data = input(memoryRememberBodySchema, body);
              return await reply(async () => this.#memoryCall(() => memory.remember(scope, data)), memoryRememberedSchema, 201);
            }
            case "memoryAction": {
              const data = input(memoryActionBodySchema, body);
              const id = selected.candidateId;
              if ((selected.action === "retire" || selected.action === "forget") && data.expectedRevision === undefined) return fail("invalid_request");
              switch (selected.action) {
                case "retire": return await reply(async () => this.#memoryCall(() => memory.retire(scope, id, data.expectedRevision)), memoryReceiptSchema);
                case "restore": return await reply(async () => this.#memoryCall(() => memory.restore(scope, id)), memoryReceiptSchema);
                case "confirm": return await reply(async () => this.#memoryCall(() => memory.confirm(scope, id, {
                  ...(data.use === undefined ? {} : { use: data.use }), ...(data.expectedRevision === undefined ? {} : { expectedRevision: data.expectedRevision }),
                })), memoryReceiptSchema);
                case "forget": return await reply(async () => this.#memoryCall(() => memory.forget(scope, id, data.expectedRevision)), memoryForgetSchema);
              }
            }
          }
        }
        case "teamLimits": {
          const read = this.service.teamLimits?.bind(this.service);
          if (read === undefined) return fail("unavailable");
          return await reply(async () => read(), personalTeamLimitsSchema);
        }
        case "teamCheck": {
          const read = this.service.checkTeam?.bind(this.service);
          if (read === undefined) return fail("unavailable");
          return await reply(() => read(userId, selected.id), personalTeamCheckSchema);
        }
        case "teamPreview": {
          const read = this.service.previewTeam?.bind(this.service);
          if (read === undefined) return fail("unavailable");
          const revision = previewRevision(url);
          return await reply(() => read(userId, selected.id, revision), personalTeamPreviewSchema);
        }
        case "scheduleCreate": {
          const data = input(personalScheduleCreateSchema, body);
          const port = this.#schedules();
          if (!port.create) fail("unavailable");
          return await reply(async () => this.#named([this.#scheduleCall(() => port.create!(userId, data))], userId)[0]!, personalScheduleDetailSchema, 201);
        }
        case "schedules": return await reply(async () => ({ schedules: this.#named(this.#schedules().list(userId), userId) }), personalSchedulesSchema);
        case "scheduleDetail": return await reply(async () => this.#named([this.#scheduleCall(() => this.#schedules().get(userId, selected.id))], userId)[0]!, personalScheduleDetailSchema.refine(value => value.scheduleId === selected.id));
        case "scheduleUpdate": {
          const data = input(personalScheduleUpdateSchema, body);
          return await reply(async () => this.#named([this.#scheduleCall(() => this.#schedules().update(userId, selected.id, data))], userId)[0]!, personalScheduleDetailSchema.refine(value => value.scheduleId === selected.id));
        }
        case "scheduleRuns": {
          const limit = runsQuery(url);
          return await reply(async () => ({ runs: this.#scheduleCall(() => this.#schedules().runs(userId, selected.id, limit)) }), personalScheduleRunsSchema);
        }
        case "scheduleAction": {
          const data = input(personalResumeSchema, body);
          if (selected.action === "delete") return await reply(async () => { this.#scheduleCall(() => this.#schedules().act(userId, selected.id, "delete", data.expectedRevision)); }, z.void(), 204);
          return await reply(async () => this.#named([this.#scheduleCall(() => this.#schedules().act(userId, selected.id, selected.action, data.expectedRevision))], userId)[0]!, personalScheduleSchema.refine(value => value.scheduleId === selected.id));
        }
        case "task": return await reply(() => this.service.task(userId, selected.id), taskSchema);
        case "taskTrace": {
          const page = traceQuery(url);
          return await reply(() => this.service.trace(userId, selected.id, page), personalTraceSchema.refine(value => value.taskId === selected.id));
        }
        case "taskCollaboration": {
          const read = this.service.collaboration?.bind(this.service);
          if (read === undefined) return fail("unavailable");
          return await reply(() => read(userId, selected.id), personalCollaborationDetailSchema);
        }
        case "taskArtifact": return await this.#download(request, userId, selected.id, selected.revisionId);
        case "taskEvents": {
          const query = eventsQuery(url);
          return await this.#eventsPage(request, userId, selected.id, query);
        }
        case "resumeTask": {
          const data = input(personalResumeSchema, body);
          return await reply(() => this.service.resumeTask(userId, selected.id, data.expectedRevision), taskSchema);
        }
        case "replyTask": {
          const data = input(personalReplySchema, body);
          return await reply(() => this.service.replyTask(userId, selected.id, data.expectedRevision, data.message), taskSchema);
        }
        case "decideApproval": {
          const data = input(personalStandingDecisionSchema, body);
          const service = this.service as PersonalHttpService & { decideApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject" | "approve_always"): Promise<PersonalTaskView> };
          return await reply(() => service.decideApproval(userId, selected.id, selected.approvalId, data.expectedRevision, data.decision), taskSchema);
        }
        case "standingList": {
          const port = this.#standing();
          return await reply(async () => port.standingApprovals(userId), z.array(standingViewSchema).max(200));
        }
        case "standingSet": {
          const port = this.#standing();
          const data = input(standingSetSchema, body);
          return await reply(async () => port.setStandingApproval(userId, data), standingViewSchema, 201);
        }
        case "standingRevoke": {
          const port = this.#standing();
          return await reply(async () => { if (!port.revokeStandingApproval(userId, selected.id)) fail("not_found"); }, z.void(), 204);
        }
        case "standingExpiry": {
          const port = this.#standing();
          const data = input(standingExpirySchema, body);
          return await reply(async () => { if (!port.setStandingApprovalExpiry(userId, selected.id, data.expiresAt)) fail("not_found"); }, z.void(), 204);
        }
        case "publishState": return await reply(() => this.service.channelPublishState(userId, selected.id), personalPublishStateSchema);
        case "publishTask": {
          const data = input(personalPublishBodySchema, body);
          return await reply(() => this.service.publishChannelResult(userId, selected.id, data), personalPublishStateSchema);
        }
        case "cancelTask":
          input(personalEmptySchema, body);
          return await reply(() => this.service.cancelTask(userId, selected.id), z.void(), 204);
      }
    } catch (error) { return failure(error); }
  }
}
