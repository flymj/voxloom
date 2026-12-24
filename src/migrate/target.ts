// The new server's side: collect the files next to the data directory, check every one, and only then swap them in.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync,
  statfsSync, symlinkSync, unlinkSync, utimesSync, writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { BUILD_INFO } from "../build-info.ts";
import { compareVersions } from "../release/update.ts";
import { Registry } from "../storage/registry.ts";
import { missingFolders, rebase } from "./rebase.ts";
import { checkManifest, countRows, hashFile, totalBytes, unfoldDatabases, type Entry, type Manifest } from "./snapshot.ts";
import { DATA_ORIGIN_FILE, incomingFile, MigrationError, readIncoming, readOutgoing, writeJsonDurably, type IncomingMigration } from "./state.ts";
import { holdStopped, stopServer, type Report } from "./source.ts";
import { acquireInstanceLock, InstanceLockHeld, type InstanceLock } from "../personal/instance-lock.ts";
import { Progress, type Wire } from "./wire.ts";

const ATTEMPTS = 3;

/** The data directory with every link above it resolved, whether or not it exists yet. */
function realRoot(root: string): string {
  if (existsSync(root)) return realpathSync(root);
  const absolute = resolve(root);
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  return join(realpathSync(dirname(absolute)), basename(absolute));
}
const beside = (root: string, what: string): string => join(dirname(root), `${basename(root)}.${what}`);

/** Removes a tree that may hold read-only directories. */
function removeTree(path: string): void {
  const open = (dir: string): void => {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) open(join(dir, entry.name));
  };
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isDirectory()) open(path);
  rmSync(path, { recursive: true, force: true });
}

/** What is in the way at the data directory; throws when it may not be replaced. */
function checkReplaceable(root: string, replace: boolean): void {
  if (!existsSync(join(root, "registry.sqlite")) || readOutgoing(root)?.state === "moved") return;
  if (!replace) throw new MigrationError(`${root} on the new server already holds voxloom data. Add --replace to set it aside (it is renamed, not deleted)`);
}

/** Makes the folders and links, removes what is not in the manifest, and returns the files that are missing or differ. */
function reconcile(data: string, manifest: Manifest, verified: Set<number>, onBytes: (bytes: number) => void): Array<[index: number, offset: number]> {
  const wanted = new Map(manifest.entries.map((entry, index) => [entry.path, { entry, index }]));
  const sweep = (dir: string): void => {
    for (const name of readdirSync(join(data, dir))) {
      const path = dir === "" ? name : `${dir}/${name}`, full = join(data, path), stat = lstatSync(full), entry = wanted.get(path)?.entry;
      const same = entry !== undefined && (entry.type === "dir" ? stat.isDirectory() : entry.type === "file" ? stat.isFile() : stat.isSymbolicLink() && readlinkSync(full) === entry.target);
      if (!same) removeTree(full);
      else if (stat.isDirectory()) { chmodSync(full, 0o700); sweep(path); }
    }
  };
  mkdirSync(data, { recursive: true, mode: 0o700 });
  sweep("");
  const need: Array<[number, number]> = [];
  for (const [path, { entry, index }] of wanted) {
    const full = join(data, path);
    if (entry.type === "dir") { if (!existsSync(full)) mkdirSync(full, { mode: 0o700 }); continue; }
    if (entry.type === "link") { if (lstatSync(full, { throwIfNoEntry: false }) === undefined) symlinkSync(entry.target, full); continue; }
    if (verified.has(index)) continue;
    const have = lstatSync(full, { throwIfNoEntry: false })?.size ?? -1;
    if (have === entry.size && hashFile(full, onBytes) === entry.sha256) { verified.add(index); continue; }
    // A shorter file is the start of an interrupted transfer; if it is not, the next check finds out.
    const partial = have > 0 && have < entry.size;
    if (partial) chmodSync(full, 0o600);
    else if (have >= 0) unlinkSync(full);
    need.push([index, partial ? have : 0]);
  }
  return need;
}

/** Opens a copy of the account database with this voxloom: data written by a newer one is refused here, not after the switch. */
function checkReadable(data: string, scratch: string): void {
  copyFileSync(join(data, "registry.sqlite"), scratch);
  try { Registry.open(scratch).close(); } catch (error) {
    throw new MigrationError(`the voxloom on the new server cannot read this data (${error instanceof Error ? error.message : String(error)}). Install the version of the old server there first`);
  } finally { for (const suffix of ["", "-wal", "-shm"]) rmSync(`${scratch}${suffix}`, { force: true }); }
}

function checkDatabases(data: string, manifest: Manifest): void {
  for (const [path, { rows }] of Object.entries(manifest.databases)) {
    const db = new Database(join(data, path), { readonly: true });
    try {
      const check = (db.query("PRAGMA quick_check(1)").get() as { quick_check: string }).quick_check;
      if (check !== "ok") throw new MigrationError(`${path} is damaged on the new server (${check})`);
      const now = countRows(db);
      for (const table of new Set([...Object.keys(rows), ...Object.keys(now)])) if (rows[table] !== now[table]) throw new MigrationError(`${path}: table ${table} has ${now[table] ?? 0} rows instead of ${rows[table] ?? 0}`);
    } finally { db.close(); }
  }
}

function applyAttributes(data: string, entries: readonly Entry[]): void {
  for (const entry of entries.toReversed()) {
    if (entry.type === "link") continue;
    const full = join(data, entry.path);
    if (entry.type === "file") utimesSync(full, entry.mtimeMs / 1000, entry.mtimeMs / 1000);
    chmodSync(full, entry.mode);
  }
}

/** What a person can check: the same numbers are taken from the manifest, which both servers agree on. */
export function summarize(manifest: Manifest): Record<string, number> {
  const rows = (table: string) => Object.values(manifest.databases).reduce((sum, facts) => sum + (facts.rows[table] ?? 0), 0);
  const files = manifest.entries.filter(entry => entry.type === "file");
  return {
    files: files.length, bytes: totalBytes(files), databases: Object.keys(manifest.databases).length,
    rows: Object.values(manifest.databases).reduce((sum, facts) => sum + Object.values(facts.rows).reduce((a, b) => a + b, 0), 0),
    messages: rows("conversation_messages") + rows("personal_requests"), memories: rows("dynamic_candidates"),
    artifacts: files.filter(entry => entry.path.startsWith("artifacts/")).length,
  };
}

function install(root: string, data: string, manifest: Manifest): IncomingMigration {
  checkReadable(data, beside(root, "incoming/registry-check.sqlite"));
  rebase(data, manifest, root);
  checkDatabases(data, manifest);
  unfoldDatabases(data, manifest.wal);
  writeJsonDurably(join(data, DATA_ORIGIN_FILE), { path: manifest.origin });
  applyAttributes(data, manifest.entries);
  const before = beside(root, `before-${manifest.id.slice(0, 8)}`), occupied = existsSync(root) && readdirSync(root).length > 0;
  // It already exists when an earlier attempt ended between the two renames below.
  const previous = occupied || existsSync(before) ? before : null;
  const incoming: IncomingMigration = { v: 1, id: manifest.id, at: Date.now(), from: manifest.host, previous };
  writeJsonDurably(incomingFile(data), incoming);
  spawnSync("sync"); // the old server is given up on the strength of these files
  if (occupied) renameSync(root, before);
  else if (existsSync(root)) rmdirSync(root);
  try { renameSync(data, root); } catch (error) {
    if (previous !== null) renameSync(previous, root);
    throw error;
  }
  spawnSync("sync");
  return incoming;
}

export async function runTarget(given: string, options: { replace: boolean; stopServer: boolean }, wire: Wire, report: Report): Promise<void> {
  const root = realRoot(given), staging = beside(root, "incoming"), data = join(staging, "data");
  const first = await wire.receive();
  if (first.type !== "manifest") throw new MigrationError("the old server answered with something unexpected");
  const manifest = checkManifest(await wire.receiveJson(Number(first.bytes)));
  const finish = async (): Promise<void> => {
    await wire.send({ type: "installed", host: hostname() });
    if ((await wire.receive()).type !== "done") throw new MigrationError("the old server answered with something unexpected");
    report({ event: "installed", id: manifest.id, dataDir: root, previous: readIncoming(root)?.previous ?? null, ...summarize(manifest), missingFolders: missingFolders(root, manifest) });
  };
  // The answer to an earlier installation was lost: the data is here and may already be in use.
  if (readIncoming(root)?.id === manifest.id) { await finish(); return; }

  if (compareVersions(BUILD_INFO.version, manifest.version) < 0) throw new MigrationError(`the new server has voxloom ${BUILD_INFO.version}, older than ${manifest.version} on the old one; update it first`);
  checkReplaceable(root, options.replace);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  let lock: InstanceLock;
  try { lock = acquireInstanceLock(staging); } catch (error) {
    if (error instanceof InstanceLockHeld) throw new MigrationError(`another transfer to ${root} is running (pid ${error.holder.pid})`);
    throw error;
  }
  try {
    const verified = new Set<number>(), total = totalBytes(manifest.entries);
    for (let attempt = 1; ; attempt += 1) {
      const need = reconcile(data, manifest, verified, new Progress(report, "checking", total).add);
      if (need.length === 0) break;
      const size = (index: number) => (manifest.entries[index] as Extract<Entry, { type: "file" }>).size;
      if (attempt > ATTEMPTS) throw new MigrationError(`${manifest.entries[need[0]![0]]!.path} arrives damaged every time; the disk or the connection is faulty, or the file changed on the old server`);
      const bytes = need.reduce((sum, [index, offset]) => sum + size(index) - offset, 0);
      const free = statfsSync(staging);
      if (free.bavail * free.bsize < bytes * 1.05) throw new MigrationError(`the new server needs ${Math.ceil(bytes * 1.05 / 1e6)} MB of free disk space and has ${Math.floor(free.bavail * free.bsize / 1e6)} MB`);
      const progress = new Progress(report, "copying", bytes);
      await wire.send({ type: "need", files: need });
      for (const [index, offset] of need) {
        const header = await wire.receive();
        if (header.type !== "file" || header.index !== index || header.offset !== offset || header.bytes !== size(index) - offset) throw new MigrationError("the old server answered with something unexpected");
        const fd = openSync(join(data, manifest.entries[index]!.path), offset > 0 ? "a" : "w", 0o600);
        try { await wire.receiveBytes(size(index) - offset, chunk => { for (let at = 0; at < chunk.length;) at += writeSync(fd, chunk, at); progress.add(chunk.length); }); } finally { closeSync(fd); }
      }
    }
    await wire.send({ type: "complete" });
    if ((await wire.receive()).type !== "install") throw new MigrationError("the old server answered with something unexpected");
    report({ event: "installing" });
    if (existsSync(root)) {
      checkReplaceable(root, options.replace);
      if (options.stopServer) await stopServer(root);
      holdStopped(root).release();
    }
    install(root, data, manifest);
  } finally { lock.release(); }
  rmSync(staging, { recursive: true, force: true });
  await finish();
}

/** Takes the data of migration `id` out of use again and puts back what was there before. Nothing is deleted. */
export function withdraw(given: string, id: string, discardNew: boolean): { aside: string | null } {
  const root = realRoot(given), staging = beside(root, "incoming"), aside = beside(root, `withdrawn-${id.slice(0, 8)}`);
  const restore = (previous: string | null): void => { if (previous !== null && existsSync(previous) && !existsSync(root)) renameSync(previous, root); };
  let transfer: InstanceLock | null = null;
  if (existsSync(staging)) {
    try { transfer = acquireInstanceLock(staging); } catch (error) {
      if (error instanceof InstanceLockHeld) throw new MigrationError(`a transfer to ${root} is still running (pid ${error.holder.pid})`);
      throw error;
    }
  }
  try {
    const incoming = readIncoming(root);
    if (incoming?.id !== id) {
      const withdrawn = readIncoming(aside);
      if (withdrawn?.id === id) { restore(withdrawn.previous); return { aside }; } // an earlier undo got this far
      if (transfer !== null) return { aside: null }; // it was never installed
      throw new MigrationError(`${root} does not hold the data that was moved. Name the server and data directory it was moved to; if that server is gone for good, use --without-new-server`);
    }
    holdStopped(root).release();
    if (!discardNew && usedSince(root, incoming.at)) {
      throw new MigrationError("the new server has been used since the move. What was added there would not be on the old one. To keep it, move the data back with `voxloom migrate copy` in the other direction; to go back without it, add --discard-new-data (it stays on the new server, renamed)");
    }
    renameSync(root, aside);
    restore(incoming.previous);
    return { aside };
  } finally { transfer?.release(); }
}

/** A server that ran on the data rewrote its account database (a new local key on every start). */
function usedSince(root: string, at: number): boolean {
  const file = join(root, "registry.sqlite");
  return lstatSync(file).mtimeMs > at || (lstatSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
}
