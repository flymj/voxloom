import type {
  AgentDefinition,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import type { IntentPreview } from "../runtime/runtime-host.ts";
import type {
  CodingTaskScheduleRecord,
  InboxRecord,
  Registry,
} from "../storage/registry.ts";
import type { CodingTaskRecord } from "../coding/task-model.ts";
import type { CodingTaskService } from "../coding/task-service.ts";
import {
  renderCodingTaskAcknowledgement,
  renderCodingTaskDeferredAcknowledgement,
  renderCodingTaskForegroundPreamble,
  renderCodingTaskRecoveryAcknowledgement,
  TaskAdmissionService,
  type CodingTaskPreparationPort,
} from "./task-admission-service.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";

const CODING_ONLY_CLARIFICATION =
  "这个 Agent 当前只启用了编程能力。请把需求描述成明确的编程任务，例如在已绑定代码仓中完成修改、检查或测试。";
const CODING_WORKSPACE_UNAVAILABLE =
  "我判断这是一个编程任务，但当前会话还没有绑定可用的代码工作区。请管理员完成绑定后再试。";
const CODING_INTENT_CONFIDENCE_THRESHOLD = 0.8;
const CODING_INTENT_CLARIFICATION =
  "我还不能确定你的意思。请确认一下：是否需要我检查并修改代码仓库？如果是，也请补充期望结果。";

export interface IntentPreviewPort {
  resolveIntent(input: {
    correlationId: string;
    message: string;
  }): Promise<IntentPreview>;
}

export type IntakeRoute =
  | { kind: "assistant" }
  | {
      kind: "coding";
      task: CodingTaskRecord;
      schedule: CodingTaskScheduleRecord;
      ownership:
        | "background_queued"
        | "foreground_owned"
        | "foreground_deferred"
        | "foreign_owned"
        | "terminal";
      message: string;
    }
  | { kind: "clarification"; message: string }
  | { kind: "refusal"; message: string };

export class IntakeRouter {
  constructor(
    private readonly registry: Registry,
    private readonly runtime: IntentPreviewPort & CodingTaskPreparationPort,
    private readonly codingTasks: CodingTaskService,
    private readonly worker: { workerId: string; leaseMs: number },
  ) {}

  async route(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    now: number;
    conversationContext?: ReadonlyArray<{
      direction: "inbound" | "assistant";
      actorDisplayName: string;
      text: string;
    }>;
  }): Promise<IntakeRoute> {
    const { installation, inbox, agent, now } = input;
    const existing = this.codingTasks.existingForInbox(
      installation,
      inbox.inboxId,
    );
    if (existing !== null) {
      const schedule = this.registry.getCodingTaskSchedule(existing.taskId);
      if (schedule === null) {
        throw new Error("existing coding task has no schedule");
      }
      const terminal =
        existing.status === "completed" ||
        existing.status === "failed" ||
        existing.status === "cancelled";
      const liveLease =
        schedule.leaseOwner !== null &&
        schedule.leaseUntil !== null &&
        schedule.leaseUntil >= now;
      const ownership = terminal
        ? "terminal"
        : liveLease && schedule.leaseOwner === this.worker.workerId
        ? "foreground_owned"
        : liveLease
        ? "foreign_owned"
        : existing.executionMode === "background"
        ? "background_queued"
        : "foreground_deferred";
      return {
        kind: "coding",
        task: existing,
        schedule,
        ownership,
        message: ownership === "foreground_owned"
          ? renderCodingTaskForegroundPreamble(existing.taskBrief)
          : ownership === "foreground_deferred"
          ? renderCodingTaskRecoveryAcknowledgement(
              existing.taskBrief,
              existing.conversationKind,
            )
          : renderCodingTaskAcknowledgement(
              existing.taskBrief,
              existing.conversationKind,
            ),
      };
    }
    const assistant = agent.capabilityPacks.includes("assistant");
    const coding = agent.capabilityPacks.includes("coding");
    if (assistant && !coding) {
      return { kind: "assistant" };
    }

    const preview = await this.runtime.resolveIntent({
      correlationId: inbox.inboxId,
      message: inbox.event.text,
    });
    if (
      preview.correlationId !== inbox.inboxId ||
      (preview.selectedCapability === "assistant" && preview.requiresWrite)
    ) {
      throw new Error("Runtime returned an inconsistent intent preview");
    }
    if (preview.selectedCapability === "assistant") {
      return assistant
        ? { kind: "assistant" }
        : { kind: "refusal", message: CODING_ONLY_CLARIFICATION };
    }
    if (preview.confidence < CODING_INTENT_CONFIDENCE_THRESHOLD) {
      return { kind: "clarification", message: CODING_INTENT_CLARIFICATION };
    }
    if (!coding) {
      throw new Error("Runtime selected a capability the Agent does not grant");
    }
    const codingWorkspace =
      installation.codingWorkspaceId === null
        ? null
        : this.registry.getCodingWorkspace(installation.codingWorkspaceId);
    if (codingWorkspace === null || !codingWorkspace.enabled) {
      return { kind: "refusal", message: CODING_WORKSPACE_UNAVAILABLE };
    }
    const pathPolicy = new PublicPathPolicy({
      roots: [{ path: codingWorkspace.rootPath, displayName: codingWorkspace.displayName }],
    });
    const conversationContext = (input.conversationContext ?? []).slice(-8).map((message) => ({
      direction: message.direction,
      actorDisplayName: Array.from(pathPolicy.sanitize(message.actorDisplayName)).slice(0, 120).join(""),
      text: Array.from(pathPolicy.sanitize(message.text)).slice(0, 1_000).join(""),
    }));
    const preparation = await new TaskAdmissionService(this.runtime, {
      pathPolicy,
    }).prepare({
      correlationId: `prepare:${inbox.inboxId}`,
      sessionScopeId: `coding-task-prepare:${inbox.inboxId}`,
      workspaceId: installation.workspaceId,
      instructionRevision: agent.revision,
      modelId: agent.modelId,
      workspaceDisplayName: codingWorkspace.displayName,
      message: inbox.event.text,
      ...(conversationContext.length === 0 ? {} : { conversationContext }),
    });
    if (preparation.status === "clarification_required") {
      return { kind: "clarification", message: preparation.question };
    }
    if (
      inbox.event.conversationKind !== "group" &&
      inbox.event.conversationKind !== "direct"
    ) {
      throw new Error("coding task source conversation is unsupported");
    }
    const acknowledgement = renderCodingTaskAcknowledgement(
      preparation.brief,
      inbox.event.conversationKind,
    );
    let admitted = this.codingTasks.admitForIntake({
      installation,
      inbox,
      agent,
      codingWorkspace,
      brief: preparation.brief,
      backgroundAcknowledgement: acknowledgement,
      workerId: this.worker.workerId,
      leaseMs: this.worker.leaseMs,
      requiresWrite: preview.requiresWrite,
      admittedAt: now,
    });
    let message = agent.codingExecutionMode === "foreground"
      ? renderCodingTaskForegroundPreamble(preparation.brief)
      : acknowledgement;
    if (admitted.disposition === "foreground_deferred") {
      message = renderCodingTaskDeferredAcknowledgement(
        preparation.brief,
        inbox.event.conversationKind,
      );
      const task = this.codingTasks.deferForegroundToBackground({
        installation,
        taskId: admitted.task.taskId,
        owner: this.worker.workerId,
        acknowledgement: message,
        now,
      });
      admitted = { ...admitted, task };
    }
    return {
      kind: "coding",
      task: admitted.task,
      schedule: admitted.schedule,
      ownership: admitted.disposition === "existing"
        ? admitted.schedule.leaseOwner === this.worker.workerId &&
            admitted.schedule.leaseUntil !== null &&
            admitted.schedule.leaseUntil >= now
          ? "foreground_owned"
          : admitted.schedule.leaseOwner === null ||
              admitted.schedule.leaseUntil === null ||
              admitted.schedule.leaseUntil < now
          ? "foreground_deferred"
          : "foreign_owned"
        : admitted.disposition,
      message,
    };
  }
}
