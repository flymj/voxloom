import { scheduleDestinationViewSchema } from "./schedule-store.ts";
import {
  WATCH_MODES,
  WATCH_STATUSES,
  WATCH_TITLE_MAX,
  watchCadenceSchema,
  watchConditionSchema,
  watchOnWakeSchema,
  watchProbeSchema,
} from "./watch-store.ts";
import { pluginAwarenessSchema } from "../../skills/plugin-skills.ts";
import { z } from "zod";
import { agentCreateObjectSchema } from "../../domain.ts";
import { MCP_SERVER_ID_PATTERN } from "../../config/settings.ts";
import { connectedAccountAwarenessSchema } from "./account-awareness.ts";
import { dingTalkMessageArgsSchema, dingTalkMessageStatusArgsSchema, dingTalkMessageResultSchema, type DingTalkMessageOperation } from './dingtalk-message-protocol.ts';

export const SCHEDULE_OPERATIONS = ["schedule_create", "schedule_list", "schedule_get", "schedule_update", "schedule_pause", "schedule_resume", "schedule_delete", "schedule_history", "run_in_background"] as const;
export type ScheduleOperation = (typeof SCHEDULE_OPERATIONS)[number];
export const WATCH_OPERATIONS = ["watch_create", "watch_list", "watch_get", "watch_cancel", "watch_resolve"] as const;
export type WatchOperation = (typeof WATCH_OPERATIONS)[number];
export const MCP_OPERATIONS = ["mcp_list", "mcp_tools"] as const;
export type McpOperation = (typeof MCP_OPERATIONS)[number];
export const TWIN_CONTEXT_OPERATION = "twin_context" as const;
/** Agent-callable personal memory (search / read / note) on the run's own store; granted only when the run has a bound memory store. */
export const MEMORY_OPERATIONS = ["memory_search", "memory_get", "memory_note"] as const;
/** G4: an Agent shares a file of its own into the room of the group turn it is running (group runs only; the owner approves each one). */
export const GROUP_FILE_OPERATIONS = ["group_share"] as const;
export type MemoryOperation = (typeof MEMORY_OPERATIONS)[number];
/** A delegated caller without an isolated L1 notebook (another Agent, a digital-twin group run) may not plant memory into L2. */
export const MEMORY_NOTE_REFUSED_PROVIDERS: readonly string[] = ["agent", "digital_twin"];
export type SelfOperation = "describe" | "send_owner_message" | typeof TWIN_CONTEXT_OPERATION | MemoryOperation | typeof GROUP_FILE_OPERATIONS[number] | "update_config" | "propose_create_agent" | "propose_delete_agent" | ScheduleOperation | WatchOperation | McpOperation | DingTalkMessageOperation;
export interface SelfExecutionPort {
  invoke(operation: SelfOperation, args: Record<string, unknown>, context: {
    signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}

export const SELF_ERROR_CODES = [
  'self_channel_unavailable', 'self_channel_conflict', 'self_channel_limit', 'self_channel_private_result',
  "self_invalid_input", "self_not_owner", "self_scheduled_run", "self_delegated_run", "self_stale_revision", "self_model_unavailable", "self_thinking_unsupported",
  // Personal memory operations: no bound store for this run, a per-run call budget, an id that is not a visible entry.
  "self_memory_unavailable", "self_memory_budget", "self_memory_not_found",
  // group_share (group runs only): not a group run, a path outside the Agent's working directories, a file that is not there, one the group would not take, the owner said no.
  "self_share_not_group", "self_share_source_denied", "self_share_not_found", "self_share_too_large", "self_share_unavailable",
  "self_destination_unsupported", "self_schedule_forbidden", "self_schedule_not_found", "self_unavailable", "self_schedule_limit",
  "self_watch_not_found", "self_watch_limit", "self_watch_not_active", "self_watch_probe_forbidden",
  "self_mcp_server_unknown", "self_mcp_not_authenticated", "self_mcp_upstream_unavailable", "self_cancelled", "self_timed_out", "self_failed",
  // host_skills.install refusals with a reason the model can act on (fixed codes; never the cause text, a path or a URL).
  "self_skill_source_denied", "self_skill_source_unreachable", "self_skill_ref_not_found", "self_skill_invalid", "self_skill_exists", "self_skill_path_not_found", "self_skill_too_large",
  // voxloom_admin eligibility refusals (admin-protocol.ts `adminRefusal`), surfaced in describe / the 关于你自己 section.
  "admin_scheduled_run", "admin_delegated_run", "admin_not_account_owner", "admin_shared_group_run", "admin_rehearsal", "admin_unavailable", "admin_not_operator",
  // Lifecycle is proposal-only on the chat door: create/delete must go through owner approval.
  "admin_lifecycle_proposal_required",
] as const;
/** The link transports fixed codes only; these preserve the closed destination reason set without arbitrary error data. */
export const SELF_DESTINATION_LINK_CODES = ["self_destination_unsupported_no_conversation_source", "self_destination_unsupported_scheduled_run", "self_destination_unsupported_legacy_source"] as const;
export type SelfErrorCode = (typeof SELF_ERROR_CODES)[number];

/** Fixed codes only: never attach causes, paths or identifiers. */
export class SelfExecutionError extends Error {
  constructor(readonly code: SelfErrorCode, readonly details?: { current_revision?: number; reason?: "no_conversation_source" | "scheduled_run" | "legacy_source" | "not_shared_identity_owner" | "source_audience_changed"; supported?: ("task_page" | "conversation" | "initiator" | "agent_thread")[] }) { super(code); this.name = "SelfExecutionError"; }
}

/** How a Change the model proposed ended: the owner's decision, or its expiry / cancellation. */
export const CHANGE_DECIDED_STATUSES = ["applied", "rejected", "expired", "stale", "failed", "cancelled"] as const;
export type ChangeDecidedStatus = typeof CHANGE_DECIDED_STATUSES[number];
/** Host-fixed text for each ending; never model- or user-supplied. */
export const CHANGE_DECIDED_MESSAGES: Record<ChangeDecidedStatus, string> = {
  applied: "所有者已确认，变更已写入，对之后的运行生效。",
  rejected: "所有者拒绝了这项变更，未做任何修改。不要重复提交；需要时请先问清所有者想要什么。",
  expired: "这项变更在确认前已过期，未做任何修改。需要时重新提出，并先说明为什么需要它。",
  stale: "确认时目标已被修改，变更未写入。请读取当前状态后重新提出。",
  failed: "所有者已确认，但执行失败，未写入。",
  cancelled: "任务已取消，这项变更未写入。",
};

export const ownerMessageArgsSchema = z.object({ text: z.string().min(1).max(16000).refine(s => s.trim().length > 0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)), idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).strict();
export const ownerMessageResultSchema = z.object({ status: z.enum(["accepted", "unknown", "failed"]), reason: z.string().max(128).optional() }).strict();
export const selfDescribeArgsSchema = z.object({}).strict();

/** Lifecycle proposals: any local Agent may propose; only the owner's approval creates or deletes. */
export const proposeCreateAgentArgsSchema = z.object({
  name: z.string().trim().min(1).max(80),
  instructions: z.string().max(64_000).optional(),
  serviceProfile: z.record(z.string(), z.unknown()).optional(),
  modelId: z.string().trim().min(1).max(200).optional(),
  limits: z.object({
    maxConcurrentTasks: z.number().int().min(1).max(8),
    maxChildAgentsPerTask: z.number().int().min(0).max(8),
    maxTaskRuntimeSeconds: z.number().int().min(60).max(7200),
    maxChildRuntimeSeconds: z.number().int().min(60).max(7200),
    maxToolCallsPerTask: z.number().int().min(10).max(2000),
  }).partial().optional(),
  workspaceRoot: z.string().min(1).max(400).optional(),
  /** Opaque: a machine name the application listed. The engine stores and shows it, never interprets it. */
  placement: z.string().trim().min(1).max(80).refine(value => !/[\u0000-\u001f\u007f-\u009f]/u.test(value)).optional(),
}).strict();
export const proposeDeleteAgentArgsSchema = z.object({
  ref: z.string().min(3).max(200),
  reason: z.string().trim().min(1).max(2000),
}).strict();
export const lifecycleProposalResultSchema = z.union([
  z.object({ state: z.literal("pending"), expiresAt: z.number() }).strict(),
  /** The proposing call waits for the owner, so this is what it normally gets: the decision, or the ending that replaced it. */
  z.object({ state: z.enum(CHANGE_DECIDED_STATUSES), message: z.string().max(400) }).strict(),
]);
/** Only these Agent fields may be changed by the Agent itself; every other key is rejected. */
export const SELF_CONFIG_KEYS = ["displayName", "serviceProfile", "instructions", "modelId", "backupModelId", "thinkingEffort", "knowloomKbs", "mcpServers"] as const;
export const selfConfigPatchSchema = agentCreateObjectSchema
  .pick({ displayName: true, serviceProfile: true, instructions: true, modelId: true, backupModelId: true, thinkingEffort: true, knowloomKbs: true, mcpServers: true })
  .partial().strict()
  .refine(value => Object.values(value).some(entry => entry !== undefined), "empty_patch");
export const selfUpdateConfigArgsSchema = z.object({
  expected_revision: z.number().int().positive(),
  patch: selfConfigPatchSchema,
}).strict();
export type SelfConfigPatch = z.output<typeof selfConfigPatchSchema>;
const scheduleId = z.string().uuid();
const expectedRevision = z.number().int().positive();
const scheduleTiming = z.preprocess((raw) => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  // Strict tool transports encode omitted optional properties as null.
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== null));
}, routineScheduleDefinitionSchema.refine(
  (value) => value.kind !== "interval" || value.everySeconds >= SCHEDULE_MIN_INTERVAL_SECONDS,
  { path: ["everySeconds"], message: `at least ${SCHEDULE_MIN_INTERVAL_SECONDS} seconds` },
));
export const scheduleCreateArgsSchema = z.object({
  message: z.string().min(1).max(8_192),
  schedule: scheduleTiming,
  destination: z.enum(["task_page", "conversation", "initiator", "agent_thread"]).optional(),
}).strict();
export const scheduleUpdateArgsSchema = z.object({
  schedule_id: scheduleId, expected_revision: expectedRevision,
  patch: z.object({
    message: z.string().min(1).max(8_192).optional(), schedule: scheduleTiming.optional(),
    destination: z.enum(["task_page", "conversation", "initiator", "agent_thread"]).optional(),
  }).strict().refine(value => Object.values(value).some(entry => entry !== undefined), "empty_patch"),
}).strict();
export const scheduleRevisionArgsSchema = z.object({ schedule_id: scheduleId, expected_revision: expectedRevision }).strict();
export const scheduleGetArgsSchema = z.object({ schedule_id: scheduleId }).strict();
export const scheduleHistoryArgsSchema = z.object({ schedule_id: scheduleId, limit: z.number().int().min(1).max(20).optional() }).strict();
export const runInBackgroundArgsSchema = z.object({
  mission: z.string().min(1).max(8_192),
  report_to: z.enum(["conversation", "initiator", "task_page", "agent_thread"]).optional(),
}).strict();
const watchId = z.string().uuid();
export const watchCreateArgsSchema = z.object({
  title: z.string().trim().min(1).max(WATCH_TITLE_MAX),
  probe: watchProbeSchema,
  condition: watchConditionSchema.optional(),
  cadence: watchCadenceSchema.partial().optional(),
  on_wake: watchOnWakeSchema,
  destination: z.enum(["task_page", "conversation", "initiator", "agent_thread"]).optional(),
  enable_wake_webhook: z.boolean().optional(),
}).strict();
export const watchListArgsSchema = z.object({
  status: z.enum(["active", "all"]).optional(),
}).strict();
export const watchGetArgsSchema = z.object({ watch_id: watchId }).strict();
export const watchCancelArgsSchema = z.object({ watch_id: watchId }).strict();
export const watchResolveArgsSchema = z.object({
  watch_id: watchId,
  outcome: z.enum(["done", "continue"]),
  next_delay_seconds: z.number().int().min(10).max(3_600).optional(),
  summary: z.string().max(400).optional(),
}).strict();
export const twinContextArgsSchema = z.object({
  twin_id: z.string().uuid().optional(), group_id: z.string().uuid().optional(),
  since: z.string().min(20).max(40).optional(), limit: z.number().int().min(1).max(100).optional(),
}).strict();
export const TWIN_CONTEXT_RESULT_MAX_BYTES = 48 * 1024;
export const twinContextResultSchema = z.object({
  twins: z.array(z.object({
    twin_id: z.string().max(64), name: z.string().max(400), enabled: z.boolean(),
    groups: z.array(z.object({ group_id: z.string().max(64), name: z.string().max(400), enabled: z.boolean(), messages: z.number().int().min(0) }).strict()).max(256),
  }).strict()).max(64),
  messages: z.array(z.object({
    twin_id: z.string().max(64), group_id: z.string().max(64), group_name: z.string().max(400), message_id: z.string().max(400),
    sender_id: z.string().max(200), sender_name: z.string().max(200).nullable(), text: z.string().max(1000), at: z.string().max(40).nullable(),
  }).strict()).max(100),
  truncated: z.boolean(),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= TWIN_CONTEXT_RESULT_MAX_BYTES, "twin_context_result_too_large");
export const MEMORY_SEARCH_MAX_LIMIT = 20;
/** Other wordings of one search (`also`): how many, and how long each may be. */
export const MEMORY_SEARCH_ALSO_MAX = 6;
export const MEMORY_SEARCH_ALSO_MAX_CHARS = 200;
export const MEMORY_GET_MAX_CHARS = 8_000;
export const MEMORY_NOTE_MAX_CHARS = 1_000;
export const memorySearchArgsSchema = z.object({ query: z.string().min(1).max(2_000), also: z.array(z.string().min(1).max(MEMORY_SEARCH_ALSO_MAX_CHARS)).max(MEMORY_SEARCH_ALSO_MAX).optional(), limit: z.number().int().min(1).max(MEMORY_SEARCH_MAX_LIMIT).optional() }).strict();
export const memoryGetArgsSchema = z.object({ id: z.string().min(1).max(128) }).strict();
/** `pin`: in a group run, propose the text to the room as a pin instead of noting it (a person must confirm); refused elsewhere. `seqs`: in a group run, the transcript positions (`#12`) the note rests on; the host checks them against the window the run was given. Ignored elsewhere. */
export const MEMORY_NOTE_SEQS_MAX = 20;
export const MEMORY_NOTE_KINDS = ["fact", "preference", "decision", "procedure"] as const;
export type MemoryNoteKind = (typeof MEMORY_NOTE_KINDS)[number];
export const memoryNoteArgsSchema = z.object({ text: z.string().min(1).max(MEMORY_NOTE_MAX_CHARS), idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), kind: z.enum(MEMORY_NOTE_KINDS).optional(), seqs: z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).max(MEMORY_NOTE_SEQS_MAX).optional(), pin: z.boolean().optional() }).strict();
/**
 * `group_share` (group runs only): put a file of this Agent into the room, attached to its reply of this turn. Exactly one of `path` (a file in the Agent's
 * working directories) or `artifact_id` (a revision this run published with agent_artifacts). The owner of the Agent must approve it (it can move files out
 * of their machine into a room with other people); the call waits for the decision and answers `shared` or `declined`.
 */
export const groupShareArgsSchema = z.object({
  path: z.string().min(1).max(1024).optional(), artifact_id: z.string().min(1).max(200).optional(), name: z.string().min(1).max(255).optional(),
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
}).strict().refine(value => (value.path === undefined) !== (value.artifact_id === undefined), { message: "exactly one of path and artifact_id" });
export const groupShareResultSchema = z.object({
  status: z.enum(["shared", "declined", "expired", "duplicate"]), name: z.string().max(255).optional(), media_type: z.string().max(128).optional(), size: z.number().int().min(0).optional(),
}).strict();
const memoryLayer = z.enum(["agent", "person", "group", "pins", "a2a"]);
export const MEMORY_RESULT_MAX_BYTES = 32 * 1024;
export const memorySearchResultSchema = z.object({
  results: z.array(z.object({
    id: z.string().max(128), short_code: z.string().max(32), kind: z.string().max(64), excerpt: z.string().max(800), layer: memoryLayer, updated_at: z.string().max(40),
  }).strict()).max(MEMORY_SEARCH_MAX_LIMIT),
  truncated: z.boolean().optional(),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= MEMORY_RESULT_MAX_BYTES, "memory_result_too_large");
export const memoryGetResultSchema = z.object({
  id: z.string().max(128), short_code: z.string().max(32), kind: z.string().max(64), layer: memoryLayer,
  content: z.string().max(MEMORY_GET_MAX_CHARS * 2), truncated: z.boolean(), updated_at: z.string().max(40),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= MEMORY_RESULT_MAX_BYTES, "memory_result_too_large");
export const memoryNoteResultSchema = z.object({
  status: z.enum(["noted", "duplicate", "rejected", "proposed"]), id: z.string().max(128).optional(), short_code: z.string().max(32).optional(), reason: z.string().max(64).optional(),
}).strict();
export const mcpToolsArgsSchema = z.object({ server_id: z.string().regex(MCP_SERVER_ID_PATTERN) }).strict();
export const selfInvocationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("send_owner_message"), args: ownerMessageArgsSchema }).strict(),
  z.object({ operation: z.literal("twin_context"), args: twinContextArgsSchema }).strict(),
  z.object({ operation: z.literal("memory_search"), args: memorySearchArgsSchema }).strict(),
  z.object({ operation: z.literal("memory_get"), args: memoryGetArgsSchema }).strict(),
  z.object({ operation: z.literal("group_share"), args: groupShareArgsSchema }).strict(),
  z.object({ operation: z.literal("memory_note"), args: memoryNoteArgsSchema }).strict(),
  z.object({ operation: z.literal('send_dingtalk_message'), args: dingTalkMessageArgsSchema }).strict(),
  z.object({ operation: z.literal('dingtalk_message_status'), args: dingTalkMessageStatusArgsSchema }).strict(),
  z.object({ operation: z.literal("schedule_create"), args: scheduleCreateArgsSchema }).strict(),
  z.object({ operation: z.literal("schedule_list"), args: z.object({}).strict() }).strict(),
  z.object({ operation: z.literal("schedule_get"), args: scheduleGetArgsSchema }).strict(),
  z.object({ operation: z.literal("schedule_update"), args: scheduleUpdateArgsSchema }).strict(),
  z.object({ operation: z.literal("schedule_pause"), args: scheduleRevisionArgsSchema }).strict(),
  z.object({ operation: z.literal("schedule_resume"), args: scheduleRevisionArgsSchema }).strict(),
  z.object({ operation: z.literal("schedule_delete"), args: scheduleRevisionArgsSchema }).strict(),
  z.object({ operation: z.literal("schedule_history"), args: scheduleHistoryArgsSchema }).strict(),
  z.object({ operation: z.literal("run_in_background"), args: runInBackgroundArgsSchema }).strict(),
  z.object({ operation: z.literal("watch_create"), args: watchCreateArgsSchema }).strict(),
  z.object({ operation: z.literal("watch_list"), args: watchListArgsSchema }).strict(),
  z.object({ operation: z.literal("watch_get"), args: watchGetArgsSchema }).strict(),
  z.object({ operation: z.literal("watch_cancel"), args: watchCancelArgsSchema }).strict(),
  z.object({ operation: z.literal("watch_resolve"), args: watchResolveArgsSchema }).strict(),
  z.object({ operation: z.literal("mcp_list"), args: selfDescribeArgsSchema }).strict(),
  z.object({ operation: z.literal("mcp_tools"), args: mcpToolsArgsSchema }).strict(),
  z.object({ operation: z.literal("describe"), args: selfDescribeArgsSchema }).strict(),
  z.object({ operation: z.literal("update_config"), args: selfUpdateConfigArgsSchema }).strict(),
  z.object({ operation: z.literal("propose_create_agent"), args: proposeCreateAgentArgsSchema }).strict(),
  z.object({ operation: z.literal("propose_delete_agent"), args: proposeDeleteAgentArgsSchema }).strict(),
]);

export const SELF_RESULT_MAX_BYTES = 16_384;
const short = z.string().max(400);
export const selfDescribeResultSchema = z.object({
  agent: z.object({
    display_name: short, agent_id: short, revision: z.number().int().min(1),
    ownership: z.enum(["owner", "shared"]), owner_display_name: short.nullable(),
    /** Present only after this run applied an update_config; the run itself stays on `revision`. */
    latest_revision: z.number().int().min(1).optional(),
  }).strict(),
  model: z.object({ model_id: short, thinking_effort: short.nullable() }).strict(),
  skills: z.object({ enabled: z.array(short).max(256), default_provider: z.boolean().nullable() }).strict(),
  connected_accounts: connectedAccountAwarenessSchema.optional(),
  plugins: pluginAwarenessSchema.optional(),
  host_environment: z.object({
    mode: z.enum(["host", "isolated"]),
    detected_tools: z.array(z.object({ id: short, cli: short }).strict()).max(32),
  }).strict().optional(),
  resources: z.object({
    knowledge_bases: z.number().int().min(0), knowledge_attached: z.boolean(), machines_available: z.boolean(),
    /** MCP servers in the owner's scope (knowledge-profile servers excluded); `mounted` = mounted on this Agent. Owner runs only. */
    mcp_servers: z.array(z.object({ id: short, label: short, read_only: z.boolean(), mounted: z.boolean() }).strict()).max(32).optional(),
  }).strict(),
  source: z.object({ provider: z.enum(["web", "dingtalk", "workbench", "routine", "agent", "a2a", "digital_twin", "mcp", "connector"]), schedule_destinations: z.array(z.enum(["task_page", "conversation", "initiator", "agent_thread"])).max(4).optional() }).strict(),
  available_operations: z.array(short).max(128),
  unavailable: z.array(z.object({ op: short, code: z.enum(SELF_ERROR_CODES) }).strict()).max(128),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= SELF_RESULT_MAX_BYTES, "self_result_too_large");
export const mcpListResultSchema = z.object({
  servers: z.array(z.object({ id: short, label: short, read_only: z.boolean(), credential_configured: z.boolean(), mounted: z.boolean() }).strict()).max(32),
}).strict();
export const MCP_TOOLS_RESULT_MAX = 80;
export const mcpToolsResultSchema = z.object({
  server: z.object({ id: short, label: short, read_only: z.boolean() }).strict(),
  /** read: runs freely; write: held for the user's DingTalk confirmation; denied: hidden, cannot be called. */
  tools: z.array(z.object({ name: short, tier: z.enum(["read", "write", "denied"]), description: z.string().max(200) }).strict()).max(MCP_TOOLS_RESULT_MAX),
  truncated: z.boolean(),
}).strict();
const selfUpdateConfigAppliedSchema = z.object({
  agent_revision: z.number().int().min(1),
  effective: z.literal("future_run"),
  changed: z.array(z.enum(SELF_CONFIG_KEYS)).min(1).max(SELF_CONFIG_KEYS.length),
}).strict();
/**
 * What the call that proposed a Change gets back once the owner decided it (or it ended without a decision). The proposing call
 * waits for this, so the model never works on what it does not have yet; it carries no approval handle.
 */
export const selfChangeDecidedSchema = z.object({
  status: z.enum(CHANGE_DECIDED_STATUSES),
  effective: z.literal("future_run"),
  /** Host-fixed text; never model- or user-supplied. */
  message: z.string().max(400),
  /** The Agent fields (or `skills`) the owner decided. */
  needs_approval: z.array(z.string().max(64)).min(1).max(16),
  /** The refusing tool's own code, when the confirmed call failed. */
  failure_code: z.string().max(64).optional(),
}).strict();
export type SelfChangeDecided = z.output<typeof selfChangeDecidedSchema>;
export const selfUpdateConfigResultSchema = z.union([selfUpdateConfigAppliedSchema, selfChangeDecidedSchema]);
const iso = z.string().min(20).max(40);
export const scheduleCreateResultSchema = z.object({
  schedule_id: scheduleId, next_run_at: iso.nullable(), summary: z.string().max(400), destination: scheduleDestinationViewSchema, revision: z.number().int().min(1),
}).strict();
export const scheduleStateResultSchema = z.object({ schedule_id: scheduleId, revision: z.number().int().min(1), enabled: z.boolean(), next_run_at: iso.nullable() }).strict();
export const scheduleListResultSchema = z.object({ schedules: z.array(z.object({
  schedule_id: scheduleId, revision: z.number().int().min(1), enabled: z.boolean(), summary: z.string().max(400), next_run_at: iso.nullable(), message: z.string().max(200), destination: scheduleDestinationViewSchema, last_delivery_outcome: z.string().max(128),
}).strict()).max(20) }).strict();
export const scheduleGetResultSchema = z.object({
  schedule_id: scheduleId, revision: z.number().int().min(1), enabled: z.boolean(),
  message: z.string().min(1).max(8_192), schedule: z.record(z.string(), z.unknown()), timezone: z.string().max(128),
  summary: z.string().max(400), next_run_at: iso.nullable(), destination: scheduleDestinationViewSchema,
}).strict();
export const scheduleHistoryResultSchema = z.object({ schedule_id: scheduleId, runs: z.array(z.object({
  scheduled_for: iso, outcome: z.enum(["pending", "created", "skipped"]), reason: z.string().max(64).nullable(), request_id: z.string().max(128).nullable(), delivery_outcome: z.string().max(128),
}).strict()).max(20) }).strict();
export const runInBackgroundResultSchema = z.object({
  schedule_id: scheduleId, starts_at: iso, report_to: scheduleDestinationViewSchema, note: z.string().max(400),
}).strict();
export const scheduleResultSchemas = {
  schedule_create: scheduleCreateResultSchema, schedule_list: scheduleListResultSchema, schedule_get: scheduleGetResultSchema, schedule_update: scheduleStateResultSchema, schedule_pause: scheduleStateResultSchema,
  schedule_resume: scheduleStateResultSchema, schedule_delete: scheduleStateResultSchema, schedule_history: scheduleHistoryResultSchema,
  run_in_background: runInBackgroundResultSchema,
} as const;
const watchSummaryRowSchema = z.object({
  watch_id: watchId,
  title: z.string().max(WATCH_TITLE_MAX),
  mode: z.enum(WATCH_MODES),
  status: z.enum(WATCH_STATUSES),
  checks_run: z.number().int().min(0),
  max_checks: z.number().int().min(1),
  last_probe_at: iso.nullable(),
  last_probe_summary: z.string().max(400).nullable(),
  last_error: z.string().max(300).nullable(),
  next_check_at: iso.nullable(),
  expires_at: iso,
  destination: scheduleDestinationViewSchema,
}).strict();
export const watchCreateResultSchema = z.object({
  watch_id: watchId,
  title: z.string().max(WATCH_TITLE_MAX),
  mode: z.enum(WATCH_MODES),
  status: z.enum(WATCH_STATUSES),
  next_check_at: iso.nullable(),
  expires_at: iso,
  destination: scheduleDestinationViewSchema,
  wake_path: z.string().max(256).optional(),
  note: z.string().max(400),
}).strict();
export const watchListResultSchema = z.object({ watches: z.array(watchSummaryRowSchema).max(20) }).strict();
export const watchGetResultSchema = watchSummaryRowSchema.extend({
  on_wake_message: z.string().max(8_192),
  created_at: iso,
}).strict();
export const watchCancelResultSchema = z.object({
  watch_id: watchId,
  status: z.enum(WATCH_STATUSES),
}).strict();
export const watchResolveResultSchema = z.object({
  watch_id: watchId,
  status: z.enum(WATCH_STATUSES),
  next_check_at: iso.nullable(),
}).strict();
export const watchResultSchemas = {
  watch_create: watchCreateResultSchema,
  watch_list: watchListResultSchema,
  watch_get: watchGetResultSchema,
  watch_cancel: watchCancelResultSchema,
  watch_resolve: watchResolveResultSchema,
} as const;
export const selfResultSchema = z.union([ownerMessageResultSchema, selfDescribeResultSchema, selfUpdateConfigResultSchema, lifecycleProposalResultSchema, mcpListResultSchema, mcpToolsResultSchema, scheduleCreateResultSchema, scheduleListResultSchema, scheduleGetResultSchema, scheduleStateResultSchema, scheduleHistoryResultSchema, runInBackgroundResultSchema, watchCreateResultSchema, watchListResultSchema, watchGetResultSchema, watchCancelResultSchema, watchResolveResultSchema, dingTalkMessageResultSchema, twinContextResultSchema, memorySearchResultSchema, memoryGetResultSchema, memoryNoteResultSchema, groupShareResultSchema]);
export type SelfUpdateConfigResult = z.output<typeof selfUpdateConfigAppliedSchema>;
export type SelfDescribeResult = z.output<typeof selfDescribeResultSchema>;

export type SkillsOperation = "info" | "list" | "install" | "enable";
export const SKILLS_OPERATIONS = ["info", "list", "install", "enable"] as const;
/** The Runtime's own host_skills.* tools, forwarded by the parent to the owner's worker. */
import { routineScheduleDefinitionSchema } from "../../automation/schedule.ts";
import { SCHEDULE_MIN_INTERVAL_SECONDS } from "./schedule-store.ts";
export interface SkillsExecutionPort {
  invoke(operation: SkillsOperation, args: Record<string, unknown>, context: {
    signal: AbortSignal; deadlineAt: number | null; runId: string; callId: string;
  }): Promise<Record<string, unknown>>;
}
export const SKILLS_RESULT_MAX_BYTES = 65_536;
export const skillsResultSchema = z.record(z.string(), z.unknown())
  .refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= SKILLS_RESULT_MAX_BYTES, "skills_result_too_large");
