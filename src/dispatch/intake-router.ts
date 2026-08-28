import type {
  AgentDefinition,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import type { IntentPreview } from "../runtime/runtime-host.ts";
import type { InboxRecord, Registry } from "../storage/registry.ts";
import type { CodingTaskRecord } from "../coding/task-model.ts";
import type { CodingTaskService } from "../coding/task-service.ts";
import {
  renderCodingTaskAcknowledgement,
  TaskAdmissionService,
  type CodingTaskPreparationPort,
} from "./task-admission-service.ts";

const CODING_ONLY_CLARIFICATION =
  "这个 Agent 当前只启用了编程能力。请把需求描述成明确的编程任务，例如在已绑定代码仓中完成修改、检查或测试。";
const CODING_WORKSPACE_UNAVAILABLE =
  "我判断这是一个编程任务，但当前会话还没有绑定可用的代码工作区。请管理员完成绑定后再试。";

export interface IntentPreviewPort {
  resolveIntent(input: {
    correlationId: string;
    message: string;
  }): Promise<IntentPreview>;
}

export type IntakeRoute =
  | { kind: "assistant"; codingWorkspace: CodingWorkspaceDefinition | null }
  | { kind: "coding"; task: CodingTaskRecord; message: string }
  | { kind: "clarification"; message: string }
  | { kind: "refusal"; message: string };

export class IntakeRouter {
  constructor(
    private readonly registry: Registry,
    private readonly runtime: IntentPreviewPort & CodingTaskPreparationPort,
    private readonly codingTasks: CodingTaskService,
  ) {
    this.admission = new TaskAdmissionService(runtime);
  }

  private readonly admission: TaskAdmissionService;

  async route(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    now: number;
  }): Promise<IntakeRoute> {
    const { installation, inbox, agent, now } = input;
    const existing = this.codingTasks.existingForInbox(
      installation,
      inbox.inboxId,
    );
    if (existing !== null) {
      return {
        kind: "coding",
        task: existing,
        message: renderCodingTaskAcknowledgement(
          existing.taskBrief,
          existing.conversationKind,
        ),
      };
    }
    const assistant = agent.capabilityPacks.includes("assistant");
    const coding = agent.capabilityPacks.includes("coding");
    if (assistant && !coding) {
      return { kind: "assistant", codingWorkspace: null };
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
        ? { kind: "assistant", codingWorkspace: null }
        : { kind: "refusal", message: CODING_ONLY_CLARIFICATION };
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
    if (!preview.requiresWrite) {
      return { kind: "assistant", codingWorkspace };
    }
    const preparation = await this.admission.prepare({
      correlationId: `prepare:${inbox.inboxId}`,
      sessionScopeId: `coding-task-prepare:${inbox.inboxId}`,
      workspaceId: installation.workspaceId,
      instructionRevision: agent.revision,
      modelId: agent.modelId,
      workspaceDisplayName: codingWorkspace.displayName,
      message: inbox.event.text,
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
    const task = this.codingTasks.admit({
      installation,
      inbox,
      agent,
      codingWorkspace,
      brief: preparation.brief,
      acknowledgement,
      admittedAt: now,
    });
    return {
      kind: "coding",
      task,
      message: acknowledgement,
    };
  }
}
