/**
 * Public capability text of an Agent and the team-roster wording built on it (design 2026-10-10 §3). One rule for every
 * surface: first non-empty of intro, tagline, specialty; the private instructions are never consulted.
 */

export const CAPABILITY_MISSING_TEXT = "尚未填写能力说明";

export const ROSTER_PART_MAX_CODE_POINTS = 180;
export const ROSTER_SUMMARY_MAX_CODE_POINTS = 400;
export const AUTO_ROLE_NAME_MAX_CODE_POINTS = 60;

export interface PublicCapabilityProfile {
  intro?: string | null | undefined;
  tagline?: string | null | undefined;
  specialty?: string | null | undefined;
}

/** First non-empty of intro, tagline, specialty after trimming; "" when none (callers decide the missing text). */
export function publicCapabilitySummary(profile: PublicCapabilityProfile | null | undefined): string {
  if (profile === null || profile === undefined) return "";
  for (const value of [profile.intro, profile.tagline, profile.specialty]) {
    const text = typeof value === "string" ? value.trim() : "";
    if (text !== "") return text;
  }
  return "";
}

/** Cuts by code point so a surrogate pair is never split. */
function truncate(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

/** "能力：…；本队职责：…"; an empty brief (inherited) yields only the capability part. */
export function rosterSummary(input: { capability: string; brief: string }): string {
  const capability = truncate(input.capability.trim(), ROSTER_PART_MAX_CODE_POINTS) || CAPABILITY_MISSING_TEXT;
  const brief = truncate(input.brief.trim(), ROSTER_PART_MAX_CODE_POINTS);
  const text = brief === "" ? `能力：${capability}` : `能力：${capability}；本队职责：${brief}`;
  return truncate(text, ROSTER_SUMMARY_MAX_CODE_POINTS);
}

/** Role name for a freshly chosen member: the trimmed name, unique (case-insensitively) among `taken` via " 2", " 3", ... */
export function autoRoleName(name: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, value => value.toLowerCase()));
  const base = truncate(name.trim(), AUTO_ROLE_NAME_MAX_CODE_POINTS);
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const candidate = truncate(base, AUTO_ROLE_NAME_MAX_CODE_POINTS - suffix.length) + suffix;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
