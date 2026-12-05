import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, normalize } from "node:path";

export type DwsBinaryFailure = "dws_binary_unconfigured" | "dws_binary_invalid";
export type DwsBinaryResult = { ok: true; path: string; sha256: string } | { ok: false; reason: DwsBinaryFailure };
export interface DwsBinaryOptions {
  /** Explicit values win over the environment. */
  path?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

const UNSAFE_PATH = /[\u0000-\u001f\u007f-\u009f]/;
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

export type FixedFileResult = { ok: true; path: string; sha256: string } | { ok: false; reason: "unconfigured" | "invalid" };

/**
 * Existence, safety and executability verification shared by legacy binaries and deployment assets. No PATH lookup.
 * The observed sha256 is reported for callers that record it; it never decides the result.
 * Path execution still has the documented same-UID race; this does not provide FD-bound exec. */
export function verifyFixedFile(options: {path?: string | undefined; executable: boolean; canonical?: boolean}): FixedFileResult {
  const {path} = options;
  if (!path) return {ok:false,reason:"unconfigured"};
  if (path.length > 4096 || UNSAFE_PATH.test(path) || !isAbsolute(path) || normalize(path) !== path) return {ok:false,reason:"invalid"};
  let before: Stats;
  try { before = lstatSync(path); }
  catch (error) {
    // Nothing at that path is a configuration problem, not an integrity one.
    const code = (error as NodeJS.ErrnoException).code;
    return {ok:false, reason: code === "ENOENT" || code === "ENOTDIR" ? "unconfigured" : "invalid"};
  }
  try {
    const uid = process.getuid?.();
    const safe = (stat: Stats): boolean => stat.isFile() && !stat.isSymbolicLink()
      && (!options.canonical || stat.nlink === 1) && (!options.executable || (Number(stat.mode) & 0o111) !== 0)
      && (Number(stat.mode) & 0o6022) === 0 && (uid === undefined || stat.uid === uid || stat.uid === 0);
    if (!safe(before) || !ancestorsSafe(path) || (options.canonical && realpathSync(path) !== path)) return {ok:false,reason:"invalid"};
    accessSync(path, options.executable ? constants.X_OK : constants.R_OK);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      const key = (stat: typeof opened): string => [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs,stat.mode,stat.uid,stat.nlink].join(":");
      if (!safe(opened) || key(before) !== key(opened)) return {ok:false,reason:"invalid"};
      const bytes = readFileSync(fd); const after = fstatSync(fd); const current = lstatSync(path);
      if (bytes.length !== opened.size || key(after) !== key(opened) || key(current) !== key(opened)
        || !ancestorsSafe(path) || (options.canonical && realpathSync(path) !== path)) return {ok:false,reason:"invalid"};
      return {ok:true, path, sha256: createHash("sha256").update(bytes).digest("hex")};
    } finally {closeSync(fd);}
  } catch {return {ok:false,reason:"invalid"};}
}

/**
 * PATH-style lookup of an external CLI, verified with the same rules as an explicit path. Returns null when no
 * candidate exists; a candidate that exists but is unsafe yields its failure rather than silently skipping ahead.
 */
export function discoverFixedFile(name: string, options: { env?: Readonly<Record<string, string | undefined>>; home?: string } = {}): FixedFileResult | null {
  const env = options.env ?? process.env;
  const dirs = [
    ...(env.PATH ?? "").split(delimiter).filter(Boolean),
    join(options.home ?? homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      const real = realpathSync(candidate);
      accessSync(real, constants.X_OK);
      return verifyFixedFile({ path: real, executable: true, canonical: true });
    } catch {
      continue;
    }
  }
  return null;
}

/** Compatibility boundary: existing environment keys and failure codes are unchanged. */
export function verifyDwsBinary(options: DwsBinaryOptions = {}): DwsBinaryResult {
  const env = options.env ?? process.env;
  const result = verifyFixedFile({path:options.path ?? env.VOXLOOM_DWS_BINARY,executable:true});
  return result.ok ? result : {ok:false,reason:`dws_binary_${result.reason}`};
}
