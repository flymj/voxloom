/**
 * Contacts between people on different engines (C1–C4 of Flybots design 2026-12-10-p2p-contacts.md).
 *
 * - C1: Contact cards (`vxc1_…`), two-way pairing, signed `VoxContact v1` calls.
 * - Direct chat: 1-click idempotent 1:1 DM group per active contact over the contact link.
 * - C2: Per-contact Agent grants (visibility, daily run budgets, `allowGroupInvites`) and A2A 1.0 over the contact link.
 * - C3: Key-dialed cards and links (`vxp2p://<engineId>` + relay URL) working behind NAT without a public IP.
 * - C4: Group invitations sent and received directly over the contact link.
 * Pure types and limits; no I/O.
 */

export const CONTACT_CODE_PREFIX = "vxc1_";
export const CONTACT_LINK_PATH = "/api/contact-link/v1";

export const CONTACT_LIMITS = {
  /** An invitation lives this long unless asked otherwise, and never longer than `maxDays` (`reusableMaxDays` for reusable cards). */
  defaultDays: 7,
  maxDays: 30,
  reusableMaxDays: 365,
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
  /** C2: maximum local Agents granted to a single contact. */
  grantsAgentsMax: 32,
  /** C2: maximum daily runs cap per granted Agent (null = unlimited). */
  dailyRunsMax: 10_000,
  /** C4: maximum pending group invitations tracked per account. */
  groupInvitesPendingMax: 100,
  /** Requests by username one engine may send, and all of them together, in an hour. */
  namedRequestsPerEngine: 20,
  namedRequestsMax: 200,
  /** How often an engine asks the other side about a request it sent, and re-sends a notice it could not deliver. */
  syncMs: 60_000,
  /** A request this engine sent stops being followed this long after it was sent; the inviter can still answer it and the next manual refresh reads it. */
  followMs: 31 * 86_400_000,
  /** Link calls are signed with a time; this is how far either clock may be off. */
  authWindowMs: 5 * 60_000,
  bodyMaxBytes: 64 * 1024,
  inviteIdPattern: "^ci_[A-Za-z0-9_-]{16}$",
  contactIdPattern: "^ct_[A-Za-z0-9_-]{22}$",
  groupInviteIdPattern: "^cgi_[A-Za-z0-9_-]{16}$",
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
  "a2a_unavailable", "agent_not_granted", "budget_exceeded", "contacts_full", "engine_key_mismatch", "group_invites_disabled", "groups_unavailable",
  "invalid_code", "invalid_link", "invite_expired", "invite_invalid", "invite_locked", "invite_revoked", "invite_used", "invites_full",
  "no_engine", "no_public_origin", "not_active", "not_found", "not_group_admin", "own_code", "peer_unreachable", "peer_unsupported", "pending_full",
  "private_address", "server_unreachable", "signature_refused", "state_conflict", "tries_exceeded", "user_not_found",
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
  /** 1:1 direct chat group id linked to this contact, once started or joined. */
  dmGroupId?: string;
}

export interface ContactInviteView {
  inviteId: string;
  state: InviteState;
  expired: boolean;
  createdAt: number;
  expiresAt: number;
  note?: string;
  reusable?: boolean;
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

// ---- Direct chat & C2 / C4 views -----------------------------------------------------------------------------------------------

export interface ContactChatResult {
  groupId: string;
  /** True when a brand-new 1:1 chat group was created on this press; false when an existing chat was reopened. */
  created: boolean;
  /** True when the peer was offline and will join automatically once they sync. */
  pending: boolean;
}

export interface ContactAgentGrantInput {
  ownerAccountId: string;
  agentId: string;
  /** Maximum new runs this contact may start per UTC day; null or omitted means unlimited. */
  dailyRuns?: number | null;
}

export interface ContactAgentGrantView {
  agent: { ownerAccountId: string; agentId: string };
  name: string;
  dailyRuns: number | null;
  usedToday: number;
}

export interface ContactGrantsView {
  contactId: string;
  /** Whether this contact may invite you to groups or start 1:1 chats (default true). */
  allowGroupInvites: boolean;
  /** Whether their group invitations are accepted at once, without any of your Agents (on for friends; otherwise each one waits for you). */
  joinGroups: boolean;
  agents: ContactAgentGrantView[];
  updatedAt: number;
}

export interface ContactPeerAgentView {
  agentId: string;
  name: string;
  description: string;
  streaming: boolean;
  dailyRuns: number | null;
  usedToday: number;
}

export type ContactGroupInviteKind = "dm" | "group";
export type ContactGroupInviteState = "pending" | "accepted" | "declined" | "revoked" | "expired";
export const CONTACT_GROUP_INVITE_KINDS: readonly ContactGroupInviteKind[] = ["dm", "group"];
export const CONTACT_GROUP_INVITE_STATES: readonly ContactGroupInviteState[] = ["accepted", "declined", "expired", "pending", "revoked"];

export interface ContactGroupInviteView {
  inviteId: string;
  contactId: string;
  direction: "in" | "out";
  kind: ContactGroupInviteKind;
  groupId: string;
  groupName: string;
  peer: ContactPeerView;
  state: ContactGroupInviteState;
  note?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}
