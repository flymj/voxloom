import { M4_PRE_SESSION_INVALIDATION_MARKER, type Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { MemoryDigestService } from "../knowledge/memory-digest.ts";
import {
  dailyScheduleAt,
  DreamService,
  effectiveDreamTime,
  localDayKey,
} from "./dream-service.ts";

const DEFAULT_POLL_MS = 30_000;

export interface DreamSchedulerOptions {
  registry: Registry;
  workspaces: WorkspaceManager;
  service: DreamService;
  pollMs?: number;
  now?: () => number;
}

export class DreamScheduler {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #service: DreamService;
  readonly #pollMs: number;
  readonly #now: () => number;
  readonly #digests: MemoryDigestService;
  #timer: ReturnType<typeof setInterval> | null = null;
  #pending: Promise<void> = Promise.resolve();
  #running = false;
  #stopping = false;

  constructor(options: DreamSchedulerOptions) {
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
      throw new Error("pollMs must be a positive integer");
    }
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#service = options.service;
    this.#pollMs = pollMs;
    this.#now = options.now ?? Date.now;
    this.#digests = new MemoryDigestService(options.registry, options.workspaces);
  }

  start(): void {
    if (this.#timer !== null) return;
    if (this.#stopping) throw new Error("dream scheduler is stopping");
    this.#timer = setInterval(() => {
      this.#pending = this.tick().catch(() => {});
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  async tick(now = this.#now()): Promise<void> {
    if (this.#stopping || this.#running) return;
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("dream scheduler time is invalid");
    }
    this.#running = true;
    try {
      // Plan "M4 升级边界" step 2: retried on every tick until the marker exists.
      if (!this.#registry.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)) {
        try {
          this.#registry.invalidatePreM4Sessions(now);
        } catch {
          // Retried on the next tick; doctor reports the missing marker.
        }
      }
      // M5: yesterday's memory digests (memoryPrompts=digest only) and the
      // mode A outbox of every workspace, on every tick.
      this.#digests.tick(now);
      const day = localDayKey(now);
      for (const installation of this.#registry.listInstallations()) {
        if (this.#stopping) return;
        if (!installation.enabled || installation.state !== "active") continue;
        const agent = this.#registry.resolveInstallationAgent(installation);
        if (agent === null) continue;
        const dreamTime = effectiveDreamTime(installation, agent);
        if (dreamTime === null) continue;
        if (now < dailyScheduleAt(now, dreamTime)) continue;
        let store;
        try {
          store = this.#workspaces.open(installation);
        } catch {
          // Workspace identity/path failures stay isolated per installation.
          continue;
        }
        if (store.getDreamState().lastDreamDay >= day) continue;
        try {
          await this.#service.dream(installation, agent, day);
        } catch (error) {
          // Advance last_dream_day so a broken installation does not loop all
          // day; error_text stays visible in the journal.
          try {
            store.recordDreamOutcome({
              journal: {
                dreamDay: day,
                status: "failed",
                rangeStartAt: 0,
                rangeEndAt: 0,
                messageCount: 0,
                chunkCount: 0,
                summary: "",
                entryCount: 0,
                runtimeRunIds: [],
                errorText: error instanceof Error ? error.message : String(error),
              },
              cursor: null,
              now: this.#now(),
            });
          } catch {
            // The next tick retries this installation.
          }
        }
      }
    } finally {
      this.#running = false;
    }
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopping = true;
    await this.#pending;
  }
}
