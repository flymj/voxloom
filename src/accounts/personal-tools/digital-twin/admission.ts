import type { TwinIdentity, TwinGroup } from "./model.ts";
import type { TwinTransportRecord } from "./dws-port.ts";
import type { TwinStore } from "./store.ts";

export type TwinMessage = Extract<TwinTransportRecord, { type: "message" | "mention" }>;
export type TwinTaskResult = { status: string; text: string | null; reason?: string | null };
/** A host-only seam; no authority object is accepted from HTTP or model text. */
export interface TwinAdmissionPort {
  admit(input: { group: TwinGroup; trigger: TwinMessage; context: readonly TwinMessage[] }): Promise<{ taskId: string }>;
  cancel(taskId: string, reason: string): Promise<void>;
  result(taskId: string): Promise<TwinTaskResult>;
  isCurrent?(taskId: string): boolean;
  isIdentityCurrent?(identity: TwinIdentity): boolean;
  currentAgent?(identity: TwinIdentity): { agentId: string; revision: number } | null;
}
export class TwinAdmissionInvalidError extends Error {
  constructor(readonly reason: "agent_unavailable" | "agent_changed" | "identity_changed") { super(reason); }
}

/** The result owner must durably persist its draft before calling complete; no send occurs here. */
export class TwinTriggerConsumer {
  private retentionStop: (() => void) | null = null;
  private retentionWork: Promise<void> | null = null;
  constructor(private readonly store: TwinStore, private readonly identity: TwinIdentity, private readonly admission: TwinAdmissionPort) {}

  /** Returns the accepted task identity; active() also restores it after a process restart. */
  async consumeNext(now?: number): Promise<{ conversationId: string; messageId: string; senderId: string; taskId: string } | null> {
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
        if (error instanceof TwinAdmissionInvalidError) this.store.cancelTrigger(this.identity, claim.token, error.reason, clock());
        else this.store.releaseTrigger(this.identity, claim.token, clock());
      } catch { /* revocation or lease expiry preserves the durable task */ }
      throw error;
    }
  }

  active() { return this.store.activeTriggers(this.identity); }
  /** Includes older generations so a replacement supervisor can cancel and acknowledge them. */
  recoverActive() { return this.store.activeForOwner(this.identity.ownerAccountId); }
  reconcilePending(now = Date.now()): void {
    if (this.admission.isIdentityCurrent && !this.admission.isIdentityCurrent(this.identity)) { this.store.invalidatePendingIdentity(this.identity, now); return; }
    if (this.admission.currentAgent) this.store.invalidatePendingAgents(this.identity, this.admission.currentAgent(this.identity), now);
  }
  /** Revocation cancels the original run; the active lock stays until the result owner acknowledges closure. */
  async reconcileActive(allowed: () => boolean = () => true): Promise<void> {
    if (!this.admission.isCurrent) return;
    for (const active of this.recoverActive()) {
      if (!allowed()) return;
      this.store.settleAdmittedTrigger(active.identity, active.conversationId, active.taskId);
      if (!this.admission.isCurrent(active.taskId)) await this.admission.cancel(active.taskId, "authority_changed");
    }
  }
  /** Start an owner-scoped retention supervisor. The disposer clears the timer synchronously. */
  startRetention(): () => void {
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
  /** Lifecycle shutdown: no retention callback can touch the store after this resolves. */
  async drain(): Promise<void> { this.retentionStop?.(); await this.retentionWork; }
  /** Result retrieval can be retried; it never releases the group or sends a message. */
  async result(taskId: string): Promise<TwinTaskResult> {
    if (!this.recoverActive().some(item => item.taskId === taskId)) throw new Error("twin_task_not_active");
    return this.admission.result(taskId);
  }
  /** Only the trusted result owner calls this after its idempotent durable acknowledgement. */
  async complete(conversationId: string, taskId: string, acknowledgedStatus: "completed" | "failed" | "cancelled"): Promise<void> {
    const active = this.recoverActive().find(item => item.conversationId === conversationId && item.taskId === taskId);
    if (!active) throw new Error("twin_task_not_active");
    const result = await this.result(taskId);
    if (!["completed", "failed", "cancelled"].includes(acknowledgedStatus) || result.status !== acknowledgedStatus) throw new Error("twin_result_ack_stale");
    this.store.completeAdmittedTrigger(active.identity, conversationId, taskId);
  }
}
