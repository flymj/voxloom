import type { inProcess } from "@aerie/agent-core";
import { RunLogStore, type CaptureEvent, type RunLogIdentity, type RunLogManifest } from "../runtime/run-log-store.ts";

type LogPort = inProcess.RemoteExecutionBackendServices["log"];
type CallIdentity = Parameters<LogPort["open"]>[0];
type LogWriter = Awaited<ReturnType<LogPort["open"]>>;
type LogRecord = Parameters<LogWriter["append"]>[0];
interface WriterState {
  identity: CallIdentity;
  lastSequence: number;
  terminal: boolean;
  stdout: TextDecoder;
  stderr: TextDecoder;
}
export interface OpsRunLogCaptureOptions {
  store: RunLogStore;
  identity: RunLogIdentity;
  targetIds: readonly string[];
  now?: () => number;
}
const kinds = new Set(["prepared", "dispatch", "spawned", "stdout", "stderr", "exit", "stop", "terminal"]);
const terminals = new Set(["completed", "failed", "cancelled", "unknown_outcome"]);
const refPattern = /^remote-exec-log:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
function failure(): never { throw new Error("ops_log_capture_failed"); }
function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Runtime log sink only: no execution, state transitions or publication rights.
 * UTF-8 streams are decoded per call/attempt/stream BEFORE the archive's streaming
 * redactor. Undecodable binary output is an explicit capture failure, not silently
 * replaced text falsely described as complete. Raw bytes never reach disk here. */
export class OpsRunLogCapture implements LogPort {
  private readonly store: RunLogStore;
  private readonly identity: RunLogIdentity;
  private readonly targets: ReadonlySet<string>;
  private readonly clock: () => number;
  private readonly writers = new Map<string, WriterState>();
  private readonly refs = new Set<string>();
  private failed = false;
  private closed = false;
  constructor(options: OpsRunLogCaptureOptions) {
    this.store = options.store;
    this.identity = structuredClone(options.identity);
    this.targets = new Set(options.targetIds);
    this.clock = options.now ?? Date.now;
    if ([...this.targets].some(id => !validId(id))) failure();
    const manifest = this.store.begin(this.identity);
    if (manifest.status !== "recording") failure();
    // begin alone may return another writer's retained manifest. A durable append
    // proves ownership/writability before callers can give this port to Runtime.
    this.store.append(this.identity, { source: "ops-host", eventId: "capture-start", stream: "event", timestamp: this.now(), content: "Run log capture started" });
  }

  open(identity: CallIdentity, logRef: string): LogWriter {
    this.ready();
    if (identity.run_id !== this.identity.runId || !this.targets.has(identity.target_id) ||
      !validId(identity.canonical_call_id) || !validId(identity.attempt_id) || !refPattern.test(logRef)) failure();
    const key = JSON.stringify([identity.canonical_call_id, identity.attempt_id]);
    if (this.writers.has(key) || this.refs.has(logRef)) failure();
    const state: WriterState = { identity: { ...identity }, lastSequence: 0, terminal: false,
      stdout: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }), stderr: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }) };
    this.writers.set(key, state);
    this.refs.add(logRef);
    return { append: record => this.append(state, record) };
  }

  recordHostEvent(event: Omit<CaptureEvent, "stream">): void {
    this.ready();
    try { this.store.append(this.identity, { ...event, stream: "event" }); }
    catch { this.captureFailure(); }
  }

  references(): string[] { return [...this.refs]; }

  finish(): RunLogManifest {
    if (this.closed) return this.store.manifest(this.identity);
    this.closed = true;
    const manifest = this.store.manifest(this.identity);
    if (manifest.status !== "recording") return manifest;
    if (this.failed || [...this.writers.values()].some(writer => !writer.terminal)) {
      return this.store.markIncomplete(this.identity, "Runtime output drain or terminal capture was not confirmed");
    }
    return this.store.finish(this.identity);
  }

  private append(state: WriterState, record: LogRecord): void {
    try {
      this.ready();
      if (state.terminal || !kinds.has(record.kind) || !Number.isSafeInteger(record.sequence) || record.sequence !== state.lastSequence + 1 ||
        (["run_id", "canonical_call_id", "attempt_id", "target_id"] as const).some(key => record[key] !== state.identity[key])) failure();
      if (record.kind === "stdout" || record.kind === "stderr") {
        if (!(record.bytes instanceof Uint8Array)) failure();
        const content = state[record.kind].decode(record.bytes, { stream: true });
        this.persist(state, record.sequence, record.kind, content);
      } else {
        if (record.bytes !== undefined || (record.reason !== undefined && (typeof record.reason !== "string" || record.reason.length > 1024)) ||
          (record.exit_code !== undefined && record.exit_code !== null && !Number.isSafeInteger(record.exit_code))) failure();
        if (record.kind === "terminal") {
          if (!terminals.has(String(record.outcome))) failure();
          for (const stream of ["stdout", "stderr"] as const) {
            const remaining = state[stream].decode();
            if (remaining) this.persist(state, record.sequence, stream, remaining);
          }
        }
        this.persist(state, record.sequence, "event", JSON.stringify({ kind: record.kind, targetId: record.target_id,
          ...(record.exit_code === undefined ? {} : { exitCode: record.exit_code }),
          ...(record.reason === undefined ? {} : { reason: record.reason }), ...(record.outcome === undefined ? {} : { outcome: record.outcome }) }));
      }
      state.lastSequence = record.sequence;
      state.terminal = record.kind === "terminal";
    } catch { this.captureFailure(); }
  }

  private persist(state: WriterState, sequence: number, stream: CaptureEvent["stream"], content: string): void {
    this.store.append(this.identity, { source: `runtime-remote:${state.identity.attempt_id}`, eventId: `${sequence}:${stream}`,
      callId: state.identity.canonical_call_id, stream, timestamp: this.now(), content });
  }
  private now(): number {
    const value = this.clock();
    if (!Number.isSafeInteger(value) || value < 0) failure();
    return value;
  }
  private ready(): void {
    if (this.closed || this.failed || this.store.manifest(this.identity).status !== "recording") failure();
  }
  private captureFailure(): never {
    this.failed = true;
    try { this.store.markIncomplete(this.identity, "Runtime log stream could not be completely captured"); } catch { /* Existing durable or in-memory failure overlay is authoritative. */ }
    return failure();
  }
}
