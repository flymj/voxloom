import { WorkbenchLoopTransport, requestWorkbenchLoop } from './loops/workbench-transport.ts';
import { AccountHttpError } from './accounts/http.ts';
import { QuestionCardActionQueue, createQuestionCardActionAcceptor } from "./dispatch/question-card-actions.ts";
import { openScheduleDeliveryStore } from "./accounts/personal-tools/control-store.ts";
import { ScheduleConversationDelivery, scheduleStreamFence } from "./accounts/personal-tools/schedule-conversation.ts";
import { scheduleRegistryFacts } from "./accounts/personal-tools/schedule-registry.ts";
import { createPersonalReplyReactionHandler } from "./dispatch/personal-reply-reaction.ts";
import { featureEnabled, groupMemoryBasicEnabled, providerEnabled } from "./config/features.ts";
import { createAccountStreamSendPort } from "./dispatch/account-stream-routing.ts";
import { ChatAdapter, ensureChatConnection } from "./channels/chat/adapter.ts";
import { resolveLocalExecution } from "./config/local-execution.ts";
import { drainMemoryOutbox } from "./knowledge/memory-outbox.ts";
import { loadTenantAgentDefinition, resolveAgentRuntimeModel } from "./accounts/personal-tools/agent-run.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "./config/managed-model-selection.ts";
import { OutcomeMemory } from "./knowledge/outcome-memory.ts";
import { PERSONAL_MAX_ACTIVE } from "./knowledge/memory-lifecycle.ts";
import { handleNegativeFeedback } from "./knowledge/memory-feedback.ts";
import type { AcceptFeedback, ChannelHealth } from "./channels/contracts.ts";
import { accessSync, constants, existsSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { applyTenantProvisions } from "./accounts/provision-applier.ts";
import { DingTalkAdapter } from "./channels/dingtalk/adapter.ts";
import { attachWorkerPrivateTask } from "./accounts/private-task-channel.ts";
import { FeishuAdapter } from "./channels/feishu/adapter.ts";
import { PzoneAdapter } from "./channels/pzone/adapter.ts";
import { WorkbenchAdapter } from "./channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "./channels/workbench/ensure.ts";
import { ChannelRouter } from "./channels/router.ts";
import { ChannelSupervisor } from "./channels/supervisor.ts";
import { personalMemoryDir, type VoxLoomPaths } from "./config/paths.ts";
import type { SharedKnowledgeProvision } from "./config/provisions.ts";
import { artifactUrl, reportSigningKey, reportUrl } from "./admin/report-link.ts";
import { readPublishedConsoleOrigin } from "./admin/console-origin.ts";
import { PersonalMemoryManager } from "./knowledge/personal-memory.ts";
import { effectiveRepoCache } from "./config/git-hosts.ts";
import { pruneRepoCaches } from "./workspaces/repo-cache.ts";
import { readSettings } from "./config/settings.ts";
import { platformWebAccessEnabled } from "./web/platform-web-access.ts";
import { Dispatcher } from "./dispatch/dispatcher.ts";
import { createSharedMcpConfirmationRouter, type SharedMcpConfirmationRouter } from "./dispatch/shared-mcp-confirm.ts";
import { createMcpMountHost, type McpMountHost } from "./mcp/mount-host.ts";
import { GrantStore } from "./grants/store.ts";
import { GrantResolver } from "./grants/resolver.ts";
import { createShareNotice, ledgerIdentityNotify, staffIdentitiesOf } from "./accounts/share-notice.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "./accounts/personal-tools/channel-ledger.ts";
import { inspectChannelSender } from "./accounts/channel-sender-context.ts";
import { createLedgerIntakePort } from "./dispatch/private-task-intake.ts";
import { CHANNEL_DELIVERY_CODES, createChannelDeliverySend, createRobotAnnouncementSend, PrivateTaskDeliveryPump } from "./dispatch/private-task-delivery.ts";
import { StreamDeliveryPump, type StreamDeliveryPumpPorts, type StreamSendPort } from "./dispatch/stream-pump.ts";
import { createAnswerSummaryPort } from "./dispatch/answer-summary.ts";
import { personalRequestRevoked } from "./accounts/personal-tools/run-events/approval.ts";
import { RunEventLog } from "./accounts/personal-tools/run-events/log-store.ts";
import { loadTaskCardVerdict, taskCardPolicy } from "./accounts/personal-tools/run-events/e0-verdict.ts";
import { projectOutputEvent, projectRunEnvelope } from "./accounts/personal-tools/run-events/projection.ts";
import { createCachedSyncStreamPort } from "./accounts/personal-tools/run-events/stream-port-cache.ts";
import { RUN_USER_EVENTS_ENVELOPE_TYPE } from "./accounts/personal-tools/parent-port.ts";
import type { RuntimePort } from "./dispatch/dispatcher.ts";
import { WorkspaceKnowledgeContext } from "./knowledge/context.ts";
import { KnowLoomBridge } from "./knowledge/knowloom-bridge.ts";
import { describeBoundKnowloomKbs } from "./knowledge/kb-briefs.ts";
import { answerFromBoundKnowloomKbs } from "./knowledge/kb-answers.ts";
import { resolveKnowLoomEndpoint, resolveKnowLoomScopeSources } from "./knowledge/endpoint.ts";
import { KnowledgeProvisioner } from "./knowledge/knowledge-provisioner.ts";
import { createKnowledgeProvisionIssuer } from "./knowledge/supervise-client.ts";
import { startup as startRunKnowledgeScopes, type RunKnowledgeScopeCoordinator } from "./knowledge/run-knowledge-scope.ts";
import {
  CodingTaskService,
  codingTaskIdForInbox,
} from "./coding/task-service.ts";
import { CodingTaskScheduler } from "./coding/task-scheduler.ts";
import { TaskRunner } from "./coding/task-runner.ts";
import { CodingTaskExecutorRouter } from "./coding/executor-router.ts";
import { IntegrationCoordinator } from "./coding/integration-coordinator.ts";
import { CodingNotificationScheduler } from "./coding/notification-service.ts";
import { requiresLocalCodingExecutor } from "./coding/local-executor.ts";
import { DreamScheduler } from "./dream/dream-scheduler.ts";
import { createInstallationOwnerResolver } from "./dream/installation-owner.ts";
import { DreamService } from "./dream/dream-service.ts";
import { RuntimeHost } from "./runtime/runtime-host.ts";
import type { CodingRuntimePort } from "./runtime/coding-task-runtime.ts";
import { AerieCodingRuntime } from "./aerie/aerie-coding-runtime.ts";
import { AerieExecutionLease } from "./aerie/execution-lease.ts";
import { BunAerieProcessPort } from "./aerie/process-port.ts";
import { inspectAerieReadiness } from "./aerie/readiness.ts";
import type { QcaDelegateProbe } from "./qca/delegate-roster.ts";
import { FetchQcaHttpPort } from "./qca/http-port.ts";
import { QcaClient } from "./qca/qca-client.ts";
import { QcaTaskExecutor } from "./qca/qca-task-executor.ts";
import {
  CredentialStore,
  readInjectedBraveApiKey,
  readInjectedExaApiKey,
  readInjectedQcaPat,
} from "./secrets/credential-store.ts";
import {
  resolveWebAccessConfig,
  type WebAccessConfig,
} from "./web/access-config.ts";
import {
  startWebAccessServer,
  type WebAccessServerHandle,
} from "./web/access-server.ts";
import { Registry } from "./storage/registry.ts";
import { routineMetadataDiagnostic } from "./telemetry/delivery.ts";
import { WorkspaceManager } from "./workspaces/workspace-manager.ts";
import { DynamicKnowledgeService } from "./knowledge/dynamic-service.ts";
import { CodingFeedbackCommandService } from "./coding/coding-feedback-command-service.ts";
import {
  AutomationScheduler,
  ensureLocalAutomationResources,
} from "./automation/scheduler.ts";
import { RoutineEffects } from "./automation/effects.ts";
import { AnnouncementScheduler } from "./announcements/scheduler.ts";
import { RobotDeliverySink } from "./notify/robot-sink.ts";
import { effectiveCodingCardTemplateId, type ChannelConnection } from "./domain.ts";
import { PersonalTraceStore } from "./trace/trace-store.ts";
import { createMcpAuditSink } from "./mcp/audit-sink.ts";
import { prunePersonalInboundFiles } from "./media/inbound-file-store.ts";

export async function createAppStreamSendPort(options: {
  adapter: Pick<ChannelRouter, "capabilities" | "startStream" | "updateStream" | "sendFinalized" | "sendPlain">;
  getConnection(connectionId: string): ChannelConnection | null;
  verdictPath: string;
}) {
  const capabilities = (connectionId: string) => {
    const connection = options.getConnection(connectionId);
    const verdict = loadTaskCardVerdict(options.verdictPath);
    const policy = verdict === null ? null : taskCardPolicy(verdict, {
      connectionId,
      templateId: connection === null ? null : effectiveCodingCardTemplateId(connection),
    });
    const { structuredProgress: _adapterProgress, streamingMaxChars: _adapterMax, ...adapterCaps } = options.adapter.capabilities(connectionId);
    return { ...adapterCaps, isolatesStaleUpdates: policy?.isolatesStaleUpdates ?? false,
      ...(policy?.structuredProgress === true ? { structuredProgress: true } : {}),
      ...(policy?.streamingEnabled && Number.isSafeInteger(policy.maxUpdateChars) && policy.maxUpdateChars > 0 && policy.maxUpdateChars <= 1_048_576 ? { streamingMaxChars: policy.maxUpdateChars } : {}) };
  };
  const cached = await createCachedSyncStreamPort({
    port: {
      capabilities: async (connectionId) => capabilities(connectionId),
      startStream: async (input) => { await options.adapter.startStream(input); },
      updateStream: async (input) => { await options.adapter.updateStream(input); },
      sendFinalized: (input) => options.adapter.sendFinalized(input),
    },
    verdictPath: options.verdictPath,
    syncSource: capabilities,
  });
  return {
    // Registry template changes must revoke stale-update trust even when the verdict file did not change.
    capabilities: (connectionId: string) => {
      const { structuredProgress: _cachedProgress, streamingMaxChars: _cachedMax, ...cachedCaps } = cached.capabilities(connectionId);
      const current = capabilities(connectionId);
      return { ...cachedCaps, isolatesStaleUpdates: current.isolatesStaleUpdates,
        ...(current.structuredProgress === true ? { structuredProgress: true } : {}),
        ...(current.streamingMaxChars === undefined ? {} : { streamingMaxChars: current.streamingMaxChars }) };
    },
    prefetch: (connectionIds?: readonly string[]) => cached.prefetch(connectionIds),
    startStream: (input: Parameters<StreamSendPort["startStream"]>[0]) => cached.startStream(input),
    updateStream: (input: Parameters<StreamSendPort["updateStream"]>[0]) => cached.updateStream(input),
    sendFinalized: (input: Parameters<StreamSendPort["sendFinalized"]>[0]) => cached.sendFinalized(input),
    sendPlain: (...args: Parameters<NonNullable<StreamSendPort["sendPlain"]>>) => options.adapter.sendPlain(args[1], { format: "markdown", text: args[2] }),
  };
}

/** The production card visibility resolver, shared by live delivery and recovery. */
export function createAppStreamVisibility(ledger: ChannelTaskLedger, accountEnabled: (userId: string) => boolean, requestRevoked: (requestId: string) => boolean): StreamDeliveryPumpPorts["visibility"] {
  return (streamId) => {
    const record = ledger.streamRecord(streamId);
    if (record === null) return { conversationKind: "direct", tainted: true, epoch: 0, approvalActive: false, recipientAddressable: false };
    const recipientAddressable = record.recipient !== null;
    const intake = ledger.getIntake(record.intakeId);
    if (intake === null || intake.userId === null) return { conversationKind: record.conversationKind, tainted: true, epoch: 0, approvalActive: false, recipientAddressable };
    // Persisted admission scope is authoritative, including after share edits or a restart.
    const session = intake.scopeKey === null
      ? ledger.openSession({ userId: intake.userId, agentOwnerId: intake.agentOwnerId, agentId: intake.agentId, connectionScope: intake.connectionScope, conversationId: intake.conversationId })
      : ledger.getSession(intake.scopeKey);
    if (session === null) return { conversationKind: record.conversationKind, tainted: true, epoch: 0, approvalActive: false, recipientAddressable };
    const revoked = intake.requestId !== null && requestRevoked(intake.requestId);
    const enabled = accountEnabled(intake.userId);
    return {
      conversationKind: record.conversationKind,
      publicGroupResult: record.conversationKind === "group" && intake.scopeKey !== null && ledger.sessionUsesSharedIdentity(intake.scopeKey, intake.connectionScope),
      tainted: session.taintedAt !== null || (intake.requestId !== null && ledger.requestUsedKnowledge(intake.userId, intake.requestId)),
      epoch: session.epoch,
      approvalActive: intake.state === "settled" && intake.outcome === "task" && enabled && !revoked,
      recipientAddressable,
    };
  };
}

export function createAppStreamDeliveryPump(options: Omit<StreamDeliveryPumpPorts, "ledger" | "trace"> & { dataRoot: string; ledger: ChannelTaskLedger }): StreamDeliveryPump {
  const diagnostics: Record<string, { title: string; code: string }> = {
    "channel.stream_tick_failed": { title: "流式投递这一轮失败", code: "stream_tick_failed" },
    "channel.stream_settle_failed": { title: "流式投递回写失败", code: "stream_settle_failed" },
    "channel.stream_send_failed": { title: "任务卡片投递失败", code: "send_rejected" },
    "channel.stream_timeout": { title: "任务卡片投递超时", code: "send_timeout" },
    "channel.stream_fallback_visibility_failed": { title: "流式回退可见性复核失败", code: "stream_visibility_failed" },
    "channel.stream_fallback_failed": { title: "流式通道回退成品消息失败", code: "send_rejected" },
  };
  const safeCodes = new Set<string>([...CHANNEL_DELIVERY_CODES, "send_rejected", "send_timeout"]);
  // Serve writes only fixed delivery diagnostics into the same task trace the owner's Console reads.
  const traces = new PersonalTraceStore(options.dataRoot, { readonly: true });
  // The console may start after serve; discover its published origin on every link build.
  const origin = () => options.consoleUrl ?? readPublishedConsoleOrigin(options.dataRoot);
  return new StreamDeliveryPump({
    ...options,
    taskId: streamId => {
      const record = options.ledger.streamRecord(streamId);
      return record === null ? null : options.ledger.getIntake(record.intakeId)?.requestId ?? null;
    },
    taskUrl: (streamId) => {
      const record = options.ledger.streamRecord(streamId);
      const intake = record === null ? null : options.ledger.getIntake(record.intakeId);
      const taskId = intake?.requestId ?? record?.intakeId ?? streamId;
      return `${origin() ?? "/"}#tasks/${encodeURIComponent(taskId)}`;
    },
    reportUrl: (taskId: string) => {
      const base = origin();
      return base === undefined ? null : reportUrl(base, reportSigningKey(options.dataRoot), taskId);
    },
    artifactLinks: (streamId: string, body: string) => {
      const base = origin();
      if (base === undefined) return [];
      const record = options.ledger.streamRecord(streamId);
      const intake = record === null ? null : options.ledger.getIntake(record.intakeId);
      const userId = intake?.userId ?? null;
      if (userId === null) return [];
      const key = reportSigningKey(options.dataRoot);
      const name = /`([^`\n]{1,120}\.(?:md|markdown|txt|csv|json))`/u.exec(body)?.[1] ?? null;
      const links: Array<{ label: string; url: string; report?: boolean }> = [];
      const seen = new Set<string>();
      for (const match of body.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu)) {
        const revision = match[0].toLowerCase();
        if (seen.has(revision)) continue;
        seen.add(revision);
        if (!existsSync(join(options.dataRoot, "artifacts", userId, revision))) continue;
        links.push({ label: name === null ? `打开产物报告（${revision.slice(0, 8)}）` : `打开产物 ${name}`, url: artifactUrl(base, key, userId, revision), ...(name !== null && /\.(?:md|markdown|txt)$/iu.test(name) ? { report: true } : {}) });
        if (links.length >= 3) break;
      }
      return links;
    },
    trace: (step) => {
      const diagnostic = diagnostics[step.kind];
      const streamId = step.detail?.stream_id;
      if (diagnostic === undefined || typeof streamId !== "string") return;
      const record = options.ledger.streamRecord(streamId);
      const intake = record === null ? null : options.ledger.getIntake(record.intakeId);
      if (intake?.userId === null || intake?.userId === undefined || intake.requestId === null) return;
      const suppliedCode = step.detail?.error_code;
      const code = typeof suppliedCode === "string" && safeCodes.has(suppliedCode) ? suppliedCode : diagnostic.code;
      traces.append(intake.userId, intake.requestId, [{
        at: (options.now ?? Date.now)(), origin: "host", kind: step.kind,
        title: diagnostic.title, level: step.level ?? "error",
        detail: { stream_id: streamId, error_code: code },
      }]);
    },
  });
}

/** Open only for scheduled streams; a missing/unreadable control store fails closed. */
function createScheduleStreamFence(paths: VoxLoomPaths, registry: Registry, ledger: ChannelTaskLedger): ReturnType<typeof scheduleStreamFence> {
  const call = <T>(run: (fence: ReturnType<typeof scheduleStreamFence>) => T): T => {
    const handle = openScheduleDeliveryStore(paths.root);
    try {
      const traces = new PersonalTraceStore(paths.root, { readonly: true });
      return run(scheduleStreamFence(new ScheduleConversationDelivery({ ledger, store: handle.store, ...scheduleRegistryFacts(paths, registry),
        trace: (userId, requestId, outcome) => traces.append(userId, requestId, [{ at: Date.now(), origin: "host", level: "info", kind: "channel.schedule_delivery", title: "定时任务投递结果", detail: { outcome } }]),
        attention: true,
        attentionTrace: (userId, requestId, kind, detail) => traces.append(userId, requestId, [{ at: Date.now(), origin: "host", level: "info", kind,
          title: kind === "attention.deferred" ? "按节奏策略推迟发送" : kind === "attention.suppressed" ? "与上次已告知内容相同，未重复发送" : "合并为一条消息发送", detail }]) })));
    } finally { handle.close(); }
  };
  return {
    matches: record => ledger.getIntake(record.intakeId)?.scheduleOrigin !== undefined,
    allowed: record => { try { return call(f => f.allowed(record)); } catch { return false; } },
    before: (record, key) => { try { return call(f => f.before(record, key)); } catch { return false; } },
    silent: record => { try { return call(f => f.silent(record)); } catch { return false; } },
    // Pacing fails open: an unreadable policy store delivers the result as it would have been delivered without one.
    pace: (record, body, now) => { try { return call(f => f.pace(record, body, now)); } catch { return { action: "deliver" as const }; } },
    combinedBody: record => { try { return call(f => f.combinedBody(record)); } catch { return null; } },
    sent: (record, key, terminal) => call(f => f.sent(record, key, terminal)),
    failed: (record, code) => call(f => f.failed(record, code)),
  };
}

const WORKSPACE_MAINTENANCE_MS = 60 * 60 * 1_000;
// The console edits connections in its own process, so serve re-reads the
// registry on this cadence. Slower than health sampling to keep a refused
// connection from being retried every second.
const CHANNEL_RECONCILE_MS = 5_000;

function resolveAerieBinary(paths: VoxLoomPaths, required: boolean): string | null {
  const candidate = isAbsolute(paths.aerieBinary)
    ? paths.aerieBinary
    : Bun.which(paths.aerieBinary) ?? null;
  if (candidate === null) {
    if (required) throw new Error("Aerie coding executor is configured but unavailable");
    return null;
  }
  try {
    accessSync(candidate, constants.X_OK);
    return realpathSync(candidate);
  } catch {
    if (required) throw new Error("Aerie coding executor is configured but not executable");
    return null;
  }
}

function createAerieRuntime(
  paths: VoxLoomPaths,
  required: boolean,
  dataIdentity: string,
  knowledgeScopes: RunKnowledgeScopeCoordinator,
): AerieCodingRuntime {
  const binary = resolveAerieBinary(paths, required) ?? paths.aerieBinary;
  mkdirSync(paths.aerieDataDir, { recursive: true, mode: 0o700 });
  return new AerieCodingRuntime({
    process: new BunAerieProcessPort({ binary }),
    dataIdentity,
    dataDir: paths.aerieDataDir,
    lease: new AerieExecutionLease({
      lockFile: join(paths.aerieDataDir, ".voxloom-executor-lease.sqlite"),
    }),
    knowledgeScopes,
  });
}

/**
 * Startup and hourly maintenance (plan 2.10.2 M2-d). It covers every
 * installation that keeps a workspace, including paused and unbound_retained
 * ones: expired messages, expired unconfirmed memory entries (forgotten, text
 * removed, no tombstone), journal summaries older than 30 days, and run
 * lineage 30 days after the run's terminal time.
 */
export function maintainWorkspaces(
  registry: Registry,
  workspaces: WorkspaceManager,
  now: number,
  personalMemory?: (Pick<PersonalMemoryManager, "stores" | "open"> & Partial<Pick<PersonalMemoryManager, "personStores" | "openPerson">>) | null,
  dataRoot?: string,
): void {
  for (const installation of registry.listInstallations()) {
    try {
      const store = workspaces.open(installation);
      store.purgeExpiredMessages(now);
      // group-memory-basic keeps the hourly lifecycle upkeep (pending expiry, outbox retries) for installation stores.
      if (groupMemoryBasicEnabled()) {
        store.memory().expireUnconfirmed(now);
        // Mode A retries for registry-side effects of earlier forgets.
        drainMemoryOutbox(store, registry, now);
      }
    } catch {
      // Workspace identity/path failures stay isolated. Doctor and explicit
      // workspace commands surface the affected installation.
    }
  }
  if (personalMemory !== null && personalMemory !== undefined && featureEnabled("personal-memory")) maintainPersonalStores(registry, personalMemory, now);
  if (dataRoot !== undefined) {
    try { prunePersonalInboundFiles(dataRoot, now); } catch { /* retried by the next hourly pass */ }
  }
  try {
    registry.purgeRunLineage(now);
  } catch {
    // Retried by the next hourly pass.
  }
}

/**
 * M3 (P0-4): hygiene of every personal store, by store (not by DM installation): expired messages, expired unconfirmed entries,
 * the outcome index bound, the 2,000-active cap and the memory outbox. Failures stay isolated per store.
 */
export function maintainPersonalStores(
  registry: Registry,
  personalMemory: Pick<PersonalMemoryManager, "stores" | "open"> & Partial<Pick<PersonalMemoryManager, "personStores" | "openPerson">>,
  now: number,
): void {
  let stores: ReturnType<PersonalMemoryManager["stores"]> = [];
  try { stores = personalMemory.stores(); } catch { return; }
  // P2-3: the account's person store gets the same hygiene as its Agent stores.
  let persons: ReturnType<PersonalMemoryManager["personStores"]> = [];
  try { persons = personalMemory.personStores?.() ?? []; } catch { persons = []; }
  const targets: Array<() => ReturnType<PersonalMemoryManager["open"]>> = [
    ...stores.map(entry => () => personalMemory.open(entry)),
    ...persons.map(entry => () => personalMemory.openPerson!(entry.accountId)),
  ];
  for (const openStore of targets) {
    try {
      const store = openStore();
      store.purgeExpiredMessages(now);
      store.memory().expireUnconfirmed(now);
      new OutcomeMemory(store).sweep(now);
      store.memory().enforceCaps({ maxActive: PERSONAL_MAX_ACTIVE }, now);
      drainMemoryOutbox(store, registry, now);
    } catch {
      // One damaged store never blocks the others; retried by the next hourly pass.
    }
  }
}

/** R12: the repository checkout cache of every Agent home, on the same hourly tick as workspace maintenance (not Dream). */
export function maintainRepoCache(paths: VoxLoomPaths, now: number): void {
  try {
    pruneRepoCaches({ paths, policy: effectiveRepoCache(paths), now });
  } catch {
    // Retried by the next hourly pass.
  }
}

function hasUnfinishedAerieTasks(
  registry: Registry,
  workspaces: WorkspaceManager,
): boolean {
  for (const installation of registry.listInstallations()) {
    try {
      if (workspaces.open(installation).listCodingTasks().some(
        (task) =>
          task.executorKind === "aerie" &&
          task.status !== "completed" &&
          task.status !== "failed" &&
          task.status !== "cancelled",
      )) return true;
    } catch {
      // Workspace diagnostics surface inaccessible installations separately.
    }
  }
  return false;
}

export function createFeedbackAcceptance(
  registry: Registry,
  workspaces: WorkspaceManager,
): AcceptFeedback {
  return async (feedback) => {
    const codingDelivery = registry.getCodingDeliveryByResponseId(feedback.responseId);
    if (codingDelivery !== null) {
      const installation = registry.getInstallation(codingDelivery.installationId);
      const connection = installation === null
        ? null
        : registry.getConnection(installation.connectionId);
      if (
        installation === null ||
        connection === null ||
        connection.connectionId !== feedback.connectionId ||
        connection.provider !== feedback.provider
      ) {
        throw new Error("feedback response is not owned by this connection");
      }
      const store = workspaces.open(installation);
      const delivery = store.getCodingTaskDelivery(codingDelivery.deliveryId);
      const attempt = delivery === null
        ? null
        : store.getCodingTaskAttempt(delivery.attemptId);
      const task = attempt === null
        ? null
        : store.getLogicalCodingTask(attempt.taskId);
      const result = delivery?.resultId === null || delivery?.resultId === undefined
        ? null
        : store.getCodingTaskResult(delivery.resultId);
      if (
        delivery === null ||
        delivery.state !== "delivered" ||
        delivery.kind !== "completion_direct" ||
        attempt === null ||
        task === null ||
        task.installationId !== installation.installationId ||
        (delivery.resultId !== null && result === null)
      ) {
        throw new Error("feedback coding delivery is unavailable");
      }
      const recorded = new CodingFeedbackCommandService(store).record({
        providerEventId: feedback.providerEventId,
        responseId: feedback.responseId,
        sourceInboxId: task.sourceInboxId,
        provider: feedback.provider,
        actorId: feedback.actorId,
        reaction: feedback.sentiment,
        ...(feedback.comment === undefined ? {} : { comment: feedback.comment }),
        attemptId: attempt.attemptId,
        resultId: result?.resultId ?? null,
        deliveryId: delivery.deliveryId,
        occurredAt: feedback.occurredAt,
      });
      const recordedAt = Date.now();
      if (!recorded.replayed && feedback.sentiment === "positive" && result !== null) {
        const messages = store.listConversationMessages();
        const question = messages.find((message) =>
          message.inboxId === task.sourceInboxId
        );
        const answerMessage = messages.find((message) =>
          message.retentionKey === `coding-result:${result.resultId}`
        );
        if (question !== undefined && featureEnabled("group-memory")) {
          new DynamicKnowledgeService(store).proposeAutomatic({
            sourceRuntimeRunId:
              `feedback:${result.resultDigest}:${feedback.actorId}`,
            question: question.text,
            answer: result.summary,
            kind: "solution",
            sourceMessageIds: [
              question.messageId,
              ...(answerMessage === undefined ? [] : [answerMessage.messageId]),
            ],
            // L7, coding delivery branch: the task's frozen epoch, independent
            // of whether any chat message still exists.
            sourceForgetEpoch: store.getCodingTaskSourceForgetEpoch(task.taskId),
            questionMessageId: question.messageId,
            proposerActorId: feedback.actorId,
            createdAt: recordedAt,
          }, "feedback");
        }
      }
      return { inboxId: task.sourceInboxId, duplicate: recorded.replayed };
    }
    const inbox = registry.getInboxByResponseId(feedback.responseId);
    if (
      inbox === null ||
      inbox.event.connectionId !== feedback.connectionId ||
      inbox.event.provider !== feedback.provider
    ) {
      throw new Error("feedback response is not owned by this connection");
    }
    const installation = registry.findInstallation(
      inbox.event.provider,
      inbox.event.connectionId,
      inbox.event.conversationId,
    );
    if (installation === null) {
      throw new Error("feedback installation is unavailable");
    }
    if (feedback.provider !== "dingtalk" && feedback.provider !== "feishu") {
      throw new Error("feedback is not supported on this channel");
    }
    const store = workspaces.open(installation);
    const recordedAt = Date.now();
    const recorded = store.recordFeedback({
      providerEventId: feedback.providerEventId,
      responseId: feedback.responseId,
      sourceInboxId: inbox.inboxId,
      provider: feedback.provider,
      actorId: feedback.actorId,
      sentiment: feedback.sentiment,
      ...(feedback.comment === undefined ? {} : { comment: feedback.comment }),
      occurredAt: feedback.occurredAt,
      recordedAt,
    });
    if (recorded.inserted) {
      store.retainFeedbackMessage({
        providerEventId: feedback.providerEventId,
        actorId: feedback.actorId,
        sentiment: feedback.sentiment,
        occurredAt: feedback.occurredAt,
        recordedAt,
      });
    }
    if (feedback.sentiment === "negative" && featureEnabled("group-memory")) {
      // M5 👎: a retire proposal for the entries this answer was submitted
      // with. Idempotent by the feedback event ID, so a replayed callback
      // (inserted=false) completes a proposal an interrupted first attempt
      // did not finish, and never creates a second one.
      handleNegativeFeedback({ registry, store, installation, inbox, feedback, now: recordedAt });
    }
    if (recorded.inserted && feedback.sentiment === "positive" && featureEnabled("group-memory")) {
      const messages = store.listConversationMessages();
      const question = messages.find(
        (message) => message.inboxId === inbox.inboxId,
      );
      const taskId = codingTaskIdForInbox(inbox.inboxId);
      const task = store.getCodingTask(taskId);
      const foregroundRunId = registry.getRun(inbox.inboxId)?.runtimeRunId;
      const answerMessage = [...messages].reverse().find((message) =>
        message.direction === "assistant" &&
        (message.runtimeRunId === foregroundRunId ||
          message.runtimeRunId === task?.parentRuntimeRunId ||
          message.runtimeRunId?.startsWith(`coding-context:${taskId}:`) === true)
      );
      const projected = task?.publicProjection.summary.trim() ?? "";
      const answer = projected || answerMessage?.text.trim() || "";
      if (question !== undefined && answer !== "") {
        new DynamicKnowledgeService(store).proposeAutomatic({
          sourceRuntimeRunId:
            `feedback:${feedback.responseId}:${feedback.actorId}`,
          question: question.text,
          answer,
          kind: "solution",
          sourceMessageIds: [
            question.messageId,
            ...(answerMessage === undefined ? [] : [answerMessage.messageId]),
          ],
          // L7: a projected task summary carries the task epoch; a chat answer
          // carries its own message epoch. Unknown stays null.
          sourceForgetEpoch: projected !== "" && task !== null
            ? store.getCodingTaskSourceForgetEpoch(task.taskId)
            : answerMessage === undefined ? null : store.memory().messageSourceEpoch(answerMessage.messageId) ?? null,
          questionMessageId: question.messageId,
          proposerActorId: feedback.actorId,
          createdAt: recordedAt,
        }, "feedback");
      }
    }
    return { inboxId: inbox.inboxId, duplicate: !recorded.inserted };
  };
}

export interface QcaExecutorBinding {
  qca?: { identity: string; executor: QcaTaskExecutor };
}

// Delegated tasks are refused at runtime when nothing is bound for the `qca`
// kind, so this decision is the whole difference between a facade that can
// reach the platform and one that silently cannot.
export function qcaExecutorBinding(options: {
  endpoint: string;
  token: string;
  workspaces: WorkspaceManager;
}): QcaExecutorBinding {
  if (options.endpoint === "" || options.token.trim() === "") return {};
  return {
    qca: {
      identity: "qca",
      executor: new QcaTaskExecutor({
        workspaces: options.workspaces,
        client: new QcaClient({
          port: new FetchQcaHttpPort({
            endpoint: options.endpoint,
            token: options.token,
          }),
        }),
      }),
    },
  };
}

// Separate from qcaExecutorBinding rather than folded into its return value:
// that object is spread into the CodingTaskExecutorRouter constructor, and a
// spread carries no excess-property check, so an extra key would be passed
// along and silently ignored rather than caught. The inputs differ too — the
// binding needs a WorkspaceManager, the probe does not.
export function qcaDelegateProbe(options: {
  endpoint: string;
  token: string;
}): QcaDelegateProbe | undefined {
  if (options.endpoint === "" || options.token.trim() === "") return undefined;
  return new QcaClient({
    port: new FetchQcaHttpPort({
      endpoint: options.endpoint,
      token: options.token,
    }),
  });
}

export interface AppReadiness {
  storage: "ready";
  runtime: "ready";
  codingExecutor: {
    kind: "aerie" | "runtime";
    status: "ready" | "unused";
    identity: string;
  };
  channels: Record<string, ChannelHealth>;
}

export type ShutdownWaiter = () => Promise<void>;

export function waitForShutdownSignal(): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

const SHUTDOWN_STEP_MS = 8_000;

function boundedShutdownStep(step: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SHUTDOWN_STEP_MS);
    timer.unref?.();
  });
  const pending = step();
  pending.catch(() => {});
  return Promise.race([pending, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

export interface AppHostOptions {
  accountWorker?: boolean;
  chatWorker?: boolean;
  /** Trusted current host authority for p: sources. Without it (notably an isolated account worker), p: is denied. */
  knowledgeEntitlements?: () => readonly SharedKnowledgeProvision[];
  workbench?: {
    hostname?: string;
    port?: number;
    publicOrigin?: string;
    autoCreate?: boolean;
    application?: boolean;
    open?: boolean;
  };
}

export function projectWorkerRunEvents(base: RuntimePort, link: { sendRunEvents(envelope: unknown): boolean }): RuntimePort {
  const methods = new WeakMap<Function, Function>();
  const run = (input: Parameters<RuntimePort["run"]>[0], options: Parameters<RuntimePort["run"]>[1]) => base.run(input, {
    ...options,
    onEvent: (event) => {
      try { options?.onEvent?.(event); } catch { /* Observation never suppresses user progress. */ }
      const events = projectRunEnvelope(event);
      if (events.length === 0) return;
      const route = workerRunEventRoute(input);
      link.sendRunEvents({ type: RUN_USER_EVENTS_ENVELOPE_TYPE, taskId: route.taskId, runRound: route.runRound, events });
    },
    onOutput: async (event) => {
      await options?.onOutput?.(event);
      const route = workerRunEventRoute(input);
      link.sendRunEvents({
        type: RUN_USER_EVENTS_ENVELOPE_TYPE,
        taskId: route.taskId,
        runRound: route.runRound,
        events: projectOutputEvent(event),
      });
    },
  });
  return new Proxy(base, {
    get(target, property) {
      if (property === "run") return run;
      // RuntimeHost's methods and getters own private fields on the base instance.
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const existing = methods.get(value);
      if (existing !== undefined) return existing;
      const bound = value.bind(target);
      methods.set(value, bound);
      return bound;
    },
  });
}

/**
 * The personal dispatch wire's resume suffix: a fresh dispatch carries the bare correlationId (round 1) and a reply
 * resume carries `<correlationId>:reply:<n>` (round n+1). Only personal wires may read it: coding resumes reuse the
 * same `:reply:` prefix for `sourceInboxId` (runtime-host runCodingTask), which is a different semantic.
 */
export function personalDispatchRunRound(input: { correlationId: string }): number {
  const [base, ...replies] = input.correlationId.split(":reply:");
  return base !== "" && replies.length > 0 && replies.every(part => /^[0-9]+$/.test(part))
    ? Number(replies[replies.length - 1]) + 1
    : 1;
}

/**
 * The root's dispatch boundary: stamps the explicit round carrier onto a personal run wire before it leaves the
 * parent, so the worker projection reads a dispatch parameter instead of parsing the shared `:reply:` prefix.
 */
export function stampPersonalRunRound(wire: Record<string, unknown>): Record<string, unknown> {
  const correlationId = typeof wire.correlationId === "string" ? wire.correlationId : "";
  const sessionScopeId = typeof wire.sessionScopeId === "string" ? wire.sessionScopeId : "";
  if (correlationId === "" || !sessionScopeId.startsWith("personal:")) return wire;
  return { ...wire, runRound: personalDispatchRunRound({ correlationId }) };
}

/**
 * The worker projection's round source, in priority order: the explicit dispatch parameter (`runRound`, stamped by
 * the root at dispatch time) wins; absent it, a `personal:<taskId>` scope may fall back to the wire's `:reply:<n>`
 * resume suffix; every other scope (coding resumes carry `:reply:<sourceInboxId>`) stays round 1.
 */
function workerRunEventRoute(input: { correlationId: string; sessionScopeId?: string; runRound?: number }): { taskId: string; runRound: number } {
  const [base] = input.correlationId.split(":reply:");
  const scope = input.sessionScopeId ?? "";
  const personal = scope.startsWith("personal:");
  const explicit = input.runRound;
  const runRound = typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1
    ? explicit
    : personal ? personalDispatchRunRound({ correlationId: input.correlationId }) : 1;
  return { taskId: personal ? scope.slice("personal:".length) : base ?? "", runRound };
}

export function parentLinkRunEventsSink(service: { pushRunUserEvents(runRef: string, envelope: unknown): void }) {
  return (envelope: { taskId: string; runRound: number; events: unknown }): void => {
    service.pushRunUserEvents(envelope.taskId, envelope);
  };
}

let runEventsSinkBound: ReturnType<typeof parentLinkRunEventsSink> | null = null;
/**
 * The serve root binds this once its personal service exists; account-worker envelopes then reach pushRunUserEvents.
 * A repeat bind warns and keeps the first binding: two services must never silently steal each other's envelopes.
 * Pass null to unbind before rebinding.
 */
export function bindParentLinkRunEventsSink(service: { pushRunUserEvents(runRef: string, envelope: unknown): void } | null): void {
  if (service === null) { runEventsSinkBound = null; return; }
  if (runEventsSinkBound !== null) {
    console.warn("VoxLoom run events sink is already bound; keeping the first binding (unbind with null first)");
    return;
  }
  runEventsSinkBound = parentLinkRunEventsSink(service);
}

export function parentLinkRunEventsSinkBound(): ReturnType<typeof parentLinkRunEventsSink> | null {
  return runEventsSinkBound;
}

export class AppHost {
  readonly readiness: AppReadiness;
  readonly workbenchOpenUrl: string | null;
  /** R11: whether the coding pipeline (task scheduler, notifications, executor router) was started; false without the coding-pipeline feature. */
  readonly codingPipelineStarted: boolean;
  /** R13: the group-memory services (Dream scheduler) were started; false when the `group-memory` feature is off. */
  readonly groupMemoryStarted: boolean;
  readonly #registry: Registry;
  readonly #runtime: RuntimeHost;
  readonly #dispatcher: Dispatcher;
  readonly #taskScheduler: CodingTaskScheduler | null;
  readonly #notificationScheduler: CodingNotificationScheduler | null;
  readonly #automationScheduler: AutomationScheduler;
  readonly #announcementScheduler: AnnouncementScheduler;
  readonly #dreamScheduler: DreamScheduler | null;
  readonly #channels: ChannelRouter;
  readonly #supervisor: ChannelSupervisor;
  readonly #workbench: WorkbenchAdapter;
  readonly #healthTimer: ReturnType<typeof setInterval> | null;
  readonly #reconcileTimer: ReturnType<typeof setInterval> | null;
  readonly #maintenanceTimer: ReturnType<typeof setInterval> | null;
  readonly #workspaces: WorkspaceManager;
  readonly #personalMemory: PersonalMemoryManager | null;
  readonly #webAccessServer: WebAccessServerHandle | null;
  readonly #knowledgeScopes: RunKnowledgeScopeCoordinator;
  readonly #channelLedger: ChannelTaskLedger | null;
  readonly #questionActionQueue: QuestionCardActionQueue | null;
  readonly #loopTransport: WorkbenchLoopTransport | null;
  readonly #grantStore: GrantStore | null;
  readonly #streamPump: StreamDeliveryPump | null;
  readonly #deliveryPump: PrivateTaskDeliveryPump | null;
  readonly #privateTaskWorker: { close(): void } | null;
  readonly #sharedMcpHost: McpMountHost | null;
  #closed = false;

  private constructor(options: {
    registry: Registry;
    runtime: RuntimeHost;
    dispatcher: Dispatcher;
    taskScheduler: CodingTaskScheduler | null;
    notificationScheduler: CodingNotificationScheduler | null;
    automationScheduler: AutomationScheduler;
    announcementScheduler: AnnouncementScheduler;
    dreamScheduler: DreamScheduler | null;
    channels: ChannelRouter;
    supervisor: ChannelSupervisor;
    workbench: WorkbenchAdapter;
    readiness: AppReadiness;
    healthTimer?: ReturnType<typeof setInterval> | null;
    reconcileTimer?: ReturnType<typeof setInterval> | null;
    maintenanceTimer?: ReturnType<typeof setInterval> | null;
    workspaces: WorkspaceManager;
    personalMemory?: PersonalMemoryManager | null;
    webAccessServer?: WebAccessServerHandle | null;
    knowledgeScopes: RunKnowledgeScopeCoordinator;
    channelLedger?: ChannelTaskLedger | null;
    questionActionQueue?: QuestionCardActionQueue | null;
    loopTransport?: WorkbenchLoopTransport | null;
    grantStore?: GrantStore | null;
    streamPump?: StreamDeliveryPump | null;
    deliveryPump?: PrivateTaskDeliveryPump | null;
    privateTaskWorker?: { close(): void } | null;
    sharedMcpHost?: McpMountHost | null;
    workbenchOpenUrl?: string | null;
  }) {
    this.#registry = options.registry;
    this.#runtime = options.runtime;
    this.#dispatcher = options.dispatcher;
    this.#taskScheduler = options.taskScheduler;
    this.codingPipelineStarted = options.taskScheduler !== null;
    this.groupMemoryStarted = options.dreamScheduler !== null;
    this.#notificationScheduler = options.notificationScheduler;
    this.#automationScheduler = options.automationScheduler;
    this.#announcementScheduler = options.announcementScheduler;
    this.#dreamScheduler = options.dreamScheduler;
    this.#channels = options.channels;
    this.#supervisor = options.supervisor;
    this.#workbench = options.workbench;
    this.#healthTimer = options.healthTimer ?? null;
    this.#reconcileTimer = options.reconcileTimer ?? null;
    this.#maintenanceTimer = options.maintenanceTimer ?? null;
    this.#workspaces = options.workspaces;
    this.#personalMemory = options.personalMemory ?? null;
    this.#webAccessServer = options.webAccessServer ?? null;
    this.#channelLedger = options.channelLedger ?? null;
    this.#questionActionQueue = options.questionActionQueue ?? null;
    this.#loopTransport = options.loopTransport ?? null;
    this.#grantStore = options.grantStore ?? null;
    this.#streamPump = options.streamPump ?? null;
    this.#deliveryPump = options.deliveryPump ?? null;
    this.#privateTaskWorker = options.privateTaskWorker ?? null;
    this.#sharedMcpHost = options.sharedMcpHost ?? null;
    this.#knowledgeScopes = options.knowledgeScopes;
    this.readiness = options.readiness;
    this.workbenchOpenUrl = options.workbenchOpenUrl ?? null;
  }

  static async start(
    paths: VoxLoomPaths,
    options: AppHostOptions = {},
  ): Promise<AppHost> {
    const registry = Registry.open(paths.registryDb);
    let runtime: RuntimeHost | null = null;
    let dispatcher: Dispatcher | null = null;
    let channelLedger: ChannelTaskLedger | null = null;
    let grantStore: GrantStore | null = null;
    let runEventLog: RunEventLog | null = null;
    let questionActionQueue: QuestionCardActionQueue | null = null;
    let loopTransport: WorkbenchLoopTransport | null = null;
    let streamPump: StreamDeliveryPump | null = null;
    let deliveryPump: PrivateTaskDeliveryPump | null = null;
    let privateTaskWorker: ReturnType<typeof attachWorkerPrivateTask> | null = null;
    let taskScheduler: CodingTaskScheduler | null = null;
    let notificationScheduler: CodingNotificationScheduler | null = null;
    let automationScheduler: AutomationScheduler | null = null;
    let announcementScheduler: AnnouncementScheduler | null = null;
    let dreamScheduler: DreamScheduler | null = null;
    let channels: ChannelRouter | null = null;
    let channelSupervisor: ChannelSupervisor | null = null;
    let workbenchAdapter: WorkbenchAdapter | null = null;
    let healthTimer: ReturnType<typeof setInterval> | null = null;
    let reconcileTimer: ReturnType<typeof setInterval> | null = null;
    let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
    let webAccessServer: WebAccessServerHandle | null = null;
    let sharedMcpHost: McpMountHost | null = null;
    let sharedMcpConfirmations: SharedMcpConfirmationRouter | null = null;
    let knowledgeScopes: RunKnowledgeScopeCoordinator | null = null;
    const workspaces = new WorkspaceManager(paths.workspacesDir);
    // S5b-2b: the owner x agent personal memory stores (DM conversations of bound owners; Dream); only with the `personal-memory` feature.
    const personalMemory = featureEnabled("personal-memory") ? new PersonalMemoryManager(personalMemoryDir(paths), {
      // M4: a forget of a migrated-in entry reaches its sealed source row in the DM installation's own store.
      openInstallation: installationId => { const installation = registry.getInstallation(installationId); return installation === null ? null : workspaces.open(installation); },
    }) : null;
    // Read once: an account worker takes its parent's value, a root process the platform settings.
    const localExecutionDisabled = resolveLocalExecution(paths, process.env).disabled;
    try {
      const credentials = CredentialStore.open(paths.credentialsFile);
      // A tenant worker cannot turn its own cache/state into root authorization.
      // The root uses the real provisioner; an embedder may inject the same live
      // view for a worker without giving that worker root DB access.
      const knowledgeProvisioner = options.accountWorker === true ? null : new KnowledgeProvisioner({
        paths, registry, issuer: createKnowledgeProvisionIssuer(),
      });
      const knowledgeEntitlements = options.knowledgeEntitlements ?? (knowledgeProvisioner === null ? undefined
        : () => knowledgeProvisioner.entitlements(PLATFORM_OWNER_ACCOUNT_ID));
      // Group-shared MCP tools resolve against this process's own settings and credentials (a worker's paths are its tenant root);
      // the loopback proxy only starts on the first shared run.
      // Write calls wait on the group confirmation router (its port is the host's only one); the prompt is delivered by the dispatcher.
      sharedMcpConfirmations = createSharedMcpConfirmationRouter({
        send: (prompt) => dispatcher?.sendSharedMcpPrompt(prompt),
        audit: (installationId, detail) => registry.recordSharedMcpWrite(installationId, detail),
        countApprovedSince: (installationId, since, level) => registry.countSharedMcpWrites(installationId, { outcome: "approved", since, level }),
      });
      sharedMcpHost = createMcpMountHost({
        paths, credentials, confirmation: sharedMcpConfirmations.port,
        // Every line still goes to stdout and is persisted in mcp_audit; upstream results of group-shared writes also stay in the registry audit.
        audit: createMcpAuditSink(registry),
      });
      // Opened before the workbench adapter so its serve-kind account workers can lend it to the private-task IPC. An
      // account worker never opens it: it hands intake up to this process and sends deliveries it is handed.
      if (options.accountWorker !== true) {
        try { channelLedger = ChannelTaskLedger.open(paths.root); }
        catch { console.warn("private_task_ledger_unavailable"); }
      }
      // Group skill grants are read by this (root) process's dispatcher. The Console process writes them; both open the same
      // SQLite file (WAL), so this process only ever reads through GrantResolver. An account worker has no grants.
      if (options.accountWorker !== true) {
        try { grantStore = GrantStore.open(paths.root); }
        catch { console.warn("grant_store_unavailable"); }
      }
      if (options.accountWorker !== true) {
        try { runEventLog = new RunEventLog(realpathSync(paths.root)); }
        catch { console.warn("run_event_log_unavailable"); }
      }
      if (channelLedger !== null && runEventLog !== null) questionActionQueue = new QuestionCardActionQueue(paths.root);
      const taskCardVerdictPath = join(paths.root, "control", "task-card-verdict.json");
      // The platform owns E0 evidence; tenant sandboxes cannot read it and only execute parent-approved sends.
      const taskCardVerdict = options.accountWorker === true ? null : loadTaskCardVerdict(taskCardVerdictPath);
      const streamReceiptLedger = channelLedger;
      const streamReceipts = streamReceiptLedger === null ? null : {
        streamRecord: (streamId: string) => {
          const record = streamReceiptLedger.streamRecord(streamId);
          return record === null ? null : { connectionId: record.connectionId, createState: record.createState, providerReceipt: record.providerReceipt };
        },
      };
      const knownSecrets = () => credentials.redactionSecrets();
      // Provider keys only. Whether a run gets web tools is decided per run by resolveWebAccess (operator setting read
      // at run time, then the conversation override), so the server itself is always available to approved runs.
      const webAccessConfig = (): WebAccessConfig =>
        resolveWebAccessConfig({
          enabled: true,
          exaApiKey: readInjectedExaApiKey(),
          braveApiKey: readInjectedBraveApiKey(),
        });
      webAccessServer = await startWebAccessServer({ config: webAccessConfig });
      // Only the account-local proxy is started here, never KnowLoom itself.
      // Both executors share the same durable grants and listener lifecycle.
      knowledgeScopes = await startRunKnowledgeScopes({
        root: paths.root,
        registry,
        sources: () => resolveKnowLoomScopeSources(paths, credentials, {
          allInstallationShares: true,
          ...(knowledgeEntitlements === undefined ? {} : { entitlements: knowledgeEntitlements }),
        }),
      });
      runtime = await RuntimeHost.start({
        rootProcessRole:"serve",
        paths,
        sessionStore: registry,
        localExecutionDisabled,
        gitCredentialPolicy: true,
        knowledgeScopes,
        knowloomKbCatalog: (kbIds, context) => describeBoundKnowloomKbs({
          paths, credentials, ...(knowledgeEntitlements === undefined ? {} : { entitlements: knowledgeEntitlements }),
        }, kbIds, context),
        // QA lane: the host answers from the bound bases itself (every source, answer mode) and the model gets facts, not tools.
        knowloomKbAnswer: (kbIds, question, context) => answerFromBoundKnowloomKbs({
          paths, credentials,
          ...(knowledgeEntitlements === undefined ? {} : { entitlements: knowledgeEntitlements }),
        }, kbIds, question, context),
        // M6: group_memory reads and writes the same workspace connections as the dispatcher.
        // `knowloomConnection` is deliberately not passed: the coordinator above is
        // built with the scoped connection resolver, and the account-wide endpoint
        // is no longer handed to the Runtime host.
        workspaces,
        knownSecrets,
        webAccess: () => ({
          url: webAccessServer!.url,
          token: webAccessServer!.token,
          config: webAccessConfig(),
        }),
      });
      const automationResources = ensureLocalAutomationResources(
        registry,
        paths,
      );
      const readiness: AppReadiness = {
        storage: "ready",
        runtime: "ready",
        codingExecutor: {
          kind: paths.codingExecutor,
          status: "unused",
          identity: "",
        },
        channels: {},
      };
      const acceptQuestionAction = questionActionQueue === null || channelLedger === null || runEventLog === null ? null
        : createQuestionCardActionAcceptor({ queue: questionActionQueue, ledger: channelLedger, log: runEventLog, registry, scopedRegistry: scheduleRegistryFacts(paths, registry) });
      const adapterOptions = {
        credentials,
        finalizedCardsEnabled: true,
        acceptInbound: async (event: Parameters<Registry["acceptEvent"]>[0]) => {
          const accepted = registry.acceptEvent(event);
          return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
        },
        acceptFeedback: createFeedbackAcceptance(registry, workspaces),
        acceptQuestionAction: async (event: import("./channels/contracts.ts").QuestionCardActionEvent) => acceptQuestionAction !== null
          ? acceptQuestionAction(event)
          : privateTaskWorker?.questionAction(event) ?? { accepted: false, duplicate: false },
        onHealth: (connectionId: string, health: ChannelHealth) => {
          registry.updateConnectionHealth(connectionId, health.state, health.detail);
          readiness.channels[connectionId] = health;
        },
      };
      if (options.workbench?.autoCreate !== false) {
        ensureWorkbenchConnection(registry, credentials);
      }
      if (options.accountWorker === true && options.chatWorker !== true) {
        await applyTenantProvisions({
          root: paths.root,
          registry,
          credentials,
          runtimeConfig: (method, params) => runtime!.config(method, params ?? {}),
        });
      }
      if (options.accountWorker === true) ensureChatConnection(registry, credentials);
      const chatAdapter = new ChatAdapter({ ...adapterOptions, registry, workspaces,
        cancelRuntime: (runtimeRunId, operationId) => runtime!.cancelCodingTask({ runtimeRunId, operationId }) });
      workbenchAdapter = new WorkbenchAdapter({
        ...adapterOptions,
        registry,
        workspaces,
        paths,
        accountWorker: options.accountWorker === true,
        privateTaskLedger: () => channelLedger,
        privateTaskQuestionAction: async (event, hostAccountId) => {
          const stream = channelLedger?.streamRecord(event.streamId);
          if (!stream || channelLedger?.getIntake(stream.intakeId)?.hostAccountId !== hostAccountId || acceptQuestionAction === null) return { accepted: false, duplicate: false };
          return acceptQuestionAction(event);
        },
        chat: chatAdapter,
        listen: {
          hostname: options.workbench?.hostname ?? "127.0.0.1",
          port: options.workbench?.port ?? 0,
          ...(options.workbench?.publicOrigin === undefined
            ? {}
            : { publicOrigin: options.workbench.publicOrigin }),
        },
      });
      if (options.accountWorker !== true && channelLedger !== null) {
        loopTransport = new WorkbenchLoopTransport(realpathSync(paths.root));
        const transport = loopTransport;
        workbenchAdapter.setLoopGateway(async ({isCurrent, ...command}) => {
          try {return await requestWorkbenchLoop(transport, command, isCurrent);}
          catch (error) {if (error instanceof AccountHttpError) throw error; throw new AccountHttpError(503, "loop_unavailable", "Continuous tasks are unavailable.");}
        });
      }
      // The chat transport also carries the account worker's own Workbench traffic, so a worker keeps it
      // whatever the build includes; feishu/pzone/board are registered only when their feature is on.
      const chatRegistered = featureEnabled("channel:chat") || options.accountWorker === true;
      const providerRegistered = (provider: string): boolean =>
        provider === "chat" ? chatRegistered : providerEnabled(provider);
      channels = new ChannelRouter({
        dingtalk: new DingTalkAdapter({ ...adapterOptions, taskCardVerdict, streams: streamReceipts,
          streamDeliveryAllowed: streamId => {
            if (channelLedger === null) return true;
            const record = channelLedger.streamRecord(streamId);
            if (record === null || channelLedger.getIntake(record.intakeId)?.scheduleOrigin === undefined) return true;
            return createScheduleStreamFence(paths, registry, channelLedger).allowed(record);
          },
        }),
        ...(featureEnabled("channel:feishu") ? { feishu: new FeishuAdapter(adapterOptions) } : {}),
        ...(featureEnabled("channel:pzone") ? { pzone: new PzoneAdapter({ ...adapterOptions, cursors: registry }) } : {}),
        ...(chatRegistered ? { chat: chatAdapter } : {}),
        workbench: workbenchAdapter,
      });
      // R11: the coding pipeline (task service/scheduler/runner/coordinator, Aerie runtime, QCA task executor) exists only with the feature.
      const codingPipeline = featureEnabled("coding-pipeline");
      const codingConfigured = codingPipeline && options.chatWorker !== true && requiresLocalCodingExecutor(registry.listAgents());
      const unfinishedAerieTasks = codingPipeline && hasUnfinishedAerieTasks(registry, workspaces);
      const aerieRequired = !localExecutionDisabled && (
        unfinishedAerieTasks || (paths.codingExecutor === "aerie" && codingConfigured));
      // Multi-user mode: no Aerie process or readiness probe under the admin account; unfinished Aerie
      // tasks are failed by the executor router instead of blocking startup.
      const shouldCreateAerie = codingPipeline && !localExecutionDisabled && (paths.codingExecutor === "aerie" || unfinishedAerieTasks);
      const aerieReadiness = shouldCreateAerie
        ? await inspectAerieReadiness(paths, registry, { requireAerie: true })
        : null;
      if (aerieRequired && aerieReadiness?.status !== "ready") {
        throw new Error(
          aerieReadiness?.issues[0] ?? "Aerie coding executor failed its strict readiness probe",
        );
      }
      const aerieRuntime: CodingRuntimePort | null = shouldCreateAerie
        ? createAerieRuntime(
            paths,
            aerieRequired,
            aerieReadiness?.dataIdentity || `unused:${paths.aerieDataDir}`,
            knowledgeScopes,
          )
        : null;
      const aerieIdentity = shouldCreateAerie
        ? aerieReadiness?.identity ?? ""
        : "";
      const executorIdentity = paths.codingExecutor === "runtime"
        ? "runtime"
        : aerieIdentity;
      readiness.codingExecutor = {
        kind: paths.codingExecutor,
        status: codingConfigured || unfinishedAerieTasks ? "ready" : "unused",
        identity: executorIdentity,
      };
      const runtimeIntegration = !codingPipeline ? null : new IntegrationCoordinator({
        registry,
        runtime,
        workerId: `voxloom-integration:runtime:${process.pid}`,
        leaseMs: 30_000,
      });
      const runtimeExecutor = runtimeIntegration === null ? null : new TaskRunner({
        registry,
        workspaces,
        runtime,
        integration: runtimeIntegration,
        knownSecrets,
      });
      const aerieExecutor = aerieRuntime === null
        ? null
        : new TaskRunner({
            registry,
            workspaces,
            runtime: aerieRuntime,
            integration: new IntegrationCoordinator({
              registry,
              runtime: aerieRuntime,
              workerId: `voxloom-integration:aerie:${process.pid}`,
              leaseMs: 30_000,
            }),
            knownSecrets,
          });
      // Read once and shared: the executor binding and the delegate probe must
      // agree on the credential, and two separate reads would make that
      // agreement a coincidence rather than a construction.
      const qcaToken = readInjectedQcaPat() ?? "";
      const codingExecutor = runtimeExecutor === null ? null : new CodingTaskExecutorRouter({
        localExecutionDisabled,
        runtime: { identity: "runtime", executor: runtimeExecutor },
        ...(aerieExecutor === null
          ? {}
          : { aerie: { identity: aerieIdentity, executor: aerieExecutor } }),
        ...(featureEnabled("qca")
          ? qcaExecutorBinding({ endpoint: paths.qcaEndpoint, token: qcaToken, workspaces })
          : {}),
      });
      const settings = readSettings(paths);
      const delegateProbe = codingPipeline && featureEnabled("qca")
        ? qcaDelegateProbe({ endpoint: paths.qcaEndpoint, token: qcaToken })
        : undefined;
      const workerAccountId = process.env.VOXLOOM_ACCOUNT_ID;
      if (options.accountWorker === true && options.chatWorker !== true && workerAccountId !== undefined && workerAccountId !== ""
        && process.connected === true) {
        const workbenchSink = workbenchAdapter.privateTaskSink();
        const attached = attachWorkerPrivateTask(channels, undefined, {
          getConnection: id => registry.getConnection(id),
          robot: createRobotAnnouncementSend({ registry, knownSecrets }), ...(workbenchSink === null ? {} : { workbench: workbenchSink }),
        });
        privateTaskWorker = attached;
        workbenchAdapter.setPrivateTaskDecider(input => attached.decide(input));
      }
      let groupTraces: PersonalTraceStore | undefined;
      try { groupTraces = new PersonalTraceStore(paths.root); } catch { /* group runs go untraced */ }
      dispatcher = new Dispatcher({
        localExecutionDisabled,
        // P1-1: the serve process's in-process Runtime extracts atomic facts for direct-chat personal runs.
        factExtractor: {
          complete: async input => await runtime!.completePrompt({
            requestId: `memory-extract:${crypto.randomUUID()}`,
            telemetry: { source: "unknown", correlationId: "memory-extract" },
            modelId: resolveAgentRuntimeModel(paths, { agentId: "memory-extract", ...(input.ownerAccountId === "" ? {} : { ownerAccountId: input.ownerAccountId }) }, input.modelId ?? PLATFORM_DEFAULT_MODEL_ID),
            systemPrompt: input.system, message: input.user, signal: input.signal,
          }),
        },
        paths,
        ...(groupTraces === undefined ? {} : { trace: groupTraces }),
        webAccessDefault: () => platformWebAccessEnabled(paths),
        sharedSkills: {
          grants: grantStore === null ? null : new GrantResolver(grantStore, { accountEnabled: id => registry.accounts().getUser(id)?.enabled === true }),
          hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
          ...(options.accountWorker === true && workerAccountId !== undefined && workerAccountId !== "" ? { localAccountId: workerAccountId } : {}),
        },
        sharedMcp: {
          host: sharedMcpHost, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmations: sharedMcpConfirmations!,
          // R6-1: a shared server changed under confirmed write levels: they fall back to read, and the identity owner is told in DingTalk.
          onFingerprintStale: (installation, serverIds) => {
            const notice = channelLedger === null ? null : createShareNotice({
              conversationName: (item) => registry.getDiscovered(item.connectionId, item.conversationId)?.displayName ?? item.conversationId,
              identities: (accountId) => staffIdentitiesOf(registry.accounts().dingtalkBindings(), accountId),
              notify: ledgerIdentityNotify(channelLedger),
            });
            for (const serverId of serverIds) {
              const result = registry.invalidateShareConfirmations(installation.installationId, serverId, "fingerprint_changed");
              const owner = result?.installation.shareSource?.accountId ?? null;
              if (result !== null && owner !== null) notice?.invalidated(result.installation, owner, result.items);
            }
          },
          // A worker's own tenant is its process scope (a share source equal to it is that scope); the root names source accounts.
          ...(options.accountWorker === true && workerAccountId !== undefined && workerAccountId !== ""
            ? { localAccountId: workerAccountId, hostLabel: "群所有者" }
            : { hostLabel: "平台", hostLabelFor: (accountId: string) => registry.accounts().getUser(accountId)?.displayName ?? null }),
        },
        ...(channelLedger === null ? {} : {
          privateTaskIntake: { port: createLedgerIntakePort(channelLedger, input => inspectChannelSender(input, registry.accounts(), readSettings(paths), paths.root)), hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, ingressIsolated: localExecutionDisabled, dataRoot: paths.root },
        }),
        ...(privateTaskWorker === null || workerAccountId === undefined ? {} : {
          privateTaskIntake: { port: privateTaskWorker.port, hostAccountId: workerAccountId, ingressIsolated: localExecutionDisabled, workbenchAccountId: workerAccountId, dataRoot: paths.root },
        }),
        registry,
        runtime: privateTaskWorker === null ? runtime : projectWorkerRunEvents(runtime, privateTaskWorker),
        channels,
        admitInbox: (inboxId) => chatAdapter.admitInbox(inboxId),
        onRuntimeStarted: (inboxId, started) => chatAdapter.onRuntimeStarted(inboxId, started),
        workerId: `voxloom:${process.pid}`,
        leaseMs: 30_000,
        maxAttempts: 5,
        maxConcurrentInbox: () => readSettings(paths).maxConcurrentInbox,
        workspaces,
        ...(personalMemory === null ? {} : { personalMemory }),
        ...(codingExecutor === null ? {} : { codingExecutor }),
        codingExecutorKind: paths.codingExecutor,
        codingExecutorIdentity: executorIdentity,
        ...(paths.codingExecutor === "runtime" ? { codingExecutorCapabilities: runtime.capabilities } : {}),
        ...(delegateProbe === undefined ? {} : { qcaDelegateProbe: delegateProbe }),
        codingBriefTimeoutMs: settings.codingBriefTimeoutMs,
        codingBriefSettlementMarginMs: settings.codingBriefSettlementMarginMs,
        knownSecrets,
        knowledge: new WorkspaceKnowledgeContext(undefined, {
          // The bridge is created per search so a settings change to the
          // MCP endpoint applies without restarting serve; retrieval is
          // fail-soft with a bounded inline budget.
          search: async (kb, query) => {
            const resolved = resolveKnowLoomEndpoint(paths);
            if (resolved.url === "") return "";
            return await new KnowLoomBridge({
              endpoint: resolved.url,
              timeoutMs: 12_000,
              ...(resolved.token === null ? {} : { authorization: resolved.token }),
            }).search({ question: query, kb, topK: 6 });
          },
        }),
      });
      if (codingExecutor !== null) {
        const taskService = new CodingTaskService(registry, workspaces, {
          executorKind: paths.codingExecutor,
          executorIdentity,
          ...(paths.codingExecutor === "runtime" ? { capabilities: runtime.capabilities } : {}),
          knownSecrets,
        });
        for (const installation of registry.listInstallations()) {
          if (installation.enabled) {
            taskService.reconcileInstallation(installation, Date.now());
          }
        }
        taskScheduler = new CodingTaskScheduler({
          registry,
          workspaces,
          executor: codingExecutor,
          workerId: `voxloom-coding:${process.pid}`,
          leaseMs: 30_000,
        });
        notificationScheduler = new CodingNotificationScheduler({
          registry,
          workspaces,
          channels,
          workerId: `voxloom-notification:${process.pid}`,
          leaseMs: 30_000,
          maxAttempts: 5,
          knownSecrets,
        });
      }
      // Observer diagnostics only: a fixed safe code in the process log, never a path,
      // message body or credential, and never a reason to skip a send or a retry.
      const onTelemetryError = routineMetadataDiagnostic(paths.root);
      automationScheduler = new AutomationScheduler({
        registry,
        runtime,
        paths,
        nodeId: automationResources.nodeId,
        workerId: `voxloom-automation:${process.pid}`,
        leaseMs: 30_000,
        knownSecrets,
        runtimeIdentity: () => runtime!.identity().dataIdentity,
        onTelemetryError,
      });
      announcementScheduler = new AnnouncementScheduler({
        registry,
        workspaces,
        channels,
        workerId: `voxloom-announcement:${process.pid}`,
        leaseMs: 30_000,
        maxAttempts: 5,
        knownSecrets,
        robots: new RobotDeliverySink({ registry, credentials }),
        scheduledTasks: new RoutineEffects({ registry, channels, knownSecrets, dataRoot: paths.root, onTelemetryError }),
      });
      // R13: Dream (and with it digests and the memory lifecycle ticks) only exists with the `group-memory` feature.
      // S5b-2b: `personal-memory` alone also starts it, for the personal stores only (`installations: false`).
      if (featureEnabled("group-memory") || personalMemory !== null) {
        dreamScheduler = new DreamScheduler({
          registry,
          workspaces,
          service: new DreamService({ registry, workspaces, runtime, resolveModelId: (agent, modelId) => resolveAgentRuntimeModel(paths, agent, modelId) }),
          ...(personalMemory === null ? {} : {
            personalMemory,
            // M3: Workbench-only stores (no DM installation) dream under the live owner check of the account's own Agent.
            resolveOwnerAgent: key => {
              if (registry.accounts().getUser(key.accountId)?.enabled !== true) return null;
              const agent = loadTenantAgentDefinition(paths, { ownerAccountId: key.accountId, agentId: key.agentId, revision: 0 });
              return agent !== null && agent.enabled && agent.kind === "local" && agent.agentId === key.agentId ? { ...agent, ownerAccountId: key.accountId } : null;
            },
            // M5: a personal Dream runs only while its DM installation still belongs to the store's account.
            resolveInstallationOwner: createInstallationOwnerResolver({
              registry, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
              inspectSender: input => inspectChannelSender(input, registry.accounts(), readSettings(paths), paths.root),
            }),
            onPersonalSkipped: info => console.warn(`dream_personal_skipped:${info.reason}:${info.installationId}`),
          }),
          installations: featureEnabled("group-memory"),
        });
      }
      const adapter = channels;
      const supervisor = new ChannelSupervisor({
        registry,
        channels: adapter,
        readiness: readiness.channels,
        providerEnabled: (provider) => providerRegistered(provider),
      });
      channelSupervisor = supervisor;
      maintainWorkspaces(registry, workspaces, Date.now(), personalMemory, paths.root);
      maintainRepoCache(paths, Date.now());
      maintenanceTimer = setInterval(() => {
        maintainWorkspaces(registry, workspaces, Date.now(), personalMemory, paths.root);
        maintainRepoCache(paths, Date.now());
      }, WORKSPACE_MAINTENANCE_MS);
      maintenanceTimer.unref?.();
      await supervisor.reconcile();
      healthTimer = setInterval(() => {
        supervisor.sampleHealth();
      }, 1_000);
      healthTimer.unref?.();
      reconcileTimer = setInterval(() => {
        void supervisor.reconcile();
      }, CHANNEL_RECONCILE_MS);
      reconcileTimer.unref?.();
      dispatcher.start();
      const replyReactions = channelLedger === null ? null : createPersonalReplyReactionHandler({ registry, ledger: channelLedger, channels: adapter });
      if (channelLedger !== null && options.chatWorker !== true) {
        const sendPersonal = createChannelDeliverySend(adapter, createRobotAnnouncementSend({ registry, knownSecrets }), workbenchAdapter.privateTaskSink() ?? undefined, id => registry.getConnection(id));
        deliveryPump = new PrivateTaskDeliveryPump({
          ledger: channelLedger,
          hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
          send: async (delivery, intake) => {
            await sendPersonal(delivery, intake);
            try { await replyReactions?.delivery(delivery, intake); } catch { /* Emoji cleanup must not resend the answer. */ }
          },
        });
        deliveryPump.start();
      }
      if (channelLedger !== null && runEventLog !== null && options.chatWorker !== true) {
        const ledger = channelLedger;
        const log = runEventLog;
        const rootSend: StreamSendPort = await createAppStreamSendPort({
          adapter,
          getConnection: (connectionId) => registry.getConnection(connectionId),
          verdictPath: taskCardVerdictPath,
        });
        const send = createAccountStreamSendPort({ root: rootSend, ledger, platformOwnerId: PLATFORM_OWNER_ACCOUNT_ID,
          forAccount: userId => workbenchAdapter!.privateTaskStreams(userId) });
        const taskLogId = (id: string): string => ledger.getIntake(id)?.requestId ?? id;
        streamPump = createAppStreamDeliveryPump({
          dataRoot: paths.root,
          ledger,
          log: {
            readPage: (id, after, limit) => log.readPage(taskLogId(id), after, limit),
            finalBody: (id) => log.finalBody(taskLogId(id)),
          },
          send,
          summarizeAnswer: createAnswerSummaryPort({ runtime: runtime!, paths, ledger }),
          scheduleFence: createScheduleStreamFence(paths, registry, ledger),
          replyStarted: (record, window) => replyReactions?.stream(record, window) ?? Promise.resolve(),
          // A workbench conversation's stream is a live preview of the answer; its stored messages are delivered separately.
          preview: (record) => ledger.getIntake(record.intakeId)?.provider === "workbench",
          visibility: createAppStreamVisibility(ledger, userId => registry.accounts().getUser(userId)?.enabled === true, requestId => personalRequestRevoked(paths.root, requestId) === true),
        });
        streamPump.start();
      }
      if (options.chatWorker !== true) {
        taskScheduler?.start();
        notificationScheduler?.start();
        if (featureEnabled("routines")) automationScheduler.start();
        if (featureEnabled("announcements")) announcementScheduler.start();
        dreamScheduler?.start();
      }
      return new AppHost({
        registry,
        runtime,
        dispatcher,
        taskScheduler,
        notificationScheduler,
        automationScheduler,
        announcementScheduler,
        dreamScheduler,
        channels: adapter,
        supervisor,
        workbench: workbenchAdapter,
        readiness,
        healthTimer,
        reconcileTimer,
        maintenanceTimer,
        workspaces,
        personalMemory,
        webAccessServer,
        knowledgeScopes,
        channelLedger,
        grantStore,
        streamPump,
        questionActionQueue,
        loopTransport,
        deliveryPump,
        privateTaskWorker,
        sharedMcpHost,
        workbenchOpenUrl: workbenchAdapter.openUrl(),
      });
    } catch (error) {
      deliveryPump?.stop();
      loopTransport?.close();
      streamPump?.stop();
      privateTaskWorker?.close();
      await workbenchAdapter?.stopListening();
      if (webAccessServer !== null) await webAccessServer.close();
      if (healthTimer !== null) clearInterval(healthTimer);
      if (reconcileTimer !== null) clearInterval(reconcileTimer);
      if (maintenanceTimer !== null) clearInterval(maintenanceTimer);
      if (dispatcher !== null) await dispatcher.stop();
      await (sharedMcpHost as McpMountHost | null)?.close().catch(() => {});
      if (taskScheduler !== null) await taskScheduler.stop();
      if (notificationScheduler !== null) await notificationScheduler.stop();
      if (automationScheduler !== null) await automationScheduler.stop();
      if (announcementScheduler !== null) await announcementScheduler.stop();
      if (dreamScheduler !== null) await dreamScheduler.stop();
      if (channelSupervisor !== null) await channelSupervisor.stop();
      try { if (runtime !== null) await runtime.close(); }
      finally { if (knowledgeScopes !== null) await knowledgeScopes.close(); }
      if (webAccessServer !== null) await webAccessServer.close();
      questionActionQueue?.close();
      channelLedger?.close();
      grantStore?.close();
      workspaces.close();
      personalMemory?.close();
      registry.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#deliveryPump?.stop();
    this.#streamPump?.stop();
    this.#privateTaskWorker?.close();
    if (this.#healthTimer !== null) clearInterval(this.#healthTimer);
    if (this.#reconcileTimer !== null) clearInterval(this.#reconcileTimer);
    if (this.#maintenanceTimer !== null) clearInterval(this.#maintenanceTimer);
    await this.#workbench.stopListening();
    const steps: Array<() => Promise<void>> = [
      () => this.#dispatcher.stop(),
      async () => { await this.#sharedMcpHost?.close(); },
      async () => { await this.#taskScheduler?.stop(); },
      async () => { await this.#notificationScheduler?.stop(); },
      () => this.#automationScheduler.stop(),
      () => this.#announcementScheduler.stop(),
      async () => { await this.#dreamScheduler?.stop(); },
      () => this.#supervisor.stop(),
      () => this.#runtime.close(),
      () => this.#knowledgeScopes.close(),
      async () => {
        if (this.#webAccessServer !== null) await this.#webAccessServer.close();
      },
    ];
    let failure: unknown = null;
    for (const step of steps) {
      try {
        await boundedShutdownStep(step);
      } catch (error) {
        failure ??= error;
      }
    }
    try { this.#loopTransport?.close(); } catch (error) { failure ??= error; }
    try { this.#questionActionQueue?.close(); } catch (error) { failure ??= error; }
    try { this.#channelLedger?.close(); } catch (error) { failure ??= error; }
    try { this.#grantStore?.close(); } catch (error) { failure ??= error; }
    this.#workspaces.close();
    this.#personalMemory?.close();
    this.#registry.close();
    if (failure !== null) throw failure;
  }

}

function openLocalApplication(url: string): void {
  const command = process.platform === "darwin"
    ? ["open", url]
    : process.platform === "win32"
    ? ["cmd", "/c", "start", "", url]
    : ["xdg-open", url];
  try {
    Bun.spawn(command, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  } catch {
    // The printed URL is enough when a browser cannot be launched.
  }
}

/** Startup lines for the operator log. The login token is a bearer secret that
 * already lives in a 0600 file; the log is tailed, copied and backed up, so the
 * lines carry only the origin and a pointer to that file. */
export function workbenchStartupLines(
  label: string,
  openUrl: string,
  tokenPath: string,
): string[] {
  const origin = openUrl.split("#")[0];
  return [
    `${label}: ${origin}`,
    `${label} login token (0600): ${tokenPath} — append its contents as #token= to the URL above`,
  ];
}

export async function serveApp(
  paths: VoxLoomPaths,
  waitForShutdown: ShutdownWaiter = waitForShutdownSignal,
  options: AppHostOptions = {},
): Promise<void> {
  const host = await AppHost.start(paths, options);
  try {
    if (host.workbenchOpenUrl) {
      const label = options.workbench?.application === true
        ? "VoxLoom app"
        : "VoxLoom workbench";
      for (const line of workbenchStartupLines(label, host.workbenchOpenUrl, join(paths.root, "console-token"))) {
        process.stdout.write(`${line}\n`);
      }
      if (options.workbench?.open === true) {
        openLocalApplication(host.workbenchOpenUrl);
      }
    }
    await waitForShutdown();
  } finally {
    await host.close();
  }
}
