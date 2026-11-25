/**
 * Durable storage of group logs (SQLite, `<data>/groups/groups.db`). One table of events is the truth; a group is the fold of its rows.
 * `seq` is assigned inside the append transaction (the engine is the one sequencer in G1), `eventId` is unique per group so a repeated
 * submission is recognised and answered with the event that already exists.
 */
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { foldGroup } from "./rules.ts";
import { GroupBlobs } from "./blobs.ts";
import type { Attachment, GroupEvent, GroupEventBody, GroupState, EventAuthor } from "./model.ts";
import type { LinkedAccount, PersonLink, PersonLinkSignature, SignedPersonLink } from "./identity.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS groups(group_id TEXT PRIMARY KEY, creator_account_id TEXT NOT NULL, created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS groups_creator ON groups(creator_account_id, deleted);
CREATE TABLE IF NOT EXISTS group_events(
  group_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL,
  author_json TEXT NOT NULL, body_json TEXT NOT NULL, sig TEXT,
  PRIMARY KEY(group_id, seq), UNIQUE(group_id, event_id));
CREATE TABLE IF NOT EXISTS group_reads(group_id TEXT NOT NULL, account_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(group_id, account_id));
-- G2. A replica's link to its home (the bearer token is in the credential store, not here).
CREATE TABLE IF NOT EXISTS group_links(group_id TEXT PRIMARY KEY, local_account_id TEXT NOT NULL, home_engine_id TEXT NOT NULL, home_public_key TEXT NOT NULL, home_origin TEXT NOT NULL, home_cert_pin TEXT, created_at INTEGER NOT NULL);
-- G2. The home's bearer tokens, one live token per (group, member engine); only digests are kept.
CREATE TABLE IF NOT EXISTS group_link_tokens(token_digest TEXT PRIMARY KEY, group_id TEXT NOT NULL, engine_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS group_link_tokens_pair ON group_link_tokens(group_id, engine_id);
-- G2. Proposals of this engine's members not yet seen in the home's log, in the order they were made.
CREATE TABLE IF NOT EXISTS group_outbox(n INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, event_id TEXT NOT NULL, type TEXT NOT NULL, author_json TEXT NOT NULL, body_json TEXT NOT NULL, sig TEXT NOT NULL, at INTEGER NOT NULL, in_flight INTEGER NOT NULL DEFAULT 0, UNIQUE(group_id, event_id));
-- G2. Turns this engine has taken on for its own Agents: the grant's (chain, Agent, upToSeq) is the idempotency key across restarts and reconnects.
CREATE TABLE IF NOT EXISTS group_turns(group_id TEXT NOT NULL, chain_id TEXT NOT NULL, agent_key TEXT NOT NULL, up_to_seq INTEGER NOT NULL, grant_seq INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(group_id, chain_id, agent_key, up_to_seq));
-- G4. Files an Agent shared (and its owner approved) for the reply of one turn; read when the reply is committed.
CREATE TABLE IF NOT EXISTS group_turn_shares(group_id TEXT NOT NULL, grant_seq INTEGER NOT NULL, sha256 TEXT NOT NULL, attachment_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(group_id, grant_seq, sha256));
CREATE TABLE IF NOT EXISTS person_links(person_id TEXT PRIMARY KEY, link_json TEXT NOT NULL, signatures_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS known_engines(engine_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, first_seen INTEGER NOT NULL);
`;

interface EventRow { group_id: string; seq: number; event_id: string; at: number; type: string; author_json: string; body_json: string; sig: string | null }

const toEvent = (row: EventRow): GroupEvent => ({
  groupId: row.group_id, seq: row.seq, eventId: row.event_id, at: row.at, author: JSON.parse(row.author_json) as EventAuthor, type: row.type,
  body: JSON.parse(row.body_json), ...(row.sig === null ? {} : { sig: row.sig }),
} as GroupEvent);

export interface NewEvent { eventId: string; author: EventAuthor; at: number; event: GroupEventBody; /** The author's own signature (an event proposed by a member engine); otherwise the store's signer signs it. */ sig?: string }
/** Signs an event this engine authors; undefined when the event's author is on another engine (it must arrive signed). */
export type EventSigner = (event: { groupId: string; eventId: string; type: string; body: unknown; author: EventAuthor }) => string | undefined;

export interface ReplicaLink { groupId: string; localAccountId: string; homeEngineId: string; homePublicKey: string; homeOrigin: string; homeCertPin: string | null; createdAt: number }
export interface OutboxItem { n: number; groupId: string; eventId: string; type: string; author: EventAuthor; body: unknown; sig: string; at: number; inFlight: boolean }
/** The replica does not hold the event the home sent next: a hole is a refusal, never a guess. */
export class ReplicaHoleError extends Error { constructor(readonly groupId: string, readonly expected: number, readonly got: number) { super(`group ${groupId}: expected seq ${expected}, got ${got}`); this.name = "ReplicaHoleError"; } }

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const LINK_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;

export class GroupStore {
  readonly #db: Database;
  readonly #states = new Map<string, GroupState>();
  readonly #signer: EventSigner | undefined;

  readonly #blobs: GroupBlobs | null;

  /** `blobRoot`: the directory holding `<groupId>/blobs/` (G4); without it this store holds no files and a group cannot take attachments. */
  constructor(db: Database, options: { signer?: EventSigner; blobRoot?: string; now?: () => number } = {}) {
    this.#db = db;
    this.#signer = options.signer;
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    db.exec(SCHEMA);
    this.#blobs = options.blobRoot === undefined ? null : new GroupBlobs({ root: options.blobRoot, db, ...(options.now === undefined ? {} : { now: options.now }) });
  }

  static open(file: string, options: { signer?: EventSigner; now?: () => number } = {}): GroupStore {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = new Database(file, { create: true });
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
    return new GroupStore(db, { ...options, blobRoot: dirname(file) });
  }

  /** The blob store of this engine (G4), or null when the store was opened without a directory for files. */
  blobs(): GroupBlobs | null { return this.#blobs; }

  /** G4: a file the owner approved an Agent to share with its reply of the grant `grantSeq`. */
  addShare(groupId: string, grantSeq: number, attachment: Attachment, at: number): void {
    this.#db.query("INSERT OR REPLACE INTO group_turn_shares(group_id, grant_seq, sha256, attachment_json, created_at) VALUES(?,?,?,?,?)").run(groupId, grantSeq, attachment.sha256, JSON.stringify(attachment), at);
  }
  shares(groupId: string, grantSeq: number): Attachment[] {
    return (this.#db.query("SELECT attachment_json FROM group_turn_shares WHERE group_id=? AND grant_seq=? ORDER BY created_at, sha256").all(groupId, grantSeq) as Array<{ attachment_json: string }>).map(row => JSON.parse(row.attachment_json) as Attachment);
  }
  clearShares(groupId: string, grantSeq: number): void { this.#db.query("DELETE FROM group_turn_shares WHERE group_id=? AND grant_seq=?").run(groupId, grantSeq); }

  /** `message.posted` events of a group whose body names the blob `sha256` (oldest first). */
  messagesWithBlob(groupId: string, sha256: string): Array<Extract<GroupEvent, { type: "message.posted" }>> {
    return (this.#db.query("SELECT * FROM group_events WHERE group_id=? AND type='message.posted' AND body_json LIKE ? ORDER BY seq").all(groupId, `%"sha256":"${sha256}"%`) as EventRow[])
      .map(toEvent).filter((event): event is Extract<GroupEvent, { type: "message.posted" }> => event.type === "message.posted" && (event.body.attachments ?? []).some(item => item.sha256 === sha256));
  }

  close(): void { try { this.#db.close(); } catch { /* already closed */ } }

  /** Group ids of an account's live groups, newest activity first is the caller's job; here by creation. */
  groupIdsOf(accountId: string): string[] {
    return (this.#db.query("SELECT group_id FROM groups WHERE creator_account_id=? AND deleted=0 ORDER BY created_at, group_id").all(accountId) as { group_id: string }[]).map(row => row.group_id);
  }
  allOpenGroupIds(): string[] {
    return (this.#db.query("SELECT group_id FROM groups WHERE deleted=0 ORDER BY created_at, group_id").all() as { group_id: string }[]).map(row => row.group_id);
  }
  groupCountOf(accountId: string): number {
    return (this.#db.query("SELECT count(*) AS n FROM groups WHERE creator_account_id=? AND deleted=0").get(accountId) as { n: number }).n;
  }
  creatorOf(groupId: string): string | null {
    return (this.#db.query("SELECT creator_account_id FROM groups WHERE group_id=?").get(groupId) as { creator_account_id: string } | null)?.creator_account_id ?? null;
  }

  head(groupId: string): number {
    return (this.#db.query("SELECT COALESCE(MAX(seq),0) AS seq FROM group_events WHERE group_id=?").get(groupId) as { seq: number }).seq;
  }

  /** Logged events with `seq > after`, in order, at most `limit`. */
  events(groupId: string, after = 0, limit = 100_000): GroupEvent[] {
    return (this.#db.query("SELECT * FROM group_events WHERE group_id=? AND seq>? ORDER BY seq LIMIT ?").all(groupId, after, limit) as EventRow[]).map(toEvent);
  }
  event(groupId: string, seq: number): GroupEvent | null {
    const row = this.#db.query("SELECT * FROM group_events WHERE group_id=? AND seq=?").get(groupId, seq) as EventRow | null;
    return row === null ? null : toEvent(row);
  }
  byEventId(groupId: string, eventId: string): GroupEvent | null {
    const row = this.#db.query("SELECT * FROM group_events WHERE group_id=? AND event_id=?").get(groupId, eventId) as EventRow | null;
    return row === null ? null : toEvent(row);
  }

  /** The group now (a fold of its log, cached until the next append). */
  state(groupId: string): GroupState | null {
    const cached = this.#states.get(groupId);
    if (cached !== undefined) return cached;
    const events = this.events(groupId);
    const state = events.length === 0 ? null : foldGroup(events);
    if (state !== null) this.#states.set(groupId, state);
    return state;
  }

  /**
   * Appends events to one group atomically, assigning consecutive seqs. `build` sees the group as it is inside the transaction and returns
   * what to append (nothing is also fine); an `eventId` already in the log is not appended again (the caller decides what a repeat means
   * before calling). Returns the appended events with their seqs.
   */
  append(groupId: string, build: (state: GroupState | null, head: number) => NewEvent[], creatorAccountId?: string): GroupEvent[] {
    const written: GroupEvent[] = [];
    try {
      this.#db.transaction(() => {
        const head = this.head(groupId);
        const state = this.#states.get(groupId) ?? (head === 0 ? null : this.state(groupId));
        const planned = build(state, head);
        let seq = head;
        if (planned.length > 0 && head === 0 && creatorAccountId !== undefined) {
          this.#db.query("INSERT INTO groups(group_id, creator_account_id, created_at, deleted) VALUES(?,?,?,0)").run(groupId, creatorAccountId, planned[0]!.at);
        }
        for (const item of planned) {
          seq += 1;
          const sig = item.sig ?? this.#signer?.({ groupId, eventId: item.eventId, type: item.event.type, body: item.event.body, author: item.author });
          if (sig === undefined && this.#signer !== undefined) throw new Error(`event ${item.eventId} of another engine's member must arrive signed`);
          this.#db.query("INSERT INTO group_events(group_id, seq, event_id, at, type, author_json, body_json, sig) VALUES(?,?,?,?,?,?,?,?)")
            .run(groupId, seq, item.eventId, item.at, item.event.type, JSON.stringify(item.author), JSON.stringify(item.event.body), sig ?? null);
          written.push({ groupId, seq, eventId: item.eventId, author: item.author, at: item.at, ...item.event, ...(sig === undefined ? {} : { sig }) } as GroupEvent);
          if (item.event.type === "group.deleted") this.#db.query("UPDATE groups SET deleted=1 WHERE group_id=?").run(groupId);
        }
      }).immediate();
    } catch (error) { this.#states.delete(groupId); throw error; }
    if (written.length > 0) this.#states.delete(groupId);
    return written;
  }

  /**
   * Stores one event the home sequenced (a replica). The seq must be the next one: anything else is a hole and throws {@link ReplicaHoleError}.
   * The group row appears with its first event, for the local account the replica serves. An outbox entry for the same eventId is the proposal
   * this event answers: it is dropped in the same transaction (idempotent reconciliation).
   */
  appendReplicated(event: GroupEvent, localAccountId: string): void {
    try {
      this.#db.transaction(() => {
        const head = this.head(event.groupId);
        if (event.seq !== head + 1) throw new ReplicaHoleError(event.groupId, head + 1, event.seq);
        if (head === 0) this.#db.query("INSERT OR IGNORE INTO groups(group_id, creator_account_id, created_at, deleted) VALUES(?,?,?,0)").run(event.groupId, localAccountId, event.at);
        this.#db.query("INSERT INTO group_events(group_id, seq, event_id, at, type, author_json, body_json, sig) VALUES(?,?,?,?,?,?,?,?)")
          .run(event.groupId, event.seq, event.eventId, event.at, event.type, JSON.stringify(event.author), JSON.stringify(event.body), event.sig ?? null);
        if (event.type === "group.deleted") this.#db.query("UPDATE groups SET deleted=1 WHERE group_id=?").run(event.groupId);
        this.#db.query("DELETE FROM group_outbox WHERE group_id=? AND event_id=?").run(event.groupId, event.eventId);
      }).immediate();
    } finally { this.#states.delete(event.groupId); }
  }

  /** Drops the log after `seq` (a replica whose tail the new home never had). Returns the removed events, oldest first. */
  truncateAfter(groupId: string, seq: number): GroupEvent[] {
    const removed = this.events(groupId, seq);
    if (removed.length === 0) return removed;
    this.#db.query("DELETE FROM group_events WHERE group_id=? AND seq>?").run(groupId, seq);
    this.#states.delete(groupId);
    return removed;
  }

  // ---- replica links (G2) -----------------------------------------------------------------------------------------------------

  putLink(link: ReplicaLink): void {
    this.#db.query("INSERT INTO group_links(group_id, local_account_id, home_engine_id, home_public_key, home_origin, home_cert_pin, created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET local_account_id=excluded.local_account_id, home_engine_id=excluded.home_engine_id, home_public_key=excluded.home_public_key, home_origin=excluded.home_origin, home_cert_pin=excluded.home_cert_pin")
      .run(link.groupId, link.localAccountId, link.homeEngineId, link.homePublicKey, link.homeOrigin, link.homeCertPin, link.createdAt);
  }
  link(groupId: string): ReplicaLink | null {
    const row = this.#db.query("SELECT * FROM group_links WHERE group_id=?").get(groupId) as { group_id: string; local_account_id: string; home_engine_id: string; home_public_key: string; home_origin: string; home_cert_pin: string | null; created_at: number } | null;
    return row === null ? null : { groupId: row.group_id, localAccountId: row.local_account_id, homeEngineId: row.home_engine_id, homePublicKey: row.home_public_key, homeOrigin: row.home_origin, homeCertPin: row.home_cert_pin, createdAt: row.created_at };
  }
  links(): ReplicaLink[] {
    return (this.#db.query("SELECT group_id FROM group_links ORDER BY created_at, group_id").all() as { group_id: string }[]).map(row => this.link(row.group_id)!);
  }
  deleteLink(groupId: string): void { this.#db.query("DELETE FROM group_links WHERE group_id=?").run(groupId); }

  // ---- the home's tokens (G2) -------------------------------------------------------------------------------------------------

  /** Mints the one live token of (group, engine), revoking an earlier one. The raw token is returned once and never stored. */
  issueLinkToken(groupId: string, engineId: string, now: number): { token: string; expiresAt: number } {
    const token = `vlg_${randomBytes(32).toString("base64url")}`;
    const expiresAt = now + LINK_TOKEN_TTL_MS;
    this.#db.transaction(() => {
      this.#db.query("UPDATE group_link_tokens SET revoked_at=? WHERE group_id=? AND engine_id=? AND revoked_at IS NULL").run(now, groupId, engineId);
      this.#db.query("INSERT INTO group_link_tokens(token_digest, group_id, engine_id, created_at, expires_at, revoked_at) VALUES(?,?,?,?,?,NULL)").run(sha256(token), groupId, engineId, now, expiresAt);
    }).immediate();
    return { token, expiresAt };
  }
  /** The engine a live token of `groupId` belongs to; null for an unknown, expired or revoked token (or one of another group). */
  resolveLinkToken(raw: string, groupId: string, now: number): { engineId: string } | null {
    if (!/^vlg_[A-Za-z0-9_-]{43}$/u.test(raw)) return null;
    const row = this.#db.query("SELECT engine_id FROM group_link_tokens WHERE token_digest=? AND group_id=? AND revoked_at IS NULL AND expires_at>?").get(sha256(raw), groupId, now) as { engine_id: string } | null;
    return row === null ? null : { engineId: row.engine_id };
  }
  /** Engines that hold a live token of the group. */
  tokenEngines(groupId: string, now: number): string[] {
    return (this.#db.query("SELECT DISTINCT engine_id FROM group_link_tokens WHERE group_id=? AND revoked_at IS NULL AND expires_at>?").all(groupId, now) as { engine_id: string }[]).map(row => row.engine_id);
  }
  hasLinkToken(groupId: string, engineId: string, now: number): boolean {
    return this.#db.query("SELECT 1 AS x FROM group_link_tokens WHERE group_id=? AND engine_id=? AND revoked_at IS NULL AND expires_at>?").get(groupId, engineId, now) !== null;
  }
  revokeLinkTokens(groupId: string, engineId: string | null, now: number): void {
    if (engineId === null) this.#db.query("UPDATE group_link_tokens SET revoked_at=? WHERE group_id=? AND revoked_at IS NULL").run(now, groupId);
    else this.#db.query("UPDATE group_link_tokens SET revoked_at=? WHERE group_id=? AND engine_id=? AND revoked_at IS NULL").run(now, groupId, engineId);
  }

  // ---- the outbox (G2) --------------------------------------------------------------------------------------------------------

  enqueue(item: { groupId: string; eventId: string; type: string; author: EventAuthor; body: unknown; sig: string; at: number }): void {
    this.#db.query("INSERT INTO group_outbox(group_id, event_id, type, author_json, body_json, sig, at) VALUES(?,?,?,?,?,?,?)")
      .run(item.groupId, item.eventId, item.type, JSON.stringify(item.author), JSON.stringify(item.body), item.sig, item.at);
  }
  outbox(groupId: string): OutboxItem[] {
    return (this.#db.query("SELECT * FROM group_outbox WHERE group_id=? ORDER BY n").all(groupId) as Array<{ n: number; group_id: string; event_id: string; type: string; author_json: string; body_json: string; sig: string; at: number; in_flight: number }>)
      .map(row => ({ n: row.n, groupId: row.group_id, eventId: row.event_id, type: row.type, author: JSON.parse(row.author_json) as EventAuthor, body: JSON.parse(row.body_json) as unknown, sig: row.sig, at: row.at, inFlight: row.in_flight === 1 }));
  }
  outboxGroups(): string[] { return (this.#db.query("SELECT DISTINCT group_id FROM group_outbox").all() as { group_id: string }[]).map(row => row.group_id); }
  setInFlight(groupId: string, eventIds: readonly string[], inFlight: boolean): void {
    for (const id of eventIds) this.#db.query("UPDATE group_outbox SET in_flight=? WHERE group_id=? AND event_id=?").run(inFlight ? 1 : 0, groupId, id);
  }
  /** Removes entries (delivered, rejected or withdrawn). Returns whether anything was removed. */
  removeOutbox(groupId: string, eventId: string): boolean {
    return this.#db.query("DELETE FROM group_outbox WHERE group_id=? AND event_id=?").run(groupId, eventId).changes > 0;
  }

  // ---- turns taken on (G2) ----------------------------------------------------------------------------------------------------

  /** `new` the first time a (chain, Agent, upToSeq) is claimed; otherwise the state the earlier claim reached (`running` or `done`). */
  claimTurn(groupId: string, chainId: string, agentKey: string, upToSeq: number, grantSeq: number): "new" | "running" | "done" {
    const inserted = this.#db.query("INSERT OR IGNORE INTO group_turns(group_id, chain_id, agent_key, up_to_seq, grant_seq, state) VALUES(?,?,?,?,?, 'running')").run(groupId, chainId, agentKey, upToSeq, grantSeq).changes;
    if (inserted === 1) return "new";
    return (this.#db.query("SELECT state FROM group_turns WHERE group_id=? AND chain_id=? AND agent_key=? AND up_to_seq=?").get(groupId, chainId, agentKey, upToSeq) as { state: string }).state === "done" ? "done" : "running";
  }
  finishTurn(groupId: string, chainId: string, agentKey: string, upToSeq: number): void {
    this.#db.query("UPDATE group_turns SET state='done' WHERE group_id=? AND chain_id=? AND agent_key=? AND up_to_seq=?").run(groupId, chainId, agentKey, upToSeq);
  }

  // ---- person links and engines met (G2) --------------------------------------------------------------------------------------

  pinnedEngineKey(engineId: string): string | undefined {
    return (this.#db.query("SELECT public_key FROM known_engines WHERE engine_id=?").get(engineId) as { public_key: string } | null)?.public_key;
  }
  pinEngine(engineId: string, publicKey: string, now: number): void {
    this.#db.query("INSERT OR IGNORE INTO known_engines(engine_id, public_key, first_seen) VALUES(?,?,?)").run(engineId, publicKey, now);
  }
  putPersonLink(signed: SignedPersonLink, now: number): void {
    this.#db.query("INSERT INTO person_links(person_id, link_json, signatures_json, updated_at) VALUES(?,?,?,?) ON CONFLICT(person_id) DO UPDATE SET link_json=excluded.link_json, signatures_json=excluded.signatures_json, updated_at=excluded.updated_at")
      .run(signed.link.personId, JSON.stringify(signed.link), JSON.stringify(signed.signatures), now);
  }
  personLinks(): SignedPersonLink[] {
    return (this.#db.query("SELECT link_json, signatures_json FROM person_links ORDER BY person_id").all() as { link_json: string; signatures_json: string }[])
      .map(row => ({ link: JSON.parse(row.link_json) as PersonLink, signatures: JSON.parse(row.signatures_json) as PersonLinkSignature[] }));
  }
  deletePersonLink(personId: string): boolean { return this.#db.query("DELETE FROM person_links WHERE person_id=?").run(personId).changes > 0; }
  /** The signed link that ties the two accounts into one person, when one exists. */
  linkBetween(a: LinkedAccount, b: LinkedAccount): SignedPersonLink | null {
    const has = (link: PersonLink, who: LinkedAccount): boolean => link.accounts.some(account => account.engineId === who.engineId && account.accountId === who.accountId);
    return this.personLinks().find(signed => has(signed.link, a) && has(signed.link, b)) ?? null;
  }

  readMarker(groupId: string, accountId: string): number {
    return (this.#db.query("SELECT seq FROM group_reads WHERE group_id=? AND account_id=?").get(groupId, accountId) as { seq: number } | null)?.seq ?? 0;
  }
  /** Moves the marker forward only. Returns the marker after. */
  markRead(groupId: string, accountId: string, seq: number): number {
    this.#db.query("INSERT INTO group_reads(group_id, account_id, seq) VALUES(?,?,?) ON CONFLICT(group_id, account_id) DO UPDATE SET seq=MAX(seq, excluded.seq)").run(groupId, accountId, seq);
    return this.readMarker(groupId, accountId);
  }
  /** Messages after the account's marker, from others, up to the head. `own` are the accounts that count as the reader (a person's other accounts, G2). */
  unread(groupId: string, accountId: string, own: readonly string[] = []): number {
    const mine = JSON.stringify([accountId, ...own]);
    return (this.#db.query(`SELECT count(*) AS n FROM group_events WHERE group_id=? AND type='message.posted' AND seq>?
      AND NOT (json_extract(author_json,'$.kind')='human' AND json_extract(author_json,'$.accountId') IN (SELECT value FROM json_each(?)))`).get(groupId, this.readMarker(groupId, accountId), mine) as { n: number }).n;
  }
}
