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
  | { deliver: false; reason: string; retry?: true };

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
        const store = this.workspaces.open(installation);
        this.#drain(store, now);
        this.#reconcile(store, now);
      } catch {
        // Isolated per installation; the next tick retries.
      }
    }
  }

  /**
   * Safety net for the mode A interleaving (Codex B2): a row settled as
   * queued while its announcement was cancelled in the registry (possible
   * with rows written before this fix) would never be sent. It is treated
   * like a failed check 4: the next revision lists what is still valid.
   */
  #reconcile(store: WorkspaceStore, now: number): void {
    const announcements = this.registry.announcements();
    let regenerated = false;
    for (const row of store.memoryDigests().queued()) {
      if (row.announcementId === null) continue;
      if (announcements.get(row.announcementId)?.status !== "cancelled") continue;
      store.memoryDigests().regenerate(row.announcementId, now);
      regenerated = true;
    }
    if (regenerated) this.#drain(store, now);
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
    const stores = this.registry.listInstallationWorkspaces(installation.installationId)
      .map(identity => this.workspaces.open(identity));
    const store = stores.find(candidate => candidate.memoryDigests().byAnnouncement(announcement.announcementId) !== null)
      ?? stores.find(candidate => {
        const commandId = this.registry.announcements().listEvents(announcement.announcementId)
          .find(event => event.type === "draft_created")?.commandId;
        return commandId !== undefined && candidate.memoryDigests().byCommand(commandId) !== null;
      });
    return { installation, store: store ?? this.workspaces.open(installation) };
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
    let row = digests.byAnnouncement(announcement.announcementId);
    if (row === null) {
      // Codex B2: the registry created this announcement (mode A step 3) but
      // the workspace has not settled it yet (step 4). That is a recoverable
      // intermediate state, not an old revision: settle that one command now,
      // ignoring its backoff, and look again. Only a row that points at a
      // different command, or none, makes this announcement obsolete.
      const commandId = this.registry.announcements().listEvents(announcement.announcementId)
        .find(event => event.type === "draft_created")?.commandId;
      const pending = commandId === undefined ? null : digests.byCommand(commandId);
      if (pending !== null && pending.status === "planned") {
        // Codex re-review P3: once the command is dead (OUTBOX_MAX_ATTEMPTS)
        // no settle will ever come; retrying would loop forever. Cancel it
        // instead (the dead command stays visible in doctor).
        if (store.deadMemoryCommandIds().includes(commandId!)) return { deliver: false, reason: "settle_dead" };
        try {
          drainMemoryOutbox(store, this.registry, now, { only: commandId! });
        } catch {
          // Fall through to the retry below.
        }
        row = digests.byAnnouncement(announcement.announcementId);
        if (row === null) return { deliver: false, reason: "awaiting_settle", retry: true };
      }
    }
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

  /**
   * Marks the day delivered and returns the listed entry IDs, or null when
   * the announcement no longer maps to a digest row (then nothing is kept
   * locally: without refs a forget could not reach the copy).
   */
  delivered(announcement: AgentAnnouncement, now: number): string[] | null {
    const context = this.#context(announcement);
    if (context === null) return null;
    const digests = context.store.memoryDigests();
    const row = digests.byAnnouncement(announcement.announcementId);
    digests.markDelivered(announcement.announcementId, now);
    return row === null ? null : row.candidateRefs.map(ref => ref.candidate_id);
  }
}
