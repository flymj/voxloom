import { CAPABILITY_MISSING_TEXT, publicCapabilitySummary } from "../accounts/agent-capability.ts";
import type { CodingTaskDelegate } from "../coding/task-model.ts";
import { featureEnabled } from "../config/features.ts";
import type { AgentDefinition } from "../domain.ts";
import type { RemoteDelegateRosterEntry } from "../intake/intake-model.ts";
import type { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import type { Registry } from "../storage/registry.ts";
import type { QcaAgentSummary, QcaEnvironmentSummary } from "./wire.ts";

const SUMMARY_MAXIMUM = 240;
const DISPLAY_NAME_MAXIMUM = 120;

// QcaClient satisfies this structurally: listAgents takes no argument and
// listEnvironments' only argument is optional.
export interface QcaDelegateProbe {
  listAgents(): Promise<QcaAgentSummary[]>;
  listEnvironments(): Promise<QcaEnvironmentSummary[]>;
}

function clip(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}

// No id-pattern filter here: registry.createAgent parses through
// agentCreateSchema, whose validateAgentKindIdentity already refuses to
// persist a qca Agent with a malformed qcaAgentId or qcaEnvironmentId.
export function buildRemoteDelegateRoster(
  registry: Registry,
  policy: PublicPathPolicy,
): RemoteDelegateRosterEntry[] {
  if (!featureEnabled("qca")) return [];
  return registry
    .listAgents()
    .filter((agent) => agent.enabled && agent.kind === "qca")
    .sort((left, right) => left.agentId.localeCompare(right.agentId))
    .map((agent) => ({
      agentId: agent.agentId,
      displayName: clip(policy.sanitize(agent.displayName), DISPLAY_NAME_MAXIMUM),
      summary: clip(policy.sanitize(publicCapabilitySummary(agent.serviceProfile) || CAPABILITY_MISSING_TEXT), SUMMARY_MAXIMUM),
    }));
}

/**
 * Resolve the concrete platform version admitDelegated requires, or null when
 * the referenced agent or environment is not visible to this token. Null means
 * degrade, never fail: the caller falls back to the route the decision would
 * otherwise have taken.
 */
export async function pinRemoteDelegate(input: {
  probe: QcaDelegateProbe;
  agent: AgentDefinition;
}): Promise<CodingTaskDelegate | null> {
  const [agents, environments] = await Promise.all([
    input.probe.listAgents(),
    input.probe.listEnvironments(),
  ]);
  const version = agents.find((agent) => agent.id === input.agent.qcaAgentId)?.version;
  if (version === undefined) return null;
  if (
    !environments.some((environment) => environment.id === input.agent.qcaEnvironmentId)
  ) {
    return null;
  }
  return {
    agentId: input.agent.agentId,
    displayName: input.agent.displayName,
    agentRevision: input.agent.revision,
    qcaAgentId: input.agent.qcaAgentId,
    qcaAgentVersion: version,
    qcaEnvironmentId: input.agent.qcaEnvironmentId,
    qcaSessionId: "",
  };
}
