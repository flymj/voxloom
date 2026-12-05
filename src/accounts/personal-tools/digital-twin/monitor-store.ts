import type { Database } from "bun:sqlite";
import type { TwinInstanceGroup } from "./instances.ts";
import type { TwinMessage } from "./admission.ts";
import { monitorEvaluationId, type TwinMonitorAction } from "./monitor-model.ts";
import { fail, integer } from "../control-validation.ts";

const DAY = 86_400_000;
const MAX_PENDING = 500;

export type MonitorState = "pending" | "ignored" | "skipped_triggered" | "skipped_stale" | "matched" | "queued" | "failed" | "overflow";

export interface MonitorEvaluation {
  evaluationId: string;
  owner: string;
  twinId: string;
  groupId: string;
  identityJson: string;
  conversationId: string;
  messageId: string;
  groupRevision: number;
  scopeFingerprint: string;
  monitorAction: TwinMonitorAction;
  state: MonitorState;
  reason: string | null;
  attempts: number;
  nextAttemptAt: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  taskId: string | null;
  createdAt: number;
  updatedAt: number;
}

type Row = {
  evaluation_id: string;
  owner: string;
  twin_id: string;
  group_id: string;
  identity_json: string;
  conversation_id: string;
  message_id: string;
  group_revision: number;
  scope_fingerprint: string;
  monitor_action: TwinMonitorAction;
  state: MonitorState;
  reason: string | null;
  attempts: number;
  next_attempt_at: number;
  lease_owner: string | null;
  lease_until: number | null;
  task_id: string | null;
  created_at: number;
  updated_at: number;
};

type Current = {
  revision: number;
  monitor_enabled: number;
  monitor_action: TwinMonitorAction;
  scope_json: string;
  identity_json: string;
  group_enabled: number;
  instance_enabled: number;
  archived_at: number | null;
  config_revision: number;
  agent_id: string;
  host_execution_authorized: number;
};

const view = (row: Row): MonitorEvaluation => ({
  evaluationId: row.evaluation_id,
  owner: row.owner,
  twinId: row.twin_id,
  groupId: row.group_id,
  identityJson: row.identity_json,
  conversationId: row.conversation_id,
  messageId: row.message_id,
  groupRevision: row.group_revision,
  scopeFingerprint: row.scope_fingerprint,
  monitorAction: row.monitor_action,
  state: row.state,
  reason: row.reason,
  attempts: row.attempts,
  nextAttemptAt: row.next_attempt_at,
  leaseOwner: row.lease_owner,
  leaseUntil: row.lease_until,
  taskId: row.task_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const reason = (value: string): string => value.trim().slice(0, 160) || "monitor_failed";

export class TwinMonitorStore {
  constructor(readonly db: Database, readonly agentRevision: (owner: string, agentId: string) => number | null) {}

  private insert(group: TwinInstanceGroup, event: TwinMessage, state: MonitorState, why: string | null, now: number): string {
    const evaluationId = monitorEvaluationId(group.twinId, JSON.stringify(group.identity), event.conversationId, event.messageId);
    this.db.query(`INSERT OR IGNORE INTO twin_monitor_evaluations(
      evaluation_id,owner,twin_id,group_id,identity_json,conversation_id,message_id,group_revision,scope_fingerprint,
      monitor_action,state,reason,attempts,next_attempt_at,lease_owner,lease_until,task_id,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      evaluationId, group.identity.ownerAccountId, group.twinId, group.id, JSON.stringify(group.identity), event.conversationId,
      event.messageId, group.revision, group.shareScope.fingerprint, group.monitorAction, state, why, 0, now, null, null, null, now, now,
    );
    return evaluationId;
  }

  private current(evaluationId: string): Current | null {
    return this.db.query(`SELECT g.revision,g.monitor_enabled,g.monitor_action,g.scope_json,g.identity_json,
      g.enabled AS group_enabled,g.host_execution_authorized,i.enabled AS instance_enabled,i.archived_at,i.revision AS config_revision,i.agent_id
      FROM twin_monitor_evaluations e JOIN twin_groups g ON g.id=e.group_id AND g.twin_id=e.twin_id AND g.owner=e.owner
      JOIN twin_instances i ON i.id=e.twin_id AND i.owner=e.owner WHERE e.evaluation_id=?`).get(evaluationId) as Current | null;
  }

  private live(row: Row, now: number): boolean {
    const current = this.current(row.evaluation_id);
    if (!current) return false;
    let scopeFingerprint = "";
    try { scopeFingerprint = String(JSON.parse(current.scope_json).fingerprint ?? ""); } catch { return false; }
    return current.revision === row.group_revision && current.monitor_enabled === 1 && current.monitor_action === row.monitor_action
      && current.identity_json === row.identity_json && scopeFingerprint === row.scope_fingerprint
      && current.group_enabled === 1 && current.host_execution_authorized === 1 && current.instance_enabled === 1 && current.archived_at === null;
  }

  private stale(evaluationId: string, now: number): void {
    this.db.query("UPDATE twin_monitor_evaluations SET state='skipped_stale',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=? AND state IN ('pending','failed','overflow')")
      .run(now, evaluationId);
  }

  private lease(evaluationId: string, leaseOwner: string, now: number): Row {
    const row = this.getRow(evaluationId);
    if (!row || row.state !== "pending" || row.lease_owner !== leaseOwner || row.lease_until === null || row.lease_until < now) fail("CONFLICT");
    return row;
  }

  private getRow(evaluationId: string): Row | null {
    return this.db.query("SELECT * FROM twin_monitor_evaluations WHERE evaluation_id=?").get(evaluationId) as Row | null;
  }

  enqueue(group: TwinInstanceGroup, event: TwinMessage, now: number): MonitorEvaluation {
    integer(now);
    return this.db.transaction(() => {
      this.db.query("UPDATE twin_monitor_evaluations SET state='overflow',reason='evaluation_expired',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE twin_id=? AND group_id=? AND state='pending' AND updated_at<?")
        .run(now, group.twinId, group.id, now - DAY);
      const count = this.countPending(group.twinId, group.id);
      const evaluationId = this.insert(group, event, count >= MAX_PENDING ? "overflow" : "pending", count >= MAX_PENDING ? "evaluation_overflow" : null, now);
      return this.get(evaluationId)!;
    }).immediate();
  }

  skip(group: TwinInstanceGroup, event: TwinMessage, state: "ignored" | "skipped_triggered" | "skipped_stale" | "overflow", why: string, now: number): void {
    integer(now);
    const evaluationId = this.insert(group, event, state, reason(why), now);
    this.db.query("UPDATE twin_monitor_evaluations SET state=?,reason=?,updated_at=? WHERE evaluation_id=? AND state='pending'")
      .run(state, reason(why), now, evaluationId);
  }

  claimNext(twinId: string, groupId: string, now: number, leaseOwner: string, leaseMs: number): MonitorEvaluation | null {
    integer(now); integer(leaseMs, 1);
    return this.db.transaction(() => {
      this.db.query("UPDATE twin_monitor_evaluations SET state='overflow',reason='evaluation_expired',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE twin_id=? AND group_id=? AND state='pending' AND updated_at<?")
        .run(now, twinId, groupId, now - DAY);
      for (;;) {
        const row = this.db.query(`SELECT * FROM twin_monitor_evaluations WHERE twin_id=? AND group_id=? AND state='pending'
          AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?) ORDER BY created_at,evaluation_id LIMIT 1`)
          .get(twinId, groupId, now, now) as Row | null;
        if (!row) return null;
        if (!this.live(row, now)) { this.stale(row.evaluation_id, now); continue; }
        const changed = this.db.query("UPDATE twin_monitor_evaluations SET lease_owner=?,lease_until=?,updated_at=? WHERE evaluation_id=? AND state='pending' AND (lease_until IS NULL OR lease_until<=?)")
          .run(leaseOwner, now + leaseMs, now, row.evaluation_id, now);
        if (changed.changes !== 1) fail("CONFLICT");
        return this.get(row.evaluation_id);
      }
    }).immediate();
  }

  recordFailure(evaluationId: string, leaseOwner: string, why: string, now: number): MonitorEvaluation {
    integer(now);
    const row = this.lease(evaluationId, leaseOwner, now), attempts = row.attempts + 1;
    const terminal = attempts >= 3, nextAttemptAt = terminal ? now : now + (attempts === 1 ? 30_000 : 120_000);
    this.db.query("UPDATE twin_monitor_evaluations SET state=?,reason=?,attempts=?,next_attempt_at=?,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=?")
      .run(terminal ? "failed" : "pending", reason(why), attempts, nextAttemptAt, now, evaluationId);
    return this.get(evaluationId)!;
  }

  ignore(evaluationId: string, leaseOwner: string, why: string, now: number): void {
    integer(now); const row = this.lease(evaluationId, leaseOwner, now);
    if (!this.live(row, now)) { this.stale(evaluationId, now); return; }
    this.db.query("UPDATE twin_monitor_evaluations SET state='ignored',reason=?,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=?")
      .run(reason(why), now, evaluationId);
  }

  release(evaluationId: string, leaseOwner: string, now: number): void {
    integer(now);
    this.db.query("UPDATE twin_monitor_evaluations SET lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=? AND state='pending' AND lease_owner=?")
      .run(now, evaluationId, leaseOwner);
  }

  queueMatched(evaluationId: string, leaseOwner: string, why: string, now: number): void {
    integer(now);
    this.db.transaction(() => {
      const row = this.lease(evaluationId, leaseOwner, now);
      if (!this.live(row, now)) { this.stale(evaluationId, now); return; }
      const current = this.current(evaluationId)!;
      const agentRevision = this.agentRevision(row.owner, current.agent_id);
      if (agentRevision === null) fail("CONFLICT");
      const existing = this.db.query("SELECT evaluation_id FROM twin_instance_triggers WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?")
        .get(row.twin_id, row.identity_json, row.conversation_id, row.message_id) as { evaluation_id: string | null } | null;
      if (existing && existing.evaluation_id !== evaluationId) {
        this.db.query("UPDATE twin_monitor_evaluations SET state='skipped_triggered',reason='original_trigger_exists',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=?")
          .run(now, evaluationId);
        return;
      }
      const message = this.db.query("SELECT message_json FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?")
        .get(row.twin_id, row.identity_json, row.conversation_id, row.message_id) as { message_json: string } | null;
      if (!message) fail("CONFLICT");
      this.db.query(`INSERT OR IGNORE INTO twin_instance_triggers(twin_id,group_id,identity_json,conversation_id,message_id,message_json,
        expires_at,config_revision,group_revision,agent_id,agent_revision,scope_fingerprint,claim_token,claim_until,trigger_reason,evaluation_id,monitor_action)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        row.twin_id, row.group_id, row.identity_json, row.conversation_id, row.message_id, message.message_json,
        now + DAY, current.config_revision, row.group_revision, current.agent_id, agentRevision, row.scope_fingerprint,
        null, null, "content_monitor", evaluationId, row.monitor_action,
      );
      this.db.query("UPDATE twin_monitor_evaluations SET state='queued',reason=?,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=?")
        .run(reason(why), now, evaluationId);
    }).immediate();
  }

  markStale(evaluationId: string, now: number): void {
    integer(now); this.stale(evaluationId, now);
  }

  markIdentityStale(identity: { ownerAccountId: string; organizationId: string; subjectId: string; generation: number }, now: number, live: readonly typeof identity[] = [identity]): void {
    integer(now);
    this.db.query("UPDATE twin_monitor_evaluations SET state='skipped_stale',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE owner=? AND identity_json NOT IN (SELECT value FROM json_each(?)) AND state IN ('pending','failed','overflow')")
      .run(now, identity.ownerAccountId, JSON.stringify(live.filter(item=>item.ownerAccountId===identity.ownerAccountId).map(item=>JSON.stringify(item))));
  }

  retry(evaluationId: string, now: number, scope?: { owner: string; twinId: string }): MonitorEvaluation {
    integer(now);
    return this.db.transaction(() => {
      const row = this.getRow(evaluationId);
      if (scope && row && (row.owner !== scope.owner || row.twin_id !== scope.twinId)) fail("CONFLICT");
      if (!row || (row.state !== "failed" && row.state !== "overflow")) fail("CONFLICT");
      if (!this.live(row, now)) { this.stale(evaluationId, now); return this.get(evaluationId)!; }
      if (this.countPending(row.twin_id, row.group_id) >= MAX_PENDING) fail("CONFLICT");
      this.db.query("UPDATE twin_monitor_evaluations SET state='pending',reason=NULL,attempts=0,next_attempt_at=?,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE evaluation_id=?")
        .run(now, now, evaluationId);
      return this.get(evaluationId)!;
    }).immediate();
  }

  get(evaluationId: string): MonitorEvaluation | null {
    const row = this.getRow(evaluationId); return row ? view(row) : null;
  }

  countPending(twinId: string, groupId: string): number {
    return this.db.query<{n:number},[string,string]>("SELECT count(*) AS n FROM twin_monitor_evaluations WHERE twin_id=? AND group_id=? AND state='pending'")
      .get(twinId, groupId)!.n;
  }

  list(twinId: string, limit: number): MonitorEvaluation[] {
    integer(limit, 1);
    return (this.db.query("SELECT * FROM twin_monitor_evaluations WHERE twin_id=? ORDER BY updated_at DESC,evaluation_id LIMIT ?")
      .all(twinId, Math.min(200, limit)) as Row[]).map(view);
  }
}
