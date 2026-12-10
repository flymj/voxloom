/**
 * The contacts store: one SQLite file per engine (`<data>/contacts/contacts.db`), rows keyed by the local account they belong to.
 *
 * - `contact_invites`: cards this engine minted (only the secret's digest is kept).
 * - `contacts`: one row per relation as THIS engine sees it. At most one live row (pending or active) per (account, peer engine, peer account).
 * - `contact_nonces`: nonces of signed link calls seen inside the auth window (a replayed call is refused).
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ContactState, InviteState } from "./model.ts";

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
  /** Where the peer's engine can be reached; null when it gave none (it then asks this engine instead). */
  peerOrigin: string | null;
  peerCertPin: string | null;
  /** The peer engine's own id for this relation. */
  peerContactId: string | null;
  inviteId: string | null;
  note: string | null;
  endedBy: "you" | "them" | null;
  /** The state this side still has to tell the peer (`active`, `declined` or `removed`), or null. */
  noticePending: "active" | "declined" | "removed" | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

type Raw = Record<string, string | number | null>;

const inviteOf = (raw: Raw): InviteRow => ({
  inviteId: String(raw.invite_id), accountId: String(raw.account_id), secretDigest: String(raw.secret_digest), note: raw.note === null ? null : String(raw.note),
  state: String(raw.state) as InviteState, failures: Number(raw.failures), createdAt: Number(raw.created_at), expiresAt: Number(raw.expires_at),
  usedAt: raw.used_at === null ? null : Number(raw.used_at), usedByContact: raw.used_by_contact === null ? null : String(raw.used_by_contact),
});

const contactOf = (raw: Raw): ContactRow => ({
  contactId: String(raw.contact_id), accountId: String(raw.account_id), direction: raw.direction === "in" ? "in" : "out", state: String(raw.state) as ContactState,
  peerEngineId: String(raw.peer_engine_id), peerPublicKey: String(raw.peer_public_key), peerAccountId: String(raw.peer_account_id), peerDisplayName: String(raw.peer_display_name),
  peerOrigin: raw.peer_origin === null ? null : String(raw.peer_origin), peerCertPin: raw.peer_cert_pin === null ? null : String(raw.peer_cert_pin),
  peerContactId: raw.peer_contact_id === null ? null : String(raw.peer_contact_id), inviteId: raw.invite_id === null ? null : String(raw.invite_id),
  note: raw.note === null ? null : String(raw.note), endedBy: raw.ended_by === "you" || raw.ended_by === "them" ? raw.ended_by : null,
  noticePending: raw.notice_pending === "active" || raw.notice_pending === "declined" || raw.notice_pending === "removed" ? raw.notice_pending : null,
  createdAt: Number(raw.created_at), updatedAt: Number(raw.updated_at), revision: Number(raw.revision),
});

export type ContactPatch = Partial<Pick<ContactRow, "state" | "peerDisplayName" | "peerOrigin" | "peerCertPin" | "peerContactId" | "endedBy" | "noticePending">>;

const COLUMN: Record<keyof ContactPatch, string> = {
  state: "state", peerDisplayName: "peer_display_name", peerOrigin: "peer_origin", peerCertPin: "peer_cert_pin", peerContactId: "peer_contact_id", endedBy: "ended_by", noticePending: "notice_pending",
};

export class ContactStore {
  readonly #db: Database;

  private constructor(db: Database) {
    this.#db = db;
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.#db.exec(SCHEMA);
  }

  static open(file: string): ContactStore {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    return new ContactStore(new Database(file, { create: true }));
  }

  close(): void { this.#db.close(); }

  transaction<T>(work: () => T): T { return this.#db.transaction(work).immediate(); }

  // ---- invitations ---------------------------------------------------------------------------------------------------------

  insertInvite(row: Omit<InviteRow, "failures" | "usedAt" | "usedByContact" | "state">): void {
    this.#db.query("INSERT INTO contact_invites(invite_id, account_id, secret_digest, note, state, failures, created_at, expires_at) VALUES (?, ?, ?, ?, 'open', 0, ?, ?)")
      .run(row.inviteId, row.accountId, row.secretDigest, row.note, row.createdAt, row.expiresAt);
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

  insertContact(row: Omit<ContactRow, "revision">): void {
    this.#db.query(`INSERT INTO contacts(contact_id, account_id, direction, state, peer_engine_id, peer_public_key, peer_account_id, peer_display_name, peer_origin, peer_cert_pin,
        peer_contact_id, invite_id, note, ended_by, notice_pending, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .run(row.contactId, row.accountId, row.direction, row.state, row.peerEngineId, row.peerPublicKey, row.peerAccountId, row.peerDisplayName, row.peerOrigin, row.peerCertPin,
        row.peerContactId, row.inviteId, row.note, row.endedBy, row.noticePending, row.createdAt, row.updatedAt);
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

  /** Drops a row that never reached the other engine (a request that could not be delivered leaves nothing behind). */
  deleteContact(contactId: string): void {
    this.#db.query("DELETE FROM contacts WHERE contact_id = ?").run(contactId);
  }

  // ---- replay protection ---------------------------------------------------------------------------------------------------

  /** Records a nonce of a signed call; false when the engine used it before inside the window. Old nonces are dropped as it goes. */
  useNonce(engineId: string, nonce: string, now: number, windowMs: number): boolean {
    this.#db.query("DELETE FROM contact_nonces WHERE at < ?").run(now - 2 * windowMs);
    const result = this.#db.query("INSERT OR IGNORE INTO contact_nonces(engine_id, nonce, at) VALUES (?, ?, ?)").run(engineId, nonce, now);
    return result.changes === 1;
  }
}
