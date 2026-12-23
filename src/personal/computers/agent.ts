// The resident agent of one computer (`voxloom computer-agent`): keeps one connection to the main voxloom's computer hub
// open, through a command the caller supplies (the person's ssh running `voxloom computer-link` there) or a WebSocket to an
// account server this computer is signed in to, and runs the commands and copies the files the hub asks for as this user. It holds no account, model, memory or history.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { boundMachineResult } from "../../accounts/machine-execution.ts";
import { ComputerFileFailure, LocalFiles } from "./files.ts";
import {
  COMPUTER_MAX_CONCURRENT, COMPUTER_OUTPUT_MAX_BYTES, COMPUTER_PROTOCOL_VERSION, COMPUTER_SILENCE_MS, computerDescriptionSchema,
  computerDownFrameSchema, encodeFrame, frameReader, type ComputerDescription, type ComputerFileError, type ComputerUpFrame,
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
  | { event: "disconnected"; reason: LinkEnd; detail?: string };
export type LinkEnd = "unreachable" | "version" | "invalid" | "limit" | "replaced" | "signed_out";

/** One connection to the hub: what carries the lines. `end` is called once, with why it could not be opened when that is known. */
export interface AgentLink { send(text: string): void; close(): void }
export type AgentTransport = (events: { data(chunk: Uint8Array): void; end(detail: string): void }) => AgentLink;

/** The command whose stdin/stdout is the hub's line stream. */
export function commandTransport([file, ...args]: readonly string[], env: Record<string, string>): AgentTransport {
  if (file === undefined) throw new Error("computer-agent needs the command that reaches the main computer");
  return (events) => {
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], env });
    let detail = "";
    child.stdin.on("error", () => { /* the exit follows */ });
    child.stdout.on("data", (chunk: Buffer) => events.data(chunk));
    child.stderr.on("data", (chunk: Buffer) => { detail = (detail + chunk.toString("utf8")).slice(-500); });
    child.once("error", () => events.end(detail));
    child.once("close", () => events.end(detail));
    return {
      send: (text) => { if (child.stdin.writable) child.stdin.write(text); },
      close: () => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 2_000).unref(); },
    };
  };
}

/** The account server's link. The sign-in is read at every connection, because it is renewed while the agent runs. */
export function serverTransport(origin: string, token: () => string): AgentTransport {
  const url = `${origin.replace(/^http/u, "ws")}/api/agent/v1/computers/link`;
  return (events) => {
    // Bun's WebSocket sends headers; the DOM type does not know them.
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token()}` } } as unknown as string[]);
    socket.binaryType = "arraybuffer";
    let opened = false;
    const early: string[] = [];
    socket.onopen = () => { opened = true; for (const text of early.splice(0)) socket.send(text); };
    socket.onmessage = ({ data }) => events.data(typeof data === "string" ? Buffer.from(data, "utf8") : new Uint8Array(data as ArrayBuffer));
    socket.onclose = () => events.end(opened ? "" : "the account server did not accept the connection");
    socket.onerror = () => { /* close follows */ };
    return { send: (text) => { if (opened) { if (socket.readyState === WebSocket.OPEN) socket.send(text); } else early.push(text); }, close: () => socket.close() };
  };
}

export interface ComputerAgentOptions {
  computer: ComputerDescription;
  transport: AgentTransport;
  env: Record<string, string>;
  onStatus?: (status: ComputerAgentStatus) => void;
  silenceMs?: number;
  retryMs?: { first: number; max: number };
}

export class ComputerAgent {
  readonly #options: ComputerAgentOptions;
  #link: AgentLink | null = null;
  #files: LocalFiles | null = null;
  #stopped = false;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #delay: number;
  #running = new Map<number, AbortController>();

  constructor(options: ComputerAgentOptions) {
    this.#options = { ...options, computer: computerDescriptionSchema.parse(options.computer) };
    this.#delay = options.retryMs?.first ?? 1_000;
  }

  start(): void { if (!this.#stopped) this.#connect(); }

  stop(): void {
    this.#stopped = true;
    if (this.#retry !== null) clearTimeout(this.#retry);
    this.#abandon();
    this.#link?.close();
  }

  /** Nobody can read the results any more, so the commands end too, and half-written files go. */
  #abandon(): void {
    for (const running of this.#running.values()) running.abort();
    this.#running.clear();
    void this.#files?.dropAll();
    this.#files = null;
  }

  #connect(): void {
    const running = this.#running = new Map<number, AbortController>();
    const files = this.#files = new LocalFiles(this.#options.computer.home);
    let connected = false, ended = false;
    let reason: LinkEnd = "unreachable";
    let heardAt = Date.now();
    const silence = this.#options.silenceMs ?? COMPUTER_SILENCE_MS;
    const watchdog = setInterval(() => { if (Date.now() - heardAt > silence) link.close(); }, Math.max(50, silence / 3));
    const refused = (error: unknown): { code?: ComputerFileError } => error instanceof ComputerFileFailure ? { code: error.code } : {};
    const read = frameReader(computerDownFrameSchema, (frame) => {
      heardAt = Date.now();
      switch (frame.type) {
        case "refused": reason = frame.reason; link.close(); return;
        case "ready": connected = true; this.#delay = this.#options.retryMs?.first ?? 1_000; this.#options.onStatus?.({ event: "connected" }); return;
        case "ping": send({ type: "pong" }); return;
        case "cancel": running.get(frame.id)?.abort(); return;
        case "drop": files.drop(frame.transfer); return;
        case "read": {
          const { id } = frame;
          files.read(frame.path, frame.offset).then(({ data, ...piece }) => send({ type: "piece", id, ...piece, data: data.toString("base64") }), (error: unknown) => send({ type: "failed", id, ...refused(error) }));
          return;
        }
        case "write": {
          const { id, type: _type, data, end: last, ...piece } = frame;
          files.write({ ...piece, data: Buffer.from(data, "base64"), ...(last === undefined ? {} : { end: last }) }).then((path) => send({ type: "wrote", id, path }), (error: unknown) => send({ type: "failed", id, ...refused(error) }));
          return;
        }
        case "exec": break;
      }
      if (running.has(frame.id) || running.size >= COMPUTER_MAX_CONCURRENT) { send({ type: "failed", id: frame.id }); return; }
      const control = new AbortController();
      running.set(frame.id, control);
      void runCommand(frame.command, { timeoutMs: frame.timeoutMs, signal: control.signal, env: this.#options.env })
        .then((result) => send({ type: "result", id: frame.id, result }), () => send({ type: "failed", id: frame.id }))
        .finally(() => running.delete(frame.id));
    });
    const end = (detail: string) => {
      if (ended) return;
      ended = true;
      clearInterval(watchdog);
      if (this.#running === running) this.#abandon();
      if (this.#stopped) return;
      const said = detail.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
      this.#options.onStatus?.({ event: "disconnected", reason, ...(said === "" || connected ? {} : { detail: said }) });
      // Another process of this computer took over, or its sign-in ended: trying often changes neither.
      const wait = reason === "replaced" || reason === "signed_out" ? this.#options.retryMs?.max ?? 30_000 : this.#delay;
      this.#delay = Math.min(this.#delay * 2, this.#options.retryMs?.max ?? 30_000);
      this.#retry = setTimeout(() => { this.#retry = null; if (!this.#stopped) this.#connect(); }, wait);
    };
    const link: AgentLink = this.#link = this.#options.transport({
      data: (chunk) => { if (!ended && !read(chunk)) { if (reason === "unreachable") reason = "invalid"; link.close(); } },
      end,
    });
    const send = (frame: ComputerUpFrame) => { if (!ended) link.send(encodeFrame(frame)); };
    send({ type: "hello", v: COMPUTER_PROTOCOL_VERSION, computer: this.#options.computer });
  }
}
