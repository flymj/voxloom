/**
 * Contacts between people on different engines (C1 of Flybots design 2026-12-10-p2p-contacts.md).
 *
 * A contact is a standing, two-way relation between one account on this engine and one account on another engine. It starts from a contact
 * card: a one-time code the inviter's engine mints and the inviter hands over out of band (QR, chat, mail). The invitee's engine reads the code,
 * calls the inviter's engine over pinned TLS, proves it holds the code's one-time secret and signs the request with its own engine key. The
 * inviter sees a request with the invitee's name and engine fingerprint and accepts or declines. Nothing here grants an Agent, a group or a
 * file: C2 adds what a contact may see. Pure types and limits; no I/O.
 */

export const CONTACT_CODE_PREFIX = "vxc1_";
export const CONTACT_LINK_PATH = "/api/contact-link/v1";

export const CONTACT_LIMITS = {
  /** An invitation lives this long unless asked otherwise, and never longer than `maxDays`. */
  defaultDays: 7,
  maxDays: 30,
  noteMaxChars: 280,
  displayNameMaxChars: 120,
  /** Open invitations per account. */
  openInvitesMax: 20,
  /** Wrong secrets an invitation tolerates before it locks. */
  failuresMax: 10,
  /** Requests waiting for this account's answer; more are refused until some are answered. */
  pendingInMax: 50,
  /** Contacts per account, in any live state. */
  contactsMax: 500,
  /** How often an engine asks the other side about a request it sent, and re-sends a notice it could not deliver. */
  syncMs: 60_000,
  /** A request this engine sent stops being followed this long after it was sent; the inviter can still answer it and the next manual refresh reads it. */
  followMs: 31 * 86_400_000,
  /** Link calls are signed with a time; this is how far either clock may be off. */
  authWindowMs: 5 * 60_000,
  bodyMaxBytes: 64 * 1024,
  inviteIdPattern: "^ci_[A-Za-z0-9_-]{16}$",
  contactIdPattern: "^ct_[A-Za-z0-9_-]{22}$",
  accountIdPattern: "^[A-Za-z0-9._:-]{1,128}$",
} as const;

export type ContactState = "pending_in" | "pending_out" | "active" | "declined" | "removed";
export const CONTACT_STATES: readonly ContactState[] = ["active", "declined", "pending_in", "pending_out", "removed"];
/** A state worth keeping one row for per (account, peer): a second invitation between the same two people meets the existing row. */
export const LIVE_STATES: readonly ContactState[] = ["active", "pending_in", "pending_out"];
export type InviteState = "open" | "used" | "revoked";

/** What a peer's engine tells this one about its own row. `pending` covers both directions. */
export type PeerState = "pending" | "active" | "declined" | "removed";

export type ContactErrorCode = "invalid_request" | "not_found" | "not_granted" | "unavailable" | "payload_too_large" | "revision_conflict";

/** A refusal with one of the Agent API's closed codes and a distinct machine reason (`details.toolCode` there, `details.reason` on the link). */
export class ContactError extends Error {
  constructor(readonly code: ContactErrorCode, readonly reason: string, message: string) {
    super(message);
    this.name = "ContactError";
  }
}

/** The distinct reasons a contact call is refused with. */
export const CONTACT_REASONS = [
  "contacts_full", "engine_key_mismatch", "invalid_code", "invalid_link", "invite_expired", "invite_invalid", "invite_locked", "invite_revoked", "invite_used", "invites_full",
  "no_engine", "no_public_origin", "not_found", "own_code", "peer_unreachable", "peer_unsupported", "pending_full", "private_address", "signature_refused", "state_conflict",
] as const;

/** The person on the other side, as the owner's client may see it: a name and a fingerprint to compare by eye; never an id, key or address. */
export interface ContactPeerView {
  displayName: string;
  /** `xxxx-xxxx-xxxx-xxxx` of the peer engine's public key: compare it with what the other person reads on their screen. */
  engineFingerprint: string;
}

export interface ContactView {
  contactId: string;
  state: ContactState;
  /** `in`: they used my card. `out`: I used theirs. */
  direction: "in" | "out";
  peer: ContactPeerView;
  createdAt: number;
  updatedAt: number;
  /** For `removed`: who ended it. For `declined`: who declined. */
  endedBy?: "you" | "them";
  /** True while a change of this side could not yet be told to the other engine (it is retried). */
  noticePending?: boolean;
  /** The note the inviter wrote on the card (shown to both). */
  note?: string;
}

export interface ContactInviteView {
  inviteId: string;
  state: InviteState;
  expired: boolean;
  createdAt: number;
  expiresAt: number;
  note?: string;
}

export interface ContactInviteCreated {
  inviteId: string;
  /** The contact card. It carries a one-time secret: whoever holds it can ask to become a contact until it is used, revoked or expired. */
  code: string;
  expiresAt: number;
}

/** What reading a code shows before connecting: computed locally from the code, nothing is sent. */
export interface ContactCodePreview {
  peer: ContactPeerView;
  /** The address is on a private network (LAN, VPN): connecting needs `allowPrivate`. */
  privateAddress: boolean;
  /** A live contact or request with this person already exists here. */
  existing: ContactView | null;
  note?: string;
}
