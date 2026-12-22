import { Database } from "bun:sqlite";
import crypto from "node:crypto";

import {
  destinationKey,
  isRobotTarget,
  type AgentAnnouncement,
  type AnnouncementEvent,
  type AnnouncementEventType,
  type AnnouncementLink,
  type AnnouncementOrigin,
  type AnnouncementRequest,
  type AnnouncementStatus,
  type AnnouncementTarget,
  type AnnouncementTargetSnapshot,
  type ClaimedAnnouncementDelivery,
} from "./model.ts";
import type { Provider } from "../domain.ts";
import { ANNOUNCEMENT_REDACTED_TEXT } from "./schema.ts";

/** Sliding window for robot sends (spec: at most rate_per_minute in any 60 s). */
export const ROBOT_SEND_WINDOW_MS = 60_000;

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
  origin: AnnouncementOrigin;
  title: string;
  links_json: string;
  requester_installation_id: string;
  requester_sender_id: string;
  requester_display_name: string;
  source_kind: string;
  source_id: string;
  source_run_id: string;
  intent_anchor: string;
  confirm_code: string;
  expires_at: number | null;
}

interface TargetRow {
  announcement_id: string;
  target_id: string;
  ordinal: number;
  target_kind: "conversation" | "robot";
  destination_key: string;
  installation_id: string | null;
  provider: Provider | null;
  connection_id: string | null;
  conversation_id: string | null;
  conversation_kind: "group" | "direct" | null;
  sender_id: string | null;
  binding_id: string;
  robot_id: string;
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
  const state = {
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
  if (row.target_kind === "robot") {
    return {
      kind: "robot",
      targetId: row.target_id,
      bindingId: row.binding_id,
      robotId: row.robot_id,
      displayName: row.display_name,
      ...state,
    };
  }
  return {
    kind: "conversation",
    targetId: row.target_id,
    installationId: row.installation_id!,
    provider: row.provider!,
    connectionId: row.connection_id!,
    conversationId: row.conversation_id!,
    conversationKind: row.conversation_kind!,
    senderId: row.sender_id!,
    displayName: row.display_name,
    ...state,
  };
}

export class AnnouncementRequestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AnnouncementRequestError";
    this.code = code;
  }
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
    origin?: AnnouncementOrigin;
    title?: string;
    links?: readonly AnnouncementLink[];
    request?: Omit<AnnouncementRequest, "confirmCode" | "expiresAt"> & { confirmCode?: string; expiresAt?: number | null };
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
    const origin = input.origin ?? "operator";
    if (origin === "agent_request" && (input.request === undefined || input.targets.some((target) => !isRobotTarget(target)))) {
      throw new Error("an Agent request targets robots only and carries its requester");
    }
    if (origin === "memory_digest" && (input.request !== undefined || input.targets.length !== 1 || isRobotTarget(input.targets[0]!))) {
      // M5: a digest goes to the conversation it summarizes, nowhere else.
      throw new Error("a memory digest targets exactly its own conversation");
    }
    const ids = new Set<string>();
    const destinations = new Set<string>();
    const targets = input.targets.map((target, index) => {
      const targetId = text(target.targetId, "announcement target id", 500);
      const key = destinationKey(target);
      if (ids.has(targetId) || destinations.has(key)) {
        throw new Error("announcement targets must be unique");
      }
      ids.add(targetId);
      destinations.add(key);
      if (isRobotTarget(target)) {
        return {
          kind: "robot" as const,
          targetId,
          bindingId: text(target.bindingId, "announcement robot binding", 500),
          robotId: text(target.robotId, "announcement robot", 500),
          ordinal: index,
          displayName: target.displayName.trim().slice(0, 500),
        };
      }
      const installationId = text(target.installationId, "announcement installation", 500);
      if (target.conversationKind !== "group" && target.conversationKind !== "direct") {
        throw new Error("announcement conversation kind is invalid");
      }
      return {
        ...target,
        kind: "conversation" as const,
        targetId,
        installationId,
        ordinal: index,
        displayName: target.displayName.trim().slice(0, 500),
      };
    });
    const links = (input.links ?? []).map((link) => ({
      title: text(link.title, "announcement link title", 40),
      url: text(link.url, "announcement link url", 2_000),
    }));
    if (links.length > 3) throw new Error("announcement links are invalid");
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
        ...(origin === "operator" ? {} : { origin }),
        ...(input.title === undefined || input.title.trim() === "" ? {} : { title: text(input.title, "announcement title", 120) }),
        ...(links.length === 0 ? {} : { links }),
        ...(input.request === undefined ? {} : {
          request: {
            installationId: text(input.request.installationId, "announcement requester installation", 500),
            senderId: text(input.request.senderId, "announcement requester", 500),
            displayName: input.request.displayName.trim().slice(0, 500),
            sourceKind: input.request.sourceKind,
            sourceId: text(input.request.sourceId, "announcement request source", 500),
            sourceRunId: input.request.sourceRunId.trim().slice(0, 500),
            intentAnchor: input.request.intentAnchor,
            confirmCode: (input.request.confirmCode ?? "").trim().slice(0, 16),
            expiresAt: input.request.expiresAt ?? null,
          },
        }),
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
        if (current.origin === "agent_request") {
          // The requester confirms exactly what they were shown.
          throw new Error("an Agent request cannot be edited");
        }
        if (current.origin === "memory_digest") throw new Error("a memory digest is host-rendered and cannot be edited");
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
        if (current.origin === "agent_request") {
          throw new Error("only the requester can confirm an Agent request");
        }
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
        if (target === null || target.status !== "dead_letter" || this.#required(input.announcementId).status === "cancelled") {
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
    // IMMEDIATE: the robot window count and the send reservation must be one
    // atomic step across processes sharing this registry.
    return this.db.transaction(() => {
      // A robot row whose lease expired may already have been posted (the
      // worker died or stalled after sending). DingTalk has no idempotency key,
      // so it is dead-lettered as outcome_unknown instead of being resent.
      const stale = this.db.query(
        `SELECT announcement_id,target_id,attempt_count FROM agent_announcement_delivery_schedule
         WHERE target_kind='robot' AND status='processing' AND lease_until IS NOT NULL AND lease_until<=?`,
      ).all(now) as Array<{ announcement_id: string; target_id: string; attempt_count: number }>;
      for (const lost of stale) {
        this.#appendAndApply(this.#makeEvent({
          commandId: `lease-lost:${lost.announcement_id}:${lost.target_id}:${lost.attempt_count}`,
          announcementId: lost.announcement_id,
          targetId: lost.target_id,
          type: "target_dead_lettered",
          occurredAt: now,
          payload: { error: "outcome_unknown: 投递在发送过程中中断，可能已送达，未自动重发；如确认未收到可手动重试" },
        }));
      }
      // Robot rows are claimable only while their robot is enabled, not suspended, not
      // banned, and under its sliding-window rate; a throttled robot never
      // blocks conversation rows or other robots. A removed robot's rows stay
      // claimable so delivery can dead-letter them.
      const row = this.db.query(
        `SELECT s.* FROM agent_announcement_delivery_schedule s
         LEFT JOIN notify_robots r ON s.target_kind='robot' AND r.robot_id=s.robot_id
         WHERE ((s.status IN ('pending','retry') AND s.available_at<=?1)
             OR (s.status='processing' AND s.lease_until IS NOT NULL AND s.lease_until<=?1))
           AND (s.target_kind='conversation' OR r.robot_id IS NULL OR (
             r.enabled=1 AND r.health<>'suspended' AND r.blocked_until<=?1 AND
             (SELECT COUNT(*) FROM notify_robot_sends w WHERE w.robot_id=r.robot_id AND w.sent_at>?2) < r.rate_per_minute))
           AND NOT (s.announcement_id GLOB '*~[0-9][0-9][0-9]' AND EXISTS (
             SELECT 1 FROM agent_announcement_delivery_schedule p WHERE p.target_kind=s.target_kind AND p.status<>'delivered'
               AND p.announcement_id = substr(s.announcement_id,1,length(s.announcement_id)-4) || CASE
                 WHEN substr(s.announcement_id,-3)='002' THEN ''
                 ELSE printf('~%03d', CAST(substr(s.announcement_id,-3) AS INTEGER)-1) END))
         ORDER BY s.created_at,s.announcement_id,s.ordinal LIMIT 1`,
      ).get(now, now - ROBOT_SEND_WINDOW_MS) as TargetRow | null;
      if (row === null) return null;
      const attemptCount = Number(row.attempt_count) + 1;
      const leaseUntil = now + input.leaseMs;
      if (!Number.isSafeInteger(leaseUntil)) throw new Error("announcement lease overflows");
      if (row.target_kind === "robot") {
        this.db.query(
          `INSERT INTO notify_robot_sends(robot_id,sent_at,announcement_id,target_id,attempt)
           VALUES(?,?,?,?,?) ON CONFLICT(announcement_id,target_id,attempt) DO UPDATE SET sent_at=excluded.sent_at`,
        ).run(row.robot_id, now, row.announcement_id, row.target_id, attemptCount);
        this.db.query("DELETE FROM notify_robot_sends WHERE sent_at<?").run(now - 24 * 60 * 60_000);
      }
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
    }).immediate();
  }

  /** Earliest moment a robot row could become claimable again (for scheduler pacing and tests). */
  robotNextSlot(robotId: string, now: number): number {
    const row = this.db.query(
      `SELECT r.rate_per_minute AS rate, r.blocked_until AS blocked,
         (SELECT COUNT(*) FROM notify_robot_sends w WHERE w.robot_id=r.robot_id AND w.sent_at>?2) AS used,
         (SELECT MIN(sent_at) FROM notify_robot_sends w WHERE w.robot_id=r.robot_id AND w.sent_at>?2) AS oldest
       FROM notify_robots r WHERE r.robot_id=?1`,
    ).get(robotId, now - ROBOT_SEND_WINDOW_MS) as { rate: number; blocked: number; used: number; oldest: number | null } | null;
    if (row === null) return now;
    const windowFree = Number(row.used) < Number(row.rate) || row.oldest === null ? now : Number(row.oldest) + ROBOT_SEND_WINDOW_MS;
    return Math.max(now, Number(row.blocked), windowFree);
  }

  settleDelivery(input: {
    announcementId: string;
    targetId: string;
    workerId: string;
    outcome: "delivered" | "transient_failure" | "permanent_failure" | "throttled";
    /** For throttled: when the robot's ban ends. */
    availableAt?: number;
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
    } else if (input.outcome === "throttled") {
      // The provider ban is not the message's fault: the attempt is refunded.
      type = "robot_throttled";
      payload = {
        error: text(input.error, "announcement delivery error", 4_000),
        availableAt: timestamp(input.availableAt ?? occurredAt + 10 * 60_000),
        attemptCount: Math.max(0, current.attemptCount - 1),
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

  /**
   * M5 pre-delivery refusal of a memory digest: every undelivered target is
   * closed and the announcement becomes `cancelled`. It can never be retried;
   * the workspace decides whether a new revision is generated.
   */
  cancelDigest(input: { commandId: string; announcementId: string; reason: string; now: number }): AgentAnnouncement {
    return this.#mutateUserCommand({
      commandId: input.commandId,
      announcementId: input.announcementId,
      expectedType: "digest_cancelled",
      mutate: () => {
        const current = this.#required(input.announcementId);
        if (current.origin !== "memory_digest") throw new Error("only a memory digest can be cancelled this way");
        if (current.status === "cancelled") return;
        this.#appendAndApply(this.#makeEvent({
          commandId: input.commandId,
          announcementId: input.announcementId,
          targetId: null,
          type: "digest_cancelled",
          occurredAt: timestamp(input.now),
          payload: { reason: text(input.reason, "digest cancel reason", 200) },
        }));
      },
    });
  }

  /**
   * C6 (plan G3 copy list): rewrite the text of every event of this
   * announcement, append a text-free `redacted` event and update the
   * projection, in one transaction. A later projection rebuild replays the
   * rewritten events, so it cannot restore the old text.
   */
  redact(input: { commandId: string; announcementId: string; forgetId: string; now: number }): { redacted: boolean; events: number } {
    const commandId = text(input.commandId, "announcement command", 500);
    const existing = this.#eventForCommand(commandId);
    if (existing !== null) return { redacted: false, events: 0 };
    if (this.get(input.announcementId) === null) return { redacted: false, events: 0 };
    return this.db.transaction(() => {
      let events = 0;
      const rows = this.db.query("SELECT sequence,payload_json FROM agent_announcement_events WHERE announcement_id=?")
        .all(input.announcementId) as Array<{ sequence: number; payload_json: string }>;
      for (const row of rows) {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        let changed = false;
        for (const key of ["body", "prompt", "title"] as const) {
          if (typeof payload[key] === "string" && payload[key] !== "" && payload[key] !== ANNOUNCEMENT_REDACTED_TEXT) {
            payload[key] = ANNOUNCEMENT_REDACTED_TEXT;
            changed = true;
          }
        }
        if (!changed) continue;
        this.db.query("UPDATE agent_announcement_events SET payload_json=? WHERE sequence=?").run(JSON.stringify(payload), row.sequence);
        events += 1;
      }
      this.#appendAndApply(this.#makeEvent({
        commandId,
        announcementId: input.announcementId,
        targetId: null,
        type: "redacted",
        occurredAt: timestamp(input.now),
        payload: { forgetId: text(input.forgetId, "forget id", 200) },
      }));
      return { redacted: true, events };
    }).immediate();
  }

  /**
   * An Agent-requested robot push. `direct` queues it immediately (the human's
   * own message anchored the push); otherwise it waits as a draft until the
   * same requester confirms its code or it expires.
   */
  createAgentRequest(input: Parameters<AnnouncementStore["createDraft"]>[0] & { direct: boolean }): AgentAnnouncement {
    const { direct, ...draft } = input;
    return this.db.transaction(() => {
      const created = this.createDraft({ ...draft, origin: "agent_request" });
      if (direct && created.status === "draft") {
        this.#appendAndApply(this.#makeEvent({
          commandId: `${text(input.commandId, "announcement command", 480)}:direct`,
          announcementId: created.announcementId,
          targetId: null,
          type: "confirmed",
          occurredAt: timestamp(input.now),
          payload: { by: "intent_anchor" },
        }));
      }
      return this.#required(created.announcementId);
    }).immediate();
  }

  /** The pending Agent request a requester refers to by its code, scoped to them. */
  findRequestByCode(input: { installationId: string; senderId: string; code: string }): AgentAnnouncement | null {
    const row = this.db.query(
      `SELECT announcement_id FROM agent_announcements
       WHERE origin='agent_request' AND confirm_code=? AND requester_installation_id=? AND requester_sender_id=?
       ORDER BY created_at DESC LIMIT 1`,
    ).get(input.code.trim().toUpperCase(), input.installationId, input.senderId) as { announcement_id: string } | null;
    return row === null ? null : this.get(row.announcement_id);
  }

  /** Whether any Agent request with this code exists in the installation (for “only the requester” replies). */
  requestCodeExists(installationId: string, code: string): boolean {
    return this.db.query(
      `SELECT 1 FROM agent_announcements WHERE origin='agent_request' AND confirm_code=? AND requester_installation_id=? LIMIT 1`,
    ).get(code.trim().toUpperCase(), installationId) !== null;
  }

  respondToRequest(input: {
    commandId: string;
    announcementId: string;
    installationId: string;
    senderId: string;
    decision: "confirm" | "cancel";
    now: number;
  }): AgentAnnouncement {
    const type: AnnouncementEventType = input.decision === "confirm" ? "requester_confirmed" : "draft_cancelled";
    return this.#mutateUserCommand({
      commandId: input.commandId,
      announcementId: input.announcementId,
      expectedType: type,
      mutate: () => {
        const current = this.#required(input.announcementId);
        if (
          current.origin !== "agent_request" || current.request === null ||
          current.request.installationId !== input.installationId || current.request.senderId !== input.senderId
        ) throw new AnnouncementRequestError("not_requester", "only the requester can answer this push request");
        if (current.status !== "draft") throw new AnnouncementRequestError("not_pending", "this push request is no longer pending");
        if (current.request.expiresAt !== null && current.request.expiresAt <= input.now) {
          throw new AnnouncementRequestError("expired", "this push request has expired");
        }
        this.#appendAndApply(this.#makeEvent({
          commandId: input.commandId,
          announcementId: input.announcementId,
          targetId: null,
          type,
          occurredAt: timestamp(input.now),
          payload: { senderId: input.senderId },
        }));
      },
    });
  }

  /** Expire pending Agent requests whose confirmation window has passed. */
  expireRequests(now: number): number {
    const rows = this.db.query(
      `SELECT announcement_id FROM agent_announcements
       WHERE origin='agent_request' AND status='draft' AND expires_at IS NOT NULL AND expires_at<=?`,
    ).all(timestamp(now)) as Array<{ announcement_id: string }>;
    for (const row of rows) {
      this.#appendAndApply(this.#makeEvent({
        commandId: `expire:${row.announcement_id}`,
        announcementId: row.announcement_id,
        targetId: null,
        type: "draft_expired",
        occurredAt: now,
        payload: {},
      }));
    }
    return rows.length;
  }

  /**
   * Pending Agent requests whose exact content and confirmation code have not
   * yet been shown to the requester by the host.
   */
  pendingConfirmationPrompts(now: number, limit = 5): AgentAnnouncement[] {
    const rows = this.db.query(
      `SELECT a.announcement_id FROM agent_announcements a
       WHERE a.origin='agent_request' AND a.status='draft' AND a.confirm_code<>''
         AND (a.expires_at IS NULL OR a.expires_at>?)
         AND NOT EXISTS (SELECT 1 FROM agent_announcement_events e
           WHERE e.announcement_id=a.announcement_id AND e.event_type='confirmation_prompted')
       ORDER BY a.created_at,a.announcement_id LIMIT ?`,
    ).all(timestamp(now), limit) as Array<{ announcement_id: string }>;
    return rows.map((row) => this.#required(row.announcement_id));
  }

  /** Whether an unexpired Agent request from this source still waits for its confirmation prompt. */
  hasUnpromptedRequest(sourceId: string, now: number): boolean {
    return this.db.query(
      `SELECT 1 FROM agent_announcements a
       WHERE a.origin='agent_request' AND a.status='draft' AND a.confirm_code<>'' AND a.source_id=?
         AND (a.expires_at IS NULL OR a.expires_at>?)
         AND NOT EXISTS (SELECT 1 FROM agent_announcement_events e
           WHERE e.announcement_id=a.announcement_id AND e.event_type='confirmation_prompted')
       LIMIT 1`,
    ).get(sourceId, timestamp(now)) !== null;
  }

  recordConfirmationPrompt(input: { announcementId: string; outcome: string; now: number }): void {
    this.#appendAndApply(this.#makeEvent({
      commandId: `confirmation-prompt:${input.announcementId}`,
      announcementId: input.announcementId,
      targetId: null,
      type: "confirmation_prompted",
      occurredAt: timestamp(input.now),
      payload: { outcome: input.outcome.slice(0, 200) },
    }));
  }

  /** Agent requests by one requester since a time (drafts included, cancelled/expired excluded). */
  countRequesterRequests(input: { installationId: string; senderId: string; since: number }): number {
    const row = this.db.query(
      `SELECT COUNT(*) AS count FROM agent_announcements
       WHERE origin='agent_request' AND requester_installation_id=? AND requester_sender_id=? AND created_at>?
         AND status NOT IN ('expired','cancelled')`,
    ).get(input.installationId, input.senderId, input.since) as { count: number };
    return Number(row.count);
  }

  /** Agent requests through one binding since a time. */
  countBindingRequests(input: { bindingId: string; since: number }): number {
    const row = this.db.query(
      `SELECT COUNT(*) AS count FROM agent_announcement_delivery_schedule s
       JOIN agent_announcements a ON a.announcement_id=s.announcement_id
       WHERE s.binding_id=? AND a.origin='agent_request' AND a.created_at>? AND a.status NOT IN ('expired','cancelled')`,
    ).get(input.bindingId, input.since) as { count: number };
    return Number(row.count);
  }

  /**
   * Agent-requested robot targets that crash recovery dead-lettered as
   * outcome_unknown (lease lost mid-send) and whose requester has not yet been
   * told. The lease-lost and origin-notice command ids share the
   * `<announcement>:<target>:<attempt>` suffix, which is what pairs them.
   * Only losses after `since` qualify, so an upgrade does not replay old ones.
   */
  pendingLeaseLostNotices(since: number, limit = 5): Array<{
    announcement: AgentAnnouncement;
    target: Extract<AnnouncementTarget, { kind: "robot" }>;
    attempt: number;
    reason: string;
  }> {
    const rows = this.db.query(
      `SELECT e.announcement_id,e.target_id,e.command_id,e.payload_json FROM agent_announcement_events e
       JOIN agent_announcements a ON a.announcement_id=e.announcement_id
       WHERE e.event_type='target_dead_lettered' AND e.command_id LIKE 'lease-lost:%'
         AND e.occurred_at>? AND a.origin='agent_request'
         AND NOT EXISTS (SELECT 1 FROM agent_announcement_events n
           WHERE n.command_id='origin-notice:' || substr(e.command_id, 12))
       ORDER BY e.sequence LIMIT ?`,
    ).all(timestamp(since), limit) as Array<{ announcement_id: string; target_id: string; command_id: string; payload_json: string }>;
    return rows.flatMap((row) => {
      const target = this.#target(row.announcement_id, row.target_id);
      if (target === null || target.kind !== "robot") return [];
      const attempt = Number(row.command_id.slice(row.command_id.lastIndexOf(":") + 1));
      let reason = "outcome_unknown";
      try {
        const payload = JSON.parse(row.payload_json) as { error?: unknown };
        if (typeof payload.error === "string" && payload.error !== "") reason = payload.error;
      } catch {
        // Keep the generic reason.
      }
      return [{ announcement: this.#required(row.announcement_id), target, attempt: Number.isSafeInteger(attempt) ? attempt : 0, reason }];
    });
  }

  recordOriginNotice(input: { announcementId: string; targetId: string; attempt?: number; outcome: string; now: number }): void {
    this.#appendAndApply(this.#makeEvent({
      commandId: `origin-notice:${input.announcementId}:${input.targetId}:${input.attempt ?? 0}`,
      announcementId: input.announcementId,
      targetId: input.targetId,
      type: "origin_notice_sent",
      occurredAt: timestamp(input.now),
      payload: { outcome: input.outcome.slice(0, 200) },
    }));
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
      origin: row.origin,
      title: row.title,
      links: JSON.parse(row.links_json) as AnnouncementLink[],
      request: row.origin !== "agent_request" ? null : {
        installationId: row.requester_installation_id,
        senderId: row.requester_sender_id,
        displayName: row.requester_display_name,
        sourceKind: row.source_kind as AnnouncementRequest["sourceKind"],
        sourceId: row.source_id,
        sourceRunId: row.source_run_id,
        intentAnchor: row.intent_anchor as AnnouncementRequest["intentAnchor"],
        confirmCode: row.confirm_code,
        expiresAt: row.expires_at === null ? null : Number(row.expires_at),
      },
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
      const request = (payload.request ?? null) as (AnnouncementRequest | null);
      this.db.query(
        `INSERT INTO agent_announcements(
           announcement_id,agent_id,agent_revision,agent_display_name,prompt,body,
           status,revision,target_count,delivered_count,failed_count,
           created_at,confirmed_at,updated_at,origin,title,links_json,
           requester_installation_id,requester_sender_id,requester_display_name,
           source_kind,source_id,source_run_id,intent_anchor,confirm_code,expires_at
         ) VALUES(?,?,?,?,?,?,'draft',1,?,0,0,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
        String(payload.origin ?? "operator"),
        String(payload.title ?? ""),
        JSON.stringify(payload.links ?? []),
        request?.installationId ?? "",
        request?.senderId ?? "",
        request?.displayName ?? "",
        request?.sourceKind ?? "",
        request?.sourceId ?? "",
        request?.sourceRunId ?? "",
        request?.intentAnchor ?? "",
        request?.confirmCode ?? "",
        request?.expiresAt ?? null,
      );
      for (const target of targets) {
        // Events written before schema 43 carry no kind: they are conversations.
        const robot = isRobotTarget(target);
        this.db.query(
          `INSERT INTO agent_announcement_delivery_schedule(
             announcement_id,target_id,ordinal,target_kind,destination_key,installation_id,provider,
             connection_id,conversation_id,conversation_kind,sender_id,binding_id,robot_id,display_name,
             status,attempt_count,lease_owner,lease_until,available_at,
             provider_message_id,last_error,delivered_at,memory_retained,
             created_at,updated_at
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',0,NULL,NULL,?,'','',NULL,0,?,?)`,
        ).run(
          event.announcementId,
          target.targetId,
          target.ordinal,
          robot ? "robot" : "conversation",
          destinationKey(target),
          robot ? null : target.installationId,
          robot ? null : target.provider,
          robot ? null : target.connectionId,
          robot ? null : target.conversationId,
          robot ? null : target.conversationKind,
          robot ? null : target.senderId,
          robot ? target.bindingId : "",
          robot ? target.robotId : "",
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
    if (event.type === "draft_expired" || event.type === "draft_cancelled") {
      this.db.query(
        `UPDATE agent_announcements SET status=?,revision=revision+1,updated_at=?
         WHERE announcement_id=? AND status='draft'`,
      ).run(event.type === "draft_expired" ? "expired" : "cancelled", event.occurredAt, event.announcementId);
      return;
    }
    if (event.type === "origin_notice_sent" || event.type === "confirmation_prompted") return;
    if (event.type === "redacted") {
      this.db.query(
        `UPDATE agent_announcements SET body=?,prompt=?,title=CASE WHEN title='' THEN '' ELSE ? END,updated_at=?
         WHERE announcement_id=?`,
      ).run(ANNOUNCEMENT_REDACTED_TEXT, ANNOUNCEMENT_REDACTED_TEXT, ANNOUNCEMENT_REDACTED_TEXT, event.occurredAt, event.announcementId);
      return;
    }
    if (event.type === "digest_cancelled") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='dead_letter',lease_owner=NULL,lease_until=NULL,last_error=?,updated_at=?
         WHERE announcement_id=? AND status<>'delivered'`,
      ).run(`cancelled: ${String(payload.reason)}`, event.occurredAt, event.announcementId);
      this.db.query(
        `UPDATE agent_announcements SET status='cancelled',revision=revision+1,updated_at=? WHERE announcement_id=?`,
      ).run(event.occurredAt, event.announcementId);
      return;
    }
    if (event.type === "confirmed" || event.type === "requester_confirmed") {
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
    } else if (event.type === "robot_throttled") {
      this.db.query(
        `UPDATE agent_announcement_delivery_schedule
         SET status='retry',lease_owner=NULL,lease_until=NULL,available_at=?,attempt_count=?,
             last_error=?,updated_at=? WHERE announcement_id=? AND target_id=?`,
      ).run(
        Number(payload.availableAt),
        Number(payload.attemptCount),
        String(payload.error),
        event.occurredAt,
        event.announcementId,
        event.targetId,
      );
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
