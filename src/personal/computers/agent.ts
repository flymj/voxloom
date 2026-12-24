// The resident agent of one computer (`voxloom computer-agent`): keeps one connection to the main voxloom's computer hub
// open through a command the caller supplies (the person's ssh running `voxloom computer-link` there), and runs the
// commands the hub asks for as this user. It holds no account, model, memory or history.
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { boundMachineResult } from "../../accounts/machine-execution.ts";
import {
  COMPUTER_MAX_CONCURRENT, COMPUTER_OUTPUT_MAX_BYTES, COMPUTER_PROTOCOL_VERSION, COMPUTER_SILENCE_MS, computerDescriptionSchema,
  computerDownFrameSchema, encodeFrame, frameReader, type ComputerDescription, type ComputerUpFrame,
} from "./protocol.ts";
import type { MachineExecResult } from "../../accounts/machine-protocol.ts";

/** Background jobs a command leaves behind keep its output pipes open; its result does not wait for them longer than this. */
const PIPE_GRACE_MS = 300;

/** The person's environment without this product's own settings, which belong to the process that started the agent. */
export function commandEnvironment(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined && !/^(?:VOXLOOM|FLYBOTS)_/u.test(entry[0])));
}

/** Runs one command in the person's shell, in its own process group, from the home directory. */
export function runCommand(command: string, options: { timeoutMs: number; signal: AbortSignal; env: Record<string, string>; cwd?: string }): Promise<MachineExecResult> {
  return new Promise((done, fail) => {
    const shell = options.env.SHELL?.startsWith("/") === true ? options.env.SHELL : "/bin/sh";
    const child = spawn(shell, ["-c", command], { cwd: options.cwd ?? homedir(), env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false, cancelled = false, truncated = false, stored = 0;
    const out: Buffer[] = [], err: Buffer[] = [];
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      const room = Math.min(chunk.length, COMPUTER_OUTPUT_MAX_BYTES - stored);
      if (room > 0) { into.push(chunk.subarray(0, room)); stored += room; }
      // Keep draining so a chatty command cannot block on a full pipe.
      if (room < chunk.length) truncated = true;
    };
    child.stdout.on("data", keep(out));
    child.stderr.on("data", keep(err));
    const kill = () => {
      try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ }
      try { child.kill("SIGKILL"); } catch { /* exited */ }
    };
    const abort = () => { cancelled = true; kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
    options.signal.addEventListener("abort", abort, { once: true });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true; clearTimeout(timer); options.signal.removeEventListener("abort", abort); finish();
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => settle(() => {
      child.stdout.destroy(); child.stderr.destroy();
      const text = (parts: Buffer[]) => new TextDecoder("utf-8").decode(Buffer.concat(parts), { stream: truncated });
      const exitCode = timedOut || cancelled ? null : code ?? (signal === null ? null : 255);
      done(boundMachineResult({ exitCode, stdout: text(out), stderr: text(err), truncated, timedOut, cancelled }, COMPUTER_OUTPUT_MAX_BYTES));
    });
    child.once("error", (error) => settle(() => fail(error)));
    child.once("close", finish);
    child.once("exit", (code, signal) => { setTimeout(() => finish(code, signal), PIPE_GRACE_MS); });
    if (options.signal.aborted) abort();
  });
}

export type ComputerAgentStatus =
  | { event: "connected" }
  | { event: "disconnected"; reason: "unreachable" | "version" | "invalid" | "limit" | "replaced"; detail?: string };

export interface ComputerAgentOptions {
  computer: ComputerDescription;
  /** The command whose stdin/stdout is the hub's line stream. */
  transport: readonly string[];
  env: Record<string, string>;
  transportEnv?: Record<string, string>;
  onStatus?: (status: ComputerAgentStatus) => void;
  silenceMs?: number;
  retryMs?: { first: number; max: number };
}

export class ComputerAgent {
  readonly #options: ComputerAgentOptions;
  #child: ChildProcess | null = null;
  #stopped = false;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #delay: number;
  #running = new Map<number, AbortController>();

  constructor(options: ComputerAgentOptions) {
    if (options.transport.length === 0) throw new Error("computer-agent needs the command that reaches the main computer");
    this.#options = { ...options, computer: computerDescriptionSchema.parse(options.computer) };
    this.#delay = options.retryMs?.first ?? 1_000;
  }

  start(): void { if (!this.#stopped) this.#connect(); }

  stop(): void {
    this.#stopped = true;
    if (this.#retry !== null) clearTimeout(this.#retry);
    this.#abandon();
    this.#child?.kill("SIGTERM");
  }

  /** Nobody can read the results any more, so the commands end too. */
  #abandon(): void { for (const running of this.#running.values()) running.abort(); this.#running.clear(); }

  #connect(): void {
    const [file, ...args] = this.#options.transport;
    const child = this.#child = spawn(file!, args, { stdio: ["pipe", "pipe", "pipe"], env: this.#options.transportEnv ?? this.#options.env });
    const running = this.#running = new Map<number, AbortController>();
    let connected = false, ended = false, detail = "";
    let reason: "unreachable" | "version" | "invalid" | "limit" | "replaced" = "unreachable";
    let heardAt = Date.now();
    const send = (frame: ComputerUpFrame) => { if (!ended && child.stdin.writable) child.stdin.write(encodeFrame(frame)); };
    const silence = this.#options.silenceMs ?? COMPUTER_SILENCE_MS;
    const watchdog = setInterval(() => { if (Date.now() - heardAt > silence) child.kill("SIGKILL"); }, Math.max(50, silence / 3));
    const read = frameReader(computerDownFrameSchema, (frame) => {
      heardAt = Date.now();
      if (frame.type === "refused") { reason = frame.reason; child.kill("SIGTERM"); return; }
      if (frame.type === "ready") { connected = true; this.#delay = this.#options.retryMs?.first ?? 1_000; this.#options.onStatus?.({ event: "connected" }); return; }
      if (frame.type === "ping") { send({ type: "pong" }); return; }
      if (frame.type === "cancel") { running.get(frame.id)?.abort(); return; }
      if (running.has(frame.id) || running.size >= COMPUTER_MAX_CONCURRENT) { send({ type: "failed", id: frame.id }); return; }
      const control = new AbortController();
      running.set(frame.id, control);
      void runCommand(frame.command, { timeoutMs: frame.timeoutMs, signal: control.signal, env: this.#options.env })
        .then((result) => send({ type: "result", id: frame.id, result }), () => send({ type: "failed", id: frame.id }))
        .finally(() => running.delete(frame.id));
    });
    child.stdin.on("error", () => { /* the exit follows */ });
    child.stdout.on("data", (chunk: Buffer) => { if (!read(chunk)) { reason = "invalid"; child.kill("SIGTERM"); } });
    child.stderr.on("data", (chunk: Buffer) => { detail = (detail + chunk.toString("utf8")).slice(-500); });
    const end = () => {
      if (ended) return;
      ended = true;
      clearInterval(watchdog);
      if (this.#running === running) this.#abandon();
      if (this.#stopped) return;
      const said = detail.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
      this.#options.onStatus?.({ event: "disconnected", reason, ...(said === "" || connected ? {} : { detail: said }) });
      // Another process of this computer took over: two of them must not keep replacing each other.
      const wait = reason === "replaced" ? this.#options.retryMs?.max ?? 30_000 : this.#delay;
      this.#delay = Math.min(this.#delay * 2, this.#options.retryMs?.max ?? 30_000);
      this.#retry = setTimeout(() => { this.#retry = null; if (!this.#stopped) this.#connect(); }, wait);
    };
    child.once("error", end);
    child.once("close", end);
    send({ type: "hello", v: COMPUTER_PROTOCOL_VERSION, computer: this.#options.computer });
  }
}
