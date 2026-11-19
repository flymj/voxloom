import type { FileRecord, JobProgress, JobRecord, JobState, Omission, Pair } from "./store.ts";

export type PhaseKey = "collect" | "upload" | "import" | "build" | "publish";
export const PHASES: readonly PhaseKey[] = ["collect", "upload", "import", "build", "publish"];
/** Remaining 5 points belong to the browser's Agent binding; the server never reports above 95. */
export const PERCENT_CAP = 95;

const WEIGHTS: Record<"dingtalk" | "upload", Record<PhaseKey, number>> = {
  dingtalk: { collect: 30, upload: 15, import: 5, build: 40, publish: 5 },
  upload: { collect: 0, upload: 35, import: 5, build: 50, publish: 5 },
};
const LABELS: Record<PhaseKey, string> = { collect: "读取钉钉文档", upload: "上传", import: "导入", build: "建立索引", publish: "发布" };
const UNITS: Record<PhaseKey, PhaseView["unit"]> = { collect: "docs", upload: "bytes", import: "batches", build: "steps", publish: "steps" };

export interface PhaseView { key: PhaseKey; label: string; state: "pending" | "active" | "done" | "failed" | "skipped"; done: number; total: number; unit: "docs" | "bytes" | "batches" | "files" | "steps"; skipped?: number }
export interface JobView {
  jobId: string; name: string; sourceKind: "upload" | "dingtalk"; state: JobState; percent: number; phases: PhaseView[];
  kbId: string | null; kbRef: string | null; error: { code: string; phase: string } | null;
  createdKb: boolean;
  discardRequested?: true;
  report: { included: number; includedFiles?: string[]; omitted: Omission[]; skipped: Omission[] } | null;
  agentIds: string[]; boundAgentIds: string[];
  discoverable?: boolean;
  files?: Array<{ fileId: string; relPath: string; size: number; received: number }>;
  createdAt: number; updatedAt: number;
  /** Extra, optional: true when KnowLoom has produced no event for a long while. The job is never cancelled for it. */
  stalled?: boolean;
}

const fraction = ([done, total]: Pair) => total > 0 ? Math.min(1, done / total) : 0;
function buildFraction(build: JobProgress["build"]): number {
  const own = build.total > 0 ? Math.min(1, build.current / build.total) : 0;
  return build.stage === "done" ? 1 : build.stage === "build" ? 0.7 + 0.3 * own : build.stage === "normalize" ? 0.7 * own : 0;
}
function phaseFraction(key: PhaseKey, progress: JobProgress): number {
  return key === "build" ? buildFraction(progress.build) : fraction(progress[key]);
}

/** Weighted overall percent (0..95). */
export function computePercent(kind: "dingtalk" | "upload", progress: JobProgress): number {
  const weights = WEIGHTS[kind];
  let total = 0;
  for (const key of PHASES) total += weights[key] * phaseFraction(key, progress);
  return Math.min(PERCENT_CAP, Math.floor(total + 1e-9));
}

const ACTIVE: Partial<Record<JobState, PhaseKey>> = { collecting: "collect", uploading: "upload", importing: "import", building: "build", publishing: "publish" };

function phasesOf(job: JobRecord): PhaseView[] {
  const { progress } = job;
  const complete = (key: PhaseKey) => key === "build" ? progress.build.stage === "done" : progress[key][1] > 0 && progress[key][0] >= progress[key][1];
  const active = ACTIVE[job.state];
  return PHASES.map((key): PhaseView => {
    const pair: Pair = key === "build" ? [progress.build.current, progress.build.total] : progress[key];
    const unit = key === "build" ? (progress.build.stage === "normalize" ? "files" : "steps") : UNITS[key];
    let state: PhaseView["state"];
    if (key === "collect" && job.sourceKind === "upload") state = "skipped";
    // The failing phase is the failure, even when its counters already reached the total (a collect that skipped
    // everything still reads 1/1): otherwise the bar says ✓ while the job says failed.
    else if (job.state === "failed" && job.errorPhase === key) state = "failed";
    else if (job.state === "succeeded" || complete(key)) state = "done";
    else if (active === key || (active === "import" && key === "upload")) state = "active";
    else state = "pending";
    const done = state === "done" ? (key === "build" ? Math.max(pair[0], pair[1]) : pair[1] || pair[0]) : pair[0];
    const skipped = key === "collect" ? job.ctx.collectSkipped ?? 0 : 0; // skipped items are counted beside the phase, never as progress
    return { key, label: LABELS[key], state, done: state === "skipped" ? 0 : done, total: state === "skipped" ? 0 : pair[1], unit, ...(skipped > 0 ? { skipped } : {}) };
  });
}

export function toJobView(job: JobRecord, files?: FileRecord[]): JobView {
  const finished = job.state === "succeeded";
  const omitted = [...job.ctx.omitted];
  if (job.state === "failed") {
    for (const item of job.ctx.batches.flatMap(batch => batch.omitted ?? [])) {
      if (!omitted.some(own => own.path === item.path && own.reason === item.reason)) omitted.push(item);
    }
    if (job.ctx.plan !== undefined) {
      const known = new Set([...omitted, ...job.ctx.skipped].map(item => item.path));
      job.ctx.plan.batches.forEach((planned, index) => {
        const batch = job.ctx.batches[index];
        if (batch?.imported) return;
        const paths = batch?.pendingPaths ?? planned.uploads.flatMap(upload => upload.files.map(file => file.relPath));
        for (const path of paths) if (!known.has(path)) {
          omitted.push({ path, reason: job.errorCode ?? "pending" });
          known.add(path);
        }
      });
    }
    if (job.errorPhase === "build") {
      for (const path of new Set(job.ctx.batches.flatMap(batch => batch.includedPaths ?? []))) omitted.push({ path, reason: "build_failed" });
    }
  }
  const includedFiles = finished ? [...new Set(job.ctx.batches.flatMap(batch => batch.includedPaths ?? []))] : [];
  const view: JobView = {
    jobId: job.jobId, name: job.name, sourceKind: job.sourceKind, state: job.state,
    percent: finished ? PERCENT_CAP : Math.min(PERCENT_CAP, job.percent),
    phases: phasesOf(job), kbId: job.kbId, kbRef: job.kbId,
    createdKb: job.kbId !== null && job.ctx.targetKbId === undefined,
    ...(job.ctx.discardRequested === true ? { discardRequested: true } : {}),
    error: job.state === "failed" && job.errorCode !== null ? { code: job.errorCode, phase: job.errorPhase ?? "" } : null,
    // A failed job reports too: without the skipped/omitted list the failure has no visible cause.
    report: finished || job.state === "failed" ? { included: job.ctx.included, ...(includedFiles.length > 0 ? { includedFiles } : {}), omitted, skipped: job.ctx.skipped } : null,
    agentIds: job.agentIds, boundAgentIds: job.boundAgentIds, createdAt: job.createdAt, updatedAt: job.updatedAt,
    ...(job.ctx.discoverable === true ? { discoverable: true } : {}),
  };
  if (job.stalled && job.state === "building") view.stalled = true;
  if (job.state === "awaiting_upload" && files !== undefined) view.files = files.map(file => ({ fileId: file.fileId, relPath: file.relPath, size: file.size, received: file.received }));
  return view;
}
