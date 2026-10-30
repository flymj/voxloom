/** Configured trigger names are data, never regular expressions or recipient evidence. */
export function normalizeTwinAliases(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 8 || value.some(item => typeof item !== "string" || !/^[A-Za-z0-9_-]{1,32}$/u.test(item))) throw new Error("twin_alias_invalid");
  return [...new Set((value as string[]).map(item => item.toLowerCase()))];
}

/** Match only complete text tokens; ignore addresses and URL-like segments. */
export function matchesTwinAlias(text: string, aliases: readonly string[]): boolean {
  if (!aliases.length || typeof text !== "string") return false;
  const wanted = new Set(aliases);
  for (const match of text.matchAll(/@[A-Za-z0-9_-]+/gu)) {
    const start = match.index!, end = start + match[0].length;
    const segment = text.slice(0, start).split(/\s/u).at(-1) ?? "";
    if (/(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/iu.test(segment)) continue;
    const before = start ? text[start - 1]! : "", after = end < text.length ? text[end]! : "";
    if (before && /[A-Za-z0-9_@./:+%?=&-]/u.test(before)) continue;
    if (after && (/[A-Za-z0-9_@/+-]/u.test(after) || (after === "." && end + 1 < text.length && /[A-Za-z0-9]/u.test(text[end + 1]!)))) continue;
    if (wanted.has(match[0].slice(1).toLowerCase())) return true;
  }
  return false;
}
