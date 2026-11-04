import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { DreamOutput } from "../dream/dream-service.ts";
import type { ConversationMessageRecord, DynamicKnowledgeCandidate } from "./workspace-store.ts";

export interface DreamChunk {
  chunk_key: string; installation_id: string; seq: number;
  start_recorded_at: number; start_message_id: string;
  end_recorded_at: number; end_message_id: string; message_count: number;
  status: "planned" | "running" | "failed" | "committed" | "expired" | "discarded_by_forget";
  attempt: number; runtime_run_id: string | null; output_json: string | null;
  summary: string; planned_at: number; committed_dream_day: string | null;
  committed_at: number | null; error_text: string;
  start_forget_epoch: number; input_candidate_ids_json: string;
  excluded_count?: number; input_digest?: string;
}

export type DreamPrepareOutcome = "prepared" | "discarded_by_forget";
export type DreamCommitOutcome = "committed" | "discarded_by_forget" | "already_settled";

export function ensureDreamLedgerSchema(db: Database): void {
  const columns = db.query("PRAGMA table_info(dream_journal)").all() as { name: string }[];
  if (!columns.some(c => c.name === "legacy")) {
    db.exec(`ALTER TABLE dream_journal RENAME TO dream_journal_old;
      CREATE TABLE dream_journal(
        dream_id TEXT PRIMARY KEY, dream_day TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('completed','partial','skipped_empty','failed')),
        range_start_at INTEGER NOT NULL, range_end_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL, chunk_count INTEGER NOT NULL, summary TEXT NOT NULL,
        entry_count INTEGER NOT NULL, runtime_run_ids_json TEXT NOT NULL,
        error_text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, legacy INTEGER NOT NULL DEFAULT 0, UNIQUE(dream_day,legacy));
      INSERT INTO dream_journal SELECT *,1 FROM dream_journal_old;
      DROP TABLE dream_journal_old;`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS dream_chunks(
    chunk_key TEXT PRIMARY KEY, installation_id TEXT NOT NULL, seq INTEGER NOT NULL UNIQUE,
    start_recorded_at INTEGER NOT NULL, start_message_id TEXT NOT NULL,
    end_recorded_at INTEGER NOT NULL, end_message_id TEXT NOT NULL, message_count INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('planned','running','failed','committed','expired','discarded_by_forget')),
    attempt INTEGER NOT NULL DEFAULT 0, runtime_run_id TEXT, output_json TEXT, summary TEXT NOT NULL DEFAULT '',
    planned_at INTEGER NOT NULL, committed_dream_day TEXT, committed_at INTEGER, error_text TEXT NOT NULL DEFAULT '',
    start_forget_epoch INTEGER NOT NULL DEFAULT 0, input_candidate_ids_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS dream_days(day TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS dream_chunk_days(day TEXT NOT NULL, chunk_key TEXT NOT NULL REFERENCES dream_chunks(chunk_key),
      error_text TEXT NOT NULL DEFAULT '', PRIMARY KEY(day,chunk_key));`);
}

const terminal = (c: DreamChunk) => c.status === "committed" || c.status === "expired";

/** All mutation boundaries are synchronous SQLite transactions, never held over a model call. */
export class DreamLedger {
  constructor(private readonly db: Database, private readonly installationId: string) {}
  list(): DreamChunk[] { return this.db.query("SELECT * FROM dream_chunks ORDER BY seq").all() as DreamChunk[]; }
  get(key: string): DreamChunk {
    const row = this.db.query("SELECT * FROM dream_chunks WHERE chunk_key=?").get(key) as DreamChunk | null;
    if (row === null) throw new Error("dream chunk missing");
    return row;
  }
  plan(groups: readonly ConversationMessageRecord[][], expectedLastKey: string | null, day: string, now: number): void {
    this.db.transaction(() => {
      const rows = this.list(); const last = rows.at(-1);
      if ((last?.chunk_key ?? null) !== expectedLastKey) throw new Error("dream planning conflict; retry");
      let seq = last?.seq ?? 0;
      for (const group of groups) {
        const start = group[0]!, end = group.at(-1)!;
        const key = createHash("sha256").update(JSON.stringify([this.installationId,[start.recordedAt,start.messageId],[end.recordedAt,end.messageId]])).digest("hex");
        this.db.query(`INSERT INTO dream_chunks(chunk_key,installation_id,seq,start_recorded_at,start_message_id,
          end_recorded_at,end_message_id,message_count,status,planned_at) VALUES(?,?,?,?,?,?,?,?,'planned',?)`)
          .run(key,this.installationId,++seq,start.recordedAt,start.messageId,end.recordedAt,end.messageId,group.length,now);
      }
      this.db.query("INSERT OR IGNORE INTO dream_days VALUES(?,?)").run(day,now);
      // Capture the day's horizon, including later segments we may never reach.
      this.db.query(`INSERT OR IGNORE INTO dream_chunk_days(day,chunk_key)
        SELECT ?,chunk_key FROM dream_chunks WHERE status NOT IN ('committed','expired') OR committed_dream_day=?`).run(day,day);
    }).immediate();
  }
  forgetEpoch(): number {
    const row = this.db.query("SELECT forget_epoch FROM dream_state WHERE singleton=1").get() as { forget_epoch: number } | null;
    return row === null ? 0 : Number(row.forget_epoch);
  }
  /**
   * L1: persists start_forget_epoch and the input digest only when the epoch
   * is still the one the input was assembled under. Returns null when a
   * forget happened in between; the caller reassembles from scratch.
   */
  start(key: string, day: string, input?: { forgetEpoch: number; inputDigest: string; excludedCount: number; inputCandidateIds?: readonly string[] }): DreamChunk | null {
    return this.db.transaction(() => {
      const current = this.get(key);
      if (terminal(current)) throw new Error("dream chunk already settled");
      this.assertNext(current);
      if (input !== undefined && this.forgetEpoch() !== input.forgetEpoch) return null;
      // A prepared output is reusable only from the same epoch; a forget deletes stale ones (C3).
      if (current.output_json !== null && input !== undefined && current.start_forget_epoch !== input.forgetEpoch) {
        this.db.query("UPDATE dream_chunks SET output_json=NULL,status='discarded_by_forget' WHERE chunk_key=?").run(key);
      }
      if (this.get(key).output_json === null) {
        this.db.query("UPDATE dream_chunks SET attempt=attempt+1,status='running',error_text='' WHERE chunk_key=?").run(key);
        if (input !== undefined) {
          this.db.query(`UPDATE dream_chunks SET start_forget_epoch=?,input_digest=?,excluded_count=?,input_candidate_ids_json=? WHERE chunk_key=?`)
            .run(input.forgetEpoch, input.inputDigest, input.excludedCount, JSON.stringify(input.inputCandidateIds ?? []), key);
        }
      }
      this.db.query("UPDATE dream_chunk_days SET error_text='' WHERE day=? AND chunk_key=?").run(day,key);
      return this.get(key);
    }).immediate();
  }
  /** C3/in-flight rule: output of a chunk started under an older epoch is never written. */
  prepare(key: string, attempt: number, runId: string, output: DreamOutput): DreamPrepareOutcome {
    return this.db.transaction((): DreamPrepareOutcome => {
      const chunk = this.get(key);
      if (chunk.attempt === attempt && (chunk.status === "discarded_by_forget" ||
          (chunk.status === "running" && this.forgetEpoch() !== chunk.start_forget_epoch))) {
        this.db.query("UPDATE dream_chunks SET status='discarded_by_forget',output_json=NULL,error_text='discarded by forget' WHERE chunk_key=?").run(key);
        return "discarded_by_forget";
      }
      const changed = this.db.query(`UPDATE dream_chunks SET output_json=?,runtime_run_id=? WHERE chunk_key=? AND attempt=? AND status='running' AND output_json IS NULL`)
        .run(JSON.stringify(output),runId,key,attempt);
      if (changed.changes !== 1) throw new Error("dream attempt superseded");
      return "prepared";
    }).immediate();
  }
  /** L2': every message excluded; commit an empty segment without a model call. */
  commitEmpty(key: string, day: string, now: number, forgetEpoch: number): boolean {
    return this.db.transaction(() => {
      const chunk = this.get(key); if (terminal(chunk)) return true;
      this.assertNext(chunk);
      if (this.forgetEpoch() !== forgetEpoch) return false;
      this.db.query(`UPDATE dream_chunks SET status='committed',output_json='{"entries":[]}',summary='',runtime_run_id=NULL,
          committed_dream_day=?,committed_at=?,error_text='',excluded_count=message_count,start_forget_epoch=?,input_digest='' WHERE chunk_key=?`)
        .run(day,now,forgetEpoch,key);
      this.db.query("UPDATE dream_chunk_days SET error_text='' WHERE day=? AND chunk_key=?").run(day,key);
      this.advance(chunk,day,now);
      this.rebuild(day,now);
      return true;
    }).immediate();
  }
  fail(key: string, attempt: number, day: string, error: string, now: number): void {
    this.db.transaction(() => {
      const changed = this.db.query("UPDATE dream_chunks SET status='failed',error_text=? WHERE chunk_key=? AND attempt=? AND status NOT IN ('committed','expired','discarded_by_forget')").run(error,key,attempt);
      if (changed.changes === 1) this.db.query("UPDATE dream_chunk_days SET error_text=? WHERE day=? AND chunk_key=?").run(error,day,key);
      this.rebuild(day,now);
    }).immediate();
  }
  /** D16: the day's chunk cap was reached; the chunk stays planned for the next day and the journal's error text says why. */
  defer(key: string, day: string, reason: string, now: number): void {
    this.db.transaction(() => {
      this.db.query("UPDATE dream_chunk_days SET error_text=? WHERE day=? AND chunk_key=?").run(reason,day,key);
      this.rebuild(day,now);
    }).immediate();
  }
  private assertNext(chunk: DreamChunk): void {
    if (this.db.query("SELECT 1 FROM dream_chunks WHERE seq<? AND status NOT IN ('committed','expired') LIMIT 1").get(chunk.seq) !== null) throw new Error("dream cursor cannot skip an unresolved chunk");
  }
  commit(key: string, attempt: number, day: string, now: number, ingest: (entry: DreamOutput["entries"][number], sourceId: string, chunk: DreamChunk, output: DreamOutput) => DynamicKnowledgeCandidate | null): DreamCommitOutcome {
    return this.db.transaction((): DreamCommitOutcome => {
      const chunk = this.get(key);
      if (terminal(chunk)) return "already_settled";
      this.assertNext(chunk);
      // L1 last step: the commit transaction re-reads the epoch.
      if (chunk.status === "discarded_by_forget" || this.forgetEpoch() !== chunk.start_forget_epoch) {
        this.db.query("UPDATE dream_chunks SET status='discarded_by_forget',output_json=NULL,error_text='discarded by forget' WHERE chunk_key=?").run(key);
        this.rebuild(day,now);
        return "discarded_by_forget";
      }
      if (chunk.attempt !== attempt || chunk.output_json === null) throw new Error("dream prepared output unavailable");
      const output = JSON.parse(chunk.output_json) as DreamOutput;
      const entries = output.entries.flatMap((entry,index) => {
        const candidate = ingest(entry,`dream:${key}#${index+1}`,chunk,output);
        return candidate === null ? [] : [{ candidate_id: candidate.candidateId, content_digest: createHash("sha256").update(candidate.content).digest("hex") }];
      });
      this.db.query(`UPDATE dream_chunks SET status='committed',output_json=?,summary=?,committed_dream_day=?,committed_at=?,error_text='' WHERE chunk_key=?`)
        .run(JSON.stringify({ entries }),output.summary,day,now,key);
      this.db.query("UPDATE dream_chunk_days SET error_text='' WHERE day=? AND chunk_key=?").run(day,key);
      this.advance(chunk,day,now);
      this.rebuild(day,now);
      return "committed";
    }).immediate();
  }
  expire(key: string, day: string, now: number): void {
    this.db.transaction(() => {
      const chunk = this.get(key); if (terminal(chunk)) return;
      this.assertNext(chunk);
      this.db.query("UPDATE dream_chunks SET status='expired',output_json=NULL,summary='',committed_dream_day=?,committed_at=?,error_text='source expired' WHERE chunk_key=?").run(day,now,key);
      this.db.query("UPDATE dream_chunk_days SET error_text='source expired' WHERE day=? AND chunk_key=?").run(day,key);
      this.advance(chunk,day,now); this.rebuild(day,now);
    }).immediate();
  }
  private advance(chunk: DreamChunk, day: string, now: number): void {
    this.db.query(`INSERT INTO dream_state(singleton,last_dream_day,cursor_recorded_at,cursor_message_id,updated_at) VALUES(1,?,?,?,?)
      ON CONFLICT(singleton) DO UPDATE SET last_dream_day=excluded.last_dream_day,cursor_recorded_at=excluded.cursor_recorded_at,cursor_message_id=excluded.cursor_message_id,updated_at=excluded.updated_at`)
      .run(day,chunk.end_recorded_at,chunk.end_message_id,now);
  }
  rebuild(day?: string, now?: number): void {
    this.db.transaction(() => {
      const days = this.db.query("SELECT * FROM dream_days WHERE (? IS NULL OR day=?) ORDER BY day").all(day ?? null,day ?? null) as { day: string; created_at: number }[];
      for (const d of days) {
        const chunks = this.list().filter(c => c.committed_dream_day === d.day && c.status === "committed");
        const activity = this.db.query(`SELECT c.*,a.error_text AS day_error FROM dream_chunk_days a JOIN dream_chunks c USING(chunk_key) WHERE a.day=? ORDER BY c.seq`).all(d.day) as (DreamChunk & { day_error: string })[];
        const unresolved = activity.some(c => !terminal(c) || c.committed_dream_day! > d.day);
        const errors = activity.filter(c => c.day_error).map(c => `chunk ${c.seq}: ${c.day_error}`).join("; ");
        const status = unresolved ? (chunks.length > 0 ? "partial" : "failed") : activity.length === 0 && chunks.length === 0 ? "skipped_empty" : "completed";
        // Redacted (empty) summaries stay empty: nothing is regenerated from messages (C4).
        this.db.query(`INSERT INTO dream_journal(dream_id,dream_day,status,range_start_at,range_end_at,message_count,chunk_count,summary,entry_count,runtime_run_ids_json,error_text,created_at,legacy,excluded_message_count)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?) ON CONFLICT(dream_day,legacy) DO UPDATE SET status=excluded.status,range_start_at=excluded.range_start_at,
          range_end_at=excluded.range_end_at,message_count=excluded.message_count,chunk_count=excluded.chunk_count,summary=excluded.summary,
          entry_count=excluded.entry_count,runtime_run_ids_json=excluded.runtime_run_ids_json,error_text=excluded.error_text,
          excluded_message_count=excluded.excluded_message_count WHERE dream_journal.legacy=0`)
          .run(`dream:${this.installationId}:${d.day}`,d.day,status,chunks[0]?.start_recorded_at ?? 0,chunks.at(-1)?.end_recorded_at ?? 0,
            chunks.reduce((n,c)=>n+c.message_count-(c.excluded_count ?? 0),0),chunks.length,chunks.map(c=>c.summary).filter(summary=>summary!=="").join("\n\n"),
            chunks.reduce((n,c)=>n+(JSON.parse(c.output_json!) as { entries: unknown[] }).entries.length,0),
            JSON.stringify(chunks.flatMap(c=>c.runtime_run_id === null ? [] : [c.runtime_run_id])),errors,d.created_at,
            chunks.reduce((n,c)=>n+(c.excluded_count ?? 0),0));
      }
      if (day !== undefined && now !== undefined) this.db.query(`INSERT INTO dream_state(singleton,last_dream_day,updated_at) VALUES(1,?,?)
        ON CONFLICT(singleton) DO UPDATE SET last_dream_day=excluded.last_dream_day,updated_at=excluded.updated_at`).run(day,now);
    }).immediate();
  }
}
