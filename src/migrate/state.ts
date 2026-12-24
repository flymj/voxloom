// What a data directory says about its own migration. Kept in `<root>/migration/`, which is never part of a transfer.
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { registerRelocatedRoot } from "@aerie/agent-core/storage";

export const MIGRATION_DIR = "migration";
/** Where the data was first created, when it lives elsewhere now. It travels with the data. */
export const DATA_ORIGIN_FILE = join("control", "data-origin.json");

/**
 * `frozen`: a snapshot was taken and no other server can have the data yet.
 * `sent`: the new server has every file and may have started using them, whether or not it said so.
 * `moved`: the new server confirmed the installation.
 */
export interface OutgoingMigration { v: 1; id: string; state: "frozen" | "sent" | "moved"; at: number; to?: string; /** Databases to give back their WAL mode. */ wal?: string[] }
/** On the new server: which migration brought this data, and what it replaced. */
export interface IncomingMigration { v: 1; id: string; at: number; from: string; previous: string | null }

export class MigrationError extends Error {}

export function writeJsonDurably(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}

function readJson<T>(path: string): T | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
  // A damaged marker must not read as "not migrated": two servers on the same data is the one thing it prevents.
  try { return JSON.parse(text) as T; } catch { throw new MigrationError(`${path} is damaged`); }
}

export const outgoingFile = (root: string): string => join(root, MIGRATION_DIR, "outgoing.json");
export const incomingFile = (root: string): string => join(root, MIGRATION_DIR, "incoming.json");
export const manifestFile = (root: string): string => join(root, MIGRATION_DIR, "manifest.json");
export const readOutgoing = (root: string): OutgoingMigration | null => readJson(outgoingFile(root));
export const readIncoming = (root: string): IncomingMigration | null => readJson(incomingFile(root));

/** Why nothing may run on this data directory, or null. */
export function migrationRefusal(root: string): string | null {
  const outgoing = readOutgoing(root);
  if (outgoing === null) return null;
  const undo = "To use this copy again, run `voxloom migrate undo` (see `voxloom help`).";
  return outgoing.state === "moved"
    ? `the data in ${root} was moved to another server${outgoing.to === undefined ? "" : ` (${outgoing.to})`}. ${undo}`
    : `the data in ${root} is being moved to another server. Run the same \`voxloom migrate copy\` again to finish. ${undo}`;
}

/** The data directory that `dir` belongs to: itself, or one it is a direct part of, such as `local-executor` or `users/<id>`. */
const holders = (dir: string): string[] => [dir, dirname(dir), dirname(dirname(dir))];

/**
 * The refusal for a command. The executor and `trial check` name their directory after the command word; then that one
 * counts, and the default data directory has nothing to do with them.
 */
export function commandRefusal(root: string, command: string | undefined, args: readonly string[]): string | null {
  const at = command === "agent-executor" || command === "trial" ? args.indexOf("--data-dir") : -1, named = at < 0 ? undefined : args[at + 1];
  if (named === undefined) return migrationRefusal(root);
  for (const holder of holders(resolve(named))) {
    const refusal = migrationRefusal(holder);
    if (refusal !== null) return refusal;
  }
  return null;
}

export function readDataOrigin(root: string): string | null {
  const value = readJson<{ path?: unknown }>(join(root, DATA_ORIGIN_FILE));
  return typeof value?.path === "string" ? value.path : null;
}

/**
 * Session, repository and journal identities are derived from the path the data was created under. Called before a
 * Runtime opens state in `dir`: the data directory itself, its `local-executor`, or an account's directory in `users`.
 */
export function registerDataOrigin(dir: string): void {
  for (const root of holders(dir)) {
    const origin = readDataOrigin(root);
    if (origin !== null) { registerRelocatedRoot(realpathSync(root), origin); return; }
  }
}
