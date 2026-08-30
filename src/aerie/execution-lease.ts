import { Database } from "bun:sqlite";
import { chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const DEFAULT_ACQUIRE_TIMEOUT_MS = 30 * 60 * 1_000;
const ACQUIRE_RETRY_MS = 25;
const PROCESS_TAILS = new Map<string, Promise<void>>();

function isLockContention(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = String((error as Error & { code?: unknown }).code ?? "");
  return code === "SQLITE_BUSY" || /database (?:is )?(?:busy|locked)/iu.test(error.message);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export interface AerieExecutionLeaseOptions {
  lockFile?: string;
  acquireTimeoutMs?: number;
}

export class AerieExecutionLease {
  readonly #lockFile: string | undefined;
  readonly #acquireTimeoutMs: number;

  constructor(options: AerieExecutionLeaseOptions = {}) {
    this.#lockFile = options.lockFile;
    this.#acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.#acquireTimeoutMs) || this.#acquireTimeoutMs < 1) {
      throw new Error("Aerie lease acquire timeout must be a positive integer");
    }
  }

  async run<T>(identity: string, operation: () => Promise<T>): Promise<T> {
    if (identity.trim() === "") throw new Error("Aerie data identity must not be empty");

    const processKey = `${identity}\0${this.#lockFile ?? ""}`;
    const previous = PROCESS_TAILS.get(processKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => current);
    PROCESS_TAILS.set(processKey, tail);

    await previous.catch(() => {});
    try {
      return await this.#withProcessLease(operation);
    } finally {
      release();
      if (PROCESS_TAILS.get(processKey) === tail) {
        await tail;
        if (PROCESS_TAILS.get(processKey) === tail) PROCESS_TAILS.delete(processKey);
      }
    }
  }

  async #withProcessLease<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#lockFile === undefined) return await operation();
    await mkdir(dirname(this.#lockFile), { recursive: true, mode: 0o700 });
    const database = new Database(this.#lockFile, { create: true, strict: true });
    try {
      await chmod(this.#lockFile, 0o600);
      // Bun's SQLite calls are synchronous. A long busy_timeout here blocks the
      // host event loop, which also stops inbox ACKs and durable lease
      // heartbeats. Poll with a zero SQLite timeout and yield between attempts
      // so strict cross-process serialization does not freeze the Agent host.
      database.run("PRAGMA busy_timeout=0");
      const deadline = Date.now() + this.#acquireTimeoutMs;
      while (true) {
        try {
          database.run("BEGIN EXCLUSIVE");
          break;
        } catch (error) {
          if (!isLockContention(error)) throw error;
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error("Aerie execution lease acquisition timed out", { cause: error });
          }
          await delay(Math.min(ACQUIRE_RETRY_MS, remaining));
        }
      }
      try {
        const result = await operation();
        database.run("COMMIT");
        return result;
      } catch (error) {
        try { database.run("ROLLBACK"); } catch {}
        throw error;
      }
    } finally {
      database.close(false);
    }
  }
}
