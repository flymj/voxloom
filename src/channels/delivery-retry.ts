/** Capped backoff for durable channel delivery. The caller owns retry eligibility. */
export function deliveryRetryDelayMs(attemptCount: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, attemptCount - 1));
}
