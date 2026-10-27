import { statSync } from "node:fs";
import type { Orchestrator } from "./orchestrator.ts";
import { LIMITS, listSpoolJobs, removeTree } from "./spool.ts";
import { RUNNING_STATES, type JobRecord, type KbCreateStore } from "./store.ts";

export interface WorkerOptions {
  store: KbCreateStore;
  orchestrator: Orchestrator;
  dataRoot: string;
  now?: (() => number) | undefined;
  tickMs?: number | undefined;
  sweepMs?: number | undefined;
  globalLimit?: number | undefined;
}

/** Runs persisted jobs: one per account, a few globally; resumes whatever a restart left non-terminal. */
export class KbCreateWorker {
  private readonly running = new Map<string, { accountId: string; controller: AbortController; done: Promise<void> }>();
  private readonly cancelling = new Set<string>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;

  constructor(private readonly options: WorkerOptions) {}

  private now(): number { return (this.options.now ?? Date.now)(); }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.sweep();
    this.tick();
    this.tickTimer = setInterval(() => this.tick(), this.options.tickMs ?? 1000);
    this.sweepTimer = setInterval(() => this.sweep(), this.options.sweepMs ?? 3600_000);
    this.tickTimer.unref?.();
    this.sweepTimer.unref?.();
  }

  /** Aborts every run (state stays on disk, so the next start resumes it) and waits for them to settle. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.tickTimer !== null) clearInterval(this.tickTimer);
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.tickTimer = this.sweepTimer = null;
    const runs = [...this.running.values()];
    for (const run of runs) run.controller.abort();
    await Promise.all(runs.map(run => run.done));
  }

  /** Called after a job becomes runnable. */
  notify(): void { if (!this.stopped) queueMicrotask(() => this.tick()); }

  /** Resolves when no run is in flight (tests). */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()].map(run => run.done));
  }

  tick(): void {
    if (this.stopped) return;
    const limit = this.options.globalLimit ?? LIMITS.jobsGlobal;
    const busy = new Set([...this.running.values()].map(run => run.accountId));
    for (const job of this.options.store.inStates(RUNNING_STATES)) {
      if (this.running.size >= limit) break;
      if (this.running.has(job.jobId) || this.cancelling.has(job.jobId) || busy.has(job.accountId)) continue;
      busy.add(job.accountId);
      this.launch(job);
    }
  }

  private launch(job: JobRecord): void {
    const controller = new AbortController();
    const done = this.options.orchestrator.run(job.jobId, controller.signal)
      .catch(() => {})
      .finally(() => { this.running.delete(job.jobId); this.notify(); });
    this.running.set(job.jobId, { accountId: job.accountId, controller, done });
  }

  isRunning(jobId: string): boolean { return this.running.has(jobId); }

  /** Stops local work, cancels KnowLoom's build job if one exists, and removes the spool. */
  async cancel(job: JobRecord): Promise<void> {
    this.cancelling.add(job.jobId);
    try {
      const run = this.running.get(job.jobId);
      if (run !== undefined) { run.controller.abort(); await run.done; }
      await this.options.orchestrator.finalizeCancel(job);
    } finally { this.cancelling.delete(job.jobId); }
  }

  /** Spool lifetime: gone on success/cancel, kept 7 days after failure (so Retry has its bytes), orphans and abandoned uploads expire too. */
  sweep(): void {
    const now = this.now();
    for (const entry of listSpoolJobs(this.options.dataRoot)) {
      const job = this.options.store.jobById(entry.jobId);
      let remove = false;
      if (job === null) {
        try { remove = now - statSync(entry.dir).mtimeMs > LIMITS.failedSpoolMs; } catch { remove = false; }
      } else if (job.state === "succeeded" || job.state === "cancelled") remove = true;
      else if (job.state === "failed") remove = now - (job.finishedAt ?? job.updatedAt) > LIMITS.failedSpoolMs;
      else if (job.state === "awaiting_upload" && now - job.updatedAt > LIMITS.failedSpoolMs) {
        this.options.store.update(job.jobId, { state: "cancelled" }, now, true);
        remove = true;
      }
      if (remove) removeTree(entry.dir);
    }
  }
}
