/**
 * Task-file seeding for scheduled workspaces. The parent names relative files it believes the creating conversation
 * produced; the executor copies them from that run's own workspace into the schedule's workspace before any run.
 * Existing files are never overwritten: an operator edit in the task directory stays authoritative.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

export const WORKSPACE_SEED_MAX_FILES = 16;
/** One spec-sized file; larger files are not task contracts and are skipped. */
export const WORKSPACE_SEED_MAX_BYTES = 512 * 1024;
const MAX_PATH_LENGTH = 512;
const NAME = /^[A-Za-z0-9._-]+$/u;

export function isSafeWorkspaceSeedPath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\u0000")) return false;
  const parts = path.split("/");
  if (parts.length > 8) return false;
  return parts.every(part => part !== "" && part !== "." && part !== ".." && NAME.test(part));
}

export interface WorkspaceSeedInput { sourceDir: string; targetDir: string; files: readonly string[] }

/** Resolves the destination through real directories only: an existing symlinked component can never redirect a write. */
function safeDestination(root: string, relativePath: string): string | null {
  const parts = relativePath.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      try { mkdirSync(current, { mode: 0o700 }); } catch { return null; }
    }
    try { if (!realpathSync(current).startsWith(`${root}${sep}`)) return null; } catch { return null; }
  }
  const target = join(current, parts[parts.length - 1]!);
  try { if (lstatSync(target).isSymbolicLink()) return null; } catch { /* absent is the expected case */ }
  return target;
}

/** Returns the relative paths actually copied; missing, unsafe, oversized and already-present files are skipped. */
export function seedWorkspaceFiles(input: WorkspaceSeedInput): string[] {
  let sourceRoot: string, targetRoot: string;
  try { sourceRoot = realpathSync(input.sourceDir); targetRoot = realpathSync(input.targetDir); } catch { return []; }
  const copied: string[] = [];
  const seen = new Set<string>();
  for (const relativePath of input.files) {
    if (copied.length >= WORKSPACE_SEED_MAX_FILES) break;
    if (seen.has(relativePath) || !isSafeWorkspaceSeedPath(relativePath)) continue;
    seen.add(relativePath);
    const source = join(sourceRoot, ...relativePath.split("/"));
    let stat;
    try { stat = lstatSync(source); } catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > WORKSPACE_SEED_MAX_BYTES) continue;
    let real: string;
    try { real = realpathSync(source); } catch { continue; }
    if (!(real.startsWith(`${sourceRoot}${sep}`))) continue;
    const target = safeDestination(targetRoot, relativePath);
    if (target === null || existsSync(target)) continue;
    let body: Buffer;
    try { body = readFileSync(real); } catch { continue; }
    try {
      writeFileSync(target, body, { mode: 0o600, flag: "wx" });
      copied.push(relativePath);
    } catch { /* a concurrent writer won the race; keep it */ }
  }
  return copied;
}
