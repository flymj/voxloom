import { existsSync, statfsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { ManagedClient, type ManagedClientOptions } from "./managed-client.ts";
import { JobFailure, Orchestrator, type DingTalkCollector, type DtPreview } from "./orchestrator.ts";
import { toJobView, type JobView } from "./progress.ts";
import { classifyFile, createJobSpool, jobSpoolDir, LIMITS, normalizeRelPath, removeTree, writeSpoolChunk } from "./spool.ts";
import { KbCreateStore, type JobCtx, type JobRecord } from "./store.ts";
import { KbCreateWorker } from "./worker.ts";

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}) { super(code); }
}
const bad = (code = "invalid_request", extra: Record<string, unknown> = {}, status = 400) => new ApiError(status, code, extra);

export interface KbCreateOptions {
  dataRoot: string;
  /** Trusted host callback, after the managed API has established this account owns the KB. */
  setDiscoverable?: (accountId: string, kbId: string) => void | Promise<void>;
  collector?: DingTalkCollector | null;
  managed?: ManagedClientOptions;
  client?: (accountId: string) => ManagedClient;
  /** Free bytes on the partition holding `path` (tests inject). */
  freeBytes?: (path: string) => number;
  now?: () => number;
  pollMs?: number;
  stallMs?: number;
  tickMs?: number;
  globalLimit?: number;
}

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function parseLinks(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 50) throw bad();
  for (const link of raw) {
    if (typeof link !== "string" || link.length > 2048 || !/^https:\/\/[^\s]+$/u.test(link.trim())) throw bad();
  }
  return raw.map(link => (link as string).trim());
}

/** Account-scoped operations behind the HTTP surface. The database, worker and orchestrator open lazily (or at start when jobs exist). */
export class KbCreateService {
  private parts: { store: KbCreateStore; worker: KbCreateWorker; orchestrator: Orchestrator } | null = null;
  private closed = false;

  constructor(private readonly options: KbCreateOptions) {}

  private get dbPath(): string { return join(this.options.dataRoot, "knowledge-imports", "jobs.sqlite"); }
  private now(): number { return (this.options.now ?? Date.now)(); }
  hasCollector(): boolean { return this.options.collector != null; }

  private ensure() {
    if (this.closed) throw new ApiError(503, "unavailable");
    if (this.parts === null) {
      const store = KbCreateStore.open(this.dbPath);
      const orchestrator = new Orchestrator({
        store, dataRoot: this.options.dataRoot, collector: this.options.collector ?? null, now: this.options.now,
        setDiscoverable: this.options.setDiscoverable,
        client: this.options.client ?? (accountId => new ManagedClient(accountId, this.options.managed)),
        ...(this.options.pollMs === undefined ? {} : { pollMs: this.options.pollMs }),
        ...(this.options.stallMs === undefined ? {} : { stallMs: this.options.stallMs }),
      });
      const worker = new KbCreateWorker({
        store, orchestrator, dataRoot: this.options.dataRoot, now: this.options.now,
        ...(this.options.tickMs === undefined ? {} : { tickMs: this.options.tickMs }),
        ...(this.options.globalLimit === undefined ? {} : { globalLimit: this.options.globalLimit }),
      });
      this.parts = { store, worker, orchestrator };
      worker.start();
    }
    return this.parts;
  }

  /** Root start: resumes non-terminal jobs left by a previous process, without creating anything on a fresh install. */
  start(): void { if (existsSync(this.dbPath)) this.ensure(); }

  async stop(): Promise<void> {
    this.closed = true;
    const parts = this.parts;
    this.parts = null;
    if (parts === null) return;
    await parts.worker.stop();
    parts.store.close();
  }

  /** Test hook. */
  async idle(): Promise<void> { await this.parts?.worker.idle(); }
  get internals() { return this.ensure(); }

  private view(job: JobRecord, store: KbCreateStore): JobView {
    return toJobView(job, job.state === "awaiting_upload" ? store.files(job.jobId) : undefined);
  }

  private job(accountId: string, jobId: string): { job: JobRecord; parts: ReturnType<KbCreateService["ensure"]> } {
    if (!ID.test(jobId)) throw new ApiError(404, "not_found");
    const parts = this.ensure();
    const job = parts.store.job(accountId, jobId);
    if (job === null) throw new ApiError(404, "not_found");
    return { job, parts };
  }

  private assertFree(accountId: string, jobId: string, declared: number | null): void {
    const spool = createJobSpool(this.options.dataRoot, accountId, jobId);
    let free: number;
    try { free = (this.options.freeBytes ?? (path => { const stat = statfsSync(path); return Number(stat.bavail) * Number(stat.bsize); }))(spool); }
    catch { free = 0; }
    const needed = declared === null ? LIMITS.diskMargin : 2 * declared + LIMITS.diskMargin;
    if (free < needed) { removeTree(spool); throw new ApiError(507, "insufficient_disk"); }
  }

  create(accountId: string, body: unknown): JobView {
    if (!isObject(body)) throw bad();
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 100 || !/[\p{L}\p{N}]/u.test(name)) throw bad();
    let agentIds: string[] = [];
    if (body.agentIds !== undefined) {
      if (!Array.isArray(body.agentIds) || body.agentIds.length > 50 || body.agentIds.some(id => typeof id !== "string" || id.length < 1 || id.length > 128)) throw bad();
      agentIds = [...new Set(body.agentIds as string[])];
    }
    const source = body.source;
    if (!isObject(source)) throw bad();
    // Append mode: an existing knowledge base receives these documents instead of a freshly created one.
    const target = body.targetKbId;
    if (target !== undefined && (typeof target !== "string" || !/^kb_[0-9a-f]{32}$/u.test(target))) throw bad();
    if (body.discoverable !== undefined && (typeof body.discoverable !== "boolean" || target !== undefined)) throw bad();
    const parts = this.ensure();
    const jobId = randomUUID();
    const t = this.now();
    const ctx: JobCtx = { kbCommand: randomUUID(), buildCommand: randomUUID(), batches: [], included: 0, omitted: [], skipped: [], ...(target === undefined ? {} : { targetKbId: target }) };
    if (body.discoverable === true) ctx.discoverable = true;

    if (source.kind === "dingtalk") {
      const links = parseLinks(source.links);
      const exclude = source.excludeNodeIds === undefined ? [] : source.excludeNodeIds;
      if (!Array.isArray(exclude) || exclude.length > 5000 || exclude.some(id => typeof id !== "string" || id.length > 256)) throw bad();
      this.guardActive(parts.store, accountId, null);
      this.assertFree(accountId, jobId, null);
      const job = parts.store.createJob({ jobId, accountId, name, sourceKind: "dingtalk", sourceSpec: { links, excludeNodeIds: exclude }, agentIds, state: "queued", totalBytes: 0, fileCount: 0, ctx, now: t, kbId: target ?? null });
      parts.worker.notify();
      return this.view(job, parts.store);
    }
    if (source.kind !== "upload" || !Array.isArray(source.files) || source.files.length < 1 || source.files.length > 20000) throw bad();
    const entries: Array<{ relPath: string; size: number }> = [];
    let total = 0;
    let oversize = false;
    const seen = new Set<string>();
    const unsupported: Array<{ relPath: string; reason: string }> = [];
    for (const file of source.files) {
      if (!isObject(file) || typeof file.relPath !== "string" || !Number.isSafeInteger(file.size) || (file.size as number) < 0) throw bad();
      const problem = classifyFile(file.relPath);
      if (problem === "invalid_path") throw bad();
      if (problem !== null) { unsupported.push({ relPath: file.relPath, reason: problem }); continue; }
      const normal = normalizeRelPath(file.relPath);
      if (!normal.ok) throw bad();
      if (seen.has(normal.path.toLowerCase())) throw bad();
      seen.add(normal.path.toLowerCase());
      if ((file.size as number) > LIMITS.fileBytes) oversize = true;
      total += file.size as number;
      entries.push({ relPath: normal.path, size: file.size as number });
    }
    if (oversize || total > LIMITS.jobBytes || source.files.length > LIMITS.jobFiles) {
      throw new ApiError(413, "limit_exceeded", { limits: { totalBytes: LIMITS.jobBytes, files: LIMITS.jobFiles, fileBytes: LIMITS.fileBytes } });
    }
    if (unsupported.length > 0) throw new ApiError(422, "unsupported_type", { details: unsupported.slice(0, 200) });
    if (entries.length === 0) throw bad();
    this.guardActive(parts.store, accountId, null);
    this.assertFree(accountId, jobId, total);
    const files = entries.map(entry => ({ ...entry, fileId: randomUUID() }));
    const spool = jobSpoolDir(this.options.dataRoot, accountId, jobId);
    try {
      for (const file of files) if (file.size === 0) writeSpoolChunk(spool, file.relPath, 0, new Uint8Array());
      const job = parts.store.createJob({ jobId, accountId, name, sourceKind: "upload", sourceSpec: { kind: "upload" }, agentIds, state: "awaiting_upload", totalBytes: total, fileCount: files.length, ctx, now: t, kbId: target ?? null });
      parts.store.addFiles(jobId, accountId, files.map(file => ({ ...file, received: 0 })));
      return this.view(job, parts.store);
    } catch (error) { removeTree(spool); throw error; }
  }

  private guardActive(store: KbCreateStore, accountId: string, except: string | null): void {
    if (store.activeForAccount(accountId).some(job => job.jobId !== except)) throw new ApiError(409, "job_active");
  }

  uploadChunk(accountId: string, jobId: string, fileId: string, offset: number, bytes: Uint8Array, sha256: string): { fileId: string; received: number } {
    const { job, parts } = this.job(accountId, jobId);
    if (job.state !== "awaiting_upload") throw new ApiError(409, "invalid_state");
    if (!ID.test(fileId)) throw new ApiError(404, "not_found");
    const file = parts.store.file(accountId, jobId, fileId);
    if (file === null) throw new ApiError(404, "not_found");
    if (bytes.length < 1 || bytes.length > LIMITS.chunkBytes) throw bad("invalid_request", {}, bytes.length === 0 ? 400 : 413);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw bad("chunk_digest_mismatch");
    if (offset !== file.received) throw new ApiError(409, "offset_mismatch", { received: file.received });
    if (offset + bytes.length > file.size) throw bad();
    writeSpoolChunk(jobSpoolDir(this.options.dataRoot, accountId, jobId), file.relPath, offset, bytes);
    parts.store.setReceived(jobId, fileId, offset + bytes.length);
    parts.store.update(jobId, {}, this.now());
    return { fileId, received: offset + bytes.length };
  }

  startJob(accountId: string, jobId: string): JobView {
    const { job, parts } = this.job(accountId, jobId);
    if (job.state !== "awaiting_upload") {
      if (job.state === "queued") return this.view(job, parts.store);
      throw new ApiError(409, "invalid_state");
    }
    if (parts.store.incomplete(jobId) > 0) throw new ApiError(409, "upload_incomplete");
    this.guardActive(parts.store, accountId, jobId);
    parts.store.update(jobId, { state: "queued" }, this.now());
    parts.worker.notify();
    return this.view(parts.store.job(accountId, jobId)!, parts.store);
  }

  get(accountId: string, jobId: string): JobView {
    const { job, parts } = this.job(accountId, jobId);
    return this.view(job, parts.store);
  }

  list(accountId: string): { jobs: JobView[] } {
    if (!existsSync(this.dbPath) && this.parts === null) return { jobs: [] };
    const parts = this.ensure();
    return { jobs: parts.store.list(accountId, 50).map(job => this.view(job, parts.store)) };
  }

  retry(accountId: string, jobId: string): JobView {
    const { job, parts } = this.job(accountId, jobId);
    if (job.state !== "failed" || job.ctx.discardRequested === true) throw new ApiError(409, "invalid_state");
    this.guardActive(parts.store, accountId, jobId);
    if (job.sourceKind === "dingtalk" && job.errorCode === "nothing_to_import" && job.ctx.plan === undefined && parts.store.files(jobId).length === 0) {
      delete job.ctx.collected;
      delete job.ctx.pendingSources;
      delete job.ctx.collectSkipped;
      job.ctx.skipped = [];
      job.progress.collect = [0, 0];
      parts.store.clearPendingSources(accountId, jobId);
    }
    parts.store.update(jobId, { state: "queued", errorCode: null, errorPhase: null, stalled: false, ctx: job.ctx, progress: job.progress }, this.now());
    parts.worker.notify();
    return this.view(parts.store.job(accountId, jobId)!, parts.store);
  }

  async cancel(accountId: string, jobId: string): Promise<JobView> {
    const { job, parts } = this.job(accountId, jobId);
    if (job.state === "succeeded" || job.state === "failed" || job.state === "cancelled") throw new ApiError(409, "invalid_state");
    await parts.worker.cancel(job);
    return this.view(parts.store.job(accountId, jobId)!, parts.store);
  }

  async discard(accountId: string, jobId: string): Promise<JobView> {
    const { job, parts } = this.job(accountId, jobId);
    if ((job.state !== "failed" && job.state !== "cancelled") || job.ctx.targetKbId !== undefined || job.kbId === null) throw new ApiError(409, "invalid_state");
    if (!job.ctx.discardRequested) parts.store.update(jobId, { ctx: { ...job.ctx, discardRequested: true } }, this.now(), true);
    try { await parts.orchestrator.discardStages(job); }
    catch (error) {
      if (error instanceof JobFailure) throw new ApiError(409, error.code);
      throw new ApiError(502, "knowloom_unavailable");
    }
    parts.store.update(jobId, { state: "cancelled", stalled: false }, this.now(), true);
    removeTree(jobSpoolDir(this.options.dataRoot, accountId, jobId));
    return this.view(parts.store.job(accountId, jobId)!, parts.store);
  }

  bind(accountId: string, jobId: string, body: unknown): JobView {
    const { job, parts } = this.job(accountId, jobId);
    if (!isObject(body) || typeof body.agentId !== "string") throw bad();
    if (job.state !== "succeeded") throw new ApiError(409, "invalid_state");
    if (!job.agentIds.includes(body.agentId)) throw bad();
    if (!job.boundAgentIds.includes(body.agentId)) parts.store.update(jobId, { boundAgentIds: [...job.boundAgentIds, body.agentId] }, this.now());
    return this.view(parts.store.job(accountId, jobId)!, parts.store);
  }

  async preview(accountId: string, body: unknown, signal: AbortSignal): Promise<DtPreview> {
    const collector = this.options.collector;
    if (collector === undefined || collector === null) throw new ApiError(503, "dingtalk_unavailable");
    if (!isObject(body)) throw bad();
    const links = parseLinks(body.links);
    const timeout = AbortSignal.timeout(180_000);
    try { return await collector.preview(accountId, links, AbortSignal.any([signal, timeout])); }
    catch (error) {
      if (error instanceof JobFailure && (error.code === "dws_login_required" || error.code === "dws_auth_expired")) throw new ApiError(409, error.code);
      throw new ApiError(502, "dingtalk_failed");
    }
  }
}
