import type { MemberRef } from "../groups/model.ts";
import type { MemoryEntry } from "../knowledge/memory-lifecycle.ts";
import { KnowledgeRetriever } from "../knowledge/retriever.ts";
import { indexTerms } from "../knowledge/tokenizer.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import {
  checkNoteText, noteIntoStore, type AgentMemoryGetResult, type AgentMemoryNoteResult, type AgentMemorySearchHit, type AgentMemorySearchResult,
} from "./agent-memory.ts";
import { PROVENANCE_LIMITS, type GroupProvenance } from "./group-meta.ts";
import { MEMORY_EXCERPT_CHARS } from "./memory-service.ts";
import { modelVisible } from "./memory-visibility.ts";
import { MEMORY_GET_MAX_CHARS } from "../accounts/personal-tools/self-protocol.ts";

/**
 * Group chat G3, the memory of a group run (design 2026-11-25-group-chat.md section 4).
 *
 * A group run holds three things and nothing else:
 *  - L1: the notebook of (this Agent, this group): `memory_note` writes an observation there, search and get read it;
 *  - L1s: the pins of the group (read only here: a pin is added by a human's confirmation, see groups/pins);
 *  - the L2 entries of this Agent that its owner marked `shareable` for this group (read only).
 * L2 and L3 are never written from here: {@link GroupRunMemory} carries the L2 store as a {@link ReadOnlyStore} and no person store at all.
 */

export interface GroupPin { pinId: string; text: string; addedSeq: number; confirmedBy: MemberRef }

/** What the log says about one granted turn, resolved by the host; the model supplies nothing but the positions it cites. */
export interface GroupTurnFacts {
  upToSeq: number; triggerSeq: number; chainId: string;
  /** A `message.posted` of the turn's window: when it was written and by whom; null for any other position. */
  message(seq: number): { at: number; author: MemberRef } | null;
}
/** The group chat as the memory of a run sees it. Implemented by the group service; fakes in tests. */
export interface GroupMemoryPort {
  turn(groupId: string, grantSeq: number): GroupTurnFacts | null;
  pins(groupId: string): GroupPin[];
  /** An Agent of this engine proposes a pin; a person confirms it later. */
  proposePin(groupId: string, agent: { ownerAccountId: string; agentId: string }, input: { text: string; sources: readonly number[]; grantSeq: number | null }): { status: "proposed"; pinId: string } | { status: "rejected"; reason: string };
}

/** A store that can be read but not written through this type (the memory layer of the Agent, or its shareable part). */
export type ReadOnlyStore = Pick<WorkspaceStore, "memory" | "groupMeta">;

export interface GroupRunMemory {
  groupId: string;
  /** The `turn.granted` this run answers; null for a run admitted without one. */
  grantSeq: number | null;
  accountId: string;
  agentId: string;
  /** L1: the only store this run writes. */
  l1: WorkspaceStore;
  /** L2 of the same Agent (the owner's own account): read for `shareable` entries only; null when the Agent has no store yet. */
  l2: ReadOnlyStore | null;
  sourceForgetEpoch: number;
}

const iso = (at: number): string => new Date(at).toISOString();
const clip = (text: string, chars: number): string => Array.from(text).slice(0, chars).join("");
const kindOf = (entry: MemoryEntry): string => entry.factType ?? entry.kind;
const dayOf = (at: number): string => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const memberKey = (ref: MemberRef): string => ref.kind === "human" ? `h:${ref.accountId}` : `a:${ref.ownerAccountId}/${ref.agentId}`;

/**
 * The origin of a note, from the log and never from the model: the cited positions that really are messages of this turn's window
 * (default: the message the turn answers), their authors, days and the chain.
 */
export function noteProvenance(port: GroupMemoryPort | null, ctx: Pick<GroupRunMemory, "groupId" | "grantSeq">, cited: readonly number[] | undefined, runId: string, now: number): GroupProvenance {
  const facts = ctx.grantSeq === null ? null : port?.turn(ctx.groupId, ctx.grantSeq) ?? null;
  const base: GroupProvenance = { groupId: ctx.groupId, seqs: [], authors: [], at: now, days: [], chains: facts === null ? [] : [facts.chainId], runIds: [runId].slice(0, PROVENANCE_LIMITS.runIds) };
  if (facts === null) return base;
  const wanted = [...new Set((cited ?? []).filter(seq => Number.isSafeInteger(seq) && seq >= 1 && seq <= facts.upToSeq))].slice(0, PROVENANCE_LIMITS.seqs);
  const seqs = wanted.length > 0 ? wanted : [facts.triggerSeq];
  const used: number[] = []; const authors: MemberRef[] = []; const days = new Set<string>();
  for (const seq of seqs) {
    const found = facts.message(seq);
    if (found === null) continue;
    used.push(seq); days.add(dayOf(found.at));
    if (!authors.some(a => memberKey(a) === memberKey(found.author))) authors.push(found.author);
  }
  return { ...base, seqs: used.sort((a, b) => a - b), authors: authors.slice(0, PROVENANCE_LIMITS.authors), days: [...days].sort() };
}

/** `memory_note` of a group run: an observation in L1 with provenance. Never writes L2 or L3. */
export function groupMemoryNote(ctx: GroupRunMemory, port: GroupMemoryPort | null, input: { text: string; runId: string; idempotencyKey: string; seqs?: readonly number[] | undefined }, now: number): AgentMemoryNoteResult {
  return noteIntoStore(ctx.l1, ctx.agentId, { text: input.text, runId: input.runId, idempotencyKey: input.idempotencyKey, forgetEpoch: ctx.sourceForgetEpoch }, now, noteProvenance(port, ctx, input.seqs, input.runId, now));
}

/**
 * `memory_note` with `pin: true` in a group run: the text is proposed to the room (`pin.proposed`), not kept in the notebook. The same
 * text gates apply (a credential never goes to a room's pinboard); a person of the room must confirm before anything is pinned.
 */
export function groupMemoryPin(ctx: GroupRunMemory, port: GroupMemoryPort | null, input: { text: string; agent: { ownerAccountId: string; agentId: string }; seqs?: readonly number[] | undefined }): AgentMemoryNoteResult {
  const pre = checkNoteText(input.text);
  if (pre.rejected !== undefined) return pre.rejected;
  if (port === null) return { status: "rejected", reason: "unavailable" };
  const facts = ctx.grantSeq === null ? null : port.turn(ctx.groupId, ctx.grantSeq);
  const sources = facts === null ? [] : [...new Set((input.seqs ?? []).filter(seq => seq >= 1 && seq <= facts.upToSeq && facts.message(seq) !== null))].concat((input.seqs ?? []).length === 0 ? [facts.triggerSeq] : []);
  const result = port.proposePin(ctx.groupId, input.agent, { text: pre.body, sources, grantSeq: ctx.grantSeq });
  return result.status === "proposed" ? { status: "proposed", id: result.pinId } : { status: "rejected", reason: "not_accepted" };
}

const pinHit = (pin: GroupPin, score: number): { hit: AgentMemorySearchHit; score: number } => ({ score, hit: { id: `pin:${pin.pinId}`, short_code: "", kind: "pin", excerpt: clip(pin.text, MEMORY_EXCERPT_CHARS), layer: "pins", updated_at: iso(0) } });

function searchStore(store: ReadOnlyStore, query: string, limit: number, now: number, only: ReadonlySet<string> | null, also?: readonly string[]): Array<{ entry: MemoryEntry; score: number }> {
  if (only !== null && only.size === 0) return [];
  const memory = store.memory();
  const result = new KnowledgeRetriever(store as WorkspaceStore, { sources: "dynamic", unconfirmed: "include", expired: "include", modelVisibleOnly: true, maxResults: Math.min(60, limit * 3), now: () => now }).search(query, { trace: false, ...(also === undefined ? {} : { also }) });
  const out: Array<{ entry: MemoryEntry; score: number }> = [];
  for (const hit of result.hits) {
    if (only !== null && !only.has(hit.docId)) continue;
    const entry = memory.get(hit.docId);
    if (entry !== null && modelVisible(entry, now)) out.push({ entry, score: hit.score });
  }
  return out;
}

/** Search of a group run: L1 of this group, the pins, and the L2 entries shared with this group. Nothing else exists for it. */
export function groupMemorySearch(ctx: GroupRunMemory, port: GroupMemoryPort | null, input: { query: string; also?: readonly string[] | undefined; limit?: number | undefined }, now: number): AgentMemorySearchResult {
  const limit = input.limit ?? 6;
  const merged: Array<{ hit: AgentMemorySearchHit; score: number }> = [];
  const add = (found: Array<{ entry: MemoryEntry; score: number }>, layer: "group" | "agent"): void => {
    for (const { entry, score } of found) merged.push({ score, hit: { id: entry.candidateId, short_code: entry.shortCode, kind: kindOf(entry), excerpt: clip(entry.content, MEMORY_EXCERPT_CHARS), layer, updated_at: iso(entry.updatedAt) } });
  };
  add(searchStore(ctx.l1, input.query, limit, now, null, input.also), "group");
  if (ctx.l2 !== null) add(searchStore(ctx.l2, input.query, limit, now, new Set(ctx.l2.groupMeta().shareableIds(ctx.groupId)), input.also), "agent");
  const terms = new Set([input.query, ...(input.also ?? [])].flatMap(text => indexTerms(text)));
  for (const pin of port?.pins(ctx.groupId) ?? []) {
    const overlap = indexTerms(pin.text).filter(term => terms.has(term)).length;
    if (overlap > 0) merged.push(pinHit(pin, overlap));
  }
  merged.sort((a, b) => b.score - a.score);
  const results = merged.slice(0, limit).map(row => row.hit);
  return merged.length > limit ? { results, truncated: true } : { results };
}

/** Get of a group run: a pin (`pin:<id>`), an L1 entry of this group, or an L2 entry shared with it; anything else is simply not found. */
export function groupMemoryGet(ctx: GroupRunMemory, port: GroupMemoryPort | null, id: string, now: number): AgentMemoryGetResult | null {
  if (id.startsWith("pin:")) {
    const pin = (port?.pins(ctx.groupId) ?? []).find(p => `pin:${p.pinId}` === id);
    if (pin === undefined) return null;
    const chars = Array.from(pin.text);
    return { id, short_code: "", kind: "pin", layer: "pins", content: chars.slice(0, MEMORY_GET_MAX_CHARS).join(""), truncated: chars.length > MEMORY_GET_MAX_CHARS, updated_at: iso(0) };
  }
  const tryStore = (store: ReadOnlyStore, layer: "group" | "agent", shared: ReadonlySet<string> | null): AgentMemoryGetResult | null => {
    if (shared !== null && !shared.has(id)) return null;
    const memory = store.memory();
    const entry = memory.get(id);
    if (entry === null || !modelVisible(entry, now)) return null;
    // Only L1 is touched by a read: the L2 store of the Agent is not written from a group run, not even a use counter.
    if (shared === null) { try { memory.renewObservations([entry.candidateId], now); memory.markUsed([entry.candidateId], now); } catch { /* usage signals are best effort */ } }
    const chars = Array.from(entry.content);
    return { id: entry.candidateId, short_code: entry.shortCode, kind: kindOf(entry), layer, content: chars.slice(0, MEMORY_GET_MAX_CHARS).join(""), truncated: chars.length > MEMORY_GET_MAX_CHARS, updated_at: iso(entry.updatedAt) };
  };
  return tryStore(ctx.l1, "group", null) ?? (ctx.l2 === null ? null : tryStore(ctx.l2, "agent", new Set(ctx.l2.groupMeta().shareableIds(ctx.groupId))));
}
