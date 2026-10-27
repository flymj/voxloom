import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join, sep } from "node:path";

export const MiB = 1024 * 1024;
export const LIMITS = {
  jobBytes: 1024 * MiB,
  jobFiles: 5000,
  fileBytes: 16 * MiB,
  chunkBytes: 1 * MiB,
  diskMargin: 1024 * MiB,
  /** KnowLoom: 64 MiB per stage counted on UPLOADED bytes (a stored ZIP expands 1:1), 256 uploads, 256 entries. ~10% margin. */
  stageBytes: 57 * MiB,
  stageEntries: 230,
  /** KnowLoom: a single upload (our batch ZIP) is capped at 16 MiB, and it is an exact figure, so no margin. */
  uploadBytes: 16 * MiB,
  jobsPerAccount: 1,
  jobsGlobal: 4,
  failedSpoolMs: 7 * 24 * 3600 * 1000,
} as const;

const KNOWLOOM_DOCS = [".pdf", ".md", ".doc", ".docx", ".xlsx", ".html", ".htm"];
// Mirrors knowloom core/code/languages.py CODE_FORMATS.
const KNOWLOOM_CODE = [".py", ".pyi", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".go", ".java", ".rs", ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh",
  ".rb", ".php", ".swift", ".kt", ".kts", ".scala", ".cs", ".sh", ".bash", ".zsh", ".sql", ".yaml", ".yml", ".toml", ".json", ".proto", ".css", ".scss",
  ".vue", ".lua", ".r", ".graphql"];
// Single place to widen once KnowLoom accepts them (until then it reports them as omissions, which is harmless).
const PENDING_KNOWLOOM = [".txt", ".markdown"];
export const SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set([...KNOWLOOM_DOCS, ...KNOWLOOM_CODE, ...PENDING_KNOWLOOM]);

export type PathProblem = "invalid_path" | "hidden_path" | "unsupported_format";

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

/** Normalizes a browser-supplied relative path. Never returns anything that could escape the spool. */
export function normalizeRelPath(raw: unknown): { ok: true; path: string } | { ok: false; reason: PathProblem } {
  if (typeof raw !== "string" || raw === "" || Buffer.byteLength(raw) > 1024) return { ok: false, reason: "invalid_path" };
  const path = raw.replace(/\\/gu, "/");
  if (path.startsWith("/") || /^[A-Za-z]:/u.test(path)) return { ok: false, reason: "invalid_path" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(path)) return { ok: false, reason: "invalid_path" };
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || Buffer.byteLength(segment) > 255) return { ok: false, reason: "invalid_path" };
  }
  if (segments.some(segment => segment.startsWith("."))) return { ok: false, reason: "hidden_path" };
  // KnowLoom rejects ':' in archive member names.
  return { ok: true, path: segments.map(segment => segment.replace(/:/gu, "_")).join("/") };
}

export function classifyFile(relPath: string): PathProblem | null {
  const normal = normalizeRelPath(relPath);
  if (!normal.ok) return normal.reason;
  const ext = extensionOf(normal.path);
  return ext === ".zip" || SUPPORTED_EXTENSIONS.has(ext) ? null : "unsupported_format";
}

export function spoolRoot(dataRoot: string): string { return join(dataRoot, "knowledge-imports", "spool"); }
export function jobSpoolDir(dataRoot: string, accountId: string, jobId: string): string { return join(spoolRoot(dataRoot), accountId, jobId); }

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("spool_not_directory");
}

/** Creates the job's spool directories (0700); `files/` holds the uploaded tree. */
export function createJobSpool(dataRoot: string, accountId: string, jobId: string): string {
  ensureDir(join(dataRoot, "knowledge-imports"));
  ensureDir(spoolRoot(dataRoot));
  ensureDir(join(spoolRoot(dataRoot), accountId));
  const dir = jobSpoolDir(dataRoot, accountId, jobId);
  ensureDir(dir);
  ensureDir(join(dir, "files"));
  return dir;
}

export function spoolFilePath(spoolDir: string, relPath: string): string {
  const normal = normalizeRelPath(relPath);
  if (!normal.ok) throw new Error("invalid_path");
  return join(spoolDir, "files", ...normal.path.split("/"));
}

/** Creates parent directories (0700, symlink-checked) below `files/`. */
function ensureParent(spoolDir: string, relPath: string): void {
  let current = join(spoolDir, "files");
  for (const part of relPath.split("/").slice(0, -1)) {
    current = join(current, part);
    if (!existsSync(current)) mkdirSync(current, { mode: 0o700 });
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("spool_not_directory");
  }
}

/** Positional write into a spool file (0600, never through a symlink). `relPath` must already be normalized. */
export function writeSpoolChunk(spoolDir: string, relPath: string, offset: number, data: Uint8Array): void {
  ensureParent(spoolDir, relPath);
  const fd = openSync(spoolFilePath(spoolDir, relPath), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not_a_file");
    let done = 0;
    while (done < data.length) done += writeSync(fd, data, done, data.length - done, offset + done);
  } finally { closeSync(fd); }
}

export function removeTree(path: string): void {
  try { rmSync(path, { recursive: true, force: true }); } catch { /* best effort */ }
}

export function removeSpoolFile(spoolDir: string, relPath: string): void {
  try { rmSync(spoolFilePath(spoolDir, relPath), { force: true }); } catch { /* best effort */ }
}

/** Every job directory under the spool root. */
export function listSpoolJobs(dataRoot: string): Array<{ accountId: string; jobId: string; dir: string }> {
  const root = spoolRoot(dataRoot);
  if (!existsSync(root)) return [];
  const result: Array<{ accountId: string; jobId: string; dir: string }> = [];
  for (const account of readdirSync(root)) {
    const accountDir = root + sep + account;
    try {
      for (const job of readdirSync(accountDir)) result.push({ accountId: account, jobId: job, dir: join(accountDir, job) });
    } catch { /* not a directory */ }
  }
  return result;
}
