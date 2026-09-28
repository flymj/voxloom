import type { AgentAnnouncement } from "../announcements/model.ts";
import type { ConversationInstallation } from "../domain.ts";
import { localDayKey } from "../dream/dream-service.ts";
import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { MemoryDigestRow } from "./memory-digest-store.ts";
import { drainMemoryOutbox } from "./memory-outbox.ts";

/**
 * Group memory M5 daily digest, orchestration (plan 2.10.2 M5 "每日汇总").
 *
 * - DreamScheduler ticks call `tick`: for every installation in `digest`
 *   mode that is active and enabled, the digest for yesterday (local day,
 *   same as Dream) is planned once, and each workspace's outbox is drained
 *   (mode A trigger "DreamScheduler 的每次 tick").
 * - AnnouncementScheduler calls `validateDelivery` right before sending a
 *   `memory_digest` announcement (the four pre-delivery checks) and
 *   `delivered` after the send succeeded.
 */

export type DigestDeliveryDecision =
  | { deliver: true; candidateIds: string[] }
  | { deliver: false; reason: string };

/** Local midnight of the day containing `now` (cutoff_at of yesterday's digest). */
export function localMidnight(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export class MemoryDigestService {
  constructor(
    private readonly registry: Registry,
    private readonly workspaces: Pick<WorkspaceManager, "open">,
  ) {}

  /** Plans yesterday's digest for one installation; null when the conditions do not hold. */
  planFor(installation: ConversationInstallation, now: number): MemoryDigestRow | null {
    if (this.registry.memoryPrompts(installation.installationId) !== "digest") return null;
    if (!installation.enabled || installation.state !== "active") return null;
    const cutoffAt = localMidnight(now);
    if (now < cutoffAt) return null;
    const digestDay = localDayKey(cutoffAt - 1);
    const store = this.workspaces.open(installation);
    const { row } = store.memoryDigests().plan({ digestDay, cutoffAt, bindingEpoch: installation.bindingEpoch, now });
    this.#drain(store, now);
    return store.memoryDigests().get(digestDay) ?? row;
  }

  tick(now: number): void {
    for (const installation of this.registry.listInstallations()) {
      try {
        this.planFor(installation, now);
        this.#drain(this.workspaces.open(installation), now);
      } catch {
        // Isolated per installation; the next tick retries.
      }
    }
  }

  #drain(store: WorkspaceStore, now: number): void {
    try {
      drainMemoryOutbox(store, this.registry, now);
    } catch {
      // Retried by the next tick or the hourly maintenance pass.
    }
  }

  #context(announcement: AgentAnnouncement): { installation: ConversationInstallation; store: WorkspaceStore } | null {
    const target = announcement.targets[0];
    if (target === undefined || target.kind !== "conversation") return null;
    const installation = this.registry.getInstallation(target.installationId);
    if (installation === null) return null;
    return { installation, store: this.workspaces.open(installation) };
  }

  /**
   * The four checks, in order. Checks 1–3 cancel the row for good; check 4
   * alone regenerates it from the entries still valid (`r<n+1>`), or ends it
   * as `skipped_empty`. The caller cancels the announcement in the registry
   * afterwards; a crash in between is caught again on the next claim because
   * the row no longer points at this announcement.
   */
  validateDelivery(announcement: AgentAnnouncement, now: number): DigestDeliveryDecision {
    const context = this.#context(announcement);
    if (context === null) return { deliver: false, reason: "installation_missing" };
    const { installation, store } = context;
    const digests = store.memoryDigests();
    const row = digests.byAnnouncement(announcement.announcementId);
    if (row === null || row.status !== "queued") return { deliver: false, reason: "not_current_revision" };
    const refusal = this.registry.memoryPrompts(installation.installationId) !== "digest" ? "memory_prompts_changed"
      : installation.bindingEpoch !== row.bindingEpoch ? "binding_epoch_changed"
      : installation.state !== "active" || !installation.enabled ? "installation_inactive"
      : null;
    if (refusal !== null) {
      digests.cancel(announcement.announcementId, refusal, now);
      return { deliver: false, reason: refusal };
    }
    const valid = digests.stillValid(row.candidateRefs, now);
    if (valid.length === row.candidateRefs.length) return { deliver: true, candidateIds: valid.map(ref => ref.candidate_id) };
    digests.regenerate(announcement.announcementId, now);
    return { deliver: false, reason: "candidates_changed" };
  }

  /** After the registry cancelled the refused announcement: push a regenerated revision at once. */
  afterCancel(announcement: AgentAnnouncement, now: number): void {
    const context = this.#context(announcement);
    if (context !== null) this.#drain(context.store, now);
  }

  delivered(announcement: AgentAnnouncement, now: number): string[] {
    const context = this.#context(announcement);
    if (context === null) return [];
    const digests = context.store.memoryDigests();
    const row = digests.byAnnouncement(announcement.announcementId);
    digests.markDelivered(announcement.announcementId, now);
    return row?.candidateRefs.map(ref => ref.candidate_id) ?? [];
  }
}
