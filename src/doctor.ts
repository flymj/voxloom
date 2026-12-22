import { counterTotal } from "./telemetry/process-counters.ts";
import { enabledFeatures, withFeatures } from "./config/features.ts";
import { llmGateway } from "@aerie/agent-core";
import { resolveLocalExecution } from "./config/local-execution.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { BUILD_INFO } from "./build-info.ts";
import {
  inspectAerieReadiness,
  type AerieReadinessReport,
} from "./aerie/readiness.ts";
import { AERIE_CODING_RESULT_V1_DIGEST } from "./aerie/coding-result-contract.ts";
export { inspectAerieReadiness } from "./aerie/readiness.ts";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "./channels/contracts.ts";
import { resolvePaths, type VoxLoomPaths } from "./config/paths.ts";
import { Dispatcher, conversationSessionScopeId } from "./dispatch/dispatcher.ts";
import { mentionAnchorLine, questionQuoteLine } from "./dispatch/stream-delivery.ts";
import {
  channelConnectionIdentity,
  effectiveStreamingCardTemplateId,
  type OutboundMessage,
} from "./domain.ts";
import type { DomainEventEnvelope } from "./events/domain-event.ts";
import { CodingTaskService } from "./coding/task-service.ts";
import { canonicalDigest } from "./coding/canonical-digest.ts";
import { CODING_EVENT_TYPES } from "./coding/coding-events.ts";
import { codingEventProjector } from "./coding/coding-projection.ts";
import { verifyCodingProjection } from "./coding/coding-projection-verifier.ts";
import {
  INTAKE_EVENT_TYPES,
  intakeEventProjector,
} from "./intake/intake-events.ts";
import {
  rebuildIntakeTelemetry,
  type IntakeRoutingTelemetry,
} from "./intake/intake-telemetry.ts";
import { CodingTaskScheduler } from "./coding/task-scheduler.ts";
import { TaskRunner, type CodingRuntimePort } from "./coding/task-runner.ts";
import { IntegrationCoordinator } from "./coding/integration-coordinator.ts";
import { CodingNotificationScheduler } from "./coding/notification-service.ts";
import { tokenize } from "./knowledge/tokenizer.ts";
import { DynamicKnowledgeService } from "./knowledge/dynamic-service.ts";
import { KnowledgeRetriever } from "./knowledge/retriever.ts";
import {
  inspectQcaReadiness,
  type QcaReadinessReport,
} from "./qca/readiness.ts";
import { materializeRuntimePack } from "./runtime/pack.ts";
import { RuntimeHost, type RuntimeIdentity } from "./runtime/runtime-host.ts";
import {
  inspectRuntimeNativeMemory,
  type RuntimeNativeMemoryInventory,
} from "./runtime/runtime-memory-inventory.ts";
import {
  readInjectedQcaPat,
  redact,
  type CredentialStore,
} from "./secrets/credential-store.ts";
import { M4_PRE_SESSION_INVALIDATION_MARKER, Registry, REGISTRY_SCHEMA_VERSION } from "./storage/registry.ts";
import { WorkspaceManager } from "./workspaces/workspace-manager.ts";
import { RobotAdmin } from "./notify/robot-admin.ts";
import {
  MESSAGE_RETENTION_MS,
  resolveWorkspacePaths,
  WORKSPACE_SCHEMA_VERSION,
} from "./workspaces/workspace-store.ts";

export interface WorkspaceSummary {
  enabledInstallations: number;
  readableWorkspaces: number;
  degradedWorkspaces: number;
  retainedMessages: number;
  staticBundles: number;
  activeReleaseDigests: string[];
  queryTraces: number;
}

export interface DiagnosticIds {
  count: number;
  ids: string[];
}

export interface CodingTaskDiagnostics {
  registrySchemaVersion: number;
  workspaceSchemaVersions: number[];
  schedulesWithoutTasks: DiagnosticIds;
  tasksWithoutSchedules: DiagnosticIds;
  effectsWithoutSchedules: DiagnosticIds;
  schedulesWithoutEffects: DiagnosticIds;
  blockedAfterAcceptance: DiagnosticIds;
  strandedAttempts: DiagnosticIds;
  authorityMismatches: DiagnosticIds;
  missingResults: DiagnosticIds;
  pendingOutboxIntents: DiagnosticIds;
  deadLetterDeliveries: DiagnosticIds;
  /** Group memory mode A commands that exhausted their retries (plan: doctor reports, never silent). */
  deadMemoryCommands: DiagnosticIds;
}

export interface CodingProtocolReleaseDiagnostics {
  eventSchemaSupport: "ready" | "failed";
  unsupportedEventCount: number;
  projection: {
    latestPosition: number;
    checkpointPosition: number;
    lag: number;
    divergenceCount: number;
  };
  legacySenderState: "disabled_for_protocol_v3" | "violation";
  legacySenderViolationCount: number;
  providerPresentationCapability: "verified" | "failed";
  providerPresentationViolationCount: number;
  aerieContractCompatible: boolean;
}

export interface IntakeRoutingDiagnostics {
  eventSchemaSupport: "ready" | "failed";
  unsupportedEventCount: number;
  projection: {
    latestPosition: number;
    checkpointPosition: number;
    lag: number;
    divergenceCount: number;
  };
  telemetry: IntakeRoutingTelemetry;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  binaryMode: string;
  features: string[];
  dataDir: string;
  configuredRuntimeModel: string;
  credentialFileMode: string;
  taskPack: "ready" | "failed";
  runtimePack: "ready" | "failed";
  duplicateClientIdCount: number;
  enabledConnections: number;
  workspaceSummary: WorkspaceSummary;
  codingTaskDiagnostics: CodingTaskDiagnostics;
  codingProtocolRelease: CodingProtocolReleaseDiagnostics;
  intakeRouting: IntakeRoutingDiagnostics;
  /** `trace.append_failed` events counted by this process (a short-lived doctor run sees 0; the long-running processes log each one). */
  traceAppendFailed: number;
  codingExecutor: AerieReadinessReport;
  qca: QcaReadinessReport;
  runtime: RuntimeIdentity | { unavailable: true };
  voxloomSourceRevision: string;
  voxloomSourceDirty: boolean;
  runtimeSourceRevision: string;
  runtimeSourceDirty: boolean;
  sdk: {
    dingtalkStream: string;
    dingtalkOpenApi: string;
  };
  issues: string[];
  /** M1R R3: counts of pre-isolation Runtime native memory rows; never content. */
  runtimeNativeMemory: RuntimeNativeMemoryInventory;
  notifyRobots?: NotifyRobotDiagnostics;
  deepVerticalLoop?: "passed" | "failed";
  runtimeOutputProjection?: "passed" | "failed";
  messageLifecycle?: "passed" | "failed";
  directAutoBinding?: "passed" | "failed";
  directIsolation?: "passed" | "failed";
  singleLogicalCard?: "passed" | "failed";
  canonicalFinalContent?: "passed" | "failed";
  durableRetryReconciliation?: "passed" | "failed";
  isolatedStaticKnowledge?: "passed" | "failed";
  messageRetention?: "passed" | "failed";
  exactExpiry?: "passed" | "failed";
  dynamicKnowledge?: "passed" | "failed";
  agentCapabilityDefaults?: "passed" | "failed";
  runtimeAuthorityIsolation?: "passed" | "failed";
  codingForegroundResponsiveness?: "passed" | "failed";
  codingTaskIsolation?: "passed" | "failed";
  codingLeaseRecovery?: "passed" | "failed";
  codingNotificationRecovery?: "passed" | "failed";
  codingForegroundRecovery?: "passed" | "failed";
  codingProtocolCompatibility?: "passed" | "failed";
  rebindTaskContinuity?: "passed" | "failed";
  restartFixturePrepared?: "passed" | "failed";
  restartSeededDurableRunRecovery?: "passed" | "failed" | "not_run";
  runtimeMode?: "in_process";
}

export interface ConnectionReadinessReport {
  ok: boolean;
  duplicateClientIdCount: number;
  enabledConnections: number;
  issues: string[];
}

export function inspectWorkspaceSummary(
  paths: VoxLoomPaths,
  registry: Registry,
): { summary: WorkspaceSummary; issues: string[] } {
  const enabled = registry.listInstallations().filter((item) => item.enabled);
  const manager = new WorkspaceManager(paths.workspacesDir);
  const issues: string[] = [];
  let readableWorkspaces = 0;
  let degradedWorkspaces = 0;
  let retainedMessages = 0;
  let staticBundles = 0;
  let queryTraces = 0;
  const activeReleaseDigests = new Set<string>();
  try {
    for (const installation of enabled) {
      const workspacePaths = resolveWorkspacePaths(
        paths.workspacesDir,
        installation.workspaceId,
      );
      if (!existsSync(workspacePaths.database)) {
        degradedWorkspaces += 1;
        continue;
      }
      try {
        const store = manager.open(installation);
        readableWorkspaces += 1;
        retainedMessages += store.count("conversation_messages");
        staticBundles += store.count("static_bundles");
        queryTraces += store.count("knowledge_queries");
        for (const bundle of store.listStaticBundles()) {
          if (bundle.active && bundle.status === "active") {
            activeReleaseDigests.add(bundle.releaseDigest);
          }
        }
      } catch {
        degradedWorkspaces += 1;
      }
    }
  } finally {
    manager.close();
  }
  if (degradedWorkspaces > 0) issues.push("one or more enabled workspaces are unavailable");
  return {
    summary: {
      enabledInstallations: enabled.length,
      readableWorkspaces,
      degradedWorkspaces,
      retainedMessages,
      staticBundles,
      activeReleaseDigests: [...activeReleaseDigests].sort(),
      queryTraces,
    },
    issues,
  };
}

function diagnosticIds(values: Iterable<string>): DiagnosticIds {
  const ids = [...new Set(values)].sort();
  return { count: ids.length, ids };
}

export function inspectCodingTaskDiagnostics(
  paths: VoxLoomPaths,
  registry: Registry,
): { diagnostics: CodingTaskDiagnostics; issues: string[] } {
  const manager = new WorkspaceManager(paths.workspacesDir);
  const workspaceSchemaVersions = new Set<number>();
  const taskStores = new Map<
    string,
    {
      installationId: string;
      effects: Map<
        "acceptance" | "completion_group" | "completion_direct",
        "pending" | "delivering" | "retry" | "delivered" | "failed"
      >;
    }
  >();
  const strandedAttempts: string[] = [];
  const attemptStores = new Map<string, string>();
  const authorityMismatches: string[] = [];
  const missingResults: string[] = [];
  const pendingOutboxIntents: string[] = [];
  const deadLetterDeliveries: string[] = [];
  const deadMemoryCommands: string[] = [];
  try {
    for (const installation of registry.listInstallations()) {
      const workspacePaths = resolveWorkspacePaths(
        paths.workspacesDir,
        installation.workspaceId,
      );
      if (!existsSync(workspacePaths.database)) continue;
      const store = manager.open(installation);
      workspaceSchemaVersions.add(store.identity().schemaVersion);
      deadMemoryCommands.push(...store.deadMemoryCommandIds());
      for (const task of store.listCodingTasks()) {
        taskStores.set(task.taskId, {
          installationId: installation.installationId,
          effects: new Map(
            store
              .listCodingTaskMessageEffects(task.taskId)
              .map((effect) => [effect.kind, effect.state]),
          ),
        });
      }
      for (const task of store.listLogicalCodingTasks()) {
        for (const attempt of store.listCodingTaskAttempts(task.taskId)) {
          attemptStores.set(attempt.attemptId, installation.installationId);
          const schedule = registry.getCodingAttemptSchedule(attempt.attemptId);
          if (
            schedule === null ||
            schedule.installationId !== installation.installationId
          ) {
            strandedAttempts.push(attempt.attemptId);
          }
          const permission = store.getCodingPermissionSnapshot(
            attempt.permissionSnapshotId,
          );
          const spec = store.getCodingTaskSpec(attempt.taskSpecId);
          const permissionDigestValid = permission === null
            ? false
            : (() => {
                const { snapshotDigest: _snapshotDigest, ...body } = permission;
                return canonicalDigest(body) === permission.snapshotDigest;
              })();
          const specDigestValid = spec === null
            ? false
            : (() => {
                const { specDigest: _specDigest, ...body } = spec;
                return canonicalDigest(body) === spec.specDigest;
              })();
          if (
            permission === null ||
            spec === null ||
            !permissionDigestValid ||
            !specDigestValid ||
            permission.attemptId !== attempt.attemptId ||
            spec.attemptId !== attempt.attemptId ||
            spec.permissionSnapshot.permissionSnapshotId !==
              attempt.permissionSnapshotId ||
            spec.permissionSnapshot.snapshotDigest !== permission.snapshotDigest
          ) {
            authorityMismatches.push(attempt.attemptId);
          }
          if (
            attempt.status === "completed" &&
            (attempt.resultId === null ||
              store.getCodingTaskResult(attempt.resultId) === null)
          ) {
            missingResults.push(attempt.attemptId);
          }
          for (const delivery of store.listCodingTaskDeliveries(attempt.attemptId)) {
            if (delivery.state === "dead_letter") {
              deadLetterDeliveries.push(delivery.deliveryId);
            }
          }
        }
      }
      pendingOutboxIntents.push(
        ...store.listPendingCodingScheduleIntents().map((intent) =>
          `attempt:${intent.attemptId}`
        ),
        ...store.listPendingCodingDeliveryScheduleIntents().map((intent) =>
          `delivery:${intent.deliveryId}`
        ),
      );
    }
  } finally {
    manager.close();
  }

  for (const schedule of registry.listCodingAttemptSchedules()) {
    if (attemptStores.get(schedule.attemptId) !== schedule.installationId) {
      strandedAttempts.push(schedule.attemptId);
    }
  }

  const schedulesWithoutTasks: string[] = [];
  for (const schedule of registry.listCodingTaskSchedules()) {
    const local = taskStores.get(schedule.taskId);
    if (
      local === undefined ||
      local.installationId !== schedule.installationId
    ) {
      schedulesWithoutTasks.push(schedule.taskId);
    }
  }
  const tasksWithoutSchedules: string[] = [];
  const effectsWithoutSchedules: string[] = [];
  const schedulesWithoutEffects: string[] = [];
  const blockedAfterAcceptance: string[] = [];
  const kinds = [
    "acceptance",
    "completion_group",
    "completion_direct",
  ] as const;
  for (const [taskId, local] of taskStores) {
    const taskSchedule = registry.getCodingTaskSchedule(taskId);
    if (
      taskSchedule === null ||
      taskSchedule.installationId !== local.installationId
    ) {
      tasksWithoutSchedules.push(taskId);
    }
    const acceptanceEffect = local.effects.get("acceptance");
    const acceptanceSchedule = registry.getCodingTaskMessageSchedule(
      taskId,
      "acceptance",
    );
    const acceptanceTerminal =
      acceptanceEffect === "delivered" ||
      acceptanceEffect === "failed" ||
      acceptanceSchedule?.status === "completed" ||
      acceptanceSchedule?.status === "failed";
    for (const kind of kinds) {
      const effect = local.effects.get(kind);
      const schedule = registry.getCodingTaskMessageSchedule(taskId, kind);
      const id = `${taskId}:${kind}`;
      if (effect !== undefined && schedule === null) {
        effectsWithoutSchedules.push(id);
      }
      if (schedule !== null && effect === undefined) {
        schedulesWithoutEffects.push(id);
      }
      if (
        kind !== "acceptance" &&
        schedule?.status === "blocked" &&
        acceptanceTerminal
      ) {
        blockedAfterAcceptance.push(id);
      }
    }
  }
  const diagnostics: CodingTaskDiagnostics = {
    registrySchemaVersion: registry.schemaVersion(),
    workspaceSchemaVersions: [...workspaceSchemaVersions].sort(
      (left, right) => left - right,
    ),
    schedulesWithoutTasks: diagnosticIds(schedulesWithoutTasks),
    tasksWithoutSchedules: diagnosticIds(tasksWithoutSchedules),
    effectsWithoutSchedules: diagnosticIds(effectsWithoutSchedules),
    schedulesWithoutEffects: diagnosticIds(schedulesWithoutEffects),
    blockedAfterAcceptance: diagnosticIds(blockedAfterAcceptance),
    strandedAttempts: diagnosticIds(strandedAttempts),
    authorityMismatches: diagnosticIds(authorityMismatches),
    missingResults: diagnosticIds(missingResults),
    pendingOutboxIntents: diagnosticIds(pendingOutboxIntents),
    deadLetterDeliveries: diagnosticIds(deadLetterDeliveries),
    deadMemoryCommands: diagnosticIds(deadMemoryCommands),
  };
  const issues: string[] = [];
  // Plan "M4 升级边界" step 2: doctor reports a missing completion marker.
  if (!registry.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)) {
    issues.push(`group memory M4 session invalidation not completed (${M4_PRE_SESSION_INVALIDATION_MARKER}); precise session reuse stays off`);
  }
  if (diagnostics.registrySchemaVersion !== REGISTRY_SCHEMA_VERSION) {
    issues.push(
      `unexpected Registry schema ${diagnostics.registrySchemaVersion}`,
    );
  }
  if (
    diagnostics.workspaceSchemaVersions.some(
      (version) => version !== WORKSPACE_SCHEMA_VERSION,
    )
  ) {
    issues.push(
      `unexpected workspace schemas ${diagnostics.workspaceSchemaVersions.join(",")}`,
    );
  }
  const stranded = [
    ["task schedules without workspace tasks", diagnostics.schedulesWithoutTasks],
    ["workspace tasks without schedules", diagnostics.tasksWithoutSchedules],
    ["message effects without schedules", diagnostics.effectsWithoutSchedules],
    ["message schedules without effects", diagnostics.schedulesWithoutEffects],
    ["blocked completions after terminal acceptance", diagnostics.blockedAfterAcceptance],
    ["attempts without durable schedules", diagnostics.strandedAttempts],
    ["attempt authority mismatches", diagnostics.authorityMismatches],
    ["completed attempts without results", diagnostics.missingResults],
    ["pending coding outbox intents", diagnostics.pendingOutboxIntents],
    ["dead-letter coding deliveries", diagnostics.deadLetterDeliveries],
    ["dead group memory commands", diagnostics.deadMemoryCommands],
  ] as const;
  for (const [label, set] of stranded) {
    if (set.count > 0) issues.push(`${label}: ${set.ids.join(",")}`);
  }
  return { diagnostics, issues };
}

export function inspectCodingProtocolRelease(
  paths: VoxLoomPaths,
  registry: Registry,
): Omit<CodingProtocolReleaseDiagnostics, "aerieContractCompatible"> & {
  issues: string[];
} {
  const manager = new WorkspaceManager(paths.workspacesDir);
  let latestPosition = 0;
  let checkpointPosition = 0;
  let unsupportedEventCount = 0;
  let divergenceCount = 0;
  let legacySenderViolationCount = 0;
  let providerPresentationViolationCount = 0;
  try {
    for (const installation of registry.listInstallations()) {
      if (installation.enabled && installation.state === "active") {
        const connection = registry.getConnection(installation.connectionId);
        const presentationReady = connection !== null && connection.enabled &&
          (installation.provider === "feishu" ||
            installation.provider === "pzone" ||
            installation.provider === "chat" ||
            installation.provider === "board" ||
            effectiveStreamingCardTemplateId(connection) !== null);
        if (!presentationReady) providerPresentationViolationCount += 1;
      }
      const workspacePaths = resolveWorkspacePaths(
        paths.workspacesDir,
        installation.workspaceId,
      );
      if (!existsSync(workspacePaths.database)) continue;
      const store = manager.open(installation);
      store.projectionRunner().catchUp(codingEventProjector);
      const latest = store.domainEvents().latestPosition();
      const checkpoint = store.domainEvents().loadCheckpoint(codingEventProjector.name);
      latestPosition += latest;
      checkpointPosition += checkpoint?.globalPosition ?? 0;
      if (!verifyCodingProjection(store).matches) divergenceCount += 1;
      let position = 0;
      while (true) {
        const page = store.domainEvents().readAfter(position, 500);
        if (page.length === 0) break;
        unsupportedEventCount += page.filter((event) =>
          event.aggregateType !== "intake" &&
          (
            event.eventSchemaVersion !== 1 ||
            !CODING_EVENT_TYPES.has(event.eventType as never)
          )
        ).length;
        position = page.at(-1)!.globalPosition;
      }
      for (const task of store.listLogicalCodingTasks()) {
        const eventSourced = store.domainEvents().readAggregate(
          "coding_task",
          task.taskId,
        ).some((event) => event.eventType === "CodingTaskAdmitted");
        if (eventSourced) {
          const liveLegacySchedules = [
            "acceptance",
            "completion_group",
            "completion_direct",
          ].filter((kind) => {
            const schedule = registry.getCodingTaskMessageSchedule(
              task.taskId,
              kind as "acceptance" | "completion_group" | "completion_direct",
            );
            return schedule !== null &&
              !["completed", "failed"].includes(schedule.status);
          });
          legacySenderViolationCount += liveLegacySchedules.length;
        }
      }
    }
  } finally {
    manager.close();
  }
  const lag = Math.max(0, latestPosition - checkpointPosition);
  const issues: string[] = [];
  if (unsupportedEventCount > 0) {
    issues.push("unsupported coding event schemas are present");
  }
  if (lag > 0) issues.push("coding event projection is behind the event log");
  if (divergenceCount > 0) {
    issues.push("coding event projection diverges from replay");
  }
  if (legacySenderViolationCount > 0) {
    issues.push("legacy sender state exists for protocol-v3 tasks");
  }
  if (providerPresentationViolationCount > 0) {
    issues.push("provider presentation capability is not verified");
  }
  return {
    eventSchemaSupport: unsupportedEventCount === 0 ? "ready" : "failed",
    unsupportedEventCount,
    projection: { latestPosition, checkpointPosition, lag, divergenceCount },
    legacySenderState: legacySenderViolationCount === 0
      ? "disabled_for_protocol_v3"
      : "violation",
    legacySenderViolationCount,
    providerPresentationCapability: providerPresentationViolationCount === 0
      ? "verified"
      : "failed",
    providerPresentationViolationCount,
    issues,
  };
}

export function inspectIntakeRouting(
  paths: VoxLoomPaths,
  registry: Registry,
): IntakeRoutingDiagnostics & { issues: string[] } {
  const manager = new WorkspaceManager(paths.workspacesDir);
  let latestPosition = 0;
  let checkpointPosition = 0;
  let unsupportedEventCount = 0;
  let divergenceCount = 0;
  const allEvents: DomainEventEnvelope[] = [];
  try {
    for (const installation of registry.listInstallations()) {
      const workspacePaths = resolveWorkspacePaths(
        paths.workspacesDir,
        installation.workspaceId,
      );
      if (!existsSync(workspacePaths.database)) continue;
      const store = manager.open(installation);
      store.projectionRunner().catchUp(intakeEventProjector);
      const latest = store.domainEvents().latestPosition();
      const checkpoint = store.domainEvents().loadCheckpoint(intakeEventProjector.name);
      latestPosition += latest;
      checkpointPosition += checkpoint?.globalPosition ?? 0;
      const verification = verifyCodingProjection(store);
      if (!verification.intakeProjection.matches) divergenceCount += 1;
      let position = 0;
      while (true) {
        const page = store.domainEvents().readAfter(position, 500);
        if (page.length === 0) break;
        allEvents.push(...page);
        unsupportedEventCount += page.filter((event) =>
          event.aggregateType === "intake" &&
          (
            event.eventSchemaVersion !== 1 ||
            !INTAKE_EVENT_TYPES.has(event.eventType as never)
          )
        ).length;
        position = page.at(-1)!.globalPosition;
      }
    }
  } finally {
    manager.close();
  }
  const lag = Math.max(0, latestPosition - checkpointPosition);
  const issues: string[] = [];
  if (unsupportedEventCount > 0) {
    issues.push("unsupported intake event schemas are present");
  }
  if (lag > 0) issues.push("intake event projection is behind the event log");
  if (divergenceCount > 0) issues.push("intake event projection diverges from replay");
  return {
    eventSchemaSupport: unsupportedEventCount === 0 ? "ready" : "failed",
    unsupportedEventCount,
    projection: { latestPosition, checkpointPosition, lag, divergenceCount },
    telemetry: rebuildIntakeTelemetry(allEvents),
    issues,
  };
}

type DoctorLifecyclePhase = "reaction" | "stream-start" | "reaction-remove" | "stream-update" | "stream-final";

class DoctorChannel implements ChannelAdapter {
  readonly sent: Array<{ target: MessageTarget; message: OutboundMessage }> = [];
  readonly starts: StreamStart[] = [];
  readonly updates: StreamUpdate[] = [];
  readonly lifecycle: Array<{
    inboundTransportEventId: string;
    phase: DoctorLifecyclePhase;
  }> = [];
  readonly #streamEvents = new Map<string, string>();
  #failedFinal = false;

  constructor(private readonly failFinalForEvent: string | null = null) {}

  adoptStream(streamId: string, inboundTransportEventId: string): void {
    this.#streamEvents.set(streamId, inboundTransportEventId);
  }

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {}

  capabilities(): ChannelCapabilities {
    return {
      reaction: true,
      streamingMessage: true,
      directSend: true,
      nativeReply: true,
      finalizedResultCard: true,
      feedbackActions: true,
      templateRevision: "doctor-v1",
      templateDigest: "sha256:doctor",
    };
  }

  async react(target: MessageTarget): Promise<void> {
    this.lifecycle.push({
      inboundTransportEventId: target.inboundTransportEventId,
      phase: "reaction",
    });
  }

  async removeReaction(target: MessageTarget): Promise<void> {
    this.lifecycle.push({
      inboundTransportEventId: target.inboundTransportEventId,
      phase: "reaction-remove",
    });
  }

  async startStream(input: StreamStart): Promise<void> {
    this.starts.push(input);
    this.#streamEvents.set(
      input.streamId,
      input.target.inboundTransportEventId,
    );
    this.lifecycle.push({
      inboundTransportEventId: input.target.inboundTransportEventId,
      phase: "stream-start",
    });
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    const inboundTransportEventId = this.#streamEvents.get(input.streamId);
    if (inboundTransportEventId === undefined) {
      throw new Error("doctor stream update has no matching start");
    }
    if (
      input.final &&
      inboundTransportEventId === this.failFinalForEvent &&
      !this.#failedFinal
    ) {
      this.#failedFinal = true;
      throw new Error("doctor fixture final update interruption");
    }
    this.updates.push(input);
    this.lifecycle.push({
      inboundTransportEventId,
      phase: input.final ? "stream-final" : "stream-update",
    });
  }

  health(): ChannelHealth {
    return { state: "ready", detail: "doctor fixture", updatedAt: 0 };
  }

  async send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    this.sent.push({ target, message });
    return {
      providerMessageId: `doctor:${this.sent.length}`,
      mode: "proactive",
    };
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    const message = input.presentation.kind === "text"
      ? { text: input.presentation.text, format: input.presentation.format }
      : {
          text: `## ${input.presentation.title}\n\n${input.presentation.body}`,
          format: "markdown" as const,
        };
    return await this.send(input.target, message);
  }
}

function scriptedTurnSet(answer: string): llmGateway.ModelStreamEvent[][] {
  return [
    [
      { kind: "model.request.started", payload: { request_id: "answer" } },
      { kind: "model.content.delta", payload: { delta: answer } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
  ];
}

function inspectModelCatalog(paths: VoxLoomPaths, issues: string[]): string {
  const path = join(paths.runtimeDataDir, "runtime-models.json");
  if (!existsSync(path)) return "not_configured";
  try {
    const document = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof document !== "object" || document === null) throw new Error("not an object");
    const catalog = (document as { catalog?: unknown }).catalog;
    if (typeof catalog !== "object" || catalog === null || Array.isArray(catalog)) {
      throw new Error("catalog is unavailable");
    }
    const models = Object.keys(catalog).sort();
    return models[0] ?? "not_configured";
  } catch (error) {
    issues.push(
      `Runtime model catalog is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "not_configured";
  }
}

interface RawConnectionReadiness extends ConnectionReadinessReport {
  redactionValues: string[];
}

function collectConnectionReadiness(
  registry: Registry,
  credentials: CredentialStore,
): RawConnectionReadiness {
  const issues: string[] = [];
  const connections = registry.listConnections();
  const enabledConnections = connections.filter((item) => item.enabled);
  const seenIdentities = new Set<string>();
  const duplicateIdentities = [...new Set(
    connections.flatMap((connection) => {
      let identity: string;
      try {
        identity = channelConnectionIdentity(connection);
      } catch {
        issues.push(`invalid PZone base URL for connection ${connection.connectionId}`);
        return [];
      }
      if (seenIdentities.has(identity)) return [identity];
      seenIdentities.add(identity);
      return [];
    }),
  )];
  if (duplicateIdentities.length > 0) issues.push("duplicate channel connection identities");
  const redactionValues = connections.flatMap((connection) => [
    connection.clientId,
    connection.robotCode,
    connection.secretRef,
  ]);
  for (const connection of enabledConnections) {
    // The platform authenticates internal chat dispatch; no provider secret
    // or tenant card template belongs to this system-managed connection.
    if (connection.provider === "chat") continue;
    try {
      const credential = credentials.getDingTalkSecret(connection.secretRef);
      redactionValues.push(credential.value);
      if (credential.generation !== connection.secretGeneration) {
        issues.push(`credential generation mismatch for ${connection.connectionId}`);
      }
    } catch {
      issues.push(`credential unavailable for ${connection.connectionId}`);
    }
    if (connection.defaultAgentId !== null) {
      const defaultAgent = registry.getAgent(connection.defaultAgentId);
      if (defaultAgent === null || !defaultAgent.enabled) {
        issues.push(
          `configured default Agent is unavailable for connection ${connection.connectionId}`,
        );
      }
    }
    if (
      connection.provider !== "pzone" &&
      connection.provider !== "board" &&
      effectiveStreamingCardTemplateId(connection) === null
    ) {
      issues.push(
        `streaming card template is not configured for connection ${connection.connectionId}`,
      );
    }
  }
  return {
    ok: issues.length === 0,
    duplicateClientIdCount: duplicateIdentities.length,
    enabledConnections: enabledConnections.length,
    issues,
    redactionValues,
  };
}

export function inspectConnectionReadiness(
  registry: Registry,
  credentials: CredentialStore,
): ConnectionReadinessReport {
  const { redactionValues, ...report } = collectConnectionReadiness(
    registry,
    credentials,
  );
  return redact(report, redactionValues) as ConnectionReadinessReport;
}

interface DeepVerticalLoopResult {
  runtime: RuntimeIdentity;
  runtimeOutputProjection: "passed";
  messageLifecycle: "passed";
  directAutoBinding: "passed";
  directIsolation: "passed";
  singleLogicalCard: "passed";
  canonicalFinalContent: "passed";
  durableRetryReconciliation: "passed";
  isolatedStaticKnowledge: "passed";
  messageRetention: "passed";
  exactExpiry: "passed";
  dynamicKnowledge: "passed";
  agentCapabilityDefaults: "passed";
  runtimeAuthorityIsolation: "passed";
  codingForegroundResponsiveness: "passed";
  codingTaskIsolation: "passed";
  codingLeaseRecovery: "passed";
  codingNotificationRecovery: "passed";
  codingForegroundRecovery: "passed";
  codingProtocolCompatibility: "passed";
  rebindTaskContinuity: "passed";
}

type DoctorRestartPhase = "prepare" | "resume";

interface DoctorRestartManifest {
  schemaVersion: "voxloom.doctor-process-restart.v1";
  inboxId: string;
  outTrackId: string;
  runtimeRunId: string;
}

function assertLifecycle(
  lifecycle: DoctorChannel["lifecycle"],
  transportEventIds: readonly string[],
): void {
  for (const transportEventId of transportEventIds) {
    const phases = lifecycle
      .filter((item) => item.inboundTransportEventId === transportEventId)
      .map((item) => item.phase);
    const reaction = phases.indexOf("reaction");
    const streamStart = phases.indexOf("stream-start");
    const reactionRemove = phases.indexOf("reaction-remove");
    const streamFinal = phases.lastIndexOf("stream-final");
    if (
      reaction < 0 ||
      streamStart <= reaction ||
      reactionRemove <= streamStart ||
      streamFinal <= reactionRemove ||
      phases.filter((phase) => phase === "stream-start").length !== 1 ||
      phases.filter((phase) => phase === "stream-final").length !== 1
    ) {
      throw new Error(
        `deep message lifecycle is out of order for ${transportEventId}: ${phases.join(",")}`,
      );
    }
  }
}

async function deepCodingChecks(input: {
  root: string;
  registry: Registry;
  workspaces: WorkspaceManager;
  runtime: RuntimeHost;
  connectionId: string;
}): Promise<Pick<
  DeepVerticalLoopResult,
  | "agentCapabilityDefaults"
  | "runtimeAuthorityIsolation"
  | "codingForegroundResponsiveness"
  | "codingTaskIsolation"
  | "codingLeaseRecovery"
  | "codingNotificationRecovery"
  | "codingForegroundRecovery"
  | "codingProtocolCompatibility"
  | "rebindTaskContinuity"
>> {
  const { root, registry, workspaces, runtime, connectionId } = input;
  const defaultAgent = registry.createAgent({
    displayName: "Doctor default capability",
    instructions: "Answer only.",
    modelId: "fixture:model",
  });
  const codingAgent = registry.createAgent({
    displayName: "Doctor coding capability",
    instructions: "Build and verify.",
    modelId: "fixture:model",
  });
  const foregroundCodingAgent = registry.createAgent({
    displayName: "Doctor foreground coding capability",
    instructions: "Build and verify in the current conversation.",
    modelId: "fixture:model",
  });
  const codeRootA = join(root, "doctor-code-a");
  const codeRootB = join(root, "doctor-code-b");
  const codeRootC = join(root, "doctor-code-c");
  mkdirSync(codeRootA, { recursive: true, mode: 0o700 });
  mkdirSync(codeRootB, { recursive: true, mode: 0o700 });
  mkdirSync(codeRootC, { recursive: true, mode: 0o700 });
  const codingWorkspaceA = registry.createCodingWorkspace({
    displayName: "Doctor repository A",
    rootPath: codeRootA,
  });
  const codingWorkspaceB = registry.createCodingWorkspace({
    displayName: "Doctor repository B",
    rootPath: codeRootB,
  });
  const codingWorkspaceC = registry.createCodingWorkspace({
    displayName: "Doctor repository C",
    rootPath: codeRootC,
  });
  const install = (
    conversationId: string,
    seenAt: number,
    agentId = codingAgent.agentId,
  ) => {
    registry.discover({
      provider: "dingtalk",
      connectionId,
      conversationId,
      conversationKind: "group",
      displayName: conversationId,
      seenAt,
    });
    return registry.bindGroup(
      connectionId,
      conversationId,
      agentId,
      null,
      {},
    );
  };
  const installationA = install(
    "doctor-coding-group-a",
    10_000,
  );
  const installationB = install(
    "doctor-coding-group-b",
    10_001,
  );
  const installationC = install(
    "doctor-coding-group-c",
    10_002,
    foregroundCodingAgent.agentId,
  );
  const taskService = new CodingTaskService(registry, workspaces);
  let eventSequence = 0;
  const admit = (
    installation: typeof installationA,
    codingWorkspace: typeof codingWorkspaceA,
    request: string,
    now: number,
  ) => {
    eventSequence += 1;
    const accepted = registry.acceptEvent({
      provider: "dingtalk",
      connectionId,
      transportEventId: `doctor-coding-source-${eventSequence}`,
      conversationId: installation.conversationId,
      conversationKind: "group",
      conversationTitle: installation.conversationId,
      senderId: `doctor-coding-user-${eventSequence}`,
      senderDisplayName: `Doctor coding user ${eventSequence}`,
      mentioned: true,
      messageType: "text",
      text: request,
      occurredAt: now,
      receivedAt: now,
    });
    const inbox = registry.getInbox(accepted.inboxId)!;
    const task = taskService.admit({
      installation,
      inbox,
      agent: codingAgent,
      codingWorkspace,
      admittedAt: now,
      // Synthetic diagnostic task: its output must never feed learning (L8 unknown).
      sourceForgetEpoch: null,
    });
    const claimed = registry.claimInbox("doctor-coding-source", now, 1_000);
    if (claimed?.inboxId !== inbox.inboxId) {
      throw new Error("doctor coding source inbox was not claimable");
    }
    registry.completeInbox(inbox.inboxId, { owner: "doctor-coding-source", attempt: claimed.attemptCount });
    return task;
  };

  const taskA = admit(
    installationA,
    codingWorkspaceA,
    "doctor blocked coding task",
    20_000,
  );
  let releaseTaskA!: () => void;
  const taskAGate = new Promise<void>((resolve) => {
    releaseTaskA = resolve;
  });
  let taskAStarted!: () => void;
  const taskAStartedGate = new Promise<void>((resolve) => {
    taskAStarted = resolve;
  });
  const codingInputs: Array<{
    correlationId: string;
    repositoryRoot: string;
  }> = [];
  const blockedRuntime: CodingRuntimePort = {
    async runCodingTask(runtimeInput) {
      codingInputs.push({
        correlationId: runtimeInput.correlationId,
        repositoryRoot: runtimeInput.repositoryRoot,
      });
      await runtimeInput.onStarted?.({
        runtimeSessionId: "doctor-coding-session-a",
        runtimeRunId: "doctor-coding-run-a",
      });
      taskAStarted();
      await taskAGate;
      return {
        correlationId: runtimeInput.correlationId,
        runtimeSessionId: "doctor-coding-session-a",
        runtimeRunId: "doctor-coding-run-a",
        runtimeTaskId: "doctor-coding-runtime-task-a",
        status: "completed",
        resultText: "doctor coding task completed",
        errorText: "",
        childRuns: [],
      };
    },
    async mergeCodingChild() {
      return { status: "merged" };
    },
    async cancelCodingTask() {},
  };
  const taskAScheduler = new CodingTaskScheduler({
    registry,
    workspaces,
    executor: new TaskRunner({
      registry,
      workspaces,
      runtime: blockedRuntime,
      integration: new IntegrationCoordinator({
        registry,
        runtime: blockedRuntime,
        workerId: "doctor-coding-integration-a",
        leaseMs: 1_000,
      }),
      now: () => 20_100,
    }),
    workerId: "doctor-coding-scheduler-a",
    leaseMs: 1_000,
    now: () => 20_100,
  });
  await taskAScheduler.tick(20_100);
  await taskAStartedGate;

  const foregroundAccepted = registry.acceptEvent({
    provider: "dingtalk",
    connectionId,
    transportEventId: "doctor-coding-foreground",
    conversationId: installationA.conversationId,
    conversationKind: "group",
    conversationTitle: installationA.conversationId,
    senderId: "doctor-coding-chat-user",
    senderDisplayName: "Doctor chat user",
    mentioned: true,
    messageType: "text",
    text: "后台任务运行时还能回答吗",
    occurredAt: 20_101,
    receivedAt: 20_101,
  });
  const foregroundChannel = new DoctorChannel();
  const assistantInputs: Array<{
    requestedCapabilities: readonly string[];
    repositoryRoot: string | undefined;
  }> = [];
  const foregroundDispatcher = new Dispatcher({
    registry,
    workspaces,
    channels: foregroundChannel,
    workerId: "doctor-coding-foreground",
    leaseMs: 1_000,
    maxAttempts: 2,
    runtime: {
      async resolveIntake() {
        return {
          schemaVersion: "voxloom.intake-decision.v1" as const,
          status: "ready" as const,
          route: "sync_answer" as const,
          confidence: 1,
          source: "model" as const,
        };
      },
      async run(runInput, options = {}) {
        assistantInputs.push({
          requestedCapabilities: runInput.requestedCapabilities,
          repositoryRoot: runInput.repositoryRoot,
        });
        const outputId = `doctor-output:${runInput.correlationId}`;
        await options.onOutput?.({
          sequence: 1,
          outputId,
          occurredAt: 1,
          kind: "started",
        });
        await options.onOutput?.({
          sequence: 2,
          outputId,
          occurredAt: 2,
          kind: "delta",
          delta: "doctor foreground answer",
        });
        await options.onOutput?.({
          sequence: 3,
          outputId,
          occurredAt: 3,
          kind: "accepted",
        });
        return {
          correlationId: runInput.correlationId,
          runtimeSessionId: "doctor-foreground-session",
          runtimeRunId: "doctor-foreground-run",
          status: "completed",
          resultText: "doctor foreground answer",
          errorText: "",
        };
      },
    },
  });
  await foregroundDispatcher.tick(20_102);
  await foregroundDispatcher.stop();
  const foregroundCompleted =
    registry.getInbox(foregroundAccepted.inboxId)?.status === "completed" &&
    foregroundChannel.updates.some(
      (update) => update.final && update.content === `${questionQuoteLine("Doctor chat user", "后台任务运行时还能回答吗")}\n\n${mentionAnchorLine("doctor-coding-chat-user", "Doctor chat user")} doctor foreground answer`,
    ) &&
    taskAScheduler.activeCount === 1;
  releaseTaskA();
  await taskAScheduler.stop();

  const taskANotification = workspaces
    .open(installationA)
    .getCodingTaskNotification(taskA.taskId)!;
  const taskANotificationSchedule = registry.claimCodingNotification(
    "doctor-notification-a",
    20_200,
    1_000,
  );
  if (taskANotificationSchedule?.taskId !== taskA.taskId) {
    throw new Error("doctor first coding notification was not claimable");
  }
  workspaces.open(installationA).transitionCodingTaskNotification({
    taskId: taskA.taskId,
    expectedRevision: taskANotification.revision,
    expectedState: taskANotification.state,
    nextState: "delivered",
    targetKind: "direct",
    attemptCount: 1,
    providerReceipt: "doctor-notification-a",
    lastError: "",
    updatedAt: 20_200,
  });
  registry.completeCodingNotification(taskA.taskId, "completed", 20_200);

  const taskB = admit(
    installationB,
    codingWorkspaceB,
    "doctor recoverable coding task",
    30_000,
  );
  const oldSchedule = registry.claimCodingTask(
    "doctor-expired-task-worker",
    30_001,
    10,
  );
  if (oldSchedule?.taskId !== taskB.taskId) {
    throw new Error("doctor recoverable task was not claimable");
  }
  const firstRuntimeResult = await runtime.runCodingTask({
    taskId: taskB.taskId,
    correlationId: taskB.taskId,
    sessionScopeId: `coding-task:${taskB.taskId}`,
    workspaceId: installationB.workspaceId,
    instructionRevision: taskB.agentRevision,
    // Mirror the executor's real attribution: knowledge authority is derived
    // from this identity, so a pre-crash submission that omits it cannot be
    // replayed by the recovering TaskRunner.
    agentId: taskB.agentId,
    installationId: installationB.installationId,
    knowloomKbs: registry.getAgent(taskB.agentId)?.knowloomKbs ?? [],
    repositoryRoot: codeRootB,
    instructions: ["Doctor recovery submission."],
    modelId: taskB.agentSnapshot.modelId,
    message: taskB.request,
    limits: {},
  });
  workspaces.open(installationB).transitionCodingTask({
    taskId: taskB.taskId,
    expectedRevision: taskB.revision,
    expectedStatus: "queued",
    nextStatus: "running",
    updatedAt: 30_002,
    eventType: "runtime.started.before_process_interruption",
    detail: {},
    patch: {
      runtimeSessionId: firstRuntimeResult.runtimeSessionId,
      parentRuntimeRunId: firstRuntimeResult.runtimeRunId,
      startedAt: 30_001,
    },
  });
  let recoveredRuntimeRunId = "";
  const recoveringRuntime: CodingRuntimePort = {
    async runCodingTask(runtimeInput) {
      const recovered = await runtime.runCodingTask(runtimeInput);
      recoveredRuntimeRunId = recovered.runtimeRunId;
      return recovered;
    },
    async mergeCodingChild(mergeInput) {
      return await runtime.mergeCodingChild(mergeInput);
    },
    async cancelCodingTask(cancelInput) {
      await runtime.cancelCodingTask(cancelInput);
    },
  };
  const recoveryScheduler = new CodingTaskScheduler({
    registry,
    workspaces,
    executor: new TaskRunner({
      registry,
      workspaces,
      runtime: recoveringRuntime,
      integration: new IntegrationCoordinator({
        registry,
        runtime: recoveringRuntime,
        workerId: "doctor-recovery-integration",
        leaseMs: 1_000,
      }),
      now: () => 30_100,
    }),
    workerId: "doctor-recovery-scheduler",
    leaseMs: 1_000,
    now: () => 30_100,
  });
  await recoveryScheduler.tick(30_100);
  await recoveryScheduler.stop();
  const recoveredTask = workspaces.open(installationB).getCodingTask(taskB.taskId)!;

  const notificationBeforeCrash = workspaces
    .open(installationB)
    .getCodingTaskNotification(taskB.taskId)!;
  const notificationClaim = registry.claimCodingNotification(
    "doctor-expired-notification-worker",
    30_200,
    10,
  );
  if (notificationClaim?.taskId !== taskB.taskId) {
    throw new Error("doctor recoverable notification was not claimable");
  }
  workspaces.open(installationB).transitionCodingTaskNotification({
    taskId: taskB.taskId,
    expectedRevision: notificationBeforeCrash.revision,
    expectedState: notificationBeforeCrash.state,
    nextState: "delivering",
    targetKind: "direct",
    attemptCount: 1,
    providerReceipt: "",
    lastError: "",
    updatedAt: 30_200,
  });
  let recoveredNotificationSends = 0;
  const notificationScheduler = new CodingNotificationScheduler({
    registry,
    workspaces,
    channels: {
      health: () => ({ state: "ready", detail: "doctor", updatedAt: 0 }),
      send: async () => {
        recoveredNotificationSends += 1;
        return {
          providerMessageId: "doctor-recovered-notification",
          mode: "proactive",
        };
      },
    },
    workerId: "doctor-recovery-notification",
    leaseMs: 1_000,
    maxAttempts: 3,
  });
  await notificationScheduler.tick(30_211);
  await notificationScheduler.tick(30_212);
  await notificationScheduler.stop();

  eventSequence += 1;
  const foregroundTaskInbox = registry.acceptEvent({
    provider: "dingtalk",
    connectionId,
    transportEventId: `doctor-coding-source-${eventSequence}`,
    conversationId: installationC.conversationId,
    conversationKind: "group",
    conversationTitle: installationC.conversationId,
    senderId: "doctor-foreground-recovery-user",
    senderDisplayName: "Doctor foreground recovery user",
    mentioned: true,
    messageType: "text",
    text: "doctor foreground recoverable task",
    occurredAt: 40_000,
    receivedAt: 40_000,
  });
  const foregroundAdmission = taskService.admitForIntake({
    // Synthetic self-check on a fresh workspace: its input epoch is 0.
    sourceForgetEpoch: 0,
    installation: installationC,
    inbox: registry.getInbox(foregroundTaskInbox.inboxId)!,
    agent: foregroundCodingAgent,
    codingWorkspace: codingWorkspaceC,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "recover one interrupted foreground task",
      steps: ["resume the stable task", "finish and deliver proactively"],
      deliverables: [],
      source: "model",
    },
    backgroundAcknowledgement: "doctor background acknowledgement",
    executionMode: "foreground",
    workerId: "doctor-crashed-foreground",
    leaseMs: 10,
    admittedAt: 40_000,
  });
  const foregroundSource = registry.claimInbox(
    "doctor-coding-source",
    40_000,
    1_000,
  );
  if (foregroundSource?.inboxId !== foregroundTaskInbox.inboxId) {
    throw new Error("doctor foreground recovery inbox was not claimable");
  }
  registry.completeInbox(foregroundTaskInbox.inboxId, {
    owner: "doctor-coding-source",
    attempt: foregroundSource.attemptCount,
  });
  let foregroundRecoveryExecutions = 0;
  const foregroundRecoveryScheduler = new CodingTaskScheduler({
    registry,
    workspaces,
    executor: {
      async execute() {
        foregroundRecoveryExecutions += 1;
        return {
          status: "completed",
          resultText: "doctor foreground recovery completed",
          errorText: "",
          integrationState: "completed",
          completedAt: 40_012,
        };
      },
    },
    workerId: "doctor-foreground-recovery-scheduler",
    leaseMs: 1_000,
    now: () => 40_011,
  });
  await foregroundRecoveryScheduler.tick(40_011);
  await foregroundRecoveryScheduler.stop();
  const recoveredForegroundTask = workspaces
    .open(installationC)
    .getCodingTask(foregroundAdmission.task.taskId)!;
  const recoveredForegroundEffects = workspaces
    .open(installationC)
    .listCodingTaskMessageEffects(foregroundAdmission.task.taskId);

  const installationBeforeRebind = registry.getInstallation(
    installationA.installationId,
  )!;
  const taskBeforeRebind = workspaces
    .open(installationBeforeRebind)
    .getCodingTask(taskA.taskId)!;
  const rebound = registry.rebindInstallation(
    installationBeforeRebind.installationId,
    codingAgent.agentId,
    installationBeforeRebind.revision,
    {
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
    },
  );
  const taskAfterRebind = workspaces.open(rebound).getCodingTask(taskA.taskId);

  const checks = {
    agentCapabilityDefaults:
      Object.values(defaultAgent.limits).every((value) => value === null),
    runtimeAuthorityIsolation:
      assistantInputs.length === 1 &&
      // R12: with no Agent working directory in this fixture, the conversation run is read-only and carries no repository.
      JSON.stringify(assistantInputs[0]!.requestedCapabilities) ===
        JSON.stringify(["read"]) &&
      assistantInputs[0]!.repositoryRoot === undefined &&
      codingInputs.length === 1 &&
      codingInputs[0]!.repositoryRoot === codingWorkspaceA.rootPath &&
      taskB.authoritySnapshot.capabilities[0] === "coding" &&
      firstRuntimeResult.status === "completed",
    codingForegroundResponsiveness: foregroundCompleted,
    codingTaskIsolation:
      workspaces.open(installationA).getCodingTask(taskB.taskId) === null &&
      workspaces.open(installationB).getCodingTask(taskA.taskId) === null,
    codingLeaseRecovery:
      recoveredRuntimeRunId === firstRuntimeResult.runtimeRunId &&
      recoveredTask.status === "completed" &&
      recoveredTask.parentRuntimeRunId === firstRuntimeResult.runtimeRunId,
    codingNotificationRecovery:
      recoveredNotificationSends === 1 &&
      workspaces
        .open(installationB)
        .getCodingTaskNotification(taskB.taskId)?.state === "delivered",
    codingForegroundRecovery:
      foregroundAdmission.disposition === "foreground_owned" &&
      foregroundRecoveryExecutions === 1 &&
      recoveredForegroundTask.status === "completed" &&
      recoveredForegroundTask.completionDelivery === "proactive_required" &&
      recoveredForegroundEffects.map((effect) => effect.kind).join(",") ===
        "completion_group,completion_direct" &&
      registry.getCodingTaskSchedule(foregroundAdmission.task.taskId)?.status ===
        "completed",
    codingProtocolCompatibility:
      taskA.messageProtocolVersion === 1 &&
      taskB.messageProtocolVersion === 1 &&
      workspaces.open(installationA).listCodingTaskMessageEffects(taskA.taskId)
          .length === 0 &&
      workspaces.open(installationB).listCodingTaskMessageEffects(taskB.taskId)
          .length === 0 &&
      workspaces
          .open(installationB)
          .getCodingTaskNotification(taskB.taskId)?.state === "delivered",
    rebindTaskContinuity:
      rebound.workspaceId === installationBeforeRebind.workspaceId &&
      rebound.revision === installationBeforeRebind.revision + 1 &&
      `${rebound.installationId}:foreground` ===
        `${installationBeforeRebind.installationId}:foreground` &&
      taskAfterRebind?.agentSnapshotDigest === taskBeforeRebind.agentSnapshotDigest &&
      taskAfterRebind?.requestDigest === taskBeforeRebind.requestDigest,
  };
  if (Object.values(checks).some((passed) => !passed)) {
    throw new Error(`deep coding checks failed: ${JSON.stringify(checks)}`);
  }
  return {
    agentCapabilityDefaults: "passed",
    runtimeAuthorityIsolation: "passed",
    codingForegroundResponsiveness: "passed",
    codingTaskIsolation: "passed",
    codingLeaseRecovery: "passed",
    codingNotificationRecovery: "passed",
    codingForegroundRecovery: "passed",
    codingProtocolCompatibility: "passed",
    rebindTaskContinuity: "passed",
  };
}

async function deepVerticalLoop(paths: VoxLoomPaths): Promise<DeepVerticalLoopResult> {
  mkdirSync(paths.root, { recursive: true });
  const deepRoot = mkdtempSync(join(paths.root, ".doctor-deep-"));
  const deepPaths = resolvePaths(deepRoot);
  mkdirSync(deepPaths.runtimeDataDir, { recursive: true });
  writeFileSync(
    join(deepPaths.runtimeDataDir, "runtime-models.json"),
    JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1",
      providers: { fixture: { label: "Fixture" } },
      catalog: {
        "fixture:model": {
          id: "fixture:model",
          provider: "fixture",
          label: "Fixture",
          capabilities: ["text_generation"],
        },
      },
    }),
    "utf8",
  );
  const turns = [
    ...scriptedTurnSet("doctor-answer-a"),
    ...scriptedTurnSet("doctor-answer-b"),
    ...scriptedTurnSet("doctor-direct-answer-a"),
    ...scriptedTurnSet("doctor-direct-answer-b"),
    ...scriptedTurnSet("doctor-coding-recovery"),
  ];
  const scriptedGateway = new llmGateway.ScriptedCorpusGateway(turns);
  const registry = Registry.open(deepPaths.registryDb);
  const workspaces = new WorkspaceManager(deepPaths.workspacesDir);
  let runtime: RuntimeHost | null = null;
  try {
    runtime = await RuntimeHost.start({
      paths: deepPaths,
      sessionStore: registry,
      workspaces,
      modelGateway: {
        async *astream(request) {
          // Completion confirmation is an independent model call, not one of
          // the channel turns exercised by this deterministic health probe.
          if (request.purpose === "completion_confirmation") {
            yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
            yield { kind: "model.stop", payload: { reason: "stop" } };
            return;
          }
          // Only a Runtime without verbatim delivery asks a model to restate the checked answer.
          if (request.purpose === "final_delivery") {
            const payload = JSON.parse(String(request.messages.at(-1)?.content ?? "{}"));
            yield { kind: "model.content.delta", payload: { delta: String(payload.checked_task_answer ?? "") } };
            yield { kind: "model.stop", payload: { reason: "stop" } };
            return;
          }
          yield* scriptedGateway.astream(request);
        },
      },
    });
    const observeMs = Number(process.env.VOXLOOM_PROCESS_TREE_OBSERVE_MS ?? "0");
    if (Number.isSafeInteger(observeMs) && observeMs > 0 && observeMs <= 10_000) {
      await Bun.sleep(observeMs);
    }
    registry.createConnection({
      connectionId: "doctor-connection",
      displayName: "Doctor",
      clientId: `doctor-${crypto.randomUUID()}`,
      robotCode: "doctor-robot",
      secretRef: "doctor/unused",
      secretGeneration: 1,
    });
    const groupAgentA = registry.createAgent({
      displayName: "Doctor A",
      instructions: "A",
      modelId: "fixture:model",
    });
    const groupAgentB = registry.createAgent({
      displayName: "Doctor B",
      instructions: "B",
      modelId: "fixture:model",
    });
    registry.configureConnection(
      "doctor-connection",
      {
        defaultAgentId: groupAgentA.agentId,
        streamingCardTemplateId: "doctor-template",
        streamingCardContentKey: "content",
        reactionEmoji: "👀",
      },
      1,
    );
    const questions = [
      { conversationId: "doctor-group-a", agentId: groupAgentA.agentId },
      { conversationId: "doctor-group-b", agentId: groupAgentB.agentId },
    ];
    const inboxIds: string[] = [];
    const transportEventIds: string[] = [];
    for (const [index, item] of questions.entries()) {
      registry.discover({
        provider: "dingtalk",
        connectionId: "doctor-connection",
        conversationId: item.conversationId,
        conversationKind: "group",
        displayName: item.conversationId,
        seenAt: index,
      });
      registry.bindGroup(
        "doctor-connection",
        item.conversationId,
        item.agentId,
        null,
      );
      const transportEventId = `doctor-event-${index}`;
      transportEventIds.push(transportEventId);
      inboxIds.push(registry.acceptEvent({
        provider: "dingtalk",
        connectionId: "doctor-connection",
        transportEventId,
        conversationId: item.conversationId,
        conversationKind: "group",
        conversationTitle: item.conversationId,
        senderId: "doctor-user",
        senderDisplayName: "Doctor",
        mentioned: true,
        messageType: "text",
        text: `doctor question ${index}`,
        occurredAt: index,
        receivedAt: index,
      }).inboxId);
    }
    const directEvents = [
      {
        conversationId: "doctor-direct-a",
        transportEventId: "doctor-direct-event-a",
        senderId: "doctor-user-a",
        answer: "doctor-direct-answer-a",
      },
      {
        conversationId: "doctor-direct-b",
        transportEventId: "doctor-direct-event-b",
        senderId: "doctor-user-b",
        answer: "doctor-direct-answer-b",
      },
    ];
    for (const [offset, item] of directEvents.entries()) {
      const occurredAt = questions.length + offset;
      transportEventIds.push(item.transportEventId);
      inboxIds.push(registry.acceptEvent({
        provider: "dingtalk",
        connectionId: "doctor-connection",
        transportEventId: item.transportEventId,
        conversationId: item.conversationId,
        conversationKind: "direct",
        conversationTitle: item.conversationId,
        senderId: item.senderId,
        senderDisplayName: item.senderId,
        mentioned: false,
        messageType: "text",
        text: `doctor direct question ${offset} 是什么`,
        occurredAt,
        receivedAt: occurredAt,
      }).inboxId);
    }
    const seededDirectInstallations = directEvents.map((_, index) => {
      const inbox = registry.getInbox(inboxIds[questions.length + index]!)!;
      return registry.discoverAndInstallDirect(inbox.event).installation!;
    });
    const privateStore = workspaces.open(seededDirectInstallations[0]!);
    const privateText = "doctor direct question 的专属知识标记是 amberdoctor。";
    const privateBundleId = crypto.randomUUID();
    privateStore.importStaticBundle(
      {
        bundleId: privateBundleId,
        label: "Doctor private reference",
        buildId: "doctor-private-build",
        releaseDigest: "d".repeat(64),
        status: "active",
        revision: 1,
        segmentCount: 1,
        importedAt: 1,
        active: true,
      },
      [{
        segmentId: "doctor-private-segment",
        docId: "doctor-private-doc",
        sectionId: "doctor-private-section",
        segmentSet: "section",
        text: privateText,
        sourceLocatorJson: JSON.stringify({ normalized_path: "doctor.md" }),
        contentDigest: "e".repeat(64),
      }],
      tokenize(privateText).map((term) => ({
        term,
        segmentId: "doctor-private-segment",
        documentFrequency: 1,
      })),
    );
    const interruptedEventId = directEvents[1]!.transportEventId;
    const channel = new DoctorChannel(interruptedEventId);
    const runtimeFailures: string[] = [];
    let runtimeInvocations = 0;
    const runtimeInstructions = new Map<string, readonly string[]>();
    const dispatcher = new Dispatcher({
      registry,
      runtime: {
        resolveIntake: async (input) => await runtime!.resolveIntake(input),
        run: async (input, options) => {
          runtimeInvocations += 1;
          runtimeInstructions.set(input.sessionScopeId, input.instructions);
          try {
            return await runtime!.run(input, options);
          } catch (error) {
            runtimeFailures.push(
              error instanceof Error ? error.message : String(error),
            );
            throw error;
          }
        },
      },
      channels: channel,
      workerId: "doctor",
      leaseMs: 1_000,
      maxAttempts: 2,
      workspaces,
    });
    for (let index = 0; index < inboxIds.length; index += 1) {
      await dispatcher.tick(10 + index);
    }

    const interruptedInboxId = inboxIds.at(-1)!;
    const runBeforeRestart = registry.getRun(interruptedInboxId);
    const effectBeforeRestart = registry.getMessageEffect(interruptedInboxId);
    if (
      runBeforeRestart === null ||
      effectBeforeRestart === null ||
      (effectBeforeRestart.cardState !== "delivered" &&
        effectBeforeRestart.cardState !== "streaming")
    ) {
      throw new Error("deep restart fixture did not persist the interrupted answer");
    }
    const restartedChannel = new DoctorChannel();
    restartedChannel.adoptStream(
      effectBeforeRestart.outTrackId,
      interruptedEventId,
    );
    let restartRuntimeInvocations = 0;
    const restartedDispatcher = new Dispatcher({
      registry,
      runtime: {
        resolveIntake: async () => {
          throw new Error("Runtime intake must not run during recovery");
        },
        run: async () => {
          restartRuntimeInvocations += 1;
          throw new Error("Runtime must not rerun after its receipt is durable");
        },
      },
      channels: restartedChannel,
      workerId: "doctor-restarted",
      leaseMs: 1_000,
      maxAttempts: 2,
      workspaces,
    });
    await restartedDispatcher.tick(2_000);

    const allUpdates = [...channel.updates, ...restartedChannel.updates];
    const replies = allUpdates
      .filter((item) => item.final)
      .map((item) => item.content);
    const expectedReplies = [
      `${questionQuoteLine("Doctor", "doctor question 0")}\n\n${mentionAnchorLine("doctor-user", "Doctor")} doctor-answer-a`,
      `${questionQuoteLine("Doctor", "doctor question 1")}\n\n${mentionAnchorLine("doctor-user", "Doctor")} doctor-answer-b`,
      ...directEvents.map((item) => item.answer),
    ];
    const directInstallations = directEvents.map((item) =>
      registry.findInstallation(
        "dingtalk",
        "doctor-connection",
        item.conversationId,
      ),
    );
    const directSessions = directInstallations.map((installation, index) =>
      installation === null
        ? null
        : registry.getRuntimeSession(
            conversationSessionScopeId(
              installation.installationId,
              directEvents[index]!.senderId,
            ),
          ),
    );
    const deepChecks = {
      canonicalReplies:
        replies.length === expectedReplies.length &&
        expectedReplies.every((answer) => replies.includes(answer)),
      isolatedRuntimeSessions:
        registry.count("runtime_sessions") === expectedReplies.length,
      runtimeInvokedOncePerInbox: runtimeInvocations === expectedReplies.length,
      restartSkippedRuntime: restartRuntimeInvocations === 0,
      directAutoBound:
        directInstallations.every(
          (item) => item !== null && item.agentId === groupAgentA.agentId,
        ),
      directInstallationIsolation:
        new Set(directInstallations.map((item) => item?.installationId)).size === 2,
      directWorkspaceIsolation:
        new Set(directInstallations.map((item) => item?.workspaceId)).size === 2,
      directSessionIsolation:
        directSessions.every((item) => item !== null) &&
        new Set(directSessions.map((item) => item?.runtimeSessionId)).size === 2,
      oneCardPerInbox:
        channel.starts.length === expectedReplies.length &&
        restartedChannel.starts.length === 0 &&
        new Set(channel.starts.map((item) => item.streamId)).size ===
          expectedReplies.length,
      interruptedInboxCompleted:
        registry.getInbox(interruptedInboxId)?.status === "completed",
      durableRunUnchanged:
        JSON.stringify(registry.getRun(interruptedInboxId)) ===
        JSON.stringify(runBeforeRestart),
      privateKnowledgeVisible:
        runtimeInstructions
          .get(
            conversationSessionScopeId(
              seededDirectInstallations[0]!.installationId,
              "doctor-user-a",
            ),
          )?.[1]
          ?.includes("amberdoctor") === true,
      privateKnowledgeIsolated:
        runtimeInstructions
          .get(
            conversationSessionScopeId(
              seededDirectInstallations[1]!.installationId,
              "doctor-user-b",
            ),
          )?.[1]
          ?.includes("amberdoctor") !== true,
      retainedPerDirect:
        seededDirectInstallations.every(
          (installation) =>
            workspaces.open(installation).count("conversation_messages") === 2,
        ),
      queryTracePerDirect:
        workspaces.open(seededDirectInstallations[0]!).count("knowledge_queries") === 1 &&
        workspaces.open(seededDirectInstallations[1]!).count("knowledge_queries") === 0,
    };
    if (Object.values(deepChecks).some((passed) => !passed)) {
      const runs = inboxIds.map((inboxId) => registry.getRun(inboxId));
      throw new Error(
        `deep vertical loop did not preserve isolated direct and group replies: ${JSON.stringify({ deepChecks, replies, runs, runtimeFailures, runtimeInvocations, restartRuntimeInvocations, directInstallations, directSessions })}`,
      );
    }
    const outputProjected = inboxIds.every((inboxId) => {
      const effect = registry.getMessageEffect(inboxId);
      return (
        effect !== null &&
        effect.runtimeCursor > 0 &&
        effect.outputId !== "" &&
        effect.outputDisposition === "accepted" &&
        effect.cardState === "finalized"
      );
    });
    if (!outputProjected) {
      throw new Error("deep Runtime public output was not durably projected");
    }
    assertLifecycle(
      [...channel.lifecycle, ...restartedChannel.lifecycle],
      transportEventIds,
    );
    const dynamicStore = workspaces.open(seededDirectInstallations[1]!);
    const dynamicService = new DynamicKnowledgeService(dynamicStore);
    const dynamicCandidate = dynamicService.propose({
      sourceRuntimeRunId: "doctor-dynamic-run",
      question: "doctor dynamic marker",
      answer: "doctor dynamic marker is cobaltbadger",
      // The deep check seeds a fresh workspace: its epoch is the current one.
      sourceForgetEpoch: dynamicStore.memory().forgetEpoch(),
      createdAt: 20,
    });
    dynamicService.confirm(
      dynamicCandidate.candidateId,
      dynamicCandidate.revision,
      21,
    );
    if (
      new KnowledgeRetriever(dynamicStore).search("cobaltbadger").hits.length !== 1 ||
      new KnowledgeRetriever(privateStore).search("cobaltbadger").hits.length !== 0
    ) {
      throw new Error("deep dynamic knowledge crossed workspace boundaries");
    }
    const expiringStore = workspaces.open(seededDirectInstallations[0]!);
    const expiry = expiringStore.listConversationMessages()[0]!.expiresAt;
    if (
      expiringStore.purgeExpiredMessages(expiry - 1) !== 0 ||
      expiringStore.purgeExpiredMessages(expiry) !== 2 ||
      workspaces
        .open(seededDirectInstallations[1]!)
        .count("conversation_messages") !== 2 ||
      expiry !== 12 + MESSAGE_RETENTION_MS
    ) {
      throw new Error("deep workspace retention boundary is not isolated");
    }
    // The fixtures below exercise the coding pipeline itself, so they run with the feature on whatever this build enables.
    const codingChecks = await withFeatures([...new Set([...enabledFeatures(), "coding-pipeline" as const])], () => deepCodingChecks({
      root: deepRoot,
      registry,
      workspaces,
      runtime: runtime!,
      connectionId: "doctor-connection",
    }));
    return {
      runtime: runtime.identity(),
      runtimeOutputProjection: "passed",
      messageLifecycle: "passed",
      directAutoBinding: "passed",
      directIsolation: "passed",
      singleLogicalCard: "passed",
      canonicalFinalContent: "passed",
      durableRetryReconciliation: "passed",
      isolatedStaticKnowledge: "passed",
      messageRetention: "passed",
      exactExpiry: "passed",
      dynamicKnowledge: "passed",
      ...codingChecks,
    };
  } finally {
    if (runtime !== null) await runtime.close();
    workspaces.close();
    registry.close();
    rmSync(deepRoot, { recursive: true, force: true });
  }
}

function doctorRestartPaths(paths: VoxLoomPaths): {
  root: string;
  paths: VoxLoomPaths;
  manifest: string;
} {
  const root = join(paths.root, ".doctor-process-restart");
  return {
    root,
    paths: resolvePaths(root),
    manifest: join(root, "fixture.json"),
  };
}

function prepareDoctorProcessRestart(paths: VoxLoomPaths): void {
  const fixture = doctorRestartPaths(paths);
  rmSync(fixture.root, { recursive: true, force: true });
  mkdirSync(fixture.root, { recursive: true, mode: 0o700 });
  const registry = Registry.open(fixture.paths.registryDb);
  try {
    registry.createConnection({
      connectionId: "doctor-restart-connection",
      displayName: "Doctor restart",
      clientId: `doctor-restart-${crypto.randomUUID()}`,
      robotCode: "doctor-restart-robot",
      secretRef: "doctor/restart-unused",
      secretGeneration: 1,
    });
    const agent = registry.createAgent({
      displayName: "Doctor restart Agent",
      instructions: "Answer the restart fixture.",
      modelId: "fixture:model",
    });
    registry.configureConnection(
      "doctor-restart-connection",
      {
        defaultAgentId: agent.agentId,
        streamingCardTemplateId: "doctor-restart-template",
        streamingCardContentKey: "content",
        reactionEmoji: "👀",
      },
      1,
    );
    const event = {
      provider: "dingtalk" as const,
      connectionId: "doctor-restart-connection",
      transportEventId: "doctor-restart-event",
      conversationId: "doctor-restart-direct",
      conversationKind: "direct" as const,
      conversationTitle: "Doctor restart direct",
      senderId: "doctor-restart-user",
      senderDisplayName: "Doctor",
      mentioned: false,
      messageType: "text" as const,
      text: "restart question",
      occurredAt: 1,
      receivedAt: 1,
    };
    const inboxId = registry.acceptEvent(event).inboxId;
    const { installation } = registry.discoverAndInstallDirect(event);
    if (installation === null) {
      throw new Error("doctor restart fixture did not auto-install direct conversation");
    }
    const effect = registry.ensureMessageEffect(inboxId);
    registry.recordReactionState(inboxId, "removed");
    registry.recordOutputEvent(inboxId, {
      sequence: 1,
      outputId: "doctor-restart-output",
      occurredAt: 1,
      kind: "started",
    });
    registry.recordOutputEvent(inboxId, {
      sequence: 2,
      outputId: "doctor-restart-output",
      occurredAt: 2,
      kind: "delta",
      delta: "doctor restart answer",
    });
    registry.recordOutputEvent(inboxId, {
      sequence: 3,
      outputId: "doctor-restart-output",
      occurredAt: 3,
      kind: "accepted",
    });
    registry.recordCardState(inboxId, {
      status: "delivered",
      content: "doctor restart answer",
    });
    registry.recordRun({
      inboxId,
      installationId: installation.installationId,
      runtimeSessionId: "doctor-restart-session",
      runtimeRunId: "doctor-restart-run",
      status: "completed",
      resultText: "doctor restart answer",
      errorText: "",
    });
    registry.requeueInboxWithoutLease(inboxId, "doctor fixture process interruption", 0);
    const manifest: DoctorRestartManifest = {
      schemaVersion: "voxloom.doctor-process-restart.v1",
      inboxId,
      outTrackId: effect.outTrackId,
      runtimeRunId: "doctor-restart-run",
    };
    writeFileSync(fixture.manifest, `${JSON.stringify(manifest)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } finally {
    registry.close();
  }
}

async function resumeDoctorProcessRestart(paths: VoxLoomPaths): Promise<void> {
  const fixture = doctorRestartPaths(paths);
  const manifest = JSON.parse(
    readFileSync(fixture.manifest, "utf8"),
  ) as Partial<DoctorRestartManifest>;
  if (
    manifest.schemaVersion !== "voxloom.doctor-process-restart.v1" ||
    typeof manifest.inboxId !== "string" ||
    typeof manifest.outTrackId !== "string" ||
    typeof manifest.runtimeRunId !== "string"
  ) {
    throw new Error("doctor restart fixture manifest is invalid");
  }
  const registry = Registry.open(fixture.paths.registryDb);
  try {
    const runBefore = registry.getRun(manifest.inboxId);
    const inboxBefore = registry.getInbox(manifest.inboxId);
    if (
      runBefore === null ||
      inboxBefore === null ||
      runBefore.runtimeRunId !== manifest.runtimeRunId
    ) {
      throw new Error("doctor restart fixture durable run is unavailable");
    }
    const channel = new DoctorChannel();
    channel.adoptStream(
      manifest.outTrackId,
      inboxBefore.event.transportEventId,
    );
    let runtimeInvocations = 0;
    const dispatcher = new Dispatcher({
      registry,
      runtime: {
        resolveIntake: async () => {
          throw new Error("Runtime intake must not run after restart");
        },
        run: async () => {
          runtimeInvocations += 1;
          throw new Error("Runtime must not rerun after a process restart");
        },
      },
      channels: channel,
      workerId: "doctor-process-restarted",
      leaseMs: 1_000,
      maxAttempts: 2,
    });
    await dispatcher.tick(Date.now());
    const runAfter = registry.getRun(manifest.inboxId);
    const inboxAfter = registry.getInbox(manifest.inboxId);
    const effectAfter = registry.getMessageEffect(manifest.inboxId);
    if (
      runtimeInvocations !== 0 ||
      JSON.stringify(runAfter) !== JSON.stringify(runBefore) ||
      inboxAfter?.status !== "completed" ||
      effectAfter?.outTrackId !== manifest.outTrackId ||
      effectAfter.cardState !== "finalized" ||
      effectAfter.content !== runBefore.resultText ||
      channel.starts.length !== 0 ||
      channel.updates.length !== 1 ||
      channel.updates[0]?.final !== true
    ) {
      throw new Error("compiled process restart did not reconcile the durable reply");
    }
  } finally {
    registry.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

async function doctorProcessRestart(
  paths: VoxLoomPaths,
  phase: DoctorRestartPhase,
): Promise<void> {
  if (phase === "prepare") {
    prepareDoctorProcessRestart(paths);
    return;
  }
  await resumeDoctorProcessRestart(paths);
}

export interface NotifyRobotDiagnostics {
  robots: number;
  enabled: number;
  suspended: number;
  coolingDown: number;
  credentialProblems: number;
  bindings: number;
}

/** Robot delivery readiness. Credentials are parsed to check them but never reported. */
export function inspectNotifyRobots(registry: Registry, credentials: CredentialStore, now = Date.now()): {
  diagnostics: NotifyRobotDiagnostics;
  issues: string[];
} {
  const views = new RobotAdmin(registry, credentials, () => now).list();
  const issues: string[] = [];
  for (const robot of views) {
    if (!robot.enabled) continue;
    if (robot.credentialStatus !== "ok") issues.push(`robot ${robot.robotId} credential is ${robot.credentialStatus}`);
    if (robot.health === "suspended") issues.push(`robot ${robot.robotId} is suspended; rotate its webhook credential`);
  }
  return {
    diagnostics: {
      robots: views.length,
      enabled: views.filter((robot) => robot.enabled).length,
      suspended: views.filter((robot) => robot.health === "suspended").length,
      coolingDown: views.filter((robot) => robot.blockedUntil > now).length,
      credentialProblems: views.filter((robot) => robot.credentialStatus !== "ok").length,
      bindings: registry.notifyRobots().listBindings({}).length,
    },
    issues,
  };
}

export async function runDoctor(
  paths: VoxLoomPaths,
  registry: Registry,
  credentials: CredentialStore,
  deep: boolean,
): Promise<DoctorReport> {
  // Deep doctor runs model-controlled commands in this (administrator) process: refuse before any fixture when local execution is off.
  if (deep && resolveLocalExecution(paths, process.env).disabled) {
    throw new Error("doctor --deep is refused: localExecution is disabled, and the deep check runs model-controlled commands locally. Run plain `doctor`, or set localExecution to allowed first.");
  }
  const connectionReadiness = collectConnectionReadiness(registry, credentials);
  const issues = [...connectionReadiness.issues];
  const workspaceInspection = inspectWorkspaceSummary(paths, registry);
  issues.push(...workspaceInspection.issues);
  const robotInspection = inspectNotifyRobots(registry, credentials);
  issues.push(...robotInspection.issues);
  // Inventory before any Runtime start below, so doctor never creates the store.
  const runtimeNativeMemory = inspectRuntimeNativeMemory(paths.runtimeDataDir);
  const codingTaskInspection = inspectCodingTaskDiagnostics(paths, registry);
  issues.push(...codingTaskInspection.issues);
  const codingProtocolInspection = inspectCodingProtocolRelease(paths, registry);
  issues.push(...codingProtocolInspection.issues);
  const intakeRoutingInspection = inspectIntakeRouting(paths, registry);
  issues.push(...intakeRoutingInspection.issues);
  const codingExecutor = await inspectAerieReadiness(paths, registry);
  issues.push(...codingExecutor.issues);
  const aerieContractCompatible = codingExecutor.kind !== "aerie" ||
    codingExecutor.status === "unused" ||
    (codingExecutor.status === "ready" &&
      codingExecutor.codingResultContractDigest ===
        AERIE_CODING_RESULT_V1_DIGEST);
  if (!aerieContractCompatible) {
    issues.push("Aerie coding result contract is incompatible");
  }
  const qca = await inspectQcaReadiness({
    endpoint: paths.qcaEndpoint,
    token: readInjectedQcaPat() ?? "",
  });
  issues.push(...qca.issues);
  const diagnosticSecrets = connectionReadiness.redactionValues;

  let credentialFileMode = "not_created";
  if (existsSync(paths.credentialsFile)) {
    credentialFileMode = `0${(statSync(paths.credentialsFile).mode & 0o777).toString(8)}`;
    if (credentialFileMode !== "0600") issues.push("credential file mode is not 0600");
  }
  const configuredRuntimeModel = inspectModelCatalog(paths, issues);
  if (
    connectionReadiness.enabledConnections > 0 &&
    configuredRuntimeModel === "not_configured"
  ) {
    issues.push("enabled channels require a configured Runtime model");
  }
  let taskPack: DoctorReport["taskPack"] = "ready";
  try {
    materializeRuntimePack(paths.runtimePackDir);
  } catch (error) {
    taskPack = "failed";
    issues.push(
      `Task Pack materialization failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let runtime: DoctorReport["runtime"] = { unavailable: true };
  let runtimeOutputProjection: DoctorReport["runtimeOutputProjection"];
  let messageLifecycle: DoctorReport["messageLifecycle"];
  let directAutoBinding: DoctorReport["directAutoBinding"];
  let directIsolation: DoctorReport["directIsolation"];
  let singleLogicalCard: DoctorReport["singleLogicalCard"];
  let canonicalFinalContent: DoctorReport["canonicalFinalContent"];
  let durableRetryReconciliation: DoctorReport["durableRetryReconciliation"];
  let isolatedStaticKnowledge: DoctorReport["isolatedStaticKnowledge"];
  let messageRetention: DoctorReport["messageRetention"];
  let exactExpiry: DoctorReport["exactExpiry"];
  let dynamicKnowledge: DoctorReport["dynamicKnowledge"];
  let agentCapabilityDefaults: DoctorReport["agentCapabilityDefaults"];
  let runtimeAuthorityIsolation: DoctorReport["runtimeAuthorityIsolation"];
  let codingForegroundResponsiveness: DoctorReport["codingForegroundResponsiveness"];
  let codingTaskIsolation: DoctorReport["codingTaskIsolation"];
  let codingLeaseRecovery: DoctorReport["codingLeaseRecovery"];
  let codingNotificationRecovery: DoctorReport["codingNotificationRecovery"];
  let codingForegroundRecovery: DoctorReport["codingForegroundRecovery"];
  let codingProtocolCompatibility: DoctorReport["codingProtocolCompatibility"];
  let rebindTaskContinuity: DoctorReport["rebindTaskContinuity"];
  let restartFixturePrepared: DoctorReport["restartFixturePrepared"];
  let restartSeededDurableRunRecovery: DoctorReport["restartSeededDurableRunRecovery"];
  const restartPhase = process.env.VOXLOOM_DOCTOR_RESTART_PHASE;
  if (
    deep &&
    restartPhase !== undefined &&
    restartPhase !== "prepare" &&
    restartPhase !== "resume"
  ) {
    issues.push("invalid compiled-process restart doctor phase");
  } else if (deep && (restartPhase === "prepare" || restartPhase === "resume")) {
    try {
      await doctorProcessRestart(paths, restartPhase);
      if (restartPhase === "prepare") restartFixturePrepared = "passed";
      else restartSeededDurableRunRecovery = "passed";
    } catch (error) {
      if (restartPhase === "prepare") restartFixturePrepared = "failed";
      else restartSeededDurableRunRecovery = "failed";
      issues.push(
        `compiled-process restart fixture failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else if (deep) {
    try {
      // The general-Agent fixtures run as the default build does (no coding pipeline); deepCodingChecks switches it on for itself.
      const deepResult = await withFeatures(enabledFeatures().filter(feature => feature !== "coding-pipeline"), () => deepVerticalLoop(paths));
      runtime = deepResult.runtime;
      runtimeOutputProjection = deepResult.runtimeOutputProjection;
      messageLifecycle = deepResult.messageLifecycle;
      directAutoBinding = deepResult.directAutoBinding;
      directIsolation = deepResult.directIsolation;
      singleLogicalCard = deepResult.singleLogicalCard;
      canonicalFinalContent = deepResult.canonicalFinalContent;
      durableRetryReconciliation = deepResult.durableRetryReconciliation;
      isolatedStaticKnowledge = deepResult.isolatedStaticKnowledge;
      messageRetention = deepResult.messageRetention;
      exactExpiry = deepResult.exactExpiry;
      dynamicKnowledge = deepResult.dynamicKnowledge;
      agentCapabilityDefaults = deepResult.agentCapabilityDefaults;
      runtimeAuthorityIsolation = deepResult.runtimeAuthorityIsolation;
      codingForegroundResponsiveness =
        deepResult.codingForegroundResponsiveness;
      codingTaskIsolation = deepResult.codingTaskIsolation;
      codingLeaseRecovery = deepResult.codingLeaseRecovery;
      codingNotificationRecovery = deepResult.codingNotificationRecovery;
      codingForegroundRecovery = deepResult.codingForegroundRecovery;
      codingProtocolCompatibility = deepResult.codingProtocolCompatibility;
      rebindTaskContinuity = deepResult.rebindTaskContinuity;
    } catch (error) {
      runtimeOutputProjection = "failed";
      messageLifecycle = "failed";
      directAutoBinding = "failed";
      directIsolation = "failed";
      singleLogicalCard = "failed";
      canonicalFinalContent = "failed";
      durableRetryReconciliation = "failed";
      isolatedStaticKnowledge = "failed";
      messageRetention = "failed";
      exactExpiry = "failed";
      dynamicKnowledge = "failed";
      agentCapabilityDefaults = "failed";
      runtimeAuthorityIsolation = "failed";
      codingForegroundResponsiveness = "failed";
      codingTaskIsolation = "failed";
      codingLeaseRecovery = "failed";
      codingNotificationRecovery = "failed";
      codingForegroundRecovery = "failed";
      codingProtocolCompatibility = "failed";
      rebindTaskContinuity = "failed";
      issues.push(
        `deep vertical loop failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    let host: RuntimeHost | null = null;
    try {
      host = await RuntimeHost.start({ paths, sessionStore: registry });
      runtime = host.identity();
    } catch (error) {
      issues.push(
        `Runtime startup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (host !== null) await host.close();
    }
  }

  const deepPassed =
    deep && restartPhase === undefined && !("unavailable" in runtime);
  const report: DoctorReport = {
    ok: issues.length === 0,
    version: BUILD_INFO.version,
    binaryMode: BUILD_INFO.binaryMode,
    features: enabledFeatures(),
    dataDir: paths.root,
    configuredRuntimeModel,
    credentialFileMode,
    taskPack,
    runtimePack: taskPack,
    duplicateClientIdCount: connectionReadiness.duplicateClientIdCount,
    enabledConnections: connectionReadiness.enabledConnections,
    workspaceSummary: workspaceInspection.summary,
    codingTaskDiagnostics: codingTaskInspection.diagnostics,
    codingProtocolRelease: {
      eventSchemaSupport: codingProtocolInspection.eventSchemaSupport,
      unsupportedEventCount: codingProtocolInspection.unsupportedEventCount,
      projection: codingProtocolInspection.projection,
      legacySenderState: codingProtocolInspection.legacySenderState,
      legacySenderViolationCount:
        codingProtocolInspection.legacySenderViolationCount,
      providerPresentationCapability:
        codingProtocolInspection.providerPresentationCapability,
      providerPresentationViolationCount:
        codingProtocolInspection.providerPresentationViolationCount,
      aerieContractCompatible,
    },
    traceAppendFailed: counterTotal("trace.append_failed"),
    intakeRouting: {
      eventSchemaSupport: intakeRoutingInspection.eventSchemaSupport,
      unsupportedEventCount: intakeRoutingInspection.unsupportedEventCount,
      projection: intakeRoutingInspection.projection,
      telemetry: intakeRoutingInspection.telemetry,
    },
    codingExecutor,
    qca,
    runtime,
    voxloomSourceRevision: BUILD_INFO.voxloomSourceRevision,
    voxloomSourceDirty: BUILD_INFO.voxloomSourceDirty,
    runtimeSourceRevision: BUILD_INFO.runtimeSourceRevision,
    runtimeSourceDirty: BUILD_INFO.runtimeSourceDirty,
    sdk: {
      dingtalkStream: BUILD_INFO.dingtalkStreamVersion,
      dingtalkOpenApi: BUILD_INFO.dingtalkOpenApiVersion,
    },
    issues,
    runtimeNativeMemory,
  };
  if (robotInspection.diagnostics.robots > 0) report.notifyRobots = robotInspection.diagnostics;
  if (deep) {
    if (restartPhase === undefined) {
      report.deepVerticalLoop = deepPassed ? "passed" : "failed";
      report.runtimeOutputProjection = runtimeOutputProjection ?? "failed";
      report.messageLifecycle = messageLifecycle ?? "failed";
      report.directAutoBinding = directAutoBinding ?? "failed";
      report.directIsolation = directIsolation ?? "failed";
      report.singleLogicalCard = singleLogicalCard ?? "failed";
      report.canonicalFinalContent = canonicalFinalContent ?? "failed";
      report.durableRetryReconciliation =
        durableRetryReconciliation ?? "failed";
      report.isolatedStaticKnowledge = isolatedStaticKnowledge ?? "failed";
      report.messageRetention = messageRetention ?? "failed";
      report.exactExpiry = exactExpiry ?? "failed";
      report.dynamicKnowledge = dynamicKnowledge ?? "failed";
      report.agentCapabilityDefaults = agentCapabilityDefaults ?? "failed";
      report.runtimeAuthorityIsolation = runtimeAuthorityIsolation ?? "failed";
      report.codingForegroundResponsiveness =
        codingForegroundResponsiveness ?? "failed";
      report.codingTaskIsolation = codingTaskIsolation ?? "failed";
      report.codingLeaseRecovery = codingLeaseRecovery ?? "failed";
      report.codingNotificationRecovery =
        codingNotificationRecovery ?? "failed";
      report.codingForegroundRecovery = codingForegroundRecovery ?? "failed";
      report.codingProtocolCompatibility =
        codingProtocolCompatibility ?? "failed";
      report.rebindTaskContinuity = rebindTaskContinuity ?? "failed";
      report.restartSeededDurableRunRecovery = "not_run";
    } else if (restartPhase === "prepare") {
      report.restartFixturePrepared = restartFixturePrepared ?? "failed";
      report.restartSeededDurableRunRecovery = "not_run";
    } else {
      report.restartSeededDurableRunRecovery =
        restartSeededDurableRunRecovery ?? "failed";
    }
    report.runtimeMode = "in_process";
  }
  return redact(report, diagnosticSecrets) as DoctorReport;
}
