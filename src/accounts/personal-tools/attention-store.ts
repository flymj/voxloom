/**
 * Durable state of the pacing policy (attention-policy.ts) in the personal control database. Additive tables created
 * idempotently, like the other late stores, so the pinned control schema version does not move.
 *
 * - `attention_policies`: the settings, per Agent (default for its proactive work) and per schedule (override).
 * - `attention_items`: one row per recurring-schedule notify that reached the delivery edge: its text digest, whether it waits
 *   (quiet hours, merge window), was claimed by a combined message, suppressed, merged or delivered.
 * - `attention_told`: the digest of the last CONFIRMED delivery per (destination, task family). Written only when a send is
 *   confirmed at the terminal, never from model text.
 */
import type { Database } from "bun:sqlite";
import { applyAttentionPolicy, DEFAULT_ATTENTION_POLICY, attentionPolicySchema, type AttentionPolicy } from "./attention-policy.ts";
import type { ScheduleDestination } from "./schedule-store.ts";

export type AttentionItemState = "ready" | "deferred" | "claimed" | "suppressed" | "merged" | "delivered";
export interface AttentionItem {
  scheduleId: string; scheduledFor: number; userId: string; destinationKey: string; family: string; digest: string; body: string; label: string;
  intakeId: string; arrivedAt: number; state: AttentionItemState; until: number | null; leadScheduleId: string | null; leadScheduledFor: number | null; waitTraced: boolean;
}
export const ATTENTION_BODY_MAX_CHARS = 4_000;

interface ItemRow {
  schedule_id: string; scheduled_for: number; user_id: string; destination_key: string; family: string; digest: string; body: string; label: string;
  intake_id: string; arrived_at: number; state: AttentionItemState; until: number | null; lead_schedule_id: string | null; lead_scheduled_for: number | null; wait_traced: number;
}
const item = (row: ItemRow): AttentionItem => ({ scheduleId: row.schedule_id, scheduledFor: row.scheduled_for, userId: row.user_id, destinationKey: row.destination_key,
  family: row.family, digest: row.digest, body: row.body, label: row.label, intakeId: row.intake_id, arrivedAt: row.arrived_at, state: row.state, until: row.until,
  leadScheduleId: row.lead_schedule_id, leadScheduledFor: row.lead_scheduled_for, waitTraced: row.wait_traced === 1 });

/** Where a result goes, independent of consent records: two schedules into the same chat or the same person share it. */
export function destinationKey(destination: ScheduleDestination): string {
  if (destination.kind === "agent_thread") return `agent_thread|${destination.conversationId}`;
  if (destination.kind !== "conversation") return "task_page";
  return destination.deliveryTarget === "initiator"
    ? `${destination.connectionId}|direct|${destination.recipient.subjectId}`
    : `${destination.connectionId}|${destination.conversationKind}|${destination.conversationId}`;
}

export class AttentionStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS attention_policies (
      scope TEXT NOT NULL CHECK(scope IN ('agent','schedule')), key TEXT NOT NULL, user_id TEXT NOT NULL, policy_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(scope,key));
    CREATE TABLE IF NOT EXISTS attention_items (
      schedule_id TEXT NOT NULL, scheduled_for INTEGER NOT NULL, user_id TEXT NOT NULL, destination_key TEXT NOT NULL, family TEXT NOT NULL, digest TEXT NOT NULL,
      body TEXT NOT NULL, label TEXT NOT NULL, intake_id TEXT NOT NULL, arrived_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('ready','deferred','claimed','suppressed','merged','delivered')), until INTEGER,
      lead_schedule_id TEXT, lead_scheduled_for INTEGER, wait_traced INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(schedule_id,scheduled_for));
    CREATE INDEX IF NOT EXISTS attention_items_destination ON attention_items(user_id,destination_key,state);
    CREATE TABLE IF NOT EXISTS attention_told (
      destination_key TEXT NOT NULL, family TEXT NOT NULL, digest TEXT NOT NULL, told_at INTEGER NOT NULL, PRIMARY KEY(destination_key,family));`);
  }

  // ---- settings ----
  static agentKey(ownerAccountId: string, agentId: string): string { return `${ownerAccountId}:${agentId}`; }
  /** Stores the partial setting after validating it against the defaults; null clears it. Invalid values throw AttentionPolicyError. */
  setPolicy(scope: "agent" | "schedule", key: string, userId: string, patch: unknown | null, now: number): void {
    if (patch === null) { this.db.query("DELETE FROM attention_policies WHERE scope=? AND key=? AND user_id=?").run(scope, key, userId); return; }
    applyAttentionPolicy(DEFAULT_ATTENTION_POLICY, patch);
    this.db.query("INSERT INTO attention_policies(scope,key,user_id,policy_json,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(scope,key) DO UPDATE SET policy_json=excluded.policy_json,updated_at=excluded.updated_at WHERE user_id=excluded.user_id")
      .run(scope, key, userId, JSON.stringify(patch), now);
  }
  /** One layer's stored partial setting and its revision (the write time, strictly increasing per layer); null when the layer is unset. A stored value that no longer parses reads as unset. */
  layer(scope: "agent" | "schedule", key: string): { patch: Record<string, unknown>; revision: number } | null {
    const row = this.db.query<{ policy_json: string; updated_at: number }, [string, string]>("SELECT policy_json,updated_at FROM attention_policies WHERE scope=? AND key=?").get(scope, key);
    if (row === null) return null;
    try {
      const patch = JSON.parse(row.policy_json) as unknown;
      applyAttentionPolicy(DEFAULT_ATTENTION_POLICY, patch);
      return { patch: patch as Record<string, unknown>, revision: row.updated_at };
    } catch { return null; }
  }
  /**
   * Replaces one layer (null clears it) only while it is still at `expectedRevision` (0 = unset). Returns the layer's new revision (0 after a
   * clear), or "conflict" when it moved. The new revision is always above the previous one, so a stale expectation can never match again.
   */
  writeLayer(scope: "agent" | "schedule", key: string, userId: string, patch: Record<string, unknown> | null, now: number, expectedRevision?: number): { revision: number } | "conflict" {
    return this.db.transaction(() => {
      const current = this.db.query<{ updated_at: number; user_id: string }, [string, string]>("SELECT updated_at,user_id FROM attention_policies WHERE scope=? AND key=?").get(scope, key);
      if (current !== null && current.user_id !== userId) return "conflict" as const;
      if (expectedRevision !== undefined && expectedRevision !== (current?.updated_at ?? 0)) return "conflict" as const;
      if (patch === null) { this.setPolicy(scope, key, userId, null, now); return { revision: 0 }; }
      const revision = Math.max(now, (current?.updated_at ?? 0) + 1);
      this.setPolicy(scope, key, userId, patch, revision);
      return { revision };
    }).immediate();
  }
  /** defaults, then the Agent's setting, then the schedule's own. A stored value that no longer parses is skipped, never trusted. */
  policyFor(ownerAccountId: string, agentId: string, scheduleId: string): AttentionPolicy {
    let policy = DEFAULT_ATTENTION_POLICY;
    for (const [scope, key] of [["agent", AttentionStore.agentKey(ownerAccountId, agentId)], ["schedule", scheduleId]] as const) {
      const row = this.db.query<{ policy_json: string }, [string, string]>("SELECT policy_json FROM attention_policies WHERE scope=? AND key=?").get(scope, key);
      if (row === null) continue;
      try { policy = applyAttentionPolicy(policy, JSON.parse(row.policy_json)); } catch { /* ignore a setting that does not validate */ }
    }
    return attentionPolicySchema.parse(policy);
  }

  // ---- told ----
  told(destination: string, family: string): { digest: string; at: number } | null {
    const row = this.db.query<{ digest: string; told_at: number }, [string, string]>("SELECT digest,told_at FROM attention_told WHERE destination_key=? AND family=?").get(destination, family);
    return row === null ? null : { digest: row.digest, at: row.told_at };
  }

  // ---- items ----
  get(scheduleId: string, scheduledFor: number): AttentionItem | null {
    const row = this.db.query<ItemRow, [string, number]>("SELECT * FROM attention_items WHERE schedule_id=? AND scheduled_for=?").get(scheduleId, scheduledFor);
    return row === null ? null : item(row);
  }
  /** Idempotent: the first call fixes the digest, text and arrival time; later calls return the stored row. */
  arrive(input: { scheduleId: string; scheduledFor: number; userId: string; destinationKey: string; family: string; digest: string; body: string; label: string; intakeId: string; now: number }): AttentionItem {
    this.db.query(`INSERT OR IGNORE INTO attention_items(schedule_id,scheduled_for,user_id,destination_key,family,digest,body,label,intake_id,arrived_at,state) VALUES(?,?,?,?,?,?,?,?,?,?, 'ready')`)
      .run(input.scheduleId, input.scheduledFor, input.userId, input.destinationKey, input.family, input.digest,
        Array.from(input.body).slice(0, ATTENTION_BODY_MAX_CHARS).join(""), Array.from(input.label).slice(0, 80).join(""), input.intakeId, input.now);
    return this.get(input.scheduleId, input.scheduledFor)!;
  }
  /** `deferred` is used for quiet hours only (the stored `until` is honoured). Returns true when this call changed the row. */
  defer(scheduleId: string, scheduledFor: number, until: number): boolean {
    return this.db.query("UPDATE attention_items SET state='deferred',until=? WHERE schedule_id=? AND scheduled_for=? AND state IN ('ready','deferred') AND until IS NULL").run(until, scheduleId, scheduledFor).changes === 1;
  }
  markWaitTraced(scheduleId: string, scheduledFor: number): boolean {
    return this.db.query("UPDATE attention_items SET wait_traced=1 WHERE schedule_id=? AND scheduled_for=? AND wait_traced=0").run(scheduleId, scheduledFor).changes === 1;
  }
  recordTold(destination: string, family: string, digest: string, now: number): void {
    this.db.query("INSERT INTO attention_told(destination_key,family,digest,told_at) VALUES(?,?,?,?) ON CONFLICT(destination_key,family) DO UPDATE SET digest=excluded.digest,told_at=excluded.told_at")
      .run(destination, family, digest, now);
  }
  suppress(scheduleId: string, scheduledFor: number): void {
    this.db.query("UPDATE attention_items SET state='suppressed' WHERE schedule_id=? AND scheduled_for=? AND state IN ('ready','deferred')").run(scheduleId, scheduledFor);
  }

  /**
   * Other proactive results for the same destination (same person) around this one: running ones (a created occurrence with
   * nothing delivered and no item yet) and ones already waiting here. Both are counted inside the merge window around `arrivedAt`.
   */
  peers(self: AttentionItem, windowMs: number, now: number): { inFlight: number; ready: AttentionItem[] } {
    const low = self.scheduledFor - windowMs, high = self.scheduledFor + windowMs;
    const inFlight = this.db.query<{ destination_json: string | null; schedule_id: string; scheduled_for: number }, [string, number, number]>(
      `SELECT r.destination_json,r.schedule_id,r.scheduled_for FROM personal_schedule_runs r JOIN personal_schedules s USING(schedule_id)
       WHERE s.user_id=? AND r.outcome='created' AND r.delivery_outcome='pending' AND r.destination_json IS NOT NULL AND r.scheduled_for BETWEEN ? AND ?
       AND NOT EXISTS (SELECT 1 FROM attention_items i WHERE i.schedule_id=r.schedule_id AND i.scheduled_for=r.scheduled_for)`).all(self.userId, low, high)
      .filter(row => !(row.schedule_id === self.scheduleId && row.scheduled_for === self.scheduledFor) && this.#key(row.destination_json) === self.destinationKey
        && json(row.destination_json).kind === "conversation").length;
    const ready = this.db.query<ItemRow, [string, string, number, number, number, string]>(
      `SELECT i.* FROM attention_items i JOIN personal_schedule_runs r ON r.schedule_id=i.schedule_id AND r.scheduled_for=i.scheduled_for
       WHERE i.user_id=? AND i.destination_key=? AND i.arrived_at BETWEEN ? AND ? AND (i.state='ready' OR (i.state='deferred' AND i.until<=?)) AND r.delivery_outcome='pending'
       AND (i.schedule_id||':'||i.scheduled_for)!=? ORDER BY i.arrived_at,i.schedule_id`)
      .all(self.userId, self.destinationKey, self.arrivedAt - windowMs, self.arrivedAt + windowMs, now, `${self.scheduleId}:${self.scheduledFor}`);
    return { inFlight, ready: ready.map(item).filter(candidate => this.told(candidate.destinationKey, candidate.family)?.digest !== candidate.digest) };
  }
  #key(destinationJson: string | null): string {
    try { return destinationKey(json(destinationJson) as ScheduleDestination); } catch { return ""; }
  }
  /** The lead takes these items into its combined message. Each stays claimed until the lead's send is confirmed or released. */
  claim(lead: AttentionItem, members: readonly AttentionItem[]): void {
    this.db.transaction(() => {
      for (const member of members) {
        this.db.query("UPDATE attention_items SET state='claimed',lead_schedule_id=?,lead_scheduled_for=? WHERE schedule_id=? AND scheduled_for=? AND state IN ('ready','deferred')")
          .run(lead.scheduleId, lead.scheduledFor, member.scheduleId, member.scheduledFor);
      }
    }).immediate();
  }
  members(lead: { scheduleId: string; scheduledFor: number }, states: readonly AttentionItemState[] = ["claimed", "merged"]): AttentionItem[] {
    return this.db.query<ItemRow, [string, number]>(`SELECT * FROM attention_items WHERE lead_schedule_id=? AND lead_scheduled_for=? AND state IN (${states.map(s => `'${s}'`).join(",")}) ORDER BY arrived_at,schedule_id`)
      .all(lead.scheduleId, lead.scheduledFor).map(item);
  }
  /** The lead did not deliver: its members go back to waiting on their own. */
  release(lead: { scheduleId: string; scheduledFor: number }): AttentionItem[] {
    const members = this.members(lead, ["claimed"]);
    this.db.query("UPDATE attention_items SET state='ready',lead_schedule_id=NULL,lead_scheduled_for=NULL WHERE lead_schedule_id=? AND lead_scheduled_for=? AND state='claimed'").run(lead.scheduleId, lead.scheduledFor);
    return members;
  }
  /** A claimed member whose lead ended without delivering (paused, deleted, failed) returns to waiting by itself. */
  resolveClaim(member: AttentionItem): AttentionItemState {
    if (member.state !== "claimed" || member.leadScheduleId === null || member.leadScheduledFor === null) return member.state;
    const lead = this.db.query<{ delivery_outcome: string }, [string, number]>("SELECT delivery_outcome FROM personal_schedule_runs WHERE schedule_id=? AND scheduled_for=?").get(member.leadScheduleId, member.leadScheduledFor);
    if (lead !== null && lead.delivery_outcome === "pending") return "claimed";
    this.db.query("UPDATE attention_items SET state='ready',lead_schedule_id=NULL,lead_scheduled_for=NULL WHERE schedule_id=? AND scheduled_for=? AND state='claimed'").run(member.scheduleId, member.scheduledFor);
    return "ready";
  }
  /**
   * The terminal send of an item is confirmed: it becomes `delivered`, its claimed members become `merged` (their occurrence is
   * recorded `merged:<lead scheduledFor>`), and every digest is written to the told record. One transaction.
   */
  confirmDelivered(scheduleId: string, scheduledFor: number, now: number): AttentionItem[] {
    return this.db.transaction(() => {
      const lead = this.get(scheduleId, scheduledFor);
      if (lead === null) return [];
      const claimed = this.members(lead, ["claimed"]);
      this.db.query("UPDATE attention_items SET state='delivered' WHERE schedule_id=? AND scheduled_for=?").run(scheduleId, scheduledFor);
      const told = this.db.query("INSERT INTO attention_told(destination_key,family,digest,told_at) VALUES(?,?,?,?) ON CONFLICT(destination_key,family) DO UPDATE SET digest=excluded.digest,told_at=excluded.told_at");
      told.run(lead.destinationKey, lead.family, lead.digest, now);
      for (const member of claimed) {
        this.db.query("UPDATE attention_items SET state='merged' WHERE schedule_id=? AND scheduled_for=? AND state='claimed'").run(member.scheduleId, member.scheduledFor);
        this.db.query("UPDATE personal_schedule_runs SET delivery_outcome=?,send_key=NULL WHERE schedule_id=? AND scheduled_for=? AND delivery_outcome='pending'").run(`merged:${scheduledFor}`, member.scheduleId, member.scheduledFor);
        told.run(member.destinationKey, member.family, member.digest, now);
      }
      return claimed;
    }).immediate();
  }
}

function json(text: string | null): { kind?: string } & Record<string, unknown> {
  return text === null ? {} : JSON.parse(text) as { kind?: string } & Record<string, unknown>;
}
