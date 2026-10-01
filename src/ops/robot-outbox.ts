import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { RobotSubscription } from "./robot-subscription.ts";

/** Additive, idempotent DDL. The registry owns schema_meta and installation. */
export const ROBOT_OUTBOX_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS robot_outbox (
  outbox_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('progress','lifecycle','terminal')),
  status TEXT NOT NULL CHECK(status IN ('pending','sent','failed','superseded','coalesced')),
  message_json TEXT NOT NULL CHECK(json_valid(message_json)),
  suppressed_count INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  cursor INTEGER NOT NULL,
  next_eligible_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  last_error TEXT,
  UNIQUE(subscription_id, source_event_id)
);
CREATE INDEX IF NOT EXISTS idx_robot_outbox_pending
  ON robot_outbox(subscription_id, status, next_eligible_at, cursor)
  WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_robot_outbox_task
  ON robot_outbox(task_id, subscription_id, cursor);
CREATE TRIGGER IF NOT EXISTS robot_outbox_immutable_sent BEFORE UPDATE ON robot_outbox
WHEN OLD.status='sent' AND NEW.status!='sent'
BEGIN SELECT RAISE(ABORT,'sent outbox items are immutable'); END;
`;

export type OutboxItemKind = "progress" | "lifecycle" | "terminal";
export type OutboxItemStatus = "pending" | "sent" | "failed" | "superseded" | "coalesced";

export interface OutboxMessage {
  title: string;
  body: string;
  state: string;
  phaseText: string;
  targetNames: string[];
  elapsedMs: number;
  resultSummary: string | null;
  limitations: string[];
}

export interface OutboxItem {
  outboxId: string;
  subscriptionId: string;
  sourceEventId: string;
  taskId: string;
  kind: OutboxItemKind;
  status: OutboxItemStatus;
  message: OutboxMessage;
  suppressedCount: number;
  attemptCount: number;
  cursor: number;
  nextEligibleAt: number;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
  lastError: string | null;
}

/** Events the projector consumes, matching OpsTaskEvent shape. */
export interface TaskEventForProjection {
  cursor: number;
  source: string;
  eventId: string;
  kind: string;
  observedAt: number;
  eventAt: number | null;
  data: Record<string, unknown>;
  taskId: string;
}

/** Task facts available for message projection. */
export interface TaskFacts {
  taskId: string;
  status: string;
  prompt: string;
  createdAt: number;
  explicitTargetIds: string[];
  targetDisplayNames?: Record<string, string>;
  result?: { summary?: string; limitations?: string[] } | null;
}

export interface ProjectionInput {
  subscription: RobotSubscription;
  events: TaskEventForProjection[];
  taskFacts: TaskFacts;
  now: number;
  /** Existing sourceEventIds already enqueued for this subscription (dedup). */
  existingSourceEventIds: Set<string>;
  /** Known secrets to redact from messages. */
  knownSecrets?: string[];
  /** Max prompt length before truncation. */
  promptBound?: number;
}

export interface ProjectedItem {
  outboxId: string;
  subscriptionId: string;
  sourceEventId: string;
  taskId: string;
  kind: OutboxItemKind;
  message: OutboxMessage;
  suppressedCount: number;
  cursor: number;
  createdAt: number;
}

/** Terminal statuses in the ops task model. */
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "unknown_outcome"]);
/** Lifecycle transitions that are never coalesced. */
const LIFECYCLE_TRANSITIONS = new Set(["running", "waiting", "cancelling", "completed", "failed", "cancelled", "unknown_outcome"]);
const DEFAULT_PROMPT_BOUND = 200;
const REDACTION_MARKER = "[REDACTED]";
const TRUNCATION_MARKER = "…[truncated]";

/** Wording for each state, ensuring unknown_outcome is never success/failure/cancellation. */
function stateLabel(status: string): string {
  switch (status) {
    case "queued": return "queued";
    case "running": return "running";
    case "waiting": return "waiting (action required)";
    case "cancelling": return "cancellation requested";
    case "completed": return "completed";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    case "unknown_outcome": return "outcome unknown";
    default: return status;
  }
}

function eventToStatus(kind: string, data: Record<string, unknown>): string | null {
  if (kind === "terminal") return data["status"] as string ?? null;
  if (kind === "running" || kind === "waiting") return kind;
  if (kind === "cancellation_requested" || kind === "cancellation_acknowledged") return "cancelling";
  return null;
}

function classifyEvent(event: TaskEventForProjection): OutboxItemKind | null {
  const kind = event.kind;
  if (kind === "progress" || kind === "note") return "progress";
  if (kind === "terminal") return "terminal";
  if (LIFECYCLE_TRANSITIONS.has(kind) || kind === "cancellation_requested" || kind === "cancellation_acknowledged") return "lifecycle";
  return null;
}

function isTerminalKind(itemKind: OutboxItemKind, event: TaskEventForProjection): boolean {
  return itemKind === "terminal" || TERMINAL_STATUSES.has(event.kind);
}

/** Redact known secrets from text. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    result = result.replaceAll(secret, REDACTION_MARKER);
  }
  return result;
}

/** Truncate text to a bound with an explicit marker. */
export function truncateText(text: string, bound: number): string {
  if (text.length <= bound) return text;
  return text.slice(0, bound) + TRUNCATION_MARKER;
}

function formatElapsed(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

function buildMessage(event: TaskEventForProjection, taskFacts: TaskFacts, now: number, knownSecrets: string[], promptBound: number): OutboxMessage {
  const kind = classifyEvent(event);
  let state: string;
  let phaseText: string;

  if (event.kind === "terminal") {
    state = (event.data["status"] as string) ?? "unknown";
    phaseText = `Task ${stateLabel(state)}`;
  } else if (event.kind === "progress" || event.kind === "note") {
    state = taskFacts.status;
    const rawText = (event.data["text"] as string) ?? "";
    phaseText = rawText;
  } else if (event.kind === "cancellation_requested") {
    state = "cancelling";
    phaseText = "Cancellation requested";
  } else if (event.kind === "cancellation_acknowledged") {
    state = "cancelling";
    phaseText = "Cancellation acknowledged by runtime";
  } else {
    const derived = eventToStatus(event.kind, event.data);
    state = derived ?? taskFacts.status;
    phaseText = `Task ${stateLabel(state)}`;
  }

  const targetNames = taskFacts.explicitTargetIds.map((id) => taskFacts.targetDisplayNames?.[id] ?? id);
  const elapsedMs = Math.max(0, now - taskFacts.createdAt);
  const resultSummary = taskFacts.result?.summary ?? null;
  const limitations = taskFacts.result?.limitations ?? [];

  // Redact FIRST, then bound. Truncating before redaction can cut a secret so its
  // surviving prefix no longer matches the full value and leaks. Every field that
  // leaves in the message is redacted, not just title/body: the sender re-emits
  // phaseText/targetNames/resultSummary/limitations verbatim.
  const safePhase = redactSecrets(phaseText, knownSecrets);
  const safeSummary = resultSummary === null ? null : redactSecrets(resultSummary, knownSecrets);
  const safeLimitations = limitations.map((limitation) => redactSecrets(limitation, knownSecrets));
  const safeTargets = targetNames.map((target) => redactSecrets(target, knownSecrets));
  const promptSnippet = truncateText(redactSecrets(taskFacts.prompt, knownSecrets), promptBound);
  const titleParts = [
    `[${stateLabel(state)}]`,
    taskFacts.taskId.slice(0, 8),
  ];
  let title = titleParts.join(" ");
  const body = [
    `State: ${stateLabel(state)}`,
    safePhase ? `Phase: ${safePhase}` : "",
    safeTargets.length > 0 ? `Targets: ${safeTargets.join(", ")}` : "",
    `Elapsed: ${formatElapsed(elapsedMs)}`,
    safeSummary ? `Result: ${safeSummary}` : "",
    safeLimitations.length > 0 ? `Limitations: ${safeLimitations.join("; ")}` : "",
    `Prompt: ${promptSnippet}`,
  ].filter(Boolean).join("\n");

  title = redactSecrets(title, knownSecrets);
  return {
    title: title.slice(0, 120),
    body: body.slice(0, 4_000),
    state,
    phaseText: safePhase.slice(0, 500),
    targetNames: safeTargets,
    elapsedMs,
    resultSummary: safeSummary,
    limitations: safeLimitations,
  };
}

/**
 * Pure projector: given a subscription and a page of task events, returns the
 * outbox items to enqueue. Idempotent (skips events already in existingSourceEventIds),
 * order-preserving (events processed in cursor order).
 *
 * Coalescing: progress events within the coalescing window collapse into one item
 * carrying the latest text plus suppressed count. Lifecycle/terminal events are
 * NEVER coalesced.
 */
export function projectOutboxItems(input: ProjectionInput): ProjectedItem[] {
  const { subscription, events, taskFacts, now, existingSourceEventIds } = input;
  const knownSecrets = input.knownSecrets ?? [];
  const promptBound = input.promptBound ?? DEFAULT_PROMPT_BOUND;
  const items: ProjectedItem[] = [];
  const filter = subscription.eventFilter;

  // Sort events by cursor to preserve order
  const sorted = [...events].sort((a, b) => a.cursor - b.cursor);

  // Track the last progress item for coalescing, plus the observedAt that opened the
  // current coalescing window. Comparing against the item's createdAt (projection
  // "now") would make every event look instantaneous and collapse the whole page.
  let lastProgressItem: ProjectedItem | null = null;
  let progressWindowStart: number | null = null;

  for (const event of sorted) {
    // Skip events already enqueued
    if (existingSourceEventIds.has(event.eventId)) continue;

    const kind = classifyEvent(event);
    if (kind === null) continue; // Not a pushable event kind

    // Check event filter
    if (kind === "progress") {
      if (!filter.includeProgress) continue;
    } else {
      // lifecycle or terminal: check transitions filter
      const status = eventToStatus(event.kind, event.data);
      if (kind === "terminal") {
        const terminalStatus = (event.data["status"] as string) ?? "";
        if (!filter.transitions.includes(terminalStatus as typeof filter.transitions[number])) continue;
      } else if (status && !filter.transitions.includes(status as typeof filter.transitions[number])) {
        continue;
      }
    }

    const message = buildMessage(event, taskFacts, now, knownSecrets, promptBound);

    if (kind === "progress" && subscription.coalesceWindowMs > 0 && lastProgressItem !== null && progressWindowStart !== null) {
      // Check if within coalescing window (measured between event observations)
      const timeSinceWindowStart = event.observedAt - progressWindowStart;
      if (timeSinceWindowStart <= subscription.coalesceWindowMs) {
        // Coalesce: update the last progress item with new text, increment suppressed count
        lastProgressItem.message = message;
        lastProgressItem.suppressedCount += 1;
        lastProgressItem.cursor = event.cursor;
        lastProgressItem.sourceEventId = event.eventId;
        continue;
      }
    }

    const item: ProjectedItem = {
      outboxId: randomUUID(),
      subscriptionId: subscription.subscriptionId,
      sourceEventId: event.eventId,
      taskId: event.taskId,
      kind,
      message,
      suppressedCount: 0,
      cursor: event.cursor,
      createdAt: now,
    };
    items.push(item);
    if (kind === "progress") {
      lastProgressItem = item;
      progressWindowStart = event.observedAt;
    } else {
      lastProgressItem = null;
      progressWindowStart = null;
    }
  }

  return items;
}

// ── Outbox Store ────────────────────────────────────────────────────────────

export type SendOutcome =
  | { kind: "delivered" }
  | { kind: "timeout" }
  | { kind: "failed"; error: string };

/** Port for actual message delivery. Tests inject a stub. */
export interface OutboxSender {
  send(item: OutboxItem, subscription: RobotSubscription): Promise<SendOutcome>;
}

interface OutboxRow {
  outbox_id: string; subscription_id: string; source_event_id: string; task_id: string;
  kind: OutboxItemKind; status: OutboxItemStatus; message_json: string;
  suppressed_count: number; attempt_count: number; cursor: number;
  next_eligible_at: number; created_at: number; updated_at: number;
  sent_at: number | null; last_error: string | null;
}

function rowToItem(row: OutboxRow): OutboxItem {
  return {
    outboxId: row.outbox_id,
    subscriptionId: row.subscription_id,
    sourceEventId: row.source_event_id,
    taskId: row.task_id,
    kind: row.kind,
    status: row.status,
    message: JSON.parse(row.message_json) as OutboxMessage,
    suppressedCount: row.suppressed_count,
    attemptCount: row.attempt_count,
    cursor: row.cursor,
    nextEligibleAt: row.next_eligible_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sentAt: row.sent_at,
    lastError: row.last_error,
  };
}

/** Backoff: 2^attempt * baseMs, capped at maxMs. */
function backoffMs(attempt: number, baseMs = 5_000, maxMs = 300_000): number {
  return Math.min(maxMs, baseMs * Math.pow(2, attempt));
}

export class RobotOutboxStore {
  constructor(private readonly db: Database) {}

  /** Enqueue projected items, skipping duplicates by (subscriptionId, sourceEventId). */
  enqueue(items: ProjectedItem[], now: number): OutboxItem[] {
    const results: OutboxItem[] = [];
    const insertStmt = this.db.query(
      `INSERT OR IGNORE INTO robot_outbox(outbox_id,subscription_id,source_event_id,task_id,kind,status,
        message_json,suppressed_count,attempt_count,cursor,next_eligible_at,created_at,updated_at)
       VALUES(?,?,?,?,?,'pending',?,?,0,?,0,?,?)`,
    );
    this.db.transaction(() => {
      for (const item of items) {
        const changes = insertStmt.run(
          item.outboxId, item.subscriptionId, item.sourceEventId, item.taskId,
          item.kind, JSON.stringify(item.message), item.suppressedCount,
          item.cursor, item.createdAt, item.createdAt,
        ).changes;
        if (changes > 0) {
          results.push(this.get(item.outboxId)!);
        }
      }
    }).immediate();
    return results;
  }

  get(outboxId: string): OutboxItem | null {
    const row = this.db.query("SELECT * FROM robot_outbox WHERE outbox_id=?").get(outboxId) as OutboxRow | null;
    return row ? rowToItem(row) : null;
  }

  /** Fetch pending items eligible for delivery, ordered by cursor. */
  pendingForSubscription(subscriptionId: string, now: number, limit = 20): OutboxItem[] {
    const rows = this.db.query(
      `SELECT * FROM robot_outbox
       WHERE subscription_id=? AND status='pending' AND next_eligible_at<=?
       ORDER BY cursor LIMIT ?`,
    ).all(subscriptionId, now, limit) as OutboxRow[];
    return rows.map(rowToItem);
  }

  /** Count sends within the rate window for a subscription. */
  sendsInWindow(subscriptionId: string, now: number, windowMs = 60_000): number {
    const row = this.db.query(
      "SELECT COUNT(*) AS count FROM robot_outbox WHERE subscription_id=? AND sent_at>? AND sent_at<=?",
    ).get(subscriptionId, now - windowMs, now) as { count: number };
    return Number(row.count);
  }

  /** Get the highest cursor for a subscription (for resume). */
  highestCursor(subscriptionId: string): number {
    const row = this.db.query(
      "SELECT MAX(cursor) AS max_cursor FROM robot_outbox WHERE subscription_id=?",
    ).get(subscriptionId) as { max_cursor: number | null };
    return row.max_cursor ?? 0;
  }

  /** Get the highest cursor for one (subscription, task) pair. Task event cursors are
   * per-task counters, so resuming a task must use its own high-water mark: a
   * subscription-wide MAX would permanently skip every other task's earlier events. */
  highestCursorForTask(subscriptionId: string, taskId: string): number {
    const row = this.db.query(
      "SELECT MAX(cursor) AS max_cursor FROM robot_outbox WHERE subscription_id=? AND task_id=?",
    ).get(subscriptionId, taskId) as { max_cursor: number | null };
    return row.max_cursor ?? 0;
  }

  /** Get all sourceEventIds for a subscription (for dedup). */
  sourceEventIds(subscriptionId: string): Set<string> {
    const rows = this.db.query(
      "SELECT source_event_id FROM robot_outbox WHERE subscription_id=?",
    ).all(subscriptionId) as Array<{ source_event_id: string }>;
    return new Set(rows.map((r) => r.source_event_id));
  }

  /** History of all items for a subscription. */
  history(subscriptionId: string, limit = 100): OutboxItem[] {
    const rows = this.db.query(
      "SELECT * FROM robot_outbox WHERE subscription_id=? ORDER BY cursor DESC LIMIT ?",
    ).all(subscriptionId, limit) as OutboxRow[];
    return rows.map(rowToItem);
  }

  /** Mark an item as sent. */
  markSent(outboxId: string, now: number): void {
    this.db.query(
      "UPDATE robot_outbox SET status='sent',sent_at=?,updated_at=?,attempt_count=attempt_count+1 WHERE outbox_id=? AND status='pending'",
    ).run(now, now, outboxId);
  }

  /** Mark an item as failed with error. */
  markFailed(outboxId: string, error: string, now: number): void {
    this.db.query(
      `UPDATE robot_outbox SET status='failed',last_error=?,updated_at=?,attempt_count=attempt_count+1
       WHERE outbox_id=?`,
    ).run(error.slice(0, 2_000), now, outboxId);
  }

  /** Record an uncertain/timeout outcome: increment attempt, defer with backoff. NOT marked as sent. */
  markUncertain(outboxId: string, now: number): void {
    const item = this.get(outboxId);
    if (!item) return;
    const nextAttempt = item.attemptCount + 1;
    const nextEligible = now + backoffMs(nextAttempt);
    this.db.query(
      `UPDATE robot_outbox SET attempt_count=?,next_eligible_at=?,updated_at=?,last_error='timeout'
       WHERE outbox_id=? AND status='pending'`,
    ).run(nextAttempt, nextEligible, now, outboxId);
  }

  /** Defer a pending item due to rate cap. */
  deferForRate(outboxId: string, now: number, retryAt: number): void {
    this.db.query(
      "UPDATE robot_outbox SET next_eligible_at=?,updated_at=?,attempt_count=attempt_count+1 WHERE outbox_id=? AND status='pending'",
    ).run(retryAt, now, outboxId);
  }

  /** Mark a pending item as superseded (e.g., by a coalesced newer item). */
  markSuperseded(outboxId: string, now: number): void {
    this.db.query(
      "UPDATE robot_outbox SET status='superseded',updated_at=? WHERE outbox_id=? AND status='pending'",
    ).run(now, outboxId);
  }

  /** Mark a pending item as coalesced into another. */
  markCoalesced(outboxId: string, now: number): void {
    this.db.query(
      "UPDATE robot_outbox SET status='coalesced',updated_at=? WHERE outbox_id=? AND status='pending'",
    ).run(now, outboxId);
  }
}

/**
 * Deliver step: takes a sender port, processes pending items for a subscription
 * respecting rate caps and recording outcomes truthfully.
 * Returns the number of items processed.
 */
export async function deliverOutbox(options: {
  outbox: RobotOutboxStore;
  subscription: RobotSubscription;
  sender: OutboxSender;
  now: number;
  /** Max items to process in one batch. */
  batchSize?: number;
  /** Binding epoch of the subscription's current scope plus a resolver for the epoch
   * each queued item was projected under. Items from a superseded epoch are abandoned
   * instead of delivered: a rebind opens a fresh channel and old-epoch history is
   * deliberately not re-broadcast. */
  expectedEpoch?: number;
  epochOfTask?: (taskId: string) => number | null;
}): Promise<number> {
  const { outbox, subscription, sender, now } = options;
  const batchSize = options.batchSize ?? 20;

  if (!subscription.enabled) return 0;

  const pending = outbox.pendingForSubscription(subscription.subscriptionId, now, batchSize);
  let processed = 0;

  for (const item of pending) {
    if (options.expectedEpoch !== undefined && options.epochOfTask !== undefined) {
      if (options.epochOfTask(item.taskId) !== options.expectedEpoch) {
        outbox.markFailed(item.outboxId, "epoch_superseded", now);
        processed++;
        continue;
      }
    }
    // Rate cap check
    const sentRecently = outbox.sendsInWindow(subscription.subscriptionId, now);
    if (sentRecently >= subscription.rateCapPerMinute) {
      // Defer with backoff, do not drop
      const retryAt = now + backoffMs(item.attemptCount);
      outbox.deferForRate(item.outboxId, now, retryAt);
      processed++;
      continue;
    }

    // Attempt delivery
    const outcome = await sender.send(item, subscription);
    switch (outcome.kind) {
      case "delivered":
        outbox.markSent(item.outboxId, now);
        break;
      case "timeout":
        // Uncertain: NOT recorded as sent. It may still have consumed the robot's
        // quota, so stop this batch rather than risk exceeding the per-minute cap.
        outbox.markUncertain(item.outboxId, now);
        processed++;
        return processed;
      case "failed":
        outbox.markFailed(item.outboxId, outcome.error, now);
        break;
    }
    processed++;
  }

  return processed;
}
