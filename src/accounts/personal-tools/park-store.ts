// C1b: the durable record of a task that is parked on a question with its execution round closed (design 2026-11-15, C1b).
// It lives in the control database next to `personal_requests` and, like `LoopStore`, creates its own table idempotently
// (CREATE TABLE IF NOT EXISTS) instead of moving the pinned control schema version: the version is pinned by the twin offline
// upgrade gates, and this table is purely additive.
//
// The record is what lets a process that did not create the park read it (`waiting_for_input` with the question), answer it
// (re-authorize, rebuild the tracker, continue the same Runtime run) and end it (expiry, cancel). It carries NO credentials: no
// private-model route, no knowledge or MCP grant, no attachments and no instruction text. Those are re-derived live at the reply
// or are the reason the park cannot continue (`scopeHeld` without `scopeNames`).
import type { Database } from "bun:sqlite";
import type { GenericRunInput } from "../../runtime/runtime-host.ts";

/** How long a question may wait for its answer. A park inside an agent_call chain is capped by the chain's deadline. */
export const PARK_TTL_HOURS = 72;
export const PARK_TTL_MS = PARK_TTL_HOURS * 3_600_000;
/** A frozen input larger than this is a bug (it should be a few hundred bytes); the park is refused rather than stored. */
const MAX_FROZEN_INPUT_BYTES = 8 * 1024;

export interface ParkInteraction { token: string; choices: string[] }

/**
 * Step 3: what a park of kind `approval` / `account` waits on (a Runtime `waiting_personal_authority` call). Absent on a question park.
 * `callId` and `waitRevision` are the Runtime's; `operationId` / `approvalId` are this host's ids for an approval wait, `provider` the
 * account an account wait needs. Ids only: nothing here grants anything.
 */
export interface ParkAuthority {
  kind: "approval" | "account";
  callId: string;
  waitRevision: number;
  waitRef: string;
  operationId: string | null;
  approvalId: string | null;
  provider: string | null;
}

export interface ParkRecord {
  requestId: string;
  userId: string;
  runtimeRunId: string;
  executionRunId: string | null;
  /** The run reference of the round that parked; a continuation dispatch asks the executor for exactly this one. */
  runRef: string;
  /** The Runtime run's original correlation id (`voxloom:<id>` is its client request id). */
  baseCorrelationId: string;
  executorDedicated: boolean;
  /** The durable private-session key of the original dispatch; null for a keyless task (its scope is `executor:<runRef>`). */
  sessionKey: string | null;
  /** The runtime slot generation that was closed by the park; the reply reserves the next one. */
  slotGeneration: number;
  question: string;
  interaction: ParkInteraction | null;
  /** Run-event round of the question event, and its log read sequence once written (null until then). */
  questionRound: number;
  questionSeq: number | null;
  replies: number;
  runRound: number;
  maxWallSeconds: number | null;
  deadlineCapAt: number | null;
  parkedAt: number;
  expiresAt: number;
  /**
   * The round held a knowledge scope or an MCP mount: their leases (listener, bearer, grant) live in the Console's memory only. After a CONSOLE
   * restart they are re-prepared under CURRENT authority with the names in `scopeNames` (C1e-2); a record without names cannot continue
   * (`park_scope_lost`). An EXECUTOR restart is fine: the Console still holds the leases and re-sends the identical grant.
   */
  scopeHeld: boolean;
  /**
   * C1e-2: the Runtime-visible names of the scoped servers the run froze (`knowloom-scope-<36 hex>`, `mcp-mount-<24 hex>`), derived from the task
   * id (see knowledge/stable-scope-names.ts), so a reply after a Console restart can re-prepare the scopes under the same names. Identifiers
   * only: no URL, no bearer. Empty or absent on a held scope: the park predates names (or the executor could not take stable names) and
   * cannot continue after a Console restart (`park_scope_lost`).
   */
  scopeNames?: readonly string[];
  rehearsal: boolean;
  rehearsalWrite: boolean;
  frozenInput: FrozenContinuationInput;
  /** Step 3: set for an approval / account park (the question is then ""). */
  authority?: ParkAuthority;
}

/**
 * The part of the run input a `reply_question` continuation uses (session scope, capabilities, agent identity, instruction revision,
 * correlation id) plus fields the wire schema requires. Everything else is deliberately absent: instructions and instruction blocks
 * (memory, recent conversation, skills text), attachments and files, skills and skill scopes, knowledge and MCP lists, host grants,
 * and any private-model route. A whitelist, so a new input field is never frozen by accident.
 */
export type FrozenContinuationInput = Pick<GenericRunInput, "correlationId" | "sessionScopeId" | "workspaceId" | "instructionRevision" | "requestedCapabilities" | "modelId"> &
  Partial<Pick<GenericRunInput, "agentId" | "telemetry" | "backupModelId" | "thinkingEffort" | "intentMode" | "webAccessEnabled" | "textGuards" | "limits">>;

const OPTIONAL_KEYS = ["agentId", "telemetry", "backupModelId", "thinkingEffort", "intentMode", "webAccessEnabled", "textGuards", "limits"] as const;

export function freezeContinuationInput(input: GenericRunInput): FrozenContinuationInput {
  const frozen: Record<string, unknown> = {
    correlationId: input.correlationId, sessionScopeId: input.sessionScopeId, workspaceId: input.workspaceId,
    instructionRevision: input.instructionRevision, requestedCapabilities: [...input.requestedCapabilities], modelId: input.modelId,
  };
  for (const key of OPTIONAL_KEYS) if (input[key] !== undefined && input[key] !== null) frozen[key] = input[key];
  if (Buffer.byteLength(JSON.stringify(frozen)) > MAX_FROZEN_INPUT_BYTES) throw new Error("park_input_oversize");
  return frozen as unknown as FrozenContinuationInput;
}

/** The run input of a rehydrated continuation: the frozen subset, with no instructions, no knowledge, no attachments. */
export function thawContinuationInput(frozen: FrozenContinuationInput): GenericRunInput {
  return { ...frozen, instructions: [], message: "", knowloomKbs: [] } as unknown as GenericRunInput;
}

interface Row {
  request_id: string; user_id: string; runtime_run_id: string; execution_run_id: string | null; run_ref: string; base_correlation_id: string;
  executor_dedicated: number; session_key: string | null; slot_generation: number; question: string; token: string | null; choices_json: string | null;
  question_round: number; question_seq: number | null; replies: number; run_round: number; max_wall_seconds: number | null; deadline_cap_at: number | null;
  parked_at: number; expires_at: number; scope_held: number; rehearsal: number; rehearsal_write: number; input_json: string; scope_names_json?: string | null;
  kind: string | null; call_id: string | null; wait_revision: number | null; wait_ref: string | null; operation_id: string | null; approval_id: string | null; provider: string | null;
}

function record(row: Row): ParkRecord {
  return {
    requestId: row.request_id, userId: row.user_id, runtimeRunId: row.runtime_run_id, executionRunId: row.execution_run_id, runRef: row.run_ref,
    baseCorrelationId: row.base_correlation_id, executorDedicated: row.executor_dedicated === 1, sessionKey: row.session_key, slotGeneration: row.slot_generation,
    question: row.question, interaction: row.token === null ? null : { token: row.token, choices: row.choices_json === null ? [] : JSON.parse(row.choices_json) as string[] },
    questionRound: row.question_round, questionSeq: row.question_seq, replies: row.replies, runRound: row.run_round,
    maxWallSeconds: row.max_wall_seconds, deadlineCapAt: row.deadline_cap_at, parkedAt: row.parked_at, expiresAt: row.expires_at,
    scopeHeld: row.scope_held === 1, scopeNames: row.scope_names_json ? (JSON.parse(row.scope_names_json) as string[]) : [], rehearsal: row.rehearsal === 1, rehearsalWrite: row.rehearsal_write === 1, frozenInput: JSON.parse(row.input_json) as FrozenContinuationInput,
    ...((row.kind === "approval" || row.kind === "account") && row.call_id !== null && row.wait_revision !== null && row.wait_ref !== null
      ? { authority: { kind: row.kind, callId: row.call_id, waitRevision: row.wait_revision, waitRef: row.wait_ref, operationId: row.operation_id, approvalId: row.approval_id, provider: row.provider } }
      : {}),
  };
}

/** The moment a park stops waiting: the default window, shortened to the chain's deadline for a child of an agent_call. */
export function parkExpiry(parkedAt: number, deadlineCapAt: number | null): number {
  const base = parkedAt + PARK_TTL_MS;
  return deadlineCapAt === null ? base : Math.min(base, deadlineCapAt);
}

export class TaskParkStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS personal_task_parks (
      request_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, runtime_run_id TEXT NOT NULL, execution_run_id TEXT, run_ref TEXT NOT NULL,
      base_correlation_id TEXT NOT NULL, executor_dedicated INTEGER NOT NULL CHECK(executor_dedicated IN (0,1)), session_key TEXT,
      slot_generation INTEGER NOT NULL, question TEXT NOT NULL, token TEXT, choices_json TEXT, question_round INTEGER NOT NULL, question_seq INTEGER,
      replies INTEGER NOT NULL, run_round INTEGER NOT NULL, max_wall_seconds INTEGER, deadline_cap_at INTEGER, parked_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, scope_held INTEGER NOT NULL CHECK(scope_held IN (0,1)), rehearsal INTEGER NOT NULL CHECK(rehearsal IN (0,1)),
      rehearsal_write INTEGER NOT NULL CHECK(rehearsal_write IN (0,1)), input_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS personal_task_parks_expiry ON personal_task_parks(expires_at);`);
    // Step 3 (approval / account parks) and C1e-2 (scope_names_json: NULL = no names): additive columns (an older table is upgraded in place; the schema version does not move).
    const have = new Set(db.query<{ name: string }, []>("PRAGMA table_info(personal_task_parks)").all().map(column => column.name));
    for (const [name, type] of [["kind", "TEXT"], ["call_id", "TEXT"], ["wait_revision", "INTEGER"], ["wait_ref", "TEXT"], ["operation_id", "TEXT"], ["approval_id", "TEXT"], ["provider", "TEXT"], ["scope_names_json", "TEXT"]] as const) {
      if (!have.has(name)) db.exec(`ALTER TABLE personal_task_parks ADD COLUMN ${name} ${type}`);
    }
  }

  /** Writes (or replaces: a second question of the same run is a new park) the record of a parked task. */
  put(p: ParkRecord): void {
    this.db.query(`INSERT OR REPLACE INTO personal_task_parks(request_id,user_id,runtime_run_id,execution_run_id,run_ref,base_correlation_id,executor_dedicated,session_key,
      slot_generation,question,token,choices_json,question_round,question_seq,replies,run_round,max_wall_seconds,deadline_cap_at,parked_at,expires_at,scope_held,rehearsal,
      rehearsal_write,input_json,kind,call_id,wait_revision,wait_ref,operation_id,approval_id,provider,scope_names_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(p.requestId, p.userId, p.runtimeRunId, p.executionRunId, p.runRef, p.baseCorrelationId, p.executorDedicated ? 1 : 0, p.sessionKey, p.slotGeneration, p.question,
        p.interaction?.token ?? null, p.interaction === null ? null : JSON.stringify(p.interaction.choices), p.questionRound, p.questionSeq, p.replies, p.runRound,
        p.maxWallSeconds, p.deadlineCapAt, p.parkedAt, p.expiresAt, p.scopeHeld ? 1 : 0, p.rehearsal ? 1 : 0, p.rehearsalWrite ? 1 : 0, JSON.stringify(p.frozenInput),
        p.authority?.kind ?? null, p.authority?.callId ?? null, p.authority?.waitRevision ?? null, p.authority?.waitRef ?? null, p.authority?.operationId ?? null, p.authority?.approvalId ?? null, p.authority?.provider ?? null,
        p.scopeNames === undefined || p.scopeNames.length === 0 ? null : JSON.stringify([...p.scopeNames]));
  }
  get(requestId: string): ParkRecord | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM personal_task_parks WHERE request_id=?").get(requestId);
    return row === null ? null : record(row);
  }
  /** Whether a live record exists, without parsing it. */
  has(requestId: string): boolean {
    return this.db.query("SELECT 1 FROM personal_task_parks WHERE request_id=?").get(requestId) !== null;
  }
  /** Step 3: a re-park of the same call under a new wait revision / approval. */
  setAuthorityWait(requestId: string, wait: { waitRevision: number; waitRef: string; approvalId: string | null }): void {
    this.db.query("UPDATE personal_task_parks SET wait_revision=?,wait_ref=?,approval_id=? WHERE request_id=? AND kind IS NOT NULL").run(wait.waitRevision, wait.waitRef, wait.approvalId, requestId);
  }
  setQuestionSeq(requestId: string, seq: number): void {
    this.db.query("UPDATE personal_task_parks SET question_seq=? WHERE request_id=?").run(seq, requestId);
  }
  /** Removes the record; true when one existed. The reply, the end of the task and the sweep each remove it exactly once. */
  remove(requestId: string): boolean {
    return this.db.query("DELETE FROM personal_task_parks WHERE request_id=?").run(requestId).changes > 0;
  }
  /** Records whose expiry passed, oldest first. */
  expired(now: number, limit = 100): ParkRecord[] {
    return this.db.query<Row, [number, number]>("SELECT * FROM personal_task_parks WHERE expires_at<=? ORDER BY expires_at LIMIT ?").all(now, limit).map(record);
  }
  list(limit = 1000): ParkRecord[] {
    return this.db.query<Row, [number]>("SELECT * FROM personal_task_parks ORDER BY parked_at LIMIT ?").all(limit).map(record);
  }
}
