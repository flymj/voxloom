// The exact contents of a data directory: every file with its checksum, every engine database folded into one file.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { BACKUPS_DIR } from "../backup/store.ts";
import { MIGRATION_DIR, MigrationError } from "./state.ts";

export type Entry =
  | { path: string; type: "file"; mode: number; mtimeMs: number; size: number; sha256: string }
  | { path: string; type: "dir"; mode: number }
  | { path: string; type: "link"; target: string };
export interface DatabaseFacts { rows: Record<string, number> }
export interface Manifest {
  v: 1;
  id: string;
  version: string;
  host: string;
  /** The canonical path of the data directory on the old server. */
  root: string;
  /** Where the data was first created; differs from `root` once it has been migrated. */
  origin: string;
  entries: Entry[];
  databases: Record<string, DatabaseFacts>;
  /** Those of `databases` that were in WAL mode before they were folded. */
  wal: string[];
}

/** Belongs to a process or a machine, not to the data. Backups are for going back to an older version on this one. */
const TOP_LEVEL_SKIP = new Set([MIGRATION_DIR, BACKUPS_DIR, "up.lock", "endpoint.json"]);
const RUNTIME_OWNER_LOCK = "owner.lock.json";
/** Directories whose content is the Agent's or the person's own: copied byte for byte, databases included. */
const OWN_FILES = new Set(["workspaces", "agent-homes", "projects", "home"]);

export const isDatabaseName = (path: string): boolean => /\.(?:sqlite3?|db)$/u.test(path);
export function isEngineDatabase(root: string, path: string): boolean {
  if (!isDatabaseName(path)) return false;
  if (basename(path) !== "workspace.sqlite" && dirname(path).split("/").some(part => OWN_FILES.has(part))) return false;
  const fd = openSync(join(root, path), "r");
  try { const head = Buffer.alloc(16); return readSync(fd, head, 0, 16, 0) === 16 && head.toString("latin1") === "SQLite format 3\0"; } finally { closeSync(fd); }
}

/** From the file header, so that nothing is opened or changed. */
export function isWal(root: string, path: string): boolean {
  const fd = openSync(join(root, path), "r");
  try { const head = Buffer.alloc(1); return readSync(fd, head, 0, 1, 18) === 1 && head[0] === 2; } finally { closeSync(fd); }
}

export function hashFile(path: string, onBytes?: (bytes: number) => void): string {
  const fd = openSync(path, "r"), buffer = Buffer.allocUnsafe(1 << 20), hash = createHash("sha256");
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) return hash.digest("hex");
      hash.update(buffer.subarray(0, read)); onBytes?.(read);
    }
  } finally { closeSync(fd); }
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export function countRows(db: Database): Record<string, number> {
  const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>;
  return Object.fromEntries(tables.map(({ name }) => [name, (db.query(`SELECT COUNT(*) AS n FROM ${quote(name)}`).get() as { n: number }).n]));
}

/**
 * Folds a database into its one file and proves that nothing else has it open: leaving WAL mode needs the only connection.
 * Throws when another process uses it or when it is damaged.
 */
export function foldDatabase(root: string, path: string): DatabaseFacts {
  const db = new Database(join(root, path), { readwrite: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    try {
      if ((db.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string }).journal_mode !== "delete") throw new Error("database is locked");
      db.exec("BEGIN EXCLUSIVE; ROLLBACK");
    } catch (error) {
      if (/lock|busy/iu.test(String(error))) throw new MigrationError(`${path} is in use by another process; stop every voxloom that runs on ${root}, then try again`);
      throw error;
    }
    const check = db.query("PRAGMA quick_check(1)").get() as { quick_check: string };
    if (check.quick_check !== "ok") throw new MigrationError(`${path} is damaged (${check.quick_check}); repair it before moving`);
    return { rows: countRows(db) };
  } finally { db.close(); }
}

/** Gives folded databases their WAL mode back. */
export function unfoldDatabases(root: string, wal: readonly string[]): void {
  for (const path of wal) {
    const db = new Database(join(root, path), { readwrite: true });
    try { db.exec("PRAGMA journal_mode = WAL"); } finally { db.close(); }
  }
}

/** Every entry below `root` in a stable order, directories before what they contain. Sockets and pipes are left out. */
export function listTree(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const raw of readdirSync(join(root, dir), { encoding: "buffer" }).sort(Buffer.compare)) {
      const name = raw.toString("utf8");
      const path = dir === "" ? name : `${dir}/${name}`;
      if (!Buffer.from(name, "utf8").equals(raw)) throw new MigrationError(`${path} has a name that is not UTF-8; rename it before moving`);
      if ((dir === "" && TOP_LEVEL_SKIP.has(name)) || name === RUNTIME_OWNER_LOCK) continue;
      const stat = lstatSync(join(root, path));
      if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink()) continue;
      found.push(path);
      if (stat.isDirectory()) walk(path);
    }
  };
  walk("");
  return found;
}

export function describeTree(root: string, onBytes?: (bytes: number) => void): Entry[] {
  return listTree(root).map((path): Entry => {
    const full = join(root, path), stat = lstatSync(full);
    if (stat.isSymbolicLink()) return { path, type: "link", target: readlinkSync(full) };
    if (stat.isDirectory()) return { path, type: "dir", mode: stat.mode & 0o777 };
    const sha256 = hashFile(full, onBytes);
    const after = statSync(full);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new MigrationError(`${path} changed while it was read; stop whatever writes to ${root}, then try again`);
    return { path, type: "file", mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs, size: stat.size, sha256 };
  });
}

/** Refuses a manifest that names anything outside the directory it is unpacked into. */
export function checkManifest(value: unknown): Manifest {
  const manifest = value as Manifest;
  const bad = (what: string): never => { throw new MigrationError(`the old server sent an invalid list of files (${what})`); };
  if (manifest?.v !== 1) return bad("unknown version");
  if (!/^[0-9a-f]{32}$/u.test(manifest.id) || !manifest.root?.startsWith("/") || !manifest.origin?.startsWith("/") || !Array.isArray(manifest.entries)) return bad("header");
  const kinds = new Map<string, Entry["type"]>();
  for (const entry of manifest.entries) {
    const parts = typeof entry.path === "string" ? entry.path.split("/") : [""];
    if (parts.some(part => part === "" || part === "." || part === ".." || part.includes("\0")) || kinds.has(entry.path) || parts[0] === MIGRATION_DIR) return bad("path");
    if (parts.length > 1 && kinds.get(parts.slice(0, -1).join("/")) !== "dir") return bad("order");
    if (entry.type === "file" ? !/^[0-9a-f]{64}$/u.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size < 0
      : entry.type === "link" ? typeof entry.target !== "string" : entry.type !== "dir") return bad("entry");
    kinds.set(entry.path, entry.type);
  }
  for (const path of Object.keys(manifest.databases)) if (kinds.get(path) !== "file") return bad("database");
  if (!Array.isArray(manifest.wal) || manifest.wal.some(path => manifest.databases[path] === undefined)) return bad("database");
  return manifest;
}

export const totalBytes = (entries: readonly Entry[]): number => entries.reduce((sum, entry) => sum + (entry.type === "file" ? entry.size : 0), 0);
