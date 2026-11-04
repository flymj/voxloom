import { createHash } from "node:crypto";

import type {
  StaticCandidateRecord,
  WorkspaceStore,
} from "../workspaces/workspace-store.ts";
import { featureEnabled } from "../config/features.ts";
import { queryTerms } from "./tokenizer.ts";

export interface KnowledgeRetrieverOptions {
  maxResults?: number;
  maxPerDocument?: number;
  evidenceCharacters?: number;
  now?: () => number;
  /** M4: the static knowledge section and the group-memory section search separately. */
  sources?: "all" | "static" | "dynamic";
  /**
   * M11: unconfirmed (observation / legacy_auto) dynamic rows. "exclude" drops
   * them; "include" keeps them at UNCONFIRMED_MEMORY_WEIGHT. Omitted: a
   * personal store (owner x agent governance) always includes them; group and
   * installation stores follow the `memory-observation-retrieval` feature
   * (default off).
   */
  unconfirmed?: "exclude" | "include";
}

/** P1-3: every-turn retrieval budget. */
export type RetrievalMode = "small" | "large";
export const SMALL_RETRIEVAL_MAX_ENTRIES = 3;
/** Rendered budget 1200 characters; each rendered line adds a two-character "- " prefix. */
export const SMALL_RETRIEVAL_CHAR_BUDGET = 1_200 - 2 * SMALL_RETRIEVAL_MAX_ENTRIES;
const RECENCY_HALF_SCALE_MS = 90 * 24 * 60 * 60 * 1_000;

/** Personal-store recency / use / confidence terms added to the IDF sum (design 2026-11-04 §4). */
export function personalRankBonus(row: {
  createdAt?: number | null; activatedAt?: number | null; lastUsedAt?: number | null; useCount?: number; confidence?: number | null;
}, now: number): number {
  const reference = row.lastUsedAt ?? row.activatedAt ?? row.createdAt ?? now;
  const ageMs = Math.max(0, now - reference);
  return 0.5 * Math.exp(-ageMs / RECENCY_HALF_SCALE_MS)
    + 0.3 * Math.log(1 + Math.max(0, row.useCount ?? 0))
    + 0.3 * (row.confidence ?? 0.5);
}

/** Plan "注入契约": observation and legacy_auto entries rank below confirmed ones. */
export const UNCONFIRMED_MEMORY_WEIGHT = 0.5;

export interface KnowledgeHit {
  citation: string;
  sourceKind: "static" | "dynamic";
  bundleId: string;
  bundleLabel: string;
  buildId: string;
  bundleRevision: number;
  segmentId: string;
  docId: string;
  sectionId: string;
  sourceLocator: unknown;
  text: string;
  score: number;
}

export interface KnowledgeSearchResult {
  queryId: string;
  hits: KnowledgeHit[];
}

interface ScoredCandidate {
  candidate: StaticCandidateRecord;
  score: number;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be positive`);
  return value;
}

export class KnowledgeRetriever {
  readonly #store: WorkspaceStore;
  readonly #maxResults: number;
  readonly #maxPerDocument: number;
  readonly #evidenceCharacters: number;
  readonly #now: () => number;
  readonly #sources: "all" | "static" | "dynamic";
  readonly #unconfirmed: "exclude" | "include" | undefined;

  constructor(store: WorkspaceStore, options: KnowledgeRetrieverOptions = {}) {
    this.#store = store;
    this.#maxResults = positiveInteger(options.maxResults ?? 6, "maxResults");
    this.#maxPerDocument = positiveInteger(
      options.maxPerDocument ?? 2,
      "maxPerDocument",
    );
    this.#evidenceCharacters = positiveInteger(
      options.evidenceCharacters ?? 6_000,
      "evidenceCharacters",
    );
    this.#now = options.now ?? Date.now;
    this.#sources = options.sources ?? "all";
    this.#unconfirmed = options.unconfirmed;
  }

  /**
   * `trace: false` skips the knowledge_queries row: the group-memory search
   * of a foreground run is recorded precisely by memory_injections instead.
   */
  search(query: string, context: { inboxId?: string; trace?: boolean; mode?: RetrievalMode } = {}): KnowledgeSearchResult {
    const small = context.mode === "small";
    const maxResults = small ? Math.min(this.#maxResults, SMALL_RETRIEVAL_MAX_ENTRIES) : this.#maxResults;
    const evidenceCharacters = small ? Math.min(this.#evidenceCharacters, SMALL_RETRIEVAL_CHAR_BUDGET) : this.#evidenceCharacters;
    const personal = this.#store.memoryScopeKind() === "personal";
    const normalized = query.normalize("NFKC").trim();
    if (normalized === "" || normalized.length > 64_000) {
      throw new Error("knowledge query is invalid");
    }
    const terms = queryTerms(normalized);
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("knowledge clock is invalid");
    // Expired or non-active memory entries are filtered at read time (G1 (a)).
    const documentCount = Math.max(1, this.#store.activeStaticDocumentCount(now));
    const includeUnconfirmed = (this.#unconfirmed
      ?? (this.#store.memoryScopeKind() === "personal" || featureEnabled("memory-observation-retrieval") ? "include" : "exclude")) === "include";
    const grouped = new Map<string, ScoredCandidate>();
    for (const row of this.#store.queryStaticCandidates(terms, now)) {
      const dynamic = row.segmentSet === "dynamic";
      if ((this.#sources === "static" && dynamic) || (this.#sources === "dynamic" && !dynamic)) continue;
      const unconfirmed = dynamic && (row.memoryTier === "observation" || row.memoryTier === "legacy_auto");
      if (unconfirmed && !includeUnconfirmed) continue;
      // Episodes (what happened in one run) are too noisy for the small every-turn budget.
      if (small && dynamic && row.factType === "episode") continue;
      const key = `${row.bundleId}\0${row.segmentId}`;
      const current = grouped.get(key) ?? { candidate: row, score: 0 };
      const weight = unconfirmed ? UNCONFIRMED_MEMORY_WEIGHT : 1;
      current.score += (Math.log((documentCount + 1) / (row.documentFrequency + 1)) + 1) * weight;
      grouped.set(key, current);
    }
    // TODO(vector): KnowLoom vector recall as a second retrieval path (not wired, design §4)
    // Merge point: a vector path would add its scored candidates to `grouped` here, before ranking.
    if (personal) {
      for (const item of grouped.values()) {
        if (item.candidate.segmentSet === "dynamic") item.score += personalRankBonus(item.candidate, now);
      }
    }
    const ranked = [...grouped.values()].sort(
      (left, right) =>
        right.score - left.score ||
        left.candidate.docId.localeCompare(right.candidate.docId) ||
        left.candidate.segmentId.localeCompare(right.candidate.segmentId) ||
        left.candidate.bundleId.localeCompare(right.candidate.bundleId),
    );
    const perDocument = new Map<string, number>();
    let remaining = evidenceCharacters;
    const hits: KnowledgeHit[] = [];
    for (const item of ranked) {
      if (hits.length >= maxResults || remaining < 1) break;
      const documentKey = `${item.candidate.bundleId}\0${item.candidate.docId}`;
      const used = perDocument.get(documentKey) ?? 0;
      if (used >= this.#maxPerDocument) continue;
      const text = item.candidate.text.slice(0, remaining);
      if (text === "") break;
      remaining -= text.length;
      perDocument.set(documentKey, used + 1);
      hits.push({
        citation: `[K${hits.length + 1}]`,
        sourceKind: item.candidate.segmentSet === "dynamic" ? "dynamic" : "static",
        bundleId: item.candidate.bundleId,
        bundleLabel: item.candidate.bundleLabel,
        buildId: item.candidate.buildId,
        bundleRevision: item.candidate.bundleRevision,
        segmentId: item.candidate.segmentId,
        docId: item.candidate.docId,
        sectionId: item.candidate.sectionId,
        sourceLocator: JSON.parse(item.candidate.sourceLocatorJson),
        text,
        score: Number(item.score.toFixed(6)),
      });
    }
    const queryId = crypto.randomUUID();
    if (context.trace === false) return { queryId, hits };
    this.#store.recordKnowledgeQuery({
      queryId,
      queryDigest: createHash("sha256").update(normalized).digest("hex"),
      bundleRevisionsJson: JSON.stringify(this.#store.activeStaticBundleRevisions(now)),
      selectedSegmentsJson: JSON.stringify(
        hits.map((hit) => ({
          bundleId: hit.bundleId,
          revision: hit.bundleRevision,
          segmentId: hit.segmentId,
          score: hit.score,
        })),
      ),
      createdAt: now,
      inboxId: context.inboxId ?? null,
    });
    return { queryId, hits };
  }
}
