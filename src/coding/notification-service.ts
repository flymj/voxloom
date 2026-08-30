import { createHash } from "node:crypto";

import {
  ChannelSendError,
  type ChannelHealth,
  type MessageTarget,
  type SendReceipt,
  type StreamStart,
  type StreamUpdate,
} from "../channels/contracts.ts";
import type { OutboundMessage } from "../domain.ts";
import type {
  CodingTaskMessageScheduleRecord,
  Registry,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type {
  CodingTaskMessageEffect,
  CodingTaskMessageKind,
  CodingTaskNotificationRecord,
  CodingTaskRecord,
} from "./task-model.ts";
import {
  DEFAULT_PUBLIC_PATH_POLICY,
  PublicPathPolicy,
} from "../presentation/public-path-policy.ts";

const DEFAULT_POLL_MS = 250;

export interface NotificationChannelPort {
  health(connectionId: string): ChannelHealth;
  send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt>;
  capabilities?(connectionId: string): {
    streamingMessage: boolean;
    directSend: boolean;
  };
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
  const effects = kinds.map((kind) => {
    const effect = store.getCodingTaskMessageEffect(task.taskId, kind) ??
      store.createCodingTaskMessageEffect({
        taskId: task.taskId,
        kind,
        state: "pending",
        attemptCount: 0,
        content: DEFAULT_PUBLIC_PATH_POLICY.sanitize(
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
    const protocol2First = this.#preferProtocol2;
    this.#preferProtocol2 = !this.#preferProtocol2;
    if (protocol2First) {
      if (await this.#tickProtocol2(now)) return;
      await this.#tickLegacy(now);
      return;
    }
    if (await this.#tickLegacy(now)) return;
    await this.#tickProtocol2(now);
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
    const store = this.#workspaces.open(installation);
    const task = store.getCodingTask(schedule.taskId);
    let notification = store.getCodingTaskNotification(schedule.taskId);
    if (task === null || notification === null || !isReportable(task)) {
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
      task.messageProtocolVersion === 1 &&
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
        classification === "permanent" &&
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
          now + retryDelay(schedule.attemptCount),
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
  const store = workspaces.open(installation);
  const task = store.getCodingTask(schedule.taskId);
  let effect = store.getCodingTaskMessageEffect(schedule.taskId, schedule.kind);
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
        now + retryDelay(schedule.attemptCount),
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

async function deliverTaskMessage(
  registry: Registry,
  channels: NotificationChannelPort,
  task: CodingTaskRecord,
  kind: CodingTaskMessageKind,
  message: OutboundMessage,
): Promise<SendReceipt> {
  const target = messageEffectTarget(task, kind);
  const connection = registry.getConnection(task.connectionId);
  const capabilities = channels.capabilities?.(task.connectionId);
  if (
    kind === "completion_direct" &&
    task.executionMode === "background" &&
    connection?.streamingCardTemplateId !== null &&
    connection?.streamingCardTemplateId !== undefined &&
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
        templateId: connection.streamingCardTemplateId,
        contentKey: connection.streamingCardContentKey,
        content: message.text,
        title: "编程任务结果",
        feedbackEnabled: true,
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

function isTerminal(task: CodingTaskRecord): boolean {
  return task.status === "completed" || task.status === "failed" || task.status === "cancelled";
}

function isReportable(task: CodingTaskRecord): boolean {
  return isTerminal(task) || task.status === "waiting" || task.status === "partial";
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
    inboundTransportEventId: task.sourceInboxId,
    addressing: "conversation",
  };
}

function groupCompletionContent(task: CodingTaskRecord): string {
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
    : task.status === "partial"
    ? "已部分完成，需要关注"
    : "未顺利完成";
  const summary = task.publicProjection.summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "")
    ?.slice(0, 300) ?? "请查看单聊中的详细结果。";
  const resumable = task.publicProjection.resumable ? "\n\n该任务可恢复继续。" : "";
  return `${name} 发起的编程任务${status}。\n\n${summary}${resumable}`;
}

function directCompletionContent(task: CodingTaskRecord): string {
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
  if (task.status === "partial") {
    return summary === ""
      ? "你发起的编程任务已部分完成，当前需要关注；该任务可恢复继续。"
      : `你发起的编程任务已部分完成，当前需要关注。\n\n${summary}\n\n该任务可恢复继续。`;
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
  if (task.status === "waiting" || task.status === "partial") {
    const status = task.status === "waiting" ? "已暂停" : "已部分完成";
    return {
      format: "text",
      text: summary === ""
        ? `你发起的编程任务${status}，当前需要关注；该任务可恢复继续。`
        : `你发起的编程任务${status}，当前需要关注。\n\n${summary}\n\n该任务可恢复继续。`,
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

function retryDelay(attemptCount: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, attemptCount - 1));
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

function pathPolicyForTask(
  registry: Registry,
  task: CodingTaskRecord,
  knownSecrets: readonly string[] = [],
): PublicPathPolicy {
  const workspace = registry.getCodingWorkspace(task.codingWorkspaceId);
  return workspace === null
    ? new PublicPathPolicy({ knownSecrets })
    : new PublicPathPolicy({
        roots: [{ path: workspace.rootPath, displayName: workspace.displayName }],
        knownSecrets,
      });
}
