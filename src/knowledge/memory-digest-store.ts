import type { Database } from "bun:sqlite";

import { enqueueMemoryCommand, type OutboxSettler } from "./memory-outbox.ts";

/**
 * Group memory M5 daily digest, workspace side (plan 2.10.2 M5 "每日汇总",
 * cross-database mode A). One row per (installation_id, digest_day); every
 * generated revision is kept in memory_digest_revisions with the candidate
 * IDs and revisions it listed (C8: never text), so a forget redacts exactly
 * the announcements that quoted the forgotten entry (C6).
 */

export type MemoryDigestStatus = "planned" | "queued" | "delivered" | "cancelled" | "skipped_empty" | "skipped_inactive";

export interface DigestRef {
  candidate_id: string;
  revision: number;
}

export interface MemoryDigestRow {
  installationId: string;
  digestDay: string;
  cutoffAt: number;
  bindingEpoch: number;
  revisionSeq: number;
  candidateRefs: DigestRef[];
  commandId: string | null;
  announcementId: string | null;
  status: MemoryDigestStatus;
  statusReason: string;
  createdAt: number;
  updatedAt: number;
}

interface DigestDbRow {
  installation_id: string;
  digest_day: string;
  cutoff_at: number;
  binding_epoch: number;
  revision_seq: number;
  candidate_refs_json: string;
  command_id: string | null;
  announcement_id: string | null;
  status: MemoryDigestStatus;
  status_reason: string;
  created_at: number;
  updated_at: number;
}

function fromRow(row: DigestDbRow): MemoryDigestRow {
  return {
    installationId: row.installation_id,
    digestDay: row.digest_day,
    cutoffAt: Number(row.cutoff_at),
    bindingEpoch: Number(row.binding_epoch),
    revisionSeq: Number(row.revision_seq),
    candidateRefs: JSON.parse(row.candidate_refs_json) as DigestRef[],
    commandId: row.command_id,
    announcementId: row.announcement_id,
    status: row.status,
    statusReason: row.status_reason,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function digestCommandId(installationId: string, digestDay: string, revisionSeq: number): string {
  return `memory-digest:${installationId}:${digestDay}:r${revisionSeq}`;
}

/** The digest text lists short codes and titles only; titles are what C6 redacts. */
export function renderDigestBody(digestDay: string, entries: ReadonlyArray<{ shortCode: string; title: string }>): string {
  return [
    `**群记忆每日汇总 · ${digestDay}**`,
    "",
    `有 ${entries.length} 条待确认的群记忆：`,
    ...entries.map(entry => `- \`${entry.shortCode}\` ${entry.title}`),
    "",
    "回复「确认沉淀 短码」确认，回复「先不要沉淀 短码」放弃；未处理的条目到期后自动失效。",
  ].join("\n");
}

export class MemoryDigestStore {
  constructor(private readonly db: Database, private readonly installationId: string) {}

  get(digestDay: string): MemoryDigestRow | null {
    const row = this.db.query("SELECT * FROM memory_digests WHERE installation_id=? AND digest_day=?")
      .get(this.installationId, digestDay) as DigestDbRow | null;
    return row === null ? null : fromRow(row);
  }

  list(): MemoryDigestRow[] {
    return (this.db.query("SELECT * FROM memory_digests WHERE installation_id=? ORDER BY digest_day")
      .all(this.installationId) as DigestDbRow[]).map(fromRow);
  }

  byAnnouncement(announcementId: string): MemoryDigestRow | null {
    const row = this.db.query("SELECT * FROM memory_digests WHERE installation_id=? AND announcement_id=?")
      .get(this.installationId, announcementId) as DigestDbRow | null;
    return row === null ? null : fromRow(row);
  }

  /** The row whose current revision is this command (planned, awaiting its settle). */
  byCommand(commandId: string): MemoryDigestRow | null {
    const row = this.db.query("SELECT * FROM memory_digests WHERE installation_id=? AND command_id=?")
      .get(this.installationId, commandId) as DigestDbRow | null;
    return row === null ? null : fromRow(row);
  }

  /** Queued rows (the tick reconciles them with their announcement's registry state). */
  queued(): MemoryDigestRow[] {
    return (this.db.query("SELECT * FROM memory_digests WHERE installation_id=? AND status='queued' ORDER BY digest_day")
      .all(this.installationId) as DigestDbRow[]).map(fromRow);
  }

  revisions(digestDay: string): Array<{ commandId: string; revisionSeq: number; candidateRefs: DigestRef[] }> {
    return (this.db.query(`SELECT command_id,revision_seq,candidate_refs_json FROM memory_digest_revisions
      WHERE installation_id=? AND digest_day=? ORDER BY revision_seq`).all(this.installationId, digestDay) as Array<{
      command_id: string; revision_seq: number; candidate_refs_json: string;
    }>).map(row => ({ commandId: row.command_id, revisionSeq: Number(row.revision_seq), candidateRefs: JSON.parse(row.candidate_refs_json) as DigestRef[] }));
  }

  /** Input boundary: pending, unexpired, group scope, created before the cutoff. */
  #eligible(cutoffAt: number, now: number): DigestRef[] {
    return this.db.query(`SELECT candidate_id,revision FROM dynamic_candidates
      WHERE status='pending' AND scope='group' AND created_at<? AND (expires_at IS NULL OR expires_at>?)
      ORDER BY created_at,candidate_id`).all(cutoffAt, now) as DigestRef[];
  }

  /** Check 4: which listed refs are still pending, unexpired and at the same revision. */
  stillValid(refs: readonly DigestRef[], now: number): DigestRef[] {
    const read = this.db.query("SELECT status,revision,expires_at FROM dynamic_candidates WHERE candidate_id=?");
    return refs.filter(ref => {
      const row = read.get(ref.candidate_id) as { status: string; revision: number; expires_at: number | null } | null;
      return row !== null && row.status === "pending" && Number(row.revision) === ref.revision &&
        (row.expires_at === null || Number(row.expires_at) > now);
    });
  }

  #writeRevision(digestDay: string, seq: number, refs: readonly DigestRef[], bindingEpoch: number, now: number): string {
    const commandId = digestCommandId(this.installationId, digestDay, seq);
    this.db.query(`INSERT INTO memory_digest_revisions(command_id,installation_id,digest_day,revision_seq,candidate_refs_json,created_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(command_id) DO NOTHING`).run(commandId, this.installationId, digestDay, seq, JSON.stringify(refs), now);
    enqueueMemoryCommand(this.db, {
      commandId,
      kind: "memory_digest",
      // IDs and revisions only (mode A step 1).
      payload: { commandId, installationId: this.installationId, digestDay, revisionSeq: seq, bindingEpoch, refs },
      now,
    });
    return commandId;
  }

  /**
   * Generation, one workspace transaction: the row (planned, r0) and its
   * outbox command, or `skipped_empty` without a command. A second call for
   * the same day (repeated tick, restart, manual trigger) returns the row.
   */
  plan(input: { digestDay: string; cutoffAt: number; bindingEpoch: number; now: number }): { row: MemoryDigestRow; created: boolean } {
    return this.db.transaction(() => {
      const existing = this.get(input.digestDay);
      if (existing !== null) return { row: existing, created: false };
      const refs = this.#eligible(input.cutoffAt, input.now);
      const commandId = refs.length === 0 ? null : this.#writeRevision(input.digestDay, 0, refs, input.bindingEpoch, input.now);
      this.db.query(`INSERT INTO memory_digests(installation_id,digest_day,cutoff_at,binding_epoch,revision_seq,candidate_refs_json,
          command_id,announcement_id,status,status_reason,created_at,updated_at) VALUES(?,?,?,?,0,?,?,NULL,?,?,?,?)`)
        .run(this.installationId, input.digestDay, input.cutoffAt, input.bindingEpoch, JSON.stringify(refs), commandId,
          refs.length === 0 ? "skipped_empty" : "planned", refs.length === 0 ? "no_candidates" : "", input.now, input.now);
      return { row: this.get(input.digestDay)!, created: true };
    }).immediate();
  }

  /** Checks 1–3 failed at delivery: the row is closed and never regenerated. */
  cancel(announcementId: string, reason: string, now: number): boolean {
    const changed = this.db.query(`UPDATE memory_digests SET status='cancelled',status_reason=?,updated_at=?
      WHERE installation_id=? AND announcement_id=? AND status='queued'`).run(reason, now, this.installationId, announcementId);
    return Number(changed.changes) === 1;
  }

  /**
   * Only check 4 failed: revision_seq+1 and a new command for the refs that
   * are still valid, or `skipped_empty` when none is left. One transaction.
   */
  regenerate(announcementId: string, now: number): MemoryDigestRow | null {
    return this.db.transaction(() => {
      const row = this.byAnnouncement(announcementId);
      if (row === null || row.status !== "queued") return null;
      const remaining = this.stillValid(row.candidateRefs, now);
      const seq = row.revisionSeq + 1;
      if (remaining.length === 0) {
        this.db.query(`UPDATE memory_digests SET status='skipped_empty',status_reason='candidates_changed',revision_seq=?,
            candidate_refs_json='[]',command_id=NULL,announcement_id=NULL,updated_at=? WHERE installation_id=? AND digest_day=?`)
          .run(seq, now, this.installationId, row.digestDay);
      } else {
        const commandId = this.#writeRevision(row.digestDay, seq, remaining, row.bindingEpoch, now);
        this.db.query(`UPDATE memory_digests SET status='planned',status_reason='candidates_changed',revision_seq=?,
            candidate_refs_json=?,command_id=?,announcement_id=NULL,updated_at=? WHERE installation_id=? AND digest_day=?`)
          .run(seq, JSON.stringify(remaining), commandId, now, this.installationId, row.digestDay);
      }
      return this.get(row.digestDay);
    }).immediate();
  }

  markDelivered(announcementId: string, now: number): boolean {
    const changed = this.db.query(`UPDATE memory_digests SET status='delivered',updated_at=?
      WHERE installation_id=? AND announcement_id=? AND status='queued'`).run(now, this.installationId, announcementId);
    return Number(changed.changes) === 1;
  }

  /** C6: every generated revision (command ID) that listed this entry. */
  commandsListing(candidateId: string): string[] {
    return (this.db.query(`SELECT command_id FROM memory_digest_revisions WHERE installation_id=? AND EXISTS(
        SELECT 1 FROM json_each(memory_digest_revisions.candidate_refs_json) WHERE json_extract(json_each.value,'$.candidate_id')=?)
      ORDER BY digest_day,revision_seq`).all(this.installationId, candidateId) as Array<{ command_id: string }>).map(row => row.command_id);
  }

  /** Mode A step 2 body: the listed entries' current short codes and titles (forgotten ones have none). */
  render(payload: Record<string, unknown>): string | null {
    const refs = Array.isArray(payload["refs"]) ? payload["refs"] as DigestRef[] : [];
    const read = this.db.query("SELECT short_code,title FROM dynamic_candidates WHERE candidate_id=?");
    const entries = refs.flatMap(ref => {
      const row = read.get(ref.candidate_id) as { short_code: string | null; title: string } | null;
      return row === null || row.title === "" || row.short_code === null ? [] : [{ shortCode: row.short_code, title: row.title }];
    });
    return entries.length === 0 ? null : renderDigestBody(String(payload["digestDay"]), entries);
  }
}

/** Mode A step 4 for `memory_digest`: the registry result decides the row's state. */
export const memoryDigestSettler: OutboxSettler = (db, payload, resultJson, now) => {
  const result = JSON.parse(resultJson) as { status?: string; announcementId?: string; reason?: string } | null;
  const where = "WHERE installation_id=? AND digest_day=? AND command_id=? AND status='planned'";
  const key = [String(payload["installationId"]), String(payload["digestDay"]), String(payload["commandId"])];
  if (result?.status === "created" && typeof result.announcementId === "string") {
    db.query(`UPDATE memory_digests SET status='queued',announcement_id=?,updated_at=? ${where}`).run(result.announcementId, now, ...key);
  } else if (result?.status === "skipped_inactive" || result?.status === "cancelled" || result?.status === "skipped_empty") {
    db.query(`UPDATE memory_digests SET status=?,status_reason=?,updated_at=? ${where}`)
      .run(result.status, String(result.reason ?? ""), now, ...key);
  }
};
