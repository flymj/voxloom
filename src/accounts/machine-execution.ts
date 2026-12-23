import { isAbsolute } from "node:path";
import { TargetConnectionResolver, TargetCredentialError, type RemoteSshConnection, type TargetAdminDependencies } from "../ops/target-credentials.ts";
import type { ExecutionTarget } from "../ops/target-model.ts";
import { TargetRevisionConflictError } from "../ops/target-registry.ts";
import {
  MACHINE_OUTPUT_MAX_BYTES, MACHINE_RESULT_MAX_BYTES, MachineExecutionError,
  machineInvocationSchema, machineResultSchema,
  type MachineExecArgs, type MachineExecResult, type MachineExecutionPort, type MachineOperation,
} from "./machine-protocol.ts";

export interface MachineProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal: "SIGKILL"): void;
}
export interface MachineSpawnOptions {
  stdin: "ignore"; stdout: "pipe"; stderr: "pipe";
  env: { PATH: string; LANG: string; LC_ALL: string };
}
/** Host-side injection seam only; never part of model arguments or parentlink messages. */
export type MachineSpawn = (argv: string[], options: MachineSpawnOptions) => MachineProcess;
interface InvocationContext { signal: AbortSignal; deadlineAt: number | null }

function safeError(error: unknown): MachineExecutionError {
  if (error instanceof MachineExecutionError) return error;
  if (error instanceof TargetRevisionConflictError) return new MachineExecutionError("machine_config_changed");
  if (error instanceof TargetCredentialError) return new MachineExecutionError(
    error.code === "target_unavailable" ? "machine_unavailable" : "machine_credentials_unavailable",
  );
  return new MachineExecutionError("machine_execution_failed");
}
function quoteShell(value: string): string { return "'" + value.replace(/'/gu, "'\"'\"'") + "'"; }

/** Matches TargetLoginTester's closed SSH transport. No local shell or ambient SSH state. */
function sshArgv(c: RemoteSshConnection, command: string): string[] {
  return ["/usr/bin/ssh", "-T", "-F", "/dev/null",
    "-o", "BatchMode=yes", "-o", "PreferredAuthentications=publickey",
    "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "IdentityFile=none", "-o", "CertificateFile=none",
    "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
    "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "ControlMaster=no", "-o", "ControlPath=none",
    "-o", "ConnectTimeout=10", "-o", "ConnectionAttempts=1",
    "-o", "GlobalKnownHostsFile=/dev/null", "-o", `UserKnownHostsFile=${c.knownHostsFile}`,
    "-o", `StrictHostKeyChecking=${c.hostKeyPolicy === "strict" ? "yes" : "accept-new"}`,
    "-o", "UpdateHostKeys=no", "-o", "HashKnownHosts=no",
    "-i", c.identityFile, "-p", String(c.port), "-l", c.user, "--", c.host,
    `cd ${quoteShell(c.defaultCwd)} && ${command}`];
}

function sensitiveValues(secrets: string[], paths: string[]): string[] {
  const material = secrets.flatMap(secret => {
    const pem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\s*([\s\S]*?)\s*-----END [A-Z0-9 ]*PRIVATE KEY-----/u.exec(secret);
    return [secret, secret.replace(/\n/gu, "\r\n"), ...(pem ? [pem[1]!, pem[1]!.replace(/\s/gu, ""), ...pem[1]!.split(/\s+/u)] : [])];
  });
  return [...new Set([...material, ...paths].filter(Boolean).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length);
}

/** Runs before the public size limit. Prefix redaction fences secrets cut by capture limits. */
function sanitize(text: string, sensitive: readonly string[], captureTruncated: boolean): string {
  let clean = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu, "[REDACTED]");
  for (const value of sensitive) {
    clean = clean.split(value).join("[REDACTED]");
    if (!captureTruncated) continue;
    // Check every possible suffix, earliest first. Repeated prefixes must not
    // hide an earlier match, and capture limits can leave only one character.
    for (let index = clean.indexOf(value[0]!, Math.max(0, clean.length - value.length)); index >= 0;
      index = clean.indexOf(value[0]!, index + 1)) {
      if (value.startsWith(clean.slice(index))) { clean = clean.slice(0, index) + "[REDACTED]"; break; }
    }
  }
  return clean;
}

function truncateUtf8(text: string, maximum: number): string {
  if (Buffer.byteLength(text) <= maximum) return text;
  const bytes = Buffer.from(text).subarray(0, Math.max(0, maximum));
  // Do not publish replacement characters from cutting a multibyte character.
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes, { stream: true });
}
/** Cuts output to the byte budget and to what the JSON result may weigh. */
export function boundMachineResult(result: MachineExecResult, outputBytes: number): MachineExecResult {
  const stdout = truncateUtf8(result.stdout, outputBytes);
  const stderr = truncateUtf8(result.stderr, outputBytes - Buffer.byteLength(stdout));
  if (stdout !== result.stdout || stderr !== result.stderr) result.truncated = true;
  result.stdout = stdout; result.stderr = stderr;
  // JSON control characters expand to six bytes, so enforce the wire budget too.
  while (Buffer.byteLength(JSON.stringify(result)) > MACHINE_RESULT_MAX_BYTES) {
    result.truncated = true;
    if (result.stderr) result.stderr = truncateUtf8(result.stderr, Math.max(0, Buffer.byteLength(result.stderr) - 1024));
    else result.stdout = truncateUtf8(result.stdout, Math.max(0, Buffer.byteLength(result.stdout) - 1024));
  }
  return result;
}

/** Account-owner broker. Dependencies are selected by authenticated host code,
 * never by an Agent. SSH identity files and secret material remain private. */
export class MachineExecutionBroker implements MachineExecutionPort {
  readonly #dependencies: TargetAdminDependencies;
  readonly #resolver: TargetConnectionResolver;
  readonly #spawn: MachineSpawn;
  readonly #active = new Map<string, number>();

  constructor(dependencies: TargetAdminDependencies, options: { spawn?: MachineSpawn } = {}) {
    this.#dependencies = dependencies;
    this.#resolver = new TargetConnectionResolver(dependencies);
    this.#spawn = options.spawn ?? ((argv, spawnOptions) => Bun.spawn(argv, spawnOptions));
  }

  async invoke(operation: MachineOperation, args: Record<string, unknown>, context: InvocationContext): Promise<Record<string, unknown>> {
    try {
      const parsed = machineInvocationSchema.safeParse({ operation, args });
      if (!parsed.success || !context || !(context.signal instanceof AbortSignal) ||
        (context.deadlineAt !== null && (!Number.isFinite(context.deadlineAt) || context.deadlineAt < 0))) {
        throw new MachineExecutionError("machine_invalid_input");
      }
      this.#assertLive(context);
      if (parsed.data.operation === "list") {
        const result = { machines: this.#dependencies.registry.listTargets().filter(target => target.enabled && target.retiredAt === null)
          .map(({ targetId, displayName, configVersion, host, user, port, limits }) => ({ targetId, displayName, configVersion, host, user, port, timeoutMs: limits.timeoutMs })) };
        if (!machineResultSchema.safeParse(result).success) throw new MachineExecutionError("machine_unavailable");
        return result;
      }
      // Files are copied between the person's own computers (`src/personal/computers`); a saved SSH machine is not one of them.
      if (parsed.data.operation === "copy") throw new MachineExecutionError("machine_target_unknown");
      return await this.#execute(parsed.data.args, context);
    } catch (error) { throw safeError(error); }
  }

  #assertLive(context: InvocationContext): void {
    if (context.signal.aborted) throw new MachineExecutionError("machine_cancelled");
    if (context.deadlineAt !== null && context.deadlineAt <= Date.now()) throw new MachineExecutionError("machine_timed_out");
  }

  #target(args: MachineExecArgs): ExecutionTarget {
    const target = this.#dependencies.registry.getTarget(args.targetId, { includeRetired: true });
    if (!target) throw new MachineExecutionError("machine_target_unknown");
    if (!target.enabled || target.retiredAt !== null) throw new MachineExecutionError("machine_unavailable");
    if (target.configVersion !== args.configVersion) throw new MachineExecutionError("machine_config_changed");
    return target;
  }

  async #execute(args: MachineExecArgs, context: InvocationContext): Promise<MachineExecResult> {
    const target = this.#target(args), active = this.#active.get(args.targetId) ?? 0;
    if (active >= target.limits.maxConcurrency) throw new MachineExecutionError("machine_busy");
    this.#active.set(args.targetId, active + 1);
    try {
      const connection = this.#resolver.resolveConnection(args.targetId, args.configVersion);
      // Read before spawn; unreadable redaction material fails closed.
      const sensitive = sensitiveValues(this.#dependencies.credentials.redactionSecrets(),
        [...Object.values(this.#dependencies.paths).filter((value): value is string => typeof value === "string" && isAbsolute(value)),
          connection.identityFile, connection.knownHostsFile, target.credentialRef]);
      this.#target(args); this.#assertLive(context);
      const timeoutMs = Math.min(connection.limits.timeoutMs, args.timeoutMs ?? connection.limits.timeoutMs,
        context.deadlineAt === null ? Infinity : context.deadlineAt - Date.now());
      if (timeoutMs <= 0) throw new MachineExecutionError("machine_timed_out");
      const outputBytes = Math.min(connection.limits.maxOutputBytes, MACHINE_OUTPUT_MAX_BYTES);
      const process = this.#spawn(sshArgv(connection, args.command), {
        stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
      });
      let timedOut = false, cancelled = false, truncated = false, storedBytes = 0;
      const kill = () => { try { process.kill("SIGKILL"); } catch { /* Process may have exited. */ } };
      const abort = () => { cancelled = true; kill(); };
      const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
      context.signal.addEventListener("abort", abort, { once: true });
      if (context.signal.aborted) abort();
      async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
        const reader = stream.getReader(), chunks: Uint8Array[] = [];
        try {
          while (true) {
            const item = await reader.read(); if (item.done) break;
            const keep = Math.min(item.value.byteLength, outputBytes - storedBytes);
            if (keep > 0) { chunks.push(item.value.slice(0, keep)); storedBytes += keep; }
            if (keep < item.value.byteLength) truncated = true;
            // Keep draining after the cap so remote output cannot deadlock SSH.
          }
          return new TextDecoder("utf-8").decode(Buffer.concat(chunks), { stream: truncated });
        } catch (error) { kill(); throw error; }
        finally { reader.releaseLock(); }
      }
      try {
        const exited = process.exited.catch(error => { kill(); throw error; });
        const outcomes = await Promise.allSettled([exited, drain(process.stdout), drain(process.stderr)]);
        const [exit, out, err] = outcomes;
        if (outcomes.some(outcome => outcome.status === "rejected") || !exit || !out || !err ||
          exit.status !== "fulfilled" || out.status !== "fulfilled" || err.status !== "fulfilled") {
          throw new MachineExecutionError("machine_execution_failed");
        }
        this.#target(args);
        // Validate/pin learned first-use host keys before publishing an execution result.
        this.#resolver.resolveConnection(args.targetId, args.configVersion);
        if (!timedOut && !cancelled && (!Number.isInteger(exit.value) || exit.value < 0 || exit.value > 255)) {
          throw new MachineExecutionError("machine_execution_failed");
        }
        const result = boundMachineResult({ exitCode: timedOut || cancelled ? null : exit.value,
          stdout: sanitize(out.value, sensitive, truncated), stderr: sanitize(err.value, sensitive, truncated),
          truncated, timedOut, cancelled }, outputBytes);
        if (!machineResultSchema.safeParse(result).success) throw new MachineExecutionError("machine_execution_failed");
        return result;
      } finally {
        clearTimeout(timer); context.signal.removeEventListener("abort", abort);
      }
    } finally {
      const remaining = (this.#active.get(args.targetId) ?? 1) - 1;
      if (remaining > 0) this.#active.set(args.targetId, remaining); else this.#active.delete(args.targetId);
    }
  }
}
