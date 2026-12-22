import { realpathSync } from "node:fs";

import { featureEnabled } from "../config/features.ts";
import type {
  AgentDefinition,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import type {
  CodingAttemptScheduleRecord,
  CodingDeliveryScheduleRecord,
  CodingTaskScheduleAdmission,
  CodingTaskScheduleRecord,
  InboxRecord,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type {
  CodingExecutionMode,
  CodingExecutionTier,
  CodingTaskBrief,
  CodingTaskDelegate,
  CodingTaskRecord,
} from "./task-model.ts";
import {
  attemptId,
  createCodingTaskResult,
  initialAttemptId,
  permissionSnapshotId,
  resultId,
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
import { machinePathRoots } from "../config/paths.ts";
import { retainCodingTaskContext } from "./task-context.ts";
import { canonicalDigest, canonicalJson, sha256Text } from "./canonical-digest.ts";
import { ACTIVATION_RESEND_REQUIRED } from "../runtime/coding-task-runtime.ts";
import type { CodingRuntimeCapabilities } from "../runtime/coding-task-runtime.ts";
import { CodingTaskOutboxReconciler } from "./task-outbox-reconciler.ts";
import { projectCodingTaskReference } from "../dispatch/task-admission-service.ts";
import {
  createContinuationAnchor,
  inspectWaitingPromptAnchor,
  verifyWaitingPromptAnchor,
} from "./task-lineage.ts";
import { CodingCommandService } from "./coding-command-service.ts";
import { eventSourcedCodingTaskIds } from "./coding-event-repair.ts";
import type {
  CodingDeliveryRequestV1,
  CodingTaskAdmittedV1,
} from "./coding-events.ts";
import { clipResultText } from "../presentation/task-outcome-text.ts";

const EXPLICIT_PRIOR_RESULT_REFERENCE =
  /(?:刚才|前面|前序|之前(?:的)?(?:结果|分析|任务|代码)|上一个(?:结果|任务)|上述(?:结果|分析)|基于(?:刚才|前面|前序|之前|上述)|\b(?:previous|prior|earlier|above|last)\s+(?:result|analysis|task|answer)\b)/iu;

const DEFAULT_ACKNOWLEDGEMENT = "收到，任务已受理。";

// Three-tier auto-escalation lane. requiresWrite decides build; when the task
// is read-only, needsRepository separates the tool-bearing plan tier from the
// tool-less unattended tier. needsRepository is undefined for legacy callers,
// which conservatively keeps repository tools available.
function resolveExecutionTier(input: {
  requiresWrite: boolean;
  needsRepository?: boolean | undefined;
}): CodingExecutionTier {
  if (input.requiresWrite) return "build";
  if (input.needsRepository === false) return "unattended_read_only";
  return "plan_read_only";
}

export interface CodingTaskSchedulePort {
  /** Host-only storage inventory; absence keeps compatibility with simple test/admission ports. */
  listInstallationWorkspaces?(installationId: string): Array<{ installationId: string; workspaceId: string }>;
  getCodingWorkspace?(codingWorkspaceId: string): CodingWorkspaceDefinition | null;
  listWorkspacePools?(): readonly { rootPath: string }[];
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
  disableLegacyCodingTaskMessageSchedules?(taskId: string, now: number): number;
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
  requestCodingAttemptCancellation?(
    attemptId: string,
    now: number,
  ): CodingAttemptScheduleRecord;
  completeCodingAttemptSchedule?(
    attemptId: string,
    status: "waiting_user" | "completed" | "failed" | "cancelled",
    now: number,
    options?: { expectedStatus?: CodingAttemptScheduleRecord["status"] },
  ): CodingAttemptScheduleRecord;
  ensureCodingDeliverySchedule?(input: {
    deliveryId: string;
    attemptId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
  getCodingDeliverySchedule?(deliveryId: string): CodingDeliveryScheduleRecord | null;
  recoverDeadLetterCodingDeliverySchedule?(input: {
    deliveryId: string;
    attemptId: string;
    installationId: string;
    availableAt: number;
    recoveredAt: number;
    expectedAttemptCount: number;
    recoverySequence: number;
  }): unknown;
}

export type CodingTaskRetryResult = CodingTaskRecord & {
  attemptId: string;
  attemptNumber: number;
  continuesAttemptId: string | null;
};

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

interface InitialAttemptAdmission {
  task: LogicalCodingTask;
  attempt: CodingTaskAttempt;
  permission: CodingPermissionSnapshot;
  spec: CodingTaskSpec;
  references: CodingTaskReference[];
  initialInput: CodingAttemptInput;
  acceptanceDelivery: CodingAcceptanceDelivery;
}

interface SelectedCodingRepository {
  bindingId: string;
  bindingRevision: number;
  workspace: CodingWorkspaceDefinition;
  rootDigest: string;
  accessMode: "read_only" | "controlled_write";
}

interface RequestedCodingRepository {
  codingWorkspaceId: string;
  accessMode: "read_only" | "controlled_write";
}

interface ResolvedFrozenCodingRepository {
  frozen: NonNullable<
    CodingPermissionSnapshot["repositoryScope"]
  >["repositories"][number];
  workspace: CodingWorkspaceDefinition;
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
      capabilities?: CodingRuntimeCapabilities;
      knownSecrets?: () => readonly string[];
    } = { executorKind: "runtime", executorIdentity: "" },
  ) {}

  /**
   * The one place this service builds a policy. systemRoots is always supplied
   * because PublicPathPolicy refuses code-path disclosure without it, so the
   * machine prefix stays hidden whichever way the Agent is configured.
   */
  #pathPolicy(
    workspace:
      | { rootPath: string; displayName: string }
      | readonly { rootPath: string; displayName: string }[]
      | null,
    discloseCodePaths: boolean,
  ): PublicPathPolicy {
    const workspaces = workspace === null
      ? []
      : Array.isArray(workspace)
      ? workspace
      : [workspace];
    return new PublicPathPolicy({
      roots: workspaces.map((item) => ({
        path: item.rootPath,
        displayName: item.displayName,
      })),
      systemRoots: machinePathRoots(this.schedule),
      knownSecrets: this.executor.knownSecrets?.() ?? [],
      discloseCodePaths,
      allowedPathLiterals: [],
    });
  }

  /**
   * L8 step 5: only results whose task shares the intake input epoch may be
   * attempt inputs; older or unknown ones are dropped and reported.
   */
  referenceResultsForMessage(
    installation: ConversationInstallation,
    message: string,
    sourceForgetEpoch: number | null,
  ): { resultIds: string[]; staleDropped: boolean } {
    const store = this.workspaces.open(installation);
    const ids = this.referenceResultIdsForMessage(installation, message);
    const kept = ids.filter((resultId) => {
      const result = store.getCodingTaskResult(resultId);
      const attempt = result === null ? null : store.getCodingTaskAttempt(result.attemptId);
      const epoch = attempt === null ? null : store.getCodingTaskSourceForgetEpoch(attempt.taskId);
      return sourceForgetEpoch !== null && epoch === sourceForgetEpoch;
    });
    return { resultIds: kept, staleDropped: kept.length !== ids.length };
  }

  referenceResultIdsForMessage(
    installation: ConversationInstallation,
    message: string,
  ): string[] {
    const store = this.workspaces.open(installation);
    const candidates = store.listLogicalCodingTasks()
      .flatMap((task) => store.listCodingTaskAttempts(task.taskId)
        .filter((attempt) => attempt.status === "completed" && attempt.resultId !== null)
        .map((attempt) => {
          const result = store.getCodingTaskResult(attempt.resultId!);
          return result === null ? null : { taskId: task.taskId, result };
        }))
      .filter((candidate): candidate is NonNullable<typeof candidate> =>
        candidate !== null
      )
      .sort((left, right) =>
        right.result.createdAt - left.result.createdAt ||
        right.result.resultId.localeCompare(left.result.resultId)
      );
    const explicitIds = candidates
      .filter((candidate) =>
        message.includes(candidate.taskId) || message.includes(candidate.result.resultId)
      )
      .map((candidate) => candidate.result.resultId);
    if (explicitIds.length > 0) return explicitIds.slice(0, 8);
    return EXPLICIT_PRIOR_RESULT_REFERENCE.test(message) && candidates[0] !== undefined
      ? [candidates[0].result.resultId]
      : [];
  }

  admit(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    codingWorkspace: CodingWorkspaceDefinition;
    repositories?: readonly RequestedCodingRepository[];
    defaultRepositoryId?: string;
    brief?: CodingTaskBrief;
    acknowledgement?: string;
    messageProtocolVersion?: 1 | 2;
    eventSourced?: boolean;
    completionDelivery?: CodingTaskRecord["completionDelivery"];
    requiresWrite?: boolean;
    needsRepository?: boolean;
    referenceResultIds?: string[];
    scheduleClaim?: {
      owner: string;
      now: number;
      leaseMs: number;
      maxConcurrentTasks: number | null;
    };
    admittedAt: number;
    /** R11: a pipeline-level choice, not an Agent field; defaults to background. */
    executionMode?: CodingExecutionMode;
    /** L8: the intake input epoch; omitted (legacy callers) means unknown. */
    sourceForgetEpoch?: number | null;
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
    if (!agent.enabled || !featureEnabled("coding-pipeline")) {
      throw new Error("Agent does not grant coding capability");
    }
    if (!codingWorkspace.enabled) {
      throw new Error("installation has no active coding workspace");
    }
    const taskId = codingTaskIdForInbox(inbox.inboxId);
    const store = this.workspaces.open(installation);
    const existing = store.getCodingTask(taskId);
    if (existing !== null) {
      if (store.hasIncompleteScopedCodingAdmission(taskId)) {
        throw new Error("coding task's scoped repository permission was not persisted");
      }
      this.#admitSchedule(
        taskId,
        installation.installationId,
        existing.admittedAt,
        input.scheduleClaim,
      );
      if (
        existing.messageProtocolVersion === 2 &&
        input.acknowledgement !== undefined &&
        input.eventSourced !== true
      ) {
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
    if (this.executor.executorKind === "aerie" && agent.skills.length > 0) {
      throw new Error("Agent-owned skills require the embedded Runtime executor; Aerie CLI does not support this scope yet");
    }
    if (this.executor.executorKind === "aerie" && agent.backupModelId != null) {
      throw new Error("备用模型接力需要内嵌 Runtime；外部 Aerie CLI 执行器暂不支持，请使用内嵌 Runtime 或关闭该 Agent 的备用模型。");
    }
    const selectedRepositories = this.#resolveAdmissionRepositories({
      installation,
      codingWorkspace,
      ...(input.repositories === undefined ? {} : { repositories: input.repositories }),
      ...(input.defaultRepositoryId === undefined
        ? {}
        : { defaultRepositoryId: input.defaultRepositoryId }),
      ...(input.requiresWrite === undefined ? {} : { requiresWrite: input.requiresWrite }),
    });
    const explicitRepositoryScope = input.repositories !== undefined;
    const taskRequiresWrite = explicitRepositoryScope
      ? selectedRepositories.some((item) => item.accessMode === "controlled_write")
      : input.requiresWrite ?? true;
    const agentSnapshot = {
      skills: agent.skills.map((skill) => ({ ...skill })),
      displayName: agent.displayName,
      instructions: agent.instructions,
      modelId: agent.modelId,
      backupModelId: agent.backupModelId,
      ...(agent.thinkingEffort == null ? {} : { thinkingEffort: agent.thinkingEffort }),
      limits: { ...agent.limits },
      discloseCodePaths: agent.discloseCodePaths,
    };
    const authoritySnapshot = {
      capabilities: ["coding"] as ["coding"],
      requiresWrite: taskRequiresWrite,
      executionTier: resolveExecutionTier({
        requiresWrite: taskRequiresWrite,
        needsRepository: input.needsRepository,
      }),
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
    const publicPolicy = this.#pathPolicy(
      selectedRepositories.map((item) => item.workspace),
      agent.discloseCodePaths,
    );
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
      executionMode: input.executionMode ?? "background",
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
      delegate: null,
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
    const acceptanceEffect = input.acknowledgement === undefined ||
        input.eventSourced === true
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
    const record = store.createCodingTask(pending, acceptanceEffect, {
      sourceForgetEpoch: input.sourceForgetEpoch ?? null,
      bindingEpoch: installation.bindingEpoch,
    }, (admitted) => {
      const attemptAdmission = this.#buildInitialAttemptAdmission({
        store,
        record: admitted,
        codingWorkspace,
        ...(explicitRepositoryScope
          ? {
              selectedRepositories,
              defaultRepositoryId:
                input.defaultRepositoryId ?? codingWorkspace.codingWorkspaceId,
            }
          : {}),
        publicPolicy,
        acknowledgement: input.acknowledgement ?? DEFAULT_ACKNOWLEDGEMENT,
        referenceResultIds: input.referenceResultIds ?? [],
        admittedAt: admitted.admittedAt,
      });
      if (input.eventSourced === true) {
        this.#admitEventSourcedAttempt({
          store,
          inbox,
          admission: attemptAdmission,
          admittedAt: admitted.admittedAt,
        });
      } else {
        store.admitCodingTaskAttempt({
          ...attemptAdmission,
          scheduleAvailableAt: admitted.admittedAt,
        });
      }
      return undefined;
    });
    this.#reconcileAttemptOutbox(installation, admittedAt);
    retainCodingTaskContext(store, record, "accepted", record.admittedAt);
    this.#admitSchedule(
      taskId,
      installation.installationId,
      record.admittedAt,
      input.scheduleClaim,
    );
    if (
      record.messageProtocolVersion === 2 &&
      input.acknowledgement !== undefined &&
      input.eventSourced !== true
    ) {
      this.#ensureAcceptance(store, record, input.acknowledgement, record.admittedAt);
    }
    return record;
  }

  admitDelegated(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    delegate: CodingTaskDelegate;
    /**
     * L8 permanent constraint: required, no default. The caller passes the
     * intake input epoch; admission never reads the current epoch.
     */
    sourceForgetEpoch: number | null;
    brief?: CodingTaskBrief;
    acknowledgement?: string;
    scheduleClaim?: {
      owner: string;
      now: number;
      leaseMs: number;
      maxConcurrentTasks: number | null;
    };
    admittedAt: number;
  }): CodingTaskRecord {
    const { installation, inbox, agent, delegate, admittedAt } = input;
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
    if (!agent.enabled || !featureEnabled("coding-pipeline")) {
      throw new Error("Agent does not grant coding capability");
    }
    if (delegate.qcaSessionId !== "") {
      throw new Error("delegated admission requires an unbound qca session");
    }
    if (
      !Number.isSafeInteger(delegate.qcaAgentVersion) ||
      delegate.qcaAgentVersion < 1
    ) {
      throw new Error("delegated admission requires a pinned qca agent version");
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
      if (
        existing.messageProtocolVersion === 2 &&
        input.acknowledgement !== undefined
      ) {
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
      backupModelId: agent.backupModelId,
      ...(agent.thinkingEffort == null ? {} : { thinkingEffort: agent.thinkingEffort }),
      limits: { ...agent.limits },
      // A delegate runs on a machine VoxLoom cannot enumerate, so there is no
      // root to relativize against. Disclosure stays closed: printing the
      // remote's absolute paths verbatim is what the hidden-path floor forbids.
      discloseCodePaths: false,
    };
    const authoritySnapshot = {
      capabilities: ["coding"] as ["coding"],
      // A remote delegate carries no repository, so nothing local is writable
      // and no local knowledge bundle reaches the remote environment.
      requiresWrite: false,
      executionTier: "unattended_read_only" as CodingExecutionTier,
      limits: { ...agent.limits },
      // VoxLoom cannot enumerate a remote agent's tools, so the pin that
      // decides them is what the durable authority snapshot can honestly record.
      toolCatalogDigest: sha256Text(canonicalJson([
        "qca.session.v1",
        input.delegate.qcaAgentId,
        input.delegate.qcaAgentVersion,
        input.delegate.qcaEnvironmentId,
      ])),
      knowledgeRevisions: [],
    };
    const taskBrief = input.brief ?? {
      schemaVersion: "voxloom.coding-task-brief.v1" as const,
      intention: "",
      steps: [],
      deliverables: [],
      source: "fallback" as const,
    };
    const publicPolicy = this.#pathPolicy(null, false);
    const publicProjection = {
      schemaVersion: "voxloom.coding-public-projection.v1" as const,
      intention: publicPolicy.sanitize(taskBrief.intention).slice(0, 2_000),
      status: "queued" as const,
      summary: publicPolicy.sanitize(inbox.event.text).slice(0, 2_000),
      resumable: false,
    };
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
      codingWorkspaceId: "",
      codingWorkspaceRevision: 0,
      codingWorkspaceRootDigest: "",
      authoritySnapshot,
      executionMode: "background",
      taskBrief,
      taskBriefDigest:
        taskBrief.intention === "" ? "" : canonicalDigest(taskBrief),
      messageProtocolVersion:
        input.acknowledgement === undefined ? 1 : 2,
      completionDelivery: "proactive_required",
      status: "queued",
      executorKind: "qca",
      executorIdentity: "qca",
      delegate: { ...delegate },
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
    const record = store.createCodingTask(pending, acceptanceEffect, {
      sourceForgetEpoch: input.sourceForgetEpoch,
      bindingEpoch: installation.bindingEpoch,
    }, (admitted) => {
      store.admitCodingTaskAttempt({
        ...this.#buildInitialAttemptAdmission({
          store,
          record: admitted,
          // The remote agent has no local coding workspace or repository.
          codingWorkspace: { displayName: "" },
          publicPolicy,
          acknowledgement: input.acknowledgement ?? DEFAULT_ACKNOWLEDGEMENT,
          referenceResultIds: [],
          admittedAt: admitted.admittedAt,
        }),
        scheduleAvailableAt: admitted.admittedAt,
      });
      return undefined;
    });
    this.#reconcileAttemptOutbox(installation, admittedAt);
    retainCodingTaskContext(store, record, "accepted", record.admittedAt);
    this.#admitSchedule(
      taskId,
      installation.installationId,
      record.admittedAt,
      input.scheduleClaim,
    );
    if (
      record.messageProtocolVersion === 2 &&
      input.acknowledgement !== undefined
    ) {
      this.#ensureAcceptance(store, record, input.acknowledgement, record.admittedAt);
    }
    return record;
  }

  admitForIntake(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    codingWorkspace: CodingWorkspaceDefinition;
    /** L8 permanent constraint: required, no default (see admitDelegated). */
    sourceForgetEpoch: number | null;
    repositories?: readonly RequestedCodingRepository[];
    defaultRepositoryId?: string;
    brief: CodingTaskBrief;
    backgroundAcknowledgement: string;
    workerId: string;
    leaseMs: number;
    requiresWrite?: boolean;
    needsRepository?: boolean;
    referenceResultIds?: string[];
    admittedAt: number;
    /** R11: not an Agent setting any more; the pipeline admits background tasks unless a caller asks otherwise. */
    executionMode?: CodingExecutionMode;
  }): CodingTaskAdmissionResult {
    const foreground = input.executionMode === "foreground";
    const existing = this.workspaces
      .open(input.installation)
      .getCodingTask(codingTaskIdForInbox(input.inbox.inboxId));
    const task = this.admit({
      installation: input.installation,
      inbox: input.inbox,
      agent: input.agent,
      codingWorkspace: input.codingWorkspace,
      ...(input.repositories === undefined ? {} : { repositories: input.repositories }),
      ...(input.defaultRepositoryId === undefined
        ? {}
        : { defaultRepositoryId: input.defaultRepositoryId }),
      sourceForgetEpoch: input.sourceForgetEpoch,
      brief: input.brief,
      ...(foreground
        ? {}
        : { acknowledgement: input.backgroundAcknowledgement }),
      executionMode: input.executionMode ?? "background",
      messageProtocolVersion: 2,
      eventSourced: !foreground,
      completionDelivery: foreground
        ? "source_stream_pending"
        : "proactive_required",
      requiresWrite: input.requiresWrite ?? true,
      ...(input.needsRepository === undefined
        ? {}
        : { needsRepository: input.needsRepository }),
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
    codingWorkspace: Pick<CodingWorkspaceDefinition, "displayName">;
    selectedRepositories?: readonly SelectedCodingRepository[];
    defaultRepositoryId?: string;
    publicPolicy: PublicPathPolicy;
    acknowledgement: string;
    referenceResultIds: string[];
    admittedAt: number;
  }): InitialAttemptAdmission {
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
      ...(input.selectedRepositories === undefined
        ? {}
        : {
            schemaVersion: "voxloom.coding-permission-snapshot.v2" as const,
            repositoryScope: {
              defaultRepositoryId: input.defaultRepositoryId!,
              repositories: input.selectedRepositories.map((item) => ({
                bindingId: item.bindingId,
                bindingRevision: item.bindingRevision,
                codingWorkspaceId: item.workspace.codingWorkspaceId,
                codingWorkspaceRevision: item.workspace.revision,
                rootDigest: item.rootDigest,
                accessMode: item.accessMode,
                displayName: item.workspace.displayName,
              })),
            },
          }),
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
    if (
      record.authoritySnapshot.requiresWrite &&
      /\bcommit\b|提交/iu.test(deliverables)
    ) requestedOutputs.push("commit");
    if (
      record.authoritySnapshot.requiresWrite &&
      /\bPR\b|pull[ -]?request|合并请求/iu.test(deliverables)
    ) {
      requestedOutputs.push("pr");
    }
    if (/comment|评论|评审/iu.test(deliverables)) requestedOutputs.push("comments");
    const routingConstraints = record.taskBrief.schemaVersion ===
        "voxloom.coding-task-brief.v2"
      ? [
          record.taskBrief.userVisibleScope,
          ...record.taskBrief.assumptions.map((value) => `默认假设：${value}`),
        ]
      : [];
    const specBase: Omit<CodingTaskSpec, "specDigest"> = {
      schemaVersion: input.selectedRepositories === undefined
        ? "voxloom.coding-task-spec.v1"
        : "voxloom.coding-task-spec.v2",
      taskSpecId: attempt.taskSpecId,
      taskId: record.taskId,
      attemptId: firstAttemptId,
      goal: record.publicProjection.intention || record.publicProjection.summary,
      constraints: [
        ...routingConstraints,
        record.authoritySnapshot.requiresWrite
          ? "直接在绑定仓库中串行进行受控写入。"
          : "只读检查代码，不修改工作区。",
      ],
      acceptanceCriteria: record.taskBrief.steps.length === 0
        ? ["回答已确认的任务目标并明确验证结果。"]
        : record.taskBrief.steps.slice(0, 8),
      references,
      permissionSnapshot: permission,
      workspace: {
        workspaceId: record.codingWorkspaceId,
        displayName: input.codingWorkspace.displayName,
        rootDigest: record.codingWorkspaceRootDigest,
        worktreeMode: "none",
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

  #resolveAdmissionRepositories(input: {
    installation: ConversationInstallation;
    codingWorkspace: CodingWorkspaceDefinition;
    repositories?: readonly RequestedCodingRepository[];
    defaultRepositoryId?: string;
    requiresWrite?: boolean;
  }): SelectedCodingRepository[] {
    if (input.repositories === undefined) {
      // R12: no installation binding exists; the task's own workspace record is the authority.
      return [{
        bindingId: `workspace:${input.codingWorkspace.codingWorkspaceId}`,
        bindingRevision: input.codingWorkspace.revision,
        workspace: input.codingWorkspace,
        rootDigest: sha256Text(realpathSync(input.codingWorkspace.rootPath)),
        accessMode: input.requiresWrite === false ? "read_only" : "controlled_write",
      }];
    }
    const capability = this.executor.capabilities?.repositoryScopeV1;
    if (capability === undefined) {
      throw new Error("coding executor does not support repository scope");
    }
    if (
      input.repositories.length < 1 ||
      input.repositories.length > Math.min(16, capability.maxRepositories)
    ) {
      throw new Error("coding repository scope size is invalid");
    }
    const defaultRepositoryId = input.defaultRepositoryId ??
      input.codingWorkspace.codingWorkspaceId;
    if (!input.repositories.some((item) => item.codingWorkspaceId === defaultRepositoryId)) {
      throw new Error("coding repository scope default is not selected");
    }
    if (input.codingWorkspace.codingWorkspaceId !== defaultRepositoryId) {
      throw new Error("coding repository scope default differs from the compatibility workspace");
    }
    const seenIds = new Set<string>();
    const seenRoots = new Set<string>();
    const selected = input.repositories.map((requested) => {
      if (seenIds.has(requested.codingWorkspaceId)) {
        throw new Error("coding repository scope contains duplicate repositories");
      }
      seenIds.add(requested.codingWorkspaceId);
      const workspace = this.schedule.getCodingWorkspace?.(requested.codingWorkspaceId);
      if (workspace === null || workspace === undefined || !workspace.enabled) {
        throw new Error("coding repository scope contains an unavailable workspace");
      }
      const canonicalRoot = realpathSync(workspace.rootPath);
      if (seenRoots.has(canonicalRoot)) {
        throw new Error("coding repository scope contains aliased roots");
      }
      seenRoots.add(canonicalRoot);
      return {
        bindingId: `workspace:${workspace.codingWorkspaceId}`,
        bindingRevision: workspace.revision,
        workspace,
        rootDigest: sha256Text(canonicalRoot),
        accessMode: requested.accessMode,
      };
    });
    const hasWrite = selected.some((item) => item.accessMode === "controlled_write");
    if (input.requiresWrite === false && hasWrite) {
      throw new Error("read-only coding task cannot request repository write access");
    }
    if (input.requiresWrite === true && !hasWrite) {
      throw new Error("coding task requires write access outside the selected repository scope");
    }
    return selected;
  }

  #admitEventSourcedAttempt(input: {
    store: ReturnType<WorkspaceManager["open"]>;
    inbox: InboxRecord;
    admission: InitialAttemptAdmission;
    admittedAt: number;
  }): void {
    const { admission, inbox } = input;
    const acceptanceDelivery: CodingDeliveryRequestV1 = {
      deliveryId: admission.acceptanceDelivery.deliveryId,
      attemptId: admission.attempt.attemptId,
      resultId: null,
      terminalStatus: null,
      stage: "acceptance",
      channel: inbox.event.provider,
      targetConversationId: admission.task.conversationId,
      sourceTransportMessageId: inbox.event.transportEventId,
      providerIdempotencyKey: admission.acceptanceDelivery.deliveryId,
      presentation: {
        kind: "text",
        text: admission.acceptanceDelivery.content,
        format: "text",
      },
      contentDigest: admission.acceptanceDelivery.contentDigest,
      createdAt: input.admittedAt,
    };
    new CodingCommandService(input.store).admit({
      commandId:
        `coding-admit:${inbox.event.provider}:${inbox.event.connectionId}:${inbox.event.transportEventId}`,
      correlationId: inbox.inboxId,
      actor: { kind: "user", id: inbox.event.senderId },
      task: admission.task,
      sourceTransportMessageId: inbox.event.transportEventId,
      sourceMessageDigest: sha256Text(inbox.event.text),
      attempt: admission.attempt,
      permissionSnapshot: admission.permission,
      taskSpec: admission.spec,
      initialInput: admission.initialInput,
      references: admission.references,
      acceptanceDelivery,
      availableAt: input.admittedAt,
    });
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
        ...(this.schedule.getCodingAttemptSchedule === undefined
          ? {}
          : {
              getCodingAttemptSchedule: (attemptId: string) =>
                this.schedule.getCodingAttemptSchedule!(attemptId),
            }),
        ...(this.schedule.resumeCodingAttemptSchedule === undefined
          ? {}
          : {
              resumeCodingAttemptSchedule: (
                attemptId: string,
                availableAt: number,
              ) => this.schedule.resumeCodingAttemptSchedule!(attemptId, availableAt),
            }),
        ensureCodingDeliverySchedule: (input) =>
          ensureDelivery.call(this.schedule, input),
        ...(this.schedule.getCodingDeliverySchedule === undefined
          ? {}
          : {
              getCodingDeliverySchedule: (deliveryId: string) =>
                this.schedule.getCodingDeliverySchedule!(deliveryId),
            }),
        ...(this.schedule.recoverDeadLetterCodingDeliverySchedule === undefined
          ? {}
          : {
              recoverDeadLetterCodingDeliverySchedule: (input) =>
                this.schedule.recoverDeadLetterCodingDeliverySchedule!(input),
            }),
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
  ): { task: CodingTaskRecord; sourceForgetEpoch: number | null; incompleteScopedAdmission: boolean } | null {
    const identities = this.schedule.listInstallationWorkspaces?.(installation.installationId) ?? [installation];
    const taskId = codingTaskIdForInbox(inboxId);
    for (const identity of identities) {
      const store = this.workspaces.open(identity);
      const task = store.getCodingTask(taskId);
      if (task === null) continue;
      const incompleteScopedAdmission = store.hasIncompleteScopedCodingAdmission(taskId);
      if (!incompleteScopedAdmission) {
        this.schedule.ensureCodingTaskSchedule({
          taskId,
          installationId: task.installationId,
          availableAt: task.admittedAt,
        });
      }
      return {
        task,
        sourceForgetEpoch: store.getCodingTaskSourceForgetEpoch(taskId),
        incompleteScopedAdmission,
      };
    }
    return null;
  }

  reconcileInstallation(
    installation: ConversationInstallation,
    now: number,
  ): number {
    const identities = this.schedule.listInstallationWorkspaces?.(installation.installationId) ?? [installation];
    return identities.reduce((total, identity) => total + this.#reconcileWorkspace({ ...installation, workspaceId: identity.workspaceId }, now), 0);
  }

  #reconcileWorkspace(installation: ConversationInstallation, now: number): number {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("coding task reconciliation time is invalid");
    }
    let repaired = 0;
    const store = this.workspaces.open(installation);
    const eventSourcedTaskIds = new Set(eventSourcedCodingTaskIds(store));
    const disableLegacySchedules =
      this.schedule.disableLegacyCodingTaskMessageSchedules;
    if (disableLegacySchedules !== undefined) {
      for (const taskId of eventSourcedTaskIds) {
        repaired += disableLegacySchedules.call(this.schedule, taskId, now);
      }
    }
    for (const persisted of store.listCodingTasks()) {
      if (store.hasIncompleteScopedCodingAdmission(persisted.taskId)) continue;
      let task = persisted;
      if (task.messageProtocolVersion !== 2) continue;
      let taskSchedule = this.schedule.getCodingTaskSchedule?.(task.taskId);
      const logical = store.getLogicalCodingTask(task.taskId);
      const latestAttempt = logical === null
        ? null
        : store.getCodingTaskAttempt(logical.latestAttemptId);
      const eventSourced = eventSourcedTaskIds.has(task.taskId);
      const eventSourcedAttemptPending = eventSourced && latestAttempt !== null &&
        !["completed", "failed", "cancelled"].includes(latestAttempt.status);
      if (
        eventSourcedAttemptPending &&
        (task.status === "completed" || task.status === "failed") &&
        (taskSchedule?.status === "completed" || taskSchedule?.status === "failed")
      ) {
        const requeue = this.schedule.requeueFailedCodingTask;
        if (requeue === undefined) {
          throw new Error("coding task schedule does not support event recovery");
        }
        store.resetCodingTaskNotification(task.taskId, now);
        requeue.call(this.schedule, {
          taskId: task.taskId,
          installationId: installation.installationId,
          availableAt: now,
        });
        taskSchedule = this.schedule.getCodingTaskSchedule?.(task.taskId);
        repaired += 1;
      }
      const terminalTask =
        !eventSourcedAttemptPending &&
        (task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled");
      if (
        task.status === "cancelled" &&
        this.#reconcileCancelledAttempt(store, task, now)
      ) {
        repaired += 1;
      }
      const attentionTask = !eventSourcedAttemptPending && task.status === "waiting";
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
      if (eventSourced) {
        if (reportableTask) {
          retainCodingTaskContext(
            store,
            task,
            attentionTask ? "attention" : "terminal",
            now,
          );
        }
        continue;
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
      if (store.hasIncompleteScopedCodingAdmission(task.taskId)) continue;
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
        if (this.#reconcileCancelledAttempt(store, cancelled, now)) {
          repaired += 1;
        }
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
      if (
        (scheduled?.status === "failed" || scheduled?.status === "completed") &&
        task.status === "queued"
      ) {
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
        if (task.messageProtocolVersion !== 1 || store.hasIncompleteScopedCodingAdmission(task.taskId)) continue;
        if (
          task.status !== "completed" &&
          task.status !== "failed" &&
          task.status !== "cancelled" &&
          task.status !== "waiting"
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
    this.#reconcileAttemptOutbox(installation, now);
    return repaired;
  }

  #reconcileCancelledAttempt(
    store: ReturnType<WorkspaceManager["open"]>,
    task: CodingTaskRecord,
    now: number,
  ): boolean {
    for (let retry = 0; retry < 3; retry += 1) {
      const logical = store.getLogicalCodingTask(task.taskId);
      const attempt = logical === null
        ? null
        : store.getCodingTaskAttempt(logical.latestAttemptId);
      if (attempt === null) return false;
      if (
        attempt.status === "completed" ||
        attempt.status === "failed"
      ) {
        return false;
      }
      if (attempt.status === "cancelled") return true;

      if (attempt.currentRunId !== null) {
        const run = store.getCodingExecutionRun(attempt.currentRunId);
        if (
          run === null ||
          run.status !== "cancelled" ||
          (task.parentRuntimeRunId !== "" &&
            run.runtimeRunId !== task.parentRuntimeRunId)
        ) {
          return false;
        }
      } else if (task.parentRuntimeRunId !== "") {
        return false;
      }

      let schedule = this.schedule.getCodingAttemptSchedule?.(attempt.attemptId);
      if (schedule === null || schedule === undefined) return false;
      if (schedule.status !== "cancelled") {
        const request = this.schedule.requestCodingAttemptCancellation;
        if (request === undefined) return false;
        try {
          schedule = request.call(this.schedule, attempt.attemptId, now);
        } catch {
          continue;
        }
      }
      if (
        schedule.status === "cancel_requested" &&
        task.parentRuntimeRunId === "" &&
        this.schedule.completeCodingAttemptSchedule !== undefined
      ) {
        try {
          schedule = this.schedule.completeCodingAttemptSchedule.call(
            this.schedule,
            attempt.attemptId,
            "cancelled",
            now,
            { expectedStatus: "cancel_requested" },
          );
        } catch {
          continue;
        }
      }
      if (schedule.status !== "cancelled") return false;
      try {
        store.cancelCodingTaskAttempt({
          attemptId: attempt.attemptId,
          expectedRevision: attempt.revision,
          expectedStatus: attempt.status,
          endedAt: now,
        });
        return true;
      } catch {
        const latest = store.getCodingTaskAttempt(attempt.attemptId);
        if (latest?.status === "cancelled") return true;
        if (latest?.status === "completed" || latest?.status === "failed") {
          return false;
        }
      }
    }
    return false;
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
      current.status !== "waiting"
    ) {
      throw new Error("only a reportable coding task can repair its public projection");
    }
    const codingWorkspace = this.schedule.getCodingWorkspace?.(current.codingWorkspaceId);
    if (codingWorkspace === null || codingWorkspace === undefined) {
      throw new Error("coding task workspace is unavailable for public repair");
    }
    const summary = clipResultText(this.#pathPolicy(
      codingWorkspace,
      current.agentSnapshot.discloseCodePaths,
    ).sanitize(input.summary).trim(), 6_000);
    if (summary === "") throw new Error("coding task public repair summary is required");
    const publicProjection = {
      ...current.publicProjection,
      summary,
      resumable: current.status === "waiting",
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
      repaired.status === "waiting" ? "attention" : "terminal",
      input.now,
    );
    return repaired;
  }

  answerWaitingPrompt(input: {
    installation: ConversationInstallation;
    anchor: string;
    sourceInboxId: string;
    content: string;
    now: number;
  }): CodingTaskAttempt {
    if (
      input.sourceInboxId.trim() === "" ||
      input.content.trim() === "" ||
      !Number.isSafeInteger(input.now) ||
      input.now < 0
    ) {
      throw new Error("coding waiting reply is invalid");
    }
    const payload = inspectWaitingPromptAnchor(input.anchor);
    const store = this.workspaces.open(input.installation);
    const attempt = store.getCodingTaskAttempt(payload.attemptId);
    const task = attempt === null ? null : store.getLogicalCodingTask(attempt.taskId);
    const permission = attempt === null
      ? null
      : store.getCodingPermissionSnapshot(attempt.permissionSnapshotId);
    if (
      attempt === null ||
      task === null ||
      permission === null ||
      task.installationId !== input.installation.installationId
    ) {
      throw new Error("waiting prompt anchor does not belong to this installation");
    }
    const verified = verifyWaitingPromptAnchor(input.anchor, permission.snapshotDigest);
    const prompt = store.getCodingWaitingPrompt(verified.waitingPromptId);
    if (
      verified.attemptId !== attempt.attemptId ||
      prompt === null ||
      prompt.attemptId !== attempt.attemptId ||
      prompt.expectedAttemptRevision !== verified.expectedAttemptRevision
    ) {
      throw new Error("waiting prompt anchor does not match an active prompt");
    }
    const workspace = this.schedule.getCodingWorkspace?.(permission.codingWorkspaceId);
    let scopedWorkspaces: ResolvedFrozenCodingRepository[] | null = null;
    let scopedAuthorityValid = true;
    if (permission.repositoryScope !== undefined) {
      try {
        scopedWorkspaces = this.#resolveFrozenRepositoryScope(
          input.installation,
          permission,
          false,
        );
      } catch {
        scopedAuthorityValid = false;
      }
    }
    const authorityValid =
      scopedAuthorityValid &&
      workspace !== null &&
      workspace !== undefined &&
      workspace.enabled &&
      workspace.revision === permission.codingWorkspaceRevision &&
      sha256Text(realpathSync(workspace.rootPath)) ===
        permission.codingWorkspaceRootDigest &&
      (permission.expiresAt === null || permission.expiresAt >= input.now);
    if (!authorityValid || prompt.expiresAt < input.now) {
      if (prompt.state === "active" && attempt.status === "waiting_user") {
        store.expireCodingWaitingPrompt({
          waitingPromptId: prompt.waitingPromptId,
          expectedAttemptRevision: prompt.expectedAttemptRevision,
          expiredAt: input.now,
        });
        const scheduled = this.schedule.getCodingAttemptSchedule?.(attempt.attemptId);
        if (
          scheduled !== null &&
          scheduled !== undefined &&
          scheduled.status !== "cancelled"
        ) {
          this.schedule.requestCodingAttemptCancellation?.(attempt.attemptId, input.now);
        }
      }
      throw new Error(
        authorityValid
          ? "coding waiting prompt expired; create a new attempt"
          : "coding attempt authority changed; create a new attempt",
      );
    }
    const discloseCodePaths =
      store.getCodingTask(task.taskId)?.agentSnapshot.discloseCodePaths ?? false;
    const policy = this.#pathPolicy(
      scopedWorkspaces?.map((item) => item.workspace) ?? workspace,
      discloseCodePaths,
    );
    const content = policy.sanitize(input.content).slice(0, 64_000);
    const reply: CodingAttemptInput = {
      attemptId: attempt.attemptId,
      ordinal: store.listCodingAttemptInputs(attempt.attemptId).length + 1,
      kind: "waiting_reply",
      waitingPromptId: prompt.waitingPromptId,
      sourceInboxId: input.sourceInboxId,
      content,
      contentDigest: sha256Text(content),
      createdAt: input.now,
    };
    const eventSourced = store.domainEvents()
      .readAggregate("coding_attempt", attempt.attemptId)
      .some((event) => event.eventType === "CodingAttemptCreated");
    const resumed = eventSourced
      ? (() => {
          new CodingCommandService(store).resumeWaitingAttempt({
            commandId: `coding-waiting-reply:${attempt.attemptId}:${reply.ordinal}:${reply.contentDigest}`,
            correlationId: input.sourceInboxId,
            actor: { kind: "user", id: task.actorId },
            anchor: input.anchor,
            input: reply,
            availableAt: input.now,
          });
          const projected = store.getCodingTaskAttempt(attempt.attemptId);
          if (projected === null) {
            throw new Error("coding waiting reply projection is unavailable");
          }
          return projected;
        })()
      : store.answerCodingWaitingPrompt({
          waitingPromptId: prompt.waitingPromptId,
          expectedAttemptRevision: verified.expectedAttemptRevision,
          reply,
          answeredAt: input.now,
        });
    const resumeAttempt = this.schedule.resumeCodingAttemptSchedule;
    if (resumeAttempt === undefined) {
      throw new Error("coding attempt schedule does not support waiting resume");
    }
    resumeAttempt.call(this.schedule, resumed.attemptId, input.now);
    const legacy = store.getCodingTask(task.taskId);
    if (legacy?.status === "waiting") {
      const queued = store.transitionCodingTask({
        taskId: legacy.taskId,
        expectedRevision: legacy.revision,
        expectedStatus: "waiting",
        nextStatus: "queued",
        updatedAt: input.now,
        eventType: "operator.waiting_reply",
        detail: {
          waitingPromptId: prompt.waitingPromptId,
          sourceInboxId: input.sourceInboxId,
        },
        patch: {
          resultText: "",
          errorText: "",
          completedAt: null,
        },
      });
      const requeue = this.schedule.requeueFailedCodingTask;
      if (requeue === undefined) {
        throw new Error("coding task schedule does not support waiting resume");
      }
      requeue.call(this.schedule, {
        taskId: queued.taskId,
        installationId: queued.installationId,
        availableAt: input.now,
      });
    }
    this.#reconcileAttemptOutbox(input.installation, input.now);
    return resumed;
  }

  requestCancellation(input: {
    installation: ConversationInstallation;
    taskId: string;
    expectedRevision: number;
    expectedAttemptId?: string;
    expectedAttemptRevision?: number;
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
    const logical = store.getLogicalCodingTask(current.taskId);
    let durableAttempt = logical === null
      ? null
      : store.getCodingTaskAttempt(logical.latestAttemptId);
    if (
      input.expectedAttemptId !== undefined &&
      input.expectedAttemptId !== durableAttempt?.attemptId
    ) {
      throw new Error(`coding task attempt ${input.expectedAttemptId} changed`);
    }
    if (
      input.expectedAttemptRevision !== undefined &&
      input.expectedAttemptRevision !== durableAttempt?.revision
    ) {
      throw new Error(
        `coding task attempt ${durableAttempt?.attemptId ?? "unknown"} revision conflict`,
      );
    }
    if (
      durableAttempt !== null &&
      durableAttempt.status !== "completed" &&
      durableAttempt.status !== "failed" &&
      durableAttempt.status !== "cancelled"
    ) {
      const requestAttempt = this.schedule.requestCodingAttemptCancellation;
      if (requestAttempt === undefined) {
        throw new Error("coding attempt schedule does not support cancellation");
      }
      const attemptSchedule = requestAttempt.call(
        this.schedule,
        durableAttempt.attemptId,
        input.now,
      );
      if (attemptSchedule.status === "cancelled") {
        durableAttempt = store.cancelCodingTaskAttempt({
          attemptId: durableAttempt.attemptId,
          expectedRevision: durableAttempt.revision,
          expectedStatus: durableAttempt.status,
          endedAt: input.now,
        });
      }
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
    expectedAttemptId?: string;
    expectedAttemptRevision?: number;
    now: number;
  }): CodingTaskRetryResult {
    if (!Number.isSafeInteger(input.now) || input.now < 0) {
      throw new Error("coding task retry time is invalid");
    }
    const store = this.workspaces.open(input.installation);
    const current = store.getCodingTask(input.taskId);
    if (current === null) throw new Error(`coding task ${input.taskId} not found`);
    if (store.hasIncompleteScopedCodingAdmission(input.taskId)) {
      throw new Error("coding task's scoped repository permission was not persisted");
    }
    if (current.revision !== input.expectedRevision) {
      throw new Error(`coding task ${input.taskId} revision conflict`);
    }
    if (
      current.status !== "failed" &&
      current.status !== "waiting" &&
      current.status !== "completed"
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
    const logical = store.getLogicalCodingTask(current.taskId);
    if (logical === null) throw new Error("coding task has no durable logical record");
    let durableAttempt = store.getCodingTaskAttempt(logical.latestAttemptId);
    if (durableAttempt === null) throw new Error("coding task has no durable attempt");
    if (
      input.expectedAttemptId !== undefined &&
      input.expectedAttemptId !== durableAttempt.attemptId
    ) {
      throw new Error(`coding task attempt ${input.expectedAttemptId} changed`);
    }
    if (
      input.expectedAttemptRevision !== undefined &&
      input.expectedAttemptRevision !== durableAttempt.revision
    ) {
      throw new Error(`coding task attempt ${durableAttempt.attemptId} revision conflict`);
    }
    if (!activationResend) {
      durableAttempt = this.#closeRetryPredecessor(store, current, durableAttempt, input.now);
    }
    if (activationResend && durableAttempt.status === "waiting_user") {
      const permission = store.getCodingPermissionSnapshot(
        durableAttempt.permissionSnapshotId,
      );
      const prompt = durableAttempt.waitingPromptId === null
        ? null
        : store.getCodingWaitingPrompt(durableAttempt.waitingPromptId);
      if (permission === null || prompt === null) {
        throw new Error("activation resend has no frozen waiting authority");
      }
      if (permission.repositoryScope !== undefined) {
        this.#resolveFrozenRepositoryScope(input.installation, permission, false);
      }
      new CodingCommandService(store).approveActivationResend({
        commandId:
          `coding-activation-resend:${durableAttempt.attemptId}:${durableAttempt.revision}:${sha256Text(current.resumeId || current.parentRuntimeRunId)}`,
        correlationId: current.taskId,
        actor: { kind: "operator", id: "coding-task-retry" },
        attemptId: durableAttempt.attemptId,
        waitingPromptId: prompt.waitingPromptId,
        expectedAttemptRevision: durableAttempt.revision,
        approvedSourceRunId: current.resumeId || current.parentRuntimeRunId,
        authorityDigest: permission.snapshotDigest,
        availableAt: input.now,
      });
      const projected = store.getCodingTaskAttempt(durableAttempt.attemptId);
      if (projected === null) {
        throw new Error("activation resend projection is unavailable");
      }
      durableAttempt = projected;
    }
    const continuation = activationResend
      ? durableAttempt
      : this.#createContinuationAttempt({
          installation: input.installation,
          store,
          legacyTask: current,
          predecessor: durableAttempt,
          now: input.now,
        });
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
    this.#reconcileAttemptOutbox(input.installation, input.now);
    return Object.assign(result, {
      attemptId: continuation.attemptId,
      attemptNumber: continuation.attemptNumber,
      continuesAttemptId: continuation.continuesAttemptId,
    });
  }

  requestContinue(input: {
    installation: ConversationInstallation;
    taskId: string;
    expectedRevision: number;
    expectedAttemptId?: string;
    expectedAttemptRevision?: number;
    now: number;
  }): CodingTaskRetryResult {
    return this.requestRetry(input);
  }

  #closeRetryPredecessor(
    store: ReturnType<WorkspaceManager["open"]>,
    legacyTask: CodingTaskRecord,
    predecessor: CodingTaskAttempt,
    now: number,
  ): CodingTaskAttempt {
    if (
      predecessor.status === "completed" ||
      predecessor.status === "failed" ||
      predecessor.status === "cancelled"
    ) {
      return predecessor;
    }
    if (legacyTask.status === "waiting") {
      const cancelled = store.cancelCodingTaskAttempt({
        attemptId: predecessor.attemptId,
        expectedRevision: predecessor.revision,
        expectedStatus: predecessor.status,
        endedAt: now,
      });
      this.#completeAttemptSchedule(cancelled.attemptId, "cancelled", now);
      return cancelled;
    }
    let running = predecessor;
    if (running.status !== "running") {
      running = store.transitionCodingTaskAttempt({
        attemptId: running.attemptId,
        expectedRevision: running.revision,
        expectedStatus: running.status,
        nextStatus: "running",
        updatedAt: now,
        patch: { startedAt: running.startedAt ?? now },
      });
    }
    const summary = legacyTask.publicProjection.summary.trim();
    if (legacyTask.status === "completed" && summary !== "") {
      const gaps: string[] = [];
      const result = createCodingTaskResult({
        resultId: resultId(running.attemptId),
        attemptId: running.attemptId,
        draft: {
          quality: gaps.length === 0 ? "complete" : "with_gaps",
          summary,
          facts: [],
          evidence: [],
          artifacts: [],
          gaps,
        },
        createdAt: now,
      });
      const completed = store.publishCodingAttemptResult({
        attemptId: running.attemptId,
        expectedRevision: running.revision,
        result,
        deliveries: [],
        endedAt: now,
      });
      this.#completeAttemptSchedule(completed.attemptId, "completed", now);
      return completed;
    }
    const failed = store.finishCodingTaskAttempt({
      attemptId: running.attemptId,
      expectedRevision: running.revision,
      expectedStatus: "running",
      nextStatus: "failed",
      endedAt: now,
    });
    this.#completeAttemptSchedule(failed.attemptId, "failed", now);
    return failed;
  }

  #completeAttemptSchedule(
    attemptIdValue: string,
    status: "completed" | "failed" | "cancelled",
    now: number,
  ): void {
    const schedule = this.schedule.getCodingAttemptSchedule?.(attemptIdValue);
    if (schedule === null || schedule === undefined || schedule.status === status) return;
    this.schedule.completeCodingAttemptSchedule?.(
      attemptIdValue,
      status,
      now,
      { expectedStatus: schedule.status },
    );
  }

  #createContinuationAttempt(input: {
    installation: ConversationInstallation;
    store: ReturnType<WorkspaceManager["open"]>;
    legacyTask: CodingTaskRecord;
    predecessor: CodingTaskAttempt;
    now: number;
  }): CodingTaskAttempt {
    const workspace = this.schedule.getCodingWorkspace?.(
      input.legacyTask.codingWorkspaceId,
    );
    if (workspace === null || workspace === undefined || !workspace.enabled) {
      throw new Error("coding task workspace is unavailable for a new attempt");
    }
    const workspaceRootDigest = sha256Text(realpathSync(workspace.rootPath));
    const previousSpec = input.store.getCodingTaskSpec(input.predecessor.taskSpecId);
    const previousPermission = input.store.getCodingPermissionSnapshot(
      input.predecessor.permissionSnapshotId,
    );
    if (previousSpec === null || previousPermission === null) {
      throw new Error("coding task predecessor has no frozen specification");
    }
    const refreshedScope = previousPermission.repositoryScope === undefined
      ? null
      : this.#resolveFrozenRepositoryScope(
          input.installation,
          previousPermission,
          true,
        );
    const nextAttemptId = attemptId(
      input.legacyTask.taskId,
      input.predecessor.attemptNumber + 1,
    );
    const { snapshotDigest: _previousAuthorityDigest, ...previousPermissionContent } =
      previousPermission;
    const permissionBase: Omit<CodingPermissionSnapshot, "snapshotDigest"> = {
      ...previousPermissionContent,
      permissionSnapshotId: permissionSnapshotId(nextAttemptId),
      attemptId: nextAttemptId,
      codingWorkspaceRevision: workspace.revision,
      codingWorkspaceRootDigest: workspaceRootDigest,
      ...(refreshedScope === null
        ? {}
        : {
            repositoryScope: {
              defaultRepositoryId:
                previousPermission.repositoryScope!.defaultRepositoryId,
              repositories: refreshedScope.map((item) => ({
                ...item.frozen,
                codingWorkspaceRevision: item.workspace.revision,
                rootDigest: sha256Text(realpathSync(item.workspace.rootPath)),
                displayName: item.workspace.displayName,
              })),
            },
          }),
      knowledgeRevisions: input.store.activeStaticBundleRevisions(),
      authorizedBy: input.legacyTask.actorId,
      authorizedAt: input.now,
    };
    const permission: CodingPermissionSnapshot = {
      ...permissionBase,
      snapshotDigest: canonicalDigest(permissionBase),
    };
    const pathPolicy = this.#pathPolicy(
      refreshedScope?.map((item) => item.workspace) ?? workspace,
      input.legacyTask.agentSnapshot.discloseCodePaths,
    );
    const references = [...previousSpec.references];
    if (input.predecessor.resultId !== null) {
      const priorResult = input.store.getCodingTaskResult(input.predecessor.resultId);
      if (priorResult === null) {
        throw new Error("coding task predecessor result is unavailable");
      }
      references.push(projectCodingTaskReference({
        taskId: input.legacyTask.taskId,
        result: priorResult,
        pathPolicy,
      }));
    }
    const uniqueReferences = [...new Map(
      references.map((reference) => [reference.resultId, reference]),
    ).values()].slice(-8);
    const attempt: CodingTaskAttempt = {
      attemptId: nextAttemptId,
      taskId: input.legacyTask.taskId,
      attemptNumber: input.predecessor.attemptNumber + 1,
      continuesAttemptId: input.predecessor.attemptId,
      status: "queued",
      taskSpecId: taskSpecId(nextAttemptId),
      permissionSnapshotId: permission.permissionSnapshotId,
      executorKind: input.predecessor.executorKind,
      executorIdentity: input.predecessor.executorIdentity,
      currentRunId: null,
      resultId: null,
      waitingPromptId: null,
      revision: 1,
      queuedAt: input.now,
      startedAt: null,
      endedAt: null,
      updatedAt: input.now,
    };
    const { specDigest: _previousSpecDigest, ...previousSpecContent } = previousSpec;
    const specBase: Omit<CodingTaskSpec, "specDigest"> = {
      ...previousSpecContent,
      taskSpecId: attempt.taskSpecId,
      attemptId: attempt.attemptId,
      references: uniqueReferences,
      permissionSnapshot: permission,
      workspace: {
        ...previousSpec.workspace,
        workspaceId: workspace.codingWorkspaceId,
        displayName: workspace.displayName,
        rootDigest: workspaceRootDigest,
        worktreeMode: "none",
      },
    };
    const spec: CodingTaskSpec = {
      ...specBase,
      specDigest: canonicalDigest(specBase),
    };
    const previousInput = input.store
      .listCodingAttemptInputs(input.predecessor.attemptId)
      .find((item) => item.kind === "initial");
    const content = pathPolicy.sanitize(previousInput?.content ?? previousSpec.goal)
      .slice(0, 64_000);
    const initialInput: CodingAttemptInput = {
      attemptId: attempt.attemptId,
      ordinal: 1,
      kind: "initial",
      waitingPromptId: null,
      sourceInboxId: input.legacyTask.sourceInboxId,
      content,
      contentDigest: sha256Text(content),
      createdAt: input.now,
    };
    const acceptanceContent = "已创建新的编程任务尝试。";
    const admittedEvent = input.store.domainEvents()
      .readAggregate("coding_task", input.legacyTask.taskId)
      .find((event) => event.eventType === "CodingTaskAdmitted");
    const admittedPayload = admittedEvent?.payload as
      | CodingTaskAdmittedV1
      | undefined;
    if (admittedPayload === undefined) {
      const legacyAcceptance: CodingAcceptanceDelivery = {
        deliveryId: `${attempt.attemptId}:delivery:acceptance`,
        attemptId: attempt.attemptId,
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
        createdAt: input.now,
        updatedAt: input.now,
      };
      return input.store.admitCodingTaskContinuation({
        taskId: input.legacyTask.taskId,
        predecessorAttemptId: input.predecessor.attemptId,
        expectedPredecessorRevision: input.predecessor.revision,
        attempt,
        permission,
        spec,
        references: uniqueReferences,
        initialInput,
        acceptanceDelivery: legacyAcceptance,
        scheduleAvailableAt: input.now,
      }).attempt;
    }
    if (admittedPayload?.sourceTransportMessageId.trim() === "") {
      throw new Error("coding task continuation has no source transport message");
    }
    const acceptanceDelivery: CodingDeliveryRequestV1 = {
      deliveryId: `${attempt.attemptId}:delivery:acceptance`,
      attemptId: attempt.attemptId,
      resultId: null,
      terminalStatus: null,
      stage: "acceptance",
      channel: input.installation.provider,
      targetConversationId: input.legacyTask.conversationId,
      sourceTransportMessageId: admittedPayload.sourceTransportMessageId,
      providerIdempotencyKey: `${attempt.attemptId}:delivery:acceptance`,
      presentation: {
        kind: "text",
        text: acceptanceContent,
        format: "text",
      },
      contentDigest: sha256Text(acceptanceContent),
      createdAt: input.now,
    };
    const anchor = createContinuationAnchor({
      taskId: input.legacyTask.taskId,
      attemptId: input.predecessor.attemptId,
      expectedAttemptRevision: input.predecessor.revision,
    }, previousPermission.snapshotDigest);
    const result = new CodingCommandService(input.store).createContinuation({
      commandId: `coding-continue:${attempt.attemptId}`,
      correlationId: input.legacyTask.taskId,
      actor: { kind: "user", id: input.legacyTask.actorId },
      anchor,
      attempt,
      permissionSnapshot: permission,
      taskSpec: spec,
      references: uniqueReferences,
      initialInput,
      acceptanceDelivery,
      availableAt: input.now,
    });
    const created = input.store.getCodingTaskAttempt(result.result.attemptId);
    if (created === null) {
      throw new Error("coding task continuation projection is unavailable");
    }
    return created;
  }

  #resolveFrozenRepositoryScope(
    installation: ConversationInstallation,
    permission: CodingPermissionSnapshot,
    allowWorkspaceRefresh: boolean,
  ): ResolvedFrozenCodingRepository[] {
    const scope = permission.repositoryScope;
    if (scope === undefined) return [];
    return scope.repositories.map((frozen) => {
      const workspace = this.schedule.getCodingWorkspace?.(frozen.codingWorkspaceId);
      if (
        workspace === null ||
        workspace === undefined ||
        !workspace.enabled ||
        (!allowWorkspaceRefresh &&
          (workspace.revision !== frozen.codingWorkspaceRevision ||
            sha256Text(realpathSync(workspace.rootPath)) !== frozen.rootDigest))
      ) {
        throw new Error("coding repository scope authority changed");
      }
      return { frozen, workspace };
    });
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
        getCodingWorkspace: (codingWorkspaceId) =>
          this.schedule.getCodingWorkspace?.(codingWorkspaceId) ?? null,
        listWorkspacePools: () => this.schedule.listWorkspacePools?.() ?? [],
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
