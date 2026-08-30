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
import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import { sanitizePublicText } from "../security/public-text.ts";
import type {
  CodingTaskNotificationRecord,
  CodingTaskRecord,
} from "./task-model.ts";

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

export function ensureCodingTaskNotification(
  registry: Registry,
  store: WorkspaceStore,
  task: CodingTaskRecord,
  now: number,
): CodingTaskNotificationRecord {
  if (!isTerminal(task)) throw new Error("coding task notification is not terminal");
  const notification = store.ensureCodingTaskNotification(task.taskId, now);
  registry.ensureCodingNotificationSchedule({
    taskId: task.taskId,
    installationId: task.installationId,
    availableAt: now,
  });
  return notification;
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
  #timer: ReturnType<typeof setInterval> | null = null;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: {
    registry: Registry;
    workspaces: WorkspaceManager;
    channels: NotificationChannelPort;
    workerId: string;
    leaseMs: number;
    maxAttempts: number;
    pollMs?: number;
    now?: () => number;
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
    const schedule = this.#registry.claimCodingNotification(
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (schedule === null) return;
    const installation = this.#registry.getInstallation(schedule.installationId);
    if (installation === null) {
      this.#registry.completeCodingNotification(schedule.taskId, "failed", now);
      return;
    }
    const store = this.#workspaces.open(installation);
    const task = store.getCodingTask(schedule.taskId);
    let notification = store.getCodingTaskNotification(schedule.taskId);
    if (task === null || notification === null || !isTerminal(task)) {
      this.#registry.completeCodingNotification(schedule.taskId, "failed", now);
      return;
    }
    if (notification.state === "delivered" || notification.state === "failed") {
      this.#registry.completeCodingNotification(
        task.taskId,
        notification.state === "delivered" ? "completed" : "failed",
        now,
      );
      return;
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
      const message = notificationMessage(task, notification.targetKind);
      const retained = notificationMessage(task, "direct");
      store.retainAssistantMessage({
        runtimeRunId: `coding-notification:${task.taskId}`,
        actorId: task.agentId,
        actorDisplayName: task.agentSnapshot.displayName,
        text: retained.text,
        recordedAt: now,
        messageType: "coding_result",
      });
      const receipt = await this.#deliver(
        task,
        notification.targetKind,
        message,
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
      syncTaskNotificationState(store, task.taskId, "delivered", now);
    } catch (error) {
      const classification =
        error instanceof ChannelSendError ? error.classification : "transient";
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
        return;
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
        syncTaskNotificationState(store, task.taskId, "failed", now);
      }
    }
  }

  async #deliver(
    task: CodingTaskRecord,
    targetKind: "direct" | "group",
    message: OutboundMessage,
  ): Promise<SendReceipt> {
    const target = notificationTarget(task, targetKind);
    const connection = this.#registry.getConnection(task.connectionId);
    const capabilities = this.#channels.capabilities?.(task.connectionId);
    if (
      targetKind === "direct" &&
      connection?.streamingCardTemplateId !== null &&
      connection?.streamingCardTemplateId !== undefined &&
      capabilities?.streamingMessage === true &&
      capabilities.directSend === true &&
      this.#channels.startStream !== undefined &&
      this.#channels.updateStream !== undefined
    ) {
      const effect = this.#registry.ensureMessageEffect(task.sourceInboxId);
      if (effect.cardState !== "finalized") {
        if (
          effect.cardState !== "delivered" &&
          effect.cardState !== "streaming"
        ) {
          this.#registry.recordCardState(task.sourceInboxId, { status: "creating" });
          await this.#channels.startStream({
            target,
            streamId: effect.outTrackId,
            templateId: connection.streamingCardTemplateId,
            contentKey: connection.streamingCardContentKey,
            content: message.text,
            title: "编程任务结果",
            feedbackEnabled: true,
          });
          this.#registry.recordCardState(task.sourceInboxId, {
            status: "delivered",
            content: message.text,
          });
        }
        const current = this.#registry.ensureMessageEffect(task.sourceInboxId);
        const sequence = current.providerSequence + 1;
        await this.#channels.updateStream({
          connectionId: task.connectionId,
          streamId: current.outTrackId,
          operationId: notificationOperationId(task.taskId, sequence),
          contentKey: connection.streamingCardContentKey,
          content: message.text,
          full: true,
          final: true,
          error: false,
        });
        this.#registry.recordCardState(task.sourceInboxId, {
          status: "finalized",
          providerSequence: sequence,
          content: message.text,
        });
      }
      return { providerMessageId: effect.outTrackId, mode: "proactive" };
    }
    return await this.#channels.send(target, message);
  }
}

function isTerminal(task: CodingTaskRecord): boolean {
  return task.status === "completed" || task.status === "failed" || task.status === "cancelled";
}

function notificationTarget(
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

function notificationMessage(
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
  if (task.status === "completed") {
    const result = sanitizePublicText(task.resultText).trim().slice(0, 2_000);
    return {
      format: "markdown",
      text: result === ""
        ? "你发起的编程任务已完成。"
        : `你发起的编程任务已完成。\n\n${result}`,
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

function syncTaskNotificationState(
  store: WorkspaceStore,
  taskId: string,
  state: CodingTaskRecord["notificationState"],
  now: number,
): void {
  const current = store.getCodingTask(taskId);
  if (current === null || current.notificationState === state) return;
  store.transitionCodingTask({
    taskId,
    expectedRevision: current.revision,
    expectedStatus: current.status,
    nextStatus: current.status,
    updatedAt: now,
    eventType: `notification.${state}`,
    detail: {},
    patch: { notificationState: state },
  });
}

function notificationOperationId(taskId: string, sequence: number): string {
  const bytes = Buffer.from(
    createHash("sha256").update(`${taskId}\0${sequence}`, "utf8").digest().subarray(0, 16),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
