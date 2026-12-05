import { createHash, randomBytes } from "node:crypto";
import type { PersonalAction, PersonalAuthorityDecision, PersonalExecutionPort, PersonalRuntimeBinding } from "@aerie/agent-core/general-personal-tools";
import { z } from "zod";
import type { PersonalActionDriver, PersonalExecutionEvent } from "./action-driver.ts";
import { STAGE_CODES, STATUS_CODES, TERMINAL_CODES, type UserRunEvent } from "./run-events/model.ts";
import { PersonalControlError, type PersonalControlStore } from "./control-store.ts";
import { catalogAction } from "./control-validation.ts";
import type { PersonalActionId, PersonalOperationView, PersonalRuntimeAssignment } from "./model.ts";
import { PARK_TTL_MS } from "./park-store.ts";

/**
 * Fixed machine codes. No ref, digest, credential, argument or store detail ever reaches a decision or error.
 */
export const PERSONAL_PORT_CODES = Object.freeze([
  "personal_binding_invalid", "personal_request_revoked", "personal_approval_rejected", "personal_approval_expired",
  "personal_operation_conflict", "personal_operation_unknown", "personal_operation_released", "personal_action_invalid",
  "personal_authority_changed", "personal_authority_unavailable", "personal_authorization_aborted",
  "personal_deadline_exceeded", "personal_run_ended", "personal_operation_already_executed", "personal_release_refused",
  "personal_driver_failed", "personal_account_identity_changed",
] as const);
type Code = typeof PERSONAL_PORT_CODES[number];

export type PersonalWaitKind = "waiting_for_account" | "waiting_for_approval";
export interface PersonalWaiters {
  /** Re-evaluate every held authorization of this request from the store (after approve, reject, bind, resume). */
  wake(requestId: string): void;
  /** Settle every hold of this request as a deny with a safe code (revoke, cancel). */
  rejectAll(requestId: string, code: string): void;
  pending(requestId: string): PersonalWaitKind | null;
}
export interface PersonalRunRegistry {
  /** Parent-only. The ref is random and opaque; it is never an authority by itself. */
  /**
   * `wait` (Step 3): this run's `pre` answers `wait` for an approval or an account instead of holding, because the run parks and a
   * later decision resumes it. Decided once per task by the service (Runtime capability + park support), never per call.
   */
  register(input: { userId: string; requestId: string; assignment: PersonalRuntimeAssignment; wait?: boolean }): { admissionRef: string };
  /** Run end or cancel: forget the ref and settle its holds. */
  end(admissionRef: string): void;
}
export interface PersonalParentPortOptions {
  store: PersonalControlStore;
  driver: PersonalActionDriver;
  /** Trusted clock (Unix ms). Defaults to Date.now. */
  clock?: () => number;
  /** Timer seam for tests; returns a canceller. Defaults to an unref'd setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /**
   * Rehearsal seam (the port half; the store half is its own rehearsal mode). Set only by a service constructed in
   * rehearsal mode. When true, a request that is a rehearsal request of a rehearsal store needs no connected account in
   * `pre`; every other request, and every check except the account one, behaves exactly as without it. Approvals, the
   * revision CAS, the single release and the `executed` fence are unchanged.
   */
  rehearsal?: boolean;
  /** Observation only (the step trace): an authorization of this request started waiting. Throwing changes nothing. */
  onHold?: (input: { requestId: string; kind: PersonalWaitKind }) => void;
  /** Observation only: the last held authorization of this request ended (woken, rejected, aborted or expired). Throwing changes nothing. */
  onHoldEnd?: (input: { requestId: string }) => void;
}

type Hold = { type: "wake" } | { type: "reject"; code: string } | { type: "abort" } | { type: "deadline" };
interface Call { operationId: string; actionId: string; }
interface RunRecord {
  userId: string; requestId: string; assignment: PersonalRuntimeAssignment;
  calls: Map<string, Call>; executed: Set<string>;
  /** Step 3: `pre` returns `wait` instead of holding. */
  wait: boolean;
}
interface Waiter { ref: string; kind: PersonalWaitKind; settle(result: Hold): void; }
const MAX_TIMER = 2_147_483_647;

function deny(code: Code): PersonalAuthorityDecision { return { status: "deny", code }; }
function failed(code: Code): PersonalExecutionEvent { return { kind: "failed", payload: { error_code: code } } as PersonalExecutionEvent; }
function proof(operation: PersonalOperationView, phase: string): PersonalAuthorityDecision {
  return { status: "allow", proofDigest: createHash("sha256").update(JSON.stringify([operation.operationId, operation.revision, phase])).digest("hex") };
}
function defaultSchedule(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms); (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

/**
 * Parent end of the personal execution port. By default Vox never returns `wait`: during `pre` it HOLDS the promise until the
 * account is ready and (for caller_exact) the owner approves, or until reject, expiry, revoke, abort or deadline. A run registered
 * with `wait: true` (Step 3, the park path) never holds: `pre` answers `wait` (reason approval or account, with an opaque waitRef)
 * and the run parks; the decision later resumes the SAME call, and the Runtime re-runs `pre` and `post` through this port first.
 * Runtime authorize sequence for one call is pre, post (broker), post (execute-time), then execute; `post` and
 * `replay` never hold, never create approvals and never release. A hold does not survive a Vox restart.
 */
export function createPersonalParentPort(options: PersonalParentPortOptions): {
  port: PersonalExecutionPort; runs: PersonalRunRegistry; waiters: PersonalWaiters;
} {
  const { store, driver } = options;
  const clock = options.clock ?? Date.now;
  const schedule = options.schedule ?? defaultSchedule;
  const records = new Map<string, RunRecord>();
  const held = new Map<string, Set<Waiter>>();

  const runs: PersonalRunRegistry = {
    register({ userId, requestId, assignment, wait }) {
      const admissionRef = randomBytes(24).toString("base64url");
      records.set(admissionRef, { userId, requestId, assignment: { ...assignment }, calls: new Map(), executed: new Set(), wait: wait === true });
      return { admissionRef };
    },
    end(admissionRef) {
      records.delete(admissionRef);
      for (const set of held.values()) for (const waiter of [...set]) if (waiter.ref === admissionRef) waiter.settle({ type: "reject", code: "personal_run_ended" });
    },
  };
  const waiters: PersonalWaiters = {
    wake(requestId) { for (const waiter of [...(held.get(requestId) ?? [])]) waiter.settle({ type: "wake" }); },
    rejectAll(requestId, code) {
      const safe = /^[A-Za-z0-9_-]{1,128}$/.test(code) ? code : "personal_request_revoked";
      for (const waiter of [...(held.get(requestId) ?? [])]) waiter.settle({ type: "reject", code: safe });
    },
    pending(requestId) {
      const set = held.get(requestId);
      if (!set || set.size === 0) return null;
      return [...set].some((w) => w.kind === "waiting_for_approval") ? "waiting_for_approval" : "waiting_for_account";
    },
  };

  function hold(ref: string, requestId: string, kind: PersonalWaitKind, signal: AbortSignal, deadlineAt: number | null, expiresAt: number | null): Promise<Hold> {
    return new Promise<Hold>((resolve) => {
      if (signal.aborted) return resolve({ type: "abort" });
      const cancels: Array<() => void> = [];
      let done = false;
      const settle = (result: Hold) => {
        if (done) return;
        done = true;
        const set = held.get(requestId);
        set?.delete(waiter); if (set && set.size === 0) held.delete(requestId);
        if (!held.has(requestId)) { try { options.onHoldEnd?.({ requestId }); } catch { /* observation only */ } }
        signal.removeEventListener("abort", onAbort);
        for (const cancel of cancels) cancel();
        resolve(result);
      };
      const waiter: Waiter = { ref, kind, settle };
      const onAbort = () => settle({ type: "abort" });
      const arm = (target: number, result: Hold) => {
        const step = (): void => {
          if (done) return;
          const remaining = target - clock();
          if (remaining <= 0) return settle(result);
          cancels.push(schedule(step, Math.min(remaining, MAX_TIMER)));
        };
        step();
      };
      let set = held.get(requestId); if (!set) { set = new Set(); held.set(requestId, set); }
      set.add(waiter);
      try { options.onHold?.({ requestId, kind }); } catch { /* observation only */ }
      signal.addEventListener("abort", onAbort, { once: true });
      if (deadlineAt !== null) arm(deadlineAt, { type: "deadline" });
      if (!done && expiresAt !== null) arm(expiresAt, { type: "wake" });
    });
  }

  function lookup(binding: PersonalRuntimeBinding, ids: { runtimeRunId: string; executionRunId: string }): { ref: string; record: RunRecord } | null {
    const ref = (binding as { admissionRef?: unknown } | null)?.admissionRef;
    if (typeof ref !== "string") return null;
    const record = records.get(ref);
    if (!record || record.assignment.runtimeRunId !== ids.runtimeRunId || record.assignment.executionRunId !== ids.executionRunId) return null;
    return { ref, record };
  }
  function isRevoked(record: RunRecord): boolean {
    return store.readRequest(record.userId, record.requestId).revokedAt !== null;
  }
  /** pin set and current connected binding of the same generation. */
  function accountReady(record: RunRecord, actionId: PersonalActionId): boolean {
    if (options.rehearsal === true && store.isRehearsalRequest(record.userId, record.requestId)) return true;
    const provider = store.pluginCredentialProvider(record.userId, record.requestId, catalogAction(actionId).provider);
    const pin = store.readRequest(record.userId, record.requestId).accountPins.find((p) => p.provider === provider);
    if (!pin || pin.generation === null) return false;
    const account = store.accounts(record.userId).find((a) => a.provider === provider);
    return !!account && account.state === "connected" && account.generation === pin.generation;
  }
  function tuple(ctx: { callId: string }, action: PersonalAction) {
    return { callId: ctx.callId, actionId: action.actionId as PersonalActionId, arguments: action.arguments as Record<string, unknown> };
  }
  function holdOutcome(result: Hold): PersonalAuthorityDecision | null {
    switch (result.type) {
      case "wake": return null;
      case "reject": return { status: "deny", code: result.code };
      case "abort": return deny("personal_authorization_aborted");
      case "deadline": return deny("personal_deadline_exceeded");
    }
  }

  async function pre(ref: string, record: RunRecord, ctx: Parameters<PersonalExecutionPort["authorize"]>[1], action: PersonalAction): Promise<PersonalAuthorityDecision> {
    let seenApproval: string | null = null;
    for (;;) {
      if (ctx.signal.aborted) return deny("personal_authorization_aborted");
      if (ctx.deadlineAt !== null && clock() >= ctx.deadlineAt) return deny("personal_deadline_exceeded");
      if (records.get(ref) !== record) return deny("personal_run_ended");
      if (isRevoked(record)) return deny("personal_request_revoked");
      try {store.assertRunActionGrant(record.userId,record.requestId,action.actionId as PersonalActionId);}catch{return deny("personal_authority_changed");}
      if (!accountReady(record, action.actionId as PersonalActionId)) {
        const outcome = holdOutcome(await hold(ref, record.requestId, "waiting_for_account", ctx.signal, ctx.deadlineAt, null));
        if (outcome) return outcome;
        continue;
      }
      let operation: PersonalOperationView;
      try { operation = store.registerOperation(record.userId, record.requestId, record.assignment, tuple(ctx, action), clock()); }
      catch { return deny("personal_operation_conflict"); }
      record.calls.set(ctx.callId, { operationId: operation.operationId, actionId: action.actionId });
      if (operation.releasedAt !== null) return deny("personal_operation_released");
      try { store.assertOperationActive(record.userId, record.requestId, operation.operationId, record.assignment); }
      catch { return deny("personal_authority_changed"); }
      if (operation.approvalClass === "admission") return proof(operation, "pre");
      const now = clock();
      const approval = store.approvalForOperation(record.userId, record.requestId, operation.operationId);
      if (approval) {
        if (approval.state === "rejected") return deny("personal_approval_rejected");
        if (approval.state === "consumed") return deny("personal_operation_released");
        const expired = now >= approval.expiresAt;
        if (!expired && approval.state === "approved") return proof(operation, "pre");
        if (expired && approval.approvalId === seenApproval) return deny("personal_approval_expired");
        if (!expired) {
          seenApproval = approval.approvalId;
          const outcome = holdOutcome(await hold(ref, record.requestId, "waiting_for_approval", ctx.signal, ctx.deadlineAt, approval.expiresAt));
          if (outcome) return outcome;
          continue;
        }
      }
      try { seenApproval = store.createApproval(record.userId, record.requestId, operation.operationId, record.assignment, now).approvalId; }
      catch { return deny("personal_authority_changed"); }
    }
  }

  /** An opaque, non-secret identity of what a wait is for: the Runtime stores it with the parked call. Never parsed. */
  function waitRefOf(kind: "approval" | "account", record: RunRecord, callId: string, detail: string): string {
    return `${kind}-${createHash("sha256").update(JSON.stringify([kind, record.requestId, callId, detail])).digest("hex").slice(0, 40)}`;
  }

  /**
   * Step 3. Same checks and order as `pre`, but a need is an answer, not a hold. `allow` only for an approved, unexpired approval of
   * exactly this call; a rejected, consumed or expired approval is a `deny` (never a new ask: an expired grant is not silently renewed);
   * `wait` for an account that is not ready, or for a review the owner has not decided yet (created here, once, with the long pending
   * window; it is clamped to the normal validity when granted). Runs again on every resume, so every check below is re-made then.
   */
  function preWait(ref: string, record: RunRecord, ctx: Parameters<PersonalExecutionPort["authorize"]>[1], action: PersonalAction): PersonalAuthorityDecision {
    if (ctx.signal.aborted) return deny("personal_authorization_aborted");
    if (ctx.deadlineAt !== null && clock() >= ctx.deadlineAt) return deny("personal_deadline_exceeded");
    if (records.get(ref) !== record) return deny("personal_run_ended");
    if (isRevoked(record)) return deny("personal_request_revoked");
    try {store.assertRunActionGrant(record.userId,record.requestId,action.actionId as PersonalActionId);}
    catch {
      // A refusal that is only "the pinned account is disconnected or reconnected" is a wait: the resume re-pins the same principal and
      // `pre` runs again. A reconnect as another principal, or any other change of authority, stays a deny.
      let state: "wait" | "identity_changed" | "denied" = "denied";
      try { state = store.accountParkState(record.userId, record.requestId, action.actionId as PersonalActionId); } catch { state = "denied"; }
      if (state === "identity_changed") return deny("personal_account_identity_changed");
      if (state !== "wait") return deny("personal_authority_changed");
      return { status: "wait", reason: "account", waitRef: waitRefOf("account", record, ctx.callId, catalogAction(action.actionId as PersonalActionId).provider) };
    }
    if (!accountReady(record, action.actionId as PersonalActionId)) {
      return { status: "wait", reason: "account", waitRef: waitRefOf("account", record, ctx.callId, catalogAction(action.actionId as PersonalActionId).provider) };
    }
    let operation: PersonalOperationView;
    try { operation = store.registerOperation(record.userId, record.requestId, record.assignment, tuple(ctx, action), clock()); }
    catch { return deny("personal_operation_conflict"); }
    record.calls.set(ctx.callId, { operationId: operation.operationId, actionId: action.actionId });
    if (operation.releasedAt !== null) return deny("personal_operation_released");
    try { store.assertOperationActive(record.userId, record.requestId, operation.operationId, record.assignment); }
    catch { return deny("personal_authority_changed"); }
    if (operation.approvalClass === "admission") return proof(operation, "pre");
    const now = clock();
    let approval = store.approvalForOperation(record.userId, record.requestId, operation.operationId);
    if (approval === null) {
      try { store.createApproval(record.userId, record.requestId, operation.operationId, record.assignment, now, PARK_TTL_MS); }
      catch { return deny("personal_authority_changed"); }
      approval = store.approvalForOperation(record.userId, record.requestId, operation.operationId);
      if (approval === null) return deny("personal_authority_changed");
    }
    if (approval.state === "rejected") return deny("personal_approval_rejected");
    if (approval.state === "consumed") return deny("personal_operation_released");
    if (now >= approval.expiresAt) return deny("personal_approval_expired");
    if (approval.state === "approved") return proof(operation, "pre");
    return { status: "wait", reason: "approval", waitRef: waitRefOf("approval", record, ctx.callId, approval.approvalId) };
  }

  /** post and replay: re-read only. Never holds, never creates an approval, never releases. */
  function recheck(record: RunRecord, ctx: Parameters<PersonalExecutionPort["authorize"]>[1], action: PersonalAction, phase: "post" | "replay"): PersonalAuthorityDecision {
    try {store.assertRunActionGrant(record.userId,record.requestId,action.actionId as PersonalActionId);}catch{return deny("personal_authority_changed");}
    const call = record.calls.get(ctx.callId);
    if (!call || call.actionId !== action.actionId) return deny("personal_operation_unknown");
    if (isRevoked(record)) return deny("personal_request_revoked");
    let operation: PersonalOperationView;
    try { operation = store.registerOperation(record.userId, record.requestId, record.assignment, tuple(ctx, action), clock()); }
    catch { return deny("personal_operation_conflict"); }
    if (operation.operationId !== call.operationId) return deny("personal_operation_conflict");
    try { store.assertOperationActive(record.userId, record.requestId, operation.operationId, record.assignment); }
    catch { return deny("personal_authority_changed"); }
    if (operation.approvalClass === "admission") return proof(operation, phase);
    const approval = store.approvalForOperation(record.userId, record.requestId, operation.operationId);
    if (!approval) return deny("personal_authority_changed");
    if (approval.state === "rejected") return deny("personal_approval_rejected");
    if (approval.state === "consumed") return record.executed.has(operation.operationId) && operation.releasedAt !== null ? proof(operation, phase) : deny("personal_authority_changed");
    if (approval.state !== "approved") return deny("personal_authority_changed");
    return clock() < approval.expiresAt ? proof(operation, phase) : deny("personal_approval_expired");
  }

  const port: PersonalExecutionPort = {
    async bindRun(binding, context) {
      const found = lookup(binding, context);
      let live = false;
      try { live = !!found && !isRevoked(found.record); } catch { live = false; }
      if (!live) throw new Error("personal_binding_invalid");
    },
    async authorize(binding, ctx, action, phase) {
      try {
        const found = lookup(binding, ctx);
        if (!found) return deny("personal_binding_invalid");
        try { catalogAction(action.actionId); } catch { return deny("personal_action_invalid"); }
        if (phase === "pre") return found.record.wait ? preWait(found.ref, found.record, ctx, action) : await pre(found.ref, found.record, ctx, action);
        if (phase === "post" || phase === "replay") return recheck(found.record, ctx, action, phase);
        return deny("personal_authority_changed");
      } catch (error) {
        return deny(error instanceof PersonalControlError && error.status === 404 ? "personal_request_revoked" : "personal_authority_unavailable");
      }
    },
    async *execute(binding, ctx, action) {
      const found = lookup(binding, ctx);
      if (!found) { yield failed("personal_binding_invalid"); return; }
      const { record } = found;
      try {store.assertRunActionGrant(record.userId,record.requestId,action.actionId as PersonalActionId);}catch{yield failed("personal_authority_changed");return;}
      const call = record.calls.get(ctx.callId);
      if (!call || call.actionId !== action.actionId) { yield failed("personal_operation_unknown"); return; }
      if (record.executed.has(call.operationId)) { yield failed("personal_operation_already_executed"); return; }
      let approvalId: string | null = null;
      let operation: PersonalOperationView;
      try {
        if (ctx.signal.aborted) { yield failed("personal_authorization_aborted"); return; }
        operation = store.registerOperation(record.userId, record.requestId, record.assignment, tuple(ctx, action), clock());
        if (operation.operationId !== call.operationId) { yield failed("personal_operation_conflict"); return; }
        if (operation.approvalClass === "caller_exact") {
          const approval = store.approvalForOperation(record.userId, record.requestId, operation.operationId);
          if (!approval || approval.state !== "approved" || clock() >= approval.expiresAt) { yield failed("personal_authority_changed"); return; }
          approvalId = approval.approvalId;
        }
      } catch { yield failed("personal_operation_conflict"); return; }
      // Fail closed: a refused or uncertain release still burns the in-memory single-execute fence.
      record.executed.add(call.operationId);
      let authoritative;
      try {
        // A driver that arms a process intent releases inside the same transaction (store.armOperation), so the
        // port must not burn the fence first: a second release always conflicts. Such a driver re-derives the
        // approval from the store; it never trusts a value passed here.
        if (driver.releasesOperation?.(action) !== true) {
          store.releaseOperation(record.userId, record.requestId, operation.operationId, record.assignment, operation.revision, approvalId, clock());
        }
        authoritative = store.authoritativeOperation(record.userId, record.requestId, operation.operationId);
      } catch { yield failed("personal_release_refused"); return; }
      let terminal = false;
      try {
        for await (const event of driver.execute({ userId: record.userId, requestId: record.requestId, operation: authoritative, action, signal: ctx.signal })) {
          if (event.kind !== "progress") terminal = true;
          yield event;
          if (terminal) break;
        }
      } catch { /* The effect may have started: fall through to the uncertain terminal. */ }
      if (!terminal) yield { kind: "unknown_outcome", payload: { error_code: "personal_driver_failed" } } as PersonalExecutionEvent;
    },
  };
  Object.freeze(port);
  return { port, runs, waiters };
}

export const RUN_USER_EVENTS_ENVELOPE_TYPE = "personal_run_user_events";

const userRunEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status"), code: z.enum(STATUS_CODES) }).strict(),
  z.object({ kind: z.literal("stage"), code: z.enum(STAGE_CODES) }).strict(),
  z.object({ kind: z.literal("body.start"), outputId: z.string() }).strict(),
  z.object({ kind: z.literal("body.delta"), outputId: z.string(), delta: z.string() }).strict(),
  z.object({ kind: z.literal("body.reset"), outputId: z.string(), reasonCode: z.string() }).strict(),
  z.object({ kind: z.literal("body.commit"), outputId: z.string(), text: z.string(), purpose: z.literal("progress").optional() }).strict(),
  z.object({ kind: z.literal("question"), text: z.string() }).strict(),
  z.object({ kind: z.literal("terminal"), code: z.enum(TERMINAL_CODES), reasonCode: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(), modelFailureLine: z.string().max(200).optional(), resultOutputId: z.string().optional() }).strict(),
]);

/**
 * Execution worker → parent run-user-event envelope. Strict: unknown or extra fields fail the parse, and the payload
 * carries only Task 2 event JSON (no tool arguments, results or thinking text).
 */
export const personalRunUserEventsSchema = z.object({
  type: z.literal(RUN_USER_EVENTS_ENVELOPE_TYPE),
  taskId: z.string().min(1),
  runRound: z.number().int().positive(),
  events: z.array(userRunEventSchema),
}).strict();

export function parseRunUserEventsEnvelope(raw: unknown): { taskId: string; runRound: number; events: UserRunEvent[] } | null {
  const parsed = personalRunUserEventsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { taskId, runRound, events } = parsed.data;
  return { taskId, runRound, events: events as UserRunEvent[] };
}
