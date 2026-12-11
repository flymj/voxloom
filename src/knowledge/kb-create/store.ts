import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../../storage/sqlite-mode.ts";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PackPlan } from "./packer.ts";

// Module-owned database next to the spool (the root process never opens account registries); every query is account-scoped.
export const JOB_STATES = ["awaiting_upload", "queued", "collecting", "uploading", "importing", "building", "publishing", "succeeded", "failed", "cancelled"] as const;
export type JobState = typeof JOB_STATES[number];
export const RUNNING_STATES: readonly JobState[] = ["queued", "collecting", "uploading", "importing", "building", "publishing"];
export const TERMINAL_STATES: readonly JobState[] = ["succeeded", "failed", "cancelled"];

export type Pair = [done: number, total: number];
export interface JobProgress {
  collect: Pair; upload: Pair; import: Pair;
  /** `stage` is KnowLoom's job stage; counters reset per stage. */
  build: { stage: "queued" | "normalize" | "build" | "done"; current: number; total: number };
  publish: Pair;
}
export interface BatchCtx {
  stageCommand: string;
  stageId?: string;
  uploads: Array<{ beginCommand: string; size: number; sha256?: string; uploadId?: string; done: boolean }>;
  sealed?: boolean;
  omissionsDigest?: string | null;
  importCommand: string;
  expectedRevision?: number;
  imported?: boolean;
  cleaned?: boolean;
  /** Entries KnowLoom set aside at seal (auto-acknowledged), and how many documents the import produced. */
  omitted?: Omission[];
  included?: number;
  includedPaths?: string[];
  documents?: Array<{ archivePath: string; documentId: string; versionId: string }>;
  pendingPaths?: string[];
}
export interface Omission { path: string; reason: string }
/** One document an append job replaces. Persisted before the revoke is sent, so a resend reuses the same command. */
export interface SupersedePlan { nodeId: string; relPath: string; documentId: string; commandId: string; expectedRevision?: number; done?: boolean }
export interface JobCtx {
  /** Explicit creation-time opt-in to the existing owner knowledge discovery catalog. */
  discoverable?: boolean;
  offerApplied?: boolean;
  kbCommand: string;
  buildCommand: string;
  kbId?: string;
  collected?: boolean;
  plan?: PackPlan;
  batches: BatchCtx[];
  /** Pins after the last import (the build is pinned to these). */
  revision?: number;
  generation?: number;
  buildJobId?: string;
  buildSubmitted?: boolean;
  /** The pinned KnowLoom build ended without a usable candidate: the next attempt uses a new build command. */
  buildSpent?: boolean;
  lastEventId?: number;
  lastEventAt?: number;
  candidateId?: string;
  activated?: boolean;
  included: number;
  omitted: Omission[];
  skipped: Omission[];
  /** How many DingTalk items the collector skipped (a subset of `skipped`), shown beside the collect phase. */
  collectSkipped?: number;
  /** Append mode: the knowledge base already exists, so `createKb` is never called. */
  targetKbId?: string;
  discardRequested?: true;
  /** Old documents captured before import and revoked only after a replacement receipt. */
  supersedes?: SupersedePlan[];
  supersedesPlanned?: boolean;
  uploadSupersedesVerified?: boolean;
  pendingSources?: Array<Omit<DingTalkSourceRow, "kbId" | "accountId" | "jobId" | "documentId" | "versionId">>;
  /** An append found nothing new: there is no upload, no build and no activation, and the job still succeeds. */
  noChanges?: boolean;
}
export interface JobRecord {
  jobId: string; accountId: string; name: string; sourceKind: "upload" | "dingtalk";
  sourceSpec: unknown; agentIds: string[]; boundAgentIds: string[];
  state: JobState; percent: number; progress: JobProgress; stalled: boolean;
  kbId: string | null; errorCode: string | null; errorPhase: string | null;
  totalBytes: number; fileCount: number; ctx: JobCtx;
  createdAt: number; updatedAt: number; finishedAt: number | null;
}
export interface FileRecord { jobId: string; fileId: string; relPath: string; size: number; received: number }
export interface DingTalkSourceRow {
  kbId: string; nodeId: string; url: string; rootNodeId: string | null; relPath: string; title: string; nodeType: string;
  remoteModifiedAt: string | null; remoteVersion: string | null; contentSha256: string | null; sizeBytes: number; fetchedAt: number;
  documentId: string | null; versionId: string | null; jobId: string; state: "active" | "skipped" | "revoked"; skipReason: string | null;
  accountId: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kb_create_jobs (
  job_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, source_kind TEXT NOT NULL,
  source_spec TEXT NOT NULL, agent_ids TEXT NOT NULL, bound_agent_ids TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL, percent INTEGER NOT NULL DEFAULT 0, progress TEXT NOT NULL, stalled INTEGER NOT NULL DEFAULT 0,
  kb_id TEXT, error_code TEXT, error_phase TEXT, total_bytes INTEGER NOT NULL, file_count INTEGER NOT NULL, ctx TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS kb_create_jobs_account ON kb_create_jobs(account_id, created_at DESC);
CREATE TABLE IF NOT EXISTS kb_create_files (
  job_id TEXT NOT NULL, account_id TEXT NOT NULL, file_id TEXT NOT NULL, rel_path TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, file_id), UNIQUE (job_id, rel_path)
);
CREATE TABLE IF NOT EXISTS kb_dingtalk_sources (
  kb_id TEXT NOT NULL, node_id TEXT NOT NULL, account_id TEXT NOT NULL, url TEXT NOT NULL, root_node_id TEXT, rel_path TEXT NOT NULL,
  title TEXT NOT NULL, node_type TEXT NOT NULL, remote_modified_at TEXT, remote_version TEXT, content_sha256 TEXT, size_bytes INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL, document_id TEXT, version_id TEXT, job_id TEXT NOT NULL, state TEXT NOT NULL, skip_reason TEXT,
  PRIMARY KEY (kb_id, node_id)
);
CREATE INDEX IF NOT EXISTS kb_dingtalk_sources_job ON kb_dingtalk_sources(job_id);
`;

type Row = Record<string, unknown>;
const json = (value: unknown) => JSON.stringify(value);
export const emptyProgress = (): JobProgress => ({ collect: [0, 0], upload: [0, 0], import: [0, 0], build: { stage: "queued", current: 0, total: 0 }, publish: [0, 1] });

function jobOf(row: Row): JobRecord {
  return {
    jobId: row.job_id as string, accountId: row.account_id as string, name: row.name as string, sourceKind: row.source_kind as "upload" | "dingtalk",
    sourceSpec: JSON.parse(row.source_spec as string), agentIds: JSON.parse(row.agent_ids as string), boundAgentIds: JSON.parse(row.bound_agent_ids as string),
    state: row.state as JobState, percent: row.percent as number, progress: JSON.parse(row.progress as string), stalled: row.stalled === 1,
    kbId: (row.kb_id as string | null) ?? null, errorCode: (row.error_code as string | null) ?? null, errorPhase: (row.error_phase as string | null) ?? null,
    totalBytes: row.total_bytes as number, fileCount: row.file_count as number, ctx: JSON.parse(row.ctx as string),
    createdAt: row.created_at as number, updatedAt: row.updated_at as number, finishedAt: (row.finished_at as number | null) ?? null,
  };
}

export type JobPatch = Partial<Pick<JobRecord, "state" | "percent" | "progress" | "stalled" | "kbId" | "errorCode" | "errorPhase" | "boundAgentIds" | "ctx" | "totalBytes" | "fileCount">>;

export class KbCreateStore {
  private constructor(private readonly db: Database) {}

  static open(path: string): KbCreateStore {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
    const db = new Database(path, { create: true });
    configureSqliteJournalMode(db, { path, synchronous: "NORMAL" });
    db.exec(SCHEMA);
    try { chmodSync(path, 0o600); } catch { /* best effort */ }
    return new KbCreateStore(db);
  }

  close(): void { this.db.close(); }

  createJob(input: { jobId: string; accountId: string; name: string; sourceKind: "upload" | "dingtalk"; sourceSpec: unknown; agentIds: string[];
    state: JobState; totalBytes: number; fileCount: number; ctx: JobCtx; now: number; kbId?: string | null }): JobRecord {
    this.db.query(`INSERT INTO kb_create_jobs (job_id, account_id, name, source_kind, source_spec, agent_ids, state, progress, total_bytes, file_count, ctx, kb_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.jobId, input.accountId, input.name, input.sourceKind, json(input.sourceSpec), json(input.agentIds),
      input.state, json(emptyProgress()), input.totalBytes, input.fileCount, json(input.ctx), input.kbId ?? null, input.now, input.now);
    return this.job(input.accountId, input.jobId)!;
  }

  job(accountId: string, jobId: string): JobRecord | null {
    const row = this.db.query("SELECT * FROM kb_create_jobs WHERE account_id = ? AND job_id = ?").get(accountId, jobId) as Row | null;
    return row === null ? null : jobOf(row);
  }

  /** Worker-only lookup by id: the worker owns every account's jobs. */
  jobById(jobId: string): JobRecord | null {
    const row = this.db.query("SELECT * FROM kb_create_jobs WHERE job_id = ?").get(jobId) as Row | null;
    return row === null ? null : jobOf(row);
  }

  list(accountId: string, limit = 50): JobRecord[] {
    return (this.db.query("SELECT * FROM kb_create_jobs WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(accountId, limit) as Row[]).map(jobOf);
  }

  jobsForKb(accountId: string, kbId: string): JobRecord[] {
    return (this.db.query("SELECT * FROM kb_create_jobs WHERE account_id = ? AND kb_id = ? ORDER BY created_at, rowid").all(accountId, kbId) as Row[]).map(jobOf);
  }

  /** Jobs in any non-terminal state except awaiting_upload (they hold the account's single slot). */
  activeForAccount(accountId: string): JobRecord[] {
    const marks = RUNNING_STATES.map(() => "?").join(",");
    return (this.db.query(`SELECT * FROM kb_create_jobs WHERE account_id = ? AND state IN (${marks})`).all(accountId, ...RUNNING_STATES) as Row[]).map(jobOf);
  }

  inStates(states: readonly JobState[]): JobRecord[] {
    const marks = states.map(() => "?").join(",");
    return (this.db.query(`SELECT * FROM kb_create_jobs WHERE state IN (${marks}) ORDER BY created_at, rowid`).all(...states) as Row[]).map(jobOf);
  }

  update(jobId: string, patch: JobPatch, now: number, finished = false): void {
    const sets: string[] = ["updated_at = ?"];
    const values: Array<string | number | null> = [now];
    const add = (column: string, value: string | number | null) => { sets.push(`${column} = ?`); values.push(value); };
    if (patch.state !== undefined) add("state", patch.state);
    if (patch.percent !== undefined) add("percent", patch.percent);
    if (patch.progress !== undefined) add("progress", json(patch.progress));
    if (patch.stalled !== undefined) add("stalled", patch.stalled ? 1 : 0);
    if (patch.kbId !== undefined) add("kb_id", patch.kbId);
    if (patch.errorCode !== undefined) add("error_code", patch.errorCode);
    if (patch.errorPhase !== undefined) add("error_phase", patch.errorPhase);
    if (patch.boundAgentIds !== undefined) add("bound_agent_ids", json(patch.boundAgentIds));
    if (patch.ctx !== undefined) add("ctx", json(patch.ctx));
    if (patch.totalBytes !== undefined) add("total_bytes", patch.totalBytes);
    if (patch.fileCount !== undefined) add("file_count", patch.fileCount);
    if (finished) add("finished_at", now);
    this.db.query(`UPDATE kb_create_jobs SET ${sets.join(", ")} WHERE job_id = ?`).run(...values, jobId);
  }

  addFiles(jobId: string, accountId: string, files: Array<{ fileId: string; relPath: string; size: number; received?: number }>): void {
    const insert = this.db.query("INSERT OR REPLACE INTO kb_create_files (job_id, account_id, file_id, rel_path, size, received) VALUES (?, ?, ?, ?, ?, ?)");
    this.db.transaction(() => { for (const file of files) insert.run(jobId, accountId, file.fileId, file.relPath, file.size, file.received ?? 0); })();
  }

  files(jobId: string): FileRecord[] {
    return (this.db.query("SELECT * FROM kb_create_files WHERE job_id = ? ORDER BY rel_path").all(jobId) as Row[])
      .map(row => ({ jobId: row.job_id as string, fileId: row.file_id as string, relPath: row.rel_path as string, size: row.size as number, received: row.received as number }));
  }

  file(accountId: string, jobId: string, fileId: string): FileRecord | null {
    const row = this.db.query("SELECT * FROM kb_create_files WHERE account_id = ? AND job_id = ? AND file_id = ?").get(accountId, jobId, fileId) as Row | null;
    return row === null ? null : { jobId, fileId, relPath: row.rel_path as string, size: row.size as number, received: row.received as number };
  }

  setReceived(jobId: string, fileId: string, received: number): void {
    this.db.query("UPDATE kb_create_files SET received = ? WHERE job_id = ? AND file_id = ?").run(received, jobId, fileId);
  }

  incomplete(jobId: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM kb_create_files WHERE job_id = ? AND received < size").get(jobId) as { n: number }).n;
  }

  /** Source manifest rows. Before the KB exists they carry kb_id `pending:<jobId>` and are rebound by {@link bindSourcesToKb}. */
  upsertSources(rows: DingTalkSourceRow[]): void {
    const upsert = this.db.query(`INSERT INTO kb_dingtalk_sources (kb_id, node_id, account_id, url, root_node_id, rel_path, title, node_type, remote_modified_at, remote_version,
      content_sha256, size_bytes, fetched_at, document_id, version_id, job_id, state, skip_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (kb_id, node_id) DO UPDATE SET url = excluded.url, root_node_id = excluded.root_node_id, rel_path = excluded.rel_path, title = excluded.title,
        node_type = excluded.node_type, remote_modified_at = excluded.remote_modified_at, remote_version = excluded.remote_version, content_sha256 = excluded.content_sha256,
        size_bytes = excluded.size_bytes, fetched_at = excluded.fetched_at, document_id = excluded.document_id, version_id = excluded.version_id,
        job_id = excluded.job_id, state = excluded.state, skip_reason = excluded.skip_reason`);
    this.db.transaction(() => {
      for (const r of rows) {
        upsert.run(r.kbId, r.nodeId, r.accountId, r.url, r.rootNodeId, r.relPath, r.title, r.nodeType, r.remoteModifiedAt, r.remoteVersion, r.contentSha256,
          r.sizeBytes, r.fetchedAt, r.documentId, r.versionId, r.jobId, r.state, r.skipReason);
      }
    })();
  }

  clearPendingSources(accountId: string, jobId: string): void {
    this.db.query("DELETE FROM kb_dingtalk_sources WHERE account_id = ? AND job_id = ? AND kb_id = ?").run(accountId, jobId, `pending:${jobId}`);
  }

  bindSourcesToKb(accountId: string, jobId: string, kbId: string): void {
    this.db.query("UPDATE kb_dingtalk_sources SET kb_id = ? WHERE account_id = ? AND job_id = ? AND kb_id = ?").run(kbId, accountId, jobId, `pending:${jobId}`);
  }

  /** Fills document_id/version_id from an import receipt, matching the ZIP archive path against rel_path. */
  backfillReceipt(accountId: string, kbId: string, jobId: string, documents: Array<{ archivePath: string | null; documentId: string; versionId: string }>): number {
    const update = this.db.query(`UPDATE kb_dingtalk_sources SET document_id = ?, version_id = ? WHERE account_id = ? AND kb_id = ? AND job_id = ? AND rel_path = ? AND state = 'active'`);
    let matched = 0;
    this.db.transaction(() => {
      for (const doc of documents) {
        if (doc.archivePath === null) continue;
        matched += update.run(doc.documentId, doc.versionId, accountId, kbId, jobId, doc.archivePath).changes;
      }
    })();
    return matched;
  }

  invalidateSource(accountId: string, kbId: string, documentId: string): void {
    this.db.query("UPDATE kb_dingtalk_sources SET state = 'revoked' WHERE account_id = ? AND kb_id = ? AND document_id = ? AND state = 'active'").run(accountId, kbId, documentId);
  }

  sources(accountId: string, kbId: string): DingTalkSourceRow[] {
    return (this.db.query("SELECT * FROM kb_dingtalk_sources WHERE account_id = ? AND kb_id = ? ORDER BY rel_path").all(accountId, kbId) as Row[]).map(row => ({
      kbId: row.kb_id as string, nodeId: row.node_id as string, url: row.url as string, rootNodeId: (row.root_node_id as string | null) ?? null, relPath: row.rel_path as string,
      title: row.title as string, nodeType: row.node_type as string, remoteModifiedAt: (row.remote_modified_at as string | null) ?? null,
      remoteVersion: (row.remote_version as string | null) ?? null, contentSha256: (row.content_sha256 as string | null) ?? null, sizeBytes: row.size_bytes as number,
      fetchedAt: row.fetched_at as number, documentId: (row.document_id as string | null) ?? null, versionId: (row.version_id as string | null) ?? null,
      jobId: row.job_id as string, state: row.state as DingTalkSourceRow["state"], skipReason: (row.skip_reason as string | null) ?? null, accountId: row.account_id as string,
    }));
  }
}
