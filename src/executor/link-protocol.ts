/**
 * Executor link wire protocol (host-internal; not a public RPC surface).
 *
 * Framing: 4-byte big-endian body length, then a UTF-8 JSON object body.
 * The body is 1..MAX_FRAME_BYTES bytes. Every protocol violation (oversize,
 * zero length, invalid UTF-8, non-object JSON, unknown `type`, unknown keys,
 * schema failure) is a fatal channel error carrying only the fixed code
 * `link_protocol_error`; the offending payload is never echoed or logged.
 *
 * Handshake (server = console-server listener, client = executor):
 *   1. server -> client  challenge{nonce}            fresh random nonce per connection
 *   2. client -> server  hello{role:"executor", protocolVersion:2,
 *                              nonceProof: base64url(HMAC-SHA256(secret, nonce))}
 *   3. server verifies the proof with timingSafeEqual, then asks its optional
 *      `admit` hook (e.g. "one live session" -> link_busy).
 *      success: server -> client welcome{sessionId}; both sides become ready.
 *      refusal: server -> client error{id:0, code}; then the server closes.
 * The secret itself is never sent. `error` with id 0 is a connection-level
 * refusal (call ids start at 1). Before both sides are ready, only the
 * handshake messages above are legal; anything else is a violation.
 *
 * Calls: ids are unique per sending side. Direction is implied by type:
 *   caller -> callee: call, abort, credit
 *   callee -> caller: result, error, stream, end
 * Streams use a credit window of STREAM_WINDOW events: the callee may have at
 * most that many events outstanding and waits for `credit{id,n}`; the caller
 * returns credit as its consumer drains the bounded queue.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

// v2 carries request profiles through strict model config and private dispatch schemas.
export const LINK_PROTOCOL_VERSION = 2;
// A full admitted body can need six JSON bytes per UTF-16 unit; leave room for its envelope.
// Also carries one base64 skill file of up to 64 MiB (~85 MiB encoded) in a single fetch page.
export const MAX_FRAME_BYTES = 128 * 1024 * 1024;
export const STREAM_WINDOW = 64;

export const LINK_ERROR_CODES = [
  "link_closed",
  "link_protocol_error",
  "link_method_unknown",
  "link_params_invalid",
  "link_deadline_exceeded",
  "link_aborted",
  "link_handler_failed",
  "link_auth_failed",
  "link_busy",
  "link_not_ready",
  "link_heartbeat_lost",
] as const;
export type LinkErrorCode = (typeof LINK_ERROR_CODES)[number];

/** Per-method codes (declared by handlers) and link codes share this shape. */
export const CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_.]{0,127}$/;

export function isLinkErrorCode(value: string): value is LinkErrorCode {
  return (LINK_ERROR_CODES as readonly string[]).includes(value);
}

/** Error whose message is exactly its fixed code; never carries remote text. */
export class LinkError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "LinkError";
    this.code = code;
  }
}

export class LinkProtocolError extends LinkError {
  constructor() {
    super("link_protocol_error");
    this.name = "LinkProtocolError";
  }
}

const id = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const callId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const code = z.string().regex(CODE_PATTERN);
const token = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const linkMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("challenge"), nonce: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/) }).strict(),
  z
    .object({
      type: z.literal("hello"),
      role: z.literal("executor"),
      protocolVersion: z.literal(LINK_PROTOCOL_VERSION),
      nonceProof: token.optional(),
    })
    .strict(),
  z.object({ type: z.literal("welcome"), sessionId: token }).strict(),
  z
    .object({
      type: z.literal("call"),
      id: callId,
      method: z.string().regex(METHOD_PATTERN),
      params: z.unknown(),
      deadlineAt: z.number().finite().nullable(),
    })
    .strict(),
  z.object({ type: z.literal("result"), id: callId, value: z.unknown() }).strict(),
  z.object({ type: z.literal("error"), id, code }).strict(),
  z.object({ type: z.literal("stream"), id: callId, event: z.unknown() }).strict(),
  z.object({ type: z.literal("credit"), id: callId, n: z.number().int().min(1).max(STREAM_WINDOW) }).strict(),
  z.object({ type: z.literal("end"), id: callId }).strict(),
  z.object({ type: z.literal("abort"), id: callId }).strict(),
  z.object({ type: z.literal("ping"), n: id }).strict(),
  z.object({ type: z.literal("pong"), n: id }).strict(),
]);
export type LinkMessage = z.infer<typeof linkMessageSchema>;

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

/** Validate and frame one message. Throws LinkProtocolError when invalid or oversize. */
export function encodeMessage(message: LinkMessage): Uint8Array { return encodeMessageWithSizeError(message); }

/** Explicit opt-in keeps encodeMessage usable unchanged as an array callback. */
export function encodeMessageWithSizeError(message: LinkMessage, oversizeErrorCode?: string): Uint8Array {
  if (oversizeErrorCode !== undefined && (!CODE_PATTERN.test(oversizeErrorCode) || oversizeErrorCode.startsWith("link_"))) throw new LinkProtocolError();
  let body: Uint8Array;
  try {
    const checked = linkMessageSchema.parse(message);
    const json = JSON.stringify(checked);
    if (typeof json !== "string") throw new LinkProtocolError();
    body = encoder.encode(json);
  } catch {
    throw new LinkProtocolError();
  }
  if (body.length === 0) throw new LinkProtocolError();
  if (body.length > MAX_FRAME_BYTES) throw oversizeErrorCode === undefined ? new LinkProtocolError() : new LinkError(oversizeErrorCode);
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, 4);
  return out;
}

function parseBody(body: Uint8Array): LinkMessage {
  let value: unknown;
  try {
    value = JSON.parse(strictDecoder.decode(body));
  } catch {
    throw new LinkProtocolError();
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new LinkProtocolError();
  const result = linkMessageSchema.safeParse(value);
  if (!result.success) throw new LinkProtocolError();
  return result.data;
}

/**
 * Incremental frame reassembler. `push` appends bytes (copying them); `next`
 * returns the next complete message or null, throwing LinkProtocolError on a
 * violation (after which the decoder is poisoned).
 */
export class FrameDecoder {
  private buf = new Uint8Array(4096);
  private start = 0;
  private end = 0;
  private poisoned = false;

  push(chunk: Uint8Array): void {
    if (this.poisoned) return;
    const live = this.end - this.start;
    if (this.end + chunk.length > this.buf.length) {
      if (live + chunk.length <= this.buf.length) {
        this.buf.copyWithin(0, this.start, this.end);
      } else {
        const grown = new Uint8Array(Math.max(this.buf.length * 2, live + chunk.length));
        grown.set(this.buf.subarray(this.start, this.end));
        this.buf = grown;
      }
      this.start = 0;
      this.end = live;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
  }

  next(): LinkMessage | null {
    if (this.poisoned) throw new LinkProtocolError();
    if (this.end - this.start < 4) return null;
    const length = new DataView(this.buf.buffer, this.buf.byteOffset + this.start, 4).getUint32(0, false);
    if (length === 0 || length > MAX_FRAME_BYTES) return this.poison();
    if (this.end - this.start < 4 + length) return null;
    const body = this.buf.subarray(this.start + 4, this.start + 4 + length);
    try {
      const message = parseBody(body);
      this.start += 4 + length;
      if (this.start === this.end) this.start = this.end = 0;
      return message;
    } catch {
      return this.poison();
    }
  }

  private poison(): never {
    this.poisoned = true;
    this.start = this.end = 0;
    throw new LinkProtocolError();
  }
}

export function computeNonceProof(secret: string | Uint8Array, nonce: string): string {
  return createHmac("sha256", secret).update(nonce).digest("base64url");
}

export function verifyNonceProof(secret: string | Uint8Array, nonce: string, proof: string | undefined): boolean {
  const expected = Buffer.from(computeNonceProof(secret, nonce));
  const given = Buffer.from(proof ?? "");
  if (given.length !== expected.length) {
    // Still burn a comparison so timing does not depend on the claimed length.
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(expected, given);
}
