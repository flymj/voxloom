import { createHash } from "node:crypto";

import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { StaticCandidateRecord } from "./dynamic-retrieval-query.ts";
import { featureEnabled } from "../config/features.ts";
import type { UsageCounts } from "./memory-lifecycle.ts";
import { usefulness } from "./memory-usage.ts";
import { inflectionStem } from "../../node_modules/@aerie/agent-core/src/lexical-search.ts";
import { queryTerms } from "./tokenizer.ts";
import { ZH_LEXICON } from "./zh-lexicon.ts";

const HAN_ONLY = /^\p{Script=Han}+$/u;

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
  /**
   * B1 (D5): dynamic rows past `valid_until` are excluded (default). The owner's recall tool passes "include" and marks them
   * expired instead of hiding them.
   */
  expired?: "exclude" | "include";
  /** Drop rows a model is never shown (sensitive, episodes, host outcomes) before ranking, so they take no place in the result. */
  modelVisibleOnly?: boolean;
}

/**
 * B1 (D4): a dynamic row of a personal store must cover at least this share of the query's idf mass (matched terms over all
 * distinct query terms, a query term absent from the store counting like one that a single entry has), measured before the rank bonus.
 */
export const PERSONAL_RELEVANCE_FLOOR = 0.3;
/** A matched whole-word term (Latin or zh lexicon word, never a Han bigram) this long ... */
export const RARE_IDENTIFIER_MIN_LENGTH = 4;
/** ... occurring in at most this many visible rows is a precise hit on its own, whatever the coverage. */
export const RARE_IDENTIFIER_MAX_DOCUMENT_FREQUENCY = 2;

/** A term found only in an entry's aliases (`memory-aliases.ts`) proves less than one in its own text. */
export const ALIAS_MATCH_WEIGHT = 0.8;
/** Most phrasings one query is judged by, the whole text included. */
export const MAX_PHRASINGS = 24;

/**
 * The term lists an entry's coverage is measured against: the whole query, each of its sentences (a question inside a long message
 * must not be diluted by the rest of it) and every other wording the caller gave. A sentence needs two terms to count on its own.
 */
export function queryPhrasings(query: string, also: readonly string[] = []): string[][] {
  const whole = [query, ...also].map(text => queryTerms(text));
  const sentences = [query, ...also].flatMap(text => {
    const parts = text.split(/[。！？!?；;\n]+|\.\s+/u).filter(part => part.trim() !== "");
    return parts.length < 2 ? [] : parts.map(part => queryTerms(part)).filter(terms => terms.length >= 2);
  });
  return [...whole, ...sentences].filter(terms => terms.length > 0).slice(0, MAX_PHRASINGS);
}

/** P1-3: every-turn retrieval budget. */
export type RetrievalMode = "small" | "large";
export const SMALL_RETRIEVAL_MAX_ENTRIES = 3;
/** Rendered budget 1200 characters; each rendered line adds a two-character "- " prefix. */
export const SMALL_RETRIEVAL_CHAR_BUDGET = 1_200 - 2 * SMALL_RETRIEVAL_MAX_ENTRIES;
const RECENCY_HALF_SCALE_MS = 90 * 24 * 60 * 60 * 1_000;

/**
 * Personal-store recency / usefulness / confidence terms added to the IDF sum (design 2026-11-04 §4, B2). Usefulness comes from
 * the usage signals (cited, confirmed, corrected, ignored); `use_count` counts injections and no longer ranks anything.
 */
export function personalRankBonus(row: {
  createdAt?: number | null; activatedAt?: number | null; lastUsedAt?: number | null; usage?: UsageCounts; confidence?: number | null;
}, now: number): number {
  const reference = row.lastUsedAt ?? row.activatedAt ?? row.createdAt ?? now;
  const ageMs = Math.max(0, now - reference);
  return 0.5 * Math.exp(-ageMs / RECENCY_HALF_SCALE_MS)
    + 0.6 * usefulness(row.usage)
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
  /** Distinct query terms this row matched, with the term's document frequency (floor input; dynamic rows). */
  matched: Map<string, number>;
  /** The matched terms that only the entry's aliases hold. */
  aliasOnly: Set<string>;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be positive`);
  return value;
}

export interface ScoreCandidateRowsOptions {
  documentCount: number;
  personal: boolean;
  sources: "all" | "static" | "dynamic";
  includeUnconfirmed: boolean;
  small: boolean;
  maxResults: number;
  maxPerDocument: number;
  evidenceCharacters: number;
  now: number;
  /** See {@link queryPhrasings}; absent: `terms` is the only one. */
  phrasings?: readonly (readonly string[])[];
  modelVisibleOnly?: boolean;
}

export function scoreAndSelectCandidateHits(
  rows: readonly StaticCandidateRecord[],
  terms: readonly string[],
  options: ScoreCandidateRowsOptions,
): KnowledgeHit[] {
  const documentCount = Math.max(1, options.documentCount);
  const grouped = new Map<string, ScoredCandidate>();
  const dynamicFrequency = new Map<string, number>();
  const idf = (documentFrequency: number): number => Math.log((documentCount + 1) / (documentFrequency + 1)) + 1;
  for (const row of rows) {
    const dynamic = row.segmentSet === "dynamic";
    if ((options.sources === "static" && dynamic) || (options.sources === "dynamic" && !dynamic)) continue;
    const unconfirmed = dynamic && (row.memoryTier === "observation" || row.memoryTier === "legacy_auto");
    if (unconfirmed && !options.includeUnconfirmed) continue;
    if (options.modelVisibleOnly === true && row.hidden === true) continue;
    // Episodes (what happened in one run) are too noisy for the small every-turn budget.
    if (options.small && dynamic && row.factType === "episode") continue;
    const key = `${row.bundleId}\0${row.segmentId}`;
    const current = grouped.get(key) ?? { candidate: row, score: 0, matched: new Map<string, number>(), aliasOnly: new Set<string>() };
    const weight = (unconfirmed ? UNCONFIRMED_MEMORY_WEIGHT : 1) * (row.alias === true ? ALIAS_MATCH_WEIGHT : 1);
    if (row.alias === true) current.aliasOnly.add(row.term);
    current.score += idf(row.documentFrequency) * weight;
    if (dynamic) { current.matched.set(row.term, row.documentFrequency); dynamicFrequency.set(row.term, row.documentFrequency); }
    grouped.set(key, current);
  }
  // TODO(vector): KnowLoom vector recall as a second retrieval path (not wired, design §4)
  // Merge point: a vector path would add its scored candidates to `grouped` here, before ranking.
  if (options.personal) {
    // D4: relevance floor, on the lexical match alone (before the recency/use/confidence bonus can lift a weak row).
    // A query term absent from the store counts like one that a single entry has, except an overlapping Han bigram that is not a lexicon word
    // ("我喜", "欢什", "把昨"): those are tokenizer artefacts of the sentence frame, not content the question asks for.
    const phrasings = (options.phrasings ?? [terms]).map(phrasing => {
      // An inflected word is searched with its stem; when no entry has the inflected form, the stem alone stands for the word.
      const countable = phrasing.filter(term => dynamicFrequency.has(term) || (HAN_ONLY.test(term) ? ZH_LEXICON.has(term) : inflectionStem(term) === term));
      return { countable, total: countable.reduce((sum, term) => sum + idf(dynamicFrequency.get(term) ?? 1), 0) };
    });
    for (const [key, item] of grouped) {
      if (item.candidate.segmentSet !== "dynamic") continue;
      const rareIdentifier = [...item.matched].some(([term, frequency]) => !item.aliasOnly.has(term) &&
        [...term].length >= RARE_IDENTIFIER_MIN_LENGTH && frequency <= RARE_IDENTIFIER_MAX_DOCUMENT_FREQUENCY);
      // The best phrasing decides: one sentence, or one of the caller's wordings, may be the one that asks for this entry.
      const coverage = Math.max(...phrasings.map(({ countable, total }) => total === 0 ? 0
        : countable.reduce((sum, term) => item.matched.has(term) ? sum + idf(dynamicFrequency.get(term)!) : sum, 0) / total));
      if (coverage < PERSONAL_RELEVANCE_FLOOR && !rareIdentifier) grouped.delete(key);
    }
    for (const item of grouped.values()) {
      if (item.candidate.segmentSet === "dynamic") item.score += personalRankBonus(item.candidate, options.now);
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
  let remaining = options.evidenceCharacters;
  const hits: KnowledgeHit[] = [];
  for (const item of ranked) {
    if (hits.length >= options.maxResults || remaining < 1) break;
    const documentKey = `${item.candidate.bundleId}\0${item.candidate.docId}`;
    const used = perDocument.get(documentKey) ?? 0;
    if (used >= options.maxPerDocument) continue;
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
  return hits;
}

export class KnowledgeRetriever {
  readonly #store: WorkspaceStore;
  readonly #maxResults: number;
  readonly #maxPerDocument: number;
  readonly #evidenceCharacters: number;
  readonly #now: () => number;
  readonly #sources: "all" | "static" | "dynamic";
  readonly #unconfirmed: "exclude" | "include" | undefined;
  readonly #expired: "exclude" | "include";
  readonly #modelVisibleOnly: boolean;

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
    this.#expired = options.expired ?? "exclude";
    this.#modelVisibleOnly = options.modelVisibleOnly ?? false;
  }

  /**
   * `trace: false` skips the knowledge_queries row: the group-memory search
   * of a foreground run is recorded precisely by memory_injections instead.
   */
  search(query: string, context: { inboxId?: string; trace?: boolean; mode?: RetrievalMode; also?: readonly string[] } = {}): KnowledgeSearchResult {
    const small = context.mode === "small";
    const maxResults = small ? Math.min(this.#maxResults, SMALL_RETRIEVAL_MAX_ENTRIES) : this.#maxResults;
    const evidenceCharacters = small ? Math.min(this.#evidenceCharacters, SMALL_RETRIEVAL_CHAR_BUDGET) : this.#evidenceCharacters;
    const personal = this.#store.memoryScopeKind() === "personal";
    const normalized = query.normalize("NFKC").trim();
    if (normalized === "" || normalized.length > 64_000) {
      throw new Error("knowledge query is invalid");
    }
    const phrasings = queryPhrasings(normalized, context.also);
    const terms = [...new Set(phrasings.flat())];
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("knowledge clock is invalid");
    // Expired or non-active memory entries are filtered at read time (G1 (a)).
    const documentCount = Math.max(1, this.#store.activeStaticDocumentCount(now));
    const includeUnconfirmed = (this.#unconfirmed
      ?? (this.#store.memoryScopeKind() === "personal" || featureEnabled("memory-observation-retrieval") ? "include" : "exclude")) === "include";
    const rows = this.#store.queryStaticCandidates(terms, now, { includeExpired: this.#expired === "include", sources: this.#sources });
    const hits = scoreAndSelectCandidateHits(rows, terms, {
      documentCount,
      personal,
      sources: this.#sources,
      includeUnconfirmed,
      small,
      maxResults,
      maxPerDocument: this.#maxPerDocument,
      evidenceCharacters,
      now,
      phrasings,
      modelVisibleOnly: this.#modelVisibleOnly,
    });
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
