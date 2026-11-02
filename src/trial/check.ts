/**
 * `voxloom trial check`: a strictly read-only preflight telling a single user (in Chinese) whether this installation is
 * ready for a real personal-task trial, and how to fix each failing item.
 *
 * Read-only means: no writable store open, no migration, no session expiry, no file or directory created, no handshake
 * with the executor link. The only processes it may spawn are `<dws> version` (replaced minimal env), the OS service-state
 * query (`systemctl is-active` / `launchctl print`), read-only plist extraction (`plutil`), and the `id -u` the production boundary gate itself runs.
 *
 * Output never contains secrets: file contents are never read into a message (the secret file is only stat'ed), and
 * details carry paths, counts, codes and versions only.
 *
 * Executor session: a valid-proof handshake would be admitted AS the executor when no session is live, so it is never
 * attempted. `executorLink.isLive()` lives inside the Console process and the Console exposes no unauthenticated status
 * endpoint (none is added), so the command cannot prove the session; it reports a warning together with the probes it could
 * do (service state, a connect-only socket probe that writes nothing).
 */
import { runIsolation } from "../accounts/personal-tools/isolation-cli.ts";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { connect as netConnect } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import { PersonalControlStore, PersonalRecoveryError } from "../accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../accounts/personal-tools/credential-dirs.ts";
import { verifyDwsBinary } from "../accounts/personal-tools/dws-binary.ts";
import { getPersonalIsolationCapabilities } from "../accounts/personal-tools/isolation.ts";
import { resolveProviderRunMode } from "../accounts/personal-tools/provider-runner.ts";
import { REHEARSAL_ENV, resolvePersonalRehearsal } from "../accounts/personal-tools/rehearsal-driver.ts";
import { resolveExecutorConfig, type ResolvedExecutorConfig } from "../admin/console-server.ts";
import {
  BOUNDARY_REPORT_FILE, DEFAULT_AGENT_USER, DEFAULT_EXECUTOR_CODE_DIR, DEFAULT_MAX_REPORT_AGE_MS, boundaryReportSchema,
  evaluateBoundaryReport, installedUnitPath, type BoundaryReason,
} from "../executor/boundary-check.ts";
import { buildExecutorModelConfig } from "../executor/link-server.ts";
import { ChannelLedgerError, ChannelTaskLedger } from "../accounts/personal-tools/channel-ledger.ts";
import { readSettings } from "../config/settings.ts";
import { Registry } from "../storage/registry.ts";
import { resolvePaths } from "../config/paths.ts";
import { workspaceWriteDecision } from "../workspaces/write-isolation.ts";

export type TrialStatus = "ok" | "fail" | "warn" | "skip";
export interface TrialItem { id: string; title: string; status: TrialStatus; detail: string; fix: string }
export interface TrialReport {
  items: TrialItem[];
  /** A REAL single-user trial can start (no failing item before any rehearsal relaxation). */
  ready: boolean;
  /** `VOXLOOM_PERSONAL_REHEARSAL=1` is set in the checked environment. */
  rehearsal: boolean;
  /** A rehearsal could run with this installation: only the executor and the shared model are required for it. */
  rehearsalReady: boolean;
}

export interface TrialRunResult { status: number | null; stdout: string; timedOut: boolean; missing?: boolean }
export interface TrialRunOptions { env: Record<string, string>; timeoutMs: number; cwd?: string }
export type SocketProbe = "connected" | "missing" | "denied" | "refused" | "timeout";
export type ConnectedAccounts =
  | { kind: "count"; count: number } | { kind: "needs_migration" } | { kind: "busy" } | { kind: "no_store" } | { kind: "unavailable" };

export interface TrialDeps {
  env: Record<string, string | undefined>;
  platform: string;
  uid: number;
  now: () => number;
  /** uid of the executor account; undefined resolves it like the production gate does, null means unknown. */
  agentUid?: number | null;
  run: (command: string, args: readonly string[], options: TrialRunOptions) => Promise<TrialRunResult>;
  probeSocket: (socketPath: string) => Promise<SocketProbe>;
  connectedAccounts: (root: string) => ConnectedAccounts;
  /** DingTalk private-task facts (allow list, installations, ledger backlog); read-only. */
  channelTasks: (root: string, now: number) => ChannelTaskSnapshot;
  /** Home directory the Console's own config files are looked up under; defaults to `$HOME`, then the OS home. */
  home?: string;
}

export interface TrialOptions {
  /** `--shell-env`: check the shell's environment only, ignoring the Console's own config file. */
  shellEnv?: boolean;
  /** `--data-dir` was given explicitly: the Console's VOXLOOM_DATA_DIR is then never used as a hint. */
  dataDirExplicit?: boolean;
}

export const EXPECTED_DWS_VERSION = "1.0.62";
export const EXPECTED_DWS_COMMIT = "70323e14";
const SERVICE_NAME = "voxloom-agent-executor";
const LAUNCHD_LABEL = "com.voxloom.agent-executor";
const SOCKET_NAME = "executor.sock";
const CHILD_TIMEOUT_MS = 5_000;
const SOCKET_TIMEOUT_MS = 2_000;

// ------------------------------------------------------------------ system seams

export async function runCommand(command: string, args: readonly string[], options: TrialRunOptions): Promise<TrialRunResult> {
  let child;
  try {
    child = Bun.spawn([command, ...args], { env: options.env, cwd: options.cwd ?? "/", stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  } catch { return { status: null, stdout: "", timedOut: false, missing: true }; }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch { /* already gone */ } }, options.timeoutMs);
  try {
    const stdout = (await new Response(child.stdout).text()).slice(0, 64 * 1024);
    const status = await child.exited;
    return { status: timedOut ? null : status, stdout, timedOut };
  } catch { return { status: null, stdout: "", timedOut }; }
  finally { clearTimeout(timer); }
}

/** Connect-only: never writes a byte, so it cannot be admitted as (or disturb) the executor session. */
export function probeLinkSocket(path: string): Promise<SocketProbe> {
  try {
    if (!lstatSync(path).isSocket()) return Promise.resolve("refused");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return Promise.resolve(code === "EACCES" || code === "EPERM" ? "denied" : code === "ENOENT" ? "missing" : "refused");
  }
  return new Promise<SocketProbe>((resolve) => {
    const client = netConnect(path);
    const timer = setTimeout(() => { client.destroy(); resolve("timeout"); }, SOCKET_TIMEOUT_MS);
    client.once("connect", () => { clearTimeout(timer); client.destroy(); resolve("connected"); });
    client.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer); client.destroy();
      resolve(error.code === "EACCES" || error.code === "EPERM" ? "denied" : error.code === "ENOENT" ? "missing" : "refused");
    });
  });
}

/** Strictly read-only open (no migration, no session expiry, no file created); counts only. */
export function readConnectedAccounts(root: string): ConnectedAccounts {
  try {
    statSync(join(root, "control", "personal-tools.sqlite"));
  } catch { return { kind: "no_store" }; }
  let store: PersonalControlStore | undefined;
  try {
    store = PersonalControlStore.openReadOnly(root);
    return { kind: "count", count: store.countConnectedAccounts("dws") };
  } catch (error) {
    if (error instanceof PersonalRecoveryError) {
      if (error.reason === "STORE_BUSY") return { kind: "busy" };
      if (error.reason === "STORE_NEEDS_MIGRATION" || error.reason === "NOTHING_TO_RECOVER") return { kind: "needs_migration" };
      return { kind: "unavailable" };
    }
    if (error instanceof PersonalControlError) return { kind: "unavailable" };
    return { kind: "unavailable" };
  } finally { try { store?.close(); } catch { /* read-only handle */ } }
}

/** null = could not be read. `oldest*` are timestamps (ms) of the oldest offending row, null when none. */
export interface ChannelTaskSnapshot {
  /** Accounts that may start DingTalk private tasks (task-permission row, default enabled); null = could not be read. */
  users: number | null;
  /** Enabled installations in `private_task` mode. */
  installations: number | null;
  /** Isolation gates; absent or null in `shared_host` mode (the items are then skipped). `null` fields mean "could not be read". */
  multiUser?: null | {
    localExecution: "allowed" | "disabled" | null;
    pool: { reason: string | null; entries: Array<{ report: string }>; isolation: string } | null;
  };
  ledger: { kind: "absent" } | { kind: "unavailable" } | { kind: "ok"; oldestQueuedIntakeAt: number | null; oldestStuckDeliveryAt: number | null };
}
const INTAKE_STALE_MS = 60_000;
const DELIVERY_STUCK_MS = 5 * 60_000;

/** Strictly read-only: settings file read, registry and ledger opened read-only (nothing is created or migrated). */
export function readChannelTaskSnapshot(root: string, now: number): ChannelTaskSnapshot {
  let users: number | null = null;
  let multiUser: ChannelTaskSnapshot["multiUser"] = null;
  try {
    const report = runIsolation({ paths: resolvePaths(root, {}), action: "show" });
    if (report.gates !== null) multiUser = { localExecution: report.localExecution, pool: report.gates.pool };
  } catch {
    try { multiUser = readSettings(resolvePaths(root, {})).isolation.mode === "dedicated_executors" ? { localExecution: null, pool: null } : null; } catch { multiUser = null; }
  }
  let installations: number | null = null;
  let registry: Registry | null = null;
  try {
    registry = Registry.openReadOnly(join(root, "registry.sqlite"));
    if (registry !== null) installations = registry.listInstallations().filter((i) => i.state === "active" && i.taskMode === "private_task").length;
  } catch { installations = null; }
  finally { try { registry?.close(); } catch { /* read-only handle */ } }
  try {
    registry = Registry.openReadOnly(join(root, "registry.sqlite"));
    users = registry === null ? 0 : registry.accounts().listUsers().filter((u) => u.enabled && (registry!.accounts().channelTaskPermission(u.userId) ?? true)).length;
  } catch { users = null; }
  finally { try { registry?.close(); } catch { /* read-only handle */ } }
  let ledger: ChannelTaskSnapshot["ledger"];
  let handle: ChannelTaskLedger | null = null;
  try {
    handle = ChannelTaskLedger.openReadOnly(root);
    if (handle === null) ledger = { kind: "absent" };
    else {
      let oldestQueuedIntakeAt: number | null = null;
      let oldestStuckDeliveryAt: number | null = null;
      for (const row of handle.listIntake({ limit: 200 })) {
        if (row.state === "queued" && (oldestQueuedIntakeAt === null || row.receivedAt < oldestQueuedIntakeAt)) oldestQueuedIntakeAt = row.receivedAt;
        for (const d of handle.listDeliveries({ intakeId: row.intakeId })) {
          const since = d.state === "queued" ? d.nextAttemptAt : d.state === "sending" ? (d.claimedAt ?? d.createdAt) : null;
          if (since !== null && (oldestStuckDeliveryAt === null || since < oldestStuckDeliveryAt)) oldestStuckDeliveryAt = since;
        }
      }
      ledger = { kind: "ok", oldestQueuedIntakeAt, oldestStuckDeliveryAt };
    }
  } catch (error) {
    if (!(error instanceof ChannelLedgerError)) throw error;
    ledger = { kind: "unavailable" };
  } finally { try { handle?.close(); } catch { /* read-only handle */ } }
  void now;
  return { users, installations, ledger };
}

function systemDeps(): TrialDeps {
  return {
    env: process.env, platform: process.platform, uid: process.getuid?.() ?? -1, now: Date.now,
    run: runCommand, probeSocket: probeLinkSocket, connectedAccounts: readConnectedAccounts,
    channelTasks: readChannelTaskSnapshot,
  };
}

// ------------------------------------------------------------------ console config source

/** The keys a Console process reads that this preflight evaluates. VOXLOOM_DATA_DIR is only a hint (see runTrialCheck). */
export const CONSOLE_CONFIG_KEYS = [
  "VOXLOOM_EXECUTOR_MODE", "VOXLOOM_EXECUTOR_LINK_DIR", "VOXLOOM_EXECUTOR_LINK_GROUP", "VOXLOOM_EXECUTOR_LINK_GROUP_GID", "VOXLOOM_EXECUTOR_SECRET_FILE",
  "VOXLOOM_EXECUTOR_CODE_DIR", "VOXLOOM_DWS_BINARY", "VOXLOOM_DWS_SHA256", "VOXLOOM_PERSONAL_PROVIDER_SANDBOX", "VOXLOOM_PERSONAL_REHEARSAL",
  "VOXLOOM_DATA_DIR",
] as const;
const KNOWN_KEYS: ReadonlySet<string> = new Set(CONSOLE_CONFIG_KEYS);

interface ConsoleConfig { kind: "found"; description: string; values: Record<string, string>; notes: string[]; confirmed?: boolean; environmentFiles?: boolean }
type ConsoleConfigResult = ConsoleConfig | { kind: "none"; looked: string[] } | { kind: "unreadable"; path: string };

/** Splits a systemd `Environment=` value into `KEY=VALUE` assignments. Tolerant: quotes, backslash escapes, anything odd is skipped. */
function splitSystemdWords(value: string): string[] {
  const tokens: string[] = [];
  let current = ""; let quote: string | null = null; let started = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && i + 1 < value.length) { i += 1; current += value[i]; }
      else current += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (ch === " " || ch === "\t") { if (started || current !== "") tokens.push(current); current = ""; started = false; }
    else if (ch === "\\" && i + 1 < value.length) { i += 1; current += value[i]; started = true; }
    else { current += ch; started = true; }
  }
  if (started || current !== "") tokens.push(current);
  return tokens;
}

export function parseSystemdEnvironment(value: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const token of splitSystemdWords(value)) {
    const eq = token.indexOf("=");
    if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(token.slice(0, eq))) out.push([token.slice(0, eq), token.slice(eq + 1)]);
  }
  return out;
}

const MAX_CONFIG_BYTES = 256 * 1024;
function readBoundedConfig(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("config_not_regular");
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0, read = 0;
    do { read = readSync(fd, bytes, length, bytes.length - length, null); length += read; } while (read && length < bytes.length);
    if (length > MAX_CONFIG_BYTES) throw new Error("config_too_large");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0,length));
  } finally { closeSync(fd); }
}

/** A deliberately bounded EnvironmentFile subset: literal single-line values,
 * unquoted or wholly single/double quoted. No expansion or shell evaluation.
 * Unsupported continuation/escaping is unconfirmed, including on unrelated keys
 * whose multiline value could otherwise consume a later whitelisted assignment. */
function environmentFileValues(text: string): Record<string,string> | null {
  const values: Record<string,string> = {};
  if (text.includes("\0")) return null;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || /^[#;]/u.test(line)) continue;
    if (line.includes("\\")) return null;
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/u.exec(line);
    if (!assignment) continue; // systemd ignores non-assignments
    let value = assignment[2]!.trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0]!;
      if (value.length < 2 || !value.endsWith(quote) || value.slice(1,-1).includes(quote)) return null;
      value = value.slice(1,-1);
    } else if (/["']/u.test(value)) return null;
    if (KNOWN_KEYS.has(assignment[1]!)) values[assignment[1]!] = value;
  }
  return values;
}

function linuxConsoleConfig(home: string): ConsoleConfigResult {
  const base = join(home, ".config", "systemd", "user");
  const unit = join(base, "voxloom-console.service");
  const dropDir = join(base, "voxloom-console.service.d");
  let dropIns: string[] = [];
  try { dropIns = readdirSync(dropDir).filter(name => name.endsWith(".conf")).sort().map(name => join(dropDir,name)); }
  catch (error) { if (errno(error) !== "ENOENT") return { kind:"unreadable", path:dropDir }; }
  const files: Array<{path:string; text:string}> = [];
  for (const path of [unit,...dropIns]) {
    try { files.push({path,text:readBoundedConfig(path)}); }
    catch (error) { if (errno(error) !== "ENOENT") return {kind:"unreadable",path}; }
  }
  if (!files.length) return {kind:"none",looked:[unit,join(dropDir,"*.conf")]};
  const values: Record<string,string> = {};
  let environmentFiles: string[] = [], unset: string[] = [];
  let unitConfirmed = true;
  for (const file of files) {
    let section = "";
    for (const raw of file.text.split(/\r?\n/u)) {
      const heading = /^\s*\[([^\]]+)\]\s*$/u.exec(raw);
      if (heading) { section = heading[1]!; continue; }
      if (section !== "Service" || /^\s*[#;]/u.test(raw)) continue;
      if (raw.endsWith("\\")) unitConfirmed = false;
      const match = /^\s*(EnvironmentFile|Environment|UnsetEnvironment)\s*=(.*)$/u.exec(raw);
      if (!match) continue;
      const value=match[2]!.trim();
      if (match[1] !== "EnvironmentFile") {
        // Unit escapes/specifiers and unbalanced quoting require systemd's full
        // grammar; do not infer local trust from a partial interpretation.
        let quote: string | null = null;
        for (const ch of value) { if (quote === ch) quote = null; else if (!quote && (ch === '"' || ch === "'")) quote = ch; }
        if (quote || /[\\%]/u.test(value)) unitConfirmed = false;
      }
      if (match[1] === "EnvironmentFile") { if (!value) environmentFiles=[]; else environmentFiles.push(value); }
      else if (match[1] === "UnsetEnvironment") { if (!value) unset=[]; else unset.push(...splitSystemdWords(value)); }
      else {
        if (!value) { for (const key of Object.keys(values)) delete values[key]; }
        else for (const [key,entry] of parseSystemdEnvironment(value)) if (KNOWN_KEYS.has(key)) values[key]=entry;
      }
    }
  }
  let confirmed = unitConfirmed && environmentFiles.length <= 32;
  // EnvironmentFile values override every Environment= assignment, regardless
  // of where the directives appear. Later files win; an empty directive resets
  // the file list independently of the inline Environment= list.
  for (let spec of environmentFiles.slice(0,32)) {
    if (/^["']/u.test(spec) && spec.endsWith(spec[0]!)) spec=spec.slice(1,-1);
    const optional=spec.startsWith("-"); if (optional) spec=spec.slice(1);
    if (!isAbsolute(spec) || /[\\%*?\[\]"']/u.test(spec)) { confirmed=false; continue; }
    try {
      const entries=environmentFileValues(readBoundedConfig(spec));
      if (entries===null) confirmed=false;
      else Object.assign(values,entries);
    } catch(error) { if (!(optional && errno(error)==="ENOENT")) confirmed=false; }
  }
  // UnsetEnvironment is applied last, after both inline and file assignments.
  for (const entry of unset) {
    const eq=entry.indexOf("=");
    if(eq<0) delete values[entry];
    else if(values[entry.slice(0,eq)]===entry.slice(eq+1)) delete values[entry.slice(0,eq)];
  }
  return {kind:"found",description:files.map(file=>file.path).join("、"),values,confirmed,environmentFiles:environmentFiles.length>0,
    notes:confirmed ? [] : ["Environment/EnvironmentFile 配置无法完整只读解析，执行模式未确认（文件不可读、超出限制或使用不支持的语法）"]};
}

async function darwinConsoleConfig(home: string, deps: TrialDeps): Promise<ConsoleConfigResult> {
  const path = join(home, "Library", "LaunchAgents", "com.voxloom.console.plist");
  try { lstatSync(path); } catch { return { kind: "none", looked: [path] }; }
  const result = await deps.run("plutil", ["-extract", "EnvironmentVariables", "json", "-o", "-", path], { env: minimalEnv(), timeoutMs: CHILD_TIMEOUT_MS });
  if (result.status !== 0) return { kind: "unreadable", path };
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); } catch { return { kind: "unreadable", path }; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unreadable", path };
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) if (KNOWN_KEYS.has(key) && typeof value === "string") values[key] = value;
  return { kind: "found", description: path, values, notes: [] };
}

function readConsoleConfig(deps: TrialDeps): Promise<ConsoleConfigResult> | ConsoleConfigResult {
  const home = deps.home ?? deps.env.HOME ?? homedir();
  return deps.platform === "darwin" ? darwinConsoleConfig(home, deps) : linuxConsoleConfig(home);
}

/**
 * Evaluates against the Console's own environment when its config file exists (it wins over the shell), and says so.
 * Returns the environment to check, the extra items (source + one warning per differing key) and an optional data dir hint.
 */
async function resolveConfigSource(deps: TrialDeps, options: TrialOptions): Promise<{ env: TrialDeps["env"]; items: TrialItem[]; dataDirHint: string | null; modeConfirmed?: boolean }> {
  const title = "配置来源";
  if (options.shellEnv === true) {
    return { env: deps.env, dataDirHint: null,
      items: [item("config_source", title, "ok", "按 --shell-env：只使用当前 shell 的环境，不读取 Console 的配置文件。Console 实际使用的环境可能与此不同。")] };
  }
  const config = await readConsoleConfig(deps);
  const where = deps.platform === "darwin" ? "Console 的 LaunchAgent plist" : "Console 的 systemd 单元与 drop-in";
  if (config.kind === "none") {
    return { env: deps.env, dataDirHint: null,
      items: [item("config_source", title, "warn", `没有找到 ${where}（${config.looked.join("、")}），使用当前 shell 的环境；若 Console 的环境与此不同，结果会不准。`,
        "先安装并启动 Console，再运行本检查；或确认你的 shell 环境与 Console 一致。")] };
  }
  if (config.kind === "unreadable") {
    return { env: deps.env, dataDirHint: null, modeConfirmed: false,
      items: [item("config_source", title, "warn", `无法读取 ${where}：${config.path}，退回使用当前 shell 的环境。`, "检查该文件是否有效（plutil -lint），或用 --shell-env 明确使用 shell 环境。")] };
  }
  const env: Record<string, string | undefined> = { ...deps.env };
  const diffs: TrialItem[] = [];
  for (const key of CONSOLE_CONFIG_KEYS) {
    if (key === "VOXLOOM_DATA_DIR") continue;
    const shell = deps.env[key];
    const console = config.values[key];
    if (shell !== undefined && shell !== "" && shell !== console) {
      diffs.push(item(`config_diff_${key}`, `配置差异 ${key}`, "warn",
        config.environmentFiles ? "shell 与 Console 的已解析配置不同；本检查按 Console 配置为准，不显示 EnvironmentFile 的值。" : `你的 shell 里是 ${shell}，Console 配置里${console === undefined ? "没有设置" : `是 ${console}`}；本检查按 Console 配置为准。`,
        "要改变 Console 的行为，请修改 Console 配置并重启 Console；shell 里的值对 Console 无效。"));
    }
    if (console === undefined) delete env[key]; else env[key] = console;
  }
  const notes = config.notes.length > 0 ? `（${config.notes.join("；")}）` : "";
  const source = item("config_source", title, config.confirmed === false ? "fail" : "ok",
    `按 ${where} 的配置检查：${config.description}${notes}${diffs.length > 0 ? `；${diffs.length} 项与你的 shell 不同（见下）` : ""}。`);
  return { env, items: [source, ...diffs], modeConfirmed: config.confirmed !== false, dataDirHint: config.confirmed === false ? null : config.values.VOXLOOM_DATA_DIR ?? null };
}

// ------------------------------------------------------------------ helpers

const item = (id: string, title: string, status: TrialStatus, detail: string, fix = ""): TrialItem => ({ id, title, status, detail, fix });
const octal = (mode: number) => `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
function errno(error: unknown): string { return (error as NodeJS.ErrnoException | null)?.code ?? "EUNKNOWN"; }
function minimalEnv(): Record<string, string> { return { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: "/var/empty" }; }
function installer(platform: string): string {
  return platform === "darwin" ? "deploy/agent-executor/macos/install.sh" : "deploy/agent-executor/linux/install.sh";
}
function ageText(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  if (days >= 1) return `${days} 天前`;
  const hours = Math.floor(ms / 3_600_000);
  return hours >= 1 ? `${hours} 小时前` : "不到 1 小时前";
}
const dateText = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const sha256Of = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Parses `dws version`; accepts the `v` prefix the real binary prints (`Version:        v1.0.62`). */
export function parseDwsVersion(text: string): { version: string; commit: string | null } | null {
  const version = /^Version:\s+v?(\d+\.\d+\.\d+)\s*$/mu.exec(text)?.[1];
  if (!version) return null;
  const commit = /^Commit:\s+([0-9A-Za-z]+)\s*$/mu.exec(text)?.[1] ?? null;
  return { version, commit };
}

// ------------------------------------------------------------------ executor installation

const isLocalExecutor = (deps: TrialDeps) => deps.env.VOXLOOM_EXECUTOR_MODE === "local";
const consoleHome = (deps: TrialDeps) => deps.home ?? deps.env.HOME ?? homedir();
const LOCAL_SERVICE = "voxloom-local-executor.service";
const LOCAL_LABEL = "com.voxloom.local-executor";
const LOCAL_CONFIG_FIX = "在当前用户的 Console 服务配置中设置 VOXLOOM_EXECUTOR_MODE=local、VOXLOOM_EXECUTOR_LINK_DIR、VOXLOOM_EXECUTOR_LINK_GROUP_GID 和 VOXLOOM_EXECUTOR_SECRET_FILE，然后重启该用户的 Console 服务。";
function localUnitPath(deps: TrialDeps): string {
  return deps.platform === "darwin" ? join(consoleHome(deps), "Library/LaunchAgents", `${LOCAL_LABEL}.plist`)
    : join(consoleHome(deps), ".config/systemd/user", LOCAL_SERVICE);
}
function localServiceFix(deps: TrialDeps): string {
  return deps.platform === "darwin"
    ? `检查 ${localUnitPath(deps)}，然后用 launchctl kickstart -k gui/${deps.uid}/${LOCAL_LABEL} 启动当前用户的执行服务。`
    : `检查 ${localUnitPath(deps)}，然后用 systemctl --user start ${LOCAL_SERVICE} 启动当前用户的执行服务；用 systemctl --user status ${LOCAL_SERVICE} 查看原因。`;
}

/** Inspect the user service's configured executable, never execute it or infer an authenticated session. */
async function checkLocalInstallation(deps: TrialDeps): Promise<TrialItem[]> {
  const path = localUnitPath(deps), fix = localServiceFix(deps);
  const title = "当前用户执行服务配置";
  let args: string[] = [];
  try {
    const st = lstatSync(path);
    if (!st.isFile() || (st.uid !== deps.uid && st.uid !== 0) || (st.mode & 0o022)) throw new Error("unsafe_unit");
  } catch {
    return [item("executor_code", "本机执行服务程序", "skip", "先修复当前用户的执行服务配置。"),
      item("executor_unit", title, "fail", `用户服务配置缺失或不安全：${path}（需为当前用户或 root 拥有、其他用户不可写的普通文件）。`, fix)];
  }
  if (deps.platform === "darwin") {
    const result = await deps.run("plutil", ["-extract", "ProgramArguments", "json", "-o", "-", path], { env: minimalEnv(), timeoutMs: CHILD_TIMEOUT_MS });
    try { const parsed: unknown = JSON.parse(result.stdout); if (result.status === 0 && Array.isArray(parsed) && parsed.every(value => typeof value === "string")) args = parsed; } catch { /* invalid config */ }
  } else {
    let drops: string[] = [];
    try { drops = readdirSync(`${path}.d`).filter(name => name.endsWith(".conf")).sort().map(name => join(`${path}.d`, name)); } catch { /* no drop-ins */ }
    for (const file of [path, ...drops]) {
      try {
        const st = lstatSync(file);
        if (!st.isFile() || (st.uid !== deps.uid && st.uid !== 0) || (st.mode & 0o022)) throw new Error("unsafe_unit");
        for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
          const match = /^\s*ExecStart\s*=(.*)$/u.exec(line);
          if (match) args = splitSystemdWords(match[1]!);
        }
      } catch { args = []; break; }
    }
  }
  const unit = item("executor_unit", title, "ok", `${path} 存在，使用当前用户服务。`);
  const executable = args[0];
  if (!executable || !isAbsolute(executable) || basename(executable) !== "voxloom" || args[1] !== "agent-executor") {
    return [item("executor_code", "本机执行服务程序", "fail", "无法确认执行程序：只支持直接运行绝对路径的 voxloom agent-executor；解释器、包装脚本或其他命令形状未被验证。", fix), unit];
  }
  try {
    const st = statSync(executable);
    accessSync(executable, constants.X_OK);
    if (!st.isFile() || !(st.mode & 0o111) || (st.mode & 0o022) || (st.uid !== deps.uid && st.uid !== 0)) throw new Error("unsafe_executable");
    return [item("executor_code", "本机执行服务程序", "ok", `${executable} 存在、可执行且其他用户不可写；local 模式使用 Console 同一系统帐号，无需隔离代码副本。`), unit];
  } catch {
    return [item("executor_code", "本机执行服务程序", "fail", `用户服务配置的程序缺失、不可执行或权限不安全：${executable}。`, `更新当前用户安装的 VoxLoom，并检查用户服务的程序路径及文件权限。${fix}`), unit];
  }
}

function checkCode(env: TrialDeps["env"]): TrialItem {
  const title = "执行服务代码副本";
  const codeDir = env.VOXLOOM_EXECUTOR_CODE_DIR ?? DEFAULT_EXECUTOR_CODE_DIR;
  const fix = `用管理员权限运行 ${installer(process.platform)}（可先加 --dry-run 预览）安装或更新代码副本。`;
  let binary: Buffer;
  let recorded: string;
  try { binary = readFileSync(join(codeDir, "voxloom")); }
  catch { return item("executor_code", title, "fail", `在 ${codeDir} 找不到代码副本 voxloom，执行服务尚未安装。`, fix); }
  try { recorded = readFileSync(join(codeDir, "voxloom.sha256"), "utf8").trim().split(/\s+/u)[0] ?? ""; }
  catch { return item("executor_code", title, "fail", `找不到安装时记录的哈希文件 ${join(codeDir, "voxloom.sha256")}。`, fix); }
  if (!/^[0-9a-f]{64}$/u.test(recorded)) return item("executor_code", title, "fail", "哈希记录文件格式无效。", fix);
  if (sha256Of(binary) !== recorded) {
    return item("executor_code", title, "fail", `代码副本 ${join(codeDir, "voxloom")} 的内容与安装时记录的 sha256 不一致。`, `${fix} 不要手工替换该文件。`);
  }
  return item("executor_code", title, "ok", `${join(codeDir, "voxloom")} 存在且与记录的 sha256 一致。`);
}

function checkUnit(platform: string, env: TrialDeps["env"]): TrialItem {
  const what = platform === "darwin" ? "launchd plist" : "systemd 单元";
  const path = installedUnitPath(platform, env);
  try {
    lstatSync(path);
    return item("executor_unit", `执行服务 ${what}`, "ok", `${path} 存在。`);
  } catch {
    return item("executor_unit", `执行服务 ${what}`, "fail", `${what}不存在：${path}`,
      `用管理员权限运行 ${installer(platform)} 安装执行服务。`);
  }
}

const CONFIG_FIX = "在 Console 的运行环境中设置 VOXLOOM_EXECUTOR_LINK_DIR、VOXLOOM_EXECUTOR_LINK_GROUP（或 VOXLOOM_EXECUTOR_LINK_GROUP_GID）、"
  + "VOXLOOM_EXECUTOR_SECRET_FILE 三项，然后重启 Console；macOS 可用执行服务安装脚本的 --wire-console 自动写入管理员的 console LaunchAgent，或在 deploy/launchd/install.sh 运行时带上这些变量；安装脚本结尾会打印具体取值（见 deploy/agent-executor/README.md「Console configuration」）。";

function checkLinkDir(config: ResolvedExecutorConfig | null, uid: number, local = false): TrialItem {
  const title = "执行服务链接目录";
  if (config === null) return item("executor_link_dir", title, "skip", "依赖 Console 执行服务配置，配置解析后再检查。");
  const fix = local ? `链接目录应归运行 Console 的当前用户、属组 gid ${config.linkGroupGid}，权限为 0750。当前用户可用 chmod 0750 修复目录权限；检查本机执行服务与 Console 的链接目录配置。` : `让该目录属主为运行 Console 的用户、属组为链接组、权限为 0750：sudo chown <管理员>:<链接组> '${config.linkDir}' && sudo chmod 0750 '${config.linkDir}'；`
    + "若目录不存在，重新运行执行服务安装脚本。";
  let st;
  try { st = lstatSync(config.linkDir); }
  catch { return item("executor_link_dir", title, "fail", `链接目录不存在：${config.linkDir}`, fix); }
  if (st.isSymbolicLink() || !st.isDirectory()) return item("executor_link_dir", title, "fail", `${config.linkDir} 不是普通目录。`, fix);
  const problems: string[] = [];
  if (st.uid !== uid) problems.push(`属主 uid ${st.uid} 不是当前用户 ${uid}`);
  if (st.gid !== config.linkGroupGid) problems.push(`属组 gid ${st.gid} 不是配置的链接组 ${config.linkGroupGid}`);
  if ((st.mode & 0o7777) !== 0o750) problems.push(`权限 ${octal(st.mode)}，必须是 0750`);
  if (problems.length > 0) return item("executor_link_dir", title, "fail", `${config.linkDir}：${problems.join("；")}。`, fix);
  return item("executor_link_dir", title, "ok", `${config.linkDir} 属主、属组与权限 0750 均正确。`);
}

function checkSecret(config: ResolvedExecutorConfig | null, uid: number, local = false): TrialItem {
  const title = local ? "Console 侧链接密钥文件" : "管理员侧链接密钥文件";
  if (config === null) return item("executor_secret", title, "skip", "依赖 Console 执行服务配置，配置解析后再检查。");
  const fix = local ? `当前用户的 Console 与本机执行服务应配置同一密钥文件；文件须归当前用户、非空且权限不超过 0600，可用 chmod 600 修复权限。请检查 ${config.secretFile}。` : `密钥文件应由运行 Console 的用户拥有且权限不超过 0600：chmod 600 '${config.secretFile}'；文件不存在时重新运行执行服务安装脚本（不会改动现有密钥以外的内容）。`;
  let st;
  try { st = lstatSync(config.secretFile); }
  catch { return item("executor_secret", title, "fail", `密钥文件不存在：${config.secretFile}`, fix); }
  if (!st.isFile()) return item("executor_secret", title, "fail", `${config.secretFile} 不是普通文件。`, fix);
  const problems: string[] = [];
  if (st.uid !== uid) problems.push(`属主 uid ${st.uid} 不是当前用户 ${uid}`);
  if ((st.mode & ~0o600 & 0o7777) !== 0) problems.push(`权限 ${octal(st.mode)} 过宽，必须不超过 0600`);
  if (st.size === 0) problems.push("文件为空");
  if (problems.length > 0) return item("executor_secret", title, "fail", `${config.secretFile}：${problems.join("；")}。`, fix);
  return item("executor_secret", title, "ok", `${config.secretFile} 属主与权限正确（内容不会被读取或显示）。`);
}

// ------------------------------------------------------------------ executor session

type ServiceState = "active" | "inactive" | "unknown";

async function serviceState(deps: TrialDeps): Promise<ServiceState> {
  const darwin = deps.platform === "darwin", local = isLocalExecutor(deps);
  const env = minimalEnv();
  if (local) {
    env.HOME = consoleHome(deps);
    if (!darwin) {
      env.XDG_RUNTIME_DIR = deps.env.XDG_RUNTIME_DIR || `/run/user/${deps.uid}`;
      env.DBUS_SESSION_BUS_ADDRESS = deps.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${env.XDG_RUNTIME_DIR}/bus`;
    }
  }
  const result = await deps.run(darwin ? "launchctl" : "systemctl",
    darwin ? ["print", local ? `gui/${deps.uid}/${LOCAL_LABEL}` : `system/${LAUNCHD_LABEL}`]
      : local ? ["--user", "is-active", LOCAL_SERVICE] : ["is-active", SERVICE_NAME], { env, timeoutMs: CHILD_TIMEOUT_MS });
  if (result.missing || result.timedOut) return "unknown";
  if (darwin) {
    if (result.status === 0) return /\bstate = running\b/u.test(result.stdout) ? "active" : "inactive";
    return result.status === 113 ? "inactive" : "unknown"; // 113: service not found in the domain
  }
  const word = result.stdout.trim();
  if (word === "active" && result.status === 0) return "active";
  return /^(inactive|failed|deactivating|activating)$/u.test(word) ? "inactive" : "unknown";
}

async function checkSession(config: ResolvedExecutorConfig | null, deps: TrialDeps): Promise<TrialItem> {
  const title = "执行服务会话在线";
  if (config === null) return item("executor_session", title, "skip", "依赖 Console 执行服务配置，配置解析后再检查。");
  const darwin = deps.platform === "darwin";
  const state = await serviceState(deps);
  if (state === "inactive" && isLocalExecutor(deps)) return item("executor_session", title, "fail", `当前用户执行服务（${darwin ? LOCAL_LABEL : LOCAL_SERVICE}）没有在运行，Console 收不到会话。`, localServiceFix(deps));
  if (state === "inactive") {
    return item("executor_session", title, "fail", `执行服务（${darwin ? LAUNCHD_LABEL : SERVICE_NAME}）没有在运行，Console 收不到会话。`,
      darwin ? `sudo launchctl kickstart -k system/${LAUNCHD_LABEL}；若提示找不到服务，重新运行 ${installer("darwin")}。`
        : `sudo systemctl start ${SERVICE_NAME}（并用 systemctl status ${SERVICE_NAME} 查看失败原因）；若单元不存在，重新运行 ${installer("linux")}。`);
  }
  const socketPath = join(config.linkDir, SOCKET_NAME);
  const probe = await deps.probeSocket(socketPath);
  if (probe === "missing") {
    return item("executor_session", title, "fail", `链接 socket 不存在：${socketPath}，Console 没有在监听执行服务链接。`,
      "确认 Console 已启动且带有执行服务三项环境变量；Console 日志出现 “executor link disabled” 表示被拒绝（目录或密钥权限不对），修好后重启 Console。");
  }
  if (probe === "denied") {
    return item("executor_session", title, "fail", `没有权限连接 ${socketPath}。`,
      isLocalExecutor(deps) ? "确认 Console 与本机执行服务使用同一系统帐号，链接目录归该帐号且权限为 0750，socket 的属组与 Console 配置一致、权限为 0660。" : "当前用户需在链接组（默认 voxloom-link）中；加入后重新登录（组成员关系只在登录时读取），再重启 Console。");
  }
  if (probe === "refused" || probe === "timeout") {
    return item("executor_session", title, "fail", `${socketPath} 存在但没有进程在监听（${probe === "timeout" ? "连接超时" : "连接被拒绝"}）。`,
      "重启 Console 让它重新创建并监听该 socket；仍失败时查看 Console 日志。");
  }
  const service = state === "active" ? "服务状态：运行中" : "服务状态：无法查询";
  return item("executor_session", title, "warn",
    `无法从命令行确认会话在线（为避免被误当作执行服务，不做带密钥证明的握手）。已做的只读探测：${service}；链接 socket 可连接（只连接，不发送数据）。`,
    isLocalExecutor(deps) ? `请在 Console 确认执行服务会话状态；socket 可连接不能证明已认证。${localServiceFix(deps)}` : "在 Console 打开「我的账号」，DWS 一行显示“dws：可用”即表示会话已在线；显示“dws：不可用（执行服务未在线）”时，重启执行服务后再看；显示“（隔离边界未验证）”时，重新运行边界验证。");
}

// ------------------------------------------------------------------ boundary report

function boundaryText(reason: BoundaryReason, platform: string, agentUser: string): { detail: string; fix: string } {
  const rerun = "以管理员身份重新运行 scripts/verify-agent-boundary.sh 生成新的边界报告（需在重新登录、执行服务在线之后）。";
  const unit = platform === "darwin" ? "plist" : "systemd 单元";
  switch (reason) {
    case "report_missing": return { detail: "还没有边界报告（没有边界报告就不会开放个人任务）。", fix: rerun };
    case "report_unsafe": return { detail: "边界报告文件不安全：必须是当前用户拥有、权限不超过 0600 的普通文件。", fix: `${rerun} 若文件是别人写入的，请删除后重新生成。` };
    case "report_invalid": return { detail: "边界报告格式无效，或缺少本平台必需的探测项。", fix: rerun };
    case "report_not_ok": return { detail: "边界报告里有探测项未通过：执行账号仍能访问不该访问的东西。", fix: `${rerun} 先按脚本输出的失败项收紧权限（常见：chmod 0700 ~）。` };
    case "report_stale": return { detail: "边界报告已过期。", fix: rerun };
    case "code_mismatch": return { detail: "边界报告对应的代码副本与现在安装的不一致（代码被更新过）。", fix: rerun };
    case "code_unreadable": return { detail: "无法读取代码副本的哈希记录（voxloom.sha256）。", fix: `先修复「执行服务代码副本」一项，再${rerun}` };
    case "platform_mismatch": return { detail: "边界报告来自另一个平台。", fix: rerun };
    case "unit_unreadable": return { detail: `无法读取已安装的 ${unit}，或报告中没有记录它。`, fix: `先修复「${unit}」一项，再${rerun}` };
    case "unit_mismatch": return { detail: `边界报告对应的 ${unit} 与现在安装的不一致（${unit}被改过）。`, fix: rerun };
    case "agent_unknown": return { detail: `无法确定执行账号 ${agentUser} 的 uid（账号不存在？）。`, fix: `运行执行服务安装脚本创建账号 ${agentUser}；账号名不同时设置 VOXLOOM_EXECUTOR_AGENT_USER。` };
    case "agent_uid_mismatch": return { detail: `边界报告的 uid 不是执行账号 ${agentUser}（或与当前用户相同）。`, fix: `务必以执行账号运行：${rerun}` };
    case "ok": return { detail: "", fix: "" };
  }
}

function checkBoundary(root: string, deps: TrialDeps): TrialItem {
  const title = "隔离边界报告";
  const env = deps.env;
  const platform = deps.platform;
  const codeDir = env.VOXLOOM_EXECUTOR_CODE_DIR ?? DEFAULT_EXECUTOR_CODE_DIR;
  const envDays = Number(env.VOXLOOM_EXECUTOR_BOUNDARY_MAX_AGE_DAYS);
  const maxAge = Number.isFinite(envDays) && envDays > 0 ? envDays * 86_400_000 : DEFAULT_MAX_REPORT_AGE_MS;
  const now = deps.now();
  let reason: BoundaryReason;
  try {
    reason = evaluateBoundaryReport({
      adminRoot: root, codeDir, platform, env, uid: deps.uid, now: () => now,
      ...(deps.agentUid === undefined ? {} : { agentUid: deps.agentUid }),
    });
  } catch { reason = "report_unsafe"; }
  // Age and expiry come from the report itself, read only when it is a safe, well-formed file.
  let createdAt: number | null = null;
  if (reason !== "report_missing" && reason !== "report_unsafe" && reason !== "report_invalid") {
    try {
      const parsed = boundaryReportSchema.safeParse(JSON.parse(readFileSync(join(root, "control", BOUNDARY_REPORT_FILE), "utf8")));
      if (parsed.success) createdAt = Date.parse(parsed.data.createdAt);
    } catch { /* reason already says why */ }
  }
  const timing = createdAt === null || !Number.isFinite(createdAt) ? ""
    : `报告生成于 ${ageText(Math.max(0, now - createdAt))}（${dateText(createdAt)}），${createdAt + maxAge > now ? "将于" : "已于"} ${dateText(createdAt + maxAge)} ${createdAt + maxAge > now ? "到期" : "过期"}。`;
  if (reason === "ok") return item("boundary_report", title, "ok", `边界报告有效。${timing}`);
  const text = boundaryText(reason, platform, env.VOXLOOM_EXECUTOR_AGENT_USER || DEFAULT_AGENT_USER);
  return item("boundary_report", title, "fail", `${text.detail}${timing ? ` ${timing}` : ""}（原因码 ${reason}）`, text.fix);
}

// ------------------------------------------------------------------ DWS

function checkDwsBinary(env: TrialDeps["env"]): { item: TrialItem; path: string | null } {
  const title = "DWS 二进制";
  const result = verifyDwsBinary({ env });
  if (result.ok) return { item: item("dws_binary", title, "ok", `${result.path} 已配置，哈希与 VOXLOOM_DWS_SHA256 一致。`), path: result.path };
  switch (result.reason) {
    case "dws_binary_unconfigured":
      return { path: null, item: item("dws_binary", title, "fail", "没有配置 DWS 二进制：需要 VOXLOOM_DWS_BINARY 和 VOXLOOM_DWS_SHA256。",
        "把 dws 1.0.62 放到只有你可写的目录，设置 VOXLOOM_DWS_BINARY=<绝对路径>，并用 shasum -a 256 <路径> 算出哈希设置 VOXLOOM_DWS_SHA256，然后重启 Console（macOS：执行服务安装脚本的 --wire-console 加 --dws-binary/--dws-sha256，或给 deploy/launchd/install.sh 设置这两个变量）。") };
    case "dws_binary_invalid":
      return { path: null, item: item("dws_binary", title, "fail", "DWS 二进制路径无效或不安全（路径必须是绝对路径、非符号链接、可执行、他人不可写，且各级上层目录只归 root 或你所有）。",
        "改用位于你自己目录下的绝对路径，去掉符号链接，chmod go-w 该文件及上层目录，确认哈希值是 64 位十六进制。") };
    case "dws_binary_mismatch":
      return { path: null, item: item("dws_binary", title, "fail", "DWS 二进制的哈希与 VOXLOOM_DWS_SHA256 不一致。",
        "确认二进制是要用的 1.0.62 版本，重新计算 shasum -a 256 并更新 VOXLOOM_DWS_SHA256（不要信任来源不明的文件），然后重启 Console。") };
  }
}

async function checkDwsVersion(path: string | null, deps: TrialDeps): Promise<TrialItem> {
  const title = "DWS 版本";
  if (path === null) return item("dws_version", title, "skip", "依赖 DWS 二进制校验，通过后再检查版本。");
  const fix = `换成 DWS ${EXPECTED_DWS_VERSION}（commit ${EXPECTED_DWS_COMMIT}）并更新 VOXLOOM_DWS_SHA256；本次试用只验证过这一版的输出格式。`;
  const result = await deps.run(path, ["version"], { env: minimalEnv(), timeoutMs: CHILD_TIMEOUT_MS });
  if (result.timedOut) return item("dws_version", title, "fail", "运行 dws version 超时。", "手工运行 dws version 看是否卡住（例如在等待网络或钥匙串）。");
  if (result.missing || result.status !== 0) return item("dws_version", title, "fail", `dws version 运行失败（退出码 ${result.status ?? "无"}）。`, "手工运行 dws version 查看错误；确认二进制与本机架构匹配。");
  const parsed = parseDwsVersion(result.stdout);
  if (parsed === null) return item("dws_version", title, "fail", "dws version 的输出无法识别。", fix);
  if (parsed.version !== EXPECTED_DWS_VERSION) return item("dws_version", title, "fail", `DWS 版本是 ${parsed.version}，需要 ${EXPECTED_DWS_VERSION}。`, fix);
  if (parsed.commit !== null && parsed.commit !== EXPECTED_DWS_COMMIT) {
    return item("dws_version", title, "warn", `版本 ${parsed.version} 正确，但 commit ${parsed.commit} 与已验证的 ${EXPECTED_DWS_COMMIT} 不同。`,
      "可以继续，但这不是验证过的构建；遇到解析异常时请先换回已验证的构建。");
  }
  return item("dws_version", title, "ok", `DWS ${parsed.version}${parsed.commit ? `（commit ${parsed.commit}）` : ""}，与已验证版本一致。`);
}

function checkRunMode(root: string, deps: TrialDeps): TrialItem {
  const title = "DWS 运行方式";
  const mode = resolveProviderRunMode(deps.env, deps.platform);
  const setting = "VOXLOOM_PERSONAL_PROVIDER_SANDBOX";
  if (typeof mode === "object") {
    return mode.notReady === "dws_sandbox_unavailable"
      ? item("dws_run_mode", title, "fail", "要求了沙箱，但当前平台没有可用的沙箱后端（仅 macOS 支持）。", `去掉 ${setting}=required 使用默认的未沙箱方式，或改在 macOS 上运行。`)
      : item("dws_run_mode", title, "fail", `${setting} 的值无效（只接受 required 或留空）。`, `删除 ${setting} 或设为 required，然后重启 Console。`);
  }
  if (mode === "sandboxed" && deps.platform === process.platform && !getPersonalIsolationCapabilities(deps.platform).backendAvailable) {
    return item("dws_run_mode", title, "fail", "要求了沙箱，但本机沙箱后端不可用。", `修复沙箱后端，或去掉 ${setting}=required 使用未沙箱方式。`);
  }
  try { createPersonalCredentialDirs(root).assertRootValid(); }
  catch { return item("dws_run_mode", title, "fail", "个人凭据目录的根不安全（数据目录必须存在、归你所有且不可被他人写）。", "确认数据目录归当前用户、权限为 0700 且路径不含符号链接，然后先启动一次 Console。"); }
  return mode === "sandboxed"
    ? item("dws_run_mode", title, "ok", "沙箱（macOS Seatbelt）。")
    : item("dws_run_mode", title, "ok", "未沙箱（默认）：DWS 以你的用户权限运行，只适合单用户试用。");
}

function checkWorkspaceWrite(root: string, deps: TrialDeps): TrialItem {
  const title = "Agent 工作目录写入";
  try {
    const decision = workspaceWriteDecision(resolvePaths(root, {}), deps.env);
    if (decision.sandbox === "active") return item("workspace_write", title, "ok", "沙箱已启用：Agent 工作目录按配置可写，命令环境不含密钥。");
    if (decision.override) {
      return item("workspace_write", title, "warn", "已确认无沙箱写入：Agent 命令以当前系统账号权限运行，可访问该账号能访问的一切。",
        "只适合单用户试用；多人使用请启用账号沙箱，或执行 voxloom config set --workspace-write-without-sandbox false 关闭。");
    }
    return item("workspace_write", title, "skip", "未启用沙箱、未确认无沙箱写入：工作目录只读。", "");
  } catch {
    return item("workspace_write", title, "skip", "无法读取设置：工作目录按只读处理。", "");
  }
}

// ------------------------------------------------------------------ model, account, gate

function checkModel(root: string): TrialItem {
  const title = "共享模型";
  const fix = "用 voxloom provisions add-provider 添加提供方并 voxloom provisions share --provider ID 共享至少一个模型，然后重启 Console。";
  try {
    const config = buildExecutorModelConfig(root);
    const models = Object.keys(config.runtimeModels.catalog).length;
    const providers = Object.keys(config.runtimeModels.providers).length;
    if (models === 0) return item("model_provisions", title, "fail", "平台还没有下发任何可共享的模型，执行服务将没有可用模型。", fix);
    return item("model_provisions", title, "ok", `已下发 ${models} 个共享模型（${providers} 个提供方），执行服务可得到 model.config（不含密钥与上游地址）。`);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "model_config_too_large";
    return item("model_provisions", title, "fail", tooLarge ? "共享模型配置过大，放不进一条链接消息。" : "无法读取模型下发配置（provisions.json 缺失、损坏或不合法）。",
      tooLarge ? "减少共享的模型数量。" : fix);
  }
}

function checkAccount(root: string, deps: TrialDeps): TrialItem {
  const title = "DWS 账号连接";
  const start = "先启动一次 Console（它会创建/迁移个人任务控制库），再重新运行本检查。";
  let result: ConnectedAccounts;
  try { result = deps.connectedAccounts(root); } catch { result = { kind: "unavailable" }; }
  switch (result.kind) {
    case "count":
      return result.count > 0 ? item("dws_account", title, "ok", `${result.count} 位用户已连接 DWS。`)
        : item("dws_account", title, "warn", "还没有用户连接 DWS。", "通过预检后，在 Console 的「我的账号」连接 DWS（设备码登录并核对身份）。");
    case "needs_migration": return item("dws_account", title, "warn", "个人任务控制库需要迁移，只读检查不会改动它，无法统计已连接账号。", start);
    case "busy": return item("dws_account", title, "warn", "Console 正在写入，稍后重试。", "稍等几秒后重新运行本检查。");
    case "no_store": return item("dws_account", title, "warn", "个人任务控制库还不存在，尚无任何连接。", start);
    case "unavailable": return item("dws_account", title, "warn", "暂时无法只读打开控制库（可能正忙或版本不受支持），无法统计已连接账号。", "稍后重试；持续失败时查看 Console 日志。");
  }
}

/**
 * DingTalk private tasks. "Not set up" (no private-task installation, no ledger trouble) reports every item
 * as skip, which never affects the verdict. "Set up but broken" fails: a private-task installation while no account may start tasks
 * (every message would be refused) or a backlog the Console is not consuming. Unreadable inputs only warn.
 */
function checkChannelTasks(root: string, deps: TrialDeps): TrialItem[] {
  const now = deps.now();
  let snap: ChannelTaskSnapshot;
  try { snap = deps.channelTasks(root, now); } catch { snap = { users: null, installations: null, ledger: { kind: "unavailable" } }; }
  const ledger = snap.ledger;
  const stale = ledger.kind === "ok" && ledger.oldestQueuedIntakeAt !== null && now - ledger.oldestQueuedIntakeAt > INTAKE_STALE_MS;
  const stuck = ledger.kind === "ok" && ledger.oldestStuckDeliveryAt !== null && now - ledger.oldestStuckDeliveryAt > DELIVERY_STUCK_MS;
  const setUp = snap.users === null || (snap.installations ?? 0) > 0 || stale || stuck;
  const off = "未启用钉钉私有任务（未设置，不影响试用）。";
  const titles = ["钉钉任务权限", "钉钉私有任务安装", "钉钉私有任务账本"] as const;
  const unread = "无法只读读取，稍后重试；持续失败时查看 Console 日志。";
  const users = !setUp ? item("channel_users", titles[0], "skip", off)
    : snap.users === null ? item("channel_users", titles[0], "warn", "无法只读读取帐号的钉钉任务权限。", "确认平台注册表可读。")
    : snap.users > 0 ? item("channel_users", titles[0], "ok", `${snap.users} 个启用的帐号可以发起钉钉任务（默认开启，可在 Console「帐号」页关闭）。`)
    : item("channel_users", titles[0], "fail", "有安装处于私有任务模式，但所有帐号的钉钉任务权限都已关闭（或还没有帐号），钉钉消息都会被拒绝。",
      "voxloom channel users enable <帐号 UUID>；或在 Console「帐号」页开通。");
  const installs = !setUp ? item("channel_installation", titles[1], "skip", off)
    : snap.installations === null ? item("channel_installation", titles[1], "warn", "无法只读读取平台注册表，不能统计私有任务安装。", unread)
    : snap.installations > 0 ? item("channel_installation", titles[1], "ok", `${snap.installations} 个启用的安装处于私有任务模式。`)
    : item("channel_installation", titles[1], "warn", "没有启用的安装处于私有任务模式（信息）。", "在 Console 的安装页面把要用的安装切到「私有任务」。");
  const ledgerItem = !setUp && ledger.kind !== "unavailable" ? item("channel_ledger", titles[2], "skip", off)
    : ledger.kind === "unavailable" ? item("channel_ledger", titles[2], "warn", "暂时无法只读打开入口账本（正忙或版本不受支持）。", unread)
    : ledger.kind === "absent" ? item("channel_ledger", titles[2], "ok", "入口账本尚未创建（首次使用前正常）。")
    : stale || stuck ? item("channel_ledger", titles[2], "fail",
      `${stale ? "有入口消息排队超过 60 秒（Console 可能没有在消费）" : ""}${stale && stuck ? "；" : ""}${stuck ? "有投递停在待发/发送中超过 5 分钟（serve 可能没有在发送）" : ""}。`,
      "确认 Console 与 serve 都在运行；用 voxloom personal intake 查看原因码。")
    : item("channel_ledger", titles[2], "ok", "没有积压的入口消息或停滞的投递。");
    return [users, installs, ledgerItem, ...checkMultiUserGates(snap.multiUser ?? null)];
}

function checkMultiUserGates(multi: NonNullable<ChannelTaskSnapshot["multiUser"]> | null): TrialItem[] {
  const titles = ["隔离：本机执行", "隔离：专属执行服务"] as const;
  // shared_host mode: the gates do not apply, so nothing is shown and the section stays exactly as before.
  if (multi === null) return [];
  const local = multi.localExecution === null ? item("channel_access_local", titles[0], "warn", "无法读取 settings.json。", "确认 settings.json 是合法 JSON。")
    : multi.localExecution === "disabled" ? item("channel_access_local", titles[0], "ok", "localExecution 已是 disabled（serve 与 Console 仍须在此设置下重启过）。")
    : item("channel_access_local", titles[0], "fail", "dedicated_executors 模式要求 localExecution 为 disabled（local_execution_enabled），现在是 allowed，所有请求都会被拒绝。",
      "voxloom isolation set --local-execution disabled，然后重启 serve 和 Console。");
  const p = multi.pool;
  const bad = p === null ? null : p.reason ?? (p.isolation === "ok" && p.entries.every((e) => e.report === "ok") ? null : p.isolation !== "ok" ? p.isolation : (p.entries.find((e) => e.report !== "ok")?.report ?? "unknown"));
  const pool = p === null ? item("channel_access_pool", titles[1], "warn", "无法只读读取专属执行服务池。", "确认 control/executor-pool.json 存在且权限为 0600。")
    : bad === null ? item("channel_access_pool", titles[1], "ok", `${p.entries.length} 个专属执行服务，边界报告全部有效且 OS 账号两两不同。`)
    : item("channel_access_pool", titles[1], "fail", `专属执行服务池未通过检查（${bad}）。`, "按 deploy/agent-executor/README.md 为每位用户配置独立执行服务并生成边界报告。");
  return [local, pool];
}

/** What blocks a personal task, read from the (real, un-relaxed) item statuses. */
function gateBlockers(items: TrialItem[]) {
  const status = (id: string) => items.find((i) => i.id === id)?.status;
  const failed = (...ids: string[]) => ids.some((id) => status(id) === "fail");
  return {
    executor: failed("executor_console_config", "executor_session"),
    boundary: failed("boundary_report"),
    dws: failed("dws_binary", "dws_version", "dws_run_mode"),
    model: failed("model_provisions"),
  };
}
const REASON_TEXT = {
  executor: "执行服务不可用（未配置或没有可用的链接）", boundary: "隔离边界报告无效，未通过边界验证",
  dws: "DWS 未就绪", model: "没有可用的共享模型",
} as const;
const GATE_FIX = "先按上面标记的项目逐项修复，再重新运行 voxloom trial check。";

function checkGate(items: TrialItem[]): TrialItem {
  const title = "个人任务闸门";
  const status = (id: string) => items.find((i) => i.id === id)?.status;
  const blockers = gateBlockers(items);
  const reasons = (Object.keys(REASON_TEXT) as Array<keyof typeof REASON_TEXT>).filter((key) => blockers[key]).map((key) => REASON_TEXT[key]);
  if (reasons.length > 0) {
    return item("personal_gate", title, "fail", `按当前状态，创建个人任务会返回 unavailable：${reasons.join("；")}。`, GATE_FIX);
  }
  if (status("executor_session") === "warn") {
    return item("personal_gate", title, "warn", "按以上检查，闸门应当开放；但无法从命令行确认执行服务会话在线，若 Console 仍报 unavailable，请检查会话。",
      "见「执行服务会话在线」一项的修复提示。");
  }
  return item("personal_gate", title, "ok", "闸门应当开放：执行服务在线、边界报告有效、DWS 与模型就绪。");
}

/**
 * Rehearsal (演练模式) needs a live executor session and a shared model, but neither the boundary report nor DWS. Those
 * items are the only ones relaxed; a failure there stays visible (as a warning) because a real trial still needs it.
 */
const REHEARSAL_RELAXED = ["boundary_report", "dws_binary", "dws_version", "dws_run_mode"] as const;
const RELAXED_NOTE = "演练模式下不阻塞，真实试用仍需修复：";

function rehearsalGate(items: TrialItem[], realGate: TrialItem): TrialItem {
  const title = "个人任务闸门";
  const blockers = gateBlockers(items);
  const reasons = (["executor", "model"] as const).filter((key) => blockers[key]).map((key) => REASON_TEXT[key]);
  if (reasons.length > 0) {
    return item("personal_gate", title, "fail", `按当前状态，创建演练任务会返回 unavailable：${reasons.join("；")}。`, GATE_FIX);
  }
  if (realGate.status === "fail") {
    const real = (["boundary", "dws"] as const).filter((key) => blockers[key]).map((key) => REASON_TEXT[key]);
    return item("personal_gate", title, "warn", `演练任务应当可以运行（仅可演练，不能真实试用）；真实试用被挡住：${real.join("；")}。`,
      "要做真实试用，先修复上面标记的项目，去掉 " + REHEARSAL_ENV + " 并重启 Console。");
  }
  return realGate;
}

// ------------------------------------------------------------------ entry points

export async function runTrialCheck(root: string, overrides: Partial<TrialDeps> = {}, options: TrialOptions = {}): Promise<TrialReport> {
  const base: TrialDeps = { ...systemDeps(), ...overrides };
  const source = await resolveConfigSource(base, options);
  const deps: TrialDeps = { ...base, env: source.env };
  if (options.dataDirExplicit !== true && source.dataDirHint !== null) {
    try { root = resolvePaths(source.dataDirHint, {}).root; } catch { /* a bad hint is ignored */ }
  }
  const items: TrialItem[] = [...source.items];
  if (source.modeConfirmed === false) {
    const detail = "Console 的有效执行模式未确认；不会猜测 local 或 isolated，也不会据此放宽检查。";
    const fix = "请确认 Console 的用户服务配置及 EnvironmentFile 可读、使用受支持的单行配置，然后重新检查。";
    for (const [id,title] of [["executor_code","执行服务程序"],["executor_unit","执行服务配置"],["executor_console_config","Console 执行服务配置"],["executor_link_dir","执行服务链接目录"],["executor_secret","链接密钥文件"],["executor_session","执行服务会话在线"],["boundary_report","隔离边界报告"]]) {
      items.push(item(id!,title!,id === "executor_console_config" ? "fail" : "skip",detail,fix));
    }
  } else {
    let config: ResolvedExecutorConfig | null = null;
    try { config = resolveExecutorConfig(undefined, deps.env); } catch { config = null; }
    const local = isLocalExecutor(deps);
    if (local) items.push(...await checkLocalInstallation(deps));
    else { items.push(checkCode(deps.env)); items.push(checkUnit(deps.platform, deps.env)); }
    items.push(config === null
      ? item("executor_console_config", "Console 执行服务配置", "fail", "Console 的执行服务配置没有解析出来：链接目录、链接组或密钥文件有缺失（或链接组名查不到）。", local ? LOCAL_CONFIG_FIX : CONFIG_FIX)
      : item("executor_console_config", "Console 执行服务配置", "ok", `链接目录 ${config.linkDir}，链接组 gid ${config.linkGroupGid}，密钥文件 ${config.secretFile}。`));
    items.push(checkLinkDir(config, deps.uid, local));
    items.push(checkSecret(config, deps.uid, local));
    items.push(await checkSession(config, deps));
    items.push(local ? item("boundary_report", "隔离边界报告", "skip", "Console 已明确配置 local 模式：执行服务使用同一系统帐号及该帐号的权限，不声称跨帐号隔离，无需隔离边界报告。") : checkBoundary(root, deps));
  }
  const binary = checkDwsBinary(deps.env);
  items.push(binary.item);
  items.push(await checkDwsVersion(binary.path, deps));
  items.push(checkRunMode(root, deps));
  items.push(checkWorkspaceWrite(root, deps));
  items.push(checkModel(root));
  items.push(checkAccount(root, deps));
  items.push(...checkChannelTasks(root, deps));
  const mode = resolvePersonalRehearsal(deps.env, undefined);
  const realGate = checkGate(items);
  const ready = items.every((i) => i.status !== "fail") && realGate.status !== "fail";
  // Would a rehearsal run? Everything but the relaxed items must pass, and the rehearsal gate must be open.
  const relaxed = items.map((entry) => (REHEARSAL_RELAXED as readonly string[]).includes(entry.id) && entry.status === "fail"
    ? { ...entry, status: "warn" as const, detail: RELAXED_NOTE + entry.detail } : entry);
  const gate = rehearsalGate(items, realGate);
  const rehearsalReady = relaxed.every((i) => i.status !== "fail") && gate.status !== "fail";
  if (!mode.enabled) {
    if (mode.warning !== null) items.push(item("rehearsal", "演练模式", "warn", mode.warning, `把 ${REHEARSAL_ENV} 设为 1 或删除它，然后重启 Console。`));
    items.push(realGate);
    return { items, ready, rehearsal: false, rehearsalReady };
  }
  items.length = 0; items.push(...relaxed);
  items.push(item("rehearsal", "演练模式", "warn",
    `演练模式已开启（${REHEARSAL_ENV}=1）：个人任务只用示例数据，不连接 DWS、不读取任何凭据、不执行任何真实操作；写操作仍要你逐次确认，确认后也只返回“未执行”回执。`,
    `要做真实试用：去掉 ${REHEARSAL_ENV} 并重启 Console。`));
  items.push(gate);
  return { items, ready, rehearsal: true, rehearsalReady };
}

const ICON: Record<TrialStatus, string> = { ok: "✅", fail: "❌", warn: "⚠️", skip: "➖" };

export function renderTrialReport(report: TrialReport): string {
  const lines = ["VoxLoom 单用户试用预检（只读，不会改动任何内容）", ""];
  for (const entry of report.items) {
    lines.push(`${ICON[entry.status]} ${entry.title}：${entry.detail}`);
    if (entry.fix !== "" && entry.status !== "ok") lines.push(`    修复：${entry.fix}`);
  }
  const failures = report.items.filter((i) => i.status === "fail").length;
  if (report.rehearsal) {
    lines.push("", report.ready
      ? `演练模式已开启：任务不会执行任何真实操作。真实试用的条件已满足，去掉 ${REHEARSAL_ENV} 并重启 Console 后即可真实试用`
      : report.rehearsalReady ? "仅可演练，不能真实试用" : `还不能试用：${failures} 项未通过`);
    return lines.join("\n");
  }
  lines.push("", report.ready ? "可以开始单用户试用" : `还不能试用：${failures} 项未通过`);
  return lines.join("\n");
}
