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
function codingAcknowledgement(input: {
  request: string;
  intent: string;
  accessMode: "read_only" | "controlled_write";
  executionMode: AgentDefinition["codingExecutionMode"];
}): string {
  const action = input.accessMode === "read_only"
    ? "阅读代码并给出有依据的分析意见"
    : "在隔离环境中实施修改并完成验证";
  const delivery = input.executionMode === "background"
    ? "任务已进入后台，你可以继续聊天；完成后我会回来通知。"
    : "任务会在当前会话中执行并返回结果。";
  return [
    "收到任务。",
    "",
    `我的理解：${input.intent.trim() || input.request.trim()}`,
    "",
    "任务拆解：",
    "1. 确认相关代码范围和当前行为",
    `2. ${action}`,
    input.accessMode === "read_only"
      ? "3. 汇总结论、依据和建议 comments"
      : "3. 运行验证并提供 commit 或 PR 交付信息",
    "",
    delivery,
  ].join("\n");
}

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
    const accessMode = preview.requiresWrite ? "controlled_write" : "read_only";
    const task = this.codingTasks.admit({
      installation,
      inbox,
      agent,
      codingWorkspace,
      accessMode,
      admittedAt: now,
    });
    return {
      kind: "coding",
      task,
      message: codingAcknowledgement({
        request: inbox.event.text,
        intent: preview.intent,
        accessMode,
        executionMode: agent.codingExecutionMode,
      }),
    };
  }
}
