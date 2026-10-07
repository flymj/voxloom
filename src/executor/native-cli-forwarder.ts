import { writeSync } from "node:fs";

/**
 * PATH forwarder entrypoint: runs as a same-uid child of a run_command shell inside the executor.
 * It derives the run identity from its own cwd (the run workspace), asks the executor's local
 * native CLI socket, and replays the parent-owned outcome byte-for-byte on stdout/stderr/exit code.
 */
const RUN_REF_FROM_CWD = /\/workspaces\/(?:personal|general)\/([A-Za-z0-9_-]{1,128})$/;

let settled = false;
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
function exitCodeFor(result: { status: string; returncode: number | null }): number {
  if (result.status === "completed" || result.status === "failed") return result.returncode ?? 1;
  if (result.status === "cancelled") return 130;
  if (result.status === "timeout") return 124;
  return 1;
}

const argv = process.argv.slice(2);
let cli: string | null = null;
let socket: string | null = null;
const rest: string[] = [];
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]!;
  if (arg === "--cli") { cli = argv[++index] ?? null; continue; }
  if (arg === "--socket") { socket = argv[++index] ?? null; continue; }
  rest.push(arg);
}
if ((cli !== "dws" && cli !== "a1") || socket === null) fail("native_cli_forwarder_args_invalid", 64);
const match = RUN_REF_FROM_CWD.exec(process.cwd());
if (match === null) fail("native_cli_run_unknown", 4);
const request = { runRef: match[1]!, cli, argv: rest };

Bun.connect({
  unix: socket,
  socket: {
    open(conn) { conn.write(JSON.stringify(request) + "\n"); },
    data(conn, chunk) {
      const text = chunk.toString("utf8");
      const index = text.indexOf("\n");
      const line = index >= 0 ? text.slice(0, index) : text;
      let message: { result?: { status: string; stdout: string; stderr: string; returncode: number | null; reason: string | null }; error?: string };
      try { message = JSON.parse(line); } catch { settle("native_cli_transport_invalid", 5); conn.end(); return; }
      if (message.error !== undefined) { settle(message.error, message.error === "native_cli_run_unknown" ? 4 : 5); conn.end(); return; }
      const result = message.result;
      if (result === undefined) { settle("native_cli_transport_invalid", 5); conn.end(); return; }
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.status === "cleanup_pending") process.stderr.write(`${result.reason ?? "native_cli_cleanup_pending"}\n`);
      // Settle before end: Bun may dispatch close synchronously from end().
      settle(null, exitCodeFor(result));
      conn.end();
    },
    close() { if (!settled) fail("native_cli_transport_closed", 5); },
    error() { if (!settled) fail("native_cli_transport_closed", 5); },
  },
});
setTimeout(() => { if (!settled) fail("native_cli_transport_timeout", 5); }, 900_000).unref?.();
