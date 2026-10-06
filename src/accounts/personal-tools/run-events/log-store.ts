import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { LoggedEvent, SourceIdentity, UserRunEvent } from "./model.ts";

export const RUN_EVENT_RETENTION_DAYS = 30;
export const RUN_EVENT_MAX_TASKS_PER_USER = 500;

export class RunEventLogWriteError extends Error {
  readonly code: string | null;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "RunEventLogWriteError";
    this.code = code ?? null;
  }
}

export interface AppendItem { source: SourceIdentity; event: UserRunEvent }
export interface ReadPage { events: LoggedEvent[]; next: number | null; expired: boolean }
interface TaskMeta { userId: string; createdAt: number; updatedAt: number; terminalAt: number | null }

export class RunEventLog {
  private readonly base: string;
  private readonly now: () => number;
  private readonly seqs = new Map<string, number>();

  constructor(root: string, options?: { now?: () => number }) {
    this.base = join(root, "run-events");
    this.now = options?.now ?? (() => Date.now());
  }

  appendBatch(taskId: string, userId: string, terminal: boolean, batch: AppendItem[]): LoggedEvent[] {
    const dir = join(this.base, userId);
    const jsonl = join(dir, `${taskId}.jsonl`);
    const metaPath = join(dir, `${taskId}.meta.json`);
    const at = this.now();
    const prior = this.readMeta(metaPath);
    if (prior !== null && prior.terminalAt !== null && !batch.some(item => item.event.kind === "terminal")) {
      throw new RunEventLogWriteError(`appendBatch post_terminal_append for task ${taskId}`, "post_terminal_append");
    }
    let seq = this.seqs.get(taskId) ?? this.maxSeq(jsonl) + 1;
    const written: LoggedEvent[] = [];
    const lines: string[] = [];
    for (const item of batch) {
      const logged: LoggedEvent = { readSeq: seq, source: item.source, event: item.event, at };
      seq += 1;
      written.push(logged);
      lines.push(JSON.stringify(logged));
    }
    try {
      mkdirSync(dir, { recursive: true });
      if (lines.length > 0) {
        const fd = openSync(jsonl, "a");
        try {
          writeSync(fd, `${lines.join("\n")}\n`);
        } finally {
          closeSync(fd);
        }
        this.seqs.set(taskId, seq);
      }
    } catch (cause) {
      throw new RunEventLogWriteError(`appendBatch failed for task ${taskId}: ${String(cause)}`);
    }
    const meta: TaskMeta = prior ?? { userId, createdAt: at, updatedAt: at, terminalAt: null };
    meta.userId = userId;
    meta.updatedAt = at;
    if (terminal && meta.terminalAt === null) meta.terminalAt = at;
    try {
      writeFileSync(metaPath, `${JSON.stringify(meta)}\n`);
    } catch (cause) {
      throw new RunEventLogWriteError(`appendBatch meta write failed for task ${taskId}: ${String(cause)}`);
    }
    return written;
  }

  readPage(taskId: string, after: number, limit: number): ReadPage {
    const jsonl = this.jsonlPath(taskId);
    if (jsonl === null) return { events: [], next: null, expired: true };
    const events = this.readEvents(jsonl);
    const first = events[0];
    if (first === undefined) return { events: [], next: null, expired: true };
    if (after + 1 < first.readSeq) return { events: [], next: null, expired: true };
    const remaining = events.filter(e => e.readSeq > after);
    const page = remaining.slice(0, limit);
    const last = page[page.length - 1];
    const next = remaining.length > page.length && last !== undefined ? last.readSeq : null;
    return { events: page, next, expired: false };
  }

  finalBody(taskId: string): string | null {
    const jsonl = this.jsonlPath(taskId);
    if (jsonl === null) return null;
    let text: string | null = null;
    for (const logged of this.readEvents(jsonl)) {
      if (logged.event.kind === "body.commit") text = logged.event.text;
    }
    return text;
  }

  markTerminal(taskId: string): void {
    const dir = this.locateDir(taskId);
    if (dir === null) return;
    const metaPath = join(dir, `${taskId}.meta.json`);
    const meta = this.readMeta(metaPath);
    if (meta === null) return;
    if (meta.terminalAt === null) meta.terminalAt = this.now();
    try {
      writeFileSync(metaPath, `${JSON.stringify(meta)}\n`);
    } catch (cause) {
      throw new RunEventLogWriteError(`markTerminal failed for task ${taskId}: ${String(cause)}`);
    }
  }

  prune(now: number): void {
    if (!existsSync(this.base)) return;
    const retention = RUN_EVENT_RETENTION_DAYS * 86_400_000;
    for (const user of readdirSync(this.base, { withFileTypes: true })) {
      if (!user.isDirectory()) continue;
      const dir = join(this.base, user.name);
      const terminal: { taskId: string; terminalAt: number }[] = [];
      for (const entry of readdirSync(dir)) {
        if (!entry.endsWith(".meta.json")) continue;
        const meta = this.readMeta(join(dir, entry));
        if (meta !== null && meta.terminalAt !== null) {
          terminal.push({ taskId: entry.slice(0, -".meta.json".length), terminalAt: meta.terminalAt });
        }
      }
      const kept: { taskId: string; terminalAt: number }[] = [];
      for (const t of terminal) {
        if (now - t.terminalAt > retention) this.removeTask(dir, t.taskId);
        else kept.push(t);
      }
      if (kept.length > RUN_EVENT_MAX_TASKS_PER_USER) {
        kept.sort((a, b) => a.terminalAt - b.terminalAt);
        for (const t of kept.slice(0, kept.length - RUN_EVENT_MAX_TASKS_PER_USER)) this.removeTask(dir, t.taskId);
      }
    }
  }

  private removeTask(dir: string, taskId: string): void {
    rmSync(join(dir, `${taskId}.jsonl`), { force: true });
    rmSync(join(dir, `${taskId}.meta.json`), { force: true });
    this.seqs.delete(taskId);
  }

  private jsonlPath(taskId: string): string | null {
    const dir = this.locateDir(taskId);
    if (dir === null) return null;
    const jsonl = join(dir, `${taskId}.jsonl`);
    return existsSync(jsonl) ? jsonl : null;
  }

  private locateDir(taskId: string): string | null {
    if (!existsSync(this.base)) return null;
    for (const user of readdirSync(this.base, { withFileTypes: true })) {
      if (!user.isDirectory()) continue;
      const dir = join(this.base, user.name);
      if (existsSync(join(dir, `${taskId}.jsonl`)) || existsSync(join(dir, `${taskId}.meta.json`))) return dir;
    }
    return null;
  }

  private maxSeq(jsonl: string): number {
    if (!existsSync(jsonl)) return 0;
    let max = 0;
    for (const logged of this.readEvents(jsonl)) max = Math.max(max, logged.readSeq);
    return max;
  }

  private readEvents(jsonl: string): LoggedEvent[] {
    const raw = readFileSync(jsonl, "utf8");
    const events: LoggedEvent[] = [];
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const logged = asLoggedEvent(parsed);
      if (logged !== null) events.push(logged);
    }
    return events;
  }

  private readMeta(path: string): TaskMeta | null {
    if (!existsSync(path)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parsed !== "object" || parsed === null) return null;
      const record = parsed as Record<string, unknown>;
      if (typeof record.userId !== "string" || typeof record.createdAt !== "number" || typeof record.updatedAt !== "number") return null;
      const terminalAt = record.terminalAt;
      return {
        userId: record.userId,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        terminalAt: typeof terminalAt === "number" ? terminalAt : null,
      };
    } catch {
      return null;
    }
  }
}

function asLoggedEvent(value: unknown): LoggedEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.readSeq !== "number" || typeof record.at !== "number") return null;
  if (typeof record.source !== "object" || record.source === null) return null;
  if (typeof record.event !== "object" || record.event === null) return null;
  return value as LoggedEvent;
}
