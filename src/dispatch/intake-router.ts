import type {
  AgentDefinition,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import type { IntentPreview } from "../runtime/runtime-host.ts";
import type { InboxRecord, Registry } from "../storage/registry.ts";
import type { CodingTaskRecord } from "../coding/task-model.ts";
import type { CodingTaskService } from "../coding/task-service.ts";

const CODING_ONLY_CLARIFICATION =
  "这个 Agent 当前只启用了编程能力。请把需求描述成明确的编程任务，例如在已绑定代码仓中完成修改、检查或测试。";
const CODING_WORKSPACE_UNAVAILABLE =
  "我判断这是一个编程任务，但当前会话还没有绑定可用的代码工作区。请管理员完成绑定后再试。";
const CODING_ACKNOWLEDGEMENT =
  "已收到，我会把这个编程任务放到后台处理；期间仍可继续和我对话，完成后会单独提醒发起人。";

export interface IntentPreviewPort {
  resolveIntent(input: {
    correlationId: string;
    message: string;
  }): Promise<IntentPreview>;
}

export type IntakeRoute =
  | { kind: "assistant"; codingWorkspace: CodingWorkspaceDefinition | null }
  | { kind: "coding"; task: CodingTaskRecord; message: string }
  | { kind: "refusal"; message: string };

export class IntakeRouter {
  constructor(
    private readonly registry: Registry,
    private readonly runtime: IntentPreviewPort,
    private readonly codingTasks: CodingTaskService,
  ) {}

  async route(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    now: number;
  }): Promise<IntakeRoute> {
    const { installation, inbox, agent, now } = input;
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
    const task = this.codingTasks.admit({
      installation,
      inbox,
      agent,
      codingWorkspace,
      admittedAt: now,
    });
    return { kind: "coding", task, message: CODING_ACKNOWLEDGEMENT };
  }
}
