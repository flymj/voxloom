import { Database } from "bun:sqlite";
import crypto from "node:crypto";

import type {
  AgentAnnouncement,
  AnnouncementEvent,
  AnnouncementEventType,
  AnnouncementStatus,
  AnnouncementTarget,
  AnnouncementTargetSnapshot,
  ClaimedAnnouncementDelivery,
} from "./model.ts";
import type { Provider } from "../domain.ts";

interface AnnouncementRow {
  announcement_id: string;
  agent_id: string;
  agent_revision: number;
  agent_display_name: string;
  prompt: string;
  body: string;
  status: AnnouncementStatus;
  revision: number;
  target_count: number;
  delivered_count: number;
  failed_count: number;
  created_at: number;
  confirmed_at: number | null;
  updated_at: number;
}

interface TargetRow {
  announcement_id: string;
  target_id: string;
  ordinal: number;
  installation_id: string;
  provider: Provider;
  connection_id: string;
  conversation_id: string;
  conversation_kind: "group" | "direct";
  sender_id: string;
  display_name: string;
  status: AnnouncementTarget["status"];
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  provider_message_id: string;
  last_error: string;
  delivered_at: number | null;
  memory_retained: number;
  created_at: number;
  updated_at: number;
}

interface EventRow {
  sequence: number;
  event_id: string;
  command_id: string;
  announcement_id: string;
  target_id: string | null;
  event_type: AnnouncementEventType;
  payload_json: string;
  occurred_at: number;
}

function text(value: string, label: string, maximum = 64_000): string {
  const normalized = value.trim();
  if (normalized === "" || normalized.length > maximum) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function timestamp(value: number, label = "announcement timestamp"): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is invalid`);
  return value;
}

function eventFromRow(row: EventRow): AnnouncementEvent {
  return {
    sequence: Number(row.sequence),
    eventId: row.event_id,
    commandId: row.command_id,
    announcementId: row.announcement_id,
    targetId: row.target_id,
    type: row.event_type,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    occurredAt: Number(row.occurred_at),
  };
}

function targetFromRow(row: TargetRow): AnnouncementTarget {
  return {
    targetId: row.target_id,
    installationId: row.installation_id,
    provider: row.provider,
    connectionId: row.connection_id,
    conversationId: row.conversation_id,
    conversationKind: row.conversation_kind,
    senderId: row.sender_id,
    displayName: row.display_name,
    ordinal: Number(row.ordinal),
    status: row.status,
    attemptCount: Number(row.attempt_count),
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until === null ? null : Number(row.lease_until),
    availableAt: Number(row.available_at),
    providerMessageId: row.provider_message_id,
    lastError: row.last_error,
    deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at),
    memoryRetained: row.memory_retained === 1,
    updatedAt: Number(row.updated_at),
  };
}

export class AnnouncementStore {
  constructor(private readonly db: Database) {}

  createDraft(input: {
    commandId: string;
    announcementId: string;
    agentId: string;
    agentRevision: number;
    agentDisplayName: string;
    prompt: string;
    body: string;
    targets: AnnouncementTargetSnapshot[];
    now: number;
  }): AgentAnnouncement {
    const commandId = text(input.commandId, "announcement command", 500);
    const announcementId = text(input.announcementId, "announcement id", 500);
    const existing = this.#eventForCommand(commandId);
    if (existing !== null) {
      if (existing.announcementId !== announcementId || existing.type !== "draft_created") {
        throw new Error("announcement command id conflicts with another event");
      }
      return this.#required(announcementId);
    }
    if (!Number.isSafeInteger(input.agentRevision) || input.agentRevision < 1) {
      throw new Error("announcement Agent revision is invalid");
    }
    if (input.targets.length === 0 || input.targets.length > 100) {
      throw new Error("announcement targets are invalid");
    }
    const ids = new Set<string>();
    const installations = new Set<string>();
    const targets = input.targets.map((target, index) => {
      const targetId = text(target.targetId, "announcement target id", 500);
      const installationId = text(target.installationId, "announcement installation", 500);
      if (ids.has(targetId) || installations.has(installationId)) {
        throw new Error("announcement targets must be unique");
      }
      ids.add(targetId);
      installations.add(installationId);
      if (target.conversationKind !== "group" && target.conversationKind !== "direct") {
        throw new Error("announcement conversation kind is invalid");
      }
      return {
        ...target,
        targetId,
        installationId,
        ordinal: index,
        displayName: target.displayName.trim().slice(0, 500),
      };
    });
    const event = this.#makeEvent({
      commandId,
      announcementId,
      targetId: null,
      type: "draft_created",
      occurredAt: timestamp(input.now),
      payload: {
        agentId: text(input.agentId, "announcement Agent id", 500),
        agentRevision: input.agentRevision,
        agentDisplayName: text(input.agentDisplayName, "announcement Agent name", 500),
        prompt: text(input.prompt, "announcement prompt"),
        body: text(input.body, "announcement body"),
        targets,
      },
    });
    this.#appendAndApply(event);
    return this.#required(announcementId);
  }

  editDraft(input: {
    commandId: string;
    announcementId: string;
    expectedRevision: number;
    body: string;
    now: number;
  }): AgentAnnouncement {
    return this.#mutateUserCommand({
      commandId: input.commandId,
      announcementId: input.announcementId,
      expectedType: "draft_edited",
      mutate: () => {
        const current = this.#required(input.announcementId);
        if (current.status !== "draft" || current.revision !== input.expectedRevision) {
          throw new Error("announcement draft revision conflict");
        }
        this.#appendAndApply(this.#makeEvent({
          commandId: input.commandId,
          announcementId: input.announcementId,
          targetId: null,
          type: "draft_edited",
          occurredAt: timestamp(input.now),
          payload: { body: text(input.body, "announcement body") },
        }));
      },
    });
  }

  confirm(input: {
    commandId: string;
    announcementId: string;
    expectedRevision: number;
    now: number;
  }): AgentAnnouncement {
    return this.#mutateUserCommand({
      commandId: input.commandId,
      announcementId: input.announcementId,
      expectedType: "confirmed",
      mutate: () => {
        const current = this.#required(input.announcementId);
        if (current.status !== "draft" || current.revision !== input.expectedRevision) {
          throw new Error("announcement confirmation revision conflict");
        }
        this.#appendAndApply(this.#makeEvent({
          commandId: input.commandId,
          announcementId: input.announcementId,
          targetId: null,
          type: "confirmed",
          occurredAt: timestamp(input.now),
          payload: {},
        }));
      },
    });
  }

  retryTarget(input: {
    commandId: string;
    announcementId: string;
    targetId: string;
    now: number;
  }): AgentAnnouncement {
    return this.#mutateUserCommand({
      commandId: input.commandId,
      announcementId: input.announcementId,
      expectedType: "target_retry_requested",
      mutate: () => {
        const target = this.#target(input.announcementId, input.targetId);
        if (target === null || target.status !== "dead_letter") {
          throw new Error("announcement target is not retryable");
        }
        this.#appendAndApply(this.#makeEvent({
          commandId: input.commandId,
          announcementId: input.announcementId,
          targetId: input.targetId,
          type: "target_retry_requested",
          occurredAt: timestamp(input.now),
          payload: {},
        }));
      },
    });
  }

  claimDelivery(input: {
    workerId: string;
    leaseMs: number;
    now: number;
  }): ClaimedAnnouncementDelivery | null {
    const workerId = text(input.workerId, "announcement worker", 500);
    const now = timestamp(input.now);
    if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs < 1) {
      throw new Error("announcement lease is invalid");
    }
    return this.db.transaction(() => {
      const row = this.db.query(
        `SELECT * FROM agent_announcement_delivery_schedule
         WHERE (
           status IN ('pending','retry') AND available_at<=?
         ) OR (
           status='processing' AND lease_until IS NOT NULL AND lease_until<=?
         )
         ORDER BY created_at,announcement_id,ordinal LIMIT 1`,
      ).get(now, now) as TargetRow | null;
      if (row === null) return null;
      const attemptCount = Number(row.attempt_count) + 1;
      const leaseUntil = now + input.leaseMs;
      if (!Number.isSafeInteger(leaseUntil)) throw new Error("announcement lease overflows");
      this.#appendAndApply(this.#makeEvent({
        commandId: `claim:${row.announcement_id}:${row.target_id}:${attemptCount}:${crypto.randomUUID()}`,
        announcementId: row.announcement_id,
        targetId: row.target_id,
        type: "target_claimed",
        occurredAt: now,
        payload: { workerId, leaseUntil, attemptCount },
      }));
      return {
        announcement: this.#required(row.announcement_id),
        target: this.#target(row.announcement_id, row.target_id)!,
      };
    })();
  }

  settleDelivery(input: {
    announcementId: string;
    targetId: string;
    workerId: string;
    outcome: "delivered" | "transient_failure" | "permanent_failure";
    providerMessageId: string;
    error: string;
    now: number;
  }): AgentAnnouncement {
    const current = this.#target(input.announcementId, input.targetId);
    if (
      current === null || current.status !== "processing" ||
      current.leaseOwner !== input.workerId
    ) {
      throw new Error("announcement delivery lease mismatch");
    }
    const occurredAt = timestamp(input.now);
    let type: AnnouncementEventType;
    let payload: Record<string, unknown>;
    if (input.outcome === "delivered") {
      type = "target_delivered";
      payload = {
        providerMessageId: text(
          input.providerMessageId,
          "announcement provider message id",
          2_000,
        ),
      };
    } else if (input.outcome === "transient_failure") {
      type = "target_retry_scheduled";
      const delay = Math.min(30 * 60_000, 1_000 * 2 ** Math.min(10, current.attemptCount - 1));
      payload = {
        error: text(input.error, "announcement delivery error", 4_000),
        availableAt: occurredAt + delay,
      };
    } else {
      type = "target_dead_lettered";
      payload = { error: text(input.error, "announcement delivery error", 4_000) };
    }
    this.#appendAndApply(this.#makeEvent({
      commandId: `settle:${input.announcementId}:${input.targetId}:${current.attemptCount}:${crypto.randomUUID()}`,
      announcementId: input.announcementId,
      targetId: input.targetId,
      type,
      occurredAt,
      payload,
    }));
    return this.#required(input.announcementId);
  }

  nextUnretainedDelivery(): ClaimedAnnouncementDelivery | null {
    const row = this.db.query(
      `SELECT * FROM agent_announcement_delivery_schedule
       WHERE status='delivered' AND memory_retained=0
       ORDER BY delivered_at,announcement_id,ordinal LIMIT 1`,
    ).get() as TargetRow | null;
    if (row === null) return null;
    return {
      announcement: this.#required(row.announcement_id),
      target: targetFromRow(row),
    };
  }

  markMemoryRetained(input: {
    announcementId: string;
    targetId: string;
    now: number;
  }): AgentAnnouncement {
    const current = this.#target(input.announcementId, input.targetId);
    if (current === null || current.status !== "delivered") {
      throw new Error("announcement target is not delivered");
    }
    if (current.memoryRetained) return this.#required(input.announcementId);
    this.#appendAndApply(this.#makeEvent({
      commandId: `memory-retained:${input.announcementId}:${input.targetId}`,
      announcementId: input.announcementId,
      targetId: input.targetId,
      type: "target_memory_retained",
      occurredAt: timestamp(input.now),
      payload: {},
    }));
    return this.#required(input.announcementId);
  }

  get(announcementId: string): AgentAnnouncement | null {
    const row = this.db.query(
      "SELECT * FROM agent_announcements WHERE announcement_id=?",
    ).get(announcementId) as AnnouncementRow | null;
    if (row === null) return null;
    const targets = this.db.query(
      `SELECT * FROM agent_announcement_delivery_schedule
       WHERE announcement_id=? ORDER BY ordinal`,
    ).all(announcementId) as TargetRow[];
    return {
      announcementId: row.announcement_id,
      agentId: row.agent_id,
      agentRevision: Number(row.agent_revision),
      agentDisplayName: row.agent_display_name,
      prompt: row.prompt,
      body: row.body,
      status: row.status,
      revision: Number(row.revision),
      targetCount: Number(row.target_count),
      deliveredCount: Number(row.delivered_count),
      failedCount: Number(row.failed_count),
      createdAt: Number(row.created_at),
      confirmedAt: row.confirmed_at === null ? null : Number(row.confirmed_at),
      updatedAt: Number(row.updated_at),
      targets: targets.map(targetFromRow),
    };
  }

  list(): AgentAnnouncement[] {
    const ids = this.db.query(
      "SELECT announcement_id FROM agent_announcements ORDER BY created_at DESC,announcement_id",
    ).all() as Array<{ announcement_id: string }>;
    return ids.map((row) => this.#required(row.announcement_id));
  }

  forCommand(
    commandId: string,
    expectedType?: AnnouncementEventType,
  ): AgentAnnouncement | null {
    const event = this.#eventForCommand(text(commandId, "announcement command", 500));
    if (event !== null && expectedType !== undefined && event.type !== expectedType) {
      throw new Error("announcement command id conflicts with another event");
    }
    return event === null ? null : this.get(event.announcementId);
  }

  listEvents(announcementId: string): AnnouncementEvent[] {
    return (this.db.query(
      `SELECT * FROM agent_announcement_events
       WHERE announcement_id=? ORDER BY sequence`,
    ).all(announcementId) as EventRow[]).map(eventFromRow);
  }

  rebuildProjection(announcementId?: string): void {
    this.db.transaction(() => {
      if (announcementId === undefined) {
        this.db.exec("DELETE FROM agent_announcement_delivery_schedule");
        this.db.exec("DELETE FROM agent_announcements");
      } else {
        this.db.query(
          "DELETE FROM agent_announcement_delivery_schedule WHERE announcement_id=?",
        ).run(announcementId);
        this.db.query("DELETE FROM agent_announcements WHERE announcement_id=?")
          .run(announcementId);
      }
      const rows = announcementId === undefined
        ? this.db.query("SELECT * FROM agent_announcement_events ORDER BY sequence").all()
        : this.db.query(
          `SELECT * FROM agent_announcement_events
           WHERE announcement_id=? ORDER BY sequence`,
        ).all(announcementId);
      for (const row of rows as EventRow[]) this.#apply(eventFromRow(row));
    })();
  }

  #mutateUserCommand(input: {
    commandId: string;
    announcementId: string;
    expectedType: AnnouncementEventType;
    mutate: () => void;
  }): AgentAnnouncement {
    const commandId = text(input.commandId, "announcement command", 500);
    const announcementId = text(input.announcementId, "announcement id", 500);
    const existing = this.#eventForCommand(commandId);
    if (existing !== null) {
      if (
        existing.announcementId !== announcementId ||
        existing.type !== input.expectedType
      ) throw new Error("announcement command id conflicts with another event");
      return this.#required(announcementId);
    }
    this.db.transaction(input.mutate)();
    return this.#required(announcementId);
  }

  #required(announcementId: string): AgentAnnouncement {
    const value = this.get(announcementId);
    if (value === null) throw new Error("announcement not found");
    return value;
  }

  #target(announcementId: string, targetId: string): AnnouncementTarget | null {
    const row = this.db.query(
      `SELECT * FROM agent_announcement_delivery_schedule
       WHERE announcement_id=? AND target_id=?`,
    ).get(announcementId, targetId) as TargetRow | null;
    return row === null ? null : targetFromRow(row);
  }

  #eventForCommand(commandId: string): AnnouncementEvent | null {
    const row = this.db.query(
      "SELECT * FROM agent_announcement_events WHERE command_id=?",
    ).get(commandId) as EventRow | null;
    return row === null ? null : eventFromRow(row);
  }

  #makeEvent(input: {
    commandId: string;
    announcementId: string;
    targetId: string | null;
    type: AnnouncementEventType;
    payload: Record<string, unknown>;
    occurredAt: number;
  }): AnnouncementEvent {
    return {
      sequence: 0,
      eventId: crypto.randomUUID(),
      commandId: text(input.commandId, "announcement command", 500),
      announcementId: text(input.announcementId, "announcement id", 500),
      targetId: input.targetId,
      type: input.type,
      payload: input.payload,
      occurredAt: input.occurredAt,
    };
  }

  #appendAndApply(event: AnnouncementEvent): void {
    this.db.transaction(() => {
      const changed = this.db.query(
        `INSERT INTO agent_announcement_events(
           event_id,command_id,announcement_id,target_id,event_type,payload_json,occurred_at
         ) VALUES(?,?,?,?,?,?,?) ON CONFLICT(command_id) DO NOTHING`,
      ).run(
        event.eventId,
        event.commandId,
        event.announcementId,
        event.targetId,
        event.type,
        JSON.stringify(event.payload),
        event.occurredAt,
      );
      if (Number(changed.changes) !== 1) return;
      this.#apply(event);
    })();
  }

  #apply(event: AnnouncementEvent): void {
    const payload = event.payload;
    if (event.type === "draft_created") {
      const targets = payload.targets as Array<AnnouncementTargetSnapshot & { ordinal: number }>;
      this.db.query(
        `INSERT INTO agent_announcements(
           announcement_id,agent_id,agent_revision,agent_display_name,prompt,body,
           status,revision,target_count,delivered_count,failed_count,
           created_at,confirmed_at,updated_at
         ) VALUES(?,?,?,?,?,?,'draft',1,?,0,0,?,NULL,?)`,
      ).run(
        event.announcementId,
        String(payload.agentId),
        Number(payload.agentRevision),
        String(payload.agentDisplayName),
        String(payload.prompt),
        String(payload.body),
        targets.length,
        event.occurredAt,
        event.occurredAt,
      );
      for (const target of targets) {
        this.db.query(
          `INSERT INTO agent_announcement_delivery_schedule(
             announcement_id,target_id,ordinal,installation_id,provider,
             connection_id,conversation_id,conversation_kind,sender_id,display_name,
             status,attempt_count,lease_owner,lease_until,available_at,
             provider_message_id,last_error,delivered_at,memory_retained,
             created_at,updated_at
           ) VALUES(?,?,?,?,?,?,?,?,?,?,'draft',0,NULL,NULL,?,'','',NULL,0,?,?)`,
        ).run(
          event.announcementId,
          target.targetId,
          target.ordinal,
          target.installationId,
          target.provider,
          target.connectionId,
          target.conversationId,
          target.conversationKind,
          target.senderId,
          target.displayName,
          event.occurredAt,
          event.occurredAt,
          event.occurredAt,
        );
      }
      return;
    }
    if (event.type === "draft_edited") {
      this.db.query(
        `UPDATE agent_announcements
         SET body=?,revision=revision+1,updated_at=? WHERE announcement_id=?`,
      ).run(String(payload.body), event.occurredAt, event.announcementId);
      return;
    }
    if (event.type === "confirmed") {
      this.db.query(
        `UPDATE agent_announcements
         SET status='queued',revision=revision+1,confirmed_at=?,updated_at=?
         WHERE announcement_id=?`,
      ).run(event.occurredAt, event.occurredAt, event.announcementId);
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='pending',available_at=?,updated_at=? WHERE announcement_id=?`,
      ).run(event.occurredAt, event.occurredAt, event.announcementId);
      return;
    }
    if (event.targetId === null) throw new Error("announcement target event is invalid");
    if (event.type === "target_claimed") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='processing',attempt_count=?,lease_owner=?,lease_until=?,updated_at=?
         WHERE announcement_id=? AND target_id=?`,
      ).run(
        Number(payload.attemptCount),
        String(payload.workerId),
        Number(payload.leaseUntil),
        event.occurredAt,
        event.announcementId,
        event.targetId,
      );
    } else if (event.type === "target_delivered") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='delivered',lease_owner=NULL,lease_until=NULL,
             provider_message_id=?,last_error='',delivered_at=?,updated_at=?
         WHERE announcement_id=? AND target_id=?`,
      ).run(
        String(payload.providerMessageId),
        event.occurredAt,
        event.occurredAt,
        event.announcementId,
        event.targetId,
      );
    } else if (event.type === "target_memory_retained") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET memory_retained=1,updated_at=?
         WHERE announcement_id=? AND target_id=? AND status='delivered'`,
      ).run(event.occurredAt, event.announcementId, event.targetId);
    } else if (event.type === "target_retry_scheduled") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='retry',lease_owner=NULL,lease_until=NULL,available_at=?,
             last_error=?,updated_at=? WHERE announcement_id=? AND target_id=?`,
      ).run(
        Number(payload.availableAt),
        String(payload.error),
        event.occurredAt,
        event.announcementId,
        event.targetId,
      );
    } else if (event.type === "target_dead_lettered") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='dead_letter',lease_owner=NULL,lease_until=NULL,
             last_error=?,updated_at=? WHERE announcement_id=? AND target_id=?`,
      ).run(
        String(payload.error),
        event.occurredAt,
        event.announcementId,
        event.targetId,
      );
    } else if (event.type === "target_retry_requested") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='pending',lease_owner=NULL,lease_until=NULL,available_at=?,
             provider_message_id='',last_error='',delivered_at=NULL,
             memory_retained=0,updated_at=?
         WHERE announcement_id=? AND target_id=?`,
      ).run(
        event.occurredAt,
        event.occurredAt,
        event.announcementId,
        event.targetId,
      );
    }
    this.#refreshHeader(event.announcementId, event.occurredAt);
  }

  #refreshHeader(announcementId: string, updatedAt: number): void {
    const counts = this.db.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status='delivered' THEN 1 ELSE 0 END) AS delivered,
         SUM(CASE WHEN status='dead_letter' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status='processing' THEN 1 ELSE 0 END) AS processing,
         SUM(CASE WHEN status IN ('pending','retry') THEN 1 ELSE 0 END) AS queued
       FROM agent_announcement_delivery_schedule WHERE announcement_id=?`,
    ).get(announcementId) as {
      total: number;
      delivered: number;
      failed: number;
      processing: number;
      queued: number;
    };
    const total = Number(counts.total);
    const delivered = Number(counts.delivered);
    const failed = Number(counts.failed);
    const processing = Number(counts.processing);
    const queued = Number(counts.queued);
    let status: AnnouncementStatus;
    if (processing > 0) status = "delivering";
    else if (queued > 0) status = "queued";
    else if (delivered === total) status = "completed";
    else if (delivered > 0 && failed > 0) status = "partial";
    else status = "failed";
    this.db.query(
      `UPDATE agent_announcements SET status=?,delivered_count=?,failed_count=?,updated_at=?
       WHERE announcement_id=?`,
    ).run(status, delivered, failed, updatedAt, announcementId);
  }
}
