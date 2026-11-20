import { spawn } from "node:child_process";
import { delimiter as pathDelimiter } from "node:path";

const PATH_START_MARKER = "__VOXLOOM_PATH_START__";
const PATH_END_MARKER = "__VOXLOOM_PATH_END__";
const DEFAULT_SHELL_PROBE_TIMEOUT_MS = 2_000;
const MAX_PROBE_STDOUT_BYTES = 64 * 1024;
const SAFE_PROBE_ENV_KEYS = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "ZDOTDIR",
] as const;

export function isTestEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (
    env.VOXLOOM_SKIP_SHELL_ENV === "1"
    || env.BUN_TEST === "1"
    || env.NODE_ENV === "test"
    || env.JEST_WORKER_ID !== undefined
    || env.VITEST !== undefined
  );
}

function isRunningUnderTestHarness(): boolean {
  if (typeof Bun !== "undefined" && /\.test\.[cm]?[jt]sx?$/iu.test(Bun.main)) return true;
  return process.argv.some((arg) => arg === "test" || /\.test\.[cm]?[jt]sx?$/iu.test(arg));
}

/**
 * Merges missing PATH directories from `extraPath` onto `basePath`, keeping `basePath` order and precedence first.
 */
export function mergePathDirs(
  basePath: string,
  extraPath: string,
  delimiter: string = pathDelimiter,
): string {
  const normalize = (entry: string): string => (entry.length > 1 ? entry.replace(/[/\\]+$/u, "") : entry);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const source of [basePath, extraPath]) {
    for (const raw of source.split(delimiter)) {
      if (raw === "") continue;
      const key = normalize(raw);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(raw);
    }
  }
  return result.join(delimiter);
}

function buildProbeEnv(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const probeEnv: Record<string, string> = { VOXLOOM_SKIP_SHELL_ENV: "1" };
  for (const key of SAFE_PROBE_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) probeEnv[key] = value;
  }
  return probeEnv;
}

/**
 * Queries the user's login shell for its resolved `PATH` with a strict short timeout.
 * Returns `null` on Windows, invalid shell, timeout, or malformed output so startup never blocks or fails.
 */
export function probeLoginShellPath(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  shell?: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}): Promise<string | null> {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") return Promise.resolve(null);

  const shell = options?.shell ?? env.SHELL;
  if (!shell || !shell.startsWith("/")) return Promise.resolve(null);

  const timeoutMs = Math.max(50, options?.timeoutMs ?? DEFAULT_SHELL_PROBE_TIMEOUT_MS);
  const command = `printf '${PATH_START_MARKER}%s${PATH_END_MARKER}' "$PATH"`;

  return new Promise<string | null>((resolve) => {
    let settled = false;
    let outputBytes = 0;
    const chunks: Buffer[] = [];
    let child: ReturnType<typeof spawn> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(value);
    };

    try {
      child = spawn(shell, ["-lc", command], {
        env: buildProbeEnv(env),
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch { /* process may have already exited */ }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.on("error", () => finish(null));
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (outputBytes + buf.length > MAX_PROBE_STDOUT_BYTES) {
        try {
          child?.kill("SIGKILL");
        } catch { /* ignore */ }
        finish(null);
        return;
      }
      outputBytes += buf.length;
      chunks.push(buf);
    });
    child.on("exit", (code) => {
      if (settled || code !== 0) {
        finish(null);
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const start = text.indexOf(PATH_START_MARKER);
      if (start === -1) {
        finish(null);
        return;
      }
      const afterStart = start + PATH_START_MARKER.length;
      const end = text.indexOf(PATH_END_MARKER, afterStart);
      if (end === -1) {
        finish(null);
        return;
      }
      const probed = text.slice(afterStart, end);
      finish(probed === "" ? null : probed);
    });
  });
}

/**
 * Completes `PATH` in `hostEnv` mode from the user's login shell when invoked from a non-login context (e.g. SSH).
 * Skipped automatically in test environments, on Windows, when `--isolated-cli` is active, or when already resolved.
 */
export async function resolveHostEnv(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  hostEnv?: boolean;
  timeoutMs?: number;
  shell?: string;
  forceProbe?: boolean;
  platform?: NodeJS.Platform;
}): Promise<Record<string, string | undefined>> {
  const source = options?.env ?? process.env;
  const resolved: Record<string, string | undefined> = { ...source };
  if (options?.hostEnv === false || source.VOXLOOM_SHELL_ENV_RESOLVED === "1") {
    return resolved;
  }

  const platform = options?.platform ?? process.platform;
  if (!options?.forceProbe && (platform === "win32" || isTestEnvironment(source) || isRunningUnderTestHarness())) {
    resolved.VOXLOOM_SHELL_ENV_RESOLVED = "1";
    return resolved;
  }

  const probedPath = await probeLoginShellPath({
    env: source,
    ...(options?.shell === undefined ? {} : { shell: options.shell }),
    ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    platform,
  });
  if (probedPath !== null) {
    resolved.PATH = mergePathDirs(source.PATH ?? "", probedPath, platform === "win32" ? ";" : ":");
  }
  resolved.VOXLOOM_SHELL_ENV_RESOLVED = "1";
  return resolved;
}
