import type { AgentDefinition } from "../domain.ts";
import { runsCodingLocally } from "../qca/remote-agent.ts";

/**
 * The Agents whose coding work needs an executor on this machine: enabled,
 * local, and carrying the coding pack.
 *
 * A remote Agent is excluded because its coding runs on the QCA platform
 * through QcaTaskExecutor, selected by the router on the task's own
 * executorKind. Including one has two consequences, both bad: it makes the
 * local Aerie executor mandatory at startup for work that will never use it,
 * and its modelId — a sentinel, since no local model runs — lands in the Aerie
 * model requirement set, which the probe then fails on an id it cannot know.
 *
 * A leaf module because src/app.ts already imports src/aerie/readiness.ts and
 * both need this rule; putting it in either would be a cycle.
 */
export function localCodingAgents(
  agents: readonly AgentDefinition[],
): AgentDefinition[] {
  return agents.filter(
    (agent) =>
      agent.enabled &&
      runsCodingLocally(agent) &&
      agent.capabilityPacks.includes("coding"),
  );
}

export function requiresLocalCodingExecutor(
  agents: readonly AgentDefinition[],
): boolean {
  return localCodingAgents(agents).length > 0;
}
