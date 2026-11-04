// P1-2: the host half of Dream consolidation. Clustering and the merge prompt are Runtime pure functions; this file maps
// personal atomic facts to the Runtime record shape, keeps confirmed/profile rows out of any supersede, and applies a
// model-worded merge through the lifecycle (which scans secrets and applies the forget-epoch gate).
import { clusterLiveRecords } from "../../node_modules/@aerie/agent-core/src/memory-port/consolidation.ts";
import type { MemoryRecord } from "../../node_modules/@aerie/agent-core/src/memory-port/types.ts";
import { HOST_OUTCOME_ACTOR, type FactType, type MemoryEntry, type MemoryLifecycleService } from "./memory-lifecycle.ts";
import type { MemoryKind } from "./memory-policy.ts";

export const CONSOLIDATION_CLUSTERS_PER_DAY = 3;
/** Fact types a merge may carry (episodes are never consolidated). */
export const CONSOLIDATION_FACT_TYPES: readonly FactType[] = ["fact", "preference", "procedure", "decision"];

const KIND_OF: Record<FactType, MemoryKind> = {
  preference: "preference", decision: "decision", fact: "solution", procedure: "solution", episode: "solution",
};

export interface ConsolidationCluster {
  /** Oldest first. */
  records: MemoryRecord[];
  /** Entries that a merge replaces: never confirmed / profile rows. */
  members: MemoryEntry[];
  /** Confirmed / profile rows in the cluster: shown to the model, never superseded. */
  pinned: MemoryEntry[];
}

const isPinned = (entry: MemoryEntry): boolean => entry.tier === "confirmed" || entry.use === "profile";

function toRecord(entry: MemoryEntry): MemoryRecord {
  return {
    id: entry.candidateId, scope: "profile", kind: entry.factType ?? "fact", content: entry.content, status: "active",
    createdAt: new Date(entry.createdAt).toISOString(), updatedAt: new Date(entry.updatedAt).toISOString(),
    metadata: { confidence: entry.confidence ?? 0.5 },
  } as MemoryRecord;
}

/** Up to `limit` clusters of near-duplicate active personal atomic facts, largest first. */
export function planPersonalConsolidation(entries: readonly MemoryEntry[], limit = CONSOLIDATION_CLUSTERS_PER_DAY, now = Date.now()): ConsolidationCluster[] {
  const eligible = entries.filter(e => e.status === "active" && e.factType !== null && e.factType !== "episode" && !e.sensitive
    && (e.validUntil === null || e.validUntil > now));
  const byId = new Map(eligible.map(e => [e.candidateId, e]));
  const clusters: ConsolidationCluster[] = [];
  for (const records of clusterLiveRecords(eligible.map(toRecord))) {
    const all = records.map(r => byId.get(r.id)!);
    const members = all.filter(e => !isPinned(e));
    if (members.length === 0) continue;
    clusters.push({ records, members, pinned: all.filter(isPinned) });
  }
  clusters.sort((a, b) => b.records.length - a.records.length || a.records[0]!.id.localeCompare(b.records[0]!.id));
  return clusters.slice(0, limit);
}

export type ApplyConsolidationResult =
  | { outcome: "merged"; entry: MemoryEntry; superseded: string[] }
  | { outcome: "suppressed"; reason: string };

/** `merged.kind` is a fact type (the allowed kinds handed to the model). Confidence is the cluster maximum, use_count the sum. */
export function applyConsolidation(
  store: MemoryLifecycleService, cluster: ConsolidationCluster, merged: { kind: string; content: string },
  context: { now: number; forgetEpoch: number | null; createdByAgentId: string | null; key: string },
): ApplyConsolidationResult {
  const factType = CONSOLIDATION_FACT_TYPES.find(t => t === merged.kind);
  if (factType === undefined) return { outcome: "suppressed", reason: "invalid_kind" };
  const all = [...cluster.members, ...cluster.pinned];
  const confidences = all.map(e => e.confidence).filter((c): c is number => c !== null);
  const newest = [...cluster.members].sort((a, b) => b.createdAt - a.createdAt)[0]!;
  return store.consolidate({
    supersededIds: cluster.members.map(e => e.candidateId),
    merged: {
      statement: merged.content, factType, kind: KIND_OF[factType],
      confidence: confidences.length === 0 ? null : Math.max(...confidences),
      useCount: cluster.members.reduce((n, e) => n + e.useCount, 0), subject: newest.subject,
    },
    sourceRuntimeRunId: context.key, sourceForgetEpoch: context.forgetEpoch, createdByAgentId: context.createdByAgentId,
    actor: HOST_OUTCOME_ACTOR, now: context.now,
  });
}
