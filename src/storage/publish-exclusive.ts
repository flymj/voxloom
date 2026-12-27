// Keep key publication independent of the Runtime and the SQLite storage backend.
import { closeSync, constants, fsyncSync, linkSync, openSync, writeSync } from "node:fs";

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
