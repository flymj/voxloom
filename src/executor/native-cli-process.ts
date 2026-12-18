import { createHash } from "node:crypto";
import { pluginCommandRequestSchema, type PluginCommandRequest } from "./plugin-contract.ts";
import { chmodSync, mkdirSync, mkdtempSync, lstatSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NATIVE_CLI_FORWARDER_FLAG, NATIVE_CLI_MAX_REQUEST_LINE_BYTES, NATIVE_CLI_NAMES, NATIVE_CLI_ROUTE_ERROR_CODES,
  NATIVE_CLI_RUN_REF, NATIVE_CLI_SOCKET_IDLE_TIMEOUT_SECONDS, NATIVE_CLI_SOCKET_ROUTE_TIMEOUT_SECONDS,
  parseDwsGateRouteRequest, parseNativeCliRouteRequest,
  type DwsGateRouteRequest, type NativeCliRouteRequest, type NativeCliWireResult,
} from "./native-cli-contract.ts";
import { pumpDrain, pumpWrite, type NativeCliPumpSocket } from "./native-cli-pump.ts";
import { ephemeralLocalDir, isPathOnNetworkFilesystem, socketPathLimit } from "../storage/sqlite-mode.ts";

function runtimeIpcRoot(executorRoot: string, tail: string): string {
  const resolvedRoot = resolve(executorRoot);
  if (!isPathOnNetworkFilesystem(resolvedRoot) && Buffer.byteLength(join(resolvedRoot, tail), "utf8") <= socketPathLimit()) return resolvedRoot;
  return ephemeralLocalDir("exec-ipc", resolvedRoot, { mode: 0o700, tail });
}

/**
 * Local directory for per-run immutable shims next to an already-bound socket.
 * Reuses the live socket's private local directory directly instead of re-probing or unlinking the socket.
 */
function runtimeShimRoot(executorRoot: string, socketPath: string): string {
  const socketDir = dirname(socketPath);
  if (socketDir !== "" && !isPathOnNetworkFilesystem(socketDir)) {
    try {
      const st = lstatSync(socketDir);
      if (!st.isSymbolicLink() && st.isDirectory() && (process.getuid === undefined || st.uid === process.getuid())) {
        return realpathSync(socketDir);
      }
    } catch { /* fall through */ }
  }
  const resolvedRoot = resolve(executorRoot);
  if (!isPathOnNetworkFilesystem(resolvedRoot)) return realpathSync(resolvedRoot);
  return ephemeralLocalDir("exec-ipc", resolvedRoot, { mode: 0o700 });
}

export type { NativeCliName, NativeCliRouteRequest, NativeCliStatus, NativeCliWireResult } from "./native-cli-contract.ts";

export interface NativeCliSocketServerOptions {
  socketPath: string;
  pluginRoute?(request:PluginCommandRequest,signal:AbortSignal):Promise<NativeCliWireResult>;
  dwsGateRoute?(request: DwsGateRouteRequest, signal: AbortSignal): Promise<NativeCliWireResult>;
  /** Test override for the pre-request idle reclaim; Bun's Socket.timeout is seconds-valued. */
  idleTimeoutSeconds?: number;
  hasRun(runRef: string): boolean;
  route(request: NativeCliRouteRequest, signal: AbortSignal): Promise<NativeCliWireResult>;
}
export interface NativeCliSocketServer { close(): Promise<void> }

interface SocketState { controller: AbortController; buffer: string; decoder: TextDecoder; phase: "idle" | "routing" | "done"; responded: boolean; pending: Uint8Array | null; endAfterDrain: boolean }

/** One response per connection: the idle/route timeout and the route resolution race, the first writer wins. */
function respond(socket: Bun.Socket<SocketState>, payload: { result?: NativeCliWireResult; error?: string }): void {
  const state = socket.data;
  if (state.responded) return;
  state.responded = true;
  state.phase = "done";
  pumpWrite(socket, JSON.stringify(payload) + "\n", true);
}
function routeErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return (NATIVE_CLI_ROUTE_ERROR_CODES as readonly string[]).includes(message) ? message : "native_cli_route_failed";
}

/**
 * Executor-local transport for the PATH forwarders: same-uid shell children of run_command connect
 * here, and the executor forwards the argv to the parent over the executor link with the run
 * identity taken from the forwarder's cwd (the run workspace), never from model-supplied data.
 */
export function startNativeCliSocketServer(options: NativeCliSocketServerOptions): NativeCliSocketServer {
  // Bun binds the unix socket before any chmod could run; creating it under a 077 umask (inside the
  // 0700 executor root) closes that window. Bun exposes no peer uid for unix sockets, so the
  // directory mode stays the only cross-uid boundary.
  const previousUmask = process.umask(0o077);
  let server: ReturnType<typeof Bun.listen<SocketState>>;
  try {
    server = Bun.listen<SocketState>({
      unix: options.socketPath,
      socket: {
        open(socket) {
          socket.data = { controller: new AbortController(), buffer: "", decoder: new TextDecoder("utf-8"), phase: "idle", responded: false, pending: null, endAfterDrain: false };
          socket.timeout(options.idleTimeoutSeconds ?? NATIVE_CLI_SOCKET_IDLE_TIMEOUT_SECONDS);
        },
        drain(socket) { pumpDrain(socket); },
        timeout(socket) {
          const state = socket.data;
          if (state.responded) return;
          state.controller.abort();
          respond(socket, { error: "native_cli_transport_timeout" });
        },
        data(socket, chunk) {
          const state = socket.data;
          if (state.phase !== "idle") return;
          state.buffer += state.decoder.decode(chunk, { stream: true });
          const index = state.buffer.indexOf("\n");
          if (index < 0) {
            if (state.buffer.length > NATIVE_CLI_MAX_REQUEST_LINE_BYTES) respond(socket, { error: "native_cli_invalid_request" });
            return;
          }
          const line = state.buffer.slice(0, index);
          if (Buffer.byteLength(line) > NATIVE_CLI_MAX_REQUEST_LINE_BYTES) return respond(socket, { error: "native_cli_invalid_request" });
          state.buffer = "";
          state.phase = "routing";
          let plugin: PluginCommandRequest | null = null;
          try { const parsed=pluginCommandRequestSchema.safeParse(JSON.parse(line)); if(parsed.success) plugin=parsed.data; } catch {}
          if(plugin!==null) {
            if(!options.pluginRoute) return respond(socket,{error:"plugin_command_refused"});
            socket.timeout(NATIVE_CLI_SOCKET_ROUTE_TIMEOUT_SECONDS);
            void options.pluginRoute(plugin,state.controller.signal).then(
              result=>{try{respond(socket,{result});}catch{}},
              ()=>{try{respond(socket,{error:"plugin_command_refused"});}catch{}},
            );
            return;
          }
          const dwsGate = parseDwsGateRouteRequest(line);
          if (dwsGate !== null) {
            if (!options.dwsGateRoute) return respond(socket, { error: "dws_gate_unavailable" });
            if (!options.hasRun(dwsGate.runRef)) return respond(socket, { error: "native_cli_run_unknown" });
            socket.timeout(NATIVE_CLI_SOCKET_ROUTE_TIMEOUT_SECONDS);
            void options.dwsGateRoute(dwsGate, state.controller.signal).then(
              (result) => { try { respond(socket, { result }); } catch { /* socket gone */ } },
              (error) => { try { respond(socket, { error: routeErrorCode(error) }); } catch { /* socket gone */ } },
            );
            return;
          }
          const request = parseNativeCliRouteRequest(line);
          if (request === null) return respond(socket, { error: "native_cli_invalid_request" });
          if (!options.hasRun(request.runRef)) return respond(socket, { error: "native_cli_run_unknown" });
          // The request line is fully read: a generous route window replaces the idle reclaim; a stuck parent link
          // can no longer park the socket forever, and the abort reaches the route through the controller.
          socket.timeout(NATIVE_CLI_SOCKET_ROUTE_TIMEOUT_SECONDS);
          void options.route(request, state.controller.signal).then(
            (result) => { try { respond(socket, { result }); } catch { /* socket gone at resolution: nothing left to deliver */ } },
            (error) => { try { respond(socket, { error: routeErrorCode(error) }); } catch { /* socket gone at resolution: nothing left to deliver */ } },
          );
        },
        close(socket) { socket.data.controller.abort(); },
      },
    });
  } finally {
    process.umask(previousUmask);
  }
  chmodSync(options.socketPath, 0o600);
  return {
    close: async () => {
      server.stop(true);
      try { rmSync(options.socketPath, { force: true }); } catch { /* best effort */ }
    },
  };
}

/**
 * Materializes the per-executor forwarder bin directory. The executor prepends it to PATH so any
 * shell child resolving `dws`/`a1` reaches the parent-owned personal environment transparently;
 * the forwarder itself falls through to the next PATH binary when the route cannot apply.
 */
export function materializeNativeCliBin(input: { executorRoot: string; socketPath: string; bun: string }): string {
  const binDir = join(input.executorRoot, "native-cli-bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  chmodSync(binDir, 0o700);
  const source = fileURLToPath(new URL("../main.ts", import.meta.url));
  const compiled = !input.bun.endsWith("/bun") && !input.bun.endsWith("/bun.exe");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const invocation = [input.bun, ...(compiled ? [] : [source]), NATIVE_CLI_FORWARDER_FLAG].map(quote).join(" ");
  for (const cli of NATIVE_CLI_NAMES) {
    const target = join(binDir, cli);
    writeFileSync(target, `#!/bin/sh\nexec ${invocation} --cli ${cli} --socket ${quote(input.socketPath)} --bin ${quote(binDir)} -- "$@"\n`, { mode: 0o700 });
    chmodSync(target, 0o700);
  }
  return binDir;
}

export interface ExecutorNativeCliWiringOptions {
  pluginRoute?(request:PluginCommandRequest,signal:AbortSignal):Promise<NativeCliWireResult>;
  executorRoot: string;
  idleTimeoutSeconds?: number;
  hasRun(runRef: string): boolean;
  route(request: NativeCliRouteRequest, signal: AbortSignal): Promise<NativeCliWireResult>;
}

export interface ExecutorNativeCliWiring {
  binDir: string;
  socketPath: string;
  close(): Promise<void>;
}

/**
 * Executor-main assembly: starts the local native CLI socket, materializes the
 * PATH bin directory and prepends it to this process's PATH so every
 * run_command shell child resolves `dws`/`a1` to the parent-owned host.
 */
export function setupExecutorNativeCli(options: ExecutorNativeCliWiringOptions): ExecutorNativeCliWiring {
  const ipcRoot = runtimeIpcRoot(options.executorRoot, "native-cli.sock");
  const socketPath = join(ipcRoot, "native-cli.sock");
  try { rmSync(socketPath, { force: true }); } catch { /* best effort */ }
  const server = startNativeCliSocketServer({ socketPath, ...(options.idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds: options.idleTimeoutSeconds }), hasRun: options.hasRun, route: options.route, ...(options.pluginRoute===undefined?{}:{pluginRoute:options.pluginRoute}) });
  const binDir = materializeNativeCliBin({ executorRoot: ipcRoot, socketPath, bun: process.execPath });
  const previous = process.env.PATH ?? "";
  process.env.PATH = previous === "" ? binDir : `${binDir}:${previous}`;
  return {
    binDir,
    socketPath,
    close: async () => {
      process.env.PATH = previous;
      await server.close();
    },
  };
}

/** Never replaced or deleted on run retirement: stale children must continue hitting a refusing shim. */
export function materializePluginCliBin(input:{executorRoot:string;socketPath:string;bun:string;runRef:string;bindings:readonly {id:string;alias:string}[]}) {
  pluginCommandRequestSchema.parse({runRef:input.runRef,bindingId:"validation",argv:[]});
  const aliases=new Set<string>();
  for(const binding of input.bindings) {
    pluginCommandRequestSchema.parse({runRef:input.runRef,bindingId:binding.id,argv:[]});
    if(!/^[a-z][a-z0-9-]{0,63}$/.test(binding.alias) || aliases.has(binding.alias)) throw Error("plugin_alias_conflict");
    aliases.add(binding.alias);
  }
  const root=runtimeShimRoot(input.executorRoot, input.socketPath), parent=join(root,"plugin-command-bins");
  mkdirSync(parent,{recursive:true,mode:0o700});
  if(lstatSync(parent).isSymbolicLink() || realpathSync(parent)!==parent || lstatSync(parent).uid!==process.getuid!()) throw Error("plugin_command_refused");
  const dir=mkdtempSync(join(parent,`${input.runRef}-`));
  const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
  const source=fileURLToPath(new URL("../main.ts",import.meta.url));
  const compiled=!input.bun.endsWith("/bun")&&!input.bun.endsWith("/bun.exe");
  const invocation=[input.bun,...(compiled?[]:[source]),NATIVE_CLI_FORWARDER_FLAG].map(quote).join(" ");
  const files=new Map<string,string>();
  for(const binding of [...input.bindings].sort((a,b)=>a.alias.localeCompare(b.alias))) {
    const content=`#!/bin/sh\nexec ${invocation} --cli ${quote(binding.alias)} --socket ${quote(input.socketPath)} --plugin-run-ref ${quote(input.runRef)} --binding-id ${quote(binding.id)} -- "$@"\n`;
    files.set(binding.alias,content);writeFileSync(join(dir,binding.alias),content,{flag:"wx",mode:0o555});chmodSync(join(dir,binding.alias),0o555);
  }
  chmodSync(dir,0o555);
  const bindingDigest="sha256:"+createHash("sha256").update(JSON.stringify({runRef:input.runRef,socket:input.socketPath,files:[...files]})).digest("hex");
  const verify=()=>{
    const st=lstatSync(dir);
    if(st.isSymbolicLink()||!st.isDirectory()||st.uid!==process.getuid!()||(st.mode&0o777)!==0o555||realpathSync(dir)!==dir||readdirSync(dir).length!==files.size)throw Error("plugin_command_refused");
    for(const [name,content] of files){const path=join(dir,name),f=lstatSync(path);if(!f.isFile()||f.isSymbolicLink()||f.nlink!==1||f.uid!==st.uid||(f.mode&0o777)!==0o555||f.size!==Buffer.byteLength(content)||readFileSync(path,"utf8")!==content)throw Error("plugin_command_refused");}
  };
  verify();return {prependPath:[dir] as readonly [string],bindingDigest,verify};
}

/**
 * Per-run `dws` physical gate bin directory (`host-env` mode). Hardcodes the authenticated `runRef`
 * into an immutable 0555 shim so `dws` routes through the VoxLoom parent gate even after `cd` outside
 * the workspace, and never falls through to raw `PATH`.
 */
export function materializeDwsGateBin(input: { executorRoot: string; socketPath: string; bun: string; runRef: string }) {
  if (!NATIVE_CLI_RUN_REF.test(input.runRef)) throw Error("dws_gate_refused");
  const root = runtimeShimRoot(input.executorRoot, input.socketPath);
  const parent = join(root, "dws-gate-bins");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (lstatSync(parent).isSymbolicLink() || realpathSync(parent) !== parent || lstatSync(parent).uid !== process.getuid!()) {
    throw Error("dws_gate_refused");
  }
  const dir = mkdtempSync(join(parent, `${input.runRef}-`));
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const source = fileURLToPath(new URL("../main.ts", import.meta.url));
  const compiled = !input.bun.endsWith("/bun") && !input.bun.endsWith("/bun.exe");
  const invocation = [input.bun, ...(compiled ? [] : [source]), NATIVE_CLI_FORWARDER_FLAG].map(quote).join(" ");
  const content = `#!/bin/sh\nexec ${invocation} --dws-gate --cli dws --socket ${quote(input.socketPath)} --gate-run-ref ${quote(input.runRef)} --no-fallthrough -- "$@"\n`;
  const target = join(dir, "dws");
  writeFileSync(target, content, { flag: "wx", mode: 0o555 });
  chmodSync(target, 0o555);
  chmodSync(dir, 0o555);
  const bindingDigest = "sha256:" + createHash("sha256").update(JSON.stringify({ kind: "dws_gate", runRef: input.runRef, socket: input.socketPath, content })).digest("hex");
  const verify = () => {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o555 || realpathSync(dir) !== dir || readdirSync(dir).length !== 1) {
      throw Error("dws_gate_refused");
    }
    const f = lstatSync(target);
    if (!f.isFile() || f.isSymbolicLink() || f.nlink !== 1 || f.uid !== st.uid || (f.mode & 0o777) !== 0o555 || f.size !== Buffer.byteLength(content) || readFileSync(target, "utf8") !== content) {
      throw Error("dws_gate_refused");
    }
  };
  verify();
  return { prependPath: [dir] as readonly [string], bindingDigest, verify };
}

/**
 * Executor-main assembly for `--host-env` physical `dws` gating: starts the local 0600 socket and
 * prepends a `dws`-only no-fallthrough shim to PATH while leaving all other host CLIs (`git`, `gh`, `a1`, etc.) direct.
 */
export function setupExecutorDwsGate(options: {
  executorRoot: string;
  idleTimeoutSeconds?: number;
  hasRun(runRef: string): boolean;
  dwsGateRoute(request: DwsGateRouteRequest, signal: AbortSignal): Promise<NativeCliWireResult>;
}): ExecutorNativeCliWiring {
  const ipcRoot = runtimeIpcRoot(options.executorRoot, "dws-gate.sock");
  const socketPath = join(ipcRoot, "dws-gate.sock");
  try { rmSync(socketPath, { force: true }); } catch { /* best effort */ }
  const server = startNativeCliSocketServer({
    socketPath,
    ...(options.idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds: options.idleTimeoutSeconds }),
    hasRun: options.hasRun,
    route: async () => { throw new Error("native_cli_run_unknown"); },
    dwsGateRoute: options.dwsGateRoute,
  });
  const binDir = join(ipcRoot, "dws-gate-bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  chmodSync(binDir, 0o700);
  const source = fileURLToPath(new URL("../main.ts", import.meta.url));
  const compiled = !process.execPath.endsWith("/bun") && !process.execPath.endsWith("/bun.exe");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const invocation = [process.execPath, ...(compiled ? [] : [source]), NATIVE_CLI_FORWARDER_FLAG].map(quote).join(" ");
  const target = join(binDir, "dws");
  writeFileSync(target, `#!/bin/sh\nexec ${invocation} --dws-gate --cli dws --socket ${quote(socketPath)} --bin ${quote(binDir)} --no-fallthrough -- "$@"\n`, { mode: 0o700 });
  chmodSync(target, 0o700);
  const previous = process.env.PATH ?? "";
  process.env.PATH = previous === "" ? binDir : `${binDir}:${previous}`;
  return {
    binDir,
    socketPath,
    close: async () => {
      process.env.PATH = previous;
      await server.close();
    },
  };
}
