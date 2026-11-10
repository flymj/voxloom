import type { FactType } from "./memory-lifecycle.ts";
import type { MemoryKind } from "./memory-policy.ts";

/**
 * Normalisation shared by every writer of personal atomic facts (the per-turn fact extractor and the personal Dream): the
 * fact_type vocabulary, the statement limit, `valid_until` parsing and the default confidence. Kept free of lifecycle/policy
 * runtime imports so both can use it.
 */

export const FACT_TYPES: readonly FactType[] = ["fact", "preference", "procedure", "episode", "decision"];
/** A claimed type outside the vocabulary (or missing) is stored as this rather than dropped. */
export const DEFAULT_FACT_TYPE: FactType = "fact";
export const DEFAULT_FACT_CONFIDENCE = 0.6;
export const STATEMENT_LIMIT = 200;

export const KIND_OF_FACT_TYPE: Record<FactType, MemoryKind> = {
  preference: "preference", decision: "decision", fact: "solution", procedure: "solution", episode: "solution",
};

export function factTypeOf(value: unknown): FactType {
  return typeof value === "string" && (FACT_TYPES as readonly string[]).includes(value.trim()) ? value.trim() as FactType : DEFAULT_FACT_TYPE;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;

/**
 * Epoch milliseconds, stored in `valid_until` and compared as `validUntil <= now` (expired) everywhere. A date-only value
 * ("2026-12-01") is valid through the end of that day in server local time; any other string goes through Date.parse.
 */
export function parseValidUntil(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  let ms: number;
  if (typeof value === "number") ms = value;
  else {
    const dateOnly = DATE_ONLY.exec(value.trim());
    ms = dateOnly === null ? Date.parse(value)
      : new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 23, 59, 59, 999).getTime();
    // Date rolls "2026-02-31" over to March; such a value is not a date.
    if (dateOnly !== null && new Date(ms).getMonth() !== Number(dateOnly[2]) - 1) return undefined;
  }
  return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : undefined;
}

/** `valid_until` is in the past: the row is no longer a current fact (kept for the owner, never injected). */
export function isPastValidity(entry: { validUntil: number | null }, now: number): boolean {
  return entry.validUntil !== null && entry.validUntil <= now;
}

export interface AtomicFactFields {
  factType: FactType;
  subject?: string;
  validUntil?: number;
  confidence: number;
}

/** Claimed (model) fields to stored fields; never throws, never drops the entry. */
export function normalizeFactFields(claim: { fact_type?: unknown; subject?: unknown; valid_until?: unknown; confidence?: unknown }): AtomicFactFields {
  const subject = typeof claim.subject === "string" ? claim.subject.normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, 80) : "";
  const validUntil = typeof claim.valid_until === "number" || typeof claim.valid_until === "string" ? parseValidUntil(claim.valid_until) : undefined;
  const confidence = typeof claim.confidence === "number" && claim.confidence >= 0 && claim.confidence <= 1 ? claim.confidence : DEFAULT_FACT_CONFIDENCE;
  return {
    factType: factTypeOf(claim.fact_type),
    ...(subject === "" ? {} : { subject }),
    ...(validUntil === undefined ? {} : { validUntil }),
    confidence,
  };
}
