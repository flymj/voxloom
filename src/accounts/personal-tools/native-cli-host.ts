import { PluginRegistry } from "../../plugins/registry.ts";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import type { PersonalControlStore } from "./control-store.ts";
import type { PersonalProviderClaim } from "./model.ts";
import type { DwsInflightRegistry } from "./dws-inflight.ts";
import { PersonalProcessHostError, type PersonalProcessOutcome } from "./process-host.ts";
import { buildDwsLaunch } from "./provider-runner.ts";
import type { DwsProviderRuntime } from "./provider-runtime.ts";
import type { NativeAccountRuntime } from "./native-account-runtime.ts";
import type { PersonalProcessIntent } from "./model.ts";
import {
  NATIVE_CLI_FORBIDDEN_ARG, NATIVE_CLI_MAX_ARGV_COUNT, NATIVE_CLI_MAX_ARG_BYTES, NATIVE_CLI_MAX_JOINED_ARGV_BYTES,
  NATIVE_CLI_MAX_OUTPUT_BYTES, joinedArgvBytes, nativeCliArgTooLong,
  type NativeCliName, type NativeCliStatus, type NativeCliWireResult,
} from "../../executor/native-cli-contract.ts";

export type { NativeCliName, NativeCliStatus };
/** The wire contract's result shape is the host outcome: one definition, four consumers. */
export type NativeCliOutcome = NativeCliWireResult;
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
  github?: () => NativeAccountRuntime | undefined;
  inflight?: DwsInflightRegistry;
  clock?: () => number;
  lifetimeMs?: number;
}

const DEFAULT_LIFETIME_MS = 120_000;
const SELECTOR_PART = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
const HOST_PRE_START = new Set(["INVALID_INPUT", "NOT_READY", "CANCELLED", "START_DENIED"]);
/** Match whole credential labels, never metadata such as tokenCount or passwordResetRequired. */
const CREDENTIAL_KEY = "(?:token|(?:access|refresh|id|auth|oauth|session)[_-]?token|(?:app|client)[_-]?secret|secret|password|passwd|credential|api[_-]?key)";
/** Capped or interrupted output can stop inside a quoted credential, including after an escape. */
const CREDENTIAL_ASSIGNMENT = new RegExp(String.raw`(?<![A-Za-z0-9_.-])(["']?${CREDENTIAL_KEY}["']?\s*[:=]\s*)("(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[^\s"'\\,;]+)`, "gi");
const CREDENTIAL_BEARER = /(?<![A-Za-z0-9_.-])(["']?authorization["']?\s*[:=]\s*["']?)bearer\s+([^\s"'\\,;]+)/gi;
/** Vendor-specific field names are read only from credential files, then their exact values are masked in output. */
const STORED_CREDENTIAL_KEY = "[A-Za-z0-9_.-]*(?:token|secret|password|passwd|credential|api[_-]?key)[A-Za-z0-9_.-]*";
const SECRET_VALUE = new RegExp(`["']?${STORED_CREDENTIAL_KEY}["']?\\s*[:=]\\s*["']?([A-Za-z0-9._~+/-]{16,})["']?`, "gi");

function refused(reason: string): NativeCliOutcome {
  return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason };
}
/** A sandboxed dws invocation root outlives only a running child: every pre-spawn refusal removes it. */
function dropInvocationDir(launch: { invocationDir?: string | null } | undefined): void {
  if (launch?.invocationDir) try { rmSync(launch.invocationDir, { recursive: true, force: true }); } catch { /* best effort */ }
}
function redact(text: string, secrets: readonly string[] = []): string {
  let safe = text.replace(CREDENTIAL_ASSIGNMENT, (_match, label: string, value: string) => {
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
    return `${label}${quote}[redacted]${quote}`;
  }).replace(CREDENTIAL_BEARER, "$1Bearer [redacted]");
  for (const secret of secrets) if (secret) safe = safe.replaceAll(secret, "[redacted]");
  return safe;
}
function githubSecrets(dir: string): string[] {
  try {
    const hosts = Bun.YAML.parse(readFileSync(join(dir, "config", "hosts.yml"), "utf8")) as Record<string, { oauth_token?: unknown; users?: Record<string, { oauth_token?: unknown }> }>;
    return Object.values(hosts).flatMap(host => [host.oauth_token, ...Object.values(host.users ?? {}).map(user => user.oauth_token)]).filter((token): token is string => typeof token === "string" && token.length > 0);
  } catch { return []; }
}
/** Exact token values stored by the vendor CLIs (dws/a1) in their credential dir, masked verbatim in output. */
function vendorSecrets(dir: string): string[] {
  const secrets: string[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 3) return;
    let entries: string[] = [];
    try { entries = readdirSync(current); } catch { return; }
    for (const entry of entries) {
      const path = join(current, entry);
      let stat: ReturnType<typeof statSync>;
      try { stat = statSync(path); } catch { continue; }
      if (stat.isDirectory()) { walk(path, depth + 1); continue; }
      if (stat.size > 262_144) continue;
      let text: string;
      try { text = readFileSync(path, "utf8"); } catch { continue; }
      for (const match of text.matchAll(SECRET_VALUE)) if (match[1]) secrets.push(match[1]);
    }
  };
  walk(dir, 0);
  return secrets;
}
function privateDir(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700;
  } catch { return false; }
}
function validArgv(argv: readonly string[]): boolean {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > NATIVE_CLI_MAX_ARGV_COUNT) return false;
  if (joinedArgvBytes(argv) > NATIVE_CLI_MAX_JOINED_ARGV_BYTES) return false;
  return argv.every((arg) => typeof arg === "string" && !nativeCliArgTooLong(arg) && !/[\x00-\x1f\x7f]/.test(arg) && !NATIVE_CLI_FORBIDDEN_ARG.has(arg.split("=", 1)[0]!));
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
    const provider = input.cli === "gh" ? "github" : input.cli;
    if (provider === "a1" && input.argv[0] === "auth" && input.argv[1] !== "whoami" && input.argv[1] !== "status") return refused("a1_auth_managed_in_accounts");
    // dws auth login/logout would rewrite the connected generation's credentials behind the store's back.
    if (provider === "dws" && input.argv[0] === "auth" && input.argv[1] !== "whoami" && input.argv[1] !== "status") return refused("dws_auth_managed_in_accounts");
    if (provider === "github") {
      // Aliases/extensions can execute a different command or arbitrary host code with
      // credentials; task commands use the pinned CLI's native built-in operations.
      if (["alias", "extension", "extensions"].includes(input.argv[0]!)) return refused("github_host_extension_unavailable");
      if (input.argv[0] === "auth" && (input.argv[1] !== "status" || input.argv.some(arg => arg.split("=", 1)[0] === "--show-token" || /^-[^-]*t/.test(arg)))) return refused("github_auth_managed_in_accounts");
    }
    const native = provider === "a1" ? options.a1?.() : provider === "github" ? options.github?.() : undefined;
    if (provider !== "dws" && !native) return refused(`${provider}_native_cli_unconfigured`);
    const account = store.accounts(input.userId).find(a => a.provider === provider);
    if (!account || account.state !== "connected" || !account.identity) return refused(`${provider}_account_missing`);
    const generation = account.generation;
    const activeRuntime = native ?? runtime;
    const dir = join(activeRuntime.dirs.root, input.userId, provider, `generation-${generation}`);
    if (!privateDir(dir)) return refused(`${provider}_credentials_missing`);
    if (provider === "github") {
      try {
        const config = Bun.YAML.parse(readFileSync(join(dir, "config", "config.yml"), "utf8")) as { aliases?: Record<string, unknown> } | null;
        if (config?.aliases && Object.keys(config.aliases).some(alias => { const words = alias.split(/\s+/).filter(word => word !== ""); return words.length > 0 && words.every((word, index) => input.argv[index] === word); })) return refused("github_host_extension_unavailable");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refused("github_config_invalid");
      }
    }
    let launch: { prepared: Parameters<typeof runtime.host.run>[0]["prepared"]; deadlineAt: number; invocationDir?: string | null };
    try {
      const readiness = activeRuntime.readiness();
      if (!readiness.ready) return refused(native ? native.readiness().reason ?? `${provider}_not_ready` : "dws_not_ready");
      const deadlineAt = Math.min(input.deadlineAt, clock() + lifetime);
      if (native) {
        const binary = native.binary();
        if (!binary.ok) return refused(`${provider}_binary_unavailable`);
        launch = { prepared: { command: [binary.path, ...input.argv], environment: native.environment(input.userId, generation), cwd: join(dir, "home") }, deadlineAt };
      } else {
        const binary = runtime.verifyBinary();
        if (!binary.ok) return refused("dws_not_ready");
        if (!account.identity.organizationId || !SELECTOR_PART.test(account.identity.organizationId) || !SELECTOR_PART.test(account.identity.subjectId)) return refused("dws_identity_invalid");
        launch = buildDwsLaunch({ mode: readiness.runMode, binary, dir, argv: ["--profile", `${account.identity.organizationId}:${account.identity.subjectId}`, ...input.argv], deadline: deadlineAt,
          ...(readiness.runMode === "sandboxed" ? { temporaryRoot: runtime.dirs.ensureInvocationRoot() } : {}) });
      }
    } catch { return refused(`${provider}_launch_preparation_failed`); }

    let claim: PersonalProviderClaim;
    try { claim = store.claimProvider(input.userId, provider, "operation"); } catch { dropInvocationDir(launch); return refused("native_cli_busy"); }
    let intent: PersonalProcessIntent;
    try {
      const capture=store.claimPluginResources(claim);
      if(native) {
        if(!capture?.commandsReady) throw new Error("Plugin commands unavailable");
        const dependencies=new PluginRegistry(store.plugins()).resolveDependencies(capture.selection);
        launch.prepared=native.prepareCaptured({userId:input.userId,pluginId:provider,generation,config:capture.config,selection:capture.selection,dependencies,argv:input.argv});
      }
      // DWS launch preparation remains the explicit legacy bridge until Task 5.
      intent = store.armExec(claim, generation);
    } catch {
      try { store.releaseClaim(claim); } catch { /* stays held; never forced */ }
      dropInvocationDir(launch);
      return refused("native_cli_refused");
    }

    const credentialMasks = provider === "github" ? [...githubSecrets(dir), ...vendorSecrets(dir)] : vendorSecrets(dir);
    let outcome: PersonalProcessOutcome | null = null;
    let notStarted = false;
    try {
      outcome = await activeRuntime.host.run({
        intent, runId: `native-${input.runTag}`.slice(0, 128), prepared: launch.prepared,
        deadlineAt: launch.deadlineAt, signal, outputLimitBytes: NATIVE_CLI_MAX_OUTPUT_BYTES,
      });
      if (outcome.cleanup !== "confirmed") outcome = await activeRuntime.host.reconcile(intent);
    } catch (error) {
      if (outcome === null && error instanceof PersonalProcessHostError && HOST_PRE_START.has(error.code)) notStarted = true;
      else outcome = null;
    }
    if (notStarted) {
      try { store.acknowledgeClaimClosed(intent); store.releaseClaim(claim); } catch { /* stays held */ }
      dropInvocationDir(launch);
      return signal.aborted
        ? { status: "cancelled", stdout: "", stderr: "", returncode: null, truncated: false, reason: null }
        : refused("native_cli_exec_failed");
    }
    if (!outcome || outcome.cleanup !== "confirmed") return { status: "cleanup_pending", stdout: "", stderr: "", returncode: null, truncated: false, reason: "native_cli_cleanup_pending" };
    try { store.releaseClaim(claim); } catch { /* confirmed closed; a stuck release is an operator concern */ }
    dropInvocationDir(launch);
    const status: NativeCliStatus = outcome.processStatus === "completed" ? "completed"
      : outcome.processStatus === "cancelled" ? "cancelled"
      : outcome.processStatus === "timeout" ? "timeout"
      : "failed";
    const masks = [...credentialMasks, ...(provider === "github" ? githubSecrets(dir) : []), ...vendorSecrets(dir)];
    return {
      status, stdout: redact(outcome.stdout, masks), stderr: redact(outcome.stderr, masks),
      returncode: outcome.returncode, truncated: outcome.truncated,
      reason: status === "timeout" ? "native_cli_timeout" : null,
    };
  }

  return { execute };
}
