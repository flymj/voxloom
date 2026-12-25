// The main voxloom's side of "one agent, several computers", for one account. Each computer's resident agent (`agent.ts`)
// attaches here, over an owner-only unix socket or over the account server's link (`src/account-server/`); a conversation of the owner names the computer the person is on; that conversation's
// runs then reach the computer through the existing `machines` tools. The agent loop, memory and history stay here, so
// moving to another computer changes where commands run and nothing else.
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  MachineExecutionError, machineInvocationSchema, machineResultSchema,
  type MachineCopyArgs, type MachineCopyResult, type MachineErrorCode, type MachineExecResult, type MachineExecutionPort,
} from "../../accounts/machine-protocol.ts";
import { ephemeralLocalDir, isPathOnNetworkFilesystem, socketPathLimit } from "../../storage/sqlite-mode.ts";
import { copyFile } from "./copy.ts";
import { ComputerFileFailure, LocalFiles, type ComputerFiles, type FilePiece, type FileWrite } from "./files.ts";
import {
  COMPUTER_DEFAULT_TIMEOUT_MS, COMPUTER_ID, COMPUTER_MAX_CONCURRENT, COMPUTER_MAX_TIMEOUT_MS, COMPUTER_PING_MS, COMPUTER_PROTOCOL_VERSION,
  COMPUTER_SILENCE_MS, computerDescriptionSchema, computerUpFrameSchema, encodeFrame, frameReader,
  type ComputerDescription, type ComputerDownFrame, type ComputerUpFrame,
} from "./protocol.ts";

const SOCKET = "computers.sock";
const MAX_COMPUTERS = 64;
const MAX_SELECTIONS = 2_000;
/** Computers have no saved configuration to go stale, so their version never changes. */
const CONFIG_VERSION = 1;
/** The computer the main voxloom runs on, as one end of a copy. */
export const MAIN_TARGET = "main";
/** A computer keeps the sign-in it uses and the one it is replacing. */
const MAX_TOKENS = 2;

/** `access`: its person lets the Agent work there. `signedIn`: it has a sign-in of its own on the account server. */
export interface ComputerView extends ComputerDescription { connected: boolean; lastSeenAt: number; access: boolean; signedIn: boolean }
export interface ComputersView { main: { name: string; platform: string }; computers: ComputerView[] }

const stateSchema = z.object({
  v: z.literal(1),
  computers: z.array(computerDescriptionSchema.extend({ lastSeenAt: z.number(), access: z.boolean().optional(), tokenIds: z.array(z.string().max(64)).max(MAX_TOKENS).optional() })).max(MAX_COMPUTERS),
  /** Oldest first. A null computer is the main one, chosen explicitly. */
  selections: z.array(z.tuple([z.string().max(64), z.string().regex(COMPUTER_ID).nullable()])).max(MAX_SELECTIONS),
}).strict();

const controlDir = (root: string): string => join(resolve(root), "control");
const pointerFile = (root: string): string => join(controlDir(root), "computer-hub.json");

function writeOwnerFile(path: string, body: string): void {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try { writeFileSync(temp, body, { flag: "wx", mode: 0o600 }); renameSync(temp, path); }
  catch (error) { try { unlinkSync(temp); } catch { /* not created */ } throw error; }
}

/** Where the running hub of this data directory listens, or null. The file is only a hint: the socket must be this user's. */
export function hubSocketPath(root: string): string | null {
  try {
    const { socket } = z.object({ socket: z.string().min(1).max(1024) }).strict().parse(JSON.parse(readFileSync(pointerFile(root), "utf8")));
    const st = lstatSync(socket);
    return st.isSocket() && st.uid === process.getuid?.() ? socket : null;
  } catch { return null; }
}

function socketLocation(root: string): string {
  const local = join(controlDir(root), "computers");
  const fits = Buffer.byteLength(join(local, SOCKET), "utf8") <= socketPathLimit(process.platform);
  if (isPathOnNetworkFilesystem(resolve(root)) || !fits) return join(ephemeralLocalDir("pc", resolve(root), { mode: 0o700, tail: SOCKET }), SOCKET);
  mkdirSync(local, { recursive: true, mode: 0o700 });
  const st = lstatSync(local);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid?.()) throw new Error("the computers directory does not belong to this user");
  chmodSync(local, 0o700);
  return join(local, SOCKET);
}

/** One open connection of a computer, whatever carries it. `allowed` is asked again on every beat: a sign-in can end while the connection lasts. */
export interface ComputerPeer { send(text: string): void; end(text: string): void; destroy(): void; allowed?(): boolean }
/** What the carrier tells the hub. `data` answers false once the stream is not our protocol and the connection is being closed. */
export interface ComputerConnection { data(chunk: Uint8Array): boolean; closed(): void }

type Known = ComputerDescription & { lastSeenAt: number; access?: boolean | undefined; tokenIds?: string[] | undefined };
type Answer = Extract<ComputerUpFrame, { type: "result" | "piece" | "wrote" }>;
type Pending = { kind: Answer["type"]; resolve(answer: Answer): void; reject(code: MachineErrorCode): void };
interface Attached { peer: ComputerPeer; pending: Map<number, Pending>; running: number; heardAt: number }

export interface ComputerHubOptions {
  root: string;
  /** Where this account's list is kept; `control/computers.json` without it. */
  stateFile?: string;
  /** Read once, when `stateFile` does not exist yet. */
  previousStateFile?: string;
  /** False on a server for several accounts: its own files are nobody's computer. */
  main?: boolean;
  pingMs?: number; silenceMs?: number; log?: (text: string) => void;
}

export class ComputerHub {
  readonly #root: string;
  readonly #options: ComputerHubOptions;
  readonly #known = new Map<string, Known>();
  readonly #attached = new Map<string, Attached>();
  readonly #selections = new Map<string, string | null>();
  readonly #peers = new Set<ComputerPeer>();
  readonly #mainFiles: LocalFiles | null;
  #server: Server | null = null;
  #socketPath: string | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #nextId = 1;

  constructor(options: ComputerHubOptions) {
    this.#options = options;
    this.#root = options.root;
    this.#mainFiles = options.main === false ? null : new LocalFiles(homedir());
    try {
      const saved = (file: string): string | null => { try { return readFileSync(file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } };
      const text = saved(this.#stateFile) ?? (options.previousStateFile === undefined ? null : saved(options.previousStateFile));
      if (text === null) return;
      const state = stateSchema.parse(JSON.parse(text));
      for (const computer of state.computers) this.#known.set(computer.id, computer);
      for (const [conversation, computer] of state.selections) this.#selections.set(conversation, computer);
    } catch { options.log?.("the saved computers could not be read; starting with none"); }
  }

  get #stateFile(): string { return this.#options.stateFile ?? join(controlDir(this.#root), "computers.json"); }

  #save(): void {
    mkdirSync(dirname(this.#stateFile), { recursive: true, mode: 0o700 });
    writeOwnerFile(this.#stateFile, `${JSON.stringify({ v: 1, computers: [...this.#known.values()], selections: [...this.#selections] })}\n`);
  }

  /** Watches the connections. `start` does this too. */
  startBeat(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => this.#beat(), this.#options.pingMs ?? COMPUTER_PING_MS);
    this.#timer.unref?.();
  }

  /** Lets computers attach over the unix socket. The caller holds the data directory's instance lock, so a socket file already there belongs to no live hub. */
  async start(): Promise<void> {
    mkdirSync(controlDir(this.#root), { recursive: true, mode: 0o700 });
    const path = socketLocation(this.#root);
    try { unlinkSync(path); } catch { /* none left behind */ }
    const server = createServer((socket) => this.#acceptSocket(socket));
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(path, () => { server.off("error", fail); done(); });
    });
    server.on("error", () => this.#options.log?.("the computer hub socket reported an error"));
    this.#server = server; this.#socketPath = path;
    chmodSync(path, 0o600);
    writeOwnerFile(pointerFile(this.#root), `${JSON.stringify({ socket: path })}\n`);
    this.startBeat();
  }

  async close(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    for (const peer of this.#peers) peer.destroy();
    for (const id of [...this.#attached.keys()]) this.#detach(id);
    const server = this.#server;
    this.#server = null;
    await this.#mainFiles?.dropAll();
    if (server !== null) await new Promise<void>((done) => server.close(() => done()));
    for (const path of this.#socketPath === null ? [] : [pointerFile(this.#root), this.#socketPath]) { try { unlinkSync(path); } catch { /* already gone */ } }
  }

  #beat(): void {
    const limit = Date.now() - (this.#options.silenceMs ?? COMPUTER_SILENCE_MS);
    for (const attached of this.#attached.values()) {
      if (attached.heardAt < limit) attached.peer.destroy();
      else if (attached.peer.allowed?.() === false) attached.peer.end(encodeFrame({ type: "refused", reason: "signed_out" }));
      else this.#send(attached, { type: "ping" });
    }
  }

  #send(to: { peer: ComputerPeer }, frame: ComputerDownFrame): void { to.peer.send(encodeFrame(frame)); }

  #detach(id: string): void {
    const attached = this.#attached.get(id);
    if (attached === undefined) return;
    this.#attached.delete(id);
    const known = this.#known.get(id);
    if (known !== undefined) known.lastSeenAt = Date.now();
    for (const pending of attached.pending.values()) pending.reject("machine_offline");
    attached.pending.clear();
  }

  #acceptSocket(socket: Socket): void {
    const connection = this.accept({
      send: (text) => { if (!socket.destroyed) socket.write(text); },
      end: (text) => { socket.end(text); },
      destroy: () => { socket.destroy(); },
    });
    socket.on("data", (chunk) => { connection.data(chunk); });
    socket.on("error", () => { /* close follows */ });
    socket.on("close", () => connection.closed());
  }

  /** A new connection. `only` is the computer whose sign-in opened it: it can attach as that one and no other. */
  accept(peer: ComputerPeer, only?: string): ComputerConnection {
    this.#peers.add(peer);
    let id: string | null = null;
    const mine = (): Attached | null => { const attached = id === null ? undefined : this.#attached.get(id); return attached?.peer === peer ? attached : null; };
    const refuse = (reason: Extract<ComputerDownFrame, { type: "refused" }>["reason"]) => { peer.end(encodeFrame({ type: "refused", reason })); };
    const greeting = setTimeout(() => { if (id === null) peer.destroy(); }, 10_000);
    greeting.unref?.();
    const read = frameReader(computerUpFrameSchema, (frame) => {
      if (id === null) {
        if (frame.type !== "hello") { refuse("invalid"); return; }
        if (frame.v !== COMPUTER_PROTOCOL_VERSION) { refuse("version"); return; }
        if (only !== undefined && frame.computer.id !== only) { refuse("invalid"); return; }
        const known = this.#known.get(frame.computer.id);
        // A computer with a sign-in of its own is only that computer: the socket does not speak for it.
        if (only === undefined && (known?.tokenIds?.length ?? 0) > 0) { refuse("invalid"); return; }
        if (known === undefined && !this.#makeRoom()) { refuse("limit"); return; }
        id = frame.computer.id;
        const previous = this.#attached.get(id);
        // The computer reconnected before its old connection was seen to die.
        if (previous !== undefined) { this.#detach(id); previous.peer.end(encodeFrame({ type: "refused", reason: "replaced" })); }
        this.#known.set(id, { ...frame.computer, lastSeenAt: Date.now(), access: true, ...(known?.tokenIds === undefined ? {} : { tokenIds: known.tokenIds }) });
        const attached = { peer, pending: new Map(), running: 0, heardAt: Date.now() };
        this.#attached.set(id, attached);
        this.#saveQuietly();
        this.#send(attached, { type: "ready", v: COMPUTER_PROTOCOL_VERSION });
        return;
      }
      const attached = mine();
      if (attached === null) return;
      attached.heardAt = Date.now();
      if (frame.type === "hello") { peer.destroy(); return; }
      if (frame.type === "pong") return;
      const pending = attached.pending.get(frame.id);
      if (pending === undefined) return;
      attached.pending.delete(frame.id);
      if (frame.type === "failed") pending.reject(frame.code ?? "machine_execution_failed");
      else if (frame.type === pending.kind) pending.resolve(frame);
      else pending.reject("machine_execution_failed");
    });
    return {
      data: (chunk) => {
        if (read(chunk)) return true;
        if (id === null) refuse("invalid"); else peer.destroy();
        return false;
      },
      closed: () => {
        clearTimeout(greeting);
        this.#peers.delete(peer);
        if (mine() !== null) this.#detach(id!);
      },
    };
  }

  #saveQuietly(): void { try { this.#save(); } catch { this.#options.log?.("the list of computers could not be saved"); } }

  // ---------------------------------------------------------------- sign-ins (the account server)

  /** A computer signed in with this token. Answers the tokens it had before, for the caller to revoke, or null when the list is full. */
  signIn(computer: ComputerDescription, tokenId: string): string[] | null {
    const known = this.#known.get(computer.id);
    if (known === undefined && !this.#makeRoom()) return null;
    this.#known.set(computer.id, { ...computer, lastSeenAt: Date.now(), access: this.#attached.has(computer.id), tokenIds: [tokenId] });
    this.#save();
    return known?.tokenIds ?? [];
  }

  /** The computer that signed in with this token. */
  signedIn(tokenId: string): string | null {
    for (const computer of this.#known.values()) if (computer.tokenIds?.includes(tokenId) === true) return computer.id;
    return null;
  }

  /** The tokens this computer signed in with; the store says whether they still count. */
  tokensOf(id: string): readonly string[] { return this.#known.get(id)?.tokenIds ?? []; }

  /** `current` is replaced by `next`, and stays valid until the next renewal in case the answer is lost. Answers the tokens to revoke. */
  renew(current: string, next: string): string[] | null {
    const id = this.signedIn(current);
    const known = id === null ? undefined : this.#known.get(id);
    if (known === undefined) return null;
    const ended = (known.tokenIds ?? []).filter(token => token !== current);
    known.tokenIds = [current, next];
    known.lastSeenAt = Date.now();
    this.#save();
    return ended;
  }

  /** The computer stays on the list and its connection ends. Answers the tokens to revoke. */
  signOut(id: string): string[] {
    const known = this.#known.get(id);
    if (known === undefined) return [];
    const ended = known.tokenIds ?? [];
    delete known.tokenIds;
    known.access = false;
    known.lastSeenAt = Date.now();
    this.#dismiss(id);
    this.#save();
    return ended;
  }

  /** Its person let the Agent work there, or stopped that. */
  setAccess(id: string, access: boolean): void {
    const known = this.#known.get(id);
    if (known === undefined || known.access === access) return;
    known.access = access;
    if (!access) this.#dismiss(id);
    this.#save();
  }

  #dismiss(id: string): void {
    const attached = this.#attached.get(id);
    if (attached === undefined) return;
    this.#detach(id);
    attached.peer.end(encodeFrame({ type: "refused", reason: "signed_out" }));
  }

  /** Forgets the computer seen longest ago that is neither connected nor chosen anywhere, when the list is full. */
  #makeRoom(): boolean {
    if (this.#known.size < MAX_COMPUTERS) return true;
    const chosen = new Set(this.#selections.values());
    const oldest = [...this.#known.values()].filter(({ id, tokenIds }) => !this.#attached.has(id) && !chosen.has(id) && (tokenIds ?? []).length === 0).sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
    if (oldest === undefined) return false;
    this.#known.delete(oldest.id);
    return true;
  }

  view(): ComputersView {
    return {
      main: { name: hostname(), platform: process.platform },
      computers: [...this.#known.values()].map(({ tokenIds, access, ...computer }) => ({ ...computer, connected: this.#attached.has(computer.id), access: access ?? true, signedIn: (tokenIds ?? []).length > 0 }))
        .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)),
    };
  }

  /** Undefined: this conversation never named a computer (its runs see none). Null: the main computer. */
  selection(conversation: string): string | null | undefined { return this.#selections.get(conversation); }

  /** False when the computer is not known. Takes effect from the conversation's next run. */
  select(conversation: string, computer: string | null): boolean {
    if (computer !== null && !this.#known.has(computer)) return false;
    if (this.#selections.get(conversation) === computer) return true;
    this.#selections.delete(conversation);
    this.#selections.set(conversation, computer);
    while (this.#selections.size > MAX_SELECTIONS) this.#selections.delete(this.#selections.keys().next().value!);
    this.#save();
    return true;
  }

  /**
   * Takes a computer off the list. One with a sign-in of its own is signed out by it, connected or not, and `tokens` are for the caller to
   * revoke; without one it would only attach again, so it must not be connected. A conversation that chose it is told that it is no longer known.
   */
  forget(computer: string): { outcome: "forgotten" | "connected" | "unknown"; tokens: string[] } {
    const known = this.#known.get(computer);
    if (known === undefined) return { outcome: "unknown", tokens: [] };
    const tokens = known.tokenIds ?? [];
    if (this.#attached.has(computer) && tokens.length === 0) return { outcome: "connected", tokens };
    this.#dismiss(computer);
    this.#known.delete(computer);
    this.#save();
    return { outcome: "forgotten", tokens };
  }

  /** What the model is told, or null when the conversation never named a computer. */
  instruction(conversation: string): string | null {
    const selected = this.selection(conversation);
    if (selected === undefined) return null;
    // JSON quoting: a computer's name and paths are its own words, not instructions.
    const main = this.#mainFiles !== null;
    const others = "The person's other computers are in machines.list (their targetId starts with \"pc-\"); use one only when the person asks for that computer, and only while it is connected. "
      + `To move a file between two of them${main ? `, or to or from the main computer (targetId "${MAIN_TARGET}")` : ""}, use machines.copy.`;
    if (selected === null && !main) return `Current computer: none. The person is on a computer that you have not been given access to. Your own file and command tools act in your workspace on the server, not on a computer of theirs; when something has to happen on the computer they are using, say that they can allow it in Flybots there. ${others}`;
    if (selected === null) return `Current computer: the person is on the main computer (${JSON.stringify(hostname())}), where you run. Use your own tools for its files, commands and system. ${others}`;
    const computer = this.#known.get(selected);
    if (computer === undefined) return `Current computer: the computer the person chose is no longer known here. Say so before doing anything that depends on it. ${others}`;
    const facts = JSON.stringify({ targetId: computer.id, configVersion: CONFIG_VERSION, name: computer.name, platform: computer.platform, arch: computer.arch, user: computer.user, home: computer.home });
    return `Current computer: the person is now on ${facts}. When they say "this computer", "here", or name files, folders, apps, commands or the system without naming another computer, they mean this one. Reach it only with machines.exec and that targetId and configVersion: read, write and list files, run commands and inspect the system there with shell commands; they run as that user and start in its home. `
      + `Your own file and command tools act ${main ? `on the main computer (${JSON.stringify(hostname())})` : "in your workspace on the server"}, not on this one; do not use them for the current computer and do not ssh to it. Earlier turns of this conversation may have been on another computer: their paths may not exist here. `
      + `${this.#attached.has(selected) ? "" : "It is not connected right now: if a command answers machine_offline, tell the person, and do not do the work on another computer instead. "}${others}`;
  }

  /** The conversation's machines: the account's saved ones plus the attached computers. */
  port(conversation: string, saved: MachineExecutionPort): MachineExecutionPort {
    if (this.selection(conversation) === undefined) return saved;
    return { invoke: async (operation, args, context) => {
      const parsed = machineInvocationSchema.safeParse({ operation, args });
      if (!parsed.success) throw new MachineExecutionError("machine_invalid_input");
      if (parsed.data.operation === "exec") {
        if (!this.#known.has(parsed.data.args.targetId)) return await saved.invoke(operation, args, context);
        if (parsed.data.args.configVersion !== CONFIG_VERSION) throw new MachineExecutionError("machine_config_changed");
        return await this.#exec(parsed.data.args.targetId, parsed.data.args.command, parsed.data.args.timeoutMs, context);
      }
      if (parsed.data.operation === "copy") return await this.#copy(parsed.data.args, context);
      const current = this.selection(conversation);
      // A computer whose account has no saved machines (or cannot read them) still has its attached computers.
      const rest = await saved.invoke("list", {}, context).catch((error: unknown) => {
        if (error instanceof MachineExecutionError && error.code === "machine_unavailable") return { machines: [] };
        throw error;
      });
      const own = this.view().computers.map(({ id, name, hostname: host, user, platform, home, connected }) => ({
        targetId: id, displayName: name, configVersion: CONFIG_VERSION, host, user, timeoutMs: COMPUTER_MAX_TIMEOUT_MS, platform, home, connected, current: id === current,
      }));
      const others = Array.isArray(rest.machines) ? (rest.machines as Array<{ targetId?: unknown }>).filter(machine => !this.#known.has(String(machine.targetId))) : [];
      const result = machineResultSchema.safeParse({ machines: [...own, ...others] });
      if (!result.success) throw new MachineExecutionError("machine_unavailable");
      return result.data;
    } };
  }

  async #exec(target: string, command: string, requestedMs: number | undefined, context: { signal: AbortSignal; deadlineAt: number | null }): Promise<MachineExecResult> {
    if (context.signal.aborted) throw new MachineExecutionError("machine_cancelled");
    const attached = this.#attached.get(target);
    if (attached === undefined) throw new MachineExecutionError("machine_offline");
    if (attached.running >= COMPUTER_MAX_CONCURRENT) throw new MachineExecutionError("machine_busy");
    const timeoutMs = Math.floor(Math.min(requestedMs ?? COMPUTER_DEFAULT_TIMEOUT_MS, COMPUTER_MAX_TIMEOUT_MS, context.deadlineAt === null ? Infinity : context.deadlineAt - Date.now()));
    if (timeoutMs <= 0) throw new MachineExecutionError("machine_timed_out");
    const { id, answer } = this.#ask(attached, "result", (request) => ({ type: "exec", id: request, command, timeoutMs }));
    attached.running += 1;
    let stop: (code: MachineErrorCode) => void = () => undefined;
    const abort = () => stop("machine_cancelled");
    // The computer enforces the limit and returns partial output; this only covers a computer that never answers.
    const timer = setTimeout(() => stop("machine_timed_out"), timeoutMs + 10_000);
    context.signal.addEventListener("abort", abort, { once: true });
    try {
      return (await Promise.race([answer, new Promise<never>((_, fail) => {
        stop = (code) => { attached.pending.delete(id); this.#send(attached, { type: "cancel", id }); fail(new MachineExecutionError(code)); };
      })])).result;
    } finally { attached.running -= 1; clearTimeout(timer); context.signal.removeEventListener("abort", abort); }
  }

  #ask<K extends Answer["type"]>(attached: Attached, kind: K, frame: (id: number) => ComputerDownFrame): { id: number; answer: Promise<Extract<Answer, { type: K }>> } {
    const id = this.#nextId++;
    const answer = new Promise<Extract<Answer, { type: K }>>((done, fail) => {
      attached.pending.set(id, { kind, resolve: (value) => done(value as Extract<Answer, { type: K }>), reject: (code) => fail(new MachineExecutionError(code)) });
    });
    this.#send(attached, frame(id));
    return { id, answer };
  }

  /** The files of one end of a copy; an offline computer is refused at every piece, never replaced. */
  #files(target: string): ComputerFiles {
    if (target === MAIN_TARGET && this.#mainFiles !== null) return this.#mainFiles;
    if (!this.#known.has(target)) throw new MachineExecutionError("machine_target_unknown");
    const attached = this.#attached.get(target);
    if (attached === undefined) throw new MachineExecutionError("machine_offline");
    const live = () => { if (this.#attached.get(target) !== attached) throw new MachineExecutionError("machine_offline"); };
    return {
      read: async (path, offset): Promise<FilePiece> => {
        live();
        const piece = await this.#ask(attached, "piece", (id) => ({ type: "read", id, path, offset })).answer;
        return { data: Buffer.from(piece.data, "base64"), size: piece.size, mode: piece.mode, version: piece.version };
      },
      write: async ({ data, ...piece }: FileWrite): Promise<string> => {
        live();
        return (await this.#ask(attached, "wrote", (id) => ({ type: "write", id, ...piece, data: data.toString("base64") })).answer).path;
      },
      drop: (transfer) => { if (this.#attached.get(target) === attached) this.#send(attached, { type: "drop", transfer }); },
    };
  }

  async #copy(args: MachineCopyArgs, context: { signal: AbortSignal; deadlineAt: number | null }): Promise<MachineCopyResult> {
    if (context.signal.aborted) throw new MachineExecutionError("machine_cancelled");
    const left = Math.min(COMPUTER_MAX_TIMEOUT_MS, context.deadlineAt === null ? Infinity : context.deadlineAt - Date.now());
    if (left <= 0) throw new MachineExecutionError("machine_timed_out");
    const from = { files: this.#files(args.fromTargetId), path: args.fromPath }, to = { files: this.#files(args.toTargetId), path: args.toPath };
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), left);
    try { return await copyFile(from, to, args.overwrite === true, AbortSignal.any([context.signal, limit.signal])); }
    catch (error) {
      if (context.signal.aborted) throw new MachineExecutionError("machine_cancelled");
      if (limit.signal.aborted) throw new MachineExecutionError("machine_timed_out");
      if (error instanceof ComputerFileFailure) throw new MachineExecutionError(error.code);
      throw error instanceof MachineExecutionError ? error : new MachineExecutionError("machine_execution_failed");
    } finally { clearTimeout(timer); }
  }
}
