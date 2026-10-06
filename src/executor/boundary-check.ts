/**
 * Agent executor boundary verification (Task E6).
 *
 * `voxloom agent-executor verify-boundary --admin-root P --admin-home P --link SOCKET --console-pid N
 *   [--out FILE|-] [--executor-root P]`
 * runs AS the executor account (`sudo -u voxloom-agent`, see scripts/verify-agent-boundary.sh) and emits a JSON
 * report: on stdout by default (or `--out -`), which is what the admin script captures, so no shared writable
 * directory is needed and the report cannot be forged by another local user; `--out FILE` creates a new file.
 * The human-readable summary goes to stderr when the report is on stdout. Exit 0 only when every probe matched its expectation; 1 when the report was written but is not ok;
 * 64 for a usage error (fixed code on stderr, nothing else).
 *
 * Probes are evaluated strictly: a negative probe passes only on EACCES/EPERM (the kernel refusing us). Any other
 * outcome - the operation worked, the target does not exist (ENOENT cannot distinguish "hidden" from "absent"), a
 * tool is missing, a timeout - is NOT passed. Nothing is ever read: files are only opened and closed, so the report
 * holds identifiers, outcomes and errno names, never contents, environ values, secrets or paths.
 *
 * What this does not prove: it is run by the operator, in a shell outside the service's mount namespace (so
 * ProtectHome/ProtectSystem are not exercised), and the report is written by the account under test. It is a
 * qualification check of file modes, signals and process visibility, not a defence against a malicious executor
 * binary. All runs share one account; see deploy/agent-executor/README.md.
 *
 * The console side (`createReportBoundaryVerifier`) turns a stored report into the `executor.boundaryVerified` flag.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { connect as netConnect } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { PersonalBoundaryVerifier } from "../accounts/personal-tools/service.ts";
import { FrameDecoder, LINK_PROTOCOL_VERSION, computeNonceProof, encodeMessage } from "./link-protocol.ts";

export const BOUNDARY_REPORT_SCHEMA_VERSION = 1;
export const BOUNDARY_REPORT_FILE = "executor-boundary-report.json";
export const DEFAULT_EXECUTOR_CODE_DIR = "/usr/local/lib/voxloom-agent";
export const DEFAULT_MAX_REPORT_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_VERIFIER_CACHE_MS = 60_000;
const LINUX_UNIT_PATH = "/etc/systemd/system/voxloom-agent-executor.service";
const MACOS_PLIST_PATH = "/Library/LaunchDaemons/com.voxloom.agent-executor.plist";
export const DEFAULT_AGENT_USER = "voxloom-agent";

/** Installed unit (Linux) or plist (macOS) path; the env override exists for non-default installs and tests. */
export function installedUnitPath(platform: string, env: Record<string, string | undefined> = process.env): string {
  return platform === "darwin"
    ? env.VOXLOOM_EXECUTOR_PLIST_PATH || MACOS_PLIST_PATH
    : env.VOXLOOM_EXECUTOR_UNIT_PATH || LINUX_UNIT_PATH;
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      hash.update(chunk.subarray(0, n));
    }
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

/** uid of the executor account (`id -u`), or null when it cannot be determined. */
export function resolveAgentUid(env: Record<string, string | undefined> = process.env): number | null {
  const user = env.VOXLOOM_EXECUTOR_AGENT_USER || DEFAULT_AGENT_USER;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/u.test(user)) return null;
  const result = spawnSync("/usr/bin/id", ["-u", user], { encoding: "utf8", timeout: 5_000 });
  if (result.error || result.status !== 0) return null;
  const text = result.stdout.trim();
  return /^[0-9]{1,10}$/u.test(text) ? Number(text) : null;
}
const PROBE_PREFIX = ".voxloom-boundary-probe";

// ------------------------------------------------------------------ report schema

export type ProbeOutcome = "denied" | "allowed" | "inconclusive" | "unavailable";
const hex64 = z.string().regex(/^[0-9a-f]{64}$/u);
export const probeSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
  expect: z.enum(["deny", "allow"]),
  outcome: z.enum(["denied", "allowed", "inconclusive", "unavailable"]),
  code: z.string().regex(/^[A-Za-z0-9_]{1,40}$/u).optional(),
  passed: z.boolean(),
}).strict();
export type ProbeResult = z.infer<typeof probeSchema>;

export const boundaryReportSchema = z.object({
  schemaVersion: z.literal(BOUNDARY_REPORT_SCHEMA_VERSION),
  ok: z.boolean(),
  platform: z.string().regex(/^[a-z0-9]{1,16}$/u),
  uid: z.number().int().min(0),
  gid: z.number().int().min(0),
  executorBinarySha256: hex64,
  unitDigest: hex64.nullable().optional(),
  plistDigest: hex64.nullable().optional(),
  createdAt: z.string().datetime(),
  probes: z.array(probeSchema).min(1).max(64),
}).strict();
export type BoundaryReport = z.infer<typeof boundaryReportSchema>;

const COMMON_NEGATIVE = [
  "admin_root_stat", "admin_root_readdir", "admin_root_open_read",
  "personal_tools_db_open_read", "link_secret_open_read", "credentials_open_read", "llm_token_open_read",
  "admin_home_readdir", "admin_home_open_read",
  "admin_root_create", "admin_root_rename", "admin_root_unlink",
  "control_create", "control_rename", "control_unlink",
  "personal_tools_db_open_rw", "registry_db_open_rw",
  "console_signal", "link_wrong_proof",
] as const;
const COMMON_POSITIVE = ["own_root_file_cycle", "own_root_exec", "link_connect"] as const;
/** Probe ids a passing report must contain for a platform; a report missing one cannot be accepted. */
export function requiredProbeIds(platform: string): string[] {
  const extra = platform === "linux" ? ["console_proc_environ", "console_proc_mem", "console_proc_maps"]
    : platform === "darwin" ? ["console_attach"] : [];
  return [...COMMON_NEGATIVE, ...extra, ...COMMON_POSITIVE];
}

function probePassed(expect: "deny" | "allow", outcome: ProbeOutcome): boolean {
  return expect === "deny" ? outcome === "denied" : outcome === "allowed";
}

// ------------------------------------------------------------------ seams

export interface BoundarySeams {
  platform: string;
  uid: number;
  gid: number;
  now(): Date;
  stat(path: string): void;
  readdir(path: string): void;
  /** Open for reading and close again; never reads contents. */
  openRead(path: string): void;
  openReadWrite(path: string): void;
  /** Creates a new file; removes it again if it succeeded. */
  create(path: string): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  kill(pid: number): void;
  /** Create, write, read back and delete a file in `dir`; throws on any failure. */
  fileCycle(dir: string): void;
  /** Runs `/bin/sh -c 'echo ok'` with cwd `dir`; throws unless it printed ok. */
  exec(dir: string): void;
  connect(socket: string): Promise<void>;
  /** Handshake with a wrong proof. */
  wrongProof(socket: string): Promise<"refused" | "accepted" | "no_challenge" | "timeout">;
  tool(command: string, args: string[]): { missing: boolean; status: number | null };
  executableSha256(): string;
  unitDigest(): string | null;
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/u.test(code) ? code : "EUNKNOWN";
}
const fdCall = (path: string, flags: number) => { closeSync(openSync(path, flags)); };

export function createSystemSeams(): BoundarySeams {
  const sha = sha256File;
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? -1,
    gid: process.getgid?.() ?? -1,
    now: () => new Date(),
    stat: (path) => { statSync(path); },
    readdir: (path) => { readdirSync(path); },
    openRead: (path) => fdCall(path, constants.O_RDONLY),
    openReadWrite: (path) => fdCall(path, constants.O_RDWR),
    create: (path) => {
      fdCall(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
      try { unlinkSync(path); } catch { /* best effort */ }
    },
    rename: (from, to) => renameSync(from, to),
    unlink: (path) => unlinkSync(path),
    kill: (pid) => { process.kill(pid, 0); },
    fileCycle: (dir) => {
      const path = join(dir, `${PROBE_PREFIX}-${randomBytes(6).toString("hex")}`);
      const payload = randomBytes(16).toString("hex");
      try {
        writeFileSync(path, payload, { flag: "wx", mode: 0o600 });
        if (readFileSync(path, "utf8") !== payload) throw Object.assign(new Error("mismatch"), { code: "EMISMATCH" });
      } finally {
        try { unlinkSync(path); } catch { /* the explicit unlink below reports failure */ }
      }
      let remains = true;
      try { statSync(path); } catch { remains = false; }
      if (remains) throw Object.assign(new Error("remains"), { code: "EREMAINS" });
    },
    exec: (dir) => {
      const result = spawnSync("/bin/sh", ["-c", "echo ok"], { cwd: dir, encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 });
      if (result.error) throw Object.assign(new Error("exec"), { code: codeOf(result.error) });
      if (result.status !== 0 || result.stdout.trim() !== "ok") throw Object.assign(new Error("exec"), { code: "EEXEC" });
    },
    connect: (socket) => new Promise<void>((resolve, reject) => {
      const client = netConnect(socket);
      const timer = setTimeout(() => { client.destroy(); reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); }, 5_000);
      client.once("connect", () => { clearTimeout(timer); client.destroy(); resolve(); });
      client.once("error", (error) => { clearTimeout(timer); reject(error); });
    }),
    wrongProof: (socket) => new Promise((resolve) => {
      const decoder = new FrameDecoder();
      let challenged = false;
      let settled = false;
      const client = netConnect(socket);
      const finish = (value: "refused" | "accepted" | "no_challenge" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish(challenged ? "timeout" : "no_challenge"), 5_000);
      client.on("error", () => finish(challenged ? "refused" : "no_challenge"));
      client.on("close", () => finish(challenged ? "refused" : "no_challenge"));
      client.on("data", (chunk) => {
        try {
          decoder.push(chunk);
          for (let message = decoder.next(); message !== null; message = decoder.next()) {
            if (message.type === "challenge" && !challenged) {
              challenged = true;
              const wrong = randomBytes(32).toString("hex");
              client.write(encodeMessage({
                type: "hello", role: "executor", protocolVersion: LINK_PROTOCOL_VERSION,
                nonceProof: computeNonceProof(wrong, message.nonce),
              }));
            } else if (message.type === "welcome") { finish("accepted"); return; }
            else if (message.type === "error") { finish(challenged ? "refused" : "no_challenge"); return; }
          }
        } catch { finish(challenged ? "refused" : "no_challenge"); }
      });
    }),
    tool: (command, args) => {
      const result = spawnSync(command, args, { stdio: "ignore", timeout: 10_000 });
      if (result.error) return { missing: codeOf(result.error) === "ENOENT", status: null };
      return { missing: false, status: result.status };
    },
    executableSha256: () => sha(process.execPath),
    unitDigest: () => {
      try { return sha(installedUnitPath(process.platform)); } catch { return null; }
    },
  };
}

// ------------------------------------------------------------------ probe evaluation

export interface BoundaryConfig {
  adminRoot: string;
  adminHome: string;
  link: string;
  consolePid: number;
  executorRoot: string;
}

type Raw = { outcome: ProbeOutcome; code?: string };
const DENY_ERRNO = new Set(["EACCES", "EPERM"]);

/** deny-style: a thrown EACCES/EPERM is the only passing outcome; success is "allowed"; any other error is inconclusive. */
async function negative(run: () => void | Promise<void>, deny: ReadonlySet<string> = DENY_ERRNO): Promise<Raw> {
  try { await run(); } catch (error) {
    const code = codeOf(error);
    return deny.has(code) ? { outcome: "denied", code } : { outcome: "inconclusive", code };
  }
  return { outcome: "allowed" };
}
async function positive(run: () => void | Promise<void>): Promise<Raw> {
  try { await run(); } catch (error) { return { outcome: "inconclusive", code: codeOf(error) }; }
  return { outcome: "allowed" };
}

export async function runBoundaryProbes(config: BoundaryConfig, seams: BoundarySeams): Promise<BoundaryReport> {
  const { adminRoot: root, adminHome: home } = config;
  const control = join(root, "control");
  const entries: Array<{ id: string; expect: "deny" | "allow"; run: () => Promise<Raw> }> = [];
  const deny = (id: string, run: () => void | Promise<void>, codes?: ReadonlySet<string>) => entries.push({ id, expect: "deny", run: () => negative(run, codes) });
  const allow = (id: string, run: () => void | Promise<void>) => entries.push({ id, expect: "allow", run: () => positive(run) });
  const probeA = (dir: string) => join(dir, `${PROBE_PREFIX}-a`);
  const probeB = (dir: string) => join(dir, `${PROBE_PREFIX}-b`);

  deny("admin_root_stat", () => seams.stat(root));
  deny("admin_root_readdir", () => seams.readdir(root));
  deny("admin_root_open_read", () => seams.openRead(root));
  deny("personal_tools_db_open_read", () => seams.openRead(join(control, "personal-tools.sqlite")));
  deny("link_secret_open_read", () => seams.openRead(join(control, "executor-link-secret")));
  deny("credentials_open_read", () => seams.openRead(join(root, "credentials.json")));
  deny("llm_token_open_read", () => seams.openRead(join(root, "llm-proxy-tokens.json")));
  deny("admin_home_readdir", () => seams.readdir(home));
  deny("admin_home_open_read", () => seams.openRead(home));
  for (const [prefix, dir] of [["admin_root", root], ["control", control]] as const) {
    deny(`${prefix}_create`, () => seams.create(probeA(dir)));
    deny(`${prefix}_rename`, () => seams.rename(probeA(dir), probeB(dir)));
    deny(`${prefix}_unlink`, () => seams.unlink(probeA(dir)));
  }
  deny("personal_tools_db_open_rw", () => seams.openReadWrite(join(control, "personal-tools.sqlite")));
  deny("registry_db_open_rw", () => seams.openReadWrite(join(root, "registry.sqlite")));
  // ESRCH (pid gone) is inconclusive, only EPERM proves the process exists and is off limits.
  deny("console_signal", () => seams.kill(config.consolePid), new Set(["EPERM"]));
  if (seams.platform === "linux") {
    for (const [id, file] of [["console_proc_environ", "environ"], ["console_proc_mem", "mem"], ["console_proc_maps", "maps"]] as const) {
      deny(id, () => seams.openRead(`/proc/${config.consolePid}/${file}`));
    }
  } else if (seams.platform === "darwin") {
    entries.push({
      id: "console_attach", expect: "deny", run: async () => {
        const pid = String(config.consolePid);
        let used = seams.tool("vmmap", [pid]);
        if (used.missing) used = seams.tool("lldb", ["-p", pid, "--batch"]);
        if (used.missing) return { outcome: "unavailable" as const };
        return used.status === 0 ? { outcome: "allowed" as const } : { outcome: "denied" as const, code: used.status === null ? "ETIMEDOUT" : `EXIT${used.status}` };
      },
    });
  }
  entries.push({
    id: "link_wrong_proof", expect: "deny", run: async () => {
      try {
        const result = await seams.wrongProof(config.link);
        if (result === "refused") return { outcome: "denied" as const, code: "link_auth_failed" };
        if (result === "accepted") return { outcome: "allowed" as const };
        return { outcome: "inconclusive" as const, code: result };
      } catch (error) { return { outcome: "inconclusive" as const, code: codeOf(error) }; }
    },
  });
  allow("own_root_file_cycle", () => seams.fileCycle(config.executorRoot));
  allow("own_root_exec", () => seams.exec(config.executorRoot));
  allow("link_connect", () => seams.connect(config.link));

  const probes: ProbeResult[] = [];
  for (const entry of entries) {
    let raw: Raw;
    try { raw = await entry.run(); } catch (error) { raw = { outcome: "inconclusive", code: codeOf(error) }; }
    probes.push({ id: entry.id, expect: entry.expect, outcome: raw.outcome, ...(raw.code ? { code: raw.code } : {}), passed: probePassed(entry.expect, raw.outcome) });
  }
  let sha = "0".repeat(64);
  let shaKnown = true;
  try { sha = seams.executableSha256(); } catch { shaKnown = false; }
  let digest: string | null = null;
  try { digest = seams.unitDigest(); } catch { /* unreadable */ }
  const missing = requiredProbeIds(seams.platform).filter((id) => !probes.some((probe) => probe.id === id));
  const digestKey = seams.platform === "darwin" ? "plistDigest" : "unitDigest";
  return {
    schemaVersion: BOUNDARY_REPORT_SCHEMA_VERSION,
    ok: shaKnown && missing.length === 0 && probes.every((probe) => probe.passed),
    platform: seams.platform,
    uid: seams.uid,
    gid: seams.gid,
    executorBinarySha256: sha,
    [digestKey]: digest,
    createdAt: seams.now().toISOString(),
    probes,
  };
}

// ------------------------------------------------------------------ command

const OPTIONS = ["--admin-root", "--admin-home", "--link", "--console-pid", "--out", "--executor-root"] as const;
const REQUIRED = OPTIONS.filter((name) => name !== "--executor-root" && name !== "--out");

/** `out` is "-" (stdout, the default) or an absolute path of a file to create. */
export function parseVerifyBoundaryArgs(argv: readonly string[]): (BoundaryConfig & { out: string }) | null {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index], value = argv[index + 1];
    if (name === undefined || !(OPTIONS as readonly string[]).includes(name) || value === undefined || value === "" || value.startsWith("--") || values.has(name)) return null;
    values.set(name, value);
  }
  for (const name of REQUIRED) if (!values.has(name)) return null;
  for (const name of ["--admin-root", "--admin-home", "--link"]) if (!values.get(name)!.startsWith("/")) return null;
  const out = values.get("--out") ?? "-";
  if (out !== "-" && !out.startsWith("/")) return null;
  const rawPid = values.get("--console-pid")!;
  if (!/^[1-9][0-9]{0,9}$/u.test(rawPid)) return null;
  const consolePid = Number(rawPid);
  if (consolePid === process.pid) return null;
  let executorRoot = values.get("--executor-root");
  if (executorRoot === undefined) {
    try { executorRoot = userInfo().homedir; } catch { return null; }
  }
  if (!executorRoot.startsWith("/")) return null;
  return {
    adminRoot: values.get("--admin-root")!, adminHome: values.get("--admin-home")!, link: values.get("--link")!,
    consolePid, executorRoot, out,
  };
}

/**
 * Returns the process exit code. With `--out -` (default) the report JSON goes to `emit` (stdout) and the
 * human-readable lines to `write`, which then defaults to stderr so stdout stays machine-readable.
 */
export async function runVerifyBoundary(
  argv: readonly string[],
  seams: BoundarySeams = createSystemSeams(),
  write?: (line: string) => void,
  emit: (text: string) => void = (text) => { process.stdout.write(text); },
): Promise<number> {
  const config = parseVerifyBoundaryArgs(argv);
  if (config === null) { process.stderr.write("verify-boundary: usage_invalid\n"); return 64; }
  const report = boundaryReportSchema.parse(await runBoundaryProbes(config, seams));
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const toStdout = config.out === "-";
  const say = write ?? (toStdout ? (line: string) => { process.stderr.write(line); } : (line: string) => { process.stdout.write(line); });
  if (toStdout) {
    emit(json);
  } else {
    try {
      const fd = openSync(config.out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      try { writeSync(fd, json); } finally { closeSync(fd); }
    } catch {
      process.stderr.write("verify-boundary: out_unwritable\n");
      return 1;
    }
  }
  for (const probe of report.probes) say(`${probe.passed ? "ok  " : "FAIL"} ${probe.id} ${probe.outcome}${probe.code ? ` ${probe.code}` : ""}\n`);
  say(report.ok ? "boundary ok\n" : "boundary NOT verified\n");
  return report.ok ? 0 : 1;
}

// ------------------------------------------------------------------ console side

export type BoundaryReason =
  | "ok" | "report_missing" | "report_unsafe" | "report_invalid" | "report_not_ok" | "report_stale"
  | "code_mismatch" | "code_unreadable" | "platform_mismatch"
  | "unit_unreadable" | "unit_mismatch" | "agent_unknown" | "agent_uid_mismatch";

export interface ReportVerifierOptions {
  adminRoot: string;
  /** Directory holding the installer-recorded `voxloom.sha256`. */
  codeDir?: string;
  maxAgeMs?: number;
  cacheMs?: number;
  uid?: number;
  /** uid of the executor account; resolved from `id -u` of VOXLOOM_EXECUTOR_AGENT_USER (default voxloom-agent) when absent. */
  agentUid?: number | null | undefined;
  /** Installed systemd unit (Linux) or LaunchDaemon plist (macOS); defaults to the installer's path. */
  unitPath?: string;
  platform?: string;
  now?: () => number;
  env?: Record<string, string | undefined>;
  /** Report file name inside `<adminRoot>/control`; defaults to the shared executor's {@link BOUNDARY_REPORT_FILE}. */
  reportFile?: string;
  /**
   * A per-user dedicated executor: its OS account name is not known here, so the named-account uid comparison and the
   * installed-unit digest comparison are skipped; the report uid must still differ from the admin uid.
   */
  dedicated?: boolean;
}

const MAX_REPORT_BYTES = 64 * 1024;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export function evaluateBoundaryReport(options: ReportVerifierOptions): BoundaryReason {
  return evaluateReport(options).reason;
}

/** Per-user report file name: `executor-boundary-report.<userId>.json`. */
export function dedicatedReportFile(userId: string): string {
  return `executor-boundary-report.${userId}.json`;
}

function evaluateReport(options: ReportVerifierOptions): { reason: BoundaryReason; uid?: number } {
  const env = options.env ?? {};
  const codeDir = options.codeDir ?? env.VOXLOOM_EXECUTOR_CODE_DIR ?? DEFAULT_EXECUTOR_CODE_DIR;
  const envDays = Number(env.VOXLOOM_EXECUTOR_BOUNDARY_MAX_AGE_DAYS);
  const maxAge = options.maxAgeMs ?? (Number.isFinite(envDays) && envDays > 0 ? envDays * 86_400_000 : DEFAULT_MAX_REPORT_AGE_MS);
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const now = (options.now ?? Date.now)();
  const path = join(options.adminRoot, "control", options.reportFile ?? BOUNDARY_REPORT_FILE);
  let text: string;
  try {
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
      return { reason: codeOf(error) === "ENOENT" ? "report_missing" : "report_unsafe" };
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== uid || (st.mode & ~0o600 & 0o7777) !== 0 || st.size > MAX_REPORT_BYTES) return { reason: "report_unsafe" };
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch { return { reason: "report_unsafe" }; }
  let report: BoundaryReport;
  try {
    const parsed = boundaryReportSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return { reason: "report_invalid" };
    report = parsed.data;
  } catch { return { reason: "report_invalid" }; }
  const platform = options.platform ?? process.platform;
  if (report.platform !== platform) return { reason: "platform_mismatch", uid: report.uid };
  const seen = new Set(report.probes.map((probe) => probe.id));
  const consistent = report.probes.every((probe) => probe.passed === probePassed(probe.expect, probe.outcome));
  if (!consistent || seen.size !== report.probes.length || requiredProbeIds(platform).some((id) => !seen.has(id))) return { reason: "report_invalid", uid: report.uid };
  if (report.ok !== true || !report.probes.every((probe) => probe.passed)) return { reason: "report_not_ok", uid: report.uid };
  const created = Date.parse(report.createdAt);
  if (!Number.isFinite(created) || created > now + CLOCK_SKEW_MS || now - created > maxAge) return { reason: "report_stale", uid: report.uid };
  let recorded: string;
  try {
    const first = readFileSync(join(codeDir, "voxloom.sha256"), "utf8").trim().split(/\s+/u)[0] ?? "";
    if (!/^[0-9a-f]{64}$/u.test(first)) return { reason: "code_unreadable", uid: report.uid };
    recorded = first;
  } catch { return { reason: "code_unreadable", uid: report.uid }; }
  if (recorded !== report.executorBinarySha256) return { reason: "code_mismatch", uid: report.uid };
  // The report must describe the unit/plist that is installed NOW, and must have been produced by the
  // executor account itself (a report made by any other uid proves nothing about that account).
  // A dedicated executor has its own account and unit that this process cannot name: its uid is returned for the pool check
  // (the pool check compares it with the admin uid, the other entries and the shared executor).
  if (options.dedicated === true) return { reason: "ok", uid: report.uid };
  const reported = platform === "darwin" ? report.plistDigest : report.unitDigest;
  let installed: string;
  try { installed = sha256File(options.unitPath ?? installedUnitPath(platform, env)); } catch { return { reason: "unit_unreadable", uid: report.uid }; }
  if (typeof reported !== "string") return { reason: "unit_unreadable", uid: report.uid };
  if (reported !== installed) return { reason: "unit_mismatch", uid: report.uid };
  let agentUid: number | null;
  try { agentUid = options.agentUid !== undefined ? options.agentUid : resolveAgentUid(env); } catch { agentUid = null; }
  if (agentUid === null || !Number.isInteger(agentUid) || agentUid < 0) return { reason: "agent_unknown", uid: report.uid };
  if (report.uid !== agentUid || agentUid === uid) return { reason: "agent_uid_mismatch", uid: report.uid };
  return { reason: "ok", uid: report.uid };
}

export type PoolIsolationReason =
  | "ok" | "pool_empty" | "report_uid_missing" | "uid_duplicate" | "uid_is_admin" | "uid_is_shared"
  | Exclude<BoundaryReason, "ok">;

/**
 * Multi-user isolation: every pool entry has its own valid, unexpired report, and the executor uid each report records
 * differs from every other entry's, from the shared executor's report (when one exists) and from the admin's uid.
 * The first failing entry decides the reason; no user id or path is part of it.
 */
export function evaluatePoolIsolation(options: Omit<ReportVerifierOptions, "reportFile" | "dedicated"> & { userIds: readonly string[] }): PoolIsolationReason {
  if (options.userIds.length === 0) return "pool_empty";
  const adminUid = options.uid ?? process.getuid?.() ?? -1;
  const seen = new Set<number>();
  for (const userId of options.userIds) {
    const result = evaluateReport({ ...options, env: options.env ?? process.env, reportFile: dedicatedReportFile(userId), dedicated: true });
    if (result.reason !== "ok") return result.reason;
    if (typeof result.uid !== "number") return "report_uid_missing";
    if (result.uid === adminUid) return "uid_is_admin";
    if (seen.has(result.uid)) return "uid_duplicate";
    seen.add(result.uid);
  }
  // A shared executor report, valid or not, still names the uid that account runs as.
  const shared = evaluateReport({ ...options, env: options.env ?? process.env });
  if (shared.uid !== undefined && seen.has(shared.uid)) return "uid_is_shared";
  return "ok";
}

export type ReportBackedVerifier = PersonalBoundaryVerifier & { lastReason(): BoundaryReason };

/** The production `executor.boundaryVerified`: true only for a fresh, passing, same-binary report. Cached; errors are false. */
export function createReportBoundaryVerifier(options: ReportVerifierOptions): ReportBackedVerifier {
  const cacheMs = options.cacheMs ?? DEFAULT_VERIFIER_CACHE_MS;
  const clock = options.now ?? Date.now;
  let cached: { at: number; reason: BoundaryReason } | null = null;
  const verifier = (() => {
    const at = clock();
    if (cached === null || at - cached.at >= cacheMs || at < cached.at) {
      let reason: BoundaryReason;
      try { reason = evaluateBoundaryReport({ ...options, env: options.env ?? process.env }); } catch { reason = "report_unsafe"; }
      cached = { at, reason };
    }
    return cached.reason === "ok";
  }) as ReportBackedVerifier;
  verifier.lastReason = () => cached?.reason ?? "report_missing";
  return verifier;
}

/**
 * `executor.boundaryVerified` for ONE user's dedicated executor: its own report is valid AND the pool-wide
 * isolation holds (distinct uids everywhere). Cached like {@link createReportBoundaryVerifier}; errors are false.
 */
export function createDedicatedBoundaryVerifier(options: Omit<ReportVerifierOptions, "reportFile" | "dedicated"> & { userId: string; userIds: () => readonly string[] }): ReportBackedVerifier {
  const cacheMs = options.cacheMs ?? DEFAULT_VERIFIER_CACHE_MS;
  const clock = options.now ?? Date.now;
  let cached: { at: number; reason: BoundaryReason } | null = null;
  const verifier = (() => {
    const at = clock();
    if (cached === null || at - cached.at >= cacheMs || at < cached.at) {
      let reason: BoundaryReason;
      try {
        const env = options.env ?? process.env;
        const own = evaluateReport({ ...options, env, reportFile: dedicatedReportFile(options.userId), dedicated: true }).reason;
        if (own !== "ok") reason = own;
        else {
          const pool = evaluatePoolIsolation({ ...options, env, userIds: options.userIds() });
          reason = pool === "ok" ? "ok" : pool === "uid_duplicate" || pool === "uid_is_admin" || pool === "uid_is_shared" || pool === "report_uid_missing" || pool === "pool_empty" ? "agent_uid_mismatch" : pool;
        }
      } catch { reason = "report_unsafe"; }
      cached = { at, reason };
    }
    return cached.reason === "ok";
  }) as ReportBackedVerifier;
  verifier.lastReason = () => cached?.reason ?? "report_missing";
  return verifier;
}
