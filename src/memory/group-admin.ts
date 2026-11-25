import { type MemoryActor } from "../knowledge/memory-lifecycle.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { CandidateState, GroupDreamSettings, OnLeave } from "./group-candidates.ts";
import type { GroupMemoryPolicy, PromoteSetting } from "./group-gates.ts";
import { validShareable, type Shareable } from "./group-meta.ts";
import { ownerActor, promoteCandidate } from "./group-promotion.ts";

/**
 * Group chat G3, what the owner does about group learning (design 2026-11-25-group-chat.md section 4): decide on the Dream report,
 * say which L2 entries a group may read, set the per-(Agent, group) policy, and forget a group. Every call acts on the owner's own
 * (account, Agent) store; nothing here is reachable from a run.
 */

export type DecisionError = "not_found" | "not_in_report" | "already_decided" | "group_unavailable" | "group_stays_here" | "owner_never" | "secret_detected" | "sensitive_content" | "private_attachment" | "tombstone" | "confirm_failed" | "unavailable" | string;
export interface DecisionResult { candidateId: string; decision: "approve" | "reject"; ok: boolean; state?: CandidateState; entryId?: string | null; error?: DecisionError }
export interface DreamDecideInput { reportId: string; decisions: Array<{ candidateId: string; decision: "approve" | "reject" }>; groupPolicy?: "never"; groupId?: string }
export interface DreamDecideResult { reportId: string; results: DecisionResult[]; groups: Array<{ groupId: string; promote: PromoteSetting }> }

/** What the owner's memory service needs to know about a group; supplied by the host that holds the group log. */
export interface GroupDirectoryPort {
  /** Null when the group is unknown here; `gone` when it was deleted or the Agent is no longer a member. */
  info(groupId: string, agent: { ownerAccountId: string; agentId: string }): { policy: GroupMemoryPolicy; gone: boolean; labelOf?: (ref: import("../groups/model.ts").MemberRef) => string; attachmentPrivate?: (provenance: import("./group-meta.ts").GroupProvenance) => boolean } | null;
}
export class GroupMemoryError extends Error {
  constructor(readonly code: "invalid_arguments" | "not_found" | "invalid_state", message: string) { super(message); this.name = "GroupMemoryError"; }
}

export const DECISIONS_MAX = 100;

export class GroupMemoryAdmin {
  readonly #now: () => number;
  readonly #directory: GroupDirectoryPort | undefined;
  constructor(options: { now: () => number; directory?: GroupDirectoryPort | undefined }) { this.#now = options.now; this.#directory = options.directory; }

  decide(l2: WorkspaceStore, scope: { accountId: string; agentId: string }, input: DreamDecideInput): DreamDecideResult {
    if (typeof input.reportId !== "string" || input.reportId === "" || input.decisions.length > DECISIONS_MAX) throw new GroupMemoryError("invalid_arguments", "reportId and at most 100 decisions are required.");
    const store = l2.groupCandidates();
    if (store.report(input.reportId) === null) throw new GroupMemoryError("not_found", "No such Dream report.");
    const memory = l2.memory();
    const now = this.#now();
    const actor: MemoryActor = ownerActor(scope.accountId);
    const results: DecisionResult[] = [];
    const touched = new Set<string>();
    for (const decision of input.decisions) {
      const base = { candidateId: decision.candidateId, decision: decision.decision };
      if (decision.decision !== "approve" && decision.decision !== "reject") { results.push({ ...base, ok: false, error: "invalid_decision" }); continue; }
      const candidate = store.get(decision.candidateId);
      if (candidate === null) { results.push({ ...base, ok: false, error: "not_found" }); continue; }
      if (candidate.reportId !== input.reportId) { results.push({ ...base, ok: false, error: "not_in_report" }); continue; }
      if (candidate.state !== "proposed" && candidate.state !== "probation") { results.push({ ...base, ok: false, state: candidate.state, error: "already_decided" }); continue; }
      touched.add(candidate.groupId);
      if (decision.decision === "reject") {
        if (candidate.state === "probation" && candidate.l2EntryId !== null) { try { memory.retire(candidate.l2EntryId, actor, now); } catch { /* already withdrawn */ } }
        store.setState(candidate.candidateId, "rejected", now);
        results.push({ ...base, ok: true, state: "rejected", entryId: candidate.l2EntryId });
        continue;
      }
      if (candidate.state === "probation") {
        // The owner confirms an entry already on probation: no new gate, the entry is theirs now (confirmed).
        try { if (candidate.l2EntryId !== null && memory.get(candidate.l2EntryId)?.tier !== "confirmed") memory.promote(candidate.l2EntryId, actor, undefined, now); }
        catch { results.push({ ...base, ok: false, error: "confirm_failed" }); continue; }
        store.setState(candidate.candidateId, "confirmed", now);
        results.push({ ...base, ok: true, state: "confirmed", entryId: candidate.l2EntryId });
        continue;
      }
      const info = this.#directory?.info(candidate.groupId, { ownerAccountId: scope.accountId, agentId: scope.agentId }) ?? null;
      const promoted = promoteCandidate(l2, candidate, {
        ...scope, mode: "probation", groupPolicy: info === null || info.gone ? null : info.policy, promote: store.settings(candidate.groupId).promote, now,
        ...(info?.attachmentPrivate === undefined ? {} : { attachmentPrivate: info.attachmentPrivate }),
        authorLabels: (candidate.provenance?.authors ?? []).filter(a => !(a.kind === "human" && a.accountId === scope.accountId)).map(a => info?.labelOf?.(a) ?? (a.kind === "human" ? a.accountId : a.agentId)),
      });
      if (!promoted.ok) { results.push({ ...base, ok: false, error: promoted.reason }); continue; }
      // The owner's approval admits the entry to the Agent's memory as an observation, on probation: it is used from now on, and becomes
      // confirmed when the owner approves it once more in the report, or when other conversations have read it (sweepProbation).
      store.setState(candidate.candidateId, "probation", now, promoted.entryId);
      results.push({ ...base, ok: true, state: "probation", entryId: promoted.entryId });
    }
    const groups: DreamDecideResult["groups"] = [];
    if (input.groupPolicy !== undefined) {
      if (input.groupPolicy !== "never") throw new GroupMemoryError("invalid_arguments", "groupPolicy can only be never.");
      const targets = input.groupId !== undefined ? [input.groupId] : [...touched];
      if (targets.length === 0) throw new GroupMemoryError("invalid_arguments", "groupPolicy needs a groupId or at least one decision.");
      for (const groupId of targets) {
        store.setSettings(groupId, { promote: "never" }, now);
        for (const waiting of store.list({ groupId, state: "proposed" })) store.setState(waiting.candidateId, "rejected", now);
        groups.push({ groupId, promote: "never" });
      }
    }
    return { reportId: input.reportId, results, groups };
  }

  /** `shareable` of one L2 entry of this Agent; only the owner's door calls this. */
  setShareable(l2: WorkspaceStore, candidateId: string, shareable: unknown): { candidateId: string; shareable: Shareable } {
    if (!validShareable(shareable)) throw new GroupMemoryError("invalid_arguments", "shareable must be null, \"groups\" or \"group:<groupId>\".");
    const entry = l2.memory().get(candidateId);
    if (entry === null || entry.status === "forgotten") throw new GroupMemoryError("not_found", "No such memory entry.");
    if (shareable !== null && (entry.sensitive || entry.factType === "episode")) throw new GroupMemoryError("invalid_state", "A sensitive entry cannot be shared with a group.");
    l2.groupMeta().setShareable(candidateId, shareable, this.#now());
    return { candidateId, shareable };
  }

  settings(l2: WorkspaceStore, groupId: string): GroupDreamSettings & { groupId: string } { return { groupId, ...l2.groupCandidates().settings(groupId) }; }
  setSettings(l2: WorkspaceStore, groupId: string, patch: { promote?: PromoteSetting; onLeave?: OnLeave }): GroupDreamSettings & { groupId: string } {
    if (patch.promote !== undefined && !["ask", "auto", "never"].includes(patch.promote)) throw new GroupMemoryError("invalid_arguments", "promote must be ask, auto or never.");
    if (patch.onLeave !== undefined && !["purge", "archive_30d"].includes(patch.onLeave)) throw new GroupMemoryError("invalid_arguments", "onLeave must be purge or archive_30d.");
    return { groupId, ...l2.groupCandidates().setSettings(groupId, patch, this.#now()) };
  }
}
