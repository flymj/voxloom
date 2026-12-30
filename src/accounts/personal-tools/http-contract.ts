import { z } from "zod";
import { routineScheduleDefinitionSchema } from "../../automation/schedule.ts";
import { agentServiceProfileSchema, type AgentServiceProfile } from "../../domain.ts";
import type { RuntimeFileAttachment } from "../../intake/intake-model.ts";
import type { MessagePart } from "./collaboration-store.ts";
import type { SelfApprovalView } from "./self-approvals.ts";
import type { McpApprovalView } from "./mcp-approvals.ts";
import type { PersonalAccountView, PersonalApprovalView, PersonalProvider, PersonalRequestAgent, PersonalTaskRequest } from "./model.ts";
import { traceStepSchema, type TraceStep } from "../../trace/run-trace.ts";
import type { TeamCheckResult } from "./team-check.ts";
import { SCHEDULE_MESSAGE_MAX, scheduleDestinationViewSchema, type ScheduleDestinationView, type ScheduleDeliveryOutcome } from "./schedule-store.ts";

/** Cookie-only parent session lookup. Never bind this port to a model or worker. */
export interface PersonalHttpAuth {
  user(request: Request): { userId: string } | null;
}

/** Owner-only prompt, not a provider challenge or proof of authentication. */
export interface PersonalAuthSessionView {
  sessionId: string;
  provider: PersonalProvider;
  status: "starting" | "awaiting_user" | "verifying" | "connected" | "failed" | "cancelled" | "expired" | "revoking" | "unsupported";
  expiresAt: number;
  step: null | { kind: "a1_callback"; authorizationUrl: string }
    | { kind: "github_device"; verificationUrl: string; userCode: string }
    | { kind: "dws_device"; verificationUrl: string; verificationCompleteUrl: string; userCode: string };
  errorCode: string | null;
}

/** Browser selection only. Access checks and catalog policy belong to the service. */
export interface PersonalTaskCreateInput {
  agent: PersonalRequestAgent;
  input: string;
  idempotencyKey: string;
  /** Run under this team revision (the Agent must be its coordinator). Omitted: a lone coordinated team is resolved by the host. */
  team?: { teamId: string; revision: number } | undefined;
  /** Host-stored inbound file snapshots (metadata + host path, never bytes). Not accepted over HTTP; the MCP submit_task stores them. */
  files?: readonly RuntimeFileAttachment[] | undefined;
}

/** Parent-private owner API, NOT a shared/model DTO. No Runtime result contract yet. */
export interface PersonalTaskView {
  /** Read-only history linked from a former DingTalk account; persisted execution ownership stays unchanged. */
  linkedHistory?: true | undefined;
  request: PersonalTaskRequest;
  /** Sourced from Runtime/service, never inferred by this HTTP controller. */
  status: "waiting_for_account" | "waiting_for_approval" | "waiting_for_input" | "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown" | "unavailable";
  approvals: PersonalApprovalView[];
  /**
   * Owner approvals of capability-widening changes the Agent proposed to itself (config, skills), with the host-rendered
   * field diff. Detail views only; absent when there are none. Decided over the same approvals route as `approvals`.
   */
  selfApprovals?: SelfApprovalView[] | undefined;
  /**
   * Owner confirmations of write-tier MCP tool calls the Agent holds (server, tool, bounded argument summary, reply code).
   * Detail views only; absent when there are none. Decided over the same approvals route as `approvals`.
   */
  mcpApprovals?: McpApprovalView[] | undefined;
  input: string;
  /** Inbound files of an MCP-submitted task: metadata only, never the host path or hash. Absent when none (or pruned). */
  files?: readonly { filename: string; mime: string; sizeBytes: number }[] | undefined;
  /** The Runtime's question, only while `status` is `waiting_for_input`; otherwise null. Never a ref or digest. */
  question: string | null;
  /**
   * Final text of a completed run, sanitized like `question` and capped at {@link RESULT_TEXT_MAX} characters; otherwise null.
   * Held in process memory only: it is lost on restart, after which a completed task reports `result: null`.
   */
  result: { text: string; completedAt: number } | null;
  /** What the owner must do next. Always derived from `status` with {@link taskAttention}. */
  attention: PersonalTaskAttention | null;
  /**
   * Present only when `attention` was aggregated from an unfinished descendant (agent_call child) because the task itself needs
   * nothing: the first descendant, depth-first, that needs the owner. Its own status is then not an attention status.
   */
  attentionSource?: PersonalAttentionSource | undefined;
  /**
   * What this run came to once it is final or waiting (`notify`, `silent`, `needs_decision`, `failed`, `uncertain`); absent while it is
   * queued or running. `silent` is only ever reported for proactive work (schedule occurrences, continuous-task cycles, the digital twin).
   */
  outcomeKind?: import("./run-outcome-kind.ts").RunOutcomeKind | undefined;
  /** Short display title derived from `input` with {@link taskTitle}. */
  title: string;
  /**
   * Owner-only summaries of the personal operations this task ran, oldest first. DETAIL VIEWS ONLY: list views omit
   * the field, and no public endpoint carries it. Process memory only (like `result`): lost on restart.
   */
  operations?: PersonalOperationView[] | undefined;
  /**
   * Present (true) only on a rehearsal task (演练模式): it ran, or would run, against synthetic data and executed no real
   * operation. Durable (derived from the admitted source), so it is still reported after the mode is turned off. Absent
   * on every real task, so real-mode views are unchanged.
   */
  rehearsal?: true | undefined;
  /** Agent-to-agent calls (agent_call): the call that started this task and the calls this task made. Absent when agent_call is not enabled. */
  collaboration?: PersonalCollaborationView | undefined;
}
export interface PersonalAttentionSource { taskId: string; agentName: string; depth: number }
export interface PersonalCollaborationView {
  parent: { callId: string; parentRequestId: string; callerAgentId: string } | null;
  children: Array<{ callId: string; childRequestId: string | null; targetAgentId: string; targetOwnerAccountId: string; state: string; depth: number; detached?: true | undefined }>;
  /** Artifact revisions this task may read (own, handed in, returned by its children); metadata only. Optional for older producers. */
  artifacts?: Array<{ artifactId: string; revisionId: string; kind: "text" | "json" | "file"; name: string; mediaType: string; sizeBytes: number;
    state: "available" | "expired"; origin: "self" | "child" | "parent" | "external" }> | undefined;
}
export type PersonalMessagePart = MessagePart;
export interface PersonalCollaborationCall {
  callId: string;
  /** "child": this task called the counterpart; "parent": the counterpart called this task. Agent fields always describe the counterpart (the callee of a child call, the caller of the parent call). */
  direction: "child" | "parent";
  counterpartRequestId: string | null;
  targetAgentId: string; targetOwnerAccountId: string;
  childKind: "personal" | "a2a"; state: string; depth: number; deadlineAt: number | null; reason: string | null;
  remoteTaskId?: string | undefined; createdAt: number; updatedAt: number; detached?: true | undefined;
  externalRefs: Array<{ id: string; name: string; mediaType: string; sizeBytes: number }>;
}
export interface PersonalCollaborationDetail {
  calls: PersonalCollaborationCall[];
  messages: Array<{ messageId: string; callId: string; direction: "to_child" | "from_child"; purpose: string; parts: PersonalMessagePart[]; seq: number; createdAt: number }>;
  artifacts: Array<{ artifactId: string; revisionId: string; kind: "text" | "json" | "file"; name: string; description: string; mediaType: string; sizeBytes: number;
    sha256: string; origin: "self" | "child" | "parent" | "external"; state: "available" | "expired"; createdAt: number;
    supersedesRevisionId: string | null; derivedFromRevisionId: string | null; source: Record<string, unknown> | null }>;
  /** Every `revision_id=<uuid>` the report (and the text revisions this task can read) mentions, with whether this task can read it. */
  evidence: Array<{ revisionId: string; available: boolean; name?: string | undefined }>;
}
export interface PersonalArtifactDownload { name: string; mediaType: string; bytes: Uint8Array }
export type PersonalOperationJson = null | boolean | number | string | PersonalOperationJson[] | { [key: string]: PersonalOperationJson };
export interface PersonalOperationView {
  operationId: string;
  actionId: "a1.workitem.get" | "a1.ci.run.get" | "acode.project.get" | "dws.doc.search" | "dws.doc.fetch" | "dws.todo.self.create" | "dws.chat.messages";
  outcome: "completed" | "failed" | "unknown" | "cancelled";
  /** The driver's private business result of a completed operation (bounded JSON), otherwise null. */
  result: PersonalOperationJson | null;
  truncated: boolean;
  completedAt: number;
  /** Present (true) only for an operation the rehearsal driver answered: synthetic result, nothing real executed. */
  rehearsal?: true | undefined;
}
/** Per task and per result bounds of the in-memory operation store and of the view. */
export const OPERATIONS_PER_TASK_MAX = 20;
export const OPERATION_RESULT_MAX_BYTES = 64 * 1024;
const OPERATION_RESULT_MAX_DEPTH = 10;
export type PersonalTaskStatus = PersonalTaskView["status"];
export type PersonalTaskAttention = "reply" | "confirm" | "account";
export type PersonalTaskFilter = "all" | "attention" | "running" | "done";
export const PERSONAL_TASK_FILTERS = ["all", "attention", "running", "done"] as const satisfies readonly PersonalTaskFilter[];
export interface PersonalTaskSummary {
  all: number; attention: number; running: number; done: number;
  /** Present (true) only while the service runs in rehearsal mode; this is how Home and 我的任务 learn the mode. */
  rehearsal?: true | undefined;
}
/** Stored in `result.text` at most; the view rejects anything longer. */
export const RESULT_TEXT_MAX = 20_000;
export const TITLE_MAX = 80;
/** Summary and filtered lists scan this many of the newest tasks (the store maximum). */
export const SUMMARY_SCAN_LIMIT = 100;

export function taskAttention(status: PersonalTaskStatus): PersonalTaskAttention | null {
  switch (status) {
    case "waiting_for_input": return "reply";
    case "waiting_for_approval": return "confirm";
    case "waiting_for_account": return "account";
    default: return null;
  }
}
/** `attention` = needs the owner; `running` = queued/running/unknown; `done` = every terminal status. */
export function taskMatchesFilter(status: PersonalTaskStatus, filter: PersonalTaskFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "attention": return taskAttention(status) !== null;
    case "running": return status === "queued" || status === "running" || status === "unknown";
    case "done": return status === "completed" || status === "failed" || status === "cancelled" || status === "unavailable";
  }
}
/** First non-blank line of the request, controls removed and whitespace collapsed, at most {@link TITLE_MAX} characters. */
export function taskTitle(input: string): string {
  for (const line of input.split(/\r\n|[\n\r\u2028\u2029]/u)) {
    const cleaned = line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "").replace(/\s+/gu, " ").trim();
    if (cleaned === "") continue;
    const chars = Array.from(cleaned);
    return chars.length <= TITLE_MAX ? cleaned : chars.slice(0, TITLE_MAX - 1).join("").trimEnd() + "…";
  }
  return "任务";
}

/** One Agent the caller may start a task with. A projection of the chat directory: no definition, model, skills, resources or paths. */
export interface PersonalAgentView {
  ownerAccountId: string;
  agentId: string;
  revision: number;
  name: string;
  access: "off" | "registered" | "public";
  serviceProfile: AgentServiceProfile | null;
  /** "a2a" Agents support direct chat runs on the Agent API and delegation through agent_call. */
  kind: "local" | "a2a";
  a2aCardUrl: string | null;
  a2aAuth: "none" | "bearer";
  a2aSkills?: string[] | undefined;
  a2aCertPin?: string | undefined;
  a2aAllowPrivate?: boolean | undefined;
  a2aPeerPublicKey?: string | undefined;
  a2aRelayUrl?: string | undefined;
  a2aRelayCertPin?: string | undefined;
  /** Published local Agents are reachable by A2A clients holding an a2a access key. */
  a2aPublished: boolean;
  /** R13: read-only Q&A Agent (answers from knowledge; never runs tasks). */
  readOnly?: boolean | undefined;
  /** Single-run time limit of the Agent; callers size agent_call waits from it. */
  maxTaskRuntimeSeconds: number | null;
}

/**
 * INTERNAL parent service port, not an external provider API. All operations must enforce
 * owner/resource access. accounts() reads cached views only. The service owns agent/catalog
 * resolution, callback origin/state/expiry/once checks, and task/approval CAS. No default driver.
 * Implementations return these public projections, never authoritative store/process objects.
 */
export interface PersonalHttpService {
  accounts(userId: string): Promise<PersonalAccountView[]>;
  authorize(userId: string, provider: PersonalProvider): Promise<PersonalAuthSessionView>;
  check(userId: string, provider: PersonalProvider): Promise<PersonalAccountView>;
  revoke(userId: string, provider: PersonalProvider): Promise<PersonalAccountView>;
  authSession(userId: string, sessionId: string): Promise<PersonalAuthSessionView>;
  callback(userId: string, sessionId: string, callbackUrl: string): Promise<PersonalAuthSessionView>;
  cancelAuth(userId: string, sessionId: string): Promise<void>;
  createTask(userId: string, input: PersonalTaskCreateInput): Promise<PersonalTaskView>;
  /** `filter` is passed only when the browser asked for one. The service filters the caller's recent tasks, then applies `limit`. */
  tasks(userId: string, limit: number, filter?: PersonalTaskFilter, teamId?: string): Promise<PersonalTaskView[]>;
  /** Counts over the caller's most recent {@link SUMMARY_SCAN_LIMIT} tasks. */
  taskSummary(userId: string): Promise<PersonalTaskSummary>;
  task(userId: string, taskId: string): Promise<PersonalTaskView>;
  resumeTask(userId: string, taskId: string, expectedRevision: number): Promise<PersonalTaskView>;
  replyTask(userId: string, taskId: string, expectedRevision: number, message: string): Promise<PersonalTaskView>;
  decideApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject"): Promise<PersonalTaskView>;
  cancelTask(userId: string, taskId: string): Promise<void>;
  /** The caller's own step trace of one task (debugging view): steps with `seq > after`, oldest first, at most `limit`. */
  trace(userId: string, taskId: string, options: { after: number; limit: number }): Promise<PersonalTraceView>;
  /** Owner-only: what of a private channel task's result may still be published, and the digest of the exact text the server holds. */
  channelPublishState(userId: string, taskId: string): Promise<PersonalPublishStateView>;
  /** Global agent_call limits, the hard ceilings and the member cap, for the team editor. Absent in fakes; the route then answers 503. */
  /** Configured non-KnowLoom MCP servers (ids/labels only). Absent in fakes: 503. */
  listMcpServers?(userId: string): Array<{ serverId: string; label: string; readOnly: boolean }>;
  /** Read-only readiness of one configured MCP server. Absent in fakes: 503. */
  testMcpServer?(userId: string, serverId: string): Promise<{
    serverId: string; label: string; readOnly: boolean;
    tools: Array<{ name: string; level: string; levelSource: string; description: string }>;
  }>;
  /** Add/remove a read-only unauthenticated MCP server in the caller's scope. Absent in fakes: 503. */
  addMcpServer?(userId: string, input: {
    serverId: string; label: string; url: string;
    auth?: "none" | "bearer" | undefined; bearerToken?: string | undefined; readOnly?: boolean | undefined;
    allowPrivate?: boolean | undefined; ack?: string[] | undefined;
  }): void;
  removeMcpServer?(userId: string, serverId: string): void;
  /** Continuous tasks attributed to the caller's own source; absent in fakes, the route then answers 503. */
  listLoops?(userId: string): Array<Record<string, unknown>>;
  /** Pause/resume/stop one attributed continuous task. Absent in fakes: 503. */
  controlLoop?(userId: string, loopId: string, expectedRevision: number, action: "pause" | "resume" | "stop"): Promise<Record<string, unknown>>;
  /** The pacing policy of one of the caller's Agents or schedules, through the control plane's `get_attention_policy`. Absent in fakes: 503. */
  attentionPolicy?(userId: string, target: { agentId?: string; scheduleId?: string }): Promise<Record<string, unknown>>;
  /** Changes it through the Changes path (`set_attention_policy`: authority, validation, recorded prior state for undo). Absent in fakes: 503. */
  setAttentionPolicy?(userId: string, target: { agentId?: string; scheduleId?: string }, change: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The account's personal-memory service (one instance per host); absent or null: the memory routes answer 503. */
  personalMemoryService?(): import("../../knowledge/personal-memory-service.ts").PersonalMemoryService | null;
  teamLimits?(): PersonalTeamLimits;
  /** Pre-flight check of one of the caller's teams (fresh read). NOT_FOUND for a team the caller does not own. Absent in fakes: 503. */
  checkTeam?(userId: string, teamId: string): Promise<TeamCheckResult>;
  /** The exact instruction text each role would receive at `revision`; throws {@link TeamRevisionConflict} when the team moved on. Absent in fakes: 503. */
  previewTeam?(userId: string, teamId: string, revision: number): Promise<PersonalTeamPreview>;
  /** Owner-only collaboration detail (calls, message timeline, readable artifacts, report evidence). Absent in fakes; the route then answers 503. */
  collaboration?(userId: string, taskId: string): Promise<PersonalCollaborationDetail>;
  /** Owner-only bytes of a revision this task can read; NOT_FOUND for anything else (foreign task, unreadable revision) without telling which. */
  artifactDownload?(userId: string, taskId: string, revisionId: string): Promise<PersonalArtifactDownload>;
  /** Owner-only: publishes the server-held result text when `digest` matches it. The browser never sends the text. */
  publishChannelResult(userId: string, taskId: string, input: { target: "conversation" | "robot"; digest: string }): Promise<PersonalPublishStateView>;
  /** Published MCP entry visible to this caller; absent in fakes. */
  mcpEntriesVisibleTo?(userId: string): Array<import("./mcp-entry-store.ts").McpEntryView>;
  /** Publish or revise one owned Agent's MCP entry; absent in fakes. */
  publishMcpEntry?(userId: string, input: import("./mcp-entry-store.ts").McpEntryInput): Promise<import("./mcp-entry-store.ts").McpEntryView>;
  /** Withdraw one owned Agent's MCP entry; absent in fakes. */
  unpublishMcpEntry?(userId: string, agentId: string, expectedRevision: number): import("./mcp-entry-store.ts").McpEntryView;
}

export interface PersonalTeamLimits {
  maxChildrenPerTask: number; maxDepth: number; maxMembers: number;
  ceilings: { maxChildrenPerTask: number; maxDepth: number };
}
export interface PersonalTeamPreview {
  revision: number;
  coordinator: { ref: { ownerAccountId: string; agentId: string }; text: string };
  members: Array<{ ref: { ownerAccountId: string; agentId: string }; role: string; text: string }>;
}
/** Thrown by `previewTeam` when the stored revision is not the requested one; the HTTP layer answers 409 revision_conflict. */
export class TeamRevisionConflict extends Error {
  readonly code = "revision_conflict" as const;
  constructor(readonly currentRevision: number) { super("team revision conflict"); }
}

export interface PersonalPublishStateView {
  available: boolean;
  conversationKind: "direct" | "group" | null;
  tainted: boolean;
  digest: string | null;
  targets: Array<{ target: "conversation" | "robot"; state: "available" | "queued" | "sent" | "failed" }>;
}

// Every object is strict, including nested DTOs. Serialize the parsed copy, not the port's
// original value: TypeScript structural typing alone cannot prevent credential/execution extras.
const text = (maximum = 256) => z.string().min(1).max(maximum)
  .refine(value => value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
export const personalUuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const provider = z.enum(["a1", "dws", "github"]);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const taskInput = z.string().min(1).max(65_536).refine(value => value.trim().length > 0
  && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= 65_536
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value));
const agent = z.object({ ownerAccountId: personalUuidSchema, agentId: text(), revision: integer }).strict();
const teamRef = z.object({ teamId: text(128), revision: positive }).strict();
export const personalTaskCreateSchema = z.object({ agent, input: taskInput, idempotencyKey: text(), team: teamRef.optional() }).strict() satisfies z.ZodType<PersonalTaskCreateInput>;
export const personalEmptySchema = z.object({}).strict();
export const personalCallbackSchema = z.object({ callbackUrl: z.string().max(8192).refine(value => !value.includes("\0")) }).strict();
export const personalResumeSchema = z.object({ expectedRevision: positive }).strict();
/** Owner answer to a Runtime question. Same text rules and limits as the task input. */
export const personalReplySchema = personalResumeSchema.extend({ message: taskInput }).strict();
export const personalDecisionSchema = personalResumeSchema.extend({ decision: z.enum(["approve", "reject"]) }).strict();

const identity = z.object({ subjectId: text(512), displayName: text(), organizationId: text(512).nullable() }).strict();
const capability = z.object({ id: z.enum(["a1", "acode", "dws", "github"]), ready: z.boolean(), reason: text(512).nullable() }).strict();
/** Run mode and fixed readiness reason of the server-side provider CLI. The reason is a code, never provider or path text. */
const providerRuntime = z.object({
  runMode: z.enum(["unsandboxed", "sandboxed"]), ready: z.boolean(),
  reason: z.string().max(64).regex(/^[a-z][a-z0-9_]*$/).nullable(),
}).strict();
export const personalAccountSchema = z.object({
  provider, generation: integer, state: z.enum(["not_connected", "connected", "expired", "revoking", "unsupported"]),
  identity: identity.nullable(), checkedAt: integer.nullable(), capabilities: z.array(capability).max(2),
  runtime: providerRuntime.optional(),
  rehearsal: z.literal(true).optional(),
}).strict().refine(value => {
  const expected = value.provider === "a1" ? ["a1", "acode"] : [value.provider];
  return value.capabilities.length === expected.length && expected.every(id => value.capabilities.some(item => item.id === id));
}) satisfies z.ZodType<PersonalAccountView>;
export const personalAccountsSchema = z.array(personalAccountSchema).max(3)
  .refine(value => new Set(value.map(item => item.provider)).size === value.length);

function officialUrl(base: string) {
  // Same raw official authority/path rules as auth-protocol.ts (its helpers are private).
  // Do not normalize away userinfo, dot segments, case, slashes or ports. Query values are
  // intentionally retained in this owner-only prompt; no private challenge/envelope is required.
  return z.string().min(1).max(8192).refine(value => {
    if (!/^[\x21-\x7e]+$/.test(value) || /[#\\]/.test(value) || /%(?![\da-fA-F]{2})/.test(value)) return false;
    const location = value.split("?", 1)[0];
    return location === base || location === base.replace(".com/", ".com:443/");
  });
}
const authorizationUrl = officialUrl("https://login.alibaba-inc.com/oauth2/auth.htm");
const verificationUrl = officialUrl("https://login.dingtalk.com/oauth2/device/verify.htm");
export const personalAuthSessionSchema = z.object({
  sessionId: personalUuidSchema, provider,
  status: z.enum(["starting", "awaiting_user", "verifying", "connected", "failed", "cancelled", "expired", "revoking", "unsupported"]),
  expiresAt: integer,
  step: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("a1_callback"), authorizationUrl }).strict(),
    z.object({ kind: z.literal("github_device"), verificationUrl: z.literal("https://github.com/login/device"), userCode: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/) }).strict(),
    z.object({ kind: z.literal("dws_device"), verificationUrl, verificationCompleteUrl: verificationUrl,
      userCode: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/) }).strict(),
  ]).nullable(),
  errorCode: z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_]*$/).nullable(),
}).strict().refine(value => value.step === null || (value.provider === "a1" ? value.step.kind === "a1_callback" : value.provider === "github" ? value.step.kind === "github_device" : value.step.kind === "dws_device")) satisfies z.ZodType<PersonalAuthSessionView>;

const actionId = z.enum(["a1.workitem.get", "a1.ci.run.get", "acode.project.get", "dws.doc.search", "dws.doc.fetch", "dws.todo.self.create", "dws.chat.messages"]);
const pin = z.object({ provider, generation: positive.nullable(), identity: identity.nullable() }).strict();
const taskRequest = z.object({
  requestId: personalUuidSchema, userId: personalUuidSchema,
  source: z.object({
    provider: z.enum(["web", "dingtalk", "workbench", "routine", "agent", "a2a", "digital_twin", "mcp", "connector"]),
    connectionScope: text(512), conversationId: text(), messageId: text(), correlationId: text(128).optional(),
    mcpEntry: z.object({ entryId: personalUuidSchema, ownerAccountId: personalUuidSchema, agentId: text(), revision: positive, fingerprint: digest }).strict().optional(),
  }).strict().refine(source => source.mcpEntry === undefined || source.provider === "mcp" || source.provider === "agent"),
  agent,
  policy: z.object({ revision: integer, catalogRevision: positive,
    actionIds: z.array(actionId).max(7).refine(value => new Set(value).size === value.length) }).strict(),
  inputDigest: digest,
  accountPins: z.array(pin).max(2).refine(value => new Set(value.map(item => item.provider)).size === value.length),
  audience: z.literal("private"), createdAt: integer, revision: positive, revokedAt: integer.nullable(),
  team: z.object({ ownerAccountId: personalUuidSchema, teamId: text(128), revision: positive, name: text(120) }).strict().optional(),
}).strict() satisfies z.ZodType<PersonalTaskRequest>;
const selfApproval = z.object({
  approvalId: personalUuidSchema, requestId: personalUuidSchema, kind: z.enum(["agent_config", "agent_skills", "control_tool"]),
  state: z.enum(["pending", "approved", "applied", "rejected", "expired", "stale", "failed"]), revision: positive, agentRevision: positive,
  items: z.array(z.object({
    key: z.string().min(1).max(200), field: z.string().min(1).max(64), label: z.string().min(1).max(200),
    action: z.enum(["set", "add", "change", "remove"]), tier: z.enum(["direct", "confirm"]),
    before: z.string().min(1).max(1_200), after: z.string().min(1).max(1_200),
  }).strict()).min(1).max(64),
  createdAt: integer, expiresAt: integer, outcome: z.string().min(1).max(200).nullable(),
  standingEligible: z.boolean(),
  standingScope: z.object({
    ownerAccountId: personalUuidSchema, agentId: z.string().min(1).max(128),
    tool: z.string().min(1).max(128), toolClass: z.string().min(1).max(128), label: z.string().min(1).max(200),
  }).strict().nullable(),
}).strict() satisfies z.ZodType<SelfApprovalView>;
const mcpApproval = z.object({
  approvalId: personalUuidSchema, requestId: personalUuidSchema, kind: z.literal("mcp_tool"), agentName: z.string().max(120),
  state: z.enum(["pending", "approved", "rejected", "expired"]), revision: positive,
  serverId: z.string().min(1).max(64), tool: z.string().min(1).max(128), argsSummary: z.string().max(300), code: z.string().regex(/^[A-Z0-9]{6}$/u),
  level: z.enum(["write", "high"]), reason: z.enum(["destructive", "external_send"]).optional(),
  createdAt: integer, expiresAt: integer, outcome: z.string().min(1).max(200).nullable(),
}).strict() satisfies z.ZodType<McpApprovalView>;
const approval = z.object({
  operationId: personalUuidSchema, requestId: personalUuidSchema, actionId, digest, provider,
  bindingGeneration: positive.nullable(), approvalClass: z.enum(["admission", "caller_exact"]),
  targetSummary: text(1024), effectSummary: text(1024), approvalId: personalUuidSchema,
  operationRevision: positive, revision: positive, state: z.enum(["pending", "approved", "consumed", "rejected"]),
  createdAt: integer, expiresAt: integer,
}).strict() satisfies z.ZodType<PersonalApprovalView>;
/** Plain bounded JSON only: no non-finite numbers, no prototype keys, depth and serialized size capped. */
function boundedJson(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return value.isWellFormed();
  if (typeof value === "number") return Number.isFinite(value);
  if (depth >= OPERATION_RESULT_MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.every(item => boundedJson(item, depth + 1));
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.entries(value as object).every(([key, item]) => key !== "__proto__" && boundedJson(item, depth + 1));
  return false;
}
const operationResult = z.custom<PersonalOperationJson>(value => boundedJson(value)
  && Buffer.byteLength(JSON.stringify(value)) <= OPERATION_RESULT_MAX_BYTES);
const operation = z.object({
  operationId: personalUuidSchema, actionId, outcome: z.enum(["completed", "failed", "unknown", "cancelled"]),
  result: operationResult.nullable(), truncated: z.boolean(), completedAt: integer,
  rehearsal: z.literal(true).optional(),
}).strict().refine(value => value.result === null || value.outcome === "completed") satisfies z.ZodType<PersonalOperationView>;
export const personalTaskSchema = z.object({
  linkedHistory: z.literal(true).optional(),
  request: taskRequest,
  status: z.enum(["waiting_for_account", "waiting_for_approval", "waiting_for_input", "queued", "running", "completed", "failed", "cancelled", "unknown", "unavailable"]),
  // Bounded owner-private review batch. Larger histories need a future explicit pagination contract.
  approvals: z.array(approval).max(100), selfApprovals: z.array(selfApproval).max(20).optional(), mcpApprovals: z.array(mcpApproval).max(20).optional(), input: taskInput,
  question: z.string().min(1).max(6_000).nullable(),
  result: z.object({ text: z.string().min(1).max(RESULT_TEXT_MAX)
    .refine(value => value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)), completedAt: integer }).strict().nullable(),
  attention: z.enum(["reply", "confirm", "account"]).nullable(),
  attentionSource: z.object({ taskId: personalUuidSchema, agentName: z.string().min(1).max(400), depth: positive }).strict().optional(),
  outcomeKind: z.enum(["notify", "silent", "needs_decision", "failed", "uncertain"]).optional(),
  title: text(TITLE_MAX * 2),
  operations: z.array(operation).max(OPERATIONS_PER_TASK_MAX).optional(),
  rehearsal: z.literal(true).optional(),
  collaboration: z.object({
    parent: z.object({ callId: personalUuidSchema, parentRequestId: personalUuidSchema, callerAgentId: text(200) }).strict().nullable(),
    children: z.array(z.object({
      callId: personalUuidSchema, childRequestId: personalUuidSchema.nullable(), targetAgentId: text(200), targetOwnerAccountId: text(64),
      state: z.enum(["submitted", "running", "input_required", "auth_required", "completed", "failed", "cancelled", "unknown"]), depth: integer,
      /** Submitted with `detached: true`: it outlives the lead's run and can be cancelled like any child task. */
      detached: z.literal(true).optional(),
    }).strict()).max(64),
    artifacts: z.array(z.object({
      artifactId: personalUuidSchema, revisionId: personalUuidSchema, kind: z.enum(["text", "json", "file"]), name: text(200), mediaType: text(120),
      sizeBytes: integer, state: z.enum(["available", "expired"]), origin: z.enum(["self", "child", "parent", "external"]),
    }).strict()).max(200).optional(),
  }).strict().optional(),
}).strict().refine(value => value.approvals.every(item => item.requestId === value.request.requestId)
  && (value.selfApprovals ?? []).every(item => item.requestId === value.request.requestId)
  && (value.mcpApprovals ?? []).every(item => item.requestId === value.request.requestId)
  && (value.question === null || value.status === "waiting_for_input")
  && (value.result === null || value.status === "completed")
  && (value.attention === taskAttention(value.status) || (value.attentionSource !== undefined && taskAttention(value.status) === null && value.attention !== null))) satisfies z.ZodType<PersonalTaskView>;
/** One page of a task's step trace. `steps` are already bounded and masked by the trace store. */
export interface PersonalTraceView { taskId: string; steps: TraceStep[]; nextAfter: number; hasMore: boolean; total: number }
export const PERSONAL_TRACE_PAGE = Object.freeze({ defaultLimit: 200, maxLimit: 500 });
export const personalTraceSchema = z.object({
  taskId: personalUuidSchema, steps: z.array(traceStepSchema).max(PERSONAL_TRACE_PAGE.maxLimit),
  nextAfter: integer, hasMore: z.boolean(), total: integer,
}).strict() satisfies z.ZodType<PersonalTraceView>;
// Lenient strings: display labels from the store must never fail the whole view on a stray character.
const label = (maximum: number) => z.string().min(1).max(maximum);
const callState = z.enum(["submitted", "running", "input_required", "auth_required", "completed", "failed", "cancelled", "unknown"]);
const messagePart = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string().max(RESULT_TEXT_MAX * 10) }).strict(),
  z.object({ kind: z.literal("data"), data: z.record(z.string(), z.unknown()).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 256 * 1024) }).strict(),
  z.object({ kind: z.literal("artifact_ref"), revision_id: label(128), artifact_id: label(128).optional(), name: label(400).optional(),
    artifact_kind: z.enum(["text", "json", "file"]).optional(), external_reference: z.literal(true).optional(), url: label(2_048).optional() }).strict(),
]);
export const personalCollaborationDetailSchema = z.object({
  calls: z.array(z.object({
    callId: personalUuidSchema, direction: z.enum(["child", "parent"]), counterpartRequestId: personalUuidSchema.nullable(), targetAgentId: label(200),
    targetOwnerAccountId: label(64), childKind: z.enum(["personal", "a2a"]), state: callState, depth: integer, deadlineAt: integer.nullable(), reason: z.string().max(400).nullable(),
    remoteTaskId: label(400).optional(), createdAt: integer, updatedAt: integer, detached: z.literal(true).optional(),
    externalRefs: z.array(z.object({ id: label(400), name: label(400), mediaType: label(200), sizeBytes: integer }).strict()).max(64),
  }).strict()).max(65),
  messages: z.array(z.object({
    messageId: personalUuidSchema, callId: personalUuidSchema, direction: z.enum(["to_child", "from_child"]),
    purpose: z.enum(["request", "question", "reply", "result", "rework", "cancel"]), parts: z.array(messagePart).min(1).max(64), seq: positive, createdAt: integer,
  }).strict()).max(6_500),
  artifacts: z.array(z.object({
    artifactId: personalUuidSchema, revisionId: personalUuidSchema, kind: z.enum(["text", "json", "file"]), name: label(200), description: z.string().max(2_000),
    mediaType: label(120), sizeBytes: integer, sha256: z.string().regex(/^[0-9a-f]{64}$/), origin: z.enum(["self", "child", "parent", "external"]),
    state: z.enum(["available", "expired"]), createdAt: integer, supersedesRevisionId: personalUuidSchema.nullable(), derivedFromRevisionId: personalUuidSchema.nullable(),
    source: z.record(z.string(), z.unknown()).nullable(),
  }).strict()).max(200),
  evidence: z.array(z.object({ revisionId: personalUuidSchema, available: z.boolean(), name: label(200).optional() }).strict()).max(64),
}).strict() satisfies z.ZodType<PersonalCollaborationDetail>;
export const personalTaskFilterSchema = z.enum(PERSONAL_TASK_FILTERS);
export const personalTaskSummarySchema = z.object({ all: integer, attention: integer, running: integer, done: integer, rehearsal: z.literal(true).optional() }).strict() satisfies z.ZodType<PersonalTaskSummary>;
export const personalAgentSchema = z.object({
  ownerAccountId: personalUuidSchema, agentId: text(), revision: integer, name: text(120),
  access: z.enum(["off", "registered", "public"]), serviceProfile: agentServiceProfileSchema.nullable(),
  kind: z.enum(["local", "a2a"]), a2aCardUrl: z.string().max(2048).nullable(), a2aAuth: z.enum(["none", "bearer"]), a2aPublished: z.boolean(), readOnly: z.boolean().optional(),
  a2aSkills: z.array(z.string().max(200)).max(64).optional(),
  a2aCertPin: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  a2aAllowPrivate: z.boolean().optional(),
  a2aPeerPublicKey: z.string().max(128).optional(),
  a2aRelayUrl: z.string().max(512).optional(),
  a2aRelayCertPin: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  maxTaskRuntimeSeconds: z.number().int().min(1).nullable(),
}).strict() satisfies z.ZodType<PersonalAgentView>;
/** The Console reads at most this many Agents; the HTTP layer truncates to it (own Agents first) before validating. */
export const PERSONAL_AGENTS_MAX = 200;
export const personalAgentsSchema = z.array(personalAgentSchema).max(PERSONAL_AGENTS_MAX);

export const personalPublishStateSchema = z.object({
  available: z.boolean(), conversationKind: z.enum(["direct", "group"]).nullable(), tainted: z.boolean(),
  digest: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  targets: z.array(z.object({ target: z.enum(["conversation", "robot"]), state: z.enum(["available", "queued", "sent", "failed"]) }).strict()).max(2),
}).strict() satisfies z.ZodType<PersonalPublishStateView>;
export const personalPublishBodySchema = z.object({ target: z.enum(["conversation", "robot"]), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

/** Personal schedules as the Console sees them: the Agent name is resolved by the HTTP layer from the directory (else null). */
export interface PersonalScheduleView {
  scheduleId: string; summary: string; agent: { ownerAccountId: string; agentId: string; name: string | null };
  message: string; enabled: boolean; revision: number; nextRunAt: string | null; lastFiredAt: string | null; destination: ScheduleDestinationView; lastDeliveryOutcome: ScheduleDeliveryOutcome;
}
export interface PersonalScheduleRunView { scheduledFor: string; outcome: "pending" | "created" | "skipped"; reason: string | null; requestId: string | null; deliveryOutcome: ScheduleDeliveryOutcome }
/** Owner-scoped schedule reads, prompt edits and lifecycle actions. Throws PersonalScheduleError (not_found for foreign ids, stale with the current revision). */
export interface PersonalSchedulesPort {
  create?(userId: string, input: PersonalScheduleCreateInput): PersonalScheduleView;
  list(userId: string): PersonalScheduleView[];
  get(userId: string, scheduleId: string): PersonalScheduleView;
  update(userId: string, scheduleId: string, patch: { expectedRevision: number; message: string }): PersonalScheduleView;
  runs(userId: string, scheduleId: string, limit: number): PersonalScheduleRunView[];
  act(userId: string, scheduleId: string, action: "pause" | "resume" | "delete", expectedRevision: number): PersonalScheduleView;
}
const isoWithZone = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
const scheduleDeliveryOutcomeSchema = z.union([z.enum(["pending", "delivered", "silent", "suppressed", "deferred"]), z.custom<`merged:${number}`>(value => typeof value === "string" && /^merged:[0-9]{1,16}$/.test(value)), z.custom<`fallback:${string}`>(value => typeof value === "string" && /^fallback:[a-z0-9_]+(?::[a-z0-9_]+)*$/.test(value) && value.length <= 256)]);
export const personalScheduleSchema = z.object({
  scheduleId: personalUuidSchema, summary: text(400),
  agent: z.object({ ownerAccountId: text(), agentId: text(), name: text(120).nullable() }).strict(),
  message: text(120), enabled: z.boolean(), revision: positive, nextRunAt: isoWithZone.nullable(), lastFiredAt: isoWithZone.nullable(),
  destination: scheduleDestinationViewSchema, lastDeliveryOutcome: scheduleDeliveryOutcomeSchema,
}).strict() satisfies z.ZodType<PersonalScheduleView>;
/** Full stored prompt: preserve whitespace and UTF-16 exactly, using the store's message constraints. */
export const personalScheduleMessageSchema = z.string().min(1).max(SCHEDULE_MESSAGE_MAX)
  .refine(value => value.trim() !== "" && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value));
export const personalScheduleDetailSchema = personalScheduleSchema.extend({ message: personalScheduleMessageSchema }).strict() satisfies z.ZodType<PersonalScheduleView>;
export const personalScheduleCreateSchema = z.object({
  agent: personalTaskCreateSchema.shape.agent, message: personalScheduleMessageSchema,
  schedule: routineScheduleDefinitionSchema, idempotencyKey: personalUuidSchema,
}).strict();
export type PersonalScheduleCreateInput = z.input<typeof personalScheduleCreateSchema>;
export const personalScheduleUpdateSchema = z.object({ expectedRevision: positive, message: personalScheduleMessageSchema }).strict();
export const PERSONAL_SCHEDULES_MAX = 20;
export const personalSchedulesSchema = z.object({ schedules: z.array(personalScheduleSchema).max(PERSONAL_SCHEDULES_MAX) }).strict();
export const PERSONAL_SCHEDULE_RUNS_MAX = 50;
export const personalScheduleRunsSchema = z.object({ runs: z.array(z.object({
  scheduledFor: isoWithZone, outcome: z.enum(["pending", "created", "skipped"]), reason: text(64).nullable(), requestId: text(128).nullable(), deliveryOutcome: scheduleDeliveryOutcomeSchema,
}).strict() satisfies z.ZodType<PersonalScheduleRunView>).max(PERSONAL_SCHEDULE_RUNS_MAX) }).strict();

export const personalAgentGrantsSchema = z.object({ groups: z.array(z.object({ groupId: text(), name: text(80) }).strict()).max(200) }).strict();

/** The owner's page of an Agent's delegation record (see agent-record.ts); the caller's name and the task id appear only for calls the owner started. */
export const personalAgentRecordSchema = z.object({
  record: z.object({ windowDays: z.literal(30), handled: z.number().int().min(1), completed: z.number().int().min(0), failed: z.number().int().min(0),
    medianSeconds: z.number().int().min(0).nullable(), lastActiveAt: z.string().datetime().nullable() }).strict().nullable(),
  recent: z.array(z.object({ callId: text(), at: z.number().int().min(0), state: z.enum(["submitted", "running", "input_required", "auth_required", "completed", "failed", "cancelled", "unknown"]),
    durationSeconds: z.number().int().min(0).nullable(), callerAgentName: text(400).nullable(), taskId: text(128).nullable() }).strict()).max(20),
}).strict();

const attentionPolicy = z.object({
  quietHours: z.object({ start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u), end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u), timezone: z.string().min(1).max(64).optional() }).strict().nullable(),
  repeatSuppression: z.object({ enabled: z.boolean(), windowHours: z.number().int().min(1).max(168) }).strict(),
  mergeWindow: z.object({ enabled: z.boolean(), windowMinutes: z.number().int().min(1).max(120) }).strict(),
}).strict();
const attentionLayer = z.object({ revision: z.number().int().min(0), settings: z.record(z.string(), z.unknown()).nullable() }).strict();
const attentionSource = z.enum(["default", "agent", "schedule"]);
/** The pacing policy (通知节奏) of an Agent or one schedule: the resolved values, where each came from, and the layers (see control/attention-tools.ts). */
export const personalAttentionSchema = z.object({
  scope: z.enum(["agent", "schedule"]), ref: text(300), agentId: text(128), scheduleId: text(128).optional(), revision: z.number().int().min(0),
  policy: attentionPolicy, sources: z.object({ quietHours: attentionSource, repeatSuppression: attentionSource, mergeWindow: attentionSource }).strict(),
  layers: z.object({ agent: attentionLayer.nullable(), schedule: attentionLayer.optional() }).strict(), defaults: attentionPolicy, scheduleTimezone: text(64).optional(),
  changeId: text(128).optional(),
}).strict();

export const PERSONAL_AGENT_GRANTS_MAX_REFS = 32;
export interface PersonalAgentGrants {
  groups: Array<{ groupId: string; name: string }>;
  grants: Array<{ ownerAccountId: string; agentId: string; visible: boolean; ownedByCaller: boolean; groupIds: string[] }>;
}
export const personalAgentGrantsQuerySchema = z.object({
  groups: z.array(z.object({ groupId: text(), name: text(80) }).strict()).max(200),
  grants: z.array(z.object({
    ownerAccountId: personalUuidSchema, agentId: text(), visible: z.boolean(), ownedByCaller: z.boolean(), groupIds: z.array(text()).max(200),
  }).strict()).max(PERSONAL_AGENT_GRANTS_MAX_REFS),
}).strict() satisfies z.ZodType<PersonalAgentGrants>;

const agentRefShape = z.object({ ownerAccountId: personalUuidSchema, agentId: text() }).strict();
export const personalTeamLimitsSchema = z.object({
  maxChildrenPerTask: positive, maxDepth: positive, maxMembers: positive,
  ceilings: z.object({ maxChildrenPerTask: positive, maxDepth: positive }).strict(),
}).strict() satisfies z.ZodType<PersonalTeamLimits>;
const teamCheckItem = z.object({
  code: text(64),
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("team") }).strict(),
    z.object({ kind: z.literal("member"), ref: agentRefShape }).strict(),
    z.object({ kind: z.literal("field"), field: text(64), ref: agentRefShape.optional() }).strict(),
  ]),
  message: z.string().min(1).max(1_000),
}).strict();
export const personalTeamCheckSchema = z.object({
  revision: positive, status: z.enum(["ready", "blocked", "disabled"]),
  blocking: z.array(teamCheckItem).max(100), warnings: z.array(teamCheckItem).max(100),
}).strict() satisfies z.ZodType<TeamCheckResult>;
export const personalTeamPreviewSchema = z.object({
  revision: positive,
  coordinator: z.object({ ref: agentRefShape, text: z.string().max(60_000) }).strict(),
  members: z.array(z.object({ ref: agentRefShape, role: text(60), text: z.string().max(60_000) }).strict()).max(12),
}).strict() satisfies z.ZodType<PersonalTeamPreview>;

/** Explicit plugin service port; production composition is supplied by the parent host. */
export type { PersonalPluginHttpService } from "./plugin-http-contract.ts";
