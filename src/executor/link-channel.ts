/**
 * LinkChannel: a symmetric, authenticated, framed duplex RPC channel over any
 * byte transport (in-memory pair in tests, Bun unix socket in production).
 * See link-protocol.ts for the wire format and the handshake sequence.
 *
 * Contract highlights:
 * - Both sides may `register` methods and `call` / `stream` the other side.
 * - Streams are credit-based (STREAM_WINDOW events); neither side ever buffers
 *   more than the window per stream. Streams start lazily on first iteration.
 * - `abort` and `credit` travel caller -> callee only; the callee ends a call
 *   with result/error/end.
 * - Remote handler errors cross the link only as a code: the thrown Error's
 *   message if it is in the method's declared `codes`, else link_handler_failed.
 * - close()/transport loss: pending calls reject link_closed, running handler
 *   signals abort, local iterables end with an error, onClose(code) fires once.
 */
import { randomBytes } from "node:crypto";
import type { SocketHandler } from "bun";
import type { z } from "zod";
import {
  CODE_PATTERN,
  FrameDecoder,
  LINK_PROTOCOL_VERSION,
  LinkError,
  LinkProtocolError,
  METHOD_PATTERN,
  STREAM_WINDOW,
  computeNonceProof,
  encodeMessage,
  encodeMessageWithSizeError,
  isLinkErrorCode,
  verifyNonceProof,
  type LinkErrorCode,
  type LinkMessage,
} from "./link-protocol.ts";

export interface LinkTransport {
  /** May return a promise that resolves when the bytes are fully flushed. */
  write(bytes: Uint8Array): void | Promise<void>;
  close(): void;
}

type Schema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

export interface MethodContext {
  signal: AbortSignal;
  deadlineAt: number | null;
}

export interface UnaryMethodDefinition<P, R> {
  params: Schema<P>;
  result?: Schema<R>;
  stream?: undefined;
  /** Per-method error codes (snake_case, not link_*) a handler may throw as Error(message). */
  codes: readonly string[];
  handler(params: P, context: MethodContext): R | Promise<R>;
}

export interface StreamMethodDefinition<P, E> {
  params: Schema<P>;
  stream: Schema<E>;
  codes: readonly string[];
  handler(params: P, context: MethodContext): AsyncIterable<E> | Promise<AsyncIterable<E>>;
}

export interface CallOptions {
  /** Local fixed-code size refusal before any bytes are queued; ordinary callers keep protocol errors. */
  oversizeErrorCode?: string;
  deadlineAt?: number | null;
  signal?: AbortSignal;
  /** Optional caller-side validation of the remote value / events. */
  result?: z.ZodTypeAny;
  event?: z.ZodTypeAny;
}

export interface LinkChannelOptions {
  /** server = listener (sends challenge, verifies proof); client = executor. */
  side: "server" | "client";
  secret: string | Uint8Array;
  transport: LinkTransport;
  onClose?: (code: LinkErrorCode) => void;
  /** Server only: after a valid proof, return a code to refuse the session (e.g. link_busy). */
  admit?: () => LinkErrorCode | null;
  maxConcurrentIncoming?: number;
  maxPendingOutgoing?: number;
  maxQueuedWriteBytes?: number;
}

interface RegisteredMethod {
  params: Schema<unknown>;
  result: Schema<unknown> | undefined;
  stream: Schema<unknown> | undefined;
  codes: ReadonlySet<string>;
  handler: (params: unknown, context: MethodContext) => unknown;
}

interface Incoming {
  id: number;
  controller: AbortController;
  cancelTimer: (() => void) | null;
  done: boolean;
  credit: number;
  wake: (() => void) | null;
  iterator: AsyncIterator<unknown> | null;
}

interface Outgoing {
  id: number;
  kind: "call" | "stream";
  done: boolean;
  resolve: (value: unknown) => void;
  reject: (error: LinkError) => void;
  sink: StreamSink | null;
  resultSchema: z.ZodTypeAny | undefined;
  eventSchema: z.ZodTypeAny | undefined;
  cancelTimer: (() => void) | null;
  removeSignal: (() => void) | null;
}

const MAX_TIMER_MS = 2 ** 31 - 1;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;
/** Ping period of the supervised same-machine link, which never closes for silence: the ping only keeps `lastReceivedAt` fresh for diagnostics. */
export const SUPERVISED_HEARTBEAT_INTERVAL_MS = 60_000;

function armDeadline(deadlineAt: number, fire: () => void): () => void {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const arm = () => {
    if (cancelled) return;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      fire();
      return;
    }
    handle = setTimeout(arm, Math.min(remaining, MAX_TIMER_MS));
  };
  arm();
  return () => {
    cancelled = true;
    if (handle) clearTimeout(handle);
  };
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function";
}

/** Bounded consumer queue for one stream; the credit window keeps it bounded. */
class StreamSink {
  private queue: unknown[] = [];
  private terminal: LinkError | "end" | null = null;
  private waiter: (() => void) | null = null;
  private consumed = 0;

  constructor(
    private readonly onCreditDue: (n: number) => void,
    private readonly onQueueSize: (size: number) => void,
  ) {}

  /** Returns false if the queue would exceed the window (peer violation). */
  push(value: unknown): boolean {
    if (this.terminal !== null) return true;
    if (this.queue.length >= STREAM_WINDOW) return false;
    this.queue.push(value);
    this.onQueueSize(this.queue.length);
    this.wake();
    return true;
  }

  finish(): void {
    if (this.terminal === null) this.terminal = "end";
    this.wake();
  }

  fail(error: LinkError, discard: boolean): void {
    if (this.terminal === null) this.terminal = error;
    if (discard) this.queue = [];
    this.wake();
  }

  cancel(): void {
    this.terminal = "end";
    this.queue = [];
    this.wake();
  }

  get terminated(): boolean {
    return this.terminal !== null;
  }

  async next(): Promise<IteratorResult<unknown>> {
    for (;;) {
      if (this.queue.length > 0) {
        const value = this.queue.shift();
        this.consumed += 1;
        if (this.terminal === null && this.consumed >= STREAM_WINDOW / 2) {
          const n = this.consumed;
          this.consumed = 0;
          this.onCreditDue(n);
        }
        return { value, done: false };
      }
      if (this.terminal !== null) {
        const terminal = this.terminal;
        this.terminal = "end";
        if (terminal === "end") return { value: undefined, done: true };
        throw terminal;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }
}

export class LinkChannel {
  private readonly side: "server" | "client";
  private readonly secret: string | Uint8Array;
  private readonly transport: LinkTransport;
  private readonly onCloseCallback: ((code: LinkErrorCode) => void) | undefined;
  private readonly admit: (() => LinkErrorCode | null) | undefined;
  private readonly maxIncoming: number;
  private readonly maxOutgoing: number;
  private readonly maxQueuedBytes: number;

  private readonly decoder = new FrameDecoder();
  private readonly methods = new Map<string, RegisteredMethod>();
  private readonly incoming = new Map<number, Incoming>();
  private readonly outgoing = new Map<number, Outgoing>();
  private lastIncomingId = 0;
  private nextId = 0;

  private writeQueue: Uint8Array[] = [];
  private queuedBytes = 0;
  private pumping = false;
  private closingCode: LinkErrorCode | null = null;

  private isClosedFlag = false;
  private code: LinkErrorCode | null = null;
  private isReady = false;
  private session: string | null = null;
  private nonce: string | null = null;
  private clientHelloSent = false;
  private readonly readyDeferred = Promise.withResolvers<{ sessionId: string }>();
  private readonly closedDeferred = Promise.withResolvers<LinkErrorCode>();

  private stopHeartbeatFn: (() => void) | null = null;
  private onPong: ((n: number) => void) | null = null;
  private readonly statsData = { maxStreamQueue: 0 };

  constructor(options: LinkChannelOptions) {
    this.side = options.side;
    this.secret = options.secret;
    this.transport = options.transport;
    this.onCloseCallback = options.onClose;
    this.admit = options.admit;
    this.maxIncoming = options.maxConcurrentIncoming ?? 64;
    this.maxOutgoing = options.maxPendingOutgoing ?? 256;
    this.maxQueuedBytes = options.maxQueuedWriteBytes ?? 16 * 1024 * 1024;
    // Never surface these as unhandled rejections; callers observe them via await.
    this.readyDeferred.promise.catch(() => {});
    if (this.side === "server") {
      this.nonce = randomBytes(24).toString("base64url");
      this.send({ type: "challenge", nonce: this.nonce });
    }
  }

  private lastReceivedAtMs = Date.now();
  /** Wall-clock time (ms) of the last bytes received from the peer (any frame, so heartbeat pongs count). */
  get lastReceivedAt(): number {
    return this.lastReceivedAtMs;
  }

  /** Resolves when the handshake completes; rejects with the closing code if it never does. */
  get ready(): Promise<{ sessionId: string }> {
    return this.readyDeferred.promise;
  }
  get whenClosed(): Promise<LinkErrorCode> {
    return this.closedDeferred.promise;
  }
  get isClosed(): boolean {
    return this.isClosedFlag;
  }
  get closeCode(): LinkErrorCode | null {
    return this.code;
  }
  get sessionId(): string | null {
    return this.session;
  }
  get stats(): { readonly maxStreamQueue: number } {
    return this.statsData;
  }

  // ------------------------------------------------------------ registry

  register<P, E>(method: string, definition: StreamMethodDefinition<P, E>): void;
  register<P, R>(method: string, definition: UnaryMethodDefinition<P, R>): void;
  register(method: string, definition: UnaryMethodDefinition<unknown, unknown> | StreamMethodDefinition<unknown, unknown>): void {
    if (!METHOD_PATTERN.test(method)) throw new Error("invalid link method name");
    if (this.methods.has(method)) throw new Error("link method already registered");
    for (const code of definition.codes) {
      if (!CODE_PATTERN.test(code) || code.startsWith("link_")) throw new Error("invalid link method error code");
    }
    this.methods.set(method, {
      params: definition.params,
      result: "result" in definition ? definition.result : undefined,
      stream: definition.stream,
      codes: new Set(definition.codes),
      handler: definition.handler as RegisteredMethod["handler"],
    });
  }

  // -------------------------------------------------------- caller side

  call(method: string, params: unknown, options: CallOptions = {}): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const refusal = this.precheck(options);
      if (refusal) {
        reject(new LinkError(refusal));
        return;
      }
      const out = this.newOutgoing("call", options, resolve, reject, null);
      this.dispatchCall(out, method, params, options);
    });
  }

  /** Lazy: the call is sent when the iterable is iterated. Single use. */
  stream(method: string, params: unknown, options: CallOptions = {}): AsyncIterable<unknown> {
    let started = false;
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<unknown> => {
        if (started) throw new Error("link stream can be iterated once");
        started = true;
        let out: Outgoing | null = null;
        const sink = new StreamSink(
          (n) => {
            if (out && !out.done) this.trySend({ type: "credit", id: out.id, n });
          },
          (size) => {
            this.statsData.maxStreamQueue = Math.max(this.statsData.maxStreamQueue, size);
          },
        );
        const refusal = this.precheck(options);
        if (refusal) {
          sink.fail(new LinkError(refusal), true);
        } else {
          out = this.newOutgoing("stream", options, () => {}, () => {}, sink);
          this.dispatchCall(out, method, params, options);
        }
        return {
          next: () => sink.next(),
          return: async () => {
            if (out && !out.done) this.endOutgoing(out, { abortRemote: true, sinkAction: "cancel" });
            else sink.cancel();
            return { value: undefined, done: true };
          },
        };
      },
    };
  }

  private precheck(options: CallOptions): LinkErrorCode | null {
    if (this.isClosedFlag) return "link_closed";
    if (!this.isReady) return "link_not_ready";
    if (options.signal?.aborted) return "link_aborted";
    if (options.deadlineAt != null && options.deadlineAt <= Date.now()) return "link_deadline_exceeded";
    if (this.outgoing.size >= this.maxOutgoing) return "link_busy";
    return null;
  }

  private newOutgoing(
    kind: "call" | "stream",
    options: CallOptions,
    resolve: (value: unknown) => void,
    reject: (error: LinkError) => void,
    sink: StreamSink | null,
  ): Outgoing {
    const out: Outgoing = {
      id: ++this.nextId,
      kind,
      done: false,
      resolve,
      reject,
      sink,
      resultSchema: options.result,
      eventSchema: options.event,
      cancelTimer: null,
      removeSignal: null,
    };
    this.outgoing.set(out.id, out);
    if (options.deadlineAt != null) {
      out.cancelTimer = armDeadline(options.deadlineAt, () => this.endOutgoing(out, { abortRemote: true, error: "link_deadline_exceeded" }));
    }
    const signal = options.signal;
    if (signal) {
      const listener = () => this.endOutgoing(out, { abortRemote: true, error: "link_aborted" });
      signal.addEventListener("abort", listener, { once: true });
      out.removeSignal = () => signal.removeEventListener("abort", listener);
    }
    return out;
  }

  private dispatchCall(out: Outgoing, method: string, params: unknown, options: CallOptions): void {
    try {
      this.send({ type: "call", id: out.id, method, params, deadlineAt: options.deadlineAt ?? null }, options.oversizeErrorCode);
    } catch (error) {
      this.endOutgoing(out, { abortRemote: false, error: error instanceof LinkError && error.code === options.oversizeErrorCode ? error.code : "link_protocol_error" });
    }
  }

  /** Terminal local settlement of a pending call/stream. Idempotent. */
  private endOutgoing(
    out: Outgoing,
    action: { abortRemote: boolean; error?: string; discard?: boolean; sinkAction?: "cancel" | "finish" },
  ): void {
    if (out.done) return;
    out.done = true;
    out.cancelTimer?.();
    out.removeSignal?.();
    this.outgoing.delete(out.id);
    if (action.abortRemote) this.trySend({ type: "abort", id: out.id });
    if (out.kind === "call") {
      if (action.error) out.reject(new LinkError(action.error));
    } else if (out.sink) {
      if (action.error) out.sink.fail(new LinkError(action.error), action.discard ?? true);
      else if (action.sinkAction === "cancel") out.sink.cancel();
      else out.sink.finish();
    }
  }

  // ---------------------------------------------------------- heartbeat

  /**
   * Retries each probe every intervalMs; closes with `link_heartbeat_lost` after missLimit consecutive intervals without a pong.
   * `missLimit = Number.POSITIVE_INFINITY` is the supported "never close" contract (the supervised same-machine link, where a dead
   * peer is detected by the OS closing the socket): pings keep being sent, a late pong still settles the probe, only the close is off.
   */
  startHeartbeat(
    intervalMs: number,
    missLimit = Math.ceil(DEFAULT_HEARTBEAT_TIMEOUT_MS / intervalMs),
    options?: { onMissed?: (missed: number, silenceMs: number) => void },
  ): () => void {
    if (this.isClosedFlag) throw new LinkError("link_closed");
    if (!this.isReady) throw new LinkError("link_not_ready");
    this.stopHeartbeatFn?.();
    let awaiting = false;
    let missed = 0;
    let n = 0;
    this.onPong = (got) => {
      if (awaiting && got === n) {
        awaiting = false;
        missed = 0;
      }
    };
    const timer = setInterval(() => {
      if (awaiting) {
        missed += 1;
        if (missed >= missLimit) {
          this.shutdown("link_heartbeat_lost", true);
          return;
        }
        try {
          options?.onMissed?.(missed, Math.max(0, Date.now() - this.lastReceivedAtMs));
        } catch {
          // Observer failures never interrupt heartbeats.
        }
      } else {
        n += 1;
      }
      // Keep the nonce across retries so a delayed pong can still settle this probe.
      if (this.trySend({ type: "ping", n })) awaiting = true;
    }, intervalMs);
    const stop = () => {
      clearInterval(timer);
      this.onPong = null;
      if (this.stopHeartbeatFn === stop) this.stopHeartbeatFn = null;
    };
    this.stopHeartbeatFn = stop;
    return stop;
  }

  // -------------------------------------------------------------- close

  close(code: LinkErrorCode = "link_closed"): void {
    this.shutdown(code, true);
  }

  /** Transport entry point: the underlying stream ended or failed. */
  closed(): void {
    this.shutdown("link_closed", false);
  }

  private shutdown(code: LinkErrorCode, closeTransport: boolean): void {
    if (this.isClosedFlag) return;
    this.isClosedFlag = true;
    this.code = code;
    this.stopHeartbeatFn?.();
    this.writeQueue = [];
    this.queuedBytes = 0;
    for (const out of [...this.outgoing.values()]) {
      this.endOutgoing(out, { abortRemote: false, error: "link_closed" });
    }
    for (const inc of [...this.incoming.values()]) {
      this.endIncoming(inc, new LinkError("link_closed"));
    }
    if (!this.isReady) this.readyDeferred.reject(new LinkError(code));
    if (closeTransport) {
      try {
        this.transport.close();
      } catch {
        // transport already gone
      }
    }
    try {
      this.onCloseCallback?.(code);
    } catch {
      // a throwing observer must not break close
    }
    this.closedDeferred.resolve(code);
  }

  /** Server handshake refusal: tell the peer the fixed code, flush, then close. */
  private refuse(code: LinkErrorCode): void {
    this.trySend({ type: "error", id: 0, code });
    this.closingCode = code;
    if (!this.pumping && this.writeQueue.length === 0) this.shutdown(code, true);
  }

  // ------------------------------------------------------------ writing

  private send(message: LinkMessage, oversizeErrorCode?: string): void {
    const bytes = oversizeErrorCode===undefined?encodeMessage(message):encodeMessageWithSizeError(message,oversizeErrorCode);
    if (this.isClosedFlag) return;
    this.writeQueue.push(bytes);
    this.queuedBytes += bytes.length;
    if (this.queuedBytes > this.maxQueuedBytes) {
      this.shutdown("link_busy", true);
      return;
    }
    if (!this.pumping) void this.pump();
  }

  private trySend(message: LinkMessage): boolean {
    try {
      this.send(message);
      return !this.isClosedFlag;
    } catch {
      return false;
    }
  }

  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      while (this.writeQueue.length > 0 && !this.isClosedFlag) {
        const frame = this.writeQueue.shift()!;
        this.queuedBytes -= frame.length;
        const pending = this.transport.write(frame);
        if (pending) await pending;
      }
    } catch {
      this.pumping = false;
      this.shutdown("link_closed", true);
      return;
    }
    this.pumping = false;
    if (this.closingCode) this.shutdown(this.closingCode, true);
  }

  // ----------------------------------------------------------- receiving

  /** Transport entry point: bytes arrived (any chunking). */
  receive(chunk: Uint8Array): void {
    if (this.isClosedFlag || this.closingCode) return;
    this.lastReceivedAtMs = Date.now();
    try {
      this.decoder.push(chunk);
      for (;;) {
        if (this.isClosedFlag || this.closingCode) return;
        const message = this.decoder.next();
        if (!message) return;
        this.dispatch(message);
      }
    } catch {
      this.shutdown("link_protocol_error", true);
    }
  }

  private dispatch(message: LinkMessage): void {
    if (!this.isReady) {
      this.dispatchHandshake(message);
      return;
    }
    switch (message.type) {
      case "call":
        this.onCall(message);
        return;
      case "result":
      case "error":
      case "stream":
      case "end":
        this.onReply(message);
        return;
      case "credit": {
        const inc = this.incoming.get(message.id);
        if (!inc) return;
        inc.credit += message.n;
        if (inc.credit > STREAM_WINDOW) throw new LinkProtocolError();
        inc.wake?.();
        return;
      }
      case "abort": {
        const inc = this.incoming.get(message.id);
        if (inc) this.endIncoming(inc, new LinkError("link_aborted"));
        return;
      }
      case "ping":
        this.trySend({ type: "pong", n: message.n });
        return;
      case "pong":
        this.onPong?.(message.n);
        return;
      default:
        throw new LinkProtocolError();
    }
  }

  private dispatchHandshake(message: LinkMessage): void {
    if (this.side === "server") {
      if (message.type !== "hello" || this.nonce === null) throw new LinkProtocolError();
      if (!verifyNonceProof(this.secret, this.nonce, message.nonceProof)) {
        this.refuse("link_auth_failed");
        return;
      }
      const refusal = this.admit?.() ?? null;
      if (refusal) {
        this.refuse(refusal);
        return;
      }
      const sessionId = randomBytes(16).toString("hex");
      this.send({ type: "welcome", sessionId });
      this.markReady(sessionId);
      return;
    }
    if (message.type === "error" && message.id === 0) {
      this.shutdown(isLinkErrorCode(message.code) ? message.code : "link_protocol_error", true);
      return;
    }
    if (message.type === "challenge" && !this.clientHelloSent) {
      this.clientHelloSent = true;
      this.send({
        type: "hello",
        role: "executor",
        protocolVersion: LINK_PROTOCOL_VERSION,
        nonceProof: computeNonceProof(this.secret, message.nonce),
      });
      return;
    }
    if (message.type === "welcome" && this.clientHelloSent) {
      this.markReady(message.sessionId);
      return;
    }
    throw new LinkProtocolError();
  }

  private markReady(sessionId: string): void {
    this.isReady = true;
    this.session = sessionId;
    this.readyDeferred.resolve({ sessionId });
  }

  // ----------------------------------------------------- callee handling

  private onCall(message: Extract<LinkMessage, { type: "call" }>): void {
    if (message.id <= this.lastIncomingId) throw new LinkProtocolError();
    this.lastIncomingId = message.id;
    const reply = (code: string) => void this.trySend({ type: "error", id: message.id, code });
    if (this.incoming.size >= this.maxIncoming) return reply("link_busy");
    const method = this.methods.get(message.method);
    if (!method) return reply("link_method_unknown");
    if (message.deadlineAt !== null && message.deadlineAt <= Date.now()) return reply("link_deadline_exceeded");
    const parsed = method.params.safeParse(message.params);
    if (!parsed.success) return reply("link_params_invalid");

    const inc: Incoming = {
      id: message.id,
      controller: new AbortController(),
      cancelTimer: null,
      done: false,
      credit: STREAM_WINDOW,
      wake: null,
      iterator: null,
    };
    this.incoming.set(inc.id, inc);
    if (message.deadlineAt !== null) {
      inc.cancelTimer = armDeadline(message.deadlineAt, () => {
        if (inc.done) return;
        this.trySend({ type: "error", id: inc.id, code: "link_deadline_exceeded" });
        this.endIncoming(inc, new LinkError("link_deadline_exceeded"));
      });
    }
    void this.runIncoming(inc, method, parsed.data, { signal: inc.controller.signal, deadlineAt: message.deadlineAt });
  }

  private async runIncoming(inc: Incoming, method: RegisteredMethod, params: unknown, context: MethodContext): Promise<void> {
    try {
      const output = await method.handler(params, context);
      if (inc.done) return;
      if (method.stream) {
        if (!isAsyncIterable(output)) throw new Error("not iterable");
        await this.pumpStream(inc, method.stream, output);
        if (inc.done) return;
        this.send({ type: "end", id: inc.id });
      } else {
        let value = output;
        if (method.result) {
          const checked = method.result.safeParse(output);
          if (!checked.success) throw new Error("bad result");
          value = checked.data;
        }
        this.send({ type: "result", id: inc.id, value });
      }
      this.finishIncoming(inc);
    } catch (error) {
      if (inc.done) return;
      const code = error instanceof Error && method.codes.has(error.message) ? error.message : "link_handler_failed";
      this.trySend({ type: "error", id: inc.id, code });
      this.finishIncoming(inc);
    }
  }

  private async pumpStream(inc: Incoming, schema: Schema<unknown>, iterable: AsyncIterable<unknown>): Promise<void> {
    const iterator = iterable[Symbol.asyncIterator]();
    inc.iterator = iterator;
    let exhausted = false;
    try {
      for (;;) {
        while (inc.credit === 0 && !inc.done) {
          await new Promise<void>((resolve) => {
            inc.wake = resolve;
          });
        }
        inc.wake = null;
        if (inc.done) return;
        inc.credit -= 1;
        const step = await iterator.next();
        if (inc.done) return;
        if (step.done) {
          exhausted = true;
          return;
        }
        const checked = schema.safeParse(step.value);
        if (!checked.success) throw new Error("bad event");
        this.send({ type: "stream", id: inc.id, event: checked.data });
      }
    } finally {
      if (!exhausted) void Promise.resolve(iterator.return?.()).catch(() => {});
    }
  }

  private finishIncoming(inc: Incoming): void {
    inc.done = true;
    inc.cancelTimer?.();
    this.incoming.delete(inc.id);
  }

  /** Cancel a running handler (abort, deadline, close). No reply is sent here. */
  private endIncoming(inc: Incoming, reason: LinkError): void {
    if (inc.done) return;
    inc.done = true;
    inc.cancelTimer?.();
    this.incoming.delete(inc.id);
    inc.controller.abort(reason);
    inc.wake?.();
    if (inc.iterator) void Promise.resolve(inc.iterator.return?.()).catch(() => {});
  }

  // ------------------------------------------------------ reply handling

  private onReply(message: Extract<LinkMessage, { type: "result" | "error" | "stream" | "end" }>): void {
    if (message.type === "error" && message.id === 0) throw new LinkProtocolError();
    const out = this.outgoing.get(message.id);
    if (!out) return; // late reply for a call we already settled
    switch (message.type) {
      case "result": {
        if (out.kind !== "call") return this.endOutgoing(out, { abortRemote: false, error: "link_protocol_error" });
        let value = message.value;
        if (out.resultSchema) {
          const checked = out.resultSchema.safeParse(value);
          if (!checked.success) return this.endOutgoing(out, { abortRemote: false, error: "link_protocol_error" });
          value = checked.data;
        }
        this.endOutgoing(out, { abortRemote: false });
        out.resolve(value);
        return;
      }
      case "error": {
        this.endOutgoing(out, { abortRemote: false, error: message.code, discard: false });
        return;
      }
      case "stream": {
        if (out.kind !== "stream" || !out.sink) return this.endOutgoing(out, { abortRemote: true, error: "link_protocol_error" });
        let event = message.event;
        if (out.eventSchema) {
          const checked = out.eventSchema.safeParse(event);
          if (!checked.success) return this.endOutgoing(out, { abortRemote: true, error: "link_protocol_error" });
          event = checked.data;
        }
        if (!out.sink.push(event)) throw new LinkProtocolError();
        return;
      }
      case "end": {
        if (out.kind !== "stream") return this.endOutgoing(out, { abortRemote: false, error: "link_protocol_error" });
        this.endOutgoing(out, { abortRemote: false, sinkAction: "finish" });
        return;
      }
    }
  }
}

// ------------------------------------------------------ Bun socket adapter

export interface BunSocketLike {
  /** Returns the number of bytes accepted; may be fewer than data.length (or <= 0 when full). */
  write(data: Uint8Array): number;
  end(): unknown;
}

interface PendingWrite {
  bytes: Uint8Array;
  offset: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * LinkTransport over a Bun socket. Bun does not buffer the unwritten tail of a
 * partial `socket.write`, so the tail is kept here and continued from the
 * socket's `drain` event; write() resolves only when its bytes are fully
 * accepted, which gives LinkChannel's writer natural backpressure.
 */
export class BunSocketTransport implements LinkTransport {
  /** Number of writes that could not be accepted in full immediately. */
  drainWaits = 0;
  private pending: PendingWrite[] = [];
  private closing = false;
  private dead = false;

  constructor(private readonly socket: BunSocketLike) {}

  write(bytes: Uint8Array): void | Promise<void> {
    if (this.dead) throw new Error("link socket closed");
    let offset = 0;
    if (this.pending.length === 0) {
      offset = Math.max(0, this.socket.write(bytes));
      if (offset >= bytes.length) return;
    }
    this.drainWaits += 1;
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ bytes, offset, resolve, reject });
    });
  }

  /** Call from the socket `drain` handler. */
  drain(): void {
    while (this.pending.length > 0) {
      const head = this.pending[0]!;
      head.offset += Math.max(0, this.socket.write(head.bytes.subarray(head.offset)));
      if (head.offset < head.bytes.length) return;
      this.pending.shift();
      head.resolve();
    }
    if (this.closing) {
      this.closing = false;
      this.socket.end();
    }
  }

  close(): void {
    if (this.dead) return;
    if (this.pending.length > 0) this.closing = true;
    else this.socket.end();
  }

  /** Call when the socket closed or errored: fail anything still waiting. */
  lost(): void {
    this.dead = true;
    const waiting = this.pending;
    this.pending = [];
    for (const item of waiting) item.reject(new Error("link socket closed"));
  }
}

/**
 * Handlers for Bun.listen({unix}) / Bun.connect({unix}) that bind one
 * LinkChannel per socket. `create` is called on open with the transport.
 */
export function bunLinkSocketHandlers(
  create: (transport: BunSocketTransport) => LinkChannel,
): SocketHandler<undefined> {
  const bound = new WeakMap<object, { transport: BunSocketTransport; channel: LinkChannel }>();
  const lose = (socket: object) => {
    const entry = bound.get(socket);
    if (!entry) return;
    bound.delete(socket);
    entry.transport.lost();
    entry.channel.closed();
  };
  return {
    open(socket) {
      const transport = new BunSocketTransport(socket);
      bound.set(socket, { transport, channel: create(transport) });
    },
    data(socket, chunk) {
      bound.get(socket)?.channel.receive(chunk);
    },
    drain(socket) {
      bound.get(socket)?.transport.drain();
    },
    close: lose,
    end: lose,
    error: lose,
  };
}
