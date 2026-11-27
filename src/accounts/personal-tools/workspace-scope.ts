import { createHash } from 'node:crypto';
import type { PersonalRequestAgent, PersonalRequestSource } from './model.ts';

/** Host-derived file identity. Deliberately independent of run/session/message ids and Agent revisions. */
export function personalWorkspaceScope(input: {
  accountId: string;
  agent: PersonalRequestAgent;
  source: PersonalRequestSource;
  installation?: PersonalRequestSource['installation'] | null;
  bindingEpoch?: number;
  /** Independent persistent state per plan; never an occurrence id. */
  scheduleId?: string;
  partition?: string | null;
  /** Original admitted scene for schedules; never supplied by the model. */
  contextSource?: PersonalRequestSource;
}): { version: 1; accountId: string; agentOwnerId: string; agentId: string; contextKey: string } {
  const source = input.contextSource ?? input.source;
  const installation = input.installation ?? source.installation ?? null;
  const channel = source.provider === 'dingtalk' || source.provider === 'workbench';
  // Legacy channel records with unknown kind remain channel-scoped; never fold them into personal defaults.
  // Epoch alone is a policy revision, not file ownership. Shared identity changes already
  // partition the authoritative account and shared-plugin fingerprint (and channel session).
  const context = source.provider === 'digital_twin'
    ? ['digital_twin', source.connectionScope, source.conversationId, source.digitalTwin?.groupId ?? null, source.digitalTwin?.scopeFingerprint ?? input.partition ?? null,
      // Pre-snapshot rows keep their exact legacy identity. A trusted snapshot adds twin and knowledge partitioning.
      ...(source.digitalTwin?.knowledge === undefined ? [] : ['knowledge', source.digitalTwin.twinId ?? null, source.digitalTwin.knowledge.fingerprint])]
    : installation !== null || channel
    ? ['channel', installation?.conversationKind ?? 'unknown', source.connectionScope, source.conversationId,
      installation?.hostAccountId ?? null, installation?.installationId ?? null, input.partition ?? null]
    : source.provider === 'routine'
      ? ['routine', source.connectionScope, source.conversationId]
      : source.provider === 'agent'
        ? source.ingressContext === undefined
          ? ['agent', source.connectionScope, source.conversationId]
          : ['inherited', source.ingressContext.installation, source.ingressContext.bindingEpoch]
        : ['personal'];
  return { version: 1, accountId: input.accountId, agentOwnerId: input.agent.ownerAccountId, agentId: input.agent.agentId,
    contextKey: createHash('sha256').update(JSON.stringify(input.scheduleId === undefined ? context : [...context, "schedule", input.scheduleId])).digest('hex') };
}
