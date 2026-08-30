import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { AggregateAppend, NewDomainEvent } from "../events/domain-event.ts";
import type { CodingChannel, CodingTaskAdmittedV1 } from "./coding-events.ts";
import type { CodingTaskAttempt } from "./task-attempt-model.ts";
import { sha256Text } from "./canonical-digest.ts";

export interface CodingContinuationRepairResult {
  attemptId: string;
  commandId: string;
  migrationGaps: string[];
}

export interface CodingDeliveryScheduleRepairRegistry {
  listCodingDeliverySchedules(): Array<{
    deliveryId: string;
    attemptId: string;
    installationId: string;
    status: string;
  }>;
}

export interface CodingDeliveryScheduleRepairResult {
  deliveryId: string;
  attemptId: string;
  commandId: string;
  reasonCode: "projection_registry_divergence";
}

function event(
  eventId: string,
  eventType: string,
  occurredAt: number,
  causationEventId: string | null,
  payload: unknown,
): NewDomainEvent {
  return {
    eventId,
    eventType,
    eventSchemaVersion: 1,
    occurredAt,
    actor: { kind: "operator", id: "coding-projection-repair" },
    causationEventId,
    payload,
  };
}

function creationState(attempt: CodingTaskAttempt): CodingTaskAttempt {
  if (
    attempt.resultId !== null ||
    attempt.waitingPromptId !== null ||
    attempt.status === "completed" ||
    attempt.status === "failed" ||
    attempt.status === "cancelled" ||
    attempt.status === "waiting_user"
  ) {
    throw new Error(
      `projection-only coding attempt ${attempt.attemptId} cannot be safely repaired`,
    );
  }
  return {
    ...attempt,
    status: "queued",
    currentRunId: null,
    resultId: null,
    waitingPromptId: null,
    revision: 1,
    startedAt: null,
    endedAt: null,
    updatedAt: attempt.queuedAt,
  };
}

export function repairProjectionOnlyCodingContinuations(
  store: WorkspaceStore,
  channel: CodingChannel,
): CodingContinuationRepairResult[] {
  const repaired: CodingContinuationRepairResult[] = [];
  for (const task of store.listLogicalCodingTasks()) {
    const taskEvents = store.domainEvents().readAggregate("coding_task", task.taskId);
    const admitted = taskEvents.find((item) => item.eventType === "CodingTaskAdmitted");
    if (admitted === undefined) continue;
    const admittedPayload = admitted.payload as CodingTaskAdmittedV1;
    for (const projectedAttempt of store.listCodingTaskAttempts(task.taskId)) {
      const attemptEvents = store.domainEvents().readAggregate(
        "coding_attempt",
        projectedAttempt.attemptId,
      );
      if (attemptEvents.some((item) => item.eventType === "CodingAttemptCreated")) {
        continue;
      }
      const permission = store.getCodingPermissionSnapshot(
        projectedAttempt.permissionSnapshotId,
      );
      const spec = store.getCodingTaskSpec(projectedAttempt.taskSpecId);
      const initialInput = store.listCodingAttemptInputs(projectedAttempt.attemptId)
        .find((item) => item.kind === "initial");
      if (permission === null || spec === null || initialInput === undefined) {
        throw new Error(
          `projection-only coding attempt ${projectedAttempt.attemptId} has no frozen authority`,
        );
      }
      const attempt = creationState(projectedAttempt);
      const commandId = `coding-repair-continuation:${attempt.attemptId}`;
      const createdEventId = `${commandId}:attempt-created`;
      const queuedEventId = `${commandId}:attempt-queued`;
      const migrationGaps = [
        "attempt_creation_event_recorded_after_execution_observations",
        "pre_repair_delivery_attempt_history_unavailable",
      ];
      const appends: AggregateAppend[] = [{
            aggregateType: "coding_attempt",
            aggregateId: attempt.attemptId,
            expectedSequence: attemptEvents.length,
            events: [
              event(
                createdEventId,
                "CodingAttemptCreated",
                attempt.queuedAt,
                attemptEvents.at(-1)?.eventId ?? admitted.eventId,
                {
                  attempt,
                  permissionSnapshot: permission,
                  taskSpec: spec,
                  initialInput,
                  references: store.listCodingTaskReferences(attempt.attemptId),
                  migrationGaps,
                },
              ),
              event(
                queuedEventId,
                "CodingAttemptQueued",
                attempt.queuedAt,
                createdEventId,
                { attemptId: attempt.attemptId, availableAt: attempt.queuedAt },
              ),
            ],
          }];
      const acceptance = store.getCodingTaskDelivery(
        `${attempt.attemptId}:delivery:acceptance`,
      );
      if (acceptance !== null) {
        const deliveryEvents = store.domainEvents().readAggregate(
          "coding_delivery",
          acceptance.deliveryId,
        );
        if (
          !deliveryEvents.some((item) =>
            item.eventType === "AcceptanceDeliveryRequested"
          )
        ) {
          const content = acceptance.content.trim() || "收到，任务已受理。";
          appends.push({
            aggregateType: "coding_delivery",
            aggregateId: acceptance.deliveryId,
            expectedSequence: deliveryEvents.length,
            events: [event(
              `${commandId}:acceptance-delivery-requested`,
              "AcceptanceDeliveryRequested",
              acceptance.createdAt,
              createdEventId,
              {
                delivery: {
                  deliveryId: acceptance.deliveryId,
                  attemptId: attempt.attemptId,
                  resultId: null,
                  terminalStatus: null,
                  stage: "acceptance",
                  channel,
                  targetConversationId: task.conversationId,
                  sourceTransportMessageId: admittedPayload.sourceTransportMessageId,
                  providerIdempotencyKey: acceptance.deliveryId,
                  presentation: { kind: "text", text: content, format: "text" },
                  contentDigest: sha256Text(content),
                  createdAt: acceptance.createdAt,
                },
              },
            )],
          });
        }
      }
      store.domainEvents().appendCommand({
        commandId,
        correlationId: task.taskId,
        appends,
        result: { attemptId: attempt.attemptId, migrationGaps },
      });
      repaired.push({ attemptId: attempt.attemptId, commandId, migrationGaps });
    }
  }
  return repaired;
}

export function repairProjectionOnlyCodingDeliverySchedules(
  store: WorkspaceStore,
  registry: CodingDeliveryScheduleRepairRegistry,
  installationId: string,
  now: number,
): CodingDeliveryScheduleRepairResult[] {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("coding delivery repair time is invalid");
  }
  const repaired: CodingDeliveryScheduleRepairResult[] = [];
  for (const schedule of registry.listCodingDeliverySchedules()) {
    if (
      schedule.installationId !== installationId ||
      schedule.status !== "dead_letter"
    ) {
      continue;
    }
    const delivery = store.getCodingTaskDelivery(schedule.deliveryId);
    if (
      delivery === null ||
      delivery.attemptId !== schedule.attemptId ||
      delivery.state !== "pending"
    ) {
      continue;
    }
    const deliveryEvents = store.domainEvents().readAggregate(
      "coding_delivery",
      delivery.deliveryId,
    );
    if (
      deliveryEvents.some((item) =>
        item.eventType === "CodingDeliveryRecoveryRequested"
      )
    ) {
      continue;
    }
    const attempt = store.getCodingTaskAttempt(delivery.attemptId);
    if (attempt === null) {
      throw new Error(`coding delivery ${delivery.deliveryId} has no attempt`);
    }
    const commandId = `coding-repair-delivery:${delivery.deliveryId}`;
    const reasonCode = "projection_registry_divergence" as const;
    store.domainEvents().appendCommand({
      commandId,
      correlationId: attempt.taskId,
      appends: [{
        aggregateType: "coding_delivery",
        aggregateId: delivery.deliveryId,
        expectedSequence: deliveryEvents.length,
        events: [event(
          `${commandId}:recovery-requested`,
          "CodingDeliveryRecoveryRequested",
          now,
          deliveryEvents.at(-1)?.eventId ?? null,
          {
            deliveryId: delivery.deliveryId,
            attemptId: delivery.attemptId,
            availableAt: now,
            reasonCode,
            recoveredAt: now,
          },
        )],
      }],
      result: { deliveryId: delivery.deliveryId, reasonCode },
    });
    repaired.push({
      deliveryId: delivery.deliveryId,
      attemptId: delivery.attemptId,
      commandId,
      reasonCode,
    });
  }
  return repaired;
}
