import type { PersonalMemoryManager } from "../knowledge/personal-memory.ts";
import { groupOrigin } from "../knowledge/memory-lifecycle.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { OnLeave } from "./group-candidates.ts";

/**
 * Group chat G3, the way down (design 2026-11-25-group-chat.md section 4): what happens to an Agent's group learning when a group ends
 * for it, or when its owner says "forget what you learnt in this group". Provenance makes both exact: the notebook is addressed by
 * (account, Agent, group) and the promoted entries by their `origin` (`group:<id>`), never by a text match.
 */

export interface ForgetGroupResult {
  /** A notebook (or an archived copy of it) existed and was removed. */
  notebook: boolean;
  /** Candidates (their proposal text) of the group removed from the Agent's store and its reports. */
  candidates: number;
  /** L2 entries of this group's origin erased (only when `alsoPromoted`). */
  promoted: number;
}

/**
 * `forget_group`: the notebook goes (and any archive), the candidates that quote it go, and with `alsoPromoted` every L2 entry whose
 * origin is exactly this group is erased through the ordinary forget (the forget epoch advances). Entries of other groups, and the
 * owner's own entries, are untouched.
 */
export function forgetGroup(
  manager: Pick<PersonalMemoryManager, "purgeGroup">, l2: WorkspaceStore | null,
  scope: { accountId: string; agentId: string; groupId: string }, options: { alsoPromoted: boolean; forget: (entryId: string) => void },
): ForgetGroupResult {
  const notebook = manager.purgeGroup(scope);
  let candidates = 0; let promoted = 0;
  if (l2 !== null) {
    const store = l2.groupCandidates();
    if (options.alsoPromoted) {
      const ids = new Set<string>([...l2.memory().list({ origin: groupOrigin(scope.groupId) }).map(entry => entry.candidateId), ...l2.groupMeta().idsOfGroup(scope.groupId)]);
      for (const id of ids) {
        const entry = l2.memory().get(id);
        if (entry === null || entry.status === "forgotten" || entry.origin !== groupOrigin(scope.groupId)) continue;
        options.forget(id);
        promoted += 1;
      }
    }
    candidates = store.dropGroup(scope.groupId);
    store.dropGroupFromReports(scope.groupId);
    store.dropSettings(scope.groupId);
  }
  return { notebook, candidates, promoted };
}

/** What the sweeper needs to know about a group: only an explicit `gone` ends its notebooks. */
export interface GroupGoneProbe { gone(groupId: string, agent: { ownerAccountId: string; agentId: string }): boolean | null }

/**
 * Leaving or deleting a group ends the Agent's notebook for it: purged, or archived for 30 days (the owner's per-group `onLeave`,
 * default `archive_30d`). Unknown groups (`null`) are left alone: only a group the log says is deleted, or one the Agent is no longer in,
 * counts. Also removes archives older than 30 days. Returns what it did, for the trace.
 */
export function sweepGroupNotebooks(
  manager: PersonalMemoryManager, probe: GroupGoneProbe, openAgentStore: (accountId: string, agentId: string) => WorkspaceStore | null, now: number,
): { purged: number; archived: number; expired: number } {
  let purged = 0; let archived = 0;
  for (const accountId of manager.notebookAccounts()) {
    for (const { agentId, groupId } of manager.groupNotebooksOf(accountId)) {
      let gone: boolean | null = null;
      try { gone = probe.gone(groupId, { ownerAccountId: accountId, agentId }); } catch { gone = null; }
      if (gone !== true) continue;
      let onLeave: OnLeave = "archive_30d";
      let l2: WorkspaceStore | null = null;
      try { l2 = openAgentStore(accountId, agentId); if (l2 !== null) onLeave = l2.groupCandidates().settings(groupId).onLeave; } catch { /* the default applies */ }
      if (onLeave === "purge") { if (manager.purgeGroup({ accountId, agentId, groupId })) purged += 1; }
      else if (manager.archiveGroup({ accountId, agentId, groupId }, now)) archived += 1;
      // What was only proposed from a group that is gone can no longer be decided: it goes with the notebook.
      if (l2 !== null) { try { for (const c of l2.groupCandidates().list({ groupId })) if (c.state === "proposed" || c.state === "held") l2.groupCandidates().setState(c.candidateId, "rejected", now); } catch { /* best effort */ } }
    }
  }
  return { purged, archived, expired: manager.sweepGroupArchives(now) };
}
