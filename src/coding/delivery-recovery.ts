import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { CodingTaskDelivery } from "./task-attempt-model.ts";
import { codingEventProjector } from "./coding-projection.ts";

export function requestCodingDeliveryRecovery(
  store: WorkspaceStore,
  input: {
    taskId: string;
    attemptId: string;
    stage: "acceptance" | "terminal";
    expectedDeliveryRevision: number;
    actorId: string;
    now: number;
  },
): CodingTaskDelivery {
  if (!Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error("coding delivery recovery time is invalid");
  }
  const attempt = store.getCodingTaskAttempt(input.attemptId);
  if (attempt === null || attempt.taskId !== input.taskId) {
    throw new Error("coding delivery recovery attempt is invalid");
  }
  const delivery = store.listCodingTaskDeliveries(input.attemptId).find((item) =>
    input.stage === "acceptance"
      ? item.kind === "acceptance"
      : item.kind !== "acceptance"
  );
  if (delivery === undefined) {
    throw new Error(`coding ${input.stage} delivery not found`);
  }
  if (delivery.revision !== input.expectedDeliveryRevision) {
    throw new Error("coding delivery revision conflict");
  }
  if (delivery.state !== "dead_letter") {
    throw new Error("only a dead-letter coding delivery can be retried");
  }
  const events = store.domainEvents();
  const aggregate = events.readAggregate("coding_delivery", delivery.deliveryId);
  const commandId =
    `coding-delivery-retry:${delivery.deliveryId}:${delivery.revision}`;
  events.appendCommand({
    commandId,
    correlationId: input.taskId,
    appends: [{
      aggregateType: "coding_delivery",
      aggregateId: delivery.deliveryId,
      expectedSequence: aggregate.length,
      events: [{
        eventId: `${commandId}:event`,
        eventType: "CodingDeliveryRecoveryRequested",
        eventSchemaVersion: 1,
        occurredAt: input.now,
        actor: { kind: "operator", id: input.actorId },
        causationEventId: aggregate.at(-1)?.eventId ?? null,
        payload: {
          deliveryId: delivery.deliveryId,
          attemptId: input.attemptId,
          availableAt: input.now,
          reasonCode: "operator_retry",
          recoveredAt: input.now,
        },
      }],
    }],
    result: {
      deliveryId: delivery.deliveryId,
      expectedDeliveryRevision: delivery.revision,
    },
  }, (appended) => store.projectionRunner().applyInline(
    codingEventProjector,
    appended,
  ));
  return store.getCodingTaskDelivery(delivery.deliveryId)!;
}
