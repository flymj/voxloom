import { chmodSync, closeSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { RuntimeSessionStore } from "../runtime/runtime-host.ts";
import type { RuntimeSessionRecord } from "../storage/registry.ts";
import { bestEffortFsync } from "../storage/sqlite-mode.ts";

/** Scopes of durable private sessions; the parent-generated key follows the prefix. Everything else stays in memory. */
export const DURABLE_SESSION_PREFIX = "executor:s:";

/**
 * Executor-local RuntimeSessionStore: no registry, no foreground epochs, no host capabilities.
 * Per-run scopes (`executor:<runRef>`) are memory only; scopes under DURABLE_SESSION_PREFIX are also written to
 * `file` (JSON, 0600, tmp + fsync + rename, so a crash leaves the old or the new table, never a torn one).
 * A missing or unreadable file starts empty: the next run then simply opens a fresh Runtime session.
 */
export class ExecutorSessionStore implements RuntimeSessionStore {
  readonly #sessions = new Map<string, RuntimeSessionRecord>();
  constructor(private readonly file: string | null = null) {
    if (file === null) return;
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as { sessions?: unknown };
      if (Array.isArray(data.sessions)) for (const r of data.sessions as RuntimeSessionRecord[]) {
        if (r && typeof r.sessionScopeId === "string" && r.sessionScopeId.startsWith(DURABLE_SESSION_PREFIX)) this.#sessions.set(r.sessionScopeId, r);
      }
    } catch { /* first start or damaged file */ }
  }
  #persist(scope: string): void {
    if (this.file === null || !scope.startsWith(DURABLE_SESSION_PREFIX)) return;
    const sessions = [...this.#sessions.values()].filter((r) => r.sessionScopeId.startsWith(DURABLE_SESSION_PREFIX));
    const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, `${JSON.stringify({ version: 1, sessions })}\n`); bestEffortFsync(fd); } finally { closeSync(fd); }
    try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
    renameSync(tmp, this.file);
  }
  /** Drops a per-run (memory only) scope once its run ended or its park was cancelled; durable scopes are never dropped here. */
  forgetEphemeral(scope: string): void { if (!scope.startsWith(DURABLE_SESSION_PREFIX)) this.#sessions.delete(scope); }
  getForegroundBindingEpoch(): number | null { return null; }
  getRuntimeSession(scope: string): RuntimeSessionRecord | null { return this.#sessions.get(scope) ?? null; }
  recordRuntimeSession(record: RuntimeSessionRecord): RuntimeSessionRecord {
    const existing = this.#sessions.get(record.sessionScopeId);
    if (existing) return existing;
    this.#sessions.set(record.sessionScopeId, { ...record });
    this.#persist(record.sessionScopeId);
    return record;
  }
  replaceRuntimeSession(record: RuntimeSessionRecord, expectedGeneration: number): RuntimeSessionRecord {
    const existing = this.#sessions.get(record.sessionScopeId);
    if (!existing || existing.generation !== expectedGeneration || record.generation !== expectedGeneration + 1) throw new Error("session_conflict");
    this.#sessions.set(record.sessionScopeId, { ...record });
    this.#persist(record.sessionScopeId);
    return record;
  }
  invalidateRuntimeSession(scope: string, now: number): void {
    const existing = this.#sessions.get(scope);
    if (existing && existing.invalidatedAt === null) { existing.invalidatedAt = now; this.#persist(scope); }
  }
}
