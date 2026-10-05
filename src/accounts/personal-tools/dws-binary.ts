import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";

export type DwsBinaryFailure = "dws_binary_unconfigured" | "dws_binary_invalid" | "dws_binary_mismatch";
export type DwsBinaryResult = { ok: true; path: string; sha256: string } | { ok: false; reason: DwsBinaryFailure };
export interface DwsBinaryOptions {
  /** Explicit values win over the environment. */
  path?: string;
  sha256?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

const SHA256 = /^[0-9a-fA-F]{64}$/;
const UNSAFE_PATH = /[\u0000-\u001f\u007f-\u009f]/;
interface Cached { key: string; sha256: string }
const cache = new Map<string, Cached>();

/**
 * Every ancestor directory must be owned by root or this uid and not group/other-writable, so nobody else can swap the
 * binary (or a parent) between this check and the exec. The one exception is a root-owned sticky directory such as /tmp.
 * Residual risk (documented, not closed): the child is still exec'd by path, not by a verified fd, so the same-uid
 * writer and the time between hash and exec remain outside this check; the process host cannot take a /proc/self/fd argv.
 */
function ancestorsSafe(path: string): boolean {
  const uid = process.getuid?.();
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const stat = statSync(dir); // follows a symlinked ancestor (e.g. /var on macOS) and judges its target
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid && stat.uid !== 0)) return false;
    const sticky = (stat.mode & 0o1000) !== 0 && stat.uid === 0;
    if ((stat.mode & 0o022) !== 0 && !sticky) return false;
    if (dirname(dir) === dir) return true;
  }
}

function fail(reason: DwsBinaryFailure): DwsBinaryResult { return { ok: false, reason }; }

/**
 * Admin-configured DWS binary check, run before every launch. Metadata is re-read each call;
 * the (expensive) content hash is reused only while (dev, ino, size, mtimeMs, ctimeMs) are unchanged.
 * Reports codes only: never paths of other files, contents or OS errors. A same-uid writer that
 * can also reset ctime is outside this check (ctime cannot be set from user space).
 */
export function verifyDwsBinary(options: DwsBinaryOptions = {}): DwsBinaryResult {
  const env = options.env ?? process.env;
  const path = options.path ?? env.VOXLOOM_DWS_BINARY;
  const expected = options.sha256 ?? env.VOXLOOM_DWS_SHA256;
  if (!path || !expected) return fail("dws_binary_unconfigured");
  if (!SHA256.test(expected) || path.length > 4096 || UNSAFE_PATH.test(path) || !isAbsolute(path) || normalize(path) !== path) return fail("dws_binary_invalid");
  let actual: string;
  try {
    const stat = lstatSync(path, { bigint: false });
    const uid = process.getuid?.();
    if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o111) === 0 || (stat.mode & 0o022) !== 0 || (stat.mode & 0o6000) !== 0
      || (uid !== undefined && stat.uid !== uid && stat.uid !== 0)) return fail("dws_binary_invalid");
    if (!ancestorsSafe(path)) return fail("dws_binary_invalid");
    accessSync(path, constants.X_OK);
    const key = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
    const hit = cache.get(path);
    if (hit && hit.key === key) actual = hit.sha256;
    else {
      actual = createHash("sha256").update(readFileSync(path)).digest("hex");
      // Re-stat: a file that changed while being hashed is not cached under the older identity.
      const after = lstatSync(path);
      const afterKey = [after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs].join(":");
      if (afterKey !== key) return fail("dws_binary_invalid");
      cache.set(path, { key, sha256: actual });
    }
  } catch { return fail("dws_binary_invalid"); }
  return actual === expected.toLowerCase() ? { ok: true, path, sha256: actual } : fail("dws_binary_mismatch");
}
