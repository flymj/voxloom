/**
 * M3 (plan 2.10.2 "Dream 转写携带宿主生成的句柄"): a compliant model cites the
 * host's m1..mN handles. Ledger, cursor and scheduler tests are not about
 * source validation, so entries that omit source_handles cite every line of
 * the segment. Validation itself is tested in tests/memory-m3-*.test.ts.
 */
export function citeAllHandles(resultText: string, message: string): string {
  let parsed: { entries?: Array<Record<string, unknown>> };
  try { parsed = JSON.parse(resultText) as typeof parsed; } catch { return resultText; }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.entries)) return resultText;
  const handles = [...message.matchAll(/^(m\d+) /gmu)].map(match => match[1]!);
  return JSON.stringify({
    ...parsed,
    entries: parsed.entries.map(entry => entry["source_handles"] === undefined ? { ...entry, source_handles: handles } : entry),
  });
}
