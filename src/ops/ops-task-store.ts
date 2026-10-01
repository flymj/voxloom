import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  opsTaskAdmitSchema, opsTaskIdSchema, opsTaskPageSchema, opsTaskSchema, opsTaskScopeSchema, opsTaskTimeSchema,
  opsTaskAttachGrantSchema, opsTaskAttachRunSchema, opsTaskControlSchema, opsTaskEventSchema,
  opsTaskPublishResultSchema, opsTaskRevisionSchema, opsTaskRuntimeEventSchema,
  opsTaskCreateActionSchema, opsTaskAnswerActionSchema, opsTaskActionSchema,
  opsTaskRequestSchema, opsTaskReserveDispatchSchema, opsTaskCancelUndispatchedSchema, opsTaskReplaceActionSchema,
  opsTaskSettleUnacceptedDispatchSchema, type OpsTaskSettleUnacceptedDispatchInput,
  type OpsTaskRequestInput, type OpsTaskReserveDispatchInput, type OpsTaskCancelUndispatchedInput, type OpsTaskReplaceActionInput,
  type OpsTask, type OpsTaskAdmitInput, type OpsTaskPage, type OpsTaskPageInput, type OpsTaskScope,
  type OpsTaskAttachGrantInput, type OpsTaskAttachRunInput, type OpsTaskControlInput,
  type OpsTaskEvent, type OpsTaskPublishResultInput, type OpsTaskRuntimeEvent,
  type OpsTaskCreateActionInput, type OpsTaskAnswerActionInput, type OpsTaskAction,
} from "./ops-task-schema.ts";

export class OpsTaskConflictError extends Error { override name = "OpsTaskConflictError"; }
export class OpsTaskScopeError extends Error { override name = "OpsTaskScopeError"; }
export interface OpsTaskStoreOptions { now: () => number }
interface DocumentRow { document_json: string }
function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function sameScope(a: OpsTaskScope, b: OpsTaskScope): boolean {
  return a.provider === b.provider && a.boardId === b.boardId && a.installationId === b.installationId &&
    a.bindingEpoch === b.bindingEpoch && a.agentId === b.agentId && a.operatorId === b.operatorId;
}

/** Admission/projection only. Never opens/closes the DB, installs DDL, or executes work. */
export class OpsTaskStore {
  constructor(private readonly db: Database, private readonly options: OpsTaskStoreOptions) {
    if (typeof options?.now !== "function") throw new Error("ops task clock is required");
  }

  admit(input: OpsTaskAdmitInput): { task: OpsTask; duplicate: boolean } {
    const parsed = opsTaskAdmitSchema.parse(input);
    const { snapshot, ...request } = parsed;
    const scope = parsed.scope;
    return this.db.transaction(() => {
      const existing = this.lookupRequest(request);
      if (existing) return { task: existing, duplicate: true };
      const requestDigest = intentDigest(request);
      if (parsed.retryOfTaskId) {
        const predecessor = this.requireScoped(parsed.retryOfTaskId, scope);
        if (!terminal(predecessor)) throw new OpsTaskConflictError("retry requires a terminal predecessor");
      }
      const now = this.now();
      const task = opsTaskSchema.parse({
        ...parsed, taskId: randomUUID(), requestDigest, retryOfTaskId: parsed.retryOfTaskId ?? null,
        status: "queued", revision: 1, eventCursor: 1, grantId: null, runId: null, sessionId: null, runtimeSource: null,
        pendingActionId: null, createdAt: now, updatedAt: now, observedAt: null, executionAt: null, terminalAt: null, cancellationRequestedAt: null,
        stateEventAt: null, result: null, error: null, terminalEvidence: [], terminalOrigin: null, dispatch: null,
        logCapture: { state: "not_requested", references: [] }, delivery: { state: "not_requested" },
      });
      this.db.query(`INSERT INTO ops_tasks(task_id,provider,board_id,installation_id,binding_epoch,agent_id,operator_id,client_request_id,document_json)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(task.taskId, scope.provider, scope.boardId, scope.installationId, scope.bindingEpoch,
        scope.agentId, scope.operatorId, task.clientRequestId, JSON.stringify(task));
      this.append(task, { kind: "admitted", requestDigest }, now);
      return { task, duplicate: false };
    }).immediate();
  }

  /** Read-only lost-response recovery BEFORE resource resolution. A match never reserves
   * dispatch or authorizes replay; it returns the original task and accepted snapshot. */
  lookupRequest(input: OpsTaskRequestInput): OpsTask | null {
    const parsed = opsTaskRequestSchema.parse(input);
    const scope = parsed.scope;
    const row = this.db.query<DocumentRow, [string, string, string, number, string]>(`
      SELECT document_json FROM ops_tasks WHERE provider=? AND board_id=? AND installation_id=? AND binding_epoch=? AND client_request_id=?
    `).get(scope.provider, scope.boardId, scope.installationId, scope.bindingEpoch, parsed.clientRequestId);
    if (!row) return null;
    const task = opsTaskSchema.parse(JSON.parse(row.document_json));
    if (!sameScope(task.scope, scope)) throw new OpsTaskScopeError("client request scope mismatch");
    if (task.requestDigest !== intentDigest(parsed)) throw new OpsTaskConflictError("client request conflict");
    return task;
  }

  /** Trusted host lookup only; external readers must use getScoped. */
  get(taskId: string): OpsTask | null {
    const row = this.db.query<DocumentRow, [string]>("SELECT document_json FROM ops_tasks WHERE task_id=?").get(opsTaskIdSchema.parse(taskId));
    return row ? opsTaskSchema.parse(JSON.parse(row.document_json)) : null;
  }

  getScoped(taskId: string, scope: OpsTaskScope): OpsTask | null {
    const owner = opsTaskScopeSchema.parse(scope);
    const task = this.get(taskId);
    return task && sameScope(task.scope, owner) ? task : null;
  }

  /** Full owner/channel scope is mandatory, even on board lists. */
  listBoard(scope: OpsTaskScope, page: OpsTaskPageInput = {}): OpsTaskPage<OpsTask> {
    const owner = opsTaskScopeSchema.parse(scope);
    const { after, limit } = opsTaskPageSchema.parse(page);
    const rows = this.db.query<DocumentRow & { sequence: number }, [string, string, string, number, string, string, number, number]>(`
      SELECT sequence,document_json FROM ops_tasks WHERE provider=? AND board_id=? AND installation_id=? AND binding_epoch=?
      AND agent_id=? AND operator_id=? AND sequence>? ORDER BY sequence LIMIT ?
    `).all(owner.provider, owner.boardId, owner.installationId, owner.bindingEpoch, owner.agentId, owner.operatorId, after, limit + 1);
    return { items: rows.slice(0, limit).map((row) => opsTaskSchema.parse(JSON.parse(row.document_json))),
      nextCursor: rows.length > limit ? rows[limit - 1]!.sequence : null };
  }

  /** Trusted owner-facing board projection only. Model/task actors use the
   * complete scope APIs above; this does not merge task execution contexts. */
  listBoardForOwner(boardId: string, operatorId: string, page: OpsTaskPageInput = {}): OpsTaskPage<OpsTask> {
    const board = opsTaskIdSchema.parse(boardId);
    const owner = opsTaskIdSchema.parse(operatorId);
    const { after, limit } = opsTaskPageSchema.parse(page);
    const rows = this.db.query<DocumentRow & { sequence: number }, [string, string, number, number]>(`
      SELECT sequence,document_json FROM ops_tasks
      WHERE provider='board' AND board_id=? AND operator_id=? AND sequence>?
      ORDER BY sequence LIMIT ?
    `).all(board, owner, after, limit + 1);
    return {
      items: rows.slice(0, limit).map((row) => opsTaskSchema.parse(JSON.parse(row.document_json))),
      nextCursor: rows.length > limit ? rows[limit - 1]!.sequence : null,
    };
  }

  attachGrant(input: OpsTaskAttachGrantInput): OpsTask {
    const parsed = opsTaskAttachGrantSchema.parse(input);
    return this.control(parsed, (task) => {
      task.grantId = parsed.grantId;
    }, { kind: "grant_attached", grantId: parsed.grantId });
  }

  /** Host MUST commit this before any external dispatch. Reservation is single-use,
   * never expires or resets, and is not proof of Runtime acceptance or permission. */
  reserveDispatch(input: OpsTaskReserveDispatchInput): OpsTask {
    const parsed = opsTaskReserveDispatchSchema.parse(input);
    if (parsed.source === "ops-store") throw new OpsTaskScopeError("reserved Runtime source");
    return this.control(parsed, (task, now) => {
      if (task.cancellationRequestedAt !== null) throw new OpsTaskConflictError("cancellation fences new dispatch");
      if (task.pendingActionId !== null) throw new OpsTaskConflictError("pending action blocks dispatch reservation");
      if (task.dispatch !== null || task.runId !== null) throw new OpsTaskConflictError("dispatch already reserved");
      task.dispatch = { state: "reserved", source: parsed.source, submissionId: parsed.submissionId,
        reservedAt: now, boundAt: null, closedAt: null, settlement: null };
    }, { kind: "dispatch_reserved", source: parsed.source, submissionId: parsed.submissionId });
  }

  /** Bind only the actual run returned for this reservation, even if cancellation
   * raced with dispatch. A second execution requires a linked NEW task. */
  attachRun(input: OpsTaskAttachRunInput): OpsTask {
    const parsed = opsTaskAttachRunSchema.parse(input);
    return this.control(parsed, (task, now) => {
      if (task.dispatch === null || task.dispatch.submissionId !== parsed.submissionId || task.dispatch.source !== parsed.source) {
        throw new OpsTaskConflictError("dispatch reservation identity mismatch");
      }
      if (task.dispatch.state === "closed") throw new OpsTaskConflictError("dispatch reservation is closed");
      if (task.runId !== null && (task.runId !== parsed.runId || task.sessionId !== parsed.sessionId || task.runtimeSource !== parsed.source)) {
        throw new OpsTaskConflictError("task run binding is immutable");
      }
      task.dispatch.state = "bound";
      task.dispatch.boundAt ??= now;
      task.runId = parsed.runId;
      task.sessionId = parsed.sessionId;
      task.runtimeSource = parsed.source;
    }, { kind: "run_attached", source: parsed.source, submissionId: parsed.submissionId, runId: parsed.runId, sessionId: parsed.sessionId });
  }

  /** Intent only after reservation: host must fence/ask Runtime and await its evidence. */
  requestCancellation(input: OpsTaskControlInput): OpsTask {
    const parsed = opsTaskControlSchema.parse(input);
    return this.db.transaction(() => {
      const task = this.editable(parsed);
      if (task.status === "cancelling" && task.pendingActionId === null) return task;
      const now = this.now();
      const eventId = randomUUID();
      const action = this.closePending(task, now, eventId);
      task.status = "cancelling";
      task.cancellationRequestedAt ??= now;
      this.finishControl(task, { kind: "cancellation_requested", ...(action ? { action } : {}) }, now, eventId);
      return task;
    }).immediate();
  }

  /** Terminal admission cancellation backed by durable absence of any reservation.
   * No Runtime execution outcome, run ID, or execution timestamp is manufactured. */
  cancelUndispatched(input: OpsTaskCancelUndispatchedInput): OpsTask {
    const parsed = opsTaskCancelUndispatchedSchema.parse(input);
    return this.db.transaction(() => {
      const task = this.editable(parsed);
      if (task.dispatch !== null || task.runId !== null) throw new OpsTaskConflictError("reserved dispatch requires actual Runtime outcome");
      const now = this.now();
      const eventId = randomUUID();
      const action = this.closePending(task, now, eventId);
      task.status = "cancelled";
      task.cancellationRequestedAt ??= now;
      task.terminalAt = now;
      task.terminalOrigin = { kind: "never_dispatched", eventId, sourceEventId: parsed.sourceEventId };
      this.finishControl(task, { kind: "cancelled_undispatched", sourceEventId: parsed.sourceEventId, ...(action ? { action } : {}) }, now, eventId);
      return task;
    }).immediate();
  }

  /** Trusted host evidence about a reservation that never bound a run. Each
   * evidence kind states one fact the host can actually prove (see the schema):
   * a Runtime rejection, an owner cancel before dispatch, host-local proof that
   * no execution was ever offered, or an owner-elected stop of an unconfirmed
   * submission. This store records that fact; it cannot create the fence. */
  settleUnacceptedDispatch(input: OpsTaskSettleUnacceptedDispatchInput): OpsTask {
    const parsed = opsTaskSettleUnacceptedDispatchSchema.parse(input);
    return this.db.transaction(() => {
      const task = this.editable(parsed);
      const dispatch = task.dispatch;
      if (dispatch === null || dispatch.source !== parsed.source || dispatch.submissionId !== parsed.submissionId) {
        throw new OpsTaskConflictError("dispatch reservation identity mismatch");
      }
      if (dispatch.state !== "reserved" || task.runId !== null || task.sessionId !== null || task.runtimeSource !== null) {
        throw new OpsTaskConflictError("bound or closed dispatch cannot be settled as unaccepted");
      }
      const evidence = parsed.evidence;
      if (evidence.references.some((ref) => !sameScope(ref.scope, task.scope))) throw new OpsTaskScopeError("reference scope mismatch");
      // An unknown outcome is never a spontaneous host decision: it ends a task
      // whose execution may exist, so it requires the owner's durable request.
      if (evidence.kind === "unconfirmed_execution" && task.cancellationRequestedAt === null) {
        throw new OpsTaskScopeError("unconfirmed execution requires a durable owner cancellation request");
      }
      const now = this.now();
      const action = this.closePending(task, now, evidence.sourceEventId);
      dispatch.state = "closed";
      dispatch.closedAt = now;
      dispatch.settlement = evidence;
      task.status = evidence.kind === "rejected_before_acceptance" || evidence.kind === "execution_never_offered" ? "failed"
        : evidence.kind === "unconfirmed_execution" ? "unknown_outcome" : "cancelled";
      task.error = "error" in evidence ? evidence.error : null;
      if (task.status === "cancelled") task.cancellationRequestedAt ??= now;
      task.terminalAt = evidence.eventAt;
      task.terminalEvidence = evidence.references;
      task.terminalOrigin = { kind: "unaccepted_dispatch", source: parsed.source, eventId: evidence.sourceEventId,
        submissionId: parsed.submissionId, fenceId: evidence.fenceId };
      task.observedAt = now;
      this.finishControl(task, { ...parsed, kind: "dispatch_unaccepted", ...(action ? { action } : {}) }, now, evidence.sourceEventId, parsed.source);
      return task;
    }).immediate();
  }

  /** Trusted host entry point, never a model-facing execution API. */
  publishResult(input: OpsTaskPublishResultInput): { task: OpsTask; duplicate: boolean } {
    return this.projectRuntimeEvent({ ...opsTaskPublishResultSchema.parse(input), kind: "result" });
  }

  /** Host authenticates provenance; this store checks the persisted scope and run binding. */
  projectRuntimeEvent(input: OpsTaskRuntimeEvent): { task: OpsTask; duplicate: boolean } {
    const parsed = opsTaskRuntimeEventSchema.parse(input);
    const digest = hash(parsed);
    boundedJson(parsed);
    return this.db.transaction(() => {
      const task = this.requireScoped(parsed.taskId, parsed.scope);
      if (task.runtimeSource !== parsed.source || task.runId !== parsed.runId || task.sessionId !== parsed.sessionId) {
        throw new OpsTaskScopeError("Runtime source/run/session binding mismatch");
      }
      const existing = this.db.query<{ digest: string }, [string, string]>("SELECT digest FROM ops_task_events WHERE source=? AND event_id=?")
        .get(parsed.source, parsed.eventId);
      if (existing) {
        if (existing.digest !== digest) throw new OpsTaskConflictError("Runtime event content conflict");
        return { task, duplicate: true };
      }
      const refs = parsed.kind === "result" ? parsed.result.references : parsed.kind === "terminal" ? parsed.evidence : parsed.kind === "logs" ? parsed.capture.references : [];
      if (refs.some((ref) => !sameScope(ref.scope, task.scope))) throw new OpsTaskScopeError("reference scope mismatch");
      const now = this.now();
      const previousStatus = task.status;
      if (!terminal(task)) {
        switch (parsed.kind) {
          case "terminal":
            if (parsed.status === "completed" && task.result === null) throw new OpsTaskConflictError("published result required for completion");
            task.status = parsed.status;
            task.terminalAt = parsed.eventAt;
            task.terminalEvidence = parsed.evidence;
            task.terminalOrigin = { kind: "runtime", source: parsed.source, eventId: parsed.eventId };
            task.error = parsed.error ?? null;
            this.closePending(task, now, parsed.eventId);
            break;
          case "result": task.result = parsed.result; break;
          case "cancellation_acknowledged":
            task.status = "cancelling";
            task.cancellationRequestedAt ??= now;
            this.closePending(task, now, parsed.eventId);
            break;
          case "running":
          case "waiting":
            if (task.status !== "cancelling" && task.pendingActionId === null && (task.stateEventAt === null || parsed.eventAt > task.stateEventAt)) {
              task.status = parsed.kind;
              task.stateEventAt = parsed.eventAt;
            }
            break;
        }
      }
      // Capture and notification metadata do not determine execution success.
      if (parsed.kind === "logs") task.logCapture = parsed.capture;
      if (parsed.kind === "delivery") task.delivery = parsed.delivery;
      if (previousStatus !== task.status) task.revision = opsTaskRevisionSchema.parse(task.revision + 1);
      task.observedAt = now;
      task.executionAt = Math.max(task.executionAt ?? 0, parsed.eventAt);
      task.updatedAt = Math.max(task.updatedAt, now);
      task.eventCursor = opsTaskRevisionSchema.parse(task.eventCursor + 1);
      this.save(task);
      this.append(task, parsed, now, parsed.source, parsed.eventId, digest);
      return { task, duplicate: false };
    }).immediate();
  }

  events(taskId: string, scope: OpsTaskScope, page: OpsTaskPageInput = {}): OpsTaskPage<OpsTaskEvent> {
    this.requireScoped(taskId, scope);
    const { after, limit } = opsTaskPageSchema.parse(page);
    const rows = this.db.query<DocumentRow, [string, number, number]>(
      "SELECT document_json FROM ops_task_events WHERE task_id=? AND cursor>? ORDER BY cursor LIMIT ?",
    ).all(taskId, after, limit + 1);
    const items = rows.slice(0, limit).map((row) => opsTaskEventSchema.parse(JSON.parse(row.document_json)));
    return { items, nextCursor: rows.length > limit ? items[limit - 1]!.cursor : null };
  }

  /** History includes admission, control changes, and all accepted Runtime facts. */
  history(taskId: string, scope: OpsTaskScope, page: OpsTaskPageInput = {}): OpsTaskPage<OpsTaskEvent> {
    return this.events(taskId, scope, page);
  }

  /** Persists a trusted human checkpoint, not a grant. Active actions, even expired ones,
   * cannot be replaced implicitly. Runtime may still report an authoritative terminal. */
  createPendingAction(input: OpsTaskCreateActionInput): { task: OpsTask; action: OpsTaskAction } {
    const parsed = opsTaskCreateActionSchema.parse(input);
    return this.db.transaction(() => {
      const task = this.editable(parsed);
      if (task.status === "cancelling") throw new OpsTaskConflictError("cancelling task cannot open human actions");
      if (task.pendingActionId !== null) throw new OpsTaskConflictError("another pending action is active");
      if (parsed.ownerOperatorId !== task.scope.operatorId) throw new OpsTaskScopeError("pending action owner mismatch");
      const now = this.now();
      if (parsed.expiresAt <= now) throw new OpsTaskConflictError("pending action already expired");
      const { scope, expectedRevision, ...fields } = parsed;
      const action = opsTaskActionSchema.parse({ ...fields, revision: 1, status: "pending", createdAt: now,
        response: null, answeredAt: null, answerSourceEventId: null, closedAt: null, closedByEventId: null });
      this.db.query("INSERT INTO ops_task_actions(action_id,task_id,document_json) VALUES(?,?,?)")
        .run(action.actionId, task.taskId, boundedJson(action));
      task.pendingActionId = action.actionId;
      task.status = "waiting";
      this.finishControl(task, { kind: "action_created", action }, now);
      return { task, action };
    }).immediate();
  }

  /** Explicit replacement, including expired anchors. The host first verifies the NEW
   * Runtime checkpoint; this transaction only records it, never renews permissions. */
  replacePendingAction(input: OpsTaskReplaceActionInput): { task: OpsTask; action: OpsTaskAction; previousAction: OpsTaskAction } {
    const parsed = opsTaskReplaceActionSchema.parse(input);
    return this.db.transaction(() => {
      const task = this.editable(parsed);
      const previous = this.activeAction(task, parsed.actionId, parsed.expectedActionRevision, parsed.operatorId);
      const next = parsed.replacement;
      if (next.ownerOperatorId !== previous.ownerOperatorId) throw new OpsTaskScopeError("replacement action owner mismatch");
      if (next.kind !== previous.kind) throw new OpsTaskConflictError("replacement action kind mismatch");
      if (next.actionId === previous.actionId || next.sourceEventId === previous.sourceEventId) throw new OpsTaskConflictError("replacement requires a new action and checkpoint identity");
      const now = this.now();
      if (next.expiresAt <= now) throw new OpsTaskConflictError("replacement action already expired");
      const action = opsTaskActionSchema.parse({ ...next, taskId: task.taskId, revision: 1, status: "pending", createdAt: now,
        response: null, answeredAt: null, answerSourceEventId: null, closedAt: null, closedByEventId: null });
      const eventId = randomUUID();
      const previousAction = this.closePending(task, now, eventId)!;
      this.db.query("INSERT INTO ops_task_actions(action_id,task_id,document_json) VALUES(?,?,?)")
        .run(action.actionId, task.taskId, boundedJson(action));
      task.pendingActionId = action.actionId;
      this.finishControl(task, { kind: "action_replaced", action, previousAction }, now, eventId);
      return { task, action, previousAction };
    }).immediate();
  }

  /** Accepted replies queue executor continuation, never claim Runtime resumed or
   * grant permission. A denial is input too; cancellation remains a separate intent. */
  answerPendingAction(input: OpsTaskAnswerActionInput): { task: OpsTask; action: OpsTaskAction } {
    const parsed = opsTaskAnswerActionSchema.parse(input);
    return this.db.transaction(() => {
      const task = this.editable(parsed);
      const action = this.activeAction(task, parsed.actionId, parsed.expectedActionRevision, parsed.operatorId);
      if (action.kind !== parsed.response.kind) throw new OpsTaskConflictError("pending action response kind mismatch");
      const now = this.now();
      if (action.expiresAt <= now) throw new OpsTaskConflictError("pending action expired");
      const answered = opsTaskActionSchema.parse({ ...action, revision: action.revision + 1, status: "answered",
        answeredAt: now, answerSourceEventId: parsed.sourceEventId, response: parsed.response });
      this.saveAction(answered);
      task.pendingActionId = null;
      task.status = task.status === "cancelling" || task.cancellationRequestedAt !== null ? "cancelling" : "queued";
      this.finishControl(task, { kind: "action_answered", action: answered }, now);
      return { task, action: answered };
    }).immediate();
  }

  getAction(taskId: string, scope: OpsTaskScope, actionId: string): OpsTaskAction | null {
    this.requireScoped(taskId, scope);
    const row = this.db.query<DocumentRow, [string, string]>("SELECT document_json FROM ops_task_actions WHERE task_id=? AND action_id=?")
      .get(taskId, opsTaskIdSchema.parse(actionId));
    return row ? opsTaskActionSchema.parse(JSON.parse(row.document_json)) : null;
  }

  private activeAction(task: OpsTask, actionId: string, expectedRevision: number, operatorId: string): OpsTaskAction {
    if (task.pendingActionId !== actionId) throw new OpsTaskConflictError("pending action is not active");
    const action = this.getAction(task.taskId, task.scope, actionId)!;
    if (action.status !== "pending") throw new OpsTaskConflictError("pending action is not active");
    if (action.revision !== expectedRevision) throw new OpsTaskConflictError("pending action revision conflict");
    if (action.ownerOperatorId !== operatorId) throw new OpsTaskScopeError("pending action owner mismatch");
    return action;
  }

  private saveAction(action: OpsTaskAction): void {
    this.db.query("UPDATE ops_task_actions SET document_json=? WHERE action_id=? AND task_id=?")
      .run(boundedJson(opsTaskActionSchema.parse(action)), action.actionId, action.taskId);
  }

  private closePending(task: OpsTask, now: number, eventId: string): OpsTaskAction | null {
    if (task.pendingActionId === null) return null;
    const action = this.getAction(task.taskId, task.scope, task.pendingActionId)!;
    const closed = opsTaskActionSchema.parse({ ...action, revision: action.revision + 1, status: "closed", closedAt: now, closedByEventId: eventId });
    this.saveAction(closed);
    task.pendingActionId = null;
    return closed;
  }

  private finishControl(task: OpsTask, data: OpsTaskEvent["data"], now: number, eventId = randomUUID() as string, source = "ops-store"): void {
    task.revision = opsTaskRevisionSchema.parse(task.revision + 1);
    task.eventCursor = opsTaskRevisionSchema.parse(task.eventCursor + 1);
    task.updatedAt = Math.max(now, task.updatedAt);
    this.save(task);
    this.append(task, data, now, source, eventId);
  }

  private requireScoped(taskId: string, scope: OpsTaskScope): OpsTask {
    const task = this.getScoped(taskId, scope);
    if (!task) throw new OpsTaskScopeError("task not found in scope");
    return task;
  }

  private editable(input: OpsTaskControlInput): OpsTask {
    const task = this.requireScoped(input.taskId, input.scope);
    if (terminal(task)) throw new OpsTaskConflictError("terminal task is immutable");
    if (task.revision !== input.expectedRevision) throw new OpsTaskConflictError("task control revision conflict");
    return task;
  }

  private control(input: OpsTaskControlInput, change: (task: OpsTask, now: number) => void, data: OpsTaskEvent["data"]): OpsTask {
    return this.db.transaction(() => {
      const task = this.editable(input);
      const before = JSON.stringify(task);
      const now = this.now();
      change(task, now);
      if (JSON.stringify(task) === before) return task;
      this.finishControl(task, data, now);
      return task;
    }).immediate();
  }

  private save(task: OpsTask): void {
    this.db.query("UPDATE ops_tasks SET document_json=? WHERE task_id=?").run(JSON.stringify(opsTaskSchema.parse(task)), task.taskId);
  }

  private append(task: OpsTask, data: OpsTaskEvent["data"], now: number, source = "ops-store", eventId = randomUUID() as string, digest = hash(data)): void {
    const record = opsTaskEventSchema.parse({ taskId: task.taskId, cursor: task.eventCursor, source, eventId,
      kind: data.kind, revision: task.revision, observedAt: now,
      eventAt: "eventAt" in data ? data.eventAt : data.kind === "dispatch_unaccepted" ? data.evidence.eventAt : null, data });
    this.db.query("INSERT INTO ops_task_events(task_id,cursor,source,event_id,digest,document_json) VALUES(?,?,?,?,?,?)")
      .run(task.taskId, task.eventCursor, source, eventId, digest, boundedJson(record));
  }

  private now(): number { return opsTaskTimeSchema.parse(this.options.now()); }
}

function intentDigest(input: OpsTaskRequestInput): string {
  // Resource resolution may have changed or become impossible since acceptance.
  return hash({ prompt: input.prompt, explicitTargetIds: [...input.explicitTargetIds].sort(), retryOfTaskId: input.retryOfTaskId ?? null });
}
function terminal(task: OpsTask): boolean {
  return ["completed", "failed", "cancelled", "unknown_outcome"].includes(task.status);
}
function boundedJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") > 65_536) throw new OpsTaskConflictError("event payload exceeds 65536 bytes");
  return json;
}
