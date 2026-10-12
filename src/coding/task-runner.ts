import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { ConversationInstallation } from "../domain.ts";
import type { CodingTaskScheduleRecord, Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { machinePathRoots } from "../config/paths.ts";
import type {
  CodingTaskExecutionOutcome,
  CodingTaskExecutor,
} from "./task-scheduler.ts";
import type { CodingTaskRecord } from "./task-model.ts";
import type { IntegrationCoordinator } from "./integration-coordinator.ts";
import type {
  CodingRuntimeLimits,
  CodingRuntimePort,
  CodingRuntimeRepositoryResult,
  CodingRuntimeTaskInput,
} from "../runtime/coding-task-runtime.ts";
import { ACTIVATION_RESEND_REQUIRED } from "../runtime/coding-task-runtime.ts";
import { humanTriggeredEvent } from "../runtime/host-grant.ts";
import { canonicalDigest } from "./canonical-digest.ts";
import { readInboundImages } from "../media/inbound-image-store.ts";
import { readInboundFiles } from "../media/inbound-file-store.ts";
import { CodingCommandService } from "./coding-command-service.ts";
import { repositorySettlementStatus } from "./repository-evidence.ts";
import { AUTHORIZED_CODING_AUTONOMY } from "./autonomy-policy.ts";
import type {
  CodingArtifact,
  CodingEvidence,
  CodingExecutionRun,
  CodingExecutionStatus,
  CodingPermissionSnapshot,
} from "./task-attempt-model.ts";

interface ResolvedTaskRepository {
  repositoryId: string;
  rootPath: string;
  displayName: string;
  accessMode: "read_only" | "controlled_write";
}

interface RepositoryLeaseGuard {
  readonly lost: boolean;
  assertOwned(): void;
  release(): void;
}

export type {
  CodingRuntimePort,
  CodingRuntimeTaskInput,
} from "../runtime/coding-task-runtime.ts";

export class TaskRunner implements CodingTaskExecutor {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #runtime: CodingRuntimePort;
  readonly #integration: IntegrationCoordinator;
  readonly #now: () => number;
  readonly #knownSecrets: () => readonly string[];
  readonly #repositoryLeaseMs: number;

  constructor(options: {
    registry: Registry;
    workspaces: WorkspaceManager;
    runtime: CodingRuntimePort;
    integration: IntegrationCoordinator;
    now?: () => number;
    knownSecrets?: () => readonly string[];
    repositoryLeaseMs?: number;
  }) {
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#runtime = options.runtime;
    this.#integration = options.integration;
    this.#now = options.now ?? Date.now;
    this.#knownSecrets = options.knownSecrets ?? (() => []);
    this.#repositoryLeaseMs = options.repositoryLeaseMs ?? 30_000;
    if (!Number.isSafeInteger(this.#repositoryLeaseMs) || this.#repositoryLeaseMs < 1) {
      throw new Error("repositoryLeaseMs must be a positive integer");
    }
  }

  async execute(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
    onPublicOutput?: CodingRuntimeTaskInput["onOutput"];
  }): Promise<CodingTaskExecutionOutcome> {
    const { installation, task } = input;
    if (
      input.schedule.taskId !== task.taskId ||
      input.schedule.installationId !== installation.installationId ||
      task.installationId !== installation.installationId
    ) {
      throw new Error("coding task execution identity mismatch");
    }
    const workspace = this.#registry.getCodingWorkspace(task.codingWorkspaceId);
    if (
      workspace === null ||
      !workspace.enabled ||
      workspace.revision !== task.codingWorkspaceRevision ||
      digest(realpathSync(workspace.rootPath)) !== task.codingWorkspaceRootDigest
    ) {
      throw new Error("coding task workspace authority changed after admission");
    }
    const store = this.#workspaces.open(installation);
    const logicalTask = store.getLogicalCodingTask(task.taskId);
    const attempt = logicalTask === null
      ? null
      : store.getCodingTaskAttempt(logicalTask.latestAttemptId);
    const permission = attempt === null
      ? null
      : store.getCodingPermissionSnapshot(attempt.permissionSnapshotId);
    const spec = attempt === null
      ? null
      : store.getCodingTaskSpec(attempt.taskSpecId);
    if (
      logicalTask === null ||
      attempt === null ||
      permission === null ||
      spec === null ||
      spec.specDigest !== canonicalDigest(
        (({ specDigest: _digest, ...content }) => content)(spec),
      ) ||
      permission.snapshotDigest !== canonicalDigest(
        (({ snapshotDigest: _digest, ...content }) => content)(permission),
      ) ||
      spec.permissionSnapshot.snapshotDigest !== permission.snapshotDigest ||
      permission.codingWorkspaceRootDigest !== task.codingWorkspaceRootDigest ||
      (permission.accessMode === "controlled_write") !==
        task.authoritySnapshot.requiresWrite
    ) {
      throw new Error("coding attempt frozen authority changed after admission");
    }
    const taskRepositories = resolveTaskRepositories({
      registry: this.#registry,
      runtime: this.#runtime,
      installation,
      permission,
      defaultWorkspace: workspace,
    });
    const attemptInputs = store.listCodingAttemptInputs(attempt.attemptId);
    const sourceAttachments = this.#registry.getInbox(task.sourceInboxId)?.event.attachments ?? [];
    const hasFreshImage = sourceAttachments.some((attachment) => attachment.kind === "image");
    const imageInputSupported = await this.#runtime.supportsImageInput?.(task.agentSnapshot.modelId) ?? true;
    // Older releases could snapshot a previous image onto a text-only inbox.
    // Preserve explicit uploads so the Runtime can reject them visibly.
    const attachments = !imageInputSupported && !hasFreshImage
      ? []
      : readInboundImages(store.paths.root, task.sourceInboxId);
    const inboundFiles = readInboundFiles(store.paths.root, task.sourceInboxId);
    if (
      attachments === null &&
      hasFreshImage
    ) {
      throw new Error("Coding task image snapshot is missing; resend the original images");
    }
    if (
      inboundFiles === null &&
      sourceAttachments.some((attachment) => attachment.kind === "file")
    ) {
      throw new Error("Coding task file snapshot is missing; resend the original files");
    }
    const files = inboundFiles ?? [];
    const eventSourced = store.domainEvents().readAggregate("coding_task", task.taskId)
      .some((event) => event.eventType === "CodingTaskAdmitted");
    const inputDigests = attemptInputs.map((item) => ({
      ordinal: item.ordinal,
      kind: item.kind,
      waitingPromptId: item.waitingPromptId,
      contentDigest: item.contentDigest,
    }));
    const effectiveInputDigest = canonicalDigest(
      attachments === null || attachments.length === 0
        ? files.length === 0
          ? inputDigests
          : {
              inputs: inputDigests,
              files: files.map((file) => ({
                filename: file.filename,
                mime: file.mime,
                sizeBytes: file.sizeBytes,
                sha256: file.sha256,
              })),
            }
        : {
            inputs: inputDigests,
            images: attachments.map((image) => ({
              mime: image.mime,
              filename: image.filename,
              sha256: createHash("sha256")
                .update(Buffer.from(image.dataBase64, "base64"))
                .digest("hex"),
            })),
            ...(files.length === 0
              ? {}
              : {
                  files: files.map((file) => ({
                    filename: file.filename,
                    mime: file.mime,
                    sizeBytes: file.sizeBytes,
                    sha256: file.sha256,
                  })),
                }),
          },
    );
    // Lease-expiry re-claims can race two executors onto one runtime run. The
    // first finisher settles the Run; a late start or terminal observation
    // from the second executor must replay against that terminal record
    // instead of opening a fresh generation (startRun would reject the
    // non-queued attempt and fail an already-settled task). waiting_input
    // stays excluded: resuming a waiting run under the same external run id
    // is a legitimate new generation.
    const findReplayableTerminal = (
      runtimeRunId: string,
      runtimeSessionId: string,
      role: CodingExecutionRun["role"],
    ): CodingExecutionRun | null => {
      const match = store.listCodingExecutionRuns(attempt.attemptId)
        .filter((item) =>
          item.runtimeRunId === runtimeRunId && item.role === role
        )
        .sort((left, right) => right.generation - left.generation)[0] ?? null;
      return match !== null &&
        [
          "succeeded",
          "failed",
          "timed_out",
          "cancelled",
          "lost",
        ].includes(match.status) &&
        match.runtimeSessionId === runtimeSessionId &&
        match.authorityDigest === permission.snapshotDigest &&
        match.effectiveInputDigest === effectiveInputDigest
        ? match
        : null;
    };
    const recordDurableRun = (record: {
      runtimeRunId: string;
      runtimeSessionId: string;
      role: "parent" | "child";
      status: CodingExecutionStatus;
      receipt: Record<string, unknown>;
      replacesRuntimeRunId?: string;
      endedAt?: number | null;
      terminalDigest?: string;
    }) => {
      const runs = store.listCodingExecutionRuns(attempt.attemptId);
      const matchingRuns = runs
        .filter((item) =>
          item.runtimeRunId === record.runtimeRunId && item.role === record.role
        )
        .sort((left, right) => right.generation - left.generation);
      // Aerie resumes a waiting run under the same external run id. A terminal
      // observation after that resume is a new execution generation, not a
      // mutation of the already-terminal waiting generation.
      const previousSameRuntime = matchingRuns[0] ?? null;
      const terminalReplay = findReplayableTerminal(
        record.runtimeRunId,
        record.runtimeSessionId,
        record.role,
      );
      const existing = record.role === "parent"
        ? matchingRuns.find((item) => item.status === "running")
        : matchingRuns[0];
      const replayedTerminal = eventSourced &&
        record.role === "parent" &&
        record.status !== "running" &&
        record.terminalDigest !== undefined &&
        previousSameRuntime !== null &&
        previousSameRuntime.status === record.status &&
        previousSameRuntime.runtimeSessionId === record.runtimeSessionId &&
        previousSameRuntime.authorityDigest === permission.snapshotDigest &&
        previousSameRuntime.effectiveInputDigest === effectiveInputDigest &&
        previousSameRuntime.receipt["terminalDigest"] === record.terminalDigest;
      if (replayedTerminal) return previousSameRuntime;
      // A matched terminal replay must not overwrite the settled record on
      // either persistence path. The legacy (non-event-sourced) store would
      // otherwise let a late executor callback regress a terminal Run back
      // to running with an emptied receipt (e.g. onStarted after the new
      // executor already succeeded); the event-sourced path would merely
      // re-derive the same projection. Both return the existing record.
      if (terminalReplay) return previousSameRuntime;
      const latestParentGeneration = Math.max(
        0,
        ...runs.filter((item) => item.role === "parent")
          .map((item) => item.generation),
      );
      const generation = existing?.generation ??
        (record.role === "parent"
          ? latestParentGeneration + 1
          : Math.max(1, latestParentGeneration));
      const predecessor = record.replacesRuntimeRunId === undefined
        ? previousSameRuntime
        : runs
          .filter((item) =>
            item.runtimeRunId === record.replacesRuntimeRunId &&
            item.role === "parent"
          )
          .sort((left, right) => right.generation - left.generation)[0] ?? null;
      const durableRecord: CodingExecutionRun = {
        runId: existing?.runId ??
          `${attempt.attemptId}:execution:${generation}:${record.role}:${digest(record.runtimeRunId)}`,
        attemptId: attempt.attemptId,
        generation,
        replacesRunId: existing?.replacesRunId ?? predecessor?.runId ?? null,
        runtimeSessionId: record.runtimeSessionId,
        runtimeRunId: record.runtimeRunId,
        role: record.role,
        status: record.status,
        authorityDigest: permission.snapshotDigest,
        effectiveInputDigest,
        receipt: record.receipt,
        createdAt: existing?.createdAt ?? this.#now(),
        updatedAt: this.#now(),
        endedAt: record.endedAt ?? existing?.endedAt ?? null,
      };
      let durable;
      if (eventSourced && record.role === "parent") {
        const commands = new CodingCommandService(store);
        if (existing === undefined) {
          const startedRecord: CodingExecutionRun = record.status === "running"
            ? durableRecord
            : {
                ...durableRecord,
                status: "running",
                updatedAt: durableRecord.createdAt,
                endedAt: null,
              };
          commands.startRun({
            commandId: `coding-run-start:${durableRecord.runId}`,
            correlationId: task.taskId,
            actor: { kind: "executor", id: attempt.executorIdentity || attempt.executorKind },
            run: startedRecord,
          });
          if (record.status !== "running") {
            const terminalDigest = record.terminalDigest ?? canonicalDigest(record.receipt);
            commands.observeTerminal({
              commandId: `aerie-terminal:${attempt.attemptId}:${durableRecord.runId}:${terminalDigest}`,
              correlationId: task.taskId,
              actor: { kind: "executor", id: attempt.executorIdentity || attempt.executorKind },
              attemptId: attempt.attemptId,
              runId: durableRecord.runId,
              status: record.status,
              terminalDigest,
              observedAt: durableRecord.updatedAt,
            });
          }
        } else if (existing.status === "running" && record.status !== "running") {
          const terminalDigest = record.terminalDigest ?? canonicalDigest(record.receipt);
          commands.observeTerminal({
            commandId: `aerie-terminal:${attempt.attemptId}:${durableRecord.runId}:${terminalDigest}`,
            correlationId: task.taskId,
            actor: { kind: "executor", id: attempt.executorIdentity || attempt.executorKind },
            attemptId: attempt.attemptId,
            runId: durableRecord.runId,
            status: record.status,
            terminalDigest,
            observedAt: durableRecord.updatedAt,
          });
        }
        durable = store.getCodingExecutionRun(durableRecord.runId);
        if (durable === null) throw new Error("event-sourced coding Run was not projected");
      } else {
        durable = store.recordCodingExecutionRun(durableRecord);
      }
      if (!eventSourced && record.role === "parent") {
        const currentAttempt = store.getCodingTaskAttempt(attempt.attemptId);
        if (
          currentAttempt?.status === "running" &&
          currentAttempt.currentRunId !== durable.runId
        ) {
          store.transitionCodingTaskAttempt({
            attemptId: currentAttempt.attemptId,
            expectedRevision: currentAttempt.revision,
            expectedStatus: "running",
            nextStatus: "running",
            updatedAt: this.#now(),
            patch: { currentRunId: durable.runId },
          });
        }
      }
      return durable;
    };
    const taskEvents = store.listCodingTaskEvents(task.taskId);
    const retryEvents = taskEvents.filter((event) =>
      event.eventType === "operator.retry" ||
      event.eventType === "operator.activation_resend"
    );
    const retryGeneration = retryEvents.length;
    // The latest operator retry decision is the authority. Scheduler retries may
    // reuse that decision, but a later ordinary retry must consume/replace it so
    // an approval can never leak into a future activation mismatch.
    const latestRetry = retryEvents.at(-1);
    const currentResumeTarget = task.resumeId || task.parentRuntimeRunId;
    const activationResendApproved =
      latestRetry?.eventType === "operator.activation_resend" &&
      String(latestRetry.detail["approvedSourceRunId"] ?? "") === currentResumeTarget;
    const runtimeCorrelationId = retryGeneration === 0
      ? task.taskId
      : `${task.taskId}:retry:${retryGeneration}`;
    let activeRuntimeTarget: {
      runtimeRunId: string;
      runtimeSessionId: string;
    } | null = null;
    let leaseCancellationRequested = false;
    let repositoryLease: RepositoryLeaseGuard | null = null;
    const cancelForLeaseLoss = (): void => {
      if (activeRuntimeTarget === null || leaseCancellationRequested) return;
      leaseCancellationRequested = true;
      void this.#runtime.cancelCodingTask({
        runtimeRunId: activeRuntimeTarget.runtimeRunId,
        operationId: `voxloom:${attempt.attemptId}:repository-lease-lost`,
      }).catch(() => {});
    };
    // A task inherits host control grants only when the turn that started it
    // was typed by a person; a missing source inbox fails closed.
    const sourceEvent = this.#registry.getInbox(task.sourceInboxId)?.event ?? null;
    const runtimeInput: CodingRuntimeTaskInput = {
      ...(sourceEvent === null || !humanTriggeredEvent(sourceEvent) ? {} : {
        hostGrant: {
          source: "coding_task" as const,
          sourceId: task.taskId,
          installationId: task.installationId,
          senderId: task.actorId,
          senderDisplayName: task.actorDisplayName,
          requestText: task.request,
        },
      }),
      taskId: task.taskId,
      correlationId: runtimeCorrelationId,
      sessionScopeId: `coding-task:${task.taskId}`,
      workspaceId: installation.workspaceId,
      instructionRevision: task.agentRevision,
      agentId: task.agentId,
      installationId: installation.installationId,
      skills: task.agentSnapshot.skills ?? [],
      repositoryRoot: workspace.rootPath,
      ...(permission.repositoryScope === undefined
        ? {}
        : {
            defaultRepositoryId: permission.repositoryScope.defaultRepositoryId,
            repositories: taskRepositories.map((item) => ({
              repositoryId: item.repositoryId,
              rootPath: item.rootPath,
              accessMode: item.accessMode,
            })),
          }),
      instructions: codingInstructions(
        task,
        permission.repositoryScope !== undefined,
      ),
      modelId: task.agentSnapshot.modelId,
      thinkingEffort: task.agentSnapshot.thinkingEffort ?? null,
      knowloomKbs: this.#registry.getAgent(task.agentId)?.knowloomKbs ?? [],
      message: task.request,
      ...(attachments === null || attachments.length === 0 ? {} : { attachments }),
      ...(files.length === 0 ? {} : { files }),
      taskBrief: task.taskBrief,
      limits: runtimeLimits(task),
      requiresWrite: task.authoritySnapshot.requiresWrite,
      executionTier: task.authoritySnapshot.executionTier,
      attemptId: attempt.attemptId,
      taskSpec: spec,
      taskSpecDigest: spec.specDigest,
      authorityDigest: permission.snapshotDigest,
      effectiveInputDigest,
      attemptInputs,
      ...(task.runtimeSessionId === ""
        ? {}
        : { existingSessionId: task.runtimeSessionId }),
      ...(task.parentRuntimeRunId === ""
        ? {}
        : { existingRunId: task.resumeId || task.parentRuntimeRunId }),
      ...(task.childRuntimeRunIds.length === 0
        ? {}
        : { existingChildRunIds: [...task.childRuntimeRunIds] }),
      ...(activationResendApproved && task.parentRuntimeRunId !== ""
        ? { allowActivationResend: true }
        : {}),
      ...(input.onPublicOutput === undefined
        ? {}
        : { onOutput: input.onPublicOutput }),
      onStarted: async (started) => {
        activeRuntimeTarget = {
          runtimeRunId: started.runtimeRunId,
          runtimeSessionId: started.runtimeSessionId,
        };
        if (repositoryLease?.lost) cancelForLeaseLoss();
        // A lease-expiry race can deliver this start callback after a newer
        // executor already settled the same runtime run terminally. The late
        // replay must not regress the settled records: the task row, its run
        // history, and the durable attempt Run stay exactly as the first
        // finisher wrote them.
        if (findReplayableTerminal(
          started.runtimeRunId,
          started.runtimeSessionId,
          "parent",
        ) !== null) {
          return;
        }
        const current = store.getCodingTask(task.taskId);
        if (
          current !== null &&
          (current.status === "running" || current.status === "cancelling")
        ) {
          store.transitionCodingTask({
            taskId: current.taskId,
            expectedRevision: current.revision,
            expectedStatus: current.status,
            nextStatus: current.status,
            updatedAt: this.#now(),
            eventType: "runtime.started",
            detail: started.replacement === undefined
              ? {}
              : {
                  replacementSourceRunId: started.replacement.sourceRunId,
                  replacementRunId: started.runtimeRunId,
                  replacementRequestId: started.replacement.requestId,
                },
            patch: {
              runtimeSessionId: started.runtimeSessionId,
              parentRuntimeRunId: started.runtimeRunId,
              resumeId: started.runtimeRunId,
            },
          });
        }
        store.recordCodingTaskRun({
          taskId: task.taskId,
          runtimeRunId: started.runtimeRunId,
          runtimeSessionId: started.runtimeSessionId,
          role: "parent",
          status: "running",
          receipt: started.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: started.replacement.sourceRunId,
                replacementRequestId: started.replacement.requestId,
              },
          createdAt: task.startedAt ?? this.#now(),
          updatedAt: this.#now(),
        });
        recordDurableRun({
          runtimeRunId: started.runtimeRunId,
          runtimeSessionId: started.runtimeSessionId,
          role: "parent",
          status: "running",
          receipt: started.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: started.replacement.sourceRunId,
                replacementRequestId: started.replacement.requestId,
              },
          ...(started.replacement === undefined
            ? {}
            : { replacesRuntimeRunId: started.replacement.sourceRunId }),
        });
      },
      onSessionPrepared: async (runtimeSessionId) => {
        const current = store.getCodingTask(task.taskId);
        if (
          current !== null &&
          (current.status === "running" || current.status === "cancelling") &&
          current.runtimeSessionId === ""
        ) {
          store.transitionCodingTask({
            taskId: current.taskId,
            expectedRevision: current.revision,
            expectedStatus: current.status,
            nextStatus: current.status,
            updatedAt: this.#now(),
            eventType: "runtime.session_prepared",
            detail: {},
            patch: { runtimeSessionId },
          });
        }
      },
    };
    repositoryLease = this.#acquireRepositoryLeases({
      attemptId: attempt.attemptId,
      repositories: taskRepositories,
      onLeaseLost: cancelForLeaseLoss,
    });
    let executionFailed = false;
    try {
    const result = await this.#runtime.runCodingTask(runtimeInput);
    repositoryLease?.assertOwned();
    const repositoryStatus = validateRepositoryResults(
      permission,
      result.repositoryResults,
      result.childRuns.length,
    );
    const resultStatus = result.status === "completed" && repositoryStatus !== null
      ? repositoryStatus
      : result.status;
    const publicPolicy = new PublicPathPolicy({
      roots: taskRepositories.map((item) => ({
        path: item.rootPath,
        displayName: item.displayName,
      })),
      systemRoots: machinePathRoots(this.#registry),
      knownSecrets: this.#knownSecrets(),
      discloseCodePaths: task.agentSnapshot.discloseCodePaths,
      allowedPathLiterals: [],
    });
    const publicSummary = publicPolicy.sanitize(
      (resultStatus === "cancelled"
        ? result.errorText || result.resultText
        : result.resultText || result.errorText),
    ).trim().slice(0, 6_000);
    if (result.correlationId !== runtimeCorrelationId) {
      throw new Error("Runtime returned a foreign coding task correlation");
    }
    const activationAttention =
      resultStatus === "waiting" &&
      result.errorText === ACTIVATION_RESEND_REQUIRED &&
      result.runtimeRunId === (task.resumeId || task.parentRuntimeRunId);
    if (!activationAttention) {
      store.recordCodingTaskRun({
        taskId: task.taskId,
        runtimeRunId: result.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "parent",
        status: resultStatus,
        receipt: {
          runtimeTaskId: result.runtimeTaskId,
          resultDigest: digest(result.resultText),
          errorDigest: digest(result.errorText),
          ...(result.repositoryResults === undefined
            ? {}
            : { repositoryResults: result.repositoryResults.map((item) => ({ ...item })) }),
          ...(result.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: result.replacement.sourceRunId,
                replacementRequestId: result.replacement.requestId,
              }),
        },
        createdAt: task.startedAt ?? this.#now(),
        updatedAt: this.#now(),
      });
      recordDurableRun({
        runtimeRunId: result.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "parent",
        status: executionStatus(resultStatus),
        receipt: {
          runtimeTaskId: result.runtimeTaskId,
          resultDigest: digest(result.resultText),
          errorDigest: digest(result.errorText),
          ...(result.repositoryResults === undefined
            ? {}
            : { repositoryResults: result.repositoryResults.map((item) => ({ ...item })) }),
          ...(result.replacement === undefined
            ? {}
            : {
                replacementSourceRunId: result.replacement.sourceRunId,
                replacementRequestId: result.replacement.requestId,
              }),
        },
        ...(result.replacement === undefined
          ? {}
          : { replacesRuntimeRunId: result.replacement.sourceRunId }),
        endedAt: this.#now(),
        ...(result.terminalDigest === undefined
          ? {}
          : { terminalDigest: result.terminalDigest }),
      });
    }
    const durableChildren = result.childRuns.map((child) => {
      const prior = store.getCodingTaskRun(task.taskId, child.runtimeRunId);
      const receipt = {
        ...(prior?.receipt ?? {}),
        ...child.receipt,
        ...(completedReceipt(prior?.receipt["integration"])
          ? { integration: prior?.receipt["integration"] }
          : {}),
        role: child.role,
        readOnly: child.readOnly,
        summary: child.summary,
      };
      store.recordCodingTaskRun({
        taskId: task.taskId,
        runtimeRunId: child.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "child",
        status: child.status,
        receipt,
        createdAt: prior?.createdAt ?? task.startedAt ?? this.#now(),
        updatedAt: this.#now(),
      });
      recordDurableRun({
        runtimeRunId: child.runtimeRunId,
        runtimeSessionId: result.runtimeSessionId,
        role: "child",
        status: executionStatus(child.status),
        receipt,
        endedAt: this.#now(),
      });
      return { ...child, receipt };
    });
    const current = store.getCodingTask(task.taskId);
    if (current === null) throw new Error(`coding task ${task.taskId} disappeared`);
    if (current.status === "running" || current.status === "cancelling") {
      store.transitionCodingTask({
        taskId: task.taskId,
        expectedRevision: current.revision,
        expectedStatus: current.status,
        nextStatus: current.status,
        updatedAt: this.#now(),
        eventType: "runtime.settled",
        detail: {
          status: resultStatus,
          childCount: result.childRuns.length,
          ...(activationAttention ? { attention: "activation_resend_required" } : {}),
        },
        patch: {
          runtimeSessionId: result.runtimeSessionId,
          parentRuntimeRunId: result.runtimeRunId,
          resumeId: result.resumeId ?? result.runtimeRunId,
          childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
        },
      });
    }
    const runtimeSettledTask = store.getCodingTask(task.taskId);
    const executorTerminal = {
      ...(result.codingResult === undefined
        ? {}
        : {
          codingResult: result.codingResult,
          terminalDigest: result.terminalDigest ?? canonicalDigest(result.codingResult),
        }),
      ...(result.repositoryResults === undefined
        ? {}
        : { repositoryResults: result.repositoryResults.map((item) => ({ ...item })) }),
    };
    if (runtimeSettledTask?.status === "cancelling") {
      return {
        status: "cancelled",
        resultText: result.resultText,
        errorText: "cancelled by the originating user",
        publicSummary,
        integrationState: "pending",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
        ...executorTerminal,
      };
    }
    if (resultStatus === "failed") {
      return {
        status: "failed",
        resultText: result.resultText,
        errorText: result.errorText || "Runtime coding task failed",
        publicSummary,
        integrationState: "pending",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
        ...executorTerminal,
      };
    }
    if (resultStatus === "cancelled") {
      return {
        status: "cancelled",
        resultText: result.resultText,
        errorText: result.errorText,
        publicSummary,
        integrationState: "pending",
        completedAt: this.#now(),
        ...(result.resumeId === undefined ? {} : { resumeId: result.resumeId }),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
        ...executorTerminal,
      };
    }
    if (resultStatus === "waiting" || resultStatus === "partial") {
      return {
        status: resultStatus,
        resultText: result.resultText,
        errorText: result.errorText,
        publicSummary,
        integrationState: "pending",
        completedAt: this.#now(),
        resumeId: result.resumeId ?? result.runtimeRunId,
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
        ...executorTerminal,
      };
    }
    const integration = await this.#integration.integrate({
      installationId: installation.installationId,
      runtimeTaskId: result.runtimeTaskId,
      children: durableChildren,
    });
    repositoryLease?.assertOwned();
    for (const child of integration.children) {
      const prior = store.getCodingTaskRun(task.taskId, child.runtimeRunId);
      if (prior === null) continue;
      store.recordCodingTaskRun({
        ...prior,
        receipt: { ...child.receipt },
        updatedAt: this.#now(),
      });
    }
    if (integration.state === "conflict") {
      const integratedPublicSummary = appendIntegrationArtifacts(
        publicSummary,
        integration.children,
        publicPolicy,
      );
      return {
        status: "failed",
        resultText: result.resultText,
        errorText: integration.errorText || "coding integration conflicted",
        publicSummary: integratedPublicSummary,
        integrationState: "conflict",
        completedAt: this.#now(),
        childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
        ...executorTerminal,
      };
    }
    const integratedPublicSummary = appendIntegrationArtifacts(
      publicSummary,
      integration.children,
      publicPolicy,
    );
    const closure = integrationClosure(integration.children, publicPolicy);
    return {
      status: "completed",
      resultText: result.resultText,
      errorText: "",
      publicSummary: integratedPublicSummary,
      evidence: closure.evidence,
      artifacts: closure.artifacts,
      integrationState: "completed",
      completedAt: this.#now(),
      childRuntimeRunIds: result.childRuns.map((child) => child.runtimeRunId),
      ...executorTerminal,
    };
    } catch (error) {
      executionFailed = true;
      throw error;
    } finally {
      const leaseLost = repositoryLease?.lost ?? false;
      repositoryLease?.release();
      if (leaseLost && !executionFailed) {
        throw new Error("coding repository lease was lost during execution");
      }
    }
  }

  async cancel(input: { task: CodingTaskRecord }): Promise<void> {
    if (input.task.parentRuntimeRunId === "") return;
    await this.#runtime.cancelCodingTask({
      runtimeRunId: input.task.parentRuntimeRunId,
      operationId: `voxloom:${input.task.taskId}:cancel`,
    });
  }

  #acquireRepositoryLeases(input: {
    attemptId: string;
    repositories: readonly ResolvedTaskRepository[];
    onLeaseLost: () => void;
  }): RepositoryLeaseGuard | null {
    if (
      !input.repositories.some((item) => item.accessMode === "controlled_write")
    ) {
      return null;
    }
    const repositoryIdentities = input.repositories.map((item) =>
      codingRepositoryIdentity(item.rootPath)
    );
    const owner = `coding:${input.attemptId}:${randomUUID()}`;
    const acquired = this.#registry.acquireCodingRepositoryLeases({
      repositoryIdentities,
      owner,
      now: this.#now(),
      leaseMs: this.#repositoryLeaseMs,
    });
    if (acquired === null) {
      throw new CodingRepositoryBusyError();
    }
    let leaseLost = false;
    let released = false;
    const markLeaseLost = (): void => {
      if (leaseLost || released) return;
      leaseLost = true;
      try {
        input.onLeaseLost();
      } catch {
        // The ownership check below remains authoritative even if cancellation
        // notification itself fails.
      }
    };
    const heartbeat = setInterval(() => {
      try {
        if (this.#registry.renewCodingRepositoryLeases({
          repositoryIdentities,
          owner,
          now: this.#now(),
          leaseMs: this.#repositoryLeaseMs,
        }) === null) {
          markLeaseLost();
        }
      } catch {
        markLeaseLost();
      }
    }, Math.max(25, Math.floor(this.#repositoryLeaseMs / 3)));
    heartbeat.unref?.();
    return {
      get lost() {
        return leaseLost;
      },
      assertOwned() {
        if (leaseLost) {
          throw new Error("coding repository lease was lost during execution");
        }
      },
      release: () => {
        if (released) return;
        released = true;
        clearInterval(heartbeat);
        this.#registry.releaseCodingRepositoryLeases({ repositoryIdentities, owner });
      },
    };
  }
}

export class CodingRepositoryBusyError extends Error {
  readonly code = "coding_repository_busy";
  readonly retryable = true;

  constructor() {
    super("coding repository scope is busy; retry the same durable attempt");
    this.name = "CodingRepositoryBusyError";
  }
}

function resolveTaskRepositories(input: {
  registry: Registry;
  runtime: CodingRuntimePort;
  installation: ConversationInstallation;
  permission: CodingPermissionSnapshot;
  defaultWorkspace: {
    codingWorkspaceId: string;
    rootPath: string;
    displayName: string;
  };
}): ResolvedTaskRepository[] {
  const scope = input.permission.repositoryScope;
  if (scope === undefined) {
    return [{
      repositoryId: input.defaultWorkspace.codingWorkspaceId,
      rootPath: input.defaultWorkspace.rootPath,
      displayName: input.defaultWorkspace.displayName,
      accessMode: input.permission.accessMode,
    }];
  }
  if (input.permission.schemaVersion !== "voxloom.coding-permission-snapshot.v2") {
    throw new Error("coding repository scope has no V2 permission identity");
  }
  const capability = input.runtime.capabilities?.repositoryScopeV1;
  if (
    capability === undefined ||
    scope.repositories.length < 1 ||
    scope.repositories.length > Math.min(16, capability.maxRepositories)
  ) {
    throw new Error("coding executor does not support the frozen repository scope");
  }
  if (
    scope.defaultRepositoryId !== input.defaultWorkspace.codingWorkspaceId ||
    !scope.repositories.some((item) =>
      item.codingWorkspaceId === scope.defaultRepositoryId
    )
  ) {
    throw new Error("coding repository scope default changed after admission");
  }
  const bindings = (
    input.installation as ConversationInstallation & {
      repositoryBindings?: readonly {
        bindingId: string;
        codingWorkspaceId: string;
        revision: number;
        accessMode: "read_only" | "controlled_write";
      }[];
    }
  ).repositoryBindings ?? [];
  const seen = new Set<string>();
  return scope.repositories.map((frozen) => {
    if (seen.has(frozen.codingWorkspaceId)) {
      throw new Error("coding repository scope contains duplicate repositories");
    }
    seen.add(frozen.codingWorkspaceId);
    const binding = bindings.find((item) => item.bindingId === frozen.bindingId);
    const workspace = input.registry.getCodingWorkspace(frozen.codingWorkspaceId);
    if (
      binding === undefined ||
      binding.codingWorkspaceId !== frozen.codingWorkspaceId ||
      binding.revision !== frozen.bindingRevision ||
      (frozen.accessMode === "controlled_write" &&
        binding.accessMode !== "controlled_write") ||
      workspace === null ||
      !workspace.enabled ||
      workspace.revision !== frozen.codingWorkspaceRevision ||
      digest(realpathSync(workspace.rootPath)) !== frozen.rootDigest
    ) {
      throw new Error("coding repository scope authority changed after admission");
    }
    return {
      repositoryId: frozen.codingWorkspaceId,
      rootPath: workspace.rootPath,
      displayName: frozen.displayName ?? workspace.displayName,
      accessMode: frozen.accessMode,
    };
  });
}

function codingRepositoryIdentity(rootPath: string): string {
  const canonicalRoot = realpathSync(rootPath);
  const dotGit = join(canonicalRoot, ".git");
  let gitMetadata: ReturnType<typeof statSync>;
  try {
    gitMetadata = statSync(dotGit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return canonicalRoot;
    throw error;
  }
  let gitDir: string;
  if (gitMetadata.isDirectory()) {
    gitDir = realpathSync(dotGit);
  } else if (gitMetadata.isFile()) {
    const match = /^gitdir:\s*(.+?)\s*$/u.exec(readFileSync(dotGit, "utf8").trim());
    if (match?.[1] === undefined || match[1].trim() === "") {
      throw new Error("coding repository has invalid Git directory metadata");
    }
    const referenced = match[1].trim();
    gitDir = realpathSync(
      isAbsolute(referenced) ? referenced : resolve(canonicalRoot, referenced),
    );
  } else {
    throw new Error("coding repository has unsupported Git directory metadata");
  }
  const commonDirFile = join(gitDir, "commondir");
  try {
    const commonDir = readFileSync(commonDirFile, "utf8").trim();
    if (commonDir === "") {
      throw new Error("coding repository has invalid Git common directory metadata");
    }
    return realpathSync(
      isAbsolute(commonDir) ? commonDir : resolve(gitDir, commonDir),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return gitDir;
    throw error;
  }
}

function validateRepositoryResults(
  permission: CodingPermissionSnapshot,
  results: readonly CodingRuntimeRepositoryResult[] | undefined,
  childCount: number,
): "partial" | "failed" | null {
  const scope = permission.repositoryScope;
  if (scope === undefined) {
    if (results !== undefined) {
      throw new Error("Runtime returned repository results for a legacy task");
    }
    return null;
  }
  if (scope.repositories.length > 1 && childCount > 0) {
    throw new Error("multi-repository Runtime execution returned unsupported child Runs");
  }
  if (results === undefined || results.length !== scope.repositories.length) {
    throw new Error("Runtime repository results do not cover the frozen scope");
  }
  const expected = new Set(scope.repositories.map((item) => item.codingWorkspaceId));
  const seen = new Set<string>();
  for (const result of results) {
    if (!expected.has(result.repositoryId) || seen.has(result.repositoryId)) {
      throw new Error("Runtime repository results differ from the frozen scope");
    }
    seen.add(result.repositoryId);
  }
  if (results.some((item) => repositorySettlementStatus(item) === "failed")) return "failed";
  if (results.some((item) => repositorySettlementStatus(item) === "partial")) return "partial";
  return null;
}

function integrationClosure(
  children: ReadonlyArray<{ receipt: Record<string, unknown> }>,
  policy: PublicPathPolicy,
): { evidence: CodingEvidence[]; artifacts: CodingArtifact[] } {
  const evidence: CodingEvidence[] = [];
  const artifacts: CodingArtifact[] = [];
  const seen = new Set<string>();
  for (const child of children) {
    const integration = recordValue(child.receipt["integration"]);
    const status = String(integration?.["status"] ?? "").toLowerCase();
    if (status !== "merged" && status !== "committed") continue;
    const commit = ["commit", "mergedHead", "merged_head"]
      .map((key) => String(integration?.[key] ?? "").trim())
      .find((value) => /^[0-9a-f]{7,64}$/iu.test(value));
    if (commit !== undefined && !seen.has(`commit:${commit}`)) {
      seen.add(`commit:${commit}`);
      const commitDigest = digest(commit);
      evidence.push({
        kind: "commit",
        label: "已验证的集成提交",
        locator: commit,
        digest: commitDigest,
      });
      artifacts.push({
        kind: "commit",
        label: "集成提交",
        reference: commit,
        digest: commitDigest,
      });
    }
    const branch = String(child.receipt["branch"] ?? "").trim();
    if (isSafeGitRef(branch) && !seen.has(`branch:${branch}`)) {
      seen.add(`branch:${branch}`);
      const publicBranch = policy.sanitize(branch);
      artifacts.push({
        kind: "other",
        label: "集成分支",
        reference: publicBranch,
        digest: digest(publicBranch),
      });
    }
  }
  return { evidence, artifacts };
}

function appendIntegrationArtifacts(
  summary: string,
  children: ReadonlyArray<{ receipt: Record<string, unknown> }>,
  policy: PublicPathPolicy,
): string {
  const lines = new Set<string>();
  for (const child of children) {
    const integration = recordValue(child.receipt["integration"]);
    const status = String(integration?.["status"] ?? "").toLowerCase();
    if (status !== "merged" && status !== "committed") continue;
    const commit = ["commit", "mergedHead", "merged_head"]
      .map((key) => String(integration?.[key] ?? "").trim())
      .find((value) => /^[0-9a-f]{7,64}$/iu.test(value));
    if (commit !== undefined) lines.add(`集成提交: ${commit}`);
    const branch = String(child.receipt["branch"] ?? "").trim();
    if (isSafeGitRef(branch)) lines.add(`集成分支: ${policy.sanitize(branch)}`);
  }
  if (lines.size === 0) return Array.from(summary).slice(0, 6_000).join("");
  const artifacts = [...lines].join("\n");
  const baseLimit = Math.max(0, 6_000 - Array.from(artifacts).length - 1);
  const base = Array.from(summary).slice(0, baseLimit).join("").trimEnd();
  return base === "" ? artifacts : `${base}\n${artifacts}`;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function completedReceipt(value: unknown): boolean {
  const receipt = recordValue(value);
  const status = String(receipt?.["status"] ?? "").toLowerCase();
  return status === "merged" || status === "committed";
}

function isSafeGitRef(value: string): boolean {
  return /^(?![./])(?!.*(?:\.\.|\/\/|@\{|\\|\s))[A-Za-z0-9][A-Za-z0-9._/-]{0,255}(?<![/.])$/u
    .test(value);
}

function runtimeLimits(task: CodingTaskRecord): CodingRuntimeLimits {
  const limits: CodingRuntimeLimits = {};
  if (task.authoritySnapshot.limits.maxToolCallsPerTask !== null) {
    limits.max_effects = task.authoritySnapshot.limits.maxToolCallsPerTask;
  }
  if (task.authoritySnapshot.limits.maxTaskRuntimeSeconds !== null) {
    limits.max_wall_seconds = task.authoritySnapshot.limits.maxTaskRuntimeSeconds;
  }
  return limits;
}

function codingInstructions(
  task: CodingTaskRecord,
  explicitRepositoryScope = false,
): string[] {
  if (task.executorKind === "aerie") {
    return [
      task.agentSnapshot.instructions,
      AUTHORIZED_CODING_AUTONOMY,
      [
        "Execute this durable coding task in the bound repository context and verify the result before completion.",
        task.authoritySnapshot.requiresWrite
          ? "Implement the requested change directly in the bound repository, run relevant verification, and finish with a commit."
          : "Keep the repository unchanged and return concise source-grounded comments with the evidence needed to support each conclusion. Do not wait for Plan approval; execute with the available tools.",
        "Do not expose absolute filesystem paths, credentials, or other private executor details in the result.",
      ].join("\n"),
    ];
  }
  const limits = task.authoritySnapshot.limits;
  const constraints: string[] = [];
  if (!explicitRepositoryScope && limits.maxChildAgentsPerTask !== null) {
    constraints.push(
      `Spawn at most ${limits.maxChildAgentsPerTask} child AgentRuns for this task.`,
    );
  }
  if (!explicitRepositoryScope && limits.maxChildRuntimeSeconds !== null) {
    constraints.push(
      `Pass max_wall_seconds=${limits.maxChildRuntimeSeconds} in every agent_task.spawn limits object.`,
    );
  }
  if (limits.maxToolCallsPerTask !== null) {
    constraints.push(
      `The Host enforces at most ${limits.maxToolCallsPerTask} write effects for the parent.`,
    );
  }
  return [
    task.agentSnapshot.instructions,
    AUTHORIZED_CODING_AUTONOMY,
    [
      "Execute this durable coding task and verify the result before completion.",
      "Do not wait for Plan approval; execute with the available tools.",
      ...(explicitRepositoryScope
        ? [
            "Use only Runtime-governed tools and select the intended repository on every repository tool call.",
            "Apply controlled writes directly in the selected repositories; never write to a read-only repository.",
            "Do not spawn child AgentRuns for this repository scope.",
            "Verify every selected repository and report incomplete or failed repository work explicitly.",
          ]
        : [
            "Use only Runtime-governed tools. Use agent_task.spawn/list/wait/cancel for fan-out.",
            "Delegate repository writes to build.isolated children; do not edit the parent repository directly.",
            "Wait for every spawned child and report partial or failed children explicitly.",
          ]),
      ...constraints,
    ].join("\n"),
  ];
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function executionStatus(value: string): CodingExecutionStatus {
  if (value === "completed" || value === "partial") return "succeeded";
  if (value === "waiting") return "waiting_input";
  if (value === "cancelled") return "cancelled";
  if (value === "timed_out") return "timed_out";
  return "failed";
}
