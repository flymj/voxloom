/**
 * Minimal structured logger: one JSON line per event on stderr, `{at, level, component, correlation_id?, msg, ...fields}`.
 * The threshold comes from `VOXLOOM_LOG_LEVEL` (debug | info | warn | error, default info). Every line passes the console
 * redaction vocabulary before it is written, so a field can never put a credential on stderr.
 *
 * `installProcessLogMirror` (process-log.ts) registers a sink here, which is how the same lines reach `logs/voxloom.log`.
 */
import { redactWithConsoleSecrets } from "../secrets/credential-store.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord { at: string; level: LogLevel; component: string; correlation_id?: string; msg: string; [field: string]: unknown }
export type LogSink = (line: string, record: LogRecord) => void;

const sinks = new Set<LogSink>();
let writer: (line: string) => void = line => { try { process.stderr.write(line); } catch { /* stderr is best effort */ } };
const lastAt = new Map<string, number>();

export function logThreshold(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const value = env.VOXLOOM_LOG_LEVEL?.trim().toLowerCase();
  return value === "debug" || value === "info" || value === "warn" || value === "error" ? value : "info";
}

/** Registers an extra consumer of every emitted line (the file mirror). Returns the unregister function. */
export function addLogSink(sink: LogSink): () => void { sinks.add(sink); return () => { sinks.delete(sink); }; }

/** Test seam: replaces the stderr writer; returns a restore function. */
export function setLogWriterForTest(next: (line: string) => void): () => void {
  const previous = writer; writer = next;
  return () => { writer = previous; };
}
export function resetLoggerForTest(): void { lastAt.clear(); sinks.clear(); }

export function logEnabled(level: LogLevel): boolean { return ORDER[level] >= ORDER[logThreshold()]; }

export function log(level: LogLevel, component: string, msg: string, fields: Record<string, unknown> = {}): void {
  if (!logEnabled(level)) return;
  try {
    // Redact values before serializing: redacting the finished JSON text could cut through its quoting.
    const clean = (value: unknown): unknown => typeof value === "string" ? redactWithConsoleSecrets(value)
      : Array.isArray(value) ? value.map(clean)
      : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)])) : value;
    const { correlation_id: correlation, ...rest } = clean(fields) as Record<string, unknown>;
    const record: LogRecord = {
      at: new Date().toISOString(), level, component,
      ...(typeof correlation === "string" && correlation !== "" ? { correlation_id: correlation } : {}),
      msg: redactWithConsoleSecrets(msg), ...rest,
    };
    let line: string;
    try { line = JSON.stringify(record); }
    catch { line = JSON.stringify({ at: record.at, level, component, msg: record.msg, fields_unserializable: true }); }
    line = `${line}\n`;
    writer(line);
    for (const sink of sinks) { try { sink(line, record); } catch { /* a sink never breaks the caller */ } }
  } catch { /* logging never throws */ }
}

/**
 * True at most once per `perMs` for one key. Use it instead of a one-shot `warned` flag: a failure that keeps repeating stays
 * visible (at the chosen rate) without flooding.
 */
export function rateLimited(key: string, perMs: number, now: number = Date.now()): boolean {
  const last = lastAt.get(key);
  if (last !== undefined && now - last < perMs) return false;
  lastAt.set(key, now);
  if (lastAt.size > 1_024) lastAt.delete(lastAt.keys().next().value as string);
  return true;
}
