import { fileURLToPath } from "node:url";

import { BUILD_INFO } from "../build-info.ts";
import {
  DEFAULT_MEMORY_RETRIEVAL_TIMEOUT_MS,
  MEMORY_RETRIEVAL_WORKER_FLAG,
  type MemoryRetrievalWorkerRequest,
  type MemoryRetrievalWorkerResponse,
} from "./retrieval-worker-contract.ts";

export class MemoryRetrievalTimeoutError extends Error {
  readonly code = "memory_retrieval_timeout";
  constructor(readonly timeoutMs: number) {
    super(`memory retrieval timed out after ${timeoutMs}ms`);
    this.name = "MemoryRetrievalTimeoutError";
  }
}

export interface MemoryRetrievalClient {
  search(input: Omit<MemoryRetrievalWorkerRequest, "id">, timeoutMs?: number): Promise<string[]>;
  close(): void;
}

export interface MemoryRetrievalWorkerPoolOptions {
  /** Maximum concurrent worker processes so one slow store never delays another user's turn. */
  maxWorkers?: number;
  /** Idle worker eviction window (ms). */
  idleTtlMs?: number;
  /** Default per-query hard timeout (ms). */
  timeoutMs?: number;
  /** Override spawn command (tests only). */
  command?: readonly string[];
}

interface PendingJob {
  input: Omit<MemoryRetrievalWorkerRequest, "id">;
  deadlineAt: number;
  timeoutMs: number;
  resolve: (ids: string[]) => void;
  reject: (error: Error) => void;
  queueTimer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">>;
  busy: boolean;
  closed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  active: {
    id: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (ids: string[]) => void;
    reject: (error: Error) => void;
  } | null;
}

function defaultWorkerCommand(): string[] {
  if (BUILD_INFO.binaryMode === "compiled") {
    return [process.execPath, MEMORY_RETRIEVAL_WORKER_FLAG];
  }
  const mainEntry = fileURLToPath(new URL("../main.ts", import.meta.url));
  return [process.execPath, mainEntry, MEMORY_RETRIEVAL_WORKER_FLAG];
}

function workerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Bounded pool of read-only child workers that execute SQLite personal-memory lexical search off the
 * parent event loop. A slow query is SIGKILLed at its hard timeout without ever stalling other users
 * or the executor heartbeat.
 */
export class MemoryRetrievalWorkerPool implements MemoryRetrievalClient {
  readonly #maxWorkers: number;
  readonly #idleTtlMs: number;
  readonly #defaultTimeoutMs: number;
  readonly #command: readonly string[];
  readonly #workers = new Set<WorkerSlot>();
  readonly #queue: PendingJob[] = [];
  #nextId = 1;
  #closed = false;

  constructor(options: MemoryRetrievalWorkerPoolOptions = {}) {
    this.#maxWorkers = Math.max(1, options.maxWorkers ?? 4);
    this.#idleTtlMs = Math.max(1_000, options.idleTtlMs ?? 30_000);
    this.#defaultTimeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_MEMORY_RETRIEVAL_TIMEOUT_MS);
    this.#command = options.command ?? defaultWorkerCommand();
  }

  search(input: Omit<MemoryRetrievalWorkerRequest, "id">, timeoutMs = this.#defaultTimeoutMs): Promise<string[]> {
    if (this.#closed) return Promise.reject(new Error("memory retrieval worker pool closed"));
    const boundedTimeout = Math.max(50, timeoutMs);
    const deadlineAt = Date.now() + boundedTimeout;

    return new Promise<string[]>((resolve, reject) => {
      const idle = this.#idleWorker();
      if (idle !== null) {
        this.#dispatch(idle, input, boundedTimeout, resolve, reject);
        return;
      }
      if (this.#workers.size < this.#maxWorkers) {
        const slot = this.#spawn();
        if (slot !== null) {
          this.#dispatch(slot, input, boundedTimeout, resolve, reject);
          return;
        }
      }
      const job: PendingJob = {
        input,
        deadlineAt,
        timeoutMs: boundedTimeout,
        resolve,
        reject,
        queueTimer: setTimeout(() => {
          const index = this.#queue.indexOf(job);
          if (index >= 0) this.#queue.splice(index, 1);
          reject(new MemoryRetrievalTimeoutError(boundedTimeout));
        }, boundedTimeout),
      };
      job.queueTimer.unref?.();
      this.#queue.push(job);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#queue.length > 0) {
      const job = this.#queue.shift()!;
      clearTimeout(job.queueTimer);
      job.reject(new Error("memory retrieval worker pool closed"));
    }
    for (const slot of [...this.#workers]) {
      this.#terminate(slot, new Error("memory retrieval worker pool closed"));
    }
  }

  #idleWorker(): WorkerSlot | null {
    for (const slot of this.#workers) {
      if (!slot.busy && !slot.closed) return slot;
    }
    return null;
  }

  #spawn(): WorkerSlot | null {
    try {
      const proc = Bun.spawn([...this.#command], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: workerEnv(),
      });
      const slot: WorkerSlot = { proc, busy: false, closed: false, idleTimer: null, active: null };
      this.#workers.add(slot);
      void this.#readLoop(slot);
      void proc.exited.then(() => {
        if (!slot.closed) this.#terminate(slot, new Error("memory retrieval worker exited unexpectedly"));
      });
      return slot;
    } catch {
      return null;
    }
  }

  async #readLoop(slot: WorkerSlot): Promise<void> {
    const decoder = new TextDecoder();
    const reader = slot.proc.stdout.getReader();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || slot.closed) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line !== "") this.#onLine(slot, line);
          newline = buffer.indexOf("\n");
        }
      }
    } catch {
      // Closed or killed; handled by terminate/exited.
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  #onLine(slot: WorkerSlot, line: string): void {
    let parsed: MemoryRetrievalWorkerResponse;
    try {
      parsed = JSON.parse(line) as MemoryRetrievalWorkerResponse;
    } catch {
      return;
    }
    const active = slot.active;
    if (active === null || active.id !== parsed.id) return;
    slot.active = null;
    slot.busy = false;
    clearTimeout(active.timer);
    if (parsed.ok && Array.isArray(parsed.segmentIds)) {
      active.resolve(parsed.segmentIds.filter((id): id is string => typeof id === "string"));
    } else {
      active.reject(new Error(typeof parsed.error === "string" ? parsed.error : "memory retrieval failed"));
    }
    this.#pumpOrIdle(slot);
  }

  #dispatch(
    slot: WorkerSlot,
    input: Omit<MemoryRetrievalWorkerRequest, "id">,
    timeoutMs: number,
    resolve: (ids: string[]) => void,
    reject: (error: Error) => void,
  ): void {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    const id = this.#nextId++;
    slot.busy = true;
    const timer = setTimeout(() => {
      if (slot.active?.id !== id) return;
      this.#terminate(slot, new MemoryRetrievalTimeoutError(timeoutMs));
    }, timeoutMs);
    timer.unref?.();
    slot.active = { id, timer, resolve, reject };
    try {
      const payload = `${JSON.stringify({ ...input, id } satisfies MemoryRetrievalWorkerRequest)}\n`;
      slot.proc.stdin.write(payload);
      void slot.proc.stdin.flush();
    } catch (error) {
      this.#terminate(slot, error instanceof Error ? error : new Error("memory retrieval write failed"));
    }
  }

  #pumpOrIdle(slot: WorkerSlot): void {
    if (slot.closed || this.#closed) return;
    while (this.#queue.length > 0) {
      const job = this.#queue.shift()!;
      clearTimeout(job.queueTimer);
      const remaining = job.deadlineAt - Date.now();
      if (remaining <= 0) {
        job.reject(new MemoryRetrievalTimeoutError(job.timeoutMs));
        continue;
      }
      this.#dispatch(slot, job.input, remaining, job.resolve, job.reject);
      return;
    }
    slot.idleTimer = setTimeout(() => {
      if (!slot.busy && !slot.closed) this.#terminate(slot);
    }, this.#idleTtlMs);
    slot.idleTimer.unref?.();
  }

  #terminate(slot: WorkerSlot, failure?: Error): void {
    if (slot.closed) return;
    slot.closed = true;
    slot.busy = false;
    this.#workers.delete(slot);
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    const active = slot.active;
    slot.active = null;
    if (active !== null) {
      clearTimeout(active.timer);
      active.reject(failure ?? new Error("memory retrieval worker closed"));
    }
    try { slot.proc.stdin.end(); } catch { /* best effort */ }
    try { slot.proc.kill("SIGKILL"); } catch { /* already dead */ }
    // If another request is waiting in the queue and we now have a spare slot, spawn a replacement.
    if (!this.#closed && this.#queue.length > 0 && this.#workers.size < this.#maxWorkers) {
      const next = this.#queue.shift()!;
      clearTimeout(next.queueTimer);
      const remaining = next.deadlineAt - Date.now();
      if (remaining <= 0) {
        next.reject(new MemoryRetrievalTimeoutError(next.timeoutMs));
      } else {
        const replacement = this.#spawn();
        if (replacement !== null) {
          this.#dispatch(replacement, next.input, remaining, next.resolve, next.reject);
        } else {
          next.reject(new Error("memory retrieval worker unavailable"));
        }
      }
    }
  }
}
