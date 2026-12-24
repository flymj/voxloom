/** The account server's side of friends: requests by username, and whose engines the relay carries. Data in `<data>/friends/friends.db`. */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { cleanText, decodeContactCode } from "../contacts/card.ts";
import { isEngineId, isPublicKey, verifySignature } from "../groups/identity.ts";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { FRIEND_LIMITS, friendEngineStatement, FriendError, type FriendRequestView, type FriendsView } from "./model.ts";

// `card` works once and only for the person it was made for to become a contact; it is erased when the request ends.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS friend_requests(request_id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','refused')),
  card TEXT NOT NULL, invite_id TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL, UNIQUE(from_id, to_id));
CREATE INDEX IF NOT EXISTS friend_requests_to ON friend_requests(to_id);
CREATE TABLE IF NOT EXISTS friend_blocks(account_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(account_id, blocked_id));
CREATE TABLE IF NOT EXISTS friend_engines(engine_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, account_id TEXT NOT NULL, seen_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS friend_engines_account ON friend_engines(account_id, seen_at);
`;

interface RequestRow { requestId: string; fromId: string; toId: string; state: "accepted" | "pending" | "refused"; card: string; inviteId: string; note: string | null; createdAt: number }
const REQUEST = "request_id AS requestId, from_id AS fromId, to_id AS toId, state, card, invite_id AS inviteId, note, created_at AS createdAt";

export interface FriendDirectoryOptions {
  /** `:memory:` in tests. */
  file: string;
  relayUrl: string;
  /** The engine of the server itself, which its full accounts use. */
  engine: { id: string; publicKey: string };
  accounts: { find(username: string): string | null; username(accountId: string): string | null; enabled(accountId: string): boolean; /** Has an engine of their own, elsewhere. */ visitor(accountId: string): boolean };
  publish?(accountId: string): void;
  now?: () => number;
}

export class FriendDirectory {
  readonly #db: Database;
  readonly #o: FriendDirectoryOptions;
  readonly #tries = new Map<string, { count: number; until: number }>();

  constructor(options: FriendDirectoryOptions) {
    this.#o = options;
    if (options.file !== ":memory:") mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
    this.#db = new Database(options.file, { create: true, strict: true });
    this.#db.exec("PRAGMA busy_timeout=5000");
    configureSqliteJournalMode(this.#db);
    this.#db.exec(SCHEMA);
  }
  close(): void { this.#db.close(); }

  get #now(): number { return (this.#o.now ?? Date.now)(); }
  #name(accountId: string): string | null { return this.#o.accounts.enabled(accountId) ? this.#o.accounts.username(accountId) : null; }
  #changed(...accounts: string[]): void { for (const accountId of accounts) this.#o.publish?.(accountId); }
  #blocks(accountId: string, other: string): boolean { return this.#db.query("SELECT 1 FROM friend_blocks WHERE account_id=? AND blocked_id=?").get(accountId, other) !== null; }

  view(accountId: string): FriendsView {
    this.#db.query("DELETE FROM friend_requests WHERE created_at < ?").run(this.#now - FRIEND_LIMITS.requestMs);
    const rows = this.#db.query<RequestRow, [string, string]>(`SELECT ${REQUEST} FROM friend_requests WHERE from_id=? OR (to_id=? AND state<>'refused') ORDER BY created_at DESC`).all(accountId, accountId);
    const requests = rows.flatMap((row): FriendRequestView[] => {
      const out = row.fromId === accountId, name = this.#name(out ? row.toId : row.fromId);
      return name === null ? [] : [{
        requestId: row.requestId, direction: out ? "out" : "in", name, state: row.state === "accepted" ? "accepted" : "pending", createdAt: row.createdAt,
        ...(row.note === null ? {} : { note: row.note }), ...(out ? { inviteId: row.inviteId } : {}),
      }];
    });
    const blocked = this.#db.query<{ id: string }, [string]>("SELECT blocked_id AS id FROM friend_blocks WHERE account_id=? ORDER BY created_at DESC").all(accountId);
    return { name: this.#o.accounts.username(accountId) ?? "", relayUrl: this.#o.relayUrl, requests, blocked: blocked.flatMap(row => this.#o.accounts.username(row.id) ?? []) };
  }

  // ---- whose engines the relay carries ------------------------------------------------------------------------------------------

  /** The key of an engine that may use the relay to reach the others: the server's own, or one an account put here and still may use. */
  keyOf(engineId: string): string | null {
    if (engineId === this.#o.engine.id) return this.#o.engine.publicKey;
    const row = this.#db.query<{ key: string; accountId: string }, [string]>("SELECT public_key AS key, account_id AS accountId FROM friend_engines WHERE engine_id=?").get(engineId);
    return row !== null && this.#o.accounts.enabled(row.accountId) ? row.key : null;
  }

  register(accountId: string, input: { engineId?: unknown; publicKey?: unknown; proof?: unknown }): FriendsView {
    const { engineId, publicKey, proof } = input, name = this.#o.accounts.username(accountId) ?? "";
    if (!isEngineId(engineId) || !isPublicKey(publicKey) || typeof proof !== "string" || !verifySignature(publicKey, friendEngineStatement(this.#o.relayUrl, name), proof)) throw new FriendError("not_granted", "engine_refused", "This engine did not sign for this account and server.");
    const known = this.keyOf(engineId);
    if (known !== null && known !== publicKey) throw new FriendError("not_granted", "engine_refused", "This engine is known here under another key.");
    if (engineId !== this.#o.engine.id) {
      this.#db.query("INSERT OR REPLACE INTO friend_engines(engine_id,public_key,account_id,seen_at) VALUES(?,?,?,?)").run(engineId, publicKey, accountId, this.#now);
      this.#db.query("DELETE FROM friend_engines WHERE account_id=? AND engine_id NOT IN (SELECT engine_id FROM friend_engines WHERE account_id=? ORDER BY seen_at DESC, rowid DESC LIMIT ?)").run(accountId, accountId, FRIEND_LIMITS.enginesPerAccountMax);
    }
    return this.view(accountId);
  }

  // ---- requests ------------------------------------------------------------------------------------------------------------------

  /** Asks one person by their exact username. When that person has already asked this one, their request is in the answer and nothing is sent. */
  request(accountId: string, input: { username?: unknown; card?: unknown; note?: unknown }): FriendsView & { crossed: string | null } {
    const now = this.#now;
    const note = input.note === undefined ? null : cleanText(input.note, FRIEND_LIMITS.noteMaxChars);
    if (typeof input.username !== "string" || (input.note !== undefined && note === null)) throw new FriendError("invalid_request", "user_not_found", `username is required; note is 1 to ${FRIEND_LIMITS.noteMaxChars} characters.`);
    let card: ReturnType<typeof decodeContactCode>;
    try { card = decodeContactCode(input.card); } catch { throw new FriendError("invalid_request", "card_invalid", "card must be a contact card of the person's own engine."); }
    if (this.keyOf(card.engineId) !== card.publicKey) throw new FriendError("not_granted", "engine_unknown", "Register the engine that made this card first.");

    const tries = this.#tries.get(accountId), current = tries === undefined || tries.until <= now ? { count: 0, until: now + FRIEND_LIMITS.triesWindowMs } : tries;
    if (current.count >= FRIEND_LIMITS.triesMax) throw new FriendError("not_granted", "tries_exceeded", "Too many requests. Try again in an hour.");
    this.#tries.set(accountId, { ...current, count: current.count + 1 });

    const to = this.#o.accounts.find(input.username.trim());
    if (to === null || !this.#o.accounts.enabled(to)) throw new FriendError("not_found", "user_not_found", "Nobody here has this username.");
    if (to === accountId) throw new FriendError("invalid_request", "friend_yourself", "This is your own username.");
    if (card.engineId === this.#o.engine.id && !this.#o.accounts.visitor(to)) throw new FriendError("unavailable", "same_engine", "Both accounts keep their Agents on this very server; that is not supported yet.");
    const theirs = this.#db.query<RequestRow, [string, string]>(`SELECT ${REQUEST} FROM friend_requests WHERE from_id=? AND to_id=? AND state<>'refused'`).get(to, accountId);
    if (theirs !== null) return { ...this.view(accountId), crossed: theirs.requestId };

    this.view(accountId); // drops what is too old
    const count = (where: string, id: string): number => this.#db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM friend_requests WHERE ${where}`).get(id)!.n;
    const again = this.#db.query("SELECT 1 FROM friend_requests WHERE from_id=? AND to_id=?").get(accountId, to) !== null;
    if (!again && count("from_id=?", accountId) >= FRIEND_LIMITS.openRequestsMax) throw new FriendError("not_granted", "requests_full", "Too many open requests. Withdraw some first.");
    // The asker is not told about a block, nor about a full list.
    const refused = this.#blocks(to, accountId) || count("to_id=? AND state<>'refused'", to) >= FRIEND_LIMITS.waitingMax;
    this.#db.query("INSERT OR REPLACE INTO friend_requests(request_id,from_id,to_id,state,card,invite_id,note,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(`fr_${randomBytes(12).toString("base64url")}`, accountId, to, refused ? "refused" : "pending", refused ? "" : String(input.card), card.inviteId, note, now);
    this.#changed(accountId, ...(refused ? [] : [to]));
    return { ...this.view(accountId), crossed: null };
  }

  #incoming(accountId: string, requestId: string): RequestRow {
    const row = this.#db.query<RequestRow, [string, string]>(`SELECT ${REQUEST} FROM friend_requests WHERE request_id=? AND to_id=? AND state<>'refused'`).get(requestId, accountId);
    if (row === null) throw new FriendError("not_found", "request_not_found", "This request is not there any more.");
    return row;
  }

  /** The card, for the engine that will connect. It can be asked for again until `finish`, because the asker's computer may be off now. */
  accept(accountId: string, requestId: string, input: { engineId?: unknown }): { card: string; name: string } {
    const row = this.#incoming(accountId, requestId), name = this.#name(row.fromId);
    if (name === null) throw new FriendError("not_found", "request_not_found", "This request is not there any more.");
    if (decodeContactCode(row.card).engineId === input.engineId) throw new FriendError("unavailable", "same_engine", "Both accounts keep their Agents on the same engine; that is not supported yet.");
    if (row.state === "pending") { this.#db.query("UPDATE friend_requests SET state='accepted' WHERE request_id=?").run(requestId); this.#changed(row.fromId, accountId); }
    return { card: row.card, name };
  }
  /** The two engines are connected. */
  finish(accountId: string, requestId: string): FriendsView {
    const row = this.#incoming(accountId, requestId);
    this.#db.query("DELETE FROM friend_requests WHERE request_id=?").run(requestId);
    this.#changed(row.fromId, accountId);
    return this.view(accountId);
  }
  /** The asker withdraws; the other person refuses, which the asker is not told. */
  remove(accountId: string, requestId: string): FriendsView {
    if (this.#db.query("DELETE FROM friend_requests WHERE request_id=? AND from_id=? RETURNING to_id AS toId").get(requestId, accountId) as { toId: string } | null !== null) { this.#changed(accountId); return this.view(accountId); }
    this.#incoming(accountId, requestId);
    this.#db.query("UPDATE friend_requests SET state='refused', card='' WHERE request_id=?").run(requestId);
    this.#changed(accountId);
    return this.view(accountId);
  }

  // ---- blocks --------------------------------------------------------------------------------------------------------------------

  block(accountId: string, username: string): FriendsView {
    const other = this.#o.accounts.find(username);
    if (other === null || other === accountId) throw new FriendError("not_found", "user_not_found", "Nobody here has this username.");
    if (this.#db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM friend_blocks WHERE account_id=?").get(accountId)!.n >= FRIEND_LIMITS.blocksMax) throw new FriendError("not_granted", "requests_full", "Too many blocked people.");
    this.#db.query("INSERT OR IGNORE INTO friend_blocks(account_id,blocked_id,created_at) VALUES(?,?,?)").run(accountId, other, this.#now);
    this.#db.query("UPDATE friend_requests SET state='refused', card='' WHERE from_id=? AND to_id=?").run(other, accountId);
    this.#changed(accountId);
    return this.view(accountId);
  }
  unblock(accountId: string, username: string): FriendsView {
    const other = this.#o.accounts.find(username);
    if (other !== null) this.#db.query("DELETE FROM friend_blocks WHERE account_id=? AND blocked_id=?").run(accountId, other);
    this.#changed(accountId);
    return this.view(accountId);
  }
}
