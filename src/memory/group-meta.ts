import type { Database } from "bun:sqlite";

import type { MemberRef } from "../groups/model.ts";

/**
 * Group chat G3 (design 2026-11-25-group-chat.md, section 4): where a memory entry came from, and who may read an L2 entry in a group.
 *
 * The sidecar table `memory_group_meta` belongs to one memory store (an L1 notebook of one (Agent, group), or an Agent's L2 store).
 * It holds no entry text. The lifecycle's own `origin` column stays the authority on `group:<id>` for a promoted entry; the table adds
 * the structured provenance the gates decide on.
 */

/** Bounds of the lists a provenance keeps (merged entries union their provenance up to these). */
export const PROVENANCE_LIMITS = { seqs: 50, authors: 16, days: 30, chains: 30, runIds: 20 } as const;

export interface GroupProvenance {
  groupId: string;
  /** Transcript positions the statement rests on. */
  seqs: number[];
  /** The members who wrote those statements (host-resolved from the log, never model-supplied). */
  authors: MemberRef[];
  /** Unix ms of the (latest) write. */
  at: number;
  /** Local days (`YYYY-MM-DD`) of the supporting statements: corroboration counts distinct days. */
  days: string[];
  /** Turn chains of the writing runs: corroboration counts distinct chains. */
  chains: string[];
  /** The runs that wrote or merged into the entry. */
  runIds: string[];
  /** The owner confirmed the content in the group run or at a Dream report (counts as corroboration). */
  ownerConfirmed?: boolean;
}

export type Shareable = null | "groups" | "a2a" | "all" | `group:${string}`;
/** The L2 partition a "person at work" entry lives in: never injected as an instruction. */
export type L2Partition = "people";

export interface GroupMetaRow { candidateId: string; groupId: string | null; provenance: GroupProvenance | null; shareable: Shareable; partition: L2Partition | null; kind: string | null }

const memberKeyOf = (ref: MemberRef): string => ref.kind === "human" ? `h:${ref.accountId}` : `a:${ref.ownerAccountId}/${ref.agentId}`;
const uniq = <T>(items: readonly T[], key: (item: T) => string, max: number): T[] => {
  const seen = new Set<string>(); const out: T[] = [];
  for (const item of items) { const k = key(item); if (!seen.has(k)) { seen.add(k); out.push(item); } }
  return out.slice(-max);
};

/** The union of provenances of one group (bounded; the newest items win). Provenances of different groups are never merged. */
export function mergeProvenance(parts: readonly GroupProvenance[]): GroupProvenance | null {
  const first = parts[0];
  if (first === undefined) return null;
  const same = parts.filter(part => part.groupId === first.groupId);
  const seqs = [...new Set(same.flatMap(part => part.seqs))].sort((a, b) => a - b).slice(-PROVENANCE_LIMITS.seqs);
  return {
    groupId: first.groupId, seqs,
    authors: uniq(same.flatMap(part => part.authors), memberKeyOf, PROVENANCE_LIMITS.authors),
    at: Math.max(...same.map(part => part.at)),
    days: [...new Set(same.flatMap(part => part.days))].sort().slice(-PROVENANCE_LIMITS.days),
    chains: uniq(same.flatMap(part => part.chains), c => c, PROVENANCE_LIMITS.chains),
    runIds: uniq(same.flatMap(part => part.runIds), r => r, PROVENANCE_LIMITS.runIds),
    ...(same.some(part => part.ownerConfirmed === true) ? { ownerConfirmed: true } : {}),
  };
}

function parseProvenance(raw: string): GroupProvenance | null {
  try {
    const v = JSON.parse(raw) as Partial<GroupProvenance>;
    if (typeof v.groupId !== "string" || !Array.isArray(v.seqs) || !Array.isArray(v.authors)) return null;
    return {
      groupId: v.groupId, seqs: v.seqs.filter((n): n is number => Number.isSafeInteger(n)), authors: v.authors as MemberRef[], at: typeof v.at === "number" ? v.at : 0,
      days: Array.isArray(v.days) ? v.days.filter((d): d is string => typeof d === "string") : [], chains: Array.isArray(v.chains) ? v.chains.filter((d): d is string => typeof d === "string") : [],
      runIds: Array.isArray(v.runIds) ? v.runIds.filter((d): d is string => typeof d === "string") : [], ...(v.ownerConfirmed === true ? { ownerConfirmed: true } : {}),
    };
  } catch { return null; }
}

interface Row { candidate_id: string; group_id: string | null; provenance_json: string; shareable: string | null; partition: string | null; kind: string | null }
const rowOf = (row: Row): GroupMetaRow => ({
  candidateId: row.candidate_id, groupId: row.group_id, provenance: parseProvenance(row.provenance_json),
  shareable: row.shareable === "groups" || row.shareable === "a2a" || row.shareable === "all" || (row.shareable !== null && /^group:.+$/u.test(row.shareable)) ? row.shareable as Shareable : null,
  partition: row.partition === "people" ? "people" : null, kind: row.kind,
});

/** Whether `shareable` lets a run of this group read the entry. */
export function shareableCovers(shareable: Shareable, groupId: string): boolean {
  return shareable === "all" || shareable === "groups" || shareable === `group:${groupId}`;
}
/** Whether `shareable` lets an inbound A2A caller run read the entry. */
export function shareableCoversA2a(shareable: Shareable): boolean {
  return shareable === "all" || shareable === "a2a";
}
export function validShareable(value: unknown): value is Shareable {
  return value === null || value === "groups" || value === "a2a" || value === "all" || (typeof value === "string" && /^group:[A-Za-z0-9_-]{26}$/u.test(value));
}

export class GroupMemoryMeta {
  readonly #db: Database;
  constructor(db: Database) { this.#db = db; }

  get(candidateId: string): GroupMetaRow | null {
    const row = this.#db.query("SELECT * FROM memory_group_meta WHERE candidate_id=?").get(candidateId) as Row | null;
    return row === null ? null : rowOf(row);
  }
  /** Writes (or replaces) the provenance of an entry; the group id column follows it. */
  setProvenance(candidateId: string, provenance: GroupProvenance, now: number, extra: { kind?: string | null; partition?: L2Partition | null } = {}): void {
    this.#db.query(`INSERT INTO memory_group_meta(candidate_id,group_id,provenance_json,kind,partition,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(candidate_id) DO UPDATE SET group_id=excluded.group_id,provenance_json=excluded.provenance_json,
        kind=COALESCE(excluded.kind,kind),partition=COALESCE(excluded.partition,partition),updated_at=excluded.updated_at`)
      .run(candidateId, provenance.groupId, JSON.stringify(provenance), extra.kind ?? null, extra.partition ?? null, now);
  }
  /** Adds support to an existing entry (a duplicate note, a merge): the union of both provenances. */
  addProvenance(candidateId: string, add: GroupProvenance, now: number): GroupProvenance {
    const existing = this.get(candidateId)?.provenance ?? null;
    const merged = mergeProvenance(existing === null ? [add] : [existing, add])!;
    this.setProvenance(candidateId, merged, now);
    return merged;
  }
  /**
   * A merge (Dream consolidation) replaced `sourceIds` by `targetId`: the survivor carries the union of all their provenances (bounded),
   * and the strictest `shareable` is not inherited (a merged entry is as private as its target was). Returns null when none had provenance.
   */
  unionInto(targetId: string, sourceIds: readonly string[], now: number): GroupProvenance | null {
    const parts = [targetId, ...sourceIds].map(id => this.get(id)?.provenance ?? null).filter((p): p is GroupProvenance => p !== null);
    const merged = mergeProvenance(parts);
    if (merged === null) return null;
    this.setProvenance(targetId, merged, now);
    return merged;
  }
  setShareable(candidateId: string, shareable: Shareable, now: number): void {
    this.#db.query(`INSERT INTO memory_group_meta(candidate_id,shareable,updated_at) VALUES(?,?,?)
      ON CONFLICT(candidate_id) DO UPDATE SET shareable=excluded.shareable,updated_at=excluded.updated_at`).run(candidateId, shareable, now);
  }
  setPartition(candidateId: string, partition: L2Partition | null, now: number): void {
    this.#db.query(`INSERT INTO memory_group_meta(candidate_id,partition,updated_at) VALUES(?,?,?)
      ON CONFLICT(candidate_id) DO UPDATE SET partition=excluded.partition,updated_at=excluded.updated_at`).run(candidateId, partition, now);
  }
  /** Entry ids whose shareable covers this group (a candidate is still checked against the store for status). */
  shareableIds(groupId: string): string[] {
    return (this.#db.query("SELECT candidate_id,shareable FROM memory_group_meta WHERE shareable IS NOT NULL").all() as Array<{ candidate_id: string; shareable: string }>)
      .filter(row => shareableCovers(row.shareable as Shareable, groupId)).map(row => row.candidate_id);
  }
  /** Entry ids explicitly marked readable by inbound A2A caller runs. */
  shareableA2aIds(): string[] {
    return (this.#db.query("SELECT candidate_id,shareable FROM memory_group_meta WHERE shareable IS NOT NULL").all() as Array<{ candidate_id: string; shareable: string }>)
      .filter(row => shareableCoversA2a(row.shareable as Shareable)).map(row => row.candidate_id);
  }
  /** Entry ids whose provenance names exactly this group (exact, by the structured column; never a text match). */
  idsOfGroup(groupId: string): string[] {
    return (this.#db.query("SELECT candidate_id FROM memory_group_meta WHERE group_id=?").all(groupId) as Array<{ candidate_id: string }>).map(row => row.candidate_id);
  }
  drop(candidateId: string): void { this.#db.query("DELETE FROM memory_group_meta WHERE candidate_id=?").run(candidateId); }
}
