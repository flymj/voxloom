/**
 * Public capability text of an Agent, the client twin of src/accounts/agent-capability.ts (the console bundle cannot import
 * server modules). Keep the rules identical: first non-empty of intro, tagline, specialty; role names are unique per team.
 */
export const CAPABILITY_MISSING_TEXT = "尚未填写能力说明";
export const AUTO_ROLE_NAME_MAX = 60;

export interface CapabilityProfile { intro?: string | null | undefined; tagline?: string | null | undefined; specialty?: string | null | undefined }

/** "" when the Agent has not described itself; callers decide what to show then. */
export function publicCapabilitySummary(profile: CapabilityProfile | null | undefined): string {
  if (!profile) return "";
  for (const value of [profile.intro, profile.tagline, profile.specialty]) {
    const text = typeof value === "string" ? value.trim() : "";
    if (text !== "") return text;
  }
  return "";
}
const truncate = (text: string, max: number): string => { const points = Array.from(text); return points.length <= max ? text : points.slice(0, max).join(""); };

/** Role name for a freshly chosen member: the trimmed name, unique (case-insensitively) among `taken` via " 2", " 3", ... */
export function autoRoleName(name: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, value => value.toLowerCase()));
  const base = truncate(name.trim(), AUTO_ROLE_NAME_MAX);
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const candidate = truncate(base, AUTO_ROLE_NAME_MAX - suffix.length) + suffix;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
