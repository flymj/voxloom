/**
 * Durable storage of group logs (SQLite, `<data>/groups/groups.db`). One table of events is the truth; a group is the fold of its rows.
 * `seq` is assigned inside the append transaction (the engine is the one sequencer in G1), `eventId` is unique per group so a repeated
 * submission is recognised and answered with the event that already exists.
 */
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { foldGroup } from "./rules.ts";
import type { GroupEvent, GroupEventBody, GroupState, EventAuthor } from "./model.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS groups(group_id TEXT PRIMARY KEY, creator_account_id TEXT NOT NULL, created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS groups_creator ON groups(creator_account_id, deleted);
CREATE TABLE IF NOT EXISTS group_events(
  group_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL,
  author_json TEXT NOT NULL, body_json TEXT NOT NULL, sig TEXT,
  PRIMARY KEY(group_id, seq), UNIQUE(group_id, event_id));
CREATE TABLE IF NOT EXISTS group_reads(group_id TEXT NOT NULL, account_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(group_id, account_id));
`;

interface EventRow { group_id: string; seq: number; event_id: string; at: number; type: string; author_json: string; body_json: string; sig: string | null }

const toEvent = (row: EventRow): GroupEvent => ({
  groupId: row.group_id, seq: row.seq, eventId: row.event_id, at: row.at, author: JSON.parse(row.author_json) as EventAuthor, type: row.type,
  body: JSON.parse(row.body_json), ...(row.sig === null ? {} : { sig: row.sig }),
} as GroupEvent);

export interface NewEvent { eventId: string; author: EventAuthor; at: number; event: GroupEventBody }

export class GroupStore {
  readonly #db: Database;
  readonly #states = new Map<string, GroupState>();

  constructor(db: Database) {
    this.#db = db;
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    db.exec(SCHEMA);
  }

  static open(file: string): GroupStore {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = new Database(file, { create: true });
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
    return new GroupStore(db);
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
          this.#db.query("INSERT INTO group_events(group_id, seq, event_id, at, type, author_json, body_json, sig) VALUES(?,?,?,?,?,?,?,NULL)")
            .run(groupId, seq, item.eventId, item.at, item.event.type, JSON.stringify(item.author), JSON.stringify(item.event.body));
          written.push({ groupId, seq, eventId: item.eventId, author: item.author, at: item.at, ...item.event } as GroupEvent);
          if (item.event.type === "group.deleted") this.#db.query("UPDATE groups SET deleted=1 WHERE group_id=?").run(groupId);
        }
      }).immediate();
    } catch (error) { this.#states.delete(groupId); throw error; }
    if (written.length > 0) this.#states.delete(groupId);
    return written;
  }

  readMarker(groupId: string, accountId: string): number {
    return (this.#db.query("SELECT seq FROM group_reads WHERE group_id=? AND account_id=?").get(groupId, accountId) as { seq: number } | null)?.seq ?? 0;
  }
  /** Moves the marker forward only. Returns the marker after. */
  markRead(groupId: string, accountId: string, seq: number): number {
    this.#db.query("INSERT INTO group_reads(group_id, account_id, seq) VALUES(?,?,?) ON CONFLICT(group_id, account_id) DO UPDATE SET seq=MAX(seq, excluded.seq)").run(groupId, accountId, seq);
    return this.readMarker(groupId, accountId);
  }
  /** Messages after the account's marker, from others, up to the head. */
  unread(groupId: string, accountId: string): number {
    return (this.#db.query(`SELECT count(*) AS n FROM group_events WHERE group_id=? AND type='message.posted' AND seq>?
      AND NOT (json_extract(author_json,'$.kind')='human' AND json_extract(author_json,'$.accountId')=?)`).get(groupId, this.readMarker(groupId, accountId), accountId) as { n: number }).n;
  }
}
