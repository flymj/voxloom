/**
 * Durable personal schedules (control-store schema v25). Every read and write is scoped by user id; a schedule of
 * another user is indistinguishable from a missing one. Schedule math is the routines' own (src/automation/schedule.ts).
 */
import { z } from "zod";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { nextRoutineOccurrence, normalizeRoutineSchedule, summarizeRoutineSchedule, type RoutineSchedule } from "../../automation/schedule.ts";
import { executionSourceFromBinding, scheduleExecutionSourceSchema, type ScheduleExecutionSource } from "./schedule-source.ts";
import type { PersonalRequestAgent, PersonalRequestSource } from "./model.ts";
import { AttentionStore } from "./attention-store.ts";

export const SCHEDULE_LIMIT = 20;
export const SCHEDULE_MESSAGE_MAX = 8_192;
/** Each occurrence is a full executor run, so personal schedules are slower than routines (which allow 60 s). */
export const SCHEDULE_MIN_INTERVAL_SECONDS = 900;
const MISSED_SCAN_LIMIT = 1_000;

const bindingText = z.string().min(1).max(512);
export const scheduleDestinationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("task_page") }).strict(),
  z.object({ kind: z.literal("agent_thread"), conversationId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u) }).strict(),
  z.object({ kind: z.literal("conversation"), provider: z.literal("dingtalk"), installationId: bindingText, connectionId: bindingText,
    connectionScope: bindingText, hostAccountId: bindingText, conversationId: bindingText, conversationKind: z.enum(["direct", "group"]), deliveryTarget: z.literal("initiator").optional(), robotCode: bindingText.optional(),
    executionBinding: z.object({ epoch: z.number().int().nonnegative(), mode: z.enum(["none", "mcp", "mcp_shared_only", "account"]), shareSourceAccountId: bindingText.nullable() }).strict().optional(),
    recipient: z.object({ clientId: bindingText, corpId: bindingText, subjectKind: z.enum(["staff", "open"]), subjectId: bindingText, displayName: z.string().max(256) }).strict(),
    agentId: bindingText, ownerAccountId: bindingText, consent: z.object({ at: z.number().int().nonnegative(), requestId: bindingText }).strict(),
  }).strict(),
]).superRefine((destination, context) => {
  if (destination.kind === "conversation" && destination.deliveryTarget === "initiator" && (!destination.robotCode || destination.recipient.subjectKind !== "staff")) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "initiator_requires_staff_and_robot" });
  }
});
export type ScheduleDestination = z.infer<typeof scheduleDestinationSchema>;
export type ConversationDestination = Extract<ScheduleDestination, { kind: "conversation" }>;
/** `silent`: the run ended with nothing worth the person's attention, so nothing was sent (design 2026-11-15, decision 6). */
export type ScheduleDeliveryOutcome = "pending" | "delivered" | "silent" | "suppressed" | `merged:${number}` | "deferred" | `fallback:${string}`;
/**
 * Pacing (attention-policy.ts): `suppressed` repeats what was already told; `merged:<lead scheduledFor>` was delivered inside a combined
 * message; `deferred` is only ever a READ-time overlay of a pending occurrence that waits for quiet hours or a merge (the column stays
 * `pending`, so every send fence keeps working) and is never written.
 */
/** Public projections disclose only the conversation kind and last four characters, never addressing identities. */
export const scheduleDestinationViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("task_page") }).strict(),
  z.object({ kind: z.literal("agent_thread"), conversationId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u) }).strict(),
  z.object({ kind: z.literal("conversation"), provider: z.literal("dingtalk"), conversationKind: z.enum(["direct", "group"]), deliveryTarget: z.literal("initiator").optional(), conversationId: z.string().regex(/^…[\s\S]{1,8}$/u).max(9), consentAt: z.number().int().nonnegative() }).strict(),
]);
export type ScheduleDestinationView = z.infer<typeof scheduleDestinationViewSchema>;
export function scheduleDestinationView(destination: ScheduleDestination): ScheduleDestinationView {
  if (destination.kind === "task_page" || destination.kind === "agent_thread") return destination;
  return { kind: "conversation", provider: "dingtalk", conversationKind: destination.deliveryTarget === "initiator" ? "direct" : destination.conversationKind,
    ...(destination.deliveryTarget === "initiator" ? { deliveryTarget: destination.deliveryTarget } : {}), conversationId: `…${Array.from(destination.conversationId).slice(-4).join("")}`, consentAt: destination.consent.at };
}
export interface ScheduleRecord {
  scheduleId: string; userId: string; ownerAccountId: string; agentId: string; message: string;
  schedule: RoutineSchedule; timezone: string; destination: ScheduleDestination;
  /** null means historical provenance has not yet been verified. */
  executionSource: ScheduleExecutionSource | null;
  enabled: boolean; revision: number; nextRunAt: number | null; lastFiredAt: number | null;
  createdFromRequestId: string; createdAt: number; updatedAt: number;
}
export type ScheduleRunOutcome = "pending" | "created" | "skipped";
export interface ScheduleRun { scheduledFor: number; outcome: ScheduleRunOutcome; reason: string | null; requestId: string | null; createdAt: number; deliveryOutcome?: ScheduleDeliveryOutcome }
export interface DueOccurrence { schedule: ScheduleRecord; scheduledFor: number; missed: number }
/** An occurrence made durable but not yet acted on. `schedule` is null once the schedule was deleted. */
export interface PendingRun { scheduleId: string; scheduledFor: number; schedule: ScheduleRecord | null }

export type PersonalScheduleErrorCode = "invalid_input" | "not_found" | "stale" | "schedule_limit";
export class PersonalScheduleError extends Error {
  constructor(readonly code: PersonalScheduleErrorCode, readonly currentRevision?: number) { super(code); this.name = "PersonalScheduleError"; }
}
const fail = (code: PersonalScheduleErrorCode, currentRevision?: number): never => { throw new PersonalScheduleError(code, currentRevision); };

interface Row {
  schedule_id: string; user_id: string; owner_account_id: string; agent_id: string; message: string; schedule_json: string; timezone: string;
  destination_json: string; enabled: number; revision: number; next_run_at: number | null; last_fired_at: number | null;
  created_from_request_id: string; created_at: number; updated_at: number;
  execution_source_json?: string | null;
}
function record(row: Row): ScheduleRecord {
  return {
    scheduleId: row.schedule_id, userId: row.user_id, ownerAccountId: row.owner_account_id, agentId: row.agent_id, message: row.message,
    schedule: JSON.parse(row.schedule_json) as RoutineSchedule, timezone: row.timezone, destination: JSON.parse(row.destination_json) as ScheduleDestination,
    executionSource: row.execution_source_json == null ? null : scheduleExecutionSourceSchema.parse(JSON.parse(row.execution_source_json)),
    enabled: row.enabled === 1, revision: row.revision, nextRunAt: row.next_run_at, lastFiredAt: row.last_fired_at,
    createdFromRequestId: row.created_from_request_id, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function checkedMessage(message: unknown): string {
  if (typeof message !== "string" || message.trim() === "" || message.length > SCHEDULE_MESSAGE_MAX || !message.isWellFormed()
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(message)) return fail("invalid_input");
  return message;
}
function checkedSchedule(input: unknown, now: number): RoutineSchedule {
  let schedule: RoutineSchedule;
  try { schedule = normalizeRoutineSchedule(input, now); } catch { return fail("invalid_input"); }
  if (schedule.kind === "interval" && schedule.everySeconds < SCHEDULE_MIN_INTERVAL_SECONDS) return fail("invalid_input");
  return schedule;
}
function checkedDestination(input: unknown): ScheduleDestination {
  const parsed = scheduleDestinationSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  return parsed.data;
}
const text = (value: unknown, max = 256): string => {
  if (typeof value !== "string" || value === "" || value.length > max || !value.isWellFormed()) return fail("invalid_input");
  return value;
};

/** `2026-10-07T09:00:00+08:00`: the instant written in the schedule's own timezone. */
export function isoWithZone(instant: number, timezone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(instant).map(part => [part.type, part.value]));
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offsetMinutes = Math.round((wall - Math.floor(instant / 1000) * 1000) / 60_000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}
export function describeSchedule(record: ScheduleRecord): string { return summarizeRoutineSchedule(record.schedule); }

/** A one-shot that has fired and has nothing pending: it no longer counts toward the quota nor shows in active lists. */
function finishedOneShot(db: Database): string {
  const deliveryOutcome = db.query<{ name: string }, []>("PRAGMA table_info(personal_schedule_runs)").all().some(column => column.name === "delivery_outcome");
  return `json_extract(s.schedule_json,'$.kind')='once' AND s.next_run_at IS NULL AND s.last_fired_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM personal_schedule_runs r WHERE r.schedule_id=s.schedule_id AND (r.outcome='pending'${deliveryOutcome ? " OR r.delivery_outcome='pending'" : ""}))`;
}

export class PersonalScheduleStore {
  readonly #db: Database;
  constructor(db: Database) { this.#db = db; }
  /** The pacing store on the same database (created on first use). */
  attention(): AttentionStore { return new AttentionStore(this.#db); }

  #row(userId: string, scheduleId: string): Row | null {
    return this.#db.query<Row, [string, string]>("SELECT * FROM personal_schedules WHERE schedule_id=? AND user_id=? AND deleted_at IS NULL").get(scheduleId, userId);
  }
  /** Missing, deleted and foreign schedules are all not_found; a stale revision reports the current one. */
  #cas(userId: string, scheduleId: string, expectedRevision: number): Row {
    const row = this.#row(userId, scheduleId);
    if (row === null) return fail("not_found");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return fail("invalid_input");
    if (row.revision !== expectedRevision) return fail("stale", row.revision);
    return row;
  }

  create(input: { userId: string; ownerAccountId: string; agentId: string; message: unknown; schedule: unknown; destination: unknown; executionSource?: unknown; createdFromRequestId: string; now: number; /** `run_in_background`: the finished run wakes its conversation's Agent. */ background?: boolean }): ScheduleRecord {
    const message = checkedMessage(input.message);
    const schedule = checkedSchedule(input.schedule, input.now);
    const destination = checkedDestination(input.destination);
    if (destination.kind === "conversation" && (destination.agentId !== input.agentId || destination.ownerAccountId !== input.userId)) return fail("invalid_input");
    const parsedSource = scheduleExecutionSourceSchema.nullable().safeParse(input.executionSource === undefined
      ? (destination.kind === "conversation" ? executionSourceFromBinding(destination) : { kind: "personal" }) : input.executionSource);
    if (!parsedSource.success || (parsedSource.data?.kind === "conversation" && (parsedSource.data.agentId !== input.agentId || parsedSource.data.ownerAccountId !== input.userId))) return fail("invalid_input");
    const userId = text(input.userId), owner = text(input.ownerAccountId), agentId = text(input.agentId), requestId = text(input.createdFromRequestId);
    return this.#db.transaction(() => {
      // Same rows as the old account cap (paused and unfinished one-shots count; deleted and finished one-shots do not).
      // A create names an Agent, so only that Agent's rows count. An empty owner or agent id is not a product path
      // (`text` rejects it first); if one is ever absent, keep the account cap instead of an open quota.
      const base = `SELECT COUNT(*) AS n FROM personal_schedules s WHERE s.user_id=? AND s.deleted_at IS NULL AND NOT (${finishedOneShot(this.#db)})`;
      const live = owner === "" || agentId === ""
        ? this.#db.query<{ n: number }, [string]>(base).get(userId)!.n
        : this.#db.query<{ n: number }, [string, string, string]>(`${base} AND s.owner_account_id=? AND s.agent_id=?`).get(userId, owner, agentId)!.n;
      if (live >= SCHEDULE_LIMIT) return fail("schedule_limit");
      const scheduleId = randomUUID();
      const next = nextRoutineOccurrence(schedule, input.now);
      this.#db.query(`INSERT INTO personal_schedules(schedule_id,user_id,owner_account_id,agent_id,message,schedule_json,timezone,destination_json,enabled,revision,next_run_at,last_fired_at,created_from_request_id,created_at,updated_at,deleted_at)
        VALUES(?,?,?,?,?,?,?,?,1,1,?,NULL,?,?,?,NULL)`).run(scheduleId, userId, owner, agentId, message, JSON.stringify(schedule), schedule.timezone, JSON.stringify(destination), next, requestId, input.now, input.now);
      // Older-schema test/import handles can still create genuine legacy records.
      if (this.#db.query<{ name: string }, []>("PRAGMA table_info(personal_schedules)").all().some(column => column.name === "execution_source_json")) {
        this.#db.query("UPDATE personal_schedules SET execution_source_json=? WHERE schedule_id=?").run(parsedSource.data === null ? null : JSON.stringify(parsedSource.data), scheduleId);
      }
      if (input.background === true) {
        this.#db.exec(SCHEDULE_BACKGROUND_SCHEMA);
        this.#db.query("INSERT OR IGNORE INTO personal_schedule_background(schedule_id,marked_at) VALUES(?,?)").run(scheduleId, input.now);
      }
      return record(this.#row(userId, scheduleId)!);
    }).immediate();
  }
  /** Whether the schedule was registered by `run_in_background` (the flag table exists only once one was). */
  isBackground(scheduleId: string): boolean {
    try { return this.#db.query("SELECT 1 FROM personal_schedule_background WHERE schedule_id=?").get(scheduleId) !== null; } catch { return false; }
  }
  /** Includes tombstones so a delayed browser retry cannot resurrect a deleted creation command. */
  findCreation(userId: string, prefix: string): { schedule: ScheduleRecord; deleted: boolean } | null {
    const row = this.#db.query<Row & { deleted_at: number | null }, [string, number, string]>(
      "SELECT * FROM personal_schedules WHERE user_id=? AND substr(created_from_request_id,1,?)=? LIMIT 1"
    ).get(userId, prefix.length, prefix);
    return row ? { schedule: record(row), deleted: row.deleted_at !== null } : null;
  }
  /** A live schedule by id alone, for the operator CLI that holds no account. */
  find(scheduleId: string): ScheduleRecord | null {
    const row = this.#db.query<Row, [string]>("SELECT * FROM personal_schedules WHERE schedule_id=? AND deleted_at IS NULL").get(scheduleId);
    return row === null ? null : record(row);
  }
  get(userId: string, scheduleId: string): ScheduleRecord | null {
    const row = this.#row(userId, scheduleId);
    return row === null ? null : record(row);
  }
  /** Recovery is scoped to the original request and Agent, never the current delivery consent. */
  creationRequest(schedule: ScheduleRecord): { source: PersonalRequestSource; agent: PersonalRequestAgent } | null {
    const row = this.#db.query<{ source_json: string; agent_json: string }, [string, string]>(
      "SELECT source_json,agent_json FROM personal_requests WHERE request_id=? AND user_id=?").get(schedule.createdFromRequestId, schedule.userId);
    if (!row) return null;
    try {
      const agent = JSON.parse(row.agent_json) as PersonalRequestAgent;
      if (agent.ownerAccountId !== schedule.ownerAccountId || agent.agentId !== schedule.agentId) return null;
      return { source: JSON.parse(row.source_json) as PersonalRequestSource, agent };
    } catch { return null; }
  }
  /** One-time evidence-based capture; ordinary updates have no execution-source field. */
  captureExecutionSource(schedule: ScheduleRecord, input: ScheduleExecutionSource): boolean {
    const source = scheduleExecutionSourceSchema.parse(input);
    if (source.kind === "conversation" && (source.agentId !== schedule.agentId || source.ownerAccountId !== schedule.userId)) return fail("invalid_input");
    return this.#db.query("UPDATE personal_schedules SET execution_source_json=? WHERE schedule_id=? AND user_id=? AND revision=? AND execution_source_json IS NULL")
      .run(JSON.stringify(source), schedule.scheduleId, schedule.userId, schedule.revision).changes === 1;
  }
  list(userId: string, options?: { includeFinished?: boolean }): ScheduleRecord[] {
    const filter = options?.includeFinished === true ? "" : ` AND NOT (${finishedOneShot(this.#db)})`;
    return this.#db.query<Row, [string]>(`SELECT * FROM personal_schedules s WHERE s.user_id=? AND s.deleted_at IS NULL${filter} ORDER BY s.created_at,s.schedule_id`).all(userId).map(record);
  }
  update(userId: string, scheduleId: string, expectedRevision: number, patch: { message?: unknown; schedule?: unknown; destination?: unknown }, now: number): ScheduleRecord {
    return this.#db.transaction(() => {
      const row = this.#cas(userId, scheduleId, expectedRevision);
      if (patch.message === undefined && patch.schedule === undefined && patch.destination === undefined) return fail("invalid_input");
      const message = patch.message === undefined ? row.message : checkedMessage(patch.message);
      const schedule = patch.schedule === undefined ? (JSON.parse(row.schedule_json) as RoutineSchedule) : checkedSchedule(patch.schedule, now);
      const destination = patch.destination === undefined ? (JSON.parse(row.destination_json) as ScheduleDestination) : checkedDestination(patch.destination);
      if (patch.destination !== undefined) this.#cancelDeliveries(scheduleId);
      // Editing the prompt must not move a due occurrence past the scheduler.
      const next = patch.schedule === undefined ? row.next_run_at : row.enabled === 1 ? nextRoutineOccurrence(schedule, now) : null;
      this.#db.query("UPDATE personal_schedules SET message=?,schedule_json=?,timezone=?,destination_json=?,next_run_at=?,revision=revision+1,updated_at=? WHERE schedule_id=?")
        .run(message, JSON.stringify(schedule), schedule.timezone, JSON.stringify(destination), next, now, scheduleId);
      return record(this.#row(userId, scheduleId)!);
    }).immediate();
  }
  setEnabled(userId: string, scheduleId: string, expectedRevision: number, enabled: boolean, now: number): ScheduleRecord {
    return this.#db.transaction(() => {
      const row = this.#cas(userId, scheduleId, expectedRevision);
      if (!enabled) this.#cancelDeliveries(scheduleId);
      let next: number | null = null;
      if (enabled) {
        next = nextRoutineOccurrence(JSON.parse(row.schedule_json) as RoutineSchedule, now);
        if (next === null) return fail("invalid_input"); // an expired once schedule has nothing left to run
      }
      this.#db.query("UPDATE personal_schedules SET enabled=?,next_run_at=?,revision=revision+1,updated_at=? WHERE schedule_id=?").run(enabled ? 1 : 0, next, now, scheduleId);
      return record(this.#row(userId, scheduleId)!);
    }).immediate();
  }
  remove(userId: string, scheduleId: string, expectedRevision: number, now: number): ScheduleRecord {
    return this.#db.transaction(() => {
      const row = this.#cas(userId, scheduleId, expectedRevision);
      this.#cancelDeliveries(scheduleId);
      this.#db.query("UPDATE personal_schedules SET enabled=0,next_run_at=NULL,revision=revision+1,updated_at=?,deleted_at=? WHERE schedule_id=?").run(now, now, scheduleId);
      return record({ ...row, enabled: 0, next_run_at: null, revision: row.revision + 1, updated_at: now });
    }).immediate();
  }
  /** A disabled user pauses every live schedule they own. */
  pauseUser(userId: string, now: number): number {
    for (const row of this.list(userId)) this.#cancelDeliveries(row.scheduleId);
    return this.#db.query("UPDATE personal_schedules SET enabled=0,next_run_at=NULL,revision=revision+1,updated_at=? WHERE user_id=? AND enabled=1 AND deleted_at IS NULL").run(now, userId).changes;
  }

  /**
   * Due schedules, advanced in the same transaction: recurring schedules move to their next occurrence after `now`, a once
   * schedule clears. Occurrences missed while nobody was polling collapse to the latest one; the earlier ones are recorded.
   */
  materializeDue(now: number, limit = 50): DueOccurrence[] {
    return this.#db.transaction(() => {
      const rows = this.#db.query<Row, [number, number]>("SELECT * FROM personal_schedules WHERE enabled=1 AND deleted_at IS NULL AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at,schedule_id LIMIT ?").all(now, limit);
      const due: DueOccurrence[] = [];
      for (const row of rows) {
        const schedule = JSON.parse(row.schedule_json) as RoutineSchedule;
        const occurrences = [row.next_run_at!];
        for (let cursor = row.next_run_at!; occurrences.length < MISSED_SCAN_LIMIT;) {
          const next = nextRoutineOccurrence(schedule, cursor);
          if (next === null || next > now) break;
          occurrences.push(next); cursor = next;
        }
        const latest = occurrences[occurrences.length - 1]!;
        const next = nextRoutineOccurrence(schedule, now);
        this.#db.query("UPDATE personal_schedules SET next_run_at=?,last_fired_at=?,updated_at=? WHERE schedule_id=?").run(next, latest, now, row.schedule_id);
        for (const missed of occurrences.slice(0, -1)) this.#insertRun(row.schedule_id, missed, "skipped", { reason: "missed_while_down" }, now);
        // Durable before it is acted on: a crash after this commit leaves a pending row the next tick picks up.
        this.#insertRun(row.schedule_id, latest, "pending", {}, now);
        this.#db.query("UPDATE personal_schedule_runs SET destination_json=?,execution_source_json=? WHERE schedule_id=? AND scheduled_for=? AND destination_json IS NULL").run(row.destination_json, row.execution_source_json ?? null, row.schedule_id, latest);
        due.push({ schedule: record({ ...row, next_run_at: next, last_fired_at: latest }), scheduledFor: latest, missed: occurrences.length - 1 });
      }
      return due;
    }).immediate();
  }
  /** Manually triggers a live schedule right now without altering its recurring `next_run_at` cadence. */
  enqueueManualRun(userId: string, scheduleId: string, now: number): { schedule: ScheduleRecord; scheduledFor: number } {
    return this.#db.transaction(() => {
      const existing = this.get(userId, scheduleId);
      if (existing === null) return fail("not_found");
      let candidate = Math.max(now, existing.lastFiredAt === null ? 0 : existing.lastFiredAt + 1);
      while (this.#db.query("SELECT 1 FROM personal_schedule_runs WHERE schedule_id=? AND scheduled_for=?").get(scheduleId, candidate) !== null) {
        candidate += 1;
      }
      this.#db.query("UPDATE personal_schedules SET last_fired_at=?,updated_at=? WHERE schedule_id=?").run(candidate, now, scheduleId);
      this.#insertRun(scheduleId, candidate, "pending", {}, now);
      this.#db.query("UPDATE personal_schedule_runs SET destination_json=?,execution_source_json=? WHERE schedule_id=? AND scheduled_for=?")
        .run(JSON.stringify(existing.destination), existing.executionSource === null ? null : JSON.stringify(existing.executionSource), scheduleId, candidate);
      return { schedule: this.get(userId, scheduleId)!, scheduledFor: candidate };
    }).immediate();
  }
  #insertRun(scheduleId: string, scheduledFor: number, outcome: ScheduleRunOutcome, detail: { requestId?: string; reason?: string }, now: number): boolean {
    return this.#db.query("INSERT OR IGNORE INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,reason,created_at) VALUES(?,?,?,?,?,?)")
      .run(scheduleId, scheduledFor, outcome, detail.requestId ?? null, detail.reason ?? null, now).changes === 1;
  }
  /** Pending occurrences, oldest first, each with its schedule as it is now (null when deleted). */
  listPending(limit: number): PendingRun[] {
    return this.#db.query<{ schedule_id: string; scheduled_for: number }, [number]>("SELECT schedule_id,scheduled_for FROM personal_schedule_runs WHERE outcome='pending' ORDER BY scheduled_for,schedule_id LIMIT ?")
      .all(Math.max(1, Math.trunc(limit))).map(run => {
        const row = this.#db.query<Row, [string]>("SELECT * FROM personal_schedules WHERE schedule_id=? AND deleted_at IS NULL").get(run.schedule_id);
        return { scheduleId: run.schedule_id, scheduledFor: run.scheduled_for, schedule: row === null ? null : record(row) };
      });
  }
  /** Resolves a pending occurrence once. False when it was not pending (already resolved or unknown): a no-op. */
  resolveRun(scheduleId: string, scheduledFor: number, outcome: "created" | "skipped", detail: { requestId?: string; reason?: string }, _now: number): boolean {
    return this.#db.query("UPDATE personal_schedule_runs SET outcome=?,request_id=?,reason=COALESCE(?,reason) WHERE schedule_id=? AND scheduled_for=? AND outcome='pending'")
      .run(outcome, detail.requestId ?? null, detail.reason ?? null, scheduleId, scheduledFor).changes === 1;
  }
  #cancelDeliveries(scheduleId: string): void {
    this.#db.query("UPDATE personal_schedule_runs SET delivery_outcome='fallback:binding_invalid:schedule_changed',reason='binding_invalid:schedule_changed' WHERE schedule_id=? AND delivery_outcome='pending'").run(scheduleId);
  }
  occurrence(scheduleId: string, scheduledFor: number): { schedule: ScheduleRecord | null; destination: ScheduleDestination; executionSource: ScheduleExecutionSource | null; deliveryOutcome: ScheduleDeliveryOutcome; sendKey: string | null } | null {
    const row = this.#db.query<{ user_id: string; destination_json: string | null; execution_source_json: string | null; delivery_outcome: ScheduleDeliveryOutcome; send_key: string | null }, [string, number]>(
      "SELECT s.user_id,r.destination_json,r.execution_source_json,r.delivery_outcome,r.send_key FROM personal_schedule_runs r JOIN personal_schedules s USING(schedule_id) WHERE schedule_id=? AND scheduled_for=?").get(scheduleId, scheduledFor);
    return row === null ? null : { schedule: this.get(row.user_id, scheduleId), destination: row.destination_json === null ? { kind: "task_page" } : checkedDestination(JSON.parse(row.destination_json)), executionSource: row.execution_source_json === null ? null : scheduleExecutionSourceSchema.parse(JSON.parse(row.execution_source_json)), deliveryOutcome: row.delivery_outcome, sendKey: row.send_key };
  }
  captureOccurrenceSource(scheduleId: string, scheduledFor: number, source: ScheduleExecutionSource): void {
    this.#db.query("UPDATE personal_schedule_runs SET execution_source_json=? WHERE schedule_id=? AND scheduled_for=? AND outcome='pending' AND execution_source_json IS NULL")
      .run(JSON.stringify(scheduleExecutionSourceSchema.parse(source)), scheduleId, scheduledFor);
  }
  recordDelivery(scheduleId: string, scheduledFor: number, outcome: Exclude<ScheduleDeliveryOutcome, "pending">): boolean {
    return this.#db.query("UPDATE personal_schedule_runs SET delivery_outcome=?,reason=CASE WHEN ? LIKE 'fallback:%' THEN substr(?,10) ELSE reason END,send_key=NULL WHERE schedule_id=? AND scheduled_for=? AND delivery_outcome='pending'")
      .run(outcome, outcome, outcome, scheduleId, scheduledFor).changes === 1;
  }
  /**
   * A task-page occurrence is recorded `delivered` when admitted, because its result is simply on the task page; a silent end
   * replaces that. A conversation occurrence can only become silent while still pending (nothing was sent).
   */
  recordSilent(scheduleId: string, scheduledFor: number): boolean {
    return this.#db.query(`UPDATE personal_schedule_runs SET delivery_outcome='silent',send_key=NULL WHERE schedule_id=? AND scheduled_for=? AND send_key IS NULL
      AND (delivery_outcome='pending' OR (delivery_outcome='delivered' AND (destination_json IS NULL OR json_extract(destination_json,'$.kind')='task_page')))`).run(scheduleId, scheduledFor).changes === 1;
  }
  /** The newest occurrences of a schedule before `scheduledFor` whose result was delivered, newest first. */
  deliveredBefore(scheduleId: string, scheduledFor: number, limit: number): Array<{ scheduledFor: number; requestId: string | null; destination: ScheduleDestination; executionSource: ScheduleExecutionSource | null }> {
    return this.#db.query<{ scheduled_for: number; request_id: string | null; destination_json: string | null; execution_source_json: string | null }, [string, number, number]>(
      "SELECT scheduled_for,request_id,destination_json,execution_source_json FROM personal_schedule_runs WHERE schedule_id=? AND scheduled_for<? AND (delivery_outcome='delivered' OR delivery_outcome LIKE 'merged:%') AND request_id IS NOT NULL ORDER BY scheduled_for DESC LIMIT ?")
      .all(scheduleId, scheduledFor, Math.max(1, Math.min(20, Math.trunc(limit)))).map(row => ({ scheduledFor: row.scheduled_for, requestId: row.request_id,
        destination: row.destination_json === null ? { kind: "task_page" as const } : checkedDestination(JSON.parse(row.destination_json)),
        executionSource: row.execution_source_json === null ? null : scheduleExecutionSourceSchema.parse(JSON.parse(row.execution_source_json)) }));
  }
  deliveryNeedsTrace(scheduleId: string, scheduledFor: number): boolean {
    return this.#db.query<{ delivery_traced: number }, [string, number]>("SELECT delivery_traced FROM personal_schedule_runs WHERE schedule_id=? AND scheduled_for=? AND delivery_outcome!='pending'").get(scheduleId, scheduledFor)?.delivery_traced === 0;
  }
  markDeliveryTraced(scheduleId: string, scheduledFor: number): void {
    this.#db.query("UPDATE personal_schedule_runs SET delivery_traced=1 WHERE schedule_id=? AND scheduled_for=?").run(scheduleId, scheduledFor);
  }
  beginSend(scheduleId: string, scheduledFor: number, key: string): boolean {
    return this.#db.query("UPDATE personal_schedule_runs SET send_key=? WHERE schedule_id=? AND scheduled_for=? AND delivery_outcome='pending' AND send_key IS NULL").run(key, scheduleId, scheduledFor).changes === 1;
  }
  finishSend(scheduleId: string, scheduledFor: number, key: string): void {
    this.#db.query("UPDATE personal_schedule_runs SET send_key=NULL WHERE schedule_id=? AND scheduled_for=? AND send_key=?").run(scheduleId, scheduledFor, key);
  }
  /** A pending occurrence whose result waits in the pacing store (quiet hours, merge window or a combined message). */
  #waiting(scheduleId: string, scheduledFor: number): boolean {
    try { return this.#db.query("SELECT 1 FROM attention_items WHERE schedule_id=? AND scheduled_for=? AND state IN ('ready','deferred','claimed')").get(scheduleId, scheduledFor) !== null; }
    catch { return false; }
  }
  listRuns(userId: string, scheduleId: string, limit: number): ScheduleRun[] {
    if (this.#row(userId, scheduleId) === null) return [];
    const bounded = Math.min(Math.max(1, Math.trunc(limit)), 50);
    return this.#db.query<{ scheduled_for: number; outcome: ScheduleRunOutcome; reason: string | null; request_id: string | null; created_at: number; delivery_outcome: ScheduleDeliveryOutcome }, [string, number]>(
      "SELECT scheduled_for,outcome,reason,request_id,created_at,delivery_outcome FROM personal_schedule_runs WHERE schedule_id=? ORDER BY scheduled_for DESC LIMIT ?").all(scheduleId, bounded)
      .map(row => {
        const outcome = row.delivery_outcome === "pending" && this.#waiting(scheduleId, row.scheduled_for) ? "deferred" as const : row.delivery_outcome;
        return { scheduledFor: row.scheduled_for, outcome: row.outcome, reason: row.reason, requestId: row.request_id, createdAt: row.created_at, ...(outcome === "pending" ? {} : { deliveryOutcome: outcome }) };
      });
  }
}

/**
 * Marks a schedule as a background task (`run_in_background`). A side table created on first use, like `personal_watches`: the control schema's
 * version chain and its offline gates stay untouched, and plain schedules have no row.
 */
export const SCHEDULE_BACKGROUND_SCHEMA = `CREATE TABLE IF NOT EXISTS personal_schedule_background (
  schedule_id TEXT PRIMARY KEY NOT NULL REFERENCES personal_schedules(schedule_id), marked_at INTEGER NOT NULL
);`;

export const PERSONAL_SCHEDULE_SCHEMA = `
CREATE TABLE personal_schedules (
  schedule_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  message TEXT NOT NULL, schedule_json TEXT NOT NULL, timezone TEXT NOT NULL, destination_json TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  next_run_at INTEGER, last_fired_at INTEGER, created_from_request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX personal_schedules_due ON personal_schedules(enabled,next_run_at);
CREATE INDEX personal_schedules_user ON personal_schedules(user_id,deleted_at);
CREATE TABLE personal_schedule_runs (
  schedule_id TEXT NOT NULL REFERENCES personal_schedules(schedule_id), scheduled_for INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('pending','created','skipped')), request_id TEXT, reason TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY(schedule_id, scheduled_for)
);
`;

/** v24 -> v25: immutable occurrence destination and durable, terminal delivery decisions. */
export const SCHEDULE_DELIVERY_SCHEMA = `
ALTER TABLE personal_schedule_runs ADD COLUMN destination_json TEXT;
ALTER TABLE personal_schedule_runs ADD COLUMN delivery_outcome TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE personal_schedule_runs ADD COLUMN send_key TEXT;
ALTER TABLE personal_schedule_runs ADD COLUMN delivery_traced INTEGER NOT NULL DEFAULT 0;
`;
