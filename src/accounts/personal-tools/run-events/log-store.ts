import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { LoggedEvent, SourceIdentity, UserRunEvent } from "./model.ts";

export const RUN_EVENT_RETENTION_DAYS = 30;
export const RUN_EVENT_MAX_TASKS_PER_USER = 500;
export const RUN_EVENT_HISTORY_BYTES = 2 * 1024 ** 3;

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
type TaskFinal = "completed" | "failed" | "cancelled";
interface TaskMeta { userId: string; createdAt: number; updatedAt: number; terminalAt: number | null; taskStatus?: TaskFinal }

export class RunEventLog {
  private readonly base: string;
  private readonly now: () => number;
  /** Tasks a consumer still has to read (e.g. an A2A projection below its terminal): never pruned, by age or by count. */
  private retain: (taskId: string) => boolean;
  private readonly seqs = new Map<string, number>();
  private readonly seen = new Map<string, Set<string>>();

  constructor(root: string, options?: { now?: () => number; retain?: (taskId: string) => boolean }) {
    this.base = join(root, "run-events");
    this.now = options?.now ?? (() => Date.now());
    this.retain = options?.retain ?? (() => false);
  }

  /** Installed after construction when the consumer is built later than the log. */
  setRetain(retain: ((taskId: string) => boolean) | null): void { this.retain = retain ?? (() => false); }
  #retained(taskId: string): boolean {
    try { return this.retain(taskId); } catch { return true; } // an unreadable hook must not delete a log somebody may still need
  }

  appendBatch(taskId: string, userId: string, terminal: boolean, batch: AppendItem[], taskStatus?: TaskFinal): LoggedEvent[] {
    const dir = join(this.base, userId);
    const jsonl = join(dir, `${taskId}.jsonl`);
    const metaPath = join(dir, `${taskId}.meta.json`);
    const at = this.now();
    const prior = this.readMeta(metaPath);
    if (prior !== null && prior.terminalAt !== null && !batch.some(item => item.event.kind === "terminal")) {
      throw new RunEventLogWriteError(`appendBatch post_terminal_append for task ${taskId}`, "post_terminal_append");
    }
    const seen = this.#seenIds(taskId, jsonl);
    const fresh = batch.filter((item) => item.source.sourceSeq <= 0 || !seen.has(this.#sourceKey(item.source)));
    let seq = this.seqs.get(taskId) ?? this.maxSeq(jsonl) + 1;
    const written: LoggedEvent[] = [];
    const lines: string[] = [];
    for (const item of fresh) {
      const logged: LoggedEvent = { readSeq: seq, source: item.source, event: item.event, at };
      seq += 1;
      written.push(logged);
      lines.push(JSON.stringify(logged));
    }
    if (fresh.length === 0) {
      if (prior === null || (terminal && prior.terminalAt === null)) {
        const meta: TaskMeta = prior ?? { userId, createdAt: at, updatedAt: at, terminalAt: terminal ? at : null };
        meta.userId = userId;
        meta.updatedAt = at;
        if (terminal && meta.terminalAt === null) meta.terminalAt = at;
        if (taskStatus !== undefined) meta.taskStatus = taskStatus;
        try { writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, { mode: 0o600 }); }
        catch (cause) { throw new RunEventLogWriteError(`appendBatch meta write failed for task ${taskId}: ${String(cause)}`); }
      }
      return written;
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (lines.length > 0) {
        const fd = openSync(jsonl, "a", 0o600);
        try {
          writeSync(fd, `${lines.join("\n")}\n`);
        } finally {
          closeSync(fd);
        }
        this.seqs.set(taskId, seq);
      }
      for (const item of fresh) {
        if (item.source.sourceSeq > 0) seen.add(this.#sourceKey(item.source));
      }
    } catch (cause) {
      throw new RunEventLogWriteError(`appendBatch failed for task ${taskId}: ${String(cause)}`);
    }
    const meta: TaskMeta = prior ?? { userId, createdAt: at, updatedAt: at, terminalAt: null };
    meta.userId = userId;
    meta.updatedAt = at;
    if (terminal && meta.terminalAt === null) meta.terminalAt = at;
    if (taskStatus !== undefined) meta.taskStatus = taskStatus;
    try {
      writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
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

  /** Every event the log still holds, oldest first; empty when it is gone. */
  events(taskId: string): LoggedEvent[] {
    const jsonl = this.jsonlPath(taskId);
    return jsonl === null ? [] : this.readEvents(jsonl);
  }

  /**
   * Writes the whole log of a run that ended elsewhere (a transferred conversation), with the times it had there. Replaces what an
   * interrupted earlier attempt left; the caller makes sure that no run of this service owns the id.
   */
  restore(taskId: string, userId: string, log: { createdAt: number; status: TaskFinal; events: ReadonlyArray<{ at: number; event: UserRunEvent }> }): void {
    const dir = join(this.base, userId);
    const lines = log.events.map(({ at, event }, index) => JSON.stringify({ readSeq: index + 1, source: { taskId, runRound: 0, sourceSeq: 0 }, event, at } satisfies LoggedEvent));
    const endedAt = log.events.at(-1)?.at ?? log.createdAt;
    const meta: TaskMeta = { userId, createdAt: log.createdAt, updatedAt: endedAt, terminalAt: endedAt, taskStatus: log.status };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const [name, text] of [[`${taskId}.jsonl`, `${lines.join("\n")}\n`], [`${taskId}.meta.json`, `${JSON.stringify(meta)}\n`]] as const) {
        writeFileSync(join(dir, `${name}.tmp`), text, { mode: 0o600 });
        renameSync(join(dir, `${name}.tmp`), join(dir, name));
      }
    } catch (cause) {
      throw new RunEventLogWriteError(`restore failed for task ${taskId}: ${String(cause)}`);
    }
    this.seqs.delete(taskId);
    this.seen.delete(taskId);
  }

  finalBody(taskId: string): string | null {
    const jsonl = this.jsonlPath(taskId);
    if (jsonl === null) return null;
    const parts = new Map<string, string>();
    const answers = new Map<string, string>();
    let completed = false;
    let resultOutputId: string | undefined;
    for (const logged of this.readEvents(jsonl)) {
      if (logged.event.kind === "body.commit" && logged.event.text.trim() !== "") {
        parts.set(logged.event.outputId, logged.event.text);
        if (logged.event.purpose !== "progress") answers.set(logged.event.outputId, logged.event.text);
      }
      if (logged.event.kind === "terminal") { resultOutputId = logged.event.resultOutputId; completed = logged.event.code === "completed"; }
    }
    const visible = completed ? answers : parts;
    if (resultOutputId !== undefined) return visible.get(resultOutputId) ?? null;
    return visible.size === 0 ? null : [...visible.values()].join("\n");
  }

  /** Committed commentary, without interim tokens, raw traces or discarded drafts. */
  progressNotes(taskId: string): Array<{ id: string; at: number; text: string }> {
    const jsonl = this.jsonlPath(taskId);
    if (jsonl === null) return [];
    const notes = new Map<string, { id: string; at: number; text: string }>();
    for (const { at, event } of this.readEvents(jsonl)) {
      if (event.kind === "body.commit" && event.purpose === "progress" && event.text.trim() !== "") {
        notes.set(event.outputId, { id: event.outputId, at, text: event.text.trim().slice(0, 1_500) });
      }
    }
    return [...notes.values()].slice(-20);
  }

  steerMessages(taskId: string): Array<{ id: string; at: number; text: string }> {
    const jsonl = this.jsonlPath(taskId);
    if (jsonl === null) return [];
    return this.readEvents(jsonl).flatMap(({ at, event }) =>
      event.kind === "user.steer" ? [{ id: event.inputId, at, text: event.text }] : []).slice(-128);
  }

  /**
   * What the run had already produced when it stopped without a final answer: the live draft of the model turn that
   * was streaming, or the answers it committed before. Progress notes and discarded drafts never count. A run that
   * dies on a model-side failure keeps this text, so the person still gets the work that exists plus the reason.
   */
  recoverableBody(taskId: string): string | null {
    const jsonl = this.jsonlPath(taskId);
    if (jsonl === null) return null;
    const parts = new Map<string, string>();
    for (const logged of this.readEvents(jsonl)) {
      const event = logged.event;
      if (event.kind === "body.start") { parts.delete(event.outputId); continue; }
      if (event.kind === "body.delta") { parts.set(event.outputId, `${parts.get(event.outputId) ?? ""}${event.delta}`); continue; }
      if (event.kind === "body.reset") { parts.delete(event.outputId); continue; }
      if (event.kind !== "body.commit") continue;
      if (event.purpose === "progress") { parts.delete(event.outputId); continue; }
      if (event.text.trim() === "") { parts.delete(event.outputId); continue; }
      parts.set(event.outputId, event.text);
    }
    const texts = [...parts.values()].filter(text => text.trim() !== "");
    return texts.length === 0 ? null : texts.join("\n");
  }

  terminal(taskId: string): LoggedEvent | null {
    const jsonl = this.jsonlPath(taskId);
    if (jsonl === null) return null;
    const last = this.readEvents(jsonl).at(-1);
    return last?.event.kind === "terminal" ? last : null;
  }

  finalStatus(taskId: string): TaskFinal | null {
    const dir = this.locateDir(taskId);
    const stored = dir === null ? undefined : this.readMeta(join(dir, `${taskId}.meta.json`))?.taskStatus;
    if (stored !== undefined) return stored;
    const terminal = this.terminal(taskId)?.event;
    if (terminal?.kind !== "terminal") return null;
    return terminal.code === "completed" || terminal.code === "cancelled" ? terminal.code : "failed";
  }

  owner(taskId: string): string | null {
    const dir = this.locateDir(taskId);
    if (dir === null) return null;
    return this.readMeta(join(dir, `${taskId}.meta.json`))?.userId ?? null;
  }

  markTerminal(taskId: string): void {
    const dir = this.locateDir(taskId);
    if (dir === null) return;
    const metaPath = join(dir, `${taskId}.meta.json`);
    const meta = this.readMeta(metaPath);
    if (meta === null) return;
    if (meta.terminalAt === null) meta.terminalAt = this.now();
    try {
      writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
    } catch (cause) {
      throw new RunEventLogWriteError(`markTerminal failed for task ${taskId}: ${String(cause)}`);
    }
  }

  prune(now: number, budget = RUN_EVENT_HISTORY_BYTES): void {
    if (!existsSync(this.base)) return;
    const history: { dir: string; taskId: string; terminalAt: number; bytes: number }[] = [];
    let bytes = 0;
    const retention = RUN_EVENT_RETENTION_DAYS * 86_400_000;
    for (const user of readdirSync(this.base, { withFileTypes: true })) {
      if (!user.isDirectory()) continue;
      const dir = join(this.base, user.name);
      const terminal: { taskId: string; terminalAt: number }[] = [];
      for (const entry of readdirSync(dir)) {
        if (!entry.endsWith(".meta.json")) continue;
        const meta = this.readMeta(join(dir, entry));
        if (meta?.userId === user.name && meta.terminalAt !== null && !this.#retained(entry.slice(0, -".meta.json".length))) {
          terminal.push({ taskId: entry.slice(0, -".meta.json".length), terminalAt: meta.terminalAt });
        }
      }
      const kept: { taskId: string; terminalAt: number }[] = [];
      for (const t of terminal) {
        if (now - t.terminalAt > retention) this.removeTask(dir, t.taskId);
        else kept.push(t);
      }
      kept.sort((a, b) => b.terminalAt - a.terminalAt);
      for (const t of kept.slice(RUN_EVENT_MAX_TASKS_PER_USER)) this.removeTask(dir, t.taskId);
      for (const t of kept.slice(0, RUN_EVENT_MAX_TASKS_PER_USER)) {
        try {
          const size = statSync(join(dir, `${t.taskId}.jsonl`)).size + statSync(join(dir, `${t.taskId}.meta.json`)).size;
          history.push({ ...t, dir, bytes: size });
          bytes += size;
        } catch { /* missing or unreadable history is not a deletion candidate */ }
      }
    }
    if (bytes <= budget) return;
    for (const t of history.sort((a, b) => a.terminalAt - b.terminalAt)) {
      if (bytes <= budget) break;
      if (this.#retained(t.taskId) || this.readMeta(join(t.dir, `${t.taskId}.meta.json`))?.terminalAt !== t.terminalAt) continue;
      this.removeTask(t.dir, t.taskId);
      bytes -= t.bytes;
    }
  }

  private removeTask(dir: string, taskId: string): void {
    rmSync(join(dir, `${taskId}.jsonl`), { force: true });
    rmSync(join(dir, `${taskId}.meta.json`), { force: true });
    this.seqs.delete(taskId);
    this.seen.delete(taskId);
  }

  #sourceKey(source: SourceIdentity): string {
    return `${source.runRound}:${source.sourceSeq}`;
  }

  #seenIds(taskId: string, jsonl: string): Set<string> {
    const cached = this.seen.get(taskId);
    if (cached !== undefined) return cached;
    const ids = new Set<string>();
    if (existsSync(jsonl)) {
      for (const logged of this.readEvents(jsonl)) {
        if (logged.source.sourceSeq > 0) ids.add(this.#sourceKey(logged.source));
      }
    }
    this.seen.set(taskId, ids);
    return ids;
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
        ...(record.taskStatus === "completed" || record.taskStatus === "failed" || record.taskStatus === "cancelled" ? { taskStatus: record.taskStatus } : {}),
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
