import { executorModelConfigDigest, type ServedModels } from "./model-sync.ts";
import { llmGateway } from "@aerie/agent-core";
import { ownerMessageArgsSchema } from "../accounts/personal-tools/self-protocol.ts";
import { conversationFollowupSchema, followupRouteSchema, followupReceiptSchema, type ConversationFollowup, type FollowupReceipt, type FollowupRoute } from "../runtime/conversation-followups.ts";
import { ADMIN_LINK_CODES, ADMIN_RESULT_MAX_BYTES, adminOutcomeSchema, type AdminExecutionPort } from "../accounts/personal-tools/admin-protocol.ts";
import { TASK_CONNECTOR_ERROR_CODES, TASK_CONNECTOR_OPERATIONS, TaskConnectorToolError, taskConnectorArgsSchemas, taskConnectorResultSchema, type TaskConnectorToolPort } from "../task-connector/tool-protocol.ts";
import { A2A_INBOX_ERROR_CODES, A2A_INBOX_OPERATIONS, A2aInboxToolError, a2aInboxArgsSchemas, a2aInboxResultSchema, type A2aInboxToolPort } from "../accounts/personal-tools/a2a-inbox.ts";
import { IMAGEGEN_ERROR_CODES, IMAGEGEN_OPERATIONS, ImagegenCapabilityError, imagegenArgsSchemas, imagegenResultSchema, type ImagegenExecutionPort } from "../accounts/personal-tools/imagegen-protocol.ts";
import { AGENT_LOOP_OPERATIONS, LOOP_ERROR_CODES, LoopExecutionError, loopArgsSchemas, loopResultSchema, type LoopExecutionPort } from "../loops/protocol.ts";
import { executorWorkspaceScopeSchema, type ExecutorWorkspaceScope } from "./workspace-bindings.ts";
import { nativeCliStdinSchema } from "./native-cli-stdin.ts";
import { pluginSupportParamsSchema, pluginSupportResultSchema, pluginPrepareParamsSchema, pluginPrepareResultSchema, pluginCommandRequestSchema, pluginCommandResultSchema, pluginRunSnapshotSchema, type PluginRunSnapshot, type PluginResourceTransfer, type PluginPreparationFact } from "./plugin-contract.ts";
import { validatePluginPreparationReceipts, validatePluginResourceTransfers } from "./plugin-resources.ts";
/**
 * Parent (console-server) end of the executor link.
 *
 * Trust model
 * - The executor is the untrusted domain. It never sees an admissionRef. The server mints an opaque random
 *   `runRef` per dispatched run and keeps `runRef -> admissionRef` privately, per session. Every executor ->
 *   parent call carries `{runRef, ...}`; a runRef that was not dispatched on THIS session (unknown, another
 *   session, released, or a guessed value) is refused without touching the parent port.
 * - Errors and frames use fixed codes only. The only credential-like value that crosses to the executor is the
 *   `proofDigest` inside an allow decision, which the Runtime requires and which is evidence, not authority.
 * - One live session at a time (`link_busy`). Session end (close, protocol error, heartbeat loss, stop) fails every
 *   run dispatched on it: the run's admissionRef is ended via `endRun` (which also settles any held authorization
 *   as a deny), in-flight handler signals abort (channel close), and awaiters reject `executor_disconnected`.
 *
 * Executor-side method contract (what E3 must register on its LinkChannel); names in {@link EXECUTOR_METHODS}:
 *   run.dispatch {runRef, input, personal: {policyInput, deadlineAt}|null} -> {runtimeRunId, taskId}
 *       Starts the run and returns once the Runtime has started it (ids known). `personal` non-null means the
 *       executor builds inspection/policy locally from policyInput and uses `runRef` as the binding's
 *       `admissionRef` value; its PortProxy translates that back to `{runRef}` on every parent call.
 *       The parent binds lazily: the FIRST personal.bindRun for a runRef (carrying the Runtime's
 *       runtimeRunId/executionRunId) makes the parent mint the real admissionRef; later calls must repeat the same ids.
 *       So the executor must call personal.bindRun (and await it) before authorize/execute/readiness.
 *   run.resume   {runRef, input} -> {runtimeRunId, taskId}   continue a parked run (owner reply), same runRef
 *   run.release  {runRef} -> {}   drop the executor's record of a run whose execution settled PARKED (waiting_user) without
 *       touching the Runtime run, which stays durably parked. Errors: run_not_parked (still running, final, cancelled or
 *       not waiting for the owner), run_unknown (no such record; the postcondition already holds).
 *   run.parkSupport {} -> {supported: true}   capability probe for run.release / dispatch `continuation`.
 *   run.status   {runRef} -> {status}
 *   run.cancel   {runRef} -> {}
 *   run.await    {runRef} -> {status, waitingStatus?, resultText?}   resolves when the current execution ends or parks
 *   Errors the executor may throw (declared codes): run_unknown, run_failed, plugin_namespace_conflict, run_not_parked, park_scope_revoked, park_scope_pinned_before_upgrade
 *       (a continuation whose frozen run-scoped knowledge/MCP servers could not be restored).
 * Parent-side methods the executor calls (see {@link PARENT_METHODS}): personal.bindRun, personal.authorize,
 *   personal.execute (stream), inspection.readiness, model.token, model.config (non-secret Runtime model config the
 *   executor writes into its own root; see {@link buildExecutorModelConfig}), run.trace (a batch of step-trace
 *   steps of one run, for debugging; observation only: it grants nothing, always answers `{}`, and a parent that does
 *   not know the method makes the executor stop sending).
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, chownSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { PersonalAuthorityDecision, PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import { entryDigest, isSharedProvider, provisionsDigest, readProvisionsRoot, sharedProviderView, type ProvisionsState, type SharedVoxLoomProvisions } from "../config/provisions.ts";
import { LOOPBACK_ORIGIN } from "../config/model-proxy-contract.ts";
import type { PrivateModelGrant } from "../admin/llm-proxy.ts";
import { resolvePrivateModelUpstream, type PrivateModelApiFormat, type PrivateModelRoute } from "../accounts/private-model-route.ts";
import { log } from "../observability/logger.ts";
import { DEFAULT_HEARTBEAT_TIMEOUT_MS, LinkChannel, bunLinkSocketHandlers, type MethodContext } from "./link-channel.ts";
import { LinkError, MAX_FRAME_BYTES, type LinkErrorCode } from "./link-protocol.ts";
import { personalKnowledgeGrantSchema, type PersonalKnowledgeGrant } from "./knowledge.ts";
import { mcpRunGrantSchema, type McpRunGrant } from "./mcp-mount.ts";
import { questionChoiceLabelsSchema, questionEventInteractionSchema, STAGE_CODES, STATUS_CODES, TERMINAL_CODES } from "../accounts/personal-tools/run-events/model.ts";
import { RUN_EVENT_BODY_MAX_CHARS } from "../admin/console/client/shared/run-event-body-bounds.ts";
import { TRACE_LIMITS, traceWireStepSchema, type TraceWireStep } from "../trace/run-trace.ts";
import { twinContextArgsSchema, memorySearchArgsSchema, memoryGetArgsSchema, memoryNoteArgsSchema, groupShareArgsSchema, proposeCreateAgentArgsSchema, proposeDeleteAgentArgsSchema, SELF_ERROR_CODES, SELF_DESTINATION_LINK_CODES, SelfExecutionError, mcpToolsArgsSchema, selfDescribeArgsSchema, selfDescribeResultSchema, selfResultSchema, selfUpdateConfigArgsSchema, scheduleGetArgsSchema, scheduleCreateArgsSchema, scheduleHistoryArgsSchema, scheduleRevisionArgsSchema, scheduleUpdateArgsSchema, runInBackgroundArgsSchema, watchCreateArgsSchema, watchListArgsSchema, watchGetArgsSchema, watchCancelArgsSchema, watchResolveArgsSchema, skillsResultSchema, SKILLS_OPERATIONS, type SelfExecutionPort, type SkillsExecutionPort } from "../accounts/personal-tools/self-protocol.ts";
import { dingTalkMessageArgsSchema, dingTalkMessageStatusArgsSchema } from '../accounts/personal-tools/dingtalk-message-protocol.ts';
import { AGENT_CALL_ERROR_CODES, AgentCallError, AGENT_CALL_OPERATIONS, agentCallResultSchema, type AgentCallExecutionPort } from "../accounts/personal-tools/agent-call-protocol.ts";
import { AGENT_ARTIFACT_ERROR_CODES, AGENT_ARTIFACT_OPERATIONS, AgentArtifactError, agentArtifactLinkPublishSchema, agentArtifactLinkReadResultSchema, agentArtifactHandoffResultSchema, agentArtifactListResultSchema, agentArtifactPublishResultSchema, type AgentArtifactExecutionPort } from "../accounts/personal-tools/agent-artifact-protocol.ts";
import { MACHINE_ERROR_CODES, MachineExecutionError, machineCopyArgsSchema, machineExecArgsSchema, machineListArgsSchema, machineResultSchema, type MachineExecutionPort } from "../accounts/machine-protocol.ts";
import { readSkillPackagePage, skillFetchParamsSchema, skillFetchResultSchema, skillScopeWireSchema, skillSourceKey, SkillFetchError } from "./skill-fetch.ts";
import { joinedArgvBytes, NATIVE_CLI_MAX_ARG_BYTES, NATIVE_CLI_MAX_ARGV_COUNT, NATIVE_CLI_MAX_JOINED_ARGV_BYTES, NATIVE_CLI_MAX_OUTPUT_BYTES, NATIVE_CLI_NAMES, NATIVE_CLI_STATUSES, nativeCliArgTooLong } from "./native-cli-contract.ts";

export const EXECUTOR_METHODS = Object.freeze({
  dispatch: "run.dispatch", resume: "run.resume", release: "run.release", cancelParked: "run.cancelParked", classifyParked: "run.classifyParked", parkSupport: "run.parkSupport", authoritySupport: "run.authoritySupport", status: "run.status", cancel: "run.cancel", await: "run.await",
  eventSupport: "run.eventSupport", pluginSupport: "plugins.support", pluginPrepare: "plugins.prepare",
  seedWorkspace: "workspace.seed",
  followupSupport: "run.followupSupport", steer: "run.steer", classifyFollowup: "run.classifyFollowup", recoverFollowup: "run.recoverFollowup",
  classifyRetainedFollowup: "run.classifyRetainedFollowup",
  steerDirect: "run.steerDirect",
} as const);
export const PARENT_METHODS = Object.freeze({
  bindRun: "personal.bindRun", authorize: "personal.authorize", execute: "personal.execute",
  nativeCli: "personal.nativeCli", dwsGate: "personal.dwsGate", pluginExecute: "plugins.execute",
  readiness: "inspection.readiness", modelToken: "model.token", modelConfig: "model.config", trace: "run.trace",
  events: "run.events",
  followupRouted: "run.followupRouted",
  machineInvoke: "machines.invoke",
  selfInvoke: "self.invoke",
  selfDescribeContext: "self.describe_context",
  adminInvoke: "admin.invoke",
  agentsInvoke: "agents.invoke",
  artifactsInvoke: "artifacts.invoke",
  loopsInvoke: "loops.invoke",
  taskConnectorInvoke: "task_connector.invoke",
  a2aInboxInvoke: "a2a_inbox.invoke",
  imagegenInvoke: "imagegen.invoke",
  skillsInvoke: "skills.invoke",
  skillsFetch: "skills.fetch",
} as const);
/** Codes an executor handler may throw; anything else surfaces to callers as executor_call_failed. */
export const EXECUTOR_HANDLER_CODES = ["run_unknown", "run_failed", "plugin_namespace_conflict", "run_not_parked", "park_scope_revoked", "park_scope_pinned_before_upgrade"] as const;

export type ExecutorLinkCode =
  | "executor_link_dir_invalid" | "executor_link_socket_invalid" | "executor_link_listen_failed"
  | "executor_unavailable" | "executor_disconnected" | "executor_run_unknown" | "executor_run_failed" | "executor_run_not_parked" | "executor_call_failed"
  | "executor_knowledge_unsupported" | "executor_mcp_unsupported" | "executor_plugin_namespace_conflict" | "executor_park_scope_revoked" | "executor_park_scope_pinned_before_upgrade";
/** Message is exactly the fixed code. */
/** Errors thrown by {@link ExecutorLinkServer.dispatchRun} before `run.dispatch` was sent: the executor never saw the run. */
const dispatchNotSent = new WeakSet<object>();
const dispatchCleanup = new WeakMap<object,{runRef:string}>();
/** Host-only cleanup handle for a sent dispatch that did not return its runRef. */
export function dispatchCleanupOf(error:unknown):{runRef:string}|null {
  return typeof error==='object'&&error!==null?dispatchCleanup.get(error)??null:null;
}
/**
 * True when a failed `dispatchRun` provably never reached the executor (preparation refused, revoked or the link lost
 * before the dispatch frame), so no executor run exists whose closure could ever be observed.
 */
export function dispatchNeverReachedExecutor(error: unknown): boolean {
  return typeof error === "object" && error !== null && dispatchNotSent.has(error);
}

export class ExecutorLinkError extends Error {
  readonly code: ExecutorLinkCode;
  constructor(code: ExecutorLinkCode) { super(code); this.name = "ExecutorLinkError"; this.code = code; }
}

// ------------------------------------------------------------------ schemas (shared with E3)

const runRef = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const providerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const apiFormat = z.enum(["openai", "openai-responses", "anthropic"]);
const MODEL_CAPABILITIES = ["text_generation", "streaming", "tool_use", "image_input", "vision", "pdf_input"] as const;
/** Inert: the Runtime talks to the executor's model relay; this only has to look like a platform proxy binding. */
const PLACEHOLDER_BASE_URL = /^http:\/\/127\.0\.0\.1\/p\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function boundedRecord<T extends z.ZodTypeAny>(max: number, value: T) {
  return z.record(z.string().min(1).max(200), value).refine((record) => Object.keys(record).length <= max);
}
const id256 = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const jsonObject = z.record(z.string(), z.unknown());
const deadlineAt = z.number().finite().nullable();
const personalAction = z.object({ actionId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/), arguments: jsonObject }).strict();
// Runtime call/attempt ids look like `native:<runId>:<n>:<m>:<callId>[:attempt:<k>]`, so they need ':' and '.'.
const callId = z.string().regex(/^[A-Za-z0-9_:.-]{1,256}$/);
const authContext = { runRef, runtimeRunId: id256, executionRunId: id256, callId, deadlineAt };

const privateModelWireSchema = z.object({
  grantId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  modelId: z.string().min(1).max(128), providerId: z.string().min(1).max(128),
  apiFormat, requestProfile: z.enum(["standard", "opencode-zen", "opencode-go"]).optional(),
  model: z.string().min(1).max(200), label: z.string().min(1).max(420).optional(), entry: boundedRecord(64, z.unknown()),
}).strict();

export const linkSchemas = {
  dispatchParams: z.object({
    runRef, input: jsonObject,
    /** Trusted logical directory identity, independent of the Runtime session. */
    workspace: executorWorkspaceScopeSchema.optional(),
    /** Parent-gated native CLI guidance; null while the bridge is unavailable so the executor injects nothing. */
    nativeCliGuidance: z.string().max(8192).nullable().optional(),
    /** The run may only talk: no local workspace, no file or command tool, no local coding CLI. An executor that does not know the key refuses the dispatch. */
    chatOnly: z.literal(true).optional(),
    /** Presence grants account machine tools; the parent retains the actual account port. */
    machines: z.boolean().optional(),
    /** Presence grants agent_self; the parent retains the actual port. */
    self: z.boolean().optional(),
    /** Presence adds the personal memory operations to agent_self; set only for a run the parent bound a memory store to. Meaningful only with `self`. */
    selfMemory: z.boolean().optional(),
    /** Explicitly false on streaming 1:1 threads to hide `run_in_background` from agent_self grants. Meaningful only with `self`. */
    selfBackground: z.boolean().optional(),
    /** Presence grants voxloom_admin; the parent retains the actual port. */
    admin: z.boolean().optional(),
    /** Presence adds the voxloom_operator grant to voxloom_admin; set only for an operator account's run. */
    adminOperator: z.boolean().optional(),
    /** Presence grants agent_call; the parent retains the actual port. */
    agents: z.boolean().optional(),
    /** Presence grants agent_artifacts; the parent retains the actual port. */
    artifacts: z.boolean().optional(),
    /** Presence grants the forwarded host_skills.* tools; the parent retains the actual port. */
    skills: z.boolean().optional(),
    loop: z.boolean().optional(),
    taskConnector: z.boolean().optional(),
    a2aInbox: z.boolean().optional(),
    imagegen: z.boolean().optional(),
    personal: z.object({ policyInput: jsonObject, deadlineAt: z.number().finite().nullable() }).strict().nullable(),
    privateModel: z.object({
      grantId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      modelId: z.string().min(1).max(128),
      providerId: z.string().min(1).max(128),
      apiFormat: apiFormat,
      requestProfile: z.enum(["standard", "opencode-zen", "opencode-go"]).optional(),
      model: z.string().min(1).max(200),
      label: z.string().min(1).max(420).optional(),
      entry: boundedRecord(64, z.unknown()),
    }).strict().nullable().optional(),
    backupPrivateModel: privateModelWireSchema.nullable().optional(),
    /** Durable private session (personal runs only): the parent-generated opaque key selects the executor's workspace and Runtime session. */
    session: z.object({ key: z.string().regex(/^[a-f0-9]{32,64}$/) }).strict().nullable().optional(),
    /** A parent-issued proxy grant, captured separately from model-controlled run input. */
    knowledge: personalKnowledgeGrantSchema.nullable().optional(),
    /** A parent-issued grant for the loopback MCP mount proxy, captured separately from model-controlled run input. */
    mcp: mcpRunGrantSchema.nullable().optional(),
    /** Trusted skill refs (Agent-selected + shared library) the executor may fetch with `skills.fetch`; no paths. */
    skillScope: skillScopeWireSchema.optional(),
    /**
     * This dispatch continues a run that parked in an earlier round (run.release). The Runtime run keeps the client
     * request id and instruction revision it was created with; the executor registers and stamps this run under them.
     * Requires the question to still be pending: it never starts a new Runtime run.
     */
    continuation: z.object({ baseCorrelationId: z.string().min(1).max(512), instructionRevision: z.number().int().nonnegative().optional(),
      /** Step 3: settle a parked personal-authority wait (resume / deny the call / cancel the run) instead of answering a question. */
      personalAuthority: z.discriminatedUnion("op", [
        z.object({ op: z.literal("resume"), callId, expectedWaitRevision: z.number().int().min(1), resumeId: id256 }).strict(),
        z.object({ op: z.enum(["deny_call", "cancel_run"]), callId, expectedWaitRevision: z.number().int().min(1), cancelId: id256, code: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict(),
      ]).optional() }).strict().optional(),
  }).strict(),
  workspaceSeedParams: z.object({
    from: executorWorkspaceScopeSchema,
    to: executorWorkspaceScopeSchema,
    files: z.array(z.string().min(1).max(512)).min(1).max(16),
  }).strict(),
  workspaceSeedResult: z.object({ workspaceId: z.string().min(1).max(128).nullable(), copied: z.array(z.string().min(1).max(512)).max(16) }).strict(),
  resumeParams: z.object({ runRef, input: jsonObject }).strict(),
  /** Cancel a Runtime run this executor released at its park, by Runtime run id (no run record exists any more). */
  cancelParkedParams: z.object({ runtimeRunId: id256 }).strict(),
  /** `stableScopes`: the executor accepts the grant `mount` key (task-derived names for run-scoped MCP mounts; C1e-2). */
  parkSupport: z.object({ supported: z.literal(true), stableScopes: z.literal(true).optional() }).strict(),
  /** Step 3: whether the executor's Runtime advertises `personal_authority_resume` (a parked approval/account wait can be resumed by id). */
  authoritySupport: z.object({ supported: z.boolean() }).strict(),
  followupSupport: z.object({ supported: z.boolean() }).strict(),
  followupParams: z.object({ runRef, followup: conversationFollowupSchema }).strict(),
  steerDirectParams: z.object({ runRef, message: z.string().trim().min(1).max(64_000) }).strict(),
  steerDirectResult: z.enum(["accepted", "deferred", "unsupported"]),
  followupRecoveryParams: z.object({ runtimeRunId: id256, followup: conversationFollowupSchema }).strict(),
  followupReceipt: followupReceiptSchema,
  followupRoutedParams: z.object({ runRef, route: followupRouteSchema }).strict(),
  runRefParams: z.object({ runRef }).strict(),
  machineParams: z.discriminatedUnion("operation", [
    z.object({ runRef, operation: z.literal("list"), args: machineListArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("exec"), args: machineExecArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("copy"), args: machineCopyArgsSchema }).strict(),
  ]),
  machineResult: machineResultSchema,
  selfParams: z.discriminatedUnion("operation", [
    z.object({ runRef, operation: z.literal("send_owner_message"), args: ownerMessageArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("twin_context"), args: twinContextArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("memory_search"), args: memorySearchArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("memory_get"), args: memoryGetArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("memory_note"), args: memoryNoteArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("group_share"), args: groupShareArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("propose_create_agent"), args: proposeCreateAgentArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("propose_delete_agent"), args: proposeDeleteAgentArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal('send_dingtalk_message'), args: dingTalkMessageArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal('dingtalk_message_status'), args: dingTalkMessageStatusArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("describe"), args: selfDescribeArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("update_config"), args: selfUpdateConfigArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_create"), args: scheduleCreateArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_list"), args: selfDescribeArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_get"), args: scheduleGetArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_update"), args: scheduleUpdateArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_pause"), args: scheduleRevisionArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_resume"), args: scheduleRevisionArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("run_in_background"), args: runInBackgroundArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("watch_create"), args: watchCreateArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("watch_list"), args: watchListArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("watch_get"), args: watchGetArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("watch_cancel"), args: watchCancelArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("watch_resolve"), args: watchResolveArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_delete"), args: scheduleRevisionArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("schedule_history"), args: scheduleHistoryArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("mcp_list"), args: selfDescribeArgsSchema }).strict(),
    z.object({ runRef, operation: z.literal("mcp_tools"), args: mcpToolsArgsSchema }).strict(),
  ]),
  selfResult: selfResultSchema,
  adminParams: z.object({ runRef, name: z.string().min(1).max(128), args: jsonObject }).strict(),
  adminResult: adminOutcomeSchema,
  agentsParams: z.object({ runRef, toolCallId: callId, operation: z.enum(AGENT_CALL_OPERATIONS), args: jsonObject }).strict(),
  agentsResult: agentCallResultSchema,
  // Publish args are re-validated with agentArtifactLinkPublishSchema in the handler, before the port sees them.
  artifactsParams: z.object({ runRef, toolCallId: callId, operation: z.enum(AGENT_ARTIFACT_OPERATIONS), args: jsonObject }).strict(),
  artifactsResult: z.union([agentArtifactListResultSchema, agentArtifactPublishResultSchema, agentArtifactLinkReadResultSchema, agentArtifactHandoffResultSchema]),
  loopsParams: z.object({ runRef, toolCallId: callId, operation: z.enum(AGENT_LOOP_OPERATIONS), args: jsonObject }).strict(),
  loopsResult: loopResultSchema,
  taskConnectorParams: z.object({ runRef, toolCallId: callId, operation: z.enum(TASK_CONNECTOR_OPERATIONS), args: jsonObject }).strict(),
  taskConnectorResult: taskConnectorResultSchema,
  a2aInboxParams: z.object({ runRef, toolCallId: callId, operation: z.enum(A2A_INBOX_OPERATIONS), args: jsonObject }).strict(),
  a2aInboxResult: a2aInboxResultSchema,
  imagegenParams: z.object({ runRef, toolCallId: callId, operation: z.enum(IMAGEGEN_OPERATIONS), args: jsonObject }).strict(),
  imagegenResult: imagegenResultSchema,
  skillsParams: z.object({
    runRef,
    context: z.object({ subject_id: z.string().min(1).max(512), subject_revision: z.number().int().nonnegative(), session_id: z.string().min(1).max(512),
      run_id: z.string().min(1).max(512), call_id: z.string().min(1).max(512) }).strict(),
    operation: z.enum(SKILLS_OPERATIONS),
    args: jsonObject,
  }).strict(),
  skillsResult: skillsResultSchema,
  skillFetchParams: skillFetchParamsSchema.extend({ runRef }).strict(),
  skillFetchResult: skillFetchResultSchema,
  dispatched: z.object({ runtimeRunId: id256, taskId: id256 }).strict(),
  status: z.object({ status: z.string().min(1).max(64) }).strict(),
  empty: z.object({}).strict(),
  eventSupport: z.object({ supported: z.literal(true) }).strict(),
  final: z.object({
    status: z.string().min(1).max(64), waitingStatus: z.string().min(1).max(64).optional(),
    resultText: z.string().max(RUN_EVENT_BODY_MAX_CHARS).optional(),
    questionInteraction: z.object({ questionId: z.string().min(1).max(512), choices: questionChoiceLabelsSchema }).strict().optional(),
    /** Step 3: with `waitingStatus: "waiting_personal_authority"`, what the parent needs to resume or end that call. */
    personalAuthority: z.object({ callId, revision: z.number().int().min(1), waitRef: id256, reason: z.enum(["approval", "account"]),
      denied: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() }).strict().optional(),
    eventDelivery: z.object({
      state: z.literal("lost"), runRound: z.number().int().min(1).max(10_000),
      batchSeq: z.number().int().min(1).max(1_000_000_000), reasonCode: z.literal("run_event_delivery_lost"),
    }).strict().optional(),
    /** C1e-2: a continuation failed because a frozen run-scoped knowledge/MCP server no longer matches (see executor-main). */
    failureCode: z.literal("park_scope_revoked").optional(),
  }).strict(),
  bindParams: z.object({ runRef, runtimeRunId: id256, executionRunId: id256 }).strict(),
  authorizeParams: z.object({ ...authContext, action: personalAction, phase: z.enum(["pre", "post", "replay"]) }).strict(),
  decision: z.discriminatedUnion("status", [
    z.object({ status: z.literal("allow"), proofDigest: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
    z.object({ status: z.literal("wait"), reason: z.enum(["account", "approval"]), waitRef: id256 }).strict(),
    z.object({ status: z.literal("deny"), code: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict(),
  ]),
  executeParams: z.object({
    ...authContext, attemptId: callId, leaseGeneration: z.number().int().min(0), cancellationRevision: z.number().int().min(0),
    action: personalAction,
  }).strict(),
  nativeCliParams: z.object({
    runRef, cli: z.enum(NATIVE_CLI_NAMES), stdinBase64: nativeCliStdinSchema.optional(),
    argv: z.array(z.string().max(NATIVE_CLI_MAX_ARG_BYTES).refine(arg => !nativeCliArgTooLong(arg))).max(NATIVE_CLI_MAX_ARGV_COUNT)
      .refine(args => joinedArgvBytes(args) <= NATIVE_CLI_MAX_JOINED_ARGV_BYTES),
  }).strict(),
  dwsGateParams: z.object({
    runRef, stdinBase64: nativeCliStdinSchema.optional(),
    argv: z.array(z.string().max(NATIVE_CLI_MAX_ARG_BYTES).refine(arg => !nativeCliArgTooLong(arg))).max(NATIVE_CLI_MAX_ARGV_COUNT)
      .refine(args => joinedArgvBytes(args) <= NATIVE_CLI_MAX_JOINED_ARGV_BYTES),
  }).strict(),
  nativeCliResult: z.object({
    status: z.enum(NATIVE_CLI_STATUSES),
    stdout: z.string().max(NATIVE_CLI_MAX_OUTPUT_BYTES), stderr: z.string().max(NATIVE_CLI_MAX_OUTPUT_BYTES),
    returncode: z.number().int().nullable(), truncated: z.boolean(),
    reason: z.string().max(256).nullable(),
  }).strict(),
  event: z.object({ kind: z.enum(["progress", "completed", "failed", "cancelled", "unknown_outcome"]), payload: jsonObject }).strict(),
  traceParams: z.object({ runRef, steps: z.array(traceWireStepSchema).min(1).max(TRACE_LIMITS.batchSteps) }).strict(),
  eventsParams: z.object({
    runRef,
    runRound: z.number().int().min(1).max(10_000),
    batchSeq: z.number().int().min(1).max(1_000_000_000),
    events: z.array(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("status"), code: z.enum(STATUS_CODES) }).strict(),
      z.object({ kind: z.literal("stage"), code: z.enum(STAGE_CODES) }).strict(),
      z.object({ kind: z.literal("body.start"), outputId: z.string().min(1).max(128) }).strict(),
      z.object({ kind: z.literal("body.delta"), outputId: z.string().min(1).max(128), delta: z.string().max(RUN_EVENT_BODY_MAX_CHARS) }).strict(),
      z.object({ kind: z.literal("body.reset"), outputId: z.string().min(1).max(128), reasonCode: z.string().min(1).max(64) }).strict(),
      z.object({ kind: z.literal("body.commit"), outputId: z.string().min(1).max(128), text: z.string().max(RUN_EVENT_BODY_MAX_CHARS), purpose: z.literal("progress").optional() }).strict(),
      z.object({ kind: z.literal("question"), text: z.string().max(6_000), interaction: questionEventInteractionSchema.optional() }).strict(),
      z.object({ kind: z.literal("terminal"), code: z.enum(TERMINAL_CODES), resultOutputId: z.string().min(1).max(128).optional() }).strict(),
    ])).min(1).max(32),
  }).strict(),
  readinessParams: z.object({ runRef, actionId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/) }).strict(),
  readiness: z.object({ state: z.string().min(1).max(64), capabilityReady: z.boolean(), reason: z.string().max(256).nullable() }),
  /** `url` is the console LLM proxy's current origin: loopback http only (checked on both ends). */
  modelToken: z.object({
    token: z.string().min(1).max(4096),
    url: z.string().max(64).regex(LOOPBACK_ORIGIN),
  }).strict(),
  modelConfig: z.object({
    runtimeModels: z.object({
      schema_version: z.literal("flyclaw.runtime.models.v1"),
      providers: boundedRecord(32, z.object({
        label: z.string().min(1).max(200), base_url: z.string().regex(PLACEHOLDER_BASE_URL), api_format: apiFormat,
        request_profile: z.enum(["standard", "opencode-zen", "opencode-go"]).optional(),
      }).strict()),
      catalog: boundedRecord(512, z.object({
        id: z.string().min(1).max(128), provider: providerId, model: z.string().min(1).max(200), api_format: apiFormat,
        label: z.string().min(1).max(420), capabilities: z.array(z.enum(MODEL_CAPABILITIES)).max(8), supports_vision: z.boolean().optional(), supports_pdf: z.boolean().optional(),
        context_window: z.number().int().min(4_096).max(10_000_000).optional(),
        context_window_source: z.enum(["explicit", "provider", "default", "family_default", "fallback"]).optional(),
      }).strict()),
    }).strict(),
    provisions: z.object({
      schemaVersion: z.literal(1), revision: z.number().int().positive(),
      providers: z.array(z.object({
        providerId, label: z.string().min(1).max(200), apiFormat, models: z.array(z.string().min(1).max(200)).max(128),
        requestProfile: z.enum(["standard", "opencode-zen", "opencode-go"]).optional(),
      }).strict()).max(32),
      channels: z.array(z.never()).max(0),
    }).strict(),
    provisionsState: z.object({
      digest: z.string().min(1).max(128), appliedAt: z.string().min(1).max(64), errors: z.array(z.never()).max(0),
      providers: boundedRecord(32, z.object({
        digest: z.string().min(1).max(128), models: z.array(z.string().min(1).max(200)).max(128),
        runtimeProviderId: providerId, modelIds: z.record(z.string().min(1).max(200), z.string().min(1).max(128)),
      }).strict()),
      channels: z.object({}).strict(),
    }).strict(),
  }).strict(),
} as const;

export type ExecutorModelConfig = z.infer<typeof linkSchemas.modelConfig>;
/** The serialized config must fit well inside one 1 MiB frame. */
export const MAX_MODEL_CONFIG_BYTES = 600_000;

// Mirrors applyTenantProvisions (src/accounts/provision-applier.ts) so a model id in a tenant's Agent definition
// resolves to the same catalog row in the executor. tests/personal-executor-routing.test.ts compares both.
const RUNTIME_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
function sanitizeModelSegment(modelId: string): string {
  return modelId.replace(/[^a-zA-Z0-9_.:-]+/gu, "-").replace(/^[^a-zA-Z0-9]+/u, "");
}
function sharedModelId(runtimeProviderId: string, modelId: string): string {
  const sanitized = sanitizeModelSegment(modelId);
  const direct = `${runtimeProviderId}.${sanitized}`;
  if (sanitized !== "" && direct.length <= 128 && RUNTIME_ID_RE.test(direct)) return direct;
  const digest = createHash("sha256").update(modelId).digest("hex").slice(0, 32);
  const safeProvider = sanitizeModelSegment(runtimeProviderId) || "provider";
  return `${safeProvider.slice(0, 95)}.${digest}`.slice(0, 128);
}

/**
 * The non-secret model configuration an account worker root holds (runtime/runtime-models.json, provisions.json,
 * provisions-state.json), derived ONLY from the platform's shared-provider view: provider id, label, API format and
 * shared model names. It is built field by field from the allow-list schema, so no API key, upstream URL, credential
 * reference, channel secret or tenant data can appear in it. Throws (fixed message) when it does not fit.
 */
export function buildExecutorModelConfig(platformRoot: string): ExecutorModelConfig {
  const source = readProvisionsRoot(platformRoot);
  const providers = source.providers.filter(isSharedProvider).map(sharedProviderView).filter((provider) => provider.models.length > 0);
  const shared: SharedVoxLoomProvisions = { schemaVersion: 1, revision: source.revision, providers, channels: [], knowledge: [], defaultModel: null };
  // Read only declared capabilities; credentials and route fields never enter the wire snapshot.
  let modelCatalog: Record<string, unknown> = {};
  try {
    const raw = readFileSync(join(platformRoot, "runtime", "runtime-models.json"), "utf8");
    if (raw.length <= 4 * 1024 * 1024) {
      const value = JSON.parse(raw).catalog;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) modelCatalog = value;
    }
  } catch { /* no configured capabilities: retain the basic text defaults */ }
  const runtimeProviders: ExecutorModelConfig["runtimeModels"]["providers"] = {};
  const catalog: ExecutorModelConfig["runtimeModels"]["catalog"] = {};
  const stateProviders: ProvisionsState["providers"] = {};
  for (const provider of providers) {
    runtimeProviders[provider.providerId] = { label: provider.label, base_url: `http://127.0.0.1/p/${provider.providerId}`, api_format: provider.apiFormat, request_profile: provider.requestProfile ?? "standard" };
    const modelIds: Record<string, string> = {};
    for (const model of provider.models) {
      const id = sharedModelId(provider.providerId, model);
      modelIds[model] = id;
      const entry = modelCatalog[id] ?? modelCatalog[`${provider.providerId}:${model}`];
      const metadata = typeof entry === "object" && entry !== null && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
      const baseCapabilities = Array.isArray(metadata.capabilities)
        ? metadata.capabilities.filter((c): c is string => typeof c === "string")
        : ["text_generation", "streaming", "tool_use"];
      const declaredCaps = provider.modelCapabilities?.[model];
      const resolvedCaps = llmGateway.resolveModelCapabilities({
        name: model,
        capabilities: baseCapabilities,
        ...(typeof metadata.supports_vision === "boolean" && declaredCaps?.imageInput === undefined ? { supportsVision: metadata.supports_vision } : {}),
        ...(typeof metadata.supports_pdf === "boolean" && declaredCaps?.pdfInput === undefined ? { supportsPdf: metadata.supports_pdf } : {}),
        ...(declaredCaps === undefined ? {} : { declared: declaredCaps }),
      });
      const capabilities = resolvedCaps.capabilities
        .filter((c): c is typeof MODEL_CAPABILITIES[number] => (MODEL_CAPABILITIES as readonly string[]).includes(c))
        .slice(0, 8);
      const supportsVision = declaredCaps?.imageInput !== undefined
        ? declaredCaps.imageInput
        : (typeof metadata.supports_vision === "boolean" ? metadata.supports_vision : undefined);
      const supportsPdf = declaredCaps?.pdfInput !== undefined
        ? declaredCaps.pdfInput
        : (typeof metadata.supports_pdf === "boolean" ? metadata.supports_pdf : undefined);
      const resolvedWindow = declaredCaps?.contextWindow !== undefined
        ? { tokens: declaredCaps.contextWindow, source: "explicit" as const }
        : llmGateway.resolveModelContextWindow(metadata, model);
      catalog[id] = {
        id, provider: provider.providerId, model, api_format: provider.apiFormat, label: `${provider.label} ${model}`,
        capabilities: [...capabilities],
        ...(supportsVision === undefined ? {} : { supports_vision: supportsVision }),
        ...(supportsPdf === undefined ? {} : { supports_pdf: supportsPdf }),
        ...(resolvedWindow.source === "fallback" ? {} : { context_window: resolvedWindow.tokens, context_window_source: resolvedWindow.source }),
      };
    }
    stateProviders[provider.providerId] = { digest: entryDigest(provider), models: [...provider.models], runtimeProviderId: provider.providerId, modelIds };
  }
  const wireProviders = shared.providers.map((provider) => ({
    providerId: provider.providerId,
    label: provider.label,
    apiFormat: provider.apiFormat,
    models: [...provider.models],
    ...(provider.requestProfile === undefined ? {} : { requestProfile: provider.requestProfile }),
  }));
  const config = linkSchemas.modelConfig.parse({
    runtimeModels: { schema_version: "flyclaw.runtime.models.v1", providers: runtimeProviders, catalog },
    // The executor wire schema is strict and carries no knowledge section.
    provisions: { schemaVersion: shared.schemaVersion, revision: shared.revision, providers: wireProviders, channels: shared.channels },
    provisionsState: { digest: provisionsDigest(shared), appliedAt: new Date().toISOString(), errors: [], providers: stateProviders, channels: {} },
  });
  if (JSON.stringify(config).length > MAX_MODEL_CONFIG_BYTES) throw new Error("model_config_too_large");
  return config;
}

export const pluginDispatchParamsSchema = linkSchemas.dispatchParams.extend({
  pluginPreparationId: pluginPrepareParamsSchema.shape.preparationId,
  pluginSnapshot: pluginRunSnapshotSchema,
}).strict();
export interface PluginDispatch {
  snapshot: PluginRunSnapshot;
  packages: PluginResourceTransfer[];
  prepared(fact: PluginPreparationFact): void;
  execute(bindingId:string,argv:string[],ctx:{signal:AbortSignal;stdinBase64?:string}):Promise<import("./native-cli-contract.ts").NativeCliWireResult>;
}

export interface ExecutorReadinessView { state: string; capabilityReady: boolean; reason: string | null }
export type ExecutorFinal = z.infer<typeof linkSchemas.final>;

export interface ExecutorLinkServerOptions {
  /** Directory holding `executor.sock`; must be owned by this uid, group `linkGroupGid`, mode exactly 0750. */
  linkDir: string;
  linkGroupGid: number;
  secret: string | Uint8Array;
  parentPort: PersonalExecutionPort;
  /**
   * Called with an admissionRef (minted by a dispatch's `bind`) whose run died with its session. Pass `(ref) => runs.end(ref)`: a callback (not the
   * whole registry) keeps this module independent of the registry shape and lets E4 add its own retirement.
   * Normal run ends are the owner's job (`releaseRun` + its own `runs.end`).
   */
  endRun: (admissionRef: string) => void;
  /** Trusted view for inspection; receives the runRef only (the owner maps it to its own records). */
  readiness: (trustedRun: { runRef: string }, actionId: string) => ExecutorReadinessView | Promise<ExecutorReadinessView>;
  /**
   * Parent-owned native CLI execution for an already-bound personal run.
   * Business outcomes (missing account, permission, non-zero exit) are in the
   * wire result; link errors are only binding/transport (`personal_binding_invalid`,
   * `personal_native_cli_failed`). Absent means the parent cannot run native CLIs.
   */
  nativeCli?: (
    trustedRun: { runRef: string }, cli: "dws" | "a1" | "gh", argv: string[],
    ctx: { signal: AbortSignal; stdinBase64?: string },
  ) => Promise<{ status: "completed" | "failed" | "cancelled" | "timeout" | "cleanup_pending"; stdout: string; stderr: string; returncode: number | null; truncated: boolean; reason: string | null }>;
  /** Parent-owned physical DWS gate for personal `--host-env` runs (works alongside skill-only plugin snapshots). */
  dwsGate?: (
    trustedRun: { runRef: string }, argv: string[],
    ctx: { signal: AbortSignal; stdinBase64?: string },
  ) => Promise<{ status: "completed" | "failed" | "cancelled" | "timeout" | "cleanup_pending"; stdout: string; stderr: string; returncode: number | null; truncated: boolean; reason: string | null }>;
  /** Fresh LLM-proxy token and the proxy's current loopback origin; called on every `model.token` request. */
  modelToken: () => { token: string; url: string } | Promise<{ token: string; url: string }>;
  /**
   * Non-secret Runtime model config served to the executor on every start (`model.config`); see
   * {@link buildExecutorModelConfig}. When absent the method is not registered and the executor keeps whatever its root holds.
   */
  modelConfig?: () => ExecutorModelConfig | Promise<ExecutorModelConfig>;
  /** Mints a private model grant on the LLM proxy for runs using a user-owned model. */
  grantPrivateModel?: (grant: PrivateModelGrant) => string;
  /** Revokes a private model grant when the run ends, is released or drops with session end. */
  revokePrivateModel?: (grantId: string) => void;
  /**
   * Called once per run lost to session end, bound or not, after `endRun` (if bound). It is the only signal for a run
   * that never bound: E4 releases that run's store slot here. Runs the owner releases or whose dispatch fails are not reported.
   */
  onRunDropped?: (runRef: string) => void;
  /** Ping period and consecutive misses before `link_heartbeat_lost`; `missLimit: Infinity` never closes for silence. Default 5 s / 30 s window. */
  heartbeat?: { intervalMs: number; missLimit: number };
  onSessionChange?: (live: boolean) => void;
  /** Called after the executor was served its model configuration (it has just picked it up). */
  onModelConfigServed?: () => void;
  /** Host-only bounded diagnostics; defaults to a structured Console process log. Never contains run identifiers. */
  onDisconnect?: (diagnostic: { code: LinkErrorCode; silenceMs: number; affectedRunCount: number }) => void;
}

export interface ExecutorLinkServer {
  isLive(): boolean;
  /** The model configuration the live executor session was last served (digest and catalog ids); null when none is connected or none was served. */
  modelConfigServed(): ServedModels | null;
  /** Runs the connected executor currently holds for this host (dispatched and not yet released); 0 when none is connected. A run parked on a question is released and not counted. */
  activeRunCount(): number;
  /** Per authenticated connection: true verified, false explicit old executor, null probe still pending. */
  eventSupport(): boolean | null;
  /** Per authenticated connection: true when the executor knows run.release and dispatch `continuation`; false for an old one; null while probing. */
  parkSupport(): boolean | null;
  /** Step 3: true when the executor's Runtime can resume a parked approval/account wait; false for an old executor or Runtime; null while probing. */
  authoritySupport?(): boolean | null;
  /** True when the connected executor accepts the MCP grant `mount` key (probed with parkSupport). */
  parkStableScopes(): boolean;
  pluginSupport(): boolean | null;
  probePluginSupport(): Promise<boolean>;
  /**
   * Copy a small whitelist of relative files from one run workspace (`from`, must already be bound) into a schedule
   * workspace (`to`, allocated on demand). Never overwrites existing files. Older executors lack this method.
   */
  seedWorkspace(input: { from: ExecutorWorkspaceScope; to: ExecutorWorkspaceScope; files: string[] }): Promise<{ workspaceId: string | null; copied: string[] }>;
  /** `personal` null: an ordinary run, every personal call from the executor for it is refused. */
  dispatchRun(input: {
    followupRouted?: (route: FollowupRoute) => Promise<void>;
    plugins?: PluginDispatch;
    input: Record<string, unknown>;
    nativeCliGuidance?: string | null;
    /**
     * `bind` runs exactly once, on the executor's first personal.bindRun for this run, with the Runtime ids; it returns
     * the parent-issued admissionRef (E4: slot start/bind/assert + runs.register). If it throws the run stays refused.
     * The admissionRef never leaves the parent.
     */
    personal: {
      policyInput: Record<string, unknown>; deadlineAt: number | null;
      bind: (ids: { runtimeRunId: string; executionRunId: string }) => Promise<string>;
    } | null;
    /**
     * Receives the step trace the executor reports for this run, in order, from dispatch until the run is released or
     * its session ends. Untrusted, schema-checked data for the owner's debugging view only; never an input to a decision.
     */
    trace?: (steps: TraceWireStep[]) => void;
    /**
     * User-visible run events for this runRef. The parent applies `batchSeq` once; a repeated seq is a no-op.
     * The executor retries the same seq when this rejects.
     */
    events?: (batch: { runRound: number; batchSeq: number; events: unknown[] }) => Promise<void> | void;
    /** Somebody other than the owner can cause this run: the executor gives it no local workspace. */
    chatOnly?: true;
    /** Host-only port bound to the task caller's account. Never serialized to the executor. */
    machines?: MachineExecutionPort;
    /** Host-only agent_self port bound to the tracked task. Never serialized to the executor. */
    self?: SelfExecutionPort;
    /** The run holds a bound personal memory store: the executor also grants agent_self.memory_*. Meaningful only with `self`. */
    selfMemory?: true;
    selfBackground?: false;
    /** Host-only voxloom_admin port bound to the tracked task. Never serialized to the executor. */
    admin?: AdminExecutionPort;
    /** The run's account is a platform operator: the executor also grants voxloom_operator. Meaningful only with `admin`. */
    adminOperator?: true;
    /** Host-only agent_call port bound to the tracked task. Never serialized to the executor. */
    agents?: AgentCallExecutionPort;
    /** Host-only agent_artifacts port bound to the tracked task. Never serialized to the executor. */
    artifacts?: AgentArtifactExecutionPort;
    /** Host-only forwarded host_skills.* port bound to the tracked task. Never serialized to the executor. */
    skills?: SkillsExecutionPort;
    loop?: LoopExecutionPort;
    /** Host-only task_connector port bound to the tracked task. Never serialized to the executor. */
    taskConnector?: TaskConnectorToolPort;
    /** Host-only read-only a2a_inbox port bound to owner direct turns. Never serialized to the executor. */
    a2aInbox?: A2aInboxToolPort;
    /** Host-only imagegen port bound to the tracked task. Never serialized to the executor. */
    imagegen?: ImagegenExecutionPort;
    /**
     * Continue a run released at its park (see {@link ExecutorLinkServer.releaseParkedRun}); needs {@link ExecutorLinkServer.parkSupport}.
     * `runRef` (parent side only, never sent: the wire carries it as the dispatch's own runRef) asks for exactly the reference of the
     * round that parked, so every identity the executor derived from it (private model id, keyless session scope) stays the same.
     * Refused when that reference is live in the session or belonged to a run its session lost.
     */
    continuation?: { baseCorrelationId: string; instructionRevision?: number; runRef?: string; personalAuthority?: z.infer<typeof linkSchemas.dispatchParams>["continuation"] extends infer C ? C extends { personalAuthority?: infer P } ? P : never : never };
    /**
     * Run inside this durable private session (same Runtime session and working directory across runs and executor
     * restarts). Personal runs only. Omitted on the wire when absent, so an executor from before this field still
     * accepts every non-session dispatch; against such an executor a session dispatch fails `executor_call_failed`.
     */
    workspace?: ExecutorWorkspaceScope;
    session?: { key: string } | null;
    /** Scoped proxy authority for this personal run; older dispatch schemas fail `executor_knowledge_unsupported`. */
    knowledge?: PersonalKnowledgeGrant | null;
    /** Mounted MCP servers behind the parent's loopback proxy; older dispatch schemas fail `executor_mcp_unsupported`. */
    mcp?: McpRunGrant | null;
    /**
     * The run's skill refs plus the parent-side snapshot directory behind each. Refs go to the executor; directories never do.
     * Every ref needs a source; `skills.fetch` serves only these (digest, name) pairs while the run is live.
     */
    skillPackages?: {
      agent: Array<{ name: string; digest: string }>;
      extra: Array<{ name: string; digest: string; origin: "account_library" | "group_grant"; owner: { kind: "platform" } | { kind: "account"; accountId: string } }>;
      sources: ReadonlyArray<{ name: string; digest: string; dir: string }>;
    } | null;
    /** User-owned model information: when present, a private proxy grant is minted and sent to the executor. */
    privateModel?: {
      route: Pick<PrivateModelRoute, "tenantRoot" | "modelId" | "providerId" | "model"> & Partial<Pick<PrivateModelRoute, "requestProfile">>;
      apiFormat: PrivateModelApiFormat;
      entry: Record<string, unknown>;
    } | null;
    backupPrivateModel?: {
      route: Pick<PrivateModelRoute, "tenantRoot" | "modelId" | "providerId" | "model"> & Partial<Pick<PrivateModelRoute, "requestProfile">>;
      apiFormat: PrivateModelApiFormat;
      entry: Record<string, unknown>;
    } | null;
  }): Promise<{ runRef: string; runtimeRunId: string; taskId: string }>;
  /** Continue a parked run (same runRef/admission). */
  resumeRun(runRef: string, input: Record<string, unknown>, deadlineAt?: number | null): Promise<{ runtimeRunId: string; taskId: string }>;
  steerRun(runRef: string, followup: ConversationFollowup): Promise<FollowupReceipt>;
  steerDirect(runRef: string, message: string): Promise<"accepted" | "deferred" | "unsupported">;
  classifyFollowup(runRef: string, followup: ConversationFollowup): Promise<FollowupReceipt>;
  /** Trusted parent-only receipt lookup after runRef loss. The caller must
   * verify durable task ownership and historical Runtime binding first.
   * This never submits unknown sources; missing receipts remain uncertain. */
  recoverFollowup?(runtimeRunId: string, followup: ConversationFollowup): Promise<FollowupReceipt>;
  /** Same ownership requirement as recovery; classifies retained completed or
   * parked context without resuming execution or providing execution tools. */
  classifyRetainedFollowup?(runtimeRunId: string, followup: ConversationFollowup): Promise<FollowupReceipt>;
  runStatus(runRef: string): Promise<{ status: string }>;
  cancelRun(runRef: string): Promise<void>;
  awaitRun(runRef: string): Promise<ExecutorFinal>;
  /** Forget a finished run: the executor can no longer use its runRef. Does not call endRun. */
  releaseRun(runRef: string): void;
  /**
   * Ask the executor to drop its record of a run whose execution settled parked (waiting for the owner) WITHOUT
   * cancelling the Runtime run, then forget the parent-side entry exactly like {@link releaseRun}. Rejects
   * `executor_run_not_parked` when the execution is running, final or cancelled (the parent entry is kept);
   * resolves when the executor has no such record (`run_unknown` means the postcondition already holds) and also when
   * the parent has no entry for the ref (a repeat call), so repeating is safe. Other failures leave the parent entry untouched.
   */
  releaseParkedRun(runRef: string): Promise<void>;
  /**
   * Cancel, by Runtime run id, a run this executor released at its park (there is no run record to cancel through any more).
   * The executor only accepts ids it released itself for this parent: `executor_run_unknown` for any other id, including after an
   * executor restart (nothing then proves the run is the caller's). Also releases the run's knowledge scope and MCP mount.
   */
  cancelParkedRun(runtimeRunId: string): Promise<void>;
  /** Classify a follow-up against a run this executor released at its park, by Runtime run id (the paused-run classification, without a record). */
  classifyParkedFollowup(runtimeRunId: string, followup: ConversationFollowup): Promise<FollowupReceipt>;
  /** "executor_disconnected" when the run died with its session (bounded memory); else null. */
  failureOf(runRef: string): "executor_disconnected" | null;
  stop(): void;
}

interface Bound { admissionRef: string; runtimeRunId: string; executionRunId: string }
interface RunEntry {
  plugins: PluginDispatch | null;
  bind: ((ids: { runtimeRunId: string; executionRunId: string }) => Promise<string>) | null;
  binding: Promise<Bound> | null;
  bound: Bound | null;
  refused: boolean;
  /** The parent's own deadline for this run (personal runs); the executor's deadlineAt is clamped to it. null: no personal deadline. */
  deadlineAt: number | null;
  grantId: string | null;
  backupGrantId: string | null;
  trace: ((steps: TraceWireStep[]) => void) | null;
  events: ((batch: { runRound: number; batchSeq: number; events: unknown[] }) => Promise<void> | void) | null;
  machines: MachineExecutionPort | null;
  self: SelfExecutionPort | null;
  admin: AdminExecutionPort | null;
  agents: AgentCallExecutionPort | null;
  artifacts: AgentArtifactExecutionPort | null;
  skills: SkillsExecutionPort | null;
  loop: LoopExecutionPort | null;
  taskConnector: TaskConnectorToolPort | null;
  a2aInbox: A2aInboxToolPort | null;
  imagegen: ImagegenExecutionPort | null;
  /** `<digest>/<name>` -> snapshot directory the executor may fetch for this run; absent entries are refused. */
  skillSources: ReadonlyMap<string, string>;
  machineAbort: AbortController;
}
interface Session {
  channel: LinkChannel | null; admitted: boolean; live: boolean; ended: boolean; runs: Map<string, RunEntry>;
  pluginSupport?: Promise<boolean>;
  pluginSupported?: boolean;
  eventSupport: boolean | null;
  eventSupportRetry: ReturnType<typeof setTimeout> | null;
  parkSupport: boolean | null;
  authoritySupport?: boolean | null;
  parkStableScopes?: boolean;
  parkSupportRetry: ReturnType<typeof setTimeout> | null;
  /** The model configuration this session's executor was last served (`model.config`): what it can use until it reconnects. */
  served?: ServedModels;
}

const SOCKET_NAME = "executor.sock";
const MAX_TOMBSTONES = 1000;
const HANDSHAKE_MS = 5000;
const deny = (code: string): PersonalAuthorityDecision => ({ status: "deny", code });
const failedEvent = (code: string) => ({ kind: "failed" as const, payload: { error_code: code } });

function verifyDir(linkDir: string, gid: number): void {
  const bad = () => new ExecutorLinkError("executor_link_dir_invalid");
  let st;
  try { st = lstatSync(linkDir); } catch { throw bad(); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw bad();
  if (st.uid !== process.getuid!() || st.gid !== gid || (st.mode & 0o7777) !== 0o750) throw bad();
}
function removeStaleSocket(path: string): void {
  const bad = () => new ExecutorLinkError("executor_link_socket_invalid");
  let st;
  try { st = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw bad(); }
  if (!st.isSocket() || st.uid !== process.getuid!()) throw bad();
  try { unlinkSync(path); } catch { throw bad(); }
}

export async function startExecutorLinkServer(options: ExecutorLinkServerOptions): Promise<ExecutorLinkServer> {
  verifyDir(options.linkDir, options.linkGroupGid);
  const socketPath = join(options.linkDir, SOCKET_NAME);
  removeStaleSocket(socketPath);

  let current: Session | null = null;
  const tombstones = new Map<string, "executor_disconnected">();
  // missLimit may be Infinity (supervised local executor): pings continue but the session is never closed for silence, and the
  // stale-session takeover below (`intervalMs * Infinity` is Infinity, never NaN) only fires for a session whose channel is closed.
  const heartbeat = options.heartbeat ?? { intervalMs: 5_000, missLimit: DEFAULT_HEARTBEAT_TIMEOUT_MS / 5_000 };
  const followupProbes = new WeakMap<Session, Promise<boolean>>();
  const followupBindings = new WeakMap<RunEntry, { inputs: Map<string, string>; routed?: (route: FollowupRoute) => Promise<void> }>();
  const port = options.parentPort;

  const lookup = (session: Session, ref: string): RunEntry | null => (session.ended ? null : session.runs.get(ref) ?? null);

  function endSession(session: Session): void {
    if (session.ended) return;
    session.ended = true;
    if (session.eventSupportRetry !== null) { clearTimeout(session.eventSupportRetry); session.eventSupportRetry = null; }
    if (session.parkSupportRetry !== null) { clearTimeout(session.parkSupportRetry); session.parkSupportRetry = null; }
    const wasLive = session.live;
    session.live = false;
    if (current === session) current = null;
    for (const [ref, entry] of session.runs) {
      tombstones.set(ref, "executor_disconnected");
      if (tombstones.size > MAX_TOMBSTONES) tombstones.delete(tombstones.keys().next().value!);
      entry.refused = true;
      entry.machineAbort.abort();
      if (entry.backupGrantId !== null) {
        try { options.revokePrivateModel?.(entry.backupGrantId); } catch { /* best effort */ }
        entry.backupGrantId = null;
      }
      if (entry.grantId !== null) {
        try { options.revokePrivateModel?.(entry.grantId); } catch { /* best effort */ }
        entry.grantId = null;
      }
      if (entry.bound !== null) { try { options.endRun(entry.bound.admissionRef); } catch { /* the registry is best effort here */ } }
      try { options.onRunDropped?.(ref); } catch { /* observer failure never blocks teardown */ }
    }
    session.runs.clear();
    if (wasLive) { try { options.onSessionChange?.(false); } catch { /* observer failure never blocks teardown */ } }
  }

  /**
   * The deadline the parent port sees: never later than the parent's own deadline for the run. The executor is
   * untrusted, so a late or missing (null) deadlineAt it sends is replaced by the parent's.
   */
  function clampDeadline(session: Session, ref: string, requested: number | null): number | null {
    const own = lookup(session, ref)?.deadlineAt ?? null;
    if (own === null) return requested;
    return requested === null || requested > own ? own : requested;
  }

  /** The run's binding, only if it bound and the Runtime ids equal the bound ones. */
  function boundFor(session: Session, ref: string, ids: { runtimeRunId: string; executionRunId: string }): Bound | null {
    const entry = lookup(session, ref);
    const b = entry && !entry.refused ? entry.bound : null;
    return b && b.runtimeRunId === ids.runtimeRunId && b.executionRunId === ids.executionRunId ? b : null;
  }
  /** First call runs `bind` once (memoized); concurrent callers share it. A failure refuses the run for good. */
  async function bindOnce(session: Session, ref: string, ids: { runtimeRunId: string; executionRunId: string }): Promise<Bound> {
    ids = { runtimeRunId: ids.runtimeRunId, executionRunId: ids.executionRunId };
    const entry = lookup(session, ref);
    if (!entry || entry.refused || entry.bind === null) throw new Error("personal_binding_invalid");
    if (entry.binding === null) {
      const bind = entry.bind;
      entry.binding = (async () => {
        try {
          const admissionRef = await bind(ids);
          if (typeof admissionRef !== "string" || admissionRef === "") throw new Error("bind");
          if (session.ended || entry.refused) { try { options.endRun(admissionRef); } catch { /* best effort */ } throw new Error("bind"); }
          entry.bound = { admissionRef, ...ids };
          return entry.bound;
        } catch { entry.refused = true; throw new Error("personal_binding_invalid"); }
      })();
      entry.binding.catch(() => {});
    }
    const bound = await entry.binding;
    if (bound.runtimeRunId !== ids.runtimeRunId || bound.executionRunId !== ids.executionRunId) throw new Error("personal_binding_invalid");
    return bound;
  }

  /** Observation only: no arguments, admission references, upstream payloads or exception messages. */
  function personalTrace(session: Session, runRef: string, stage: string, detail: Record<string, string | number | boolean>, level: "info" | "warn" | "error" = "info"): void {
    const entry = session.ended ? null : session.runs.get(runRef);
    if (!entry?.trace) return;
    try { entry.trace([{ at: Date.now(), origin: "executor", kind: `personal.${stage}`, title: `个人工具桥接：${stage}`, level,
      detail: { ...detail, deadline_expired: entry.deadlineAt !== null && entry.deadlineAt <= Date.now(), deadline_remaining_ms: entry.deadlineAt === null ? -1 : Math.max(0, entry.deadlineAt - Date.now()) } }]); } catch { /* a trace sink never changes execution */ }
  }

  function registerHandlers(session: Session, channel: LinkChannel): void {
    channel.register(PARENT_METHODS.machineInvoke, {
      params: linkSchemas.machineParams, result: linkSchemas.machineResult, codes: [...MACHINE_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.machines === null || entry.machineAbort.signal.aborted) throw new MachineExecutionError("machine_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new MachineExecutionError("machine_timed_out");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.machines.invoke(p.operation, p.args, { signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new MachineExecutionError("machine_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new MachineExecutionError("machine_timed_out");
          return linkSchemas.machineResult.parse(result);
        } catch (error) {
          if (error instanceof MachineExecutionError) throw new MachineExecutionError(error.code);
          throw new MachineExecutionError("machine_execution_failed");
        } finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    // New describe fields are negotiated by method availability, preserving v2 peers' strict legacy result.
    const invokeSelf = async (p: z.output<typeof linkSchemas.selfParams>, ctx: MethodContext, extendedDescribe: boolean) => {
      const entry = lookup(session, p.runRef);
      if (!entry || entry.refused || entry.bound === null || entry.self === null || entry.machineAbort.signal.aborted) throw new SelfExecutionError("self_unavailable");
      if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new SelfExecutionError("self_timed_out");
      const expiry = new AbortController();
      const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
      timer?.unref?.();
      const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
      try {
        const result = await entry.self.invoke(p.operation, p.args, { signal, deadlineAt: entry.deadlineAt });
        if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new SelfExecutionError("self_cancelled");
        if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new SelfExecutionError("self_timed_out");
        if (p.operation === "describe") {
          const checked = selfDescribeResultSchema.parse(result);
          if (extendedDescribe) return checked;
          const { connected_accounts: _accounts, ...legacy } = checked;
          return { ...legacy, skills: { ...legacy.skills, default_provider: legacy.skills.default_provider === true } };
        }
        return linkSchemas.selfResult.parse(result);
      } catch (error) {
        if (error instanceof SelfExecutionError) {
          const code = `self_destination_unsupported_${error.details?.reason}`;
          if (error.code === "self_destination_unsupported" && (SELF_DESTINATION_LINK_CODES as readonly string[]).includes(code)) throw new Error(code);
          throw new SelfExecutionError(error.code);
        }
        throw new SelfExecutionError("self_failed");
      } finally { if (timer !== null) clearTimeout(timer); }
    };
    channel.register(PARENT_METHODS.selfInvoke, {
      params: linkSchemas.selfParams, result: linkSchemas.selfResult, codes: [...SELF_ERROR_CODES, ...SELF_DESTINATION_LINK_CODES],
      handler: (p, ctx) => invokeSelf(p, ctx, false),
    });
    channel.register(PARENT_METHODS.adminInvoke, {
      params: linkSchemas.adminParams, result: linkSchemas.adminResult, codes: [...ADMIN_LINK_CODES],
      handler: async (p, ctx) => {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.admin === null || entry.machineAbort.signal.aborted) throw new Error("admin_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new Error("admin_timed_out");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.admin.invoke(p.name, p.args, { signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new Error("admin_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new Error("admin_timed_out");
          if (result.ok && Buffer.byteLength(JSON.stringify(result.payload), "utf8") > ADMIN_RESULT_MAX_BYTES) {
            return { ok: false as const, code: "result_too_large", message: "结果过大，请缩小范围后重试。" };
          }
          return linkSchemas.adminResult.parse(result);
        } catch (error) {
          if (error instanceof Error && (ADMIN_LINK_CODES as readonly string[]).includes(error.message)) throw error;
          throw new Error("admin_unavailable");
        } finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.selfDescribeContext, {
      params: linkSchemas.runRefParams, result: selfDescribeResultSchema, codes: [...SELF_ERROR_CODES],
      handler: async (p, ctx) => selfDescribeResultSchema.parse(await invokeSelf({ ...p, operation: "describe", args: {} }, ctx, true)),
    });
    channel.register(PARENT_METHODS.agentsInvoke, {
      params: linkSchemas.agentsParams, result: linkSchemas.agentsResult, codes: [...AGENT_CALL_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.agents === null || entry.machineAbort.signal.aborted) throw new AgentCallError("agent_call_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new AgentCallError("agent_call_timed_out");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.agents.invoke(p.operation, p.args, { toolCallId: p.toolCallId, signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new AgentCallError("agent_call_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new AgentCallError("agent_call_timed_out");
          return linkSchemas.agentsResult.parse(result);
        } catch (error) {
          if (error instanceof AgentCallError) throw new AgentCallError(error.code);
          throw new AgentCallError("agent_call_failed");
        } finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.artifactsInvoke, {
      params: linkSchemas.artifactsParams, result: linkSchemas.artifactsResult, codes: [...AGENT_ARTIFACT_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.artifacts === null || entry.machineAbort.signal.aborted) throw new AgentArtifactError("agent_artifact_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new AgentArtifactError("agent_artifact_timed_out");
        // Reject a malformed or oversized file payload here so it never reaches the port.
        if (p.operation === "publish" && !agentArtifactLinkPublishSchema.safeParse({ operation: p.operation, args: p.args }).success) throw new AgentArtifactError("agent_artifact_invalid_input");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.artifacts.invoke(p.operation, p.args, { toolCallId: p.toolCallId, signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new AgentArtifactError("agent_artifact_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new AgentArtifactError("agent_artifact_timed_out");
          return linkSchemas.artifactsResult.parse(result);
        } catch (error) {
          if (error instanceof AgentArtifactError) throw new AgentArtifactError(error.code);
          throw new AgentArtifactError("agent_artifact_failed");
        } finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.taskConnectorInvoke, {
      params: linkSchemas.taskConnectorParams, result: linkSchemas.taskConnectorResult, codes: [...TASK_CONNECTOR_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.taskConnector === null || entry.machineAbort.signal.aborted) throw new TaskConnectorToolError("task_connector_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new TaskConnectorToolError("task_connector_timed_out");
        const parsed = taskConnectorArgsSchemas[p.operation].safeParse(p.args);
        if (!parsed.success) throw new TaskConnectorToolError("task_connector_invalid_input");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.taskConnector.invoke(p.operation, parsed.data, { toolCallId: p.toolCallId, signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new TaskConnectorToolError("task_connector_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new TaskConnectorToolError("task_connector_timed_out");
          return taskConnectorResultSchema.parse(result);
        } catch (error) { if (error instanceof TaskConnectorToolError) throw error; throw new TaskConnectorToolError("task_connector_failed"); }
        finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.a2aInboxInvoke, {
      params: linkSchemas.a2aInboxParams, result: linkSchemas.a2aInboxResult, codes: [...A2A_INBOX_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.a2aInbox === null || entry.machineAbort.signal.aborted) throw new A2aInboxToolError("a2a_inbox_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new A2aInboxToolError("a2a_inbox_timed_out");
        const parsed = a2aInboxArgsSchemas[p.operation].safeParse(p.args);
        if (!parsed.success) throw new A2aInboxToolError("a2a_inbox_invalid_input");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.a2aInbox.invoke(p.operation, parsed.data, { toolCallId: p.toolCallId, signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new A2aInboxToolError("a2a_inbox_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new A2aInboxToolError("a2a_inbox_timed_out");
          return a2aInboxResultSchema.parse(result);
        } catch (error) { if (error instanceof A2aInboxToolError) throw error; throw new A2aInboxToolError("a2a_inbox_failed"); }
        finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.imagegenInvoke, {
      params: linkSchemas.imagegenParams, result: linkSchemas.imagegenResult, codes: [...IMAGEGEN_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.imagegen === null || entry.machineAbort.signal.aborted) throw new ImagegenCapabilityError("imagegen_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new ImagegenCapabilityError("imagegen_timed_out");
        const parsed = imagegenArgsSchemas[p.operation].safeParse(p.args);
        if (!parsed.success) throw new ImagegenCapabilityError("imagegen_invalid_input");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.imagegen.invoke(p.operation, parsed.data, { toolCallId: p.toolCallId, signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new ImagegenCapabilityError("imagegen_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new ImagegenCapabilityError("imagegen_timed_out");
          return imagegenResultSchema.parse(result);
        } catch (error) { if (error instanceof ImagegenCapabilityError) throw error; throw new ImagegenCapabilityError("imagegen_failed"); }
        finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.loopsInvoke, {
      params: linkSchemas.loopsParams, result: linkSchemas.loopsResult, codes: [...LOOP_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.loop === null || entry.machineAbort.signal.aborted) throw new LoopExecutionError("agent_loop_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new LoopExecutionError("agent_loop_timed_out");
        const parsed = loopArgsSchemas[p.operation].safeParse(p.args);
        if (!parsed.success) throw new LoopExecutionError("agent_loop_invalid_input");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          const result = await entry.loop.invoke(p.operation, parsed.data, { toolCallId: p.toolCallId, signal, deadlineAt: entry.deadlineAt });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new LoopExecutionError("agent_loop_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new LoopExecutionError("agent_loop_timed_out");
          return loopResultSchema.parse(result);
        } catch (error) { if (error instanceof LoopExecutionError) throw error; throw new LoopExecutionError("agent_loop_failed"); }
        finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.skillsInvoke, {
      params: linkSchemas.skillsParams, result: linkSchemas.skillsResult, codes: [...SELF_ERROR_CODES],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null || entry.skills === null || entry.machineAbort.signal.aborted) throw new SelfExecutionError("self_unavailable");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new SelfExecutionError("self_timed_out");
        const expiry = new AbortController();
        const timer = entry.deadlineAt === null ? null : setTimeout(() => expiry.abort(), Math.min(entry.deadlineAt - Date.now(), 2_147_483_647));
        timer?.unref?.();
        const signal = AbortSignal.any([ctx.signal, entry.machineAbort.signal, expiry.signal]);
        try {
          // Identity (subject, revision, session) is never taken from the executor: the parent derives it from the tracked run.
          const result = await entry.skills.invoke(p.operation, p.args, { signal, deadlineAt: entry.deadlineAt, runId: p.context.run_id, callId: p.context.call_id });
          if (lookup(session, p.runRef) !== entry || entry.machineAbort.signal.aborted || ctx.signal.aborted) throw new SelfExecutionError("self_cancelled");
          if (expiry.signal.aborted || (entry.deadlineAt !== null && entry.deadlineAt <= Date.now())) throw new SelfExecutionError("self_timed_out");
          return linkSchemas.skillsResult.parse(result);
        } catch (error) {
          if (error instanceof SelfExecutionError) throw new SelfExecutionError(error.code);
          throw new SelfExecutionError("self_failed");
        } finally { if (timer !== null) clearTimeout(timer); }
      },
    });
    channel.register(PARENT_METHODS.skillsFetch, {
      params: linkSchemas.skillFetchParams, result: linkSchemas.skillFetchResult, codes: ["skill_fetch_denied", "skill_fetch_failed"],
      async handler(p) {
        // Only (digest, name) pairs registered for this live run; the directory comes from the parent's own registry, never the request.
        const entry = lookup(session, p.runRef);
        const dir = entry?.skillSources.get(skillSourceKey(p.digest, p.name));
        if (!entry || entry.refused || entry.machineAbort.signal.aborted || dir === undefined) throw new SkillFetchError("skill_fetch_denied");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new SkillFetchError("skill_fetch_denied");
        try { return readSkillPackagePage(dir, p.cursor); }
        catch (error) { throw new SkillFetchError(error instanceof SkillFetchError ? error.code : "skill_fetch_failed"); }
      },
    });
    channel.register("personal.bindRun", {
      params: linkSchemas.bindParams, result: linkSchemas.empty, codes: ["personal_binding_invalid"],
      async handler(p, ctx) {
        const started = Date.now();
        personalTrace(session, p.runRef, "bind.started", {});
        try {
          const bound = await bindOnce(session, p.runRef, p);
          await port.bindRun({ admissionRef: bound.admissionRef }, { runtimeRunId: p.runtimeRunId, executionRunId: p.executionRunId, signal: ctx.signal });
          personalTrace(session, p.runRef, "bind.completed", { elapsed_ms: Date.now() - started });
        } catch {
          personalTrace(session, p.runRef, "bind.failed", { reason: "binding_rejected", elapsed_ms: Date.now() - started }, "error");
          throw new Error("personal_binding_invalid");
        }
        return {};
      },
    });
    channel.register("personal.authorize", {
      params: linkSchemas.authorizeParams, result: linkSchemas.decision, codes: [],
      async handler(p, ctx) {
        const started = Date.now();
        const facts = { action_id: p.action.actionId, call_id: p.callId, phase: p.phase };
        personalTrace(session, p.runRef, "authorize.started", facts);
        const bound = boundFor(session, p.runRef, p);
        if (!bound) { personalTrace(session, p.runRef, "authorize.failed", { ...facts, reason: "binding_invalid" }, "error"); return deny("personal_binding_invalid"); }
        try {
          const decision = await port.authorize({ admissionRef: bound.admissionRef },
            { runtimeRunId: p.runtimeRunId, executionRunId: p.executionRunId, callId: p.callId, deadlineAt: clampDeadline(session, p.runRef, p.deadlineAt), signal: ctx.signal },
            { actionId: p.action.actionId, arguments: p.action.arguments as never }, p.phase);
          const parsed = linkSchemas.decision.parse(decision);
          personalTrace(session, p.runRef, "authorize.completed", { ...facts, status: parsed.status, ...(parsed.status === "deny" && /^[a-z][a-z0-9_]{0,63}$/.test(parsed.code) ? { reason: parsed.code } : {}), elapsed_ms: Date.now() - started });
          return parsed;
        } catch { personalTrace(session, p.runRef, "authorize.failed", { ...facts, reason: "authority_unavailable", elapsed_ms: Date.now() - started }, "error"); return deny("personal_authority_unavailable"); }
      },
    });
    channel.register("personal.execute", {
      params: linkSchemas.executeParams, stream: linkSchemas.event, codes: [],
      async *handler(p, ctx) {
        const started = Date.now();
        const facts = { action_id: p.action.actionId, call_id: p.callId };
        personalTrace(session, p.runRef, "execute.started", facts);
        const bound = boundFor(session, p.runRef, p);
        if (!bound) { personalTrace(session, p.runRef, "execute.failed", { ...facts, reason: "binding_invalid" }, "error"); yield failedEvent("personal_binding_invalid"); return; }
        let terminal = false, driverThrew = false;
        try {
          const events = port.execute({ admissionRef: bound.admissionRef },
            { runtimeRunId: p.runtimeRunId, executionRunId: p.executionRunId, callId: p.callId, deadlineAt: clampDeadline(session, p.runRef, p.deadlineAt), signal: ctx.signal,
              attemptId: p.attemptId, leaseGeneration: p.leaseGeneration, cancellationRevision: p.cancellationRevision },
            { actionId: p.action.actionId, arguments: p.action.arguments as never });
          for await (const raw of events) {
            const event = linkSchemas.event.parse(raw);
            if (event.kind !== "progress") {
              terminal = true;
              const errorCode = event.payload.error_code;
              personalTrace(session, p.runRef, "execute.completed", { ...facts, outcome: event.kind, ...(typeof errorCode === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(errorCode) ? { error_code: errorCode } : {}), elapsed_ms: Date.now() - started }, event.kind === "completed" ? "info" : "warn");
            }
            yield event;
            if (terminal) return;
          }
        } catch { driverThrew = true; /* fall through to the uncertain terminal */ }
        if (!terminal) personalTrace(session, p.runRef, "execute.failed", { ...facts, reason: ctx.signal.aborted ? "call_cancelled" : driverThrew ? "driver_exception" : "driver_no_terminal", elapsed_ms: Date.now() - started }, "error");
        if (!terminal && !ctx.signal.aborted) yield { kind: "unknown_outcome" as const, payload: { error_code: "personal_driver_failed" } };
      },
    });
    channel.register(PARENT_METHODS.pluginExecute, {
      params:pluginCommandRequestSchema,result:pluginCommandResultSchema,codes:["plugin_command_refused","plugin_command_failed"],
      async handler(p,ctx) {
        const entry=lookup(session,p.runRef);
        if(!entry || entry.refused || entry.bound===null || entry.plugins===null ||
          (entry.deadlineAt!==null && entry.deadlineAt<=Date.now()) ||
          !entry.plugins.snapshot.some(e=>e.preparation?.documentsReady && e.commandBindings.some(b=>b.id===p.bindingId))) throw new Error("plugin_command_refused");
        try { return pluginCommandResultSchema.parse(await entry.plugins.execute(p.bindingId,p.argv,{signal:AbortSignal.any([ctx.signal,entry.machineAbort.signal]),...(p.stdinBase64===undefined?{}:{stdinBase64:p.stdinBase64})})); }
        catch {throw new Error("plugin_command_failed");}
      },
    });
    channel.register(PARENT_METHODS.nativeCli, {
      params: linkSchemas.nativeCliParams, result: linkSchemas.nativeCliResult,
      codes: ["personal_binding_invalid", "personal_native_cli_failed"],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null) throw new Error("personal_native_cli_failed");
        // A plugin-aware run must use its captured binding route, even if the executor calls the old RPC.
        if (entry.plugins !== null) throw new Error("personal_native_cli_failed");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new Error("personal_native_cli_failed");
        if (options.nativeCli === undefined) throw new Error("personal_native_cli_failed");
        try {
          const result = await options.nativeCli({ runRef: p.runRef }, p.cli, p.argv, { signal: ctx.signal, ...(p.stdinBase64===undefined?{}:{stdinBase64:p.stdinBase64}) });
          return linkSchemas.nativeCliResult.parse(result);
        } catch (error) {
          if (error instanceof Error && error.message === "personal_native_cli_failed") throw error;
          throw new Error("personal_native_cli_failed");
        }
      },
    });
    channel.register(PARENT_METHODS.dwsGate, {
      params: linkSchemas.dwsGateParams, result: linkSchemas.nativeCliResult,
      codes: ["personal_binding_invalid", "personal_native_cli_failed"],
      async handler(p, ctx) {
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null) throw new Error("personal_native_cli_failed");
        if (entry.deadlineAt !== null && entry.deadlineAt <= Date.now()) throw new Error("personal_native_cli_failed");
        if (options.dwsGate === undefined) throw new Error("personal_native_cli_failed");
        try {
          const result = await options.dwsGate({ runRef: p.runRef }, p.argv, { signal: AbortSignal.any([ctx.signal, entry.machineAbort.signal]), ...(p.stdinBase64 === undefined ? {} : { stdinBase64: p.stdinBase64 }) });
          return linkSchemas.nativeCliResult.parse(result);
        } catch (error) {
          if (error instanceof Error && error.message === "personal_native_cli_failed") throw error;
          throw new Error("personal_native_cli_failed");
        }
      },
    });
    channel.register("inspection.readiness", {
      params: linkSchemas.readinessParams, result: linkSchemas.readiness, codes: ["inspection_run_unknown", "inspection_readiness_failed"],
      async handler(p) {
        const started = Date.now();
        const facts = { action_id: p.actionId };
        personalTrace(session, p.runRef, "readiness.started", facts);
        const entry = lookup(session, p.runRef);
        if (!entry || entry.refused || entry.bound === null) {
          personalTrace(session, p.runRef, "readiness.failed", { ...facts, reason: "run_unbound" }, "error");
          throw new Error("inspection_run_unknown");
        }
        try {
          const result = linkSchemas.readiness.parse(await options.readiness({ runRef: p.runRef }, p.actionId));
          personalTrace(session, p.runRef, "readiness.completed", { ...facts, elapsed_ms: Date.now() - started });
          return result;
        } catch {
          personalTrace(session, p.runRef, "readiness.failed", { ...facts, reason: "readiness_unavailable", elapsed_ms: Date.now() - started }, "error");
          throw new Error("inspection_readiness_failed");
        }
      },
    });
    channel.register("run.trace", {
      params: linkSchemas.traceParams, result: linkSchemas.empty, codes: [],
      async handler(p) {
        // Observation only. An unknown or released run is ignored and the answer never varies, so it tells the executor nothing.
        const sink = session.ended ? null : session.runs.get(p.runRef)?.trace ?? null;
        if (sink !== null) { try { sink(p.steps); } catch { /* a failing observer never reaches the executor */ } }
        return {};
      },
    });
    channel.register(PARENT_METHODS.followupRouted, {
      params: linkSchemas.followupRoutedParams, result: linkSchemas.empty, codes: ["followup_unbound", "followup_delivery_failed"],
      async handler(p) {
        const entry = lookup(session, p.runRef);
        const binding = entry && followupBindings.get(entry);
        if (!entry || entry.refused || !binding?.routed || !binding.inputs.has(p.route.followup_id)) throw new Error("followup_unbound");
        try { await binding.routed(p.route); } catch { throw new Error("followup_delivery_failed"); }
        return {};
      },
    });
    channel.register("run.events", {
      params: linkSchemas.eventsParams, result: linkSchemas.empty, codes: [],
      async handler(p) {
        const sink = session.ended ? null : session.runs.get(p.runRef)?.events ?? null;
        if (sink !== null) await sink({ runRound: p.runRound, batchSeq: p.batchSeq, events: p.events });
        return {};
      },
    });
    if (options.modelConfig !== undefined) {
      const provide = options.modelConfig;
      channel.register("model.config", {
        params: linkSchemas.empty, result: linkSchemas.modelConfig, codes: ["model_config_unavailable"],
        async handler() {
          try {
            const config = linkSchemas.modelConfig.parse(await provide());
            if (JSON.stringify(config).length > MAX_MODEL_CONFIG_BYTES) throw new Error("size");
            session.served = { digest: executorModelConfigDigest(config), modelIds: new Set(Object.keys(config.runtimeModels.catalog)) };
            try { options.onModelConfigServed?.(); } catch { /* an observer never refuses the config */ }
            return config;
          } catch { throw new Error("model_config_unavailable"); }
        },
      });
    }
    channel.register("model.token", {
      params: linkSchemas.empty, result: linkSchemas.modelToken, codes: ["model_token_unavailable"],
      async handler() {
        try { return linkSchemas.modelToken.parse(await options.modelToken()); }
        catch { throw new Error("model_token_unavailable"); }
      },
    });
  }

  /** Optional RPC keeps the original strict handshake compatible with both older ends. */
  async function probeEventSupport(session: Session): Promise<void> {
    if (session.ended || !session.live || session.channel === null) return;
    try {
      await session.channel.call(EXECUTOR_METHODS.eventSupport, {}, { result: linkSchemas.eventSupport, deadlineAt: Date.now() + 2_000 });
      if (!session.ended) session.eventSupport = true;
    } catch (error) {
      if (session.ended) return;
      if (error instanceof LinkError && error.code === "link_method_unknown") { session.eventSupport = false; return; }
      session.eventSupportRetry = setTimeout(() => { session.eventSupportRetry = null; void probeEventSupport(session); }, 1_000);
      (session.eventSupportRetry as { unref?: () => void }).unref?.();
    }
  }

  /** Same pattern as the event probe: an executor that does not know run.parkSupport is an old one. */
  async function probeParkSupport(session: Session): Promise<void> {
    if (session.ended || !session.live || session.channel === null) return;
    try {
      const probed = await session.channel.call(EXECUTOR_METHODS.parkSupport, {}, { result: linkSchemas.parkSupport, deadlineAt: Date.now() + 2_000 });
      if (!session.ended) { session.parkStableScopes = (probed as { stableScopes?: unknown } | undefined)?.stableScopes === true; session.parkSupport = true; }
      // Step 3: only asked of an executor that parks; an old one answers link_method_unknown (= false).
      try {
        const answer = await session.channel.call(EXECUTOR_METHODS.authoritySupport, {}, { result: linkSchemas.authoritySupport, deadlineAt: Date.now() + 5_000 });
        if (!session.ended) session.authoritySupport = (answer as { supported: boolean }).supported;
      } catch (error) {
        if (error instanceof LinkError && error.code === "link_method_unknown") session.authoritySupport = false;
      }
    } catch (error) {
      if (session.ended) return;
      if (error instanceof LinkError && error.code === "link_method_unknown") { session.parkSupport = false; return; }
      session.parkSupportRetry = setTimeout(() => { session.parkSupportRetry = null; void probeParkSupport(session); }, 1_000);
      (session.parkSupportRetry as { unref?: () => void }).unref?.();
    }
  }

  function probePluginSupport(session:Session):Promise<boolean> {
    if(session.ended || !session.live || session.channel===null)return Promise.reject(new ExecutorLinkError("executor_disconnected"));
    session.pluginSupport ??= (async()=>{
      let supported:boolean;
      try {await session.channel!.call(EXECUTOR_METHODS.pluginSupport,{}, {result:pluginSupportResultSchema,deadlineAt:Date.now()+5000});supported=true;}
      catch(error){if(error instanceof LinkError&&error.code==="link_method_unknown")supported=false;else throw error;}
      if(current!==session || session.ended || !session.live)throw new ExecutorLinkError("executor_disconnected");
      session.pluginSupported=supported;return supported;
    })();
    const pending=session.pluginSupport;
    void pending.catch(()=>{if(session.pluginSupport===pending)delete session.pluginSupport;});
    return pending;
  }

  const handlers = bunLinkSocketHandlers((transport) => {
    const session: Session = { channel: null, admitted: false, live: false, ended: false, runs: new Map(), eventSupport: null, eventSupportRetry: null, parkSupport: null, parkSupportRetry: null };
    const channel = new LinkChannel({
      side: "server", secret: options.secret, transport, maxQueuedWriteBytes: MAX_FRAME_BYTES + 4,
      admit: () => {
        if (current !== null && !current.ended) {
          // A new authenticated executor means the old process is gone or replaced: take over a session whose channel is
          // already closed or that has been silent for a full heartbeat window. A genuinely live session still wins.
          const stale = current;
          const silentFor = stale.channel === null ? Number.POSITIVE_INFINITY : Date.now() - stale.channel.lastReceivedAt;
          if (stale.channel !== null && !stale.channel.isClosed && !(stale.live && silentFor > heartbeat.intervalMs * heartbeat.missLimit)) return "link_busy";
          endSession(stale);
          try { stale.channel?.close(); } catch { /* already closed */ }
        }
        current = session; session.admitted = true;
        return null;
      },
      onClose: (code) => {
        clearTimeout(timer);
        if (!session.admitted || session.ended) return;
        const diagnostic = {
          code,
          silenceMs: Math.max(0, Date.now() - channel.lastReceivedAt),
          affectedRunCount: session.runs.size,
        };
        try {
          if (options.onDisconnect) options.onDisconnect(diagnostic);
          else log("warn", "executor-link", "session_closed", diagnostic);
        } catch { /* diagnostic failure never blocks teardown */ }
        endSession(session);
      },
    });
    session.channel = channel;
    registerHandlers(session, channel);
    const timer = setTimeout(() => { if (!session.live) channel.close(); }, HANDSHAKE_MS);
    (timer as { unref?: () => void }).unref?.();
    channel.ready.then(() => {
      clearTimeout(timer);
      if (session.ended || channel.isClosed) return;
      session.live = true;
      channel.startHeartbeat(heartbeat.intervalMs, heartbeat.missLimit, {
        onMissed: (missed, silenceMs) => {
          log("warn", "executor-link", "heartbeat_slow", { missed, silenceMs, activeRunCount: session.runs.size });
        },
      });
      try { options.onSessionChange?.(true); } catch { /* observer failure never blocks the session */ }
      void probeEventSupport(session);
      void probeParkSupport(session);
    }, () => { clearTimeout(timer); });
    return channel;
  });

  const previousUmask = process.umask(0o117);
  let listener;
  try { listener = Bun.listen({ unix: socketPath, socket: handlers }); }
  catch { throw new ExecutorLinkError("executor_link_listen_failed"); }
  finally { process.umask(previousUmask); }
  try {
    chownSync(socketPath, process.getuid!(), options.linkGroupGid);
    chmodSync(socketPath, 0o660);
    const st = lstatSync(socketPath);
    if (!st.isSocket() || st.uid !== process.getuid!() || st.gid !== options.linkGroupGid || (st.mode & 0o777) !== 0o660) throw new Error("socket");
  } catch {
    listener.stop(true);
    try { unlinkSync(socketPath); } catch { /* already gone */ }
    throw new ExecutorLinkError("executor_link_socket_invalid");
  }

  // ------------------------------------------------------------ parent -> executor API

  function liveSession(): Session {
    if (current === null || !current.live || current.ended || current.channel === null) throw new ExecutorLinkError("executor_unavailable");
    return current;
  }
  function mapError(session: Session, error: unknown): ExecutorLinkError {
    if (session.ended) return new ExecutorLinkError("executor_disconnected");
    if (error instanceof ExecutorLinkError) return error;
    if (error instanceof LinkError) {
      if (error.code === "link_closed" || error.code === "link_heartbeat_lost") return new ExecutorLinkError("executor_disconnected");
      if (error.code === "run_unknown") return new ExecutorLinkError("executor_run_unknown");
      if (error.code === "run_failed") return new ExecutorLinkError("executor_run_failed");
      if (error.code === "run_not_parked") return new ExecutorLinkError("executor_run_not_parked");
      if (error.code === "plugin_namespace_conflict") return new ExecutorLinkError("executor_plugin_namespace_conflict");
      if (error.code === "park_scope_revoked") return new ExecutorLinkError("executor_park_scope_revoked");
      if (error.code === "park_scope_pinned_before_upgrade") return new ExecutorLinkError("executor_park_scope_pinned_before_upgrade");
    }
    return new ExecutorLinkError("executor_call_failed");
  }
  async function rpc<T>(session: Session, method: string, params: unknown, schema: z.ZodType<T, z.ZodTypeDef, unknown>, incompatibleParams?: "executor_knowledge_unsupported" | "executor_mcp_unsupported"): Promise<T> {
    try { return schema.parse(await session.channel!.call(method, params, { result: schema })); }
    catch (error) {
      if (!session.ended && incompatibleParams !== undefined && error instanceof LinkError && error.code === "link_params_invalid") {
        throw new ExecutorLinkError(incompatibleParams);
      }
      throw mapError(session, error);
    }
  }
  function ownRun(ref: string): { session: Session; entry: RunEntry } {
    const session = liveSession();
    const entry = lookup(session, ref);
    if (!entry) throw new ExecutorLinkError("executor_run_unknown");
    return { session, entry };
  }

  function assertFollowupSession(session: Session): void {
    if (current !== session || session.ended || !session.live || !session.channel || session.channel.isClosed) throw new ExecutorLinkError("executor_disconnected");
  }

  async function followupSupported(session: Session): Promise<boolean> {
    let probe = followupProbes.get(session);
    if (!probe) {
      probe = session.channel!.call(EXECUTOR_METHODS.followupSupport, {}, { result: linkSchemas.followupSupport, deadlineAt: Date.now() + 2_000 })
        .then(value => linkSchemas.followupSupport.parse(value).supported).catch(error => {
          if (error instanceof LinkError && error.code === "link_method_unknown") return false;
          followupProbes.delete(session); throw mapError(session, error);
        });
      followupProbes.set(session, probe);
    }
    const supported = await probe;
    assertFollowupSession(session);
    return supported;
  }

  function checkedFollowupReceipt(receipt: FollowupReceipt, id: string): FollowupReceipt {
    if (receipt.followupId !== id || (receipt.route && receipt.route.followup_id !== id)) throw new ExecutorLinkError("executor_call_failed");
    return receipt;
  }

  async function followupCall(ref: string, value: ConversationFollowup, classify: boolean): Promise<FollowupReceipt> {
    const { session, entry } = ownRun(ref);
    const followup = conversationFollowupSchema.parse(value);
    const supported = await followupSupported(session);
    if (lookup(session, ref) !== entry || entry.refused) throw new ExecutorLinkError("executor_run_unknown");
    if (!supported) return { status: "unsupported", followupId: followup.id };
    const binding = followupBindings.get(entry);
    if (!binding) throw new ExecutorLinkError("executor_call_failed");
    const digest = createHash("sha256").update(JSON.stringify(followup)).digest("hex");
    const previous = binding.inputs.get(followup.id);
    if (previous !== undefined && previous !== digest) throw new ExecutorLinkError("executor_call_failed");
    binding.inputs.set(followup.id, digest);
    const receipt = await rpc(session, classify ? EXECUTOR_METHODS.classifyFollowup : EXECUTOR_METHODS.steer, { runRef: ref, followup }, linkSchemas.followupReceipt);
    assertFollowupSession(session);
    if (lookup(session, ref) !== entry || entry.refused) throw new ExecutorLinkError("executor_run_unknown");
    return checkedFollowupReceipt(receipt, followup.id);
  }

  async function parkedClassifyCall(runtimeRunId: string, value: ConversationFollowup): Promise<FollowupReceipt> {
    const session = liveSession();
    const params = linkSchemas.followupRecoveryParams.parse({ runtimeRunId, followup: value });
    if (!await followupSupported(session)) return { status: "unsupported", followupId: params.followup.id };
    try {
      const raw = await session.channel!.call(EXECUTOR_METHODS.classifyParked, params, { result: linkSchemas.followupReceipt, deadlineAt: Date.now() + 60_000 });
      assertFollowupSession(session);
      const receipt = checkedFollowupReceipt(linkSchemas.followupReceipt.parse(raw), params.followup.id);
      if (receipt.status === "accepted" && !receipt.route) throw new ExecutorLinkError("executor_call_failed");
      return receipt;
    } catch (error) {
      assertFollowupSession(session);
      if (error instanceof LinkError && error.code === "link_method_unknown") return { status: "unsupported", followupId: params.followup.id };
      throw mapError(session, error);
    }
  }

  async function retainedFollowupCall(runtimeRunId: string, value: ConversationFollowup, classify: boolean): Promise<FollowupReceipt> {
    const session = liveSession();
    const params = linkSchemas.followupRecoveryParams.parse({ runtimeRunId, followup: value });
    if (!await followupSupported(session)) return { status: "unsupported", followupId: params.followup.id };
    try {
      // Pin this read/classification to the captured authenticated session.
      // Never retry against a replacement or fall back to ordinary steering.
      const method = classify ? EXECUTOR_METHODS.classifyRetainedFollowup : EXECUTOR_METHODS.recoverFollowup;
      const raw = await session.channel!.call(method, params, { result: linkSchemas.followupReceipt, deadlineAt: Date.now() + (classify ? 60_000 : 10_000) });
      assertFollowupSession(session);
      const receipt = checkedFollowupReceipt(linkSchemas.followupReceipt.parse(raw), params.followup.id);
      if (classify && receipt.status === "accepted" && !receipt.route) throw new ExecutorLinkError("executor_call_failed");
      return receipt;
    } catch (error) {
      assertFollowupSession(session);
      if (error instanceof LinkError && error.code === "link_method_unknown") return { status: "unsupported", followupId: params.followup.id };
      throw mapError(session, error);
    }
  }

  /** Parent-side bookkeeping for a run the executor no longer holds (shared by releaseRun and releaseParkedRun). */
  function dropParentRun(ref: string): void {
    const entry = current?.runs.get(ref);
    entry?.machineAbort.abort();
    if (entry?.backupGrantId) {
      try { options.revokePrivateModel?.(entry.backupGrantId); } catch { /* best effort */ }
      entry.backupGrantId = null;
  }
  if (entry?.grantId) {
    try { options.revokePrivateModel?.(entry.grantId); } catch { /* best effort */ }
    entry.grantId = null;
  }
  current?.runs.delete(ref);
  }

  return {
    isLive: () => current !== null && current.live && !current.ended,
    modelConfigServed: () => current !== null && current.live && !current.ended ? current.served ?? null : null,
    activeRunCount: () => current !== null && !current.ended ? current.runs.size : 0,
    eventSupport: () => current !== null && current.live && !current.ended ? current.eventSupport : null,
    parkSupport: () => current !== null && current.live && !current.ended ? current.parkSupport : null,
    authoritySupport: () => current !== null && current.live && !current.ended ? current.authoritySupport ?? null : null,
    parkStableScopes: () => current !== null && current.live && !current.ended && current.parkStableScopes === true,
    pluginSupport:()=>current!==null&&current.live&&!current.ended?current.pluginSupported??null:null,
    probePluginSupport:()=>probePluginSupport(liveSession()),
    async seedWorkspace(input) {
      // Best effort by contract: callers keep the schedule usable when the executor is old or offline.
      return await rpc(liveSession(), EXECUTOR_METHODS.seedWorkspace, input, linkSchemas.workspaceSeedResult);
    },
    async dispatchRun(args) {
      let dispatchSent = false;
      try {
      const { chatOnly, plugins, input, nativeCliGuidance, personal, privateModel, backupPrivateModel, trace, events, machines, self, selfMemory, selfBackground, admin, adminOperator, agents, artifacts, skills, loop, taskConnector, a2aInbox, imagegen, workspace, session: privateSession, knowledge, mcp, skillPackages, continuation }=args;
      if ((machines !== undefined || self !== undefined || admin !== undefined || agents !== undefined || artifacts !== undefined || skills !== undefined || loop !== undefined || taskConnector !== undefined || a2aInbox !== undefined || imagegen !== undefined) && personal === null) throw new ExecutorLinkError("executor_call_failed");
      const parsedKnowledge = knowledge == null ? null : personalKnowledgeGrantSchema.safeParse(knowledge);
      if (parsedKnowledge !== null && (personal === null || !parsedKnowledge.success)) throw new ExecutorLinkError("executor_call_failed");
      const parsedMcp = mcp == null ? null : mcpRunGrantSchema.safeParse(mcp);
      if (parsedMcp !== null && (personal === null || !parsedMcp.success)) throw new ExecutorLinkError("executor_call_failed");
      const parsedSkillScope = skillPackages == null ? null : skillScopeWireSchema.safeParse({ agent: skillPackages.agent, extra: skillPackages.extra });
      const skillSources = new Map<string, string>();
      if (parsedSkillScope !== null) {
        if (personal === null || !parsedSkillScope.success) throw new ExecutorLinkError("executor_call_failed");
        for (const source of skillPackages!.sources) skillSources.set(skillSourceKey(source.digest, source.name), source.dir);
        if ([...parsedSkillScope.data.agent, ...parsedSkillScope.data.extra].some(ref => !skillSources.has(skillSourceKey(ref.digest, ref.name)))) throw new ExecutorLinkError("executor_call_failed");
      }
      if (privateSession !== undefined && privateSession !== null && (personal === null || !linkSchemas.dispatchParams.shape.session.unwrap().unwrap().safeParse(privateSession).success)) {
        throw new ExecutorLinkError("executor_call_failed");
      }
      if (workspace !== undefined && (personal === null || !executorWorkspaceScopeSchema.safeParse(workspace).success)) throw new ExecutorLinkError("executor_call_failed");
      const session = liveSession();
      // A continuation may ask for the reference of the round that parked; any other dispatch mints a fresh one.
      const reuse = continuation?.runRef;
      if (reuse !== undefined && (!runRef.safeParse(reuse).success || session.runs.has(reuse) || tombstones.has(reuse))) throw new ExecutorLinkError("executor_call_failed");
      const ref = reuse ?? randomBytes(24).toString("base64url");
      const wireContinuation = continuation === undefined ? undefined : { baseCorrelationId: continuation.baseCorrelationId, ...(continuation.instructionRevision === undefined ? {} : { instructionRevision: continuation.instructionRevision }),
        ...(continuation.personalAuthority === undefined ? {} : { personalAuthority: continuation.personalAuthority }) };
      let grantId: string | null = null;
      let backupGrantId: string | null = null;
      if (privateModel !== undefined && privateModel !== null) {
        if (!options.grantPrivateModel) throw new Error("private_model_unavailable");
        grantId = options.grantPrivateModel({ principal: "agent-executor", route: privateModel.route });
      }
      try {
        if (backupPrivateModel != null) {
          if (!options.grantPrivateModel) throw new Error("private_model_unavailable");
          backupGrantId = options.grantPrivateModel({ principal: "agent-executor", route: backupPrivateModel.route });
        }
      } catch (error) { if (grantId !== null) options.revokePrivateModel?.(grantId); throw error; }
      const entry: RunEntry = { plugins: null, bind: personal?.bind ?? null, binding: null, bound: null, refused: false, deadlineAt: personal?.deadlineAt ?? null, grantId, backupGrantId, trace: trace ?? null, events: events ?? null, machines: machines ?? null, self: self ?? null, admin: admin ?? null, agents: agents ?? null, artifacts: artifacts ?? null, skills: skills ?? null, loop: loop ?? null, taskConnector: taskConnector ?? null, a2aInbox: a2aInbox ?? null, imagegen: imagegen ?? null, skillSources, machineAbort: new AbortController() };
      session.runs.set(ref, entry);
      followupBindings.set(entry, { inputs: new Map(), ...(args.followupRouted ? { routed: args.followupRouted } : {}) });
      try {
        let pluginFields: {pluginPreparationId:string;pluginSnapshot:PluginRunSnapshot} | undefined;
        if (plugins !== undefined) {
          if(await probePluginSupport(session)) {
            const snapshot=pluginRunSnapshotSchema.parse(plugins.snapshot);
            const packages=validatePluginResourceTransfers(plugins.packages);
            if(snapshot.length!==packages.length || snapshot.some(e=>!packages.some(p=>JSON.stringify(p.ref)===JSON.stringify(e.ref) && JSON.stringify([...p.skillIds].sort())===JSON.stringify([...e.skillIds].sort())))) throw new Error("plugin_preparation_invalid");
            const preparationId=randomBytes(24).toString("base64url");
            const sessionId=(await session.channel!.ready).sessionId;
            const response=await session.channel!.call(EXECUTOR_METHODS.pluginPrepare,{preparationId,packages},{result:pluginPrepareResultSchema,deadlineAt:Date.now()+30000,oversizeErrorCode:"plugin_preparation_too_large"});
            const receipts=validatePluginPreparationReceipts(packages,response);
            if(current!==session || session.ended || !session.live || session.channel!.isClosed) throw new ExecutorLinkError("executor_disconnected");
            plugins.prepared({sessionId,preparationId,receipts});
            pluginFields={pluginPreparationId:preparationId,pluginSnapshot:snapshot.map(e=>({...e,preparation:receipts.find(r=>r.ref.pluginId===e.ref.pluginId)!}))};
            entry.plugins={...plugins,snapshot:pluginFields.pluginSnapshot};
          }
        }
        const params = {
          ...(pluginFields ?? {}),
          runRef: ref, input,
          ...(workspace === undefined ? {} : { workspace: executorWorkspaceScopeSchema.parse(workspace) }),
          ...(nativeCliGuidance === undefined || nativeCliGuidance === null ? {} : { nativeCliGuidance }),
          ...(chatOnly === true ? { chatOnly: true } : {}),
          ...(machines === undefined ? {} : { machines: true }),
          ...(self === undefined ? {} : { self: true }),
          ...(self === undefined || selfMemory !== true ? {} : { selfMemory: true }),
          ...(self === undefined || selfBackground !== false ? {} : { selfBackground: false }),
          ...(admin === undefined ? {} : { admin: true }),
          ...(admin === undefined || adminOperator !== true ? {} : { adminOperator: true }),
          ...(agents === undefined ? {} : { agents: true }),
          ...(artifacts === undefined ? {} : { artifacts: true }),
          ...(skills === undefined ? {} : { skills: true }),
          ...(loop === undefined ? {} : { loop: true }),
          ...(wireContinuation === undefined ? {} : { continuation: wireContinuation }),
          ...(taskConnector === undefined ? {} : { taskConnector: true }),
          ...(a2aInbox === undefined ? {} : { a2aInbox: true }),
          ...(imagegen === undefined ? {} : { imagegen: true }),
          personal: personal === null ? null : { policyInput: personal.policyInput, deadlineAt: personal.deadlineAt },
          ...(privateSession === undefined || privateSession === null ? {} : { session: { key: privateSession.key } }),
          ...(parsedKnowledge?.success === true ? { knowledge: parsedKnowledge.data } : {}),
          ...(parsedMcp?.success === true ? { mcp: parsedMcp.data } : {}),
          ...(parsedSkillScope?.success === true && (parsedSkillScope.data.agent.length > 0 || parsedSkillScope.data.extra.length > 0) ? { skillScope: parsedSkillScope.data } : {}),
          ...(backupGrantId === null || backupPrivateModel == null ? {} : { backupPrivateModel: {
            grantId: backupGrantId, modelId: backupPrivateModel.route.modelId, providerId: backupPrivateModel.route.providerId,
            apiFormat: backupPrivateModel.apiFormat,
            requestProfile: backupPrivateModel.route.requestProfile ?? resolvePrivateModelUpstream(backupPrivateModel.route).requestProfile,
            model: backupPrivateModel.route.model, entry: backupPrivateModel.entry,
          } }),
          privateModel: grantId === null || privateModel === undefined || privateModel === null ? null : {
            grantId,
            modelId: privateModel.route.modelId,
            providerId: privateModel.route.providerId,
            apiFormat: privateModel.apiFormat,
            requestProfile: privateModel.route.requestProfile ?? resolvePrivateModelUpstream(privateModel.route).requestProfile,
            model: privateModel.route.model,
            entry: privateModel.entry,
          },
        };
        const hasKnowledge = parsedKnowledge?.success === true;
        const hasMcp = parsedMcp?.success === true;
        // A peer rejecting a locally valid knowledge dispatch has an incompatible
        // contract. Never retry by dropping the grant, or label malformed local fields as a version fault.
        if ((hasKnowledge || hasMcp || "skillScope" in params || "continuation" in params || pluginFields !== undefined) && !(pluginFields === undefined ? linkSchemas.dispatchParams : pluginDispatchParamsSchema).safeParse(params).success) throw new ExecutorLinkError("executor_call_failed");
        dispatchSent = true;
        const started = await rpc(session, "run.dispatch", params, linkSchemas.dispatched,
          hasMcp ? "executor_mcp_unsupported" : hasKnowledge ? "executor_knowledge_unsupported" : undefined);
        return { runRef: ref, ...started };
      } catch (error) {
        if (!dispatchSent && typeof error === "object" && error !== null) dispatchNotSent.add(error);
        entry.machineAbort.abort();
        if (entry.backupGrantId !== null) {
          try { options.revokePrivateModel?.(entry.backupGrantId); } catch { /* best effort */ }
          entry.backupGrantId = null;
        }
        if (entry.grantId !== null) {
          try { options.revokePrivateModel?.(entry.grantId); } catch { /* best effort */ }
          entry.grantId = null;
        }
        if (!session.ended) {
          if(dispatchSent && personal!==null && typeof error==='object' && error!==null)dispatchCleanup.set(error,{runRef:ref});
          else session.runs.delete(ref);
          entry.refused = true;
          // The caller owns what its `bind` created; end a ref that already bound so it cannot linger.
          if (entry.bound !== null) { try { options.endRun(entry.bound.admissionRef); } catch { /* best effort */ } }
          session.channel!.call("run.cancel", { runRef: ref }).catch(() => {});
        }
        throw error;
      }
      } catch(error) {
        if(!dispatchSent && typeof error==='object' && error!==null)dispatchNotSent.add(error);
        throw error;
      }
    },
    async resumeRun(ref, input, deadlineAt) {
      const { session, entry } = ownRun(ref);
      // The deadline is per execution: the parent refreshes it at each reply (the executor restarts its own clock).
      if (deadlineAt !== undefined) entry.deadlineAt = deadlineAt;
      return await rpc(session, "run.resume", { runRef: ref, input }, linkSchemas.dispatched);
    },
    steerRun: (ref, followup) => followupCall(ref, followup, false),
    async steerDirect(ref, message) {
      const { session } = ownRun(ref);
      try {
        const schema = linkSchemas.steerDirectResult;
        return schema.parse(await session.channel!.call(EXECUTOR_METHODS.steerDirect, { runRef: ref, message }, { result: schema }));
      } catch (error) {
        if (error instanceof LinkError && error.code === "link_method_unknown") return "unsupported";
        throw mapError(session, error);
      }
    },
    classifyFollowup: (ref, followup) => followupCall(ref, followup, true),
    recoverFollowup: (runtimeRunId, followup) => retainedFollowupCall(runtimeRunId, followup, false),
    classifyRetainedFollowup: (runtimeRunId, followup) => retainedFollowupCall(runtimeRunId, followup, true),
    classifyParkedFollowup: (runtimeRunId, followup) => parkedClassifyCall(runtimeRunId, followup),
    async runStatus(ref) {
      const { session } = ownRun(ref);
      return await rpc(session, "run.status", { runRef: ref }, linkSchemas.status);
    },
    async cancelRun(ref) {
      const { session, entry } = ownRun(ref);
      entry.machineAbort.abort();
      await rpc(session, "run.cancel", { runRef: ref }, linkSchemas.empty);
    },
    async awaitRun(ref) {
      const { session } = ownRun(ref);
      return await rpc(session, "run.await", { runRef: ref }, linkSchemas.final);
    },
    async releaseParkedRun(ref) {
      const session = liveSession();
      // Already released on this side (a repeat call): nothing left to do.
      if (lookup(session, ref) === null) return;
      try { await rpc(session, EXECUTOR_METHODS.release, { runRef: ref }, linkSchemas.empty); }
      catch (error) {
        // run_unknown: the executor no longer has the record, which is what the caller asked for.
        if (!(error instanceof ExecutorLinkError && error.code === "executor_run_unknown")) throw error;
      }
      dropParentRun(ref);
    },
    async cancelParkedRun(runtimeRunId) {
      const session = liveSession();
      await rpc(session, EXECUTOR_METHODS.cancelParked, { runtimeRunId }, linkSchemas.empty);
    },
    releaseRun: dropParentRun,
    failureOf: (ref) => tombstones.get(ref) ?? null,
    stop() {
      const session = current;
      session?.channel?.close();
      if (session) endSession(session);
      listener.stop(true);
      try { unlinkSync(socketPath); } catch { /* already gone */ }
    },
  };
}
