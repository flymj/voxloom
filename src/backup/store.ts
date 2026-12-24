// What voxloom keeps about accounts, Agents and conversations, set aside before a different version of it opens the data directory.
// Lives in `<root>/backups/<id>/`: `backup.json` and, in `data/`, plain copies at their old places. Nobody may use the directory meanwhile.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { constants, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, unlinkSync, utimesSync, writeSync, fsyncSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BUILD_INFO } from "../build-info.ts";
import { REGISTRY_SCHEMA_VERSION } from "../storage/registry.ts";

export const BACKUPS_DIR = "backups";
const STAMP = join("control", "last-build.json");
const LOCAL_KEY = join("control", "local-key.json");
const RESTORING = join(BACKUPS_DIR, "restoring.json");
const META = "backup.json";
const PARTIAL = ".partial";
const SPARE_BYTES = 200 * 1024 * 1024;
const FIRST_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
export const BACKUP_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/u;

/** Belongs to a process, or says something about this directory rather than about its content. */
const TOP_LEVEL_SKIP = new Set([BACKUPS_DIR, "migration", "up.lock", "endpoint.json"]);
/**
 * Not copied, and left as they are by a restore: files of the Agents and the person, files that were delivered or uploaded once and never
 * change, and what is made again when missing. An upgrade does not touch them, and they can be many times the size of the rest.
 */
const LEFT_ALONE = new Set(["workspaces", "agent-homes", "projects", "home", "artifacts", "uploads", "personal-inbound-files", "tmp", "logs", "runtime-pack"]);

export class BackupError extends Error {}
export interface Build { version: string; revision: string }
export interface BackupInfo {
  id: string;
  at: number;
  /** `upgrade`: before another version opened the data. `restore`: what a restore replaced. */
  reason: "upgrade" | "restore";
  /** Which build used the data last; null for one from before backups existed. */
  from: Build | null;
  bytes: number;
}
export interface Skipped { at: number; neededBytes: number; freeBytes: number }
/** `key` names the local key of the last start; a voxloom that knows nothing of this file changes that key as well. */
interface Stamp extends Build { v: 1; key: string | null; skipped?: Skipped }
export type OnProgress = (bytes: number, total: number) => void;

export const thisBuild = (): Build => ({ version: BUILD_INFO.version, revision: BUILD_INFO.voxloomSourceRevision });

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
  } catch { return null; }
}
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`, fd = openSync(temp, "wx", 0o600);
  try { writeSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}
const localKey = (root: string): string | null => { const id = readJson(join(root, LOCAL_KEY))?.tokenId; return typeof id === "string" ? id : null; };
function readStamp(root: string): Stamp | null {
  const value = readJson(join(root, STAMP));
  return value?.v === 1 && typeof value.version === "string" && typeof value.revision === "string" ? value as unknown as Stamp : null;
}

/** Says that this build has the data now. Called again once the local key was changed. */
export function stampBuild(root: string, build: Build = thisBuild(), skipped = readStamp(root)?.skipped): void {
  writeJson(join(root, STAMP), { v: 1, ...build, key: localKey(root), ...(skipped === undefined ? {} : { skipped }) } satisfies Stamp);
}

/** Paths below `root` that a backup holds, directories before their content. Sockets and pipes are left out. */
function statePaths(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, holder: boolean): void => {
    for (const name of readdirSync(join(root, dir)).sort()) {
      if ((dir === "" && TOP_LEVEL_SKIP.has(name)) || (holder && LEFT_ALONE.has(name))) continue;
      const path = dir === "" ? name : `${dir}/${name}`, stat = lstatSync(join(root, path));
      if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink()) continue;
      found.push(path);
      // Accounts and the executor have a data directory of their own in this one.
      if (stat.isDirectory()) walk(path, path === "local-executor" || dir === "users");
    }
  };
  walk("", true);
  return found;
}
const sizeOf = (root: string, paths: readonly string[]): number => paths.reduce((sum, path) => { const stat = lstatSync(join(root, path)); return sum + (stat.isFile() ? stat.size : 0); }, 0);

/** Folders of installed plugins are read-only. */
function removeTree(path: string): void {
  const open = (dir: string): void => {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) open(join(dir, entry.name));
  };
  if (!existsSync(path)) return;
  if (lstatSync(path).isDirectory()) open(path);
  rmSync(path, { recursive: true, force: true });
}

async function copyPaths(from: string, to: string, paths: readonly string[], onProgress?: OnProgress): Promise<number> {
  const total = sizeOf(from, paths), dirs: string[] = [];
  let done = 0;
  onProgress?.(0, total);
  for (const path of paths) {
    const source = join(from, path), target = join(to, path), stat = lstatSync(source);
    if (stat.isDirectory()) {
      if (!existsSync(target)) mkdirSync(target, { mode: 0o700 }); else chmodSync(target, 0o700);
      dirs.push(path);
    } else if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
    else {
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if (statSync(target).size !== stat.size) throw new BackupError(`${path} was not copied completely`);
      chmodSync(target, stat.mode & 0o777);
      utimesSync(target, stat.atime, stat.mtime);
      done += stat.size;
      onProgress?.(done, total);
    }
  }
  for (const path of dirs.reverse()) chmodSync(join(to, path), lstatSync(join(from, path)).mode & 0o777);
  return total;
}

/** Bytes that are missing for a copy, or 0. File systems that share the blocks of a copy (APFS, Btrfs, XFS) need none. */
async function missingSpace(root: string, bytes: number): Promise<Omit<Skipped, "at"> | null> {
  const disk = statfsSync(root), freeBytes = disk.bavail * disk.bsize, neededBytes = bytes + SPARE_BYTES;
  if (freeBytes >= neededBytes) return null;
  const probe = join(root, BACKUPS_DIR, `probe${PARTIAL}`);
  try {
    await copyFile(join(root, "registry.sqlite"), probe, constants.COPYFILE_FICLONE_FORCE);
    return null;
  } catch { return { neededBytes, freeBytes }; } finally { rmSync(probe, { force: true }); }
}

export function listBackups(root: string): BackupInfo[] {
  const dir = join(root, BACKUPS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => BACKUP_ID.test(name)).flatMap(id => {
    const value = readJson(join(dir, id, META));
    return value?.v === 1 ? [{ id, at: value.at, reason: value.reason, from: value.from, bytes: value.bytes } as BackupInfo] : [];
  }).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}
export const skippedBackup = (root: string): Skipped | null => readStamp(root)?.skipped ?? null;

export function deleteBackup(root: string, id: string): void {
  if (!BACKUP_ID.test(id) || !listBackups(root).some(backup => backup.id === id)) throw new BackupError(`there is no backup ${id}`);
  if (readJson(join(root, RESTORING))?.id === id) throw new BackupError("this backup is being restored");
  removeTree(join(root, BACKUPS_DIR, id));
}

/** Keeps the two newest and, for 90 days, the oldest: that one is from before a series of upgrades. */
function prune(root: string, now: number, keep?: string): void {
  const upgrades = listBackups(root), oldest = upgrades.at(-1);
  for (const [index, backup] of upgrades.entries()) {
    if (index < 2 || backup.id === keep || (backup === oldest && now - backup.at < FIRST_KEPT_MS)) continue;
    removeTree(join(root, BACKUPS_DIR, backup.id));
  }
}

async function makeBackup(root: string, reason: BackupInfo["reason"], paths: readonly string[], now: number, onProgress?: OnProgress): Promise<BackupInfo> {
  const stamp = new Date(now).toISOString().replace(/[-:]/gu, "").replace("T", "-").slice(0, 15);
  const id = `${stamp}-${randomBytes(3).toString("hex")}`, dir = join(root, BACKUPS_DIR, id), partial = `${dir}${PARTIAL}`;
  const last = readStamp(root), unchanged = last !== null && last.key === localKey(root);
  mkdirSync(join(partial, "data"), { recursive: true, mode: 0o700 });
  try {
    const bytes = await copyPaths(root, join(partial, "data"), paths, onProgress);
    const info: BackupInfo = { id, at: now, reason, from: unchanged ? { version: last.version, revision: last.revision } : null, bytes };
    writeJson(join(partial, META), { v: 1, ...info });
    renameSync(partial, dir);
    return info;
  } catch (error) { removeTree(partial); throw error; }
}
function removePartials(root: string): void {
  const dir = join(root, BACKUPS_DIR);
  if (existsSync(dir)) for (const name of readdirSync(dir)) if (name.endsWith(PARTIAL)) removeTree(join(dir, name));
}

/** Whether opening the registry changes it in a way that older versions cannot read. */
function registryWillChange(root: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(join(root, "registry.sqlite"), { readonly: true });
    return (db.query("SELECT version FROM schema_meta WHERE singleton=1").get() as { version: number }).version < REGISTRY_SCHEMA_VERSION;
  } catch { return true; } finally { db?.close(); }
}

/**
 * Called by whoever holds the instance lock, before anything is opened. Finishes a restore that was interrupted, then copies the state when the
 * data was last used by another build. Without room for the copy it goes on, unless older versions could not read the data afterwards.
 */
export async function backupBeforeUpgrade(root: string, options: { build?: Build; now?: number; onProgress?: OnProgress; missing?: typeof missingSpace } = {}): Promise<BackupInfo | Skipped | null> {
  const build = options.build ?? thisBuild(), now = options.now ?? Date.now();
  removePartials(root);
  await finishRestore(root, build, options.onProgress);
  if (!existsSync(join(root, "registry.sqlite"))) return null;
  const last = readStamp(root);
  if (last !== null && last.version === build.version && last.revision === build.revision && last.key === localKey(root)) return null;
  const paths = statePaths(root);
  mkdirSync(join(root, BACKUPS_DIR), { recursive: true, mode: 0o700 });
  const missing = await (options.missing ?? missingSpace)(root, sizeOf(root, paths));
  if (missing !== null) {
    const gigabytes = (bytes: number): string => (bytes / 1e9).toFixed(1);
    if (registryWillChange(root)) throw new BackupError(`not enough disk space for the backup that is made before an upgrade: ${gigabytes(missing.neededBytes)} GB needed, ${gigabytes(missing.freeBytes)} GB free. Nothing was changed. Free some space, then start again`);
    const skipped = { at: now, ...missing };
    stampBuild(root, build, skipped);
    return skipped;
  }
  const made = await makeBackup(root, "upgrade", paths, now, options.onProgress);
  writeJson(join(root, STAMP), { v: 1, ...build, key: localKey(root) } satisfies Stamp);
  prune(root, now);
  return made;
}

/** Puts a backup back. What it replaces becomes a backup too. The caller holds the instance lock. */
export async function restoreBackup(root: string, id: string, options: { now?: number; onProgress?: OnProgress; missing?: typeof missingSpace } = {}): Promise<{ replaced: BackupInfo }> {
  removePartials(root);
  await finishRestore(root, thisBuild());
  const chosen = listBackups(root).find(backup => backup.id === id);
  if (chosen === undefined) throw new BackupError(`there is no backup ${id}`);
  const now = options.now ?? Date.now(), paths = statePaths(root);
  if (await (options.missing ?? missingSpace)(root, sizeOf(root, paths) + chosen.bytes) !== null) throw new BackupError("not enough disk space to restore. Nothing was changed");
  const replaced = await makeBackup(root, "restore", paths, now);
  writeJson(join(root, RESTORING), { id });
  await finishRestore(root, thisBuild(), options.onProgress);
  prune(root, now, id);
  return { replaced };
}

/** Can be repeated from the start until it is through. */
async function finishRestore(root: string, build: Build, onProgress?: OnProgress): Promise<void> {
  const marker = readJson(join(root, RESTORING));
  if (marker === null) return;
  const id = String(marker.id), data = join(root, BACKUPS_DIR, id, "data");
  if (!BACKUP_ID.test(id) || !existsSync(data)) throw new BackupError("a restore was interrupted and its backup is missing");
  const wanted = statePaths(data);
  const paths = statePaths(root);
  for (const path of paths) if (lstatSync(join(root, path)).isDirectory()) chmodSync(join(root, path), 0o700);
  const folders = new Set(wanted.filter(path => lstatSync(join(data, path)).isDirectory()));
  for (const path of paths.reverse()) {
    const full = join(root, path);
    if (!lstatSync(full).isDirectory()) unlinkSync(full);
    // A folder that still holds what a restore leaves alone stays.
    else if (!folders.has(path) && readdirSync(full).length === 0) rmSync(full, { recursive: true });
  }
  await copyPaths(data, root, wanted, onProgress);
  // This build made the backup, so its next start needs no new one.
  stampBuild(root, build);
  unlinkSync(join(root, RESTORING));
}
