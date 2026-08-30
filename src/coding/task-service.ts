import { realpathSync } from "node:fs";

import type {
  AgentDefinition,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import type {
  CodingAttemptScheduleRecord,
  CodingTaskScheduleAdmission,
  CodingTaskScheduleRecord,
  InboxRecord,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { CodingTaskBrief, CodingTaskRecord } from "./task-model.ts";
import {
  initialAttemptId,
  permissionSnapshotId,
  taskSpecId,
  type CodingAcceptanceDelivery,
  type CodingAttemptInput,
  type CodingPermissionSnapshot,
  type CodingTaskAttempt,
  type CodingTaskReference,
  type CodingTaskSpec,
  type LogicalCodingTask,
} from "./task-attempt-model.ts";
import { materializeCodingTaskCompletionEffects } from "./notification-service.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { retainCodingTaskContext } from "./task-context.ts";
import { canonicalDigest, canonicalJson, sha256Text } from "./canonical-digest.ts";
import { ACTIVATION_RESEND_REQUIRED } from "../runtime/coding-task-runtime.ts";
import { CodingTaskOutboxReconciler } from "./task-outbox-reconciler.ts";
import { projectCodingTaskReference } from "../dispatch/task-admission-service.ts";

export interface CodingTaskSchedulePort {
  getCodingWorkspace?(codingWorkspaceId: string): CodingWorkspaceDefinition | null;
  ensureCodingTaskSchedule(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
  getCodingTaskSchedule?(taskId: string): CodingTaskScheduleRecord | null;
  requeueFailedCodingTask?(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
  requestCodingTaskCancellation?(taskId: string, now: number): {
    status: "cancel_requested" | "cancelled" | string;
  };
  ensureCodingNotificationSchedule?(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
  getCodingNotificationSchedule?(taskId: string): unknown | null;
  ensureCodingTaskMessageSchedule?(input: {
    taskId: string;
    kind: "acceptance" | "completion_group" | "completion_direct";
    installationId: string;
    status: "pending" | "blocked";
    availableAt: number;
  }): unknown;
  getCodingTaskMessageSchedule?(
    taskId: string,
    kind: "acceptance" | "completion_group" | "completion_direct",
  ): unknown | null;
  releaseCodingTaskCompletionSchedules?(taskId: string, now: number): number;
  deleteCodingTaskCompletionSchedules?(taskId: string): number;
  admitCodingTaskSchedule?(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
    claim?: {
      owner: string;
      now: number;
      leaseMs: number;
      maxConcurrentTasks: number | null;
    };
  }): CodingTaskScheduleAdmission;
  deferOwnedCodingTaskSchedule?(
    taskId: string,
    owner: string,
    now: number,
  ): CodingTaskScheduleRecord;
  ensureCodingAttemptSchedule?(input: {
    attemptId: string;
    installationId: string;
    availableAt: number;
  }): CodingAttemptScheduleRecord;
  getCodingAttemptSchedule?(attemptId: string): CodingAttemptScheduleRecord | null;
  resumeCodingAttemptSchedule?(
    attemptId: string,
    availableAt: number,
  ): CodingAttemptScheduleRecord;
  ensureCodingDeliverySchedule?(input: {
    deliveryId: string;
    attemptId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
}

export interface CodingTaskAdmissionResult {
  task: CodingTaskRecord;
  schedule: CodingTaskScheduleRecord;
  attempt: CodingTaskAttempt;
  attemptSchedule: CodingAttemptScheduleRecord;
  disposition:
    | "background_queued"
    | "foreground_owned"
    | "foreground_deferred"
    | "existing";
}

export function codingTaskIdForInbox(inboxId: string): string {
  if (inboxId.trim() === "") throw new Error("source inbox id is required");
  return `coding-task:${inboxId}`;
}

function recoveryAcknowledgement(task: CodingTaskRecord): string {
  const steps = task.taskBrief.steps
    .map((step, index) => `${index + 1}. ${step}`)
    .join("\n");
  const detail = steps === "" ? "" : `\n\n初步拆解：\n${steps}`;
  const completion = task.conversationKind === "direct"
    ? "任务完成后我会在这里发送详细结果。"
    : "任务完成后我会在群里提醒你，详细结果发到单聊。";
  return `前台执行未能继续，任务已转入后台恢复。\n\n我的理解：${task.taskBrief.intention}${detail}\n\n${completion}`;
}

export class CodingTaskService {
  constructor(
    private readonly schedule: CodingTaskSchedulePort,
    private readonly workspaces: WorkspaceManager,
    private readonly executor: {
      executorKind: CodingTaskRecord["executorKind"];
      executorIdentity: string;
      knownSecrets?: () => readonly string[];
    } = { executorKind: "runtime", executorIdentity: "" },
  ) {}

  admit(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    codingWorkspace: CodingWorkspaceDefinition;
    brief?: CodingTaskBrief;
    acknowledgement?: string;
    messageProtocolVersion?: 1 | 2;
    completionDelivery?: CodingTaskRecord["completionDelivery"];
    requiresWrite?: boolean;
    referenceResultIds?: string[];
    scheduleClaim?: {
      owner: string;
      now: number;
      leaseMs: number;
      maxConcurrentTasks: number | null;
    };
    admittedAt: number;
  }): CodingTaskRecord {
    const { installation, inbox, agent, codingWorkspace, admittedAt } = input;
    if (!Number.isSafeInteger(admittedAt) || admittedAt < 0) {
      throw new Error("coding task admission time is invalid");
    }
    if (
      installation.state !== "active" ||
      !installation.enabled ||
      installation.agentId !== agent.agentId ||
      inbox.event.connectionId !== installation.connectionId ||
      inbox.event.conversationId !== installation.conversationId ||
      (inbox.event.conversationKind !== "group" &&
        inbox.event.conversationKind !== "direct")
    ) {
      throw new Error("coding task admission does not match its installation");
    }
    if (!agent.enabled || !agent.capabilityPacks.includes("coding")) {
      throw new Error("Agent does not grant coding capability");
    }
    if (
      !codingWorkspace.enabled ||
      installation.codingWorkspaceId !== codingWorkspace.codingWorkspaceId
    ) {
      throw new Error("installation has no active coding workspace");
    }
    const taskId = codingTaskIdForInbox(inbox.inboxId);
    const store = this.workspaces.open(installation);
    const existing = store.getCodingTask(taskId);
    if (existing !== null) {
      this.#admitSchedule(
        taskId,
        installation.installationId,
        existing.admittedAt,
        input.scheduleClaim,
      );
      if (existing.messageProtocolVersion === 2 && input.acknowledgement !== undefined) {
        this.#ensureAcceptance(
          store,
          existing,
          input.acknowledgement,
          existing.admittedAt,
        );
      }
      this.#reconcileAttemptOutbox(installation, admittedAt);
      return existing;
    }
    const agentSnapshot = {
      displayName: agent.displayName,
      instructions: agent.instructions,
      modelId: agent.modelId,
      capabilityPacks: [...agent.capabilityPacks],
      codingExecutionMode: agent.codingExecutionMode,
      limits: { ...agent.limits },
    };
    const authoritySnapshot = {
      capabilities: ["coding"] as ["coding"],
      requiresWrite: input.requiresWrite ?? true,
      limits: { ...agent.limits },
      toolCatalogDigest: sha256Text(
        canonicalJson([
          "runtime.coding.v3",
          "managed_command",
          "local_git",
          "agent_task",
        ]),
      ),
      knowledgeRevisions: store.activeStaticBundleRevisions(),
    };
    const taskBrief = input.brief ?? {
      schemaVersion: "voxloom.coding-task-brief.v1" as const,
      intention: "",
      steps: [],
      deliverables: [],
      source: "fallback" as const,
    };
    const publicPolicy = new PublicPathPolicy({
      roots: [{
        path: codingWorkspace.rootPath,
        displayName: codingWorkspace.displayName,
      }],
      knownSecrets: this.executor.knownSecrets?.() ?? [],
    });
    const publicProjection = {
      schemaVersion: "voxloom.coding-public-projection.v1" as const,
      intention: publicPolicy.sanitize(taskBrief.intention).slice(0, 2_000),
      status: "queued" as const,
      summary: publicPolicy.sanitize(inbox.event.text).slice(0, 2_000),
      resumable: false,
    };
    const codingWorkspaceRootDigest = sha256Text(
      realpathSync(codingWorkspace.rootPath),
    );
    const pending: CodingTaskRecord = {
      taskId,
      installationId: installation.installationId,
      sourceInboxId: inbox.inboxId,
      connectionId: installation.connectionId,
      conversationId: installation.conversationId,
      conversationKind: inbox.event.conversationKind,
      actorId: inbox.event.senderId,
      actorDisplayName: inbox.event.senderDisplayName,
      request: inbox.event.text,
      requestDigest: sha256Text(inbox.event.text),
      agentId: agent.agentId,
      agentRevision: agent.revision,
      agentSnapshot,
      agentSnapshotDigest: canonicalDigest(agentSnapshot),
      codingWorkspaceId: codingWorkspace.codingWorkspaceId,
      codingWorkspaceRevision: codingWorkspace.revision,
      codingWorkspaceRootDigest,
      authoritySnapshot,
      executionMode: agent.codingExecutionMode,
      taskBrief,
      taskBriefDigest:
        taskBrief.intention === "" ? "" : canonicalDigest(taskBrief),
      messageProtocolVersion:
        input.messageProtocolVersion ??
        (input.acknowledgement === undefined ? 1 : 2),
      completionDelivery:
        input.completionDelivery ?? "proactive_required",
      status: "queued",
      executorKind: this.executor.executorKind,
      executorIdentity: this.executor.executorIdentity,
      attemptCount: 0,
      revision: 1,
      runtimeSessionId: "",
      parentRuntimeRunId: "",
      resumeId: "",
      childRuntimeRunIds: [],
      integrationState: "pending",
      resultText: "",
      errorText: "",
      notificationState: "pending",
      publicProjection,
      publicProjectionDigest: canonicalDigest(publicProjection),
      admittedAt,
      startedAt: null,
      completedAt: null,
      updatedAt: admittedAt,
    };
    const acceptanceEffect = input.acknowledgement === undefined
      ? undefined
      : {
          taskId,
          kind: "acceptance" as const,
          state: "pending" as const,
          attemptCount: 0,
          content: publicPolicy.sanitize(input.acknowledgement),
          providerReceipt: "",
          lastError: "",
          revision: 1,
          updatedAt: admittedAt,
        };
    const record = store.createCodingTask(pending, acceptanceEffect);
    const attemptAdmission = this.#buildInitialAttemptAdmission({
      store,
      record,
      codingWorkspace,
      publicPolicy,
      acknowledgement: input.acknowledgement ?? "收到，任务已受理。",
      referenceResultIds: input.referenceResultIds ?? [],
      admittedAt,
    });
    store.admitCodingTaskAttempt({
      ...attemptAdmission,
      scheduleAvailableAt: admittedAt,
    });
    this.#reconcileAttemptOutbox(installation, admittedAt);
    retainCodingTaskContext(store, record, "accepted", admittedAt);
    this.#admitSchedule(
      taskId,
      installation.installationId,
      admittedAt,
      input.scheduleClaim,
    );
    if (record.messageProtocolVersion === 2 && input.acknowledgement !== undefined) {
      this.#ensureAcceptance(store, record, input.acknowledgement, admittedAt);
    }
    return record;
  }

  admitForIntake(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    codingWorkspace: CodingWorkspaceDefinition;
    brief: CodingTaskBrief;
    backgroundAcknowledgement: string;
    workerId: string;
    leaseMs: number;
    requiresWrite?: boolean;
    referenceResultIds?: string[];
    admittedAt: number;
  }): CodingTaskAdmissionResult {
    const foreground = input.agent.codingExecutionMode === "foreground";
    const existing = this.workspaces
      .open(input.installation)
      .getCodingTask(codingTaskIdForInbox(input.inbox.inboxId));
    const task = this.admit({
      installation: input.installation,
      inbox: input.inbox,
      agent: input.agent,
      codingWorkspace: input.codingWorkspace,
      brief: input.brief,
      ...(foreground
        ? {}
        : { acknowledgement: input.backgroundAcknowledgement }),
      messageProtocolVersion: 2,
      completionDelivery: foreground
        ? "source_stream_pending"
        : "proactive_required",
      requiresWrite: input.requiresWrite ?? true,
      ...(input.referenceResultIds === undefined
        ? {}
        : { referenceResultIds: input.referenceResultIds }),
      ...(foreground
        ? { scheduleClaim: {
            owner: input.workerId,
            now: input.admittedAt,
            leaseMs: input.leaseMs,
            maxConcurrentTasks: input.agent.limits.maxConcurrentTasks,
          } }
        : {}),
      admittedAt: input.admittedAt,
    });
    const schedule = this.schedule.getCodingTaskSchedule?.(task.taskId) as
      | CodingTaskScheduleRecord
      | null
      | undefined;
    if (schedule === null || schedule === undefined) {
      throw new Error("coding task schedule was not persisted");
    }
    const disposition = existing !== null
      ? "existing"
      : foreground
      ? schedule.status === "running" && schedule.leaseOwner === input.workerId
        ? "foreground_owned"
        : "foreground_deferred"
      : "background_queued";
    const logicalTask = this.workspaces.open(input.installation)
      .getLogicalCodingTask(task.taskId);
    if (logicalTask === null) {
      throw new Error("coding logical task admission was not persisted");
    }
    const attempt = this.workspaces.open(input.installation)
      .getCodingTaskAttempt(logicalTask.latestAttemptId);
    const attemptSchedule = attempt === null
      ? null
      : this.schedule.getCodingAttemptSchedule?.(attempt.attemptId);
    if (attempt === null || attemptSchedule === null || attemptSchedule === undefined) {
      throw new Error("coding attempt admission was not materialized");
    }
    return { task, schedule, attempt, attemptSchedule, disposition };
  }

  deferForegroundToBackground(input: {
    installation: ConversationInstallation;
    taskId: string;
    owner: string;
    acknowledgement: string;
    now: number;
  }): CodingTaskRecord {
    const store = this.workspaces.open(input.installation);
    let task = store.getCodingTask(input.taskId);
    if (task === null) throw new Error(`coding task ${input.taskId} not found`);
    if (task.completionDelivery !== "proactive_required") {
      task = store.transitionCodingTask({
        taskId: task.taskId,
        expectedRevision: task.revision,
        expectedStatus: task.status,
        nextStatus: task.status,
        updatedAt: input.now,
        eventType: "foreground.deferred",
        detail: {},
        patch: { completionDelivery: "proactive_required" },
      });
    }
    const schedule = this.schedule.getCodingTaskSchedule?.(task.taskId);
    if (schedule?.status === "running" && schedule.leaseOwner === input.owner) {
      const defer = this.schedule.deferOwnedCodingTaskSchedule;
      if (defer === undefined) {
        throw new Error("coding task schedule does not support foreground deferral");
      }
      defer.call(this.schedule, task.taskId, input.owner, input.now);
    }
    this.#ensureAcceptance(store, task, input.acknowledgement, input.now);
    return store.getCodingTask(task.taskId)!;
  }

  #buildInitialAttemptAdmission(input: {
    store: ReturnType<WorkspaceManager["open"]>;
    record: CodingTaskRecord;
    codingWorkspace: CodingWorkspaceDefinition;
    publicPolicy: PublicPathPolicy;
    acknowledgement: string;
    referenceResultIds: string[];
    admittedAt: number;
  }): {
    task: LogicalCodingTask;
    attempt: CodingTaskAttempt;
    permission: CodingPermissionSnapshot;
    spec: CodingTaskSpec;
    references: CodingTaskReference[];
    initialInput: CodingAttemptInput;
    acceptanceDelivery: CodingAcceptanceDelivery;
  } {
    const { record, admittedAt } = input;
    const firstAttemptId = initialAttemptId(record.taskId);
    const referenceIds = [...new Set(input.referenceResultIds)];
    if (referenceIds.length > 8 || referenceIds.some((id) => id.trim() === "")) {
      throw new Error("coding task result references are invalid");
    }
    const references = referenceIds.map((id) => {
      const result = input.store.getCodingTaskResult(id);
      if (result === null) throw new Error(`coding task result ${id} not found`);
      const sourceAttempt = input.store.getCodingTaskAttempt(result.attemptId);
      const sourceTask = sourceAttempt === null
        ? null
        : input.store.getLogicalCodingTask(sourceAttempt.taskId);
      if (
        sourceAttempt === null ||
        sourceTask === null ||
        sourceTask.installationId !== record.installationId
      ) {
        throw new Error("coding task result reference belongs to another installation");
      }
      return projectCodingTaskReference({
        taskId: sourceTask.taskId,
        result,
        pathPolicy: input.publicPolicy,
      });
    });
    const permissionBase: Omit<CodingPermissionSnapshot, "snapshotDigest"> = {
      permissionSnapshotId: permissionSnapshotId(firstAttemptId),
      attemptId: firstAttemptId,
      accessMode: record.authoritySnapshot.requiresWrite
        ? "controlled_write"
        : "read_only",
      capabilities: ["coding"],
      limits: { ...record.authoritySnapshot.limits },
      codingWorkspaceId: record.codingWorkspaceId,
      codingWorkspaceRevision: record.codingWorkspaceRevision,
      codingWorkspaceRootDigest: record.codingWorkspaceRootDigest,
      toolCatalogDigest: record.authoritySnapshot.toolCatalogDigest,
      knowledgeRevisions: record.authoritySnapshot.knowledgeRevisions.map((item) => ({
        ...item,
      })),
      authorizedBy: record.actorId,
      authorizedAt: admittedAt,
      expiresAt: null,
    };
    const permission: CodingPermissionSnapshot = {
      ...permissionBase,
      snapshotDigest: canonicalDigest(permissionBase),
    };
    const task: LogicalCodingTask = {
      taskId: record.taskId,
      installationId: record.installationId,
      conversationSessionId: `${record.installationId}:foreground`,
      sourceInboxId: record.sourceInboxId,
      connectionId: record.connectionId,
      conversationId: record.conversationId,
      conversationKind: record.conversationKind,
      actorId: record.actorId,
      actorDisplayName: record.actorDisplayName,
      intention: record.publicProjection.intention,
      intentionDigest: sha256Text(record.publicProjection.intention),
      codingWorkspaceId: record.codingWorkspaceId,
      executionMode: record.executionMode,
      status: "open",
      latestAttemptId: firstAttemptId,
      createdAt: admittedAt,
      closedAt: null,
    };
    const attempt: CodingTaskAttempt = {
      attemptId: firstAttemptId,
      taskId: record.taskId,
      attemptNumber: 1,
      continuesAttemptId: null,
      status: "queued",
      taskSpecId: taskSpecId(firstAttemptId),
      permissionSnapshotId: permission.permissionSnapshotId,
      executorKind: record.executorKind,
      executorIdentity: record.executorIdentity,
      currentRunId: null,
      resultId: null,
      waitingPromptId: null,
      revision: 1,
      queuedAt: admittedAt,
      startedAt: null,
      endedAt: null,
      updatedAt: admittedAt,
    };
    const requestedOutputs: CodingTaskSpec["requestedOutputs"] = ["answer"];
    if (record.authoritySnapshot.requiresWrite) requestedOutputs.push("patch");
    const deliverables = record.taskBrief.deliverables.join(" ");
    if (/\bcommit\b|提交/iu.test(deliverables)) requestedOutputs.push("commit");
    if (/\bPR\b|pull[ -]?request|合并请求/iu.test(deliverables)) {
      requestedOutputs.push("pr");
    }
    if (/comment|评论|评审/iu.test(deliverables)) requestedOutputs.push("comments");
    const specBase: Omit<CodingTaskSpec, "specDigest"> = {
      schemaVersion: "voxloom.coding-task-spec.v1",
      taskSpecId: attempt.taskSpecId,
      taskId: record.taskId,
      attemptId: firstAttemptId,
      goal: record.publicProjection.intention || record.publicProjection.summary,
      constraints: record.authoritySnapshot.requiresWrite
        ? ["仅在隔离工作树内进行受控写入。"]
        : ["只读检查代码，不修改工作区。"],
      acceptanceCriteria: record.taskBrief.steps.length === 0
        ? ["回答已确认的任务目标并明确验证结果。"]
        : record.taskBrief.steps.slice(0, 8),
      references,
      permissionSnapshot: permission,
      workspace: {
        workspaceId: record.codingWorkspaceId,
        displayName: input.codingWorkspace.displayName,
        rootDigest: record.codingWorkspaceRootDigest,
        worktreeMode: record.authoritySnapshot.requiresWrite ? "isolated" : "none",
      },
      requestedOutputs,
    };
    const spec: CodingTaskSpec = {
      ...specBase,
      specDigest: canonicalDigest(specBase),
    };
    const initialContent = input.publicPolicy.sanitize(record.request).slice(0, 64_000);
    const initialInput: CodingAttemptInput = {
      attemptId: firstAttemptId,
      ordinal: 1,
      kind: "initial",
      waitingPromptId: null,
      sourceInboxId: record.sourceInboxId,
      content: initialContent,
      contentDigest: sha256Text(initialContent),
      createdAt: admittedAt,
    };
    const acceptanceContent = input.publicPolicy.sanitize(input.acknowledgement);
    const acceptanceDelivery: CodingAcceptanceDelivery = {
      deliveryId: `${firstAttemptId}:delivery:acceptance`,
      attemptId: firstAttemptId,
      kind: "acceptance",
      resultId: null,
      terminalStatus: null,
      state: "pending",
      content: acceptanceContent,
      contentDigest: sha256Text(acceptanceContent),
      providerReceipt: "",
      attemptCount: 0,
      lastError: "",
      revision: 1,
      createdAt: admittedAt,
      updatedAt: admittedAt,
    };
    return {
      task,
      attempt,
      permission,
      spec,
      references,
      initialInput,
      acceptanceDelivery,
    };
  }

  #reconcileAttemptOutbox(
    installation: ConversationInstallation,
    now: number,
  ): void {
    const ensureAttempt = this.schedule.ensureCodingAttemptSchedule;
    const ensureDelivery = this.schedule.ensureCodingDeliverySchedule;
    if (ensureAttempt === undefined || ensureDelivery === undefined) return;
    new CodingTaskOutboxReconciler({
      registry: {
        ensureCodingAttemptSchedule: (input) =>
          ensureAttempt.call(this.schedule, input),
        ensureCodingDeliverySchedule: (input) =>
          ensureDelivery.call(this.schedule, input),
      },
      workspaces: this.workspaces,
    }).reconcileInstallation(installation, now);
  }

  #ensureAcceptance(
    store: ReturnType<WorkspaceManager["open"]>,
    task: CodingTaskRecord,
    content: string,
    now: number,
  ): void {
    store.createCodingTaskMessageEffect({
      taskId: task.taskId,
      kind: "acceptance",
      state: "pending",
      attemptCount: 0,
      content,
      providerReceipt: "",
      lastError: "",
      revision: 1,
      updatedAt: now,
    });
    const ensure = this.schedule.ensureCodingTaskMessageSchedule;
    if (ensure === undefined) {
      throw new Error("coding task message scheduling is unavailable");
    }
    ensure.call(this.schedule, {
      taskId: task.taskId,
      kind: "acceptance",
      installationId: task.installationId,
      status: "pending",
      availableAt: now,
    });
  }

  existingForInbox(
    installation: ConversationInstallation,
    inboxId: string,
  ): CodingTaskRecord | null {
    const task = this.workspaces
      .open(installation)
      .getCodingTask(codingTaskIdForInbox(inboxId));
    if (task === null) return null;
    this.schedule.ensureCodingTaskSchedule({
      taskId: task.taskId,
      installationId: task.installationId,
      availableAt: task.admittedAt,
    });
    return task;
  }

  reconcileInstallation(
    installation: ConversationInstallation,
    now: number,
  ): number {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("coding task reconciliation time is invalid");
    }
    let repaired = 0;
    const store = this.workspaces.open(installation);
    for (const persisted of store.listCodingTasks()) {
      let task = persisted;
      if (task.messageProtocolVersion !== 2) continue;
      const taskSchedule = this.schedule.getCodingTaskSchedule?.(task.taskId);
      const terminalTask =
        task.status === "completed" ||
        task.status === "failed" ||
        task.status === "cancelled";
      const attentionTask = task.status === "waiting" || task.status === "partial";
      const reportableTask = terminalTask || attentionTask;
      const foregroundNeedsProactiveRecovery =
        task.executionMode === "foreground" &&
        task.completionDelivery === "source_stream_pending" &&
        (reportableTask ||
          taskSchedule === null ||
          taskSchedule === undefined ||
          taskSchedule.status === "queued" ||
          taskSchedule.status === "retry");
      if (foregroundNeedsProactiveRecovery) {
        task = store.transitionCodingTask({
          taskId: task.taskId,
          expectedRevision: task.revision,
          expectedStatus: task.status,
          nextStatus: task.status,
          updatedAt: now,
          eventType: "foreground.reconciled",
          detail: {},
          patch: { completionDelivery: "proactive_required" },
        });
        if (!terminalTask) {
          this.#ensureAcceptance(
            store,
            task,
            recoveryAcknowledgement(task),
            now,
          );
        }
        repaired += 1;
      }
      const acceptance = store.getCodingTaskMessageEffect(task.taskId, "acceptance");
      if (acceptance !== null) {
        const before = this.schedule.getCodingTaskMessageSchedule?.(
          task.taskId,
          "acceptance",
        );
        if (this.schedule.ensureCodingTaskMessageSchedule !== undefined) {
          this.schedule.ensureCodingTaskMessageSchedule.call(this.schedule, {
              taskId: task.taskId,
              kind: "acceptance",
              installationId: task.installationId,
              status: "pending",
              availableAt: now,
            });
        }
        if (before === null) repaired += 1;
      }
      if (reportableTask) {
        retainCodingTaskContext(store, task, attentionTask ? "attention" : "terminal", now);
        if (task.completionDelivery === "proactive_required") {
          const expectedKinds = task.conversationKind === "group"
            ? (["completion_group", "completion_direct"] as const)
            : (["completion_direct"] as const);
          const missing = expectedKinds.some((kind) =>
            store.getCodingTaskMessageEffect(task.taskId, kind) === null ||
            this.schedule.getCodingTaskMessageSchedule?.(task.taskId, kind) === null
          );
          this.#materializeCompletion(store, task, now);
          if (missing) repaired += 1;
        }
      } else if (store.deleteCodingTaskCompletionEffects(task.taskId) > 0) {
        this.schedule.deleteCodingTaskCompletionSchedules?.(task.taskId);
        repaired += 1;
      }
    }
    for (const task of store.listRecoverableCodingTasks()) {
      const scheduled = this.schedule.getCodingTaskSchedule?.(task.taskId);
      if (scheduled?.status === "cancelled") {
        const cancelledProjection = {
          ...task.publicProjection,
          status: "cancelled" as const,
          summary: "任务已取消。",
          resumable: false,
        };
        const cancelled = store.transitionCodingTask({
          taskId: task.taskId,
          expectedRevision: task.revision,
          expectedStatus: task.status,
          nextStatus: "cancelled",
          updatedAt: now,
          eventType: "cancellation.reconciled",
          detail: {},
          patch: {
            completedAt: now,
            publicProjection: cancelledProjection,
            publicProjectionDigest: canonicalDigest(cancelledProjection),
          },
        });
        retainCodingTaskContext(store, cancelled, "terminal", now);
        if (cancelled.messageProtocolVersion === 1) {
          store.ensureCodingTaskNotification(cancelled.taskId, now);
          this.schedule.ensureCodingNotificationSchedule?.({
            taskId: cancelled.taskId,
            installationId: cancelled.installationId,
            availableAt: now,
          });
        } else {
          this.#materializeCompletion(store, cancelled, now);
        }
        repaired += 1;
        continue;
      }
      if (scheduled?.status === "failed" && task.status === "queued") {
        const requeue = this.schedule.requeueFailedCodingTask;
        if (requeue === undefined) {
          throw new Error("coding task schedule does not support retry recovery");
        }
        store.resetCodingTaskNotification(task.taskId, now);
        requeue.call(this.schedule, {
          taskId: task.taskId,
          installationId: installation.installationId,
          availableAt: now,
        });
        repaired += 1;
        continue;
      }
      if (scheduled !== undefined && scheduled !== null) continue;
      this.schedule.ensureCodingTaskSchedule({
        taskId: task.taskId,
        installationId: installation.installationId,
        availableAt: Math.max(task.admittedAt, now),
      });
      repaired += 1;
    }
    const ensureNotification = this.schedule.ensureCodingNotificationSchedule;
    if (ensureNotification !== undefined) {
      for (const task of store.listCodingTasks()) {
        if (task.messageProtocolVersion !== 1) continue;
        if (
          task.status !== "completed" &&
          task.status !== "failed" &&
          task.status !== "cancelled" &&
          task.status !== "waiting" &&
          task.status !== "partial"
        ) {
          continue;
        }
        const missing = store.getCodingTaskNotification(task.taskId) === null;
        store.ensureCodingTaskNotification(task.taskId, now);
        const before = this.schedule.getCodingNotificationSchedule?.(task.taskId);
        ensureNotification.call(this.schedule, {
          taskId: task.taskId,
          installationId: installation.installationId,
          availableAt: now,
        });
        if (missing || before === null) repaired += 1;
      }
    }
    return repaired;
  }

  repairPublicProjection(input: {
    installation: ConversationInstallation;
    taskId: string;
    expectedRevision: number;
    summary: string;
    now: number;
  }): CodingTaskRecord {
    if (!Number.isSafeInteger(input.now) || input.now < 0) {
      throw new Error("coding task repair time is invalid");
    }
    const store = this.workspaces.open(input.installation);
    const current = store.getCodingTask(input.taskId);
    if (current === null || current.installationId !== input.installation.installationId) {
      throw new Error(`coding task ${input.taskId} not found`);
    }
    if (current.revision !== input.expectedRevision) {
      throw new Error(`coding task ${input.taskId} revision conflict`);
    }
    if (
      current.status !== "completed" &&
      current.status !== "failed" &&
      current.status !== "cancelled" &&
      current.status !== "waiting" &&
      current.status !== "partial"
    ) {
      throw new Error("only a reportable coding task can repair its public projection");
    }
    const codingWorkspace = this.schedule.getCodingWorkspace?.(current.codingWorkspaceId);
    if (codingWorkspace === null || codingWorkspace === undefined) {
      throw new Error("coding task workspace is unavailable for public repair");
    }
    const summary = new PublicPathPolicy({
      roots: [{ path: codingWorkspace.rootPath, displayName: codingWorkspace.displayName }],
      knownSecrets: this.executor.knownSecrets?.() ?? [],
    }).sanitize(input.summary).trim().slice(0, 6_000);
    if (summary === "") throw new Error("coding task public repair summary is required");
    const publicProjection = {
      ...current.publicProjection,
      summary,
      resumable: current.status === "waiting" || current.status === "partial",
    };
    const repaired = store.transitionCodingTask({
      taskId: current.taskId,
      expectedRevision: current.revision,
      expectedStatus: current.status,
      nextStatus: current.status,
      updatedAt: input.now,
      eventType: "public_projection.operator_repaired",
      detail: {},
      patch: {
        publicProjection,
        publicProjectionDigest: canonicalDigest(publicProjection),
      },
    });
    retainCodingTaskContext(
      store,
      repaired,
      repaired.status === "waiting" || repaired.status === "partial" ? "attention" : "terminal",
      input.now,
    );
    return repaired;
  }

  requestCancellation(input: {
    installation: ConversationInstallation;
    taskId: string;
    expectedRevision: number;
    now: number;
  }): CodingTaskRecord {
    if (!Number.isSafeInteger(input.now) || input.now < 0) {
      throw new Error("coding task cancellation time is invalid");
    }
    const store = this.workspaces.open(input.installation);
    const current = store.getCodingTask(input.taskId);
    if (current === null) throw new Error(`coding task ${input.taskId} not found`);
    if (current.revision !== input.expectedRevision) {
      throw new Error(`coding task ${input.taskId} revision conflict`);
    }
    if (
      current.status === "completed" ||
      current.status === "failed" ||
      current.status === "cancelled"
    ) {
      return current;
    }
    const request = this.schedule.requestCodingTaskCancellation;
    if (request === undefined) {
      throw new Error("coding task schedule does not support cancellation");
    }
    const schedule = request.call(this.schedule, input.taskId, input.now);
    const nextStatus = schedule.status === "cancelled" ? "cancelled" : "cancelling";
    const cancelledProjection = {
      ...current.publicProjection,
      status: "cancelled" as const,
      summary: "任务已取消。",
      resumable: false,
    };
    const result = store.transitionCodingTask({
      taskId: current.taskId,
      expectedRevision: current.revision,
      expectedStatus: current.status,
      nextStatus,
      updatedAt: input.now,
      eventType:
        nextStatus === "cancelled" ? "cancellation.completed" : "cancellation.requested",
      detail: {},
      patch: nextStatus === "cancelled"
        ? {
            completedAt: input.now,
            publicProjection: cancelledProjection,
            publicProjectionDigest: canonicalDigest(cancelledProjection),
          }
        : {},
    });
    if (nextStatus === "cancelled") {
      retainCodingTaskContext(store, result, "terminal", input.now);
      if (result.messageProtocolVersion === 1) {
        store.ensureCodingTaskNotification(result.taskId, input.now);
        this.schedule.ensureCodingNotificationSchedule?.({
          taskId: result.taskId,
          installationId: result.installationId,
          availableAt: input.now,
        });
      } else {
        this.#materializeCompletion(store, result, input.now);
      }
    }
    return result;
  }

  requestRetry(input: {
    installation: ConversationInstallation;
    taskId: string;
    expectedRevision: number;
    now: number;
  }): CodingTaskRecord {
    if (!Number.isSafeInteger(input.now) || input.now < 0) {
      throw new Error("coding task retry time is invalid");
    }
    const store = this.workspaces.open(input.installation);
    const current = store.getCodingTask(input.taskId);
    if (current === null) throw new Error(`coding task ${input.taskId} not found`);
    if (current.revision !== input.expectedRevision) {
      throw new Error(`coding task ${input.taskId} revision conflict`);
    }
    if (
      current.status !== "failed" &&
      current.status !== "waiting" &&
      current.status !== "partial"
    ) {
      throw new Error(`coding task ${input.taskId} is not retryable`);
    }
    const requeue = this.schedule.requeueFailedCodingTask;
    if (requeue === undefined) {
      throw new Error("coding task schedule does not support retries");
    }
    const activationResend =
      current.executorKind === "aerie" &&
      current.errorText === ACTIVATION_RESEND_REQUIRED &&
      current.parentRuntimeRunId !== "";
    const result = store.transitionCodingTask({
      taskId: current.taskId,
      expectedRevision: current.revision,
      expectedStatus: current.status,
      nextStatus: "queued",
      updatedAt: input.now,
      eventType: activationResend ? "operator.activation_resend" : "operator.retry",
      detail: activationResend
        ? { approvedSourceRunId: current.resumeId || current.parentRuntimeRunId }
        : {},
      patch: {
        attemptCount: 0,
        runtimeSessionId: current.status === "failed" ? "" : current.runtimeSessionId,
        parentRuntimeRunId:
          current.status === "failed" ? "" : current.parentRuntimeRunId,
        resumeId: current.status === "failed" ? "" : current.resumeId,
        childRuntimeRunIds: [],
        integrationState: "pending",
        resultText: "",
        errorText: "",
        notificationState: "pending",
        completionDelivery: current.executionMode === "foreground"
          ? "proactive_required"
          : current.completionDelivery,
        startedAt: null,
        completedAt: null,
      },
    });
    if (result.messageProtocolVersion === 1) {
      store.resetCodingTaskNotification(result.taskId, input.now);
    } else {
      store.deleteCodingTaskCompletionEffects(result.taskId);
      const removeSchedules = this.schedule.deleteCodingTaskCompletionSchedules;
      if (removeSchedules === undefined) {
        throw new Error("coding task message scheduling does not support retries");
      }
      removeSchedules.call(this.schedule, result.taskId);
    }
    requeue.call(this.schedule, {
      taskId: result.taskId,
      installationId: result.installationId,
      availableAt: input.now,
    });
    const logicalTask = store.getLogicalCodingTask(result.taskId);
    const durableAttempt = logicalTask === null
      ? null
      : store.getCodingTaskAttempt(logicalTask.latestAttemptId);
    if (durableAttempt?.status === "waiting_user") {
      const resume = this.schedule.resumeCodingAttemptSchedule;
      if (resume === undefined) {
        throw new Error("coding attempt schedule does not support waiting resume");
      }
      resume.call(this.schedule, durableAttempt.attemptId, input.now);
    }
    return result;
  }

  #materializeCompletion(
    store: ReturnType<WorkspaceManager["open"]>,
    task: CodingTaskRecord,
    now: number,
  ): void {
    const ensure = this.schedule.ensureCodingTaskMessageSchedule;
    const release = this.schedule.releaseCodingTaskCompletionSchedules;
    if (ensure === undefined || release === undefined) {
      throw new Error("coding task message scheduling is unavailable");
    }
    materializeCodingTaskCompletionEffects(
      {
        ensureCodingTaskMessageSchedule: (input) =>
          ensure.call(this.schedule, input),
        releaseCodingTaskCompletionSchedules: (taskId, releasedAt) =>
          release.call(this.schedule, taskId, releasedAt),
      },
      store,
      task,
      now,
    );
  }

  #admitSchedule(
    taskId: string,
    installationId: string,
    availableAt: number,
    claim:
      | {
          owner: string;
          now: number;
          leaseMs: number;
          maxConcurrentTasks: number | null;
        }
      | undefined,
  ): CodingTaskScheduleAdmission | null {
    const admit = this.schedule.admitCodingTaskSchedule;
    if (admit !== undefined) {
      return admit.call(this.schedule, {
        taskId,
        installationId,
        availableAt,
        ...(claim === undefined ? {} : { claim }),
      });
    }
    if (claim !== undefined) {
      throw new Error("coding task schedule does not support foreground admission");
    }
    this.schedule.ensureCodingTaskSchedule({
      taskId,
      installationId,
      availableAt,
    });
    return null;
  }
}
