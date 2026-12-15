import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, join, resolve } from "node:path";
import { detectFilesystem, isWalUnsupportedError } from "@aerie/agent-core/storage";

const FSYNC_UNSUPPORTED_CODES: ReadonlySet<string> = new Set(["EINVAL", "EOPNOTSUPP", "ENOTSUP", "EROFS", "EBADF"]);
const LINK_UNSUPPORTED_CODES: ReadonlySet<string> = new Set(["EPERM", "EOPNOTSUPP", "ENOTSUP", "EXDEV", "EINVAL"]);

/** Calls `fsyncSync(fd)` and ignores errno codes returned by network/FUSE filesystems that do not support fsync on this fd. */
export function bestEffortFsync(fd: number): void {
  try {
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (typeof code === "string" && FSYNC_UNSUPPORTED_CODES.has(code)) return;
    throw error;
  }
}

/**
 * Publishes an already-written `temporaryPath` to `targetPath` without overwriting an existing file.
 * Uses `linkSync` on filesystems that support hard links, and falls back to `O_CREAT | O_EXCL` when
 * the filesystem rejects hard links (SMB/CIFS/FUSE/object-backed mounts). Returns `true` if published,
 * `false` if `targetPath` already existed.
 */
export function publishFileExclusive(
  temporaryPath: string,
  targetPath: string,
  content: string | Uint8Array,
  mode = 0o600,
): boolean {
  try {
    linkSync(temporaryPath, targetPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") return false;
    if (typeof code !== "string" || !LINK_UNSUPPORTED_CODES.has(code)) throw error;
    try {
      const fd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      try {
        if (typeof content === "string") writeSync(fd, content, null, "utf8");
        else {
          let offset = 0;
          while (offset < content.byteLength) offset += writeSync(fd, content, offset, content.byteLength - offset);
        }
        bestEffortFsync(fd);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException | null)?.code === "EEXIST") return false;
      throw fallbackError;
    }
  }
}

function isRetryableBusy(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : null;
  return typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_"));
}

/**
 * Configures a SQLite connection's journal mode safely for both local and shared/network filesystems.
 *
 * - Network/shared filesystems (NFS, SMB/CIFS, CPFS, Lustre, GPFS, FUSE, etc.): bypasses WAL and uses
 *   `DELETE` + `synchronous=FULL` so opening and writing never fail with `SQLITE_IOERR` / `SQLITE_PROTOCOL`.
 * - Local filesystems: negotiates `WAL` with bounded retry on transient `SQLITE_BUSY`, and automatically
 *   falls back to `DELETE` + `synchronous=FULL` if the filesystem rejects WAL at runtime.
 */
export function configureSqliteJournalMode(
  db: Database,
  options: { path?: string; busyTimeoutMs?: number; synchronous?: "FULL" | "NORMAL" } = {},
): "wal" | "delete" {
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
  const dbPath = options.path ?? (db as { filename?: string }).filename;
  if (dbPath && dbPath !== ":memory:" && detectFilesystem(dirname(resolve(dbPath))).network) {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;`);
    return "delete";
  }

  const deadline = performance.now() + busyTimeoutMs;
  try {
    for (;;) {
      try {
        db.exec("PRAGMA journal_mode = WAL");
        if (options.synchronous !== undefined) db.exec(`PRAGMA synchronous = ${options.synchronous}`);
        return "wal";
      } catch (error) {
        if (isWalUnsupportedError(error)) {
          db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;");
          return "delete";
        }
        const remaining = deadline - performance.now();
        if (!isRetryableBusy(error) || remaining <= 0) throw error;
        Bun.sleepSync(Math.min(10, remaining));
        db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(deadline - performance.now()))}`);
      }
    }
  } finally {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  }
}

function isWritableLocalDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid !== undefined && st.uid !== process.getuid!())) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    return !detectFilesystem(dir).network;
  } catch {
    return false;
  }
}

/** sun_path limits: 104 bytes on macOS, 108 on Linux, each including the terminating NUL. */
export function socketPathLimit(platform: string = process.platform): number { return platform === "darwin" ? 103 : 107; }

function socketHeldByLiveProcess(path: string): boolean {
  const inode = lstatSync(path).ino;
  let text: string;
  try { text = readFileSync("/proc/net/unix", "utf8"); } catch { return false; }
  const pids = new Set<number>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/u);
    const rowInode = fields[fields.length - 2];
    const rowPath = fields[fields.length - 1];
    if (rowInode !== String(inode) && rowPath !== path) continue;
    if (fields.length >= 8 && (fields[fields.length - 3] === "01" || fields[fields.length - 4] !== "00000000")) return true;
    const pid = pidHoldingSocketInode(Number(rowInode));
    if (pid !== null) pids.add(pid);
  }
  for (const pid of pids) {
    try { process.kill(pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return true; }
  }
  return false;
}

function pidHoldingSocketInode(inode: number): number | null {
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { return null; }
  const marker = `socket:[${inode}]`;
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    let fds: string[];
    try { fds = readdirSync(`/proc/${entry}/fd`); } catch { continue; }
    for (const fd of fds) {
      try { if (readlinkSync(`/proc/${entry}/fd/${fd}`) === marker) return Number(entry); } catch { /* raced */ }
    }
  }
  return null;
}

/**
 * Returns a short, private, local-disk directory for ephemeral runtime files (Unix domain sockets and
 * per-run immutable shims), keyed by the data path so it never depends on the data directory's depth.
 * Candidates are tried in order: XDG_RUNTIME_DIR first, then /tmp and tmpdir(); a candidate that cannot
 * hold the directory plus `tail` within the unix-socket budget is skipped. A socket file no live process
 * holds is removed; one a live process holds skips the candidate. Only when no candidate works does this
 * throw, naming the budget, the tail and every attempted path.
 */
export function ephemeralLocalDir(scope: string, keyPath: string, options: { mode?: number; tail?: string; platform?: string } = {}): string {
  const mode = options.mode ?? 0o700;
  const uid = process.getuid?.() ?? 0;
  const key = resolve(keyPath);
  let realKey = key;
  try {
    realKey = realpathSync(key);
  } catch {
    let ancestor = dirname(key);
    const rest: string[] = [basename(key)];
    for (;;) {
      try { realKey = join(realpathSync(ancestor), ...[...rest].reverse()); break; }
      catch {
        if (ancestor === dirname(ancestor)) { realKey = key; break; }
        rest.push(basename(ancestor)); ancestor = dirname(ancestor);
      }
    }
  }
  const digest = createHash("sha256").update(`${uid}:${realKey}`).digest("hex").slice(0, 10);
  const xdg = process.env.XDG_RUNTIME_DIR;
  const baseCandidates = [
    ...(xdg && xdg.startsWith("/") ? [xdg] : []),
    "/tmp",
    tmpdir(),
  ];
  const limit = socketPathLimit(options.platform);
  const tailBytes = options.tail === undefined ? 0 : Buffer.byteLength(options.tail, "utf8") + 1;
  const tried: string[] = [];
  for (const candidate of baseCandidates) {
    if (!isWritableLocalDir(candidate)) continue;
    const base = realpathSync(candidate);
    const dir = join(base, `vl-${uid}-${scope}-${digest}`);
    tried.push(dir);
    try {
      if (tailBytes > 0 && Buffer.byteLength(dir, "utf8") + tailBytes > limit) { tried[tried.length - 1] = `${dir} (over the ${limit}-byte budget)`; continue; }
      mkdirSync(dir, { recursive: true, mode });
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid !== undefined && st.uid !== process.getuid!())) { tried[tried.length - 1] = `${dir} (not a private directory of this user)`; continue; }
      if (options.tail !== undefined) {
        const socket = join(dir, options.tail);
        try {
          const sock = lstatSync(socket);
          if (!sock.isSocket() || sock.uid !== process.getuid!()) { tried[tried.length - 1] = `${dir} (${options.tail} is not a socket of this user)`; continue; }
          if (socketHeldByLiveProcess(socket)) { tried[tried.length - 1] = `${dir} (${options.tail} is held by a live process)`; continue; }
          rmSync(socket, { force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") { tried[tried.length - 1] = `${dir} (${options.tail} cannot be inspected)`; continue; }
        }
      }
      chmodSync(dir, mode);
      return realpathSync(dir);
    } catch (error) {
      tried[tried.length - 1] = `${dir} (${error instanceof Error ? error.message : String(error)})`;
      continue;
    }
  }
  throw new Error(`no usable local runtime directory for "${scope}" within the ${limit}-byte unix socket limit (tail "${options.tail ?? ""}"); tried: ${tried.length > 0 ? tried.join(", ") : baseCandidates.join(", ")}`);
}

export function isPathOnNetworkFilesystem(path: string): boolean {
  return detectFilesystem(path).network;
}
