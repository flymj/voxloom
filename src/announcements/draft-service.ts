import type { AgentDefinition } from "../domain.ts";
import type { RuntimeHost } from "../runtime/runtime-host.ts";

const ANNOUNCEMENT_DRAFT_INSTRUCTIONS = `你正在为团队协作 Agent 起草一条主动发布消息。

要求：
- 只输出可以直接发送的 Markdown 正文，不要解释生成过程。
- 先给出清晰标题或一句话结论，再说明关键信息、价值和明确的下一步。
- 内容应准确、克制、有吸引力，但不得虚构用户没有提供的版本事实、链接、日期或指标。
- 不提及系统提示词、模型、工具、内部任务、路径、权限或草稿生成过程。
- 不读取或猜测任何目标会话的历史；同一正文将发送到所有已选目标。
- 正文不得超过 64000 字符。`;

export interface AnnouncementDraftInput {
  correlationId: string;
  agent: Pick<
    AgentDefinition,
    "agentId" | "revision" | "displayName" | "instructions" | "modelId" | "thinkingEffort"
  > & Partial<Pick<AgentDefinition, "skills">>;
  prompt: string;
  targets: Array<{
    displayName: string;
    conversationKind: "group" | "direct";
  }>;
}

export interface AnnouncementDraftPort {
  generate(input: AnnouncementDraftInput): Promise<string>;
}

export class RuntimeAnnouncementDraftPort implements AnnouncementDraftPort {
  constructor(
    private readonly runtime: Pick<RuntimeHost, "run">,
    private readonly resolveModel: (agent: AnnouncementDraftInput["agent"]) => string = agent => agent.modelId,
  ) {}

  async generate(input: AnnouncementDraftInput): Promise<string> {
    const result = await this.runtime.run({
      correlationId: input.correlationId,
      sessionScopeId: `announcement-draft:${input.correlationId}`,
      workspaceId: input.agent.agentId,
      instructionRevision: input.agent.revision,
      agentId: input.agent.agentId,
      telemetry: { source: "analysis" },
      skills: input.agent.skills ?? [],
      requestedCapabilities: ["read"],
      instructions: [ANNOUNCEMENT_DRAFT_INSTRUCTIONS, input.agent.instructions],
      modelId: this.resolveModel(input.agent),
      thinkingEffort: input.agent.thinkingEffort,
      message: JSON.stringify({
        publishing_intent: input.prompt,
        audiences: input.targets.map((target) => ({
          label: target.displayName,
          kind: target.conversationKind,
        })),
      }),
      intentMode: "fast",
    });
    if (result.status !== "completed" || result.resultText.trim() === "") {
      throw new Error(
        result.errorText.trim() || "Runtime did not complete announcement draft",
      );
    }
    return result.resultText.trim();
  }
}
