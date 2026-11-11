/**
 * Deterministic lexical ranking of peer cards against a task description (design 2026-11-12 §5). No model, no index, no
 * dependency: a query and the cards in, an ordered short list with the card fields that matched out. Only the public card
 * is read, so private instructions can never influence a result.
 *
 * Tokens: runs of CJK characters become character bigrams (a lone character stays a unigram); runs of other letters and
 * digits become lower-cased words (single letters are dropped). Text is NFKC-normalised first, so full-width forms match.
 * Each query token earns `weight(field) * idf` for every card field that contains it; `notFor` hits subtract. The sum is
 * normalised by the number of query tokens and scaled by ten, so scores compare across queries.
 */
import type { AgentPeerCard } from "./agent-capability.ts";

export const PEER_RANK_FIELDS = ["strengths", "specialty", "name", "whenToCall", "skills", "tagline", "knowledge", "examples", "intro"] as const;
export type PeerRankField = (typeof PEER_RANK_FIELDS)[number];
export const PEER_RANK_WEIGHTS: Readonly<Record<PeerRankField, number>> = {
  strengths: 5, specialty: 4, name: 4, whenToCall: 4, skills: 3, tagline: 3, knowledge: 2, examples: 2, intro: 1,
};
/** Weight of a query token found in `notFor`; it is subtracted, never added. */
export const PEER_RANK_NOT_FOR_WEIGHT = 4;
export const PEER_RANK_QUERY_MAX_TOKENS = 64;

export type RankableCard = Pick<AgentPeerCard, "agentId" | "ownerAccountId" | "name" | "specialty" | "tagline" | "intro" | "strengths" | "whenToCall" | "notFor" | "examples" | "skills" | "knowledge">;
export interface PeerMatch<T extends RankableCard> { card: T; score: number; matched: PeerRankField[] }

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}\p{M}]+/gu;

/** The distinct tokens of a text, in first-seen order. */
export function tokenize(raw: string): string[] {
  const out = new Set<string>();
  const text = raw.normalize("NFKC").toLowerCase();
  let run: string[] = [];
  const flushRun = () => {
    if (run.length === 1) out.add(run[0]!);
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run[i]! + run[i + 1]!);
    run = [];
  };
  let word = "";
  const flushWord = () => { if (word.length > 1 || /^\p{N}$/u.test(word)) out.add(word); word = ""; };
  for (const char of text) {
    if (CJK.test(char)) { flushWord(); run.push(char); }
    else if (/[\p{L}\p{N}\p{M}]/u.test(char)) { flushRun(); word += char; }
    else { flushRun(); flushWord(); }
  }
  flushRun(); flushWord();
  return [...out];
}

const fieldText = (card: RankableCard, field: PeerRankField): string => {
  const value = card[field];
  return typeof value === "string" ? value : value.join("\n");
};

/** Plain code-point order: independent of locale and platform. */
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Best matches first. Cards without a positive match, or whose `notFor` cancels it, are left out. Ties break by name, then
 * agent id, then owner id. `limit` is clamped to at least 1.
 */
export function rankPeers<T extends RankableCard>(query: string, cards: readonly T[], limit: number): Array<PeerMatch<T>> {
  const queryTokens = tokenize(query).slice(0, PEER_RANK_QUERY_MAX_TOKENS);
  if (queryTokens.length === 0 || cards.length === 0) return [];
  const indexed = cards.map(card => ({
    card, fields: new Map(PEER_RANK_FIELDS.map(field => [field, new Set(tokenize(fieldText(card, field)))] as const)), notFor: new Set(tokenize(card.notFor)),
  }));
  const idf = new Map<string, number>(queryTokens.map(token => {
    const df = indexed.filter(item => item.notFor.has(token) || PEER_RANK_FIELDS.some(field => item.fields.get(field)!.has(token))).length;
    return [token, 1 + Math.log((indexed.length + 1) / (df + 1))] as const;
  }));
  const matches: Array<PeerMatch<T>> = [];
  for (const item of indexed) {
    let positive = 0, penalty = 0;
    const matched = new Set<PeerRankField>();
    for (const token of queryTokens) {
      const weight = idf.get(token)!;
      for (const field of PEER_RANK_FIELDS) {
        if (!item.fields.get(field)!.has(token)) continue;
        positive += PEER_RANK_WEIGHTS[field] * weight;
        matched.add(field);
      }
      if (item.notFor.has(token)) penalty += PEER_RANK_NOT_FOR_WEIGHT * weight;
    }
    if (positive === 0) continue;
    const score = Math.round(((positive - penalty) * 10) / queryTokens.length);
    if (score <= 0) continue;
    matches.push({ card: item.card, score, matched: PEER_RANK_FIELDS.filter(field => matched.has(field)) });
  }
  matches.sort((a, b) => b.score - a.score || compare(a.card.name, b.card.name) || compare(a.card.agentId, b.card.agentId) || compare(a.card.ownerAccountId, b.card.ownerAccountId));
  return matches.slice(0, Math.max(1, Math.floor(limit)));
}
