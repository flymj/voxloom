import type { DomainEventActor, NewDomainEvent } from "../events/domain-event.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type {
  CodingPublicProjection,
  CodingTaskMessageEffect,
  CodingTaskRecord,
  CodingTaskStatus,
} from "./task-model.ts";
import type {
  CodingAttemptInput,
  CodingAttemptStatus,
  CodingExecutionRun,
  CodingPermissionSnapshot,
  CodingTaskAttempt,
  CodingTaskSpec,
  CodingWaitingPrompt,
  LogicalCodingTask,
} from "./task-attempt-model.ts";
import {
  createCodingTaskResult,
  initialAttemptId,
  permissionSnapshotId,
  resultId,
  taskSpecId,
} from "./task-attempt-model.ts";
import type {
  CodingChannel,
  CodingDeliveryRequestV1,
} from "./coding-events.ts";
import { canonicalDigest, sha256Text } from "./canonical-digest.ts";
import { codingEventProjector } from "./coding-projection.ts";
import { DEFAULT_PUBLIC_PATH_POLICY } from "../presentation/public-path-policy.ts";

const WAITING_PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

type LegacyStatus = CodingTaskStatus | "partial";

export interface LegacyCodingImportOptions {
  channel: CodingChannel;
  sourceTransportMessageId?: string;
  legacyStatusOverride?: LegacyStatus;
}

export interface LegacyCodingImportResult {
  taskId: string;
  attemptId: string;
  status: CodingAttemptStatus;
  resultId: string | null;
  deliveryIds: string[];
  migrationGaps: string[];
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

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

function legacyStatus(task: CodingTaskRecord, override?: LegacyStatus): LegacyStatus {
  if (override !== undefined) return override;
  const projection = task.publicProjection as CodingPublicProjection & {
    migrationQuality?: unknown;
  };
  return projection.migrationQuality === "with_gaps" ? "partial" : task.status;
}

function classify(task: CodingTaskRecord, status: LegacyStatus): {
  status: CodingAttemptStatus;
  summary: string;
  prompt: string;
  migrationGaps: string[];
} {
  const summary = DEFAULT_PUBLIC_PATH_POLICY.sanitize(
    firstText(task.resultText, task.publicProjection.summary),
  ).trim();
  const prompt = DEFAULT_PUBLIC_PATH_POLICY.sanitize(
    firstText(task.errorText, task.resultText, task.publicProjection.summary),
  ).trim();
  const explicitWaiting = status === "waiting" && task.resumeId.trim() !== "" && prompt !== "";
  const migrationGaps: string[] = [];
  if (status === "running" || status === "cancelling") {
    migrationGaps.push("legacy_execution_requires_reconciliation");
  }
  if (status === "waiting" && !explicitWaiting) {
    migrationGaps.push("legacy_waiting_anchor_unavailable");
  }
  if (status === "partial") {
    migrationGaps.push(summary === ""
      ? "legacy_partial_has_no_usable_result"
      : DEFAULT_PUBLIC_PATH_POLICY.sanitize(
          firstText(task.errorText, "legacy_result_missing_evidence"),
        ));
  }
  if (status === "queued") return { status: "queued", summary, prompt, migrationGaps };
  if (status === "running" || status === "cancelling") {
    return { status: "running", summary, prompt, migrationGaps };
  }
  if (status === "waiting") {
    return {
      status: explicitWaiting ? "waiting_user" : "failed",
      summary,
      prompt,
      migrationGaps,
    };
  }
  if (status === "partial") {
    return {
      status: summary === "" ? "failed" : "completed",
      summary,
      prompt,
      migrationGaps,
    };
  }
  if (status === "completed") {
    if (summary === "") migrationGaps.push("legacy_completed_result_unavailable");
    return {
      status: summary === "" ? "failed" : "completed",
      summary,
      prompt,
      migrationGaps,
    };
  }
  return { status: status === "cancelled" ? "cancelled" : "failed", summary, prompt, migrationGaps };
}

function permission(task: CodingTaskRecord, attemptId: string): CodingPermissionSnapshot {
  const base = {
    permissionSnapshotId: permissionSnapshotId(attemptId),
    attemptId,
    accessMode: task.authoritySnapshot.requiresWrite
      ? "controlled_write" as const
      : "read_only" as const,
    capabilities: ["coding"] as ["coding"],
    limits: task.authoritySnapshot.limits,
    codingWorkspaceId: task.codingWorkspaceId,
    codingWorkspaceRevision: task.codingWorkspaceRevision,
    codingWorkspaceRootDigest: task.codingWorkspaceRootDigest,
    toolCatalogDigest: task.authoritySnapshot.toolCatalogDigest,
    knowledgeRevisions: task.authoritySnapshot.knowledgeRevisions,
    authorizedBy: task.actorId,
    authorizedAt: task.admittedAt,
    expiresAt: null,
  };
  return { ...base, snapshotDigest: canonicalDigest(base) };
}

function taskSpec(
  task: CodingTaskRecord,
  attemptId: string,
  authority: CodingPermissionSnapshot,
): CodingTaskSpec {
  const base = {
    schemaVersion: "voxloom.coding-task-spec.v1" as const,
    taskSpecId: taskSpecId(attemptId),
    taskId: task.taskId,
    attemptId,
    goal: firstText(task.taskBrief.intention, task.request),
    constraints: [] as string[],
    acceptanceCriteria: [...task.taskBrief.deliverables],
    references: [],
    permissionSnapshot: authority,
    workspace: {
      workspaceId: task.codingWorkspaceId,
      displayName: "编程空间",
      rootDigest: task.codingWorkspaceRootDigest,
      worktreeMode: "none" as const,
    },
    requestedOutputs: authority.accessMode === "controlled_write"
      ? ["answer", "commit"] as CodingTaskSpec["requestedOutputs"]
      : ["answer", "comments"] as CodingTaskSpec["requestedOutputs"],
  };
  return { ...base, specDigest: canonicalDigest(base) };
}

function deliveryRequest(input: {
  task: CodingTaskRecord;
  attemptId: string;
  resultId: string | null;
  terminalStatus: "completed" | "failed" | "waiting_user" | "cancelled" | null;
  channel: CodingChannel;
  sourceTransportMessageId: string;
  effect: CodingTaskMessageEffect;
}): CodingDeliveryRequestV1 {
  const deliveryId = `${input.attemptId}:delivery:${input.effect.kind}`;
  const stage = input.effect.kind === "acceptance" ? "acceptance" : "terminal";
  const content = input.effect.content.trim() || (stage === "acceptance"
    ? "任务已受理。"
    : "任务已结束，请查看任务记录。");
  return {
    deliveryId,
    attemptId: input.attemptId,
    resultId: stage === "acceptance" ? null : input.resultId,
    terminalStatus: stage === "acceptance" ? null : input.terminalStatus,
    stage,
    channel: input.channel,
    targetConversationId: input.task.conversationId,
    sourceTransportMessageId: input.sourceTransportMessageId,
    providerIdempotencyKey: `legacy:${deliveryId}`,
    presentation: { kind: "text", format: "markdown", text: content },
    contentDigest: sha256Text(content),
    createdAt: input.task.admittedAt,
  };
}

function deliveryEvents(input: {
  commandId: string;
  actor: DomainEventActor;
  request: CodingDeliveryRequestV1;
  effect: CodingTaskMessageEffect;
  causationEventId: string;
}): NewDomainEvent[] {
  const prefix = `${input.commandId}:delivery:${input.effect.kind}`;
  const requestedType = input.request.stage === "acceptance"
    ? "AcceptanceDeliveryRequested"
    : "TerminalDeliveryRequested";
  const values = [event(
    `${prefix}:requested`,
    requestedType,
    input.request.createdAt,
    input.actor,
    input.causationEventId,
    { delivery: input.request },
  )];
  if (input.effect.state === "pending") return values;
  const startedId = `${prefix}:started`;
  values.push(event(
    startedId,
    "CodingDeliveryStarted",
    input.effect.updatedAt,
    input.actor,
    values.at(-1)!.eventId,
    {
      deliveryId: input.request.deliveryId,
      attemptNumber: Math.max(1, input.effect.attemptCount),
      startedAt: input.effect.updatedAt,
      capabilitySnapshot: {
        nativeReply: false,
        finalizedResultCard: false,
        feedbackActions: false,
        templateRevision: null,
        templateDigest: null,
      },
    },
  ));
  if (input.effect.state === "delivered") {
    values.push(event(
      `${prefix}:succeeded`,
      "CodingDeliverySucceeded",
      input.effect.updatedAt,
      input.actor,
      startedId,
      {
        deliveryId: input.request.deliveryId,
        providerReceipt: input.effect.providerReceipt,
        providerMessageId: input.effect.providerReceipt,
        deliveredAt: input.effect.updatedAt,
      },
    ));
  } else if (input.effect.state === "failed" || input.effect.state === "retry") {
    const retry = input.effect.state === "retry";
    values.push(event(
      `${prefix}:failed`,
      "CodingDeliveryFailed",
      input.effect.updatedAt,
      input.actor,
      startedId,
      {
        deliveryId: input.request.deliveryId,
        classification: retry ? "transient" : "permanent",
        reasonCode: firstText(input.effect.lastError, "legacy_delivery_failed"),
        retryAt: retry ? input.effect.updatedAt : null,
        failedAt: input.effect.updatedAt,
      },
    ));
  }
  return values;
}

export class CodingEventImporter {
  constructor(private readonly store: WorkspaceStore) {}

  importStoredTask(
    task: CodingTaskRecord,
    options: LegacyCodingImportOptions,
  ): LegacyCodingImportResult {
    const commandId = `legacy-import:${task.taskId}`;
    const taskEvents = this.store.domainEvents().readAggregate("coding_task", task.taskId);
    const importedAdmission = this.store.domainEvents().readCommand(commandId).find(
      (event) => event.aggregateType === "coding_task" &&
        event.aggregateId === task.taskId && event.eventType === "CodingTaskAdmitted",
    );
    if (importedAdmission === undefined && taskEvents.some(
      (event) => event.eventType !== "CodingTaskDelegated",
    )) {
      throw new Error("legacy import cannot replace an admitted or unknown task history");
    }
    // A replay must retain the original append baseline in the command digest.
    // Delegation-only legacy histories keep their ledger prefix and still use CAS.
    const taskExpectedSequence = importedAdmission === undefined
      ? taskEvents.at(-1)?.aggregateSequence ?? 0
      : importedAdmission.aggregateSequence - 1;
    this.store.projectionRunner().catchUp(codingEventProjector);
    const attempt = initialAttemptId(task.taskId);
    const sourceTransportMessageId = options.sourceTransportMessageId?.trim() ||
      `legacy-inbox:${task.sourceInboxId}`;
    const classified = classify(task, legacyStatus(task, options.legacyStatusOverride));
    const migrationGaps = [...classified.migrationGaps];
    if (!options.sourceTransportMessageId?.trim()) {
      migrationGaps.push("source_transport_message_id_unavailable");
    }
    const authority = permission(task, attempt);
    const spec = taskSpec(task, attempt, authority);
    const finalResultId = classified.status === "completed" ? resultId(attempt) : null;
    const createdAttempt: CodingTaskAttempt = {
      attemptId: attempt,
      taskId: task.taskId,
      attemptNumber: 1,
      continuesAttemptId: null,
      status: "queued",
      taskSpecId: spec.taskSpecId,
      permissionSnapshotId: authority.permissionSnapshotId,
      executorKind: task.executorKind,
      executorIdentity: task.executorIdentity,
      currentRunId: null,
      resultId: null,
      waitingPromptId: null,
      revision: 1,
      queuedAt: task.admittedAt,
      startedAt: null,
      endedAt: null,
      updatedAt: task.admittedAt,
    };
    const initialInput: CodingAttemptInput = {
      attemptId: attempt,
      ordinal: 1,
      kind: "initial",
      waitingPromptId: null,
      sourceInboxId: task.sourceInboxId,
      content: task.request,
      contentDigest: sha256Text(task.request),
      createdAt: task.admittedAt,
    };
    const terminal = ["completed", "failed", "cancelled"].includes(classified.status);
    const logicalTask: LogicalCodingTask = {
      taskId: task.taskId,
      installationId: task.installationId,
      conversationSessionId: `${task.installationId}:foreground`,
      sourceInboxId: task.sourceInboxId,
      connectionId: task.connectionId,
      conversationId: task.conversationId,
      conversationKind: task.conversationKind,
      actorId: task.actorId,
      actorDisplayName: task.actorDisplayName,
      intention: firstText(task.taskBrief.intention, task.request),
      intentionDigest: sha256Text(firstText(task.taskBrief.intention, task.request)),
      codingWorkspaceId: task.codingWorkspaceId,
      executionMode: task.executionMode,
      status: terminal ? "closed" : "open",
      latestAttemptId: attempt,
      createdAt: task.admittedAt,
      closedAt: terminal ? task.completedAt ?? task.updatedAt : null,
    };
    const actor: DomainEventActor = { kind: "operator", id: "legacy-import" };
    const taskEventId = `${commandId}:task-admitted`;
    const attemptCreatedId = `${commandId}:attempt-created`;
    const attemptEvents: NewDomainEvent[] = [event(
      attemptCreatedId,
      "CodingAttemptCreated",
      task.admittedAt,
      actor,
      taskEventId,
      {
        attempt: createdAttempt,
        permissionSnapshot: authority,
        taskSpec: spec,
        initialInput,
        references: [],
        migrationGaps,
      },
    )];
    let causationEventId = attemptCreatedId;
    if (classified.status === "queued" || classified.status === "running") {
      const queuedId = `${commandId}:attempt-queued`;
      attemptEvents.push(event(
        queuedId,
        "CodingAttemptQueued",
        task.admittedAt,
        actor,
        causationEventId,
        { attemptId: attempt, availableAt: Math.max(task.admittedAt, task.updatedAt) },
      ));
      causationEventId = queuedId;
    }
    const needsRun = classified.status !== "queued";
    const runId = `${attempt}:run:1`;
    if (needsRun) {
      const run: CodingExecutionRun = {
        runId,
        attemptId: attempt,
        generation: 1,
        replacesRunId: null,
        runtimeSessionId: task.runtimeSessionId.trim() || `legacy-session:${sha256Text(task.taskId)}`,
        runtimeRunId: task.parentRuntimeRunId.trim() || `legacy-run:${sha256Text(task.taskId)}`,
        role: "parent",
        status: "running",
        authorityDigest: authority.snapshotDigest,
        effectiveInputDigest: canonicalDigest({ specDigest: spec.specDigest, inputs: [initialInput.contentDigest] }),
        receipt: { migratedFromLegacy: true, migrationGaps },
        createdAt: task.startedAt ?? task.admittedAt,
        updatedAt: task.startedAt ?? task.admittedAt,
        endedAt: null,
      };
      const startedId = `${commandId}:run-started`;
      attemptEvents.push(event(
        startedId,
        "CodingRunStarted",
        run.createdAt,
        actor,
        causationEventId,
        { run },
      ));
      causationEventId = startedId;
    }
    if (classified.status === "waiting_user") {
      const observedId = `${commandId}:run-terminal-observed`;
      attemptEvents.push(event(
        observedId,
        "CodingRunTerminalObserved",
        task.updatedAt,
        actor,
        causationEventId,
        {
          attemptId: attempt,
          runId,
          status: "waiting_input",
          terminalContentId: `${attempt}:legacy-terminal`,
          terminalDigest: sha256Text(classified.prompt),
          observedAt: task.updatedAt,
        },
      ));
      const waitingPrompt: CodingWaitingPrompt = {
        waitingPromptId: `${attempt}:waiting:1`,
        attemptId: attempt,
        prompt: classified.prompt,
        promptDigest: sha256Text(classified.prompt),
        state: "active",
        expectedAttemptRevision: 2,
        expiresAt: task.updatedAt + WAITING_PROMPT_TTL_MS,
        answeredByInboxId: null,
        createdAt: task.updatedAt,
        updatedAt: task.updatedAt,
      };
      attemptEvents.push(event(
        `${commandId}:attempt-waiting`,
        "CodingAttemptWaitingForUser",
        task.updatedAt,
        actor,
        observedId,
        { attemptId: attempt, waitingPrompt },
      ));
      causationEventId = `${commandId}:attempt-waiting`;
    } else if (terminal) {
      const observedId = `${commandId}:run-terminal-observed`;
      const executionStatus = classified.status === "completed"
        ? "succeeded"
        : classified.status === "cancelled"
        ? "cancelled"
        : "failed";
      attemptEvents.push(event(
        observedId,
        "CodingRunTerminalObserved",
        task.updatedAt,
        actor,
        causationEventId,
        {
          attemptId: attempt,
          runId,
          status: executionStatus,
          terminalContentId: `${attempt}:legacy-terminal`,
          terminalDigest: sha256Text(classified.summary || task.errorText || executionStatus),
          observedAt: task.updatedAt,
        },
      ));
      causationEventId = observedId;
      if (classified.status === "completed" && finalResultId !== null) {
        const gaps = migrationGaps.filter((gap) =>
          gap !== "source_transport_message_id_unavailable"
        );
        const safeError = DEFAULT_PUBLIC_PATH_POLICY.sanitize(task.errorText).trim();
        if (safeError !== "" && !gaps.includes(safeError)) {
          gaps.push(safeError);
        }
        const result = createCodingTaskResult({
          resultId: finalResultId,
          attemptId: attempt,
          draft: {
            quality: gaps.length === 0 ? "complete" : "with_gaps",
            summary: classified.summary,
            facts: [],
            evidence: [],
            artifacts: [],
            gaps,
          },
          createdAt: task.completedAt ?? task.updatedAt,
        });
        const publishedId = `${commandId}:result-published`;
        attemptEvents.push(event(
          publishedId,
          "CodingResultPublished",
          result.createdAt,
          actor,
          causationEventId,
          { result },
        ));
        causationEventId = publishedId;
      }
      const terminalType = classified.status === "completed"
        ? "CodingAttemptCompleted"
        : classified.status === "cancelled"
        ? "CodingAttemptCancelled"
        : "CodingAttemptFailed";
      attemptEvents.push(event(
        `${commandId}:attempt-terminal`,
        terminalType,
        task.completedAt ?? task.updatedAt,
        actor,
        causationEventId,
        {
          attemptId: attempt,
          endedAt: task.completedAt ?? task.updatedAt,
          reasonCode: classified.status === "completed"
            ? "legacy_import_completed"
            : firstText(task.errorText, `legacy_import_${classified.status}`),
        },
      ));
      causationEventId = `${commandId}:attempt-terminal`;
    }

    const terminalStatus = terminal || classified.status === "waiting_user"
      ? classified.status as "completed" | "failed" | "waiting_user" | "cancelled"
      : null;
    const effects = this.store.listCodingTaskMessageEffects(task.taskId).filter(
      (effect) => effect.kind === "acceptance" || terminalStatus !== null,
    );
    const deliveryAppends = effects.map((effect) => {
      const request = deliveryRequest({
        task,
        attemptId: attempt,
        resultId: finalResultId,
        terminalStatus,
        channel: options.channel,
        sourceTransportMessageId,
        effect,
      });
      return {
        aggregateType: "coding_delivery" as const,
        aggregateId: request.deliveryId,
        expectedSequence: 0,
        events: deliveryEvents({
          commandId,
          actor,
          request,
          effect,
          causationEventId,
        }),
      };
    });
    const result: LegacyCodingImportResult = {
      taskId: task.taskId,
      attemptId: attempt,
      status: classified.status,
      resultId: finalResultId,
      deliveryIds: deliveryAppends.map((append) => append.aggregateId),
      migrationGaps: [...new Set(migrationGaps)],
    };
    const appended = this.store.domainEvents().appendCommand({
      commandId,
      correlationId: commandId,
      appends: [
        {
          aggregateType: "coding_task",
          aggregateId: task.taskId,
          expectedSequence: taskExpectedSequence,
          events: [event(
            taskEventId,
            "CodingTaskAdmitted",
            task.admittedAt,
            actor,
            null,
            {
              task: logicalTask,
              protocolVersion: 3,
              sourceTransportMessageId,
              sourceMessageDigest: task.requestDigest || sha256Text(task.request),
            },
          )],
        },
        {
          aggregateType: "coding_attempt",
          aggregateId: attempt,
          expectedSequence: 0,
          events: attemptEvents,
        },
        ...deliveryAppends,
      ],
      result,
    }, (events) => {
      this.store.replaceLegacyCodingProjection(task.taskId);
      this.store.projectionRunner().applyInline(codingEventProjector, events);
    });
    return appended.result;
  }

  importAll(options: Omit<LegacyCodingImportOptions, "legacyStatusOverride">): LegacyCodingImportResult[] {
    return this.store.listCodingTasks()
      .filter((task) =>
        !this.store.domainEvents().readAggregate("coding_task", task.taskId)
          .some((event) => event.eventType === "CodingTaskAdmitted")
      )
      .map((task) => this.importStoredTask(task, options));
  }
}
