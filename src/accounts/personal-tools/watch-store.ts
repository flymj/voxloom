/**
 * Durable, vendor-agnostic async task monitors (`personal_watches`).
 *
 * Scoped strictly by `user_id`; another user's watch is indistinguishable from a missing one.
 * Plaintext wake tokens are never persisted (only their SHA-256 hex digest) and never returned in list/get views.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { MCP_SERVER_ID_PATTERN } from "../../config/settings.ts";
import {
  scheduleDestinationSchema,
  scheduleDestinationView,
  type ScheduleDestination,
  type ScheduleDestinationView,
} from "./schedule-store.ts";
import { scheduleExecutionSourceSchema, type ScheduleExecutionSource } from "./schedule-source.ts";

export const WATCH_LIMIT = 20;
export const WATCH_TITLE_MAX = 160;
export const WATCH_MESSAGE_MAX = 8_192;
export const WATCH_MIN_INTERVAL_SECONDS = 10;
export const WATCH_MAX_INTERVAL_SECONDS = 3_600;
export const WATCH_DEFAULT_INTERVAL_SECONDS = 15;
export const WATCH_DEFAULT_MAX_INTERVAL_SECONDS = 300;
export const WATCH_DEFAULT_DURATION_SECONDS = 7_200;
export const WATCH_MAX_DURATION_SECONDS = 86_400;
export const WATCH_DEFAULT_MAX_CHECKS_PROBE = 120;
export const WATCH_DEFAULT_MAX_CHECKS_AGENT = 20;
export const WATCH_MAX_CHECKS = 500;
export const WATCH_CIRCUIT_BREAKER_ERRORS = 5;
export const WATCH_SUMMARY_MAX = 300;
export const WATCH_ERROR_MAX = 240;

export const WATCH_MODES = ["mcp_tool", "agent_check", "mcp_task", "event"] as const;
export type WatchMode = (typeof WATCH_MODES)[number];

export const WATCH_STATUSES = ["active", "triggered", "completed", "expired", "cancelled", "failed"] as const;
export type WatchStatus = (typeof WATCH_STATUSES)[number];

export const PERSONAL_WATCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS personal_watches (
  watch_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  conversation_id TEXT,
  title TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('mcp_tool','agent_check','mcp_task','event')),
  probe_json TEXT NOT NULL CHECK(json_valid(probe_json)),
  condition_json TEXT CHECK(condition_json IS NULL OR json_valid(condition_json)),
  cadence_json TEXT NOT NULL CHECK(json_valid(cadence_json)),
  on_wake_json TEXT NOT NULL CHECK(json_valid(on_wake_json)),
  destination_json TEXT NOT NULL CHECK(json_valid(destination_json)),
  execution_source_json TEXT CHECK(execution_source_json IS NULL OR json_valid(execution_source_json)),
  wake_token_hash TEXT UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('active','triggered','completed','expired','cancelled','failed')),
  checks_run INTEGER NOT NULL DEFAULT 0 CHECK(checks_run >= 0),
  consecutive_errors INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_errors >= 0),
  last_probe_at INTEGER,
  last_probe_summary TEXT,
  last_notified_digest TEXT,
  last_error TEXT,
  next_check_at INTEGER,
  expires_at INTEGER NOT NULL,
  triggered_request_id TEXT,
  created_from_request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS personal_watches_user_status ON personal_watches(user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS personal_watches_due ON personal_watches(status, next_check_at);
CREATE INDEX IF NOT EXISTS personal_watches_expires ON personal_watches(status, expires_at);
`;

const scalarSchema = z.union([z.string().max(400), z.number().finite(), z.boolean(), z.null()]);
const safePathSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9_$.\[\]-]{1,160}$/u);

export type WatchLeafPredicate = {
  path: string;
  equals?: string | number | boolean | null | undefined;
  notEquals?: string | number | boolean | null | undefined;
  in?: Array<string | number | boolean | null> | undefined;
  notIn?: Array<string | number | boolean | null> | undefined;
  exists?: boolean | undefined;
  regex?: string | undefined;
};

export type WatchPredicate =
  | WatchLeafPredicate
  | { all: WatchPredicate[] }
  | { any: WatchPredicate[] };

const watchLeafPredicateSchema = z.object({
  path: safePathSchema,
  equals: scalarSchema.optional(),
  notEquals: scalarSchema.optional(),
  in: z.array(scalarSchema).min(1).max(32).optional(),
  notIn: z.array(scalarSchema).min(1).max(32).optional(),
  exists: z.boolean().optional(),
  regex: z.string().min(1).max(128).optional(),
}).strict().refine(
  (v) =>
    v.equals !== undefined
    || v.notEquals !== undefined
    || v.in !== undefined
    || v.notIn !== undefined
    || v.exists !== undefined
    || v.regex !== undefined,
  { message: "predicate_operator_required" },
);

function buildPredicateSchema(depth: number): z.ZodType<WatchPredicate> {
  if (depth <= 0) return watchLeafPredicateSchema;
  const child = buildPredicateSchema(depth - 1);
  return z.union([
    watchLeafPredicateSchema,
    z.object({ all: z.array(child).min(1).max(8) }).strict(),
    z.object({ any: z.array(child).min(1).max(8) }).strict(),
  ]);
}

export const watchPredicateSchema: z.ZodType<WatchPredicate> = buildPredicateSchema(3);

export const watchConditionSchema = z.object({
  until: watchPredicateSchema.optional(),
  notifyOn: watchPredicateSchema.optional(),
}).strict();
export type WatchCondition = z.infer<typeof watchConditionSchema>;

export const mcpToolProbeSchema = z.object({
  kind: z.literal("mcp_tool"),
  serverId: z.string().regex(MCP_SERVER_ID_PATTERN),
  tool: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]{1,128}$/u),
  arguments: z.record(z.string(), z.unknown()).default({}),
}).strict();

export const mcpTaskProbeSchema = z.object({
  kind: z.literal("mcp_task"),
  serverId: z.string().regex(MCP_SERVER_ID_PATTERN),
  taskId: z.string().min(1).max(256),
}).strict();

export const agentCheckProbeSchema = z.object({
  kind: z.literal("agent_check"),
  instruction: z.string().trim().min(1).max(4_000),
}).strict();

export const eventProbeSchema = z.object({
  kind: z.literal("event"),
  description: z.string().trim().min(1).max(400).optional(),
  fallbackProbe: z.union([mcpToolProbeSchema, mcpTaskProbeSchema]).optional(),
}).strict();

export const watchProbeSchema = z.discriminatedUnion("kind", [
  mcpToolProbeSchema,
  mcpTaskProbeSchema,
  agentCheckProbeSchema,
  eventProbeSchema,
]);
export type WatchProbe = z.infer<typeof watchProbeSchema>;

export const watchCadenceSchema = z.object({
  initialDelaySeconds: z.number().int().min(0).max(WATCH_MAX_INTERVAL_SECONDS).default(WATCH_DEFAULT_INTERVAL_SECONDS),
  intervalSeconds: z.number().int().min(WATCH_MIN_INTERVAL_SECONDS).max(WATCH_MAX_INTERVAL_SECONDS).default(WATCH_DEFAULT_INTERVAL_SECONDS),
  backoff: z.enum(["fixed", "exponential"]).default("exponential"),
  maxIntervalSeconds: z.number().int().min(WATCH_MIN_INTERVAL_SECONDS).max(WATCH_MAX_INTERVAL_SECONDS).default(WATCH_DEFAULT_MAX_INTERVAL_SECONDS),
  maxDurationSeconds: z.number().int().min(60).max(WATCH_MAX_DURATION_SECONDS).default(WATCH_DEFAULT_DURATION_SECONDS),
  maxChecks: z.number().int().min(1).max(WATCH_MAX_CHECKS).optional(),
}).strict();
export type WatchCadence = {
  initialDelaySeconds: number;
  intervalSeconds: number;
  backoff: "fixed" | "exponential";
  maxIntervalSeconds: number;
  maxDurationSeconds: number;
  maxChecks: number;
};

export const watchOnWakeSchema = z.object({
  message: z.string().trim().min(1).max(WATCH_MESSAGE_MAX),
  includePayload: z.boolean().default(true),
}).strict();
export type WatchOnWake = z.infer<typeof watchOnWakeSchema>;

export interface WatchRecord {
  watchId: string;
  userId: string;
  ownerAccountId: string;
  agentId: string;
  conversationId: string | null;
  title: string;
  mode: WatchMode;
  probe: WatchProbe;
  condition: WatchCondition | null;
  cadence: WatchCadence;
  onWake: WatchOnWake;
  destination: ScheduleDestination;
  executionSource: ScheduleExecutionSource | null;
  wakeTokenHash: string | null;
  status: WatchStatus;
  checksRun: number;
  consecutiveErrors: number;
  lastProbeAt: number | null;
  lastProbeSummary: string | null;
  lastNotifiedDigest: string | null;
  lastError: string | null;
  nextCheckAt: number | null;
  expiresAt: number;
  triggeredRequestId: string | null;
  createdFromRequestId: string;
  createdAt: number;
  updatedAt: number;
}

/** Public sanitized view exposed over Agent API and to Flybots renderer (never holds credentials, raw args or wake tokens). */
export interface WatchView {
  watchId: string;
  ownerAccountId: string;
  agentId: string;
  conversationId: string | null;
  title: string;
  mode: WatchMode;
  status: WatchStatus;
  checksRun: number;
  maxChecks: number;
  lastProbeAt: number | null;
  lastProbeSummary: string | null;
  lastError: string | null;
  nextCheckAt: number | null;
  expiresAt: number;
  triggeredRequestId: string | null;
  destination: ScheduleDestinationView;
  createdAt: number;
  updatedAt: number;
}

export type PersonalWatchErrorCode = "invalid_input" | "not_found" | "watch_limit" | "not_active";
export class PersonalWatchError extends Error {
  constructor(readonly code: PersonalWatchErrorCode, message?: string) {
    super(message ?? code);
    this.name = "PersonalWatchError";
  }
}

export function hashWakeToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateWakeToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashWakeToken(token) };
}

export function sanitizeShortText(text: string | null | undefined, max: number): string | null {
  if (typeof text !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (clean === "") return null;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function toWatchView(record: WatchRecord): WatchView {
  return {
    watchId: record.watchId,
    ownerAccountId: record.ownerAccountId,
    agentId: record.agentId,
    conversationId: record.conversationId,
    title: record.title,
    mode: record.mode,
    status: record.status,
    checksRun: record.checksRun,
    maxChecks: record.cadence.maxChecks,
    lastProbeAt: record.lastProbeAt,
    lastProbeSummary: record.lastProbeSummary,
    lastError: record.lastError,
    nextCheckAt: record.nextCheckAt,
    expiresAt: record.expiresAt,
    triggeredRequestId: record.triggeredRequestId,
    destination: scheduleDestinationView(record.destination),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Safe dot/bracket path lookup against a JSON payload (e.g. `status`, `$.data.job.state`, `items[0].state`).
 * Rejects prototype keys and caps traversal depth.
 */
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export function readPathValue(payload: unknown, rawPath: string): { found: boolean; value: unknown } {
  const normalized = rawPath.trim().replace(/^\$\.?/u, "");
  if (normalized === "") return { found: payload !== undefined, value: payload };
  const segments: Array<string | number> = [];
  const tokenPattern = /([^.\[\]]+)|\[(\d+)\]/gu;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(normalized)) !== null) {
    if (segments.length >= 12) return { found: false, value: undefined };
    if (match[1] !== undefined) {
      if (FORBIDDEN_SEGMENTS.has(match[1])) return { found: false, value: undefined };
      segments.push(match[1]);
    } else if (match[2] !== undefined) {
      const idx = Number(match[2]);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx > 10_000) return { found: false, value: undefined };
      segments.push(idx);
    }
  }
  if (segments.length === 0) return { found: false, value: undefined };
  let cursor: unknown = payload;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") {
      return { found: false, value: undefined };
    }
    if (typeof segment === "number") {
      if (!Array.isArray(cursor) || segment >= cursor.length) return { found: false, value: undefined };
      cursor = cursor[segment];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return { found: false, value: undefined };
      cursor = (cursor as Record<string, unknown>)[segment];
    }
  }
  return { found: true, value: cursor };
}

function scalarEqual(actual: unknown, expected: string | number | boolean | null): boolean {
  if (actual === expected) return true;
  if (typeof actual === "string" && typeof expected === "string") {
    return actual.trim().toLowerCase() === expected.trim().toLowerCase();
  }
  return false;
}

export function evaluateWatchPredicate(payload: unknown, predicate: WatchPredicate): boolean {
  if ("all" in predicate) return predicate.all.every((child) => evaluateWatchPredicate(payload, child));
  if ("any" in predicate) return predicate.any.some((child) => evaluateWatchPredicate(payload, child));
  const { found, value } = readPathValue(payload, predicate.path);
  if (predicate.exists !== undefined) {
    const present = found && value !== null && value !== undefined && value !== "";
    if (present !== predicate.exists) return false;
  }
  if (predicate.equals !== undefined) {
    if (!found || !scalarEqual(value, predicate.equals)) return false;
  }
  if (predicate.notEquals !== undefined) {
    if (found && scalarEqual(value, predicate.notEquals)) return false;
  }
  if (predicate.in !== undefined) {
    if (!found || !predicate.in.some((item) => scalarEqual(value, item))) return false;
  }
  if (predicate.notIn !== undefined) {
    if (found && predicate.notIn.some((item) => scalarEqual(value, item))) return false;
  }
  if (predicate.regex !== undefined) {
    if (!found || value === null || value === undefined) return false;
    const text = typeof value === "string" ? value : String(value);
    if (text.length > 4_000) return false;
    try {
      const re = new RegExp(predicate.regex, "iu");
      if (!re.test(text)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function nextWatchDelayMs(cadence: WatchCadence, checksCompleted: number, hintMs?: number): number {
  const minMs = WATCH_MIN_INTERVAL_SECONDS * 1_000;
  const maxMs = Math.max(minMs, Math.min(WATCH_MAX_INTERVAL_SECONDS * 1_000, cadence.maxIntervalSeconds * 1_000));
  if (typeof hintMs === "number" && Number.isFinite(hintMs) && hintMs > 0) {
    return Math.max(minMs, Math.min(maxMs, Math.round(hintMs)));
  }
  const baseMs = Math.max(minMs, cadence.intervalSeconds * 1_000);
  if (cadence.backoff === "fixed") return Math.min(maxMs, baseMs);
  // Exponential backoff: interval * 2^min(checksCompleted, 10), capped at maxIntervalSeconds.
  const exponent = Math.max(0, Math.min(10, checksCompleted));
  return Math.min(maxMs, baseMs * Math.pow(2, exponent));
}

export function normalizeWatchCadence(mode: WatchMode, raw?: Partial<z.input<typeof watchCadenceSchema>>): WatchCadence {
  const parsed = watchCadenceSchema.parse(raw ?? {});
  const defaultInterval = mode === "event"
    ? 300
    : mode === "agent_check"
      ? 60
      : WATCH_DEFAULT_INTERVAL_SECONDS;
  const intervalSeconds = raw?.intervalSeconds ?? defaultInterval;
  const maxIntervalSeconds = Math.max(
    intervalSeconds,
    raw?.maxIntervalSeconds ?? Math.max(defaultInterval, WATCH_DEFAULT_MAX_INTERVAL_SECONDS),
  );
  const initialDelaySeconds = raw?.initialDelaySeconds ?? intervalSeconds;
  const maxChecks = parsed.maxChecks ?? (mode === "agent_check" ? WATCH_DEFAULT_MAX_CHECKS_AGENT : WATCH_DEFAULT_MAX_CHECKS_PROBE);
  return {
    initialDelaySeconds: Math.max(0, Math.min(WATCH_MAX_INTERVAL_SECONDS, initialDelaySeconds)),
    intervalSeconds: Math.max(WATCH_MIN_INTERVAL_SECONDS, Math.min(WATCH_MAX_INTERVAL_SECONDS, intervalSeconds)),
    backoff: parsed.backoff,
    maxIntervalSeconds: Math.max(WATCH_MIN_INTERVAL_SECONDS, Math.min(WATCH_MAX_INTERVAL_SECONDS, maxIntervalSeconds)),
    maxDurationSeconds: Math.max(60, Math.min(WATCH_MAX_DURATION_SECONDS, parsed.maxDurationSeconds)),
    maxChecks: Math.max(1, Math.min(WATCH_MAX_CHECKS, maxChecks)),
  };
}

interface WatchRow {
  watch_id: string;
  user_id: string;
  owner_account_id: string;
  agent_id: string;
  conversation_id: string | null;
  title: string;
  mode: WatchMode;
  probe_json: string;
  condition_json: string | null;
  cadence_json: string;
  on_wake_json: string;
  destination_json: string;
  execution_source_json: string | null;
  wake_token_hash: string | null;
  status: WatchStatus;
  checks_run: number;
  consecutive_errors: number;
  last_probe_at: number | null;
  last_probe_summary: string | null;
  last_notified_digest: string | null;
  last_error: string | null;
  next_check_at: number | null;
  expires_at: number;
  triggered_request_id: string | null;
  created_from_request_id: string;
  created_at: number;
  updated_at: number;
}

function rowToRecord(row: WatchRow): WatchRecord {
  return {
    watchId: row.watch_id,
    userId: row.user_id,
    ownerAccountId: row.owner_account_id,
    agentId: row.agent_id,
    conversationId: row.conversation_id,
    title: row.title,
    mode: row.mode,
    probe: JSON.parse(row.probe_json) as WatchProbe,
    condition: row.condition_json === null ? null : (JSON.parse(row.condition_json) as WatchCondition),
    cadence: JSON.parse(row.cadence_json) as WatchCadence,
    onWake: JSON.parse(row.on_wake_json) as WatchOnWake,
    destination: JSON.parse(row.destination_json) as ScheduleDestination,
    executionSource: row.execution_source_json === null ? null : scheduleExecutionSourceSchema.parse(JSON.parse(row.execution_source_json)),
    wakeTokenHash: row.wake_token_hash,
    status: row.status,
    checksRun: row.checks_run,
    consecutiveErrors: row.consecutive_errors,
    lastProbeAt: row.last_probe_at,
    lastProbeSummary: row.last_probe_summary,
    lastNotifiedDigest: row.last_notified_digest,
    lastError: row.last_error,
    nextCheckAt: row.next_check_at,
    expiresAt: row.expires_at,
    triggeredRequestId: row.triggered_request_id,
    createdFromRequestId: row.created_from_request_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateWatchInput {
  userId: string;
  ownerAccountId: string;
  agentId: string;
  title: string;
  probe: WatchProbe;
  condition?: WatchCondition | null | undefined;
  cadence?: Partial<z.input<typeof watchCadenceSchema>> | undefined;
  onWake: WatchOnWake;
  destination: ScheduleDestination;
  executionSource?: ScheduleExecutionSource | null | undefined;
  enableWakeWebhook?: boolean | undefined;
  createdFromRequestId: string;
  now?: number | undefined;
}

export class PersonalWatchStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
    this.#db.exec(PERSONAL_WATCH_SCHEMA);
  }

  create(input: CreateWatchInput): { record: WatchRecord; wakeToken?: string } {
    const now = input.now ?? Date.now();
    const title = sanitizeShortText(input.title, WATCH_TITLE_MAX);
    if (title === null) throw new PersonalWatchError("invalid_input", "title is required");
    const probeParsed = watchProbeSchema.safeParse(input.probe);
    if (!probeParsed.success) throw new PersonalWatchError("invalid_input", "invalid probe");
    const probe = probeParsed.data;
    const mode: WatchMode = probe.kind;
    let condition: WatchCondition | null = null;
    if (input.condition !== undefined && input.condition !== null) {
      const condParsed = watchConditionSchema.safeParse(input.condition);
      if (!condParsed.success) throw new PersonalWatchError("invalid_input", "invalid condition");
      condition = condParsed.data;
    }
    if (mode === "mcp_tool" && condition?.until === undefined) {
      throw new PersonalWatchError("invalid_input", "mcp_tool watch requires condition.until");
    }
    const onWakeParsed = watchOnWakeSchema.safeParse(input.onWake);
    if (!onWakeParsed.success) throw new PersonalWatchError("invalid_input", "invalid onWake");
    const destParsed = scheduleDestinationSchema.safeParse(input.destination);
    if (!destParsed.success) throw new PersonalWatchError("invalid_input", "invalid destination");
    const cadence = normalizeWatchCadence(mode, input.cadence);
    const activeCount = this.#db
      .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM personal_watches WHERE user_id=? AND status='active'")
      .get(input.userId)?.count ?? 0;
    if (activeCount >= WATCH_LIMIT) throw new PersonalWatchError("watch_limit", `active watch limit (${WATCH_LIMIT}) reached`);

    const wantsWebhook = mode === "event" || input.enableWakeWebhook === true;
    const minted = wantsWebhook ? generateWakeToken() : null;
    const watchId = randomUUID();
    const conversationId = destParsed.data.kind === "agent_thread" ? destParsed.data.conversationId : null;
    const hasPeriodicPoll = probe.kind !== "event" || probe.fallbackProbe !== undefined;
    const nextCheckAt = hasPeriodicPoll ? now + cadence.initialDelaySeconds * 1_000 : null;
    const expiresAt = now + cadence.maxDurationSeconds * 1_000;

    this.#db.query(`
      INSERT INTO personal_watches (
        watch_id, user_id, owner_account_id, agent_id, conversation_id, title, mode,
        probe_json, condition_json, cadence_json, on_wake_json, destination_json, execution_source_json,
        wake_token_hash, status, checks_run, consecutive_errors, last_probe_at, last_probe_summary,
        last_notified_digest, last_error, next_check_at, expires_at, triggered_request_id,
        created_from_request_id, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      watchId,
      input.userId,
      input.ownerAccountId,
      input.agentId,
      conversationId,
      title,
      mode,
      JSON.stringify(probe),
      condition === null ? null : JSON.stringify(condition),
      JSON.stringify(cadence),
      JSON.stringify(onWakeParsed.data),
      JSON.stringify(destParsed.data),
      input.executionSource == null ? null : JSON.stringify(input.executionSource),
      minted?.hash ?? null,
      "active",
      0,
      0,
      null,
      null,
      null,
      null,
      nextCheckAt,
      expiresAt,
      null,
      input.createdFromRequestId,
      now,
      now,
    );
    const created = this.get(input.userId, watchId)!;
    return minted === null ? { record: created } : { record: created, wakeToken: minted.token };
  }

  get(userId: string, watchId: string): WatchRecord | null {
    const row = this.#db
      .query<WatchRow, [string, string]>("SELECT * FROM personal_watches WHERE user_id=? AND watch_id=?")
      .get(userId, watchId);
    return row === null ? null : rowToRecord(row);
  }

  /** Internal lookup by id without user scope (used only by trusted host workers). */
  getById(watchId: string): WatchRecord | null {
    const row = this.#db
      .query<WatchRow, [string]>("SELECT * FROM personal_watches WHERE watch_id=?")
      .get(watchId);
    return row === null ? null : rowToRecord(row);
  }

  list(userId: string, options: { status?: "active" | "all"; agentId?: string; limit?: number } = {}): WatchRecord[] {
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const where: string[] = ["user_id=?"];
    const params: Array<string | number> = [userId];
    if (options.status !== "all") {
      where.push("status='active'");
    }
    if (options.agentId !== undefined && options.agentId !== "") {
      where.push("agent_id=?");
      params.push(options.agentId);
    }
    params.push(limit);
    const rows = this.#db
      .query<WatchRow, Array<string | number>>(
        `SELECT * FROM personal_watches WHERE ${where.join(" AND ")} ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?`,
      )
      .all(...params);
    return rows.map(rowToRecord);
  }

  listDue(now: number, limit = 25): WatchRecord[] {
    const rows = this.#db
      .query<WatchRow, [number, number]>(
        "SELECT * FROM personal_watches WHERE status='active' AND next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at ASC LIMIT ?",
      )
      .all(now, Math.max(1, Math.min(100, limit)));
    return rows.map(rowToRecord);
  }

  listExpired(now: number, limit = 25): WatchRecord[] {
    const rows = this.#db
      .query<WatchRow, [number, number]>(
        "SELECT * FROM personal_watches WHERE status='active' AND expires_at <= ? ORDER BY expires_at ASC LIMIT ?",
      )
      .all(now, Math.max(1, Math.min(100, limit)));
    return rows.map(rowToRecord);
  }

  /** Reschedules an active watch to run immediately on the next tick. */
  requestImmediateCheck(userId: string, watchId: string, now = Date.now()): WatchRecord {
    const existing = this.get(userId, watchId);
    if (existing === null) throw new PersonalWatchError("not_found");
    if (existing.status !== "active") throw new PersonalWatchError("not_active");
    this.#db
      .query("UPDATE personal_watches SET next_check_at=?, updated_at=? WHERE user_id=? AND watch_id=? AND status='active'")
      .run(now, now, userId, watchId);
    return this.get(userId, watchId)!;
  }

  recordProbeContinue(
    watchId: string,
    input: { now: number; summary?: string | null; nextCheckAt: number | null; notifiedDigest?: string | null },
  ): WatchRecord | null {
    const summary = sanitizeShortText(input.summary, WATCH_SUMMARY_MAX);
    const res = this.#db.query(`
      UPDATE personal_watches
      SET checks_run = checks_run + 1,
          consecutive_errors = 0,
          last_probe_at = ?,
          last_probe_summary = COALESCE(?, last_probe_summary),
          last_notified_digest = COALESCE(?, last_notified_digest),
          last_error = NULL,
          next_check_at = ?,
          updated_at = ?
      WHERE watch_id = ? AND status = 'active'
    `).run(input.now, summary, input.notifiedDigest ?? null, input.nextCheckAt, input.now, watchId);
    if (res.changes === 0) return null;
    return this.getById(watchId);
  }

  deferAgentCheck(watch: WatchRecord, nextCheckAt: number): void {
    this.#db.query(`
      UPDATE personal_watches SET next_check_at = ?
      WHERE watch_id = ? AND status = 'active' AND triggered_request_id = ? AND next_check_at = ?
    `).run(nextCheckAt, watch.watchId, watch.triggeredRequestId, watch.nextCheckAt);
  }

  /** Records a dispatched agent check and advances its cadence. */
  recordAgentCheckDispatched(watchId: string, input: { now: number; nextCheckAt: number; requestId: string }): WatchRecord | null {
    const res = this.#db.query(`
      UPDATE personal_watches
      SET checks_run = checks_run + 1,
          consecutive_errors = 0,
          last_probe_at = ?,
          next_check_at = ?,
          triggered_request_id = ?,
          updated_at = ?
      WHERE watch_id = ? AND status = 'active'
    `).run(input.now, input.nextCheckAt, input.requestId, input.now, watchId);
    if (res.changes === 0) return null;
    return this.getById(watchId);
  }

  recordProbeError(
    watchId: string,
    input: { now: number; error: string; nextCheckAt: number | null; fatal?: boolean },
  ): { record: WatchRecord | null; tripped: boolean } {
    const current = this.getById(watchId);
    if (current === null || current.status !== "active") return { record: null, tripped: false };
    const cleanErr = sanitizeShortText(input.error, WATCH_ERROR_MAX) ?? "probe failed";
    const nextErrors = current.consecutiveErrors + 1;
    const tripped = input.fatal === true || nextErrors >= WATCH_CIRCUIT_BREAKER_ERRORS;
    if (tripped) {
      const res = this.#db.query(`
        UPDATE personal_watches
        SET status = 'failed',
            checks_run = checks_run + 1,
            consecutive_errors = ?,
            last_probe_at = ?,
            last_error = ?,
            next_check_at = NULL,
            updated_at = ?
        WHERE watch_id = ? AND status = 'active'
      `).run(nextErrors, input.now, cleanErr, input.now, watchId);
      return { record: res.changes > 0 ? this.getById(watchId) : null, tripped: res.changes > 0 };
    }
    const res = this.#db.query(`
      UPDATE personal_watches
      SET checks_run = checks_run + 1,
          consecutive_errors = ?,
          last_probe_at = ?,
          last_error = ?,
          next_check_at = ?,
          updated_at = ?
      WHERE watch_id = ? AND status = 'active'
    `).run(nextErrors, input.now, cleanErr, input.nextCheckAt, input.now, watchId);
    return { record: res.changes > 0 ? this.getById(watchId) : null, tripped: false };
  }

  /** Atomically disarms an active watch into a terminal state (`triggered`, `completed`, `expired`, `failed`, `cancelled`). */
  transitionTerminal(
    watchId: string,
    status: Exclude<WatchStatus, "active">,
    input: { now: number; summary?: string | null; error?: string | null; requestId?: string | null; incrementChecks?: boolean },
  ): WatchRecord | null {
    const summary = sanitizeShortText(input.summary, WATCH_SUMMARY_MAX);
    const err = sanitizeShortText(input.error, WATCH_ERROR_MAX);
    const inc = input.incrementChecks === true ? 1 : 0;
    const res = this.#db.query(`
      UPDATE personal_watches
      SET status = ?,
          checks_run = checks_run + ?,
          last_probe_at = CASE WHEN ? = 1 THEN ? ELSE last_probe_at END,
          last_probe_summary = COALESCE(?, last_probe_summary),
          last_error = COALESCE(?, last_error),
          next_check_at = NULL,
          triggered_request_id = COALESCE(?, triggered_request_id),
          updated_at = ?
      WHERE watch_id = ? AND status = 'active'
    `).run(status, inc, inc, input.now, summary, err, input.requestId ?? null, input.now, watchId);
    if (res.changes === 0) return null;
    return this.getById(watchId);
  }

  attachTriggeredRequest(watchId: string, requestId: string, now = Date.now()): void {
    this.#db
      .query("UPDATE personal_watches SET triggered_request_id=?, updated_at=? WHERE watch_id=?")
      .run(requestId, now, watchId);
  }

  /** Why the Agent could not be woken for this watch (its other fields are already final). */
  recordWakeError(watchId: string, error: string, now = Date.now()): void {
    const note = `wake_failed: ${error}`.slice(0, 200);
    this.#db.query("UPDATE personal_watches SET last_error=CASE WHEN last_error IS NULL OR last_error='' THEN ? ELSE substr(last_error || ' | ' || ?, 1, 400) END, updated_at=? WHERE watch_id=?").run(note, note, now, watchId);
  }

  resolveFromAgent(
    userId: string,
    watchId: string,
    input: { outcome: "done" | "continue"; nextDelaySeconds?: number | undefined; summary?: string | undefined; now?: number },
  ): WatchRecord {
    const now = input.now ?? Date.now();
    const existing = this.get(userId, watchId);
    if (existing === null) throw new PersonalWatchError("not_found");
    if (existing.status !== "active") throw new PersonalWatchError("not_active");
    const summary = sanitizeShortText(input.summary, WATCH_SUMMARY_MAX);
    if (input.outcome === "done") {
      const settled = this.transitionTerminal(watchId, "completed", { now, summary });
      if (settled === null) throw new PersonalWatchError("not_active");
      return settled;
    }
    const delayMs = input.nextDelaySeconds !== undefined
      ? Math.max(WATCH_MIN_INTERVAL_SECONDS * 1_000, Math.min(WATCH_MAX_INTERVAL_SECONDS * 1_000, input.nextDelaySeconds * 1_000))
      : nextWatchDelayMs(existing.cadence, existing.checksRun);
    const nextCheckAt = Math.min(existing.expiresAt, now + delayMs);
    this.#db.query(`
      UPDATE personal_watches
      SET last_probe_summary = COALESCE(?, last_probe_summary),
          next_check_at = ?,
          updated_at = ?
      WHERE user_id = ? AND watch_id = ? AND status = 'active'
    `).run(summary, nextCheckAt, now, userId, watchId);
    return this.get(userId, watchId)!;
  }

  cancel(userId: string, watchId: string, now = Date.now()): WatchRecord {
    const existing = this.get(userId, watchId);
    if (existing === null) throw new PersonalWatchError("not_found");
    if (existing.status !== "active") return existing;
    const settled = this.transitionTerminal(watchId, "cancelled", { now, summary: "已取消" });
    return settled ?? this.get(userId, watchId)!;
  }

  /** Active watches the cancelled task created end with it; watches from other tasks are untouched. */
  cancelForRequest(userId: string, requestId: string, now = Date.now()): WatchRecord[] {
    const rows = this.#db
      .query<WatchRow, [number, string, string]>(`
        UPDATE personal_watches
        SET status = 'cancelled', next_check_at = NULL, last_probe_summary = '所属任务已取消，监控随之关闭', updated_at = ?
        WHERE user_id = ? AND created_from_request_id = ? AND status = 'active'
        RETURNING *
      `)
      .all(now, userId, requestId);
    return rows.map(rowToRecord);
  }

  cancelForAgent(userId: string, ownerAccountId: string, agentId: string, now = Date.now()): number {
    const res = this.#db.query(`
      UPDATE personal_watches
      SET status = 'cancelled', next_check_at = NULL, last_error = 'agent_removed', updated_at = ?
      WHERE user_id = ? AND owner_account_id = ? AND agent_id = ? AND status = 'active'
    `).run(now, userId, ownerAccountId, agentId);
    return res.changes;
  }

  /** Lookup by SHA-256 hash of a push wake token. Never reveals whether another user exists. */
  findByWakeTokenHash(tokenHash: string): WatchRecord | null {
    const row = this.#db
      .query<WatchRow, [string]>("SELECT * FROM personal_watches WHERE wake_token_hash=?")
      .get(tokenHash);
    return row === null ? null : rowToRecord(row);
  }
}
