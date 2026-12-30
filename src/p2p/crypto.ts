/**
 * Key-dialed P2P transport cryptography and URI helpers (C3 of Flybots design 2026-12-10-p2p-contacts.md).
 *
 * Every tunnel between two engines over a relay runs an ephemeral X25519 key exchange authenticated by both engines' persistent
 * Ed25519 identities (SIGMA-I style) and derives directional AES-256-GCM keys via HKDF-SHA256. The relay never holds keys and never
 * sees plaintext HTTP paths, headers, or bodies — only opaque routing headers (`from`, `to`, `streamId`) and authenticated ciphertext.
 *
 * Pure cryptographic and URI functions; no network, no filesystem, no timers.
 */
import {
  createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject,
} from "node:crypto";
import { isIP } from "node:net";
import { ENGINE_ID_PATTERN, isEngineId, isPublicKey, verifySignature, type EngineIdentity } from "../groups/identity.ts";
import { isDisallowedSpecialAddress } from "../accounts/personal-tools/net-policy.ts";
import { normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";

export const P2P_ORIGIN_PREFIX = "vxp2p://";
export const P2P_AUTH_WINDOW_MS = 5 * 60_000;
export const P2P_MAX_FRAME_BYTES = 512 * 1024;
export const P2P_STREAM_CHUNK_BYTES = 128 * 1024;
export const P2P_STREAM_ID_PATTERN = /^[A-Za-z0-9_-]{16,48}$/u;

export function p2pOriginOf(engineId: string): string {
  if (!isEngineId(engineId)) throw new Error("Invalid engineId for vxp2p origin.");
  return `${P2P_ORIGIN_PREFIX}${engineId}`;
}

export function parseP2pOrigin(origin: unknown): string | null {
  if (typeof origin !== "string" || !origin.startsWith(P2P_ORIGIN_PREFIX)) return null;
  const rest = origin.slice(P2P_ORIGIN_PREFIX.length);
  return ENGINE_ID_PATTERN.test(rest) ? rest : null;
}

export const isP2pOrigin = (origin: unknown): boolean => parseP2pOrigin(origin) !== null;

/**
 * Normalizes a relay URL into a canonical HTTP(S) origin (`http://host[:port]` or `https://host[:port]`).
 * Accepts `http://`, `ws://`, `https://`, or `wss://` for any valid IPv4, IPv6, or domain host: traffic inside the
 * relay tunnel is end-to-end encrypted with Ed25519 + ephemeral X25519 + AES-256-GCM regardless of the outer scheme.
 * Still rejects paths, queries, fragments, embedded credentials, and disallowed special addresses (0.0.0.0, link-local,
 * metadata, multicast).
 */
export function normalizeRelayUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (trimmed === "" || trimmed.length > 512) return null;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.pathname !== "" && parsed.pathname !== "/") return null;
  const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (bareHost === "") return null;
  if (isIP(bareHost) !== 0 && isDisallowedSpecialAddress(bareHost)) return null;
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
    return `https://${parsed.host}`;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
    return `http://${parsed.host}`;
  }
  return null;
}

/** Converts a normalized relay origin (`https://...` or loopback `http://...`) to its WebSocket connect URL. */
export function relayWsUrl(relayOrigin: string): string {
  const normalized = normalizeRelayUrl(relayOrigin);
  if (normalized === null) throw new Error("Invalid relay URL.");
  const wsOrigin = normalized.startsWith("https://")
    ? `wss://${normalized.slice("https://".length)}`
    : `ws://${normalized.slice("http://".length)}`;
  return `${wsOrigin}/relay/v1/connect`;
}

export function normalizeRelayCertPin(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") return undefined;
  return normalizeCertPin(raw) ?? undefined;
}

// ---- Relay registration auth ---------------------------------------------------------------------------------------------------

export const relayRegisterPayload = (input: { challenge: string; engineId: string; at: number }): string =>
  ["voxloom.p2p-relay.register.v1", input.challenge, input.engineId, String(input.at)].join("\n");

export const signRelayRegister = (identity: EngineIdentity, challenge: string, at: number): string =>
  identity.sign(relayRegisterPayload({ challenge, engineId: identity.id, at }));

export const verifyRelayRegister = (publicKey: string, input: { challenge: string; engineId: string; at: number }, signature: string): boolean =>
  verifySignature(publicKey, relayRegisterPayload(input), signature);

// ---- End-to-end authenticated X25519 tunnel handshake --------------------------------------------------------------------------

export interface EphemeralX25519 {
  privateKey: KeyObject;
  /** Raw 32-byte X25519 public key encoded as 43-char base64url (JWK `x`). */
  publicKey: string;
}

const X25519_PUB_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const isX25519PublicKey = (value: unknown): value is string => typeof value === "string" && X25519_PUB_PATTERN.test(value);
export const newStreamId = (): string => `st_${randomBytes(16).toString("base64url")}`;

export function generateEphemeralX25519(): EphemeralX25519 {
  const pair = generateKeyPairSync("x25519");
  const x = pair.publicKey.export({ format: "jwk" }).x;
  if (typeof x !== "string" || !X25519_PUB_PATTERN.test(x)) throw new Error("Failed to export X25519 public key.");
  return { privateKey: pair.privateKey, publicKey: x };
}

export const tunnelOpenPayload = (input: { streamId: string; fromEngineId: string; toEngineId: string; ephPub: string; at: number }): string =>
  ["voxloom.p2p.open.v1", input.streamId, input.fromEngineId, input.toEngineId, input.ephPub, String(input.at)].join("\n");

export const signTunnelOpen = (identity: EngineIdentity, input: { streamId: string; toEngineId: string; ephPub: string; at: number }): string =>
  identity.sign(tunnelOpenPayload({ streamId: input.streamId, fromEngineId: identity.id, toEngineId: input.toEngineId, ephPub: input.ephPub, at: input.at }));

export const verifyTunnelOpen = (
  publicKey: string,
  input: { streamId: string; fromEngineId: string; toEngineId: string; ephPub: string; at: number },
  signature: string,
): boolean => verifySignature(publicKey, tunnelOpenPayload(input), signature);

export const tunnelAcceptPayload = (input: { streamId: string; fromEngineId: string; toEngineId: string; fromEphPub: string; toEphPub: string }): string =>
  ["voxloom.p2p.accept.v1", input.streamId, input.fromEngineId, input.toEngineId, input.fromEphPub, input.toEphPub].join("\n");

export const signTunnelAccept = (identity: EngineIdentity, input: { streamId: string; fromEngineId: string; fromEphPub: string; toEphPub: string }): string =>
  identity.sign(tunnelAcceptPayload({ streamId: input.streamId, fromEngineId: input.fromEngineId, toEngineId: identity.id, fromEphPub: input.fromEphPub, toEphPub: input.toEphPub }));

export const verifyTunnelAccept = (
  publicKey: string,
  input: { streamId: string; fromEngineId: string; toEngineId: string; fromEphPub: string; toEphPub: string },
  signature: string,
): boolean => verifySignature(publicKey, tunnelAcceptPayload(input), signature);

export interface TunnelKeys {
  /** Initiator -> Responder AES-256-GCM key (32 bytes). */
  i2r: Buffer;
  /** Responder -> Initiator AES-256-GCM key (32 bytes). */
  r2i: Buffer;
}

export function deriveTunnelKeys(
  myPrivateKey: KeyObject,
  peerEphPub: string,
  context: { streamId: string; initiatorEngineId: string; responderEngineId: string },
): TunnelKeys {
  if (!isX25519PublicKey(peerEphPub)) throw new Error("Invalid peer X25519 public key.");
  const peerKey = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: peerEphPub }, format: "jwk" });
  const shared = diffieHellman({ privateKey: myPrivateKey, publicKey: peerKey });
  if (shared.every(byte => byte === 0)) throw new Error("Degenerate X25519 shared secret.");
  const derived = Buffer.from(hkdfSync(
    "sha256",
    shared,
    Buffer.from(context.streamId, "utf8"),
    Buffer.from(`voxloom.p2p.keys.v1\n${context.initiatorEngineId}\n${context.responderEngineId}`, "utf8"),
    64,
  ));
  return { i2r: derived.subarray(0, 32), r2i: derived.subarray(32, 64) };
}

// ---- Authenticated frame encryption (AES-256-GCM) ------------------------------------------------------------------------------

/** Frame kinds encrypted inside a tunnel: 1..3 initiator->responder, 10..12 responder->initiator. */
export const TUNNEL_FRAME = {
  reqHead: 1,
  reqBody: 2,
  reqEnd: 3,
  resHead: 10,
  resBody: 11,
  resEnd: 12,
} as const;
export type TunnelFrameKind = (typeof TUNNEL_FRAME)[keyof typeof TUNNEL_FRAME];

function nonceFor(dir: 0 | 1, seq: number): Buffer {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid frame sequence.");
  const iv = Buffer.alloc(12);
  iv[0] = dir;
  iv.writeBigUInt64BE(BigInt(seq), 4);
  return iv;
}

const aadFor = (streamId: string, dir: 0 | 1, seq: number, kind: number): Buffer =>
  Buffer.from(`voxloom.p2p.frame.v1:${streamId}:${dir}:${seq}:${kind}`, "utf8");

export function encryptTunnelFrame(key: Buffer, dir: 0 | 1, seq: number, streamId: string, kind: number, plaintext: Uint8Array): string {
  const cipher = createCipheriv("aes-256-gcm", key, nonceFor(dir, seq));
  cipher.setAAD(aadFor(streamId, dir, seq, kind));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([encrypted, tag]).toString("base64");
}

export function decryptTunnelFrame(key: Buffer, dir: 0 | 1, seq: number, streamId: string, kind: number, encoded: string): Buffer {
  const raw = Buffer.from(encoded, "base64");
  if (raw.byteLength < 16) throw new Error("Truncated ciphertext frame.");
  const body = raw.subarray(0, raw.byteLength - 16);
  const tag = raw.subarray(raw.byteLength - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonceFor(dir, seq));
  decipher.setAAD(aadFor(streamId, dir, seq, kind));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}
