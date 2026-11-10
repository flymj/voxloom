import { HAN_STOP_TOKENS, SEARCH_STOP_WORDS, inflectionStem } from "../../node_modules/@aerie/agent-core/src/lexical-search.ts";
import type { MemoryEntry, MemoryLifecycleService, UsageCounts } from "./memory-lifecycle.ts";
import { indexTerms } from "./tokenizer.ts";

/**
 * B2 usage signals (design 2026-11-10 B.2 item 2). A memory that was injected into a run gets one signal per (memory, run):
 * `cited` / `ignored` from a lexical comparison with the final answer (no model call), `corrected` from the fact extractor's
 * `corrects`, `confirmed` from the owner. Ranking reads the counts (see `usefulness`); injection counts alone prove nothing.
 */

/** The share of a memory's distinctive tokens the answer must cover, and the least number of matching tokens. */
export const CITED_MIN_COVERAGE = 0.5;
export const CITED_MIN_MATCHES = 2;
const SUBJECT_TOKENS = new Set(["用户", "user"]);
/** Han bigrams holding one of these characters are sentence frame ("的回", "洁的"), not content. */
const HAN_FUNCTION_CHARS = /[的了是在和与及也都就把被将给让吗呢吧啊着过]/u;
const HAN_ONLY = /^\p{Script=Han}+$/u;
const SUBJECT_PREFIX = /^\s*用户/u;

/**
 * The tokens that say what a statement is about: index-side tokens without stop words, the subject word, frame bigrams and
 * the raw form of an inflected Latin word (only its stem is kept, so "prefers"/"prefer" count once).
 */
function distinctiveTokens(statement: string): Set<string> {
  const tokens = new Set<string>();
  for (const token of indexTerms(statement.replace(SUBJECT_PREFIX, ""))) {
    if ([...token].length < 2 || SUBJECT_TOKENS.has(token)) continue;
    if (HAN_ONLY.test(token)) {
      if (HAN_STOP_TOKENS.has(token) || HAN_FUNCTION_CHARS.test(token)) continue;
    } else if (SEARCH_STOP_WORDS.has(token) || inflectionStem(token) !== token) continue;
    tokens.add(token);
  }
  return tokens;
}

/**
 * Pure lexical judgement of one injected memory against the run's final answer: `cited` when the answer covers at least half of
 * the statement's distinctive tokens and at least two of them, else `ignored`.
 */
export function judgeMemoryUse(statement: string, answer: string): "cited" | "ignored" {
  const wanted = distinctiveTokens(statement);
  // A statement with fewer distinctive tokens than the match floor can never prove a citation.
  if (wanted.size < CITED_MIN_MATCHES) return "ignored";
  const present = new Set(indexTerms(answer));
  let matched = 0;
  for (const token of wanted) if (present.has(token)) matched += 1;
  return matched >= CITED_MIN_MATCHES && matched / wanted.size >= CITED_MIN_COVERAGE ? "cited" : "ignored";
}

/** `(cited + 2 confirmed - 2 corrected) / (all judgements + 3)`, in [-1, 1]; 0 for a memory nobody judged yet. */
export function usefulness(counts: UsageCounts | undefined): number {
  if (counts === undefined) return 0;
  const total = counts.cited + counts.ignored + counts.corrected + counts.confirmed;
  const value = (counts.cited + 2 * counts.confirmed - 2 * counts.corrected) / (total + 3);
  return Math.max(-1, Math.min(1, value));
}

/** A memory handed to the fact extractor: `id` is the short code the owner and the models already use. */
export interface InjectedMemory { id: string; candidateId: string; statement: string }
export const MAX_INJECTED_FOR_EXTRACTOR = 12;
const INJECTED_STATEMENT_LIMIT = 200;

function injectedOf(entries: readonly MemoryEntry[]): InjectedMemory[] {
  return entries
    .filter(entry => entry.shortCode !== "")
    .slice(0, MAX_INJECTED_FOR_EXTRACTOR)
    .map(entry => ({ id: entry.shortCode, candidateId: entry.candidateId, statement: Array.from(entry.content).slice(0, INJECTED_STATEMENT_LIMIT).join("") }));
}

/**
 * After a personal run completed: writes `cited` / `ignored` for every dynamic memory that was submitted with it (idempotent per
 * run) and returns the list the fact extractor may correct. Best effort by contract: callers wrap it, a failure loses signals only.
 * A group store has no injected entries here (the lifecycle returns none) and writes nothing.
 */
export function recordRunMemoryUsage(memory: MemoryLifecycleService, input: { runtimeRunId: string; answer: string; now: number }): InjectedMemory[] {
  const entries = memory.injectedEntriesForRun(input.runtimeRunId);
  if (entries.length === 0) return [];
  memory.recordUsageSignals(entries.map(entry => ({ candidateId: entry.candidateId, signal: judgeMemoryUse(entry.content, input.answer) })), input.runtimeRunId, input.now);
  return injectedOf(entries);
}

/**
 * The `onFactStored` hook for `recordExtractedFacts`: a fact that carries `corrects` writes `corrected` for those memories and
 * an audit row linking them to the fact that replaced them. Ids outside the injected list were already dropped by the parser.
 */
export function correctionRecorder(memory: MemoryLifecycleService, input: { runtimeRunId: string; injected: readonly InjectedMemory[]; now: number }):
  (fact: { corrects?: readonly string[] }, index: number, entryId: string | null) => void {
  const byId = new Map(input.injected.map(item => [item.id, item.candidateId]));
  return (fact, _index, entryId) => {
    const ids = [...new Set((fact.corrects ?? []).map(id => byId.get(id)).filter((id): id is string => id !== undefined))];
    if (ids.length === 0) return;
    try { memory.recordCorrections(ids.map(candidateId => ({ candidateId, byCandidateId: entryId })), input.runtimeRunId, input.now); } catch { /* signals are best effort */ }
  };
}
