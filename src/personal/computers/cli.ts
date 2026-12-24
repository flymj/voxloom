// `voxloom computer-link` (on the main computer) and `voxloom computer-agent` (on every other one).
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { arch, homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { resolveHostEnv } from "../host-env.ts";
import { ComputerAgent, commandEnvironment, commandTransport, serverTransport, type AgentTransport } from "./agent.ts";
import { accountServerOrigin } from "../../account-server/config.ts";
import { hubSocketPath } from "./hub.ts";
import { COMPUTER_ID } from "./protocol.ts";

export const COMPUTER_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, notRunning: 3 } as const);
export const COMPUTERS_HELP = `computer-agent [--name TEXT] [--id ID] [--exit-with-parent] -- COMMAND [ARG]...  # let the main voxloom run commands on this computer; COMMAND reaches it, e.g. ssh -T HOST voxloom computer-link
  voxloom computer-agent --server ORIGIN [--name TEXT] [--id ID] [--exit-with-parent]  # the same through an account server this computer signed in to; its token is the first line of standard input, and a later line replaces it
  voxloom computer-link  # on the main computer: connects standard input and output to the running \`voxloom up\` (used by computer-agent)`;

const TOKEN = /^vlu_[A-Za-z0-9_-]{43}$/u;

/** Standard input line by line. It carries the sign-in, which must not be on a command line or in the environment of the commands. */
function readLines(): { first: Promise<string | null>; closed: Promise<void>; onLine(listener: (line: string) => void): void } {
  let pending = "", listener: ((line: string) => void) | null = null;
  let tell: (line: string | null) => void = () => undefined;
  const first = new Promise<string | null>((done) => { tell = done; });
  const closed = new Promise<void>((done) => { process.stdin.on("end", done); process.stdin.on("error", () => done()); });
  void closed.then(() => tell(null));
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!.slice(-1_024);
    for (const line of lines) { if (listener === null) tell(line.trim()); else listener(line.trim()); }
  });
  return { first, closed, onLine: (next) => { listener = next; } };
}

/** Joins stdin/stdout to the hub of the `voxloom up` running on this data directory. */
export async function runComputerLink(root: string): Promise<number> {
  const path = hubSocketPath(root);
  if (path === null) { process.stderr.write("voxloom computer-link: voxloom up is not running on this data directory, or it is too old\n"); return COMPUTER_EXIT.notRunning; }
  return await new Promise<number>((done) => {
    let opened = false;
    const socket = connect(path);
    socket.once("connect", () => { opened = true; process.stdin.pipe(socket); });
    socket.on("data", (chunk) => { process.stdout.write(chunk); });
    socket.on("error", () => { /* close follows */ });
    process.stdout.on("error", () => socket.destroy());
    process.stdin.once("end", () => socket.end());
    socket.once("close", () => {
      if (!opened) process.stderr.write("voxloom computer-link: voxloom up is not answering\n");
      done(opened ? COMPUTER_EXIT.ok : COMPUTER_EXIT.notRunning);
    });
  });
}

/** This computer's identity: made once, kept in the data directory, never derived from anything that identifies the hardware. */
export function computerId(root: string): string {
  const file = join(root, "computer-id");
  const read = (): string | null => { try { const id = readFileSync(file, "utf8").trim(); return COMPUTER_ID.test(id) ? id : null; } catch { return null; } };
  const known = read();
  if (known !== null) return known;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const id = `pc-${createHash("sha256").update(randomBytes(32)).digest("hex").slice(0, 16)}`;
  try { writeFileSync(file, `${id}\n`, { flag: "wx", mode: 0o600 }); return id; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raced = read();
    if (raced === null) throw new Error(`${file} does not hold a computer id; remove it and try again`);
    return raced;
  }
}

/** Status goes to stdout as one JSON object per line: `starting` (with the id), `connected`, `disconnected`. */
export async function runComputerAgent(root: string, args: readonly string[], shutdown: () => Promise<void>): Promise<number> {
  const split = args.indexOf("--");
  const usage = (text: string) => { process.stderr.write(`voxloom computer-agent: ${text}\nUsage: voxloom ${COMPUTERS_HELP.split("\n").slice(0, 2).join("\n")}\n`); return COMPUTER_EXIT.usage; };
  if (process.platform !== "darwin" && process.platform !== "linux") return usage("only macOS and Linux computers can be attached");
  let name: string | undefined, id: string | undefined, server: string | undefined, exitWithParent = false;
  const options = split < 0 ? args : args.slice(0, split);
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index]!;
    if (option === "--exit-with-parent") exitWithParent = true;
    else if ((option === "--name" || option === "--id" || option === "--server") && options[index + 1] !== undefined) {
      const value = options[index += 1]!;
      if (option === "--name") name = value; else if (option === "--id") id = value; else server = value;
    } else return usage(`unknown option ${option}`);
  }
  const command = split < 0 ? [] : args.slice(split + 1);
  if ((server === undefined) === (command.length === 0)) return usage(server === undefined ? "the command that reaches the main computer is missing" : "--server and a command exclude each other");
  const origin = server === undefined ? null : accountServerOrigin(server);
  if (server !== undefined && origin === null) return usage("--server must be an https origin, or http on this computer itself or in the internal network");
  if (id !== undefined && !COMPUTER_ID.test(id)) return usage("--id must look like pc-0123456789abcdef");
  // Whoever started the agent may stop reading its status; that is no reason to stop.
  process.stdout.on("error", () => { /* nobody is reading */ });
  const say = (value: object) => { process.stdout.write(`${JSON.stringify(value)}\n`); };
  const env = commandEnvironment(await resolveHostEnv());
  const clean = (text: string, max: number) => text.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, max);
  const host = clean(hostname(), 253) || "computer";
  const computer = { id: id ?? computerId(root), name: clean(name ?? "", 80) || host.slice(0, 80), platform: process.platform, arch: arch(), hostname: host, user: clean(userInfo().username, 64) || "user", home: homedir() };
  const input = exitWithParent || origin !== null ? readLines() : null;
  let transport: AgentTransport;
  if (origin === null) transport = commandTransport(command, env);
  else {
    let token = await Promise.race([input!.first, shutdown().then(() => null)]);
    if (token === null || !TOKEN.test(token)) return usage("the sign-in token is missing on standard input");
    input!.onLine((line) => { if (TOKEN.test(line)) token = line; });
    transport = serverTransport(origin, () => token!);
  }
  const agent = new ComputerAgent({ computer, transport, env, onStatus: say });
  say({ event: "starting", id: computer.id, name: computer.name });
  const parentGone = exitWithParent ? input!.closed : new Promise<void>(() => { /* never */ });
  agent.start();
  await Promise.race([shutdown(), parentGone]);
  agent.stop();
  return COMPUTER_EXIT.ok;
}
