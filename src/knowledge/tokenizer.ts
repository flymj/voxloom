import { HAN_STOP_TOKENS, SEARCH_STOP_WORDS, inflectionStem, lexicalIndexTokens, lexicalQueryTokens } from "../../node_modules/@aerie/agent-core/src/lexical-search.ts";
import { ZH_LEXICON, ZH_LEXICON_MAX_LENGTH } from "./zh-lexicon.ts";

/** Marker of the dynamic_terms shape; bump when indexTerms/queryTerms change so stores rebuild lazily. */
export const TERMS_VERSION = "lex2";

/** Words that only ask: they are in almost no memory, so counting them as content makes every English question look off-topic. */
const QUESTION_WORDS = new Set(["what", "which", "who", "whom", "whose", "where", "why", "how", "much", "many", "tell", "know", "get", "got", "have", "has", "had"]);

const CJK = /^\p{Script=Han}+$/u;
const TOKEN = /\p{Script=Han}+|[\p{L}\p{N}_]+/gu;
const CAMEL_PART = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;

function addIdentifierTerms(value: string, terms: Set<string>): void {
  const normalized = value.toLowerCase();
  if (normalized !== "") terms.add(normalized);
  for (const underscorePart of value.split("_")) {
    if (underscorePart === "") continue;
    terms.add(underscorePart.toLowerCase());
    for (const part of underscorePart.match(CAMEL_PART) ?? []) {
      terms.add(part.toLowerCase());
    }
  }
}

export function tokenize(input: string): string[] {
  const terms = new Set<string>();
  const normalized = input.normalize("NFKC");
  for (const match of normalized.matchAll(TOKEN)) {
    const token = match[0];
    if (CJK.test(token)) {
      const characters = [...token];
      for (const character of characters) terms.add(character);
      for (let index = 0; index + 1 < characters.length; index += 1) {
        terms.add(`${characters[index]}${characters[index + 1]}`);
      }
    } else {
      addIdentifierTerms(token, terms);
    }
  }
  return [...terms].filter((term) => term !== "").sort();
}

const HAN_RUN = /\p{Script=Han}+/gu;

/** Whole-word hits of the zh lexicon inside every Han run (longest word 6 characters). */
function lexiconTerms(input: string): string[] {
  const hits: string[] = [];
  for (const run of input.match(HAN_RUN) ?? []) {
    const characters = [...run];
    for (let start = 0; start < characters.length; start += 1) {
      for (let length = 2; length <= ZH_LEXICON_MAX_LENGTH && start + length <= characters.length; length += 1) {
        const word = characters.slice(start, start + length).join("");
        if (ZH_LEXICON.has(word)) hits.push(word);
      }
    }
  }
  return hits;
}

function latinTerms(input: string): string[] {
  return tokenize(input).filter((term) => !CJK.test(term));
}

/**
 * Terms stored for a memory entry: identifier/Latin terms and their inflection stems, Runtime Han bigrams
 * (stop bigrams included, the stop list belongs to the query side) and zh lexicon words. No single Han characters.
 */
export function indexTerms(input: string): string[] {
  const normalized = input.normalize("NFKC");
  const terms = new Set<string>();
  for (const term of latinTerms(normalized)) {
    terms.add(term);
    terms.add(inflectionStem(term));
  }
  for (const term of lexicalIndexTokens(normalized)) terms.add(term);
  for (const term of lexiconTerms(normalized.toLowerCase())) terms.add(term);
  return [...terms].filter((term) => [...term].length >= 2).sort();
}

/** Han bigrams with one of these are the frame of a question or sentence ("哪里", "几点", "写什", "错了"), not a topic. */
const HAN_FRAME = /[的了是在吗呢吧啊什么哪几谁怎]|^时候$/u;

/** Terms stored for an entry's aliases: as {@link indexTerms}, without the words every question shares (an alias may be phrased as one). */
export function aliasTerms(input: string): string[] {
  return indexTerms(input).filter((term) => CJK.test(term)
    ? !HAN_STOP_TOKENS.has(term) && !HAN_FRAME.test(term)
    : !QUESTION_WORDS.has(term) && !SEARCH_STOP_WORDS.has(term));
}

/**
 * Terms searched for a query: identifier/Latin terms without stop words (raw and stemmed), Runtime query tokens
 * (Han bigrams without stop bigrams) and zh lexicon words. Single characters of any script are dropped.
 */
export function queryTerms(input: string): string[] {
  const normalized = input.normalize("NFKC");
  const terms = new Set<string>();
  for (const term of latinTerms(normalized)) {
    if (term.length < 2 || QUESTION_WORDS.has(term) || SEARCH_STOP_WORDS.has(term) || SEARCH_STOP_WORDS.has(inflectionStem(term))) continue;
    terms.add(term);
    terms.add(inflectionStem(term));
  }
  for (const term of lexicalQueryTokens(normalized)) if (!QUESTION_WORDS.has(term)) terms.add(term);
  for (const term of lexiconTerms(normalized.toLowerCase())) if (!HAN_STOP_TOKENS.has(term)) terms.add(term);
  return [...terms].filter((term) => term.length >= 2).sort();
}
