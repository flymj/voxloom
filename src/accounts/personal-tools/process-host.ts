import { log } from "../../observability/logger.ts";
import { agentRun } from "@aerie/agent-core";
import { isAbsolute } from "node:path";
import { types } from "node:util";
import { personalParentSupervision } from "./process-supervision.ts";
import { readBootIdentity, readProcessIdentity, type BootIdentity } from "./process-evidence.ts";
import type { PersonalControlStore, PersonalProcessEvidence } from "./control-store.ts";
import type { PreparedPersonalIsolation } from "./isolation.ts";
import type { PersonalProcessIntent } from "./model.ts";

export type PersonalProcessSnapshot = Pick<agentRun.ManagedProcessSnapshot,
  "process_id" | "run_id" | "status" | "returncode" | "stdout" | "stderr" | "started_at" | "finished_at" | "timed_out" | "truncated">;
export interface PersonalProcessSupervisor {
  start(options: { run_id: string; argv: string[]; cwd: string; environment: Record<string, string>;
    environment_mode: "replace"; timeout_sec: number; output_limit_bytes: number;
    onOutput?: (stream: "stdout" | "stderr", chunk: string) => void }): { process_id: string };
  wait(id: string, options: { run_id: string; isCancelled?: () => boolean }): Promise<PersonalProcessSnapshot>;
  terminate(id: string, runId: string): unknown;
  /** Optional OS process-group id of a started handle (the leader's pid), recorded for operator recovery. */
  processGroupId?(id: string): number | null;
}
export interface PersonalProcessRunInput {
  intent: PersonalProcessIntent;
  runId: string;
  prepared: PreparedPersonalIsolation;
  deadlineAt: number;
  signal: AbortSignal;
  outputLimitBytes?: number;
  /** Host-only synchronous-void consumer of bounded retained output, never model data or a public
   * stream. Every non-undefined return fails; Promise/thenable rejection consumption is best-effort.
   * Hostile in-process constructor/species hooks are outside that cleanup guarantee. */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}
/** Parent-private only: stdout/stderr may contain auth setup data, never a public DTO. */
export interface PersonalProcessOutcome {
  processStatus: "completed" | "failed" | "cancelled" | "timeout" | "unknown_outcome";
  cleanup: "confirmed" | "pending";
  authority: "valid" | "revoked" | "unavailable";
  externalOutcome: "unverified";
  stdout: string;
  stderr: string;
  returncode: number | null;
  truncated: boolean;
  publicError: "START_UNCONFIRMED" | "CLEANUP_PENDING" | "STREAM_OUTPUT_SATURATED" | "STREAM_CLEANUP_UNVERIFIED" | null;
}
export interface PersonalProcessHostOptions {
  store: PersonalControlStore;
  /** Explicit test-only synthetic lifecycle contract; it never qualifies production
   * supervision/readiness. Production uses the default Runtime with fixed parent
   * supervision. Never a model port or a journal-backed assembly. */
  supervisor?: PersonalProcessSupervisor;
  /**
   * Mandatory trusted composition-root gate, NOT caller data or capability diagnostics.
   * Must synchronously throw unless independent parent-death supervision, reverse
   * containment and the remaining isolation/provider prerequisites are established.
   * This module supplies no production implementation and does not enable credentials.
   */
  assertReady: () => void;
  /** Host deadline/uncertainty clock only; the store keeps its own transaction-time clock. */
  clock?: () => number;
  /** Retained-output ceiling per run (default 1 MiB). Only the DingTalk export host raises it; chat actions keep the default. */
  maxOutputBytes?: number;
}

export class PersonalProcessHostError extends Error {
  constructor(readonly code: "INVALID_INPUT" | "NOT_READY" | "CANCELLED" | "CONFLICT" | "START_DENIED") {
    super(code); this.name = "PersonalProcessHostError";
  }
}
const MAX_LIFETIME_MS = 900_000;
const MAX_OUTPUT_BYTES = 1_048_576;
const DEFAULT_OUTPUT_BYTES = 65_536;
const AUTHORITY_GRACE_MS = 250;
const INPUT_KEYS = new Set(["intent", "runId", "prepared", "deadlineAt", "signal", "outputLimitBytes", "onOutput"]);
const PREPARED_KEYS = new Set(["command", "environment", "cwd"]);
const TERMINAL = new Set(["completed", "failed", "cancelled", "timeout"]);
const ASYNC_FUNCTION_PROTOTYPE = Object.getPrototypeOf(async () => {});
type OutputObserver = NonNullable<PersonalProcessRunInput["onOutput"]>;
type WaitResult = { ok: true; snapshot: PersonalProcessSnapshot } | { ok: false };
interface OwnedProcess {
  intent: PersonalProcessIntent;
  runId: string;
  outputLimit: number;
  handle?: string;
  waiting?: Promise<WaitResult>;
  // Detached, validated wait evidence belongs ONLY to this entry's exact intent.
  // Keep it through DB failures; Runtime may evict its collected terminal record.
  closureProof?: Readonly<PersonalProcessSnapshot>;
  attempted: boolean;
  inFlight: boolean;
  stop: boolean;
  gateFailed: boolean;
  authority: PersonalProcessOutcome["authority"];
  lastSuccessfulRead: number;
  onOutput?: OutputObserver;
  // The full private outcome may survive until intent GC; the consumer must not.
  outcome?: PersonalProcessOutcome;
}
function outputObserver(entry: OwnedProcess, signal: AbortSignal): OutputObserver {
  // Capture only this owner and signal, never the caller input/argv/env. Runtime
  // delivers native child data after the start gate, already UTF-8 byte-bounded.
  return (stream, chunk) => {
    if (signal.aborted || entry.stop || !entry.inFlight) { delete entry.onOutput; return; }
    const callback = entry.onOutput;
    if (!callback) return;
    try {
      const result: unknown = callback(stream, chunk);
      if (types.isPromise(result)) {
        // Use the native method, not a caller-overridden then/catch property.
        void Promise.prototype.then.call(result, undefined, () => {});
        throw new Error();
      }
      if (result !== null && (typeof result === "object" || typeof result === "function")) {
        const then = (result as { then?: unknown }).then;
        if (typeof then === "function") {
          // Snapshot then once; assimilate off the data-event stack and consume
          // rejection without awaiting, logging or inspecting its reason.
          void Promise.resolve({ then(resolve: (value: unknown) => void, reject: (reason: unknown) => void) {
            Reflect.apply(then, result, [resolve, reject]);
          } }).catch(() => {});
          throw new Error();
        }
      }
      if (result !== undefined) throw new Error();
    } catch {
      delete entry.onOutput;
      // Only Runtime owns termination/draining. No raw consumer exception crosses
      // this boundary, and failure is never evidence that the child has closed.
      throw new Error("PERSONAL_PROCESS_OUTPUT_FAILED");
    }
  };
}
function invalid(): never { throw new PersonalProcessHostError("INVALID_INPUT"); }
function record(value: unknown, keys?: Set<string>): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || (keys && !keys.has(key))) invalid();
    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value")) invalid();
  }
}
function text(value: unknown, max: number): asserts value is string {
  if (typeof value !== "string" || value.length > max || value.includes("\0")) invalid();
}
function isSupervisorHandle(value: unknown): value is string {
  // Same bounded opaque identifier contract as the store gate, including Runtime's
  // proc_UUID handles. Never coerce an absent handle, path, object or numeric PID.
  return typeof value === "string" && value.length <= 128
    && /^[A-Za-z0-9_-]{16,128}$/.test(value) && !/^\d+$/.test(value);
}
function validate(input: PersonalProcessRunInput, now: number, maxOutput = MAX_OUTPUT_BYTES): PersonalProcessRunInput {
  // Reject malformed/deserialized shapes before readiness or any spawn callback.
  record(input, INPUT_KEYS);
  const onOutput = input.onOutput;
  if (onOutput !== undefined && (typeof onOutput !== "function" || types.isProxy(onOutput)
    || types.isAsyncFunction(onOutput) || Object.getPrototypeOf(onOutput) === ASYNC_FUNCTION_PROTOTYPE)) invalid();
  record(input.intent); // Opaqueness/ownership is checked by the store, not reconstructed here.
  text(input.runId, 256);
  if (!input.runId || /[\s\x00-\x1f\x7f]/.test(input.runId)) invalid();
  if (typeof input.deadlineAt !== "number" || !Number.isFinite(input.deadlineAt)
    || input.deadlineAt <= now || input.deadlineAt - now > MAX_LIFETIME_MS) invalid();
  if (types.isProxy(input.signal) || !(input.signal instanceof AbortSignal) || typeof input.signal.aborted !== "boolean") invalid();
  const limit = input.outputLimitBytes === undefined ? DEFAULT_OUTPUT_BYTES : input.outputLimitBytes;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxOutput) invalid();
  record(input.prepared, PREPARED_KEYS);
  const { command, environment, cwd } = input.prepared;
  if (!Array.isArray(command) || types.isProxy(command) || command.length < 1 || command.length > 512) invalid();
  let commandBytes = 0;
  const argv: string[] = [];
  for (let index = 0; index < command.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(command, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) invalid();
    const arg: unknown = descriptor.value; text(arg, MAX_OUTPUT_BYTES);
    commandBytes += Buffer.byteLength(arg); if (commandBytes > MAX_OUTPUT_BYTES) invalid();
    argv.push(arg);
  }
  if (!isAbsolute(argv[0]!)) invalid();
  text(cwd, 4096); if (!isAbsolute(cwd)) invalid();
  record(environment);
  const entries = Object.entries(environment);
  if (entries.length > 256) invalid();
  const replacement: Record<string, string> = Object.create(null);
  let environmentBytes = 0;
  for (const [key, value] of entries) {
    if (!key || /[=\0]/.test(key)) invalid();
    text(value, 65_536); environmentBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    if (environmentBytes > 65_536) invalid();
    replacement[key] = value;
  }
  // Snapshot the trusted builder's plan before invoking any host hook. Never
  // merge process.env or allow a caller hook to change argv/env/cwd under the gate.
  return { intent: input.intent, runId: input.runId, deadlineAt: input.deadlineAt, signal: input.signal,
    outputLimitBytes: limit, prepared: { command: argv, environment: replacement, cwd }, ...(onOutput ? { onOutput } : {}) };
}
function captureClosure(snapshot: PersonalProcessSnapshot, entry: OwnedProcess): Readonly<PersonalProcessSnapshot> | null {
  // Only a *resolved wait*, never get/status/onClosed, reaches this validator.
  if (!isSupervisorHandle(entry.handle)) return null;
  record(snapshot);
  // Copy only primitive proof/output fields BEFORE validation or any DB hook.
  // No argv/environment/cwd or mutable supervisor objects survive here.
  const proof: PersonalProcessSnapshot = {
    process_id: snapshot.process_id, run_id: snapshot.run_id, status: snapshot.status, returncode: snapshot.returncode,
    stdout: snapshot.stdout, stderr: snapshot.stderr, started_at: snapshot.started_at, finished_at: snapshot.finished_at,
    timed_out: snapshot.timed_out, truncated: snapshot.truncated,
  };
  if (proof.process_id === entry.handle && proof.run_id === entry.runId && TERMINAL.has(proof.status)
    && Number.isSafeInteger(proof.returncode) && typeof proof.started_at === "number" && Number.isFinite(proof.started_at)
    && proof.started_at >= 0 && typeof proof.finished_at === "number" && Number.isFinite(proof.finished_at)
    && proof.finished_at >= proof.started_at && typeof proof.timed_out === "boolean" && typeof proof.truncated === "boolean"
    && typeof proof.stdout === "string" && proof.stdout.length <= entry.outputLimit
    && Buffer.byteLength(proof.stdout) <= entry.outputLimit && typeof proof.stderr === "string"
    && proof.stderr.length <= entry.outputLimit && Buffer.byteLength(proof.stderr) <= entry.outputLimit) {
    // At most two bounded streams (2 MiB total); retained privately only until ack.
    return Object.freeze(proof);
  }
  return null;
}

/**
 * Parent-private supervision bridge, NOT a scheduler, auth protocol or public DTO.
 * runId must be the actual host-bound execution/auth-session name; prepared must
 * come from the trusted isolation builder (including reviewed auth-path env).
 * Neither is model-selectable. Outputs can contain sensitive setup data: never
 * log, journal or serialize an outcome into public responses. Even exit 0 leaves
 * externalOutcome unverified. This bridge never publishes auth success, deletes
 * credentials, releases a claim, adopts a PID or creates a replacement intent.
 * Independent user/provider claims may share a host concurrently: the store owns
 * slot serialization, each intent permits one child, and Runtime bounds capacity.
 */
export class PersonalProcessHost {
  readonly #store: PersonalControlStore;
  readonly #supervisor: PersonalProcessSupervisor;
  readonly #assertReady: () => void;
  readonly #usesRuntimeSupervision: boolean;
  readonly #clock: () => number;
  readonly #maxOutput: number;
  readonly #owned = new WeakMap<PersonalProcessIntent, OwnedProcess>();
  // Strongly retain every unresolved owner/handle, even if its caller drops the intent.
  // This is cleanup retention, not a host-wide admission barrier or work queue.
  readonly #active = new Set<OwnedProcess>();

  constructor(options: PersonalProcessHostOptions) {
    if (!options || typeof options.assertReady !== "function") throw new PersonalProcessHostError("NOT_READY");
    const supervisor = options.supervisor;
    if (supervisor === null) throw new PersonalProcessHostError("NOT_READY");
    this.#store = options.store;
    // One captured option selects both the instance and its mandatory supervision.
    // Deliberately no journal: raw setup output stays in parent-private memory.
    this.#usesRuntimeSupervision = supervisor === undefined;
    this.#supervisor = supervisor ?? new agentRun.ProcessControlService();
    this.#assertReady = options.assertReady;
    this.#clock = options.clock ?? Date.now;
    const maxOutput = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    if (!Number.isSafeInteger(maxOutput) || maxOutput < MAX_OUTPUT_BYTES || maxOutput > 64 * MAX_OUTPUT_BYTES) throw new PersonalProcessHostError("INVALID_INPUT");
    this.#maxOutput = maxOutput;
  }

  #boot: BootIdentity | null | undefined;
  #captureOsEvidence(handle: string): PersonalProcessEvidence | null {
    try {
      const pgid = this.#supervisor.processGroupId?.(handle);
      if (typeof pgid !== "number" || !Number.isSafeInteger(pgid) || pgid <= 1) return null;
      const identity = readProcessIdentity(pgid);
      // The leader must be its own group leader, else this is not the group Runtime created.
      if (!identity || identity.pgid !== pgid) return null;
      if (this.#boot === undefined) { try { this.#boot = readBootIdentity(); } catch { this.#boot = null; } }
      if (!this.#boot) return null;
      return { pgid, startFingerprint: identity.fingerprint, bootId: this.#boot.bootId, bootTimeMs: this.#boot.bootTimeMs };
    } catch { return null; }
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isFinite(now) || now < 0) invalid();
    return now;
  }

  async run(value: PersonalProcessRunInput): Promise<PersonalProcessOutcome> {
    let input: PersonalProcessRunInput;
    let now: number;
    try { now = this.#now(); input = validate(value, now, this.#maxOutput); } catch { invalid(); }
    if (this.#owned.has(input.intent)) throw new PersonalProcessHostError("CONFLICT");
    const entry: OwnedProcess = { intent: input.intent, runId: input.runId, outputLimit: input.outputLimitBytes!,
      attempted: false, inFlight: true, stop: false, gateFailed: false, authority: "valid", lastSuccessfulRead: now,
      ...(input.onOutput ? { onOutput: input.onOutput } : {}) };
    delete input.onOutput; // One revocable private reference; no hook retained by the validated plan.
    this.#owned.set(input.intent, entry); // Permanent per-instance latch, including denial/failure.
    this.#active.add(entry);
    let afterGate = false;
    let pollingEnabled = false;
    let pollingTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      delete entry.onOutput;
      entry.stop = true;
      if (afterGate) this.#terminate(entry);
    };
    // Runtime installs its poll synchronously in wait(). Even an eager injected
    // supervisor may invoke this immediately: no DB read until a later timer.
    const isCancelled = () => {
      if (input.signal.aborted) entry.stop = true;
      if (entry.stop || !pollingEnabled) return entry.stop;
      try {
        const readAt = this.#now();
        let authority: string; let readThrew = false;
        try { authority = this.#store.readClaimAuthority(entry.intent); } catch { authority = "unavailable"; readThrew = true; }
        if (authority === "allowed") entry.lastSuccessfulRead = readAt;
        else if (authority === "cancel") { entry.authority = "revoked"; entry.stop = true; }
        else if (readAt - entry.lastSuccessfulRead >= AUTHORITY_GRACE_MS || readAt < entry.lastSuccessfulRead) {
          entry.authority = "unavailable"; entry.stop = true;
          let diagnostic = { kind: "unknown", reason: "other" };
          if (!readThrew) try { diagnostic = this.#store.claimAuthorityDiagnostic(entry.intent); } catch { /* fixed fallback */ }
          log("warn", "personal-process", "authority_unavailable", { ...diagnostic, elapsed_ms: Math.max(0, readAt - entry.lastSuccessfulRead) });
        }
      } catch { entry.authority = "unavailable"; entry.stop = true; }
      return entry.stop;
    };
    try {
      // Deliberately no acknowledgement on ANY pre-start denial. Another host
      // could own a process for this opaque intent; leave armed recovery to its owner.
      if (input.signal.aborted) throw new PersonalProcessHostError("CANCELLED");
      input.signal.addEventListener("abort", abort, { once: true });
      try {
        if (types.isAsyncFunction(this.#assertReady) || types.isProxy(this.#assertReady)) throw new Error();
        const readiness: unknown = this.#assertReady();
        if (readiness !== undefined) {
          if (types.isPromise(readiness)) void (readiness as Promise<unknown>).catch(() => {});
          throw new Error();
        }
      } catch { throw new PersonalProcessHostError("NOT_READY"); }
      let osEvidence: PersonalProcessEvidence | null = null;
      try {
        this.#store.startClaimedProcess(input.intent, () => {
          if (entry.attempted || input.signal.aborted) throw new PersonalProcessHostError("START_DENIED");
          // The gate just made a successful authority decision; preparation and
          // lock acquisition must not consume its subsequent uncertainty budget.
          entry.lastSuccessfulRead = this.#now();
          const remaining = input.deadlineAt - entry.lastSuccessfulRead;
          if (entry.lastSuccessfulRead < now || !(remaining > 0) || remaining > MAX_LIFETIME_MS) throw new PersonalProcessHostError("START_DENIED");
          entry.attempted = true;
          const parentSupervision = this.#usesRuntimeSupervision ? personalParentSupervision(input.deadlineAt) : undefined;
          const started = this.#supervisor.start({
            ...(parentSupervision ? { parent_supervision: parentSupervision } : {}), run_id: input.runId, argv: input.prepared.command,
            cwd: input.prepared.cwd, environment: input.prepared.environment, environment_mode: "replace",
            // Runtime truncates to integer milliseconds: never accidentally disable its hard timer.
            timeout_sec: Math.max(1, Math.floor(remaining)) / 1000, output_limit_bytes: entry.outputLimit,
            ...(entry.onOutput ? { onOutput: outputObserver(entry, input.signal) } : {}) });
          record(started);
          const handle = started.process_id;
          if (!isSupervisorHandle(handle)) invalid();
          entry.handle = handle;
          entry.waiting = this.#wait(entry, isCancelled);
          // Best effort and never a start failure: no evidence just keeps the boot-time recovery rule.
          if (!this.#usesRuntimeSupervision) osEvidence = this.#captureOsEvidence(handle);
          return handle;
        }, undefined, () => osEvidence); // Store computes its own fresh time INSIDE the transaction, after lock acquisition.
      } catch {
        entry.gateFailed = true;
        if (!entry.attempted) throw new PersonalProcessHostError("START_DENIED");
      } finally { afterGate = true; }
      if (entry.gateFailed || input.signal.aborted) { entry.stop = true; this.#terminate(entry); }
      pollingTimer = setTimeout(() => { pollingEnabled = true; }, 0);
      const waited = entry.waiting ? await entry.waiting : { ok: false as const };
      delete entry.onOutput; // No delivery during settlement, even if acknowledgement must be retried.
      // Catch a revocation arriving after the last Runtime poll but before closure.
      isCancelled();
      return this.#settle(entry, waited);
    } finally {
      delete entry.onOutput;
      pollingEnabled = false;
      if (pollingTimer !== undefined) clearTimeout(pollingTimer);
      input.signal.removeEventListener("abort", abort);
      entry.inFlight = false;
      delete entry.waiting;
      if (!entry.attempted) this.#active.delete(entry);
    }
  }

  #wait(entry: OwnedProcess, isCancelled?: () => boolean): Promise<WaitResult> {
    if (!isSupervisorHandle(entry.handle)) return Promise.resolve({ ok: false });
    try {
      // Invoke wait NOW, not in a Promise microtask: it must be installed before
      // the start closure returns. Catch rejection now without retaining raw errors.
      return this.#supervisor.wait(entry.handle, { run_id: entry.runId, ...(isCancelled ? { isCancelled } : {}) })
        .then((snapshot): WaitResult => ({ ok: true, snapshot }), (): WaitResult => ({ ok: false }));
    } catch { return Promise.resolve({ ok: false }); }
  }

  #terminate(entry: OwnedProcess): void {
    // Positive closure retires the handle even if the DB acknowledgement is pending.
    if (entry.closureProof || entry.outcome?.cleanup === "confirmed" || !isSupervisorHandle(entry.handle)) return;
    try {
      // Consume rejected Promises/thenables without awaiting them, inspecting errors
      // or treating any termination result as closure proof. Then getters may throw.
      void Promise.resolve(this.#supervisor.terminate(entry.handle, entry.runId)).catch(() => {});
    } catch { /* Not closure proof. */ }
  }

  #pending(entry: OwnedProcess): PersonalProcessOutcome {
    this.#terminate(entry);
    try { this.#store.markClaimCleanupPending(entry.intent); } catch { /* Original durable arm still holds. */ }
    entry.outcome = { processStatus: "unknown_outcome", cleanup: "pending", authority: entry.authority,
      externalOutcome: "unverified", stdout: "", stderr: "", returncode: null, truncated: false, publicError: "CLEANUP_PENDING" };
    return { ...entry.outcome };
  }

  #settle(entry: OwnedProcess, waited: WaitResult): PersonalProcessOutcome {
    try {
      if (!waited.ok) return this.#pending(entry);
      const proof = captureClosure(waited.snapshot, entry);
      if (!proof) return this.#pending(entry);
      entry.closureProof = proof;
      return this.#acknowledge(entry);
    } catch { return this.#pending(entry); }
  }

  #acknowledge(entry: OwnedProcess): PersonalProcessOutcome {
    const proof = entry.closureProof;
    if (!proof) return this.#pending(entry);
    try {
      // The only positive-proof path. Retrying this exact intent needs no Runtime
      // cache entry, new wait or signal. Disabled-user cleanup remains allowed.
      this.#store.acknowledgeClaimClosed(entry.intent);
      entry.outcome = { processStatus: proof.status as PersonalProcessOutcome["processStatus"], cleanup: "confirmed",
        authority: entry.authority, externalOutcome: "unverified", stdout: entry.gateFailed ? "" : proof.stdout,
        stderr: entry.gateFailed ? "" : proof.stderr, returncode: proof.returncode, truncated: proof.truncated,
        publicError: entry.gateFailed ? "START_UNCONFIRMED" : null };
      delete entry.closureProof;
      this.#active.delete(entry);
      return { ...entry.outcome };
    } catch { return this.#pending(entry); }
  }

  /** Explicit owner-only recovery; never restarts, steals a lease or consults a PID. */
  async reconcile(intent: PersonalProcessIntent): Promise<PersonalProcessOutcome> {
    const entry = this.#owned.get(intent);
    if (!entry) throw new PersonalProcessHostError("INVALID_INPUT");
    if (entry.inFlight) throw new PersonalProcessHostError("CONFLICT");
    if (entry.outcome?.cleanup === "confirmed") return { ...entry.outcome };
    if (!entry.attempted) throw new PersonalProcessHostError("START_DENIED");
    entry.inFlight = true;
    try {
      if (entry.closureProof) return this.#acknowledge(entry);
      this.#terminate(entry);
      // If start threw without returning a handle, we cannot manufacture proof.
      return this.#settle(entry, entry.handle ? await this.#wait(entry) : { ok: false });
    } finally { entry.inFlight = false; }
  }
}
