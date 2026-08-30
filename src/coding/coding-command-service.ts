import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type {
  AppendCommandResult,
  DomainEventActor,
  NewDomainEvent,
} from "../events/domain-event.ts";
import type {
  CodingAttemptInput,
  CodingPermissionSnapshot,
  CodingTaskAttempt,
  CodingTaskReference,
  CodingTaskSpec,
  LogicalCodingTask,
} from "./task-attempt-model.ts";
import type { CodingDeliveryRequestV1 } from "./coding-events.ts";
import { codingEventProjector } from "./coding-projection.ts";
import {
  inspectContinuationAnchor,
  inspectWaitingPromptAnchor,
  verifyContinuationAnchor,
  verifyWaitingPromptAnchor,
} from "./task-lineage.ts";
import { sha256Text } from "./canonical-digest.ts";

export interface AdmitCodingTaskCommand {
  commandId: string;
  correlationId: string;
  actor: DomainEventActor;
  task: LogicalCodingTask;
  sourceTransportMessageId: string;
  sourceMessageDigest: string;
  attempt: CodingTaskAttempt;
  permissionSnapshot: CodingPermissionSnapshot;
  taskSpec: CodingTaskSpec;
  initialInput: CodingAttemptInput;
  references: CodingTaskReference[];
  acceptanceDelivery: CodingDeliveryRequestV1;
  availableAt: number;
}

export interface AdmitCodingTaskResult {
  taskId: string;
  attemptId: string;
  acceptanceDeliveryId: string;
}

export interface CreateCodingContinuationCommand {
  commandId: string;
  correlationId: string;
  actor: DomainEventActor;
  anchor: string;
  attempt: CodingTaskAttempt;
  permissionSnapshot: CodingPermissionSnapshot;
  taskSpec: CodingTaskSpec;
  initialInput: CodingAttemptInput;
  references: CodingTaskReference[];
  acceptanceDelivery: CodingDeliveryRequestV1;
  availableAt: number;
}

export interface ResumeCodingWaitingAttemptCommand {
  commandId: string;
  correlationId: string;
  actor: DomainEventActor;
  anchor: string;
  input: CodingAttemptInput;
  availableAt: number;
}

function event(
  eventId: string,
  eventType: string,
  occurredAt: number,
  actor: DomainEventActor,
  causationEventId: string | null,
  payload: unknown,
): NewDomainEvent {
  return {
    eventId,
    eventType,
    eventSchemaVersion: 1,
    occurredAt,
    actor,
    causationEventId,
    payload,
  };
}

export class CodingCommandService {
  constructor(private readonly store: WorkspaceStore) {}

  admit(
    input: AdmitCodingTaskCommand,
  ): AppendCommandResult<AdmitCodingTaskResult> {
    const admittedEventId = `${input.commandId}:task-admitted`;
    const attemptCreatedEventId = `${input.commandId}:attempt-created`;
    const attemptQueuedEventId = `${input.commandId}:attempt-queued`;
    const acceptanceRequestedEventId =
      `${input.commandId}:acceptance-delivery-requested`;
    const result: AdmitCodingTaskResult = {
      taskId: input.task.taskId,
      attemptId: input.attempt.attemptId,
      acceptanceDeliveryId: input.acceptanceDelivery.deliveryId,
    };
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    return events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [
        {
          aggregateType: "coding_task",
          aggregateId: input.task.taskId,
          expectedSequence: 0,
          events: [event(
            admittedEventId,
            "CodingTaskAdmitted",
            input.task.createdAt,
            input.actor,
            null,
            {
              task: input.task,
              protocolVersion: 3,
              sourceTransportMessageId: input.sourceTransportMessageId,
              sourceMessageDigest: input.sourceMessageDigest,
            },
          )],
        },
        {
          aggregateType: "coding_attempt",
          aggregateId: input.attempt.attemptId,
          expectedSequence: 0,
          events: [
            event(
              attemptCreatedEventId,
              "CodingAttemptCreated",
              input.attempt.queuedAt,
              input.actor,
              admittedEventId,
              {
                attempt: input.attempt,
                permissionSnapshot: input.permissionSnapshot,
                taskSpec: input.taskSpec,
                initialInput: input.initialInput,
                references: input.references,
              },
            ),
            event(
              attemptQueuedEventId,
              "CodingAttemptQueued",
              input.availableAt,
              input.actor,
              attemptCreatedEventId,
              {
                attemptId: input.attempt.attemptId,
                availableAt: input.availableAt,
              },
            ),
          ],
        },
        {
          aggregateType: "coding_delivery",
          aggregateId: input.acceptanceDelivery.deliveryId,
          expectedSequence: 0,
          events: [event(
            acceptanceRequestedEventId,
            "AcceptanceDeliveryRequested",
            input.acceptanceDelivery.createdAt,
            input.actor,
            attemptCreatedEventId,
            { delivery: input.acceptanceDelivery },
          )],
        },
      ],
      result,
    }, (appended) => runner.applyInline(codingEventProjector, appended));
  }

  createContinuation(
    input: CreateCodingContinuationCommand,
  ): AppendCommandResult<AdmitCodingTaskResult> {
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    if (events.readCommand(input.commandId).length === 0) {
      const anchor = inspectContinuationAnchor(input.anchor);
      const predecessor = this.store.getCodingTaskAttempt(anchor.attemptId);
      const task = predecessor === null
        ? null
        : this.store.getLogicalCodingTask(predecessor.taskId);
      const permission = predecessor === null
        ? null
        : this.store.getCodingPermissionSnapshot(predecessor.permissionSnapshotId);
      if (predecessor === null || task === null || permission === null) {
        throw new Error("continuation anchor target is unavailable");
      }
      verifyContinuationAnchor(input.anchor, permission.snapshotDigest);
      if (
        anchor.taskId !== task.taskId ||
        anchor.expectedAttemptRevision !== predecessor.revision ||
        task.latestAttemptId !== predecessor.attemptId ||
        !["completed", "failed", "cancelled"].includes(predecessor.status)
      ) {
        throw new Error("continuation anchor is not the latest terminal attempt");
      }
      if (
        input.attempt.taskId !== task.taskId ||
        input.attempt.continuesAttemptId !== predecessor.attemptId ||
        input.attempt.attemptNumber !== predecessor.attemptNumber + 1 ||
        input.attempt.status !== "queued" ||
        input.permissionSnapshot.attemptId !== input.attempt.attemptId ||
        input.permissionSnapshot.permissionSnapshotId !==
          input.attempt.permissionSnapshotId ||
        input.permissionSnapshot.authorizedBy !== input.actor.id ||
        input.taskSpec.attemptId !== input.attempt.attemptId ||
        input.taskSpec.permissionSnapshot.snapshotDigest !==
          input.permissionSnapshot.snapshotDigest ||
        input.initialInput.attemptId !== input.attempt.attemptId ||
        input.acceptanceDelivery.attemptId !== input.attempt.attemptId
      ) {
        throw new Error("coding continuation does not create a fresh authorized attempt");
      }
      if (
        predecessor.resultId !== null &&
        !input.references.some((reference) =>
          reference.resultId === predecessor.resultId
        )
      ) {
        throw new Error("coding continuation omits its predecessor result reference");
      }
    }
    const predecessor = inspectContinuationAnchor(input.anchor);
    const predecessorEvents = events.readAggregate(
      "coding_attempt",
      predecessor.attemptId,
    );
    const causationEventId = predecessorEvents.at(-1)?.eventId ?? null;
    const attemptCreatedEventId = `${input.commandId}:attempt-created`;
    const result: AdmitCodingTaskResult = {
      taskId: input.attempt.taskId,
      attemptId: input.attempt.attemptId,
      acceptanceDeliveryId: input.acceptanceDelivery.deliveryId,
    };
    return events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [
        {
          aggregateType: "coding_attempt",
          aggregateId: input.attempt.attemptId,
          expectedSequence: 0,
          events: [
            event(
              attemptCreatedEventId,
              "CodingAttemptCreated",
              input.attempt.queuedAt,
              input.actor,
              causationEventId,
              {
                attempt: input.attempt,
                permissionSnapshot: input.permissionSnapshot,
                taskSpec: input.taskSpec,
                initialInput: input.initialInput,
                references: input.references,
              },
            ),
            event(
              `${input.commandId}:attempt-queued`,
              "CodingAttemptQueued",
              input.availableAt,
              input.actor,
              attemptCreatedEventId,
              { attemptId: input.attempt.attemptId, availableAt: input.availableAt },
            ),
          ],
        },
        {
          aggregateType: "coding_delivery",
          aggregateId: input.acceptanceDelivery.deliveryId,
          expectedSequence: 0,
          events: [event(
            `${input.commandId}:acceptance-delivery-requested`,
            "AcceptanceDeliveryRequested",
            input.acceptanceDelivery.createdAt,
            input.actor,
            attemptCreatedEventId,
            { delivery: input.acceptanceDelivery },
          )],
        },
      ],
      result,
    }, (appended) => runner.applyInline(codingEventProjector, appended));
  }

  resumeWaitingAttempt(
    input: ResumeCodingWaitingAttemptCommand,
  ): AppendCommandResult<{ attemptId: string }> {
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    const anchor = inspectWaitingPromptAnchor(input.anchor);
    const existingCommandEvents = events.readCommand(input.commandId);
    const attemptEvents = events.readAggregate("coding_attempt", anchor.attemptId);
    if (existingCommandEvents.length === 0) {
      const attempt = this.store.getCodingTaskAttempt(anchor.attemptId);
      const permission = attempt === null
        ? null
        : this.store.getCodingPermissionSnapshot(attempt.permissionSnapshotId);
      const prompt = this.store.getCodingWaitingPrompt(anchor.waitingPromptId);
      if (attempt === null || permission === null || prompt === null) {
        throw new Error("waiting prompt anchor target is unavailable");
      }
      verifyWaitingPromptAnchor(input.anchor, permission.snapshotDigest);
      if (
        attempt.status !== "waiting_user" ||
        attempt.revision !== anchor.expectedAttemptRevision ||
        prompt.state !== "active" ||
        prompt.attemptId !== attempt.attemptId ||
        prompt.expectedAttemptRevision !== anchor.expectedAttemptRevision ||
        prompt.expiresAt < input.availableAt ||
        (permission.expiresAt !== null && permission.expiresAt < input.availableAt)
      ) {
        throw new Error("waiting prompt anchor is not active");
      }
      const expectedOrdinal =
        this.store.listCodingAttemptInputs(attempt.attemptId).length + 1;
      if (
        input.input.attemptId !== attempt.attemptId ||
        input.input.kind !== "waiting_reply" ||
        input.input.waitingPromptId !== prompt.waitingPromptId ||
        input.input.ordinal !== expectedOrdinal ||
        input.input.contentDigest !== sha256Text(input.input.content)
      ) {
        throw new Error("coding waiting reply input is invalid");
      }
    }
    const replyAcceptedEventId = `${input.commandId}:waiting-reply-accepted`;
    return events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: anchor.attemptId,
        expectedSequence: existingCommandEvents.length === 0
          ? attemptEvents.length
          : existingCommandEvents[0]!.aggregateSequence - 1,
        events: [
          event(
            replyAcceptedEventId,
            "CodingWaitingReplyAccepted",
            input.availableAt,
            input.actor,
            existingCommandEvents.length === 0
              ? attemptEvents.at(-1)?.eventId ?? null
              : existingCommandEvents[0]!.causationEventId,
            {
              attemptId: anchor.attemptId,
              waitingPromptId: anchor.waitingPromptId,
              expectedAttemptRevision: anchor.expectedAttemptRevision,
              input: input.input,
              answeredAt: input.availableAt,
            },
          ),
          event(
            `${input.commandId}:attempt-queued`,
            "CodingAttemptQueued",
            input.availableAt,
            input.actor,
            replyAcceptedEventId,
            { attemptId: anchor.attemptId, availableAt: input.availableAt },
          ),
        ],
      }],
      result: { attemptId: anchor.attemptId },
    }, (appended) => runner.applyInline(codingEventProjector, appended));
  }
}
