/**
 * Local trace files: one JSON Lines file per run, in one of two layouts (directories 0700, files 0600):
 * personal tasks `<data root>/traces/personal/<userId>/<taskId>.jsonl`, and installation (group) runs
 * `<data root>/traces/installations/<installationId>/<correlationId>.jsonl`. Both go through {@link TraceOwner}.
 *
 * One step per line, in the order the parent recorded it; `seq` starts at 1 and never repeats. The file is plain text
 * on purpose: `tail -f`, `grep` and `jq` work on it, and `voxloom personal trace` prints it. The console and serve
 * processes write; readers (the HTTP route, the CLI) never create or change anything.
 *
 * Bounded: a trace stops growing at {@link TRACE_STORE_LIMITS} (one final `trace.truncated` step says so), and files
 * older than the retention window are removed when a store is opened.
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, statfsSync, statSync, unlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { bumpCounter } from "../telemetry/process-counters.ts";
import { boundTraceStep, traceStepSchema, type TraceMasks, type TraceStep, type TraceStepInput } from "./run-trace.ts";

export const TRACE_STORE_LIMITS = Object.freeze({
  maxSteps: 5_000,
  maxBytes: 8 * 1024 * 1024,
  retentionMs: 30 * 86_400_000,
  /** Newest files kept per user regardless of age; more than this are removed oldest first. */
  maxFilesPerUser: 500,
  totalBytes: 1024 ** 3,
  pageMax: 1_000,
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export function personalTraceDir(root: string): string { return join(root, "traces", "personal"); }
export function installationTraceDir(root: string): string { return join(root, "traces", "installations"); }

/** Where one trace file lives: a user's task (`fileId` is the task UUID) or an installation's run (`fileId` is the correlation id). */
export interface TraceOwner { ownerKind: "user" | "installation"; ownerId: string; fileId: string }
export interface TraceAppendOptions { /** Written on every line as `correlation_id` (file-level join key; readers never return it). */ correlationId?: string | undefined }
export interface TraceOwnerFileInfo { ownerKind: TraceOwner["ownerKind"]; ownerId: string; fileId: string; path: string; bytes: number; updatedAt: number }

/** `trace.append_failed` is rate-limited to one stderr line per file per minute. */
const FAILURE_LOG_INTERVAL_MS = 60_000;
const failureLoggedAt = new Map<string, number>();
function noteAppendFailure(owner: TraceOwner | null, fallback: string, error: unknown, now = Date.now()): void {
  const message = error instanceof Error ? error.message : String(error);
  const reason = /database is locked|SQLITE_BUSY/i.test(message) ? "lock_busy" : message === "trace_id_invalid" ? "id_invalid"
    : typeof (error as NodeJS.ErrnoException)?.code === "string" ? String((error as NodeJS.ErrnoException).code).toLowerCase() : "append_error";
  const file = owner === null ? fallback : `${owner.ownerKind}/${owner.ownerId}/${owner.fileId}`;
  bumpCounter("trace.append_failed", { reason });
  const last = failureLoggedAt.get(file);
  if (last !== undefined && now - last < FAILURE_LOG_INTERVAL_MS) return;
  failureLoggedAt.set(file, now);
  if (failureLoggedAt.size > 1_024) failureLoggedAt.delete(failureLoggedAt.keys().next().value!);
  try { process.stderr.write(`${JSON.stringify({ kind: "trace.append_failed", owner: owner === null ? null : `${owner.ownerKind}/${owner.ownerId}`, file, reason })}\n`); } catch { /* stderr is best effort too */ }
}

export interface TracePage {
  steps: TraceStep[];
  /** Pass as `after` to read the next page. */
  nextAfter: number;
  hasMore: boolean;
  /** Steps recorded so far. */
  total: number;
}
export interface TraceFileInfo { userId: string; taskId: string; path: string; bytes: number; updatedAt: number }
interface Cursor { seq: number; bytes: number; closed: boolean }

function parseLines(text: string): TraceStep[] {
  const steps: TraceStep[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const { time: _time, correlation_id: _correlation, ...rest } = JSON.parse(line) as Record<string, unknown>;
      const parsed = traceStepSchema.safeParse(rest);
      // A torn or foreign line is skipped, never repaired: the file is evidence.
      if (parsed.success) steps.push(parsed.data);
    } catch { /* skip */ }
  }
  return steps;
}

export class PersonalTraceStore {
  readonly #root: string;
  readonly #dir: string;
  readonly #masks: TraceMasks;
  readonly #cursors = new Map<string, Cursor>();
  readonly #limits: { maxSteps: number; maxBytes: number };
  #nextSweep = Infinity;
  #nextSpaceCheck = 0;
  #paused = false;

  #spaceLow(): boolean {
    const now = Date.now();
    if (now >= this.#nextSpaceCheck) {
      this.#nextSpaceCheck = now + 10_000;
      try {
        const { blocks, bavail } = statfsSync(this.#root);
        this.#paused = blocks > 0 && bavail < blocks * 0.05;
      } catch { this.#paused = false; }
    }
    return this.#paused;
  }
  constructor(root: string, options: { masks?: TraceMasks; maxSteps?: number; maxBytes?: number; readonly?: boolean } = {}) {
    this.#root = root;
    this.#dir = personalTraceDir(root);
    this.#masks = options.masks ?? [];
    this.#limits = { maxSteps: options.maxSteps ?? TRACE_STORE_LIMITS.maxSteps, maxBytes: options.maxBytes ?? TRACE_STORE_LIMITS.maxBytes };
    if (options.readonly !== true) this.#sweep();
  }

  #sweep(): void {
    this.#nextSweep = Date.now() + 3_600_000;
    try { this.prune(); } catch { /* housekeeping never blocks a run */ }
  }

  /** The trace file of one task. Throws on ids that are not canonical UUIDs (they become path segments). */
  file(userId: string, taskId: string): string { return this.ownerFile({ ownerKind: "user", ownerId: userId, fileId: taskId }); }

  /** The layout directory of an owner kind. */
  #layoutDir(kind: TraceOwner["ownerKind"]): string { return kind === "user" ? this.#dir : installationTraceDir(this.#root); }

  /** The trace file of any owner. Throws `trace_id_invalid` on ids that cannot be safe path segments. */
  ownerFile(owner: TraceOwner): string {
    const valid = owner.ownerKind === "user" ? UUID.test(owner.ownerId) && UUID.test(owner.fileId) : owner.ownerKind === "installation" && SAFE_ID.test(owner.ownerId) && SAFE_ID.test(owner.fileId);
    if (!valid) throw new Error("trace_id_invalid");
    return join(this.#layoutDir(owner.ownerKind), owner.ownerId, `${owner.fileId}.jsonl`);
  }

  #cursor(path: string): Cursor {
    let cursor = this.#cursors.get(path);
    if (cursor === undefined) {
      cursor = { seq: 0, bytes: 0, closed: false };
      try {
        const text = readFileSync(path, "utf8");
        const steps = parseLines(text);
        cursor.seq = steps.at(-1)?.seq ?? 0;
        cursor.bytes = Buffer.byteLength(text, "utf8");
        cursor.closed = steps.at(-1)?.kind === "trace.truncated";
      } catch { /* no file yet */ }
      this.#cursors.set(path, cursor);
      if (this.#cursors.size > 512) this.#cursors.delete(this.#cursors.keys().next().value!);
    }
    return cursor;
  }

  /** Appends steps to a personal task's trace (see {@link appendTo}). */
  append(userId: string, taskId: string, steps: readonly TraceStepInput[], options: TraceAppendOptions = {}): void {
    this.appendTo({ ownerKind: "user", ownerId: userId, fileId: taskId }, steps, options);
  }

  /**
   * Appends steps in order to any owner's trace. Best effort by contract: tracing must never fail or slow the work it
   * describes. A failure is never thrown; it is counted (`trace.append_failed`) and logged once a minute per file.
   */
  appendTo(owner: TraceOwner, steps: readonly TraceStepInput[], options: TraceAppendOptions = {}): void {
    if (Date.now() >= this.#nextSweep) this.#sweep();
    if (this.#spaceLow()) return;
    let guard: Database | null = null;
    try {
      const path = this.ownerFile(owner);
      const layout = this.#layoutDir(owner.ownerKind);
      const correlationId = options.correlationId;
      mkdirSync(layout, { recursive: true, mode: 0o700 });
      // SQLite owns the cross-process lock and releases it even if a writer crashes. No task data is stored here.
      guard = new Database(join(layout, ".append-lock.sqlite"), { create: true });
      chmodSync(join(layout, ".append-lock.sqlite"), 0o600);
      guard.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
      // Another live store may have appended since this instance last wrote; refresh under the lock.
      this.#cursors.delete(path);
      const cursor = this.#cursor(path);
      if (cursor.closed) return;
      let lines = "";
      const line = (step: TraceStepInput) => {
        cursor.seq += 1;
        const { at, origin, kind, level, title, detail, runtimeSequence } = step;
        // `time` is for people reading the file; readers ignore it.
        const text = `${JSON.stringify({ seq: cursor.seq, at, time: new Date(at).toISOString(), ...(correlationId === undefined ? {} : { correlation_id: correlationId }), origin, kind, level, title,
          ...(detail === undefined ? {} : { detail }), ...(runtimeSequence === undefined ? {} : { runtimeSequence }) })}\n`;
        lines += text; cursor.bytes += Buffer.byteLength(text, "utf8");
      };
      for (const raw of steps) {
        const step = boundTraceStep(raw, this.#masks);
        if (step === null) continue;
        if (cursor.seq + 1 >= this.#limits.maxSteps || cursor.bytes >= this.#limits.maxBytes) {
          line({ at: Date.now(), origin: "host", kind: "trace.truncated", level: "warn", title: "轨迹已达上限，后续步骤不再记录" });
          cursor.closed = true;
          break;
        }
        line(step);
      }
      if (lines === "") return;
      mkdirSync(join(layout, owner.ownerId), { recursive: true, mode: 0o700 });
      appendFileSync(path, lines, { encoding: "utf8", mode: 0o600 });
    } catch (error) { noteAppendFailure(owner, `${owner.ownerKind}/${owner.ownerId}/${owner.fileId}`, error); }
    finally {
      try { guard?.exec("ROLLBACK"); } catch { /* the lock was not acquired */ }
      try { guard?.close(); } catch { /* best effort */ }
    }
  }

  /** Steps with `seq > after`, oldest first. A task without a trace file reads as empty. */
  read(userId: string, taskId: string, options: { after?: number; limit?: number } = {}): TracePage {
    return this.readFrom({ ownerKind: "user", ownerId: userId, fileId: taskId }, options);
  }
  readFrom(owner: TraceOwner, options: { after?: number; limit?: number } = {}): TracePage {
    const after = Number.isSafeInteger(options.after) && options.after! > 0 ? options.after! : 0;
    const limit = Math.min(TRACE_STORE_LIMITS.pageMax, Number.isSafeInteger(options.limit) && options.limit! > 0 ? options.limit! : 200);
    let all: TraceStep[] = [];
    try { all = parseLines(readFileSync(this.ownerFile(owner), "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const rest = all.filter(step => step.seq > after);
    const steps = rest.slice(0, limit);
    return { steps, nextAfter: steps.at(-1)?.seq ?? after, hasMore: rest.length > steps.length, total: all.length };
  }

  /** Trace files of one layout, newest first. `ownerId` narrows to one user or installation. */
  listOwners(kind: TraceOwner["ownerKind"], ownerId?: string): TraceOwnerFileInfo[] {
    const valid = (id: string) => kind === "user" ? UUID.test(id) : SAFE_ID.test(id);
    if (ownerId !== undefined && !valid(ownerId)) throw new Error("trace_id_invalid");
    const dir = this.#layoutDir(kind);
    const files: TraceOwnerFileInfo[] = [];
    let owners: string[];
    try { owners = ownerId === undefined ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && valid(e.name)).map(e => e.name) : [ownerId]; } catch { return []; }
    for (const owner of owners) {
      let names: string[];
      try { names = readdirSync(join(dir, owner)); } catch { continue; }
      for (const name of names) {
        const fileId = name.endsWith(".jsonl") ? name.slice(0, -6) : "";
        if (!valid(fileId)) continue;
        const path = join(dir, owner, name);
        try { const stat = statSync(path); if (stat.isFile()) files.push({ ownerKind: kind, ownerId: owner, fileId, path, bytes: stat.size, updatedAt: Math.round(stat.mtimeMs) }); } catch { /* raced with a prune */ }
      }
    }
    return files.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Personal trace files, newest first. `userId` narrows to one user. */
  list(userId?: string): TraceFileInfo[] {
    return this.listOwners("user", userId).map(f => ({ userId: f.ownerId, taskId: f.fileId, path: f.path, bytes: f.bytes, updatedAt: f.updatedAt }));
  }

  /** Removes files past the retention window and, per owner, everything beyond the newest {@link TRACE_STORE_LIMITS.maxFilesPerUser}. */
  prune(now = Date.now(), budget: number = TRACE_STORE_LIMITS.totalBytes): number {
    let removed = 0;
    const retained: TraceOwnerFileInfo[] = [];
    for (const kind of ["user", "installation"] as const) {
      const perOwner = new Map<string, number>();
      try { chmodSync(this.#layoutDir(kind), 0o700); } catch { /* not created yet */ }
      for (const file of this.listOwners(kind)) {
        const kept = perOwner.get(file.ownerId) ?? 0;
        if (now - file.updatedAt > TRACE_STORE_LIMITS.retentionMs || kept >= TRACE_STORE_LIMITS.maxFilesPerUser) {
          try { unlinkSync(file.path); this.#cursors.delete(file.path); removed += 1; } catch { /* best effort */ }
        } else {
          perOwner.set(file.ownerId, kept + 1);
          retained.push(file);
        }
      }
    }
    let bytes = retained.reduce((sum, file) => sum + file.bytes, 0);
    if (bytes > budget) {
      for (const file of retained.sort((a, b) => a.updatedAt - b.updatedAt)) {
        if (bytes <= budget) break;
        try {
          const current = statSync(file.path);
          if (Math.round(current.mtimeMs) !== file.updatedAt || current.size !== file.bytes) continue;
          unlinkSync(file.path);
          this.#cursors.delete(file.path);
          bytes -= file.bytes;
          removed++;
        } catch { /* raced with another store */ }
      }
    }
    return removed;
  }
}
