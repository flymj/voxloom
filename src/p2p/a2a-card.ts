/**
 * Unified P2P A2A Agent Card (`vxa1_…`). Pure codec: no network, no clock, no store.
 *
 * One copyable string that carries everything needed to import and call a shared Agent over the unified
 * P2P relay (fixed external relay or the exporter's built-in local HTTP relay), with zero exporter
 * re-approval after import. The payload travels inside an E2E-encrypted tunnel (Ed25519 + X25519 + AES-256-GCM).
 */
import { createHash } from "node:crypto";
import { isEngineId, isPublicKey } from "../groups/identity.ts";
import { normalizeRelayCertPin, normalizeRelayUrl, p2pOriginOf } from "./crypto.ts";

export const A2A_CARD_PREFIX = "vxa1_";
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const BEARER_KEY_RE = /^vlu_[A-Za-z0-9_-]{43}$/u;
const CONTROL_RE = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]", "u");
const ALLOWED_KEYS = ["v", "n", "a", "e", "k", "r", "rp", "t"];

export interface A2aCardBody {
  name: string;
  agentId: string;
  engineId: string;
  publicKey: string;
  relayUrl: string;
  relayCertPin?: string;
  key: string;
}

const checksumOf = (payload: string): string =>
  createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 8);

export function p2pA2aCardUrl(engineId: string, agentId: string): string {
  if (!isEngineId(engineId)) throw new Error("Invalid engineId for P2P A2A URL.");
  if (!AGENT_ID_RE.test(agentId)) throw new Error("Invalid agentId for P2P A2A URL.");
  return `${p2pOriginOf(engineId)}/a2a/agents/${encodeURIComponent(agentId)}`;
}

/** Parses `vxp2p://<engineId>/a2a/agents/<agentId>[/.well-known/agent-card.json]` while preserving case on base64url engineId. */
export function parseP2pA2aUrl(raw: string): { engineId: string; agentId: string; authority: string; pathname: string } | null {
  if (typeof raw !== "string" || raw.length > 2_048) return null;
  const match = /^vxp2p:\/\/(eng_[A-Za-z0-9_-]{22})(\/a2a\/agents\/([^/?#\s]+?)(?:\/\.well-known\/agent-card\.json)?)\/?$/u.exec(raw.trim());
  if (match === null) return null;
  const engineId = match[1]!;
  const pathname = match[2]!;
  let agentId: string;
  try { agentId = decodeURIComponent(match[3]!); } catch { return null; }
  if (!isEngineId(engineId) || !AGENT_ID_RE.test(agentId)) return null;
  return { engineId, agentId, authority: `vxp2p://${engineId}`, pathname };
}

/** Returns `vxp2p://<engineId>` for `vxp2p://` URLs (where WHATWG `URL.origin` is `"null"`), or `url.origin` for http(s). */
export function a2aAuthorityOf(url: URL): string {
  if (url.protocol === "vxp2p:") return `vxp2p://${url.host}`;
  return url.origin;
}

export function encodeA2aCard(body: A2aCardBody): string {
  const relayUrl = normalizeRelayUrl(body.relayUrl);
  if (relayUrl === null) throw new Error("Invalid relayUrl for A2A card.");
  const relayCertPin = body.relayCertPin === undefined ? undefined : normalizeRelayCertPin(body.relayCertPin);
  if (body.relayCertPin !== undefined && relayCertPin === undefined) throw new Error("Invalid relayCertPin for A2A card.");
  const name = body.name.normalize("NFC").trim().slice(0, 80);
  if (name === "" || CONTROL_RE.test(name)) throw new Error("Invalid name for A2A card.");
  if (!AGENT_ID_RE.test(body.agentId)) throw new Error("Invalid agentId for A2A card.");
  if (!isEngineId(body.engineId) || !isPublicKey(body.publicKey)) throw new Error("Invalid engine identity for A2A card.");
  if (!BEARER_KEY_RE.test(body.key)) throw new Error("Invalid key for A2A card.");
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    n: name,
    a: body.agentId,
    e: body.engineId,
    k: body.publicKey,
    r: relayUrl,
    ...(relayCertPin === undefined ? {} : { rp: relayCertPin }),
    t: body.key,
  }), "utf8").toString("base64url");
  return `${A2A_CARD_PREFIX}${payload}_${checksumOf(payload)}`;
}

export function decodeA2aCard(raw: unknown): A2aCardBody {
  const bad = (message: string): never => { throw new Error(message); };
  if (typeof raw !== "string") return bad("Agent card must be a string.");
  const code = raw.trim().replace(/\s+/gu, "");
  if (!code.startsWith(A2A_CARD_PREFIX) || code.length > 4_096) return bad("That is not a Flybots Agent card.");
  const rest = code.slice(A2A_CARD_PREFIX.length);
  const cut = rest.lastIndexOf("_");
  if (cut < 1) return bad("The Agent card is incomplete.");
  const payload = rest.slice(0, cut);
  const sum = rest.slice(cut + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[0-9a-f]{8}$/u.test(sum) || checksumOf(payload) !== sum) {
    return bad("The Agent card is damaged: copy it again in full.");
  }
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>; } catch {
    return bad("The Agent card is damaged.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || parsed.v !== 1 || Object.keys(parsed).some(key => !ALLOWED_KEYS.includes(key))) {
    return bad("This Agent card is not understood by this version.");
  }
  const { n, a, e, k, r, rp, t } = parsed;
  if (typeof n !== "string" || n.normalize("NFC").trim() === "" || n.normalize("NFC").trim().length > 80 || CONTROL_RE.test(n)) {
    return bad("The Agent card has no valid name.");
  }
  if (typeof a !== "string" || !AGENT_ID_RE.test(a)) return bad("The Agent card has no valid agent id.");
  if (!isEngineId(e) || !isPublicKey(k)) return bad("The Agent card has no valid engine identity.");
  const relayUrl = normalizeRelayUrl(r);
  if (relayUrl === null) return bad("The Agent card has no valid relay address.");
  const relayCertPin = rp === undefined ? undefined : normalizeRelayCertPin(rp);
  if (rp !== undefined && relayCertPin === undefined) return bad("The Agent card has no valid relay certificate pin.");
  if (typeof t !== "string" || !BEARER_KEY_RE.test(t)) return bad("The Agent card has no valid access key.");
  return {
    name: n.normalize("NFC").trim(),
    agentId: a,
    engineId: e,
    publicKey: k,
    relayUrl,
    ...(relayCertPin === undefined ? {} : { relayCertPin }),
    key: t,
  };
}
