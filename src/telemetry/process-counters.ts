/** In-process monotonic counters for events that must be visible but never block the work (e.g. `trace.append_failed`). */
const counters = new Map<string, number>();
const key = (name: string, labels?: Record<string, string>): string =>
  labels === undefined ? name : `${name}{${Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(",")}}`;
export function bumpCounter(name: string, labels?: Record<string, string>): number {
  const k = key(name, labels);
  const next = (counters.get(k) ?? 0) + 1;
  counters.set(k, next);
  return next;
}
export function readCounter(name: string, labels?: Record<string, string>): number { return counters.get(key(name, labels)) ?? 0; }
/** Sum over every label set of one counter name. */
export function counterTotal(name: string): number {
  let total = 0;
  for (const [k, v] of counters) if (k === name || k.startsWith(`${name}{`)) total += v;
  return total;
}
export function counterSnapshot(): Record<string, number> { return Object.fromEntries(counters); }
export function resetCountersForTest(): void { counters.clear(); }
