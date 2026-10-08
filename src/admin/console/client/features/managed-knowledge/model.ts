import { ApiError } from "../../core/errors.ts";
import type { UploadView } from "./upload.ts";

export const PREFIX = "/knowledge/manage";
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const KB = /^kb_[0-9a-f]{32}$/u, JOB = /^job_[0-9a-f]{32}$/u, HASH = /^[0-9a-f]{64}$/u;
let sequence = 0;
/** Nonsecret idempotency key, not an authentication token; works on ordinary HTTP. */
export function commandId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto?.getRandomValues === "function") crypto.getRandomValues(bytes);
  else {
    let seed = Date.now() + ++sequence;
    for (let i = 0; i < bytes.length; i++) { bytes[i] = (Math.random() * 256) ^ (seed % 256); seed = Math.floor(seed / 256); }
  }
  bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
  const s = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
export interface KBView { kb_id: string; name: string; recipe: "minimal_fts"; created_at: string; revision: number; eligibility_generation: number }
export interface Version { version_id: string; document_id: string; source_id: string; revision: number; created_at: string; filename: string; mime_type: string; original_url: string | null; sha256: string; size_bytes: number }
export interface DocumentView { document_id: string; version: Version; source_ids: string[]; eligible: boolean; revoked: boolean }
export type StageState = "open" | "sealed" | "importing" | "imported" | "failed" | "aborted";
export interface Entry { entry_id: string; upload_id: string; archive_path: string | null; filename: string; outcome: "accepted" | "unsupported" | "directory"; reason: string | null; size_bytes: number; sha256: string | null; mime_type: string | null }
export interface ImportRecovery { command_id: string; expected_revision: number }
export interface Stage { stage_id: string; kb_id: string; state: StageState; uploads: UploadView[]; entries: Entry[]; omissions_digest: string | null; import_recovery: ImportRecovery | null | undefined; import_receipt: ImportReceipt | null | undefined }
export interface StageSummary { stage_id: string; kb_id: string; state: StageState; upload_count: number; entry_count: number; omissions_digest: string | null }
export interface Imported { entry_id: string; upload_id: string; archive_path: string | null; filename: string; document_id: string; version_id: string; source_id: string }
export interface ImportReceipt { stage_id: string; kb_id: string; command_id: string; commit_command_id: string; revision: number; eligibility_generation: number; documents: Imported[]; omissions_digest: string | null }
export interface Omission { document_id: string; version_id: string; filename: string; reason: string }
export interface Candidate { schema_version: 1; owner_id: string; kb_id: string; candidate_id: string; command_id: string; input_revision: number; eligibility_generation: number; input_manifest_hash: string; build_id: string | null; release_manifest_checksum: string | null; status: "ready" | "unusable" | "failed" | "cancelled"; document_ids: string[]; omissions: Omission[]; omissions_digest: string | null }
export interface Review { candidate: Candidate; omissions: Omission[]; omissions_digest: string | null; stale: boolean }
export interface Publication { kb_id: string; publication_revision: number; candidate_id: string | null; build_id: string | null; activated_candidate_ids: string[] }
export interface BuildRequest { schema_version: string; command_id: string; input_revision: number; eligibility_generation: number }
export type JobState = "queued" | "running" | "cancelling" | "succeeded" | "failed" | "cancelled" | "interrupted";
export interface Job { job_id: string; kb_id: string; kind: "buildup"; state: JobState; request: { managedBuild: BuildRequest }; stage: string; progress_current: number; progress_total: number; created_at: string; updated_at: string; started_at: string | null; finished_at: string | null; retry_of: string | null; result_build_id: string | null; cancel_requested: boolean; error_code: string | null; error_message: string | null }
export interface JobEvent { event_id: number; job_id: string; kind: string; stage: string; message: string; progress_current: number; progress_total: number; created_at: string }
export interface Agent { agentId: string; displayName: string; revision: number; kind: "local" | "qca" | "a2a"; enabled: boolean; knowloomKbs: string[] }
export const activeJob = (job: Job) => ["queued", "running", "cancelling"].includes(job.state);
export const canActivate = (review: Review, publication: Publication, kb: KBView) => !review.stale && review.candidate.status === "ready" && !!review.candidate.build_id && !!review.candidate.release_manifest_checksum && review.candidate.document_ids.length > 0 && review.candidate.input_revision === kb.revision && review.candidate.eligibility_generation === kb.eligibility_generation && publication.kb_id === kb.kb_id;
export const invalid = () => new ApiError(502, "invalid_response", "服务返回格式异常，状态未知；请重新检查。");
function assert(value: unknown): asserts value { if (!value) throw invalid(); }
function object(value: unknown): Record<string, unknown> { assert(value && typeof value === "object" && !Array.isArray(value)); return value as Record<string, unknown>; }
function text(v: unknown): v is string { return typeof v === "string" && v.length <= 8192; }
function id(v: unknown, pattern = UUID): v is string { return typeof v === "string" && pattern.test(v); }
function count(v: unknown): v is number { return Number.isSafeInteger(v) && Number(v) >= 0; }
function nullable(v: unknown, check: (v: unknown) => boolean): boolean { return v === null || check(v); }
function list<T>(value: unknown, parse: (item: unknown) => T): T[] { assert(Array.isArray(value)); return value.map(parse); }
function ids(value: unknown): string[] { return list(value, v => { assert(id(v)); return v; }); }
function unique<T>(rows: T[], key: (row: T) => string): T[] { assert(new Set(rows.map(key)).size === rows.length); return rows; }
const states = ["open", "sealed", "importing", "imported", "failed", "aborted"];
export function parseCapabilities(raw: unknown): Set<string> { const r = object(raw); assert(r.schema_version === "knowloom.managed-capabilities.v1"); return new Set(list(r.features, v => { assert(text(v)); return v; })); }
export function parseKB(raw: unknown, expected?: string): KBView { const r = object(raw); assert(id(r.kb_id, KB) && (!expected || r.kb_id === expected) && text(r.name) && r.recipe === "minimal_fts" && text(r.created_at) && count(r.revision) && count(r.eligibility_generation) && r.eligibility_generation <= r.revision); return r as unknown as KBView; }
export function parseKBs(raw: unknown): KBView[] { return unique(list(object(raw).kbs, r => parseKB(r)), r => r.kb_id); }
export function parseVersion(raw: unknown, doc?: string): Version { const r = object(raw); assert(id(r.version_id) && id(r.document_id) && (!doc || r.document_id === doc) && id(r.source_id) && count(r.revision) && text(r.created_at) && text(r.filename) && text(r.mime_type) && nullable(r.original_url, text) && id(r.sha256, HASH) && count(r.size_bytes) && r.size_bytes <= 16 * 1024 * 1024); return r as unknown as Version; }
export function parseDocument(raw: unknown, expected?: string): DocumentView { const r = object(raw); assert(id(r.document_id) && (!expected || r.document_id === expected) && typeof r.eligible === "boolean" && typeof r.revoked === "boolean"); return { document_id: r.document_id, version: parseVersion(r.version, r.document_id), source_ids: ids(r.source_ids), eligible: r.eligible, revoked: r.revoked }; }
export function parseDocuments(raw: unknown): DocumentView[] { return unique(list(object(raw).documents, r => parseDocument(r)), r => r.document_id); }
export function parseHistory(raw: unknown, doc: string): Version[] { return unique(list(object(raw).versions, r => parseVersion(r, doc)), r => r.version_id); }
function parseUpload(raw: unknown): UploadView { const r = object(raw); assert(id(r.upload_id) && id(r.command_id) && text(r.filename) && id(r.sha256, HASH) && count(r.offset) && count(r.size_bytes) && r.offset <= r.size_bytes && r.size_bytes <= 16 * 1024 * 1024); return r as unknown as UploadView; }
function parseEntry(raw: unknown): Entry { const r = object(raw); assert(id(r.entry_id) && id(r.upload_id) && nullable(r.archive_path, text) && text(r.filename) && ["accepted", "unsupported", "directory"].includes(String(r.outcome)) && nullable(r.reason, text) && count(r.size_bytes) && nullable(r.sha256, v => id(v, HASH)) && nullable(r.mime_type, text)); return r as unknown as Entry; }
export function parseStage(raw: unknown, kb: string, stage?: string): Stage {
  const r = object(raw);
  assert(id(r.stage_id) && (!stage || r.stage_id === stage) && r.kb_id === kb && states.includes(String(r.state)) && nullable(r.omissions_digest, v => id(v, HASH)));
  const uploads = unique(list(r.uploads, parseUpload), r => r.command_id), entries = unique(list(r.entries, parseEntry), r => r.entry_id);
  assert(uploads.length <= 256 && entries.length <= 256);
  // Missing fields identify an older service, NOT an unreserved import. Retain
  // undefined so the UI can explain the capability gap without fabricating IDs.
  const supported = Object.hasOwn(r, "import_recovery");
  assert(supported === Object.hasOwn(r, "import_receipt"));
  let recovery: ImportRecovery | null | undefined, receipt: ImportReceipt | null | undefined;
  if (supported) {
    recovery = null; receipt = null;
    if (r.import_recovery !== null) {
      const value = object(r.import_recovery);
      assert(Object.keys(value).length === 2 && id(value.command_id) && count(value.expected_revision) && r.state !== "open");
      recovery = { command_id: value.command_id, expected_revision: value.expected_revision };
    }
    assert(!["importing", "imported"].includes(String(r.state)) || recovery !== null);
    if (r.import_receipt !== null) {
      assert(recovery !== null);
      receipt = parseImport(r.import_receipt, kb, r.stage_id, recovery.command_id);
      validateStageReceipt(receipt, { stage_id: r.stage_id, kb_id: kb, entries, omissions_digest: r.omissions_digest as string | null }, recovery);
    }
  }
  return { ...r, uploads, entries, import_recovery: recovery, import_receipt: receipt } as unknown as Stage;
}
export function validateStageReceipt(receipt: ImportReceipt, stage: Pick<Stage, "stage_id" | "kb_id" | "entries" | "omissions_digest">, recovery: ImportRecovery): ImportReceipt {
  const accepted = stage.entries.filter(e => e.outcome === "accepted");
  assert(receipt.stage_id === stage.stage_id && receipt.kb_id === stage.kb_id && receipt.command_id === recovery.command_id && receipt.revision > recovery.expected_revision && receipt.omissions_digest === stage.omissions_digest);
  assert(accepted.length > 0 && receipt.documents.length === accepted.length && receipt.documents.every(d => accepted.some(e => e.entry_id === d.entry_id && e.upload_id === d.upload_id && e.filename === d.filename && e.archive_path === d.archive_path)));
  unique(receipt.documents, d => d.entry_id); unique(receipt.documents, d => d.document_id); unique(receipt.documents, d => d.version_id);
  return receipt;
}
export function parseStages(raw: unknown, kb: string): { stages: StageSummary[]; next_cursor: string | null } { const r = object(raw); assert(nullable(r.next_cursor, text)); const stages = list(r.stages, v => { const s = object(v); assert(id(s.stage_id) && s.kb_id === kb && states.includes(String(s.state)) && count(s.upload_count) && count(s.entry_count) && nullable(s.omissions_digest, v => id(v, HASH))); return s as unknown as StageSummary; }); return { stages: unique(stages, s => s.stage_id), next_cursor: r.next_cursor as string | null }; }
export function parseImport(raw: unknown, kb: string, stage: string, command: string): ImportReceipt { const r = object(raw); assert(r.kb_id === kb && r.stage_id === stage && r.command_id === command && id(r.commit_command_id) && count(r.revision) && count(r.eligibility_generation) && nullable(r.omissions_digest, v => id(v, HASH))); const documents = list(r.documents, v => { const d = object(v); assert(id(d.entry_id) && id(d.upload_id) && nullable(d.archive_path, text) && text(d.filename) && id(d.document_id) && id(d.version_id) && id(d.source_id)); return d as unknown as Imported; }); return { ...r, documents } as unknown as ImportReceipt; }
export function parseMutation(raw: unknown, kb: string, command: string): { revision: number; eligibility_generation: number } { const r = object(raw); assert(r.kb_id === kb && r.command_id === command && count(r.revision) && count(r.eligibility_generation)); ids(r.document_ids); ids(r.version_ids); ids(r.source_ids); return { revision: r.revision, eligibility_generation: r.eligibility_generation }; }
function omissions(raw: unknown): Omission[] { return list(raw, v => { const r = object(v); assert(id(r.document_id) && id(r.version_id) && text(r.filename) && text(r.reason)); return r as unknown as Omission; }); }
export function parseCandidate(raw: unknown, kb: string): Candidate { const r = object(raw); assert(r.schema_version === 1 && id(r.owner_id) && r.kb_id === kb && id(r.candidate_id) && id(r.command_id) && count(r.input_revision) && count(r.eligibility_generation) && id(r.input_manifest_hash, HASH) && nullable(r.build_id, text) && nullable(r.release_manifest_checksum, v => id(v, HASH)) && ["ready", "unusable", "failed", "cancelled"].includes(String(r.status)) && nullable(r.omissions_digest, v => id(v, HASH))); return { ...r, document_ids: ids(r.document_ids), omissions: omissions(r.omissions) } as unknown as Candidate; }
export function parseCandidates(raw: unknown, kb: string): Candidate[] { return unique(list(object(raw).candidates, r => parseCandidate(r, kb)), r => r.candidate_id); }
export function parseReview(raw: unknown, kb: string, candidate: string): Review { const r = object(raw), c = parseCandidate(r.candidate, kb), o = omissions(r.omissions); assert(c.candidate_id === candidate && typeof r.stale === "boolean" && nullable(r.omissions_digest, v => id(v, HASH))); assert((o.length === 0) === (r.omissions_digest === null) && r.omissions_digest === c.omissions_digest && JSON.stringify(o) === JSON.stringify(c.omissions)); return { candidate: c, omissions: o, omissions_digest: r.omissions_digest as string | null, stale: r.stale }; }
export function parsePublication(raw: unknown, kb: string): Publication { const r = object(raw); assert(r.kb_id === kb && count(r.publication_revision) && nullable(r.candidate_id, id) && nullable(r.build_id, text)); return { ...r, activated_candidate_ids: ids(r.activated_candidate_ids) } as unknown as Publication; }
export function parseJob(raw: unknown, kb: string, expected?: string): Job { const r = object(raw), request = object(r.request), b = object(request.managedBuild); assert(id(r.job_id, JOB) && (!expected || expected === r.job_id) && r.kb_id === kb && r.kind === "buildup" && ["queued", "running", "cancelling", "succeeded", "failed", "cancelled", "interrupted"].includes(String(r.state)) && text(r.stage) && count(r.progress_current) && count(r.progress_total) && text(r.created_at) && text(r.updated_at) && nullable(r.started_at, text) && nullable(r.finished_at, text) && nullable(r.retry_of, v => id(v, JOB)) && nullable(r.result_build_id, text) && typeof r.cancel_requested === "boolean" && nullable(r.error_code, text) && nullable(r.error_message, text)); assert(request.recipe === "minimal_fts" && Array.isArray(request.sources) && request.sources.length === 0 && request.force === false && request.replace_existing === false && b.schema_version === "knowloom.managed-build.v1" && id(b.command_id) && count(b.input_revision) && count(b.eligibility_generation)); return r as unknown as Job; }
export function parseJobResult(raw: unknown, kb: string, expected?: string): Job { return parseJob(object(raw).job, kb, expected); }
export function parseJobs(raw: unknown, kb: string): { jobs: Job[]; has_more: boolean } { const r = object(raw); assert(typeof r.has_more === "boolean"); return { jobs: unique(list(r.jobs, v => parseJob(v, kb)), j => j.job_id), has_more: r.has_more }; }
export function parseEvents(raw: unknown, job: string, after: number): { events: JobEvent[]; next_cursor: number; has_more: boolean } { const r = object(raw); assert(count(r.next_cursor) && r.next_cursor >= after && typeof r.has_more === "boolean"); const events = list(r.events, v => { const e = object(v); assert(count(e.event_id) && e.event_id > after && e.job_id === job && text(e.kind) && text(e.stage) && text(e.message) && count(e.progress_current) && count(e.progress_total) && text(e.created_at)); return e as unknown as JobEvent; }); assert(events.length <= 100 && events.every((e, i) => e.event_id <= Number(r.next_cursor) && (!i || e.event_id > events[i - 1]!.event_id))); return { events, next_cursor: r.next_cursor, has_more: r.has_more }; }
export function parseAgent(raw: unknown): Agent { const r = object(raw); assert(text(r.agentId) && r.agentId.length > 0 && text(r.displayName) && count(r.revision) && r.revision > 0 && ["local", "qca", "a2a"].includes(String(r.kind)) && typeof r.enabled === "boolean"); const knowloomKbs = list(r.knowloomKbs, v => { assert(text(v) && v.length > 0 && v.length <= 512); return v; }); assert(knowloomKbs.length <= 16 && new Set(knowloomKbs).size === knowloomKbs.length); return { agentId: r.agentId, displayName: r.displayName, revision: r.revision, kind: r.kind as Agent["kind"], enabled: r.enabled, knowloomKbs }; }
export function parseAgents(raw: unknown): Agent[] { return unique(list(raw, parseAgent), a => a.agentId); }
export function queryable(raw: unknown, kb: string): boolean { const r = object(raw); assert(Array.isArray(r.kbs)); return r.kbs.some(v => { const k = object(v); return k.kbId === kb && k.queryable === true; }); }
export function safeOriginalURL(value: string | null): string | null { if (!value || /[\s\\?#]/u.test(value)) return null; try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) && !!u.hostname && !u.username && !u.password && !u.host.includes("%") ? u.href : null; } catch { return null; } }
export function validName(value: string): boolean { return !!value.trim() && !/[\\/\u0000-\u001f\u007f]/u.test(value) && ![".", ".."].includes(value) && new TextEncoder().encode(value).length <= 255; }
export function errorStatus(error: unknown): number { return error && typeof error === "object" && "status" in error ? Number(error.status) : 0; }
export function knownRejection(error: unknown): boolean { return [400, 401, 403, 404, 409, 413, 415, 422].includes(errorStatus(error)); }
