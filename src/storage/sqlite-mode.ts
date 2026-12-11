import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    return !detectFilesystem(dir).network;
  } catch {
    return false;
  }
}

/**
 * Returns a short, private, local-disk directory for ephemeral runtime files (Unix domain sockets and
 * per-run immutable shims) when the persistent data directory lives on a shared/network filesystem.
 */
export function ephemeralLocalDir(scope: string, keyPath: string, options: { mode?: number } = {}): string {
  const mode = options.mode ?? 0o700;
  const uid = process.getuid?.() ?? 0;
  const digest = createHash("sha256").update(`${uid}:${resolve(keyPath)}`).digest("hex").slice(0, 10);
  const xdg = process.env.XDG_RUNTIME_DIR;
  // Prefer short local paths so Unix domain sockets stay well below macOS's 103-byte sun_path limit.
  const baseCandidates = [
    ...(xdg && xdg.startsWith("/") && Buffer.byteLength(xdg, "utf8") <= 48 ? [xdg] : []),
    "/tmp",
    tmpdir(),
  ];
  const base = baseCandidates.find(isWritableLocalDir) ?? tmpdir();
  const dir = join(realpathSync(base), `vl-${uid}-${scope}-${digest}`);
  mkdirSync(dir, { recursive: true, mode });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid !== undefined && st.uid !== process.getuid())) {
    throw new Error(`unsafe ephemeral runtime directory: ${dir}`);
  }
  chmodSync(dir, mode);
  return realpathSync(dir);
}

export function isPathOnNetworkFilesystem(path: string): boolean {
  return detectFilesystem(path).network;
}
