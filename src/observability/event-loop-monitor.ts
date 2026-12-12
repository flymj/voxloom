import { log } from "./logger.ts";

export interface EventLoopMonitorOptions {
  component: string;
  /** Sampling period in ms (default 1000). */
  intervalMs?: number;
  /** Warn when observed event-loop stall meets or exceeds this threshold in ms (default 2000). */
  warnThresholdMs?: number;
  /** Optional custom warning sink (tests). */
  onLag?: (lagMs: number, thresholdMs: number) => void;
}

/**
 * Lightweight unref'd timer that detects main-thread synchronous stalls (e.g. heavy SQLite scans or
 * CPU loops) and records structured warnings in the process log.
 */
export function startEventLoopMonitor(options: EventLoopMonitorOptions): () => void {
  const intervalMs = Math.max(50, options.intervalMs ?? 1_000);
  const thresholdMs = Math.max(intervalMs, options.warnThresholdMs ?? 2_000);
  let expected = Date.now() + intervalMs;
  const timer = setInterval(() => {
    const now = Date.now();
    const lagMs = Math.max(0, now - expected);
    expected = now + intervalMs;
    if (lagMs >= thresholdMs) {
      if (options.onLag !== undefined) {
        try { options.onLag(lagMs, thresholdMs); } catch { /* observer failure never throws */ }
      } else {
        log("warn", options.component, "event_loop_lag", { lagMs, thresholdMs });
      }
    }
  }, intervalMs);
  timer.unref?.();
  return () => { clearInterval(timer); };
}
