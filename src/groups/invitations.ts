/**
 * Invitations to a group for another person (G5, design 2026-11-25-group-chat.md section 1, "Consent").
 *
 * An invitation is created by the group's home and travels as ONE opaque string, the code: the home's public address and certificate pin, its engine id
 * and key, the group, the invitation and a one-time secret. The home keeps only the secret's digest; the log shows the invitation (never the secret).
 * The invitee's engine reads the code, connects to the home over pinned TLS and proves it holds the secret. Pure functions only: no network, no clock.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalJson, isEngineId, isPublicKey, verifySignature, type EngineIdentity } from "./identity.ts";
import { GroupError, INVITATION_LIMITS, type AgentRef, type GroupInvitation, type JoinConsent, type JoinStatement } from "./model.ts";
import { normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";
import { normalizeRelayCertPin, normalizeRelayUrl, parseP2pOrigin } from "../p2p/crypto.ts";

export const INVITATION_CODE_PREFIX = "vxgi1_";
const DAY_MS = 86_400_000;

/** What the code carries. Short keys keep the string copyable. */
export interface InvitationCodeBody {
  /** The home's public origin (`https://...`) or C3 key-dialed origin (`vxp2p://<engineId>`). */
  origin: string;
  /** SHA-256 of the home's TLS certificate (hex): required for direct `https://` links; omitted for relay-only `vxp2p://` links. */
  certPin?: string;
  /** Optional C3 relay URL (required when `origin` is `vxp2p://...`; optional fallback alongside direct `https://`). */
  relayUrl?: string;
  /** Optional SHA-256 pin for a self-signed relay TLS certificate. */
  relayCertPin?: string;
  /** The home's engine id and Ed25519 public key. */
  engineId: string;
  publicKey: string;
  groupId: string;
  invitationId: string;
  /** The one-time secret (base64url). */
  secret: string;
}

export const newInvitationId = (): string => `inv_${randomBytes(12).toString("base64url")}`;
export const newInvitationSecret = (): string => randomBytes(32).toString("base64url");
export const digestSecret = (secret: string): string => createHash("sha256").update(`voxloom.group-invitation.v1\n${secret}`, "utf8").digest("hex");
const checksumOf = (payload: string): string => createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 8);

export function encodeInvitationCode(body: InvitationCodeBody): string {
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    o: body.origin,
    ...(body.certPin === undefined ? {} : { p: body.certPin }),
    ...(body.relayUrl === undefined ? {} : { r: body.relayUrl }),
    ...(body.relayCertPin === undefined ? {} : { rp: body.relayCertPin }),
    e: body.engineId,
    k: body.publicKey,
    g: body.groupId,
    i: body.invitationId,
    s: body.secret,
  }), "utf8").toString("base64url");
  return `${INVITATION_CODE_PREFIX}${payload}_${checksumOf(payload)}`;
}

const bad = (message: string): never => { throw new GroupError("invalid_request", "invalid_code", message); };

/** Reads a code; throws `invalid_code` for anything that is not exactly what {@link encodeInvitationCode} makes (a typo, a cut, a tampered field). */
export function decodeInvitationCode(raw: unknown): InvitationCodeBody {
  if (typeof raw !== "string") return bad("The invitation code must be a string.");
  const code = raw.trim().replace(/\s+/gu, "");
  if (!code.startsWith(INVITATION_CODE_PREFIX) || code.length > 2_048) return bad("That is not a group invitation code.");
  const rest = code.slice(INVITATION_CODE_PREFIX.length);
  const cut = rest.lastIndexOf("_");
  if (cut < 1) return bad("The invitation code is incomplete.");
  const payload = rest.slice(0, cut);
  const sum = rest.slice(cut + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[0-9a-f]{8}$/u.test(sum) || checksumOf(payload) !== sum) return bad("The invitation code is damaged: copy it again in full.");
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>; } catch { return bad("The invitation code is damaged."); }
  if (typeof parsed !== "object" || parsed === null || parsed.v !== 1 || Object.keys(parsed).some(key => !["v", "o", "p", "r", "rp", "e", "k", "g", "i", "s"].includes(key))) return bad("This invitation code is not understood by this version.");
  const { o, p, r, rp, e, k, g, i, s } = parsed;
  if (!isEngineId(e) || !isPublicKey(k)) return bad("The invitation names no valid engine.");
  const relayUrl = r === undefined ? undefined : normalizeRelayUrl(r) ?? undefined;
  if (r !== undefined && relayUrl === undefined) return bad("The invitation names no valid relay address.");
  const relayCertPin = rp === undefined ? undefined : normalizeRelayCertPin(rp);
  if (rp !== undefined && relayCertPin === undefined) return bad("The invitation carries no valid relay certificate pin.");
  const p2pEngine = parseP2pOrigin(o);
  let normalizedOrigin: string;
  let pin: string | undefined;
  if (p2pEngine !== null) {
    if (p2pEngine !== e || relayUrl === undefined) return bad("The invitation names no valid address.");
    normalizedOrigin = o as string;
    if (p !== undefined) {
      const checkedPin = typeof p === "string" ? normalizeCertPin(p) : null;
      if (checkedPin === null) return bad("The invitation carries no certificate pin.");
      pin = checkedPin;
    }
  } else {
    let origin: URL | null = null;
    try { origin = typeof o === "string" ? new URL(o) : null; } catch { origin = null; }
    const checkedPin = typeof p === "string" ? normalizeCertPin(p) : null;
    if (origin === null || origin.protocol !== "https:" || origin.origin !== o) return bad("The invitation names no valid address.");
    if (checkedPin === null) return bad("The invitation carries no certificate pin.");
    normalizedOrigin = origin.origin;
    pin = checkedPin;
  }
  if (typeof g !== "string" || !/^[A-Za-z0-9_-]{26}$/u.test(g) || typeof i !== "string" || !new RegExp(INVITATION_LIMITS.idPattern, "u").test(i)) return bad("The invitation names no valid group.");
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(s)) return bad("The invitation has no valid secret.");
  return {
    origin: normalizedOrigin,
    ...(pin === undefined ? {} : { certPin: pin }),
    ...(relayUrl === undefined ? {} : { relayUrl }),
    ...(relayCertPin === undefined ? {} : { relayCertPin }),
    engineId: e, publicKey: k, groupId: g, invitationId: i, secret: s,
  };
}

/** Constant-time comparison of a presented secret with the stored digest. */
export function secretMatches(secret: string, digest: string): boolean {
  const a = Buffer.from(digestSecret(secret), "hex");
  const b = Buffer.from(digest, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The instant an invitation made at `now` ends: `days` of life, defaulted and bounded. */
export function expiryOf(now: number, days: unknown, reusable = false): number {
  const maxDays = reusable ? INVITATION_LIMITS.reusableMaxDays : INVITATION_LIMITS.maxDays;
  if (days === undefined) return now + (reusable ? INVITATION_LIMITS.reusableMaxDays : INVITATION_LIMITS.defaultDays) * DAY_MS;
  if (typeof days !== "number" || !Number.isFinite(days) || days <= 0 || days > maxDays) throw new GroupError("invalid_request", "invalid_expiry", `expiresInDays must be more than 0 and at most ${maxDays}.`);
  return now + Math.round(days * DAY_MS);
}

export type InvitationRefusalReason = "invitation_used" | "invitation_declined" | "invitation_revoked" | "invitation_expired";
/** Why a code cannot be used now, by its distinct reason; null when it can. */
export function invitationRefusal(invitation: Pick<GroupInvitation, "state" | "expiresAt">, now: number): { reason: InvitationRefusalReason; message: string } | null {
  if (invitation.state === "used") return { reason: "invitation_used", message: "This invitation was already used." };
  if (invitation.state === "declined") return { reason: "invitation_declined", message: "This invitation was declined." };
  if (invitation.state === "revoked") return { reason: "invitation_revoked", message: "The group's admin withdrew this invitation." };
  if (now > invitation.expiresAt) return { reason: "invitation_expired", message: "This invitation has expired. Ask the group's admin for a new one." };
  return null;
}

// ---- the invitee's consent ------------------------------------------------------------------------------------------------------

export const joinStatementPayload = (statement: JoinStatement): string => `voxloom.group-join.v1\n${canonicalJson({ ...statement, agents: statement.agents.map(agent => ({ ownerAccountId: agent.ownerAccountId, agentId: agent.agentId })) })}`;
export const signJoin = (identity: EngineIdentity, statement: JoinStatement): JoinConsent => ({ statement, signature: identity.sign(joinStatementPayload(statement)) });
export const verifyJoin = (publicKey: string, consent: JoinConsent): boolean => verifySignature(publicKey, joinStatementPayload(consent.statement), consent.signature);

/** A statement well formed as far as its shape goes (the engine and signature are checked against the key). */
export function parseJoinStatement(value: unknown): JoinStatement | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const allowed = ["groupId", "invitationId", "engineId", "accountId", "displayName", "agents", "humanOnly"];
  if (Object.keys(record).some(key => !allowed.includes(key))) return null;
  if (typeof record.groupId !== "string" || typeof record.invitationId !== "string" || !isEngineId(record.engineId) || typeof record.accountId !== "string" || record.accountId === "" || record.accountId.length > 128) return null;
  if (typeof record.displayName !== "string" || record.displayName.trim() === "" || record.displayName.length > 120 || typeof record.humanOnly !== "boolean") return null;
  if (!Array.isArray(record.agents) || record.agents.length > 16) return null;
  const agents: AgentRef[] = [];
  for (const item of record.agents) {
    if (typeof item !== "object" || item === null) return null;
    const agent = item as Record<string, unknown>;
    if (typeof agent.ownerAccountId !== "string" || typeof agent.agentId !== "string") return null;
    agents.push({ ownerAccountId: agent.ownerAccountId, agentId: agent.agentId });
  }
  return { groupId: record.groupId, invitationId: record.invitationId, engineId: record.engineId, accountId: record.accountId, displayName: record.displayName, agents, humanOnly: record.humanOnly };
}
