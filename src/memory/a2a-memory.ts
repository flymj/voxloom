import type { MemoryEntry } from "../knowledge/memory-lifecycle.ts";
import { KnowledgeRetriever } from "../knowledge/retriever.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import {
  noteIntoStore, type AgentMemoryGetResult, type AgentMemoryNoteResult, type AgentMemorySearchHit, type AgentMemorySearchResult,
} from "./agent-memory.ts";
import type { ReadOnlyStore } from "./group-notebook.ts";
import { MEMORY_EXCERPT_CHARS } from "./memory-service.ts";
import { modelVisible } from "./memory-visibility.ts";
import { MEMORY_GET_MAX_CHARS, type MemoryNoteKind } from "../accounts/personal-tools/self-protocol.ts";

/**
 * Layered A2A L1 memory: continuous per-caller memory store for an exported Agent answering inbound A2A turns.
 *
 * Isolation invariants:
 * - L1 (`l1`): dedicated to `(ownerAccountId, agentId, callerScope)`, continuous across topics/contextIds so the
 *   imported Agent grows as one independent individual for this caller without leaking to other callers.
 * - L2 (`l2`, read-only): only entries the owner explicitly marked shareable for A2A (`shareable: "a2a" | "all"`).
 * - L2 and L3 (`_person`) are NEVER written during live A2A runs; general knowledge flows up to L2 only through Dream.
 */

export interface A2aRunMemory {
  accountId: string;
  agentOwnerId: string;
  agentId: string;
  callerScope: string;
  /** L1-a2a: the only store this inbound A2A run writes. */
  l1: WorkspaceStore;
  /** L2 of the same Agent: read-only access strictly to A2A-shareable entries; null when L2 does not exist yet. */
  l2: ReadOnlyStore | null;
  question: string;
  seq: number;
  candidateIds: string[];
  learned: boolean;
  recordedOutcomes?: boolean;
  sourceForgetEpoch: number;
  /** Deferred off-main-thread retrieval + injection run once right before round-1 dispatch. */
  pendingInjection?: { userId: string; now: number };
}

const iso = (at: number): string => new Date(at).toISOString();
const clip = (text: string, chars: number): string => Array.from(text).slice(0, chars).join("");
const kindOf = (entry: MemoryEntry): string => entry.factType ?? entry.kind;

function searchStore(store: ReadOnlyStore, query: string, limit: number, now: number, only: ReadonlySet<string> | null, also?: readonly string[]): Array<{ entry: MemoryEntry; score: number }> {
  if (only !== null && only.size === 0) return [];
  const memory = store.memory();
  const result = new KnowledgeRetriever(store as WorkspaceStore, {
    sources: "dynamic", unconfirmed: "include", expired: "include", modelVisibleOnly: true, maxResults: Math.min(60, limit * 3), now: () => now,
  }).search(query, { trace: false, ...(also === undefined ? {} : { also }) });
  const out: Array<{ entry: MemoryEntry; score: number }> = [];
  for (const hit of result.hits) {
    if (only !== null && !only.has(hit.docId)) continue;
    const entry = memory.get(hit.docId);
    if (entry !== null && !entry.sensitive && modelVisible(entry, now)) out.push({ entry, score: hit.score });
  }
  return out;
}

/** Searches this caller's continuous L1-a2a store plus any L2 entries explicitly marked A2A-shareable. */
export function a2aMemorySearch(ctx: A2aRunMemory, input: { query: string; also?: readonly string[] | undefined; limit?: number | undefined }, now: number): AgentMemorySearchResult {
  const limit = input.limit ?? 6;
  const merged: Array<{ hit: AgentMemorySearchHit; score: number }> = [];
  const add = (found: Array<{ entry: MemoryEntry; score: number }>, layer: "a2a" | "agent"): void => {
    for (const { entry, score } of found) {
      merged.push({
        score,
        hit: { id: entry.candidateId, short_code: entry.shortCode, kind: kindOf(entry), excerpt: clip(entry.content, MEMORY_EXCERPT_CHARS), layer, updated_at: iso(entry.updatedAt) },
      });
    }
  };
  add(searchStore(ctx.l1, input.query, limit, now, null, input.also), "a2a");
  if (ctx.l2 !== null) {
    const shared = new Set(ctx.l2.groupMeta().shareableA2aIds());
    if (shared.size > 0) add(searchStore(ctx.l2, input.query, limit, now, shared, input.also), "agent");
  }
  merged.sort((a, b) => b.score - a.score);
  const results = merged.slice(0, limit).map(row => row.hit);
  return merged.length > limit ? { results, truncated: true } : { results };
}

/** Reads one visible entry from this caller's L1-a2a store or an A2A-shareable L2 entry; never writes to L2. */
export function a2aMemoryGet(ctx: A2aRunMemory, id: string, now: number): AgentMemoryGetResult | null {
  const tryStore = (store: ReadOnlyStore, layer: "a2a" | "agent", shared: ReadonlySet<string> | null): AgentMemoryGetResult | null => {
    if (shared !== null && !shared.has(id)) return null;
    const memory = store.memory();
    const entry = memory.get(id);
    if (entry === null || entry.sensitive || !modelVisible(entry, now)) return null;
    if (shared === null) {
      try { memory.renewObservations([entry.candidateId], now); memory.markUsed([entry.candidateId], now); } catch { /* usage signals are best effort */ }
    }
    const chars = Array.from(entry.content);
    return { id: entry.candidateId, short_code: entry.shortCode, kind: kindOf(entry), layer, content: chars.slice(0, MEMORY_GET_MAX_CHARS).join(""), truncated: chars.length > MEMORY_GET_MAX_CHARS, updated_at: iso(entry.updatedAt) };
  };
  const fromL1 = tryStore(ctx.l1, "a2a", null);
  if (fromL1 !== null) return fromL1;
  if (ctx.l2 === null) return null;
  const shared = new Set(ctx.l2.groupMeta().shareableA2aIds());
  return shared.size === 0 ? null : tryStore(ctx.l2, "agent", shared);
}

/** Writes one note strictly into this caller's L1-a2a store. Never touches L2 or L3. */
export function a2aMemoryNote(
  ctx: A2aRunMemory,
  input: { text: string; kind?: MemoryNoteKind | undefined; runId: string; idempotencyKey: string },
  now: number,
): AgentMemoryNoteResult {
  return noteIntoStore(
    ctx.l1,
    ctx.agentId,
    { text: input.text, ...(input.kind === undefined ? {} : { kind: input.kind }), runId: input.runId, idempotencyKey: input.idempotencyKey, forgetEpoch: ctx.sourceForgetEpoch },
    now,
  );
}
