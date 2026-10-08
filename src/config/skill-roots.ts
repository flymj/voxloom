import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** Fixed, UI-safe failure codes; the Console maps them to text and never sees OS error details. */
export type SkillRootErrorCode =
  | "skill_root_invalid_path" | "skill_root_missing" | "skill_root_not_directory"
  | "skill_root_symlink" | "skill_root_private" | "skill_root_duplicate";

export interface SkillRootEntry { id: string; label: string; path: string }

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
 * Validate one administrator-configured Skill root. Everything under the VoxLoom data root is private (registry,
 * credentials, run state, other Agents' sources), so it is refused wholesale rather than enumerating files; the
 * catalog re-checks its finer deny list on every request because the filesystem can change after configuration.
 * Returns null when valid.
 */
export function skillRootFailure(dataRoot: string, path: string): SkillRootErrorCode | null {
  if (!isAbsolute(path) || path.length > 1024 || /[\u0000-\u001f\u007f]/u.test(path) || resolve(path) !== path) {
    return "skill_root_invalid_path";
  }
  const roots = [resolve(dataRoot)];
  try { roots.push(realpathSync(dataRoot)); } catch { /* data root not created yet */ }
  if (roots.some(root => inside(root, path))) return "skill_root_private";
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
export function assertSkillRoots(dataRoot: string, roots: readonly SkillRootEntry[]): void {
  const ids = new Set<string>(), paths = new Set<string>();
  roots.forEach((root, index) => {
    if (ids.has(root.id) || paths.has(root.path)) throw new SkillRootError("skill_root_duplicate", index);
    ids.add(root.id); paths.add(root.path);
    const code = skillRootFailure(dataRoot, root.path);
    if (code !== null) throw new SkillRootError(code, index);
  });
}
