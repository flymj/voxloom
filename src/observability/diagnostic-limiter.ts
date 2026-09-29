/** One hour: a permanent condition may repeat, an unrotated log may not. */
const DIAGNOSTIC_WINDOW_MS = 60 * 60 * 1000;

/**
 * Bounds permanent-condition diagnostics: each code is released once, then at
 * most once per window. Callers pass a fixed code from their own allowlist, so
 * the map cannot grow with retained history or with per-request detail.
 */
export function createDiagnosticLimiter(windowMs: number = DIAGNOSTIC_WINDOW_MS): (code: string) => boolean {
  const seen = new Map<string, number>();
  return (code: string): boolean => {
    const now = Date.now(), previous = seen.get(code);
    // A negative delta means the clock stepped backwards (NTP, VM resume) or a
    // caller mocked a future release. Treat it as elapsed rather than freezing
    // this code for the size of the jump.
    if (previous !== undefined && now - previous >= 0 && now - previous < windowMs) return false;
    seen.set(code, now);
    return true;
  };
}
