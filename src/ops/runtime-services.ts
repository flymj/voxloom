import type { inProcess } from "@aerie/agent-core";
import { redactRunLogText } from "../runtime/run-log-redactor.ts";
import type { OpsRunLogCapture } from "./run-log-capture.ts";
import type { RemoteSshConnection } from "./target-credentials.ts";

type Binding = inProcess.RemoteExecutionBinding;
type AuthorityFacts = NonNullable<Awaited<ReturnType<inProcess.RemoteExecutionHostServices["resolveAuthority"]>>>;
type AuthorityResult = ReturnType<inProcess.RemoteExecutionHostServices["resolveAuthority"]>;
type LogPort = inProcess.RemoteExecutionBackendServices["log"];
type CallIdentity = Parameters<LogPort["open"]>[0];
type LogWriter = Awaited<ReturnType<LogPort["open"]>>;

export type OpsRuntimeServicesErrorCode =
  | "task_context_unavailable"
  | "run_context_unavailable"
  | "run_log_unavailable"
  | "target_not_admitted"
  | "task_context_conflict"
  | "run_binding_conflict";

/** Fixed codes only: a message never carries a target, task, run or credential value. */
export class OpsRuntimeServicesError extends Error {
  override name = "OpsRuntimeServicesError";
  constructor(readonly code: OpsRuntimeServicesErrorCode) {
    super(`ops_runtime_services:${code}`);
  }
}

/** Per-task ports the host lends to Runtime for ONE dispatched board task.
 * The authority and the connection resolver are task-scoped readers; the log
 * capture is bound only once the authoritative run ID is known, because the
 * protected archive is keyed by that run and a run ID is never invented. */
export interface OpsTaskRuntimeContext {
  readonly taskId: string;
  readonly authority: inProcess.RemoteExecutionHostServices;
  readonly resolveConnection: (targetId: string, expectedConfigVersion: number) => RemoteSshConnection;
}

export interface OpsTaskRunAttachment {
  readonly runId: string;
  readonly capture: OpsRunLogCapture;
}

export interface OpsRuntimeServicesOptions {
  /** Configured secret VALUES. redact() is global and never task-scoped. */
  knownSecrets?: () => readonly string[];
}

/** Runtime accepts a synchronous or a promise-returning log port; this host
 * opens its protected archive synchronously, and says so in its own type. */
export interface OpsRunLogPort {
  open(identity: CallIdentity, logRef: string): LogWriter;
}

interface Registration {
  readonly context: OpsTaskRuntimeContext;
  run: OpsTaskRunAttachment | null;
}

/**
 * ONE host-level facade registered as both Runtime host options
 * (`remoteExecution` and `remoteExecutionBackend`) at RuntimeHost startup.
 *
 * It owns no authority, credential or log logic of its own: it keeps a live
 * registry of active task contexts keyed by task ID and routes each Runtime
 * call to the ports registered for the identity Runtime presented.
 * `resolveAuthority`/`resolveConnection` route by `binding.task_id`;
 * `log.open` routes by the run identity. An unknown or already-unregistered
 * (finished) task yields `null` for authority and a fixed-code error for the
 * data plane; the facade NEVER falls back to another task's ports, because a
 * cross-routed credential or log archive would leak one task's execution into
 * another's evidence.
 */
export class OpsRuntimeServices
  implements inProcess.RemoteExecutionHostServices, inProcess.RemoteExecutionBackendServices {
  readonly #contexts = new Map<string, Registration>();
  readonly #runs = new Map<string, string>();
  readonly #secrets: () => readonly string[];
  /** Runtime's log port; a plain object so the backend receives a stable sink. */
  readonly log: OpsRunLogPort;

  constructor(options: OpsRuntimeServicesOptions = {}) {
    this.#secrets = options.knownSecrets ?? ((): readonly string[] => []);
    this.log = { open: (identity: CallIdentity, logRef: string): LogWriter => this.#openLog(identity, logRef) };
  }

  /** Explicit registration; a task ID is registered at most once at a time. */
  register(context: OpsTaskRuntimeContext): void {
    if (typeof context?.taskId !== "string" || context.taskId === "") throw new OpsRuntimeServicesError("task_context_unavailable");
    if (typeof context.authority?.resolveAuthority !== "function") throw new OpsRuntimeServicesError("task_context_unavailable");
    if (typeof context.resolveConnection !== "function") throw new OpsRuntimeServicesError("task_context_unavailable");
    if (this.#contexts.has(context.taskId)) throw new OpsRuntimeServicesError("task_context_conflict");
    this.#contexts.set(context.taskId, { context, run: null });
  }

  /** Bind the authoritative run and its fresh log capture. Immutable once bound. */
  attachRun(taskId: string, attachment: OpsTaskRunAttachment): void {
    const registration = this.#contexts.get(taskId);
    if (registration === undefined) throw new OpsRuntimeServicesError("task_context_unavailable");
    if (attachment.runId === "" || typeof attachment.runId !== "string") throw new OpsRuntimeServicesError("run_context_unavailable");
    if (typeof attachment.capture?.open !== "function") throw new OpsRuntimeServicesError("run_log_unavailable");
    if (registration.run !== null) {
      if (registration.run.runId === attachment.runId && registration.run.capture === attachment.capture) return;
      throw new OpsRuntimeServicesError("run_binding_conflict");
    }
    const owner = this.#runs.get(attachment.runId);
    if (owner !== undefined && owner !== taskId) throw new OpsRuntimeServicesError("run_binding_conflict");
    registration.run = attachment;
    this.#runs.set(attachment.runId, taskId);
  }

  /** Explicit unregistration. Removing a finished task never touches another
   * task's registration, run mapping or log capture. */
  unregister(taskId: string): boolean {
    const registration = this.#contexts.get(taskId);
    if (registration === undefined) return false;
    if (registration.run !== null && this.#runs.get(registration.run.runId) === taskId) this.#runs.delete(registration.run.runId);
    this.#contexts.delete(taskId);
    return true;
  }

  isRegistered(taskId: string): boolean { return this.#contexts.has(taskId); }
  activeTaskIds(): string[] { return [...this.#contexts.keys()]; }
  runIdFor(taskId: string): string | null { return this.#contexts.get(taskId)?.run?.runId ?? null; }
  captureFor(taskId: string): OpsRunLogCapture | null { return this.#contexts.get(taskId)?.run?.capture ?? null; }

  /** Read-only authority inspection. Missing/finished context => no facts. */
  resolveAuthority(binding: Binding, targetId: string): AuthorityResult {
    const registration = this.#registrationForBinding(binding);
    if (registration === null) return null;
    try {
      const facts = registration.context.authority.resolveAuthority(binding, targetId);
      // An unavailable reader confers no authority; it is never another task's.
      return isPromiseLike(facts)
        ? (facts as Promise<AuthorityFacts | null | undefined>).catch((): null => null)
        : facts ?? null;
    } catch {
      return null;
    }
  }

  /** Credential materialization for the binding's own task and admitted version. */
  resolveConnection(binding: Binding, targetId: string): RemoteSshConnection {
    const registration = this.#registrationForBinding(binding);
    if (registration === null) throw new OpsRuntimeServicesError("task_context_unavailable");
    const admitted = binding.target_versions.find((target) => target.targetId === targetId);
    if (admitted === undefined) throw new OpsRuntimeServicesError("target_not_admitted");
    // A live task_id alone is not authority: credentials are released only for a
    // binding this task's OWN independent records currently confirm. Runtime's
    // preflight still owns the canonical allow/deny verdict on these facts.
    const facts = this.resolveAuthority(binding, targetId);
    if (facts === null || isPromiseLike(facts)) throw new OpsRuntimeServicesError("task_context_unavailable");
    return registration.context.resolveConnection(targetId, admitted.configVersion);
  }

  /** Global: strips the configured secret values from any Runtime-supplied text. */
  redact(text: string): string {
    const value = typeof text === "string" ? text : String(text ?? "");
    return redactRunLogText(value, this.#secrets().filter((secret) => typeof secret === "string" && secret.length > 0));
  }

  #openLog(identity: CallIdentity, logRef: string): LogWriter {
    const runId = typeof identity?.run_id === "string" ? identity.run_id : "";
    const taskId = this.#runs.get(runId);
    const registration = taskId === undefined ? undefined : this.#contexts.get(taskId);
    if (registration === undefined) throw new OpsRuntimeServicesError("run_context_unavailable");
    if (registration.run === null) throw new OpsRuntimeServicesError("run_log_unavailable");
    // The capture re-validates run/call/attempt/target identity and sequencing.
    return registration.run.capture.open(identity, logRef);
  }

  #registrationForBinding(binding: Binding): Registration | null {
    const taskId = typeof binding?.task_id === "string" ? binding.task_id : "";
    return this.#contexts.get(taskId) ?? null;
  }
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return value !== null && typeof value === "object" && typeof (value as { then?: unknown }).then === "function";
}
