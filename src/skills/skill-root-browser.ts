import { lstatSync, opendirSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { skillRootFailure, type SkillRootValidationOptions } from "../config/skill-roots.ts";

export interface SkillRootBrowserRoot { label: string; path: string }
export interface SkillRootBrowseResult {
  path: string;
  parentPath: string | null;
  roots: SkillRootBrowserRoot[];
  directories: Array<{ name: string; path: string }>;
  complete: boolean;
  status: "ready" | "empty" | "missing" | "unreadable";
}
export interface SkillRootBrowserOptions extends SkillRootValidationOptions {
  path?: string;
  signal?: AbortSignal;
  /** Trusted shortcut labels; validation still controls every listed and requested path. */
  roots?: readonly SkillRootBrowserRoot[];
}
export class SkillRootBrowseError extends Error {
  constructor(readonly code: "invalid_request" | "skill_root_private" | "skill_root_symlink" | "request_cancelled" | "operator_required", readonly status: number) { super(code); this.name = "SkillRootBrowseError"; }
}
function canonical(path: string): boolean { return path.length > 0 && path.length <= 1024 && isAbsolute(path) && resolve(path) === path && !/[\u0000-\u001f\u007f]/u.test(path); }
export function parseSkillRootBrowseQuery(query: URLSearchParams): string | undefined {
  if ([...query.keys()].some(key => key !== "path") || query.getAll("path").length > 1) throw new SkillRootBrowseError("invalid_request", 400);
  const path = query.get("path"); if (path === null) return undefined;
  if (!canonical(path)) throw new SkillRootBrowseError("invalid_request", 400); return path;
}
function cancelled(signal?: AbortSignal) { if (signal?.aborted) throw new SkillRootBrowseError("request_cancelled", 499); }
function sameDirectory(before: Stats, after: Stats): boolean { return before.dev === after.dev && before.ino === after.ino && after.isDirectory(); }

/** Directory names only: never opens Skill files, creates directories or changes settings. */
export async function browseSkillRootDirectories(dataRoot: string, options: SkillRootBrowserOptions = {}): Promise<SkillRootBrowseResult> {
  if (options.accountWorker === true || process.env.VOXLOOM_ACCOUNT_WORKER === "1") throw new SkillRootBrowseError("operator_required", 403);
  cancelled(options.signal);
  const fallback = { label: "Home", path: process.env.HOME || homedir() };
  const path = options.path ?? fallback.path; if (!canonical(path)) throw new SkillRootBrowseError("invalid_request", 400);
  const validate = (candidate: string) => skillRootFailure(dataRoot, candidate, options);
  const roots: SkillRootBrowserRoot[] = [], seen = new Set<string>();
  for (const root of [...(options.roots ?? []), fallback]) {
    if (seen.has(root.path) || validate(root.path) !== null) continue;
    seen.add(root.path); roots.push({ label: root.label, path: root.path });
  }
  const parent = dirname(path), parentPath = parent !== path && validate(parent) === null ? parent : null;
  const result: SkillRootBrowseResult = { path, parentPath, roots, directories: [], complete: true, status: "ready" };
  const failure = validate(path);
  if (failure === "skill_root_private" || failure === "skill_root_symlink") throw new SkillRootBrowseError(failure, 403);
  if (failure !== null) return { ...result, complete: failure === "skill_root_missing", status: failure === "skill_root_missing" ? "missing" : "unreadable" };
  let handle: ReturnType<typeof opendirSync> | undefined;
  try {
    const before = lstatSync(path);
    const unchanged = () => validate(path) === null && sameDirectory(before, lstatSync(path));
    if (!unchanged()) return { ...result, complete: false, status: "unreadable" };
    handle = opendirSync(path, { bufferSize: 1 });
    result.complete = false;
    // Reserve before every read. At the exact bound, EOF remains unknown.
    for (let read = 0; read < 2000; read++) {
      await new Promise<void>(resume => setImmediate(resume)); cancelled(options.signal);
      if (!unchanged()) return { ...result, directories: [], complete: false, status: "unreadable" };
      const entry = handle.readSync();
      if (entry === null) { result.complete = true; break; }
      const candidate = join(path, entry.name);
      if (entry.isDirectory() && validate(candidate) === null) result.directories.push({ name: entry.name, path: candidate });
    }
    cancelled(options.signal);
    if (!unchanged()) return { ...result, directories: [], complete: false, status: "unreadable" };
    result.directories.sort((left, right) => left.name.localeCompare(right.name, "en"));
    result.status = result.complete && !result.directories.length ? "empty" : "ready";
    return result;
  } catch (error) {
    if (error instanceof SkillRootBrowseError) throw error;
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { ...result, directories: [], complete: missing, status: missing ? "missing" : "unreadable" };
  } finally { try { handle?.closeSync(); } catch { /* Closing cannot expose filesystem errors. */ } }
}
