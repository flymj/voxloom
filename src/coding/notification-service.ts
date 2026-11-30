import { persistedCodingStore } from "./historical-workspace.ts";
import { createHash } from "node:crypto";

import {
  ChannelReactionError,
  ChannelSendError,
  type ChannelCapabilities,
  type FinalizedSend,
  type ChannelHealth,
  type MessageTarget,
  type SendReceipt,
  type StreamStart,
  type StreamUpdate,
} from "../channels/contracts.ts";
import { deliveryRetryDelayMs } from "../channels/delivery-retry.ts";
import type { OutboundMessage } from "../domain.ts";
import { effectiveCodingCardTemplateId } from "../domain.ts";
import type {
  CodingDeliveryScheduleRecord,
  CodingTaskMessageScheduleRecord,
  Registry,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type {
  CodingTaskDelegate,
  CodingTaskMessageEffect,
  CodingTaskMessageKind,
  CodingTaskNotificationRecord,
  CodingTaskRecord,
} from "./task-model.ts";
import type {
  CodingPermissionSnapshot,
  CodingTaskAttempt,
  CodingTaskDelivery,
  CodingTaskResult,
  LogicalCodingTask,
} from "./task-attempt-model.ts";
import { sha256Text } from "./canonical-digest.ts";
import {
  replyPathPolicy,
  PublicPathPolicy,
} from "../presentation/public-path-policy.ts";
import { machinePathRoots, type MachineRootSource } from "../config/paths.ts";
import { CodingDeliveryCommandService } from "./delivery-command-service.ts";
import { formatGenerationMetadata } from "../presentation/generation-metadata.ts";
import {
  delegateAttributionName,
  delegateSignature,
} from "../presentation/delegate-attribution.ts";

const DEFAULT_POLL_MS = 250;

export function buildCodingAttemptCompletionDeliveries(input: {
  task: LogicalCodingTask;
  attempt: CodingTaskAttempt;
  permission: CodingPermissionSnapshot;
  result: CodingTaskResult | null;
  terminalStatus: "completed" | "failed" | "cancelled";
  fallbackSummary?: string;
  now: number;
  pathPolicy?: PublicPathPolicy;
  delegate: CodingTaskDelegate | null;
}): CodingTaskDelivery[] {
  const policy = input.pathPolicy ?? replyPathPolicy();
  const kinds = input.task.conversationKind === "group"
    ? (["completion_group", "completion_direct"] as const)
    : (["completion_direct"] as const);
  return kinds.map((kind) => {
    const raw = kind === "completion_group"
      ? durableGroupCompletionContent(input)
      : durableDirectCompletionContent(input);
    const content = policy.sanitize(raw).trim().slice(0, 12_000);
    policy.assertSafe(content);
    return {
      deliveryId: `${input.attempt.attemptId}:delivery:${kind}`,
      attemptId: input.attempt.attemptId,
      kind,
      resultId: input.result?.resultId ?? null,
      terminalStatus: input.terminalStatus,
      state: "pending",
      content,
      contentDigest: sha256Text(content),
      providerReceipt: "",
      attemptCount: 0,
      lastError: "",
      revision: 1,
      createdAt: input.now,
      updatedAt: input.now,
    };
  });
}

export interface NotificationChannelPort {
  health(connectionId: string): ChannelHealth;
  send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt>;
  capabilities?(connectionId: string): {
    reaction?: boolean;
    streamingMessage: boolean;
    directSend: boolean;
  } | ChannelCapabilities;
  sendFinalized?(input: FinalizedSend): Promise<SendReceipt>;
  react?(target: MessageTarget): Promise<string | void>;
  removeReaction?(target: MessageTarget, reactionReceipt?: string): Promise<void>;
  startStream?(input: StreamStart): Promise<void>;
  updateStream?(input: StreamUpdate): Promise<void>;
}

export interface CodingTaskMessageMaterializationPort {
  ensureCodingTaskMessageSchedule(input: {
    taskId: string;
    kind: CodingTaskMessageKind;
    installationId: string;
    status: "pending" | "blocked";
    availableAt: number;
  }): unknown;
  releaseCodingTaskCompletionSchedules(taskId: string, now: number): number;
  /** Optional so fakes stay minimal; without it the workspace root cannot be relativized. */
  getCodingWorkspace?(codingWorkspaceId: string):
    | { rootPath: string; displayName: string }
    | null;
  listWorkspacePools?(): readonly { rootPath: string }[];
}

export function ensureCodingTaskNotification(
  registry: Registry,
  store: WorkspaceStore,
  task: CodingTaskRecord,
  now: number,
): CodingTaskNotificationRecord {
  if (!isReportable(task)) throw new Error("coding task notification is not reportable");
  const notification = store.ensureCodingTaskNotification(task.taskId, now);
  registry.ensureCodingNotificationSchedule({
    taskId: task.taskId,
    installationId: task.installationId,
    availableAt: now,
  });
  return notification;
}

export function materializeCodingTaskCompletionEffects(
  registry: CodingTaskMessageMaterializationPort,
  store: WorkspaceStore,
  task: CodingTaskRecord,
  now: number,
): CodingTaskMessageEffect[] {
  if (!isReportable(task)) throw new Error("coding task completion is not reportable");
  if (task.messageProtocolVersion !== 2) {
    throw new Error("coding task completion does not use message protocol 2");
  }
  const kinds: CodingTaskMessageKind[] = task.conversationKind === "group"
    ? ["completion_group", "completion_direct"]
    : ["completion_direct"];
  // The summary inside publicProjection was already projected under this task's
  // disclosure setting; re-running a closed policy here would silently undo it.
  const policy = pathPolicyFor(
    registry,
    registry.getCodingWorkspace?.(task.codingWorkspaceId) ?? null,
    task,
  );
  const effects = kinds.map((kind) => {
    const effect = store.getCodingTaskMessageEffect(task.taskId, kind) ??
      store.createCodingTaskMessageEffect({
        taskId: task.taskId,
        kind,
        state: "pending",
        attemptCount: 0,
        content: policy.sanitize(
          kind === "completion_group"
            ? groupCompletionContent(task)
            : directCompletionContent(task),
        ),
        providerReceipt: "",
        lastError: "",
        revision: 1,
        updatedAt: now,
      });
    registry.ensureCodingTaskMessageSchedule({
      taskId: task.taskId,
      kind,
      installationId: task.installationId,
      status: "blocked",
      availableAt: now,
    });
    return effect;
  });
  const acceptance = store.getCodingTaskMessageEffect(task.taskId, "acceptance");
  if (
    acceptance?.state === "delivered" ||
    acceptance?.state === "failed" ||
    (acceptance === null && task.executionMode === "foreground")
  ) {
    registry.releaseCodingTaskCompletionSchedules(task.taskId, now);
  }
  updateNotificationRollup(store, task.taskId, now);
  return effects;
}

export async function deliverCodingTaskMessageNow(options: {
  registry: Registry;
  workspaces: WorkspaceManager;
  channels: NotificationChannelPort;
  taskId: string;
  kind: CodingTaskMessageKind;
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
  now: number;
  knownSecrets?: () => readonly string[];
}): Promise<boolean> {
  const schedule = options.registry.claimCodingTaskMessageFor(
    options.taskId,
    options.kind,
    options.workerId,
    options.now,
    options.leaseMs,
  );
  if (schedule === null) return false;
  await deliverClaimedCodingTaskMessage({ ...options, schedule });
  return true;
}

export async function deliverCodingTaskDeliveryNow(options: {
  registry: Registry;
  workspaces: WorkspaceManager;
  channels: NotificationChannelPort;
  deliveryId: string;
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
  now: number;
  knownSecrets?: () => readonly string[];
}): Promise<boolean> {
  const claimed = options.registry.claimCodingDeliveryFor(
    options.deliveryId,
    options.workerId,
    options.now,
    options.leaseMs,
  );
  if (claimed === null) return false;
  await deliverClaimedCodingTaskDelivery({ ...options, schedule: claimed });
  return true;
}

export class CodingNotificationScheduler {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #channels: NotificationChannelPort;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #maxAttempts: number;
  readonly #pollMs: number;
  readonly #now: () => number;
  readonly #knownSecrets: () => readonly string[];
  #timer: ReturnType<typeof setInterval> | null = null;
  #queue: Promise<void> = Promise.resolve();
  #preferProtocol2 = true;
  readonly #eventDelivery: CodingDeliveryCommandService | null;

  constructor(options: {
    registry: Registry;
    workspaces: WorkspaceManager;
    channels: NotificationChannelPort;
    workerId: string;
    leaseMs: number;
    maxAttempts: number;
    pollMs?: number;
    now?: () => number;
    knownSecrets?: () => readonly string[];
  }) {
    if (options.workerId.trim() === "") throw new Error("workerId is required");
    if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) {
      throw new Error("leaseMs must be a positive integer");
    }
    if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new Error("maxAttempts must be a positive integer");
    }
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
      throw new Error("pollMs must be a positive integer");
    }
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#channels = options.channels;
    this.#workerId = options.workerId;
    this.#leaseMs = options.leaseMs;
    this.#maxAttempts = options.maxAttempts;
    this.#pollMs = pollMs;
    this.#now = options.now ?? Date.now;
    this.#knownSecrets = options.knownSecrets ?? (() => []);
    this.#eventDelivery = options.channels.capabilities !== undefined &&
        options.channels.sendFinalized !== undefined
      ? new CodingDeliveryCommandService({
          registry: options.registry,
          workspaces: options.workspaces,
          channels: {
            health: (connectionId) => options.channels.health(connectionId),
            capabilities: (connectionId) => {
              const value = options.channels.capabilities!(connectionId);
              return {
                reaction: value.reaction === true,
                streamingMessage: value.streamingMessage,
                directSend: value.directSend,
                nativeReply: "nativeReply" in value && value.nativeReply === true,
                finalizedResultCard:
                  "finalizedResultCard" in value && value.finalizedResultCard === true,
                feedbackActions:
                  "feedbackActions" in value && value.feedbackActions === true,
                templateRevision:
                  "templateRevision" in value ? value.templateRevision : null,
                templateDigest: "templateDigest" in value ? value.templateDigest : null,
              };
            },
            sendFinalized: async (input) =>
              await options.channels.sendFinalized!(input),
          },
          workerId: options.workerId,
          leaseMs: options.leaseMs,
          maxAttempts: options.maxAttempts,
        })
      : null;
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  tick(now = this.#now()): Promise<void> {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("coding notification scheduler time is invalid");
    }
    const work = this.#queue.then(async () => await this.#tickOnce(now));
    this.#queue = work.catch(() => {});
    return work;
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#queue;
  }

  async #tickOnce(now: number): Promise<void> {
    if (await this.#eventDelivery?.tick(now)) return;
    if (await this.#tickCompletionDelivery(now)) return;
    const protocol2First = this.#preferProtocol2;
    this.#preferProtocol2 = !this.#preferProtocol2;
    if (protocol2First) {
      if (await this.#tickProtocol2(now)) return;
      if (await this.#tickLegacy(now)) return;
      await this.#tickDelivery(now);
      return;
    }
    if (await this.#tickLegacy(now)) return;
    if (await this.#tickProtocol2(now)) return;
    await this.#tickDelivery(now);
  }

  async #tickCompletionDelivery(now: number): Promise<boolean> {
    for (const scheduled of this.#registry.listCodingDeliverySchedules()) {
      if (
        !["pending", "retry"].includes(scheduled.status) ||
        scheduled.availableAt > now
      ) continue;
      const installation = this.#registry.getInstallation(scheduled.installationId);
      if (installation === null) continue;
      const store = persistedCodingStore(this.#registry, this.#workspaces, installation.installationId,
        candidate => candidate.getCodingTaskDelivery(scheduled.deliveryId) !== null);
      if (store === null) continue;
      if (
        store.domainEvents().readAggregate("coding_delivery", scheduled.deliveryId)
          .some((event) =>
            event.eventType === "AcceptanceDeliveryRequested" ||
            event.eventType === "TerminalDeliveryRequested"
          )
      ) continue;
      const delivery = store.getCodingTaskDelivery(scheduled.deliveryId);
      if (delivery === null || delivery.kind === "acceptance") continue;
      const attempt = store.getCodingTaskAttempt(delivery.attemptId);
      const logicalTask = attempt === null
        ? null
        : store.getLogicalCodingTask(attempt.taskId);
      const legacyTask = logicalTask === null
        ? null
        : store.getCodingTask(logicalTask.taskId);
      if (legacyTask?.messageProtocolVersion !== 2) continue;
      const acceptanceDelivery = store.getCodingTaskDelivery(
        `${attempt!.attemptId}:delivery:acceptance`,
      );
      const acceptanceEffect = store.getCodingTaskMessageEffect(
        legacyTask.taskId,
        "acceptance",
      );
      const acceptanceSettled =
        acceptanceDelivery?.state === "delivered" ||
        acceptanceDelivery?.state === "dead_letter" ||
        acceptanceEffect?.state === "delivered" ||
        acceptanceEffect?.state === "failed" ||
        (acceptanceDelivery === null &&
          acceptanceEffect === null &&
          legacyTask.executionMode === "foreground");
      if (!acceptanceSettled && store.identity().workspaceId === installation.workspaceId) continue;
      const claimed = this.#registry.claimCodingDeliveryFor(
        scheduled.deliveryId,
        this.#workerId,
        now,
        this.#leaseMs,
      );
      if (claimed === null) continue;
      await deliverClaimedCodingTaskDelivery({
        registry: this.#registry,
        workspaces: this.#workspaces,
        channels: this.#channels,
        schedule: claimed,
        workerId: this.#workerId,
        leaseMs: this.#leaseMs,
        maxAttempts: this.#maxAttempts,
        now,
        knownSecrets: this.#knownSecrets,
      });
      return true;
    }
    return false;
  }

  async #tickDelivery(now: number): Promise<boolean> {
    for (const scheduled of this.#registry.listCodingDeliverySchedules()) {
      if (
        !["pending", "retry"].includes(scheduled.status) ||
        scheduled.availableAt > now
      ) continue;
      const installation = this.#registry.getInstallation(scheduled.installationId);
      if (installation === null) continue;
      const store = persistedCodingStore(this.#registry, this.#workspaces, installation.installationId,
        candidate => candidate.getCodingTaskDelivery(scheduled.deliveryId) !== null);
      if (store === null) continue;
      if (
        store.domainEvents().readAggregate("coding_delivery", scheduled.deliveryId)
          .some((event) =>
            event.eventType === "AcceptanceDeliveryRequested" ||
            event.eventType === "TerminalDeliveryRequested"
          )
      ) continue;
      const delivery = this.#registry.claimCodingDeliveryFor(
        scheduled.deliveryId,
        this.#workerId,
        now,
        this.#leaseMs,
      );
      if (delivery === null) continue;
      await deliverClaimedCodingTaskDelivery({
        registry: this.#registry,
        workspaces: this.#workspaces,
        channels: this.#channels,
        schedule: delivery,
        workerId: this.#workerId,
        leaseMs: this.#leaseMs,
        maxAttempts: this.#maxAttempts,
        now,
        knownSecrets: this.#knownSecrets,
      });
      return true;
    }
    return false;
  }

  async #tickProtocol2(now: number): Promise<boolean> {
    const schedule = this.#registry.claimCodingTaskMessage(
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (schedule === null) return false;
    await deliverClaimedCodingTaskMessage({
      registry: this.#registry,
      workspaces: this.#workspaces,
      channels: this.#channels,
      schedule,
      workerId: this.#workerId,
      leaseMs: this.#leaseMs,
      maxAttempts: this.#maxAttempts,
      now,
      knownSecrets: this.#knownSecrets,
    });
    return true;
  }

  async #tickLegacy(now: number): Promise<boolean> {
    const schedule = this.#registry.claimCodingNotification(
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (schedule === null) return false;
    const installation = this.#registry.getInstallation(schedule.installationId);
    if (installation === null) {
      this.#registry.completeCodingNotification(schedule.taskId, "failed", now);
      return true;
    }
    const store = persistedCodingStore(this.#registry, this.#workspaces, installation.installationId, candidate => candidate.getCodingTask(schedule.taskId) !== null);
    if (store === null) { this.#registry.completeCodingNotification(schedule.taskId, "failed", now); return true; }
    const task = store.getCodingTask(schedule.taskId);
    let notification = store.getCodingTaskNotification(schedule.taskId);
    if (task === null || notification === null || !isReportable(task) || store.hasIncompleteScopedCodingAdmission(task.taskId)) {
      this.#registry.completeCodingNotification(schedule.taskId, "failed", now);
      return true;
    }
    if (notification.state === "delivered" || notification.state === "failed") {
      this.#registry.completeCodingNotification(
        task.taskId,
        notification.state === "delivered" ? "completed" : "failed",
        now,
      );
      return true;
    }
    if (
      store.identity().workspaceId === installation.workspaceId && task.messageProtocolVersion === 1 &&
      task.taskBrief.intention !== "" &&
      this.#registry.codingTaskAcknowledgementState(task.sourceInboxId) !==
        "terminal"
    ) {
      this.#registry.retryCodingNotification(task.taskId, now + 1);
      return true;
    }
    notification = store.transitionCodingTaskNotification({
      taskId: task.taskId,
      expectedRevision: notification.revision,
      expectedState: notification.state,
      nextState: "delivering",
      targetKind: notification.targetKind,
      attemptCount: schedule.attemptCount,
      providerReceipt: notification.providerReceipt,
      lastError: "",
      updatedAt: now,
    });
    try {
      if (store.identity().workspaceId !== installation.workspaceId) throw new ChannelSendError("permanent", "binding_changed");
      const health = this.#channels.health(task.connectionId);
      if (health.state !== "ready") {
        throw new ChannelSendError("transient", `channel ${health.state}`);
      }
      const policy = pathPolicyForTask(this.#registry, task, this.#knownSecrets());
      const message = legacyNotificationMessage(task, notification.targetKind);
      const safeMessage = { ...message, text: policy.sanitize(message.text) };
      policy.assertSafe(safeMessage.text);
      const receipt = await this.#channels.send(
        legacyNotificationTarget(task, notification.targetKind),
        safeMessage,
      );
      store.transitionCodingTaskNotification({
        taskId: task.taskId,
        expectedRevision: notification.revision,
        expectedState: "delivering",
        nextState: "delivered",
        targetKind: notification.targetKind,
        attemptCount: schedule.attemptCount,
        providerReceipt: receipt.providerMessageId,
        lastError: "",
        updatedAt: now,
      });
      this.#registry.completeCodingNotification(task.taskId, "completed", now);
    } catch (error) {
      const classification = error instanceof ChannelSendError
        ? error.classification
        : "transient";
      const detail = error instanceof Error ? error.message : String(error);
      if (
        classification === "permanent" && detail !== "binding_changed" &&
        notification.targetKind === "direct" &&
        task.conversationKind === "group"
      ) {
        store.transitionCodingTaskNotification({
          taskId: task.taskId,
          expectedRevision: notification.revision,
          expectedState: "delivering",
          nextState: "retry",
          targetKind: "group",
          attemptCount: schedule.attemptCount,
          providerReceipt: "",
          lastError: safeError(detail),
          updatedAt: now,
        });
        this.#registry.retryCodingNotification(task.taskId, now);
        return true;
      }
      const retry =
        classification === "transient" && schedule.attemptCount < this.#maxAttempts;
      store.transitionCodingTaskNotification({
        taskId: task.taskId,
        expectedRevision: notification.revision,
        expectedState: "delivering",
        nextState: retry ? "retry" : "failed",
        targetKind: notification.targetKind,
        attemptCount: schedule.attemptCount,
        providerReceipt: "",
        lastError: safeError(detail),
        updatedAt: now,
      });
      if (retry) {
        this.#registry.retryCodingNotification(
          task.taskId,
          now + deliveryRetryDelayMs(schedule.attemptCount),
        );
      } else {
        this.#registry.completeCodingNotification(task.taskId, "failed", now);
      }
    }
    return true;
  }
}

async function deliverClaimedCodingTaskMessage(options: {
  registry: Registry;
  workspaces: WorkspaceManager;
  channels: NotificationChannelPort;
  schedule: CodingTaskMessageScheduleRecord;
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
  now: number;
  knownSecrets?: () => readonly string[];
}): Promise<void> {
  const { registry, workspaces, channels, schedule, now } = options;
  const installation = registry.getInstallation(schedule.installationId);
  if (installation === null) {
    registry.completeCodingTaskMessageSchedule(
      schedule.taskId,
      schedule.kind,
      "failed",
      now,
    );
    return;
  }
  const store = persistedCodingStore(registry, workspaces, installation.installationId, candidate => candidate.getCodingTask(schedule.taskId) !== null);
  if (store === null) { registry.completeCodingTaskMessageSchedule(schedule.taskId, schedule.kind, "failed", now); return; }
  const task = store.getCodingTask(schedule.taskId);
  let effect = store.getCodingTaskMessageEffect(schedule.taskId, schedule.kind);
  const eventSourced = store.domainEvents().readAggregate(
    "coding_task",
    schedule.taskId,
  ).some((event) => event.eventType === "CodingTaskAdmitted");
  if (eventSourced || store.hasIncompleteScopedCodingAdmission(schedule.taskId)) {
    registry.completeCodingTaskMessageSchedule(
      schedule.taskId,
      schedule.kind,
      "failed",
      now,
    );
    return;
  }
  if (task === null || effect === null || task.messageProtocolVersion !== 2) {
    registry.completeCodingTaskMessageSchedule(
      schedule.taskId,
      schedule.kind,
      "failed",
      now,
    );
    return;
  }
  if (effect.state === "delivered" || effect.state === "failed") {
    registry.completeCodingTaskMessageSchedule(
      task.taskId,
      effect.kind,
      effect.state === "delivered" ? "completed" : "failed",
      now,
    );
    if (effect.kind === "acceptance") {
      registry.releaseCodingTaskCompletionSchedules(task.taskId, now);
    }
    updateNotificationRollup(store, task.taskId, now);
    return;
  }
  effect = store.transitionCodingTaskMessageEffect({
    taskId: task.taskId,
    kind: effect.kind,
    expectedRevision: effect.revision,
    expectedState: effect.state,
    nextState: "delivering",
    attemptCount: schedule.attemptCount,
    providerReceipt: effect.providerReceipt,
    lastError: "",
    updatedAt: now,
  });
  updateNotificationRollup(store, task.taskId, now);
  try {
    if (store.identity().workspaceId !== installation.workspaceId) throw new ChannelSendError("permanent", "binding_changed");
    const health = channels.health(task.connectionId);
    if (health.state !== "ready") {
      throw new ChannelSendError("transient", `channel ${health.state}`);
    }
    const policy = pathPolicyForTask(registry, task, options.knownSecrets?.() ?? []);
    const safeContent = policy.sanitize(effect.content);
    policy.assertSafe(safeContent);
    const receipt = await deliverTaskMessage(
      registry,
      channels,
      task,
      effect.kind,
      {
        format: effect.kind === "acceptance" ? "text" : "markdown",
        text: safeContent,
      },
    );
    effect = store.transitionCodingTaskMessageEffect({
      taskId: task.taskId,
      kind: effect.kind,
      expectedRevision: effect.revision,
      expectedState: "delivering",
      nextState: "delivered",
      attemptCount: schedule.attemptCount,
      providerReceipt: receipt.providerMessageId,
      lastError: "",
      updatedAt: now,
    });
    registry.completeCodingTaskMessageSchedule(
      task.taskId,
      effect.kind,
      "completed",
      now,
    );
  } catch (error) {
    const classification = error instanceof ChannelSendError
      ? error.classification
      : "transient";
    const detail = error instanceof Error ? error.message : String(error);
    const retry =
      classification === "transient" && schedule.attemptCount < options.maxAttempts;
    effect = store.transitionCodingTaskMessageEffect({
      taskId: task.taskId,
      kind: effect.kind,
      expectedRevision: effect.revision,
      expectedState: "delivering",
      nextState: retry ? "retry" : "failed",
      attemptCount: schedule.attemptCount,
      providerReceipt: "",
      lastError: safeError(detail),
      updatedAt: now,
    });
    if (retry) {
      registry.retryCodingTaskMessageSchedule(
        task.taskId,
        effect.kind,
        now + deliveryRetryDelayMs(schedule.attemptCount),
      );
    } else {
      registry.completeCodingTaskMessageSchedule(
        task.taskId,
        effect.kind,
        "failed",
        now,
      );
    }
  }
  if (
    effect.kind === "acceptance" &&
    (effect.state === "delivered" || effect.state === "failed")
  ) {
    registry.releaseCodingTaskCompletionSchedules(task.taskId, now);
  }
  updateNotificationRollup(store, task.taskId, now);
}

async function deliverClaimedCodingTaskDelivery(options: {
  registry: Registry;
  workspaces: WorkspaceManager;
  channels: NotificationChannelPort;
  schedule: CodingDeliveryScheduleRecord;
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
  now: number;
  knownSecrets?: () => readonly string[];
}): Promise<void> {
  const { registry, workspaces, channels, schedule, now } = options;
  const installation = registry.getInstallation(schedule.installationId);
  if (installation === null) {
    registry.completeCodingDeliverySchedule(schedule.deliveryId, "dead_letter", now);
    return;
  }
  const store = persistedCodingStore(registry, workspaces, installation.installationId, candidate => candidate.getCodingTaskDelivery(schedule.deliveryId) !== null);
  if (store === null) { registry.completeCodingDeliverySchedule(schedule.deliveryId, "dead_letter", now); return; }
  let delivery = store.getCodingTaskDelivery(schedule.deliveryId);
  const attempt = delivery === null
    ? null
    : store.getCodingTaskAttempt(delivery.attemptId);
  const logicalTask = attempt === null
    ? null
    : store.getLogicalCodingTask(attempt.taskId);
  const legacyTask = logicalTask === null
    ? null
    : store.getCodingTask(logicalTask.taskId);
  const result = delivery?.resultId === null || delivery?.resultId === undefined
    ? null
    : store.getCodingTaskResult(delivery.resultId);
  if (
    delivery === null ||
    attempt === null ||
    logicalTask === null ||
    legacyTask === null ||
    delivery.attemptId !== schedule.attemptId ||
    logicalTask.installationId !== installation.installationId ||
    legacyTask.messageProtocolVersion !== 2 ||
    store.hasIncompleteScopedCodingAdmission(legacyTask.taskId, attempt.attemptId) ||
    delivery.contentDigest !== sha256Text(delivery.content) ||
    (delivery.resultId !== null &&
      (result === null || result.attemptId !== attempt.attemptId))
  ) {
    registry.completeCodingDeliverySchedule(schedule.deliveryId, "dead_letter", now);
    return;
  }
  if (delivery.state === "delivered" || delivery.state === "dead_letter") {
    registry.completeCodingDeliverySchedule(
      delivery.deliveryId,
      delivery.state === "delivered" ? "completed" : "dead_letter",
      now,
    );
    return;
  }
  const legacyEffect = store.getCodingTaskMessageEffect(
    legacyTask.taskId,
    delivery.kind,
  );
  if (legacyEffect?.state === "delivered") {
    const delivering = store.transitionCodingTaskDelivery({
      deliveryId: delivery.deliveryId,
      expectedRevision: delivery.revision,
      expectedState: delivery.state,
      nextState: "delivering",
      attemptCount: schedule.attemptCount,
      providerReceipt: legacyEffect.providerReceipt,
      lastError: "",
      updatedAt: now,
    });
    store.transitionCodingTaskDelivery({
      deliveryId: delivering.deliveryId,
      expectedRevision: delivering.revision,
      expectedState: "delivering",
      nextState: "delivered",
      attemptCount: schedule.attemptCount,
      providerReceipt: legacyEffect.providerReceipt,
      lastError: "",
      updatedAt: now,
    });
    registry.completeCodingDeliverySchedule(delivery.deliveryId, "completed", now);
    return;
  }
  delivery = store.transitionCodingTaskDelivery({
    deliveryId: delivery.deliveryId,
    expectedRevision: delivery.revision,
    expectedState: delivery.state,
    nextState: "delivering",
    attemptCount: schedule.attemptCount,
    providerReceipt: delivery.providerReceipt,
    lastError: "",
    updatedAt: now,
  });
  try {
    if (store.identity().workspaceId !== installation.workspaceId) throw new ChannelSendError("permanent", "binding_changed");
    const health = channels.health(logicalTask.connectionId);
    if (health.state !== "ready") {
      throw new ChannelSendError("transient", `channel ${health.state}`);
    }
    const policy = pathPolicyForTask(
      registry,
      legacyTask,
      options.knownSecrets?.() ?? [],
    );
    const content = policy.sanitize(delivery.content);
    policy.assertSafe(content);
    const receipt = await deliverDurableTaskMessage({
      registry,
      channels,
      task: legacyTask,
      delivery: { ...delivery, content },
      responseId: schedule.responseId,
    });
    delivery = store.transitionCodingTaskDelivery({
      deliveryId: delivery.deliveryId,
      expectedRevision: delivery.revision,
      expectedState: "delivering",
      nextState: "delivered",
      attemptCount: schedule.attemptCount,
      providerReceipt: receipt.providerMessageId,
      lastError: "",
      updatedAt: now,
    });
    registry.completeCodingDeliverySchedule(delivery.deliveryId, "completed", now);
    mirrorLegacyDelivery({
      registry,
      store,
      task: legacyTask,
      delivery,
      workerId: options.workerId,
      leaseMs: options.leaseMs,
      now,
    });
  } catch (error) {
    const classification = error instanceof ChannelSendError
      ? error.classification
      : "transient";
    const detail = error instanceof Error ? error.message : String(error);
    const retry = classification === "transient" &&
      schedule.attemptCount < options.maxAttempts;
    delivery = store.transitionCodingTaskDelivery({
      deliveryId: delivery.deliveryId,
      expectedRevision: delivery.revision,
      expectedState: "delivering",
      nextState: retry ? "retry" : "dead_letter",
      attemptCount: schedule.attemptCount,
      providerReceipt: "",
      lastError: safeError(detail),
      updatedAt: now,
    });
    if (retry) {
      registry.retryCodingDeliverySchedule(
        delivery.deliveryId,
        now + deliveryRetryDelayMs(schedule.attemptCount),
      );
    } else {
      registry.completeCodingDeliverySchedule(delivery.deliveryId, "dead_letter", now);
    }
  }
}

async function deliverDurableTaskMessage(input: {
  registry: Registry;
  channels: NotificationChannelPort;
  task: CodingTaskRecord;
  delivery: CodingTaskDelivery;
  responseId: string;
}): Promise<SendReceipt> {
  const target = messageEffectTarget(input.task, input.delivery.kind);
  const connection = input.registry.getConnection(input.task.connectionId);
  const codingTemplateId = connection === null
    ? null
    : effectiveCodingCardTemplateId(connection);
  const capabilities = input.channels.capabilities?.(input.task.connectionId);
  if (
    input.task.conversationKind === "direct" &&
    input.task.executionMode === "background" &&
    input.delivery.kind === "completion_direct" &&
    connection !== null &&
    codingTemplateId !== null &&
    codingTemplateId !== undefined &&
    capabilities?.streamingMessage === true &&
    input.channels.startStream !== undefined &&
    input.channels.updateStream !== undefined
  ) {
    return await deliverOnSourceCard({
      registry: input.registry,
      channels: input.channels,
      task: input.task,
      target,
      content: input.delivery.content,
      templateId: codingTemplateId,
      contentKey: connection.streamingCardContentKey,
      final: input.delivery.kind === "completion_direct",
      error:
        input.delivery.kind === "completion_direct" &&
        input.delivery.terminalStatus === "failed",
      operationIdentity: input.delivery.deliveryId,
    });
  }
  if (
    input.delivery.kind === "completion_direct" &&
    input.task.executionMode === "background" &&
    connection !== null &&
    codingTemplateId !== null &&
    codingTemplateId !== undefined &&
    capabilities?.streamingMessage === true &&
    capabilities.directSend === true &&
    input.channels.startStream !== undefined &&
    input.channels.updateStream !== undefined
  ) {
    await input.channels.startStream({
      target,
      streamId: input.responseId,
      templateId: codingTemplateId,
      contentKey: connection.streamingCardContentKey,
      content: input.delivery.content,
      title: input.delivery.terminalStatus === "failed"
        ? "编程任务未完成"
        : input.delivery.terminalStatus === "cancelled"
        ? "编程任务已取消"
        : "编程任务结果",
      feedbackEnabled: true,
      generationMeta: "",
    });
    await input.channels.updateStream({
      connectionId: input.task.connectionId,
      streamId: input.responseId,
      operationId: notificationOperationId(input.delivery.deliveryId, 1),
      contentKey: connection.streamingCardContentKey,
      content: input.delivery.content,
      full: true,
      final: true,
      error: input.delivery.terminalStatus === "failed",
      generationMeta: input.delivery.terminalStatus === "completed"
        ? codingTaskGenerationMeta(input.task, input.delivery.content)
        : "",
    });
    return { providerMessageId: input.responseId, mode: "proactive" };
  }
  return await input.channels.send(target, {
    format: input.delivery.kind === "acceptance" ? "text" : "markdown",
    text: input.delivery.content,
  });
}

function mirrorLegacyDelivery(input: {
  registry: Registry;
  store: WorkspaceStore;
  task: CodingTaskRecord;
  delivery: CodingTaskDelivery;
  workerId: string;
  leaseMs: number;
  now: number;
}): void {
  const effect = input.store.getCodingTaskMessageEffect(
    input.task.taskId,
    input.delivery.kind,
  );
  if (effect === null || effect.state === "delivered" || effect.state === "failed") {
    return;
  }
  let current = effect;
  if (current.state !== "delivering") {
    current = input.store.transitionCodingTaskMessageEffect({
      taskId: input.task.taskId,
      kind: current.kind,
      expectedRevision: current.revision,
      expectedState: current.state,
      nextState: "delivering",
      attemptCount: input.delivery.attemptCount,
      providerReceipt: "",
      lastError: "",
      updatedAt: input.now,
    });
  }
  input.store.transitionCodingTaskMessageEffect({
    taskId: input.task.taskId,
    kind: current.kind,
    expectedRevision: current.revision,
    expectedState: "delivering",
    nextState: "delivered",
    attemptCount: input.delivery.attemptCount,
    providerReceipt: input.delivery.providerReceipt,
    lastError: "",
    updatedAt: input.now,
  });
  const legacySchedule = input.registry.claimCodingTaskMessageFor(
    input.task.taskId,
    input.delivery.kind,
    input.workerId,
    input.now,
    input.leaseMs,
  );
  if (legacySchedule !== null) {
    input.registry.completeCodingTaskMessageSchedule(
      input.task.taskId,
      input.delivery.kind,
      "completed",
      input.now,
    );
  }
  if (input.delivery.kind === "acceptance") {
    input.registry.releaseCodingTaskCompletionSchedules(input.task.taskId, input.now);
  }
  updateNotificationRollup(input.store, input.task.taskId, input.now);
}

async function deliverTaskMessage(
  registry: Registry,
  channels: NotificationChannelPort,
  task: CodingTaskRecord,
  kind: CodingTaskMessageKind,
  message: OutboundMessage,
): Promise<SendReceipt> {
  const target = messageEffectTarget(task, kind);
  const connection = registry.getConnection(task.connectionId);
  const codingTemplateId = connection === null
    ? null
    : effectiveCodingCardTemplateId(connection);
  const capabilities = channels.capabilities?.(task.connectionId);
  if (
    task.conversationKind === "direct" &&
    task.executionMode === "background" &&
    (kind === "acceptance" || kind === "completion_direct") &&
    connection !== null &&
    codingTemplateId !== null &&
    codingTemplateId !== undefined &&
    capabilities?.streamingMessage === true &&
    channels.startStream !== undefined &&
    channels.updateStream !== undefined
  ) {
    return await deliverOnSourceCard({
      registry,
      channels,
      task,
      target,
      content: message.text,
      templateId: codingTemplateId,
      contentKey: connection.streamingCardContentKey,
      final: kind === "completion_direct",
      error: false,
      operationIdentity: `${task.taskId}:${kind}`,
    });
  }
  if (
    kind === "completion_direct" &&
    task.executionMode === "background" &&
    connection !== null &&
    codingTemplateId !== null &&
    codingTemplateId !== undefined &&
    capabilities?.streamingMessage === true &&
    capabilities.directSend === true &&
    channels.startStream !== undefined &&
    channels.updateStream !== undefined
  ) {
    let card = registry.ensureMessageEffect(task.sourceInboxId);
    if (card.cardState === "finalized") {
      return { providerMessageId: card.outTrackId, mode: "proactive" };
    }
    if (card.cardState !== "delivered" && card.cardState !== "streaming") {
      registry.recordCardState(task.sourceInboxId, { status: "creating" });
      await channels.startStream({
        target,
        streamId: card.outTrackId,
        templateId: codingTemplateId,
        contentKey: connection.streamingCardContentKey,
        content: message.text,
        title: "编程任务结果",
        feedbackEnabled: true,
        generationMeta: "",
      });
      card = registry.recordCardState(task.sourceInboxId, {
        status: "delivered",
        content: message.text,
      });
    }
    const sequence = card.providerSequence + 1;
    await channels.updateStream({
      connectionId: task.connectionId,
      streamId: card.outTrackId,
      operationId: notificationOperationId(task.taskId, sequence),
      contentKey: connection.streamingCardContentKey,
      content: message.text,
      full: true,
      final: true,
      error: false,
      generationMeta: codingTaskGenerationMeta(task, message.text),
    });
    registry.recordCardState(task.sourceInboxId, {
      status: "finalized",
      providerSequence: sequence,
      content: message.text,
    });
    return { providerMessageId: card.outTrackId, mode: "proactive" };
  }
  return await channels.send(target, message);
}

async function deliverOnSourceCard(input: {
  registry: Registry;
  channels: NotificationChannelPort;
  task: CodingTaskRecord;
  target: MessageTarget;
  content: string;
  templateId: string;
  contentKey: string;
  final: boolean;
  error: boolean;
  operationIdentity: string;
}): Promise<SendReceipt> {
  let card = input.registry.ensureMessageEffect(input.task.sourceInboxId);
  if (!input.final) {
    await applySourceReaction(input.registry, input.channels, input.task, input.target);
    card = input.registry.ensureMessageEffect(input.task.sourceInboxId);
  }
  if (card.cardState === "finalized") {
    if (input.final) {
      await removeSourceReaction(input.registry, input.channels, input.task, input.target);
    }
    return { providerMessageId: card.outTrackId, mode: "proactive" };
  }
  if (card.cardState !== "delivered" && card.cardState !== "streaming") {
    input.registry.recordCardState(input.task.sourceInboxId, { status: "creating" });
    await input.channels.startStream!({
      target: input.target,
      streamId: card.outTrackId,
      templateId: input.templateId,
      contentKey: input.contentKey,
      content: input.content,
      title: codingTaskCardTitle(input.task),
      feedbackEnabled: true,
      generationMeta: "",
    });
    card = input.registry.recordCardState(input.task.sourceInboxId, {
      status: "delivered",
      content: input.content,
    });
  }
  if (input.final) {
    const sequence = card.providerSequence + 1;
    await input.channels.updateStream!({
      connectionId: input.task.connectionId,
      streamId: card.outTrackId,
      operationId: notificationOperationId(input.operationIdentity, sequence),
      contentKey: input.contentKey,
      content: input.content,
      full: true,
      final: true,
      error: input.error,
      generationMeta: input.error
        ? ""
        : codingTaskGenerationMeta(input.task, input.content),
    });
    input.registry.recordCardState(input.task.sourceInboxId, {
      status: "finalized",
      providerSequence: sequence,
      content: input.content,
    });
    await removeSourceReaction(input.registry, input.channels, input.task, input.target);
  }
  return { providerMessageId: card.outTrackId, mode: "proactive" };
}

async function applySourceReaction(
  registry: Registry,
  channels: NotificationChannelPort,
  task: CodingTaskRecord,
  target: MessageTarget,
): Promise<void> {
  const capabilities = channels.capabilities?.(task.connectionId);
  if (capabilities?.reaction !== true || channels.react === undefined) return;
  const effect = registry.ensureMessageEffect(task.sourceInboxId);
  if (
    effect.reactionState !== "not_requested" &&
    effect.reactionState !== "requested"
  ) {
    return;
  }
  registry.recordReactionState(task.sourceInboxId, "requested");
  try {
    const reactionReceipt = await channels.react(target);
    registry.recordReactionState(
      task.sourceInboxId,
      "applied",
      "",
      typeof reactionReceipt === "string" ? reactionReceipt : "",
    );
  } catch (error) {
    registry.recordReactionState(
      task.sourceInboxId,
      error instanceof ChannelReactionError && error.outcome === "unknown"
        ? "requested"
        : "apply_failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function removeSourceReaction(
  registry: Registry,
  channels: NotificationChannelPort,
  task: CodingTaskRecord,
  target: MessageTarget,
): Promise<void> {
  const capabilities = channels.capabilities?.(task.connectionId);
  if (capabilities?.reaction !== true || channels.removeReaction === undefined) return;
  const effect = registry.ensureMessageEffect(task.sourceInboxId);
  if (
    effect.reactionState === "not_requested" ||
    effect.reactionState === "apply_failed" ||
    effect.reactionState === "removed"
  ) {
    return;
  }
  registry.recordReactionState(task.sourceInboxId, "removal_requested");
  try {
    await channels.removeReaction(target, effect.reactionReceipt || undefined);
    registry.recordReactionState(task.sourceInboxId, "removed");
  } catch (error) {
    registry.recordReactionState(
      task.sourceInboxId,
      "removal_failed",
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}

function codingTaskCardTitle(task: CodingTaskRecord): string {
  const normalized = task.publicProjection.intention.replace(/\s+/gu, " ").trim();
  if (normalized === "") return "编程任务";
  const clipped = Array.from(normalized).slice(0, 32).join("");
  return clipped === normalized ? clipped : `${clipped}…`;
}

export function codingTaskGenerationMeta(task: CodingTaskRecord, content: string): string {
  if (task.status !== "completed" || task.completedAt === null) return "";
  const generation = formatGenerationMetadata({
    modelId: task.agentSnapshot.modelId,
    startedAt: task.startedAt ?? task.admittedAt,
    completedAt: task.completedAt,
    content,
  });
  // The footer already answers "where did this content come from", which is the
  // question attribution answers — so it must not answer it with the delegate
  // when the delegate produced nothing. delegateAnswered is what separates that
  // case from a real reply; see its comment.
  return task.delegate === null || !delegateAnswered(task)
    ? generation
    : `${generation} · 由 ${delegateAttributionName(task.delegate)} 执行`;
}

function isTerminal(task: CodingTaskRecord): boolean {
  return task.status === "completed" || task.status === "failed" || task.status === "cancelled";
}

function isReportable(task: CodingTaskRecord): boolean {
  return isTerminal(task) || task.status === "waiting";
}

function messageEffectTarget(
  task: CodingTaskRecord,
  kind: CodingTaskMessageKind,
): MessageTarget {
  if (kind === "completion_group") {
    return {
      connectionId: task.connectionId,
      conversationId: task.conversationId,
      conversationKind: "group",
      senderId: task.actorId,
      senderDisplayName: task.actorDisplayName,
      inboundTransportEventId: task.sourceInboxId,
      addressing: "conversation",
    };
  }
  if (kind === "completion_direct" && task.conversationKind === "group") {
    return {
      connectionId: task.connectionId,
      conversationId: task.conversationId,
      conversationKind: "direct",
      senderId: task.actorId,
      inboundTransportEventId: task.sourceInboxId,
      addressing: "originator",
    };
  }
  return {
    connectionId: task.connectionId,
    conversationId: task.conversationId,
    conversationKind: task.conversationKind,
    senderId: task.actorId,
    senderDisplayName: task.actorDisplayName,
    inboundTransportEventId: task.sourceInboxId,
    addressing: "conversation",
  };
}

function groupCompletionBody(task: CodingTaskRecord): string {
  const name = task.actorDisplayName
    .replace(/[\u0000-\u001f\u007f@]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "任务发起人";
  const status = task.status === "completed"
    ? "已完成"
    : task.status === "cancelled"
    ? "已取消"
    : task.status === "waiting"
    ? "已暂停，等待继续"
    : "未顺利完成";
  const summary = task.publicProjection.summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "")
    ?.slice(0, 300) ?? "请查看单聊中的详细结果。";
  const resumable = task.publicProjection.resumable ? "\n\n该任务可恢复继续。" : "";
  return `${name} 发起的编程任务${status}。\n\n${summary}${resumable}`;
}

function directCompletionBody(task: CodingTaskRecord): string {
  const integration = {
    pending: "尚未集成",
    integrating: "正在集成",
    completed: "已完成",
    conflict: "存在冲突，需要处理",
  }[task.integrationState];
  const summary = task.publicProjection.summary.trim().slice(0, 6_000);
  if (task.status === "waiting") {
    return summary === ""
      ? "你发起的编程任务已暂停，当前需要关注；该任务可恢复继续。"
      : `你发起的编程任务已暂停，当前需要关注。\n\n${summary}\n\n该任务可恢复继续。`;
  }
  if (task.status === "completed") {
    const closure = task.authoritySnapshot.requiresWrite ? "Commit" : "Comments";
    return summary === ""
      ? `你发起的编程任务已完成。\n\n闭环：${closure}\n集成状态：${integration}`
      : `你发起的编程任务已完成。\n\n${summary}\n\n闭环：${closure}\n集成状态：${integration}`;
  }
  if (task.status === "cancelled") {
    return "你发起的编程任务已取消。";
  }
  return summary === ""
    ? `你发起的编程任务没有顺利完成。\n\n集成状态：${integration}`
    : `你发起的编程任务没有顺利完成。\n\n${summary}\n\n集成状态：${integration}`;
}

// `task.status === "completed"` is not sufficient here. The coordinator's
// emptiness guard (task-execution-coordinator.ts:367-370) covers only a
// `partial` outcome, so a legacy record can be persisted as completed with an
// empty resultText — a remote agent that went idle without answering. The
// durable family cannot: its terminalStatus is the reducer's status, which
// maps an empty result to failed.
function delegateAnswered(task: CodingTaskRecord): boolean {
  return task.status === "completed" && task.resultText.trim() !== "";
}

function groupCompletionContent(task: CodingTaskRecord): string {
  return `${groupCompletionBody(task)}${
    delegateSignature(task.delegate, delegateAnswered(task))
  }`;
}

function directCompletionContent(task: CodingTaskRecord): string {
  return `${directCompletionBody(task)}${
    delegateSignature(task.delegate, delegateAnswered(task))
  }`;
}

function durableGroupCompletionContent(input: {
  task: LogicalCodingTask;
  result: CodingTaskResult | null;
  terminalStatus: "completed" | "failed" | "cancelled";
  fallbackSummary?: string;
  delegate: CodingTaskDelegate | null;
}): string {
  const name = input.task.actorDisplayName
    .replace(/[\u0000-\u001f\u007f@]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "任务发起人";
  const status = input.terminalStatus === "completed"
    ? input.result?.quality === "with_gaps" ? "已完成，但有已知缺口" : "已完成"
    : input.terminalStatus === "cancelled"
    ? "已取消"
    : "未顺利完成";
  const summary = input.result?.summary.trim() || input.fallbackSummary?.trim() ||
    "请查看单聊中的详细结果。";
  return `${name} 发起的编程任务${status}。\n\n${summary.slice(0, 500)}${
    delegateSignature(input.delegate, input.terminalStatus === "completed")
  }`;
}

function durableDirectCompletionBody(input: {
  permission: CodingPermissionSnapshot;
  result: CodingTaskResult | null;
  terminalStatus: "completed" | "failed" | "cancelled";
  fallbackSummary?: string;
}): string {
  if (input.terminalStatus === "cancelled") {
    return "你发起的编程任务已取消。";
  }
  if (input.terminalStatus === "failed" || input.result === null) {
    const detail = input.fallbackSummary?.trim();
    return detail === undefined || detail === ""
      ? "你发起的编程任务没有顺利完成。"
      : `你发起的编程任务没有顺利完成。\n\n${detail}`;
  }
  const closure = input.permission.accessMode === "controlled_write"
    ? "Commit 或 PR"
    : "Comments";
  const quality = input.result.quality === "complete"
    ? "完整"
    : "有已知缺口";
  const evidence = input.result.evidence.length === 0
    ? []
    : [
        "",
        "证据：",
        ...input.result.evidence.map((item) =>
          `- ${item.label}（${item.kind}）：${item.locator}`
        ),
      ];
  const artifacts = input.result.artifacts.length === 0
    ? []
    : [
        "",
        "交付物：",
        ...input.result.artifacts.map((item) =>
          `- ${item.label}（${item.kind}）：${item.reference}`
        ),
      ];
  const gaps = input.result.gaps.length === 0
    ? []
    : ["", "已知缺口：", ...input.result.gaps.map((item) => `- ${item}`)];
  return [
    "你发起的编程任务已完成。",
    "",
    input.result.summary,
    "",
    `结果质量：${quality}`,
    `闭环：${closure}`,
    ...evidence,
    ...artifacts,
    ...gaps,
  ].join("\n");
}

function durableDirectCompletionContent(input: {
  permission: CodingPermissionSnapshot;
  result: CodingTaskResult | null;
  terminalStatus: "completed" | "failed" | "cancelled";
  fallbackSummary?: string;
  delegate: CodingTaskDelegate | null;
}): string {
  return `${durableDirectCompletionBody(input)}${
    delegateSignature(input.delegate, input.terminalStatus === "completed")
  }`;
}

function updateNotificationRollup(
  store: WorkspaceStore,
  taskId: string,
  now: number,
): void {
  const effects = store
    .listCodingTaskMessageEffects(taskId)
    .filter((effect) => effect.kind !== "acceptance");
  if (effects.length === 0) return;
  const state: CodingTaskRecord["notificationState"] = effects.every(
      (effect) => effect.state === "delivered",
    )
    ? "delivered"
    : effects.every((effect) => effect.state === "delivered" || effect.state === "failed") &&
        effects.some((effect) => effect.state === "failed")
    ? "failed"
    : effects.some((effect) => effect.state === "delivering")
    ? "delivering"
    : "pending";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = store.getCodingTask(taskId);
    if (current === null || current.notificationState === state) return;
    try {
      store.updateCodingTaskNotificationRollup({
        taskId,
        expectedRevision: current.revision,
        state,
        updatedAt: now,
      });
      return;
    } catch {
      // Another independent completion effect may have updated the rollup.
    }
  }
}

function legacyNotificationTarget(
  task: CodingTaskRecord,
  targetKind: "direct" | "group",
): MessageTarget {
  return {
    connectionId: task.connectionId,
    conversationId: task.conversationId,
    conversationKind: targetKind,
    senderId: task.actorId,
    senderDisplayName: task.actorDisplayName,
    inboundTransportEventId: task.sourceInboxId,
  };
}

function legacyNotificationMessage(
  task: CodingTaskRecord,
  targetKind: "direct" | "group",
): OutboundMessage {
  if (targetKind === "group") {
    const name = task.actorDisplayName.replace(/[\r\n@]/g, " ").trim() || "任务发起人";
    return {
      format: "markdown",
      text: `@${name} 你发起的编程任务已经结束，请查看单聊或联系管理员获取详情。`,
    };
  }
  const summary = task.publicProjection.summary.trim().slice(0, 2_000);
  if (task.status === "waiting") {
    return {
      format: "text",
      text: summary === ""
        ? "你发起的编程任务已暂停，当前需要关注；该任务可恢复继续。"
        : `你发起的编程任务已暂停，当前需要关注。\n\n${summary}\n\n该任务可恢复继续。`,
    };
  }
  if (task.status === "completed") {
    return {
      format: "markdown",
      text: summary === ""
        ? "你发起的编程任务已完成。"
        : `你发起的编程任务已完成。\n\n${summary}`,
    };
  }
  if (task.status === "cancelled") {
    return { format: "text", text: "你发起的编程任务已取消。" };
  }
  return {
    format: "text",
    text: "你发起的编程任务没有顺利完成，需要留意；群内对话仍可继续使用。",
  };
}

function safeError(value: string): string {
  return value.replace(/[\r\n]/g, " ").slice(0, 500);
}

function notificationOperationId(taskId: string, sequence: number): string {
  const bytes = Buffer.from(
    createHash("sha256")
      .update(`${taskId}\0${sequence}`, "utf8")
      .digest()
      .subarray(0, 16),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function pathPolicyFor(
  registry: MachineRootSource,
  workspace: { rootPath: string; displayName: string } | null,
  task: CodingTaskRecord,
  knownSecrets: readonly string[] = [],
): PublicPathPolicy {
  return new PublicPathPolicy({
    roots: workspace === null
      ? []
      : [{ path: workspace.rootPath, displayName: workspace.displayName }],
    systemRoots: machinePathRoots(registry),
    knownSecrets,
    discloseCodePaths: task.agentSnapshot.discloseCodePaths,
    allowedPathLiterals: [],
  });
}

function pathPolicyForTask(
  registry: Registry,
  task: CodingTaskRecord,
  knownSecrets: readonly string[] = [],
): PublicPathPolicy {
  return pathPolicyFor(
    registry,
    registry.getCodingWorkspace(task.codingWorkspaceId),
    task,
    knownSecrets,
  );
}
