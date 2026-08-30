import type {
  AgentDefinition,
  ConversationInstallation,
} from "../domain.ts";
import { RuntimeHostError } from "../runtime/runtime-host.ts";
import type {
  CodingTaskScheduleRecord,
  InboxRecord,
  Registry,
} from "../storage/registry.ts";
import type { CodingTaskRecord } from "../coding/task-model.ts";
import type { CodingTaskService } from "../coding/task-service.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import { IntakeDecisionCommandService } from "../intake/intake-events.ts";
import { DurableIntakeService } from "../intake/intake-service.ts";
import type { UnifiedIntakePort } from "../intake/intake-model.ts";
import {
  renderCodingTaskAcknowledgement,
  renderCodingTaskDeferredAcknowledgement,
  renderCodingTaskForegroundPreamble,
  renderCodingTaskRecoveryAcknowledgement,
} from "./task-admission-service.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";

const CODING_ONLY_CLARIFICATION =
  "这个 Agent 当前只启用了编程能力。请把需求描述成明确的编程任务，例如在已绑定代码仓中完成修改、检查或测试。";
const CODING_WORKSPACE_UNAVAILABLE =
  "我判断这是一个编程任务，但当前会话还没有绑定可用的代码工作区。请管理员完成绑定后再试。";
const INTAKE_RETRY_MESSAGE =
  "这次没有顺利完成任务判断，请重新发送一次；我不会在不确定时直接执行代码。";
const EXPLICIT_READ_ONLY_MARKERS =
  /(?:只读|仅(?:检查|分析|阅读)|(?:不|不要|无需)修改(?:任何)?(?:代码|源码|仓库|项目|工作区|文件)|别改(?:代码|源码|仓库|项目|工作区|文件)|\bread[ -]?only\b|\b(?:do not|don't) modify (?:the )?(?:code|source|repository|repo|project|workspace|files?)\b|\bwithout (?:modifying|changing) (?:any )?(?:code|source|repository|repo|project|workspace|files?)\b|\bno changes (?:to )?(?:the )?(?:code|source|repository|repo|project|workspace|files?)\b|\b(?:inspect|analy[sz]e) (?:the )?(?:code|source|repository|repo|project|workspace|files?) only\b)/iu;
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
    private readonly runtime: UnifiedIntakePort,
    private readonly codingTasks: CodingTaskService,
    private readonly worker: { workerId: string; leaseMs: number },
    private readonly briefBudget: {
      timeoutMs?: number;
      settlementMarginMs?: number;
    } = {},
  ) {}

  async route(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    workspace: WorkspaceStore;
    now: number;
    conversationContext?: ReadonlyArray<{
      direction: "inbound" | "assistant";
      actorDisplayName: string;
      text: string;
    }>;
  }): Promise<IntakeRoute> {
    const { installation, inbox, agent, now, workspace } = input;
    const commands = new IntakeDecisionCommandService(workspace, { now: () => now });
    const existing = this.codingTasks.existingForInbox(
      installation,
      inbox.inboxId,
    );
    if (existing !== null) {
      if (
        inbox.attemptCount > 1 &&
        commands.resolveRecorded(inbox.inboxId) !== null
      ) {
        commands.recordReplay({
          inboxId: inbox.inboxId,
          correlationId: inbox.inboxId,
          agentId: agent.agentId,
          inboxAttemptNumber: inbox.attemptCount,
        });
      }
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

    const codingWorkspace =
      installation.codingWorkspaceId === null
        ? null
        : this.registry.getCodingWorkspace(installation.codingWorkspaceId);
    const pathPolicy = new PublicPathPolicy({
      roots: codingWorkspace === null
        ? []
        : [{ path: codingWorkspace.rootPath, displayName: codingWorkspace.displayName }],
    });
    const conversationContext = (input.conversationContext ?? []).slice(-8).map((message) => ({
      direction: message.direction,
      actorDisplayName: Array.from(pathPolicy.sanitize(message.actorDisplayName)).slice(0, 120).join(""),
      text: Array.from(pathPolicy.sanitize(message.text)).slice(0, 1_000).join(""),
    }));
    const record = await new DurableIntakeService(this.runtime, commands, {
      pathPolicy,
      ...this.briefBudget,
      now: () => now,
    }).resolve({
      inboxId: inbox.inboxId,
      agentId: agent.agentId,
      correlationId: inbox.inboxId,
      sessionScopeId: `intake:${inbox.inboxId}`,
      workspaceId: installation.workspaceId,
      instructionRevision: agent.revision,
      modelId: agent.modelId,
      message: inbox.event.text,
      capabilityPacks: agent.capabilityPacks,
      codingWorkspace: {
        available: codingWorkspace !== null && codingWorkspace.enabled,
        displayName: codingWorkspace?.displayName ?? "未绑定编程空间",
      },
      ...(conversationContext.length === 0 ? {} : { conversationContext }),
    }, {
      codingExecutionMode: agent.codingExecutionMode,
      inboxAttemptNumber: Math.max(1, inbox.attemptCount),
    });
    if (record.state === "failed") {
      return { kind: "clarification", message: INTAKE_RETRY_MESSAGE };
    }
    const decision = record.decision;
    if (decision.status === "clarification_required") {
      return { kind: "clarification", message: decision.question };
    }
    if (decision.route === "sync_answer") {
      return assistant
        ? { kind: "assistant" }
        : { kind: "refusal", message: CODING_ONLY_CLARIFICATION };
    }
    if (!coding) {
      throw new RuntimeHostError(
        "runtime_contract_invalid",
        "Runtime selected a capability the Agent does not grant",
        false,
      );
    }
    if (codingWorkspace === null || !codingWorkspace.enabled) {
      return { kind: "refusal", message: CODING_WORKSPACE_UNAVAILABLE };
    }
    const explicitReadOnly = EXPLICIT_READ_ONLY_MARKERS.test(inbox.event.text);
    const requiresWrite = explicitReadOnly ? false : decision.requiresWrite;
    if (
      inbox.event.conversationKind !== "group" &&
      inbox.event.conversationKind !== "direct"
    ) {
      throw new Error("coding task source conversation is unsupported");
    }
    const acknowledgement = renderCodingTaskAcknowledgement(
      decision.brief,
      inbox.event.conversationKind,
    );
    const taskAgent = agent;
    const referenceResultIds = this.codingTasks.referenceResultIdsForMessage(
      installation,
      inbox.event.text,
    );
    let admitted = this.codingTasks.admitForIntake({
      installation,
      inbox,
      agent: taskAgent,
      codingWorkspace,
      brief: decision.brief,
      backgroundAcknowledgement: acknowledgement,
      workerId: this.worker.workerId,
      leaseMs: this.worker.leaseMs,
      requiresWrite,
      ...(referenceResultIds.length === 0 ? {} : { referenceResultIds }),
      admittedAt: now,
    });
    let message = taskAgent.codingExecutionMode === "foreground"
      ? renderCodingTaskForegroundPreamble(decision.brief)
      : acknowledgement;
    if (admitted.disposition === "foreground_deferred") {
      message = renderCodingTaskDeferredAcknowledgement(
        decision.brief,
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
