import type { TwinIdentity, TwinGroup } from "./model.ts";
import type { TwinDeliveryAuthority, TwinDraft } from "./model.ts";
import type { TwinTransportRecord } from "./dws-port.ts";
import type { TwinStore } from "./store.ts";

export type TwinMessage = Extract<TwinTransportRecord, { type: "message" | "mention" }>;
export type TwinTaskResult = {
  status: string; text: string | null; reason?: string | null;
  /** Visual task outcome while `closing` still holds the admission lock for executor cleanup. */
  terminalStatus?: "completed" | "failed" | "cancelled";
};
/** A host-only seam; no authority object is accepted from HTTP or model text. */
export interface TwinAdmissionPort {
  admit(input: { group: TwinGroup; trigger: TwinMessage; context: readonly TwinMessage[] }): Promise<{ taskId: string }>;
  cancel(taskId: string, reason: string): Promise<void>;
  result(taskId: string): Promise<TwinTaskResult>;
  /** Resume only a persisted, current task with no previously reserved runtime slot. */
  resume?(taskId: string): Promise<void>;
  /** Refresh full knowledge/source equivalence before an approval, resumed draft or protected read. */
  refresh?(taskId: string): Promise<boolean>;
  /** Reclaim in-memory proof only when durable active/delivery state no longer needs it. */
  release?(taskId: string): void;
  isCurrent?(taskId: string): boolean;
  /** Synchronous host proof of the closed completed task and its exact captured final-result digest. */
  isResultCurrent?(taskId: string, digest: string): boolean;
  isNoticeCurrent?(draft: TwinDraft): boolean;
  isIdentityCurrent?(identity: TwinIdentity): boolean;
  currentAgent?(identity: TwinIdentity): { agentId: string; revision: number } | null;
  /** Original immutable admission, not a reconstruction from current configuration. */
  snapshot?(taskId: string): TwinDeliveryAuthority;
}
export class TwinAdmissionInvalidError extends Error {
  constructor(readonly reason: "agent_unavailable" | "agent_changed" | "identity_changed" | "resource_changed" | "resource_unavailable") { super(reason); }
}

/** The result owner must durably persist its draft before calling complete; no send occurs here. */
export class TwinTriggerConsumer {
  private retentionStop: (() => void) | null = null;
  private retentionWork: Promise<void> | null = null;
  private stopping = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  constructor(private readonly store: TwinStore, private readonly identity: TwinIdentity, private readonly admission: TwinAdmissionPort, private readonly options: { resourceNotices?: boolean } = {}) {}

  private assertRunning(): void { if (this.stopping) throw new Error("twin_consumer_stopped"); }
  private run<T>(work: () => Promise<T>): Promise<T> {
    this.assertRunning();
    // Register before invoking host callbacks, including callbacks that initiate shutdown.
    const pending = Promise.resolve().then(work);
    this.inFlight.add(pending);
    void pending.then(() => this.inFlight.delete(pending), () => this.inFlight.delete(pending));
    return pending;
  }

  /** Returns the accepted task identity; active() also restores it after a process restart. */
  async consumeNext(now?: number): Promise<{ conversationId: string; messageId: string; senderId: string; taskId: string } | null> {
    return this.run(() => this.consumeNextInternal(now));
  }
  private async consumeNextInternal(now?: number): Promise<{ conversationId: string; messageId: string; senderId: string; taskId: string } | null> {
    const clock = now === undefined ? Date.now : () => now;
    const claim = this.store.claimTrigger(this.identity, clock(), 300_000);
    if (!claim) return null;
    try {
      const group = this.store.listGroups(this.identity.ownerAccountId).find(item => item.enabled && item.conversationId === claim.record.conversationId && JSON.stringify(item.identity) === JSON.stringify(this.identity));
      if (!group) throw new Error("twin_group_unavailable");
      const result = await this.admission.admit({ group, trigger: claim.record, context: this.store.context(this.identity, group.conversationId) });
      this.store.markTriggerAdmitted(this.identity, claim.token, result.taskId, clock());
      this.store.settleTrigger(this.identity, claim.token, clock());
      return { conversationId: group.conversationId, messageId: claim.record.messageId, senderId: claim.record.senderId, taskId: result.taskId };
    } catch (error) {
      try {
        if (error instanceof TwinAdmissionInvalidError && this.options.resourceNotices && (error.reason === "resource_changed" || error.reason === "resource_unavailable")) this.store.refuseWithNotice(this.identity, claim.token, error.reason, clock());
        else if (error instanceof TwinAdmissionInvalidError) this.store.cancelTrigger(this.identity, claim.token, error.reason, clock());
        else this.store.releaseTrigger(this.identity, claim.token, clock());
      } catch { /* revocation or lease expiry preserves the durable task */ }
      throw error;
    }
  }

  active() { this.assertRunning(); return this.store.activeTriggers(this.identity); }
  /** Includes older generations so a replacement supervisor can cancel and acknowledge them. */
  recoverActive() { this.assertRunning(); return this.store.activeForOwner(this.identity.ownerAccountId); }
  reconcilePending(now = Date.now()): void {
    this.assertRunning();
    if (this.admission.isIdentityCurrent && !this.admission.isIdentityCurrent(this.identity)) { this.store.invalidatePendingIdentity(this.identity, now); return; }
    if (this.admission.currentAgent) this.store.invalidatePendingAgents(this.identity, this.admission.currentAgent(this.identity), now);
  }
  /** Revocation cancels the original run; the active lock stays until the result owner acknowledges closure. */
  async reconcileActive(allowed: () => boolean = () => true): Promise<void> {
    return this.run(() => this.reconcileActiveInternal(allowed));
  }
  private async reconcileActiveInternal(allowed: () => boolean): Promise<void> {
    if (!this.admission.isCurrent) return;
    for (const active of this.store.activeForOwner(this.identity.ownerAccountId)) {
      if (!allowed()) return;
      this.store.settleAdmittedTrigger(active.identity, active.conversationId, active.taskId);
      if (!this.admission.isCurrent(active.taskId)) await this.admission.cancel(active.taskId, "authority_changed");
      else await this.admission.resume?.(active.taskId);
    }
  }
  /** Start an owner-scoped retention supervisor. The disposer clears the timer synchronously. */
  startRetention(): () => void {
    this.assertRunning();
    if (this.retentionStop !== null) return this.retentionStop;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      try {
        const now = Date.now();
        this.reconcilePending(now);
        this.store.expirePending(this.identity.ownerAccountId, now);
        if (this.retentionWork === null) {
          const pending = this.reconcileActive(() => !stopped).catch(() => {});
          this.retentionWork = pending;
          void pending.finally(() => { if (this.retentionWork === pending) this.retentionWork = null; });
        }
        const next = this.store.nextPendingExpiry(this.identity.ownerAccountId);
        timer = setTimeout(tick, next === null ? 60_000 : Math.max(1, Math.min(60_000, next - now)));
      } catch {
        timer = setTimeout(tick, 60_000);
      }
      timer.unref?.();
    };
    const stop = () => { stopped = true; if (timer !== null) clearTimeout(timer); if (this.retentionStop === stop) this.retentionStop = null; };
    this.retentionStop = stop;
    tick();
    return stop;
  }
  /** Fence all entry points, stop the timer and join every previously accepted operation. */
  async drain(): Promise<void> {
    this.stopping = true;
    this.retentionStop?.();
    await Promise.allSettled([...this.inFlight]);
  }
  /** Result retrieval can be retried; it never releases the group or sends a message. */
  async result(taskId: string): Promise<TwinTaskResult> {
    return this.run(() => this.resultInternal(taskId));
  }
  private async resultInternal(taskId: string): Promise<TwinTaskResult> {
    if (!this.store.activeForOwner(this.identity.ownerAccountId).some(item => item.taskId === taskId)) throw new Error("twin_task_not_active");
    return this.admission.result(taskId);
  }
  /** Only the trusted result owner calls this after its idempotent durable acknowledgement. */
  async complete(conversationId: string, taskId: string, acknowledgedStatus: "completed" | "failed" | "cancelled"): Promise<void> {
    return this.run(() => this.completeInternal(conversationId, taskId, acknowledgedStatus));
  }
  private async completeInternal(conversationId: string, taskId: string, acknowledgedStatus: "completed" | "failed" | "cancelled"): Promise<void> {
    const active = this.store.activeForOwner(this.identity.ownerAccountId).find(item => item.conversationId === conversationId && item.taskId === taskId);
    if (!active) throw new Error("twin_task_not_active");
    const result = await this.resultInternal(taskId);
    if (!["completed", "failed", "cancelled"].includes(acknowledgedStatus) || result.status !== acknowledgedStatus) throw new Error("twin_result_ack_stale");
    this.store.completeAdmittedTrigger(active.identity, conversationId, taskId);
  }
}
