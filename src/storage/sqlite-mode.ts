import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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

function validateLocalBaseDir(
  dir: string,
  options: { requireOwned: boolean },
): { ok: true; real: string } | { ok: false; reason: string } {
  try {
    if (options.requireOwned) {
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink()) return { ok: false, reason: "symlink" };
      if (!lst.isDirectory()) return { ok: false, reason: "not a directory" };
      if (process.getuid !== undefined && lst.uid !== process.getuid()) return { ok: false, reason: "not owned by this user" };
    }
    const real = realpathSync(dir);
    const st = lstatSync(real);
    if (!st.isDirectory()) return { ok: false, reason: "not a directory" };
    if (process.getuid !== undefined) {
      const uid = process.getuid();
      const sticky = (st.mode & 0o1000) !== 0;
      const worldWritable = (st.mode & 0o002) !== 0;
      if (st.uid === uid) {
        if (worldWritable && !sticky) return { ok: false, reason: "world-writable without sticky bit" };
      } else if (!options.requireOwned && st.uid === 0 && sticky) {
        // Shared system temp directory such as /tmp or /private/tmp (root-owned with sticky bit).
      } else {
        return { ok: false, reason: "not a private or sticky root directory" };
      }
    }
    accessSync(real, constants.W_OK | constants.X_OK);
    if (detectFilesystem(real).network) return { ok: false, reason: "network filesystem" };
    return { ok: true, real };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { ok: false, reason: code ?? (error instanceof Error ? error.message : String(error)) };
  }
}

/** sun_path limits: 104 bytes on macOS, 108 on Linux, each including the terminating NUL. */
export function socketPathLimit(platform: string = process.platform): number { return platform === "darwin" ? 103 : 107; }

/**
 * Parses Linux `/proc/net/unix` to check whether a live kernel socket is bound at `socketPath`.
 * Format (net/unix/af_unix.c): `Num: RefCount Protocol Flags Type St Inode [Path]`.
 * Exported for cross-platform unit testing.
 */
export function parseProcNetUnixLive(text: string, socketPath: string): boolean {
  const leaf = basename(socketPath);
  const suffix = `/${leaf}`;
  for (const line of text.split("\n")) {
    const match = /^\s*[0-9a-f]+:\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+\d+\s+(.+)$/iu.exec(line);
    if (!match) continue;
    const flags = Number.parseInt(match[1]!, 16);
    const state = match[2]!.toLowerCase();
    const rowPath = match[3]!.trimEnd();
    if (rowPath !== socketPath) {
      if (!rowPath.startsWith("/") || !rowPath.endsWith(suffix)) continue;
      try { if (realpathSync(rowPath) !== socketPath) continue; } catch { continue; }
    }
    // Any non-disconnecting bound socket in /proc/net/unix (including SO_ACCEPTCON = 0x10000 listeners)
    // is held by a live kernel struct sock; the kernel removes the row as soon as all fds close.
    if ((flags & 0x10000) !== 0 || state !== "04") return true;
  }
  return false;
}

function socketHeldByLiveProcess(path: string): boolean {
  const realPath = (() => { try { return realpathSync(path); } catch { return path; } })();
  if (process.platform === "linux") {
    try {
      const text = readFileSync("/proc/net/unix", "utf8");
      return parseProcNetUnixLive(text, realPath);
    } catch {
      // Fall through to lsof if /proc/net/unix is unavailable.
    }
  }
  const lsofBin = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
  const result = spawnSync(lsofBin, ["-nP", "-F", "p", "--", realPath], { encoding: "utf8", timeout: 2_000 });
  if (result.error || result.signal !== null) return true; // Fail closed: never unlink a socket we could not verify stale.
  if (result.status === 0 && /^p\d+$/mu.test(result.stdout)) return true;
  if (result.status === 1 && result.stdout.trim() === "") return false;
  return true;
}

/**
 * Returns a short, private, local-disk directory for ephemeral runtime files (Unix domain sockets and
 * per-run immutable shims), keyed by the data path so it never depends on the data directory's depth.
 * Candidates are tried in order: XDG_RUNTIME_DIR first, then /tmp and tmpdir(); a candidate that cannot
 * hold the directory plus `tail` within the unix-socket budget is skipped. When `create` is true (default),
 * the directory is created and a stale socket file no live process holds is removed; one a live process holds
 * skips the candidate. Pass `create: false` for read-only planning. Only when no candidate works does this
 * throw, naming the budget, the tail and every attempted path.
 */
export function ephemeralLocalDir(
  scope: string,
  keyPath: string,
  options: { mode?: number; tail?: string; platform?: string; create?: boolean; candidates?: readonly string[] } = {},
): string {
  const mode = options.mode ?? 0o700;
  const create = options.create ?? true;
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
  const baseCandidates: Array<{ path: string; requireOwned: boolean }> = options.candidates !== undefined
    ? options.candidates.map((path) => ({ path, requireOwned: false }))
    : [
      ...(xdg && xdg.startsWith("/") ? [{ path: xdg, requireOwned: true }] : []),
      { path: "/tmp", requireOwned: false },
      { path: tmpdir(), requireOwned: false },
    ];
  const limit = socketPathLimit(options.platform);
  const tailBytes = options.tail === undefined ? 0 : Buffer.byteLength(options.tail, "utf8") + 1;
  const seenBases = new Set<string>();
  const tried: string[] = [];
  for (const candidate of baseCandidates) {
    const validated = validateLocalBaseDir(candidate.path, { requireOwned: candidate.requireOwned });
    if (!validated.ok) {
      tried.push(`${candidate.path} (${validated.reason})`);
      continue;
    }
    const base = validated.real;
    if (seenBases.has(base)) continue;
    seenBases.add(base);
    const dir = join(base, `vl-${uid}-${scope}-${digest}`);
    tried.push(dir);
    try {
      if (tailBytes > 0 && Buffer.byteLength(dir, "utf8") + tailBytes > limit) {
        tried[tried.length - 1] = `${dir} (over the ${limit}-byte budget)`;
        continue;
      }
      let existingDir = false;
      try {
        const st = lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid !== undefined && st.uid !== process.getuid())) {
          tried[tried.length - 1] = `${dir} (not a private directory of this user)`;
          continue;
        }
        existingDir = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          tried[tried.length - 1] = `${dir} (${error instanceof Error ? error.message : String(error)})`;
          continue;
        }
      }
      if (!existingDir && create) {
        mkdirSync(dir, { recursive: true, mode });
        const st = lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid !== undefined && st.uid !== process.getuid())) {
          tried[tried.length - 1] = `${dir} (not a private directory of this user)`;
          continue;
        }
        existingDir = true;
      }
      if (existingDir && options.tail !== undefined) {
        const socket = join(dir, options.tail);
        try {
          const sock = lstatSync(socket);
          if (!sock.isSocket() || (process.getuid !== undefined && sock.uid !== process.getuid())) {
            tried[tried.length - 1] = `${dir} (${options.tail} is not a socket of this user)`;
            continue;
          }
          if (socketHeldByLiveProcess(socket)) {
            tried[tried.length - 1] = `${dir} (${options.tail} is held by a live process)`;
            continue;
          }
          if (create) rmSync(socket, { force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            tried[tried.length - 1] = `${dir} (${options.tail} cannot be inspected)`;
            continue;
          }
        }
      }
      if (!create) return dir;
      chmodSync(dir, mode);
      return realpathSync(dir);
    } catch (error) {
      tried[tried.length - 1] = `${dir} (${error instanceof Error ? error.message : String(error)})`;
      continue;
    }
  }
  throw new Error(`no usable local runtime directory for "${scope}" within the ${limit}-byte unix socket limit (tail "${options.tail ?? ""}"); tried: ${tried.length > 0 ? tried.join(", ") : baseCandidates.map((c) => c.path).join(", ")}`);
}

export function isPathOnNetworkFilesystem(path: string): boolean {
  return detectFilesystem(path).network;
}
