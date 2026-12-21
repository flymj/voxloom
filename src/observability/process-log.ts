import {
  appendFileSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { addLogSink, MAX_LOG_LINE_BYTES } from "./logger.ts";

const MAX_LOG_BYTES = 4 * 1024 * 1024;
const CAPTURE_BYTES = 16 * 1024 * 1024;

/** launchd retains the open file description across restarts. Renaming would leave it writing to the old inode. */
export function trimLaunchdLog(fd: number, path: string): void {
  try {
    const open = fstatSync(fd);
    if (!open.isFile() || open.nlink !== 1 || open.size < CAPTURE_BYTES) return;
    const named = lstatSync(path);
    if (named.isFile() && named.dev === open.dev && named.ino === open.ino) ftruncateSync(fd, 0);
  } catch { /* logging must not interrupt service */ }
}

export function monitorLaunchdLogs(): void {
  const out = process.env.VOXLOOM_LAUNCHD_STDOUT;
  const err = process.env.VOXLOOM_LAUNCHD_STDERR;
  if (!out && !err) return;
  delete process.env.VOXLOOM_LAUNCHD_STDOUT;
  delete process.env.VOXLOOM_LAUNCHD_STDERR;
  const check = () => {
    if (out) trimLaunchdLog(1, out);
    if (err) trimLaunchdLog(2, err);
  };
  check();
  setInterval(check, 10_000).unref();
}

export function processLogFile(root: string): string {
  return join(root, "logs", "voxloom.log");
}

export function appendProcessLog(root: string, line: string): void {
  try {
    const dir = join(root, "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = processLogFile(root);
    const bytes = Buffer.byteLength(line);
    const message = bytes > MAX_LOG_LINE_BYTES ? `[oversized log omitted: ${bytes} bytes]` : line;
    const record = `${new Date().toISOString()} ${message}\n`;
    if (existsSync(file) && statSync(file).size + Buffer.byteLength(record) > MAX_LOG_BYTES) {
      renameSync(file, `${file}.1`);
    }
    appendFileSync(file, record, { encoding: "utf8", mode: 0o600 });
  } catch {
    return;
  }
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

let mirrorInstalled: (() => void) | null = null;

/**
 * The one place that mirrors process output into `logs/voxloom.log`: every structured logger line (including re-emitted
 * worker output) and every `console.log` / `console.error` call. Call once from the CLI for long-running commands; a second
 * call is a no-op. Returns the uninstall function.
 */
export function installProcessLogMirror(root: string): () => void {
  if (mirrorInstalled !== null) return mirrorInstalled;
  const originalLog = console.log;
  const originalError = console.error;
  const removeSink = addLogSink(line => appendProcessLog(root, line.replace(/\n$/u, "")));
  console.log = (...args: unknown[]) => {
    appendProcessLog(root, `INFO ${args.map(stringify).join(" ")}`);
    originalLog.apply(console, args);
  };
  console.error = (...args: unknown[]) => {
    appendProcessLog(root, `ERROR ${args.map(stringify).join(" ")}`);
    originalError.apply(console, args);
  };
  mirrorInstalled = () => {
    removeSink();
    console.log = originalLog;
    console.error = originalError;
    mirrorInstalled = null;
  };
  return mirrorInstalled;
}

export function tailProcessLog(root: string, lines: number): string[] {
  const file = processLogFile(root);
  if (!existsSync(file)) return [];
  const wanted = Math.max(1, Math.min(2000, Math.floor(lines)));
  const content = readFileSync(file, "utf8");
  const all = content.split("\n");
  if (all.length > 0 && all[all.length - 1] === "") all.pop();
  return all.slice(-wanted);
}
