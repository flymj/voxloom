// Model for the one-click knowledge base wizard: JobView parsing, client-side file classification and display text.
// The server contract is docs/superpowers/plans/2026-10-27-kb-create-wizard-implementation.md (BINDING HTTP contract).

export const MiB = 1024 * 1024;
// Duplicated from src/knowledge/kb-create/spool.ts (LIMITS, SUPPORTED_EXTENSIONS, normalizeRelPath): the client bundle
// imports nothing server-side. Keep in step; the server stays the authority and re-checks everything.
export const LIMITS = { jobBytes: 1024 * MiB, jobFiles: 5000, fileBytes: 16 * MiB, chunkBytes: 1 * MiB } as const;
const SUPPORTED = new Set([".pdf", ".md", ".doc", ".docx", ".xlsx", ".html", ".htm",
  ".py", ".pyi", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".go", ".java", ".rs", ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh",
  ".rb", ".php", ".swift", ".kt", ".kts", ".scala", ".cs", ".sh", ".bash", ".zsh", ".sql", ".yaml", ".yml", ".toml", ".json", ".proto", ".css", ".scss",
  ".vue", ".lua", ".r", ".graphql", ".txt", ".markdown", ".zip"]);

export type FileProblem = "invalid_path" | "hidden_path" | "unsupported_format" | "too_large";
export const PROBLEM_TEXT: Record<FileProblem, string> = {
  invalid_path: "路径无效", hidden_path: "隐藏文件，已跳过", unsupported_format: "暂不支持的格式", too_large: "超过 16 MiB",
};
export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1), dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}
export function normalizeRelPath(raw: string): string | null {
  const path = raw.replace(/\\/gu, "/");
  if (!path || path.length > 1024 || path.startsWith("/") || /^[A-Za-z]:/u.test(path) || /[\u0000-\u001f\u007f]/u.test(path)) return null;
  const segments = path.split("/");
  return segments.some(s => s === "" || s === "." || s === "..") ? null : path;
}
/** The path as the server stores it (spool.ts normalizeRelPath): backslashes to "/", ":" to "_". Used to match picks to job files. */
export const serverPath = (relPath: string) => relPath.replace(/\\/gu, "/").replace(/:/gu, "_");
export function classify(relPath: string, size: number): FileProblem | null {
  const path = normalizeRelPath(relPath);
  if (path === null) return "invalid_path";
  if (path.split("/").some(s => s.startsWith("."))) return "hidden_path";
  if (!SUPPORTED.has(extensionOf(path))) return "unsupported_format";
  return size > LIMITS.fileBytes ? "too_large" : null;
}
export interface Totals { files: number; bytes: number; skipped: number; overFiles: boolean; overBytes: boolean }
export function totalsOf(items: ReadonlyArray<{ size: number; problem: FileProblem | null }>): Totals {
  let files = 0, bytes = 0, skipped = 0;
  for (const item of items) { if (item.problem === null) { files++; bytes += item.size; } else skipped++; }
  return { files, bytes, skipped, overFiles: files > LIMITS.jobFiles, overBytes: bytes > LIMITS.jobBytes };
}
export function formatBytes(n: number): string {
  if (n >= 1024 * MiB) return (n / (1024 * MiB)).toFixed(1) + " GiB";
  if (n >= MiB) return (n / MiB).toFixed(1) + " MB";
  if (n >= 1024) return Math.round(n / 1024) + " KB";
  return n + " B";
}
/** Default name: the top folder of the picked files, else the ZIP/file name without its extension. */
export function defaultUploadName(paths: readonly string[]): string {
  const first = paths[0];
  if (first === undefined) return "";
  const slash = first.indexOf("/");
  if (slash > 0) return first.slice(0, slash).slice(0, 100);
  const dot = first.lastIndexOf(".");
  return (dot > 0 ? first.slice(0, dot) : first).slice(0, 100);
}

// --- JobView ---------------------------------------------------------------------------------------------------------
export type JobState = "awaiting_upload" | "queued" | "collecting" | "uploading" | "importing" | "building" | "publishing" | "succeeded" | "failed" | "cancelled";
export type PhaseState = "pending" | "active" | "done" | "failed" | "skipped";
export type PhaseUnit = "docs" | "bytes" | "batches" | "files" | "steps";
export interface Phase { key: string; label: string; state: PhaseState; done: number; total: number; unit: PhaseUnit; skipped?: number }
export interface JobFile { fileId: string; relPath: string; size: number; received: number }
export interface Report { included: number; includedFiles?: string[]; omitted: Array<{ path: string; reason: string }>; skipped: Array<{ path: string; reason: string }> }
export interface JobView {
  jobId: string; name: string; sourceKind: "upload" | "dingtalk"; state: JobState; percent: number; phases: Phase[];
  kbId: string | null; kbRef: string | null; error: { code: string; phase: string } | null; report: Report | null;
  createdKb: boolean;
  discardRequested?: true;
  agentIds: string[]; boundAgentIds: string[]; files?: JobFile[]; stalled: boolean; createdAt: number; updatedAt: number;
  discoverable?: boolean;
}
const STATES: readonly string[] = ["awaiting_upload", "queued", "collecting", "uploading", "importing", "building", "publishing", "succeeded", "failed", "cancelled"];
const PHASE_STATES: readonly string[] = ["pending", "active", "done", "failed", "skipped"];
const UNITS: readonly string[] = ["docs", "bytes", "batches", "files", "steps"];
const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const strs = (v: unknown): string[] => Array.isArray(v) ? v.filter(str) : [];
const rows = (v: unknown): Array<{ path: string; reason: string }> => Array.isArray(v) ? v.flatMap(i => { const r = i as { path?: unknown; reason?: unknown } | null; return r && str(r.path) ? [{ path: r.path, reason: str(r.reason) ? r.reason : "" }] : []; }) : [];

/** Lenient read of one JobView; null when the essentials are missing. */
export function parseJob(raw: unknown): JobView | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || !str(r.jobId) || !str(r.name) || !STATES.includes(String(r.state))) return null;
  const phases: Phase[] = [];
  for (const item of Array.isArray(r.phases) ? r.phases : []) {
    const p = item as Record<string, unknown> | null;
    if (!p || !str(p.key) || !str(p.label) || !PHASE_STATES.includes(String(p.state)) || !UNITS.includes(String(p.unit))) return null;
    phases.push({ key: p.key, label: p.label, state: p.state as PhaseState, done: num(p.done) ? p.done : 0, total: num(p.total) ? p.total : 0, unit: p.unit as PhaseUnit, ...(num(p.skipped) && p.skipped > 0 ? { skipped: p.skipped } : {}) });
  }
  const e = r.error as { code?: unknown; phase?: unknown } | null;
  const rep = r.report as { included?: unknown; includedFiles?: unknown; omitted?: unknown; skipped?: unknown } | null;
  const files = Array.isArray(r.files) ? r.files.flatMap(i => { const f = i as Record<string, unknown> | null; return f && str(f.fileId) && str(f.relPath) && num(f.size) ? [{ fileId: f.fileId, relPath: f.relPath, size: f.size, received: num(f.received) ? f.received : 0 }] : []; }) : undefined;
  return {
    jobId: r.jobId, name: r.name, sourceKind: r.sourceKind === "dingtalk" ? "dingtalk" : "upload", state: r.state as JobState,
    percent: num(r.percent) ? Math.min(100, Math.round(r.percent)) : 0, phases,
    kbId: str(r.kbId) ? r.kbId : null, kbRef: str(r.kbRef) ? r.kbRef : null,
    createdKb: r.createdKb === true,
    ...(r.discardRequested === true ? { discardRequested: true } : {}),
    error: e && str(e.code) ? { code: e.code, phase: str(e.phase) ? e.phase : "" } : null,
    report: rep ? { included: num(rep.included) ? rep.included : 0, ...(Array.isArray(rep.includedFiles) ? { includedFiles: strs(rep.includedFiles) } : {}), omitted: rows(rep.omitted), skipped: rows(rep.skipped) } : null,
    agentIds: strs(r.agentIds), boundAgentIds: strs(r.boundAgentIds), ...(files ? { files } : {}), stalled: r.stalled === true,
    ...(r.discoverable === true ? { discoverable: true } : {}),
    createdAt: num(r.createdAt) ? r.createdAt : 0, updatedAt: num(r.updatedAt) ? r.updatedAt : 0,
  };
}
export function parseJobs(raw: unknown): JobView[] | null {
  const list = (raw as { jobs?: unknown } | null)?.jobs;
  if (!Array.isArray(list)) return null;
  const out: JobView[] = [];
  for (const item of list) { const job = parseJob(item); if (job) out.push(job); }
  return out;
}

export const isTerminal = (job: JobView) => job.state === "succeeded" || job.state === "failed" || job.state === "cancelled";
export const unboundAgents = (job: JobView) => job.agentIds.filter(id => !job.boundAgentIds.includes(id));
/** Succeeded jobs still owe the browser-side Agent association (95 → 100). */
export const bindingPending = (job: JobView) => job.state === "succeeded" && job.kbRef !== null && unboundAgents(job).length > 0;
/** Server percent is capped at 95; the last 5 belong to the association step. */
export function displayPercent(job: JobView): number {
  if (job.state === "succeeded") return unboundAgents(job).length === 0 ? 100 : Math.min(95, job.percent);
  return Math.min(95, job.percent);
}

export const PROBLEM_REASON: Record<string, string> = {
  sheet: "表格暂不支持", unsupported: "暂不支持的类型", no_permission: "无权限", too_large: "超过 16 MB", rate_limited: "钉钉限流",
  unsupported_format: "暂不支持的格式", hidden_path: "隐藏文件", invalid_path: "路径无效",
  timeout: "读取超时", failed: "读取失败", too_deep: "层级过深", node_limit: "节点数超限",
  conversion_timeout: "文档转换超时", scanned_pdf: "PDF 可提取文字不足，可能需要 OCR",
};
export const reasonText = (reason: string) => PROBLEM_REASON[reason] ?? reason;
export const listSkipText = (reason: string) => "子页列表" + reasonText(reason);

const PHASE_NAME: Record<string, string> = { collect: "读取钉钉文档", upload: "上传", import: "导入", build: "建立索引", publish: "发布" };
export const phaseName = (key: string, label: string) => label || PHASE_NAME[key] || key;
export function formatCount(phase: Phase): string {
  const { done, total, unit } = phase;
  if (unit === "bytes") return total > 0 ? formatBytes(done) + " / " + formatBytes(total) : "";
  if (total <= 0) return "";
  const suffix = unit === "docs" ? " 篇" : unit === "files" ? " 个文件" : unit === "batches" ? " 批" : " 步";
  return done + "/" + total + suffix;
}
export const ERROR_TEXT: Record<string, string> = {
  dws_login_required: "钉钉登录已失效，请重新登录后重试。",
  dingtalk_unavailable: "钉钉文档来源暂不可用。",
  spool_missing: "服务器上的已上传文件丢失，请取消后重新创建。",
  spool_changed: "已上传的文件被改动，请取消后重新创建。",
  nothing_to_import: "没有可收录的文档（全部被跳过或无法识别，明细见下）。",
  stage_failed: "知识库服务拒绝了这批文件。",
  knowloom_response_invalid: "KnowLoom 返回了无法识别的结果，稍后重试即可。",
  build_pins_stale: "构建期间内容发生变化，重试即可。",
  build_failed: "索引构建失败。",
  sharing_unavailable: "共享设置暂时无法保存，请重试；已上传的内容会保留。",
  candidate_unusable: "构建结果不可用。",
  activation_conflict: "发布时遇到并发修改，重试即可。",
  internal_error: "服务出现内部错误，稍后重试。",
};
const PHASE_TEXT: Record<string, string> = { collect: "读取钉钉文档", upload: "上传", import: "导入", build: "建立索引", publish: "发布" };
export const phaseOfError = (phase: string) => PHASE_TEXT[phase] ?? phase;
export const errorText = (code: string) => ERROR_TEXT[code] ?? ("出现未预期的错误（" + code + "）。");
export const STATE_TEXT: Record<JobState, string> = {
  awaiting_upload: "上传未完成", queued: "排队中", collecting: "创建中", uploading: "创建中", importing: "创建中", building: "创建中", publishing: "创建中",
  succeeded: "已完成", failed: "创建失败", cancelled: "已取消",
};

// --- DingTalk preview ------------------------------------------------------------------------------------------------
export interface DtNode { nodeId: string; title: string; type: string; includable: boolean; skipReason?: string; listSkip?: string; children?: DtNode[] }
export interface PreviewRoot { link: string; ok: boolean; error?: string; node?: DtNode }
export function parsePreview(raw: unknown): PreviewRoot[] | null {
  const roots = (raw as { roots?: unknown } | null)?.roots;
  if (!Array.isArray(roots)) return null;
  const node = (v: unknown, depth: number): DtNode | null => {
    const n = v as Record<string, unknown> | null;
    if (!n || !str(n.nodeId) || !str(n.title) || depth > 12) return null;
    const children = Array.isArray(n.children) ? n.children.flatMap(c => { const k = node(c, depth + 1); return k ? [k] : []; }) : undefined;
    return { nodeId: n.nodeId, title: n.title, type: str(n.type) ? n.type : "other", includable: n.includable === true, ...(str(n.skipReason) ? { skipReason: n.skipReason } : {}), ...(str(n.listSkip) ? { listSkip: n.listSkip } : {}), ...(children ? { children } : {}) };
  };
  return roots.flatMap(item => {
    const r = item as Record<string, unknown> | null;
    if (!r || !str(r.link)) return [];
    const n = r.node === undefined ? null : node(r.node, 0);
    return [{ link: r.link, ok: r.ok === true, ...(str(r.error) ? { error: r.error } : {}), ...(n ? { node: n } : {}) }];
  });
}
export const TYPE_TEXT: Record<string, string> = { doc: "文档", folder: "文件夹", space: "知识库空间", file: "文件", other: "其他" };
/** Includable documents under `node`, skipping excluded ids (and everything beneath an excluded folder or document). */
export function countSelection(roots: readonly PreviewRoot[], excluded: ReadonlySet<string>): { included: number; skipped: number } {
  let included = 0, skipped = 0;
  const walk = (n: DtNode) => {
    if (excluded.has(n.nodeId)) { skipped += leaves(n) + listSkips(n); return; }
    if (n.type === "folder" || n.type === "space") {
      if (!n.children || n.children.length === 0) { if (!n.includable) { skipped++; return; } }
    } else if (n.includable) included++; else skipped++;
    if (n.listSkip !== undefined) skipped++;
    if (n.children && n.children.length > 0) n.children.forEach(walk);
  };
  const leaves = (n: DtNode): number => ((n.type === "folder" || n.type === "space") ? 0 : 1) + (n.children ?? []).reduce((s, c) => s + leaves(c), 0);
  const listSkips = (n: DtNode): number => (n.listSkip === undefined ? 0 : 1) + (n.children ?? []).reduce((s, c) => s + listSkips(c), 0);
  for (const root of roots) if (root.ok && root.node) walk(root.node);
  return { included, skipped };
}
export function dingtalkDefaultName(roots: readonly PreviewRoot[]): string {
  for (const root of roots) if (root.ok && root.node) return root.node.title.slice(0, 100);
  return "";
}

// Duck-typed reads of an ApiError (core/errors.ts): code, status and the inert `extra` payload.
const asRow = (error: unknown) => (error !== null && typeof error === "object" ? error : {}) as { code?: unknown; status?: unknown; extra?: unknown };
export const errorCodeOf = (error: unknown): string => { const c = asRow(error).code; return typeof c === "string" ? c : ""; };
export const errorStatusOf = (error: unknown): number => { const s = asRow(error).status; return typeof s === "number" ? s : 0; };
export const errorExtraOf = (error: unknown): Record<string, unknown> => { const x = asRow(error).extra; return x !== null && typeof x === "object" ? x as Record<string, unknown> : {}; };
