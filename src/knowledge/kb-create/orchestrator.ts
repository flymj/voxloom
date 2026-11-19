import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { ManagedClient, ManagedError } from "./managed-client.ts";
import { materializeUpload, planBatches, type ZipFacts } from "./packer.ts";
import { computePercent } from "./progress.ts";
import { jobSpoolDir, removeSpoolFile, removeTree, spoolFilePath } from "./spool.ts";
import { readZipDirectory } from "./zip-writer.ts";
import { type BatchCtx, type DingTalkSourceRow, type JobCtx, type JobPatch, type JobRecord, type JobState, type KbCreateStore, type Omission, type SupersedePlan } from "./store.ts";

const CHUNK = 64 * 1024;
const NODE_TYPES = ["doc", "folder", "space", "file", "other"] as const;
export type DtNodeType = typeof NODE_TYPES[number];
export interface DtNode { nodeId: string; title: string; type: DtNodeType; includable: boolean; skipReason?: "sheet" | "unsupported" | "no_permission" | "too_large"; listSkip?: string; children?: DtNode[] }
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
  setDiscoverable?: ((accountId: string, kbId: string) => void | Promise<void>) | undefined;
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
  if (text === "conversion timed out") return "conversion_timeout";
  if (/^Insufficient text \(\d+ chars\), likely scanned PDF$/.test(text)) return "scanned_pdf";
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

  async discardStages(job: JobRecord): Promise<void> {
    const client = this.deps.client(job.accountId);
    const signal = AbortSignal.timeout(15_000);
    for (const batch of job.ctx.batches) {
      if (batch.stageId === undefined || batch.imported === true) continue;
      let stage;
      try { stage = await client.getStage(batch.stageId, signal); }
      catch (error) {
        if (error instanceof ManagedError && error.code === "knowloom_not_found") continue;
        throw error;
      }
      if (stage.kb_id !== job.kbId || stage.stage_id !== batch.stageId) throw new JobFailure("knowloom_response_invalid", "import");
      if (stage.state === "aborted" || stage.state === "imported" || stage.state === "failed") continue;
      if (stage.state !== "open" && stage.state !== "sealed") throw new JobFailure("knowloom_conflict", "import");
      await client.abortStage(batch.stageId, signal);
    }
  }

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
    const client = this.deps.client(current.accountId);
    for (const batch of ctx.batches) {
      if (batch.stageId !== undefined && batch.imported !== true) {
        try { await client.abortStage(batch.stageId); } catch { /* the stage may already be aborted or imported */ }
      }
    }
    if (ctx.buildSubmitted && ctx.buildJobId !== undefined) {
      try { await client.cancelJob(ctx.buildJobId); } catch { /* the job may already be over */ }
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
    if (ctx.discoverable === true && ctx.offerApplied !== true) {
      if (!this.deps.setDiscoverable || ctx.targetKbId !== undefined) throw new JobFailure("sharing_unavailable", "build");
      try { await this.deps.setDiscoverable(this.job.accountId, ctx.kbId!); }
      catch { throw new JobFailure("sharing_unavailable", "build"); }
      ctx.offerApplied = true;
      this.save();
    }
    // An append whose documents all match what is already imported has nothing to revoke and nothing to rebuild.
    if (ctx.noChanges === true) { this.succeed(); return; }
    await this.planSupersedes();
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
    // Append mode: what the target already holds decides between new, changed and identical.
    const target = this.ctx.targetKbId;
    const previous = target === undefined ? new Map<string, DingTalkSourceRow>() : new Map(store.sources(this.job.accountId, target).map(row => [row.nodeId, row] as const));
    const unchanged = new Set<string>();
    const planned: SourceInput[] = [];
    const supersedes: SupersedePlan[] = [];
    const collectedPaths = new Set(result.files.map(file => file.relPath));
    for (const source of result.sources) {
      if (target !== undefined && (source.state !== "active" || !collectedPaths.has(source.relPath))) continue;
      const before = previous.get(source.nodeId);
      const imported = before !== undefined && before.documentId !== null && before.state === "active" && source.state === "active";
      if (imported && before.relPath === source.relPath && before.contentSha256 !== null && before.contentSha256 === source.contentSha256) {
        unchanged.add(source.relPath);
        continue; // identical content at the same path: upload nothing, and never leave a second copy behind
      }
      if (imported) supersedes.push({ nodeId: source.nodeId, relPath: before.relPath, documentId: before.documentId!, commandId: this.uuid() });
      planned.push(source);
    }
    const files = result.files.filter(file => !unchanged.has(file.relPath));
    store.addFiles(this.job.jobId, this.job.accountId, files.map(file => ({ fileId: this.uuid(), relPath: file.relPath, size: file.size, received: file.size })));
    const t = this.now();
    if (target === undefined) {
      store.upsertSources(planned.map(source => ({ ...source, kbId: `pending:${this.job.jobId}`, accountId: this.job.accountId, jobId: this.job.jobId, documentId: null, versionId: null, fetchedAt: source.fetchedAt || t })));
    } else this.ctx.pendingSources = planned.map(source => ({ ...source, fetchedAt: source.fetchedAt || t }));
    this.ctx.skipped.push(...result.skipped, ...[...unchanged].map(path => ({ path, reason: "unchanged" })));
    if (supersedes.length > 0) this.ctx.supersedes = supersedes;
    this.ctx.collectSkipped = result.skipped.length;
    this.ctx.collected = true;
    // The collector's own pair (attempted / candidates) is what the user watched; a skipped item must not fake a
    // "0/1 篇 but 30%" bar, so only fill the pair in when the collector reported nothing at all.
    if (this.job.progress.collect[1] === 0 && files.length > 0) this.job.progress.collect = [files.length, files.length];
    this.save({ totalBytes: files.reduce((sum, file) => sum + file.size, 0), fileCount: files.length });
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
    if (plan.batches.length === 0) {
      // An append that found nothing new is a success: the published index already matches the source.
      if (this.ctx.targetKbId !== undefined && sized.length === 0 && this.ctx.skipped.length > 0 && this.ctx.skipped.every(item => item.reason === "unchanged")) { this.ctx.noChanges = true; return; }
      // Nothing left to upload is a collect outcome for a DingTalk source, not an upload one.
      throw new JobFailure("nothing_to_import", this.job.sourceKind === "dingtalk" ? "collect" : "upload");
    }
    this.ctx.plan = plan;
    if (this.ctx.pendingSources !== undefined && this.ctx.supersedes !== undefined) {
      const includedPaths = new Set(plan.batches.flatMap(batch => batch.uploads.flatMap(upload => upload.files.map(file => file.relPath))));
      const includedNodes = new Set(this.ctx.pendingSources.filter(source => includedPaths.has(source.relPath)).map(source => source.nodeId));
      this.ctx.supersedes = this.ctx.supersedes.filter(item => includedNodes.has(item.nodeId));
    }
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
    const target = this.ctx.targetKbId ?? this.ctx.kbId;
    if (target !== undefined) {
      // Append mode: the knowledge base exists already. Only a source manifest still under its pending placeholder needs binding.
      if (this.ctx.kbId !== target) { this.ctx.kbId = target; this.save({ kbId: target }); }
      // A target this account cannot see has to fail here, not halfway through an import.
      await this.client.getKb(target, this.signal);
      this.deps.store.bindSourcesToKb(this.job.accountId, this.job.jobId, target);
      return;
    }
    this.phase = "upload";
    const created = await this.client.createKb(this.ctx.kbCommand, this.job.name, this.signal);
    const kbId = created.kb_id;
    if (typeof kbId !== "string" || !/^kb_[0-9a-f]{32}$/u.test(kbId)) throw new JobFailure("knowloom_response_invalid", "upload");
    this.ctx.kbId = kbId;
    this.deps.store.bindSourcesToKb(this.job.accountId, this.job.jobId, kbId);
    this.save({ kbId });
  }

  // Capture old document IDs before any import, so recovery cannot mistake this job's documents for old ones.
  private async planSupersedes(): Promise<void> {
    if (this.ctx.targetKbId === undefined) return;
    const kbId = this.ctx.kbId!;
    if (!this.ctx.supersedesPlanned) {
      // Older persisted jobs may have imported before the planning marker existed.
      const importStarted = this.ctx.batches.some(batch => batch.expectedRevision !== undefined || batch.imported === true);
      const planned = [...(this.ctx.supersedes ?? []), ...(importStarted ? [] : await this.uploadSupersedes(kbId))];
      this.ctx.supersedes = planned.filter((item, index) => planned.findIndex(own => own.documentId === item.documentId) === index);
      this.ctx.supersedesPlanned = true;
      this.save();
    }
    if (this.job.sourceKind === "upload") {
      const known = await this.uploadSupersedes(kbId, true);
      this.ctx.supersedes = (this.ctx.supersedes ?? []).flatMap(item => {
        if (item.nodeId !== "" || item.done === true) return [item];
        const paths = new Set(known.filter(doc => doc.documentId === item.documentId).map(doc => doc.relPath));
        return paths.size === 1 ? [{ ...item, relPath: [...paths][0]! }] : [];
      });
      this.ctx.uploadSupersedesVerified = true;
      this.save();
    }
  }

  private async supersede(documents: Array<{ archivePath: string | null; actualPath: string | null; documentId: string; versionId: string }>): Promise<void> {
    if (this.ctx.targetKbId === undefined) return;
    const kbId = this.ctx.kbId!;
    const valid = documents.filter(doc => typeof doc.documentId === "string" && doc.documentId.length > 0 && typeof doc.versionId === "string" && doc.versionId.length > 0);
    const paths = new Set(valid.flatMap(doc => doc.archivePath === null ? [] : [doc.archivePath]));
    const replacements = (this.ctx.supersedes ?? []).filter(item => {
      if (item.nodeId !== "") {
        const source = this.ctx.pendingSources?.find(row => row.nodeId === item.nodeId);
        return source !== undefined && paths.has(source.relPath) && valid.some(doc => doc.archivePath === source.relPath && doc.documentId !== item.documentId);
      }
      return valid.some(doc => doc.documentId !== item.documentId && doc.actualPath !== null && doc.archivePath === item.relPath);
    });
    this.phase = "import";
    for (const item of replacements) {
      if (item.done === true) continue;
      for (let attempt = 0; ; attempt++) {
        if (item.expectedRevision === undefined) {
          const kb = await this.client.getKb(kbId, this.signal);
          if (!Number.isSafeInteger(kb.revision)) throw new JobFailure("knowloom_response_invalid", "import");
          item.expectedRevision = kb.revision as number;
          this.save(); // the pin and the command are on disk before the revoke is sent
        }
        try {
          await this.client.revokeDocument(kbId, item.documentId, item.commandId, item.expectedRevision, this.signal);
          this.deps.store.invalidateSource(this.job.accountId, kbId, item.documentId);
          item.done = true;
          this.save();
          break;
        } catch (error) {
          if (!(error instanceof ManagedError)) throw error;
          if (error.code === "knowloom_not_found") { this.deps.store.invalidateSource(this.job.accountId, kbId, item.documentId); item.done = true; this.save(); break; }
          if (error.code !== "knowloom_conflict" || attempt >= 2) throw new JobFailure("revoke_conflict", "import");
          // Either another writer moved the revision or this command already landed: read the document instead of guessing.
          const document = await this.client.getDocument(kbId, item.documentId, this.signal);
          if (document.revoked === true) { this.deps.store.invalidateSource(this.job.accountId, kbId, item.documentId); item.done = true; this.save(); break; }
          // A journaled command can never carry a new pin, so the retry needs a fresh command id.
          delete item.expectedRevision;
          item.commandId = this.uuid();
          this.save();
        }
      }
    }
    if (replacements.length > 0) {
      const kb = await this.client.getKb(kbId, this.signal);
      if (!Number.isSafeInteger(kb.revision) || !Number.isSafeInteger(kb.eligibility_generation)) throw new JobFailure("knowloom_response_invalid", "import");
      this.ctx.revision = kb.revision;
      this.ctx.generation = kb.eligibility_generation;
      this.save();
    }
  }

  private async receiptDocuments(batch: BatchCtx, kbId: string): Promise<NonNullable<BatchCtx["documents"]>> {
    if (batch.documents !== undefined) return batch.documents;
    if (batch.stageId === undefined) return [];
    let view: any;
    try { view = await this.client.getStage(batch.stageId, this.signal); }
    catch (error) {
      if (error instanceof ManagedError && error.code === "knowloom_not_found") return [];
      throw error;
    }
    const receipt = view.import_receipt;
    if (view.state !== "imported" || receipt?.kb_id !== kbId || receipt?.stage_id !== batch.stageId || receipt?.command_id !== batch.importCommand || !Array.isArray(receipt.documents)) return [];
    return receipt.documents.flatMap((doc: any) => typeof doc.archive_path === "string" && doc.archive_path.length > 0 && typeof doc.document_id === "string" && doc.document_id.length > 0 && typeof doc.version_id === "string" && doc.version_id.length > 0
      ? [{ archivePath: doc.archive_path, documentId: doc.document_id, versionId: doc.version_id }] : []);
  }

  /** A receipt and its persisted pack plan establish the original path of a local upload. */
  private async uploadSupersedes(kbId: string, includePlanned = false): Promise<SupersedePlan[]> {
    if (this.job.sourceKind !== "upload" || this.ctx.plan === undefined) return [];
    const listed = await this.client.listDocuments(kbId, this.signal);
    const active = new Map<string, string>();
    for (const item of Array.isArray(listed.documents) ? listed.documents : []) {
      if (typeof item?.document_id === "string" && typeof item?.version?.version_id === "string" && item.revoked !== true) active.set(item.document_id, item.version.version_id);
    }
    if (includePlanned) for (const item of this.ctx.supersedes ?? []) {
      if (item.nodeId !== "" || active.has(item.documentId)) continue;
      try {
        const document = await this.client.getDocument(kbId, item.documentId, this.signal);
        if (typeof document.version?.version_id === "string") active.set(item.documentId, document.version.version_id);
      } catch (error) {
        if (!(error instanceof ManagedError) || error.code !== "knowloom_not_found") throw error;
      }
    }
    const out: SupersedePlan[] = [];
    for (const job of this.deps.store.jobsForKb(this.job.accountId, kbId)) {
      if (job.jobId === this.job.jobId) continue;
      for (const [index, batch] of job.ctx.batches.entries()) for (const doc of await this.receiptDocuments(batch, kbId)) {
        const uploads = job.ctx.plan?.batches[index]?.uploads;
        if (uploads === undefined || active.get(doc.documentId) !== doc.versionId) continue;
        const matches = uploads.filter(upload => upload.kind === "zip").flatMap(upload => upload.files.filter(file => file.archivePath === doc.archivePath));
        const relPath = matches.length === 1 ? matches[0]!.relPath
          : matches.length === 0 && uploads.length === 1 && uploads[0]!.kind === "passthrough" ? doc.archivePath : null;
        if (relPath !== null) out.push({ nodeId: "", relPath, documentId: doc.documentId, commandId: this.uuid() });
      }
    }
    return out;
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
      }).filter((item: Omission, index: number, items: Omission[]) => items.findIndex(other => other.path === item.path && other.reason === item.reason) === index);
    b.pendingPaths = (Array.isArray(view.entries) ? view.entries : [])
      .filter((entry: any) => entry.outcome === "accepted")
      .map((entry: any) => {
        const path = typeof entry.archive_path === "string" ? entry.archive_path : String(entry.filename ?? "");
        return archiveToRel.get(path) ?? path;
      });
    this.job.progress.upload = [this.uploadedBytes(), this.job.progress.upload[1]];
    this.setState("importing", "import");

    const acceptedEntries = (Array.isArray(view.entries) ? view.entries : []).filter((entry: any) => entry.outcome === "accepted");
    const remaining = new Map<string, number>();
    for (const entry of acceptedEntries) {
      if (typeof entry.archive_path !== "string" || entry.archive_path.length === 0 || remaining.has(entry.archive_path)) throw new JobFailure("knowloom_response_invalid", "import");
      remaining.set(entry.archive_path, 1);
    }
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
    if (receipt === null || typeof receipt !== "object" || !Number.isSafeInteger(receipt.revision) || !Number.isSafeInteger(receipt.eligibility_generation) || !Array.isArray(receipt.documents) || receipt.documents.length !== acceptedEntries.length) {
      throw new JobFailure("knowloom_response_invalid", "import");
    }
    const ids = new Set<string>();
    for (const doc of receipt.documents) {
      if (doc === null || typeof doc !== "object" || typeof doc.document_id !== "string" || doc.document_id.length === 0 || ids.has(doc.document_id) ||
          typeof doc.version_id !== "string" || doc.version_id.length === 0 || typeof doc.archive_path !== "string" || (remaining.get(doc.archive_path) ?? 0) === 0) {
        throw new JobFailure("knowloom_response_invalid", "import");
      }
      ids.add(doc.document_id);
      remaining.set(doc.archive_path, remaining.get(doc.archive_path)! - 1);
    }
    ctx.revision = receipt.revision;
    ctx.generation = receipt.eligibility_generation;
    b.included = receipt.documents.length;
    b.imported = true;
    const accepted = new Set(acceptedEntries.map((entry: any) => entry.archive_path));
    const documents: Array<{ archivePath: string | null; actualPath: string | null; documentId: string; versionId: string }> = receipt.documents.map((doc: any) => ({
      archivePath: typeof doc.archive_path === "string" ? archiveToRel.get(doc.archive_path) ?? doc.archive_path : null,
      actualPath: typeof doc.archive_path === "string" && accepted.has(doc.archive_path) ? doc.archive_path : null,
      documentId: doc.document_id, versionId: doc.version_id,
    }));
    const confirmed = documents.filter(doc => doc.actualPath !== null && typeof doc.documentId === "string" && doc.documentId.length > 0 && typeof doc.versionId === "string" && doc.versionId.length > 0);
    b.includedPaths = confirmed.flatMap(doc => doc.archivePath === null ? [] : [doc.archivePath]);
    b.documents = confirmed.map(doc => ({ archivePath: doc.actualPath!, documentId: doc.documentId, versionId: doc.versionId }));
    this.save();
    await this.supersede(confirmed);
    this.deps.store.backfillReceipt(this.job.accountId, kbId, this.job.jobId, documents);
    if (ctx.pendingSources !== undefined) {
      const rows = ctx.pendingSources.flatMap(source => {
        const doc = confirmed.find(item => item.archivePath === source.relPath);
        return doc === undefined ? [] : [{ ...source, kbId, accountId: this.job.accountId, jobId: this.job.jobId, documentId: doc.documentId, versionId: doc.versionId }];
      });
      this.deps.store.upsertSources(rows);
    }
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
    // Only omissions of this job's imported versions belong in its report.
    const imported = new Map<string, { archivePath: string; documentId: string; versionId: string }>();
    for (const [index, batch] of ctx.batches.entries()) {
      const archiveToRel = new Map(ctx.plan?.batches[index]?.uploads.flatMap(upload => upload.files.map(file => [file.archivePath, file.relPath] as const)) ?? []);
      for (const doc of await this.receiptDocuments(batch, kbId)) imported.set(`${doc.documentId}\u0000${doc.versionId}`, { ...doc, archivePath: archiveToRel.get(doc.archivePath) ?? doc.archivePath });
    }
    const totalImported = ctx.batches.reduce((sum, b) => sum + (b.included ?? 0), 0);
    if (Array.isArray(candidate.omissions) && candidate.omissions.length > 0 && imported.size !== totalImported) throw new JobFailure("knowloom_response_invalid", "build");
    const seen = new Set(this.allOmitted().map(item => `${item.path}\u0000${item.reason}`));
    const extra: Omission[] = [];
    const omittedDocuments = new Set<string>();
    for (const omission of Array.isArray(candidate.omissions) ? candidate.omissions : []) {
      const key = `${omission.document_id}\u0000${omission.version_id}`;
      const doc = imported.get(key);
      if (doc === undefined) continue;
      omittedDocuments.add(key);
      const item = { path: doc.archivePath, reason: omissionReason(omission.reason) };
      const omissionKey = `${item.path}\u0000${item.reason}`;
      if (!seen.has(omissionKey)) { seen.add(omissionKey); extra.push(item); }
    }
    this.ctx.omitted = [...this.allOmitted(), ...extra];
    this.ctx.included = totalImported - omittedDocuments.size;
    this.save();
  }

  private allOmitted(): Omission[] {
    const seen = new Set<string>();
    return [...this.ctx.batches.flatMap(b => b.omitted ?? []), ...this.ctx.omitted].filter(item => {
      const key = `${item.path}\u0000${item.reason}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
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
