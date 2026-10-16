import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** Fixed, UI-safe failure codes; the Console maps them to text and never sees OS error details. */
export type SkillRootErrorCode =
  | "skill_root_invalid_path" | "skill_root_missing" | "skill_root_not_directory"
  | "skill_root_symlink" | "skill_root_private" | "skill_root_duplicate";

export interface SkillRootEntry { id: string; label: string; path: string }
export interface SkillRootValidationOptions {
  /** Explicit trusted server mode wins; absent it, direct worker-side writes remain account scoped. */
  accountWorker?: boolean;
  /** A configured shared grant may not contain platform private state, including through an ancestor root. */
  sharedRoot?: boolean;
}

/** The parent propagates only its explicitly approved directories, never its complete settings. */
export const SHARED_SKILL_ROOTS_ENV = "VOXLOOM_SHARED_SKILL_ROOTS";
/** Same channel for the platform Skill link host whitelist (a JSON string array). */
export const SKILL_SOURCE_HOSTS_ENV = "VOXLOOM_SKILL_SOURCE_HOSTS";

/** Read the trusted parent snapshot. Malformed or no-longer-safe grants fail closed. */
export function readSharedSkillRoots(): SkillRootEntry[] {
  const platformRoot = process.env.VOXLOOM_PLATFORM_ROOT;
  const snapshot = process.env[SHARED_SKILL_ROOTS_ENV];
  if (!platformRoot || !isAbsolute(platformRoot) || resolve(platformRoot) !== platformRoot || !snapshot || snapshot.length > 32_768) return [];
  try {
    const entries: unknown = JSON.parse(snapshot);
    if (!Array.isArray(entries) || entries.length > 16) return [];
    const ids = new Set<string>(), paths = new Set<string>();
    const roots: SkillRootEntry[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join(",") !== "id,label,path") return [];
      const { id, label, path } = entry as Record<string, unknown>;
      if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(id) || typeof label !== "string" ||
          label.trim() !== label || label.length < 1 || label.length > 60 || typeof path !== "string" || ids.has(id) || paths.has(path)) return [];
      ids.add(id); paths.add(path);
      if (skillRootFailure(platformRoot, path, { accountWorker: false, sharedRoot: true }) === null) roots.push({ id, label, path });
    }
    return roots;
  } catch { return []; }
}

export class SkillRootError extends Error {
  constructor(readonly code: SkillRootErrorCode, readonly index: number) {
    super(code);
    this.name = "SkillRootError";
  }
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

/**
 * Platform-configured roots stay outside the data directory. Account-configured roots stay inside only that
 * account's projects tree, so a shared source cannot expose private state, other Agents' sources or other tenants.
 * Both policies reject symlink ancestors; the catalog revalidates on every use because paths can change later.
 * Returns null when valid.
 */
export function skillRootFailure(dataRoot: string, path: string, options: SkillRootValidationOptions = {}): SkillRootErrorCode | null {
  if (!isAbsolute(path) || path.length > 1024 || /[\u0000-\u001f\u007f]/u.test(path) || resolve(path) !== path) {
    return "skill_root_invalid_path";
  }
  if (options.accountWorker ?? process.env.VOXLOOM_ACCOUNT_WORKER === "1") {
    // Compare with the literal projects child before inspecting the filesystem: a symlink cannot redefine this grant.
    if (!inside(join(resolve(dataRoot), "projects"), path)) return "skill_root_private";
  } else {
    const roots = [resolve(dataRoot)];
    try { roots.push(realpathSync(dataRoot)); } catch { /* data root not created yet */ }
    if (roots.some(root => inside(root, path) || (options.sharedRoot === true && inside(path, root)))) return "skill_root_private";
  }
  let current = parse(path).root;
  const parts = path.slice(current.length).split(sep).filter(Boolean);
  try {
    for (let index = 0; index < parts.length; index++) {
      current = join(current, parts[index]!);
      const stat = lstatSync(current);
      // lstat sees the link itself; realpath catches aliases such as a mount-level indirection.
      if (stat.isSymbolicLink() || realpathSync(current) !== current) return "skill_root_symlink";
      if (!stat.isDirectory()) return "skill_root_not_directory";
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "skill_root_missing" : code === "ENOTDIR" ? "skill_root_not_directory" : "skill_root_invalid_path";
  }
  return null;
}

/** Validate a whole replacement list; throws SkillRootError carrying the index of the first offending row. */
export function assertSkillRoots(dataRoot: string, roots: readonly SkillRootEntry[], options: SkillRootValidationOptions = {}): void {
  const ids = new Set<string>(), paths = new Set<string>();
  roots.forEach((root, index) => {
    if (ids.has(root.id) || paths.has(root.path)) throw new SkillRootError("skill_root_duplicate", index);
    ids.add(root.id); paths.add(root.path);
    const code = skillRootFailure(dataRoot, root.path, { ...options, sharedRoot: true });
    if (code !== null) throw new SkillRootError(code, index);
  });
}
