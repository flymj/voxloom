import { isatty } from "node:tty";
import { NATIVE_CLI_MAX_STDIN_BYTES } from "./native-cli-stdin.ts";
import { pluginCommandRequestSchema, pluginCommandResultSchema } from "./plugin-contract.ts";
import { closeSync, openSync, readSync, realpathSync, statSync, writeSync } from "node:fs";
import {
  NATIVE_CLI_CANCELLED_MARKER, NATIVE_CLI_CLEANUP_PENDING_MARKER, NATIVE_CLI_FALLTHROUGH_ERRORS,
  NATIVE_CLI_FALLTHROUGH_GUARD_ENV, NATIVE_CLI_FALLTHROUGH_MARKER, NATIVE_CLI_FORBIDDEN_ARG, NATIVE_CLI_FORWARDER_FLAG,
  NATIVE_CLI_FORWARDER_WATCHDOG_MS,
  NATIVE_CLI_MAX_RESPONSE_LINE_CHARS,
  NATIVE_CLI_RUN_REF_FROM_CWD, NATIVE_CLI_STATUSES, NATIVE_CLI_TRUNCATED_MARKER, isNativeCliDeploymentGapReason,
  isNativeCliFallthroughEnvDenied, isNativeCliName, nativeCliArgSizeRefusal, type NativeCliWireResult,
} from "./native-cli-contract.ts";
import { pumpDrain, pumpWrite, type NativeCliPumpState } from "./native-cli-pump.ts";

/**
 * PATH forwarder entrypoint: runs as a same-uid child of a run_command shell inside the executor.
 * It derives the run identity from its own cwd (the run workspace), asks the executor's local
 * native CLI socket, and replays the parent-owned outcome byte-for-byte on stdout/stderr/exit code.
 * When the route cannot apply (unbound run, other user, no native host) it replays the real CLI
 * found later on PATH instead of shadowing it.
 */
const RUN_REF_FROM_CWD = NATIVE_CLI_RUN_REF_FROM_CWD;

let settled = false;
let fallingThrough = false;
function fail(code: string, exitCode: number): never {
  writeSync(2, `${code}\n`);
  process.exit(exitCode);
}
/** Socket callbacks must not rely on process.exit taking effect inline: settle and drain instead. */
function settle(code: string | null, exitCode: number): void {
  settled = true;
  if (code !== null) writeSync(2, `${code}\n`);
  process.exitCode = exitCode;
}
function exitCodeFor(result: NativeCliWireResult): number {
  if (result.status === "completed" || result.status === "failed") {
    if (result.returncode !== null) return result.returncode;
    return result.reason !== null ? 5 : 1;
  }
  if (result.status === "cancelled") return 130;
  if (result.status === "timeout") return 124;
  return 1;
}
function outcomeMarker(result: NativeCliWireResult): string | null {
  if (result.reason !== null) return result.reason;
  if (result.status === "cancelled") return NATIVE_CLI_CANCELLED_MARKER;
  if (result.status === "cleanup_pending") return NATIVE_CLI_CLEANUP_PENDING_MARKER;
  return null;
}

const argv = process.argv.slice(process.argv[2] === NATIVE_CLI_FORWARDER_FLAG ? 3 : 2);
let pluginRunRef: string | null = null;
let bindingId: string | null = null;
let dwsGateMode = false;
let gateRunRef: string | null = null;
let noFallthrough = false;
let cli: string | null = null;
let socket: string | null = null;
let binDir: string | null = null;
const rest: string[] = [];
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]!;
  if (arg === "--") { rest.push(...argv.slice(index + 1)); break; }
  if (arg === "--plugin-run-ref") { pluginRunRef = argv[++index] ?? null; continue; }
  if (arg === "--binding-id") { bindingId = argv[++index] ?? null; continue; }
  if (arg === "--dws-gate") { dwsGateMode = true; noFallthrough = true; continue; }
  if (arg === "--gate-run-ref") { gateRunRef = argv[++index] ?? null; continue; }
  if (arg === "--no-fallthrough") { noFallthrough = true; continue; }
  if (arg === "--cli") { cli = argv[++index] ?? null; continue; }
  if (arg === "--socket") { socket = argv[++index] ?? null; continue; }
  if (arg === "--bin") { binDir = argv[++index] ?? null; continue; }
  rest.push(arg);
}
const pluginMode=pluginRunRef!==null || bindingId!==null;
if (dwsGateMode) {
  if (cli !== "dws" || socket === null) fail("dws_gate_forwarder_args_invalid", 64);
} else if ((!pluginMode && !isNativeCliName(cli)) || (pluginMode && (cli===null || !/^[a-z][a-z0-9-]{0,63}$/.test(cli))) || socket === null) {
  fail("native_cli_forwarder_args_invalid",64);
}
const match = RUN_REF_FROM_CWD.exec(process.cwd());
const resolvedGateRunRef = gateRunRef ?? match?.[1] ?? null;
if (dwsGateMode && resolvedGateRunRef === null) fail("dws_gate_run_unknown", 126);
if (!dwsGateMode && !pluginMode && match === null) fail("native_cli_run_unknown",4);
const sizeRefusal = nativeCliArgSizeRefusal(rest);
if (sizeRefusal !== null) fail(`${sizeRefusal.reason}: ${sizeRefusal.message}`, 5);
// A terminal remains interactive on PATH replay; pipes/files are captured before dispatch.
// Do not launch a command with a partial body when input is oversized or never reaches EOF.
async function captureStdin(): Promise<Buffer | undefined> {
  if (isatty(0)) return undefined;
  const timer = setTimeout(() => fail("native_cli_stdin_timeout", 5), 30_000);
  try {
    const chunks: Buffer[] = []; let total = 0;
    for await (const chunk of Bun.stdin.stream()) {
      total += chunk.byteLength;
      if (total > NATIVE_CLI_MAX_STDIN_BYTES) fail("native_cli_stdin_too_large", 5);
      chunks.push(Buffer.from(chunk));
    }
    return total === 0 ? undefined : Buffer.concat(chunks, total);
  } catch { return fail("native_cli_stdin_unavailable", 5); }
  finally { clearTimeout(timer); }
}
const stdinBytes = await captureStdin();
const stdin = stdinBytes === undefined ? {} : { stdinBase64: stdinBytes.toString("base64") };
const parsedPlugin=pluginMode?pluginCommandRequestSchema.safeParse({runRef:pluginRunRef,bindingId,argv:rest,...stdin}):null;
if(parsedPlugin!==null&&!parsedPlugin.success)fail("plugin_command_refused",5);
const request=dwsGateMode
  ? { kind: "dws_gate" as const, runRef: resolvedGateRunRef!, argv: rest, ...stdin }
  : parsedPlugin?.success ? parsedPlugin.data : { runRef: match![1]!, cli, argv: rest, ...stdin };
// A replay child re-entering the shim means a PATH loop: stop instead of spawning forever.
if (process.env[NATIVE_CLI_FALLTHROUGH_GUARD_ENV] === "1") fail("native_cli_fallthrough_loop", 127);

let activeConn: { end(): void } | null = null;

/** realpath with a trailing-slash tolerant fallback: PATH aliases of our bin dir must never reselect the shim. */
function resolvedEntry(entry: string): string {
  try { return realpathSync(entry); } catch { return entry.replace(/\/+$/, "") || entry; }
}
/** Content probe: every shim this repo materializes carries the forwarder marker in its exec line. */
function isOwnShim(candidate: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(candidate, "r");
    const head = new Uint8Array(512);
    const read = readSync(fd, head);
    return Buffer.from(head.subarray(0, read)).toString("utf8").includes(NATIVE_CLI_FORWARDER_FLAG);
  } catch { return false; } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* best effort */ }
  }
}

/** The native route refused before any dispatch: replay the real CLI from PATH, skipping our own bin dir and shims. */
async function fallThrough(reason: string): Promise<boolean> {
  const ownBin = binDir === null ? null : resolvedEntry(binDir);
  const usable = (process.env.PATH ?? "").split(":").filter(entry => entry !== "" && !(ownBin !== null && resolvedEntry(entry) === ownBin));
  let binary: string | null = null;
  for (const entry of usable) {
    const candidate = `${entry}/${cli}`;
    try {
      const stat = statSync(candidate);
      if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
    } catch { continue; }
    if (isOwnShim(candidate)) continue;
    binary = candidate;
    break;
  }
  if (binary === null) return false;
  const path = usable.filter(entry => !isOwnShim(`${entry}/${cli}`)).join(":");
  const env: Record<string, string> = { PATH: path };
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key === "PATH" || key === NATIVE_CLI_FALLTHROUGH_GUARD_ENV) continue;
    if (isNativeCliFallthroughEnvDenied(key)) continue;
    env[key] = value;
  }
  env[NATIVE_CLI_FALLTHROUGH_GUARD_ENV] = "1";
  writeSync(2, `${NATIVE_CLI_FALLTHROUGH_MARKER} ${reason}\n`);
  const child = Bun.spawn([binary, ...rest], { stdin: stdinBytes ?? "inherit", stdout: "inherit", stderr: "inherit", cwd: process.cwd(), env });
  settled = true;
  process.exitCode = await child.exited;
  return true;
}

/** Begin one PATH replay; when no real CLI exists the refusal stays visible with a shell-style 127. */
function beginFallThrough(note: string, exitCode: number): void {
  if (settled || fallingThrough) return;
  if (dwsGateMode || noFallthrough) { settle(dwsGateMode ? `dws_gate_refused:${note}` : note, 126); activeConn?.end(); return; }
  if(pluginMode){settle("plugin_command_refused",5);activeConn?.end();return;}
  fallingThrough = true;
  if (rest.some(arg => NATIVE_CLI_FORBIDDEN_ARG.has(arg.split("=", 1)[0]!))) { settle("native_cli_arg_forbidden", 5); return; }
  activeConn?.end();
  void fallThrough(note).then(
    (found) => { if (!found && !settled) settle(note, 127); },
    () => { if (!settled) settle(note, exitCode); },
  );
}

/** The transport died with the execution state unknown: fail closed, never replay a possibly executed command. */
function failClosedTransport(): void {
  if (settled || fallingThrough) return;
  settle("native_cli_transport_closed", 5);
}

let buffer = "";
// Incremental decode: a multi-byte character split across socket chunks must never become U+FFFD.
const decoder = new TextDecoder("utf-8");
Bun.connect<NativeCliPumpState>({
  unix: socket,
  socket: {
    open(conn) { conn.data = { pending: null, endAfterDrain: false }; activeConn = conn; pumpWrite(conn, JSON.stringify(request) + "\n", false); },
    drain(conn) { pumpDrain(conn); },
    data(conn, chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      const index = buffer.indexOf("\n");
      if (index < 0) {
        if (buffer.length > NATIVE_CLI_MAX_RESPONSE_LINE_CHARS) { settle("native_cli_transport_invalid", 5); conn.end(); }
        return;
      }
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message: { result?: NativeCliWireResult; error?: string };
      try { message = JSON.parse(line); } catch { settle("native_cli_transport_invalid", 5); conn.end(); return; }
      if (message.error !== undefined) {
        const error = message.error;
        if ((NATIVE_CLI_FALLTHROUGH_ERRORS as readonly string[]).includes(error)) { beginFallThrough(error, 5); return; }
        settle(error, error === "native_cli_run_unknown" ? 4 : 5); conn.end(); return;
      }
      const result = message.result;
      if(pluginMode && !pluginCommandResultSchema.safeParse(result).success){settle("plugin_command_refused",5);conn.end();return;}
      if (result === undefined || !(NATIVE_CLI_STATUSES as readonly string[]).includes(result.status)) { settle("native_cli_transport_invalid", 5); conn.end(); return; }
      if (!dwsGateMode && !pluginMode && result.status === "failed" && result.returncode === null && isNativeCliDeploymentGapReason(result.reason ?? "")) {
        beginFallThrough(result.reason ?? "native_cli_unconfigured", 1);
        return;
      }
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.truncated) process.stderr.write(`${NATIVE_CLI_TRUNCATED_MARKER}\n`);
      const marker = outcomeMarker(result);
      if (marker !== null) process.stderr.write(`${marker}\n`);
      // Settle before end: Bun may dispatch close synchronously from end().
      settle(null, exitCodeFor(result));
      conn.end();
    },
    close() { failClosedTransport(); },
    error() { failClosedTransport(); },
  },
}).catch(() => { beginFallThrough("native_cli_transport_unavailable", 5); });
setTimeout(() => { if (!settled) fail("native_cli_transport_timeout", 5); }, NATIVE_CLI_FORWARDER_WATCHDOG_MS).unref?.();
