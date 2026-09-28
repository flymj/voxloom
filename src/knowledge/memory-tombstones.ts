import { createHash } from "node:crypto";

import { tokenize } from "./tokenizer.ts";

/**
 * Tombstones (plan 2.10.2 "墓碑"). Only digests and a hashed term signature
 * are stored, so a tombstone of a forgotten entry holds no recoverable text.
 */

export const TOMBSTONE_JACCARD_THRESHOLD = 0.8;

/** The only origins that may bypass near-match tombstones. Unknown origins are automatic. */
const HUMAN_ORIGINS = new Set(["explicit_distill", "explicit_remember", "operator"]);

export function isHumanOrigin(origin: string): boolean {
  return HUMAN_ORIGINS.has(origin);
}

export function normalizeMemoryText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

export function memoryDigest(value: string): string {
  return createHash("sha256").update(normalizeMemoryText(value), "utf8").digest("hex");
}

function termHash(term: string): string {
  return createHash("sha256").update(term, "utf8").digest("hex").slice(0, 16);
}

/** Hashed, sorted term set of an entry; comparable without keeping the terms. */
export function termsSignature(text: string): string {
  return JSON.stringify([...new Set(tokenize(text).map(termHash))].sort());
}

export function jaccard(leftSignature: string, rightSignature: string): number {
  const left = new Set(JSON.parse(leftSignature) as string[]);
  const right = new Set(JSON.parse(rightSignature) as string[]);
  if (left.size === 0 && right.size === 0) return 1;
  let shared = 0;
  for (const value of left) if (right.has(value)) shared += 1;
  return shared / (left.size + right.size - shared);
}

export interface TombstoneKey {
  contentDigest: string;
  titleDigest: string;
  termsSignature: string;
}

export function tombstoneKey(title: string, content: string): TombstoneKey {
  return {
    contentDigest: memoryDigest(content),
    titleDigest: memoryDigest(title),
    termsSignature: termsSignature(`${title}\n${content}`),
  };
}

export type TombstoneMatch = "exact" | "near" | null;

/** Pure matcher used by the lifecycle service and directly by tests (B1-b fixture). */
export function matchTombstone(
  candidate: TombstoneKey,
  tombstone: TombstoneKey,
): TombstoneMatch {
  if (candidate.contentDigest === tombstone.contentDigest) return "exact";
  if (candidate.titleDigest === tombstone.titleDigest) return "near";
  if (jaccard(candidate.termsSignature, tombstone.termsSignature) >= TOMBSTONE_JACCARD_THRESHOLD) return "near";
  return null;
}
