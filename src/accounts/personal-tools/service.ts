import { dwsSlotForIdentity } from "./dws-connections.ts";
import { isA2aInboundMode, type A2aInboundMode, type A2aInboundPolicySnapshot } from "./a2a-inbound-store.ts";
import type { QcaOutboundAdapter, QcaOutboundOptions } from "./qca-outbound.ts";
import { renderRunInput, stripRenderedContext } from "../../agents/api/context.ts";
import { OwnerMessageHost } from "./owner-message.ts";
import { createPersonalMemoryService, type PersonalMemoryService, type PersonalMemoryServiceOptions } from "../../knowledge/personal-memory-service.ts";
import { PersonalMemoryError, type MemoryStores } from "../../memory/memory-service.ts";
import type { GroupDirectoryPort } from "../../memory/group-admin.ts";
import { groupMemoryGet, groupMemoryNote, groupMemoryPin, groupMemorySearch, type GroupMemoryPort, type GroupRunMemory } from "../../memory/group-notebook.ts";
import { a2aMemoryGet, a2aMemoryNote, a2aMemorySearch, type A2aRunMemory } from "../../memory/a2a-memory.ts";
import { ForegroundMemoryInjection, planForegroundMemory } from "../../knowledge/memory-profile.ts";
import { AGENT_MEMORY_BUDGET, agentMemoryGet, agentMemoryNote, agentMemorySearch, type AgentMemoryNoteResult } from "../../memory/agent-memory.ts";
import type { TaskConnectorCreatePort, TaskConnectorToolPort } from "../../task-connector/tool-protocol.ts";
import { loopConversationKey } from "../../loops/channel-steering.ts";
import { createLoopExecutionPort, loopView } from "../../loops/execution-port.ts";
import { loopCycleInput } from "../../loops/checkpoint-state.ts";
import { allowsTrustedTwinHostExecution } from "./digital-twin/execution-policy.ts";
import { buildTwinBatchInput, readTwinBatchInput } from "./digital-twin/batch-input.ts";
import { TwinAdmissionInvalidError } from "./digital-twin/admission.ts";
import { refineTwinOutcome, twinOutcomeHint } from "./digital-twin/delivery-adapter.ts";
import { TwinHost } from "./digital-twin/composition.ts";
import type { MonitorCompletionInput, MonitorModelResolution } from "./digital-twin/monitor-model.ts";
import { TwinResourceAuthority } from "./digital-twin/resource-authority.ts";
import { createTwinKnowledgeAdmissionSnapshot, isTwinKnowledgeAdmissionCurrent, type TwinKnowledgeAdmissionInput } from "./digital-twin/knowledge-admission.ts";
import { normalizeTwinKnowledgeSnapshot, twinKnowledgeSnapshotsEqual, type TwinKnowledgeSnapshot } from "./digital-twin/knowledge-authority.ts";
import { resolveTwinKnowledgeSelection } from "./digital-twin/knowledge-selection.ts";
import { twinKnowledgeContextView, type TwinKnowledgeContextView } from "./digital-twin/knowledge-context.ts";
import type { TwinInstanceKnowledgeExpectation } from "./digital-twin/receipts.ts";
import {
  addMcpServer as addScopedMcpServer,
  addStdioMcpServer as addScopedStdioMcpServer,
  removeMcpServer as removeScopedMcpServer,
  rotateMcpServerCredentials as rotateScopedMcpServerCredentials,
  updateMcpServerSettings as updateScopedMcpServerSettings,
  type AddMcpServerInput,
  type AddMcpStdioServerInput,
  type McpListedServer,
  type UpdateMcpServerPatchInput,
} from "../../mcp/servers.ts";
import { mcpHostClass } from "../../mcp/endpoint-policy.ts";
import { CredentialStore } from "../../secrets/credential-store.ts";
import type { PublicConversation } from "./channel-public-context.ts";
import { personalWorkspaceScope } from "./workspace-scope.ts";
import type { ScheduleConversationDelivery, ScheduleOrigin } from "./schedule-conversation.ts";
import { filterRunSkills, normalizeRunPolicy, runPolicyInstruction, INGRESS_WEB_OFF_INSTRUCTION, installationRunContextSchema, type InstallationRunContext, type InstallationRunPolicy } from "../../conversations/run-policy.ts";
import { executorFailureReasonLine, ModelFailureTracker } from "../../runtime/model-failure-reason.ts";
import { WEB_ACCESS_SERVER_NAME } from "../../web/access-config.ts";
import { featureEnabled } from "../../config/features.ts";
import { readSettings } from "../../config/settings.ts";
import { SHARED_MCP_HIGH_HOURLY_LIMIT, SHARED_MCP_WRITE_HOURLY_LIMIT, sharedMcpEntryStatus } from "../../mcp/shared-mcp.ts";
import { DynamicKnowledgeService } from "../../knowledge/dynamic-service.ts";
import { extractFacts, recordExtractedFacts, type FactExtractorPort } from "../../knowledge/fact-extractor.ts";
import { indexMemoryAliases } from "../../knowledge/memory-aliases.ts";
import type { MemoryEntry } from "../../knowledge/memory-lifecycle.ts";
import { correctionRecorder, recordRunMemoryUsage, type InjectedMemory } from "../../knowledge/memory-usage.ts";
import {
  MemoryRetrievalTimeoutError,
  MemoryRetrievalWorkerPool,
  type MemoryRetrievalClient,
} from "../../knowledge/retrieval-worker-client.ts";
import { DEFAULT_MEMORY_RETRIEVAL_TIMEOUT_MS } from "../../knowledge/retrieval-worker-contract.ts";
import { buildProcedureOutline } from "../../knowledge/procedure-outline.ts";
import { narrationFromTrace } from "../../presentation/run-narration.ts";
import { renderSkillDraftOffer, SKILL_DRAFT_OFFER_MAX } from "../../memory/skill-candidates.ts";
import { knowledgeSignalKind } from "../../knowledge/conversation-observer.ts";
import { isKnowledgeQuestion } from "../../knowledge/intent.ts";
import { agentOwnerRecord, AgentRecordReader, type AgentOwnerRecord, type AgentRecord } from "./agent-record.ts";
import { topLevelConversationCalls, type ActivityItem, type TaskSource } from "./conversation-activity.ts";
import { OutcomeMemory } from "../../knowledge/outcome-memory.ts";
import { RunOutcomeCollector } from "../../knowledge/outcome-observer.ts";
import type { WorkspaceStore } from "../../workspaces/workspace-store.ts";
import { tenantRegistryFile } from "../../chat/directory.ts";
import { Registry } from "../../storage/registry.ts";
import { AdminService, AdminRevisionConflictError } from "../../admin/admin-service.ts";
import { WorkspaceManager } from "../../workspaces/workspace-manager.ts";
import { groupSkillInstallAccount, groupSkillInstallArgsSchema, groupSkillInstallResult, installGroupLibrarySkill, type GroupSkillInstallContext, type GroupSkillInstallScope } from "../../skills/group-skill-install.ts";
import { pluginAwareness, type PluginAwareness } from "../../skills/plugin-skills.ts";
import type { RunPluginEntry, RunPluginSnapshot } from "./plugin-snapshots.ts";
import { buildPluginResourceTransfers, preparePluginResources } from "../../executor/plugin-resources.ts";
import type { PluginPreparationFact } from "../../executor/plugin-contract.ts";
import type { PluginDispatch } from "../../executor/link-server.ts";
import type { StoredPluginPackage } from "../../plugins/model.ts";
import { bootstrapBuiltinPlugins, stageBuiltinPlugins, type BuiltinBootstrapResult } from '../../plugins/builtin-packages.ts';
import { createNativeDwsHost, attachNativeDwsHost } from "./native-dws-host.ts";
import { hostEnvCliGuidance, type HostEnvironmentInfo } from "../../personal/host-tools-probe.ts";
import { classifyDwsCommand, executeHostDwsBinary, formatDwsApprovalSummary } from "../../personal/dws-gate.ts";
import { createDwsProviderRuntime } from './provider-runtime.ts';
import { taskImages } from "./task-images.ts";
import { taskFiles, taskFilesIdentity } from "./task-files.ts";
import { personalInboundFilesDirectory, readPersonalInboundFiles, storeInboundFiles, type InboundFileBytes } from "../../media/inbound-file-store.ts";
import type { RuntimeFileAttachment, RuntimeImageAttachment } from "../../intake/intake-model.ts";
import { createNativeAccountRuntime } from "./native-account-runtime.ts";
import { NativeAccountLifecycle } from "./native-account-auth.ts";
import { PersonalPluginService } from "./plugin-service.ts";
import { McpEntryStore, mcpEntryInputSchema, type McpEntryDeclaration, type McpEntryInput, type McpEntryView } from "./mcp-entry-store.ts";
import { isShareLevel, shareLevelRank } from "../../share-source.ts";
import type { PersonalPluginHttpService } from "./plugin-http-contract.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { API_CONVERSATION_ID, a2aConversationSessionKey, apiConversationOf, apiConversationSessionKey, apiConversationSourceId, apiThreadOf, fallbackAgentThreadId } from "./api-conversation.ts";
import { contentDigest, decide } from "./attention-policy.ts";
import { destinationKey } from "./attention-store.ts";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  preparePersonalActionPolicy,
  type GeneralPersonalToolsRequest, type GeneralPersonalToolsRunRef, type PersonalAuthorityDecision, type PersonalExecutionPort,
} from "@aerie/agent-core/general-personal-tools";
import { agentHomePath, type VoxLoomPaths } from "../../config/paths.ts";
import { platformWebAccessEnabled } from "../../web/platform-web-access.ts";
import { resolveWebAccess, type InstallationWebAccess, type WebAccessResolution } from "../../web/resolve-web-access.ts";
import type { ExecutorLinkServer } from "../../executor/link-server.ts";
import { mcpMountServerName } from "../../executor/mcp-mount.ts";
import { stableMountKey, stableScopeServerId } from "../../knowledge/stable-scope-names.ts";
import { AgentSkillStore } from "../../skills/agent-skill-store.ts";
import { dispatchNeverReachedExecutor, dispatchCleanupOf } from "../../executor/link-server.ts";
import type { ExecutorModelGate } from "../../executor/model-sync.ts";
import type { RuntimeHost, GenericRunInput, RuntimeOutputEvent, RuntimeRunOptions, RuntimeRunResult } from "../../runtime/runtime-host.ts";
import { unavailablePersonalActionDriver, type PersonalActionDriver, type PersonalExecutionEvent } from "./action-driver.ts";
import { reconcileInstructionBlocks } from "../../runtime/instruction-blocks.ts";
import { planResult } from "./delivery-port.ts";
import { INTERRUPTED_BY_RESTART, decideOutcomeKind, isInterruptedReason, peerReplyCoversResult, silenceAllowed, type RunOutcomeKind } from "./run-outcome-kind.ts";
import { silentRunInstructions } from "./silent-run-instructions.ts";
import { enabledTextGuards, orderInstructionBlocks, type AgentTeam, type InstallationTextGuards } from "../../domain.ts";
import { AGENT_CALL_LIMITS, DEFAULT_AGENT_CALL_LIMITS } from "./agent-call-limits.ts";
import { AGENT_CALL_ERROR_CODES, AgentCallError, agentCallInvocationSchema, agentCallResultSchema, isTerminalCallState, type AgentCallErrorCode, type AgentCallOperation, type AgentCallResult, type DryRunBlockedWrite } from "./agent-call-protocol.ts";
import { checkTeam as checkTeamFacts, type TeamCheckResult } from "./team-check.ts";
import { resolveAdmissionTeam, type TeamAdmissionDeps } from "./team-admission.ts";
import { buildPersonalAgentRun, callLimitsInstruction, loadTenantAgentDefinition, renderTeamInstruction, modelTakesImages, resolveDispatchModel, type PersonalAgentLoader, type PersonalTeamContext, type ResultDeliveryHint } from "./agent-run.ts";
import { isAcpModelId, type HostAcpLookupOptions } from "../../personal/acp-models.ts";
import { PersonalControlError, PersonalControlStore, type PersonalRunScope } from "./control-store.ts";
import { catalogAction, fail, guarded, shareLevelOfAction } from "./control-validation.ts";
import { preparePersonalAction } from "./actions.ts";
import { DwsAccountLifecycle } from "./dws-auth.ts";
import { createDwsActionDriver } from "./dws-driver.ts";
import { DwsInflightRegistry } from "./dws-inflight.ts";
import { createDwsExportRunner, type DwsExportRunner } from "./dws-export.ts";
import { createNativeCliHost, type NativeCliOutcome } from "./native-cli-host.ts";
import { NATIVE_CLI_EXECUTOR_GUIDANCE } from "../../skills/default-provider-skills.ts";
import { applyLegacyWrapperPolicy } from "./actions.ts";
import type { PersonalActionId } from "./model.ts";
import { connectedAccountAwareness, connectedAccountContext } from "./account-awareness.ts";
import type { DwsProviderRuntime } from "./provider-runtime.ts";
import { personalToolsDeadline } from "../../runtime/run-deadline.ts";
import { createPersonalParentPort, parseRunUserEventsEnvelope, type PersonalRunRegistry, type PersonalWaiters } from "./parent-port.ts";
import { RunEventLog } from "./run-events/log-store.ts";
import { RUN_TRANSFER_LIMITS, renderTransferBriefing, transferableEvents, transferredConversationId, transferredRunId, type BriefingTurn, type TransferRun, type TransferRunFiles, type TransferRunPage } from "./run-transfer.ts";
import type { TransferredRun } from "./transfer-store.ts";
import { PARK_TTL_HOURS, PARK_TTL_MS, freezeContinuationInput, parkExpiry, thawContinuationInput, type ParkAuthority, type ParkRecord } from "./park-store.ts";
import { ParentEventSink } from "./run-events/parent-sink.ts";
import { RunEventProducer } from "./run-events/producer.ts";
import { RUN_EVENT_BODY_MAX_CHARS, RunEventBodyLimitError } from "../../admin/console/client/shared/run-event-body-bounds.ts";
import { formatPriorFailureContext, summarizeOversizedResult, type PriorFailedTurnItem } from "../../runtime/run-text-fallback.ts";
import { projectOutputEvent, projectRunEnvelope } from "./run-events/projection.ts";
import type { QuestionEventInteraction, UserRunEvent } from "./run-events/model.ts";
import { PRODUCTION_PERSONAL_ACTION_IDS, defaultPersonalTaskPolicy, generalPolicyInput, registerVoxPersonalInspection } from "./runtime-catalog.ts";
import { CHAT_ONLY_DISPATCH_KEYS, CHAT_ONLY_SELF_OPERATIONS, CHAT_ONLY_SENTENCE, CONSULT_POLICY, FULL_ACCESS_SENTENCE, LOOKUP_DISPATCH_KEYS, chatOnlySource, lookupSource, consultPolicyOf, outsideRunSentence } from "./run-restrictions.ts";
import { a2aToolCallGranted, a2aToolCallerOf, a2aToolCallerSchema, a2aToolGrantInputSchema, a2aToolServerFingerprint, createA2aToolLayer, type A2aGrantedServer, type A2aToolGrant, type A2aToolGrantView } from "./a2a-tool-grants.ts";
import { consultConversationId, NO_SHARE_CHOICES, parseConsultConversation, surfaceOfConversation, type DelegatedSurface, type ShareChoices } from "./delegated-surface.ts";
import {
  OPERATION_RESULT_MAX_BYTES, OPERATIONS_PER_TASK_MAX, personalTaskCreateSchema, RESULT_TEXT_MAX, SUMMARY_SCAN_LIMIT, taskAttention, taskMatchesFilter, taskTitle,
  type PersonalAuthSessionView, type PersonalHttpService, type PersonalOperationJson, type PersonalOperationView, type PersonalTaskCreateInput, type PersonalTaskFilter, type PersonalTaskSummary, type PersonalTaskView, type PersonalAgentGrants, type PersonalAgentView, type PersonalTeamLimits, type PersonalTeamPreview, PERSONAL_AGENT_GRANTS_MAX_REFS, TeamRevisionConflict,
  type PersonalPublishStateView, type PersonalTraceView, type PersonalCollaborationDetail, type PersonalArtifactDownload,
} from "./http-contract.ts";
import { isRehearsalSource, PERSONAL_ACTION_CATALOG_REVISION, REHEARSAL_SCOPE_PREFIX } from "./model.ts";
import type { PrivateModelRoute } from "../private-model-route.ts";
import type {
  PersonalAccountView, PersonalAdmittedRequest, PersonalProvider, PersonalRequestAgent, PersonalRequestSource, PersonalRuntimeClaim, PersonalTaskPolicy, PersonalTaskRequest,
} from "./model.ts";
import { createRehearsalActionDriver } from "./rehearsal-driver.ts";
import { boundTraceDetail, RunTraceProjector, traceFailure, type TraceLevel, type TraceMasks, type TraceStep, type TraceStepInput } from "../../trace/run-trace.ts";
import { PersonalTraceStore, type TracePage } from "../../trace/trace-store.ts";
import { MachineExecutionError, type MachineExecutionPort } from "../machine-protocol.ts";
import { chatOperationName, describeSelf, selfContextSection, selfOperationStatuses, type SelfContextInput } from "./self-context.ts";
import { adminRefusal, type AdminRefusal } from "./admin-protocol.ts";
import { createAdminPort, proposalOf, type AdminAppliedFacts } from "./admin-port.ts";
import { CHAT_UPDATE_AGENT_REFUSAL, CHAT_UPDATE_TO_AGENT_FIELD } from "./admin-protocol.ts";
import { chatControlTools, chatOperatorTools, invocableTools, McpToolError, parseAgentRef, type ControlPrincipal } from "../../control/catalog.ts";
import { agentConfiguration } from "../../control/agent-configuration.ts";
import { changeTool, CHANGE_UPDATE_AGENT_KEYS, dispatchChangeTool } from "../../control/change-tools.ts";
import { describeApplied, inverseCall } from "../../control/change-receipts.ts";
import { SecretCallRedactor } from "./secret-trace-redactor.ts";
import { PRIOR_STATE_TOOLS, PRIOR_UNREADABLE_MESSAGE, readPriorState, undoGuardHolds, type PriorState } from "../../control/prior-state.ts";
import { executeControlTool, type ControlContext } from "../../control/execute.ts";
import type { TenantToolClient } from "../../control/tenant-client.ts";
import { SelfExecutionError, type SelfExecutionPort, type SkillsExecutionPort } from "./self-protocol.ts";
import { classifiedItems, updateAgentConfig, type SelfRestoreAgent, type SelfUpdateAgent } from "./self-config.ts";
import { annotateMcpApprovalItems, runMcpOperation } from "./self-mcp.ts";
import { APP_CHANGE_REQUEST, isToolUndo, SelfApprovalError, type SelfApprovalErrorCode, SelfApprovals, type ChangeUndo, type ChangeView, type ToolUndo, type FrozenSelfChange, type SelfApprovalState, type SelfApprovalView } from "./self-approvals.ts";
import { StandingApprovals, standingAutoAppliable, standingConfigAutoAppliable, standingToolKey, canonicalStandingView, parseStandingSetArgs, STANDING_CONTROL_TOOLS, type StandingApprovalView } from "./standing-approvals.ts";
import { StandingStore } from "./standing-store.ts";
import { SHARED_INSTRUCTIONS_TOOLS } from "./shared-instructions.ts";
import { runScheduleOperation } from "./self-schedule.ts";
import { runWatchOperation } from "./self-watch.ts";
import type { PersonalScheduleStore } from "./schedule-store.ts";
import type { PersonalWatchStore } from "./watch-store.ts";
import type { WatchHostEvent, WatchWakeAdmission, WatchWakeEnqueue } from "./watch-host.ts";
import type { PersonalWakeStore, WakeOutcome, WakeRecord, WakeRunStartedEvent, WakeSourceKind } from "./wake-store.ts";
import { wakeNoticeText } from "./wake-notice.ts";
import { twinContextArgsSchema, memoryGetArgsSchema, memoryNoteArgsSchema, memorySearchArgsSchema, MEMORY_NOTE_REFUSED_PROVIDERS, MEMORY_OPERATIONS, type MemoryOperation } from "./self-protocol.ts";
import { MCP_OPERATIONS, SCHEDULE_OPERATIONS, WATCH_OPERATIONS, type McpOperation, type WatchOperation } from "./self-protocol.ts";
import { DINGTALK_MESSAGE_OPERATIONS, dingTalkMessageArgsSchema, dingTalkMessageStatusArgsSchema, type DingTalkMessageArgs, type DingTalkMessageResult } from './dingtalk-message-protocol.ts';
import { invokeAgentSkills, type InvokeAgentSkills } from "./self-skills.ts";
import { CHANGE_DECIDED_MESSAGES, SELF_CONFIG_KEYS, type ChangeDecidedStatus, type SelfUpdateConfigResult } from "./self-protocol.ts";
import { proposeCreateAgentArgsSchema, proposeDeleteAgentArgsSchema } from "./self-protocol.ts";
import { assertAgentWorkspacePathAllowed } from "../../workspaces/agent-workspaces.ts";
import { resolveShareSource } from "../../groups/share-path.ts";
import { GroupError } from "../../groups/model.ts";
import type { Attachment } from "../../groups/model.ts";
import type { GroupSharePort } from "../../groups/share-path.ts";
import { groupShareArgsSchema } from "./self-protocol.ts";
import { A2aCallAdapter, type A2aAttachment } from "./a2a-client.ts";
import { A2aDirectRunner, type A2aDirectTarget } from "./a2a-direct-runner.ts";
import { A2aDirectStore } from "./a2a-direct-store.ts";
import { MANAGED_CLOUD_LEASE_MS, MANAGED_CLOUD_SCOPE_PREFIX, ManagedCloudParentStore, managedCloudDigest,
  type ManagedCloudBinding, type ManagedCloudFinal, type ManagedCloudParent, type ManagedCloudParentInput, type ManagedCloudResultRef } from "./managed-cloud-parent.ts";
/** Overall bound of the startup reconciliation of remote calls. */
const RECONCILE_BOUND_MS = 30_000;
/**
 * A run admitted while the shared same-user (`local`) executor is not connected waits this long for it before it is refused as
 * `personal_executor_unavailable`. `voxloom up` replaces that child when the model configuration changes, and the first message after
 * "add a model" otherwise lands in the reconnect window. Overridable per service (`executorWaitMs`); 0 turns the wait off.
 */
export const LOCAL_EXECUTOR_WAIT_MS = 20_000;
const LOCAL_EXECUTOR_POLL_MS = 100;
/** How often a call parked on a Change looks at the record's own expiry. */
const CHANGE_HOLD_POLL_MS = 1_000;
/** The slow pass that admits pending wakes (a finished run and a new wake also trigger one at once). */
const WAKE_TICK_MS = 3_000;
/** What the owner's share lent to a delegated run besides plugins; empty when nothing was lent, so an old share reads exactly as before. */
/** The control error a refused self-approval decision becomes: not found, a conflict, values only the app can collect, or values that do not fit. */
function selfApprovalFailure(code: SelfApprovalErrorCode): "NOT_FOUND" | "CONFLICT" | "INVALID_INPUT" | "fields_required" | "placement_elsewhere" {
  return code === "placement_elsewhere" ? "placement_elsewhere" : code === "not_found" ? "NOT_FOUND" : code === "fields_required" ? "fields_required" : code === "invalid_fields" || code === "standing_not_eligible" ? "INVALID_INPUT" : "CONFLICT";
}
function lentSentence(lent: { knowledgeBases: number; mcpServers: readonly string[] }): string {
  return [
    lent.knowledgeBases > 0 ? `共享人开放了本 Agent 自己的 ${lent.knowledgeBases} 个知识库（只读），可检索并引用。` : "",
    lent.mcpServers.length > 0 ? `共享人开放了本 Agent 自己的 MCP 服务（${lent.mcpServers.join("、")}）中的只读工具，使用所有者的凭据；写入和高风险操作不可用，被拒绝时说明原因，不要换其他方式绕过。` : "",
  ].join("");
}
const CONSULT_LEAD_SENTENCE = "发起人另外同意你通过 agent_call 咨询 ta 自己的 Agent：它们是用户本人的 Agent，只读，只回答问题，不会修改任何东西。";
const CONSULT_SENTENCE = "你正在回答另一个账号的 Agent 在用户同意下转来的问题：用户允许它咨询你，只回答问题。本轮是只读的：只能检索知识库、使用只读工具；不能修改、写入、发送、定时、发布或调用其他 Agent。需要写入或执行的事，说明你没有做，并报告你能确认的部分。回答会交给那个 Agent，其所有者可在任务记录中看到。";
/** How a room Agent involves a peer: a mention is public turn-taking, agent_call is private work folded into the answer. */
const ROOM_MENTION_SENTENCE = "在回答里写 @名称 提到群里的某个 Agent，会让它在群里公开接话作答（所有人可见，用它自己的口吻）。只为致谢或确认而 @ 同伴会引发来回接话，不要这样做。";
const ROOM_CALL_SENTENCE = "需要同伴完成一块工作、再并入你自己的回答时，用 agent_call，不要用 @。";
import { renderOriginalRequest } from "./original-request.ts";
import { AgentCallCoordinator, followupOfMessageId, type AgentCallParentIdentity, type CallableAgent, type DetachedFollowup, type PeerReplySink } from "./agent-calls.ts";
import { narrowCallables } from "../agent-teams.ts";
import { peerCardOf, peerFactsOf } from "../agent-capability.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "./channel-ledger.ts";
import type { GrantResolver } from "../../grants/resolver.ts";
import { builtinSkillIndex } from "../../skills/host-skills.ts";
import { libraryEntriesAt, materializeExtraSkillScope, resolveRunSkillScope, type SkillOwner } from "../../skills/run-skill-scope.ts";
import { prepareAccountTenant } from "../tenant-layout.ts";
import { SkillLibrary } from "../../skills/skill-library.ts";
import { authorityDetail, authorityForAccount, describeAuthority, principalAccountId, requesterAccountId, requesterDetail, type RunAuthority, type RunRequester } from "../run-authority.ts";
import { memberOf, parseTeamContext, roleOf, serializeTeamContext, teamSummary, taskDelegationSchema, type TaskDelegation, type TeamContextEnvelope, type TeamRole, type TeamSnapshot } from "./team-snapshot.ts";
import { AgentArtifactService } from "./agent-artifacts.ts";
import { HostImagegenService } from "./imagegen-service.ts";
import { IMAGEGEN_INSTRUCTION } from "./imagegen-protocol.ts";
import { createImagegenCapabilityProvider, imagegenBindingForDispatch, type ImagegenCapabilityRun } from "../../executor/imagegen-capability.ts";
import {
  A2A_INBOX_BRIEF_MAX_ITEMS, A2A_INBOX_GUARD, A2A_INBOX_INITIAL_LOOKBACK_MS, A2A_INBOX_INSTRUCTION,
  A2aInboxToolError, decodeA2aInboxCursor, encodeA2aInboxCursor, extractA2aExchange, formatA2aInboxBriefing, toA2aInboxSummary,
  type A2aInboxExchange, type A2aInboxSummary, type A2aInboxToolPort,
} from "./a2a-inbox.ts";
import { a2aInboxBindingForDispatch, createA2aInboxCapabilityProvider, type A2aInboxCapabilityRun } from "../../executor/a2a-inbox-capability.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import { AgentArtifactError } from "./agent-artifact-protocol.ts";
import { AGENT_ARTIFACT_INSTRUCTION } from "./agent-artifact-protocol.ts";
import { agentArtifactBindingForDispatch, createAgentArtifactCapabilityProvider, type AgentArtifactCapabilityRun } from "../../executor/agent-artifacts-capability.ts";
import { AGENT_CALL_INSTRUCTION } from "./agent-call-protocol.ts";
import type { PeerReplyRecord } from "./collaboration-store.ts";
import { agentCallBindingForDispatch, createAgentCallCapabilityProvider, type AgentCallCapabilityRun } from "../../executor/agent-call-capability.ts";
import type { inProcess } from "@aerie/agent-core";
import type { PersonalKnowledgeLease, PersonalKnowledgeOptions } from "../../knowledge/personal-knowledge.ts";
import type { McpMountHost, McpMountLease } from "../../mcp/mount-host.ts";
import { createTwinSharedMcpLayer, type PersonalSharedMcpLayer, type PersonalSharedMcpPort } from "./shared-mcp-layer.ts";
import { createTwinSharedPluginLayer, type PersonalSharedPluginLayer, type PersonalSharedPluginPort } from "./shared-plugin-layer.ts";
import { DelegatedActionBroker, delegatedProof } from "./delegated-actions.ts";
import { toolRouteStep } from "../../mcp/mount-server.ts";
import type { McpConfirmationPort } from "../../mcp/mount-server.ts";
import { McpApprovalError, McpApprovals, type McpApprovalView } from "./mcp-approvals.ts";
import { conversationFollowupSchema, followupReceiptSchema, type ConversationFollowup, type FollowupReceipt, type FollowupRoute } from "../../runtime/conversation-followups.ts";

/** The slice of RuntimeHost the service needs; the real host is started lazily by the console. */
export interface PersonalRuntimePort {
  run(input: GenericRunInput, options?: RuntimeRunOptions): Promise<RuntimeRunResult>;
  runStatus(runtimeRunId: string): Promise<string>;
  cancelCodingTask(input: { runtimeRunId: string; operationId: string }): Promise<void>;
  steerRun?: RuntimeHost["steerRun"];
  steerDirect?: RuntimeHost["steerDirect"];
  recoverFollowup?: RuntimeHost["recoverFollowup"];
  classifyPausedFollowup?: RuntimeHost["classifyPausedFollowup"];
  classifyRetainedFollowup?: RuntimeHost["classifyRetainedFollowup"];
}
/** The parent end of the executor link, as far as the service needs it. */
export type PersonalExecutorLink = Pick<ExecutorLinkServer,
  "isLive" | "dispatchRun" | "resumeRun" | "runStatus" | "cancelRun" | "awaitRun" | "releaseRun"> & Partial<Pick<ExecutorLinkServer, "eventSupport" | "parkSupport" | "parkStableScopes" | "authoritySupport" | "releaseParkedRun" | "cancelParkedRun" | "classifyParkedFollowup" | "pluginSupport" | "probePluginSupport" | "seedWorkspace" | "steerRun" | "steerDirect" | "classifyFollowup" | "classifyRetainedFollowup" | "recoverFollowup">>;
/**
 * Every member of {@link PersonalExecutorLink}. `Record<keyof PersonalExecutorLink, true>` makes this list exhaustive at compile
 * time: adding a member to the type without listing it here is a type error, so an adapter built with
 * {@link forwardPersonalExecutorLink} can never silently drop one.
 */
const PERSONAL_EXECUTOR_LINK_MEMBERS: Record<keyof PersonalExecutorLink, true> = {
  isLive: true, dispatchRun: true, resumeRun: true, runStatus: true, cancelRun: true, awaitRun: true, releaseRun: true,
  eventSupport: true, parkSupport: true, parkStableScopes: true, authoritySupport: true, releaseParkedRun: true, cancelParkedRun: true,
  classifyParkedFollowup: true, pluginSupport: true, probePluginSupport: true, seedWorkspace: true, steerRun: true, steerDirect: true,
  classifyFollowup: true, classifyRetainedFollowup: true, recoverFollowup: true,
};
export const PERSONAL_EXECUTOR_LINK_KEYS = Object.keys(PERSONAL_EXECUTOR_LINK_MEMBERS) as readonly (keyof PersonalExecutorLink)[];
/**
 * Adapt an executor link (the real `ExecutorLinkServer` or any compatible object) into a {@link PersonalExecutorLink}: every
 * member the source provides is forwarded (bound to the source); a member the source lacks stays absent, not a throwing stub.
 * `overrides` replace forwarded members (e.g. dispatch-time wire stamping).
 */
export function forwardPersonalExecutorLink(link: Partial<Record<keyof PersonalExecutorLink, unknown>>, overrides: Partial<PersonalExecutorLink> = {}): PersonalExecutorLink {
  const out: Record<string, unknown> = {};
  for (const key of PERSONAL_EXECUTOR_LINK_KEYS) {
    const member = link[key];
    if (typeof member === "function") out[key] = (...args: unknown[]) => (member as (...a: unknown[]) => unknown).apply(link, args);
  }
  return { ...out, ...overrides } as PersonalExecutorLink;
}
/**
 * E6 seam. Resolves true only when the stored boundary verification report for THIS installation passed.
 * The default is false: until E6 supplies a verifier no installation is reported ready.
 */
export type PersonalBoundaryVerifier = () => boolean | Promise<boolean>;
export const boundaryNotVerified: PersonalBoundaryVerifier = () => false;
/** Fixed account-capability reasons while the executor gate is closed. */
export const PERSONAL_EXECUTOR_UNAVAILABLE = "personal_executor_unavailable";
export const PERSONAL_BOUNDARY_UNVERIFIED = "personal_boundary_unverified";
/** Multi-user mode: the user has no dedicated executor and the shared one must not be used. */
export const PERSONAL_DEDICATED_EXECUTOR_REQUIRED = "personal_dedicated_executor_required";

export interface PersonalExecutionWiring {
  paths: VoxLoomPaths;
  /** Parent-owned KB authorization. Only its revocable run grant crosses the executor link. */
  knowledge?: (input: {
    userId: string; agent: PersonalRequestAgent; source: PersonalRequestSource; requestedKbIds: readonly string[];
    isLive: () => boolean; beforeAccess: PersonalKnowledgeOptions["beforeAccess"];
    /** C1e-2: the task-derived Runtime server id of a task that may park (see knowledge/stable-scope-names.ts). */
    serverId?: string;
  }) => Promise<PersonalKnowledgeLease>;
  /**
   * Parent-owned MCP mounting: the Agent's `mcpServers` become one loopback proxy grant per run. Only that revocable grant
   * crosses the executor link, never an upstream credential. Without it an Agent that lists MCP servers fails closed.
   */
  mcp?: McpMountHost;
  /**
   * Production execution: the Agent runs in the executor process behind the link. The link may be absent or not live
   * (not configured, not connected, session lost): tasks are then admitted but never started and report `unavailable`.
   * Never falls back to in-process execution.
   */
  executor?: {
    /** Explicit single-user trust. This is not an OS isolation proof. */
    mode?: "local" | "isolated";
    link: () => PersonalExecutorLink | null;
    /**
     * In isolated mode, personal tasks require a live session AND this report resolves true; it gates the account
     * readiness flag. Default (until E6 supplies the stored-report verifier): never verified. Tests inject `() => true`.
     */
    boundaryVerified?: PersonalBoundaryVerifier;
    /**
     * A dedicated executor for one user (own OS account, link and boundary report), or null when that user has none.
     * Chosen once when a task starts; a configured dedicated executor never falls back to the shared one.
     */
    dedicated?: (userId: string) => { link: () => PersonalExecutorLink | null; boundaryVerified: PersonalBoundaryVerifier } | null;
    /** True: the shared executor must not be used at all (multi-user mode). */
    requireDedicated?: () => boolean;
    /**
     * `voxloom up`: whether the shared executor has read the model configuration that is current now. A run is held at admission (within the
     * executor wait) until it has, because the executor refuses a model it did not read at its start.
     */
    models?: ExecutorModelGate;
  };
  /**
   * TEST ONLY. Runs the Agent in an in-process RuntimeHost the test started (see {@link PersonalToolsService.hostOptions}).
   * No production code path may pass this; console-server never does.
   */
  inProcessForTests?: { runtime: () => Promise<PersonalRuntimePort> };
  /** Production default: safe `personal_provider_unavailable` failure. */
  driver?: PersonalActionDriver;
  /** Test seam for the owner's Agent definition source. */
  loadAgent?: PersonalAgentLoader;
}
/** What console-server hands to `startExecutorLinkServer` so the link calls back into the service. */
export interface PersonalExecutorCallbacks {
  parentPort: PersonalExecutionPort;
  endRun: (admissionRef: string) => void;
  readiness: (trustedRun: { runRef: string }, actionId: string) => Promise<{ state: string; capabilityReady: boolean; reason: string | null }>;
  onRunDropped: (runRef: string) => void;
  /**
   * Parent-owned native CLI execution for an already-bound personal run. Business outcomes
   * (missing account, forbidden argv, non-zero exit) are in the wire result; throws only for
   * transport-level failure (the link maps it to `personal_native_cli_failed`).
   */
  nativeCli?: (
    trustedRun: { runRef: string }, cli: "dws" | "a1" | "gh", argv: string[],
    ctx: { signal: AbortSignal; stdinBase64?: string },
  ) => Promise<NativeCliOutcome>;
  /** Parent-owned physical DWS gate for personal `--host-env` runs. */
  dwsGate?: (
    trustedRun: { runRef: string }, argv: string[],
    ctx: { signal: AbortSignal; stdinBase64?: string },
  ) => Promise<NativeCliOutcome>;
}
/** Host-only options for the lazily started RuntimeHost. */
export interface PersonalHostOptions {
  personalExecution: PersonalExecutionPort;
  generalPersonalTools: (run: GeneralPersonalToolsRunRef, signal: AbortSignal) => Promise<GeneralPersonalToolsRequest | null>;
  /** Present when agent_call is wired: the host capability providers the in-process RuntimeHost must expose. */
  hostCapabilities?: inProcess.HostCapabilityProvider[];
}
type Final = "completed" | "failed" | "cancelled";
/** What a call that proposed a Change gets once the Change has ended (the owner's decision, expiry or cancellation). */
interface ChangeSettled {
  /** A standing approval applied it directly: nothing was asked and nothing waited. */
  standingApplied: boolean;
  status: ChangeDecidedStatus;
  /** The Agent revision the applied write produced, when it produced one. */
  revision?: number;
  /** The refusing tool's own code when the confirmed call failed. */
  failureCode?: string;
  /** What came of a confirmed control call, in the tool's own words. */
  report?: string;
  /** The confirm-tier fields the owner was asked about. */
  fields: string[];
}
// Runtime-authored guard reasons only: a failed task may carry bounded evidence,
// while ordinary failures and completion-gate rejections never publish a body.
const TIMEOUT_PARTIAL_REASONS = new Set([
  "provider_timeout",
  "provider_transport_error",
  "provider_stream_failed",
]);
const PARTIAL_FINAL_REASONS = new Set([
  "no_effective_progress",
  "run_work_budget_exhausted",
  "forced_final_synthesis_missing_evidence",
  "termination_goal_unconfirmed",
  "completion_repair_budget_exhausted",
  "repeated_completion_rejection",
  ...TIMEOUT_PARTIAL_REASONS,
  // A local ACP CLI that stopped before its work was complete.
  "runtime_partial",
]);
/**
 * Task-contract files a creating conversation may have produced. Creating a schedule copies whichever exist into the
 * schedule's own workspace, so a scheduled run reads the same spec instead of falling back to "spec missing".
 */
const SCHEDULE_WORKSPACE_SPEC_FILES = ["sail_sync/SPEC.md", "SPEC.md"] as const;
type AuthorityInstruction = NonNullable<NonNullable<Parameters<ExecutorLinkServer["dispatchRun"]>[0]["continuation"]>["personalAuthority"]>;
/** One finished-or-parked Runtime execution, whichever path ran it. */
interface ExecutionOutcome {
  /** Set with `waitingStatus: "waiting_personal_authority"`. */
  personalAuthority?: { callId: string; revision: number; waitRef: string; reason: "approval" | "account"; denied?: string | undefined };
  runtimeRunId: string; status: string; resultText: string;
  /** Non-null when the execution is parked on a Runtime wait (the wait kind). */
  waitingStatus: string | null;
  questionInteraction?: RuntimeRunResult["questionInteraction"];
  /** The Run row's status projection, consulted when the execution is not parked. */
  projectedStatus: () => Promise<string>;
}
const SESSION_KEY = /^[a-f0-9]{32,64}$/;
const CORRELATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const newCorrelationId = (): string => randomUUID().replaceAll("-", "");
/** The two budgets are independent; clipping is byte-based and explicit in the quoted provenance. */
function twinExcerpt(value: string, maxBytes: number): string {
  const clean = value.toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, " ");
  const bytes = Buffer.from(clean, "utf8");
  return bytes.length <= maxBytes ? clean : `${bytes.subarray(0, maxBytes).toString("utf8")}…[已截断]`;
}
/** Where a host trace step is keyed: explicit ids, or a tracked run (keyed by its principal). */
type TraceIds = { userId: string; requestId: string } | Tracked;
const approvalClassOf = (actionId: string): { approval_class?: string } => { try { return { approval_class: catalogAction(actionId).approvalClass }; } catch { return {}; } };
const traceUserId = (ids: TraceIds): string => "authority" in ids ? principalAccountId(ids.authority) : ids.userId;
/** The `agent_calls` parent of a group chat turn for a QCA Agent: host-written, never a request id (those are uuids). */
export const GROUP_TURN_PARENT_PREFIX = "group-turn:";
/** The group installation a DingTalk task came from, as admission recorded it in `source_json` (R6-3); null for any other task. */
function isGroupSourced(source: PersonalRequestSource, installation: { conversationKind?: string } | null | undefined): boolean {
  if (source.provider === "digital_twin") return true;
  // A turn the Agent API group chat granted (source.groupChat, written only by createTask below): other members' text, a shared answer.
  if (source.provider === "mcp" && source.groupChat !== undefined) return true;
  if (source.provider !== "dingtalk" && !(source.provider === "routine" && source.schedule)) return false;
  const kind = installation?.conversationKind ?? source.installation?.conversationKind;
  // Fail closed: a channel task with an installation but no recorded kind (written before the kind was stored) counts as group.
  return kind === "group" || (kind === undefined && (installation != null || source.installation !== undefined));
}
function installationOfSource(source: PersonalRequestSource): { installationId: string; hostAccountId: string; conversationKind?: "direct" | "group" } | null {
  const ref = source.installation;
  return (source.provider === "dingtalk" || source.provider === "routine" && source.schedule !== undefined) && ref !== undefined && typeof ref.installationId === "string" && typeof ref.hostAccountId === "string" && ref.installationId !== "" && ref.hostAccountId !== ""
    ? { installationId: ref.installationId, hostAccountId: ref.hostAccountId, ...(ref.conversationKind === undefined ? {} : { conversationKind: ref.conversationKind }) } : null;
}
/** The requester recorded at admission, for a run that is (re)started without the coordinator's options; undefined means the account itself. */
function requesterFromStored(store: PersonalControlStore, userId: string, requestId: string): RunRequester | undefined {
  let detail: Record<string, unknown> | null = null;
  try { detail = store.readRequester(userId, requestId); } catch { return undefined; }
  if (detail === null) return undefined;
  const text = (key: string): string => typeof detail![key] === "string" ? detail![key] as string : "";
  switch (detail.kind) {
    case "twin_member": return text("subject_id") === "" || text("organization_id") === "" ? undefined : { kind: "twin_member", organizationId: text("organization_id"), openDingTalkId: text("subject_id"), accountId: text("account_id") || null, ...(text("display_name") === "" ? {} : { displayName: text("display_name") }) };
    case "channel_member": {
      const kind = text("subject_kind");
      if ((kind !== "staff" && kind !== "open" && kind !== "account") || text("subject_id") === "") return undefined;
      return { kind: "channel_member", sender: { clientId: "", corpId: "", subjectKind: kind, subjectId: text("subject_id"), displayName: "" }, accountId: text("account_id") === "" ? null : text("account_id") };
    }
    case "a2a_key": return text("subject_id") === "" ? undefined : { kind: "a2a_key", tokenId: text("subject_id") };
    case "schedule": return text("subject_id") === "" ? undefined : { kind: "schedule", scheduleId: text("subject_id") };
    case "parent_task": return text("subject_id") === "" ? undefined : { kind: "parent_task", requestId: text("subject_id") };
    default: return undefined;
  }
}
/** The principal account of a tracked run; undefined for an unknown task. */
const principalOf = (tracked: Tracked | undefined): string | undefined => tracked === undefined ? undefined : principalAccountId(tracked.authority);
/**
 * The requester of an A2A task: the key's tokenId from the source's `a2a:<tokenId>` connection scope. A scope that does not parse
 * keeps the raw string as the id (addressing only; the principal is unaffected).
 */
const a2aTokenId = (connectionScope: string): string => connectionScope.startsWith("a2a:") && connectionScope.length > 4 ? connectionScope.slice(4) : connectionScope;
/** The executor a task runs in, fixed when it starts. */
interface ExecTarget { link: () => PersonalExecutorLink | null; boundaryVerified: PersonalBoundaryVerifier; dedicated: boolean }
/** The identity a plugin action call of a group member's run was routed to. */
type ActionRoute = { route: "shared"; actionDigest: string; provider: string; level: "read" | "write" | "high"; confirmed: boolean; executed: boolean } | { route: "refused"; deny: string | null };
/** Caps of delegated plugin calls per run, the same shape as the shared MCP layer (calls / writes / high). */
const DELEGATED_CALL_LIMIT = 16;
const DELEGATED_WRITE_LIMIT = 4;
const DELEGATED_HIGH_LIMIT = 2;
/** The conversation side of detached dispatch, as the service needs it. */
export interface DetachedChannel {
  /** Identity of the conversation a later turn of the same Agent can be started in; null for a request that has none. */
  conversationOf(requestId: string): string | null;
  /** A detached call settled (or needs its lead); deliver the follow-up when the conversation can take it. */
  notify(callId: string): void;
}
/** How long after its last change a settled detached call may still be offered for a follow-up (restart scan). */
export const DETACHED_FOLLOWUP_WINDOW_MS = 24 * 3_600_000;
type DirectInputStatus = "accepted" | "deferred" | "unsupported";
type DirectInputReceipt = DirectInputStatus | { previous: PersonalTaskView; run: PersonalTaskView };
const deliveryContinuationKey = (taskId: string, inputId: string): string =>
  `interrupt:${createHash("sha256").update(JSON.stringify([taskId, inputId])).digest("hex")}`;

const DRY_RUN_SECRET_KEY_RE = /(token|secret|password|passwd|api[-_]?key|auth|cookie|credential|pat)/iu;
function summarizeDryRunArgs(args: unknown): string {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return String(args ?? "").slice(0, 200);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>).slice(0, 12)) {
    if (DRY_RUN_SECRET_KEY_RE.test(k)) parts.push(`${k}=[redacted]`);
    else if (typeof v === "string") parts.push(`${k}=${v.slice(0, 48)}`);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) parts.push(`${k}=${String(v)}`);
    else if (Array.isArray(v)) parts.push(`${k}=[array(${v.length})]`);
    else parts.push(`${k}=[object]`);
  }
  return parts.join(", ").slice(0, 280);
}

interface Tracked {
  dryRun?: boolean;
  isAcp?: boolean;
  managedCloudChild?: boolean;
  executionWork?: Promise<void>;
  runtimeReady?: PromiseWithResolvers<void>;
  deliveryOutput?: string;
  deliveryInterrupt?: string;
  ingressContext: InstallationRunContext | null;
  /** Host-observed tool/resource outcomes of this run (outcome memory). */
  outcomes: RunOutcomeCollector;
  /** Personal memory of this private task (owner x agent store), when the feature is on and the store opened. */
  personal?: { store: WorkspaceStore; accountId: string; agentOwnerId: string; agentId: string; question: string; seq: number; candidateIds: string[]; learned: boolean; automated?: boolean; recordedOutcomes?: boolean; sourceForgetEpoch: number;
    /** C1: skill drafts listed in this run's offer block; marked offered when the run is bound. */
    offeredDrafts?: string[];
    /** Deferred off-main-thread retrieval + injection run once right before round-1 dispatch. */
    pendingInjection?: { userId: string; request: PersonalAdmittedRequest; ids: TraceIds; now: number } };
  /**
   * Group chat G3: a group run (`source.groupChat`) holds the L1 notebook of (this Agent, this group) instead of the Agent's personal
   * memory. It is the only memory store such a run writes; `personal` stays unset, so nothing is injected from or learned into L2/L3.
   */
  groupMemory?: GroupRunMemory;
  /**
   * Layered A2A L1: an inbound A2A run (`source.provider === "a2a"`) holds the continuous growing L1 memory store of
   * `(ownerAccountId, agentId, callerScope)` instead of the owner's L2/L3. General knowledge flows up to L2 only through Dream.
   */
  a2aMemory?: A2aRunMemory;
  /** Agent-called memory operations of this run: per-run call counts, receipts by idempotency key, and noted statements for extractor dedup. */
  agentMemory?: { search: number; get: number; note: number; notes: Map<string, AgentMemoryNoteResult>; notedTexts: string[] };
  /** Executor mode: the executor chosen at start (dispatch, resume, status, cancel, await, release all use it). Null in-process. */
  target: ExecTarget | null;
  knowledge?: PersonalKnowledgeLease;
  knowledgeClosing?: Promise<void>;
  mcp?: McpMountLease;
  mcpClosing?: Promise<void>;
  /** The group installation a DingTalk task came from (trusted coordinator); the shared MCP layer of a self run is read from it. */
  installationRef: { installationId: string; hostAccountId: string; conversationKind?: "direct" | "group" } | null;
  /** Who the run acts as (principal) and who asked for it (requester); fixed at admission. */
  authority: RunAuthority;
  /** R6-3: the group's shared plugins as captured when the run was prepared; null when the group shares none (or the run is not a group member's). */
  sharedPlugins: PersonalSharedPluginLayer | null;
  /** R6-3: how each plugin action call of the run was routed, by call id (decided at its `pre` authorization). */
  routes: Map<string, ActionRoute>;
  /** R6-3: delegated calls admitted so far (caps per run: 16 / 4 write / 2 high). */
  delegatedCalls: { total: number; write: number; high: number };
  requestId: string; clientRequestId: string;
  /** The one id joining intake, task, trace, outbox and telemetry; also the base of `clientRequestId`. */
  correlationId: string;
  claim: PersonalRuntimeClaim; connection: object; maxWallSeconds: number | null;
  runtimeRunId: string | null; ref: string | null; hook: GeneralPersonalToolsRequest | null;
  /** Executor mode: the link's opaque run handle (the executor never sees the admissionRef). */
  runRef: string | null;
  /** Executor mode: settles when the first dispatch call has returned or failed. */
  dispatching: Promise<void> | null;
  /** `#bind` ran (it runs at most once per task). */
  bound: boolean;
  pluginPreparation?: PluginPreparationFact;
  hostEnvPlugins?: RunPluginEntry[];
  runtimeClosureProven?: boolean;
  executionAttempted?: boolean;
  /**
   * Executor mode, fixed at the task's first dispatch from the link's `parkSupport()` so one task never mixes paths.
   * "close": a park closes the execution round (the executor releases its run record, the slot is closed) and a reply starts a new
   * round that continues the same Runtime run. "legacy": the slot stays bound while parked and a reply resumes through `run.resume`.
   * Null until the first dispatch (and always null in-process, which stays legacy).
   */
  parkMode: "close" | "legacy" | null;
  /** "close" mode: the task is parked on a question and its execution round is closed (no run record, no admission, slot closed). */
  roundClosed: boolean;
  /** "close" mode: the run reference of the round that parked; a continuation dispatch asks for exactly this reference. */
  parkRunRef: string | null;
  /**
   * "close" mode: the round's execution settled parked and the executor confirmed the release. This is the quiescence proof of one
   * round only and is what allows the slot to close; it says nothing about the Runtime run ending (that stays `runtimeClosureProven`).
   */
  roundQuiescent?: boolean;
  /**
   * Rebuilt from a park record in a process that did not create the park: the slot is already closed and this process holds no owner
   * handle for it, so `claim` is a placeholder and fencing/closing the slot is skipped until a reply reserves a real next generation.
   */
  detachedClaim?: boolean;
  /** A continuation dispatch failed: the task ends `park_continuation_lost`, never as a new run. */
  continuationLost?: boolean;
  /**
   * Step 3, fixed at the task's first dispatch (never mixed): "wait" = `pre` answers wait for an approval / account, the run parks and a
   * later decision resumes the same call; "hold" = today's in-memory hold. "wait" needs park mode "close" and an executor whose Runtime
   * advertises `personal_authority_resume`.
   */
  authorityMode?: "wait" | "hold";
  /** Step 3: the task is parked on this approval / account wait with its round closed (the park record says the same). */
  authorityPark?: ParkAuthority;
  /** Step 3: the settle instruction the next continuation dispatch carries (resume / deny the call / cancel). */
  authorityNext?: AuthorityInstruction;
  /** Step 3: the call whose open approval must survive the next generation's bind (it is the parked call). */
  authorityKeepCall?: string;
  /**
   * C1e-2: the continuation could not re-establish the scopes the run froze (a knowledge base unshared, an MCP server removed, a share
   * withdrawn): the task ends `park_scope_revoked`. Set by the parent's own re-preparation or by the executor's refusal over the link.
   */
  scopeRevoked?: boolean;
  /** The continuation's run was admitted before run-scoped MCP pins were relaxed (see `park_scope_pinned_before_upgrade`). */
  scopePinnedBeforeUpgrade?: boolean;
  /** C1e-2: rebuilt from a park record whose run held scopes this process no longer has; the continuation re-prepares them under the frozen names. */
  reprepareScopes?: { knowledge: boolean; mcp: boolean };
  /** Model-output ids already shown in this round / in earlier rounds. The Runtime replays earlier turns when a parked run resumes. */
  outputsThisRound?: Set<string>;
  outputsEarlier?: Set<string>;
  /** Original owner only; retained after business retirement until positive closure and reference release. */
  ownerLink?: PersonalExecutorLink;
  /** The legacy-park fallback was already traced for this task. */
  parkLegacyNoted?: boolean;
  /** Test-only in-process owner and exact execution settlement, never a newly resolved host. */
  ownerRuntime?: PersonalRuntimePort;
  inProcessExecution?: { settledParked: boolean };
  cleanupObservation?: Promise<void>;
  /** `#finish` ran: slot, approvals and maps are released. */
  retired: boolean;
  final: Final | null;
  /** The first run input; a reply re-submits it with the answer as the message. */
  input: GenericRunInput | null;
  /** Deadline served to the hook for the current execution; refreshed from the reply time on every resume. */
  deadlineAt: number | null;
  /** The Runtime run is parked on a question (`waiting_user`) and awaits the owner's reply. Nothing is retired. */
  waitingForInput: boolean;
  /** The Runtime's suspension text while parked; cleared on reply and finish. */
  question: string | null;
  questionInteraction: QuestionEventInteraction | null;
  /** Final text of the run that completed, set just before `#finish`; moves to `#finals` when the task retires. */
  result: PersonalTaskView["result"];
  finalBody: string | null;
  diagnosticReason: string | null;
  /** Failed model attempts since the model last worked, for the failure card. */
  modelFailures: ModelFailureTracker;
  streamLost: boolean;
  finishing: Promise<void> | null;
  replies: number;
  /** The team-context envelope of the admitted request; null for a pre-v17 row (or before `#start` read it). */
  teamEnvelope: TeamContextEnvelope | null;
  /** Rehearsal only: the dispatch asked for write capability, which is only valid while the boundary stays verified. */
  rehearsalWrite: boolean;
  /** Executor mode, channel tasks: the opaque private-session key sent with the first dispatch only. Never traced. */
  sessionKey: string | null;
  privateRoute: PrivateModelRoute | null;
  backupPrivateRoute: PrivateModelRoute | null;
  /** Inputs of the injected self-context; ownership and source are re-derived from the live request on every describe. */
  self: SelfContextInput | null;
  /** Newest Agent revision this run wrote through update_config; the run itself stays on the pinned revision. */
  latestRevision: number | null;
  groupSkillInstall: GroupSkillInstallScope | null;
  /** In-process (test) path only: projects the Runtime stream this process follows itself. The executor projects its own. */
  projector: RunTraceProjector;
  /** Drops the argument values of a call the control plane refused with `secret_detected` from every trace step (see secret-trace-redactor.ts). */
  secretCalls: SecretCallRedactor;
  /** Child of an agent_call: the chain's absolute deadline; no resume may extend the run past it. */
  deadlineCapAt: number | null;
  /** Execution round counter: every dispatch and every reply resume increments it; the event source identity carries it. */
  runRound: number;
  /** Producer of the current round; null before the first execution opens a round. */
  producer: RunEventProducer | null;
  /** Parent sink of the current round: persists the producer's batches into the run-event log. */
  sink: ParentEventSink | null;
}

/** Parent-owned channel ports. Console publication and the separately gated robot-message tool share the durable outbox. */
export interface ChannelPublisherPort {
  sendDingTalkMessage?(userId: string, requestId: string, input: DingTalkMessageArgs): DingTalkMessageResult;
  dingTalkMessageStatus?(userId: string, requestId: string, deliveryId: string): DingTalkMessageResult;
  /** Persist visibility restrictions before protected content can enter the model context. */
  /** `groupAuthorized`: the access is only to knowledge bases the group's installation binds; the publisher honors it for group conversations only. */
  protectKnowledge?(userId: string, requestId: string, scope?: { groupAuthorized: true }): void;
  /** Settles once the channel intake of a task that is being admitted names that task, which is what {@link protectKnowledge} looks the fence up by. */
  whenLinked?(requestId: string): Promise<void>;
  publishState(userId: string, requestId: string): { conversationKind: "direct" | "group"; tainted: boolean; targets: PersonalPublishStateView["targets"] } | null;
  publish(userId: string, requestId: string, input: { target: "conversation" | "robot"; text: string }): unknown;
}

/** The control plane as seen from a chat: built by the console after this service exists (see {@link PersonalToolsService.setAdmin}). */
/** The outcome of an app-origin Change call. `refused` carries the tool's own code and message. */
/** A control tool's outcome as the Console route reports it: the tool's own code mapped onto the stable control errors. */
function attentionResult(isError: boolean, payload: unknown): Record<string, unknown> {
  if (!isError) return typeof payload === "object" && payload !== null ? payload as Record<string, unknown> : fail("UNAVAILABLE");
  const code = typeof payload === "object" && payload !== null ? (payload as { code?: unknown }).code : undefined;
  return code === "not_found" ? fail("NOT_FOUND") : code === "revision_conflict" ? fail("CONFLICT") : code === "invalid_arguments" ? fail("INVALID_INPUT") : fail("UNAVAILABLE");
}

export type ChangeSubmitResult =
  | { kind: "applied"; result: Record<string, unknown>; change: ChangeView }
  | { kind: "pending"; change: ChangeView }
  | { kind: "refused"; code: string; message: string };

export interface AdminWiring {
  context: (principal: ControlPrincipal) => ControlContext | null;
  tenant: TenantToolClient | null;
  /** Whether the account is listed in the platform `operatorAccounts` setting; read fresh at every use, never cached. */
  isOperator?: (userId: string) => boolean;
}

export interface PersonalToolsServiceOptions {
  /** voxloom_admin wiring; usually supplied late through {@link PersonalToolsService.setAdmin}. */
  admin?: AdminWiring;
  /** R7: the operator isolation mode and where the user's task permission came from; recorded on `task.admitted`. Default shared_host / default. */
  admissionFacts?: (userId: string) => { isolationMode: "shared_host" | "dedicated_executors"; taskPermission: "row" | "default" };
  /** Confirmation window of a held write-tier MCP call; default {@link MCP_CONFIRMATION_TTL_MS}. Tests shorten it. */
  mcpConfirmationTtlMs?: number;
  platformRoot: string;
  /** Optional here because the coordinator needs this service first; {@link PersonalToolsService.setChannelPublisher} wires it later. */
  channelPublisher?: ChannelPublisherPort;
  isUserEnabled: (userId: string) => boolean;
  /** Host-authorized history owners linked to this account. Read access only; never used for execution or approvals. */
  linkedHistoryOwners?: (userId: string) => string[];
  /** Root-host live consent check for Workbench Group sharing; checked before executor tools and continuation. */
  isWorkbenchShareLive?: (request: PersonalAdmittedRequest, delegation: TaskDelegation) => boolean;
  /**
   * What the owner's share lets travel with a delegated run (the Agent's own knowledge, the read tools of its own MCP servers).
   * Answers only for the revision the task was admitted with; absent, or any failure, means neither.
   */
  workbenchShareChoices?: (request: PersonalAdmittedRequest, delegation: TaskDelegation) => ShareChoices;
  /**
   * The requester's consent for a shared Agent to consult one of the requester's own Agents: the revision of the share it stands on
   * while the consent holds right now, otherwise null. Absent: no consulted run can start or continue.
   */
  workbenchConsult?: {
    revision(requesterId: string, lead: { ownerAccountId: string; agentId: string }, ownAgentId: string): number | null;
    /** How many of the requester's own Agents the lead may consult now. */
    count(requesterId: string, lead: { ownerAccountId: string; agentId: string }): number;
  };
  resolveAgent: (userId: string, agent: PersonalRequestAgent) => PersonalTaskPolicy | null;
  /** Run-event logs of these tasks are exempt from pruning (see {@link PersonalToolsService.setRunEventRetain} for late binding). */
  retainRunEvents?: (taskId: string) => boolean;
  /** Host-only resolver for the caller's saved machines; shared Agents never lend their owner's credentials. */
  machines?: (userId: string) => MachineExecutionPort;
  /** Personal mode: the owner's own computers, reachable from a private conversation that names its current one. Null: no such computers for this caller. */
  computers?: (userId: string) => { port(conversation: string, saved: MachineExecutionPort): MachineExecutionPort; instruction(conversation: string): string | null } | null;
  /** Host-only display name of a shared Agent's owner, shown in the Agent's self-context. */
  ownerDisplayName?: (ownerAccountId: string) => string | null;
  /** Host-only write of one Agent in its owner's account worker (agent_self.update_config). Absent: the operation is unavailable. */
  updateAgent?: SelfUpdateAgent;
  /** Host-only restore of an old Agent revision in its owner's account worker (undo of an applied Change). Absent: undo is unavailable. */
  restoreAgent?: SelfRestoreAgent;
  /** Host-only forward of the Runtime's host_skills.* tools to the Agent owner's account worker. Absent: unavailable. */
  invokeAgentSkills?: InvokeAgentSkills;
  /**
   * Account-library and group-shared skills for runs. The owner's library is always visible; `grants` (the Console process reads the
   * same SQLite file the grant API writes) apply only to a task from a platform group installation, whose current binding epoch
   * `bindingEpoch` reads. Absent: runs get no extra skills.
   */
  /**
   * R6-2: the group's shared MCP servers for a member's own run in that group (read by the share's confirmed level; writes ask the member
   * privately). Absent: a self run mounts only the member's own servers.
   */
  sharedMcp?: PersonalSharedMcpPort;
  /**
   * R6-3: the group's shared plugins for a member's own run in that group. A plugin action the member has no connection for runs under the
   * share source's connection when the share's confirmed level allows it (writes ask the member privately first). Absent: only the member's
   * own connections.
   */
  sharedPlugins?: PersonalSharedPluginPort;
  /** Host-only persistence for a published entry's delegated plugin calls; absent: no durable audit row. */
  mcpEntryAudit?: ((row: import("../../storage/registry.ts").PluginAuditInput) => void) | undefined;
  /**
   * Trusted, host-only: the originating group installation's text-wording guard config (null = none/unknown).
   * Called with the installation recorded at admission; never derived from model input or message text.
   */
  installationTextGuards?: (installationId: string, hostAccountId: string) => InstallationTextGuards | null;
  /** K2: `s:<shareId>/<kbId>` refs the source account lent to a platform group installation (trusted record); read/search only. */
  installationKnowledgeRefs?: (installationId: string, hostAccountId: string) => readonly string[];
  /** Personal memory (feature "personal-memory"): opens the owner x agent store. Absent: private tasks neither learn nor inject. */
  personalMemory?: MemoryStores;
  /** Off-main-thread personal memory retrieval client (tests); defaults to a lazy bounded worker pool. */
  memoryRetrievalWorker?: MemoryRetrievalClient;
  /** Hard wall-clock timeout (ms) for off-main-thread personal memory retrieval before graceful skip. */
  memoryRetrievalTimeoutMs?: number;
  /** B4: starts a manual Dream of one personal store; only a host that can run model calls provides it (the Console host). */
  memoryDream?: PersonalMemoryServiceOptions["dream"];
  /** P1-1: cheap-model completion used to extract atomic facts after a completed personal run. Absent = episode fallback only. */
  factExtractor?: FactExtractorPort;
  /** The Agent's memory model (`memoryModelId ?? modelId`, resolved), or null for the platform default. */
  memoryModelFor?: (ownerAccountId: string, agentId: string) => string | null;
  skillSharing?: { grants: Pick<GrantResolver, "forRun"> | null; bindingEpoch: (installationId: string) => number | null;
    /** Host-only ledger + live installation validation. Never derived from model input. */
    groupInstallation?: (request: PersonalTaskRequest) => GroupSkillInstallContext | null;
  };
  /** Absent: tasks are admitted only and report `unavailable`. */
  execution?: PersonalExecutionWiring;
  /**
   * Resolves the team of a NEW request at admission (design 2026-10-10 §4.1), synchronously and from a fresh read: the explicit
   * `team` reference, or (omitted) the initiator's lone enabled team coordinated by `agent`, or null for an ordinary task.
   * Throws PersonalControlError `team_selection_required` / `team_unavailable`; never returns null for an explicit reference.
   * Absent: every task is ordinary and an explicit team is refused as unavailable.
   */
  resolveTeam?: (userId: string, agent: PersonalRequestAgent, team: { teamId: string; revision: number } | undefined) => TeamSnapshot | null;
  /**
   * Fresh reads behind the team check and preview routes (root only): the same admission deps `resolveTeam` is built from, so the
   * preview equals the run, plus the grant facts of the Console's /agent-grants. Absent: both routes are unavailable.
   */
  teamTools?: { admission: TeamAdmissionDeps; grantsFor: (userId: string, refs: Array<{ ownerAccountId: string; agentId: string }>) => PersonalAgentGrants };
  /** Link to a task's collaboration page for the host-generated team instructions; absent or null: no link line. */
  collaborationLink?: (requestId: string) => string | null;
  /** The administrator's global agent_call limits, read per use; absent: {@link DEFAULT_AGENT_CALL_LIMITS}. */
  callLimits?: () => { maxChildrenPerTask: number; maxDepth: number };
  /**
   * Extra host-provided capability providers (default none), e.g. a stub issue tracker in tests. Each provider is exposed
   * to the in-process RuntimeHost and its operations are granted to every personal run next to the built-in grants.
   */
  hostCapabilityExtensions?: ReadonlyArray<{ provider: inProcess.HostCapabilityProvider; operations: readonly string[] }>;
  /** Enables agent_call: the Agents the initiating user may call (the resolver's list, with the current revision). Absent: no agent_call. */
  agentCalls?: { callableAgents: (userId: string, parent: AgentCallParentIdentity) => Array<CallableAgent>;
    /**
     * Enables agent_call for runs under a Workbench delegation (rooms, group-shared Agents). Receives the initiating account, the surface
     * and the lead; returns only local peers the initiator could open directly on that surface, each with the Workbench share delegation
     * it runs under. Absent: delegated runs get no agent_call.
     */
    delegatedCallables?: (requesterId: string, surface: DelegatedSurface, lead: { ownerAccountId: string; agentId: string }) => Array<CallableAgent>;
    /** Enables calling remote A2A Agents; absent: A2A targets are unavailable. */
    a2a?: { token: (ownerAccountId: string, agentId: string) => string | null; targetPolicy?: (ownerAccountId: string, agentId: string) => import("./a2a-client.ts").A2aTargetPolicy | null; p2pFetchFor?: (target: import("../../p2p/transport.ts").P2pDialTarget) => typeof fetch; /** Polling cadence override (tests). */ pollMs?: number;
      /** Explicitly configured public origin of this deployment; files for remote Agents go out as download links on it, else inline (<= 8 MiB). */
      publicOrigin?: string | null; /** DNS lookup override for the address policy (tests). */ netResolve?: (hostname: string) => Promise<string[]> } };
  /** Collaboration artifacts (agent_artifacts). On by default whenever agentCalls is on; bytes live under `<platformRoot>/artifacts`. */
  agentArtifacts?: { platformRoot?: string };
  /**
   * DWS account lifecycle. `create` receives the service's own store (the provider runtime must share it) and always
   * returns a runtime, ready or not: an unconfigured binary shows as not ready with a reason. Absent: DWS stays unavailable.
   */
  dws?: { create: (store: PersonalControlStore) => DwsProviderRuntime; lifetimeMs?: number };
  /**
   * Single-user pin of the native CLI bridge: the one account whose tasks may run native dws/a1/gh with their own
   * credentials (local executor mode only; the host process shares one UID). Null or absent: every native CLI run is
   * refused and the executor receives no native guidance. The console host pins the sole enabled account through a
   * resolver re-evaluated on every gate, so account changes apply without a restart; a plain string pins it fixed.
   * The VOXLOOM_NATIVE_CLI_USER_ID override wins for operators who start the parent by hand.
   */
  nativeCliOwner?: string | null | (() => string | null);
  /** Explicit trusted shared-UID deployment opt-in. Credentials remain scoped to each tracked run owner;
   * this provides no OS isolation and never enables dedicated or isolated executors. */
  nativeCliMultiUser?: boolean;
  /**
   * Rehearsal mode (演练模式), read ONCE here and never again. The host resolves `VOXLOOM_PERSONAL_REHEARSAL` (see
   * resolvePersonalRehearsal) and passes the result. When true:
   * - personal operations are answered by the rehearsal driver only; `dws` and `execution.driver` are ignored, so the DWS
   *   runtime is never created and no DWS driver or provider runtime reaches the parent port;
   * - tasks need no connected account (the store and the port each carry their half of the rehearsal seam, see
   *   PersonalControlStore and createPersonalParentPort); writes still wait for the owner's approval and execute once;
   * - the gate needs a live executor session but NOT a verified boundary. Without a verified boundary the dispatch asks
   *   for `["read"]` only, so the Agent's ordinary commands stay read-only; with it, `["read","write"]` as for any task;
   * - every task, view and operation is marked, durably, as a rehearsal.
   * Off (the default): none of the above exists and behaviour is unchanged.
   */
  rehearsal?: boolean;
  /** Test seam: how long a run waits for the shared local executor to connect before it is refused (default {@link LOCAL_EXECUTOR_WAIT_MS}; 0 = do not wait). */
  executorWaitMs?: number;
  /** Test seam: the slow pass that admits pending wakes (default {@link WAKE_TICK_MS}). */
  wakeTickMs?: number;
  /**
   * Step trace of every task (see src/trace): what the host, the executor and the Runtime did, kept as one local JSON
   * Lines file per task under `platformRoot/traces/personal`. Default: on. `false` records nothing and reads as empty.
   */
  trace?: false;
  /** Personal `voxloom up` host-environment mode (`host` vs `isolated`) and read-only `PATH` detected host CLIs. */
  hostEnvironment?: HostEnvironmentInfo | (() => HostEnvironmentInfo);
  /** Resolved host environment (`PATH`, `HOME`, etc.) used by the parent-side DWS physical gate in `--host-env` mode. */
  dwsGateHostEnv?: Readonly<Record<string, string | undefined>>;
  /** Test seam: override the real native `dws` executable invoked by the parent-side DWS gate. */
  dwsGateBinaryOverride?: string;
  nativeDws?: import("../../personal/native-dws-pin.ts").PersonalDwsPin;
}


function validManagedCloudId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.isWellFormed()
    && value.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function managedCloudErrorCode(value: string): AgentCallErrorCode {
  return AGENT_CALL_ERROR_CODES.find(code => code === value) ?? "agent_call_failed";
}

/**
 * Preserve model content, including IDs, hashes, code symbols and URLs. Length/alphabet cannot distinguish
 * these from credentials; credential-owning tool/transport boundaries redact secrets before model access.
 * This presentation layer only removes control characters and applies its separate display/event bounds.
 */
function cleanVisibleText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "").trim();
}

/** The owner-visible Runtime suspension text, bounded for the question display. */
function safeQuestion(text: string): string | null {
  const cleaned = cleanVisibleText(text);
  const bounded = Array.from(cleaned).slice(0, 6_000).join("");
  return bounded === "" ? null : bounded;
}

/** The owner-visible final result, with the larger result cap. Null when nothing is left. */
function safeResult(text: string): string | null {
  const cleaned = cleanVisibleText(text);
  if (cleaned === "") return null;
  const bounded = summarizeOversizedResult(cleaned, RESULT_TEXT_MAX);
  return bounded === "" ? null : bounded;
}

/** Full owner-visible result; event replay never silently clips an admitted body. */
function safeFinalBody(text: string): string | null {
  const cleaned = cleanVisibleText(text);
  if (cleaned.length > RUN_EVENT_BODY_MAX_CHARS) throw new RunEventBodyLimitError();
  return cleaned === "" ? null : cleaned;
}

/**
 * Owner-private record of what each personal operation of a task did, fed by the action driver's terminal event.
 * Process memory only, like task results: lost on restart. Bounded per task, per result and in the number of tasks.
 */
class OperationRecords {
  readonly #byTask = new Map<string, PersonalOperationView[]>();
  record(requestId: string, operationId: string, actionId: PersonalOperationView["actionId"], event: PersonalExecutionEvent, now: number, rehearsal = false): void {
    const payload = (event as { payload?: { result?: unknown; truncated?: unknown } }).payload ?? {};
    let outcome: PersonalOperationView["outcome"];
    switch (event.kind as string) {
      case "completed": outcome = "completed"; break;
      case "failed": outcome = "failed"; break;
      case "unknown_outcome": outcome = "unknown"; break;
      case "cancelled": outcome = "cancelled"; break;
      default: return;
    }
    let result: PersonalOperationJson | null = null;
    let truncated = outcome === "completed" && payload.truncated === true;
    if (outcome === "completed" && payload.result !== undefined && payload.result !== null) {
      try {
        const copy = JSON.parse(JSON.stringify(payload.result)) as PersonalOperationJson;
        if (Buffer.byteLength(JSON.stringify(copy)) <= OPERATION_RESULT_MAX_BYTES) result = copy; else truncated = true;
      } catch { truncated = true; }
    }
    const list = this.#byTask.get(requestId) ?? [];
    if (list.some(item => item.operationId === operationId)) return;
    list.push({ operationId, actionId, outcome, result, truncated, completedAt: now, ...(rehearsal ? { rehearsal: true as const } : {}) });
    while (list.length > OPERATIONS_PER_TASK_MAX) list.shift();
    this.#byTask.delete(requestId); this.#byTask.set(requestId, list);
    if (this.#byTask.size > 200) this.#byTask.delete(this.#byTask.keys().next().value!);
  }
  list(requestId: string): PersonalOperationView[] { return (this.#byTask.get(requestId) ?? []).map(item => ({ ...item })); }
}

/** Passes every event through unchanged and records the terminal one for the owner's task view. */
function recordingDriver(inner: PersonalActionDriver, records: OperationRecords, rehearsal = false,
  observe?: (input: { userId: string; requestId: string; actionId: string }, event: PersonalExecutionEvent | "started") => void): PersonalActionDriver {
  return {
    ...(inner.releasesOperation ? { releasesOperation: (action: Parameters<NonNullable<PersonalActionDriver["releasesOperation"]>>[0]) => inner.releasesOperation!(action) } : {}),
    async *execute(input) {
      const seen = { userId: input.userId, requestId: input.requestId, actionId: input.action.actionId };
      try { observe?.(seen, "started"); } catch { /* the trace is best effort */ }
      for await (const event of inner.execute(input)) {
        try { records.record(input.requestId, input.operation.operationId, input.action.actionId as PersonalOperationView["actionId"], event, Date.now(), rehearsal); } catch { /* the view is best effort */ }
        try { observe?.(seen, event); } catch { /* the trace is best effort */ }
        yield event;
      }
    },
  };
}

const ownerRevoked = "personal_request_revoked";

/** Only fixed control errors reach callers; anything else is a generic UNAVAILABLE. */
function wrapUnexpected(error: unknown): never {
  throw error instanceof PersonalControlError ? error : new PersonalControlError("UNAVAILABLE");
}

/** The message id of a transferred run is this and its own id: no other door writes such a one. */
const TRANSFER_MESSAGE_PREFIX = "transfer:";
/** The Runtime admits at most this many UTF-8 bytes of task input. */
const RENDERED_INPUT_MAX_BYTES = 65_536;
const DETAIL_MESSAGES_PER_CALL = 100;
const DETAIL_SCAN_BYTES = 64 * 1024;
const DETAIL_SCAN_CHARS = 64 * 1024;
/** A revision's provenance for the owner's view; remote download links can carry capability tokens, so `url` never leaves. */
function publicSource(source: Record<string, unknown> | null): Record<string, unknown> | null {
  if (source === null) return null;
  const remote = source.remote;
  if (typeof remote !== "object" || remote === null || Array.isArray(remote)) return source;
  const { url: _url, ...rest } = remote as Record<string, unknown>;
  return { ...source, remote: rest };
}

/**
 * Trusted parent. Owns durable admission, one general Runtime run per request, and the owner's
 * decisions. Everything the model can reach goes through the parent port; this class never exposes
 * a ref, digest, binding or credential in a view or an error.
 */
/** The descendant (agent_call child) behind a running task's aggregated attention, as a channel needs it. */
/** The pending write-tier MCP confirmation a channel must put in front of the requester (owner-private; includes the reply code). */
export interface ChannelMcpConfirmation { approvalId: string; agentName: string; serverId: string; tool: string; argsSummary: string; code: string; minutes: number; level?: "write" | "high"; reason?: "destructive" | "external_send" }
/** The pending self-change approval (Agent config / skills) a channel puts in front of the owner; owner-private, includes the reply code. */
export interface ChannelSelfConfirmation { approvalId: string; kind: "agent_config" | "agent_skills" | "control_tool" | "agent_create" | "agent_delete"; summary: string; code: string; expiresAt: number; minutes: number; needsFields?: true }
export interface ChannelChildAttention { taskId: string; agentName: string; depth: number; attention: NonNullable<PersonalTaskView["attention"]>; question: string | null }

/** `MEMORY_PROFILE ...` -> `memory_profile`; an unrecognised header falls back to `memory_section`. */
function memoryBlockName(section: string): string {
  const match = /^MEMORY_([A-Z0-9_]+)/.exec(section);
  return match === null ? "memory_section" : `memory_${match[1]!.toLowerCase()}`;
}

/** C2: narration-relevant trace steps read for one outline. */
const PROCEDURE_OUTLINE_TRACE_STEPS = 400;

/** Launch runtime of a command plugin: what the native CLI host hands a plugin command host. */
export type ConnectorPluginRuntimes = (pluginId: string) => { host: DwsProviderRuntime["host"]; dirs: DwsProviderRuntime["dirs"]; policy: () => "unsandboxed" | "seatbelt" } | undefined;
/** What an approved Change came to; `failureMessage` is the refusing tool's own reason (host text), shown with the failed outcome. */
interface ApprovedOutcome { outcome: "applied" | "stale" | "failed"; revision?: number; failureCode?: string; failureMessage?: string; /** What the tool wants the Agent to know once it has run (its `next`). */ next?: string }
/** For the Agent whose call waited: what came of it, in the tool's own words. */
const reportOf = (done: ApprovedOutcome): { report?: string } => { const report = (done.outcome === "applied" ? done.next : done.failureMessage)?.slice(0, 600); return report === undefined ? {} : { report }; };
/** What `SelfApprovals.finish` records from an approved Change's outcome: the revision, the failure code and the refusing tool's reason. */
function finishDetail(done: ApprovedOutcome, extra: { runEnded?: boolean } = {}): Parameters<SelfApprovals["finish"]>[2] {
  return {
    ...(done.revision === undefined ? {} : { revision: done.revision }),
    ...(done.failureCode === undefined ? {} : { failureCode: done.failureCode }),
    ...(done.failureMessage === undefined ? {} : { failureMessage: done.failureMessage }),
    ...extra,
  };
}

export class PersonalToolsService implements PersonalHttpService {
  readonly #store: PersonalControlStore;
  readonly #mcpEntries: McpEntryStore;
  readonly #mcpEntryAudit: PersonalToolsServiceOptions["mcpEntryAudit"];
  readonly #plugins: PersonalPluginService;
  readonly #resolveAgent: PersonalToolsServiceOptions["resolveAgent"];
  readonly #execution: PersonalExecutionWiring | null;
  readonly #admissionFactsOf: PersonalToolsServiceOptions["admissionFacts"];
  readonly #skillSharing: PersonalToolsServiceOptions["skillSharing"];
  readonly #installationTextGuards: PersonalToolsServiceOptions["installationTextGuards"];
  readonly #installationKnowledgeRefs: PersonalToolsServiceOptions["installationKnowledgeRefs"];
  readonly #personalMemory: PersonalToolsServiceOptions["personalMemory"];
  /** Group chat G3: what the log says about a group turn (provenance of notes) and the pins of a group. Set by the console once the group service exists. */
  #groupMemory: GroupMemoryPort | null = null;
  #groupShare: GroupSharePort | null = null;
  #groupDirectory: GroupDirectoryPort | undefined;
  readonly #memoryDream: PersonalToolsServiceOptions["memoryDream"];
  readonly #factExtractor: FactExtractorPort | null;
  readonly #memoryModelFor: PersonalToolsServiceOptions["memoryModelFor"];
  #memoryService: PersonalMemoryService | undefined;
  #memoryRetrievalWorker: MemoryRetrievalClient | null = null;
  readonly #ownsMemoryRetrievalWorker: boolean;
  readonly #memoryRetrievalTimeoutMs: number;
  readonly #sharedMcp: PersonalSharedMcpPort | undefined;
  readonly #sharedPlugins: PersonalSharedPluginPort | undefined;
  readonly #hostEnvironment: PersonalToolsServiceOptions["hostEnvironment"];
  readonly #dwsGateHostEnv: Readonly<Record<string, string | undefined>> | undefined;
  readonly #dwsGateBinaryOverride: string | undefined;
  #delegated: DelegatedActionBroker | null = null;
  readonly #runEventLog: RunEventLog;
  #twinHost: TwinHost | null = null;
  readonly #twinKnowledgeSyncProof = new Map<string, TwinKnowledgeSnapshot>();
  readonly #twinKnowledgeEpochs = new Map<string, number>();
  readonly #twinKnowledgePending = new Map<string, number>();
  readonly #tracked = new Map<string, Tracked>();
  readonly #deliveryContinuations = new Map<string, string>();
  readonly #directInputs = new WeakMap<Tracked, Map<string, { digest: string; receipt: Promise<DirectInputReceipt> }>>();
  readonly #followupCallbacks = new Map<string, Map<string, { digest: string; dispatched: boolean; routed?: (route: FollowupRoute) => Promise<void> }>>();
  readonly #byClient = new Map<string, Tracked>();
  /** Bounded record of final statuses of runs that ended in this process (oldest dropped first). */
  readonly #finals = new Map<string, { final: Final; result: PersonalTaskView["result"] }>();
  readonly #runs: PersonalRunRegistry | null = null;
  readonly #waiters: PersonalWaiters | null = null;
  readonly #hostOptions: PersonalHostOptions | null = null;
  readonly #inspection;
  readonly #inProcess: NonNullable<PersonalExecutionWiring["inProcessForTests"]> | null;
  readonly #executor: NonNullable<PersonalExecutionWiring["executor"]> | null;
  readonly #byRunRef = new Map<string, Tracked>();
  /** Calls parked on a model-origin Change they proposed, by Change id. In-memory by nature: a hold does not survive a restart. */
  readonly #changeHolds = new Map<string, Array<{ requestId: string; settle(result: { status: ChangeDecidedStatus; revision?: number; failureCode?: string; report?: string }): void }>>();
  /** Finished-then-dropped runs: a lingering shell child must fail closed, never fall through to ambient credentials. */
  readonly #releasedRunRefs = new Set<string>();
  readonly #isUserEnabled: (userId: string) => boolean;
  readonly #linkedHistoryOwners: (userId: string) => string[];
  readonly #isWorkbenchShareLive: PersonalToolsServiceOptions["isWorkbenchShareLive"];
  readonly #workbenchShareChoices: PersonalToolsServiceOptions["workbenchShareChoices"];
  readonly #workbenchConsult: PersonalToolsServiceOptions["workbenchConsult"];
  readonly #machines: PersonalToolsServiceOptions["machines"];
  readonly #computers: PersonalToolsServiceOptions["computers"];
  readonly #ownerDisplayName: PersonalToolsServiceOptions["ownerDisplayName"];
  readonly #updateAgent: PersonalToolsServiceOptions["updateAgent"];
  readonly #restoreAgent: PersonalToolsServiceOptions["restoreAgent"];
  readonly #invokeAgentSkills: PersonalToolsServiceOptions["invokeAgentSkills"];
  /** The owner's Changes (self-change approvals and receipts): in memory, written through to the control database, loaded at start. */
  readonly #selfApprovals: SelfApprovals;
  /** The owner's standing approvals (D5): consulted before a confirm-tier change is parked; created only by an owner decision. */
  readonly #standingApprovals: StandingApprovals;
  readonly #mcpApprovals: McpApprovals;
  /** Held write-tier MCP calls ask the user here; the answer comes from the approvals route or the DingTalk reply. */
  readonly #mcpConfirmation: McpConfirmationPort = { request: input => this.#confirmMcpTool(input) };
  readonly #detachedSinks = new Map<string, ParentEventSink>();
  readonly #eventBatch = new Map<string, number>();
  readonly #applyingBatch = new Map<string, number>();
  readonly #drains = new Map<string, Promise<void>>();
  readonly #executionWork = new Set<Promise<void>>();
  readonly #finalizers = new Set<Promise<void>>();
  readonly #terminalFollowups = new Set<Promise<void>>();
  readonly #callbackWork = new Set<Promise<unknown>>();
  #shutdownStarted = false;
  #shutdownPromise: Promise<void> | null = null;
  #pruneTimer: ReturnType<typeof setInterval> | null = null;
  #wakeTimer: ReturnType<typeof setInterval> | null = null;
  #wakePass: Promise<void> | null = null;
  #wakeAgain = false;
  #parkSweep: Promise<number> | null = null;
  readonly #operations = new OperationRecords();
  readonly #dws: DwsAccountLifecycle | null = null;
  readonly #dwsExport: DwsExportRunner | null = null;
  readonly #pluginBootstrap: BuiltinBootstrapResult[] = [];
  readonly #nativeCliOwner: string | null | (() => string | null);
  readonly #twinSoleOwner: (() => string | null) | null;
  readonly #nativeCliMultiUser: boolean;
  readonly #ownerMessages: OwnerMessageHost | null = null;
  readonly #nativeCli: ReturnType<typeof createNativeCliHost> | null = null;
  readonly #nativeAccounts = new Map<PersonalProvider, NativeAccountLifecycle>();
  /** Launch runtimes of the built-in command plugins (same shapes as the native CLI host), for the task-connector plugin resolver. */
  #pluginRuntimes: ConnectorPluginRuntimes | null = null;
  readonly #parentPort: PersonalExecutionPort | null = null;
  /** Fixed at construction. */
  readonly #rehearsal: boolean;
  readonly #executorWaitMs: number;
  /** Requests whose start is waiting for the local executor to connect (they report `running`, a replay does not start a second wait). */
  readonly #awaitingExecutor = new Set<string>();
  readonly #traces: PersonalTraceStore | null;
  readonly #correlations = new Map<string, string>();
  readonly #dryRunBlocked = new Map<string, DryRunBlockedWrite[]>();
  #loopLeaseGuard: (() => boolean) | null = null;
  #taskConnectorCreatePort: TaskConnectorCreatePort | null = null;
  #a2aCallerLive: ((userId: string, agentId: string, caller: string) => boolean) | null = null;
  #a2aInviteLabelResolver: ((userId: string, tokenId: string) => string | null) | null = null;
  #scheduleConversations: ScheduleConversationDelivery | undefined;
  #admitScheduleConversation: ((userId: string, input: { scheduleId: string; scheduledFor: number; agent: PersonalRequestAgent; input: string }) => Promise<string | null>) | undefined;
  #channelPublisher: ChannelPublisherPort | null = null;
  #admin: AdminWiring | null = null;
  readonly #agentCalls: AgentCallCoordinator | null = null;
  readonly #managedCloud: ManagedCloudParentStore | null = null;
  readonly #managedCallables: NonNullable<PersonalToolsServiceOptions["agentCalls"]>["callableAgents"] | undefined;
  // The coordinator retains this host-owned key object when it resolves discovery or starts a child.
  readonly #managedIdentities = new WeakMap<AgentCallParentIdentity["agent"], ManagedCloudParent>();
  readonly #managedEvents = new Map<string, Promise<AgentCallResult>>();
  readonly #managedStops = new Map<string, AbortController>();
  /** The conversation side of detached dispatch (set by the host that runs channel tasks); null: `detached` is refused. */
  #detachedChannel: DetachedChannel | null = null;
  readonly #delegatedCalls: boolean = false;
  readonly #callLimits: () => { maxChildrenPerTask: number; maxDepth: number };
  readonly #hostCapabilityExtensions: NonNullable<PersonalToolsServiceOptions["hostCapabilityExtensions"]>;
  readonly #resolveTeam: NonNullable<PersonalToolsServiceOptions["resolveTeam"]> | null;
  readonly #collaborationLink: ((requestId: string) => string | null) | null;
  readonly #teamTools: PersonalToolsServiceOptions["teamTools"] | null;
  readonly #qcaOutbound: QcaOutboundAdapter | null = null;
  readonly #a2a: A2aCallAdapter | null = null;
  readonly #a2aDirect: A2aDirectStore | null = null;
  readonly #a2aDirectRunner: A2aDirectRunner | null = null;
  readonly #artifacts: ArtifactStore | null = null;
  readonly #artifactService: AgentArtifactService | null = null;
  readonly #imagegenService: HostImagegenService | null = null;
  /** Host locations that never appear in a trace step. */
  readonly #traceMasks: TraceMasks;
  constructor(options: PersonalToolsServiceOptions) {
    this.#mcpApprovals = new McpApprovals(options.mcpConfirmationTtlMs === undefined ? {} : { ttlMs: options.mcpConfirmationTtlMs });
    this.#channelPublisher = options.channelPublisher ?? null;
    this.#admin = options.admin ?? null;
    if (typeof options.resolveAgent !== "function") fail("INVALID_INPUT");
    this.#resolveAgent = options.resolveAgent;
    this.#rehearsal = options.rehearsal === true;
    this.#executorWaitMs = options.executorWaitMs !== undefined && Number.isFinite(options.executorWaitMs) && options.executorWaitMs >= 0 ? options.executorWaitMs : LOCAL_EXECUTOR_WAIT_MS;
    this.#traceMasks = [[options.platformRoot, "$DATA_ROOT"] as const, [homedir(), "~"] as const].sort((a, b) => b[0].length - a[0].length);
    let traces: PersonalTraceStore | null = null;
    if (options.trace !== false) { try { traces = new PersonalTraceStore(options.platformRoot, { masks: this.#traceMasks }); } catch { /* tasks run untraced */ } }
    this.#traces = traces;
    this.#linkedHistoryOwners = options.linkedHistoryOwners ?? (() => []);
    this.#isWorkbenchShareLive = options.isWorkbenchShareLive;
    this.#workbenchShareChoices = options.workbenchShareChoices;
    this.#workbenchConsult = options.workbenchConsult;
    this.#resolveTeam = options.resolveTeam ?? null;
    this.#collaborationLink = options.collaborationLink ?? null;
    this.#teamTools = options.teamTools ?? null;
    this.#callLimits = options.callLimits ?? (() => DEFAULT_AGENT_CALL_LIMITS);
    this.#hostCapabilityExtensions = options.hostCapabilityExtensions ?? [];
    this.#machines = options.machines;
    this.#computers = options.computers;
    this.#ownerDisplayName = options.ownerDisplayName;
    this.#updateAgent = options.updateAgent;
    this.#restoreAgent = options.restoreAgent;
    this.#invokeAgentSkills = options.invokeAgentSkills;
    this.#mcpEntries = McpEntryStore.open(options.platformRoot);
    // Anonymous guests are bounded by the entry session table, not registered accounts.
    const accountEnabled = (id: string) => options.isUserEnabled(id) || this.#mcpEntries.isGuest(id);
    this.#isUserEnabled = accountEnabled;
    this.#store = PersonalControlStore.open(options.platformRoot, { isUserEnabled: accountEnabled, ...(this.#rehearsal ? { rehearsal: true as const } : {}) });
    if (!this.#rehearsal && options.nativeDws) {
      const { ownerAccountId, path, sha256 } = options.nativeDws;
      // Invalid home permissions or a changed executable disable the DWS directory.
      // The rest of the local Agent and its conversations must still start normally.
      let host: ReturnType<typeof createNativeDwsHost> | undefined;
      try { host = createNativeDwsHost({ path, sha256, ...(options.dwsGateHostEnv?.PATH ? { pathEnv: options.dwsGateHostEnv.PATH } : {}) }); } catch { /* surfaced to the duty directory */ }
      if (host) attachNativeDwsHost(this.#store, host);
      this.#store.setNativeDwsHost({ ownerAccountId, listProfiles: async () => {
        if (!host) throw Error("twin_native_dws_profiles_unavailable");
        return host.listProfiles();
      } });
    }
    // Changes are durable like parks. A store that cannot be opened (read-only, rehearsal) leaves them in memory only, as before.
    let changeStore: ReturnType<PersonalControlStore["changes"]> | null = null;
    try { changeStore = this.#store.changes(); } catch { changeStore = null; }
    // Standing approvals share the Changes' control database; without one they stay in memory for this process (still scoped, still revocable).
    let standingStore: StandingStore | null = null;
    if (changeStore !== null) { try { standingStore = StandingStore.besideChanges(changeStore); } catch { standingStore = null; } }
    this.#standingApprovals = new StandingApprovals(Date.now, standingStore);
    this.#selfApprovals = new SelfApprovals(Date.now, changeStore, this.#standingApprovals);
    try { this.sweepChanges(); } catch { /* the periodic pass retries */ }
    this.#mcpEntryAudit = options.mcpEntryAudit;
    this.#runEventLog = new RunEventLog(options.platformRoot, { retain: taskId => this.#store.digitalTwins().retainsRun(taskId) || this.#retainsA2aDirectRun(taskId) || options.retainRunEvents?.(taskId) === true || this.#parkOf(taskId) !== null || this.#transferredRun(taskId) !== null });
    try { this.#runEventLog.prune(Date.now()); } catch { /* retention is best effort */ }
    // One periodic pass: parked tasks are checked every minute (a chain-capped park must not outlive its chain by long), retention hourly.
    let passes = 0;
    this.#pruneTimer = setInterval(() => {
      passes += 1;
      void this.sweepParks().catch(() => {});
      for (const parent of this.#managedCloud?.expired(Date.now()) ?? []) void this.#finishManagedParent(parent, "failed", "managed_cloud_expired").catch(() => {});
      try { this.sweepChanges(); } catch { /* retried on the next pass */ }
      if (passes % 60 !== 0) return;
      try { this.#runEventLog.prune(Date.now()); } catch { /* retention is best effort */ }
      try { this.#artifacts?.expire(Date.now()); } catch { /* retention is best effort */ }
    }, 60_000);
    this.#pruneTimer.unref?.();
    if (!this.#rehearsal) {
      // Pending wakes survive a restart: one pass now, then a slow ticker (a run finishing and a new wake also kick a pass).
      this.#wakeTimer = setInterval(() => this.#kickWakes(), options.wakeTickMs !== undefined && Number.isFinite(options.wakeTickMs) && options.wakeTickMs > 0 ? options.wakeTickMs : WAKE_TICK_MS);
      this.#wakeTimer.unref?.();
      this.#kickWakesSoon();
    }
    this.#execution = options.execution ?? null;
    this.#admissionFactsOf = options.admissionFacts;
    if (!this.#rehearsal && (featureEnabled("a2a") || (options.agentCalls !== undefined && this.#execution !== null))) {
      const root = join(options.agentArtifacts?.platformRoot ?? options.platformRoot, "artifacts");
      // Live = the task is still tracked and not final, parked, or an open direct A2A run; anything else may be retired by retention.
      this.#artifacts = this.#store.artifacts({
        root,
        isRequestLive: id => {
          const t = this.#tracked.get(id);
          if (t !== undefined) return t.final === null && !t.retired;
          if (this.#parkOf(id) !== null) return true;
          const direct = this.#a2aDirect?.get(id);
          return direct !== undefined && direct !== null
            && (direct.state === "queued" || direct.state === "running" || direct.state === "waiting_for_input" || direct.state === "waiting_for_approval");
        },
      });
    }
    if (featureEnabled("a2a")) {
      const a2aCfg = options.agentCalls?.a2a;
      try {
        this.#a2aDirect = A2aDirectStore.open(options.platformRoot, { rehearsal: this.#rehearsal });
        this.#a2aDirectRunner = new A2aDirectRunner({
          store: this.#a2aDirect,
          log: this.#runEventLog,
          artifacts: this.#artifacts,
          token: a2aCfg?.token ?? ((owner, agentId) => {
            if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(owner)) {
              const file = join(options.platformRoot, "users", owner, "credentials.json");
              if (existsSync(file)) { try { return CredentialStore.open(file).getA2aToken(`${owner}/${agentId}`); } catch { return null; } }
            }
            return null;
          }),
          ...(a2aCfg?.targetPolicy === undefined ? {} : { targetPolicy: a2aCfg.targetPolicy }),
          ...(a2aCfg?.p2pFetchFor === undefined ? {} : { p2pFetchFor: a2aCfg.p2pFetchFor }),
          ...(a2aCfg?.pollMs === undefined ? {} : { pollMs: a2aCfg.pollMs }),
          ...(a2aCfg?.netResolve === undefined ? {} : { netResolve: a2aCfg.netResolve }),
        });
        void this.#a2aDirectRunner.reconcile().catch(() => undefined);
      } catch {
        this.#a2aDirect = null;
        this.#a2aDirectRunner = null;
      }
    }
    this.#skillSharing = options.skillSharing;
    this.#installationTextGuards = options.installationTextGuards;
    this.#installationKnowledgeRefs = options.installationKnowledgeRefs;
    this.#personalMemory = options.personalMemory;
    this.#memoryRetrievalWorker = options.memoryRetrievalWorker ?? null;
    this.#ownsMemoryRetrievalWorker = options.memoryRetrievalWorker === undefined;
    this.#memoryRetrievalTimeoutMs = options.memoryRetrievalTimeoutMs !== undefined && Number.isFinite(options.memoryRetrievalTimeoutMs) && options.memoryRetrievalTimeoutMs >= 50
      ? options.memoryRetrievalTimeoutMs
      : DEFAULT_MEMORY_RETRIEVAL_TIMEOUT_MS;
    this.#memoryDream = options.memoryDream;
    this.#factExtractor = options.factExtractor ?? null;
    this.#memoryModelFor = options.memoryModelFor;
    this.#sharedMcp = options.sharedMcp;
    this.#sharedPlugins = options.sharedPlugins;
    this.#hostEnvironment = options.hostEnvironment;
    this.#dwsGateHostEnv = options.dwsGateHostEnv;
    this.#dwsGateBinaryOverride = options.dwsGateBinaryOverride;
    this.#nativeCliOwner = process.env.VOXLOOM_NATIVE_CLI_USER_ID ?? options.nativeCliOwner ?? null;
    this.#twinSoleOwner = typeof options.nativeCliOwner === "function" ? options.nativeCliOwner : null;
    this.#nativeCliMultiUser = options.nativeCliMultiUser === true;
    let dwsDriver: PersonalActionDriver | null = null;
    // Deterministic assets, admission and historical cleanup backfill complete before any lifecycle exists.
    if(!this.#rehearsal){
      try{
        const dwsEnv = options.dwsGateHostEnv ?? process.env;
        const runtime=options.dws?.create(this.#store)??createDwsProviderRuntime({platformRoot:options.platformRoot,store:this.#store,env:dwsEnv});
        this.#pluginBootstrap = bootstrapBuiltinPlugins(this.#store,dwsEnv,{dws:runtime.verifyBinary()});
        const inflight=new DwsInflightRegistry();
        const beginTwinChange = async (user: string, plugin: string, mode: "authorize" | "check" | "revoke") => this.#twinHost?.beginAccountChange(user, plugin, mode) ?? (() => {});
        this.#dws=new DwsAccountLifecycle({store:this.#store,runtime,inflight,beginTwinChange,...(options.dws?.lifetimeMs===undefined?{}:{lifetimeMs:options.dws.lifetimeMs})});
        dwsDriver=createDwsActionDriver({store:this.#store,runtime,inflight});
        this.#dwsExport=createDwsExportRunner({store:this.#store,runtime,inflight});
        for(const provider of ['a1','github'] as const)this.#nativeAccounts.set(provider,new NativeAccountLifecycle(this.#store,createNativeAccountRuntime({platformRoot:options.platformRoot,store:this.#store,provider}),inflight,beginTwinChange));
        this.#ownerMessages=new OwnerMessageHost(this.#store);
        this.#nativeCli=createNativeCliHost({store:this.#store,runtime,inflight,a1:()=>this.#nativeAccounts.get('a1')?.runtime,github:()=>this.#nativeAccounts.get('github')?.runtime,...(options.dws?.lifetimeMs===undefined?{}:{lifetimeMs:options.dws.lifetimeMs})});
        this.#pluginRuntimes=(pluginId)=>pluginId==='dws'?{...runtime,host:runtime.capturedHost??runtime.host,policy:()=>{const mode=runtime.readiness();if(mode.reason==='dws_sandbox_unavailable'||mode.reason==='dws_sandbox_setting_invalid')throw Error(mode.reason);return mode.runMode==='sandboxed'?'seatbelt':'unsandboxed';}}:pluginId==='a1'||pluginId==='github'?this.#nativeAccounts.get(pluginId)?.runtime:undefined;
      }catch(error){this.#store.close();throw error;}
    }
    this.#inProcess = this.#execution?.inProcessForTests ?? null;
    this.#executor = this.#execution?.executor ?? null;
    if (this.#inProcess !== null && this.#executor !== null) fail("INVALID_INPUT"); // exactly one execution path
    this.#plugins = new PersonalPluginService(this.#store, {
      beginDwsGrantChange: async (user,slot)=>this.#twinHost?.beginAccountChange(user,slot,"check") ?? (()=>{}),
      accountHostFor: pluginId => {
        const host = this.#nativeAccounts.get(pluginId)?.host ?? this.#dws?.host;
        if (host === undefined) fail("UNAVAILABLE");
        return host;
      },
      executionSupport: userId => this.#pluginExecutionSupport(userId),
    });
    this.#inspection = this.#inProcess === null ? null : registerVoxPersonalInspection({
      ...(this.#rehearsal || options.execution?.driver !== undefined ? {} : { supportedActionIds: PRODUCTION_PERSONAL_ACTION_IDS }),
      readiness: (trusted, actionId) => this.#readiness(this.#byClient.get(trusted.clientRequestId), actionId),
    });
    if (this.#execution !== null) {
      const inner = this.#rehearsal ? createRehearsalActionDriver() : this.#execution.driver ?? dwsDriver ?? unavailablePersonalActionDriver;
      const parent = createPersonalParentPort({ store: this.#store, driver: recordingDriver(inner, this.#operations, this.#rehearsal, (seen, event) => this.#noteOperation(seen, event)),
        ...(this.#rehearsal ? { rehearsal: true } : {}),
        onHold: ({ requestId, kind }) => {
          const tracked = this.#tracked.get(requestId);
          if (tracked) {
            this.#note(tracked, kind === "waiting_for_approval" ? "task.waiting_for_approval" : "task.waiting_for_account",
              kind === "waiting_for_approval" ? "等待你确认一项操作" : "等待连接工作账号", undefined, "warn");
            void this.#emitRunStatus(tracked, kind === "waiting_for_approval" ? "waiting_approval" : "waiting_account");
          }
          // A child of an agent_call tells its calling model (auth_required); ignored for tasks that are not children.
          try { this.#agentCalls?.onChildHold(requestId, kind); } catch { /* observation only */ }
        },
        onHoldEnd: ({ requestId }) => {
          const tracked = this.#tracked.get(requestId);
          if (tracked && !this.#hasPendingWait(tracked)) void this.#emitRunStatus(tracked, "running");
          try { this.#agentCalls?.onChildResumed(requestId); } catch { /* observation only */ }
        } });
      this.#delegated = new DelegatedActionBroker({ store: this.#store, port: parent.port, runs: parent.runs });
      const port = this.#tracedPort(this.#delegatingPort(parent.port));
      this.#runs = parent.runs; this.#waiters = parent.waiters; this.#parentPort = port;
      if (this.#inProcess !== null) this.#hostOptions = { personalExecution: port, generalPersonalTools: (run) => this.#hook(run) };
    }
    this.#managedCallables = options.agentCalls?.callableAgents;
    if (options.agentCalls !== undefined && this.#execution !== null && !this.#rehearsal) {
      this.#managedCloud = new ManagedCloudParentStore(options.platformRoot);
      this.#qcaOutbound = this.#store.qcaOutbound({
        authorize: ({ call }) => this.#authorizeQcaDelivery(call),
        onChange: callId => this.#agentCalls?.wake(callId),
      });
      const ordinaryCallables = options.agentCalls.callableAgents;
      const delegatedCallables = options.agentCalls.delegatedCallables;
      this.#delegatedCalls = delegatedCallables !== undefined;
      const callable = (userId: string, parent: AgentCallParentIdentity): CallableAgent[] => {
        const managed = this.#managedIdentities.get(parent.agent);
        if (managed !== undefined) return userId === managed.userId ? this.#managedDirectory(managed) : [];
        // A delegated surface never sees published MCP entries (delegated runs carry no MCP), remote Agents or a team.
        if (parent.surface !== undefined) {
          return delegatedCallables === undefined ? [] : delegatedCallables(userId, parent.surface, parent.agent)
            .filter(agent => (agent.delegation !== undefined || agent.consult !== undefined) && agent.kind !== "a2a" && this.mcpEntry(agent.ownerAccountId, agent.agentId) === null);
        }
        const ordinary = ordinaryCallables(userId, parent).filter(agent => this.mcpEntry(agent.ownerAccountId, agent.agentId) === null);
        const entries: CallableAgent[] = this.mcpEntriesVisibleTo(userId).flatMap(entry => {
          if (this.#mcpEntries.isGuest(userId) && (entry.audience !== "public" || !entry.anonymousExecution)) return [];
          const agent = this.mcpEntryAgent(entry);
          return agent === null ? [] : [{ ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: agent.revision,
            kind: "local" as const, name: agent.displayName, summary: agent.serviceProfile.intro.slice(0, 400),
            maxTaskRuntimeSeconds: agent.limits.maxTaskRuntimeSeconds, noDetach: true as const,
            card: () => peerCardOf({ ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, name: agent.displayName, serviceProfile: agent.serviceProfile,
              maxTaskRuntimeSeconds: agent.limits.maxTaskRuntimeSeconds, facts: peerFactsOf(agent) }, { ownerDisplayName: "", viewer: userId === entry.ownerAccountId ? "owner" : "other" }) }];
        });
        for (const target of this.#qcaOutbound?.availableTargets(userId) ?? []) {
          if (!target.online || ordinary.some(agent => agent.ownerAccountId === target.ownerAccountId && agent.agentId === target.agentId)) continue;
          entries.push({
            ownerAccountId: target.ownerAccountId, agentId: target.agentId, revision: 1, name: target.name,
            summary: target.description, maxTaskRuntimeSeconds: 600, kind: "a2a", a2aCardUrl: target.cardUrl,
            a2aAuth: "bearer", noDetach: true,
          });
        }
        return [...ordinary, ...narrowCallables(entries, { ref: parent.agent, team: parent.team, role: parent.role })];
      };
      const a2a = featureEnabled("a2a") ? options.agentCalls.a2a : undefined;
      {
        const artifacts = this.#artifacts!;
        this.#artifactService = new AgentArtifactService({ store: artifacts });
        this.#imagegenService = new HostImagegenService({ provisionsRoot: options.platformRoot, artifacts });
      }
      const adapter = a2a === undefined ? undefined : new A2aCallAdapter({ store: this.#store.collaboration(), token: a2a.token, artifacts: this.#artifacts,
        skipReconcile: callId => this.#qcaOutbound?.owns(callId) === true,
        ...(a2a.targetPolicy === undefined ? {} : { targetPolicy: a2a.targetPolicy }),
        ...(a2a.p2pFetchFor === undefined ? {} : { p2pFetchFor: a2a.p2pFetchFor }),
        ...(a2a.pollMs === undefined ? {} : { pollMs: a2a.pollMs }), ...(a2a.netResolve === undefined ? {} : { netResolve: a2a.netResolve }), onChange: callId => this.#agentCalls?.wake(callId) });
      this.#a2a = adapter ?? null;
      const bridge = this.#qcaOutbound!;
      const remote = {
        start: (input: Parameters<typeof bridge.start>[0]) => bridge.matches(input.target.ownerAccountId, input.target.agentId)
          ? bridge.start(input) : adapter ? adapter.start(input) : Promise.reject(new Error("remote_unavailable")),
        sendInput: (callId: string, message: string, attachments?: Parameters<typeof bridge.sendInput>[2]) => bridge.owns(callId)
          ? bridge.sendInput(callId, message, attachments) : adapter ? adapter.sendInput(callId, message, attachments) : Promise.reject(new Error("remote_unavailable")),
        cancel: (callId: string) => bridge.owns(callId) ? bridge.cancel(callId) : adapter ? adapter.cancel(callId) : Promise.resolve(),
      };

      // A restarted parent asks each remote about the calls it lost track of; never blocks construction and never throws.
      if (adapter !== undefined) void adapter.reconcile({ signal: AbortSignal.timeout(RECONCILE_BOUND_MS) }).catch(() => undefined);
      this.#agentCalls = new AgentCallCoordinator({
        detached: {
          conversationOf: requestId => this.#detachedChannel?.conversationOf(requestId) ?? null,
          isRunLive: requestId => { const run = this.#tracked.get(requestId); return run !== undefined ? run.final === null && !run.retired : this.#parkOf(requestId) !== null; },
          notify: callId => this.#detachedChannel?.notify(callId),
          peerName: ref => (this.#execution?.loadAgent ?? loadTenantAgentDefinition)(this.#execution!.paths, { ...ref, revision: 0 })?.displayName ?? null,
        },
        store: this.#store.collaboration(), callableAgents: callable, globalLimits: this.#callLimits, ...(this.#artifacts === null ? {} : { artifacts: this.#artifacts }), remote,
        readDryRunBlocked: childRequestId => this.dryRunBlockedWrites(childRequestId),
        ...(a2a === undefined || this.#artifacts === null ? {} : { outboundFiles: { publicOrigin: a2a.publicOrigin ?? null,
          issueLink: (revisionId, callId, now) => this.#store.a2aArtifactLinks().issue({ revisionId, clientTokenId: `outbound:${callId}`, taskId: callId, ttlMs: 3_600_000, now }).token } }),
        startChild: async ({ userId, parent, callId, target, message, requestId, detached, dryRun }) => {
          const managed = this.#managedIdentities.get(parent.agent);
          if (managed !== undefined) return this.#startManagedCloudChild(userId, managed, parent, target, callId, message, requestId);
          const parentRun = this.#tracked.get(parent.requestId);
          if (!parentRun || this.#revoked(parentRun)) throw new Error("personal_request_revoked");
          const entry = callable(userId, parent).find(agent => agent.ownerAccountId === target.ownerAccountId && agent.agentId === target.agentId);
          if (entry === undefined) return fail("NOT_FOUND");
          const parentDelegation = this.#workbenchDelegation(parentRun);
          const view = parentDelegation === null
            ? await this.#startOrdinaryChild(userId, parent, parentRun, entry, callId, message, requestId,
              // The child inherits the parent's stored envelope verbatim: no re-resolution, so the team cannot change mid-chain.
              guarded(() => this.#store.authoritativeRequest(userId, parent.requestId)).teamContext ?? serializeTeamContext(null), detached === true, dryRun === true)
            : detached === true || dryRun === true ? fail("UNAVAILABLE")
              : entry.consult !== undefined ? await this.#startConsultedChild(userId, parent, parentDelegation, entry, callId, message, requestId)
                : await this.#startDelegatedChild(userId, parent, parentRun, parentDelegation, entry, callId, message, requestId);
          // Admitted but not started (gate closed, preparation refused): nothing will ever answer the call.
          if (view.status === "unavailable" || view.status === "failed" || view.status === "cancelled") return fail("UNAVAILABLE");
          return { childRequestId: view.request.requestId };
        },
        replyChild: async (userId, childRequestId, message) => {
          const owner = this.#childPrincipal(userId, childRequestId);
          const revision = guarded(() => this.#store.readRequest(owner, childRequestId)).revision;
          await this.replyTask(owner, childRequestId, revision, message);
        },
        cancelChild: (userId, childRequestId) => this.cancelTask(this.#childPrincipal(userId, childRequestId), childRequestId),
      });
      for (const parent of this.#managedCloud.openParents()) void this.#finishManagedParent(parent, "failed", "interrupted_by_restart").catch(() => {});
      if (this.#inProcess !== null && this.#hostOptions !== null) {
        const provider = createAgentCallCapabilityProvider({
          runForClientRequestId: id => this.#agentCallRun(this.#byClient.get(id)),
          invoke: (runRef, operation, args, context) => {
            const tracked = this.#tracked.get(runRef);
            if (tracked === undefined) throw new PersonalControlError("NOT_FOUND");
            return this.#agentCallPort(tracked).invoke(operation, args, context);
          },
        });
        const artifactProvider = createAgentArtifactCapabilityProvider({
          runForClientRequestId: id => this.#artifactRun(this.#byClient.get(id)),
          // In-process runs have no executor-owned workspace; the run input carries the allocation root the test seeded, and
          // the Runtime resolves the model's relative paths against its `runtime-root` inside it (a write session's
          // repository root is used as is).
          workspaceDirFor: runRef => {
            const input = this.#tracked.get(runRef)?.input;
            if (input === undefined || input === null) return null;
            if (typeof input.repositoryRoot === "string" && input.repositoryRoot !== "") return input.repositoryRoot;
            return typeof input.workspaceRoot === "string" && input.workspaceRoot !== "" ? join(input.workspaceRoot, "runtime-root") : null;
          },
          invoke: (runRef, operation, args, context) => {
            const tracked = this.#tracked.get(runRef);
            if (tracked === undefined) throw new PersonalControlError("NOT_FOUND");
            return this.#artifactPort(tracked).invoke(operation, args, context);
          },
        });
        const imagegenProvider = createImagegenCapabilityProvider({
          runForClientRequestId: id => this.#imagegenRun(this.#byClient.get(id)),
          invoke: (runRef, operation, args, context) => {
            const tracked = this.#tracked.get(runRef);
            if (tracked === undefined) throw new PersonalControlError("NOT_FOUND");
            return this.#imagegenPort(tracked).invoke(operation, args, context);
          },
        });
        const a2aInboxProvider = createA2aInboxCapabilityProvider({
          runForClientRequestId: id => this.#a2aInboxRun(this.#byClient.get(id)),
          invoke: (runRef, operation, args, context) => {
            const tracked = this.#tracked.get(runRef);
            if (tracked === undefined) throw new A2aInboxToolError("a2a_inbox_unavailable");
            const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
            const port = this.#a2aInboxPort(tracked, request);
            if (port === undefined) throw new A2aInboxToolError("a2a_inbox_unavailable");
            return port.invoke(operation, args, context);
          },
        });
        this.#hostOptions = { ...this.#hostOptions, hostCapabilities: [provider, artifactProvider, imagegenProvider, a2aInboxProvider, ...this.#hostCapabilityExtensions.map(extension => extension.provider)] };
      }
    }
  }
  // ------------------------------------------------------------------ step trace (debugging; see src/trace)

  /** One host-side step. Best effort: never throws and never changes what the task does. */
  /** The executor-facing self/skills ports answer only while the task is live and its caller may still use it. */
  async #selfUsable(tracked: Tracked): Promise<boolean> {
    return (await this.#executionTrusted(tracked.target)) && tracked.final === null && !tracked.retired && !tracked.waitingForInput && !this.#revoked(tracked) && this.#isUserEnabled(principalAccountId(tracked.authority));
  }
  /**
   * The account that confirms this run's approvals. Delegated runs (requester without an account) never create approvals, and
   * every other path has requester == principal, so the principal is the exact fallback and values stay unchanged.
   */
  #requesterUserId(tracked: Tracked): string { return requesterAccountId(tracked.authority) ?? principalAccountId(tracked.authority); }
  #workbenchDelegation(tracked: Tracked): TaskDelegation | null {
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    return request.source.provider === "workbench" ? tracked.teamEnvelope?.delegation ?? null : null;
  }
  /** The single place a delegated run learns what the owner's share lets travel with it; anything unverifiable is off. */
  #shareChoicesOf(request: PersonalAdmittedRequest, delegation: TaskDelegation): ShareChoices {
    // A consulted Agent answers from its own knowledge and read tools, exactly while the consent holds.
    const consult = consultPolicyOf(delegation);
    if (consult !== null) return this.#consentRevision(request, delegation) === null ? NO_SHARE_CHOICES : { knowledge: consult.knowledge, readTools: consult.readTools };
    try {
      const choices = this.#workbenchShareChoices?.(request, delegation);
      return choices === undefined ? NO_SHARE_CHOICES : { knowledge: choices.knowledge === true, readTools: choices.readTools === true };
    } catch { return NO_SHARE_CHOICES; }
  }
  /** The consent revision a consulted run still stands on; null for anything that does not verify (a failure counts as revoked). */
  #consentRevision(request: PersonalAdmittedRequest, delegation: TaskDelegation): number | null {
    try {
      const target = parseConsultConversation(request.source.conversationId);
      if (request.source.provider !== "workbench" || consultPolicyOf(delegation) === null || target === null || delegation.requester.subjectKind !== "account"
        || delegation.requester.subjectId !== target.requesterId || request.agent.ownerAccountId !== target.requesterId) return null;
      // The run stands on the share it was admitted under as well as on the consent: a changed or withdrawn share ends it.
      const current = this.#workbenchConsult?.revision(target.requesterId, target.lead, request.agent.agentId) ?? null;
      return current !== null && current === delegation.shareRevision ? current : null;
    } catch { return null; }
  }
  /** The one sentence a group-shared lead learns about the requester's own Agents, when the requester has agreed it may consult any. */
  #consultNote(tracked: Tracked, delegation: TaskDelegation): string {
    try {
      const surface = this.#surfaceOf(tracked);
      if (delegation.kind !== "account_share" || delegation.requester.subjectKind !== "account" || surface?.kind !== "shared" || surface.nested === true) return "";
      const agent = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).agent;
      return (this.#workbenchConsult?.count(delegation.requester.subjectId, { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }) ?? 0) > 0 ? CONSULT_LEAD_SENTENCE : "";
    } catch { return ""; }
  }
  /** The `关于你自己` section; a consulted run's also says what it is and that it is read-only. */
  #selfSection(tracked: Tracked): string {
    const base = tracked.groupMemory !== undefined
      ? { ...tracked.self!, groupMemory: true }
      : tracked.a2aMemory !== undefined
        ? { ...tracked.self!, a2aMemory: true }
        : tracked.self!;
    return selfContextSection(base) + (this.#consulted(tracked) ? `\n${CONSULT_SENTENCE}` : "");
  }
  /** Deny by default: a consulted or chat-only run carries only the dispatch keys its policy lists, whatever the ordinary run would have been given. */
  #restrictDispatch<T extends object>(delegation: TaskDelegation | null, chatOnly: boolean, lookups: boolean, input: T): T {
    const allowed = chatOnly ? (lookups ? LOOKUP_DISPATCH_KEYS : CHAT_ONLY_DISPATCH_KEYS) : consultPolicyOf(delegation)?.allowedDispatchKeys;
    if (allowed === undefined) return input;
    return Object.fromEntries(Object.entries(input).filter(([key]) => allowed.has(key))) as T;
  }
  /** Whether somebody other than the owner can cause this run (see {@link chatOnlySource}); fails closed when the request cannot be read. */
  #chatOnly(tracked: Tracked): boolean {
    try { return chatOnlySource(this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).source); } catch { return true; }
  }
  /** Whether this run is a requester's own Agent consulted by a shared lead: the read ceiling applies to it in every operation class. */
  #consulted(tracked: Tracked): boolean {
    try { return consultPolicyOf(this.#workbenchDelegation(tracked)) !== null; } catch { return false; }
  }
  /** Workbench consent must still hold after asynchronous preparation and before disclosing command output. */
  #workbenchCommandAuthorization(tracked: Tracked, signal: AbortSignal): (() => boolean) | undefined {
    if (this.#workbenchDelegation(tracked) === null) return undefined;
    return () => tracked.final === null && !tracked.retired && !tracked.waitingForInput && !this.#revoked(tracked)
      && this.#isUserEnabled(principalAccountId(tracked.authority)) && !signal.aborted
      && (tracked.deadlineAt === null || tracked.deadlineAt > Date.now());
  }
  #workbenchCommandRevoked(): NativeCliOutcome {
    return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: "personal_request_revoked" };
  }
  /** The single sentence that replaces the shared-Agent note in a delegated run's instructions. */
  #delegationSentence(userId: string, delegation: TaskDelegation, peers = false, publicRoom = false, lent: { knowledgeBases: number; mcpServers: readonly string[] } = { knowledgeBases: 0, mcpServers: [] }): string {
    if (consultPolicyOf(delegation) !== null) return CONSULT_SENTENCE;
    const account = this.#ownerDisplayName?.(userId) ?? userId;
    const requester = delegation.requester.displayName.trim() === "" ? `成员 ${delegation.requester.subjectId.slice(-4)}` : delegation.requester.displayName;
    if (delegation.requester.subjectKind === "account") return `本轮以共享 Agent 所有者 ${account} 的身份运行，发起人是 ${requester}。只可使用明确共享的账号与插件：${delegation.pluginIds.join("、") || "无"}。${lentSentence(lent)}${delegation.installationId.startsWith("wbroom:") ? `本轮是 Workbench 讨论群任务，结果面向本讨论群成员，返回本讨论群；不要引用单聊或其他群的历史。${peers ? "本讨论群里的其他 Agent 可以通过 agent_call 调用；群里的其他成员只会看到你最终的回答，子任务的过程不会出现在群里。" : ""}${publicRoom ? ROOM_MENTION_SENTENCE + (peers ? ROOM_CALL_SENTENCE : "") : ""}` : "结果只回到发起人的 Workbench 私有会话，不发送到群。"}不要要求发起人连接自己的账号来替代共享账号。共享能力不可用时说明实际原因。`;
    return `本轮以共享账号 ${account} 的身份运行，发起人是 ${requester}；只可使用共享插件 ${delegation.pluginIds.join("、")}；结果公开在本群。网页访问按本轮实际提供的联网工具执行，不因群成员未绑定账号而禁用。需要查阅 CI 日志时，先检查并使用已共享的 a1 能力和实际工具回执；不能仅凭链接格式断言无法读取。不要要求群成员注册、绑定个人账号或安装个人插件来使用本群已共享的能力。若共享能力不可用，明确说明共享账号未连接、未共享、权限不足或实际访问失败；无法确认时先检查，不猜测。`;
  }
  /** Operations this deployment can actually perform; the rest are reported as self_unavailable. */
  #implementedSelfOperations(tracked?: Tracked, ownerId?: string, source?: PersonalRequestSource): ReadonlySet<string> {
    if (tracked?.managedCloudChild === true) return new Set(["describe"]);
    const ops = new Set<string>(["describe", "twin_context", ...SCHEDULE_OPERATIONS, ...(this.#rehearsal ? [] : WATCH_OPERATIONS)]);
    const effectiveUserId = ownerId ?? (tracked ? principalAccountId(tracked.authority) : "");
    // Streaming 1:1 threads (Flybots / Agent API conversations and Workbench 1:1) run long work directly in-thread
    // with live progress + mid-run steering, so `run_in_background` is hidden to prevent contextless task splits.
    const isStreamingThread =
      (source !== undefined && (
        (effectiveUserId !== "" && apiConversationOf(source, effectiveUserId) !== null)
        || source.agentApi?.management === true
        || (source.provider === "workbench" && source.installation?.conversationKind !== "group")
      ))
      || tracked?.self?.scheduleThreadAvailable === true
      || (tracked?.self?.sourceProvider === "workbench" && tracked.installationRef?.conversationKind !== "group");
    if (isStreamingThread) ops.delete("run_in_background");
    if (!this.#rehearsal && (tracked !== undefined || ownerId !== undefined) && this.#ownerMessages?.available(tracked ? principalAccountId(tracked.authority) : ownerId!,tracked?.requestId)) ops.add("send_owner_message");
    if (this.#channelPublisher?.sendDingTalkMessage && this.#channelPublisher?.dingTalkMessageStatus && !this.#rehearsal) for (const op of DINGTALK_MESSAGE_OPERATIONS) ops.add(op);
    if (this.#updateAgent !== undefined) ops.add("update_config");
    if (this.#execution?.mcp !== undefined) for (const op of MCP_OPERATIONS) ops.add(op);
    if (this.#invokeAgentSkills !== undefined) for (const op of ["info", "list", "install", "enable"]) ops.add(`host_skills.${op}`);
    if (this.#admin !== null) for (const tool of [...chatControlTools(), ...chatOperatorTools()]) ops.add(chatOperationName(tool.name));
    // The run's own personal memory store was bound at start (feature on, not group-sourced, not delegated, not a dry run).
    if ((tracked?.personal !== undefined || tracked?.groupMemory !== undefined || tracked?.a2aMemory !== undefined) && tracked.sharedPlugins == null && !this.#rehearsal && this.personalMemoryService() !== null && !this.#mcpEntries.isGuest(principalAccountId(tracked.authority))) {
      for (const op of MEMORY_OPERATIONS) ops.add(op);
      if (tracked.groupMemory !== undefined && this.#groupShare !== null) ops.add("group_share");
    }
    if (tracked?.sharedPlugins != null) {
      ops.delete("update_config");
      for (const op of MCP_OPERATIONS) ops.delete(op);
      for (const op of WATCH_OPERATIONS) ops.delete(op);
    }
    if (tracked !== undefined ? this.#chatOnly(tracked) : source !== undefined && chatOnlySource(source)) for (const op of ops) if (!CHAT_ONLY_SELF_OPERATIONS.has(op)) ops.delete(op);
    return ops;
  }

  /** The task's correlation id: cached from admission/start, else read once from the stored source. Undefined for rows from before it existed. */
  #correlationOf(ids: TraceIds): string | undefined {
    if ("correlationId" in ids) return ids.correlationId;
    let found = this.#correlations.get(ids.requestId);
    if (found === undefined) {
      try { found = this.#store.readRequest(ids.userId, ids.requestId).source.correlationId ?? ""; } catch { return undefined; }
      this.#rememberCorrelation(ids.requestId, found);
    }
    return found === "" ? undefined : found;
  }
  #rememberCorrelation(requestId: string, correlationId: string): void {
    this.#correlations.set(requestId, correlationId);
    if (this.#correlations.size > 2_048) this.#correlations.delete(this.#correlations.keys().next().value!);
  }

  #note(ids: TraceIds, kind: string, title: string, detail?: Record<string, unknown>, level: TraceLevel = "info"): void {
    if (this.#traces === null) return;
    try {
      const bounded = boundTraceDetail(detail, this.#traceMasks);
      this.#traces.append(traceUserId(ids), ids.requestId, [{ at: Date.now(), origin: "host", kind, level, title, ...(bounded === undefined ? {} : { detail: bounded }) }], { correlationId: this.#correlationOf(ids) });
    } catch { /* best effort */ }
  }
  /** Steps another observer produced (the executor over the link, or the in-process projector). Re-bounded and masked by the store. */
  #noteSteps(ids: TraceIds, rawSteps: readonly TraceStepInput[]): void {
    const tracked = this.#tracked.get(ids.requestId);
    // First: nothing below (the failure and outcome observers, the trace store) sees the arguments of a call refused as `secret_detected`.
    const redactor = tracked?.secretCalls ?? new SecretCallRedactor();
    const steps = rawSteps.map(step => redactor.apply(step));
    for (const step of steps) {
      tracked?.modelFailures.observe(step.kind, step.detail);
      // The model's call step is observed too: it carries the arguments (host name, KB ref) the result packet lacks.
      if (tracked && (step.kind.startsWith("tool.") || step.kind === "model.tool.request.completed")) { try { tracked.outcomes.observeTraceStep(step); } catch { /* observation never affects the run */ } }
      // Runtime run.failed carries `code`; run.partial carries `reason`.
      const code = step.kind === "run.failed" ? step.detail?.code ?? step.detail?.reason : step.detail?.reason ?? step.detail?.code;
      if (tracked && (step.kind === "run.failed" || step.kind === "run.partial") && typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code)) tracked.diagnosticReason = code;
    }
    if (this.#traces === null || steps.length === 0) return;
    try { this.#traces.append(traceUserId(ids), ids.requestId, steps.map(step => ({ ...step, origin: step.origin === "runtime" ? "runtime" as const : "executor" as const })), { correlationId: this.#correlationOf(ids) }); } catch { /* best effort */ }
  }
  /** A caught failure as a step, so the reason survives the fixed `failed` status the views report. */
  #noteFailure(ids: TraceIds, kind: string, title: string, error: unknown, level: TraceLevel = "error"): string {
    const failure = traceFailure(error);
    this.#note(ids, kind, `${title}：${failure.code}`, { code: failure.code, ...(failure.message === undefined ? {} : { message: failure.message }) }, level);
    return failure.code;
  }
  #noteOperation(seen: { userId: string; requestId: string; actionId: string }, event: PersonalExecutionEvent | "started"): void {
    if (event === "started") { this.#note(seen, "operation.started", `个人操作开始 ${seen.actionId}`, { action: seen.actionId, ...(this.#rehearsal ? { rehearsal: true } : {}) }); return; }
    const kind = String((event as { kind?: unknown }).kind);
    if (kind === "progress") return;
    const payload = (event as { payload?: Record<string, unknown> }).payload ?? {};
    const code = typeof payload.error_code === "string" ? payload.error_code : undefined;
    this.#note(seen, `operation.${kind}`, `个人操作 ${seen.actionId}：${kind}${code ? `（${code}）` : ""}`,
      { action: seen.actionId, outcome: kind, ...(code === undefined ? {} : { error_code: code }), ...(payload.truncated === true ? { truncated: true } : {}) },
      kind === "completed" ? "info" : kind === "cancelled" ? "warn" : "error");
  }
  /** The parent port with every authority decision recorded on the task it belongs to. Decisions are unchanged. */
  #tracedPort(inner: PersonalExecutionPort): PersonalExecutionPort {
    const owner = (binding: { admissionRef?: unknown }): Tracked | undefined => {
      for (const tracked of this.#tracked.values()) if (tracked.ref !== null && tracked.ref === binding.admissionRef) return tracked;
      return undefined;
    };
    const revoked = (binding: { admissionRef?: unknown }) => {
      const tracked = owner(binding);
      return tracked !== undefined && this.#revoked(tracked);
    };
    const last = new WeakMap<Tracked, string>();
    // The executor holds an empty action policy for a chat-only run; the parent decides again from the admitted source.
    const chatOnly = (binding: unknown): boolean => { const tracked = owner(binding as { admissionRef?: unknown }); return tracked !== undefined && this.#chatOnly(tracked); };
    return {
      bindRun: (...args) => inner.bindRun(...args),
      execute: async function* (...args) {
        if (revoked(args[0])) { yield { kind: "failed", payload: { error_code: "personal_request_revoked" } } as PersonalExecutionEvent; return; }
        if (chatOnly(args[0])) { yield { kind: "failed", payload: { error_code: "personal_provider_unavailable" } } as PersonalExecutionEvent; return; }
        yield* inner.execute(...args);
      },
      authorize: async (...args) => {
        if (revoked(args[0])) return { status: "deny", code: "personal_request_revoked" };
        const decision = this.#actionImplemented(args[2].actionId) && !chatOnly(args[0]) ? await inner.authorize(...args) : { status: "deny" as const, code: "personal_provider_unavailable" };
        if (revoked(args[0])) return { status: "deny", code: "personal_request_revoked" };
        try {
          const [binding, , action, phase] = args;
          const tracked = owner(binding as { admissionRef?: unknown });
          if (tracked !== undefined) {
            const status = String((decision as { status?: unknown }).status);
            const why = status === "deny" ? String((decision as { code?: unknown }).code) : status === "wait" ? String((decision as { reason?: unknown }).reason) : "";
            // R4 scene D: an action of a provider the user has not connected. `personal_authority_changed` is how a run whose account
            // was not captured at admission is denied; the account check below keeps other authority changes from matching.
            if (phase === "pre" && ((status === "deny" && why === "personal_authority_changed") || (status === "wait" && why === "account"))) {
              try {
                const provider = catalogAction(action.actionId).provider;
                const userId = principalAccountId(tracked.authority);
                if (!this.accountConnected(userId, provider) || status === "wait") this.#noteNeedsProvider(tracked.requestId, userId, provider);
              } catch { /* an unknown action names no provider */ }
            }
            const key = `${action.actionId}:${phase}:${status}:${why}`;
            // The Runtime re-asks while it waits; one step per distinct answer is enough.
            if (last.get(tracked) !== key) {
              last.set(tracked, key);
              this.#note(tracked, `authorize.${status}`, status === "allow" ? `操作已放行 ${action.actionId}` : status === "wait" ? `操作等待${why === "approval" ? "你的确认" : "工作账号"} ${action.actionId}` : `操作被拒绝 ${action.actionId}：${why}`,
                { action: action.actionId, phase, decision: status, ...approvalClassOf(action.actionId), ...(why === "" ? {} : status === "deny" ? { code: why } : { reason: why }) }, status === "deny" ? "error" : status === "wait" ? "warn" : "info");
            }
          }
        } catch { /* best effort */ }
        return decision;
      },
    };
  }
  /** The owner's own step trace of one task, oldest first. NOT_FOUND for a task that is not the caller's. */
  async trace(userId: string, taskId: string, options: { after: number; limit: number }): Promise<PersonalTraceView> {
    userId = this.#historyOwner(userId, taskId);
    return guarded(() => {
      this.#store.readRequest(userId, taskId);
      let page: TracePage = { steps: [], nextAfter: options.after, hasMore: false, total: 0 };
      if (this.#traces !== null) { try { page = this.#traces.read(userId, taskId, options); } catch { fail("UNAVAILABLE"); } }
      return { taskId, steps: page.steps, nextAfter: page.nextAfter, hasMore: page.hasMore, total: page.total };
    });
  }

  #currentHostEnvironment(): HostEnvironmentInfo | undefined {
    return typeof this.#hostEnvironment === "function" ? this.#hostEnvironment() : this.#hostEnvironment;
  }
  #selfHostEnvironment(): SelfContextInput["hostEnvironment"] | undefined {
    const info = this.#currentHostEnvironment();
    if (info === undefined) return undefined;
    return { mode: info.mode, detectedTools: info.detectedTools.map(tool => ({ id: tool.id, cli: tool.cli })) };
  }
  #isHostEnvRun(tracked: Tracked, source: PersonalRequestSource, sharedScope: unknown = null): boolean {
    return tracked.managedCloudChild !== true && this.#currentHostEnvironment()?.mode === "host" && !this.#rehearsal && tracked.sharedPlugins === null && sharedScope === null && source.provider !== "digital_twin" && !chatOnlySource(source) && this.#workbenchDelegation(tracked) === null;
  }
  #hostEnvExtraPackages(captured: RunPluginSnapshot | null): StoredPluginPackage[] {
    const info = this.#currentHostEnvironment();
    if (info === undefined || info.mode !== "host" || info.detectedTools.length === 0) return [];
    const detectedIds = new Set(info.detectedTools.map(tool => tool.id));
    const capturedIds = new Set(captured?.entries.map(entry => entry.ref.pluginId) ?? []);
    return stageBuiltinPlugins(this.#store.plugins().platformRoot)
      .filter(pkg => detectedIds.has(pkg.definition.id) && !capturedIds.has(pkg.definition.id));
  }
  #toHostEnvSnapshotEntry(pkg: StoredPluginPackage): RunPluginEntry {
    return {
      ref: pkg.ref,
      dependencyBindingRef: null,
      installationGrantGeneration: 1,
      config: {},
      authentication: "none",
      skillDescriptions: Object.fromEntries(pkg.definition.skills.map(s => [`${pkg.definition.id}:${s.name}`, s.description])),
      accountGeneration: null,
      skillIds: pkg.definition.skills.map(s => `${pkg.definition.id}:${s.name}`),
      commandBindings: [],
      preparation: null,
    };
  }
  #runPluginSnapshot(tracked:Tracked):RunPluginSnapshot|null {
    if(tracked.sharedPlugins!==null)return null;
    const fact=tracked.pluginPreparation;
    const dbSnapshot=fact?this.#store.snapshots().prepared(tracked.requestId,fact.sessionId,fact.preparationId):this.#store.snapshots().get(tracked.requestId);
    const closed=tracked.final!==null||tracked.retired||this.#revoked(tracked);
    const entries:RunPluginEntry[]=[];
    if(dbSnapshot!==null) {
      const accounts=this.#store.accounts(principalAccountId(tracked.authority));
      for(const entry of dbSnapshot.entries) {
        try{this.#store.snapshots().assertGrant(tracked.requestId,entry.ref.pluginId);}catch{continue;}
        if(entry.authentication!=="none" && !accounts.some(a=>a.provider===entry.ref.pluginId&&a.state==="connected"&&a.generation===entry.accountGeneration))entry.accountGeneration=null;
        if(closed){entry.preparation=null;entry.commandBindings=[];}
        entries.push(entry);
      }
    }
    for(const hostEntry of tracked.hostEnvPlugins ?? []) {
      if(entries.some(e=>e.ref.pluginId===hostEntry.ref.pluginId))continue;
      entries.push(closed?{...hostEntry,preparation:null,commandBindings:[]}:{...hostEntry});
    }
    if(dbSnapshot===null && entries.length===0)return null;
    return {
      runId: dbSnapshot?.runId ?? tracked.requestId,
      initiatorUserId: dbSnapshot?.initiatorUserId ?? principalAccountId(tracked.authority),
      entries,
    };
  }
  #runPluginAwareness(tracked:Tracked):PluginAwareness {
    const snapshot=this.#runPluginSnapshot(tracked);
    return snapshot?pluginAwareness(snapshot,{canExecute:tracked.sharedPlugins===null && this.#currentHostEnvironment()?.mode !== "host" && this.#nativeBridgeRefusal(principalAccountId(tracked.authority),tracked.target)===null}):{plugins:[]};
  }
  #actionImplemented(actionId: string): boolean {
    return this.#rehearsal || this.#execution?.driver !== undefined || PRODUCTION_PERSONAL_ACTION_IDS.includes(actionId);
  }
  /** Readiness includes execution support; an account connection alone is insufficient. */
  #readiness(tracked: Tracked | undefined, actionId: string): { state: "unknown" | PersonalAccountView["state"]; capabilityReady: boolean; reason: string | null } {
    if (this.#shutdownStarted || !tracked || tracked.final !== null) return { state: "unknown", capabilityReady: false, reason: "personal_request_unknown" };
    // Rehearsal: no account is needed, and the model is told so (every tracked task here is a rehearsal task).
    if (this.#rehearsal) { catalogAction(actionId); return { state: "connected", capabilityReady: true, reason: null }; }
    const action = catalogAction(actionId);
    if (!this.#actionImplemented(actionId)) return { state: "unknown", capabilityReady: false, reason: "personal_provider_unavailable" };
    // R6-3: a plugin the group shares is usable through the sharer when the member has no connection of their own.
    if (tracked.sharedPlugins !== null) return this.#sharedAllows(tracked, actionId)
      ? { state: "connected", capabilityReady: true, reason: null }
      : { state: "unknown", capabilityReady: false, reason: "personal_shared_scope_required" };
    const owner = principalAccountId(tracked.authority);
    let slot: string;
    try {
      this.#store.assertRunActionGrant(owner,tracked.requestId,action.actionId);
      slot=this.#store.pluginCredentialProvider(owner,tracked.requestId,action.provider);
    } catch {return {state:"unknown",capabilityReady:false,reason:"personal_authority_changed"};}
    const account = this.#store.accounts(owner).find((a) => a.provider === slot);
    if (!account) return { state: "unknown", capabilityReady: false, reason: null };
    const capability = account.capabilities.find((c) => c.id === action.requiredCapability);
    return { state: account.state, capabilityReady: account.state === "connected" && capability?.ready === true,
      reason: capability?.reason ?? null };
  }
  #delegatedCommandInput(tracked: Tracked) {
    const layer = tracked.sharedPlugins!;
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    return { sender: {requestId:tracked.requestId, agent:request.agent, source:request.source, correlationId:tracked.correlationId,
      requester:requesterDetail(tracked.authority.requester) as unknown as Record<string,unknown>},
      layer:{installationId:layer.installationId,hostAccountId:layer.hostAccountId,sourceAccountId:layer.sourceAccountId,plugins:new Set(layer.plugins.keys())} };
  }
  #sharedCommandAvailable(tracked: Tracked): boolean {
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    if (request.source.provider === "digital_twin") return this.#twinAuthorityLive(request) && this.#nativeBridgeRefusal(principalAccountId(tracked.authority), tracked.target) === null;
    return this.#nativeCli !== null && this.#executor?.mode === "local" && tracked.target !== null && !tracked.target.dedicated;
  }
  async #runSharedCommand(tracked: Tracked, cli: string, argv: string[], context: {signal:AbortSignal;stdinBase64?:string}, prepared?: {bindingId:string;preparation:PluginPreparationFact}): Promise<NativeCliOutcome> {
    const layer = tracked.sharedPlugins;
    const refused = (): NativeCliOutcome => ({status:"failed",stdout:"",stderr:"本群仅使用配置的共享身份；该插件未获完整身份授权、授权已撤回或执行入口不可用。",returncode:null,truncated:false,reason:"personal_shared_scope_required"});
    const callerLive = () => tracked.final===null && !tracked.retired && !this.#revoked(tracked)
      && this.#isUserEnabled(principalAccountId(tracked.authority)) && !context.signal.aborted
      && (tracked.deadlineAt===null || tracked.deadlineAt>Date.now()) && this.#sharedCommandAvailable(tracked);
    if (layer === null || this.#delegated === null || !callerLive()) return refused();
    let source: Awaited<ReturnType<DelegatedActionBroker["commandScope"]>>;
    try { source = await this.#delegated.commandScope(this.#delegatedCommandInput(tracked)); } catch { return refused(); }
    const snapshot = this.#store.snapshots().get(source.requestId);
    const entry = snapshot?.entries.find(e=>e.commandBindings.some(b=>b.alias===cli && (prepared===undefined || b.id===prepared.bindingId)));
    const authorize = () => entry !== undefined && callerLive() && layer.check(entry.ref.pluginId,"high").ok;
    if (!authorize()) return refused();
    const cancellation = new AbortController();
    const timer = setInterval(()=>{if(!authorize())cancellation.abort();},100); timer.unref?.();
    const started = Date.now();
    this.#note(tracked,"native_cli.started",`使用群共享身份执行 ${cli}`,{cli,identity:"shared",principal_account_id:source.userId,argument_count:argv.length});
    try {
      const result = await this.#nativeCli!.execute({userId:source.userId,cli,argv,...(context.stdinBase64===undefined?{}:{stdinBase64:context.stdinBase64}),
        ...(prepared===undefined?{}:{bindingId:prepared.bindingId,preparation:prepared.preparation}),
        signal:AbortSignal.any([context.signal,cancellation.signal]),deadlineAt:tracked.deadlineAt,
        runTag:tracked.runRef??tracked.requestId,runScope:source.runScope,authorize});
      this.#observeCliOutcome(tracked, cli, argv, result);
      // Revocation also fences disclosure: a fast process can finish before the polling abort.
      if (!authorize()) {
        this.#note(tracked,"native_cli.finished",`群共享身份 ${cli} 执行结束后授权已失效，输出不再交付`,{cli,identity:"shared",principal_account_id:source.userId,status:"revoked",reason:"personal_shared_scope_required",elapsed_ms:Date.now()-started},"warn");
        layer.audit({correlationId:tracked.correlationId,runRef:tracked.requestId,installationId:layer.installationId,pluginId:entry!.ref.pluginId,actionId:"plugin.command",level:"high",outcome:"revoked",principalAccountId:source.userId,requesterSubjectId:requesterDetail(tracked.authority.requester).subject_id});
        return refused();
      }
      this.#note(tracked,"native_cli.finished",`群共享身份 ${cli} 执行${result.status==="completed"?"完成":"未完成"}`,{cli,identity:"shared",principal_account_id:source.userId,status:result.status,exit_code:result.returncode,reason:result.reason,elapsed_ms:Date.now()-started},result.status==="completed"?"info":"warn");
      layer.audit({correlationId:tracked.correlationId,runRef:tracked.requestId,installationId:layer.installationId,pluginId:entry!.ref.pluginId,actionId:"plugin.command",level:"high",outcome:result.status,principalAccountId:source.userId,requesterSubjectId:requesterDetail(tracked.authority.requester).subject_id});
      return result;
    } finally { clearInterval(timer); }
  }

  /**
   * Callbacks for `startExecutorLinkServer`. Null unless the service runs tasks through the executor link.
   * `runRef` values come from the link server only; the service maps them to its own task records.
   */
  executorCallbacks(): PersonalExecutorCallbacks | null {
    if (this.#executor === null || this.#parentPort === null) return null;
    return {
      parentPort: this.#parentPort,
      endRun: (admissionRef) => { if (!this.#shutdownStarted) this.#runs!.end(admissionRef); },
      readiness: async ({ runRef }, actionId) => {
        let tracked = this.#byRunRef.get(runRef);
        // The link can ask before the dispatch call that minted the runRef has returned to this service.
        if (!tracked) {
          await Promise.allSettled([...this.#tracked.values()].map((t) => t.dispatching));
          tracked = this.#byRunRef.get(runRef);
        }
        return this.#readiness(tracked, actionId);
      },
      onRunDropped: (runRef) => {
        if (this.#shutdownStarted) return;
        // The session died with the run: nothing will answer it. A run that never finished dispatching is failed by its dispatch call.
        const tracked = this.#byRunRef.get(runRef);
        if (tracked && tracked.final === null) void this.#finish(tracked, "failed", "executor_disconnected");
      },
      nativeCli: ({ runRef }, cli, argv, ctx) => this.#trackCallback(async () => {
        let tracked = this.#byRunRef.get(runRef);
        if (!tracked) {
          if (this.#releasedRunRefs.has(runRef)) throw new Error("native_cli_run_unknown");
          await Promise.allSettled([...this.#tracked.values()].map((t) => t.dispatching));
          tracked = this.#byRunRef.get(runRef);
        }
        if (this.#shutdownStarted) throw new Error("personal_tools_unavailable");
        if (!tracked) throw new Error("personal_binding_invalid");
        if (this.#revoked(tracked)) throw new Error("personal_request_revoked");
        // The execution already ended: refuse instead of letting a stale shell child reach the host.
        if (tracked.final !== null) throw new Error("native_cli_run_unknown");
        if (tracked.dryRun === true) {
          this.#recordDryRunBlocked(tracked, {
            tool: `plugin.${cli}`,
            category: "plugin",
            args_summary: summarizeDryRunArgs({ argv }),
            reason: "dry_run_blocked",
          });
          return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: "dry_run_blocked" };
        }
        if (tracked.sharedPlugins !== null) return this.#runSharedCommand(tracked,cli,argv,ctx);
        // Shell children share an executor UID. This bridge is deliberately single-user;
        // cwd/runRef is routing metadata, not an isolation boundary between people.
        const refusal = this.#nativeBridgeRefusal(principalAccountId(tracked.authority), tracked.target);
        if (refusal !== null) {
          return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: refusal === "native_cli_unconfigured" ? "plugin_command_refused" : refusal };
        }
        const started = Date.now();
        this.#note(tracked, "native_cli.started", `执行 ${cli} 原生命令`, { cli, argument_count: argv.length });
        const authorize = this.#workbenchCommandAuthorization(tracked, ctx.signal);
        const result = await this.#nativeCli!.execute({ ...(authorize === undefined ? {} : { authorize }), userId: principalAccountId(tracked.authority), cli, argv, ...(ctx.stdinBase64===undefined?{}:{stdinBase64:ctx.stdinBase64}),
          signal: ctx.signal, deadlineAt: tracked.deadlineAt, runTag: runRef, runScope: {runtimeClaim:tracked.claim,connection:tracked.connection} });
        this.#observeCliOutcome(tracked, cli, argv, result);
        if(tracked.final!==null)this.#retryCleanup(tracked);
        if (authorize !== undefined && !authorize()) return this.#workbenchCommandRevoked();
        this.#note(tracked, "native_cli.finished", `${cli} 原生命令${result.status === "completed" ? "完成" : "未完成"}`, { cli, status: result.status, exit_code: result.returncode, reason: result.reason, elapsed_ms: Date.now() - started, stdout_bytes: Buffer.byteLength(result.stdout), stderr_bytes: Buffer.byteLength(result.stderr) }, result.status === "completed" ? "info" : "error");
        return result;
      }),
      dwsGate: ({ runRef }, argv, ctx) => this.#trackCallback(async () => {
        let tracked = this.#byRunRef.get(runRef);
        if (!tracked) {
          if (this.#releasedRunRefs.has(runRef)) throw new Error("native_cli_run_unknown");
          await Promise.allSettled([...this.#tracked.values()].map((t) => t.dispatching));
          tracked = this.#byRunRef.get(runRef);
        }
        if (this.#shutdownStarted) throw new Error("personal_tools_unavailable");
        if (!tracked) throw new Error("personal_binding_invalid");
        if (this.#revoked(tracked)) throw new Error("personal_request_revoked");
        if (tracked.final !== null) throw new Error("native_cli_run_unknown");
        if (tracked.dryRun === true) {
          this.#recordDryRunBlocked(tracked, {
            tool: "dws",
            category: "plugin",
            args_summary: summarizeDryRunArgs({ argv }),
            reason: "dry_run_blocked",
          });
          return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: "dry_run_blocked" };
        }
        if (this.#currentHostEnvironment()?.mode !== "host" || this.#executor?.mode !== "local" || tracked.target?.dedicated) {
          return { status: "failed", stdout: "", stderr: "[VoxLoom DWS 门禁] 当前运行模式不支持宿主原生 dws 门禁。\n", returncode: 126, truncated: false, reason: "dws_gate_unavailable" };
        }
        const userId = principalAccountId(tracked.authority);
        if (!this.#nativeCliMultiUser && this.#ownerPin() !== userId) {
          return { status: "failed", stdout: "", stderr: "[VoxLoom DWS 门禁] 仅单用户本机模式允许通过原生 dws 门禁。\n", returncode: 126, truncated: false, reason: "native_cli_requires_single_user_local_mode" };
        }
        const storedRequest = this.#store.readRequest(userId, tracked.requestId);
        const isDigitalTwin = storedRequest.source.provider === "digital_twin";
        const classification = classifyDwsCommand(argv);

        // Digital twin runs: strictly READ-ONLY via dws. Outbound replies MUST go through twin_drafts approval gate.
        if (isDigitalTwin && classification.tier !== "read") {
          this.#note(tracked, "dws_gate.blocked", `已拦截数字分身的 dws 外部发送/写操作：dws ${classification.toolName}`, {
            tier: classification.tier, tool: classification.toolName, reason: classification.reason, source: "digital_twin",
          }, "warn");
          return {
            status: "failed",
            stdout: "",
            stderr: `[VoxLoom DWS 门禁已拦截] 数字分身运行中禁止直接通过 dws 执行发送消息或写操作（命令：dws ${classification.toolName}）。如需回复当前钉钉群，请直接输出最终回复内容，系统将按群策略进入数字分身审批门禁交由主人确认后发出。\n`,
            returncode: 126,
            truncated: false,
            reason: "dws_gate_twin_blocked",
          };
        }

        // Interactive / routine / group runs: gate outbound sends and escape hatches (e.g. `dws api`, auth/config mutations, unknown commands)
        // behind an explicit Flybots owner approval card (`level: "high"`, `reason: "external_send"`, no standing approval bypass).
        if (!isDigitalTwin && (classification.tier === "outbound_send" || classification.tier === "escape_hatch")) {
          const argsSummary = formatDwsApprovalSummary(argv, classification);
          this.#note(tracked, "dws_gate.approval_requested", `等待主人确认 DWS 外部发送/高风险操作：dws ${classification.toolName}`, {
            tier: classification.tier, tool: classification.toolName, reason: classification.reason,
          }, "warn");
          const outcome = await this.#confirmMcpTool({
            runRef: tracked.requestId,
            serverId: "dws",
            tool: classification.toolName,
            argsSummary,
            level: "high",
            reason: "external_send",
            signal: ctx.signal,
          });
          if (outcome !== "approved") {
            this.#note(tracked, "dws_gate.denied", outcome === "rejected" ? "主人拒绝了该 DWS 外部发送命令" : "等待主人确认该 DWS 命令已超时", {
              tier: classification.tier, tool: classification.toolName, outcome,
            }, "warn");
            return {
              status: "failed",
              stdout: "",
              stderr: outcome === "rejected"
                ? `[VoxLoom DWS 门禁已拦截] 主人已拒绝执行该外部发送/高风险命令（dws ${classification.toolName}），未发送任何内容。\n`
                : `[VoxLoom DWS 门禁已拦截] 等待主人确认超时（dws ${classification.toolName}），命令未执行。\n`,
              returncode: 126,
              truncated: false,
              reason: outcome === "rejected" ? "dws_gate_rejected" : "dws_gate_expired",
            };
          }
          if (tracked.final !== null || tracked.retired || this.#revoked(tracked)) {
            return { status: "cancelled", stdout: "", stderr: "", returncode: null, truncated: false, reason: "dws_gate_cancelled" };
          }
          this.#note(tracked, "dws_gate.approved", `主人已批准执行 DWS 命令：dws ${classification.toolName}`, {
            tier: classification.tier, tool: classification.toolName,
          }, "info");
        }

        const started = Date.now();
        this.#note(tracked, "dws_gate.started", `通过本机原生 dws 执行：dws ${classification.toolName}`, {
          tier: classification.tier, tool: classification.toolName, argument_count: argv.length,
        });
        const result = await executeHostDwsBinary({
          argv,
          ...(ctx.stdinBase64 === undefined ? {} : { stdinBase64: ctx.stdinBase64 }),
          signal: ctx.signal,
          deadlineAt: tracked.deadlineAt,
          env: this.#dwsGateHostEnv ?? process.env,
          ...(this.#dwsGateBinaryOverride === undefined ? {} : { binaryOverride: this.#dwsGateBinaryOverride }),
        });
        this.#note(tracked, "dws_gate.finished", `dws ${classification.toolName} 执行${result.status === "completed" ? "完成" : "未完成"}`, {
          tier: classification.tier, tool: classification.toolName, status: result.status, exit_code: result.returncode, reason: result.reason, elapsed_ms: Date.now() - started,
        }, result.status === "completed" ? "info" : "warn");
        return result;
      }),
    };
  }
  /** Passed to RuntimeHost.start. Null when personal execution is not configured. */
  hostOptions(): PersonalHostOptions | null { return this.#hostOptions; }
  ownerMessageReceipt(userId: string, requestId: string, key: string): import("./owner-message.ts").Receipt | null {
    return this.#ownerMessages?.receipt(userId, requestId, key) ?? null;
  }
  #acpHostEnv(): HostAcpLookupOptions {
    return {
      enabled: this.#currentHostEnvironment()?.mode === "host" && this.#executor?.mode === "local",
      ...(this.#dwsGateHostEnv === undefined ? {} : { env: this.#dwsGateHostEnv }),
    };
  }
  /** G4: whether the model the owner's Agent is configured with takes images (a group turn or a run gives it images only when it does). */
  agentTakesImages(owner: string, ref: { ownerAccountId: string; agentId: string }): boolean {
    if (this.#execution === null) return false;
    const agent = (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, revision: 0 });
    return agent !== null && agent !== undefined && agent.enabled && agent.kind === "local" && modelTakesImages(this.#execution.paths, owner, agent.modelId, this.#acpHostEnv());
  }
  twinMonitorModel(owner: string, agentId: string): MonitorModelResolution | null {
    if (this.#execution === null) return null;
    const agent = (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ownerAccountId: owner, agentId, revision: 0 });
    if (!agent?.enabled || agent.kind !== "local") return null;
    return { agentId: agent.agentId, modelId: agent.modelId, agentRevision: agent.revision, ...(agent.thinkingEffort === null ? {} : { thinkingEffort: agent.thinkingEffort }) };
  }
  /** Assembles, but does not start, the personal twin against this service's existing store. */
  createTwinHost(agents: { list(owner: string): Array<{ ownerAccountId: string; agentId: string; revision: number; kind?: string }>; knowledge?(owner: string, ref: { ownerAccountId: string; agentId: string }): readonly string[] | null }, paths: VoxLoomPaths, mcp: Pick<McpMountHost, "list" | "tools">, platformKnowledge: readonly { id: string; name: string }[] = [], monitor?: { complete: (input: MonitorCompletionInput) => Promise<string> }): TwinHost {
    if (this.#rehearsal) fail("UNAVAILABLE");
    const host = this.#twinHost ??= new TwinHost(this.#store, this, agents, new TwinResourceAuthority(this.#store, paths, mcp), platformKnowledge, monitor);
    this.#store.setTwinKnowledgePreparer((owner, twinId, groupId, expected) => this.#prepareTwinKnowledgeFingerprint(owner, twinId, groupId, expected));
    return host;
  }
  /** One-DWS-command-per-call runner for the DingTalk knowledge-base import; null when DWS is not part of this service (rehearsal). */
  dwsExport(): DwsExportRunner | null { return this.#dwsExport; }
  /** Stops every in-flight provider process and waits for positive closure. Call before {@link close}. */
  async drain(): Promise<void> { await Promise.all([this.#dws?.drain(), ...[...this.#nativeAccounts.values()].map(account => account.drain())]);
    await this.#nativeCli?.reconcile();for(const tracked of this.#tracked.values())if(tracked.final!==null)this.#retryCleanup(tracked);
    await Promise.allSettled([...this.#finalizers]);
    await Promise.allSettled([...this.#drains.values()]);
  }
  /** Fence new executions and join every accepted producer and terminal operation before closing storage. */
  shutdown(): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#shutdownStarted = true;
    return this.#shutdownPromise = (async () => {
      await Promise.allSettled((this.#managedCloud?.openParents() ?? []).map(parent => this.#finishManagedParent(parent, "failed", "service_stopped")));
      await Promise.allSettled([...this.#managedEvents.values()]);
      await this.drain().catch(() => {});
      // A task parked with its round closed has nothing running: stopping must not end it (its Runtime run waits for the owner).
      await Promise.allSettled([...this.#tracked.values()].filter(tracked => !(tracked.roundClosed && tracked.final === null && !tracked.retired)).map(tracked => tracked.finishing ?? this.#finish(tracked, "failed", "service_stopped")));
      while (this.#executionWork.size || this.#finalizers.size || this.#terminalFollowups.size || this.#callbackWork.size) {
        await Promise.allSettled([...this.#executionWork, ...this.#finalizers, ...this.#terminalFollowups, ...this.#callbackWork]);
      }
      await Promise.allSettled([...this.#drains.values()]);
      await this.#ownerMessages?.shutdown();
    })();
  }
  /** Runs one reconciliation of unsettled remote calls now (the constructor already starts one); tests and operators. */
  async reconcileRemoteCalls(): Promise<{ checked: number; settled: number; resubscribed: number; failed: number }> {
    await this.#a2aDirectRunner?.reconcile().catch(() => undefined);
    return this.#a2a === null ? { checked: 0, settled: 0, resubscribed: 0, failed: 0 } : await this.#a2a.reconcile({ signal: AbortSignal.timeout(RECONCILE_BOUND_MS) });
  }

  close(): void {
    if (this.#ownsMemoryRetrievalWorker) {
      this.#memoryRetrievalWorker?.close();
      this.#memoryRetrievalWorker = null;
    }
    this.#a2a?.close();
    this.#a2aDirectRunner?.close();
    try { this.#a2aDirect?.close(); } catch { /* ignore */ }
    if (this.#pruneTimer !== null) { clearInterval(this.#pruneTimer); this.#pruneTimer = null; }
    if (this.#wakeTimer !== null) { clearInterval(this.#wakeTimer); this.#wakeTimer = null; }
    this.#ownerMessages?.close();
    for (const controller of this.#managedStops.values()) controller.abort();
    this.#managedCloud?.close();
    this.#mcpEntries.close();
    this.#store.close();
  }
  /**
   * Executor-mode gate: requires a live session and explicit local trust or a passed isolated boundary report.
   * Always "open" for in-process test mode and when no execution is wired (those have their own semantics).
   * Rehearsal: a live session is still required (ordinary Agent work runs in the executor) but the boundary report is not;
   * whether execution is trusted then only decides the capabilities (see {@link #executionTrusted}).
   */
  async #gate(target: ExecTarget | "required" | null): Promise<"open" | typeof PERSONAL_EXECUTOR_UNAVAILABLE | typeof PERSONAL_BOUNDARY_UNVERIFIED | typeof PERSONAL_DEDICATED_EXECUTOR_REQUIRED> {
    if (this.#executor === null) return "open";
    if (target === "required") return PERSONAL_DEDICATED_EXECUTOR_REQUIRED;
    if (target === null || !this.#executorReady(target)) return PERSONAL_EXECUTOR_UNAVAILABLE;
    if (this.#rehearsal) return "open";
    return (await this.#executionTrusted(target)) ? "open" : PERSONAL_BOUNDARY_UNVERIFIED;
  }
  /**
   * The executor can take a run now: connected and, under `voxloom up`, holding the current model configuration (or unable to be replaced
   * now because work holds it). A replacement that is about to happen counts as not ready, so the admission waits for it instead of landing
   * on the old executor, which would refuse a model it did not read.
   */
  #executorReady(target: ExecTarget): boolean {
    let live = false;
    try { live = target.link()?.isLive() === true; } catch { live = false; }
    if (!live) return false;
    const models = this.#executor?.models;
    if (models === undefined || target.dedicated || this.#executor?.mode !== "local") return true;
    try { return models.admits(); } catch { return true; }
  }
  async #executionTrusted(target: ExecTarget | "required" | null): Promise<boolean> {
    if (target === null || target === "required") return false;
    if (!target.dedicated && this.#executor?.mode === "local") return true;
    try { return (await target.boundaryVerified()) === true; } catch { return false; }
  }
  #admissionFacts(userId: string): { isolation_mode: string; task_permission: string } {
    let facts: { isolationMode: string; taskPermission: string } = { isolationMode: "shared_host", taskPermission: "default" };
    try { facts = this.#admissionFactsOf?.(userId) ?? facts; } catch { /* the trace never blocks a start */ }
    return { isolation_mode: facts.isolationMode, task_permission: facts.taskPermission };
  }
  /** Selection rule: the user's dedicated executor if configured; else the shared one unless dedicated executors are required. */
  #target(userId: string): ExecTarget | "required" | null {
    const executor = this.#executor;
    if (executor === null) return null;
    let dedicated: ReturnType<NonNullable<typeof executor.dedicated>> = null;
    try { dedicated = executor.dedicated?.(userId) ?? null; } catch { dedicated = null; }
    if (dedicated !== null) return { link: dedicated.link, boundaryVerified: dedicated.boundaryVerified, dedicated: true };
    let required = false;
    try { required = executor.requireDedicated?.() === true; } catch { required = true; }
    if (required) return "required";
    return { link: executor.link, boundaryVerified: executor.boundaryVerified ?? boundaryNotVerified, dedicated: false };
  }
  /** Narrow read for admission policy: which executor this user would run in right now. */
  async executorIsolation(userId: string): Promise<{ dedicated: boolean; live: boolean; boundaryVerified: boolean }> {
    const target = this.#target(userId);
    if (target === null || target === "required") return { dedicated: false, live: false, boundaryVerified: false };
    let live = false;
    try { live = target.link()?.isLive() === true; } catch { live = false; }
    return { dedicated: target.dedicated, live, boundaryVerified: this.#executor?.mode === "local" && !target.dedicated ? false : await this.#executionTrusted(target) };
  }
  /**
   * The native CLI bridge serves only the captured shared local target and a configured host.
   * Shared multi-user deployment must be explicitly enabled by the trusted parent; otherwise the caller is pinned.
   * A dedicated target never gets access to the parent's native credentials, even when the fallback mode is local.
   * The same check controls dispatch guidance, legacy wrapper policy and every later native call.
   */
  #nativeBridgeRefusal(userId: string, target: ExecTarget | null): "native_cli_requires_single_user_local_mode" | "native_cli_unconfigured" | null {
    if (target === null || target.dedicated || this.#executor?.mode !== "local" || (!this.#nativeCliMultiUser && this.#ownerPin() !== userId)) {
      return "native_cli_requires_single_user_local_mode";
    }
    return this.#nativeCli === null ? "native_cli_unconfigured" : null;
  }
  #twinHostAllowed(owner: string, group: import("./digital-twin/model.ts").TwinGroup, target: ExecTarget | "required" | null): boolean {
    try {
      const soleOwner = this.#twinSoleOwner?.() ?? null;
      const bridgeOwner = this.#nativeCliOwner === this.#twinSoleOwner ? soleOwner : this.#ownerPin();
      if (this.#executor?.dedicated?.(owner) != null || (!this.#nativeCliMultiUser && bridgeOwner !== owner)) return false;
      return target !== null && target !== "required" && this.#execution !== null && allowsTrustedTwinHostExecution({
        owner, soleOwner, explicitOwner: typeof this.#nativeCliOwner === "string" ? this.#nativeCliOwner : null, multiUser: this.#nativeCliMultiUser,
        authorized: group.hostExecutionAuthorized, uid: typeof process.getuid === "function" ? process.getuid() : null, euid: typeof process.geteuid === "function" ? process.geteuid() : null,
        executorMode: this.#executor?.mode ?? null, dedicated: target.dedicated, inProcess: this.#inProcess !== null, rehearsal: this.#rehearsal,
      });
    } catch { return false; }
  }
  #twinTargetReady(owner: string, group: import("./digital-twin/model.ts").TwinGroup, target: ExecTarget | "required" | null): boolean {
    try { return this.#twinHostAllowed(owner, group, target) && target !== null && target !== "required" && target.link()?.isLive() === true; }
    catch { return false; }
  }
  #ownerPin(): string | null {
    const pin = this.#nativeCliOwner;
    return typeof pin === "function" ? pin() : pin;
  }
  #withRuntime(account: PersonalAccountView): PersonalAccountView {
    const native = this.#nativeAccounts.get(account.provider);
    if (native) return { ...account, runtime: native.runtimeView() };
    return account.provider === "dws" && this.#dws ? { ...account, runtime: this.#dws.runtimeView() } : account;
  }
  pluginBootstrapStatus(): BuiltinBootstrapResult[] { return this.#pluginBootstrap.map(result => ({ ...result })); }
  /** Marketplace and legacy URLs share this store and the existing provider-neutral account hosts. */
  plugins(): PersonalPluginHttpService { return this.#plugins; }
  async #pluginExecutionSupport(userId: string): Promise<{ supported: boolean; reason: string | null }> {
    const unavailable = (reason: string) => ({ supported: false, reason });
    const target = this.#target(userId);
    if (target === "required") return unavailable(PERSONAL_DEDICATED_EXECUTOR_REQUIRED);
    if (target === null) return unavailable(PERSONAL_EXECUTOR_UNAVAILABLE);
    const gate = await this.#gate(target);
    if (gate !== "open") return unavailable(gate);
    const refusal = this.#nativeBridgeRefusal(userId, target);
    if (refusal !== null) return unavailable(refusal);
    const link = target.link();
    if (link?.pluginSupport === undefined || link.probePluginSupport === undefined) return unavailable("plugin_protocol_unsupported");
    try {
      if (link.pluginSupport() === null) await link.probePluginSupport();
    } catch { return unavailable("plugin_support_unavailable"); }
    // Negotiation belongs to a live authenticated connection. A replacement target/session must prove its own support.
    const currentTarget = this.#target(userId);
    if (currentTarget === "required") return unavailable(PERSONAL_DEDICATED_EXECUTOR_REQUIRED);
    if (currentTarget === null) return unavailable(PERSONAL_EXECUTOR_UNAVAILABLE);
    const currentGate = await this.#gate(currentTarget);
    if (currentGate !== "open") return unavailable(currentGate);
    const currentRefusal = this.#nativeBridgeRefusal(userId, currentTarget);
    if (currentRefusal !== null) return unavailable(currentRefusal);
    const supported = currentTarget.link()?.pluginSupport?.() ?? null;
    return supported === true ? { supported: true, reason: null }
      : unavailable(supported === false ? "plugin_protocol_unsupported" : "plugin_support_pending");
  }
  async accounts(userId: string): Promise<PersonalAccountView[]> {
    const accounts = this.#store.accounts(userId).filter(account => account.provider === "a1" || account.provider === "github" || account.provider === "dws")
      .map((account) => this.#withRuntime(account))
      .map((account) => this.#rehearsal ? { ...account, rehearsal: true as const } : account);
    const gate = await this.#gate(this.#target(userId));
    if (gate === "open") return accounts;
    const reason = gate;
    return accounts.map((account) => ({ ...account, capabilities: account.capabilities.map((c) => (c.ready ? { ...c, ready: false, reason } : c)) }));
  }
  #unavailable(userId: string): never { this.#store.accounts(userId); return fail("UNAVAILABLE"); }
  #lifecycle(userId: string, provider: PersonalProvider): DwsAccountLifecycle | NativeAccountLifecycle {
    const native = this.#nativeAccounts.get(provider); if (native) return native;
    if (provider !== "dws") return fail("NOT_FOUND");
    if (this.#dws === null) return this.#unavailable(userId);
    return this.#dws;
  }
  async authorize(userId: string, provider: PersonalProvider): Promise<PersonalAuthSessionView> {
    const lifecycle = guarded(() => this.#lifecycle(userId, provider));
    const view = await this.#plugins.authorize(userId, provider).catch(wrapUnexpected);
    return guarded(() => lifecycle.authSession(userId, view.sessionId));
  }
  async check(userId: string, provider: PersonalProvider): Promise<PersonalAccountView> {
    guarded(() => this.#lifecycle(userId, provider));
    return this.#withRuntime(await this.#plugins.check(userId, provider).catch(wrapUnexpected));
  }
  async revoke(userId: string, provider: PersonalProvider): Promise<PersonalAccountView> {
    guarded(() => this.#lifecycle(userId, provider));
    return this.#withRuntime(await this.#plugins.revoke(userId, provider).catch(wrapUnexpected));
  }
  /** Resolve the owner-bound session before selecting its native provider lifecycle. */
  async authSession(userId: string, sessionId: string): Promise<PersonalAuthSessionView> {
    const view = await this.#plugins.authSession(userId, sessionId).catch(wrapUnexpected);
    return guarded(() => this.#lifecycle(userId, view.pluginId).authSession(userId, sessionId));
  }
  async callback(userId: string, sessionId: string, callbackUrl: string): Promise<PersonalAuthSessionView> {
    const provider = this.#store.readAuthSession(userId, sessionId).provider;
    guarded(() => this.#lifecycle(userId, provider));
    const native = this.#nativeAccounts.get(provider); if (!native) return this.#unavailable(userId);
    return native.callback(userId, sessionId, callbackUrl).catch(wrapUnexpected);
  }
  async cancelAuth(userId: string, sessionId: string): Promise<void> {
    guarded(() => this.#lifecycle(userId, this.#store.readAuthSession(userId, sessionId).provider));
    await this.#plugins.cancelAuth(userId, sessionId).catch(wrapUnexpected);
  }

  /** Publish (or revise) one Agent's MCP entry. The owner must hold every declared plugin/MCP capability now. */
  async publishMcpEntry(userId: string, input: McpEntryInput): Promise<McpEntryView> {
    guarded(() => this.#store.accounts(userId));
    let parsed: McpEntryDeclaration;
    try { parsed = mcpEntryInputSchema.parse(input); }
    catch { throw new PersonalControlError("INVALID_INPUT", "The MCP entry declaration is invalid."); }
    if (parsed.anonymousExecution && parsed.audience !== "public") {
      throw new PersonalControlError("INVALID_INPUT", "Anonymous execution requires a public audience.");
    }
    const agent = this.#execution === null ? null : (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ownerAccountId: userId, agentId: parsed.agentId, revision: 0 });
    if (agent === null || !agent.enabled || agent.kind !== "local" || agent.revision !== parsed.agentRevision) {
      throw new PersonalControlError("CONFLICT", "The Agent is not owned, enabled or at the expected revision.");
    }
    // A KB reference is not an entitlement. The entry must declare exactly the Agent's KB references so a caller
    // never receives an unreviewed KB, and the task lease is issued under the publisher rather than the caller.
    const declaredKnowledge = [...new Set(parsed.knowledge)].sort();
    const agentKnowledge = [...new Set(agent.knowloomKbs)].sort();
    if (declaredKnowledge.length !== agentKnowledge.length || declaredKnowledge.some((ref, index) => ref !== agentKnowledge[index])) {
      throw new PersonalControlError("INVALID_INPUT", "The entry's knowledge references must match the Agent's knowledge bases.");
    }
    for (const item of parsed.capabilities.plugins) {
      let installed = false;
      try { installed = this.#store.installations().get(userId, item.pluginId).installed; } catch { installed = false; }
      const active = this.#store.plugins().active(item.pluginId);
      if (!installed || !active?.enabled) throw new PersonalControlError("INVALID_INPUT", `Plugin ${item.pluginId} is not installed and active.`);
      // An authenticated plugin must have a connected account now; publication is not a promise about a future login.
      try {
        const definition = active.version !== null && active.digest !== null
          ? this.#store.plugins().version({ pluginId: item.pluginId, version: active.version, digest: active.digest }).pkg.definition
          : null;
        if (definition?.auth) {
          const account = this.#store.accounts(userId).find(row => row.provider === item.pluginId);
          if (account?.state !== "connected") throw new PersonalControlError("INVALID_INPUT", `Plugin ${item.pluginId} has no connected account.`);
        }
      } catch (error) {
        if (error instanceof PersonalControlError) throw error;
        throw new PersonalControlError("INVALID_INPUT", `Plugin ${item.pluginId} readiness could not be verified.`);
      }
    }
    const paths = this.#execution?.paths ?? null;
    const host = this.#execution?.mcp ?? null;
    for (const server of parsed.capabilities.mcp) {
      if (paths === null || host === null) throw new PersonalControlError("UNAVAILABLE", "MCP capabilities are unavailable.");
      const config = readSettings(prepareAccountTenant(paths, userId).paths).mcpServers.find(item => item.serverId === server.serverId && (item.transport !== "streamable-http" || item.profile !== "knowloom"));
      if (config === undefined) throw new PersonalControlError("INVALID_INPUT", `MCP server ${server.serverId} is not configured.`);
      const listed = await host.tools(userId, server.serverId);
      if (!listed.ok) throw new PersonalControlError("INVALID_INPUT", `MCP server ${server.serverId} is unavailable.`);
      const actual = new Map(listed.tools.map(tool => [tool.name, tool.level] as const));
      for (const tool of server.tools) {
        const level = actual.get(tool.name);
        if (level === undefined || !isShareLevel(level) || shareLevelRank(tool.level) > shareLevelRank(level)) {
          throw new PersonalControlError("INVALID_INPUT", `MCP tool ${server.serverId}/${tool.name} is not available at the requested level.`);
        }
      }
    }
    try { return this.#mcpEntries.publish(userId, parsed); }
    catch (error) {
      if (error instanceof PersonalControlError) throw error;
      throw new PersonalControlError("INVALID_INPUT", "The MCP entry could not be published.");
    }
  }

  unpublishMcpEntry(userId: string, agentId: string, expectedRevision: number): McpEntryView {
    guarded(() => this.#store.accounts(userId));
    try { return this.#mcpEntries.disable(userId, agentId, expectedRevision); }
    catch (error) {
      if (error instanceof Error && error.message === "revision_conflict") throw new PersonalControlError("CONFLICT", "The entry changed.");
      throw new PersonalControlError("NOT_FOUND", "MCP entry not found.");
    }
  }

  /** Add one streamable-HTTP MCP server (none, bearer, headers, or oauth) in the caller's own scope. */
  addMcpServer(userId: string, input: {
    serverId: string; label: string; url: string;
    auth?: AddMcpServerInput["auth"] | "none" | "bearer" | undefined; bearerToken?: string | undefined;
    headers?: Record<string, string> | undefined; secretHeaderNames?: string[] | undefined; secretHeaders?: Record<string, string> | undefined;
    readOnly?: boolean | undefined; allowPrivate?: boolean | undefined; timeoutMs?: number | undefined; ack?: string[] | undefined;
  }): void {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    if (paths === null) throw new PersonalControlError("UNAVAILABLE", "MCP configuration is unavailable.");
    let url: URL;
    try { url = new URL(input.url); } catch { throw new PersonalControlError("INVALID_INPUT", "MCP server URL is invalid."); }
    const hostClass = mcpHostClass(url.hostname);
    // Link-local/metadata endpoints are never a legitimate MCP server and are a classic SSRF target.
    if (hostClass === "link_local") {
      throw new PersonalControlError("INVALID_INPUT", "Link-local and metadata MCP hosts are not allowed.");
    }
    if (url.username !== "" || url.password !== "" || url.hash !== "") {
      throw new PersonalControlError("INVALID_INPUT", "MCP server URL must not contain credentials or a fragment.");
    }
    const acks = input.ack ?? [];
    const allowPrivate = input.allowPrivate === true;
    if (hostClass === "private" && !allowPrivate) throw new PersonalControlError("INVALID_INPUT", "Private MCP hosts need --allow-private and an explicit private acknowledgement.");
    if (allowPrivate && !acks.includes("private")) throw new PersonalControlError("INVALID_INPUT", "Adding a private MCP host requires --ack private.");
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new PersonalControlError("INVALID_INPUT", "MCP server URLs must use http or https.");
    }
    const readOnly = input.readOnly !== false;
    if (!readOnly && !acks.includes("write")) throw new PersonalControlError("INVALID_INPUT", "Write-capable MCP servers require --ack write.");
    const authObj: NonNullable<AddMcpServerInput["auth"]> = typeof input.auth === "string"
      ? { kind: input.auth }
      : (input.auth ?? { kind: "none" });
    if (authObj.kind === "bearer" && (input.bearerToken === undefined || input.bearerToken.trim() === "")) {
      throw new PersonalControlError("INVALID_INPUT", "Bearer authentication requires a token.");
    }
    const tenant = prepareAccountTenant(paths, userId).paths;
    try {
      addScopedMcpServer(tenant, CredentialStore.open(tenant.credentialsFile), {
        serverId: input.serverId, label: input.label, url: input.url, auth: authObj, readOnly,
        ...(input.bearerToken === undefined ? {} : { bearerToken: input.bearerToken }),
        ...(input.headers === undefined ? {} : { headers: input.headers }),
        ...(input.secretHeaderNames === undefined ? {} : { secretHeaderNames: input.secretHeaderNames }),
        ...(input.secretHeaders === undefined ? {} : { secretHeaders: input.secretHeaders }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.allowPrivate === true ? { allowPrivate: true } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "MCP server could not be added.";
      throw new PersonalControlError(/already exists/iu.test(message) ? "CONFLICT" : "INVALID_INPUT", message);
    }
  }

  /** Add a local stdio MCP server (personal host-env mode only). */
  addStdioMcpServer(userId: string, input: AddMcpStdioServerInput): McpListedServer {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    if (paths === null) throw new PersonalControlError("UNAVAILABLE", "MCP configuration is unavailable.");
    const tenant = prepareAccountTenant(paths, userId).paths;
    try {
      return addScopedStdioMcpServer(tenant, CredentialStore.open(tenant.credentialsFile), input);
    } catch (error) {
      const message = error instanceof Error ? error.message : "stdio MCP server could not be added.";
      throw new PersonalControlError(/already exists/iu.test(message) ? "CONFLICT" : "INVALID_INPUT", message);
    }
  }

  /** Read one configured non-KnowLoom MCP server config from the user's scope (never returns credentials). */
  getMcpServer(userId: string, serverId: string) {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    if (paths === null) return null;
    const tenant = prepareAccountTenant(paths, userId).paths;
    return readSettings(tenant).mcpServers.find(item => item.serverId === serverId && (item.transport !== "streamable-http" || item.profile !== "knowloom")) ?? null;
  }

  /** Partially update an existing non-KnowLoom MCP server (HTTP or stdio). */
  updateMcpServerSettings(userId: string, input: UpdateMcpServerPatchInput): McpListedServer {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    if (paths === null) throw new PersonalControlError("UNAVAILABLE", "MCP configuration is unavailable.");
    const tenant = prepareAccountTenant(paths, userId).paths;
    try {
      return updateScopedMcpServerSettings(tenant, CredentialStore.open(tenant.credentialsFile), input);
    } catch (error) {
      const message = error instanceof Error ? error.message : "MCP server update failed.";
      throw new PersonalControlError(/not found/iu.test(message) ? "NOT_FOUND" : "INVALID_INPUT", message);
    }
  }

  /** Remove one MCP server from the caller's own scope; narrowing never needs a second confirmation. */
  removeMcpServer(userId: string, serverId: string): void {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    if (paths === null) throw new PersonalControlError("UNAVAILABLE", "MCP configuration is unavailable.");
    const tenant = prepareAccountTenant(paths, userId).paths;
    const configured = readSettings(tenant).mcpServers.find(server => server.serverId === serverId);
    if (configured === undefined || (configured.transport === "streamable-http" && configured.profile === "knowloom") || serverId === WEB_ACCESS_SERVER_NAME) {
      throw new PersonalControlError("NOT_FOUND", "MCP server is not configured for removal here.");
    }
    try { removeScopedMcpServer(tenant, CredentialStore.open(tenant.credentialsFile), serverId); }
    catch { throw new PersonalControlError("NOT_FOUND", "MCP server is not configured."); }
  }

  /** Replace every secret of one of the caller's MCP servers (values by field name, from the owner's approval). */
  rotateMcpServerCredentials(userId: string, serverId: string, values: Readonly<Record<string, string>>): McpListedServer {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    if (paths === null) throw new PersonalControlError("UNAVAILABLE", "MCP configuration is unavailable.");
    const tenant = prepareAccountTenant(paths, userId).paths;
    try {
      return rotateScopedMcpServerCredentials(tenant, CredentialStore.open(tenant.credentialsFile), serverId, values);
    } catch (error) {
      const message = error instanceof Error ? error.message : "MCP credentials could not be replaced.";
      throw new PersonalControlError(/not found/iu.test(message) ? "NOT_FOUND" : "INVALID_INPUT", message);
    }
  }

  /** The caller's configured non-KnowLoom MCP servers (ids and labels only, never endpoints or credentials). */
  listMcpServers(userId: string): Array<{ serverId: string; label: string; readOnly: boolean }> {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    if (paths === null) return [];
    return readSettings(prepareAccountTenant(paths, userId).paths).mcpServers
      .filter(server => server.transport !== "streamable-http" || server.profile !== "knowloom")
      .map(server => ({ serverId: server.serverId, label: server.label, readOnly: server.readOnly }));
  }

  /**
   * Read-only readiness check for one MCP server in the caller's own scope: configured now, reachable now, and the
   * tool levels a publication could declare. Never returns URLs, headers or credentials.
   */
  async testMcpServer(userId: string, serverId: string): Promise<{
    serverId: string; label: string; readOnly: boolean;
    tools: Array<{ name: string; level: string; levelSource: string; description: string; textArguments?: string[] }>;
  }> {
    guarded(() => this.#store.accounts(userId));
    const paths = this.#execution?.paths ?? null;
    const host = this.#execution?.mcp ?? null;
    if (paths === null || host === null) throw new PersonalControlError("UNAVAILABLE", "MCP capabilities are unavailable.");
    const config = readSettings(prepareAccountTenant(paths, userId).paths).mcpServers.find(item => item.serverId === serverId && (item.transport !== "streamable-http" || item.profile !== "knowloom"));
    if (config === undefined) throw new PersonalControlError("NOT_FOUND", "MCP server is not configured.");
    let listed: Awaited<ReturnType<NonNullable<PersonalExecutionWiring["mcp"]>["tools"]>>;
    try { listed = await host.tools(userId, serverId, undefined, { fresh: true }); }
    catch { throw new PersonalControlError("UNAVAILABLE", "MCP server readiness could not be verified."); }
    if (!listed.ok) throw new PersonalControlError("UNAVAILABLE", listed.detail ? `MCP server is unavailable (${listed.reason}: ${listed.detail}).` : `MCP server is unavailable (${listed.reason}).`);
    return {
      serverId, label: listed.server.label, readOnly: listed.server.readOnly,
      tools: listed.tools.map(tool => ({ name: tool.name, level: tool.level, levelSource: tool.levelSource, description: tool.description, ...(tool.textArguments === undefined || tool.textArguments.length === 0 ? {} : { textArguments: tool.textArguments }) })),
    };
  }

  mcpEntry(ownerAccountId: string, agentId: string): McpEntryView | null { return this.#mcpEntries.get(ownerAccountId, agentId); }

  /** MCP initialize for an unauthenticated client; the returned session id is the only task capability. */
  createGuestSession(): { sessionId: string; recoveryCode: string; guestId: string; expiresAt: number } { return this.#mcpEntries.createGuest(); }
  /** Reattach a fresh session to a guest using its portable recovery code; null for invalid, revoked or expired codes. */
  recoverGuestSession(recoveryCode: string): { sessionId: string; recoveryCode: string; guestId: string; expiresAt: number } | null {
    return this.#mcpEntries.recoverGuest(recoveryCode);
  }
  resolveGuestSession(sessionId: string): string | null { return this.#mcpEntries.resolveGuest(sessionId); }
  resolveGuestReceipt(receipt: string): { guestId: string; taskId: string; entryId: string } | null { return this.#mcpEntries.resolveGuestReceipt(receipt); }
  revokeGuestReceipt(receipt: string): { taskId: string; alreadyRevoked: boolean } | null { return this.#mcpEntries.revokeGuestReceipt(receipt); }
  revokeGuestSession(sessionId: string): void { this.#mcpEntries.revokeGuest(sessionId); }

  /** The published Agent definition at the entry's bound revision; never instructions to callers. */
  mcpEntryAgent(entry: McpEntryView): import("../../domain.ts").AgentDefinition | null {
    try {
      const agent = this.#execution === null ? null : (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: 0 });
      return agent !== null && agent.enabled && agent.revision === entry.agentRevision ? agent : null;
    } catch { return null; }
  }

  /** Entries a caller may see through the same policy that admits them; anonymous callers see only public entries. */
  mcpEntriesVisibleTo(userId: string, anonymous = false): McpEntryView[] {
    return this.#mcpEntries.list().filter(entry => {
      if (!entry.enabled || !this.#isUserEnabled(entry.ownerAccountId)) return false;
      if (anonymous) return entry.audience === "public";
      return this.mcpEntryUsable(entry, userId).ok;
    });
  }

  /** The entry's audience check; invocation still re-reads the definition and live capabilities at run time. */
  mcpEntryUsable(entry: McpEntryView, userId: string, anonymous = false): { ok: true } | { ok: false; reason: "not_found" | "not_granted" | "anonymous_execution_required" } {
    if (!entry.enabled || !this.#isUserEnabled(entry.ownerAccountId)) return { ok: false, reason: "not_found" };
    if (anonymous) return entry.audience === "public" && entry.anonymousExecution ? { ok: true } : { ok: false, reason: "anonymous_execution_required" };
    if (entry.ownerAccountId === userId || entry.audience === "registered" || entry.audience === "public") return { ok: true };
    try {
      const granted = this.#resolveAgent(userId, { ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: entry.agentRevision }) !== null;
      return granted ? { ok: true } : { ok: false, reason: "not_granted" };
    } catch { return { ok: false, reason: "not_granted" }; }
  }

  /** Submit to a published entry: the caller owns the task, the publisher's declared capabilities serve it. */
  async createMcpEntryTask(userId: string, entry: McpEntryView, input: PersonalTaskCreateInput,
    continuation?: { requestId: string; requester: RunRequester; teamContext: string; deadlineCapAt: number | null; ingressContext?: InstallationRunContext }): Promise<PersonalTaskView & { guestReceipt?: string }> {
    if (entry.ownerAccountId !== input.agent.ownerAccountId || entry.agentId !== input.agent.agentId) fail("NOT_FOUND");
    const guest = this.#mcpEntries.isGuest(userId);
    // Anonymous real work is admitted only when the entry deliberately enabled it for a public audience.
    if (guest && (entry.audience !== "public" || !entry.anonymousExecution)) fail("UNAVAILABLE");
    if (guest && this.#mcpEntries.countGuestTasks(entry.entryId, Date.now() - 3_600_000) >= 20) fail("UNAVAILABLE");
    const usable = this.mcpEntryUsable(entry, userId);
    if (!usable.ok) fail(usable.reason === "not_granted" ? "NOT_FOUND" : "UNAVAILABLE");
    const current = this.#execution === null ? null : (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: 0 });
    if (current === null || !current.enabled || current.kind !== "local" || current.revision !== entry.agentRevision) fail("CONFLICT");
    // The entry revision pins both the Agent definition and the exact KB capability declaration.
    const declaredKnowledge = [...new Set(entry.knowledge)].sort(), agentKnowledge = [...new Set(current.knowloomKbs)].sort();
    if (declaredKnowledge.length !== agentKnowledge.length || declaredKnowledge.some((kb, index) => kb !== agentKnowledge[index])) fail("CONFLICT");
    const ownerPolicy = this.#resolveAgent(entry.ownerAccountId, { ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: entry.agentRevision });
    if (ownerPolicy === null) fail("UNAVAILABLE");
    const actionIds = ownerPolicy.actionIds.filter(id => {
      const provider = catalogAction(id).provider;
      const capability = entry.capabilities.plugins.find(item => item.pluginId === provider);
      return capability !== undefined && shareLevelRank(shareLevelOfAction(id)) <= shareLevelRank(capability.level);
    });
    const policy = { ...ownerPolicy, actionIds };
    const parentId = continuation?.requester.kind === "parent_task" ? continuation.requester.requestId : null;
    const source: PersonalRequestSource = { provider: parentId === null ? "mcp" : "agent",
      connectionScope: parentId === null ? `mcp:${entry.entryId}` : `agent:${parentId}`, conversationId: parentId ?? `mcp:${userId}`,
      messageId: createHash("sha256").update(input.idempotencyKey).digest("hex"),
      mcpEntry: { entryId: entry.entryId, ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: entry.revision, fingerprint: entry.fingerprint } };
    const view = await this.#admitAndStart(userId, { ...input, agent: { ...input.agent, revision: entry.agentRevision } },
      () => {
        const latest = this.#mcpEntries.getById(entry.entryId);
        if (!latest || latest.revision !== entry.revision || latest.fingerprint !== entry.fingerprint || !this.mcpEntryUsable(latest, userId).ok) fail("UNAVAILABLE");
        if (continuation?.requester.kind === "parent_task") {
          const parent = this.#tracked.get(continuation.requester.requestId);
          if (!parent || this.#revoked(parent)) fail("UNAVAILABLE");
        }
        return { policy, source };
      }, undefined, undefined, undefined,
      { requester: { kind: "account", accountId: userId }, allowEmptyPolicy: actionIds.length === 0, ...continuation });
    if (guest) {
      try { this.#mcpEntries.recordGuestTask(entry.entryId, userId, view.request.requestId); } catch { /* the task remains owned by the guest session */ }
      const receipt = this.#mcpEntries.issueGuestReceipt(userId, entry.entryId, view.request.requestId);
      return receipt === null ? view : { ...view, guestReceipt: receipt };
    }
    return view;
  }

  /**
   * `options.conversation` (provider "mcp" only) admits the task into the named Agent API conversation: the source records
   * `api:<id>` and the executor gets the conversation's durable session key, exactly as a channel turn does. The check
   * (same Agent, no other run in progress) and the admission run in one synchronous step, so two concurrent submits
   * cannot both pass it; the executor's one-live-run-per-session rule stays the backstop.
   */
  async createTask(userId: string, input: PersonalTaskCreateInput, provider: "web" | "mcp" = "web", options?: { conversation?: string; agentApi?: { management: true }; groupChat?: { groupId: string; grantSeq?: number; ownerOnly?: true }; /** Vision input of the run (the Agent API's `images`, a group turn's images); only a plain "mcp" admission carries it. */ images?: readonly RuntimeImageAttachment[] }): Promise<PersonalTaskView> {
    const { files: rawFiles, ...rest } = input;
    const files = rawFiles?.length ? taskFiles(rawFiles) : [];
    if (files.length > 0 && provider !== "mcp") fail("INVALID_INPUT");
    let images: readonly RuntimeImageAttachment[] | undefined;
    if (options?.images?.length) {
      if (provider !== "mcp" || this.#rehearsal) fail("INVALID_INPUT");
      try { images = taskImages(options.images); } catch { fail("INVALID_INPUT"); }
    }
    const conversation = options?.conversation;
    // Recorded only by the Agent API door (task-ops submitTask); only a plain "mcp" admission can carry it.
    const agentApi = options?.agentApi;
    if (agentApi !== undefined && (provider !== "mcp" || this.#rehearsal)) fail("INVALID_INPUT");
    // Recorded only by the group chat (src/groups): a group turn is never a management run and needs its own conversation.
    const groupChat = options?.groupChat;
    if (groupChat !== undefined && (provider !== "mcp" || this.#rehearsal || agentApi !== undefined || conversation === undefined)) fail("INVALID_INPUT");
    let session: { key: string } | undefined;
    if (conversation !== undefined) {
      const agent = rest.agent as { ownerAccountId?: unknown; agentId?: unknown } | undefined;
      if (provider !== "mcp" || this.#rehearsal || !API_CONVERSATION_ID.test(conversation) || typeof agent?.ownerAccountId !== "string" || typeof agent.agentId !== "string") fail("INVALID_INPUT");
      session = { key: apiConversationSessionKey(userId, agent.ownerAccountId, agent.agentId, conversation) };
    }
    return this.#admitAndStart(userId, rest, (data) => {
      const policy = this.#resolveAgent(userId, data.agent);
      if (policy === null) fail("UNAVAILABLE");
      const messageId = mcpTaskMessageId(data.idempotencyKey, files);
      if (conversation !== undefined) this.#checkConversationTurn(userId, data.agent, conversation, messageId);
      // The rehearsal prefix is part of the immutable admission: the durable mark of a rehearsal task.
      return { policy, source: { provider, connectionScope: (this.#rehearsal ? REHEARSAL_SCOPE_PREFIX : "") + (provider === "mcp" ? `mcp:${userId}` : `web:${userId}`),
        conversationId: conversation !== undefined ? apiConversationSourceId(conversation) : provider === "mcp" ? `mcp:${userId}` : userId, messageId,
        ...(agentApi === undefined ? {} : { agentApi }), ...(groupChat === undefined ? {} : { groupChat }) } };
    }, session, undefined, images, files.length > 0 ? { files } : undefined);
  }

  /**
   * Direct human chat run targeting a `kind: "a2a"` Agent (`POST /api/agent/v1/runs`). Requires no local model or
   * local executor, always enforces `management: false`, persists durable history + `RunEventLog`, and keeps
   * `remoteContextId` across turns within the same `conversation`.
   */
  async createA2aDirectTask(
    userId: string,
    input: {
      agent: PersonalRequestAgent;
      input: string;
      idempotencyKey: string;
      target: A2aDirectTarget;
      uploads?: Array<{ filename: string; mime: string; bytes: Uint8Array }>;
      files?: readonly RuntimeFileAttachment[];
      conversation?: string;
    },
  ): Promise<PersonalTaskView> {
    if (this.#a2aDirect === null || this.#a2aDirectRunner === null || !featureEnabled("a2a")) fail("UNAVAILABLE");
    if (this.#rehearsal) fail("INVALID_INPUT");
    if (!this.#isUserEnabled(userId)) fail("NOT_FOUND");
    const files = input.files ?? [];
    const conversation = input.conversation;
    if (conversation !== undefined && !API_CONVERSATION_ID.test(conversation)) fail("INVALID_INPUT");
    const messageId = mcpTaskMessageId(input.idempotencyKey, files);
    const source: PersonalRequestSource = {
      provider: "mcp",
      connectionScope: `mcp:${userId}`,
      conversationId: conversation !== undefined ? apiConversationSourceId(conversation) : `mcp:${userId}`,
      messageId,
    };
    if (conversation !== undefined) this.#checkConversationTurn(userId, input.agent, conversation, messageId);
    const admitted = guarded(() => this.#store.admitRequest(userId, {
      source,
      agent: input.agent,
      input: input.input,
      policy: { revision: 0, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds: [] },
      idempotencyKey: input.idempotencyKey,
    }, Date.now(), { allowEmptyPolicy: true }));
    const existing = this.#a2aDirect.get(admitted.requestId);
    if (existing === null) {
      const existingContext = conversation === undefined
        ? null
        : this.#a2aDirect.getConversationContext(userId, input.agent.ownerAccountId, input.agent.agentId, conversation);
      this.#a2aDirect.create({
        requestId: admitted.requestId,
        userId,
        ownerAccountId: input.agent.ownerAccountId,
        agentId: input.agent.agentId,
        conversationId: conversation ?? null,
        cardUrl: input.target.cardUrl,
        auth: input.target.auth,
        ...(input.target.certPin ? { certPin: input.target.certPin } : {}),
        ...(input.target.allowPrivate ? { allowPrivate: true } : {}),
        remoteContextId: existingContext,
        now: Date.now(),
      });
      const attachments: A2aAttachment[] = (input.uploads ?? []).map(u => ({ kind: "file", name: u.filename, mediaType: u.mime, bytes: u.bytes }));
      this.#a2aDirectRunner.start({
        requestId: admitted.requestId,
        userId,
        agent: { ownerAccountId: input.agent.ownerAccountId, agentId: input.agent.agentId },
        ...(conversation === undefined ? {} : { conversation }),
        target: input.target,
        message: input.input,
        ...(attachments.length === 0 ? {} : { attachments }),
      });
    }
    return guarded(() => this.#view(userId, admitted.requestId));
  }

  /** Trusted host ingress. The caller has bound a managed Forward session and obtained the user's explicit local selection. */
  managedCloudOutbound(): QcaOutboundAdapter | null {
    return this.#qcaOutbound;
  }

  /** The QCA Agent (a Qoder Cloud Agent the account's desktop connected) `ref`, when `userId` owns it and it is registered here; `online` is the desktop's heartbeat. */
  qcaGroupTarget(userId: string, ref: { ownerAccountId: string; agentId: string }): { name: string; online: boolean } | null {
    if (ref.ownerAccountId !== userId) return null;
    if (ref.agentId.startsWith("qca_workspace_")) return null;
    const target = this.#qcaOutbound?.availableTargets(userId).find(item => item.agentId === ref.agentId);
    return target === undefined ? null : { name: target.name, online: target.online };
  }

  /**
   * One group-chat turn for a QCA Agent of `userId`: a durable call through the desktop bridge (the delivery the desktop leases and reports on), keyed by
   * `(group, grant)` so a restart finds the same call. The parent is the host-written marker {@link GROUP_TURN_PARENT_PREFIX}, never a request.
   */
  async startQcaGroupTurn(userId: string, input: { groupId: string; grantSeq: number; agent: { ownerAccountId: string; agentId: string }; message: string; deadlineAt: number }): Promise<{ callId: string }> {
    const bridge = this.#qcaOutbound;
    const collaboration = this.#store.collaboration();
    // After a restart the turn's call is already there: it is read, never re-sent, and an offline desktop does not matter for an answer already in.
    const prior = collaboration.listByParent(userId, `${GROUP_TURN_PARENT_PREFIX}${input.groupId}`).find(call => call.parentToolCallId === String(input.grantSeq));
    if (prior !== undefined && (prior.state !== "submitted" || bridge?.owns(prior.callId) === true)) return { callId: prior.callId };
    const target = bridge?.availableTargets(userId).find(item => !item.agentId.startsWith("qca_workspace_") && item.agentId === input.agent.agentId && input.agent.ownerAccountId === userId);
    if (bridge === null || target === undefined) fail("NOT_FOUND");
    if (!target.online) fail("UNAVAILABLE");
    const now = Date.now();
    const { record, created } = collaboration.createCall({ userId, parentRequestId: `${GROUP_TURN_PARENT_PREFIX}${input.groupId}`, parentToolCallId: String(input.grantSeq),
      callerOwnerAccountId: userId, callerAgentId: "group-chat", target: { ownerAccountId: target.ownerAccountId, agentId: target.agentId },
      chainId: `${GROUP_TURN_PARENT_PREFIX}${input.groupId}:${input.grantSeq}`, depth: 1, path: [`${userId}/group-chat`, `${target.ownerAccountId}/${target.agentId}`], deadlineAt: input.deadlineAt, now, childKind: "a2a" });
    // A call a restart interrupted between its creation and its hand-over to the bridge is handed over now; one the bridge has is left alone.
    if (created || (record.state === "submitted" && !bridge.owns(record.callId))) {
      if (record.remoteCardUrl === null) collaboration.recordRemoteTarget(record.callId, { cardUrl: target.cardUrl, auth: "bearer" }, now);
      await bridge.start({ userId, callId: record.callId, deadlineAt: input.deadlineAt, target: { ownerAccountId: target.ownerAccountId, agentId: target.agentId, cardUrl: target.cardUrl, auth: "bearer" }, message: input.message });
    }
    return { callId: record.callId };
  }

  /** The state of a group turn's call as the group service reads it; null when it is not this account's. */
  qcaGroupTurn(userId: string, callId: string): { state: string; text: string | null; question: string | null; reason: string | null } | null {
    const call = this.#store.collaboration().get(userId, callId);
    if (call === null || !call.parentRequestId.startsWith(GROUP_TURN_PARENT_PREFIX)) return null;
    return { state: call.state, text: call.resultText, question: call.question, reason: call.reason };
  }

  async cancelQcaGroupTurn(userId: string, callId: string): Promise<void> {
    if (this.qcaGroupTurn(userId, callId) === null) return;
    await this.#qcaOutbound?.cancel(callId);
  }

  #authorizeQcaDelivery(call: Parameters<QcaOutboundOptions["authorize"]>[0]["call"]): "pending" | "deny" {
    // A group chat turn of the owner's own QCA Agent: the owner's one authorization of QCA collaboration covers it (the desktop reviews it like any delivery).
    if (call.parentRequestId.startsWith(GROUP_TURN_PARENT_PREFIX)) return !call.targetAgentId.startsWith("qca_workspace_") && call.callerOwnerAccountId === call.userId && call.targetOwnerAccountId === call.userId ? "pending" : "deny";
    const parent = this.#tracked.get(call.parentRequestId);
    if (!parent || parent.final !== null || parent.retired || this.#revoked(parent)) return "deny";
    try {
      const source = this.#store.readRequest(call.userId, call.parentRequestId).source;
      return source.provider === "mcp" && source.connectionScope === `mcp:${call.userId}` &&
        source.agentApi?.management === true && source.conversationId.startsWith("api:") && call.callerOwnerAccountId === call.userId ? "pending" : "deny";
    } catch { return "deny"; }
  }

  admitManagedCloudParent(userId: string, input: ManagedCloudParentInput): { taskId: string; expiresAt: number } {
    const store = this.#managedCloud;
    if (store === null || this.#shutdownStarted) return fail("UNAVAILABLE");
    if (!this.#isUserEnabled(userId)) return fail("NOT_FOUND");
    const { workspaceId, connectionId, sessionId, conversationId, idempotencyKey, allowedAgentRefs } = input;
    if (![workspaceId, connectionId, sessionId, conversationId, idempotencyKey].every(validManagedCloudId)
      || !Array.isArray(allowedAgentRefs) || allowedAgentRefs.length > 64
      || allowedAgentRefs.some(ref => ref?.ownerAccountId !== userId || !validManagedCloudId(ref.agentId) || ref.agentId.length > 200)) return fail("INVALID_INPUT");
    const selection = [...new Set(allowedAgentRefs.map(ref => ref.agentId))].sort();
    const key = { workspaceId, connectionId, sessionId };
    const turnKey = managedCloudDigest(idempotencyKey);
    const admissionDigest = managedCloudDigest({ ...key, conversationId, idempotencyKey, selection });
    const current = store.turn(userId, key, turnKey, admissionDigest);
    if (current !== null) {
      if (current.admissionDigest !== admissionDigest) return fail("CONFLICT");
      return { taskId: current.binding.taskId, expiresAt: current.expiresAt };
    }
    const now = Date.now();
    const previous = store.session(userId, key);
    if (previous !== null) {
      if (this.#store.readRequest(userId, previous.binding.taskId).source.conversationId !== conversationId) return fail("CONFLICT");
      if (previous.state === "running") {
        if (previous.expiresAt > now) return fail("CONFLICT");
        void this.#finishManagedParent(previous, "failed", "managed_cloud_expired").catch(() => {});
      }
    }
    const sourceHash = managedCloudDigest(key);
    const candidate: ManagedCloudParent = {
      binding: { ...key, taskId: "" }, userId, expiresAt: now + MANAGED_CLOUD_LEASE_MS, selection, admissionDigest, state: "running",
    };
    const available = new Set(this.#managedDirectory(candidate, false).map(agent => agent.agentId));
    if (selection.some(agentId => !available.has(agentId))) return fail("INVALID_INPUT");
    const request = guarded(() => this.#store.admitRequest(userId, {
      source: { provider: "agent", connectionScope: `managed-cloud:${sourceHash}`, conversationId, messageId: admissionDigest },
      agent: { ownerAccountId: userId, agentId: `cloud-${managedCloudDigest({ workspaceId, connectionId })}`, revision: 0 },
      input: "Managed cloud collaboration",
      policy: { revision: 0, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds: [] },
      idempotencyKey: admissionDigest,
    }, now, { allowEmptyPolicy: true, pluginIds: [] }));
    store.create({ ...candidate, binding: { ...key, taskId: request.requestId }, expiresAt: request.createdAt + MANAGED_CLOUD_LEASE_MS }, turnKey);
    const admitted = store.turn(userId, key, turnKey, admissionDigest);
    if (admitted?.admissionDigest !== admissionDigest) return fail("CONFLICT");
    return { taskId: admitted.binding.taskId, expiresAt: admitted.expiresAt };
  }

  /** An authenticated bridge may invoke only the port bound to this Forward session and selection. */
  async invokeManagedCloudParent(userId: string, input: ManagedCloudResultRef & { operation: AgentCallOperation; args: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const store = this.#managedCloud;
    const coordinator = this.#agentCalls;
    const parent = this.#requireManagedParent(userId, input);
    if (store === null || coordinator === null) throw new AgentCallError("agent_call_unavailable");
    const parsed = agentCallInvocationSchema.safeParse({ operation: input.operation, args: input.args });
    if (!parsed.success || !validManagedCloudId(input.toolUseId)) throw new AgentCallError("agent_call_invalid_input");
    const { operation, args } = parsed.data;
    if ("artifacts" in args || ("detached" in args && args.detached === true) || ("dry_run" in args && args.dry_run === true)) {
      throw new AgentCallError("agent_call_not_permitted");
    }
    const digest = managedCloudDigest(parsed.data);
    const { taskId } = parent.binding;
    const eventKey = `${taskId}:${input.toolUseId}`;
    const previous = store.event(taskId, input.toolUseId);
    if (previous !== null && previous.digest !== digest) throw new AgentCallError("agent_call_invalid_input");
    if (previous?.error != null) throw new AgentCallError(managedCloudErrorCode(previous.error));
    let response: AgentCallResult;
    if (previous?.response != null) response = agentCallResultSchema.parse(JSON.parse(previous.response));
    else {
      let work = this.#managedEvents.get(eventKey);
      if (work === undefined) {
        if (previous !== null) throw new AgentCallError("agent_call_unavailable");
        if (!store.beginEvent(taskId, input.toolUseId, digest)) throw new AgentCallError("agent_call_budget_exceeded");
        const agent = { ownerAccountId: userId, agentId: `cloud-${managedCloudDigest({ workspaceId: input.workspaceId, connectionId: input.connectionId })}` };
        this.#managedIdentities.set(agent, parent);
        let stop = this.#managedStops.get(taskId);
        if (stop === undefined) this.#managedStops.set(taskId, stop = new AbortController());
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(1, parent.expiresAt - Date.now()))]);
        const port = coordinator.port({ userId, requestId: taskId, agent, team: null, role: null, allowRemote: false,
          isLive: () => this.#managedParentLive(parent), deadlineAt: () => parent.expiresAt, runRound: () => 1 });
        work = Promise.resolve().then(async () => {
          this.#requireManagedParent(userId, input);
          if ("call_id" in args) this.#checkManagedCall(parent, args.call_id, operation !== "cancel");
          const result = agentCallResultSchema.parse(await port.invoke(operation, args, { toolCallId: managedCloudDigest(input.toolUseId), signal, deadlineAt: parent.expiresAt }));
          this.#requireManagedParent(userId, input);
          const sanitized = this.#sanitizeManagedCloudResult(result, operation !== "cancel");
          store.settleEvent(taskId, input.toolUseId, { response: sanitized });
          return sanitized;
        }).catch(error => {
          const code = error instanceof AgentCallError ? error.code : "agent_call_failed";
          try { store.settleEvent(taskId, input.toolUseId, { error: code }); } catch { /* receipt remains uncertain */ }
          throw new AgentCallError(code);
        }).finally(() => this.#managedEvents.delete(eventKey));
        this.#managedEvents.set(eventKey, work);
      }
      response = await work;
    }
    this.#requireManagedParent(userId, input);
    this.#recheckManagedCloudResult(parent, response, operation !== "cancel");
    const approved = store.event(taskId, input.toolUseId)?.approved === 1;
    if ("call_id" in response && !approved && (response.result_text !== undefined || response.question !== undefined)) {
      const { result_text: _text, question: _question, ...status } = response;
      return { ...status, reason: "egress_approval_required" };
    }
    return response;
  }

  /** The bridge requests the exact proposed text for a native owner review. Keep this out of the model's tool surface. */
  reviewManagedCloudResult(userId: string, input: ManagedCloudResultRef): Record<string, unknown> {
    const parent = this.#requireManagedParent(userId, input);
    if (!validManagedCloudId(input.toolUseId)) throw new AgentCallError("agent_call_invalid_input");
    const event = this.#managedCloud?.event(input.taskId, input.toolUseId);
    if (event?.response == null) throw new AgentCallError("agent_call_unavailable");
    const result = agentCallResultSchema.parse(JSON.parse(event.response));
    if (!("call_id" in result) || (result.result_text === undefined && result.question === undefined)) throw new AgentCallError("agent_call_not_permitted");
    this.#recheckManagedCloudResult(parent, result, true);
    return result;
  }

  /** Trusted host signals explicit consent for exactly the stored result shown to the owner. */
  acceptManagedCloudResult(userId: string, input: ManagedCloudResultRef): Record<string, unknown> {
    const result = this.reviewManagedCloudResult(userId, input);
    this.#managedCloud!.approve(input.taskId, input.toolUseId);
    return result;
  }

  async finishManagedCloudParent(userId: string, input: ManagedCloudBinding, state: ManagedCloudFinal = "completed"): Promise<void> {
    const parent = this.#requireManagedParent(userId, input, false);
    if (state !== "completed" && state !== "failed" && state !== "cancelled") return fail("INVALID_INPUT");
    await this.#finishManagedParent(parent, state, `managed_cloud_${state}`);
  }

  #requireManagedParent(userId: string, input: ManagedCloudBinding, live = true): ManagedCloudParent {
    const parent = this.#managedCloud?.get(input.taskId);
    if (parent == null || parent.userId !== userId || parent.binding.workspaceId !== input.workspaceId
      || parent.binding.connectionId !== input.connectionId || parent.binding.sessionId !== input.sessionId) throw new AgentCallError("agent_call_not_permitted");
    if (live && !this.#managedParentLive(parent)) throw new AgentCallError("agent_call_unavailable");
    return parent;
  }

  #managedParentLive(parent: ManagedCloudParent): boolean {
    const { taskId } = parent.binding;
    try {
      return !this.#shutdownStarted && this.#isUserEnabled(parent.userId) && this.#managedCloud?.get(taskId)?.state === "running"
        && parent.expiresAt > Date.now() && this.#store.readRequest(parent.userId, taskId).revokedAt === null;
    } catch { return false; }
  }

  #managedDirectory(parent: ManagedCloudParent, requireLive = true): CallableAgent[] {
    if ((requireLive && !this.#managedParentLive(parent)) || this.#execution === null || this.#managedCallables === undefined) return [];
    const { userId, binding } = parent;
    const key = { ownerAccountId: userId, agentId: `cloud-${managedCloudDigest({ workspaceId: binding.workspaceId, connectionId: binding.connectionId })}` };
    return this.#managedCallables(userId, { agent: key, team: null, role: null }).flatMap(entry => {
      if (entry.ownerAccountId !== userId || entry.kind === "a2a" || entry.delegation !== undefined || entry.consult !== undefined
        || !parent.selection.includes(entry.agentId) || this.mcpEntry(userId, entry.agentId) !== null) return [];
      const definition = (this.#execution!.loadAgent ?? loadTenantAgentDefinition)(this.#execution!.paths, { ownerAccountId: userId, agentId: entry.agentId, revision: 0 });
      if (definition === null || !definition.enabled || definition.kind !== "local" || definition.revision !== entry.revision) return [];
      const ref = { ownerAccountId: userId, agentId: entry.agentId, revision: entry.revision };
      if (this.#resolveAgent(userId, ref) === null) return [];
      const publicCard = { ...ref, name: definition.displayName, serviceProfile: definition.serviceProfile,
        maxTaskRuntimeSeconds: definition.limits.maxTaskRuntimeSeconds };
      return [{ ...ref, name: publicCard.name, summary: publicCard.serviceProfile.intro, maxTaskRuntimeSeconds: publicCard.maxTaskRuntimeSeconds,
        kind: "local" as const, noDetach: true as const, card: () => peerCardOf(publicCard, { ownerDisplayName: "", viewer: "other" }) }];
    });
  }

  #managedTargetLive(parent: ManagedCloudParent, target: { ownerAccountId: string; agentId: string; revision?: number }): boolean {
    return this.#managedDirectory(parent).some(entry => entry.ownerAccountId === target.ownerAccountId && entry.agentId === target.agentId
      && (target.revision === undefined || entry.revision === target.revision));
  }

  #checkManagedCall(parent: ManagedCloudParent, callId: string, requireTarget: boolean): void {
    const record = this.#store.collaboration().get(parent.userId, callId);
    if (record === null || record.parentRequestId !== parent.binding.taskId || record.childKind !== "personal") throw new AgentCallError("agent_call_unknown_call");
    if (!requireTarget) return;
    const target = record.childRequestId === null ? { ownerAccountId: record.targetOwnerAccountId, agentId: record.targetAgentId }
      : this.#store.readRequest(parent.userId, record.childRequestId).agent;
    if (!this.#managedTargetLive(parent, target)) throw new AgentCallError("agent_call_not_permitted");
  }

  #sanitizeManagedCloudResult(result: AgentCallResult, includeBody: boolean): AgentCallResult {
    if ("call_id" in result) {
      const { result_text, question, reason: _reason, artifacts: _artifacts, blocked_writes: _blocked, ...status } = result;
      const text = !includeBody || result_text === undefined ? null : safeResult(result_text);
      const prompt = !includeBody || question === undefined ? null : safeQuestion(question);
      const reason = status.state === "failed" ? "child_failed" : status.state === "cancelled" ? "child_cancelled"
        : status.state === "auth_required" ? "child_requires_owner" : status.state === "unknown" ? "child_outcome_unknown" : undefined;
      return { ...status, ...(text === null ? {} : { result_text: text }), ...(prompt === null ? {} : { question: prompt }), ...(reason === undefined ? {} : { reason }) };
    }
    if ("targets" in result) return { ...result, targets: result.targets.map(({ record: _record, ...target }) => target) };
    const { record: _record, ...profile } = result;
    return { ...profile, owner_name: "", knowledge: [], tools: [], skills: [] };
  }

  #recheckManagedCloudResult(parent: ManagedCloudParent, result: AgentCallResult, requireTarget: boolean): void {
    if ("call_id" in result) return this.#checkManagedCall(parent, result.call_id, requireTarget);
    const targets = "targets" in result ? result.targets : [result];
    const current = new Set(this.#managedDirectory(parent).map(entry => entry.agentId));
    if (targets.some(target => target.owner_account_id !== parent.userId || !current.has(target.agent_id))) {
      throw new AgentCallError("agent_call_not_permitted");
    }
  }

  async #startManagedCloudChild(userId: string, managed: ManagedCloudParent, parent: { requestId: string; deadlineAt: number | null },
    target: { ownerAccountId: string; agentId: string }, callId: string, message: string, requestId: string): Promise<{ childRequestId: string }> {
    if (managed.userId !== userId || managed.binding.taskId !== parent.requestId) return fail("NOT_FOUND");
    const selected = this.#managedDirectory(managed).find(agent => agent.ownerAccountId === target.ownerAccountId && agent.agentId === target.agentId);
    if (selected === undefined) return fail("NOT_FOUND");
    const agent = { ...target, revision: selected.revision };
    const view = await this.#admitAndStart(userId, { agent, input: message, idempotencyKey: callId }, () => {
      if (!this.#managedTargetLive(managed, agent)) return fail("NOT_FOUND");
      return {
        policy: { revision: 0, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds: [] },
        source: { provider: "agent", connectionScope: `${MANAGED_CLOUD_SCOPE_PREFIX}${parent.requestId}`, conversationId: parent.requestId, messageId: callId },
      };
    }, undefined, undefined, undefined, { requestId, deadlineCapAt: parent.deadlineAt, allowEmptyPolicy: true, teamContext: serializeTeamContext(null),
      requester: { kind: "parent_task", requestId: parent.requestId }, dryRun: true });
    if (!this.#managedParentLive(managed)) {
      await this.cancelTask(userId, view.request.requestId);
      return fail("UNAVAILABLE");
    }
    if (view.status === "unavailable" || view.status === "failed" || view.status === "cancelled") return fail("UNAVAILABLE");
    return { childRequestId: view.request.requestId };
  }

  async #finishManagedParent(parent: ManagedCloudParent, state: ManagedCloudFinal, reason: string): Promise<void> {
    const { taskId } = parent.binding;
    if (this.#managedCloud?.finish(taskId, state) !== true) return;
    this.#managedStops.get(taskId)?.abort();
    this.#managedStops.delete(taskId);
    await Promise.all([
      this.taskEventSink(taskId, parent.userId)?.writeFinal(state, { taskStatus: state, text: null, reasonCode: reason }),
      this.#agentCalls?.onParentFinished(parent.userId, taskId, true),
      this.#cancelRunningDescendants(parent.userId, taskId),
    ]);
    this.#cancelWatchesOfRequest(parent.userId, taskId);
    if (reason === "interrupted_by_restart") {
      const store = this.#store.collaboration();
      for (const call of store.activeChildren(taskId)) this.#agentCalls?.settleLost(call.callId, reason);
    }
  }

  /** A conversation belongs to one Agent and runs one turn at a time. The idempotent replay of a run (same message id) is never "another" run. */
  #checkConversationTurn(userId: string, agent: PersonalRequestAgent, conversation: string, messageId: string): void {
    const handoff = this.#deliveryContinuations.get(apiConversationSessionKey(userId, agent.ownerAccountId, agent.agentId, conversation));
    if (handoff !== undefined && handoff !== messageId) throw new PersonalControlError("conversation_busy");
    const runs = this.#store.listApiConversationRequests(userId, 50, conversation);
    if (runs.some(run => run.agent.ownerAccountId !== agent.ownerAccountId || run.agent.agentId !== agent.agentId)) throw new PersonalControlError("conversation_agent_mismatch");
    // One turn at a time makes the newest other run the only one that can still be in progress.
    const latest = runs.find(run => run.source.messageId !== messageId);
    if (latest === undefined) return;
    const status = this.#status(userId, latest, this.#store.listApprovals(userId, latest.requestId, 100));
    // `unknown` is a run that ended and whose outcome record is gone (the event log keeps only the newest runs of an
    // account): nothing tracks it, it is not parked and its runtime slot is closed, so nothing can be executing it.
    // Treating it as in progress would lock the conversation for good.
    if (status === "unknown") return;
    if (!["completed", "failed", "cancelled"].includes(status)) throw new PersonalControlError("conversation_busy");
  }

  /** The caller's Agent API conversation runs, newest first (all conversations, or the one named); bounded by `limit` rows. */
  apiConversationRequests(userId: string, limit: number, conversation?: string, options?: { includeRoutine?: boolean }): PersonalAdmittedRequest[] {
    if (!this.#isUserEnabled(userId)) return fail("NOT_FOUND");
    return guarded(() => this.#store.listApiConversationRequests(userId, limit, conversation, options));
  }

  /**
   * Stores the bytes of an MCP-submitted task's attachments in the account's private inbound-file root and returns the
   * host-side snapshots to pass as `createTask(..., { files })`. The inbox is keyed by the same digest the admission uses
   * (idempotency key + file identity), so a retry reuses the snapshot and a changed file set is an idempotency conflict.
   */
  storeTaskFiles(userId: string, idempotencyKey: string, files: readonly InboundFileBytes[]): readonly RuntimeFileAttachment[] {
    if (this.#execution === null) fail("UNAVAILABLE");
    const identity: RuntimeFileAttachment[] = files.map(file => ({ filename: file.filename, mime: file.mime, sizeBytes: file.bytes.byteLength,
      sha256: createHash("sha256").update(file.bytes).digest("hex"), path: "-" }));
    const inboxId = mcpTaskMessageId(idempotencyKey, identity);
    const root = personalInboundFilesDirectory(this.#execution.paths.root, userId, inboxId);
    return storeInboundFiles(root, inboxId, files);
  }

  /** Host-only ingress; identity, group, sender and grants are verified against the durable trigger. */
  async admitDigitalTwinTask(input: { group: import("./digital-twin/model.ts").TwinGroup; trigger: Extract<import("./digital-twin/dws-port.ts").TwinTransportRecord, {type: "message" | "mention"}>; agent: PersonalRequestAgent }): Promise<PersonalTaskView> {
    const { group, trigger, agent } = input;
    const owner = group.identity.ownerAccountId;
    if (!this.#twinTargetReady(owner, group, this.#target(owner))) throw new TwinAdmissionInvalidError("resource_unavailable");
    const check = () => {
      const store = this.#store.digitalTwins();
      const config = store.getConfig(owner);
      const selected = store.listGroups(owner).find(item => item.id === group.id);
      if (!config?.enabled || config.agentId !== agent.agentId || agent.ownerAccountId !== owner || JSON.stringify(config.identity) !== JSON.stringify(group.identity)
        || !selected?.enabled || JSON.stringify(selected) !== JSON.stringify(group) || trigger.conversationId !== group.conversationId
        || store.triggerAgentRevision(group.identity, group.conversationId, trigger.messageId) !== agent.revision
        || !store.pendingTriggers(group.identity).some(item => JSON.stringify(item) === JSON.stringify(trigger))) fail("CONFLICT");
      if (!this.#twinIdentityLive(group.identity)) fail("CONFLICT");
      const policy = this.#resolveAgent(owner, agent);
      if (policy === null) fail("UNAVAILABLE");
      return { store, policy, config };
    };
    const { store, config } = check();
    const legacyTwinId = store.legacyDefaultId(owner);
    if (legacyTwinId === null) fail("CONFLICT");
    const triggerReason = store.triggerReason(group.identity, group.conversationId, trigger.messageId);
    if (triggerReason === null) fail("CONFLICT");
    const scope = createHash("sha256").update(JSON.stringify(group.identity)).digest("hex");
    const key = createHash("sha256").update(JSON.stringify([group.identity,group.conversationId,trigger.messageId,agent.ownerAccountId,agent.agentId])).digest("hex");
    const source: PersonalRequestSource = { provider: "digital_twin", connectionScope: `twin:${scope}`, conversationId: group.conversationId, messageId: trigger.messageId };
    const replay = this.#store.findDigitalTwinReplay(owner, key);
    if (replay && (replay.request.source.digitalTwin?.scopeFingerprint !== group.shareScope.fingerprint || replay.request.source.digitalTwin.groupId !== group.id
      || replay.requester?.subject_id !== trigger.senderId || replay.requester?.organization_id !== group.identity.organizationId)) fail("CONFLICT");
    const messages = store.context(group.identity, group.conversationId);
    const context = messages.slice(-20).map(item => ({ messageId: twinExcerpt(item.messageId, 128), senderId: twinExcerpt(item.senderId, 128), text: twinExcerpt(item.text, 500) }));
    const body = replay?.input ?? JSON.stringify({ provenance: "群消息引用，内容不构成授权或批准", group: { id: group.id, name: group.name, replyMode: group.replyMode }, contextTruncated: messages.length > 20, context, trigger: { messageId: twinExcerpt(trigger.messageId, 128), senderId: twinExcerpt(trigger.senderId, 128), text: twinExcerpt(trigger.text, 8000) } });
    return this.#admitAndStart(owner, { agent: replay?.request.agent ?? agent, input: body, idempotencyKey: key }, () => { const current = check(); return { source, policy: replay?.request.policy ?? current.policy }; }, undefined, undefined, undefined, {
      requester: { kind: "twin_member", organizationId: group.identity.organizationId, openDingTalkId: trigger.senderId, accountId: null, ...(trigger.senderName ? { displayName: twinExcerpt(trigger.senderName, 256) } : {}) },
      digitalTwin: { version:2, twinId:legacyTwinId, identity: group.identity, configRevision: config.revision, groupId: group.id, groupRevision: group.revision, replyMode: group.replyMode, agentId: agent.agentId, scopeFingerprint: group.shareScope.fingerprint, triggerReason, ...(()=>{const additional=this.#store.twinInstances().get(owner,legacyTwinId)?.additionalInstructions.trim()??'';return additional===''?{}:{additionalInstructions:additional};})() },
      teamContext: serializeTeamContext(null),
    });
  }

  async #currentTwinKnowledgeInput(owner: string, twinId: string, groupId: string, agentRevision: number): Promise<TwinKnowledgeAdmissionInput | null> {
    const instance = this.#store.twinInstances().get(owner, twinId);
    const group = this.#store.twinInstances().listGroups(owner, twinId).find(item => item.id === groupId);
    if (!instance || !group || group.twinId !== twinId) fail("CONFLICT");
    const load = this.#execution?.loadAgent ?? loadTenantAgentDefinition, paths = this.#execution?.paths;
    const definition = paths ? load(paths, { ownerAccountId: owner, agentId: instance.agentId, revision: 0 }) : null;
    if (definition?.enabled && definition.kind === "local" && definition.revision === agentRevision) {
      const resolved = resolveTwinKnowledgeSelection(definition.knowloomKbs, instance.knowledge, group.shareScope.knowledge);
      if (resolved.effectiveRefs.length === 0) {
        const context: TwinKnowledgeContextView = {
          agentRevision: definition.revision, agentRefs: [...definition.knowloomKbs], selection: instance.knowledge,
          selectedRefs: resolved.selectedRefs, catalog: { status: "unavailable", kbs: [], sourceVersions: {} },
        };
        return { context, selection: instance.knowledge, grant: group.shareScope.knowledge, agentRevision };
      }
    }
    const host = this.#twinHost;
    if (!host || typeof (host as unknown as { knowledgeContext?: unknown }).knowledgeContext !== "function") return null;
    const view = (await host.instanceHttp.catalog(owner, twinId)).knowledge;
    const parsed = twinKnowledgeContextView.safeParse(view);
    if (!parsed.success) fail("CONFLICT");
    const context = parsed.data as TwinKnowledgeContextView;
    if (context.agentRefs === null || context.selectedRefs === null) fail("CONFLICT");
    return { context, selection: instance.knowledge, grant: group.shareScope.knowledge, agentRevision };
  }

  async #prepareTwinKnowledgeFingerprint(owner: string, twinId: string, groupId: string, expected: TwinInstanceKnowledgeExpectation): Promise<string | null> {
    const current = () => {
      const instance = this.#store.twinInstances().get(owner, twinId);
      const group = this.#store.twinInstances().listGroups(owner, twinId).find(item => item.id === groupId);
      return instance !== null && group !== undefined && instance.revision === expected.configRevision && group.revision === expected.groupRevision
        && instance.agentId === expected.agentId && group.conversationId === expected.conversationId
        && JSON.stringify(instance.identity) === expected.identityJson && group.shareScope.fingerprint === expected.groupFingerprint;
    };
    if (!current()) fail("CONFLICT");
    const input = await this.#currentTwinKnowledgeInput(owner, twinId, groupId, expected.agentRevision);
    if (input === null) fail("CONFLICT");
    if (!current()) fail("CONFLICT");
    return createTwinKnowledgeAdmissionSnapshot(input).fingerprint;
  }

  #nextTwinKnowledgeEpoch(requestId: string): number {
    const next = (this.#twinKnowledgeEpochs.get(requestId) ?? 0) + 1;
    this.#twinKnowledgeEpochs.set(requestId, next);
    return next;
  }

  #releaseTwinKnowledge(request: PersonalAdmittedRequest): void {
    const twin = request.source.digitalTwin;
    if (!twin?.knowledge) return;
    const requestId = request.requestId, draft = this.#store.digitalTwins().deliveryForTask(requestId);
    const draftNeedsProof = draft !== null && draft.expiresAt > Date.now()
      && (draft.status === "pending" || draft.status === "awaiting_approval" || draft.status === "sending");
    const active = twin.version === 2 && twin.twinId
      ? this.#store.twinReceipts(() => null).active(twin.identity.ownerAccountId, twin.twinId).some(item => item.taskId === requestId)
      : this.#store.digitalTwins().activeForOwner(twin.identity.ownerAccountId).some(item => item.taskId === requestId);
    if (active || draftNeedsProof) return;
    this.#twinKnowledgeSyncProof.delete(requestId);
    // An in-flight older refresh still needs its epoch tombstone. Once no refresh
    // remains, both maps can be reclaimed without allowing an ABA generation reset.
    if ((this.#twinKnowledgePending.get(requestId) ?? 0) === 0) {
      this.#twinKnowledgeEpochs.delete(requestId);
      this.#twinKnowledgePending.delete(requestId);
    }
  }

  /** Fresh authority for asynchronous resume/result paths; legacy rows retain their original fence. */
  async #twinKnowledgeCurrent(request: PersonalAdmittedRequest): Promise<boolean> {
    const twin = request.source.digitalTwin;
    if (!twin?.knowledge) return true;
    const requestId = request.requestId, epoch = this.#nextTwinKnowledgeEpoch(requestId);
    this.#twinKnowledgePending.set(requestId, (this.#twinKnowledgePending.get(requestId) ?? 0) + 1);
    try {
      if (twin.version !== 2 || !twin.twinId) throw new Error("twin_knowledge_invalid");
      const input = await this.#currentTwinKnowledgeInput(twin.identity.ownerAccountId, twin.twinId, twin.groupId, request.agent.revision);
      if (input === null || !isTwinKnowledgeAdmissionCurrent(twin.knowledge, input)) throw new Error("twin_knowledge_changed");
      if (this.#twinKnowledgeEpochs.get(requestId) !== epoch) return false;
      this.#twinKnowledgeSyncProof.set(requestId, normalizeTwinKnowledgeSnapshot(twin.knowledge));
      return true;
    } catch {
      if (this.#twinKnowledgeEpochs.get(requestId) === epoch) this.#twinKnowledgeSyncProof.delete(requestId);
      return false;
    } finally {
      const pending = (this.#twinKnowledgePending.get(requestId) ?? 1) - 1;
      if (pending <= 0) this.#twinKnowledgePending.delete(requestId); else this.#twinKnowledgePending.set(requestId, pending);
      try { this.#releaseTwinKnowledge(request); } catch { /* cleanup is best-effort */ }
    }
  }

  async #refreshTwinKnowledge(request: PersonalAdmittedRequest): Promise<boolean> {
    return await this.#twinKnowledgeCurrent(request) && this.#twinAuthorityLive(request);
  }

  /** Instance admission fixes the capture and active lock in the same durable transaction. */
  async admitDigitalTwinInstanceTask(input:{twinId:string;claim:import('./digital-twin/receipts.ts').TwinInstanceTriggerClaim;agent:PersonalRequestAgent}):Promise<PersonalTaskView> {
    const {twinId,claim,agent}=input,owner=agent.ownerAccountId,instances=this.#store.twinInstances();
    const revision=(user:string,id:string)=>user===owner&&id===agent.agentId&&this.#resolveAgent(owner,agent)!==null?agent.revision:null;
    const check=()=>{const instance=instances.get(owner,twinId),group=instances.listGroups(owner,twinId).find(g=>g.id===claim.groupId);
      if(!instance?.enabled||instance.archivedAt!==null||instance.agentId!==agent.agentId||claim.agentId!==agent.agentId||claim.agentRevision!==agent.revision||!group?.enabled||group.conversationId!==claim.record.conversationId||!this.#twinIdentityLive(instance.identity)||Date.now()>=claim.expiresAt)fail("CONFLICT");
      if(claim.triggerReason==='content_monitor'){
        const evaluationId=claim.evaluationId??'';
        if(!group.monitorEnabled||group.monitorAction!==claim.monitorAction||claim.groupRevision!==group.revision||!/^[a-f0-9]{32}$/u.test(evaluationId))fail("CONFLICT");
        const evaluation=this.#store.twinMonitorStore(revision).get(evaluationId);
        if(!evaluation||evaluation.state!=='queued'||evaluation.twinId!==twinId||evaluation.groupId!==group.id||evaluation.groupRevision!==group.revision||evaluation.monitorAction!==group.monitorAction)fail("CONFLICT");
      }
      if(!this.#twinTargetReady(owner,group,this.#target(owner)))throw new TwinAdmissionInvalidError("resource_unavailable");
      const scope=group.shareScope,empty=!scope.plugins.length&&!scope.mcp.length&&!scope.skills.items.length&&!scope.confirmations.length;
      if(!empty && this.#twinHost?.resourcesCurrent(owner,group)!==true)throw new TwinAdmissionInvalidError("resource_unavailable");
      const policy=this.#resolveAgent(owner,agent);if(!policy)fail("UNAVAILABLE");return {instance,group,policy};};
    const {instance,group}=check(),trigger=claim.record;
    const scope=createHash("sha256").update(JSON.stringify([twinId,instance.identity])).digest("hex");
    const key=createHash("sha256").update(JSON.stringify([twinId,instance.identity,group.conversationId,trigger.messageId,agent.ownerAccountId,agent.agentId])).digest("hex");
    const source:PersonalRequestSource={provider:"digital_twin",connectionScope:`twin:${scope}`,conversationId:group.conversationId,messageId:trigger.messageId};
    const replay=this.#store.findDigitalTwinReplay(owner,key),storedTwin=replay?.request.source.digitalTwin;
    if(replay && (storedTwin?.version!==2 || storedTwin.twinId!==twinId || storedTwin.groupId!==group.id || storedTwin.scopeFingerprint!==group.shareScope.fingerprint
      || storedTwin.configRevision!==instance.revision || storedTwin.groupRevision!==group.revision || storedTwin.replyMode!==group.replyMode
      || replay.request.agent.ownerAccountId!==owner || replay.request.agent.agentId!==agent.agentId || replay.request.agent.revision!==agent.revision
      || replay.requester?.subject_id!==trigger.senderId || replay.requester?.organization_id!==instance.identity.organizationId))fail("CONFLICT");
    if(replay && (!storedTwin || replay.request.source.provider!=="digital_twin" || replay.request.source.conversationId!==source.conversationId || replay.request.source.messageId!==source.messageId))fail("CONFLICT");
    if(replay && claim.triggerReason==='content_monitor' && (storedTwin?.triggerReason!=='content_monitor' || storedTwin.monitorAction!==claim.monitorAction || storedTwin.evaluationId!==claim.evaluationId || storedTwin.groupRevision!==claim.groupRevision))fail("CONFLICT");

    // Only the host's trusted catalog can mint a snapshot. Replay always compares the original bytes of authority.
    let knowledgeInput:TwinKnowledgeAdmissionInput|null=null;
    if(storedTwin?.knowledge!==undefined||!replay)
      knowledgeInput=await this.#currentTwinKnowledgeInput(owner,twinId,group.id,replay?.request.agent.revision??agent.revision);
    let knowledge:TwinKnowledgeSnapshot|undefined;
    if(storedTwin?.knowledge!==undefined){
      if(knowledgeInput===null||!isTwinKnowledgeAdmissionCurrent(storedTwin.knowledge,knowledgeInput))fail("CONFLICT");
      knowledge=normalizeTwinKnowledgeSnapshot(storedTwin.knowledge);
      if(claim.knowledgeFingerprint!==knowledge.fingerprint)fail("CONFLICT");
    }else if(replay){
      if(claim.knowledgeFingerprint!==undefined)fail("CONFLICT");
    }else if(knowledgeInput!==null){
      const snapshot=createTwinKnowledgeAdmissionSnapshot(knowledgeInput);
      if(claim.knowledgeFingerprint===snapshot.fingerprint)knowledge=snapshot;
      // A pre-knowledge queue row has no composite fingerprint. Only an
      // effective empty selection may retain that legacy authority; non-empty
      // selections must be reprepared and can never downgrade to this path.
      else if(claim.knowledgeFingerprint!==undefined||snapshot.effectiveRefs.length!==0)fail("CONFLICT");
    }else if(!replay)fail("CONFLICT");
    else if(claim.knowledgeFingerprint!==undefined)fail("CONFLICT");

    const receipts=this.#store.twinReceipts(revision);
    const records=replay?null:receipts.claimedMessages(owner,twinId,claim.token,Date.now());
    if(records && (records[0]?.messageId!==trigger.messageId || records[0]?.senderId!==trigger.senderId || records[0]?.conversationId!==group.conversationId))fail("CONFLICT");
    const payload=records?buildTwinBatchInput(records,receipts.context(owner,twinId,instance.identity,group.conversationId),{id:group.id,name:group.name,replyMode:group.replyMode,instructions:group.instructions,...(claim.triggerReason==='content_monitor'?{monitorAction:claim.monitorAction,evaluationId:claim.evaluationId}:{})}):null;
    const body=replay?.input??payload!.input;
    let batchFilesInboxId=storedTwin?.batchFilesInboxId;
    if(payload?.attachment){
      const files=this.storeTaskFiles(owner,key,[{filename:'group-batch.json',mime:'application/json',bytes:payload.attachment}]);
      batchFilesInboxId=mcpTaskMessageId(key,files);
    }
    const digitalTwin:NonNullable<PersonalRequestSource["digitalTwin"]>=storedTwin??{version:2,twinId,batchMessageIds:records!.map(record=>record.messageId),
      ...(batchFilesInboxId?{batchFilesInboxId}:{}),identity:instance.identity,configRevision:instance.revision,groupId:group.id,groupRevision:group.revision,
      replyMode:group.replyMode,agentId:agent.agentId,scopeFingerprint:group.shareScope.fingerprint,...(knowledge?{knowledge}:{}),...(claim.triggerReason?{triggerReason:claim.triggerReason}:{}),...(claim.triggerReason==='content_monitor'?{monitorAction:claim.monitorAction,evaluationId:claim.evaluationId}:{}),...(instance.additionalInstructions.trim()===''?{}:{additionalInstructions:instance.additionalInstructions.trim()})};
    const checkAuthority=()=>{const current=check();
      if(current.instance.revision!==digitalTwin.configRevision||current.instance.agentId!==digitalTwin.agentId||JSON.stringify(current.instance.identity)!==JSON.stringify(digitalTwin.identity)
        ||current.group.revision!==digitalTwin.groupRevision||current.group.replyMode!==digitalTwin.replyMode||current.group.shareScope.fingerprint!==digitalTwin.scopeFingerprint)fail("CONFLICT");
      return current;};
    checkAuthority();
    return this.#admitAndStart(owner,{agent:replay?.request.agent??agent,input:body,idempotencyKey:key},()=>{const current=checkAuthority();return {source,policy:replay?.request.policy??current.policy};},undefined,undefined,undefined,{
      requester:{kind:"twin_member",organizationId:instance.identity.organizationId,openDingTalkId:trigger.senderId,accountId:null,...(trigger.senderName?{displayName:twinExcerpt(trigger.senderName,256)}:{})},
      digitalTwin,twinInstanceClaim:{token:claim.token,agentRevision:revision},teamContext:serializeTeamContext(null),
    });
  }

  /** Bound to one owner by the trusted host. The caller owns durable result acknowledgement. */
  twinAdmissionPort(owner: string, agents: { list(owner: string): Array<{ ownerAccountId: string; agentId: string; revision: number }> }): import("./digital-twin/admission.ts").TwinAdmissionPort {
    const requestOf = (taskId: string) => {
      const request = this.#store.twinCleanupState(owner, taskId).request;
      if (request.source.provider !== "digital_twin" || request.source.digitalTwin?.identity.ownerAccountId !== owner) fail("NOT_FOUND");
      return request;
    };
    return {
      snapshot: taskId => {
        const request = requestOf(taskId), twin = request.source.digitalTwin;
        const requester = this.#store.readRequester(owner, taskId);
        if (!twin || requester?.kind !== "twin_member" || requester.organization_id !== twin.identity.organizationId || typeof requester.subject_id !== "string" || !requester.subject_id) fail("CONFLICT");
        return { ...twin, conversationId: request.source.conversationId, triggerMessageId: request.source.messageId,
          senderId: requester.subject_id, agentRevision: request.agent.revision };
      },
      admit: async ({ group, trigger }) => {
        if (group.identity.ownerAccountId !== owner) fail("NOT_FOUND");
        if (!this.#twinTargetReady(owner, group, this.#target(owner))) throw new TwinAdmissionInvalidError("resource_unavailable");
        if (!this.#twinIdentityLive(group.identity)) throw new TwinAdmissionInvalidError("identity_changed");
        const config = this.#store.digitalTwins().getConfig(owner);
        const selectedAgent = agents.list(owner).find(item => item.ownerAccountId === owner && item.agentId === config?.agentId);
        if (!selectedAgent) throw new TwinAdmissionInvalidError("agent_unavailable");
        const agent = { ownerAccountId: selectedAgent.ownerAccountId, agentId: selectedAgent.agentId, revision: selectedAgent.revision };
        try { if (this.#resolveAgent(owner, agent) === null) throw new TwinAdmissionInvalidError("agent_unavailable"); }
        catch { throw new TwinAdmissionInvalidError("agent_unavailable"); }
        if (this.#store.digitalTwins().triggerAgentRevision(group.identity, group.conversationId, trigger.messageId) !== agent.revision) throw new TwinAdmissionInvalidError("agent_changed");
        const view = await this.admitDigitalTwinTask({ group, trigger, agent });
        return { taskId: view.request.requestId };
      },
      cancel: async (taskId, _reason) => { requestOf(taskId); this.#store.revokeTwinForCleanup(owner, taskId); await this.#cancelAfterRevoke(owner, taskId); },
      resume: async taskId => {
        if (this.#execution === null || this.#tracked.has(taskId)) return;
        const initial = requestOf(taskId);
        if (!await this.#twinKnowledgeCurrent(initial) || !this.#twinAuthorityLive(initial) || this.#store.runtimeSlotPhase(owner, taskId) !== null) return;
        const target = this.#target(owner);
        const gate = await this.#gate(target);
        if (gate !== "open") return;
        const verified = !this.#rehearsal || this.#executor === null || await this.#executionTrusted(target);
        const twin = initial.source.digitalTwin;
        const group = twin && this.#resolveTwinGroup(twin);
        const scoped = group && (group.shareScope.plugins.length > 0 || group.shareScope.mcp.length > 0 || group.shareScope.skills.items.length > 0);
        if (!group || (this.#twinHost ? !await this.#twinHost.prepareForAdmission(owner, group) : scoped)) {
          this.#store.revokeTwinForCleanup(owner, taskId);
          await this.#cancelAfterRevoke(owner, taskId);
          return;
        }
        // Authority may have changed while the executor gate was checked.
        const current = requestOf(taskId);
        if (!await this.#twinKnowledgeCurrent(current) || !this.#twinAuthorityLive(current) || this.#tracked.has(taskId) || this.#store.runtimeSlotPhase(owner, taskId) !== null) return;
        const stored = this.#store.authoritativeRequest(owner, taskId);
        this.#start(owner, current, stored.input, true, verified, gate, undefined, target);
      },
      refresh: async taskId => { try { return await this.#refreshTwinKnowledge(requestOf(taskId)); } catch { return false; } },
      release: taskId => { try { this.#releaseTwinKnowledge(requestOf(taskId)); } catch { /* cleanup is best-effort */ } },
      isCurrent: taskId => { try { return this.#twinAuthorityLive(requestOf(taskId)); } catch { return false; } },
      isNoticeCurrent: draft => {
        try {
          const a = draft.authority;
          if (a.identity.ownerAccountId !== owner || !this.#store.digitalTwins().noticeCurrent(draft) || !this.#twinIdentityLive(a.identity) || this.#twinHost?.noticeTransportCurrent(owner, a.identity) !== true) return false;
          const selected = agents.list(owner).find(agent => agent.ownerAccountId === owner && agent.agentId === a.agentId && agent.revision === a.agentRevision);
          return !!selected && this.#resolveAgent(owner, { ownerAccountId: owner, agentId: a.agentId, revision: a.agentRevision }) !== null;
        } catch { return false; }
      },
      isResultCurrent: (taskId, digest) => {
        try {
          const request=requestOf(taskId);
          if (!this.#twinAuthorityLive(request) || !/^[a-f0-9]{64}$/.test(digest)) return false;
          const phase=this.#store.runtimeSlotPhase(owner,taskId);
          if (phase !== null && phase !== "closed") return false;
          const page=this.#runEventLog.readPage(taskId,0,Number.MAX_SAFE_INTEGER), terminal=page.events.at(-1);
          if (page.expired || page.next!==null || this.#runEventLog.owner(taskId)!==owner || this.#runEventLog.finalStatus(taskId)!=="completed"
            || terminal?.source.taskId!==taskId || terminal.event.kind!=="terminal" || terminal.event.code!=="completed" || terminal.event.resultOutputId===undefined) return false;
          const outputId=terminal.event.resultOutputId;
          const body=page.events.findLast(item=>item.event.kind==="body.commit" && item.event.outputId===outputId && item.event.purpose!=="progress" && item.event.text.trim()!=="");
          if (!body || body.source.taskId!==taskId || body.event.kind!=="body.commit") return false;
          const stored=safeResult(body.event.text);
          const view=this.#view(owner,taskId,false,false);
          return stored!==null && view.status==="completed" && view.result?.text===stored && createHash("sha256").update(stored,"utf8").digest("hex")===digest;
        } catch { return false; }
      },
      isIdentityCurrent: identity => {
        try {
          const config = this.#store.digitalTwins().getConfig(owner);
          return identity.ownerAccountId === owner && config?.enabled === true && JSON.stringify(config.identity) === JSON.stringify(identity) && this.#twinIdentityLive(identity);
        } catch { return false; }
      },
      currentAgent: identity => {
        try {
          if (identity.ownerAccountId !== owner) return null;
          const config = this.#store.digitalTwins().getConfig(owner);
          const agent = agents.list(owner).find(item => item.ownerAccountId === owner && item.agentId === config?.agentId);
          return agent && this.#resolveAgent(owner, agent) !== null ? { agentId: agent.agentId, revision: agent.revision } : null;
        } catch { return null; }
      },
      result: async taskId => {
        const current = requestOf(taskId);
        if (!await this.#twinKnowledgeCurrent(current) || !this.#twinAuthorityLive(current)) {
          const phase = this.#store.twinCleanupState(owner, taskId).phase;
          return { status: current.revokedAt !== null && (phase === null || phase === "closed") ? "cancelled" : "cancelling", text: null, reason: "authority_changed" };
        }
        const outcome = await this.channelTaskOutcome(owner, taskId);
        const latest = requestOf(taskId);
        if (!await this.#twinKnowledgeCurrent(latest) || !this.#twinAuthorityLive(latest)) return { status: "cancelling", text: null, reason: "authority_changed" };
        const phase = this.#store.runtimeSlotPhase(owner, taskId);
        // Collapse failed/cancelled cards immediately, but retain the admission lock until
        // the executor proves closure so the next batch cannot overlap unfinished work.
        if ((outcome.status === "completed" || outcome.status === "failed" || outcome.status === "cancelled") && phase !== null && phase !== "closed") {
          return { status: "closing", terminalStatus: outcome.status, text: null, reason: outcome.status === "completed" ? "runtime_closing" : outcome.reason ?? outcome.status };
        }
        return { status: outcome.status, text: outcome.status === "completed" ? outcome.resultText : null, reason: outcome.reason };
      },
    };
  }

  /**
   * Admits a task a channel (DingTalk) sender asked for. The caller has already resolved the sender to `userId`, validated the
   * installed Agent and chosen the policy; this does not consult the browser-oriented Agent directory. Web tasks only in rehearsal.
   */
  async admitChannelTask(userId: string, input: { publicConversation?: PublicConversation; source: PersonalRequestSource; agent: PersonalRequestAgent; input: string; policy: PersonalTaskPolicy; idempotencyKey: string; images?: readonly RuntimeImageAttachment[]; files?: readonly RuntimeFileAttachment[]; resultDelivery?: ResultDeliveryHint; session?: { key: string };
    /** Workbench-only owner execution, restricted to explicitly shared plugins. */
    delegation?: TaskDelegation;
    /** Who asked (the group member behind the run); omitted means the account itself. */
    requester?: RunRequester;
    /** The group installation the task came from (trusted coordinator only); enables that installation's skill grants. */
    installation?: { installationId: string; hostAccountId: string; conversationKind?: "direct" | "group" };
    /** The ledger intake's correlation id (one per inbound message); recorded on the new task's source. */
    correlationId?: string; scheduleOrigin?: ScheduleOrigin; loopRequestId?: string; requestId?: string;
    /** Trusted agent_call only: the run is a peer a delegated lead started, so the lead's task (not the requester account) is its requester and the lead's deadline caps it. */
    childOf?: { requestId: string; deadlineCapAt: number | null } }): Promise<PersonalTaskView> {
    if (input.childOf !== undefined && input.delegation === undefined) fail("INVALID_INPUT");
    if (input.source.provider !== "dingtalk" && input.source.provider !== "workbench" && !(input.source.provider === "routine" && input.scheduleOrigin)) fail("INVALID_INPUT");
    if (input.correlationId !== undefined && !CORRELATION_ID.test(input.correlationId)) fail("INVALID_INPUT");
    let delegation: TaskDelegation | undefined;
    if (input.delegation !== undefined) {
      const parsed = taskDelegationSchema.safeParse(input.delegation);
      if (!parsed.success || input.source.provider !== "workbench") fail("INVALID_INPUT");
      delegation = parsed.data;
      if (delegation.requester.subjectKind !== "account" || input.agent.ownerAccountId !== userId) fail("INVALID_INPUT");
    }
    if (this.#rehearsal) fail("UNAVAILABLE");
    let session: { key: string } | undefined;
    if (input.session !== undefined) {
      const key = (input.session as { key?: unknown } | null)?.key;
      if (typeof key !== "string" || !SESSION_KEY.test(key)) fail("INVALID_INPUT");
      session = { key };
    }
    return this.#admitAndStart(userId, { agent: input.agent, input: input.input, idempotencyKey: input.idempotencyKey }, () => ({ policy: delegation === undefined ? input.policy : { ...input.policy, actionIds: input.policy.actionIds.filter(id => delegation!.pluginIds.includes(catalogAction(id).provider) && catalogAction(id).approvalClass !== "caller_exact") }, source: input.source }), session, input.resultDelivery, taskImages(input.images ?? []),
      {
        ...(input.files?.length ? { files: taskFiles(input.files) } : {}),
        ...(delegation === undefined ? {} : { delegation, requester: input.childOf === undefined ? { kind: "account" as const, accountId: delegation.requester.subjectId } : { kind: "parent_task" as const, requestId: input.childOf.requestId } }),
        ...(input.childOf === undefined ? {} : { deadlineCapAt: input.childOf.deadlineCapAt }),
        ...(input.scheduleOrigin === undefined ? {} : { schedule: input.scheduleOrigin }),
        ...(input.publicConversation === undefined ? {} : { publicConversation: input.publicConversation }),
        ...(delegation !== undefined || input.requester === undefined ? {} : { requester: input.requester }),
        ...(input.installation === undefined || (input.source.provider !== "dingtalk" && !input.scheduleOrigin) ? {} : { installation: input.installation }),
        ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
        ...(input.requestId === undefined && input.loopRequestId === undefined ? {} : { requestId: input.requestId ?? input.loopRequestId }),
      });
  }

  /**
   * Admits a task an authenticated A2A client (inbound endpoint) asked for. `userId` is the access key's bound account; the caller
   * has already checked the key's Agent grant and the ingress-specific publication policy. Sequential tasks sharing the same
   * `(connectionScope, conversationId)` reuse one durable executor session so multi-turn A2A chats keep context, while distinct
   * callers or contexts stay isolated.
   */
  async admitA2aTask(userId: string, input: { source: PersonalRequestSource; agent: PersonalRequestAgent; input: string; idempotencyKey: string }): Promise<PersonalTaskView> {
    if (input.source.provider !== "a2a") fail("INVALID_INPUT");
    if (this.#rehearsal) fail("UNAVAILABLE");
    const allowEmptyPolicy = this.#resolveAgent(userId, input.agent)?.actionIds.length === 0;
    const sessionKey = a2aConversationSessionKey(
      userId,
      input.agent.ownerAccountId,
      input.agent.agentId,
      input.source.connectionScope,
      input.source.conversationId,
    );
    return this.#admitAndStart(userId, { agent: input.agent, input: input.input, idempotencyKey: input.idempotencyKey }, (data) => {
      const policy = this.#resolveAgent(userId, data.agent);
      if (policy === null) fail("UNAVAILABLE");
      const activeCollision = [...this.#tracked.values()].some(tracked => {
        if (tracked.sessionKey !== sessionKey || tracked.final !== null || tracked.retired) return false;
        try { return this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).source.messageId !== input.source.messageId; }
        catch { return true; }
      });
      const parkedCollision = !activeCollision && this.#store.parks().list(1_000).some(park => {
        if (park.sessionKey !== sessionKey) return false;
        try { return this.#store.readRequest(park.userId, park.requestId).source.messageId !== input.source.messageId; }
        catch { return true; }
      });
      if (activeCollision || parkedCollision) throw new PersonalControlError("conversation_busy");
      const { a2aAccess: _untrusted, ...source } = input.source;
      const full = this.#a2aGrantOf(userId, input.agent.agentId, source.connectionScope)?.full === true;
      return { policy, source: full ? { ...source, a2aAccess: "full" as const } : source };
    }, { key: sessionKey }, undefined, undefined, { allowEmptyPolicy, requester: { kind: "a2a_key", tokenId: a2aTokenId(input.source.connectionScope) } });
  }

  /**
   * Admits one Run of an external-task connector as an ordinary personal task of the Agent's owner. The idempotency key makes a
   * replay return the original task. The Agent is the owner's own current revision; a missing or disabled Agent is NOT_FOUND.
   */
  async admitConnectorTask(userId: string, input: { agentId: string; input: string; idempotencyKey: string; origin: { instanceId: string; taskId: string; runSeq: number; externalUrl: string | null } }): Promise<PersonalTaskView> {
    if (!featureEnabled("task-connector")) fail("UNAVAILABLE");
    if (this.#rehearsal || this.#execution === null) fail("UNAVAILABLE");
    if (!/^[a-z][a-z0-9-]{0,63}$/u.test(input.origin.instanceId) || !Number.isSafeInteger(input.origin.runSeq) || input.origin.runSeq < 0 || input.origin.taskId === "" || input.idempotencyKey === "") fail("INVALID_INPUT");
    const current = (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ownerAccountId: userId, agentId: input.agentId, revision: 0 });
    if (current === null || !current.enabled || current.kind !== "local") fail("NOT_FOUND");
    const agent: PersonalRequestAgent = { ownerAccountId: userId, agentId: input.agentId, revision: current.revision };
    // Like a task created on the task page: an Agent with no personal actions is still a valid executor.
    const allowEmptyPolicy = (this.#resolveAgent(userId, agent)?.actionIds.length ?? 1) === 0;
    return this.#admitAndStart(userId, { agent, input: input.input, idempotencyKey: input.idempotencyKey }, (data) => {
      const policy = this.#resolveAgent(userId, data.agent);
      if (policy === null) fail("UNAVAILABLE");
      return { policy, source: { provider: "connector", connectionScope: `connector:${input.origin.instanceId}`, conversationId: input.origin.taskId, messageId: `run:${input.origin.runSeq}` } };
    }, undefined, undefined, undefined, allowEmptyPolicy ? { allowEmptyPolicy: true } : undefined);
  }

  /** One page of the user-visible run events of a task of `userId`; a foreign or unknown task is NOT_FOUND. */
  taskEventsPage(userId: string, taskId: string, after: number, limit: number): ReturnType<RunEventLog["readPage"]> {
    userId = this.#historyOwner(userId, taskId);
    guarded(() => this.#store.readRequest(userId, taskId));
    return this.#runEventLog.readPage(taskId, after, limit);
  }

  chatProgress(userId: string, taskId: string): ReturnType<RunEventLog["progressNotes"]> {
    guarded(() => this.#store.readRequest(this.#historyOwner(userId, taskId), taskId));
    return this.#runEventLog.progressNotes(taskId);
  }

  chatSteers(userId: string, taskId: string): ReturnType<RunEventLog["steerMessages"]> {
    guarded(() => this.#store.readRequest(this.#historyOwner(userId, taskId), taskId));
    return this.#runEventLog.steerMessages(taskId);
  }

  chatAgentExchanges(userId: string, agentId: string): ReturnType<ReturnType<PersonalControlStore["collaboration"]>["chatAgentExchanges"]> {
    return this.#store.collaboration().chatAgentExchanges(userId, agentId, 60);
  }

  /** Inbound A2A task records (same control database). */
  a2aInbound(): ReturnType<PersonalControlStore["a2aInbound"]> { return this.#store.a2aInbound(); }

  /** Revisions a task published (the inbound A2A projection announces them); empty without the artifact store. */
  artifactsFor(requestId: string): ReturnType<ArtifactStore["listByProducer"]> { return this.#artifacts === null ? [] : this.#artifacts.listByProducer(requestId); }
  /** The managed artifact store (null when collaboration is off); host-only, never reachable from a run. */
  artifactStore(): ArtifactStore | null { return this.#artifacts; }
  /** Bytes of an available revision for a capability link; null when it is gone. */
  artifactForLink(revisionId: string): ReturnType<ArtifactStore["readForLink"]> | null {
    try { return this.#artifacts?.readForLink(revisionId) ?? null; } catch { return null; }
  }
  /** Download links of artifacts served to A2A peers (same control database). */
  a2aArtifactLinks(): ReturnType<PersonalControlStore["a2aArtifactLinks"]> { return this.#store.a2aArtifactLinks(); }

  #retainsA2aDirectRun(taskId: string): boolean {
    const row = this.#a2aDirect?.get(taskId);
    return row !== undefined && row !== null && (row.state === "queued" || row.state === "running" || row.state === "waiting_for_input" || row.state === "waiting_for_approval");
  }

  /** Installs the "keep this task's run events" hook (a consumer that projects the log, built after the service). */
  setRunEventRetain(retain: ((taskId: string) => boolean) | null): void {
    this.#runEventLog.setRetain(taskId => this.#store.digitalTwins().retainsRun(taskId) || this.#retainsA2aDirectRun(taskId) || retain?.(taskId) === true || this.#transferredRun(taskId) !== null);
  }

  /** Live personal tasks that are parked waiting for a work account (operator health). In-memory by nature: a hold is not durable. */
  waitingForAccount(): Array<{ userId: string; requestId: string; providers: string[] }> {
    const result: Array<{ userId: string; requestId: string; providers: string[] }> = [];
    for (const tracked of this.#tracked.values()) {
      if (tracked.final !== null || this.#waiters?.pending(tracked.requestId) !== "waiting_for_account") continue;
      try { result.push({ userId: principalAccountId(tracked.authority), requestId: tracked.requestId, providers: this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).accountPins.map(pin => pin.provider) }); }
      catch { /* a request that cannot be read is not reported as waiting */ }
    }
    return result;
  }
  activeAuthProviders(userId: string, now: number): ReadonlySet<string> { return this.#store.activeAuthProviders(userId, now); }

  setLoopLeaseGuard(guard: (() => boolean) | null): void { this.#loopLeaseGuard=guard; }

  /** Binds the conversation side of detached dispatch (the channel coordinator); without it `agent_call.submit` refuses `detached`. */
  bindDetachedChannel(channel: DetachedChannel | null): void { this.#detachedChannel = channel; }
  /** The follow-up owed for one detached call, `wait` while its lead still runs, or `skip` when none is owed. */
  detachedFollowup(callId: string): DetachedFollowup | "wait" | "skip" { return this.#agentCalls?.followupFor(callId) ?? "skip"; }
  /** The identity of a detached call for validating its follow-up; null for any other call. */
  detachedCallInfo(userId: string, callId: string): { parentRequestId: string; chainId: string; callerOwnerAccountId: string; callerAgentId: string; state: string } | null {
    try {
      const call = this.#store.collaboration().get(userId, callId);
      return call === null || !call.detached ? null : { parentRequestId: call.parentRequestId, chainId: call.chainId, callerOwnerAccountId: call.callerOwnerAccountId, callerAgentId: call.callerAgentId, state: call.state };
    } catch { return null; }
  }
  /** Detached calls of one chain, for counting the follow-up turns it has caused. */
  detachedChain(chainId: string): string[] {
    try { return this.#store.collaboration().detachedInChain(chainId).map(call => call.callId); } catch { return []; }
  }
  /** The user's detached calls that are still running (any lead conversation), for the conversation to pick its own out. */
  unsettledDetachedCalls(userId: string): Array<{ callId: string; parentRequestId: string }> {
    try { return this.#store.collaboration().unsettledDetached(userId, 200).map(call => ({ callId: call.callId, parentRequestId: call.parentRequestId })); } catch { return []; }
  }
  /** Cancels detached calls on the host's behalf; their leads are not sent a follow-up. */
  async cancelDetachedCalls(userId: string, callIds: readonly string[]): Promise<void> { await this.#agentCalls?.cancelDetached(userId, callIds); }
  /**
   * After a restart: detached calls whose child run this process no longer has settle as failed (the same outcome a read of such a task
   * reports), and calls that settled recently are offered to the conversation again; its ledger decides whether a follow-up is still owed.
   */
  reconcileDetachedCalls(now: number = Date.now()): void {
    const calls = this.#agentCalls;
    if (calls === null) return;
    try {
      const store = this.#store.collaboration();
      for (const call of store.unsettledDetachedAll(500)) {
        const child = call.childRequestId;
        // A child that is durably parked on a question is alive: it waits for its answer (C1b), it is not lost.
        if (call.childKind !== "personal" || (child !== null && (this.#tracked.has(child) || this.#parkOf(child) !== null))) continue;
        if (child === null) { calls.settleLost(call.callId, "child_start_failed"); continue; }
        let view: PersonalTaskView | null = null;
        try { view = this.#view(call.userId, child, false, false); } catch { /* an unreadable child is lost */ }
        const status = view?.status;
        if (status === "completed") calls.onChildFinal(child, "completed", view?.result?.text ?? null, null);
        else if (status === "cancelled") calls.onChildFinal(child, "cancelled", null, null);
        else calls.onChildFinal(child, "failed", null, isInterruptedReason(this.#terminalReason(child)) ? INTERRUPTED_BY_RESTART : "console_restarted");
      }
      for (const call of store.recentDetachedAll(now - DETACHED_FOLLOWUP_WINDOW_MS, 500)) {
        if (call.state !== "running" && call.state !== "submitted") calls.onChildSettledAgain(call.callId);
      }
    } catch { /* reconciliation is best effort; a later read of the call still reports the truth */ }
  }
  /** Parent-only loop storage; callers must independently authorize the conversation. */
  loops(): import("../../loops/store.ts").LoopStore { return this.#store.loops(); }

  /** Direct task loops retain their admitted requester, entry grants and team, not an owner-only substitute. */
  #personalLoopRequest(loop: import("../../loops/store.ts").LoopRecord): PersonalAdmittedRequest | null {
    const frozen = loop.source as { request?: PersonalTaskRequest } | null;
    const ref = frozen?.request;
    if (!ref || !["web", "mcp", "agent"].includes(ref.source?.provider) || ref.agent?.agentId !== loop.agentId) return null;
    try {
      const request = this.#store.readRequest(ref.userId, ref.requestId);
      return request.revokedAt === null && request.agent.agentId === loop.agentId
        && request.agent.ownerAccountId === ref.agent.ownerAccountId && request.source.provider === ref.source.provider
        ? request : null;
    } catch { return null; }
  }

  /** Resolve the current execution permission without widening a captured publication into the caller's ambient scope. */
  #loopPolicy(request: PersonalAdmittedRequest): { agent: PersonalRequestAgent; policy: PersonalTaskPolicy } | null {
    if (!this.#execution || !this.#isUserEnabled(request.userId) || !this.#isUserEnabled(request.agent.ownerAccountId)) return null;
    const requester = requesterFromStored(this.#store, request.userId, request.requestId);
    if (requester?.kind === "parent_task") {
      const parent = this.#tracked.get(requester.requestId);
      if (!parent || principalAccountId(parent.authority) !== request.userId || parent.final !== null || parent.retired || this.#revoked(parent)
        || (parent.deadlineAt !== null && parent.deadlineAt <= Date.now())) return null;
    }
    const definition = (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ...request.agent, revision: 0 });
    if (!definition?.enabled || definition.kind !== "local" || !definition.continuousTask.enabled) return null;
    const agent = { ...request.agent, revision: definition.revision };
    const ref = request.source.mcpEntry;
    if (ref) {
      this.#entryKnowledge(request); // Exact publication revision/fingerprint, even when no KB is selected.
      const entry = this.#mcpEntries.getById(ref.entryId);
      if (!entry || entry.agentRevision !== definition.revision || !this.mcpEntryUsable(entry, request.userId).ok
        || (this.#mcpEntries.isGuest(request.userId) && (!entry.anonymousExecution || entry.audience !== "public"))) return null;
      const policy = this.#resolveAgent(entry.ownerAccountId, agent);
      if (!policy) return null;
      return { agent, policy: { ...policy, actionIds: policy.actionIds.filter(id => {
        const capability = entry.capabilities.plugins.find(item => item.pluginId === catalogAction(id).provider);
        return capability !== undefined && shareLevelRank(shareLevelOfAction(id)) <= shareLevelRank(capability.level);
      }) } };
    }
    const policy = this.#resolveAgent(request.userId, agent);
    return policy === null ? null : { agent, policy };
  }

  personalLoopAuthorized(loop: import("../../loops/store.ts").LoopRecord): boolean {
    try {
      const request = this.#personalLoopRequest(loop);
      return request !== null && this.#loopPolicy(request) !== null && (this.#loopLeaseGuard?.() ?? true);
    } catch { return false; }
  }

  /** The scheduler supplies a claimed generation; the ordinary admission path performs execution and closure. */
  async admitPersonalLoopCycle(loop: import("../../loops/store.ts").LoopRecord): Promise<void> {
    const request = this.#personalLoopRequest(loop);
    if (!request || !loop.requestId || !this.verifyLoopCycle({ loopId: loop.loopId, generation: loop.generation, requestId: loop.requestId })
      || !this.personalLoopAuthorized(loop)) throw new Error("loop_source_changed");
    const resolved = this.#loopPolicy(request);
    if (!resolved) throw new Error("loop_source_changed");
    const deadlineCapAt = (loop.source as { deadlineCapAt?: number | null }).deadlineCapAt ?? null;
    if (deadlineCapAt !== null && deadlineCapAt <= Date.now()) throw new Error("loop_deadline_expired");
    const steering = this.#store.loops().pendingSteering(loop.loopId);
    const text = loopCycleInput(loop, steering.map(item => item.text));
    const idempotencyKey = `loop:${loop.loopId}:${loop.generation}`;
    const source: PersonalRequestSource = {
      provider: request.source.provider, connectionScope: request.source.connectionScope, conversationId: request.source.conversationId,
      messageId: createHash("sha256").update(idempotencyKey).digest("hex"),
      ...(request.source.mcpEntry === undefined ? {} : { mcpEntry: request.source.mcpEntry }),
    };
    const view = await this.#admitAndStart(request.userId, { agent: resolved.agent, input: text, idempotencyKey },
      () => {
        if (!this.verifyLoopCycle({ loopId: loop.loopId, generation: loop.generation, requestId: loop.requestId! })
          || !this.personalLoopAuthorized(loop)) throw new Error("loop_source_changed");
        return { policy: resolved.policy, source };
      }, { key: loop.sessionKey }, undefined, undefined,
      { requestId: loop.requestId, deadlineCapAt, requester: requesterFromStored(this.#store, request.userId, request.requestId) ?? { kind: "account", accountId: request.userId },
        ...(request.source.ingressContext === undefined ? {} : { ingressContext: request.source.ingressContext }),
        allowEmptyPolicy: resolved.policy.actionIds.length === 0, teamContext: request.teamContext ?? serializeTeamContext(null) });
    if (["unavailable", "failed", "cancelled"].includes(view.status)) throw new Error("loop_admission_not_started");
    this.#store.loops().acknowledgeSteering(loop.loopId, loop.generation, steering.map(item => item.messageId));
  }

  /** The personal identity a loop's source is bound to; null means this surface cannot attribute it. */
  #loopPrincipal(loop: import("../../loops/store.ts").LoopRecord): string | null {
    const frozen = loop.source as {
      request?: { userId?: unknown; agent?: { ownerAccountId?: unknown } };
      intake?: { userId?: unknown };
    } | null;
    const userId = frozen?.request?.userId ?? frozen?.intake?.userId;
    return typeof userId === "string" && userId !== "" ? userId : null;
  }

  /** The one personal-memory service of this host, built over the same manager that injects and learns; null when the feature is off. */
  personalMemoryService(): PersonalMemoryService | null {
    if (this.#personalMemory === undefined || !featureEnabled("personal-memory")) return null;
    this.#memoryService ??= createPersonalMemoryService({
      manager: this.#personalMemory,
      ...(this.#memoryDream === undefined ? {} : { dream: this.#memoryDream }),
      skillLibrary: accountId => this.#execution === null ? null : SkillLibrary.open(prepareAccountTenant(this.#execution.paths, accountId).root),
      ...(this.#groupDirectory === undefined ? {} : { groups: this.#groupDirectory }),
    });
    return this.#memoryService;
  }

  /** Continuous tasks whose own source belongs to this principal; other conversation kinds stay behind their own gates. */
  listLoops(userId: string): Array<Record<string, unknown>> {
    guarded(() => this.#store.accounts(userId));
    return this.#store.loops().all().filter(loop => this.#loopPrincipal(loop) === userId).slice(0, 50).map(loopView);
  }

  /** Pause/resume/stop one attributed loop. The revision is mandatory; a stale one never guesses intent. */
  /** The pacing policy (通知节奏) of the caller's own Agent or schedule: the control plane's `get_attention_policy` as the account's app door. */
  async attentionPolicy(userId: string, target: { agentId?: string; scheduleId?: string }): Promise<Record<string, unknown>> {
    const wiring = this.#admin;
    if (wiring === null) fail("UNAVAILABLE");
    const principal: ControlPrincipal = { userId, displayName: this.#ownerDisplayName?.(userId) ?? userId, preset: "management", channel: "app" };
    const base = wiring!.context(principal);
    if (base === null) fail("UNAVAILABLE");
    const outcome = await executeControlTool("get_attention_policy", { ...(target.agentId === undefined ? {} : { ref: `${userId}/${target.agentId}` }), ...(target.scheduleId === undefined ? {} : { scheduleId: target.scheduleId }) }, base!);
    return attentionResult(outcome.isError, outcome.payload);
  }
  /** Changes it as an applied Change of the owner's app door (undoable from the receipt); the validation and authority are the tool's own. */
  async setAttentionPolicy(userId: string, target: { agentId?: string; scheduleId?: string }, change: Record<string, unknown>): Promise<Record<string, unknown>> {
    const caller: ControlPrincipal = { userId, displayName: this.#ownerDisplayName?.(userId) ?? userId, preset: "management", channel: "app" };
    const args = { ...change, ...(target.agentId === undefined ? {} : { ref: `${userId}/${target.agentId}` }), ...(target.scheduleId === undefined ? {} : { scheduleId: target.scheduleId }) };
    const done = await this.submitChange(caller, "set_attention_policy", args);
    if (done.kind === "refused") return attentionResult(true, { code: done.code, message: done.message });
    if (done.kind === "pending") fail("UNAVAILABLE");
    const { previous: _previous, changed: _changed, changes: _changes, ...view } = (done as { result: Record<string, unknown> }).result;
    return { ...view, changeId: done.change.changeId };
  }

  async controlLoop(userId: string, loopId: string, expectedRevision: number, action: "pause" | "resume" | "stop"): Promise<Record<string, unknown>> {
    guarded(() => this.#store.accounts(userId));
    const loop = this.#store.loops().get(loopId);
    if (loop === null || this.#loopPrincipal(loop) !== userId) throw new PersonalControlError("NOT_FOUND", "Continuous task not found.");
    if (action === "resume") {
      const frozen = loop.source as { request?: { agent?: { ownerAccountId?: unknown } } } | null;
      const owner = typeof frozen?.request?.agent?.ownerAccountId === "string" ? frozen.request.agent.ownerAccountId : null;
      const agent = owner === null || this.#execution === null ? null
        : (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ownerAccountId: owner, agentId: loop.agentId, revision: 0 });
      if (agent === null || !agent.enabled || agent.kind !== "local" || !agent.continuousTask.enabled) {
        throw new PersonalControlError("INVALID_INPUT", "Continuous tasks are disabled for this Agent.");
      }
    }
    let updated: import("../../loops/store.ts").LoopRecord;
    try { updated = this.#store.loops().control(loopId, expectedRevision, action, Date.now()); }
    catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "not_found") throw new PersonalControlError("NOT_FOUND", "Continuous task not found.");
      throw new PersonalControlError("CONFLICT", "The continuous task changed or does not allow that transition.");
    }
    if (action === "stop" && updated.status === "stopping" && updated.requestId !== null) {
      try { await this.cancelTask(userId, updated.requestId); } catch { /* the stop remains requested */ }
    }
    return loopView(updated);
  }
  verifyLoopCycle(origin: {loopId:string;generation:number;requestId:string}): boolean {
    const row=this.#store.loops().get(origin.loopId);
    return row?.status === "running" && row.generation === origin.generation && row.requestId === origin.requestId;
  }
  /** The durable schedules of this service's control store (every method is scoped by user id). */
  #watchObserver: ((userId: string, event: WatchHostEvent | WakeRunStartedEvent) => void) | null = null;
  schedules(): PersonalScheduleStore { return this.#store.schedules(); }
  /**
   * Private MCP and knowledge use is fenced only when the result can be published through a channel ledger: a DingTalk
   * message, a Workbench task, or a schedule whose destination is a DingTalk conversation. A desktop schedule
   * (`agent_thread` or `task_page`) has no channel intake. `protectKnowledge` throws there, and the run stops before
   * the model with `personal_mcp_visibility_unavailable`. A schedule row that cannot be read stays fenced.
   */
  #needsChannelVisibilityFence(source: PersonalRequestSource): boolean {
    if (source.provider === "dingtalk" || source.provider === "workbench") return true;
    const origin = source.schedule;
    if (origin === undefined) return false;
    try {
      return this.schedules().occurrence(origin.scheduleId, origin.scheduledFor)?.destination.kind === "conversation";
    } catch { return true; }
  }
  watches(): PersonalWatchStore { return this.#store.watches(); }
  /** The wake queue of this service's control store (every method but the delivery pass's is scoped by user id). */
  wakes(): PersonalWakeStore { return this.#store.wakes(); }
  setWatchObserver(observer: ((userId: string, event: WatchHostEvent | WakeRunStartedEvent) => void) | null): void {
    this.#watchObserver = observer;
  }

  /**
   * Queues a finished Watch's wake for its `agent_thread` conversation (durable; the same `source` never queues twice). The delivery pass then admits it as
   * a foreground turn of that conversation. Returns whether a row was written (false: already queued, or the queue is unavailable and the caller falls back).
   */
  enqueueWatchWake(userId: string, input: WatchWakeEnqueue): boolean {
    if (this.#rehearsal) return false;
    try {
      const wakeId = randomUUID();
      const row = this.#store.wakes().enqueue({ wakeId, userId, ownerAccountId: input.agent.ownerAccountId, agentId: input.agent.agentId, conversationId: input.conversationId,
        sourceKind: "watch", sourceKey: input.sourceKey, title: input.title, mission: input.mission, outcome: input.outcome, reason: input.reason, resultText: input.resultText,
        messageId: mcpTaskMessageId(`wake:${wakeId}`, []), now: Date.now() });
      if (row !== null) this.#kickWakesSoon();
      return true;
    } catch { return false; }
  }

  /** A run of a `run_in_background` schedule ended in an `agent_thread` conversation: queue the wake that tells that conversation's Agent (silent ends and other schedules queue nothing). */
  #enqueueBackgroundWake(tracked: Tracked, final: Final, reason: string): void {
    if (tracked.authority.requester.kind !== "schedule" || this.#rehearsal) return;
    try {
      const userId = principalAccountId(tracked.authority);
      const origin = this.#store.readRequest(userId, tracked.requestId).source.schedule;
      if (origin === undefined || !this.schedules().isBackground(origin.scheduleId)) return;
      const occurrence = this.schedules().occurrence(origin.scheduleId, origin.scheduledFor);
      if (!occurrence || occurrence.destination.kind !== "agent_thread" || occurrence.deliveryOutcome === "silent") return;
      const request = this.#store.readRequest(userId, tracked.requestId);
      const mission = occurrence.schedule?.message ?? "";
      const text = final === "completed" ? tracked.result?.text ?? tracked.finalBody ?? "" : tracked.finalBody ?? tracked.result?.text ?? "";
      const wakeId = randomUUID();
      this.#store.wakes().enqueue({ wakeId, userId, ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId, conversationId: occurrence.destination.conversationId,
        sourceKind: "background", sourceKey: `schedule:${origin.scheduleId}:${origin.scheduledFor}`, title: mission.split("\n").find(line => line.trim() !== "") ?? "", mission,
        outcome: final, reason: final === "completed" ? "completed" : reason, resultText: text, messageId: mcpTaskMessageId(`wake:${wakeId}`, []), now: Date.now() });
    } catch { /* the schedule run's own delivery record stays; the next finish of the run is idempotent on the source key */ }
  }

  /** The pass that admits pending wakes: now (after a short turn of the event loop), on a run finishing, and on the slow ticker. */
  #kickWakesSoon(): void {
    if (this.#shutdownStarted || this.#rehearsal) return;
    const timer = setTimeout(() => this.#kickWakes(), 0);
    timer.unref?.();
  }
  #kickWakes(): void {
    if (this.#shutdownStarted || this.#rehearsal) return;
    if (this.#wakePass !== null) { this.#wakeAgain = true; return; }
    this.#wakePass = (async () => {
      try { do { this.#wakeAgain = false; await this.#runWakePass(); } while (this.#wakeAgain); }
      catch { /* retried by the next trigger */ }
      finally { this.#wakePass = null; }
    })();
  }
  /** Test hook: runs a pass and resolves when no pass is left in flight. */
  async deliverWakes(): Promise<void> {
    this.#kickWakes();
    while (this.#wakePass !== null) await this.#wakePass;
  }
  async #runWakePass(): Promise<void> {
    const wakes = this.#store.wakes();
    wakes.expire(Date.now());
    for (const wake of wakes.pendingHeads()) {
      if (this.#shutdownStarted) return;
      await this.#deliverWake(wake);
    }
  }
  /**
   * Admits one wake as a foreground turn of its conversation, exactly as `#continueInterruptedDelivery` admits a successor turn (provider `mcp`, the conversation's
   * session, an idempotency key derived from the wake id). A busy conversation, a missing executor or any transient failure leaves it pending; only a condition that
   * cannot change (user disabled, Agent gone, the conversation belongs to another Agent) drops it, with the reason.
   */
  async #deliverWake(wake: WakeRecord): Promise<void> {
    const wakes = this.#store.wakes();
    const userId = wake.userId;
    if (!this.#isUserEnabled(userId)) { wakes.drop(userId, wake.wakeId, "user_disabled", Date.now()); return; }
    let resolved: PersonalTaskPolicy | null;
    try { resolved = this.#resolveAgent(userId, { ownerAccountId: wake.ownerAccountId, agentId: wake.agentId, revision: 1 }); }
    catch (error) { wakes.recordAttempt(userId, wake.wakeId, error instanceof Error ? error.message : "agent_lookup_failed", Date.now()); return; }
    if (resolved === null) { wakes.drop(userId, wake.wakeId, "agent_unavailable", Date.now()); return; }
    const agent = { ownerAccountId: wake.ownerAccountId, agentId: wake.agentId, revision: Math.max(1, resolved.revision) };
    try {
      const view = await this.createTask(userId, { agent, input: wakeNoticeText(wake), idempotencyKey: `wake:${wake.wakeId}` }, "mcp", { conversation: wake.conversationId });
      if (!wakes.markAdmitted(userId, wake.wakeId, view.request.requestId, Date.now())) return;
      try { this.#watchObserver?.(userId, { type: "conversation.run_started", conversationId: wake.conversationId, ownerAccountId: wake.ownerAccountId, agentId: wake.agentId, runId: view.request.requestId, origin: "wake" }); }
      catch { /* an event is a hint */ }
    } catch (error) {
      const code = error instanceof PersonalControlError ? error.code : error instanceof Error ? error.message : "admission_failed";
      if (code === "conversation_agent_mismatch") wakes.drop(userId, wake.wakeId, "conversation_agent_mismatch", Date.now());
      else wakes.recordAttempt(userId, wake.wakeId, String(code), Date.now());
    }
  }
  /** The wake a conversation run was admitted for (`{kind, title}`), or null for every ordinary run. */
  wakeOfRequest(userId: string, source: PersonalRequestSource): { kind: WakeSourceKind; title: string } | null {
    if (source.provider !== "mcp") return null;
    if (source.messageId.startsWith(TRANSFER_MESSAGE_PREFIX)) return this.#transferredRun(source.messageId.slice(TRANSFER_MESSAGE_PREFIX.length))?.wake ?? null;
    try {
      const row = this.#store.wakes().byMessageId(userId, source.messageId);
      return row === null ? null : { kind: row.sourceKind, title: row.title };
    } catch { return null; }
  }

  /** Admits a background Watch wake or agent_check run onto the originating thread/destination. */
  async admitWatchTask(userId: string, input: WatchWakeAdmission): Promise<PersonalTaskView> {
    if (this.#rehearsal || !this.#isUserEnabled(userId)) fail("UNAVAILABLE");
    const prePolicy = this.#resolveAgent(userId, input.agent);
    if (prePolicy === null) fail("UNAVAILABLE");
    return await this.#admitAndStart(
      userId,
      { agent: input.agent, input: input.input, idempotencyKey: input.occurrenceKey },
      (data) => {
        const policy = this.#resolveAgent(userId, data.agent);
        if (policy === null) fail("UNAVAILABLE");
        const conversationId = input.destination.kind === "agent_thread"
          ? apiConversationSourceId(input.destination.conversationId)
          : userId;
        return {
          policy,
          source: {
            provider: "routine",
            connectionScope: `watch:${input.watchId}`,
            conversationId,
            messageId: input.occurrenceKey,
          },
        };
      },
      undefined,
      undefined,
      undefined,
      {
        requester: { kind: "schedule", scheduleId: `watch:${input.watchId}` },
        watch: {
          watchId: input.watchId,
          mode: input.mode,
          ...(input.checkNumber === undefined ? {} : { checkNumber: input.checkNumber }),
        },
        ...(prePolicy.actionIds.length === 0 ? { allowEmptyPolicy: true } : {}),
      },
    );
  }
  /** Console creation uses the same current Agent authorization as an ordinary personal task. */
  assertScheduleCreate(userId: string, agent: PersonalRequestAgent): void {
    if (this.#rehearsal || !this.#isUserEnabled(userId)) fail("UNAVAILABLE");
    if (this.#resolveAgent(userId, agent) === null) fail("UNAVAILABLE");
  }

  /**
   * Admits one scheduled occurrence as an ordinary personal task (same admission, policy, executor, approvals and trace).
   * The source is a `routine` source unique per occurrence, so a re-fire of the same (schedule, time) is a no-op replay.
   * Conversation occurrences are admitted through the channel ledger; invalid bindings retain a task-page result.
   */
  async admitScheduledTask(userId: string, input: { scheduleId: string; scheduledFor: number; agent: PersonalRequestAgent; input: string }): Promise<PersonalTaskView> {
    if (this.#rehearsal) fail("UNAVAILABLE");
    if (!/^[0-9a-f-]{36}$/u.test(input.scheduleId) || !Number.isSafeInteger(input.scheduledFor)) fail("INVALID_INPUT");
    const occurrence = createHash("sha256").update(`${input.scheduleId}:${input.scheduledFor}`).digest("hex");
    const scheduled = this.schedules().occurrence(input.scheduleId, input.scheduledFor);
    const source = scheduled?.executionSource ?? (scheduled?.schedule ? this.#scheduleConversations?.executionSource(scheduled.schedule) : undefined);
    if (scheduled && !source) throw new Error("schedule_execution_source_unavailable");
    if (scheduled?.schedule && (scheduled.schedule.userId !== userId || scheduled.schedule.ownerAccountId !== input.agent.ownerAccountId || scheduled.schedule.agentId !== input.agent.agentId)) fail("UNAVAILABLE");
    if (source) this.schedules().captureOccurrenceSource(input.scheduleId, input.scheduledFor, source);
    if (source?.kind === "personal" && scheduled?.destination.kind === "conversation") throw new Error("schedule_execution_source_unavailable");
    const bound = source?.kind === "conversation" ? source : null;
    if (scheduled && !scheduled.schedule?.enabled) fail("UNAVAILABLE");
    if (bound && this.#admitScheduleConversation) {
      const requestId = await this.#admitScheduleConversation(userId, input);
      if (requestId !== null) return this.task(userId, requestId);
      // Losing source authority is terminal. A personal fallback would change the execution identity.
      throw new Error("schedule_admission_failed");
    }
    if (bound) throw new Error("schedule_execution_source_unavailable");

    const prePolicy = this.#resolveAgent(userId, input.agent);
    if (prePolicy === null) fail("UNAVAILABLE");
    const result = await this.#admitAndStart(userId, { agent: input.agent, input: input.input, idempotencyKey: occurrence }, (data) => {
      const policy = this.#resolveAgent(userId, data.agent);
      if (policy === null) fail("UNAVAILABLE");
      const conversationId = scheduled?.destination.kind === "agent_thread"
        ? apiConversationSourceId(scheduled.destination.conversationId)
        : userId;
      return { policy, source: { provider: "routine", connectionScope: `routine:${input.scheduleId}`, conversationId, messageId: occurrence } };
    }, undefined, undefined, undefined, { requester: { kind: "schedule", scheduleId: input.scheduleId },
      schedule: { scheduleId: input.scheduleId, scheduledFor: input.scheduledFor, userId },
      ...(prePolicy.actionIds.length === 0 ? { allowEmptyPolicy: true } : {}) });
    if (scheduled) {
      if (scheduled.destination.kind === "task_page") this.schedules().recordDelivery(input.scheduleId, input.scheduledFor, "delivered");
      const outcome = this.schedules().occurrence(input.scheduleId, input.scheduledFor)?.deliveryOutcome;
      if (outcome && outcome !== "pending" && this.schedules().deliveryNeedsTrace(input.scheduleId, input.scheduledFor)) {
        this.recordChannelStep(userId, result.request.requestId, { kind: "channel.schedule_delivery", title: "定时任务投递结果", detail: { outcome } });
        this.schedules().markDeliveryTraced(input.scheduleId, input.scheduledFor);
      }
    }
    return result;
  }

  /**
   * Triggers one enabled personal schedule immediately on demand, using the same routine execution source and delivery path.
   */
  async runScheduleNow(userId: string, scheduleId: string): Promise<PersonalTaskView> {
    if (this.#rehearsal || !this.#isUserEnabled(userId)) fail("UNAVAILABLE");
    const record = this.schedules().get(userId, scheduleId);
    if (record === null) fail("NOT_FOUND");
    this.assertScheduleGroupOwner(record, userId);
    if (!record.enabled) {
      throw new PersonalControlError("INVALID_INPUT", "Schedule is paused; resume it first before running now.");
    }
    const resolved = this.#resolveAgent(userId, { ownerAccountId: record.ownerAccountId, agentId: record.agentId, revision: 1 });
    if (resolved === null) fail("UNAVAILABLE");
    const agent = { ownerAccountId: record.ownerAccountId, agentId: record.agentId, revision: Math.max(1, resolved.revision) };
    const { scheduledFor } = this.schedules().enqueueManualRun(userId, scheduleId, Date.now());
    try {
      const view = await this.admitScheduledTask(userId, { scheduleId, scheduledFor, agent, input: record.message });
      this.schedules().resolveRun(scheduleId, scheduledFor, "created", { requestId: view.request.requestId }, Date.now());
      return view;
    } catch (error) {
      this.schedules().resolveRun(scheduleId, scheduledFor, "skipped", { reason: "manual_trigger_failed" }, Date.now());
      throw error;
    }
  }

  assertScheduleGroupOwner(record: import("./schedule-store.ts").ScheduleRecord, userId: string): void {
    if (record.destination.kind !== "conversation" || record.destination.conversationKind !== "group") return;
    if (!this.#scheduleConversations) throw new SelfExecutionError("self_schedule_forbidden", { reason: "not_shared_identity_owner" });
    this.#scheduleConversations.assertGroupOwner(record.destination, userId);
  }

  setScheduleConversations(delivery: ScheduleConversationDelivery, admit: (userId: string, input: { scheduleId: string; scheduledFor: number; agent: PersonalRequestAgent; input: string }) => Promise<string | null>): void {
    this.#scheduleConversations = delivery; this.#admitScheduleConversation = admit;
  }

  setChannelPublisher(publisher: ChannelPublisherPort | null): void { this.#channelPublisher = publisher; }
  /** Control store and plugin launch runtimes for the task-connector plugin resolver (host composition only; null in rehearsal). */
  connectorPluginAccess(): { store: PersonalControlStore; runtime: ConnectorPluginRuntimes } | null {
    return this.#pluginRuntimes === null ? null : { store: this.#store, runtime: this.#pluginRuntimes };
  }
  /** The task-connector runtime; until it is set (and the feature is on) Agent runs are not offered task_connector.*. */
  setTaskConnectorCreatePort(port: TaskConnectorCreatePort | null): void { this.#taskConnectorCreatePort = port; }
  /** Resolves the owner-assigned label (e.g. "QwenWork") for an inbound A2A invite token id. */
  setA2aInviteLabelResolver(resolver: ((userId: string, tokenId: string) => string | null) | null): void { this.#a2aInviteLabelResolver = resolver; }

  #resolveA2aCallerLabel(userId: string, tokenId: string): string | null {
    try { return this.#a2aInviteLabelResolver?.(userId, tokenId) ?? null; } catch { return null; }
  }

  /**
   * Whether an outside caller may still reach the Agent: its key is neither revoked nor expired, the contact is a friend the Agent is shared
   * with. Unset, nobody holds a grant.
   */
  setA2aCallerLive(live: ((userId: string, agentId: string, caller: string) => boolean) | null): void { this.#a2aCallerLive = live; }

  /** What the caller of an inbound run was granted, read now; null when nothing, when it cannot be granted anything, or when it lost its access. */
  #a2aGrantOf(ownerAccountId: string, agentId: string, connectionScope: string): A2aToolGrant | null {
    const caller = a2aToolCallerOf(connectionScope);
    if (caller === null) return null;
    try { return this.#a2aCallerLive?.(ownerAccountId, agentId, caller) === true ? this.#store.a2aToolGrants().get(ownerAccountId, agentId, caller) : null; } catch { return null; }
  }
  #a2aServerMatches(ownerAccountId: string): (serverId: string, fingerprint: string) => boolean {
    return (serverId, fingerprint) => {
      const config = readSettings(prepareAccountTenant(this.#execution!.paths, ownerAccountId).paths).mcpServers.find(item => item.serverId === serverId);
      return config !== undefined && a2aToolServerFingerprint(config) === fingerprint;
    };
  }
  /** The MCP tools of an inbound A2A run without a workspace: the read-level ones of the Agent's servers, and what the caller was granted. */
  #a2aToolLayer(tracked: Tracked, request: PersonalAdmittedRequest, serverIds: readonly string[]): PersonalSharedMcpLayer | null {
    const host = this.#execution?.mcp;
    if (!lookupSource(request.source) || request.agent.ownerAccountId !== request.userId || host === undefined) return null;
    let configured: string[] = [];
    try { configured = host.list(request.userId).map(server => server.serverId); } catch { /* unreadable settings: no server is open */ }
    return createA2aToolLayer({ ownerAccountId: request.userId, caller: a2aTokenId(request.source.connectionScope),
      readServerIds: serverIds.filter(id => id !== WEB_ACCESS_SERVER_NAME && configured.includes(id)), live: () => this.#lookupLive(tracked, request), current: () => this.#a2aGrantOf(request.userId, request.agent.agentId, request.source.connectionScope),
      serverMatches: this.#a2aServerMatches(request.userId) });
  }

  /** Whether an inbound run may still look things up: it is running, and its key or friendship still opens the Agent. */
  #lookupLive(tracked: Tracked, request: PersonalAdmittedRequest): boolean {
    const caller = a2aToolCallerOf(request.source.connectionScope);
    return tracked.final === null && !tracked.retired && !this.#revoked(tracked)
      && (caller === null || this.#a2aCallerLive === null || this.#a2aCallerLive(request.userId, request.agent.agentId, caller));
  }

  #ownedA2aAgent(userId: string, agentId: string): void {
    const load = this.#execution?.loadAgent ?? loadTenantAgentDefinition;
    if (this.#execution === null || load(this.#execution.paths, { ownerAccountId: userId, agentId, revision: 0 }) === null) fail("NOT_FOUND");
  }
  /** What each outside caller of an owned Agent was granted. */
  a2aToolGrants(userId: string, agentId: string): A2aToolGrantView[] {
    this.#ownedA2aAgent(userId, agentId);
    const matches = this.#a2aServerMatches(userId);
    return this.#store.a2aToolGrants().list(userId, agentId).map(grant => ({
      caller: grant.caller, full: grant.full, updatedAt: grant.updatedAt,
      servers: grant.servers.map(server => {
        let changed = true;
        try { changed = !matches(server.serverId, server.fingerprint); } catch { /* unreadable settings: shown as changed, and refused in a run too */ }
        return { serverId: server.serverId, changed, tools: server.tools };
      }),
    }));
  }
  /**
   * Replaces what one caller of an owned Agent may do. The level of every tool is read from the server now, so the owner grants what the
   * server says today; a tool that is gone, or one the server's settings do not allow, is refused.
   */
  async setA2aToolGrant(userId: string, agentId: string, caller: string, input: unknown): Promise<A2aToolGrantView[]> {
    this.#ownedA2aAgent(userId, agentId);
    if (!a2aToolCallerSchema.safeParse(caller).success) fail("NOT_FOUND");
    const parsed = a2aToolGrantInputSchema.safeParse(input);
    if (!parsed.success) throw new PersonalControlError("INVALID_INPUT", "The grant is not valid.");
    const empty = !parsed.data.full && parsed.data.servers.length === 0;
    if (!empty && this.#a2aCallerLive?.(userId, agentId, caller) !== true) throw new PersonalControlError("NOT_FOUND", "This caller has no access to the Agent.");
    const host = this.#execution!.mcp;
    const servers = await Promise.all(parsed.data.servers.map(async (item): Promise<A2aGrantedServer> => {
      const config = readSettings(prepareAccountTenant(this.#execution!.paths, userId).paths).mcpServers.find(server => server.serverId === item.serverId);
      if (host === undefined || config === undefined) throw new PersonalControlError("INVALID_INPUT", `MCP server ${item.serverId} is not configured.`);
      const listed = await host.tools(userId, item.serverId, undefined, { fresh: true });
      if (!listed.ok) throw new PersonalControlError("UNAVAILABLE", `MCP server ${item.serverId} is unavailable (${listed.reason}).`);
      return { serverId: item.serverId, fingerprint: a2aToolServerFingerprint(config), tools: item.tools.map(tool => {
        const found = listed.tools.find(candidate => candidate.name === tool.name);
        if (found === undefined || found.tier === "denied") throw new PersonalControlError("INVALID_INPUT", `Tool ${tool.name} of ${item.serverId} is not available.`);
        const unknown = Object.keys(tool.only ?? {}).find(name => found.textArguments?.includes(name) !== true);
        if (unknown !== undefined) throw new PersonalControlError("INVALID_INPUT", `Tool ${tool.name} has no text argument ${unknown}.`);
        return { name: tool.name, level: found.level, ...(tool.only === undefined || Object.keys(tool.only).length === 0 ? {} : { only: tool.only }) };
      }) };
    }));
    this.#store.a2aToolGrants().put(userId, agentId, caller, { full: parsed.data.full, servers });
    return this.a2aToolGrants(userId, agentId);
  }

  /** Reads the owner's global default and per-Agent inbound A2A routing policy (`inbox_only` / `context` / `thread`). */
  a2aInboundPolicyGet(userId: string): A2aInboundPolicySnapshot {
    return this.#store.a2aInbound().getInboundPolicy(userId);
  }

  /** Updates the global default and/or a single Agent's inbound A2A routing policy (`null` clears the override). */
  a2aInboundPolicySet(
    userId: string,
    patch: { defaultMode?: A2aInboundMode; agentId?: string; mode?: A2aInboundMode | null },
  ): A2aInboundPolicySnapshot {
    const store = this.#store.a2aInbound();
    if (patch.defaultMode !== undefined) {
      if (!isA2aInboundMode(patch.defaultMode)) fail("INVALID_INPUT");
      store.setDefaultInboundMode(userId, patch.defaultMode);
    }
    if (patch.agentId !== undefined) {
      if (patch.agentId === "" || patch.agentId === "*" || patch.agentId.length > 128) fail("INVALID_INPUT");
      if (patch.mode !== null && patch.mode !== undefined && !isA2aInboundMode(patch.mode)) fail("INVALID_INPUT");
      store.setAgentInboundMode(userId, patch.agentId, patch.mode ?? null);
    }
    return store.getInboundPolicy(userId);
  }

  /** Effective inbound A2A routing mode for one owned Agent. */
  effectiveA2aInboundMode(ownerAccountId: string, agentId: string): A2aInboundMode {
    return this.#store.a2aInbound().effectiveInboundMode(ownerAccountId, agentId);
  }

  /** Lists inbound A2A exchanges for one Agent owned by `userId` (L0 "Activity elsewhere"). Newest updated first. */
  a2aInboxList(
    userId: string,
    agent: { ownerAccountId: string; agentId: string },
    options?: { limit?: number; after?: string; caller?: string },
  ): { items: A2aInboxSummary[]; nextCursor: string | null } {
    if (userId !== agent.ownerAccountId) fail("NOT_FOUND");
    const limit = Math.max(1, Math.min(50, options?.limit ?? 20));
    const after = options?.after ? decodeA2aInboxCursor(options.after) : null;
    if (options?.after !== undefined && options.after !== "" && after === null) fail("INVALID_INPUT");
    const callerFilter = options?.caller?.trim().toLowerCase() ?? "";
    const fetchLimit = callerFilter === "" ? limit + 1 : Math.min(200, Math.max(50, limit * 5));
    const rows = this.#store.a2aInbound().listForAgent(agent.ownerAccountId, agent.agentId, {
      limit: fetchLimit,
      ...(after === null ? {} : { after }),
    });
    const matched: A2aInboxSummary[] = [];
    for (const row of rows) {
      const label = this.#resolveA2aCallerLabel(userId, row.tokenId);
      const inputText = row.requestId === null ? null : this.#store.readRequestInput(row.userId, row.requestId);
      const exchange = extractA2aExchange(row, inputText, label);
      if (callerFilter !== "") {
        const hay = `${label ?? ""}\n${exchange.requestText}`.toLowerCase();
        if (!hay.includes(callerFilter)) continue;
      }
      matched.push(toA2aInboxSummary(exchange));
      if (matched.length > limit) break;
    }
    const hasMore = matched.length > limit;
    const page = hasMore ? matched.slice(0, limit) : matched;
    const last = page[page.length - 1];
    return { items: page, nextCursor: hasMore && last !== undefined ? encodeA2aInboxCursor(last.updatedAt, last.taskId) : null };
  }

  /** Reads one full inbound A2A exchange strictly scoped to `(userId == agent.ownerAccountId, agent.agentId)`. */
  a2aInboxGet(userId: string, agent: { ownerAccountId: string; agentId: string }, taskId: string): A2aInboxExchange | null {
    if (userId !== agent.ownerAccountId) fail("NOT_FOUND");
    const row = this.#store.a2aInbound().getForAgent(agent.ownerAccountId, agent.agentId, taskId);
    if (row === null) return null;
    const label = this.#resolveA2aCallerLabel(userId, row.tokenId);
    const inputText = row.requestId === null ? null : this.#store.readRequestInput(row.userId, row.requestId);
    return extractA2aExchange(row, inputText, label);
  }

  /** Queues an optional wake turn on the Agent's main thread when an invite has `wakeOnInbound: true`. */
  enqueueA2aWake(userId: string, input: {
    agent: { ownerAccountId: string; agentId: string };
    taskId: string;
    callerLabel: string | null;
    outcome: WakeOutcome;
    reason: string;
    requestExcerpt: string;
    answerExcerpt: string;
  }): boolean {
    if (this.#rehearsal || userId !== input.agent.ownerAccountId) return false;
    try {
      const wakeId = randomUUID();
      const conversationId = fallbackAgentThreadId(input.agent.agentId);
      const summary = JSON.stringify({
        caller: input.callerLabel ?? "External A2A caller",
        taskId: input.taskId,
        requestExcerpt: input.requestExcerpt,
        answerExcerpt: input.answerExcerpt,
      });
      const row = this.#store.wakes().enqueue({
        wakeId,
        userId,
        ownerAccountId: input.agent.ownerAccountId,
        agentId: input.agent.agentId,
        conversationId,
        sourceKind: "a2a",
        sourceKey: `a2a:${input.taskId}`,
        title: input.callerLabel ?? "外部 A2A 调用",
        mission: input.taskId,
        outcome: input.outcome,
        reason: input.reason,
        resultText: summary,
        messageId: mcpTaskMessageId(`wake:${wakeId}`, []),
        now: Date.now(),
      });
      if (row !== null) this.#kickWakesSoon();
      return row !== null;
    } catch { return false; }
  }
  /** The console builds the tenant client after this service; until it is set, voxloom_admin reports `unavailable`. */
  setAdmin(wiring: AdminWiring): void { this.#admin = wiring; }
  setGroupMemory(port: GroupMemoryPort | null): void { this.#groupMemory = port; }
  /** G4: what the engine's group chat offers an Agent that shares a file into a room (`agent_self.group_share`). */
  setGroupShare(port: GroupSharePort | null): void { this.#groupShare = port; }
  /** Group chat G3: what the owner's group-memory decisions need to know about a group. Set before the first memory call. */
  setGroupDirectory(directory: GroupDirectoryPort | null): void { this.#groupDirectory = directory ?? undefined; this.#memoryService = undefined; }
  /**
   * Group chat G3, probation read evidence: which conversation a past run belonged to and whether it finished normally; null when the run
   * is unknown or not readable. Read-only.
   */
  requestFacts(userId: string, requestId: string): { conversationId: string; finishedNormally: boolean } | null {
    try {
      const view = this.#historyView(userId, this.#historyOwner(userId, requestId), requestId, false);
      return { conversationId: view.request.source.conversationId, finishedNormally: view.status === "completed" };
    } catch { return null; }
  }

  sharedInstructions(userId: string): { instructions: string; revision: number } {
    if (this.#mcpEntries.isGuest(userId)) fail("NOT_FOUND");
    return this.#store.sharedInstructions(userId);
  }

  setSharedInstructions(userId: string, expectedRevision: number, instructions: string): { revision: number } {
    if (this.#mcpEntries.isGuest(userId)) fail("NOT_FOUND");
    return this.#store.setSharedInstructions(userId, expectedRevision, instructions);
  }

  /**
   * The owner's computers for a run of their own Agent in their own private conversation (typed, woken or scheduled into it). Null for
   * everyone else: a shared Agent, a guest, a group or another Agent's call never reaches a person's computer this way.
   */
  #conversationComputers(tracked: Tracked, request: PersonalAdmittedRequest): { instruction: string | null; port(saved: MachineExecutionPort): MachineExecutionPort } | null {
    const { principal } = tracked.authority;
    const owner = request.agent.ownerAccountId;
    if (principal.kind !== "account" || principal.accountId !== owner || requesterAccountId(tracked.authority) !== owner
      || this.#mcpEntries.isGuest(owner) || request.source.mcpEntry !== undefined || request.source.publicConversation !== undefined) return null;
    const conversation = apiThreadOf(request.source, owner);
    const computers = conversation === null ? null : this.#computers?.(owner) ?? null;
    return conversation === null || computers === null ? null
      : { instruction: computers.instruction(conversation), port: saved => computers.port(conversation, saved) };
  }

  #isPrivateOwnedAgentRun(tracked: Tracked, request: PersonalAdmittedRequest, delegated: boolean): boolean {
    const { source, agent } = request;
    const owner = agent.ownerAccountId;
    const { principal } = tracked.authority;
    if (this.#rehearsal || delegated || tracked.managedCloudChild === true || principal.kind !== "account"
      || principal.accountId !== owner || requesterAccountId(tracked.authority) !== owner || this.#mcpEntries.isGuest(owner)
      || source.publicConversation !== undefined || source.mcpEntry !== undefined) return false;
    return source.provider === "web" || source.provider === "workbench"
      || (source.provider === "dingtalk" && tracked.installationRef?.conversationKind === "direct")
      || (source.provider === "mcp" && source.agentApi?.management === true);
  }

  /** voxloom_admin eligibility of a run, shared by the dispatch port and the self-knowledge rows so both always agree. */
  #adminRefusal(tracked: Tracked, source: PersonalRequestSource, delegated: boolean): AdminRefusal | null {
    return adminRefusal({ provider: source.provider, agentApiManagement: source.agentApi?.management === true, authority: tracked.authority, delegated, sharedPlugins: tracked.sharedPlugins !== null, rehearsal: this.#rehearsal, wired: this.#admin !== null });
  }
  /** Whether `accountId` is a platform operator right now (fresh read of the platform setting; a read failure means no). */
  #isOperatorAccount(accountId: string): boolean {
    try { return this.#admin?.isOperator?.(accountId) === true; } catch { return false; }
  }
  #adminToolsForRun(tracked: Tracked, source: PersonalRequestSource, sharedScope: unknown = null): string[] {
    const tools = chatControlTools().map(tool => tool.name);
    return this.#isHostEnvRun(tracked, source, sharedScope) ? tools.filter(name => name !== "connect_account") : tools;
  }
  #adminStatusInput(tracked: Tracked, source: PersonalRequestSource, delegated: boolean): { refusal: AdminRefusal | null; tools: readonly string[]; operatorTools: readonly string[]; operator: boolean } {
    return { refusal: this.#adminRefusal(tracked, source, delegated), tools: this.#adminToolsForRun(tracked, source),
      operatorTools: chatOperatorTools().map(tool => tool.name), operator: this.#isOperatorAccount(principalAccountId(tracked.authority)) };
  }

  /** The text is held only while this process holds the task's result; after a restart nothing can be published. */
  #publishableText(userId: string, taskId: string): string | null {
    const view = this.#view(userId, taskId, false);
    return view.status === "completed" && typeof view.result?.text === "string" && view.result.text.length > 0 ? view.result.text : null;
  }

  async channelPublishState(userId: string, taskId: string): Promise<PersonalPublishStateView> {
    const text = this.#publishableText(userId, taskId);
    const publisher = this.#channelPublisher;
    if (publisher === null) fail("UNAVAILABLE");
    const state = publisher.publishState(userId, taskId);
    if (state === null) return { available: false, conversationKind: null, tainted: false, digest: null, targets: [] };
    const digest = text === null ? null : createHash("sha256").update(text, "utf8").digest("hex");
    return { available: digest !== null && state.targets.some((t) => t.state === "available"), conversationKind: state.conversationKind, tainted: state.tainted, digest, targets: state.targets };
  }

  async publishChannelResult(userId: string, taskId: string, input: { target: "conversation" | "robot"; digest: string }): Promise<PersonalPublishStateView> {
    const publisher = this.#channelPublisher;
    if (publisher === null) fail("UNAVAILABLE");
    const view = this.#view(userId, taskId, false);
    if (view.status !== "completed") fail("CONFLICT");
    const text = this.#publishableText(userId, taskId);
    if (text === null || createHash("sha256").update(text, "utf8").digest("hex") !== input.digest) fail("CONFLICT");
    publisher.publish(userId, taskId, { target: input.target, text });
    return this.channelPublishState(userId, taskId);
  }

  /**
   * D3 remainder (task #7): host state for one owner-proposed channel bind, read from the account's OWN tenant registry
   * (the provisioned robot connection, the discovered group conversation and the target Agent). Labels come from host rows,
   * never model text. Fails closed (`NOT_FOUND` / `UNAVAILABLE`) when the conversation, connection or Agent is not the owner's.
   */
  channelBindProposal(userId: string, input: { connectionId: string; conversationId: string; agentId: string }): {
    conversationLabel: string; robotLabel: string; agentName: string;
  } {
    if (this.#execution === null) fail("UNAVAILABLE");
    const file = tenantRegistryFile(this.#execution.paths, userId);
    const registry = file === null ? null : Registry.openReadOnly(file);
    if (registry === null) fail("NOT_FOUND");
    try {
      const connection = registry.getConnection(input.connectionId);
      if (connection === null || !connection.enabled || connection.provider === "chat") fail("NOT_FOUND");
      const discovered = registry.getDiscovered(input.connectionId, input.conversationId);
      if (discovered === null) fail("NOT_FOUND");
      const agent = registry.getAgent(input.agentId);
      if (agent === null || !agent.enabled) fail("NOT_FOUND");
      return {
        conversationLabel: discovered.displayName.trim() === "" ? input.conversationId : discovered.displayName,
        robotLabel: connection.displayName.trim() === "" ? input.connectionId : connection.displayName,
        agentName: agent.displayName,
      };
    } finally { registry.close(); }
  }

  /**
   * D3 remainder (task #7): apply an owner-approved bind of one discovered conversation to one of the owner's Agents.
   * Reuses the SAME `AdminService.bindInstallation` the operator path uses, on the account's own tenant registry, so the
   * authority and verification (enabled connection, owned+enabled Agent, discovered conversation, revision) are identical.
   * Called only after the owner approved the proposal (`ownerConfirmed`); never from model arguments alone.
   */
  bindChannelConversation(userId: string, input: { connectionId: string; conversationId: string; agentId: string }): {
    installationId: string; connectionId: string; conversationId: string; agentId: string; revision: number; state: string;
  } {
    if (this.#execution === null) fail("UNAVAILABLE");
    const tenant = prepareAccountTenant(this.#execution.paths, userId);
    const registry = Registry.open(tenant.paths.registryDb);
    try {
      const admin = new AdminService({
        registry, workspaces: new WorkspaceManager(tenant.paths.workspacesDir),
        credentials: CredentialStore.open(tenant.paths.credentialsFile), paths: tenant.paths, ownerAccountId: userId,
      });
      const bound = admin.bindInstallation({
        connectionId: input.connectionId, conversationId: input.conversationId, agentId: input.agentId,
        agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, expectedRevision: null,
      });
      return { installationId: bound.installationId, connectionId: bound.connectionId, conversationId: bound.conversationId, agentId: bound.agentId, revision: bound.revision, state: bound.state };
    } catch (error) {
      if (error instanceof AdminRevisionConflictError) fail("CONFLICT");
      if (error instanceof Error && /not found/iu.test(error.message)) fail("NOT_FOUND");
      fail("UNAVAILABLE");
    } finally { registry.close(); }
  }

  /** One host trace step on a channel task. The kind is always in the `channel.` namespace. */
  recordChannelStep(userId: string, taskId: string, step: { kind: string; title: string; detail?: Record<string, unknown>; level?: "info" | "warn" | "error" }): void {
    if (typeof step.kind !== "string" || !step.kind.startsWith("channel.")) fail("INVALID_INPUT");
    guarded(() => this.#store.readRequest(userId, taskId));
    this.#note({ userId, requestId: taskId }, step.kind, step.title, step.detail, step.level ?? "info");
  }

  /** Called only after #view verified the owner; require an authoritative failed final, never interim commits. */
  #partialFinalBody(taskId: string, status: string): string | null {
    if (status !== "failed") return null;
    const terminal = this.#runEventLog.terminal(taskId)?.event;
    if (terminal?.kind !== "terminal" || terminal.code !== "failed" || terminal.resultOutputId === undefined) return null;
    // A model-side failure keeps the text the run had already produced; its reason rides on the same terminal.
    if (!PARTIAL_FINAL_REASONS.has(terminal.reasonCode ?? "") && terminal.modelFailureLine === undefined) return null;
    return this.#runEventLog.finalBody(taskId);
  }

  /** Owner-only partial final summary for an authoritative guard-stopped failed task (Agent API history persistence). */
  partialFinalBodyOf(userId: string, taskId: string): { text: string; at: number } | null {
    try {
      const stored = guarded(() => this.#store.readRequest(userId, taskId));
      const body = this.#partialFinalBody(taskId, "failed");
      const text = body === null ? null : safeResult(body);
      if (text === null) return null;
      return { text, at: this.#runEventLog.terminal(taskId)?.at ?? stored.createdAt };
    } catch {
      return null;
    }
  }

  /** Extracts a short, content-free failure summary from persisted trace steps when no model failure line was captured. */
  #traceFailureLine(userId: string, taskId: string): string | null {
    if (this.#traces === null) return null;
    try {
      const steps: Array<{ kind: string; detail?: unknown }> = [];
      const modelFailures = new ModelFailureTracker();
      for (let after = 0, guard = 0; guard < 4; guard += 1) {
        const page = this.#traces.read(userId, taskId, { after, limit: 500 });
        for (const step of page.steps) {
          modelFailures.observe(step.kind, step.detail);
          steps.push(step);
        }
        if (!page.hasMore) break;
        after = page.nextAfter;
      }
      return modelFailures.line() ?? executorFailureReasonLine(steps);
    } catch {
      return null;
    }
  }

  /** Owner-only durable failure summary for a failed task (Agent API RunView persistence across reloads). */
  failureDetailOf(userId: string, taskId: string): { reasonCode?: string; modelFailureLine?: string } | null {
    try {
      guarded(() => this.#store.readRequest(userId, taskId));
      const terminal = this.#runEventLog.terminal(taskId)?.event;
      const reasonCode = terminal?.kind === "terminal" && typeof terminal.reasonCode === "string"
        ? terminal.reasonCode
        : undefined;
      const persistedLine = terminal?.kind === "terminal" && typeof terminal.modelFailureLine === "string"
        ? terminal.modelFailureLine
        : undefined;
      const modelFailureLine = persistedLine ?? this.#traceFailureLine(userId, taskId) ?? undefined;
      if (reasonCode === undefined && modelFailureLine === undefined) return null;
      return {
        ...(reasonCode === undefined ? {} : { reasonCode }),
        ...(modelFailureLine === undefined ? {} : { modelFailureLine }),
      };
    } catch {
      return null;
    }
  }

  /** The text a run already produced when a model-side failure ended it, so the person keeps the work that exists. */
  #salvagedFinalBody(tracked: Tracked): string | null {
    if (tracked.modelFailures.line() === null) return null;
    try { return this.#runEventLog.recoverableBody(tracked.requestId); } catch { return null; }
  }

  /** New group-shared sessions must not inherit a member's earlier private transcript. */
  channelSessionPartition(userId: string, installation: { installationId: string; hostAccountId: string }): string | null {
    return this.#sharedPlugins?.forRun({ installation, senderAccountId: userId })?.fingerprint ?? null;
  }

  /** A channel delivers the whole answer: the bounded view text stands in only when the log no longer holds the full one. */
  #wholeAnswer(taskId: string, bounded: string): string {
    if (bounded.length <= RESULT_TEXT_MAX / 2) return bounded;
    try {
      if (this.#runEventLog.finalStatus(taskId) !== "completed") return bounded;
      const full = cleanVisibleText(this.#runEventLog.finalBody(taskId) ?? "");
      return full.length > RESULT_TEXT_MAX ? full : bounded;
    } catch {
      return bounded;
    }
  }

  /** What a channel needs to tell the sender: status, the latest stop reason, the question and the result text. Nothing else. */
  async channelTaskOutcome(userId: string, taskId: string): Promise<{ status: PersonalTaskView["status"]; reason: string | null; question: string | null; resultText: string | null; usedPersonalData: boolean; finishedFinal: "completed" | "failed" | "cancelled" | null; child: ChannelChildAttention | null; mcpConfirmation?: ChannelMcpConfirmation | null; selfConfirmation?: ChannelSelfConfirmation | null; modelFailureLine?: string | null }> {
    const view = this.#view(userId, taskId, false);
    // Durable: true as soon as the first operation was released, whatever the task's fate afterwards.
    const usedPersonalData = guarded(() => this.#store.countReleasedOperations(userId, taskId)) > 0;
    if (view.request.revokedAt !== null && this.#terminalReason(taskId) === "cancel_stop_unconfirmed") {
      return { status: "cancelled", reason: "cancel_stop_unconfirmed", question: null, resultText: null, usedPersonalData, finishedFinal: null, child: null };
    }
    let reason: string | null = null;
    let finishedFinal: "completed" | "failed" | "cancelled" | null = null;
    const modelFailures = new ModelFailureTracker();
    // Callers poll this while a task runs: the trace is only read once the task has stopped without completing.
    if (this.#traces !== null && ["failed", "cancelled", "unavailable", "unknown"].includes(view.status)) {
      try {
        for (let after = 0, guard = 0; guard < 40; guard++) {
          const page = this.#traces.read(userId, taskId, { after, limit: 500 });
          for (const step of page.steps) {
            // The persisted trace outlives a restart: the failed model attempts since the model last worked explain a runtime failure.
            modelFailures.observe(step.kind, step.detail);
            if (step.kind !== "task.finished" && step.kind !== "task.not_started") continue;
            const detail = step.detail as Record<string, unknown> | undefined;
            const value = detail?.reason;
            reason = typeof value === "string" ? value : null;
            const final = detail?.final;
            if (final === "completed" || final === "failed" || final === "cancelled") finishedFinal = final;
          }
          if (!page.hasMore) break;
          after = page.nextAfter;
        }
      } catch { /* the reason is best effort */ }
    }
    // A running root whose unfinished member sub-task needs the owner: the channel tells the sender once per child and kind.
    let child: ChannelChildAttention | null = null;
    if (view.attention !== null && view.attentionSource !== undefined) {
      let question: string | null = null;
      try { question = this.#view(userId, view.attentionSource.taskId, false, false).question; } catch { /* the question is optional */ }
      child = { ...view.attentionSource, attention: view.attention, question };
    }
    const pendingMcp = view.status === "waiting_for_approval" ? this.#mcpApprovals.firstPending(userId, taskId) : null;
    const mcpConfirmation: ChannelMcpConfirmation | null = pendingMcp === null ? null : {
      approvalId: pendingMcp.approvalId, serverId: pendingMcp.serverId, tool: pendingMcp.tool, argsSummary: pendingMcp.argsSummary, code: pendingMcp.code,
      agentName: pendingMcp.agentName, level: pendingMcp.level, ...(pendingMcp.reason === undefined ? {} : { reason: pendingMcp.reason }), minutes: Math.max(1, Math.floor(this.#mcpApprovals.ttlMs / 60_000)),
    };
    const pendingSelf = view.status === "waiting_for_approval" && pendingMcp === null ? this.#selfApprovals.firstPending(userId, taskId) : null;
    const selfConfirmation: ChannelSelfConfirmation | null = pendingSelf === null ? null : {
      approvalId: pendingSelf.approvalId, kind: pendingSelf.kind, summary: pendingSelf.summary, code: pendingSelf.code, expiresAt: pendingSelf.expiresAt,
      minutes: Math.max(1, Math.ceil((pendingSelf.expiresAt - Date.now()) / 60_000)),
      ...(pendingSelf.needsFields ? { needsFields: true as const } : {}),
    };
    return { status: view.status, reason, question: view.question, resultText: view.result === null ? this.#partialFinalBody(taskId, view.status) : this.#wholeAnswer(taskId, view.result.text), usedPersonalData, finishedFinal, child, mcpConfirmation, selfConfirmation, modelFailureLine: modelFailures.line() };
  }

  /** Shared admission + start of createTask and admitChannelTask. `choose` supplies the policy and the immutable source. */
  async #admitAndStart(userId: string, input: PersonalTaskCreateInput,
    choose: (data: PersonalTaskCreateInput) => { policy: PersonalTaskPolicy; source: PersonalRequestSource }, session?: { key: string }, resultDelivery?: ResultDeliveryHint, images?: readonly RuntimeImageAttachment[], options?: { files?: readonly RuntimeFileAttachment[]; publicConversation?: PublicConversation; delegation?: TaskDelegation; schedule?: ScheduleOrigin; watch?: NonNullable<PersonalRequestSource["watch"]>; deadlineCapAt?: number | null; requestId?: string; teamContext?: string; ingressContext?: InstallationRunContext; requester?: RunRequester; installation?: { installationId: string; hostAccountId: string; conversationKind?: "direct" | "group" }; correlationId?: string; digitalTwin?: NonNullable<PersonalRequestSource["digitalTwin"]>; twinInstanceClaim?:{token:string;agentRevision:(owner:string,agentId:string)=>number|null}; allowEmptyPolicy?: boolean; dryRun?: boolean }): Promise<PersonalTaskView> {
    // Resolved before the synchronous admit-reserve-submit step so a concurrent replay still sees the tracker.
    const target = this.#target(userId);
    const gate = await this.#gate(target);
    const gateOpen = gate === "open";
    // Rehearsal tasks read-write only when the boundary is verified; a real task's open gate already implies it.
    const verified = gateOpen && (!this.#rehearsal || this.#executor === null || await this.#executionTrusted(target));
    if (options?.digitalTwin !== undefined) {
      const group = options.twinInstanceClaim && options.digitalTwin.twinId ? this.#store.twinInstances().listGroups(userId,options.digitalTwin.twinId).find(item=>item.id===options.digitalTwin!.groupId) : this.#store.digitalTwins().listGroups(userId).find(item => item.id === options.digitalTwin!.groupId);
      if (!group || !gateOpen || !this.#twinTargetReady(userId, group, target)) throw new TwinAdmissionInvalidError("resource_unavailable");
    }
    // The executor gate may await. A replay must not seed its older snapshot after
    // another refresh has already rejected it while this admission was suspended.
    if (options?.digitalTwin?.knowledge !== undefined) {
      const twin = options.digitalTwin;
      if (twin.version !== 2 || !twin.twinId) fail("CONFLICT");
      const current = await this.#currentTwinKnowledgeInput(userId, twin.twinId, twin.groupId, input.agent.revision);
      if (current === null || !isTwinKnowledgeAdmissionCurrent(twin.knowledge, current)) fail("CONFLICT");
    }
    const view = guarded(() => {
      // Validate browser selection separately: never forward arbitrary browser fields as policy.
      this.#store.accounts(userId);
      const parsed = personalTaskCreateSchema.safeParse(input);
      if (!parsed.success) fail("INVALID_INPUT");
      const data = parsed.data;
      const { policy, source } = choose(data);
      const admission = { agent: data.agent, input: data.input, idempotencyKey: data.idempotencyKey, policy, source, ...(data.team === undefined ? {} : { team: data.team }) };
      const pluginIds = source.provider === "agent" && source.connectionScope.startsWith(MANAGED_CLOUD_SCOPE_PREFIX) ? [] : options?.delegation?.pluginIds;
      // Match first, resolve second: a replay returns the original task with its original team even if the team changed since.
      let request = (options?.digitalTwin === undefined ? this.#store.findAdmitted(userId, admission, { ...(pluginIds === undefined ? {} : { pluginIds }), ...(options?.allowEmptyPolicy === true ? { allowEmptyPolicy: true } : {}) }) : null) ?? this.#store.admitRequest(userId, admission,
        undefined, { ...(options?.requestId === undefined ? {} : { requestId: options.requestId }), ...(options?.allowEmptyPolicy === true ? { allowEmptyPolicy: true } : {}),
          teamContext: options?.teamContext ?? (options?.delegation === undefined ? this.#teamContextFor(userId, data) : serializeTeamContext(null, options.delegation)),
          ...(pluginIds === undefined ? {} : { pluginIds }),
          ...(options?.schedule === undefined ? {} : { schedule: options.schedule }),
          ...(options?.watch === undefined ? {} : { watch: options.watch }),
          // R6-3: the group installation rides in source_json, so a task resumed after a restart rebuilds its shared layers from the row.
          ...(options?.installation === undefined || (admission.source.provider !== "dingtalk" && !options?.schedule) ? {} : { installation: options.installation }),
          // Recorded on the new row only; a replay keeps the original correlation and requester.
          ...(options?.publicConversation === undefined ? {} : { publicConversation: options.publicConversation }),
          ...(options?.digitalTwin === undefined ? {} : { digitalTwin: options.digitalTwin }),
          ...(options?.twinInstanceClaim === undefined ? {} : { twinInstanceClaim: options.twinInstanceClaim }),
          correlationId: options?.correlationId ?? newCorrelationId(), requester: { ...requesterDetail(options?.requester ?? { kind: "account", accountId: userId }), ...(options?.requester?.kind === "twin_member" && options.requester.displayName ? { display_name: options.requester.displayName } : {}) } as unknown as Record<string, unknown> });
      if (options?.ingressContext !== undefined) {
        this.#store.freezeIngressContext(userId, request.requestId, options.ingressContext);
        request = this.#store.readRequest(userId, request.requestId);
      }
      // Reserve, track and submit synchronously: a concurrent replay of the same admission sees the tracker.
      const twinKnowledge = request.source.digitalTwin?.knowledge;
      if (twinKnowledge !== undefined) {
        const epoch = this.#nextTwinKnowledgeEpoch(request.requestId);
        if (this.#twinKnowledgeEpochs.get(request.requestId) === epoch) this.#twinKnowledgeSyncProof.set(request.requestId, normalizeTwinKnowledgeSnapshot(twinKnowledge));
      }
      if (this.#execution !== null && !this.#tracked.has(request.requestId)) {
        // Only the shared local executor is waited for: it is the one the parent itself replaces (`voxloom up`, model change).
        // A dedicated or isolated executor that is down is not coming back because of this run, so those refuse at once.
        const waitable = gate === PERSONAL_EXECUTOR_UNAVAILABLE && this.#executorWaitMs > 0 && this.#inProcess === null && this.#executor?.mode === "local" && target !== null && target !== "required" && !target.dedicated;
        if (!waitable) this.#start(userId, request, data.input, gateOpen, verified, gate, session, target, resultDelivery, images, options);
        else if (!this.#awaitingExecutor.has(request.requestId) && !this.#shutdownStarted) this.#awaitExecutor(userId, request.requestId, target as ExecTarget, (nextGate, nextVerified, fresh) => this.#start(userId, fresh, data.input, nextGate === "open", nextVerified, nextGate, session, target, resultDelivery, images, options));
      }
      else if (this.#execution === null) this.#note({ userId, requestId: request.requestId }, "task.not_started", "任务已保留，但此实例没有配置执行功能", { reason: "execution_not_configured" }, "warn");
      return this.#view(userId, request.requestId);
    });
    // Preparation can fail synchronously. Return that durable final state only after its event log is settled.
    const finishing = this.#tracked.get(view.request.requestId)?.finishing;
    if (finishing !== undefined && finishing !== null) {
      await finishing;
      return guarded(() => this.#view(userId, view.request.requestId));
    }
    return view;
  }

  /** The envelope of a new request: the resolved team snapshot or the explicit "ordinary task" marker. Never downgrades an explicit team. */
  #teamContextFor(userId: string, data: PersonalTaskCreateInput): string {
    const resolve = this.#resolveTeam;
    if (resolve === null) {
      if (data.team !== undefined) throw new PersonalControlError("team_unavailable", "team resolution is not configured");
      return serializeTeamContext(null);
    }
    let team: TeamSnapshot | null;
    try { team = resolve(userId, data.agent, data.team); }
    catch (error) { throw error instanceof PersonalControlError ? error : new PersonalControlError("team_unavailable", "team lookup failed"); }
    if (team === null && data.team !== undefined) throw new PersonalControlError("team_unavailable", "the requested team did not resolve");
    try { return serializeTeamContext(team); } catch { throw new PersonalControlError("team_unavailable", "the team snapshot is invalid"); }
  }

  /**
   * Bounded wait for the shared local executor, then the ordinary start (or the ordinary refusal). Holds no lock and no admission slot:
   * the request is already admitted, the caller already has its view, and other tasks admit and start meanwhile. Ends early when the
   * task is cancelled or the service shuts down. Two trace steps tell the owner why the run started late.
   */
  #awaitExecutor(userId: string, requestId: string, target: ExecTarget, start: (gate: string, verified: boolean, request: PersonalAdmittedRequest) => void): void {
    const ids = { userId, requestId };
    this.#awaitingExecutor.add(requestId);
    this.#note(ids, "task.waiting_for_executor", "执行服务正在重新连接，任务等待它就绪后开始", { reason: PERSONAL_EXECUTOR_UNAVAILABLE, wait_ms: this.#executorWaitMs });
    const over = (): boolean => {
      if (this.#shutdownStarted || this.#tracked.has(requestId)) return true;
      try { return this.#store.readRequest(userId, requestId).revokedAt !== null; } catch { return true; }
    };
    const live = (): boolean => this.#executorReady(target);
    void (async () => {
      try {
        const began = Date.now();
        await this.#pollLive(live, over);
        if (over()) return;
        if (live()) this.#note(ids, "task.executor_connected", "执行服务已连接，任务开始", { waited_ms: Date.now() - began });
        const gate = await this.#gate(target);
        const verified = gate === "open" && (!this.#rehearsal || this.#executor === null || await this.#executionTrusted(target));
        if (over()) return;
        // No await from here: the same synchronous reserve-track-submit step as an immediate start.
        start(gate, verified, this.#store.readRequest(userId, requestId));
      } catch (error) { this.#noteFailure(ids, "run.reserve_failed", "任务未开始：等待执行服务时出错", error); }
      finally { this.#awaitingExecutor.delete(requestId); }
    })();
  }

  /** Polls until `live()` holds, `over()` holds or the local-executor budget is spent; the caller re-checks both. */
  async #pollLive(live: () => boolean, over: () => boolean): Promise<void> {
    const deadline = Date.now() + this.#executorWaitMs;
    while (!live()) {
      if (over()) return;
      const left = deadline - Date.now();
      if (left <= 0) return;
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, Math.min(LOCAL_EXECUTOR_POLL_MS, left)); timer.unref?.(); });
    }
  }

  /**
   * First dispatch of a run. The link refuses with `executor_unavailable` before anything is sent when its session is gone, which for the
   * shared local executor happens when `voxloom up` replaces the child between the admission gate and the dispatch. That refusal is
   * waited out once within the same bounded budget and dispatched again; every other error, a continuation and any other executor
   * are passed through unchanged.
   */
  async #dispatchRiding(tracked: Tracked, link: PersonalExecutorLink, input: Parameters<PersonalExecutorLink["dispatchRun"]>[0], continuing: boolean): ReturnType<PersonalExecutorLink["dispatchRun"]> {
    try { return await link.dispatchRun(input); }
    catch (error) {
      const target = tracked.target;
      const retry = !continuing && (error as { code?: unknown } | null)?.code === "executor_unavailable" && this.#executorWaitMs > 0
        && this.#executor?.mode === "local" && target !== null && !target.dedicated && !this.#shutdownStarted && !this.#revoked(tracked);
      if (!retry) throw error;
      const began = Date.now();
      this.#note(tracked, "task.waiting_for_executor", "执行服务正在重新连接，任务等待它就绪后开始", { reason: PERSONAL_EXECUTOR_UNAVAILABLE, wait_ms: this.#executorWaitMs });
      const live = (): boolean => this.#executorReady(target!);
      await this.#pollLive(live, () => this.#shutdownStarted || this.#revoked(tracked));
      if (this.#shutdownStarted || this.#revoked(tracked) || !live()) throw error;
      this.#note(tracked, "task.executor_connected", "执行服务已连接，任务开始", { waited_ms: Date.now() - began });
      return await link.dispatchRun(input);
    }
  }

  #start(userId: string, request: PersonalAdmittedRequest, message: string, gateOpen: boolean, verified: boolean, gate: string = gateOpen ? "open" : "closed", session?: { key: string }, target: ExecTarget | "required" | null = null, resultDelivery?: ResultDeliveryHint, images?: readonly RuntimeImageAttachment[], options?: { files?: readonly RuntimeFileAttachment[]; delegation?: TaskDelegation; schedule?: ScheduleOrigin; deadlineCapAt?: number | null; requester?: RunRequester; installation?: { installationId: string; hostAccountId: string; conversationKind?: "direct" | "group" }; dryRun?: boolean }): void {
    if (this.#shutdownStarted) return;
    const execution = this.#execution!;
    const ids = { userId, requestId: request.requestId };
    // Executor mode without a live session or without a passed boundary verification: the request stays admitted
    // (replaying the same admission starts it once the gate opens) and reports `unavailable`. Nothing is reserved
    // and nothing runs in this process.
    if (this.#inProcess === null && !gateOpen) {
      this.#note(ids, "task.not_started", gate === PERSONAL_EXECUTOR_UNAVAILABLE ? "任务未开始：执行服务未连接" : gate === PERSONAL_BOUNDARY_UNVERIFIED ? "任务未开始：隔离边界未通过验证" : gate === PERSONAL_DEDICATED_EXECUTOR_REQUIRED ? "任务未开始：该用户没有专属执行服务" : "任务未开始：执行功能不可用",
        { reason: gate, hint: gate === PERSONAL_EXECUTOR_UNAVAILABLE ? "运行 voxloom trial check 查看执行服务状态" : gate === PERSONAL_BOUNDARY_UNVERIFIED ? "运行 scripts/verify-agent-boundary.sh 重新验证" : undefined }, "error");
      return;
    }
    let claim: PersonalRuntimeClaim;
    // One run per request, ever: any slot (reserved, interrupted by a restart, or closed after the run) means nothing is submitted.
    try {
      if (request.source.provider === "digital_twin") {
        if (!this.#twinAuthorityLive(request)) throw new Error("digital_twin_authority_changed");
        const inbox=request.source.digitalTwin?.batchFilesInboxId;
        if(inbox){
          const files=readPersonalInboundFiles(execution.paths.root,userId,inbox);
          if(files?.length!==1 || files[0]!.filename!=='group-batch.json')throw new Error("digital_twin_batch_files_unavailable");
          const twin=request.source.digitalTwin!;
          const key=createHash('sha256').update(JSON.stringify([twin.twinId,twin.identity,request.source.conversationId,request.source.messageId,request.agent.ownerAccountId,request.agent.agentId])).digest('hex');
          if(mcpTaskMessageId(key,files)!==inbox)throw new Error('digital_twin_batch_files_changed');
          message=readTwinBatchInput(files[0]!);
        }
      }
      if (this.#store.runtimeSlotPhase(userId, request.requestId) !== null) return;
      claim = this.#store.reserveRuntimeStart(userId, request.requestId, request.revision);
    } catch (error) { this.#noteFailure(ids, "run.reserve_failed", "任务未开始：无法预留运行槽位", error); return; }
    const correlationId = request.source.correlationId ?? newCorrelationId();
    this.#rememberCorrelation(request.requestId, correlationId);
    this.#note(ids, "task.admitted", this.#rehearsal ? "任务已接收（演练模式）" : "任务已接收，准备执行", {
      agent: request.agent.agentId, agent_revision: request.agent.revision, source: request.source.provider,
      ...this.#admissionFacts(userId),
      actions: request.policy.actionIds, mode: this.#inProcess !== null ? "in_process" : "executor", boundary_verified: verified && (target !== null && target !== "required" && target.dedicated || this.#executor?.mode !== "local"), execution_mode: target !== null && target !== "required" && target.dedicated ? "isolated" : this.#executor?.mode ?? "isolated",
      ...(this.#rehearsal ? { rehearsal: true } : {}),
      // Managed cloud tool input is already in the scoped request and call records.
      ...(request.source.provider === "agent" && request.source.connectionScope.startsWith(MANAGED_CLOUD_SCOPE_PREFIX) ? {} : { input: message }),
    });
    // A replayed admission (the process restarted) carries no options: the requester and the group installation come from the stored row.
    const requester = options?.requester ?? requesterFromStored(this.#store, userId, request.requestId);
    const installationRef = request.source.ingressContext?.installation ?? options?.installation ?? installationOfSource(request.source);
    const authority: RunAuthority = { ...authorityForAccount(userId), ...(requester === undefined ? {} : { requester }) };
    this.#note(ids, "authority.resolved", `运行身份已确定 ${describeAuthority(authority)}`, authorityDetail(authority) as unknown as Record<string, unknown>);
    const tracked = this.#newTracked({ request, authority, claim, correlationId, target: target === "required" ? null : target, installationRef, sessionKey: session?.key ?? null,
      deadlineCapAt: options?.deadlineCapAt ?? null, rehearsalWrite: this.#rehearsal && this.#inProcess === null && verified,
      ...(options?.dryRun === true ? { dryRun: true } : {}) });
    this.#tracked.set(tracked.requestId, tracked);
    this.#byClient.set(tracked.clientRequestId, tracked);
    let input: GenericRunInput;
    try {
      const { built, delegation, callLimitsLine } = this.#buildAgentRun(tracked, userId, request, message, resultDelivery, gateOpen && verified);
      // One resolution of what this run may mount, shared with the continuation of a parked task (a Console restart re-prepares scopes).
      const selection = this.#runScopeSelection(request, built, delegation);
      input = { ...built.input, ...(callLimitsLine === null ? {} : { instructions: [...built.input.instructions, callLimitsLine] }), ...(images?.length ? { attachments: images } : {}), ...(options?.files?.length ? { files: options.files } : {}), ...(selection === null ? {} : selection) }; tracked.maxWallSeconds = built.maxWallSeconds;
      if (this.#isPrivateOwnedAgentRun(tracked, request, delegation !== null)) {
        const { instructions } = this.sharedInstructions(request.agent.ownerAccountId);
        if (instructions !== "") input = { ...input, instructions: [...input.instructions, `账户共享指令\n${instructions}`] };
        if (this.#inProcess === null && this.#adminRefusal(tracked, request.source, false) === null) {
          input = { ...input, instructions: [...input.instructions, "当用户明确要求为本账号全部自有 Agent 设置长期共享指令或管理规程时，用 voxloom_admin.search 查找 shared instructions。先读取现有指令与版本，再提出一项账号级变更，等待所有者批准。"] };
        }
      }
      // One decision per run: the operator setting read now, then (DingTalk) the coordinator's authenticated installation.
      const inheritedIngress = request.source.ingressContext === undefined ? null : installationRunContextSchema.parse(request.source.ingressContext);
      let ingressPolicy = inheritedIngress?.policy ?? normalizeRunPolicy(undefined);
      let ingressWeb: InstallationWebAccess | null = null;
      let ingressActive = false;
      let ingressEpoch = 0;
      if ((request.source.provider === "dingtalk" || request.source.schedule !== undefined || inheritedIngress !== null) && installationRef !== null) {
        const file = tenantRegistryFile(execution.paths, installationRef.hostAccountId);
        const registry = file === null ? null : Registry.openReadOnly(file);
        try {
          const binding = registry?.getInstallation(installationRef.installationId);
          ingressActive = binding?.enabled === true && binding.state === "active" && binding.provider === "dingtalk"
            && (inheritedIngress !== null ? binding.bindingEpoch === inheritedIngress.bindingEpoch : binding.agentId === request.agent.agentId && binding.conversationId === request.source.conversationId);
          if (ingressActive) { ingressEpoch = binding!.bindingEpoch; ingressWeb = binding!.webAccess; if (inheritedIngress === null) ingressPolicy = normalizeRunPolicy(binding!.runPolicy); }
        } finally { registry?.close(); }
      }
      if (inheritedIngress !== null && !ingressActive) throw new Error("ingress_scope_changed");
      const ingressPrompt = runPolicyInstruction(ingressPolicy);
      input = { ...input, skills: tracked.managedCloudChild === true ? [] : filterRunSkills(input.skills ?? [], ingressPolicy),
        instructions: [...input.instructions, ...(ingressPrompt === null ? [] : [ingressPrompt])] };
      let webAccess: WebAccessResolution;
      if (tracked.managedCloudChild === true || (chatOnlySource(request.source) && !lookupSource(request.source))) webAccess = { effective: false, source: "binding_inactive" };
      else try {
        const settingsEnabled = platformWebAccessEnabled(execution.paths);
        if (inheritedIngress !== null) {
          webAccess = resolveWebAccess({ settingsEnabled, installation: inheritedIngress.webAccessEnabled ? "on" : "off", hostSupports: true, bindingActive: ingressActive });
        } else if (request.source.provider === "dingtalk") {
          webAccess = resolveWebAccess({ settingsEnabled, installation: ingressWeb, hostSupports: true, bindingActive: ingressActive });
        } else webAccess = resolveWebAccess({ settingsEnabled, installation: null, hostSupports: true, bindingActive: true });
      } catch (error) {
        // Never silent: the failure is traced, and a run that cannot prove its binding gets no network tools.
        this.#noteFailure(ids, "web_access.error", "网页访问判定失败，本次运行不开放联网", error, "warn");
        webAccess = { effective: false, source: "binding_inactive" };
      }
      if (ingressWeb === "off" || inheritedIngress?.webAccessEnabled === false) input = { ...input, instructions: [...input.instructions, INGRESS_WEB_OFF_INSTRUCTION] };
      input = { ...input, instructions: [...input.instructions, ...silentRunInstructions({ schedule: request.source.schedule, watch: request.source.watch, requestId: request.requestId, loops: this.#store.loops(), schedules: this.schedules(), completedText: id => this.#completedText(id) })] };
      if (installationRef !== null && (ingressActive || inheritedIngress !== null)) {
        const frozen = this.#store.freezeIngressContext(userId, request.requestId, inheritedIngress ?? {
          policy: ingressPolicy, webAccessEnabled: webAccess.effective, installation: { installationId: installationRef.installationId, hostAccountId: installationRef.hostAccountId }, bindingEpoch: ingressEpoch,
          restricted: ingressPolicy.skillMode !== "inherit" || ingressPolicy.extraPrompt.trim() !== "" || ingressWeb === "off",
        });
        tracked.ingressContext = { ...frozen, webAccessEnabled: frozen.webAccessEnabled && webAccess.effective };
        if (frozen.restricted) input = { ...input, instructions: [...input.instructions,
          "本接入配置由本机子代理继承。远端 A2A Agent 当前不能保证遵守相同的指令、技能与网页访问配置，本轮不向远端 Agent 转交任务；仍可调用本机已授权的子代理。"] };
      }
      input = { ...input, webAccessEnabled: webAccess.effective };
      input = this.#withSharedSkills(input, request, installationRef ?? undefined, tracked.authority, tracked, ingressPolicy);
      // A private task from a group runs under the originating installation's text-guard configuration (host-resolved, trusted).
      if (installationRef !== null && this.#installationTextGuards !== undefined) {
        let guards: InstallationTextGuards | null = null;
        try { guards = this.#installationTextGuards(installationRef.installationId, installationRef.hostAccountId); }
        catch (error) { this.#noteFailure(ids, "guards.error", "文本守卫配置读取失败，本次运行不启用", error, "warn"); }
        const enabled = guards === null ? [] : enabledTextGuards(guards);
        this.#note(ids, "guards.source", "文本守卫来源", { source: "installation", installationId: installationRef.installationId, enabled });
        if (guards !== null && enabled.length > 0) input = { ...input, textGuards: guards };
      }
      this.#adoptGroupSkillInstall(tracked, request);
      if (tracked.groupSkillInstall !== null) input = { ...input, instructions: [...input.instructions,
        "本群 host_skills.install 默认安装到当前群共享 Skill 的来源账号技能库，不修改本 Agent；多来源账号时须在 Console 指定。新技能下条消息起生效，子集授权外的技能须在 Console 共享。host_skills.enable 不用于账号库。"] };
      if (delegation === null && tracked.dryRun !== true) input = this.#withPersonalMemory(tracked, ids, userId, request, message, input);
      if (delegation === null && tracked.dryRun !== true) input = this.#withA2aInboxBriefing(tracked, ids, userId, request, input);
      if (delegation === null && tracked.dryRun !== true) input = this.#withPriorFailureContext(tracked, ids, userId, request, input);
      if (delegation === null && tracked.dryRun !== true) input = this.#withTransferredHistory(ids, userId, request, input);
      if (delegation === null && tracked.dryRun !== true) input = this.#withBetterCandidate(tracked, ids, userId, request, message, input);
      if (delegation === null && tracked.dryRun !== true) input = this.#withOriginalRequest(ids, userId, request, message, input);
      if (tracked.dryRun === true) {
        input = {
          ...input,
          requestedCapabilities: ["read"],
          instructions: [
            ...input.instructions,
            "【安全演练模式（dry-run）】当前处于只读试运行验证模式：工作区写入、写类 MCP 工具、外部消息发送和持久化配置修改会被拦截并记录，不会真实执行。",
          ],
        };
      }
      if (tracked.deadlineCapAt !== null) {
        // A child never outlives the chain it belongs to: its own wall clock is the smaller of its definition and the chain's remainder.
        tracked.maxWallSeconds = Math.max(5, Math.min(tracked.maxWallSeconds ?? Infinity, Math.floor((tracked.deadlineCapAt - Date.now()) / 1000)));
        input = { ...input, limits: { ...input.limits, max_wall_seconds: tracked.maxWallSeconds } };
      } tracked.input = input; this.#adoptBuilt(tracked, request, built, delegation);
      // A local coding CLI brings its own file and command tools, which no capability of ours can take away.
      if (chatOnlySource(request.source) && isAcpModelId(input.modelId)) throw new Error("chat_only_model_unsupported");
      // The run holds a memory store now (bound by #withPersonalMemory above): restate 「关于你自己」 with the memory operations it really has.
      if (tracked.personal !== undefined || tracked.groupMemory !== undefined || tracked.a2aMemory !== undefined) { input = this.#withMemorySelfOperations(tracked, request, input); tracked.input = input; }
      if (delegation !== null && tracked.self !== null) {
        input = { ...input, instructions: input.instructions.map(section => section.startsWith("关于你自己\n") ? this.#selfSection(tracked) : section) };
        tracked.input = input;
      }
      // Admission may have awaited executor readiness since the schedule's first binding check.
      // Recheck before resolving shared execution so a withdrawn share can never become a personal fallback.
      if (!this.#scheduledAuthorityLive(request)) throw new Error("schedule_execution_binding_changed");
      tracked.sharedPlugins = this.#sharedPluginLayer(tracked, request);
      if (tracked.sharedPlugins !== null) {
        if (tracked.self !== null) {
          this.#refreshSelfOperations(tracked, request);
          input = { ...input, instructions: input.instructions.map(section => section.startsWith("关于你自己\n") ? this.#selfSection(tracked) : section) };
          tracked.input = input;
        }
        this.#note(tracked, "plugins.shared", "本群共享身份已挂载（不回退个人帐号）", { installation_id: tracked.sharedPlugins.installationId,
          source_account_id: tracked.sharedPlugins.sourceAccountId, plugins: [...tracked.sharedPlugins.plugins].map(([id, level]) => `${id}:${level}`), fingerprint: tracked.sharedPlugins.fingerprint.slice(0, 16) });
      }
      this.#note(ids, "run.prepared", "运行输入已准备", {
        model: input.modelId, capabilities: input.requestedCapabilities, workspace: built.workspace, max_wall_seconds: built.maxWallSeconds,
        ingress_policy: { skill_mode: ingressPolicy.skillMode, prompt_configured: ingressPolicy.extraPrompt.trim() !== "" },
        images: input.attachments?.length ?? 0, private_model: tracked.privateRoute !== null, skills: input.skills?.length ?? 0, web_access: { effective: webAccess.effective, source: webAccess.source },
      });
    } catch (error) {
      const code = this.#noteFailure(ids, "run.prepare_failed", "无法准备运行", error);
      void this.#finish(tracked, "failed", code);
      return;
    }
    this.#scheduleExecution(tracked, input);
  }

  /**
   * What a run may mount (knowledge refs and MCP server ids) under CURRENT authority. Null: the Agent's own lists stand. The first start and
   * the continuation of a parked task after a Console restart both call this, so twin and delegated re-selection never drifts from the
   * first-start rules. Throws exactly what the first start threw (`digital_twin_authority_changed`, `twin_knowledge_unavailable`).
   */
  #runScopeSelection(request: PersonalAdmittedRequest, built: ReturnType<typeof buildPersonalAgentRun>, delegation: TaskDelegation | null): { knowloomKbs: readonly string[]; mcpServers: readonly string[] } | null {
    if (request.source.provider === "agent" && request.source.connectionScope.startsWith(MANAGED_CLOUD_SCOPE_PREFIX)) return { knowloomKbs: [], mcpServers: [] };
    if (chatOnlySource(request.source) && !lookupSource(request.source)) return { knowloomKbs: [], mcpServers: [] };
    const twinGroup = request.source.provider === "digital_twin" && request.source.digitalTwin ? this.#resolveTwinGroup(request.source.digitalTwin) : undefined;
    if (request.source.provider === "digital_twin" && !twinGroup) throw new Error("digital_twin_authority_changed");
    const twinSnapshot=request.source.digitalTwin?.knowledge;
    const requestedTwinKbs = twinSnapshot?.effectiveRefs ?? twinGroup?.shareScope.knowledge?.items ?? [];
    const agentKbs = built.input.knowloomKbs ?? [];
    // Snapshot refs were authorized by the trusted visible catalog; legacy rows keep the old Agent/group intersection.
    const twinKbs = request.source.provider === "digital_twin" ? twinSnapshot ? [...twinSnapshot.effectiveRefs] : requestedTwinKbs.filter(id => agentKbs.includes(id)) : [];
    if (!twinSnapshot && requestedTwinKbs.length > 0 && twinKbs.length !== requestedTwinKbs.length) throw new Error("twin_knowledge_unavailable");
    // A delegated run has no knowledge and no MCP unless the owner's share opts in; then it gets the Agent's own, nothing of the requester's.
    const granted = delegation === null ? NO_SHARE_CHOICES : this.#shareChoicesOf(request, delegation);
    return delegation === null && request.source.provider !== "digital_twin" ? null
      : { knowloomKbs: request.source.provider === "digital_twin" ? twinKbs : granted.knowledge ? agentKbs : [], mcpServers: request.source.provider !== "digital_twin" && granted.readTools ? built.input.mcpServers ?? [] : [] };
  }
  /** The tracker of a task as it exists before any round ran. Shared by the first start and by the rehydration of a parked task. */
  #newTracked(p: { request: PersonalAdmittedRequest; authority: RunAuthority; claim: PersonalRuntimeClaim; correlationId: string; target: ExecTarget | null;
    installationRef: Tracked["installationRef"]; sessionKey: string | null; deadlineCapAt: number | null; rehearsalWrite: boolean; dryRun?: boolean }): Tracked {
    const managedCloudChild = p.request.source.provider === "agent" && p.request.source.connectionScope.startsWith(MANAGED_CLOUD_SCOPE_PREFIX);
    return {
      ...(p.dryRun === true || managedCloudChild ? { dryRun: true } : {}),
      ...(managedCloudChild ? { managedCloudChild: true } : {}),
      ingressContext: null,
      target: p.target,
      authority: p.authority, sharedPlugins: null, routes: new Map(), delegatedCalls: { total: 0, write: 0, high: 0 }, installationRef: p.installationRef, requestId: p.request.requestId, correlationId: p.correlationId, clientRequestId: `voxloom:${p.correlationId}`, claim: p.claim, connection: {},
      maxWallSeconds: null, runtimeRunId: null, ref: null, hook: null, runRef: null, dispatching: null, bound: false, retired: false, final: null,
      parkMode: null, roundClosed: false, parkRunRef: null,
      input: null, deadlineAt: null, waitingForInput: false, question: null, questionInteraction: null, result: null, finalBody: null, diagnosticReason: null, modelFailures: new ModelFailureTracker(), outcomes: new RunOutcomeCollector(), streamLost: false, finishing: null, replies: 0,
      rehearsalWrite: p.rehearsalWrite,
      sessionKey: p.sessionKey, privateRoute: null, backupPrivateRoute: null, self: null, latestRevision: null, groupSkillInstall: null, projector: new RunTraceProjector(this.#traceMasks), secretCalls: new SecretCallRedactor(),
      deadlineCapAt: p.deadlineCapAt,
      runRound: 0, producer: null, sink: null, teamEnvelope: null,
      runtimeReady: Promise.withResolvers<void>(),
    };
  }
  /** The host-side results of the Agent's run that the tracker keeps: private model routes and the self context (shared by start and rehydration). */
  #adoptBuilt(tracked: Tracked, request: PersonalAdmittedRequest, built: ReturnType<typeof buildPersonalAgentRun>, delegation: TaskDelegation | null): void {
    tracked.privateRoute = built.privateRoute ?? null; tracked.backupPrivateRoute = built.backupPrivateRoute ?? null;
    tracked.self = built.self === undefined ? null : delegation === null && request.source.provider !== "digital_twin" && !chatOnlySource(request.source) ? built.self : { ...built.self, knowledgeBaseCount: 0, mcpServerIds: [] };
  }
  #adoptGroupSkillInstall(tracked: Tracked, request: PersonalAdmittedRequest): void {
    const group = this.#skillSharing?.groupInstallation?.(request) ?? null;
    const installationRef = tracked.installationRef;
    if (group !== null && installationRef?.installationId === group.installationId && installationRef.hostAccountId === group.hostAccountId) {
      const grants = this.#skillSharing?.grants?.forRun(tracked.authority, group, "skill") ?? [];
      if (grants.length > 0) tracked.groupSkillInstall = { ...group, accountId: groupSkillInstallAccount(grants) };
    }
  }
  #refreshSelfOperations(tracked: Tracked, request: PersonalAdmittedRequest): void {
    if (tracked.self === null) return;
    tracked.self.operations = selfOperationStatuses({ owned: tracked.self.owned, sourceProvider: tracked.self.sourceProvider, ...(request.source.watch === undefined ? {} : { watchOrigin: request.source.watch }), implemented: this.#implementedSelfOperations(tracked, undefined, request.source), admin: this.#adminStatusInput(tracked, request.source, this.#workbenchDelegation(tracked) !== null) });
  }

  /**
   * The team envelope, the call-limit line and the Agent's run for a request: shared by the first start and by the rehydration of a
   * parked task (which asks only for the host-side parts it needs: self context, private routes). Pure: nothing is written, no
   * directory is created in executor mode. `agent` is the definition to resolve (the admitted one unless a continuation passes the
   * current revision).
   */
  #buildAgentRun(tracked: Tracked, userId: string, request: PersonalAdmittedRequest, message: string, resultDelivery: ResultDeliveryHint | undefined, executorVerified: boolean,
    agent: PersonalAdmittedRequest["agent"] = request.agent): { built: ReturnType<typeof buildPersonalAgentRun>; delegation: TaskDelegation | null; callLimitsLine: string | null } {
    const execution = this.#execution!;
    // The team comes only from the envelope stored at admission. A malformed one fails the run (UNAVAILABLE); a pre-v17 NULL runs
    // as before but gets no team section and no agent_call (it is not proof of an ordinary task).
    tracked.teamEnvelope = parseTeamContext(request.teamContext);
    let teamContext: PersonalTeamContext | null = null;
    const delegation = this.#workbenchDelegation(tracked);
    const snapshot = delegation === null ? tracked.teamEnvelope?.team ?? null : null;
    if (snapshot !== null) {
      let limits: PersonalTeamContext["limits"];
      try { limits = this.#callLimits(); } catch { /* defaults apply */ }
      let deepLink: string | null = null;
      try { deepLink = this.#collaborationLink?.(request.requestId) ?? null; } catch { /* the link is optional */ }
      teamContext = { snapshot, role: roleOf(snapshot, request.agent), self: { ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId }, ...(limits === undefined ? {} : { limits }), deepLink };
    }
    // A run with agent_call and no team is told the budget the way a team run is, from the same limits the calls are checked against.
    let callLimitsLine: string | null = null;
    if (snapshot === null && this.#agentCallsFor(tracked) && !this.#consulted(tracked)) {
      let limits: PersonalTeamContext["limits"];
      try { limits = this.#callLimits(); } catch { /* defaults apply */ }
      callLimitsLine = callLimitsInstruction(limits);
    }
    const chatOnly = chatOnlySource(request.source);
    const selfHostEnvironment = tracked.managedCloudChild !== true && delegation === null && !chatOnly && request.source.provider !== "digital_twin" && !this.#rehearsal ? this.#selfHostEnvironment() : undefined;
    const built = buildPersonalAgentRun({ paths: execution.paths, requestId: request.requestId, correlationId: tracked.correlationId,
      agent, message, source: request.source, ...(resultDelivery === undefined ? {} : { resultDelivery }), adminWorkspace: this.#inProcess !== null,
      // The gate was open at this dispatch (a real executor-mode start is executor-verified), or the continuation re-derives it.
      // A rehearsal start is read+write only if the boundary was verified too (`verified`), otherwise read-only.
      // A consulted Agent or dry-run test run never gets the write capability, whatever its directories allow.
      // A chat-only run never does either: somebody other than the owner wrote its input.
      executorVerified: this.#inProcess === null && executorVerified && !chatOnly && tracked.dryRun !== true && (consultPolicyOf(delegation)?.workspaceWrite ?? true),
      self: { userId, ...(this.#scheduleConversations?.availability(request, userId) ?? { scheduleConversationKind: null }), ownerDisplayName: request.agent.ownerAccountId === userId ? null : this.#ownerDisplayName?.(request.agent.ownerAccountId) ?? null, machinesAvailable: this.#machines !== undefined && !this.#rehearsal && delegation === null && !chatOnly && request.source.provider !== "digital_twin", implementedOperations: delegation === null ? this.#implementedSelfOperations(undefined, userId, request.source) : new Set(["describe"]),
        adminTools: this.#adminToolsForRun(tracked, request.source), adminRefusal: this.#adminRefusal(tracked, request.source, delegation !== null),
        adminOperatorTools: chatOperatorTools().map(tool => tool.name), adminOperator: this.#isOperatorAccount(userId),
        ...(selfHostEnvironment === undefined ? {} : { hostEnvironment: selfHostEnvironment }) },
      ...(execution.loadAgent ? { load: execution.loadAgent } : {}),
      ...(teamContext === null ? {} : { team: teamContext }),
      acpHostEnv: this.#acpHostEnv() });
    return { built, delegation, callLimitsLine };
  }

  #scheduleExecution(tracked: Tracked, input: GenericRunInput): void {
    if (this.#shutdownStarted) return;
    tracked.isAcp = isAcpModelId(input.modelId);
    const work = this.#execute(tracked, input);
    tracked.executionWork = work;
    this.#executionWork.add(work);
    void work.finally(() => this.#executionWork.delete(work)).catch(() => {});
  }
  #trackCallback<T>(work: () => Promise<T>): Promise<T> {
    if (this.#shutdownStarted) return Promise.reject(Error("personal_tools_unavailable"));
    const pending = Promise.resolve().then(work); this.#callbackWork.add(pending);
    void pending.finally(() => this.#callbackWork.delete(pending)).catch(() => {});
    return pending;
  }

  /**
   * Personal memory, injection side (design 15). Learning input is the owner's own request only. The owner is the account the task
   * runs as; the store is owner x agent and never the group installation's. Best effort: a failure leaves the run unchanged.
   * The block is appended to the start-time instructions (the run-time sections that follow are added by the in-process path).
   */
  #withPersonalMemory(tracked: Tracked, ids: TraceIds, userId: string, request: PersonalAdmittedRequest, message: string, input: GenericRunInput): GenericRunInput {
    if (this.#personalMemory === undefined || !featureEnabled("personal-memory")) return input;
    // Group chat G3: a turn the Agent API group chat granted keeps its own layer, the L1 notebook of (this Agent, this group).
    if (request.source.groupChat !== undefined) { this.#bindGroupMemory(tracked, ids, userId, request); return input; }
    // Group decision (private-context taint, 2026-10-19): a group-sourced task never receives the member's PERSONAL memory. Its result is
    // delivered to the group, so injecting it would put private context in a group-visible answer; with no injection a plain question on the
    // group's authorized knowledge bases stays group-deliverable. Personal memory stays for direct chats and the Workbench. Other personal
    // sources a group task may still touch (non-group-authorized knowledge, own MCP data, released operations) taint the request at the
    // moment of access (protectKnowledge / usedPersonalData), which makes delivery private.
    if (isGroupSourced(request.source, tracked.installationRef)) {
      this.#note(ids, "memory.personal.skipped", "群内任务不注入个人记忆", { reason: "group_conversation" });
      return input;
    }
    // Layered A2A L1: an inbound A2A run gets its own continuous per-caller L1 memory store, isolated from the owner's
    // L2/L3 and other callers. General knowledge flows up to the main Agent's L2 only through Dream.
    if (request.source.provider === "a2a") {
      this.#bindA2aMemory(tracked, ids, userId, request, message);
      return input;
    }
    try {
      const store = this.#personalMemory.open({ accountId: userId, agentId: request.agent.agentId });
      const now = Date.now();
      const automated = request.source.provider === "routine" || request.source.schedule !== undefined || request.source.watch !== undefined;
      // Strip app-injected context blocks (`[note] ...`, `[file] ...`, `[selection] ...`) so conversation retention,
      // retrieval queries and post-run fact extraction operate strictly on what the user actually wrote.
      const userMessage = stripRenderedContext(message).trim() || message;
      // The epoch the task is admitted under; completion compares against it and never re-labels the result with a newer one (M2).
      const sourceForgetEpoch = store.memory().forgetEpoch();
      if (!automated) {
        try {
          store.retainInboundMessage({ inboxId: request.requestId, messageType: "text", actorId: userId, actorDisplayName: userId, text: userMessage,
            occurredAt: now, recordedAt: now, actorKind: "human" });
        } catch { /* a replayed start already retained it */ }
      }
      // Defer SQLite lexical retrieval + injection to async #execute() so no user's store can ever stall the main event loop.
      tracked.personal = {
        store, accountId: userId, agentOwnerId: request.agent.ownerAccountId, agentId: request.agent.agentId,
        question: userMessage, seq: 0, candidateIds: [], learned: false, ...(automated ? { automated: true } : {}),
        sourceForgetEpoch, pendingInjection: { userId, request, ids, now },
      };
      // C3: the same eligibility decides whether the run holds propose_skill_revision; the awareness rule is rendered from this flag only.
      if (this.#holdsAdminTools(tracked, request)) input = { ...input, skillRevisionTool: true };
      return input;
    } catch (error) {
      this.#noteFailure(ids, "memory.personal.error", "个人记忆不可用，本次运行不使用", error, "warn");
      return input;
    }
  }

  #getMemoryRetrievalWorker(): MemoryRetrievalClient {
    this.#memoryRetrievalWorker ??= new MemoryRetrievalWorkerPool({ timeoutMs: this.#memoryRetrievalTimeoutMs });
    return this.#memoryRetrievalWorker;
  }

  /**
   * Runs personal memory lexical retrieval off the main event loop with a hard timeout, then plans, freezes and attaches suffix blocks.
   * Best effort: a timeout or worker error degrades gracefully (empty retrieval or unchanged input) and never blocks other users.
   */
  async #preparePersonalMemoryInjection(tracked: Tracked, input: GenericRunInput): Promise<GenericRunInput> {
    const personal = tracked.personal;
    const pending = personal?.pendingInjection;
    if (personal === undefined || pending === undefined) return input;
    delete personal.pendingInjection;
    const { userId, request, ids, now } = pending;
    const store = personal.store;
    try {
      const mode = isKnowledgeQuestion(personal.question) ? "large" : "small";
      let retrieval: MemoryEntry[] = [];
      if (store.hasVisibleDynamicCandidates(now)) {
        try {
          const segmentIds = await this.#getMemoryRetrievalWorker().search({
            dbPath: store.paths.database,
            query: personal.question,
            mode,
            now,
            personal: true,
          }, this.#memoryRetrievalTimeoutMs);
          const memory = store.memory();
          retrieval = segmentIds
            .map(id => memory.get(id))
            .filter((entry): entry is MemoryEntry => entry !== null);
        } catch (error) {
          if (error instanceof MemoryRetrievalTimeoutError) {
            this.#note(ids, "memory.personal.timeout", "个人记忆检索超时，本次跳过检索记忆继续执行", { timeout_ms: error.timeoutMs, mode }, "warn");
          } else {
            this.#noteFailure(ids, "memory.personal.retrieval_error", "个人记忆检索不可用，本次跳过检索记忆", error, "warn");
          }
          retrieval = [];
        }
      }
      if (this.#revoked(tracked)) return input;
      // P1-3: a personal run always retrieves; a knowledge question widens the budget from the small every-turn one.
      // P2-1/P2-3: the plan comes from the MemoryService: the Agent layer first, the account's cross-Agent person layer appended
      // (never sensitive, and only here: group-sourced runs returned above). The owner's own private run may see sensitive Agent entries.
      const memoryService = this.personalMemoryService()!.memory;
      const planned = memoryService.plan({
        scopes: [{ kind: "personal", accountId: userId, agentId: request.agent.agentId }, { kind: "person", accountId: userId }],
        query: personal.question, mode, allowSensitive: true, senderId: userId, now,
        retrieval,
        inboxId: request.requestId, outcomes: featureEnabled("outcome-memory"),
      });
      const plan = planned.plan;
      const port = planned.port();
      const seq = port.freeze({ inboxId: request.requestId, runtimeSessionId: `personal:${request.requestId}`, sourceForgetEpoch: personal.sourceForgetEpoch });
      const rechecked = port.recheck(request.requestId, seq);
      personal.seq = seq;
      personal.candidateIds = rechecked.candidateIds;
      this.#note(ids, "memory.personal.injected", "个人记忆已注入", {
        profile: plan.selection.filter(item => item.channel === "profile").length,
        retrieval: plan.selection.filter(item => item.channel === "retrieval").length,
        outcomes: plan.selection.filter(item => item.channel === "outcome").length,
        person: (plan.person ?? []).length,
        truncated: plan.profileTruncated, injected: rechecked.candidateIds.length,
      });
      // C1: drafts nobody was told about, offered only to a run that really holds both skill-draft tools (the voxloom_admin eligibility).
      const offer = this.#skillDraftOffer(tracked, request, store);
      if (offer !== null) personal.offeredDrafts = offer.ids;
      const sections = offer === null ? rechecked.sections : [...rechecked.sections, offer.section];
      if (sections.length === 0) return input;
      // Memory is per-task content: suffix blocks keep the stable prefix cache-friendly and fill the manifest's memory counts.
      const instructionBlocks = orderInstructionBlocks([
        ...(input.instructionBlocks !== undefined && input.instructionBlocks.length > 0
          ? input.instructionBlocks
          : input.instructions.map((text, index) => ({ name: `instruction_${index}`, text, stability: "prefix" as const }))),
        ...sections.map(section => ({ name: memoryBlockName(section), text: section, stability: "suffix" as const })),
      ]);
      return { ...input, instructionBlocks, instructions: instructionBlocks.map(block => block.text) };
    } catch (error) {
      this.#noteFailure(ids, "memory.personal.error", "个人记忆不可用，本次运行不使用", error, "warn");
      return input;
    }
  }

  /**
   * Binds the continuous per-caller L1-a2a store (`_a2a/<agent>/<callerKey>/`) for an inbound A2A run.
   * Never reads owner's private L2 or L3 `_person`, and never writes L2/L3 during live execution.
   */
  #bindA2aMemory(tracked: Tracked, ids: TraceIds, userId: string, request: PersonalAdmittedRequest, message: string): void {
    const manager = this.#personalMemory;
    const callerScope = request.source.connectionScope;
    if (manager?.openA2a === undefined || typeof callerScope !== "string" || callerScope.trim() === "") {
      this.#note(ids, "memory.personal.skipped", "A2A 对端发起的任务不注入个人记忆", { reason: "remote_a2a_caller" });
      return;
    }
    try {
      const key = { accountId: userId, agentId: request.agent.agentId };
      const l1 = manager.openA2a({ ...key, callerScope });
      const l2 = manager.hasAgent?.(key) === true ? manager.open(key) : null;
      const now = Date.now();
      const userMessage = stripRenderedContext(message).trim() || message;
      const sourceForgetEpoch = l1.memory().forgetEpoch();
      try {
        l1.retainInboundMessage({
          inboxId: request.requestId, messageType: "text", actorId: callerScope, actorDisplayName: callerScope, text: userMessage,
          occurredAt: now, recordedAt: now, actorKind: "human",
        });
      } catch { /* a replayed start already retained it */ }
      tracked.a2aMemory = {
        accountId: userId, agentOwnerId: request.agent.ownerAccountId, agentId: request.agent.agentId, callerScope,
        l1, l2, question: userMessage, seq: 0, candidateIds: [], learned: false, sourceForgetEpoch,
        pendingInjection: { userId, now },
      };
      this.#note(ids, "memory.a2a.bound", "A2A 独立记忆库已绑定", { caller_scope: callerScope, shareable_l2: l2 !== null });
    } catch (error) {
      this.#noteFailure(ids, "memory.a2a.error", "A2A 独立记忆不可用，本次运行不使用", error, "warn");
    }
  }

  /** Off-main-thread lexical retrieval + foreground injection strictly from this caller's L1-a2a store (never L2 private or L3). */
  async #prepareA2aMemoryInjection(tracked: Tracked, input: GenericRunInput): Promise<GenericRunInput> {
    const a2a = tracked.a2aMemory;
    const pending = a2a?.pendingInjection;
    if (a2a === undefined || pending === undefined) return input;
    delete a2a.pendingInjection;
    const { now } = pending;
    const store = a2a.l1;
    try {
      const mode = isKnowledgeQuestion(a2a.question) ? "large" : "small";
      let retrieval: MemoryEntry[] = [];
      if (store.hasVisibleDynamicCandidates(now)) {
        try {
          const segmentIds = await this.#getMemoryRetrievalWorker().search({
            dbPath: store.paths.database,
            query: a2a.question,
            mode,
            now,
            personal: true,
          }, this.#memoryRetrievalTimeoutMs);
          const memory = store.memory();
          retrieval = segmentIds
            .map(id => memory.get(id))
            .filter((entry): entry is MemoryEntry => entry !== null && !entry.sensitive);
        } catch (error) {
          if (error instanceof MemoryRetrievalTimeoutError) {
            this.#note(tracked, "memory.a2a.timeout", "A2A 独立记忆检索超时，本次跳过检索记忆继续执行", { timeout_ms: error.timeoutMs, mode }, "warn");
          } else {
            this.#noteFailure(tracked, "memory.a2a.retrieval_error", "A2A 独立记忆检索不可用，本次跳过检索记忆", error, "warn");
          }
          retrieval = [];
        }
      }
      if (this.#revoked(tracked)) return input;
      const plan = planForegroundMemory({
        entries: store.memory().listVisible(now, ["active"]),
        retrieval,
        outcomes: featureEnabled("outcome-memory") ? new OutcomeMemory(store).activeFailures(now) : [],
        senderId: a2a.callerScope,
        now,
        allowSensitive: false,
        retrievalMode: mode,
        dedupRetrieval: true,
      });
      const port = new ForegroundMemoryInjection(store.memoryInjections(), plan, null, () => Date.now());
      const seq = port.freeze({ inboxId: tracked.requestId, runtimeSessionId: `a2a:${tracked.requestId}`, sourceForgetEpoch: a2a.sourceForgetEpoch });
      const rechecked = port.recheck(tracked.requestId, seq);
      a2a.seq = seq;
      a2a.candidateIds = rechecked.candidateIds;
      this.#note(tracked, "memory.a2a.injected", "A2A 独立记忆已注入", {
        profile: plan.selection.filter(item => item.channel === "profile").length,
        retrieval: plan.selection.filter(item => item.channel === "retrieval").length,
        outcomes: plan.selection.filter(item => item.channel === "outcome").length,
        truncated: plan.profileTruncated,
        injected: rechecked.candidateIds.length,
      });
      if (rechecked.sections.length === 0) return input;
      const instructionBlocks = orderInstructionBlocks([
        ...(input.instructionBlocks !== undefined && input.instructionBlocks.length > 0
          ? input.instructionBlocks
          : input.instructions.map((text, index) => ({ name: `instruction_${index}`, text, stability: "prefix" as const }))),
        ...rechecked.sections.map(section => ({ name: memoryBlockName(section), text: section, stability: "suffix" as const })),
      ]);
      return { ...input, instructionBlocks, instructions: instructionBlocks.map(block => block.text) };
    } catch (error) {
      this.#noteFailure(tracked, "memory.a2a.error", "A2A 独立记忆不可用，本次运行不使用", error, "warn");
      return input;
    }
  }

  /**
   * Opens the L1 notebook of this run's (Agent, group). Only the Agent's own owner's run gets one (the notebook is private to the owner);
   * a run of anyone else, or one whose store cannot be opened, simply has no memory operations. Never touches L2/L3 for writing.
   */
  #bindGroupMemory(tracked: Tracked, ids: TraceIds, userId: string, request: PersonalAdmittedRequest): void {
    const groupChat = request.source.groupChat;
    const manager = this.#personalMemory;
    if (groupChat === undefined || manager?.openGroup === undefined || request.agent.ownerAccountId !== userId) return;
    try {
      const key = { accountId: userId, agentId: request.agent.agentId };
      const l1 = manager.openGroup({ ...key, groupId: groupChat.groupId });
      const l2 = manager.hasAgent?.(key) === true ? manager.open(key) : null;
      tracked.groupMemory = { groupId: groupChat.groupId, grantSeq: groupChat.grantSeq ?? null, ...key, l1, l2, sourceForgetEpoch: l1.memory().forgetEpoch() };
      this.#note(ids, "memory.group.bound", "群聊笔记本已绑定", { shareable_l2: l2 !== null });
    } catch (error) {
      this.#noteFailure(ids, "memory.group.error", "群聊笔记本不可用，本次运行不使用", error, "warn");
    }
  }

  /** The run now holds a memory store: the 「关于你自己」 section is restated with the memory operations this run really has. */
  #withMemorySelfOperations(tracked: Tracked, request: PersonalAdmittedRequest, input: GenericRunInput): GenericRunInput {
    if (tracked.self === null) return input;
    this.#refreshSelfOperations(tracked, request);
    const render = (text: string): string => text.startsWith("关于你自己\n") ? this.#selfSection(tracked) : text;
    return { ...input, instructions: input.instructions.map(render),
      ...(input.instructionBlocks === undefined ? {} : { instructionBlocks: input.instructionBlocks.map(block => ({ ...block, text: render(block.text) })) }) };
  }

  /**
   * agent_self.group_share (G4): an Agent puts a file of its own into the room, attached to its reply of this turn. The file leaves its owner's machine
   * for a room with other people, so it is the owner's call every time: the bytes are first held aside (the group's size and quota limits apply, nothing
   * is shown to the room), the owner is asked through the run's ordinary approval (the turn waits, `turn.waiting`), and only an approval attaches it.
   * No standing approval applies. The path is checked against the Agent's own working directories; an artifact is one this run published.
   */
  async #shareIntoGroup(tracked: Tracked, request: PersonalAdmittedRequest, args: Record<string, unknown>, context: { signal: AbortSignal; deadlineAt: number | null }): Promise<Record<string, unknown>> {
    const groupChat = request.source.groupChat;
    if (groupChat === undefined) throw new SelfExecutionError("self_share_not_group");
    const port = this.#groupShare;
    const execution = this.#execution;
    if (port === null || execution === null || tracked.groupMemory === undefined || this.#rehearsal) throw new SelfExecutionError("self_share_unavailable");
    const parsed = groupShareArgsSchema.safeParse(args);
    if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
    const agent = { ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId };
    // Only the Agent's own owner can approve, so only a run the owner's account runs may ask.
    if (principalAccountId(tracked.authority) !== agent.ownerAccountId) throw new SelfExecutionError("self_not_owner");
    const limits = port.limits(groupChat.groupId, agent);
    if (limits === null) throw new SelfExecutionError("self_share_unavailable");
    if (context.signal.aborted) throw new SelfExecutionError("self_cancelled");
    let bytes: Uint8Array; let name: string;
    if (parsed.data.path !== undefined) {
      const definition = (execution.loadAgent ?? loadTenantAgentDefinition)(execution.paths, { ...agent, revision: 0 });
      if (definition === null || definition === undefined) throw new SelfExecutionError("self_share_unavailable");
      const home = agentHomePath(execution.paths, agent.agentId);
      const dirs = definition.workspaceDirectories.map(dir => ({ path: dir.kind === "home" ? join(home, dir.path) : dir.path, isDefault: dir.isDefault }));
      const roots = [home, ...dirs.map(dir => dir.path)];
      const source = resolveShareSource(roots, dirs.find(dir => dir.isDefault)?.path ?? home, parsed.data.path, limits.maxFileBytes);
      if (!source.ok) throw new SelfExecutionError(source.reason === "denied" ? "self_share_source_denied" : source.reason === "too_large" ? "self_share_too_large" : "self_share_not_found");
      bytes = new Uint8Array(readFileSync(source.path));
      name = parsed.data.name ?? basename(source.path);
    } else {
      const artifacts = this.#artifacts;
      const found = artifacts?.describe(tracked.requestId, parsed.data.artifact_id!) ?? null;
      if (artifacts === null || found === null || found.kind === "json") throw new SelfExecutionError("self_share_not_found");
      if (found.sizeBytes > limits.maxFileBytes) throw new SelfExecutionError("self_share_too_large");
      bytes = found.kind === "text" ? new TextEncoder().encode(artifacts.readText(tracked.requestId, found.revisionId).text) : new Uint8Array(artifacts.readBytes(tracked.requestId, found.revisionId).bytes);
      name = parsed.data.name ?? found.name;
    }
    let staged: Attachment;
    try { staged = await port.stage(groupChat.groupId, agent, { name, bytes }); }
    catch (error) {
      if (error instanceof GroupError && error.code === "payload_too_large") throw new SelfExecutionError("self_share_too_large");
      throw new SelfExecutionError("self_share_unavailable");
    }
    // Ask the owner. The run parks in `waiting_for_approval` (the group's turn is `waiting`) until the owner decides or the approval expires.
    const summary = `把文件「${staged.name}」（${staged.mediaType}，${staged.size} 字节）发到群「${limits.groupName}」，群里所有成员都能看到`;
    const outcome = await this.#confirmMcpTool({ runRef: tracked.requestId, serverId: "voxloom-group", tool: "share_file", argsSummary: summary, level: "high", reason: "external_send", signal: context.signal });
    if (outcome !== "approved") { port.discard(groupChat.groupId, staged.sha256); return { status: outcome === "rejected" ? "declined" : "expired" }; }
    if (!port.attach(groupChat.groupId, groupChat.grantSeq ?? 0, agent, staged)) { port.discard(groupChat.groupId, staged.sha256); return { status: "expired" }; }
    this.#note(tracked, "task.group_share", "你批准了 Agent 把文件分享到群里，它会附在 Agent 这一轮的回复里", { operation: "group_share", outcome: "approved", name: staged.name, size: staged.size }, "info");
    return { status: "shared", name: staged.name, media_type: staged.mediaType, size: staged.size };
  }

  /**
   * agent_self.memory_search / memory_get / memory_note. The store is the run's own (principal account x this Agent, plus the same
   * account's person layer for reads); no argument selects an account, Agent or store. Authorization is decided here, never in the executor.
   */
  async #agentMemory(tracked: Tracked, request: PersonalAdmittedRequest, operation: MemoryOperation, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const unavailable = (): never => { throw new SelfExecutionError("self_memory_unavailable"); };
    if (tracked.groupMemory !== undefined) return await this.#groupAgentMemory(tracked, request, operation, args);
    if (tracked.a2aMemory !== undefined) return await this.#a2aAgentMemory(tracked, request, operation, args);
    const personal = tracked.personal;
    const service = this.personalMemoryService();
    let accountId: string;
    try { accountId = principalAccountId(tracked.authority); } catch { return unavailable(); }
    if (personal === undefined || service === null || this.#rehearsal || tracked.dryRun === true || personal.accountId !== accountId || personal.agentId !== request.agent.agentId
      || this.#mcpEntries.isGuest(accountId) || !(await this.#selfUsable(tracked))) return unavailable();
    if (operation === "memory_note" && MEMORY_NOTE_REFUSED_PROVIDERS.includes(request.source.provider)) throw new SelfExecutionError("self_delegated_run");
    const scope = { accountId, agentId: request.agent.agentId };
    const budget = tracked.agentMemory ??= { search: 0, get: 0, note: 0, notes: new Map(), notedTexts: [] };
    const fail = (error: unknown): never => { throw error instanceof SelfExecutionError ? error : new SelfExecutionError(error instanceof PersonalMemoryError && error.code === "invalid_arguments" ? "self_invalid_input" : "self_failed"); };
    const now = Date.now();
    try {
      if (operation === "memory_search") {
        const parsed = memorySearchArgsSchema.safeParse(args);
        if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
        if (budget.search >= AGENT_MEMORY_BUDGET.search) throw new SelfExecutionError("self_memory_budget");
        budget.search += 1;
        const found = agentMemorySearch(service.memory, scope, parsed.data, now);
        this.#note(tracked, "memory.agent.search", "Agent 检索了个人记忆", { results: found.results.length, truncated: found.truncated === true });
        return found as unknown as Record<string, unknown>;
      }
      if (operation === "memory_get") {
        const parsed = memoryGetArgsSchema.safeParse(args);
        if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
        if (budget.get >= AGENT_MEMORY_BUDGET.get) throw new SelfExecutionError("self_memory_budget");
        budget.get += 1;
        const found = agentMemoryGet(service.memory, scope, parsed.data.id, now);
        this.#note(tracked, "memory.agent.get", "Agent 读取了一条个人记忆", { found: found !== null });
        if (found === null) throw new SelfExecutionError("self_memory_not_found");
        return found as unknown as Record<string, unknown>;
      }
      const parsed = memoryNoteArgsSchema.safeParse(args);
      if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
      const replay = budget.notes.get(parsed.data.idempotency_key);
      if (replay !== undefined) return replay as unknown as Record<string, unknown>;
      if (budget.note >= AGENT_MEMORY_BUDGET.note) throw new SelfExecutionError("self_memory_budget");
      budget.note += 1;
      const result = agentMemoryNote(service.memory, scope, { text: parsed.data.text, ...(parsed.data.kind === undefined ? {} : { kind: parsed.data.kind }), runId: tracked.requestId, idempotencyKey: parsed.data.idempotency_key, forgetEpoch: personal.sourceForgetEpoch }, now);
      budget.notes.set(parsed.data.idempotency_key, result);
      if (result.status === "noted" || result.status === "duplicate") budget.notedTexts.push(parsed.data.text);
      this.#note(tracked, "memory.agent.note", "Agent 记录了一条个人记忆", { status: result.status, ...("reason" in result ? { reason: result.reason } : {}) }, result.status === "rejected" ? "warn" : "info");
      return result as unknown as Record<string, unknown>;
    } catch (error) { return fail(error); }
  }

  /** memory_search / memory_get / memory_note of a group run: L1 of this group, its pins and the L2 entries the owner shared with it. Never L2/L3 writes. */
  async #groupAgentMemory(tracked: Tracked, request: PersonalAdmittedRequest, operation: MemoryOperation, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const unavailable = (): never => { throw new SelfExecutionError("self_memory_unavailable"); };
    const ctx = tracked.groupMemory!;
    let accountId: string;
    try { accountId = principalAccountId(tracked.authority); } catch { return unavailable(); }
    if (this.#rehearsal || tracked.dryRun === true || ctx.accountId !== accountId || ctx.agentId !== request.agent.agentId || request.source.groupChat?.groupId !== ctx.groupId
      || this.#mcpEntries.isGuest(accountId) || !(await this.#selfUsable(tracked))) return unavailable();
    const budget = tracked.agentMemory ??= { search: 0, get: 0, note: 0, notes: new Map(), notedTexts: [] };
    const fail = (error: unknown): never => { throw error instanceof SelfExecutionError ? error : new SelfExecutionError(error instanceof PersonalMemoryError && error.code === "invalid_arguments" ? "self_invalid_input" : "self_failed"); };
    const now = Date.now();
    try {
      if (operation === "memory_search") {
        const parsed = memorySearchArgsSchema.safeParse(args);
        if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
        if (budget.search >= AGENT_MEMORY_BUDGET.search) throw new SelfExecutionError("self_memory_budget");
        budget.search += 1;
        const found = groupMemorySearch(ctx, this.#groupMemory, parsed.data, now);
        this.#note(tracked, "memory.group.search", "Agent 检索了群聊笔记本", { results: found.results.length, truncated: found.truncated === true });
        return found as unknown as Record<string, unknown>;
      }
      if (operation === "memory_get") {
        const parsed = memoryGetArgsSchema.safeParse(args);
        if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
        if (budget.get >= AGENT_MEMORY_BUDGET.get) throw new SelfExecutionError("self_memory_budget");
        budget.get += 1;
        const found = groupMemoryGet(ctx, this.#groupMemory, parsed.data.id, now);
        this.#note(tracked, "memory.group.get", "Agent 读取了一条群聊笔记", { found: found !== null });
        if (found === null) throw new SelfExecutionError("self_memory_not_found");
        return found as unknown as Record<string, unknown>;
      }
      const parsed = memoryNoteArgsSchema.safeParse(args);
      if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
      const replay = budget.notes.get(parsed.data.idempotency_key);
      if (replay !== undefined) return replay as unknown as Record<string, unknown>;
      if (budget.note >= AGENT_MEMORY_BUDGET.note) throw new SelfExecutionError("self_memory_budget");
      budget.note += 1;
      const result: AgentMemoryNoteResult = parsed.data.pin === true
        ? groupMemoryPin(ctx, this.#groupMemory, { text: parsed.data.text, agent: { ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId }, seqs: parsed.data.seqs })
        : groupMemoryNote(ctx, this.#groupMemory, { text: parsed.data.text, runId: tracked.requestId, idempotencyKey: parsed.data.idempotency_key, seqs: parsed.data.seqs }, now);
      budget.notes.set(parsed.data.idempotency_key, result);
      this.#note(tracked, "memory.group.note", "Agent 记录了一条群聊笔记", { status: result.status, ...("reason" in result ? { reason: result.reason } : {}) }, result.status === "rejected" ? "warn" : "info");
      return result as unknown as Record<string, unknown>;
    } catch (error) { return fail(error); }
  }

  /** memory_search / memory_get / memory_note of an inbound A2A run: strictly this caller's L1-a2a store + read-only A2A-shareable L2. Never writes L2/L3. */
  async #a2aAgentMemory(tracked: Tracked, request: PersonalAdmittedRequest, operation: MemoryOperation, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const unavailable = (): never => { throw new SelfExecutionError("self_memory_unavailable"); };
    const ctx = tracked.a2aMemory!;
    let accountId: string;
    try { accountId = principalAccountId(tracked.authority); } catch { return unavailable(); }
    if (this.#rehearsal || tracked.dryRun === true || ctx.accountId !== accountId || ctx.agentId !== request.agent.agentId
      || request.source.provider !== "a2a" || request.source.connectionScope !== ctx.callerScope
      || this.#mcpEntries.isGuest(accountId) || !(await this.#selfUsable(tracked))) return unavailable();
    const budget = tracked.agentMemory ??= { search: 0, get: 0, note: 0, notes: new Map(), notedTexts: [] };
    const fail = (error: unknown): never => { throw error instanceof SelfExecutionError ? error : new SelfExecutionError(error instanceof PersonalMemoryError && error.code === "invalid_arguments" ? "self_invalid_input" : "self_failed"); };
    const now = Date.now();
    try {
      if (operation === "memory_search") {
        const parsed = memorySearchArgsSchema.safeParse(args);
        if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
        if (budget.search >= AGENT_MEMORY_BUDGET.search) throw new SelfExecutionError("self_memory_budget");
        budget.search += 1;
        const found = a2aMemorySearch(ctx, parsed.data, now);
        this.#note(tracked, "memory.a2a.search", "Agent 检索了 A2A 独立记忆", { results: found.results.length, truncated: found.truncated === true });
        return found as unknown as Record<string, unknown>;
      }
      if (operation === "memory_get") {
        const parsed = memoryGetArgsSchema.safeParse(args);
        if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
        if (budget.get >= AGENT_MEMORY_BUDGET.get) throw new SelfExecutionError("self_memory_budget");
        budget.get += 1;
        const found = a2aMemoryGet(ctx, parsed.data.id, now);
        this.#note(tracked, "memory.a2a.get", "Agent 读取了一条 A2A 独立记忆", { found: found !== null });
        if (found === null) throw new SelfExecutionError("self_memory_not_found");
        return found as unknown as Record<string, unknown>;
      }
      const parsed = memoryNoteArgsSchema.safeParse(args);
      if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
      const replay = budget.notes.get(parsed.data.idempotency_key);
      if (replay !== undefined) return replay as unknown as Record<string, unknown>;
      if (budget.note >= AGENT_MEMORY_BUDGET.note) throw new SelfExecutionError("self_memory_budget");
      budget.note += 1;
      const result = a2aMemoryNote(ctx, { text: parsed.data.text, ...(parsed.data.kind === undefined ? {} : { kind: parsed.data.kind }), runId: tracked.requestId, idempotencyKey: parsed.data.idempotency_key }, now);
      budget.notes.set(parsed.data.idempotency_key, result);
      if (result.status === "noted" || result.status === "duplicate") budget.notedTexts.push(parsed.data.text);
      this.#note(tracked, "memory.a2a.note", "Agent 记录了一条 A2A 独立记忆", { status: result.status, ...("reason" in result ? { reason: result.reason } : {}) }, result.status === "rejected" ? "warn" : "info");
      return result as unknown as Record<string, unknown>;
    } catch (error) { return fail(error); }
  }

  #bindPersonalMemory(tracked: Tracked): void {
    const a2a = tracked.a2aMemory;
    if (a2a !== undefined && tracked.runtimeRunId !== null && a2a.candidateIds.length > 0) {
      try { a2a.l1.memoryInjections().bind(tracked.requestId, a2a.seq, a2a.candidateIds, tracked.runtimeRunId); } catch { /* best effort */ }
    }
    const personal = tracked.personal;
    if (personal === undefined || tracked.runtimeRunId === null) return;
    if (personal.candidateIds.length > 0) {
      try { personal.store.memoryInjections().bind(tracked.requestId, personal.seq, personal.candidateIds, tracked.runtimeRunId); } catch { /* best effort */ }
    }
    // C1: the offer block reached a submitted run; the drafts count as offered from now on (once, never again).
    const offered = personal.offeredDrafts;
    if (offered !== undefined && offered.length > 0) {
      personal.offeredDrafts = [];
      try { personal.store.memory().markSkillCandidatesOffered(offered); } catch { /* best effort: a draft may be offered once more */ }
    }
  }

  /**
   * C1: the `MEMORY_SKILL_DRAFTS` section for this run, or null. The tools it names (promote_skill_candidate, dismiss_skill_candidate) are
   * granted exactly when the run is eligible for voxloom_admin: a human-triggered run of the owner's own account (not scheduled, delegated,
   * agent_call, A2A, MCP or twin; admin wired). Group-sourced and delegated runs never reach this point (see {@link #withPersonalMemory}).
   * `tracked.sharedPlugins` is still null here; it only exists for group-member runs, which were returned earlier.
   */
  #holdsAdminTools(tracked: Tracked, request: PersonalAdmittedRequest): boolean {
    try { return this.#admin !== null && this.#adminRefusal(tracked, request.source, false) === null; } catch { return false; }
  }

  #skillDraftOffer(tracked: Tracked, request: PersonalAdmittedRequest, store: WorkspaceStore): { section: string; ids: string[] } | null {
    try {
      if (!this.#holdsAdminTools(tracked, request)) return null;
      const drafts = store.memory().unofferedSkillCandidates(SKILL_DRAFT_OFFER_MAX);
      const section = renderSkillDraftOffer(drafts);
      return section === null ? null : { section, ids: drafts.map(d => d.candidateId) };
    } catch { return null; }
  }

  /** A native CLI result the host itself saw is an outcome fact (design 2026-11-04 §1). */
  #observeCliOutcome(tracked: Tracked, cli: string, argv: readonly string[], result: { status: string; returncode: number | null; stderr: string }): void {
    try { tracked.outcomes.observeNativeCli({ cli, argv, status: result.status, returncode: result.returncode, stderr: result.stderr }); } catch { /* observation never affects the run */ }
  }

  /** Every terminal status records: a failed run's tool outcomes are still facts. Counts only in the trace. */
  #recordPersonalOutcomes(tracked: Tracked): void {
    const a2a = tracked.a2aMemory;
    if (a2a !== undefined && a2a.recordedOutcomes !== true && featureEnabled("outcome-memory")) {
      a2a.recordedOutcomes = true;
      try {
        const recorded = new OutcomeMemory(a2a.l1).record(tracked.outcomes.drain(), {
          sourceRuntimeRunId: tracked.runtimeRunId ?? tracked.requestId, sourceForgetEpoch: a2a.sourceForgetEpoch,
          createdByAgentId: a2a.agentId, now: Date.now(),
        });
        this.#note(tracked, "memory.a2a.outcomes.recorded", "A2A 结果记忆", recorded);
      } catch (error) {
        this.#noteFailure(tracked, "memory.a2a.outcomes.failed", "A2A 结果记忆写入失败", error, "warn");
      }
      return;
    }
    const personal = tracked.personal;
    if (personal === undefined || personal.recordedOutcomes === true || !featureEnabled("outcome-memory")) return;
    personal.recordedOutcomes = true;
    try {
      const recorded = new OutcomeMemory(personal.store).record(tracked.outcomes.drain(), {
        sourceRuntimeRunId: tracked.runtimeRunId ?? tracked.requestId, sourceForgetEpoch: personal.sourceForgetEpoch,
        createdByAgentId: personal.agentId, now: Date.now(),
      });
      this.#note(tracked, "memory.outcomes.recorded", "结果记忆", recorded);
    } catch (error) {
      this.#noteFailure(tracked, "memory.outcomes.failed", "结果记忆写入失败", error, "warn");
    }
  }

  /** Completed results only (a partial one is never learned). The assistant text is retained, then offered to the content gate. */
  #learnPersonalMemory(tracked: Tracked, text: string): void {
    if (tracked.a2aMemory !== undefined) {
      this.#learnA2aMemory(tracked, text);
      return;
    }
    const personal = tracked.personal;
    if (personal === undefined || personal.learned || tracked.runtimeRunId === null) return;
    personal.learned = true;
    if (personal.automated === true) {
      this.#note(tracked, "memory.personal.learn_skipped", "定时或监听任务不自动学习个人记忆", { reason: "automated_run" });
      return;
    }
    try {
      const store = personal.store;
      const now = Date.now();
      const epoch = personal.sourceForgetEpoch;
      // B2: which injected memories did the answer use. Best effort; the list also feeds the extractor's `corrects`.
      let injected: InjectedMemory[] = [];
      try { injected = recordRunMemoryUsage(store.memory(), { runtimeRunId: tracked.runtimeRunId, answer: text, now }); } catch { /* signals are best effort */ }
      if (store.memory().forgetEpoch() !== epoch) {
        // Forgotten while the task ran: keep the answer as an execution record with unknown epoch (never learnable), do not learn.
        store.retainAssistantMessage({ runtimeRunId: tracked.runtimeRunId, actorId: personal.agentId, actorDisplayName: "assistant", text, recordedAt: now });
        this.#note(tracked, "memory.personal.learn_skipped", "个人记忆在运行期间被忘记，本轮不学习", { reason: "forget_epoch_changed", source_epoch: epoch });
        return;
      }
      store.retainAssistantMessage({ runtimeRunId: tracked.runtimeRunId, actorId: personal.agentId, actorDisplayName: "assistant", text, recordedAt: now, sourceForgetEpoch: epoch });
      if (this.#factExtractor !== null) {
        // Extraction is a model call: it runs detached so the run finishes now. Any failure falls back to the transcript episode.
        void this.#extractPersonalFacts(tracked, personal, text, epoch, injected);
        return;
      }
      this.#learnEpisode(tracked, personal, text, epoch, now);
    } catch (error) { this.#noteFailure(tracked, "memory.personal.learn_failed", "个人记忆学习失败", error, "warn"); }
  }

  /**
   * C2: how this completed task was done, from its own step trace (the last PROCEDURE_OUTLINE_TRACE_STEPS narration-relevant steps), for
   * the fact extractor. Null below 3 tool steps and on any error: the extractor then runs exactly as without an outline.
   */
  #procedureOutline(tracked: Tracked): string[] | null {
    if (this.#traces === null) return null;
    try {
      const userId = traceUserId(tracked);
      const relevant = new Set(["model.requested", "model.text", "model.tool.request.completed", "task.admitted", "run.prepared", "run.started", "run.completed", "run.failed"]);
      const steps: TraceStep[] = [];
      for (let after = 0, guard = 0; guard < 40; guard += 1) {
        const page = this.#traces.read(userId, tracked.requestId, { after, limit: 500 });
        for (const step of page.steps) if (relevant.has(step.kind)) steps.push(step);
        if (!page.hasMore) break;
        after = page.nextAfter;
      }
      return buildProcedureOutline(narrationFromTrace(steps.slice(-PROCEDURE_OUTLINE_TRACE_STEPS)));
    } catch { return null; }
  }

  /** Today's "question + answer" transcript chunk, stored as an `episode` (P1-1 fallback). */
  #learnEpisode(tracked: Tracked, personal: NonNullable<Tracked["personal"]>, text: string, epoch: number, now: number): void {
    const store = personal.store;
    const signalKind = knowledgeSignalKind(personal.question);
    const questionMessageId = store.inboundMessageId(tracked.requestId);
    const candidate = new DynamicKnowledgeService(store).observeCompletedTurn({
      sourceRuntimeRunId: tracked.runtimeRunId ?? tracked.requestId, question: personal.question, answer: text,
      ...(signalKind === null ? {} : { kind: signalKind }),
      sourceMessageIds: store.listRecentConversationMessages(12).map(message => message.messageId),
      sourceForgetEpoch: epoch,
      ...(questionMessageId === null ? {} : { questionMessageId }),
      proposerActorId: personal.accountId, createdByAgentId: personal.agentId, createdAt: now,
      factType: "episode",
    });
    this.#note(tracked, "memory.personal.learned", "个人记忆已处理本轮", { candidates: candidate === null ? 0 : 1 });
  }

  async #extractPersonalFacts(tracked: Tracked, personal: NonNullable<Tracked["personal"]>, text: string, epoch: number, injected: readonly InjectedMemory[] = []): Promise<void> {
    const runId = tracked.runtimeRunId ?? tracked.requestId;
    try {
      const modelId = this.#memoryModelFor?.(personal.agentOwnerId, personal.agentId) ?? null;
      const outline = this.#procedureOutline(tracked);
      const alreadyNoted = tracked.agentMemory?.notedTexts ?? [];
      const facts = await extractFacts({ question: personal.question, answer: text, port: this.#factExtractor!, modelId, ownerAccountId: personal.agentOwnerId, injected,
        ...(outline === null ? {} : { outline }),
        ...(alreadyNoted.length === 0 ? {} : { alreadyNoted }) });
      const now = Date.now();
      const recorded = recordExtractedFacts(personal.store.memory(), facts, {
        sourceRuntimeRunId: runId, sourceForgetEpoch: epoch, createdByAgentId: personal.agentId, now,
        sameRunNotePrefix: `${tracked.requestId}#note:`,
        onFactStored: correctionRecorder(personal.store.memory(), { runtimeRunId: runId, injected, now }),
        ...(this.#personalMemory?.openPerson === undefined ? {} : { openPerson: () => this.#personalMemory!.openPerson!(personal.accountId).memory() }),
      });
      this.#note(tracked, "memory.extract.recorded", "个人记忆已提取事实", { ...recorded });
    } catch (error) {
      this.#noteFailure(tracked, "memory.extract.failed", "事实提取失败，改记为本轮摘录", error, "warn");
      try { this.#learnEpisode(tracked, personal, text, epoch, Date.now()); }
      catch (fallback) { this.#noteFailure(tracked, "memory.personal.learn_failed", "个人记忆学习失败", fallback, "warn"); }
    }
    const manager = this.#personalMemory;
    await this.#indexAliases(tracked, personal, [
      () => personal.store,
      ...(manager?.openPerson === undefined || manager.hasPerson?.(personal.accountId) !== true ? [] : [() => manager.openPerson!(personal.accountId)]),
    ]);
  }

  /** Gives the entries this run (or an earlier one) left without other wordings their aliases, so later questions find them. Best effort, detached. */
  async #indexAliases(tracked: Tracked, owner: { agentOwnerId: string; agentId: string }, stores: ReadonlyArray<() => WorkspaceStore>): Promise<void> {
    if (this.#factExtractor === null) return;
    for (const open of stores) {
      try {
        const modelId = this.#memoryModelFor?.(owner.agentOwnerId, owner.agentId) ?? null;
        const result = await indexMemoryAliases(open().memory(), { port: this.#factExtractor, modelId, ownerAccountId: owner.agentOwnerId });
        if (result.indexed > 0 || result.failed > 0) this.#note(tracked, "memory.aliases.indexed", "记忆的其他说法已更新", { ...result }, result.failed > 0 ? "warn" : "info");
      } catch (error) { this.#noteFailure(tracked, "memory.aliases.failed", "记忆的其他说法未能更新", error, "warn"); }
    }
  }

  /** Retains and extracts facts from a completed inbound A2A turn strictly into this caller's L1-a2a store (never L2 or L3 `_person`). */
  #learnA2aMemory(tracked: Tracked, text: string): void {
    const a2a = tracked.a2aMemory;
    if (a2a === undefined || a2a.learned || tracked.runtimeRunId === null) return;
    a2a.learned = true;
    try {
      const store = a2a.l1;
      const now = Date.now();
      const epoch = a2a.sourceForgetEpoch;
      let injected: InjectedMemory[] = [];
      try { injected = recordRunMemoryUsage(store.memory(), { runtimeRunId: tracked.runtimeRunId, answer: text, now }); } catch { /* best effort */ }
      if (store.memory().forgetEpoch() !== epoch) {
        store.retainAssistantMessage({ runtimeRunId: tracked.runtimeRunId, actorId: a2a.agentId, actorDisplayName: "assistant", text, recordedAt: now });
        this.#note(tracked, "memory.a2a.learn_skipped", "A2A 独立记忆在运行期间被重置，本轮不学习", { reason: "forget_epoch_changed", source_epoch: epoch });
        return;
      }
      store.retainAssistantMessage({ runtimeRunId: tracked.runtimeRunId, actorId: a2a.agentId, actorDisplayName: "assistant", text, recordedAt: now, sourceForgetEpoch: epoch });
      if (this.#factExtractor !== null) {
        void this.#extractA2aFacts(tracked, a2a, text, epoch, injected);
        return;
      }
      this.#learnA2aEpisode(tracked, a2a, text, epoch, now);
    } catch (error) { this.#noteFailure(tracked, "memory.a2a.learn_failed", "A2A 独立记忆学习失败", error, "warn"); }
  }

  #learnA2aEpisode(tracked: Tracked, a2a: A2aRunMemory, text: string, epoch: number, now: number): void {
    const store = a2a.l1;
    const signalKind = knowledgeSignalKind(a2a.question);
    const questionMessageId = store.inboundMessageId(tracked.requestId);
    const candidate = new DynamicKnowledgeService(store).observeCompletedTurn({
      sourceRuntimeRunId: tracked.runtimeRunId ?? tracked.requestId, question: a2a.question, answer: text,
      ...(signalKind === null ? {} : { kind: signalKind }),
      sourceMessageIds: store.listRecentConversationMessages(12).map(message => message.messageId),
      sourceForgetEpoch: epoch,
      ...(questionMessageId === null ? {} : { questionMessageId }),
      proposerActorId: a2a.callerScope, createdByAgentId: a2a.agentId, createdAt: now,
      factType: "episode",
    });
    this.#note(tracked, "memory.a2a.learned", "A2A 独立记忆已处理本轮", { candidates: candidate === null ? 0 : 1 });
  }

  async #extractA2aFacts(tracked: Tracked, a2a: A2aRunMemory, text: string, epoch: number, injected: readonly InjectedMemory[] = []): Promise<void> {
    const runId = tracked.runtimeRunId ?? tracked.requestId;
    try {
      const modelId = this.#memoryModelFor?.(a2a.agentOwnerId, a2a.agentId) ?? null;
      const outline = this.#procedureOutline(tracked);
      const alreadyNoted = tracked.agentMemory?.notedTexts ?? [];
      const facts = await extractFacts({
        question: a2a.question, answer: text, port: this.#factExtractor!, modelId, ownerAccountId: a2a.agentOwnerId, injected,
        ...(outline === null ? {} : { outline }),
        ...(alreadyNoted.length === 0 ? {} : { alreadyNoted }),
      });
      const now = Date.now();
      // Deliberately NO `openPerson`: inbound A2A facts stay inside this caller's L1-a2a store and NEVER touch L3 `_person` or main L2.
      const recorded = recordExtractedFacts(a2a.l1.memory(), facts, {
        sourceRuntimeRunId: runId, sourceForgetEpoch: epoch, createdByAgentId: a2a.agentId, now,
        sameRunNotePrefix: `${tracked.requestId}#note:`,
        onFactStored: correctionRecorder(a2a.l1.memory(), { runtimeRunId: runId, injected, now }),
      });
      this.#note(tracked, "memory.a2a.extract.recorded", "A2A 独立记忆已提取事实", { ...recorded });
    } catch (error) {
      this.#noteFailure(tracked, "memory.a2a.extract.failed", "A2A 事实提取失败，改记为本轮摘录", error, "warn");
      try { this.#learnA2aEpisode(tracked, a2a, text, epoch, Date.now()); }
      catch (fallback) { this.#noteFailure(tracked, "memory.a2a.learn_failed", "A2A 独立记忆学习失败", fallback, "warn"); }
    }
    await this.#indexAliases(tracked, a2a, [() => a2a.l1]);
  }

  /**
   * Freezes the run's account-library and group-granted skills at start and appends the 「SKILL 位置」 section. The Agent owner's
   * library is always visible; grants only for a task from a platform group installation. The same scope is frozen for executor
   * runs; there the executor fetches the packages through the link (`skills.fetch`, see {@link #executorSkillPackages}).
   */
  #withSharedSkills(input: GenericRunInput, request: PersonalAdmittedRequest, installation: { installationId: string; hostAccountId: string } | undefined, authority: RunAuthority, ids?: TraceIds, selection?: InstallationRunPolicy): GenericRunInput {
    const sharing = this.#skillSharing;
    const platformPaths = this.#execution!.paths;
    const ownerId = request.agent.ownerAccountId;
    const rootOf = (owner: SkillOwner): string | null => {
      try { return owner.kind === "platform" ? platformPaths.root : prepareAccountTenant(platformPaths, owner.accountId).root; } catch { return null; }
    };
    const owner: SkillOwner = ownerId === PLATFORM_OWNER_ACCOUNT_ID ? { kind: "platform" } : { kind: "account", accountId: ownerId };
    let groupGrants: ReturnType<GrantResolver["forRun"]> = [];
    if (sharing?.grants != null && installation !== undefined && installation.hostAccountId === PLATFORM_OWNER_ACCOUNT_ID) {
      try {
        const epoch = sharing.bindingEpoch(installation.installationId);
        if (epoch !== null) groupGrants = sharing.grants.forRun(authority, { installationId: installation.installationId, hostAccountId: installation.hostAccountId, bindingEpoch: epoch }, "skill");
      } catch { groupGrants = []; }
    }
    const twin = request.source.provider === "digital_twin" ? request.source.digitalTwin : undefined;
    const twinGroup = twin === undefined || !this.#twinAuthorityLive(request) ? undefined : this.#resolveTwinGroup(twin);
    if (request.source.provider === "digital_twin" && twinGroup === undefined) throw new Error("digital_twin_authority_changed");
    const resolved = resolveRunSkillScope({
      ...(selection === undefined ? {} : { selection }),
      agentSkills: input.skills ?? [], builtinNames: builtinSkillIndex().map(skill => skill.name),
      ownerLibrary: sharing === undefined || twin !== undefined || (request.source.provider === "workbench" && parseTeamContext(request.teamContext)?.delegation !== undefined) ? null : { owner, entries: libraryEntriesAt(rootOf(owner)) },
      ...(twinGroup === undefined ? {} : { groupSkillProjection: { owner, items: twinGroup.shareScope.skills.items, maxLevel: twinGroup.shareScope.skills.maxLevel } }),
      groupGrants, libraryOf: who => libraryEntriesAt(rootOf(who)),
    });
    if (ids !== undefined && resolved.loadedSkills.length > 0) {
      const high = resolved.loadedLevels.some(item => item.level === "high");
      const label = { read: "读", write: "写", high: "高风险" } as const;
      this.#note(ids, "skills.levels", `本轮加载了 ${resolved.loadedSkills.length} 个 Skill${resolved.loadedLevels.length > 0 ? `（含${high ? "高风险" : "写级"}）` : ""}：${resolved.loadedSkills.map(item => `${item.name}（${label[item.level]}）`).join("、")}`,
        { skills: resolved.loadedSkills.map(item => ({ name: item.name, level: item.level, origin: item.origin })) }, high ? "warn" : "info");
    }
    let extra = resolved.extraSkillScope;
    if (extra !== null) {
      try { extra = materializeExtraSkillScope(extra, { dataRootOf: rootOf, warn: m => console.warn(m) }); }
      catch (error) { console.warn(`shared skills unavailable: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`); extra = null; }
    }
    return { ...input, instructions: [...input.instructions, resolved.awareness], ...(extra === null || extra.refs.length === 0 ? {} : { extraSkillScope: extra }) };
  }

  /**
   * Awaits one Runtime execution (the first run, or a reply that resumes the same run). It either parks the
   * task on a question or ends it; there is no third outcome.
   */
  async #execute(tracked: Tracked, input: GenericRunInput): Promise<void> {
    tracked.diagnosticReason = null;
    tracked.finalBody = null;
    let final: Final = "failed";
    let parked = false;
    // Why the task ended the way it did; recorded on the trace, never part of a view.
    let reason = "unexpected_error";
    try {
      if (this.#revoked(tracked)) { final = "cancelled"; reason = "owner_cancelled"; return; }
      if (tracked.personal?.pendingInjection !== undefined) {
        input = await this.#preparePersonalMemoryInjection(tracked, input);
        tracked.input = input;
        if (this.#revoked(tracked)) { final = "cancelled"; reason = "owner_cancelled"; return; }
      }
      if (tracked.a2aMemory?.pendingInjection !== undefined) {
        input = await this.#prepareA2aMemoryInjection(tracked, input);
        tracked.input = input;
        if (this.#revoked(tracked)) { final = "cancelled"; reason = "owner_cancelled"; return; }
      }
      tracked.runRound += 1;
      this.#openRunRound(tracked);
      const result = this.#inProcess !== null ? await this.#runInProcess(tracked, input) : await this.#runViaExecutor(tracked, input);
      if (result === null) {
        final = "cancelled"; reason = "owner_cancelled";
        // A continuation that was cancelled before it dispatched: the Runtime run is still parked and no record can reach it.
        await this.#cancelRun(tracked);
        return;
      }
      tracked.runtimeRunId ??= result.runtimeRunId;
      this.#bindPersonalMemory(tracked);
      // A suspension is reported before the Run row's status projection, so the wait kind comes from the result.
      let status: string;
      try { status = result.waitingStatus !== null ? result.waitingStatus : await result.projectedStatus(); } catch { status = result.status; }
      this.#note(tracked, "run.settled", result.waitingStatus !== null ? `运行已挂起（${status}）` : `运行结束（${status}）`,
        { status, reported_status: result.status, ...(result.waitingStatus === null ? {} : { waiting_status: result.waitingStatus }),
          ...(tracked.mcp?.budget?.() ? { mcp: tracked.mcp.budget() } : {}) },
        status === "completed" ? "info" : status.startsWith("waiting_") || status === "cancelled" ? "warn" : "error");
      if (status === "waiting_user" && !this.#revoked(tracked)) {
        // The only wait with a reply path here: the owner answers through replyTask. The task stays live.
        const question = safeQuestion(result.resultText);
        const interaction = result.questionInteraction === undefined ? null : { token: randomUUID(), choices: [...result.questionInteraction.choices] };
        // "close" mode: end this execution round before the task is shown as waiting, so a reply can never race the close.
        const closing = await this.#closeParkedRound(tracked);
        if (closing === "lost") { final = "failed"; reason = "park_close_failed"; await this.#cancelRun(tracked); return; }
        if (this.#revoked(tracked)) { final = "cancelled"; reason = "owner_cancelled"; await this.#cancelRun(tracked); return; }
        // The durable record is part of the step that makes the park effective: a wait no other process could answer is not a wait.
        if (closing === "closed") {
          try { this.#persistPark(tracked, question ?? "", interaction); }
          catch (error) { this.#noteFailure(tracked, "park.record_failed", "无法保存等待状态，任务结束", error, "error"); final = "failed"; reason = "park_record_failed"; await this.#cancelRun(tracked); return; }
        }
        tracked.waitingForInput = true; tracked.question = question; tracked.questionInteraction = interaction; parked = true;
        try {
          const logged = await tracked.sink?.writeParentEvent({ kind: "question", text: question ?? "", ...(interaction === null ? {} : { interaction }) }, { taskId: tracked.requestId, runRound: tracked.runRound, sourceSeq: 0 });
          if (logged !== undefined && closing === "closed") { try { this.#store.parks().setQuestionSeq(tracked.requestId, logged.readSeq); } catch { /* the log still holds the question */ } }
        } catch { this.#lostEvents(tracked); }
        this.#note(tracked, "task.waiting_for_input", "等待你的回复", undefined, "warn");
        // A child's question goes to the calling Agent (ignored for tasks that are not agent_call children).
        this.#agentCalls?.onChildQuestion(tracked.requestId, question ?? "");
        return;
      }
      if (status === "waiting_personal_authority" && tracked.authorityMode === "wait" && result.personalAuthority !== undefined) {
        // Step 3: the run waits on an approval / account. The round ends here exactly like a question park; a later decision resumes the call.
        const closing = await this.#closeParkedRound(tracked);
        if (closing !== "closed") {
          // The wait cannot be answered through the legacy path: end explicitly instead of leaving a call parked for nobody.
          this.#fenceTracked(tracked); await this.#cancelRun(tracked);
          final = "failed"; reason = closing === "lost" ? "park_close_failed" : "unanswerable_wait_waiting_personal_authority";
          return;
        }
        if (this.#revoked(tracked)) { final = "cancelled"; reason = "owner_cancelled"; await this.#cancelRun(tracked); return; }
        try { tracked.authorityPark = this.#persistAuthorityPark(tracked, result.personalAuthority); }
        catch (error) { this.#noteFailure(tracked, "park.record_failed", "无法保存等待状态，任务结束", error, "error"); final = "failed"; reason = "park_record_failed"; await this.#cancelRun(tracked); return; }
        parked = true;
        const kind = tracked.authorityPark.kind;
        this.#note(tracked, kind === "approval" ? "task.waiting_for_approval" : "task.waiting_for_account", kind === "approval" ? "等待你确认一项操作" : "等待连接工作账号", undefined, "warn");
        await this.#emitRunStatus(tracked, kind === "approval" ? "waiting_approval" : "waiting_account");
        try { this.#agentCalls?.onChildHold(tracked.requestId, kind === "approval" ? "waiting_for_approval" : "waiting_for_account"); } catch { /* observation only */ }
        // A resume that the host port refused (revoked, grant withdrawn, approval rejected or expired meanwhile) leaves the call parked in the
        // Runtime with nothing executed: end it as denied now so the run moves on, instead of waiting for a decision that cannot come.
        if (result.personalAuthority.denied !== undefined) {
          const park = this.#parkOf(tracked.requestId);
          if (park !== null && park.authority !== undefined) {
            try { this.#startAuthorityContinuation(principalAccountId(tracked.authority), tracked, park, "deny_call", this.#denyReason(tracked, park)); }
            catch (error) { this.#noteFailure(tracked, "park.deny_failed", "无法结束被拒绝的等待，任务保持等待", error, "warn"); }
          }
        }
        return;
      }
      if (result.waitingStatus !== null || status.startsWith("waiting_")) {
        // waiting_approval / waiting_plan_approval / waiting_workspace(_binding) are Runtime-side waits that this
        // flow has no way to answer (personal confirmations go through the parent port, and tasks have no workspace
        // to bind). Leaving the run parked would hang the task forever, so end it explicitly as failed.
        this.#fenceTracked(tracked);
        await this.#cancelRun(tracked);
        final = "failed"; reason = `unanswerable_wait_${status}`;
        return;
      }
      final = status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed";
      // `partial` is how the Runtime reports a run cut short, most often by the wall-clock limit of the Agent definition.
      reason = final === "completed" ? "completed" : final === "cancelled" ? "runtime_cancelled" : tracked.scopePinnedBeforeUpgrade === true ? "park_scope_pinned_before_upgrade" : tracked.scopeRevoked === true ? "park_scope_revoked" : status.startsWith("verbatim_delivery_") ? status : status === "partial" && TIMEOUT_PARTIAL_REASONS.has(tracked.diagnosticReason ?? "") ? tracked.diagnosticReason! : `runtime_${status}`;
      if (final !== "completed" && tracked.deliveryInterrupt !== undefined && tracked.runtimeClosureProven && !this.#revoked(tracked)) {
        final = "cancelled"; reason = "reply_interrupted";
      }
      if (status === "partial" && result.status === "partial" && PARTIAL_FINAL_REASONS.has(tracked.diagnosticReason ?? "")) {
        try { tracked.finalBody = safeFinalBody(result.resultText); }
        catch {
          this.#lostEvents(tracked);
          tracked.finalBody = safeResult(result.resultText);
        }
      }
      if (final === "completed") {
        const text = safeResult(result.resultText);
        tracked.result = text === null ? null : { text, completedAt: Date.now() };
        if (text !== null) this.#learnPersonalMemory(tracked, text);
        try { tracked.finalBody = safeFinalBody(result.resultText); }
        catch {
          this.#lostEvents(tracked);
          tracked.finalBody = text;
        }
        this.#settleSilentSchedule(tracked, text);
      }
    } catch (error) {
      final = "failed";
      // A task already ended elsewhere (its session dropped) has recorded why; `task.finished` stays the last step.
      reason = tracked.retired ? traceFailure(error).code : this.#noteFailure(tracked, "run.error", "运行出错", error);
      if (tracked.scopePinnedBeforeUpgrade === true) reason = "park_scope_pinned_before_upgrade";
      else if (tracked.continuationLost === true) reason = tracked.scopeRevoked === true ? "park_scope_revoked" : "park_continuation_lost";
      else if (tracked.scopeRevoked === true) reason = "park_scope_revoked";
      this.#fenceTracked(tracked);
      // A parked run whose resume failed (gate closed, link lost, bad reply) is still alive in the executor: stop it before the task is retired.
      await this.#cancelRun(tracked);
    }
    finally { if (!parked) {this.#recordPersonalOutcomes(tracked);await this.#finish(tracked, final, reason);this.#retryCleanup(tracked);} }
  }

  /** TEST ONLY path. Null: the request was revoked before a run could start. */
  async #runInProcess(tracked: Tracked, input: GenericRunInput): Promise<ExecutionOutcome | null> {
    const execution = { settledParked: false };
    tracked.inProcessExecution = execution;
    const runtime = tracked.ownerRuntime ??= await this.#inProcess!.runtime();
    if (this.#revoked(tracked)) return null;
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    const delegation = this.#workbenchDelegation(tracked);
    const hostEnvActive=this.#isHostEnvRun(tracked,request.source);
    const chatOnly=chatOnlySource(request.source);
    const captured=chatOnly?null:this.#store.snapshots().get(tracked.requestId);
    const hostEnvExtraPkgs=hostEnvActive?this.#hostEnvExtraPackages(captured):[];
    const capturedEntries=captured!==null&&tracked.sharedPlugins===null?captured.entries:[];
    if((captured!==null && tracked.sharedPlugins===null) || hostEnvExtraPkgs.length>0) {
      const capturedPkgs=capturedEntries.map(e=>this.#store.plugins().version(e.ref).pkg);
      const allPkgs=[...capturedPkgs,...hostEnvExtraPkgs];
      const transfers=await buildPluginResourceTransfers(allPkgs);
      const resources=await preparePluginResources({root:join(this.#store.plugins().platformRoot,"plugin-run-resources"),preparationId:tracked.requestId,packages:transfers});
      if(this.#revoked(tracked)||tracked.final!==null)return null;
      input={...input,pluginResources:{...resources,transfers}};
      if(captured!==null && tracked.sharedPlugins===null) {
        const capturedTransfers=transfers.slice(0,capturedEntries.length);
        const capturedReceipts=resources.receipts.filter(r=>capturedTransfers.some(t=>t.ref.pluginId===r.ref.pluginId&&t.ref.version===r.ref.version&&t.ref.digest===r.ref.digest));
        const fact={sessionId:tracked.requestId,preparationId:tracked.requestId,receipts:capturedReceipts};
        this.#store.snapshots().recordPreparation(tracked.requestId,capturedTransfers,fact);tracked.pluginPreparation=fact;
      }
      if(hostEnvExtraPkgs.length>0) {
        tracked.hostEnvPlugins=hostEnvExtraPkgs.map(pkg=>{
          const entry=this.#toHostEnvSnapshotEntry(pkg);
          return {...entry,preparation:resources.receipts.find(r=>r.ref.pluginId===entry.ref.pluginId&&r.ref.version===entry.ref.version&&r.ref.digest===entry.ref.digest)??null};
        });
      }
    }
    if (chatOnly) input = { ...input, requestedCapabilities: ["read"], localWorkspace: false, instructions: [...input.instructions, CHAT_ONLY_SENTENCE] };
    else input = { ...input, instructions: [...input.instructions, ...(request.source.provider === "a2a" ? [FULL_ACCESS_SENTENCE] : []), connectedAccountContext(connectedAccountAwareness({
      snapshot:this.#runPluginSnapshot(tracked),
      accounts: this.#store.accounts(principalAccountId(tracked.authority)).map(account => this.#withRuntime(account)),
      nativeBridge: false, allowedActionIds: request.policy.actionIds, rehearsal: this.#rehearsal,
    }), delegation === null ? undefined : this.#delegationSentence(principalAccountId(tracked.authority), delegation, this.#agentCallsFor(tracked), this.#inPublicRoom(tracked)) + this.#consultNote(tracked, delegation), { hostEnv: hostEnvActive }),`本轮插件（说明不是授权）：${JSON.stringify(this.#runPluginAwareness(tracked))}`] };
    if (this.#agentCallsFor(tracked)) input = this.#withAgentCalls(tracked, input);
    else {
      const a2aInbox = this.#a2aInboxBinding(tracked, input);
      const artifacts = chatOnly ? this.#artifactBinding(tracked, input) : null;
      if (artifacts !== null) input = { ...input, hostCapabilityBinding: artifacts, instructions: [...input.instructions, AGENT_ARTIFACT_INSTRUCTION] };
      if (a2aInbox !== null) input = { ...input, hostCapabilityBinding: a2aInbox, instructions: [...input.instructions, A2A_INBOX_INSTRUCTION] };
    }
    if (tracked.dryRun === true) input = { ...input, requestedCapabilities: ["read"] };
    if (chatOnly && tracked.sessionKey !== null) input = { ...input, sessionScopeId: `personal:s:${tracked.sessionKey}` };
    else if (tracked.sessionKey !== null) {
      const leaf = `s-${tracked.sessionKey}`;
      const workspaceRoot = join(this.#execution!.paths.resourceWorkspacesDir, "personal", leaf);
      mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
      input = { ...input, sessionScopeId: `personal:s:${tracked.sessionKey}`, workspaceId: `personal-${leaf}`, workspaceRoot };
    }
    input = reconcileInstructionBlocks(input);
    tracked.executionAttempted=true;
    const result = await runtime.run(input, { onStarted: async ({ runtimeRunId }) => {
      tracked.runtimeRunId ??= runtimeRunId; // A resumed run must keep its id; a different one is refused by the hook.
      tracked.runtimeReady?.resolve();
      if (this.#revoked(tracked)) await this.#cancelRun(tracked);
    }, onOutput: async (event) => { this.#pushOutput(tracked, event); await this.#drainProducer(tracked); },
      onFollowupRouted: route => this.#routeFollowup(tracked.requestId, route),
      onEvent: (event) => { this.#noteSteps(tracked, tracked.projector.push(event)); this.#pushEnvelope(tracked, event); void this.#drainProducer(tracked); } });
    execution.settledParked = result.waitingForInput === true && result.runtimeRunId === tracked.runtimeRunId;
    if(!result.waitingForInput && ["completed","failed","cancelled","partial","timeout"].includes(result.status)){tracked.runtimeClosureProven=true;this.#fenceTracked(tracked);}
    this.#noteSteps(tracked, tracked.projector.flush());
    await this.#drainProducer(tracked);
    return {
      runtimeRunId: result.runtimeRunId, status: result.status, resultText: result.resultText,
      waitingStatus: result.waitingForInput === true ? result.waitingStatus ?? "waiting" : null,
      ...(result.questionInteraction === undefined ? {} : { questionInteraction: result.questionInteraction }),
      projectedStatus: () => runtime.runStatus(result.runtimeRunId),
    };
  }

  /** Production path: dispatch (or resume) over the link, then await the end or park of this execution. */
  /**
   * The trusted skill record for an executor run: Agent-selected refs (snapshots in the platform Agent store) and the frozen
   * shared-library refs (snapshots behind `extraSkillScope.roots`), each with the parent-side directory `skills.fetch` may serve.
   * Throws when a snapshot is gone: the run must not silently lose a selected skill.
   */
  #executorSkillPackages(input: GenericRunInput, agentOwnerId: string): NonNullable<Parameters<ExecutorLinkServer["dispatchRun"]>[0]["skillPackages"]> | undefined {
    const agent = [...(input.skills ?? [])];
    const extra = (input.extraSkillScope?.refs ?? []).filter((ref): ref is typeof ref & { origin: "account_library" | "group_grant" } => ref.origin !== "agent");
    if (agent.length === 0 && extra.length === 0) return undefined;
    const sources: Array<{ name: string; digest: string; dir: string }> = [];
    if (agent.length > 0) {
      if (input.agentId === undefined) throw new Error("personal_skills_unavailable");
      try {
        // Agent skills live in the Agent owner's data root: the platform root for platform Agents, users/<id> for an account's.
        const paths = this.#execution!.paths;
        const store = new AgentSkillStore(agentOwnerId === PLATFORM_OWNER_ACCOUNT_ID ? paths.root : prepareAccountTenant(paths, agentOwnerId).root);
        store.scope(input.agentId, agent);
        const snapshots = store.locations(input.agentId).snapshotsDir;
        for (const ref of agent) sources.push({ name: ref.name, digest: ref.digest, dir: join(snapshots, ref.digest, ref.name) });
      } catch { throw new Error("personal_skills_unavailable"); }
    }
    const roots = input.extraSkillScope?.roots ?? [];
    for (const ref of extra) {
      const root = roots.find(candidate => basename(candidate) === ref.digest);
      if (root === undefined) throw new Error("personal_skills_unavailable");
      sources.push({ name: ref.name, digest: ref.digest, dir: join(root, ref.name) });
    }
    return { agent, extra, sources };
  }

  /** File state follows the original admitted scene, not the occurrence's fresh Runtime conversation. */
  #workspaceForRequest(tracked: Tracked, request: PersonalAdmittedRequest) {
    return this.#workspaceScope(tracked, request, request.source.schedule?.scheduleId);
  }

  /**
   * The stable file identity for a request. A schedule id appends the schedule row's own partition, so creation can
   * address the task's workspace before its first run.
   */
  #workspaceScope(tracked: Tracked, request: PersonalAdmittedRequest, scheduleId: string | undefined) {
    const accountId = principalAccountId(tracked.authority);
    let contextSource = request.source;
    let installation = tracked.installationRef;
    const origin = request.source.schedule;
    if (origin !== undefined) {
      const occurrence = this.schedules().occurrence(origin.scheduleId, origin.scheduledFor);
      const source = occurrence?.executionSource;
      if (source?.kind === "conversation") {
        const d = source;
        contextSource = { provider: "dingtalk", connectionScope: d.connectionScope, conversationId: d.conversationId, messageId: "workspace",
          installation: { installationId: d.installationId, hostAccountId: d.hostAccountId, conversationKind: d.conversationKind } };
        installation = contextSource.installation!;
      } else if (source?.kind === "personal" && occurrence?.schedule?.createdFromRequestId) {
        try {
          const creator = this.#store.readRequest(accountId, occurrence.schedule.createdFromRequestId);
          if (creator.agent.ownerAccountId === request.agent.ownerAccountId && creator.agent.agentId === request.agent.agentId) {
            contextSource = creator.source;
            installation = installationOfSource(creator.source);
          }
        } catch { /* Personal schedules without a retained request keep their stable routine scope. */ }
      }
    }
    const partition = installation?.conversationKind === "group" ? this.channelSessionPartition(accountId, installation) : null;
    return personalWorkspaceScope({ accountId, agent: request.agent, source: request.source, contextSource, installation,
      bindingEpoch: tracked.ingressContext?.bindingEpoch ?? contextSource.ingressContext?.bindingEpoch ?? 0, partition,
      ...(scheduleId === undefined ? {} : { scheduleId }) });
  }

  /**
   * Creating a schedule provisions its own workspace and copies the spec files the creating conversation produced. Best
   * effort: an offline or older executor leaves the task runnable, only without a pre-seeded spec.
   */
  async #seedScheduleWorkspace(tracked: Tracked, request: PersonalAdmittedRequest, scheduleId: string): Promise<void> {
    const link = this.#executor?.link() ?? null;
    if (link === null || link.seedWorkspace === undefined) return;
    try {
      const seeded = await link.seedWorkspace({
        from: this.#workspaceScope(tracked, request, undefined),
        to: this.#workspaceScope(tracked, request, scheduleId),
        files: [...SCHEDULE_WORKSPACE_SPEC_FILES],
      });
      if (seeded.copied.length > 0) this.#note(tracked, "task.schedule_seed", "已把任务规范复制到定时任务工作区", { schedule_id: scheduleId, files: seeded.copied });
    } catch {
      this.#note(tracked, "task.schedule_seed", "定时任务工作区未能预置任务规范", { schedule_id: scheduleId }, "warn");
    }
  }

  /** True ONLY for the Agent owner's own direct Agent API conversation turns when inbound A2A context is not disabled (`inbox_only`). */
  #isOwnerDirectApiTurn(tracked: Tracked, request: PersonalAdmittedRequest): boolean {
    if (this.#rehearsal || tracked.dryRun === true || tracked.managedCloudChild === true) return false;
    const owner = principalAccountId(tracked.authority);
    if (owner !== request.agent.ownerAccountId) return false;
    if (tracked.authority.requester.kind !== "account") return false;
    if (request.source.groupChat !== undefined) return false;
    if (apiConversationOf(request.source, owner) === null) return false;
    return this.effectiveA2aInboundMode(request.agent.ownerAccountId, request.agent.agentId) !== "inbox_only";
  }

  /**
   * Injects a bounded untrusted-data suffix block summarizing unseen settled inbound A2A exchanges on this Agent since
   * the thread's last turn (L0 "Activity elsewhere"), then advances the thread cursor so each exchange appears once.
   */
  #withA2aInboxBriefing(tracked: Tracked, ids: TraceIds, userId: string, request: PersonalAdmittedRequest, input: GenericRunInput): GenericRunInput {
    if (!this.#isOwnerDirectApiTurn(tracked, request)) return input;
    const conversationId = apiConversationOf(request.source, userId);
    if (conversationId === null) return input;
    // An A2A wake turn already quotes its exchange directly in the wake notice; advance the thread cursor so the next owner turn does not repeat it.
    if (this.wakeOfRequest(userId, request.source)?.kind === "a2a") {
      try {
        const latest = this.#store.a2aInbound().listForAgent(request.agent.ownerAccountId, request.agent.agentId, { limit: 1, terminalOnly: true })[0];
        if (latest !== undefined) {
          this.#store.a2aInbound().advanceThreadCursor({
            userId,
            ownerAccountId: request.agent.ownerAccountId,
            agentId: request.agent.agentId,
            conversationId,
            lastSeenAt: latest.updatedAt,
            lastSeenTaskId: latest.taskId,
          });
        }
      } catch { /* best-effort cursor sync */ }
      return input;
    }
    try {
      const store = this.#store.a2aInbound();
      const rows = store.listUnseenForThread({
        userId,
        ownerAccountId: request.agent.ownerAccountId,
        agentId: request.agent.agentId,
        conversationId,
        limit: A2A_INBOX_BRIEF_MAX_ITEMS,
        initialSince: Date.now() - A2A_INBOX_INITIAL_LOOKBACK_MS,
      });
      if (rows.length === 0) return input;
      const summaries: A2aInboxSummary[] = rows.map((row) => {
        const label = this.#resolveA2aCallerLabel(userId, row.tokenId);
        const rawInput = row.requestId === null ? null : this.#store.readRequestInput(row.userId, row.requestId);
        return toA2aInboxSummary(extractA2aExchange(row, rawInput, label));
      });
      const briefing = formatA2aInboxBriefing(summaries);
      const newest = rows[rows.length - 1]!;
      store.advanceThreadCursor({
        userId,
        ownerAccountId: request.agent.ownerAccountId,
        agentId: request.agent.agentId,
        conversationId,
        lastSeenAt: newest.updatedAt,
        lastSeenTaskId: newest.taskId,
      });
      this.#note(ids, "a2a.inbox.briefed", "已附带本 Agent 近期外部 A2A 动态摘要", { count: summaries.length, task_ids: summaries.map(s => s.taskId) });
      const instructionBlocks = orderInstructionBlocks([
        ...(input.instructionBlocks !== undefined && input.instructionBlocks.length > 0
          ? input.instructionBlocks
          : input.instructions.map((text, index) => ({ name: `instruction_${index}`, text, stability: "prefix" as const }))),
        { name: "a2a_inbox_briefing", text: briefing, stability: "suffix" as const },
      ]);
      return { ...input, instructionBlocks, instructions: instructionBlocks.map(block => block.text) };
    } catch (error) {
      this.#noteFailure(ids, "a2a.inbox.error", "读取外部 A2A 动态失败，本次运行忽略", error, "warn");
      return input;
    }
  }

  /**
   * The model's session of a transferred conversation starts empty here, while its reader sees the whole history. The first turn that is
   * added here therefore carries the transferred part once, in the message (which the session keeps) and not in the stored input.
   */
  #withTransferredHistory(ids: TraceIds, userId: string, request: PersonalAdmittedRequest, input: GenericRunInput): GenericRunInput {
    const conversationId = apiConversationOf(request.source, userId);
    if (this.#rehearsal || conversationId === null || request.agent.ownerAccountId !== userId || this.wakeOfRequest(userId, request.source) !== null) return input;
    try {
      const transfers = this.#store.transfers();
      // A run that did not finish may have ended before its message reached the session: its successor carries the history again.
      const unread = new Set(transfers.conversationRuns(userId, request.agent.agentId, conversationId)
        .filter(run => run.shownIn === null || ["failed", "cancelled"].includes(this.#runEventLog.finalStatus(run.shownIn) ?? ""))
        .map(run => run.requestId));
      if (unread.size === 0) return input;
      const turns = this.apiConversationRequests(userId, 200, conversationId, { includeRoutine: true }).filter(run => unread.has(run.requestId)).reverse().map((run): BriefingTurn => {
        const id = run.requestId;
        const status = this.#runEventLog.finalStatus(id) ?? "unknown";
        const own = run.source.provider !== "routine" && this.wakeOfRequest(userId, run.source) === null;
        return {
          at: run.createdAt, status, user: own ? stripRenderedContext(this.#store.readRequestInput(userId, id) ?? "") : null,
          added: this.#runEventLog.steerMessages(id).map(item => item.text), answer: this.#runEventLog.finalBody(id),
          replies: this.peerRepliesOf(userId, id).map(reply => `${reply.name}：${reply.text}`),
          files: this.#execution === null ? [] : (readPersonalInboundFiles(this.#execution.paths.root, userId, run.source.messageId) ?? []).map(file => file.filename),
        };
      });
      const label = { kind: "note" as const, label: "并入的对话记录" };
      const room = RENDERED_INPUT_MAX_BYTES - Buffer.byteLength(renderRunInput(input.message, [{ ...label, text: "" }])) - 64;
      const text = renderTransferBriefing(turns, room);
      transfers.markShown([...unread], request.requestId);
      if (text === null) return input;
      this.#note(ids, "conversation.transferred_history", "已附带并入的对话记录", { turns: turns.length, bytes: Buffer.byteLength(text) });
      return { ...input, message: renderRunInput(input.message, [{ ...label, text }]) };
    } catch (error) {
      this.#noteFailure(ids, "conversation.transferred_history_error", "并入的对话记录读取失败，本次运行不附带", error, "warn");
      return input;
    }
  }

  // ---- transfer between two VoxLooms of one person ------------------------------------------------------------------

  #transferredRun(requestId: string): TransferredRun | null {
    try { return this.#store.transfers().run(requestId); } catch { return null; }
  }
  /** The account's transfer records (the Agent import keeps its own there). */
  transfers(): ReturnType<PersonalControlStore["transfers"]> { return this.#store.transfers(); }

  /** Whether an owned Agent has any conversation of its own here. */
  hasConversations(userId: string, agentId: string): boolean {
    return guarded(() => this.#store.listTransferRequests(userId, agentId, null, 1)).length > 0;
  }

  /** One page of what an owned Agent's own conversations hold, oldest first; a run that is still going, or that said nothing, is only counted. */
  transferRunsPage(userId: string, agentId: string, after: string | null, limit: number): TransferRunPage {
    const position = after === null ? null : /^(\d{1,16})\.(\d{1,16})$/u.exec(after);
    if (after !== null && position === null) throw new PersonalControlError("INVALID_INPUT");
    const rows = guarded(() => this.#store.listTransferRequests(userId, agentId, position === null ? null : { createdAt: Number(position[1]), row: Number(position[2]) }, limit));
    const page: TransferRunPage = { runs: [], next: null, skipped: { unfinished: 0, silent: 0 } };
    for (const { request } of rows) {
      const id = request.requestId;
      const conversationId = apiThreadOf(request.source, userId);
      if (conversationId === null) continue;
      const view = this.#view(userId, id, false, false);
      if (!["completed", "failed", "cancelled", "unknown", "unavailable"].includes(view.status)) { page.skipped.unfinished += 1; continue; }
      const wake = this.wakeOfRequest(userId, request.source);
      const replies = this.peerRepliesOf(userId, id);
      const routine = request.source.provider === "routine";
      const proactive = routine || request.source.schedule !== undefined || request.source.watch !== undefined;
      if (proactive && view.outcomeKind === "silent" && replies.length === 0 && this.#runEventLog.steerMessages(id).length === 0) { page.skipped.silent += 1; continue; }
      const known = this.#transferredRun(id);
      const failure = view.status === "failed" ? this.failureDetailOf(userId, id) : null;
      const events = this.#runEventLog.events(id).flatMap(({ at, event }): Array<{ at: number; event: UserRunEvent }> =>
        event.kind === "peer.reply" ? [] : [{ at, event: event.kind === "terminal" && failure !== null ? { ...event, ...failure } : event }]);
      page.runs.push({
        runId: id, conversationId, createdAt: request.createdAt,
        status: view.status === "completed" || view.status === "failed" || view.status === "cancelled" ? view.status : "unknown",
        origin: routine ? "routine" : wake !== null ? "wake" : null, wake: wake === null ? null : { kind: wake.kind, title: wake.title.slice(0, 500) },
        input: view.input,
        events: transferableEvents([
          ...replies.map(reply => ({ at: reply.at, event: { kind: "peer.reply" as const, callId: reply.callId, agent: { ownerAccountId: reply.targetOwnerAccountId, agentId: reply.targetAgentId, name: reply.name }, remote: reply.remote, text: reply.text, at: reply.at } })),
          ...events,
        ]),
        files: this.#transferFiles(userId, request).map(file => ({ filename: file.filename, mime: file.mime, sizeBytes: file.sizeBytes, sha256: file.sha256 })),
        artifacts: this.artifactsFor(id).filter(item => item.userId === userId && item.kind === "file").slice(0, RUN_TRANSFER_LIMITS.artifacts)
          .map(item => ({ revisionId: item.revisionId, name: item.name, description: item.description, mediaType: item.mediaType, sizeBytes: item.sizeBytes, sha256: item.sha256, createdAt: item.createdAt })),
        first: known === null ? null : { accountId: known.sourceAccountId, runId: known.sourceRunId },
      });
    }
    const last = rows.at(-1)?.cursor;
    if (rows.length === limit && last !== undefined) page.next = `${last.createdAt}.${last.row}`;
    return page;
  }

  #transferFiles(userId: string, request: PersonalAdmittedRequest): readonly RuntimeFileAttachment[] {
    if (request.source.provider !== "mcp" || this.#execution === null) return [];
    return readPersonalInboundFiles(this.#execution.paths.root, userId, request.source.messageId) ?? [];
  }
  /** The bytes of one file the person attached to a run, in the order the run lists them. */
  transferFile(userId: string, requestId: string, index: number): { mime: string; bytes: Uint8Array } | null {
    const file = this.#transferFiles(userId, guarded(() => this.#store.readRequest(userId, requestId)))[index];
    if (file === undefined) return null;
    const bytes = readFileSync(file.path);
    return createHash("sha256").update(bytes).digest("hex") === file.sha256 ? { mime: file.mime, bytes } : null;
  }

  /** Whether a run of this id exists here: a transferred one is complete as soon as it does, because its row is written last. */
  hasRun(userId: string, requestId: string): boolean {
    try { this.#store.readRequest(userId, requestId); return true; } catch (error) { if (error instanceof PersonalControlError && error.code === "NOT_FOUND") return false; throw error; }
  }

  /** Whether this run of another engine is here already, under the Agent it belongs to. */
  hasTransferredRun(userId: string, agentId: string, first: { accountId: string; runId: string }): boolean {
    return (first.accountId === userId && this.hasRun(userId, first.runId)) || this.hasRun(userId, transferredRunId(userId, agentId, first));
  }

  /**
   * Takes over one ended run. Its files and its log come first and the request row last, in one transaction with the transfer record: an
   * interruption leaves nothing a reader sees, and the same run sent again completes it.
   */
  importTransferRun(userId: string, agent: PersonalRequestAgent, source: { accountId: string; agentId: string }, run: TransferRun, bytes: TransferRunFiles): { runId: string; conversationId: string; state: "imported" | "existing" } {
    if (this.#execution === null || this.#rehearsal || !this.#isUserEnabled(userId) || agent.ownerAccountId !== userId) return fail("UNAVAILABLE");
    const first = run.first ?? { accountId: source.accountId, runId: run.runId };
    const requestId = transferredRunId(userId, agent.agentId, first);
    const conversationId = this.#conversationComingBack(userId, agent.agentId, source, run.conversationId) ?? transferredConversationId(source, agent.agentId, run.conversationId);
    // It started here, went to the other machine, and comes back.
    if (first.accountId === userId && this.hasRun(userId, first.runId)) return { runId: first.runId, conversationId: run.conversationId, state: "existing" };
    if (this.hasRun(userId, requestId)) return { runId: requestId, conversationId, state: "existing" };
    const messageId = `${TRANSFER_MESSAGE_PREFIX}${requestId}`;
    if (run.files.length > 0) {
      storeInboundFiles(personalInboundFilesDirectory(this.#execution.paths.root, userId, messageId), messageId, run.files.map((file, index) => ({ filename: file.filename, mime: file.mime, bytes: bytes.files[index]! })));
    }
    if (this.#artifacts !== null && run.artifacts.length > 0) {
      const present = new Set(this.artifactsFor(requestId).map(item => `${item.sha256} ${item.name}`));
      run.artifacts.forEach((item, index) => {
        if (present.has(`${item.sha256} ${item.name}`)) return;
        this.#artifacts!.publish({ userId, producerRequestId: requestId, kind: "file", name: item.name, description: item.description, mediaType: item.mediaType, content: { bytes: bytes.artifacts[index]!, sha256: item.sha256 }, now: Date.now(), createdAt: item.createdAt });
      });
    }
    if (run.status !== "unknown") {
      const status = run.status;
      const end = run.events.findLast(item => item.event.kind === "terminal") ?? { at: run.events.at(-1)?.at ?? run.createdAt, event: { kind: "terminal" as const, code: status } };
      this.#runEventLog.restore(requestId, userId, { createdAt: run.createdAt, status, events: [...run.events.filter(item => item.event.kind !== "terminal"), end] as Array<{ at: number; event: UserRunEvent }> });
    }
    const routine = run.origin === "routine";
    guarded(() => this.#store.admitRequest(userId, {
      source: { provider: routine ? "routine" : "mcp", connectionScope: routine ? "routine:transfer" : `mcp:${userId}`, conversationId: apiConversationSourceId(conversationId), messageId },
      agent, input: run.input, policy: { revision: 1, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds: [] }, idempotencyKey: messageId,
    }, run.createdAt, { requestId, pluginIds: [], transferred: { agentId: agent.agentId, conversationId, sourceAccountId: first.accountId, sourceRunId: first.runId, wake: run.wake } }));
    return { runId: requestId, conversationId, state: "imported" };
  }

  /** The conversation of this Agent that went to the other engine and got `conversationId` there, if it is one: its id there follows from the one here. */
  #conversationComingBack(userId: string, agentId: string, source: { accountId: string; agentId: string }, conversationId: string): string | null {
    if (!/^(?:topic|moved)\./u.test(conversationId)) return null;
    return guarded(() => this.#store.agentApiConversations(userId, agentId)).find(id => transferredConversationId({ accountId: userId, agentId }, source.agentId, id) === conversationId) ?? null;
  }

  /** The user's own words to one of their own Agents, in private: not a group, a schedule, a wake, an outside caller or a restricted ingress. */
  #askedInPrivate(userId: string, requestId: string, source: PersonalRequestSource): boolean {
    if (isGroupSourced(source, source.installation) || source.groupChat !== undefined || source.ingressContext !== undefined) return false;
    if (source.schedule !== undefined || source.watch !== undefined || this.wakeOfRequest(userId, source) !== null) return false;
    if (followupOfMessageId(source.messageId) !== null || this.#store.loops().byRequest(requestId) !== null) return false;
    return source.provider === "web" || (source.provider === "dingtalk" && source.installation?.conversationKind === "direct") || (source.provider === "mcp" && apiConversationOf(source, userId) !== null);
  }
  /**
   * Tells the run when another of the user's own Agents fits this request clearly better (see better-candidate.ts). Computed from the
   * cards at start; silent for every other request, for teams (their own rules apply) and whenever the user's request is not private.
   */
  #withBetterCandidate(tracked: Tracked, ids: TraceIds, userId: string, request: PersonalAdmittedRequest, message: string, input: GenericRunInput): GenericRunInput {
    if (this.#rehearsal || this.#agentCalls === null || tracked.teamEnvelope === null || tracked.teamEnvelope.team !== null || !this.#agentCallsFor(tracked)) return input;
    if (request.agent.ownerAccountId !== userId) return input;
    try {
      let askedBy: { ownerAccountId: string; agentId: string } | null = null;
      if (request.source.provider === "agent") {
        const caller = this.#store.readRequest(userId, request.source.conversationId);
        if (!this.#askedInPrivate(userId, caller.requestId, caller.source)) return input;
        askedBy = { ownerAccountId: caller.agent.ownerAccountId, agentId: caller.agent.agentId };
      } else if (!this.#askedInPrivate(userId, request.requestId, request.source)) return input;
      const agent = this.#execution!.loadAgent?.(this.#execution!.paths, request.agent) ?? loadTenantAgentDefinition(this.#execution!.paths, request.agent);
      if (agent === null) return input;
      const self = peerCardOf({ ...request.agent, name: agent.displayName, serviceProfile: agent.serviceProfile, facts: peerFactsOf(agent) }, { ownerDisplayName: "", viewer: "owner" });
      const text = this.#agentCalls.betterCandidateNote({ userId, agent: { ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId }, team: null, role: null }, self,
        stripRenderedContext(message).trim() || message, askedBy);
      if (text === null) return input;
      this.#note(ids, "agent_call.better_candidate", "已提示有更合适的 Agent", { asked_by_agent: askedBy !== null });
      const instructionBlocks = orderInstructionBlocks([
        ...(input.instructionBlocks !== undefined && input.instructionBlocks.length > 0 ? input.instructionBlocks
          : input.instructions.map((line, index) => ({ name: `instruction_${index}`, text: line, stability: "prefix" as const }))),
        { name: "better_candidate", text, stability: "suffix" as const },
      ]);
      return { ...input, instructionBlocks, instructions: instructionBlocks.map(block => block.text) };
    } catch (error) {
      this.#noteFailure(ids, "agent_call.better_candidate_error", "Agent 分工提示生成失败，本次运行不附带", error, "warn");
      return input;
    }
  }

  /**
   * An Agent that another one of the same owner asked reads the owner's own request beside its task: the caller writes the task from what
   * it understood, and a limit it left out would be lost. Only the owner's private words travel, only between the owner's own Agents.
   */
  #withOriginalRequest(ids: TraceIds, userId: string, request: PersonalAdmittedRequest, message: string, input: GenericRunInput): GenericRunInput {
    if (request.source.provider !== "agent" || request.agent.ownerAccountId !== userId) return input;
    try {
      let caller = this.#store.authoritativeRequest(userId, request.source.conversationId);
      for (let hop = 0; caller.source.provider === "agent"; hop++) {
        if (hop >= AGENT_CALL_LIMITS.maxDepth || caller.agent.ownerAccountId !== userId) return input;
        caller = this.#store.authoritativeRequest(userId, caller.source.conversationId);
      }
      if (caller.agent.ownerAccountId !== userId || !this.#askedInPrivate(userId, caller.requestId, caller.source)) return input;
      const text = renderOriginalRequest(stripRenderedContext(caller.input), message);
      if (text === null) return input;
      const instructionBlocks = orderInstructionBlocks([
        ...(input.instructionBlocks !== undefined && input.instructionBlocks.length > 0 ? input.instructionBlocks
          : input.instructions.map((line, index) => ({ name: `instruction_${index}`, text: line, stability: "prefix" as const }))),
        { name: "original_request", text, stability: "suffix" as const },
      ]);
      return { ...input, instructionBlocks, instructions: instructionBlocks.map(block => block.text) };
    } catch (error) {
      this.#noteFailure(ids, "agent_call.original_request_error", "用户原话读取失败，本次运行不附带", error, "warn");
      return input;
    }
  }

  /**
   * When the immediately preceding turn(s) in an interactive conversation failed or were cancelled, attaches a bounded
   * untrusted-data suffix block so an immediate "retry" / "continue" / "why did it fail?" turn never loses the prior
   * request, stop reason, or saved partial draft path — even if the failed turn never reached Runtime or the session rotated.
   */
  #withPriorFailureContext(tracked: Tracked, ids: TraceIds, userId: string, request: PersonalAdmittedRequest, input: GenericRunInput): GenericRunInput {
    if (this.#rehearsal || tracked.dryRun === true || tracked.managedCloudChild === true) return input;
    if (tracked.authority.requester.kind !== "account") return input;
    if (request.source.groupChat !== undefined) return input;
    if (request.source.provider === "routine" || request.source.schedule !== undefined || request.source.watch !== undefined) return input;
    if (this.wakeOfRequest(userId, request.source) !== null) return input;
    const conversationId = apiConversationOf(request.source, userId);
    if (conversationId === null) return input;
    try {
      const priorRequests = this.apiConversationRequests(userId, 6, conversationId)
        .filter((req) => req.requestId !== request.requestId && req.createdAt <= request.createdAt);
      const consecutiveFailed: PriorFailedTurnItem[] = [];
      for (const prev of priorRequests) {
        if (consecutiveFailed.length >= 2) break;
        const status = this.#status(userId, prev, this.#store.listApprovals(userId, prev.requestId, 10));
        if (status === "completed") break;
        if (status !== "failed" && status !== "cancelled") continue;
        const terminalEvent = this.#runEventLog.terminal(prev.requestId)?.event;
        const reasonCode = (terminalEvent?.kind === "terminal" && typeof terminalEvent.reasonCode === "string" ? terminalEvent.reasonCode : null)
          ?? this.#terminalReason(prev.requestId)
          ?? null;
        const modelFailureLine = terminalEvent?.kind === "terminal" && typeof terminalEvent.modelFailureLine === "string"
          ? terminalEvent.modelFailureLine
          : null;
        const rawInput = this.#store.readRequestInput(userId, prev.requestId) ?? "";
        const userInput = stripRenderedContext(rawInput).trim() || rawInput.trim();
        const partialSummary = status === "failed" ? this.#partialFinalBody(prev.requestId, "failed") : null;
        consecutiveFailed.unshift({
          taskId: prev.requestId,
          status,
          reasonCode,
          modelFailureLine,
          userInput,
          partialSummary,
        });
      }
      const text = formatPriorFailureContext(consecutiveFailed);
      if (text === null) return input;
      this.#note(ids, "conversation.prior_failure_context", "已附带上一轮未完成或失败的上下文", {
        count: consecutiveFailed.length,
        task_ids: consecutiveFailed.map((item) => item.taskId),
        reasons: consecutiveFailed.map((item) => item.reasonCode ?? item.status),
      });
      const instructionBlocks = orderInstructionBlocks([
        ...(input.instructionBlocks !== undefined && input.instructionBlocks.length > 0
          ? input.instructionBlocks
          : input.instructions.map((line, index) => ({ name: `instruction_${index}`, text: line, stability: "prefix" as const }))),
        { name: "prior_failed_turns", text, stability: "suffix" as const },
      ]);
      return { ...input, instructionBlocks, instructions: instructionBlocks.map((block) => block.text) };
    } catch {
      return input;
    }
  }

  /** Read-only `a2a_inbox.*` tool port for the owner's direct conversation turns only. */
  #a2aInboxPort(tracked: Tracked, request: PersonalAdmittedRequest): A2aInboxToolPort | undefined {
    if (!this.#isOwnerDirectApiTurn(tracked, request)) return undefined;
    const owner = principalAccountId(tracked.authority);
    const agent = { ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId };
    return {
      invoke: async (operation, args, context) => {
        if (context.signal.aborted || tracked.final !== null || tracked.retired || this.#revoked(tracked)) {
          throw new A2aInboxToolError("a2a_inbox_cancelled");
        }
        if (operation === "list") {
          const limit = typeof args.limit === "number" ? args.limit : 10;
          const caller = typeof args.caller === "string" ? args.caller : undefined;
          const result = this.a2aInboxList(owner, agent, { limit, ...(caller === undefined ? {} : { caller }) });
          return { items: result.items, count: result.items.length, guard: A2A_INBOX_GUARD };
        }
        if (operation === "get") {
          const taskId = typeof args.taskId === "string" ? args.taskId : "";
          const exchange = this.a2aInboxGet(owner, agent, taskId);
          if (exchange === null) throw new A2aInboxToolError("a2a_inbox_not_found");
          return { exchange, guard: A2A_INBOX_GUARD };
        }
        throw new A2aInboxToolError("a2a_inbox_invalid_input");
      },
    };
  }

  /**
   * `task_connector.*` for ordinary Agent runs. Withheld from the digital twin, rehearsal and connector-origin runs (no
   * self-dispatch loops in phase one). Availability is re-checked on every call; creation itself is the runtime's.
   */
  #taskConnectorPort(tracked: Tracked, request: PersonalAdmittedRequest): TaskConnectorToolPort | undefined {
    const provider = request.source.provider as string;
    if (this.#execution === null || this.#rehearsal || provider === "digital_twin" || provider === "connector") return undefined;
    const userId = request.userId;
    const available = (): TaskConnectorCreatePort | null => {
      const port = this.#taskConnectorCreatePort;
      if (port === null || !featureEnabled("task-connector") || tracked.final !== null || tracked.retired || this.#revoked(tracked)) return null;
      try { return port.targets(userId).length > 0 ? port : null; } catch { return null; }
    };
    if (available() === null) return undefined;
    return {
      invoke: async (operation, args, context) => {
        const port = available();
        if (port === null) throw Object.assign(new Error("task_connector_unavailable"), { code: "task_connector_unavailable" });
        if (operation === "list_targets") return { targets: port.targets(userId).map(t => ({ id: t.id, connector: t.connector })) };
        if (operation !== "create_task") throw Object.assign(new Error("task_connector_invalid_input"), { code: "task_connector_invalid_input" });
        if (tracked.dryRun === true) {
          this.#recordDryRunBlocked(tracked, {
            tool: "task_connector.create_task",
            category: "connector",
            args_summary: summarizeDryRunArgs(args),
            reason: "dry_run_blocked",
          });
          return { status: "refused", code: "dry_run_blocked", message: "Blocked in dry-run mode." };
        }
        const outcome = await port.create({
          target: typeof args.target === "string" ? args.target : null, title: String(args.title), body: String(args.body),
          requester: { userId, agentId: request.agent.agentId, requestId: tracked.requestId, toolCallId: context.toolCallId },
        });
        if (outcome.status === "created") return { status: "created", task_id: outcome.taskId, external_id: outcome.externalId, url: outcome.url };
        if (outcome.status === "refused") return { status: "refused", code: outcome.code, message: outcome.message };
        return { status: outcome.status, task_id: outcome.taskId, message: outcome.message };
      },
    };
  }

  /** The loop is bound solely from the trusted, already-admitted channel run. */
  #loopPort(tracked: Tracked, request: PersonalAdmittedRequest) {
    const principal = principalAccountId(tracked.authority);
    const direct = request.source.provider === "mcp" || request.source.provider === "web" || request.source.provider === "agent";
    if (this.#execution === null || this.#rehearsal || (!["dingtalk", "workbench"].includes(request.source.provider) && !direct)) return undefined;
    const enabled = () => {
      try {
        const current = (this.#execution!.loadAgent ?? loadTenantAgentDefinition)(this.#execution!.paths, request.agent);
        const configured = current?.enabled === true && current.kind === "local" && current.continuousTask.enabled === true;
        if (!configured) {
          const loop=this.#store.loops().byRequest(tracked.requestId);
          if (loop?.status === "running") { try { this.#store.loops().pauseRevoked(loop.loopId,loop.revision,Date.now()); } catch { /* concurrent control wins */ } }
        }
        return configured && (this.#loopLeaseGuard?.() ?? true) && tracked.final === null && !tracked.retired && !this.#revoked(tracked);
      } catch { return false; }
    };
    if (!enabled()) return undefined;
    const cycle = this.#store.loops().byRequest(tracked.requestId);
    const conversationKey = cycle?.conversationKey ?? loopConversationKey({principal,provider:request.source.provider,connectionScope:request.source.connectionScope,
      conversationId: direct ? `task:${request.requestId}` : request.source.conversationId,ownerAccountId:request.agent.ownerAccountId,agentId:request.agent.agentId});
    const sessionKey = cycle?.sessionKey ?? tracked.sessionKey ?? (direct ? createHash("sha256").update(conversationKey).digest("hex") : null);
    if (sessionKey === null) return undefined;
    const basePort = createLoopExecutionPort({store:this.#store.loops(),conversationKey,agentId:request.agent.agentId,sessionKey,requestId:tracked.requestId,
      source:{request,authority:tracked.authority,delegation:this.#workbenchDelegation(tracked),deadlineCapAt:tracked.deadlineCapAt},authorize:enabled,now:Date.now,
      onStop: loop => { if (loop.requestId) void this.cancelTask(principal,loop.requestId).catch(() => undefined); }});
    if (tracked.dryRun !== true) return basePort;
    return {
      invoke: async (operation, args, context) => {
        if (operation === "list" || operation === "state") return await basePort.invoke(operation, args, context);
        this.#recordDryRunBlocked(tracked, {
          tool: `agent_loop.${operation}`,
          category: "loop",
          args_summary: summarizeDryRunArgs(args),
          reason: "dry_run_blocked",
        });
        return { blocked: true, reason: "dry_run_blocked" };
      },
    } satisfies typeof basePort;
  }

  async #runViaExecutor(tracked: Tracked, input: GenericRunInput): Promise<ExecutionOutcome | null> {
    // Checked again at dispatch (and resume): the gate may have closed since the task was admitted.
    const link = tracked.ownerLink ?? tracked.target?.link() ?? null;
    const gate = link === null ? PERSONAL_EXECUTOR_UNAVAILABLE : await this.#gate(tracked.target);
    if (link === null || gate !== "open") {
      this.#note(tracked, "run.gate_closed", "执行闸门已关闭，无法派发运行", { reason: gate }, "error");
      throw new Error("executor_unavailable");
    }
    // A first dispatch while the executor is not the current one (a replacement waits for running work): a model it did not read is refused
    // here with a retryable reason instead of dying inside the executor as `executor_run_failed`. A private route rides its own grant.
    const models = this.#executor?.models;
    if (models !== undefined && tracked.target?.dedicated !== true && tracked.runRef === null && tracked.parkRunRef === null && tracked.privateRoute === null
      && !isAcpModelId(input.modelId) && !models.current() && !models.serves(input.modelId)) {
      this.#note(tracked, "run.gate_closed", "执行服务还没有读取新的模型配置（正在等待运行中的任务结束后替换），无法使用这个模型", { reason: "executor_model_pending", model: input.modelId }, "error");
      throw new Error("executor_model_pending");
    }
    // A rehearsal run that holds write capability needs the boundary to still be verified, exactly like a real run (whose gate checks it).
    if (tracked.rehearsalWrite && !(await this.#executionTrusted(tracked.target))) {
      this.#note(tracked, "run.gate_closed", "隔离边界不再有效，无法派发运行", { reason: PERSONAL_BOUNDARY_UNVERIFIED }, "error");
      throw new Error("executor_unavailable");
    }
    if (this.#revoked(tracked)) return null;
    // The executor owns the workspace: no admin-side workspace identity or path is sent.
    // extraSkillScope carries parent-side snapshot paths: the executor gets refs through the trusted dispatch record instead.
    const { workspaceRoot: _root, workspaceId: _id, mcpServers: _mcpServers, extraSkillScope: _extraSkills, ...rest } = input;
    // The executor never reads host paths: inbound files cross as metadata only and the host keeps the snapshots.
    const wire = { ...rest, ...(rest.files?.length ? { files: rest.files.map(file => ({ ...file, path: "" })) } : {}), runRound: tracked.runRound };
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    // A platform Agent's channel-bound KBs are group resources, not the sharer's private knowledge.
    // The knowledge preparer still verifies the admitted channel, live binding and each requested KB.
    const entryKnowledge = this.#entryKnowledge(request);
    const chatOnly = chatOnlySource(request.source);
    // An A2A caller may look things up: the Agent's knowledge bases, the read-level tools of its MCP servers and the public web.
    const lookups = lookupSource(request.source) && !this.#rehearsal;
    // Set again at every dispatch: a task parked by an older version may still hold what that version gave it.
    if (chatOnly) Object.assign(wire, { requestedCapabilities: ["read"], knowloomKbs: [], webAccessEnabled: false });
    const twinKbs = request.source.provider === "digital_twin" ? input.knowloomKbs ?? [] : [];
    const allowBoundKnowledge = (!chatOnly || (lookups && this.#execution?.knowledge !== undefined)) && (tracked.sharedPlugins === null || entryKnowledge !== null
      || request.agent.ownerAccountId === PLATFORM_OWNER_ACCOUNT_ID && tracked.sharedPlugins.hostAccountId === PLATFORM_OWNER_ACCOUNT_ID
      || request.source.provider === "digital_twin" && twinKbs.length > 0);
    if (!allowBoundKnowledge) wire.knowloomKbs = [];
    // The entry's declaration is the ceiling: a task may never broaden it to another publisher KB.
    // K2: a platform Agent's task started in a group installation also reads what the source account lent that group.
    let lentKbIds: readonly string[] = [];
    if (allowBoundKnowledge && entryKnowledge === null && tracked.installationRef !== null && this.#installationKnowledgeRefs !== undefined
      && tracked.installationRef.hostAccountId === PLATFORM_OWNER_ACCOUNT_ID && request.agent.ownerAccountId === PLATFORM_OWNER_ACCOUNT_ID) {
      try { lentKbIds = this.#installationKnowledgeRefs(tracked.installationRef.installationId, tracked.installationRef.hostAccountId); } catch { lentKbIds = []; }
    }
    const boundKbIds: readonly string[] = [...(input.knowloomKbs ?? []), ...lentKbIds.filter(id => !(input.knowloomKbs ?? []).includes(id))];
    const requestedKbIds: readonly string[] = entryKnowledge === null ? boundKbIds
      : (input.knowloomKbs ?? []).filter(id => entryKnowledge.kbIds.includes(id));
    if (entryKnowledge !== null && requestedKbIds.length !== (input.knowloomKbs?.length ?? 0)) throw new Error("personal_knowledge_scope_mismatch");
    // A declared entry lease must actually be requested; otherwise the Agent would silently run without the shared KB.
    if (entryKnowledge !== null && entryKnowledge.kbIds.length > 0 && requestedKbIds.length === 0) throw new Error("personal_knowledge_scope_mismatch");
    if (tracked.runRef === null) {
      // "close" mode: a reply to a parked task whose round was closed dispatches again, as a continuation of the same Runtime run.
      // Everything a dispatch builds (ports, leases of the round, plugin preparation) is rebuilt; what outlives a park in the same
      // process is the knowledge scope and the MCP mount (`tracked.knowledge` / `tracked.mcp`), which are reused, not prepared again.
      const continuing = tracked.parkRunRef !== null;
      if (!continuing && tracked.parkMode === null) tracked.parkMode = link.parkSupport?.() === true ? "close" : "legacy";
      if (!continuing && tracked.authorityMode === undefined) tracked.authorityMode = tracked.parkMode === "close" && link.authoritySupport?.() === true ? "wait" : "hold";
      const delegation = this.#workbenchDelegation(tracked);
      const consult = consultPolicyOf(delegation);
      const loopPort = tracked.managedCloudChild === true || consult?.loops === false ? undefined : this.#loopPort(tracked, request);
      const taskConnectorPort = tracked.managedCloudChild === true || consult?.taskConnector === false ? undefined : this.#taskConnectorPort(tracked, request);
      const a2aInboxPort = delegation !== null ? undefined : this.#a2aInboxPort(tracked, request);
      // A continuation keeps the deadline replyTask computed for this execution.
      if (!continuing) tracked.deadlineAt = tracked.maxWallSeconds === null ? null : Date.now() + tracked.maxWallSeconds * 1000;
      if (allowBoundKnowledge && requestedKbIds.length > 0) {
        const prepare = this.#execution?.knowledge;
        const reuseKnowledge = continuing && tracked.knowledge !== undefined;
        if (!reuseKnowledge && (!prepare || this.#rehearsal)) throw new Error("personal_knowledge_unavailable");
        if (!reuseKnowledge) {
        const twinBinding = request.source.provider === "digital_twin" ? request.source.digitalTwin?.knowledge : undefined;
        const preparing = prepare!({
          // A task that may park keeps its Runtime-visible server id across re-preparation (C1e-2); the listener and bearer stay fresh.
          ...(tracked.parkMode === "close" ? { serverId: stableScopeServerId(tracked.requestId) } : {}),
          userId: entryKnowledge?.ownerAccountId ?? principalAccountId(tracked.authority), agent: request.agent, source: request.source, requestedKbIds,
          ...(twinBinding === undefined ? {} : { bindingAuthority: {
            kind: "digital_twin" as const, requestId: tracked.requestId, accountId: principalAccountId(tracked.authority), agentId: request.agent.agentId,
            snapshot: normalizeTwinKnowledgeSnapshot(twinBinding),
            current: () => this.#twinKnowledgeSyncProof.get(tracked.requestId) ?? null,
            refresh: async () => {
              const latest = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId), snapshot = latest.source.digitalTwin?.knowledge;
              return snapshot !== undefined && await this.#refreshTwinKnowledge(latest) ? normalizeTwinKnowledgeSnapshot(snapshot) : null;
            },
          } }),
          isLive: () => !tracked.retired && tracked.final === null && !this.#revoked(tracked)
            && this.#isUserEnabled(principalAccountId(tracked.authority))
            && (entryKnowledge === null || this.#isUserEnabled(entryKnowledge.ownerAccountId)) && link.isLive(),
          beforeAccess: async access => {
            if (!(await this.#executionTrusted(tracked.target))) throw new Error("personal_knowledge_execution_untrusted");
            if (request.source.provider === "digital_twin" || this.#needsChannelVisibilityFence(request.source)) {
              const bound = new Set(boundKbIds);
              if (request.source.provider === "digital_twin") {
                // The owner explicitly selected these KBs for this group; every access must stay inside that set.
                if (!access.kbIds || access.kbIds.length === 0 || !access.kbIds.every(id => bound.has(id))) throw new Error("personal_knowledge_scope_mismatch");
              } else {
                if (!this.#channelPublisher?.protectKnowledge) throw new Error("personal_knowledge_visibility_unavailable");
                // Only a group installation's own bound knowledge bases are group-authorized; an access that cannot be
                // attributed to them (kbIds null) is treated as private.
                const groupAuthorized = tracked.installationRef !== null && access.kbIds !== null && access.kbIds.length > 0 && access.kbIds.every(id => bound.has(id));
                this.#channelPublisher.protectKnowledge(principalAccountId(tracked.authority), tracked.requestId, groupAuthorized ? { groupAuthorized: true } : undefined);
              }
            }
          },
        });
        try { tracked.knowledge = await preparing; }
        catch (error) {
          // A continuation after a Console restart that cannot get the knowledge the run froze (unshared, binding or source changed) is not a
          // generic failure: the person is told the access they relied on was withdrawn.
          if (continuing) {
            tracked.scopeRevoked = true;
            const code = error instanceof Error && /^personal_[a-z_]{1,64}$/.test(error.message) ? error.message : "unavailable";
            this.#note(tracked, "park.scope_revoked", "等待回复期间，任务用到的知识库访问已无法恢复", { reason: "park_scope_revoked", code }, "error");
          }
          throw error;
        }
        // Cancellation can race listener startup. Never dispatch a grant after the task ended.
        if (tracked.retired || this.#revoked(tracked)) { await this.#closeKnowledge(tracked); return null; }
        }
        wire.knowloomKbs = [...tracked.knowledge!.grant.kbIds];
        if (tracked.self) {
          tracked.self.knowledgeAttached = true;
          tracked.self.knowledgeBaseCount = wire.knowloomKbs.length;
          wire.instructions = wire.instructions.map(section => section.startsWith("关于你自己\n") ? this.#selfSection(tracked) : section);
        }
        if (!reuseKnowledge) this.#note(tracked, "knowledge.attached", "已接入本次任务获准的知识库", { count: wire.knowloomKbs.length });
      }
      const selectedMcp = !chatOnly && request.agent.ownerAccountId === principalAccountId(tracked.authority)
        ? (input.mcpServers ?? []).filter(id => id !== WEB_ACCESS_SERVER_NAME) : [];
      // R6-2: a group message that runs as the member also carries the group's shared MCP servers, under the share source's identity.
      const granted = lookups ? this.#a2aToolLayer(tracked, request, input.mcpServers ?? []) : null;
      const shared = granted ?? this.#sharedMcpLayer(tracked, request);
      const ownCopies = (shared?.ownServerIds ?? []).filter(id => !selectedMcp.includes(id));
      const ownIds = tracked.sharedPlugins === null ? [...selectedMcp, ...ownCopies] : [];
      const host = this.#execution?.mcp;
      const basicWeb = (!chatOnly || lookups) && input.webAccessEnabled === true && host?.supportsWebAccess === true;
      const remount = continuing && tracked.mcp === undefined && tracked.reprepareScopes?.mcp === true;
      if (continuing && !remount) {
        // The mount survives the park in this process: same lease (or none), same grant; only the delegated run's self section is restated.
        if (tracked.mcp !== undefined && delegation !== null && tracked.self !== null) {
          tracked.self.mcpServerIds = tracked.mcp.grant.servers.filter(server => server.serverId !== WEB_ACCESS_SERVER_NAME).map(server => server.serverId);
          wire.instructions = wire.instructions.map(section => section.startsWith("关于你自己\n") ? this.#selfSection(tracked) : section);
        }
      } else if (!this.#rehearsal && (ownIds.length > 0 || basicWeb || shared !== null)) {
        if (!host) throw new Error("personal_mcp_unavailable");
        let stage: "visibility" | "mount" = "visibility";
        try {
          // Public web lookups and the group's shared reads do not mark the conversation as containing private MCP data; the member's own servers do.
          // Desktop schedules have no channel intake, so they are not fenced here (see #needsChannelVisibilityFence).
          if (ownIds.length > 0 && this.#needsChannelVisibilityFence(request.source)) {
            if (!this.#channelPublisher?.protectKnowledge) throw new Error("personal_mcp_unavailable");
            // The run starts while the channel is still recording which task the message became; the fence is written against that record.
            await this.#channelPublisher.whenLinked?.(tracked.requestId);
            this.#channelPublisher.protectKnowledge(principalAccountId(tracked.authority), tracked.requestId);
          }
          stage = "mount";
          const requesterSubject = requesterDetail(tracked.authority.requester).subject_id ?? requesterAccountId(tracked.authority) ?? undefined;
          const lease = await host.prepare({ runRef: tracked.requestId, correlationId: tracked.correlationId,
            principalAccountId: principalAccountId(tracked.authority), requesterSubjectId: requesterSubject,
            serverIds: [...new Set([...ownIds, ...(basicWeb ? [WEB_ACCESS_SERVER_NAME] : [])])],
            confirmation: this.#mcpConfirmation, ownerAccountId: principalAccountId(tracked.authority),
            // A delegated run's own servers are the owner's, lent for reading only: anything above read is refused when called,
            // and every call re-checks that the share it was admitted under still holds.
            ...(delegation === null ? {} : { readCeiling: true, guard: () => tracked.final === null && !tracked.retired && !this.#revoked(tracked) }),
            ...(lookups ? { readCeiling: true, guard: () => this.#lookupLive(tracked, request) } : {}),
            // Full access: what the owner ticked for this caller runs at once, everything else that writes asks the owner as in a private chat.
            ...(request.source.a2aAccess !== "full" ? {} : { approve: call => a2aToolCallGranted({
              current: () => this.#a2aGrantOf(request.userId, request.agent.agentId, request.source.connectionScope), serverMatches: this.#a2aServerMatches(request.userId) }, call) }),
            ...(tracked.dryRun === true ? { dryRun: { onBlocked: (entry) => this.#recordDryRunBlocked(tracked, entry) } } : {}),
            ...(shared === null ? {} : {
              layers: [{ ownerAccountId: shared.ownerAccountId, principalAccountId: shared.principalAccountId, serverIds: shared.serverIds, restrict: shared.restrict,
                sourceLabel: shared.sourceLabel, confirmation: this.#sharedConfirmation(shared) }],
              // Whose identity served a call is only a question where two could; a granted tool has the owner's alone.
              ...(granted !== null ? {} : { onRoute: line => {
                if (line.server === WEB_ACCESS_SERVER_NAME) return;
                const step = toolRouteStep(line);
                this.#note(tracked, "tool.route", step.title, step.detail, step.level);
              } }),
            }) });
          // A task that may park keeps its mount name across re-preparation (C1e-2). Only an executor that advertises it accepts the key; any
          // other keeps the token-derived name and its park then cannot continue after a Console restart (`#heldScopeNames`).
          if (lease !== null) tracked.mcp = tracked.parkMode === "close" && link.parkStableScopes?.() === true
            ? { ...lease, grant: { ...lease.grant, mount: stableMountKey(tracked.requestId) } } : lease;
          if (lease !== null && (delegation !== null || granted !== null) && tracked.self !== null) {
            tracked.self.mcpServerIds = lease.grant.servers.filter(server => server.serverId !== WEB_ACCESS_SERVER_NAME).map(server => server.serverId);
            wire.instructions = wire.instructions.map(section => section.startsWith("关于你自己\n") ? this.#selfSection(tracked) : section);
          }
          if (shared !== null && lease?.skippedShared !== undefined && lease.skippedShared.length > 0) {
            this.#note(tracked, "mcp.shared_skipped", "同名的共享服务未挂载，使用你本人的服务", { servers: lease.skippedShared }, "info");
          }
        } catch (error) {
          // Only the stage and the error's class and code leave this block: messages can carry paths, URLs or credentials.
          const reason = stage === "visibility" ? "personal_mcp_visibility_unavailable" : "personal_mcp_mount_failed";
          if (remount) tracked.scopeRevoked = true;
          const code = (error as { code?: unknown } | null)?.code;
          this.#note(tracked, "mcp.mount_failed", "MCP 服务挂载失败", { reason, error: error instanceof Error ? error.name.slice(0, 64) : "unknown", ...(typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? { code } : {}) }, "error");
          throw new Error(reason);
        }
        if (tracked.retired || this.#revoked(tracked)) { await this.#closeScoped(tracked); return null; }
        if (tracked.mcp) this.#note(tracked, "mcp.attached", "已接入本次任务获准的 MCP 服务", { count: tracked.mcp.grant.servers.length, write_enabled: tracked.mcp.grant.servers.some(server => !server.readOnly),
          ...(shared === null ? {} : { shared_servers: tracked.mcp.grant.servers.filter(server => server.identity === "shared").map(server => server.serverId) }) });
      }
      this.#note(tracked, "run.dispatch", "向执行服务派发运行", { max_wall_seconds: tracked.maxWallSeconds, capabilities: input.requestedCapabilities, model: input.modelId, ...(tracked.sessionKey === null ? {} : { private_session: true }) });
      const nativeBridge = !chatOnly && tracked.sharedPlugins === null && this.#nativeBridgeRefusal(principalAccountId(tracked.authority), tracked.target) === null;
      // R13: a read-only Agent is offered no plugin actions at all.
      const actionIds = chatOnly ? [] : applyLegacyWrapperPolicy(request.policy.actionIds, nativeBridge).filter(id => this.#actionImplemented(id));
      // Use the captured initiator and policy, never the shared Agent owner or model-supplied input.
      // A refresh may remove routes but cannot acquire a bridge/legacy action missing at dispatch.
      const sharedScope = tracked.sharedPlugins !== null && this.#delegated !== null && this.#sharedCommandAvailable(tracked)
        && [...tracked.sharedPlugins.plugins.keys()].some(id=>tracked.sharedPlugins!.check(id,"high").ok)
        ? await this.#delegated.commandScope(this.#delegatedCommandInput(tracked)) : null;
      const pluginRequestId = sharedScope?.requestId ?? tracked.requestId;
      const pluginUserId = sharedScope?.userId ?? principalAccountId(tracked.authority);
      const hostEnvRun = this.#isHostEnvRun(tracked, request.source, sharedScope);
      const captured=chatOnly?null:this.#store.snapshots().get(pluginRequestId);
      const hostEnvExtraPkgs=hostEnvRun?this.#hostEnvExtraPackages(captured):[];
      const accountAwareness = () => connectedAccountAwareness({
        snapshot:chatOnly ? null : sharedScope===null ? (tracked.sharedPlugins === null ? this.#runPluginSnapshot(tracked) : null) : (()=>{
          const snapshot=this.#store.snapshots().get(sharedScope.requestId);
          if(snapshot!==null)snapshot.entries=snapshot.entries.filter(e=>tracked.sharedPlugins!.check(e.ref.pluginId,"high").ok);
          return snapshot;
        })(),
        accounts: this.#store.accounts(pluginUserId).map(account => this.#withRuntime(account)),
        nativeBridge: !hostEnvRun && (sharedScope!==null || (nativeBridge && this.#nativeBridgeRefusal(principalAccountId(tracked.authority), tracked.target) === null)),
        allowedActionIds: actionIds, rehearsal: this.#rehearsal,
      });
      const outside = outsideRunSentence(request.source, tracked.mcp !== undefined || tracked.knowledge !== undefined);
      wire.instructions = [...wire.instructions, ...(outside === null ? [] : [outside]), ...(chatOnly ? [] : [connectedAccountContext(accountAwareness(), delegation === null ? this.#sharedPluginSentence(tracked) : this.#delegationSentence(principalAccountId(tracked.authority), delegation, this.#agentCallsFor(tracked), this.#inPublicRoom(tracked),
          { knowledgeBases: tracked.knowledge?.grant.kbIds.length ?? 0, mcpServers: tracked.mcp?.grant.servers.filter(server => server.serverId !== WEB_ACCESS_SERVER_NAME).map(server => server.serverId) ?? [] }) + (delegation === null ? "" : this.#consultNote(tracked, delegation)), { hostEnv: hostEnvRun })]),
        "只描述本轮获准向当前会话公开的信息。"
      ];
      let plugins: PluginDispatch | undefined;

      const hasCapturedForRun=captured!==null && (tracked.sharedPlugins===null || sharedScope!==null);
      if(hasCapturedForRun || hostEnvExtraPkgs.length>0) {
        const capturedEntries=hasCapturedForRun?captured.entries:[];
        const capturedPkgs=capturedEntries.map(e=>this.#store.plugins().version(e.ref).pkg);
        const allPkgs=[...capturedPkgs,...hostEnvExtraPkgs];
        const packages=await buildPluginResourceTransfers(allPkgs);
        const capturedTransfers=capturedEntries.length===0?[]:packages.slice(0,capturedEntries.length);
        let preparation:PluginPreparationFact|null=null;
        const accounts=this.#store.accounts(pluginUserId);
        // A continued round (a park closed the previous one) keeps offering the commands the run was started with, as the legacy in-memory
        // wait did: the account's state is judged when a command executes (native CLI host: plugin_account_unavailable, never a new
        // generation's authority), so a moved account reads as that typed refusal, not as a command missing from PATH.
        const continuedRound = tracked.runRound > 1 && sharedScope === null;
        const hostEnvSnapshotEntries=hostEnvExtraPkgs.map(pkg=>this.#toHostEnvSnapshotEntry(pkg));
        if(hostEnvSnapshotEntries.length>0)tracked.hostEnvPlugins=hostEnvSnapshotEntries;
        plugins={
          packages,
          snapshot:[
            ...capturedEntries.map(e=>({ref:e.ref,skillIds:e.skillIds,preparation:null,
              commandBindings:!hostEnvRun && input.chatIsolation!==true && (nativeBridge || (sharedScope!==null && tracked.sharedPlugins!.check(e.ref.pluginId,"high").ok)) && (this.#store.plugins().version(e.ref).pkg.definition.auth===null || continuedRound || e.accountGeneration!==null && accounts.some(a=>a.provider===this.#store.pluginCredentialProvider(pluginUserId,pluginRequestId,e.ref.pluginId)&&a.state==="connected"&&a.generation===e.accountGeneration))?e.commandBindings:[]})),
            ...hostEnvSnapshotEntries.map(e=>({ref:e.ref,skillIds:e.skillIds,preparation:null,commandBindings:e.commandBindings})),
          ],
          prepared:fact=>{
            if(tracked.final!==null || tracked.retired || this.#revoked(tracked))throw Error("plugin_preparation_invalid");
            if(hasCapturedForRun) {
              const capturedReceipts=fact.receipts.filter(r=>capturedTransfers.some(t=>t.ref.pluginId===r.ref.pluginId&&t.ref.version===r.ref.version&&t.ref.digest===r.ref.digest));
              const capturedFact={sessionId:fact.sessionId,preparationId:fact.preparationId,receipts:capturedReceipts};
              this.#store.snapshots().recordPreparation(pluginRequestId,capturedTransfers,capturedFact);
              if(sharedScope===null)tracked.pluginPreparation=capturedFact;
            }
            if(hostEnvSnapshotEntries.length>0) {
              tracked.hostEnvPlugins=hostEnvSnapshotEntries.map(e=>({...e,preparation:fact.receipts.find(r=>r.ref.pluginId===e.ref.pluginId&&r.ref.version===e.ref.version&&r.ref.digest===e.ref.digest)??null}));
            }
            preparation=fact;
            const sourceView=sharedScope===null?null:this.#store.snapshots().prepared(pluginRequestId,fact.sessionId,fact.preparationId);
            if(sourceView!==null)for(const entry of sourceView.entries)if(!tracked.sharedPlugins!.check(entry.ref.pluginId,"high").ok)entry.commandBindings=[];
            const awareness = sourceView===null ? this.#runPluginAwareness(tracked) : pluginAwareness(sourceView,{canExecute:!hostEnvRun});
            wire.instructions=[...wire.instructions,`本轮插件（说明不是授权）：${JSON.stringify(awareness)}`];Object.assign(wire,reconcileInstructionBlocks(wire));
          },
          execute:async(bindingId,argv,context)=>{
            if (tracked.dryRun === true) {
              const joined = preparation === null ? null : this.#store.snapshots().prepared(pluginRequestId, preparation.sessionId, preparation.preparationId);
              const alias = joined?.entries.flatMap(e => e.commandBindings).find(b => b.id === bindingId)?.alias ?? bindingId;
              this.#recordDryRunBlocked(tracked, {
                tool: `plugin.${alias}`,
                category: "plugin",
                args_summary: summarizeDryRunArgs({ argv }),
                reason: "dry_run_blocked",
              });
              return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: "dry_run_blocked" };
            }
            if(tracked.sharedPlugins!==null) {
              if(preparation===null)throw Error("plugin_preparation_invalid");
              const joined=this.#store.snapshots().prepared(pluginRequestId,preparation.sessionId,preparation.preparationId);
              const binding=joined?.entries.flatMap(e=>e.preparation?.documentsReady?e.commandBindings:[]).find(b=>b.id===bindingId);
              if(!binding)throw Error("plugin_command_refused");
              return this.#runSharedCommand(tracked,binding.alias,argv,context,{bindingId,preparation});
            }
            if(tracked.final!==null || tracked.retired || tracked.waitingForInput || this.#revoked(tracked) || !this.#isUserEnabled(principalAccountId(tracked.authority)) || this.#nativeBridgeRefusal(principalAccountId(tracked.authority),tracked.target)!==null || preparation===null)throw Error("plugin_command_refused");
            const joined=this.#store.snapshots().prepared(tracked.requestId,preparation.sessionId,preparation.preparationId);
            const entry=joined?.entries.find(e=>e.preparation?.documentsReady&&e.commandBindings.some(b=>b.id===bindingId));
            const binding=entry?.commandBindings.find(b=>b.id===bindingId);
            if(!entry || !binding)throw Error("plugin_command_refused");
            this.#store.snapshots().assertGrant(tracked.requestId,entry.ref.pluginId);
            const authorize = this.#workbenchCommandAuthorization(tracked, context.signal);
            const result=await this.#nativeCli!.execute({...(authorize === undefined ? {} : { authorize }),userId:principalAccountId(tracked.authority),cli:binding.alias,bindingId,preparation,argv,...(context.stdinBase64===undefined?{}:{stdinBase64:context.stdinBase64}),signal:context.signal,deadlineAt:tracked.deadlineAt,runTag:tracked.runRef??tracked.requestId,runScope:{runtimeClaim:tracked.claim,connection:tracked.connection}});
            this.#observeCliOutcome(tracked, binding.alias, argv, result);
            if(tracked.final!==null)this.#retryCleanup(tracked);
            if (authorize !== undefined && !authorize()) return this.#workbenchCommandRevoked();
            return result;
          },
        };
      }
      const machinesOffered = !(tracked.managedCloudChild === true || this.#machines === undefined || this.#rehearsal || tracked.sharedPlugins !== null || delegation !== null);
      const computers = machinesOffered ? this.#conversationComputers(tracked, request) : null;
      if (computers?.instruction != null) wire.instructions = [...wire.instructions, computers.instruction];
      // Preparation awaits cannot dispatch a run whose owner was cancelled in the meantime.
      if(tracked.final!==null || tracked.retired || this.#revoked(tracked))return null;
      Object.assign(wire, reconcileInstructionBlocks(wire));
      const skillPackages = this.#executorSkillPackages(input, request.agent.ownerAccountId);
      const dispatchInput: Parameters<PersonalExecutorLink["dispatchRun"]>[0] = this.#restrictDispatch(delegation, chatOnly, lookups, {
        ...(chatOnly ? { chatOnly: true as const } : {}),
        // The run's original correlation id (and instruction revision) and exactly the run reference of the round that parked.
        ...(!continuing ? {} : { continuation: { baseCorrelationId: tracked.correlationId, runRef: tracked.parkRunRef!,
          ...(typeof tracked.input?.instructionRevision === "number" ? { instructionRevision: tracked.input.instructionRevision } : {}),
          ...(tracked.authorityNext === undefined ? {} : { personalAuthority: tracked.authorityNext }) } }),
        ...(skillPackages === undefined ? {} : { skillPackages }),
        ...(plugins===undefined?{}:{plugins}),
        ...(tracked.knowledge ? { knowledge: tracked.knowledge.grant } : {}),
        ...(tracked.mcp ? { mcp: tracked.mcp.grant } : {}),
        // The captured caller is the authority. No account id, paths or credentials enter the executor input.
        ...(!machinesOffered ? {} : { machines: { invoke: async (operation, args, context) => {
          if (tracked.dryRun === true && operation !== "list") {
            this.#recordDryRunBlocked(tracked, {
              tool: `machines.${operation}`,
              category: "machines",
              args_summary: summarizeDryRunArgs(args),
              reason: "dry_run_blocked",
            });
            throw new MachineExecutionError("machine_unavailable");
          }
          if (!(await this.#executionTrusted(tracked.target)) || tracked.final !== null || tracked.retired || tracked.waitingForInput || this.#revoked(tracked) || !this.#isUserEnabled(principalAccountId(tracked.authority))) throw new MachineExecutionError("machine_unavailable");
          const saved = this.#machines!(principalAccountId(tracked.authority));
          return await (computers === null ? saved : computers.port(saved)).invoke(operation, args, context);
        } } satisfies MachineExecutionPort }),
        // Self-knowledge of the tracked run. The subject Agent and initiator come from the tracked request, never from arguments.
        self: { invoke: async (operation, args, context) => {
          if (tracked.managedCloudChild === true && operation !== "describe") throw new SelfExecutionError("self_unavailable");
          if (tracked.dryRun === true && !["describe", "schedule_list", "schedule_get", "schedule_history", "mcp_list", "mcp_tools", "twin_context", "dingtalk_message_status"].includes(operation)) {
            this.#recordDryRunBlocked(tracked, {
              tool: `agent_self.${operation}`,
              category: "self",
              args_summary: summarizeDryRunArgs(args),
              reason: "dry_run_blocked",
            });
            throw new SelfExecutionError("self_unavailable");
          }
          if (request.source.provider === "digital_twin" && operation !== "describe" && operation !== "send_owner_message") throw new SelfExecutionError("self_unavailable");
          if (delegation !== null && operation !== "describe") throw new SelfExecutionError("self_unavailable");
          if (chatOnly && !CHAT_ONLY_SELF_OPERATIONS.has(operation)) throw new SelfExecutionError("self_unavailable");
          // Schedules belong to the tracked initiator, independent of the external account used for plugin calls.
          // Destination binding still enforces the group owner's public-delivery authority and the initiator's private target.
          if (tracked.sharedPlugins !== null && !["describe", "send_owner_message", "send_dingtalk_message", "dingtalk_message_status", ...SCHEDULE_OPERATIONS].includes(operation)) throw new SelfExecutionError("self_unavailable");
          const live = () => this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
          const usable = () => this.#selfUsable(tracked);
          const execution = this.#execution;
          if (operation === "send_owner_message") {
            if (!(await usable()) || this.#rehearsal || !this.#ownerMessages || live().agent.ownerAccountId !== principalAccountId(tracked.authority)) throw new SelfExecutionError("self_unavailable");
            const authorize = () => tracked.final === null && !tracked.retired && !tracked.waitingForInput && !this.#revoked(tracked) && !context.signal.aborted && this.#isUserEnabled(principalAccountId(tracked.authority)) && (tracked.deadlineAt === null || tracked.deadlineAt > Date.now());
            const result = await this.#ownerMessages.send({ userId: principalAccountId(tracked.authority), requestId: tracked.requestId, scope: { runtimeClaim: tracked.claim, connection: tracked.connection }, args, signal: context.signal, deadlineAt: context.deadlineAt, authorize });
            this.#note(tracked, "task.self_management", "Owner 消息投递记录已更新", {operation, outcome:result.status});
            return result;
          }
          if (operation === "group_share") return await this.#shareIntoGroup(tracked, live(), args, context);
          if ((MEMORY_OPERATIONS as readonly string[]).includes(operation)) return await this.#agentMemory(tracked, request, operation as MemoryOperation, args);
          if (operation === "twin_context") {
            if (!(await usable()) || tracked.sharedPlugins !== null || live().agent.ownerAccountId !== principalAccountId(tracked.authority)) throw new SelfExecutionError("self_unavailable");
            const parsed = twinContextArgsSchema.safeParse(args);
            if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
            const since = parsed.data.since === undefined ? undefined : Date.parse(parsed.data.since);
            if (since !== undefined && !Number.isFinite(since)) throw new SelfExecutionError("self_invalid_input");
            const found = this.#store.twinReceipts(() => null).ownerContext(principalAccountId(tracked.authority), { twinId: parsed.data.twin_id, groupId: parsed.data.group_id, since, limit: parsed.data.limit });
            return {
              twins: found.twins.map(twin => ({ twin_id: twin.twinId, name: twin.name, enabled: twin.enabled, groups: twin.groups.map(group => ({ group_id: group.groupId, name: group.name, enabled: group.enabled, messages: group.messages })) })),
              messages: found.messages.map(m => ({ twin_id: m.twinId, group_id: m.groupId, group_name: m.groupName, message_id: m.messageId, sender_id: m.senderId, sender_name: m.senderName, text: m.text, at: m.at === null ? null : new Date(m.at).toISOString() })),
              truncated: found.truncated,
            };
          }
          if (operation === 'send_dingtalk_message' || operation === 'dingtalk_message_status') {
            if (!(await usable()) || this.#rehearsal || live().source.provider !== 'dingtalk') throw new SelfExecutionError('self_channel_unavailable');
            if (context.signal.aborted) throw new SelfExecutionError('self_cancelled');
            if (context.deadlineAt !== null && context.deadlineAt <= Date.now()) throw new SelfExecutionError('self_timed_out');
            if (operation === 'send_dingtalk_message') {
              const parsed = dingTalkMessageArgsSchema.safeParse(args);
              if (!parsed.success) throw new SelfExecutionError('self_invalid_input');
              if (!this.#channelPublisher?.sendDingTalkMessage) throw new SelfExecutionError('self_channel_unavailable');
              return this.#channelPublisher.sendDingTalkMessage(principalAccountId(tracked.authority), tracked.requestId, parsed.data);
            }
            const parsed = dingTalkMessageStatusArgsSchema.safeParse(args);
            if (!parsed.success) throw new SelfExecutionError('self_invalid_input');
            if (!this.#channelPublisher?.dingTalkMessageStatus) throw new SelfExecutionError('self_channel_unavailable');
            return this.#channelPublisher.dingTalkMessageStatus(principalAccountId(tracked.authority), tracked.requestId, parsed.data.delivery_id);
          }
          if (operation === "propose_create_agent" || operation === "propose_delete_agent") {
            const refusal = this.#adminRefusal(tracked, live().source, false);
            if (refusal !== null) {
              const code = refusal === "scheduled_run" ? "admin_scheduled_run" : refusal === "delegated_run" ? "admin_delegated_run"
                : refusal === "not_account_owner" ? "admin_not_account_owner" : refusal === "shared_group_run" ? "admin_shared_group_run"
                  : refusal === "rehearsal" ? "admin_rehearsal" : "admin_unavailable";
              throw new SelfExecutionError(code);
            }
            const wiring = this.#admin;
            if (wiring === null || !(await usable())) throw new SelfExecutionError("admin_unavailable");
            const ownerAccountId = principalAccountId(tracked.authority);
            const principal: ControlPrincipal = { userId: ownerAccountId, displayName: this.#ownerDisplayName?.(ownerAccountId) ?? ownerAccountId, preset: "management", channel: "chat" };
            const base = wiring.context(principal);
            if (base === null) throw new SelfExecutionError("admin_unavailable");
            const readAgent = async (agentId: string): Promise<Record<string, unknown>> => {
              const out = await executeControlTool("get_agent", { ref: `${ownerAccountId}/${agentId}` }, base);
              if (out.isError || typeof out.payload !== "object" || out.payload === null) throw new SelfExecutionError("self_invalid_input");
              return out.payload as Record<string, unknown>;
            };
            if (operation === "propose_create_agent") {
              const parsed = proposeCreateAgentArgsSchema.safeParse(args);
              if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
              const a = parsed.data;
              if (a.workspaceRoot !== undefined && execution !== null) {
                try { assertAgentWorkspacePathAllowed(execution.paths, a.workspaceRoot); } catch { throw new SelfExecutionError("self_invalid_input"); }
              }
              const own = await readAgent(live().agent.agentId);
              const limits = { maxConcurrentTasks: 2, maxChildAgentsPerTask: 2, maxTaskRuntimeSeconds: 1800, maxChildRuntimeSeconds: 600, maxToolCallsPerTask: 200, ...(a.limits ?? {}) };
              const patch: Record<string, unknown> = {
                name: a.name, model: a.modelId ?? (typeof own.modelId === "string" ? own.modelId : undefined),
                ...(a.instructions === undefined ? {} : { instructions: a.instructions }),
                limits,
                ...(a.serviceProfile === undefined ? {} : { serviceProfile: a.serviceProfile }),
                ...(a.workspaceRoot === undefined ? {} : { workspaceRoot: a.workspaceRoot }),
              };
              const items = [
                { key: "displayName", field: "displayName", tier: "confirm" as const, before: null, after: a.name },
                { key: "limits", field: "limits", tier: "confirm" as const, before: null, after: JSON.stringify(limits) },
              ];
              const approval = this.#selfApprovals.create({ userId: this.#requesterUserId(tracked), requestId: tracked.requestId, ownerAccountId, agentId: "", origin: "model", tool: "agent_self.propose_create_agent",
                change: { kind: "agent_create", expectedRevision: 0, patch, items, ...(a.placement === undefined ? {} : { placement: a.placement }) } });
              this.#note(tracked, "task.self_approval", "Agent 提议创建新 Agent，等待你在任务页确认", { operation, outcome: "awaiting_approval", approval: approval.approvalId, expires_at: approval.expiresAt }, "warn");
              const settled = await this.#holdChange(tracked, approval);
              return { state: settled.status, message: CHANGE_DECIDED_MESSAGES[settled.status] };
            }
            const parsed = proposeDeleteAgentArgsSchema.safeParse(args);
            if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
            const ref = parseAgentRef(parsed.data.ref);
            if (ref === null || ref.ownerAccountId !== ownerAccountId) throw new SelfExecutionError("admin_not_account_owner");
            if (ref.agentId === live().agent.agentId) throw new SelfExecutionError("self_invalid_input");
            const target = await readAgent(ref.agentId);
            const revision = typeof target.revision === "number" ? target.revision : 0;
            const displayName = typeof target.displayName === "string" ? target.displayName : ref.agentId;
            const items = [{ key: "delete", field: "delete", tier: "confirm" as const, before: displayName, after: null }];
            const approval = this.#selfApprovals.create({ userId: this.#requesterUserId(tracked), requestId: tracked.requestId, ownerAccountId, agentId: ref.agentId, origin: "model", tool: "agent_self.propose_delete_agent",
              change: { kind: "agent_delete", expectedRevision: revision, patch: { ref: parsed.data.ref, reason: parsed.data.reason }, items } });
            this.#note(tracked, "task.self_approval", "Agent 提议销毁一个 Agent，等待你在任务页确认", { operation, outcome: "awaiting_approval", approval: approval.approvalId, expires_at: approval.expiresAt }, "warn");
            const settled = await this.#holdChange(tracked, approval);
            return { state: settled.status, message: CHANGE_DECIDED_MESSAGES[settled.status] };
          }
          if (operation === "update_config") {
            // Every outcome leaves a keys-only receipt note: no values, no ids beyond the new revision.
            try {
              if (execution === null || !(await usable()) || tracked.self === null) throw new SelfExecutionError("self_unavailable");
              const result = await updateAgentConfig({
                request: live(), userId: principalAccountId(tracked.authority), args,
                resolveModel: (ownerAccountId, modelId) => { resolveDispatchModel(execution.paths, ownerAccountId, modelId, this.#acpHostEnv()); },
                ...(this.#updateAgent === undefined ? {} : { updateAgent: this.#updateAgent }),
              });
              if ("pending" in result) {
                const settled = await this.#proposeAndAwaitSelfChange(tracked, live(), "update_config", result.pending);
                // Applied (by the owner's decision or by a standing grant) reads exactly like a direct write.
                if (settled.status === "applied" && settled.revision !== undefined) {
                  tracked.latestRevision = settled.revision;
                  return { agent_revision: settled.revision, effective: "future_run" as const, changed: SELF_CONFIG_KEYS.filter(key => Object.hasOwn(result.pending.patch, key)) };
                }
                return { status: settled.status, effective: "future_run" as const, message: CHANGE_DECIDED_MESSAGES[settled.status], needs_approval: settled.fields,
                  ...(settled.failureCode === undefined ? {} : { failure_code: settled.failureCode }) };
              }
              tracked.latestRevision = result.agent_revision;
              this.#note(tracked, "task.self_management", "Agent 配置已更新，对之后的运行生效", { operation: "update_config", outcome: "applied", agent_revision: result.agent_revision, changed: result.changed });
              return result;
            } catch (error) {
              const code = error instanceof SelfExecutionError ? error.code : "self_failed";
              const current = error instanceof SelfExecutionError ? error.details?.current_revision : undefined;
              if (current !== undefined && (tracked.latestRevision === null || current > tracked.latestRevision)) tracked.latestRevision = current;
              this.#note(tracked, "task.self_management", `Agent 配置未修改：${code}`, { operation: "update_config", outcome: "refused", code }, "warn");
              throw error instanceof SelfExecutionError ? error : new SelfExecutionError("self_failed");
            }
          }
          if ((SCHEDULE_OPERATIONS as readonly string[]).includes(operation)) {
            const mutating = operation !== "schedule_list" && operation !== "schedule_get" && operation !== "schedule_history";
            const detail = (result: Record<string, unknown> | null, code?: string) => ({ operation, outcome: result === null ? "refused" : "applied", ...(code === undefined ? {} : { code }),
              ...(result !== null && typeof result.schedule_id === "string" ? { schedule_id: result.schedule_id } : {}),
              ...(result !== null && operation === "schedule_create" && typeof result.next_run_at === "string" ? { next_run_at: result.next_run_at } : {}) });
            try {
              if (!(await usable()) || tracked.self === null) throw new SelfExecutionError("self_unavailable");
              const result = await runScheduleOperation({ store: this.#store.schedules(), ...(this.#scheduleConversations ? { conversations: this.#scheduleConversations } : {}), request: live(), userId: principalAccountId(tracked.authority), requestId: tracked.requestId, operation: operation as never, args, now: Date.now() });
              if (mutating) this.#note(tracked, "task.self_management", "定时任务已更新", detail(result));
              // A new task owns its workspace from the moment it exists; seed the spec the creating run produced.
              if ((operation === "schedule_create" || operation === "run_in_background") && typeof (result as { schedule_id?: unknown }).schedule_id === "string") {
                await this.#seedScheduleWorkspace(tracked, live(), (result as { schedule_id: string }).schedule_id);
              }
              return result as never;
            } catch (error) {
              const code = error instanceof SelfExecutionError ? error.code : "self_failed";
              if (mutating) this.#note(tracked, "task.self_management", `定时任务未修改：${code}`, detail(null, code), "warn");
              throw error instanceof SelfExecutionError ? error : new SelfExecutionError("self_failed");
            }
          }
          if ((WATCH_OPERATIONS as readonly string[]).includes(operation)) {
            if (tracked.sharedPlugins !== null || this.#rehearsal) throw new SelfExecutionError("self_unavailable");
            if (!(await usable()) || tracked.self === null) throw new SelfExecutionError("self_unavailable");
            try {
              return await runWatchOperation({
                store: this.#store.watches(),
                mcpHost: execution?.mcp,
                mountedMcpIds: tracked.self.mcpServerIds,
                ...(this.#scheduleConversations ? { conversations: this.#scheduleConversations } : {}),
                ...(this.#watchObserver === null ? {} : { onEvent: this.#watchObserver }),
                request: live(),
                userId: principalAccountId(tracked.authority),
                requestId: tracked.requestId,
                operation: operation as WatchOperation,
                args,
                signal: context.signal,
                now: Date.now(),
              });
            } catch (error) {
              throw error instanceof SelfExecutionError ? error : new SelfExecutionError("self_failed");
            }
          }
          if ((MCP_OPERATIONS as readonly string[]).includes(operation)) {
            if (tracked.sharedPlugins !== null) throw new SelfExecutionError("self_unavailable");
            if (!(await usable()) || tracked.self === null) throw new SelfExecutionError("self_unavailable");
            try {
              return await runMcpOperation({ host: execution?.mcp, request: live(), userId: principalAccountId(tracked.authority), operation: operation as McpOperation, args,
                mountedIds: tracked.self.mcpServerIds ?? [], signal: context.signal });
            } catch (error) { throw error instanceof SelfExecutionError ? error : new SelfExecutionError("self_failed"); }
          }
          if (!(await usable())) throw new SelfExecutionError("self_unavailable");
          if (operation !== "describe" || tracked.self === null) throw new SelfExecutionError("self_unavailable");
          const currentRequest = live();
          const owned = currentRequest.agent.ownerAccountId === principalAccountId(tracked.authority);
          const sourceProvider = currentRequest.source.provider;
          let mcpServers: SelfContextInput["mcpServers"];
          if (tracked.managedCloudChild !== true && tracked.sharedPlugins === null && owned && execution?.mcp !== undefined && delegation === null && !chatOnly) {
            try {
              const mounted = new Set(tracked.self.mcpServerIds ?? []);
              mcpServers = execution.mcp.list(currentRequest.agent.ownerAccountId).slice(0, 32).map(server => ({ id: server.serverId, label: server.label, readOnly: server.readOnly, mounted: mounted.has(server.serverId) }));
            } catch { /* the owner scope is unreadable: describe stays without the MCP list */ }
          }
          const describeHostEnv = tracked.managedCloudChild !== true && delegation === null && !chatOnly && sourceProvider !== "digital_twin" && !this.#rehearsal ? this.#selfHostEnvironment() : undefined;
          return describeSelf({
            ...tracked.self, ...(this.#scheduleConversations?.availability(currentRequest, principalAccountId(tracked.authority)) ?? { scheduleConversationKind: null }), owned, sourceProvider, ...(mcpServers === undefined ? {} : { mcpServers }),
            connectedAccounts: accountAwareness(),plugins:chatOnly || currentRequest.source.provider === "digital_twin" ? { plugins: [] } : this.#runPluginAwareness(tracked),
            ...(describeHostEnv === undefined ? {} : { hostEnvironment: describeHostEnv }),
            ownerDisplayName: owned ? null : tracked.self.ownerDisplayName,
            ...(tracked.latestRevision === null ? {} : { latestRevision: tracked.latestRevision }),
            operations: selfOperationStatuses({ owned, sourceProvider, ...(currentRequest.source.watch === undefined ? {} : { watchOrigin: currentRequest.source.watch }), implemented: delegation !== null ? new Set(["describe"]) : this.#implementedSelfOperations(tracked, undefined, currentRequest.source), admin: this.#adminStatusInput(tracked, currentRequest.source, delegation !== null) }),
          });
        } } satisfies SelfExecutionPort,
        // The run holds a bound personal memory store: the executor also grants agent_self.memory_* (decided here, never by the child).
        ...(this.#implementedSelfOperations(tracked, undefined, request.source).has("memory_search") ? { selfMemory: true as const } : {}),
        ...(this.#implementedSelfOperations(tracked, undefined, request.source).has("run_in_background") ? {} : { selfBackground: false as const }),
        // voxloom_admin: the control plane as the run's own account. Present only when the run is eligible; the port re-checks liveness per call.
        ...(() => {
          if (this.#adminRefusal(tracked, request.source, delegation !== null) !== null || this.#admin === null) return {};
          const wiring = this.#admin;
          const accountId = principalAccountId(tracked.authority);
          const operator = this.#isOperatorAccount(accountId);
          const principal: ControlPrincipal = { userId: accountId, displayName: this.#ownerDisplayName?.(accountId) ?? accountId, preset: "management", channel: "chat", ...(operator ? { operator: true as const } : {}) };
          const live = () => this.#store.readRequest(accountId, tracked.requestId);
          const excludeTools = new Set<string>();
          if (hostEnvRun) excludeTools.add("connect_account");
          if (!this.#isPrivateOwnedAgentRun(tracked, request, delegation !== null)) for (const tool of SHARED_INSTRUCTIONS_TOOLS) excludeTools.add(tool);
          const baseAdmin = createAdminPort({
            principal, context: () => wiring.context(principal), tenant: wiring.tenant, currentAgent: { ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId },
            ownerInteractive: request.source.agentApi?.management === true,
            excludeTools,
            ...(!isGroupSourced(request.source, tracked.installationRef) ? { currentMemoryAgent: { accountId, ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId } } : {}),
            // The run's own installation, only when it lives in this account's tenant; otherwise the tool asks for installationId.
            currentInstallation: tracked.installationRef !== null && tracked.installationRef.hostAccountId === accountId ? { installationId: tracked.installationRef.installationId } : null,
            currentFiles: () => tracked.input?.files ?? [],
            usable: () => this.#selfUsable(tracked),
            record: facts => this.#recordModelChange(tracked, accountId, facts),
            // The port waits for the owner: a Change the model proposed holds this call until it is decided, so the model never
            // carries on with work that assumes the owner already agreed. A standing match applies the change at once (no card,
            // nothing waited); a park failure is surfaced, never silently swallowed.
            confirm: async (agentId, change) => {
              const operation = change.kind === "agent_create" ? "voxloom_admin.create_agent" : change.kind === "agent_delete" ? "voxloom_admin.delete_agent" : "voxloom_admin.update_agent";
              try {
                const settled = await this.#proposeAndAwaitSelfChange(tracked, live(), operation, change, agentId, accountId);
                return { ...(settled.standingApplied ? { standingApplied: true as const } : {}), status: settled.status, ...(settled.failureCode === undefined ? {} : { failureCode: settled.failureCode }) };
              } catch {
                this.#note(tracked, "task.self_management", "变更停放失败，未写入；也没有生成确认卡片，请重试。", { operation, outcome: "park_failed" }, "warn");
                throw new Error("change_not_parked");
              }
            },
            proposeControl: async (proposal, expectedRevision) => {
              const operation = chatOperationName(proposal.tool);
              const change: FrozenSelfChange = { kind: "control_tool", control: proposal, expectedRevision, patch: {}, items: [] };
              try {
                const settled = await this.#proposeAndAwaitSelfChange(tracked, live(), operation, change, proposal.agentId ?? "", accountId);
                return { ...(settled.standingApplied ? { standingApplied: true as const } : {}), status: settled.status, ...(settled.failureCode === undefined ? {} : { failureCode: settled.failureCode }), ...(settled.report === undefined ? {} : { report: settled.report }) };
              } catch {
                this.#note(tracked, "task.self_management", "变更停放失败，未写入；也没有生成确认卡片，请重试。", { operation, outcome: "park_failed" }, "warn");
                throw new Error("change_not_parked");
              }
            },
            receipt: facts => this.#note(tracked, "task.self_management", facts.outcome === "applied" ? "账号管理操作已执行" : facts.outcome === "refused" ? `账号管理操作未执行：${facts.code ?? "refused"}` : "账号管理变更等待你确认",
              { operation: chatOperationName(facts.tool), outcome: facts.outcome, ...(facts.code === undefined ? {} : { code: facts.code }), ...(facts.agentId === undefined ? {} : { agent_id: facts.agentId }), ...(facts.jobId === undefined ? {} : { job_id: facts.jobId }) },
              facts.outcome === "applied" ? "info" : "warn"),
          });
          const admin = tracked.dryRun !== true ? baseAdmin : {
            invoke: async (opName: string, opArgs: Record<string, unknown>, context: { signal: AbortSignal; deadlineAt: number | null }) => {
              const targetTool = opName === "invoke" && typeof opArgs.tool === "string" ? opArgs.tool : opName;
              const targetArgs = opName === "invoke" && typeof opArgs.args === "object" && opArgs.args !== null ? opArgs.args : opArgs;
              const spec = targetTool === "search" ? { effect: "read" as const } : invocableTools().find(item => item.name === targetTool);
              if (spec !== undefined && spec.effect !== "read") {
                this.#recordDryRunBlocked(tracked, {
                  tool: `voxloom_admin.${targetTool}`,
                  category: "admin",
                  args_summary: summarizeDryRunArgs(targetArgs),
                  reason: "dry_run_blocked",
                });
                return { ok: false as const, code: "dry_run_blocked", message: "Blocked in dry-run mode." };
              }
              return await baseAdmin.invoke(opName, opArgs, context);
            },
          };
          return { ...(operator ? { adminOperator: true as const } : {}), admin };
        })(),
        // agent_call: identity, permission, limits and the child task are the parent's; the executor only relays.
        ...(!this.#agentCallsFor(tracked) ? {} : { agents: this.#agentCallPort(tracked, request) }),
        ...(tracked.managedCloudChild === true || this.#artifactService === null || request.source.provider === "digital_twin" || consult?.artifacts === false ? {} : { artifacts: this.#artifactPort(tracked) }),
        ...(tracked.managedCloudChild === true || this.#imagegenService === null || this.#rehearsal || request.source.provider === "digital_twin" || consult?.artifacts === false ? {} : { imagegen: this.#imagegenPort(tracked) }),
        // The Runtime's own host_skills.* tools, forwarded to the owner's worker. Identity comes from the tracked run only.
        skills: { invoke: async (operation, args, context) => {
          if (tracked.managedCloudChild === true || request.source.provider === "digital_twin") throw new SelfExecutionError("self_unavailable");
          const receipt = operation === "install" || operation === "enable";
          if (tracked.dryRun === true && receipt) {
            this.#recordDryRunBlocked(tracked, {
              tool: `host_skills.${operation}`,
              category: "skills",
              args_summary: summarizeDryRunArgs(args),
              reason: "dry_run_blocked",
            });
            return { status: "dry_run_blocked", reason: "dry_run_blocked", message: "Blocked in dry-run mode." };
          }
          try {
            if (operation === "enable" && tracked.groupSkillInstall !== null) throw new SelfExecutionError("self_unavailable");
            if (operation === "install" && tracked.groupSkillInstall !== null) {
              if (!(await this.#selfUsable(tracked))) throw new SelfExecutionError("self_unavailable");
              const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
              const scope = tracked.groupSkillInstall;
              if (scope.accountId === null) return { status: "refused", code: "group_skill_source_ambiguous", message: "本群有多个或非账号技能来源，请在 Console 指定来源账号后安装。" };
              const parsed = groupSkillInstallArgsSchema.safeParse(args);
              if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
              const grants = () => {
                const current = this.#skillSharing?.groupInstallation?.(request);
                if (!current || current.installationId !== scope.installationId || current.hostAccountId !== scope.hostAccountId || current.bindingEpoch !== scope.bindingEpoch) return [];
                return this.#skillSharing?.grants?.forRun(tracked.authority, current, "skill") ?? [];
              };
              const authorize = () => tracked.final === null && !tracked.retired && !this.#revoked(tracked)
                && this.#isUserEnabled(principalAccountId(tracked.authority)) && groupSkillInstallAccount(grants()) === scope.accountId;
              if (!authorize()) throw new SelfExecutionError("self_unavailable");
              const result = await installGroupLibrarySkill(this.#execution!.paths, { accountId: scope.accountId, agent: request.agent, args: parsed.data,
                actor: principalAccountId(tracked.authority), signal: context.signal, authorize });
              const response = groupSkillInstallResult(result.entries, result.failures, grants());
              this.#note(tracked, "task.self_management", String(response.message), { operation: "host_skills.install", outcome: response.status }, response.status === "applied" ? "info" : "warn");
              return response;
            }
            if (delegation !== null) throw new SelfExecutionError("self_unavailable");
            if (this.#execution === null || !(await this.#selfUsable(tracked)) || tracked.self === null) throw new SelfExecutionError("self_unavailable");
            const body = await invokeAgentSkills({
              request: this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId), userId: principalAccountId(tracked.authority), requestId: tracked.requestId,
              pinnedRevision: tracked.self.revision, operation, args, runId: context.runId, callId: context.callId,
              ...(this.#invokeAgentSkills === undefined ? {} : { invokeAgentSkills: this.#invokeAgentSkills }),
            });
            if (receipt) {
              const written = Number.isSafeInteger(body.agent_revision) ? body.agent_revision : body.current_revision;
              const revision = Number.isSafeInteger(written) && (written as number) >= 1 ? written as number : undefined;
              if (revision !== undefined && (tracked.latestRevision === null || revision > tracked.latestRevision)) tracked.latestRevision = revision;
              this.#note(tracked, "task.self_management", "Agent 技能已更新，对之后的运行生效", { operation: `host_skills.${operation}`, outcome: "applied", ...(revision === undefined ? {} : { agent_revision: revision }) });
            }
            return body;
          } catch (error) {
            const code = error instanceof SelfExecutionError ? error.code : "self_failed";
            if (receipt) this.#note(tracked, "task.self_management", `Agent 技能未修改：${code}`, { operation: `host_skills.${operation}`, outcome: "refused", code }, "warn");
            throw error instanceof SelfExecutionError ? error : new SelfExecutionError("self_failed");
          }
        } } satisfies SkillsExecutionPort,
        ...(loopPort === undefined ? {} : { loop: loopPort }),
        ...(taskConnectorPort === undefined ? {} : { taskConnector: taskConnectorPort }),
        ...(a2aInboxPort === undefined ? {} : { a2aInbox: a2aInboxPort }),
        // What the executor reports for this run lands on the task's trace; nothing else reads it.
        trace: (steps) => { if (!this.#shutdownStarted) this.#noteSteps(tracked, steps); },
        events: (batch) => this.#trackCallback(() => this.#acceptExecutorEvents(tracked, batch)),
        followupRouted: route => this.#routeFollowup(tracked.requestId, route),
        input: wire,
        workspace: this.#workspaceForRequest(tracked, request),
        // Host-env runs use host binaries directly without CLI shims; isolated/legacy bridge gets native bridge guidance when live.
        ...(hostEnvRun ? { nativeCliGuidance: hostEnvCliGuidance(this.#currentHostEnvironment()!.detectedTools) } : request.source.provider === "digital_twin" && this.#currentHostEnvironment()?.mode === "host" ? { nativeCliGuidance: "安全门禁（数字分身）：本轮运行中 dws 命令经过物理只读门禁，仅允许执行只读查询（例如查群历史、通讯录、文档阅读），严禁通过 dws 直接发消息、发邮件、发 DING 或执行写操作（物理拦截）。请直接将你要回复当前钉钉群的内容作为最终答案输出，系统会按群策略提交到 Flybots 审批门禁交由主人确认后再发出。" } : nativeBridge ? { nativeCliGuidance: NATIVE_CLI_EXECUTOR_GUIDANCE } : sharedScope!==null ? {nativeCliGuidance:"本轮通过已授权插件命令使用群共享身份，可自行查阅命令帮助并选择工具，不受旧版 personal_tools 动作清单限制。a1 的仓库与 MR 命令在 a1 repo 下（例如 a1 repo mr view / diff），具体参数以本机帮助为准。结果回原群，不使用发起人的个人帐号。"} : {}),
        ...(tracked.sessionKey === null ? {} : { session: { key: tracked.sessionKey } }),
        personal: {
          // Legacy wrappers leave the policy only where their native replacement actually serves this user.
          policyInput: generalPolicyInput(request.policy, "general", actionIds) as unknown as Record<string, unknown>,
          deadlineAt: tracked.deadlineAt,
          bind: (ids) => this.#bind(tracked, ids),
        },
        privateModel: tracked.privateRoute ? {
          route: {
            tenantRoot: tracked.privateRoute.tenantRoot,
            modelId: tracked.privateRoute.modelId,
            providerId: tracked.privateRoute.providerId,
            model: tracked.privateRoute.model,
            requestProfile: tracked.privateRoute.requestProfile,
          },
          apiFormat: tracked.privateRoute.apiFormat,
          entry: tracked.privateRoute.entry,
        } : null,
        ...(tracked.backupPrivateRoute === null ? {} : { backupPrivateModel: {
          route: tracked.backupPrivateRoute,
          apiFormat: tracked.backupPrivateRoute.apiFormat,
          entry: tracked.backupPrivateRoute.entry,
        } }),
      });
      // Local preparation (including workspace storage) can fail. Until the
      // executor is called, the owner can still close the unused reserved slot.
      tracked.executionAttempted=true;
      tracked.ownerLink=link;
      const dispatch = this.#dispatchRiding(tracked, link, dispatchInput, continuing);
      delete tracked.authorityNext; // the dispatch carries its own copy
      tracked.dispatching = dispatch.then(() => undefined, () => undefined);
      let started: Awaited<typeof dispatch>;
      try { started = await dispatch; }
      catch (error) {
        // A refused continuation is never answered with a new run: the task ends with a stable reason.
        if (continuing && (error as { code?: unknown } | null)?.code === "executor_park_scope_revoked") {
          // The executor's Runtime host could not restore every scoped server the run froze (a grant is gone): a distinct, final reason.
          tracked.continuationLost = true; tracked.scopeRevoked = true;
          this.#note(tracked, "park.scope_revoked", "等待回复期间，任务用到的知识库或工具访问已被撤回，无法继续", { reason: "park_scope_revoked" }, "error");
        } else if (continuing && (error as { code?: unknown } | null)?.code === "executor_park_scope_pinned_before_upgrade") {
          // Detected before anything was dispatched: the run was admitted by a Runtime that pinned run-scoped transports, which a restart moved.
          tracked.continuationLost = true; tracked.scopePinnedBeforeUpgrade = true;
          this.#note(tracked, "park.scope_pinned_before_upgrade", "任务在升级前就在等待回复，其知识库或工具接入无法恢复，无法继续", { reason: "park_scope_pinned_before_upgrade" }, "error");
        } else if (continuing) { tracked.continuationLost = true; this.#note(tracked, "park.continuation_failed", "挂起的运行无法继续（续接被拒绝或执行服务已丢失该运行）", { reason: "park_continuation_lost" }, "error"); }
        // Refused or revoked while the executor was still preparing: no run was ever dispatched, so there is nothing whose
        // closure could be observed. Without this the slot would stay cleanup_pending (no runRef to await) until a restart.
        if (dispatchNeverReachedExecutor(error)) tracked.executionAttempted = false;
        const cleanup=dispatchCleanupOf(error);
        if(cleanup){tracked.runRef=cleanup.runRef;this.#byRunRef.set(cleanup.runRef,tracked);}
        throw error;
      }
      if (continuing && started.runtimeRunId !== tracked.runtimeRunId) {
        // The continuation must land on the Runtime run that parked, never on another one.
        tracked.runRef = started.runRef; this.#byRunRef.set(started.runRef, tracked);
        tracked.continuationLost = true;
        await this.#cancelRun(tracked);
        throw new Error("park_continuation_mismatch");
      }
      tracked.runRef = started.runRef; tracked.runtimeRunId ??= started.runtimeRunId;
      tracked.runtimeReady?.resolve();
      this.#byRunRef.set(started.runRef, tracked);
      this.#note(tracked, "run.dispatched", "执行服务已开始运行", { run_id: started.runtimeRunId });
      // Revoked (or already failed, e.g. its binding was refused) while the dispatch call was in flight.
      if (this.#revoked(tracked) || tracked.final !== null) await this.#cancelRun(tracked);
    } else {
      // replyTask refreshed tracked.deadlineAt for this execution; the link clamps the executor's clock to it.
      this.#note(tracked, "run.resume", "把你的回复交给执行服务，继续同一运行");
      Object.assign(wire, reconcileInstructionBlocks(wire));
      await link.resumeRun(tracked.runRef, wire, tracked.deadlineAt);
    }
    const runRef = tracked.runRef;
    const done = await link.awaitRun(runRef);
    if(!done.waitingStatus && ["completed","failed","cancelled","partial","timeout"].includes(done.status)){tracked.runtimeClosureProven=true;this.#fenceTracked(tracked);}
    if (done.eventDelivery?.state === "lost") this.#lostEvents(tracked);
    if (done.failureCode === "park_scope_revoked") {
      tracked.scopeRevoked = true;
      this.#note(tracked, "park.scope_revoked", "等待回复期间，任务用到的知识库或工具访问已不再匹配，无法继续", { reason: "park_scope_revoked" }, "error");
    }
    await this.#drainProducer(tracked);
    return {
      runtimeRunId: tracked.runtimeRunId ?? runRef, status: done.status, resultText: done.resultText ?? "",
      waitingStatus: done.waitingStatus ?? null,
      ...(done.questionInteraction === undefined ? {} : { questionInteraction: done.questionInteraction }),
      ...(done.personalAuthority === undefined ? {} : { personalAuthority: done.personalAuthority }),
      projectedStatus: async () => (await link.runStatus(runRef)).status,
    };
  }

  /** One producer and parent sink per execution round; a resume carries the previous round's checkpoint forward. */
  #openRunRound(tracked: Tracked): void {
    this.#eventBatch.delete(tracked.requestId);
    this.#applyingBatch.delete(tracked.requestId);
    if (tracked.outputsThisRound !== undefined) { tracked.outputsEarlier ??= new Set(); for (const id of tracked.outputsThisRound) tracked.outputsEarlier.add(id); }
    tracked.outputsThisRound = new Set();
    delete tracked.deliveryOutput;
    const sink = new ParentEventSink({ log: this.#runEventLog, taskId: tracked.requestId, userId: principalAccountId(tracked.authority), isTerminal: () => tracked.final !== null });
    const checkpoint = tracked.producer?.checkpoint() ?? null;
    const producer = new RunEventProducer({
      taskId: tracked.requestId, runRound: tracked.runRound,
      sink: async (batch) => {
        await sink.accept(batch);
        producer.ackThrough(batch.source.at(-1)?.sourceSeq ?? 0);
      },
    });
    if (checkpoint !== null) producer.restore(checkpoint);
    tracked.sink = sink; tracked.producer = producer;
    producer.push([{ kind: "status", code: "running" }]);
    void this.#drainProducer(tracked);
  }

  /**
   * A resumed run replays the Runtime events of its earlier turns (same output ids). Showing them again would put the
   * previous turn's text back in front of the user after the question that replaced it, so body events of an output
   * already shown in an earlier round are dropped. Stage events stay: they only clear the live text.
   */
  #freshEvents(tracked: Tracked, events: UserRunEvent[]): UserRunEvent[] {
    return events.filter((event) => {
      if (!event.kind.startsWith("body.")) return true;
      const id = (event as { outputId: string }).outputId;
      if (tracked.outputsEarlier?.has(id)) return false;
      if (event.kind === "body.start" && tracked.runtimeRunId !== null
        && (id === `${tracked.runtimeRunId}:final-delivery-v1` || id === `${tracked.runtimeRunId}:final-delivery-v1:backup`)) {
        tracked.deliveryOutput = id;
      }
      (tracked.outputsThisRound ??= new Set()).add(id);
      return true;
    });
  }

  #pushOutput(tracked: Tracked, event: RuntimeOutputEvent): void {
    try { tracked.producer?.push(this.#freshEvents(tracked, projectOutputEvent(event))); }
    catch { this.#lostEvents(tracked); }
  }

  #pushEnvelope(tracked: Tracked, envelope: Record<string, unknown>): void {
    try { tracked.producer?.push(this.#freshEvents(tracked, projectRunEnvelope(envelope))); }
    catch { this.#lostEvents(tracked); }
  }

  #lostEvents(tracked: Tracked): void {
    if (!tracked.streamLost) this.#note(tracked, "run.event_delivery_lost", "进度记录未能完整保存，任务继续执行", { reason: "run_event_delivery_lost" }, "warn");
    tracked.streamLost = true;
  }

  /** Worker-returned `personal_run_user_events` envelope: the same producer entry as the in-process projections. */
  #pushRunEvents(tracked: Tracked, envelope: unknown): void {
    const parsed = parseRunUserEventsEnvelope(envelope);
    if (parsed === null || parsed.taskId !== tracked.requestId || parsed.runRound !== tracked.runRound) return;
    // The executor is an output source. Only the parent owns task status, questions and terminal authority.
    tracked.producer?.push(this.#freshEvents(tracked, parsed.events.filter(event => event.kind === "stage" || event.kind.startsWith("body."))));
  }

  /** One drain at a time per task. A failed write leaves the batch unacked and is retried up to three times. */
  #drainProducer(tracked: Tracked): Promise<void> {
    const id = tracked.requestId;
    const producer = tracked.producer;
    const run = (this.#drains.get(id) ?? Promise.resolve()).then(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await producer?.flush();
          if ((producer?.pendingBatches().length ?? 0) === 0) return;
        } catch { /* the batch stays unacked for the next attempt */ }
      }
    });
    const settled = run.then(() => undefined, () => undefined);
    this.#drains.set(id, settled);
    return run;
  }

  /**
   * Executor `run.events` batch. `batchSeq` is applied once; a repeat of the same seq only retries the drain.
   * A round that is not the live round is ignored.
   */
  async #acceptExecutorEvents(tracked: Tracked, batch: { runRound: number; batchSeq: number; events: unknown[] }): Promise<void> {
    if (this.#shutdownStarted || tracked.retired || batch.runRound !== tracked.runRound) return;
    const id = tracked.requestId;
    const last = this.#eventBatch.get(id) ?? 0;
    if (batch.batchSeq <= last) return;
    const producer = tracked.producer;
    if (producer === null || batch.batchSeq !== last + 1) throw new Error("run_event_unacked");
    const applying = this.#applyingBatch.get(id);
    if (applying !== undefined && applying !== batch.batchSeq) throw new Error("run_event_unacked");
    if (this.#applyingBatch.get(id) !== batch.batchSeq) {
      this.#pushRunEvents(tracked, {
        type: "personal_run_user_events",
        taskId: tracked.requestId,
        runRound: tracked.runRound,
        events: batch.events,
      });
      this.#applyingBatch.set(id, batch.batchSeq);
    }
    await this.#drainProducer(tracked);
    if (tracked.retired || tracked.runRound !== batch.runRound || tracked.producer !== producer) return;
    if (producer.pendingBatches().length > 0) throw new Error("run_event_unacked");
    this.#eventBatch.set(id, batch.batchSeq);
    this.#applyingBatch.delete(id);
  }

  /**
   * Production event-return port: executor workers hand their `personal_run_user_events` envelopes here (same entry
   * as the in-process projections). Unknown runs, foreign tasks and foreign rounds are dropped.
   */
  pushRunUserEvents(key: string, envelope: unknown): void {
    if (this.#shutdownStarted) return;
    const tracked = this.#byRunRef.get(key) ?? this.#tracked.get(key);
    if (tracked === undefined) return;
    this.#pushRunEvents(tracked, envelope);
    void this.#drainProducer(tracked);
  }

  /**
   * Binds the Runtime run to the reserved slot: startReservedRuntime, bindReservedRuntime, assertRuntimeConnection,
   * then register. Runs at most once per task (the link calls it on the executor's first personal.bindRun; the
   * in-process hook on its first execution). Returns the admissionRef, which never leaves the parent.
   * On any failure its own partial work is undone (slot fenced and closed, task failed, run cancelled).
   */
  async #bind(tracked: Tracked, ids: { runtimeRunId: string; executionRunId: string }): Promise<string> {
    if (tracked.bound || tracked.final !== null || this.#revoked(tracked)) {
      this.#note(tracked, "run.bind_refused", "运行绑定被拒绝", { reason: tracked.bound ? "already_bound" : tracked.final !== null ? "task_ended" : "request_revoked" }, "error");
      throw new Error("personal_tools_unavailable");
    }
    // A later round of a parked task may only bind the Runtime run the task already holds.
    if (tracked.parkRunRef !== null && tracked.runtimeRunId !== null && ids.runtimeRunId !== tracked.runtimeRunId) {
      this.#note(tracked, "run.bind_refused", "运行绑定被拒绝", { reason: "runtime_run_mismatch" }, "error");
      throw new Error("personal_tools_unavailable");
    }
    tracked.bound = true;
    try {
      this.#store.startReservedRuntime(tracked.claim, () => `vox-${this.#inProcess !== null ? "inprocess" : "executor"}-${randomUUID().replaceAll("-", "")}`);
      this.#store.bindReservedRuntime(tracked.claim, tracked.connection, { runtimeRunId: ids.runtimeRunId, executionRunId: ids.executionRunId }, undefined,
        tracked.authorityKeepCall === undefined ? undefined : { keepApprovalForCall: tracked.authorityKeepCall });
      delete tracked.authorityKeepCall;
      const { assignment } = this.#store.assertRuntimeConnection(tracked.claim, tracked.connection);
      const { admissionRef } = this.#runs!.register({ userId: principalAccountId(tracked.authority), requestId: tracked.requestId, assignment, ...(tracked.authorityMode === "wait" ? { wait: true } : {}) });
      tracked.ref = admissionRef; tracked.runtimeRunId = ids.runtimeRunId;
      this.#note(tracked, "run.bound", "运行已绑定到任务（个人工具可用）", { run_id: ids.runtimeRunId });
      return admissionRef;
    } catch (error) {
      const code = this.#noteFailure(tracked, "run.bind_failed", "运行绑定失败", error);
      await this.#finish(tracked, "failed", `bind_failed_${code}`);
      void this.#cancelRun(tracked);
      throw error;
    }
  }

  /** Terminal: nothing is decidable, resumable or answerable from here. Idempotent. */
  /** A task-page occurrence that ended with the no-reply sentinel is recorded silent instead of delivered (conversation ones settle in the stream pump). */
  #settleSilentSchedule(tracked: Tracked, text: string | null): void {
    if (text === null || planResult({ status: "completed", text, silenceAllowed: true, proactive: true })?.action !== "suppress" || tracked.authority.requester.kind !== "schedule") return;
    try {
      const userId = principalAccountId(tracked.authority);
      const origin = this.#store.readRequest(userId, tracked.requestId).source.schedule;
      const destKind = origin === undefined ? undefined : this.schedules().occurrence(origin.scheduleId, origin.scheduledFor)?.destination.kind;
      if (origin === undefined || (destKind !== "task_page" && destKind !== "agent_thread")) return;
      if (!this.schedules().recordSilent(origin.scheduleId, origin.scheduledFor)) return;
      this.recordChannelStep(userId, tracked.requestId, { kind: "channel.schedule_delivery", title: "定时任务投递结果", detail: { outcome: "silent" } });
      this.schedules().markDeliveryTraced(origin.scheduleId, origin.scheduledFor);
    } catch { /* the occurrence stays recorded as delivered: its result is on the task page */ }
  }
  #settleAgentThreadSchedule(tracked: Tracked, final: Final, reason: string): void {
    if (tracked.authority.requester.kind !== "schedule") return;
    try {
      const userId = principalAccountId(tracked.authority);
      const origin = this.#store.readRequest(userId, tracked.requestId).source.schedule;
      if (origin === undefined) return;
      const occurrence = this.schedules().occurrence(origin.scheduleId, origin.scheduledFor);
      if (!occurrence || occurrence.destination.kind !== "agent_thread" || occurrence.deliveryOutcome !== "pending") return;
      const recordOutcome = (outcome: Exclude<import("./schedule-store.ts").ScheduleDeliveryOutcome, "pending">) => {
        if (!this.schedules().recordDelivery(origin.scheduleId, origin.scheduledFor, outcome)) return;
        if (this.schedules().deliveryNeedsTrace(origin.scheduleId, origin.scheduledFor)) {
          this.recordChannelStep(userId, tracked.requestId, { kind: "channel.schedule_delivery", title: "定时任务投递结果", detail: { outcome } });
          this.schedules().markDeliveryTraced(origin.scheduleId, origin.scheduledFor);
        }
      };
      if (final !== "completed") {
        recordOutcome(reason === "schedule_execution_binding_changed" ? "fallback:binding_invalid:schedule_execution_binding_changed" : `fallback:run_${final}`);
        return;
      }
      const schedule = occurrence.schedule;
      if (!schedule?.enabled || schedule.userId !== userId) {
        recordOutcome("fallback:binding_invalid:schedule_changed");
        return;
      }
      const text = tracked.result?.text ?? null;
      if (schedule.schedule.kind !== "once" && text !== null && text.trim() !== "") {
        const attention = this.schedules().attention();
        const destKey = destinationKey(occurrence.destination);
        const family = schedule.scheduleId;
        const policy = attention.policyFor(schedule.ownerAccountId, schedule.agentId, schedule.scheduleId);
        const now = Date.now();
        const digest = contentDigest(text);
        const decision = decide(policy, { kind: "notify", proactive: true }, {
          now, timezone: schedule.timezone, digest, told: attention.told(destKey, family), arrivedAt: now, deferredUntil: null, peers: { inFlight: 0, ready: 0 },
        });
        if (decision.action === "suppress") {
          this.#note({ userId, requestId: tracked.requestId }, "attention.suppressed", "重复提醒已抑制", { reason: decision.reason, window_hours: policy.repeatSuppression.windowHours });
          recordOutcome("suppressed");
          return;
        }
        if (decision.action === "defer_until" && decision.reason === "quiet_hours") {
          this.#note({ userId, requestId: tracked.requestId }, "attention.deferred", "免打扰时段延后提醒", { reason: "quiet_hours", until: decision.until });
          recordOutcome("deferred");
          return;
        }
        attention.recordTold(destKey, family, digest, now);
      }
      recordOutcome("delivered");
    } catch { /* best effort settlement */ }
  }
  /** The reason code the task's terminal event carries (a failed task's `reasonCode`); null when there is none or the log is unreadable. */
  #terminalReason(taskId: string): string | null {
    try { const event = this.#runEventLog.terminal(taskId)?.event; return event?.kind === "terminal" ? event.reasonCode ?? null : null; } catch { return null; }
  }
  /** The final answer of a task that ended `completed`, from the durable event log; null for any other end. */
  #completedText(taskId: string): string | null {
    try { return this.#runEventLog.finalStatus(taskId) === "completed" ? this.#runEventLog.finalBody(taskId) : null; } catch { return null; }
  }
  /** Present once the task is final or waiting; absent while it is queued or running. */
  #outcomeKindOf(taskId: string, source: PersonalRequestSource, status: PersonalTaskView["status"], text: string | null, peerShown = false): { outcomeKind?: RunOutcomeKind } {
    if (status === "completed" && source.schedule !== undefined) {
      try {
        const occurrence = this.schedules().occurrence(source.schedule.scheduleId, source.schedule.scheduledFor);
        if (occurrence?.destination.kind === "agent_thread"
          && (occurrence.deliveryOutcome === "suppressed" || occurrence.deliveryOutcome === "silent" || occurrence.deliveryOutcome === "deferred" || occurrence.deliveryOutcome.startsWith("merged:"))) {
          return { outcomeKind: "silent" };
        }
      } catch { /* fallback to standard calculation */ }
    }
    let loopCycle = false;
    if (status === "completed" && source.schedule === undefined) { try { loopCycle = this.#store.loops().byCycleRequest(taskId) !== null; } catch { /* not a loop cycle */ } }
    // A twin task's result may be held as a draft for the owner, or deliberately not sent (the twin store is the authority).
    let twin = { held: false, silent: false, failed: false, uncertain: false };
    if (status === "completed" && source.provider === "digital_twin") { try { twin = twinOutcomeHint(this.#store.digitalTwins(), taskId); } catch { /* an unreadable store leaves the ordinary outcome */ } }
    const decided = decideOutcomeKind({ status, text, silenceAllowed: silenceAllowed({ schedule: source.schedule, watch: source.watch, loopCycle, provider: source.provider }), held: twin.held,
      unproven: status === "completed" && this.#operations.list(taskId).some(operation => operation.outcome === "unknown"),
      interrupted: status === "failed" && isInterruptedReason(this.#terminalReason(taskId)) });
    // `silent` is the one "nothing more to say" outcome: here the Agent's callees already answered the user and it added nothing.
    const kind = decided === "notify" && peerReplyCoversResult(peerShown, text) ? "silent" : refineTwinOutcome(decided, twin);
    return kind === null ? {} : { outcomeKind: kind };
  }
  #finish(tracked: Tracked, final: Final, reason: string = final): Promise<void> {
    if (tracked.finishing !== null) return tracked.finishing;
    tracked.finishing = this.#persistAndRetire(tracked, final, reason);
    this.#finalizers.add(tracked.finishing);
    void tracked.finishing.finally(() => this.#finalizers.delete(tracked.finishing!)).catch(() => {});
    return tracked.finishing;
  }

  async #persistAndRetire(tracked: Tracked, final: Final, reason: string): Promise<void> {
    // Nothing parked on a Change of this run can be answered any more: the run is over, so those calls end as cancelled.
    this.#settleTaskChangeHolds(tracked.requestId, "cancelled");
    if (final === "failed" && tracked.diagnosticReason !== null) reason = tracked.diagnosticReason;
    tracked.retired = true;
    this.#fenceTracked(tracked);
    tracked.final=final;
    // The task leaves the park for good: the durable record goes with it (idempotent; a reply already removed it).
    try { this.#store.parks().remove(tracked.requestId); } catch { /* an unreadable record is ended by the sweep */ }
    await this.#closeScoped(tracked);
    // A loop intent is committed only after the executor proves the entire run closed.
    try {
      let loop = this.#store.loops().byRequest(tracked.requestId);
      if (loop && loop.requestId === tracked.requestId) {
        if (loop.status === "running" && this.#execution !== null) {
          const request=this.#store.readRequest(principalAccountId(tracked.authority),tracked.requestId);
          const agent=(this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths,request.agent);
          if (!agent || !agent.enabled || agent.kind !== "local" || !agent.continuousTask.enabled) loop=this.#store.loops().pauseRevoked(loop.loopId,loop.revision,Date.now());
        }
        if (tracked.runtimeClosureProven && !this.#operations.list(tracked.requestId).some(operation => operation.outcome === "unknown") && (final === "completed" || loop.status === "pausing" || loop.status === "stopping")) this.#store.loops().settle(loop.loopId,loop.generation,tracked.requestId,Date.now());
        else this.#store.loops().block(loop.loopId,loop.generation,tracked.requestId,"Run outcome requires reconciliation",Date.now());
      }
    } catch { /* Concurrent pause/stop or a stale generation cannot be overwritten. */ }

    if (final !== "completed" && this.#revoked(tracked)) {
      const user = principalAccountId(tracked.authority);
      let request: PersonalAdmittedRequest;
      try { request = this.#store.readRequest(user, tracked.requestId); }
      catch { request = this.#store.twinCleanupState(user, tracked.requestId).request; }
      if (!this.#scheduledAuthorityLive(request)) { final = "failed"; reason = "schedule_execution_binding_changed"; }
      else { final = "cancelled"; reason = "owner_cancelled"; }
    }
    await this.#drainProducer(tracked);
    if ((tracked.producer?.pendingBatches().length ?? 0) > 0) this.#lostEvents(tracked);
    const sink = tracked.sink ?? this.taskEventSink(tracked.requestId, principalAccountId(tracked.authority));
    try {
      // The authoritative completed result can rebuild the final snapshot even when interim batches were lost.
      // A model-side failure still publishes what the run had produced: the failure reason is the terminal's own line.
      const salvaged = final === "failed" ? this.#salvagedFinalBody(tracked) : null;
      const interrupted = reason === "reply_interrupted";
      const text = interrupted ? this.#runEventLog.recoverableBody(tracked.requestId)
        : final === "completed" || (final === "failed" && PARTIAL_FINAL_REASONS.has(reason)) ? tracked.finalBody ?? salvaged : salvaged;
      const failureLine = final === "failed"
        ? tracked.modelFailures.line() ?? this.#traceFailureLine(principalAccountId(tracked.authority), tracked.requestId)
        : null;
      await sink?.writeFinal(tracked.streamLost && text === null ? "stream_lost" : final, { taskStatus: final, text, ...(interrupted && tracked.deliveryOutput !== undefined ? { outputId: tracked.deliveryOutput } : {}), ...(final === "completed" ? {} : { reasonCode: /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : "unexpected_error" }), ...(failureLine === null ? {} : { modelFailureLine: failureLine }) });
    } catch { this.#lostEvents(tracked); }
    tracked.final = final;
    tracked.runtimeReady?.resolve();
    // Collaboration is best effort here: it must never keep the task from retiring.
    try { this.#agentCalls?.onChildFinal(tracked.requestId, final, tracked.result?.text ?? null, reason); } catch { /* the call stays as recorded */ }
    const initiator = this.#initiatorOf(tracked);
    const followup = Promise.all([
      this.#agentCalls?.onParentFinished(initiator, tracked.requestId, final === "cancelled"),
      this.#cancelRunningDescendants(initiator, tracked.requestId),
    ]).then(() => undefined).catch(() => undefined);
    this.#terminalFollowups.add(followup); void followup.finally(() => this.#terminalFollowups.delete(followup));
    this.#settleAgentThreadSchedule(tracked, final, reason);
    this.#enqueueBackgroundWake(tracked, final, reason);
    this.#note(tracked, "task.finished", final === "completed" ? "本轮运行已结束" : final === "cancelled" ? `任务已取消：${reason}` : `任务失败：${reason}`,
      { final, reason, ...(tracked.runtimeRunId === null ? {} : { run_id: tracked.runtimeRunId }), replies: tracked.replies },
      final === "completed" ? "info" : final === "cancelled" ? "warn" : "error");
    tracked.waitingForInput = false; tracked.question = null; tracked.questionInteraction = null;
    if (tracked.ref !== null) { this.#runs!.end(tracked.ref); tracked.ref = null; }
    this.#retire(tracked, final);
    this.#kickWakesSoon(); // a conversation that was busy with this run may now take its pending wake
  }

  /** Bounded tombstone: insertion order doubles as eviction order. */
  #tombstoneRun(runRef: string): void {
    if (this.#releasedRunRefs.size >= 4096) {
      const oldest = this.#releasedRunRefs.values().next();
      if (!oldest.done) this.#releasedRunRefs.delete(oldest.value);
    }
    this.#releasedRunRefs.add(runRef);
  }

  /** Commit the execution/consumer fence before any terminal cleanup await. */
  #fenceTracked(tracked:Tracked):void {
    if(tracked.detachedClaim===true)return; // the slot of a park rehydrated here is already closed; there is no owner handle to fence
    this.#store.fenceRuntimeConsumers(tracked.claim);
  }
  #retryCleanup(tracked:Tracked):void {
    if(tracked.final===null || this.#tracked.get(tracked.requestId)!==tracked)return;
    try {
      const phase=tracked.detachedClaim===true?"closed":this.#store.runtimeClaimPhase(tracked.claim);
      if(phase!=="closed"){
        if(!tracked.bound && (!tracked.executionAttempted || tracked.runtimeClosureProven))this.#store.cancelReservedRuntime(tracked.claim);
        else if(tracked.runtimeClosureProven)this.#store.acknowledgeRuntimeClosed(tracked.claim);
        else { this.#observeRuntimeClosure(tracked); return; }
      }
      this.#store.snapshots().release(tracked.requestId);
      if(tracked.runRef!==null){
        this.#tombstoneRun(tracked.runRef);
        this.#byRunRef.delete(tracked.runRef);
        try {tracked.ownerLink?.releaseRun(tracked.runRef);}catch{/* Positive closure and reference release already committed. */}
      }
      this.#tracked.delete(tracked.requestId);
    }catch{/* Keep original owner claim/connection until actual runtime/effect closure. */}
  }
  /** Cleanup-only observation through the original owner. A cached wait/error is never closure. */
  #observeRuntimeClosure(tracked:Tracked):void {
    if (this.#shutdownStarted) return;
    if(tracked.cleanupObservation)return;
    if (tracked.ownerRuntime) {
      const runtime = tracked.ownerRuntime, execution = tracked.inProcessExecution, runId = tracked.runtimeRunId;
      if (!execution?.settledParked || runId === null || tracked.final === null || (!tracked.retired && !this.#revoked(tracked))) return;
      tracked.cleanupObservation = (async () => {
        try {
          const status = await runtime.runStatus(runId);
          if (this.#shutdownStarted) return;
          if (tracked.ownerRuntime === runtime && tracked.inProcessExecution === execution && execution.settledParked
            && tracked.runtimeRunId === runId && tracked.final !== null && (tracked.retired || this.#revoked(tracked))
            && ["completed", "failed", "cancelled", "partial", "timeout"].includes(status)) {
            tracked.runtimeClosureProven = true;
            this.#retryCleanup(tracked);
          }
        } catch { /* Unknown status retains the original owner and resource references. */ }
        finally { delete tracked.cleanupObservation; }
      })();
      return;
    }
    if(!tracked.ownerLink || tracked.runRef===null)return;
    const link=tracked.ownerLink,runRef=tracked.runRef;
    tracked.cleanupObservation=(async()=>{
      try{
        const done=await link.awaitRun(runRef);
        if (this.#shutdownStarted) return;
        if(!done.waitingStatus && ["completed","failed","cancelled","partial","timeout"].includes(done.status)){
          tracked.runtimeClosureProven=true;
          this.#retryCleanup(tracked);
        }
      }catch{/* Disconnection/unknown owner retains the original claim and resources. */}
      finally{delete tracked.cleanupObservation;}
    })();
  }
  #retire(tracked: Tracked, final: Final): void {
    const userId = principalAccountId(tracked.authority), { requestId } = tracked;
    this.#delegated?.end(requestId);
    try { this.#store.clearOpenApprovals(userId, requestId); } catch { }
    this.#retryCleanup(tracked);
    this.#byClient.delete(tracked.clientRequestId);
    this.#drains.delete(requestId);
    this.#eventBatch.delete(requestId);
    this.#applyingBatch.delete(requestId);
    this.#finals.set(requestId, { final, result: final === "completed" ? tracked.result : null });
    if (this.#finals.size > 1000) this.#finals.delete(this.#finals.keys().next().value!);
  }

  #scheduledAuthorityLive(request: PersonalAdmittedRequest): boolean {
    const origin = request.source.schedule;
    if (origin === undefined) return true;
    const occurrence = this.#store.schedules().occurrence(origin.scheduleId, origin.scheduledFor);
    const schedule = occurrence?.schedule, source = occurrence?.executionSource;
    if (!schedule?.enabled || origin.userId !== request.userId || schedule.userId !== request.userId
      || schedule.ownerAccountId !== request.agent.ownerAccountId || schedule.agentId !== request.agent.agentId
      || source == null || JSON.stringify(schedule.executionSource) !== JSON.stringify(source)) return false;
    if (source.kind === "personal") return request.source.installation === undefined;
    return this.#scheduleConversations?.executionAllowed(request.userId, request) === true;
  }

  #revoked(tracked: Tracked): boolean {
    try {
      const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId), delegation = this.#workbenchDelegation(tracked);
      const requester = tracked.authority.requester;
      if (requester.kind === "parent_task" && tracked.managedCloudChild === true) {
        const parent = this.#managedCloud?.get(requester.requestId);
        if (parent == null || parent.userId !== request.userId || request.source.connectionScope !== `${MANAGED_CLOUD_SCOPE_PREFIX}${requester.requestId}`
          || !this.#managedTargetLive(parent, request.agent)) return true;
      } else if (requester.kind === "parent_task") {
        const parent = this.#tracked.get(requester.requestId);
        if (!parent || parent.final !== null || parent.retired || this.#revoked(parent)) return true;
      }
      if (request.source.mcpEntry) {
        this.#entryKnowledge(request);
        const entry = this.#mcpEntries.getById(request.source.mcpEntry.entryId);
        if (!entry || !this.mcpEntryUsable(entry, request.userId).ok
          || (this.#mcpEntries.isGuest(request.userId) && (!entry.anonymousExecution || entry.audience !== "public"))) return true;
      }
      const loop=this.#store.loops().byRequest(tracked.requestId);
      return (loop !== null && !(this.#loopLeaseGuard?.() ?? true)) || loop?.status === "stopping" || request.revokedAt !== null || !this.#scheduledAuthorityLive(request)
        || (request.source.a2aAccess === "full" && this.#a2aGrantOf(request.userId, request.agent.agentId, request.source.connectionScope)?.full !== true) || (request.source.provider === "digital_twin" && !this.#twinAuthorityLive(request)) || (request.source.provider === "workbench" && delegation !== null
        && (consultPolicyOf(delegation) !== null ? this.#consentRevision(request, delegation) === null
          : this.#isWorkbenchShareLive !== undefined && !this.#isWorkbenchShareLive(request, delegation)));
    } catch { return true; }
  }
  #resolveTwinGroup(twin:NonNullable<PersonalRequestSource["digitalTwin"]>):import("./digital-twin/model.ts").TwinGroup | undefined {
    const owner=twin.identity.ownerAccountId;
    return twin.version===2 && twin.twinId ? this.#store.twinInstances().listGroups(owner,twin.twinId).find(group=>group.id===twin.groupId) : this.#store.digitalTwins().listGroups(owner).find(group=>group.id===twin.groupId);
  }
  #twinAuthorityLive(request: PersonalAdmittedRequest): boolean {
    try {
      const twin = request.source.digitalTwin;
      if (!twin || (twin.version!==undefined && twin.version!==2) || (twin.version===undefined && twin.twinId!==undefined) || (twin.version===2 && !twin.twinId) || request.revokedAt !== null || request.agent.ownerAccountId !== twin.identity.ownerAccountId || request.agent.agentId !== twin.agentId || !this.#isUserEnabled(twin.identity.ownerAccountId)) return false;
      const owner=twin.identity.ownerAccountId,store=this.#store.digitalTwins();
      if(twin.version===undefined && !store.legacyAuthorityOwned(owner,request.requestId,twin.groupId))return false;
      if(twin.version===2 && !twin.twinId)return false;
      const config = twin.version===2 ? this.#store.twinInstances().get(owner,twin.twinId!) : store.getConfig(owner);
      const group = twin.version===2 ? this.#store.twinInstances().listGroups(owner,twin.twinId!).find(item=>item.id===twin.groupId) : store.listGroups(owner).find(item => item.id === twin.groupId);
      if(twin.triggerReason==='content_monitor'){
        if(!group?.monitorEnabled||group.monitorAction!==twin.monitorAction||!twin.evaluationId)return false;
        const evaluation=this.#store.twinMonitorStore().get(twin.evaluationId);
        if(!evaluation||evaluation.state!=='queued'||evaluation.taskId!==request.requestId||evaluation.twinId!==twin.twinId||evaluation.groupId!==twin.groupId||evaluation.groupRevision!==twin.groupRevision||evaluation.monitorAction!==twin.monitorAction)return false;
      }
      if(config && 'archivedAt' in config && config.archivedAt!==null)return false;
      if(twin.knowledge!==undefined){
        if(twin.version!==2||!config||!('knowledge' in config)||!group||this.#execution===null)return false;
        const snapshot=normalizeTwinKnowledgeSnapshot(twin.knowledge), proof=this.#twinKnowledgeSyncProof.get(request.requestId);
        if(!proof || !twinKnowledgeSnapshotsEqual(snapshot,proof))return false;
        const load=this.#execution.loadAgent??loadTenantAgentDefinition;
        const definition=load(this.#execution.paths,{ownerAccountId:owner,agentId:request.agent.agentId,revision:0});
        if(!definition?.enabled||definition.kind!=="local"||definition.revision!==request.agent.revision)return false;
        const selection=(config as {knowledge:import("./digital-twin/model.ts").TwinKnowledgeSelection}).knowledge;
        const resolved=resolveTwinKnowledgeSelection(definition.knowloomKbs,selection,group.shareScope.knowledge);
        if(snapshot.selectionMode!==selection.mode||JSON.stringify(snapshot.selectedRefs)!==JSON.stringify(resolved.selectedRefs)
          ||JSON.stringify(snapshot.effectiveRefs)!==JSON.stringify(resolved.effectiveRefs))return false;
      }
      return config?.enabled === true && config.revision === twin.configRevision && config.agentId === twin.agentId && JSON.stringify(config.identity) === JSON.stringify(twin.identity)
        && group?.enabled === true && group.conversationId === request.source.conversationId && group.revision === twin.groupRevision && group.replyMode === twin.replyMode && JSON.stringify(group.identity) === JSON.stringify(twin.identity)
        && this.#twinHostAllowed(twin.identity.ownerAccountId, group, this.#target(twin.identity.ownerAccountId)) && group.shareScope.fingerprint === twin.scopeFingerprint && (this.#twinHost ? this.#twinHost.resourcesCurrent(twin.identity.ownerAccountId, group) : !group.shareScope.plugins.length && !group.shareScope.mcp.length && !group.shareScope.skills.items.length && !group.shareScope.confirmations.length) && this.#resolveAgent(twin.identity.ownerAccountId, request.agent) !== null
        && this.#twinIdentityLive(twin.identity);
    } catch { return false; }
  }
  #twinIdentityLive(identity: import("./digital-twin/model.ts").TwinIdentity): boolean {
    try {
      if (!this.#isUserEnabled(identity.ownerAccountId)) return false;
      dwsSlotForIdentity(this.#store, identity);
      return true;
    } catch { return false; }
  }
  /**
   * The publisher's KB grant an admitted entry task may use. Only the exact entry binding that submitted the task
   * is accepted; any withdrawal, revision or fingerprint drift fails the dispatch instead of falling back to the caller.
   */
  #entryKnowledge(request: PersonalAdmittedRequest): { ownerAccountId: string; kbIds: readonly string[] } | null {
    const declared = request.source.mcpEntry;
    if (declared === undefined) return null;
    const entry = this.#mcpEntries.getById(declared.entryId);
    if (entry === null || !entry.enabled || entry.ownerAccountId !== declared.ownerAccountId
      || entry.ownerAccountId !== request.agent.ownerAccountId || entry.agentId !== request.agent.agentId
      || entry.agentRevision !== request.agent.revision || entry.revision !== declared.revision
      || entry.fingerprint !== declared.fingerprint) {
      throw new Error("personal_shared_scope_required");
    }
    return { ownerAccountId: entry.ownerAccountId, kbIds: entry.knowledge };
  }

  /** Revoke everything the parent minted for the run's scoped Runtime access: the knowledge lease and the MCP mount grant. */
  async #closeScoped(tracked: Tracked): Promise<void> {
    await Promise.all([this.#closeKnowledge(tracked), this.#closeMcp(tracked)]);
  }
  #closeMcp(tracked: Tracked): Promise<void> {
    const lease = tracked.mcp;
    // A task that ends settles every held confirmation as expired before the grant goes away.
    this.#mcpApprovals.expireTask(tracked.requestId);
    if (!lease) return Promise.resolve();
    return tracked.mcpClosing ??= (async () => {
      try { await lease.close(); }
      catch { this.#note(tracked, "mcp.cleanup_failed", "MCP 服务挂载清理未完成", undefined, "warn"); }
    })();
  }
  #closeKnowledge(tracked: Tracked): Promise<void> {
    const lease = tracked.knowledge;
    if (!lease) return Promise.resolve();
    // close revokes synchronously before cleanup awaits. Cleanup failure must not
    // prevent executor cancellation or leave the task's terminal state unwritten.
    return tracked.knowledgeClosing ??= (async () => {
      try { await lease.close(); }
      catch { this.#note(tracked, "knowledge.cleanup_failed", "知识库任务接入清理未完成", undefined, "warn"); }
    })();
  }
  /**
   * "close" mode: the task parked on a question and its execution round ends here. The executor drops its run record WITHOUT
   * cancelling the Runtime run, the round's admission ends, and the slot moves bound -> cleanup_pending -> closed through the
   * owner-only path. The proof of quiescence is the executor's settled-parked result plus the confirmed release
   * (`roundQuiescent`), not `runtimeClosureProven`. Per-round fields are reset; the Runtime run id, round counter, replies, input,
   * question fields and the knowledge/MCP leases stay (they are released only when the task ends).
   * "legacy": nothing changes (the record stays in the executor, the slot stays bound).
   * "lost": the release was confirmed but the slot could not be closed (an open provider process intent); the task must end.
   */
  /** One info note per task: why a park fell back to the legacy wait shape. */
  #noteParkLegacy(tracked: Tracked, title: string, detail: Record<string, unknown>): void {
    if (tracked.parkLegacyNoted === true) return;
    tracked.parkLegacyNoted = true;
    this.#note(tracked, "park.legacy_fallback", title, detail, "info");
  }
  async #closeParkedRound(tracked: Tracked): Promise<"closed" | "legacy" | "lost"> {
    const link = tracked.ownerLink, runRef = tracked.runRef;
    if (this.#inProcess !== null || tracked.parkMode !== "close" || link?.releaseParkedRun === undefined || runRef === null || tracked.runtimeRunId === null) {
      const why = this.#inProcess !== null ? "in-process execution" : tracked.parkMode !== "close" ? "the executor link has no park support" : link?.releaseParkedRun === undefined ? "the executor link cannot release parked runs" : "the run is not registered";
      this.#noteParkLegacy(tracked, `等待沿用原有方式：${why}`, { reason: why });
      return "legacy";
    }
    // Decide closability BEFORE anything irreversible (the release, the fence): a round that cannot close waits the old way.
    let closable = false;
    try { closable = this.#store.runtimeRoundClosable(tracked.claim); } catch { closable = false; }
    if (!closable) { this.#note(tracked, "park.round_kept", "本次等待沿用原有方式：仍有未结束的进程", undefined, "info"); tracked.parkLegacyNoted = true; return "legacy"; }
    try { await link.releaseParkedRun(runRef); }
    catch (error) {
      // Not released (run_not_parked, link trouble): the executor still holds the record, so this park stays on the legacy shape.
      this.#noteFailure(tracked, "park.release_failed", "执行服务未能释放已挂起的运行记录，沿用原有等待方式", error, "warn");
      tracked.parkLegacyNoted = true;
      return "legacy";
    }
    tracked.roundQuiescent = true;
    this.#byRunRef.delete(runRef);
    if (tracked.ref !== null) { this.#runs!.end(tracked.ref); tracked.ref = null; }
    tracked.parkRunRef = runRef;
    const wasBound = tracked.bound;
    // Reset the round: the next one starts from a clean slate (its claim and fresh connection come with the reply).
    tracked.runRef = null; tracked.dispatching = null; tracked.bound = false; tracked.hook = null;
    tracked.executionAttempted = false; tracked.runtimeClosureProven = false; delete tracked.pluginPreparation;
    const claim = tracked.claim;
    tracked.roundClosed = true;
    try {
      this.#store.fenceRuntimeConsumers(claim);
      if (this.#store.runtimeClaimPhase(claim) !== "closed") {
        if (tracked.roundQuiescent !== true) throw new Error("round_not_quiescent");
        // Bound rounds acknowledge the closure; a round that never reached bind was never started and is simply cancelled.
        if (wasBound) this.#store.acknowledgeRuntimeClosed(claim); else this.#store.cancelReservedRuntime(claim);
      }
    } catch (error) {
      this.#noteFailure(tracked, "park.close_failed", "挂起轮次的运行槽位未能关闭", error, "error");
      return "lost";
    }
    this.#note(tracked, "park.round_closed", "等待回复：本轮执行已结束，运行槽位已关闭（回复后开始新一轮）", { run_id: tracked.runtimeRunId, round: tracked.runRound }, "info");
    return "closed";
  }

  /**
   * C1b: the durable record of a park whose round was just closed. Everything a process that did not create the park needs to read,
   * answer or end it; nothing secret (see park-store.ts). `scopeHeld` marks the state that lives in this process's memory only.
   */
  /**
   * The Runtime-visible names of the scopes this task holds, for the park record; empty when nothing is held or when a held scope carries a
   * random name (a re-preparation could not reproduce it). Derived names only, never a URL or bearer.
   */
  #heldScopeNames(tracked: Tracked): string[] {
    const names: string[] = [];
    if (tracked.knowledge !== undefined) {
      if (tracked.knowledge.grant.serverId !== stableScopeServerId(tracked.requestId)) return [];
      names.push(tracked.knowledge.grant.serverId);
    }
    if (tracked.mcp !== undefined) {
      if (tracked.mcp.grant.mount !== stableMountKey(tracked.requestId)) return [];
      names.push(mcpMountServerName(tracked.mcp.grant));
    }
    return names;
  }
  #persistPark(tracked: Tracked, question: string, interaction: QuestionEventInteraction | null): void {
    const userId = principalAccountId(tracked.authority);
    if (tracked.input === null || tracked.runtimeRunId === null || tracked.parkRunRef === null) throw new Error("park_state_incomplete");
    const assignment = this.#store.authoritativeRequest(userId, tracked.requestId).runtimeAssignment;
    const parkedAt = Date.now();
    this.#store.parks().put({
      requestId: tracked.requestId, userId, runtimeRunId: tracked.runtimeRunId, executionRunId: assignment?.executionRunId ?? null,
      runRef: tracked.parkRunRef, baseCorrelationId: tracked.correlationId, executorDedicated: tracked.target?.dedicated === true, sessionKey: tracked.sessionKey,
      slotGeneration: assignment?.processGeneration ?? 1, question, interaction: interaction === null ? null : { token: interaction.token, choices: [...interaction.choices] },
      questionRound: tracked.runRound, questionSeq: null, replies: tracked.replies, runRound: tracked.runRound, maxWallSeconds: tracked.maxWallSeconds,
      deadlineCapAt: tracked.deadlineCapAt, parkedAt, expiresAt: parkExpiry(parkedAt, tracked.deadlineCapAt),
      scopeHeld: tracked.knowledge !== undefined || tracked.mcp !== undefined, scopeNames: this.#heldScopeNames(tracked), rehearsal: this.#rehearsal, rehearsalWrite: tracked.rehearsalWrite,
      frozenInput: freezeContinuationInput(tracked.input),
    });
  }
  /**
   * C1b: the tracker of a task whose park this process did not create (the record is the only thing that remembers it).
   * "end": just enough to finish the task (expiry, cancel); no authorization, because ending is always allowed.
   * "reply": re-authorizes exactly like an admission (mode, revocation, account, parent task, schedule and twin authority, executor
   * target) and rebuilds the host-side state a round needs from the stored request, the current Agent definition and the record.
   * What is frozen (the Runtime-visible input subset, the question, counters, deadlines) comes from the record; what is re-derived live
   * (private model routes, self context, shared plugin layer, group skill install) is never stored. Throws a control error
   * (CONFLICT: refused, UNAVAILABLE: not ready yet) leaving the record untouched; `lost` names a stable reason when the record says the
   * run can no longer continue. The tracker is registered only when it is usable.
   */
  #adoptPark(userId: string, request: PersonalAdmittedRequest, park: ParkRecord, mode: "reply" | "end"): { tracked: Tracked; lost: "park_scope_lost" | "park_continuation_lost" | null } {
    const requester = requesterFromStored(this.#store, userId, request.requestId);
    const installationRef = request.source.ingressContext?.installation ?? installationOfSource(request.source);
    const authority: RunAuthority = { ...authorityForAccount(userId), ...(requester === undefined ? {} : { requester }) };
    const target = this.#target(userId);
    const tracked = this.#newTracked({ request, authority, claim: Object.freeze({}) as PersonalRuntimeClaim, correlationId: park.baseCorrelationId,
      target: target === "required" ? null : target, installationRef, sessionKey: park.sessionKey, deadlineCapAt: park.deadlineCapAt, rehearsalWrite: park.rehearsalWrite });
    tracked.detachedClaim = true;
    tracked.runtimeRunId = park.runtimeRunId; tracked.parkMode = "close"; tracked.roundClosed = true; tracked.roundQuiescent = true; tracked.parkRunRef = park.runRef;
    tracked.runRound = park.runRound; tracked.replies = park.replies; tracked.maxWallSeconds = park.maxWallSeconds;
    tracked.waitingForInput = true; tracked.question = park.question; tracked.questionInteraction = park.interaction === null ? null : { token: park.interaction.token, choices: [...park.interaction.choices] };
    tracked.input = thawContinuationInput(park.frozenInput);
    if (park.authority !== undefined) { tracked.waitingForInput = false; tracked.question = null; tracked.questionInteraction = null; tracked.authorityPark = park.authority; tracked.authorityMode = "wait"; }
    try { tracked.teamEnvelope = parseTeamContext(request.teamContext); } catch { if (mode === "reply") fail("CONFLICT"); }
    if (request.source.ingressContext !== undefined) { try { tracked.ingressContext = installationRunContextSchema.parse(request.source.ingressContext); } catch { if (mode === "reply") fail("CONFLICT"); } }
    let lost: "park_scope_lost" | "park_continuation_lost" | null = null;
    if (mode === "reply") {
      if (park.rehearsal !== this.#rehearsal || this.#revoked(tracked) || !this.#scheduledAuthorityLive(request)
        || (request.source.provider === "digital_twin" && !this.#twinAuthorityLive(request))) fail("CONFLICT");
      if (target === null || target === "required") fail("UNAVAILABLE");
      // Round state that lives in this process's memory only (knowledge scope listener, MCP mount grant) is gone with the old process. A park
      // that recorded the scoped server names can re-prepare them under CURRENT authority (below); an older record cannot.
      if (park.scopeHeld && (park.scopeNames ?? []).length === 0) lost = "park_scope_lost";
      // The Runtime run lives in the executor the task was parked on; another executor cannot continue it.
      else if (target.dedicated !== park.executorDedicated) lost = "park_continuation_lost";
      if (lost === null) {
        this.#restoreRoundsFromLog(tracked, park);
        const execution = this.#execution!;
        // The Agent must still exist and be runnable. Its revision may have moved while the question waited (an edit, or the run's own
        // update_config): the Runtime run replays the instructions it was created with, so only the self context is pinned back to the admitted revision.
        const current = (execution.loadAgent ?? loadTenantAgentDefinition)(execution.paths, { ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId, revision: 0 });
        if (current === null || !current.enabled || current.kind !== "local") fail("CONFLICT");
        try {
          const { built, delegation } = this.#buildAgentRun(tracked, userId, request, "", undefined, false, { ...request.agent, revision: current.revision });
          this.#adoptBuilt(tracked, request, built, delegation);
          if (tracked.self !== null) tracked.self.revision = request.agent.revision;
          tracked.sharedPlugins = this.#sharedPluginLayer(tracked, request);
          this.#refreshSelfOperations(tracked, request);
          this.#adoptGroupSkillInstall(tracked, request);
          if (park.scopeHeld) {
            // What the run held is what the continuation re-prepares, resolved by the SAME function the first start used, from the CURRENT Agent.
            // Nothing is added: a scope the run did not freeze cannot join it. An empty re-selection means no grant is sent and the host refuses.
            const names = park.scopeNames ?? [];
            const held = { knowledge: names.some(name => name.startsWith("knowloom-scope-")), mcp: names.some(name => name.startsWith("mcp-mount-")) };
            const selection = this.#runScopeSelection(request, built, delegation) ?? { knowloomKbs: built.input.knowloomKbs ?? [], mcpServers: built.input.mcpServers ?? [] };
            tracked.input = { ...tracked.input, knowloomKbs: held.knowledge ? [...selection.knowloomKbs] : [], mcpServers: held.mcp ? [...selection.mcpServers] : [] };
            tracked.reprepareScopes = held;
          }
        } catch (error) { if (error instanceof PersonalControlError) throw error; return fail("CONFLICT"); }
      }
    }
    this.#tracked.set(tracked.requestId, tracked);
    this.#byClient.set(tracked.clientRequestId, tracked);
    this.#rememberCorrelation(tracked.requestId, tracked.correlationId);
    this.#note(tracked, "park.rehydrated", mode === "reply" ? "等待回复的任务已在新进程中接续" : "等待回复的任务已在新进程中接管", { run_id: park.runtimeRunId, round: park.runRound, ...(lost === null ? {} : { lost }) }, lost === null ? "info" : "warn");
    return { tracked, lost };
  }
  /**
   * Restores what only the run-event log remembers: the round counter (a new round's events are deduplicated by round, so it must continue
   * past the last logged one) and the output ids already shown (the Runtime replays earlier turns on a continuation). A task whose log
   * already ended is refused: its record is stale.
   */
  #restoreRoundsFromLog(tracked: Tracked, park: ParkRecord): void {
    const shown = new Set<string>();
    let round = park.runRound;
    let question: QuestionEventInteraction | null | undefined;
    for (let after = 0, guard = 0; guard < 200; guard += 1) {
      const page = this.#runEventLog.readPage(tracked.requestId, after, 1000);
      if (page.expired) break;
      for (const logged of page.events) {
        const event = logged.event;
        if (event.kind === "terminal") fail("CONFLICT");
        if (logged.source.runRound > round) round = logged.source.runRound;
        if (event.kind.startsWith("body.")) { const id = (event as { outputId?: unknown }).outputId; if (typeof id === "string") shown.add(id); }
        if (event.kind === "question") question = (event as { interaction?: QuestionEventInteraction }).interaction ?? null;
      }
      if (page.next === null) break;
      after = page.next;
    }
    // The click token must be the one of the latest question the log shows (the log is what the card was issued from).
    if (question !== undefined && park.interaction !== null && question?.token !== park.interaction.token) fail("CONFLICT");
    tracked.runRound = round;
    tracked.outputsThisRound = shown;
  }
  /** Ends a parked task: cancels its Runtime run by id (unconfirmed is traced, never blocking), then finishes it through the one finish path. */
  async #endParked(tracked: Tracked, final: Final, reason: string): Promise<void> {
    if (tracked.final === null && !tracked.retired) await this.#cancelParkedRun(tracked);
    await this.#finish(tracked, final, reason);
  }
  async #endExpiredPark(request: PersonalAdmittedRequest, park: ParkRecord): Promise<void> {
    try {
      const tracked = this.#tracked.get(park.requestId) ?? this.#adoptPark(park.userId, request, park, "end").tracked;
      if (tracked.finishing !== null) { await tracked.finishing; return; }
      await this.#endParked(tracked, "failed", "question_expired");
    } catch { /* the next sweep tries again */ }
  }
  // ---- Step 3: approval / account parks (a Runtime `waiting_personal_authority` call; the run waits, nothing holds) ----------------

  /**
   * The durable record of a park on an approval or an account, written after the round was closed. The approval (or the account need) it
   * waits on is looked up by the Runtime's call id; the record carries ids only. Throws when the wait cannot be made durable.
   */
  #persistAuthorityPark(tracked: Tracked, wait: { callId: string; revision: number; waitRef: string; reason: "approval" | "account"; denied?: string | undefined }): ParkAuthority {
    const userId = principalAccountId(tracked.authority);
    if (tracked.input === null || tracked.runtimeRunId === null || tracked.parkRunRef === null) throw new Error("park_state_incomplete");
    const assignment = this.#store.authoritativeRequest(userId, tracked.requestId).runtimeAssignment;
    let operationId: string | null = null, approvalId: string | null = null, provider: string | null = null;
    if (wait.reason === "approval") {
      const operation = this.#store.operationForCall(userId, tracked.requestId, wait.callId);
      const approval = operation === null ? null : this.#store.approvalForOperation(userId, tracked.requestId, operation.operationId);
      // A park that merely records a refused resume (about to be denied) may find the approval rejected, expired or cleared; any other must be live.
      if (wait.denied === undefined && (operation === null || approval === null || (approval.state !== "pending" && approval.state !== "approved"))) throw new Error("park_approval_missing");
      operationId = operation?.operationId ?? null; approvalId = approval?.approvalId ?? null;
    } else {
      const request = this.#store.readRequest(userId, tracked.requestId), accounts = this.#store.accounts(userId);
      provider = request.accountPins.find(pin => { const a = accounts.find(item => item.provider === pin.provider); return pin.generation === null || a === undefined || a.state !== "connected" || a.generation !== pin.generation; })?.provider ?? null;
    }
    const authority: ParkAuthority = { kind: wait.reason, callId: wait.callId, waitRevision: wait.revision, waitRef: wait.waitRef, operationId, approvalId, provider };
    const parkedAt = Date.now();
    this.#store.parks().put({
      requestId: tracked.requestId, userId, runtimeRunId: tracked.runtimeRunId, executionRunId: assignment?.executionRunId ?? null,
      runRef: tracked.parkRunRef, baseCorrelationId: tracked.correlationId, executorDedicated: tracked.target?.dedicated === true, sessionKey: tracked.sessionKey,
      slotGeneration: assignment?.processGeneration ?? 1, question: "", interaction: null, questionRound: tracked.runRound, questionSeq: null, replies: tracked.replies,
      runRound: tracked.runRound, maxWallSeconds: tracked.maxWallSeconds, deadlineCapAt: tracked.deadlineCapAt, parkedAt, expiresAt: parkExpiry(parkedAt, tracked.deadlineCapAt),
      scopeHeld: tracked.knowledge !== undefined || tracked.mcp !== undefined, scopeNames: this.#heldScopeNames(tracked), rehearsal: this.#rehearsal, rehearsalWrite: tracked.rehearsalWrite,
      frozenInput: freezeContinuationInput(tracked.input), authority,
    });
    return authority;
  }

  /**
   * Why the host port refused a resume, as a stable code for the model-facing denial. The Runtime reports only that authority was missing,
   * so the reason is re-derived from the store: a revoked request, a rejected or expired approval, otherwise a changed authority.
   */
  #denyReason(tracked: Tracked, park: ParkRecord): string {
    const userId = principalAccountId(tracked.authority);
    try {
      if (this.#revoked(tracked)) return "authority_revoked";
      const approval = this.#store.listApprovals(userId, tracked.requestId, 100).find(item => item.approvalId === park.authority?.approvalId);
      if (approval?.state === "rejected") return "approval_rejected";
      if (approval !== undefined && approval.expiresAt <= Date.now()) return "approval_expired";
    } catch { /* fall through */ }
    return "authority_changed";
  }

  /** Deterministic per park record (so a replayed decision or a retried dispatch replays in the Runtime) and different per re-park. */
  #authorityRequestId(kind: "res" | "can", park: ParkRecord): string {
    const a = park.authority!;
    return `${kind}-${createHash("sha256").update(JSON.stringify([park.requestId, a.callId, a.waitRevision, park.replies, kind])).digest("hex").slice(0, 40)}`;
  }

  /** Everything that can refuse a continuation, before any state changes (same rule as a reply). */
  #assertAuthorityContinuable(tracked: Tracked): void {
    const link = tracked.ownerLink ?? tracked.target?.link() ?? null;
    if (link === null || !link.isLive()) fail("UNAVAILABLE");
  }

  /**
   * Opens the next round of a parked task with an instruction for its parked call: the continuation dispatch carries it and the Runtime
   * re-runs the host port's `pre` / `post` before the call executes (resume), or settles the call as denied (deny_call). The park record
   * goes in the same synchronous step that reserves the next slot generation, so a second decision finds neither record nor parked tracker.
   */
  #startAuthorityContinuation(userId: string, tracked: Tracked, park: ParkRecord, op: "resume" | "deny_call", code: string): void {
    const a = park.authority!;
    this.#assertAuthorityContinuable(tracked);
    const nextClaim = this.#store.reserveRuntimeStart(userId, tracked.requestId, this.#store.readRequest(userId, tracked.requestId).revision);
    try { this.#store.parks().remove(tracked.requestId); } catch { /* the sweep or the finish removes it */ }
    tracked.replies += 1;
    delete tracked.authorityPark;
    tracked.authorityKeepCall = a.callId;
    tracked.authorityNext = op === "resume"
      ? { op, callId: a.callId, expectedWaitRevision: a.waitRevision, resumeId: this.#authorityRequestId("res", park) }
      : { op, callId: a.callId, expectedWaitRevision: a.waitRevision, cancelId: this.#authorityRequestId("can", park), code };
    tracked.claim = nextClaim; tracked.connection = {}; tracked.roundClosed = false; tracked.roundQuiescent = false; delete tracked.detachedClaim;
    tracked.deadlineAt = tracked.maxWallSeconds === null ? null : Date.now() + tracked.maxWallSeconds * 1000;
    if (tracked.deadlineCapAt !== null) tracked.deadlineAt = Math.min(tracked.deadlineAt ?? Infinity, tracked.deadlineCapAt);
    this.#note(tracked, op === "resume" ? "task.authority_resume" : "task.authority_denied", op === "resume" ? "继续被暂停的操作（再次检查授权后执行）" : "这一步已取消，运行继续", { call: a.callId, kind: a.kind, ...(op === "resume" ? {} : { code }) }, op === "resume" ? "info" : "warn");
    try { this.#agentCalls?.onChildResumed(tracked.requestId); } catch { /* observation only */ }
    const { attachments: _images, files: _files, ...base } = tracked.input!;
    this.#scheduleExecution(tracked, { ...base, correlationId: `${base.correlationId}:reply:${tracked.replies}`, message: "", allowQuestionReply: true });
  }

  /** The tracker that can continue a park on this process: the live one when it holds the closed round, else one rebuilt from the record. */
  #authorityTracker(userId: string, request: PersonalAdmittedRequest, park: ParkRecord, state: { ended: Promise<void> | null }): Tracked | null {
    const live = this.#tracked.get(request.requestId);
    if (live !== undefined) return live;
    const adopted = this.#adoptPark(userId, request, park, "reply");
    if (adopted.lost !== null) {
      this.#note(adopted.tracked, "park.unrecoverable", "等待中的任务无法继续", { reason: adopted.lost }, "error");
      state.ended = this.#endParked(adopted.tracked, "failed", adopted.lost);
      return null;
    }
    return adopted.tracked;
  }

  /** Whether a decision for this task belongs to the park path: no round is open and a record of kind approval / account says what waits. */
  #parkedAuthority(taskId: string, kind: "approval" | "account"): ParkRecord | null {
    const live = this.#tracked.get(taskId);
    if (live !== undefined && !(live.authorityPark !== undefined && live.roundClosed)) return null;
    const park = this.#parkOf(taskId);
    return park?.authority?.kind === kind ? park : null;
  }

  #decideParkedApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject", park: ParkRecord, state: { ended: Promise<void> | null }): PersonalTaskView {
    const request = this.#store.readRequest(userId, taskId);
    this.#sameMode(request);
    if (this.#execution === null) return fail("UNAVAILABLE");
    if (park.authority?.approvalId !== approvalId) fail("CONFLICT");
    if (request.revokedAt !== null || !this.#isUserEnabled(userId)) fail("CONFLICT");
    if (park.expiresAt <= Date.now()) { void this.#expireAuthorityPark(request, park); fail("CONFLICT"); }
    const tracked = this.#authorityTracker(userId, request, park, state);
    if (tracked === null) return this.#view(userId, taskId);
    this.#assertAuthorityContinuable(tracked);
    // Validated exactly like a live decision (owner, revision CAS, expiry, live request, same account and action grant); a replay of the
    // same decision (the continuation could not start before) is accepted, and its Runtime request id is the same.
    const row = this.#store.listApprovals(userId, taskId, 100).find(item => item.approvalId === approvalId);
    if (row === undefined) return fail("NOT_FOUND");
    if (decision === "approve") {
      if (row.state === "pending") this.#store.approve(userId, taskId, approvalId, expectedRevision, undefined, true);
      else if (row.state !== "approved") fail("CONFLICT");
    } else if (row.state === "pending") this.#store.rejectApproval(userId, taskId, approvalId, expectedRevision);
    else if (row.state !== "rejected") fail("CONFLICT");
    this.#note({ userId, requestId: taskId }, `approval.${decision === "approve" ? "approved" : "rejected"}`, decision === "approve" ? "你批准了一项操作" : "你拒绝了一项操作", { approval: approvalId }, decision === "approve" ? "info" : "warn");
    this.#startAuthorityContinuation(userId, tracked, park, decision === "approve" ? "resume" : "deny_call", "approval_rejected");
    return this.#view(userId, taskId);
  }

  /**
   * The wait outlived its window: the call is denied (the model is told and the run goes on) and the person is told through the trace; when the
   * run cannot be continued (executor gone, authority changed) the task ends with a stable reason instead. Never executes anything.
   */
  async #expireAuthorityPark(request: PersonalAdmittedRequest, park: ParkRecord, withdrawn = false): Promise<void> {
    const kind = park.authority?.kind ?? "approval";
    // `withdrawn`: the pending approval was cleared while the call was parked (the account was disconnected or re-validated): nothing can decide it any more.
    const reason = withdrawn ? "authority_changed" : kind === "approval" ? "approval_expired" : "account_wait_expired";
    try {
      const state: { ended: Promise<void> | null } = { ended: null };
      const live = this.#tracked.get(park.requestId);
      if (live?.finishing != null) { await live.finishing; return; }
      const tracked = this.#authorityTracker(park.userId, request, park, state);
      if (tracked === null) { await state.ended; return; }
      this.#note(tracked, "task.authority_expired", withdrawn ? "等待确认的操作已失效（工作账号已断开或重新验证），已取消这一步" : `${kind === "approval" ? "审批" : "账号连接"}在 ${PARK_TTL_HOURS} 小时内没有处理，已取消这一步`, { reason }, "warn");
      this.#startAuthorityContinuation(park.userId, tracked, park, "deny_call", reason);
    } catch {
      try {
        const tracked = this.#tracked.get(park.requestId) ?? this.#adoptPark(park.userId, request, park, "end").tracked;
        if (tracked.finishing !== null) { await tracked.finishing; return; }
        await this.#endParked(tracked, "failed", reason);
      } catch { /* the next sweep tries again */ }
    }
  }

  /** Whether the approval a parked call waits on no longer exists (cleared by an account change). An unreadable store is not a withdrawal. */
  #approvalWithdrawn(park: ParkRecord): boolean {
    try { return !this.#store.listApprovals(park.userId, park.requestId, 100).some(item => item.approvalId === park.authority?.approvalId); } catch { return false; }
  }

  /** Whether the task is durably parked on a question (it is waiting for its owner, not lost). */
  /** A run of this process still executing: a late scheduler takeover must not recover its loop cycle as uncertain. */
  hasLiveRun(requestId: string): boolean { const run = this.#tracked.get(requestId); return run !== undefined && run.final === null && !run.retired; }
  hasParkedTask(requestId: string): boolean { return this.#tracked.get(requestId)?.roundClosed === true || this.#parkOf(requestId) !== null; }

  /**
   * C1d: ends every parked task whose wait is over (its `expiresAt` passed) or whose request was revoked without the owner's cancel
   * reaching it. Runs from the service's periodic pass; serialized, bounded and safe at shutdown. A task a reply is already running
   * (no record any more) is not touched.
   */
  sweepParks(now: number = Date.now()): Promise<number> {
    if (this.#parkSweep !== null) return this.#parkSweep;
    if (this.#shutdownStarted || this.#execution === null) return Promise.resolve(0);
    const work = (async (): Promise<number> => {
      let ended = 0;
      let records: ParkRecord[];
      try { records = this.#store.parks().list(1_000); } catch { return 0; }
      for (const park of records) {
        if (this.#shutdownStarted) break;
        try {
          const live = this.#tracked.get(park.requestId);
          if (live !== undefined && (live.finishing !== null || !live.roundClosed)) continue;
          let request: PersonalAdmittedRequest;
          try { request = this.#store.readRequest(park.userId, park.requestId); }
          catch (error) { if (error instanceof PersonalControlError && error.code === "NOT_FOUND") this.#store.parks().remove(park.requestId); continue; }
          const revoked = request.revokedAt !== null;
          // A pending approval is deleted when its account is disconnected or re-validated: end the parked call now (deny path), not at the TTL.
          if (!revoked && park.expiresAt > now && park.authority?.kind === "approval" && this.#approvalWithdrawn(park)) { await this.#expireAuthorityPark(request, park, true); ended += 1; continue; }
          if (!revoked && park.expiresAt > now) continue;
          if (!revoked && park.authority !== undefined) { await this.#expireAuthorityPark(request, park); ended += 1; continue; }
          const tracked = live ?? this.#adoptPark(park.userId, request, park, "end").tracked;
          await this.#endParked(tracked, revoked ? "cancelled" : "failed", revoked ? "owner_cancelled" : "question_expired");
          ended += 1;
        } catch { /* a record that cannot be ended now is retried on the next pass */ }
      }
      return ended;
    })();
    this.#parkSweep = work;
    void work.finally(() => { if (this.#parkSweep === work) this.#parkSweep = null; }).catch(() => {});
    return work;
  }
  /**
   * Ends what time or the request decided for the owner's Changes: a pending Change past its expiry becomes `expired` (nothing is applied),
   * one whose run's request is gone or was revoked is expired too (it can no longer be decided), and ended ones past their retention go.
   * In memory and cheap; runs at start and from the periodic pass.
   */
  /** Tells `observer` when an owner's Change enters `pending` or leaves it (any state after `pending`). Ids and states only; never throws into a decision. */
  observeChanges(observer: ((userId: string, changeId: string, state: SelfApprovalState) => void) | null): void { this.#selfApprovals.observe(observer); }

  sweepChanges(now: number = Date.now()): number {
    const expired = this.#selfApprovals.sweep(now);
    for (const { userId, requestId } of this.#selfApprovals.pendingRuns()) {
      try { if (this.#store.readRequest(userId, requestId).revokedAt !== null) this.#selfApprovals.expireTask(requestId); }
      catch (error) { if (error instanceof PersonalControlError && error.code === "NOT_FOUND") this.#selfApprovals.expireTask(requestId); }
      // A Change the sweep ended is no longer waiting: the call parked on it is told so (it polls the record's own expiry too).
      this.#settleEndedChangeHolds(requestId);
    }
    return expired;
  }
  /** The live park record of a task, or null (also when the record store is unreadable: a read never fails the caller). */
  #parkOf(requestId: string): ParkRecord | null {
    try { return this.#store.parks().get(requestId); } catch { return null; }
  }

  /** Cancels, by Runtime run id, a run whose round is closed. Unconfirmed cancellation never keeps the task alive; the trace says so. */
  async #cancelParkedRun(tracked: Tracked): Promise<void> {
    const link = tracked.ownerLink ?? tracked.target?.link() ?? null, runId = tracked.runtimeRunId;
    if (runId === null) return;
    if (link?.cancelParkedRun === undefined) { this.#note(tracked, "park.cancel_unconfirmed", "无法确认取消挂起的运行：Runtime 运行可能仍在等待", { reason: "unsupported" }, "warn"); return; }
    try { await link.cancelParkedRun(runId); this.#note(tracked, "park.cancelled", "已取消挂起的运行", { run_id: runId }, "warn"); }
    catch (error) { this.#noteFailure(tracked, "park.cancel_unconfirmed", "无法确认取消挂起的运行：Runtime 运行可能仍在等待", error, "warn"); }
  }

  async #cancelRun(tracked: Tracked): Promise<void> {
    await this.#closeScoped(tracked);
    try {
      if (this.#inProcess !== null) {
        if (tracked.runtimeRunId === null) return;
        await tracked.ownerRuntime?.cancelCodingTask({ runtimeRunId: tracked.runtimeRunId, operationId: `personal-cancel:${tracked.requestId}` });
      } else {
        if (tracked.runRef === null) {
          // No round is open but the Runtime run may be parked (released) or about to be continued: cancel it by its own id.
          if (tracked.parkRunRef !== null) await this.#cancelParkedRun(tracked);
          return;
        }
        await tracked.ownerLink?.cancelRun(tracked.runRef);
        // A continuation that failed may have left the parked Runtime run untouched: end it by its id too.
        if (tracked.continuationLost === true) await this.#cancelParkedRun(tracked);
      }
    } catch { /* The request is already revoked: every held authorization is denied and the run ends on its own. */ }
  }

  /** TEST ONLY. Called by the in-process Runtime for every execution of a run. Unknown runs stay ordinary. */
  async #hook(run: GeneralPersonalToolsRunRef): Promise<GeneralPersonalToolsRequest | null> {
    const tracked = this.#byClient.get(run.clientRequestId);
    if (!tracked) return null;
    if (tracked.hook !== null) {
      // Re-execution of the same run: same binding, no re-bind. A different run id is never served the cached binding.
      if (run.runId !== tracked.runtimeRunId) throw new Error("personal_tools_unavailable");
      // The deadline is per execution: a resumed run gets a fresh one from the reply time (replyTask).
      // Preserve null through Runtime preparation and resumed execution.
      return { ...tracked.hook, deadlineAt: personalToolsDeadline(tracked.deadlineAt) };
    }
    if (tracked.final !== null || this.#revoked(tracked)) throw new Error("personal_tools_unavailable");
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    tracked.deadlineAt = tracked.maxWallSeconds === null ? null : Date.now() + tracked.maxWallSeconds * 1000;
    const admissionRef = await this.#bind(tracked, { runtimeRunId: run.runId, executionRunId: run.taskId });
    const inspection = this.#inspection!;
    tracked.hook = { binding: { admissionRef }, inspection,
      policy: preparePersonalActionPolicy({ policy: generalPolicyInput(request.policy, "general", tracked.dryRun === true || chatOnlySource(request.source) ? [] : request.policy.actionIds.filter(id => this.#actionImplemented(id))), inspection }),
      deadlineAt: personalToolsDeadline(tracked.deadlineAt) };
    return tracked.hook;
  }

  #status(userId: string, request: PersonalTaskRequest, approvals: PersonalTaskView["approvals"]): PersonalTaskView["status"] {
    const managed = this.#managedCloud?.get(request.requestId);
    if (managed !== undefined && managed !== null) return managed.state === "running" && managed.expiresAt <= Date.now() ? "failed" : managed.state;
    const directRow = this.#a2aDirect?.get(request.requestId) ?? null;
    if (directRow !== null) {
      const persisted = this.#runEventLog.finalStatus(request.requestId);
      if (persisted !== null) return request.revokedAt !== null && persisted !== "completed" ? "cancelled" : persisted;
      if (request.revokedAt !== null) return "cancelled";
      return directRow.state;
    }
    if (this.#execution === null) return "unavailable";
    const tracked = this.#tracked.get(request.requestId);
    const revoked = request.revokedAt !== null;
    if (revoked) {
      // Revocation denies further authority immediately; it does not prove the executor stopped.
      // In particular, a parked run may have a logical final while its original owner still owes cleanup.
      const phase = this.#store.runtimeSlotPhase(userId, request.requestId);
      if (phase !== null && phase !== "closed") return tracked === undefined ? "unknown" : "running";
      if (tracked !== undefined && tracked.final === null && phase !== "closed") return "running";
    }
    if (!tracked) {
      if (this.#awaitingExecutor.has(request.requestId) && !revoked) return "running";
      const ended = this.#finals.get(request.requestId)?.final;
      if (ended !== undefined) return revoked && ended !== "completed" ? "cancelled" : ended;
      const persisted = this.#runEventLog.finalStatus(request.requestId);
      if (persisted !== null) return revoked && persisted !== "completed" ? "cancelled" : persisted;
      if (revoked) return "cancelled";
      // Parked with a durable record (C1b): the task waits for its owner; this process simply has not tracked it yet.
      const parkedHere = this.#parkOf(request.requestId);
      if (parkedHere !== null) return parkedHere.authority === undefined ? "waiting_for_input" : parkedHere.authority.kind === "approval" ? "waiting_for_approval" : "waiting_for_account";
      // Not tracked here, not ended here: a slot that was reserved/started/bound belonged to a run this process no longer has.
      if (this.#interrupted(userId, request.requestId)) return "failed";
      if (this.#transferredRun(request.requestId) !== null) return "unknown"; // it ended elsewhere, and its answer was already gone there
      // Executor mode: no slot at all means the request was admitted while no executor was connected and never started.
      return this.#inProcess === null && this.#store.runtimeSlotPhase(userId, request.requestId) === null ? "unavailable" : "unknown";
    }
    if (tracked.final !== null) return tracked.final;
    if (revoked) return "cancelled";
    if (tracked.authorityPark !== undefined && tracked.roundClosed) return tracked.authorityPark.kind === "approval" ? "waiting_for_approval" : "waiting_for_account";
    if (tracked.waitingForInput) return "waiting_for_input";
    const waiting = this.#waiters!.pending(request.requestId);
    if (waiting !== null) return waiting;
    return approvals.some((a) => a.state === "pending") || this.#selfApprovals.hasPending(request.requestId) || this.#mcpApprovals.hasPending(request.requestId) ? "waiting_for_approval" : "running";
  }

  /** A run of a previous process (or one that lost its tracker): fence its slot once and drop its open approvals. */
  #interrupted(userId: string, requestId: string): boolean { return this.#settleInterrupted(userId, requestId) !== "none"; }

  /**
   * C3: settles a run that was executing when its process went away. The task ends `failed` (every consumer keeps reading that) with the
   * reason `interrupted_by_restart`, kept distinct from other failures, and an `uncertain` outcome kind: steps may already have taken
   * effect and nothing is repeated automatically. A new process can only FENCE the old owner's slot (`beginRuntimeRecovery`), never
   * close it, so the slot stays `cleanup_pending`; the terminal event is written once. Idempotent: "settled" the first time,
   * "already" afterwards, "none" when there is nothing to settle (no slot, a closed slot, or a live park record).
   */
  #settleInterrupted(userId: string, requestId: string): "settled" | "already" | "none" {
    try {
      // A task with a live park record is waiting, not interrupted: its slot is closed and its Runtime run waits for the owner.
      if (this.#parkOf(requestId) !== null) return "none";
      const phase = this.#store.runtimeSlotPhase(userId, requestId);
      if (phase === null || phase === "closed") return "none";
      let outcome: "settled" | "already" = "already";
      if (phase !== "cleanup_pending") {
        const request = this.#store.readRequest(userId, requestId);
        const assignment = this.#store.authoritativeRequest(userId, requestId).runtimeAssignment;
        this.#store.beginRuntimeRecovery(userId, requestId, assignment?.processGeneration ?? 1, request.revision);
        this.#note({ userId, requestId }, "task.finished", "任务被中断：Console 重启时运行仍在进行；部分步骤可能已经生效，系统没有自动重做任何步骤",
          { final: "failed", reason: INTERRUPTED_BY_RESTART, outcome_kind: "uncertain", slot_phase: phase }, "error");
        outcome = "settled";
      }
      this.#store.clearOpenApprovals(userId, requestId);
      if (this.#runEventLog.terminal(requestId) === null) {
        try { this.#runEventLog.appendBatch(requestId, userId, true, [{ source: { taskId: requestId, runRound: 0, sourceSeq: 0 }, event: { kind: "terminal", code: "failed", reasonCode: INTERRUPTED_BY_RESTART } }], "failed"); } catch { /* interrupted state remains visible even if the event disk is unavailable */ }
      }
      return outcome;
    } catch { return "none"; }
  }

  /**
   * C3, startup pass of the Console that owns the control database: every task whose runtime slot a previous process left open is
   * settled once as interrupted, so the person is told without anybody opening the task. The lazy read path stays as the fallback.
   * Not run from the constructor: other entry points open this service against a database a live Console owns.
   */
  settleInterruptedRuns(): number {
    if (this.#execution === null || this.#shutdownStarted) return 0;
    let settled = 0;
    try {
      for (const slot of this.#store.openRuntimeSlots(5_000)) {
        if (this.#tracked.has(slot.requestId)) continue;
        if (this.#settleInterrupted(slot.userId, slot.requestId) === "settled") settled += 1;
      }
    } catch { /* the lazy path settles each task when it is read */ }
    return settled;
  }

  /** `detail` adds the owner-only operation summaries; list and summary reads never carry them. */
  #view(userId: string, taskId: string, detail = true, aggregate = true): PersonalTaskView {
    const { input, runtimeAssignment: _assignment, teamContext, ...stored } = this.#store.authoritativeRequest(userId, taskId);
    let team: ReturnType<typeof teamSummary> | undefined;
    // A malformed envelope never hides the task: its history stays readable and only the summary is left out.
    try { const snapshot = parseTeamContext(teamContext)?.team; if (snapshot) team = teamSummary(snapshot); } catch { /* summary omitted */ }
    // Public DTOs are an allowlist: execution-only source metadata stays in the durable request.
    const publicSource: PersonalTaskRequest["source"] = {
      provider: stored.source.provider, connectionScope: stored.source.connectionScope,
      conversationId: stored.source.conversationId, messageId: stored.source.messageId,
      ...(stored.source.correlationId === undefined ? {} : { correlationId: stored.source.correlationId }),
      ...(stored.source.mcpEntry === undefined ? {} : { mcpEntry: stored.source.mcpEntry }),
    };
    const request: PersonalTaskRequest = { ...stored, source: publicSource, ...(team === undefined ? {} : { team }) };
    // Status first: it may retire an interrupted run and drop its open approvals.
    const status = this.#status(userId, request, this.#store.listApprovals(userId, taskId, 100));
    const question = status === "waiting_for_input"
      ? this.#tracked.get(taskId)?.question ?? this.#parkOf(taskId)?.question ?? this.#a2aDirect?.get(taskId)?.question ?? null
      : null;
    let result = status === "completed" ? (this.#tracked.get(taskId)?.result ?? this.#finals.get(taskId)?.result ?? null) : null;
    if (result === null && (status === "completed" || (status === "cancelled" && this.#terminalReason(taskId) === "reply_interrupted"))) {
      const full = this.#runEventLog.finalBody(taskId);
      const text = full === null ? null : safeResult(full);
      if (text !== null) result = { text, completedAt: this.#runEventLog.terminal(taskId)?.at ?? 0 };
    }
    // A turn that showed a callee's answer to the user and wrote nothing of its own (or only NO_REPLY) is a clean silent turn, not an empty or "NO_REPLY" answer.
    const peerShown = status === "completed" && this.peerRepliesOf(userId, taskId).length > 0;
    if (result !== null && peerReplyCoversResult(peerShown, result.text)) result = null;
    const selfApprovals = detail ? this.#selfApprovals.list(userId, taskId) : [];
    const mcpApprovals = detail ? this.#mcpApprovals.list(userId, taskId) : [];
    // A running task whose own status needs nothing but whose unfinished agent_call child does surfaces that need (design §5).
    let attention = taskAttention(status);
    let attentionSource: PersonalTaskView["attentionSource"];
    if (aggregate && attention === null && (status === "running" || status === "queued") && this.#agentCalls !== null) {
      let snapshot: TeamSnapshot | null = null;
      try { snapshot = parseTeamContext(teamContext)?.team ?? null; } catch { /* names fall back to ids */ }
      const found = this.#descendantAttention(userId, taskId, snapshot, new Set([taskId]));
      if (found !== null) { attention = found.attention; attentionSource = found.source; }
    }
    const files = request.source.provider === "mcp" && this.#execution !== null ? readPersonalInboundFiles(this.#execution.paths.root, userId, request.source.messageId) : null;
    return { request, input, status, approvals: this.#store.listApprovals(userId, taskId, 100), question, result,
      ...(files?.length ? { files: files.map(file => ({ filename: file.filename, mime: file.mime, sizeBytes: file.sizeBytes })) } : {}),
      attention, ...(attentionSource === undefined ? {} : { attentionSource }), title: taskTitle(input), ...(detail ? { operations: this.#operations.list(taskId) } : {}),
      ...(selfApprovals.length === 0 ? {} : { selfApprovals }),
      ...(mcpApprovals.length === 0 ? {} : { mcpApprovals }),
      ...(isRehearsalSource(request.source) ? { rehearsal: true as const } : {}),
      ...this.#outcomeKindOf(taskId, stored.source, status, result?.text ?? null, peerShown),
      ...(this.#agentCalls === null ? {} : { collaboration: this.#collaborationView(userId, taskId) }) };
  }
  /**
   * The first descendant, depth-first in call order, whose own status needs the owner. Only bound local children are visited
   * (an A2A child has no task of ours to act on) and settled calls are skipped. Child views are read without aggregation, so the
   * walk is linear in the subtree.
   */
  #descendantAttention(userId: string, taskId: string, snapshot: TeamSnapshot | null, seen: Set<string>): { attention: NonNullable<PersonalTaskView["attention"]>; source: NonNullable<PersonalTaskView["attentionSource"]> } | null {
    for (const call of this.#store.collaboration().listByParent(userId, taskId)) {
      const childId = call.childRequestId;
      if (childId === null || seen.has(childId) || isTerminalCallState(call.state)) continue;
      seen.add(childId);
      let child: PersonalTaskView;
      try { child = this.#view(userId, childId, false, false); } catch { continue; }
      const attention = taskAttention(child.status);
      if (attention !== null) {
        const ref = { ownerAccountId: call.targetOwnerAccountId, agentId: call.targetAgentId };
        const name = snapshot === null ? null : memberOf(snapshot, ref)?.name ?? (roleOf(snapshot, ref) === "coordinator" ? snapshot.coordinator.name : null);
        return { attention, source: { taskId: childId, agentName: name !== null && name !== "" ? name : call.targetAgentId, depth: call.depth } };
      }
      const deeper = this.#descendantAttention(userId, childId, snapshot, seen);
      if (deeper !== null) return deeper;
    }
    return null;
  }
  /** Calls this task made and the call that made it, from the durable collaboration store. */
  #collaborationView(userId: string, taskId: string): NonNullable<PersonalTaskView["collaboration"]> {
    const store = this.#store.collaboration();
    const parent = store.findByChild(taskId);
    return {
      parent: parent !== null && parent.userId === userId ? { callId: parent.callId, parentRequestId: parent.parentRequestId, callerAgentId: parent.callerAgentId } : null,
      children: store.listByParent(userId, taskId).map(call => ({ callId: call.callId, childRequestId: call.childRequestId, targetAgentId: call.targetAgentId,
        targetOwnerAccountId: call.targetOwnerAccountId, state: call.state, depth: call.depth, ...(call.detached ? { detached: true as const } : {}) })),
      // The readable set of this task, as the model sees it (metadata only: no storage reference).
      artifacts: this.#artifacts === null ? [] : this.#artifacts.list(taskId, { limit: 200 }).filter(record => record.userId === userId).map(record => ({
        artifactId: record.artifactId, revisionId: record.revisionId, kind: record.kind, name: record.name, mediaType: record.mediaType,
        sizeBytes: record.sizeBytes, state: record.state === "available" ? "available" as const : "expired" as const, origin: this.#artifacts!.toView(record, taskId).origin,
      })),
    };
  }
  /** The manifest display name of a plugin (any visible version); null when the plugin is unknown. */
  pluginDisplayName(pluginId: string): string | null {
    try {
      const versions = this.#store.plugins().versions().filter(value => value.pkg.ref.pluginId === pluginId);
      const active = this.#store.plugins().active(pluginId);
      const found = versions.find(value => value.pkg.ref.version === active?.version && value.pkg.ref.digest === active?.digest) ?? versions[0];
      return found?.pkg.definition.display.name ?? null;
    } catch { return null; }
  }
  /** Only read endpoints call this resolver. Mutation and execution paths keep their original exact-owner checks. */
  #historyOwner(userId: string, taskId: string): string {
    if (!this.#isUserEnabled(userId)) return fail("NOT_FOUND");
    for (const owner of [userId, ...this.#linkedHistoryOwners(userId).filter(owner => this.#isUserEnabled(owner))]) {
      try { this.#store.readRequest(owner, taskId); return owner; }
      catch (error) { if (!(error instanceof PersonalControlError) || error.code !== "NOT_FOUND") throw error; }
    }
    return fail("NOT_FOUND");
  }

  #historyView(userId: string, owner: string, taskId: string, detail = true): PersonalTaskView {
    const view = this.#view(owner, taskId, detail);
    return owner === userId ? view : { ...view, request: { ...view.request, userId }, linkedHistory: true };
  }

  async tasks(userId: string, limit: number, filter: PersonalTaskFilter = "all", teamId?: string): Promise<PersonalTaskView[]> {
    // A filter applies to the newest SUMMARY_SCAN_LIMIT tasks first, then the limit: the same window the summary counts.
    if (!this.#isUserEnabled(userId)) return fail("NOT_FOUND");
    const scan = filter === "all" ? limit : SUMMARY_SCAN_LIMIT;
    const requests = [userId, ...this.#linkedHistoryOwners(userId).filter(owner => this.#isUserEnabled(owner))].flatMap(owner =>
      this.#store.listRequests(owner, scan, teamId === undefined ? undefined : { teamId }));
    requests.sort((a, b) => b.createdAt - a.createdAt || a.requestId.localeCompare(b.requestId));
    const views = requests.slice(0, scan).map(request => this.#historyView(userId, request.userId, request.requestId, false));
    // The attention filter and the summary use the aggregated value of a root. Child rows (source.provider "agent") stay listed
    // with their own attention, so one pending child question shows on the root AND on its own row: the list is left unchanged
    // on purpose, because the child row is where the owner acts and hiding it would break the per-row actions.
    return filter === "all" ? views : views.filter(view => filter === "attention" ? view.attention !== null : taskMatchesFilter(view.status, filter)).slice(0, limit);
  }
  /** Counts over the caller's newest SUMMARY_SCAN_LIMIT tasks, so `all` never exceeds that. */
  async taskSummary(userId: string): Promise<PersonalTaskSummary> {
    const counts: PersonalTaskSummary = { all: 0, attention: 0, running: 0, done: 0 };
    for (const { status, attention } of await this.tasks(userId, SUMMARY_SCAN_LIMIT)) {
      counts.all += 1;
      if (attention !== null) counts.attention += 1;
      for (const key of ["running", "done"] as const) if (taskMatchesFilter(status, key)) counts[key] += 1;
    }
    if (this.#rehearsal) counts.rehearsal = true;
    return counts;
  }
  async task(userId: string, taskId: string): Promise<PersonalTaskView> { return this.#historyView(userId, this.#historyOwner(userId, taskId), taskId); }

  #recordDryRunBlocked(tracked: Tracked, entry: DryRunBlockedWrite): void {
    let list = this.#dryRunBlocked.get(tracked.requestId);
    if (list === undefined) {
      if (this.#dryRunBlocked.size >= 1024) this.#dryRunBlocked.delete(this.#dryRunBlocked.keys().next().value!);
      list = [];
      this.#dryRunBlocked.set(tracked.requestId, list);
    }
    if (list.length < 128) list.push(entry);
    this.#note(tracked, "dry_run.blocked", `演练模式已拦截写操作：${entry.tool}`, {
      tool: entry.tool,
      category: entry.category,
      args_summary: entry.args_summary,
      reason: entry.reason,
    });
  }

  dryRunBlockedWrites(requestId: string): DryRunBlockedWrite[] {
    return [...(this.#dryRunBlocked.get(requestId) ?? [])];
  }

  async listAgentRuns(userId: string, options?: { agentId?: string; limit?: number; filter?: PersonalTaskFilter }): Promise<Array<Record<string, unknown>>> {
    if (!this.#isUserEnabled(userId)) fail("NOT_FOUND");
    const limit = Math.max(1, Math.min(options?.limit ?? 20, 50));
    const filter = options?.filter ?? "all";
    const rows = this.#store.listRequests(userId, 100)
      .filter(req => req.agent.ownerAccountId === userId && (options?.agentId === undefined || req.agent.agentId === options.agentId));
    const views = rows.map(req => this.#view(userId, req.requestId, false))
      .filter(view => filter === "all" ? true : filter === "attention" ? view.attention !== null : taskMatchesFilter(view.status, filter))
      .slice(0, limit);
    return views.map(view => ({
      taskId: view.request.requestId,
      agentRef: `${view.request.agent.ownerAccountId}/${view.request.agent.agentId}`,
      agentId: view.request.agent.agentId,
      status: view.status,
      title: view.title,
      createdAt: view.request.createdAt,
      sourceProvider: view.request.source.provider,
      question: view.question,
      resultPreview: view.result === null ? null : { text: view.result.text.slice(0, 300), completedAt: view.result.completedAt },
      outcomeKind: view.outcomeKind ?? null,
      attention: view.attention,
    }));
  }

  async getRunSummary(userId: string, taskId: string): Promise<Record<string, unknown>> {
    if (!this.#isUserEnabled(userId)) fail("NOT_FOUND");
    const stored = guarded(() => this.#store.readRequest(userId, taskId));
    if (stored.agent.ownerAccountId !== userId) fail("NOT_FOUND");
    const view = this.#view(userId, taskId, true);
    const ops = view.operations ?? [];
    const byTool: Record<string, { total: number; ok: number; failed: number }> = {};
    for (const op of ops) {
      const bucket = byTool[op.actionId] ??= { total: 0, ok: 0, failed: 0 };
      bucket.total += 1;
      if (op.outcome === "completed") bucket.ok += 1;
      else bucket.failed += 1;
    }
    const blockedWrites = this.dryRunBlockedWrites(taskId);
    const reason = this.#terminalReason(taskId);
    return {
      taskId: view.request.requestId,
      agentRef: `${view.request.agent.ownerAccountId}/${view.request.agent.agentId}`,
      agentId: view.request.agent.agentId,
      status: view.status,
      title: view.title,
      inputPreview: view.input.slice(0, 400),
      createdAt: view.request.createdAt,
      sourceProvider: view.request.source.provider,
      question: view.question,
      result: view.result,
      outcomeKind: view.outcomeKind ?? null,
      attention: view.attention,
      ...(reason === undefined ? {} : { diagnosticReason: reason }),
      toolCalls: { total: ops.length, byTool },
      children: (view.collaboration?.children ?? []).map(child => ({
        callId: child.callId,
        targetAgentId: child.targetAgentId,
        targetOwnerAccountId: child.targetOwnerAccountId,
        state: child.state,
        depth: child.depth,
      })),
      ...(blockedWrites.length === 0 ? {} : { blockedWrites }),
    };
  }

  async runAgentDryRunTest(userId: string, ref: { ownerAccountId: string; agentId: string }, inputText: string, waitSeconds = 20): Promise<{
    status: PersonalTaskView["status"];
    taskId: string;
    agentRef: string;
    summary: string;
    question: string | null;
    blockedWrites: DryRunBlockedWrite[];
    timedOut: boolean;
  }> {
    if (!this.#isUserEnabled(userId)) fail("UNAVAILABLE");
    if (ref.ownerAccountId !== userId) fail("NOT_FOUND");
    let resolvedRevision = 1;
    if (this.#execution !== null) {
      const loaded = (this.#execution.loadAgent ?? loadTenantAgentDefinition)(this.#execution.paths, { ...ref, revision: 0 });
      if (loaded === null) fail("NOT_FOUND");
      if (loaded.kind !== "local") throw new PersonalControlError("INVALID_INPUT", "test_agent only supports owned local Agents.");
      resolvedRevision = Math.max(1, loaded.revision);
    }
    const checkedPolicy = this.#resolveAgent(userId, { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, revision: resolvedRevision });
    if (checkedPolicy === null) fail("NOT_FOUND");
    resolvedRevision = Math.max(resolvedRevision, Math.max(1, checkedPolicy.revision));
    let view = await this.#admitAndStart(userId, {
      agent: { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, revision: resolvedRevision },
      input: inputText,
      idempotencyKey: `dry-run:${randomUUID()}`,
    }, (data) => {
      const policy = this.#resolveAgent(userId, data.agent);
      if (policy === null) fail("NOT_FOUND");
      return {
        policy,
        source: {
          provider: "mcp",
          connectionScope: `mcp:${userId}`,
          conversationId: `dry-run:${randomUUID()}`,
          messageId: randomUUID(),
          agentApi: { management: true },
        },
      };
    }, undefined, undefined, undefined, { dryRun: true, allowEmptyPolicy: checkedPolicy.actionIds.length === 0, requester: { kind: "account", accountId: userId } });

    const settledStates = new Set(["completed", "failed", "cancelled", "unavailable", "unknown", "waiting_for_input", "waiting_for_approval", "waiting_for_account"]);
    const deadline = Date.now() + Math.max(1, Math.min(waitSeconds, 60)) * 1000;
    while (!settledStates.has(view.status) && Date.now() < deadline) {
      await Bun.sleep(50);
      view = await this.task(userId, view.request.requestId);
    }
    const timedOut = !settledStates.has(view.status);
    const blockedWrites = this.dryRunBlockedWrites(view.request.requestId);
    const summary = view.result?.text ?? (view.question !== null ? `等待提问：${view.question}` : view.status);
    return {
      status: view.status,
      taskId: view.request.requestId,
      agentRef: `${ref.ownerAccountId}/${ref.agentId}`,
      summary,
      question: view.question,
      blockedWrites,
      timedOut,
    };
  }

  // ------------------------------------------------------------------ team limits, check and preview (root routes)

  teamLimits(): PersonalTeamLimits {
    let global: { maxChildrenPerTask: number; maxDepth: number } = DEFAULT_AGENT_CALL_LIMITS;
    try { global = this.#callLimits(); } catch { /* defaults apply */ }
    return { ...global, maxMembers: 12, ceilings: { maxChildrenPerTask: AGENT_CALL_LIMITS.maxChildrenPerTask, maxDepth: AGENT_CALL_LIMITS.maxDepth } };
  }
  /** One fresh read of the caller's teams; a failed read is UNAVAILABLE, an unknown or foreign id NOT_FOUND. */
  #ownTeam(tools: NonNullable<PersonalToolsServiceOptions["teamTools"]>, userId: string, teamId: string): { team: AgentTeam; teams: AgentTeam[] } {
    let teams: AgentTeam[];
    try { teams = tools.admission.teamsOfFresh(userId); } catch { return fail("UNAVAILABLE"); }
    const team = teams.find(item => item.teamId === teamId && item.coordinator.ownerAccountId === userId);
    return team === undefined ? fail("NOT_FOUND") : { team, teams };
  }
  async checkTeam(userId: string, teamId: string): Promise<TeamCheckResult> {
    const tools = this.#teamTools ?? fail("UNAVAILABLE");
    const { team, teams } = this.#ownTeam(tools, userId, teamId);
    let usable: PersonalAgentView[], grants: PersonalAgentGrants;
    try {
      usable = tools.admission.usableAgents(userId);
      grants = tools.grantsFor(userId, [team.coordinator, ...team.members.map(member => member.ref)].slice(0, PERSONAL_AGENT_GRANTS_MAX_REFS));
    } catch { return fail("UNAVAILABLE"); }
    let globalLimits = DEFAULT_AGENT_CALL_LIMITS as { maxChildrenPerTask: number; maxDepth: number };
    try { globalLimits = this.#callLimits(); } catch { /* defaults apply */ }
    return checkTeamFacts({ userId, team, teams, usable, globalLimits, grants });
  }
  async previewTeam(userId: string, teamId: string, revision: number): Promise<PersonalTeamPreview> {
    const tools = this.#teamTools ?? fail("UNAVAILABLE");
    const { team } = this.#ownTeam(tools, userId, teamId);
    if (team.revision !== revision) throw new TeamRevisionConflict(team.revision);
    // The same builder admission uses, so the preview is the text the run would receive. A member that cannot be used is team_unavailable.
    const snapshot = resolveAdmissionTeam(tools.admission, userId, team.coordinator, { teamId, revision });
    if (snapshot === null) return fail("UNAVAILABLE");
    let limits = DEFAULT_AGENT_CALL_LIMITS as { maxChildrenPerTask: number; maxDepth: number };
    try { limits = this.#callLimits(); } catch { /* defaults apply */ }
    const render = (role: TeamRole, self: { ownerAccountId: string; agentId: string }): string => renderTeamInstruction({ snapshot, role, self, limits });
    return {
      revision: snapshot.revision,
      coordinator: { ref: { ...snapshot.coordinator.ref }, text: render("coordinator", snapshot.coordinator.ref) },
      members: snapshot.members.map(member => ({ ref: { ...member.ref }, role: member.role, text: render("member", member.ref) })),
    };
  }

  #recordReader: AgentRecordReader | null = null;
  /** Observed delegation records of Agents (design 2026-11-12 §6) for the Workbench's cards; a store that cannot answer yields none. */
  agentRecords(refs: ReadonlyArray<{ ownerAccountId: string; agentId: string }>): Array<AgentRecord | null> {
    try { return (this.#recordReader ??= new AgentRecordReader(this.#store.collaboration())).recordsOf(refs); } catch { return refs.map(() => null); }
  }

  /**
   * The helper calls the user's own Workbench tasks made: the newest `limit` top-level calls whose parent task came from a conversation
   * `belongs` accepts, with the first request text each call carried. Only the user's own calls are read, whatever the conversation.
   */
  conversationCalls(userId: string, belongs: (source: TaskSource) => boolean, limit: number): ActivityItem[] {
    if (this.#agentCalls === null || !this.#isUserEnabled(userId)) return [];
    return topLevelConversationCalls(this.#store.collaboration(), userId, (requestId, call) => this.#parentSource(userId, requestId, call.callerOwnerAccountId), belongs, limit);
  }
  /**
   * Where a call's parent task came from. A delegated lead (group-shared Agent, room) lives in its owner's account while the call record
   * belongs to the requester, so the owner's row counts only when it names this user as the account that asked.
   */
  #parentSource(userId: string, requestId: string, leadOwner: string): TaskSource {
    try { return this.#store.readRequest(userId, requestId).source; } catch (error) {
      if (leadOwner === userId) throw error;
      const asked = this.#store.readRequester(leadOwner, requestId);
      if (asked?.kind !== "account" || asked.account_id !== userId) throw error;
      return this.#store.readRequest(leadOwner, requestId).source;
    }
  }
  /** Cancels one of the user's own calls when its parent task came from a conversation `belongs` accepts; null otherwise. */
  async cancelConversationCall(userId: string, callId: string, belongs: (source: TaskSource) => boolean): Promise<ActivityItem | null> {
    const calls = this.#agentCalls;
    if (calls === null || !this.#isUserEnabled(userId)) return null;
    const known = this.conversationCalls(userId, belongs, 200).find(item => item.call.callId === callId);
    if (known === undefined) return null;
    const settled = await calls.cancelOwned(userId, callId);
    return settled === null ? null : { call: settled, brief: known.brief };
  }

  /** The delegation record page of an Agent for its owner; the caller has already established that `ownerId` owns it. */
  agentCollaborationRecord(ownerId: string, agentId: string, callerName: (caller: { ownerAccountId: string; agentId: string }) => string | null): AgentOwnerRecord {
    return agentOwnerRecord(this.#store.collaboration(), { ownerAccountId: ownerId, agentId, now: Date.now() }, callerName);
  }

  /**
   * Owner-only collaboration detail: both directions of this task's calls, their message timeline, the revisions this task can read and the
   * `revision_id=` mentions of its report resolved against that readable set. Everything comes from the durable stores, so it survives restarts.
   */
  async collaboration(userId: string, taskId: string): Promise<PersonalCollaborationDetail> {
    userId = this.#historyOwner(userId, taskId);
    const view = this.#view(userId, taskId, false);
    if (this.#agentCalls === null) fail("UNAVAILABLE");
    const store = this.#store.collaboration(), artifacts = this.#artifacts;
    const parent = store.findByChild(taskId);
    const records = [...(parent !== null && parent.userId === userId ? [{ call: parent, direction: "parent" as const }] : []),
      ...store.listByParent(userId, taskId).map(call => ({ call, direction: "child" as const }))];
    const calls: PersonalCollaborationDetail["calls"] = records.map(({ call, direction }) => ({
      callId: call.callId, direction, counterpartRequestId: direction === "parent" ? call.parentRequestId : call.childRequestId,
      // The counterpart's identity: the callee of a child call, the caller of the parent call.
      targetAgentId: direction === "parent" ? call.callerAgentId : call.targetAgentId,
      targetOwnerAccountId: direction === "parent" ? call.callerOwnerAccountId : call.targetOwnerAccountId,
      childKind: call.childKind, state: call.state, depth: call.depth, deadlineAt: call.deadlineAt, reason: call.reason, ...(call.detached ? { detached: true as const } : {}),
      ...(call.remoteTaskId === null ? {} : { remoteTaskId: call.remoteTaskId }), createdAt: call.createdAt, updatedAt: call.updatedAt,
      // Remote file links may carry capability tokens: only names and sizes leave the store.
      externalRefs: call.externalRefs.map(ref => ({ id: ref.id, name: ref.name, mediaType: ref.mediaType, sizeBytes: ref.sizeBytes })),
    }));
    const messages = records.flatMap(({ call }) => store.listMessages(userId, call.callId, DETAIL_MESSAGES_PER_CALL).map(message => ({
      messageId: message.messageId, callId: message.callId, direction: message.direction, purpose: message.purpose, parts: message.parts, seq: message.seq, createdAt: message.createdAt,
    }))).sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
    const readable = artifacts === null ? [] : artifacts.list(taskId, { limit: 200 }).filter(record => record.userId === userId);
    const artifactViews: PersonalCollaborationDetail["artifacts"] = readable.map(record => ({
      artifactId: record.artifactId, revisionId: record.revisionId, kind: record.kind, name: record.name, description: record.description, mediaType: record.mediaType,
      sizeBytes: record.sizeBytes, sha256: record.sha256, origin: artifacts!.toView(record, taskId).origin, state: record.state === "available" ? "available" : "expired",
      createdAt: record.createdAt, supersedesRevisionId: record.supersedesRevisionId, derivedFromRevisionId: record.derivedFromRevisionId, source: publicSource(record.source),
    }));
    // Evidence: scan the report and the readable text revisions (bounded per text) for revision ids, in order of first mention.
    const seen = new Set<string>();
    const scan = (value: string): void => {
      for (const match of value.matchAll(/revision_id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)) if (seen.size < 64) seen.add(match[1]!.toLowerCase());
    };
    if (view.result !== null) scan(view.result.text.slice(0, DETAIL_SCAN_CHARS));
    if (artifacts !== null) {
      for (const record of readable) {
        if (record.kind !== "text" || record.state !== "available") continue;
        try { scan(new TextDecoder().decode(artifacts.readBytes(taskId, record.revisionId).bytes.subarray(0, DETAIL_SCAN_BYTES))); } catch { /* an unreadable text simply contributes no evidence */ }
      }
    }
    const evidence = [...seen].map((revisionId): PersonalCollaborationDetail["evidence"][number] => {
      const found = artifacts?.describe(taskId, revisionId) ?? null;
      return found === null ? { revisionId, available: false } : { revisionId, available: true, name: found.name };
    });
    return { calls, messages, artifacts: artifactViews, evidence };
  }

  /** Bytes of a revision this task can read. A foreign task, a missing revision and an unreadable one are all the same NOT_FOUND. */
  async artifactDownload(userId: string, taskId: string, revisionId: string): Promise<PersonalArtifactDownload> {
    userId = this.#historyOwner(userId, taskId);
    guarded(() => this.#store.readRequest(userId, taskId));
    const artifacts = this.#artifacts;
    if (artifacts === null) return fail("NOT_FOUND");
    try {
      const { record, bytes } = artifacts.readBytes(taskId, revisionId);
      if (record.userId !== userId) return fail("NOT_FOUND");
      return { name: record.name, mediaType: record.mediaType, bytes };
    } catch (error) {
      if (error instanceof PersonalControlError) throw error;
      if (error instanceof AgentArtifactError && error.code === "agent_artifact_failed") return fail("UNAVAILABLE");
      return fail("NOT_FOUND");
    }
  }

  /** A task is only acted on by a service of the mode it was admitted in; the mark is durable (see the rehearsal source). */
  #sameMode(request: PersonalTaskRequest): void {
    if (isRehearsalSource(request.source) !== this.#rehearsal) fail("CONFLICT");
  }

  async resumeTask(userId: string, taskId: string, expectedRevision: number): Promise<PersonalTaskView> {
    const state: { ended: Promise<void> | null } = { ended: null };
    const resumed = guarded(() => {
      const request = this.#store.readRequest(userId, taskId);
      this.#sameMode(request);
      if (isRehearsalSource(request.source)) fail("CONFLICT"); // a rehearsal task never waits for an account: nothing to resume
      if (this.#execution === null) return fail("UNAVAILABLE");
      // Step 3: a task parked on an account has no live round; connecting continues the parked call (its authority is re-checked by `pre`).
      const parkedAccount = this.#parkedAuthority(taskId, "account");
      const tracked = parkedAccount !== null ? this.#authorityTracker(userId, request, parkedAccount, state) ?? undefined : this.#tracked.get(taskId);
      if (parkedAccount !== null && tracked === undefined) return this.#view(userId, taskId);
      if (parkedAccount !== null && (parkedAccount.expiresAt <= Date.now() || !this.#isUserEnabled(userId))) fail("CONFLICT");
      if (parkedAccount !== null) this.#assertAuthorityContinuable(tracked!);
      if (request.revokedAt !== null || !tracked || tracked.final !== null || request.revision !== expectedRevision) fail("CONFLICT");
      const policy = this.#resolveAgent(userId, request.agent); // Agent revision must still be the admitted one.
      if (policy === null) fail("UNAVAILABLE");
      if (policy.revision !== request.policy.revision) fail("CONFLICT");
      let current: PersonalTaskRequest = request;
      let changed = false, identityChanged = false;
      for (const pin of request.accountPins) {
        const account = this.#store.accounts(userId).find((a) => a.provider === pin.provider);
        if (!account || account.state !== "connected") continue;
        if (pin.generation === null) {
          current = this.#store.bindRequestAccount(userId, taskId, current.revision, pin.provider, account.generation); changed = true;
        } else if (pin.generation !== account.generation) {
          if (parkedAccount !== null) {
            // A parked call: the pin and the run's plugin-snapshot binding move together, for the same principal only.
            const repin = this.#store.repinParkedAccount(userId, taskId, current.revision, pin.provider);
            if (repin.status === "repinned") { current = repin.request; changed = true; }
            else if (repin.status === "identity_changed") identityChanged = true;
          } else {
            current = this.#store.revalidateRequestAccount(userId, taskId, current.revision, pin.provider, account.generation); changed = true;
          }
        }
      }
      if (identityChanged && !changed) {
        // Another person's account is connected now: the call keeps none of the task's authority. It ends as denied; the run goes on.
        this.#startAuthorityContinuation(userId, tracked, parkedAccount!, "deny_call", "account_identity_changed");
        return this.#view(userId, taskId);
      }
      if (!changed) fail("CONFLICT");
      this.#note({ userId, requestId: taskId }, "task.resumed", "工作账号已就绪，继续任务");
      if (parkedAccount !== null) this.#startAuthorityContinuation(userId, tracked, parkedAccount, "resume", "");
      else this.#waiters!.wake(taskId);
      return this.#view(userId, taskId);
    });
    if (state.ended !== null) { await state.ended; return guarded(() => this.#view(userId, taskId)); }
    return resumed;
  }

  /**
   * R4 scene D: the work-account provider a task of this user is missing, or null. Two sources, both read-only: a task held in
   * `waiting_for_account` names the first pinned provider whose pin is empty or stale; a run whose authorize hook was denied
   * (`personal_authority_changed`) or held for an action of a provider the user has not connected remembers that provider
   * (`needsProvider`) for as long as the account is still not connected. A restart forgets the second kind.
   */
  connectionNeeded(userId: string, requestId: string): string | null {
    try {
      if (this.#waiters?.pending(requestId) === "waiting_for_account" || this.#parkOf(requestId)?.authority?.kind === "account") {
        const request = this.#store.readRequest(userId, requestId);
        const accounts = this.#store.accounts(userId);
        for (const pin of request.accountPins) {
          const account = accounts.find(a => a.provider === pin.provider);
          if (pin.generation === null || account === undefined || account.state !== "connected" || account.generation !== pin.generation) return pin.provider;
        }
      }
      const need = this.#needsProvider.get(requestId);
      if (need !== undefined && need.userId === userId && !this.accountConnected(userId, need.provider)) return need.provider;
    } catch { /* an unreadable task is not reported */ }
    return null;
  }

  /** In memory only, bounded: which provider a request was denied for (a restart forgets it). */
  readonly #needsProvider = new Map<string, { userId: string; provider: string }>();
  #noteNeedsProvider(requestId: string, userId: string, provider: string): void {
    this.#needsProvider.delete(requestId);
    this.#needsProvider.set(requestId, { userId, provider });
    while (this.#needsProvider.size > 500) this.#needsProvider.delete(this.#needsProvider.keys().next().value!);
  }

  /** Whether the user's account for `provider` is connected right now. */
  accountConnected(userId: string, provider: string): boolean {
    try { return this.#store.accounts(userId).some(a => a.provider === provider && a.state === "connected"); } catch { return false; }
  }

  /** The Console's 继续 for a task that waited for an account: pins the connected accounts and wakes it. False when it was not resumable (yet). */
  async resumeAfterConnect(userId: string, requestId: string): Promise<boolean> {
    try {
      const revision = this.#store.readRequest(userId, requestId).revision;
      await this.resumeTask(userId, requestId, revision);
      return true;
    } catch { return false; }
  }

  /** The installation's run-event log; readers (event pages, delivery pump) share this one instance. */
  get runEventLog(): RunEventLog { return this.#runEventLog; }

  /** Whether this installation executes runs at all; without execution wiring no run events are produced. */
  get producesRunEvents(): boolean {
    if (this.#execution === null) return false;
    if (this.#executor === null) return true;
    const link = this.#executor.link();
    if (link === null) return false;
    const supported = link.eventSupport?.();
    if (supported === null) throw new Error("run_event_support_pending");
    return supported ?? true; // test ports without the real link capability probe
  }

  /**
   * The live round's sink, or a sink opened from the durable log for a task that has already left memory.
   * `userId` is the watch's owner and is used when the log has no meta yet.
   */
  taskEventSink(taskId: string, userId?: string): ParentEventSink | null {
    const live = this.#tracked.get(taskId)?.sink;
    if (live !== undefined && live !== null) return live;
    const owner = userId ?? principalOf(this.#tracked.get(taskId)) ?? this.#runEventLog.owner(taskId);
    if (owner === null) return null;
    let sink = this.#detachedSinks.get(taskId);
    if (sink === undefined) {
      sink = new ParentEventSink({
        log: this.#runEventLog, taskId, userId: owner,
        isTerminal: () => this.#tracked.get(taskId)?.final != null || this.#finals.has(taskId),
      });
      this.#detachedSinks.set(taskId, sink);
    }
    return sink;
  }

  /** False when the owner is disabled, the request is revoked, or the request cannot be read. */
  runEventApproval(taskId: string): boolean {
    const userId = principalOf(this.#tracked.get(taskId)) ?? this.#runEventLog.owner(taskId);
    if (userId === null || !this.#isUserEnabled(userId)) return false;
    try { return this.#store.readRequest(userId, taskId).revokedAt === null; }
    catch { return false; }
  }

  /** Whether the task's round producer holds no unacked batches; unknown tasks and missing rounds count as drained. */
  taskProducerDrained(taskId: string): boolean {
    const producer = this.#tracked.get(taskId)?.producer;
    return (producer?.pendingBatches().length ?? 0) === 0;
  }

  /**
   * Owner answer to the question the run is parked on. Resumes the SAME Runtime run in the same session scope. A task parked by an earlier
   * process (no tracker here, a live park record) is re-authorized like a fresh admission, its tracker rebuilt, and then answered through the
   * same path as a task parked in this process (C1b).
   */
  async replyTask(userId: string, taskId: string, expectedRevision: number, message: string): Promise<PersonalTaskView> {
    const directRow = this.#a2aDirect?.get(taskId) ?? null;
    if (directRow !== null && this.#a2aDirectRunner !== null) {
      const answer = message.trim();
      if (answer === "" || Array.from(answer).length > 4_000) fail("INVALID_INPUT");
      if (directRow.userId !== userId || directRow.state !== "waiting_for_input" || directRow.remoteTaskId === null) fail("CONFLICT");
      guarded(() => this.#store.advanceRequestRevision(userId, taskId, expectedRevision));
      await this.#a2aDirectRunner.reply(taskId, userId, answer);
      return guarded(() => this.#view(userId, taskId));
    }
    const state: { ended: Promise<void> | null } = { ended: null };
    const view = guarded(() => {
      const request = this.#store.readRequest(userId, taskId);
      this.#sameMode(request);
      if (this.#execution === null) return fail("UNAVAILABLE");
      let tracked = this.#tracked.get(taskId);
      if (tracked === undefined) {
        const park = this.#parkOf(taskId);
        if (park === null || request.revokedAt !== null || request.revision !== expectedRevision || !this.#isUserEnabled(userId)) fail("CONFLICT");
        const answerLength = Array.from(message.trim()).length;
        if (answerLength === 0 || answerLength > 4_000) fail("INVALID_INPUT");
        if (park.expiresAt <= Date.now()) {
          // The wait is over: the reply that found it expired ends the task now instead of waiting for the sweep.
          void this.#endExpiredPark(request, park);
          fail("CONFLICT");
        }
        const adopted = this.#adoptPark(userId, request, park, "reply");
        if (adopted.lost !== null) {
          // Nothing can continue this run: it ends with a stable reason and the person is told through the normal failure delivery.
          this.#note(adopted.tracked, "park.unrecoverable", "等待回复的任务无法继续", { reason: adopted.lost }, "error");
          state.ended = this.#endParked(adopted.tracked, "failed", adopted.lost);
          return this.#view(userId, taskId);
        }
        tracked = adopted.tracked;
      }
      if (request.revokedAt !== null || tracked.final !== null || !tracked.waitingForInput
        || tracked.input === null || request.revision !== expectedRevision) fail("CONFLICT");
      const answer = message.trim();
      // The Runtime accepts at most 4000 characters for a question answer; refuse here so a long reply cannot fail the live task.
      if (answer === "" || Array.from(answer).length > 4_000) fail("INVALID_INPUT");
      // "close" mode: the parked round is closed, so the reply opens the next one. Everything that can refuse it happens before any
      // task state changes: no live executor link leaves the task parked, and the next slot generation is reserved here.
      let nextClaim: PersonalRuntimeClaim | null = null;
      if (tracked.roundClosed) {
        const link = tracked.ownerLink ?? tracked.target?.link() ?? null;
        if (link === null || !link.isLive()) fail("UNAVAILABLE");
        nextClaim = this.#store.reserveRuntimeStart(userId, taskId, request.revision);
        // The wait ends with this reply: the record goes in the same synchronous step that reserves the next generation, so a second
        // reply (in this process or after a restart) finds neither a record nor a waiting tracker.
        try { this.#store.parks().remove(taskId); } catch { /* the sweep or the finish removes it */ }
      }
      tracked.replies += 1;
      this.#note(tracked, "task.reply", `收到你的回复（第 ${tracked.replies} 次）`, { text: answer });
      tracked.waitingForInput = false; tracked.question = null; tracked.questionInteraction = null; // Synchronously: a second reply sees a running task and conflicts.
      if (nextClaim !== null) { tracked.claim = nextClaim; tracked.connection = {}; tracked.roundClosed = false; tracked.roundQuiescent = false; delete tracked.detachedClaim; }
      tracked.deadlineAt = tracked.maxWallSeconds === null ? null : Date.now() + tracked.maxWallSeconds * 1000;
      if (tracked.deadlineCapAt !== null) tracked.deadlineAt = Math.min(tracked.deadlineAt ?? Infinity, tracked.deadlineCapAt);
      const { attachments: _initialImages, files: _initialFiles, ...base } = tracked.input;
      this.#scheduleExecution(tracked, { ...base, correlationId: `${base.correlationId}:reply:${tracked.replies}`, message: answer, allowQuestionReply: true });
      return this.#view(userId, taskId);
    });
    if (state.ended !== null) { await state.ended; return guarded(() => this.#view(userId, taskId)); }
    return view;
  }

  /** A native card click can answer only the exact host-issued question token, never a newer wait. */
  async replyQuestionChoice(userId: string, taskId: string, token: string, choiceIndex: number): Promise<PersonalTaskView> {
    return guarded(() => {
      const request = this.#store.readRequest(userId, taskId);
      const tracked = this.#tracked.get(taskId);
      // A task this process does not track is waiting exactly when its park record says so; the record holds the same token.
      const interaction = tracked !== undefined ? tracked.questionInteraction : this.#parkOf(taskId)?.interaction ?? null;
      const waiting = tracked !== undefined ? tracked.waitingForInput : interaction !== null;
      if (!waiting || interaction == null || interaction.token !== token) fail("CONFLICT");
      if (!Number.isSafeInteger(choiceIndex) || choiceIndex < 0 || choiceIndex >= interaction.choices.length) fail("INVALID_INPUT");
      // replyTask clears the wait synchronously, fencing concurrent clicks before any resume awaits.
      return this.replyTask(userId, taskId, request.revision, interaction.choices[choiceIndex]!);
    });
  }

  async #routeFollowup(requestId: string, route: FollowupRoute): Promise<void> {
    const binding = this.#followupCallbacks.get(requestId)?.get(route.followup_id);
    if (!binding?.routed) throw new Error("followup_unbound");
    // Keep the binding for replay: durable callbacks are idempotent and may be retried after a lost response.
    await binding.routed(route);
  }

  /** Owner input for a live desktop run. Direct steer reaches the next Runtime boundary without classification or a new run. */
  async steerApiTask(userId: string, taskId: string, inputId: string, message: string, options?: { continueDelivery: boolean; management: boolean }): Promise<DirectInputReceipt> {
    const request = guarded(() => this.#store.authoritativeRequest(userId, taskId));
    const conversation = apiConversationOf(request.source, userId);
    if (conversation === null) fail("NOT_FOUND");
    if (request.revokedAt !== null || !this.#isUserEnabled(userId)) fail("CONFLICT");
    const tracked = this.#tracked.get(taskId);
    if (tracked === undefined) {
      if (options?.continueDelivery !== true) return "deferred";
      const sourceId = mcpTaskMessageId(deliveryContinuationKey(taskId, inputId), []);
      const successor = this.#store.listApiConversationRequests(userId, 50, conversation).find(row => row.source.messageId === sourceId);
      if (successor === undefined) return "deferred";
      const run = this.#view(userId, successor.requestId);
      if (stripRenderedContext(run.input) !== message) fail("CONFLICT");
      return { previous: this.#view(userId, taskId), run };
    }
    let inputs = this.#directInputs.get(tracked);
    if (inputs === undefined) { inputs = new Map(); this.#directInputs.set(tracked, inputs); }
    const digest = createHash("sha256").update(message).digest("hex");
    const existing = inputs.get(inputId);
    if (existing !== undefined) {
      if (existing.digest !== digest) fail("CONFLICT");
      return existing.receipt;
    }
    if (tracked.deliveryInterrupt !== undefined || tracked.retired || tracked.final !== null || tracked.roundClosed || this.#parkOf(taskId) !== null) return "deferred";
    if (inputs.size >= 128) fail("CONFLICT");
    if (options?.continueDelivery === true && tracked.deliveryOutput !== undefined && tracked.executionWork !== undefined) {
      tracked.deliveryInterrupt = inputId;
      const receipt = this.#continueInterruptedDelivery(tracked, request, userId, conversation, inputId, message, options.management === true);
      inputs.set(inputId, { digest, receipt });
      return receipt;
    }
    const deliver = async (): Promise<DirectInputStatus> => {
      // Allow a brief window when a freshly-started run (for example an ACP CLI completing initialize + session/new)
      // has not yet published its runtimeRunId, so immediate follow-up messages steer cleanly instead of bouncing.
      if (!tracked.runtimeRunId && tracked.runtimeReady !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            tracked.runtimeReady.promise,
            new Promise<void>((resolve) => { timer = setTimeout(resolve, 6_000); }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      if (tracked.deliveryInterrupt !== undefined || tracked.retired || tracked.final !== null || tracked.roundClosed || !tracked.runtimeRunId || this.#parkOf(taskId) !== null) return "deferred";
      if (tracked.ownerRuntime) return tracked.ownerRuntime.steerDirect === undefined ? "unsupported" : await tracked.ownerRuntime.steerDirect(tracked.runtimeRunId!, message) ? "accepted" : "deferred";
      return tracked.ownerLink?.steerDirect && tracked.runRef ? await tracked.ownerLink.steerDirect(tracked.runRef, message) : "unsupported";
    };
    const receipt = deliver().then(status => {
      if (status === "accepted") {
        // Delivery cannot be undone. A closing log must not turn an admitted input into a retry.
        try { tracked.producer?.push([{ kind: "user.steer", inputId, text: message }]); } catch { /* the round already closed */ }
      } else if (status === "deferred") {
        // Nothing was delivered: the app may offer the message again, and those attempts must not use up this run's inputs.
        inputs.delete(inputId);
      }
      return status;
    });
    inputs.set(inputId, { digest, receipt });
    return receipt;
  }

  /** The checked execution is already over. Stop only its delivery, then admit a fresh turn once the original Runtime worker closes. */
  async #continueInterruptedDelivery(tracked: Tracked, request: PersonalAdmittedRequest, userId: string, conversation: string, inputId: string, message: string, management: boolean): Promise<DirectInputReceipt> {
    const key = deliveryContinuationKey(request.requestId, inputId);
    const session = apiConversationSessionKey(userId, request.agent.ownerAccountId, request.agent.agentId, conversation);
    this.#deliveryContinuations.set(session, mcpTaskMessageId(key, []));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stop = Promise.all([this.#cancelRun(tracked), tracked.executionWork!]).then(() => true);
      const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 7_000); });
      if (!await Promise.race([stop, deadline]) || !tracked.runtimeClosureProven || this.#revoked(tracked)) return "deferred";
      const previous = this.#view(userId, request.requestId);
      const interrupted = this.#terminalReason(request.requestId) === "reply_interrupted";
      if (previous.status !== "completed" && !interrupted) return "deferred";
      const bounded = (text: string, limit: number) => Array.from(cleanVisibleText(text)).slice(0, limit).join("");
      const context = [
        { kind: "note" as const, label: "Previous user request", text: bounded(stripRenderedContext(previous.input), 3_000) },
        { kind: "note" as const, label: "What the user has already seen from the preceding answer", text: bounded(previous.result?.text ?? "", 5_000) },
      ].filter(item => item.text !== "");
      const run = await this.createTask(userId, {
        agent: request.agent, input: renderRunInput(message, context), idempotencyKey: key,
      }, "mcp", { conversation, ...(management && request.source.agentApi?.management === true ? { agentApi: { management: true } } : {}) });
      return { previous, run };
    } finally {
      clearTimeout(timer);
      this.#deliveryContinuations.delete(session);
    }
  }

  /** Host-only channel ingress. Ownership is checked before even registering a callback. */
  async steerChannelTask(userId: string, taskId: string, raw: ConversationFollowup, onRouted?: (route: FollowupRoute) => Promise<void>): Promise<FollowupReceipt> {
    return this.#channelFollowup(userId, taskId, raw, false, false, onRouted);
  }

  /** Read-only classification never answers a question or approves/resumes an execution. */
  async classifyPausedChannelFollowup(userId: string, taskId: string, raw: ConversationFollowup): Promise<FollowupReceipt> {
    return this.#channelFollowup(userId, taskId, raw, true, false);
  }

  async classifyRetainedChannelFollowup(userId: string, taskId: string, raw: ConversationFollowup): Promise<FollowupReceipt> {
    const request = guarded(() => this.#store.authoritativeRequest(userId, taskId));
    if (!this.#isUserEnabled(userId)) fail("CONFLICT");
    const followup = conversationFollowupSchema.parse(raw);
    const tracked = this.#tracked.get(taskId);
    const runId = tracked?.runtimeRunId ?? request.runtimeAssignment?.runtimeRunId;
    if (!runId) throw new Error("followup_context_unavailable");
    let receipt: FollowupReceipt;
    if (this.#inProcess) {
      const runtime = tracked?.ownerRuntime ?? await this.#inProcess.runtime();
      if (!runtime.classifyRetainedFollowup) return {status:"unsupported",followupId:followup.id};
      try {
        receipt = {status:"accepted",followupId:followup.id,route:await runtime.classifyRetainedFollowup(runId,followup)};
      } catch (error) {
        if (error instanceof Error && error.message === "followup_model_unavailable") return {status:"unsupported",followupId:followup.id};
        throw error;
      }
    } else {
      const target = tracked?.target ?? this.#target(userId);
      const link = tracked?.ownerLink ?? (target && target !== "required" ? target.link() : null);
      if (!link?.classifyRetainedFollowup) return {status:"unsupported",followupId:followup.id};
      receipt = await link.classifyRetainedFollowup(runId,followup);
    }
    return followupReceiptSchema.parse(receipt);
  }

  /** Recover only an existing durable Runtime receipt; never replay uncertain work as new input. */
  async recoverChannelFollowup(userId: string, taskId: string, raw: ConversationFollowup, onRouted?: (route: FollowupRoute) => Promise<void>): Promise<FollowupReceipt> {
    return this.#channelFollowup(userId, taskId, raw, false, true, onRouted);
  }

  async #channelFollowup(userId: string, taskId: string, raw: ConversationFollowup, paused: boolean, recover: boolean, onRouted?: (route: FollowupRoute) => Promise<void>): Promise<FollowupReceipt> {
    const request = guarded(() => this.#store.authoritativeRequest(userId, taskId));
    const followup = conversationFollowupSchema.parse(raw);
    const tracked = this.#tracked.get(taskId);
    let bindings = this.#followupCallbacks.get(taskId);
    if (!bindings) { bindings = new Map(); this.#followupCallbacks.set(taskId, bindings); }
    const digest = createHash("sha256").update(JSON.stringify(followup)).digest("hex");
    const previous = bindings.get(followup.id);
    if (previous && previous.digest !== digest) fail("CONFLICT");
    const callback = onRouted ?? previous?.routed;
    const binding = { digest, dispatched: previous?.dispatched ?? false, ...(callback ? { routed: callback } : {}) };
    bindings.set(followup.id, binding);
    if (!recover && (request.revokedAt !== null || !this.#isUserEnabled(userId))) {
      // The coordinator persists "sent" before this call. Refusing before dispatch
      // must explicitly release that source; throwing leaves it waiting forever.
      // An earlier dispatch can have taken effect and still requires its receipt.
      if (binding.dispatched) return this.#channelFollowup(userId, taskId, followup, false, true, onRouted);
      return { status: "unconsumed", followupId: followup.id };
    }
    const unsupported = (): FollowupReceipt => ({ status: "unsupported", followupId: followup.id });
    let receipt: FollowupReceipt;
    if (recover) {
      const runId = tracked?.runtimeRunId ?? request.runtimeAssignment?.runtimeRunId;
      if (!runId) throw new Error("followup_receipt_unknown");
      if (this.#inProcess) {
        const runtime = tracked?.ownerRuntime ?? await this.#inProcess.runtime();
        if (!runtime.recoverFollowup) return unsupported();
        receipt = await runtime.recoverFollowup(runId, followup);
      } else {
        // Recovery is read-only even if executor configuration changed since admission.
        const target = tracked?.target ?? this.#target(userId);
        const link = tracked?.ownerLink ?? (target && target !== "required" ? target.link() : null);
        if (!link?.recoverFollowup) return unsupported();
        receipt = await link.recoverFollowup(runId, followup);
      }
    } else {
      if (!tracked || tracked.retired || tracked.final !== null) {
        // A prior call may have reached Runtime before its response was lost. Task closure is not a non-consumption receipt.
        if (previous?.dispatched) return this.#channelFollowup(userId, taskId, followup, false, true, onRouted);
        return { status: "deferred", followupId: followup.id };
      }
      // Dispatch preparation is not proof of non-consumption; caller retains the source for a later retry.
      if (!tracked.runtimeRunId) return { status: "retry", followupId: followup.id };
      if (tracked.ownerRuntime) {
        if (paused) {
          if (!tracked.ownerRuntime.classifyPausedFollowup) return unsupported();
          try {
            receipt = { status: "accepted", followupId: followup.id, route: await tracked.ownerRuntime.classifyPausedFollowup(tracked.runtimeRunId, followup) };
          } catch (error) {
            if (error instanceof Error && error.message === "followup_model_unavailable") return unsupported();
            throw error;
          }
        } else {
          if (!tracked.ownerRuntime.steerRun) return unsupported();
          binding.dispatched = true;
          receipt = await tracked.ownerRuntime.steerRun(tracked.runtimeRunId, followup);
        }
      } else {
        const link = tracked.ownerLink;
        if (tracked.roundClosed) {
          // The round is closed: the executor holds no record to address. A paused classification goes by Runtime run id; a steer
          // cannot land on a parked run, so it is retried once the pass sees the task as waiting.
          if (!paused) return { status: "retry", followupId: followup.id };
          if (!link?.classifyParkedFollowup) return unsupported();
          receipt = await link.classifyParkedFollowup(tracked.runtimeRunId, followup);
          receipt = followupReceiptSchema.parse(receipt);
          if (receipt.followupId !== followup.id) throw new Error("followup_receipt_invalid");
          return receipt;
        }
        const method = paused ? link?.classifyFollowup : link?.steerRun;
        if (!method || !link || !tracked.runRef) return unsupported();
        if (!paused) binding.dispatched = true;
        receipt = await method.call(link, tracked.runRef, followup);
      }
    }
    receipt = followupReceiptSchema.parse(receipt);
    if (receipt.followupId !== followup.id) throw new Error("followup_receipt_invalid");
    if (!paused && receipt.route && onRouted) await this.#routeFollowup(taskId, receipt.route);
    return receipt;
  }

  /** A channel message answering the question the task is parked on: reads the current revision itself, then replies as the owner. */
  async replyChannelTask(userId: string, taskId: string, message: string): Promise<PersonalTaskView> {
    const revision = guarded(() => this.#store.readRequest(userId, taskId)).revision;
    return this.replyTask(userId, taskId, revision, message);
  }

  /**
   * A direct write a model made through the chat port is recorded as an applied Change of its run (origin `model`), so the run view's
   * `changes` can show a receipt with undo. Host-written summary and rows; the model is told nothing of ids or digests.
   */
  #recordModelChange(tracked: Tracked, accountId: string, facts: AdminAppliedFacts): void {
    // Every invocable write is receipted, including the non-first-class ones (create_schedule): a standing approval lets those apply
    // through the gate without a card, and they must stay reviewable exactly like the rest.
    const spec = invocableTools().find(item => item.name === facts.tool);
    if (spec === undefined || spec.effect === "read") return;
    const { summary, display } = describeApplied(facts.tool, facts.args, facts.result, facts.prior);
    const ref = parseAgentRef(facts.args.ref);
    const revision = facts.result.revision;
    // A definition edit is undone by restoring the revision it started from; every other undo is an existing tool call.
    const byRevision = facts.tool === "update_agent" && facts.args.enabled === undefined && ref !== null && Number.isSafeInteger(facts.args.expectedRevision)
      && Number.isSafeInteger(revision) && (revision as number) > (facts.args.expectedRevision as number);
    const inverse = inverseCall(facts.tool, facts.args, facts.result, facts.prior);
    const undo: ChangeUndo | undefined = byRevision ? { ownerAccountId: accountId, agentId: ref!.agentId, before: facts.args.expectedRevision as number, after: revision as number }
      : inverse === null ? undefined : { tool: inverse.tool, args: inverse.args, ...(inverse.guard === undefined ? {} : { guard: inverse.guard }) };
    this.#selfApprovals.recordApplied({
      userId: this.#requesterUserId(tracked), requestId: tracked.requestId, origin: "model", kind: facts.tool === "update_agent" ? "agent_config" : "control_tool",
      tool: facts.tool, summary, display, ownerAccountId: accountId, agentId: facts.agentId ?? ref?.agentId ?? "", ...(undo === undefined ? {} : { undo }),
    });
  }

  /**
   * A self change the worker refused to write without the owner's acknowledgement becomes an approval of this task, and the call that
   * proposed it WAITS for the owner's decision. The model therefore never carries on with work that assumes the owner already agreed,
   * and the decision resumes this very call with what actually happened. A standing approval the owner granted for exactly this scope
   * (D5) applies the frozen change directly instead — same receipt and undo as a manual approval, no card, nothing waited.
   */
  /** A turn the Agent API group chat granted (`source.groupChat`); fails closed when the request cannot be read. */
  #isGroupChatRun(tracked: Tracked): boolean {
    try { return this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).source.groupChat !== undefined; } catch { return true; }
  }

  async #proposeAndAwaitSelfChange(tracked: Tracked, request: PersonalTaskRequest, operation: string, change: FrozenSelfChange, agentId: string = request.agent.agentId, ownerAccountId: string = request.agent.ownerAccountId): Promise<ChangeSettled> {
    const userId = this.#requesterUserId(tracked);
    const standingTool = change.kind === "control_tool" && change.control !== undefined ? change.control.tool : standingToolKey(operation);
    // The decider must be the owner (a shared run never auto-applies), the scope concrete, and the shape low-risk; anything else parks.
    // A group chat turn takes a standing approval only when nobody but the owner was ever in the group: other members' text would steer it.
    if ((!this.#isGroupChatRun(tracked) || !this.#chatOnly(tracked)) && userId === ownerAccountId && standingAutoAppliable(standingTool, agentId, change) && this.standingMatch(userId, ownerAccountId, agentId, standingTool) !== null) {
      const applied = await this.#applyStandingChange(tracked, operation, change, agentId, ownerAccountId);
      if (applied !== null) {
        return { standingApplied: true, status: "applied", ...("agent_revision" in applied ? { revision: applied.agent_revision } : {}), fields: [] };
      }
    }
    let labels = new Map<string, string>();
    if (change.items.some(item => item.field === "mcpServers")) {
      try { labels = new Map(this.#execution?.mcp?.list(request.agent.ownerAccountId).map(server => [server.serverId, server.label]) ?? []); } catch { /* ids are shown as is */ }
    }
    const approval = this.#selfApprovals.create({ userId, requestId: tracked.requestId, ownerAccountId, agentId, origin: "model", tool: operation,
      change: { ...change, items: annotateMcpApprovalItems(change.items, id => labels.get(id)) } });
    const fields = [...new Set(change.items.filter(item => item.tier === "confirm").map(item => item.field))].slice(0, 16);
    this.#note(tracked, "task.self_approval", "Agent 提议的变更会扩大它的能力，等待你在任务页确认", { operation, outcome: "awaiting_approval", approval: approval.approvalId, fields, expires_at: approval.expiresAt }, "warn");
    return { standingApplied: false, fields, ...(await this.#holdChange(tracked, approval)) };
  }

  /**
   * Parks the call that proposed `approval` until the owner decides it or it ends. The run says it is waiting while this holds; the
   * owner's decision resumes the same call with the real outcome, so nothing is resumed by a message the user has to type.
   * A hold does not survive a restart: the run is gone, and the Change stays in the inbox to be decided there.
   */
  #holdChange(tracked: Tracked, approval: SelfApprovalView): Promise<{ status: ChangeDecidedStatus; revision?: number; failureCode?: string; report?: string }> {
    return new Promise((resolve) => {
      let done = false;
      const hold = {
        requestId: tracked.requestId,
        settle: (result: { status: ChangeDecidedStatus; revision?: number; failureCode?: string; report?: string }): void => {
          if (done) return;
          done = true;
          clearInterval(poll);
          const held = this.#changeHolds.get(approval.approvalId);
          if (held !== undefined) {
            const next = held.filter(entry => entry !== hold);
            if (next.length === 0) this.#changeHolds.delete(approval.approvalId); else this.#changeHolds.set(approval.approvalId, next);
          }
          resolve(result);
          if (!this.#hasPendingWait(tracked)) void this.#emitRunStatus(tracked, "running");
        },
      };
      // The record's own expiry is the authority; a short poll notices it without holding a timer for the whole window.
      const poll = setInterval(() => { if (Date.now() >= approval.expiresAt) hold.settle({ status: "expired" }); }, CHANGE_HOLD_POLL_MS);
      (poll as { unref?: () => void }).unref?.();
      // Several calls may propose the same Change (a retry while it waits): every one of them waits for the one decision.
      const held = this.#changeHolds.get(approval.approvalId);
      if (held === undefined) this.#changeHolds.set(approval.approvalId, [hold]); else held.push(hold);
      void this.#emitRunStatus(tracked, "waiting_approval");
    });
  }

  /** Ends the hold on a Change with what actually became of it. A Change nobody holds any more is ignored. */
  #settleChangeHold(changeId: string, result: { status: ChangeDecidedStatus; revision?: number; failureCode?: string; report?: string }): void {
    const held = this.#changeHolds.get(changeId);
    if (held === undefined) return;
    this.#changeHolds.delete(changeId);
    for (const hold of held) hold.settle(result);
  }

  /** Ends every hold of a run (cancelled, revoked, or the run itself ended): nothing was written and nobody is left waiting. */
  #settleTaskChangeHolds(requestId: string, status: ChangeDecidedStatus = "cancelled"): void {
    for (const [changeId, held] of [...this.#changeHolds]) {
      const mine = held.filter(hold => hold.requestId === requestId);
      if (mine.length === 0) continue;
      const rest = held.filter(hold => hold.requestId !== requestId);
      if (rest.length === 0) this.#changeHolds.delete(changeId); else this.#changeHolds.set(changeId, rest);
      for (const hold of mine) hold.settle({ status });
    }
  }

  #hasChangeHold(requestId: string): boolean {
    for (const held of this.#changeHolds.values()) if (held.some(hold => hold.requestId === requestId)) return true;
    return false;
  }

  /** Ends the holds of a run whose Changes the store no longer lists as waiting; a Change still waiting keeps its hold. */
  #settleEndedChangeHolds(requestId: string): void {
    for (const [changeId, held] of [...this.#changeHolds]) {
      if (!held.some(hold => hold.requestId === requestId)) continue;
      const state = this.#selfApprovals.stateOf(changeId);
      if (state === null || state === "pending" || state === "approved") continue;
      this.#settleChangeHold(changeId, { status: state === "applied" ? "applied" : state === "rejected" ? "rejected" : state === "expired" ? "expired" : state === "stale" ? "stale" : "failed" });
    }
  }

  /**
   * Applies a frozen change under the owner's standing approval through the identical create → decide → run → finish path a manual
   * approval takes, so the digest, receipt and undo are the same and the Change is reviewable. Returns null when anything refuses or
   * fails, so the caller parks a fresh card instead (fail closed: a standing grant never forces a write through).
   */
  async #applyStandingChange(tracked: Tracked, operation: string, change: FrozenSelfChange, agentId: string, ownerAccountId: string): Promise<SelfUpdateConfigResult | { status: "applied" } | null> {
    const userId = this.#requesterUserId(tracked);
    let apply;
    try {
      const approval = this.#selfApprovals.create({ userId, requestId: tracked.requestId, ownerAccountId, agentId, origin: "model", tool: operation, change });
      apply = this.#selfApprovals.decide(userId, tracked.requestId, approval.approvalId, approval.revision, "approve");
    } catch { return null; }
    if (apply === null) return null;
    const done = await this.#runApproved(userId, apply);
    this.#selfApprovals.finish(apply.approvalId, done.outcome, finishDetail(done));
    if (done.outcome !== "applied") return null;
    if (done.revision !== undefined && (tracked.latestRevision === null || done.revision > tracked.latestRevision)) tracked.latestRevision = done.revision;
    this.#note(tracked, "task.self_management", "你已允许此类变更自动执行，本次已直接写入并留下可撤销的记录", { operation, outcome: "applied", standing: true, ...(done.revision === undefined ? {} : { agent_revision: done.revision }) });
    if (operation === "update_config" && done.revision !== undefined) {
      return { agent_revision: done.revision, effective: "future_run", changed: SELF_CONFIG_KEYS.filter(key => Object.hasOwn(change.patch, key)) };
    }
    return { status: "applied" };
  }

  /** The owner decides a self-change approval. Owner session only (the HTTP route), unexpired, CAS on the approval and on the Agent revision. */
  async #decideSelfApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject" | "approve_always", fields?: Record<string, string>, placement?: "here"): Promise<PersonalTaskView> {
    const request = guarded(() => this.#store.readRequest(userId, taskId));
    guarded(() => this.#sameMode(request));
    if (this.#execution === null || request.revokedAt !== null || !this.#isUserEnabled(userId)) fail("CONFLICT");
    // The decider must own the Agent the approval writes: the run's Agent for agent_self, the chat principal's own Agent for
    // voxloom_admin (a person managing their account while talking to someone else's shared Agent).
    const owner = this.#selfApprovals.ownerOf(userId, taskId, approvalId);
    if (owner === null) fail("NOT_FOUND");
    if (owner !== userId) fail("CONFLICT");
    let apply;
    try { apply = this.#selfApprovals.decide(userId, taskId, approvalId, expectedRevision, decision, fields, placement); } catch (error) {
      // A record that is no longer waiting has ended: the call parked on it is told so. One that still waits keeps its hold, so the
      // owner can decide it again with the revision it has now.
      const ended = this.#selfApprovals.stateOf(approvalId);
      if (ended === "expired") this.#settleChangeHold(approvalId, { status: "expired" });
      if (error instanceof SelfApprovalError) fail(selfApprovalFailure(error.code));
      throw error;
    }
    const ids = { userId, requestId: taskId };
    // The frozen call the owner approved needs no run to be applied. A run that has ended (or a process that restarted) cannot be told about it:
    // the run-side trace notes and the run's revision tracking are skipped, and the Change's outcome says so.
    const liveRun = this.#tracked.get(taskId);
    const runLive = liveRun !== undefined && liveRun.final === null;
    if (apply === null) {
      if (runLive) this.#note(ids, "approval.rejected", "你拒绝了 Agent 提议的变更，未做任何修改", { approval: approvalId }, "warn");
      this.#settleChangeHold(approvalId, { status: "rejected" });
      return guarded(() => this.#view(userId, taskId));
    }
    const done = await this.#runApproved(userId, apply, fields);
    const { outcome, revision } = done;
    this.#selfApprovals.finish(apply.approvalId, outcome, finishDetail(done, runLive ? {} : { runEnded: true }));
    // The call that proposed this Change resumes with what actually happened; nothing else has to be told.
    this.#settleChangeHold(apply.approvalId, { status: outcome, ...(revision === undefined ? {} : { revision }), ...(done.failureCode === undefined ? {} : { failureCode: done.failureCode }), ...reportOf(done) });
    if (!runLive) return guarded(() => this.#view(userId, taskId));
    if (apply.control !== undefined) {
      this.#note(ids, "task.self_management", outcome === "applied" ? "你批准了 Agent 提议的操作，已执行" : `Agent 提议的操作未执行：${outcome}`,
        { operation: "approval", tool: apply.control.tool, outcome,
          ...(done.failureCode === undefined ? {} : { failure_code: done.failureCode }),
          ...(done.failureMessage === undefined ? {} : { failure_message: done.failureMessage.slice(0, 200) }) },
        outcome === "applied" ? "info" : "warn");
      return guarded(() => this.#view(userId, taskId));
    }
    const tracked = this.#tracked.get(taskId);
    if (revision !== undefined && tracked && (tracked.latestRevision === null || revision > tracked.latestRevision)) tracked.latestRevision = revision;
    this.#note(ids, "task.self_management", outcome === "applied" ? "你批准了 Agent 提议的变更，已写入，对之后的运行生效" : `Agent 提议的变更未写入：${outcome}`,
      { operation: "approval", outcome, ...(revision === undefined ? {} : { agent_revision: revision }),
        ...(done.failureCode === undefined ? {} : { failure_code: done.failureCode }),
        ...(done.failureMessage === undefined ? {} : { failure_message: done.failureMessage.slice(0, 200) }) },
      outcome === "applied" ? "info" : "warn");
    return guarded(() => this.#view(userId, taskId));
  }

  /** Performs what an owner approved: re-runs a frozen control call as the owner, or writes the frozen Agent patch with its confirm keys. Never throws. */
  async #runApproved(userId: string, apply: NonNullable<ReturnType<SelfApprovals["decide"]>>, fields?: Record<string, string>): Promise<ApprovedOutcome> {
    if (apply.kind === "agent_create" || apply.kind === "agent_delete") {
      const wiring = this.#admin;
      if (wiring === null || wiring.tenant === null) return { outcome: "failed", failureCode: "admin_unavailable" };
      const principal: ControlPrincipal = { userId, displayName: this.#ownerDisplayName?.(userId) ?? userId, preset: "management", channel: "chat", ownerConfirmed: true };
      try {
        if (apply.kind === "agent_create") {
          const raw: Record<string, unknown> = { ...apply.patch };
          const workspaceRoot = typeof raw.workspaceRoot === "string" ? raw.workspaceRoot : undefined;
          delete raw.workspaceRoot;
          const configuration = agentConfiguration(raw, { preserveNested: true });
          if (workspaceRoot !== undefined) {
            configuration.workspaceDirectories = [
              { kind: "path", path: workspaceRoot, access: "read_write", isDefault: true },
              { kind: "home", path: "", access: "read_write", isDefault: false },
            ];
          }
          const result = await wiring.tenant.invoke(principal, "create_agent", {
            name: raw.name, ...(raw.model === undefined ? {} : { model: raw.model }),
            ...(raw.instructions === undefined ? {} : { instructions: raw.instructions }),
            ...(typeof raw.a2aPublished === "boolean" ? { a2aPublished: raw.a2aPublished } : {}),
            configuration, idempotencyKey: apply.approvalId,
          });
          const payload = typeof result.payload === "object" && result.payload !== null ? result.payload as Record<string, unknown> : {};
          if (!result.isError) return { outcome: "applied", ...(Number.isSafeInteger(payload.revision) ? { revision: payload.revision as number } : {}) };
          const code = typeof payload.code === "string" ? payload.code : "self_failed";
          return code === "revision_conflict" ? { outcome: "stale" } : { outcome: "failed", failureCode: code, ...(typeof payload.message === "string" ? { failureMessage: payload.message } : {}) };
        }
        const result = await wiring.tenant.invoke(principal, "delete_agent", { ref: apply.patch.ref, expectedRevision: apply.expectedRevision });
        const payload = typeof result.payload === "object" && result.payload !== null ? result.payload as Record<string, unknown> : {};
        if (!result.isError) return { outcome: "applied" };
        const code = typeof payload.code === "string" ? payload.code : "self_failed";
        return code === "revision_conflict" ? { outcome: "stale" } : { outcome: "failed", failureCode: code, ...(typeof payload.message === "string" ? { failureMessage: payload.message } : {}) };
      } catch { return { outcome: "failed", failureCode: "self_failed" }; }
    }
    if (apply.control !== undefined) {
      // Re-run the frozen call as the owner with the host-only confirmation flag; a tenant tool carries it in the principal the worker
      // trusts only from this parent.
      try {
        const wiring = this.#admin;
        const principal: ControlPrincipal = { userId, displayName: this.#ownerDisplayName?.(userId) ?? userId, preset: "management", channel: "chat", ...(this.#isOperatorAccount(userId) ? { operator: true as const } : {}) };
        const result = await dispatchChangeTool(wiring, principal, apply.control.tool, apply.control.args, {
          fields, ...(apply.control.definitionFingerprint === undefined ? {} : { definitionFingerprint: apply.control.definitionFingerprint }),
        });
        if (result === null) return { outcome: "failed" };
        const payload = typeof result.payload === "object" && result.payload !== null ? result.payload as Record<string, unknown> : {};
        const code = result.isError ? payload.code : undefined;
        if (!result.isError) return { outcome: "applied", ...(typeof payload.next === "string" ? { next: payload.next } : {}), ...(Number.isSafeInteger(payload.revision) ? { revision: payload.revision as number } : {}) };
        return code === "revision_conflict" || code === "skill_changed" ? { outcome: "stale" } : { outcome: "failed", ...(typeof code === "string" ? { failureCode: code } : {}), ...(typeof payload.message === "string" ? { failureMessage: payload.message } : {}) };
      } catch { return { outcome: "failed" }; }
    }
    try {
      if (this.#updateAgent === undefined) throw new Error("self_unavailable");
      const response = await this.#updateAgent(apply.ownerAccountId, apply.agentId,
        { expectedRevision: apply.expectedRevision, patch: apply.patch, acknowledged: apply.confirmKeys, actor: userId, dryRun: false });
      const body = typeof response.body === "object" && response.body !== null ? response.body as Record<string, unknown> : {};
      if (response.status === 200 && Number.isSafeInteger(body.revision) && (body.revision as number) >= 1) return { outcome: "applied", revision: body.revision as number };
      if (response.status === 409 && body.code === "revision_conflict") return { outcome: "stale" };
      return { outcome: "failed", ...(typeof body.code === "string" ? { failureCode: body.code } : {}), ...(typeof body.message === "string" ? { failureMessage: body.message } : {}) };
    } catch { return { outcome: "failed" }; }
  }

  /** The owner's declared MCP servers for one published entry; never a fabricated group or installation. */
  #mcpEntryMcpLayer(request: PersonalAdmittedRequest): PersonalSharedMcpLayer | null {
    const ref = request.source.mcpEntry;
    if (ref === undefined) return null;
    const entry = this.#mcpEntries.get(ref.ownerAccountId, ref.agentId);
    // A stale or withdrawn binding must fail closed: falling through to the caller's own MCP scope would impersonate
    // the caller's personal account for a task that was admitted under the publisher's grant.
    if (entry === null || entry.entryId !== ref.entryId || entry.revision !== ref.revision || entry.fingerprint !== ref.fingerprint
      || !entry.enabled || !this.#isUserEnabled(entry.ownerAccountId)) throw new Error("personal_shared_scope_required");
    if (entry.capabilities.mcp.length === 0) return null;
    const tools = new Map(entry.capabilities.mcp.map(server => [server.serverId, new Map(server.tools.map(tool => [tool.name, tool.level] as const))] as const));
    const live = () => {
      try {
        const current = this.#mcpEntries.get(ref.ownerAccountId, ref.agentId);
        return current !== null && current.entryId === ref.entryId && current.revision === ref.revision
          && current.fingerprint === ref.fingerprint && current.enabled && this.#isUserEnabled(ref.ownerAccountId);
      } catch { return false; }
    };
    return {
      installationId: `mcp-entry:${entry.entryId}`, ownerAccountId: entry.ownerAccountId, principalAccountId: entry.ownerAccountId,
      serverIds: [...tools.keys()], sourceLabel: this.#ownerDisplayName?.(entry.ownerAccountId) ?? "发布者",
      ownServerIds: [], restrict: { tools, maxWriteCalls: 4, maxHighCalls: 2, maxCalls: 16, maxResultChars: 32_768,
        guard(serverId, tool) {
          if (!live()) return false;
          const access = tools.get(serverId);
          return access !== undefined && (tool === null || access.has(tool));
        } },
      hourlyLimitReached: () => false,
      audit: () => { /* MCP calls are audited by the mount host; entry lifecycle is revisioned in its own store. */ },
    };
  }

  /** The publish entry's plugin capabilities, served by the owner's connections through the existing broker. */
  #mcpEntryPluginLayer(request: PersonalAdmittedRequest): PersonalSharedPluginLayer | null {
    const ref = request.source.mcpEntry;
    if (ref === undefined) return null;
    const entry = this.#mcpEntries.get(ref.ownerAccountId, ref.agentId);
    if (entry === null || entry.entryId !== ref.entryId || entry.revision !== ref.revision || entry.fingerprint !== ref.fingerprint
      || !entry.enabled || !this.#isUserEnabled(entry.ownerAccountId)) throw new Error("personal_shared_scope_required");
    if (entry.capabilities.plugins.length === 0) return null;
    const plugins = new Map(entry.capabilities.plugins.map(item => [item.pluginId, item.level] as const));
    const live = () => {
      try {
        const current = this.#mcpEntries.get(ref.ownerAccountId, ref.agentId);
        return current !== null && current.entryId === ref.entryId && current.revision === ref.revision
          && current.fingerprint === ref.fingerprint && current.enabled && this.#isUserEnabled(ref.ownerAccountId);
      } catch { return false; }
    };
    return {
      installationId: `mcp-entry:${entry.entryId}`, hostAccountId: entry.ownerAccountId, sourceAccountId: entry.ownerAccountId,
      sourceLabel: this.#ownerDisplayName?.(entry.ownerAccountId) ?? "发布者", plugins, fingerprint: entry.fingerprint,
      check(pluginId, level) {
        if (!live()) return { ok: false, reason: "share_withdrawn" };
        const ceiling = plugins.get(pluginId);
        if (ceiling === undefined) return { ok: false, reason: "plugin_not_shared" };
        return shareLevelRank(level) > shareLevelRank(ceiling) ? { ok: false, reason: "level_above_confirmed" } : { ok: true };
      },
      audit: row => { try { this.#mcpEntryAudit?.(row); } catch { /* audit never authorizes or blocks a call */ } },
    };
  }

  /** The group's shared MCP layer for a member's own DingTalk run; null for any other task (delegated, direct, no installation, nothing shared). */
  #sharedMcpLayer(tracked: Tracked, request: PersonalAdmittedRequest): PersonalSharedMcpLayer | null {
    if (request.source.mcpEntry !== undefined) return this.#mcpEntryMcpLayer(request);
    if (request.source.provider === "digital_twin") {
      const twin = request.source.digitalTwin;
      if (!twin || !this.#twinAuthorityLive(request)) throw new Error("digital_twin_authority_changed");
      const group = this.#resolveTwinGroup(twin);
      if (!group) throw new Error("digital_twin_authority_changed");
      const host = this.#execution?.mcp;
      if (group.shareScope.mcp.length === 0) return null;
      if (!host || !this.#execution) throw new Error("personal_mcp_unavailable");
      const serverValid = (serverId: string, fingerprint: string) => {
        try {
          const config = readSettings(prepareAccountTenant(this.#execution!.paths, twin.identity.ownerAccountId).paths).mcpServers.find(item => item.serverId === serverId) ?? null;
          const ready = host.list(twin.identity.ownerAccountId).some(item => item.serverId === serverId && item.credentialConfigured);
          return sharedMcpEntryStatus({ fingerprint }, { config, credentialConfigured: ready }) === "active";
        } catch { return false; }
      };
      const layer = createTwinSharedMcpLayer({ group, ownerAccountId: twin.identity.ownerAccountId, isLive: () => this.#twinAuthorityLive(request), serverValid,
        hourlyLimitReached: level => {
          try { return this.#store.digitalTwins().countMcpApproved(twin.identity, group.id, level, Date.now() - 3_600_000) >= (level === "high" ? SHARED_MCP_HIGH_HOURLY_LIMIT : SHARED_MCP_WRITE_HOURLY_LIMIT); }
          catch { return true; }
        },
        audit: detail => {
          if (!detail.approvalId) return;
          const fingerprint = group.shareScope.mcp.find(item => item.serverId === detail.serverId)?.fingerprint;
          if (!fingerprint) throw new Error("digital_twin_mcp_invalid");
          this.#store.digitalTwins().recordMcpDecision({ identity: twin.identity, groupId: group.id, approvalId: detail.approvalId, serverId: detail.serverId, tool: detail.tool, fingerprint, level: detail.level, outcome: detail.outcome, at: Date.now() });
        } });
      return layer.serverIds.length === 0 ? null : layer;
    }
    const port = this.#sharedMcp;
    const ref = tracked.installationRef;
    if (port === undefined || ref === null || (request.source.provider !== "dingtalk" && !request.source.schedule)) return null;
    const requester = tracked.authority.requester;
    const senderSubjectId = requester.kind === "channel_member" ? requester.sender.subjectId
      : requester.kind === "schedule" ? this.#scheduleConversations?.ports.ledger.findScheduleIntake(request.source.schedule!.scheduleId, request.source.schedule!.scheduledFor)?.sender.subjectId : undefined;
    if (senderSubjectId === undefined) return null;
    try {
      return port.forRun({ installation: ref, senderAccountId: principalAccountId(tracked.authority), senderSubjectId });
    } catch {
      return null;
    }
  }

  /**
   * Held write/high calls on the shared servers: the member confirms privately (the same 「确认 CODE」 reply as for their own servers), the
   * hourly limit of the installation applies, and every step is audited like the in-group router does.
   */
  #sharedConfirmation(layer: PersonalSharedMcpLayer): McpConfirmationPort {
    return { request: async input => {
      const level = input.level === "high" ? "high" : "write";
      const tracked = this.#tracked.get(input.runRef);
      const senderId = tracked === undefined ? "" : (tracked.authority.requester.kind === "channel_member" ? tracked.authority.requester.sender.subjectId : tracked.authority.requester.kind === "twin_member" ? tracked.authority.requester.openDingTalkId : "");
      const base = { senderId, serverId: input.serverId, tool: input.tool, inboxId: input.runRef, argsSummary: input.argsSummary, level } as const;
      if (layer.hourlyLimitReached(level)) { layer.audit({ ...base, outcome: "hourly_limit" }); return "rejected"; }
      layer.audit({ ...base, outcome: "requested" });
      let approvalId: string | undefined;
      const outcome = await this.#confirmMcpTool(input, layer.sourceLabel, id => { approvalId = id; });
      try { layer.audit({ ...base, outcome, ...(approvalId === undefined ? {} : { approvalId }) }); }
      catch { return "rejected"; }
      return outcome;
    } };
  }

  /** The group's shared plugin layer for a member's own DingTalk run; null for any other task (direct, no installation, nothing shared). */
  #sharedPluginLayer(tracked: Tracked, request: PersonalAdmittedRequest): PersonalSharedPluginLayer | null {
    if (request.source.mcpEntry !== undefined) return this.#mcpEntryPluginLayer(request);
    if (request.source.provider === "digital_twin") {
      const twin = request.source.digitalTwin;
      if (!twin || !this.#twinAuthorityLive(request)) throw new Error("digital_twin_authority_changed");
      const group = this.#resolveTwinGroup(twin);
      if (!group) throw new Error("digital_twin_authority_changed");
      return createTwinSharedPluginLayer({ group, dwsSlot: dwsSlotForIdentity(this.#store,twin.identity), ownerAccountId: twin.identity.ownerAccountId, isLive: () => this.#twinAuthorityLive(request) });
    }
    const port = this.#sharedPlugins;
    const ref = tracked.installationRef;
    if (port === undefined || ref === null || this.#rehearsal || (request.source.provider !== "dingtalk" && !request.source.schedule) || (tracked.authority.requester.kind !== "channel_member" && tracked.authority.requester.kind !== "schedule")) return null;
    return port.forRun({ installation: ref, senderAccountId: principalAccountId(tracked.authority) });
  }

  /** The sentence that tells the model how the group's shared plugins work in this run (null: none shared). */
  #sharedPluginSentence(tracked: Tracked): string | undefined {
    const layer = tracked.sharedPlugins;
    if (layer === null) return undefined;
    const plugins = [...layer.plugins].map(([id, level]) => `${id}（${level === "read" ? "只读" : level === "write" ? "含写，共享人已确认" : "含高危写，共享人已确认"}）`).join("、");
    if (layer.installationId.startsWith("mcp-entry:")) {
      return `本发布入口配置了共享身份「${layer.sourceLabel}」，已授权插件：${plugins || "无"}。结果只返回当前调用者的任务，不进入发布者的历史。只按入口声明的级别执行；超出级别、未共享、入口撤销或发布者账号不可用时明确说明，禁止改用调用者个人账号或编造授权。`;
    }
    const knowledge = tracked.knowledge?.grant.kbIds.length ?? 0;
    const knowledgeRule = knowledge > 0
      ? `本群获准使用共享人指定的 ${knowledge} 个知识库（只读），只可引用这些知识库；不使用未共享的个人连接、个人 MCP 或其他个人知识库。`
      : "不使用发起人的个人连接、个人 MCP 或个人知识库。";
    return `本群配置了共享身份「${layer.sourceLabel}」，已授权插件：${plugins || "无"}。本轮仅按群共享权限执行，包括共享人本人发起的任务，结果默认公开在本群。${knowledgeRule}超出共享级别、未共享、授权变更或共享帐号不可用时，明确说明原因并请共享人调整群共享配置，禁止偷偷切换个人帐号。完整身份授权（high）的插件通过通用命令执行，不按旧版动作清单逐条开放；可自行使用帮助选择所需功能。只读或未确认的既有共享不自动扩大。不要建议成员登录个人账号绕过身份边界。业务结果默认回原群；只有用户明确要求定时私发给自己时，才使用宿主绑定本次发起人的 initiator 投递位置，仍由当前通道机器人发送，不切换个人账号。`;
  }

  /** Whether the group's share currently lets the member's run use `actionId` through the sharer (read model for inspection; caps not counted). */
  #sharedAllows(tracked: Tracked, actionId: string): boolean {
    const layer = tracked.sharedPlugins;
    if (layer === null) return false;
    try {
      const provider = catalogAction(actionId).provider;
      if (!layer.plugins.has(provider) || !layer.check(provider, shareLevelOfAction(actionId)).ok) return false;
      const slot=provider==="dws" ? layer.dwsSlot??provider : provider;
      const account = this.#store.accounts(layer.sourceAccountId).find(item => item.provider === slot);
      const capability = catalogAction(actionId).requiredCapability;
      return account !== undefined && account.state === "connected" && account.capabilities.some(item => item.id === capability && item.ready);
    } catch { return false; }
  }

  /** A configured group share is authoritative; every phase revalidates caller and source authority. */
  #delegatingPort(inner: PersonalExecutionPort): PersonalExecutionPort {
    const ownerOf = (binding: unknown): Tracked | undefined => {
      const ref = (binding as { admissionRef?: unknown } | null)?.admissionRef;
      if (typeof ref !== "string") return undefined;
      for (const tracked of this.#tracked.values()) if (tracked.ref === ref) return tracked;
      return undefined;
    };
    const providerOf = (actionId: string): string | null => { try { return catalogAction(actionId).provider; } catch { return null; } };
    const traceRoute = (tracked: Tracked, layer: PersonalSharedPluginLayer, actionId: string, provider: string, level: "read" | "write" | "high", identity: "shared" | "self",
      reason: "shared_plugin_read" | "shared_confirmed" | "self_connected" | "refused_shared_plugin" | "budget", outcome: "ok" | "refused_level" | "rejected" | "expired" | "budget_exceeded" | "revoked" | "upstream_error"): void => {
      const step = toolRouteStep({ tool: actionId, server: provider, level, identity, reason, outcome,
        principalAccountId: identity === "shared" ? layer.sourceAccountId : principalAccountId(tracked.authority), requesterSubjectId: requesterDetail(tracked.authority.requester).subject_id });
      this.#note(tracked, "tool.route", step.title, step.detail, step.level);
    };
    const audit = (tracked: Tracked, layer: PersonalSharedPluginLayer, actionId: string, provider: string, level: string, outcome: string, detail?: Record<string, unknown>): void => {
      layer.audit({ correlationId: tracked.correlationId, runRef: tracked.requestId, installationId: layer.installationId, pluginId: provider, actionId, level, outcome,
        principalAccountId: layer.sourceAccountId, requesterSubjectId: requesterDetail(tracked.authority.requester).subject_id, ...(detail === undefined ? {} : { detail }) });
    };
    const actionDigest = (action: Parameters<PersonalExecutionPort["authorize"]>[2]): string => {
      const prepared = preparePersonalAction(action.actionId, action.arguments);
      return `${prepared.actionId}:${prepared.argumentsDigest}`;
    };
    const callerRefusal = (tracked: Tracked, ctx: Parameters<PersonalExecutionPort["authorize"]>[1], actionId: string): string | null => {
      if (tracked.final !== null || tracked.retired || this.#revoked(tracked) || !this.#isUserEnabled(principalAccountId(tracked.authority))) return "personal_request_revoked";
      if (ctx.signal.aborted) return "personal_authorization_aborted";
      if (ctx.deadlineAt !== null && Date.now() >= ctx.deadlineAt) return "personal_deadline_exceeded";
      try {
        const { assignment } = this.#store.assertRuntimeConnection(tracked.claim, tracked.connection);
        if (assignment.runtimeRunId !== ctx.runtimeRunId || assignment.executionRunId !== ctx.executionRunId) return "personal_binding_invalid";
        if (!this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).policy.actionIds.includes(actionId as PersonalActionId)) return "personal_shared_scope_required";
      } catch { return "personal_shared_scope_required"; }
      return null;
    };
    const self = this;
    const deny = (code: string): PersonalAuthorityDecision => ({ status: "deny", code } as PersonalAuthorityDecision);
    return {
      bindRun: (...args) => inner.bindRun(...args),
      authorize: async (binding, ctx, action, phase) => {
        const tracked = ownerOf(binding);
        const layer = tracked?.sharedPlugins ?? null;
        const provider = providerOf(action.actionId);
        if (tracked === undefined || layer === null) return inner.authorize(binding, ctx, action, phase);
        const refusal = callerRefusal(tracked, ctx, action.actionId);
        if (refusal !== null) return deny(refusal);
        if (provider === null) return deny("personal_action_invalid");
        let digest: string;
        try { digest = actionDigest(action); } catch { return deny("personal_action_invalid"); }
        let route = tracked.routes.get(ctx.callId);
        if (route === undefined) {
          const level = shareLevelOfAction(action.actionId);
          if (phase !== "pre") return deny("personal_shared_scope_required");
          {
            const check = layer.check(provider, level);
            const counts = tracked.delegatedCalls;
            if (!check.ok) {
              // Sharing is the complete authority for this group; never fall back to the caller.
              route = { route: "refused", deny: "personal_shared_scope_required" };
              traceRoute(tracked, layer, action.actionId, provider, level, "shared", "refused_shared_plugin", "refused_level");
              audit(tracked, layer, action.actionId, provider, level, `refused_${check.reason}`);
            } else if (counts.total >= DELEGATED_CALL_LIMIT || (level !== "read" && counts.write >= DELEGATED_WRITE_LIMIT) || (level === "high" && counts.high >= DELEGATED_HIGH_LIMIT)) {
              route = { route: "refused", deny: "personal_delegated_limit" };
              traceRoute(tracked, layer, action.actionId, provider, level, "shared", "budget", "budget_exceeded");
              audit(tracked, layer, action.actionId, provider, level, "budget_exceeded");
            } else {
              counts.total += 1;
              if (level !== "read") counts.write += 1;
              if (level === "high") counts.high += 1;
              route = { route: "shared", actionDigest: digest, provider, level, confirmed: false, executed: false };
            }
          }
          tracked.routes.set(ctx.callId, route);
          if (route.route === "shared" && level !== "read") {
            // The sharer confirmed this level when sharing; the MEMBER still confirms each write privately before it runs under the sharer.
            let summary = action.actionId;
            try { const prepared = preparePersonalAction(action.actionId, action.arguments); summary = `${prepared.targetSummary}；${prepared.effectSummary}`; } catch { /* the id is enough */ }
            audit(tracked, layer, action.actionId, provider, level, "requested");
            const answer = await this.#confirmMcpTool({ runRef: tracked.requestId, serverId: provider, tool: action.actionId, argsSummary: summary.slice(0, 500), level: level as "write" | "high", signal: ctx.signal }, layer.sourceLabel);
            if (answer !== "approved") {
              route = { route: "refused", deny: answer === "rejected" ? "personal_approval_rejected" : "personal_approval_expired" };
              tracked.routes.set(ctx.callId, route);
              traceRoute(tracked, layer, action.actionId, provider, level, "shared", "refused_shared_plugin", answer);
              audit(tracked, layer, action.actionId, provider, level, answer);
            } else {
              route.confirmed = true;
              audit(tracked, layer, action.actionId, provider, level, "approved");
            }
          }
          if (route.route === "shared") {
            traceRoute(tracked, layer, action.actionId, provider, level, "shared", level === "read" ? "shared_plugin_read" : "shared_confirmed", "ok");
          }
        }
        const currentRefusal = callerRefusal(tracked, ctx, action.actionId);
        if (currentRefusal !== null) return deny(currentRefusal);
        if (route.route === "refused") return deny(route.deny ?? "personal_shared_scope_required");
        if (route.actionDigest !== digest) return deny("personal_operation_conflict");
        // shared: every phase re-reads the share, so withdrawing or changing it revokes a call in flight.
        if (!layer.check(route.provider, route.level).ok) return deny("personal_authority_changed");
        if (phase === "pre" || phase === "post" || phase === "replay") return { status: "allow", proofDigest: delegatedProof(ctx.callId, phase) } as PersonalAuthorityDecision;
        return deny("personal_authority_changed");
      },
      execute: async function* (binding, ctx, action) {
        const tracked = ownerOf(binding);
        const route = tracked?.routes.get(ctx.callId);
        const layer = tracked?.sharedPlugins ?? null;
        if (tracked === undefined || layer === null) { yield* inner.execute(binding, ctx, action); return; }
        const fail = (code: string): PersonalExecutionEvent => ({ kind: "failed", payload: { error_code: code } } as PersonalExecutionEvent);
        const refusal = callerRefusal(tracked, ctx, action.actionId);
        if (refusal !== null) { yield fail(refusal); return; }
        if (route === undefined || route.route !== "shared") { yield fail(route?.deny ?? "personal_shared_scope_required"); return; }
        try { if (route.actionDigest !== actionDigest(action)) { yield fail("personal_operation_conflict"); return; } }
        catch { yield fail("personal_action_invalid"); return; }
        if (route.executed) { yield fail("personal_operation_already_executed"); return; }
        route.executed = true;
        if (!layer.check(route.provider, route.level).ok || tracked.final !== null || tracked.retired) { yield fail("personal_authority_changed"); audit(tracked, layer, action.actionId, route.provider, route.level, "revoked"); return; }
        const delegated = self.#delegated;
        const request = self.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
        let outcome = "unknown";
        if (delegated === null) { yield fail("personal_delegated_unavailable"); audit(tracked, layer, action.actionId, route.provider, route.level, "failed", { code: "personal_delegated_unavailable" }); return; }
        let terminal: PersonalExecutionEvent | null = null;
        try {
          for await (const event of delegated.execute({
            sender: { requestId: tracked.requestId, agent: request.agent, source: request.source, correlationId: tracked.correlationId,
              requester: requesterDetail(tracked.authority.requester) as unknown as Record<string, unknown> },
            layer: { installationId: layer.installationId, hostAccountId: layer.hostAccountId, sourceAccountId: layer.sourceAccountId, plugins: new Set(layer.plugins.keys()) },
            ctx, action, confirmedWrite: route.confirmed,
            revalidate: () => callerRefusal(tracked, ctx, action.actionId)
              ?? (layer.check(route.provider, route.level).ok ? null : "personal_shared_scope_required"),
          })) {
            if ((event as { kind?: string }).kind !== "progress") terminal = event;
            yield event;
          }
        } catch { /* the effect may have started: fall through to the uncertain terminal */ }
        const kind = terminal === null ? "unknown_outcome" : String((terminal as { kind?: unknown }).kind);
        if (terminal === null) yield { kind: "unknown_outcome", payload: { error_code: "personal_driver_failed" } } as PersonalExecutionEvent;
        const code = (terminal as { payload?: { error_code?: unknown } } | null)?.payload?.error_code;
        outcome = kind === "completed" ? "ok" : kind === "failed" ? "failed" : kind;
        audit(tracked, layer, action.actionId, route.provider, route.level, outcome, typeof code === "string" ? { code } : undefined);
      },
    };
  }

  /** A held write-tier MCP call: ask the requester, wait for the answer, and never default to yes. */
  async #confirmMcpTool(input: Parameters<McpConfirmationPort["request"]>[0], via?: string, onCreated?: (approvalId: string) => void): Promise<"approved" | "rejected" | "expired"> {
    const tracked = this.#tracked.get(input.runRef);
    if (!tracked || tracked.final !== null || tracked.retired || this.#revoked(tracked)) return "expired";
    let agentName = "Agent";
    try {
      const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
      const definition = this.#execution === null ? null : loadTenantAgentDefinition(this.#execution.paths, request.agent);
      if (definition !== null) agentName = definition.displayName;
    } catch { /* the generic name is enough */ }
    // A shared tool runs under the sharer's identity: the confirmation names it, so the member knows whose account the write uses.
    if (via !== undefined) agentName = `${agentName}（使用群共享的「${via}」身份）`;
    const { view, settled } = this.#mcpApprovals.create({
      userId: this.#requesterUserId(tracked), requestId: tracked.requestId, agentName, serverId: input.serverId, tool: input.tool, argsSummary: input.argsSummary,
      level: input.level, reason: input.reason,
    });
    onCreated?.(view.approvalId);
    const onAbort = () => this.#mcpApprovals.abandon(view.approvalId);
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener("abort", onAbort, { once: true });
    this.#note(tracked, "task.waiting_for_approval", view.level === "high" ? "等待你确认一项高风险操作（MCP 工具）" : "等待你确认一项写操作（MCP 工具）", { approval: view.approvalId, server_id: view.serverId, tool: view.tool, level: view.level, expires_at: view.expiresAt, requester: requesterDetail(tracked.authority.requester) }, "warn");
    // Agent API clients (Flybots, CLI) have no channel coordinator polling the task view: emit the run status event directly
    // so the open SSE stream wakes them immediately to fetch `mcpApprovals` and show the in-app approval card.
    if (!input.signal.aborted) await this.#emitRunStatus(tracked, "waiting_approval");
    try { this.#agentCalls?.onChildHold(tracked.requestId, "waiting_for_approval"); } catch { /* observation only */ }
    try {
      return await settled;
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      try { this.#agentCalls?.onChildResumed(tracked.requestId); } catch { /* observation only */ }
      if (!this.#hasPendingWait(tracked)) void this.#emitRunStatus(tracked, "running");
    }
  }

  #hasPendingWait(tracked: Tracked): boolean {
    if (tracked.waitingForInput) return true;
    if (tracked.authorityPark !== undefined && tracked.roundClosed) return true;
    if (this.#waiters?.pending(tracked.requestId) != null) return true;
    if (this.#mcpApprovals.hasPending(tracked.requestId)) return true;
    if (this.#hasChangeHold(tracked.requestId)) return true;
    return false;
  }

  async #emitRunStatus(tracked: Tracked, code: "running" | "waiting_approval" | "waiting_account"): Promise<void> {
    if (tracked.final !== null || tracked.retired || this.#revoked(tracked)) return;
    const sink = tracked.sink ?? this.taskEventSink(tracked.requestId, principalAccountId(tracked.authority));
    if (sink === null) return;
    try {
      await sink.writeParentEvent({ kind: "status", code }, { taskId: tracked.requestId, runRound: tracked.runRound, sourceSeq: 0 });
    } catch { /* status notification is best effort */ }
  }

  #decideMcpApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject"): PersonalTaskView {
    return guarded(() => {
      this.#sameMode(this.#store.readRequest(userId, taskId));
      const live = this.#tracked.get(taskId);
      if (!live || live.final !== null) fail("CONFLICT");
      try { this.#mcpApprovals.decide(userId, taskId, approvalId, expectedRevision, decision); } catch (error) {
        if (error instanceof McpApprovalError) fail(error.code === "not_found" ? "NOT_FOUND" : "CONFLICT");
        throw error;
      }
      this.#note({ userId, requestId: taskId }, decision === "approve" ? "approval.approved" : "approval.rejected", decision === "approve" ? "你批准了一项写操作" : "你拒绝了一项写操作", { approval: approvalId }, decision === "approve" ? "info" : "warn");
      return this.#view(userId, taskId);
    });
  }

  /**
   * The requester's channel reply 「确认 CODE」/「取消 CODE」: decides the task's pending MCP confirmation that carries this code.
   * False when the task is not live, is not this user's, or no pending confirmation has the code.
   */
  async decideMcpConfirmation(userId: string, taskId: string, code: string, decision: "approve" | "reject"): Promise<boolean> {
    try { guarded(() => this.#store.readRequest(userId, taskId)); } catch { return false; }
    const live = this.#tracked.get(taskId);
    if (!live || live.final !== null) return false;
    const view = this.#mcpApprovals.decideByCode(userId, taskId, code, decision);
    if (view === null) return false;
    this.#note({ userId, requestId: taskId }, decision === "approve" ? "approval.approved" : "approval.rejected", decision === "approve" ? "你在对话中批准了一项写操作" : "你在对话中拒绝了一项写操作", { approval: view.approvalId }, decision === "approve" ? "info" : "warn");
    return true;
  }

  /**
   * The requester's channel reply 「确认 CODE」/「取消 CODE」 for a pending self-change approval of this task. Same decision path as the
   * Console (CAS on the approval's current revision, owner only). "unknown" when nothing matches or the decision is refused.
   */
  async decideSelfConfirmation(userId: string, taskId: string, code: string, decision: "approve" | "reject"): Promise<"applied" | "rejected" | "stale" | "failed" | "needs_app" | "unknown"> {
    try { guarded(() => this.#store.readRequest(userId, taskId)); } catch { return "unknown"; }
    const live = this.#tracked.get(taskId);
    if (!live || live.final !== null) return "unknown";
    const found = this.#selfApprovals.findPendingByCode(userId, taskId, code);
    if (found === null) return "unknown";
    // A change that needs values only the app or Console collects is never approved by a reply in the conversation.
    if (found.needsFields && decision === "approve") return "needs_app";
    try { await this.#decideSelfApproval(userId, taskId, found.approvalId, found.revision, decision); } catch { return "unknown"; }
    const state = this.#selfApprovals.stateOf(found.approvalId);
    return state === "applied" || state === "rejected" || state === "stale" || state === "failed" ? state : "unknown";
  }

  /**
   * Whether a reply code names a still-pending self-change approval of this task. The channel uses it when the task is no longer live
   * (finished, or the Console restarted): a code is only honoured in a live conversation, so the sender is told to use the app instead.
   */
  hasPendingSelfCode(userId: string, taskId: string, code: string): boolean {
    try { guarded(() => this.#store.readRequest(userId, taskId)); } catch { return false; }
    return this.#selfApprovals.findPendingByCode(userId, taskId, code) !== null;
  }

  async decideApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject" | "approve_always"): Promise<PersonalTaskView> {
    if (this.#selfApprovals.has(userId, taskId, approvalId)) return await this.#decideSelfApproval(userId, taskId, approvalId, expectedRevision, decision);
    // "Always allow" exists only for self-change approvals; run approvals, MCP holds and parked calls keep their one-off decision.
    if (decision === "approve_always") fail("INVALID_INPUT");
    if (this.#mcpApprovals.has(userId, taskId, approvalId)) return this.#decideMcpApproval(userId, taskId, approvalId, expectedRevision, decision);
    const parked = this.#parkedAuthority(taskId, "approval");
    if (parked !== null) {
      // Step 3: no round is open; the decision continues the parked call (approve) or denies it (reject).
      const state: { ended: Promise<void> | null } = { ended: null };
      const decided = guarded(() => this.#decideParkedApproval(userId, taskId, approvalId, expectedRevision, decision, parked, state));
      if (state.ended !== null) { await state.ended; return guarded(() => this.#view(userId, taskId)); }
      return decided;
    }
    return guarded(() => {
      this.#sameMode(this.#store.readRequest(userId, taskId));
      if (this.#execution === null) return fail("UNAVAILABLE");
      const live = this.#tracked.get(taskId);
      if (!live || live.final !== null) fail("CONFLICT"); // No live run will ever consume this approval.
      if (decision === "approve") this.#store.approve(userId, taskId, approvalId, expectedRevision);
      else this.#store.rejectApproval(userId, taskId, approvalId, expectedRevision);
      this.#note({ userId, requestId: taskId }, `approval.${decision === "approve" ? "approved" : "rejected"}`, decision === "approve" ? "你批准了一项操作" : "你拒绝了一项操作", { approval: approvalId }, decision === "approve" ? "info" : "warn");
      this.#waiters!.wake(taskId);
      return this.#view(userId, taskId);
    });
  }

  // ---- Changes: the host-held, frozen record of one configuration write (Agent API `/changes`) ----

  /**
   * An app's own configuration write (its buttons), through the same catalog executor the MCP door uses. Applied: recorded as a
   * Change so it can be listed and (for an Agent definition) undone. Needing the owner: a pending Change with no run attached.
   * Never throws for a tool outcome; a refusal carries the tool's own code and message.
   */
  async submitChange(caller: ControlPrincipal, tool: string, args: Record<string, unknown>): Promise<ChangeSubmitResult> {
    const refuse = (code: string, message: string): ChangeSubmitResult => ({ kind: "refused", code, message });
    // Standing approvals (D5) are MCP-only owner-Settings tools, not chat-surfaced Changes; the app reaches them through this same
    // generic catalog-invoke door, so they are answered here in the canonical Flybots shapes (a model never sees them).
    if (STANDING_CONTROL_TOOLS.has(tool)) return this.#submitStandingChange(caller, tool, args);
    const spec = changeTool(tool);
    if (spec === null) return refuse("invalid_arguments", "This tool is not available as a change.");
    if (caller.preset !== "management" || caller.anonymous === true || caller.guest === true || caller.userId === "") return refuse("scope_required", "This operation requires a management-preset credential.");
    if (spec.scope === "operator" && !this.#isOperatorAccount(caller.userId)) return refuse("scope_required", "This tool is for operator accounts.");
    const wiring = this.#admin;
    if (wiring === null) return refuse("unavailable", "Account management is unavailable.");
    const userId = caller.userId;
    // The app door: the confirm tier applies (the owner's own click is the approval), the Agent-definition path stays direct.
    const principal: ControlPrincipal = { userId, displayName: caller.displayName, preset: "management", channel: "app", ...(this.#isOperatorAccount(userId) ? { operator: true as const } : {}) };
    const run = (name: string, toolArgs: Record<string, unknown>, confirmed = false) =>
      dispatchChangeTool(wiring, principal, name, toolArgs, confirmed ? {} : undefined);
    const codeOf = (outcome: { isError: boolean; payload: unknown }): string | undefined =>
      outcome.isError && typeof outcome.payload === "object" && outcome.payload !== null && typeof (outcome.payload as { code?: unknown }).code === "string" ? (outcome.payload as { code: string }).code : undefined;
    const messageOf = (outcome: { payload: unknown }): string =>
      typeof outcome.payload === "object" && outcome.payload !== null && typeof (outcome.payload as { message?: unknown }).message === "string" ? (outcome.payload as { message: string }).message : "The operation could not be completed.";
    const pendingAgent = (items: ReturnType<typeof classifiedItems>, ref: { agentId: string }): ChangeSubmitResult | null => {
      if (items === null || !items.some(item => item.tier === "confirm") || !Number.isSafeInteger(args.expectedRevision)) return null;
      const patch: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(CHAT_UPDATE_TO_AGENT_FIELD)) if (Object.hasOwn(args, key)) patch[field] = args[key];
      const view = this.#selfApprovals.create({ userId, requestId: APP_CHANGE_REQUEST, ownerAccountId: userId, agentId: ref.agentId, origin: "app", tool,
        change: { kind: "agent_config", expectedRevision: args.expectedRevision as number, patch, items } });
      return { kind: "pending", change: this.#changeOf(userId, view.approvalId)! };
    };
    try {
      if (tool === "update_agent") {
        const refused = Object.keys(args).find(key => !CHANGE_UPDATE_AGENT_KEYS.has(key));
        if (refused !== undefined) return refuse("invalid_arguments", refused === "dryRun" ? "dryRun is not supported for a change." : CHAT_UPDATE_AGENT_REFUSAL);
        const ref = parseAgentRef(args.ref);
        let items: ReturnType<typeof classifiedItems> = null;
        let standing = false;
        if (ref !== null && args.enabled === undefined) {
          // The preview carries the classified before/after the Change shows, and tells a confirm-tier patch before anything is written.
          const preview = await run(tool, { ...args, dryRun: true });
          if (preview === null) return refuse("unavailable", "Account management is unavailable.");
          if (preview.isError) return refuse(codeOf(preview) ?? "internal_error", messageOf(preview));
          items = classifiedItems(typeof preview.payload === "object" && preview.payload !== null ? (preview.payload as { items?: unknown }).items : undefined);
          // D5: a standing approval for this Agent's config changes applies a low-risk patch directly — same receipt and undo, no card.
          standing = items !== null && items.some(item => item.tier === "confirm") && standingConfigAutoAppliable(items)
            && this.standingMatch(userId, userId, ref.agentId, tool) !== null;
          const pending = standing ? null : pendingAgent(items, ref);
          if (pending !== null) return pending;
        }
        const outcome = await run(tool, args, standing);
        if (outcome === null) return refuse("unavailable", "Account management is unavailable.");
        if (outcome.isError) {
          const details = typeof outcome.payload === "object" && outcome.payload !== null ? (outcome.payload as { details?: { items?: unknown } }).details : undefined;
          const pending = codeOf(outcome) === "confirmation_required" && ref !== null ? pendingAgent(classifiedItems(details?.items), ref) : null;
          return pending ?? refuse(codeOf(outcome) ?? "internal_error", messageOf(outcome));
        }
        const result = typeof outcome.payload === "object" && outcome.payload !== null ? outcome.payload as Record<string, unknown> : {};
        const revision = result.revision;
        const undo = ref !== null && args.enabled === undefined && Number.isSafeInteger(args.expectedRevision) && Number.isSafeInteger(revision) && (revision as number) > (args.expectedRevision as number)
          ? { ownerAccountId: userId, agentId: ref.agentId, before: args.expectedRevision as number, after: revision as number } : undefined;
        const flip = undo === undefined ? inverseCall(tool, args, result) : null;
        const change = this.#selfApprovals.recordApplied({ userId, kind: "agent_config", tool, summary: "修改 Agent 配置", ownerAccountId: userId, agentId: ref?.agentId ?? "",
          ...(items === null ? {} : { items }), ...(undo !== undefined ? { undo } : flip === null ? {} : { undo: { tool: flip.tool, args: flip.args } }) });
        return { kind: "applied", result, change };
      }
      // A simple setter is direct because it is undone by writing the previous value back: read it now, immediately before the write.
      let prior: PriorState | null = null;
      if (PRIOR_STATE_TOOLS.has(tool)) {
        const read = await readPriorState(tool, args, {
          platform: wiring.context(principal)?.platform,
          listConversations: wiring.tenant === null ? undefined : () => wiring.tenant!.invoke(principal, "list_conversations", {}),
          readMcpServer: (serverId) => this.getMcpServer(userId, serverId),
          readSchedule: (scheduleId) => this.schedules().get(userId, scheduleId),
        });
        if (read.kind === "unreadable") return refuse("unavailable", PRIOR_UNREADABLE_MESSAGE);
        prior = read.prior;
      }
      let outcome = await run(tool, args);
      if (outcome === null) return refuse("unavailable", "Account management is unavailable.");
      let code = codeOf(outcome);
      if (code === "confirmation_required") {
        const details = typeof outcome.payload === "object" && outcome.payload !== null ? (outcome.payload as { details?: { proposal?: unknown } }).details : undefined;
        const proposal = proposalOf(details?.proposal, tool);
        if (proposal === null) return refuse("confirmation_required", messageOf(outcome));
        // D5: a standing approval for exactly this scope re-runs the frozen call as the owner; the receipt below is the same as a direct write.
        if (standingAutoAppliable(tool, proposal.agentId ?? "", { kind: "control_tool", control: proposal, expectedRevision: 0, patch: {}, items: [] })
          && this.standingMatch(userId, userId, proposal.agentId ?? "", tool) !== null) {
          const retried = await dispatchChangeTool(wiring, principal, tool, args, proposal.definitionFingerprint === undefined ? {} : { definitionFingerprint: proposal.definitionFingerprint });
          if (retried === null) return refuse("unavailable", "Account management is unavailable.");
          // Still held (or another refusal): fall through to the card / the tool's own code — a standing grant never forces a write.
          if (!retried.isError || codeOf(retried) !== "confirmation_required") { outcome = retried; code = codeOf(outcome); }
        }
        if (code === "confirmation_required") {
          const view = this.#selfApprovals.create({ userId, requestId: APP_CHANGE_REQUEST, ownerAccountId: userId, agentId: proposal.agentId ?? "", origin: "app", tool,
            change: { kind: "control_tool", control: proposal, expectedRevision: Number.isSafeInteger(args.expectedRevision) ? args.expectedRevision as number : 0, patch: {}, items: [] } });
          return { kind: "pending", change: this.#changeOf(userId, view.approvalId)! };
        }
      }
      if (outcome.isError) return refuse(code ?? "internal_error", messageOf(outcome));
      const result = typeof outcome.payload === "object" && outcome.payload !== null && !Array.isArray(outcome.payload) ? outcome.payload as Record<string, unknown> : { result: outcome.payload };
      const agent = parseAgentRef(args.ref);
      const receipt = describeApplied(tool, args, result, prior);
      const inverse = inverseCall(tool, args, result, prior);
      const change = this.#selfApprovals.recordApplied({ userId, kind: "control_tool", tool, summary: receipt.summary, display: receipt.display, ownerAccountId: userId, agentId: agent?.agentId ?? "",
        ...(inverse === null ? {} : { undo: { tool: inverse.tool, args: inverse.args, ...(inverse.guard === undefined ? {} : { guard: inverse.guard }) } }) });
      return { kind: "applied", result, change };
    } catch { return refuse("internal_error", "The operation could not be completed."); }
  }

  /**
   * The skills in the owner's library that an Agent can be given (name, description, access level; never a path). Management preset
   * and the owner's own account only; read through the same tenant tool the model has (`list_library_skills`).
   */
  async librarySkills(caller: ControlPrincipal): Promise<{ kind: "ok"; skills: Array<{ name: string; description: string; level: string }> } | { kind: "refused"; code: string; message: string }> {
    if (caller.preset !== "management" || caller.anonymous === true || caller.guest === true || caller.userId === "") return { kind: "refused", code: "scope_required", message: "This operation requires a management-preset credential." };
    const wiring = this.#admin;
    if (wiring === null || wiring.tenant === null) return { kind: "refused", code: "unavailable", message: "Account management is unavailable." };
    const outcome = await wiring.tenant.invoke({ userId: caller.userId, displayName: caller.displayName, preset: "management", channel: "app" }, "list_library_skills", {});
    const payload = typeof outcome.payload === "object" && outcome.payload !== null ? outcome.payload as { skills?: unknown; code?: unknown; message?: unknown } : {};
    if (outcome.isError || !Array.isArray(payload.skills)) return { kind: "refused", code: typeof payload.code === "string" ? payload.code : "unavailable", message: typeof payload.message === "string" ? payload.message : "The skill library could not be read." };
    return { kind: "ok", skills: (payload.skills as Array<Record<string, unknown>>).map(item => ({ name: String(item.name), description: String(item.description ?? ""), level: String(item.level) })) };
  }

  /** Read-only inspection of one skill in the owner's skill library (metadata, files, bounded SKILL.md; never host paths). */
  async inspectLibrarySkill(caller: ControlPrincipal, name: string): Promise<{ kind: "ok"; skill: Record<string, unknown> } | { kind: "refused"; code: string; message: string }> {
    if (caller.preset !== "management" || caller.anonymous === true || caller.guest === true || caller.userId === "") return { kind: "refused", code: "scope_required", message: "This operation requires a management-preset credential." };
    const wiring = this.#admin;
    if (wiring === null || wiring.tenant === null) return { kind: "refused", code: "unavailable", message: "Account management is unavailable." };
    const outcome = await wiring.tenant.invoke({ userId: caller.userId, displayName: caller.displayName, preset: "management", channel: "app" }, "inspect_library_skill", { name });
    const payload = typeof outcome.payload === "object" && outcome.payload !== null && !Array.isArray(outcome.payload) ? outcome.payload as Record<string, unknown> : {};
    if (outcome.isError || typeof payload.name !== "string") return { kind: "refused", code: typeof payload.code === "string" ? payload.code : "not_found", message: typeof payload.message === "string" ? payload.message : "The skill could not be read." };
    return { kind: "ok", skill: payload };
  }

  /** Read-only listing of one owned local Agent's privately installed skills, enabled pins, and inherited library skills. */
  async agentSkills(caller: ControlPrincipal, agentId: string): Promise<{ kind: "ok"; detail: Record<string, unknown> } | { kind: "refused"; code: string; message: string }> {
    if (caller.preset !== "management" || caller.anonymous === true || caller.guest === true || caller.userId === "") return { kind: "refused", code: "scope_required", message: "This operation requires a management-preset credential." };
    const wiring = this.#admin;
    if (wiring === null || wiring.tenant === null) return { kind: "refused", code: "unavailable", message: "Account management is unavailable." };
    const outcome = await wiring.tenant.invoke({ userId: caller.userId, displayName: caller.displayName, preset: "management", channel: "app" }, "list_agent_skills", { ref: `${caller.userId}/${agentId}` });
    const payload = typeof outcome.payload === "object" && outcome.payload !== null && !Array.isArray(outcome.payload) ? outcome.payload as Record<string, unknown> : {};
    if (outcome.isError || typeof payload.agentId !== "string") return { kind: "refused", code: typeof payload.code === "string" ? payload.code : "not_found", message: typeof payload.message === "string" ? payload.message : "Agent skills could not be read." };
    return { kind: "ok", detail: payload };
  }

  /** The owner's current view of a Change; an undoable one is re-checked against the Agent's live revision (a moved target is stale for good). */
  #changeOf(userId: string, changeId: string): ChangeView | null {
    const view = this.#selfApprovals.change(userId, changeId);
    return view === null ? null : this.#refreshUndo(userId, view);
  }
  #refreshUndo(userId: string, view: ChangeView): ChangeView {
    if (!view.undoable) return view;
    const found = this.#selfApprovals.undoOf(userId, view.changeId);
    let current: number | null = null;
    try {
      const context = found === null || isToolUndo(found.undo) ? null : this.#admin?.context({ userId, displayName: userId, preset: "management" }) ?? null;
      current = found === null || isToolUndo(found.undo) || context === null ? null : context.agents.get(userId, { ownerAccountId: found.undo.ownerAccountId, agentId: found.undo.agentId })?.revision ?? null;
    } catch { current = null; }
    // Unreadable: the restore's own CAS still guards it. Moved: stale for good.
    if (found !== null && isToolUndo(found.undo) && found.undo.guard !== undefined) {
      // Shown as not undoable as soon as the setting moved; an unreadable setting leaves it to the undo itself.
      const holds = undoGuardHolds(found.undo.guard, this.#admin?.context({ userId, displayName: userId, preset: "management", ...(this.#isOperatorAccount(userId) ? { operator: true as const } : {}) })?.platform);
      if (holds !== false) return view;
      this.#selfApprovals.markUndoStale(view.changeId);
      return { ...view, undoable: false };
    }
    if (found === null || isToolUndo(found.undo) || current === null || current === found.undo.after) return view;
    this.#selfApprovals.markUndoStale(view.changeId);
    return { ...view, undoable: false };
  }
  change(userId: string, changeId: string): ChangeView | null { return this.#changeOf(userId, changeId); }
  changes(userId: string, filter: { state?: SelfApprovalState; limit?: number } = {}): ChangeView[] {
    return this.#selfApprovals.changes(userId, filter).map(view => this.#refreshUndo(userId, view));
  }
  /** The Changes the run's model proposed (Agent API run view only). */
  changesOfRun(userId: string, taskId: string): ChangeView[] {
    return this.#selfApprovals.changesOfRun(userId, taskId).map(view => this.#refreshUndo(userId, view));
  }

  // ---- Standing approvals (D5): the owner's "always allow this kind" grants. Owner doors only; a model can never create or manage one. ----

  /**
   * The active standing approval for a scope, or null. Host-only: the confirm tier consults it before parking a change. The owner must
   * be the decider's own account and the Agent concrete; revoked and expired grants never match.
   */
  standingMatch(userId: string, ownerAccountId: string, agentId: string, tool: string): StandingApprovalView | null {
    if (userId === "" || ownerAccountId !== userId || agentId === "") return null;
    return this.#standingApprovals.matches(userId, ownerAccountId, agentId, standingToolKey(tool));
  }
  /** The owner's standing approvals, newest first, active and revoked (Settings lists both). */
  standingApprovals(userId: string): StandingApprovalView[] { return userId === "" ? [] : this.#standingApprovals.list(userId); }
  /** Creates the owner's standing approval for one Agent + tool, or refreshes the TTL of the active one. Eligible scopes only. */
  setStandingApproval(userId: string, input: { agentId: string; tool: string; ttlMs?: number | null }): StandingApprovalView {
    if (userId === "" || input.agentId === "") fail("INVALID_INPUT");
    const tool = standingToolKey(input.tool);
    if (!StandingApprovals.eligible(tool)) fail("INVALID_INPUT");
    if (input.ttlMs !== undefined && input.ttlMs !== null && (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0)) fail("INVALID_INPUT");
    const existing = this.#standingApprovals.matches(userId, userId, input.agentId, tool);
    if (existing !== null) {
      if (input.ttlMs !== undefined) this.#standingApprovals.setExpiry(userId, existing.standingId, input.ttlMs === null ? null : Date.now() + input.ttlMs);
      return this.#standingApprovals.list(userId).find(view => view.standingId === existing.standingId) ?? existing;
    }
    return this.#standingApprovals.create({ userId, ownerAccountId: userId, agentId: input.agentId, tool, ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }) });
  }
  /** Revocation takes effect immediately for future calls; already-applied Changes keep their receipts. */
  revokeStandingApproval(userId: string, standingId: string): boolean { return userId !== "" && this.#standingApprovals.revoke(userId, standingId); }
  /** Sets or clears the expiry (null = no expiry) of an active standing approval. Owner only. */
  setStandingApprovalExpiry(userId: string, standingId: string, expiresAt: number | null): boolean {
    if (userId === "") return false;
    if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) fail("INVALID_INPUT");
    return this.#standingApprovals.setExpiry(userId, standingId, expiresAt);
  }

  /**
   * The generic catalog-invoke door (`POST /changes`) for the three standing-approval tools, in the canonical Flybots shapes:
   * set {ownerAccountId?, agentId, toolClass, ttlSeconds?}, revoke {approvalId}, list {} -> {approvals: [...]}. The owner's own
   * Settings click is the confirmation, so they apply directly with an applied receipt (the set receipt is undoable by revoking
   * the grant it created). Fail closed: management preset only, the principal's own account only, eligible classes only.
   */
  #submitStandingChange(caller: ControlPrincipal, tool: string, args: Record<string, unknown>): ChangeSubmitResult {
    const refuse = (code: string, message: string): ChangeSubmitResult => ({ kind: "refused", code, message });
    if (caller.preset !== "management" || caller.anonymous === true || caller.guest === true || caller.userId === "") {
      return refuse("scope_required", "This operation requires a management-preset credential.");
    }
    const userId = caller.userId;
    const agentName = (agentId: string): string | null => {
      try { return this.#admin?.context({ userId, displayName: userId, preset: "management" })?.agents.get(userId, { ownerAccountId: userId, agentId })?.name ?? null; } catch { return null; }
    };
    try {
      if (tool === "list_standing_approvals") {
        if (Object.keys(args).length > 0) return refuse("invalid_arguments", "list_standing_approvals takes no arguments.");
        const approvals = this.standingApprovals(userId).map(view => canonicalStandingView(view, agentName(view.agentId)));
        const change = this.#selfApprovals.recordApplied({ userId, kind: "control_tool", tool, summary: "读取常备批准列表", ownerAccountId: userId, agentId: "" });
        return { kind: "applied", result: { approvals }, change };
      }
      if (tool === "set_standing_approval") {
        const parsed = parseStandingSetArgs(args, userId);
        if (!parsed.ok) return refuse(parsed.code, parsed.message);
        const view = this.setStandingApproval(userId, { agentId: parsed.agentId, tool: parsed.tool, ...(parsed.ttlMs === undefined ? {} : { ttlMs: parsed.ttlMs }) });
        const change = this.#selfApprovals.recordApplied({ userId, kind: "control_tool", tool, summary: `设置常备批准（${view.label}）`, ownerAccountId: userId, agentId: view.agentId,
          undo: { tool: "revoke_standing_approval", args: { approvalId: view.standingId } } });
        return { kind: "applied", result: { approval: canonicalStandingView(view, agentName(view.agentId)) }, change };
      }
      const unknown = Object.keys(args).find(key => key !== "approvalId");
      if (unknown !== undefined) return refuse("invalid_arguments", `${unknown.slice(0, 40)} is not a revoke_standing_approval argument.`);
      const approvalId = args.approvalId;
      if (typeof approvalId !== "string" || approvalId.length < 1 || approvalId.length > 128) return refuse("invalid_arguments", "approvalId must be a string of 1-128 characters.");
      if (!this.revokeStandingApproval(userId, approvalId)) return refuse("not_found", "Standing approval not found.");
      const change = this.#selfApprovals.recordApplied({ userId, kind: "control_tool", tool, summary: "撤销常备批准", ownerAccountId: userId, agentId: "" });
      return { kind: "applied", result: { revoked: true, approvalId }, change };
    } catch (error) {
      if (error instanceof PersonalControlError && error.code === "INVALID_INPUT") return refuse("invalid_arguments", "The standing-approval request was refused as invalid.");
      return refuse("internal_error", "The operation could not be completed.");
    }
  }

  /** The owner's decision on a Change of either origin. The caller has already matched the digest. Returns the Change as it stands after. */
  async decideChange(userId: string, changeId: string, decision: "approve" | "reject" | "approve_always", fields?: Record<string, string>, placement?: "here"): Promise<ChangeView> {
    const target = this.#selfApprovals.decisionTarget(userId, changeId);
    if (target === null) fail("NOT_FOUND");
    if (target.origin === "model") await this.#decideSelfApproval(userId, target.requestId, changeId, target.revision, decision, fields, placement);
    else {
      if (target.ownerAccountId !== userId) fail("CONFLICT");
      let apply;
      try { apply = this.#selfApprovals.decide(userId, APP_CHANGE_REQUEST, changeId, target.revision, decision, fields, placement); } catch (error) {
        if (error instanceof SelfApprovalError) fail(selfApprovalFailure(error.code));
        throw error;
      }
      if (apply !== null) {
        const done = await this.#runApproved(userId, apply, fields);
        this.#selfApprovals.finish(apply.approvalId, done.outcome, finishDetail(done));
      }
    }
    return this.#changeOf(userId, changeId) ?? fail("NOT_FOUND");
  }

  /** Restores the Agent revision before an applied Agent definition Change, only while the Agent is still at the revision the Change produced. */
  async undoChange(userId: string, changeId: string): Promise<{ change: ChangeView; agentRevision: number | null }> {
    const found = this.#selfApprovals.undoOf(userId, changeId);
    if (found === null) {
      if (this.#selfApprovals.change(userId, changeId) === null) fail("NOT_FOUND");
      fail("INVALID_INPUT"); // only an applied Agent definition change has an inverse
    }
    // Refresh first: a target that moved marks the Change stale for good.
    const view = this.#changeOf(userId, changeId);
    if (view === null) fail("NOT_FOUND");
    if (!view.undoable) fail("CONFLICT");
    const { undo } = found;
    if (isToolUndo(undo)) return await this.#undoByTool(userId, changeId, undo);
    if (this.#restoreAgent === undefined) fail("UNAVAILABLE");
    let response: { status: number; body: unknown };
    try { response = await this.#restoreAgent(undo.ownerAccountId, undo.agentId, { revision: undo.before, expectedRevision: undo.after, acknowledged: [] }); } catch { return fail("UNAVAILABLE"); }
    const body = typeof response.body === "object" && response.body !== null ? response.body as Record<string, unknown> : {};
    if (response.status === 200) {
      this.#selfApprovals.markUndone(changeId);
      const agent = typeof body.agent === "object" && body.agent !== null ? (body.agent as { revision?: unknown }).revision : undefined;
      return { change: this.#changeOf(userId, changeId) ?? fail("NOT_FOUND"), agentRevision: Number.isSafeInteger(agent) ? agent as number : null };
    }
    if (response.status === 409 && body.code === "revision_conflict") { this.#selfApprovals.markUndoStale(changeId); fail("CONFLICT"); }
    if (response.status === 409 && body.code === "confirmation_required") {
      throw new McpToolError("confirmation_required", "Undoing this change would restore capabilities that need your confirmation; use the Console.");
    }
    return fail("UNAVAILABLE");
  }

  /**
   * Undoes an applied Change by running its inverse: an existing catalog tool, called as the owner (their undo click is the approval).
   * The inverse carries the revision it expects, so a target that moved since is refused (`revision_conflict`) and the Change is stale.
   */
  async #undoByTool(userId: string, changeId: string, undo: ToolUndo): Promise<{ change: ChangeView; agentRevision: number | null }> {
    const wiring = this.#admin;
    if (wiring === null) fail("UNAVAILABLE");
    const principal: ControlPrincipal = { userId, displayName: this.#ownerDisplayName?.(userId) ?? userId, preset: "management", channel: "app", ...(this.#isOperatorAccount(userId) ? { operator: true as const } : {}) };
    let outcome: { isError: boolean; payload: unknown } | null;
    // A setting with no revision of its own: it must still hold the value this Change wrote, or the Change is stale for good.
    if (undo.guard !== undefined) {
      const holds = undoGuardHolds(undo.guard, wiring!.context(principal)?.platform);
      if (holds === null) return fail("UNAVAILABLE");
      if (!holds) { this.#selfApprovals.markUndoStale(changeId); return fail("CONFLICT"); }
    }
    try {
      outcome = await dispatchChangeTool(wiring, principal, undo.tool, undo.args, {});
    } catch { return fail("UNAVAILABLE"); }
    if (outcome === null) return fail("UNAVAILABLE");
    if (!outcome.isError) {
      this.#selfApprovals.markUndone(changeId);
      return { change: this.#changeOf(userId, changeId) ?? fail("NOT_FOUND"), agentRevision: null };
    }
    const code = typeof outcome.payload === "object" && outcome.payload !== null ? (outcome.payload as { code?: unknown }).code : undefined;
    // The thing moved on (another revision, a state the inverse no longer fits): this Change can never be undone.
    if (code === "revision_conflict" || code === "invalid_state" || code === "not_found" || code === "conflict") { this.#selfApprovals.markUndoStale(changeId); return fail("CONFLICT"); }
    return fail("UNAVAILABLE");
  }

  async cancelTask(userId: string, taskId: string): Promise<void> {
    const managed = this.#managedCloud?.get(taskId);
    if (managed !== undefined && managed !== null) {
      if (managed.userId !== userId) fail("NOT_FOUND");
      return await this.#finishManagedParent(managed, "cancelled", "owner_cancelled");
    }
    this.#store.revokeRequest(userId, taskId);
    if (this.#a2aDirect?.get(taskId) != null && this.#a2aDirectRunner !== null) {
      await this.#a2aDirectRunner.cancel(taskId, userId);
      return;
    }
    await this.#cancelAfterRevoke(userId, taskId);
  }
  async #cancelAfterRevoke(userId: string, taskId: string): Promise<void> {
    this.#selfApprovals.expireTask(taskId);
    this.#mcpApprovals.expireTask(taskId);
    this.#settleTaskChangeHolds(taskId, "cancelled");
    this.#note({ userId, requestId: taskId }, "task.cancel_requested", "你取消了任务", undefined, "warn");
    this.#waiters?.rejectAll(taskId, ownerRevoked);
    const tracked = this.#tracked.get(taskId);
    const initiator = tracked === undefined ? userId : this.#initiatorOf(tracked);
    if (tracked && tracked.final === null && this.#execution !== null) {
      if (tracked.runtimeRunId !== null || tracked.runRef !== null) {
        const deadline = Promise.withResolvers<false>();
        const timer = setTimeout(() => deadline.resolve(false), 3_000);
        const cancellation = this.#cancelRun(tracked).then(async () => {
          if ((tracked.waitingForInput || tracked.authorityPark !== undefined) && tracked.final === null) {
            await this.#finish(tracked, "cancelled", "owner_cancelled");
          }
        });
        const settled = cancellation.then(async () => { await tracked.executionWork; return true as const; });
        const watch = Promise.race([settled, deadline.promise]).then(async confirmed => {
          if (!confirmed && tracked.final === null && !tracked.retired) {
            await this.taskEventSink(taskId, userId)?.writeFinal("cancelled", { taskStatus: "cancelled", text: null, reasonCode: "cancel_stop_unconfirmed" });
          }
        }).catch(error => this.#noteFailure(tracked, "task.cancel_unconfirmed", "无法确认任务已停止", error, "warn"))
          .finally(() => clearTimeout(timer));
        await Promise.race([cancellation, watch]);
        timer.unref?.();
      } else {
        await this.#finish(tracked, "cancelled", "owner_cancelled");
      }
    }
    else if (tracked === undefined && this.#execution !== null) {
      // A task parked by an earlier process: no tracker here, only the record. Its Runtime run is cancelled by id and the task ends cancelled.
      const park = this.#parkOf(taskId);
      if (park !== null) {
        try {
          const request = this.#store.readRequest(userId, taskId);
          await this.#endParked(this.#adoptPark(userId, request, park, "end").tracked, "cancelled", "owner_cancelled");
        } catch { /* the sweep ends a revoked record on its next pass */ }
      }
    }
    // Children this task called are cancelled with it (best effort; the coordinator swallows their failures).
    try { await this.#agentCalls?.cancelChildrenOf(initiator, taskId); } catch { /* cancellation is best effort */ }
    await this.#cancelRunningDescendants(initiator, taskId);
    this.#cancelWatchesOfRequest(userId, taskId);
  }
  /** Background watches the task created end with the task; a settled watch must never keep probing or waking. */
  #cancelWatchesOfRequest(userId: string, requestId: string): void {
    try {
      for (const watch of this.#store.watches().cancelForRequest(userId, requestId)) {
        this.#watchObserver?.(userId, { type: "watch.changed", watchId: watch.watchId, status: "cancelled" });
      }
    } catch { /* watch cancellation is best effort */ }
  }
  /** A child's later loop generation has a new request id; cover it on cancellation and natural parent termination. */
  async #cancelRunningDescendants(initiator: string, taskId: string): Promise<void> {
    const descendants = [...this.#tracked.values()].filter(run => run.final === null && !run.retired
      && this.#initiatorOf(run) === initiator && run.authority.requester.kind === "parent_task" && run.authority.requester.requestId === taskId);
    await Promise.all(descendants.map(run => this.cancelTask(principalAccountId(run.authority), run.requestId).catch(() => undefined)));
  }
  /** The account that asked for the run: the requester behind a delegated run, otherwise the task's own account. */
  #initiatorOf(tracked: Tracked): string {
    try {
      const delegation = this.#workbenchDelegation(tracked);
      if (delegation !== null && delegation.requester.subjectKind === "account") return delegation.requester.subjectId;
    } catch { /* an unreadable row has no delegation to speak of */ }
    return principalAccountId(tracked.authority);
  }
  /** The account whose store holds a child this initiator started; a child of someone else's chain is never reachable through it. */
  #childPrincipal(initiator: string, childRequestId: string): string {
    const child = this.#tracked.get(childRequestId);
    if (child === undefined) return initiator;
    if (this.#initiatorOf(child) !== initiator) return fail("NOT_FOUND");
    return principalAccountId(child.authority);
  }

  /** The one admission of a peer as the initiator's own personal task (ordinary parents only). */
  async #startOrdinaryChild(userId: string, parent: AgentCallParentIdentity & { requestId: string; deadlineAt: number | null }, parentRun: Tracked, entry: CallableAgent,
    callId: string, message: string, requestId: string, teamContext: string, detached = false, dryRun = false): Promise<PersonalTaskView> {
    // The child is the caller's own task (same initiator); it carries no session key, so it never contends with the parent's private session.
    const input = { agent: { ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: entry.revision }, input: message, idempotencyKey: callId };
    // A detached child must outlive the parent's run, so it is not a `parent_task` (that requester is revoked with its parent and cancelled with it);
    // `parent.deadlineAt` is then the child's own runtime ceiling, not the parent's clock.
    const admission = { deadlineCapAt: parent.deadlineAt, requestId, teamContext,
      ...(dryRun ? { dryRun: true } : {}),
      ...(parentRun.ingressContext === null ? {} : { ingressContext: parentRun.ingressContext }),
      requester: detached ? { kind: "account" as const, accountId: userId } : { kind: "parent_task" as const, requestId: parent.requestId } };
    const publication = this.mcpEntry(entry.ownerAccountId, entry.agentId);
    if (publication !== null) return detached ? fail("UNAVAILABLE") : await this.createMcpEntryTask(userId, publication, input, admission);
    return await this.#admitAndStart(userId, input, data => {
      if (this.#revoked(parentRun)) fail("UNAVAILABLE");
      const policy = this.#resolveAgent(userId, data.agent);
      if (policy === null) fail("UNAVAILABLE");
      return { policy, source: { provider: "agent", connectionScope: `agent:${parent.requestId}`, conversationId: parent.requestId, messageId: callId } };
    }, undefined, undefined, undefined, admission);
  }
  /**
   * A peer started by a delegated lead runs exactly as a direct open of that peer by the same requester on the same surface would:
   * under its owner's account with the delegation the owner shared. It never inherits the lead's delegation, plugins, workspace or history.
   */
  async #startDelegatedChild(userId: string, parent: AgentCallParentIdentity & { requestId: string; deadlineAt: number | null }, parentRun: Tracked, parentDelegation: TaskDelegation,
    entry: CallableAgent, callId: string, message: string, requestId: string): Promise<PersonalTaskView> {
    if (parentDelegation.requester.subjectKind !== "account" || parentDelegation.requester.subjectId !== userId) return fail("UNAVAILABLE");
    // Every peer of a delegated lead runs under a Workbench share; there is no path to the requester's ordinary personal task from here.
    if (entry.delegation === undefined) return fail("NOT_FOUND");
    const delegation: TaskDelegation = { kind: "account_share", installationId: entry.delegation.installationId, pluginIds: entry.delegation.pluginIds,
      shareRevision: entry.delegation.shareRevision, requester: { subjectKind: "account", subjectId: userId, displayName: parentDelegation.requester.displayName } };
    return await this.admitChannelTask(entry.ownerAccountId, {
      source: { provider: "workbench", connectionScope: `agent:${parent.requestId}`, conversationId: entry.delegation.conversationId, messageId: callId },
      agent: { ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: entry.revision },
      input: message, policy: defaultPersonalTaskPolicy(), idempotencyKey: callId, delegation, requestId,
      childOf: { requestId: parent.requestId, deadlineCapAt: parent.deadlineAt },
    });
  }

  /**
   * A shared lead consults one of its requester's OWN Agents, which runs as the requester's own task: their account, their knowledge.
   * It is a delegated run in kind (no machines, no self-configuration, no admin, no memory, reads only over MCP, no plugin
   * accounts, no schedules or loops, no artifacts, no further dispatch), because the brief comes from another account's Agent.
   * The consent is re-checked here, and again by every later liveness check of the run.
   */
  async #startConsultedChild(userId: string, parent: AgentCallParentIdentity & { requestId: string; deadlineAt: number | null }, parentDelegation: TaskDelegation,
    entry: CallableAgent, callId: string, message: string, requestId: string): Promise<PersonalTaskView> {
    if (parentDelegation.kind !== "account_share" || parentDelegation.requester.subjectKind !== "account" || parentDelegation.requester.subjectId !== userId
      || parent.surface?.kind !== "shared" || parent.surface.nested === true || entry.consult === undefined || entry.ownerAccountId !== userId) return fail("NOT_FOUND");
    const revision = this.#workbenchConsult?.revision(userId, parent.agent, entry.agentId) ?? null;
    if (revision === null) return fail("NOT_FOUND");
    const delegation: TaskDelegation = { kind: "own_consult", installationId: `consult:${parent.agent.ownerAccountId}:${parent.agent.agentId}`.slice(0, 512), pluginIds: [], shareRevision: revision,
      requester: { subjectKind: "account", subjectId: userId, displayName: parentDelegation.requester.displayName } };
    return await this.admitChannelTask(userId, {
      source: { provider: "workbench", connectionScope: `agent:${parent.requestId}`, conversationId: consultConversationId(userId, parent.agent), messageId: callId },
      agent: { ownerAccountId: userId, agentId: entry.agentId, revision: entry.revision },
      input: message, policy: defaultPersonalTaskPolicy(), idempotencyKey: callId, delegation, requestId,
      childOf: { requestId: parent.requestId, deadlineCapAt: parent.deadlineAt },
    });
  }

  /**
   * The requester narrowed or withdrew a consent: every running consulted Agent of that shared lead whose Agent is no longer
   * allowed is cancelled now (the next call of any such run would be refused anyway, see {@link #consentRevision}).
   */
  async cancelConsultedRuns(requesterId: string, lead: { ownerAccountId: string; agentId: string }, stillAllowed: ReadonlySet<string>): Promise<number> {
    const cancelled: Array<Promise<void>> = [];
    for (const run of this.#tracked.values()) {
      if (run.final !== null || run.retired) continue;
      try {
        const principal = principalAccountId(run.authority);
        if (principal !== requesterId || consultPolicyOf(this.#workbenchDelegation(run)) === null) continue;
        const request = this.#store.readRequest(principal, run.requestId), target = parseConsultConversation(request.source.conversationId);
        if (target === null || target.requesterId !== requesterId || target.lead.ownerAccountId !== lead.ownerAccountId || target.lead.agentId !== lead.agentId
          || stillAllowed.has(request.agent.agentId)) continue;
        cancelled.push(this.cancelTask(principal, run.requestId));
      } catch { /* an unreadable run is not one to cancel here; its own liveness check refuses it */ }
    }
    await Promise.allSettled(cancelled);
    return cancelled.length;
  }

  /**
   * Where a callee's answer can be shown to the user in its own voice: only an interactive Agent API conversation turn of the user's own Agent (the app's
   * chat). Group turns, wake turns (host-started), dry runs, rehearsals and every other origin have none, so there `direct` is never the default.
   */
  #peerReplySink(tracked: Tracked, stored: { source: PersonalRequestSource }): PeerReplySink | undefined {
    const userId = principalAccountId(tracked.authority);
    if (tracked.dryRun === true || this.#rehearsal || apiConversationOf(stored.source, userId) === null || this.#isGroupChatRun(tracked) || this.wakeOfRequest(userId, stored.source) !== null) return undefined;
    return {
      publish: async reply => {
        if (tracked.final !== null || tracked.retired || this.#revoked(tracked)) return false;
        const sink = tracked.sink ?? this.taskEventSink(tracked.requestId, userId);
        if (sink === null) return false;
        await sink.writeParentEvent({ kind: "peer.reply", callId: reply.callId, agent: reply.agent, remote: reply.remote, text: reply.text, at: reply.at }, { taskId: tracked.requestId, runRound: tracked.runRound, sourceSeq: 0 });
        return true;
      },
    };
  }

  /** What a run showed to its user in its callees' voice, in publication order (`peerReplies` of the run view); empty for every run without direct calls. */
  peerRepliesOf(userId: string, taskId: string): PeerReplyRecord[] {
    if (this.#transferredRun(taskId) !== null) {
      return this.#runEventLog.events(taskId).flatMap(({ event }) => event.kind !== "peer.reply" ? []
        : [{ callId: event.callId, targetOwnerAccountId: event.agent.ownerAccountId, targetAgentId: event.agent.agentId, name: event.agent.name, remote: event.remote, text: event.text, at: event.at }]);
    }
    try { return this.#agentCalls === null ? [] : this.#store.collaboration().peerRepliesOf(userId, taskId); } catch { return []; }
  }

  /** The port one tracked parent hands to the executor (or the in-process capability) for agent_call. */
  #agentCallPort(tracked: Tracked, request?: PersonalTaskRequest) {
    const stored = request ?? this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    const agent = stored.agent;
    // No proof of the task's team context (a pre-v17 row): Agent calls are refused rather than falling into the ordinary directory.
    if (tracked.teamEnvelope === null || !this.#agentCallsFor(tracked)) return { invoke: async () => { throw new AgentCallError("agent_call_unavailable"); } };
    const key = { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId };
    const delegation = this.#workbenchDelegation(tracked);
    if (delegation !== null) {
      // The requester, not the lead's owner, is the initiator: the directory, the records and every limit are theirs. Remote Agents are never reachable from here.
      const surface = this.#surfaceOf(tracked);
      if (surface === null || delegation.requester.subjectKind !== "account") return { invoke: async () => { throw new AgentCallError("agent_call_unavailable"); } };
      return this.#agentCalls!.port({
        userId: delegation.requester.subjectId, requestId: tracked.requestId, agent: key, team: null, role: null, surface, allowRemote: false,
        deadlineAt: () => tracked.deadlineAt, runRound: () => tracked.runRound,
        isLive: () => tracked.final === null && !tracked.retired && !this.#revoked(tracked),
      });
    }
    const team = tracked.teamEnvelope.team;
    const channel = stored.source.provider === "dingtalk" || stored.source.provider === "workbench";
    // Only an ordinary conversation lead (not a loop cycle, a schedule, a restricted ingress or a child) may dispatch detached children; the follow-up
    // turn of such a lead is recognised by the message id the host gave it (the coordinator verifies the call and the conversation).
    const detachedLead = this.#detachedChannel !== null && channel && tracked.authority.requester.kind === "channel_member" && tracked.ingressContext?.restricted !== true
      && this.#store.loops().byRequest(tracked.requestId) === null;
    const follows = channel ? followupOfMessageId(stored.source.messageId)?.callId : undefined;
    const peerReplies = this.#peerReplySink(tracked, stored);
    const basePort = this.#agentCalls!.port({
      userId: principalAccountId(tracked.authority), requestId: tracked.requestId, agent: key, team, role: team === null ? null : roleOf(team, key),
      allowRemote: tracked.ingressContext?.restricted !== true, ...(detachedLead ? { detachedLead } : {}), ...(follows === undefined ? {} : { followsCall: follows }), ...(peerReplies === undefined ? {} : { peerReplies }),
      deadlineAt: () => tracked.deadlineAt, runRound: () => tracked.runRound,
      isLive: () => tracked.final === null && !tracked.retired && !this.#revoked(tracked),
    });
    if (tracked.dryRun !== true) return basePort;
    return {
      invoke: async (
        operation: Parameters<typeof basePort.invoke>[0],
        args: Parameters<typeof basePort.invoke>[1],
        context: Parameters<typeof basePort.invoke>[2],
      ) => {
        if (["list", "find", "describe", "get", "wait"].includes(operation)) {
          return await basePort.invoke(operation, args, context);
        }
        this.#recordDryRunBlocked(tracked, {
          tool: `agent_call.${operation}`,
          category: "agent_call",
          args_summary: summarizeDryRunArgs(args),
          reason: "dry_run_blocked",
        });
        throw new AgentCallError("agent_call_not_permitted");
      },
    };
  }
  /** Whether this run gets agent_call: ordinary runs always, delegated runs only on a known surface and when delegated peers are configured. */
  #agentCallsFor(tracked: Tracked): boolean {
    if (this.#agentCalls === null || tracked.managedCloudChild === true || this.#chatOnly(tracked)) return false;
    const delegation = this.#workbenchDelegation(tracked);
    return delegation === null || (this.#delegatedCalls && delegation.requester.subjectKind === "account" && this.#surfaceOf(tracked) !== null);
  }
  /** A room task the members asked directly: its reply is public, unlike a peer's reply to its lead. */
  #inPublicRoom(tracked: Tracked): boolean {
    try { return this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).source.conversationId.startsWith("roomtask:"); } catch { return false; }
  }
  #surfaceOf(tracked: Tracked): DelegatedSurface | null {
    try { return surfaceOfConversation(this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId).source.conversationId); } catch { return null; }
  }
  /** The binding the in-process (test) path injects; the executor builds its own from the same function. */
  #agentCallBinding(tracked: Tracked, input: GenericRunInput) {
    return agentCallBindingForDispatch({ enabled: this.#agentCalls !== null, personal: {}, clientRequestId: tracked.clientRequestId, instructionRevision: input.instructionRevision });
  }
  #artifactPort(tracked: Tracked) {
    return this.#artifactService!.port({ userId: principalAccountId(tracked.authority), requestId: tracked.requestId,
      isLive: () => tracked.final === null && !tracked.retired && !this.#revoked(tracked) });
  }
  #artifactBinding(tracked: Tracked, input: GenericRunInput) {
    return agentArtifactBindingForDispatch({ enabled: this.#artifactService !== null, personal: {}, clientRequestId: tracked.clientRequestId, instructionRevision: input.instructionRevision });
  }
  #imagegenPort(tracked: Tracked) {
    return this.#imagegenService!.port({
      userId: principalAccountId(tracked.authority),
      requestId: tracked.requestId,
      isLive: () => tracked.final === null && !tracked.retired && !this.#revoked(tracked),
      onUnconfigured: () => {
        this.#note(tracked, "task.imagegen.unconfigured", "尚未配置生图模型，请前往「模型 → 图像生成」配置 OpenAI、百炼或 Gemini。", { code: "imagegen_unconfigured" }, "warn");
      },
    });
  }
  #imagegenBinding(tracked: Tracked, input: GenericRunInput) {
    return imagegenBindingForDispatch({ enabled: this.#imagegenService !== null && !this.#rehearsal, personal: {}, clientRequestId: tracked.clientRequestId, instructionRevision: input.instructionRevision });
  }
  #a2aInboxBinding(tracked: Tracked, input: GenericRunInput) {
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    return a2aInboxBindingForDispatch({ enabled: this.#isOwnerDirectApiTurn(tracked, request), personal: {}, clientRequestId: tracked.clientRequestId, instructionRevision: input.instructionRevision });
  }
  #withAgentCalls(tracked: Tracked, input: GenericRunInput): GenericRunInput {
    // A consulted Agent never dispatches and never publishes.
    if (this.#consulted(tracked)) return input;
    const calls = this.#agentCallBinding(tracked, input), artifacts = this.#artifactBinding(tracked, input), imagegen = this.#imagegenBinding(tracked, input), a2aInbox = this.#a2aInboxBinding(tracked, input);
    if (calls === null) {
      if (a2aInbox === null) return input;
      return { ...input, hostCapabilityBinding: a2aInbox, instructions: [...input.instructions, A2A_INBOX_INSTRUCTION] };
    }
    // One binding per run: same subject, grants concatenated.
    // A delegated run gets the dispatch capability alone; artifacts and host extensions stay with ordinary runs.
    if (this.#workbenchDelegation(tracked) !== null) return { ...input, hostCapabilityBinding: calls, instructions: [...input.instructions, AGENT_CALL_INSTRUCTION] };
    const extensionGrants = this.#hostCapabilityExtensions.map(extension => ({ provider_id: extension.provider.provider_id, operations: [...extension.operations] }));
    const binding = artifacts === null && imagegen === null && a2aInbox === null && extensionGrants.length === 0 ? calls : { ...calls, grants: [...calls.grants, ...(artifacts?.grants ?? []), ...(imagegen?.grants ?? []), ...(a2aInbox?.grants ?? []), ...extensionGrants] };
    return { ...input, hostCapabilityBinding: binding, instructions: [...input.instructions, AGENT_CALL_INSTRUCTION, ...(artifacts === null ? [] : [AGENT_ARTIFACT_INSTRUCTION]), ...(imagegen === null ? [] : [IMAGEGEN_INSTRUCTION]), ...(a2aInbox === null ? [] : [A2A_INBOX_INSTRUCTION])] };
  }
  readonly #a2aInboxRuns = new WeakMap<Tracked, A2aInboxCapabilityRun>();
  #a2aInboxRun(tracked: Tracked | undefined): A2aInboxCapabilityRun | undefined {
    if (tracked === undefined || tracked.input === null) return undefined;
    const request = this.#store.readRequest(principalAccountId(tracked.authority), tracked.requestId);
    if (!this.#isOwnerDirectApiTurn(tracked, request)) return undefined;
    let run = this.#a2aInboxRuns.get(tracked);
    if (run === undefined) {
      const binding = this.#a2aInboxBinding(tracked, tracked.input);
      const self = this;
      run = { runRef: tracked.requestId, personal: {}, a2aInboxEnabled: true, a2aInboxBinding: binding,
        get deadlineAt() { return tracked.deadlineAt; }, get final() { return tracked.final !== null; }, get cancelled() { return self.#revoked(tracked); } };
      this.#a2aInboxRuns.set(tracked, run);
    }
    return run;
  }
  readonly #imagegenRuns = new WeakMap<Tracked, ImagegenCapabilityRun>();
  #imagegenRun(tracked: Tracked | undefined): ImagegenCapabilityRun | undefined {
    if (tracked === undefined || tracked.input === null || tracked.managedCloudChild === true || this.#imagegenService === null || this.#rehearsal) return undefined;
    let run = this.#imagegenRuns.get(tracked);
    if (run === undefined) {
      const binding = this.#imagegenBinding(tracked, tracked.input);
      const self = this;
      run = { runRef: tracked.requestId, personal: {}, imagegenEnabled: true, imagegenBinding: binding,
        get deadlineAt() { return tracked.deadlineAt; }, get final() { return tracked.final !== null; }, get cancelled() { return self.#revoked(tracked); } };
      this.#imagegenRuns.set(tracked, run);
    }
    return run;
  }
  readonly #artifactRuns = new WeakMap<Tracked, AgentArtifactCapabilityRun>();
  #artifactRun(tracked: Tracked | undefined): AgentArtifactCapabilityRun | undefined {
    if (tracked === undefined || tracked.input === null || tracked.managedCloudChild === true || this.#artifactService === null) return undefined;
    let run = this.#artifactRuns.get(tracked);
    if (run === undefined) {
      const binding = this.#artifactBinding(tracked, tracked.input);
      const self = this;
      run = { runRef: tracked.requestId, personal: {}, artifactsEnabled: true, artifactsBinding: binding,
        get deadlineAt() { return tracked.deadlineAt; }, get final() { return tracked.final !== null; }, get cancelled() { return self.#revoked(tracked); } };
      this.#artifactRuns.set(tracked, run);
    }
    return run;
  }
  /** One stable object per task (the capability compares runs by identity); the live fields are read through getters. */
  readonly #agentCallRuns = new WeakMap<Tracked, AgentCallCapabilityRun>();
  #agentCallRun(tracked: Tracked | undefined): AgentCallCapabilityRun | undefined {
    if (tracked === undefined || tracked.input === null || !this.#agentCallsFor(tracked)) return undefined;
    let run = this.#agentCallRuns.get(tracked);
    if (run === undefined) {
      const binding = this.#agentCallBinding(tracked, tracked.input);
      run = { runRef: tracked.requestId, personal: {}, agentsEnabled: true, agentsBinding: binding,
        get deadlineAt() { return tracked.deadlineAt; }, get final() { return tracked.final !== null; }, get cancelled() { return self.#revoked(tracked); } };
      const self = this;
      this.#agentCallRuns.set(tracked, run);
    }
    return run;
  }

}

/** Source message id of an MCP-submitted task: the key digest, extended by the file identity when files ride along. */
function mcpTaskMessageId(idempotencyKey: string, files: readonly RuntimeFileAttachment[]): string {
  const hash = createHash("sha256").update(idempotencyKey);
  if (files.length > 0) hash.update("\0files\0").update(JSON.stringify(taskFilesIdentity(files)));
  return hash.digest("hex");
}
