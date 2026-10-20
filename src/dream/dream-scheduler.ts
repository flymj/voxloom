import { M4_PRE_SESSION_INVALIDATION_MARKER, type Registry } from "../storage/registry.ts";
import type { ConversationInstallation } from "../domain.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { MemoryDigestService } from "../knowledge/memory-digest.ts";
import type { PersonalMemoryKey } from "../knowledge/personal-memory.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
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
  /**
   * S5b-2b: with feature `personal-memory`, the personal stores of bound owners' DM installations get their own Dream
   * (and those installations' own workspaces no longer do).
   */
  personalMemory?: { directStores(): Array<PersonalMemoryKey & { installationIds: string[] }>; open(key: PersonalMemoryKey): WorkspaceStore };
  /**
   * M5: the account the DM installation is bound to NOW (null: unknown or unbound). A personal store's migration marker is history, not
   * authority: its Dream runs only while this equals the store's account. Absent: personal Dreams do not run (fail closed).
   */
  resolveInstallationOwner?: (installation: ConversationInstallation) => string | null;
  /** Observer for a personal store skipped because its installation is no longer owned by its account. */
  onPersonalSkipped?: (info: { accountId: string; agentId: string; installationId: string; reason: "owner_changed" | "owner_unresolved" }) => void;
  /** False when only `personal-memory` is on: group and installation workspaces are not dreamed. Default true. */
  installations?: boolean;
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
  readonly #personal: DreamSchedulerOptions["personalMemory"];
  readonly #installations: boolean;
  readonly #resolveOwner: DreamSchedulerOptions["resolveInstallationOwner"];
  readonly #onSkipped: DreamSchedulerOptions["onPersonalSkipped"];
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
    this.#personal = options.personalMemory;
    this.#installations = options.installations ?? true;
    this.#resolveOwner = options.resolveInstallationOwner;
    this.#onSkipped = options.onPersonalSkipped;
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
      if (this.#installations) this.#digests.tick(now);
      const day = localDayKey(now);
      let personal: ReturnType<NonNullable<DreamSchedulerOptions["personalMemory"]>["directStores"]> = [];
      try { personal = this.#personal?.directStores() ?? []; } catch { personal = []; }
      const personalInstallationIds = new Set(personal.flatMap(item => item.installationIds));
      for (const installation of this.#installations ? this.#registry.listInstallations() : []) {
        if (this.#stopping) return;
        if (!installation.enabled || installation.state !== "active") continue;
        // A DM installation with a bound owner is dreamed in the owner's store below, not in its own workspace.
        if (personalInstallationIds.has(installation.installationId)) continue;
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
      for (const entry of personal) {
        if (this.#stopping) return;
        await this.#dreamPersonal(entry, day, now);
      }
    } finally {
      this.#running = false;
    }
  }

  /** One Dream per personal store, run with the first of its DM installations that is still active and uses the same Agent. */
  async #dreamPersonal(entry: PersonalMemoryKey & { installationIds: string[] }, day: string, now: number): Promise<void> {
    for (const installationId of entry.installationIds) {
      const installation = this.#registry.getInstallation(installationId);
      if (installation === null || !installation.enabled || installation.state !== "active") continue;
      const agent = this.#registry.resolveInstallationAgent(installation);
      if (agent === null || agent.agentId !== entry.agentId) continue;
      let owner: string | null = null;
      try { owner = this.#resolveOwner?.(installation) ?? null; } catch { owner = null; }
      if (owner !== entry.accountId) {
        try { this.#onSkipped?.({ accountId: entry.accountId, agentId: entry.agentId, installationId, reason: owner === null ? "owner_unresolved" : "owner_changed" }); } catch { /* observer only */ }
        continue;
      }
      const dreamTime = effectiveDreamTime(installation, agent);
      if (dreamTime === null || now < dailyScheduleAt(now, dreamTime)) return;
      let store: WorkspaceStore;
      try { store = this.#personal!.open(entry); } catch { return; }
      if (store.getDreamState().lastDreamDay >= day) return;
      try {
        await this.#service.dream(installation, agent, day, store);
      } catch (error) {
        try {
          store.recordDreamOutcome({
            journal: {
              dreamDay: day, status: "failed", rangeStartAt: 0, rangeEndAt: 0, messageCount: 0, chunkCount: 0, summary: "", entryCount: 0,
              runtimeRunIds: [], errorText: error instanceof Error ? error.message : String(error),
            },
            cursor: null,
            now: this.#now(),
          });
        } catch { /* the next tick retries */ }
      }
      return;
    }
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopping = true;
    await this.#pending;
  }
}
