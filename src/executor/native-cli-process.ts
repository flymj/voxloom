import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Wire shape shared by the executor forwarder socket, the executor link call and the parent native CLI host. */
export interface NativeCliWireResult {
  status: "completed" | "failed" | "cancelled" | "timeout" | "cleanup_pending";
  stdout: string;
  stderr: string;
  returncode: number | null;
  truncated: boolean;
  reason: string | null;
}
export interface NativeCliRouteRequest {
  runRef: string;
  cli: "dws" | "a1" | "gh";
  argv: string[];
}
export interface NativeCliSocketServerOptions {
  socketPath: string;
  hasRun(runRef: string): boolean;
  route(request: NativeCliRouteRequest, signal: AbortSignal): Promise<NativeCliWireResult>;
}
export interface NativeCliSocketServer { close(): Promise<void> }

const RUN_REF = /^[A-Za-z0-9_-]{1,128}$/;
interface SocketState { controller: AbortController; buffer: string; done: boolean }

function invalidRequest(socket: { write(data: string): unknown; end(): void }, error: string): void {
  socket.write(JSON.stringify({ error }) + "\n");
  socket.end();
}
function parseRequest(line: string): NativeCliRouteRequest | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { runRef, cli, argv } = record;
  if (typeof runRef !== "string" || !RUN_REF.test(runRef)) return null;
  if (cli !== "dws" && cli !== "a1" && cli !== "gh") return null;
  if (!Array.isArray(argv) || argv.length > 256 || argv.some((arg) => typeof arg !== "string" || arg.length > 4096)) return null;
  return { runRef, cli, argv: argv as string[] };
}

/**
 * Executor-local transport for the PATH forwarders: same-uid shell children of run_command connect
 * here, and the executor forwards the argv to the parent over the executor link with the run
 * identity taken from the forwarder's cwd (the run workspace), never from model-supplied data.
 */
export function startNativeCliSocketServer(options: NativeCliSocketServerOptions): NativeCliSocketServer {
  const server = Bun.listen<SocketState>({
    unix: options.socketPath,
    socket: {
      open(socket) { socket.data = { controller: new AbortController(), buffer: "", done: false }; },
      data(socket, chunk) {
        const state = socket.data;
        if (state.done) return;
        state.buffer += chunk.toString("utf8");
        const index = state.buffer.indexOf("\n");
        if (index < 0) {
          if (state.buffer.length > 65_536) { state.done = true; invalidRequest(socket, "native_cli_invalid_request"); }
          return;
        }
        const line = state.buffer.slice(0, index);
        state.buffer = "";
        state.done = true;
        const request = parseRequest(line);
        if (request === null) return invalidRequest(socket, "native_cli_invalid_request");
        if (!options.hasRun(request.runRef)) return invalidRequest(socket, "native_cli_run_unknown");
        void options.route(request, state.controller.signal).then(
          (result) => { socket.write(JSON.stringify({ result }) + "\n"); socket.end(); },
          () => { socket.write(JSON.stringify({ error: "native_cli_route_failed" }) + "\n"); socket.end(); },
        );
      },
      close(socket) { socket.data.controller.abort(); },
    },
  });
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
 * shell child resolving `dws`/`a1` reaches the parent-owned personal environment transparently.
 */
export function materializeNativeCliBin(input: { executorRoot: string; socketPath: string; bun: string }): string {
  const binDir = join(input.executorRoot, "native-cli-bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  chmodSync(binDir, 0o700);
  const source = fileURLToPath(new URL("../main.ts", import.meta.url));
  const compiled = !input.bun.endsWith("/bun") && !input.bun.endsWith("/bun.exe");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const invocation = [input.bun, ...(compiled ? [] : [source]), "--personal-native-cli-forwarder"].map(quote).join(" ");
  for (const cli of ["dws", "a1", "gh"] as const) {
    const target = join(binDir, cli);
    writeFileSync(target, `#!/bin/sh\nexec ${invocation} --cli ${cli} --socket ${quote(input.socketPath)} -- "$@"\n`, { mode: 0o700 });
    chmodSync(target, 0o700);
  }
  return binDir;
}

export interface ExecutorNativeCliWiringOptions {
  executorRoot: string;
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
  const socketPath = join(options.executorRoot, "native-cli.sock");
  try { rmSync(socketPath, { force: true }); } catch { /* best effort */ }
  const server = startNativeCliSocketServer({ socketPath, hasRun: options.hasRun, route: options.route });
  const binDir = materializeNativeCliBin({ executorRoot: options.executorRoot, socketPath, bun: process.execPath });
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
