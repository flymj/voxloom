import { persistedCodingStore } from "../coding/historical-workspace.ts";
import { resolveAgentBackupModel } from "../accounts/personal-tools/agent-run.ts";
import { previewPlatformProviderModels, syncPlatformProviderModels, previewPlatformProviderDeletion, deletePlatformProvider } from "./platform-provider-models.ts";
import { assertManagedModelSelection } from "../config/managed-model-selection.ts";
import { installationSkillChoices } from "../conversations/skill-choices.ts";
import { normalizeRunPolicy, type InstallationRunPolicy } from "../conversations/run-policy.ts";
import type { InstallationWebAccess } from "../web/resolve-web-access.ts";
import { FEATURE_DISABLED_MESSAGE, featureEnabled, type Feature } from "../config/features.ts";
import { mcpCredentialComplete } from "../mcp/credential-view.ts";
import { z } from "zod";
import {
  agentCreateSchema,
  agentTeamCreateSchema,
  type AgentTeamCreate,
  agentWorkspaceDirectoriesSchema,
  channelConnectionIdentity,
  normalizePzoneBaseUrl,
  type AgentCreateInput,
  type AgentDefinition,
  type AgentTeam,
  type AgentTeamCreateInput,
  type ChannelConnection,
  type ConversationInstallation,
  type InstallationTextGuards,
  type GroupShareMode,
  type InstallationSharedMcpServer,
  type InstallationShareSource,
  type InstallationSharedKnowledge,
  type Provider,
  type ShareLevel,
} from "../domain.ts";
import { pendingShareItems, shareKnowledgeOf, type PendingShareItem } from "../share-source.ts";
import type { ShareNotice } from "../accounts/share-notice.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import {
  ASSISTANT_FIELDS, classifyAgentChange, confirmationKeys, patchFromDefinition,
  type AgentChangeItem, type AgentLike,
} from "./agent-change.ts";
import { classifyTeamChange } from "./team-change.ts";
import {
  ASSISTANT_SYSTEM_PROMPT, buildAssistantMessage, interpretAssistantOutput,
  type AssistantKnowledgeBase, type AssistantMcpServer, type AssistantMessage, type AssistantOutcome,
} from "./agent-assistant.ts";
import { listMcpServers } from "../mcp/servers.ts";
import {
  isShareExpansion,
  isHighExpansion,
  isWriteExpansion,
  normalizeSharedMcp,
  sharedMcpEntryStatus,
  sharedMcpFingerprint,
  sharedMcpPreviewText,
  SharedMcpError,
  type SharedMcpStatus,
} from "../mcp/shared-mcp.ts";
import type { McpScopeServer, McpScopeToolsResult } from "../mcp/mount-host.ts";
import type { AgentAssistantPort } from "./agent-assistant-port.ts";
import { renderTeamInstruction } from "../accounts/personal-tools/agent-run.ts";
import { buildTeamSnapshot } from "../accounts/personal-tools/team-snapshot.ts";
import { publicCapabilitySummary } from "../accounts/agent-capability.ts";
import type { AgentGrantRef } from "../accounts/store.ts";
import { join } from "node:path";
import type { VoxLoomPaths } from "../config/paths.ts";
import {
  applyLibrarySkillUpdate,
  inspectLibrarySkill,
  installAgentSkillFromLink,
  installAgentSkillFromLocalPath,
  installAgentSkillFromOtherAgent,
  installLibraryFromAgent,
  installLibraryLink,
  installLibraryLocalPath,
  previewAgentSkill,
  previewAgentSkillInstallFromAgent,
  previewAgentSkillInstallFromLibrary,
  previewAgentSkillInstallLink,
  previewAgentSkillInstallLocalPath,
  previewLibraryLink,
  previewLibraryLocalPath,
  previewLibrarySkillUpdate,
  removeLibrarySkill,
  type LibraryCandidate,
  type LibraryLinkArgs,
  type LibraryUpdateSource,
} from "../skills/library-chat.ts";
import { assertAccountResourcePath, prepareAccountTenant } from "../accounts/tenant-layout.ts";
import {
  agentWorkspaceStatus,
  assertAgentWorkspacePathAllowed,
  ensureAgentWorkspacePathEntries,
  ensureAgentWorkspaces,
  type AgentWorkspaceStatus,
} from "../workspaces/agent-workspaces.ts";
import { workspaceWriteDecision, type WorkspaceWriteDecision } from "../workspaces/write-isolation.ts";
import { readAccountIntegrationSettings, writeAccountIntegrationSettings, type AccountIntegrationSettingsDTO, type AccountIntegrationSettingsPatch } from "../config/account-integrations.ts";
import type { QcaReadinessReport } from "../qca/readiness.ts";
import {
  readSettings,
  writeSettings,
  type SkillRootSetting,
  type VoxLoomSettings,
} from "../config/settings.ts";
import { CredentialStore, redactSensitiveText } from "../secrets/credential-store.ts";
import {
  type Registry,
  RevisionConflictError,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { AgentSkillStore } from "../skills/agent-skill-store.ts";
import { SkillLibrary, SkillLibraryError } from "../skills/skill-library.ts";
import { AgentSkillManagerService } from "../skills/agent-skill-manager.ts";
import { effectiveSkillSourceHosts } from "../config/skill-source-hosts.ts";
import type { SkillRootEntry } from "../config/skill-roots.ts";
import { createAgentSkillSourceResolver } from "../skills/agent-skill-source.ts";
import { AgentSkillCatalogAdmin, AgentSkillCatalogAdminError, type AgentSkillApplyInput, type AgentSkillApplyResult } from "../skills/skill-catalog-admin.ts";
import type { SkillCatalogBrowseResult, SkillCatalogRoot, SkillCatalogScanResult } from "../skills/skill-catalog.ts";
import { CodingTaskService } from "../coding/task-service.ts";
import { createWaitingPromptAnchor } from "../coding/task-lineage.ts";
import type { CodingTaskStatus } from "../coding/task-model.ts";
import { RoutineService } from "../automation/routine-service.ts";
import type {
  AutomationJob,
  ExecutionNodeCreate,
  RoutineCreate,
  RoutineCreateInput,
  WorkspacePoolCreate,
} from "../automation/model.ts";
import {
  runDingTalkSmoke,
  type DingTalkSmokeInput,
  type DingTalkSmokeResult,
} from "../channels/dingtalk/smoke.ts";
import {
  runFeishuSmoke,
  type FeishuSmokeInput,
  type FeishuSmokeResult,
} from "../channels/feishu/smoke.ts";
import {
  mintWorkbenchToken,
  WORKBENCH_CLIENT_ID,
  WORKBENCH_ROBOT_CODE,
} from "../channels/workbench/model.ts";
import { DynamicKnowledgeService } from "../knowledge/dynamic-service.ts";
import type { MemoryActor, MemoryStatus, MemoryTier } from "../knowledge/memory-lifecycle.ts";
import { drainMemoryOutbox } from "../knowledge/memory-outbox.ts";
import { MemoryDigestService } from "../knowledge/memory-digest.ts";
import type { MemoryActionKind, MemoryActionStatus } from "../knowledge/memory-actions.ts";
import type { AuditActor, MemoryPromptMode, SharedMcpWriteRecord } from "../storage/registry.ts";

const OPERATOR_CLI: MemoryActor = { actorId: null, role: "operator", via: "cli" };
import { KnowledgeImportService } from "../knowledge/import-service.ts";
import {
  KnowLoomBridge,
  listKnowLoomKbReleases,
  type KnowLoomKbList,
  type KnowLoomQueryInput,
  type KnowLoomRelease,
  type KnowLoomStatus,
} from "../knowledge/knowloom-bridge.ts";
import { resolveKnowLoomEndpoint, resolveKnowLoomScopeSources } from "../knowledge/endpoint.ts";
import { isBareKbId, parseKbRef } from "../knowledge/kb-ref.ts";
import { KnowledgeRetriever } from "../knowledge/retriever.ts";
import { CodingTelemetryProjection } from "../coding/coding-telemetry.ts";
import { codingEventProjector } from "../coding/coding-projection.ts";
import { requestCodingDeliveryRecovery } from "../coding/delivery-recovery.ts";
import { CodingTaskOutboxReconciler } from "../coding/task-outbox-reconciler.ts";
import type {
  AnnouncementDraftPort,
} from "../announcements/draft-service.ts";
import type {
  AgentAnnouncement,
  ConversationTargetSnapshot,
  RobotTargetSnapshot,
} from "../announcements/model.ts";
import { RobotAdmin } from "../notify/robot-admin.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import { resolveDefaultModel } from "../config/provisions.ts";
import { runtimeReasoningProfile, type DeclaredReasoningProfile } from "../config/reasoning-declaration.ts";
import { thinkingControlOf, ThinkingEffortUnsupportedError, type ThinkingControl } from "../runtime/thinking-profile.ts";
import { OpsAdmin } from "../ops/ops-admin.ts";
import type { RunLogReadPort } from "../ops/run-log-api.ts";
import { TargetAdmin } from "../ops/target-admin.ts";
import { TargetLoginTester } from "../ops/target-login.ts";
import type { OpsAdminApiServices } from "./ops-admin-api.ts";

const TASK_STATES = new Set<CodingTaskStatus>([
  "queued",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
]);

const HEALTH_STALE_AFTER_MS = 15_000;

export interface ModelReasoningProfile {
  param_format: ThinkingControl["paramFormat"];
  levels: string[];
  default?: string;
  /** False when "off" cannot be chosen: the profile forbids it (e.g. GLM keeps thinking on) or "none" is not among the levels. */
  off_allowed?: boolean;
}

export type AdminChannelConnection = Pick<
  ChannelConnection,
  | "connectionId"
  | "provider"
  | "displayName"
  | "clientId"
  | "robotCode"
  | "secretGeneration"
  | "enabled"
  | "revision"
  | "healthState"
  | "healthCheckedAt"
  | "defaultAgentId"
  | "streamingCardTemplateId"
  | "codingCardTemplateId"
  | "streamingCardContentKey"
  | "reactionEmoji"
> & { healthStale: boolean };

function notFound(label: string): never {
  throw new Error(`${label} not found`);
}

function taskStateFromSchedule(status: string): CodingTaskStatus {
  if (status === "retry") return "queued";
  if (status === "cancel_requested") return "cancelling";
  if (TASK_STATES.has(status as CodingTaskStatus)) {
    return status as CodingTaskStatus;
  }
  throw new Error("coding task schedule has an invalid state");
}

export class AdminRevisionConflictError extends Error {
  constructor(readonly currentRevision: number) {
    super("administration revision conflict");
    this.name = "AdminRevisionConflictError";
  }
}

/** Fixed-code conflict when deleting an enabled or referenced Agent. */
export class AdminAgentDeleteError extends Error {
  readonly status = 409;
  constructor(readonly code: "agent_delete_enabled" | "agent_delete_referenced") {
    super(code === "agent_delete_enabled" ? "请先停用 Agent，再删除。" : "Agent 仍被会话、连接、团队、用户组或定时任务引用，请先解除关联再删除。");
  }
}

/** Fixed-code 400 for a team whose coordinator or own-account member cannot be used. */
export class AdminTeamError extends Error {
  readonly status = 400;
  constructor(readonly code: "team_coordinator_invalid" | "team_member_invalid" | "team_ack_invalid") {
    super(code === "team_coordinator_invalid" ? "The coordinator must be an enabled local Agent of this account."
      : code === "team_member_invalid" ? "A team member of this account must be an existing Agent."
      : "Every acknowledgement must name a confirm-tier change of this exact request (no blanket acknowledgements).");
    this.name = "AdminTeamError";
  }
}

/** Fixed-code 400 when a field of a feature this build does not include is set. */
export class AdminFeatureDisabledError extends Error {
  readonly status = 400;
  readonly code = "feature_disabled";
  constructor(readonly feature: Feature) {
    super(`${FEATURE_DISABLED_MESSAGE}: ${feature}`);
    this.name = "AdminFeatureDisabledError";
  }
}

const A2A_FIELDS = ["a2aCardUrl", "a2aSkills", "a2aAuth", "a2aPublished", "a2aCertPin", "a2aAllowPrivate", "a2aPeerPublicKey", "a2aRelayUrl", "a2aRelayCertPin"] as const;
const QCA_FIELDS = ["qcaAgentId", "qcaEnvironmentId"] as const;

/** Rejects setting a gated field to a non-default value that differs from the stored one; clearing is always allowed. */
export function assertAgentFeatures(input: Partial<AgentCreateInput>, existing: AgentDefinition | null): void {
  const record = input as Record<string, unknown>;
  const was = (existing ?? {}) as Record<string, unknown>;
  const changed = (key: string, off: unknown): boolean => {
    const value = record[key];
    if (value === undefined) return false;
    const isOff = Array.isArray(off) ? Array.isArray(value) && value.length === 0 : value === off;
    return !isOff && JSON.stringify(value) !== JSON.stringify(was[key]);
  };
  if (!featureEnabled("a2a") && (input.kind === "a2a" && existing?.kind !== "a2a"
    || A2A_FIELDS.some((key) => changed(key, key === "a2aAuth" ? "none" : (key === "a2aPublished" || key === "a2aAllowPrivate") ? false : key === "a2aSkills" ? [] : "")))) {
    throw new AdminFeatureDisabledError("a2a");
  }
  if (!featureEnabled("qca") && (input.kind === "qca" && existing?.kind !== "qca"
    || QCA_FIELDS.some((key) => changed(key, "")))) {
    throw new AdminFeatureDisabledError("qca");
  }
  if (!featureEnabled("channel:pzone") && changed("pzoneAccess", "off")) {
    throw new AdminFeatureDisabledError("channel:pzone");
  }
}

export class AdminKnowledgeSourceError extends Error {
  readonly status = 400;
  readonly code = "kb_source_unknown";
  constructor(readonly sourceId: string) {
    super(`Knowledge source ${sourceId} is not available to this account.`);
    this.name = "AdminKnowledgeSourceError";
  }
}

/**
 * Self-applied patches may touch workspaceDirectories since the 2026-11-22 permission model: the owner's own
 * interactive runs (and owner-acknowledged self-apply) set working directories directly. `mcpServers` additions
 * stay confirm-tier, so they only land with the owner's acknowledgement (never pre-acknowledged here).
 */

/** Deprecated with `AgentDefinition.readOnly` (QA-lane S4): nothing raises it any more; kept exported for one release. */
export class AdminReadOnlyAgentError extends Error {
  readonly status = 400;
  readonly code = "read_only_agent";
  constructor() {
    super("只读 Agent 的工作目录必须全部为只读（read_only）。");
    this.name = "AdminReadOnlyAgentError";
  }
}

export class AdminMcpServerError extends Error {
  readonly status = 400;
  readonly code = "mcp_server_unknown";
  constructor(readonly serverId: string) {
    super(`MCP server ${serverId} is not configured; add it with \`voxloom mcp add\` first.`);
    this.name = "AdminMcpServerError";
  }
}

/** Group-shared MCP tools widen who can use the operator's credential: needs `group_share` acknowledged. */
export class AdminSharedMcpConfirmationError extends Error {
  readonly status = 409;
  readonly code = "confirmation_required";
  constructor(readonly details: { preview: string; changes: string[] }) {
    super("Sharing these tools with the whole group needs explicit confirmation.");
    this.name = "AdminSharedMcpConfirmationError";
  }
}

/** Where shared-MCP validation reads the live tool catalogue (an `McpMountHost` in practice). */
export interface SharedMcpToolsSource {
  /** Scope the console process's MCP settings and credentials belong to. */
  ownerAccountId: string;
  list(ownerAccountId: string): McpScopeServer[];
  tools(ownerAccountId: string, serverId: string): Promise<McpScopeToolsResult>;
}

/** How the platform host resolves a sharing source account (absent in account workers, which can only name themselves). */
export interface GroupSharingPort {
  accountEnabled(accountId: string): boolean;
  displayName(accountId: string): string | null;
  /** Plugins the account has installed now (read from the platform control store). */
  installedPlugins(accountId: string): Promise<{ id: string; label: string }[]>;
  listCandidates(): { accountId: string; displayName: string }[];
  /** Current opted-in, self-owned KB metadata only. Unavailable sources reject. */
  knowledgeBases?(accountId: string): Promise<{ kbId: string; name: string }[]>;
  /** Synchronous authoritative consent fence, checked without an await before the write. */
  knowledgeRequestAllowed?(accountId: string, kbIds: readonly string[]): boolean;
  /**
   * K2: opens the installation-audience KnowledgeShare that makes a knowledge grant effective at once (the operator grants it; no
   * second confirmation). Absent when knowledge sharing is not available in this process.
   */
  openKnowledgeShare?(input: { ownerAccountId: string; installationId: string; kbIds: readonly string[]; label: string }): Promise<{ shareId: string; confirmedAt: number }>;
  /** Withdraws a share opened by a write that then failed, so a retry does not stack tokens. */
  revokeKnowledgeShare?(ownerAccountId: string, shareId: string): Promise<void>;
  /** MCP servers configured in the account's tenant scope (no URL, header or token). */
  mcpServers(accountId: string): { serverId: string; label: string }[];
}

export type SharingStatus = "active" | "inactive_source_disabled" | "inactive_no_plugins" | "withdrawn" | "none";

export interface GroupSharingCandidate {
  knowledgeBases: { kbId: string; name: string }[];
  accountId: string;
  displayName: string;
  plugins: { id: string; label: string }[];
  mcpServers: { serverId: string; label: string }[];
}

export type InstallationGroupSharingView = InstallationSharedMcpView & {
  sharingStatus: SharingStatus;
  shareSourceDisplayName: string | null;
};

type PlannedSharedMcp = Omit<InstallationSharedMcpServer, "tools"> & { tools: Array<{ name: string; access: ShareLevel; level: ShareLevel }> };

/** What was asked to be shared (per tool `access` = requested level), as opposed to the derived `sharedMcp` view (confirmed level). */
function requestedMcpOf(source: ConversationInstallation["shareSource"]): InstallationSharedMcpServer[] {
  return (source?.mcp ?? []).map((entry) => ({
    serverId: entry.serverId, fingerprint: entry.fingerprint, confirmedAt: entry.confirmedAt ?? 0,
    tools: entry.tools.map((tool) => ({ name: tool.name, access: tool.requestedLevel })),
  }));
}

export type InstallationSharedMcpView = Omit<ConversationInstallation, "sharedMcp"> & {
  sharedMcp: (ConversationInstallation["sharedMcp"][number] & { status: SharedMcpStatus })[];
};

export class AdminAssistantFieldError extends Error {
  readonly status = 400;
  readonly code = "assistant_field_not_allowed";
  constructor(readonly fields: string[]) {
    super(`Fields not allowed through the Agent assistant: ${fields.join(", ")}`);
    this.name = "AdminAssistantFieldError";
  }
}

export class AdminConfirmationRequiredError extends Error {
  readonly status = 409;
  readonly code = "confirmation_required";
  constructor(readonly items: AgentChangeItem[]) {
    super("This change widens the Agent's capabilities and needs explicit confirmation.");
    this.name = "AdminConfirmationRequiredError";
  }
}

/** The assistant cannot run: no port in this host (503), the Agent's model cannot be used (422) or the model call failed (502). */
export class AdminAssistantUnavailableError extends Error {
  constructor(
    readonly code: "assistant_unavailable" | "assistant_model_unavailable" | "assistant_failed",
    readonly status: 503 | 422 | 502,
    message: string,
  ) {
    super(message);
    this.name = "AdminAssistantUnavailableError";
  }
}

export type AgentRevisionSource = "console" | "assistant" | "restore" | "self" | "cli" | "unknown";

export interface AgentRevisionSummary {
  revision: number;
  createdAt: number;
  changedKeys: string[];
  source: AgentRevisionSource;
}

export interface AgentAssistantApplyResult {
  agent: AgentDefinition;
  items: AgentChangeItem[];
}

function revisionChecked<T>(
  operation: () => T,
  currentRevision: () => number,
): T {
  try {
    return operation();
  } catch (error) {
    if (
      error instanceof RevisionConflictError ||
      (error instanceof Error && error.message.includes("revision conflict"))
    ) {
      throw new AdminRevisionConflictError(currentRevision());
    }
    throw error;
  }
}

export interface AdminKnowledgeEntitlement {
  knowledgeId: string;
  kbIds: readonly string[];
}

export interface AdminServiceOptions {
  registry: Registry;
  workspaces: WorkspaceManager;
  credentials: CredentialStore;
  // Optional faces wired by hosts that can reach them; CLI commands that never
  // touch them may omit them.
  paths?: VoxLoomPaths;
  /** Owner account of this registry (A2A token refs); absent for the platform console. */
  ownerAccountId?: string;
  skillCatalogAccountWorker?: boolean;
  /** Root-scoped workers use the operator's current approved roots instead of the leaf process projection. */
  sharedSkillRoots?: () => readonly SkillRootEntry[];
  runtimeConfig?: RuntimeConfigDispatch;
  knowloomBridgeFactory?: KnowLoomBridgeFactory;
  // The QCA platform catalog behind the Agent dialog's two remote dropdowns. A
  // thunk rather than a report so each call reaches the platform: a cached list
  // would offer identifiers the platform no longer lists.
  qcaReadiness?: () => Promise<QcaReadinessReport>;
  dingTalkSmoke?: (input: DingTalkSmokeInput) => Promise<DingTalkSmokeResult>;
  feishuSmoke?: (input: FeishuSmokeInput) => Promise<FeishuSmokeResult>;
  announcementDraft?: AnnouncementDraftPort;
  agentAssistant?: AgentAssistantPort;
  /** Knowledge bases the owner can currently see; absent when this host has no such listing. */
  visibleKnowledge?: () => Promise<AssistantKnowledgeBase[]>;
  /** Host-only live provisions used to authorize newly added p: refs. */
  knowledgeEntitlements?: () => readonly AdminKnowledgeEntitlement[];
  /** Refresh the proof immediately before the synchronous Registry write. */
  refreshKnowledgeEntitlements?: () => Promise<readonly AdminKnowledgeEntitlement[]>;
  now?: () => number;
  /** Live MCP tool catalogue for group-shared tool validation; absent hosts can only clear shares. */
  sharedMcpTools?: SharedMcpToolsSource;
  /** Platform host only: resolves sharing source accounts, their plugins and MCP servers. */
  groupSharing?: GroupSharingPort;
  /** Tells a source account in DingTalk when an operator asks to share its identity's writes (R6-1); absent: no message. */
  shareNotice?: ShareNotice;
  /** Read-only run-log archive port for the board task log panel; null until the
   * host owns a log store. Writes stay with the execution worker. */
  opsRunLogs?: RunLogReadPort | null;
  /** True only when the host wired the board execution worker + Runtime dispatch
   * ports; the ops API advertises execution availability from this, never from
   * request data. Absent means fail-closed (execution unavailable). */
  opsExecutionAvailable?: boolean;
}

export type AnnouncementTargetOption =
  | (ConversationTargetSnapshot & { kind: "conversation" })
  | (RobotTargetSnapshot & { health: "unknown" | "ready" | "suspended" });

export type RuntimeConfigDispatch = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export interface KnowLoomBridgePort {
  readonly endpoint: string;
  status(): Promise<KnowLoomStatus>;
  listKbs(): Promise<KnowLoomKbList>;
  query(input: KnowLoomQueryInput): Promise<string>;
  search(input: KnowLoomQueryInput): Promise<string>;
}

export type KnowLoomBridgeFactory = (endpoint: string, authorization?: string) => KnowLoomBridgePort;

/**
 * A remote qca Agent runs no local model, so NEW ones must carry the "qca:remote" sentinel. This is not in the domain
 * schema because stored legacy qca definitions (and many fixtures) carry other ids and must keep loading.
 * Surfaces as a ZodError, i.e. the same 400 as any other invalid Agent input.
 */
function assertQcaSentinel(kind: string | undefined, modelId: string): void {
  if (kind === "qca" && modelId !== "qca:remote") {
    throw new z.ZodError([{ code: "custom", path: ["modelId"], message: "a qca Agent must use modelId qca:remote" }]);
  }
}

export class AdminService {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #credentials: CredentialStore;
  readonly #paths: VoxLoomPaths | null;
  readonly #ownerAccountId: string;
  readonly #skillCatalogAccountWorker: boolean;
  readonly #sharedSkillRoots: (() => readonly SkillRootEntry[]) | null;
  readonly #runtimeConfig: RuntimeConfigDispatch | null;
  readonly #qcaReadiness: (() => Promise<QcaReadinessReport>) | null;
  readonly #knowloomBridgeFactory: KnowLoomBridgeFactory;
  readonly #dingTalkSmoke: (input: DingTalkSmokeInput) => Promise<DingTalkSmokeResult>;
  readonly #feishuSmoke: (input: FeishuSmokeInput) => Promise<FeishuSmokeResult>;
  readonly #announcementDraft: AnnouncementDraftPort | null;
  readonly #agentAssistant: AgentAssistantPort | null;
  readonly #visibleKnowledge: (() => Promise<AssistantKnowledgeBase[]>) | null;
  readonly #knowledgeEntitlements: (() => readonly AdminKnowledgeEntitlement[]) | null;
  readonly #refreshKnowledgeEntitlements: (() => Promise<readonly AdminKnowledgeEntitlement[]>) | null;
  #knowledgeEntitlementValues: readonly AdminKnowledgeEntitlement[];
  readonly #now: () => number;
  readonly #sharedMcpTools: SharedMcpToolsSource | undefined;
  readonly #groupSharing: GroupSharingPort | undefined;
  readonly #shareNotice: ShareNotice | undefined;
  readonly #accountHost: boolean;
  readonly #opsRunLogs: RunLogReadPort | null;
  readonly #opsExecutionAvailable: boolean;
  #knowloomBridge: KnowLoomBridgePort | null = null;
  #knowloomAuthorization = "";

  constructor(options: AdminServiceOptions) {
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#credentials = options.credentials;
    this.#sharedMcpTools = options.sharedMcpTools;
    this.#groupSharing = options.groupSharing;
    this.#shareNotice = options.shareNotice;
    this.#accountHost = options.ownerAccountId !== undefined;
    this.#paths = options.paths ?? null;
    this.#ownerAccountId = options.ownerAccountId ?? "platform";
    this.#skillCatalogAccountWorker = options.skillCatalogAccountWorker === true;
    this.#sharedSkillRoots = options.sharedSkillRoots ?? null;
    this.#runtimeConfig = options.runtimeConfig ?? null;
    this.#qcaReadiness = options.qcaReadiness ?? null;
    this.#knowloomBridgeFactory =
      options.knowloomBridgeFactory ??
      ((endpoint, authorization) => new KnowLoomBridge({
        endpoint,
        ...(authorization === undefined || authorization === "" ? {} : { authorization }),
      }));
    this.#dingTalkSmoke = options.dingTalkSmoke ?? runDingTalkSmoke;
    this.#feishuSmoke = options.feishuSmoke ?? runFeishuSmoke;
    this.#announcementDraft = options.announcementDraft ?? null;
    this.#agentAssistant = options.agentAssistant ?? null;
    this.#visibleKnowledge = options.visibleKnowledge ?? null;
    this.#knowledgeEntitlementValues = [...(options.knowledgeEntitlements?.() ?? [])];
    this.#refreshKnowledgeEntitlements = options.refreshKnowledgeEntitlements ?? null;
    // Direct account workers keep their live read port. Root Console instead
    // consumes only the snapshot refreshed immediately before its CAS write.
    this.#knowledgeEntitlements = this.#refreshKnowledgeEntitlements === null && options.knowledgeEntitlements !== undefined
      ? options.knowledgeEntitlements
      : () => this.#knowledgeEntitlementValues;
    this.#now = options.now ?? (() => Date.now());
    this.#opsRunLogs = options.opsRunLogs ?? null;
    this.#opsExecutionAvailable = options.opsExecutionAvailable === true;
  }

  opsAdminApi(): OpsAdminApiServices {
    if (this.#paths === null) throw new Error("Ops administration requires configured paths");
    const targets = this.#registry.executionTargets();
    return {
      // One stable trusted owner per independently isolated account Registry.
      // Identical labels in different tenant DBs do NOT share authority. Neither
      // request bodies nor headers choose this identity, Registry or its paths.
      ops: new OpsAdmin({ registry: this.#registry, credentials: this.#credentials, operatorId: "console-owner", now: this.#now }),
      targets: new TargetAdmin({ registry: targets, credentials: this.#credentials, paths: this.#paths }),
      loginTester: new TargetLoginTester({ registry: targets, credentials: this.#credentials, paths: this.#paths }),
      assignments: {
        listBindings: filter => targets.listBindings(filter),
        bindingFor: (agentId, targetId, options) => targets.bindingFor(agentId, targetId, options),
        eligibilityForAgent: agentId => targets.eligibilityForAgent(agentId),
      },
      ...(this.#opsRunLogs === null ? {} : { runLogs: this.#opsRunLogs }),
      subscriptions: this.#registry.robotSubscriptions(),
      robots: this.#registry.notifyRobots(),
      executionAvailable: this.#opsExecutionAvailable,
    };
  }

  overview() {
    const agents = this.#registry.listAgents();
    const channels = this.listChannels();
    const enabledChannels = channels.filter((channel) => channel.enabled);
    const now = this.#now();
    const staleChannels = enabledChannels.filter(
      (channel) =>
        channel.healthState === "ready" &&
        now - channel.healthCheckedAt > HEALTH_STALE_AFTER_MS,
    );
    const staleIds = new Set(staleChannels.map((channel) => channel.connectionId));
    const readyChannels = enabledChannels.filter(
      (channel) =>
        channel.healthState === "ready" && !staleIds.has(channel.connectionId),
    );
    const installations = this.listInstallations();
    const visibleIds = new Set(installations.map((item) => item.installationId));
    const schedules = this.#registry.listCodingTaskSchedules()
      .filter((schedule) => visibleIds.has(schedule.installationId));
    const taskStates: Record<string, number> = {};
    for (const schedule of schedules) {
      const state = taskStateFromSchedule(schedule.status);
      taskStates[state] = (taskStates[state] ?? 0) + 1;
    }
    const notificationFailures = schedules.filter((schedule) =>
      this.#registry.getCodingNotificationSchedule(schedule.taskId)?.status ===
      "failed"
    ).length;
    const nextAction = agents.length === 0
      ? "create_agent"
      : channels.length === 0
        ? "connect_channel"
        : readyChannels.length === 0
          ? "review_health"
        : this.listDiscoveredConversations().length === 0
          ? "discover_conversation"
          : installations.length === 0
            ? "bind_installation"
            : "review_health";
    return {
      agents: {
        total: agents.length,
        enabled: agents.filter((agent) => agent.enabled).length,
      },
      channels: {
        total: channels.length,
        enabled: enabledChannels.length,
        ready: readyChannels.length,
        stale: staleChannels.length,
        stopped: enabledChannels.filter((channel) =>
          channel.healthState === "stopped"
        ).length,
        connecting: enabledChannels.filter((channel) =>
          channel.healthState === "connecting"
        ).length,
        degraded: enabledChannels.filter((channel) =>
          channel.healthState === "degraded"
        ).length,
        needsAttention: enabledChannels.length - readyChannels.length,
      },
      installations: {
        total: installations.length,
        active: installations.filter((installation) =>
          installation.state === "active" && installation.enabled
        ).length,
      },
      tasks: { total: schedules.length, states: taskStates },
      notificationFailures,
      nextAction,
    };
  }

  listAgents(): AgentDefinition[] {
    return this.#registry.listAgents();
  }

  #a2aTokenRef(agentId: string): string {
    return `${this.#ownerAccountId}/${agentId}`;
  }

  /** Agent plus whether a write-only A2A bearer token is stored; the token itself never leaves the store. */
  agentView(agent: AgentDefinition, decision?: WorkspaceWriteDecision): AgentDefinition & { a2aTokenConfigured: boolean; workspaceStatus?: AgentWorkspaceStatus } {
    let configured = false;
    if (agent.kind === "a2a") {
      try { configured = this.#credentials.getA2aToken(this.#a2aTokenRef(agent.agentId)) !== null; } catch { /* unreadable store */ }
    }
    const paths = this.#paths;
    return {
      ...agent,
      a2aTokenConfigured: configured,
      ...(paths === null ? {} : { workspaceStatus: agentWorkspaceStatus(paths, agent, decision ?? workspaceWriteDecision(paths)) }),
    };
  }

  listAgentViews(): Array<AgentDefinition & { a2aTokenConfigured: boolean; workspaceStatus?: AgentWorkspaceStatus }> {
    const decision = this.#paths === null ? undefined : workspaceWriteDecision(this.#paths);
    return this.listAgents().map((agent) => this.agentView(agent, decision));
  }

  /** Working directories of one Agent with the write decision in effect (CLI `agent workspace list`, Console). */
  agentWorkspaceStatus(agentId: string): AgentWorkspaceStatus {
    const paths = this.#requirePaths();
    return agentWorkspaceStatus(paths, this.agent(agentId), workspaceWriteDecision(paths));
  }

  #a2aAgent(agentId: string): AgentDefinition {
    const agent = this.#registry.getAgent(agentId);
    if (agent === null || agent.kind !== "a2a") return notFound("A2A Agent");
    return agent;
  }

  putA2aToken(agentId: string, token: string): { a2aTokenConfigured: true } {
    this.#a2aAgent(agentId);
    this.#credentials.putA2aToken(this.#a2aTokenRef(agentId), token);
    return { a2aTokenConfigured: true };
  }

  deleteA2aToken(agentId: string): { a2aTokenConfigured: false } {
    this.#a2aAgent(agentId);
    this.#credentials.deleteA2aToken(this.#a2aTokenRef(agentId));
    return { a2aTokenConfigured: false };
  }

  // ------------------------------------------------------------------ Agent teams (design 2026-10-08 §2.1)

  /** The coordinator must be an enabled local Agent of THIS registry; own-account members must exist (not qca); foreign refs are shape-only (existence is checked per run). */
  #assertTeamRefs(coordinator: AgentGrantRef | undefined, members: AgentTeamCreateInput["members"]): void {
    if (coordinator !== undefined) {
      const agent = coordinator.ownerAccountId === this.#ownerAccountId ? this.#registry.getAgent(coordinator.agentId) : null;
      if (agent === null || agent.kind !== "local" || !agent.enabled) throw new AdminTeamError("team_coordinator_invalid");
    }
    for (const member of members ?? []) {
      if (member.ref.ownerAccountId !== this.#ownerAccountId) continue;
      const agent = this.#registry.getAgent(member.ref.agentId);
      if (agent === null || agent.kind === "qca") throw new AdminTeamError("team_member_invalid");
    }
  }

  listTeams(): AgentTeam[] { return this.#registry.listTeams(); }

  team(teamId: string): AgentTeam { return this.#registry.getTeam(teamId) ?? notFound("Team"); }

  /** Rejects an acknowledgement that does not name a confirm-tier item of this exact change (no blanket acks), then any unacknowledged one. */
  #assertTeamAcks(items: AgentChangeItem[], acknowledged: readonly string[]): void {
    const valid = new Set(confirmationKeys(items));
    if (acknowledged.some(key => !valid.has(key))) throw new AdminTeamError("team_ack_invalid");
    if (items.some(item => item.tier === "confirm" && !acknowledged.includes(item.key))) throw new AdminConfirmationRequiredError(items);
  }

  /** The full team a patch produces, merged exactly as Registry.updateTeam merges it (omitted fields keep their stored value). */
  #resolveTeamPatch(current: AgentTeam, patch: Partial<AgentTeamCreateInput>): AgentTeamCreate {
    return agentTeamCreateSchema.parse({
      name: patch.name ?? current.name, description: patch.description ?? current.description, enabled: patch.enabled ?? current.enabled,
      coordinator: patch.coordinator ?? current.coordinator, members: patch.members ?? current.members,
      policy: patch.policy === undefined ? current.policy : { ...current.policy, ...patch.policy },
      instructionsAddendum: patch.instructionsAddendum ?? current.instructionsAddendum,
    });
  }

  /**
   * Full validation of a create (`teamId` undefined) or update without writing: schema, references, the revision check and
   * the confirmation classification. The routes' `?dryRun=1` and the real writers share it.
   */
  previewTeamChange(input: { teamId?: string; expectedRevision?: number; value: Partial<AgentTeamCreateInput> }):
    { dryRun: true; before: AgentTeam | null; after: AgentTeamCreate; items: AgentChangeItem[] } {
    if (input.teamId === undefined) {
      const after = agentTeamCreateSchema.parse(input.value);
      this.#assertTeamRefs(after.coordinator, after.members);
      return { dryRun: true, before: null, after, items: classifyTeamChange(null, after) };
    }
    const before = this.team(input.teamId);
    if (input.expectedRevision !== undefined && before.revision !== input.expectedRevision) throw new AdminRevisionConflictError(before.revision);
    this.#assertTeamRefs(input.value.coordinator, input.value.members ?? []);
    const after = this.#resolveTeamPatch(before, input.value);
    return { dryRun: true, before, after, items: classifyTeamChange(before, after) };
  }

  createTeam(input: AgentTeamCreateInput, acknowledged: readonly string[] = []): AgentTeam {
    const { after, items } = this.previewTeamChange({ value: input });
    this.#assertTeamAcks(items, acknowledged);
    return this.#registry.createTeam(after);
  }

  updateTeam(teamId: string, expectedRevision: number, patch: Partial<AgentTeamCreateInput>, acknowledged: readonly string[] = []): AgentTeam {
    const { items } = this.previewTeamChange({ teamId, expectedRevision, value: patch });
    this.#assertTeamAcks(items, acknowledged);
    return revisionChecked(() => this.#registry.updateTeam(teamId, expectedRevision, patch), () => this.team(teamId).revision);
  }

  /** Compare-and-swap delete: a stale revision is a conflict, an unknown team is not found. */
  deleteTeam(teamId: string, expectedRevision: number): void {
    this.team(teamId);
    revisionChecked(() => this.#registry.deleteTeam(teamId, expectedRevision), () => this.#registry.getTeam(teamId)?.revision ?? 0);
  }

  /** The exact team text a run would receive (coordinator and each member), for the Console preview. */
  previewTeam(teamId: string): { coordinator: string; members: Record<string, string> } {
    const team = this.team(teamId);
    // Own Agents are read from this account's registry; other accounts' members show only their id (the root preview has the full directory).
    const snapshot = buildTeamSnapshot(team, ref => {
      const own = ref.ownerAccountId === this.#ownerAccountId ? this.#registry.getAgent(ref.agentId) : null;
      return own === null ? { agentRevision: 1, name: ref.agentId, capability: "" }
        : { agentRevision: own.revision, name: own.displayName, capability: publicCapabilitySummary(own.serviceProfile) };
    });
    const render = (role: "coordinator" | "member", self: { ownerAccountId: string; agentId: string }) => renderTeamInstruction({ snapshot, role, self });
    return {
      coordinator: render("coordinator", team.coordinator),
      members: Object.fromEntries(team.members.map(member => [member.ref.agentId, render("member", member.ref)])),
    };
  }

  agent(agentId: string): AgentDefinition {
    return this.#registry.getAgent(agentId) ?? notFound("Agent");
  }

  /**
   * Every synchronous check {@link createAgent} and `Registry.createAgent` run before their write, run without touching SQLite or the
   * filesystem: one entry per field that would be refused, with the refusal's own code and a readable message. Empty when the create
   * would pass these checks. (Thinking effort is checked separately with {@link assertThinkingEffortOffered} because it queries Runtime.)
   */
  agentCreateProblems(input: AgentCreateInput): Array<{ field: string; code: string; message: string }> {
    const problems: Array<{ field: string; code: string; message: string }> = [];
    const seen = new Set<string>();
    const add = (field: string, code: string, message: string): void => {
      const normalizedCode = /^[a-z0-9_]{1,64}$/u.test(code) ? code : "invalid_arguments";
      const key = `${field}\u0000${message}`;
      if (seen.has(key)) return;
      seen.add(key);
      problems.push({ field, code: normalizedCode, message });
    };
    const check = (field: string, run: () => void): void => {
      try { run(); } catch (error) {
        const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : error instanceof Error ? error.message : "invalid_arguments";
        add(field, code, error instanceof Error ? error.message : String(error));
      }
    };
    const hasSkills = Array.isArray(input.skills) && input.skills.length > 0;
    const parsed = agentCreateSchema.safeParse(hasSkills ? { ...input, skills: [] } : input);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = issue.path.length > 0 ? String(issue.path[0]) : "configuration";
        const path = issue.path.join(".");
        add(field, "invalid_arguments", path === "" ? issue.message : `${path}: ${issue.message}`);
      }
    }
    check("features", () => assertAgentFeatures(input, null));
    check("modelId", () => assertQcaSentinel(input.kind, input.modelId));
    const checkModel = (field: "modelId" | "memoryModelId" | "backupModelId", id: string | null | undefined, selection: { kind?: string; modelId?: string | null; memoryModelId?: string | null; backupModelId?: string | null }): void => {
      if (typeof id !== "string" || id === "") return;
      try { this.#registry.assertModelSelection(selection); } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        if (raw === "platform_models_pending") add("modelId", "unavailable", "The model catalog is being updated; try again in a moment.");
        else if (raw === "platform_default_backup_collision") add("backupModelId", "invalid_arguments", "Backup model resolves to the same model as the platform default.");
        else if (raw === "platform_model_unavailable") add(field, "platform_model_unavailable", `Model ${id} is not available to this account.`);
        else add(field, "invalid_arguments", raw);
      }
    };
    const kindOpt = input.kind === undefined ? {} : { kind: input.kind };
    checkModel("modelId", input.modelId, { ...kindOpt, modelId: input.modelId, memoryModelId: null, backupModelId: null });
    checkModel("memoryModelId", input.memoryModelId, { ...kindOpt, modelId: null, memoryModelId: input.memoryModelId ?? null, backupModelId: null });
    checkModel("backupModelId", input.backupModelId, { ...kindOpt, modelId: input.modelId, memoryModelId: null, backupModelId: input.backupModelId ?? null });
    if (!problems.some(problem => problem.field === "backupModelId")) {
      check("backupModelId", () => this.#assertBackupModelSelection({ agentId: "new", modelId: input.modelId, backupModelId: input.backupModelId ?? null }));
    }
    if (hasSkills) add("skills", "invalid_arguments", "Skills cannot be selected when an Agent is created.");
    if (Array.isArray(input.knowloomKbs)) check("knowloomKbs", () => this.#assertKnowledgeSources(input.knowloomKbs as string[], []));
    if (Array.isArray(input.mcpServers)) check("mcpServers", () => this.#assertMcpServers(input.mcpServers as string[], []));
    if (this.#paths !== null && input.workspaceDirectories !== undefined) {
      const dirs = agentWorkspaceDirectoriesSchema.safeParse(input.workspaceDirectories);
      if (dirs.success) {
        for (const entry of dirs.data) {
          if (entry.kind === "path") check("workspaceDirectories", () => assertAgentWorkspacePathAllowed(this.#paths!, entry.path));
        }
      }
    }
    return problems;
  }

  /** `agentId` is for a caller that must know the id before the Agent exists (a transfer that can be interrupted); it has to be unused. */
  createAgent(input: AgentCreateInput, agentId?: string): AgentDefinition {
    assertAgentFeatures(input, null);
    this.#assertBackupModelSelection({ agentId: "new", modelId: input.modelId, backupModelId: input.backupModelId ?? null });
    if ((input.skills?.length ?? 0) > 0) {
      throw new Error("Create the Agent before installing and selecting its skills");
    }
    this.#assertKnowledgeSources(input.knowloomKbs ?? [], []);
    this.#assertMcpServers(input.mcpServers ?? [], []);
    // `readOnly` is deprecated and ignored (the schema reads it back as false): 「仅问答」 is the conversation's task mode.
    assertQcaSentinel(input.kind, input.modelId);
    const paths = this.#paths;
    if (paths === null) return this.#registry.createAgent(input, agentId);
    // Ensure before write: a path that is forbidden or cannot be created prevents the write.
    // The home is keyed by the new agent id, so it is created right after the write (best effort;
    // every run assembly ensures it again).
    ensureAgentWorkspacePathEntries(paths, agentWorkspaceDirectoriesSchema.parse(input.workspaceDirectories));
    const created = this.#registry.createAgent(input, agentId);
    try { ensureAgentWorkspaces(paths, created); } catch { /* recreated lazily at run time */ }
    return created;
  }

  /** Refresh only immediately before the synchronous Registry mutation. */
  async refreshKnowledgeEntitlements(): Promise<void> {
    if (this.#refreshKnowledgeEntitlements === null) return;
    this.#knowledgeEntitlementValues = (await this.#refreshKnowledgeEntitlements())
      .map(entry => ({ knowledgeId: entry.knowledgeId, kbIds: [...entry.kbIds] }));
  }

  /** Newly bound non-self KB refs must name a source this account can currently resolve.
   * Refs already on the Agent are never re-checked or removed here. */
  #assertKnowledgeSources(refs: readonly string[], existing: readonly string[]): void {
    const fresh = refs.filter((ref) => !existing.includes(ref));
    const entitlements = this.#knowledgeEntitlements?.() ?? [];
    const needed = new Set<string>();
    for (const ref of fresh) {
      const parsed = parseKbRef(ref);
      if (parsed !== null && parsed.sourceId !== "self") needed.add(parsed.sourceId);
    }
    if (needed.size === 0) return;
    let known = new Set<string>();
    if (this.#paths !== null) {
      try {
        const resolved = resolveKnowLoomScopeSources(this.#paths, this.#credentials);
        known = new Set([...resolved.sources.keys()].filter(sourceId => !sourceId.startsWith("p:")));
        for (const entry of entitlements) known.add(`p:${entry.knowledgeId}`);
        // K1: an `s:` ref is valid for a platform Agent while its share is active (platform or one installation's audience);
        // only the platform root store holds share documents, so tenants never match.
        for (const shareId of this.#credentials.listKnowledgeShares().keys()) known.add(`s:${shareId}`);
      } catch { /* unresolved sources are unknown */ }
    }
    for (const sourceId of needed) if (!known.has(sourceId)) throw new AdminKnowledgeSourceError(sourceId);
    for (const ref of fresh) {
      const parsed = parseKbRef(ref);
      if (parsed === null || !parsed.sourceId.startsWith("p:")) continue;
      const knowledgeId = parsed.sourceId.slice(2);
      if (!entitlements.some(entry => entry.knowledgeId === knowledgeId && entry.kbIds.includes(parsed.kbId))) {
        throw new AdminKnowledgeSourceError(ref);
      }
    }
  }

  /** Newly mounted MCP server ids must name a configured settings entry. Ids already on the Agent are not re-checked. */
  #assertMcpServers(ids: readonly string[], existing: readonly string[]): void {
    const fresh = ids.filter((id) => !existing.includes(id));
    if (fresh.length === 0 || this.#paths === null) return;
    const configured = new Set(readSettings(this.#paths).mcpServers.filter((server) => server.transport !== "streamable-http" || server.profile !== "knowloom").map((server) => server.serverId));
    for (const id of fresh) if (!configured.has(id)) throw new AdminMcpServerError(id);
  }

  updateAgent(
    agentId: string,
    expectedRevision: number,
    patch: Partial<AgentCreateInput>,
  ): AgentDefinition {
    return this.#updateAgentChecked(agentId, expectedRevision, patch);
  }

  previewProviderSynchronization(root: string, providerId: string) {
    return previewPlatformProviderModels(root,providerId,()=>this.discoverProviderModels(providerId));
  }

  previewProviderDeletion(root: string, providerId: string) {
    return previewPlatformProviderDeletion(root, providerId);
  }

  applyProviderSynchronization(root: string, providerId: string, body: unknown, deleting = false) {
    if(root!==this.#requirePaths().root || this.#accountHost)throw Error("platform_root_required");
    const apply = deleting ? deletePlatformProvider : syncPlatformProviderModels;
    return apply(root,providerId,body,(_root,changes)=>{
      this.#registry.atomic(()=>{
        for(const change of changes){
          const current=this.agent(change.agentId);
          assertManagedModelSelection(root,{kind:change.patch.kind??current.kind,modelId:change.patch.modelId??current.modelId,memoryModelId:change.patch.memoryModelId===undefined?current.memoryModelId:change.patch.memoryModelId,backupModelId:change.patch.backupModelId===undefined?current.backupModelId:change.patch.backupModelId});
          this.#updateAgentChecked(change.agentId,change.revision,change.patch);
        }
      });
    });
  }

  #updateAgentChecked(
    agentId: string,
    expectedRevision: number,
    patch: Partial<AgentCreateInput>,
    audit?: { action: "agent.update" | "agent.restore"; detail: Record<string, unknown> },
  ): AgentDefinition {
    assertAgentFeatures(patch, this.agent(agentId));
    const current = this.agent(agentId);
    if (patch.backupModelId !== undefined || patch.modelId !== undefined) this.#assertBackupModelSelection({ agentId, modelId: patch.modelId ?? current.modelId, backupModelId: patch.backupModelId === undefined ? current.backupModelId : patch.backupModelId });
    if (patch.skills !== undefined && patch.skills.length > 0) {
      this.agent(agentId);
      new AgentSkillStore(this.#requirePaths().root).scope(agentId, patch.skills);
    }
    if (patch.knowloomKbs !== undefined) {
      this.#assertKnowledgeSources(patch.knowloomKbs, this.agent(agentId).knowloomKbs);
    }
    if (patch.mcpServers !== undefined) {
      this.#assertMcpServers(patch.mcpServers, this.agent(agentId).mcpServers);
    }
    // Only a conversion to qca is checked; existing qca Agents keep whatever modelId they were stored with.
    if (patch.kind === "qca" && this.agent(agentId).kind !== "qca") {
      assertQcaSentinel("qca", patch.modelId ?? this.agent(agentId).modelId);
    }
    if (patch.workspaceDirectories !== undefined) {
      const paths = this.#paths;
      if (paths !== null) {
        // Ensure before write: a forbidden or uncreatable directory prevents the write.
        this.agent(agentId);
        const normalized = agentWorkspaceDirectoriesSchema.parse(patch.workspaceDirectories);
        ensureAgentWorkspaces(paths, { agentId, workspaceDirectories: normalized });
      }
    }
    return revisionChecked(
      () => this.#registry.updateAgent(agentId, expectedRevision, patch, audit),
      () => this.agent(agentId).revision,
    );
  }

  agentRevision(agentId: string, revision: number): AgentDefinition {
    this.agent(agentId);
    return this.#registry.getAgentRevision(agentId, revision) ?? notFound("Agent revision");
  }

  #assertBackupModelSelection(agent: { agentId: string; modelId: string; backupModelId?: string | null }): void {
    if (agent.backupModelId == null || this.#paths === null) return;
    try {
      resolveAgentBackupModel(this.#paths, { ...agent, ...(this.#accountHost ? { ownerAccountId: this.#ownerAccountId } : {}) });
    } catch {
      throw new z.ZodError([{ code: "custom", path: ["backupModelId"], message: "请选择已授权且与主模型不同的可用备用模型。" }]);
    }
  }

  /** Newest first. `source` comes only from audit rows written by assistant/restore; other writers leave no audit, so they stay "unknown". */
  listAgentRevisions(agentId: string, limit = 50): AgentRevisionSummary[] {
    this.agent(agentId);
    const rows = this.#registry.agentRevisionHistory(agentId, limit);
    return rows.slice(0, limit).map((row, index) => {
      const previous = rows[index + 1];
      const diff = previous === undefined ? null : classifyAgentChange(previous.definition, row.definition);
      const source: AgentRevisionSource = row.source === "assistant" || row.source === "restore" || row.source === "console" || row.source === "self" || row.source === "cli"
        ? row.source : "unknown";
      return {
        revision: row.revision,
        createdAt: row.createdAt,
        changedKeys: diff === null ? [] : [
          ...diff.items.map(item => item.key), ...diff.forbidden,
          ...(previous!.definition.enabled !== row.definition.enabled && !diff.forbidden.includes("enabled") ? ["enabled"] : []),
        ],
        source,
      };
    });
  }

  /** The change `patch` would make to the current definition, classified exactly as the guarded writers do. */
  classifyAgentPatch(agentId: string, patch: Partial<AgentCreateInput>): { items: AgentChangeItem[]; forbidden: string[] } {
    const current = this.agent(agentId);
    const next: AgentLike = {
      ...current,
      ...(Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<AgentLike>),
      limits: { ...current.limits, ...(patch.limits ?? {}) } as AgentLike["limits"],
      ...(patch.workspaceDirectories === undefined ? {} : { workspaceDirectories: agentWorkspaceDirectoriesSchema.parse(patch.workspaceDirectories) }),
    };
    return classifyAgentChange(current, next);
  }

  /** Read-only: the classified change `patch` would make at `expectedRevision`. A moved revision is a conflict, never a guess. */
  previewAgentPatch(agentId: string, expectedRevision: number, patch: Partial<AgentCreateInput>): { revision: number; items: AgentChangeItem[] } {
    const current = this.agent(agentId);
    if (current.revision !== expectedRevision) throw new AdminRevisionConflictError(current.revision);
    return { revision: current.revision, items: this.classifyAgentPatch(agentId, patch).items };
  }

  /**
   * Operator (CLI) editor: any field may change, but confirm-tier items must be
   * acknowledged by key. Audited with source "cli".
   */
  updateAgentConfirmed(input: {
    agentId: string;
    expectedRevision: number;
    patch: Partial<AgentCreateInput>;
    acknowledged: readonly string[];
    actor?: string;
  }): AgentAssistantApplyResult {
    const current = this.agent(input.agentId);
    if (current.revision !== input.expectedRevision) throw new AdminRevisionConflictError(current.revision);
    const { items } = this.classifyAgentPatch(input.agentId, input.patch);
    if (items.some(item => item.tier === "confirm" && !input.acknowledged.includes(item.key))) {
      throw new AdminConfirmationRequiredError(items);
    }
    const agent = this.#updateAgentChecked(input.agentId, input.expectedRevision, input.patch, {
      action: "agent.update",
      detail: { actor: input.actor ?? this.#ownerAccountId, source: "cli", changedKeys: items.map(item => item.key) },
    });
    return { agent, items };
  }

  applyAgentAssistantPatch(input: {
    agentId: string;
    expectedRevision: number;
    patch: Partial<AgentCreateInput>;
    acknowledged: readonly string[];
    source: "assistant" | "restore" | "self";
    restoredFrom?: number;
    actor?: string;
  }): AgentAssistantApplyResult {
    const disallowed = Object.keys(input.patch).filter(key => !(ASSISTANT_FIELDS as readonly string[]).includes(key));
    if (disallowed.length > 0) throw new AdminAssistantFieldError(disallowed);
    const current = this.agent(input.agentId);
    if (current.revision !== input.expectedRevision) throw new AdminRevisionConflictError(current.revision);
    // An id outside this scope's configuration is refused before a confirmation can be asked for it.
    if (input.patch.mcpServers !== undefined) this.#assertMcpServers(input.patch.mcpServers, current.mcpServers);
    const next: AgentLike = {
      ...current,
      ...(Object.fromEntries(Object.entries(input.patch).filter(([, value]) => value !== undefined)) as Partial<AgentLike>),
      limits: { ...current.limits, ...(input.patch.limits ?? {}) } as AgentLike["limits"],
      ...(input.patch.workspaceDirectories === undefined ? {} : { workspaceDirectories: agentWorkspaceDirectoriesSchema.parse(input.patch.workspaceDirectories) }),
    };
    const { items } = classifyAgentChange(current, next);
    const missing = items.filter(item => item.tier === "confirm" && !input.acknowledged.includes(item.key));
    if (missing.length > 0) throw new AdminConfirmationRequiredError(items);
    const restore = input.source === "restore";
    const changedKeys = items.map(item => item.key);
    const agent = this.#updateAgentChecked(input.agentId, input.expectedRevision, input.patch, {
      action: restore ? "agent.restore" : "agent.update",
      detail: {
        actor: input.actor ?? this.#ownerAccountId, source: input.source, changedKeys,
        ...(input.restoredFrom === undefined ? {} : { restoredFrom: input.restoredFrom }),
      },
    });
    return { agent, items };
  }

  /**
   * One assistant turn: read-only, never writes. The proposal is computed against `revision`, which must equal
   * `expectedRevision`; the model is the Agent's own and is never substituted.
   */
  async agentAssistantMessage(input: {
    agentId: string;
    expectedRevision: number;
    messages: readonly AssistantMessage[];
    message: string;
  }): Promise<AssistantOutcome & { revision: number }> {
    const agent = this.agent(input.agentId);
    if (agent.revision !== input.expectedRevision) throw new AdminRevisionConflictError(agent.revision);
    if (this.#agentAssistant === null) {
      throw new AdminAssistantUnavailableError("assistant_unavailable", 503, "配置助手在当前宿主上不可用。");
    }
    let catalog: Record<string, unknown>;
    try {
      const config = await this.modelConfig();
      catalog = typeof config.catalog === "object" && config.catalog !== null ? config.catalog as Record<string, unknown> : {};
    } catch {
      throw new AdminAssistantUnavailableError("assistant_unavailable", 503, "无法读取模型目录，配置助手暂不可用。");
    }
    const entry = catalog[agent.modelId];
    if (typeof entry !== "object" || entry === null) {
      throw new AdminAssistantUnavailableError("assistant_model_unavailable", 422, agent.kind === "local"
        ? `该 Agent 使用的模型 ${agent.modelId} 不在可用模型目录中（例如私有模型线路），配置助手不会改用其他模型。`
        : "远程 Agent 使用占位模型，配置助手暂不支持；请在现有编辑器里修改。");
    }
    const models = Object.entries(catalog).flatMap(([id, value]) => typeof value !== "object" || value === null ? [] : [{
      id, label: typeof (value as { label?: unknown }).label === "string" && (value as { label: string }).label !== "" ? (value as { label: string }).label : id,
    }]);
    let knowledgeBases: AssistantKnowledgeBase[] | null = null;
    try { knowledgeBases = this.#visibleKnowledge === null ? null : await this.#visibleKnowledge(); } catch { /* unreadable: write-time checks still apply */ }
    let skills: Array<{ name: string; digest: string; description: string }> = [];
    try { skills = this.listAgentSkills(agent.agentId).map(({ name, digest, description }) => ({ name, digest, description })); } catch { /* none readable */ }
    let mcpServers: AssistantMcpServer[] = [];
    try {
      if (this.#paths !== null) {
        mcpServers = listMcpServers(this.#paths, this.#credentials).filter(server => server.profile !== "knowloom")
          .map(({ serverId, label, readOnly, credentialConfigured }) => ({ serverId, label, readOnly, credentialConfigured }));
      }
    } catch { /* none readable: write-time checks still apply */ }
    const context = { agent, models, knowledgeBases, skills, mcpServers };
    let raw: string;
    try {
      raw = await this.#agentAssistant.complete({
        requestId: `voxloom:agent-assistant:${crypto.randomUUID()}`,
        modelId: agent.modelId,
        systemPrompt: ASSISTANT_SYSTEM_PROMPT,
        message: buildAssistantMessage(context, input.messages, input.message),
        agentId: agent.agentId,
        agentRevision: agent.revision,
      });
    } catch {
      throw new AdminAssistantUnavailableError("assistant_failed", 502, "配置助手调用模型失败，请稍后重试。");
    }
    return { ...interpretAssistantOutput(raw, context), revision: agent.revision };
  }

  /** Restores the allowed fields of an old revision as a new revision; forbidden fields that differ are skipped and listed. */
  restoreAgentRevision(input: {
    agentId: string;
    revision: number;
    expectedRevision: number;
    acknowledged: readonly string[];
    actor?: string;
  }): AgentAssistantApplyResult & { skipped: string[] } {
    const old = this.agentRevision(input.agentId, input.revision);
    const current = this.agent(input.agentId);
    if (current.revision !== input.expectedRevision) throw new AdminRevisionConflictError(current.revision);
    const { patch, skipped } = patchFromDefinition(old, current);
    if (Object.keys(patch).length === 0) return { agent: current, items: [], skipped };
    const result = this.applyAgentAssistantPatch({
      agentId: input.agentId, expectedRevision: input.expectedRevision, patch: patch as Partial<AgentCreateInput>,
      acknowledged: input.acknowledged, source: "restore", restoredFrom: input.revision,
      ...(input.actor === undefined ? {} : { actor: input.actor }),
    });
    return { ...result, skipped };
  }

  /** Host Skill management for this tenant's own Agents (worker route for personal runs). */
  hostSkillManager(): AgentSkillManagerService {
    return this.#hostSkillManager ??= new AgentSkillManagerService({
      paths: this.#requirePaths(), registry: this.#registry, sourceResolver: createAgentSkillSourceResolver(this.#requirePaths(), { allowCollection: true, allowedHosts: () => effectiveSkillSourceHosts(this.#requirePaths()) }),
    });
  }
  #hostSkillManager: AgentSkillManagerService | null = null;

  #skillCatalog(): AgentSkillCatalogAdmin {
    return new AgentSkillCatalogAdmin({ paths: this.#requirePaths(), registry: this.#registry, accountWorker: this.#skillCatalogAccountWorker,
      ...(this.#sharedSkillRoots === null ? {} : { sharedSkillRoots: this.#sharedSkillRoots }),
      commitAgentUpdate: async (current, patch, commit) => {
        if (patch.knowloomKbs !== undefined) {
          await this.refreshKnowledgeEntitlements();
          try { this.#assertKnowledgeSources(patch.knowloomKbs, current.knowloomKbs); }
          catch { throw new AgentSkillCatalogAdminError("knowledge_source_unknown"); }
        }
        // No await occurs between the refreshed assertion and the Registry CAS.
        return commit();
      } });
  }

  agentSkillSourceRoots(agentId: string): Promise<SkillCatalogRoot[]> {
    return this.#skillCatalog().roots(agentId);
  }

  browseAgentSkillSources(agentId: string, rootId: string, path: string, signal?: AbortSignal): Promise<SkillCatalogBrowseResult> {
    return this.#skillCatalog().browse(agentId, rootId, path, signal);
  }

  scanAgentSkillSources(agentId: string, rootId: string, path: string, options: { query?: string; signal?: AbortSignal } = {}): Promise<SkillCatalogScanResult> {
    return this.#skillCatalog().scan(agentId, rootId, path, options);
  }

  applyAgentSkills(agentId: string, input: AgentSkillApplyInput, signal?: AbortSignal): Promise<AgentSkillApplyResult> {
    return this.#skillCatalog().apply(agentId, input, signal);
  }

  listAgentSkills(agentId: string) {
    this.agent(agentId);
    return new AgentSkillStore(this.#requirePaths().root).list(agentId);
  }

  installAgentSkill(agentId: string, source: string, options: { name?: string | undefined; force?: boolean | undefined } = {}) {
    const agent = this.agent(agentId);
    if (agent.kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    const paths = this.#requirePaths();
    let authorizedSource: string;
    try { authorizedSource = assertAccountResourcePath(paths, source); }
    catch { throw new SkillLibraryError("skill_source_denied", "该路径不存在，或不在本账号可用的目录内；请选择工作目录下的技能目录，或改用链接 / 上传导入。"); }
    return new AgentSkillStore(paths.root).install(agentId, authorizedSource, options);
  }

  /** The skills this account's library holds, as a host-written view: name, description, effective access level and digest. Never a path. */
  listLibrarySkills(): Array<{ name: string; description: string; level: "read" | "write" | "high"; digest: string }> {
    return SkillLibrary.open(this.#requirePaths().root).list().map(entry => ({ name: entry.name, description: entry.description, level: entry.level, digest: entry.digest }));
  }

  /** What a link would add to this account's library (names, levels, digests), without installing. See skills/library-chat.ts. */
  previewLibraryLink(args: LibraryLinkArgs, signal: AbortSignal): Promise<LibraryCandidate[]> { return previewLibraryLink(this.#requirePaths(), args, signal); }
  /** Installs into the library exactly the approved skills of a link (name -> digest), or nothing. */
  installLibraryLink(args: LibraryLinkArgs, expect: Readonly<Record<string, string>>, options: { force: boolean; actor: string; signal: AbortSignal }) {
    return installLibraryLink(this.#requirePaths(), args, expect, options);
  }
  /** One skill installed on an owned Agent, as it would enter the library. */
  previewLibraryFromAgent(agentId: string, name: string): Promise<LibraryCandidate> {
    if (this.agent(agentId).kind !== "local") throw new Error("Remote Agents do not have local skills");
    return previewAgentSkill(this.#requirePaths(), agentId, name);
  }
  installLibraryFromAgent(agentId: string, name: string, digest: string, options: { force: boolean; actor: string }) {
    if (this.agent(agentId).kind !== "local") throw new Error("Remote Agents do not have local skills");
    return installLibraryFromAgent(this.#requirePaths(), agentId, name, digest, options);
  }
  removeLibrarySkill(name: string, actor: string): void { removeLibrarySkill(this.#requirePaths(), name, actor); }
  inspectLibrarySkill(name: string) { return inspectLibrarySkill(this.#requirePaths(), name); }
  previewLibraryLocalPath(localPath: string) { return previewLibraryLocalPath(this.#requirePaths(), localPath); }
  installLibraryLocalPath(localPath: string, expect: Readonly<Record<string, string>>, options: { force: boolean; actor: string }) {
    return installLibraryLocalPath(this.#requirePaths(), localPath, expect, options);
  }
  previewLibrarySkillUpdate(name: string, input: LibraryUpdateSource, options: { allowLocalPath: boolean; signal: AbortSignal }) {
    return previewLibrarySkillUpdate(this.#requirePaths(), name, input, options);
  }
  applyLibrarySkillUpdate(name: string, digest: string, resolved: LibraryUpdateSource, options: { allowLocalPath: boolean; actor: string; signal: AbortSignal }) {
    return applyLibrarySkillUpdate(this.#requirePaths(), name, digest, resolved, options);
  }

  /** Install a skill already held in this account's library onto one owned Agent. */
  installAgentSkillFromLibrary(agentId: string, name: string, options: { force?: boolean | undefined } = {}) {
    const agent = this.agent(agentId);
    if (agent.kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    const paths = this.#requirePaths();
    const library = SkillLibrary.open(paths.root);
    const entry = library.list().find(item => item.name === name);
    if (entry === undefined) throw new SkillLibraryError("skill_not_found", "该技能不在当前账号的技能库中。");
    return new AgentSkillStore(paths.root).install(agentId, join(library.root, "skills", entry.name), { force: options.force === true });
  }

  previewAgentSkillInstallLink(agentId: string, args: LibraryLinkArgs, signal: AbortSignal): Promise<LibraryCandidate[]> {
    if (this.agent(agentId).kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    return previewAgentSkillInstallLink(this.#requirePaths(), agentId, args, signal);
  }
  installAgentSkillFromLink(agentId: string, args: LibraryLinkArgs, expect: Readonly<Record<string, string>>, options: { force: boolean; signal: AbortSignal }) {
    if (this.agent(agentId).kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    return installAgentSkillFromLink(this.#requirePaths(), agentId, args, expect, options);
  }
  previewAgentSkillInstallLocalPath(agentId: string, localPath: string) {
    if (this.agent(agentId).kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    return previewAgentSkillInstallLocalPath(this.#requirePaths(), agentId, localPath);
  }
  installAgentSkillFromLocalPath(agentId: string, localPath: string, expect: Readonly<Record<string, string>>, options: { force: boolean }) {
    if (this.agent(agentId).kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    return installAgentSkillFromLocalPath(this.#requirePaths(), agentId, localPath, expect, options);
  }
  previewAgentSkillInstallFromAgent(targetAgentId: string, sourceAgentId: string, skillName: string): Promise<LibraryCandidate> {
    if (this.agent(targetAgentId).kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    if (this.agent(sourceAgentId).kind !== "local") throw new Error("Remote Agents do not have local skills");
    return previewAgentSkillInstallFromAgent(this.#requirePaths(), targetAgentId, sourceAgentId, skillName);
  }
  installAgentSkillFromOtherAgent(targetAgentId: string, sourceAgentId: string, skillName: string, expectDigest: string, options: { force: boolean }) {
    if (this.agent(targetAgentId).kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    if (this.agent(sourceAgentId).kind !== "local") throw new Error("Remote Agents do not have local skills");
    return installAgentSkillFromOtherAgent(this.#requirePaths(), targetAgentId, sourceAgentId, skillName, expectDigest, options);
  }
  previewAgentSkillInstallFromLibrary(targetAgentId: string, skillName: string): Promise<LibraryCandidate> {
    if (this.agent(targetAgentId).kind !== "local") throw new Error("Remote Agents do not support local skill installation");
    return previewAgentSkillInstallFromLibrary(this.#requirePaths(), targetAgentId, skillName);
  }

  removeAgentSkill(agentId: string, name: string): void {
    const agent = this.agent(agentId);
    new AgentSkillStore(this.#requirePaths().root).remove(agentId, name, agent.skills ?? []);
  }

  resolveAgentSkills(agentId: string, names: readonly string[]) {
    this.agent(agentId);
    return new AgentSkillStore(this.#requirePaths().root).select(agentId, names);
  }

  selectAgentSkills(agentId: string, expectedRevision: number, names: readonly string[]): AgentDefinition {
    return this.updateAgent(agentId, expectedRevision, { skills: this.resolveAgentSkills(agentId, names) });
  }

  deleteAgent(agentId: string, expectedRevision: number): void {
    this.agent(agentId);
    try {
      revisionChecked(() => this.#registry.deleteAgent(agentId, expectedRevision), () => this.agent(agentId).revision);
    } catch (error) {
      if (error instanceof Error && (error.message === "agent_delete_enabled" || error.message === "agent_delete_referenced")) throw new AdminAgentDeleteError(error.message);
      throw error;
    }
    try { this.#credentials.deleteA2aToken(this.#a2aTokenRef(agentId)); } catch { /* best effort */ }
  }

  setAgentEnabled(
    agentId: string,
    enabled: boolean,
    expectedRevision: number,
  ): AgentDefinition {
    return revisionChecked(
      () => this.#registry.setAgentEnabled(agentId, enabled, expectedRevision),
      () => this.agent(agentId).revision,
    );
  }

  #presentChannel(channel: ChannelConnection): AdminChannelConnection {
    if (channel.provider === "chat") return notFound("Channel connection");
    const now = this.#now();
    return {
      connectionId: channel.connectionId,
      provider: channel.provider,
      displayName: channel.displayName,
      clientId: channel.clientId,
      robotCode: channel.robotCode,
      secretGeneration: channel.secretGeneration,
      enabled: channel.enabled,
      revision: channel.revision,
      healthState: channel.healthState,
      healthCheckedAt: channel.healthCheckedAt,
      healthStale:
        channel.healthState === "ready" &&
        now - channel.healthCheckedAt > HEALTH_STALE_AFTER_MS,
      defaultAgentId: channel.defaultAgentId,
      streamingCardTemplateId: channel.streamingCardTemplateId,
      codingCardTemplateId: channel.codingCardTemplateId,
      streamingCardContentKey: channel.streamingCardContentKey,
      reactionEmoji: channel.reactionEmoji,
    };
  }

  listChannels(): AdminChannelConnection[] {
    return this.#registry
      .listConnections()
      .filter((channel) => channel.provider !== "chat")
      .map((channel) => this.#presentChannel(channel));
  }

  channel(connectionId: string): AdminChannelConnection {
    return this.#presentChannel(
      this.#registry.getConnection(connectionId) ??
        notFound("Channel connection"),
    );
  }

  deleteChannel(
    connectionId: string,
    expectedRevision: number,
  ): { connectionId: string; deleted: true } {
    const current = this.#registry.getConnection(connectionId) ??
      notFound("Channel connection");
    if (current.provider === "chat") notFound("Channel connection");
    this.#registry.deleteConnection(connectionId, expectedRevision);
    return { connectionId, deleted: true };
  }

  #assertChannelIdentityAvailable(
    input: Pick<ChannelConnection, "provider" | "clientId" | "robotCode">,
    exceptConnectionId?: string,
  ): void {
    const identity = channelConnectionIdentity(input);
    if (this.#registry.listConnections().some((item) =>
      item.connectionId !== exceptConnectionId && channelConnectionIdentity(item) === identity
    )) {
      throw new Error(input.provider === "pzone"
        ? "PZone bot handle already exists for this gateway"
        : input.provider === "feishu"
        ? "Feishu App ID already exists"
        : input.provider === "workbench"
        ? "Workbench client ID already exists"
        : "DingTalk ClientID already exists");
    }
  }

  createChannel(input: {
    provider?: Provider;
    displayName: string;
    clientId: string;
    robotCode?: string;
    clientSecret: string;
  }): AdminChannelConnection {
    const provider: Provider = input.provider ?? "dingtalk";
    if (provider === "chat") throw new Error("Chat connections are system-managed");
    if (provider === "workbench") {
      if (this.#registry.listConnections().some((item) => item.provider === "workbench")) {
        throw new Error("A local workbench Channel already exists");
      }
      const connectionId = crypto.randomUUID();
      const clientId = input.clientId.trim() || WORKBENCH_CLIENT_ID;
      this.#assertChannelIdentityAvailable({ provider, clientId, robotCode: WORKBENCH_ROBOT_CODE });
      const displayName = input.displayName.trim() || "本地工作台";
      const secret = input.clientSecret.trim() || mintWorkbenchToken();
      const secretRef = `workbench/${connectionId}`;
      const secretGeneration = this.#credentials.putDingTalkSecret(
        secretRef,
        secret,
      );
      return this.#presentChannel(this.#registry.createConnection({
        connectionId,
        provider,
        displayName,
        clientId,
        robotCode: input.robotCode?.trim() || WORKBENCH_ROBOT_CODE,
        secretRef,
        secretGeneration,
      }));
    }
    const clientId = provider === "pzone"
      ? normalizePzoneBaseUrl(input.clientId)
      : input.clientId.trim();
    const secret = input.clientSecret.trim();
    if (secret === "") {
      throw new Error(
        provider === "feishu"
          ? "Feishu App Secret is required"
          : provider === "pzone"
          ? "PZone bot token is required"
          : "DingTalk ClientSecret is required",
      );
    }
    // Feishu apps have no robot code; the App ID doubles as the stored value
    // so the NOT NULL column keeps one meaningful identifier per provider.
    const robotCode = input.robotCode?.trim() ||
      (provider === "feishu" ? input.clientId.trim() : "");
    if (robotCode === "") {
      throw new Error(
        provider === "pzone"
          ? "PZone bot handle is required"
          : "DingTalk RobotCode is required",
      );
    }
    this.#assertChannelIdentityAvailable({ provider, clientId, robotCode });
    const connectionId = crypto.randomUUID();
    const secretRef = `${provider}/${connectionId}`;
    const secretGeneration = this.#credentials.putDingTalkSecret(
      secretRef,
      secret,
    );
    return this.#presentChannel(this.#registry.createConnection({
      connectionId,
      provider,
      displayName: input.displayName,
      clientId,
      robotCode,
      secretRef,
      secretGeneration,
    }));
  }

  configureChannel(input: {
    connectionId: string;
    expectedRevision: number;
    displayName?: string | undefined;
    clientId?: string | undefined;
    robotCode?: string | undefined;
    clientSecret?: string | undefined;
    streamingCardTemplateId: string | null;
    codingCardTemplateId?: string | null | undefined;
    streamingCardContentKey: string;
    reactionEmoji: string | null;
  }): AdminChannelConnection {
    const currentConnection = this.#registry.getConnection(input.connectionId) ??
      notFound("Channel connection");
    const current = this.#presentChannel(currentConnection);
    if (current.revision !== input.expectedRevision) {
      throw new AdminRevisionConflictError(current.revision);
    }
    const clientId = current.provider === "pzone"
      ? normalizePzoneBaseUrl(input.clientId ?? current.clientId)
      : (input.clientId ?? current.clientId).trim();
    const robotCode = (input.robotCode ?? current.robotCode).trim();
    if (current.provider === "pzone" && robotCode === "") {
      throw new Error("PZone bot handle is required");
    }
    this.#assertChannelIdentityAvailable({ ...current, clientId, robotCode }, input.connectionId);
    const clientSecret = input.clientSecret?.trim() ?? "";
    const secretGeneration = clientSecret === ""
      ? current.secretGeneration
      : this.#credentials.putDingTalkSecret(
          currentConnection.secretRef,
          clientSecret,
        );
    return revisionChecked(
      () => this.#presentChannel(this.#registry.configureConnection(
        input.connectionId,
        {
          // Delivery configuration stays independent from Agent binding:
          // the stored default Agent is preserved verbatim here.
          defaultAgentId: current.defaultAgentId,
          displayName: input.displayName ?? current.displayName,
          clientId,
          robotCode,
          secretGeneration,
          streamingCardTemplateId: input.streamingCardTemplateId,
          codingCardTemplateId: input.codingCardTemplateId === undefined
            ? current.codingCardTemplateId
            : input.codingCardTemplateId,
          streamingCardContentKey: input.streamingCardContentKey,
          reactionEmoji: input.reactionEmoji,
        },
        input.expectedRevision,
      )),
      () => this.channel(input.connectionId).revision,
    );
  }

  setChannelDefaultAgent(input: {
    connectionId: string;
    expectedRevision: number;
    defaultAgentId: string | null;
  }): AdminChannelConnection {
    const current = this.channel(input.connectionId);
    return revisionChecked(
      () => this.#presentChannel(this.#registry.configureConnection(
        input.connectionId,
        {
          defaultAgentId: input.defaultAgentId,
          streamingCardTemplateId: current.streamingCardTemplateId,
          codingCardTemplateId: current.codingCardTemplateId,
          streamingCardContentKey: current.streamingCardContentKey,
          reactionEmoji: current.reactionEmoji,
        },
        input.expectedRevision,
      )),
      () => this.channel(input.connectionId).revision,
    );
  }

  async smokeTestChannel(input: {
    connectionId: string;
    conversationId: string | null;
    userId: string | null;
    expectedRevision?: number;
    expectedSecretGeneration?: number;
  }): Promise<DingTalkSmokeResult | FeishuSmokeResult> {
    const { expectedRevision, expectedSecretGeneration } = input;
    if (expectedRevision !== undefined || expectedSecretGeneration !== undefined) {
      if (expectedRevision === undefined || expectedSecretGeneration === undefined ||
          !Number.isInteger(expectedRevision) || expectedRevision < 1 ||
          !Number.isInteger(expectedSecretGeneration) || expectedSecretGeneration < 1) {
        throw new Error("smoke test requires expectedRevision and expectedSecretGeneration as positive integers");
      }
    }
    const connection = Object.freeze(this.#registry.getConnection(input.connectionId) ??
      notFound("Channel connection"));
    if (connection.provider === "chat") return notFound("Channel connection");
    if (expectedRevision !== undefined &&
        (connection.revision !== expectedRevision || connection.secretGeneration !== expectedSecretGeneration)) {
      throw new AdminRevisionConflictError(connection.revision);
    }
    if (connection.provider === "workbench") {
      throw new Error(
        "Local workbench does not use a provider smoke test; open the URL printed by voxloom serve",
      );
    }
    if (connection.provider === "pzone") {
      throw new Error(
        "PZone has no provider smoke test; mention the bot handle in a thread to verify delivery",
      );
    }
    const conversationId = input.conversationId?.trim() || null;
    const userId = input.userId?.trim() || null;
    if ((conversationId === null) === (userId === null)) {
      throw new Error("smoke test needs exactly one of conversationId or userId");
    }
    let target: DingTalkSmokeInput["target"];
    if (conversationId !== null) {
      const discovered = this.#registry.listDiscovered().find((item) =>
        item.connectionId === input.connectionId &&
        item.conversationId === conversationId
      );
      if (discovered === undefined) {
        throw new Error("smoke test conversation was not discovered on this connection");
      }
      target = { kind: "group", conversationId };
    } else {
      target = { kind: "direct", userId: userId! };
    }
    // Keep the validated connection and credential snapshot across async token
    // acquisition and delivery; neither is reloaded after network work starts.
    const credential = Object.freeze(this.#credentials.getDingTalkSecret(connection.secretRef));
    if (credential.generation !== connection.secretGeneration) {
      throw new Error(
        connection.provider === "feishu"
          ? "Feishu credential generation mismatch"
          : "DingTalk credential generation mismatch",
      );
    }
    if (connection.provider === "feishu") {
      try {
        return await this.#feishuSmoke({
          connection: {
            clientId: connection.clientId,
            streamingCardTemplateId: connection.streamingCardTemplateId,
            streamingCardContentKey: connection.streamingCardContentKey,
          },
          clientSecret: credential.value,
          target,
        });
      } catch (error) {
        // Retain the captured secret: rotation may have removed it from the
        // current deny-list. Never expose an injected transport's stack/cause.
        throw new Error(redactSensitiveText(
          error instanceof Error ? error.message : String(error),
          [credential.value, credential.value.trim(), ...this.#credentials.redactionSecrets()],
        ));
      }
    }
    return await this.#dingTalkSmoke({
      connection: {
        clientId: connection.clientId,
        robotCode: connection.robotCode,
        streamingCardTemplateId: connection.streamingCardTemplateId,
        streamingCardContentKey: connection.streamingCardContentKey,
      },
      clientSecret: credential.value,
      target,
    });
  }

  setChannelEnabled(
    connectionId: string,
    enabled: boolean,
    expectedRevision: number,
  ): AdminChannelConnection {
    this.channel(connectionId);
    return revisionChecked(
      () => this.#presentChannel(this.#registry.setConnectionEnabled(
        connectionId,
        enabled,
        expectedRevision,
      )),
      () => this.channel(connectionId).revision,
    );
  }

  listDiscoveredConversations() {
    return this.#registry.listDiscovered().filter((item) => item.provider !== "chat");
  }

  listInstallations(): ConversationInstallation[] {
    return this.#registry.listInstallations().filter((item) => item.provider !== "chat");
  }

  listAnnouncementTargets(agentId: string): AnnouncementTargetOption[] {
    const agent = this.agent(agentId);
    if (!agent.enabled) throw new Error("Announcement Agent is disabled");
    return this.listInstallations()
      .filter((installation) => installation.enabled && installation.agentId === agentId)
      .flatMap((installation): AnnouncementTargetOption[] => {
        const discovered = this.#registry.getDiscovered(
          installation.connectionId,
          installation.conversationId,
        );
        const inbox = this.#registry.latestConversationInbox(
          installation.connectionId,
          installation.conversationId,
        );
        const conversationKind = discovered?.conversationKind ?? inbox?.event.conversationKind;
        if (
          inbox === null ||
          (conversationKind !== "group" && conversationKind !== "direct")
        ) {
          return [];
        }
        return [{
          kind: "conversation" as const,
          targetId: installation.installationId,
          installationId: installation.installationId,
          provider: installation.provider,
          connectionId: installation.connectionId,
          conversationId: installation.conversationId,
          conversationKind,
          senderId: inbox.event.senderId,
          displayName:
            discovered?.displayName.trim() ||
            (conversationKind === "group" ? "群聊" : "单聊"),
        }];
      })
      .sort((left, right) =>
        left.displayName.localeCompare(right.displayName, "zh-CN") ||
        left.targetId.localeCompare(right.targetId)
      )
      .concat(this.#registry.notifyRobots().activeRobotsForAgent(agentId).map(({ binding, robot }) => ({
        kind: "robot" as const,
        targetId: `robot:${robot.robotId}`,
        bindingId: binding.bindingId,
        robotId: robot.robotId,
        displayName: robot.displayName,
        health: robot.health,
      })));
  }

  robots(): RobotAdmin {
    return new RobotAdmin(this.#registry, this.#credentials, this.#now);
  }

  scheduledRoutines(): RoutineService {
    return new RoutineService({ registry: this.#registry, now: this.#now, knownSecrets: () => this.#credentials.redactionSecrets() });
  }

  async createAnnouncementDraft(input: {
    commandId: string;
    agentId: string;
    /** Legacy form: conversation installations only. */
    installationIds?: string[];
    /** `installation:<id>` or `robot:<id>` destinations. */
    targets?: string[];
    prompt: string;
  }): Promise<AgentAnnouncement> {
    const commandId = input.commandId.trim();
    const prompt = input.prompt.trim();
    if (commandId === "" || commandId.length > 500) {
      throw new Error("Announcement command id is invalid");
    }
    if (prompt === "" || prompt.length > 64_000) {
      throw new Error("Announcement prompt is invalid");
    }
    const store = this.#registry.announcements();
    const replay = store.forCommand(commandId, "draft_created");
    if (replay !== null) return replay;
    const agent = this.agent(input.agentId);
    if (!agent.enabled) throw new Error("Announcement Agent is disabled");
    const requested = [
      ...(input.installationIds ?? []).map((id) => `installation:${id}`),
      ...(input.targets ?? []),
    ];
    if (
      requested.length === 0 ||
      requested.length > 100 ||
      new Set(requested).size !== requested.length
    ) throw new Error("Announcement targets are invalid");
    const options = this.listAnnouncementTargets(agent.agentId);
    const selected = requested.map((destination) => {
      const separator = destination.indexOf(":");
      const kind = destination.slice(0, separator);
      const id = destination.slice(separator + 1);
      if (kind === "installation") {
        const installation = this.installation(id);
        if (installation.agentId !== agent.agentId) {
          throw new Error("Announcement target is not bound to the selected Agent");
        }
        const target = options.find((item) => item.kind === "conversation" && item.installationId === id);
        if (target === undefined) throw new Error("Announcement target is inactive");
        return target;
      }
      if (kind === "robot") {
        const target = options.find((item) => item.kind === "robot" && item.robotId === id);
        if (target === undefined) throw new Error("Announcement robot is not bound to the selected Agent");
        return target;
      }
      throw new Error("Announcement target must be installation:<id> or robot:<id>");
    });
    if (this.#announcementDraft === null) {
      throw new Error("Announcement drafting is unavailable in this host");
    }
    const announcementId = crypto.randomUUID();
    const body = (await this.#announcementDraft.generate({
      correlationId: announcementId,
      agent: {
        agentId: agent.agentId,
        revision: agent.revision,
        displayName: agent.displayName,
        instructions: agent.instructions,
        modelId: agent.modelId,
        thinkingEffort: agent.thinkingEffort,
      },
      prompt,
      targets: selected.map((target) => ({
        displayName: target.kind === "robot" ? `${target.displayName}（群机器人，单向推送）` : target.displayName,
        conversationKind: target.kind === "robot" ? "group" as const : target.conversationKind,
      })),
    })).trim();
    if (body === "" || body.length > 64_000) {
      throw new Error("Runtime returned an empty announcement draft");
    }
    return store.createDraft({
      commandId,
      announcementId,
      agentId: agent.agentId,
      agentRevision: agent.revision,
      agentDisplayName: agent.displayName,
      prompt,
      body,
      targets: selected.map((target) => target.kind === "robot"
        ? {
          kind: "robot" as const,
          targetId: crypto.randomUUID(),
          bindingId: target.bindingId,
          robotId: target.robotId,
          displayName: target.displayName,
        }
        : { ...target, targetId: crypto.randomUUID() }),
      ...(selected.some((target) => target.kind === "robot")
        ? { title: `${agent.displayName}：${prompt.split("\n")[0]!.slice(0, 60)}` }
        : {}),
      now: Date.now(),
    });
  }

  listAnnouncements(): AgentAnnouncement[] {
    return this.#registry.announcements().list();
  }

  announcement(announcementId: string): AgentAnnouncement {
    return this.#registry.announcements().get(announcementId) ??
      notFound("Announcement");
  }

  editAnnouncement(input: {
    commandId: string;
    announcementId: string;
    expectedRevision: number;
    body: string;
  }): AgentAnnouncement {
    return this.#registry.announcements().editDraft({ ...input, now: Date.now() });
  }

  confirmAnnouncement(input: {
    commandId: string;
    announcementId: string;
    expectedRevision: number;
  }): AgentAnnouncement {
    const current = this.announcement(input.announcementId);
    for (const target of current.targets) {
      if (target.kind === "robot") {
        const binding = this.#registry.notifyRobots().getBinding(target.bindingId);
        const robot = this.#registry.notifyRobots().getRobot(target.robotId);
        if (binding === null || !binding.enabled || binding.agentId !== current.agentId || robot === null || !robot.enabled) {
          throw new Error("Announcement robot is no longer bound to this Agent");
        }
        continue;
      }
      const installation = this.#registry.getInstallation(target.installationId);
      if (
        installation === null || !installation.enabled ||
        installation.agentId !== current.agentId
      ) throw new Error("Announcement target is no longer active");
    }
    return this.#registry.announcements().confirm({ ...input, now: Date.now() });
  }

  retryAnnouncementTarget(input: {
    commandId: string;
    announcementId: string;
    targetId: string;
  }): AgentAnnouncement {
    return this.#registry.announcements().retryTarget({ ...input, now: Date.now() });
  }

  installation(installationId: string): ConversationInstallation {
    const installation = this.#registry.getInstallation(installationId);
    // Room membership belongs to the platform. Agent ownership never grants
    // account administration access to a visitor's conversation workspace.
    if (installation === null || installation.provider === "chat") {
      return notFound("Conversation installation");
    }
    return installation;
  }

  bindInstallation(input: {
    connectionId: string;
    conversationId: string;
    agentId: string;
    agentRevisionPolicy: ConversationInstallation["agentRevisionPolicy"];
    pinnedAgentRevision: number | null;
    dreamTimeOverride?: string | null;
    expectedRevision: number | null;
  }): ConversationInstallation {
    this.channel(input.connectionId);
    const existing = this.#registry.listInstallations().find(item =>
      item.connectionId === input.connectionId && item.conversationId === input.conversationId);
    return revisionChecked(
      () => this.#registry.bindGroup(
        input.connectionId,
        input.conversationId,
        input.agentId,
        input.expectedRevision,
        {
          agentRevisionPolicy: input.agentRevisionPolicy,
          pinnedAgentRevision: input.pinnedAgentRevision,
          dreamTimeOverride: input.dreamTimeOverride ?? null,
        },
      ),
      () =>
        this.#registry.listInstallations().find((installation) =>
          installation.connectionId === input.connectionId &&
          installation.conversationId === input.conversationId
        )?.revision ?? input.expectedRevision ?? 1,
    );
  }

  setInstallationState(
    installationId: string,
    action: "pause" | "resume" | "unbind",
    expectedRevision: number,
  ): ConversationInstallation {
    const installation = this.installation(installationId);
    return revisionChecked(
      () => {
        if (action === "pause") {
          return this.#registry.pauseInstallation(
            installationId,
            expectedRevision,
          );
        }
        if (action === "resume") {
          return this.#registry.resumeInstallation(
            installationId,
            expectedRevision,
          );
        }
        return this.#registry.unbindInstallation(
          installationId,
          expectedRevision,
        );
      },
      () => this.installation(installationId).revision,
    );
  }

  setInstallationReplyMode(
    installationId: string,
    replyMode: "mention_only" | "adaptive",
    expectedRevision: number,
  ): ConversationInstallation {
    this.installation(installationId);
    return revisionChecked(
      () =>
        this.#registry.setInstallationReplyMode(
          installationId,
          replyMode,
          expectedRevision,
        ),
      () => this.installation(installationId).revision,
    );
  }

  setInstallationTextGuards(
    installationId: string,
    textGuards: InstallationTextGuards,
    expectedRevision: number,
  ): ConversationInstallation {
    this.installation(installationId);
    return revisionChecked(
      () =>
        this.#registry.setInstallationTextGuards(
          installationId,
          textGuards,
          expectedRevision,
        ),
      () => this.installation(installationId).revision,
    );
  }

  setInstallationTaskMode(
    installationId: string,
    taskMode: "conversation" | "private_task" | "answer_only",
    expectedRevision: number,
  ): ConversationInstallation {
    this.installation(installationId);
    return revisionChecked(
      () =>
        this.#registry.setInstallationTaskMode(
          installationId,
          taskMode,
          expectedRevision,
        ),
      () => this.installation(installationId).revision,
    );
  }

  /** Who a configuration change is attributed to when the caller names no one: the account in its own host, else the operator token. */
  #defaultActor(): AuditActor {
    return this.#accountHost ? { kind: "account", id: this.#ownerAccountId } : { kind: "operator" };
  }

  installationSkillChoices(installationId: string): ReturnType<typeof installationSkillChoices> {
    const installation = this.installation(installationId);
    const agent = this.#registry.resolveInstallationAgent(installation) ?? notFound("Agent");
    return installationSkillChoices(this.#paths?.root ?? null, this.#accountHost ? this.#ownerAccountId : PLATFORM_OWNER_ACCOUNT_ID, installation, agent, id => this.#groupSharing?.accountEnabled(id) === true);
  }

  setInstallationRunPolicy(installationId: string, policy: InstallationRunPolicy, expectedRevision: number): ConversationInstallation {
    this.installation(installationId);
    const normalized = normalizeRunPolicy(policy);
    return revisionChecked(() => this.#registry.setInstallationRunPolicy(installationId, normalized, expectedRevision, this.#defaultActor()), () => this.installation(installationId).revision);
  }

  setInstallationWebAccess(
    installationId: string,
    webAccess: InstallationWebAccess,
    expectedRevision: number,
    actor?: AuditActor,
  ): ConversationInstallation {
    this.installation(installationId);
    return revisionChecked(
      () =>
        this.#registry.setInstallationWebAccess(
          installationId,
          webAccess,
          expectedRevision,
          actor ?? this.#defaultActor(),
        ),
      () => this.installation(installationId).revision,
    );
  }

  /** Every persisted MCP tool-call decision (all tiers and outcomes) of one run of an installation, oldest first. */
  installationMcpAudit(installationId: string, correlationId: string): ReturnType<Registry["listMcpAudit"]> {
    this.installation(installationId);
    return this.#registry.listMcpAudit({ correlationId, installationId });
  }

  /** Latest group-shared write calls (confirmation requests, decisions and upstream results) of one installation. */
  installationSharedMcpAudit(installationId: string, limit = 20): SharedMcpWriteRecord[] {
    this.installation(installationId);
    return this.#registry.listSharedMcpWrites(installationId, limit);
  }

  #credentialComplete(configs: ReturnType<typeof readSettings>["mcpServers"], credentials: CredentialStore, serverId: string): boolean {
    const config = configs.find((item) => item.serverId === serverId);
    return config !== undefined && config.auth.kind !== "none" && mcpCredentialComplete(config, credentials.getMcpCredential(serverId));
  }

  /** Where the installation's shared MCP entries resolve: the host's own scope, or (platform host) the source account's tenant. */
  #sharedScope(installation: Pick<ConversationInstallation, "shareSourceAccountId">): {
    owner: string;
    configs: ReturnType<typeof readSettings>["mcpServers"];
    credentialConfigured: (serverId: string) => boolean;
  } {
    const source = installation.shareSourceAccountId;
    if (source === null || (this.#accountHost && source === this.#ownerAccountId)) {
      return {
        owner: this.#sharedMcpTools?.ownerAccountId ?? "",
        configs: readSettings(this.#requirePaths()).mcpServers,
        credentialConfigured: (serverId) => this.#credentialComplete(readSettings(this.#requirePaths()).mcpServers, this.#credentials, serverId),
      };
    }
    if (this.#accountHost) throw new SharedMcpError("group_share_source_must_be_host", "Sharing sources other than the account itself are not available here.");
    const tenant = prepareAccountTenant(this.#requirePaths(), source);
    const credentials = CredentialStore.open(tenant.paths.credentialsFile);
    return {
      owner: source,
      configs: readSettings(tenant.paths).mcpServers,
      credentialConfigured: (serverId) => this.#credentialComplete(readSettings(tenant.paths).mcpServers, credentials, serverId),
    };
  }

  /** The installation with each shared MCP entry's live status against its sharing source's settings and credentials. */
  installationSharedMcpView(installation: ConversationInstallation): InstallationSharedMcpView {
    if (installation.sharedMcp.length === 0) return { ...installation, sharedMcp: [] };
    let configs: ReturnType<typeof readSettings>["mcpServers"] = [];
    let credentialConfigured: (serverId: string) => boolean = () => false;
    try {
      ({ configs, credentialConfigured } = this.#sharedScope(installation));
    } catch {
      configs = [];
    }
    return {
      ...installation,
      sharedMcp: installation.sharedMcp.map((entry) => {
        const config = configs.find((item) => item.serverId === entry.serverId) ?? null;
        return { ...entry, status: sharedMcpEntryStatus(entry, { config, credentialConfigured: config !== null && credentialConfigured(config.serverId) }) };
      }),
    };
  }

  /** `installationSharedMcpView` plus the group-sharing status and the source account's display name. */
  async installationView(installation: ConversationInstallation): Promise<InstallationGroupSharingView> {
    const base = this.installationSharedMcpView(installation);
    const source = installation.shareSourceAccountId;
    const sourceName = source === null ? null : this.#sourceDisplayName(source);
    let sharingStatus: SharingStatus = "none";
    if (installation.groupShareMode === "none") {
      sharingStatus = this.#registry.latestGroupSharingChange(installation.installationId)?.by === "source_withdrawn" ? "withdrawn" : "none";
    } else if (source !== null && !this.#accountHost && this.#groupSharing?.accountEnabled(source) !== true) {
      sharingStatus = "inactive_source_disabled";
    } else if (installation.groupShareMode === "account") {
      let installed: string[] = [];
      try {
        installed = source === null ? [] : (await this.#groupSharing?.installedPlugins(source) ?? []).map((plugin) => plugin.id);
      } catch {
        installed = [];
      }
      sharingStatus = installation.sharedPluginIds.some((id) => installed.includes(id)) ? "active" : "inactive_no_plugins";
    } else {
      sharingStatus = "active";
    }
    return { ...base, sharingStatus, shareSourceDisplayName: sourceName };
  }

  /** Tells each newly pending item's source account (best effort) after a sharing write; returns the written installation. */
  #notifyPending(before: ConversationInstallation, after: ConversationInstallation): ConversationInstallation {
    const known = new Set(pendingShareItems(before.shareSource).map((item) => `${item.item}:${item.level}`));
    const fresh = pendingShareItems(after.shareSource).filter((item) => !known.has(`${item.item}:${item.level}`));
    const accountId = after.shareSource?.accountId ?? null;
    if (fresh.length > 0 && accountId !== null) {
      try { this.#shareNotice?.pending(after, accountId, fresh); } catch { /* the notice is best effort; the Console page still shows the pending items */ }
    }
    return after;
  }

  #sourceDisplayName(accountId: string): string {
    if (this.#accountHost) return "本人";
    return this.#groupSharing?.displayName(accountId) ?? accountId;
  }

  /** Candidate sharing sources: every enabled account on the platform host, only the account itself in a worker. */
  async groupSharingCandidates(installationId: string): Promise<GroupSharingCandidate[]> {
    this.installation(installationId);
    if (this.#accountHost) {
      const owner = this.#sharedMcpTools?.ownerAccountId;
      let mcpServers: { serverId: string; label: string }[] = [];
      try {
        mcpServers = owner === undefined ? [] : this.#sharedMcpTools!.list(owner).map(({ serverId, label }) => ({ serverId, label }));
      } catch {
        mcpServers = [];
      }
      return [{ accountId: this.#ownerAccountId, displayName: "本人", plugins: [], mcpServers, knowledgeBases: [] }];
    }
    const port = this.#groupSharing;
    if (port === undefined) return [];
    const candidates: GroupSharingCandidate[] = [];
    for (const { accountId, displayName } of port.listCandidates()) {
      if (!port.accountEnabled(accountId)) continue;
      let plugins: { id: string; label: string }[] = [];
      let mcpServers: { serverId: string; label: string }[] = [];
      try { plugins = await port.installedPlugins(accountId); } catch { plugins = []; }
      try { mcpServers = port.mcpServers(accountId); } catch { mcpServers = []; }
      let knowledgeBases: { kbId: string; name: string }[] = [];
      try {
        knowledgeBases = (await port.knowledgeBases?.(accountId) ?? []).map(({ kbId, name }) => ({ kbId, name }));
      } catch { /* unavailable sources disclose nothing */ }
      candidates.push({ accountId, displayName, plugins, mcpServers, knowledgeBases });
    }
    return candidates;
  }

  /**
   * Configures how a DingTalk group conversation shares capabilities: nothing, selected MCP tools, or an account's plugins.
   * Adding a source or a plugin is an expansion and needs `account_share` acknowledged; narrowing never does.
   */
  async setInstallationGroupSharing(
    installationId: string,
    input: { mode: unknown; sourceAccountId?: string | null | undefined; pluginIds?: readonly string[] | undefined; expectedRevision: number; acknowledged?: readonly string[] | undefined },
    by?: string,
    auditActor?: AuditActor,
  ): Promise<ConversationInstallation> {
    const installation = this.installation(installationId);
    const mode = input.mode;
    if (mode !== "none" && mode !== "mcp" && mode !== "mcp_shared_only" && mode !== "account") {
      throw new SharedMcpError("group_share_invalid", "mode must be none, mcp, mcp_shared_only or account.");
    }
    const actor = by ?? (this.#accountHost ? this.#ownerAccountId : "operator");
    const sharingOptions = { actor: auditActor ?? this.#defaultActor(), acknowledged: input.acknowledged ?? [] };
    if (mode === "none") {
      return revisionChecked(
        () => this.#registry.setInstallationGroupSharing(installationId, { mode, sourceAccountId: null, pluginIds: [] }, input.expectedRevision, actor, sharingOptions),
        () => this.installation(installationId).revision,
      );
    }
    const plan = await this.#planGroupSharing(installation, mode, input);
    return this.#notifyPending(installation, revisionChecked(
      () => this.#registry.setInstallationGroupSharing(installationId, { mode, sourceAccountId: plan.sourceAccountId, pluginIds: plan.pluginIds }, input.expectedRevision, actor, { ...sharingOptions, platformOwnerAccountId: PLATFORM_OWNER_ACCOUNT_ID }),
      () => this.installation(installationId).revision,
    ));
  }

  /** Validates a non-'none' group-sharing request (provider, conversation kind, source, plugins, acknowledgement); throws, never writes. */
  async #planGroupSharing(
    installation: ConversationInstallation,
    mode: "mcp" | "mcp_shared_only" | "account",
    input: { sourceAccountId?: string | null | undefined; pluginIds?: readonly string[] | undefined; acknowledged?: readonly string[] | undefined },
  ): Promise<{ sourceAccountId: string | null; pluginIds: string[] }> {
    if (installation.provider !== "dingtalk") {
      throw new SharedMcpError("group_share_provider_unsupported", "Group sharing is only available in DingTalk group conversations.");
    }
    const discovered = this.#registry.getDiscovered(installation.connectionId, installation.conversationId);
    const kind = discovered?.conversationKind
      ?? this.#registry.latestConversationInbox(installation.connectionId, installation.conversationId)?.event.conversationKind;
    if (kind === "direct") {
      throw new SharedMcpError("group_share_direct_conversation", "Group sharing cannot be enabled in a direct conversation.");
    }
    const requestedSource = input.sourceAccountId === undefined || input.sourceAccountId === "" ? null : input.sourceAccountId;
    let sourceName: string | null = null;
    if (this.#accountHost) {
      if (requestedSource !== null && requestedSource !== this.#ownerAccountId) {
        throw new SharedMcpError("group_share_source_must_be_host", "In an account's conversation the sharing source can only be the account itself.");
      }
      if (requestedSource !== null) sourceName = "本人";
    } else if (requestedSource !== null) {
      const port = this.#groupSharing;
      if (port === undefined) throw new SharedMcpError("group_share_unavailable", "Sharing source accounts cannot be resolved in this host.");
      if (!port.accountEnabled(requestedSource)) {
        throw new SharedMcpError("group_share_source_invalid", "The sharing source must be an enabled account.", { sourceAccountId: requestedSource });
      }
      sourceName = port.displayName(requestedSource) ?? requestedSource;
    }
    const pluginLabels = new Map<string, string>();
    let pluginIds: string[] = [];
    if (mode === "account") {
      if (requestedSource === null) throw new SharedMcpError("group_share_source_invalid", "Account capability sharing needs a source account.");
      pluginIds = [...new Set(input.pluginIds ?? [])];
      if (pluginIds.length === 0) throw new SharedMcpError("group_share_plugin_not_installed", "Select at least one installed plugin.", { pluginIds: [] });
      if (pluginIds.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(id))) {
        throw new SharedMcpError("group_share_plugin_not_installed", "Plugin ids are invalid.", { pluginIds });
      }
    }
    if (mode === "account" && this.#accountHost) {
      // A tenant worker cannot read the platform plugin store: the ids are stored as chosen and the root re-checks them
      // against the account's installed plugins at every run (uninstalled ids simply do not apply).
      for (const id of pluginIds) pluginLabels.set(id, id);
    } else if (mode === "account" && requestedSource !== null) {
      const installed = await this.#groupSharing!.installedPlugins(requestedSource);
      for (const plugin of installed) pluginLabels.set(plugin.id, plugin.label);
      const missing = pluginIds.filter((id) => !pluginLabels.has(id));
      if (missing.length > 0) {
        throw new SharedMcpError("group_share_plugin_not_installed", `Plugin ${missing.join(", ")} is not installed by the source account.`, { pluginIds: missing });
      }
    }
    const sameSource = installation.shareSourceAccountId === requestedSource;
    const sameMcpScope = (mode === "mcp" || mode === "mcp_shared_only")
      && (installation.groupShareMode === "mcp" || installation.groupShareMode === "mcp_shared_only");
    const newSource = requestedSource !== null && !(sameSource && (installation.groupShareMode === mode || sameMcpScope));
    const newPlugins = mode === "account" && (installation.groupShareMode !== "account" || !sameSource
      || pluginIds.some((id) => !installation.sharedPluginIds.includes(id)));
    // Sharing plugins always shows the preview (group members can act with them, writes included); pointing an account's
    // own conversation at its own MCP scope is not an expansion of anyone's authority.
    const expansion = newPlugins || (!this.#accountHost && newSource);
    if (expansion && !(input.acknowledged ?? []).includes("account_share")) {
      const name = sourceName ?? requestedSource ?? "";
      const preview = mode === "account"
        ? `本群成员 @机器人 时，如果成员本人没有连接插件「${pluginIds.map((id) => pluginLabels.get(id) ?? id).join("、")}」，其只读调用会通过账号「${name}」的连接执行，结果公开在本群；写操作仍然只用成员本人的身份，除非 ${name} 在「共享给群」里对某个插件确认了写级别（确认后成员仍会先被私下询问一次）。${name} 会在其 Console 看到这项共享和每一次使用，并可随时撤回。`
        : `将可选用账号「${name}」范围内的 MCP 服务与工具共享到本群（具体工具与读写另行选择并确认）。${name} 会在其 Console 看到这项共享，并可随时撤回。`;
      throw new AdminSharedMcpConfirmationError({ preview, changes: ["account_share"] });
    }
    return { sourceAccountId: requestedSource, pluginIds };
  }

  async setInstallationSharedMcp(
    installationId: string,
    input: { servers: unknown; expectedRevision: number; acknowledged?: readonly string[] },
    actor?: AuditActor,
  ): Promise<ConversationInstallation> {
    const installation = this.installation(installationId);
    const next = await this.#planSharedMcp(installation, installation.shareSourceAccountId, input.servers, input.acknowledged ?? [], requestedMcpOf(installation.shareSource));
    return this.#notifyPending(installation, revisionChecked(
      () => this.#registry.setInstallationSharedMcp(installationId, next, input.expectedRevision, { actor: actor ?? this.#defaultActor(), acknowledged: input.acknowledged ?? [], platformOwnerAccountId: PLATFORM_OWNER_ACCOUNT_ID }),
      () => this.installation(installationId).revision,
    ));
  }

  /**
   * The unified sharing write (R6-1): one source account (or the host's own scope), the plugins it shares and the MCP tools with the level
   * each is asked to run at. `shareSource: null` clears everything. Raising a tool to write/high is confirmed at once only when it needs
   * nobody else's consent (see `Registry.setInstallationShareSource`); otherwise it is pending and the source account is told.
   */
  async setInstallationShareSource(
    installationId: string,
    input: { shareSource: unknown; expectedRevision: number; acknowledged?: readonly string[] },
    actor?: AuditActor,
  ): Promise<ConversationInstallation> {
    const installation = this.installation(installationId);
    const acknowledged = input.acknowledged ?? [];
    const auditActor = actor ?? this.#defaultActor();
    const options = { actor: auditActor, acknowledged, platformOwnerAccountId: PLATFORM_OWNER_ACCOUNT_ID, legacyAudit: true };
    if (input.shareSource === null) {
      return this.#notifyPending(installation, revisionChecked(
        () => this.#registry.setInstallationShareSource(installationId, null, input.expectedRevision, options),
        () => this.installation(installationId).revision,
      ));
    }
    const body = input.shareSource as { accountId?: unknown; plugins?: unknown; mcp?: unknown; sharedOnly?: unknown; knowledge?: unknown } | undefined;
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new SharedMcpError("group_share_invalid", "shareSource must be an object or null.");
    if (body.sharedOnly !== undefined && typeof body.sharedOnly !== "boolean") throw new SharedMcpError("group_share_invalid", "sharedOnly must be a boolean.");
    const accountId = body.accountId === undefined || body.accountId === null || body.accountId === "" ? null : body.accountId;
    if (accountId !== null && typeof accountId !== "string") throw new SharedMcpError("group_share_invalid", "accountId must be a string or null.");
    const levelOf = (value: unknown, what: string): ShareLevel => {
      if (value === undefined) return "read";
      if (value === "read" || value === "write" || value === "high") return value;
      throw new SharedMcpError("group_share_invalid", `${what} must be read, write or high.`);
    };
    const pluginsRaw = body.plugins === undefined ? [] : body.plugins;
    if (!Array.isArray(pluginsRaw)) throw new SharedMcpError("group_share_invalid", "plugins must be an array.");
    const plugins = (pluginsRaw as unknown[]).map((item) => {
      const entry = typeof item === "string" ? { pluginId: item } : item as { pluginId?: unknown; requestedLevel?: unknown } | null;
      if (typeof entry?.pluginId !== "string") throw new SharedMcpError("group_share_invalid", "each plugin needs a pluginId.");
      return { pluginId: entry.pluginId, requestedLevel: levelOf((entry as { requestedLevel?: unknown }).requestedLevel, "plugin requestedLevel") };
    });
    const mcpRaw = body.mcp === undefined ? [] : body.mcp;
    if (!Array.isArray(mcpRaw)) throw new SharedMcpError("group_share_invalid", "mcp must be an array.");
    if (body.sharedOnly === true && plugins.length > 0) throw new SharedMcpError("group_share_invalid", "Shared-only groups use MCP tools, not personal plugins.");
    const mode = body.sharedOnly === true ? "mcp_shared_only" : plugins.length > 0 ? "account" : "mcp";
    const opened: Array<{ accountId: string; shareId: string; kbIds: string[] }> = [];
    try {
      const knowledge = await this.#planKnowledgeGrants(installation, accountId, body.knowledge, opened);
      const plan = await this.#planGroupSharing(installation, mode, { sourceAccountId: accountId, pluginIds: plugins.map((plugin) => plugin.pluginId), acknowledged });
      const servers = (mcpRaw as unknown[]).map((item) => {
        const entry = item as { serverId?: unknown; tools?: unknown } | null;
        const tools = Array.isArray(entry?.tools) ? entry!.tools as unknown[] : [];
        return {
          serverId: entry?.serverId,
          tools: tools.map((tool) => {
            if (typeof tool === "string") return tool;
            const t = tool as { name?: unknown; requestedLevel?: unknown; access?: unknown };
            return { name: t.name, access: t.requestedLevel ?? t.access ?? "read" };
          }),
        };
      });
      const sameSource = installation.shareSourceAccountId === plan.sourceAccountId && installation.groupShareMode !== "none";
      const mcp = servers.length === 0 ? [] : await this.#planSharedMcp(installation, plan.sourceAccountId, servers, acknowledged, sameSource ? requestedMcpOf(installation.shareSource) : []);
      const next: InstallationShareSource = {
        accountId: plan.sourceAccountId,
        ...(body.sharedOnly === true ? { sharedOnly: true as const } : {}),
        plugins: plugins.map((plugin) => ({ pluginId: plugin.pluginId, confirmedLevel: "read" as ShareLevel, requestedLevel: plugin.requestedLevel })),
        mcp: mcp.map((entry) => ({
          serverId: entry.serverId, fingerprint: entry.fingerprint, confirmedAt: entry.confirmedAt,
          tools: entry.tools.map((tool) => ({ name: tool.name, level: tool.level, requestedLevel: tool.access, confirmedLevel: "read" as ShareLevel })),
        })),
        confirmations: [],
        ...(knowledge.length > 0 ? { knowledge } : {}),
      };
      return this.#notifyPending(installation, revisionChecked(
        () => {
          // The shares exist now, but consent is still synchronous and final: an offer withdrawn during planning stops the commit.
          for (const grant of opened) {
            if (this.#groupSharing?.knowledgeRequestAllowed?.(grant.accountId, grant.kbIds) === false) {
              throw new SharedMcpError("group_share_knowledge_unavailable", "The requested knowledge bases are not currently offered by this account.");
            }
          }
          return this.#registry.setInstallationShareSource(installationId, next, input.expectedRevision, options);
        },
        () => this.installation(installationId).revision,
      ));
    } catch (error) {
      // The shares this write opened are referenced by nobody: withdraw them before the error surfaces.
      for (const share of opened) await this.#closeKnowledgeShare(share);
      throw error;
    }
  }

  /**
   * K2: the knowledge part of a share-source write. `undefined` keeps the stored grants. Each entry is either a stored grant echoed by
   * `shareId` (leaving it out removes it, and its share is withdrawn on the next reconcile) or a new grant naming its owning `accountId`
   * (default: the share source) plus bare KB ids — it takes effect at once, because the installation-audience KnowledgeShare carrying its
   * token is opened here. `opened` collects those shares so a failed write can withdraw them again.
   */
  async #planKnowledgeGrants(
    installation: ConversationInstallation,
    defaultAccountId: string | null,
    raw: unknown,
    opened: Array<{ accountId: string; shareId: string; kbIds: string[] }>,
  ): Promise<InstallationSharedKnowledge[]> {
    const stored = shareKnowledgeOf(installation.shareSource);
    if (raw === undefined) return stored.map((entry) => ({ ...entry, kbIds: [...entry.kbIds] }));
    if (!Array.isArray(raw)) throw new SharedMcpError("group_share_invalid", "knowledge must be an array.");
    const grants: InstallationSharedKnowledge[] = [];
    // One grant per owning account: a body naming the same account twice still opens a single share.
    const requests: Array<{ accountId: string; kbIds: string[] }> = [];
    for (const item of raw as unknown[]) {
      const entry = (Array.isArray(item) ? { kbIds: item } : item) as { accountId?: unknown; kbIds?: unknown; shareId?: unknown } | null;
      if (typeof entry?.shareId === "string") {
        const old = stored.find((candidate) => candidate.shareId === entry.shareId);
        if (old === undefined || grants.some((grant) => grant.shareId === old.shareId)) continue;
        // A saved grant may be narrowed to a subset of its KBs (the share stays open); an empty subset removes the grant outright.
        const kept = Array.isArray(entry.kbIds)
          ? [...new Set((entry.kbIds as unknown[]).filter(isBareKbId).filter((kbId) => old.kbIds.includes(kbId)))]
          : [...old.kbIds];
        if (kept.length > 0) {
          await this.#assertKnowledgeOffered(old.accountId, kept);
          grants.push({ ...old, kbIds: kept });
        }
        continue;
      }
      if (!Array.isArray(entry?.kbIds) || entry!.kbIds.length === 0 || entry!.kbIds.length > 64 || !entry!.kbIds.every(isBareKbId)) {
        throw new SharedMcpError("group_share_invalid", "knowledge entries need 1 to 64 knowledge base ids.");
      }
      const owner = typeof entry?.accountId === "string" && entry.accountId !== "" ? entry.accountId : defaultAccountId;
      if (owner === null) throw new SharedMcpError("group_share_invalid", "Knowledge can only be shared from an account.");
      const kbIds = [...new Set(entry!.kbIds as string[])];
      const existing = requests.find((request) => request.accountId === owner);
      if (existing === undefined) requests.push({ accountId: owner, kbIds });
      else for (const kbId of kbIds) if (!existing.kbIds.includes(kbId)) existing.kbIds.push(kbId);
    }
    if (requests.length > 0) {
      if (installation.provider === "chat") throw new SharedMcpError("group_share_invalid", "Knowledge cannot be shared into a chat conversation.");
      const kind = this.#registry.getDiscovered(installation.connectionId, installation.conversationId)?.conversationKind
        ?? this.#registry.latestConversationInbox(installation.connectionId, installation.conversationId)?.event.conversationKind;
      if (kind === "direct") throw new SharedMcpError("group_share_invalid", "Knowledge can only be shared into group conversations.");
      for (const request of requests) await this.#assertKnowledgeOffered(request.accountId, request.kbIds);
    }
    for (const request of requests) {
      const share = await this.#openKnowledgeShare(installation, request.accountId, request.kbIds);
      opened.push({ accountId: request.accountId, shareId: share.shareId, kbIds: [...request.kbIds] });
      grants.push({ accountId: request.accountId, kbIds: request.kbIds, shareId: share.shareId, confirmedAt: share.confirmedAt });
    }
    return grants;
  }

  /** The account is enabled and offers exactly these KBs right now, else the grant is refused before any share is opened. */
  async #assertKnowledgeOffered(accountId: string, kbIds: readonly string[]): Promise<void> {
    let offered: { kbId: string; name: string }[] = [];
    try {
      if (this.#groupSharing?.accountEnabled(accountId) !== true || this.#groupSharing.knowledgeBases === undefined) throw new Error("unavailable");
      offered = await this.#groupSharing.knowledgeBases(accountId);
    } catch { throw new SharedMcpError("group_share_knowledge_unavailable", "The requested knowledge bases are not currently offered by this account."); }
    const allowed = new Set(offered.map((kb) => kb.kbId));
    if (kbIds.some((kbId) => !allowed.has(kbId))) {
      throw new SharedMcpError("group_share_knowledge_unavailable", "The requested knowledge bases are not currently offered by this account.");
    }
    if (this.#groupSharing.knowledgeRequestAllowed?.(accountId, kbIds) === false) {
      throw new SharedMcpError("group_share_knowledge_unavailable", "The requested knowledge bases are not currently offered by this account.");
    }
  }

  /** Opens the installation-audience KnowledgeShare (K1) that makes a knowledge grant effective immediately. */
  async #openKnowledgeShare(
    installation: ConversationInstallation,
    accountId: string,
    kbIds: readonly string[],
  ): Promise<{ shareId: string; confirmedAt: number }> {
    const open = this.#groupSharing?.openKnowledgeShare;
    if (open === undefined) throw new SharedMcpError("group_share_knowledge_unavailable", "Knowledge sharing is not available.");
    const label = this.#registry.getDiscovered(installation.connectionId, installation.conversationId)?.displayName ?? installation.conversationId;
    try {
      return await open.call(this.#groupSharing, { ownerAccountId: accountId, installationId: installation.installationId, kbIds: [...kbIds], label });
    } catch {
      throw new SharedMcpError("group_share_knowledge_unavailable", "The requested knowledge bases are not currently offered by this account.");
    }
  }

  /** Best effort: a share opened by a write that failed is withdrawn; reconcile prunes it if the token revoke has to retry. */
  async #closeKnowledgeShare(share: { accountId: string; shareId: string }): Promise<void> {
    const close = this.#groupSharing?.revokeKnowledgeShare;
    if (close === undefined) return;
    try { await close.call(this.#groupSharing, share.accountId, share.shareId); } catch { /* withdrawn on reconcile */ }
  }

  /**
   * Validates a shared-MCP request against the live upstream (tools exist and have the claimed tier, server writable for write
   * shares, authenticated) and the acknowledgement it needs; returns the entries to store (each tool with its judged level). Never writes.
   * `previous` is what was REQUESTED before (a pending write counts as requested, so re-saving it is not a new expansion).
   */
  async #planSharedMcp(
    installation: ConversationInstallation,
    sourceAccountId: string | null,
    servers: unknown,
    acknowledged: readonly string[],
    previousRequested: readonly InstallationSharedMcpServer[],
  ): Promise<PlannedSharedMcp[]> {
    const requested = normalizeSharedMcp(servers);
    if (requested.length > 0) {
      if (installation.provider !== "dingtalk") {
        throw new SharedMcpError("shared_mcp_provider_unsupported", "Shared MCP tools are only available in DingTalk group conversations.");
      }
      const discovered = this.#registry.getDiscovered(installation.connectionId, installation.conversationId);
      const kind = discovered?.conversationKind
        ?? this.#registry.latestConversationInbox(installation.connectionId, installation.conversationId)?.event.conversationKind;
      if (kind === "direct") {
        throw new SharedMcpError("shared_mcp_direct_conversation", "Shared MCP tools cannot be enabled in a direct conversation.");
      }
    }
    const source = this.#sharedMcpTools;
    const scope = requested.length === 0 ? null : this.#sharedScope({ shareSourceAccountId: sourceAccountId });
    const configs = scope?.configs ?? [];
    const labels = new Map<string, string>();
    const reasons = new Map<string, "destructive" | "external_send">();
    const levels = new Map<string, ShareLevel>();
    const fingerprints = new Map<string, string>();
    for (const entry of requested) {
      const config = configs.find((item) => item.serverId === entry.serverId);
      if (config === undefined || config.transport !== "streamable-http" || config.profile === "knowloom") {
        throw new SharedMcpError("shared_mcp_server_unknown", `MCP server ${entry.serverId} is not available.`, { serverId: entry.serverId });
      }
      if (config.auth.kind !== "none" && scope?.credentialConfigured(entry.serverId) !== true) {
        throw new SharedMcpError("shared_mcp_not_authenticated", `MCP server ${entry.serverId} is not authenticated.`, { serverId: entry.serverId });
      }
      if (source === undefined) {
        throw new SharedMcpError("shared_mcp_upstream_unavailable", "MCP tools cannot be listed in this host.", { serverId: entry.serverId });
      }
      const listed = await source.tools(scope!.owner, entry.serverId);
      if (!listed.ok) {
        if (listed.reason === "unknown_server") {
          throw new SharedMcpError("shared_mcp_server_unknown", `MCP server ${entry.serverId} is not available.`, { serverId: entry.serverId });
        }
        if (listed.reason === "not_authenticated" || listed.reason === "unauthorized") {
          throw new SharedMcpError("shared_mcp_not_authenticated", `MCP server ${entry.serverId} is not authenticated.`, { serverId: entry.serverId });
        }
        throw new SharedMcpError("shared_mcp_upstream_unavailable", `MCP server ${entry.serverId} could not be reached.`, { serverId: entry.serverId });
      }
      for (const { name: tool, access } of entry.tools) {
        const found = listed.tools.find((item) => item.name === tool);
        if (found === undefined) {
          throw new SharedMcpError("shared_mcp_tool_unknown", `Tool ${tool} does not exist on ${entry.serverId}.`, { serverId: entry.serverId, tool });
        }
        if (found.reason !== undefined) reasons.set(`${entry.serverId}\0${tool}`, found.reason);
        levels.set(`${entry.serverId}\0${tool}`, found.level);
        if (access === "write" || access === "high") {
          if (config.readOnly !== false) {
            throw new SharedMcpError("shared_mcp_server_read_only", `MCP server ${entry.serverId} is read-only; its write tools cannot be shared.`, { serverId: entry.serverId, tool });
          }
          // `share` is the tier as if the server were writable.
          if (found.share !== "write") {
            throw new SharedMcpError("shared_mcp_tool_not_write", `Tool ${tool} on ${entry.serverId} is not a confirmable write tool.`, { serverId: entry.serverId, tool });
          }
          // A write entry needs a write-level tool; an upstream high-risk tool must be shared as high so it carries its own confirmation.
          if (access === "write" && found.level === "high") {
            throw new SharedMcpError("shared_mcp_tool_not_write", `Tool ${tool} on ${entry.serverId} is high risk; share it as a high-risk tool.`, { serverId: entry.serverId, tool });
          }
          continue;
        }
        // A read share needs read tier: allowed by the server's policy, advertising readOnlyHint, not matched by tools.confirm.
        if (found.share !== "read") {
          throw new SharedMcpError("shared_mcp_tool_not_read_only", `Tool ${tool} on ${entry.serverId} is not read-only.`, { serverId: entry.serverId, tool });
        }
      }
      labels.set(entry.serverId, config.label);
      fingerprints.set(entry.serverId, sharedMcpFingerprint(config));
    }
    const previous = previousRequested;
    // A changed upstream (URL or auth kind) is a new share even with the same tool names.
    const reconfirm = requested.some((entry) => {
      const before = previous.find((item) => item.serverId === entry.serverId);
      return before !== undefined && before.fingerprint !== fingerprints.get(entry.serverId);
    });
    
    const rekeyed = (entry: (typeof requested)[number]) => previous.find((item) => item.serverId === entry.serverId)?.fingerprint !== fingerprints.get(entry.serverId);
    const writeExpansion = isWriteExpansion(previous, requested)
      || requested.some((entry) => entry.tools.some((tool) => tool.access !== "read") && rekeyed(entry));
    const highExpansion = isHighExpansion(previous, requested)
      || requested.some((entry) => entry.tools.some((tool) => tool.access === "high") && rekeyed(entry));
    // Each stronger key also covers the weaker parts of the same request: group_share_high > group_share_write > group_share.
    const has = (key: string) => acknowledged.includes(key);
    const needHigh = highExpansion && !has("group_share_high");
    const needShare = (reconfirm || isShareExpansion(previous, requested)) && !has("group_share") && !has("group_share_write") && !has("group_share_high");
    const needWrite = writeExpansion && !has("group_share_write") && !has("group_share_high");
    if (needHigh || needShare || needWrite) {
      const previewOf = (entries: typeof requested) => sharedMcpPreviewText(entries.map((entry) => ({ ...entry, label: labels.get(entry.serverId) ?? entry.serverId })), reasons);
      const readOnly = requested.map((entry) => ({ ...entry, tools: entry.tools.filter((tool) => tool.access === "read") })).filter((entry) => entry.tools.length > 0);
      throw new AdminSharedMcpConfirmationError({
        changes: needHigh ? ["group_share_high"] : needWrite ? ["group_share_write"] : ["group_share"],
        preview: previewOf(needHigh || needWrite ? requested : readOnly),
      });
    }
    const now = Date.now();
    const next = requested.map((entry) => {
      const before = previous.find((item) => item.serverId === entry.serverId);
      const unchanged = before !== undefined && entry.tools.every((tool) => before.tools.some((item) => item.name === tool.name && item.access === tool.access));
      return {
        serverId: entry.serverId,
        tools: entry.tools.map((tool) => ({ ...tool, level: levels.get(`${entry.serverId}\0${tool.name}`) ?? tool.access })),
        fingerprint: fingerprints.get(entry.serverId)!,
        confirmedAt: unchanged && before !== undefined && before.fingerprint === fingerprints.get(entry.serverId) ? before.confirmedAt : now,
      };
    });
    return next;
  }

  rebindInstallation(input: {
    installationId: string;
    agentId: string;
    expectedRevision: number;
    agentRevisionPolicy?: ConversationInstallation["agentRevisionPolicy"];
    pinnedAgentRevision?: number | null;
    dreamTimeOverride?: string | null | undefined;
  }): ConversationInstallation {
    const installation = this.installation(input.installationId);
    return revisionChecked(
      () => this.#registry.rebindInstallation(
        input.installationId,
        input.agentId,
        input.expectedRevision,
        {
          ...(input.agentRevisionPolicy === undefined
            ? {}
            : { agentRevisionPolicy: input.agentRevisionPolicy }),
          ...(input.pinnedAgentRevision === undefined
            ? {}
            : { pinnedAgentRevision: input.pinnedAgentRevision }),
          ...(input.dreamTimeOverride === undefined
            ? {}
            : { dreamTimeOverride: input.dreamTimeOverride }),
        },
      ),
      () => this.installation(input.installationId).revision,
    );
  }

  accountWorkspaceRoot(): { rootPath: string } {
    return { rootPath: join(this.#requirePaths().root, "projects") };
  }

  listExecutionNodes() {
    return this.#registry.listExecutionNodes();
  }

  executionNode(nodeId: string) {
    return this.#registry.getExecutionNode(nodeId) ?? notFound("Execution node");
  }

  updateExecutionNode(
    nodeId: string,
    expectedRevision: number,
    patch: Partial<ExecutionNodeCreate>,
  ) {
    return revisionChecked(
      () => this.#registry.updateExecutionNode(nodeId, expectedRevision, patch),
      () => this.executionNode(nodeId).revision,
    );
  }

  setExecutionNodeEnabled(
    nodeId: string,
    enabled: boolean,
    expectedRevision: number,
  ) {
    return revisionChecked(
      () => this.#registry.setExecutionNodeEnabled(nodeId, enabled, expectedRevision),
      () => this.executionNode(nodeId).revision,
    );
  }

  listWorkspacePools() {
    return this.#registry.listWorkspacePools();
  }

  workspacePool(workspacePoolId: string) {
    return this.#registry.getWorkspacePool(workspacePoolId) ??
      notFound("Workspace pool");
  }

  createWorkspacePool(input: WorkspacePoolCreate) {
    return this.#registry.createWorkspacePool({ ...input, rootPath: this.#resourcePath(input.rootPath) });
  }

  updateWorkspacePool(
    workspacePoolId: string,
    expectedRevision: number,
    patch: Partial<Omit<WorkspacePoolCreate, "nodeId" | "rootPath">>,
  ) {
    return revisionChecked(
      () =>
        this.#registry.updateWorkspacePool(
          workspacePoolId,
          expectedRevision,
          patch,
        ),
      () => this.workspacePool(workspacePoolId).revision,
    );
  }

  setWorkspacePoolEnabled(
    workspacePoolId: string,
    enabled: boolean,
    expectedRevision: number,
  ) {
    if (enabled) this.#resourcePath(this.workspacePool(workspacePoolId).rootPath);
    return revisionChecked(
      () =>
        this.#registry.setWorkspacePoolEnabled(
          workspacePoolId,
          enabled,
          expectedRevision,
        ),
      () => this.workspacePool(workspacePoolId).revision,
    );
  }

  listRoutines() {
    return this.#registry.listRoutines();
  }

  routine(routineId: string) {
    return this.#registry.getRoutine(routineId) ?? notFound("Routine");
  }

  createRoutine(input: RoutineCreateInput) {
    return this.#registry.createRoutine(input);
  }

  updateRoutine(
    routineId: string,
    expectedRevision: number,
    patch: Partial<Omit<RoutineCreate, "firstRunAt">> & { nextRunAt?: number },
  ) {
    return revisionChecked(
      () => this.#registry.updateRoutine(routineId, expectedRevision, patch),
      () => this.routine(routineId).revision,
    );
  }

  setRoutineEnabled(
    routineId: string,
    enabled: boolean,
    expectedRevision: number,
  ) {
    return revisionChecked(
      () => this.#registry.setRoutineEnabled(routineId, enabled, expectedRevision),
      () => this.routine(routineId).revision,
    );
  }

  runRoutineNow(routineId: string) {
    return this.#registry.enqueueRoutineNow(routineId);
  }

  listAutomationJobs(input: {
    routineId?: string | null;
    status?: AutomationJob["status"] | null;
  } = {}) {
    return this.#registry.listAutomationJobs(input).map((job) => {
      const {
        message: _message,
        resultText: _resultText,
        errorText: _errorText,
        ...summary
      } = job;
      return summary;
    });
  }

  automationJob(jobId: string) {
    const job = this.#registry.getAutomationJob(jobId) ??
      notFound("Automation job");
    return {
      job,
      leases: this.#registry.listResourceLeases({ jobId }),
    };
  }

  cancelAutomationJob(jobId: string, expectedRevision: number) {
    return revisionChecked(
      () => this.#registry.cancelAutomationJob(jobId, expectedRevision),
      () => this.automationJob(jobId).job.revision,
    );
  }

  retryAutomationJob(jobId: string, expectedRevision: number) {
    return revisionChecked(
      () => this.#registry.retryAutomationJob(jobId, expectedRevision),
      () => this.automationJob(jobId).job.revision,
    );
  }

  planAutomationJob(jobId: string, nodeId: string) {
    return this.#registry.planAutomationJob(jobId, nodeId);
  }

  listResourceLeases(jobId: string | null = null) {
    return this.#registry.listResourceLeases({ jobId });
  }

  installationKnowledge(installationId: string) {
    const installation = this.installation(installationId);
    const store = this.#workspaces.open(installation);
    return {
      installationId,
      staticBundles: store.listStaticBundles(),
      dynamicCandidates: store.listDynamicCandidates(),
    };
  }

  rebuildDreamJournal(installationId: string) {
    const installation = this.installation(installationId);
    this.#workspaces.open(installation).rebuildDreamJournal();
    return this.dreamJournal(installationId);
  }

  dreamJournal(installationId: string, limit = 30) {
    const installation = this.installation(installationId);
    const store = this.#workspaces.open(installation);
    return {
      installationId,
      dreamState: store.getDreamState(),
      journal: store.listDreamJournal(limit),
    };
  }

  staticKnowledgeBundle(installationId: string, bundleId: string) {
    const installation = this.installation(installationId);
    return this.#workspaces.open(installation).getStaticBundle(bundleId) ??
      notFound("Knowledge bundle");
  }

  dynamicKnowledgeCandidate(installationId: string, candidateId: string) {
    const installation = this.installation(installationId);
    return this.#workspaces.open(installation).getDynamicCandidate(candidateId) ??
      notFound("Dynamic candidate");
  }

  searchKnowledge(installationId: string, query: string) {
    const installation = this.#activeInstallation(installationId);
    // Operator search is explicit: unconfirmed observations are shown regardless of the auto-injection switch.
    return new KnowledgeRetriever(this.#workspaces.open(installation), { unconfirmed: "include" }).search(query);
  }

  importStaticKnowledge(input: {
    installationId: string;
    releaseDir: string;
    label: string;
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const imported = new KnowledgeImportService(
      this.#workspaces.open(installation),
    ).import({ releaseDir: this.#resourcePath(input.releaseDir), label: input.label });
    const { bundlePath: _bundlePath, releasePath: _releasePath, ...record } =
      imported;
    return record;
  }

  disableStaticKnowledge(input: {
    installationId: string;
    bundleId: string;
    expectedRevision: number;
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => store.disableStaticBundle(input.bundleId, input.expectedRevision),
      () => store.getStaticBundle(input.bundleId)?.revision ?? notFound("Knowledge bundle"),
    );
  }

  editDynamicKnowledge(input: {
    installationId: string;
    candidateId: string;
    expectedRevision: number;
    title: string;
    content: string;
    /** Operator surface that issued the call (audit and confirmed_via). */
    via?: "cli" | "console";
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => new DynamicKnowledgeService(store).edit(
        input.candidateId,
        input.expectedRevision,
        input.title,
        input.content,
        Date.now(),
        { actorId: null, role: "operator", via: input.via ?? "console" },
      ),
      () =>
        store.getDynamicCandidate(input.candidateId)?.revision ??
        notFound("Dynamic candidate"),
    );
  }

  confirmDynamicKnowledge(input: {
    installationId: string;
    candidateId: string;
    expectedRevision: number;
    /** Operator surface that issued the call (audit and confirmed_via). */
    via?: "cli" | "console";
    /** M3: the operator chooses profile or retrieval; the matrix supplies the default. */
    use?: "profile" | "retrieval";
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => new DynamicKnowledgeService(store).confirm(
        input.candidateId,
        input.expectedRevision,
        Date.now(),
        { actorId: null, role: "operator", via: input.via ?? "console" },
        input.use,
      ),
      () =>
        store.getDynamicCandidate(input.candidateId)?.revision ??
        notFound("Dynamic candidate"),
    );
  }

  rejectDynamicKnowledge(input: {
    installationId: string;
    candidateId: string;
    expectedRevision: number;
    /** Operator surface that issued the call (audit and confirmed_via). */
    via?: "cli" | "console";
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => new DynamicKnowledgeService(store).reject(
        input.candidateId,
        input.expectedRevision,
        Date.now(),
        { actorId: null, role: "operator", via: input.via ?? "console" },
      ),
      () =>
        store.getDynamicCandidate(input.candidateId)?.revision ??
        notFound("Dynamic candidate"),
    );
  }

  /**
   * Group memory M2-e operator lifecycle. Every call goes through the
   * installation's MemoryLifecycleService with the operator actor; retained
   * (paused or unbound) installations are included because forgetting must
   * reach every workspace that still holds data.
   */
  #memory(installationId: string) {
    const installation = this.installation(installationId);
    const store = this.#workspaces.open(installation);
    return { store, memory: store.memory() };
  }

  listMemoryEntries(input: { installationId: string; status?: MemoryStatus; origin?: string; tier?: MemoryTier }) {
    return this.#memory(input.installationId).memory.list({
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.tier === undefined ? {} : { tier: input.tier }),
    });
  }

  /** group-memory-basic: the active 群档案 (profile) entries injected into every run of this installation. */
  groupProfile(installationId: string) {
    const { memory } = this.#memory(installationId);
    const entries = memory.listVisible(this.#now(), ["active"]).filter(entry => entry.use === "profile");
    return {
      installationId,
      entries: entries.map(entry => ({
        candidateId: entry.candidateId, title: entry.title, content: entry.content, tier: entry.tier, origin: entry.origin,
        proposerActorId: entry.proposerActorId, activatedAt: entry.activatedAt ?? null, revision: entry.revision,
      })),
    };
  }

  retireGroupProfileEntry(installationId: string, candidateId: string) {
    const entry = this.#memory(installationId).memory.get(candidateId);
    if (entry === null || entry.use !== "profile" || entry.scope !== "group") notFound("Profile entry");
    return this.retireMemoryEntry({ installationId, candidateId });
  }

  retireMemoryEntry(input: { installationId: string; candidateId: string }) {
    return this.#memory(input.installationId).memory.retire(input.candidateId, OPERATOR_CLI);
  }

  /** M3: promote an active observation or legacy_auto row to confirmed. */
  promoteMemoryEntry(input: { installationId: string; candidateId: string; use?: "profile" | "retrieval" }) {
    return this.#memory(input.installationId).memory.promote(input.candidateId, OPERATOR_CLI, input.use);
  }

  // ---- group memory stewards (M3) ----

  listMemoryStewards(installationId: string) {
    this.installation(installationId);
    return this.#registry.listMemoryStewards(installationId);
  }

  addMemorySteward(input: { installationId: string; actorId: string; via?: "cli" | "console" }) {
    this.installation(input.installationId);
    return this.#registry.addMemorySteward({ installationId: input.installationId, actorId: input.actorId,
      addedBy: `operator:${input.via ?? "cli"}` });
  }

  removeMemorySteward(input: { installationId: string; actorId: string; via?: "cli" | "console" }) {
    this.installation(input.installationId);
    return { removed: this.#registry.removeMemorySteward({ installationId: input.installationId, actorId: input.actorId,
      removedBy: `operator:${input.via ?? "cli"}` }) };
  }

  // ---- group memory M5: prompts, operation proposals, digests ----

  memoryPrompts(installationId: string) {
    this.installation(installationId);
    return { installationId, memoryPrompts: this.#registry.memoryPrompts(installationId) };
  }

  /** Operator only; `digest` is enabled per installation by hand ("已定默认" 2). */
  setMemoryPrompts(input: { installationId: string; mode: MemoryPromptMode; via?: "cli" | "console" }) {
    this.installation(input.installationId);
    return { installationId: input.installationId,
      memoryPrompts: this.#registry.setMemoryPrompts({ installationId: input.installationId, mode: input.mode, changedBy: `operator:${input.via ?? "cli"}` }) };
  }

  listMemoryActions(input: { installationId: string; status?: MemoryActionStatus }) {
    return this.#memory(input.installationId).store.memoryActions().list(input.status);
  }

  proposeMemoryAction(input: { installationId: string; action: MemoryActionKind; candidateIds: string[]; proposerActorId?: string | null }) {
    return this.#memory(input.installationId).store.memoryActions().propose({ action: input.action, candidateIds: input.candidateIds,
      proposerActorId: input.proposerActorId ?? null, source: "member" }).action;
  }

  confirmMemoryAction(input: { installationId: string; actionId: string }) {
    return this.#memory(input.installationId).store.memoryActions().confirm(input.actionId, OPERATOR_CLI);
  }

  rejectMemoryAction(input: { installationId: string; actionId: string }) {
    return this.#memory(input.installationId).store.memoryActions().reject(input.actionId, OPERATOR_CLI);
  }

  memoryDigests(installationId: string) {
    return this.#memory(installationId).store.memoryDigests().list();
  }

  /** Manual trigger: the same (installation, day) row and command as the scheduler's tick. */
  runMemoryDigest(installationId: string, now = Date.now()) {
    const installation = this.installation(installationId);
    if (this.#registry.memoryPrompts(installationId) !== "digest") throw new Error("memory digest requires memoryPrompts=digest");
    const row = new MemoryDigestService(this.#registry, this.#workspaces).planFor(installation, now);
    if (row === null) throw new Error("memory digest needs an active, enabled installation");
    return row;
  }

  retireMemoryEntries(input: { installationId: string; tier?: MemoryTier; origin?: string }) {
    if (input.tier === undefined && input.origin === undefined) throw new Error("bulk retire requires --tier or --origin");
    const retired = this.#memory(input.installationId).memory.retireWhere({
      ...(input.tier === undefined ? {} : { tier: input.tier }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
    }, OPERATOR_CLI);
    return { retired };
  }

  supersedeMemoryEntry(input: { installationId: string; candidateId: string; title: string; content: string; restore?: boolean }) {
    return this.#memory(input.installationId).memory.supersede(input.candidateId, {
      title: input.title, content: input.content, ...(input.restore === true ? { restore: true } : {}),
    }, OPERATOR_CLI);
  }

  editActiveMemoryEntry(input: { installationId: string; candidateId: string; expectedRevision: number; title: string; content: string }) {
    const { memory } = this.#memory(input.installationId);
    return revisionChecked(
      () => memory.editActive(input.candidateId, input.expectedRevision, input.title, input.content, OPERATOR_CLI),
      () => memory.get(input.candidateId)?.revision ?? notFound("Dynamic candidate"),
    );
  }

  restoreMemoryEntry(input: { installationId: string; candidateId: string }) {
    return this.#memory(input.installationId).memory.restore(input.candidateId, OPERATOR_CLI);
  }

  forgetMemoryEntry(input: { installationId: string; candidateId: string; cascade?: boolean }) {
    const { store, memory } = this.#memory(input.installationId);
    const result = memory.forget(input.candidateId, OPERATOR_CLI, {
      cascade: input.cascade === true,
      rebuildJournal: () => store.rebuildDreamJournal(),
    });
    // Mode A: best-effort immediate registry redaction; maintenance retries.
    return { ...result, outbox: drainMemoryOutbox(store, this.#registry, Date.now()) };
  }

  cascadeForget(input: { installationId: string; forgetId: string }) {
    const { store, memory } = this.#memory(input.installationId);
    const result = memory.cascadeFrom(input.forgetId, OPERATOR_CLI, { rebuildJournal: () => store.rebuildDreamJournal() });
    return { ...result, outbox: drainMemoryOutbox(store, this.#registry, Date.now()) };
  }

  forgetMemorySubject(input: { installationId: string; subjectActorId: string }) {
    const { store, memory } = this.#memory(input.installationId);
    const result = memory.forgetSubject(input.subjectActorId, OPERATOR_CLI);
    return { ...result, outbox: drainMemoryOutbox(store, this.#registry, Date.now()) };
  }

  /** C11 reports list IDs, titles and states only; forgotten titles are empty. */
  memoryForgetReports(input: { installationId: string; forgetId?: string }) {
    const { memory } = this.#memory(input.installationId);
    const reports = input.forgetId === undefined
      ? memory.forgetReports()
      : [memory.forgetReport(input.forgetId) ?? notFound("Forget report")];
    return reports.map((report) => ({
      ...report,
      related: report.related.map((item) => {
        const entry = memory.get(item.candidate_id);
        return {
          candidateId: item.candidate_id,
          reportedRevision: item.revision,
          title: entry?.title ?? "",
          status: entry?.status ?? "missing",
          currentRevision: entry?.revision ?? null,
        };
      }),
    }));
  }

  setMemberSetting(input: { installationId: string; actorId: string; replyLanguage: "zh" | "en" }) {
    this.#memory(input.installationId).memory.setMemberSetting(input.actorId, "reply_language", input.replyLanguage, OPERATOR_CLI);
    return { actorId: input.actorId, replyLanguage: input.replyLanguage };
  }

  listTasks(input: {
    installationId: string | null;
    state: CodingTaskStatus | null;
  }) {
    if (input.state !== null && !TASK_STATES.has(input.state)) {
      throw new Error("invalid coding task state");
    }
    if (input.installationId === null) {
      const visibleIds = new Set(this.listInstallations().map((item) => item.installationId));
      const states = this.#registry
        .listCodingTaskSchedules()
        .filter((schedule) => visibleIds.has(schedule.installationId))
        .map((schedule) => taskStateFromSchedule(schedule.status))
        .filter((state) => input.state === null || state === input.state);
      const counts: Record<string, number> = {};
      for (const state of states) counts[state] = (counts[state] ?? 0) + 1;
      return { total: states.length, states: counts };
    }
    const installation = this.installation(input.installationId);
    const stores = this.#registry.listInstallationWorkspaces(installation.installationId).map(identity => this.#workspaces.open(identity));
    const tasks = stores.flatMap(store => store
      .listCodingTasks()
      .filter((task) => input.state === null || task.status === input.state)
      .map((task) => ({
        taskId: task.taskId,
        status: task.status,
        revision: task.revision,
        attemptCount: task.attemptCount,
        requestDigest: task.requestDigest,
        agentRevision: task.agentRevision,
        integrationState: task.integrationState,
        notificationState:
          store.getCodingTaskNotification(task.taskId)?.state ??
          task.notificationState,
        admittedAt: task.admittedAt,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
        updatedAt: task.updatedAt,
      })));
    return { installationId: input.installationId, tasks };
  }

  taskDetail(taskId: string) {
    const context = this.#taskContext(taskId, true);
    const logicalTask = context.store.getLogicalCodingTask(taskId);
    const attempts = logicalTask === null
      ? []
      : context.store.listCodingTaskAttempts(taskId).map((attempt) => {
          const permission = context.store.getCodingPermissionSnapshot(
            attempt.permissionSnapshotId,
          );
          const prompt = attempt.waitingPromptId === null
            ? null
            : context.store.getCodingWaitingPrompt(attempt.waitingPromptId);
          return {
            attempt,
            authority: permission === null
              ? null
              : {
                  accessMode: permission.accessMode,
                  snapshotDigest: permission.snapshotDigest,
                  codingWorkspaceRevision: permission.codingWorkspaceRevision,
                  authorizedAt: permission.authorizedAt,
                  expiresAt: permission.expiresAt,
                  ...(permission.repositoryScope === undefined ? {} : {
                    repositories: permission.repositoryScope.repositories.map(item => ({
                      repositoryId: item.codingWorkspaceId,
                      displayName: item.displayName ?? "Repository",
                      accessMode: item.accessMode,
                      isDefault: item.codingWorkspaceId === permission.repositoryScope!.defaultRepositoryId,
                      bindingRevision: item.bindingRevision,
                    })),
                  }),
                },
            result: attempt.resultId === null
              ? null
              : context.store.getCodingTaskResult(attempt.resultId),
            runs: context.store.listCodingExecutionRuns(attempt.attemptId),
            deliveries: context.store.listCodingTaskDeliveries(attempt.attemptId),
            waitingPrompt: prompt === null || permission === null
              ? null
              : {
                  ...prompt,
                  anchor: createWaitingPromptAnchor({
                    attemptId: attempt.attemptId,
                    waitingPromptId: prompt.waitingPromptId,
                    expectedAttemptRevision: prompt.expectedAttemptRevision,
                  }, permission.snapshotDigest),
                },
          };
        });
    const domainEvents = context.store.domainEvents();
    const timelineEvents = context.store.listCodingDomainEvents(taskId);
    const checkpoint = domainEvents.loadCheckpoint(codingEventProjector.name);
    const latestPosition = domainEvents.latestPosition();
    const checkpointPosition = checkpoint?.globalPosition ?? 0;
    const telemetryProjection = new CodingTelemetryProjection();
    telemetryProjection.rebuild(timelineEvents);
    const latestAttempt = attempts.at(-1) ?? null;
    const acceptance = latestAttempt?.deliveries.find((delivery) =>
      delivery.kind === "acceptance"
    ) ?? null;
    const terminal = latestAttempt?.deliveries.find((delivery) =>
      delivery.kind !== "acceptance"
    ) ?? null;
    const incidentTimeline = {
      events: timelineEvents,
      projection: {
        name: codingEventProjector.name,
        version: codingEventProjector.version,
        checkpointPosition,
        latestPosition,
        lag: Math.max(0, latestPosition - checkpointPosition),
        divergent: checkpoint === null ||
          checkpoint.globalPosition !== latestPosition ||
          checkpoint.stateDigest !== context.store.projectionDigest(codingEventProjector),
      },
      execution: {
        lifecycle: latestAttempt?.attempt.status ?? logicalTask?.status ?? context.task.status,
        quality: latestAttempt?.result?.quality ?? null,
      },
      delivery: {
        acceptance: acceptance?.state ?? null,
        terminal: terminal?.state ?? null,
      },
      telemetry: telemetryProjection.snapshot({ projectionPosition: checkpointPosition }),
    };
    return {
      task: context.task,
      logicalTask,
      attempts,
      schedule: context.schedule,
      runs: context.store.listCodingTaskRuns(taskId),
      events: context.store.listCodingTaskEvents(taskId),
      notification: context.store.getCodingTaskNotification(taskId),
      messageEffects: context.store.listCodingTaskMessageEffects(taskId).map(
        (effect) => ({
          ...effect,
          schedule: this.#registry.getCodingTaskMessageSchedule(
            taskId,
            effect.kind,
          ),
        }),
      ),
      incidentTimeline,
    };
  }

  cancelTask(
    taskId: string,
    expectedRevision: number,
    expectedAttemptId: string,
    expectedAttemptRevision: number,
    now = Date.now(),
  ) {
    const context = this.#taskContext(taskId);
    return revisionChecked(
      () => new CodingTaskService(this.#registry, this.#workspaces)
        .requestCancellation({
          installation: context.installation,
          taskId,
          expectedRevision,
          expectedAttemptId,
          expectedAttemptRevision,
          now,
        }),
      () => this.#taskContext(taskId).task.revision,
    );
  }

  retryTask(
    taskId: string,
    expectedRevision: number,
    expectedAttemptId: string,
    expectedAttemptRevision: number,
    now = Date.now(),
  ) {
    const context = this.#taskContext(taskId);
    return revisionChecked(
      () => new CodingTaskService(this.#registry, this.#workspaces).requestRetry({
        installation: context.installation,
        taskId,
        expectedRevision,
        expectedAttemptId,
        expectedAttemptRevision,
        now,
      }),
      () => this.#taskContext(taskId).task.revision,
    );
  }

  retryTaskDelivery(
    taskId: string,
    attemptId: string,
    stage: "acceptance" | "terminal",
    expectedDeliveryRevision: number,
    now = Date.now(),
  ) {
    const context = this.#taskContext(taskId);
    return revisionChecked(
      () => {
        requestCodingDeliveryRecovery(context.store, {
          taskId,
          attemptId,
          stage,
          expectedDeliveryRevision,
          actorId: "voxloom-admin",
          now,
        });
        new CodingTaskOutboxReconciler({
          registry: this.#registry,
          workspaces: this.#workspaces,
        }).reconcileInstallation(context.installation, now);
        return context.store.listCodingTaskDeliveries(attemptId).find((item) =>
          stage === "acceptance"
            ? item.kind === "acceptance"
            : item.kind !== "acceptance"
        )!;
      },
      () => {
        const delivery = this.#taskContext(taskId).store
          .listCodingTaskDeliveries(attemptId)
          .find((item) =>
            stage === "acceptance"
              ? item.kind === "acceptance"
              : item.kind !== "acceptance"
          );
        return delivery?.revision ?? expectedDeliveryRevision;
      },
    );
  }

  repairTaskProjection(
    taskId: string,
    expectedRevision: number,
    summary: string,
    now = Date.now(),
  ) {
    const context = this.#taskContext(taskId);
    return revisionChecked(
      () => new CodingTaskService(this.#registry, this.#workspaces, {
        executorKind: context.task.executorKind,
        executorIdentity: context.task.executorIdentity,
        knownSecrets: () => this.#credentials.redactionSecrets(),
      }).repairPublicProjection({
        installation: context.installation,
        taskId,
        expectedRevision,
        summary,
        now,
      }),
      () => this.#taskContext(taskId).task.revision,
    );
  }

  // -------------------------------------------------------------------
  // KnowLoom knowledge source (system catalog + MCP query capability).

  integrations(): AccountIntegrationSettingsDTO {
    return readAccountIntegrationSettings(this.#requirePaths());
  }

  updateIntegrations(patch: AccountIntegrationSettingsPatch): AccountIntegrationSettingsDTO {
    return writeAccountIntegrationSettings(this.#requirePaths(), patch);
  }

  settings(): VoxLoomSettings {
    return readSettings(this.#requirePaths());
  }

  updateSettings(patch: {
    knowloomMcpUrl?: string | undefined;
    codingBriefTimeoutMs?: number | undefined;
    codingBriefSettlementMarginMs?: number | undefined;
    maxConcurrentInbox?: number | undefined;
    webAccessEnabled?: boolean | undefined;
    /** Agent workspace writes without an OS sandbox; callers confirm the risk first (CLI --ack / Console dialog). */
    workspaceWriteWithoutSandbox?: boolean | undefined;
    skillRoots?: SkillRootSetting[] | undefined;
    skillSourceHosts?: string[] | undefined;
    gitHosts?: string[] | undefined;
    repoCache?: { maxBytes?: number | undefined; maxAgeDays?: number | undefined } | undefined;
    agentCallLimits?: { maxChildrenPerTask?: number | undefined; maxDepth?: number | undefined } | undefined;
    isolation?: { mode?: "shared_host" | "dedicated_executors" | undefined; localExecution?: "allowed" | "disabled" | undefined } | undefined;
    dingtalkAutoProvision?: { enabled?: boolean | undefined; maxAccountsPerCorp?: number | null | undefined } | undefined;
    operatorAccounts?: string[] | undefined;
    openArtifacts?: { enabled?: boolean | undefined } | undefined;
  }): VoxLoomSettings {
    const next = writeSettings(this.#requirePaths(), patch, { accountWorker: this.#skillCatalogAccountWorker });
    this.#knowloomBridge = null;
    return next;
  }

  async knowloomStatus(): Promise<KnowLoomStatus> {
    const resolved = this.#resolvedKnowLoom();
    if (resolved.url === "") {
      return { endpoint: "", reachable: false, serverName: "", serverVersion: "", tools: [], detail: "尚未配置此帐号的知识库服务" };
    }
    return await this.#knowloom().status();
  }

  async knowloomKbs(): Promise<KnowLoomKbList> {
    if (this.#resolvedKnowLoom().url === "") return { markdown: "", kbs: [] };
    return await this.#knowloom().listKbs();
  }

  /** The platform KnowLoom endpoint used by the admin KB catalog; callers mint only run-scoped grants from it. */
  platformKnowledgeSource(): { url: string; token: string | null } {
    return this.#resolvedKnowLoom();
  }

  async knowloomQuery(
    input: KnowLoomQueryInput & { retrievalOnly?: boolean | undefined },
  ): Promise<{
    kb: string;
    question: string;
    markdown: string;
  }> {
    const bridge = this.#knowloom();
    const markdown = input.retrievalOnly === true
      ? await bridge.search(input)
      : await bridge.query(input);
    return { kb: input.kb, question: input.question, markdown };
  }

  knowloomKbReleases(kbPath: string): KnowLoomRelease[] {
    const path = kbPath.trim();
    if (path === "" || !path.startsWith("/")) {
      throw new Error("KnowLoom KB path must be an absolute directory");
    }
    return listKnowLoomKbReleases(this.#resourcePath(path));
  }

  // -------------------------------------------------------------------
  // Runtime model configuration (providers, catalog, discovery, testing).

  async modelConfig(): Promise<Record<string, unknown>> {
    const result = await this.#requireRuntimeConfig()("runtime.config.get");
    const config = result.config;
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
      throw new Error("Runtime returned an invalid model configuration");
    }
    return config as Record<string, unknown>;
  }

  async modelReasoningProfiles(): Promise<Record<string, ModelReasoningProfile>> {
    const result = await this.#requireRuntimeConfig()("runtime.config.coding_models");
    if (!Array.isArray(result.models)) return {};
    const profiles: Record<string, ModelReasoningProfile> = Object.create(null);
    for (const raw of result.models) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const model = raw as Record<string, unknown>;
      if (typeof model.model_id !== "string" || model.model_id === "") continue;
      // Only what an Agent's thinkingEffort can really drive (see thinking-profile.ts); anything else offers no control.
      const control = thinkingControlOf(model.reasoning_profile);
      if (control === null) continue;
      profiles[model.model_id] = {
        param_format: control.paramFormat,
        levels: control.levels,
        ...(control.default === undefined ? {} : { default: control.default }),
        off_allowed: control.offAllowed,
      };
    }
    return profiles;
  }

  /**
   * Checks (and resolves) `thinkingEffort` for an Agent patch against the effective model:
   * - Explicit `patch.thinkingEffort`: strictly verified against `patch.modelId ?? current.modelId` (throws if unsupported).
   * - Model-only switch (`patch.modelId` set, `patch.thinkingEffort` omitted): if the stored `current.thinkingEffort`
   *   is not offered by the new model, falls back `patch.thinkingEffort = "auto"` so switching models always succeeds.
   * Returns `true` when `patch.thinkingEffort` was automatically fallen back to `"auto"`.
   */
  async assertAgentPatchThinkingEffort(agentId: string, patch: { modelId?: string | undefined; thinkingEffort?: string | null | undefined }, provisionsRoot: string): Promise<boolean> {
    if (patch.thinkingEffort === undefined && patch.modelId === undefined) return false;
    const current = this.agent(agentId);
    if (patch.thinkingEffort !== undefined) {
      await this.assertThinkingEffortOffered(patch.modelId ?? current.modelId, patch.thinkingEffort, provisionsRoot);
      return false;
    }
    try {
      await this.assertThinkingEffortOffered(patch.modelId!, current.thinkingEffort, provisionsRoot);
      return false;
    } catch (error) {
      if (!(error instanceof ThinkingEffortUnsupportedError)) throw error;
      patch.thinkingEffort = "auto";
      return true;
    }
  }

  /**
   * Refuses an effort the Agent's effective model does not offer (the same levels `GET /models` reports). `null` and "auto" always
   * pass; so does every case where the profile cannot be read (no Runtime, a model the catalog does not list such as a private
   * route, a platform default that does not resolve): the run-start check stays the backstop. `modelId` is the Agent's configured
   * id, possibly the platform-default sentinel; `provisionsRoot` resolves that sentinel.
   */
  async assertThinkingEffortOffered(modelId: string, thinkingEffort: string | null | undefined, provisionsRoot: string): Promise<void> {
    if (thinkingEffort == null || thinkingEffort === "auto") return;
    let effective = modelId;
    let offered: string[];
    try {
      const config = await this.modelConfig();
      const catalog = typeof config.catalog === "object" && config.catalog !== null && !Array.isArray(config.catalog) ? config.catalog as Record<string, unknown> : null;
      if (catalog === null) return;
      if (modelId === PLATFORM_DEFAULT_MODEL_ID) {
        const resolved = resolveDefaultModel(provisionsRoot, catalog);
        if (resolved === null) return;
        effective = resolved.modelId;
      }
      if (!Object.hasOwn(catalog, effective)) return;
      const listed = (await this.#requireRuntimeConfig()("runtime.config.coding_models")).models;
      // A model the Runtime does not list has no profile to judge by: not this check's to refuse (the run-start check still is).
      const row = Array.isArray(listed) ? listed.find(item => typeof item === "object" && item !== null && (item as Record<string, unknown>).model_id === effective) : undefined;
      if (row === undefined) return;
      const control = thinkingControlOf((row as Record<string, unknown>).reasoning_profile);
      // "none" is listed for a model whose profile forbids off (as GET /models always did) but is not a saveable choice there.
      offered = (control?.levels ?? []).filter(level => level !== "none" || control?.offAllowed === true);
    } catch { return; }
    if (!offered.includes(thinkingEffort)) throw new ThinkingEffortUnsupportedError(effective, thinkingEffort, offered);
  }

  async upsertModelProvider(input: {
    providerId: string;
    label: string;
    baseUrl: string;
    apiKey: string;
    apiFormat: string;
  }): Promise<Record<string, unknown>> {
    return await this.#requireRuntimeConfig()("runtime.config.upsert_provider", {
      provider_id: input.providerId,
      label: input.label,
      base_url: input.baseUrl,
      api_key: input.apiKey,
      api_format: input.apiFormat,
    });
  }

  async deleteModelProvider(providerId: string): Promise<Record<string, unknown>> {
    const backups = this.#registry.listAgents().flatMap(agent => agent.backupModelId == null ? [] : [agent.backupModelId]);
    if (backups.length > 0) {
      const catalog = (await this.modelConfig()).catalog as Record<string, { provider?: string }>;
      if (backups.some(id => catalog[id]?.provider === providerId)) throw new z.ZodError([{ code: "custom", path: ["providerId"], message: "模型供给仍被 Agent 的备用模型引用。" }]);
    }
    return await this.#requireRuntimeConfig()("runtime.config.delete_provider", {
      provider_id: providerId,
    });
  }

  async discoverProviderModels(providerId: string): Promise<Record<string, unknown>> {
    return await this.#requireRuntimeConfig()(
      "runtime.config.discover_provider_models",
      { provider_id: providerId },
    );
  }

  async importProviderModels(
    providerId: string,
    refresh: boolean,
    decision?: { syncToken: string; deleteModelIds: string[] },
  ): Promise<Record<string, unknown>> {
    if (decision?.deleteModelIds.some(modelId => this.#registry.listAgents().some(agent => agent.backupModelId === modelId))) throw new z.ZodError([{ code: "custom", path: ["deleteModelIds"], message: "模型仍被 Agent 的备用模型引用。" }]);
    return await this.#requireRuntimeConfig()(
      "runtime.config.import_provider_models",
      { provider_id: providerId, refresh, ...(decision === undefined ? {} : { sync_token: decision.syncToken, delete_model_ids: decision.deleteModelIds }) },
    );
  }

  async upsertModel(input: {
    modelId: string;
    providerId: string;
    upstreamModel: string;
    label: string;
    apiFormat?: string;
    capabilities?: string[];
    /** A user-declared reasoning profile; the Runtime stamps it `source: "user"` so discovery never overwrites it. */
    reasoningProfile?: DeclaredReasoningProfile;
  }): Promise<Record<string, unknown>> {
    return await this.#requireRuntimeConfig()("runtime.config.upsert_model", {
      model_id: input.modelId,
      provider_id: input.providerId,
      upstream_model: input.upstreamModel,
      label: input.label,
      capabilities: input.capabilities ?? ["text_generation", "streaming", "tool_use"],
      ...(input.apiFormat ? { api_format: input.apiFormat } : {}),
      ...(input.reasoningProfile === undefined ? {} : { reasoning_profile: runtimeReasoningProfile(input.reasoningProfile) }),
    });
  }

  async deleteModel(modelId: string): Promise<Record<string, unknown>> {
    if (this.#registry.listAgents().some(agent => agent.backupModelId === modelId)) throw new z.ZodError([{ code: "custom", path: ["modelId"], message: "模型仍被 Agent 的备用模型引用。" }]);
    return await this.#requireRuntimeConfig()("runtime.config.delete_model", {
      model_id: modelId,
    });
  }

  async testModel(modelId: string): Promise<Record<string, unknown>> {
    return await this.#requireRuntimeConfig()("runtime.config.test_model", {
      model_id: modelId,
    });
  }

  // Returned unchanged and un-cached. No unconfigured state is synthesised here:
  // inspectQcaReadiness already reports status "unused" for an empty endpoint or
  // token, so the classification keeps one owner and the console can show the
  // same reason doctor would.
  async qcaCatalog(): Promise<QcaReadinessReport> {
    return await this.#requireQcaReadiness()();
  }

  #resolvedKnowLoom(): { url: string; token: string | null } {
    if (this.#paths !== null) return resolveKnowLoomEndpoint(this.#paths);
    const url = this.settings().knowloomMcpUrl.trim();
    return { url, token: null };
  }

  #knowloom(): KnowLoomBridgePort {
    const resolved = this.#resolvedKnowLoom();
    const authorization = resolved.token ?? "";
    if (
      this.#knowloomBridge === null
      || this.#knowloomBridge.endpoint !== resolved.url
      || this.#knowloomAuthorization !== authorization
    ) {
      this.#knowloomAuthorization = authorization;
      this.#knowloomBridge = this.#knowloomBridgeFactory(
        resolved.url,
        authorization === "" ? undefined : authorization,
      );
    }
    return this.#knowloomBridge;
  }

  #resourcePath(candidate: string): string {
    if (process.env.VOXLOOM_ACCOUNT_WORKER !== "1") return candidate;
    return assertAccountResourcePath(this.#requirePaths(), candidate);
  }

  #requirePaths(): VoxLoomPaths {
    if (this.#paths === null) {
      throw new Error("administration settings are unavailable in this host");
    }
    return this.#paths;
  }

  #requireRuntimeConfig(): RuntimeConfigDispatch {
    if (this.#runtimeConfig === null) {
      throw new Error("Runtime model configuration is unavailable in this host");
    }
    return this.#runtimeConfig;
  }

  #requireQcaReadiness(): () => Promise<QcaReadinessReport> {
    if (this.#qcaReadiness === null) {
      throw new Error("QCA platform catalog is unavailable in this host");
    }
    return this.#qcaReadiness;
  }

  #taskContext(taskId: string, allowArchived = false) {
    const schedule = this.#registry.getCodingTaskSchedule(taskId) ??
      notFound("Coding task");
    const installation = this.installation(schedule.installationId);
    const store = persistedCodingStore(this.#registry, this.#workspaces, installation.installationId,
      candidate => candidate.getCodingTask(taskId) !== null) ?? notFound("Coding task");
    if (!allowArchived && store.identity().workspaceId !== installation.workspaceId) throw new Error("binding_changed");
    const task = store.getCodingTask(taskId) ?? notFound("Coding task");
    if (task.installationId !== installation.installationId) {
      throw new Error("coding task installation mismatch");
    }
    return { schedule, installation, store, task };
  }

  #activeInstallation(installationId: string): ConversationInstallation {
    const installation = this.installation(installationId);
    if (!installation.enabled) {
      throw new Error("Conversation installation is inactive");
    }
    return installation;
  }
}
