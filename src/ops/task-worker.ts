import { createHash, randomUUID } from "node:crypto";
import { sessionManager } from "@aerie/agent-core";
import type { inProcess } from "@aerie/agent-core";
import { BoardChannelService } from "../channels/board/adapter.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { resolveAgentRuntimeModel } from "../accounts/personal-tools/agent-run.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import type { RunLogStore } from "../runtime/run-log-store.ts";
import type { OpsTask, OpsTaskRuntimeEvent, OpsTaskScope } from "./ops-task-schema.ts";
import { OpsTaskConflictError, OpsTaskScopeError, type OpsTaskStore } from "./ops-task-store.ts";
import { OpsRunLogCapture } from "./run-log-capture.ts";
import { OpsExecutionAuthority } from "./runtime-authority.ts";
import { OpsRuntimeServices } from "./runtime-services.ts";
import { TargetConnectionResolver, type RemoteSshConnection } from "./target-credentials.ts";
import type { TaskGrant, TaskGrantAuthority } from "./task-grant.ts";

/** The only boundary the worker tests stub: the in-process Runtime RPC. */
export interface OpsRuntimeRpcResponse { status: number; payload: Record<string, unknown> }
export interface OpsTaskRuntimePort {
  dispatch(
    method: string,
    params?: Record<string, unknown>,
    options?: inProcess.InProcessDispatchOptions,
  ): OpsRuntimeRpcResponse | Promise<OpsRuntimeRpcResponse>;
}

export type OpsTaskWorkerOutcome =
  | "settled"
  | "incomplete"
  | "skipped"
  | "rejected_before_acceptance"
  | "never_offered"
  | "unconfirmed_execution"
  | "reservation_kept"
  | "error";

/** A factual report about ONE dispatch attempt. It never claims a state the
 * durable task does not hold: `taskStatus` is re-read from the store, while
 * `runId`/`sessionId` are what this attempt actually observed from Runtime —
 * a created session can be reported even when no run was ever bound. */
export interface OpsTaskWorkerReport {
  readonly taskId: string;
  readonly outcome: OpsTaskWorkerOutcome;
  readonly taskStatus: OpsTask["status"] | null;
  readonly submissionId: string | null;
  readonly runId: string | null;
  readonly sessionId: string | null;
  readonly reason: string | null;
  readonly resumed: boolean;
}

export interface OpsTaskWorkerOptions {
  registry: Registry;
  credentials: CredentialStore;
  paths: VoxLoomPaths;
  /** Trusted host identity; the same operator scope OpsAdmin and the authority use. */
  operatorId: string;
  dispatch: OpsTaskRuntimePort;
  services: OpsRuntimeServices;
  logStore: RunLogStore;
  now?: () => number;
  /** Runtime source recorded on ops events and on the dispatch reservation. */
  source?: string;
  /** Maximum concurrent dispatches; one in-flight dispatch per task regardless. */
  concurrency?: number;
  pollIntervalMs?: number;
  eventPageLimit?: number;
  /** Bounded stream budget per attempt; exhaustion reports `incomplete`. */
  maxEventTurns?: number;
  submissionTimeoutMs?: number;
  /** How long an owner cancel waits for an in-flight submission to settle before
   * the reservation is ended as an unconfirmed execution. Zero disables the wait. */
  unconfirmedSettleGraceMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  resolver?: TargetConnectionResolver;
  onError?: (error: unknown, taskId: string) => void;
}

/** Read-only grant inspection: the worker never issues, narrows or revokes. */
const NO_GRANT_AUTHORITY: TaskGrantAuthority = {
  verifyIssue: () => false, verifyManualApproval: () => false, readCurrentTask: () => false,
};
const TERMINAL_STATUSES: readonly string[] = ["completed", "failed", "cancelled", "unknown_outcome"];
const DEFAULT_SOURCE = "runtime";
const DEFAULT_CONCURRENCY = 4;
/** Runtime is in-process, so after a host restart no submission can still be
 * accepted; within one process a hung call gets this long before an owner
 * cancel ends the reservation as an unconfirmed execution. */
const DEFAULT_UNCONFIRMED_GRACE_MS = 120_000;
const DEFAULT_POLL_MS = 250;
const DEFAULT_PAGE_LIMIT = 200;
const DEFAULT_MAX_TURNS = 4_096;
const DEFAULT_SUBMISSION_TIMEOUT_MS = 30_000;
const PAGE_LIMIT = 100;
const MAX_CANCEL_FORWARDS = 3;
const RESULT_TEXT_LIMIT = 32_768;

/** Runtime public refusals that are explicitly NOT proof of permanent
 * non-acceptance. A not_found observation cannot distinguish "never admitted"
 * from "already purged", so it never settles a reservation. */
const NON_EVIDENCE_REJECTION_CODES = new Set(["not_found"]);

class OpsSubmissionTimeout extends Error {
  constructor(readonly stage: "session" | "submission") { super(`ops_submission_timeout:${stage}`); }
}
class OpsDispatchRefused extends Error {
  constructor(readonly method: string, readonly code: string, readonly detail: string) { super(`ops_dispatch_refused:${code}`); }
}
class OpsDispatchUnknown extends Error {
  constructor(readonly reason: string) { super(`ops_dispatch_unknown:${reason}`); }
}

function isTerminal(task: OpsTask): boolean { return TERMINAL_STATUSES.includes(task.status); }
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function errorCode(response: OpsRuntimeRpcResponse): string {
  const error = asRecord(response.payload?.error);
  return typeof error?.code === "string" && error.code !== "" ? error.code : "unspecified";
}
/** Runtime's success envelope is `{status:200, payload:{ok:true, result}}`. */
function resultOf(response: OpsRuntimeRpcResponse): Record<string, unknown> {
  return asRecord(response.payload?.result) ?? {};
}
function errorMessage(response: OpsRuntimeRpcResponse): string {
  const error = asRecord(response.payload?.error);
  return typeof error?.message === "string" && error.message !== "" ? error.message : `Runtime refused with ${errorCode(response)}`;
}
function requiredText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}
/** Runtime journals `occurred_at` as unix-epoch SECONDS (possibly fractional).
 * An unparseable timestamp is never replaced by the local clock. */
function epochMillis(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const millis = Math.round(value * 1000);
  return Number.isSafeInteger(millis) ? millis : null;
}
function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function currentGrant(grant: TaskGrant, taskId: string, now: number): boolean {
  return grant.taskId === taskId && grant.revokedAt === null && grant.issuedAt <= now && grant.expiresAt > now;
}
function boundedText(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  return (text === "" ? fallback : text).slice(0, RESULT_TEXT_LIMIT);
}
/** Runtime's own failure identity when present; never a synthesized reason.
 * The message is redacted BEFORE the length bound: truncating first can cut a
 * secret so its surviving prefix no longer matches and leaks into durable state. */
function payloadError(data: Record<string, unknown>, fallbackCode: string | null, redact: (text: string) => string = (text) => text): { code: string; message: string } | null {
  const code = requiredText(data.code);
  const message = requiredText(data.message) ?? requiredText(data.reason);
  if (code === null && message === null) return fallbackCode === null ? null : { code: fallbackCode, message: fallbackCode };
  const normalized = (code ?? fallbackCode ?? "runtime_error").replace(/[^A-Za-z0-9_.:@-]/gu, "_").slice(0, 128);
  return { code: normalized, message: boundedText(redact(message ?? ""), normalized) };
}

interface FollowContext {
  readonly taskId: string;
  readonly scope: OpsTaskScope;
  readonly submissionId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly capture: OpsRunLogCapture | null;
  readonly resumed: boolean;
}
interface FollowState { task: OpsTask; blocked: string | null }
interface RuntimeIdentity {
  taskId: string; scope: OpsTaskScope; source: string; runId: string; sessionId: string; eventAt: number;
}

/**
 * Bounded worker that turns an ACCEPTED board task into an actual execution.
 *
 * Ordering is the contract: the dispatch reservation is committed BEFORE any
 * Runtime call, the task context (authority + connection resolver + log
 * capture) is registered before the unbound session is created, and the run is
 * bound only with the exact reserved submission ID. Nothing is invented: a
 * timeout or a not-found observation keeps the reservation and is reported, an
 * unrecognized Runtime event is ignored, and `unknown_outcome` stays terminal
 * and non-retryable. One attempt per reservation; an interrupted dispatch is
 * recovered from durable state (resume the bound run) and never re-submitted.
 */
export class OpsTaskWorker {
  readonly #registry: Registry;
  readonly #credentials: CredentialStore;
  readonly #paths: VoxLoomPaths;
  readonly #operatorId: string;
  readonly #port: OpsTaskRuntimePort;
  readonly #services: OpsRuntimeServices;
  readonly #logStore: RunLogStore;
  readonly #resolver: TargetConnectionResolver;
  readonly #boards: BoardChannelService;
  readonly #now: () => number;
  readonly #source: string;
  readonly #concurrency: number;
  readonly #pollIntervalMs: number;
  readonly #eventPageLimit: number;
  readonly #maxEventTurns: number;
  readonly #submissionTimeoutMs: number;
  readonly #unconfirmedSettleGraceMs: number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #onError: (error: unknown, taskId: string) => void;
  readonly #inFlight = new Set<string>();
  /** Tasks whose raw `submit_run` dispatch has not settled yet. A reservation is
   * never ended as unconfirmed while one of these can still bind a real run. */
  readonly #pendingSubmissions = new Set<string>();
  readonly #registered = new Set<string>();
  readonly #pending = new Set<Promise<unknown>>();
  #stopped = false;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: OpsTaskWorkerOptions) {
    if (typeof options?.dispatch?.dispatch !== "function") throw new Error("ops task worker requires a Runtime dispatch port");
    if (!(options.services instanceof OpsRuntimeServices)) throw new Error("ops task worker requires the host runtime services facade");
    if (typeof options.logStore?.begin !== "function") throw new Error("ops task worker requires a run log store");
    if (typeof options.operatorId !== "string" || options.operatorId === "") throw new Error("ops task worker requires the host operator identity");
    this.#registry = options.registry;
    this.#credentials = options.credentials;
    this.#paths = options.paths;
    this.#operatorId = options.operatorId;
    this.#port = options.dispatch;
    this.#services = options.services;
    this.#logStore = options.logStore;
    this.#now = options.now ?? Date.now;
    this.#source = options.source ?? DEFAULT_SOURCE;
    this.#concurrency = positive(options.concurrency, DEFAULT_CONCURRENCY);
    this.#pollIntervalMs = positive(options.pollIntervalMs, DEFAULT_POLL_MS);
    this.#eventPageLimit = positive(options.eventPageLimit, DEFAULT_PAGE_LIMIT);
    this.#maxEventTurns = positive(options.maxEventTurns, DEFAULT_MAX_TURNS);
    this.#submissionTimeoutMs = positive(options.submissionTimeoutMs, DEFAULT_SUBMISSION_TIMEOUT_MS);
    const grace = options.unconfirmedSettleGraceMs;
    this.#unconfirmedSettleGraceMs = typeof grace === "number" && Number.isFinite(grace) && grace >= 0
      ? Math.trunc(grace) : DEFAULT_UNCONFIRMED_GRACE_MS;
    this.#sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds).unref?.(); }));
    this.#onError = options.onError ?? ((): void => {});
    this.#resolver = options.resolver ?? new TargetConnectionResolver({
      registry: this.#registry.executionTargets(), credentials: this.#credentials, paths: this.#paths,
    });
    this.#boards = new BoardChannelService({ registry: this.#registry, credentials: this.#credentials, now: this.#now });
  }

  /** Begin bounded polling. Idempotent; a stopped worker never restarts. */
  start(): void {
    if (this.#stopped || this.#timer !== null) return;
    this.#schedule();
  }

  /** Safe mid-flight: durable facts are already committed, the stream tail stops
   * at its next turn, in-flight attempts are awaited, and every context this
   * worker registered is released. Nothing terminal is fabricated. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) { clearTimeout(this.#timer); this.#timer = null; }
    for (;;) {
      const pending = [...this.#pending];
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
    for (const taskId of [...this.#registered]) this.#release(taskId);
  }

  /** One bounded scan + dispatch pass. Exposed for deterministic tests and for a
   * host that prefers to drive the worker itself. */
  async tick(): Promise<OpsTaskWorkerReport[]> {
    if (this.#stopped) return [];
    const queue = this.#candidates();
    const reports: OpsTaskWorkerReport[] = [];
    const workers = Array.from({ length: Math.max(1, Math.min(this.#concurrency, queue.length)) }, async () => {
      for (;;) {
        const taskId = queue.shift();
        if (taskId === undefined) return;
        reports.push(await this.dispatchTask(taskId));
      }
    });
    await Promise.all(workers);
    return reports;
  }

  /** At most one in-flight dispatch per task; a concurrent caller is told so
   * rather than queued behind a second attempt. */
  dispatchTask(taskId: string): Promise<OpsTaskWorkerReport> {
    if (this.#inFlight.has(taskId)) return Promise.resolve(this.#report(taskId, "skipped", { reason: "already_in_flight" }));
    this.#inFlight.add(taskId);
    const attempt = (async (): Promise<OpsTaskWorkerReport> => {
      try {
        return await this.#attempt(taskId);
      } catch (error) {
        this.#onError(error, taskId);
        return this.#report(taskId, "error", { reason: "internal_error", taskStatus: this.#status(taskId) });
      } finally {
        this.#inFlight.delete(taskId);
      }
    })();
    this.#pending.add(attempt);
    void attempt.then((): void => { this.#pending.delete(attempt); }, (): void => { this.#pending.delete(attempt); });
    return attempt;
  }

  inFlightTaskIds(): string[] { return [...this.#inFlight]; }
  get stopped(): boolean { return this.#stopped; }

  async #attempt(taskId: string): Promise<OpsTaskWorkerReport> {
    const tasks = this.#tasks();
    const task = tasks.get(taskId);
    if (task === null) return this.#report(taskId, "skipped", { reason: "unknown_task" });
    if (task.scope.provider !== "board" || task.scope.operatorId !== this.#operatorId) {
      return this.#report(taskId, "skipped", { reason: "foreign_task", taskStatus: task.status });
    }
    if (isTerminal(task)) return this.#report(taskId, "skipped", { reason: "terminal", taskStatus: task.status });
    // A bound run is durable proof of an earlier acceptance: resume its stream,
    // never submit a second execution for the same reservation.
    if (task.runId !== null && task.sessionId !== null && task.dispatch?.state === "bound") return await this.#resume(task);
    // A reservation without a run is an interrupted dispatch. Every failure
    // before `submit_run` settles in its own pass, so a reservation that
    // survives here means the submission was dispatched and its acceptance was
    // never observed. It is reported, never re-run; only an owner cancel ends
    // it, and then as an unknown outcome — never as a claimed cancellation.
    if (task.dispatch !== null) {
      if (task.runId === null && task.cancellationRequestedAt !== null && this.#mayEndUnconfirmed(task)) {
        return this.#endUnconfirmed(task);
      }
      return this.#report(taskId, "reservation_kept", { reason: "reserved_without_run",
        submissionId: task.dispatch.submissionId, taskStatus: task.status });
    }
    if (task.status !== "queued") return this.#report(taskId, "skipped", { reason: "not_queued", taskStatus: task.status });
    if (task.pendingActionId !== null) return this.#report(taskId, "skipped", { reason: "pending_action", taskStatus: task.status });
    if (task.cancellationRequestedAt !== null) return this.#report(taskId, "skipped", { reason: "cancellation_requested", taskStatus: task.status });
    if (task.grantId === null) return this.#report(taskId, "skipped", { reason: "grant_missing", taskStatus: task.status });
    const grant = this.#grants().getLatest(task.grantId);
    if (grant === null || !currentGrant(grant, taskId, this.#now())) {
      return this.#report(taskId, "skipped", { reason: "grant_unavailable", taskStatus: task.status });
    }

    // (b) The reservation is committed BEFORE any Runtime call. It is a
    // single-use fence: it never expires, resets or authorizes a second attempt.
    const submissionId = `ops-task:${randomUUID()}`;
    let reserved: OpsTask;
    try {
      reserved = tasks.reserveDispatch({ taskId, scope: task.scope, expectedRevision: task.revision,
        source: this.#source, submissionId });
    } catch (error) {
      if (error instanceof OpsTaskConflictError) {
        return this.#report(taskId, "skipped", { reason: "reservation_conflict", submissionId, taskStatus: this.#status(taskId) });
      }
      throw error;
    }

    // (c) Register the task context, then create the UNBOUND session and submit
    // with the per-call binding. Each task owns its own authority reader and
    // connection resolver, so no port is reachable through another task.
    const authority = new OpsExecutionAuthority({ registry: this.#registry, operatorId: this.#operatorId, now: this.#now });
    let binding: inProcess.RemoteExecutionBinding;
    try {
      binding = authority.bindingForTask(taskId);
    } catch (error) {
      this.#onError(error, taskId);
      // No Runtime call was made, so no execution can exist: settle with the
      // real reason instead of stranding the reservation forever.
      return this.#neverOffered(taskId, submissionId, "binding_unavailable",
        error instanceof Error ? error.message : "binding_unavailable");
    }
    this.#services.register({ taskId, authority, resolveConnection: this.#connectionResolver() });
    this.#registered.add(taskId);
    try {
      return await this.#submit({ reserved, grant, binding, submissionId });
    } finally {
      this.#releaseIfFinished(taskId);
    }
  }

  async #submit(input: { reserved: OpsTask; grant: TaskGrant; binding: inProcess.RemoteExecutionBinding; submissionId: string }): Promise<OpsTaskWorkerReport> {
    const { reserved, grant, binding, submissionId } = input;
    const taskId = reserved.taskId;
    const agent = this.#registry.getAgent(reserved.scope.agentId);
    if (agent === null || !agent.enabled || agent.kind !== "local") {
      // Still before any Runtime call: the reservation can never dispatch, so
      // the honest terminal is a failure carrying this reason.
      return this.#neverOffered(taskId, submissionId, "agent_unavailable",
        `agent ${reserved.scope.agentId} is not an enabled local agent`);
    }
    const mutating = grant.scope.sideEffectCeiling === "mutating";
    let sessionId: string;
    try {
      const created = await this.#awaitResponse("session", "runtime.coding.create_unbound_session",
        this.#port.dispatch("runtime.coding.create_unbound_session", {
          contract_version: sessionManager.AGENT_RUN_CODING_CONTRACT_VERSION,
          // The ops task model owns human checkpoints; Runtime's approval mode
          // has no coordinator here, so the grant ceiling is the real boundary.
          approval_mode: "full_access",
          default_model_id: resolveAgentRuntimeModel(this.#paths, agent, agent.modelId),
          requested_capabilities: mutating ? ["read", "write"] : ["read"],
          host_features: {},
        }));
      const value = requiredText(asRecord(resultOf(created).session)?.session_id);
      if (value === null) throw new OpsDispatchUnknown("session_contract_invalid");
      sessionId = value;
    } catch (error) {
      return this.#refused(taskId, submissionId, "runtime.coding.create_unbound_session", error);
    }

    const submitParams: Record<string, unknown> = {
      session_id: sessionId,
      contract_version: sessionManager.AGENT_RUN_CODING_CONTRACT_VERSION,
      message: reserved.prompt,
      model_id: resolveAgentRuntimeModel(this.#paths, agent, agent.modelId),
      client_request_id: submissionId,
      host_id: "voxloom",
      requested_mode: mutating ? "build" : "plan",
      intent_mode: "fast",
      access_mode: mutating ? "controlled_write" : "read_only",
      instructions: agent.instructions,
    };
    // The binding is the trusted per-call identity; it is never a public
    // parameter and never persisted by the worker.
    const submitted = this.#port.dispatch("runtime.coding.submit_run", submitParams, { remoteExecutionBinding: binding });
    // Track the RAW dispatch, not the timeout-bounded await: while it can still
    // resolve, a late acceptance may bind a real run, and the reservation must
    // not be ended underneath it.
    this.#pendingSubmissions.add(taskId);
    void Promise.resolve(submitted).then((): void => { this.#pendingSubmissions.delete(taskId); },
      (): void => { this.#pendingSubmissions.delete(taskId); });
    let runId: string;
    try {
      const response = await this.#awaitResponse("submission", "runtime.coding.submit_run", submitted);
      const result = resultOf(response);
      const receipt = asRecord(result.receipt);
      const run = asRecord(result.run);
      const value = requiredText(receipt?.run_id);
      if (value === null) throw new OpsDispatchUnknown("submission_contract_invalid");
      if (run !== null && (requiredText(run.run_id) !== value || requiredText(run.session_id) !== sessionId)) {
        throw new OpsDispatchUnknown("submission_identity_mismatch");
      }
      runId = value;
    } catch (error) {
      if (error instanceof OpsSubmissionTimeout) this.#lateAcceptance(reserved, submissionId, sessionId, submitted);
      return this.#refused(taskId, submissionId, "runtime.coding.submit_run", error, sessionId);
    }

    // (d) Bind exactly the run this reservation actually produced.
    const bound = this.#attachRun(reserved, submissionId, runId, sessionId);
    if (bound === null) {
      return this.#report(taskId, "reservation_kept", { reason: "run_binding_conflict", submissionId, runId,
        sessionId, taskStatus: this.#status(taskId) });
    }
    const capture = this.#openCapture(bound, runId);
    if (capture !== null) this.#services.attachRun(taskId, { runId, capture });
    return await this.#follow({ taskId, scope: bound.scope, submissionId, runId, sessionId, capture, resumed: false });
  }

  /** Resume streaming a durably bound run after an interrupted dispatch. */
  async #resume(task: OpsTask): Promise<OpsTaskWorkerReport> {
    const taskId = task.taskId;
    const runId = task.runId!;
    const sessionId = task.sessionId!;
    const submissionId = task.dispatch?.submissionId;
    if (submissionId === undefined) {
      return this.#report(taskId, "reservation_kept", { reason: "reservation_identity_missing", runId, sessionId, taskStatus: task.status });
    }
    if (!this.#services.isRegistered(taskId)) {
      const authority = new OpsExecutionAuthority({ registry: this.#registry, operatorId: this.#operatorId, now: this.#now });
      this.#services.register({ taskId, authority, resolveConnection: this.#connectionResolver() });
      this.#registered.add(taskId);
    }
    let capture = this.#services.captureFor(taskId);
    if (capture === null) capture = this.#openCapture(task, runId);
    if (capture !== null) {
      try { this.#services.attachRun(taskId, { runId, capture }); } catch (error) { this.#onError(error, taskId); }
    }
    const report = await this.#follow({ taskId, scope: task.scope, submissionId, runId, sessionId, capture, resumed: true });
    this.#releaseIfFinished(taskId);
    return report;
  }

  /** (e) Poll the durable run stream and project every recognized event. */
  async #follow(context: FollowContext): Promise<OpsTaskWorkerReport> {
    const tasks = this.#tasks();
    const initial = tasks.get(context.taskId);
    if (initial === null) {
      return this.#report(context.taskId, "incomplete", { reason: "task_missing", submissionId: context.submissionId,
        runId: context.runId, sessionId: context.sessionId, resumed: context.resumed });
    }
    const state: FollowState = { task: initial, blocked: null };
    let sequence = 0;
    let cancelForwarded = false;
    let cancelFailures = 0;
    let reason: string | null = null;
    for (let turn = 0; turn < this.#maxEventTurns; turn += 1) {
      if (this.#stopped) { reason = "worker_stopped"; break; }
      const fresh = tasks.get(context.taskId);
      if (fresh === null) { reason = "task_missing"; break; }
      state.task = fresh;
      if (isTerminal(fresh)) break;
      // (f) A cancellation intent is forwarded, never answered locally: the task
      // stays `cancelling` until Runtime's authoritative terminal arrives.
      if (fresh.cancellationRequestedAt !== null && !cancelForwarded && cancelFailures < MAX_CANCEL_FORWARDS) {
        if (await this.#forwardCancellation(context, fresh.taskId)) cancelForwarded = true;
        else cancelFailures += 1;
      }
      let response: OpsRuntimeRpcResponse;
      try {
        response = await this.#port.dispatch("runtime.coding.run_events",
          { run_id: context.runId, after_sequence: sequence, limit: this.#eventPageLimit });
      } catch (error) {
        this.#onError(error, context.taskId);
        reason = "run_events_unavailable";
        break;
      }
      if (response.status !== 200) { reason = `run_events_${errorCode(response)}`; break; }
      const page = resultOf(response);
      const events = Array.isArray(page.events) ? page.events : [];
      for (const raw of events) {
        const event = asRecord(raw);
        if (event === null) continue;
        const next = typeof event.sequence === "number" && Number.isSafeInteger(event.sequence) ? event.sequence : null;
        if (next === null || next <= sequence) continue;
        this.#projectEvent(state, context, event, next);
        sequence = next;
        if (state.blocked !== null) break;
      }
      if (state.blocked !== null) { reason = state.blocked; break; }
      if (isTerminal(state.task)) break;
      if (page.has_more !== true) await this.#sleep(this.#pollIntervalMs);
    }
    reason ??= state.blocked;
    this.#recordLogCapture(context, state.task);
    const current = tasks.get(context.taskId) ?? state.task;
    return this.#report(context.taskId, isTerminal(current) ? "settled" : "incomplete", {
      taskStatus: current.status, submissionId: context.submissionId, runId: context.runId, sessionId: context.sessionId,
      reason: isTerminal(current) ? null : reason ?? "event_budget_exhausted", resumed: context.resumed,
    });
  }

  #projectEvent(state: FollowState, context: FollowContext, event: Record<string, unknown>, sequence: number): void {
    const type = typeof event.type === "string" ? event.type : "";
    const data = asRecord(event.data) ?? {};
    const eventAt = epochMillis(event.occurred_at);
    // An event without a usable authoritative timestamp is not projected: the
    // local clock would invent execution time.
    if (eventAt === null) { state.blocked ??= "event_time_unavailable"; return; }
    const identity: RuntimeIdentity = { taskId: context.taskId, scope: context.scope, source: this.#source,
      runId: context.runId, sessionId: context.sessionId, eventAt };
    const eventId = `run-event:${context.runId}:${sequence}`;
    const evidence = this.#evidence(context);
    switch (type) {
      case "run.started":
        this.#project(state, { ...identity, eventId, kind: "running" });
        return;
      case "run.suspended": {
        if (data.outcome !== "unknown_outcome") {
          this.#project(state, { ...identity, eventId, kind: "waiting" });
          return;
        }
        // Unconfirmed remote effects are execution-terminal and stay unknown;
        // they are never retried, cancelled or failed by this worker.
        const error = payloadError(data, "runtime_unknown_outcome", (text) => this.#services.redact(text));
        this.#project(state, { ...identity, eventId, kind: "terminal", status: "unknown_outcome", evidence,
          ...(error === null ? {} : { error }) });
        return;
      }
      case "run.partial": {
        // Runtime ended the run without an accepted completion: a factual
        // failure carrying Runtime's own reason, never a claimed success.
        const error = payloadError(data, "runtime_run_partial", (text) => this.#services.redact(text))!;
        this.#project(state, { ...identity, eventId, kind: "terminal", status: "failed", evidence, error });
        return;
      }
      case "run.failed": {
        const error = payloadError(data, "runtime_run_failed", (text) => this.#services.redact(text))!;
        this.#project(state, { ...identity, eventId, kind: "terminal", status: "failed", evidence, error });
        return;
      }
      case "run.cancelled":
        this.#project(state, { ...identity, eventId, kind: "terminal", status: "cancelled", evidence });
        return;
      case "run.completed": {
        if (!this.#publishResult(state, context, identity, `run-result:${context.runId}:${sequence}`, data)) return;
        this.#project(state, { ...identity, eventId, kind: "terminal", status: "completed", evidence });
        return;
      }
      default:
        // An unrecognized Runtime event carries no lifecycle meaning here.
        return;
    }
  }

  #publishResult(state: FollowState, context: FollowContext, identity: RuntimeIdentity, eventId: string, data: Record<string, unknown>): boolean {
    const summary = typeof data.final_answer === "string" ? data.final_answer.trim() : "";
    const limitations: string[] = [];
    // Redact BEFORE the length bound: truncating first can cut a secret so its
    // surviving prefix no longer matches and leaks into the durable result/push.
    let text = this.#services.redact(summary);
    if (text.length > RESULT_TEXT_LIMIT) {
      text = text.slice(0, RESULT_TEXT_LIMIT);
      limitations.push(`Runtime final answer exceeded the ${RESULT_TEXT_LIMIT}-character task result bound and was truncated`);
    }
    const references = this.#logReferences(context);
    if (text === "" && references.length === 0) {
      // Nothing publishable: completion is NOT projected, because the store
      // requires a published result and inventing one would fake success.
      state.blocked ??= "result_missing";
      return false;
    }
    if (text === "") limitations.push("Runtime reported completion without a final answer; the durable log references are the published evidence");
    this.#project(state, { ...identity, eventId, kind: "result",
      result: { ...(text === "" ? {} : { summary: text }), quality: "unverified", limitations, references } });
    return state.blocked === null;
  }

  #project(state: FollowState, event: OpsTaskRuntimeEvent): void {
    try {
      state.task = this.#tasks().projectRuntimeEvent(event).task;
    } catch (error) {
      this.#onError(error, event.taskId);
      state.blocked ??= error instanceof OpsTaskConflictError ? "event_content_conflict"
        : error instanceof OpsTaskScopeError ? "projection_scope_rejected" : "projection_failed";
    }
  }

  /** (e) Finish the capture and record its references as a separate durable
   * fact. Capture metadata never decides execution success. */
  #recordLogCapture(context: FollowContext, task: OpsTask): void {
    const references = this.#logReferences(context);
    let state: "complete" | "partial" | "unavailable";
    if (context.capture === null) {
      // A resumed run whose sealed archive cannot be re-opened keeps the earlier
      // durable capture fact; "unavailable" would erase a real partial capture.
      if (context.resumed && task.logCapture.state !== "not_requested") return;
      state = "unavailable";
    } else {
      let status: string;
      try { status = context.capture.finish().status; }
      catch (error) { this.#onError(error, context.taskId); status = "incomplete"; }
      state = status === "complete" && references.length > 0 ? "complete" : "partial";
    }
    if (task.logCapture.state === state && digest(task.logCapture.references) === digest(references)) return;
    this.#project({ task, blocked: null }, { taskId: context.taskId, scope: context.scope, source: this.#source,
      runId: context.runId, sessionId: context.sessionId, eventAt: this.#now(),
      eventId: `ops-log:${context.submissionId}:${state}:${digest(references)}`, kind: "logs",
      capture: { state, references } });
  }

  #logReferences(context: FollowContext): OpsTask["terminalEvidence"] {
    if (context.capture === null) return [];
    return context.capture.references().map((id) => ({ scope: context.scope, kind: "log" as const, id }));
  }

  #evidence(context: FollowContext): OpsTask["terminalEvidence"] {
    const references = this.#logReferences(context);
    // A terminal always carries real evidence: captured log references, or the
    // durable host reservation identity when no remote call was logged.
    return references.length > 0 ? references
      : [{ scope: context.scope, kind: "reference" as const, id: `ops-submission:${context.submissionId}` }];
  }

  async #forwardCancellation(context: FollowContext, taskId: string): Promise<boolean> {
    try {
      const response = await this.#port.dispatch("runtime.coding.cancel_run",
        { run_id: context.runId, _runtime_request_id: `ops-cancel:${context.submissionId}` });
      if (response.status !== 200) {
        this.#onError(new OpsDispatchRefused("runtime.coding.cancel_run", errorCode(response), errorMessage(response)), taskId);
        return false;
      }
      return true;
    } catch (error) {
      this.#onError(error, taskId);
      return false;
    }
  }

  /** Ending a reservation can orphan a run that is still being accepted, so it
   * waits for the raw submission to settle. The grace bound exists because a
   * hung in-process call must not trap the operator: past it the owner's
   * explicit cancel wins, and a late acceptance is then reported as untracked. */
  #mayEndUnconfirmed(task: OpsTask): boolean {
    if (!this.#pendingSubmissions.has(task.taskId)) return true;
    const reservedAt = task.dispatch?.reservedAt ?? this.#now();
    return reservedAt + this.#unconfirmedSettleGraceMs <= this.#now();
  }

  /** Owner-elected end of a submission whose acceptance was never observed. It
   * claims no outcome: the task ends as `unknown_outcome`, the reservation fence
   * stays single-use, and no execution is asserted to have happened or not. */
  #endUnconfirmed(task: OpsTask): OpsTaskWorkerReport {
    const submissionId = task.dispatch!.submissionId;
    try {
      const settled = this.#tasks().settleUnacceptedDispatch({ taskId: task.taskId, scope: task.scope,
        expectedRevision: task.revision, source: this.#source, submissionId,
        evidence: { kind: "unconfirmed_execution", sourceEventId: `ops-unconfirmed:${submissionId}`,
          fenceId: submissionId, eventAt: this.#now(),
          references: [{ scope: task.scope, kind: "reference" as const, id: `ops-submission:${submissionId}` }] } });
      this.#pendingSubmissions.delete(task.taskId);
      return this.#report(task.taskId, "unconfirmed_execution", { taskStatus: settled.status, submissionId,
        sessionId: task.sessionId });
    } catch (error) {
      this.#onError(error, task.taskId);
      return this.#report(task.taskId, "reservation_kept", { reason: "settlement_rejected", submissionId,
        sessionId: task.sessionId, taskStatus: this.#status(task.taskId) });
    }
  }

  /** Host-local proof that `submit_run` was never dispatched: no execution can
   * exist, and the single-use reservation can never dispatch again. Recording
   * the real reason as a failure gives the operator an exit; leaving the
   * reservation open would strand the task in a state no action can leave. */
  #neverOffered(taskId: string, submissionId: string, code: string, detail: string, sessionId: string | null = null): OpsTaskWorkerReport {
    const tasks = this.#tasks();
    const task = tasks.get(taskId);
    if (task === null || task.dispatch === null || task.dispatch.submissionId !== submissionId || task.runId !== null) {
      return this.#report(taskId, "reservation_kept", { reason: "settlement_precondition_unmet", submissionId,
        sessionId, taskStatus: task?.status ?? null });
    }
    try {
      const settled = tasks.settleUnacceptedDispatch({ taskId, scope: task.scope, expectedRevision: task.revision,
        source: this.#source, submissionId, evidence: { kind: "execution_never_offered",
          sourceEventId: `ops-unoffered:${submissionId}`, fenceId: submissionId, eventAt: this.#now(),
          references: [{ scope: task.scope, kind: "reference" as const, id: `ops-submission:${submissionId}` }],
          error: { code, message: this.#services.redact(detail).slice(0, RESULT_TEXT_LIMIT) } } });
      return this.#report(taskId, "never_offered", { taskStatus: settled.status, submissionId, sessionId, reason: code });
    } catch (error) {
      this.#onError(error, taskId);
      return this.#report(taskId, "reservation_kept", { reason: "settlement_rejected", submissionId, sessionId,
        taskStatus: this.#status(taskId) });
    }
  }

  /** (g) Settle ONLY on a fact this host can prove, with the real fence
   * identity. After `submit_run` was dispatched a timeout or not-found
   * observation keeps the reservation; before it, nothing was ever offered, so
   * the reservation settles as a factual failure instead of stranding the task. */
  #refused(taskId: string, submissionId: string, method: string, error: unknown, sessionId: string | null = null): OpsTaskWorkerReport {
    const offered = method === "runtime.coding.submit_run";
    if (error instanceof OpsSubmissionTimeout) {
      const reason = `${error.stage}_timeout`;
      return offered
        ? this.#report(taskId, "reservation_kept", { reason, submissionId, sessionId, taskStatus: this.#status(taskId) })
        : this.#neverOffered(taskId, submissionId, reason, error.message, sessionId);
    }
    if (!(error instanceof OpsDispatchRefused) || NON_EVIDENCE_REJECTION_CODES.has(error.code)) {
      this.#onError(error, taskId);
      const reason = error instanceof OpsDispatchUnknown ? error.reason
        : error instanceof OpsDispatchRefused ? `${error.code}_not_evidence` : "dispatch_failed";
      return offered
        ? this.#report(taskId, "reservation_kept", { reason, submissionId, sessionId, taskStatus: this.#status(taskId) })
        : this.#neverOffered(taskId, submissionId, reason, error instanceof Error ? error.message : reason, sessionId);
    }
    const tasks = this.#tasks();
    const task = tasks.get(taskId);
    if (task === null || task.dispatch === null || task.dispatch.submissionId !== submissionId || task.runId !== null) {
      return this.#report(taskId, "reservation_kept", { reason: "settlement_precondition_unmet", submissionId,
        sessionId, taskStatus: task?.status ?? null });
    }
    try {
      const settled = tasks.settleUnacceptedDispatch({ taskId, scope: task.scope, expectedRevision: task.revision,
        source: this.#source, submissionId, evidence: { kind: "rejected_before_acceptance",
          // The reservation's submission ID is the fence: it is single-use, it is
          // the Runtime client_request_id, and it is uniquely indexed, so a
          // delayed acceptance of this submission cannot bind another run.
          sourceEventId: `ops-reject:${submissionId}`, fenceId: submissionId, eventAt: this.#now(),
          references: [{ scope: task.scope, kind: "reference", id: `ops-submission:${submissionId}` }],
          error: { code: error.code, message: this.#services.redact(error.detail).slice(0, RESULT_TEXT_LIMIT) } } });
      return this.#report(taskId, "rejected_before_acceptance", { taskStatus: settled.status, submissionId,
        sessionId, reason: `${method}:${error.code}` });
    } catch (settlementError) {
      this.#onError(settlementError, taskId);
      return this.#report(taskId, "reservation_kept", { reason: "settlement_rejected", submissionId, sessionId, taskStatus: this.#status(taskId) });
    }
  }

  /** A submission that resolves after its own timeout is still the actual run
   * for this reservation: bind it durably so the next tick resumes it instead of
   * leaving an untracked execution behind. */
  #lateAcceptance(reserved: OpsTask, submissionId: string, sessionId: string, pending: OpsRuntimeRpcResponse | Promise<OpsRuntimeRpcResponse>): void {
    void Promise.resolve(pending).then((response) => {
      if (response.status !== 200) return;
      const runId = requiredText(asRecord(resultOf(response).receipt)?.run_id);
      if (runId === null) return;
      if (this.#attachRun(reserved, submissionId, runId, sessionId) === null) {
        // The reservation was already ended — an owner-elected unknown outcome —
        // so this run can no longer be bound or tracked. Surface it loudly
        // instead of dropping the only evidence that an execution exists.
        this.#onError(new OpsDispatchUnknown("late_submission_untracked"), reserved.taskId);
        return;
      }
      this.#onError(new OpsDispatchUnknown("late_submission_bound"), reserved.taskId);
    }, (): void => {});
  }

  #attachRun(reserved: OpsTask, submissionId: string, runId: string, sessionId: string): OpsTask | null {
    const tasks = this.#tasks();
    let current: OpsTask | null = reserved;
    for (let attempt = 0; attempt < 3 && current !== null; attempt += 1) {
      if (current.runId === runId && current.sessionId === sessionId) return current;
      try {
        return tasks.attachRun({ taskId: current.taskId, scope: current.scope, expectedRevision: current.revision,
          source: this.#source, submissionId, runId, sessionId });
      } catch (error) {
        if (!(error instanceof OpsTaskConflictError)) { this.#onError(error, current.taskId); return null; }
        // A cancellation may have raced with dispatch; binding the ACTUAL run is
        // still required, so re-read the current revision and try again.
        current = tasks.get(current.taskId);
      }
    }
    return null;
  }

  #openCapture(task: OpsTask, runId: string): OpsRunLogCapture | null {
    try {
      return new OpsRunLogCapture({ store: this.#logStore, identity: {
        provider: task.scope.provider, installationId: task.scope.installationId, bindingEpoch: task.scope.bindingEpoch,
        agentId: task.scope.agentId, taskId: task.taskId, runId },
        targetIds: task.snapshot.targets.map((target) => target.targetId), now: this.#now });
    } catch (error) {
      // A capture that cannot start is reported; it never fabricates execution.
      this.#onError(error, task.taskId);
      return null;
    }
  }

  async #awaitResponse(stage: "session" | "submission", method: string, pending: OpsRuntimeRpcResponse | Promise<OpsRuntimeRpcResponse>): Promise<OpsRuntimeRpcResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout((): void => { reject(new OpsSubmissionTimeout(stage)); }, this.#submissionTimeoutMs);
      timer.unref?.();
    });
    try {
      const response = await Promise.race([Promise.resolve(pending), timeout]);
      if (response.status !== 200) throw new OpsDispatchRefused(method, errorCode(response), errorMessage(response));
      return response;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #connectionResolver(): (targetId: string, expectedConfigVersion: number) => RemoteSshConnection {
    return (targetId, expectedConfigVersion) => this.#resolver.resolveConnection(targetId, expectedConfigVersion);
  }

  #candidates(): string[] {
    const tasks = this.#tasks();
    const found: string[] = [];
    for (const board of this.#boards.listBoards()) {
      let after = 0;
      for (;;) {
        const page = tasks.listBoardForOwner(board.boardId, this.#operatorId, { after, limit: PAGE_LIMIT });
        for (const task of page.items) {
          if (isTerminal(task) || this.#inFlight.has(task.taskId)) continue;
          const dispatchable = task.status === "queued" && task.grantId !== null && task.dispatch === null &&
            task.runId === null && task.pendingActionId === null && task.cancellationRequestedAt === null;
          const resumable = task.runId !== null && task.dispatch?.state === "bound";
          // Reported, never re-submitted: an interrupted reservation has no
          // evidence of permanent non-acceptance.
          const interrupted = task.dispatch !== null && task.runId === null;
          if (dispatchable || resumable || interrupted) found.push(task.taskId);
        }
        if (page.nextCursor === null) break;
        after = page.nextCursor;
      }
    }
    return found;
  }

  /** A finished task's ports are released; a still-live run keeps theirs so
   * Runtime cannot lose authority, credentials or its log sink mid-execution. */
  #releaseIfFinished(taskId: string): void {
    const status = this.#status(taskId);
    if (this.#stopped || status === null || TERMINAL_STATUSES.includes(status) || this.#services.runIdFor(taskId) === null) {
      this.#release(taskId);
    }
  }

  #release(taskId: string): void {
    this.#registered.delete(taskId);
    this.#services.unregister(taskId);
  }

  #status(taskId: string): OpsTask["status"] | null { return this.#tasks().get(taskId)?.status ?? null; }
  #tasks(): OpsTaskStore { return this.#registry.opsTasks(this.#now); }
  #grants(): ReturnType<Registry["taskGrants"]> { return this.#registry.taskGrants(NO_GRANT_AUTHORITY, this.#now); }

  #report(taskId: string, outcome: OpsTaskWorkerOutcome, fields: {
    taskStatus?: OpsTask["status"] | null; submissionId?: string | null; runId?: string | null;
    sessionId?: string | null; reason?: string | null; resumed?: boolean;
  } = {}): OpsTaskWorkerReport {
    return { taskId, outcome, taskStatus: fields.taskStatus ?? null, submissionId: fields.submissionId ?? null,
      runId: fields.runId ?? null, sessionId: fields.sessionId ?? null, reason: fields.reason ?? null,
      resumed: fields.resumed ?? false };
  }

  #schedule(): void {
    if (this.#stopped || this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const pass = this.tick().then((): void => {}, (error): void => { this.#onError(error, "worker"); })
        .finally((): void => { this.#schedule(); });
      this.#pending.add(pass);
      void pass.then((): void => { this.#pending.delete(pass); }, (): void => { this.#pending.delete(pass); });
    }, this.#pollIntervalMs);
    this.#timer.unref?.();
  }
}
