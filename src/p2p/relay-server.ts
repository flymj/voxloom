/**
 * Self-hostable end-to-end encrypted P2P relay server (C3 of Flybots design 2026-12-10-p2p-contacts.md).
 *
 * The relay only authenticates engine identities (Ed25519 challenge-response) and forwards opaque tunnel envelopes between
 * connected `engineId`s. It never sees plaintext HTTP paths, headers, contact ids, group ids, or message bodies.
 *
 * Endpoints:
 *   GET /relay/v1/health   -> `{ ok: true, version: 1, engines: <count> }`
 *   GET /relay/v1/connect  -> WebSocket tunnel
 *
 * Run standalone via `voxloom relay --host 0.0.0.0 --port 47830 [--tls-cert <pem> --tls-key <pem>]`.
 */
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { isEngineId, isPublicKey } from "../groups/identity.ts";
import { P2P_AUTH_WINDOW_MS, P2P_MAX_FRAME_BYTES, P2P_STREAM_ID_PATTERN, verifyRelayRegister } from "./crypto.ts";
import { primaryLanIpv4 } from "./transport.ts";

export interface P2pRelayOptions {
  directoryPath?: string;
  host?: string;
  port?: number;
  tls?: { cert: string; key: string };
  maxEngines?: number;
  maxMessageBytes?: number;
  now?: () => number;
  /**
   * Whose engines this relay carries. Absent: everybody's. `keyOf` gives the key of a member's engine, or null. An engine that is not a member
   * can still connect, but reaches only `hostEngineId`: a friend who uses another server calls the engine of this one's owner that way.
   */
  access?: { keyOf(engineId: string): string | null; hostEngineId: string };
  /** Private relay profile. Exact engine/key pairs only, with no guest route and no friend directory. */
  membersOnly?: ReadonlyMap<string, string>;
  /** Optional observer hook (tests) inspecting forwarded raw envelopes to prove the relay sees only ciphertext. */
  onForward?: (envelope: Record<string, unknown>) => void;
}

export interface P2pRelayServer {
  readonly origin: string;
  readonly port: number;
  readonly connectedEngines: () => string[];
  close(): Promise<void>;
}

export interface RelaySocketData {
  kind: "relay";
  challenge: string;
  engineId: string | null;
  publicKey: string | null;
  remoteAddress: string;
  timer: ReturnType<typeof setTimeout> | null;
}

/** The relay without a listener of its own: a host puts it behind one it already has (the account server). */
export interface P2pRelayCore {
  /** The upgrade data of a new connection. */
  accept(remoteAddress: string): RelaySocketData;
  open(ws: ServerWebSocket<RelaySocketData>): void;
  message(ws: ServerWebSocket<RelaySocketData>, raw: string | Buffer): void;
  close(ws: ServerWebSocket<RelaySocketData>): void;
  connectedEngines(): string[];
  shutdown(): void;
}

const GUESTS_MAX = 256;
const DEFAULT_MAX_ENGINES = 4_096;
export const P2P_RELAY_CONNECT_PATH = "/relay/v1/connect";
export const P2P_RELAY_MESSAGE_MAX_BYTES = P2P_MAX_FRAME_BYTES + 128 * 1024;
const AUTH_TIMEOUT_MS = 10_000;
const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function send(ws: ServerWebSocket<RelaySocketData>, payload: Record<string, unknown>): void {
  try { ws.send(JSON.stringify(payload)); } catch { /* socket closing */ }
}

function openDirectory(path = ":memory:") {
  const db = new Database(path, { create: true });
  db.exec(`CREATE TABLE IF NOT EXISTS friends(engine TEXT PRIMARY KEY, publicKey TEXT UNIQUE NOT NULL, code TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS retired(code TEXT PRIMARY KEY)`);
  const owner = db.query<{ publicKey: string; code: string }, [string]>("SELECT publicKey,code FROM friends WHERE engine=?");
  const lookup = db.query<{ engine: string; publicKey: string }, [string]>("SELECT engine,publicKey FROM friends WHERE code=?");
  const assign = db.transaction((engine: string, key: string, rotate: boolean) => {
    const current = owner.get(engine);
    if (current && current.publicKey !== key) throw new Error("Identity changed");
    if (current && !rotate) return current.code;
    if (current) db.run("INSERT INTO retired VALUES (?)", [current.code]);
    for (;;) {
      const code = Array.from(randomBytes(8), byte => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[byte & 31]).join("");
      if (lookup.get(code) || db.query("SELECT 1 FROM retired WHERE code=?").get(code)) continue;
      db.run("INSERT INTO friends VALUES (?,?,?) ON CONFLICT(engine) DO UPDATE SET code=excluded.code", [engine, key, code]);
      return code;
    }
  });
  return { owner, lookup, assign, close: () => db.close() };
}

export function createP2pRelay(options: Omit<P2pRelayOptions, "host" | "port" | "tls"> = {}): P2pRelayCore {
  const maxEngines = options.maxEngines ?? DEFAULT_MAX_ENGINES;
  const maxMessageBytes = options.maxMessageBytes ?? P2P_RELAY_MESSAGE_MAX_BYTES;
  const now = options.now ?? Date.now;
  const members = options.membersOnly;
  const directory = members === undefined ? openDirectory(options.directoryPath) : undefined;
  const rates = new Map<string, number>();
  let reset = now() + 60000;

  /** Active socket per registered engineId, plus pinned public key for the active session. */
  const connected = new Map<string, { ws: ServerWebSocket<RelaySocketData>; publicKey: string }>();

  const access = options.access;
  const member = (engineId: string, publicKey: string): boolean =>
    members !== undefined ? members.get(engineId) === publicKey : access === undefined || access.keyOf(engineId) === publicKey;
  const mayExchange = (from: string, fromKey: string, to: string, toKey: string): boolean =>
    (members === undefined && (access === undefined || from === access.hostEngineId || to === access.hostEngineId)) ||
    (member(from, fromKey) && member(to, toKey));

  return {
    accept: remoteAddress => ({ kind: "relay", challenge: randomBytes(32).toString("base64url"), engineId: null, publicKey: null, remoteAddress, timer: null }),
    open(ws) {
      ws.data.timer = setTimeout(() => {
        if (ws.data.engineId === null) {
          send(ws, { type: "error", code: "auth_timeout", message: "Registration timed out." });
          ws.close(4001, "auth_timeout");
        }
      }, AUTH_TIMEOUT_MS);
      (ws.data.timer as { unref?: () => void }).unref?.();
      send(ws, { type: "hello", challenge: ws.data.challenge, at: now() });
    },
    message(ws, raw) {
      const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
      if (Buffer.byteLength(text, "utf8") > maxMessageBytes) {
        send(ws, { type: "error", code: "frame_too_large", message: "Envelope exceeds relay limit." });
        return;
      }
      let msg: unknown;
      try { msg = JSON.parse(text); } catch {
        send(ws, { type: "error", code: "invalid_json", message: "Message must be JSON." });
        return;
      }
      if (!isRecord(msg) || typeof msg.type !== "string") return;

      if (msg.type === "ping") {
        send(ws, { type: "pong", at: now() });
        return;
      }

      if (msg.type === "register") {
        if (ws.data.engineId !== null) return;
        const { engineId, publicKey, at, signature } = msg;
        if (!isEngineId(engineId) || !isPublicKey(publicKey) || typeof at !== "number" || !Number.isFinite(at) || typeof signature !== "string") {
          send(ws, { type: "error", code: "invalid_register", message: "Malformed register frame." });
          ws.close(4002, "invalid_register");
          return;
        }
        if (Math.abs(now() - at) > P2P_AUTH_WINDOW_MS) {
          send(ws, { type: "error", code: "clock_skew", message: "Registration timestamp outside allowed window." });
          ws.close(4003, "clock_skew");
          return;
        }
        if (!verifyRelayRegister(publicKey, { challenge: ws.data.challenge, engineId, at }, signature)) {
          send(ws, { type: "error", code: "signature_refused", message: "Engine signature verification failed." });
          ws.close(4004, "signature_refused");
          return;
        }
        if (members !== undefined && !member(engineId, publicKey)) {
          send(ws, { type: "error", code: "not_granted", message: "Registration refused." });
          ws.close(4007, "not_granted");
          return;
        }
        const existing = connected.get(engineId);
        const known = access?.keyOf(engineId) ?? null;
        if ((directory?.owner.get(engineId)?.publicKey ?? publicKey) !== publicKey || (existing !== undefined && existing.publicKey !== publicKey) || (known !== null && known !== publicKey)) {
          send(ws, { type: "error", code: "engine_key_conflict", message: "Another public key is already active for this engineId." });
          ws.close(4005, "engine_key_conflict");
          return;
        }
        if (existing === undefined && connected.size >= maxEngines) {
          send(ws, { type: "error", code: "relay_full", message: "Relay capacity reached." });
          ws.close(4006, "relay_full");
          return;
        }
        if (existing === undefined && !member(engineId, publicKey) && [...connected].filter(([id, entry]) => !member(id, entry.publicKey)).length >= GUESTS_MAX) {
          send(ws, { type: "error", code: "relay_full", message: "Relay capacity reached." });
          ws.close(4006, "relay_full");
          return;
        }
        if (ws.data.timer !== null) { clearTimeout(ws.data.timer); ws.data.timer = null; }
        if (existing !== undefined && existing.ws !== ws) {
          try { existing.ws.close(4000, "replaced"); } catch { /* already closed */ }
        }
        ws.data.engineId = engineId;
        ws.data.publicKey = publicKey;
        connected.set(engineId, { ws, publicKey });
        send(ws, { type: "registered", engineId, observedAddress: ws.data.remoteAddress || undefined });
        return;
      }

      const from = ws.data.engineId;
      if (from === null || connected.get(from)?.ws !== ws) {
        send(ws, { type: "error", code: "unauthenticated", message: "Register before forwarding." });
        return;
      }

      if (msg.type === "friend" && typeof msg.id === "string" && msg.id.length <= 64) {
        const reply = (data: Record<string, unknown>) => send(ws, { type: "friend", id: msg.id, ...data });
        if (!directory) return reply({ error: "not_granted" });
        if (now() >= reset) { rates.clear(); reset = now() + 60000; }
        const key = `${ws.data.remoteAddress}:${msg.action === "rotate" ? "rotate" : "read"}`;
        const count = (rates.get(key) ?? 0) + 1;
        rates.set(key, count);
        if (count > (msg.action === "rotate" ? 10 : 240)) return reply({ error: "rate_limit" });
        // The engine of the account server this relay belongs to, for somebody who has only its address.
        if (msg.action === "host") { const publicKey = access?.keyOf(access.hostEngineId) ?? null; return reply(publicKey === null ? { error: "invalid_request" } : { engineId: access!.hostEngineId, publicKey }); }
        try {
          if (msg.action === "get" || msg.action === "rotate") return reply({ code: directory.assign(from, ws.data.publicKey!, msg.action === "rotate") });
          if (msg.action === "lookup" && typeof msg.code === "string" && /^[2-9A-HJ-NP-Z]{8}$/.test(msg.code)) {
            const target = directory.lookup.get(msg.code);
            if (!target) return reply({ state: "missing" });
            if (target.engine === from) return reply({ state: "self" });
            if (!connected.has(target.engine)) return reply({ state: "offline" });
            return reply({ engineId: target.engine, publicKey: target.publicKey });
          }
        } catch { return reply({ error: "directory_unavailable" }); }
        return reply({ error: "invalid_request" });
      }

      if (msg.type === "open" || msg.type === "accept" || msg.type === "data" || msg.type === "close") {
        const to = msg.to;
        const streamId = msg.streamId;
        if (!isEngineId(to) || typeof streamId !== "string" || !P2P_STREAM_ID_PATTERN.test(streamId)) {
          send(ws, { type: "error", ...(typeof streamId === "string" ? { streamId } : {}), code: "invalid_envelope", message: "Invalid target or streamId." });
          return;
        }
        const target = connected.get(to);
        // An engine that may not be reached looks the same as one that is not there.
        if (target === undefined || !mayExchange(from, ws.data.publicKey!, to, target.publicKey)) {
          if (msg.type !== "close") send(ws, { type: "error", streamId, code: "peer_offline", message: "Target engine is not connected to this relay." });
          return;
        }
        // Rebuild a strict allowlisted envelope so no unexpected fields cross.
        let envelope: Record<string, unknown>;
        if (msg.type === "open") {
          envelope = { type: "open", from, to, streamId, fromPublicKey: ws.data.publicKey, ephPub: msg.ephPub, at: msg.at, signature: msg.signature };
        } else if (msg.type === "accept") {
          envelope = { type: "accept", from, to, streamId, toPublicKey: ws.data.publicKey, ephPub: msg.ephPub, signature: msg.signature };
        } else if (msg.type === "data") {
          envelope = { type: "data", from, to, streamId, seq: msg.seq, kind: msg.kind, box: msg.box };
        } else {
          envelope = { type: "close", from, to, streamId, ...(typeof msg.reason === "string" ? { reason: msg.reason.slice(0, 80) } : {}) };
        }
        try { options.onForward?.(envelope); } catch { /* observer only */ }
        send(target.ws, envelope);
      }
    },
    close(ws) {
      if (ws.data.timer !== null) { clearTimeout(ws.data.timer); ws.data.timer = null; }
      const id = ws.data.engineId;
      if (id !== null && connected.get(id)?.ws === ws) connected.delete(id);
    },
    connectedEngines: () => [...connected.keys()].sort(),
    shutdown() {
      for (const entry of connected.values()) {
        try { entry.ws.close(1001, "relay_shutdown"); } catch { /* closing */ }
      }
      connected.clear();
      directory?.close();
    },
  };
}

export function startP2pRelay(options: P2pRelayOptions = {}): P2pRelayServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const relay = createP2pRelay(options);
  const server = Bun.serve<RelaySocketData>({
    hostname: host,
    port,
    ...(options.tls === undefined ? {} : { tls: { cert: options.tls.cert, key: options.tls.key } }),
    fetch(request, srv) {
      const url = new URL(request.url);
      if (url.pathname === "/relay/v1/health" && request.method === "GET") {
        return Response.json({ ok: true, version: 1, engines: relay.connectedEngines().length }, { headers: SECURITY_HEADERS });
      }
      if (url.pathname === P2P_RELAY_CONNECT_PATH && request.method === "GET") {
        if (srv.upgrade(request, { data: relay.accept(srv.requestIP(request)?.address ?? "") })) return undefined as unknown as Response;
        return Response.json({ code: "invalid_request", message: "WebSocket upgrade required." }, { status: 400, headers: SECURITY_HEADERS });
      }
      return Response.json({ code: "not_found", message: "Not found." }, { status: 404, headers: SECURITY_HEADERS });
    },
    websocket: { maxPayloadLength: options.maxMessageBytes ?? P2P_RELAY_MESSAGE_MAX_BYTES, idleTimeout: 120, open: relay.open, message: relay.message, close: relay.close },
  });

  const protocol = options.tls === undefined ? "http" : "https";
  const boundPort = server.port ?? port;
  const hostFmt = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const origin = `${protocol}://${hostFmt}:${boundPort}`;

  return {
    origin,
    port: boundPort,
    connectedEngines: relay.connectedEngines,
    async close() {
      relay.shutdown();
      server.stop(true);
    },
  };
}

export interface LocalHttpRelayHandle {
  readonly server: P2pRelayServer;
  readonly port: number;
  readonly dialUrl: string;
  advertiseUrl(): string;
  close(): Promise<void>;
}

/**
 * Starts a built-in plain-HTTP P2P relay on this machine when no fixed external relay is configured.
 * Binds `preferredPort` (default 47830), falling back to an OS-assigned free port if already in use.
 * Local dialing always uses `http://127.0.0.1:<port>`, while advertised URLs track the live LAN IPv4
 * (or `advertisedHost` if explicitly set). All payloads inside the tunnel remain E2E encrypted.
 */
export function startLocalHttpRelay(options: { host?: string; preferredPort?: number; advertisedHost?: string; maxEngines?: number } = {}): LocalHttpRelayHandle {
  const host = options.host ?? "0.0.0.0";
  const preferredPort = options.preferredPort ?? 47_830;
  let server: P2pRelayServer;
  try {
    server = startP2pRelay({ host, port: preferredPort, ...(options.maxEngines === undefined ? {} : { maxEngines: options.maxEngines }) });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (preferredPort === 0 || (code !== "EADDRINUSE" && code !== "EACCES")) throw error;
    server = startP2pRelay({ host, port: 0, ...(options.maxEngines === undefined ? {} : { maxEngines: options.maxEngines }) });
  }
  const port = server.port;
  const dialUrl = `http://127.0.0.1:${port}`;
  const fixedHost = options.advertisedHost?.trim() || undefined;
  return {
    server,
    port,
    dialUrl,
    advertiseUrl: () => `http://${fixedHost ?? primaryLanIpv4()}:${port}`,
    close: () => server.close(),
  };
}

/** CLI entry point for `voxloom relay`. */
export async function runRelayCommand(args: readonly string[]): Promise<number> {
  let host = "0.0.0.0";
  let port = 47_830;
  let tlsCertPath: string | undefined;
  let tlsKeyPath: string | undefined;
  let maxEngines: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      process.stdout.write([
        "Usage: voxloom relay [options]",
        "",
        "Starts a self-hostable end-to-end encrypted P2P relay for VoxLoom engines behind NAT.",
        "The relay never sees plaintext messages, HTTP paths, or credentials.",
        "",
        "Options:",
        "  --host <addr>         Bind host (default: 0.0.0.0)",
        "  --port <port>         Bind port (default: 47830)",
        "  --tls-cert <file>     PEM certificate file (enables HTTPS/WSS)",
        "  --tls-key <file>      PEM private key file",
        "  --max-engines <n>     Max concurrent engines (default: 4096)",
        "",
      ].join("\n"));
      return 0;
    }
    if (arg === "--host" && args[i + 1]) { host = args[++i]!; continue; }
    if (arg === "--port" && args[i + 1]) { port = Number(args[++i]!); continue; }
    if (arg === "--tls-cert" && args[i + 1]) { tlsCertPath = args[++i]!; continue; }
    if (arg === "--tls-key" && args[i + 1]) { tlsKeyPath = args[++i]!; continue; }
    if (arg === "--max-engines" && args[i + 1]) { maxEngines = Number(args[++i]!); continue; }
    process.stderr.write(`voxloom relay: unknown option ${arg}\n`);
    return 2;
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write("voxloom relay: --port must be an integer between 0 and 65535\n");
    return 2;
  }
  if ((tlsCertPath === undefined) !== (tlsKeyPath === undefined)) {
    process.stderr.write("voxloom relay: pass both --tls-cert and --tls-key together\n");
    return 2;
  }
  const tls = tlsCertPath !== undefined && tlsKeyPath !== undefined
    ? { cert: readFileSync(tlsCertPath, "utf8"), key: readFileSync(tlsKeyPath, "utf8") }
    : undefined;
  const relay = startP2pRelay({
    directoryPath: process.env.VOXLOOM_RELAY_DIRECTORY ?? "friends.sqlite",
    host, port,
    ...(tls === undefined ? {} : { tls }),
    ...(maxEngines !== undefined && Number.isInteger(maxEngines) && maxEngines > 0 ? { maxEngines } : {}),
  });
  process.stdout.write(`${JSON.stringify({ event: "relay_ready", origin: relay.origin, port: relay.port })}\n`);
  await new Promise<void>(resolve => {
    const done = () => { process.off("SIGINT", done); process.off("SIGTERM", done); resolve(); };
    process.on("SIGINT", done);
    process.on("SIGTERM", done);
  });
  await relay.close();
  return 0;
}
