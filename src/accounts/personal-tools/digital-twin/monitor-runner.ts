import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { TwinIdentity } from "./model.ts";
import type { TwinMessage } from "./admission.ts";
import type { TwinRouteResult } from "./routing.ts";
import type { TwinInstanceGroup } from "./instances.ts";
import { TwinInstances } from "./instances.ts";
import { monitorEvaluationId, type MonitorEvaluator } from "./monitor-model.ts";
import { TwinMonitorStore, type MonitorEvaluation } from "./monitor-store.ts";

export interface TwinMonitorRunnerOptions {
  identity?: TwinIdentity;
  store?: TwinMonitorStore;
  evaluator: MonitorEvaluator;
  maxConcurrentInbox: number;
  now: () => number;
  agentRevision?: (owner: string, agentId: string) => number | null;
  leaseMs?: number;
  scheduler?: { setTimeout: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout>; clearTimeout: (timer: ReturnType<typeof setTimeout>) => void };
}

export class TwinMonitorRunner {
  private readonly store: TwinMonitorStore;
  private readonly evaluator: MonitorEvaluator;
  private readonly maxConcurrentInbox: number;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly scheduler: { setTimeout: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout>; clearTimeout: (timer: ReturnType<typeof setTimeout>) => void };
  private readonly identity: TwinIdentity | undefined;
  private readonly workerId = randomUUID();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private wakeAt: number | null = null;
  private readonly inflight = new Set<string>();
  private readonly activeGroups = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly jobs = new Set<Promise<void>>();
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  constructor(private readonly db: Database, options: TwinMonitorRunnerOptions) {
    this.store = options.store ?? new TwinMonitorStore(db, options.agentRevision ?? (() => 1));
    this.evaluator = options.evaluator;
    this.maxConcurrentInbox = Math.max(1, Math.trunc(options.maxConcurrentInbox));
    this.now = options.now;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.scheduler = options.scheduler ?? { setTimeout, clearTimeout };
    this.identity = options.identity;
    this.schedule();
  }

  private groups(identity: TwinIdentity): TwinInstanceGroup[] {
    const instances = new TwinInstances(this.db, () => true);
    return instances.list(identity.ownerAccountId)
      .filter(instance => instance.archivedAt === null && JSON.stringify(instance.identity) === JSON.stringify(identity))
      .flatMap(instance => instances.listGroups(identity.ownerAccountId, instance.id))
      .filter(group => group.enabled && group.hostExecutionAuthorized && group.monitorEnabled);
  }

  private groupFor(evaluation: MonitorEvaluation): TwinInstanceGroup {
    const group = new TwinInstances(this.db, () => true).listGroups(evaluation.owner, evaluation.twinId).find(item => item.id === evaluation.groupId);
    if (!group) throw Error("CONFLICT");
    return group;
  }

  private inputFor(evaluation: MonitorEvaluation): { event: TwinMessage; context: TwinMessage[] } {
    const scope = [evaluation.twinId, evaluation.identityJson, evaluation.conversationId] as const;
    const trigger = this.db.query<{ id: number; message_json: string; context_epoch: string }, [string, string, string, string, string]>(`
      SELECT c.id,c.message_json,c.context_epoch FROM twin_instance_context c JOIN twin_groups g
      ON g.id=? AND g.twin_id=c.twin_id AND g.identity_json=c.identity_json AND g.conversation_id=c.conversation_id
      AND g.context_epoch=c.context_epoch
      WHERE c.twin_id=? AND c.identity_json=? AND c.conversation_id=? AND c.message_id=?
    `).get(evaluation.groupId, ...scope, evaluation.messageId);
    if (!trigger) throw Error("CONFLICT");
    const event = JSON.parse(trigger.message_json) as TwinMessage;
    const rows = this.db.query<{ message_json: string }, [string, string, string, string, number, number | null, number | null]>(`
      SELECT message_json FROM twin_instance_context
      WHERE twin_id=? AND identity_json=? AND conversation_id=? AND context_epoch=? AND id<?
        AND (? IS NULL OR COALESCE(json_extract(message_json,'$.at'),0)<=?)
      ORDER BY id DESC LIMIT 12
    `).all(...scope, trigger.context_epoch, trigger.id, event.at ?? null, event.at ?? null);
    return { event, context: rows.reverse().map(row => JSON.parse(row.message_json) as TwinMessage) };
  }

  private originalTrigger(group: TwinInstanceGroup, event: TwinMessage): boolean {
    const identityJson = JSON.stringify(group.identity), owner = group.identity.ownerAccountId;
    return !!this.db.query("SELECT 1 FROM twin_instance_triggers WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?")
      .get(group.twinId, identityJson, event.conversationId, event.messageId)
      || !!this.db.query("SELECT 1 FROM twin_instance_active WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?")
        .get(group.twinId, identityJson, event.conversationId, event.messageId)
      || !!this.db.query(`SELECT 1 FROM personal_requests WHERE user_id=? AND json_extract(source_json,'$.provider')='digital_twin'
        AND json_extract(source_json,'$.digitalTwin.twinId')=? AND (json_extract(source_json,'$.messageId')=? OR EXISTS(
          SELECT 1 FROM json_each(COALESCE(json_extract(source_json,'$.digitalTwin.batchMessageIds'),'[]')) WHERE value=?
        ))`)
        .get(owner, group.twinId, event.messageId, event.messageId);
  }

  observe(identity: TwinIdentity, event: TwinMessage, routed: TwinRouteResult, selfOpenDingTalkId: string): void {
    if (this.stopping || routed.state === "pending_body") return;
    const now = this.now();
    for (const group of this.groups(identity).filter(item => item.conversationId === event.conversationId)) {
      const evaluationId = monitorEvaluationId(group.twinId, JSON.stringify(group.identity), event.conversationId, event.messageId);
      if (this.inflight.has(evaluationId)) continue;
      const original = routed.recipients.some(target => target.twinId === group.twinId && target.groupId === group.id)
        || routed.state === "routed_alias" || this.originalTrigger(group, event);
      if (original) { this.store.skip(group, event, "skipped_triggered", "original_trigger_exists", now); continue; }
      if (routed.state === "expired" || (routed.state === "suppressed" && routed.expiresAt > 0 && routed.expiresAt <= now)) {
        this.store.skip(group, event, "ignored", "message_expired", now); continue;
      }
      if (event.type !== "message" || event.text.trim() === "") { this.store.skip(group, event, "ignored", "not_text", now); continue; }
      if (event.senderId === selfOpenDingTalkId && !group.selfTriggerEnabled) { this.store.skip(group, event, "ignored", "self_message", now); continue; }
      this.store.enqueue(group, event, now);
      this.schedule();
    }
  }

  private schedule(): void {
    if (!this.stopping) queueMicrotask(() => this.pump());
  }

  private pump(): void {
    if (this.stopping) return;
    const groups = this.identity === undefined
      ? this.db.query("SELECT twin_id,id FROM twin_groups WHERE monitor_enabled=1 AND enabled=1 AND host_execution_authorized=1 ORDER BY id").all() as Array<{twin_id:string;id:string}>
      : this.groups(this.identity).map(group => ({ twin_id: group.twinId, id: group.id }));
    for (const group of groups) {
      if (this.jobs.size >= this.maxConcurrentInbox) break;
      if (this.activeGroups.has(group.id)) continue;
      const leaseOwner = `${this.workerId}-${this.jobs.size}`;
      const lease = this.store.claimNext(group.twin_id, group.id, this.now(), leaseOwner, this.leaseMs);
      if (!lease) continue;
      this.inflight.add(lease.evaluationId);
      this.activeGroups.add(group.id);
      const controller = new AbortController();
      this.controllers.set(lease.evaluationId, controller);
      const job = this.run(lease, controller).finally(() => {
        this.jobs.delete(job);
        this.inflight.delete(lease.evaluationId);
        this.activeGroups.delete(group.id);
        this.controllers.delete(lease.evaluationId);
        this.schedule();
      });
      this.jobs.add(job);
    }
    this.scheduleTimer();
  }

  private nextDue(): number | null {
    let next: number | null = null;
    const groups = this.identity === undefined
      ? this.db.query("SELECT twin_id,id FROM twin_groups WHERE monitor_enabled=1 AND enabled=1 AND host_execution_authorized=1").all() as Array<{twin_id:string;id:string}>
      : this.groups(this.identity).map(group => ({ twin_id: group.twinId, id: group.id }));
    for (const group of groups) {
      const row = this.db.query("SELECT min(next_attempt_at) AS next FROM twin_monitor_evaluations WHERE twin_id=? AND group_id=? AND state='pending'")
        .get(group.twin_id, group.id) as { next: number | null } | null;
      if (row?.next !== null && row?.next !== undefined && (next === null || row.next < next) && (row.next > this.now() || this.jobs.size === 0) && !this.activeGroups.has(group.id)) next = row.next;
    }
    return next;
  }

  private scheduleTimer(): void {
    const next = this.nextDue();
    if (next === null || this.stopping) {
      if (this.timer) this.scheduler.clearTimeout(this.timer);
      this.timer = null; this.wakeAt = null; return;
    }
    if (this.wakeAt === next) return;
    if (this.timer) this.scheduler.clearTimeout(this.timer);
    this.wakeAt = next;
    this.timer = this.scheduler.setTimeout(() => { this.timer = null; this.wakeAt = null; this.schedule(); }, Math.max(25, next - this.now()));
    this.timer.unref?.();
  }

  private async run(lease: MonitorEvaluation, controller: AbortController): Promise<void> {
    try {
      const { event, context } = this.inputFor(lease);
      const decision = await this.evaluator.evaluate(this.groupFor(lease), event, controller.signal, context);
      if (this.stopping || controller.signal.aborted) { this.store.release(lease.evaluationId, lease.leaseOwner!, this.now()); return; }
      if (decision.decision === "ignore") this.store.ignore(lease.evaluationId, lease.leaseOwner!, decision.reason, this.now());
      else this.store.queueMatched(lease.evaluationId, lease.leaseOwner!, decision.reason, this.now());
    } catch (error) {
      const state = this.store.get(lease.evaluationId)?.state;
      if (state === "skipped_stale" || state === "skipped_triggered" || state === "queued" || state === "ignored") return;
      if (this.stopping || controller.signal.aborted) { this.store.release(lease.evaluationId, lease.leaseOwner!, this.now()); return; }
      this.store.recordFailure(lease.evaluationId, lease.leaseOwner!, error instanceof Error ? error.message : "monitor_completion_failed", this.now());
    }
  }

  async drain(): Promise<void> {
    this.pump();
    while (this.jobs.size > 0) {
      await Promise.allSettled([...this.jobs]);
      this.pump();
    }
  }

  retry(evaluationId: string): MonitorEvaluation {
    if (this.stopping) throw Error("twin_monitor_stopped");
    const existing = this.store.get(evaluationId);
    if (this.identity && existing && existing.owner !== this.identity.ownerAccountId) throw Error("CONFLICT");
    const evaluation = this.store.retry(evaluationId, this.now(), this.identity ? { owner: this.identity.ownerAccountId, twinId: existing?.twinId ?? "" } : undefined);
    this.schedule();
    return evaluation;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    if (this.timer) this.scheduler.clearTimeout(this.timer);
    this.timer = null; this.wakeAt = null;
    for (const controller of this.controllers.values()) controller.abort();
    this.stopPromise = this.drain();
    return this.stopPromise;
  }
}
