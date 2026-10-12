import { AerieTranscriptParser, type AerieCliRecord } from "./cli-protocol.ts";

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;
const DEFAULT_TERMINATION_GRACE_MS = 2_000;
const AMBIENT_ENV_ALLOWLIST = [
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOGNAME",
  "NO_PROXY",
  "PATH",
  "SHELL",
  "SSH_AUTH_SOCK",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
] as const;

export interface AerieProcessInput {
  args: string[];
  cwd: string;
  environment: Record<string, string>;
  stdin: string;
  signal?: AbortSignal;
  /** null leaves execution unbounded; omitted control calls keep their default. */
  timeoutMs?: number | null;
  onRecord?: (record: AerieCliRecord) => Promise<void>;
}

export interface AerieProcessResult {
  records: AerieCliRecord[];
  exitCode: number;
  stderr: string;
}

export interface AerieProcessPort {
  execute(input: AerieProcessInput): Promise<AerieProcessResult>;
}

export class AerieProcessError extends Error {
  constructor(
    readonly code: "aerie_process_timeout" | "aerie_process_aborted" | "aerie_output_overflow",
    message: string,
  ) {
    super(message);
    this.name = "AerieProcessError";
  }
}

export interface BunAerieProcessPortOptions {
  binary: string;
  environment?: Record<string, string>;
  outputLimitBytes?: number;
  terminationGraceMs?: number;
}

function allowedAmbientEnvironment(): Record<string, string> {
  return Object.fromEntries(
    AMBIENT_ENV_ALLOWLIST.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  overflow: () => void,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) {
        overflow();
        throw new AerieProcessError("aerie_output_overflow", "Aerie process output exceeded its bounded buffer");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function readStdoutRecords(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  overflow: () => void,
  onRecord: ((record: AerieCliRecord) => Promise<void>) | undefined,
): Promise<AerieCliRecord[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parser = new AerieTranscriptParser();
  let buffered = "";
  let size = 0;
  const deliver = async (line: string) => {
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (normalized === "") return;
    const record = parser.push(normalized);
    await onRecord?.(record);
  };
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) {
        overflow();
        throw new AerieProcessError("aerie_output_overflow", "Aerie process output exceeded its bounded buffer");
      }
      buffered += decoder.decode(item.value, { stream: true });
      while (true) {
        const newline = buffered.indexOf("\n");
        if (newline < 0) break;
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        await deliver(line);
      }
      // Inventory control envelopes may span 256KiB; the parser still enforces
      // 64KiB for every other envelope once its type is known.
      if (Buffer.byteLength(buffered, "utf8") > 256 * 1024) {
        overflow();
        throw new AerieProcessError("aerie_output_overflow", "Aerie process emitted an overlong JSONL line");
      }
    }
    buffered += decoder.decode();
    if (buffered !== "") await deliver(buffered);
    return parser.finish();
  } finally {
    reader.releaseLock();
  }
}

export class BunAerieProcessPort implements AerieProcessPort {
  readonly #binary: string;
  readonly #environment: Record<string, string>;
  readonly #outputLimitBytes: number;
  readonly #terminationGraceMs: number;

  constructor(options: BunAerieProcessPortOptions) {
    this.#binary = options.binary;
    this.#environment = options.environment ?? {};
    this.#outputLimitBytes = options.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT;
    this.#terminationGraceMs = options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;
    if (!Number.isSafeInteger(this.#terminationGraceMs) || this.#terminationGraceMs < 1) {
      throw new Error("Aerie termination grace must be a positive integer");
    }
  }

  async execute(input: AerieProcessInput): Promise<AerieProcessResult> {
    const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
    if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
      throw new Error("Aerie process timeout must be a positive integer");
    }
    if (input.signal?.aborted) {
      throw new AerieProcessError("aerie_process_aborted", "Aerie process was aborted");
    }
    const child = Bun.spawn({
      cmd: [this.#binary, ...input.args],
      cwd: input.cwd,
      env: { ...allowedAmbientEnvironment(), ...this.#environment, ...input.environment },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    });
    let timedOut = false;
    let aborted = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const signalChild = (signal: "SIGTERM" | "SIGKILL") => {
      if (process.platform !== "win32" && child.pid > 0) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {}
      }
      try { child.kill(signal); } catch {}
    };
    const terminate = () => {
      signalChild("SIGTERM");
      if (forceKillTimer === undefined) {
        forceKillTimer = setTimeout(() => signalChild("SIGKILL"), this.#terminationGraceMs);
        forceKillTimer.unref?.();
      }
    };
    const deadlineAt = timeoutMs === null ? null : Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = () => {
      if (deadlineAt === null) return;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        terminate();
        return;
      }
      timer = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647));
    };
    armDeadline();
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      child.stdin.write(input.stdin);
      child.stdin.end();
      const overflow = () => terminate();
      let records: AerieCliRecord[];
      let stderr: string;
      let exitCode: number;
      try {
        [records, stderr, exitCode] = await Promise.all([
          readStdoutRecords(
            child.stdout,
            this.#outputLimitBytes,
            overflow,
            input.onRecord,
          ),
          readBounded(child.stderr, this.#outputLimitBytes, overflow),
          child.exited,
        ]);
      } catch (error) {
        terminate();
        await child.exited.catch(() => {});
        if (timedOut) {
          throw new AerieProcessError("aerie_process_timeout", "Aerie process exceeded its wall-clock deadline");
        }
        if (aborted || input.signal?.aborted) {
          throw new AerieProcessError("aerie_process_aborted", "Aerie process was aborted");
        }
        throw error;
      }
      if (timedOut) {
        throw new AerieProcessError("aerie_process_timeout", "Aerie process exceeded its wall-clock deadline");
      }
      if (aborted || input.signal?.aborted) {
        throw new AerieProcessError("aerie_process_aborted", "Aerie process was aborted");
      }
      return {
        records,
        exitCode,
        stderr,
      };
    } finally {
      clearTimeout(timer);
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
      input.signal?.removeEventListener("abort", onAbort);
    }
  }
}
