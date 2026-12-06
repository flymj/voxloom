// Imported by main before the isolated early role: keep this contract dependency-free.
/** One private CLI invocation: bounded raw bytes, never argv text or a journal field. */
export const NATIVE_CLI_MAX_STDIN_BYTES = 1024 * 1024;
export const NATIVE_CLI_MAX_STDIN_BASE64_CHARS = 4 * Math.ceil(NATIVE_CLI_MAX_STDIN_BYTES / 3);
export function validNativeCliStdin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > NATIVE_CLI_MAX_STDIN_BASE64_CHARS
    || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= NATIVE_CLI_MAX_STDIN_BYTES && bytes.toString("base64") === value;
}

export const NATIVE_CLI_NAMES = ["dws", "a1", "gh"] as const;
export type NativeCliName = (typeof NATIVE_CLI_NAMES)[number];

export const NATIVE_CLI_STATUSES = ["completed", "failed", "cancelled", "timeout", "cleanup_pending"] as const;
export type NativeCliStatus = (typeof NATIVE_CLI_STATUSES)[number];

/** The single wire shape replayed by the forwarder, parsed by the link schema and produced by the parent host. */
export interface NativeCliWireResult {
  status: NativeCliStatus;
  stdout: string;
  stderr: string;
  returncode: number | null;
  truncated: boolean;
  /** Explainable pre-spawn refusal or lifecycle code; null when the child itself produced the outcome. */
  reason: string | null;
}

export interface NativeCliRouteRequest {
  runRef: string;
  cli: NativeCliName;
  argv: string[];
  stdinBase64?: string;
}

export interface DwsGateRouteRequest {
  kind: "dws_gate";
  runRef: string;
  argv: string[];
  stdinBase64?: string;
}

/** The reserved role flag shared by main's dispatch, the shim exec line and the shim content probe. */
export const NATIVE_CLI_FORWARDER_FLAG = "--personal-native-cli-forwarder";

export const NATIVE_CLI_MAX_ARGV_COUNT = 256;
export const NATIVE_CLI_MAX_ARG_BYTES = 8192;
/** Matches the isolation ceiling for one joined argv; every endpoint enforces the same triple. */
export const NATIVE_CLI_MAX_JOINED_ARGV_BYTES = 65_536;
/** Strictly above the worst-case JSON framing (\uXXXX escaping) of a legal request line. */
export const NATIVE_CLI_MAX_REQUEST_LINE_BYTES = 2 * 1024 * 1024;
/** Bun's Socket.timeout is seconds-valued: pre-request idle reclaim window. */
export const NATIVE_CLI_SOCKET_IDLE_TIMEOUT_SECONDS = 30;
/** Bun's Socket.timeout is seconds-valued: post-request window while the route (parent link included) resolves. */
export const NATIVE_CLI_SOCKET_ROUTE_TIMEOUT_SECONDS = 600;
/** Forwarder watchdog for a route that never answers; far above any host lifetime. */
export const NATIVE_CLI_FORWARDER_WATCHDOG_MS = 900_000;
/** One joined wire stream ceiling: the host caps captures and the link schema rejects anything above it. */
export const NATIVE_CLI_MAX_OUTPUT_BYTES = 900_000;
/** Memory guard for one unwired response line: above the worst-case JSON framing of a legal result. */
export const NATIVE_CLI_MAX_RESPONSE_LINE_CHARS = 12_000_000;
const NATIVE_CLI_RUN_REF_FRAGMENT = "[A-Za-z0-9_-]{1,128}";
export const NATIVE_CLI_RUN_REF = new RegExp("^" + NATIVE_CLI_RUN_REF_FRAGMENT + "$");
/** Run identity the forwarder derives from its own cwd (the run workspace), never from model data. */
export const NATIVE_CLI_RUN_REF_FROM_CWD = new RegExp("/workspaces/(?:personal|general)/(" + NATIVE_CLI_RUN_REF_FRAGMENT + ")(?:/|$)");

/** Route failures the socket passes through verbatim; anything else collapses to native_cli_route_failed. */
export const NATIVE_CLI_ROUTE_ERROR_CODES = ["personal_binding_invalid", "native_cli_run_unknown", "personal_native_cli_failed", "native_cli_link_closed"] as const;

/**
 * Failures proven to precede any parent-side execution, where the native path cannot apply and the
 * forwarder replays the real PATH CLI instead. Anything that may follow a started execution
 * (route collapse, link or socket death) hard-fails: a replay there could run the command twice.
 */
export const NATIVE_CLI_FALLTHROUGH_ERRORS = ["personal_binding_invalid", "native_cli_transport_unavailable"] as const;
export const NATIVE_CLI_PROVIDERS = ["dws", "a1", "github"] as const;
const NATIVE_CLI_DEPLOYMENT_GAP_REASONS = ["native_cli_unconfigured"] as const;
const NATIVE_CLI_DEPLOYMENT_GAP_SUFFIXES = ["_native_cli_unconfigured", "_account_missing", "_credentials_missing", "_binary_unavailable", "_not_ready", "_launch_preparation_failed"] as const;
/** Pre-spawn host refusals naming a deployment gap (no connected account, binary or readiness): replayable, with a marker. */
export function isNativeCliDeploymentGapReason(reason: string): boolean {
  if ((NATIVE_CLI_DEPLOYMENT_GAP_REASONS as readonly string[]).includes(reason)) return true;
  return (NATIVE_CLI_PROVIDERS as readonly string[]).some(provider => (NATIVE_CLI_DEPLOYMENT_GAP_SUFFIXES as readonly string[]).some(suffix => reason === `${provider}${suffix}`));
}
/** Authorization refusals (gate, owner pin): the refusal terminates the call, never moves it to ambient credentials. */
export const NATIVE_CLI_HARD_REFUSAL_REASONS = ["native_cli_requires_single_user_local_mode"] as const;
/** Stderr line prefix written before a PATH replay so the agent can see the fallback happened. */
export const NATIVE_CLI_FALLTHROUGH_MARKER = "native_cli_fell_through";

/** The host owns identity and write confirmation; the model may not smuggle either. The forwarder enforces the same set before any PATH replay. */
export const NATIVE_CLI_FORBIDDEN_ARG = new Set(["--profile", "--yes", "--config", "-y", "--assume-yes", "--no-confirm", "--skip-confirm", "--auto-confirm"]);
/** Ambient credential variables stripped from a PATH replay so a fallback never inherits executor-level tokens. */
export const NATIVE_CLI_FALLTHROUGH_ENV_DENY = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const;
/** Vendor and runtime prefixes whose variables are executor-level credentials, stripped case-insensitively. */
export const NATIVE_CLI_FALLTHROUGH_ENV_DENY_PREFIX = ["AWS_", "GH_", "GITHUB_", "ANTHROPIC_", "OPENAI_", "DWS_", "A1_", "ACODE_", "ALIYUN_", "ALIBABA_", "BAILIAN_", "DASHSCOPE_", "VOXLOOM_", "AERIE_"] as const;
export const NATIVE_CLI_FALLTHROUGH_ENV_DENY_SUFFIX = ["_TOKEN", "_SECRET", "_PASSWORD", "_PASSWD", "_API_KEY", "_CREDENTIAL", "_CREDENTIALS", "_PRIVATE_KEY", "_ACCESS_KEY"] as const;
export function isNativeCliFallthroughEnvDenied(key: string): boolean {
  const upper = key.toUpperCase();
  return (NATIVE_CLI_FALLTHROUGH_ENV_DENY as readonly string[]).includes(upper)
    || (NATIVE_CLI_FALLTHROUGH_ENV_DENY_PREFIX as readonly string[]).some(prefix => upper.startsWith(prefix))
    || (NATIVE_CLI_FALLTHROUGH_ENV_DENY_SUFFIX as readonly string[]).some(suffix => upper.endsWith(suffix));
}
/** Set on a PATH replay child: a forwarder spawned under it is a recursion loop and fails closed. */
export const NATIVE_CLI_FALLTHROUGH_GUARD_ENV = "VOXLOOM_NATIVE_CLI_FELL_THROUGH";

export const NATIVE_CLI_TRUNCATED_MARKER = "native_cli_output_truncated";
export const NATIVE_CLI_CANCELLED_MARKER = "native_cli_cancelled";
export const NATIVE_CLI_CLEANUP_PENDING_MARKER = "native_cli_cleanup_pending";

/** One argv element ceiling in UTF-8 bytes (not code units): every endpoint enforces the same measure. */
export function nativeCliArgTooLong(arg: string): boolean {
  return Buffer.byteLength(arg, "utf8") > NATIVE_CLI_MAX_ARG_BYTES;
}

/** Safe diagnostic: describe the byte boundary without echoing potentially private argument text. */
export function nativeCliArgSizeRefusal(argv: readonly string[]): { reason: string; message: string } | null {
  for (const [index, arg] of argv.entries()) {
    if (typeof arg !== "string") continue;
    const bytes = Buffer.byteLength(arg, "utf8");
    if (bytes > NATIVE_CLI_MAX_ARG_BYTES) return {
      reason: "native_cli_arg_too_large",
      message: `Argument ${index + 1} is ${bytes} UTF-8 bytes; the per-argument limit is ${NATIVE_CLI_MAX_ARG_BYTES} bytes. The command was not executed. Shorten the argument or use stdin/a file if the command supports it. Do not retry unchanged; this is not an authorization or confirmation failure.`,
    };
  }
  return null;
}

export function isNativeCliName(value: unknown): value is NativeCliName {
  return typeof value === "string" && (NATIVE_CLI_NAMES as readonly string[]).includes(value);
}

export function joinedArgvBytes(argv: readonly string[]): number {
  let total = 0;
  for (const arg of argv) total += Buffer.byteLength(arg, "utf8");
  return total;
}

export function parseNativeCliRouteRequest(line: string): NativeCliRouteRequest | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if(Object.keys(record).some(key=>!["argv","cli","runRef","stdinBase64"].includes(key)))return null;
  if(record.stdinBase64!==undefined && !validNativeCliStdin(record.stdinBase64))return null;
  const { runRef, cli, argv } = record;
  if (typeof runRef !== "string" || !NATIVE_CLI_RUN_REF.test(runRef)) return null;
  if (!isNativeCliName(cli)) return null;
  if (!Array.isArray(argv) || argv.length > NATIVE_CLI_MAX_ARGV_COUNT) return null;
  if (argv.some((arg) => typeof arg !== "string" || nativeCliArgTooLong(arg))) return null;
  const args = argv as string[];
  if (joinedArgvBytes(args) > NATIVE_CLI_MAX_JOINED_ARGV_BYTES) return null;
  return { runRef, cli, argv: args, ...(record.stdinBase64===undefined?{}:{stdinBase64:record.stdinBase64}) };
}

export function parseDwsGateRouteRequest(line: string): DwsGateRouteRequest | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== "dws_gate") return null;
  if (Object.keys(record).some(key => !["kind", "runRef", "argv", "stdinBase64"].includes(key))) return null;
  if (record.stdinBase64 !== undefined && !validNativeCliStdin(record.stdinBase64)) return null;
  const { runRef, argv } = record;
  if (typeof runRef !== "string" || !NATIVE_CLI_RUN_REF.test(runRef)) return null;
  if (!Array.isArray(argv) || argv.length > NATIVE_CLI_MAX_ARGV_COUNT) return null;
  if (argv.some((arg) => typeof arg !== "string" || nativeCliArgTooLong(arg))) return null;
  const args = argv as string[];
  if (joinedArgvBytes(args) > NATIVE_CLI_MAX_JOINED_ARGV_BYTES) return null;
  return { kind: "dws_gate", runRef, argv: args, ...(record.stdinBase64 === undefined ? {} : { stdinBase64: record.stdinBase64 }) };
}
