import { Database } from "bun:sqlite";
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { TwinIdentity } from "./model.ts";

export type TwinCardState = "creating" | "active" | "final" | "failed" | "unknown" | "fallback";

export interface TwinCardTask {
  taskId: string;
  owner: string;
  twinId: string;
  identity: TwinIdentity;
  conversationId: string;
  triggerMessageId: string;
}

export interface TwinCardRecord extends TwinCardTask {
  bizId: string | null;
  state: TwinCardState;
  contentDigest: string;
  lastEventSeq: number;
  createdAt: number;
  updatedAt: number;
  reason: string | null;
}

type Row = {
  task_id: string;
  owner: string;
  twin_id: string;
  identity_json: string;
  conversation_id: string;
  trigger_message_id: string;
  biz_id: string | null;
  state: TwinCardState;
  content_digest: string;
  last_event_seq: number;
  created_at: number;
  updated_at: number;
  reason: string | null;
};

const view = (row: Row): TwinCardRecord => ({
  taskId: row.task_id,
  owner: row.owner,
  twinId: row.twin_id,
  identity: JSON.parse(row.identity_json) as TwinIdentity,
  conversationId: row.conversation_id,
  triggerMessageId: row.trigger_message_id,
  bizId: row.biz_id,
  state: row.state,
  contentDigest: row.content_digest,
  lastEventSeq: row.last_event_seq,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  reason: row.reason,
});

function text(value: unknown, max = 4096): string {
  if (typeof value !== "string" || value === "" || value.length > max || /[\x00-\x1f\x7f]/u.test(value)) throw new Error("invalid_twin_card");
  return value;
}
function integer(value: unknown, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error("invalid_twin_card");
  return value;
}
function privateFile(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) throw new Error("twin_card_storage_invalid");
}

/** Durable private ledger for one DWS streaming card per admitted twin task. */
export class TwinCardStore {
  private constructor(private readonly db: Database) {}

  static open(platformRoot: string): TwinCardStore {
    const control = join(platformRoot, "control");
    mkdirSync(control, { recursive: true, mode: 0o700 });
    const dir = lstatSync(control);
    if (dir.isSymbolicLink() || !dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700) throw new Error("twin_card_storage_invalid");
    const path = join(control, "twin-cards.sqlite");
    try { privateFile(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      closeSync(fd);
      chmodSync(path, 0o600);
    }
    privateFile(path);
    const db = new Database(path, { strict: true });
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;");
      db.exec(`CREATE TABLE IF NOT EXISTS twin_cards(
        task_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        twin_id TEXT NOT NULL,
        identity_json TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        trigger_message_id TEXT NOT NULL,
        biz_id TEXT UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('creating','active','final','failed','unknown','fallback')),
        content_digest TEXT NOT NULL,
        last_event_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        reason TEXT
      );
      CREATE INDEX IF NOT EXISTS twin_cards_owner ON twin_cards(owner,state,updated_at);`);
      const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check(1)").get()?.integrity_check;
      if (integrity !== "ok") throw new Error("twin_card_storage_invalid");
      privateFile(path);
      return new TwinCardStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  begin(input: TwinCardTask, now: number): TwinCardRecord {
    for (const value of [input.taskId, input.owner, input.twinId, input.conversationId, input.triggerMessageId]) text(value);
    if (input.identity.ownerAccountId !== input.owner) throw new Error("invalid_twin_card");
    integer(now);
    return this.db.transaction(() => {
      this.db.query(`INSERT OR IGNORE INTO twin_cards(task_id,owner,twin_id,identity_json,conversation_id,trigger_message_id,biz_id,state,content_digest,last_event_seq,created_at,updated_at,reason)
        VALUES(?,?,?,?,?,?,NULL,'creating','',0,?,?,NULL)`)
        .run(input.taskId, input.owner, input.twinId, JSON.stringify(input.identity), input.conversationId, input.triggerMessageId, now, now);
      const row = this.#row(input.taskId);
      if (!row || row.owner !== input.owner || row.twinId !== input.twinId || row.conversationId !== input.conversationId || row.triggerMessageId !== input.triggerMessageId) throw new Error("twin_card_conflict");
      return row;
    }).immediate();
  }

  created(taskId: string, bizId: string, digest: string, lastEventSeq: number, now: number): TwinCardRecord {
    text(bizId, 512); text(digest, 256); integer(lastEventSeq); integer(now);
    return this.#change(taskId, "UPDATE twin_cards SET state='active',biz_id=?,content_digest=?,last_event_seq=?,updated_at=?,reason=NULL WHERE task_id=? AND state='creating' AND biz_id IS NULL", [bizId, digest, lastEventSeq, now, taskId]);
  }

  progress(taskId: string, digest: string, lastEventSeq: number, now: number): TwinCardRecord {
    text(digest, 256); integer(lastEventSeq); integer(now);
    return this.#change(taskId, "UPDATE twin_cards SET content_digest=?,last_event_seq=?,updated_at=? WHERE task_id=? AND state='active' AND biz_id IS NOT NULL", [digest, lastEventSeq, now, taskId]);
  }

  unknown(taskId: string, reason: string, now: number): TwinCardRecord {
    text(reason, 256); integer(now);
    return this.#change(taskId, "UPDATE twin_cards SET state='unknown',reason=?,updated_at=? WHERE task_id=? AND state='creating' AND biz_id IS NULL", [reason, now, taskId]);
  }

  fallback(taskId: string, reason: string, now: number): TwinCardRecord {
    text(reason, 256); integer(now);
    return this.#change(taskId, "UPDATE twin_cards SET state='fallback',reason=?,updated_at=? WHERE task_id=? AND state IN ('creating','unknown','active')", [reason, now, taskId]);
  }

  finish(taskId: string, state: "final" | "failed", reason: string | null, now: number): TwinCardRecord {
    integer(now);
    if (reason !== null) text(reason, 256);
    return this.#change(taskId, "UPDATE twin_cards SET state=?,reason=?,updated_at=? WHERE task_id=? AND state='active' AND biz_id IS NOT NULL", [state, reason, now, taskId]);
  }

  forTask(taskId: string): TwinCardRecord | null {
    text(taskId);
    return this.#row(taskId);
  }

  active(owner: string): TwinCardRecord[] {
    text(owner);
    return this.db.query<Row, [string]>("SELECT * FROM twin_cards WHERE owner=? AND state IN ('creating','active') ORDER BY created_at,task_id").all(owner).map(view);
  }

  close(): void { this.db.close(); }

  #row(taskId: string): TwinCardRecord | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM twin_cards WHERE task_id=?").get(taskId);
    return row ? view(row) : null;
  }

  #change(taskId: string, sql: string, values: unknown[]): TwinCardRecord {
    text(taskId);
    return this.db.transaction(() => {
      const changed = this.db.query(sql).run(...(values as never[]));
      if (changed.changes !== 1) throw new Error("twin_card_conflict");
      const row = this.#row(taskId);
      if (!row) throw new Error("twin_card_conflict");
      return row;
    }).immediate();
  }
}
