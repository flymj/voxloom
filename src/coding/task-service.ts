import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import type {
  AgentDefinition,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import type { InboxRecord } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { CodingTaskBrief, CodingTaskRecord } from "./task-model.ts";

export interface CodingTaskSchedulePort {
  ensureCodingTaskSchedule(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
  getCodingTaskSchedule?(taskId: string): { status: string } | null;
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
}

export function codingTaskIdForInbox(inboxId: string): string {
  if (inboxId.trim() === "") throw new Error("source inbox id is required");
  return `coding-task:${inboxId}`;
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export class CodingTaskService {
  constructor(
    private readonly schedule: CodingTaskSchedulePort,
    private readonly workspaces: WorkspaceManager,
  ) {}

  admit(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    codingWorkspace: CodingWorkspaceDefinition;
    brief?: CodingTaskBrief;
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
      this.schedule.ensureCodingTaskSchedule({
        taskId,
        installationId: installation.installationId,
        availableAt: existing.admittedAt,
      });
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
      limits: { ...agent.limits },
      toolCatalogDigest: digest(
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
    const record = store.createCodingTask({
      taskId,
      installationId: installation.installationId,
      sourceInboxId: inbox.inboxId,
      connectionId: installation.connectionId,
      conversationId: installation.conversationId,
      conversationKind: inbox.event.conversationKind,
      actorId: inbox.event.senderId,
      actorDisplayName: inbox.event.senderDisplayName,
      request: inbox.event.text,
      requestDigest: digest(inbox.event.text),
      agentId: agent.agentId,
      agentRevision: agent.revision,
      agentSnapshot,
      agentSnapshotDigest: digest(canonicalJson(agentSnapshot)),
      codingWorkspaceId: codingWorkspace.codingWorkspaceId,
      codingWorkspaceRevision: codingWorkspace.revision,
      codingWorkspaceRootDigest: digest(realpathSync(codingWorkspace.rootPath)),
      authoritySnapshot,
      executionMode: agent.codingExecutionMode,
      taskBrief,
      taskBriefDigest:
        taskBrief.intention === "" ? "" : digest(canonicalJson(taskBrief)),
      messageProtocolVersion: 1,
      completionDelivery: "proactive_required",
      status: "queued",
      attemptCount: 0,
      revision: 1,
      runtimeSessionId: "",
      parentRuntimeRunId: "",
      childRuntimeRunIds: [],
      integrationState: "pending",
      resultText: "",
      errorText: "",
      notificationState: "pending",
      admittedAt,
      startedAt: null,
      completedAt: null,
      updatedAt: admittedAt,
    });
    this.schedule.ensureCodingTaskSchedule({
      taskId,
      installationId: installation.installationId,
      availableAt: admittedAt,
    });
    return record;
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
    for (const task of store.listRecoverableCodingTasks()) {
      const scheduled = this.schedule.getCodingTaskSchedule?.(task.taskId);
      if (scheduled?.status === "cancelled") {
        this.workspaces.open(installation).transitionCodingTask({
          taskId: task.taskId,
          expectedRevision: task.revision,
          expectedStatus: task.status,
          nextStatus: "cancelled",
          updatedAt: now,
          eventType: "cancellation.reconciled",
          detail: {},
          patch: { completedAt: now },
        });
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
        if (
          task.status !== "completed" &&
          task.status !== "failed" &&
          task.status !== "cancelled"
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
    const result = store.transitionCodingTask({
      taskId: current.taskId,
      expectedRevision: current.revision,
      expectedStatus: current.status,
      nextStatus,
      updatedAt: input.now,
      eventType:
        nextStatus === "cancelled" ? "cancellation.completed" : "cancellation.requested",
      detail: {},
      patch: nextStatus === "cancelled" ? { completedAt: input.now } : {},
    });
    if (nextStatus === "cancelled") {
      store.ensureCodingTaskNotification(result.taskId, input.now);
      this.schedule.ensureCodingNotificationSchedule?.({
        taskId: result.taskId,
        installationId: result.installationId,
        availableAt: input.now,
      });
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
    if (current.status !== "failed") {
      throw new Error(`coding task ${input.taskId} is not retryable`);
    }
    const requeue = this.schedule.requeueFailedCodingTask;
    if (requeue === undefined) {
      throw new Error("coding task schedule does not support retries");
    }
    const result = store.transitionCodingTask({
      taskId: current.taskId,
      expectedRevision: current.revision,
      expectedStatus: "failed",
      nextStatus: "queued",
      updatedAt: input.now,
      eventType: "operator.retry",
      detail: {},
      patch: {
        attemptCount: 0,
        runtimeSessionId: "",
        parentRuntimeRunId: "",
        childRuntimeRunIds: [],
        integrationState: "pending",
        resultText: "",
        errorText: "",
        notificationState: "pending",
        startedAt: null,
        completedAt: null,
      },
    });
    store.resetCodingTaskNotification(result.taskId, input.now);
    requeue.call(this.schedule, {
      taskId: result.taskId,
      installationId: result.installationId,
      availableAt: input.now,
    });
    return result;
  }
}
