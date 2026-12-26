import { SUPERVISED_HEARTBEAT_INTERVAL_MS } from "../executor/link-channel.ts";
import { REALTIME_MESSAGE_MAX_BYTES, realtimeSocket, takeRealtime, type RealtimeSocketData } from "../agents/api/realtime-relay.ts";
import { startEventLoopMonitor } from "../observability/event-loop-monitor.ts";
import { startActivity } from "../observability/log-activity.ts";
import { groupActivity } from "./group-log-activity.ts";
import { WorkbenchLoopTransport } from '../loops/workbench-transport.ts';
import { startWorkbenchLoopConsumer } from '../loops/workbench-gateway.ts';
import { WorkbenchGroupSharing } from '../channels/workbench/group-sharing.ts';
import { LoopScheduler } from '../loops/scheduler.ts';
import { QuestionCardActionQueue } from "../dispatch/question-card-actions.ts";
import { createQuestionCardActionConsumer } from "../accounts/personal-tools/question-card-consumer.ts";
import { createChannelDeliveryAdapter } from "../dispatch/private-task-delivery-adapter.ts";
import { createStreamDeliveryAdapter } from "../dispatch/stream-delivery-adapter.ts";
import { createScheduleDeliveryAdapter } from "../accounts/personal-tools/schedule-delivery-adapter.ts";
import { RunEventLog } from "../accounts/personal-tools/run-events/log-store.ts";
import { ScheduleConversationDelivery } from "../accounts/personal-tools/schedule-conversation.ts";
import { scheduleRegistryFacts } from "../accounts/personal-tools/schedule-registry.ts";
import { installationRunPolicySchema } from "../conversations/run-policy.ts";
import { PersonalTraceStore } from "../trace/trace-store.ts";
import { FEATURE_DISABLED_MESSAGE, enabledFeatures, featureEnabled, type Feature } from "../config/features.ts";
import { createMcpAuditSink } from "../mcp/audit-sink.ts";
import { readPlatformModelReferences, readPlatformModelSyncStatus, syncPlatformModels, syncUnmanagedRuntimeModels } from "../config/platform-model-sync.ts";
import { certSha256Hex } from "../accounts/personal-tools/a2a-tls.ts";
import { A2aPreviewError, previewA2aTarget } from "../accounts/personal-tools/a2a-client.ts";
import type { A2aAdminPort } from "../control/a2a-tools.ts";
import { timingSafeEqual, X509Certificate } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { toDataURL } from "qrcode";
import { handleOpsAdminRequest, isOpsAdminPath } from "./ops-admin-api.ts";
import MarkdownIt from "markdown-it";
import { reportSigningKey, verifyArtifactSignature, verifyReportSignature } from "./report-link.ts";
import { publishConsoleOrigin, removeConsoleOrigin } from "./console-origin.ts";
import { originAllowed } from "../web/request-origin.ts";
import { connectableOrigin, removeEndpointFile, writeEndpointFile } from "./endpoint-file.ts";
import { RunLogStore } from "../runtime/run-log-store.ts";
import { OpsRuntimeServices } from "../ops/runtime-services.ts";
import { OpsTaskWorker } from "../ops/task-worker.ts";
import { RobotSubscriptionPump } from "../ops/robot-pump.ts";
import { RobotSubscriptionSender } from "../ops/robot-sender.ts";
import { readTargetCredential, TargetConnectionResolver } from "../ops/target-credentials.ts";
import { parseRobotCredential } from "../notify/robot-credentials.ts";

import { personalMemoryDir, resolvePaths, type VoxLoomPaths } from "../config/paths.ts";
import { PersonalMemoryManager } from "../knowledge/personal-memory.ts";
import {
  agentCreateObjectSchema,
  READ_ONLY_AGENT_CODE,
  agentTeamCreateObjectSchema,
  agentTeamCreateSchema,
  agentTeamPolicyPatchSchema,
  type AgentTeamCreateInput,
  agentCreateSchema,
  LEGACY_AGENT_KEYS,
  type AgentCreateInput,
  parseTextGuards,
} from "../domain.ts";
import { RuntimeHost } from "../runtime/runtime-host.ts";
import {
  RuntimeAnnouncementDraftPort,
  type AnnouncementDraftPort,
} from "../announcements/draft-service.ts";
import { CredentialStore, readInjectedQcaPat } from "../secrets/credential-store.ts";
import {
  inspectQcaReadiness,
  type QcaReadinessReport,
} from "../qca/readiness.ts";
import { AccountError } from "../accounts/store.ts";
import { Registry, RevisionConflictError } from "../storage/registry.ts";
import { RoutineServiceError } from "../automation/routine-service.ts";
import { AgentSkillCatalogAdminError, parseAgentSkillCatalogQuery, type AgentSkillApplyInput } from "../skills/skill-catalog-admin.ts";
import { handleAccountAdminRequest } from "../accounts/admin-api.ts";
import { ensureLlmProxy, revokeLlmProxyToken, type LlmProxyHandle } from "./llm-proxy.ts";
import { createDedicatedBoundaryVerifier, createReportBoundaryVerifier } from "../executor/boundary-check.ts";
import { readExecutorPool } from "../executor/executor-pool.ts";
import { resolveLocalExecution } from "../config/local-execution.ts";
import { computeRequireDedicated, decideChannelAdmission, taskPermissionSource, decideWorkbenchAdmission, resolveWorkbenchSender } from "../accounts/personal-tools/channel-admission.ts";
import { buildExecutorModelConfig, startExecutorLinkServer, type ExecutorLinkServer } from "../executor/link-server.ts";
import type { ExecutorModelSync } from "../executor/model-sync.ts";
import { AccountHttp, AccountHttpError, accountFailure, accountJson, readAccountJson } from "../accounts/http.ts";
import { PersonalAgentResolver, personalAgentView } from "../accounts/personal-tools/agents.ts";
import { CAPABILITY_MISSING_TEXT, peerCardOf, publicCapabilitySummary, type AgentPeerCard } from "../accounts/agent-capability.ts";
import { narrowCallables, TeamResolver } from "../accounts/agent-teams.ts";
import type { CallableAgent } from "../accounts/personal-tools/agent-calls.ts";
import { delegatedCallableAgents } from "../accounts/personal-tools/delegated-callables.ts";
import { AgentCatalog } from "../accounts/agent-catalog.ts";
import { resolveWorkbenchGroupSource, resolveWorkbenchShareChoices, sharedAgentsOf, sharedChildDelegation } from "../channels/workbench/group-sharing.ts";
import { WorkbenchShareConsents } from "../channels/workbench/share-consents.ts";
import { consultConversationId } from "../accounts/personal-tools/delegated-surface.ts";
import { WorkbenchRooms } from "../channels/workbench/rooms.ts";
import { PersonalHttp } from "../accounts/personal-tools/http.ts";
import { LOGIN_LINK_REPLAY_DM, LoginLinkHttp } from "../accounts/login-link-http.ts";
import { SkillLibrary } from "../skills/skill-library.ts";
import { A2aInboundServer } from "../accounts/personal-tools/a2a-server.ts";
import { normalizeA2aTaskState } from "../accounts/personal-tools/a2a-inbox.ts";
import { PersonalToolsService, forwardPersonalExecutorLink, type PersonalBoundaryVerifier, type PersonalExecutorCallbacks, type PersonalExecutorLink } from "../accounts/personal-tools/service.ts";
import { AccountMachineDirectory } from "../accounts/machine-directory.ts";
import { ComputerHubs } from "../personal/computers/hubs.ts";
import { readAccountServer } from "../account-server/config.ts";
import { DeviceAuth } from "../account-server/devices.ts";
import { ensureDefaultAgent } from "../personal/default-agent.ts";
import { startAccountServer } from "../account-server/listener.ts";
import { Visitors } from "../account-server/visitors.ts";
import { stampPersonalRunRound } from "../app.ts";
import { bindParentLinkRunEventsSink } from "../accounts/parent-link-run-events.ts";
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import { ChannelTaskCoordinator } from "../accounts/personal-tools/channel-coordinator.ts";
import { createChannelGuestAnswer } from "../accounts/personal-tools/channel-guest.ts";
import { createChannelGuestCompletion } from "../accounts/personal-tools/channel-guest-completion.ts";
import { createPublicDraft, publicSkillGuidance } from "../agents/api/public-draft.ts";
import { createChannelStreamingPorts } from "./channel-streaming-ports.ts";
import { ConversationFollowupStore } from "../accounts/personal-tools/conversation-followups.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import { collectPlatformRooms } from "./platform-rooms.ts";
import { collectPlatformHealth, type PersonalHealthPort } from "./platform-health.ts";
import { logDroppedRepositoryBindings } from "./repository-bindings-notice.ts";
import { createSchedulesPort } from "../accounts/personal-tools/schedule-views.ts";
import { PersonalScheduleHost } from "../accounts/personal-tools/schedule-host.ts";
import { PersonalWatchHost } from "../accounts/personal-tools/watch-host.ts";
import { readTaskConnectorConfig } from "../task-connector/config.ts";
import { TaskConnectorRuntime } from "../task-connector/runtime.ts";
import { createPersonalRunPort } from "../task-connector/personal-run-port.ts";
import { createFeedbackPort } from "../task-connector/feedback-delivery.ts";
import { ConnectorHttp } from "../task-connector/http.ts";
import { createPluginConnectorResolver } from "../task-connector/plugin-connectors.ts";
import type { FactExtractorPort } from "../knowledge/fact-extractor.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import { loadTenantAgentDefinition, resolveAgentRuntimeModel, resolveDispatchModel } from "../accounts/personal-tools/agent-run.ts";
import { DreamService } from "../dream/dream-service.ts";
import { PersonalMemoryUpkeep } from "../memory/personal-upkeep.ts";
import { PersonalMemoryError } from "../knowledge/personal-memory-service.ts";
import { resolveAdmissionTeam, type TeamAdmissionDeps } from "../accounts/personal-tools/team-admission.ts";
import { migrateLegacyChannelTaskUsers, readSettings, writeSettings } from "../config/settings.ts";
import { listMcpServers, mcpToolRefLevel } from "../mcp/servers.ts";
import { mcpCredentialView } from "../mcp/credential-view.ts";
import { readSharedSkillSourceHosts } from "../config/skill-source-hosts.ts";
import { readSharedGitHosts } from "../config/git-hosts.ts";
import { readSharedSkillRoots, SkillRootError, skillRootFailure } from "../config/skill-roots.ts";
import { browseSkillRootDirectories, parseSkillRootBrowseQuery, SkillRootBrowseError } from "../skills/skill-root-browser.ts";
import { createDwsProviderRuntime } from "../accounts/personal-tools/provider-runtime.ts";
import type { PersonalTaskPolicy } from "../accounts/personal-tools/model.ts";
import { defaultPersonalTaskPolicy } from "../accounts/personal-tools/runtime-catalog.ts";
import { resolvePersonalRehearsal } from "../accounts/personal-tools/rehearsal-driver.ts";
import { tenantRegistryFile } from "../chat/directory.ts";
import { PLATFORM_CHAT_OWNER_ID, type AgentRef } from "../chat/model.ts";
import type { PersonalAgentView } from "../accounts/personal-tools/http-contract.ts";
import { peerCardOfView, type PeerCardHost } from "../accounts/personal-tools/peer-card.ts";
import { applyTenantProvisions } from "../accounts/provision-applier.ts";
import { readManagedProviderProvisions } from "../accounts/provision-connection.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import { provisionDingTalkAccount } from "../accounts/dingtalk-provisioning.ts";
import { createPersonalSharedMcp } from "../accounts/personal-tools/shared-mcp-layer.ts";
import { createPersonalSharedPlugins } from "../accounts/personal-tools/shared-plugin-layer.ts";
import { handleKnowledgeAdminRequest, type KnowledgeCatalogLister } from "../knowledge/knowledge-admin-api.ts";
import { KnowledgeProvisioner } from "../knowledge/knowledge-provisioner.ts";
import { KnowledgeEntitlementAuthority } from "../knowledge/knowledge-entitlement-authority.ts";
import { preparePersonalKnowledge } from "../knowledge/personal-knowledge.ts";
import { attachTwinInstanceKnowledgeContext, createTwinInstanceKnowledgeReader } from "../accounts/personal-tools/digital-twin/knowledge-context-host.ts";
import { createMcpHttpHandler } from "../mcp/servers-http.ts";
import { CapabilityShares } from "../accounts/capability-shares.ts";
import { KnowledgeOfferService, listOwnerKnowledge } from "../knowledge/knowledge-offers.ts";
import { KnowledgeShareService } from "../knowledge/knowledge-shares.ts";
import { KnowledgeSharesHttp } from "../knowledge/knowledge-shares-http.ts";
import { AgentExportService, listOwnKnowledgeBases } from "../agents/agent-export.ts";
import { AgentExportsHttp, createAgentExportAdminHandler } from "../agents/agent-export-http.ts";
import { createShareNotice, staffIdentitiesOf } from "../accounts/share-notice.ts";
import { installationKnowledgeRefs, pendingShareItems } from "../share-source.ts";
import { createGrantAdminHandler, GrantAccountHttp, GrantAdminService, skillGrantLevelsAt } from "../grants/http.ts";
import { GrantStore } from "../grants/store.ts";
import { GrantResolver } from "../grants/resolver.ts";
import { DEFAULT_VIVARIUM_SOURCE, VivariumMarketplace } from "../skills/vivarium-marketplace.ts";
import { AgentSkillStore, type AgentSkillPackage } from "../skills/agent-skill-store.ts";
import { SkillLibraryError } from "../skills/skill-library.ts";
import { SkillAccessConfirmationRequired } from "../skills/skill-access.ts";
import { describeSkillSource, type SkillSourceDisplay } from "../skills/skill-source-display.ts";
import { createSkillLibraryHandler, isSkillLibraryPath, isSkillLibraryUploadRequest, SKILL_UPLOAD_BODY_LIMIT } from "../skills/skill-library-http.ts";
import { SharedMcpError } from "../mcp/shared-mcp.ts";
import { McpOAuthLoopbackManager } from "../mcp/oauth-loopback.ts";
import { createMcpMountHost, type McpMountHost, type McpScopeToolsResult } from "../mcp/mount-host.ts";
import { handleKnowledgeSourcesRequest } from "../knowledge/knowledge-sources.ts";
import { handleKnowledgeVisibleRequest, listVisibleKnowledge, queryVisibleKnowledge, type KnowledgeVisibleContext } from "../knowledge/knowledge-visible-api.ts";
import { createKnowledgeProvisionIssuer, issueKnowLoomTenantToken, revokeKnowLoomTenantToken, type KnowledgeProvisionIssuer } from "../knowledge/supervise-client.ts";
import { KnowLoomTenantReconciler } from "../knowledge/tenant-reconciler.ts";
import { proxyAccountRequest } from "../accounts/gateway.ts";
import { ManagedKnowledgeDeletion } from "../knowledge/managed-deletion.ts";
import { isManagedKnowledgePath, proxyManagedKnowledgeRequest } from "../knowledge/managed-control.ts";
import { handleKbCreateRequest, isKbCreatePath } from "../knowledge/kb-create/http.ts";
import { KbCreateService, type KbCreateOptions } from "../knowledge/kb-create/service.ts";
import { DwsDingTalkCollector } from "../knowledge/kb-create/dingtalk.ts";
import { handleTelemetryRequest, versionTelemetryErrorResponse } from "../telemetry/http.ts";
import {
  PROVISIONS_STATE_FILE,
  onProvisionsWritten,
  imagegenApiKey,
  presentImagegenProvisions,
  presentProvisions,
  readProvisionsRoot,
  readProvisionsStateRoot,
  readSharedProvisionsRoot,
  withChannelProvision,
  withDefaultImagegen,
  withDefaultModel,
  withImagegenProviderProvision,
  withProviderProvision,
  withoutImagegenProviderProvision,
  withoutProviderProvision,
  withoutChannelProvision,
} from "../config/provisions.ts";
import { mutateProvisionsRoot, addSharedProviderRoot } from "../config/provision-mutations.ts";
import type { AccountWorkerPool } from "../accounts/worker-manager.ts";
import { applyAgentModelDefault } from "./agent-model-defaults.ts";
import { AgentApiHttp, isAgentBundleUpload, isGroupBlobUpload, isRunFileUpload, isRunImagesCandidate, isRunTransfer, RUN_REQUEST_MAX_BYTES } from "../agents/api/http.ts";
import { RunUploadStore } from "../accounts/personal-tools/upload-store.ts";
import { BLOB_CHUNK_MAX_BYTES } from "../groups/blobs.ts";
import { AccountEventHub } from "../agents/api/account-events.ts";
import { GroupService } from "../groups/service.ts";
import { GroupStore } from "../groups/store.ts";
import { loadEngineIdentity } from "../groups/identity.ts";
import { eventSignerOf } from "../groups/service.ts";
import { createGroupLinkHandler } from "../groups/link-server.ts";
import { createContactLinkHandler } from "../contacts/link-server.ts";
import { ContactService } from "../contacts/service.ts";
import { ContactStore } from "../contacts/store.ts";
import { AWAY_CALLER_PREFIX, AwayTeams } from "../teams/away.ts";
import { FriendDirectory } from "../friends/directory.ts";
import { FriendLink } from "../friends/link.ts";
import { TeamRelay } from "../teams/relay.ts";
import { type TeamAgentPort, TeamService } from "../teams/service.ts";
import { TeamStore } from "../teams/store.ts";
import { createP2pRelay, startLocalHttpRelay, type LocalHttpRelayHandle, type P2pRelayCore } from "../p2p/relay-server.ts";
import { encodeA2aCard, parseP2pA2aUrl, p2pA2aCardUrl } from "../p2p/a2a-card.ts";
import { P2pTransport, advertiseDirectOrigin, p2pRelayConfigFromEnv, type P2pRelayConfig } from "../p2p/transport.ts";
import { p2pOriginOf } from "../p2p/crypto.ts";
import { DingTalkBotService } from "../channels/dingtalk-bots/service.ts";
import { FriendDesk } from "../friends/desk.ts";
import { DingTalkBotStore } from "../channels/dingtalk-bots/store.ts";
import { createGroupDirectory, createGroupMemoryDirectory, createGroupMemoryPort, createGroupTurnPort } from "../groups/ports.ts";
import type { GroupDreamPorts } from "../dream/group-dream.ts";
import type { GroupGoneProbe } from "../memory/group-way-down.ts";
import { discoverProviderModels } from "./provider-discover.ts";
import { ThinkingEffortUnsupportedError } from "../runtime/thinking-profile.ts";
import { resolveEffectiveProviderPatch } from "../control/model-provider-tool.ts";
import { AgentBundleService } from "../agents/bundle/service.ts";
import { kbJobSource } from "../agents/bundle/knowledge.ts";
import { AGENT_API_PATH } from "../agents/api/contract.ts";
import { AgentApiError } from "../agents/api/contract.ts";
import type { ConsoleA2aIngress, PersonalA2aIngress } from "../personal/a2a-ingress.ts";
import { McpInboundHttp, type McpAuthResult } from "../mcp/inbound/http.ts";
import { executeControlTool, type ControlContext } from "../control/execute.ts";
import type { PlatformPort } from "../control/operator-tools.ts";
import { registryWorkbenchOpener } from "../control/installation-writes.ts";
import { executeTenantTool } from "../control/tenant-tools.ts";
import { createTenantToolClient } from "../control/tenant-client.ts";
import { listTenantModelChoices, listTenantModels, withReasoningProfiles } from "../mcp/inbound/models.ts";
import { detectHostAcpModels, isAcpModelId, type HostAcpLookupOptions } from "../personal/acp-models.ts";
import { McpToolError, parseAgentRef, toolError, type McpPrincipal, type ToolOutcome } from "../control/catalog.ts";
import { MCP_INBOUND_PATH, MCP_MAX_REQUEST_BYTES, TENANT_AGENT_TOOLS } from "../control/catalog.ts";
import type { SelfRestoreAgent, SelfUpdateAgent } from "../accounts/personal-tools/self-config.ts";
import { SELF_CONFIG_KEYS } from "../accounts/personal-tools/self-protocol.ts";
import type { InvokeAgentSkills } from "../accounts/personal-tools/self-skills.ts";
import { ASSISTANT_FIELDS, confirmationKeys, mcpServerChangeItems } from "./agent-change.ts";
import { ASSISTANT_MAX_HISTORY, ASSISTANT_MAX_TEXT } from "./agent-assistant.ts";
import { RuntimeAgentAssistantPort, type AgentAssistantPort } from "./agent-assistant-port.ts";
import { hostSkillsRoute } from "./host-skills-route.ts";
import { HOST_SKILLS_BODY_LIMIT } from "../skills/workspace-upload-limits.ts";
import { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { workspaceSandboxState } from "../workspaces/write-isolation.ts";
import {
  AdminKnowledgeSourceError,
  AdminAssistantFieldError,
  AdminAssistantUnavailableError,
  AdminConfirmationRequiredError,
  AdminMcpServerError,
  AdminReadOnlyAgentError,
  AdminRevisionConflictError,
  AdminSharedMcpConfirmationError,
  AdminService,
  AdminTeamError,
  AdminFeatureDisabledError,
  AdminAgentDeleteError,
  type RuntimeConfigDispatch,
} from "./admin-service.ts";
import {
  CONSOLE_CSS,
  CONSOLE_HTML,
  CONSOLE_JS,
} from "./console-assets.ts";

/** The peer address of an in-flight request, for the login-link used_ip record (informational only). */
const requestAddresses = new WeakMap<Request, string>();
/** Whether an A2A key still opens this Agent: a grant (a2a-tool-grants.ts) never outlives the key it was given to. */
const a2aKeyLive = (key: { agentRef: string; expiresAt: number; revokedAt: number | null } | null, userId: string, agentId: string): boolean =>
  key !== null && key.revokedAt === null && key.expiresAt > Date.now() && key.agentRef === `${userId}/${agentId}`;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_BODY_BYTES = 128 * 1024;
const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

/** Host-internal call into one Agent's owner worker (the gateway's transport; the parent never opens the tenant registry). */
/** `timeoutMs`: the default 30 s suits a definition write; host_skills.install may clone or download a source first. */
function workerAgentCall(workers: AccountWorkerPool, method: "PATCH" | "POST", suffix: string, timeoutMs = 30_000) {
  return async (ownerAccountId: string, agentId: string, body: unknown): Promise<{ status: number; body: unknown }> => {
    const worker = await workers.ensure(ownerAccountId);
    const target = new URL(worker.origin);
    if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.port === "" ||
        target.username !== "" || target.password !== "" || target.pathname !== "/" || target.search !== "" || target.hash !== "") {
      throw new Error("worker_origin_invalid");
    }
    target.pathname = `/api/admin/v1/agents/${encodeURIComponent(agentId)}${suffix}`;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await fetch(target, {
        method,
        headers: { authorization: `Bearer ${worker.token}`, origin: worker.origin, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body), signal: abort.signal, redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); return { status: 502, body: null }; }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (reader !== undefined) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > 1_048_576) { await reader.cancel(); return { status: 502, body: null }; }
        chunks.push(item.value);
      }
      let parsed: unknown = null;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* non-JSON body */ }
      return { status: response.status, body: parsed };
    } finally { clearTimeout(timer); }
  };
}
/** `written`: told after a worker call answered 2xx without being a dry run (the account event stream compares what changed itself; this only says when to look). */
function workerAgentUpdater(workers: AccountWorkerPool, written: () => void = () => {}): SelfUpdateAgent {
  const call = workerAgentCall(workers, "POST", "/self-apply");
  return async (ownerAccountId, agentId, body) => {
    const result = await call(ownerAccountId, agentId, body);
    if (!body.dryRun && result.status >= 200 && result.status < 300) { try { written(); } catch { /* a hint */ } }
    return result;
  };
}
function workerAgentRestorer(workers: AccountWorkerPool, written: () => void = () => {}): SelfRestoreAgent {
  const call = workerAgentCall(workers, "POST", "/restore");
  return async (ownerAccountId, agentId, body) => {
    const result = await call(ownerAccountId, agentId, body);
    if (result.status >= 200 && result.status < 300) { try { written(); } catch { /* a hint */ } }
    return result;
  };
}
/** Longer than the 75 s archive download bound, so a slow source is reported by the worker instead of cut off here. */
const HOST_SKILLS_WORKER_TIMEOUT_MS = 150_000;
function workerAgentSkills(workers: AccountWorkerPool, written: () => void = () => {}): InvokeAgentSkills {
  const call = workerAgentCall(workers, "POST", "/host-skills", HOST_SKILLS_WORKER_TIMEOUT_MS);
  return async (ownerAccountId, agentId, body) => {
    const result = await call(ownerAccountId, agentId, body);
    if (result.status >= 200 && result.status < 300) { try { written(); } catch { /* a hint */ } }
    return result;
  };
}
const teamAcknowledgedSchema = z.array(z.string().min(1).max(200)).max(20).default([]);
const teamCreateBodySchema = agentTeamCreateObjectSchema.extend({ acknowledged: teamAcknowledgedSchema }).strict();
const teamDeleteSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
const teamPatchSchema = agentTeamCreateObjectSchema.partial().extend({
  expectedRevision: z.number().int().positive(),
  acknowledged: teamAcknowledgedSchema,
  // A partial policy tightens only the named fields (the registry merges it over the stored one).
  policy: agentTeamPolicyPatchSchema.optional(),
}).strict();
const agentPatchSchema = agentCreateObjectSchema.partial().extend({
  expectedRevision: z.number().int().positive(),
  /** Confirmation keys for widening changes made over HTTP (currently `mcpServers+:<id>`). */
  acknowledged: z.array(z.string().max(500)).max(200).optional(),
}).strict();
/** Mounting a new MCP server on an Agent needs the caller to name it (`mcpServers+:<id>`); removals are free. */
function mcpAckRequired(before: readonly string[], after: readonly string[] | undefined, acknowledged: readonly string[] | undefined): Response | null {
  if (after === undefined) return null;
  const missing = confirmationKeys(mcpServerChangeItems(before, after)).filter(key => !(acknowledged ?? []).includes(key));
  return missing.length === 0 ? null : jsonResponse(409, {
    code: "confirmation_required",
    message: "Mounting an MCP server on this Agent needs explicit confirmation.",
    changes: missing,
  });
}
const assistantApplySchema = z.object({
  expectedRevision: z.number().int().positive(),
  patch: z.record(z.string(), z.unknown()).refine(value => Object.keys(value).length > 0, "patch must not be empty"),
  acknowledged: z.array(z.string().max(500)).max(200).default([]),
  source: z.enum(["assistant", "restore"]),
  restoredFrom: z.number().int().positive().optional(),
}).strict();
/**
 * Host-internal write of an Agent's own configuration from a personal run (parent -> owner worker). Same classification
 * and acknowledgement rules as the assistant apply; audited with source "self" and the approving user as actor.
 */
const selfApplySchema = z.object({
  expectedRevision: z.number().int().positive(),
  patch: z.record(z.string(), z.unknown()).refine(value => Object.keys(value).length > 0, "patch must not be empty"),
  acknowledged: z.array(z.string().max(500)).max(200).default([]),
  actor: z.string().min(1).max(200),
  dryRun: z.boolean().default(false),
}).strict();
const SELF_APPLY_FIELDS: readonly string[] = [...SELF_CONFIG_KEYS, "skills", "workspaceDirectories"];
const assistantMessageSchema = z.object({
  expectedRevision: z.number().int().positive(),
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    text: z.string().max(ASSISTANT_MAX_TEXT),
  }).strict()).max(ASSISTANT_MAX_HISTORY).default([]),
  message: z.string().trim().min(1).max(ASSISTANT_MAX_TEXT),
}).strict();
const agentRestoreSchema = z.object({
  revision: z.number().int().positive(),
  expectedRevision: z.number().int().positive(),
  acknowledged: z.array(z.string().max(500)).max(200).default([]),
}).strict();
const channelCreateSchema = z.object({
  provider: z.enum(["dingtalk", "feishu", "workbench", "pzone"]).default("dingtalk"),
  displayName: z.string().trim().min(1).max(200),
  clientId: z.string().trim().max(500).default(""),
  // Feishu apps carry no robot code; AdminService defaults it to the App ID.
  robotCode: z.string().trim().max(500).default(""),
  clientSecret: z.string().trim().max(4_096).default(""),
}).strict();
const channelPatchSchema = z.object({
  expectedRevision: z.number().int().positive(),
  displayName: z.string().trim().min(1).max(200).optional(),
  clientId: z.string().trim().min(1).max(500).optional(),
  robotCode: z.string().trim().min(1).max(500).optional(),
  clientSecret: z.string().max(4_096).optional(),
  streamingCardTemplateId: z.string().trim().min(1).max(500).nullable(),
  codingCardTemplateId: z.string().trim().min(1).max(500).nullable(),
  streamingCardContentKey: z.string().trim().min(1).max(100),
  reactionEmoji: z.string().trim().min(1).max(64).nullable(),
}).strict();
const channelDefaultAgentSchema = z.object({
  expectedRevision: z.number().int().positive(),
  defaultAgentId: z.string().uuid().nullable(),
}).strict();
const testSendSchema = z.object({
  expectedRevision: z.number().int().positive(),
  expectedSecretGeneration: z.number().int().positive(),
}).strict();
const channelSmokeSchema = testSendSchema.extend({
  conversationId: z.string().trim().min(1).max(512).nullable().default(null),
  userId: z.string().trim().min(1).max(512).nullable().default(null),
}).strict();
const settingsPatchSchema = z.object({
  webAccessEnabled: z.boolean().optional(),
  knowloomMcpUrl: z.string().trim().max(2_000).optional(),
  codingBriefTimeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  codingBriefSettlementMarginMs: z.number().int().min(0).max(60_000).optional(),
  maxConcurrentInbox: z.number().int().min(1).max(32).optional(),
  workspaceWriteWithoutSandbox: z.boolean().optional(),
  // Partial: only the named field changes; null removes the per-corporation cap.
  dingtalkAutoProvision: z.object({
    enabled: z.boolean().optional(),
    maxAccountsPerCorp: z.number().int().min(1).max(1_000_000).nullable().optional(),
  }).strict().optional(),
  // Partial: only the named limit changes; the ceilings are AGENT_CALL_LIMITS.
  agentCallLimits: z.object({
    maxChildrenPerTask: z.number().int().min(1).max(12).optional(),
    maxDepth: z.number().int().min(1).max(4).optional(),
  }).strict().optional(),
  // R7 (operator only): partial; read at process start, so a restart applies it.
  isolation: z.object({
    mode: z.enum(["shared_host", "dedicated_executors"]).optional(),
    localExecution: z.enum(["allowed", "disabled"]).optional(),
  }).strict().optional(),
  // Replaces the whole list; path rules are enforced by writeSettings (fixed error codes + row index).
  skillRoots: z.array(z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/u),
    label: z.string().trim().min(1).max(60),
    path: z.string().min(1).max(1_024),
  }).strict()).max(16).optional(),
  // Operator-only (root process): account ids allowed to use the voxloom_operator tools; replaces the whole list.
  operatorAccounts: z.array(z.string().min(1).max(128)).max(64).optional(),
  // Operator-only platform whitelist of Skill link hosts (normalized and validated by writeSettings).
  skillSourceHosts: z.array(z.string().max(253)).max(32).optional(),
  // R12 (operator only): hosts a run's shell may clone from / push to, and the repository cache limits.
  gitHosts: z.array(z.string().max(253)).max(32).optional(),
  repoCache: z.object({
    maxBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    maxAgeDays: z.number().int().min(0).max(36_500).optional(),
  }).strict().optional(),
  // The bundled Open Artifacts skill (default on); read on every run, so a patch applies without a restart.
  openArtifacts: z.object({
    enabled: z.boolean().optional(),
  }).strict().optional(),
}).strict();
const integrationsPatchSchema = z.object({
  qcaEndpoint: z.string().trim().max(2_000).optional(),
  qcaToken: z.string().max(8192).optional(),
  exaApiKey: z.string().max(8192).optional(),
  braveApiKey: z.string().max(8192).optional(),
}).strict();
const provisionProviderSchema = z.object({
  revision: z.number().int().nonnegative().optional(),
  providerId: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(200),
  baseUrl: z.string().trim().max(2_000).default(""),
  apiKey: z.string().max(8192).optional(),
  apiFormat: z.enum(["openai", "openai-responses", "anthropic"]).default("openai"),
  models: z.array(z.string().trim().min(1).max(200)).max(128).default([]),
  sharedModels: z.array(z.string().trim().min(1).max(200)).max(128).optional(),
}).strict();

const provisionShareSchema = z.object({
  revision: z.number().int().nonnegative().optional(),
  models: z.array(z.string().trim().min(1).max(200)).max(128).default([]),
}).strict();
const provisionChannelSchema = z.object({
  key: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(200),
  clientId: z.string().trim().min(1).max(500),
  robotCode: z.string().trim().min(1).max(500),
  clientSecret: z.string().max(4_096).optional(),
}).strict();
const knowloomQuerySchema = z.object({
  question: z.string().trim().min(1).max(4_000),
  kb: z.string().trim().min(1).max(512),
  mode: z.enum(["fast", "deep", "research"]).optional(),
  topK: z.number().int().min(1).max(50).optional(),
  retrievalOnly: z.boolean().optional(),
}).strict();
const providerUpsertSchema = z.object({
  label: z.string().trim().max(200).default(""),
  baseUrl: z.string().trim().max(2_000).default(""),
  apiKey: z.string().max(4_096).default(""),
  apiFormat: z.enum(["openai", "openai-responses", "anthropic"]).default("openai"),
}).strict();
const modelUpsertSchema = z.object({
  providerId: z.string().trim().min(1).max(128),
  upstreamModel: z.string().trim().min(1).max(500),
  label: z.string().trim().max(200).default(""),
  apiFormat: z.enum(["openai", "openai-responses", "anthropic"]).optional(),
  capabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
}).strict();
const providerImportSchema = z.object({
  refresh: z.boolean().default(false),
  syncToken: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  deleteModelIds: z.array(z.string().trim().min(1).max(200)).max(4096)
    .refine(items => new Set(items).size === items.length, "Model IDs must be unique").optional(),
}).strict().refine(value => (value.syncToken === undefined) === (value.deleteModelIds === undefined), "Sync token and deletion choices must be supplied together");
const dreamTimeOverrideFieldSchema = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|none)$/u)
  .nullable();
const bindSchema = z.object({
  connectionId: z.string().min(1).max(512),
  conversationId: z.string().min(1).max(512),
  agentId: z.string().uuid(),
  agentRevisionPolicy: z.enum(["follow_latest", "pinned"]),
  pinnedAgentRevision: z.number().int().positive().nullable(),
  dreamTimeOverride: dreamTimeOverrideFieldSchema.default(null),
  expectedRevision: z.number().int().positive().nullable(),
}).strict();
const rebindSchema = z.object({
  expectedRevision: z.number().int().positive(),
  agentId: z.string().uuid(),
  agentRevisionPolicy: z.enum(["follow_latest", "pinned"]),
  pinnedAgentRevision: z.number().int().positive().nullable(),
  dreamTimeOverride: dreamTimeOverrideFieldSchema.optional(),
}).strict();
const revisionSchema = z.object({
  expectedRevision: z.number().int().positive(),
}).strict();
// Calendar normalization (including IANA/DST rules) belongs to RoutineService.
const routineTimezone = z.string().trim().min(1).max(100).optional();
const routineScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), at: z.string().min(1).max(100), timezone: routineTimezone }).strict(),
  z.object({ kind: z.literal("interval"), everySeconds: z.number().int().min(60).max(365 * 86400), startAt: z.string().min(1).max(100).optional(), timezone: routineTimezone }).strict(),
  z.object({ kind: z.literal("daily"), time: z.string().regex(/^\d{2}:\d{2}$/u), timezone: routineTimezone }).strict(),
  z.object({ kind: z.literal("weekly"), time: z.string().regex(/^\d{2}:\d{2}$/u), daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7), timezone: routineTimezone }).strict(),
]);
const routineDeliverySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("conversation"), installationId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("robot"), robotId: z.string().uuid() }).strict(),
]);
const scheduledRoutineSchema = z.object({
  displayName: z.string().trim().min(1).max(120),
  agentId: z.string().uuid(),
  message: z.string().trim().min(1).max(4000),
  schedule: routineScheduleSchema,
  delivery: routineDeliverySchema,
  workspaceWrite: z.boolean().optional(),
}).strict();
const scheduledRoutineCreateSchema = scheduledRoutineSchema.extend({ expectedNextRunAt: z.number().int().nonnegative() }).strict();
const scheduledRoutinePatchSchema = scheduledRoutineSchema.partial().extend({ expectedRevision: z.number().int().positive(), expectedNextRunAt: z.number().int().nonnegative().optional() }).strict().refine(value => value.schedule === undefined || value.expectedNextRunAt !== undefined, { message: "Schedule changes require a previewed next occurrence." });
const routinePreviewSchema = z.object({ schedule: routineScheduleSchema }).strict();
const routineHistoryQuerySchema = z.object({
  limit: z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().min(1).max(100)).default("25"),
  offset: z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().min(0).max(1_000_000)).default("0"),
}).strict();
const taskAttemptActionSchema = revisionSchema.extend({
  expectedAttemptId: z.string().trim().min(1).max(1_024),
  expectedAttemptRevision: z.number().int().positive(),
}).strict();
const knowledgeImportSchema = z.object({
  releaseDir: z.string().trim().min(1).max(4_096),
  label: z.string().trim().min(1).max(200),
}).strict();
const candidatePatchSchema = z.object({
  expectedRevision: z.number().int().positive(),
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(64_000),
}).strict();
const announcementCommandSchema = z.string().trim().min(1).max(500);
const announcementDraftSchema = z.object({
  commandId: announcementCommandSchema,
  agentId: z.string().uuid(),
  installationIds: z.array(z.string().uuid()).min(1).max(100).optional(),
  targets: z.array(z.string().regex(/^(installation|robot):[0-9a-f-]{36}$/u)).min(1).max(100).optional(),
  prompt: z.string().trim().min(1).max(64_000),
}).strict().refine((value) => value.installationIds !== undefined || value.targets !== undefined, {
  message: "installationIds or targets is required",
});
const robotNameSchema = z.string().trim().min(1).max(100);
const robotAliasesSchema = z.array(z.string().trim().min(1).max(100)).max(10);
const robotCreateSchema = z.object({
  displayName: robotNameSchema,
  aliases: robotAliasesSchema.optional(),
  securityMode: z.enum(["sign", "keyword"]),
  accessToken: z.string().trim().min(1).max(2_000),
  secret: z.string().trim().min(1).max(500).optional(),
  keyword: z.string().trim().min(1).max(100).optional(),
  ratePerMinute: z.number().int().min(1).max(19).optional(),
}).strict();
const robotRotateSchema = z.object({
  expectedRevision: z.number().int().positive(),
  securityMode: z.enum(["sign", "keyword"]).optional(),
  accessToken: z.string().trim().min(1).max(2_000),
  secret: z.string().trim().min(1).max(500).optional(),
  keyword: z.string().trim().min(1).max(100).optional(),
}).strict();
const robotPatchSchema = z.object({
  expectedRevision: z.number().int().positive(),
  displayName: robotNameSchema.optional(),
  aliases: robotAliasesSchema.optional(),
  enabled: z.boolean().optional(),
  ratePerMinute: z.number().int().min(1).max(19).optional(),
}).strict();
const robotBindSchema = z.object({
  agentId: z.string().uuid(),
  robotId: z.string().uuid(),
  confirmMode: z.enum(["intent", "always"]).optional(),
  requesterHourlyQuota: z.number().int().min(1).max(1_000).optional(),
  dailyCap: z.number().int().min(1).max(10_000).optional(),
}).strict();
const robotBindingPatchSchema = z.object({
  expectedRevision: z.number().int().positive(),
  enabled: z.boolean().optional(),
  confirmMode: z.enum(["intent", "always"]).optional(),
  requesterHourlyQuota: z.number().int().min(1).max(1_000).optional(),
  dailyCap: z.number().int().min(1).max(10_000).optional(),
}).strict();
const announcementEditSchema = z.object({
  commandId: announcementCommandSchema,
  expectedRevision: z.number().int().positive(),
  body: z.string().trim().min(1).max(64_000),
}).strict();
const announcementConfirmSchema = z.object({
  commandId: announcementCommandSchema,
  expectedRevision: z.number().int().positive(),
}).strict();
const announcementRetrySchema = z.object({
  commandId: announcementCommandSchema,
}).strict();

/** Drops keys zod left undefined so exactOptionalPropertyTypes callers accept them. */
function stripUndefined<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

export interface ExecutorWork { liveRuns: number }

export interface AdminConsoleHost {
  origin: string;
  openUrl: string;
  token: string;
  /** Whether the shared executor link currently has a live executor connected (false when none is configured). */
  executorLive(): boolean;
  /** Whether this account is a visitor of somebody's own voxloom (`account-server/visitors.ts`). */
  visitor(accountId: string): boolean;
  /**
   * What the shared executor process is doing for this host right now: the runs it holds (they end if the process is replaced). A task
   * parked on a question is not counted: the executor released its Runtime run into its park file, which survives a replacement.
   */
  executorWork(): ExecutorWork;
  /** Whether this host runs the personal-memory upkeep (nightly Dream, hourly hygiene): `voxloom up` with feature `personal-memory` only. */
  memoryUpkeepActive(): boolean;
  stop(): Promise<void>;
}

/** Test seams of the personal-memory upkeep; production passes `memoryUpkeep: true`. */
export interface MemoryUpkeepSeams {
  pollMs?: number;
  maintenanceMs?: number;
  now?: () => number;
  /** Replaces the model runtime a Dream runs on (default: this host's lazily started Runtime). */
  runtime?: import("../dream/dream-service.ts").DreamRuntimePort;
}

// The console is a loopback single-user surface; a stable token persisted
// with 0600 permissions lets the printed URL stay bookmarkable across
// restarts instead of minting a new secret every launch.
function persistentConsoleToken(root: string): string {
  const path = join(root, "console-token");
  if (existsSync(path)) {
    const stored = readFileSync(path, "utf8").trim();
    if (/^[a-f0-9]{32,}$/u.test(stored)) return stored;
  }
  const minted = crypto.randomUUID().replaceAll("-", "");
  writeFileSync(path, `${minted}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
  return minted;
}


export async function startAdminConsole(options: {
  paths: VoxLoomPaths;
  hostname?: string;
  port?: number;
  token?: string;
  publicOrigin?: string;
  accountWorker?: boolean;
  accountWorkers?: AccountWorkerPool;
  /** Root knowledge issuer; tests may supply the same real issuer as their provisioner. */
  knowledgeIssuer?: KnowledgeProvisionIssuer;
  /** Root only: overrides for the one-click knowledge base job service (DingTalk collector, tests). */
  kbCreate?: Partial<Omit<KbCreateOptions, "dataRoot">>;
  /** Explicit trusted host policy; Agent publication/access alone never grants personal actions. */
  personalTaskPolicy?: (userId: string, agent: AgentRef) => PersonalTaskPolicy | null;
  /**
   * Rehearsal mode (演练模式) for personal tasks, read once at startup. When absent, `VOXLOOM_PERSONAL_REHEARSAL=1` in the
   * environment turns it on; any other non-empty value is refused with a fixed warning and ignored.
   */
  personalRehearsal?: boolean;
  // Test seam: replaces the lazy in-process Runtime used for the
  // runtime.config.* model configuration face.
  runtimeConfig?: RuntimeConfigDispatch;
  // Test seam: replaces the QCA platform call behind /qca/catalog.
  qcaReadiness?: () => Promise<QcaReadinessReport>;
  announcementDraft?: AnnouncementDraftPort;
  // Test seam: replaces the Runtime completion behind the Agent configuration assistant; null leaves it unavailable.
  agentAssistant?: AgentAssistantPort | null;
  /**
   * Agent executor link for personal tasks (env fallbacks in {@link resolveExecutorConfig}). Missing or refused
   * configuration, or no live executor, makes personal tasks `unavailable`; they never run in this process.
   */
  executor?: ExecutorConsoleOptions;
  /** `voxloom up`: the owner's computers, over its own socket. Without it an account server (`control/server.json`) makes a list per account. */
  computers?: ComputerHubs;
  /**
   * `voxloom up` (personal mode) only: `"closed"` makes `POST /api/auth/v1/register` refuse with `registration_closed`, so the
   * single-owner premise cannot change while a same-user executor runs. Default (absent) leaves registration as it is.
   */
  registration?: "closed";
  /**
   * `voxloom up` (personal mode) only: run the nightly personal Dream and the hourly memory hygiene that `serve` gives personal stores
   * (feature `personal-memory`; personal stores only, no groups or digests). Plain `voxloom console` leaves it off: it can run beside
   * `serve` on the same data directory. The Runtime is not started for it until a Dream is actually due. An object carries test seams.
   */
  memoryUpkeep?: true | MemoryUpkeepSeams;
  a2aIngress?: ConsoleA2aIngress;
  sshA2aIngress?: PersonalA2aIngress & { ownerId: string };
  /** `voxloom up` only: the one person this voxloom belongs to, who may connect it to an account server's friends (`friendLink`). */
  personalOwnerId?: string;
  /** C3: optional self-hosted P2P relay configuration (defaults to VOXLOOM_P2P_RELAY_URL env). */
  p2pRelay?: P2pRelayConfig;
  /** Built-in plain-HTTP P2P relay fallback when no fixed external relay or account-server relay is configured. */
  localP2pRelay?: { enabled: boolean; port?: number; advertisedHost?: string };
  /** Personal `voxloom up` host-environment mode (`host` vs `isolated`) and read-only `PATH` detected host CLIs. */
  hostEnvironment?: import("../personal/host-tools-probe.ts").HostEnvironmentInfo;
  dwsGateHostEnv?: Readonly<Record<string, string | undefined>>;
  nativeDws?: import("../personal/native-dws-pin.ts").PersonalDwsPin;
  /** Serve the built-in browser Console/Workbench Web UI (`false` via `--no-web-ui` or `VOXLOOM_NO_WEB_UI=1`). */
  serveWebUi?: boolean;
  /**
   * TEST ONLY. Runs personal tasks in an in-process RuntimeHost started by the caller (the production path is the
   * executor link above). The callback receives the service's host ports so the caller can start the Runtime; the
   * console never passes this option.
   */
  personalInProcessFactory?: (host: import("../accounts/personal-tools/service.ts").PersonalHostOptions) => Promise<import("../accounts/personal-tools/service.ts").PersonalRuntimePort>;
}): Promise<AdminConsoleHost> {
  const hostname = options.hostname ?? "127.0.0.1";
  const loopback = LOOPBACK_HOSTS.has(hostname);
  let publicOrigin: string | null = null;
  if (options.publicOrigin !== undefined) {
    const parsed = new URL(options.publicOrigin);
    if (!['http:', 'https:'].includes(parsed.protocol) ||
        (options.publicOrigin !== parsed.origin && options.publicOrigin !== `${parsed.origin}/`) ||
        parsed.hostname.includes('*') || ['0.0.0.0', '[::]'].includes(parsed.hostname)) {
      throw new Error("Console public origin must be a canonical HTTP(S) origin.");
    }
    publicOrigin = parsed.origin;
  }
  if (!loopback) {
    console.error(
      `warning: administration console is binding to non-loopback host ${hostname}; ` +
        "account sign-in requires an explicit public origin",
    );
  }
  // Only the root process is a server for other computers; an account worker's data directory is not one.
  const accountServer = options.accountWorker === true ? null : readAccountServer(options.paths.root);
  const accountServerOrigin = accountServer?.publicOrigin ?? null;
  const visitors = new Visitors(options.paths.root);
  const computers = options.computers ?? (accountServerOrigin === null ? null : new ComputerHubs({ root: options.paths.root, log: text => console.warn(`VoxLoom computers: ${text}`) }));
  const port = options.port ?? 47_821;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error("administration console port is invalid");
  }
  mkdirSync(options.paths.root, { recursive: true, mode: 0o700 });
  const token = options.token ?? (options.accountWorker === true
    ? crypto.randomUUID().replaceAll("-", "")
    : persistentConsoleToken(options.paths.root));
  if (token.length < 16) throw new Error("administration console token is invalid");
  const registry = Registry.open(options.paths.registryDb);
  let teamService: TeamService | null = null;
  let friendRelay: P2pRelayCore | null = null;
  const isVisitor = (userId: string): boolean => { const user = registry.accounts().getUser(userId); return user !== null && visitors.has(user.username); };
  // R7: legacy `channelTaskUsers` become task-permission rows once, then the key is dropped (idempotent).
  try { migrateLegacyChannelTaskUsers(options.paths, registry.accounts()); } catch (error) { console.warn("VoxLoom channel_task_users_migration_failed", error instanceof Error ? error.message : error); }
  // R12: repository bindings are gone; say once (marker row in the audit table) which conversations used to have one.
  try { logDroppedRepositoryBindings(registry); } catch { /* the notice is also computed read-only for the 需要处理 page */ }
  const workspaces = new WorkspaceManager(options.paths.workspacesDir);
  const credentials = CredentialStore.open(options.paths.credentialsFile);
  // Board task archives live under the account data root and are written only by
  // the execution worker; the Console read path gets the same store as a reader.
  // The redaction set is read live — at run start and on every appended event —
  // so a credential created or rotated after boot is still masked in bytes that
  // are retained and exportable.
  const opsRunLogRoot = join(realpathSync(options.paths.root), "run-logs");
  mkdirSync(opsRunLogRoot, { recursive: true, mode: 0o700 });
  const opsRunLogs = new RunLogStore({
    // The store refuses symlinked path components; resolve the account root the
    // same way the archive tests do so temp-dir hosts stay usable.
    accountDataRoot: opsRunLogRoot,
    knownSecrets: (): readonly string[] => opsKnownSecretValues(registry, credentials),
  });
  // ONE host-level facade routes Runtime's per-call authority/credential/log
  // requests to the ports registered for the presented task identity.
  const opsServices = new OpsRuntimeServices({ knownSecrets: () => opsKnownSecretValues(registry, credentials) });
  // Model configuration dispatches ride one lazily started in-process
  // Runtime; a queue serializes calls because the host is a singleton.
  let runtimeHost: RuntimeHost | null = null;
  let opsWorker: OpsTaskWorker | null = null;
  let runtimeQueue: Promise<unknown> = Promise.resolve();
  let runtimeStart: Promise<RuntimeHost> | null = null;
  // The console's own Runtime serves the completions made on this side (group Dream, memory extraction): it must know the models the executor knows, now and after every change.
  const syncRuntimeModels = async (): Promise<void> => { if (options.accountWorker !== true) { try { await syncUnmanagedRuntimeModels(options.paths.root); } catch (error) { console.warn(`VoxLoom could not project the models into the console Runtime: ${error instanceof Error ? error.message : String(error)}`); } } };
  const stopModelWatch = options.accountWorker === true ? () => {} : onProvisionsWritten(() => { void syncRuntimeModels(); });
  const startRuntime = async (): Promise<RuntimeHost> => {
    if (runtimeHost === null) {
      await syncRuntimeModels();
      runtimeHost = await RuntimeHost.start({
        rootProcessRole:"console",
        gitCredentialPolicy: true,
        paths: options.paths,
        sessionStore: registry,
        workspaces,
        remoteExecution: opsServices,
        remoteExecutionBackend: opsServices,
        localExecutionDisabled: resolveLocalExecution(options.paths, process.env).disabled,
      });
      const host = runtimeHost;
      // The board task worker belongs to the ops feature; the Runtime host itself stays up for config dispatch.
      if (featureEnabled("ops")) {
      opsWorker = new OpsTaskWorker({
        registry,
        credentials,
        paths: options.paths,
        operatorId: OPS_CONSOLE_OPERATOR,
        dispatch: { dispatch: (method, params, dispatchOptions) => host.dispatchOps(method, params ?? {}, dispatchOptions) },
        services: opsServices,
        logStore: opsRunLogs,
        resolver: new TargetConnectionResolver({ registry: registry.executionTargets(), credentials, paths: options.paths }),
        onError: (error, taskId) => {
          console.warn(`VoxLoom board task ${taskId} reported ${error instanceof Error ? error.message : String(error)}`);
        },
      });
      opsWorker.start();
      }
    }
    return runtimeHost;
  };
  // Concurrent callers (config dispatch, personal tasks) must share one start: the host is a singleton.
  let manualDream: DreamService | null = null;
  /** Group chat G3: what the Dream stage and the way-down sweeper need from the group service (set once it exists). */
  let groupDreamPorts: Omit<GroupDreamPorts, "now"> | null = null;
  let groupGoneProbe: GroupGoneProbe | null = null;
  const ensureRuntime = (): Promise<RuntimeHost> => runtimeStart ??= startRuntime().catch((error) => { runtimeStart = null; throw error; });
  const factExtractorPort: FactExtractorPort = {
    complete: async input => await (await ensureRuntime()).completePrompt({
      requestId: `memory-extract:${crypto.randomUUID()}`,
      telemetry: { source: "unknown", correlationId: "memory-extract" },
      modelId: resolveAgentRuntimeModel(options.paths, { agentId: "memory-extract", ...(input.ownerAccountId === "" ? {} : { ownerAccountId: input.ownerAccountId }) }, input.modelId ?? PLATFORM_DEFAULT_MODEL_ID),
      systemPrompt: input.system, message: input.user, signal: input.signal,
    }),
  };
  /** Pure-text Dream completion on the Agent's memory model (no coding session, no agent skills, no knowledge bases). */
  const dreamComplete = async (input: { system: string; user: string; modelId: string; key: string }): Promise<string> =>
    await (await ensureRuntime()).completePrompt({
      requestId: `dream:${crypto.randomUUID()}`, telemetry: { source: "unknown", correlationId: `dream:${input.key}` },
      modelId: input.modelId, systemPrompt: input.system, message: input.user, signal: AbortSignal.timeout(120_000),
    });
  const closeRuntime = async (): Promise<void> => {
    stopModelWatch();
    await runtimeStart?.catch(() => undefined);
    if (opsWorker !== null) await opsWorker.stop();
    opsWorker = null;
    if (runtimeHost !== null) await runtimeHost.close();
  };
  const runtimeConfig: RuntimeConfigDispatch =
    options.runtimeConfig ??
    ((method, params) => {
      const dispatch = async () => {
        return await (await ensureRuntime()).config(method, params ?? {});
      };
      const result = runtimeQueue.then(dispatch, dispatch);
      runtimeQueue = result.catch(() => undefined);
      return result;
    });
  // R6-1: the DM that tells a source account a group wants to use its identity for writes (or that a confirmation lapsed). The coordinator
  // is created later in this function; the closure reads it at send time.
  const shareNotice = options.accountWorker === true ? undefined : createShareNotice({
    conversationName: (installation) => registry.getDiscovered(installation.connectionId, installation.conversationId)?.displayName ?? installation.conversationId,
    identities: (accountId) => staffIdentitiesOf(registry.accounts().dingtalkBindings(), accountId),
    notify: (identity, dedupeKey, text) => channelCoordinator?.notifyIdentity(identity, dedupeKey, text) ?? false,
    loginLink: (accountId, identity) => {
      if (publicOrigin === null) return null;
      const issued = registry.accounts().issueLoginLink({ userId: accountId, purpose: "login", identity });
      return `${publicOrigin}/login/link/${issued.token}`;
    },
  });
  const knowledgeOffers = options.accountWorker === true ? null : new KnowledgeOfferService({ registry, listOwnKbs: owner => listOwnerKnowledge(options.paths, owner) });
  const agentAssistant = options.agentAssistant === null ? null : options.agentAssistant ?? new RuntimeAgentAssistantPort({
    completePrompt: async (input) => await (await ensureRuntime()).completePrompt(input),
  });
  // K1/K2: the knowledge-share service is built below (it needs this registry's root paths), so the sharing port reaches it by reference.
  const knowledgeSharesRef: { current: KnowledgeShareService | null } = { current: null };
  const admin = new AdminService({
    registry,
    workspaces,
    credentials,
    paths: options.paths,
    ...(shareNotice === undefined ? {} : { shareNotice }),
    ...(options.accountWorker === true && process.env.VOXLOOM_ACCOUNT_ID ? { ownerAccountId: process.env.VOXLOOM_ACCOUNT_ID } : {}),
    skillCatalogAccountWorker: options.accountWorker === true,
    // The MCP HTTP handler and the mount host both read options.paths/credentials (the tenant root inside a worker), so the
    // platform owner id selects exactly that scope in either process.
    sharedMcpTools: {
      ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID,
      list: (owner) => mcpMount.list(owner),
      tools: (owner, serverId) => mcpMount.tools(owner, serverId),
    },
    // Platform host only: sharing sources are accounts; a worker can name only itself.
    ...(options.accountWorker === true ? {} : {
      groupSharing: {
        accountEnabled: (id: string) => registry.accounts().getUser(id)?.enabled === true,
        displayName: (id: string) => registry.accounts().getUser(id)?.displayName ?? null,
        installedPlugins: async (id: string) => ((await personalService?.plugins().catalog(id)) ?? [])
          .filter((item) => item.installation.installed)
          .map((item) => ({ id: item.id, label: item.display.name })),
        knowledgeBases: (id: string) => knowledgeOffers!.discover(id),
        knowledgeRequestAllowed: (id: string, kbIds: readonly string[]) => registry.accounts().getUser(id)?.enabled === true
          && kbIds.every(kbId => registry.knowledgeOffers().isDiscoverable(id, kbId)),
        listCandidates: () => registry.accounts().listUsers().filter((user) => user.enabled).map((user) => ({ accountId: user.userId, displayName: user.displayName })),
        mcpServers: (id: string) => mcpMount.list(id).map(({ serverId, label }) => ({ serverId, label })),
        // K2: an operator knowledge grant takes effect at once: the installation-audience share and its token are created here.
        openKnowledgeShare: async ({ ownerAccountId, installationId, kbIds, label }) => {
          const service = knowledgeSharesRef.current;
          if (service === null) throw new Error("knowledge shares unavailable");
          const share = await service.create(ownerAccountId, { kbIds: [...kbIds], audience: { kind: "installation", installationId }, label });
          return { shareId: share.shareId, confirmedAt: share.createdAt };
        },
        revokeKnowledgeShare: async (ownerAccountId, shareId) => { await knowledgeSharesRef.current?.withdraw(ownerAccountId, shareId); },
      },
    }),
    runtimeConfig,
    opsRunLogs: opsRunLogs,
    // The board execution worker + Runtime dispatch ports are wired below, so the
    // ops API may truthfully advertise execution availability.
    opsExecutionAvailable: true,
    // Same two inputs app.ts feeds qcaDelegateProbe, so the console and serve
    // cannot disagree about which platform they are looking at. The token is read
    // inside the thunk, not when composing it: a credential rotated after the
    // console started then takes effect on the next fetch rather than being
    // frozen at boot.
    qcaReadiness: options.qcaReadiness ??
      (() =>
        inspectQcaReadiness({
          endpoint: options.paths.qcaEndpoint,
          token: readInjectedQcaPat() ?? "",
        })),
    announcementDraft:
      options.announcementDraft ??
      new RuntimeAnnouncementDraftPort({
        run: async (input, runOptions) =>
          await (await ensureRuntime()).run(input, runOptions),
      }, agent => resolveAgentRuntimeModel(options.paths, agent, agent.modelId)),
    ...(agentAssistant === null ? {} : { agentAssistant }),
    ...(options.accountWorker === true ? {
      visibleKnowledge: async () => (await listVisibleKnowledge({ paths: options.paths, credentials })).kbs
        .map(kb => ({ ref: kb.ref, name: kb.name, label: kb.label, docs: kb.docs, queryable: kb.queryable })),
    } : {}),
  });
  // Owner-configured robot progress publication. It reads only durable task facts
  // and the owner's subscriptions; it never mutates task state and never grants
  // execution authority. It runs for the whole console lifetime so progress still
  // publishes while the Console UI is closed.
  const robotSubscriptions = registry.robotSubscriptions();
  const robotPump = new RobotSubscriptionPump({
    registry,
    subscriptions: robotSubscriptions,
    outbox: registry.robotOutbox(),
    sender: new RobotSubscriptionSender({ registry, credentials }),
    tasks: registry.opsTasks(),
    operatorId: OPS_CONSOLE_OPERATOR,
    knownSecrets: () => opsKnownSecretValues(registry, credentials),
  });
  let closed = false;
  let stopPromise: Promise<void> | null = null;
  let origin = "";
  let originPublished = false;
  let endpointPublished = false;
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  let pumpTimer: ReturnType<typeof setInterval> | null = null;
  let stopActivity: (() => Promise<void>) | undefined;
  let pumpPending: Promise<void> | null = null;
  let workerReconcile: Promise<void> | null = null;
  const knowledge = options.accountWorker === true ? null : new KnowLoomTenantReconciler(options.paths, registry.accounts());
  const knowledgeIssuer = options.knowledgeIssuer ?? createKnowledgeProvisionIssuer();
  const knowledgeProvisioner = options.accountWorker === true ? null : new KnowledgeProvisioner({
    paths: options.paths,
    registry,
    issuer: knowledgeIssuer,
  });
  const knowledgeAuthority = options.accountWorker === true || knowledgeProvisioner === null ? null : new KnowledgeEntitlementAuthority({
    paths: options.paths,
    registry,
    issuer: knowledgeIssuer,
    entitlements: accountId => knowledgeProvisioner.entitlements(accountId),
  });
  const visibleKnowledgeContextFor = (userId: string) => {
    if (knowledgeAuthority === null) throw new Error("live knowledge authorization is unavailable");
    const tenant = prepareAccountTenant(options.paths, userId).paths;
    return {
      paths: tenant,
      credentials: CredentialStore.open(tenant.credentialsFile),
      host: {
        userId,
        snapshot: () => knowledgeAuthority.snapshot(userId),
      },
    };
  };
  const accountAdminFor = async (userId: string) => {
    if (knowledgeAuthority === null) throw new Error("live knowledge authorization is unavailable");
    // Capture the complete authority before a knowledge-sensitive write. Only
    // sanitized ids cross into AdminService; endpoints and bearer tokens stay
    // inside the visible-knowledge host and never cross the worker boundary.
    const snapshot = await knowledgeAuthority.snapshot(userId);
    if (snapshot.status === "unavailable") throw new Error("live knowledge authorization is unavailable");
    const tenant = prepareAccountTenant(options.paths, userId).paths;
    const tenantRegistry = Registry.open(tenant.registryDb);
    const tenantCredentials = CredentialStore.open(tenant.credentialsFile);
    const scoped = new AdminService({
      registry: tenantRegistry,
      workspaces: new WorkspaceManager(tenant.workspacesDir),
      credentials: tenantCredentials,
      paths: tenant,
      ownerAccountId: userId,
      skillCatalogAccountWorker: true,
      sharedSkillRoots: () => {
        try { return readSettings(options.paths).skillRoots.filter(root => skillRootFailure(options.paths.root, root.path, { sharedRoot: true }) === null); }
        catch { return []; }
      },
      runtimeConfig,
      ...(agentAssistant === null ? {} : { agentAssistant }),
      knowledgeEntitlements: () => snapshot.entitlements.map(entry => ({ knowledgeId: entry.knowledgeId, kbIds: [...entry.kbIds] })),
      refreshKnowledgeEntitlements: async () => {
        const current = await knowledgeAuthority.snapshot(userId);
        if (current.status === "unavailable") throw new Error("live knowledge authorization is unavailable");
        return current.entitlements.map(entry => ({ knowledgeId: entry.knowledgeId, kbIds: [...entry.kbIds] }));
      },
      visibleKnowledge: async () => (await listVisibleKnowledge(visibleKnowledgeContextFor(userId))).kbs
        .map(kb => ({ ref: kb.ref, name: kb.name, label: kb.label, docs: kb.docs, queryable: kb.queryable })),
    });
    return { admin: scoped, registry: tenantRegistry, paths: tenant, close: () => tenantRegistry.close() };
  };
  // K1: owner-lent KB read access (root only). Token issue/revoke reuse the provisioner's supervise client.
  const knowledgeShares = options.accountWorker === true ? null : new KnowledgeShareService({
    registry, paths: options.paths, credentials,
    supervise: {
      issue: (accountId, principal, kbIds) => issueKnowLoomTenantToken(accountId, principal, kbIds),
      revoke: (accountId, principal) => revokeKnowLoomTenantToken(accountId, principal),
    },
  });
  knowledgeSharesRef.current = knowledgeShares;
  // E1: Agent export to the operator (root only). Owner-selected KBs become a platform-audience KnowledgeShare.
  const agentExports = options.accountWorker === true || knowledgeShares === null ? null : new AgentExportService({
    registry, paths: options.paths, knowledgeShares, admin, credentials,
    platformModelIds: () => Object.keys(buildExecutorModelConfig(options.paths.root).runtimeModels.catalog),
  });
  const reconcileKnowledgeProvisions = () => {
    if (closed || knowledgeProvisioner === null) return;
    void knowledgeProvisioner.reconcile();
    void knowledgeShares?.reconcile();
  };
  let personalService: PersonalToolsService | null = null;
  // Root only, feature `personal-memory`: the one manager of this host (the personal service and the upkeep share it).
  let personalMemoryManager: PersonalMemoryManager | null = null;
  let memoryUpkeep: PersonalMemoryUpkeep | null = null;
  let twinHost: import("../accounts/personal-tools/digital-twin/composition.ts").TwinHost | null = null;
  // Root only: the unified capability grant store (never opened in account workers).
  let grantStore: GrantStore | null = null;
  let machineDirectory: AccountMachineDirectory | null = null;
  let channelCoordinator: ChannelTaskCoordinator | null = null;
  let loopScheduler: LoopScheduler | null = null;
  let workbenchLoopTransport: WorkbenchLoopTransport | null = null;
  let workbenchLoopConsumer: ReturnType<typeof startWorkbenchLoopConsumer> | null = null;
  let channelLedger: ChannelTaskLedger | null = null;
  let conversationFollowups: ConversationFollowupStore | null = null;
  let questionActionQueue: QuestionCardActionQueue | null = null;
  let questionActionConsumer: ReturnType<typeof createQuestionCardActionConsumer> | null = null;
  let scheduleHost: PersonalScheduleHost | null = null;
  let watchHost: PersonalWatchHost | null = null;
  let taskConnector: TaskConnectorRuntime | null = null;
  const closeChannelTasks = async (): Promise<void> => {
    await workbenchLoopConsumer?.stop();
    workbenchLoopConsumer = null;
    workbenchLoopTransport?.close();
    workbenchLoopTransport = null;
    personalService?.setLoopLeaseGuard(() => false);
    await loopScheduler?.stop();
    loopScheduler = null;
    await questionActionConsumer?.stop();
    questionActionConsumer = null;
    questionActionQueue?.close();
    questionActionQueue = null;
    channelCoordinator?.stop();
    channelCoordinator = null;
    try { conversationFollowups?.close(); } catch { /* already closed */ }
    conversationFollowups = null;
    try { channelLedger?.close(); } catch { /* already closed */ }
    channelLedger = null;
  };
  // Personal tasks run only in the agent executor behind this link; null (not configured / refused) means `unavailable`.
  let executorLink: ExecutorLinkServer | null = null;
  // The single authoritative reading of "is the shared executor busy": the link's held runs (every dispatch, whoever made it, including a
  // park that could not be released). Released parks are not work: they live in the executor's park file and survive a replacement.
  const currentExecutorWork = (): ExecutorWork => ({ liveRuns: executorLink?.activeRunCount() ?? 0 });
  // Per-user dedicated executors (design §6A.3). A pool that is present but unreadable/invalid is empty AND closes the
  // shared executor (fail closed): nothing half-loaded, and no silent fall back to the one shared account.
  const executorPool = readExecutorPool(options.paths.root);
  const consoleLocalExecutionDisabled = resolveLocalExecution(options.paths, process.env).disabled;
  if (executorPool.reason !== null) console.warn(`VoxLoom executor pool disabled: ${executorPool.reason}`);
  const dedicatedLinks = new Map<string, ExecutorLinkServer>();
  const poolUserIds = executorPool.executors.map((entry) => entry.userId);
  const dedicatedVerifiers = new Map(poolUserIds.map((userId) => [userId, createDedicatedBoundaryVerifier({ adminRoot: options.paths.root, userId, userIds: () => poolUserIds })]));
  const stopDedicatedLinks = () => { for (const link of dedicatedLinks.values()) link.stop(); dedicatedLinks.clear(); };
  const stopEventLoopMonitor = options.accountWorker === true ? () => {} : startEventLoopMonitor({ component: "console" });
  let stopServer: (() => Promise<void>) | null = null;
  let stopA2aIngress: (() => Promise<void>) | null = null;
  let stopAccountServer: (() => Promise<void>) | null = null;
  /** The computers passed in belong to the caller. */
  const closeAccountServer = async (): Promise<void> => { await stopAccountServer?.(); if (options.computers === undefined) await computers?.close(); };
  /** The group-link handler (G2), answered on the SSH A2A listener once the group service exists. */
  let groupLinkHandler: ((request: Request) => Promise<Response | null>) | null = null;
  let contactLinkHandler: ((request: Request) => Promise<Response | null>) | null = null;
  const isHostEnvMode = (): boolean =>
    options.hostEnvironment?.mode === "host"
    && options.accountWorker !== true
    && !consoleLocalExecutionDisabled
    && readSettings(options.paths).isolation.mode !== "dedicated_executors";
  const hostAcpLookup = (): HostAcpLookupOptions => ({
    enabled: isHostEnvMode() && options.executor?.mode === "local",
    ...(options.dwsGateHostEnv === undefined ? {} : { env: options.dwsGateHostEnv }),
  });
  const hostAcpPresets = () => {
    const lookup = hostAcpLookup();
    return lookup.enabled ? detectHostAcpModels(lookup.env ?? process.env).map((entry) => entry.preset) : [];
  };
  // Loopback proxy that mounts the Agents' configured MCP servers into personal runs; starts on first use.
  const mcpMount: McpMountHost = createMcpMountHost({ paths: options.paths, credentials, webAccess: true, allowStdio: isHostEnvMode(), audit: createMcpAuditSink(registry) });
  const mcpOAuth = new McpOAuthLoopbackManager();
  /** Prices MCP tool refs (`<server>__<tool>`) found in a skill from the MCP settings of the scope the skill is installed in. */
  const mcpRefLevelIn = (paths: VoxLoomPaths) => (ref: string): "read" | "write" | "high" | null => {
    try { return mcpToolRefLevel(readSettings(paths).mcpServers, ref); } catch { return null; }
  };
  const platformToolLevelOf = mcpRefLevelIn(options.paths);
  const serveWebUi = options.serveWebUi ?? (process.env.VOXLOOM_NO_WEB_UI !== "1");
  /** The account event stream's hub (`GET /api/agent/v1/events`); account workers have no Agent API, so only the root console uses it. */
  const agentEvents = new AccountEventHub();
  const nudgeAgentEvents = (): void => agentEvents.nudge();
  const stopAgentEvents: Array<() => void> = [];
  let p2pTransport: P2pTransport | null = null;
  const p2pFetchFor = (target: import("../p2p/transport.ts").P2pDialTarget): typeof fetch => {
    const t = p2pTransport;
    if (t === null) throw new Error("p2p_unavailable");
    return t.fetchFor(target);
  };
  const accountContext: ConsoleAccountContext = {
    auth: null, personal: null, a2a: null, workers: null, worker: options.accountWorker === true, serveWebUi,
    ...(options.accountWorker === true ? {} : { agentEvents }),
    ...(options.accountWorker === true ? {} : { agentHasGroupGrant: (ownerAccountId: string, agentId: string) => registry.accounts().groupsGrantedAgent({ ownerAccountId, agentId }).length > 0 }),
    sources: { paths: options.paths, credentials },
    ...(options.accountWorker === true ? {} : { visibleKnowledgeFor: visibleKnowledgeContextFor, accountAdminFor }),
    skillLibrary: createSkillLibraryHandler({
      ...(options.accountWorker === true
        ? { kind: "worker" as const, root: options.paths.root, accountId: basename(options.paths.root) }
        : { kind: "root" as const, paths: options.paths, accountExists: (id: string) => registry.accounts().getUser(id) != null }),
      // Agents live in this process only for the platform (root) or the worker's own account.
      overview: {
        agents: (owner) => {
          if (options.accountWorker === true ? owner !== `account:${basename(options.paths.root)}` : owner !== "platform") return null;
          const store = new AgentSkillStore(options.paths.root, { toolLevelOf: platformToolLevelOf });
          return admin.listAgents().map((agent) => {
            let installed: import("../skills/run-skill-scope.ts").LibraryEntryInfo[] = [];
            try { installed = store.list(agent.agentId).map(({ name, digest, description, level, access }) => ({ name, digest, description, level, access })); } catch { /* unreadable store: none listed */ }
            return { agentId: agent.agentId, displayName: agent.displayName, selected: agent.skills ?? [], installed };
          });
        },
        ...(options.accountWorker === true ? {} : {
          sharedGrants: (owner: string) => grantStore === null ? null : {
            grants: grantStore.list({ family: "skill", principal: owner === "platform" ? { kind: "platform" } : { kind: "account", accountId: owner.slice("account:".length) } }),
            installationLabel: (installationId: string) => admin.listInstallations().find((item) => item.installationId === installationId)?.conversationId ?? installationId,
          },
        }),
      },
      toolLevelOf: (owner, ref) => {
        if (owner.startsWith("account:") && options.accountWorker !== true) {
          try { return mcpRefLevelIn(prepareAccountTenant(options.paths, owner.slice("account:".length)).paths)(ref); } catch { return null; }
        }
        return platformToolLevelOf(ref);
      },
      agentConflict: (owner, name) => {
        if (options.accountWorker === true ? owner !== `account:${basename(options.paths.root)}` : owner !== "platform") return null;
        const store = new AgentSkillStore(options.paths.root, { toolLevelOf: platformToolLevelOf });
        for (const agent of admin.listAgents()) {
          try {
            const found = store.list(agent.agentId).find((skill) => skill.name === name);
            if (found !== undefined) return { where: `agent:${agent.agentId}`, digest: found.digest };
          } catch { /* unreadable store */ }
        }
        return null;
      },
    }),
    mcp: createMcpHttpHandler({
      paths: options.paths,
      credentials,
      principal: options.accountWorker === true ? `account:${basename(options.paths.root)}` : "operator",
      onToolLevelChange: (change) => registry.recordMcpToolLevelChange(change),
      tools: (serverId) => mcpMount.tools(PLATFORM_OWNER_ACCOUNT_ID, serverId),
      ...(options.accountWorker === true ? {} : {
        sourceTools: async (accountId: string, serverId: string): Promise<McpScopeToolsResult> =>
          registry.accounts().getUser(accountId)?.enabled === true ? await mcpMount.tools(accountId, serverId) : { ok: false, reason: "unknown_server" },
      }),
      agentName: (agentId) => admin.listAgents().find((agent) => agent.agentId === agentId)?.displayName,
      installationLabel: (installationId) => admin.listInstallations().find((item) => item.installationId === installationId)?.conversationId,
      agentsUsing: (serverId) => admin.listAgents().filter((agent) => agent.mcpServers.includes(serverId)).map((agent) => agent.agentId),
      installationsSharing: (serverId) => admin.listInstallations()
        .filter((installation) => (installation.shareSourceAccountId === null || options.accountWorker === true)
          && installation.sharedMcp.some((entry) => entry.serverId === serverId))
        .map((installation) => installation.installationId),
    }),
  };
  try {
    if (accountContext.worker) {
      await applyTenantProvisions({
        root: options.paths.root,
        registry,
        credentials,
        runtimeConfig,
      });
    }
    if (!accountContext.worker) {
      accountContext.workers = options.accountWorkers ?? new (await import("../accounts/worker-manager.ts")).AccountWorkerManager({
        paths: options.paths, accounts: registry.accounts(), kind: "console",
        hostEnv: () => isHostEnvMode(),
        ...(knowledgeProvisioner === null ? {} : { knowledge: (accountId: string) => knowledgeProvisioner.entitlements(accountId) }),
      });
      if (knowledgeProvisioner !== null) {
        accountContext.knowledge = { provisioner: knowledgeProvisioner, reconcile: reconcileKnowledgeProvisions };
      }
    }
    let agentResolver: PersonalAgentResolver | null = null;
    if (!accountContext.worker) {
      // One definition of "the Agents this person may use": grants of their groups plus their own (the PZone directory is separate).
      accountContext.health = () => collectPlatformHealth({ accounts: registry.accounts(), paths: options.paths, host: registry, ...(accountContext.healthPersonal === undefined ? {} : { personal: accountContext.healthPersonal }) });
      accountContext.rooms = () => collectPlatformRooms({ accounts: registry.accounts(), paths: options.paths });
      const agentCatalog = accountContext.catalog = new AgentCatalog(options.paths, registry.accounts());
      const workbenchRooms = new WorkbenchRooms({ registry, catalog: agentCatalog, ledger: () => channelLedger,
        shareInGroup: (groupId, ref) => registry.accounts().workbenchShareInGroup(groupId, ref) });
      const shareConsents = new WorkbenchShareConsents({ registry, accounts: registry.accounts(), catalog: agentCatalog });
      const resolver = agentResolver = new PersonalAgentResolver(agentCatalog, registry.accounts());
      const teamResolver = new TeamResolver(options.paths, registry.accounts());
      const personalRoot = realpathSync(options.paths.root);
      const rehearsal = resolvePersonalRehearsal(process.env, options.personalRehearsal);
      const machines = machineDirectory = new AccountMachineDirectory(options.paths, userId => registry.accounts().getUser(userId)?.enabled === true);
      if (rehearsal.warning !== null) console.warn(`VoxLoom ${rehearsal.warning}`);
      if (rehearsal.enabled) console.warn("VoxLoom 个人任务演练模式已开启：不连接 DWS，不执行任何真实个人操作。");
      const peerCardHost: PeerCardHost = {
        loadDefinition: ref => loadTenantAgentDefinition(options.paths, { ...ref, revision: 0 }),
        ownerDisplayName: ownerAccountId => ownerAccountId === PLATFORM_CHAT_OWNER_ID ? "VoxLoom" : registry.accounts().getUser(ownerAccountId)?.displayName ?? "",
      };
      const peerCardOfViewFor = (viewerId: string, view: PersonalAgentView): AgentPeerCard => peerCardOfView(peerCardHost, viewerId, view);
      const callableOfView = (viewerId: string, view: PersonalAgentView): CallableAgent => ({ ownerAccountId: view.ownerAccountId, agentId: view.agentId, revision: view.revision,
        name: view.name.slice(0, 400), summary: (publicCapabilitySummary(view.serviceProfile) || CAPABILITY_MISSING_TEXT).slice(0, 400),
        kind: view.kind, a2aCardUrl: view.a2aCardUrl, a2aAuth: view.a2aAuth,
        ...(view.a2aCertPin ? { a2aCertPin: view.a2aCertPin } : {}),
        ...(view.a2aAllowPrivate ? { a2aAllowPrivate: true } : {}),
        ...(view.a2aPeerPublicKey ? { a2aPeerPublicKey: view.a2aPeerPublicKey } : {}),
        ...(view.a2aRelayUrl ? { a2aRelayUrl: view.a2aRelayUrl } : {}),
        ...(view.a2aRelayCertPin ? { a2aRelayCertPin: view.a2aRelayCertPin } : {}),
        maxTaskRuntimeSeconds: view.maxTaskRuntimeSeconds,
        card: () => peerCardOfViewFor(viewerId, view) });
      const teamAdmission: TeamAdmissionDeps = {
        teamsOfFresh: owner => teamResolver.teamsOfFresh(owner),
        coordinatedEnabledTeams: (owner, agentId) => teamResolver.coordinatedEnabledTeams(owner, agentId),
        usableAgents: id => resolver.list(id),
        // Admission only asks for the initiator's own members, so the card is the owner's view of it.
        factsOf: view => {
          if (loadTenantAgentDefinition(options.paths, { ownerAccountId: view.ownerAccountId, agentId: view.agentId, revision: 0 }) === null) return undefined;
          const card = peerCardOfViewFor(view.ownerAccountId, view);
          return { skills: card.skills, ...(card.strengths.length === 0 ? {} : { strengths: card.strengths }), ...(card.whenToCall === "" ? {} : { whenToCall: card.whenToCall }),
            ...(card.knowledge.length === 0 ? {} : { knowledge: card.knowledge }), ...(card.tools.length === 0 ? {} : { tools: card.tools }) };
        },
      };
      const platformKbs = await admin.knowloomKbs().catch(() => ({ markdown: "", kbs: [] }));
      const platformSource = admin.platformKnowledgeSource();
      const platformKnowledge = platformSource.url !== "" && platformKbs.kbs.length > 0
        ? { knowledgeId: "platform", label: "平台知识库", url: platformSource.url, token: platformSource.token ?? "platform", kbIds: platformKbs.kbs.map(kb => kb.kbId) }
        : null;
      if (featureEnabled("personal-memory")) personalMemoryManager = new PersonalMemoryManager(personalMemoryDir(options.paths));
      personalService = new PersonalToolsService({
        // P1-1: atomic fact extraction runs on the Agent's memory model through the in-process Runtime (no tools, no session).
        factExtractor: factExtractorPort,
        memoryModelFor: (ownerAccountId, agentId) => {
          const definition = loadTenantAgentDefinition(options.paths, { ownerAccountId, agentId, revision: 0 });
          const configured = definition === null ? null : definition.memoryModelId ?? definition.modelId;
          if (configured === null || isAcpModelId(configured)) return null;
          const resolved = resolveAgentRuntimeModel(options.paths, { ownerAccountId, agentId }, configured);
          return isAcpModelId(resolved) ? null : resolved;
        },
        isWorkbenchShareLive: (request, delegation) => {
          if (request.source.conversationId.startsWith("roomtask:")) return workbenchRooms.liveDelegation(request, delegation);
          if (request.source.conversationId.startsWith("roomchild:")) return workbenchRooms.liveChildDelegation(request, delegation);
          if (delegation.requester.subjectKind !== "account") return false;
          const share = registry.accounts().workbenchShareFor(delegation.requester.subjectId, request.agent);
          const row = agentCatalog.get(request.agent);
          return share !== null && row?.enabled === true && share.revision === delegation.shareRevision
            && JSON.stringify([...share.pluginIds].sort()) === JSON.stringify([...delegation.pluginIds].sort());
        },
        workbenchShareChoices: (request, delegation) => resolveWorkbenchShareChoices({ accounts: registry.accounts(), rooms: workbenchRooms }, request, delegation),
        workbenchConsult: {
          revision: (requesterId, lead, ownAgentId) => {
            const consent = shareConsents.read(requesterId, lead);
            return consent !== null && consent.agentIds.includes(ownAgentId) ? registry.accounts().workbenchShareFor(requesterId, lead)?.revision ?? null : null;
          },
          count: (requesterId, lead) => shareConsents.read(requesterId, lead)?.agentIds.length ?? 0,
        },
        rehearsal: rehearsal.enabled,
        // R7: recorded on every task.admitted step.
        admissionFacts: userId => ({ isolationMode: readSettings(options.paths).isolation.mode, taskPermission: taskPermissionSource(registry.accounts().channelTaskPermission(userId)) }),
        // Resolve only the trusted root already opened by this host; private service/store inputs stay strict.
        platformRoot: personalRoot,
        // Published-entry plugin calls retain the same durable audit shape as shared-plugin calls.
        mcpEntryAudit: row => { try { registry.recordPluginAudit(row); } catch { /* auditing never blocks a call */ } },
        // The grant store opens later in this function (root only); until then, and in account workers, no grants apply.
        // Private tasks started from a group use that group's text-guard opt-ins (trusted installation record).
        // One manager per host process; absent when the feature is off, so private tasks neither learn nor inject.
        ...(personalMemoryManager === null ? {} : { personalMemory: personalMemoryManager }),
        // B4: the owner's "整理一下" runs the personal Dream here, through this host's in-process Runtime (the nightly one lives in `serve`;
        // both honour the same per-store lease and `last_dream_day` guard in the store).
        ...(featureEnabled("personal-memory") ? { memoryDream: {
          start: (scope: { accountId: string; agentId: string }, store: import("../workspaces/workspace-store.ts").WorkspaceStore) => {
            const agent = loadTenantAgentDefinition(options.paths, { ownerAccountId: scope.accountId, agentId: scope.agentId, revision: 0 });
            if (registry.accounts().getUser(scope.accountId)?.enabled === false || agent === null || !agent.enabled || agent.kind !== "local") {
              throw new PersonalMemoryError("invalid_state", "只能整理你自己的、已启用的 Agent 的记忆。");
            }
            manualDream ??= new DreamService({
              registry, workspaces, runtime: { run: async input => await (await ensureRuntime()).run(input) },
              complete: dreamComplete,
              resolveModelId: (dreamAgent, modelId) => resolveAgentRuntimeModel(options.paths, dreamAgent, modelId),
              ...(groupDreamPorts === null || personalMemoryManager === null ? {} : { groupMemory: { manager: personalMemoryManager, ports: { ...groupDreamPorts, requestFacts: (accountId, id) => personalService?.requestFacts(accountId, id) ?? null }, complete: dreamComplete } }),
              ...(personalMemoryManager === null ? {} : { a2aMemory: { manager: personalMemoryManager, complete: dreamComplete } }),
            });
            return manualDream.startManualPersonal(store, agent);
          },
        } } : {}),
        installationTextGuards: (installationId, hostAccountId) => {
          if (hostAccountId === PLATFORM_OWNER_ACCOUNT_ID) return registry.getInstallation(installationId)?.textGuards ?? null;
          const file = tenantRegistryFile(options.paths, hostAccountId);
          const tenant = file === null ? null : Registry.openReadOnly(file);
          try { return tenant?.getInstallation(installationId)?.textGuards ?? null; } finally { tenant?.close(); }
        },
        installationKnowledgeRefs: (installationId, hostAccountId) => {
          if (hostAccountId !== PLATFORM_OWNER_ACCOUNT_ID) return [];
          return installationKnowledgeRefs(registry.getInstallation(installationId)?.shareSource ?? null);
        },
        skillSharing: {
          grants: { forRun: (authority, context, family) => grantStore === null ? [] : new GrantResolver(grantStore, { accountEnabled: id => registry.accounts().getUser(id)?.enabled === true }).forRun(authority, context, family) },
          bindingEpoch: installationId => registry.getInstallation(installationId)?.bindingEpoch ?? null,
          groupInstallation: request => {
            if (request.source.provider !== "dingtalk" && !request.source.schedule) return null;
            const intake = channelLedger?.findKnowledgeIntake(request.source, request.agent);
            if (!intake || intake.conversationKind !== "group" || intake.hostAccountId !== PLATFORM_OWNER_ACCOUNT_ID) return null;
            const installation = registry.getInstallation(intake.installationId);
            const connection = registry.getConnection(intake.connectionId);
            if (!installation || !installation.enabled || installation.state !== "active" || installation.agentId !== request.agent.agentId
              || installation.connectionId !== intake.connectionId || installation.conversationId !== request.source.conversationId
              || !connection?.enabled) return null;
            return { installationId: installation.installationId, hostAccountId: intake.hostAccountId, bindingEpoch: installation.bindingEpoch };
          },
        },
        // R6-2: the group's shared MCP servers inside a member's own run. A platform installation is read from this registry, an
        // account worker's from its tenant registry (read-only: there the layer is clamped to reads).
        sharedMcp: createPersonalSharedMcp({
          paths: options.paths, host: mcpMount,
          installation: (hostAccountId, installationId) => {
            if (hostAccountId === PLATFORM_OWNER_ACCOUNT_ID) return registry.getInstallation(installationId);
            const file = tenantRegistryFile(options.paths, hostAccountId);
            const tenant = file === null ? null : Registry.openReadOnly(file);
            try { return tenant?.getInstallation(installationId) ?? null; } finally { tenant?.close(); }
          },
          hourly: {
            count: (installationId, sinceMs, level) => registry.countSharedMcpWrites(installationId, { outcome: "approved", since: sinceMs, level }),
            record: (installationId, detail) => registry.recordSharedMcpWrite(installationId, detail),
          },
          accountLabel: accountId => registry.accounts().getUser(accountId)?.displayName ?? null,
        }),
        // R6-3: the group's shared plugins inside a member's own run (reads through the sharer's connection; decisions land in plugin_audit).
        sharedPlugins: createPersonalSharedPlugins({
          installation: (hostAccountId, installationId) => {
            if (hostAccountId === PLATFORM_OWNER_ACCOUNT_ID) return registry.getInstallation(installationId);
            const file = tenantRegistryFile(options.paths, hostAccountId);
            const tenant = file === null ? null : Registry.openReadOnly(file);
            try { return tenant?.getInstallation(installationId) ?? null; } finally { tenant?.close(); }
          },
          accountEnabled: accountId => registry.accounts().getUser(accountId)?.enabled === true,
          accountLabel: accountId => registry.accounts().getUser(accountId)?.displayName ?? null,
          record: row => { registry.recordPluginAudit(row); },
        }),
        machines: userId => machines.forUser(userId),
        ...(computers === null ? {} : { computers: (userId: string) => computers.of(userId) }),
        ownerDisplayName: accountId => registry.accounts().getUser(accountId)?.displayName ?? null,
        ...(accountContext.workers === null ? {} : { updateAgent: workerAgentUpdater(accountContext.workers, nudgeAgentEvents), restoreAgent: workerAgentRestorer(accountContext.workers, nudgeAgentEvents), invokeAgentSkills: workerAgentSkills(accountContext.workers, nudgeAgentEvents) }),
        // DWS accounts: the runtime shares the service's own store. An unconfigured/mismatched binary only shows as "not ready".
        dws: { create: (store) => createDwsProviderRuntime({ platformRoot: personalRoot, store }) },
        execution: { paths: options.paths,
          ...(options.personalInProcessFactory === undefined ? {
          mcp: mcpMount,
          knowledge: input => preparePersonalKnowledge({ ...input, platformPaths: options.paths,
            platformChannel: () => {
              if (input.source.provider !== "dingtalk" && !input.source.schedule) return null;
              const intake = channelLedger?.findKnowledgeIntake(input.source, input.agent);
              if (!intake || intake.hostAccountId !== PLATFORM_OWNER_ACCOUNT_ID || intake.agentOwnerId !== PLATFORM_OWNER_ACCOUNT_ID || intake.sender.subjectKind === "account") return null;
              const connection = registry.getConnection(intake.connectionId);
              if (!connection?.enabled || connection.clientId !== intake.sender.clientId || (intake.ingressRobotCode && intake.ingressRobotCode !== connection.robotCode)) return null;
              const bound = registry.accounts().dingtalkBindings().resolve({ clientId: intake.sender.clientId, corpId: intake.sender.corpId, subjectKind: intake.sender.subjectKind, subjectId: intake.sender.subjectId });
              // The sender's bound account must be the run's principal (input.userId); a run for any other account gets no platform channel.
              return bound?.userId === input.userId ? intake : null;
            },
            authority: knowledgeAuthority!,
          }),
          executor: {
          mode: options.executor?.mode ?? (process.env.VOXLOOM_EXECUTOR_MODE === "local" ? "local" : "isolated"),
          link: () => personalDispatchLink(executorLink),
          ...(options.executor?.modelSync === undefined ? {} : { models: options.executor.modelSync }),
          boundaryVerified: options.executor?.boundaryVerified ?? createReportBoundaryVerifier({ adminRoot: options.paths.root }),
          dedicated: (userId) => {
            const verifier = dedicatedVerifiers.get(userId);
            return verifier === undefined ? null : { link: () => personalDispatchLink(dedicatedLinks.get(userId) ?? null), boundaryVerified: verifier };
          },
          requireDedicated: () => computeRequireDedicated({ isolationMode: readSettings(options.paths).isolation.mode, poolReason: executorPool.reason }),
        } } : {
          // TEST ONLY: the caller's in-process RuntimeHost, once the service exists to supply its host ports. Knowledge
          // and MCP mounting are production concerns of the executor path and stay off for this seam.
          inProcessForTests: { runtime: async () => options.personalInProcessFactory!(personalService!.hostOptions()!) },
        }) },
        // Nothing of a visitor's runs, whatever door it came through.
        isUserEnabled: userId => { const user = registry.accounts().getUser(userId); return user?.enabled === true && !visitors.has(user.username); },
        linkedHistoryOwners: userId => registry.accounts().linkedHistoryOwners(userId),
        // agent_call may only reach the Agents the initiator can already use.
        callLimits: () => readSettings(options.paths).agentCallLimits,
        // The task's frozen team (resolved at admission) narrows what its Agents may call; the initiator's usable set is read live.
        resolveTeam: (userId, agent, ref) => resolveAdmissionTeam(teamAdmission, userId, agent, ref),
        // Check / preview / limits routes read through the very same deps, so a preview is the text the run would receive.
        teamTools: { admission: teamAdmission, grantsFor: (userId, refs) => resolver.grantsFor(userId, refs) },
        collaborationLink: requestId => publicOrigin === null ? null : `${publicOrigin}/#tasks/${requestId}/collab`,
        agentCalls: { callableAgents: (userId, parent) => narrowCallables(resolver.list(userId).map(view => callableOfView(userId, view)), { ref: parent.agent, team: parent.team, role: parent.role }),
          // A lead running under a delegation reaches only what its requester could open directly on that surface, and nothing else:
          // never the lead owner's own Agents, never remote Agents, and a peer runs under the delegation a direct open would use.
          delegatedCallables: (requesterId, surface, lead) => delegatedCallableAgents({
            sharedPeers: id => sharedAgentsOf(registry.accounts(), agentCatalog, id).flatMap(({ ref, row }) => {
              const delegation = sharedChildDelegation(registry.accounts(), id, ref);
              return delegation === null ? [] : [{ view: personalAgentView(row), delegation }];
            }),
            roomPeers: (roomId, id) => workbenchRooms.peers(roomId, id).map(peer => ({ view: personalAgentView(peer.row), delegation: peer.delegation })),
            consultPeers: (id, leadRef) => {
              const consent = shareConsents.read(id, leadRef);
              return consent === null ? [] : consent.agentIds.flatMap(agentId => {
                const row = shareConsents.consultable(id, agentId);
                return row === null ? [] : [{ view: personalAgentView(row), consult: { conversationId: consultConversationId(id, leadRef), consentRevision: consent.revision } }];
              });
            },
            callableOf: callableOfView }, requesterId, surface, lead),
          // The owner's worker saved the token in the owner's tenant store; the parent reads that file (never the model) and
          // falls back to the platform store for a single-process deployment.
          a2a: { publicOrigin: publicOrigin ?? null, token: (owner, agentId) => {
            const ref = `${owner}/${agentId}`;
            if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(owner)) {
              const tenantFile = join(options.paths.root, "users", owner, "credentials.json");
              if (existsSync(tenantFile)) { try { return CredentialStore.open(tenantFile).getA2aToken(ref); } catch { return null; } }
            }
            return credentials.getA2aToken(ref);
          }, targetPolicy: (owner, agentId) => {
            const row = agentCatalog?.get({ ownerAccountId: owner, agentId });
            if (row === null || row === undefined || row.kind !== "a2a") return null;
            return {
              ...(row.a2aCertPin ? { certPin: row.a2aCertPin } : {}),
              ...(row.a2aAllowPrivate ? { allowPrivate: true } : {}),
              ...(row.a2aPeerPublicKey ? { peerPublicKey: row.a2aPeerPublicKey } : {}),
              ...(row.a2aRelayUrl ? { relayUrl: row.a2aRelayUrl } : {}),
              ...(row.a2aRelayCertPin ? { relayCertPin: row.a2aRelayCertPin } : {}),
            };
          }, p2pFetchFor } },
        // Shared-UID multi-user operation requires an explicit trusted deployment opt-in.
        ...(options.nativeDws && options.hostEnvironment?.mode === "host" && options.registration === "closed" ? { nativeDws: options.nativeDws } : {}),
        nativeCliMultiUser: process.env.VOXLOOM_NATIVE_CLI_MULTI_USER === "1",
        ...(options.hostEnvironment === undefined ? {} : { hostEnvironment: options.hostEnvironment }),
        ...(options.dwsGateHostEnv === undefined ? {} : { dwsGateHostEnv: options.dwsGateHostEnv }),
        // Otherwise preserve the sole enabled account pin.
        nativeCliOwner: () => {
          const enabled = registry.accounts().listUsers().filter(user => user.enabled);
          return enabled.length === 1 ? enabled[0]!.userId : null;
        },
        resolveAgent: (userId, selected) => {
          const ref: AgentRef = { ownerAccountId: selected.ownerAccountId, agentId: selected.agentId };
          const assertCurrent = () => {
            const current = resolver.get(userId, ref);
            if (current === null) throw new PersonalControlError("NOT_FOUND");
            if (current.kind !== "local") throw new PersonalControlError("NOT_FOUND"); // external A2A Agents are agent_call targets only
            // A revision below 1 means "the current local Agent" (chat schedule confirmation passes 0, the same latest pin as loadTenantAgentDefinition). An admitted run still pins a revision of 1 or more.
            if (selected.revision >= 1 && current.revision !== selected.revision) throw new PersonalControlError("CONFLICT");
          };
          assertCurrent();
          const policy = (options.personalTaskPolicy ?? defaultPersonalTaskPolicy)(userId, ref);
          // The synchronous trusted policy callback may itself change access/publication metadata.
          assertCurrent();
          return policy;
        },
      });
      const bootstrapStatus = personalService.pluginBootstrapStatus();
      for (const result of bootstrapStatus) {
        if (result.reason !== null) console.warn(`VoxLoom plugin ${result.pluginId}: ${result.reason}`);
      }
      if (!rehearsal.enabled) {
        twinHost = personalService.createTwinHost(resolver, options.paths, mcpMount, platformKnowledge === null ? [] : platformKbs.kbs.map(kb => ({ id: kb.kbId, name: kb.name })), { complete: async input => await (await ensureRuntime()).completePrompt(input) });
        if (knowledgeProvisioner === null) throw new Error("live knowledge authorization is unavailable");
        attachTwinInstanceKnowledgeContext(twinHost, createTwinInstanceKnowledgeReader({
          platformPaths: options.paths,
          authority: knowledgeAuthority!,
        }));
      }
      bindParentLinkRunEventsSink(personalService);
      accountContext.healthPersonal = { waitingForAccount: () => personalService!.waitingForAccount(), activeAuthProviders: (userId, at) => personalService!.activeAuthProviders(userId, at) };
      if (!rehearsal.enabled) {
        const service = personalService;
        scheduleHost = new PersonalScheduleHost({
          store: service.schedules(),
          admit: async (userId, input) => ({ requestId: (await service.admitScheduledTask(userId, input)).request.requestId }),
          isUserEnabled: userId => registry.accounts().getUser(userId)?.enabled === true,
          agents: userId => resolver.list(userId),
          loadAgent: ref => loadTenantAgentDefinition(options.paths, { ...ref, revision: 0 }),
          resolveModel: (ownerAccountId, modelId) => { resolveDispatchModel(options.paths, ownerAccountId, modelId, hostAcpLookup()); },
        });
        scheduleHost.start();
        service.setWatchObserver((userId, event) => agentEvents.publish(userId, event));
        watchHost = new PersonalWatchHost({
          store: service.watches(),
          mcpHost: mcpMount,
          admit: async (userId, input) => ({ requestId: (await service.admitWatchTask(userId, input)).request.requestId }),
          isCheckInFlight: async (userId, taskId) => {
            try {
              const { status } = await service.task(userId, taskId);
              return status === "running" || status === "queued" || status.startsWith("waiting_");
            } catch (error) {
              if (error instanceof PersonalControlError && error.code === "NOT_FOUND") return false;
              throw error;
            }
          },
          enqueueWake: (userId, input) => service.enqueueWatchWake(userId, input),
          isUserEnabled: userId => registry.accounts().getUser(userId)?.enabled === true,
          loadAgent: ref => loadTenantAgentDefinition(options.paths, { ...ref, revision: 0 }),
          resolveModel: (ownerAccountId, modelId) => { resolveDispatchModel(options.paths, ownerAccountId, modelId, hostAcpLookup()); },
          onEvent: (userId, event) => agentEvents.publish(userId, event),
        });
        watchHost.start();
        // Root only, default off: the external-task connector (instances in <data root>/task-connector.json).
        if (options.accountWorker !== true && featureEnabled("task-connector")) {
          const access = service.connectorPluginAccess();
          try {
            const config = readTaskConnectorConfig(options.paths.root);
            if (config.instances.length > 0 && access !== null) {
              const runtime = TaskConnectorRuntime.open({
                root: options.paths.root, config,
                runs: createPersonalRunPort(service),
                feedback: createFeedbackPort({
                  identities: accountId => staffIdentitiesOf(registry.accounts().dingtalkBindings(), accountId),
                  notify: (identity, dedupeKey, text) => channelCoordinator?.notifyIdentity(identity, dedupeKey, text) ?? false,
                }),
                connectors: createPluginConnectorResolver({ store: access.store, runtime: access.runtime }),
              });
              taskConnector = runtime;
              // "能派": ordinary Agent runs reach the same runtime to create external tasks.
              service.setTaskConnectorCreatePort(runtime);
              runtime.start();
            }
          } catch (error) {
            console.warn(`VoxLoom task-connector not started: ${error instanceof Error ? error.message : "unknown error"}`);
          }
        }
      }
      const callbacks = personalService.executorCallbacks();
      if (callbacks !== null) {
        const modelSync = options.executor?.modelSync;
        modelSync?.readServed(() => executorLink?.modelConfigServed() ?? null);
        const localExecutorMode = (options.executor?.mode ?? (process.env.VOXLOOM_EXECUTOR_MODE === "local" ? "local" : "isolated")) === "local";
        executorLink = await startPersonalExecutorLink({ config: resolveExecutorConfig(options.executor, process.env), callbacks, platformRoot: options.paths.root,
          // Same-machine local executor (`voxloom up` or standalone systemd local mode): a dead child is seen by the OS (socket close), so transient silence never closes the link.
          supervised: localExecutorMode,
          // The executor just read the configuration: `GET /models` now answers `executorCurrent` and the account stream says `models.changed`.
          onModelConfigServed: () => { modelSync?.served(); nudgeAgentEvents(); } });
        for (const entry of executorPool.executors) {
          const link = await startPersonalExecutorLink({
            config: { linkDir: entry.linkDir, secretFile: entry.secretFile, linkGroupGid: entry.linkGroupGid ?? groupGid(entry.linkGroup ?? "") ?? -1 },
            callbacks, platformRoot: options.paths.root, principal: `${EXECUTOR_LLM_PRINCIPAL}:${entry.userId}`,
          });
          if (link !== null) dedicatedLinks.set(entry.userId, link);
          else console.warn("VoxLoom dedicated executor link absent");
        }
      }
      // Channel (DingTalk) private tasks: only the root console consumes the ledger; account workers never do.
      try {
        const ledger = channelLedger = ChannelTaskLedger.open(personalRoot);
        const followups = conversationFollowups = ConversationFollowupStore.open(join(personalRoot, "control", "conversation-followups.sqlite"));
        const schedules = new ScheduleConversationDelivery({ ledger, store: personalService.schedules(), ...scheduleRegistryFacts(options.paths, registry),
          trace: (userId, requestId, outcome) => personalService!.recordChannelStep(userId, requestId, { kind: "channel.schedule_delivery", title: "定时任务投递结果", detail: { outcome } }) });
        const coordinator = channelCoordinator = new ChannelTaskCoordinator({
          ledger, followups, tasks: personalService, schedules,
          ...(publicOrigin === null ? {} : { consoleOrigin: publicOrigin }),
          // R4: one-time login links go out only as private cards; the URL base is the operator-configured origin.
          ...(publicOrigin === null ? {} : { issueLoginLink: (userId: string, purpose: "login" | "link_existing" | `connect:${string}`, identity: { clientId: string; corpId: string; subjectId: string }) => {
            const issued = registry.accounts().issueLoginLink({ userId, purpose, identity });
            return { url: `${publicOrigin}/login/link/${issued.token}` };
          } }),
          needsConnection: ({ userId, requestId }) => personalService?.connectionNeeded(userId, requestId) ?? null,
          providerConnected: (userId, provider) => personalService?.accountConnected(userId, provider) ?? false,
          resumeConnected: async ({ userId, requestId }) => await personalService?.resumeAfterConnect(userId, requestId) ?? false,
          guestAnswer: createChannelGuestAnswer({
            paths: options.paths, ...(publicOrigin === null ? {} : { consoleOrigin: publicOrigin }),
            complete: createChannelGuestCompletion({
              paths: options.paths,
              sharedComplete: async input => (await ensureRuntime()).completePrompt(input),
            }),
          }),
          resolveSender: (sender, intake) => {
            if (intake.provider === "workbench") return resolveWorkbenchSender(sender, intake, userId => registry.accounts().getUser(userId)?.enabled === true);
            if (sender.subjectKind === "account") return null;
            const user = registry.accounts().dingtalkBindings().resolve({ clientId: sender.clientId, corpId: sender.corpId, subjectKind: sender.subjectKind, subjectId: sender.subjectId });
            return user === null ? null : { userId: user.userId };
          },
          workbenchRoomInput: intake => workbenchRooms.inputFor(intake),
          workbenchRoomCancelled: intake => workbenchRooms.chainsCancelled(intake),
          deriveWorkbenchLoopIntake: (anchor, messageId, text) => workbenchRooms.deriveLoopSource(anchor, messageId, text),
          resolveCapabilitySource: intake => intake.provider === "workbench"
            ? intake.conversationId.startsWith("roomtask:") ? workbenchRooms.resolveSource(intake) : resolveWorkbenchGroupSource(registry.accounts(), intake)
            : { refused: "share_unavailable" },
          // R2: provision trusted DingTalk identities under the current account policy.
          provisionDingTalkAccount: (identity) => provisionDingTalkAccount({
            paths: options.paths, accounts: registry.accounts(), identity,
            afterCreate: userId => { if (!closed) { prepareAccountTenant(options.paths, userId); knowledge?.reconcile(); } },
          }),
          // R7: the account's task-permission row (default enabled) applies in every mode; `dedicated_executors` adds the four
          // technical gates. Settings and isolation are read on every decision; only the Console's own isolation flag is fixed at its start.
          admission: async ({ userId, intake }) => {
            if (intake.provider === "workbench") {
              if (intake.capabilitySource !== null) {
                const source = intake.conversationId.startsWith("roomtask:") ? workbenchRooms.resolveSource(intake) : resolveWorkbenchGroupSource(registry.accounts(), intake);
                return "refused" in source || source.accountId !== userId ? { allowed: false, reason: "share_unavailable" } : { allowed: true };
              }
              return decideWorkbenchAdmission({ userId, intake, userEnabled: registry.accounts().getUser(userId)?.enabled === true });
            }
            const settings = readSettings(options.paths);
            const dedicated = settings.isolation.mode === "dedicated_executors";
            return decideChannelAdmission({
              userId, intake, settings, accountTaskPermission: registry.accounts().channelTaskPermission(userId), consoleIsolated: consoleLocalExecutionDisabled,
              isolation: dedicated && personalService !== null ? await personalService.executorIsolation(userId) : { dedicated: false, live: false, boundaryVerified: false },
            });
          },
          // The loader ignores the revision; the coordinator compares the loaded revision itself.
          loadAgent: (ref) => loadTenantAgentDefinition(options.paths, { ...ref, revision: 0 }),
          answerOnlyInstallation: (installationId) => registry.getInstallation(installationId)?.taskMode === "answer_only",
          policyFor: () => defaultPersonalTaskPolicy(),
          streaming: createChannelStreamingPorts({
            service: personalService,
            getConnection: (connectionId, userId) => {
              const file = tenantRegistryFile(options.paths, userId);
              const tenant = file === null ? null : Registry.openReadOnly(file);
              try { return tenant?.getConnection(connectionId) ?? registry.getConnection(connectionId); }
              finally { tenant?.close(); }
            },
            verdictPath: join(options.paths.root, "control", "task-card-verdict.json"),
          }),
        });
        // The initiator's explicit Console decision is the only path that may publish a tainted result.
        personalService.setScheduleConversations(schedules, (userId, input) => schedules.admitOccurrence(userId, input, id => coordinator.admitScheduleIntake(id)));
        personalService.setChannelPublisher(coordinator);
        const questionQueue = questionActionQueue = new QuestionCardActionQueue(personalRoot);
        questionActionConsumer = createQuestionCardActionConsumer({ queue: questionQueue, ledger, registry, scopedRegistry: scheduleRegistryFacts(options.paths, registry), log: new RunEventLog(personalRoot),
          isUserEnabled: userId => registry.accounts().getUser(userId)?.enabled === true,
          resolveSender: sender => sender.subjectKind === "account" ? null : registry.accounts().dingtalkBindings().resolve({ clientId: sender.clientId, corpId: sender.corpId, subjectKind: sender.subjectKind, subjectId: sender.subjectId }),
          replyChoice: (userId, requestId, token, choiceIndex) => personalService!.replyQuestionChoice(userId, requestId, token, choiceIndex),
        });
        questionActionConsumer.start();
        const loopSharing = new WorkbenchGroupSharing({registry, catalog:agentCatalog, ledger:()=>channelLedger, accountChoices:()=>[]});
        workbenchLoopTransport = new WorkbenchLoopTransport(personalRoot);
        workbenchLoopConsumer = startWorkbenchLoopConsumer({transport:workbenchLoopTransport,ledger,coordinator,service:personalService,rooms:workbenchRooms,sharing:loopSharing,catalog:agentCatalog,registry,paths:options.paths});
        const loopService = personalService;
        const directLoop = (loop: import("../loops/store.ts").LoopRecord) => {
          const provider = (loop.source as { request?: { source?: { provider?: string } } } | null)?.request?.source?.provider;
          return provider === "web" || provider === "mcp" || provider === "agent";
        };
        loopScheduler = new LoopScheduler(loopService.loops(), {
          ready: async loop => directLoop(loop) || await coordinator.canAdmitLoopCycle(loop),
          canClaimNow: loop => directLoop(loop) || coordinator.canClaimLoopCycleNow(loop),
          authorize: async loop => directLoop(loop) ? loopService.personalLoopAuthorized(loop) : coordinator.validateLoopSource(loop),
          admit: loop => directLoop(loop) ? loopService.admitPersonalLoopCycle(loop) : coordinator.admitLoopCycle(loop),
          // A cycle durably parked on a question is waiting for its owner, not an uncertain run to block at takeover.
          parked: loop => loop.requestId !== null && (loopService.hasParkedTask(loop.requestId) || loopService.hasLiveRun(loop.requestId)),
        });
        loopScheduler.recover();
        const activeLoopScheduler = loopScheduler;
        // Loop tools and store operations are fenced by generation; only claiming cycles needs the lease. A run is fenced off only after this scheduler lost a lease it held,
        // so a run admitted right after a restart (the previous process's lease still unexpired) keeps its loop tools.
        personalService.setLoopLeaseGuard(() => !activeLoopScheduler.lostLease());
        // Detached agent_call children report back to the conversation that dispatched them; calls that did not survive a restart settle first.
        personalService.bindDetachedChannel({ conversationOf: requestId => coordinator.agentCallConversation(requestId), notify: callId => coordinator.notifyAgentCallSettled(callId) });
        // C3: runs a previous process left executing are settled once as interrupted (the lazy read path stays as the fallback), then detached calls reconcile.
        personalService.settleInterruptedRuns();
        personalService.reconcileDetachedCalls();
        coordinator.start();
        loopScheduler.start();
      } catch {
        console.warn("VoxLoom channel_tasks_unavailable");
        await closeChannelTasks();
      }
    }
    /** Bounds a request's body by its route, before anything reads it. A response is a refusal. */
    const boundRequest = async (request: Request): Promise<Request | Response> => {
      if (!isSkillLibraryUploadRequest(request) && !isKbCreatePath(new URL(request.url).pathname) && !isAgentBundleUpload(request, new URL(request.url).pathname) && !isGroupBlobUpload(request, new URL(request.url).pathname) && !isRunFileUpload(request, new URL(request.url).pathname) && request.body !== null) {
        // The inbound MCP endpoint carries base64 task attachments (submit_task.files) and keeps its own, larger bound.
        const bodyPath = new URL(request.url).pathname;
        const bodyLimit = isRunImagesCandidate(request, bodyPath) || isRunTransfer(request, bodyPath) ? RUN_REQUEST_MAX_BYTES
          : bodyPath === `${AGENT_API_PATH}/runs` || bodyPath === MCP_INBOUND_PATH ? MCP_MAX_REQUEST_BYTES
          : request.method === "POST" && /^\/api\/admin\/v1\/agents\/[^/]+\/host-skills$/u.test(bodyPath) ? HOST_SKILLS_BODY_LIMIT
          : MAX_BODY_BYTES;
        const declared = request.headers.get("content-length");
        if (declared !== null && (!Number.isSafeInteger(Number(declared)) || Number(declared) < 0 || Number(declared) > bodyLimit)) {
          return jsonResponse(413, { code: "payload_too_large", message: "Request body is too large." });
        }
        // Chunked requests and in-process callers need not declare a length. Bound actual bytes
        // before handing them to JSON routes or forwarding them into an account worker.
        const reader = request.body.getReader();
        const chunks: Uint8Array[] = []; let size = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > bodyLimit) {
              await reader.cancel();
              return jsonResponse(413, { code: "payload_too_large", message: "Request body is too large." });
            }
            chunks.push(chunk.value);
          }
        } catch { return jsonResponse(400, { code: "invalid_request", message: "Request body could not be read." }); }
        finally { reader.releaseLock(); }
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return new Request(request, { body: bytes });
      }
      return request;
    };
    const server = Bun.serve<RealtimeSocketData>({
      hostname,
      port,
      // The skill upload route is the one multipart route; everything else keeps the small JSON cap (see below).
      maxRequestBodySize: SKILL_UPLOAD_BODY_LIMIT,
      fetch: async (request, bunServer) => {
        // Informational only (login-link used_ip); test doubles may not implement requestIP.
        const peer = typeof bunServer?.requestIP === "function" ? bunServer.requestIP(request)?.address : undefined;
        const bounded = await boundRequest(request);
        if (bounded instanceof Response) return bounded;
        request = bounded;
        if (peer !== undefined) requestAddresses.set(request, peer);
        const response = await handleRequest(request, admin, registry, token, origin, loopback, accountContext, options.paths.root, options.paths.root);
        const realtime = takeRealtime(request);
        if (realtime !== null && bunServer.upgrade(request, { data: realtime })) return undefined;
        return await versionTelemetryErrorResponse(request, response);
      },
      websocket: { ...realtimeSocket, maxPayloadLength: REALTIME_MESSAGE_MAX_BYTES, idleTimeout: 120 },
    });
    stopServer = async () => { await server.stop(true); };
    origin = publicOrigin ?? `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`;
    // Only a public origin is useful to other processes; a loopback console would publish dead links for phones.
    if (publicOrigin !== null && !accountContext.worker) {
      publishConsoleOrigin(options.paths.root, origin, process.pid);
      originPublished = true;
    }
    if (!accountContext.worker) {
      accountContext.auth = new AccountHttp(registry.accounts(), origin, {
        resolveAgent: (userId, ref) => agentResolver?.get(userId, ref) ?? null,
        afterRegister: (userId) => {
          if (closed) return;
          prepareAccountTenant(options.paths, userId);
          return knowledge?.reconcile();
        },
        platformPaths: options.paths,
        ...(options.registration === "closed" ? { registrationClosed: true } : {}),
        refuseLogin: username => visitors.has(username),
        robotNames: () => registry.listConnections().filter(item => item.provider === "dingtalk" && item.enabled).map(item => item.displayName),
        notifyIdentity: (identity, dedupeKey, text) => channelCoordinator?.notifyIdentity(identity, dedupeKey, text) ?? false,
        // Retain the source unconditionally: no asynchronous empty-account check can race with new task admission.
      });
      if (serveWebUi) {
        accountContext.loginLinks = new LoginLinkHttp({
          store: registry.accounts(), auth: accountContext.auth,
          ...(personalService === null ? {} : { authorize: (userId: string, provider: string) => personalService!.authorize(userId, provider as "a1") }),
          // A used link used again: warn the person it was issued to, in their private chat.
          onReplay: ({ identity, linkId }) => { channelCoordinator?.notifyIdentity(identity, `login_link_replayed:${linkId}`, LOGIN_LINK_REPLAY_DM); },
          clientIp: request => requestAddresses.get(request) ?? null,
        });
      }
      grantStore = GrantStore.open(options.paths.root);
      accountContext.grants = createGrantAdminHandler(new GrantAdminService(grantStore, registry, skillGrantLevelsAt(options.paths.root)));
      accountContext.grantShares = new GrantAccountHttp({ auth: accountContext.auth, store: grantStore, registry, origin });
      const dwsExport = personalService?.dwsExport() ?? null;
      accountContext.kbCreate = new KbCreateService({ ...(dwsExport === null ? {} : { collector: new DwsDingTalkCollector({ runner: dwsExport }) }), ...options.kbCreate, dataRoot: options.paths.root,
        setDiscoverable: (accountId, kbId) => {
          if (registry.accounts().getUser(accountId)?.enabled !== true) throw new Error("account_disabled");
          registry.knowledgeOffers().set(accountId, kbId, true);
        },
      });
      accountContext.kbCreate.start();
      accountContext.knowledgeDeletion = new ManagedKnowledgeDeletion({ paths: options.paths, registry, shares: knowledgeShares! });
      accountContext.knowledgeShares = new KnowledgeSharesHttp({ auth: accountContext.auth, service: knowledgeShares!, offers: knowledgeOffers!, origin });
      accountContext.agentExports = new AgentExportsHttp({ auth: accountContext.auth, service: agentExports!, origin });
      accountContext.agentExportAdmin = createAgentExportAdminHandler(agentExports!);
      accountContext.capabilityShares = new CapabilityShares({ auth: accountContext.auth, registry, origin,
        ...(knowledgeShares === null ? {} : { knowledgeShares }),
        pluginName: pluginId => personalService?.pluginDisplayName(pluginId) ?? null,
        sharedServer: (accountId, serverId) => {
          const tenant = prepareAccountTenant(options.paths, accountId);
          const config = readSettings(tenant.paths).mcpServers.find((item) => item.serverId === serverId);
          if (config === undefined) return null;
          const view = mcpCredentialView(config, CredentialStore.open(tenant.paths.credentialsFile).getMcpCredential(serverId));
          return {
            label: config.label,
            credential: {
              state: view.state,
              bearer: view.bearer === null ? null : { last4: view.bearer.last4, updatedAt: view.bearer.updatedAt },
              headers: view.headers.filter((header) => header.configured).map(({ name, last4, updatedAt }) => ({ name, last4, updatedAt })),
            },
          };
        },
        });
      accountContext.personal = new PersonalHttp({ origin, allowOrigin: request => originAllowed(request, origin, loopback), auth: accountContext.auth, service: personalService!, plugins: personalService!.plugins(),
        ...(twinHost === null ? {} : { twin: twinHost, twinInstances: twinHost.instanceHttp }),
        agents: userId => agentResolver!.list(userId),
        models: userId => listTenantModels(options.paths, userId, hostAcpPresets()),
        ownedAgentGrants: (userId, agentId) => agentResolver!.grantsOfOwnAgent(userId, agentId),
        ownedAgentRecord: (userId, agentId) => {
          if (!agentResolver!.ownsAgent(userId, agentId)) return null;
          const names = new Map(agentResolver!.list(userId).map(view => [`${view.ownerAccountId}/${view.agentId}`, view.name] as const));
          return personalService!.agentCollaborationRecord(userId, agentId, caller => names.get(`${caller.ownerAccountId}/${caller.agentId}`) ?? null);
        },
        agentGrantsFor: (userId, refs) => agentResolver!.grantsFor(userId, refs),
        schedules: createSchedulesPort(personalService!.schedules(), Date.now, (record, userId) => personalService!.assertScheduleGroupOwner(record, userId), (userId, agent) => personalService!.assertScheduleCreate(userId, agent)),
        runEvents: { log: personalService!.runEventLog, approvalActive: (taskId) => personalService!.runEventApproval(taskId) } });
      if (taskConnector !== null) { const running = taskConnector; accountContext.connector = new ConnectorHttp({ auth: accountContext.auth, store: running.store, config: () => running.config, capabilities: id => running.router.declaredCapabilities.get(id) }); }
      if (personalService !== null && featureEnabled("a2a")) {
        const service = personalService;
        const resolver = agentResolver;
        const catalog = accountContext.catalog;
        const accounts = registry.accounts();
        service.setA2aInviteLabelResolver((userId, tokenId) => accounts.getA2aInviteMetadata(userId, tokenId)?.label ?? null);
        service.setA2aCallerLive((userId, agentId, caller) => a2aKeyLive(accounts.getA2aInviteMetadata(userId, caller), userId, agentId));
        const defaultIngress = options.a2aIngress ?? options.sshA2aIngress;
        const a2aOrigin = options.a2aIngress?.origin ?? origin;
        const a2a = accountContext.a2a = new A2aInboundServer({
          origin: a2aOrigin, service, store: service.a2aInbound(),
          ...(options.sshA2aIngress === undefined ? {} : { privateCardOrigin: options.sshA2aIngress.origin }),
          authenticate: (request, audience) => {
            const raw = /^Bearer ([^\s]+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
            return raw === undefined ? null : accounts.getA2aAccessToken(raw, audience);
          },
          resolveAgent: (userId, ref) => resolver?.get(userId, ref) ?? null,
          onApprovalNeeded: notice => agentEvents.publish(notice.ownerAccountId, { type: "a2a.approval", taskId: notice.taskId, ownerAccountId: notice.ownerAccountId, approvals: notice.approvals }),
          onTaskSettled: notice => {
            const friendly = normalizeA2aTaskState(notice.state);
            agentEvents.publish(notice.ownerAccountId, {
              type: "a2a.inbound",
              ownerAccountId: notice.ownerAccountId,
              agentId: notice.agentId,
              taskId: notice.taskId,
              state: friendly,
            });
            try {
              const effectiveMode = service.effectiveA2aInboundMode(notice.ownerAccountId, notice.agentId);
              const invite = accounts.getA2aInviteMetadata(notice.ownerAccountId, notice.tokenId);
              const shouldWake = effectiveMode === "thread" || (effectiveMode === "context" && invite?.wakeOnInbound === true);
              if (shouldWake) {
                const exchange = service.a2aInboxGet(notice.ownerAccountId, { ownerAccountId: notice.ownerAccountId, agentId: notice.agentId }, notice.taskId);
                if (exchange !== null) {
                  service.enqueueA2aWake(notice.ownerAccountId, {
                    agent: { ownerAccountId: notice.ownerAccountId, agentId: notice.agentId },
                    taskId: notice.taskId,
                    callerLabel: exchange.callerLabel,
                    outcome: friendly === "completed" ? "completed" : friendly === "cancelled" ? "cancelled" : "failed",
                    reason: friendly,
                    requestExcerpt: exchange.requestExcerpt,
                    answerExcerpt: exchange.answerExcerpt,
                  });
                }
              }
            } catch { /* an optional wake must never interfere with inbound A2A settlement */ }
          },
          publishedAgent: (agentId, audience) => {
            for (const row of catalog?.rows() ?? []) {
              if (row.agentId !== agentId || !row.enabled || row.kind !== "local" || (!row.a2aPublished && audience !== options.sshA2aIngress?.origin)) continue;
              if (defaultIngress?.ownerId !== undefined && row.ownerAccountId !== defaultIngress.ownerId) continue;
              return { ownerAccountId: row.ownerAccountId, view: { ownerAccountId: row.ownerAccountId, agentId: row.agentId, revision: row.revision, name: row.name,
                access: row.pzoneAccess, serviceProfile: row.serviceProfile, kind: row.kind, a2aCardUrl: row.a2aCardUrl === "" ? null : row.a2aCardUrl, a2aAuth: row.a2aAuth, a2aPublished: row.a2aPublished, maxTaskRuntimeSeconds: row.maxTaskRuntimeSeconds } };
            }
            return null;
          },
        });
        for (const configured of [options.a2aIngress, options.sshA2aIngress]) {
          if (configured === undefined) continue;
          const { hostname, port, tls } = configured;
          const ingress = Bun.serve({
            hostname, port, tls, idleTimeout: 0,
            // The group link carries files in ranges of up to 8 MiB (src/groups/blob-http.ts); the A2A routes keep their own bounds. G5: the PUBLIC listener
            // serves the group link too (other people's engines), with the same bounds: its routes need a bearer token minted for one (group, engine) or an invitation secret.
            maxRequestBodySize: BLOB_CHUNK_MAX_BYTES + 64 * 1024,
            async fetch(request) {
              if (configured.ownerId !== undefined && groupLinkHandler !== null) { const linked = await groupLinkHandler(request); if (linked !== null) return linked; }
              if (configured.ownerId !== undefined && contactLinkHandler !== null) { const answered = await contactLinkHandler(request); if (answered !== null) return answered; }
              return await a2a.handle(request, configured.origin) ?? new Response(null, { status: 404 });
            },
          });
          const stopPrevious = stopA2aIngress;
          stopA2aIngress = async () => { await ingress.stop(true); await stopPrevious?.(); };
        }
        // An inbound task's run events stay on disk until the A2A projection has delivered the terminal.
        service.setRunEventRetain(taskId => a2a.retains(taskId));
        // Restart: finish or keep following inbound tasks whose terminal was never projected.
        void a2a.resume().catch(() => undefined);
      }
      await twinHost?.start();
      const reconcile = () => {
        if (closed) return;
        void knowledge?.reconcile();
        // Startup pass and periodic retry of rows left pending by supervisor failures.
        reconcileKnowledgeProvisions();
        if (workerReconcile !== null) return;
        const pending = Promise.resolve().then(async () => {
          if (!closed) { await accountContext.workers!.reconcile(); nudgeAgentEvents(); }
        }).catch(() => {}).finally(() => {
          if (workerReconcile === pending) workerReconcile = null;
        });
        workerReconcile = pending;
      };
      reconcile();
      reconcileTimer = setInterval(reconcile, 5000);
      reconcileTimer.unref?.();
    }
    if (accountContext.worker) {
      // A worker accepts the trusted principal header only with its own private console token, and only for the account
      // this process owns. A vlu_ bearer (direct call, never the parent's forward) must also resolve to that account.
      const ownAccountId = process.env.VOXLOOM_ACCOUNT_ID ?? null;
      accountContext.mcpInbound = new McpInboundHttp({
        authenticate: (request): McpAuthResult => {
          const bearer = /^Bearer ([^\s]+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
          const header = request.headers.get("x-voxloom-mcp-principal");
          if (header !== null) {
            if (ownAccountId === null || header !== ownAccountId) return { ok: false, status: 403, code: "forbidden", message: "The trusted principal does not match this account." };
            if (bearer !== token) return { ok: false, status: 401, code: "unauthorized", message: "Worker authorization is required." };
            const user = registry.accounts().getUser(ownAccountId);
            // The parent marks a frozen call the owner approved (and host-env localPath allowance); only the worker token above can carry them.
            const channelHeader = request.headers.get("x-voxloom-channel");
            const channel = channelHeader === "chat" || channelHeader === "app" ? channelHeader : undefined;
            return {
              ok: true,
              principal: {
                userId: ownAccountId,
                displayName: user?.displayName ?? ownAccountId,
                worker: true,
                ...(channel === undefined ? {} : { channel }),
                ...(request.headers.get("x-voxloom-owner-confirmed") === "1" ? { ownerConfirmed: true as const } : {}),
                ...(request.headers.get("x-voxloom-allow-local-skill-path") === "1" ? { allowLocalSkillPath: true as const } : {}),
              },
            };
          }
          // Workers are internal: only the parent's worker token plus its trusted principal header are accepted.
          // A personal vlu_ token is validated by the parent (platform audience), never here.
          return { ok: false, status: 401, code: "unauthorized", message: "Worker authorization is required." };
        },
        // Conversations open straight on the worker's own Registry (the Workbench adapter is not reachable from here).
        execute: (principal, name, args) => executeTenantTool(name, args, principal, {
          admin, accounts: registry.accounts(), ownerAccountId: ownAccountId ?? principal.userId, provisionsRoot: options.paths.root,
          workbench: registryWorkbenchOpener(registry, { accountWorker: true }),
          ...(principal.allowLocalSkillPath === true ? { allowLocalSkillPath: true } : {}),
        }),
      });
    }
    if (!accountContext.worker && personalService !== null && agentResolver !== null) {
      const service = personalService;
      const resolver = agentResolver;
      /**
       * Group grants live in the platform accounts DB; a tenant worker cannot see them, so delete must be
       * refused here before it is forwarded. Other references (installations, teams, schedules) stay in the tenant.
       */
      const platformTenantRefusal = (name: string, args: Record<string, unknown>, principal: McpPrincipal): ToolOutcome | null => {
        if ((name === "install_library_skill" || name === "update_library_skill") && args.localPath !== undefined && !isHostEnvMode()) {
          return toolError("unavailable", "Installing or updating library skills from localPath is only available in personal host-env mode.");
        }
        if (name !== "delete_agent") return null;
        const ref = parseAgentRef(args.ref);
        if (ref === null) return null;
        if (ref.ownerAccountId !== principal.userId) return toolError("not_found", "Agent not found or not owned by this principal.");
        try {
          if (accountContext.agentHasGroupGrant!(ref.ownerAccountId, ref.agentId)) {
            return toolError("agent_referenced", "The Agent is still granted to a group; remove that grant before deleting it.");
          }
        } catch { return toolError("unavailable", "Agent references could not be checked; deletion was not performed."); }
        return null;
      };
      const tenantClient = createTenantToolClient({
        workers: accountContext.workers,
        paths: options.paths,
        runtimeConfig,
        platformRefusal: platformTenantRefusal,
        allowLocalSkillPath: () => isHostEnvMode(),
        afterCall: nudgeAgentEvents,
      });
      const a2aAdmin: A2aAdminPort = {
        preview: (input) => previewA2aTarget({ ...input, p2pFetchFor }),
        importAgent: async (principal, input) => {
          const previewed = await previewA2aTarget({
            cardUrl: input.cardUrl,
            ...(input.bearerToken === undefined ? {} : { token: input.bearerToken }),
            ...(input.certPin === undefined ? {} : { certPin: input.certPin }),
            ...(input.peerPublicKey === undefined ? {} : { peerPublicKey: input.peerPublicKey }),
            ...(input.relayUrl === undefined ? {} : { relayUrl: input.relayUrl }),
            ...(input.relayCertPin === undefined ? {} : { relayCertPin: input.relayCertPin }),
            allowPrivate: input.allowPrivate === true,
            p2pFetchFor,
          });
          if (input.auth === "bearer" && !previewed.keyVerified) {
            throw new A2aPreviewError("invalid_request", "The peer rejected the provided A2A access key.");
          }
          const skills = input.skills ?? previewed.skills.map(s => s.id || s.name).filter(Boolean).slice(0, 64);
          const description = input.description ?? previewed.description;
          const created = await tenantClient.invokeInternal(principal, "import_a2a_agent_record", {
            displayName: input.name,
            a2aCardUrl: previewed.cardUrl,
            a2aAuth: input.auth,
            a2aSkills: skills,
            a2aCertPin: input.certPin ?? "",
            a2aAllowPrivate: input.allowPrivate === true,
            a2aPeerPublicKey: input.peerPublicKey ?? "",
            a2aRelayUrl: input.relayUrl ?? "",
            a2aRelayCertPin: input.relayCertPin ?? "",
            description,
            startDisabled: input.auth === "bearer",
          });
          if (created.isError) {
            const msg = typeof (created.payload as { message?: unknown })?.message === "string"
              ? (created.payload as { message: string }).message : "Failed to persist imported A2A Agent.";
            throw new Error(msg);
          }
          const createdPayload = created.payload as { agentId: string; revision: number };
          let finalRevision = createdPayload.revision;
          if (input.auth === "bearer" && input.bearerToken !== undefined) {
            const tenant = prepareAccountTenant(options.paths, principal.userId).paths;
            CredentialStore.open(tenant.credentialsFile).putA2aToken(`${principal.userId}/${createdPayload.agentId}`, input.bearerToken);
            const enabled = await tenantClient.invokeInternal(principal, "enable_a2a_agent_record", {
              agentId: createdPayload.agentId,
              expectedRevision: finalRevision,
            });
            if (enabled.isError) throw new Error("Failed to enable imported A2A Agent.");
            finalRevision = (enabled.payload as { revision: number }).revision;
          }
          return {
            agentId: createdPayload.agentId,
            revision: finalRevision,
            ref: `${principal.userId}/${createdPayload.agentId}`,
            name: input.name,
            kind: "a2a" as const,
            auth: input.auth,
            host: previewed.host,
            pinned: previewed.pinned,
            allowPrivate: input.allowPrivate === true,
            skills,
          };
        },
        refreshAgent: async (principal, input) => {
          const file = tenantRegistryFile(options.paths, principal.userId);
          if (file === null) throw new Error("not_found");
          const ownedReg = Registry.openReadOnly(file);
          let agent;
          try { agent = ownedReg?.getAgent(input.agentId) ?? null; } finally { ownedReg?.close(); }
          if (agent === null || agent.kind !== "a2a") throw new Error("not_found");
          if (input.expectedRevision !== undefined && agent.revision !== input.expectedRevision) throw new Error("revision_conflict");
          let token: string | undefined;
          if (agent.a2aAuth === "bearer") {
            const tenant = prepareAccountTenant(options.paths, principal.userId).paths;
            if (existsSync(tenant.credentialsFile)) {
              token = CredentialStore.open(tenant.credentialsFile).getA2aToken(`${principal.userId}/${agent.agentId}`) ?? undefined;
            }
          }
          const previewed = await previewA2aTarget({
            cardUrl: agent.a2aCardUrl,
            ...(token === undefined ? {} : { token }),
            ...(agent.a2aCertPin === "" ? {} : { certPin: agent.a2aCertPin }),
            ...(agent.a2aPeerPublicKey === "" ? {} : { peerPublicKey: agent.a2aPeerPublicKey }),
            ...(agent.a2aRelayUrl === "" ? {} : { relayUrl: agent.a2aRelayUrl }),
            ...(agent.a2aRelayCertPin === "" ? {} : { relayCertPin: agent.a2aRelayCertPin }),
            allowPrivate: agent.a2aAllowPrivate,
            p2pFetchFor,
          });
          const skills = previewed.skills.map(s => s.id || s.name).filter(Boolean).slice(0, 64);
          const updated = await tenantClient.invokeInternal(principal, "refresh_a2a_agent_record", {
            agentId: agent.agentId,
            expectedRevision: input.expectedRevision ?? agent.revision,
            description: previewed.description,
            a2aSkills: skills,
          });
          if (updated.isError) {
            const code = (updated.payload as { code?: unknown })?.code;
            throw new Error(typeof code === "string" ? code : "refresh_failed");
          }
          const payload = updated.payload as { agentId: string; revision: number; name: string; a2aSkills: string[]; description: string };
          return {
            agentId: payload.agentId,
            revision: payload.revision,
            ref: `${principal.userId}/${payload.agentId}`,
            name: payload.name,
            skills: payload.a2aSkills,
            description: payload.description,
          };
        },
        listInvites: (userId, agentRefFilter) => {
          const rows = registry.accounts().listA2aInvites(userId, ref => accountContext.catalog?.get(ref)?.name ?? null);
          return agentRefFilter === undefined ? rows : rows.filter(row => row.agentRef === agentRefFilter);
        },
        revokeInvite: (userId, tokenId) => {
          try {
            registry.accounts().revokeA2aInvite(userId, tokenId);
            return true;
          } catch (error) {
            if (error instanceof AccountError && error.code === "TOKEN_NOT_FOUND") return false;
            throw error;
          }
        },
      };
      let dingtalkBots: DingTalkBotService | null = null;
      const friendDesk = new FriendDesk({ publish: (accountId, askId) => agentEvents.publish(accountId, { type: "friend.asked", askId }) });
      /** One ControlContext per call, shared by the MCP surface and the in-conversation voxloom_admin entry. */
      const baseContextFor = (principal: McpPrincipal): ControlContext => ({
            principal, service,
            ...(principal.anonymous === true || principal.guest === true ? {} : { a2aAdmin }),
            ...(principal.anonymous === true || principal.guest === true ? {} : (m => m === null ? {} : { personalMemory: m })(service.personalMemoryService())),
            ownerLabel: (id: string) => registry.accounts().getUser(id)?.username ?? null,
            ...(principal.anonymous === true || principal.guest === true ? {} : { accounts: {
              authorize: (userId: string, provider: string) => service.authorize(userId, provider as never),
              check: (userId: string, provider: string) => service.check(userId, provider as never),
              revoke: (userId: string, provider: string) => service.revoke(userId, provider as never),
            } }),
            // Read at call time: the KbCreateService is created after this closure. Receipts live in the platform account store beside the root-level job store.
            ...(principal.anonymous === true || principal.guest === true ? {} : { knowledgeJobs: { port: accountContext.kbCreate ?? null, accounts: registry.accounts() } }),
            ...(principal.anonymous === true || principal.guest === true || knowledgeShares === null ? {} : { knowledgeShares: {
              list: (userId: string) => knowledgeShares.list(userId),
              withdraw: (userId: string, shareId: string) => knowledgeShares.withdraw(userId, shareId),
            } }),
            ...(principal.anonymous === true || principal.guest === true || agentExports === null ? {} : { agentExports: {
              list: (userId: string) => agentExports.list(userId),
              create: (userId: string, input: { agentId: string; knowledgeKbIds?: string[]; note?: string }) => agentExports.create(userId, input),
              withdraw: (userId: string, exportId: string) => agentExports.withdraw(userId, exportId),
            } }),
            ...(principal.anonymous === true || principal.guest === true ? {} : { settingsPaths: prepareAccountTenant(options.paths, principal.userId).paths }),
            // Read at call time: the robots start after this closure.
            ...(principal.anonymous === true || principal.guest === true || dingtalkBots === null ? {} : { dingtalkBots }),
            ...(principal.anonymous === true || principal.guest === true ? {} : { friends: friendDesk }),
            ...(principal.anonymous === true || principal.guest === true ? {} : { models: () => listTenantModels(options.paths, principal.userId, hostAcpPresets()), knowledge: {
              list: async (userId: string) => await listVisibleKnowledge(visibleKnowledgeContextFor(userId)),
              query: async (userId: string, ref: string, question: string) =>
                await queryVisibleKnowledge(visibleKnowledgeContextFor(userId), ref, question),
            }, ownedAgents: () => {
              const file = tenantRegistryFile(options.paths, principal.userId);
              if (file === null) return [];
              const owned = Registry.openReadOnly(file);
              if (owned === null) throw new McpToolError("unavailable", "The account Agent registry is unavailable.");
              try { return owned.listAgents(); } finally { owned.close(); }
            }, teams: (userId: string) => new TeamResolver(options.paths, registry.accounts()).teamsOfFresh(userId) }),
            ...(principal.anonymous === true || principal.guest === true ? {} : {
              allowStdioMcp: isHostEnvMode(),
              allowLocalSkillPath: isHostEnvMode(),
              mcpOAuth: {
                start: async (p, serverId) => {
                  const tenantPaths = prepareAccountTenant(options.paths, p.userId).paths;
                  return await mcpOAuth.start({ principal: p.userId, serverId, paths: tenantPaths, store: CredentialStore.open(tenantPaths.credentialsFile) });
                },
              },
            }),
            agents: { list: id => resolver.list(id), get: (id, ref) => resolver.get(id, ref),
              publicList: id => resolver.publicList(id), getPublic: ref => resolver.getPublic(ref),
              discoverPublic: () => resolver.discoverPublic() },
      });
      /** Operator status is the platform's `operatorAccounts` setting, read fresh on every call; nothing the caller carries is trusted. */
      const isOperatorAccount = (userId: string): boolean => {
        if (userId === "") return false;
        try { return readSettings(options.paths).operatorAccounts.includes(userId); } catch { return false; }
      };
      const executorRefreshSummary = () => {
        const supervised = options.executor?.mode === "local";
        const work = currentExecutorWork();
        const busy = work.liveRuns > 0;
        // The write is done by the time its outcome is summarised: replace an idle executor now rather than at the next watcher tick, so a run
        // started right after "model added" does not meet the old executor. (Deferred after the summary was computed from the same reading.)
        if (supervised) setTimeout(() => options.executor?.modelSync?.nudge(), 0);
        return {
          restartRequired: !supervised,
          executorRefresh: !supervised ? "restart_required" as const : busy ? "deferred" as const : "immediate" as const,
          ...(supervised && busy ? { executorBusy: { liveRuns: work.liveRuns } } : {}),
        };
      };
      const platformPort = (): PlatformPort => ({
        accounts: registry.accounts(), admin, paths: options.paths, provisionsRoot: options.paths.root,
        catalogHas: (ref) => accountContext.catalog?.get(ref) != null,
        onAccountDisabled: (userId) => { revokeLlmProxyToken(options.paths.root, userId); accountContext.knowledge?.reconcile(); },
        onGroupMembersChanged: () => accountContext.knowledge?.reconcile(),
        readSettings: () => readSettings(options.paths),
        writeSettings: (patch) => writeSettings(options.paths, patch),
        ...(agentExports === null ? {} : { agentExports: {
          list: (state) => agentExports.listSubmitted(state), get: (exportId) => agentExports.get(exportId),
          platformModels: () => agentExports.platformModels(),
          import: (exportId, input) => agentExports.import(exportId, input), reject: (exportId, reason) => agentExports.reject(exportId, reason),
        } }),
        defaultModel: () => readProvisionsRoot(options.paths.root).defaultModel,
        modelProvider: (providerId) => {
          const found = readProvisionsRoot(options.paths.root).providers.find(provider => provider.providerId === providerId);
          return found === undefined ? null : { label: found.label, models: [...found.models] };
        },
        modelProviderDetail: (providerId) => {
          const root = readProvisionsRoot(options.paths.root);
          const found = root.providers.find(provider => provider.providerId === providerId);
          return found === undefined ? null : {
            providerId: found.providerId,
            label: found.label,
            baseUrl: found.baseUrl,
            apiFormat: found.apiFormat,
            apiKeyConfigured: found.apiKey !== "",
            models: [...found.models],
            sharedModels: [...found.sharedModels],
            revision: root.revision,
          };
        },
        addModelProvider: async (input, setup) => {
          const added = await addSharedProviderRoot(options.paths.root, input, setup);
          if (!added.ok) return added;
          // The supervised local executor (`voxloom up`) replaces itself when the model configuration changes; any other executor
          // (a service-managed one, `voxloom console`) reads it when it starts or reconnects, so the owner has to restart it.
          // For the supervised executor the replacement waits until nothing runs and nothing is parked on it (up.ts): say which case this is.
          return { ok: true as const, created: added.created, defaultModel: added.defaultModel === null ? null : { providerId: added.defaultModel.providerId, model: added.defaultModel.model },
            defaultModelSet: added.defaultModelSet, ...executorRefreshSummary() };
        },
        updateModelProvider: async (input) => {
          let created = false;
          let defaultModelSet = false;
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            if (input.revision !== undefined && current.revision !== input.revision) {
              return { status: 409 as const, failure: { code: "revision_conflict", message: "模型提供方配置已变化，请重新读取后再试。" } };
            }
            const existing = current.providers.find(provider => provider.providerId === input.providerId) ?? null;
            created = existing === null;
            const resolved = resolveEffectiveProviderPatch(input, existing === null ? null : {
              providerId: existing.providerId, label: existing.label, baseUrl: existing.baseUrl, apiFormat: existing.apiFormat,
              apiKeyConfigured: existing.apiKey !== "", models: [...existing.models], sharedModels: [...existing.sharedModels], revision: current.revision,
            });
            if (!resolved.ok) {
              const errPayload = resolved.error.payload as { code?: string; message?: string };
              return { status: 400 as const, failure: { code: errPayload.code ?? "invalid_arguments", message: errPayload.message ?? "Invalid provider update." } };
            }
            let payload = withProviderProvision(current, {
              providerId: input.providerId,
              label: resolved.label,
              baseUrl: resolved.baseUrl,
              apiKey: existing?.apiKey ?? "",
              apiFormat: resolved.apiFormat,
              ...(existing?.requestProfile === undefined ? {} : { requestProfile: existing.requestProfile }),
              ...(existing?.runtimeSettings === undefined ? {} : { runtimeSettings: existing.runtimeSettings }),
              models: resolved.models,
              sharedModels: resolved.sharedModels,
              ...(resolved.reasoning === undefined ? {} : { reasoning: resolved.reasoning }),
              ...(resolved.modelCapabilities === undefined ? {} : { modelCapabilities: resolved.modelCapabilities }),
            });
            if (current.defaultModel === null && resolved.sharedModels.length > 0) {
              payload = withDefaultModel(payload, { providerId: input.providerId, model: resolved.sharedModels[0]! });
              defaultModelSet = true;
            }
            return { status: 200 as const, payload };
          });
          if (!("payload" in result)) {
            const failObj = result.failure as { code?: string; message?: string };
            const code = failObj.code ?? "invalid_arguments";
            return {
              ok: false as const,
              code,
              message: code === "platform_model_in_use"
                ? "有 Agent 正在使用该模型提供方的模型，请先调整相关 Agent 的模型配置后再试。"
                : (failObj.message ?? "模型提供方更新失败。"),
            };
          }
          const updated = result.payload.providers.find(provider => provider.providerId === input.providerId)!;
          return {
            ok: true as const,
            created,
            revision: result.payload.revision,
            provider: {
              providerId: updated.providerId, label: updated.label, baseUrl: updated.baseUrl, apiFormat: updated.apiFormat,
              apiKeyConfigured: updated.apiKey !== "", models: [...updated.models], sharedModels: [...updated.sharedModels],
              ...(updated.modelCapabilities && Object.keys(updated.modelCapabilities).length > 0 ? { modelCapabilities: structuredClone(updated.modelCapabilities) } : {}),
            },
            defaultModel: result.payload.defaultModel === null ? null : { providerId: result.payload.defaultModel.providerId, model: result.payload.defaultModel.model },
            defaultModelSet,
            ...executorRefreshSummary(),
          };
        },
        rotateModelProviderKey: async (input) => {
          let label = input.providerId;
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            if (input.revision !== undefined && current.revision !== input.revision) {
              return { status: 409 as const, failure: { code: "revision_conflict", message: "模型提供方配置已变化，请重新读取后再试。" } };
            }
            const existing = current.providers.find(provider => provider.providerId === input.providerId);
            if (existing === undefined) {
              return { status: 404 as const, failure: { code: "not_found", message: `Provider ${input.providerId} not found.` } };
            }
            label = existing.label;
            return { status: 200 as const, payload: withProviderProvision(current, { ...existing, apiKey: input.apiKey }) };
          });
          if (!("payload" in result)) {
            const failObj = result.failure as { code?: string; message?: string };
            return { ok: false as const, code: failObj.code ?? "unavailable", message: failObj.message ?? "无法更新 API 密钥。" };
          }
          return { ok: true as const, label, revision: result.payload.revision, ...executorRefreshSummary() };
        },
        removeModelProvider: async (input) => {
          let label = input.providerId;
          let removedModels: string[] = [];
          let defaultModelCleared = false;
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            if (input.revision !== undefined && current.revision !== input.revision) {
              return { status: 409 as const, failure: { code: "revision_conflict", message: "模型提供方配置已变化，请重新读取后再试。" } };
            }
            const existing = current.providers.find(provider => provider.providerId === input.providerId);
            if (existing === undefined) {
              return { status: 404 as const, failure: { code: "not_found", message: `Provider ${input.providerId} not found.` } };
            }
            label = existing.label;
            removedModels = [...existing.models];
            defaultModelCleared = current.defaultModel?.providerId === input.providerId;
            return { status: 200 as const, payload: withoutProviderProvision(current, input.providerId) };
          });
          if (!("payload" in result)) {
            const failObj = result.failure as { code?: string; message?: string };
            const code = failObj.code ?? "unavailable";
            return {
              ok: false as const,
              code,
              message: code === "platform_model_in_use"
                ? "仍有 Agent 引用该模型提供方的模型，请先将相关 Agent 切换到其他模型后再删除。"
                : (failObj.message ?? "无法删除模型提供方。"),
            };
          }
          return {
            ok: true as const,
            label,
            revision: result.payload.revision,
            removedModels,
            defaultModelCleared,
            ...executorRefreshSummary(),
          };
        },
        setDefaultModel: async (selection) => {
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            try { return { status: 200 as const, payload: withDefaultModel(current, selection) }; } catch (error) {
              return { status: 400 as const, failure: { code: "invalid_default_model", message: error instanceof Error ? error.message : "The default model is invalid." } };
            }
          });
          if ("payload" in result) return { ok: true };
          const failure = result.failure as { code?: unknown; message?: unknown };
          return { ok: false, code: typeof failure.code === "string" ? failure.code : "invalid_default_model",
            message: typeof failure.message === "string" ? failure.message : "The default model could not be changed." };
        },
        defaultImagegen: () => {
          const dflt = readProvisionsRoot(options.paths.root).defaultImagegen;
          return dflt === null ? null : { providerId: dflt.providerId, model: dflt.model };
        },
        setDefaultImagegen: async (selection) => {
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            try { return { status: 200 as const, payload: withDefaultImagegen(current, selection) }; } catch (error) {
              return { status: 400 as const, failure: { code: "invalid_default_imagegen", message: error instanceof Error ? error.message : "The default imagegen setting is invalid." } };
            }
          });
          if ("payload" in result) return { ok: true };
          const failure = result.failure as { code?: unknown; message?: unknown };
          return {
            ok: false,
            code: typeof failure.code === "string" ? failure.code : "invalid_default_imagegen",
            message: typeof failure.message === "string" ? failure.message : "The default imagegen setting could not be changed.",
          };
        },
        imagegenProviderDetail: (providerId) => {
          const root = readProvisionsRoot(options.paths.root);
          const found = root.imagegenProviders.find(item => item.providerId === providerId);
          return found === undefined ? null : {
            providerId: found.providerId,
            label: found.label,
            adapter: found.adapter,
            baseUrl: found.baseUrl,
            apiKeyConfigured: imagegenApiKey(root, found) !== "",
            ...(found.keyProviderId === undefined ? {} : { keyProviderId: found.keyProviderId }),
            models: [...found.models],
            defaultModel: found.defaultModel,
            defaults: {
              size: found.defaults.size,
              quality: found.defaults.quality,
              ...(found.defaults.watermark === undefined ? {} : { watermark: found.defaults.watermark }),
            },
            revision: root.revision,
          };
        },
        addImagegenProvider: async (input) => {
          let created = false;
          let defaultImagegenSet = false;
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            try {
              const applied = withImagegenProviderProvision(current, input, input.setDefault === undefined ? {} : { setDefault: input.setDefault });
              created = applied.created;
              defaultImagegenSet = applied.defaultImagegenSet;
              return { status: 200 as const, payload: applied.payload };
            } catch (error) {
              return { status: 400 as const, failure: { code: "invalid_arguments", message: error instanceof Error ? error.message : "Invalid imagegen provider." } };
            }
          });
          if (!("payload" in result)) {
            const failure = result.failure as { code?: string; message?: string };
            return { ok: false as const, code: failure.code ?? "invalid_arguments", message: failure.message ?? "Unable to save imagegen provider." };
          }
          return {
            ok: true as const,
            created,
            revision: result.payload.revision,
            defaultImagegen: result.payload.defaultImagegen === null ? null : { ...result.payload.defaultImagegen },
            defaultImagegenSet,
          };
        },
        updateImagegenProvider: async (input) => {
          let created = false;
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            if (input.revision !== undefined && current.revision !== input.revision) {
              return { status: 409 as const, failure: { code: "revision_conflict", message: "生图提供方配置已变化，请重新读取后再试。" } };
            }
            const existing = current.imagegenProviders.find(item => item.providerId === input.providerId);
            created = existing === undefined;
            if (existing === undefined && (input.label === undefined || input.adapter === undefined || input.baseUrl === undefined || input.models === undefined)) {
              return { status: 404 as const, failure: { code: "not_found", message: `Imagegen provider ${input.providerId} not found.` } };
            }
            try {
              const applied = withImagegenProviderProvision(
                current,
                {
                  providerId: input.providerId,
                  label: input.label ?? existing!.label,
                  adapter: input.adapter ?? existing!.adapter,
                  baseUrl: input.baseUrl ?? existing!.baseUrl,
                  apiKey: existing?.apiKey ?? "",
                  keyProviderId: input.keyProviderId ?? existing?.keyProviderId,
                  models: input.models ?? existing!.models,
                  defaultModel: input.defaultModel ?? existing?.defaultModel,
                  defaults: {
                    size: input.defaults?.size ?? existing?.defaults.size,
                    quality: input.defaults?.quality ?? existing?.defaults.quality,
                    watermark: input.defaults?.watermark !== undefined ? input.defaults.watermark : existing?.defaults.watermark,
                  },
                },
                input.setDefault === undefined ? {} : { setDefault: input.setDefault },
              );
              return { status: 200 as const, payload: applied.payload };
            } catch (error) {
              return { status: 400 as const, failure: { code: "invalid_arguments", message: error instanceof Error ? error.message : "Invalid imagegen provider update." } };
            }
          });
          if (!("payload" in result)) {
            const failure = result.failure as { code?: string; message?: string };
            return { ok: false as const, code: failure.code ?? "invalid_arguments", message: failure.message ?? "Unable to update imagegen provider." };
          }
          const updated = presentImagegenProvisions(result.payload).providers.find(item => item.providerId === input.providerId)!;
          return {
            ok: true as const,
            created,
            revision: result.payload.revision,
            provider: updated,
            defaultImagegen: result.payload.defaultImagegen === null ? null : { ...result.payload.defaultImagegen },
          };
        },
        rotateImagegenProviderKey: async (input) => {
          let label = input.providerId;
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            if (input.revision !== undefined && current.revision !== input.revision) {
              return { status: 409 as const, failure: { code: "revision_conflict", message: "生图提供方配置已变化，请重新读取后再试。" } };
            }
            const existing = current.imagegenProviders.find(item => item.providerId === input.providerId);
            if (existing === undefined) {
              return { status: 404 as const, failure: { code: "not_found", message: `Imagegen provider ${input.providerId} not found.` } };
            }
            label = existing.label;
            return { status: 200 as const, payload: withImagegenProviderProvision(current, { ...existing, apiKey: input.apiKey, keyProviderId: undefined }).payload };
          });
          if (!("payload" in result)) {
            const failure = result.failure as { code?: string; message?: string };
            return { ok: false as const, code: failure.code ?? "unavailable", message: failure.message ?? "Unable to rotate imagegen API key." };
          }
          return { ok: true as const, label, revision: result.payload.revision };
        },
        removeImagegenProvider: async (input) => {
          let label = input.providerId;
          const result = await mutateProvisionsRoot(options.paths.root, (current) => {
            if (input.revision !== undefined && current.revision !== input.revision) {
              return { status: 409 as const, failure: { code: "revision_conflict", message: "生图提供方配置已变化，请重新读取后再试。" } };
            }
            const existing = current.imagegenProviders.find(item => item.providerId === input.providerId);
            if (existing === undefined) {
              return { status: 404 as const, failure: { code: "not_found", message: `Imagegen provider ${input.providerId} not found.` } };
            }
            label = existing.label;
            return { status: 200 as const, payload: withoutImagegenProviderProvision(current, input.providerId).payload };
          });
          if (!("payload" in result)) {
            const failure = result.failure as { code?: string; message?: string };
            return { ok: false as const, code: failure.code ?? "unavailable", message: failure.message ?? "Unable to remove imagegen provider." };
          }
          return {
            ok: true as const,
            label,
            revision: result.payload.revision,
            defaultImagegen: result.payload.defaultImagegen === null ? null : { ...result.payload.defaultImagegen },
          };
        },
      });
      const controlContextFor = (caller: McpPrincipal): ControlContext => {
        const { operator: _claimed, ...rest } = caller;
        const operator = caller.operator === true && caller.anonymous !== true && caller.guest !== true && isOperatorAccount(caller.userId);
        const principal: McpPrincipal = operator ? { ...rest, operator: true } : rest;
        const base = baseContextFor(principal);
        return operator ? { ...base, platform: platformPort() } : base;
      };
      service.setAdmin({ context: principal => controlContextFor(principal), tenant: tenantClient, isOperator: isOperatorAccount });
      /** A personal key is bound to the console's address, a computer's sign-in to the account server's. */
      const mcpAccess = (bearer: string) => {
        for (const audience of accountServerOrigin === null || accountServerOrigin === origin ? [origin] : [origin, accountServerOrigin]) {
          const access = registry.accounts().getMcpAccessPrincipal(bearer, audience);
          if (access !== null) return { access, audience };
        }
        return null;
      };
      /** The one resolver of a personal `mcp`-scoped bearer, shared by inbound MCP and the Agent API. Only the bearer is a credential: a cookie session, even a valid one, never authenticates either. */
      const mcpBearerPrincipal = (authorization: string | null): McpPrincipal | null => {
        const bearer = /^Bearer (vlu_[A-Za-z0-9_-]{43})$/u.exec(authorization ?? "")?.[1];
        const found = bearer === undefined ? null : mcpAccess(bearer);
        if (bearer === undefined || found === null) return null;
        const { access, audience } = found;
        const expiresAt = registry.accounts().getAccessTokenExpiry(bearer, audience, "mcp");
        return { userId: access.user.userId, displayName: access.user.displayName, preset: access.preset,
          ...(expiresAt === null ? {} : { credentialExpiresAt: expiresAt }), ...(isOperatorAccount(access.user.userId) ? { operator: true as const } : {}) };
      };
      // Change events: the Change store lives here; every Change entering or leaving `pending` is told to its owner's stream.
      service.observeChanges((userId, changeId, state) => {
        agentEvents.publish(userId, state === "pending" ? { type: "change.pending", changeId } : { type: "change.settled", changeId, state });
      });
      // Model catalog: a provisions write, then the tenant catalog reconcile; the watcher publishes only once `GET /models` shows the new list.
      stopAgentEvents.push(onProvisionsWritten(nudgeAgentEvents));
      // Group chat (G1): one durable log store beside the registry; Agents answer through the same personal task path as `POST /runs`.
      const groupAgents = { list: (id: string) => agentResolver!.list(id), get: (id: string, ref: AgentRef) => agentResolver!.get(id, ref) };
      const engineIdentity = loadEngineIdentity(join(options.paths.root, "control", "instance-key"));
      const relayConfig = options.p2pRelay ?? p2pRelayConfigFromEnv(process.env);
      // The relay other people's engines reach this one through: a configured one, else this account server's own, else that of the account
      // server the owner is signed in to (`friendLink`), which changes while we run.
      const ownRelay = accountServer === null || accountServerOrigin === null || computers === null ? undefined : { url: accountServerOrigin, dialUrl: `http://127.0.0.1:${accountServer.port}` };
      const fixedRelay = relayConfig ?? ownRelay;
      let localRelayHandle: LocalHttpRelayHandle | undefined;
      let localRelayConfig: P2pRelayConfig | undefined;
      if (fixedRelay === undefined && options.localP2pRelay?.enabled === true) {
        try {
          localRelayHandle = startLocalHttpRelay({
            ...(options.localP2pRelay.port === undefined ? {} : { preferredPort: options.localP2pRelay.port }),
            ...(options.localP2pRelay.advertisedHost === undefined ? {} : { advertisedHost: options.localP2pRelay.advertisedHost }),
          });
          localRelayConfig = {
            url: localRelayHandle.advertiseUrl(),
            dialUrl: localRelayHandle.dialUrl,
            mode: "local",
            advertiseUrl: () => localRelayHandle!.advertiseUrl(),
          };
          stopAgentEvents.push(() => { void localRelayHandle?.close().catch(() => undefined); });
        } catch {
          localRelayHandle = undefined;
          localRelayConfig = undefined;
        }
      }
      const friendLink = options.personalOwnerId === undefined ? undefined : new FriendLink({
        file: join(options.paths.root, "control", "friend-link.json"), ownerId: options.personalOwnerId, identity: engineIdentity,
        onChange: state => { if (fixedRelay === undefined) p2p.setRelay(state === null ? (localRelayConfig ?? null) : { url: state.relayUrl }); },
      });
      const firstRelay = fixedRelay ?? (friendLink?.state == null ? localRelayConfig : { url: friendLink.state.relayUrl });
      const p2p = new P2pTransport({ identity: engineIdentity, ...(firstRelay === undefined ? {} : { relay: firstRelay }) });
      p2pTransport = p2p;
      const friends = ownRelay === undefined ? undefined : new FriendDirectory({
        file: join(options.paths.root, "friends", "friends.db"), relayUrl: ownRelay.url, engine: engineIdentity,
        accounts: {
          find: username => registry.accounts().userByUsername(username)?.userId ?? null, username: id => registry.accounts().getUser(id)?.username ?? null,
          enabled: id => registry.accounts().getUser(id)?.enabled === true, visitor: isVisitor,
        },
        publish: accountId => agentEvents.publish(accountId, { type: "friend.changed" }),
      });
      if (friends !== undefined) {
        const relay = friendRelay = createP2pRelay({ access: { keyOf: engineId => friends.keyOf(engineId), hostEngineId: engineIdentity.id } });
        stopAgentEvents.push(() => { relay.shutdown(); friends.close(); });
      }
      const publicLabel = (id: string): string | null => (ownRelay === undefined ? friendLink?.nameOf(id) : null) ?? registry.accounts().getUser(id)?.username ?? null;
      let engineLink: { origin: string; certPin?: string } | undefined;
      if (options.sshA2aIngress !== undefined) {
        try { engineLink = { origin: options.sshA2aIngress.origin, certPin: certSha256Hex(new X509Certificate(options.sshA2aIngress.tls.cert).raw) }; } catch { engineLink = { origin: options.sshA2aIngress.origin }; }
      }
      // G5: the public A2A listener is where other people's engines reach this one (invitations, group links of a group with other people).
      let enginePublicLink: { origin: string; certPin?: string } | undefined;
      if (options.a2aIngress !== undefined && advertiseDirectOrigin(options.a2aIngress.origin, p2p.relayLink() !== undefined)) {
        try { enginePublicLink = { origin: options.a2aIngress.origin, certPin: certSha256Hex(new X509Certificate(options.a2aIngress.tls.cert).raw) }; } catch { enginePublicLink = { origin: options.a2aIngress.origin }; }
      }
      const linkCredentials = CredentialStore.open(options.paths.credentialsFile);
      const groups = new GroupService({
        store: GroupStore.open(join(options.paths.root, "groups", "groups.db"), { signer: eventSignerOf(engineIdentity) }),
        engine: {
          identity: engineIdentity,
          ...(engineLink === undefined ? {} : { link: engineLink }),
          ...(enginePublicLink === undefined ? {} : { publicLink: enginePublicLink }),
          get relayLink() { return p2p.relayLink(); },
        },
        transport: link => p2p.fetchFor({
          engineId: link.homeEngineId,
          publicKey: link.homePublicKey,
          origin: link.homeOrigin,
          certPin: link.homeCertPin,
          ...(link.homeRelayUrl ? { relayUrl: link.homeRelayUrl } : {}),
          ...(link.homeRelayCertPin ? { relayCertPin: link.homeRelayCertPin } : {}),
        }),
        secrets: { get: id => linkCredentials.getGroupLinkToken(id), put: (id, token) => { linkCredentials.putGroupLinkToken(id, token); }, delete: id => linkCredentials.deleteGroupLinkToken(id) },
        cardSecrets: { get: id => linkCredentials.getGroupCardSecret(id), put: (id, secret) => { linkCredentials.putGroupCardSecret(id, secret); }, delete: id => linkCredentials.deleteGroupCardSecret(id) },
        directory: createGroupDirectory({ agents: groupAgents, qca: (id, ref) => service.qcaGroupTarget(id, ref), accountLabel: publicLabel, accountEnabled: id => registry.accounts().getUser(id)?.enabled === true }),
        turns: createGroupTurnPort({ service, agents: groupAgents }),
        activity: (accountId, body) => agentEvents.publish(accountId, body),
      });
      // DingTalk conversation robots answer in this process, on every engine: the local one of an app and an account server alike.
      const botCredentials = (accountId: string) => CredentialStore.open(prepareAccountTenant(options.paths, accountId).paths.credentialsFile);
      const bots = new DingTalkBotService({
        store: DingTalkBotStore.open(join(options.paths.root, "dingtalk-bots", "bots.db")),
        secrets: {
          get: (accountId, botId) => { try { return botCredentials(accountId).getDingTalkBotSecret(botId); } catch { return null; } },
          put: (accountId, botId, secret) => botCredentials(accountId).putDingTalkBotSecret(botId, secret),
          delete: (accountId, botId) => botCredentials(accountId).deleteDingTalkBotSecret(botId),
        },
        turns: createGroupTurnPort({ service, agents: groupAgents }),
        agent: (accountId, agentId) => {
          const view = groupAgents.get(accountId, { ownerAccountId: accountId, agentId });
          if (view === null || view.kind !== "local") return null;
          const modelId = loadTenantAgentDefinition(options.paths, { ownerAccountId: accountId, agentId, revision: 0 })?.modelId;
          if (typeof modelId !== "string") return { name: view.name };
          if (isAcpModelId(modelId)) return { name: view.name, localCli: true };
          let model: string | null = null;
          // For the owner's record only; a model that cannot be named is refused by the run itself.
          try {
            const resolved = resolveAgentRuntimeModel(options.paths, { ownerAccountId: accountId, agentId }, modelId);
            model = String(listTenantModels(options.paths, accountId).find(row => row.modelId === resolved)?.label ?? resolved);
          } catch { model = null; }
          return { name: view.name, model };
        },
        accountEnabled: id => registry.accounts().getUser(id)?.enabled === true,
        notes: {
          list: (accountId, agentId, groupId) => service.personalMemoryService()?.groupNotes({ accountId, agentId }, groupId) ?? [],
          forget: (accountId, agentId, groupId) => { service.personalMemoryService()?.forgetGroup({ accountId, agentId }, groupId, true); },
        },
      });
      dingtalkBots = bots;
      stopAgentEvents.push(() => bots.close());
      bots.start();
      service.setGroupMemory(createGroupMemoryPort(groups));
      service.setGroupShare({ limits: (groupId, agent) => groups.shareLimits(groupId, agent), stage: (groupId, agent, input) => groups.stageShare(groupId, agent, input),
        attach: (groupId, grantSeq, agent, attachment) => groups.attachShare(groupId, grantSeq, agent, attachment), discard: (groupId, sha256) => groups.discardShare(groupId, sha256) });
      const groupDirectory = createGroupMemoryDirectory(groups);
      service.setGroupDirectory({ info: groupDirectory.info });
      groupGoneProbe = { gone: groupDirectory.gone };
      groupDreamPorts = {
        info: groupDirectory.info,
        emit: (scope, reportId) => agentEvents.publish(scope.accountId, { type: "dream.report", reportId, ownerAccountId: scope.accountId, agentId: scope.agentId }),
        requestFacts: (accountId, id) => service.requestFacts(accountId, id),
      };
      stopAgentEvents.push(() => { groups.close(); groups.store().close(); });
      groups.resume();
      groupLinkHandler = createGroupLinkHandler(groups);
      // Contacts (C1–C4, Flybots design 2026-12-10-p2p-contacts.md): pairing, 1-click DM, C2 grants & A2A, C3 relay, C4 group invites.
      const contactStore = ContactStore.open(join(options.paths.root, "contacts", "contacts.db"));
      const describeLocalAgent = (view: import("../accounts/personal-tools/http-contract.ts").PersonalAgentView) => {
        const peer = peerCardOf({ ownerAccountId: view.ownerAccountId, agentId: view.agentId, name: view.name, serviceProfile: view.serviceProfile }, { ownerDisplayName: "", viewer: "other" });
        return { ownerAccountId: view.ownerAccountId, agentId: view.agentId, name: view.name, description: publicCapabilitySummary(peer), view };
      };
      const ownedLocalAgent = (accountId: string, agentId: string) => {
        const view = agentResolver?.get(accountId, { ownerAccountId: accountId, agentId }) ?? null;
        return view === null || view.ownerAccountId !== accountId || view.kind !== "local" ? null : describeLocalAgent(view);
      };
      const contacts = new ContactService({
        cardSecrets: { get: id => linkCredentials.getContactCardSecret(id), put: (id, secret) => { linkCredentials.putContactCardSecret(id, secret); }, delete: id => linkCredentials.deleteContactCardSecret(id) },
        friends: {
          owner: () => {
            const users = registry.accounts().listUsers().filter(user => !registry.accounts().isLinkedHistoryAccount(user.userId));
            return users.length === 1 && users[0]?.enabled ? users[0].userId : undefined;
          },
          query: (action, code) => p2p.friend(action, code),
        },
        hostOf: relayUrl => p2p.hostOf(relayUrl),
        ...(ownRelay === undefined ? {} : { accountOf: (username: string) => { const id = registry.accounts().userByUsername(username)?.userId; return id === undefined || isVisitor(id) ? null : id; } }),
        store: contactStore,
        engine: {
          identity: engineIdentity,
          ...(enginePublicLink === undefined ? {} : { publicLink: enginePublicLink }),
          get relayLink() { return p2p.relayLink(); },
        },
        transport: peer => p2p.fetchFor(peer),
        directory: { accountLabel: publicLabel, accountEnabled: id => registry.accounts().getUser(id)?.enabled === true },
        groups: {
          hasLiveGroup: (accountId, groupId) => {
            const link = groups.store().link(groupId);
            if (link !== null && (link.localAccountId === accountId || link.closedReason !== undefined)) return link.closedReason === undefined;
            try { return groups.get(accountId, groupId) !== null; } catch { return false; }
          },
          groupName: (accountId, groupId) => { try { return groups.get(accountId, groupId).name; } catch { return null; } },
          createDmGroup: (accountId, name) => ({ groupId: groups.create(accountId, { name, agents: [], history: "all" }).groupId }),
          directGroupWith: (accountId, peer, namedBy) => groups.directGroupWith(accountId, peer, namedBy),
          createInvitation: (accountId, groupId, input, relayUrl) => groups.createInvitation(accountId, groupId, input, relayUrl),
          revokeInvitation: (accountId, groupId, invitationId) => { groups.revokeInvitation(accountId, groupId, invitationId); },
          acceptInvitation: async (accountId, input) => {
            const joined = await groups.acceptInvitation(accountId, input);
            return { groupId: joined.groupId, joinSeq: joined.joinSeq, history: joined.history };
          },
          arrived: async (accountId, groupId) => await groups.arrived(accountId, groupId),
          declineInvitation: async (accountId, input) => await groups.declineInvitation(accountId, input),
        },
        ...(accountContext.a2a === undefined ? {} : {
          agents: {
            listOwnedLocal: accountId => (agentResolver?.list(accountId) ?? [])
              .filter(view => view.ownerAccountId === accountId && view.kind === "local")
              .map(describeLocalAgent),
            getOwnedLocal: ownedLocalAgent,
            contactCardOf: (ownerAccountId, view, interfaceUrl) => accountContext.a2a!.contactCardOf(ownerAccountId, view, interfaceUrl),
            handleContactRpc: async (request, input) => await accountContext.a2a!.handleContactRpc(request, input),
          },
        }),
        publish: (accountId, contactId) => agentEvents.publish(accountId, { type: "contact.changed", contactId }),
      });
      const teamStore = TeamStore.open(join(options.paths.root, "teams", "teams.db"));
      const teamAudit = (event: string, accountId: string, detail: Record<string, unknown>): void => { registry.accounts().recordAudit(event, accountId, detail); };
      const teamAgents: TeamAgentPort | undefined = accountContext.a2a == null ? undefined : {
        getOwnedLocal: ownedLocalAgent,
        rpc: async (request, { caller, ...input }) => await accountContext.a2a!.handleContactRpc(request, { ...input, teamCaller: caller }),
        cancel: async (caller, agent) => { await accountContext.a2a!.cancelCaller(`team:${caller}`, agent); },
      };
      const teamRelay = new TeamRelay();
      const awayTeams = new AwayTeams({ store: teamStore, ...(teamAgents === undefined ? {} : { agents: teamAgents }), audit: teamAudit });
      const teams = teamService = new TeamService({
        store: teamStore,
        relay: teamRelay,
        directory: { accountLabel: id => registry.accounts().getUser(id)?.username ?? null, accountEnabled: id => registry.accounts().getUser(id)?.enabled === true },
        secrets: { get: id => linkCredentials.getTeamCode(id), put: (id, code) => { linkCredentials.putTeamCode(id, code); }, delete: id => { linkCredentials.deleteTeamCode(id); } },
        ...(teamAgents === undefined ? {} : { agents: teamAgents }),
        publish: (accountId, teamId) => agentEvents.publish(accountId, { type: "team.changed", teamId }),
        audit: teamAudit,
      });
      stopAgentEvents.push(() => { teamRelay.close(); teamStore.close(); });
      // L0 inbox caller labels also resolve C2 contact-link callers (`contact:<contactId>` -> peer display name).
      service.setA2aInviteLabelResolver((userId, tokenId) => {
        if (tokenId.startsWith(`team:${AWAY_CALLER_PREFIX}`)) return awayTeams.labelForCaller(tokenId.slice("team:".length));
        if (tokenId.startsWith("team:")) return teams.labelForCaller(tokenId.slice("team:".length));
        if (tokenId.startsWith("contact:")) return contacts.labelForContact(userId, tokenId.slice("contact:".length));
        return registry.accounts().getA2aInviteMetadata(userId, tokenId)?.label ?? null;
      });
      service.setA2aCallerLive((userId, agentId, caller) => caller.startsWith("contact:") ? contacts.sharesAgent(userId, caller.slice("contact:".length), agentId)
        : a2aKeyLive(registry.accounts().getA2aInviteMetadata(userId, caller), userId, agentId));
      contacts.start();
      contactLinkHandler = createContactLinkHandler(contacts);
      p2p.setHandler(async request => {
        if (accountContext.a2a != null) {
          const answered = await accountContext.a2a.handle(request, p2pOriginOf(engineIdentity.id));
          if (answered !== null) return answered;
        }
        return (await contacts.friendProfile(request)) ?? (await groupLinkHandler?.(request)) ?? (await contactLinkHandler?.(request)) ?? null;
      });
      p2p.start();
      // Preallocate on first connection. The owner API retries if the relay is unavailable at startup.
      if (p2p.relayLink()) void p2p.friend("get").catch(() => undefined);
      stopAgentEvents.push(() => { p2p.close(); contacts.close(); contactStore.close(); });
      const marketplaceSource = process.env.VOXLOOM_VIVARIUM_SOURCE?.trim() ?? DEFAULT_VIVARIUM_SOURCE;
      const marketplace = marketplaceSource ? new VivariumMarketplace(marketplaceSource, join(options.paths.root, "vivarium-marketplace")) : undefined;
      const activeTwinHost = twinHost;
      if (activeTwinHost) {
        activeTwinHost.setDraftObserver((owner, draft) => agentEvents.publish(owner, { type: "twin.draft", draftId: draft.id, status: draft.status }));
        activeTwinHost.setActivityObserver((owner, taskId) => agentEvents.publish(owner, { type: "twin.draft", draftId: taskId, status: "pending" }));
      }
      const issueA2aInvite = async (userId: string, agentId: string, revision: number, authorized: () => boolean, ssh?: boolean, inviteOptions?: { label?: string | null; wakeOnInbound?: boolean; preferDirect?: boolean; reusable?: boolean; rotate?: boolean }) => {
        const relay = !ssh && inviteOptions?.preferDirect !== true && accountContext.a2a != null ? p2p.relayLink() : undefined;
        const sharing = ssh ? options.sshA2aIngress : options.a2aIngress;
        if (relay === undefined && sharing === undefined) throw new AgentApiError("unavailable", "The requested personal A2A listener is disabled.");
        const ownerPin = sharing?.ownerId ?? options.personalOwnerId;
        if ((ownerPin !== undefined && userId !== ownerPin) || !agentResolver?.ownsAgent(userId, agentId)) {
          throw new AgentApiError("not_found", "Agent not found.");
        }
        const ref = { ownerAccountId: userId, agentId };
        const agent = agentResolver.get(userId, ref);
        if (agent === null || agent.kind !== "local") {
          throw new AgentApiError("not_granted", "Only an enabled local Agent can be shared.");
        }
        if (agent.revision !== revision) throw new AgentApiError("revision_conflict", "This Agent has changed. Reopen the share dialog.");
        const certPin = relay === undefined && sharing !== undefined ? certSha256Hex(new X509Certificate(sharing.tls.cert).raw) : undefined;
        if (!authorized()) throw new AgentApiError("unauthorized", "Sign in again before publishing an Agent.");
        if (!ssh && !agent.a2aPublished) {
          if (accountContext.workers !== null) {
            const publish = workerAgentCall(accountContext.workers, "POST", "/owner-apply");
            const result = await publish(userId, agentId, {
              expectedRevision: revision, patch: { a2aPublished: true }, acknowledged: ["a2aPublished"],
            });
            if (result.status === 409) throw new AgentApiError("revision_conflict", "This Agent has changed. Reopen the share dialog.");
            if (result.status !== 200) throw new AgentApiError("unavailable", "VoxLoom could not publish this Agent.");
          } else {
            const tenant = prepareAccountTenant(options.paths, userId);
            const tenantReg = Registry.open(tenant.paths.registryDb);
            try {
              const tenantAdmin = new AdminService({
                registry: tenantReg, workspaces: new WorkspaceManager(tenant.paths.workspacesDir),
                credentials: CredentialStore.open(tenant.paths.credentialsFile), paths: tenant.paths,
                ownerAccountId: userId, ...(runtimeConfig === undefined ? {} : { runtimeConfig }),
              });
              tenantAdmin.updateAgentConfirmed({
                agentId, expectedRevision: revision, patch: { a2aPublished: true }, acknowledged: ["a2aPublished"],
              });
            } catch (error) {
              if (error instanceof AdminRevisionConflictError || error instanceof RevisionConflictError) {
                throw new AgentApiError("revision_conflict", "This Agent has changed. Reopen the share dialog.");
              }
              throw new AgentApiError("unavailable", "VoxLoom could not publish this Agent.");
            } finally {
              tenantReg.close();
            }
          }
        }
        if (!authorized()) throw new AgentApiError("unauthorized", "Sign in again before creating an A2A Key.");
        if (relay !== undefined) {
          const p2pOrigin = p2pOriginOf(engineIdentity.id);
          const reusable = inviteOptions?.reusable !== false;
          const rotate = inviteOptions?.rotate === true;
          const cardKey = `${userId}/${agentId}`;
          const saved = credentials.getAgentCardSecret(cardKey);
          if (rotate && saved !== null) {
            try { registry.accounts().revokeA2aInvite(userId, saved.tokenId); } catch { /* already revoked or missing */ }
            credentials.deleteAgentCardSecret(cardKey);
          }
          let tokenId: string;
          let token: string;
          let expiresAt: number;
          let label: string | null = null;
          let wakeOnInbound = false;
          const live = reusable && !rotate && saved !== null
            ? registry.accounts().getA2aInviteMetadata(userId, saved.tokenId)
            : null;
          if (live !== null && live.revokedAt === null && live.expiresAt > Date.now() + 60_000) {
            tokenId = live.tokenId;
            token = saved!.token;
            expiresAt = live.expiresAt;
            label = live.label;
            wakeOnInbound = live.wakeOnInbound;
          } else {
            const issued = registry.accounts().issueAccessToken(userId, p2pOrigin, Date.now(), {
              scope: "a2a",
              agents: [ref],
              ttlMs: 365 * 86_400_000,
              ...(inviteOptions?.label !== undefined ? { label: inviteOptions.label } : {}),
              ...(inviteOptions?.wakeOnInbound !== undefined ? { wakeOnInbound: inviteOptions.wakeOnInbound } : {}),
            });
            tokenId = issued.tokenId;
            token = issued.token;
            expiresAt = issued.expiresAt;
            label = issued.label ?? null;
            wakeOnInbound = issued.wakeOnInbound === true;
            if (reusable) credentials.putAgentCardSecret(cardKey, { tokenId, token });
          }
          const card = encodeA2aCard({
            name: agent.name,
            agentId,
            engineId: engineIdentity.id,
            publicKey: engineIdentity.publicKey,
            relayUrl: relay.url,
            ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }),
            key: token,
          });
          return {
            name: agent.name,
            address: p2pA2aCardUrl(engineIdentity.id, agentId),
            key: token,
            expiresAt,
            tokenId,
            label,
            wakeOnInbound,
            engineId: engineIdentity.id,
            publicKey: engineIdentity.publicKey,
            relayUrl: relay.url,
            ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }),
            card,
          };
        }
        const issued = registry.accounts().issueAccessToken(userId, sharing!.origin, Date.now(), {
          scope: "a2a",
          agents: [ref],
          ...(inviteOptions?.label !== undefined ? { label: inviteOptions.label } : {}),
          ...(inviteOptions?.wakeOnInbound !== undefined ? { wakeOnInbound: inviteOptions.wakeOnInbound } : {}),
        });
        return {
          name: agent.name,
          address: `${sharing!.origin}/a2a/agents/${encodeURIComponent(agentId)}`,
          key: issued.token,
          expiresAt: issued.expiresAt,
          tokenId: issued.tokenId,
          label: issued.label ?? null,
          wakeOnInbound: issued.wakeOnInbound === true,
          ...(certPin === undefined ? {} : { certPin }),
        };
      };
      if (options.a2aIngress !== undefined && accountContext.a2a != null && stopA2aIngress !== null && serveWebUi) {
        accountContext.issueWebA2aInvite = async (userId, agentId, revision, authorized) => {
          const result = await issueA2aInvite(userId, agentId, revision, authorized, false, { preferDirect: true });
          return { name: result.name, address: result.address, key: result.key, expiresAt: result.expiresAt, certPin: "certPin" in result && result.certPin !== undefined ? result.certPin : "" };
        };
      }
      accountContext.agentApi = new AgentApiHttp({
        ...(activeTwinHost ? {
          dingTalkDuties: activeTwinHost.instanceHttp.agentDuties,
          twinDrafts: {
            list: (owner) => activeTwinHost.allDrafts(owner),
            listActive: (owner) => activeTwinHost.activeRuns(owner),
            decide: (owner, id, input) => activeTwinHost.decideAny(owner, id, input),
          },
        } : {}),
        publicDraft: createPublicDraft({
          load: (ownerAccountId, agentId) => {
            if (!agentResolver?.ownsAgent(ownerAccountId, agentId)) return null;
            return loadTenantAgentDefinition(options.paths, { ownerAccountId, agentId, revision: 0 });
          },
          modelAvailable: (ownerAccountId, modelId) => {
            try { resolveDispatchModel(options.paths, ownerAccountId, modelId); return true; } catch { return false; }
          },
          publicSkills: (ownerAccountId, agentId, refs, signal) => {
            const file = tenantRegistryFile(options.paths, ownerAccountId);
            if (!file || !refs.length) return Promise.resolve([]);
            const { snapshotsDir } = new AgentSkillStore(dirname(file)).locations(agentId);
            return publicSkillGuidance(snapshotsDir, refs, signal);
          },
          complete: createChannelGuestCompletion({ paths: options.paths, sharedComplete: async input => (await ensureRuntime()).completePrompt(input) }),
        }),
        ...(marketplace === undefined ? {} : {
          marketplace: {
            service: marketplace,
            withTarget: (principal, agentId, authorized) => use => {
              if (!authorized()) throw new AgentApiError("unauthorized", "Sign in again to manage marketplace skills.");
              if (!agentResolver?.ownsAgent(principal.userId, agentId)) throw new AgentApiError("not_found", "Agent not found.");
              const registryFile = tenantRegistryFile(options.paths, principal.userId);
              if (registryFile === null) throw new AgentApiError("not_found", "Agent not found.");
              const tenantRegistry = Registry.open(registryFile);
              try {
                const agent = tenantRegistry.getAgent(agentId);
                if (agent === null || agent.kind !== "local") throw new AgentApiError("not_found", "Local Agent not found.");
                return use({
                  agent,
                  store: new AgentSkillStore(dirname(registryFile), { toolLevelOf: platformToolLevelOf }),
                  bind: skills => {
                    const updated = tenantRegistry.updateAgent(agentId, agent.revision, { skills });
                    nudgeAgentEvents();
                    return updated;
                  },
                });
              } finally {
                tenantRegistry.close();
              }
            },
            withLibrary: (principal, authorized) => use => {
              if (!authorized()) throw new AgentApiError("unauthorized", "Sign in again to manage marketplace skills.");
              const tenantPaths = prepareAccountTenant(options.paths, principal.userId).paths;
              const result = use({ library: SkillLibrary.open(tenantPaths.root), actor: principal.userId });
              nudgeAgentEvents();
              return result;
            },
          },
        }),
        ...(computers === null ? {} : { computers: { of: (userId: string) => computers.of(userId), revoke: (userId: string, tokens: readonly string[]) => { for (const token of tokens) { try { registry.accounts().revokeAccessToken(userId, token); } catch { /* its account is gone */ } } } } }),
        skillSourceHosts: {
          list: () => readSettings(options.paths).skillSourceHosts,
        },
        mcpServers: {
          list: (principal) => {
            const tenantPaths = prepareAccountTenant(options.paths, principal.userId).paths;
            const rawConfigs = new Map(readSettings(tenantPaths).mcpServers.map(cfg => [cfg.serverId, cfg] as const));
            const credStore = CredentialStore.open(tenantPaths.credentialsFile);
            const listed = listMcpServers(tenantPaths, credStore).filter(server => server.profile !== "knowloom");
            const ownedAgents = baseContextFor(principal).ownedAgents?.() ?? [];
            return {
              allowStdio: isHostEnvMode(),
              servers: listed.map(server => {
                const raw = rawConfigs.get(server.serverId);
                const mountedAgents = ownedAgents
                  .filter(agent => agent.kind === "local" && agent.mcpServers.includes(server.serverId))
                  .map(agent => `${principal.userId}/${agent.agentId}`);
                if (server.transport === "stdio") {
                  const hasCredentials = (server.secretEnvNames?.length ?? 0) > 0 || (server.secretFiles?.length ?? 0) > 0;
                  return {
                    serverId: server.serverId,
                    label: server.label,
                    transport: "stdio" as const,
                    authKind: "none" as const,
                    readOnly: server.readOnly,
                    trusted: server.trusted,
                    timeoutMs: server.timeoutMs,
                    credentialConfigured: server.credentialConfigured,
                    hasCredentials,
                    mountedAgents,
                    createdAt: server.createdAt,
                    ...(server.command === undefined ? {} : { command: server.command }),
                    ...(server.args === undefined ? {} : { args: [...server.args] }),
                    ...(server.envNames === undefined ? {} : { envNames: [...server.envNames] }),
                    ...(server.secretEnvNames === undefined ? {} : { secretEnvNames: [...server.secretEnvNames] }),
                    ...(server.secretFiles === undefined ? {} : { secretFiles: server.secretFiles.map(f => ({ ...f })) }),
                    ...(server.tools === undefined ? {} : { tools: server.tools }),
                  };
                }
                let host = "";
                let path = "";
                try {
                  const parsed = new URL(server.url);
                  host = parsed.host;
                  path = parsed.pathname;
                } catch { /* fallback empty */ }
                const hasCredentials = server.auth.kind === "bearer" || server.auth.kind === "headers" || server.secretHeaderNames.length > 0;
                const oauth = server.auth.kind === "oauth"
                  ? mcpOAuth.status({ principal: principal.userId, serverId: server.serverId, paths: tenantPaths, store: credStore })
                  : undefined;
                return {
                  serverId: server.serverId,
                  label: server.label,
                  transport: "streamable-http" as const,
                  authKind: server.auth.kind,
                  readOnly: server.readOnly,
                  trusted: server.trusted,
                  timeoutMs: server.timeoutMs,
                  credentialConfigured: server.credentialConfigured,
                  hasCredentials,
                  mountedAgents,
                  createdAt: server.createdAt,
                  allowPrivate: raw !== undefined && raw.transport === "streamable-http" && raw.allowPrivate === true,
                  host,
                  path,
                  headerNames: [...server.headerNames],
                  secretHeaderNames: [...server.secretHeaderNames],
                  ...(server.tools === undefined ? {} : { tools: server.tools }),
                  ...(oauth === undefined ? {} : { oauth }),
                };
              }),
            };
          },
        },
        events: agentEvents,
        groups,
        dingtalkBots: bots,
        contacts,
        teams,
        ...(friends === undefined ? {} : { friends }),
        ...(friendLink === undefined ? {} : { friendLink }),
        friendDesk,
        ...(teamAgents === undefined ? {} : { teamRemote: { relay: teamRelay, away: awayTeams } }),
        uploads: new RunUploadStore(join(options.paths.root, "uploads")),
        ...(watchHost === null ? {} : {
          watches: {
            checkNow: (userId, watchId) => watchHost!.checkNow(userId, watchId),
            wakeByToken: (token, payload) => watchHost!.wakeByToken(token, payload),
          },
        }),
        engine: {
          info: { id: engineIdentity.id, publicKey: engineIdentity.publicKey, fingerprint: engineIdentity.fingerprint },
          ...(engineLink === undefined ? {} : { link: engineLink }),
          ...(enginePublicLink === undefined ? {} : { publicLink: enginePublicLink }),
          get relayLink() { return p2p.relayLink(); },
          relayStatus: () => p2p.status(),
        },
        authenticate: request => mcpBearerPrincipal(request.headers.get("authorization")),
        visitor: isVisitor,
        service,
        context: principal => baseContextFor(principal),
        ...(options.hostEnvironment === undefined ? {} : { hostEnvironment: options.hostEnvironment }),
        ...(options.dwsGateHostEnv === undefined ? {} : { dwsGateHostEnv: options.dwsGateHostEnv }),
        mcpOAuth: {
          start: async (principal, serverId) => {
            const tenantPaths = prepareAccountTenant(options.paths, principal.userId).paths;
            return await mcpOAuth.start({ principal: principal.userId, serverId, paths: tenantPaths, store: CredentialStore.open(tenantPaths.credentialsFile) });
          },
          status: (principal, serverId) => {
            const tenantPaths = prepareAccountTenant(options.paths, principal.userId).paths;
            return mcpOAuth.status({ principal: principal.userId, serverId, paths: tenantPaths, store: CredentialStore.open(tenantPaths.credentialsFile) });
          },
        },
        // Whether a run's result reached its channel (outbox, task card, schedule record), read-only; the ledger exists only on the root console.
        deliveryAdapters: () => channelLedger === null ? [] : [createChannelDeliveryAdapter({ ledger: channelLedger }), createStreamDeliveryAdapter({ ledger: channelLedger }),
          createScheduleDeliveryAdapter({ store: service.schedules(), ledger: channelLedger })],
        models: async principal => {
          const rows = listTenantModelChoices(options.paths, principal.userId, hostAcpPresets());
          // The effort profiles come from the Runtime; without it the list still works, just without effort choices.
          const profiles = await admin.modelReasoningProfiles().catch(() => ({}));
          return withReasoningProfiles(rows, profiles);
        },
        // Present only where `voxloom up` supervises the executor: whether it has read the model configuration that is current now.
        executorCurrent: () => options.executor?.modelSync?.supervised === true ? options.executor.modelSync.current() : null,
        providers: {
          list: () => {
            const root = readProvisionsRoot(options.paths.root);
            return {
              revision: root.revision,
              defaultModel: root.defaultModel === null ? null : { providerId: root.defaultModel.providerId, model: root.defaultModel.model },
              providers: root.providers.map(provider => ({
                providerId: provider.providerId,
                label: provider.label,
                baseUrl: provider.baseUrl,
                apiFormat: provider.apiFormat,
                apiKeyConfigured: provider.apiKey !== "",
                models: [...provider.models],
                sharedModels: [...provider.sharedModels],
                ...(provider.modelCapabilities && Object.keys(provider.modelCapabilities).length > 0 ? { modelCapabilities: structuredClone(provider.modelCapabilities) } : {}),
              })),
            };
          },
          discover: async (providerId) => {
            const found = readProvisionsRoot(options.paths.root).providers.find(item => item.providerId === providerId);
            return found === undefined ? null : await discoverProviderModels(found);
          },
          connection: (providerId) => {
            const found = readProvisionsRoot(options.paths.root).providers.find(item => item.providerId === providerId);
            return found === undefined ? null : { baseUrl: found.baseUrl, apiKey: found.apiKey };
          },
        },
        imagegenProviders: {
          list: ({ includeBaseUrl }) => presentImagegenProvisions(readProvisionsRoot(options.paths.root), { includeBaseUrl }),
        },
        ...(accountContext.a2a != null && (stopA2aIngress !== null || p2p.relayLink() !== undefined || friendLink !== undefined) ? {
          a2aInvite: async (principal, agentId, revision, authorized, ssh, inviteOptions) => {
            const { name: _name, ...invite } = await issueA2aInvite(principal.userId, agentId, revision, authorized, ssh, inviteOptions);
            return invite;
          },
        } : {}),
        a2aPreview: (input) => a2aAdmin.preview(input),
        a2aInvites: {
          list: (principal) => a2aAdmin.listInvites(principal.userId),
          update: (principal, tokenId, patch) => {
            try {
              return registry.accounts().updateA2aInvite(principal.userId, tokenId, patch, ref => accountContext.catalog?.get(ref)?.name ?? null);
            } catch (error) {
              if (error instanceof AccountError && error.code === "TOKEN_NOT_FOUND") return null;
              throw error;
            }
          },
          revoke: (principal, tokenId) => a2aAdmin.revokeInvite(principal.userId, tokenId),
        },
        bundles: new AgentBundleService({
          paths: options.paths,
          tenantImport: (principal, args) => tenantClient.invokeInternal(principal, "import_agent_bundle", args),
          memory: () => service.personalMemoryService()?.memory ?? null,
          knowledge: { listOwnKbs: accountId => listOwnKnowledgeBases(options.paths, accountId), jobsForKb: kbJobSource(options.paths.root) },
          transfers: () => service.transfers(),
          agentUsed: (accountId, agentId) => service.hasConversations(accountId, agentId),
        }),
      });
      accountContext.mcpInbound = new McpInboundHttp({
        authenticate: (request): McpAuthResult => {
          const authorization = request.headers.get("authorization");
          // No credential means anonymous discovery only, unless it carries a previously issued task session.
          if (authorization === null) {
            const sessionId = request.headers.get("mcp-session-id");
            if (sessionId !== null) {
              const guestId = service.resolveGuestSession(sessionId);
              if (guestId !== null) return { ok: true, principal: { userId: guestId, displayName: "anonymous", guest: true, preset: "usage" } };
            }
            return { ok: true, principal: { userId: "", displayName: "anonymous", anonymous: true } };
          }
          const principal = mcpBearerPrincipal(authorization);
          return principal === null || isVisitor(principal.userId)
            ? { ok: false, status: 401, code: "unauthorized", message: "A personal mcp-scoped access token is required." }
            : { ok: true, principal };
        },
        createAnonymousSession: (recoveryCode?: string) => {
          const session = recoveryCode === undefined ? service.createGuestSession() : service.recoverGuestSession(recoveryCode);
          if (session === null) return null;
          return { sessionId: session.sessionId, principal: { userId: session.guestId, displayName: "anonymous", guest: true, preset: "usage" }, recoveryCode: session.recoveryCode };
        },
        beforeTenantTool: (name, args, principal) => platformTenantRefusal(name, args, principal),
        execute: async (principal, name, args) => {
          if (TENANT_AGENT_TOOLS.has(name)) return await tenantClient.invoke(principal, name, args);
          return await executeControlTool(name, args, controlContextFor(principal));
        },
        ...(accountContext.workers === null ? {} : {
          forwardTenantTool: async ({ request, principal, name, args }) => {
            try {
              // Worker startup can await for a long time. Recheck the original credential before any write leaves the parent.
              await accountContext.workers!.ensure(principal.userId);
              const bearer = /^Bearer (vlu_[A-Za-z0-9_-]{43})$/u.exec(request.headers.get("authorization") ?? "")?.[1];
              if (bearer === undefined || mcpAccess(bearer)?.access.user.userId !== principal.userId) {
                return jsonResponse(401, { code: "unauthorized", message: "The personal MCP credential is no longer valid; sign in again." });
              }
              return await tenantClient.invoke(principal, name, args);
            } catch {
              return jsonResponse(503, { code: "account_service_unavailable", message: "Account service is unavailable." });
            }
          },
        }),
      });
    }
    // Progress publication runs on its own timer for every account mode. A tick
    // never overlaps the previous one, fans out to at most four subscriptions at
    // a time, and isolates each failure so one bad robot cannot stall the rest.
    const pumpTick = () => {
      if (closed || pumpPending !== null) return;
      pumpPending = (async () => {
        try {
          const subscriptions = robotSubscriptions.listEnabled();
          const concurrency = 4;
          for (let index = 0; index < subscriptions.length; index += concurrency) {
            if (closed) break;
            await Promise.all(subscriptions.slice(index, index + concurrency).map(async (subscription) => {
              try {
                await robotPump.pumpSubscription(subscription);
              } catch (error) {
                console.warn(`VoxLoom robot subscription ${subscription.subscriptionId} reported ${error instanceof Error ? error.message : String(error)}`);
              }
            }));
          }
        } catch (error) {
          console.warn(`VoxLoom robot pump reported ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          pumpPending = null;
        }
      })();
    };
    if (featureEnabled("ops")) {
      pumpTick();
      pumpTimer = setInterval(pumpTick, 5000);
      pumpTimer.unref?.();
    }
    if (accountServer !== null && accountServerOrigin !== null && computers !== null && accountContext.agentApi != null && friendRelay !== null) {
      const config = { ...accountServer, publicOrigin: accountServerOrigin };
      const devices = new DeviceAuth({
        accounts: registry.accounts(), hubs: computers, root: options.paths.root, config, onlyVisitors: options.registration === "closed", visitors, ...(teamService === null ? {} : { teams: teamService }),
        afterRegister: async userId => {
          if (closed) return;
          prepareAccountTenant(options.paths, userId);
          await knowledge?.reconcile();
          if (closed || server.port === undefined) return;
          // Somebody who comes from Flybots finds an Agent there, as on a computer of their own.
          const accounts = registry.accounts(), issued = accounts.issueAccessToken(userId, origin, Date.now(), { scope: "mcp", preset: "management" });
          try {
            // The account's worker is only starting, and may not answer the first time.
            for (let left = 5; left > 0 && !closed; left -= 1) {
              if (await ensureDefaultAgent(connectableOrigin(hostname, server.port), issued.token, userId, false).catch(() => null) !== null) break;
              await Bun.sleep(1_000);
            }
          } finally { accounts.revokeAccessToken(userId, issued.tokenId); }
        },
      });
      // The console keeps working when the port is taken, for example by another process of this data directory.
      try {
        stopAccountServer = startAccountServer({
          config, devices, hubs: computers, visitor: isVisitor, relay: friendRelay, maxRequestBodySize: SKILL_UPLOAD_BODY_LIMIT,
          agentApi: async request => {
            const bounded = await boundRequest(request);
            return bounded instanceof Response ? bounded : await accountContext.agentApi!.handle(bounded) ?? jsonResponse(404, { code: "not_found", message: "Not found." });
          },
        }).stop;
      } catch (error) { console.error(`VoxLoom account server did not start on 127.0.0.1:${accountServer.port}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    // Last, so a client that finds the file can already use every route it advertises. Root process only.
    if (!accountContext.worker && server.port !== undefined) {
      writeEndpointFile(options.paths.root, { origin: connectableOrigin(hostname, server.port), audience: origin, pid: process.pid });
      endpointPublished = true;
    }
    // `voxloom up` only: the nightly Dream and hourly hygiene of the personal stores. Last, once the host is known to be up; the Runtime
    // behind a Dream starts lazily (ensureRuntime), only when one is due.
    if (options.memoryUpkeep !== undefined && personalMemoryManager !== null && !accountContext.worker) {
      const seams: MemoryUpkeepSeams = options.memoryUpkeep === true ? {} : options.memoryUpkeep;
      memoryUpkeep = new PersonalMemoryUpkeep({
        registry, workspaces, paths: options.paths, personalMemory: personalMemoryManager,
        ...(groupDreamPorts === null ? {} : { groupMemory: { ports: groupDreamPorts, ...(groupGoneProbe === null ? {} : { probe: groupGoneProbe }), complete: dreamComplete } }),
        runtime: seams.runtime ?? { run: async input => await (await ensureRuntime()).run(input) },
        ...(seams.runtime === undefined ? { complete: dreamComplete } : {}),
        ...(seams.pollMs === undefined ? {} : { pollMs: seams.pollMs }),
        ...(seams.maintenanceMs === undefined ? {} : { maintenanceMs: seams.maintenanceMs }),
        ...(seams.now === undefined ? {} : { now: seams.now }),
        onError: error => console.warn(`VoxLoom memory upkeep reported ${error instanceof Error ? error.message : String(error)}`),
      });
      memoryUpkeep.start();
    }
    if (!accountContext.worker) stopActivity = startActivity(options.paths.root, () => groupActivity(options.paths, registry));
    return {
      origin,
      openUrl: `${origin}/#token=${encodeURIComponent(token)}`,
      token,
      executorLive: () => executorLink?.isLive() === true,
      visitor: isVisitor,
      executorWork: () => currentExecutorWork(),
      memoryUpkeepActive: () => memoryUpkeep !== null,
      stop() {
        if (stopPromise) return stopPromise;
        closed = true;
        return stopPromise = (async () => {
        for (const stopEvents of stopAgentEvents.splice(0)) { try { stopEvents(); } catch { /* shutdown continues */ } }
        stopEventLoopMonitor();
        accountContext.agentApi?.close();
        if (reconcileTimer !== null) clearInterval(reconcileTimer);
        if (pumpTimer !== null) clearInterval(pumpTimer);
        await stopActivity?.();
        // Before anything the Dream uses (the personal service, the Runtime, the registry) goes away.
        await memoryUpkeep?.stop();
        // Let an in-flight push settle before the registry closes, so a delivery is
        // never recorded against a closed database (which would replay on next boot).
        await pumpPending?.catch(() => {});
        const closingKnowledge = knowledge?.close();
        await stopA2aIngress?.();
        await closeAccountServer();
        await server.stop(true);
        let twinStopError: unknown;
        try { await twinHost?.stop(); } catch (error) { twinStopError = error; }
        // The link goes first: its session end fails the in-flight personal runs through the (still open) service.
        await closeChannelTasks();
        await scheduleHost?.stop();
        await watchHost?.stop();
        await taskConnector?.stop();
        executorLink?.stop();
        stopDedicatedLinks();
        await personalService?.shutdown();
        await mcpMount.close().catch(() => {});
        mcpOAuth.close();
        await accountContext.a2a?.close(); // stop projecting before the service goes away: a failing poll would mark the task failed
        twinHost?.close();
        personalService?.close();
        machineDirectory?.close();
        await accountContext.kbCreate?.stop();
        grantStore?.close();
        bindParentLinkRunEventsSink(null);
        await Promise.all([closingKnowledge, accountContext.workers?.close()]);
        await closeRuntime();
        workspaces.close();
        registry.close();
        if (originPublished) removeConsoleOrigin(options.paths.root);
        if (endpointPublished) removeEndpointFile(options.paths.root, process.pid);
        if (twinStopError) throw twinStopError;
        })();
      },
    };
  } catch (error) {
    closed = true;
    for (const stopEvents of stopAgentEvents.splice(0)) { try { stopEvents(); } catch { /* shutdown continues */ } }
    stopEventLoopMonitor();
    accountContext.agentApi?.close();
    if (reconcileTimer !== null) clearInterval(reconcileTimer);
    if (pumpTimer !== null) clearInterval(pumpTimer);
    await memoryUpkeep?.stop();
    await stopA2aIngress?.();
    await closeAccountServer();
    await stopServer?.();
    try { await twinHost?.stop(); } catch { /* Preserve the startup error while completing shutdown. */ }
    await closeChannelTasks();
    await scheduleHost?.stop();
    await watchHost?.stop();
    await taskConnector?.stop();
    executorLink?.stop();
    stopDedicatedLinks();
    await personalService?.shutdown();
    await mcpMount.close().catch(() => {});
    mcpOAuth.close();
    await accountContext.a2a?.close();
    twinHost?.close();
    personalService?.close();
    machineDirectory?.close();
    await accountContext.kbCreate?.stop();
    grantStore?.close();
    bindParentLinkRunEventsSink(null);
    await Promise.all([knowledge?.close(), accountContext.workers?.close()]);
    await closeRuntime();
    workspaces.close();
    registry.close();
    if (originPublished) removeConsoleOrigin(options.paths.root);
    if (endpointPublished) removeEndpointFile(options.paths.root, process.pid);
    throw error;
  }
}

/**
 * The root's dispatch boundary for personal runs: stamps the explicit `runRound` carrier onto every personal wire
 * before it leaves the parent, so the worker projection reads a dispatch parameter instead of parsing the shared
 * `:reply:` correlationId suffix (which coding resumes reuse for `sourceInboxId`).
 */
export function personalDispatchLink(link: ExecutorLinkServer | null): PersonalExecutorLink | null {
  if (link === null) return null;
  // Forward EVERY member the link provides (park, events, authority, steering, seeding...); only dispatch/resume are stamped.
  return forwardPersonalExecutorLink(link, {
    dispatchRun: (dispatch) => link.dispatchRun({ ...dispatch, input: stampPersonalRunRound(dispatch.input) }),
    resumeRun: (runRef, input, deadlineAt) => link.resumeRun(runRef, stampPersonalRunRound(input), deadlineAt),
  });
}

export interface ExecutorConsoleOptions {
  /** Explicit local self-use; isolated is the default. Env VOXLOOM_EXECUTOR_MODE. */
  mode?: "local" | "isolated";
  /** Directory holding `executor.sock` (owner: this uid, mode 0750). Env `VOXLOOM_EXECUTOR_LINK_DIR`. */
  linkDir?: string;
  /** Numeric gid of the link group. Env `VOXLOOM_EXECUTOR_LINK_GROUP_GID`. Wins over `linkGroup`. */
  linkGroupGid?: number;
  /** Link group name, resolved to a gid. Env `VOXLOOM_EXECUTOR_LINK_GROUP`. */
  linkGroup?: string;
  /** Registration secret file (owner: this uid, mode 0600 or stricter). Env `VOXLOOM_EXECUTOR_SECRET_FILE`. */
  secretFile?: string;
  /** E6 seam: true only when the stored boundary verification for this installation passed. Default: never. */
  boundaryVerified?: PersonalBoundaryVerifier;
  /**
   * `voxloom up` only: whether the supervised executor has read the current model configuration. The host feeds it what the link served,
   * gates run admission on it, reports it on `GET /models` and nudges the replace-when-idle check after a model write.
   */
  modelSync?: ExecutorModelSync;
}
export interface ResolvedExecutorConfig { linkDir: string; linkGroupGid: number; secretFile: string }
/** Principal the executor's LLM proxy token is issued to. */
export const EXECUTOR_LLM_PRINCIPAL = "agent-executor";

/**
 * Per-session executor LLM token. Every NEW executor session revokes the previous token and issues a fresh one
 * (and the end of a session revokes it), so a token the previous session's code or model commands saw stops
 * working as soon as the executor reconnects. `modelToken` returns the current session's token.
 */
export function createExecutorTokenSource(proxyFor: () => LlmProxyHandle, principal: string = EXECUTOR_LLM_PRINCIPAL): {
  modelToken: () => { token: string; url: string };
  onSessionChange: (live: boolean) => void;
} {
  // The proxy that served the live session; its end revokes on that same proxy and never starts or borrows another.
  let held: LlmProxyHandle | null = null;
  return {
    // The proxy's CURRENT origin travels with the token; the link schema refuses anything but loopback http.
    modelToken: () => { const proxy = proxyFor(); return { token: proxy.issueToken(principal), url: proxy.url }; },
    onSessionChange: (live) => {
      if (live) {
        held = proxyFor();
        held.revokeToken(principal);
        held.issueToken(principal);
        return;
      }
      held?.revokeToken(principal);
      held = null;
    },
  };
}

function groupGid(name: string): number | null {
  try {
    for (const line of readFileSync("/etc/group", "utf8").split("\n")) {
      const [group, , gid] = line.split(":");
      if (group === name && /^[0-9]+$/u.test(gid ?? "")) return Number(gid);
    }
  } catch { /* fall through */ }
  if (process.platform === "darwin") {
    try {
      const out = Bun.spawnSync(["dscl", ".", "-read", `/Groups/${name}`, "PrimaryGroupID"], { stdout: "pipe", stderr: "ignore" });
      const match = /PrimaryGroupID:\s*([0-9]+)/u.exec(out.stdout.toString());
      if (match) return Number(match[1]);
    } catch { /* unresolved */ }
  }
  return null;
}

/** Options first, then environment. Null when any of the four values is missing or the group does not resolve. */
export function resolveExecutorConfig(options: ExecutorConsoleOptions | undefined, env: Record<string, string | undefined>): ResolvedExecutorConfig | null {
  const linkDir = options?.linkDir ?? env.VOXLOOM_EXECUTOR_LINK_DIR;
  const secretFile = options?.secretFile ?? env.VOXLOOM_EXECUTOR_SECRET_FILE;
  const rawGid = options?.linkGroupGid ?? (env.VOXLOOM_EXECUTOR_LINK_GROUP_GID && /^[0-9]+$/u.test(env.VOXLOOM_EXECUTOR_LINK_GROUP_GID) ? Number(env.VOXLOOM_EXECUTOR_LINK_GROUP_GID) : undefined);
  const group = options?.linkGroup ?? env.VOXLOOM_EXECUTOR_LINK_GROUP;
  const linkGroupGid = rawGid ?? (group ? groupGid(group) ?? undefined : undefined);
  if (!linkDir || !secretFile || linkGroupGid === undefined || !Number.isInteger(linkGroupGid) || linkGroupGid < 0) return null;
  return { linkDir, linkGroupGid, secretFile };
}

/** The secret exactly as the executor reads it (trimmed); refused unless a regular file owned by this uid with mode 0600 or stricter. */
export function readExecutorSecret(path: string): string {
  const st = lstatSync(path);
  if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & ~0o600 & 0o7777) !== 0) throw new Error("executor_secret_invalid");
  const secret = readFileSync(path, "utf8").trim();
  if (secret === "") throw new Error("executor_secret_invalid");
  return secret;
}

/**
 * Starts the executor link for personal tasks. Never throws for configuration or permission problems: the link is
 * simply absent and personal tasks report `unavailable` (a fixed-code warning, no paths or secrets, is printed).
 */
export async function startPersonalExecutorLink(input: {
  config: ResolvedExecutorConfig | null;
  callbacks: PersonalExecutorCallbacks;
  platformRoot: string;
  /** Token/grant principal; a dedicated executor has its own so sessions never revoke each other's tokens. */
  principal?: string;
  /** True only for the child `voxloom up` supervises on this machine: pings continue but the link is never closed for missed pongs. */
  supervised?: boolean;
  /** Called when the executor has just been served its model configuration. */
  onModelConfigServed?: () => void;
}): Promise<ExecutorLinkServer | null> {
  const { config } = input;
  if (config === null) return null;
  try {
    const secret = readExecutorSecret(config.secretFile);
    const proxyHandle = () => ensureLlmProxy(input.platformRoot);
    return await startExecutorLinkServer({
      linkDir: config.linkDir, linkGroupGid: config.linkGroupGid, secret,
      ...(input.supervised === true ? { heartbeat: { intervalMs: SUPERVISED_HEARTBEAT_INTERVAL_MS, missLimit: Number.POSITIVE_INFINITY } } : {}),
      parentPort: input.callbacks.parentPort, endRun: input.callbacks.endRun, readiness: input.callbacks.readiness,
      ...(input.callbacks.nativeCli !== undefined ? { nativeCli: input.callbacks.nativeCli } : {}),
      ...(input.callbacks.dwsGate !== undefined ? { dwsGate: input.callbacks.dwsGate } : {}),
      onRunDropped: input.callbacks.onRunDropped,
      modelConfig: () => buildExecutorModelConfig(input.platformRoot),
      ...(input.onModelConfigServed === undefined ? {} : { onModelConfigServed: input.onModelConfigServed }),
      ...createExecutorTokenSource(proxyHandle, input.principal),
      grantPrivateModel: (g) => proxyHandle().grantPrivateModel(input.principal === undefined ? g : { ...g, principal: input.principal }),
      revokePrivateModel: (id) => proxyHandle().revokePrivateModel(id),
    });
  } catch (error) {
    const code = error instanceof Error && /^executor_[a-z_]+$/u.test(error.message) ? error.message : "executor_link_failed";
    console.warn(`VoxLoom executor link disabled: ${code}`);
    return null;
  }
}

interface ConsoleAccountContext {
  auth: AccountHttp | null;
  personal: PersonalHttp | null;
  /** Root only, `task-connector` feature: read-only connector task views. */
  connector?: ConnectorHttp | null;
  /** Inbound A2A endpoint (`/a2a/...`, API-key auth); null in an account worker or without a personal service. */
  a2a: A2aInboundServer | null;
  issueWebA2aInvite?: (userId: string, agentId: string, revision: number, authorized: () => boolean) => Promise<{
    name: string; address: string; key: string; expiresAt: number; certPin: string;
  }>;
  /** Inbound MCP endpoint (`/api/mcp/v1`, personal `mcp`-scoped bearer only). Parent and account workers each mount one. */
  mcpInbound?: McpInboundHttp | null;
  /** Owner-door Agent API (`/api/agent/v1`), parent only; same bearer as MCP. */
  agentApi?: AgentApiHttp | null;
  /** Root only: nudged after a Console write proxied to an account worker, so `GET /events` notices it. */
  agentEvents?: AccountEventHub;
  /** Root-only reference check shared by personal HTTP/CLI and MCP deletion. */
  agentHasGroupGrant?: ((ownerAccountId: string, agentId: string) => boolean) | undefined;
  workers: AccountWorkerPool | null;
  worker: boolean;
  /** Parent only: read-only catalog of every enabled account's Agents (operator grants). */
  catalog?: AgentCatalog;
  /** Parent only: the running personal service's view of tasks parked on an account (operator health). */
  healthPersonal?: PersonalHealthPort;
  /** Parent only: the operator health collection, bound to this process's paths and personal service. */
  health?: () => unknown;
  rooms?: () => unknown;
  knowledge?: { provisioner: KnowledgeProvisioner; reconcile: () => void; listKbs?: KnowledgeCatalogLister } | null;
  /** Account-worker only: the user's own KB MCP sources (settings + credential store). */
  sources?: { paths: VoxLoomPaths; credentials: CredentialStore };
  /** Root only: binds a personal visible-catalog request to its authenticated account and live provisions. */
  visibleKnowledgeFor?: (userId: string) => KnowledgeVisibleContext;
  /** Root only: executes knowledge-sensitive Agent edits with live authority and the tenant Registry. */
  accountAdminFor?: (userId: string) => Promise<{ admin: AdminService; registry: Registry; paths: VoxLoomPaths; close(): void }>;
  /** `/api/admin/v1/mcp/*` for this process's own settings: the platform's on the root console, the user's in a worker. */
  mcp?: (request: Request) => Promise<Response | null>;
  /** `/api/admin/v1/skill-library*`: any owner on the root console (operator), only the account's own library in a worker. */
  skillLibrary?: (request: Request) => Promise<Response | null>;
  /** Parent only: what a source account sees of the groups borrowing its capabilities, and its withdraw action. */
  capabilityShares?: CapabilityShares;
  /** False when `--no-web-ui` or `VOXLOOM_NO_WEB_UI=1` disables built-in Console/Workbench UI routes. */
  serveWebUi?: boolean;
  /** Parent only: the owner API of KnowledgeShares (`/api/auth/v1/knowledge-shares*`). */
  knowledgeShares?: KnowledgeSharesHttp;
  knowledgeDeletion?: ManagedKnowledgeDeletion;
  /** Parent only: the owner API of Agent exports (`/api/auth/v1/agent-exports*`) and the operator API (`/api/admin/v1/agent-exports*`). */
  agentExports?: AgentExportsHttp;
  agentExportAdmin?: (request: Request) => Promise<Response | null>;
  /** Parent only: `/api/admin/v1/grants*` (operator) and the signed-in account's own grants / withdraw. */
  grants?: (request: Request) => Promise<Response | null>;
  grantShares?: GrantAccountHttp;
  /** Parent only: `GET /login/link/:token`, the landing of a one-time login link (R4). */
  loginLinks?: LoginLinkHttp;
  /** Parent only: the one-click knowledge base job service (`/knowledge/create-jobs`, `/knowledge/dingtalk/preview`). */
  kbCreate?: KbCreateService;
}

const reportMarkdown = new MarkdownIt({ html: false, linkify: true, breaks: true });

function escapeReportText(text: string): string {
  return text.replace(/[&<>"']/gu, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

function renderReportPage(body: string, heading: string, rawUrl: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeReportText(heading)}</title>
<style>
:root{color-scheme:light;--ink:#1f2d3a;--muted:#5d7080;--line:#dfe7ed;--accent:#166f75;--code:#f4f7f9}
*{box-sizing:border-box}
body{margin:0;background:#f6f8fa;color:var(--ink);font:15px/1.65 "Helvetica Neue","PingFang SC","Microsoft YaHei",Arial,sans-serif}
main{max-width:920px;margin:0 auto;padding:28px 22px 60px;background:#fff;min-height:100vh}
header{display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-bottom:1px solid var(--line);padding-bottom:12px;margin-bottom:20px}
header h1{font-size:18px;margin:0}
header a{color:var(--accent);font-size:13px;text-decoration:none}
h1,h2,h3{line-height:1.3}
h1{font-size:24px}h2{font-size:20px;margin-top:28px}h3{font-size:17px;margin-top:22px}
p{margin:10px 0}
a{color:var(--accent)}
code{background:var(--code);padding:1px 5px;border-radius:4px;font-size:.92em}
pre{background:var(--code);border:1px solid var(--line);border-radius:6px;padding:12px;overflow:auto}
pre code{padding:0;background:none}
table{border-collapse:collapse;width:100%;margin:14px 0;font-size:14px}
th,td{border:1px solid var(--line);padding:7px 9px;text-align:left;vertical-align:top}
th{background:#f1f5f7}
blockquote{margin:12px 0;padding:6px 14px;border-left:3px solid var(--line);color:var(--muted)}
hr{border:0;border-top:1px solid var(--line);margin:22px 0}
img{max-width:100%}
</style></head>
<body><main><header><h1>${escapeReportText(heading)}</h1><a href="${escapeReportText(rawUrl)}">Markdown 原文</a></header>
<article>${reportMarkdown.render(body)}</article>
</main></body></html>`;
}

async function handleReportRequest(url: URL, dataRoot: string): Promise<Response | null> {
  if (!url.pathname.startsWith("/reports/")) return null;
  const encoded = url.pathname.slice("/reports/".length);
  if (encoded === "" || encoded.includes("/")) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  let taskId: string;
  try { taskId = decodeURIComponent(encoded); } catch { return new Response("Not found", { status: 404 }); }
  const given = url.searchParams.get("key") ?? "";
  let valid = false;
  try { valid = verifyReportSignature(reportSigningKey(dataRoot), taskId, given); } catch { valid = false; }
  if (!valid) return new Response("Not found", { status: 404 });
  const body = new RunEventLog(dataRoot).finalBody(taskId);
  if (body === null || body.trim() === "") return new Response("Report not found", { status: 404 });
  const headers = {
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  };
  if (url.searchParams.get("raw") === "1") {
    return new Response(body, { headers: { ...headers, "content-type": "text/plain; charset=utf-8" } });
  }
  const rawUrl = `/reports/${encodeURIComponent(taskId)}?key=${encodeURIComponent(given)}&raw=1`;
  return new Response(renderReportPage(body, `任务报告 ${taskId.slice(0, 8)}`, rawUrl), { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
}

const ARTIFACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ARTIFACT_MAX_BYTES = 4 * 1024 * 1024;

export async function handleArtifactRequest(url: URL, dataRoot: string): Promise<Response | null> {
  if (!url.pathname.startsWith("/artifacts/")) return null;
  const match = /^\/artifacts\/([^/]+)\/([^/]+)$/u.exec(url.pathname);
  if (match === null) return new Response("Not found", { status: 404 });
  const userId = decodeURIComponent(match[1]!);
  const revisionId = decodeURIComponent(match[2]!);
  if (!ARTIFACT_ID.test(userId) || !ARTIFACT_ID.test(revisionId)) return new Response("Not found", { status: 404 });
  const given = url.searchParams.get("key") ?? "";
  let valid = false;
  try { valid = verifyArtifactSignature(reportSigningKey(dataRoot), userId, revisionId, given); } catch { valid = false; }
  if (!valid) return new Response("Not found", { status: 404 });
  const path = join(dataRoot, "artifacts", userId, revisionId);
  let bytes: Buffer;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size <= 0 || stat.size > ARTIFACT_MAX_BYTES) return new Response("Not found", { status: 404 });
    bytes = readFileSync(path);
  } catch { return new Response("Not found", { status: 404 }); }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return new Response("Unsupported artifact", { status: 415 }); }
  if (text.includes("\u0000")) return new Response("Unsupported artifact", { status: 415 });
  const headers = {
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  };
  if (url.searchParams.get("raw") === "1") {
    return new Response(text, { headers: { ...headers, "content-type": "text/plain; charset=utf-8" } });
  }
  // A page the Agent wrote as HTML is shown as written, in an opaque origin: no script, no form, no network.
  if (/^\uFEFF?\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html)[\s>]/iu.test(text)) {
    return new Response(text, { headers: { ...headers, "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:", "content-type": "text/html; charset=utf-8" } });
  }
  const rawUrl = `/artifacts/${encodeURIComponent(userId)}/${encodeURIComponent(revisionId)}?key=${encodeURIComponent(given)}&raw=1`;
  return new Response(renderReportPage(text, `产物报告 ${revisionId.slice(0, 8)}`, rawUrl), { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
}

function publicErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "The request could not be completed.";
  const message = error.message.replace(/\s+/gu, " ").trim();
  if (message === "" || message.length > 400) {
    return "The request could not be completed.";
  }
  return message;
}

function knowledgeSensitiveAgentRoute(path: string, method: string): boolean {
  if (method === "POST" && path === "/api/admin/v1/agents") return true;
  if (method === "PATCH" && /^\/api\/admin\/v1\/agents\/[^/]+$/u.test(path)) return true;
  return method === "POST" && /^\/api\/admin\/v1\/agents\/[^/]+\/(?:assistant\/(?:apply|message)|owner-apply|self-apply|restore|skills\/apply)$/u.test(path);
}

const webA2aInviteInput = z.object({
  agentId: z.string().min(1).max(128).refine(value => !value.includes("\u0000")),
  expectedRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();

const webA2aInviteFailures: Record<string, [number, string]> = {
  unauthorized: [401, "请重新登录个人帐号。"],
  not_found: [404, "找不到你拥有的 Agent。"],
  not_granted: [403, "只能分享你拥有且已启用的本地 Agent。"],
  revision_conflict: [409, "Agent 已更新，请重新打开分享。"],
};

async function handleRequest(
  request: Request,
  admin: AdminService,
  registry: Registry,
  token: string,
  origin: string,
  loopback: boolean,
  accounts: ConsoleAccountContext,
  provisionsRoot: string,
  dataRoot: string,
): Promise<Response> {
  const url = new URL(request.url);
  if (accounts.serveWebUi === false) {
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/assets/console.css" || url.pathname === "/assets/console.js"
      || url.pathname === "/workbench" || url.pathname.startsWith("/workbench/"))) {
      return jsonResponse(404, { code: "not_found", message: "Web UI is disabled." });
    }
  } else {
    if (request.method === "GET" && url.pathname === "/") {
      return textResponse(CONSOLE_HTML, "text/html; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/console.css") {
      return textResponse(CONSOLE_CSS, "text/css; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/console.js") {
      return textResponse(CONSOLE_JS, "text/javascript; charset=utf-8");
    }
  }
  if (request.method === "GET") {
    const report = await handleReportRequest(url, dataRoot);
    if (report !== null) return report;
    const artifact = await handleArtifactRequest(url, dataRoot);
    if (artifact !== null) return artifact;
  }
  const agentApi = await accounts.agentApi?.handle(request);
  if (agentApi != null) return agentApi;
  const mcpInbound = await accounts.mcpInbound?.handle(request);
  if (mcpInbound != null) return mcpInbound;
  const loginLink = await accounts.loginLinks?.handle(request);
  if (loginLink != null) return loginLink;
  const a2a = await accounts.a2a?.handle(request, origin);
  if (a2a != null) return a2a;
  const personal = await accounts.personal?.handle(request);
  if (personal != null) return personal;
  const connector = await accounts.connector?.handle(request);
  if (connector != null) return connector;
  const capabilityShares = await accounts.capabilityShares?.handle(request);
  if (capabilityShares != null) return capabilityShares;
  const knowledgeSharesResponse = await accounts.knowledgeShares?.handle(request);
  if (knowledgeSharesResponse != null) return knowledgeSharesResponse;
  const agentExportsResponse = await accounts.agentExports?.handle(request);
  if (agentExportsResponse != null) return agentExportsResponse;
  const grantShares = await accounts.grantShares?.handle(request);
  if (grantShares != null) return grantShares;
  if (url.pathname === "/api/auth/v1/a2a-invites") {
    if (request.method !== "POST") return accountJson(405, { code: "method_not_allowed" }, { allow: "POST" });
    try {
      const user = request.headers.has("authorization") ? null : accounts.auth?.user(request);
      if (user == null) throw new AccountHttpError(401, "unauthorized", "请登录个人帐号。");
      if (request.headers.get("x-voxloom-account-id") !== user.userId) {
        throw new AccountHttpError(409, "account_changed", "帐号已切换，请刷新页面。");
      }
      if (request.headers.get("origin") !== origin) {
        throw new AccountHttpError(403, "origin_rejected", "请求来源不匹配。");
      }
      if (!accounts.issueWebA2aInvite) {
        throw new AccountHttpError(503, "unavailable", "当前部署尚未开启 HTTPS A2A 分享入口。");
      }
      const input = await readAccountJson(request, 1024);
      const parsed = webA2aInviteInput.safeParse(input);
      if (!parsed.success) throw new AccountHttpError(400, "invalid_request", "Agent 或版本号无效。");
      const { agentId, expectedRevision } = parsed.data;
      const result = await accounts.issueWebA2aInvite(user.userId, agentId, expectedRevision,
        () => !request.signal.aborted && accounts.auth?.user(request)?.userId === user.userId);
      const connection = JSON.stringify({
        format: "flybots.a2a.v1", name: result.name.trim().slice(0, 80),
        agentUrl: result.address, key: result.key, pin: result.certPin,
      });
      const qr = await toDataURL(connection, { width: 280, margin: 4 }).catch(() => null);
      return accountJson(201, { connection, qr, expiresAt: result.expiresAt });
    } catch (error) {
      if (!(error instanceof AgentApiError)) return accountFailure(error);
      const failure = webA2aInviteFailures[error.code] ?? [503, "暂时无法生成邀请，请稍后重试。"];
      return accountJson(failure[0], { code: error.code, message: failure[1] });
    }
  }
  const authentication = await accounts.auth?.handle(request);
  if (authentication != null) return authentication;
  if (!/^\/api\/admin\/v1(?:\/|$)/u.test(url.pathname)) {
    return jsonResponse(404, { code: "not_found", message: "Not found." });
  }
  if (!authorized(request, token)) {
    if (request.headers.has("authorization")) {
      return jsonResponse(401, { code: "unauthorized", message: "Console authorization is required." });
    }
    // Managed knowledge is root host-to-host traffic, never account-worker traffic.
    if (isManagedKnowledgePath(url.pathname)) {
      if (accounts.worker) return jsonResponse(403, { code: "personal_account_required" });
      if (accounts.auth === null) return jsonResponse(401, { code: "unauthorized" });
      return await proxyManagedKnowledgeRequest(request, { auth: accounts.auth, origin, ...(accounts.knowledgeDeletion === undefined ? {} : { deletion: accounts.knowledgeDeletion }) });
    }
    // The one-click KB wizard shares the gateway's root-only, cookie-only contract (its own body limits, octet-stream chunks).
    if (isKbCreatePath(url.pathname)) {
      if (accounts.worker) return jsonResponse(403, { code: "personal_account_required" });
      if (accounts.auth === null) return jsonResponse(401, { code: "unauthorized" });
      if (accounts.kbCreate === undefined) return jsonResponse(503, { code: "unavailable" });
      return await handleKbCreateRequest(request, { auth: accounts.auth, origin, service: accounts.kbCreate });
    }
    if (accounts.auth !== null && accounts.workers !== null) {
      // The proxy rewrites Origin for the private worker. Validate the browser's
      // Origin first for ops mutations; a worker cannot recover that evidence.
      if ((isOpsAdminPath(url.pathname) || isSkillLibraryPath(url.pathname)) && request.method !== "GET" && request.method !== "HEAD" &&
          accounts.auth.user(request) !== null && !originAllowed(request, origin, loopback)) {
        return jsonResponse(403, { code: "origin_rejected", message: "Request origin was rejected." });
      }
      const accountUser = accounts.auth.user(request);
      if (request.method === "GET" && url.pathname === "/api/admin/v1/knowledge/visible" && accountUser !== null
        && accounts.visibleKnowledgeFor !== undefined && request.headers.get("x-voxloom-account-id") === accountUser.userId) {
        const visible = await handleKnowledgeVisibleRequest(request, accounts.visibleKnowledgeFor(accountUser.userId));
        if (visible !== null) {
          if (accounts.auth.user(request)?.userId !== accountUser.userId) {
            return jsonResponse(401, { code: "unauthorized", message: "Sign in to continue." });
          }
          return visible;
        }
      }
      if (accountUser !== null && accounts.accountAdminFor !== undefined && knowledgeSensitiveAgentRoute(url.pathname, request.method)) {
        if (request.headers.get("x-voxloom-account-id") !== accountUser.userId) {
          return jsonResponse(409, { code: "account_changed", message: "The active account changed. Reload before continuing." });
        }
        let scoped: Awaited<ReturnType<NonNullable<ConsoleAccountContext["accountAdminFor"]>>> | null = null;
        try {
          scoped = await accounts.accountAdminFor(accountUser.userId);
          const headers = new Headers(request.headers);
          headers.set("authorization", `Bearer ${token}`);
          const scopedRequest = new Request(request, { headers });
          const scopedAccounts: ConsoleAccountContext = { auth: null, personal: null, a2a: null, workers: null, worker: true };
          const response = await handleRequest(
            scopedRequest, scoped.admin, scoped.registry, token, origin, loopback,
            scopedAccounts, scoped.paths.root, scoped.paths.root,
          );
          if (accounts.auth.user(request)?.userId !== accountUser.userId) {
            return jsonResponse(401, { code: "unauthorized", message: "Sign in to continue." });
          }
          return response;
        } catch {
          return jsonResponse(503, { code: "knowledge_authority_unavailable", message: "Live knowledge authorization is unavailable." });
        } finally {
          scoped?.close();
        }
      }
      const proxied = await proxyAccountRequest(request, { auth: accounts.auth, workers: accounts.workers, kind: "console", agentHasGroupGrant: accounts.agentHasGroupGrant });
      // A write the Console made in the account's worker: tell the account event stream to look (it compares what changed itself).
      if (request.method !== "GET" && request.method !== "HEAD" && proxied.status < 400 && url.pathname.startsWith("/api/admin/v1/")) accounts.agentEvents?.nudge();
      return proxied;
    }
    return jsonResponse(401, {
      code: "unauthorized",
      message: "Console authorization is required.",
    });
  }
  // A valid operator or private worker bearer must not impersonate a cookie user.
  if (isManagedKnowledgePath(url.pathname) || isKbCreatePath(url.pathname)) {
    return jsonResponse(403, { code: "personal_account_required" });
  }
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation) {
    if (!originAllowed(request, origin, loopback)) {
      return jsonResponse(403, {
        code: "origin_rejected",
        message: "Request origin was rejected.",
      });
    }
    if (!isSkillLibraryUploadRequest(request) && !/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) {
      return jsonResponse(415, {
        code: "json_required",
        message: "JSON content type is required.",
      });
    }
  }
  try {
    if (request.method === "GET" && url.pathname === "/api/admin/v1/session") {
      return jsonResponse(200, { operator: true, user: null, features: enabledFeatures() });
    }
    if (request.method === "POST" && url.pathname === "/api/admin/v1/personal-login-link") {
      if (!loopback || accounts.worker || accounts.loginLinks === undefined) {
        return jsonResponse(404, { code: "not_found", message: "Personal login link is unavailable here." });
      }
      const owners = registry.accounts().listUsers().filter(user => user.enabled && !registry.accounts().isLinkedHistoryAccount(user.userId));
      if (owners.length !== 1) {
        return jsonResponse(409, { code: "multiple_accounts", message: "Personal login link requires a single local owner account." });
      }
      const owner = owners[0]!;
      const issued = registry.accounts().issueLoginLink({
        userId: owner.userId,
        purpose: "login",
        identity: { clientId: "local-console", corpId: "local", subjectId: `${owner.userId}:${crypto.randomUUID()}` },
      });
      return jsonResponse(200, { url: `${origin}/login/link/${issued.token}`, expiresAt: issued.expiresAt });
    }
    if (accounts.worker && /^\/api\/admin\/v1\/(users|groups)(?:\/|$)/u.test(url.pathname)) {
      return jsonResponse(403, { code: "operator_required", message: "Platform administration is unavailable in account workers." });
    }
    if (accounts.worker && /^\/api\/admin\/v1\/(?:provisions|knowledge\/catalog)(?:\/|$)/u.test(url.pathname)) {
      return jsonResponse(403, { code: "operator_required", message: "Platform provisions are unavailable in account workers." });
    }
    if (accounts.worker && /^\/api\/admin\/v1\/grants(?:\/|$)/u.test(url.pathname)) {
      return jsonResponse(403, { code: "operator_required", message: "Capability grants are managed by the platform operator." });
    }
    if (accounts.worker && /^\/api\/admin\/v1\/agent-exports(?:\/|$)/u.test(url.pathname)) {
      return jsonResponse(403, { code: "operator_required", message: "Agent imports are managed by the platform operator." });
    }
    if (accounts.agentExportAdmin !== undefined) {
      const exportsResponse = await accounts.agentExportAdmin(request);
      if (exportsResponse !== null) return exportsResponse;
    }
    if (accounts.grants !== undefined) {
      const grantsResponse = await accounts.grants(request);
      if (grantsResponse !== null) return grantsResponse;
    }
    if (accounts.worker && accounts.sources !== undefined) {
      // User-added KB MCP sources live in the account; the root console never serves them.
      const sourcesResponse = await handleKnowledgeSourcesRequest(request, accounts.sources);
      if (sourcesResponse !== null) return sourcesResponse;
    }
    if (accounts.skillLibrary !== undefined) {
      const skillLibraryResponse = await accounts.skillLibrary(request);
      if (skillLibraryResponse !== null) return skillLibraryResponse;
    }
    // The operator manages platform MCP servers, each user their own (inside their worker); same handler, own settings.
    if (accounts.mcp !== undefined) {
      const mcpResponse = await accounts.mcp(request);
      if (mcpResponse !== null) return mcpResponse;
    }
    // Both the operator and account workers list their own authorized knowledge.
    if (accounts.sources !== undefined) {
      const visibleResponse = await handleKnowledgeVisibleRequest(request, accounts.sources);
      if (visibleResponse !== null) return visibleResponse;
    }
    const accountResponse = accounts.worker ? null : await handleAccountAdminRequest(request, registry, {
      paths: resolvePaths(dataRoot, {}),
      onAccountDisabled: (userId) => {
        revokeLlmProxyToken(provisionsRoot, userId);
        accounts.knowledge?.reconcile();
      },
      onGroupMembersChanged: () => accounts.knowledge?.reconcile(),
      ...(accounts.catalog === undefined ? {} : { catalog: accounts.catalog }),
      ...(accounts.workers === null ? {} : { workers: accounts.workers }),
      ...(accounts.health === undefined ? {} : { health: accounts.health }),
      ...(accounts.rooms === undefined ? {} : { rooms: accounts.rooms }),
    });
    if (accountResponse !== null) return accountResponse;
    if (!accounts.worker && accounts.knowledge != null) {
      const knowledgeResponse = await handleKnowledgeAdminRequest(request, {
        registry,
        provisionsRoot,
        provisioner: accounts.knowledge.provisioner,
        onChanged: accounts.knowledge.reconcile,
        ...(accounts.knowledge.listKbs === undefined ? {} : { listKbs: accounts.knowledge.listKbs }),
      });
      if (knowledgeResponse !== null) return knowledgeResponse;
    }
    return await routeRequest(request, url, admin, provisionsRoot, accounts.worker, dataRoot);
  } catch (error) {
    if (error instanceof AgentSkillCatalogAdminError) {
      return jsonResponse(error.status, error.toJSON());
    }
    if (error instanceof AdminTeamError || error instanceof AdminAgentDeleteError || error instanceof AdminFeatureDisabledError) {
      return jsonResponse(error.status, { code: error.code, message: error.message });
    }
    if (error instanceof SharedMcpError) {
      return jsonResponse(error.status, { code: error.code, message: error.message, details: error.details });
    }
    if (error instanceof AdminSharedMcpConfirmationError) {
      return jsonResponse(error.status, { code: error.code, message: error.message, details: error.details });
    }
    if (error instanceof AdminMcpServerError) {
      return jsonResponse(error.status, { code: error.code, message: error.message });
    }
    if (error instanceof AdminReadOnlyAgentError) {
      return jsonResponse(error.status, { code: error.code, message: error.message });
    }
    if (error instanceof AdminKnowledgeSourceError) {
      return jsonResponse(error.status, { code: error.code, message: error.message });
    }
    if (error instanceof RoutineServiceError) {
      return jsonResponse(error.status, { code: error.code, message: error.message });
    }
    if (error instanceof AdminAssistantFieldError) {
      return jsonResponse(error.status, { code: error.code, message: error.message, fields: error.fields });
    }
    if (error instanceof ThinkingEffortUnsupportedError) {
      return jsonResponse(error.status, { code: error.code, message: error.message });
    }
    if (error instanceof AdminAssistantUnavailableError) {
      return jsonResponse(error.status, { code: error.code, message: error.message });
    }
    if (error instanceof AdminConfirmationRequiredError) {
      return jsonResponse(error.status, { code: error.code, message: error.message, items: error.items });
    }
    if (error instanceof AdminRevisionConflictError) {
      return jsonResponse(409, {
        code: "revision_conflict",
        message: "This item changed. Refresh and review before saving again.",
        currentRevision: error.currentRevision,
      });
    }
    if (error instanceof Error && error.message.includes("still has bound conversations")) {
      return jsonResponse(409, {
        code: "channel_bound",
        message: "This connection still has bound conversations. Unbind them first.",
      });
    }
    if (
      (error instanceof Error && error.message.includes("revision conflict"))
    ) {
      return jsonResponse(409, {
        code: "revision_conflict",
        message: "This item changed. Refresh and review before saving again.",
      });
    }
    if (error instanceof z.ZodError && error.issues.some(issue => issue.message.startsWith(READ_ONLY_AGENT_CODE))) {
      return jsonResponse(400, { code: READ_ONLY_AGENT_CODE, message: "只读 Agent 的工作目录必须全部为只读（read_only）。" });
    }
    if (error instanceof z.ZodError) {
      return jsonResponse(400, {
        code: "invalid_request",
        message: "One or more fields are invalid.",
      });
    }
    if (error instanceof SkillLibraryError) {
      return jsonResponse(400, { code: error.code, message: error.message });
    }
    if (error instanceof Error && error.message.endsWith("not found")) {
      return jsonResponse(404, { code: "not_found", message: "Item not found." });
    }
    return jsonResponse(400, {
      code: "request_failed",
      message: publicErrorMessage(error),
    });
  }
}

/** An Agent skill as the Console sees it: no server paths, only where it lives and what it came from. */
function publicAgentSkill(skill: AgentSkillPackage): Omit<AgentSkillPackage, "path" | "source"> & { location: "agent"; source: SkillSourceDisplay } {
  const { path: _path, source, ...rest } = skill;
  return { ...rest, location: "agent", source: describeSkillSource(source) };
}

/** Same trusted owner label AdminService uses for its isolated account Registry. */
const OPS_CONSOLE_OPERATOR = "console-owner";

/** Configured credential values that must never survive into a retained run log or
 * an outbound push: robot webhook tokens/secrets AND ssh target private keys.
 * Unreadable credentials contribute nothing. */
function opsKnownSecretValues(registry: Registry, credentials: CredentialStore): readonly string[] {
  const values: string[] = [];
  try {
    for (const robot of registry.notifyRobots().listRobots()) {
      try {
        const stored = credentials.getDingTalkSecret(robot.secretRef);
        if (stored.generation !== robot.secretGeneration) continue;
        const parsed = parseRobotCredential(stored.value);
        values.push(parsed.accessToken);
        if (parsed.secret !== undefined) values.push(parsed.secret);
      } catch {
        continue;
      }
    }
  } catch {
    return values;
  }
  try {
    for (const target of registry.executionTargets().listTargets({ includeRetired: true })) {
      try {
        const document = readTargetCredential(credentials, target);
        if (document.secret.trim() !== "") values.push(document.secret.trim());
      } catch {
        continue;
      }
    }
  } catch {
    return values;
  }
  return values;
}

/** Admin API surface of features this build does not include: answered 404 feature_disabled before any handler runs. */
export function disabledRouteFeature(path: string): Feature | null {
  const rules: Array<[RegExp, Feature]> = [
    [/^\/api\/admin\/v1\/ops(\/|$)/u, "ops"],
    [/^\/api\/admin\/v1\/teams(\/|$)/u, "teams"],
    [/^\/api\/admin\/v1\/announcements(\/|$)/u, "announcements"],
    [/^\/api\/admin\/v1\/(routines|routine-jobs)(\/|$)/u, "routines"],
    [/^\/api\/admin\/v1\/qca(\/|$)/u, "qca"],
    [/^\/api\/admin\/v1\/(coding|nodes|workspace-pools|jobs|leases)(\/|$)/u, "coding-pipeline"],
    [/^\/api\/auth\/v1\/teams(\/|$)/u, "teams"],
    // R13: group memory = candidates, digests, forget and stewards (the CLI-only parts have no HTTP route) plus the Dream journal.
    // `memory/profile` (the read-only 群档案 and its retire) is group-memory-basic; everything else under memory stays full.
    [/^\/api\/admin\/v1\/installations\/[^/]+\/(knowledge\/(candidates|digests?|forget|stewards?)|dream-journal|memory(?!\/profile(\/|$)))(\/|$)/u, "group-memory"],
    [/^\/api\/admin\/v1\/installations\/[^/]+\/memory\/profile(\/|$)/u, "group-memory-basic"],
  ];
  for (const [pattern, feature] of rules) {
    if (!pattern.test(path)) continue;
    if (!featureEnabled(feature)) return feature;
  }
  return null;
}

async function routeRequest(
  request: Request,
  url: URL,
  admin: AdminService,
  provisionsRoot: string,
  accountWorker: boolean,
  dataRoot: string,
): Promise<Response> {
  const disabledFeature = disabledRouteFeature(url.pathname);
  if (disabledFeature !== null) {
    return jsonResponse(404, { code: "feature_disabled", feature: disabledFeature, message: FEATURE_DISABLED_MESSAGE });
  }
  const ops = await handleOpsAdminRequest(request, url, () => admin.opsAdminApi());
  if (ops !== null) return jsonResponse(ops.status, ops.body);
  const telemetry = handleTelemetryRequest(request, url, dataRoot);
  if (telemetry !== null) return jsonResponse(telemetry.status, telemetry.body);
  const path = url.pathname;
  if (request.method === "GET" && path === "/api/admin/v1/overview") {
    return jsonResponse(200, admin.overview());
  }
  // Agent teams: in multi-account mode the gateway has already proxied these to the owner's worker (they are not root-only paths).
  if (request.method === "GET" && path === "/api/admin/v1/teams") return jsonResponse(200, admin.listTeams());
  const dryRun = url.searchParams.get("dryRun") === "1";
  if (request.method === "POST" && path === "/api/admin/v1/teams") {
    const { acknowledged, ...value } = teamCreateBodySchema.parse(await requestBody(request));
    if (dryRun) return jsonResponse(200, admin.previewTeamChange({ value }));
    return jsonResponse(201, admin.createTeam(value, acknowledged));
  }
  const teamPreview = path.match(/^\/api\/admin\/v1\/teams\/([^/]+)\/preview$/u);
  if (teamPreview !== null && request.method === "GET") return jsonResponse(200, admin.previewTeam(decodeURIComponent(teamPreview[1]!)));
  const teamMatch = path.match(/^\/api\/admin\/v1\/teams\/([^/]+)$/u);
  if (teamMatch !== null && request.method === "GET") return jsonResponse(200, admin.team(decodeURIComponent(teamMatch[1]!)));
  if (teamMatch !== null && request.method === "PATCH") {
    const { expectedRevision, acknowledged, ...rawPatch } = teamPatchSchema.parse(await requestBody(request));
    const patch = Object.fromEntries(Object.entries(rawPatch).filter(([, value]) => value !== undefined)) as Partial<AgentTeamCreateInput>;
    const teamId = decodeURIComponent(teamMatch[1]!);
    if (dryRun) return jsonResponse(200, admin.previewTeamChange({ teamId, expectedRevision, value: patch }));
    return jsonResponse(200, admin.updateTeam(teamId, expectedRevision, patch, acknowledged));
  }
  if (teamMatch !== null && request.method === "DELETE") {
    let body: unknown;
    try { body = await requestBody(request); } catch { body = undefined; }
    const parsed = teamDeleteSchema.safeParse(body);
    if (!parsed.success) return jsonResponse(400, { code: "invalid_request", message: "删除团队需要 expectedRevision" });
    admin.deleteTeam(decodeURIComponent(teamMatch[1]!), parsed.data.expectedRevision);
    return jsonResponse(200, { deleted: true });
  }
  if (request.method === "GET" && path === "/api/admin/v1/agents") {
    return jsonResponse(200, admin.listAgentViews());
  }
  if (request.method === "POST" && path === "/api/admin/v1/agents") {
    const raw = await requestBody(request);
    const { acknowledged, ...fields } = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    // R11: the removed keys are refused here (PATCH refuses them through its strict schema); only stored JSON is read tolerantly.
    const removedKeys = LEGACY_AGENT_KEYS.filter(key => Object.hasOwn(fields, key));
    if (removedKeys.length > 0) {
      throw new z.ZodError(removedKeys.map(key => ({ code: "unrecognized_keys" as const, keys: [key], path: [], message: "该字段已移除：Agent 不再区分能力包" })));
    }
    // Omitted/empty modelId falls back to the platform default shared model.
    // An A2A Agent keeps its fixed `a2a:remote` sentinel and is never defaulted.
    // The inbound MCP `create_agent` tool calls the same helper.
    const model = await applyAgentModelDefault(fields, {
      provisionsRoot,
      loadCatalog: async () => await admin.modelConfig(),
    });
    if (!model.ok) {
      return jsonResponse(400, {
        code: "default_model_unavailable",
        message: model.reason === "default_model_unavailable"
          ? "没有可用的默认共享模型（default_model_unavailable）。请显式给出 modelId，或让 operator 设置共享的默认模型。"
          : "没有可用的默认共享模型（default_model_unavailable）。",
      });
    }
    const created = agentCreateSchema.parse(fields) as AgentCreateInput;
    const ack = mcpAckRequired([], created.mcpServers, z.array(z.string().max(500)).max(200).optional().parse(acknowledged));
    if (ack !== null) return ack;
    await admin.refreshKnowledgeEntitlements();
    return jsonResponse(201, { ...admin.agentView(admin.createAgent(created)), modelSource: model.modelSource,
      ...(model.modelSource === "platform_default" ? { effectiveModelId: model.effectiveModelId } : {}) });
  }
  const agentWorkspaceStatusMatch = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/workspace-status$/u);
  if (agentWorkspaceStatusMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.agentWorkspaceStatus(decodeURIComponent(agentWorkspaceStatusMatch[1]!)));
  }
  const agentSkillSources = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/skill-sources(?:\/(browse|scan))?$/u);
  if (agentSkillSources !== null && request.method === "GET") {
    const agentId = decodeURIComponent(agentSkillSources[1]!);
    const action = agentSkillSources[2];
    if (action === undefined) {
      if (url.search !== "") throw new AgentSkillCatalogAdminError("invalid_request");
      return jsonResponse(200, { roots: await admin.agentSkillSourceRoots(agentId) });
    }
    const query = parseAgentSkillCatalogQuery(url.searchParams, action === "scan");
    return jsonResponse(200, action === "browse"
      ? await admin.browseAgentSkillSources(agentId, query.rootId, query.path, request.signal)
      : await admin.scanAgentSkillSources(agentId, query.rootId, query.path, { signal: request.signal, ...(query.query === undefined ? {} : { query: query.query }) }));
  }
  const agentSkillApply = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/skills\/apply$/u);
  if (agentSkillApply !== null && request.method === "POST") {
    let body: unknown;
    try { body = await requestBody(request); }
    catch { throw new AgentSkillCatalogAdminError("invalid_request"); }
    // Raw definition on purpose: the Console editor reads workspaceStatus from the list record.
    return jsonResponse(200, await admin.applyAgentSkills(decodeURIComponent(agentSkillApply[1]!), body as AgentSkillApplyInput, request.signal));
  }
  const agentSkillFromLibrary = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/skills\/from-library$/u);
  if (agentSkillFromLibrary !== null && request.method === "POST") {
    const body = z.object({
      name: z.string().min(1).max(128),
      force: z.boolean().default(false),
    }).strict().parse(await requestBody(request));
    return jsonResponse(201, { installed: publicAgentSkill(admin.installAgentSkillFromLibrary(decodeURIComponent(agentSkillFromLibrary[1]!), body.name, { force: body.force })) });
  }
  const agentSkills = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/skills$/u);
  if (agentSkills !== null) {
    const agentId = decodeURIComponent(agentSkills[1]!);
    if (request.method === "GET") {
      return jsonResponse(200, { skills: admin.listAgentSkills(agentId).map(publicAgentSkill), selected: admin.agent(agentId).skills ?? [] });
    }
    if (request.method === "POST") {
      const body = z.object({
        source: z.string().trim().min(1).max(4096),
        name: z.string().min(1).max(128).optional(),
        force: z.boolean().default(false),
      }).strict().parse(await requestBody(request));
      const { source, ...options } = body;
      return jsonResponse(201, { installed: publicAgentSkill(admin.installAgentSkill(agentId, source, options)) });
    }
  }
  const agentSkillAccess = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/skills\/([^/]+)\/access$/u);
  if (agentSkillAccess !== null && request.method === "PUT") {
    const agentId = decodeURIComponent(agentSkillAccess[1]!);
    admin.agent(agentId);
    const body = z.object({
      override: z.enum(["read", "write", "high"]).nullable(),
      acknowledged: z.array(z.string().max(200)).max(20).optional(),
    }).strict().parse(await requestBody(request));
    try {
      const updated = new AgentSkillStore(dataRoot).setAccessOverride(agentId, decodeURIComponent(agentSkillAccess[2]!), body.override, { acknowledged: body.acknowledged });
      return jsonResponse(200, { skill: publicAgentSkill(updated) });
    } catch (error) {
      if (error instanceof SkillAccessConfirmationRequired) {
        return jsonResponse(409, { code: "confirmation_required", message: error.message, details: { required: [error.key] } });
      }
      throw error;
    }
  }
  const agentSkillRemove = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/skills\/([^/]+)$/u);
  if (agentSkillRemove !== null && request.method === "DELETE") {
    admin.removeAgentSkill(decodeURIComponent(agentSkillRemove[1]!), decodeURIComponent(agentSkillRemove[2]!));
    return jsonResponse(200, { removed: true });
  }
  const agentHostSkills = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/host-skills$/u);
  if (agentHostSkills !== null && request.method === "POST") {
    const result = await hostSkillsRoute({
      manager: admin.hostSkillManager(), agentId: decodeURIComponent(agentHostSkills[1]!),
      body: await requestBody(request, HOST_SKILLS_BODY_LIMIT), signal: request.signal,
    });
    return jsonResponse(result.status, result.body);
  }
  const agentA2aToken = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/a2a-token$/u);
  if (agentA2aToken !== null && request.method === "PUT") {
    const body = z.object({ token: z.string().min(1).max(8192) }).strict().parse(await requestBody(request));
    return jsonResponse(200, admin.putA2aToken(decodeURIComponent(agentA2aToken[1]!), body.token));
  }
  if (agentA2aToken !== null && request.method === "DELETE") {
    return jsonResponse(200, admin.deleteA2aToken(decodeURIComponent(agentA2aToken[1]!)));
  }
  const agentRevisions = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/revisions(?:\/(\d+))?$/u);
  if (agentRevisions !== null && request.method === "GET") {
    const agentId = decodeURIComponent(agentRevisions[1]!);
    if (agentRevisions[2] !== undefined) {
      return jsonResponse(200, admin.agentView(admin.agentRevision(agentId, Number(agentRevisions[2]))));
    }
    const limit = z.coerce.number().int().min(1).max(200).default(50).parse(url.searchParams.get("limit") ?? undefined);
    return jsonResponse(200, { revisions: admin.listAgentRevisions(agentId, limit) });
  }
  const agentAssistantApply = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/assistant\/apply$/u);
  if (agentAssistantApply !== null && request.method === "POST") {
    const body = assistantApplySchema.parse(await requestBody(request));
    const disallowed = Object.keys(body.patch).filter(key => !(ASSISTANT_FIELDS as readonly string[]).includes(key));
    if (disallowed.length > 0) throw new AdminAssistantFieldError(disallowed);
    const patch = Object.fromEntries(Object.entries(agentCreateObjectSchema.partial().strict().parse(body.patch))
      .filter(([, value]) => value !== undefined)) as Partial<AgentCreateInput>;
    // Limit fields default to null (unlimited); keep only the limits the request named so a partial
    // limits object never widens the others.
    const rawLimits = body.patch.limits;
    if (patch.limits !== undefined && rawLimits !== null && typeof rawLimits === "object") {
      patch.limits = Object.fromEntries(Object.entries(patch.limits).filter(([name]) => name in rawLimits)) as AgentCreateInput["limits"];
    }
    await admin.refreshKnowledgeEntitlements();
    const result = admin.applyAgentAssistantPatch({
      agentId: decodeURIComponent(agentAssistantApply[1]!),
      expectedRevision: body.expectedRevision,
      patch,
      acknowledged: body.acknowledged,
      source: body.source,
      ...(body.restoredFrom === undefined ? {} : { restoredFrom: body.restoredFrom }),
    });
    return jsonResponse(200, { agent: admin.agentView(result.agent), items: result.items });
  }
  // Owner-only path for capability-widening edits: the authenticated Console/CLI session supplies the
  // acknowledgement keys, unlike the model-facing MCP tool which may only propose them.
  const agentOwnerApply = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/owner-apply$/u);
  if (agentOwnerApply !== null && request.method === "POST") {
    const body = z.object({
      expectedRevision: z.number().int().positive(),
      patch: z.record(z.string(), z.unknown()).refine(value => Object.keys(value).length > 0, "patch must not be empty"),
      acknowledged: z.array(z.string().min(1).max(200)).max(200).default([]),
      dryRun: z.boolean().default(false),
    }).strict().parse(await requestBody(request));
    const patch = Object.fromEntries(Object.entries(agentCreateObjectSchema.partial().strict().parse(body.patch))
      .filter(([, value]) => value !== undefined)) as Partial<AgentCreateInput>;
    const agentId = decodeURIComponent(agentOwnerApply[1]!);
    const effortFellBack = await admin.assertAgentPatchThinkingEffort(agentId, patch, provisionsRoot);
    if (body.dryRun) return jsonResponse(200, { ...admin.previewAgentPatch(agentId, body.expectedRevision, patch), dryRun: true });
    await admin.refreshKnowledgeEntitlements();
    const acknowledged = effortFellBack && body.acknowledged.includes("modelId") && !body.acknowledged.includes("thinkingEffort")
      ? [...body.acknowledged, "thinkingEffort"]
      : body.acknowledged;
    const result = admin.updateAgentConfirmed({
      agentId, expectedRevision: body.expectedRevision, patch, acknowledged,
    });
    return jsonResponse(200, { agent: admin.agentView(result.agent), items: result.items });
  }
  const agentSelfApply = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/self-apply$/u);
  if (agentSelfApply !== null && request.method === "POST") {
    const body = selfApplySchema.parse(await requestBody(request));
    const disallowed = Object.keys(body.patch).filter(key => !SELF_APPLY_FIELDS.includes(key));
    if (disallowed.length > 0) throw new AdminAssistantFieldError(disallowed);
    const patch = Object.fromEntries(Object.entries(agentCreateObjectSchema.partial().strict().parse(body.patch))
      .filter(([, value]) => value !== undefined)) as Partial<AgentCreateInput>;
    const agentId = decodeURIComponent(agentSelfApply[1]!);
    // Explicit unsupported effort is refused; switching model with an unsupported stored effort falls back to "auto".
    const effortFellBack = await admin.assertAgentPatchThinkingEffort(agentId, patch, provisionsRoot);
    if (body.dryRun) return jsonResponse(200, { ...admin.previewAgentPatch(agentId, body.expectedRevision, patch), dryRun: true });
    await admin.refreshKnowledgeEntitlements();
    const acknowledged = effortFellBack && body.acknowledged.includes("modelId") && !body.acknowledged.includes("thinkingEffort")
      ? [...body.acknowledged, "thinkingEffort"]
      : body.acknowledged;
    const result = admin.applyAgentAssistantPatch({
      agentId, expectedRevision: body.expectedRevision, patch, acknowledged, source: "self", actor: body.actor,
    });
    return jsonResponse(200, { revision: result.agent.revision, items: result.items });
  }
  const agentAssistantMessage = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/assistant\/message$/u);
  if (agentAssistantMessage !== null && request.method === "POST") {
    const body = assistantMessageSchema.parse(await requestBody(request));
    return jsonResponse(200, await admin.agentAssistantMessage({ agentId: decodeURIComponent(agentAssistantMessage[1]!), ...body }));
  }
  const agentRestore = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)\/restore$/u);
  if (agentRestore !== null && request.method === "POST") {
    const body = agentRestoreSchema.parse(await requestBody(request));
    await admin.refreshKnowledgeEntitlements();
    const result = admin.restoreAgentRevision({ agentId: decodeURIComponent(agentRestore[1]!), ...body });
    return jsonResponse(200, { agent: admin.agentView(result.agent), items: result.items, skipped: result.skipped });
  }
  const agentMatch = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)$/u);
  if (agentMatch !== null && request.method === "PATCH") {
    const body = agentPatchSchema.parse(await requestBody(request));
    const { expectedRevision, acknowledged, ...rawPatch } = body;
    const patch = Object.fromEntries(
      Object.entries(rawPatch).filter(([, value]) => value !== undefined),
    ) as Partial<AgentCreateInput>;
    const agentId = decodeURIComponent(agentMatch[1]!);
    await admin.assertAgentPatchThinkingEffort(agentId, patch, provisionsRoot);
    const ack = mcpAckRequired(admin.agent(agentId).mcpServers, patch.mcpServers, acknowledged);
    if (ack !== null) return ack;
    await admin.refreshKnowledgeEntitlements();
    return jsonResponse(200, admin.agentView(admin.updateAgent(
      agentId,
      expectedRevision,
      patch,
    )));
  }
  if (agentMatch !== null && request.method === "DELETE") {
    const body = revisionSchema.parse(await requestBody(request));
    admin.deleteAgent(decodeURIComponent(agentMatch[1]!), body.expectedRevision);
    return jsonResponse(200, { deleted: true });
  }
  const agentAction = path.match(
    /^\/api\/admin\/v1\/agents\/([^/]+)\/(enable|disable)$/u,
  );
  if (agentAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.agentView(admin.setAgentEnabled(
      decodeURIComponent(agentAction[1]!),
      agentAction[2] === "enable",
      body.expectedRevision,
    )));
  }
  if (request.method === "GET" && path === "/api/admin/v1/channels") {
    return jsonResponse(200, admin.listChannels());
  }
  if (request.method === "POST" && path === "/api/admin/v1/channels") {
    const body = channelCreateSchema.parse(await requestBody(request));
    const channel = admin.createChannel(body);
    body.clientSecret = "";
    return jsonResponse(201, channel);
  }
  const channelMatch = path.match(/^\/api\/admin\/v1\/channels\/([^/]+)$/u);
  if (channelMatch !== null && request.method === "PATCH") {
    const body = channelPatchSchema.parse(await requestBody(request));
    const channel = admin.configureChannel({
      connectionId: decodeURIComponent(channelMatch[1]!),
      ...body,
    });
    body.clientSecret = "";
    return jsonResponse(200, channel);
  }
  if (channelMatch !== null && request.method === "DELETE") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(
      200,
      admin.deleteChannel(decodeURIComponent(channelMatch[1]!), body.expectedRevision),
    );
  }
  const channelAction = path.match(
    /^\/api\/admin\/v1\/channels\/([^/]+)\/(enable|disable)$/u,
  );
  if (channelAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.setChannelEnabled(
      decodeURIComponent(channelAction[1]!),
      channelAction[2] === "enable",
      body.expectedRevision,
    ));
  }
  const channelDefaultAgent = path.match(
    /^\/api\/admin\/v1\/channels\/([^/]+)\/default-agent$/u,
  );
  if (channelDefaultAgent !== null && request.method === "POST") {
    const body = channelDefaultAgentSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.setChannelDefaultAgent({
      connectionId: decodeURIComponent(channelDefaultAgent[1]!),
      ...body,
    }));
  }
  const channelSmoke = path.match(
    /^\/api\/admin\/v1\/channels\/([^/]+)\/smoke$/u,
  );
  if (channelSmoke !== null && request.method === "POST") {
    const body = channelSmokeSchema.parse(await requestBody(request));
    return jsonResponse(200, await admin.smokeTestChannel({
      connectionId: decodeURIComponent(channelSmoke[1]!),
      ...body,
    }));
  }
  if (request.method === "GET" && path === "/api/admin/v1/workspace-root") {
    return jsonResponse(200, admin.accountWorkspaceRoot());
  }
  if (request.method === "GET" && path === "/api/admin/v1/integrations") {
    return jsonResponse(200, admin.integrations());
  }
  if (request.method === "PATCH" && path === "/api/admin/v1/integrations") {
    const parsed = integrationsPatchSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.updateIntegrations(Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => value !== undefined),
    )));
  }
  if (request.method === "GET" && path === "/api/admin/v1/settings/skill-roots/browse") {
    if (accountWorker) return jsonResponse(403, { code: "operator_required", message: "Directory browsing requires operator access." });
    try {
      const selected = parseSkillRootBrowseQuery(url.searchParams);
      return jsonResponse(200, await browseSkillRootDirectories(dataRoot, { accountWorker, ...(selected === undefined ? {} : { path: selected }), signal: request.signal, roots: admin.settings().skillRoots }));
    } catch (error) {
      if (error instanceof SkillRootBrowseError) return jsonResponse(error.status, { code: error.code, message: error.code === "invalid_request" ? "Directory browse query is invalid." : "Directory is unavailable." });
      throw error;
    }
  }
  if (request.method === "GET" && path === "/api/admin/v1/settings") {
    const settings = admin.settings();
    // Live validation result per configured Skill root, so the settings page can flag roots that went stale.
    return jsonResponse(200, { ...settings, ...(accountWorker ? { skillSourceHosts: readSharedSkillSourceHosts(), gitHosts: readSharedGitHosts() } : {}), workspaceSandbox: workspaceSandboxState(), ...(accountWorker ? { sharedSkillRoots: readSharedSkillRoots() } : {}), skillRootStatus: settings.skillRoots.map((root) => ({
      id: root.id, ...(() => { const code = skillRootFailure(dataRoot, root.path, { accountWorker, sharedRoot: true }); return code === null ? { ok: true } : { ok: false, error: code }; })(),
    })) });
  }
  if (request.method === "PATCH" && path === "/api/admin/v1/settings") {
    const body = await requestBody(request);
    if (accountWorker && body !== null && typeof body === "object" && (Object.hasOwn(body, "skillRoots") || Object.hasOwn(body, "operatorAccounts") || Object.hasOwn(body, "skillSourceHosts") || Object.hasOwn(body, "gitHosts") || Object.hasOwn(body, "repoCache") || Object.hasOwn(body, "isolation"))) {
      return jsonResponse(403, { code: "operator_required", message: "Skill directory and isolation configuration require operator access." });
    }
    // Coding-brief timing is operator-managed; participants have no UI for it (spec 2026-10-16 decision 3).
    if (accountWorker && body !== null && typeof body === "object" && (Object.hasOwn(body, "codingBriefTimeoutMs") || Object.hasOwn(body, "codingBriefSettlementMarginMs"))) {
      return jsonResponse(403, { code: "operator_required", message: "Coding brief timing requires operator access." });
    }
    const patch = settingsPatchSchema.parse(body);
    try {
      return jsonResponse(200, admin.updateSettings(patch as Parameters<AdminService["updateSettings"]>[0]));
    } catch (error) {
      if (error instanceof SkillRootError) return jsonResponse(400, { error: error.code, code: error.code, index: error.index });
      throw error;
    }
  }
  if (request.method === "GET" && path === "/api/admin/v1/provisions") {
    return jsonResponse(200, { ...presentProvisions(readProvisionsRoot(provisionsRoot)), modelSync: await syncPlatformModels({root:provisionsRoot,references:readPlatformModelReferences(provisionsRoot)}) });
  }
  if (request.method === "POST" && path === "/api/admin/v1/provisions/providers") {
    const body = provisionProviderSchema.parse(await requestBody(request));
    const result = await mutateProvisionsRoot(provisionsRoot, (current) => {
      if (body.revision !== undefined && current.revision !== body.revision) return { status: 409 as const, failure: { code: "revision_conflict", message: "配置已变化，请重新读取。" } };
      const existing = current.providers.find((provider) => provider.providerId === body.providerId);
      const apiKey = body.apiKey?.trim() ?? "";
      const models = body.models;
      const sharedModels = body.sharedModels ?? existing?.sharedModels ?? models;
      const unknownShared = sharedModels.find((model) => !models.includes(model));
      if (unknownShared !== undefined) {
        return {
          status: 400 as const,
          failure: {
            code: "shared_model_not_registered",
            message: `Shared model ${unknownShared} is not registered on this provider.`,
          },
        };
      }
      try {
        return {
          status: 200 as const,
          payload: withProviderProvision(current, {
            providerId: body.providerId,
            label: body.label,
            baseUrl: body.baseUrl,
            apiKey: apiKey === "" ? existing?.apiKey ?? "" : apiKey,
            apiFormat: body.apiFormat,
            models,
            sharedModels,
          }),
        };
      } catch (error) {
        return {
          status: 400 as const,
          failure: {
            code: "invalid_provider",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    });
    if (!("payload" in result)) return jsonResponse(result.status, result.failure);
    return jsonResponse(200, { ...presentProvisions(result.payload), modelSync: readPlatformModelSyncStatus(provisionsRoot) });
  }
  const provisionShare = path.match(/^\/api\/admin\/v1\/provisions\/providers\/([^/]+)\/share$/u);
  if (provisionShare !== null && request.method === "POST") {
    const body = provisionShareSchema.parse(await requestBody(request));
    const providerId = decodeURIComponent(provisionShare[1]!);
    const result = await mutateProvisionsRoot(provisionsRoot, (current) => {
      if (body.revision !== undefined && body.revision !== current.revision) return { status: 409 as const, failure: { code: "revision_conflict", message: "配置已变化，请重新读取。" } };
      const existing = current.providers.find((provider) => provider.providerId === providerId);
      if (existing === undefined) {
        return {
          status: 404 as const,
          failure: {
            code: "provider_not_found",
            message: `Provider provision ${providerId} not found.`,
          },
        };
      }
      const unknownShared = body.models.find((model) => !existing.models.includes(model));
      if (unknownShared !== undefined) {
        return {
          status: 400 as const,
          failure: {
            code: "shared_model_not_registered",
            message: `Shared model ${unknownShared} is not registered on this provider.`,
          },
        };
      }
      try {
        return {
          status: 200 as const,
          payload: withProviderProvision(current, {
            ...existing,
            sharedModels: body.models,
          }),
        };
      } catch (error) {
        return {
          status: 400 as const,
          failure: {
            code: "invalid_provider",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    });
    if (!("payload" in result)) return jsonResponse(result.status, result.failure);
    return jsonResponse(200, { ...presentProvisions(result.payload), modelSync: readPlatformModelSyncStatus(provisionsRoot) });
  }
  const provisionProviderTarget = path.match(/^\/api\/admin\/v1\/provisions\/providers\/([^/]+)$/u);
  if (provisionProviderTarget !== null && request.method === "DELETE") {
    const providerId = decodeURIComponent(provisionProviderTarget[1]!);
    const result = await mutateProvisionsRoot(provisionsRoot, (current) => {
      if (!current.providers.some((provider) => provider.providerId === providerId)) {
        return { status: 404 as const, failure: { code: "provider_not_found", message: `Provider provision ${providerId} not found.` } };
      }
      return { status: 200 as const, payload: withoutProviderProvision(current, providerId) };
    });
    if (!("payload" in result)) return jsonResponse(result.status, result.failure);
    return jsonResponse(200, { ...presentProvisions(result.payload), modelSync: readPlatformModelSyncStatus(provisionsRoot) });
  }
  if (request.method === "POST" && path === "/api/admin/v1/provisions/default-model") {
    const body = z.object({
      revision: z.number().int().nonnegative().optional(),
      providerId: z.string().trim().min(1).max(128).optional(),
      model: z.string().trim().min(1).max(200).optional(),
    }).strict().parse(await requestBody(request));
    if ((body.providerId === undefined) !== (body.model === undefined)) {
      return jsonResponse(400, { code: "invalid_request", message: "providerId and model must be given together, or both omitted to clear." });
    }
    const result = await mutateProvisionsRoot(provisionsRoot, (current) => {
      if (body.revision !== undefined && body.revision !== current.revision) return { status: 409 as const, failure: { code: "revision_conflict", message: "配置已变化，请重新读取。" } };
      try {
        return {
          status: 200 as const,
          payload: withDefaultModel(current, body.providerId === undefined ? null : { providerId: body.providerId, model: body.model! }),
        };
      } catch (error) {
        return {
          status: 400 as const,
          failure: { code: "invalid_default_model", message: error instanceof Error ? error.message : "The default model is invalid." },
        };
      }
    });
    if (!("payload" in result)) return jsonResponse(result.status, result.failure);
    return jsonResponse(200, { ...presentProvisions(result.payload), modelSync: readPlatformModelSyncStatus(provisionsRoot) });
  }
  if (request.method === "POST" && path === "/api/admin/v1/provisions/channels") {
    const body = provisionChannelSchema.parse(await requestBody(request));
    const result = await mutateProvisionsRoot(provisionsRoot, (current) => {
      const existing = current.channels.find((channel) => channel.key === body.key);
      const clientSecret = body.clientSecret ?? "";
      if (clientSecret === "" && existing === undefined) {
        return {
          status: 400 as const,
          failure: {
            code: "missing_client_secret",
            message: "A new channel provision requires a client secret.",
          },
        };
      }
      try {
        return {
          status: 200 as const,
          payload: withChannelProvision(current, {
            key: body.key,
            displayName: body.displayName,
            clientId: body.clientId,
            robotCode: body.robotCode,
            clientSecret: clientSecret === "" ? existing!.clientSecret : clientSecret,
          }),
        };
      } catch (error) {
        return {
          status: 400 as const,
          failure: {
            code: "invalid_channel",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    });
    if (!("payload" in result)) return jsonResponse(result.status, result.failure);
    return jsonResponse(200, { ...presentProvisions(result.payload), modelSync: readPlatformModelSyncStatus(provisionsRoot) });
  }
  const provisionProviderModels = path.match(/^\/api\/admin\/v1\/provisions\/providers\/([^/]+)\/(discover|sync|delete-preview)$/u);
  if (provisionProviderModels !== null && request.method === "POST") {
    const providerId = decodeURIComponent(provisionProviderModels[1]!);
    const body = await requestBody(request);
    if (provisionProviderModels[2] !== "sync") z.object({}).strict().parse(body);
    const result = provisionProviderModels[2] === "delete-preview"
      ? await admin.previewProviderDeletion(provisionsRoot, providerId)
      : provisionProviderModels[2] === "discover"
      ? await admin.previewProviderSynchronization(provisionsRoot, providerId)
      : await admin.applyProviderSynchronization(provisionsRoot, providerId, body);
    return jsonResponse(result.status, result.body);
  }
  const provisionProviderDelete = path.match(/^\/api\/admin\/v1\/provisions\/providers\/([^/]+)\/delete$/u);
  if (provisionProviderDelete !== null && request.method === "POST") {
    const providerId = decodeURIComponent(provisionProviderDelete[1]!);
    const result = await admin.applyProviderSynchronization(provisionsRoot, providerId, await requestBody(request), true);
    return jsonResponse(result.status, result.body);
  }
  const provisionChannelDelete = path.match(/^\/api\/admin\/v1\/provisions\/channels\/([^/]+)\/delete$/u);
  if (provisionChannelDelete !== null && request.method === "POST") {
    const key = decodeURIComponent(provisionChannelDelete[1]!);
    const result = await mutateProvisionsRoot(provisionsRoot, (current) => ({
      status: 200 as const,
      payload: withoutChannelProvision(current, key),
    }));
    if (!("payload" in result)) return jsonResponse(result.status, result.failure);
    return jsonResponse(200, { ...presentProvisions(result.payload), modelSync: readPlatformModelSyncStatus(provisionsRoot) });
  }
  if (request.method === "GET" && path === "/api/admin/v1/knowloom/status") {
    return jsonResponse(200, await admin.knowloomStatus());
  }
  if (request.method === "GET" && path === "/api/admin/v1/knowloom/kbs") {
    return jsonResponse(200, await admin.knowloomKbs());
  }
  if (request.method === "POST" && path === "/api/admin/v1/knowloom/query") {
    return jsonResponse(200, await admin.knowloomQuery(
      knowloomQuerySchema.parse(await requestBody(request)),
    ));
  }
  if (request.method === "GET" && path === "/api/admin/v1/knowloom/releases") {
    const kbPath = url.searchParams.get("kbPath") ?? "";
    return jsonResponse(200, admin.knowloomKbReleases(kbPath));
  }
  const sharedProviderIds = (): Set<string> | null => {
    if (accountWorker !== true) return new Set();
    try {
      const shared = readSharedProvisionsRoot(provisionsRoot);
      const state = readProvisionsStateRoot(provisionsRoot);
      if (state === null) return existsSync(join(provisionsRoot, PROVISIONS_STATE_FILE)) ? null : new Set();
      const active = new Set(readManagedProviderProvisions(provisionsRoot).map(item =>
        item.state.runtimeProviderId ?? item.provision.providerId));
      return new Set(shared.providers.flatMap((provider) => {
        const applied = Object.hasOwn(state.providers, provider.providerId)
          ? state.providers[provider.providerId] : undefined;
        const runtimeId = applied?.runtimeProviderId ?? provider.providerId;
        return applied === undefined || !active.has(runtimeId) ? [] : [runtimeId];
      }));
    } catch {
      // Fail closed: an unreadable tenant provisions file must not unmask
      // platform endpoints, so every provider is treated as shared.
      return null;
    }
  };
  const sharedModelProvider = async (modelId: string, snapshot?: Record<string, unknown>): Promise<string | null> => {
    const shared = sharedProviderIds();
    if (shared !== null && shared.size === 0) return null;
    const config = snapshot ?? await admin.modelConfig();
    const catalog = config.catalog;
    if (typeof catalog !== "object" || catalog === null) return null;
    const entry = (catalog as Record<string, unknown>)[modelId];
    if (typeof entry !== "object" || entry === null) return null;
    const provider = (entry as Record<string, unknown>).provider;
    if (typeof provider !== "string") return null;
    return shared === null || shared.has(provider) ? provider : null;
  };
  const sharedManaged = (id: string): { code: string; message: string } | null => {
    const shared = sharedProviderIds();
    if (shared !== null && !shared.has(id)) return null;
    return {
      code: "shared_provider_managed_by_platform",
      message: "This provider is shared from the platform; its endpoint and credentials are managed there.",
    };
  };
  if (request.method === "GET" && path === "/api/admin/v1/models") {
    const config = structuredClone(await admin.modelConfig());
    const reasoningProfiles = await admin.modelReasoningProfiles();
    const shared = sharedProviderIds();
    const isShared = (id: string): boolean => shared === null || shared.has(id);
    const providers = config.providers;
    if (typeof providers === "object" && providers !== null) {
      const records = providers as Record<string, unknown>;
      for (const [id, entry] of Object.entries(records)) {
        if (!isShared(id) || typeof entry !== "object" || entry === null) continue;
        records[id] = maskSharedProviderEntry(entry as Record<string, unknown>);
      }
    }
    const catalog = config.catalog;
    if (typeof catalog === "object" && catalog !== null) {
      for (const entry of Object.values(catalog as Record<string, unknown>)) {
        if (typeof entry !== "object" || entry === null) continue;
        const record = entry as Record<string, unknown>;
        if (typeof record.provider === "string" && isShared(record.provider)) record.shared = true;
      }
    }
    return jsonResponse(200, {
      ...config,
      ...(Object.keys(reasoningProfiles).length > 0 ? { reasoningProfiles } : {}),
      modelSync: readPlatformModelSyncStatus(provisionsRoot),
    });
  }
  if (!accountWorker && readPlatformModelSyncStatus(provisionsRoot).state !== "unmanaged" &&
    ((request.method === "PUT" && path.startsWith("/api/admin/v1/models/")) ||
     (request.method === "POST" && /^\/api\/admin\/v1\/models\/.+\/(delete|import)$/u.test(path)))) {
    return jsonResponse(409, {code:"platform_models_managed_by_provisions",message:"请在平台模型供给中管理。"});
  }
  const providerRoute = path.match(
    /^\/api\/admin\/v1\/models\/providers\/([^/]+)$/u,
  );
  if (providerRoute !== null && request.method === "PUT") {
    const providerId = decodeURIComponent(providerRoute[1]!);
    const managed = sharedManaged(providerId);
    if (managed !== null) return jsonResponse(403, managed);
    const body = providerUpsertSchema.parse(await requestBody(request));
    return jsonResponse(200, await admin.upsertModelProvider({
      providerId,
      ...body,
    }));
  }
  const providerAction = path.match(
    /^\/api\/admin\/v1\/models\/providers\/([^/]+)\/(delete|discover|import)$/u,
  );
  if (providerAction !== null && request.method === "POST") {
    const providerId = decodeURIComponent(providerAction[1]!);
    const managed = sharedManaged(providerId);
    if (managed !== null) return jsonResponse(403, managed);
    if (providerAction[2] === "delete") {
      z.object({}).strict().parse(await requestBody(request));
      return jsonResponse(200, await admin.deleteModelProvider(providerId));
    }
    if (providerAction[2] === "discover") {
      z.object({}).strict().parse(await requestBody(request));
      return jsonResponse(200, await admin.discoverProviderModels(providerId));
    }
    const body = providerImportSchema.parse(await requestBody(request));
    const decision = body.syncToken === undefined ? undefined : { syncToken: body.syncToken, deleteModelIds: body.deleteModelIds! };
    return jsonResponse(200, await admin.importProviderModels(providerId, body.refresh, decision));
  }
  const modelAction = path.match(
    /^\/api\/admin\/v1\/models\/([^/]+)\/(delete|test)$/u,
  );
  if (modelAction !== null && request.method === "POST") {
    z.object({}).strict().parse(await requestBody(request));
    const modelId = decodeURIComponent(modelAction[1]!);
    if (modelAction[2] === "delete") {
      const provider = await sharedModelProvider(modelId);
      if (provider !== null) {
        return jsonResponse(403, {
          code: "shared_provider_managed_by_platform",
          message: "This model comes from a platform-shared provider and cannot be removed here.",
        });
      }
      return jsonResponse(200, await admin.deleteModel(modelId));
    }
    return jsonResponse(200, await admin.testModel(modelId));
  }
  const modelRoute = path.match(/^\/api\/admin\/v1\/models\/([^/]+)$/u);
  if (
    modelRoute !== null &&
    modelRoute[1] !== "providers" &&
    request.method === "PUT"
  ) {
    const parsed = modelUpsertSchema.safeParse(await requestBody(request));
    if (!parsed.success) {
      const fieldCodes: Record<string, string> = {
        upstreamModel: "model_upstream_invalid", label: "model_label_invalid",
        apiFormat: "model_format_invalid", capabilities: "model_capabilities_invalid",
      };
      const field = String(parsed.error.issues[0]?.path[0] ?? "");
      const code = Object.hasOwn(fieldCodes, field) ? fieldCodes[field] : "invalid_request";
      return jsonResponse(400, { code });
    }
    const body = parsed.data;
    const managed = sharedManaged(body.providerId);
    if (managed !== null) return jsonResponse(403, managed);
    let modelId: string;
    try { modelId = decodeURIComponent(modelRoute[1]!).trim(); }
    catch { return jsonResponse(400, { code: "model_id_invalid" }); }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(modelId)) {
      return jsonResponse(400, { code: "model_id_invalid" });
    }
    let config: Record<string, unknown>, provider: string | null;
    try {
      config = await admin.modelConfig();
      provider = await sharedModelProvider(modelId, config);
    } catch {
      return jsonResponse(503, { code: "model_catalog_unavailable" });
    }
    if (provider !== null) return jsonResponse(403, { code: "shared_provider_managed_by_platform" });
    if (!config.providers || typeof config.providers !== "object" || Array.isArray(config.providers)) {
      return jsonResponse(503, { code: "model_catalog_unavailable" });
    }
    if (!Object.hasOwn(config.providers, body.providerId)) {
      return jsonResponse(404, { code: "model_provider_missing" });
    }
    try {
      return jsonResponse(200, await admin.upsertModel({
        modelId,
        providerId: body.providerId,
        upstreamModel: body.upstreamModel,
        label: body.label,
        ...(body.apiFormat ? { apiFormat: body.apiFormat } : {}),
        ...(body.capabilities ? { capabilities: body.capabilities } : {}),
      }));
    } catch {
      return jsonResponse(503, { code: "model_save_unconfirmed" });
    }
  }
  if (request.method === "GET" && path === "/api/admin/v1/qca/catalog") {
    return jsonResponse(200, await admin.qcaCatalog());
  }
  if (
    request.method === "GET" &&
    path === "/api/admin/v1/conversations/discovered"
  ) {
    return jsonResponse(200, admin.listDiscoveredConversations());
  }
  if (request.method === "GET" && path === "/api/admin/v1/installations") {
    return jsonResponse(200, await Promise.all(admin.listInstallations().map((item) => admin.installationView(item))));
  }
  if (
    request.method === "GET" &&
    path === "/api/admin/v1/announcements/targets"
  ) {
    const agentId = z.string().uuid().parse(url.searchParams.get("agentId"));
    return jsonResponse(200, admin.listAnnouncementTargets(agentId));
  }
  if (request.method === "GET" && path === "/api/admin/v1/announcements") {
    const agentId = url.searchParams.get("agentId");
    const values = admin.listAnnouncements();
    return jsonResponse(
      200,
      agentId === null ? values : values.filter((item) => item.agentId === agentId),
    );
  }
  if (
    request.method === "POST" &&
    path === "/api/admin/v1/announcements/drafts"
  ) {
    return jsonResponse(201, await admin.createAnnouncementDraft(
      stripUndefined(announcementDraftSchema.parse(await requestBody(request))),
    ));
  }
  const announcementTargetRetry = path.match(
    /^\/api\/admin\/v1\/announcements\/([^/]+)\/targets\/([^/]+)\/retry$/u,
  );
  if (announcementTargetRetry !== null && request.method === "POST") {
    const body = announcementRetrySchema.parse(await requestBody(request));
    return jsonResponse(200, admin.retryAnnouncementTarget({
      announcementId: decodeURIComponent(announcementTargetRetry[1]!),
      targetId: decodeURIComponent(announcementTargetRetry[2]!),
      ...body,
    }));
  }
  const announcementConfirm = path.match(
    /^\/api\/admin\/v1\/announcements\/([^/]+)\/confirm$/u,
  );
  if (announcementConfirm !== null && request.method === "POST") {
    const body = announcementConfirmSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.confirmAnnouncement({
      announcementId: decodeURIComponent(announcementConfirm[1]!),
      ...body,
    }));
  }
  const announcementMatch = path.match(
    /^\/api\/admin\/v1\/announcements\/([^/]+)$/u,
  );
  if (announcementMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.announcement(
      decodeURIComponent(announcementMatch[1]!),
    ));
  }
  if (announcementMatch !== null && request.method === "PATCH") {
    const body = announcementEditSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.editAnnouncement({
      announcementId: decodeURIComponent(announcementMatch[1]!),
      ...body,
    }));
  }
  // The authenticated gateway already selected this tenant's Registry. Never
  // derive routine ownership or a different registry from request headers/body.
  const routineActor = { kind: "operator" } as const;
  if (path === "/api/admin/v1/routines/preview" && request.method === "POST") {
    const { schedule } = routinePreviewSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.scheduledRoutines().preview(schedule));
  }
  if (path === "/api/admin/v1/routines/targets" && request.method === "GET") {
    return jsonResponse(200, admin.scheduledRoutines().targets(routineActor, z.string().uuid().parse(url.searchParams.get("agentId"))));
  }
  if (path === "/api/admin/v1/routines" && request.method === "GET") {
    return jsonResponse(200, admin.scheduledRoutines().list(routineActor));
  }
  if (path === "/api/admin/v1/routines" && request.method === "POST") {
    const { expectedNextRunAt, ...input } = scheduledRoutineCreateSchema.parse(await requestBody(request));
    return jsonResponse(201, admin.scheduledRoutines().create(routineActor, input, expectedNextRunAt));
  }
  const routineAction = path.match(/^\/api\/admin\/v1\/routines\/([^/]+)\/(enable|disable|remove|run-now)$/u);
  if (routineAction !== null && request.method === "POST") {
    const id = z.string().uuid().parse(decodeURIComponent(routineAction[1]!));
    const { expectedRevision } = revisionSchema.parse(await requestBody(request));
    const service = admin.scheduledRoutines();
    if (routineAction[2] === "run-now") return jsonResponse(202, service.runNow(routineActor, id, expectedRevision));
    if (routineAction[2] === "remove") return jsonResponse(200, service.remove(routineActor, id, expectedRevision));
    return jsonResponse(200, service.setEnabled(routineActor, id, routineAction[2] === "enable", expectedRevision));
  }
  const routineJobs = path.match(/^\/api\/admin\/v1\/routines\/([^/]+)\/jobs$/u);
  if (routineJobs !== null && request.method === "GET") {
    const pagination = routineHistoryQuerySchema.parse(Object.fromEntries(Array.from(url.searchParams.keys(), key => {
      const values = url.searchParams.getAll(key);
      return [key, values.length === 1 ? values[0] : values];
    })));
    return jsonResponse(200, admin.scheduledRoutines().jobs(routineActor, z.string().uuid().parse(decodeURIComponent(routineJobs[1]!)), pagination));
  }
  const routineJob = path.match(/^\/api\/admin\/v1\/routine-jobs\/([^/]+)$/u);
  if (routineJob !== null && request.method === "GET") {
    return jsonResponse(200, admin.scheduledRoutines().job(routineActor, z.string().uuid().parse(decodeURIComponent(routineJob[1]!))));
  }
  const routineMatch = path.match(/^\/api\/admin\/v1\/routines\/([^/]+)$/u);
  if (routineMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.scheduledRoutines().get(routineActor, z.string().uuid().parse(decodeURIComponent(routineMatch[1]!))));
  }
  if (routineMatch !== null && request.method === "PATCH") {
    const { expectedRevision, expectedNextRunAt, ...patch } = scheduledRoutinePatchSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.scheduledRoutines().update(routineActor, z.string().uuid().parse(decodeURIComponent(routineMatch[1]!)), expectedRevision, stripUndefined(patch), expectedNextRunAt));
  }
  if (path === "/api/admin/v1/robots" && request.method === "GET") {
    return jsonResponse(200, admin.robots().list());
  }
  if (path === "/api/admin/v1/robots" && request.method === "POST") {
    return jsonResponse(201, admin.robots().add(stripUndefined(robotCreateSchema.parse(await requestBody(request)))));
  }
  if (path === "/api/admin/v1/robot-bindings" && request.method === "GET") {
    const agentId = url.searchParams.get("agentId");
    const robotId = url.searchParams.get("robotId");
    return jsonResponse(200, admin.robots().bindings({
      ...(agentId === null ? {} : { agentId: z.string().uuid().parse(agentId) }),
      ...(robotId === null ? {} : { robotId: z.string().uuid().parse(robotId) }),
    }));
  }
  if (path === "/api/admin/v1/robot-bindings" && request.method === "POST") {
    return jsonResponse(201, admin.robots().bind(stripUndefined(robotBindSchema.parse(await requestBody(request)))));
  }
  if (path === "/api/admin/v1/robot-bindings/impact" && request.method === "GET") {
    return jsonResponse(200, admin.robots().impact(z.string().uuid().parse(url.searchParams.get("agentId"))));
  }
  const robotBindingMatch = path.match(/^\/api\/admin\/v1\/robot-bindings\/([^/]+)$/u);
  if (robotBindingMatch !== null && request.method === "PATCH") {
    const { expectedRevision, ...patch } = robotBindingPatchSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.robots().updateBinding(decodeURIComponent(robotBindingMatch[1]!), expectedRevision, stripUndefined(patch)));
  }
  const robotUnbind = path.match(/^\/api\/admin\/v1\/robot-bindings\/([^/]+)\/unbind$/u);
  if (robotUnbind !== null && request.method === "POST") {
    const { expectedRevision } = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.robots().unbind(decodeURIComponent(robotUnbind[1]!), expectedRevision));
  }
  const robotAction = path.match(/^\/api\/admin\/v1\/robots\/([^/]+)\/(rotate|test|remove)$/u);
  if (robotAction !== null && request.method === "POST") {
    const robotId = decodeURIComponent(robotAction[1]!);
    if (robotAction[2] === "test") {
      const expectations = testSendSchema.parse(await requestBody(request));
      return jsonResponse(200, await admin.robots().test(robotId, expectations));
    }
    if (robotAction[2] === "remove") {
      return jsonResponse(200, admin.robots().remove(robotId, revisionSchema.parse(await requestBody(request)).expectedRevision));
    }
    const { expectedRevision, ...credential } = robotRotateSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.robots().rotate(robotId, expectedRevision, stripUndefined(credential)));
  }
  const robotMatch = path.match(/^\/api\/admin\/v1\/robots\/([^/]+)$/u);
  if (robotMatch !== null && request.method === "GET") {
    const robotId = decodeURIComponent(robotMatch[1]!);
    return jsonResponse(200, { robot: admin.robots().get(robotId), bindings: admin.robots().bindings({ robotId }) });
  }
  if (robotMatch !== null && request.method === "PATCH") {
    const { expectedRevision, ...patch } = robotPatchSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.robots().update(decodeURIComponent(robotMatch[1]!), expectedRevision, stripUndefined(patch)));
  }
  if (
    request.method === "POST" &&
    path === "/api/admin/v1/installations/bind"
  ) {
    return jsonResponse(201, admin.bindInstallation(bindSchema.parse(
      await requestBody(request),
    )));
  }
  const installationAction = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/(pause|resume|unbind)$/u,
  );
  if (installationAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.setInstallationState(
      decodeURIComponent(installationAction[1]!),
      installationAction[2] as "pause" | "resume" | "unbind",
      body.expectedRevision,
    ));
  }
  const installationRebind = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/rebind$/u,
  );
  if (installationRebind !== null && request.method === "POST") {
    const body = rebindSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.rebindInstallation({
      installationId: decodeURIComponent(installationRebind[1]!),
      ...body,
    }));
  }
  const installationReplyMode = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/reply-mode$/u,
  );
  if (installationReplyMode !== null && request.method === "POST") {
    const body = z.object({
      replyMode: z.enum(["mention_only", "adaptive"]),
      expectedRevision: z.number(),
    }).parse(await requestBody(request));
    return jsonResponse(200, admin.setInstallationReplyMode(
      decodeURIComponent(installationReplyMode[1]!),
      body.replyMode,
      body.expectedRevision,
    ));
  }
  const installationTextGuards = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/text-guards$/u,
  );
  if (installationTextGuards !== null && request.method === "POST") {
    const body = z.object({
      expectedRevision: z.number(),
      textGuards: z.object({
        incompleteTurn: z.boolean().optional(),
        language: z.boolean().optional(),
        fragmentary: z.boolean().optional(),
        emptyDeliveryWording: z.boolean().optional(),
        conversationCollapse: z.boolean().optional(),
      }).strict(),
    }).parse(await requestBody(request));
    return jsonResponse(200, admin.setInstallationTextGuards(
      decodeURIComponent(installationTextGuards[1]!),
      parseTextGuards(body.textGuards),
      body.expectedRevision,
    ));
  }
  const installationTaskMode = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/task-mode$/u,
  );
  if (installationTaskMode !== null && request.method === "POST") {
    const body = z.object({
      taskMode: z.enum(["conversation", "private_task", "answer_only"]),
      expectedRevision: z.number(),
    }).parse(await requestBody(request));
    return jsonResponse(200, admin.setInstallationTaskMode(
      decodeURIComponent(installationTaskMode[1]!),
      body.taskMode,
      body.expectedRevision,
    ));
  }
  const installationSkillChoices = path.match(/^\/api\/admin\/v1\/installations\/([^/]+)\/skill-choices$/u);
  if (installationSkillChoices !== null && request.method === "GET") return jsonResponse(200, admin.installationSkillChoices(decodeURIComponent(installationSkillChoices[1]!)));
  const installationRunPolicy = path.match(/^\/api\/admin\/v1\/installations\/([^/]+)\/run-policy$/u);
  if (installationRunPolicy !== null && request.method === "POST") {
    const body = z.object({ runPolicy: installationRunPolicySchema, expectedRevision: z.number().int().positive() }).strict().parse(await requestBody(request));
    return jsonResponse(200, admin.setInstallationRunPolicy(decodeURIComponent(installationRunPolicy[1]!), body.runPolicy, body.expectedRevision));
  }
  const installationWebAccess = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/web-access$/u,
  );
  if (installationWebAccess !== null && request.method === "POST") {
    const body = z.object({
      webAccess: z.enum(["inherit", "on", "off"]).optional(),
      /** Legacy boolean body: true is `on`, false is `off`. */
      enabled: z.boolean().optional(),
      expectedRevision: z.number(),
    }).refine(value => (value.webAccess === undefined) !== (value.enabled === undefined), "webAccess is required")
      .parse(await requestBody(request));
    return jsonResponse(200, admin.setInstallationWebAccess(
      decodeURIComponent(installationWebAccess[1]!),
      body.webAccess ?? (body.enabled ? "on" : "off"),
      body.expectedRevision,
    ));
  }
  const installationTraceList = path.match(/^\/api\/admin\/v1\/installations\/([^/]+)\/traces$/u);
  if (installationTraceList !== null && request.method === "GET") {
    const installationId = decodeURIComponent(installationTraceList[1]!);
    admin.installation(installationId);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    try {
      const files = new PersonalTraceStore(dataRoot, { readonly: true }).listOwners("installation", installationId).slice(0, limit);
      return jsonResponse(200, { traces: files.map((file) => ({ correlationId: file.fileId, bytes: file.bytes, updatedAt: file.updatedAt })) });
    } catch { return jsonResponse(404, { code: "not_found", message: "Not found." }); }
  }
  const installationTrace = path.match(/^\/api\/admin\/v1\/installations\/([^/]+)\/traces\/([^/]+)$/u);
  if (installationTrace !== null && request.method === "GET") {
    const installationId = decodeURIComponent(installationTrace[1]!);
    const correlationId = decodeURIComponent(installationTrace[2]!);
    admin.installation(installationId);
    const after = Number(url.searchParams.get("after")) || 0;
    const limit = Number(url.searchParams.get("limit")) || 200;
    try {
      const page = new PersonalTraceStore(dataRoot, { readonly: true }).readFrom({ ownerKind: "installation", ownerId: installationId, fileId: correlationId }, { after, limit });
      return jsonResponse(200, { installationId, correlationId, ...page, mcpAudit: admin.installationMcpAudit(installationId, correlationId) });
    } catch (error) {
      if (error instanceof Error && error.message === "trace_id_invalid") return jsonResponse(404, { code: "not_found", message: "Not found." });
      throw error;
    }
  }
  const installationSharedMcpAudit = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/shared-mcp\/audit$/u,
  );
  if (installationSharedMcpAudit !== null && request.method === "GET") {
    return jsonResponse(200, { writes: admin.installationSharedMcpAudit(decodeURIComponent(installationSharedMcpAudit[1]!), 20) });
  }
  const installationSharedMcp = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/shared-mcp$/u,
  );
  if (installationSharedMcp !== null && request.method === "PUT") {
    const body = z.object({
      servers: z.array(z.object({ serverId: z.string(), tools: z.array(z.union([z.string(), z.object({ name: z.string(), access: z.string() })])) })),
      expectedRevision: z.number(),
      acknowledged: z.array(z.string()).optional(),
    }).parse(await requestBody(request));
    const updated = await admin.setInstallationSharedMcp(decodeURIComponent(installationSharedMcp[1]!), {
      servers: body.servers,
      expectedRevision: body.expectedRevision,
      ...(body.acknowledged === undefined ? {} : { acknowledged: body.acknowledged }),
    });
    return jsonResponse(200, await admin.installationView(updated));
  }
  const installationShareSource = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/share-source$/u,
  );
  if (installationShareSource !== null && request.method === "PUT") {
    const body = z.object({
      shareSource: z.unknown(),
      expectedRevision: z.number(),
      acknowledged: z.array(z.string()).optional(),
    }).parse(await requestBody(request));
    const updated = await admin.setInstallationShareSource(decodeURIComponent(installationShareSource[1]!), {
      shareSource: body.shareSource === undefined ? null : body.shareSource,
      expectedRevision: body.expectedRevision,
      ...(body.acknowledged === undefined ? {} : { acknowledged: body.acknowledged }),
    });
    return jsonResponse(200, await admin.installationView(updated));
  }
  if (installationShareSource !== null && request.method === "GET") {
    const installation = admin.installation(decodeURIComponent(installationShareSource[1]!));
    return jsonResponse(200, { shareSource: installation.shareSource, pending: pendingShareItems(installation.shareSource), revision: installation.revision });
  }
  const installationGroupSharing = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/group-sharing$/u,
  );
  if (installationGroupSharing !== null && request.method === "PUT") {
    const body = z.object({
      mode: z.string(),
      sourceAccountId: z.string().nullable().optional(),
      pluginIds: z.array(z.string()).optional(),
      expectedRevision: z.number(),
      acknowledged: z.array(z.string()).optional(),
    }).parse(await requestBody(request));
    const updated = await admin.setInstallationGroupSharing(decodeURIComponent(installationGroupSharing[1]!), {
      mode: body.mode,
      ...(body.sourceAccountId === undefined ? {} : { sourceAccountId: body.sourceAccountId }),
      ...(body.pluginIds === undefined ? {} : { pluginIds: body.pluginIds }),
      expectedRevision: body.expectedRevision,
      ...(body.acknowledged === undefined ? {} : { acknowledged: body.acknowledged }),
    });
    return jsonResponse(200, await admin.installationView(updated));
  }
  const installationGroupSharingCandidates = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/group-sharing\/candidates$/u,
  );
  if (installationGroupSharingCandidates !== null && request.method === "GET") {
    return jsonResponse(200, { candidates: await admin.groupSharingCandidates(decodeURIComponent(installationGroupSharingCandidates[1]!)) });
  }
  const knowledgeMatch = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge$/u,
  );
  if (knowledgeMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.installationKnowledge(
      decodeURIComponent(knowledgeMatch[1]!),
    ));
  }
  const groupProfileMatch = path.match(/^\/api\/admin\/v1\/installations\/([^/]+)\/memory\/profile$/u);
  if (groupProfileMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.groupProfile(decodeURIComponent(groupProfileMatch[1]!)));
  }
  const groupProfileRetire = path.match(/^\/api\/admin\/v1\/installations\/([^/]+)\/memory\/profile\/([^/]+)\/retire$/u);
  if (groupProfileRetire !== null && request.method === "POST") {
    return jsonResponse(200, admin.retireGroupProfileEntry(decodeURIComponent(groupProfileRetire[1]!), decodeURIComponent(groupProfileRetire[2]!)));
  }
  const dreamJournalMatch = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/dream-journal$/u,
  );
  if (dreamJournalMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.dreamJournal(
      decodeURIComponent(dreamJournalMatch[1]!),
    ));
  }
  const knowledgeImport = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/import$/u,
  );
  if (knowledgeImport !== null && request.method === "POST") {
    const body = knowledgeImportSchema.parse(await requestBody(request));
    return jsonResponse(201, admin.importStaticKnowledge({
      installationId: decodeURIComponent(knowledgeImport[1]!),
      ...body,
    }));
  }
  const staticKnowledgeAction = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/bundles\/([^/]+)\/disable$/u,
  );
  if (staticKnowledgeAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.disableStaticKnowledge({
      installationId: decodeURIComponent(staticKnowledgeAction[1]!),
      bundleId: decodeURIComponent(staticKnowledgeAction[2]!),
      expectedRevision: body.expectedRevision,
    }));
  }
  const dynamicKnowledgeMatch = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/candidates\/([^/]+)$/u,
  );
  if (dynamicKnowledgeMatch !== null && request.method === "PATCH") {
    const body = candidatePatchSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.editDynamicKnowledge({
      installationId: decodeURIComponent(dynamicKnowledgeMatch[1]!),
      candidateId: decodeURIComponent(dynamicKnowledgeMatch[2]!),
      ...body,
    }));
  }
  const dynamicKnowledgeAction = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/candidates\/([^/]+)\/(confirm|reject)$/u,
  );
  if (dynamicKnowledgeAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    const input = {
      installationId: decodeURIComponent(dynamicKnowledgeAction[1]!),
      candidateId: decodeURIComponent(dynamicKnowledgeAction[2]!),
      expectedRevision: body.expectedRevision,
    };
    return jsonResponse(
      200,
      dynamicKnowledgeAction[3] === "confirm"
        ? admin.confirmDynamicKnowledge(input)
        : admin.rejectDynamicKnowledge(input),
    );
  }
  if (request.method === "GET" && path === "/api/admin/v1/tasks") {
    const installationId = url.searchParams.get("installationId");
    const rawState = url.searchParams.get("state");
    return jsonResponse(200, admin.listTasks({
      installationId,
      state: rawState as Parameters<AdminService["listTasks"]>[0]["state"],
    }));
  }
  const taskAction = path.match(
    /^\/api\/admin\/v1\/tasks\/([^/]+)\/(cancel|retry)$/u,
  );
  if (taskAction !== null && request.method === "POST") {
    const body = taskAttemptActionSchema.parse(await requestBody(request));
    const taskId = decodeURIComponent(taskAction[1]!);
    return jsonResponse(
      200,
      taskAction[2] === "cancel"
        ? admin.cancelTask(
            taskId,
            body.expectedRevision,
            body.expectedAttemptId,
            body.expectedAttemptRevision,
          )
        : admin.retryTask(
            taskId,
            body.expectedRevision,
            body.expectedAttemptId,
            body.expectedAttemptRevision,
          ),
    );
  }
  const taskMatch = path.match(/^\/api\/admin\/v1\/tasks\/([^/]+)$/u);
  if (taskMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.taskDetail(decodeURIComponent(taskMatch[1]!)));
  }
  return jsonResponse(404, { code: "not_found", message: "Not found." });
}

async function requestBody(request: Request, limit = MAX_BODY_BYTES): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > limit) {
    throw new Error("request body is too large");
  }
  const text = await request.text();
  if (Buffer.byteLength(text) > limit) {
    throw new Error("request body is too large");
  }
  return JSON.parse(text) as unknown;
}

function authorized(request: Request, token: string): boolean {
  const provided = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${token}`;
  const left = new TextEncoder().encode(provided);
  const right = new TextEncoder().encode(expected);
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function textResponse(body: string, contentType: string): Response {
  return new Response(body, {
    status: 200,
    headers: { ...SECURITY_HEADERS, "content-type": contentType },
  });
}

const SHARED_PROVIDER_ENTRY_ALLOWLIST = /^(label|api_format|credential_status|models|capabilities)$/u;

function maskSharedProviderEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = { shared: true, base_url: "" };
  for (const [name, value] of Object.entries(entry)) {
    if (!SHARED_PROVIDER_ENTRY_ALLOWLIST.test(name)) continue;
    masked[name] = value;
  }
  return masked;
}

function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" },
  });
}
