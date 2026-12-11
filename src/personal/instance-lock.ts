// One `voxloom up` per data directory: a lock file naming the owning pid, created atomically (hard link of a complete
// temp file, so a reader never sees a half-written lock) and removed on exit only when it is still ours.
import { randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export const UP_LOCK_FILE = "up.lock";

export interface InstanceLockHolder { pid: number; startedAt: number }
export class InstanceLockHeld extends Error {
  constructor(readonly holder: InstanceLockHolder) { super(`another voxloom up (pid ${holder.pid}) is running on this data directory`); }
}
export interface InstanceLock { readonly path: string; release(): void }

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
function readHolder(path: string): { holder: InstanceLockHolder | null; raw: string | null } {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return { holder: null, raw: null }; }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (Number.isSafeInteger(value.pid) && (value.pid as number) > 0 && Number.isFinite(value.startedAt)) return { holder: { pid: value.pid as number, startedAt: value.startedAt as number }, raw };
  } catch { /* unreadable: treated as stale below */ }
  return { holder: null, raw };
}

const HARDLINK_UNSUPPORTED = new Set(["EPERM", "EOPNOTSUPP", "ENOTSUP", "EXDEV", "EINVAL"]);

function claimLockAtomic(temp: string, path: string, body: string): boolean {
  try {
    linkSync(temp, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (typeof code !== "string" || !HARDLINK_UNSUPPORTED.has(code)) throw error;
    // Shared/FUSE filesystems without hardlink support: fall back to atomic O_CREAT|O_EXCL.
    let fd: number;
    try { fd = openSync(path, "wx", 0o600); } catch (openError) {
      if ((openError as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw openError;
    }
    try { writeSync(fd, body); } finally { closeSync(fd); }
    return true;
  }
}

/** Throws {@link InstanceLockHeld} when a live process holds it. A lock of a dead (or unreadable) holder is replaced. */
export function acquireInstanceLock(root: string, pid: number = process.pid): InstanceLock {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, UP_LOCK_FILE);
  const body = `${JSON.stringify({ pid, startedAt: Date.now() })}\n`;
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeSync(fd, body); } finally { closeSync(fd); }
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (claimLockAtomic(temp, path, body)) break;
      const { holder, raw } = readHolder(path);
      if (holder !== null && alive(holder.pid)) throw new InstanceLockHeld(holder);
      // Stale (dead holder or unreadable file): remove it only if it is still the file we judged.
      if (raw !== null && readHolder(path).raw === raw) { try { unlinkSync(path); } catch { /* raced: retry */ } }
      if (attempt === 4) throw new Error("could not acquire the instance lock");
    }
  } finally { try { unlinkSync(temp); } catch { /* best effort */ } }
  let released = false;
  return {
    path,
    release() {
      if (released) return;
      released = true;
      // Only our own lock: a stopped process never deletes its successor's.
      if (readHolder(path).holder?.pid === pid) { try { unlinkSync(path); } catch { /* already gone */ } }
    },
  };
}
