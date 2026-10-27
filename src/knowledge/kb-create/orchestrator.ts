import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { ManagedClient, ManagedError } from "./managed-client.ts";
import { materializeUpload, planBatches, type ZipFacts } from "./packer.ts";
import { computePercent } from "./progress.ts";
import { jobSpoolDir, removeSpoolFile, removeTree, spoolFilePath } from "./spool.ts";
import { readZipDirectory } from "./zip-writer.ts";
import { type BatchCtx, type DingTalkSourceRow, type JobCtx, type JobPatch, type JobRecord, type JobState, type KbCreateStore, type Omission } from "./store.ts";

const CHUNK = 64 * 1024;
const NODE_TYPES = ["doc", "folder", "space", "file", "other"] as const;
export type DtNodeType = typeof NODE_TYPES[number];
export interface DtNode { nodeId: string; title: string; type: DtNodeType; includable: boolean; skipReason?: "sheet" | "unsupported" | "no_permission" | "too_large"; children?: DtNode[] }
export interface DtPreview { roots: Array<{ link: string; ok: boolean; error?: string; node?: DtNode }>; totals: { docs: number; skipped: number } }

export interface CollectJob { jobId: string; accountId: string; name: string; links: string[]; excludeNodeIds: string[] }
export type SourceInput = Omit<DingTalkSourceRow, "kbId" | "accountId" | "jobId" | "documentId" | "versionId">;
export interface CollectResult { files: Array<{ relPath: string; size: number }>; skipped: Omission[]; sources: SourceInput[] }
/** Slice S4 implements this (DWS export). The orchestrator only needs files in the spool plus their manifest. */
export interface DingTalkCollector {
  /** Writes each exported document at `<spoolDir>/files/<relPath>` and returns the manifest. May throw JobFailure(code). */
  collect(job: CollectJob, spoolDir: string, onProgress: (done: number, total: number) => void, signal: AbortSignal): Promise<CollectResult>;
  preview(accountId: string, links: string[], signal: AbortSignal): Promise<DtPreview>;
}

/** A failure with a fixed machine code, safe to show. */
export class JobFailure extends Error {
  constructor(readonly code: string, readonly phase = "") { super(code); }
}

export interface OrchestratorDeps {
  store: KbCreateStore;
  dataRoot: string;
  client: (accountId: string) => ManagedClient;
  collector?: DingTalkCollector | null;
  now?: (() => number) | undefined;
  uuid?: (() => string) | undefined;
  /** KnowLoom job poll interval. */
  pollMs?: number | undefined;
  /** No KnowLoom event for this long: flag `stalled` (never cancels). */
  stallMs?: number | undefined;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new ManagedError("aborted"));
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(new ManagedError("aborted")); };
  signal.addEventListener("abort", onAbort, { once: true });
});

function omissionReason(reason: unknown): string {
  const text = typeof reason === "string" ? reason : "";
  if (text.startsWith("unsupported format")) return "unsupported_format";
  if (text.startsWith("hidden path")) return "hidden_path";
  if (text.startsWith("archive member exceeds")) return "too_large";
  if (text.startsWith("unreadable")) return "unreadable";
  if (text.startsWith("unsafe archive path")) return "unsafe_path";
  if (text.startsWith("archive link")) return "archive_link";
  if (text.startsWith("encrypted")) return "encrypted";
  return "omitted";
}

export class Orchestrator {
  constructor(private readonly deps: OrchestratorDeps) {}

  /** Drives one job to a terminal state (or until `signal` aborts). Safe to call again after a crash: every step is re-entrant. */
  async run(jobId: string, signal: AbortSignal): Promise<void> {
    const job = this.deps.store.jobById(jobId);
    if (job === null || job.state === "awaiting_upload" || job.state === "succeeded" || job.state === "failed" || job.state === "cancelled") return;
    const run = new Run(this.deps, job, signal);
    try {
      await run.execute();
    } catch (error) {
      if (signal.aborted) return;
      run.fail(error);
    }
  }

  /** Aborts nothing itself: the caller has already stopped `run`. Cancels KnowLoom's build job if one was submitted. */
  async finalizeCancel(job: JobRecord): Promise<void> {
    const store = this.deps.store;
    const current = store.jobById(job.jobId);
    if (current === null || current.state === "succeeded" || current.state === "failed" || current.state === "cancelled") return;
    const ctx = current.ctx;
    if (ctx.buildSubmitted && ctx.buildJobId !== undefined) {
      try { await this.deps.client(current.accountId).cancelJob(ctx.buildJobId); } catch { /* the job may already be over */ }
    }
    store.update(current.jobId, { state: "cancelled", stalled: false }, (this.deps.now ?? Date.now)(), true);
    removeTree(jobSpoolDir(this.deps.dataRoot, current.accountId, current.jobId));
  }
}

class Run {
  private phase = "";
  private lastWrite = 0;
  private readonly now: () => number;
  private readonly uuid: () => string;
  private readonly client: ManagedClient;

  constructor(private readonly deps: OrchestratorDeps, private job: JobRecord, private readonly signal: AbortSignal) {
    this.now = deps.now ?? Date.now;
    this.uuid = deps.uuid ?? randomUUID;
    this.client = deps.client(job.accountId);
  }

  private get ctx(): JobCtx { return this.job.ctx; }
  private get spoolDir(): string { return jobSpoolDir(this.deps.dataRoot, this.job.accountId, this.job.jobId); }

  /** Persists the context and any extra fields; percent only ever grows. */
  private save(patch: JobPatch = {}, force = true): void {
    const t = this.now();
    if (!force && t - this.lastWrite < 400) return;
    this.lastWrite = t;
    Object.assign(this.job, patch);
    this.job.percent = Math.max(this.job.percent, computePercent(this.job.sourceKind, this.job.progress));
    this.deps.store.update(this.job.jobId, { ...patch, ctx: this.ctx, progress: this.job.progress, percent: this.job.percent }, t);
  }

  private setState(state: JobState, phase: string): void {
    this.phase = phase;
    this.save({ state, errorCode: null, errorPhase: null });
  }

  fail(error: unknown): void {
    let code = "internal_error";
    let phase = this.phase;
    if (error instanceof JobFailure) { code = error.code; if (error.phase !== "") phase = error.phase; }
    else if (error instanceof ManagedError) code = error.code;
    this.job.state = "failed";
    this.deps.store.update(this.job.jobId, { state: "failed", errorCode: code, errorPhase: phase, ctx: this.ctx, progress: this.job.progress, stalled: false }, this.now(), true);
  }

  async execute(): Promise<void> {
    const ctx = this.ctx;
    if (ctx.buildSpent) {
      // The previous build ended without a usable candidate (outcome known): a retry needs a fresh command.
      ctx.buildCommand = this.uuid();
      delete ctx.buildJobId; delete ctx.buildSubmitted; delete ctx.buildSpent; delete ctx.candidateId; delete ctx.lastEventId; delete ctx.lastEventAt;
      this.job.progress.build = { stage: "queued", current: 0, total: 0 };
      this.save({ stalled: false });
    }
    if (this.job.sourceKind === "dingtalk" && ctx.collected !== true) await this.collect();
    if (ctx.plan === undefined) this.plan();
    await this.ensureKb();
    for (let index = 0; index < ctx.batches.length; index++) {
      if (!ctx.batches[index]!.cleaned) await this.batch(index);
    }
    await this.build();
    await this.publish();
    this.succeed();
  }

  // ---- collect (DingTalk) ----
  private async collect(): Promise<void> {
    this.setState("collecting", "collect");
    const collector = this.deps.collector;
    if (collector === undefined || collector === null) throw new JobFailure("dingtalk_unavailable", "collect");
    const spec = this.job.sourceSpec as { links: string[]; excludeNodeIds?: string[] };
    const result = await collector.collect(
      { jobId: this.job.jobId, accountId: this.job.accountId, name: this.job.name, links: spec.links, excludeNodeIds: spec.excludeNodeIds ?? [] },
      this.spoolDir, (done, total) => { this.job.progress.collect = [done, total]; this.save({}, false); }, this.signal,
    );
    const store = this.deps.store;
    store.addFiles(this.job.jobId, this.job.accountId, result.files.map(file => ({ fileId: this.uuid(), relPath: file.relPath, size: file.size, received: file.size })));
    const t = this.now();
    store.upsertSources(result.sources.map(source => ({ ...source, kbId: `pending:${this.job.jobId}`, accountId: this.job.accountId, jobId: this.job.jobId, documentId: null, versionId: null, fetchedAt: source.fetchedAt || t })));
    this.ctx.skipped.push(...result.skipped);
    this.ctx.collected = true;
    this.job.progress.collect = [result.files.length, result.files.length || 1];
    this.save({ totalBytes: result.files.reduce((sum, file) => sum + file.size, 0), fileCount: result.files.length });
  }

  // ---- plan: commands for every later step are generated once and persisted before anything is sent ----
  private plan(): void {
    const files = this.deps.store.files(this.job.jobId);
    const facts = (relPath: string): ZipFacts => {
      try {
        const entries = readZipDirectory(spoolFilePath(this.spoolDir, relPath));
        if (entries.some(entry => entry.method !== 0 && entry.method !== 8)) return "invalid";
        return { entries: entries.length, expanded: entries.reduce((sum, entry) => sum + entry.size, 0) };
      } catch { return "invalid"; }
    };
    // The bytes on disk are the truth (a collector's reported size, or a swept spool, must not skew the exact archive sizes).
    const sized = files.map(file => {
      try { const stat = lstatSync(spoolFilePath(this.spoolDir, file.relPath)); if (!stat.isFile()) throw new Error("x"); return { relPath: file.relPath, size: stat.size }; }
      catch { throw new JobFailure("spool_missing", "upload"); }
    });
    const plan = planBatches(sized, facts);
    if (plan.batches.length === 0) throw new JobFailure("nothing_to_import", "upload");
    this.ctx.plan = plan;
    this.ctx.batches = plan.batches.map(batch => ({
      stageCommand: this.uuid(), importCommand: this.uuid(),
      uploads: batch.uploads.map(upload => ({ beginCommand: this.uuid(), size: upload.size, done: false })),
    }));
    this.ctx.skipped.push(...plan.skipped.map(item => ({ path: item.path, reason: item.reason })));
    this.job.progress.upload = [0, plan.batches.reduce((sum, batch) => sum + batch.bytes, 0)];
    this.job.progress.import = [0, plan.batches.length];
    this.save();
  }

  private async ensureKb(): Promise<void> {
    if (this.ctx.kbId !== undefined) return;
    this.phase = "upload";
    const created = await this.client.createKb(this.ctx.kbCommand, this.job.name, this.signal);
    const kbId = created.kb_id;
    if (typeof kbId !== "string" || !/^kb_[0-9a-f]{32}$/u.test(kbId)) throw new JobFailure("knowloom_response_invalid", "upload");
    this.ctx.kbId = kbId;
    this.deps.store.bindSourcesToKb(this.job.accountId, this.job.jobId, kbId);
    this.save({ kbId });
  }

  // ---- one stage: stage -> begin/chunks -> seal -> import -> free the spool ----
  private uploadedBytes(): number {
    let total = 0;
    for (const batch of this.ctx.batches) for (const upload of batch.uploads) if (upload.done || batch.imported) total += upload.size;
    return total;
  }

  private async batch(index: number): Promise<void> {
    const ctx = this.ctx;
    const b = ctx.batches[index]!;
    const planned = ctx.plan!.batches[index]!;
    const kbId = ctx.kbId!;
    this.setState("uploading", "upload");
    if (b.stageId === undefined) {
      const stage = await this.client.createStage(kbId, b.stageCommand, this.signal);
      if (typeof stage.stage_id !== "string") throw new JobFailure("knowloom_response_invalid", "upload");
      b.stageId = stage.stage_id;
      this.save();
    }
    // Inspect before acting: the child, not our last write, says how far this stage got.
    let view = await this.client.getStage(b.stageId, this.signal);
    if (view.state === "aborted" || view.state === "failed") throw new JobFailure("stage_failed", "upload");
    if (view.state === "open") {
      for (let k = 0; k < planned.uploads.length; k++) {
        const upload = b.uploads[k]!;
        if (upload.done) continue;
        await this.pushUpload(b, k, view);
        view = await this.client.getStage(b.stageId, this.signal);
      }
      this.job.progress.upload = [this.uploadedBytes(), this.job.progress.upload[1]];
      this.save();
    }
    if (view.state === "open") {
      view = await this.client.seal(b.stageId, this.signal);
    }
    if (view.state !== "sealed" && view.state !== "importing" && view.state !== "imported") throw new JobFailure("stage_failed", "upload");
    for (const upload of b.uploads) upload.done = true;
    b.sealed = true;
    b.omissionsDigest = typeof view.omissions_digest === "string" ? view.omissions_digest : null;
    const archiveToRel = new Map(planned.uploads.flatMap(upload => upload.files.map(file => [file.archivePath, file.relPath] as const)));
    b.omitted = (Array.isArray(view.entries) ? view.entries : [])
      .filter((entry: any) => entry.outcome !== "accepted" && entry.outcome !== "directory")
      .map((entry: any): Omission => {
        const path = typeof entry.archive_path === "string" ? entry.archive_path : String(entry.filename ?? "");
        return { path: archiveToRel.get(path) ?? path, reason: omissionReason(entry.reason) };
      });
    this.job.progress.upload = [this.uploadedBytes(), this.job.progress.upload[1]];
    this.setState("importing", "import");

    let receipt: any = view.state === "imported" ? view.import_receipt : null;
    if (receipt === null || receipt === undefined) {
      let expected = b.expectedRevision;
      if (expected === undefined) {
        const kb = await this.client.getKb(kbId, this.signal);
        if (!Number.isSafeInteger(kb.revision)) throw new JobFailure("knowloom_response_invalid", "import");
        expected = b.expectedRevision = kb.revision as number;
        this.save(); // command_id and revision pin are on disk before the import is sent
      }
      receipt = await this.client.importStage(b.stageId, b.importCommand, expected, b.omissionsDigest ?? null, this.signal);
    }
    if (!Number.isSafeInteger(receipt.revision) || !Number.isSafeInteger(receipt.eligibility_generation) || !Array.isArray(receipt.documents)) {
      throw new JobFailure("knowloom_response_invalid", "import");
    }
    ctx.revision = receipt.revision;
    ctx.generation = receipt.eligibility_generation;
    b.included = receipt.documents.length;
    b.imported = true;
    this.deps.store.backfillReceipt(this.job.accountId, kbId, this.job.jobId,
      receipt.documents.map((doc: any) => ({ archivePath: typeof doc.archive_path === "string" ? doc.archive_path : null, documentId: doc.document_id, versionId: doc.version_id })));
    for (const upload of planned.uploads) {
      for (const file of upload.files) removeSpoolFile(this.spoolDir, file.relPath);
      if (upload.kind === "zip") removeTree(join(this.spoolDir, "batches", upload.name));
    }
    b.cleaned = true;
    this.job.progress.import = [ctx.batches.filter(item => item.imported).length, ctx.batches.length];
    this.job.progress.upload = [this.uploadedBytes(), this.job.progress.upload[1]];
    this.save();
  }

  private async pushUpload(b: BatchCtx, k: number, initial: any): Promise<void> {
    const planned = this.ctx.plan!.batches[this.ctx.batches.indexOf(b)]!.uploads[k]!;
    const upload = b.uploads[k]!;
    const built = materializeUpload(this.spoolDir, planned);
    if (built.size !== upload.size) throw new JobFailure("spool_changed", "upload");
    if (upload.sha256 === undefined) { upload.sha256 = built.sha256; this.save(); }
    else if (upload.sha256 !== built.sha256) throw new JobFailure("spool_changed", "upload");
    const begun = await this.client.beginUpload(b.stageId!, upload.beginCommand, planned.name, upload.size, upload.sha256, this.signal);
    if (typeof begun.upload_id !== "string") throw new JobFailure("knowloom_response_invalid", "upload");
    upload.uploadId = begun.upload_id;
    this.save();
    let offset = (initial.uploads ?? []).find((item: any) => item.upload_id === upload.uploadId)?.offset ?? begun.offset ?? 0;
    const base = this.uploadedBytes();
    const fd = openSync(built.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(CHUNK);
      let resyncs = 0;
      while (offset < upload.size) {
        const n = readSync(fd, buffer, 0, Math.min(CHUNK, upload.size - offset), offset);
        if (n <= 0) throw new JobFailure("spool_changed", "upload");
        const chunk = buffer.subarray(0, n);
        try {
          const res = await this.client.putChunk(b.stageId!, upload.uploadId, offset, chunk, createHash("sha256").update(chunk).digest("hex"), this.signal);
          if (res.offset !== offset + n) throw new JobFailure("knowloom_response_invalid", "upload");
          offset += n;
        } catch (error) {
          // An ambiguous or raced chunk: the child's acknowledged offset is authoritative.
          if (error instanceof ManagedError && error.code === "knowloom_conflict" && resyncs++ < 5) {
            const view = await this.client.getStage(b.stageId!, this.signal);
            const acknowledged = (view.uploads ?? []).find((item: any) => item.upload_id === upload.uploadId)?.offset;
            if (!Number.isSafeInteger(acknowledged)) throw error;
            offset = acknowledged;
            continue;
          }
          throw error;
        }
        this.job.progress.upload = [base + offset, this.job.progress.upload[1]];
        this.save({}, false);
      }
    } finally { closeSync(fd); }
    upload.done = true;
    this.job.progress.upload = [this.uploadedBytes(), this.job.progress.upload[1]];
    this.save();
  }

  // ---- build: one build pinned to the last import ----
  private async build(): Promise<void> {
    const ctx = this.ctx;
    const kbId = ctx.kbId!;
    this.setState("building", "build");
    if (!ctx.buildSubmitted) {
      if (ctx.revision === undefined || ctx.generation === undefined) throw new JobFailure("internal_error", "build");
      ctx.buildJobId = `job_${ctx.buildCommand.replace(/-/gu, "")}`;
      ctx.buildSubmitted = true; // from here the command may have landed: only ever resend this same command
      ctx.lastEventAt = this.now();
      this.save();
      try { await this.client.submitBuild(kbId, ctx.buildCommand, ctx.revision, ctx.generation, this.signal); }
      catch (error) {
        if (error instanceof ManagedError && error.code === "knowloom_conflict") throw new JobFailure("build_pins_stale", "build");
        throw error;
      }
    }
    const buildJobId = ctx.buildJobId!;
    const stallMs = this.deps.stallMs ?? 10 * 60 * 1000;
    for (;;) {
      let view: any;
      try { view = (await this.client.getJob(buildJobId, this.signal)).job; }
      catch (error) {
        // The command may never have landed (crash between persisting and sending): resend it, it is idempotent.
        if (error instanceof ManagedError && error.code === "knowloom_not_found") {
          await this.client.submitBuild(kbId, ctx.buildCommand, ctx.revision!, ctx.generation!, this.signal);
          await sleep(this.deps.pollMs ?? 1500, this.signal);
          continue;
        }
        throw error;
      }
      const now = this.now();
      const stage = String(view.stage ?? "");
      const progress = this.job.progress.build;
      const next = {
        stage: (stage === "managed.normalize" ? "normalize" : stage === "managed.build" ? "build" : stage === "completed" ? "done" : "queued") as typeof progress.stage,
        current: Number.isSafeInteger(view.progress_current) ? view.progress_current : 0,
        total: Number.isSafeInteger(view.progress_total) ? view.progress_total : 0,
      };
      let moved = next.stage !== progress.stage || next.current !== progress.current || next.total !== progress.total;
      try {
        const events = await this.client.jobEvents(buildJobId, ctx.lastEventId ?? 0, this.signal);
        const list = Array.isArray(events.events) ? events.events : [];
        if (list.length > 0) { moved = true; ctx.lastEventId = Number(events.next_cursor) || list[list.length - 1].event_id; }
      } catch (error) { if (!(error instanceof ManagedError) || error.code === "aborted") throw error; }
      if (moved) ctx.lastEventAt = now;
      this.job.progress.build = next;
      const stalled = now - (ctx.lastEventAt ?? now) > stallMs;
      this.save({ stalled });
      const state = String(view.state ?? "");
      if (state === "succeeded") break;
      if (state === "failed" || state === "interrupted" || state === "cancelled") {
        ctx.buildSpent = true;
        throw new JobFailure("build_failed", "build");
      }
      await sleep(this.deps.pollMs ?? 1500, this.signal);
    }
    this.job.progress.build = { stage: "done", current: this.job.progress.build.total, total: this.job.progress.build.total };
    const listed = await this.client.candidates(kbId, this.signal);
    const candidate = (Array.isArray(listed.candidates) ? listed.candidates : []).find((item: any) => item.command_id === ctx.buildCommand);
    if (candidate === undefined || candidate.status !== "ready" || typeof candidate.candidate_id !== "string") {
      ctx.buildSpent = true;
      throw new JobFailure("candidate_unusable", "build");
    }
    ctx.candidateId = candidate.candidate_id;
    // Candidate-level omissions (documents the build could not use) join the report; the digest is acknowledged automatically.
    const seen = new Set(this.allOmitted().map(item => `${item.path}\u0000${item.reason}`));
    const extra: Omission[] = [];
    for (const omission of Array.isArray(candidate.omissions) ? candidate.omissions : []) {
      const item = { path: String(omission.filename ?? ""), reason: omissionReason(omission.reason) };
      if (!seen.has(`${item.path}\u0000${item.reason}`)) extra.push(item);
    }
    this.ctx.omitted = [...this.allOmitted(), ...extra];
    this.ctx.included = ctx.batches.reduce((sum, b) => sum + (b.included ?? 0), 0) - (Array.isArray(candidate.omissions) ? candidate.omissions.length : 0);
    this.save();
  }

  private allOmitted(): Omission[] {
    const stageLevel = this.ctx.batches.flatMap(b => b.omitted ?? []);
    const extra = this.ctx.omitted.filter(item => !stageLevel.some(own => own.path === item.path && own.reason === item.reason));
    return [...stageLevel, ...extra];
  }

  // ---- publish: activate the candidate, acknowledging its omissions ----
  private async publish(): Promise<void> {
    const ctx = this.ctx;
    const kbId = ctx.kbId!;
    this.setState("publishing", "publish");
    const listed = await this.client.candidates(kbId, this.signal);
    const candidate = (Array.isArray(listed.candidates) ? listed.candidates : []).find((item: any) => item.candidate_id === ctx.candidateId);
    if (candidate === undefined) throw new JobFailure("candidate_unusable", "publish");
    const published = (pub: any) => pub.candidate_id === ctx.candidateId;
    let pub = await this.client.publication(kbId, this.signal);
    if (!published(pub)) {
      if (!Number.isSafeInteger(pub.publication_revision)) throw new JobFailure("knowloom_response_invalid", "publish");
      try {
        await this.client.activate(kbId, {
          candidate_id: ctx.candidateId!, expected_publication_revision: pub.publication_revision,
          expected_input_revision: candidate.input_revision, expected_eligibility_generation: candidate.eligibility_generation,
          ...(typeof candidate.omissions_digest === "string" ? { acknowledged_omissions_digest: candidate.omissions_digest } : {}),
        }, this.signal);
      } catch (error) {
        if (!(error instanceof ManagedError) || error.code === "aborted") throw error;
        // activate has no command_id: the outcome is read, never blindly replayed.
        pub = await this.client.publication(kbId, this.signal);
        if (!published(pub)) throw error.code === "knowloom_conflict" ? new JobFailure("activation_conflict", "publish") : error;
      }
    }
    ctx.activated = true;
    this.job.progress.publish = [1, 1];
    this.save();
  }

  private succeed(): void {
    this.ctx.omitted = this.allOmitted();
    this.job.state = "succeeded";
    this.deps.store.update(this.job.jobId, { state: "succeeded", ctx: this.ctx, progress: this.job.progress, percent: 95, stalled: false, errorCode: null, errorPhase: null }, this.now(), true);
    removeTree(this.spoolDir);
  }
}
