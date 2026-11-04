import type { ConversationInstallation } from "../../domain.ts";
import { canFrontConversation } from "../../qca/remote-agent.ts";
import type { Registry } from "../../storage/registry.ts";
import { workbenchConversationId } from "./model.ts";

export class WorkbenchAgentUnavailableError extends Error {
  constructor() {
    super("workbench agent is not available");
    this.name = "WorkbenchAgentUnavailableError";
  }
}

/**
 * The single place that opens an Agent's Workbench thread in a Registry: discovers the `agent:<id>` conversation and
 * binds (or re-activates / re-points) its installation. Pure Registry work, so the Workbench adapter and a tenant
 * worker's control-plane tools share it.
 */
export function openWorkbenchAgentInstallation(
  registry: Registry,
  input: { connectionId: string; agentId: string; accountWorker: boolean; now: number },
): { conversationId: string; installation: ConversationInstallation; created: boolean } {
  const agent = registry.getAgent(input.agentId);
  if (agent === null || !agent.enabled || !canFrontConversation(agent)) throw new WorkbenchAgentUnavailableError();
  const conversationId = workbenchConversationId(input.agentId);
  registry.discover({
    provider: "workbench",
    connectionId: input.connectionId,
    conversationId,
    conversationKind: "direct",
    displayName: agent.displayName,
    seenAt: input.now,
  });
  const existing = registry.findInstallation("workbench", input.connectionId, conversationId);
  let installation = existing === null
    ? registry.bindGroup(input.connectionId, conversationId, input.agentId, null)
    : existing.state !== "active" || existing.agentId !== input.agentId || !existing.enabled
    ? registry.bindGroup(input.connectionId, conversationId, input.agentId, existing.revision)
    : existing;
  if (existing === null && input.accountWorker) {
    installation = registry.setInstallationTaskMode(installation.installationId, "private_task", installation.revision);
  }
  return { conversationId, installation, created: existing === null };
}
