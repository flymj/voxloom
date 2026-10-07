/**
 * Local trace files for personal tasks: one JSON Lines file per task under
 * `<data root>/traces/personal/<userId>/<taskId>.jsonl` (directories 0700, files 0600).
 *
 * One step per line, in the order the parent recorded it; `seq` starts at 1 and never repeats. The file is plain text
 * on purpose: `tail -f`, `grep` and `jq` work on it, and `voxloom personal trace` prints it. The console and serve
 * processes write; readers (the HTTP route, the CLI) never create or change anything.
 *
 * Bounded: a trace stops growing at {@link TRACE_STORE_LIMITS} (one final `trace.truncated` step says so), and files
 * older than the retention window are removed when a store is opened.
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { boundTraceStep, traceStepSchema, type TraceMasks, type TraceStep, type TraceStepInput } from "./run-trace.ts";

export const TRACE_STORE_LIMITS = Object.freeze({
  maxSteps: 5_000,
  maxBytes: 8 * 1024 * 1024,
  retentionMs: 30 * 86_400_000,
  /** Newest files kept per user regardless of age; more than this are removed oldest first. */
  maxFilesPerUser: 500,
  pageMax: 1_000,
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function personalTraceDir(root: string): string { return join(root, "traces", "personal"); }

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
      const { time: _time, ...rest } = JSON.parse(line) as Record<string, unknown>;
      const parsed = traceStepSchema.safeParse(rest);
      // A torn or foreign line is skipped, never repaired: the file is evidence.
      if (parsed.success) steps.push(parsed.data);
    } catch { /* skip */ }
  }
  return steps;
}

export class PersonalTraceStore {
  readonly #dir: string;
  readonly #masks: TraceMasks;
  readonly #cursors = new Map<string, Cursor>();
  readonly #limits: { maxSteps: number; maxBytes: number };
  constructor(root: string, options: { masks?: TraceMasks; maxSteps?: number; maxBytes?: number; readonly?: boolean } = {}) {
    this.#dir = personalTraceDir(root);
    this.#masks = options.masks ?? [];
    this.#limits = { maxSteps: options.maxSteps ?? TRACE_STORE_LIMITS.maxSteps, maxBytes: options.maxBytes ?? TRACE_STORE_LIMITS.maxBytes };
    if (options.readonly !== true) { try { this.prune(); } catch { /* housekeeping never blocks a start */ } }
  }

  /** The trace file of one task. Throws on ids that are not canonical UUIDs (they become path segments). */
  file(userId: string, taskId: string): string {
    if (!UUID.test(userId) || !UUID.test(taskId)) throw new Error("trace_id_invalid");
    return join(this.#dir, userId, `${taskId}.jsonl`);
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

  /** Appends steps in order. Best effort by contract: tracing must never fail or slow the work it describes. */
  append(userId: string, taskId: string, steps: readonly TraceStepInput[]): void {
    let guard: Database | null = null;
    try {
      const path = this.file(userId, taskId);
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      // SQLite owns the cross-process lock and releases it even if a writer crashes. No task data is stored here.
      guard = new Database(join(this.#dir, ".append-lock.sqlite"), { create: true });
      chmodSync(join(this.#dir, ".append-lock.sqlite"), 0o600);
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
        const text = `${JSON.stringify({ seq: cursor.seq, at, time: new Date(at).toISOString(), origin, kind, level, title,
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
      mkdirSync(join(this.#dir, userId), { recursive: true, mode: 0o700 });
      appendFileSync(path, lines, { encoding: "utf8", mode: 0o600 });
    } catch { /* see the contract above */ }
    finally {
      try { guard?.exec("ROLLBACK"); } catch { /* the lock was not acquired */ }
      try { guard?.close(); } catch { /* best effort */ }
    }
  }

  /** Steps with `seq > after`, oldest first. A task without a trace file reads as empty. */
  read(userId: string, taskId: string, options: { after?: number; limit?: number } = {}): TracePage {
    const after = Number.isSafeInteger(options.after) && options.after! > 0 ? options.after! : 0;
    const limit = Math.min(TRACE_STORE_LIMITS.pageMax, Number.isSafeInteger(options.limit) && options.limit! > 0 ? options.limit! : 200);
    let all: TraceStep[] = [];
    try { all = parseLines(readFileSync(this.file(userId, taskId), "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const rest = all.filter(step => step.seq > after);
    const steps = rest.slice(0, limit);
    return { steps, nextAfter: steps.at(-1)?.seq ?? after, hasMore: rest.length > steps.length, total: all.length };
  }

  /** Trace files, newest first. `userId` narrows to one user. */
  list(userId?: string): TraceFileInfo[] {
    if (userId !== undefined && !UUID.test(userId)) throw new Error("trace_id_invalid");
    const files: TraceFileInfo[] = [];
    let users: string[];
    try { users = userId === undefined ? readdirSync(this.#dir).filter(name => UUID.test(name)) : [userId]; } catch { return []; }
    for (const user of users) {
      let names: string[];
      try { names = readdirSync(join(this.#dir, user)); } catch { continue; }
      for (const name of names) {
        const taskId = name.endsWith(".jsonl") ? name.slice(0, -6) : "";
        if (!UUID.test(taskId)) continue;
        const path = join(this.#dir, user, name);
        try { const stat = statSync(path); if (stat.isFile()) files.push({ userId: user, taskId, path, bytes: stat.size, updatedAt: Math.round(stat.mtimeMs) }); } catch { /* raced with a prune */ }
      }
    }
    return files.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Removes files past the retention window and, per user, everything beyond the newest {@link TRACE_STORE_LIMITS.maxFilesPerUser}. */
  prune(now = Date.now()): number {
    let removed = 0;
    const perUser = new Map<string, number>();
    try { chmodSync(this.#dir, 0o700); } catch { /* not created yet */ }
    for (const file of this.list()) {
      const kept = perUser.get(file.userId) ?? 0;
      if (now - file.updatedAt > TRACE_STORE_LIMITS.retentionMs || kept >= TRACE_STORE_LIMITS.maxFilesPerUser) {
        try { unlinkSync(file.path); this.#cursors.delete(file.path); removed += 1; } catch { /* best effort */ }
      } else perUser.set(file.userId, kept + 1);
    }
    return removed;
  }
}
