import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { RuntimeFileAttachment, RuntimeImageAttachment } from "../../intake/intake-model.ts";
import type { RunAuthority, RunRequester } from "../run-authority.ts";
import type { IntakeView } from "./channel-ledger.ts";
import type { TaskDelegation } from "./team-snapshot.ts";
import { taskFilesSchema } from "./task-files.ts";
import { taskImagesSchema } from "./task-images.ts";

export type ConversationFollowupErrorCode = "INVALID_INPUT" | "CONFLICT" | "NOT_FOUND" | "UNSAFE_STORAGE";
export class ConversationFollowupError extends Error {
  constructor(readonly code: ConversationFollowupErrorCode) {
    super(`conversation_followup_${code.toLowerCase()}`);
    this.name = "ConversationFollowupError";
  }
}
function fail(code: ConversationFollowupErrorCode): never { throw new ConversationFollowupError(code); }
const bounded = (bytes: number) => z.string().min(1).refine(value => Buffer.byteLength(value) <= bytes && !value.includes("\0"));
const identifier = bounded(4096);
const text = z.string().refine(value => Buffer.byteLength(value) <= 64 * 1024 && !value.includes("\0"));
const routingText = text.refine(value => value.trim().length > 0);
const payloadSchema = z.object({ text, images: taskImagesSchema.optional(), files: taskFilesSchema.optional() }).strict()
  .refine(value => value.text.trim().length > 0 || !!value.images?.length || !!value.files?.length);
const receiveSchema = z.object({
  laneKey: identifier, sourceId: identifier, intakeId: identifier, targetRequestId: identifier.nullable(), payload: payloadSchema,
}).strict();
const routeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("steer"), steerText: routingText }).strict(),
  z.object({ kind: z.literal("todo"), todoText: routingText }).strict(),
  z.object({ kind: z.literal("mixed"), steerText: routingText, todoText: routingText }).strict(),
  z.object({ kind: z.literal("clarify") }).strict(),
]);
function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) fail("INVALID_INPUT");
  return result.data;
}

export interface ConversationFollowupPayload {
  readonly text: string;
  readonly images?: readonly Readonly<RuntimeImageAttachment>[];
  readonly files?: readonly Readonly<RuntimeFileAttachment>[];
}
export interface RetainedFollowupIntent {
  loopId: string; generation: number; revision: number; route: ConversationFollowupRoute;
}
export interface ReceiveConversationFollowup {
  readonly laneKey: string;
  readonly sourceId: string;
  readonly intakeId: string;
  /** Null means the previous run has already entered final delivery or the lane is idle. */
  readonly targetRequestId: string | null;
  readonly payload: ConversationFollowupPayload;
}
export type ConversationFollowupRoute =
  | { readonly kind: "steer"; readonly steerText: string }
  | { readonly kind: "todo"; readonly todoText: string }
  | { readonly kind: "mixed"; readonly steerText: string; readonly todoText: string }
  | { readonly kind: "clarify" };
export interface ConversationFollowupRow {
  readonly id: string;
  /** Monotonically increasing across all lanes; lane FIFO is this arrival order. */
  readonly sequence: number;
  readonly laneKey: string;
  readonly sourceId: string;
  readonly intakeId: string;
  readonly originalTargetRequestId: string | null;
  readonly targetRequestId: string | null;
  readonly payload: ConversationFollowupPayload;
  readonly deliveryState: "received" | "sent";
  readonly disposition: ConversationFollowupRoute["kind"] | null;
  readonly steerText: string | null;
  readonly todoText: string | null;
  /** Persisted before admission. Recovery must retry admission with this same request ID. */
  readonly admittedRequestId: string | null;
  readonly receivedAt: number;
  readonly sentAt: number | null;
  readonly routedAt: number | null;
  /** Terminal child task evidence, distinct from the routing/consumption of a steer. */
  readonly completedAt: number | null;
}
export type ConversationLaneIntake = Pick<IntakeView,
  "provider" | "hostAccountId" | "connectionScope" | "connectionId" | "installationId" | "conversationId" | "conversationKind" |
  "sender" | "agentOwnerId" | "agentId" | "capabilitySource">;
export type ConversationLaneAuthority = RunAuthority & { delegation?: TaskDelegation };

function senderKey(sender: IntakeView["sender"]): unknown[] {
  return [parse(identifier, sender.clientId), parse(z.string().refine(value => Buffer.byteLength(value) <= 4096 && !value.includes("\0")), sender.corpId), parse(z.enum(["staff", "open", "account"]), sender.subjectKind), parse(identifier, sender.subjectId)];
}
function requesterKey(requester: RunRequester): unknown[] {
  switch (requester.kind) {
    case "account": return [requester.kind, parse(identifier, requester.accountId)];
    case "channel_member": return [requester.kind, senderKey(requester.sender), parse(identifier.nullable(), requester.accountId)];
    case "twin_member": return [requester.kind, parse(identifier, requester.organizationId), parse(identifier, requester.openDingTalkId), parse(identifier.nullable(), requester.accountId)];
    case "a2a_key": return [requester.kind, parse(identifier, requester.tokenId)];
    case "schedule": return [requester.kind, parse(identifier, requester.scheduleId)];
    case "parent_task": return [requester.kind, parse(identifier, requester.requestId)];
    default: return fail("INVALID_INPUT");
  }
}
const pluginSet = (values: string[]) => [...new Set(parse(z.array(bounded(128)).max(64), values))].sort();
/** Host-only derivation from authenticated intake and resolved authority. Never use a model-supplied lane. */
export function conversationLaneKey(intake: ConversationLaneIntake, authority: ConversationLaneAuthority): string {
  if (!intake || !authority?.principal || !authority.requester) fail("INVALID_INPUT");
  const principal = authority.principal;
  const principalKey = principal.kind === "account" ? [principal.kind, parse(identifier, principal.accountId)]
    : principal.kind === "host" ? [principal.kind, parse(identifier, principal.hostAccountId)] : fail("INVALID_INPUT");
  const source = intake.capabilitySource;
  const sourceKey = source == null ? null : [parse(identifier, source.accountId), pluginSet(source.pluginIds), parse(z.number().int().nonnegative(), source.bindingEpoch)];
  const delegation = authority.delegation;
  const delegationKey = delegation === undefined ? null : [parse(z.literal("account_share"), delegation.kind),
    parse(identifier, delegation.installationId), delegation.shareRevision === undefined ? null : parse(z.number().int().positive(), delegation.shareRevision),
    pluginSet(delegation.pluginIds), parse(z.enum(["staff", "open", "account"]), delegation.requester.subjectKind), parse(identifier, delegation.requester.subjectId)];
  const identity = ["conversation-lane-v1", parse(z.enum(["dingtalk", "workbench"]), intake.provider),
    ...[intake.hostAccountId, intake.connectionScope, intake.connectionId, intake.installationId, intake.conversationId].map(value => parse(identifier, value)),
    parse(z.enum(["direct", "group"]), intake.conversationKind), senderKey(intake.sender),
    parse(identifier, intake.agentOwnerId), parse(identifier, intake.agentId), principalKey, requesterKey(authority.requester), sourceKey, delegationKey];
  return `conversation-lane:v1:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

interface SqlRow {
  sequence: number; id: string; lane_key: string; source_id: string; intake_id: string; original_target_request_id: string | null;
  target_request_id: string | null; payload_json: string; delivery_state: "received" | "sent";
  disposition: ConversationFollowupRoute["kind"] | null; steer_text: string | null; todo_text: string | null;
  admitted_request_id: string | null; received_at: number; sent_at: number | null; routed_at: number | null; completed_at: number | null;
}
function freezePayload(payload: ConversationFollowupPayload): ConversationFollowupPayload {
  if (payload.images) { for (const image of payload.images) Object.freeze(image); Object.freeze(payload.images); }
  if (payload.files) { for (const file of payload.files) Object.freeze(file); Object.freeze(payload.files); }
  return Object.freeze(payload);
}
function view(row: SqlRow): ConversationFollowupRow {
  return Object.freeze({ id: row.id, sequence: row.sequence, laneKey: row.lane_key, sourceId: row.source_id, intakeId: row.intake_id,
    originalTargetRequestId: row.original_target_request_id, targetRequestId: row.target_request_id,
    payload: freezePayload(JSON.parse(row.payload_json) as ConversationFollowupPayload), deliveryState: row.delivery_state,
    disposition: row.disposition, steerText: row.steer_text, todoText: row.todo_text, admittedRequestId: row.admitted_request_id,
    receivedAt: row.received_at, sentAt: row.sent_at, routedAt: row.routed_at, completedAt: row.completed_at });
}
function privatePath(path: string, directory: boolean): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()) || (!directory && stat.nlink !== 1) ||
      (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) fail("UNSAFE_STORAGE");
}
const NOT_REJECTED = "id NOT IN (SELECT followup_id FROM rejected_followup_receipts)";
const TODO_ELIGIBLE = `${NOT_REJECTED} AND admitted_request_id IS NULL AND (disposition IN ('todo','mixed') OR (target_request_id IS NULL AND (disposition IS NULL OR disposition='clarify')))`;
/** Private host ledger. Call open(join(platformRoot, 'control', 'conversation-followups.sqlite')). */
export class ConversationFollowupStore {
  private constructor(readonly path: string, private readonly db: Database) {}
  static open(path: string): ConversationFollowupStore {
    parse(identifier, path);
    if (path === ":memory:") fail("INVALID_INPUT");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    privatePath(dirname(path), true);
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      try { privatePath(path + suffix, false); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    privatePath(path, false);
    const db = new Database(path, { strict: true, create: true });
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
      db.transaction(() => {
        const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
        if (version !== 0 && version !== 1 && version !== 2) fail("CONFLICT");
        db.exec(`CREATE TABLE IF NOT EXISTS conversation_followups (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, lane_key TEXT NOT NULL, source_id TEXT NOT NULL,
          intake_id TEXT NOT NULL, original_target_request_id TEXT, target_request_id TEXT, payload_json TEXT NOT NULL,
          delivery_state TEXT NOT NULL DEFAULT 'received' CHECK(delivery_state IN ('received','sent')),
          disposition TEXT CHECK(disposition IN ('steer','todo','mixed','clarify')), steer_text TEXT, todo_text TEXT,
          admitted_request_id TEXT UNIQUE, received_at INTEGER NOT NULL, sent_at INTEGER, routed_at INTEGER, completed_at INTEGER,
          UNIQUE(lane_key, source_id)
        );
        CREATE INDEX IF NOT EXISTS conversation_followups_lane ON conversation_followups(lane_key, sequence);
        CREATE INDEX IF NOT EXISTS conversation_followups_target ON conversation_followups(target_request_id);
        CREATE TABLE IF NOT EXISTS released_followup_targets (request_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS unconsumed_followup_receipts (followup_id TEXT NOT NULL, request_id TEXT NOT NULL,
          PRIMARY KEY(followup_id, request_id));
        CREATE TABLE IF NOT EXISTS rejected_followup_receipts (followup_id TEXT PRIMARY KEY, reason TEXT NOT NULL, rejected_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS retained_followup_intents (followup_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, intent_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS followup_admission_intents (followup_id TEXT PRIMARY KEY, request_id TEXT NOT NULL);
        PRAGMA user_version=2;`);
      }).immediate();
      return new ConversationFollowupStore(path, db);
    } catch (error) { db.close(); throw error; }
  }
  close(): void { this.db.close(); }
  private raw(id: string): SqlRow {
    parse(identifier, id);
    const row = this.db.query<SqlRow, [string]>("SELECT * FROM conversation_followups WHERE id=?").get(id);
    if (!row) fail("NOT_FOUND");
    return row;
  }
  private released(requestId: string): boolean {
    return !!this.db.query("SELECT 1 FROM released_followup_targets WHERE request_id=?").get(requestId);
  }
  private rows(sql: string, value: string): readonly ConversationFollowupRow[] {
    parse(identifier, value);
    return Object.freeze(this.db.query<SqlRow, [string]>(sql).all(value).map(view));
  }
  get(id: string, laneKey: string): ConversationFollowupRow | null {
    parse(identifier, id); parse(identifier, laneKey);
    const row = this.db.query<SqlRow, [string, string]>("SELECT * FROM conversation_followups WHERE id=? AND lane_key=?").get(id, laneKey);
    return row ? view(row) : null;
  }
  findBySource(laneKey: string, sourceId: string): ConversationFollowupRow | null {
    parse(identifier, laneKey); parse(identifier, sourceId);
    const row = this.db.query<SqlRow, [string, string]>("SELECT * FROM conversation_followups WHERE lane_key=? AND source_id=?").get(laneKey, sourceId);
    return row ? view(row) : null;
  }
  receive(input: ReceiveConversationFollowup): ConversationFollowupRow {
    const received = parse(receiveSchema, input);
    const payload = JSON.stringify(received.payload);
    return this.db.transaction(() => {
      const existing = this.findBySource(received.laneKey, received.sourceId);
      if (existing) {
        if (existing.intakeId !== received.intakeId || existing.originalTargetRequestId !== received.targetRequestId || JSON.stringify(existing.payload) !== payload) fail("CONFLICT");
        return existing;
      }
      const id = randomUUID();
      const target = received.targetRequestId && !this.released(received.targetRequestId) ? received.targetRequestId : null;
      this.db.query(`INSERT INTO conversation_followups(id,lane_key,source_id,intake_id,original_target_request_id,target_request_id,payload_json,received_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(id, received.laneKey, received.sourceId, received.intakeId, received.targetRequestId, target, payload, Date.now());
      return view(this.raw(id));
    }).immediate();
  }
  /** Includes sent-but-unclassified receipts; retries use the same receipt ID. Clarify is unresolved. */
  pending(laneKey: string): readonly ConversationFollowupRow[] {
    return this.rows(`SELECT * FROM conversation_followups WHERE ${NOT_REJECTED} AND lane_key=? AND admitted_request_id IS NULL AND (disposition IS NULL OR disposition='clarify') ORDER BY sequence`, laneKey);
  }
  /** Persist dispatch intent BEFORE RPC. A timeout leaves it sent; retry the same immutable receipt ID. */
  markSent(id: string, requestId: string): ConversationFollowupRow {
    parse(identifier, requestId);
    return this.db.transaction(() => {
      const row = this.raw(id);
      if (row.target_request_id === requestId && row.delivery_state === "sent") return view(row);
      if (row.admitted_request_id || (row.target_request_id !== null && row.target_request_id !== requestId) || this.released(requestId) ||
          this.db.query("SELECT 1 FROM unconsumed_followup_receipts WHERE followup_id=? AND request_id=?").get(id, requestId) ||
          (row.disposition !== null && row.disposition !== "clarify")) fail("CONFLICT");
      this.db.query("UPDATE conversation_followups SET target_request_id=?,delivery_state='sent',sent_at=? WHERE id=?").run(requestId, Date.now(), id);
      return view(this.raw(id));
    }).immediate();
  }
  route(id: string, requestId: string, routing: ConversationFollowupRoute): ConversationFollowupRow {
    parse(identifier, requestId);
    const decision = parse(routeSchema, routing);
    const steer = "steerText" in decision ? decision.steerText : null;
    const todo = "todoText" in decision ? decision.todoText : null;
    return this.db.transaction(() => {
      const row = this.raw(id);
      if (row.target_request_id !== requestId || row.delivery_state !== "sent") fail("CONFLICT");
      if (row.disposition === decision.kind && row.steer_text === steer && row.todo_text === todo) return view(row);
      // A sealed target may already have consumed this sent input. Its durable receipt remains authoritative.
      if (row.admitted_request_id || (row.disposition !== null && row.disposition !== "clarify")) fail("CONFLICT");
      this.db.query("UPDATE conversation_followups SET disposition=?,steer_text=?,todo_text=?,routed_at=? WHERE id=?").run(decision.kind, steer, todo, Date.now(), id);
      return view(this.raw(id));
    }).immediate();
  }
  /** Positive pre-ingress refusal only: retry this same target, without inventing consumption or detaching it. */
  retryUnconsumed(id: string, requestId: string): ConversationFollowupRow {
    parse(identifier,requestId);
    return this.db.transaction(() => {
      const row=this.raw(id);
      if (row.target_request_id !== requestId || row.admitted_request_id || row.disposition !== null) fail("CONFLICT");
      if (this.released(requestId)) fail("CONFLICT");
      this.db.query("UPDATE conversation_followups SET delivery_state='received',sent_at=NULL WHERE id=?").run(id);
      return view(this.raw(id));
    }).immediate();
  }
  /** Read-only completed-cycle classification. A steer is recorded only after its idempotent Loop queue write. */
  routeRetained(id: string, requestId: string, routing: ConversationFollowupRoute): ConversationFollowupRow {
    parse(identifier, requestId);
    const decision = parse(routeSchema, routing);
    const steer = "steerText" in decision ? decision.steerText : null;
    const todo = "todoText" in decision ? decision.todoText : null;
    return this.db.transaction(() => {
      const row = this.raw(id);
      const intent=this.retainedRoute(id);
      if (intent && JSON.stringify(intent.route) !== JSON.stringify(decision)) fail("CONFLICT");
      if (row.original_target_request_id !== requestId || row.delivery_state !== "received" || row.admitted_request_id ||
          (row.target_request_id !== null && row.target_request_id !== requestId)) fail("CONFLICT");
      if (row.disposition === decision.kind && row.steer_text === steer && row.todo_text === todo) return view(row);
      if (row.disposition !== null && row.disposition !== "clarify") fail("CONFLICT");
      this.db.query("UPDATE conversation_followups SET target_request_id=NULL,disposition=?,steer_text=?,todo_text=?,routed_at=? WHERE id=?").run(decision.kind,steer,todo,Date.now(),id);
      return view(this.raw(id));
    }).immediate();
  }
  retainedRoute(id:string): RetainedFollowupIntent | null {
    parse(identifier,id);
    const row=this.db.query<{intent_json:string},[string]>("SELECT intent_json FROM retained_followup_intents WHERE followup_id=?").get(id);
    return row ? JSON.parse(row.intent_json) as RetainedFollowupIntent : null;
  }
  /** Persist the classification before writing another database; recovery reuses this exact decision. */
  prepareRetainedRoute(id:string,requestId:string,intent:RetainedFollowupIntent):RetainedFollowupIntent {
    const parsed=parse(z.object({loopId:identifier,generation:z.number().int().min(0),revision:z.number().int().min(1),route:routeSchema}).strict(),intent);
    parse(identifier,requestId);
    return this.db.transaction(() => {
      const row=this.raw(id);
      if (row.original_target_request_id !== requestId || row.delivery_state !== "received" || row.admitted_request_id) fail("CONFLICT");
      const prior=this.retainedRoute(id);
      if (prior) return prior;
      this.db.query("INSERT INTO retained_followup_intents VALUES(?,?,?)").run(id,requestId,JSON.stringify(parsed));
      return parsed;
    }).immediate();
  }
  /** A definite local no-append CAS miss may refresh only the fence, never the pinned decision or Loop generation. */
  rebaseRetainedRoute(id:string,loopId:string,generation:number,expectedRevision:number,newRevision:number):RetainedFollowupIntent {
    if (!Number.isSafeInteger(newRevision) || newRevision <= expectedRevision) fail("INVALID_INPUT");
    return this.db.transaction(() => {
      const prior=this.retainedRoute(id);
      const row=this.raw(id);
      if (!prior || prior.loopId !== loopId || prior.generation !== generation || prior.revision !== expectedRevision || row.disposition !== null || row.admitted_request_id) fail("CONFLICT");
      const updated={...prior,revision:newRevision};
      this.db.query("UPDATE retained_followup_intents SET intent_json=? WHERE followup_id=?").run(JSON.stringify(updated),id);
      return updated;
    }).immediate();
  }
  /** Reserved children and older uncertain sent inputs block later FIFO admissions until reconciled. */
  nextTodo(laneKey: string): ConversationFollowupRow | null {
    parse(identifier, laneKey);
    const row = this.db.query<SqlRow, [string]>(`SELECT * FROM conversation_followups WHERE lane_key=? AND ${TODO_ELIGIBLE}
      AND NOT EXISTS (SELECT 1 FROM conversation_followups active WHERE active.lane_key=conversation_followups.lane_key
      AND active.admitted_request_id IS NOT NULL AND active.completed_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM conversation_followups uncertain WHERE uncertain.lane_key=conversation_followups.lane_key
      AND uncertain.sequence<conversation_followups.sequence AND uncertain.admitted_request_id IS NULL
      AND uncertain.delivery_state='sent' AND uncertain.target_request_id IS NOT NULL
      AND (uncertain.disposition IS NULL OR uncertain.disposition='clarify')) ORDER BY sequence LIMIT 1`).get(laneKey);
    return row ? view(row) : null;
  }
  claimTodo(id: string, requestId: string): ConversationFollowupRow {
    parse(identifier, requestId);
    return this.db.transaction(() => {
      const row = this.raw(id);
      if (row.admitted_request_id === requestId) return view(row);
      if (row.admitted_request_id !== null || this.nextTodo(row.lane_key)?.id !== id || this.released(requestId) ||
          this.db.query("SELECT 1 FROM conversation_followups WHERE admitted_request_id=?").get(requestId)) fail("CONFLICT");
      this.db.query("UPDATE conversation_followups SET admitted_request_id=? WHERE id=?").run(requestId, id);
      return view(this.raw(id));
    }).immediate();
  }
  claimedTodos(laneKey: string): readonly ConversationFollowupRow[] {
    return this.rows("SELECT * FROM conversation_followups WHERE lane_key=? AND admitted_request_id IS NOT NULL AND completed_at IS NULL ORDER BY sequence", laneKey);
  }
  markTodoAdmissionSent(id:string,requestId:string):void {
    this.db.transaction(() => {
      if (this.raw(id).admitted_request_id !== requestId) fail("CONFLICT");
      this.db.query("INSERT OR IGNORE INTO followup_admission_intents VALUES(?,?)").run(id,requestId);
    }).immediate();
  }
  releaseUnsubmittedClaim(id:string,requestId:string):void {
    this.db.transaction(() => {
      const row=this.raw(id);
      if (row.admitted_request_id !== requestId || this.db.query("SELECT 1 FROM followup_admission_intents WHERE followup_id=?").get(id)) fail("CONFLICT");
      this.db.query("UPDATE conversation_followups SET admitted_request_id=NULL WHERE id=?").run(id);
    }).immediate();
  }
  rejection(id: string): {reason:string;rejectedAt:number} | null {
    parse(identifier,id);
    const row = this.db.query<{reason:string;rejected_at:number},[string]>("SELECT reason,rejected_at FROM rejected_followup_receipts WHERE followup_id=?").get(id);
    return row ? {reason:row.reason,rejectedAt:row.rejected_at} : null;
  }
  /** Refuse queued unauthorized work visibly; never declare uncertain execution cancelled or completed. */
  rejectTodo(id: string, reason: string): void {
    parse(identifier,reason);
    this.db.transaction(() => {
      const row = this.raw(id);
      if (row.admitted_request_id || (row.delivery_state === "sent" && row.disposition !== "todo" && row.disposition !== "mixed")) fail("CONFLICT");
      const prior = this.rejection(id);
      if (prior) { if (prior.reason !== reason) fail("CONFLICT"); return; }
      this.db.query("INSERT INTO rejected_followup_receipts VALUES(?,?,?)").run(id,reason,Date.now());
    }).immediate();
  }
  completeTodo(id: string, requestId: string): ConversationFollowupRow {
    parse(identifier, requestId);
    return this.db.transaction(() => {
      const row = this.raw(id);
      if (row.admitted_request_id !== requestId) fail("CONFLICT");
      if (row.completed_at === null) this.db.query("UPDATE conversation_followups SET completed_at=? WHERE id=?").run(Date.now(), id);
      return view(this.raw(id));
    }).immediate();
  }
  /**
   * Final delivery/cancel seals the target. Detach only never-sent input; dispatch intent may already be consumed.
   * Sent bindings survive until a late route receipt or an authoritative no-consumption result reconciles them.
   */
  releaseTarget(requestId: string): void {
    parse(identifier, requestId);
    this.db.transaction(() => {
      this.db.query("INSERT OR IGNORE INTO released_followup_targets(request_id) VALUES(?)").run(requestId);
      this.db.query(`UPDATE conversation_followups SET target_request_id=NULL,delivery_state='received',sent_at=NULL
        WHERE target_request_id=? AND delivery_state='received' AND admitted_request_id IS NULL
        AND (disposition IS NULL OR disposition='clarify')`).run(requestId);
    }).immediate();
  }
  /**
   * Host-only reconciliation after authoritative Runtime refusal/no-consumption. NEVER call for timeout/disconnect.
   * Persisted refusal evidence makes retries harmless even if this input has since bound to another target.
   */
  requeueUnconsumed(id: string, requestId: string): ConversationFollowupRow {
    parse(identifier, requestId);
    return this.db.transaction(() => {
      const row = this.raw(id);
      if (this.db.query("SELECT 1 FROM unconsumed_followup_receipts WHERE followup_id=? AND request_id=?").get(id, requestId)) return view(row);
      if (row.target_request_id !== requestId || row.delivery_state !== "sent" || row.admitted_request_id ||
          (row.disposition !== null && row.disposition !== "clarify")) fail("CONFLICT");
      this.db.query("INSERT INTO unconsumed_followup_receipts(followup_id,request_id) VALUES(?,?)").run(id, requestId);
      this.db.query("UPDATE conversation_followups SET target_request_id=NULL,delivery_state='received',sent_at=NULL WHERE id=?").run(id);
      return view(this.raw(id));
    }).immediate();
  }
  forTarget(requestId: string): readonly ConversationFollowupRow[] {
    return this.rows("SELECT * FROM conversation_followups WHERE target_request_id=? ORDER BY sequence", requestId);
  }
  /** Reclaimed intake must recover its original receipt before any fresh admission. */
  forIntake(intakeId: string): readonly ConversationFollowupRow[] {
    return this.rows("SELECT * FROM conversation_followups WHERE intake_id=? ORDER BY sequence", intakeId);
  }
  /** Recovery enumeration includes unresolved, queued and claimed work, but no consumed/completed rows. */
  lanes(): readonly string[] {
    return Object.freeze(this.db.query<{ lane_key: string }, []>(`SELECT lane_key FROM conversation_followups WHERE ${NOT_REJECTED} AND (
      (admitted_request_id IS NOT NULL AND completed_at IS NULL) OR (admitted_request_id IS NULL AND
      (disposition IS NULL OR disposition IN ('clarify','todo','mixed')))) GROUP BY lane_key ORDER BY MIN(sequence)`).all().map(row => row.lane_key));
  }
}
