/**
 * Contacts (C1–C4 of Flybots design 2026-12-10-p2p-contacts.md): the owner's side and the link side of one engine.
 *
 * - C1: Contact cards (`vxc1_…`), two-way pairing, signed `VoxContact v1` calls.
 * - Direct chat: 1-click idempotent 1:1 DM group per active contact, working both ways (even when one side has no public IP,
 *   and across NAT when C3 relay is enabled).
 * - C2: Per-contact Agent grants (`allowGroupInvites`, local Agents + daily run budgets) and A2A 1.0 JSON-RPC/SSE carried
 *   directly over the signed contact link (no 14-day bearer keys).
 * - C3: Key-dialed cards and links (`vxp2p://<engineId>` + E2E-encrypted relay) with automatic direct-then-relay dialing.
 * - C4: Group invitations sent, received, accepted, and declined directly over the contact link.
 */
import { isIP } from "node:net";
import { createPinnedTlsFetch, normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";
import { isDisallowedSpecialAddress, isLoopback, resolveAndCheckOutboundUrl } from "../accounts/personal-tools/net-policy.ts";
import type { PersonalAgentView } from "../accounts/personal-tools/http-contract.ts";
import { decodeInvitationCode } from "../groups/invitations.ts";
import { GroupError } from "../groups/model.ts";
import { fingerprintOf, isEngineId, isPublicKey, type EngineIdentity } from "../groups/identity.ts";
import { isP2pOrigin, normalizeRelayCertPin, normalizeRelayUrl, p2pOriginOf } from "../p2p/crypto.ts";
import {
  cleanText, contactSecretMatches, decodeContactCode, digestContactSecret, encodeContactCode, newContactGroupInviteId, newContactId, newContactSecret, newInviteId,
  parseContactAuth, signContactAuth, verifyContactAuth, type ContactCodeBody,
} from "./card.ts";
import {
  CONTACT_LIMITS, CONTACT_LINK_PATH, ContactError,
  type ContactAgentGrantInput, type ContactChatResult, type ContactCodePreview, type ContactGrantsView, type ContactGroupInviteKind,
  type ContactGroupInviteState, type ContactGroupInviteView, type ContactInviteCreated, type ContactInviteView, type ContactPeerAgentView,
  type ContactState, type ContactView, type PeerState,
} from "./model.ts";
import { createContactLinkHandler } from "./link-server.ts";
import { utcDayKey, type ContactGroupInviteRow, type ContactRow, type ContactStore, type StoredAgentGrant } from "./store.ts";

const DAY_MS = 86_400_000;
/** Contacts asked in one background pass; the next one goes on after them. */
const ACTIVE_PER_PASS = 50;
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

export interface ContactPeerAddress {
  origin: string;
  certPin?: string | null;
  /** The IP the address policy approved for `origin`: the TCP connection goes there and nowhere else (no second DNS lookup). */
  resolvedAddress?: string;
  /** C3: target engine identity for key-dialed E2E relay fallback or relay-only dialing. */
  engineId?: string;
  publicKey?: string;
  relayUrl?: string | null;
  relayCertPin?: string | null;
}

export interface ContactGroupPort {
  hasLiveGroup(accountId: string, groupId: string): boolean;
  groupName(accountId: string, groupId: string): string | null;
  createDmGroup(accountId: string, name: string): { groupId: string };
  /** The direct chat this person had here with them before, when only the two are in it: friends again go on where they were. */
  directGroupWith?(accountId: string, peer: { engineId: string; accountId: string }, namedBy: string): string | null;
  createInvitation(accountId: string, groupId: string, input: { note?: string; expiresInDays?: number }, relayUrl?: string): { invitationId: string; code: string; expiresAt: number };
  revokeInvitation(accountId: string, groupId: string, invitationId: string): void;
  acceptInvitation(accountId: string, input: { code: string; agents: Array<{ ownerAccountId: string; agentId: string }>; asHumanOnly?: boolean }): Promise<{ groupId: string; joinSeq: number; history: "all" | "from_join" }>;
  declineInvitation(accountId: string, input: { code: string }): Promise<{ invitationId: string; state: "declined" }>;
  /** Waits (for a moment only) until a group just joined can be read on this engine. */
  arrived?(accountId: string, groupId: string): Promise<void>;
}

export interface ContactAgentPort {
  listOwnedLocal(accountId: string): Array<{ ownerAccountId: string; agentId: string; name: string; description: string; view: PersonalAgentView }>;
  getOwnedLocal(accountId: string, agentId: string): { ownerAccountId: string; agentId: string; name: string; description: string; view: PersonalAgentView } | null;
  contactCardOf(ownerAccountId: string, view: PersonalAgentView, interfaceUrl: string): unknown;
  handleContactRpc(request: Request, input: { contactId: string; ownerAccountId: string; view: PersonalAgentView }): Promise<{ response: Response; isNewTask: boolean }>;
}

export interface ContactServiceOptions {
  friends?: {
    owner(): string | undefined;
    query(action: "get" | "rotate" | "lookup", code?: string): Promise<Record<string, unknown>>;
  };
  /** Set on an account server: the account people there are asked for by, or null. Somebody whose engine is elsewhere is not one. */
  accountOf?: (username: string) => string | null;
  /** The engine of the account server at an address (`P2pTransport.hostOf`). */
  hostOf?: (relayUrl: string) => Promise<{ engineId: string; publicKey: string }>;
  store: ContactStore;
  /** This engine's identity and, when present, its public A2A listener and/or C3 P2P relay. */
  engine?: { identity: EngineIdentity; publicLink?: { origin: string; certPin?: string }; relayLink?: { url: string; certPin?: string; mode?: "external" | "local" } | undefined };
  directory: { accountLabel(accountId: string): string | null; accountEnabled(accountId: string): boolean };
  /** Optional groups port for 1-click Contact DM and C4 group invitations over the contact link. */
  groups?: ContactGroupPort;
  /** Optional local Agents & A2A port for C2 per-contact Agent grants and A2A over the contact link. */
  agents?: ContactAgentPort;
  /** The fetch used to reach one peer address. Default: pinned TLS to exactly that origin and certificate. */
  transport?: (peer: ContactPeerAddress) => typeof fetch;
  /** Optional store for reusable contact card secrets so the owner can re-copy their card with the live relay URL. */
  cardSecrets?: { get(accountId: string): string | null; put(accountId: string, secret: string): void; delete(accountId: string): void };
  /** Told whenever a contact of the account changed (the Agent API turns it into `contact.changed`). */
  publish?: (accountId: string, contactId: string) => void;
  now?: () => number;
  syncMs?: number;
  /** How long one call to another engine may take. */
  callTimeoutMs?: number;
  /**
   * The outbound address policy with the addresses it resolved (default `resolveAndCheckOutboundUrl`): applied to every address a peer
   * engine OFFERS before this engine dials it.
   */
  resolveAddress?: (url: URL, options: { allowPrivate?: boolean }) => Promise<{ decision: string; addresses: string[] }>;
}

const peerStateOf = (state: ContactState): PeerState => state === "pending_in" || state === "pending_out" ? "pending" : state;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const idPattern = new RegExp(CONTACT_LIMITS.contactIdPattern, "u");
const invitePattern = new RegExp(CONTACT_LIMITS.inviteIdPattern, "u");
const groupInvitePattern = new RegExp(CONTACT_LIMITS.groupInviteIdPattern, "u");
const accountPattern = new RegExp(CONTACT_LIMITS.accountIdPattern, "u");

/**
 * Friends reach each other through the relay of the server that introduced them, and never by a direct address: those are private ones,
 * which on somebody else's network lead nowhere, or to another machine. A card that still names one loses it here.
 */
function readContactCode(raw: unknown, friend: boolean): ContactCodeBody {
  const { certPin, ...code } = decodeContactCode(raw);
  if (friend && code.relayUrl !== undefined) return { ...code, origin: p2pOriginOf(code.engineId) };
  return { ...code, ...(certPin === undefined ? {} : { certPin }) };
}

/** The direct and/or relay address a peer engine offered, when valid. Null otherwise. */
function offeredLinkOf(value: unknown, peerEngineId: string): { origin: string; certPin: string | null; relayUrl: string | null; relayCertPin: string | null } | null {
  if (!isRecord(value)) return null;
  const relayUrl = value.relayUrl === undefined ? null : normalizeRelayUrl(value.relayUrl);
  if (value.relayUrl !== undefined && relayUrl === null) return null;
  const relayCertPin = value.relayCertPin === undefined ? null : (normalizeRelayCertPin(value.relayCertPin) ?? null);
  if (typeof value.origin === "string" && typeof value.certPin === "string") {
    let url: URL;
    try { url = new URL(value.origin); } catch { return null; }
    const pin = normalizeCertPin(value.certPin);
    if (url.protocol === "https:" && url.origin === value.origin && pin !== null) {
      return { origin: url.origin, certPin: pin, relayUrl, relayCertPin };
    }
  }
  if (relayUrl !== null) {
    return { origin: p2pOriginOf(peerEngineId), certPin: null, relayUrl, relayCertPin };
  }
  return null;
}

function mapGroupError(error: unknown): ContactError {
  if (error instanceof ContactError) return error;
  if (error instanceof GroupError) {
    const code = error.code === "not_found" ? "not_found" : error.code === "not_granted" ? "not_granted" : error.code === "unavailable" ? "unavailable" : error.code === "revision_conflict" ? "revision_conflict" : "invalid_request";
    const reason = error.reason === "not_admin" ? "not_group_admin" : error.reason;
    return new ContactError(code, reason, error.message);
  }
  return new ContactError("unavailable", "groups_unavailable", error instanceof Error ? error.message : "Group operation failed.");
}

export class ContactService {
  readonly #options: ContactServiceOptions;
  readonly #store: ContactStore;
  #timer: ReturnType<typeof setInterval> | null = null;
  #syncing: Promise<void> | null = null;
  #nextActive = 0;
  #named = { until: 0, total: 0, engines: new Map<string, number>() };

  constructor(options: ContactServiceOptions) {
    this.#options = options;
    this.#store = options.store;
  }

  #now(): number { return (this.#options.now ?? Date.now)(); }

  /** True when this engine can take part in contacts at all (it has an engine identity). */
  available(): boolean { return this.#options.engine !== undefined; }

  get relayUrl(): string | null { return this.#options.engine?.relayLink?.url ?? null; }

  #engine(): EngineIdentity {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new ContactError("unavailable", "no_engine", "This VoxLoom has no engine identity, so it cannot hold contacts.");
    return identity;
  }

  #label(accountId: string): string {
    return cleanText(this.#options.directory.accountLabel(accountId) ?? "", CONTACT_LIMITS.displayNameMaxChars) ?? accountId.slice(0, CONTACT_LIMITS.displayNameMaxChars);
  }

  #changed(accountId: string, contactId: string): void {
    try { this.#options.publish?.(accountId, contactId); } catch { /* a listener never breaks a contact change */ }
  }

  /** Helper for L0 A2A inbox caller-label resolution (`contact:<contactId>` -> peer display name). */
  labelForContact(accountId: string, contactId: string): string | null {
    if (!idPattern.test(contactId)) return null;
    const row = this.#store.contact(contactId);
    if (row === null || row.accountId !== accountId) return null;
    return row.peerDisplayName;
  }

  /** Whether this contact is still a friend whom `accountId` shares the Agent with. */
  sharesAgent(accountId: string, contactId: string, agentId: string): boolean {
    if (!idPattern.test(contactId)) return false;
    const row = this.#store.contact(contactId);
    return row !== null && row.accountId === accountId && row.state === "active"
      && this.#store.grants(row.contactId).agents.some(grant => grant.ownerAccountId === accountId && grant.agentId === agentId);
  }

  view(row: ContactRow): ContactView {
    return {
      contactId: row.contactId,
      state: row.state,
      direction: row.direction,
      peer: { displayName: row.peerDisplayName, engineFingerprint: fingerprintOf(row.peerPublicKey) },
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.endedBy === null || (row.state !== "removed" && row.state !== "declined") ? {} : { endedBy: row.endedBy }),
      ...(row.noticePending === null ? {} : { noticePending: true }),
      ...(row.note === null ? {} : { note: row.note }),
      ...(row.dmGroupId === null ? {} : { dmGroupId: row.dmGroupId }),
    };
  }

  #own(accountId: string, contactId: unknown): ContactRow {
    if (typeof contactId !== "string" || !idPattern.test(contactId)) throw new ContactError("not_found", "not_found", "Contact not found.");
    const row = this.#store.contact(contactId);
    if (row === null || row.accountId !== accountId) throw new ContactError("not_found", "not_found", "Contact not found.");
    return row;
  }

  #ownActive(accountId: string, contactId: unknown): ContactRow {
    const row = this.#own(accountId, contactId);
    if (row.state !== "active") throw new ContactError("not_granted", "not_active", "Only an active contact can be used here.");
    return row;
  }

  /** The relay of the other person's account server, for an engine without one: their engine is that server, so it can call this one through it. */
  #peerRelay(row: ContactRow): string | undefined {
    return this.#options.engine?.relayLink === undefined && row.peerRelayCertPin === null ? row.peerRelayUrl ?? undefined : undefined;
  }

  #hasReachableSelf(): boolean {
    const link = this.#options.engine?.publicLink;
    const hasPublic = link !== undefined && link.certPin !== undefined && normalizeCertPin(link.certPin) !== null;
    return hasPublic || this.#options.engine?.relayLink !== undefined;
  }

  /** Resolves a dialable peer address for `row` (direct `https://`, C3 key-dialed `vxp2p://`, or both). Null when unreachable. */
  async #dialTargetFor(row: ContactRow): Promise<ContactPeerAddress | null> {
    if (row.peerContactId === null) return null;
    const relayUrl = row.peerRelayUrl ?? this.#options.engine?.relayLink?.url ?? null;
    const relayCertPin = row.peerRelayUrl !== null ? row.peerRelayCertPin : (this.#options.engine?.relayLink?.certPin ?? null);

    // Direct `https://` origin offered by a peer (`direction === "in"`) must pass outbound IP/DNS policy every time before dialing.
    if (row.peerOrigin !== null && !isP2pOrigin(row.peerOrigin) && row.peerCertPin !== null) {
      let resolvedAddress: string | undefined;
      if (row.direction === "in") {
        const usable = await this.#peerLinkUsable({ origin: row.peerOrigin, certPin: row.peerCertPin });
        if (usable === null) {
          if (relayUrl !== null) {
            return { origin: p2pOriginOf(row.peerEngineId), certPin: null, engineId: row.peerEngineId, publicKey: row.peerPublicKey, relayUrl, relayCertPin };
          }
          return null;
        }
        resolvedAddress = usable.address;
      }
      return {
        origin: row.peerOrigin,
        certPin: row.peerCertPin,
        ...(resolvedAddress === undefined ? {} : { resolvedAddress }),
        engineId: row.peerEngineId,
        publicKey: row.peerPublicKey,
        ...(relayUrl === null ? {} : { relayUrl, relayCertPin }),
      };
    }

    // Relay-only (C3 key-dialed): no direct public address needed on either side!
    if (relayUrl !== null) {
      return {
        origin: p2pOriginOf(row.peerEngineId),
        certPin: null,
        engineId: row.peerEngineId,
        publicKey: row.peerPublicKey,
        relayUrl,
        relayCertPin,
      };
    }
    return null;
  }

  // ---- the owner's side: cards ----------------------------------------------------------------------------------------------

  /** `POST /contacts/invites`: a new contact card of this account (uses public A2A address, C3 relay, or both). */
  createInvite(accountId: string, input: { expiresInDays?: unknown; note?: unknown; friend?: unknown; reusable?: unknown; rotate?: unknown }, relayOnly = false): ContactInviteCreated {
    if (input.friend !== undefined && typeof input.friend !== "boolean") throw new ContactError("invalid_request", "invalid_request", "friend must be a boolean.");
    if (input.reusable !== undefined && typeof input.reusable !== "boolean") throw new ContactError("invalid_request", "invalid_request", "reusable must be a boolean.");
    if (input.rotate !== undefined && typeof input.rotate !== "boolean") throw new ContactError("invalid_request", "invalid_request", "rotate must be a boolean.");
    const identity = this.#engine();
    const link = this.#options.engine?.publicLink;
    const certPin = link?.certPin === undefined ? null : normalizeCertPin(link.certPin);
    const hasPublic = !relayOnly && link !== undefined && certPin !== null;
    const relay = this.#options.engine?.relayLink;
    if (!hasPublic && relay === undefined) {
      throw new ContactError("unavailable", "no_public_origin", "This engine has no public address or P2P relay other people's engines can reach, so it cannot hand out a contact card. Turn on A2A sharing or configure a P2P relay first.");
    }
    const now = this.#now();
    const reusable = input.reusable === true;
    const rotate = input.rotate === true;
    const friend = input.friend !== undefined ? input.friend === true : reusable;
    const direct = hasPublic && !(friend && relay !== undefined);
    let note: string | undefined;
    if (input.note !== undefined) {
      const cleaned = cleanText(input.note, CONTACT_LIMITS.noteMaxChars);
      if (cleaned === null) throw new ContactError("invalid_request", "invalid_request", `note must be 1 to ${CONTACT_LIMITS.noteMaxChars} characters of plain text.`);
      note = cleaned;
    }
    if (reusable && rotate) {
      for (const existing of this.#store.invitesOf(accountId)) {
        if (existing.reusable && existing.state === "open") this.#store.setInviteState(existing.inviteId, "revoked", now);
      }
      this.#options.cardSecrets?.delete(accountId);
    } else if (reusable && !rotate) {
      const storedSecret = this.#options.cardSecrets?.get(accountId) ?? null;
      const existing = storedSecret === null ? undefined : this.#store.invitesOf(accountId).find(row =>
        row.reusable && row.state === "open" && now <= row.expiresAt && contactSecretMatches(storedSecret, row.secretDigest));
      if (existing !== undefined && storedSecret !== null) {
        const code = encodeContactCode({
          origin: direct ? link!.origin : p2pOriginOf(identity.id),
          ...(direct ? { certPin: certPin! } : {}),
          ...(relay === undefined ? {} : { relayUrl: relay.url, ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }) }),
          engineId: identity.id, publicKey: identity.publicKey, accountId, displayName: this.#label(accountId), inviteId: existing.inviteId, secret: storedSecret,
          ...(existing.note === null ? {} : { note: existing.note }),
        });
        return { inviteId: existing.inviteId, code, expiresAt: existing.expiresAt };
      }
    }
    const maxDays = reusable ? CONTACT_LIMITS.reusableMaxDays : CONTACT_LIMITS.maxDays;
    let expiresAt = now + (reusable ? CONTACT_LIMITS.reusableMaxDays : CONTACT_LIMITS.defaultDays) * DAY_MS;
    if (input.expiresInDays !== undefined) {
      const days = input.expiresInDays;
      if (typeof days !== "number" || !Number.isFinite(days) || days <= 0 || days > maxDays) throw new ContactError("invalid_request", "invalid_request", `expiresInDays must be more than 0 and at most ${maxDays}.`);
      expiresAt = now + Math.round(days * DAY_MS);
    }
    if (this.#store.openInviteCount(accountId, now) >= CONTACT_LIMITS.openInvitesMax) {
      throw new ContactError("not_granted", "invites_full", `You already have ${CONTACT_LIMITS.openInvitesMax} open contact cards. Revoke some, or wait until they are used or expire.`);
    }
    const inviteId = newInviteId();
    const secret = newContactSecret();
    this.#store.insertInvite({ inviteId, accountId, secretDigest: digestContactSecret(secret), note: note ?? null, createdAt: now, expiresAt, friend, reusable });
    if (reusable) this.#options.cardSecrets?.put(accountId, secret);
    const code = encodeContactCode({
      origin: direct ? link!.origin : p2pOriginOf(identity.id),
      ...(direct ? { certPin: certPin! } : {}),
      ...(relay === undefined ? {} : { relayUrl: relay.url, ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }) }),
      engineId: identity.id, publicKey: identity.publicKey, accountId, displayName: this.#label(accountId), inviteId, secret,
      ...(note === undefined ? {} : { note }),
    });
    return { inviteId, code, expiresAt };
  }

  /** `GET /contacts/invites`: this account's cards (never their codes: a lost code is revoked and a new one made). */
  invites(accountId: string): ContactInviteView[] {
    const now = this.#now();
    return this.#store.invitesOf(accountId).map(row => ({
      inviteId: row.inviteId, state: row.state, expired: row.state === "open" && now > row.expiresAt, createdAt: row.createdAt, expiresAt: row.expiresAt,
      ...(row.note === null ? {} : { note: row.note }),
      ...(row.reusable ? { reusable: true } : {}),
    }));
  }

  /** `DELETE /contacts/invites/:id`: the card stops working at once. A request already made with it stays. */
  revokeInvite(accountId: string, inviteId: unknown): ContactInviteView {
    const row = typeof inviteId === "string" && invitePattern.test(inviteId) ? this.#store.invite(inviteId) : null;
    if (row === null || row.accountId !== accountId) throw new ContactError("not_found", "not_found", "Contact card not found.");
    if (row.state === "open") this.#store.setInviteState(row.inviteId, "revoked", this.#now());
    return this.invites(accountId).find(item => item.inviteId === row.inviteId)!;
  }

  /** `POST /contacts/preview`: what a card says, read locally. Nothing is sent and nothing is stored. */
  preview(accountId: string, rawCode: unknown, friend = false): Omit<ContactCodePreview, "privateAddress"> & { address: ContactPeerAddress } {
    const code = readContactCode(rawCode, friend);
    const live = this.#store.live(accountId, code.engineId, code.accountId);
    return {
      peer: { displayName: code.displayName, engineFingerprint: fingerprintOf(code.publicKey) },
      existing: live === null ? null : this.view(live),
      ...(code.note === undefined ? {} : { note: code.note }),
      address: {
        origin: code.origin,
        ...(code.certPin === undefined ? {} : { certPin: code.certPin }),
        ...(code.relayUrl === undefined ? {} : { relayUrl: code.relayUrl }),
        ...(code.relayCertPin === undefined ? {} : { relayCertPin: code.relayCertPin }),
        engineId: code.engineId,
        publicKey: code.publicKey,
      },
    };
  }

  // ---- the owner's side: relations ------------------------------------------------------------------------------------------

  list(accountId: string): ContactView[] { return this.#store.contactsOf(accountId).map(row => this.view(row)); }

  // Only served inside the authenticated tunnel. A preview never consumes an invite slot.
  async friendProfile(request: Request): Promise<Response | null> {
    if (new URL(request.url).pathname !== "/friend/profile") return null;
    const friends = this.#options.friends;
    const accountId = friends?.owner();
    const code = request.headers.get("x-friend-code");
    if (!friends || !accountId || !code || !/^[2-9A-HJ-NP-Z]{8}$/.test(code) ||
        (request.method !== "GET" && request.method !== "POST") || (await friends.query("get")).code !== code) {
      return new Response(null, { status: 404 });
    }
    return Response.json({ accountId, name: this.#label(accountId),
      ...(request.method === "POST" ? { card: this.createInvite(accountId, { expiresInDays: 1 / 1440 }, true).code } : {}) });
  }

  async friendCode(accountId: string, action: unknown, raw: unknown) {
    const friends = this.#options.friends;
    const relay = this.#options.engine?.relayLink;
    if (!friends || !relay || friends.owner() !== accountId) throw new ContactError("unavailable", "no_public_origin", "Friend codes require a single user and a relay.");
    const code = typeof raw === "string" ? raw.replace(/[\s-]/g, "").toUpperCase() : "";
    const own = action === "get" || action === "rotate";
    if (!own && ((action !== "lookup" && action !== "request") || !/^[2-9A-HJ-NP-Z]{8}$/.test(code))) throw new ContactError("invalid_request", "invalid_request", "Check the friend code.");
    try {
      const result = await friends.query(own ? action : "lookup", code);
      if (own && typeof result.code === "string" && /^[2-9A-HJ-NP-Z]{8}$/.test(result.code)) return { code: result.code };
      if (result.state === "offline" || result.state === "missing" || result.state === "self") return { state: result.state };
      const { engineId, publicKey } = result;
      if (!isEngineId(engineId) || !isPublicKey(publicKey)) throw new Error("Invalid directory response");
      const known = this.#store.knownKey(engineId);
      if (known !== null && known !== publicKey) throw new ContactError("not_granted", "engine_key_mismatch", "Contact identity changed.");
      const origin = p2pOriginOf(engineId);
      const dial = this.#fetcherFor({ origin, engineId, publicKey });
      const profile = async (method: string) => {
        const response = await dial(`${origin}/friend/profile`, { method, headers: { "x-friend-code": code }, signal: AbortSignal.timeout(10000) });
        const data: unknown = response.ok ? await response.json() : null;
        if (!isRecord(data) || typeof data.accountId !== "string" || !accountPattern.test(data.accountId)) throw new Error("Invalid profile");
        return data;
      };
      const peer = await profile("GET");
      const name = cleanText(peer.name, CONTACT_LIMITS.displayNameMaxChars);
      if (!name || typeof peer.accountId !== "string") throw new Error("Invalid name");
      const existing = this.#store.live(accountId, engineId, peer.accountId);
      if (existing) return { name, state: existing.state, contactId: existing.contactId };
      if (action === "lookup") return { name, state: "new" };
      const { card } = await profile("POST");
      const decoded = decodeContactCode(card);
      if (decoded.engineId !== engineId || decoded.publicKey !== publicKey || decoded.accountId !== peer.accountId || decoded.origin !== origin ||
          decoded.relayUrl !== relay.url || decoded.relayCertPin !== relay.certPin) throw new ContactError("not_granted", "engine_key_mismatch", "Contact identity changed.");
      const contact = await this.connect(accountId, card, false, false);
      return { name, state: contact.state, contactId: contact.contactId };
    } catch (error) {
      if (error instanceof ContactError) throw error;
      throw new ContactError("unavailable", "peer_unreachable", "Friend lookup failed. Check the connection and retry.");
    }
  }

  get(accountId: string, contactId: unknown): ContactView { return this.view(this.#own(accountId, contactId)); }

  /**
   * `POST /contacts/connect`: use someone's card. This engine keeps a `pending_out` row and calls the inviter's engine; the inviter accepts or
   * declines there. A friend's card needs no answer: its maker asked for this. Using the card of someone whose own request is waiting here accepts that request instead (both people asked).
   */
  async connect(accountId: string, rawCode: unknown, friend = false, acceptIncoming = true): Promise<ContactView> {
    const identity = this.#engine();
    const code = readContactCode(rawCode, friend);
    if (code.engineId === identity.id && code.accountId === accountId) throw new ContactError("invalid_request", "own_code", "This is your own contact card. Give it to the person you want to add.");
    const known = this.#store.knownKey(code.engineId);
    if (known !== null && known !== code.publicKey) {
      throw new ContactError("not_granted", "engine_key_mismatch", "This card names an engine this one already knows under another key. Ask the person to check their card and compare fingerprints.");
    }
    const existing = await this.#stillLive(this.#store.live(accountId, code.engineId, code.accountId));
    if (existing !== null) {
      if (acceptIncoming && existing.state === "pending_in") return await this.accept(accountId, existing.contactId);
      return this.view(existing);
    }
    if (this.#store.count(accountId, ["pending_in", "pending_out", "active"]) >= CONTACT_LIMITS.contactsMax) {
      throw new ContactError("not_granted", "contacts_full", `You have ${CONTACT_LIMITS.contactsMax} contacts and requests. Remove some first.`);
    }
    const now = this.#now();
    const contactId = newContactId();
    this.#store.insertContact({
      contactId, accountId, direction: "out", state: "pending_out", peerEngineId: code.engineId, peerPublicKey: code.publicKey, peerAccountId: code.accountId,
      peerDisplayName: code.displayName, peerOrigin: code.origin, peerCertPin: code.certPin ?? null,
      peerRelayUrl: code.relayUrl ?? null, peerRelayCertPin: code.relayCertPin ?? null,
      peerContactId: null, inviteId: code.inviteId, note: code.note ?? null,
      endedBy: null, noticePending: null, createdAt: now, updatedAt: now,
    });
    let answer: Record<string, unknown>;
    try {
      answer = await this.#call({
        origin: code.origin,
        certPin: code.certPin ?? null,
        engineId: code.engineId,
        publicKey: code.publicKey,
        relayUrl: code.relayUrl ?? null,
        relayCertPin: code.relayCertPin ?? null,
      }, code.engineId, "POST", "/requests", code.inviteId, {
        inviteId: code.inviteId, secret: code.secret, contactId, to: code.accountId,
        from: { accountId, displayName: this.#label(accountId), publicKey: identity.publicKey },
        ...this.#ownLinkField(friend, code.relayCertPin === undefined ? code.relayUrl : undefined),
      });
    } catch (error) {
      this.#store.deleteContact(contactId);
      throw error;
    }
    const peer = isRecord(answer.peer) ? answer.peer : {};
    if (peer.engineId !== code.engineId || peer.publicKey !== code.publicKey || peer.accountId !== code.accountId || typeof answer.contactId !== "string" || !idPattern.test(answer.contactId)) {
      this.#store.deleteContact(contactId);
      throw new ContactError("not_granted", "engine_key_mismatch", "The engine that answered is not the one named on the card.");
    }
    const row = this.#store.contact(contactId)!;
    const displayName = cleanText(peer.displayName, CONTACT_LIMITS.displayNameMaxChars) ?? row.peerDisplayName;
    const updated = this.#store.update(contactId, row.revision, { peerContactId: answer.contactId, peerDisplayName: displayName, ...(answer.state === "active" ? { state: "active" as const } : {}) }, this.#now()) ?? row;
    if (answer.state === "active") {
      const existingGrants = this.#store.grants(contactId);
      if (!existingGrants.allowGroupInvites || !existingGrants.joinGroups) {
        this.#store.putGrants({ ...existingGrants, allowGroupInvites: true, joinGroups: true, updatedAt: this.#now() });
      }
    }
    this.#changed(accountId, contactId);
    return this.view(updated);
  }

  /** The row, or null when the other person has ended it meanwhile: that news may not have arrived, and must not keep the two apart. */
  async #stillLive(row: ContactRow | null): Promise<ContactRow | null> {
    if (row === null || row.state === "pending_in") return row;
    await this.#askAbout(row).catch(() => undefined);
    const now = this.#store.contact(row.contactId);
    return now === null || now.state === "removed" || now.state === "declined" ? null : now;
  }

  /**
   * `POST /contacts/request`: asks somebody by the username they have on an account server, with nothing but its address. For a person whose
   * engine is their own: the server does not know them, so the other person's engine answers, as it does for a card.
   */
  async request(accountId: string, input: { server?: unknown; username?: unknown; note?: unknown }): Promise<ContactView> {
    const identity = this.#engine();
    const relayUrl = normalizeRelayUrl(input.server), username = cleanText(input.username, CONTACT_LIMITS.displayNameMaxChars);
    const note = input.note === undefined ? null : cleanText(input.note, CONTACT_LIMITS.noteMaxChars);
    if (relayUrl === null || username === null || (input.note !== undefined && note === null)) throw new ContactError("invalid_request", "invalid_request", `server must be the address of an account server and username a name there; note is 1 to ${CONTACT_LIMITS.noteMaxChars} characters.`);
    if (this.#options.hostOf === undefined) throw new ContactError("unavailable", "server_unreachable", "This engine cannot reach account servers.");
    let host: { engineId: string; publicKey: string };
    try { host = await this.#options.hostOf(relayUrl); } catch (error) {
      if (error instanceof Error && error.message === "relay_offline") throw new ContactError("unavailable", "server_unreachable", "Nothing answers at that address.");
      throw new ContactError("unavailable", "peer_unsupported", "The voxloom at that address is too old to be asked by username.");
    }
    if (host.engineId === identity.id) throw new ContactError("invalid_request", "own_code", "This is the server you are on yourself: ask by username alone.");
    const known = this.#store.knownKey(host.engineId);
    if (known !== null && known !== host.publicKey) throw new ContactError("not_granted", "engine_key_mismatch", "The server at that address is known here under another key.");
    if (this.#store.count(accountId, ["pending_in", "pending_out", "active"]) >= CONTACT_LIMITS.contactsMax) throw new ContactError("not_granted", "contacts_full", `You have ${CONTACT_LIMITS.contactsMax} contacts and requests. Remove some first.`);
    const contactId = newContactId();
    const target = { origin: p2pOriginOf(host.engineId), certPin: null, engineId: host.engineId, publicKey: host.publicKey, relayUrl, relayCertPin: null };
    const answer = await this.#call(target, host.engineId, "POST", "/requests", contactId, {
      username, contactId, from: { accountId, displayName: this.#label(accountId), publicKey: identity.publicKey }, ...(note === null ? {} : { note }), ...this.#ownLinkField(true, relayUrl),
    });
    const peer = isRecord(answer.peer) ? answer.peer : {};
    if (peer.engineId !== host.engineId || peer.publicKey !== host.publicKey || typeof peer.accountId !== "string" || !accountPattern.test(peer.accountId) || typeof answer.contactId !== "string" || !idPattern.test(answer.contactId)) {
      throw new ContactError("not_granted", "engine_key_mismatch", "The engine that answered is not that server's.");
    }
    const now = this.#now(), state = answer.state === "active" ? "active" as const : "pending_out" as const, peerAccountId = peer.accountId, peerContactId = answer.contactId;
    const address = { peerOrigin: target.origin, peerCertPin: null, peerRelayUrl: relayUrl, peerRelayCertPin: null, peerContactId };
    const row = this.#store.transaction(() => {
      // Both ends follow this newest request; what was agreed before with the same person stays.
      const live = this.#store.live(accountId, host.engineId, peerAccountId);
      if (live !== null) return this.#store.renew(live.contactId, contactId, { ...address, state, noticePending: null }, now);
      this.#store.insertContact({
        contactId, accountId, direction: "out", state, peerEngineId: host.engineId, peerPublicKey: host.publicKey, peerAccountId,
        peerDisplayName: cleanText(peer.displayName, CONTACT_LIMITS.displayNameMaxChars) ?? username, ...address,
        inviteId: null, note, endedBy: null, noticePending: null, createdAt: now, updatedAt: now,
      });
      return this.#store.contact(contactId)!;
    });
    this.#changed(accountId, row.contactId);
    return this.view(row);
  }

  /** `POST /contacts/:id/accept`: a request made with this account's card becomes a contact. */
  async accept(accountId: string, contactId: unknown): Promise<ContactView> {
    const row = this.#own(accountId, contactId);
    if (row.state === "active") return this.view(row);
    if (row.state !== "pending_in") throw new ContactError("revision_conflict", "state_conflict", "Only a waiting request can be accepted.");
    return await this.#settle(row, "active", "you");
  }

  /** `POST /contacts/:id/decline`: the request is turned down; the other person sees that it was declined. */
  async decline(accountId: string, contactId: unknown): Promise<ContactView> {
    const row = this.#own(accountId, contactId);
    if (row.state === "declined") return this.view(row);
    if (row.state !== "pending_in") throw new ContactError("revision_conflict", "state_conflict", "Only a waiting request can be declined.");
    return await this.#settle(row, "declined", "you");
  }

  /** `DELETE /contacts/:id`: ends a contact, or withdraws a request. Removal cannot recall what the other side already has. */
  async remove(accountId: string, contactId: unknown): Promise<ContactView> {
    const row = this.#own(accountId, contactId);
    if (row.state === "removed" || row.state === "declined") return this.view(row);
    return await this.#settle(row, "removed", "you");
  }

  /** Writes this side's new state, then tells the other engine when it can be reached (else the other engine reads it when it asks). */
  async #settle(row: ContactRow, state: "active" | "declined" | "removed", endedBy: "you" | "them"): Promise<ContactView> {
    const reachable = row.peerContactId !== null && (row.peerOrigin !== null || row.peerRelayUrl !== null || this.#options.engine?.relayLink !== undefined);
    const updated = this.#store.update(row.contactId, row.revision, {
      state, ...(state === "active" ? {} : { endedBy }), noticePending: reachable && endedBy === "you" ? state : null,
    }, this.#now());
    if (updated === null) throw new ContactError("revision_conflict", "state_conflict", "The contact changed meanwhile. Look again.");
    this.#changed(row.accountId, row.contactId);
    if (updated.noticePending !== null) await this.#deliverNotice(updated);
    return this.view(this.#store.contact(row.contactId) ?? updated);
  }

  /** `peerRelayUrl`: the other person's account server. An engine without a relay of its own is reached through that one. */
  #ownLinkField(friend: boolean, peerRelayUrl?: string): { link?: { origin?: string; certPin?: string; relayUrl?: string; relayCertPin?: string } } {
    const link = this.#options.engine?.publicLink;
    const certPin = link?.certPin === undefined ? null : normalizeCertPin(link.certPin);
    const relay = this.#options.engine?.relayLink ?? (peerRelayUrl === undefined ? undefined : { url: peerRelayUrl });
    if (link !== undefined && certPin !== null && !(friend && relay !== undefined)) {
      return { link: { origin: link.origin, certPin, ...(relay === undefined ? {} : { relayUrl: relay.url, ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }) }) } };
    }
    if (relay !== undefined) {
      return { link: { relayUrl: relay.url, ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }) } };
    }
    return {};
  }

  /**
   * Whether an address a peer engine OFFERED (in its request) may be dialed, and the IP to dial. Never loopback, link-local / metadata,
   * unspecified or multicast, whether written literally or reached through a name that resolves there (`localtest.me`, `127.0.0.1.nip.io`).
   */
  async #peerLinkUsable(link: { origin: string; certPin?: string | null }): Promise<{ address: string | undefined } | null> {
    let url: URL;
    try { url = new URL(link.origin); } catch { return null; }
    const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost")) return null;
    const unsafe = (ip: string): boolean => isLoopback(ip) || isDisallowedSpecialAddress(ip);
    if (isIP(host) !== 0 && unsafe(host)) return null;
    const resolve = this.#options.resolveAddress ?? ((target: URL, options: { allowPrivate?: boolean }) => resolveAndCheckOutboundUrl(target, options));
    const failed = { decision: "resolve", addresses: [] as string[] };
    const own = this.#options.engine?.publicLink;
    const ownRelay = this.#options.engine?.relayLink;
    const ownIsPrivate = ownRelay?.mode === "local"
      || (own !== undefined && (await resolve(new URL(own.origin), {}).catch(() => failed)).decision === "private")
      || (ownRelay !== undefined && (await resolve(new URL(ownRelay.url), {}).catch(() => failed)).decision === "private");
    const result = await resolve(url, ownIsPrivate ? { allowPrivate: true } : {}).catch(() => failed);
    if (result.decision !== "ok" || result.addresses.some(unsafe)) return null;
    return { address: result.addresses[0] };
  }

  async #deliverNotice(row: ContactRow): Promise<void> {
    if (row.noticePending === null || row.peerContactId === null) return;
    const target = await this.#dialTargetFor(row);
    if (target === null) {
      const current = this.#store.contact(row.contactId);
      if (current !== null && current.noticePending !== null) this.#store.update(current.contactId, current.revision, { noticePending: null }, this.#now());
      return;
    }
    try {
      await this.#call(target, row.peerEngineId, "POST", `/contacts/${encodeURIComponent(row.peerContactId)}/notice`, row.peerContactId,
        { state: row.noticePending, contactId: row.contactId });
    } catch (error) {
      // Another 404 comes from an engine that does not listen to contacts at this moment: the notice waits.
      if (!(error instanceof ContactError && error.reason === "not_found")) return;
    }
    const current = this.#store.contact(row.contactId);
    if (current !== null && current.noticePending === row.noticePending) this.#store.update(current.contactId, current.revision, { noticePending: null }, this.#now());
    this.#changed(row.accountId, row.contactId);
  }

  // ---- 1-click Direct Chat (DM) with an active contact ----------------------------------------------------------------------

  /**
   * `POST /contacts/:id/chat`: opens or starts a 1:1 direct chat group with this active contact.
   * - Reopens the existing live 1:1 DM group if already linked (idempotent).
   * - Accepts any pending incoming DM invite from this contact automatically.
   * - If this engine can host (public A2A listener or C3 relay), creates a 2-person group (`history: "all"`) and delivers the invite
   *   immediately (peer auto-joins as human-only) or queues it for their next sync.
   * - If this engine cannot host (no public listener and no C3 relay yet), asks the peer over the contact link to open/return the DM
   *   group and immediately auto-joins as human-only — so 1-click chat works from EITHER side!
   */
  async openChat(accountId: string, contactId: unknown): Promise<ContactChatResult> {
    const chat = await this.#openChat(accountId, contactId);
    await this.#options.groups?.arrived?.(accountId, chat.groupId);
    return chat;
  }

  async #openChat(accountId: string, contactId: unknown): Promise<ContactChatResult> {
    const groups = this.#options.groups;
    if (groups === undefined) throw new ContactError("unavailable", "groups_unavailable", "Group chat is not available on this engine.");
    const row = this.#ownActive(accountId, contactId);
    const now = this.#now();

    // 1. Existing live DM group?
    if (row.dmGroupId !== null && groups.hasLiveGroup(accountId, row.dmGroupId)) {
      return { groupId: row.dmGroupId, created: false, pending: false };
    }

    // 2. Pending incoming DM invite from this contact?
    const pendingIn = this.#store.pendingGroupInvitesForContact(row.contactId, "in", now).find(item => item.kind === "dm" && item.invitationCode !== null);
    if (pendingIn !== undefined && pendingIn.invitationCode !== null) {
      const joined = await this.#acceptVerifiedCode(accountId, row, pendingIn.invitationCode, [], true);
      this.#store.setGroupInviteState(pendingIn.inviteId, "accepted", this.#now(), { clearCode: true });
      this.#linkDmGroup(row.contactId, joined.groupId);
      return { groupId: joined.groupId, created: false, pending: false };
    }

    // 3. Can this engine host a group for the peer?
    // The card issuer is reachable by construction. Both sides elect the same host.
    if (this.#hasReachableSelf() && row.direction === "in") {
      const myName = this.#label(accountId);
      const groupName = `${myName} & ${row.peerDisplayName}`.slice(0, 120);
      let createdGroup: { groupId: string };
      let inv: { invitationId: string; code: string; expiresAt: number };
      try {
        const before = this.#formerDm(row);
        createdGroup = before === null ? groups.createDmGroup(accountId, groupName) : { groupId: before };
        inv = groups.createInvitation(accountId, createdGroup.groupId, { note: "Direct chat", expiresInDays: CONTACT_LIMITS.maxDays }, this.#peerRelay(row));
      } catch (error) {
        throw mapGroupError(error);
      }
      const inviteId = newContactGroupInviteId();
      const inviteRow: ContactGroupInviteRow = {
        inviteId, accountId, contactId: row.contactId, direction: "out", kind: "dm", groupId: createdGroup.groupId, groupName,
        invitationId: inv.invitationId, invitationCode: inv.code, note: "Direct chat", state: "pending", deliveryPending: true,
        createdAt: now, updatedAt: now, expiresAt: inv.expiresAt,
      };
      this.#store.insertGroupInvite(inviteRow);
      this.#linkDmGroup(row.contactId, createdGroup.groupId);
      const delivered = await this.#deliverGroupInvite(row, inviteRow);
      return { groupId: createdGroup.groupId, created: true, pending: !delivered };
    }

    // 4. This engine cannot host (behind NAT without C3 relay yet): ask the peer's engine to open the DM group and join immediately!
    const target = await this.#dialTargetFor(row);
    if (target === null || row.peerContactId === null) {
      throw new ContactError("unavailable", "no_public_origin", "Neither computer has a reachable address or P2P relay. Turn on A2A sharing or configure a P2P relay in Network.");
    }
    const answer = await this.#call(target, row.peerEngineId, "POST", `/contacts/${encodeURIComponent(row.peerContactId)}/dm`, row.peerContactId, {});
    const code = typeof answer.invitationCode === "string" ? answer.invitationCode : null;
    const remoteGroupId = typeof answer.groupId === "string" ? answer.groupId : null;
    if (code === null || remoteGroupId === null) {
      throw new ContactError("unavailable", "peer_unsupported", "The other person's VoxLoom does not support direct contact chat yet.");
    }
    if (groups.hasLiveGroup(accountId, remoteGroupId)) {
      this.#linkDmGroup(row.contactId, remoteGroupId);
      return { groupId: remoteGroupId, created: false, pending: false };
    }
    const joined = await this.#acceptVerifiedCode(accountId, row, code, [], true);
    this.#linkDmGroup(row.contactId, joined.groupId);
    return { groupId: joined.groupId, created: answer.created === true, pending: false };
  }

  #formerDm(row: ContactRow): string | null {
    return this.#options.groups?.directGroupWith?.(row.accountId, { engineId: row.peerEngineId, accountId: row.peerAccountId }, `${this.#label(row.accountId)} & `) ?? null;
  }

  #linkDmGroup(contactId: string, groupId: string): void {
    const current = this.#store.contact(contactId);
    if (current === null || current.dmGroupId === groupId) return;
    this.#store.update(current.contactId, current.revision, { dmGroupId: groupId }, this.#now());
    this.#changed(current.accountId, current.contactId);
  }

  async #acceptVerifiedCode(
    accountId: string,
    row: ContactRow,
    code: string,
    agents: Array<{ ownerAccountId: string; agentId: string }>,
    asHumanOnly: boolean,
  ): Promise<{ groupId: string; joinSeq: number; history: "all" | "from_join" }> {
    const groups = this.#options.groups;
    if (groups === undefined) throw new ContactError("unavailable", "groups_unavailable", "Group chat is not available on this engine.");
    let decoded: ReturnType<typeof decodeInvitationCode>;
    try { decoded = decodeInvitationCode(code); } catch {
      throw new ContactError("invalid_request", "invalid_code", "The group invitation code from this contact is malformed.");
    }
    if (decoded.engineId !== row.peerEngineId || decoded.publicKey !== row.peerPublicKey) {
      throw new ContactError("not_granted", "engine_key_mismatch", "This group invitation does not belong to the contact's verified computer.");
    }
    try {
      return await groups.acceptInvitation(accountId, { code, agents, asHumanOnly });
    } catch (error) {
      if (error instanceof GroupError && error.reason === "already_member" && groups.hasLiveGroup(accountId, decoded.groupId)) {
        return { groupId: decoded.groupId, joinSeq: 0, history: "all" };
      }
      throw mapGroupError(error);
    }
  }

  // ---- C2: Per-contact Agent grants & A2A over the contact link -------------------------------------------------------------

  getGrants(accountId: string, contactId: unknown): ContactGrantsView {
    const row = this.#own(accountId, contactId);
    const stored = this.#store.grants(row.contactId);
    const day = utcDayKey(this.#now());
    const owned = new Map((this.#options.agents?.listOwnedLocal(accountId) ?? []).map(a => [`${a.ownerAccountId}/${a.agentId}`, a]));
    const agents = stored.agents
      .filter(g => g.ownerAccountId === accountId && owned.has(`${g.ownerAccountId}/${g.agentId}`))
      .map(g => ({
        agent: { ownerAccountId: g.ownerAccountId, agentId: g.agentId },
        name: owned.get(`${g.ownerAccountId}/${g.agentId}`)!.name,
        dailyRuns: g.dailyRuns,
        usedToday: this.#store.usageToday(row.contactId, g.ownerAccountId, g.agentId, day),
      }));
    return { contactId: row.contactId, allowGroupInvites: stored.allowGroupInvites, joinGroups: stored.joinGroups, agents, updatedAt: stored.updatedAt };
  }

  setGrants(accountId: string, contactId: unknown, input: { allowGroupInvites?: unknown; joinGroups?: unknown; agents?: unknown }): ContactGrantsView {
    const row = this.#own(accountId, contactId);
    const current = this.#store.grants(row.contactId);
    let allowGroupInvites = current.allowGroupInvites;
    if (input.allowGroupInvites !== undefined) {
      if (typeof input.allowGroupInvites !== "boolean") throw new ContactError("invalid_request", "invalid_request", "allowGroupInvites must be a boolean.");
      allowGroupInvites = input.allowGroupInvites;
    }
    if (input.joinGroups !== undefined && typeof input.joinGroups !== "boolean") throw new ContactError("invalid_request", "invalid_request", "joinGroups must be a boolean.");
    const joinGroups = input.joinGroups ?? current.joinGroups;
    let nextAgents: StoredAgentGrant[] = current.agents;
    if (input.agents !== undefined) {
      if (!Array.isArray(input.agents) || input.agents.length > CONTACT_LIMITS.grantsAgentsMax) {
        throw new ContactError("invalid_request", "invalid_request", `agents must be an array of at most ${CONTACT_LIMITS.grantsAgentsMax} items.`);
      }
      const owned = new Map((this.#options.agents?.listOwnedLocal(accountId) ?? []).map(a => [`${a.ownerAccountId}/${a.agentId}`, a]));
      const seen = new Set<string>();
      const parsed: StoredAgentGrant[] = [];
      for (const raw of input.agents as ContactAgentGrantInput[]) {
        if (!isRecord(raw) || typeof raw.ownerAccountId !== "string" || typeof raw.agentId !== "string" || !AGENT_ID_RE.test(raw.agentId)) {
          throw new ContactError("invalid_request", "invalid_request", "Each granted agent needs ownerAccountId and agentId.");
        }
        if (raw.ownerAccountId !== accountId) {
          throw new ContactError("not_granted", "agent_not_granted", "You can only share your own local Agents with a contact.");
        }
        const key = `${raw.ownerAccountId}/${raw.agentId}`;
        if (seen.has(key)) continue;
        if (this.#options.agents !== undefined && !owned.has(key)) {
          throw new ContactError("not_found", "not_found", `Local Agent ${raw.agentId} was not found.`);
        }
        let dailyRuns: number | null = null;
        if (raw.dailyRuns !== undefined && raw.dailyRuns !== null) {
          if (typeof raw.dailyRuns !== "number" || !Number.isInteger(raw.dailyRuns) || raw.dailyRuns < 1 || raw.dailyRuns > CONTACT_LIMITS.dailyRunsMax) {
            throw new ContactError("invalid_request", "invalid_request", `dailyRuns must be an integer from 1 to ${CONTACT_LIMITS.dailyRunsMax}, or null.`);
          }
          dailyRuns = raw.dailyRuns;
        }
        seen.add(key);
        parsed.push({ ownerAccountId: raw.ownerAccountId, agentId: raw.agentId, dailyRuns });
      }
      nextAgents = parsed;
    }
    this.#store.putGrants({ contactId: row.contactId, allowGroupInvites, joinGroups, agents: nextAgents, updatedAt: this.#now() });
    this.#changed(accountId, row.contactId);
    return this.getGrants(accountId, row.contactId);
  }

  /** `GET /contacts/:id/peer-agents`: asks the contact's engine which Agents they granted to you. */
  async listPeerAgents(accountId: string, contactId: unknown): Promise<ContactPeerAgentView[]> {
    const row = this.#ownActive(accountId, contactId);
    const target = await this.#dialTargetFor(row);
    if (target === null || row.peerContactId === null) {
      throw new ContactError("unavailable", "peer_unreachable", "This contact's computer has no reachable address or P2P relay.");
    }
    const answer = await this.#call(target, row.peerEngineId, "GET", `/contacts/${encodeURIComponent(row.peerContactId)}/agents`, row.peerContactId);
    const rawList = Array.isArray(answer.agents) ? answer.agents : [];
    const out: ContactPeerAgentView[] = [];
    for (const item of rawList) {
      if (!isRecord(item) || typeof item.agentId !== "string" || !AGENT_ID_RE.test(item.agentId)) continue;
      out.push({
        agentId: item.agentId,
        name: cleanText(item.name, 120) ?? item.agentId,
        description: cleanText(item.description, 400, true) ?? "",
        streaming: item.streaming !== false,
        dailyRuns: typeof item.dailyRuns === "number" && Number.isInteger(item.dailyRuns) && item.dailyRuns > 0 ? item.dailyRuns : null,
        usedToday: typeof item.usedToday === "number" && Number.isInteger(item.usedToday) && item.usedToday >= 0 ? item.usedToday : 0,
      });
    }
    return out;
  }

  /** `GET /contacts/:id/peer-agents/:agentId/card`: fetches the contact's granted Agent's A2A 1.0 AgentCard. */
  async peerAgentCard(accountId: string, contactId: unknown, agentId: unknown): Promise<Record<string, unknown>> {
    if (typeof agentId !== "string" || !AGENT_ID_RE.test(agentId)) throw new ContactError("invalid_request", "invalid_request", "Invalid agentId.");
    const row = this.#ownActive(accountId, contactId);
    const target = await this.#dialTargetFor(row);
    if (target === null || row.peerContactId === null) {
      throw new ContactError("unavailable", "peer_unreachable", "This contact's computer has no reachable address or P2P relay.");
    }
    return await this.#call(target, row.peerEngineId, "GET", `/contacts/${encodeURIComponent(row.peerContactId)}/agents/${encodeURIComponent(agentId)}/card`, row.peerContactId);
  }

  /** `POST /contacts/:id/peer-agents/:agentId/rpc`: proxies one A2A 1.0 JSON-RPC request (JSON or SSE stream) over the signed contact link. */
  async peerAgentRpc(accountId: string, contactId: unknown, agentId: unknown, request: Request): Promise<Response> {
    if (typeof agentId !== "string" || !AGENT_ID_RE.test(agentId)) throw new ContactError("invalid_request", "invalid_request", "Invalid agentId.");
    const row = this.#ownActive(accountId, contactId);
    const target = await this.#dialTargetFor(row);
    if (target === null || row.peerContactId === null) {
      throw new ContactError("unavailable", "peer_unreachable", "This contact's computer has no reachable address or P2P relay.");
    }
    const suffix = `/contacts/${encodeURIComponent(row.peerContactId)}/agents/${encodeURIComponent(agentId)}/a2a`;
    const bodyText = await request.text();
    const a2aVersion = request.headers.get("a2a-version") ?? "1.0";
    return await this.#callRaw(target, row.peerEngineId, "POST", suffix, row.peerContactId, {
      body: bodyText,
      headers: { "content-type": "application/json", "a2a-version": a2aVersion },
      signal: request.signal,
    });
  }

  // ---- C4: Group invitations directly from the contact list -----------------------------------------------------------------

  #groupInviteView(row: ContactGroupInviteRow, contact: ContactRow | null, now: number): ContactGroupInviteView {
    const state: ContactGroupInviteState = row.state === "pending" && now > row.expiresAt ? "expired" : row.state;
    return {
      inviteId: row.inviteId,
      contactId: row.contactId,
      direction: row.direction,
      kind: row.kind,
      groupId: row.groupId,
      groupName: row.groupName,
      peer: {
        displayName: contact?.peerDisplayName ?? "Someone",
        engineFingerprint: contact !== null ? fingerprintOf(contact.peerPublicKey) : "",
      },
      state,
      ...(row.note === null ? {} : { note: row.note }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: row.expiresAt,
    };
  }

  /** `POST /contacts/:id/group-invites`: invites an active contact to an existing group directly over the contact link (C4). */
  async inviteToGroup(accountId: string, contactId: unknown, input: { groupId?: unknown; note?: unknown; expiresInDays?: unknown }): Promise<ContactGroupInviteView> {
    const groups = this.#options.groups;
    if (groups === undefined) throw new ContactError("unavailable", "groups_unavailable", "Group chat is not available on this engine.");
    const row = this.#ownActive(accountId, contactId);
    if (typeof input.groupId !== "string" || !/^[A-Za-z0-9_-]{26}$/u.test(input.groupId)) {
      throw new ContactError("invalid_request", "invalid_request", "groupId must be a valid group id.");
    }
    let note: string | undefined;
    if (input.note !== undefined) {
      const cleaned = cleanText(input.note, CONTACT_LIMITS.noteMaxChars);
      if (cleaned === null) throw new ContactError("invalid_request", "invalid_request", `note must be 1 to ${CONTACT_LIMITS.noteMaxChars} characters.`);
      note = cleaned;
    }
    const groupName = groups.groupName(accountId, input.groupId);
    if (groupName === null) throw new ContactError("not_found", "not_found", "Group not found.");
    let inv: { invitationId: string; code: string; expiresAt: number };
    try {
      inv = groups.createInvitation(accountId, input.groupId, {
        ...(note === undefined ? {} : { note }),
        ...(typeof input.expiresInDays === "number" ? { expiresInDays: input.expiresInDays } : {}),
      }, this.#peerRelay(row));
    } catch (error) {
      throw mapGroupError(error);
    }
    const now = this.#now();
    const inviteId = newContactGroupInviteId();
    const record: ContactGroupInviteRow = {
      inviteId, accountId, contactId: row.contactId, direction: "out", kind: "group", groupId: input.groupId, groupName,
      invitationId: inv.invitationId, invitationCode: inv.code, note: note ?? null, state: "pending", deliveryPending: true,
      createdAt: now, updatedAt: now, expiresAt: inv.expiresAt,
    };
    this.#store.insertGroupInvite(record);
    try {
      await this.#deliverGroupInvite(row, record, { rethrowRefusal: true });
    } catch (error) {
      // Peer explicitly refused (e.g. `group_invites_disabled`): revoke underlying group invite and mark declined/revoked.
      try { groups.revokeInvitation(accountId, input.groupId, inv.invitationId); } catch { /* ignore */ }
      this.#store.setGroupInviteState(inviteId, "revoked", this.#now(), { clearCode: true, deliveryPending: false });
      throw error;
    }
    this.#changed(accountId, row.contactId);
    return this.#groupInviteView(this.#store.groupInvite(inviteId) ?? record, row, this.#now());
  }

  /** `GET /contacts/group-invites`: incoming and outgoing group invitations exchanged over contact links (never returns codes). */
  listGroupInvites(accountId: string): ContactGroupInviteView[] {
    const now = this.#now();
    const contacts = new Map(this.#store.contactsOf(accountId).map(c => [c.contactId, c]));
    return this.#store.groupInvitesOf(accountId).map(row => this.#groupInviteView(row, contacts.get(row.contactId) ?? null, now));
  }

  /** `POST /contacts/group-invites/:inviteId/accept`: accepts a pending incoming group invitation from a contact. */
  async acceptGroupInvite(
    accountId: string,
    inviteId: unknown,
    input: { agents?: unknown; asHumanOnly?: unknown },
  ): Promise<{ groupId: string; joinSeq: number; history: "all" | "from_join" }> {
    if (typeof inviteId !== "string" || !groupInvitePattern.test(inviteId)) throw new ContactError("not_found", "not_found", "Group invitation not found.");
    const inv = this.#store.groupInvite(inviteId);
    if (inv === null || inv.accountId !== accountId || inv.direction !== "in") throw new ContactError("not_found", "not_found", "Group invitation not found.");
    if (inv.state !== "pending" || inv.invitationCode === null) throw new ContactError("revision_conflict", "state_conflict", "This group invitation is no longer pending.");
    if (this.#now() > inv.expiresAt) {
      this.#store.setGroupInviteState(inv.inviteId, "expired", this.#now(), { clearCode: true });
      throw new ContactError("not_granted", "invite_expired", "This group invitation has expired.");
    }
    const row = this.#ownActive(accountId, inv.contactId);
    const rawAgents = Array.isArray(input.agents) ? input.agents : [];
    const agents: Array<{ ownerAccountId: string; agentId: string }> = [];
    for (const item of rawAgents) {
      if (!isRecord(item) || typeof item.ownerAccountId !== "string" || typeof item.agentId !== "string") {
        throw new ContactError("invalid_request", "invalid_request", "agents must contain {ownerAccountId, agentId}.");
      }
      agents.push({ ownerAccountId: item.ownerAccountId, agentId: item.agentId });
    }
    const asHumanOnly = input.asHumanOnly === true || agents.length === 0;
    const joined = await this.#acceptVerifiedCode(accountId, row, inv.invitationCode, agents, asHumanOnly);
    this.#store.setGroupInviteState(inv.inviteId, "accepted", this.#now(), { clearCode: true });
    if (inv.kind === "dm") this.#linkDmGroup(row.contactId, joined.groupId);
    else this.#changed(accountId, row.contactId);
    await this.#options.groups?.arrived?.(accountId, joined.groupId);
    return joined;
  }

  /** `POST /contacts/group-invites/:inviteId/decline`: declines a pending incoming group invitation from a contact. */
  async declineGroupInvite(accountId: string, inviteId: unknown): Promise<ContactGroupInviteView> {
    if (typeof inviteId !== "string" || !groupInvitePattern.test(inviteId)) throw new ContactError("not_found", "not_found", "Group invitation not found.");
    const inv = this.#store.groupInvite(inviteId);
    if (inv === null || inv.accountId !== accountId || inv.direction !== "in") throw new ContactError("not_found", "not_found", "Group invitation not found.");
    const row = this.#store.contact(inv.contactId);
    if (inv.state === "pending" && inv.invitationCode !== null && this.#options.groups !== undefined) {
      await this.#options.groups.declineInvitation(accountId, { code: inv.invitationCode }).catch(() => undefined);
    }
    const updated = this.#store.setGroupInviteState(inv.inviteId, "declined", this.#now(), { clearCode: true }) ?? inv;
    this.#changed(accountId, inv.contactId);
    return this.#groupInviteView(updated, row, this.#now());
  }

  async #deliverGroupInvite(row: ContactRow, invite: ContactGroupInviteRow, options?: { rethrowRefusal?: boolean }): Promise<boolean> {
    if (invite.invitationCode === null || row.peerContactId === null) return false;
    const target = await this.#dialTargetFor(row);
    if (target === null) return false;
    try {
      const answer = await this.#call(target, row.peerEngineId, "POST", `/contacts/${encodeURIComponent(row.peerContactId)}/group-invites`, row.peerContactId, {
        inviteId: invite.inviteId,
        kind: invite.kind,
        groupId: invite.groupId,
        groupName: invite.groupName,
        invitationId: invite.invitationId,
        invitationCode: invite.invitationCode,
        expiresAt: invite.expiresAt,
        ...(invite.note === null ? {} : { note: invite.note }),
      });
      const accepted = answer.state === "accepted";
      this.#store.setGroupInviteState(invite.inviteId, accepted ? "accepted" : "pending", this.#now(), {
        deliveryPending: false,
        ...(accepted ? { clearCode: true } : {}),
      });
      return true;
    } catch (error) {
      if (options?.rethrowRefusal === true && error instanceof ContactError && error.code === "not_granted") throw error;
      return false;
    }
  }

  async #pullGroupInvites(row: ContactRow): Promise<void> {
    if (row.state !== "active" || row.peerContactId === null) return;
    const target = await this.#dialTargetFor(row);
    if (target === null) return;
    let answer: Record<string, unknown>;
    try {
      answer = await this.#call(target, row.peerEngineId, "GET", `/contacts/${encodeURIComponent(row.peerContactId)}/group-invites`, row.peerContactId);
    } catch (error) {
      // They ended it and could not tell this engine: the two sides must not go on differing.
      if (error instanceof ContactError && (error.reason === "not_active" || error.reason === "not_found")) await this.#askAbout(row);
      return;
    }
    // Somebody who joined a server since is known there, and to its teams, by the name they took on it.
    const name = cleanText(answer.displayName, CONTACT_LIMITS.displayNameMaxChars), now = this.#store.contact(row.contactId);
    if (name !== null && now !== null && now.peerDisplayName !== name && this.#store.update(now.contactId, now.revision, { peerDisplayName: name }, this.#now()) !== null) this.#changed(row.accountId, row.contactId);
    const list = Array.isArray(answer.invites) ? answer.invites : [];
    for (const raw of list) {
      if (!isRecord(raw)) continue;
      try { await this.#ingestInboundGroupInvite(row, raw); } catch { /* skip malformed/refused item */ }
    }
  }

  async #ingestInboundGroupInvite(row: ContactRow, body: Record<string, unknown>): Promise<{ inviteId: string; state: ContactGroupInviteState; groupId: string }> {
    const grants = this.#store.grants(row.contactId);
    if (body.kind !== "dm" && !grants.allowGroupInvites) {
      throw new ContactError("not_granted", "group_invites_disabled", "This contact has turned off group invitations from you.");
    }
    const kind: ContactGroupInviteKind = body.kind === "dm" ? "dm" : "group";
    const groupId = typeof body.groupId === "string" && /^[A-Za-z0-9_-]{26}$/u.test(body.groupId) ? body.groupId : null;
    const groupName = cleanText(body.groupName, 120);
    const invitationId = typeof body.invitationId === "string" ? body.invitationId : null;
    const invitationCode = typeof body.invitationCode === "string" ? body.invitationCode : null;
    const expiresAt = typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt) ? body.expiresAt : this.#now() + 7 * DAY_MS;
    const note = body.note === undefined ? null : cleanText(body.note, CONTACT_LIMITS.noteMaxChars);
    if (groupId === null || groupName === null || invitationId === null || invitationCode === null) {
      throw new ContactError("invalid_request", "invalid_request", "Group invitation requires groupId, groupName, invitationId and invitationCode.");
    }
    // Verify the invitation code belongs to THIS contact's pinned engine before storing or joining!
    let decoded: ReturnType<typeof decodeInvitationCode>;
    try { decoded = decodeInvitationCode(invitationCode); } catch {
      throw new ContactError("invalid_request", "invalid_code", "Malformed group invitation code.");
    }
    if (decoded.groupId !== groupId || decoded.engineId !== row.peerEngineId || decoded.publicKey !== row.peerPublicKey) {
      throw new ContactError("not_granted", "engine_key_mismatch", "Group invitation does not match this contact's engine identity.");
    }
    const existing = this.#store.groupInvitesOf(row.accountId).find(item => item.direction === "in" && item.contactId === row.contactId && item.invitationId === invitationId);
    if (existing !== undefined) {
      return { inviteId: existing.inviteId, state: existing.state, groupId: existing.groupId };
    }
    const now = this.#now();
    const inviteId = typeof body.inviteId === "string" && groupInvitePattern.test(body.inviteId) && this.#store.groupInvite(body.inviteId) === null
      ? body.inviteId
      : newContactGroupInviteId();

    // A 1:1 DM from an active contact, and any group unless this person wants to be asked, auto-joins as human-only (zero Agents attached, zero model cost).
    if ((kind === "dm" || grants.joinGroups) && this.#options.groups !== undefined) {
      try {
        const joined = await this.#acceptVerifiedCode(row.accountId, row, invitationCode, [], true);
        this.#store.insertGroupInvite({
          inviteId, accountId: row.accountId, contactId: row.contactId, direction: "in", kind, groupId: joined.groupId, groupName,
          invitationId, invitationCode: null, note, state: "accepted", deliveryPending: false, createdAt: now, updatedAt: now, expiresAt,
        });
        if (kind === "dm") this.#linkDmGroup(row.contactId, joined.groupId);
        else this.#changed(row.accountId, row.contactId);
        return { inviteId, state: "accepted", groupId: joined.groupId };
      } catch {
        // If auto-join couldn't finish yet (transient), keep it pending so the next open/sync joins cleanly.
      }
    }

    this.#store.insertGroupInvite({
      inviteId, accountId: row.accountId, contactId: row.contactId, direction: "in", kind, groupId, groupName,
      invitationId, invitationCode, note, state: "pending", deliveryPending: false, createdAt: now, updatedAt: now, expiresAt,
    });
    this.#changed(row.accountId, row.contactId);
    return { inviteId, state: "pending", groupId };
  }

  // ---- following what the other side did ------------------------------------------------------------------------------------

  /** One pass: deliver notices and queued group/DM invites, ask about pending requests, and pull pending invites. Never throws. */
  async sync(): Promise<void> {
    if (this.#syncing !== null) return await this.#syncing;
    this.#syncing = (async () => {
      const now = this.#now();
      for (const row of this.#store.followed(now, CONTACT_LIMITS.followMs)) {
        try {
          if (row.noticePending !== null) await this.#deliverNotice(row);
          else if (row.state === "pending_out") await this.#askAbout(row);
        } catch { /* the next pass tries again */ }
      }
      for (const invite of this.#store.pendingDeliveryGroupInvites(now)) {
        try {
          const row = this.#store.contact(invite.contactId);
          if (row !== null && row.state === "active") await this.#deliverGroupInvite(row, invite);
        } catch { /* retry next pass */ }
      }
      const active = this.#store.activeContacts().sort((a, b) => a.contactId < b.contactId ? -1 : 1);
      const from = this.#nextActive < active.length ? this.#nextActive : 0;
      this.#nextActive = from + ACTIVE_PER_PASS;
      for (const row of active.slice(from, from + ACTIVE_PER_PASS)) {
        if (row.dmGroupId === null && this.#store.pendingGroupInvitesForContact(row.contactId, "in", now).some(inv => inv.kind === "dm")) {
          try { await this.openChat(row.accountId, row.contactId); } catch { /* retry after reconnect */ }
        }
        try { await this.#pullGroupInvites(row); } catch { /* retry next pass */ }
      }
    })().finally(() => { this.#syncing = null; });
    return await this.#syncing;
  }

  /**
   * `POST /contacts/sync`: the same pass, then this account's contacts that the other engine cannot tell about a change (it has no address of
   * this engine) are asked about too. Answers the account's list once it is done.
   */
  async refresh(accountId: string): Promise<ContactView[]> {
    await this.sync();
    const silent = this.#store.contactsOf(accountId).filter(row => row.state === "active" && row.direction === "out").slice(0, 50);
    for (const row of silent) {
      try { await this.#askAbout(row); } catch { /* left as it was; the next refresh asks again */ }
    }
    return this.list(accountId);
  }

  async #askAbout(row: ContactRow): Promise<void> {
    if (row.peerContactId === null) return;
    const target = await this.#dialTargetFor(row);
    if (target === null) return;
    let answer: Record<string, unknown>;
    try {
      answer = await this.#call(target, row.peerEngineId, "GET", `/contacts/${encodeURIComponent(row.peerContactId)}`, row.peerContactId);
    } catch (error) {
      if (error instanceof ContactError && error.reason === "not_found") this.#applyPeerState(row, "removed");
      return;
    }
    if (answer.state === "active" || answer.state === "declined" || answer.state === "removed") this.#applyPeerState(row, answer.state);
  }

  /** What the other side's state means for this row. */
  #applyPeerState(row: ContactRow, peer: PeerState): ContactRow {
    if (peer === "pending") return row;
    let patch: { state: ContactState; endedBy?: "them" } | null = null;
    if (peer === "active" && row.state === "pending_out") patch = { state: "active" };
    else if (peer === "declined" && row.state === "pending_out") patch = { state: "declined", endedBy: "them" };
    else if (peer === "removed" && (row.state === "active" || row.state === "pending_out" || row.state === "pending_in")) patch = { state: "removed", endedBy: "them" };
    if (patch === null) return row;
    const updated = this.#store.update(row.contactId, row.revision, { ...patch, noticePending: null }, this.#now());
    if (updated === null) return this.#store.contact(row.contactId) ?? row;
    this.#changed(row.accountId, row.contactId);
    return updated;
  }

  start(): void {
    if (this.#timer !== null || !this.available()) return;
    this.#timer = setInterval(() => { void this.sync(); }, this.#options.syncMs ?? CONTACT_LIMITS.syncMs);
    (this.#timer as { unref?: () => void }).unref?.();
    void this.sync();
  }

  close(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  // ---- calling another engine -----------------------------------------------------------------------------------------------

  #fetcherFor(peer: ContactPeerAddress): typeof fetch {
    // Somebody of this very engine: the same signed call and the same checks, without leaving the process.
    if (peer.engineId === this.#options.engine?.identity.id) {
      const answer = createContactLinkHandler(this);
      return Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        await answer(new Request(`http://engine.invalid${String(input).slice(peer.origin.length)}`, init)) ?? new Response(null, { status: 404 }), { preconnect: () => {} }) as typeof fetch;
    }
    if (this.#options.transport !== undefined) return this.#options.transport(peer);
    if (isP2pOrigin(peer.origin) || typeof peer.certPin !== "string" || peer.certPin === "") {
      throw new ContactError("unavailable", "peer_unreachable", "Reaching this contact requires a P2P relay transport.");
    }
    return createPinnedTlsFetch({ certPin: peer.certPin, expectedOrigin: peer.origin, ...(peer.resolvedAddress === undefined ? {} : { resolvedAddress: peer.resolvedAddress }) });
  }

  async #callRaw(
    peer: ContactPeerAddress,
    audience: string,
    method: "GET" | "POST",
    suffix: string,
    subject: string,
    options?: { body?: string; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<Response> {
    const identity = this.#engine();
    const path = `${CONTACT_LINK_PATH}${suffix}`;
    const fetcher = this.#fetcherFor(peer);
    const timeout = AbortSignal.timeout(this.#options.callTimeoutMs ?? 60_000);
    const signal = options?.signal !== undefined ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      return await fetcher(`${peer.origin}${path}`, {
        method,
        headers: {
          ...(options?.headers ?? {}),
          authorization: signContactAuth(identity, { audience, subject, method, path, at: this.#now() }),
        },
        ...(options?.body === undefined ? {} : { body: options.body }),
        redirect: "manual",
        signal,
      });
    } catch {
      throw new ContactError("unavailable", "peer_unreachable", "The other person's engine cannot be reached (it may be offline, or its address or certificate is not the one on the card). Try again when they are online.");
    }
  }

  async #call(peer: ContactPeerAddress, audience: string, method: "GET" | "POST", suffix: string, subject: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const identity = this.#engine();
    const path = `${CONTACT_LINK_PATH}${suffix}`;
    const fetcher = this.#fetcherFor(peer);
    let response: Response;
    try {
      response = await fetcher(`${peer.origin}${path}`, {
        method,
        headers: { authorization: signContactAuth(identity, { audience, subject, method, path, at: this.#now() }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "manual",
        signal: AbortSignal.timeout(this.#options.callTimeoutMs ?? 20_000),
      });
    } catch {
      throw new ContactError("unavailable", "peer_unreachable", "The other person's engine cannot be reached (it may be offline, or its address or certificate is not the one on the card). Try again when they are online.");
    }
    const answer = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!isRecord(answer)) {
      throw new ContactError("unavailable", "peer_unsupported", "The other person's engine does not offer contacts at that address (it may need an update).");
    }
    if (!response.ok) {
      const details = isRecord(answer?.details) ? answer.details : {};
      const reason = typeof details.reason === "string" && /^[a-z_]{1,40}$/u.test(details.reason) ? details.reason : `http_${response.status}`;
      const code = response.status === 404 ? "not_found" : response.status >= 500 ? "unavailable" : "not_granted";
      const message = typeof answer?.message === "string" && answer.message.length <= 300 ? answer.message : "The other person's engine refused.";
      throw new ContactError(code, reason, message);
    }
    return answer;
  }

  // ---- the link side: what other engines ask ------------------------------------------------------------------------------

  /** Checks a signed call; answers the calling engine's id. `publicKey` is the key the caller must hold. */
  #verify(header: string | null, publicKey: string, subject: string, method: string, path: string): string {
    const identity = this.#engine();
    const parts = parseContactAuth(header);
    const now = this.#now();
    if (parts === null || Math.abs(now - parts.at) > CONTACT_LIMITS.authWindowMs) throw new ContactError("not_granted", "signature_refused", "A signed request of the calling engine is required.");
    if (!verifyContactAuth(publicKey, parts, { audience: identity.id, subject, method, path })) throw new ContactError("not_granted", "signature_refused", "The request's signature does not verify.");
    if (!this.#store.useNonce(parts.engineId, parts.nonce, now, CONTACT_LIMITS.authWindowMs)) throw new ContactError("not_granted", "signature_refused", "This request was already used.");
    return parts.engineId;
  }

  /** What a calling engine says about where it can be reached, as far as this engine may and can use it. */
  async #offeredAddress(link: unknown, engineId: string, friend: boolean): Promise<Pick<ContactRow, "peerOrigin" | "peerCertPin" | "peerRelayUrl" | "peerRelayCertPin">> {
    const offered = offeredLinkOf(link, engineId), out = { peerOrigin: null as string | null, peerCertPin: null as string | null, peerRelayUrl: null as string | null, peerRelayCertPin: null as string | null };
    if (offered === null) return out;
    // Accept peer's relay URL if it equals our own configured relay or passes outbound policy.
    if (offered.relayUrl !== null && (offered.relayUrl === this.#options.engine?.relayLink?.url || await this.#peerLinkUsable({ origin: offered.relayUrl }) !== null)) {
      out.peerRelayUrl = offered.relayUrl;
      out.peerRelayCertPin = offered.relayCertPin;
    }
    if (!(friend && out.peerRelayUrl !== null) && !isP2pOrigin(offered.origin) && offered.certPin !== null && await this.#peerLinkUsable({ origin: offered.origin, certPin: offered.certPin }) !== null) {
      out.peerOrigin = offered.origin;
      out.peerCertPin = offered.certPin;
    }
    if (out.peerOrigin === null && out.peerRelayUrl !== null) out.peerOrigin = p2pOriginOf(engineId);
    return out;
  }

  /** Counts one request by username; the answer says whether a name exists here, so nobody may ask for many. */
  #countNamed(engineId: string): void {
    const now = this.#now();
    if (now >= this.#named.until) this.#named = { until: now + 3_600_000, total: 0, engines: new Map() };
    const mine = (this.#named.engines.get(engineId) ?? 0) + 1;
    if (mine > CONTACT_LIMITS.namedRequestsPerEngine || this.#named.total >= CONTACT_LIMITS.namedRequestsMax) throw new ContactError("not_granted", "tries_exceeded", "Too many requests. Try again in an hour.");
    this.#named.engines.set(engineId, mine);
    this.#named.total += 1;
  }

  /** `POST /requests` with a username: somebody from elsewhere asks a person of this account server, who answers as to any request. */
  async #linkNamedRequest(header: string | null, method: string, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const identity = this.#engine(), accountOf = this.#options.accountOf, parts = parseContactAuth(header), from = isRecord(body.from) ? body.from : {};
    const displayName = cleanText(from.displayName, CONTACT_LIMITS.displayNameMaxChars), username = cleanText(body.username, CONTACT_LIMITS.displayNameMaxChars);
    const note = body.note === undefined ? null : cleanText(body.note, CONTACT_LIMITS.noteMaxChars);
    const { publicKey, accountId } = from, { contactId: peerContactId } = body;
    if (accountOf === undefined) throw new ContactError("unavailable", "peer_unsupported", "This engine is not an account server.");
    if (parts === null || !isEngineId(parts.engineId) || !isPublicKey(publicKey) || typeof accountId !== "string" || !accountPattern.test(accountId) || typeof peerContactId !== "string" || !idPattern.test(peerContactId)
      || displayName === null || username === null || (body.note !== undefined && note === null)) throw new ContactError("invalid_request", "invalid_request", "A request by username needs username, contactId and from {accountId, displayName, publicKey}.");
    const engineId = this.#verify(header, publicKey, peerContactId, method, path);
    this.#countNamed(engineId);
    const to = accountOf(username);
    if (to === null || !this.#options.directory.accountEnabled(to) || (engineId === identity.id && accountId === to)) throw new ContactError("not_found", "user_not_found", "Nobody here has this username.");
    const address = await this.#offeredAddress(body.link, engineId, true), now = this.#now();
    const { row, before } = this.#store.transaction((): { row: ContactRow; before: ContactState | null } => {
      const known = this.#store.knownKey(engineId);
      if (known !== null && known !== publicKey) throw new ContactError("not_granted", "engine_key_mismatch", "This engine is known here under another key.");
      const live = this.#store.live(to, engineId, accountId);
      if (live !== null) {
        // This side asked too, so both agree. A contact that is one stays one: the other side may only have lost its copy of it.
        const state = live.state === "pending_out" ? "active" as const : live.state;
        return { row: this.#store.update(live.contactId, live.revision, { ...(address.peerOrigin === null ? {} : address), peerContactId, state, noticePending: null }, now) ?? live, before: live.state };
      }
      if (this.#store.count(to, ["pending_in"]) >= CONTACT_LIMITS.pendingInMax) throw new ContactError("not_granted", "pending_full", "This person has too many waiting requests. Try again later.");
      if (this.#store.count(to, ["pending_in", "pending_out", "active"]) >= CONTACT_LIMITS.contactsMax) throw new ContactError("not_granted", "contacts_full", "This person cannot take more contacts.");
      const contactId = newContactId();
      this.#store.insertContact({
        contactId, accountId: to, direction: "in", state: "pending_in", peerEngineId: engineId, peerPublicKey: publicKey, peerAccountId: accountId, peerDisplayName: displayName, ...address,
        peerContactId, inviteId: null, note, endedBy: null, noticePending: null, createdAt: now, updatedAt: now,
      });
      return { row: this.#store.contact(contactId)!, before: null };
    });
    if (before !== row.state) this.#changed(to, row.contactId);
    return { contactId: row.contactId, state: peerStateOf(row.state), peer: { engineId: identity.id, publicKey: identity.publicKey, accountId: to, displayName: this.#label(to) } };
  }

  /** `POST /requests`: an engine presents a card's secret on behalf of one of its accounts. */
  async linkRequest(header: string | null, method: string, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (body.username !== undefined) return await this.#linkNamedRequest(header, method, path, body);
    const identity = this.#engine();
    const from = isRecord(body.from) ? body.from : null;
    const parts = parseContactAuth(header);
    if (from === null || parts === null || !isEngineId(parts.engineId) || !isPublicKey(from.publicKey) || typeof from.accountId !== "string" || !accountPattern.test(from.accountId)
      || typeof body.inviteId !== "string" || !invitePattern.test(body.inviteId) || typeof body.secret !== "string" || typeof body.to !== "string"
      || typeof body.contactId !== "string" || !idPattern.test(body.contactId)) {
      throw new ContactError("invalid_request", "invalid_request", "A contact request needs inviteId, secret, contactId, to and from {accountId, displayName, publicKey}.");
    }
    const displayName = cleanText(from.displayName, CONTACT_LIMITS.displayNameMaxChars);
    if (displayName === null) throw new ContactError("invalid_request", "invalid_request", "from.displayName must be a plain name.");
    const engineId = this.#verify(header, from.publicKey, body.inviteId, method, path);
    if (engineId === identity.id && from.accountId === body.to) throw new ContactError("invalid_request", "own_code", "An account cannot be its own contact.");
    const inviteId = body.inviteId;
    const secret = body.secret;
    const to = body.to;
    const peerContactId = body.contactId;
    const publicKey = from.publicKey;
    const now = this.#now();
    // The secret is checked outside the transaction so that a wrong one is counted even though the call is refused.
    const presented = this.#store.invite(inviteId);
    if (presented === null || presented.accountId !== to || !this.#options.directory.accountEnabled(to)) throw new ContactError("not_granted", "invite_invalid", "This contact card is not valid here.");
    if (presented.failures >= CONTACT_LIMITS.failuresMax) throw new ContactError("not_granted", "invite_locked", "This contact card was tried with a wrong secret too often and is locked. Ask for a new one.");
    if (!contactSecretMatches(secret, presented.secretDigest)) {
      this.#store.failInvite(inviteId);
      throw new ContactError("not_granted", "invite_invalid", "This contact card is not valid here.");
    }
    // Only a caller that proved the card's secret gets its offered address looked at (a DNS lookup is not free).
    const { peerOrigin, peerCertPin, peerRelayUrl, peerRelayCertPin } = await this.#offeredAddress(body.link, engineId, presented.friend);
    const outcome = this.#store.transaction((): { row: ContactRow; fresh: boolean } => {
      const invite = this.#store.invite(inviteId)!;
      const known = this.#store.knownKey(engineId);
      if (known !== null && known !== publicKey) throw new ContactError("not_granted", "engine_key_mismatch", "This engine is known here under another key.");
      const live = this.#store.live(to, engineId, from.accountId as string);
      const usedHere = invite.state === "used" && live !== null && invite.usedByContact === live.contactId;
      if (invite.state === "revoked") throw new ContactError("not_granted", "invite_revoked", "The person withdrew this contact card.");
      if (now > invite.expiresAt && !usedHere) throw new ContactError("not_granted", "invite_expired", "This contact card has expired. Ask for a new one.");
      if (invite.state === "used" && !usedHere) throw new ContactError("not_granted", "invite_used", "This contact card was already used. Ask for a new one.");
      if (live !== null) {
        if (live.state === "active" || live.state === "pending_in") {
          if (live.peerContactId !== peerContactId || (peerRelayUrl !== null && live.peerRelayUrl !== peerRelayUrl)) {
            const patched = this.#store.update(live.contactId, live.revision, {
              peerContactId,
              ...(peerOrigin === null ? {} : { peerOrigin, peerCertPin }),
              ...(peerRelayUrl === null ? {} : { peerRelayUrl, peerRelayCertPin }),
            }, now);
            return { row: patched ?? live, fresh: false };
          }
          return { row: live, fresh: false };
        }
        if (invite.friend && live.state === "pending_out") {
          const upgraded = this.#store.update(live.contactId, live.revision, {
            state: "active",
            peerContactId,
            ...(peerOrigin === null ? {} : { peerOrigin, peerCertPin }),
            ...(peerRelayUrl === null ? {} : { peerRelayUrl, peerRelayCertPin }),
          }, now);
          const existingGrants = this.#store.grants(live.contactId);
          this.#store.putGrants({ ...existingGrants, allowGroupInvites: true, joinGroups: true, updatedAt: now });
          return { row: upgraded ?? live, fresh: true };
        }
        throw new ContactError("revision_conflict", "state_conflict", "A request to this person is already waiting on their side.");
      }
      if (invite.state === "used") throw new ContactError("not_granted", "invite_used", "This contact card was already used. Ask for a new one.");
      if (this.#store.count(to, ["pending_in"]) >= CONTACT_LIMITS.pendingInMax) throw new ContactError("not_granted", "pending_full", "This person has too many waiting requests. Try again later.");
      if (this.#store.count(to, ["pending_in", "pending_out", "active"]) >= CONTACT_LIMITS.contactsMax) throw new ContactError("not_granted", "contacts_full", "This person cannot take more contacts.");
      const contactId = newContactId();
      this.#store.insertContact({
        contactId, accountId: to, direction: "in", state: invite.friend ? "active" : "pending_in", peerEngineId: engineId, peerPublicKey: publicKey, peerAccountId: from.accountId as string,
        peerDisplayName: displayName, peerOrigin, peerCertPin, peerRelayUrl, peerRelayCertPin, peerContactId, inviteId, note: invite.note,
        endedBy: null, noticePending: null, createdAt: now, updatedAt: now,
      });
      if (invite.friend) {
        this.#store.putGrants({ contactId, allowGroupInvites: true, joinGroups: true, agents: [], updatedAt: now });
      }
      if (!invite.reusable) {
        this.#store.setInviteState(inviteId, "used", now, contactId);
      }
      return { row: this.#store.contact(contactId)!, fresh: true };
    });
    if (outcome.fresh) this.#changed(to, outcome.row.contactId);
    return {
      contactId: outcome.row.contactId,
      state: peerStateOf(outcome.row.state),
      peer: { engineId: identity.id, publicKey: identity.publicKey, accountId: to, displayName: this.#label(to) },
    };
  }

  /** The row a signed call about `contactId` may address: it must exist and belong to the calling engine. */
  #peerRow(header: string | null, contactId: string, method: string, path: string): ContactRow {
    const row = idPattern.test(contactId) ? this.#store.contact(contactId) : null;
    if (row === null) throw new ContactError("not_found", "not_found", "No such contact here.");
    const engineId = this.#verify(header, row.peerPublicKey, contactId, method, path);
    if (engineId !== row.peerEngineId) throw new ContactError("not_found", "not_found", "No such contact here.");
    return row;
  }

  /** Same as `#peerRow`, and requires the contact relation to be `active`. */
  #activePeerRow(header: string | null, contactId: string, method: string, path: string): ContactRow {
    const row = this.#peerRow(header, contactId, method, path);
    if (row.state !== "active") throw new ContactError("not_granted", "not_active", "This contact is not active.");
    return row;
  }

  /** `GET /contacts/:id`: the calling engine asks how this side stands. */
  linkStatus(header: string | null, method: string, path: string, contactId: string): Record<string, unknown> {
    const row = this.#peerRow(header, contactId, method, path);
    return { contactId: row.contactId, state: peerStateOf(row.state) };
  }

  /** `POST /contacts/:id/notice`: the calling engine tells this one that its side became active, declined or removed. */
  linkNotice(header: string | null, method: string, path: string, contactId: string, body: Record<string, unknown>): Record<string, unknown> {
    const row = this.#peerRow(header, contactId, method, path);
    if (body.state !== "active" && body.state !== "declined" && body.state !== "removed") throw new ContactError("invalid_request", "invalid_request", "state must be active, declined or removed.");
    let current = row;
    if (row.peerContactId === null && typeof body.contactId === "string" && idPattern.test(body.contactId)) {
      current = this.#store.update(row.contactId, row.revision, { peerContactId: body.contactId }, this.#now()) ?? row;
    }
    const after = this.#applyPeerState(current, body.state);
    return { contactId: after.contactId, state: peerStateOf(after.state) };
  }

  /** `GET /contacts/:id/agents` (C2): lists local Agents granted to this active contact. */
  linkAgents(header: string | null, method: string, path: string, contactId: string): { agents: ContactPeerAgentView[] } {
    const row = this.#activePeerRow(header, contactId, method, path);
    const grants = this.#store.grants(row.contactId);
    const day = utcDayKey(this.#now());
    const agents: ContactPeerAgentView[] = [];
    for (const grant of grants.agents) {
      if (grant.ownerAccountId !== row.accountId) continue;
      const info = this.#options.agents?.getOwnedLocal(row.accountId, grant.agentId);
      if (info === null || info === undefined) continue;
      agents.push({
        agentId: info.agentId,
        name: info.name,
        description: info.description,
        streaming: true,
        dailyRuns: grant.dailyRuns,
        usedToday: this.#store.usageToday(row.contactId, row.accountId, info.agentId, day),
      });
    }
    return { agents };
  }

  /** `GET /contacts/:id/agents/:agentId/card` (C2): returns the A2A 1.0 AgentCard for one granted Agent. */
  linkAgentCard(header: string | null, method: string, path: string, contactId: string, agentId: string): Record<string, unknown> {
    const row = this.#activePeerRow(header, contactId, method, path);
    if (!AGENT_ID_RE.test(agentId)) throw new ContactError("not_found", "not_found", "Agent not found.");
    const grants = this.#store.grants(row.contactId);
    const grant = grants.agents.find(g => g.ownerAccountId === row.accountId && g.agentId === agentId);
    if (grant === undefined) throw new ContactError("not_granted", "agent_not_granted", "This Agent is not shared with you.");
    const info = this.#options.agents?.getOwnedLocal(row.accountId, agentId);
    if (info === null || info === undefined || this.#options.agents === undefined) throw new ContactError("not_found", "not_found", "Agent not found.");
    const base = this.#options.engine?.publicLink?.origin ?? p2pOriginOf(this.#engine().id);
    const interfaceUrl = `${base}${CONTACT_LINK_PATH}/contacts/${encodeURIComponent(row.contactId)}/agents/${encodeURIComponent(agentId)}/a2a`;
    return this.#options.agents.contactCardOf(row.accountId, info.view, interfaceUrl) as Record<string, unknown>;
  }

  /** `POST /contacts/:id/agents/:agentId/a2a` (C2): executes A2A 1.0 JSON-RPC (JSON or SSE) under per-contact grants & daily budget. */
  async linkAgentA2a(header: string | null, method: string, path: string, contactId: string, agentId: string, request: Request): Promise<Response> {
    const row = this.#activePeerRow(header, contactId, method, path);
    if (!AGENT_ID_RE.test(agentId)) throw new ContactError("not_found", "not_found", "Agent not found.");
    const grants = this.#store.grants(row.contactId);
    const grant = grants.agents.find(g => g.ownerAccountId === row.accountId && g.agentId === agentId);
    if (grant === undefined) throw new ContactError("not_granted", "agent_not_granted", "This Agent is not shared with you.");
    if (this.#options.agents === undefined) throw new ContactError("unavailable", "a2a_unavailable", "A2A execution is not available on this engine.");
    const info = this.#options.agents.getOwnedLocal(row.accountId, agentId);
    if (info === null) throw new ContactError("not_found", "not_found", "Agent not found.");

    // Peek at the request body to check daily budget BEFORE admitting a new task.
    const rawBody = await request.text();
    let parsed: unknown;
    try { parsed = JSON.parse(rawBody); } catch { parsed = undefined; }
    const rec = isRecord(parsed) ? parsed : null;
    const isSend = rec !== null && (rec.method === "SendMessage" || rec.method === "SendStreamingMessage");
    const msg = isRecord(rec?.params) && isRecord(rec.params.message) ? rec.params.message : null;
    const isNewTask = isSend && !(typeof msg?.taskId === "string" && msg.taskId !== "");
    const day = utcDayKey(this.#now());
    if (isNewTask && grant.dailyRuns !== null) {
      const used = this.#store.usageToday(row.contactId, row.accountId, agentId, day);
      if (used >= grant.dailyRuns) {
        throw new ContactError("not_granted", "budget_exceeded", "Your daily run budget for this Agent is used up; it resets at 00:00 UTC.");
      }
    }
    const headers = new Headers(request.headers);
    if (!headers.has("a2a-version")) headers.set("a2a-version", "1.0");
    const cloned = new Request(request.url, { method: request.method, headers, body: rawBody, signal: request.signal });
    const { response, isNewTask: admittedNew } = await this.#options.agents.handleContactRpc(cloned, {
      contactId: row.contactId, ownerAccountId: row.accountId, view: info.view,
    });
    if (admittedNew && response.ok) {
      this.#store.bumpUsage(row.contactId, row.accountId, agentId, day);
    }
    return response;
  }

  /** `POST /contacts/:id/dm`: peer asks this reachable engine to open/return their 1:1 DM group + fresh invitation code. */
  linkOpenDm(header: string | null, method: string, path: string, contactId: string): Record<string, unknown> {
    const row = this.#activePeerRow(header, contactId, method, path);
    const groups = this.#options.groups;
    if (groups === undefined) throw new ContactError("unavailable", "groups_unavailable", "Group chat is not available on this engine.");
    let groupId: string;
    let created = false;
    if (row.dmGroupId !== null && groups.hasLiveGroup(row.accountId, row.dmGroupId)) {
      groupId = row.dmGroupId;
    } else {
      const myName = this.#label(row.accountId);
      const groupName = `${myName} & ${row.peerDisplayName}`.slice(0, 120);
      const before = this.#formerDm(row);
      try { groupId = before ?? groups.createDmGroup(row.accountId, groupName).groupId; } catch (error) { throw mapGroupError(error); }
      created = before === null;
      this.#linkDmGroup(row.contactId, groupId);
    }
    let inv: { invitationId: string; code: string; expiresAt: number };
    try { inv = groups.createInvitation(row.accountId, groupId, { note: "Direct chat", expiresInDays: CONTACT_LIMITS.maxDays }, this.#peerRelay(row)); } catch (error) { throw mapGroupError(error); }
    return { groupId, created, invitationId: inv.invitationId, invitationCode: inv.code, expiresAt: inv.expiresAt };
  }

  /** `GET /contacts/:id/group-invites` (C4): lets the peer pull pending outbound group/DM invitations queued for them. */
  linkListGroupInvites(header: string | null, method: string, path: string, contactId: string): { displayName: string; invites: Array<Record<string, unknown>> } {
    const row = this.#activePeerRow(header, contactId, method, path);
    const pending = this.#store.pendingGroupInvitesForContact(row.contactId, "out", this.#now()).filter(item => item.invitationCode !== null);
    return {
      displayName: this.#label(row.accountId),
      invites: pending.map(item => ({
        inviteId: item.inviteId,
        kind: item.kind,
        groupId: item.groupId,
        groupName: item.groupName,
        invitationId: item.invitationId,
        invitationCode: item.invitationCode,
        expiresAt: item.expiresAt,
        ...(item.note === null ? {} : { note: item.note }),
      })),
    };
  }

  /** `POST /contacts/:id/group-invites` (C4): receives a DM or group invitation pushed over the signed contact link. */
  async linkReceiveGroupInvite(header: string | null, method: string, path: string, contactId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const row = this.#activePeerRow(header, contactId, method, path);
    return await this.#ingestInboundGroupInvite(row, body);
  }
}

export { type ContactCodeBody };
