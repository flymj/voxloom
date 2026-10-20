/**
 * R12 repository cache hygiene. Checkouts under `<agent home>/projects/` are a cache: nothing in the registry points at
 * them. A host-side tick (the hourly workspace-maintenance tick, not Dream) removes checkouts that were not used for
 * `maxAgeDays`, then the least recently used ones until the total is under `maxBytes`. A checkout with uncommitted
 * changes (`git status --porcelain` non-empty, or not answerable) is never removed.
 */
import { lstatSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import type { VoxLoomPaths } from "../config/paths.ts";
import { gitRead, listRepoCheckouts, type RepoCheckout } from "./git-policy.ts";

export interface RepoCachePolicy {
  /** Total size limit across every Agent home of this process; 0 disables the size rule. */
  maxBytes: number;
  /** Idle age limit in days; 0 disables the age rule. */
  maxAgeDays: number;
}

export interface WorkspacePruned {
  agentId: string;
  repo: string;
  bytes: number;
  reason: "age" | "size";
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const SIZE_WALK_LIMIT = 2_000_000;

/** Total bytes of regular files below `dir`; symlinks are counted as links, never followed. */
export function directoryBytes(dir: string): number {
  let total = 0;
  let seen = 0;
  const walk = (path: string): void => {
    let entries: string[];
    try { entries = readdirSync(path); } catch { return; }
    for (const name of entries) {
      if (seen++ > SIZE_WALK_LIMIT) return;
      const child = join(path, name);
      let stat;
      try { stat = lstatSync(child); } catch { continue; }
      if (stat.isDirectory()) walk(child);
      else total += stat.size;
    }
  };
  walk(dir);
  return total;
}

/**
 * Last use: the newest mtime of the checkout directory and git's bookkeeping files, and the atime of `.git/HEAD` and
 * `.git/index` (any git command in the checkout reads them). Directory atimes are ignored on purpose: listing a
 * directory, which this pass does itself, would otherwise make every checkout look freshly used.
 */
export function checkoutLastUsedMs(path: string): number {
  let latest = 0;
  const mtimeOnly = [path, join(path, ".git"), join(path, ".git", "FETCH_HEAD"), join(path, ".git", "logs", "HEAD")];
  const touched = [join(path, ".git", "HEAD"), join(path, ".git", "index")];
  for (const candidate of [...mtimeOnly, ...touched]) {
    try {
      const stat = statSync(candidate);
      latest = Math.max(latest, stat.mtimeMs, touched.includes(candidate) ? stat.atimeMs : 0);
    } catch { /* absent */ }
  }
  return latest;
}

/** Dirty means: uncommitted changes, or git could not say (then it is kept). */
export function checkoutIsDirty(path: string): boolean {
  const status = gitRead(path, ["status", "--porcelain"], 20_000);
  return status === null || status.trim() !== "";
}

interface Candidate extends RepoCheckout {
  agentId: string;
  projectsDir: string;
  bytes: number;
  lastUsedMs: number;
}

function removeCheckout(candidate: Candidate): boolean {
  try {
    // Never follow a link out of the Agent home: the checkout must resolve to itself below its projects directory.
    if (lstatSync(candidate.path).isSymbolicLink()) return false;
    const real = realpathSync(candidate.path);
    const root = realpathSync(candidate.projectsDir);
    if (real === root || !real.startsWith(root + sep)) return false;
    rmSync(real, { recursive: true, force: true });
    // Drop the now-empty <host>/<org> parents, never the projects directory itself.
    for (let parent = dirname(real); parent !== root && parent.startsWith(root + sep); parent = dirname(parent)) {
      try { rmdirSync(parent); } catch { break; }
    }
    return true;
  } catch { return false; }
}

/** One pass over every Agent home. Returns what was removed; each removal is also reported through `log`. */
export function pruneRepoCaches(input: {
  paths: Pick<VoxLoomPaths, "agentHomesDir">;
  policy: RepoCachePolicy;
  now: number;
  log?: (event: { kind: "workspace.pruned" } & WorkspacePruned) => void;
}): WorkspacePruned[] {
  const log = input.log ?? ((event) => console.info(JSON.stringify(event)));
  const candidates: Candidate[] = [];
  let homes: string[] = [];
  try { homes = readdirSync(input.paths.agentHomesDir); } catch { return []; }
  for (const agentId of homes.sort()) {
    const projectsDir = join(input.paths.agentHomesDir, agentId, "projects");
    for (const checkout of listRepoCheckouts(projectsDir)) {
      candidates.push({ ...checkout, agentId, projectsDir, bytes: directoryBytes(checkout.path), lastUsedMs: checkoutLastUsedMs(checkout.path) });
    }
  }
  const removed: WorkspacePruned[] = [];
  const alive = new Set(candidates);
  const dirty = new Map<Candidate, boolean>();
  const isDirty = (candidate: Candidate): boolean => {
    let value = dirty.get(candidate);
    if (value === undefined) { value = checkoutIsDirty(candidate.path); dirty.set(candidate, value); }
    return value;
  };
  const drop = (candidate: Candidate, reason: WorkspacePruned["reason"]): void => {
    if (isDirty(candidate) || !removeCheckout(candidate)) return;
    alive.delete(candidate);
    const event: WorkspacePruned = { agentId: candidate.agentId, repo: candidate.relative, bytes: candidate.bytes, reason };
    removed.push(event);
    try { log({ kind: "workspace.pruned", ...event }); } catch { /* logging never blocks the tick */ }
  };
  if (input.policy.maxAgeDays > 0) {
    const cutoff = input.now - input.policy.maxAgeDays * DAY_MS;
    for (const candidate of [...candidates].sort((a, b) => a.lastUsedMs - b.lastUsedMs)) {
      if (candidate.lastUsedMs < cutoff) drop(candidate, "age");
    }
  }
  if (input.policy.maxBytes > 0) {
    let total = [...alive].reduce((sum, candidate) => sum + candidate.bytes, 0);
    for (const candidate of [...alive].sort((a, b) => a.lastUsedMs - b.lastUsedMs)) {
      if (total <= input.policy.maxBytes) break;
      drop(candidate, "size");
      if (!alive.has(candidate)) total -= candidate.bytes;
    }
  }
  return removed;
}
