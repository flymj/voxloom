import type { MemoryEntry } from "../knowledge/memory-lifecycle.ts";

/**
 * Whether an entry may be shown to a model through a read surface (the Runtime memory port adapter, the agent_self memory
 * operations): active, not sensitive, not an episode (raw transcript chunk), not a host outcome row, not expired and still valid.
 * One rule for every model-facing reader; widen it nowhere else.
 */
export function modelVisible(entry: MemoryEntry, now: number): boolean {
  return entry.status === "active" && !entry.sensitive && entry.factType !== "episode" && entry.kind !== "outcome"
    && (entry.expiresAt === null || entry.expiresAt > now) && (entry.validUntil === null || entry.validUntil > now);
}
