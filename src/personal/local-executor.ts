// Personal mode's same-user executor (design 2026-11-14 section 5, item 5): the directories and secret it needs under
// the data directory, and a supervisor that keeps one `agent-executor` child alive and ends it with its parent.
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BUILD_INFO } from "../build-info.ts";
import { EXECUTOR_LIFELINE_ENV } from "../executor/executor-main.ts";
import { ephemeralLocalDir, isPathOnNetworkFilesystem, socketPathLimit } from "../storage/sqlite-mode.ts";

export { socketPathLimit } from "../storage/sqlite-mode.ts";

export class LocalExecutorRefused extends Error {}

export interface LocalExecutorLayout { executorRoot: string; linkDir: string; secretFile: string; linkGroupGid: number; socketPath: string }

function resolveLocalExecutorLayout(root: string, platform: string, create: boolean): LocalExecutorLayout {
  const resolvedRoot = resolve(root);
  const inDataLink = join(resolvedRoot, "control", "local-link");
  const socketPath = join(inDataLink, "executor.sock");
  const fits = Buffer.byteLength(socketPath, "utf8") <= socketPathLimit(platform);
  let linkDir: string;
  if (!isPathOnNetworkFilesystem(resolvedRoot) && fits) linkDir = inDataLink;
  else {
    try { linkDir = ephemeralLocalDir("link", resolvedRoot, { mode: 0o750, tail: "executor.sock", platform, create }); }
    catch (error) { throw new LocalExecutorRefused(error instanceof Error ? error.message : String(error)); }
  }
  return { executorRoot: join(resolvedRoot, "local-executor"), linkDir, secretFile: join(resolvedRoot, "control", "local-executor-secret"), linkGroupGid: process.getgid?.() ?? -1, socketPath: join(linkDir, "executor.sock") };
}

/**
 * Plans the executor layout without creating or mutating anything on disk. The link directory keeps its
 * in-data-dir home only while the socket path fits the platform's unix-socket budget on a local filesystem;
 * a network filesystem or an over-budget path moves it to a short local directory keyed by the data path.
 * Refuses only when no local candidate works.
 */
export function planLocalExecutor(root: string, platform: string = process.platform): LocalExecutorLayout {
  return resolveLocalExecutorLayout(root, platform, false);
}

function ownDir(path: string, mode: number, gid?: number): void {
  mkdirSync(path, { recursive: true, mode });
  const uid = process.getuid!();
  const before = lstatSync(path);
  if (before.isSymbolicLink() || !before.isDirectory() || before.uid !== uid) throw new LocalExecutorRefused(`${path} is not a directory of this user`);
  if (gid !== undefined && before.gid !== gid) chownSync(path, uid, gid);
  chmodSync(path, mode);
}
const SECRET = /^[0-9a-f]{64}$/u;
function secretValid(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.uid === process.getuid!() && (st.mode & ~0o600 & 0o7777) === 0 && SECRET.test(readFileSync(path, "utf8").trim());
  } catch { return false; }
}

/** Creates the executor root (0700), link directory (0750, our gid) and registration secret (0600, reused when valid). */
export function prepareLocalExecutor(root: string, platform: string = process.platform): LocalExecutorLayout {
  const layout = resolveLocalExecutorLayout(root, platform, true);
  ownDir(join(resolve(root), "control"), 0o700);
  ownDir(layout.executorRoot, 0o700);
  ownDir(layout.linkDir, 0o750, layout.linkGroupGid);
  if (!secretValid(layout.secretFile)) {
    try { unlinkSync(layout.secretFile); } catch { /* absent */ }
    writeFileSync(layout.secretFile, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  }
  return layout;
}

/** The argv of `voxloom agent-executor` for this binary: the compiled executable itself, or `bun src/main.ts` for a source run. */
export function executorCommand(layout: Pick<LocalExecutorLayout, "executorRoot" | "linkDir" | "secretFile">): string[] {
  const args = ["agent-executor", "--data-dir", layout.executorRoot, "--link", join(layout.linkDir, "executor.sock"), "--secret-file", layout.secretFile];
  return BUILD_INFO.binaryMode === "compiled" ? [process.execPath, ...args] : [process.execPath, resolve(import.meta.dir, "../main.ts"), ...args];
}

const HOST_ENV_VOXLOOM_ALLOWLIST = new Set([
  "VOXLOOM_EXECUTOR_MODE",
  "VOXLOOM_HOST_ENV",
  "VOXLOOM_DWS_GATE",
  "VOXLOOM_DISABLE_DWS_SEATBELT",
  "VOXLOOM_CODING_EXECUTOR",
  "VOXLOOM_DWS_BINARY",
  "VOXLOOM_DWS_SHA256",
  "VOXLOOM_PROVIDER_SKILLS_DIR",
  "VOXLOOM_SHELL_ENV_RESOLVED",
  "VOXLOOM_SKIP_SHELL_ENV",
]);

function isBlockedHostEnvVar(name: string): boolean {
  if (name === EXECUTOR_LIFELINE_ENV) return true;
  const upper = name.toUpperCase();
  if (upper === "ORIGINAL_XDG_CURRENT_DESKTOP" || upper.startsWith("FLYBOTS_") || upper.startsWith("ELECTRON_") || upper.startsWith("CHROME_")) {
    return true;
  }
  if (upper.startsWith("VOXLOOM_")) return !HOST_ENV_VOXLOOM_ALLOWLIST.has(upper);
  return false;
}

/**
 * Environment handed to the local executor child.
 * - Legacy / `--isolated-cli` (`hostEnv !== true`): minimal explicit whitelist.
 * - Host-env mode (`hostEnv === true`): inherits the user's host variables (`PATH`, `HOME`, proxies, `SSH_AUTH_SOCK`,
 *   tool auth/env such as `GH_*`/`DWS_*`/`A1_*`, etc.) while strictly stripping VoxLoom and Flybots internal secrets/controls.
 */
export function executorEnvironment(
  source: Readonly<Record<string, string | undefined>> = process.env,
  options?: { hostEnv?: boolean },
): Record<string, string> {
  if (options?.hostEnv === true) {
    const environment: Record<string, string> = {};
    for (const [name, value] of Object.entries(source)) {
      if (value === undefined || name === "" || name.includes("\0") || name.includes("=") || value.includes("\0")) continue;
      if (isBlockedHostEnvVar(name)) continue;
      environment[name] = value;
    }
    environment.PATH = source.PATH ?? "";
    environment.HOME = source.HOME ?? homedir();
    environment.VOXLOOM_EXECUTOR_MODE = "local";
    environment.VOXLOOM_HOST_ENV = "1";
    environment.VOXLOOM_DWS_GATE = source.VOXLOOM_DWS_GATE === "0" ? "0" : "1";
    environment[EXECUTOR_LIFELINE_ENV] = "stdin";
    return environment;
  }
  const environment: Record<string, string> = { PATH: source.PATH ?? "", HOME: source.HOME ?? homedir(), VOXLOOM_EXECUTOR_MODE: "local", [EXECUTOR_LIFELINE_ENV]: "stdin" };
  for (const name of ["VOXLOOM_CODING_EXECUTOR", "VOXLOOM_DWS_BINARY", "VOXLOOM_DWS_SHA256", "VOXLOOM_PROVIDER_SKILLS_DIR"]) {
    const value = source[name];
    if (value !== undefined && value !== "") environment[name] = value;
  }
  return environment;
}

export type ExecutorState = "starting" | "connected" | "failed" | "stopped";
interface Child { readonly exited: Promise<number>; kill(signal?: "SIGTERM" | "SIGKILL"): void; readonly stdin?: { end(): unknown } | number | undefined }
export interface SupervisorOptions {
  command: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  /** Whether the executor is connected to the link server right now. */
  isLive: () => boolean;
  spawn?: (command: readonly string[], env: Record<string, string>, cwd: string | undefined) => Child;
  /** Restart delays double from `initialDelayMs` up to `maxDelayMs`. */
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** A child that ran at least this long was healthy: the failure streak resets. */
  stableMs?: number;
  /** Consecutive short-lived runs before the supervisor gives up and reports `failed`. */
  maxFailures?: number;
  /** SIGTERM to SIGKILL grace on stop. */
  graceMs?: number;
}

const defaultSpawn: NonNullable<SupervisorOptions["spawn"]> = (command, env, cwd) =>
  // stdin is the lifeline: a pipe only this process holds, closed by the OS if we die.
  Bun.spawn([...command], { env, ...(cwd === undefined ? {} : { cwd }), stdin: "pipe", stdout: "ignore", stderr: "inherit" }) as unknown as Child;

export class ExecutorSupervisor {
  readonly #options: Required<Omit<SupervisorOptions, "cwd">> & { cwd: string | undefined };
  #child: Child | null = null;
  #stopping = false;
  #failed = false;
  #failures = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** The child a {@link restart} is replacing: its exit is not a failure and the next one starts at once. */
  #replacing: Child | null = null;

  constructor(options: SupervisorOptions) {
    this.#options = {
      spawn: defaultSpawn, initialDelayMs: 250, maxDelayMs: 10_000, stableMs: 10_000, maxFailures: 5, graceMs: 5_000, cwd: undefined, ...options,
    };
  }

  get state(): ExecutorState {
    if (this.#failed) return "failed";
    if (this.#stopping) return "stopped";
    return this.#child !== null && this.#options.isLive() ? "connected" : "starting";
  }

  start(): void { this.#launch(); }

  #launch(): void {
    if (this.#stopping || this.#failed) return;
    const startedAt = Date.now();
    let child: Child;
    try { child = this.#options.spawn(this.#options.command, this.#options.env, this.#options.cwd); }
    catch { this.#afterExit(startedAt); return; }
    this.#child = child;
    void child.exited.then(() => undefined, () => undefined).then(() => {
      if (this.#child === child) this.#child = null;
      if (this.#replacing === child) { this.#replacing = null; this.#failures = 0; this.#launch(); return; }
      this.#afterExit(startedAt);
    });
  }

  /**
   * Replaces the running child with a fresh one (SIGTERM, SIGKILL after the grace period). The executor reads its model configuration when
   * it starts, so a provider added since needs this. Runs in flight end as `executor_disconnected`; not a failure, no backoff. A child that
   * is not running (starting, in backoff) is left to its own next start, which reads the current configuration anyway.
   */
  async restart(): Promise<void> {
    const child = this.#child;
    if (this.#stopping || this.#failed || child === null || this.#replacing !== null) return;
    this.#replacing = child;
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    try { (child.stdin as { end?: () => unknown } | undefined)?.end?.(); } catch { /* closed */ }
    const killed = new Promise<"timeout">((done) => { const timer = setTimeout(() => done("timeout"), this.#options.graceMs); timer.unref?.(); });
    if ((await Promise.race([child.exited.then(() => "exited" as const, () => "exited" as const), killed])) === "timeout") {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }
  }

  #afterExit(startedAt: number): void {
    if (this.#stopping) return;
    this.#failures = Date.now() - startedAt >= this.#options.stableMs ? 1 : this.#failures + 1;
    if (this.#failures >= this.#options.maxFailures) { this.#failed = true; return; }
    const delay = Math.min(this.#options.initialDelayMs * 2 ** (this.#failures - 1), this.#options.maxDelayMs);
    this.#timer = setTimeout(() => { this.#timer = null; this.#launch(); }, delay);
    this.#timer.unref?.();
  }

  /** SIGTERM, then SIGKILL after the grace period; resolves when the child is gone. Idempotent. */
  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer !== null) { clearTimeout(this.#timer); this.#timer = null; }
    const child = this.#child;
    if (child === null) return;
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    try { (child.stdin as { end?: () => unknown } | undefined)?.end?.(); } catch { /* closed */ }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const killed = new Promise<"timeout">((done) => { timer = setTimeout(() => done("timeout"), this.#options.graceMs); });
    const outcome = await Promise.race([child.exited.then(() => "exited" as const, () => "exited" as const), killed]);
    if (timer !== null) clearTimeout(timer);
    if (outcome === "timeout") { try { child.kill("SIGKILL"); } catch { /* gone */ } await child.exited.catch(() => undefined); }
    this.#child = null;
  }
}
