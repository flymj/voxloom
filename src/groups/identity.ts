/**
 * Engine identity and signatures for the group chat (G2, design 2026-11-25-group-chat.md sections 1 and 2).
 *
 * - An engine has a stable `engineId` and one Ed25519 key pair per data directory (`<data>/control/instance-key`, mode 0600, created once).
 * - The AUTHOR's engine signs every group event: `(groupId, eventId, type, canonical body hash)` plus the author, so a home cannot swap the
 *   author of an event it relays. A replica verifies against the engine keys the log itself records.
 * - A person link is a statement "these accounts are one person", signed by EACH listed engine for its own account.
 * Pure functions plus one file: no network, no clock.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { publishFileExclusive } from "../storage/publish-exclusive.ts";
import { dirname } from "node:path";

export const ENGINE_ID_PATTERN = /^eng_[A-Za-z0-9_-]{22}$/u;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const SIG_PATTERN = /^[A-Za-z0-9_-]{86}$/u;

export interface EngineInfo { id: string; publicKey: string; fingerprint: string }
export interface EngineIdentity extends EngineInfo {
  /** A base64url Ed25519 signature of `message`. */
  sign(message: string): string;
}

/** `xxxx-xxxx-xxxx-xxxx`: the first 64 bits of SHA-256 over the raw public key, to compare by eye. */
export function fingerprintOf(publicKey: string): string {
  const hex = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16);
  return hex.match(/.{4}/gu)!.join("-");
}

const publicKeyObject = (publicKey: string): KeyObject => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });

export const isEngineId = (value: unknown): value is string => typeof value === "string" && ENGINE_ID_PATTERN.test(value);
export const isPublicKey = (value: unknown): value is string => typeof value === "string" && KEY_PATTERN.test(value);

/** Verifies a signature; false for any malformed input (never throws). */
export function verifySignature(publicKey: string, message: string, signature: string): boolean {
  if (!isPublicKey(publicKey) || typeof signature !== "string" || !SIG_PATTERN.test(signature)) return false;
  try { return verify(null, Buffer.from(message, "utf8"), publicKeyObject(publicKey), Buffer.from(signature, "base64url")); } catch { return false; }
}

function identityOf(id: string, privateKey: KeyObject, publicKey: string): EngineIdentity {
  return { id, publicKey, fingerprint: fingerprintOf(publicKey), sign: message => sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64url") };
}

/** An identity that lives only in memory (tests). */
export function createEngineIdentity(id: string = `eng_${randomBytes(16).toString("base64url")}`): EngineIdentity {
  const pair = generateKeyPairSync("ed25519");
  return identityOf(id, pair.privateKey, String(pair.publicKey.export({ format: "jwk" }).x));
}

interface KeyFile { v: 1; id: string; privateKey: string; publicKey: string }

/** Reads the engine identity of a data directory, creating it once (atomically, 0600). A file that does not parse is an error, never silently replaced. */
export function loadEngineIdentity(file: string): EngineIdentity {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const pair = generateKeyPairSync("ed25519");
    const document: KeyFile = { v: 1, id: `eng_${randomBytes(16).toString("base64url")}`, privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), publicKey: String(pair.publicKey.export({ format: "jwk" }).x) };
    const temp = `${file}.${process.pid}.tmp`;
    const serialized = JSON.stringify(document);
    writeFileSync(temp, serialized, { mode: 0o600 });
    // Publish without overwriting: hard link where supported, or O_CREAT|O_EXCL on filesystems without hard links.
    try { publishFileExclusive(temp, file, serialized, 0o600); } catch { /* another process won */ }
    try { unlinkSync(temp); } catch { /* already gone */ }
  }
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<KeyFile>;
  if (parsed.v !== 1 || !isEngineId(parsed.id) || !isPublicKey(parsed.publicKey) || typeof parsed.privateKey !== "string") throw new Error(`The engine key file ${file} is not valid.`);
  const privateKey = createPrivateKey({ key: Buffer.from(parsed.privateKey, "base64"), format: "der", type: "pkcs8" });
  const derived = String(createPublicKey(privateKey).export({ format: "jwk" }).x);
  if (derived !== parsed.publicKey) throw new Error(`The engine key file ${file} does not match its public key.`);
  return identityOf(parsed.id, privateKey, parsed.publicKey);
}

// ---- canonical form -----------------------------------------------------------------------------------------------------------

/** JSON with object keys sorted at every level and `undefined` members dropped: the same value always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("canonicalJson: a number must be finite");
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}
export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * Body members the AUTHOR cannot know when it signs, so they are not signed: the home fills them in. Only `turn.ended.messageSeq`:
 * a member engine proposes its Agent's reply and the end of the turn together and the home decides where the reply lands in the order.
 */
export const UNSIGNED_BODY_KEYS: Readonly<Record<string, readonly string[]>> = { "turn.ended": ["messageSeq"] };

export function bodyHash(type: string, body: unknown): string {
  // G5: a message the home sent without its content (history `from_join`) carries the hash its author signed.
  if ((type === "message.posted" || type === "message.edited") && body !== null && typeof body === "object") {
    const redacted = (body as { redacted?: { bodyHash?: unknown } }).redacted;
    if (typeof redacted?.bodyHash === "string" && /^[0-9a-f]{64}$/u.test(redacted.bodyHash)) return redacted.bodyHash;
  }
  const skip = UNSIGNED_BODY_KEYS[type] ?? [];
  const clean = body !== null && typeof body === "object" && !Array.isArray(body) && skip.length > 0
    ? Object.fromEntries(Object.entries(body as Record<string, unknown>).filter(([key]) => !skip.includes(key))) : body;
  return sha256Hex(canonicalJson(clean));
}

export interface SignableEvent { groupId: string; eventId: string; type: string; body: unknown; author: unknown }

/** What an engine signs for one event: group, event id, type and body hash (design), plus the author so it cannot be swapped. */
export const eventSignaturePayload = (event: SignableEvent): string =>
  ["voxloom.group-event.v1", event.groupId, event.eventId, event.type, bodyHash(event.type, event.body), canonicalJson(event.author)].join("\n");

export const signEvent = (identity: EngineIdentity, event: SignableEvent): string => identity.sign(eventSignaturePayload(event));
export const verifyEvent = (publicKey: string, event: SignableEvent & { sig?: string }): boolean => event.sig !== undefined && verifySignature(publicKey, eventSignaturePayload(event), event.sig);

// ---- link authentication (G6) ---------------------------------------------------------------------------------------------------

/** How long a signed request stays valid, either side of the verifier's clock. */
export const LINK_AUTH_WINDOW_MS = 5 * 60_000;
export interface LinkAuthParts { engineId: string; at: number; nonce: string; signature: string }
const NONCE = /^[A-Za-z0-9_-]{16,32}$/u;
/** What a member engine signs to call a group link: who is called (the audience), which group, which request, when. Term independent: no home token is involved. */
export const linkAuthPayload = (input: { audience: string; groupId: string; method: string; path: string; at: number; nonce: string }): string =>
  ["voxloom.group-link.v1", input.audience, input.groupId, input.method.toUpperCase(), input.path, String(input.at), input.nonce].join("\n");
/** The `Authorization` value of a request this engine makes to `audience` (the engine id of the home or peer it calls). */
export function signLinkAuth(identity: EngineIdentity, input: { audience: string; groupId: string; method: string; path: string; at: number }): string {
  const nonce = randomBytes(12).toString("base64url");
  return `VoxEngine v1.${identity.id}.${input.at}.${nonce}.${identity.sign(linkAuthPayload({ ...input, nonce }))}`;
}
export function parseLinkAuth(header: string | null): LinkAuthParts | null {
  const match = /^VoxEngine v1\.(eng_[A-Za-z0-9_-]{22})\.(\d{10,16})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{86})$/u.exec(header ?? "");
  if (match === null || !NONCE.test(match[3]!)) return null;
  return { engineId: match[1]!, at: Number(match[2]), nonce: match[3]!, signature: match[4]! };
}
export const verifyLinkAuth = (publicKey: string, parts: LinkAuthParts, input: { audience: string; groupId: string; method: string; path: string }): boolean =>
  verifySignature(publicKey, linkAuthPayload({ ...input, at: parts.at, nonce: parts.nonce }), parts.signature);

// ---- person links ---------------------------------------------------------------------------------------------------------------

export interface LinkedAccount { engineId: string; accountId: string }
export interface PersonLink { personId: string; accounts: LinkedAccount[] }
/** One engine's signature of a person link, with the key it signs with (the verifier pins the key on first sight). */
export interface PersonLinkSignature { engineId: string; publicKey: string; signature: string }
export interface SignedPersonLink { link: PersonLink; signatures: PersonLinkSignature[] }

export const PERSON_LINK_LIMITS = { accountsMax: 8, personIdPattern: /^[A-Za-z0-9_-]{8,64}$/u, accountIdPattern: /^[A-Za-z0-9._:-]{1,128}$/u } as const;

/** A well-formed link, normalised (accounts sorted by engine): one account per engine, at least two engines. Null when malformed. */
export function parsePersonLink(value: unknown): PersonLink | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== "personId" && key !== "accounts")) return null;
  if (typeof record.personId !== "string" || !PERSON_LINK_LIMITS.personIdPattern.test(record.personId)) return null;
  if (!Array.isArray(record.accounts) || record.accounts.length < 2 || record.accounts.length > PERSON_LINK_LIMITS.accountsMax) return null;
  const accounts: LinkedAccount[] = [];
  for (const item of record.accounts) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (Object.keys(entry).some(key => key !== "engineId" && key !== "accountId")) return null;
    if (!isEngineId(entry.engineId) || typeof entry.accountId !== "string" || !PERSON_LINK_LIMITS.accountIdPattern.test(entry.accountId)) return null;
    accounts.push({ engineId: entry.engineId, accountId: entry.accountId });
  }
  if (new Set(accounts.map(account => account.engineId)).size !== accounts.length) return null;
  return { personId: record.personId, accounts: accounts.sort((a, b) => a.engineId < b.engineId ? -1 : 1) };
}

export const personLinkPayload = (link: PersonLink): string => `voxloom.person-link.v1\n${canonicalJson({ personId: link.personId, accounts: link.accounts })}`;
export const signPersonLink = (identity: EngineIdentity, link: PersonLink): PersonLinkSignature => ({ engineId: identity.id, publicKey: identity.publicKey, signature: identity.sign(personLinkPayload(link)) });

export type PersonLinkVerdict = { ok: true; keys: Record<string, string> } | { ok: false; reason: "malformed" | "unsigned_engine" | "bad_signature" | "engine_key_mismatch" };

/**
 * Every listed engine must have signed the statement. `pinned` gives the key already trusted for an engine (own key, keys met before);
 * a signature made with another key is refused. An engine met for the first time is trusted on first use: the owner's client, which holds
 * every owner key, is the one that carries the statement between engines.
 */
export function verifyPersonLink(link: PersonLink, signatures: readonly PersonLinkSignature[], pinned: (engineId: string) => string | undefined): PersonLinkVerdict {
  const keys: Record<string, string> = {};
  for (const account of link.accounts) {
    const signature = signatures.find(item => item.engineId === account.engineId);
    if (signature === undefined) return { ok: false, reason: "unsigned_engine" };
    if (!isPublicKey(signature.publicKey)) return { ok: false, reason: "malformed" };
    const known = pinned(account.engineId);
    if (known !== undefined && known !== signature.publicKey) return { ok: false, reason: "engine_key_mismatch" };
    if (!verifySignature(signature.publicKey, personLinkPayload(link), signature.signature)) return { ok: false, reason: "bad_signature" };
    keys[account.engineId] = signature.publicKey;
  }
  return { ok: true, keys };
}
