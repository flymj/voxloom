import { statSync } from "node:fs";
import { join } from "node:path";
import type { PersonalControlStore } from "./control-store.ts";
import type { PersonalProviderClaim } from "./model.ts";
import type { DwsInflightRegistry } from "./dws-inflight.ts";
import { PersonalProcessHostError, type PersonalProcessOutcome } from "./process-host.ts";
import { buildDwsLaunch } from "./provider-runner.ts";
import type { DwsProviderRuntime } from "./provider-runtime.ts";
import type { NativeAccountRuntime } from "./native-account-runtime.ts";
import type { PersonalProcessIntent } from "./model.ts";

export type NativeCliName = "dws" | "a1";
export type NativeCliStatus = "completed" | "failed" | "cancelled" | "timeout" | "cleanup_pending";
export interface NativeCliOutcome {
  status: NativeCliStatus;
  stdout: string;
  stderr: string;
  returncode: number | null;
  truncated: boolean;
  /** Explainable pre-spawn refusal or lifecycle code; null when the child itself produced the outcome. */
  reason: string | null;
}
export interface NativeCliExecInput {
  userId: string;
  cli: NativeCliName;
  /** Model/general-exec argv WITHOUT the CLI name; the host prepends its own identity selector. */
  argv: readonly string[];
  signal: AbortSignal;
  deadlineAt: number;
  runTag: string;
}
export interface NativeCliHostOptions {
  store: PersonalControlStore;
  runtime: DwsProviderRuntime;
  a1?: () => NativeAccountRuntime | undefined;
  inflight?: DwsInflightRegistry;
  clock?: () => number;
  lifetimeMs?: number;
}

const DEFAULT_LIFETIME_MS = 120_000;
const OUTPUT_LIMIT_BYTES = 900_000;
const SELECTOR_PART = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
/** The host owns identity and write confirmation; the model may not smuggle either. */
const FORBIDDEN_ARG = new Set(["--profile", "--yes", "--config"]);
const HOST_PRE_START = new Set(["INVALID_INPUT", "NOT_READY", "CANCELLED", "START_DENIED"]);
/** Heuristic redaction of credential-looking assignments in native stdout/stderr. */
const CREDENTIAL_ASSIGNMENT = /([A-Za-z0-9_.-]*(?:token|secret|password|passwd|credential|api[_-]?key)[A-Za-z0-9_.-]*\s*[:=]\s*)([^\s,;]+)/gi;

function refused(reason: string): NativeCliOutcome {
  return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason };
}
function redact(text: string): string {
  return text.replace(CREDENTIAL_ASSIGNMENT, "$1[redacted]");
}
function privateDir(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700;
  } catch { return false; }
}
function validArgv(argv: readonly string[]): boolean {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 256) return false;
  return argv.every((arg) => typeof arg === "string" && arg.length <= 4096 && !/[\x00-\x1f\x7f]/.test(arg) && !FORBIDDEN_ARG.has(arg.split("=", 1)[0]!));
}

/**
 * Native CLI exec in the caller's OWN personal credential environment, under the same durable
 * claim/intent/supervision lifecycle as the fixed provider actions. Transparent transport only:
 * argv reaches the CLI verbatim (after the host-owned identity selector); stdout/stderr/exit code
 * come back verbatim apart from credential redaction and the host output ceiling.
 */
export function createNativeCliHost(options: NativeCliHostOptions): { execute(input: NativeCliExecInput): Promise<NativeCliOutcome> } {
  const { store, runtime } = options;
  const clock = options.clock ?? Date.now;
  const lifetime = options.lifetimeMs ?? DEFAULT_LIFETIME_MS;

  async function execute(input: NativeCliExecInput): Promise<NativeCliOutcome> {
    const handle = options.inflight?.begin(input.userId);
    const signal = handle ? AbortSignal.any([input.signal, handle.signal]) : input.signal;
    try {
      return await body(input, signal);
    } finally { handle?.end(); }
  }

  async function body(input: NativeCliExecInput, signal: AbortSignal): Promise<NativeCliOutcome> {
    if (!validArgv(input.argv)) return refused("native_cli_arg_forbidden");
    if (signal.aborted) return { status: "cancelled", stdout: "", stderr: "", returncode: null, truncated: false, reason: null };
    const provider = input.cli;
    if (provider === "a1" && input.argv[0] === "auth" && input.argv[1] !== "whoami" && input.argv[1] !== "status") return refused("a1_auth_managed_in_accounts");
    const a1 = provider === "a1" ? options.a1?.() : undefined;
    if (provider === "a1" && !a1) return refused("a1_native_cli_unconfigured");
    const account = store.accounts(input.userId).find(a => a.provider === provider);
    if (!account || account.state !== "connected" || !account.identity) return refused(`${provider}_account_missing`);
    const generation = account.generation;
    const activeRuntime = a1 ?? runtime;
    const dir = join(activeRuntime.dirs.root, input.userId, provider, `generation-${generation}`);
    if (!privateDir(dir)) return refused(`${provider}_credentials_missing`);
    let launch: { prepared: Parameters<typeof runtime.host.run>[0]["prepared"]; deadlineAt: number; invocationDir?: string | null };
    try {
      const readiness = activeRuntime.readiness();
      if (!readiness.ready) return refused(a1 ? a1.readiness().reason ?? "a1_not_ready" : "dws_not_ready");
      const deadlineAt = Math.min(input.deadlineAt, clock() + lifetime);
      if (a1) {
        const binary = a1.binary();
        if (!binary.ok) return refused("a1_binary_unavailable");
        launch = { prepared: { command: [binary.path, ...input.argv], environment: a1.environment(input.userId, generation), cwd: join(dir, "home") }, deadlineAt };
      } else {
        const binary = runtime.verifyBinary();
        if (!binary.ok) return refused("dws_not_ready");
        if (!account.identity.organizationId || !SELECTOR_PART.test(account.identity.organizationId) || !SELECTOR_PART.test(account.identity.subjectId)) return refused("dws_identity_invalid");
        launch = buildDwsLaunch({ mode: readiness.runMode, binary, dir, argv: ["--profile", `${account.identity.organizationId}:${account.identity.subjectId}`, ...input.argv], deadline: deadlineAt,
          ...(readiness.runMode === "sandboxed" ? { temporaryRoot: runtime.dirs.ensureInvocationRoot() } : {}) });
      }
    } catch { return refused(`${provider}_launch_preparation_failed`); }

    let claim: PersonalProviderClaim;
    try { claim = store.claimProvider(input.userId, provider, "operation"); } catch { return refused("native_cli_busy"); }
    let intent: PersonalProcessIntent;
    try {
      intent = store.armExec(claim, generation);
    } catch {
      try { store.releaseClaim(claim); } catch { /* stays held; never forced */ }
      return refused("native_cli_refused");
    }

    let outcome: PersonalProcessOutcome | null = null;
    let notStarted = false;
    try {
      outcome = await activeRuntime.host.run({
        intent, runId: `native-${input.runTag}`.slice(0, 128), prepared: launch.prepared,
        deadlineAt: launch.deadlineAt, signal, outputLimitBytes: OUTPUT_LIMIT_BYTES,
      });
      if (outcome.cleanup !== "confirmed") outcome = await activeRuntime.host.reconcile(intent);
    } catch (error) {
      if (outcome === null && error instanceof PersonalProcessHostError && HOST_PRE_START.has(error.code)) notStarted = true;
      else outcome = null;
    }
    if (notStarted) {
      try { store.acknowledgeClaimClosed(intent); store.releaseClaim(claim); } catch { /* stays held */ }
      return signal.aborted
        ? { status: "cancelled", stdout: "", stderr: "", returncode: null, truncated: false, reason: null }
        : refused("native_cli_exec_failed");
    }
    if (!outcome || outcome.cleanup !== "confirmed") return { status: "cleanup_pending", stdout: "", stderr: "", returncode: null, truncated: false, reason: "native_cli_cleanup_pending" };
    try { store.releaseClaim(claim); } catch { /* confirmed closed; a stuck release is an operator concern */ }
    if (launch.invocationDir) try { const { rmSync } = await import("node:fs"); rmSync(launch.invocationDir, { recursive: true, force: true }); } catch { /* best effort */ }
    const status: NativeCliStatus = outcome.processStatus === "completed" ? "completed"
      : outcome.processStatus === "cancelled" ? "cancelled"
      : outcome.processStatus === "timeout" ? "timeout"
      : "failed";
    return {
      status, stdout: redact(outcome.stdout), stderr: redact(outcome.stderr),
      returncode: outcome.returncode, truncated: outcome.truncated,
      reason: status === "timeout" ? "native_cli_timeout" : null,
    };
  }

  return { execute };
}
