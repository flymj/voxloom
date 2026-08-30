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
  CodingExecutionRun,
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
import {
  createCodingTaskResult,
  resultId,
} from "./task-attempt-model.ts";
import type { CodingTerminalDecision } from "./aerie-result-mapper.ts";

export interface StartCodingRunCommand {
  commandId: string;
  correlationId: string;
  actor: DomainEventActor;
  run: CodingExecutionRun;
}

export interface ObserveCodingTerminalCommand {
  commandId: string;
  correlationId: string;
  actor: DomainEventActor;
  attemptId: string;
  runId: string;
  status: CodingExecutionRun["status"];
  terminalDigest: string;
  observedAt: number;
}

export interface SettleCodingAttemptCommand {
  commandId: string;
  correlationId: string;
  actor: DomainEventActor;
  attemptId: string;
  decision: CodingTerminalDecision;
  endedAt: number;
  waitingExpiresAt: number;
}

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

export interface ApproveCodingActivationResendCommand {
  commandId: string;
  correlationId: string;
  actor: DomainEventActor;
  attemptId: string;
  waitingPromptId: string;
  expectedAttemptRevision: number;
  approvedSourceRunId: string;
  authorityDigest: string;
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

  approveActivationResend(
    input: ApproveCodingActivationResendCommand,
  ): AppendCommandResult<{ attemptId: string; authorityDigest: string }> {
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    const existingCommandEvents = events.readCommand(input.commandId);
    const attemptEvents = events.readAggregate("coding_attempt", input.attemptId);
    if (existingCommandEvents.length === 0) {
      const attempt = this.store.getCodingTaskAttempt(input.attemptId);
      const permission = attempt === null
        ? null
        : this.store.getCodingPermissionSnapshot(attempt.permissionSnapshotId);
      const prompt = this.store.getCodingWaitingPrompt(input.waitingPromptId);
      const run = attempt?.currentRunId === null || attempt?.currentRunId === undefined
        ? null
        : this.store.getCodingExecutionRun(attempt.currentRunId);
      if (
        input.actor.kind !== "operator" ||
        attempt === null ||
        permission === null ||
        prompt === null ||
        run === null ||
        attempt.status !== "waiting_user" ||
        attempt.revision !== input.expectedAttemptRevision ||
        attempt.waitingPromptId !== input.waitingPromptId ||
        prompt.attemptId !== attempt.attemptId ||
        prompt.state !== "active" ||
        prompt.expectedAttemptRevision !== input.expectedAttemptRevision ||
        prompt.expiresAt < input.availableAt ||
        (permission.expiresAt !== null && permission.expiresAt < input.availableAt) ||
        permission.snapshotDigest !== input.authorityDigest ||
        run.status !== "waiting_input" ||
        run.runtimeRunId !== input.approvedSourceRunId ||
        run.authorityDigest !== input.authorityDigest
      ) {
        throw new Error("activation resend approval does not match frozen authority");
      }
    }
    const approvedEventId = `${input.commandId}:activation-resend-approved`;
    const result = {
      attemptId: input.attemptId,
      authorityDigest: input.authorityDigest,
    };
    return events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: input.attemptId,
        expectedSequence: existingCommandEvents.length === 0
          ? attemptEvents.length
          : existingCommandEvents[0]!.aggregateSequence - 1,
        events: [
          event(
            approvedEventId,
            "CodingActivationResendApproved",
            input.availableAt,
            input.actor,
            existingCommandEvents.length === 0
              ? attemptEvents.at(-1)?.eventId ?? null
              : existingCommandEvents[0]!.causationEventId,
            {
              attemptId: input.attemptId,
              waitingPromptId: input.waitingPromptId,
              expectedAttemptRevision: input.expectedAttemptRevision,
              approvedSourceRunId: input.approvedSourceRunId,
              authorityDigest: input.authorityDigest,
              approvedAt: input.availableAt,
            },
          ),
          event(
            `${input.commandId}:attempt-queued`,
            "CodingAttemptQueued",
            input.availableAt,
            input.actor,
            approvedEventId,
            { attemptId: input.attemptId, availableAt: input.availableAt },
          ),
        ],
      }],
      result,
    }, (appended) => runner.applyInline(codingEventProjector, appended));
  }

  startRun(
    input: StartCodingRunCommand,
  ): AppendCommandResult<{ runId: string }> {
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    const existingCommandEvents = events.readCommand(input.commandId);
    const replaying = existingCommandEvents.length > 0;
    const attempt = this.store.getCodingTaskAttempt(input.run.attemptId);
    const permission = attempt === null
      ? null
      : this.store.getCodingPermissionSnapshot(attempt.permissionSnapshotId);
    if (
      attempt === null ||
      permission === null ||
      (!replaying && attempt.status !== "queued") ||
      input.run.status !== "running" ||
      input.run.authorityDigest !== permission.snapshotDigest
    ) {
      throw new Error("coding Run start does not match the queued attempt authority");
    }
    const aggregate = events.readAggregate("coding_attempt", attempt.attemptId);
    const existingEvent = existingCommandEvents.find((item) =>
      item.aggregateType === "coding_attempt"
    );
    const eventId = `${input.commandId}:run-started`;
    return events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: attempt.attemptId,
        expectedSequence: replaying
          ? (existingEvent?.aggregateSequence ?? 1) - 1
          : aggregate.length,
        events: [event(
          eventId,
          "CodingRunStarted",
          input.run.createdAt,
          input.actor,
          replaying ? existingEvent?.causationEventId ?? null : aggregate.at(-1)?.eventId ?? null,
          { run: input.run },
        )],
      }],
      result: { runId: input.run.runId },
    }, (appended) => runner.applyInline(codingEventProjector, appended));
  }

  observeTerminal(
    input: ObserveCodingTerminalCommand,
  ): AppendCommandResult<{ runId: string }> {
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    const existingCommandEvents = events.readCommand(input.commandId);
    const replaying = existingCommandEvents.length > 0;
    const run = this.store.getCodingExecutionRun(input.runId);
    if (
      run === null ||
      run.attemptId !== input.attemptId ||
      (!replaying && run.status !== "running") ||
      input.status === "queued" ||
      input.status === "running"
    ) {
      throw new Error("coding terminal observation has no running Run");
    }
    const aggregate = events.readAggregate("coding_attempt", input.attemptId);
    const existingEvent = existingCommandEvents.find((item) =>
      item.aggregateType === "coding_attempt"
    );
    const eventId = `${input.commandId}:terminal-observed`;
    return events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: input.attemptId,
        expectedSequence: replaying
          ? (existingEvent?.aggregateSequence ?? 1) - 1
          : aggregate.length,
        events: [event(
          eventId,
          "CodingRunTerminalObserved",
          input.observedAt,
          input.actor,
          replaying ? existingEvent?.causationEventId ?? null : aggregate.at(-1)?.eventId ?? null,
          {
            attemptId: input.attemptId,
            runId: input.runId,
            status: input.status,
            terminalContentId: `terminal:${input.terminalDigest}`,
            terminalDigest: input.terminalDigest,
            observedAt: input.observedAt,
          },
        )],
      }],
      result: { runId: input.runId },
    }, (appended) => runner.applyInline(codingEventProjector, appended));
  }

  settleAttempt(
    input: SettleCodingAttemptCommand,
  ): AppendCommandResult<{
    attemptId: string;
    resultId: string | null;
    deliveryId: string;
  }> {
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    const existingCommandEvents = events.readCommand(input.commandId);
    const replaying = existingCommandEvents.length > 0;
    const attempt = this.store.getCodingTaskAttempt(input.attemptId);
    const maySettleWithoutRun = attempt?.status === "queued" &&
      (input.decision.lifecycle === "failed" || input.decision.lifecycle === "cancelled");
    if (
      attempt === null ||
      (!replaying && attempt.status !== "running" && !maySettleWithoutRun)
    ) {
      throw new Error("coding attempt is not running at settlement");
    }
    const aggregate = events.readAggregate("coding_attempt", input.attemptId);
    const terminalObservation = [...aggregate].reverse().find((item) =>
      item.eventType === "CodingRunTerminalObserved" &&
      String((item.payload as { runId?: unknown }).runId ?? "") ===
        (attempt.currentRunId ?? "")
    );
    const firstExistingAttemptEvent = existingCommandEvents.find((item) =>
      item.aggregateType === "coding_attempt"
    );
    const causationEventId = replaying
      ? firstExistingAttemptEvent?.causationEventId ?? null
      : maySettleWithoutRun
      ? aggregate.at(-1)?.eventId ?? null
      : terminalObservation?.eventId ?? null;
    if (
      !replaying &&
      !maySettleWithoutRun &&
      terminalObservation === undefined
    ) {
      throw new Error("coding attempt has no terminal Run observation");
    }
    const acceptanceId = `${input.attemptId}:delivery:acceptance`;
    const acceptanceEvent = events.readAggregate("coding_delivery", acceptanceId)
      .find((item) => item.eventType === "AcceptanceDeliveryRequested");
    const acceptance = acceptanceEvent?.payload as {
      delivery?: CodingDeliveryRequestV1;
    } | undefined;
    if (acceptance?.delivery === undefined) {
      throw new Error("coding attempt has no acceptance delivery anchor");
    }

    const settlementEvents: NewDomainEvent[] = [];
    let publishedResultId: string | null = null;
    let lifecycleEventId: string;
    if (input.decision.lifecycle === "completed") {
      const result = createCodingTaskResult({
        resultId: resultId(input.attemptId),
        attemptId: input.attemptId,
        draft: input.decision.result,
        createdAt: input.endedAt,
      });
      publishedResultId = result.resultId;
      const resultEventId = `${input.commandId}:result-published`;
      settlementEvents.push(event(
        resultEventId,
        "CodingResultPublished",
        input.endedAt,
        input.actor,
        causationEventId,
        { result },
      ));
      lifecycleEventId = `${input.commandId}:attempt-completed`;
      settlementEvents.push(event(
        lifecycleEventId,
        "CodingAttemptCompleted",
        input.endedAt,
        input.actor,
        resultEventId,
        { attemptId: input.attemptId, endedAt: input.endedAt, reasonCode: "completed" },
      ));
    } else if (input.decision.lifecycle === "waiting_user") {
      lifecycleEventId = `${input.commandId}:attempt-waiting`;
      settlementEvents.push(event(
        lifecycleEventId,
        "CodingAttemptWaitingForUser",
        input.endedAt,
        input.actor,
        causationEventId,
        {
          attemptId: input.attemptId,
          waitingPrompt: {
            waitingPromptId: `${input.attemptId}:waiting:${replaying ? attempt.revision : attempt.revision + 1}`,
            attemptId: input.attemptId,
            prompt: input.decision.question,
            promptDigest: sha256Text(input.decision.question),
            state: "active",
            expectedAttemptRevision: replaying ? attempt.revision : attempt.revision + 1,
            expiresAt: input.waitingExpiresAt,
            answeredByInboxId: null,
            createdAt: input.endedAt,
            updatedAt: input.endedAt,
          },
        },
      ));
    } else {
      const cancelled = input.decision.lifecycle === "cancelled";
      lifecycleEventId = `${input.commandId}:attempt-${cancelled ? "cancelled" : "failed"}`;
      settlementEvents.push(event(
        lifecycleEventId,
        cancelled ? "CodingAttemptCancelled" : "CodingAttemptFailed",
        input.endedAt,
        input.actor,
        causationEventId,
        {
          attemptId: input.attemptId,
          endedAt: input.endedAt,
          reasonCode: input.decision.lifecycle === "failed"
            ? input.decision.code
            : "cancelled",
        },
      ));
    }
    const terminalStatus = input.decision.lifecycle;
    const content = terminalContent(input.decision);
    const baseDeliveryId = `${input.attemptId}:delivery:terminal`;
    const replayedDeliveryEvent = existingCommandEvents.find((item) =>
      item.aggregateType === "coding_delivery" &&
      item.eventType === "TerminalDeliveryRequested"
    );
    const deliveryId = replayedDeliveryEvent?.aggregateId ??
      (events.readAggregate("coding_delivery", baseDeliveryId).length === 0
        ? baseDeliveryId
        : `${baseDeliveryId}:${sha256Text(input.commandId)}`);
    const delivery: CodingDeliveryRequestV1 = {
      deliveryId,
      attemptId: input.attemptId,
      resultId: publishedResultId,
      terminalStatus,
      stage: "terminal",
      channel: acceptance.delivery.channel,
      targetConversationId: acceptance.delivery.targetConversationId,
      sourceTransportMessageId: acceptance.delivery.sourceTransportMessageId,
      providerIdempotencyKey: deliveryId,
      presentation: { kind: "text", text: content, format: "markdown" },
      contentDigest: sha256Text(content),
      createdAt: input.endedAt,
    };
    const result = { attemptId: input.attemptId, resultId: publishedResultId, deliveryId };
    return events.appendCommand({
      commandId: input.commandId,
      correlationId: input.correlationId,
      appends: [
        {
          aggregateType: "coding_attempt",
          aggregateId: input.attemptId,
          expectedSequence: replaying
            ? (firstExistingAttemptEvent?.aggregateSequence ?? 1) - 1
            : aggregate.length,
          events: settlementEvents,
        },
        {
          aggregateType: "coding_delivery",
          aggregateId: deliveryId,
          expectedSequence: replayedDeliveryEvent === undefined
            ? 0
            : replayedDeliveryEvent.aggregateSequence - 1,
          events: [event(
            `${input.commandId}:terminal-delivery-requested`,
            "TerminalDeliveryRequested",
            input.endedAt,
            input.actor,
            lifecycleEventId,
            { delivery },
          )],
        },
      ],
      result,
    }, (appended) => runner.applyInline(codingEventProjector, appended));
  }
}

function terminalContent(decision: CodingTerminalDecision): string {
  if (decision.lifecycle === "completed") {
    const quality = decision.result.quality === "complete" ? "完整" : "有已知缺口";
    return `代码任务已完成（${quality}）。\n\n${decision.result.summary}`;
  }
  if (decision.lifecycle === "waiting_user") {
    return `代码任务需要你的补充信息。\n\n${decision.question}`;
  }
  if (decision.lifecycle === "cancelled") return `代码任务已取消。\n\n${decision.reason}`;
  return `代码任务执行失败（${decision.code}）。\n\n${decision.message}`;
}
