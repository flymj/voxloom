/**
 * Observed track record of an Agent as a delegation target (design 2026-11-12 §6): one aggregate over the last 30 days, read from
 * the collaboration store's `agent_calls` rows. Nothing is written for it.
 *
 * What the numbers mean. A call counts only once it has settled with the target's own outcome:
 *  - `completed` -> handled, completed;  `failed` -> handled, failed;
 *  - `cancelled` (the caller stopped it, or its parent ended) and `unknown` (the submission never provably reached the target)
 *    say nothing about the target and are not counted anywhere; calls still in flight are not handled yet.
 * `medianSeconds` is the median of (last update - creation) over the completed calls, so it includes time spent waiting for input.
 * `lastActiveAt` is the latest settlement. The window is on the settlement time. Without a handled call there is no record.
 *
 * What it cannot see. Only delegations from other Agents (agent_call) are recorded as rows with an outcome; a task a person gave
 * the Agent directly keeps its outcome in a per-task event log, not in a table, so it is not part of these numbers. The control
 * store is shared by all accounts, so a shared Agent's delegations count whoever initiated them; remote (A2A) targets have no record.
 */
import type { AgentPeerCard } from "../agent-capability.ts";
import type { AgentCallRecord, TargetOutcomes } from "./collaboration-store.ts";
import type { AgentCallState } from "./agent-call-protocol.ts";

export const AGENT_RECORD_WINDOW_DAYS = 30;
export const AGENT_RECORD_CACHE_MS = 60_000;
export const AGENT_RECORD_CACHE_MAX = 512;
const DAY_MS = 86_400_000;

export type AgentRecord = NonNullable<AgentPeerCard["record"]>;
export interface AgentRef { ownerAccountId: string; agentId: string }
export interface AgentRecordSource {
  targetOutcomes(targets: readonly AgentRef[], since: number): TargetOutcomes[];
  recentCallsTo(target: AgentRef, limit: number): AgentCallRecord[];
}

const keyOf = (ref: AgentRef): string => `${ref.ownerAccountId}\u0000${ref.agentId}`;

/** The records of `targets` (null where there is nothing handled in the window), in order, from one pass over the store. */
export function agentRecordsOf(source: Pick<AgentRecordSource, "targetOutcomes">, targets: readonly AgentRef[], now: number): Array<AgentRecord | null> {
  const found = new Map(source.targetOutcomes(targets, now - AGENT_RECORD_WINDOW_DAYS * DAY_MS).map(row => [keyOf(row), row] as const));
  return targets.map(target => {
    const row = found.get(keyOf(target));
    const handled = row === undefined ? 0 : row.completed + row.failed;
    if (row === undefined || handled === 0) return null;
    return { windowDays: 30, handled, completed: row.completed, failed: row.failed,
      medianSeconds: row.medianMs === null ? null : Math.round(row.medianMs / 1000), lastActiveAt: new Date(row.lastActiveAt).toISOString() };
  });
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round(seconds / 360) / 10;
  return `${hours} 小时`;
}

/** The one-line form shown to a lead: counts always, a completion rate only from five handled calls on, the median when there is one. */
export function agentRecordLine(record: AgentRecord): string {
  const rate = record.handled >= 5 ? `（${Math.round(record.completed * 100 / record.handled)}%）` : "";
  return `近${record.windowDays}天被委派 ${record.handled} 次，完成 ${record.completed}${rate}，失败 ${record.failed}`
    + (record.medianSeconds === null ? "" : `，中位 ${duration(record.medianSeconds)}`);
}

/** A short cache over `agentRecordsOf`, keyed by owner and Agent; misses of one listing are fetched together. Absent records are cached too. */
export class AgentRecordReader {
  readonly #cache = new Map<string, { at: number; record: AgentRecord | null }>();
  constructor(private readonly source: Pick<AgentRecordSource, "targetOutcomes">, private readonly options: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}) {}

  /** Never throws: a store that cannot answer yields no record. */
  recordsOf(targets: readonly AgentRef[]): Array<AgentRecord | null> {
    const now = (this.options.now ?? Date.now)(), ttl = this.options.ttlMs ?? AGENT_RECORD_CACHE_MS, max = this.options.maxEntries ?? AGENT_RECORD_CACHE_MAX;
    const known = new Map<string, AgentRecord | null>();
    const missing = new Map<string, AgentRef>();
    for (const target of targets) {
      const hit = this.#cache.get(keyOf(target));
      if (hit !== undefined && hit.at <= now && now - hit.at < ttl) known.set(keyOf(target), hit.record);
      else missing.set(keyOf(target), target);
    }
    if (missing.size > 0) {
      const list = [...missing.values()];
      try {
        const fresh = agentRecordsOf(this.source, list, now);
        list.forEach((target, index) => {
          known.set(keyOf(target), fresh[index]!);
          this.#cache.delete(keyOf(target));
          this.#cache.set(keyOf(target), { at: now, record: fresh[index]! });
        });
        for (const [key, entry] of this.#cache) if (now - entry.at >= ttl) this.#cache.delete(key);
        while (this.#cache.size > max) this.#cache.delete(this.#cache.keys().next().value!);
      } catch { /* no record is better than a failed listing */ }
    }
    return targets.map(target => known.get(keyOf(target)) ?? null);
  }
  /** Drops what is cached for one Agent, e.g. because one of its calls just settled. */
  forget(target: AgentRef): void { this.#cache.delete(keyOf(target)); }
  recordOf(target: AgentRef): AgentRecord | null { return this.recordsOf([target])[0]!; }
}

export const AGENT_OWNER_RECENT_MAX = 20;
export interface AgentOwnerRecentCall {
  callId: string; at: number; state: AgentCallState; durationSeconds: number | null;
  /** Only for a call the owner initiated; a delegation another account started shows state, time and duration only. */
  callerAgentName: string | null;
  /** The delegating task, which the owner can open; null for a call another account initiated. */
  taskId: string | null;
}
export interface AgentOwnerRecord { record: AgentRecord | null; recent: AgentOwnerRecentCall[] }

/** What the owner of an Agent sees on its page: the aggregate plus its newest delegated calls. */
export function agentOwnerRecord(source: AgentRecordSource, owner: AgentRef & { now: number }, callerName: (caller: AgentRef) => string | null): AgentOwnerRecord {
  const settled: readonly AgentCallState[] = ["completed", "failed", "cancelled"];
  return {
    record: agentRecordsOf(source, [owner], owner.now)[0]!,
    recent: source.recentCallsTo(owner, AGENT_OWNER_RECENT_MAX).map(call => {
      const own = call.userId === owner.ownerAccountId;
      let name: string | null = null;
      if (own) { try { name = callerName({ ownerAccountId: call.callerOwnerAccountId, agentId: call.callerAgentId }); } catch { /* the call is still listed */ } }
      return { callId: call.callId, at: call.createdAt, state: call.state,
        durationSeconds: settled.includes(call.state) ? Math.round(Math.max(call.updatedAt - call.createdAt, 0) / 1000) : null,
        callerAgentName: name, taskId: own ? call.parentRequestId : null };
    }),
  };
}
