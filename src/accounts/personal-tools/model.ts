import type { InstallationRunContext } from "../../conversations/run-policy.ts";
import type { PluginId } from "../../plugins/model.ts";
/**
 * Public DTOs omit credentials, host paths, business bodies and runtime handles. Inputs accept only
 * exact own data properties, never proxies or accessors. IDs are lowercase UUIDs; other identifiers
 * are 1..256 UTF-16 units (subject/organization/scope/reason: 512). Revisions are nonnegative safe
 * integers; stored CAS revisions, bound generations and processGeneration are positive. Task input
 * is nonblank, wellformed UTF-8, at most 64 KiB, permitting only tab/LF/CR among control characters.
 */
/** Explicit implementation epoch, not a caller-selectable catalog version. */
export const PERSONAL_ACTION_CATALOG_REVISION = 1;
export type PersonalProvider = PluginId;
export interface UserPluginInstallation {
  userId: string; pluginId: PluginId; installed: boolean; grantGeneration: number; revision: number;
  installedAt: number | null; removedAt: number | null; config: Record<string, string | boolean>;
}
export type PersonalActionId =
  | "a1.workitem.get" | "a1.ci.run.get" | "acode.project.get"
  | "dws.doc.search" | "dws.doc.fetch" | "dws.todo.self.create" | "dws.chat.messages";

export interface PersonalExternalIdentity {
  subjectId: string;
  displayName: string;
  organizationId: string | null;
}
export interface PersonalCapability {
  id: string;
  ready: boolean;
  reason: string | null;
}
/** Run-mode and readiness of the server-side provider CLI (DWS). Absent when the provider has no runtime. */
export interface PersonalProviderRuntimeView {
  runMode: "unsandboxed" | "sandboxed";
  ready: boolean;
  /** Fixed readiness reason code when not ready. */
  reason: string | null;
}
export interface PersonalAccountView {
  provider: PersonalProvider;
  generation: number;
  state: "not_connected" | "connected" | "expired" | "revoking" | "unsupported";
  identity: PersonalExternalIdentity | null;
  checkedAt: number | null;
  capabilities: PersonalCapability[];
  runtime?: PersonalProviderRuntimeView | undefined;
  /** Present (true) only while the service runs in rehearsal mode (演练模式); absent otherwise. */
  rehearsal?: true | undefined;
}

/** Host-local opaque capabilities. Serialization/copying never transfers authority. Not public DTOs. */
declare const providerClaimBrand: unique symbol;
declare const processIntentBrand: unique symbol;
declare const runtimeClaimBrand: unique symbol;
export interface PersonalProviderClaim { readonly [providerClaimBrand]: true; }
export interface PersonalProcessIntent { readonly [processIntentBrand]: true; }
/**
 * Original-parent-only capability, not a serializable ticket or a TTL lease. Losing the parent before
 * durable positive closure leaves the task occupied. No boot adoption/force-close attestation exists.
 */
export interface PersonalRuntimeClaim { readonly [runtimeClaimBrand]: true; }
/** Private cleanup resource CAS, not task outcome or proof of OS/IPC closure. */
export interface PersonalRuntimeFence { readonly generation: number; readonly revision: number; }
export type PersonalProviderPurpose = "auth" | "health" | "operation";
export type PersonalClaimAuthority = "allowed" | "cancel" | "unavailable";
export type PersonalHealthResult =
  | { status: "verified"; identity: PersonalExternalIdentity; capabilities: PersonalCapability[] }
  | { status: "identity_mismatch" }
  | { status: "unavailable"; reason?: string };

/** Durable, nonsecret auth-session fence. Never carries a challenge, code, URL, path or provider output. */
export type PersonalAuthSessionStatus = "active" | "completed" | "cancelled" | "failed" | "expired";
export interface PersonalAuthSessionRecord {
  sessionId: string;
  userId: string;
  provider: PersonalProvider;
  attemptId: string;
  generation: number;
  status: PersonalAuthSessionStatus;
  /** Fixed `snake_case` code of the failure; null otherwise. */
  errorCode: string | null;
  createdAt: number;
  /** Absolute epoch-ms deadline, at most 900 s after creation. Never extended. */
  deadline: number;
  revision: number;
}

/** Trusted host configuration only. This callback is defense in depth, not a cross-DB transaction. */
export interface PersonalControlStoreOptions {
  isUserEnabled(userId: string): boolean;
  /** Opens the store in rehearsal mode (演练模式); see PersonalControlStore. Absent means a normal store. */
  rehearsal?: true;
}
export interface PersonalCandidate {
  generation: number;
}
/** A cleanup fence, not a request to delete files. Only the caller performs process/file cleanup. */
export interface PersonalRevoke {
  generation: number;
  state: "revoking";
}
export interface PersonalRequestSource {
  /** Host-frozen, receipt-gated public Q&A. Never accepted from task HTTP input or shared as execution state. */
  publicConversation?: import("./channel-public-context.ts").PublicConversation;
  /** Host-only immutable scheduled occurrence; never accepted from model input. */
  schedule?: import("./schedule-conversation.ts").ScheduleOrigin;
  /** Host-only immutable async watch wake/check origin; never accepted from model input. */
  watch?: { watchId: string; mode: "mcp_tool" | "agent_check" | "mcp_task" | "event"; checkNumber?: number };
  /** Host-only frozen ingress settings; never part of caller task input or public task source. */
  ingressContext?: InstallationRunContext;
  /** Captured by the host; never accepted as browser or model authority. */
  digitalTwin?: { version?: 2; twinId?: string; identity: import("./digital-twin/model.ts").TwinIdentity; configRevision: number; groupId: string; groupRevision: number; replyMode: "approval" | "automatic"; agentId: string; scopeFingerprint: string; /** Trusted host snapshot; never accepted from task HTTP or model input. */ knowledge?: import("./digital-twin/knowledge-authority.ts").TwinKnowledgeSnapshot; triggerReason?: "platform_mention" | "text_alias" | "content_monitor"; monitorAction?: import("./digital-twin/monitor-model.ts").TwinMonitorAction; evaluationId?: string; batchMessageIds?: readonly string[]; batchFilesInboxId?: string; additionalInstructions?: string };
  provider: "web" | "dingtalk" | "workbench" | "routine" | "agent" | "a2a" | "digital_twin" | "mcp" | "connector";
  /** Configured application/organization namespace from trusted ingress; never a display-name lookup. */
  connectionScope: string;
  conversationId: string;
  messageId: string;
  /** One id per inbound message or task (set at first admission, not part of the dedupe identity); absent on older rows. */
  correlationId?: string | undefined;
  /** R6-3: the group installation a DingTalk task came from (set at first admission, not part of the dedupe identity); absent on older rows. */
  installation?: { installationId: string; hostAccountId: string; /** Recorded by the channel at admission; "group" tasks never receive the member's personal memory. */ conversationKind?: "direct" | "group" } | undefined;
  /** Trusted host-frozen published entry; identifies the publisher's capability binding, never a fabricated group. */
  mcpEntry?: { entryId: string; ownerAccountId: string; agentId: string; revision: number; fingerprint: string } | undefined;
  /**
   * Set by the server at admission, only for a run admitted through the Agent API door (`/api/agent/v1`) with a
   * management-preset credential that asked for `management: true`. Never taken from a caller, model or remote MCP
   * `submit_task`. Absent on every other run and on rows written before it existed: "not the owner door, no management".
   * It is written only when management was granted, so the admission identity of an ordinary run is unchanged.
   */
  agentApi?: { management: true } | undefined;
  /**
   * Set by the server at admission, only for a turn the group chat (Agent API `groups`) granted to an Agent: the run is group-sourced
   * (no personal memory read or learned, see `isGroupSourced`). Never taken from a caller or model. `groupId` is the group the
   * transcript belongs to; the conversation id is `group.<groupId>.<agent digest>` (an Agent API conversation belongs to one Agent), with
   * `.own` behind it for an `ownerOnly` turn.
   */
  groupChat?: { groupId: string; /** The `turn.granted` this run answers: where the memory of the run reads its provenance from the log. */ grantSeq?: number;
    /** Nobody but the Agent's owner, with Agents of their own, had ever been in the group when the turn was granted: the run is not limited to talk. */ ownerOnly?: true } | undefined;
  /**
   * Set by the server at admission, only for an A2A caller whose grant says so (a2a-tool-grants.ts): the run is not limited to talk. Frozen
   * with the request, and the grant is asked again while the run lives: taking it back ends the run.
   */
  a2aAccess?: "full" | undefined;
}
/**
 * Rehearsal marker. A rehearsal task is admitted with this `connectionScope` prefix and the `web` provider (or `mcp`, the Agent API door, which the service marks the same way). The source
 * is part of the immutable admission (and of the source dedupe key), so the mark is durable, cannot change after the
 * flag is turned off, and a replay of the same idempotency key in the other mode is a CONFLICT.
 */
export const REHEARSAL_SCOPE_PREFIX = "rehearsal:";
export function isRehearsalSource(source: { provider: string; connectionScope: string }): boolean {
  return (source.provider === "web" || source.provider === "mcp") && source.connectionScope.startsWith(REHEARSAL_SCOPE_PREFIX);
}
export interface PersonalRequestAgent {
  ownerAccountId: string;
  agentId: string;
  revision: number;
}
/** Approved by the trusted service, never by model-supplied effects or confirmation flags. */
export interface PersonalTaskPolicy {
  revision: number;
  catalogRevision: number;
  actionIds: PersonalActionId[];
}
export interface PersonalAdmissionInput {
  source: PersonalRequestSource;
  agent: PersonalRequestAgent;
  input: string;
  policy: PersonalTaskPolicy;
  /** Caller scoped, independently of the global source+Agent deduplication key. */
  idempotencyKey: string;
  /** The explicit team the caller asked for; omitted is a different intent from naming one (it takes part in idempotency). */
  team?: { teamId: string; revision: number };
}
export interface PersonalAccountPin {
  provider: PersonalProvider;
  generation: number | null;
  identity: PersonalExternalIdentity | null;
}
/** Intake metadata, not Runtime lifecycle or execution permission. */
export interface PersonalTaskRequest {
  requestId: string;
  userId: string;
  source: PersonalRequestSource;
  agent: PersonalRequestAgent;
  policy: PersonalTaskPolicy;
  inputDigest: string;
  accountPins: PersonalAccountPin[];
  audience: "private";
  createdAt: number;
  revision: number;
  revokedAt: number | null;
  /** Public summary of the team this task runs under; the full snapshot never leaves the parent. */
  team?: { ownerAccountId: string; teamId: string; revision: number; name: string } | undefined;
}
/** Store-side request: adds the raw team-context envelope (NULL for pre-v17 rows). Never serialize it. */
export interface PersonalAdmittedRequest extends PersonalTaskRequest {
  teamContext: string | null;
}
/** Parent-captured assignment; tuple equality alone is NOT proof of IPC provenance. */
export interface PersonalRuntimeAssignment {
  runtimeRunId: string;
  executionRunId: string;
  processGeneration: number;
}
/** Parent supplies logical IDs only; the durable resource slot assigns processGeneration. */
export type PersonalRuntimeLogicalIds = Pick<PersonalRuntimeAssignment, "runtimeRunId" | "executionRunId">;
/**
 * Snapshot for the trusted manager, not execution permission. The manager must retain the claim and
 * actual connection object and assert them before dispatch; a copied tuple is NOT IPC provenance.
 */
export interface PersonalRuntimeConnectionScope {
  readonly userId: string;
  readonly requestId: string;
  readonly assignment: Readonly<PersonalRuntimeAssignment>;
}
/** Trusted-parent-only view. Never serialize as public intake metadata. */
export interface PersonalAuthoritativeRequest extends PersonalAdmittedRequest {
  input: string;
  runtimeAssignment: PersonalRuntimeAssignment | null;
}
export interface PersonalOperationInput {
  callId: string;
  actionId: PersonalActionId;
  arguments: Record<string, unknown>;
}
export type PersonalApprovalClass = "admission" | "caller_exact";
export interface PersonalOperationView {
  operationId: string;
  requestId: string;
  actionId: PersonalActionId;
  digest: string;
  provider: PersonalProvider;
  bindingGeneration: number | null;
  approvalClass: PersonalApprovalClass;
  targetSummary: string;
  effectSummary: string;
  revision: number;
  /** One-shot authorization fence for reads AND writes, not an execution state. */
  releasedAt: number | null;
}
export interface PersonalAuthoritativeOperation extends PersonalOperationView {
  callId: string;
  normalizedArguments: Record<string, unknown>;
}
/** Caller-private review text, derived only from the frozen catalog-prepared operation. */
export interface PersonalApprovalView extends Omit<PersonalOperationView, "revision" | "releasedAt" | "bindingGeneration"> {
  /** Null only for a rehearsal task, which never pins a real account generation. */
  bindingGeneration: number | null;
  approvalId: string;
  operationRevision: number;
  /** Approval CAS revision, independent of unrelated task/provider pin revisions. */
  revision: number;
  state: "pending" | "approved" | "consumed" | "rejected";
  createdAt: number;
  expiresAt: number;
}
