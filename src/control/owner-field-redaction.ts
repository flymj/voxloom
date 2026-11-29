/** Replaces every occurrence of each supplied value in `text` (executor errors can echo what they were given). */
export function scrubOwnerFields(text: string, values: Readonly<Record<string, string>> | undefined): string {
  let out = text;
  for (const value of Object.values(values ?? {})) {
    if (value.length === 0) continue;
    out = out.split(value).join("[redacted]");
    const trimmed = value.trim();
    if (trimmed !== "" && trimmed !== value) out = out.split(trimmed).join("[redacted]");
  }
  return out;
}
