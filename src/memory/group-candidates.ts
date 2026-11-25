import type { Database } from "bun:sqlite";

import type { GateResult, CandidateKind, PromoteSetting } from "./group-gates.ts";
import type { GroupProvenance, L2Partition } from "./group-meta.ts";

/** Group chat G3: storage of the group Dream stage in the Agent's own (L2) store. See memory-schema.ts. */

export type CandidateState = "proposed" | "probation" | "confirmed" | "rejected" | "held";
export type OnLeave = "purge" | "archive_30d";
export const DEFAULT_PROMOTE: PromoteSetting = "ask";
export const DEFAULT_ON_LEAVE: OnLeave = "archive_30d";

export interface GroupCandidate {
  candidateId: string; reportId: string; groupId: string; l1EntryId: string; text: string; kind: CandidateKind; state: CandidateState;
  partition: L2Partition | null; gates: GateResult[]; provenance: GroupProvenance | null; l2EntryId: string | null; auto: boolean;
  holdReason: string | null; createdAt: number; decidedAt: number | null;
}
export interface GroupDreamSettings { promote: PromoteSetting; onLeave: OnLeave; lastPassAt: number }

interface Row { candidate_id: string; report_id: string; group_id: string; l1_entry_id: string; text: string; kind: string; state: string; partition: string | null; gates_json: string; provenance_json: string; l2_entry_id: string | null; auto: number; hold_reason: string | null; created_at: number; decided_at: number | null }
const parse = <T>(raw: string, fallback: T): T => { try { return JSON.parse(raw) as T; } catch { return fallback; } };
const candidateOf = (row: Row): GroupCandidate => ({
  candidateId: row.candidate_id, reportId: row.report_id, groupId: row.group_id, l1EntryId: row.l1_entry_id, text: row.text, kind: row.kind as CandidateKind, state: row.state as CandidateState,
  partition: row.partition === "people" ? "people" : null, gates: parse<GateResult[]>(row.gates_json, []), provenance: parse<GroupProvenance | null>(row.provenance_json, null),
  l2EntryId: row.l2_entry_id, auto: row.auto === 1, holdReason: row.hold_reason, createdAt: row.created_at, decidedAt: row.decided_at,
});

export class GroupCandidateStore {
  readonly #db: Database;
  constructor(db: Database) { this.#db = db; }

  get(candidateId: string): GroupCandidate | null {
    const row = this.#db.query("SELECT * FROM memory_group_candidates WHERE candidate_id=?").get(candidateId) as Row | null;
    return row === null ? null : candidateOf(row);
  }
  byL1Entry(groupId: string, l1EntryId: string): GroupCandidate | null {
    const row = this.#db.query("SELECT * FROM memory_group_candidates WHERE group_id=? AND l1_entry_id=?").get(groupId, l1EntryId) as Row | null;
    return row === null ? null : candidateOf(row);
  }
  list(filter: { reportId?: string; groupId?: string; state?: CandidateState } = {}): GroupCandidate[] {
    return (this.#db.query(`SELECT * FROM memory_group_candidates WHERE (?1 IS NULL OR report_id=?1) AND (?2 IS NULL OR group_id=?2) AND (?3 IS NULL OR state=?3) ORDER BY created_at,candidate_id`)
      .all(filter.reportId ?? null, filter.groupId ?? null, filter.state ?? null) as Row[]).map(candidateOf);
  }
  /** Inserts, or replaces the evaluation of a held candidate (one row per group x L1 entry). */
  upsert(c: Omit<GroupCandidate, "decidedAt"> & { decidedAt?: number | null }): void {
    this.#db.query(`INSERT INTO memory_group_candidates(candidate_id,report_id,group_id,l1_entry_id,text,kind,state,partition,gates_json,provenance_json,l2_entry_id,auto,hold_reason,created_at,decided_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(group_id,l1_entry_id) DO UPDATE SET report_id=excluded.report_id,text=excluded.text,kind=excluded.kind,state=excluded.state,partition=excluded.partition,
        gates_json=excluded.gates_json,provenance_json=excluded.provenance_json,auto=excluded.auto,hold_reason=excluded.hold_reason,created_at=excluded.created_at`)
      .run(c.candidateId, c.reportId, c.groupId, c.l1EntryId, c.text, c.kind, c.state, c.partition, JSON.stringify(c.gates), JSON.stringify(c.provenance), c.l2EntryId, c.auto ? 1 : 0, c.holdReason, c.createdAt, c.decidedAt ?? null);
  }
  /** A candidate still waiting is shown again in a later report. */
  upsertReport(candidateId: string, reportId: string): void {
    this.#db.query("UPDATE memory_group_candidates SET report_id=? WHERE candidate_id=? AND state IN ('proposed','probation')").run(reportId, candidateId);
  }
  setState(candidateId: string, state: CandidateState, now: number, l2EntryId?: string | null): void {
    this.#db.query("UPDATE memory_group_candidates SET state=?,decided_at=?,l2_entry_id=COALESCE(?,l2_entry_id) WHERE candidate_id=?").run(state, now, l2EntryId ?? null, candidateId);
  }
  /** Removes every candidate of a group (the way down: their text goes with them). */
  dropGroup(groupId: string): number {
    return Number(this.#db.query("DELETE FROM memory_group_candidates WHERE group_id=?").run(groupId).changes);
  }

  saveReport(reportId: string, day: string, createdAt: number, body: unknown): void {
    this.#db.query("INSERT INTO memory_group_reports(report_id,day,created_at,body_json) VALUES(?,?,?,?) ON CONFLICT(report_id) DO UPDATE SET body_json=excluded.body_json").run(reportId, day, createdAt, JSON.stringify(body));
  }
  report(reportId: string): { reportId: string; day: string; createdAt: number; body: Record<string, unknown> } | null {
    const row = this.#db.query("SELECT * FROM memory_group_reports WHERE report_id=?").get(reportId) as { report_id: string; day: string; created_at: number; body_json: string } | null;
    return row === null ? null : { reportId: row.report_id, day: row.day, createdAt: row.created_at, body: parse<Record<string, unknown>>(row.body_json, {}) };
  }
  latestReport(): { reportId: string; day: string; createdAt: number; body: Record<string, unknown> } | null {
    const row = this.#db.query("SELECT report_id FROM memory_group_reports ORDER BY created_at DESC,report_id DESC LIMIT 1").get() as { report_id: string } | null;
    return row === null ? null : this.report(row.report_id);
  }
  dropGroupFromReports(groupId: string): void {
    for (const row of this.#db.query("SELECT report_id,body_json FROM memory_group_reports").all() as Array<{ report_id: string; body_json: string }>) {
      const body = parse<{ sections?: Array<{ groupId: string }> }>(row.body_json, {});
      if (body.sections === undefined || !body.sections.some(section => section.groupId === groupId)) continue;
      body.sections = body.sections.filter(section => section.groupId !== groupId);
      this.#db.query("UPDATE memory_group_reports SET body_json=? WHERE report_id=?").run(JSON.stringify(body), row.report_id);
    }
  }

  settings(groupId: string): GroupDreamSettings {
    const row = this.#db.query("SELECT promote,on_leave,last_pass_at FROM memory_group_settings WHERE group_id=?").get(groupId) as { promote: string; on_leave: string; last_pass_at: number } | null;
    return row === null ? { promote: DEFAULT_PROMOTE, onLeave: DEFAULT_ON_LEAVE, lastPassAt: 0 } : { promote: row.promote as PromoteSetting, onLeave: row.on_leave as OnLeave, lastPassAt: row.last_pass_at };
  }
  setSettings(groupId: string, patch: { promote?: PromoteSetting; onLeave?: OnLeave; lastPassAt?: number }, now: number): GroupDreamSettings {
    const current = this.settings(groupId);
    const next = { promote: patch.promote ?? current.promote, onLeave: patch.onLeave ?? current.onLeave, lastPassAt: patch.lastPassAt ?? current.lastPassAt };
    this.#db.query(`INSERT INTO memory_group_settings(group_id,promote,on_leave,last_pass_at,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(group_id) DO UPDATE SET promote=excluded.promote,on_leave=excluded.on_leave,last_pass_at=excluded.last_pass_at,updated_at=excluded.updated_at`).run(groupId, next.promote, next.onLeave, next.lastPassAt, now);
    return next;
  }
  dropSettings(groupId: string): void { this.#db.query("DELETE FROM memory_group_settings WHERE group_id=?").run(groupId); }
  /** Groups the owner has a setting for (so the way down and the sweeper know them even when the notebook is gone). */
  settingsGroups(): string[] { return (this.#db.query("SELECT group_id FROM memory_group_settings").all() as Array<{ group_id: string }>).map(r => r.group_id); }
}
