/**
 * The contacts store: one SQLite file per engine (`<data>/contacts/contacts.db`), rows keyed by the local account they belong to.
 *
 * - `contact_invites`: cards this engine minted (only the secret's digest is kept).
 * - `contacts`: one row per relation as THIS engine sees it. At most one live row (pending or active) per (account, peer engine, peer account).
 * - `contact_nonces`: nonces of signed link calls seen inside the auth window (a replayed call is refused).
 * - `contact_grants`: C2 per-contact Agent grants and `allow_group_invites`.
 * - `contact_agent_usage`: C2 daily run counts per (contact, agent, UTC day).
 * - `contact_group_invites`: DM and C4 group invitations exchanged over the contact link.
 */
import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ContactGroupInviteKind, ContactGroupInviteState, ContactState, InviteState } from "./model.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS contact_invites(invite_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, secret_digest TEXT NOT NULL, note TEXT, state TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_by_contact TEXT);
CREATE INDEX IF NOT EXISTS contact_invites_account ON contact_invites(account_id, state);
CREATE TABLE IF NOT EXISTS contacts(contact_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, direction TEXT NOT NULL, state TEXT NOT NULL,
  peer_engine_id TEXT NOT NULL, peer_public_key TEXT NOT NULL, peer_account_id TEXT NOT NULL, peer_display_name TEXT NOT NULL,
  peer_origin TEXT, peer_cert_pin TEXT, peer_contact_id TEXT, invite_id TEXT, note TEXT, ended_by TEXT, notice_pending TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_live ON contacts(account_id, peer_engine_id, peer_account_id) WHERE state IN ('pending_in', 'pending_out', 'active');
CREATE INDEX IF NOT EXISTS contacts_account ON contacts(account_id, updated_at);
CREATE TABLE IF NOT EXISTS contact_nonces(engine_id TEXT NOT NULL, nonce TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(engine_id, nonce));
CREATE TABLE IF NOT EXISTS contact_grants(contact_id TEXT PRIMARY KEY, allow_group_invites INTEGER NOT NULL DEFAULT 1, agents_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contact_agent_usage(contact_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL, day TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(contact_id, owner_account_id, agent_id, day));
CREATE TABLE IF NOT EXISTS contact_group_invites(invite_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, contact_id TEXT NOT NULL, direction TEXT NOT NULL, kind TEXT NOT NULL,
  group_id TEXT NOT NULL, group_name TEXT NOT NULL, invitation_id TEXT NOT NULL, invitation_code TEXT, note TEXT, state TEXT NOT NULL,
  delivery_pending INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS contact_group_invites_account ON contact_group_invites(account_id, updated_at);
CREATE INDEX IF NOT EXISTS contact_group_invites_contact ON contact_group_invites(contact_id, direction, state);
`;

export interface InviteRow {
  inviteId: string;
  accountId: string;
  secretDigest: string;
  note: string | null;
  state: InviteState;
  failures: number;
  createdAt: number;
  expiresAt: number;
  /** The card answers a request its maker already agreed to: using it makes the contact at once. */
  friend: boolean;
  /** Reusable personal contact card: stays open until rotated or revoked. */
  reusable: boolean;
  usedAt: number | null;
  usedByContact: string | null;
}

export interface ContactRow {
  contactId: string;
  accountId: string;
  direction: "in" | "out";
  state: ContactState;
  peerEngineId: string;
  peerPublicKey: string;
  peerAccountId: string;
  peerDisplayName: string;
  /** Where the peer's engine can be reached (`https://…` or `vxp2p://…`); null when it gave none. */
  peerOrigin: string | null;
  peerCertPin: string | null;
  /** C3: optional relay URL & cert pin advertised by the peer. */
  peerRelayUrl: string | null;
  peerRelayCertPin: string | null;
  /** The peer engine's own id for this relation. */
  peerContactId: string | null;
  inviteId: string | null;
  note: string | null;
  endedBy: "you" | "them" | null;
  /** The state this side still has to tell the peer (`active`, `declined` or `removed`), or null. */
  noticePending: "active" | "declined" | "removed" | null;
  /** 1:1 DM group id linked to this contact, if any. */
  dmGroupId: string | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

export interface StoredAgentGrant {
  ownerAccountId: string;
  agentId: string;
  dailyRuns: number | null;
}

export interface ContactGrantRow {
  contactId: string;
  allowGroupInvites: boolean;
  /** Their group invitations are accepted at once, without any Agent. Friends start with this on. */
  joinGroups: boolean;
  agents: StoredAgentGrant[];
  updatedAt: number;
}

export interface ContactGroupInviteRow {
  inviteId: string;
  accountId: string;
  contactId: string;
  direction: "in" | "out";
  kind: ContactGroupInviteKind;
  groupId: string;
  groupName: string;
  invitationId: string;
  invitationCode: string | null;
  note: string | null;
  state: ContactGroupInviteState;
  deliveryPending: boolean;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

type Raw = Record<string, string | number | null>;

const inviteOf = (raw: Raw): InviteRow => ({
  inviteId: String(raw.invite_id), accountId: String(raw.account_id), secretDigest: String(raw.secret_digest), note: raw.note === null ? null : String(raw.note),
  state: String(raw.state) as InviteState, failures: Number(raw.failures), createdAt: Number(raw.created_at), expiresAt: Number(raw.expires_at),
  usedAt: raw.used_at === null ? null : Number(raw.used_at), usedByContact: raw.used_by_contact === null ? null : String(raw.used_by_contact), friend: Number(raw.friend) === 1, reusable: Number(raw.reusable) === 1,
});

const contactOf = (raw: Raw): ContactRow => ({
  contactId: String(raw.contact_id), accountId: String(raw.account_id), direction: raw.direction === "in" ? "in" : "out", state: String(raw.state) as ContactState,
  peerEngineId: String(raw.peer_engine_id), peerPublicKey: String(raw.peer_public_key), peerAccountId: String(raw.peer_account_id), peerDisplayName: String(raw.peer_display_name),
  peerOrigin: raw.peer_origin === null ? null : String(raw.peer_origin), peerCertPin: raw.peer_cert_pin === null ? null : String(raw.peer_cert_pin),
  peerRelayUrl: raw.peer_relay_url === undefined || raw.peer_relay_url === null ? null : String(raw.peer_relay_url),
  peerRelayCertPin: raw.peer_relay_cert_pin === undefined || raw.peer_relay_cert_pin === null ? null : String(raw.peer_relay_cert_pin),
  peerContactId: raw.peer_contact_id === null ? null : String(raw.peer_contact_id), inviteId: raw.invite_id === null ? null : String(raw.invite_id),
  note: raw.note === null ? null : String(raw.note), endedBy: raw.ended_by === "you" || raw.ended_by === "them" ? raw.ended_by : null,
  noticePending: raw.notice_pending === "active" || raw.notice_pending === "declined" || raw.notice_pending === "removed" ? raw.notice_pending : null,
  dmGroupId: raw.dm_group_id === undefined || raw.dm_group_id === null ? null : String(raw.dm_group_id),
  createdAt: Number(raw.created_at), updatedAt: Number(raw.updated_at), revision: Number(raw.revision),
});

const groupInviteOf = (raw: Raw): ContactGroupInviteRow => ({
  inviteId: String(raw.invite_id),
  accountId: String(raw.account_id),
  contactId: String(raw.contact_id),
  direction: raw.direction === "out" ? "out" : "in",
  kind: raw.kind === "dm" ? "dm" : "group",
  groupId: String(raw.group_id),
  groupName: String(raw.group_name),
  invitationId: String(raw.invitation_id),
  invitationCode: raw.invitation_code === null ? null : String(raw.invitation_code),
  note: raw.note === null ? null : String(raw.note),
  state: String(raw.state) as ContactGroupInviteState,
  deliveryPending: Number(raw.delivery_pending) === 1,
  createdAt: Number(raw.created_at),
  updatedAt: Number(raw.updated_at),
  expiresAt: Number(raw.expires_at),
});

export type ContactPatch = Partial<Pick<ContactRow, "state" | "peerDisplayName" | "peerOrigin" | "peerCertPin" | "peerRelayUrl" | "peerRelayCertPin" | "peerContactId" | "endedBy" | "noticePending" | "dmGroupId">>;

const COLUMN: Record<keyof ContactPatch, string> = {
  state: "state", peerDisplayName: "peer_display_name", peerOrigin: "peer_origin", peerCertPin: "peer_cert_pin",
  peerRelayUrl: "peer_relay_url", peerRelayCertPin: "peer_relay_cert_pin",
  peerContactId: "peer_contact_id", endedBy: "ended_by", noticePending: "notice_pending", dmGroupId: "dm_group_id",
};

export const utcDayKey = (nowMs: number): string => new Date(nowMs).toISOString().slice(0, 10);

export class ContactStore {
  readonly #db: Database;

  private constructor(db: Database) {
    this.#db = db;
    configureSqliteJournalMode(this.#db);
    this.#db.exec("PRAGMA foreign_keys = ON;");
    this.#db.exec(SCHEMA);
    // Additive columns for C3 relay and 1:1 DM tracking on existing databases.
    try { this.#db.exec("ALTER TABLE contacts ADD COLUMN peer_relay_url TEXT"); } catch { /* exists */ }
    try { this.#db.exec("ALTER TABLE contacts ADD COLUMN peer_relay_cert_pin TEXT"); } catch { /* exists */ }
    try { this.#db.exec("ALTER TABLE contacts ADD COLUMN dm_group_id TEXT"); } catch { /* exists */ }
    try { this.#db.exec("ALTER TABLE contact_invites ADD COLUMN friend INTEGER NOT NULL DEFAULT 0"); } catch { /* exists */ }
    try { this.#db.exec("ALTER TABLE contact_invites ADD COLUMN reusable INTEGER NOT NULL DEFAULT 0"); } catch { /* exists */ }
    try { this.#db.exec("ALTER TABLE contact_grants ADD COLUMN join_groups INTEGER NOT NULL DEFAULT 0"); } catch { /* exists */ }
  }

  static open(file: string): ContactStore {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    return new ContactStore(new Database(file, { create: true }));
  }

  close(): void { this.#db.close(); }

  transaction<T>(work: () => T): T { return this.#db.transaction(work).immediate(); }

  // ---- invitations ---------------------------------------------------------------------------------------------------------

  insertInvite(row: Omit<InviteRow, "failures" | "usedAt" | "usedByContact" | "state" | "reusable"> & { reusable?: boolean }): void {
    this.#db.query("INSERT INTO contact_invites(invite_id, account_id, secret_digest, note, state, failures, created_at, expires_at, friend, reusable) VALUES (?, ?, ?, ?, 'open', 0, ?, ?, ?, ?)")
      .run(row.inviteId, row.accountId, row.secretDigest, row.note, row.createdAt, row.expiresAt, row.friend ? 1 : 0, row.reusable ? 1 : 0);
  }

  invite(inviteId: string): InviteRow | null {
    const raw = this.#db.query("SELECT * FROM contact_invites WHERE invite_id = ?").get(inviteId) as Raw | null;
    return raw === null ? null : inviteOf(raw);
  }

  invitesOf(accountId: string): InviteRow[] {
    return (this.#db.query("SELECT * FROM contact_invites WHERE account_id = ? ORDER BY created_at DESC LIMIT 200").all(accountId) as Raw[]).map(inviteOf);
  }

  openInviteCount(accountId: string, now: number): number {
    return Number((this.#db.query("SELECT COUNT(*) AS n FROM contact_invites WHERE account_id = ? AND state = 'open' AND expires_at >= ?").get(accountId, now) as Raw).n);
  }

  setInviteState(inviteId: string, state: InviteState, now: number, contactId?: string): void {
    this.#db.query("UPDATE contact_invites SET state = ?, used_at = CASE WHEN ? = 'used' THEN ? ELSE used_at END, used_by_contact = COALESCE(?, used_by_contact) WHERE invite_id = ?")
      .run(state, state, now, contactId ?? null, inviteId);
  }

  /** Counts one wrong secret; answers the new count. */
  failInvite(inviteId: string): number {
    this.#db.query("UPDATE contact_invites SET failures = failures + 1 WHERE invite_id = ?").run(inviteId);
    return this.invite(inviteId)?.failures ?? 0;
  }

  // ---- contacts ------------------------------------------------------------------------------------------------------------

  insertContact(row: Omit<ContactRow, "revision" | "peerRelayUrl" | "peerRelayCertPin" | "dmGroupId"> & { peerRelayUrl?: string | null; peerRelayCertPin?: string | null; dmGroupId?: string | null }): void {
    this.#db.query(`INSERT INTO contacts(contact_id, account_id, direction, state, peer_engine_id, peer_public_key, peer_account_id, peer_display_name, peer_origin, peer_cert_pin,
        peer_relay_url, peer_relay_cert_pin, peer_contact_id, invite_id, note, ended_by, notice_pending, dm_group_id, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .run(row.contactId, row.accountId, row.direction, row.state, row.peerEngineId, row.peerPublicKey, row.peerAccountId, row.peerDisplayName, row.peerOrigin, row.peerCertPin,
        row.peerRelayUrl ?? null, row.peerRelayCertPin ?? null, row.peerContactId, row.inviteId, row.note, row.endedBy, row.noticePending, row.dmGroupId ?? null, row.createdAt, row.updatedAt);
  }

  contact(contactId: string): ContactRow | null {
    const raw = this.#db.query("SELECT * FROM contacts WHERE contact_id = ?").get(contactId) as Raw | null;
    return raw === null ? null : contactOf(raw);
  }

  /** The live row between this account and that person, if any. */
  live(accountId: string, peerEngineId: string, peerAccountId: string): ContactRow | null {
    const raw = this.#db.query("SELECT * FROM contacts WHERE account_id = ? AND peer_engine_id = ? AND peer_account_id = ? AND state IN ('pending_in', 'pending_out', 'active')")
      .get(accountId, peerEngineId, peerAccountId) as Raw | null;
    return raw === null ? null : contactOf(raw);
  }

  /** Every row of the account, newest change first (ended ones included, so a person can see that a contact ended). */
  contactsOf(accountId: string): ContactRow[] {
    return (this.#db.query("SELECT * FROM contacts WHERE account_id = ? ORDER BY updated_at DESC, contact_id LIMIT 1000").all(accountId) as Raw[]).map(contactOf);
  }

  activeContacts(): ContactRow[] {
    return (this.#db.query("SELECT * FROM contacts WHERE state = 'active' ORDER BY updated_at DESC LIMIT 500").all() as Raw[]).map(contactOf);
  }

  count(accountId: string, states: readonly ContactState[]): number {
    const marks = states.map(() => "?").join(", ");
    return Number((this.#db.query(`SELECT COUNT(*) AS n FROM contacts WHERE account_id = ? AND state IN (${marks})`).get(accountId, ...states) as Raw).n);
  }

  /** The key this engine already trusts for a peer engine (from any row), so a changed key is refused rather than silently accepted. */
  knownKey(peerEngineId: string): string | null {
    const raw = this.#db.query("SELECT peer_public_key FROM contacts WHERE peer_engine_id = ? ORDER BY created_at LIMIT 1").get(peerEngineId) as Raw | null;
    return raw === null ? null : String(raw.peer_public_key);
  }

  /** Rows the sync loop looks after: requests this engine sent (still pending) and changes not yet told to the peer. */
  followed(now: number, followMs: number): ContactRow[] {
    return (this.#db.query("SELECT * FROM contacts WHERE (state = 'pending_out' AND created_at >= ?) OR notice_pending IS NOT NULL ORDER BY updated_at LIMIT 200")
      .all(now - followMs) as Raw[]).map(contactOf);
  }

  /** Applies a patch when the row is still at `revision`; answers the new row, or null when it moved meanwhile. */
  update(contactId: string, revision: number, patch: ContactPatch, now: number): ContactRow | null {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<[keyof ContactPatch, unknown]>;
    const sets = entries.map(([key]) => `${COLUMN[key]} = ?`);
    const result = this.#db.query(`UPDATE contacts SET ${[...sets, "updated_at = ?", "revision = revision + 1"].join(", ")} WHERE contact_id = ? AND revision = ?`)
      .run(...entries.map(([, value]) => value as string | null), now, contactId, revision);
    return result.changes === 0 ? null : this.contact(contactId);
  }

  /** The same relation under a new id of this side, which the peer was just told; grants, chat and invitations go with it. */
  renew(contactId: string, nextId: string, patch: ContactPatch, now: number): ContactRow {
    for (const table of ["contacts", "contact_grants", "contact_agent_usage", "contact_group_invites"]) this.#db.query(`UPDATE ${table} SET contact_id = ? WHERE contact_id = ?`).run(nextId, contactId);
    return this.update(nextId, this.contact(nextId)!.revision, patch, now)!;
  }

  /** Drops a row that never reached the other engine (a request that could not be delivered leaves nothing behind). */
  deleteContact(contactId: string): void {
    this.#db.query("DELETE FROM contacts WHERE contact_id = ?").run(contactId);
  }

  // ---- C2: per-contact grants & daily usage --------------------------------------------------------------------------------

  grants(contactId: string): ContactGrantRow {
    const raw = this.#db.query("SELECT * FROM contact_grants WHERE contact_id = ?").get(contactId) as Raw | null;
    if (raw === null) return { contactId, allowGroupInvites: true, joinGroups: true, agents: [], updatedAt: 0 };
    let agents: StoredAgentGrant[] = [];
    try {
      const parsed = JSON.parse(String(raw.agents_json));
      if (Array.isArray(parsed)) {
        agents = parsed.filter((item): item is StoredAgentGrant =>
          typeof item === "object" && item !== null && typeof item.ownerAccountId === "string" && typeof item.agentId === "string"
          && (item.dailyRuns === null || (typeof item.dailyRuns === "number" && Number.isInteger(item.dailyRuns) && item.dailyRuns > 0)),
        );
      }
    } catch { agents = []; }
    return { contactId, allowGroupInvites: Number(raw.allow_group_invites) !== 0, joinGroups: Number(raw.join_groups) === 1, agents, updatedAt: Number(raw.updated_at) };
  }

  putGrants(row: ContactGrantRow): void {
    this.#db.query("INSERT INTO contact_grants(contact_id, allow_group_invites, join_groups, agents_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(contact_id) DO UPDATE SET allow_group_invites=excluded.allow_group_invites, join_groups=excluded.join_groups, agents_json=excluded.agents_json, updated_at=excluded.updated_at")
      .run(row.contactId, row.allowGroupInvites ? 1 : 0, row.joinGroups ? 1 : 0, JSON.stringify(row.agents), row.updatedAt);
  }

  usageToday(contactId: string, ownerAccountId: string, agentId: string, day: string): number {
    const raw = this.#db.query("SELECT runs FROM contact_agent_usage WHERE contact_id = ? AND owner_account_id = ? AND agent_id = ? AND day = ?")
      .get(contactId, ownerAccountId, agentId, day) as Raw | null;
    return raw === null ? 0 : Number(raw.runs);
  }

  bumpUsage(contactId: string, ownerAccountId: string, agentId: string, day: string): number {
    this.#db.query("INSERT INTO contact_agent_usage(contact_id, owner_account_id, agent_id, day, runs) VALUES (?, ?, ?, ?, 1) ON CONFLICT(contact_id, owner_account_id, agent_id, day) DO UPDATE SET runs = runs + 1")
      .run(contactId, ownerAccountId, agentId, day);
    return this.usageToday(contactId, ownerAccountId, agentId, day);
  }

  // ---- DM & C4: group invitations over the contact link --------------------------------------------------------------------

  insertGroupInvite(row: ContactGroupInviteRow): void {
    this.#db.query(`INSERT OR REPLACE INTO contact_group_invites(invite_id, account_id, contact_id, direction, kind, group_id, group_name, invitation_id, invitation_code, note, state, delivery_pending, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.inviteId, row.accountId, row.contactId, row.direction, row.kind, row.groupId, row.groupName, row.invitationId, row.invitationCode, row.note, row.state, row.deliveryPending ? 1 : 0, row.createdAt, row.updatedAt, row.expiresAt);
  }

  groupInvite(inviteId: string): ContactGroupInviteRow | null {
    const raw = this.#db.query("SELECT * FROM contact_group_invites WHERE invite_id = ?").get(inviteId) as Raw | null;
    return raw === null ? null : groupInviteOf(raw);
  }

  groupInvitesOf(accountId: string): ContactGroupInviteRow[] {
    return (this.#db.query("SELECT * FROM contact_group_invites WHERE account_id = ? ORDER BY updated_at DESC LIMIT 200").all(accountId) as Raw[]).map(groupInviteOf);
  }

  pendingGroupInvitesForContact(contactId: string, direction: "in" | "out", now: number): ContactGroupInviteRow[] {
    return (this.#db.query("SELECT * FROM contact_group_invites WHERE contact_id = ? AND direction = ? AND state = 'pending' AND expires_at >= ? ORDER BY created_at ASC LIMIT 50")
      .all(contactId, direction, now) as Raw[]).map(groupInviteOf);
  }

  pendingDeliveryGroupInvites(now: number): ContactGroupInviteRow[] {
    return (this.#db.query("SELECT * FROM contact_group_invites WHERE direction = 'out' AND state = 'pending' AND delivery_pending = 1 AND expires_at >= ? ORDER BY updated_at ASC LIMIT 100")
      .all(now) as Raw[]).map(groupInviteOf);
  }

  setGroupInviteState(inviteId: string, state: ContactGroupInviteState, now: number, options?: { clearCode?: boolean; deliveryPending?: boolean }): ContactGroupInviteRow | null {
    const clearCode = options?.clearCode === true;
    const delivery = options?.deliveryPending === undefined ? undefined : (options.deliveryPending ? 1 : 0);
    if (clearCode && delivery !== undefined) {
      this.#db.query("UPDATE contact_group_invites SET state = ?, invitation_code = NULL, delivery_pending = ?, updated_at = ? WHERE invite_id = ?").run(state, delivery, now, inviteId);
    } else if (clearCode) {
      this.#db.query("UPDATE contact_group_invites SET state = ?, invitation_code = NULL, updated_at = ? WHERE invite_id = ?").run(state, now, inviteId);
    } else if (delivery !== undefined) {
      this.#db.query("UPDATE contact_group_invites SET state = ?, delivery_pending = ?, updated_at = ? WHERE invite_id = ?").run(state, delivery, now, inviteId);
    } else {
      this.#db.query("UPDATE contact_group_invites SET state = ?, updated_at = ? WHERE invite_id = ?").run(state, now, inviteId);
    }
    return this.groupInvite(inviteId);
  }

  // ---- replay protection ---------------------------------------------------------------------------------------------------

  /** Records a nonce of a signed call; false when the engine used it before inside the window. Old nonces are dropped as it goes. */
  useNonce(engineId: string, nonce: string, now: number, windowMs: number): boolean {
    this.#db.query("DELETE FROM contact_nonces WHERE at < ?").run(now - 2 * windowMs);
    const result = this.#db.query("INSERT OR IGNORE INTO contact_nonces(engine_id, nonce, at) VALUES (?, ?, ?)").run(engineId, nonce, now);
    return result.changes === 1;
  }
}
