import { persistedCodingStore } from "./historical-workspace.ts";
import type {
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  SendReceipt,
} from "../channels/contracts.ts";
import { ChannelSendError } from "../channels/contracts.ts";
import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { DomainEventActor, NewDomainEvent } from "../events/domain-event.ts";
import { codingEventProjector } from "./coding-projection.ts";
import type { CodingDeliveryRequestV1 } from "./coding-events.ts";
import { renderCodingDeliveryPresentation } from "./delivery-presentation.ts";
import { removeProcessingReaction } from "../dispatch/processing-reaction.ts";
import { formatGenerationMetadata } from "../presentation/generation-metadata.ts";

export interface FinalizedCodingChannelPort {
  health(connectionId: string): ChannelHealth;
  capabilities(connectionId: string): ChannelCapabilities;
  sendFinalized(input: FinalizedSend): Promise<SendReceipt>;
  react?(target: FinalizedSend["target"]): Promise<unknown>;
  removeReaction?(target: FinalizedSend["target"]): Promise<unknown>;
}

export class CodingDeliveryCommandService {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #channels: FinalizedCodingChannelPort;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #maxAttempts: number;

  constructor(options: {
    registry: Registry;
    workspaces: WorkspaceManager;
    channels: FinalizedCodingChannelPort;
    workerId: string;
    leaseMs: number;
    maxAttempts: number;
  }) {
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#channels = options.channels;
    this.#workerId = options.workerId;
    this.#leaseMs = options.leaseMs;
    this.#maxAttempts = options.maxAttempts;
  }

  async tick(now: number): Promise<boolean> {
    for (const scheduled of this.#registry.listCodingDeliverySchedules()) {
      if (await this.deliverNow(scheduled.deliveryId, now)) return true;
    }
    return false;
  }

  async deliverNow(deliveryId: string, now: number): Promise<boolean> {
    const scheduled = this.#registry.getCodingDeliverySchedule(deliveryId);
    if (scheduled === null) return false;
    if (
      !["pending", "retry", "processing"].includes(scheduled.status) ||
      scheduled.availableAt > now ||
      (scheduled.status === "processing" && (scheduled.leaseUntil ?? now) >= now)
    ) return false;
    const installation = this.#registry.getInstallation(scheduled.installationId);
    if (installation === null) return false;
    const store = persistedCodingStore(this.#registry, this.#workspaces, installation.installationId,
      candidate => deliveryRequest(candidate, scheduled.deliveryId) !== null);
    if (store === null) return false;
    const request = deliveryRequest(store, scheduled.deliveryId);
    if (request === null) return false;
    if (request.stage === "terminal" && store.identity().workspaceId === installation.workspaceId) {
      const acceptance = store.getCodingTaskDelivery(
        `${request.attemptId}:delivery:acceptance`,
      );
      if (
        acceptance !== null &&
        acceptance.state !== "delivered" &&
        acceptance.state !== "dead_letter"
      ) return false;
    }
    const claimed = this.#registry.claimCodingDeliveryFor(
      scheduled.deliveryId,
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (claimed === null) return false;
    await this.#deliverClaimed(store, request, claimed.responseId, claimed.attemptCount, now,
      store.identity().workspaceId !== installation.workspaceId);
    return true;
  }

  async #deliverClaimed(
    store: WorkspaceStore,
    request: CodingDeliveryRequestV1,
    responseId: string,
    attemptNumber: number,
    now: number,
    bindingChanged = false,
  ): Promise<void> {
    const attempt = store.getCodingTaskAttempt(request.attemptId);
    const task = attempt === null ? null : store.getLogicalCodingTask(attempt.taskId);
    if (attempt === null || task === null) {
      this.#registry.completeCodingDeliverySchedule(request.deliveryId, "dead_letter", now);
      return;
    }
    const capabilities = this.#channels.capabilities(task.connectionId);
    this.#append(store, {
      commandId: `${request.deliveryId}:delivery-start:${attemptNumber}`,
      correlationId: task.taskId,
      eventType: "CodingDeliveryStarted",
      actor: { kind: "scheduler", id: this.#workerId },
      occurredAt: now,
      payload: {
        deliveryId: request.deliveryId,
        attemptNumber,
        startedAt: now,
        capabilitySnapshot: {
          nativeReply: capabilities.nativeReply,
          finalizedResultCard: capabilities.finalizedResultCard,
          feedbackActions: capabilities.feedbackActions,
          templateRevision: capabilities.templateRevision,
          templateDigest: capabilities.templateDigest,
        },
      },
    });
    try {
      if (bindingChanged) throw new ChannelSendError("permanent", "binding_changed");
      const health = this.#channels.health(task.connectionId);
      if (health.state !== "ready") {
        throw new ChannelSendError("transient", `channel_${health.state}`);
      }
      const result = request.resultId === null
        ? null
        : store.getCodingTaskResult(request.resultId);
      const renderedPresentation = renderCodingDeliveryPresentation({
        request,
        result,
        responseId,
        capabilities,
      });
      const legacyTask = store.getCodingTask(task.taskId);
      const presentation = renderedPresentation.kind === "result_card" &&
          request.terminalStatus === "completed" && result !== null
        ? {
            ...renderedPresentation,
            generationMeta: formatGenerationMetadata({
              modelId: legacyTask?.agentSnapshot.modelId ?? "未知模型",
              startedAt: attempt.startedAt ?? attempt.queuedAt,
              completedAt: attempt.endedAt ?? result.createdAt,
              content: renderedPresentation.body,
            }),
          }
        : renderedPresentation;
      const receipt = await this.#channels.sendFinalized({
        target: {
          connectionId: task.connectionId,
          conversationId: request.targetConversationId,
          conversationKind: task.conversationKind,
          senderId: task.actorId,
          inboundTransportEventId: request.sourceTransportMessageId,
        },
        idempotencyKey: request.providerIdempotencyKey,
        replyToMessageId: request.sourceTransportMessageId,
        presentation,
      });
      if (request.stage === "acceptance") {
        await removeProcessingReaction({
          registry: this.#registry,
          channels: this.#channels,
          inboxId: task.sourceInboxId,
          target: {
            connectionId: task.connectionId,
            conversationId: request.targetConversationId,
            conversationKind: task.conversationKind,
            senderId: task.actorId,
            inboundTransportEventId: request.sourceTransportMessageId,
          },
        });
      }
      this.#append(store, {
        commandId: `${request.deliveryId}:delivery-success:${attemptNumber}`,
        correlationId: task.taskId,
        eventType: "CodingDeliverySucceeded",
        actor: { kind: "provider", id: request.channel },
        occurredAt: now,
        payload: {
          deliveryId: request.deliveryId,
          providerReceipt: receipt.mode,
          providerMessageId: receipt.providerMessageId,
          deliveredAt: now,
        },
      });
      this.#registry.completeCodingDeliverySchedule(request.deliveryId, "completed", now);
    } catch (error) {
      const classification = error instanceof ChannelSendError
        ? error.classification
        : "transient";
      const retry = classification === "transient" && attemptNumber < this.#maxAttempts;
      const retryAt = retry ? now + retryDelay(attemptNumber) : null;
      this.#append(store, {
        commandId: `${request.deliveryId}:delivery-failure:${attemptNumber}`,
        correlationId: task.taskId,
        eventType: "CodingDeliveryFailed",
        actor: { kind: "provider", id: request.channel },
        occurredAt: now,
        payload: {
          deliveryId: request.deliveryId,
          classification,
          reasonCode: bindingChanged ? "binding_changed" : error instanceof ChannelSendError
            ? `channel_${error.classification}`
            : "provider_send_failed",
          retryAt,
          failedAt: now,
        },
      });
      if (retryAt === null) {
        this.#registry.completeCodingDeliverySchedule(request.deliveryId, "dead_letter", now);
      } else {
        this.#registry.retryCodingDeliverySchedule(request.deliveryId, retryAt);
      }
    }
  }

  #append(inputStore: WorkspaceStore, input: {
    commandId: string;
    correlationId: string;
    eventType: "CodingDeliveryStarted" | "CodingDeliverySucceeded" | "CodingDeliveryFailed";
    actor: DomainEventActor;
    occurredAt: number;
    payload: Record<string, unknown>;
  }): void {
    const events = inputStore.domainEvents();
    inputStore.projectionRunner().catchUp(codingEventProjector);
    const aggregate = events.readAggregate("coding_delivery", input.payload.deliveryId as string);
    const newEvent: NewDomainEvent = {
      eventId: `${input.commandId}:event`,
      eventType: input.eventType,
      eventSchemaVersion: 1,
      occurredAt: input.occurredAt,
      actor: input.actor,
      causationEventId: aggregate.at(-1)?.eventId ?? null,
      payload: input.payload,
    };
    events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [{
        aggregateType: "coding_delivery",
        aggregateId: input.payload.deliveryId as string,
        expectedSequence: aggregate.length,
        events: [newEvent],
      }],
      result: { deliveryId: input.payload.deliveryId },
    }, (appended) => inputStore.projectionRunner().applyInline(
      codingEventProjector,
      appended,
    ));
  }
}

function deliveryRequest(
  store: WorkspaceStore,
  deliveryId: string,
): CodingDeliveryRequestV1 | null {
  const requested = store.domainEvents().readAggregate("coding_delivery", deliveryId)
    .find((event) =>
      event.eventType === "AcceptanceDeliveryRequested" ||
      event.eventType === "TerminalDeliveryRequested"
    );
  const payload = requested?.payload as { delivery?: CodingDeliveryRequestV1 } | undefined;
  return payload?.delivery ?? null;
}

function retryDelay(attemptNumber: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, attemptNumber - 1));
}
