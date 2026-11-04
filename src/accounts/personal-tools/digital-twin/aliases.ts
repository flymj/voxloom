const ALIAS_PATTERN = /^[\p{L}\p{N}_-]{1,32}$/u;

/** Configured trigger names are data, never regular expressions or recipient evidence. */
export function normalizeTwinAliases(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 8) throw new Error("twin_alias_invalid");
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") throw new Error("twin_alias_invalid");
    const name = item.normalize("NFC");
    if (!ALIAS_PATTERN.test(name)) throw new Error("twin_alias_invalid");
    out.add(name.toLowerCase());
  }
  return [...out];
}

/** Match only whole authored tokens; ignore addresses and URL-like segments. */
export function matchesTwinAlias(text: string, aliases: readonly string[]): boolean {
  if (!aliases.length || typeof text !== "string") return false;
  for (const segmentMatch of text.matchAll(/\S+/gu)) {
    const segment = segmentMatch[0].normalize("NFC").toLowerCase();
    if (/(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/|www\./iu.test(segment)) continue;
    const pathLike = segment.includes("/");
    for (let at = segment.indexOf("@"); at !== -1; at = segment.indexOf("@", at + 1)) {
      const before = at ? segment[at - 1]! : "";
      if ((before === "#" && pathLike) || (before && /[A-Za-z0-9_@./:+%?=&-]/u.test(before))) continue;
      for (const alias of aliases) {
        if (!segment.startsWith(alias, at + 1)) continue;
        const end = at + 1 + alias.length;
        const after = end < segment.length ? segment[end]! : "";
        if (after && (/[A-Za-z0-9_@/+-]/u.test(after) || (after === "." && end + 1 < segment.length && /[A-Za-z0-9]/u.test(segment[end + 1]!)))) continue;
        return true;
      }
    }
  }
  return false;
}
