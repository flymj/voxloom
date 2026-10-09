import type { AgentDefinition } from "../domain.ts";
import type { RuntimeHost } from "../runtime/runtime-host.ts";

export interface AgentAssistantCompletion {
  requestId: string;
  modelId: string;
  thinkingEffort?: AgentDefinition["thinkingEffort"];
  systemPrompt: string;
  message: string;
  /** Telemetry attribution only; the completion never runs as, or with the tools of, this Agent. */
  agentId?: string;
  agentRevision?: number;
}

export interface AgentAssistantPort {
  complete(input: AgentAssistantCompletion): Promise<string>;
}

/** Tool-less, session-less completion through the in-process Runtime. */
export class RuntimeAgentAssistantPort implements AgentAssistantPort {
  constructor(private readonly runtime: Pick<RuntimeHost, "completePrompt">) {}

  async complete(input: AgentAssistantCompletion): Promise<string> {
    return await this.runtime.completePrompt({
      requestId: input.requestId,
      telemetry: {
        source: "agent_assistant", correlationId: input.requestId,
        ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
        ...(input.agentRevision === undefined ? {} : { agentRevision: input.agentRevision }),
      },
      modelId: input.modelId,
      ...(input.thinkingEffort === undefined ? {} : { thinkingEffort: input.thinkingEffort }),
      systemPrompt: input.systemPrompt,
      message: input.message,
    });
  }
}
