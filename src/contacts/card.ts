/**
 * The contact card (`vxc1_…`) and the signatures of the contact link. Pure functions: no network, no clock, no store.
 *
 * A card is ONE copyable string: the inviter engine's address (`https://…` with certificate pin, and/or C3 key-dialed `vxp2p://<engineId>`
 * with relay URL), its engine id and key, the inviting account and its display name, an invitation id, a one-time secret and an optional note.
 * The inviter's engine keeps only the secret's digest.
 *
 * Every call on the contact link is signed by the calling engine's Ed25519 key over who is called (the audience engine), what is addressed
 * (an invitation or a contact id), the method, the path and a time with a nonce. The scheme name and the payload's first line differ from the
 * group link's, so a signature made for one can never be replayed on the other.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";
import { isEngineId, isPublicKey, verifySignature, type EngineIdentity } from "../groups/identity.ts";
import { normalizeRelayCertPin, normalizeRelayUrl, parseP2pOrigin } from "../p2p/crypto.ts";
import { CONTACT_CODE_PREFIX, CONTACT_LIMITS, ContactError } from "./model.ts";

export interface ContactCodeBody {
  /** The inviter engine's direct `https://` origin, or C3 key-dialed `vxp2p://<engineId>`. */
  origin: string;
  /** SHA-256 of the direct listener's TLS certificate (hex): required for `https://`, omitted for relay-only `vxp2p://`. */
  certPin?: string;
  /** Optional C3 relay origin (required when `origin` is `vxp2p://...`; optional fallback alongside direct `https://`). */
  relayUrl?: string;
  /** Optional SHA-256 certificate pin for a self-signed C3 relay. */
  relayCertPin?: string;
  engineId: string;
  publicKey: string;
  /** The inviting account on that engine. */
  accountId: string;
  displayName: string;
  inviteId: string;
  /** The one-time secret (base64url, 32 bytes). */
  secret: string;
  note?: string;
}

export const newInviteId = (): string => `ci_${randomBytes(12).toString("base64url")}`;
export const newContactId = (): string => `ct_${randomBytes(16).toString("base64url")}`;
export const newContactGroupInviteId = (): string => `cgi_${randomBytes(12).toString("base64url")}`;
export const newContactSecret = (): string => randomBytes(32).toString("base64url");
export const digestContactSecret = (secret: string): string => createHash("sha256").update(`voxloom.contact-invite.v1\n${secret}`, "utf8").digest("hex");
const checksumOf = (payload: string): string => createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 8);

/** Constant-time comparison of a presented secret with the stored digest. */
export function contactSecretMatches(secret: string, digest: string): boolean {
  const a = Buffer.from(digestContactSecret(secret), "hex");
  const b = Buffer.from(digest, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]", "u");
/** A display name or note as it may be stored and shown: trimmed, no control characters, bounded. Null when unusable. */
export function cleanText(value: unknown, max: number, allowEmpty = false): string | null {
  if (typeof value !== "string") return null;
  const text = value.normalize("NFC").trim();
  if ((!allowEmpty && text === "") || text.length > max || CONTROL.test(text)) return null;
  return text;
}

export function encodeContactCode(body: ContactCodeBody): string {
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    o: body.origin,
    ...(body.certPin === undefined ? {} : { p: body.certPin }),
    ...(body.relayUrl === undefined ? {} : { r: body.relayUrl }),
    ...(body.relayCertPin === undefined ? {} : { rp: body.relayCertPin }),
    e: body.engineId, k: body.publicKey, a: body.accountId, n: body.displayName, i: body.inviteId, s: body.secret,
    ...(body.note === undefined ? {} : { m: body.note }),
  }), "utf8").toString("base64url");
  return `${CONTACT_CODE_PREFIX}${payload}_${checksumOf(payload)}`;
}

const bad = (message: string): never => { throw new ContactError("invalid_request", "invalid_code", message); };
const KEYS = ["v", "o", "p", "r", "rp", "e", "k", "a", "n", "i", "s", "m"];

/** Reads a card; throws `invalid_code` for anything that is not exactly what {@link encodeContactCode} makes (a typo, a cut, a changed field). */
export function decodeContactCode(raw: unknown): ContactCodeBody {
  if (typeof raw !== "string") return bad("The contact card must be a string.");
  const code = raw.trim().replace(/\s+/gu, "");
  if (!code.startsWith(CONTACT_CODE_PREFIX) || code.length > 3_072) return bad("That is not a contact card.");
  const rest = code.slice(CONTACT_CODE_PREFIX.length);
  const cut = rest.lastIndexOf("_");
  if (cut < 1) return bad("The contact card is incomplete.");
  const payload = rest.slice(0, cut);
  const sum = rest.slice(cut + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[0-9a-f]{8}$/u.test(sum) || checksumOf(payload) !== sum) return bad("The contact card is damaged: copy it again in full.");
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>; } catch { return bad("The contact card is damaged."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || parsed.v !== 1 || Object.keys(parsed).some(key => !KEYS.includes(key))) return bad("This contact card is not understood by this version.");
  const { o, p, r, rp, e, k, a, n, i, s, m } = parsed;
  if (!isEngineId(e) || !isPublicKey(k)) return bad("The contact card names no valid engine.");
  const relayUrl = r === undefined ? undefined : normalizeRelayUrl(r) ?? undefined;
  if (r !== undefined && relayUrl === undefined) return bad("The contact card names no valid relay address.");
  const relayCertPin = rp === undefined ? undefined : normalizeRelayCertPin(rp);
  if (rp !== undefined && relayCertPin === undefined) return bad("The contact card carries no valid relay certificate pin.");
  const p2pEngine = parseP2pOrigin(o);
  let normalizedOrigin: string;
  let pin: string | undefined;
  if (p2pEngine !== null) {
    if (p2pEngine !== e || relayUrl === undefined) return bad("The contact card names no valid address.");
    normalizedOrigin = o as string;
    if (p !== undefined) {
      const checkedPin = typeof p === "string" ? normalizeCertPin(p) : null;
      if (checkedPin === null) return bad("The contact card carries no certificate pin.");
      pin = checkedPin;
    }
  } else {
    let origin: URL | null = null;
    try { origin = typeof o === "string" ? new URL(o) : null; } catch { origin = null; }
    if (origin === null || origin.protocol !== "https:" || origin.origin !== o) return bad("The contact card names no valid address.");
    const checkedPin = typeof p === "string" ? normalizeCertPin(p) : null;
    if (checkedPin === null) return bad("The contact card carries no certificate pin.");
    normalizedOrigin = origin.origin;
    pin = checkedPin;
  }
  if (typeof a !== "string" || !new RegExp(CONTACT_LIMITS.accountIdPattern, "u").test(a)) return bad("The contact card names no valid account.");
  const displayName = cleanText(n, CONTACT_LIMITS.displayNameMaxChars);
  if (displayName === null) return bad("The contact card names no valid person.");
  if (typeof i !== "string" || !new RegExp(CONTACT_LIMITS.inviteIdPattern, "u").test(i)) return bad("The contact card names no valid invitation.");
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(s)) return bad("The contact card has no valid secret.");
  let note: string | undefined;
  if (m !== undefined) {
    const cleaned = cleanText(m, CONTACT_LIMITS.noteMaxChars);
    if (cleaned === null) return bad("The contact card's note is not valid.");
    note = cleaned;
  }
  return {
    origin: normalizedOrigin,
    ...(pin === undefined ? {} : { certPin: pin }),
    ...(relayUrl === undefined ? {} : { relayUrl }),
    ...(relayCertPin === undefined ? {} : { relayCertPin }),
    engineId: e, publicKey: k, accountId: a, displayName, inviteId: i, secret: s, ...(note === undefined ? {} : { note }),
  };
}

// ---- link authentication -------------------------------------------------------------------------------------------------------

export const CONTACT_AUTH_SCHEME = "VoxContact";
export interface ContactAuthParts { engineId: string; at: number; nonce: string; signature: string }
const NONCE = /^[A-Za-z0-9_-]{16,32}$/u;

/** What an engine signs to call the contact link of `audience` about `subject` (an invitation id or the callee's contact id). */
export const contactAuthPayload = (input: { audience: string; subject: string; method: string; path: string; at: number; nonce: string }): string =>
  ["voxloom.contact-link.v1", input.audience, input.subject, input.method.toUpperCase(), input.path, String(input.at), input.nonce].join("\n");

/** The `Authorization` value of a contact-link request this engine makes. */
export function signContactAuth(identity: EngineIdentity, input: { audience: string; subject: string; method: string; path: string; at: number }): string {
  const nonce = randomBytes(12).toString("base64url");
  return `${CONTACT_AUTH_SCHEME} v1.${identity.id}.${input.at}.${nonce}.${identity.sign(contactAuthPayload({ ...input, nonce }))}`;
}

export function parseContactAuth(header: string | null): ContactAuthParts | null {
  const match = /^VoxContact v1\.(eng_[A-Za-z0-9_-]{22})\.(\d{10,16})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{86})$/u.exec(header ?? "");
  if (match === null || !NONCE.test(match[3]!)) return null;
  return { engineId: match[1]!, at: Number(match[2]), nonce: match[3]!, signature: match[4]! };
}

export const verifyContactAuth = (publicKey: string, parts: ContactAuthParts, input: { audience: string; subject: string; method: string; path: string }): boolean =>
  verifySignature(publicKey, contactAuthPayload({ ...input, at: parts.at, nonce: parts.nonce }), parts.signature);
