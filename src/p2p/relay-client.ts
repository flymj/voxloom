/**
 * Outbound P2P relay client and end-to-end encrypted HTTP-over-tunnel engine (C3 of Flybots design 2026-12-10-p2p-contacts.md).
 *
 * Each engine maintains an outbound WebSocket to its configured relay (working behind NAT and firewalls). Inbound `open` frames
 * perform an authenticated X25519 handshake, decrypt HTTP requests, dispatch them to the engine's existing link handlers, and
 * stream encrypted responses (including SSE and chunked blobs) back over the tunnel. Outbound `dialFetch` provides a drop-in
 * `typeof fetch` that dials any peer by `(engineId, publicKey)` with mandatory Ed25519 identity verification before any plaintext
 * leaves the caller.
 */
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { verifyPinnedCertificate, normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";
import { isEngineId, isPublicKey, type EngineIdentity } from "../groups/identity.ts";
import {
  decryptTunnelFrame, deriveTunnelKeys, encryptTunnelFrame, generateEphemeralX25519, isX25519PublicKey, newStreamId,
  normalizeRelayCertPin, normalizeRelayUrl, P2P_AUTH_WINDOW_MS, P2P_STREAM_CHUNK_BYTES, P2P_STREAM_ID_PATTERN, relayWsUrl,
  signRelayRegister, signTunnelAccept, signTunnelOpen, TUNNEL_FRAME, verifyTunnelAccept, verifyTunnelOpen,
  type EphemeralX25519, type TunnelKeys,
} from "./crypto.ts";

export interface TunnelPeer { readonly engineId: string; readonly publicKey: string }
// Passed separately from untrusted HTTP headers, only after the signed tunnel handshake.
export type P2pHttpHandler = (request: Request, peer: TunnelPeer) => Promise<Response | null>;

export interface P2pRelayClientOptions {
  identity: EngineIdentity;
  relayUrl: string;
  /** Where to connect when that differs from the address others use: the relay in this very process. */
  dialUrl?: string;
  certPin?: string;
  /** A pinned public leaf used to authenticate the actual WebSocket TLS handshake. */
  trustedLeafPem?: string;
  handler?: P2pHttpHandler;
  now?: () => number;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  heartbeatMs?: number;
  maxRequestBytes?: number;
  /** Opt-in for a private Cloud Run exercise. Never read a token from user settings. */
  privateInvoker?: { origin: string; token: () => Promise<string> };
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const BACKOFF_MS = [250, 500, 1_000, 2_000, 5_000, 10_000];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Pre-verifies a self-signed relay's TLS leaf certificate SHA-256 pin before opening a WebSocket. */
async function verifyRelayTlsPin(relayOrigin: string, certPin: string, timeoutMs: number): Promise<void> {
  const expected = normalizeCertPin(certPin);
  if (expected === null) throw new Error("invalid_relay_cert_pin");
  const parsed = new URL(relayOrigin);
  if (parsed.protocol !== "https:") return;
  const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "");
  const port = parsed.port ? Number(parsed.port) : 443;
  await new Promise<void>((resolve, reject) => {
    const socket = tls.connect({
      host: bareHost,
      port,
      rejectUnauthorized: false,
      ...(isIP(bareHost) === 0 ? { servername: bareHost } : {}),
    });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("relay_tls_timeout")); }, timeoutMs);
    const done = (error?: Error) => { clearTimeout(timer); socket.destroy(); if (error) reject(error); else resolve(); };
    socket.once("error", (err: Error) => done(err));
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate(true);
      const checked = verifyPinnedCertificate(peer?.raw, expected);
      if (!checked.ok) { done(new Error(`relay_tls_${checked.reason}`)); return; }
      done();
    });
  });
}

async function readBodyChunks(body: RequestInit["body"]): Promise<Buffer[]> {
  if (body === undefined || body === null) return [];
  if (typeof body === "string") {
    const buf = Buffer.from(body, "utf8");
    return sliceChunks(buf);
  }
  if (body instanceof Uint8Array) return sliceChunks(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
  if (body instanceof ArrayBuffer) return sliceChunks(Buffer.from(body));
  if (ArrayBuffer.isView(body)) return sliceChunks(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    const out: Buffer[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      out.push(...sliceChunks(Buffer.from(next.value)));
    }
    return out;
  }
  return sliceChunks(Buffer.from(await new Response(body as never).arrayBuffer()));
}

function sliceChunks(buf: Buffer): Buffer[] {
  if (buf.byteLength === 0) return [];
  const out: Buffer[] = [];
  for (let offset = 0; offset < buf.byteLength; offset += P2P_STREAM_CHUNK_BYTES) {
    out.push(buf.subarray(offset, Math.min(buf.byteLength, offset + P2P_STREAM_CHUNK_BYTES)));
  }
  return out;
}

interface OutboundStream {
  readonly streamId: string;
  readonly peerEngineId: string;
  readonly peerPublicKey: string;
  readonly eph: EphemeralX25519;
  keys: TunnelKeys | null;
  recvSeq: number;
  accepted: boolean;
  onAccept: (keys: TunnelKeys) => void;
  onError: (err: Error) => void;
  onResHead: ((status: number, headers: Record<string, string>) => void) | null;
  bodyController: ReadableStreamDefaultController<Uint8Array> | null;
  closed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface InboundStream {
  readonly streamId: string;
  readonly peerEngineId: string;
  readonly peerPublicKey: string;
  readonly keys: TunnelKeys;
  recvSeq: number;
  sendSeq: number;
  head: { method: string; path: string; headers: Record<string, string> } | null;
  bodyChunks: Buffer[];
  bodyBytes: number;
  abort: AbortController;
  dispatched: boolean;
  closed: boolean;
}

export class P2pRelayClient {
  readonly #identity: EngineIdentity;
  readonly #relayUrl: string;
  readonly #dialUrl: string;
  readonly #certPin: string | undefined;
  readonly #trustedLeafPem: string | undefined;
  readonly #now: () => number;
  readonly #connectTimeoutMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #heartbeatMs: number;
  readonly #maxRequestBytes: number;
  readonly #invoker: P2pRelayClientOptions["privateInvoker"];
  #handler: P2pHttpHandler | null;

  #ws: WebSocket | null = null;
  #registered = false;
  #closed = false;
  #started = false;
  #attempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #waiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  readonly #outbound = new Map<string, OutboundStream>();
  readonly #inbound = new Map<string, InboundStream>();

  constructor(options: P2pRelayClientOptions) {
    const normalized = normalizeRelayUrl(options.relayUrl);
    if (normalized === null) throw new Error("Invalid P2P relay URL.");
    this.#identity = options.identity;
    this.#relayUrl = normalized;
    this.#dialUrl = options.dialUrl ?? normalized;
    this.#certPin = normalizeRelayCertPin(options.certPin);
    this.#trustedLeafPem = options.trustedLeafPem;
    if (this.#trustedLeafPem) {
      if (!this.#certPin || !verifyPinnedCertificate(new X509Certificate(this.#trustedLeafPem).raw, this.#certPin).ok || this.#dialUrl !== normalized)
        throw new Error("invalid_trusted_relay_leaf");
    }
    this.#handler = options.handler ?? null;
    this.#now = options.now ?? Date.now;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.#maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
    this.#invoker = options.privateInvoker;
    if (this.#invoker && (normalized !== this.#invoker.origin || this.#dialUrl !== normalized ||
        !/^https:\/\/[a-z0-9.-]+\.run\.app$/.test(normalized) || this.#certPin !== undefined)) {
      throw new Error("invalid_private_invoker_origin");
    }
  }

  get relayUrl(): string { return this.#relayUrl; }
  get certPin(): string | undefined { return this.#certPin; }
  get connected(): boolean { return this.#registered && this.#ws !== null && this.#ws.readyState === WebSocket.OPEN; }

  setHandler(handler: P2pHttpHandler | null): void { this.#handler = handler; }

  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    void this.#connect();
  }

  async waitConnected(timeoutMs = this.#connectTimeoutMs): Promise<void> {
    if (this.connected) return;
    if (this.#closed) throw new Error("p2p_relay_closed");
    if (!this.#started) this.start();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters = this.#waiters.filter(w => w.timer !== timer);
        reject(new Error("p2p_relay_connect_timeout"));
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      this.#waiters.push({ resolve, reject, timer });
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#registered = false;
    if (this.#reconnectTimer !== null) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; }
    if (this.#heartbeatTimer !== null) { clearInterval(this.#heartbeatTimer); this.#heartbeatTimer = null; }
    for (const waiter of this.#waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(new Error("p2p_relay_closed")); }
    this.#failAllStreams(new Error("p2p_relay_closed"));
    if (this.#ws !== null) {
      try { this.#ws.close(1000, "client_closed"); } catch { /* closing */ }
      this.#ws = null;
    }
  }

  #send(payload: Record<string, unknown>): boolean {
    if (this.#ws === null || this.#ws.readyState !== WebSocket.OPEN) return false;
    try { this.#ws.send(JSON.stringify(payload)); return true; } catch { return false; }
  }

  async #connect(): Promise<void> {
    if (this.#closed) return;
    if (this.#certPin !== undefined) {
      try {
        await verifyRelayTlsPin(this.#relayUrl, this.#certPin, this.#connectTimeoutMs);
      } catch {
        this.#scheduleReconnect();
        return;
      }
    }
    if (this.#closed) return;
    let ws: WebSocket;
    try {
      const wsUrl = relayWsUrl(this.#dialUrl);
      // Bun accepts a `tls` option on WebSocket for self-signed certs already verified by `verifyRelayTlsPin`.
      if (this.#invoker) {
        const token = await this.#invoker.token();
        if (this.#closed) return;
        if (!token || /\s/.test(token)) throw new Error("invalid_invoker_token");
        ws = new (WebSocket as unknown as new (url: string, init: Record<string, unknown>) => WebSocket)(wsUrl, {
          headers: { "X-Serverless-Authorization": "Bearer " + token },
        });
      } else ws = this.#trustedLeafPem
        ? new (WebSocket as unknown as new (url: string, init: Record<string, unknown>) => WebSocket)(wsUrl, { tls: { rejectUnauthorized: true, ca: this.#trustedLeafPem } })
        : this.#certPin !== undefined
        ? new (WebSocket as unknown as new (url: string, init: Record<string, unknown>) => WebSocket)(wsUrl, { tls: { rejectUnauthorized: false } })
        : new WebSocket(wsUrl);
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    ws.addEventListener("message", event => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8");
      this.#onMessage(ws, raw);
    });
    ws.addEventListener("close", () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#registered = false;
      if (this.#heartbeatTimer !== null) { clearInterval(this.#heartbeatTimer); this.#heartbeatTimer = null; }
      this.#failAllStreams(new Error("p2p_relay_disconnected"));
      this.#scheduleReconnect();
    });
    ws.addEventListener("error", () => {
      /* `close` always follows and triggers reconnect */
    });
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer !== null) return;
    const delay = BACKOFF_MS[Math.min(this.#attempt, BACKOFF_MS.length - 1)]!;
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#connect();
    }, delay);
    (this.#reconnectTimer as { unref?: () => void }).unref?.();
  }

  #failAllStreams(error: Error): void {
    for (const stream of this.#outbound.values()) this.#failOutbound(stream, error);
    this.#outbound.clear();
    for (const stream of this.#inbound.values()) {
      stream.closed = true;
      stream.abort.abort();
    }
    this.#inbound.clear();
  }

  #failOutbound(stream: OutboundStream, error: Error): void {
    if (stream.closed) return;
    stream.closed = true;
    if (stream.timer !== null) { clearTimeout(stream.timer); stream.timer = null; }
    this.#outbound.delete(stream.streamId);
    if (!stream.accepted) {
      stream.onError(error);
    } else if (stream.onResHead !== null) {
      stream.onResHead = null;
      stream.onError(error);
    } else if (stream.bodyController !== null) {
      try { stream.bodyController.error(error); } catch { /* already closed */ }
      stream.bodyController = null;
    }
  }

  readonly #directory = new Map<string, (value: Record<string, unknown>) => void>();

  async friend(action: "get" | "host" | "lookup" | "rotate", code?: string, connectMs?: number): Promise<Record<string, unknown>> {
    await this.waitConnected(connectMs);
    const id = newStreamId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#directory.delete(id); reject(new Error("directory_timeout")); }, 5000);
      const finish = (msg: Record<string, unknown>) => {
        clearTimeout(timer);
        this.#directory.delete(id);
        if (msg.error) reject(new Error("directory_unavailable"));
        else resolve(msg);
      };
      this.#directory.set(id, finish);
      if (!this.#send({type: "friend", action, code, id})) finish({error:true});
    });
  }

  #onMessage(ws: WebSocket, raw: string): void {
    if (this.#ws !== ws) return;
    let msg: unknown;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!isRecord(msg) || typeof msg.type !== "string") return;

    if (msg.type === "hello" && typeof msg.challenge === "string") {
      const at = this.#now();
      this.#send({
        type: "register",
        engineId: this.#identity.id,
        publicKey: this.#identity.publicKey,
        at,
        signature: signRelayRegister(this.#identity, msg.challenge, at),
      });
      return;
    }

    if (msg.type === "registered") {
      this.#registered = true;
      this.#attempt = 0;
      for (const waiter of this.#waiters.splice(0)) { clearTimeout(waiter.timer); waiter.resolve(); }
      if (this.#heartbeatTimer !== null) clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = setInterval(() => { this.#send({ type: "ping" }); }, this.#heartbeatMs);
      (this.#heartbeatTimer as { unref?: () => void }).unref?.();
      return;
    }

    if (msg.type === "friend" && typeof msg.id === "string") return this.#directory.get(msg.id)?.(msg);
    if (msg.type === "pong") return;

    if (msg.type === "error") {
      const streamId = typeof msg.streamId === "string" ? msg.streamId : null;
      const code = typeof msg.code === "string" ? msg.code : "relay_error";
      const message = typeof msg.message === "string" ? msg.message : code;
      if (streamId !== null) {
        const out = this.#outbound.get(streamId);
        if (out !== undefined) this.#failOutbound(out, new Error(`${code}: ${message}`));
      }
      return;
    }

    if (msg.type === "open") { this.#handleInboundOpen(msg); return; }
    if (msg.type === "accept") { this.#handleOutboundAccept(msg); return; }
    if (msg.type === "data") { this.#handleData(msg); return; }
    if (msg.type === "close") { this.#handleClose(msg); return; }
  }

  // ---- Inbound (Responder) -----------------------------------------------------------------------------------------------------

  #handleInboundOpen(msg: Record<string, unknown>): void {
    const from = msg.from;
    const streamId = msg.streamId;
    const fromPublicKey = msg.fromPublicKey;
    const ephPub = msg.ephPub;
    const at = msg.at;
    const signature = msg.signature;
    if (!isEngineId(from) || typeof streamId !== "string" || !P2P_STREAM_ID_PATTERN.test(streamId)
      || !isPublicKey(fromPublicKey) || !isX25519PublicKey(ephPub) || typeof at !== "number" || typeof signature !== "string") return;
    if (Math.abs(this.#now() - at) > P2P_AUTH_WINDOW_MS) {
      this.#send({ type: "close", to: from, streamId, reason: "clock_skew" });
      return;
    }
    if (!verifyTunnelOpen(fromPublicKey, { streamId, fromEngineId: from, toEngineId: this.#identity.id, ephPub, at }, signature)) {
      this.#send({ type: "close", to: from, streamId, reason: "signature_refused" });
      return;
    }
    if (this.#inbound.has(streamId) || this.#inbound.size >= 256) {
      this.#send({ type: "close", to: from, streamId, reason: "busy" });
      return;
    }
    const eph = generateEphemeralX25519();
    let keys: TunnelKeys;
    try {
      keys = deriveTunnelKeys(eph.privateKey, ephPub, { streamId, initiatorEngineId: from, responderEngineId: this.#identity.id });
    } catch {
      this.#send({ type: "close", to: from, streamId, reason: "key_exchange_failed" });
      return;
    }
    this.#inbound.set(streamId, {
      streamId, peerEngineId: from, peerPublicKey: fromPublicKey, keys, recvSeq: 0, sendSeq: 0, head: null, bodyChunks: [], bodyBytes: 0,
      abort: new AbortController(), dispatched: false, closed: false,
    });
    this.#send({
      type: "accept",
      to: from,
      streamId,
      ephPub: eph.publicKey,
      signature: signTunnelAccept(this.#identity, { streamId, fromEngineId: from, fromEphPub: ephPub, toEphPub: eph.publicKey }),
    });
  }

  #handleInboundData(stream: InboundStream, seq: number, kind: number, box: string): void {
    if (stream.closed || seq !== stream.recvSeq) {
      this.#closeInbound(stream, "sequence_error");
      return;
    }
    stream.recvSeq += 1;
    let plain: Buffer;
    try { plain = decryptTunnelFrame(stream.keys.i2r, 0, seq, stream.streamId, kind, box); } catch {
      this.#closeInbound(stream, "decrypt_failed");
      return;
    }
    if (kind === TUNNEL_FRAME.reqHead) {
      if (stream.head !== null) { this.#closeInbound(stream, "duplicate_head"); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(plain.toString("utf8")); } catch { this.#closeInbound(stream, "invalid_head"); return; }
      if (!isRecord(parsed) || typeof parsed.method !== "string" || typeof parsed.path !== "string" || !parsed.path.startsWith("/")) {
        this.#closeInbound(stream, "invalid_head");
        return;
      }
      const headers: Record<string, string> = {};
      if (isRecord(parsed.headers)) {
        for (const [k, v] of Object.entries(parsed.headers)) if (typeof v === "string") headers[k] = v;
      }
      stream.head = { method: parsed.method.toUpperCase(), path: parsed.path, headers };
      return;
    }
    if (kind === TUNNEL_FRAME.reqBody) {
      if (stream.head === null || stream.dispatched) { this.#closeInbound(stream, "unexpected_body"); return; }
      stream.bodyBytes += plain.byteLength;
      if (stream.bodyBytes > this.#maxRequestBytes) { this.#closeInbound(stream, "body_too_large"); return; }
      stream.bodyChunks.push(plain);
      return;
    }
    if (kind === TUNNEL_FRAME.reqEnd) {
      if (stream.head === null || stream.dispatched) { this.#closeInbound(stream, "unexpected_end"); return; }
      stream.dispatched = true;
      void this.#dispatchInbound(stream);
    }
  }

  async #dispatchInbound(stream: InboundStream): Promise<void> {
    const head = stream.head!;
    const body = stream.bodyChunks.length === 0 ? undefined : Buffer.concat(stream.bodyChunks);
    stream.bodyChunks = [];
    const url = `https://p2p.local${head.path}`;
    const hasBody = body !== undefined && head.method !== "GET" && head.method !== "HEAD";
    const request = new Request(url, {
      method: head.method,
      headers: head.headers,
      ...(hasBody ? { body } : {}),
      signal: stream.abort.signal,
    });
    let response: Response;
    try {
      const handled = this.#handler === null ? null : await this.#handler(request, {
        engineId: stream.peerEngineId, publicKey: stream.peerPublicKey,
      });
      response = handled ?? Response.json({ code: "not_found", message: "Not found." }, { status: 404 });
    } catch {
      response = Response.json({ code: "internal_error", message: "Tunnel handler failed." }, { status: 500 });
    }
    if (stream.closed) { await response.body?.cancel().catch(() => undefined); return; }
    const outHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => { outHeaders[key] = value; });
    this.#sendEncryptedResponse(stream, TUNNEL_FRAME.resHead, Buffer.from(JSON.stringify({ status: response.status, headers: outHeaders }), "utf8"));
    if (response.body !== null) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          if (stream.closed) { await reader.cancel().catch(() => undefined); return; }
          const next = await reader.read();
          if (next.done) break;
          for (const chunk of sliceChunks(Buffer.from(next.value))) {
            if (stream.closed) { await reader.cancel().catch(() => undefined); return; }
            if (!this.#sendEncryptedResponse(stream, TUNNEL_FRAME.resBody, chunk)) {
              await reader.cancel().catch(() => undefined);
              this.#closeInbound(stream, "send_failed");
              return;
            }
          }
        }
      } catch {
        if (!stream.closed) this.#closeInbound(stream, "body_read_failed");
        return;
      }
    }
    if (!stream.closed) {
      this.#sendEncryptedResponse(stream, TUNNEL_FRAME.resEnd, Buffer.alloc(0));
      stream.closed = true;
      this.#inbound.delete(stream.streamId);
    }
  }

  #sendEncryptedResponse(stream: InboundStream, kind: number, plaintext: Uint8Array): boolean {
    const seq = stream.sendSeq++;
    const box = encryptTunnelFrame(stream.keys.r2i, 1, seq, stream.streamId, kind, plaintext);
    return this.#send({ type: "data", to: stream.peerEngineId, streamId: stream.streamId, seq, kind, box });
  }

  #closeInbound(stream: InboundStream, reason: string): void {
    if (stream.closed) return;
    stream.closed = true;
    stream.abort.abort();
    this.#inbound.delete(stream.streamId);
    this.#send({ type: "close", to: stream.peerEngineId, streamId: stream.streamId, reason });
  }

  // ---- Outbound (Initiator) ----------------------------------------------------------------------------------------------------

  #handleOutboundAccept(msg: Record<string, unknown>): void {
    const from = msg.from;
    const streamId = msg.streamId;
    const toPublicKey = msg.toPublicKey;
    const ephPub = msg.ephPub;
    const signature = msg.signature;
    if (typeof streamId !== "string") return;
    const stream = this.#outbound.get(streamId);
    if (stream === undefined || stream.accepted) return;
    if (from !== stream.peerEngineId || toPublicKey !== stream.peerPublicKey || !isX25519PublicKey(ephPub) || typeof signature !== "string") {
      this.#failOutbound(stream, new Error("p2p_peer_key_mismatch"));
      return;
    }
    if (!verifyTunnelAccept(stream.peerPublicKey, {
      streamId, fromEngineId: this.#identity.id, toEngineId: stream.peerEngineId, fromEphPub: stream.eph.publicKey, toEphPub: ephPub,
    }, signature)) {
      this.#failOutbound(stream, new Error("p2p_peer_signature_refused"));
      return;
    }
    let keys: TunnelKeys;
    try {
      keys = deriveTunnelKeys(stream.eph.privateKey, ephPub, { streamId, initiatorEngineId: this.#identity.id, responderEngineId: stream.peerEngineId });
    } catch (error) {
      this.#failOutbound(stream, error instanceof Error ? error : new Error("p2p_key_exchange_failed"));
      return;
    }
    stream.keys = keys;
    stream.accepted = true;
    if (stream.timer !== null) { clearTimeout(stream.timer); stream.timer = null; }
    stream.onAccept(keys);
  }

  #handleOutboundData(stream: OutboundStream, seq: number, kind: number, box: string): void {
    if (stream.closed || stream.keys === null || seq !== stream.recvSeq) {
      this.#failOutbound(stream, new Error("p2p_sequence_error"));
      return;
    }
    stream.recvSeq += 1;
    let plain: Buffer;
    try { plain = decryptTunnelFrame(stream.keys.r2i, 1, seq, stream.streamId, kind, box); } catch {
      this.#failOutbound(stream, new Error("p2p_decrypt_failed"));
      return;
    }
    if (kind === TUNNEL_FRAME.resHead) {
      const cb = stream.onResHead;
      if (cb === null) { this.#failOutbound(stream, new Error("p2p_duplicate_head")); return; }
      stream.onResHead = null;
      let parsed: unknown;
      try { parsed = JSON.parse(plain.toString("utf8")); } catch { this.#failOutbound(stream, new Error("p2p_invalid_head")); return; }
      if (!isRecord(parsed) || typeof parsed.status !== "number") { this.#failOutbound(stream, new Error("p2p_invalid_head")); return; }
      const headers: Record<string, string> = {};
      if (isRecord(parsed.headers)) {
        for (const [k, v] of Object.entries(parsed.headers)) if (typeof v === "string") headers[k] = v;
      }
      cb(parsed.status, headers);
      return;
    }
    if (kind === TUNNEL_FRAME.resBody) {
      if (stream.bodyController !== null) {
        try { stream.bodyController.enqueue(new Uint8Array(plain)); } catch { /* cancelled */ }
      }
      return;
    }
    if (kind === TUNNEL_FRAME.resEnd) {
      stream.closed = true;
      this.#outbound.delete(stream.streamId);
      if (stream.bodyController !== null) {
        try { stream.bodyController.close(); } catch { /* already closed */ }
        stream.bodyController = null;
      }
    }
  }

  #handleData(msg: Record<string, unknown>): void {
    const streamId = msg.streamId;
    const seq = msg.seq;
    const kind = msg.kind;
    const box = msg.box;
    if (typeof streamId !== "string" || typeof seq !== "number" || typeof kind !== "number" || typeof box !== "string") return;
    const inbound = this.#inbound.get(streamId);
    if (inbound !== undefined && msg.from === inbound.peerEngineId) {
      this.#handleInboundData(inbound, seq, kind, box);
      return;
    }
    const outbound = this.#outbound.get(streamId);
    if (outbound !== undefined && msg.from === outbound.peerEngineId) {
      this.#handleOutboundData(outbound, seq, kind, box);
    }
  }

  #handleClose(msg: Record<string, unknown>): void {
    const streamId = msg.streamId;
    if (typeof streamId !== "string") return;
    const inbound = this.#inbound.get(streamId);
    if (inbound !== undefined && msg.from === inbound.peerEngineId) {
      inbound.closed = true;
      inbound.abort.abort();
      this.#inbound.delete(streamId);
    }
    const outbound = this.#outbound.get(streamId);
    if (outbound !== undefined && msg.from === outbound.peerEngineId) {
      const reason = typeof msg.reason === "string" ? msg.reason : "peer_closed";
      this.#failOutbound(outbound, new Error(`p2p_closed:${reason}`));
    }
  }

  /** Returns a standard `typeof fetch` that dials `(peerEngineId, peerPublicKey)` end-to-end encrypted through this relay. */
  dialFetch(peerEngineId: string, peerPublicKey: string): typeof fetch {
    if (!isEngineId(peerEngineId) || !isPublicKey(peerPublicKey)) throw new Error("Invalid peer engine identity.");
    return Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      await this.waitConnected();
      const rawUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      let path: string;
      try {
        const parsed = new URL(rawUrl);
        path = parsed.pathname + parsed.search;
      } catch {
        // Handle `vxp2p://eng_.../api/...` where standard URL pathname still parses cleanly in Bun/Node.
        const slash = rawUrl.indexOf("/", rawUrl.indexOf("://") + 3);
        path = slash === -1 ? "/" : rawUrl.slice(slash);
      }
      if (!path.startsWith("/")) path = `/${path}`;
      const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : undefined) ?? "GET").toUpperCase();
      const headers: Record<string, string> = {};
      new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined)).forEach((value, key) => { headers[key] = value; });
      const bodyChunks = await readBodyChunks(init?.body ?? (typeof input === "object" && "body" in input ? input.body : undefined));

      const streamId = newStreamId();
      const eph = generateEphemeralX25519();
      let sendSeq = 0;

      const closeRemote = (reason: string): void => {
        const current = this.#outbound.get(streamId);
        if (current !== undefined) {
          current.closed = true;
          if (current.timer !== null) { clearTimeout(current.timer); current.timer = null; }
          this.#outbound.delete(streamId);
          this.#send({ type: "close", to: peerEngineId, streamId, reason });
        }
      };

      const onAbort = (): void => {
        const current = this.#outbound.get(streamId);
        if (current !== undefined) {
          this.#send({ type: "close", to: peerEngineId, streamId, reason: "aborted" });
          this.#failOutbound(current, new DOMException("The operation was aborted.", "AbortError") as unknown as Error);
        }
      };
      init?.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const response = await new Promise<Response>((resolve, reject) => {
          const stream: OutboundStream = {
            streamId, peerEngineId, peerPublicKey, eph, keys: null, recvSeq: 0, accepted: false,
            onAccept: keys => {
              // Handshake verified peer's pinned Ed25519 key; now send encrypted HTTP request frames.
              const headBuf = Buffer.from(JSON.stringify({ method, path, headers }), "utf8");
              const sendChunk = (kind: number, data: Uint8Array): boolean => {
                const seq = sendSeq++;
                const box = encryptTunnelFrame(keys.i2r, 0, seq, streamId, kind, data);
                return this.#send({ type: "data", to: peerEngineId, streamId, seq, kind, box });
              };
              if (!sendChunk(TUNNEL_FRAME.reqHead, headBuf)) { this.#failOutbound(stream, new Error("p2p_send_failed")); return; }
              for (const chunk of bodyChunks) {
                if (!sendChunk(TUNNEL_FRAME.reqBody, chunk)) { this.#failOutbound(stream, new Error("p2p_send_failed")); return; }
              }
              if (!sendChunk(TUNNEL_FRAME.reqEnd, Buffer.alloc(0))) { this.#failOutbound(stream, new Error("p2p_send_failed")); return; }
            },
            onError: err => reject(err),
            onResHead: (status, resHeaders) => {
              const bodyStream = new ReadableStream<Uint8Array>({
                start: controller => { stream.bodyController = controller; },
                cancel: () => { closeRemote("cancelled"); },
              });
              // Status codes 204 / 304 cannot carry a body in standard Fetch Response.
              if (status === 204 || status === 304) {
                stream.bodyController = null;
                resolve(new Response(null, { status, headers: resHeaders }));
              } else {
                resolve(new Response(bodyStream, { status, headers: resHeaders }));
              }
            },
            bodyController: null,
            closed: false,
            timer: null,
          };
          stream.timer = setTimeout(() => {
            this.#send({ type: "close", to: peerEngineId, streamId, reason: "handshake_timeout" });
            this.#failOutbound(stream, new Error("p2p_handshake_timeout"));
          }, this.#handshakeTimeoutMs);
          (stream.timer as { unref?: () => void }).unref?.();
          this.#outbound.set(streamId, stream);
          const at = this.#now();
          if (!this.#send({
            type: "open",
            to: peerEngineId,
            streamId,
            ephPub: eph.publicKey,
            at,
            signature: signTunnelOpen(this.#identity, { streamId, toEngineId: peerEngineId, ephPub: eph.publicKey, at }),
          })) {
            this.#failOutbound(stream, new Error("p2p_relay_not_connected"));
          }
        });
        return response;
      } finally {
        if (this.#outbound.get(streamId)?.closed !== false) {
          init?.signal?.removeEventListener("abort", onAbort);
        }
      }
    }, { preconnect: () => {} }) as typeof fetch;
  }
}
