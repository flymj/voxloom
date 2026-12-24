import {
  entryView, MemoryService, PersonalMemoryError,
  type MemoryServiceOptions, type SkillCandidateView, type MemoryStores, type PersonalMemoryDetail, type PersonalMemoryEntryView, type PersonalMemoryErrorCode,
  type PersonalMemoryReceipt, type PersonalMemoryRemembered, type PersonalMemoryScope as AgentScope,
} from "../memory/memory-service.ts";
import type { MemoryMetrics } from "./memory-metrics.ts";
import type { DreamReport } from "../dream/dream-report.ts";
import type { ManualDreamOutcome } from "../dream/dream-service.ts";
import type { MemoryUse } from "./memory-policy.ts";

/**
 * One owner-facing service over a person x agent memory store, shared by the control-plane tools (MCP and in-chat) and the
 * Console page. P2-1: a thin adapter over {@link MemoryService} (src/memory/memory-service.ts), which holds the lifecycle logic for the
 * installation / personal / person scopes. The owner is the steward of their own store (design 15.3): every call acts as
 * `{ actorId: accountId }`. Transports map {@link PersonalMemoryError} codes; nothing here knows HTTP or MCP.
 *
 * `layer: "person"` on a scope addresses the account's cross-Agent store (P2-3; `agentId` is then ignored). Without it, get / retire /
 * restore / confirm / forget resolve the layer by entry id (the Agent store first, then the person store).
 */

export interface PersonalMemoryScope extends AgentScope { layer?: "agent" | "person" }

export { entryView, MemoryService, PersonalMemoryError };
export type { SkillCandidateView, PersonalMemoryDetail, PersonalMemoryEntryView, PersonalMemoryErrorCode, PersonalMemoryReceipt, PersonalMemoryRemembered };
export { MEMORY_EXCERPT_CHARS } from "../memory/memory-service.ts";

export type PersonalMemoryStores = MemoryStores;
export type PersonalMemoryServiceOptions = MemoryServiceOptions;

export function createPersonalMemoryService(options: PersonalMemoryServiceOptions) {
  const memory = new MemoryService(options);
  const scopeOf = (scope: PersonalMemoryScope) => scope.layer === "person"
    ? { kind: "person" as const, accountId: scope.accountId }
    : { kind: "personal" as const, accountId: scope.accountId, agentId: scope.agentId };

  return {
    /** The underlying scope service, for callers that build foreground plans (`plan`) or address scopes directly. */
    memory,

    list: (scope: PersonalMemoryScope, input: { status?: "active" | "pending" | "all"; limit?: number } = {}): { entries: PersonalMemoryEntryView[]; forgetEpoch: number } =>
      memory.list(scopeOf(scope), input),
    listDetails: (scope: PersonalMemoryScope, input: { status?: "active" | "pending" | "all"; limit?: number } = {}): { entries: PersonalMemoryDetail[]; forgetEpoch: number } =>
      memory.listDetails(scopeOf(scope), input),
    metrics: (scope: PersonalMemoryScope): MemoryMetrics => memory.metrics(scopeOf(scope)),
    /** B4: last night's Dream of one Agent's memory; the cross-Agent layer has no Dream of its own. */
    dreamReport: (scope: PersonalMemoryScope): DreamReport => {
      if (scope.layer === "person") throw new PersonalMemoryError("invalid_arguments", "整理报告只针对某个 Agent 的记忆。");
      return memory.dreamReport(scope);
    },
    dreamNow: (scope: PersonalMemoryScope): ManualDreamOutcome => {
      if (scope.layer === "person") throw new PersonalMemoryError("invalid_arguments", "整理只针对某个 Agent 的记忆。");
      return memory.dreamNow(scope);
    },
    /** Group chat G3: the owner's decisions about group learning (see MemoryService). The cross-Agent layer has none. */
    dreamDecide: (scope: PersonalMemoryScope, input: Parameters<MemoryService["dreamDecide"]>[1]) => {
      if (scope.layer === "person") throw new PersonalMemoryError("invalid_arguments", "群聊记忆只针对某个 Agent。");
      return memory.dreamDecide(scope, input);
    },
    setShareable: (scope: PersonalMemoryScope, candidateId: string, shareable: Parameters<MemoryService["setShareable"]>[2]) => {
      if (scope.layer === "person") throw new PersonalMemoryError("invalid_arguments", "群聊记忆只针对某个 Agent。");
      return memory.setShareable(scope, candidateId, shareable);
    },
    groupMemorySettings: (scope: PersonalMemoryScope, groupId: string, patch?: Parameters<MemoryService["groupMemorySettings"]>[2]) => {
      if (scope.layer === "person") throw new PersonalMemoryError("invalid_arguments", "群聊记忆只针对某个 Agent。");
      return memory.groupMemorySettings(scope, groupId, patch);
    },
    groupNotes: (scope: PersonalMemoryScope, groupId: string) => {
      if (scope.layer === "person") throw new PersonalMemoryError("invalid_arguments", "群聊记忆只针对某个 Agent。");
      return memory.groupNotes(scope, groupId);
    },
    forgetGroup: (scope: PersonalMemoryScope, groupId: string, alsoPromoted: boolean) => {
      if (scope.layer === "person") throw new PersonalMemoryError("invalid_arguments", "群聊记忆只针对某个 Agent。");
      return memory.forgetGroup(scope, groupId, alsoPromoted);
    },
    get: (scope: PersonalMemoryScope, candidateId: string): PersonalMemoryDetail => memory.get(scopeOf(scope), candidateId),

    /** Same classification as the DM `记住：`. `target: "person"` (or `layer: "person"`) writes the cross-Agent layer or refuses with `person_scope_refused`. */
    remember: (scope: PersonalMemoryScope, input: { text: string; idempotencyKey?: string | undefined; scope?: "agent" | "person" | undefined }): PersonalMemoryRemembered => {
      if (input.scope !== undefined && input.scope !== "agent" && input.scope !== "person") throw new PersonalMemoryError("invalid_arguments", "scope must be agent or person.");
      const target = input.scope === "person" || scope.layer === "person" ? { kind: "person" as const, accountId: scope.accountId } : scopeOf(scope);
      return memory.remember(target, { text: input.text, idempotencyKey: input.idempotencyKey });
    },

    recall: (scope: PersonalMemoryScope, input: { query: string; limit?: number }): { hits: Array<PersonalMemoryEntryView & { score: number }> } =>
      memory.recall(scopeOf(scope), input),
    edit: (scope: PersonalMemoryScope, candidateId: string, input: { content: string; expectedRevision?: number }): PersonalMemoryReceipt =>
      memory.edit(scopeOf(scope), candidateId, input),
    retire: (scope: PersonalMemoryScope, candidateId: string, expectedRevision?: number): PersonalMemoryReceipt => memory.retire(scopeOf(scope), candidateId, expectedRevision),
    restore: (scope: PersonalMemoryScope, candidateId: string): PersonalMemoryReceipt => memory.restore(scopeOf(scope), candidateId),
    confirm: (scope: PersonalMemoryScope, candidateId: string, input: { use?: MemoryUse; expectedRevision?: number } = {}): PersonalMemoryReceipt =>
      memory.confirm(scopeOf(scope), candidateId, input),
    /** P2-4: Dream's pending / adopted skill drafts for one Agent; adopting installs into the account's skill library (not enabled anywhere). */
    skillCandidates: (scope: PersonalMemoryScope): { candidates: SkillCandidateView[] } => memory.skillCandidates(scope),
    promoteSkillCandidate: (scope: PersonalMemoryScope, candidateId: string): { name: string; digest: string; level: string; kind: "new" | "revision" } => memory.promoteSkillCandidate(scope, candidateId),
    /** C3: a reviewable revision draft of an installed skill (installs nothing) and the way back for an adopted one. */
    proposeSkillRevision: (scope: PersonalMemoryScope, input: { skill: string; reason: string; body: string }) => memory.proposeSkillRevision(scope, input),
    revertSkillRevision: (scope: PersonalMemoryScope, candidateId: string) => memory.revertSkillRevision(scope, candidateId),
    dismissSkillCandidate: (scope: PersonalMemoryScope, candidateId: string): { candidateId: string; state: "dismissed" } => memory.dismissSkillCandidate(scope, candidateId),
    forget: (scope: PersonalMemoryScope, candidateId: string, expectedRevision?: number): { candidateId: string; forgetEpoch: number; forgotten: number } =>
      memory.forget(scopeOf(scope), candidateId, expectedRevision),
  };
}

export type PersonalMemoryService = ReturnType<typeof createPersonalMemoryService>;
